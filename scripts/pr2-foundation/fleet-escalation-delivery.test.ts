import { afterEach, describe, expect, it } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { runProcess } from '../kernel/subprocess.ts';
import { projectCardPath } from '../lib/target-context.ts';
import { WORKER_ASSIGNMENT_SCHEMA, sameWorkerAssignmentIdentity, type WorkerAssignment } from '../lib/worker-assignment-store.ts';
import type { WorkerAssignmentLifecycleSweepResult } from '../reconcile-worker-assignments.ts';
import { buildFleetAssignmentBindings } from './fleet-assignment-binding.ts';
import {
  OPERATOR_PRIMARY_PRE_ACTION_FAILURES,
  type OperatorPrimaryTargetFenceResult,
} from '../lib/operator-primary-target.ts';
import type { OperatorPublicationOutcome } from '../lib/operator-publication.ts';
import { fleetEnvFile } from '../orca-runtime/orchestrator-attach.ts';
import type {
  RuntimeAdapter,
  RuntimeDispatchResult,
  RuntimeWorker,
  RuntimeWorkerIdentity,
} from '../runtime/contracts.ts';
import {
  publishFleetReconciliationHandoff,
  readFleetReconciliationHandoff,
  type FleetReconciliationHandoff,
  type FleetReconciliationReason,
} from './fleet-reconciliation-handoff.ts';
import {
  canonicalFleetEscalationContent,
  closeFleetEscalationTargetFence,
  runFleetEscalationDelivery,
  type FleetEscalationAdmission,
  type FleetEscalationInvocationResultV1,
  type FleetEscalationSchedulerIdentityV1,
} from './fleet-escalation-delivery.ts';
import { runFleetEscalationProof } from './fleet-escalation-proof.ts';
import { createSchedulerEpisodeRouter, runSchedulerTick, schedulerFleetPhaseFailure, writeSchedulerTickResult, type SchedulerBoundary } from './scheduler.ts';

const roots: string[] = [];
const targetEnvironmentKeys = ['HOME', 'XDG_CONFIG_HOME', 'OPK_BASE_DIR', 'OPK_PROJECT_ID'] as const;
const originalTargetEnvironment = Object.fromEntries(
  targetEnvironmentKeys.map((key) => [key, process.env[key]]),
 ) as Record<typeof targetEnvironmentKeys[number], string | undefined>;
const projectId = 'orchestrator-pack';
const repository = 'chetwerikoff/orchestrator-pack';
const activationLineage = 'al-1260-test';
const schedulerGeneration = 'scheduler-generation-1260';
const reasons: readonly FleetReconciliationReason[] = [
  'target_unresolved',
  'target_stale',
  'observer_untrusted',
  'assignment_untrusted',
  'remote_not_applicable',
  'runtime_unavailable',
  'dispatch_unknown',
  'effect_untrusted',
];

function tempRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'opk-1260-test-'));
  roots.push(root);
  return root;
}

afterEach(() => {
  while (roots.length) rmSync(roots.pop()!, { recursive: true, force: true });
  for (const key of targetEnvironmentKeys) {
    const value = originalTargetEnvironment[key];
    if (value === undefined) delete process.env[key];
    else process.env[key] = value;
  }
});

function expected(tickSequence: number): FleetEscalationSchedulerIdentityV1 {
  return { projectId, repository, activationLineage, schedulerGeneration, tickSequence };
}

function handoff(
  root: string,
  reason: FleetReconciliationReason = 'target_unresolved',
  tickSequence = 1,
  recordedAt = '2026-08-24T00:00:00.000Z',
  metadata: { taskId?: string; assignmentId?: string } = {},
): FleetReconciliationHandoff {
  const published = publishFleetReconciliationHandoff({
    file: path.join(root, `handoff-${tickSequence}-${reason}.json`),
    projectId,
    repository,
    activationLineage,
    schedulerGeneration,
    tickSequence,
    reason,
    role: 'worker',
    issueNumber: 1260,
    taskId: metadata.taskId ?? 'task-1260',
    assignmentId: metadata.assignmentId ?? 'assignment-1260',
    assignmentGeneration: 1,
    now: () => new Date(recordedAt),
  });
  if (!published.ok) throw new Error(published.reason);
  return published.record;
}

function epochEnv(root: string): NodeJS.ProcessEnv {
  const authority = path.join(root, 'epoch.json');
  const epochId = 'epoch-1260-test';
  const nonce = 'nonce-1260-test';
  writeFileSync(authority, JSON.stringify({
    schemaVersion: 1,
    currentEpochId: epochId,
    records: [{
      epochId,
      nonce,
      hostId: 'host-1260-test',
      repoRoot: process.cwd(),
      installedCommitSha: 'a'.repeat(40),
      snapshotDigests: {},
      importDigests: {},
      registryHash: 'a',
      preCommitLogDigest: 'b',
      commitAt: '2026-08-24T00:00:00.000Z',
    }],
  }), 'utf8');
  const schedulerEnv: NodeJS.ProcessEnv = {
    ...process.env,
    ORCHESTRATOR_CUTOVER_EPOCH_AUTHORITY: authority,
    ORCHESTRATOR_CUTOVER_EPOCH_ID: epochId,
    ORCHESTRATOR_CUTOVER_NONCE: nonce,
  };
  return schedulerEnv;
}

function completeObserver(tickSequence: number) {
  return {
    result: 'census-published-observer-only' as const,
    status: 'complete' as const,
    snapshotCommitted: true,
    snapshotPath: '/tmp/observer-snapshot.json',
    schedulerGeneration,
    tickSequence,
    effectiveBudgetMs: 100,
    schedulerReturnedWithinBudget: true,
    staleCompletionRejected: false,
    fleetCapFailClosed: false,
    goneSemanticsClosed: true,
    exceptionCollisionRejected: false,
    zeroActuation: true as const,
  };
}

function targetUnresolvedNudge(tickSequence: number) {
  return {
    result: 'target-binding-unresolved-fail-closed' as const,
    status: 'complete' as const,
    schedulerGeneration,
    tickSequence,
    effectiveS2BudgetMs: 100,
    settlementReserveMs: 10,
    candidateOrder: ['unit-1260'],
    outcomes: [{ unitRef: 'unit-1260', class: 'idle' as const, outcome: 'target_unresolved' as const }],
    claimStarts: 0,
    sendAttempts: 0,
    dispatched: 0,
    returnedWithinBudget: true,
    targetBindingAvailable: false,
  };
}

function syntheticEscalation(
  publication: FleetEscalationInvocationResultV1['publication'],
  tickSequence = 1,
  reason: FleetReconciliationReason = 'target_unresolved',
): FleetEscalationInvocationResultV1 {
  const attempted = publication !== 'not_attempted';
  return {
    schema: 'fleet-escalation-invocation-result/v1',
    result: 'operator-escalation-only',
    ...expected(tickSequence),
    decision: attempted ? 'publish_attempted' : 'invalid_target',
    publication,
    reconciliationDecision: 'orchestrator_required',
    reason,
    invocationId: `synthetic-${publication}-${tickSequence}`,
    route: 'operator-primary',
    contentDigest: attempted ? 'd'.repeat(64) : null,
    contentBytes: attempted ? 128 : 0,
    attemptCount: attempted ? 1 : 0,
    diagnostics: [],
    retryAuthority: 'none',
  };
}

/** Selected primary root of the current fixture; the coordinator terminal lives there. */
let fixturePrimaryRoot = '/test/operator-1260';

function worker(): RuntimeWorker {
  return {
    identity: { runtime: 'orca', id: 'operator-1260', generation: 'generation-1260' },
    workspacePath: fixturePrimaryRoot,
    title: null,
    provenance: 'internal',
  };
}

function sameIdentity(left: RuntimeWorkerIdentity, right: RuntimeWorkerIdentity): boolean {
  return left.runtime === right.runtime && left.id === right.id && left.generation === right.generation;
}

function adapterFixture(input: {
  dispatch?: RuntimeDispatchResult;
  throwDispatch?: boolean;
  remapBeforeDispatch?: boolean;
  bindingKey?: string;
} = {}): { adapter: RuntimeAdapter; calls: { dispatch: number; forbidden: number } } {
  const target = worker();
  let providerTargetPresent = true;
  const calls = { dispatch: 0, forbidden: 0 };
  const adapter: RuntimeAdapter = {
    id: 'orca',
    readiness: () => ({ status: 'ok', value: { ready: true, workspacePath: target.workspacePath } }),
    listWorkers: () => ({ status: 'ok', value: [target] }),
    findWorkerById: (id) => ({ status: 'ok', value: providerTargetPresent && id === target.identity.id ? target : null }),
    findWorker: (identity) => ({ status: 'ok', value: providerTargetPresent && sameIdentity(identity, target.identity) ? target : null }),
    resolveAssignmentWorker: ({ provider, bindingKey }) => ({
      status: 'ok',
      value: providerTargetPresent && provider === 'orca' && bindingKey === (input.bindingKey ?? 'binding-1260')
        ? { kind: 'resolved', worker: target }
        : { kind: 'gone' },
    }),
    spawnWorker: () => {
      calls.forbidden += 1;
      return { status: 'failed', operation: 'spawn_worker', reason: 'forbidden' };
    },
    dispatchInput: () => {
      calls.dispatch += 1;
      if (input.remapBeforeDispatch) providerTargetPresent = false;
      if (input.throwDispatch) throw new Error('synthetic_dispatch_throw');
      return input.dispatch ?? { status: 'dispatched' };
    },
    readBoundedOutput: () => ({ status: 'failed', operation: 'read_bounded_output', reason: 'unused' }),
    liveness: ({ worker: identity }) => ({ status: 'unknown', worker: identity }),
    stopWorker: () => {
      calls.forbidden += 1;
      return { status: 'failed', operation: 'stop_worker', reason: 'forbidden' };
    },
    removeWorkspace: () => {
      calls.forbidden += 1;
      return { status: 'failed', operation: 'remove_workspace', reason: 'forbidden' };
    },
  };
  return { adapter, calls };
}

async function configureProjectContext(root: string): Promise<void> {
  const primaryRoot = path.join(root, 'primary');
  mkdirSync(primaryRoot, { recursive: true });
  const initialized = await runProcess({
    command: 'git',
    args: ['init'],
    cwd: primaryRoot,
    inheritParentEnv: false,
    allowEmptyStdout: true,
    timeoutMs: 10_000,
  });
  if (!initialized.ok) throw new Error(`git init failed: ${initialized.stderr}`);
  const origin = await runProcess({
    command: 'git',
    args: ['remote', 'add', 'origin', `https://github.com/${repository}.git`],
    cwd: primaryRoot,
    inheritParentEnv: false,
    allowEmptyStdout: true,
    timeoutMs: 10_000,
  });
  if (!origin.ok) throw new Error(`git remote add failed: ${origin.stderr}`);

  const configHome = path.join(root, 'config');
  const env = { ...process.env, HOME: root, XDG_CONFIG_HOME: configHome, OPK_BASE_DIR: root, OPK_PROJECT_ID: projectId };
  process.env.HOME = root;
  process.env.XDG_CONFIG_HOME = configHome;
  process.env.OPK_BASE_DIR = root;
  process.env.OPK_PROJECT_ID = projectId;
  const card = projectCardPath(projectId, env);
  mkdirSync(path.dirname(card), { recursive: true });
  writeFileSync(card, JSON.stringify({
    projectId,
    repository,
    primaryRoot,
    defaultBranch: 'main',
    orcaWorkspacePattern: '.*',
    orchestratorTitlePattern: '.*',
    browserGpt: { projectUrl: 'https://chatgpt.com/g/orchestrator-pack' },
  }));
}

/** Operator-selected Run + pin: the only recipient authority (no assignment row). */
interface SelectedPair {
  readonly selectedProjectFile: string;
  readonly primaryRoot: string;
  readonly readRunCoordinator: (runId: string) => string | null | undefined;
}

async function operatorAssignment(root: string, input: { pin?: string; runCoordinator?: string | null } = {}): Promise<SelectedPair> {
  await configureProjectContext(root);
  const primaryRoot = path.join(root, 'primary');
  fixturePrimaryRoot = primaryRoot;
  const selectedProjectFile = fleetEnvFile(process.env, projectId);
  mkdirSync(path.dirname(selectedProjectFile), { recursive: true });
  const pin = input.pin ?? 'operator-1260';
  writeFileSync(selectedProjectFile, `OPK_RUN_ID=run_1260\nORCH_HANDLE=${pin}\n`, { mode: 0o600 });
  const coordinator = input.runCoordinator === undefined ? pin : input.runCoordinator;
  return {
    selectedProjectFile,
    primaryRoot,
    readRunCoordinator: (runId) => (runId === 'run_1260' ? coordinator : undefined),
  };
}

function admissionFor(evidence: FleetReconciliationHandoff): FleetEscalationAdmission | undefined {
  if (evidence.reason !== 'target_unresolved' && evidence.reason !== 'dispatch_unknown') return undefined;
  if (!evidence.assignmentId || !evidence.assignmentGeneration || !evidence.taskId || !evidence.issueNumber) return undefined;
  return {
    action: evidence.reason === 'target_unresolved' ? 'protected_retirement' : 'dispatch_unknown',
    number: 1,
    subject: { assignmentId: evidence.assignmentId, assignmentGeneration: evidence.assignmentGeneration,
      taskId: evidence.taskId, bindingKey: 'binding-1260', issueNumber: evidence.issueNumber },
    stillCurrent: () => true,
  };
}
function render(evidence: FleetReconciliationHandoff) {
  return canonicalFleetEscalationContent(evidence, admissionFor(evidence));
}

function invocation(
  evidence: FleetReconciliationHandoff | null,
  pair: SelectedPair,
  adapter: RuntimeAdapter,
  tickSequence = 1,
  invocationId = 'invocation-1260',
) {
  return {
    evidence,
    committedReadBack: evidence !== null,
    ...(evidence ? { admission: admissionFor(evidence) } : {}),
    expected: expected(tickSequence),
    ...pair,
    selectAdapter: async () => adapter,
    invocationId,
  } as const;
}

function schedulerEscalationBoundary(
  root: string,
  pair: SelectedPair,
  adapter: RuntimeAdapter,
  onEscalation?: () => void,
): SchedulerBoundary {
  return {
    projectId,
    repository,
    activationLineage,
    listCandidates: () => { throw new Error('review_loop_must_not_run'); },
    readCurrentPr: async () => { throw new Error('read_pr_must_not_run'); },
    readChecks: async () => { throw new Error('read_checks_must_not_run'); },
    listReviewRuns: () => [],
    start: async () => { throw new Error('start_must_not_run'); },
    fleetObserver: {
      schedulerGeneration,
      tick: async (input) => completeObserver(input.tickSequence ?? 1),
    },
    fleetNudgeActuator: {
      tick: async (input) => ({
        ...targetUnresolvedNudge(input.tickSequence),
        result: 'observer-untrusted' as const,
        status: 'failed' as const,
        outcomes: [],
      }),
    },
    routeEscalation: () => ({ reason: 'target_unresolved', admission: admissionFor(handoff(root)) }),
    publishHandoff: ({ reason, tickSequence }) => ({
      ok: true,
      record: handoff(root, reason, tickSequence),
    }),
    fleetEscalation: async (input) => {
      onEscalation?.();
      return runFleetEscalationDelivery({
        ...input,
        ...pair,
        selectAdapter: async () => adapter,
      });
    },
  };
}

describe('fleet escalation delivery', () => {
  it.each(['legacy', 'empty', 'multiple', 'overflow'] as const)(
    'retains committed %s diagnostic handoffs without authorizing S3 delivery', async (mode) => {
      const root = tempRoot();
      const store = await operatorAssignment(root);
      const fixture = adapterFixture({ dispatch: { status: 'dispatched' } });
      const rows = mode === 'legacy' ? undefined : Array.from({ length: mode === 'empty' ? 0 : mode === 'overflow' ? 300 : 3 }, (_, index) => ({
        assignmentId: `assignment-${index}`, assignmentGeneration: 1,
        issueNumber: 2814 + index, taskId: `task-${index}`, reason: 'target_unresolved' as const,
      }));
      const file = path.join(root, 'scheduler-handoff.json');
      const boundary: SchedulerBoundary = {
        ...schedulerEscalationBoundary(root, store, fixture.adapter),
        routeEscalation: undefined,
        publishHandoff: ({ reason, tickSequence, schedulerGeneration: generation }) => {
          const result = publishFleetReconciliationHandoff({ file, projectId, repository,
            activationLineage, schedulerGeneration: generation, tickSequence, reason,
            role: 'worker', issueNumber: 2814, taskId: 'task-0', assignmentId: 'assignment-0',
            assignmentGeneration: 1, ...(rows ? { reconciliations: rows } : {}) });
          if (!result.ok) return result;
          const record = readFleetReconciliationHandoff(file);
          if (!record) throw new Error('committed_handoff_readback_failed');
          return { ok: true, record };
        },
      };
      const result = await runSchedulerTick(boundary, epochEnv(root));
      expect(result.fleetEscalation).toMatchObject({ decision: 'no_escalation', publication: 'not_attempted', attemptCount: 0, diagnostics: [] });
      expect(fixture.calls.dispatch).toBe(0);
      const record = readFleetReconciliationHandoff(file)!;
      if (rows) {
        expect(record.reconciliationCount).toBe(rows.length);
        expect(record.reconciliations).toEqual(rows.slice(0, record.reconciliations!.length));
        const alteredRecords = [
          { ...record, reconciliationCount: rows.length + 1 },
          ...(record.reconciliations!.length ? [{ ...record, reconciliations: record.reconciliations!.map((row, index) =>
            index === 0 ? { ...row, taskId: 'altered-task' } : row) }] : []),
        ];
        for (const altered of alteredRecords) {
          const rejected = await runFleetEscalationDelivery(invocation(altered, store, fixture.adapter));
          expect(rejected).toMatchObject({ decision: 'invalid_evidence', diagnostics: ['evidence_digest_invalid'] });
        }
        expect(fixture.calls.dispatch).toBe(0);
      } else {
        expect(record.reconciliations).toBeUndefined();
        // Legacy canonical bytes retain their exact original field order and digest.
        const { payloadDigest, ...legacyPayload } = record;
        const { createHash } = await import('node:crypto');
        expect(payloadDigest).toBe(createHash('sha256').update(JSON.stringify(legacyPayload)).digest('hex'));
      }
    },
  );

  it.each([
    'matching', 'ambiguous', 'draft', 'different-json', 'pointer', 'non-cursor',
    'stream', 'failed-send', 'recovery-throws',
  ] as const)('checks the actual S3 send once without changing its receipt (%s)', async (mode) => {
    const root = tempRoot();
    const pair = await operatorAssignment(root);
    const evidence = handoff(root);
    const sent = render(evidence)!.text;
    const fixture = adapterFixture();
    const target = worker().identity;
    const dispatches: Parameters<RuntimeAdapter['dispatchInput']>[0][] = [];
    const reads: Parameters<RuntimeAdapter['readBoundedOutput']>[0][] = [];
    const events: string[] = [];
    const initial: RuntimeDispatchResult = mode === 'failed-send'
      ? { status: 'send_failed', reason: 'synthetic-no-send' }
      : mode === 'ambiguous'
        ? { status: 'dispatch_unknown', reason: 'submit_witness_unavailable' }
        : { status: 'dispatched' };
    const draft = mode === 'draft' ? 'operator draft'
      : mode === 'different-json' ? sent.replace('protected', 'unresolved')
        : mode === 'pointer' ? 'You have 1 orchestration message. Run `orca orchestration check`.'
          : sent;
    const adapter: RuntimeAdapter = {
      ...fixture.adapter,
      dispatchInput: (request) => {
        dispatches.push(request);
        events.push(request.submitOnly ? 'enter' : 'send');
        if (request.submitOnly && mode === 'recovery-throws') throw new Error('synthetic-enter-failure');
        return request.submitOnly ? { status: 'dispatched' } : initial;
      },
      observeComposerFamily: () => ({
        status: 'known',
        family: 'non-opencode',
        command: mode === 'non-cursor' ? 'claude' : 'cursor-agent',
        provenance: 'orca-terminal-show',
      }),
      readBoundedOutput: (request) => {
        events.push('read');
        reads.push(request);
        return {
          status: 'ok',
          value: {
            worker: target,
            source: mode === 'stream' ? 'stream' : 'screen',
            terminalState: 'running',
            observationToken: { opaque: 'synthetic-screen' },
            changed: true,
            lines: [
              'previous transcript',
              '→ ' + draft.slice(0, 37),
              draft.slice(37),
              'Cursor Grok 4.6 High · 40.6% · 22 files edited Run Everything',
              '~/projects/orchestrator-pack · main',
              '→ Switch to another CLI with the CLI switch command',
            ],
          },
        };
      },
    };
    const result = await runFleetEscalationDelivery(invocation(evidence, pair, adapter));
    const submit = mode === 'matching' || mode === 'ambiguous' || mode === 'recovery-throws';
    const read = mode !== 'non-cursor' && mode !== 'failed-send';
    expect(dispatches).toEqual([
      { worker: target, text: sent },
      ...(submit ? [{ worker: target, submitOnly: true }] : []),
    ]);
    expect(reads).toEqual(read ? [{ worker: target, screen: true }] : []);
    expect(events).toEqual(['send', ...(read ? ['read'] : []), ...(submit ? ['enter'] : [])]);
    expect(result).toMatchObject({
      publication: mode === 'ambiguous' ? 'ambiguous'
        : mode === 'failed-send' ? 'pre_dispatch_failure' : 'submitted',
      attemptCount: 1,
      diagnostics: [],
      retryAuthority: 'none',
    });
  });

  it('derives byte-identical canonical content from equivalent durable evidence', () => {
    const root = tempRoot();
    const first = render(handoff(root, 'target_unresolved', 1, '2026-08-24T00:00:00.000Z'));
    const second = render(handoff(root, 'target_unresolved', 1, '2026-08-24T00:01:00.000Z'));
    expect(first).not.toBeNull();
    expect(second).not.toBeNull();
    expect(first?.text).toBe(second?.text);
    expect(first?.digest).toBe(second?.digest);
    expect(first?.text).not.toContain('recordedAtUtc');
    expect(first?.text).not.toContain('invocation');
    expect(first?.bytes).toBeLessThanOrEqual(4_096);
    expect(first?.text).toContain('orchestrator-pack — Issue #1260 (worker), condition 1:');
    expect(first?.text).toContain('inspect the current Task/Dispatch');
    expect(first?.text).not.toMatch(/task-1260|assignment-1260|tickSequence|schedulerGeneration|activationLineage|payloadDigest|[{}\n]/u);
  });

  it('fails closed before target resolution for digest-valid credential/token/authenticated-URL metadata', async () => {
    const root = tempRoot();
    let adapterSelections = 0;
    const sensitive = [
      { taskId: 'Bearer synthetic-secret-token' },
      { taskId: 'bearer synthetic-secret-token' },
      { taskId: 'bEaReR synthetic-secret-token' },
      { taskId: 'Basic dXNlcjpwYXNz' },
      { taskId: 'ghp_abcdefghijklmnopqrstuvwxyz1234567890' },
      { taskId: 'token=synthetic-secret' },
      { assignmentId: 'https://user:password@example.invalid/reconciliation' },
      { assignmentId: 'https://example.invalid/reconciliation?signature=synthetic-signed-secret' },
    ];
    for (const [index, metadata] of sensitive.entries()) {
      const tickSequence = index + 1;
      const evidence = handoff(root, 'target_unresolved', tickSequence, '2026-08-24T00:00:00.000Z', metadata);
      expect(render(evidence)).toBeNull();
      const result = await runFleetEscalationDelivery({
        evidence,
        committedReadBack: true,
        expected: expected(tickSequence),
        selectedProjectFile: path.join(root, 'unused.env'),
        primaryRoot: path.join(root, 'primary'),
        readRunCoordinator: () => undefined,
        selectAdapter: async () => {
          adapterSelections += 1;
          return adapterFixture().adapter;
        },
        invocationId: `sensitive-${index}`,
      });
      expect(result).toMatchObject({
        decision: 'invalid_evidence',
        publication: 'not_attempted',
        attemptCount: 0,
      });
      expect(result.diagnostics).toContain('content_invalid');
    }
    expect(adapterSelections).toBe(0);
  });

  it('rejects uncommitted, corrupted, and mismatched evidence before target resolution', async () => {
    const root = tempRoot();
    const base = handoff(root);
    let adapterSelections = 0;
    const selectAdapter = async () => {
      adapterSelections += 1;
      return adapterFixture().adapter;
    };
    const cases = [
      { evidence: base, committedReadBack: false, expected: expected(1) },
      { evidence: { ...base, payloadDigest: '0'.repeat(64) }, committedReadBack: true, expected: expected(1) },
      { evidence: base, committedReadBack: true, expected: { ...expected(1), repository: 'other/repository' } },
    ];
    for (const row of cases) {
      const result = await runFleetEscalationDelivery({
        ...row,
        selectedProjectFile: path.join(root, 'unused.env'),
        primaryRoot: path.join(root, 'primary'),
        readRunCoordinator: () => undefined,
        selectAdapter,
        invocationId: 'invalid-evidence',
      });
      expect(result.decision).toBe('invalid_evidence');
      expect(result.publication).toBe('not_attempted');
      expect(result.attemptCount).toBe(0);
    }
    expect(adapterSelections).toBe(0);
  });

  it('admits only the two actionable reasons with explicit fresh admission', async () => {
    const root = tempRoot();
    const assignmentStorePath = await operatorAssignment(root);
    const fixture = adapterFixture();
    for (let index = 0; index < reasons.length; index += 1) {
      const reason = reasons[index]!;
      const tickSequence = index + 1;
      const result = await runFleetEscalationDelivery(invocation(
        handoff(root, reason, tickSequence),
        assignmentStorePath,
        fixture.adapter,
        tickSequence,
        `reason-${reason}`,
      ));
      expect(result.reason).toBe(reason);
      const actionable = reason === 'target_unresolved' || reason === 'dispatch_unknown';
      expect(result.decision).toBe(actionable ? 'publish_attempted' : 'no_escalation');
      expect(result.publication).toBe(actionable ? 'submitted' : 'not_attempted');
      expect(result.attemptCount).toBe(actionable ? 1 : 0);
      expect(result.retryAuthority).toBe('none');
    }
    expect(fixture.calls.dispatch).toBe(2);
    expect(fixture.calls.forbidden).toBe(0);
  });

  it.each([
    [{ status: 'dispatched' } as RuntimeDispatchResult, 'submitted'],
    [{ status: 'send_failed', reason: 'definite-no-send' } as RuntimeDispatchResult, 'pre_dispatch_failure'],
    [{ status: 'dispatch_unknown', reason: 'unknown-submit-truth' } as RuntimeDispatchResult, 'ambiguous'],
  ] as const)('preserves one publication attempt for %j', async (dispatch, expectedPublication) => {
    const root = tempRoot();
    const assignmentStorePath = await operatorAssignment(root);
    const fixture = adapterFixture({ dispatch });
    const result = await runFleetEscalationDelivery(invocation(
      handoff(root),
      assignmentStorePath,
      fixture.adapter,
    ));
    expect(result.publication).toBe(expectedPublication);
    expect(result.attemptCount).toBe(1);
    expect(fixture.calls.dispatch).toBe(1);
  });

  it('closes a synchronous publication throw as ambiguous without retry', async () => {
    const root = tempRoot();
    const assignmentStorePath = await operatorAssignment(root);
    const fixture = adapterFixture({ throwDispatch: true });
    const result = await runFleetEscalationDelivery(invocation(
      handoff(root),
      assignmentStorePath,
      fixture.adapter,
    ));
    expect(result.decision).toBe('publish_attempted');
    expect(result.publication).toBe('ambiguous');
    expect(result.attemptCount).toBe(1);
    expect(result.retryAuthority).toBe('none');
    expect(result.diagnostics).toContain('publication_threw');
    expect(fixture.calls.dispatch).toBe(1);
  });

  it.each([
    [{ status: 'dispatched' } as RuntimeDispatchResult, 'submitted'],
    [{ status: 'send_failed', reason: 'provider-remapped' } as RuntimeDispatchResult, 'pre_dispatch_failure'],
    [{ status: 'dispatch_unknown', reason: 'provider-remapped' } as RuntimeDispatchResult, 'ambiguous'],
  ] as const)('preserves the publication class across a provider remap before dispatch (%s)', async (dispatch, expectedPublication) => {
    const root = tempRoot();
    const assignmentStorePath = await operatorAssignment(root);
    const fixture = adapterFixture({ dispatch, remapBeforeDispatch: true });
    const result = await runFleetEscalationDelivery(invocation(
      handoff(root),
      assignmentStorePath,
      fixture.adapter,
    ));
    expect(result.publication).toBe(expectedPublication);
    expect(result.attemptCount).toBe(1);
    expect(result.retryAuthority).toBe('none');
    expect(fixture.calls.dispatch).toBe(1);
  });

  it('closes every landed pre-action target refusal as a zero-attempt invalid target', () => {
    const root = tempRoot();
    const canonical = render(handoff(root));
    if (!canonical) throw new Error('canonical_fixture_failed');
    for (const reason of OPERATOR_PRIMARY_PRE_ACTION_FAILURES) {
      const fence: OperatorPrimaryTargetFenceResult<OperatorPublicationOutcome> = {
        ok: false,
        actionEntered: false,
        reason,
      };
      const result = closeFleetEscalationTargetFence(expected(1), 'pre-action', canonical, fence);
      expect(result.decision).toBe('invalid_target');
      expect(result.publication).toBe('not_attempted');
      expect(result.attemptCount).toBe(0);
      expect(result.diagnostics).toContain(reason);
    }
  });

  it('delivers with zero WorkerAssignment rows when the selected file, Run pin and terminal agree (#2896)', async () => {
    const root = tempRoot();
    const pair = await operatorAssignment(root);
    const fixture = adapterFixture();
    const result = await runFleetEscalationDelivery(invocation(handoff(root), pair, fixture.adapter));
    expect(result.publication).toBe('submitted');
    expect(result.attemptCount).toBe(1);
    expect(fixture.calls.dispatch).toBe(1);
  });

  it.each([
    ['absent selected file', 'absent', 'target_unresolved'],
    ['pin differs from the native Run coordinator', 'mismatch', 'target_not_current'],
    ['native run-show unreadable', 'unreadable', 'runtime_unavailable'],
    ['pin names a terminal outside the selected primary root', 'foreign', 'target_not_current'],
    ['pin names no live terminal', 'gone', 'target_not_current'],
  ] as const)('refuses before publication: %s', async (_name, mode, diagnostic) => {
    const root = tempRoot();
    const pair = await operatorAssignment(root, mode === 'mismatch' ? { runCoordinator: 'other-coordinator' } : {});
    if (mode === 'foreign') fixturePrimaryRoot = path.join(root, 'elsewhere');
    const fixture = adapterFixture();
    const base = invocation(handoff(root), pair, fixture.adapter);
    const input = mode === 'unreadable' ? { ...base, readRunCoordinator: () => undefined } : base;
    let adapter = fixture.adapter;
    if (mode === 'absent') rmSync(pair.selectedProjectFile);
    if (mode === 'gone') adapter = { ...fixture.adapter, findWorkerById: () => ({ status: 'ok', value: null }) };
    const result = await runFleetEscalationDelivery({ ...input, selectAdapter: async () => adapter });
    expect(result.decision).toBe('invalid_target');
    expect(result.publication).toBe('not_attempted');
    expect(result.attemptCount).toBe(0);
    expect(result.diagnostics).toContain(diagnostic);
    expect(fixture.calls.dispatch).toBe(0);
  });

  it.each(['action_failed', 'action_result_invalid'] as const)(
    'conservatively closes entered %s as ambiguous with no retry',
    (reason) => {
      const root = tempRoot();
      const canonical = render(handoff(root));
      if (!canonical) throw new Error('canonical_fixture_failed');
      const fence: OperatorPrimaryTargetFenceResult<OperatorPublicationOutcome> = {
        ok: false,
        actionEntered: true,
        reason,
      };
      const result = closeFleetEscalationTargetFence(expected(1), 'entered-failure', canonical, fence);
      expect(result.decision).toBe('publish_attempted');
      expect(result.publication).toBe('ambiguous');
      expect(result.attemptCount).toBe(1);
      expect(result.retryAuthority).toBe('none');
    },
  );

  it('delivers each unchanged assignment episode only once across fresh scheduler tick boundaries (#2936, #2928 eligibility)', async () => {
    const root = tempRoot();
    const pair = await operatorAssignment(root);
    const fixture = adapterFixture();
    const file = path.join(root, 'scheduler-handoff.json');
    const row = (id: string, generation = 1): WorkerAssignment => ({
      schema: WORKER_ASSIGNMENT_SCHEMA, projectId, repository,
      taskId: 'task-' + id, assignmentId: 'wa-' + id, generation,
      issueNumber: id === 'a' ? 2936 : 2937, kind: 'local', provider: 'orca',
      bindingKey: 'dispatch-' + id, role: 'worker', createdAtUtc: '2026-08-24T00:00:00.000Z',
    });
    const first = row('a'), second = row('b');
    const tick = async (rows: WorkerAssignment[], reason: 'target_unresolved' | 'dispatch_unknown' = 'target_unresolved') => {
      const active = reason === 'dispatch_unknown' ? rows.map((assignment) => ({
        assignment, worker: { identity: { runtime: 'orca', id: 'term-' + assignment.assignmentId, generation: 'incarnation-' + assignment.generation },
          workspacePath: root, title: null, provenance: 'internal' as const },
      })) : [];
      const bindings = buildFleetAssignmentBindings(active);
      if (!bindings) throw new Error('fixture_binding_collision');
      const sweep: WorkerAssignmentLifecycleSweepResult = {
        status: 'ok', bindings: active,
        reconciliations: reason === 'target_unresolved' ? rows.map((assignment) => ({
          assignment, reason: 'target_unresolved',
          retirementFailure: { result: { ok: false, reason: 'assignment_protected' }, terminalMailSettled: true },
        })) : [],
        counts: { observed: rows.length, active: active.length, terminal: 0, gone: rows.length - active.length,
          unresolved: 0, stale: 0, protected: rows.length - active.length, retired: 0,
          remoteRetained: 0, mailTurns: 0, terminalMailUnsettled: 0, boundedGiveUps: 0 },
      };
      // Fresh router per tick, actual #2928 durable episode memory and delivery.
      // The synthetic owner seam is limited to exact current protected rows.
      const routeEscalation = createSchedulerEpisodeRouter({
        projectId, repository, handoffFile: file, sweep, bindings, readCurrent: () => rows,
        protectionOwner: (subject) => () => rows.some((item) => sameWorkerAssignmentIdentity(item, subject)),
        diagnostic: (message) => { throw new Error(message); },
      });
      const boundary: SchedulerBoundary = {
        ...schedulerEscalationBoundary(root, pair, fixture.adapter),
        listCandidates: () => [], assignmentLifecycleSweep: sweep, routeEscalation,
        fleetObserver: { tick: async (input) => completeObserver(input.tickSequence ?? 1) },
        fleetNudgeActuator: { tick: async (input) => ({
          ...targetUnresolvedNudge(input.tickSequence),
          result: 'one-budgeted-gated-nudge-per-new-eligible-episode',
          candidateOrder: bindings.map((binding) => binding.unitRef),
          outcomes: bindings.map((binding) => ({ unitRef: binding.unitRef, class: 'idle', outcome: 'dispatch_unknown' })),
          targetBindingAvailable: bindings.length > 0,
        }) },
        publishHandoff: ({ reason: selectedReason, tickSequence, schedulerGeneration: generation, assignment, reconciliations }) =>
          publishFleetReconciliationHandoff({
            file, projectId, repository, activationLineage, schedulerGeneration: generation, tickSequence,
            reason: selectedReason, episodePolicy: 1, reconciliations,
            ...(assignment ? { role: 'worker', issueNumber: assignment.issueNumber, taskId: assignment.taskId,
              assignmentId: assignment.assignmentId, assignmentGeneration: assignment.generation } : {}),
          }),
      };
      return runSchedulerTick(boundary, epochEnv(root));
    };
    expect((await tick([first, second])).fleetEscalation).toMatchObject({ publication: 'submitted', reason: 'target_unresolved', attemptCount: 1 });
    expect(readFleetReconciliationHandoff(file)?.assignmentId).toBe(first.assignmentId);
    expect((await tick([first, second])).fleetEscalation).toMatchObject({ publication: 'submitted', attemptCount: 1 });
    expect(readFleetReconciliationHandoff(file)?.assignmentId).toBe(second.assignmentId);
    for (let n = 0; n < 5; n += 1) {
      expect((await tick(n % 2 ? [second, first] : [first, second])).fleetEscalation)
        .toMatchObject({ publication: 'not_attempted', attemptCount: 0 });
    }
    expect(fixture.calls.dispatch).toBe(2);
    expect((await tick([first, second], 'dispatch_unknown')).fleetEscalation).toMatchObject({ publication: 'submitted', reason: 'dispatch_unknown' });
    expect((await tick([first, second], 'dispatch_unknown')).fleetEscalation).toMatchObject({ publication: 'submitted', reason: 'dispatch_unknown' });
    expect((await tick([first, second], 'dispatch_unknown')).fleetEscalation).toMatchObject({ publication: 'not_attempted', attemptCount: 0 });
    expect(fixture.calls.dispatch).toBe(4);
    // Return to protected retirement after positive active recovery.
    expect((await tick([first, second])).fleetEscalation).toMatchObject({ publication: 'submitted', reason: 'target_unresolved' });
    expect((await tick([first, second])).fleetEscalation).toMatchObject({ publication: 'submitted', reason: 'target_unresolved' });
    expect((await tick([first, second])).fleetEscalation).toMatchObject({ publication: 'not_attempted', attemptCount: 0 });
    const replacement = row('a', 2);
    expect((await tick([replacement, second])).fleetEscalation).toMatchObject({ publication: 'submitted', reason: 'target_unresolved' });
    expect(readFleetReconciliationHandoff(file)?.assignmentGeneration).toBe(2);
    expect((await tick([replacement, second])).fleetEscalation).toMatchObject({ publication: 'not_attempted', attemptCount: 0 });
    expect(fixture.calls.dispatch).toBe(7);
    expect((await tick([])).orchestratorRequired).toBeFalsy();
    expect((await tick([replacement, second])).fleetEscalation).toMatchObject({ publication: 'submitted' });
    expect((await tick([replacement, second])).fleetEscalation).toMatchObject({ publication: 'submitted' });
    expect((await tick([replacement, second])).fleetEscalation).toMatchObject({ publication: 'not_attempted', attemptCount: 0 });
    expect(fixture.calls.dispatch).toBe(9);
    expect(fixture.calls.forbidden).toBe(0);
  });

  it('does not replay a legacy diagnostic handoff without fresh admission', async () => {
    const root = tempRoot();
    const assignmentStorePath = await operatorAssignment(root);
    const evidence = handoff(root);
    const fixture = adapterFixture();
    const first = await runFleetEscalationDelivery(invocation(
      evidence,
      assignmentStorePath,
      fixture.adapter,
      1,
      'explicit-1',
    ));
    const second = await runFleetEscalationDelivery({ ...invocation(
      evidence, assignmentStorePath, fixture.adapter, 1, 'explicit-2',
    ), admission: undefined });
    expect(first.publication).toBe('submitted');
    expect(second.publication).toBe('not_attempted');
    expect(second.contentDigest).toBeNull();
    expect(first.invocationId).not.toBe(second.invocationId);
    expect(fixture.calls.dispatch).toBe(1);
    expect(first.retryAuthority).toBe('none');
    expect(second.retryAuthority).toBe('none');
  });

  it.each(['timeout', 'throw'] as const)(
    'routes observer %s handoff through S3 exactly once and preserves the process failure signal',
    async (mode) => {
      const root = tempRoot();
      let handoffCalls = 0;
      let escalationCalls = 0;
      let cancelCalls = 0;
      const boundary: SchedulerBoundary = {
        projectId,
        repository,
        activationLineage,
        schedulerIntervalMs: 4,
        listCandidates: () => { throw new Error('review_loop_must_not_run'); },
        readCurrentPr: async () => { throw new Error('read_pr_must_not_run'); },
        readChecks: async () => { throw new Error('read_checks_must_not_run'); },
        listReviewRuns: () => [],
        start: async () => { throw new Error('start_must_not_run'); },
        fleetObserver: {
          schedulerGeneration,
          getEffectiveBudgetMs: () => 1,
          cancel: () => { cancelCalls += 1; },
          tick: mode === 'timeout'
            ? async () => new Promise<never>(() => {})
            : async () => { throw new Error('synthetic_observer_throw'); },
        },
        publishHandoff: ({ reason, tickSequence }) => {
          handoffCalls += 1;
          const record = handoff(root, reason, tickSequence);
          return { ok: true, record };
        },
        fleetEscalation: async ({ evidence, expected: identity }) => {
          escalationCalls += 1;
          expect(evidence?.reason).toBe('observer_untrusted');
          expect(identity.tickSequence).toBe(1);
          return syntheticEscalation('not_attempted', identity.tickSequence, 'observer_untrusted');
        },
      };
      const observerFailure = mode === 'timeout' ? 'observer_timeout' : 'observer_threw';
      const result = await runSchedulerTick(boundary, epochEnv(root));
      expect(result).toMatchObject({
        attempted: 0,
        started: 0,
        skipped: 0,
        observerFailure,
        orchestratorRequired: true,
        fleetEscalation: {
          reason: 'observer_untrusted',
          publication: 'not_attempted',
          attemptCount: 0,
        },
      });
      const serialized = JSON.stringify({ scheduler: { result: 'epoch-gated-tick', ...result } });
      expect(serialized).toContain('"fleetEscalation"');
      expect(serialized).toContain(`"observerFailure":"${observerFailure}"`);
      expect(schedulerFleetPhaseFailure(result)).toBe(`scheduler_observer_untrusted:${observerFailure}`);
      expect(handoffCalls).toBe(1);
      expect(escalationCalls).toBe(1);
      expect(cancelCalls).toBe(1);
    },
  );

  it('returns the S3 result when S2 fails after the admitted handoff instead of throwing it away', async () => {
    const root = tempRoot();
    let escalationCalls = 0;
    const boundary: SchedulerBoundary = {
      projectId,
      repository,
      activationLineage,
      listCandidates: () => { throw new Error('review_loop_must_not_run'); },
      readCurrentPr: async () => { throw new Error('read_pr_must_not_run'); },
      readChecks: async () => { throw new Error('read_checks_must_not_run'); },
      listReviewRuns: () => [],
      start: async () => { throw new Error('start_must_not_run'); },
      fleetObserver: {
        schedulerGeneration,
        tick: async (input) => completeObserver(input.tickSequence ?? 1),
      },
      fleetNudgeActuator: {
        tick: async (input) => ({
          result: 'observer-untrusted',
          status: 'failed',
          schedulerGeneration,
          tickSequence: input.tickSequence,
          effectiveS2BudgetMs: 1,
          settlementReserveMs: 1,
          candidateOrder: [],
          outcomes: [],
          claimStarts: 0,
          sendAttempts: 0,
          dispatched: 0,
          returnedWithinBudget: true,
          targetBindingAvailable: false,
        }),
      },
      publishHandoff: ({ reason, tickSequence }) => ({
        ok: true,
        record: handoff(root, reason, tickSequence),
      }),
      fleetEscalation: async ({ expected: identity }) => {
        escalationCalls += 1;
        return syntheticEscalation('not_attempted', identity.tickSequence, 'observer_untrusted');
      },
    };
    const result = await runSchedulerTick(boundary, epochEnv(root));
    expect(result).toMatchObject({
      attempted: 0,
      started: 0,
      skipped: 0,
      orchestratorRequired: true,
      fleetNudge: { status: 'failed', result: 'observer-untrusted' },
      fleetEscalation: { publication: 'not_attempted', attemptCount: 0 },
    });
    expect(escalationCalls).toBe(1);
  });

  it.each([
    ['not_attempted', undefined],
    ['submitted', { status: 'dispatched' } as RuntimeDispatchResult],
    ['pre_dispatch_failure', { status: 'send_failed', reason: 'synthetic-send-failure' } as RuntimeDispatchResult],
    ['ambiguous', { status: 'dispatch_unknown', reason: 'synthetic-unknown' } as RuntimeDispatchResult],
  ] as const)('returns each real S3 terminal class through runSchedulerTick (%s)', async (expectedPublication, dispatch) => {
    const root = tempRoot();
    const assignmentStorePath = await operatorAssignment(root);
    if (expectedPublication === 'not_attempted') rmSync(assignmentStorePath.selectedProjectFile);
    const fixture = dispatch === undefined ? adapterFixture() : adapterFixture({ dispatch });
    const result = await runSchedulerTick(
      schedulerEscalationBoundary(root, assignmentStorePath, fixture.adapter),
      epochEnv(root),
    );
    expect(result.fleetEscalation?.publication).toBe(expectedPublication);
    expect(result.fleetEscalation?.attemptCount).toBe(expectedPublication === 'not_attempted' ? 0 : 1);
    expect(result.fleetEscalation?.retryAuthority).toBe('none');
  });

  it('does not re-invoke S3 when outer scheduler stdout serialization fails', async () => {
    const root = tempRoot();
    const assignmentStorePath = await operatorAssignment(root);
    const fixture = adapterFixture({ dispatch: { status: 'dispatched' } });
    let escalationCalls = 0;
    const result = await runSchedulerTick(
      schedulerEscalationBoundary(root, assignmentStorePath, fixture.adapter, () => { escalationCalls += 1; }),
      epochEnv(root),
    );
    expect(result.fleetEscalation?.publication).toBe('submitted');
    expect(escalationCalls).toBe(1);
    expect(() => writeSchedulerTickResult(result, () => {
      throw new Error('synthetic_stdout_write_failure');
    })).toThrow('synthetic_stdout_write_failure');
    expect(escalationCalls).toBe(1);
    expect(fixture.calls.dispatch).toBe(1);
  });

  it('keeps review candidate order, reads, decisions, counters, and start sequence independent of S3 outcome', async () => {
    const outcomes = [
      syntheticEscalation('submitted'),
      syntheticEscalation('pre_dispatch_failure'),
      syntheticEscalation('ambiguous'),
      syntheticEscalation('not_attempted'),
    ];
    let baselineEvents: string[] | undefined;
    for (const outcome of outcomes) {
      const root = tempRoot();
      const events: string[] = [];
      const head = 'c'.repeat(40);
      const boundary: SchedulerBoundary = {
        projectId,
        repository,
        activationLineage,
        listCandidates: () => {
          events.push('listCandidates');
          return [{ sessionId: 'worker-1260', repoSlug: repository, prNumber: 1609, boundHeadSha: head }];
        },
        readCurrentPr: async () => {
          events.push('readCurrentPr');
          return { number: 1609, headRefOid: head, state: 'OPEN', isDraft: false, body: 'Closes #1260' };
        },
        readChecks: async () => {
          events.push('readChecks');
          return [
            { name: 'verify orchestrator-pack structure', state: 'success' },
            { name: 'pr scope guard', state: 'success' },
            { name: 'run pack contract tests', state: 'success' },
            { name: 'self-architect lint', state: 'success' },
          ];
        },
        listReviewRuns: () => {
          events.push('listReviewRuns');
          return [];
        },
        start: async () => {
          events.push('start');
          return { ok: true };
        },
        fleetObserver: {
          schedulerGeneration,
          tick: async (input) => {
            events.push('fleetObserver');
            return completeObserver(input.tickSequence ?? 1);
          },
        },
        fleetNudgeActuator: {
          tick: async (input) => {
            events.push('fleetNudge');
            return targetUnresolvedNudge(input.tickSequence);
          },
        },
        publishHandoff: ({ reason, tickSequence }) => {
          events.push('publishHandoff');
          return { ok: true, record: handoff(root, reason, tickSequence) };
        },
        fleetEscalation: async () => {
          events.push('fleetEscalation');
          return outcome;
        },
      };
      const result = await runSchedulerTick(boundary, epochEnv(root));
      expect(result).toMatchObject({ attempted: 1, started: 1, skipped: 0 });
      if (baselineEvents === undefined) baselineEvents = [...events];
      else expect(events).toEqual(baselineEvents);
    }
  });

  it('returns the production-wired proof through the real scheduler result surface', async () => {
    const proof = await runFleetEscalationProof();
    expect(proof.schema).toBe('fleet-escalation-proof/v1');
    expect(proof.datum).toBe('$.fleetEscalation.result');
    expect(proof.expected).toBe('operator-escalation-only');
    expect(proof.productionBoundary).toBe('scheduler-to-current-operator-publication-seam');
    expect(proof.resultSurface).toBe('runSchedulerTick-return');
    expect(proof.fleetEscalation.result).toBe('operator-escalation-only');
    expect(proof.publication).toBe('submitted');
    expect(proof.attemptCount).toBe(1);
    expect(proof.forbiddenActuatorCalls).toBe(0);
    expect(proof.aoOrPowerShellCalls).toBe(0);
    expect(proof.retryAuthority).toBe('none');
    expect('evidenceRecording' in proof.fleetEscalation).toBe(false);
  });

  it('proof CLI emits exactly one terminal JSON record and no external-send evidence', async () => {
    const result = await runProcess({
      command: process.execPath,
      args: ['--experimental-strip-types', 'scripts/pr2-foundation/fleet-escalation-proof.ts'],
      cwd: process.cwd(),
      inheritParentEnv: true,
      allowEmptyStdout: false,
      timeoutMs: 30_000,
    });
    expect(result.ok).toBe(true);
    expect(result.stderr).toBe('');
    const lines = result.stdout.trim().split(/\r?\n/u);
    expect(lines).toHaveLength(1);
    const proof = JSON.parse(lines[0]!) as Record<string, unknown>;
    expect(proof.schema).toBe('fleet-escalation-proof/v1');
    expect(proof.producer).toBe('orchestrator-pack');
    expect(proof.datum).toBe('$.fleetEscalation.result');
    expect(proof.expected).toBe('operator-escalation-only');
    expect(proof.forbiddenActuatorCalls).toBe(0);
    expect(proof.aoOrPowerShellCalls).toBe(0);
    expect(proof.retryAuthority).toBe('none');
  });

  it('keeps production S3 source on the single landed publication seam', () => {
    const source = readFileSync(
      path.join(process.cwd(), 'scripts/pr2-foundation/fleet-escalation-delivery.ts'),
      'utf8',
    );
    expect(source.match(/publishOperatorMessageOnce\(/gu)).toHaveLength(1);
    expect(source).not.toContain('.ps1');
    expect(source).not.toContain('spawnWorker(');
    expect(source).not.toContain('stopWorker(');
    expect(source).not.toContain('removeWorkspace(');
    expect(source).not.toContain('startPackReview(');
    expect(source).not.toContain('evidenceRecording');
  });
});
