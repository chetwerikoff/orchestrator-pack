// @vitest-ci-lane heavy
// @vitest-pre-topology-seconds 60

import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { runProcess } from '../kernel/subprocess.ts';
import {
  publishCurrentWorkerAssignment,
  currentWorkerAssignmentByDeliverable,
  resolveWorkerAssignmentStorePath,
} from '../lib/worker-assignment-store.ts';
import { ensureProjectStateBinding } from '../lib/project-state-binding.ts';
import {
  readFleetReconciliationHandoff,
  resolveFleetReconciliationHandoffPath,
} from './fleet-reconciliation-handoff.ts';
import type { FleetObserverSource } from './fleet-observer.ts';
import type { RuntimeCallOptions, RuntimeWorker, RuntimeWorkerIdentity } from '../runtime/contracts.ts';
import {
  buildDeliveryPointer,
  runOrchestrationMailReconcileTick,
  type UnsentComposerSubmitDeps,
} from '../cursor-unsent-composer-submit.ts';
import { loadProductionBoundary, productionFleetObserverSource, runSchedulerTick, schedulerFleetPhaseFailure, writeSchedulerTickResult, type SchedulerBoundary } from './scheduler.ts';

const roots: string[] = [];
beforeEach(() => {
  // CLI processes remain real. Only the test-owned scheduler's budget clock is
  // virtual, so process startup cannot spend an S1/S2 deadline.
  vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout', 'setInterval', 'clearInterval'] });
});
afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function makeRoot(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'opk-1420-process-'));
  roots.push(root);
  return root;
}

function writeEpoch(file: string, epochId: string, nonce: string): void {
  writeFileSync(file, JSON.stringify({
    schemaVersion: 1,
    currentEpochId: epochId,
    records: [{
      epochId,
      nonce,
      hostId: 'host-1420',
      repoRoot: process.cwd(),
      installedCommitSha: 'a'.repeat(40),
      snapshotDigests: {},
      importDigests: {},
      registryHash: 'a',
      preCommitLogDigest: 'b',
      commitAt: '2026-08-15T00:00:00.000Z',
    }],
  }));
}

function installOrcaFixture(root: string): string {
  const executable = path.join(root, 'orca');
  const source = `#!${process.execPath}
import fs from 'node:fs';
import path from 'node:path';
const args = process.argv.slice(2).filter((value) => value !== '--json');
const fixturePath = String(process.env.OPK_PROCESS_FIXTURE_PATH ?? '');
const state = JSON.parse(fs.readFileSync(fixturePath, 'utf8'));
const get = (name) => { const index = args.indexOf(name); return index < 0 ? '' : String(args[index + 1] ?? ''); };
const operation = args.slice(0, 2).join(' ');
const save = () => {
  const temporaryPath = fixturePath + '.' + String(process.pid) + '.tmp';
  fs.writeFileSync(temporaryPath, JSON.stringify(state));
  fs.renameSync(temporaryPath, fixturePath);
};
const out = (value) => { save(); process.stdout.write(JSON.stringify(value) + '\\n'); };
const terminal = (worker) => ({
  handle: worker.id,
  incarnationId: worker.generation,
  worktreePath: worker.worktreePath ?? process.cwd(),
  title: 'fixture-' + worker.id,
  status: worker.liveness === 'gone' ? 'exited' : 'running',
  ...(worker.command ? { command: worker.command } : {}),
});
if (!fixturePath) process.exit(2);
switch (operation) {
  case 'worktree current':
    out({ ok: true, result: { worktree: { path: process.cwd(), head: 'a'.repeat(40), linkedIssue: null } } });
    break;
  case 'terminal list':
    const requestedWorktree = get('--worktree');
    const requestedPath = requestedWorktree.startsWith('path:')
      ? requestedWorktree.slice('path:'.length)
      : requestedWorktree;
    state.listWorkerWorktrees = [...(state.listWorkerWorktrees ?? []), requestedPath];
    const terminals = state.workers
      .filter((worker) => worker.liveness !== 'gone')
      .filter((worker) => !requestedPath || path.resolve(worker.worktreePath ?? process.cwd()) === path.resolve(requestedPath))
      .map(terminal);
    out({ ok: true, result: { terminals } });
    break;
  case 'terminal show': {
    const worker = state.workers.find((candidate) => candidate.id === get('--terminal') && candidate.liveness !== 'gone');
    out(worker
      ? { ok: true, result: { terminal: terminal(worker) } }
      : { ok: false, error: { code: 'terminal_not_found', message: 'terminal not found' } });
    break;
  }
  case 'orchestration inbox':
    state.inboxReads = Number(state.inboxReads ?? 0) + 1;
    const messages = state.mailMessagesVisibleAfter === undefined || state.inboxReads >= state.mailMessagesVisibleAfter
      ? state.mailMessages ?? []
      : [];
    out({ ok: true, result: { messages } });
    break;
  case 'orchestration check':
    if (state.retrievability === 'consumer_fenced') {
      const response = state.consumerFencedResponse ?? {
        ok: false,
        error: { code: 'consumer_fenced', message: 'This terminal is attested as <A> and cannot act as <B>' },
      };
      state.consumerFencedResponses = [...(state.consumerFencedResponses ?? []), response];
      out(response);
    } else {
      out({ ok: true, result: { messages: state.mailMessages ?? [] } });
    }
    break;
  case 'orchestration worker-show': {
    state.resolveCalls = Number(state.resolveCalls ?? 0) + 1;
    const dispatch = get('--dispatch');
    if (state.exactGoneDispatch === dispatch) {
      out({ ok: true, result: {
        dispatch: { id: dispatch, status: 'failed' },
        worker: { state: 'abandoned', stage: 'terminal_missing' },
        observation: { exactWorker: false, status: 'missing' },
        terminalResource: { releaseState: 'not_requested' },
      } });
      break;
    }
    const dropAt = Number(state.dropResolutionAtCall ?? 0);
    const resolutionAllowed = dropAt <= 0 || state.resolveCalls < dropAt;
    const matches = resolutionAllowed
      ? state.workers.filter((candidate) => candidate.bindingKey === dispatch && candidate.liveness !== 'gone')
      : [];
    const worker = matches.length === 1 ? matches[0] : null;
    out(worker
      ? { ok: true, result: {
          dispatch: {
            id: dispatch,
            run_id: worker.runId ?? 'run-fixture',
            status: worker.dispatchStatus ?? 'dispatched',
            last_heartbeat_at: worker.lastHeartbeatAt === undefined
              ? (state.defaultHeartbeatAt ??= new Date(Number(process.env.OPK_PROCESS_FIXTURE_NOW_MS)).toISOString())
              : worker.lastHeartbeatAt,
          },
          worker: {
            agent_terminal_handle: worker.id,
            worktree_id: worker.worktreeId ?? null,
            state: worker.state ?? 'ready',
            stage: worker.stage ?? 'input_accepted',
          },
          terminal: { handle: worker.id },
          observation: { exactWorker: true, status: worker.observationStatus ?? 'live' },
          ...(worker.releaseState ? { terminalResource: {
            terminalHandle: worker.id,
            worktreeId: worker.worktreeId ?? 'worktree-fixture',
            originDispatchId: dispatch,
            ownerDispatchId: dispatch,
            releaseState: worker.releaseState,
          } } : {}),
        } }
      : { ok: true, result: { observation: { exactWorker: false, status: 'unknown' } } });
    break;
  }
  case 'terminal read': {
    const worker = state.workers.find((candidate) => candidate.id === get('--terminal') && candidate.liveness !== 'gone');
    if (!worker) {
      out({ ok: false, error: { code: 'terminal_not_found', message: 'terminal not found' } });
      break;
    }
    const cursor = get('--cursor');
    const start = cursor ? Math.max(0, Number(cursor) || 0) : 0;
    const lines = worker.lines.slice(start);
    out({ ok: true, result: { terminal: {
      handle: worker.id,
      status: 'running',
      tail: lines,
      nextCursor: String(worker.lines.length),
      latestCursor: String(worker.lines.length),
      source: 'screen',
    } } });
    break;
  }
  case 'terminal wait': {
    const worker = state.workers.find((candidate) => candidate.id === get('--terminal'));
    if (!worker || worker.liveness === 'gone') {
      out({ ok: true, result: { wait: { handle: get('--terminal'), status: 'exited', satisfied: false } } });
      break;
    }
    out({ ok: true, result: { wait: {
      handle: worker.id,
      status: 'running',
      satisfied: worker.liveness === 'idle',
    } } });
    break;
  }
  case 'orchestration send': {
    state.runMessages = [...(state.runMessages ?? []), {
      runId: get('--run'),
      dispatchId: get('--dispatch-id'),
      type: get('--type'),
      payload: get('--payload'),
    }];
    out({ ok: true, result: { message_id: 'msg-' + String((state.runMessages ?? []).length) } });
    break;
  }
    case 'terminal send': {
    state.sendCalls = Number(state.sendCalls ?? 0) + 1;
    const worker = state.workers.find((candidate) => candidate.id === get('--terminal') && candidate.liveness !== 'gone');
    if (!worker) {
      out({ ok: false, error: { code: 'terminal_not_found', message: 'terminal not found' } });
      break;
    }
    if (state.dispatchOutcome === 'dispatch_unknown') {
      process.stdout.write('{');
      process.exit(0);
    }
    if (state.dispatchOutcome === 'send_failed') {
      out({ ok: false, error: { code: 'send_rejected', message: 'send rejected' } });
      break;
    }
    const message = get('--text');
    if (args.includes('--text') && !args.includes('--enter')) {
      state.pointerWrites = Number(state.pointerWrites ?? 0) + 1;
    }
    if (args.includes('--enter')) {
      state.enterDispatches = Number(state.enterDispatches ?? 0) + 1;
    }
    state.dispatches = [...(state.dispatches ?? []), { workerId: worker.id, message }];
    worker.lines = state.consumePointerOnSubmit && !message ? [] : [...worker.lines, message];
    if (state.corruptJournalAfterSend) {
      fs.writeFileSync(String(process.env.OPK_WORKER_MESSAGE_DISPATCH_JOURNAL ?? ''), '{not-json', 'utf8');
    }
    out({ ok: true, result: { send: { accepted: true } } });
    break;
  }
  default:
    out({ ok: false, error: { code: 'unexpected_operation', message: operation } });
}
`;
  writeFileSync(executable, source, 'utf8');
  chmodSync(executable, 0o755);
  return executable;
}

async function runTickProcess(env: NodeJS.ProcessEnv) {
  return runProcess({
    command: process.execPath,
    args: [path.resolve('scripts/pr2-foundation/scheduler.ts'), 'tick'],
    cwd: process.cwd(),
    env,
    inheritParentEnv: false,
    allowEmptyStdout: true,
    timeoutMs: 30_000,
  });
}

async function runTick(env: NodeJS.ProcessEnv, s2ElapsedMs = 0): Promise<Record<string, unknown>> {
  for (const key of new Set([...Object.keys(process.env), ...Object.keys(env)])) {
    vi.stubEnv(key, env[key]);
  }
  try {
    // Reconstruct the production boundary each tick, as a fresh scheduler child
    // does, exercising persisted continuity rather than reusing in-memory state.
    const { boundary } = await loadProductionBoundary();
    if (s2ElapsedMs > 0) {
      const actuator = boundary.fleetNudgeActuator!;
      boundary.fleetNudgeActuator = { tick: (input) => {
        // Spend a precise amount of the scheduler-supplied phase budget before
        // entering the real production actuator; never change its deadlines.
        vi.advanceTimersByTime(s2ElapsedMs);
        return actuator.tick(input);
      } };
    }
    const result = await runSchedulerTick(boundary, env);
    const failure = schedulerFleetPhaseFailure(result);
    if (failure) throw new Error(failure);
    let stdout = '';
    writeSchedulerTickResult(result, (value) => { stdout += value; });
    return JSON.parse(stdout) as Record<string, unknown>;
  } finally {
    vi.unstubAllEnvs();
  }
}

async function runTickFailure(env: NodeJS.ProcessEnv): Promise<string> {
  try {
    await runTick(env);
  } catch (error) {
    return String(error);
  }
  throw new Error('expected scheduler tick failure');
}

function schedulerResult(value: Record<string, unknown>): Record<string, unknown> {
  const scheduler = value.scheduler;
  expect(scheduler && typeof scheduler === 'object').toBe(true);
  return scheduler as Record<string, unknown>;
}

function observerResult(value: Record<string, unknown>): Record<string, unknown> {
  const observer = schedulerResult(value).observer;
  expect(observer && typeof observer === 'object').toBe(true);
  return observer as Record<string, unknown>;
}

interface FixtureState {
  workers: Array<{
    id: string;
    generation: string;
    bindingKey: string;
    lines: string[];
    liveness: string;
    command?: string;
    worktreePath?: string;
    worktreeId?: string;
    runId?: string;
    state?: string;
    stage?: string;
    observationStatus?: string;
    dispatchStatus?: string;
    releaseState?: string;
    lastHeartbeatAt?: string | null;
  }>;
  dispatchOutcome?: string;
  dispatches?: Array<{ workerId: string; message: string }>;
  listWorkerWorktrees?: string[];
  runMessages?: Array<{ runId: string; dispatchId: string; type: string; payload: string }>;
  mailMessages?: Array<{ id: string; run_id: string; to_handle: string; read: number }>;
  mailMessagesVisibleAfter?: number;
  inboxReads?: number;
  retrievability?: string;
  consumerFencedResponse?: { ok: false; error: { code: 'consumer_fenced'; message: string } };
  consumerFencedResponses?: Array<{ ok: false; error: { code: 'consumer_fenced'; message: string } }>;
  consumePointerOnSubmit?: boolean;
  pointerWrites?: number;
  enterDispatches?: number;
  sendCalls?: number;
  resolveCalls?: number;
  dropResolutionAtCall?: number;
  exactGoneDispatch?: string;
  corruptJournalAfterSend?: boolean;
}
function fixture(file: string): FixtureState {
  return JSON.parse(readFileSync(file, 'utf8')) as FixtureState;
}

function processEnv(root: string, fixturePath: string, epochPath: string, configPath: string, epochId: string, nonce: string): NodeJS.ProcessEnv {
  const runtimeCli = installOrcaFixture(root);
  const wakeState = path.join(root, 'wake-supervisor');
  const configHome = path.join(root, 'config');
  const projectCards = path.join(configHome, 'orchestrator-pack', 'projects');
  mkdirSync(projectCards, { recursive: true });
  writeFileSync(path.join(projectCards, 'orchestrator-pack.json'), JSON.stringify({
    projectId: 'orchestrator-pack',
    repository: 'chetwerikoff/orchestrator-pack',
    primaryRoot: process.cwd(),
    defaultBranch: 'main',
    orcaWorkspacePattern: '.*',
    orchestratorTitlePattern: '.*',
    browserGpt: { projectUrl: 'http://127.0.0.1/' },
  }));
  ensureProjectStateBinding(wakeState, {
    projectId: 'orchestrator-pack',
    repository: 'chetwerikoff/orchestrator-pack',
  });
  return {
    ...process.env,
    PATH: `${root}${path.delimiter}${process.env.PATH ?? ''}`,
    OPK_RUNTIME_CLI_COMMAND: runtimeCli,
    OPK_PROCESS_FIXTURE_PATH: fixturePath,
    OPK_PROCESS_FIXTURE_NOW_MS: String(Date.now()),
    OPK_PROJECT_ID: 'orchestrator-pack',
    XDG_CONFIG_HOME: configHome,
    OPK_BASE_DIR: path.join(root, 'opk'),
    OPK_SIDE_PROCESS_STATE_DIR: path.join(root, 'side-state'),
    OPK_WAKE_SUPERVISOR_STATE_DIR: wakeState,
    OPK_WORKER_NUDGE_CLAIM_DIR: path.join(root, 'claims'),
    OPK_WORKER_MESSAGE_DISPATCH_JOURNAL: path.join(root, 'dispatch-journal.json'),
    OPK_DISPATCH_TERMINAL_MAIL_LEDGER: path.join(wakeState, 'dispatch-terminal-mail-ledger.json'),
    OPK_REPOSITORY: 'chetwerikoff/orchestrator-pack',
    OPK_FLEET_OBSERVER_CONFIG: configPath,
    ORCHESTRATOR_CUTOVER_EPOCH_AUTHORITY: epochPath,
    ORCHESTRATOR_CUTOVER_EPOCH_ID: epochId,
    ORCHESTRATOR_CUTOVER_NONCE: nonce,
  };
}

function handoff(env: NodeJS.ProcessEnv) {
  return readFleetReconciliationHandoff(resolveFleetReconciliationHandoffPath('orchestrator-pack', env));
}

async function publishLocal(
  env: NodeJS.ProcessEnv,
  bindingKey = 'dispatch-1',
  taskId = 'task-1420',
  expectedCurrent?: { assignmentId: string; generation: number },
) {
  const result = await publishCurrentWorkerAssignment({
    file: resolveWorkerAssignmentStorePath('orchestrator-pack', env),
    repository: 'chetwerikoff/orchestrator-pack',
    issueNumber: 1420,
    taskId,
    kind: 'local',
    provider: 'orca',
    bindingKey,
    role: 'worker',
    ...(expectedCurrent ? { expectedCurrent } : {}),
  });
  expect(result.ok).toBe(true);
  if (!result.ok) throw new Error(result.reason);
  return result.assignment;
}

describe('scheduler bounded-child production composition', () => {
  it('does not let an in-flight periodic mail reconciliation hold scheduler tick completion', async () => {
    const root = makeRoot();
    const fixturePath = path.join(root, 'fixture.json');
    const epochPath = path.join(root, 'epoch.json');
    const configPath = path.join(root, 'fleet-config.json');
    writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, livelockTicks: 1 }));
    writeFileSync(fixturePath, JSON.stringify({ workers: [], dispatches: [] }));
    writeEpoch(epochPath, 'epoch-mail-drain', 'nonce-mail-drain');
    const env = processEnv(root, fixturePath, epochPath, configPath, 'epoch-mail-drain', 'nonce-mail-drain');
    let reconcileCalls = 0;
    const boundary: SchedulerBoundary = {
      listCandidates: () => [{ sessionId: 'mail-drain', repoSlug: 'chetwerikoff/orchestrator-pack', prNumber: 1, boundHeadSha: 'a'.repeat(40) }],
      readCurrentPr: async () => { await new Promise((resolve) => setTimeout(resolve, 25)); return { number: 1, headRefOid: 'a'.repeat(40), state: 'CLOSED', isDraft: false }; },
      readChecks: async () => [],
      listReviewRuns: () => [],
      start: async () => ({ ok: true }),
      schedulerIntervalMs: 1,
      orchestrationMailReconcile: async () => {
        reconcileCalls += 1;
        if (reconcileCalls > 1) return await new Promise(() => {});
        return { ok: true, attempted: 0, nudged: 0, skipped: 0, reasons: [], deliveryEvidence: [] };
      },
    };
    const tick = runSchedulerTick(boundary, env);
    await vi.advanceTimersByTimeAsync(25);
    await expect(tick).resolves.toMatchObject({ attempted: 1, skipped: 1 });
    expect(reconcileCalls).toBeGreaterThanOrEqual(2);
  });

  it('records every scheduler tick phase under the 70s stall deadline', async () => {
    vi.useRealTimers();
    const root = makeRoot();
    const fixturePath = path.join(root, 'fixture.json');
    const epochPath = path.join(root, 'epoch.json');
    const configPath = path.join(root, 'fleet-config.json');
    writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, livelockTicks: 1 }));
    writeFileSync(fixturePath, JSON.stringify({ workers: [], dispatches: [] }));
    writeEpoch(epochPath, 'epoch-phase-log', 'nonce-phase-log');
    const env = processEnv(root, fixturePath, epochPath, configPath, 'epoch-phase-log', 'nonce-phase-log');
    const child = await runTickProcess(env);
    expect(child.ok, child.stderr || child.error).toBe(true);
    expect(observerResult(JSON.parse(child.stdout.trim()) as Record<string, unknown>)).toMatchObject({ status: 'complete' });
    const logPath = path.join(String(env.OPK_SIDE_PROCESS_STATE_DIR), 'scheduler-tick-phases.jsonl');
    expect(existsSync(logPath)).toBe(true);
    const rows = readFileSync(logPath, 'utf8').trim().split(/\r?\n/u).map((line) => JSON.parse(line) as {
      phase: string;
      durationMs: number;
      outcome: string;
      startedAt: string;
    });
    const phases = new Set(rows.map((row) => row.phase));
    for (const phase of ['load-production-boundary', 'assignment-lifecycle-reconciliation', 'startup-mail-reconcile', 'scheduler-tick']) {
      expect(phases.has(phase), `missing phase ${phase}`).toBe(true);
    }
    for (const row of rows) {
      expect(row.outcome).toBe('completed');
      expect(row.durationMs).toBeGreaterThanOrEqual(0);
      expect(row.durationMs).toBeLessThan(70_000);
      expect(row.startedAt).toMatch(/^\d{4}-\d{2}-\d{2}T/);
    }
  });

  it('publishes an empty census when no current assignment is available', async () => {
    const root = makeRoot();
    const fixturePath = path.join(root, 'fixture.json');
    const epochPath = path.join(root, 'epoch.json');
    const configPath = path.join(root, 'fleet-config.json');
    writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, livelockTicks: 1 }));
    writeFileSync(fixturePath, JSON.stringify({ workers: [], dispatches: [] }));
    writeEpoch(epochPath, 'epoch-repo-root', 'nonce-repo-root');
    const env = processEnv(root, fixturePath, epochPath, configPath, 'epoch-repo-root', 'nonce-repo-root');
    delete env.OPK_REPOSITORY;
    const result = await runTick(env);
    expect(observerResult(result)).toMatchObject({ result: 'census-published-observer-only', status: 'complete', snapshotCommitted: true });
  });

  it('ignores an external operator terminal when no assignments are stored', async () => {
    const root = makeRoot();
    const fixturePath = path.join(root, 'fixture.json');
    const epochPath = path.join(root, 'epoch.json');
    const configPath = path.join(root, 'fleet-config.json');
    writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, livelockTicks: 1 }));
    writeFileSync(fixturePath, JSON.stringify({ workers: [{ id: 'operator-panel', generation: 'generation-external', bindingKey: 'not-assigned', lines: [], liveness: 'busy', worktreePath: '/home/che/orca/workspaces/orchestrator-pack/mgr1415-sup' }], dispatches: [] }));
    writeEpoch(epochPath, 'epoch-external-only', 'nonce-external-only');
    const env = processEnv(root, fixturePath, epochPath, configPath, 'epoch-external-only', 'nonce-external-only');
    const observer = observerResult(await runTick(env));
    expect(observer).toMatchObject({ result: 'census-published-observer-only', status: 'complete', snapshotCommitted: true });
    expect((observer.snapshot as Record<string, unknown>).census).toEqual([]);
  });

  it('publishes an assigned child-worktree worker and excludes external terminals in any tree', async () => {
    const root = makeRoot();
    const fixturePath = path.join(root, 'fixture.json');
    const epochPath = path.join(root, 'epoch.json');
    const configPath = path.join(root, 'fleet-config.json');
    writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, livelockTicks: 1 }));
    writeFileSync(fixturePath, JSON.stringify({
      workers: [
        { id: 'assigned-worker', generation: 'generation-assigned', bindingKey: 'dispatch-1', lines: ['unchanged'], liveness: 'idle', worktreePath: '/home/che/orca/workspaces/orchestrator-pack/mgr1415-sup' },
        { id: 'operator-panel', generation: 'generation-external', bindingKey: 'not-assigned', lines: [], liveness: 'busy', worktreePath: '/home/che/projects/orchestrator-pack' },
        { id: 'child-external-panel', generation: 'generation-external-child', bindingKey: 'not-assigned-child', lines: [], liveness: 'busy', worktreePath: '/home/che/orca/workspaces/orchestrator-pack/mgr1415-sup' },
      ],
      dispatches: [],
    }));
    writeEpoch(epochPath, 'epoch-shared-worktree', 'nonce-shared-worktree');
    const env = processEnv(root, fixturePath, epochPath, configPath, 'epoch-shared-worktree', 'nonce-shared-worktree');
    await publishLocal(env);
    const observer = observerResult(await runTick(env));
    const census = (observer.snapshot as Record<string, unknown>).census as Array<Record<string, unknown>>;
    expect(census).toHaveLength(1);
    expect(census[0]?.provenance).toBe('internal');
    expect(fixture(fixturePath).listWorkerWorktrees?.[0]).toBe('/home/che/orca/workspaces/orchestrator-pack/mgr1415-sup');
  });

  it.each([20, 99, 100])('keeps assignment census lookups inside one shared S1 timeout budget after %i ms', async (elapsedMs) => {
    const workers: RuntimeWorker[] = [
      { identity: { runtime: 'orca', id: 'budget-worker-a', generation: 'generation-budget-a' }, workspacePath: '/home/che/orca/workspaces/orchestrator-pack/mgr1415-sup', title: 'budget-worker-a', provenance: 'internal' },
      { identity: { runtime: 'orca', id: 'budget-worker-b', generation: 'generation-budget-b' }, workspacePath: '/home/che/orca/workspaces/orchestrator-pack/mgr1416-sup', title: 'budget-worker-b', provenance: 'internal' },
    ];
    const timeouts: number[] = [];
    const runtime: FleetObserverSource = {
      listWorkers: () => ({ status: 'ok', value: [] }),
      findWorker: (identity: RuntimeWorkerIdentity, options?: RuntimeCallOptions) => {
        timeouts.push(options?.timeoutMs ?? 0);
        if (timeouts.length === 1) vi.advanceTimersByTime(elapsedMs);
        return { status: 'ok', value: workers.find((worker) => worker.identity.id === identity.id) ?? null };
      },
      readBoundedOutput: () => ({ status: 'failed', operation: 'read_bounded_output', reason: 'unused' }),
      liveness: () => ({ status: 'unknown', worker: workers[0]!.identity }),
    };
    const source = productionFleetObserverSource(runtime, workers.map((worker, index) => ({ assignmentId: `assignment-budget-${index}`, assignmentGeneration: 1, issueNumber: 1420, taskId: `task-budget-${index}`, unitRef: `u-budget-${index}`, worker: worker.identity })));
    const result = await source.listWorkers({ workspace: 'active' }, { timeoutMs: 100 });
    if (elapsedMs < 100) {
      expect(result).toMatchObject({ status: 'ok' });
      expect(timeouts).toEqual([100, 100 - elapsedMs]);
    } else {
      expect(result).toMatchObject({ status: 'failed', reason: 'phase_budget_expired' });
      expect(timeouts).toEqual([100]);
    }
  });

  it.each([499, 500])('preserves production S2 admission at its 500 ms boundary after %i ms', async (elapsedMs) => {
    const root = makeRoot();
    const fixturePath = path.join(root, 'fixture.json');
    const epochPath = path.join(root, 'epoch.json');
    const configPath = path.join(root, 'fleet-config.json');
    writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, livelockTicks: 1 }));
    writeFileSync(fixturePath, JSON.stringify({ workers: [{ id: 'worker-1', generation: 'generation-1', bindingKey: 'dispatch-1', lines: ['unchanged'], liveness: 'busy' }], dispatches: [] }));
    writeEpoch(epochPath, 'epoch-s2-deadline', 'nonce-s2-deadline');
    const env = processEnv(root, fixturePath, epochPath, configPath, 'epoch-s2-deadline', 'nonce-s2-deadline');
    await publishLocal(env);
    await runTick(env);
    if (elapsedMs < 500) {
      const second = await runTick(env, elapsedMs);
      expect(schedulerResult(second).fleetNudge).toMatchObject({
        status: 'complete', effectiveS2BudgetMs: 625, claimStarts: 1, returnedWithinBudget: true,
      });
      // Admission is allowed just before its boundary. Do not require a real
      // CLI process to finish within the remaining one-millisecond call timeout;
      // the ordinary production-composition cases assert the exact send count.
    } else {
      await expect(runTick(env, elapsedMs)).rejects.toThrow('scheduler_fleet_phase_failed:one-budgeted-gated-nudge-per-new-eligible-episode');
      expect(fixture(fixturePath).dispatches).toHaveLength(0);
    }
  });

  it('restores one S1 lineage across reconstructed production boundaries and records one ambiguous S2 send attempt', async () => {
    const root = makeRoot(); const fixturePath = path.join(root, 'fixture.json'); const epochPath = path.join(root, 'epoch.json'); const configPath = path.join(root, 'fleet-config.json');
    writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, livelockTicks: 1, maxConcurrency: 2 }));
    writeFileSync(fixturePath, JSON.stringify({ workers: [{ id: 'worker-1', generation: 'generation-1', bindingKey: 'dispatch-1', lines: ['unchanged'], liveness: 'busy' }], dispatches: [] }));
    writeEpoch(epochPath, 'epoch-1420', 'nonce-1420'); const env = processEnv(root, fixturePath, epochPath, configPath, 'epoch-1420', 'nonce-1420'); await publishLocal(env);
    const first = await runTick(env); const second = await runTick(env); expect(fixture(fixturePath).dispatches, JSON.stringify({ second, fixture: fixture(fixturePath) })).toHaveLength(1); const third = await runTick(env); expect(fixture(fixturePath).dispatches).toHaveLength(1);
    const firstObserver = observerResult(first); const secondObserver = observerResult(second); const thirdObserver = observerResult(third);
    expect(firstObserver.schedulerGeneration).toBe(secondObserver.schedulerGeneration); expect(secondObserver.schedulerGeneration).toBe(thirdObserver.schedulerGeneration); expect([firstObserver.tickSequence, secondObserver.tickSequence, thirdObserver.tickSequence]).toEqual([1, 2, 3]);
    const secondNudge = schedulerResult(second).fleetNudge as Record<string, unknown>; expect(secondNudge.dispatched).toBe(0); expect(secondNudge.sendAttempts).toBe(1); const secondOutcomes = secondNudge.outcomes as Array<Record<string, unknown>>; expect(secondOutcomes.some((row) => row.outcome === 'dispatch_unknown')).toBe(true); const thirdNudge = schedulerResult(third).fleetNudge as Record<string, unknown>; expect(thirdNudge.dispatched).toBe(0);
  });

  it('classifies a quiet assigned child as idle and records one ambiguous S2 send attempt', async () => {
    const root = makeRoot(); const fixturePath = path.join(root, 'fixture.json'); const epochPath = path.join(root, 'epoch.json'); const configPath = path.join(root, 'fleet-config.json');
    writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, livelockTicks: 2, maxConcurrency: 2 }));
    writeFileSync(fixturePath, JSON.stringify({ workers: [{ id: 'quiet-worker', generation: 'generation-quiet', bindingKey: 'dispatch-quiet', lines: ['baseline'], liveness: 'busy', worktreePath: '/home/che/orca/workspaces/orchestrator-pack/mgr1415-sup' }], dispatches: [] }));
    writeEpoch(epochPath, 'epoch-quiet', 'nonce-quiet'); const env = processEnv(root, fixturePath, epochPath, configPath, 'epoch-quiet', 'nonce-quiet'); await publishLocal(env, 'dispatch-quiet');
    const first = await runTick(env); const firstCensus = (observerResult(first).snapshot as Record<string, unknown>).census as Array<Record<string, unknown>>; expect(firstCensus).toHaveLength(1); expect(firstCensus[0]?.class).toBe('unknown');
    const next = fixture(fixturePath); next.workers = next.workers.map((worker) => ({ ...worker, liveness: 'idle' })); writeFileSync(fixturePath, JSON.stringify(next));
    const second = await runTick(env); const secondCensus = (observerResult(second).snapshot as Record<string, unknown>).census as Array<Record<string, unknown>>; expect(secondCensus[0]?.class).toBe('idle'); const secondNudge = schedulerResult(second).fleetNudge as Record<string, unknown>; expect(secondNudge.dispatched).toBe(0); expect(secondNudge.sendAttempts).toBe(1); const secondOutcomes = secondNudge.outcomes as Array<Record<string, unknown>>; expect(secondOutcomes.some((row) => row.outcome === 'dispatch_unknown')).toBe(true); expect(fixture(fixturePath).dispatches).toHaveLength(1);
    const third = await runTick(env); expect((schedulerResult(third).fleetNudge as Record<string, unknown>).dispatched).toBe(0); expect(fixture(fixturePath).dispatches).toHaveLength(1);
  });

  it('never sends to ready + input_accepted without a dispatch heartbeat on a production boundary', async () => {
    const root = makeRoot(); const fixturePath = path.join(root, 'fixture.json'); const epochPath = path.join(root, 'epoch.json'); const configPath = path.join(root, 'fleet-config.json');
    writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, livelockTicks: 1, maxConcurrency: 2 }));
    writeFileSync(fixturePath, JSON.stringify({ workers: [{ id: 'never-started-worker', generation: 'generation-never-started', bindingKey: 'dispatch-never-started', lines: ['prompt only'], liveness: 'idle', state: 'ready', stage: 'input_accepted', observationStatus: 'live', lastHeartbeatAt: null }], dispatches: [], sendCalls: 0 }));
    writeEpoch(epochPath, 'epoch-never-started', 'nonce-never-started'); const env = processEnv(root, fixturePath, epochPath, configPath, 'epoch-never-started', 'nonce-never-started'); await publishLocal(env, 'dispatch-never-started', 'task-never-started');
    const first = await runTick(env); const second = await runTick(env);
    expect(fixture(fixturePath).sendCalls ?? 0).toBe(0); expect(fixture(fixturePath).dispatches).toHaveLength(0);
    expect(schedulerResult(first).orchestratorRequired).toBe(true); expect(schedulerResult(second).orchestratorRequired).toBe(true);
    expect(handoff(env)).toMatchObject({ reason: 'target_unresolved', decision: 'orchestrator_required', issueNumber: 1420, taskId: 'task-never-started' });
  });

  it('notifies the bound Run once, retires the released terminal assignment, and does not re-observe it in the next tick', async () => {
    const root = makeRoot(); const fixturePath = path.join(root, 'fixture.json'); const epochPath = path.join(root, 'epoch.json'); const configPath = path.join(root, 'fleet-config.json');
    writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, livelockTicks: 1, maxConcurrency: 2 }));
    writeFileSync(fixturePath, JSON.stringify({ workers: [{ id: 'settled-worker', generation: 'generation-settled', bindingKey: 'dispatch-settled', runId: 'run-settled', worktreeId: 'worktree-settled', lines: ['done'], liveness: 'idle', state: 'succeeded', stage: 'settled', observationStatus: 'exited', dispatchStatus: 'failed', releaseState: 'released' }], dispatches: [], sendCalls: 0, runMessages: [] }));
    writeEpoch(epochPath, 'epoch-settled', 'nonce-settled'); const env = processEnv(root, fixturePath, epochPath, configPath, 'epoch-settled', 'nonce-settled'); await publishLocal(env, 'dispatch-settled', 'task-settled');
    const first = await runTick(env); const second = await runTick(env);
    expect(fixture(fixturePath).sendCalls ?? 0).toBe(0); expect(fixture(fixturePath).dispatches).toHaveLength(0);
    expect(fixture(fixturePath).runMessages).toHaveLength(1);
    expect(fixture(fixturePath).resolveCalls).toBe(1);
    expect(schedulerResult(first).dispatchTerminalMailPulse).toBeUndefined();
    expect(schedulerResult(second).dispatchTerminalMailPulse).toBeUndefined();
    expect(schedulerResult(first).assignmentLifecycleSweep).toMatchObject({
      status: 'ok',
      counts: { observed: 1, terminal: 1, retired: 1 },
    });
    expect(schedulerResult(second).assignmentLifecycleSweep).toMatchObject({
      status: 'ok',
      counts: { observed: 0, terminal: 0, retired: 0 },
    });
  });
  const observedConsumerFencedResponses = [
    ['terminal-attestation', { ok: false as const, error: { code: 'consumer_fenced' as const, message: 'This terminal is attested as <A> and cannot act as <B>' } }],
    ['coordinator-unbound', { ok: false as const, error: { code: 'consumer_fenced' as const, message: 'This coordinator terminal is no longer bound to Run <R>' } }],
  ] as const;

  it('does not Enter a consumer-fenced OpenCode worker without bound control', async () => {
    const root = makeRoot(); const fixturePath = path.join(root, 'fixture.json'); const epochPath = path.join(root, 'epoch.json'); const configPath = path.join(root, 'fleet-config.json');
    const target = 'term_mail_fenced';
    const pointer = `You have 1 orchestration message. Read and act on your orchestration message. Run \`orca orchestration check --terminal ${target}\`.`;
    writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, livelockTicks: 1 }));
    writeFileSync(fixturePath, JSON.stringify({
      workers: [{ id: target, generation: 'generation-mail-fenced', bindingKey: 'dispatch-mail-fenced', command: 'opencode --agent pack-worker', lines: [pointer, 'Cursor Grok 4.6 High · 40.6% Run Everything', '~/projects/orchestrator-pack · main'], liveness: 'busy' }],
      mailMessages: [{ id: 'msg-mail-fenced', run_id: 'run-mail-fenced', to_handle: target, read: 0 }],
      mailMessagesVisibleAfter: 2,
      retrievability: 'consumer_fenced', consumePointerOnSubmit: true, dispatches: [], sendCalls: 0,
    }));
    writeEpoch(epochPath, 'epoch-mail-fenced', 'nonce-mail-fenced');
    const env = processEnv(root, fixturePath, epochPath, configPath, 'epoch-mail-fenced', 'nonce-mail-fenced');
    await publishLocal(env, 'dispatch-mail-fenced', 'task-mail-fenced');
    const first = await runTick(env);
    const firstMail = schedulerResult(first).orchestrationMailReconcile as Record<string, unknown>;
    expect(firstMail.nudged).toBe(0);
    expect(firstMail.reasons).toContain('msg-mail-fenced:opencode_control_unbound');
    expect(fixture(fixturePath).enterDispatches ?? 0).toBe(0);
    expect(fixture(fixturePath).dispatches?.filter(({ message }) => message === '')).toHaveLength(0);
    expect(fixture(fixturePath).workers[0]?.lines).toContain(pointer);
    const second = await runTick(env);
    const secondMail = schedulerResult(second).orchestrationMailReconcile as Record<string, unknown>;
    expect(secondMail.nudged).toBe(0);
    // S2 may send one full prompt; mail reconciliation must never send bare Enter.
    expect(fixture(fixturePath).enterDispatches).toBe(1);
    expect(fixture(fixturePath).dispatches).toEqual([{ workerId: target, message: expect.stringMatching(/\S/u) }]);
    expect(fixture(fixturePath).dispatches?.filter(({ message }) => message === '')).toHaveLength(0);
    expect(fixture(fixturePath).workers[0]?.lines).toContain(pointer);
    expect(schedulerResult(second).fleetNudge).toMatchObject({ sendAttempts: 1, dispatched: 0 });
    await runTick(env);
    expect(fixture(fixturePath).enterDispatches).toBe(1);
    expect(fixture(fixturePath).dispatches).toHaveLength(1);
  });

  it.each(observedConsumerFencedResponses)(
    'at the Orca CLI boundary, consumer_fenced %s does not Enter positive OpenCode without HTTP control',
    async (label, response) => {
      const root = makeRoot(); const fixturePath = path.join(root, 'fixture.json'); const epochPath = path.join(root, 'epoch.json'); const configPath = path.join(root, 'fleet-config.json');
      const target = `term_cli_fenced_${label}`; const messageId = `msg_cli_fenced_${label}`; const pointer = `You have 1 orchestration message. Read and act on your orchestration message. Run \`orca orchestration check --terminal ${target}\`.`;
      writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, livelockTicks: 1 }));
      writeFileSync(fixturePath, JSON.stringify({
        workers: [{ id: target, generation: `generation-${label}`, bindingKey: `dispatch-${label}`, command: 'opencode --agent pack-worker', lines: [pointer, 'Cursor Grok 4.6 High · 40.6% Run Everything', '~/projects/orchestrator-pack · main'], liveness: 'busy' }],
        mailMessages: [{ id: messageId, run_id: `run_cli_fenced_${label}`, to_handle: target, read: 0 }],
        mailMessagesVisibleAfter: 2,
        retrievability: 'consumer_fenced', consumerFencedResponse: response, consumePointerOnSubmit: true, dispatches: [], sendCalls: 0,
      }));
      writeEpoch(epochPath, `epoch-cli-fenced-${label}`, `nonce-cli-fenced-${label}`);
      const env = processEnv(root, fixturePath, epochPath, configPath, `epoch-cli-fenced-${label}`, `nonce-cli-fenced-${label}`);
      await publishLocal(env, `dispatch-${label}`, `task-cli-fenced-${label}`);
      const first = await runTick(env);
      const firstMail = schedulerResult(first).orchestrationMailReconcile as Record<string, unknown>;
      const observed = fixture(fixturePath).consumerFencedResponses ?? [];
      expect(response.ok).toBe(false);
      expect(response.error.code).toBe('consumer_fenced');
      expect(observed).toEqual(expect.arrayContaining([response]));
      expect(firstMail.attempted).toBe(1);
      expect(firstMail.nudged).toBe(0);
      expect(firstMail.reasons).toContain(`${messageId}:opencode_control_unbound`);
      expect(fixture(fixturePath).pointerWrites ?? 0).toBe(0);
      expect(fixture(fixturePath).enterDispatches ?? 0).toBe(0);
      expect(fixture(fixturePath).dispatches?.filter(({ message }) => message === '')).toHaveLength(0);
      expect(fixture(fixturePath).workers[0]?.lines).toContain(pointer);
      const second = await runTick(env);
      const secondMail = schedulerResult(second).orchestrationMailReconcile as Record<string, unknown>;
      expect(secondMail.nudged).toBe(0);
      // S2 full prompts are allowed; the fenced mail's partial submission is not.
      expect(fixture(fixturePath).enterDispatches).toBe(1);
      expect(fixture(fixturePath).dispatches).toEqual([{ workerId: target, message: expect.stringMatching(/\S/u) }]);
      expect(fixture(fixturePath).dispatches?.filter(({ message }) => message === '')).toHaveLength(0);
      expect(fixture(fixturePath).workers[0]?.lines).toContain(pointer);
      expect(schedulerResult(second).fleetNudge).toMatchObject({ sendAttempts: 1, dispatched: 0 });
      await runTick(env);
      expect(fixture(fixturePath).enterDispatches).toBe(1);
      expect(fixture(fixturePath).dispatches).toHaveLength(1);
    },
  );

  it.each(observedConsumerFencedResponses)(
    'at the Orca CLI boundary, consumer_fenced %s stays fail-closed for every non-matching visible pointer',
    async (label, response) => {
      const root = makeRoot(); const fixturePath = path.join(root, 'fixture.json'); const epochPath = path.join(root, 'epoch.json'); const configPath = path.join(root, 'fleet-config.json');
      const target = `term_cli_fenced_mismatch_${label}`; const otherTarget = `term_other_fenced_${label}`; const messageId = `msg_cli_fenced_mismatch_${label}`; const pointer = `You have 1 orchestration message. Read and act on your orchestration message. Run \`orca orchestration check --terminal ${otherTarget}\`.`;
      writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, livelockTicks: 1 }));
      writeFileSync(fixturePath, JSON.stringify({
        workers: [{ id: target, generation: `generation-mismatch-${label}`, bindingKey: `dispatch-mismatch-${label}`, command: 'cursor-agent', lines: [pointer, 'Cursor Grok 4.6 High · 40.6% Run Everything', '~/projects/orchestrator-pack · main'], liveness: 'busy' }],
        mailMessages: [{ id: messageId, run_id: `run_cli_fenced_mismatch_${label}`, to_handle: target, read: 0 }],
        mailMessagesVisibleAfter: 2,
        retrievability: 'consumer_fenced', consumerFencedResponse: response, consumePointerOnSubmit: true, dispatches: [], sendCalls: 0,
      }));
      writeEpoch(epochPath, `epoch-cli-fenced-mismatch-${label}`, `nonce-cli-fenced-mismatch-${label}`);
      const env = processEnv(root, fixturePath, epochPath, configPath, `epoch-cli-fenced-mismatch-${label}`, `nonce-cli-fenced-mismatch-${label}`);
      await publishLocal(env, `dispatch-mismatch-${label}`, `task-cli-fenced-mismatch-${label}`);
      const first = await runTick(env);
      const firstMail = schedulerResult(first).orchestrationMailReconcile as Record<string, unknown>;
      const observed = fixture(fixturePath).consumerFencedResponses ?? [];
      expect(observed).toEqual(expect.arrayContaining([response]));
      expect(firstMail.attempted).toBe(1);
      expect(firstMail.nudged).toBe(0);
      expect(firstMail.reasons).toContain(`${messageId}:orchestration_pointer_target_mismatch`);
      expect(firstMail.deliveryEvidence).toEqual([]);
      expect(fixture(fixturePath).pointerWrites ?? 0).toBe(0);
      expect(fixture(fixturePath).enterDispatches ?? 0).toBe(0);
      expect(fixture(fixturePath).dispatches?.filter(({ message }) => message === '')).toHaveLength(0);
      expect(fixture(fixturePath).workers[0]?.lines).toContain(pointer);
    },
  );

  it('keeps consumer-fenced OpenCode control from creating a missing pointer', async () => {
    const root = makeRoot();
    const target: RuntimeWorker = {
      identity: { runtime: 'orca', id: 'term_fenced_opencode_missing', generation: 'g1' },
      workspacePath: '/tmp',
      title: 'term_fenced_opencode_missing',
      provenance: 'external',
    };
    const message = {
      id: 'msg_fenced_opencode_missing',
      runId: 'run_fenced_opencode_missing',
      recipient: 'run:run_fenced_opencode_missing',
      consumed: false,
    };
    let writes = 0;
    let controlDispatches = 0;
    let submits = 0;
    const submitDeps: UnsentComposerSubmitDeps = {
      listWorkers: () => ({ ok: true, workers: [target] }),
      composerFamily: () => ({ status: 'known', family: 'opencode', command: 'opencode', provenance: 'orca-terminal-show' }),
      read: () => ({ ok: true, lines: ['→ Add a follow-up'], source: 'screen' }),
      submit: () => { submits += 1; return { status: 'dispatched' }; },
      composerControl: () => ({
        kind: 'opencode-http',
        dispatch: () => { controlDispatches += 1; return { status: 'dispatched' }; },
      }),
    };
    const result = await runOrchestrationMailReconcileTick({
      readInbox: () => ({ ok: true, result: { messages: [{ id: message.id, run_id: message.runId, to_handle: message.recipient, read: 0 }] } }),
      lookupMessage: () => ({ ok: true, message }),
      resolveWorker: () => ({ ok: true, worker: target }),
      isMessageRetrievable: () => ({ ok: false, reason: 'consumer_fenced' }),
      writePointer: () => { writes += 1; return { status: 'dispatched' }; },
      submitDeps,
    }, {
      ledgerPath: path.join(root, 'fenced-opencode-ledger.json'),
      lockPath: path.join(root, 'fenced-opencode.lock'),
      now: () => 1_000,
    });

    expect(result.nudged).toBe(0);
    expect(result.reasons).toContain(`${message.id}:opencode_control_unbound`);
    expect(writes).toBe(0);
    expect(controlDispatches).toBe(0);
    expect(submits).toBe(0);
  });

  it('revalidates the exact consumer-fenced pointer immediately before Enter', async () => {
    const root = makeRoot();
    const target: RuntimeWorker = {
      identity: { runtime: 'orca', id: 'term_fenced_toctou', generation: 'g1' },
      workspacePath: '/tmp',
      title: 'term_fenced_toctou',
      provenance: 'external',
    };
    const message = {
      id: 'msg_fenced_toctou',
      runId: 'run_fenced_toctou',
      recipient: 'run:run_fenced_toctou',
      consumed: false,
    };
    const expectedPointer = buildDeliveryPointer(message);
    const mismatchedPointer = buildDeliveryPointer({
      id: 'msg_other_toctou',
      runId: 'run_other_toctou',
      recipient: 'run:run_other_toctou',
      consumed: false,
    });
    const footer = ['Cursor Grok 4.6 High · 40.6% Run Everything', '~/projects/orchestrator-pack · main'];
    let reads = 0;
    let writes = 0;
    let submits = 0;
    const submitDeps: UnsentComposerSubmitDeps = {
      listWorkers: () => ({ ok: true, workers: [target] }),
      composerFamily: () => ({ status: 'known', family: 'non-opencode', command: 'cursor-agent', provenance: 'orca-terminal-show' }),
      read: () => {
        reads += 1;
        return {
          ok: true,
          lines: reads === 1 ? [expectedPointer, ...footer] : [mismatchedPointer, ...footer],
          source: 'screen',
        };
      },
      submit: () => { submits += 1; return { status: 'dispatched' }; },
    };
    const result = await runOrchestrationMailReconcileTick({
      readInbox: () => ({ ok: true, result: { messages: [{ id: message.id, run_id: message.runId, to_handle: message.recipient, read: 0 }] } }),
      lookupMessage: () => ({ ok: true, message }),
      resolveWorker: () => ({ ok: true, worker: target }),
      isMessageRetrievable: () => ({ ok: false, reason: 'consumer_fenced' }),
      writePointer: () => { writes += 1; return { status: 'dispatched' }; },
      submitDeps,
    }, {
      ledgerPath: path.join(root, 'fenced-toctou-ledger.json'),
      lockPath: path.join(root, 'fenced-toctou.lock'),
      now: () => 1_000,
    });

    expect(reads).toBe(2);
    expect(result.nudged).toBe(0);
    expect(result.reasons).toContain(`${message.id}:orchestration_pointer_not_visible`);
    expect(writes).toBe(0);
    expect(submits).toBe(0);
  });

  it('starts a fresh baseline after an activation epoch change', async () => {
    const root = makeRoot(); const fixturePath = path.join(root, 'fixture.json'); const epochPath = path.join(root, 'epoch.json'); const configPath = path.join(root, 'fleet-config.json');
    writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, livelockTicks: 1 })); writeFileSync(fixturePath, JSON.stringify({ workers: [{ id: 'worker-1', generation: 'generation-1', bindingKey: 'dispatch-1', lines: ['unchanged'], liveness: 'busy' }], dispatches: [] })); writeEpoch(epochPath, 'epoch-a', 'nonce-a'); const baseEnv = processEnv(root, fixturePath, epochPath, configPath, 'epoch-a', 'nonce-a'); await publishLocal(baseEnv); const first = await runTick(baseEnv);
    writeEpoch(epochPath, 'epoch-b', 'nonce-b'); const changedEnv = { ...baseEnv, ORCHESTRATOR_CUTOVER_EPOCH_ID: 'epoch-b', ORCHESTRATOR_CUTOVER_NONCE: 'nonce-b' }; const second = await runTick(changedEnv); expect(observerResult(second).schedulerGeneration).not.toBe(observerResult(first).schedulerGeneration); expect(observerResult(second).tickSequence).toBe(1); expect(fixture(fixturePath).dispatches).toHaveLength(0);
  });

  it('preserves dispatch_unknown without automatic retry in a later production boundary', async () => {
    const root = makeRoot(); const fixturePath = path.join(root, 'fixture.json'); const epochPath = path.join(root, 'epoch.json'); const configPath = path.join(root, 'fleet-config.json');
    writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, livelockTicks: 1 })); writeFileSync(fixturePath, JSON.stringify({ workers: [{ id: 'worker-1', generation: 'generation-1', bindingKey: 'dispatch-1', lines: ['unchanged'], liveness: 'busy' }], dispatchOutcome: 'dispatch_unknown', dispatches: [] })); writeEpoch(epochPath, 'epoch-unknown', 'nonce-unknown'); const env = processEnv(root, fixturePath, epochPath, configPath, 'epoch-unknown', 'nonce-unknown'); await publishLocal(env); await runTick(env); const second = await runTick(env); const third = await runTick(env); const secondOutcomes = (schedulerResult(second).fleetNudge as Record<string, unknown>).outcomes as Array<Record<string, unknown>>; expect(secondOutcomes.some((row) => row.outcome === 'dispatch_unknown')).toBe(true); const thirdNudge = schedulerResult(third).fleetNudge as Record<string, unknown>; expect(thirdNudge.sendAttempts).toBe(0); expect(fixture(fixturePath).dispatches).toHaveLength(0);
  });

  it('preserves provider rejection as dispatch_unknown and does not retry the same episode', async () => {
    const root = makeRoot(); const fixturePath = path.join(root, 'fixture.json'); const epochPath = path.join(root, 'epoch.json'); const configPath = path.join(root, 'fleet-config.json');
    writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, livelockTicks: 1 })); writeFileSync(fixturePath, JSON.stringify({ workers: [{ id: 'worker-1', generation: 'generation-1', bindingKey: 'dispatch-1', lines: ['unchanged'], liveness: 'busy' }], dispatchOutcome: 'send_failed', dispatches: [], sendCalls: 0 })); writeEpoch(epochPath, 'epoch-send-failed', 'nonce-send-failed'); const env = processEnv(root, fixturePath, epochPath, configPath, 'epoch-send-failed', 'nonce-send-failed'); await publishLocal(env); await runTick(env); const second = await runTick(env); const secondOutcomes = (schedulerResult(second).fleetNudge as Record<string, unknown>).outcomes as Array<Record<string, unknown>>; expect(secondOutcomes.some((row) => row.outcome === 'dispatch_unknown')).toBe(true); expect(schedulerResult(second).orchestratorRequired).toBe(true); expect(handoff(env)).toMatchObject({ reason: 'dispatch_unknown', decision: 'orchestrator_required' }); const third = await runTick(env); expect(fixture(fixturePath).sendCalls).toBe(1); expect(fixture(fixturePath).dispatches).toHaveLength(0); const thirdNudge = schedulerResult(third).fleetNudge as Record<string, unknown>; expect(thirdNudge.sendAttempts).toBe(0);
  });

  it('uses the established default S1 config and snapshot authorities across production boundaries', async () => {
      const root = makeRoot(); const fixturePath = path.join(root, 'fixture.json'); const epochPath = path.join(root, 'epoch.json'); const legacyHome = path.join(root, 'home'); const legacyConfig = path.join(legacyHome, '.config', 'orchestrator-pack', 'fleet-observer.json'); mkdirSync(path.dirname(legacyConfig), { recursive: true }); writeFileSync(legacyConfig, JSON.stringify({ schemaVersion: 1, livelockTicks: 1 })); writeFileSync(fixturePath, JSON.stringify({ workers: [{ id: 'worker-1', generation: 'generation-1', bindingKey: 'dispatch-1', lines: ['unchanged'], liveness: 'busy' }], dispatchOutcome: 'dispatch_unknown', dispatches: [] })); writeEpoch(epochPath, 'epoch-defaults', 'nonce-defaults'); const env = processEnv(root, fixturePath, epochPath, legacyConfig, 'epoch-defaults', 'nonce-defaults'); delete env.OPK_SIDE_PROCESS_STATE_DIR; delete env.OPK_FLEET_OBSERVER_CONFIG; env.HOME = legacyHome; await publishLocal(env); const first = await runTick(env); const second = await runTick(env); expect(observerResult(first).schedulerGeneration).toBe(observerResult(second).schedulerGeneration); expect(fixture(fixturePath).dispatches).toHaveLength(0); expect(existsSync(path.join(legacyHome, '.local', 'state', 'orchestrator-pack', 'fleet-observer', 'snapshot.json'))).toBe(true);
  });

  it('re-resolves the persistence-safe Dispatch before S2 claim/send', async () => {
    const root = makeRoot(); const fixturePath = path.join(root, 'fixture.json'); const epochPath = path.join(root, 'epoch.json'); const configPath = path.join(root, 'fleet-config.json'); writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, livelockTicks: 1 })); writeFileSync(fixturePath, JSON.stringify({ workers: [{ id: 'worker-1', generation: 'generation-1', bindingKey: 'dispatch-1', lines: ['unchanged'], liveness: 'busy' }], dropResolutionAtCall: 3, dispatches: [] })); writeEpoch(epochPath, 'epoch-revalidate', 'nonce-revalidate'); const env = processEnv(root, fixturePath, epochPath, configPath, 'epoch-revalidate', 'nonce-revalidate'); await publishLocal(env); await runTick(env); const second = await runTick(env); const outcomes = (schedulerResult(second).fleetNudge as Record<string, unknown>).outcomes as Array<Record<string, unknown>>; expect(outcomes.some((row) => row.outcome === 'revalidation_failed')).toBe(true); expect(fixture(fixturePath).dispatches).toHaveLength(0); expect(handoff(env)?.reason).toBe('target_stale');
  });

  it('fails closed at the production boundary when assignment is missing', async () => {
    const root = makeRoot(); const fixturePath = path.join(root, 'fixture.json'); const epochPath = path.join(root, 'epoch.json'); const configPath = path.join(root, 'fleet-config.json'); writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, livelockTicks: 1 })); writeFileSync(fixturePath, JSON.stringify({ workers: [{ id: 'worker-1', generation: 'generation-1', bindingKey: 'dispatch-1', lines: ['unchanged'], liveness: 'idle' }], dispatches: [] })); writeEpoch(epochPath, 'epoch-missing-assignment', 'nonce-missing-assignment'); const env = processEnv(root, fixturePath, epochPath, configPath, 'epoch-missing-assignment', 'nonce-missing-assignment'); await runTick(env); await runTick(env); expect(fixture(fixturePath).dispatches).toHaveLength(0);
  });

  it('fails closed at the production boundary when the current runtime binding is missing', async () => {
    const root = makeRoot(); const fixturePath = path.join(root, 'fixture.json'); const epochPath = path.join(root, 'epoch.json'); const configPath = path.join(root, 'fleet-config.json'); writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, livelockTicks: 1 })); writeFileSync(fixturePath, JSON.stringify({ workers: [{ id: 'worker-1', generation: 'generation-1', bindingKey: 'dispatch-other', lines: ['unchanged'], liveness: 'idle' }], dispatches: [], sendCalls: 0 })); writeEpoch(epochPath, 'epoch-missing-runtime', 'nonce-missing-runtime'); const env = processEnv(root, fixturePath, epochPath, configPath, 'epoch-missing-runtime', 'nonce-missing-runtime'); await publishLocal(env, 'dispatch-1'); const first = await runTick(env); expect(schedulerResult(first).orchestratorRequired).toBe(true); expect(handoff(env)).toMatchObject({ reason: 'target_unresolved', decision: 'orchestrator_required', issueNumber: 1420, taskId: 'task-1420' }); await runTick(env); expect(fixture(fixturePath).sendCalls).toBe(0); expect(fixture(fixturePath).dispatches).toHaveLength(0);
  });

  it('does not restore stale S1 authority after assignment generation advances', async () => {
    const root = makeRoot(); const fixturePath = path.join(root, 'fixture.json'); const epochPath = path.join(root, 'epoch.json'); const configPath = path.join(root, 'fleet-config.json'); writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, livelockTicks: 1 })); writeFileSync(fixturePath, JSON.stringify({ workers: [{ id: 'worker-1', generation: 'generation-1', bindingKey: 'dispatch-1', lines: ['unchanged'], liveness: 'busy' }], dispatches: [] })); writeEpoch(epochPath, 'epoch-stale-assignment', 'nonce-stale-assignment'); const env = processEnv(root, fixturePath, epochPath, configPath, 'epoch-stale-assignment', 'nonce-stale-assignment'); const firstAssignment = await publishLocal(env, 'dispatch-1', 'task-1'); await runTick(env); await publishLocal(env, 'dispatch-2', 'task-2', { assignmentId: firstAssignment.assignmentId, generation: firstAssignment.generation }); await runTick(env); expect(fixture(fixturePath).dispatches).toHaveLength(0);
  });

  it('fails closed after corrupt persisted S1 continuity instead of sending from it', async () => {
    const root = makeRoot(); const fixturePath = path.join(root, 'fixture.json'); const epochPath = path.join(root, 'epoch.json'); const configPath = path.join(root, 'fleet-config.json'); writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, livelockTicks: 1 })); writeFileSync(fixturePath, JSON.stringify({ workers: [{ id: 'worker-1', generation: 'generation-1', bindingKey: 'dispatch-1', lines: ['unchanged'], liveness: 'busy' }], dispatches: [] })); writeEpoch(epochPath, 'epoch-corrupt-continuity', 'nonce-corrupt-continuity'); const env = processEnv(root, fixturePath, epochPath, configPath, 'epoch-corrupt-continuity', 'nonce-corrupt-continuity'); await publishLocal(env); const first = await runTick(env); const snapshotPath = path.join(String(env.OPK_SIDE_PROCESS_STATE_DIR), 'fleet-observer-snapshot.json'); writeFileSync(snapshotPath, '{not-json', 'utf8'); const second = await runTick(env); expect(observerResult(second).schedulerGeneration).not.toBe(observerResult(first).schedulerGeneration); expect(fixture(fixturePath).dispatches).toHaveLength(0);
  });

  it('keeps remote assignments outside local S1/S2 actuation and escalates them durably', async () => {
    const root = makeRoot(); const fixturePath = path.join(root, 'fixture.json'); const epochPath = path.join(root, 'epoch.json'); const configPath = path.join(root, 'fleet-config.json'); writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, livelockTicks: 1 })); writeFileSync(fixturePath, JSON.stringify({ workers: [{ id: 'worker-1', generation: 'generation-1', bindingKey: 'dispatch-1', lines: ['unchanged'], liveness: 'idle' }], dispatches: [], sendCalls: 0 })); writeEpoch(epochPath, 'epoch-remote', 'nonce-remote'); const env = processEnv(root, fixturePath, epochPath, configPath, 'epoch-remote', 'nonce-remote'); expect((await publishCurrentWorkerAssignment({ file: resolveWorkerAssignmentStorePath('orchestrator-pack', env), repository: 'chetwerikoff/orchestrator-pack', issueNumber: 1420, taskId: 'task-remote', kind: 'remote', provider: 'orca', bindingKey: 'dispatch-1', role: 'worker' })).ok).toBe(true); const first = await runTick(env); expect(schedulerResult(first).orchestratorRequired).toBe(true); expect(handoff(env)).toMatchObject({ reason: 'remote_not_applicable', decision: 'orchestrator_required', issueNumber: 1420, taskId: 'task-remote' }); await runTick(env); expect(fixture(fixturePath).sendCalls).toBe(0); expect(fixture(fixturePath).dispatches).toHaveLength(0);
  });

  it('persists observer_untrusted handoff and returns non-success for an empty-census S1 failure', async () => {
    const root = makeRoot(); const fixturePath = path.join(root, 'fixture.json'); const epochPath = path.join(root, 'epoch.json'); const configPath = path.join(root, 'fleet-config.json'); writeFileSync(configPath, JSON.stringify({ schemaVersion: 999 })); writeFileSync(fixturePath, JSON.stringify({ workers: [], dispatches: [] })); writeEpoch(epochPath, 'epoch-s1-failed', 'nonce-s1-failed'); const env = processEnv(root, fixturePath, epochPath, configPath, 'epoch-s1-failed', 'nonce-s1-failed'); await publishLocal(env); const error = await runTickFailure(env); expect(error).toContain('scheduler_fleet_phase_failed:observer-untrusted'); expect(handoff(env)).toMatchObject({ reason: 'observer_untrusted', decision: 'orchestrator_required' });
  });

  it('returns non-success for journal settlement failure while preserving dispatch_unknown handoff', async () => {
    const root = makeRoot(); const fixturePath = path.join(root, 'fixture.json'); const epochPath = path.join(root, 'epoch.json'); const configPath = path.join(root, 'fleet-config.json'); writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, livelockTicks: 1 })); writeFileSync(fixturePath, JSON.stringify({ workers: [{ id: 'worker-1', generation: 'generation-1', bindingKey: 'dispatch-1', lines: ['unchanged'], liveness: 'busy' }], corruptJournalAfterSend: true, dispatches: [] })); writeEpoch(epochPath, 'epoch-settlement', 'nonce-settlement'); const env = processEnv(root, fixturePath, epochPath, configPath, 'epoch-settlement', 'nonce-settlement'); await publishLocal(env); await runTick(env); const error = await runTickFailure(env); expect(error).toContain('scheduler_fleet_phase_failed:one-budgeted-gated-nudge-per-new-eligible-episode'); expect(fixture(fixturePath).dispatches).toHaveLength(1); expect(handoff(env)).toMatchObject({ reason: 'dispatch_unknown', decision: 'orchestrator_required' });
  });


  it('reconciles mail during a long-running scheduler tick', async () => {
    const root = makeRoot();
    const epochPath = path.join(root, 'epoch.json');
    writeEpoch(epochPath, 'epoch-mail-during-tick', 'nonce-mail-during-tick');
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      ORCHESTRATOR_CUTOVER_EPOCH_AUTHORITY: epochPath,
      ORCHESTRATOR_CUTOVER_EPOCH_ID: 'epoch-mail-during-tick',
      ORCHESTRATOR_CUTOVER_NONCE: 'nonce-mail-during-tick',
    };
    let reconcileCalls = 0;
    let reconcilesDuringLongWork = 0;
    let longWorkActive = false;
    const boundary: SchedulerBoundary = {
      listCandidates: () => [{ sessionId: 'mail-during-tick', repoSlug: 'chetwerikoff/orchestrator-pack', prNumber: 1916, boundHeadSha: 'a'.repeat(40) }],
      readCurrentPr: async () => {
        longWorkActive = true;
        await new Promise((resolve) => setTimeout(resolve, 80));
        longWorkActive = false;
        return { number: 1916, headRefOid: 'a'.repeat(40), state: 'CLOSED', isDraft: false };
      },
      readChecks: async () => [],
      listReviewRuns: () => [],
      start: async () => ({ ok: true }),
      schedulerIntervalMs: 10,
      orchestrationMailReconcile: async () => {
        reconcileCalls += 1;
        if (longWorkActive) reconcilesDuringLongWork += 1;
        return { ok: true, attempted: 0, nudged: 0, skipped: 0, reasons: [], deliveryEvidence: [] };
      },
    };
    const tick = runSchedulerTick(boundary, env);
    await vi.advanceTimersByTimeAsync(80);
    const result = await tick;
    expect(result.attempted).toBe(1);
    expect(reconcileCalls).toBeGreaterThanOrEqual(2);
    expect(reconcilesDuringLongWork).toBeGreaterThanOrEqual(1);
  });
  it.each([
    ['observer_timeout', () => new Promise<never>(() => {})],
    ['observer_threw', async () => { throw new Error('injected'); }],
  ] as const)('does not turn %s into a successful scheduler tick', async (expectedReason, tick) => {
    const root = makeRoot(); const epochPath = path.join(root, 'epoch.json'); writeEpoch(epochPath, `epoch-${expectedReason}`, `nonce-${expectedReason}`); const env: NodeJS.ProcessEnv = { ORCHESTRATOR_CUTOVER_EPOCH_AUTHORITY: epochPath, ORCHESTRATOR_CUTOVER_EPOCH_ID: `epoch-${expectedReason}`, ORCHESTRATOR_CUTOVER_NONCE: `nonce-${expectedReason}` }; const handoffs: Array<{ reason: string; schedulerGeneration: string; tickSequence: number }> = []; const boundary: SchedulerBoundary = { listCandidates: () => [], readCurrentPr: async () => { throw new Error('not called'); }, readChecks: async () => [], listReviewRuns: () => [], start: async () => ({ ok: true }), schedulerIntervalMs: 40, fleetObserver: { schedulerGeneration: `sg-${expectedReason}`, getEffectiveBudgetMs: () => expectedReason === 'observer_timeout' ? 10 : 100, tick }, publishHandoff: (record) => { handoffs.push(record); return { ok: true }; } };
    const failure = expect(runSchedulerTick(boundary, env)).rejects.toThrow(`scheduler_observer_untrusted:${expectedReason}`);
    await vi.advanceTimersByTimeAsync(9);
    if (expectedReason === 'observer_timeout') expect(handoffs).toEqual([]);
    await vi.advanceTimersByTimeAsync(1);
    await failure;
    expect(handoffs).toEqual([{ reason: 'observer_untrusted', schedulerGeneration: `sg-${expectedReason}`, tickSequence: 1 }]);
  });
});


describe('Issue #2928 production scheduler episode persistence', () => {
  it('retires an affirmatively gone numbered worker at the third reconstructed production boundary without a send', async () => {
    const root = makeRoot();
    const fixturePath = path.join(root, 'fixture.json');
    const epochPath = path.join(root, 'epoch.json');
    const configPath = path.join(root, 'fleet-config.json');
    const defectLog = path.join(root, 'defects.log');
    const dispatch = 'fixture-dispatch-860';
    writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, livelockTicks: 1 }));
    writeFileSync(fixturePath, JSON.stringify({ workers: [], exactGoneDispatch: dispatch, dispatches: [], sendCalls: 0 }));
    writeFileSync(defectLog, '');
    writeEpoch(epochPath, 'epoch-2928-gone', 'nonce-2928-gone');
    const env = { ...processEnv(root, fixturePath, epochPath, configPath, 'epoch-2928-gone', 'nonce-2928-gone'),
      HOME: root, FLEET_DEFECT_LOG: defectLog };
    const store = resolveWorkerAssignmentStorePath('orchestrator-pack', env);
    const published = await publishCurrentWorkerAssignment({
      file: store, repository: 'chetwerikoff/orchestrator-pack', issueNumber: 860,
      taskId: 'fixture-task-860', kind: 'local', provider: 'orca', bindingKey: dispatch, role: 'worker',
    });
    if (!published.ok) throw new Error(published.reason);
    for (let n = 1; n <= 3; n += 1) {
      const result = schedulerResult(await runTick(env));
      expect(result.assignmentLifecycleSweep).toMatchObject({ counts: { gone: 1, retired: n === 3 ? 1 : 0 } });
      const current = currentWorkerAssignmentByDeliverable(store, published.assignment.taskId, dispatch);
      if (n < 3) {
        expect(current).toMatchObject({ assignmentId: published.assignment.assignmentId,
          generation: published.assignment.generation, deadObservationTicks: n });
        expect(result.fleetEscalation).toMatchObject({ reason: 'target_unresolved', attemptCount: 0, publication: 'not_attempted' });
      } else expect(current).toBeNull();
      expect(fixture(fixturePath).sendCalls).toBe(0);
      expect(fixture(fixturePath).dispatches).toEqual([]);
      expect(readFileSync(defectLog, 'utf8')).toBe('');
    }
  });

  it('keeps observer timeout a failed tick and records only the third consecutive fresh failure in the existing log', async () => {
    const root = makeRoot();
    const fixturePath = path.join(root, 'fixture.json');
    const epochPath = path.join(root, 'epoch.json');
    const configPath = path.join(root, 'fleet-config.json');
    const defectLog = path.join(root, 'defects.log');
    writeFileSync(configPath, JSON.stringify({ schemaVersion: 1, livelockTicks: 1 }));
    writeFileSync(fixturePath, JSON.stringify({ workers: [], dispatches: [], sendCalls: 0 }));
    writeFileSync(defectLog, 'existing log\n');
    writeEpoch(epochPath, 'epoch-2928-timeout', 'nonce-2928-timeout');
    const env = { ...processEnv(root, fixturePath, epochPath, configPath, 'epoch-2928-timeout', 'nonce-2928-timeout'),
      HOME: root, FLEET_DEFECT_LOG: defectLog };
    const readLog = () => readFileSync(defectLog, 'utf8').trimEnd().split('\n');
    async function timeoutTick(): Promise<void> {
      for (const key of new Set([...Object.keys(process.env), ...Object.keys(env)])) {
        vi.stubEnv(key, (env as NodeJS.ProcessEnv)[key]);
      }
      try {
        const { boundary } = await loadProductionBoundary();
        // Inject only the observer timeout. The real production episode router,
        // handoff writer, defect sink and delivery boundary remain composed.
        const generation = boundary.fleetObserver?.schedulerGeneration;
        expect(generation).toBeTruthy();
        boundary.fleetObserver = {
          schedulerGeneration: generation,
          getEffectiveBudgetMs: () => 10,
          tick: () => new Promise<never>(() => {}),
        };
        const pending = runSchedulerTick(boundary, env);
        await vi.advanceTimersByTimeAsync(10);
        const result = await pending;
        expect(schedulerFleetPhaseFailure(result)).toBe('scheduler_observer_untrusted:observer_timeout');
        expect(result.fleetEscalation).toMatchObject({ reason: 'observer_untrusted', attemptCount: 0, publication: 'not_attempted' });
        expect(handoff(env)).toMatchObject({ reason: 'observer_untrusted', schedulerGeneration: generation });
        expect(handoff(env)).not.toHaveProperty('assignmentId');
        expect(fixture(fixturePath).sendCalls).toBe(0);
      } finally { vi.unstubAllEnvs(); }
    }
    await timeoutTick();
    expect(readLog()).toEqual(['existing log']);
    expect(observerResult(await runTick(env))).toMatchObject({ status: 'complete', snapshotCommitted: true });
    for (let n = 1; n <= 4; n += 1) {
      await timeoutTick();
      expect(readLog()).toHaveLength(n < 3 ? 1 : 2);
    }
    expect(readLog()[0]).toBe('existing log');
    expect(readLog()[1]).toContain('fleet-scheduler defect reason=observer_untrusted project=orchestrator-pack');
    expect(readLog()[1]).not.toContain(' issue=');
    expect(observerResult(await runTick(env))).toMatchObject({ status: 'complete', snapshotCommitted: true });
    for (let n = 1; n <= 3; n += 1) {
      await timeoutTick();
      expect(readLog()).toHaveLength(n < 3 ? 2 : 3);
    }
    expect(readLog()[2]).toContain('reason=observer_untrusted');
    expect(fixture(fixturePath).dispatches).toEqual([]);
  });
});
