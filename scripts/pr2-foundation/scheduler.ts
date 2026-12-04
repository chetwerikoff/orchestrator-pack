import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, rmSync, writeFileSync, writeSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import type { FoundationConfig } from './config.ts';
import { parseFoundationConfig } from './config.ts';
import { FileEpochAuthority } from '../lib/cutover/activation-epoch-authority.ts';
import { resolveTargetContext, type TargetContext } from '../lib/target-context.ts';
import { fleetEnvFile, readRunCoordinatorVia } from '../orca-runtime/orchestrator-attach.ts';
import { defaultOrcaExecutor } from '../fleet/fleet-sweep.ts';
import {
  requiredStatusChecksEndpoint,
  resolveRequiredCi,
  type RequiredCiProtectionRead,
  type RequiredCiResult,
} from '../lib/required-ci.ts';
import { assertProjectStateBinding } from '../lib/project-state-binding.ts';
import { resolveWakeSupervisorStateRoot } from './wake-supervisor-state-root.ts';
import { runProcess, type ProcessResult } from '../kernel/subprocess.ts';
import { originSlugFromGitConfig } from '../lib/git-origin-slug.mjs';
import { evaluateHeadReadyForReview } from './review-head-ready.ts';
import { listPackReviewRuns } from '../lib/pack-review-run-store.ts';
import { startPackReview } from '../pack-review-runner.ts';
import {
  createUnavailableFleetObserver,
  FleetObserver,
  type FleetObserverResult,
  type FleetObserverSource,
} from './fleet-observer.ts';
import {
  createTargetUnresolvedFleetNudgeActuator,
  runFleetNudgeActuator,
  type FleetNudgeResult,
  type FleetNudgeTickInput,
} from './fleet-nudge-actuator.ts';
import { selectRuntimeAdapter } from '../runtime/registry.ts';
import { createAdapterSubmitDeps, createOrcaMessageSubmitDeps, runOrchestrationMailReconcileTick } from '../cursor-unsent-composer-submit.ts';
import type { DispatchTerminalMailPulseResult } from '../orca-runtime/dispatch-terminal-mail.ts';
import {
  isRowStale,
  readWorkerStatusStoreFile,
  resolveWorkerStatusStorePath,
} from '../lib/worker-status-store.mjs';
import {
  lookupBindingBySession,
  readPrSessionBindingCacheFile,
  resolvePrSessionBindingCachePath,
} from '../../docs/pr-session-binding-cache.mjs';
import {
  listCurrentWorkerAssignments,
  resolveWorkerAssignmentStorePath,
  type WorkerAssignment,
} from '../lib/worker-assignment-store.ts';
import { runtimeFailure, sameRuntimeWorker, type RuntimeAdapter, type RuntimeWorker } from '../runtime/contracts.ts';
import {
  reconcileWorkerAssignments,
  type WorkerAssignmentLifecycleSweepResult,
} from '../reconcile-worker-assignments.ts';
import { buildFleetAssignmentBindings, type FleetAssignmentBinding } from './fleet-assignment-binding.ts';
import { createProductionFleetNudgeEffects } from './fleet-nudge-production.ts';
import {
  publishFleetReconciliationHandoff,
  resolveFleetReconciliationHandoffPath,
  type FleetReconciliationHandoff,
  type FleetReconciliationReason,
} from './fleet-reconciliation-handoff.ts';
import {
  runFleetEscalationDelivery,
  type FleetEscalationInvocationInput,
  type FleetEscalationInvocationResultV1,
} from './fleet-escalation-delivery.ts';

export interface DormantSchedulerState {
  component: 'pr2-foundation-scheduler';
  registered: false;
  running: false;
  claimAcquirer: false;
  activationEpochEnforced: false;
  pollIntervalMs: number;
  leaseMs: number;
}

export interface DormantActuatorResult { ok: true; executed: false; reason: 'foundation_inert' }
export interface ActivatedSchedulerCandidate { sessionId: string; repoSlug: string; prNumber: number; boundHeadSha: string }
export interface SchedulerCurrentPr {
  number: number;
  headRefOid: string;
  state: string;
  isDraft: boolean;
  body?: string;
  baseRefName?: string;
}

type SchedulerFleetObserver = Pick<FleetObserver, 'tick'> & Partial<Pick<FleetObserver, 'getEffectiveBudgetMs' | 'cancel' | 'schedulerGeneration' | 'snapshotPath'>>;
type SchedulerFleetNudgeActuator = { tick(input: FleetNudgeTickInput): Promise<FleetNudgeResult> };
type SchedulerFleetEscalation = (
  input: Pick<FleetEscalationInvocationInput, 'evidence' | 'committedReadBack' | 'expected'>,
) => Promise<FleetEscalationInvocationResultV1>;
interface SchedulerAssignmentReconciliation {
  readonly reason: FleetReconciliationReason;
  readonly assignment?: WorkerAssignment;
}
interface SchedulerPublishedHandoff {
  readonly required: boolean;
  readonly record?: FleetReconciliationHandoff;
}
interface SchedulerFleetIdentity {
  readonly schedulerGeneration: string;
  readonly tickSequence: number;
}

type SchedulerObserverFailure = 'observer_timeout' | 'observer_threw';

export interface SchedulerBoundary {
  listCandidates(): ActivatedSchedulerCandidate[];
  readCurrentPr(candidate: ActivatedSchedulerCandidate): Promise<SchedulerCurrentPr>;
  readChecks(candidate: ActivatedSchedulerCandidate): Promise<Array<{ name?: string; workflow?: string; state?: string; conclusion?: string; status?: string }>>;
  resolveRequiredCi?: (
    candidate: ActivatedSchedulerCandidate,
    fresh: SchedulerCurrentPr,
    expectedHeadSha: string,
  ) => Promise<RequiredCiResult>;
  listReviewRuns(): ReturnType<typeof listPackReviewRuns>;
  start(candidate: ActivatedSchedulerCandidate, freshHeadSha: string): Promise<{ ok: boolean; reason?: string }>;
  orchestrationMailReconcile?: () => Promise<import('../cursor-unsent-composer-submit.ts').OrchestrationMailReconcileResult>;
  /** Independent/test callers may still use the direct fallback pulse. Production scheduler lifecycle does not. */
  dispatchTerminalMailPulse?: () => DispatchTerminalMailPulseResult;
  assignmentLifecycleSweep?: WorkerAssignmentLifecycleSweepResult;
  schedulerIntervalMs?: number;
  fleetObserver?: SchedulerFleetObserver;
  fleetNudgeActuator?: SchedulerFleetNudgeActuator;
  fleetEscalation?: SchedulerFleetEscalation;
  /** Project-local delivery episode state, shared by successive wake tick children. */
  escalationStateFile?: string;
  projectId?: string;
  activationLineage?: string;
  repository?: string;
  unresolvedReason?: FleetReconciliationReason;
  assignmentReconciliation?: SchedulerAssignmentReconciliation;
  fleetBindings?: readonly FleetAssignmentBinding[];
  publishHandoff?: (input: {
    reason: FleetReconciliationReason;
    schedulerGeneration: string;
    tickSequence: number;
    unitRef?: string;
    assignment?: WorkerAssignment;
  }) => { ok: boolean; reason?: string; record?: FleetReconciliationHandoff };
}

export const SCHEDULER_RUN_TICK_PHASE_INVENTORY = Object.freeze([
  { phase: 'fleet-observer-escalation', scopedTimeoutMs: 5_000, supervisorGenerationCapped: true },
  { phase: 'fleet-nudge', scopedTimeoutMs: null, supervisorGenerationCapped: true },
  { phase: 'orchestration-mail-reconcile-loop-drain', scopedTimeoutMs: null, supervisorGenerationCapped: true },
  { phase: 'read-current-pr', scopedTimeoutMs: 30_000, supervisorGenerationCapped: true },
  { phase: 'read-checks', scopedTimeoutMs: 30_000, supervisorGenerationCapped: true },
  { phase: 'start-pack-review', scopedTimeoutMs: null, supervisorGenerationCapped: true },
] as const);

// An active Orca lifecycle observation can issue worker-show plus terminal-show.
const tickPhaseLogPath = (): string => {
  const explicit = String(process.env.OPK_SCHEDULER_TICK_PHASE_LOG ?? '').trim();
  if (explicit) return explicit;
  const stateDir = String(process.env.OPK_SIDE_PROCESS_STATE_DIR ?? '').trim();
  return stateDir ? path.join(stateDir, 'scheduler-tick-phases.jsonl') : '';
};
function writeTickPhase(phase: string, startedAt: number, outcome: 'completed' | 'failed'): void {
  const file = tickPhaseLogPath();
  if (!file) return;
  mkdirSync(path.dirname(file), { recursive: true });
  const fd = openSync(file, 'a', 0o600);
  try {
    writeSync(fd, `${JSON.stringify({ projectId: process.env.OPK_PROJECT_ID ?? null, phase, startedAt: new Date(startedAt).toISOString(), durationMs: Date.now() - startedAt, outcome })}\n`);
    fsyncSync(fd);
  } finally { closeSync(fd); }
}
async function measuredPhase<T>(phase: string, run: () => Promise<T>): Promise<T> {
  const startedAt = Date.now();
  try { const value = await run(); writeTickPhase(phase, startedAt, 'completed'); return value; }
  catch (error) { writeTickPhase(phase, startedAt, 'failed'); throw error; }
}
// Two assignments at 2 s per call cap serialized time before the mail turn at 8 s.
const ASSIGNMENT_RESOLUTION_CALL_TIMEOUT_MS = 2_000;
const ASSIGNMENT_LIFECYCLE_BATCH_SIZE = 2;
const schedulerTickSequences = new WeakMap<object, number>();
function nextSchedulerTickSequence(boundary: SchedulerBoundary): number {
  const next = (schedulerTickSequences.get(boundary) ?? 0) + 1;
  schedulerTickSequences.set(boundary, next);
  return next;
}
function acceptObserverTickSequence(boundary: SchedulerBoundary, requestedTickSequence: number, observer: FleetObserverResult): number {
  const accepted = Number(observer.tickSequence);
  if (!Number.isInteger(accepted) || accepted <= 0) return requestedTickSequence;
  schedulerTickSequences.set(boundary, Math.max(requestedTickSequence, accepted));
  return accepted;
}

function requiredEnv(name: string, env: NodeJS.ProcessEnv): string {
  const value = String(env[name] ?? '').trim();
  if (!value) throw new Error(`scheduler_missing_${name.toLowerCase()}`);
  return value;
}

const GITHUB_REMOTE_PATTERN = /(?:github\.com[/:])([^/\s]+)\/([^/\s]+?)(?:\.git)?$/iu;

export function repositorySlugFromRemote(remote: string): string {
  const match = remote.trim().match(GITHUB_REMOTE_PATTERN);
  if (!match) throw new Error('scheduler_repository_identity_unresolved');
  return `${match[1]}/${match[2]}`.toLowerCase();
}

export function liveCandidateRepository(
  row: { readonly repoSlug?: unknown },
  repository?: string,
): string {
  const rowRepository = String(row.repoSlug ?? '').trim().toLowerCase();
  if (!rowRepository) return '';
  const localRepository = String(repository ?? '').trim().toLowerCase();
  return localRepository && rowRepository !== localRepository ? '' : rowRepository;
}

export function schedulerProcessFailureDiagnostic(result: ProcessResult): string {
  return [
    `outcome=${result.outcome}`,
    `signal=${result.signal ?? 'none'}`,
    `timedOut=${String(result.timedOut)}`,
    `cancelled=${String(result.cancelled)}`,
    `exitCode=${result.exitCode === null ? 'null' : String(result.exitCode)}`,
    `stderr=${result.stderr.trim() || '<empty>'}`,
    `error=${result.error?.trim() || '<none>'}`,
  ].join(',');
}

export async function resolveRepositoryFromRepoRoot(repoRoot: string): Promise<string> {
  try {
    const repository = originSlugFromGitConfig(repoRoot);
    if (!repository) throw new Error('git_origin_config_unresolved');
    return repository.toLowerCase();
  } catch (error) {
    throw new Error(`scheduler_repository_identity_unresolved:${error instanceof Error ? error.message : String(error)}`);
  }
}

export function assertSchedulerEpoch(env: NodeJS.ProcessEnv = process.env): { epochId: string; nonce: string } {
  const authorityPath = requiredEnv('ORCHESTRATOR_CUTOVER_EPOCH_AUTHORITY', env);
  const epochId = requiredEnv('ORCHESTRATOR_CUTOVER_EPOCH_ID', env);
  const nonce = requiredEnv('ORCHESTRATOR_CUTOVER_NONCE', env);
  new FileEpochAuthority(authorityPath).verify(epochId, nonce);
  return { epochId, nonce };
}

export function schedulerActivationLineage(epoch: { epochId: string; nonce: string }): string {
  return `al-${createHash('sha256').update(`${epoch.epochId}\u0000${epoch.nonce}`, 'utf8').digest('hex').slice(0, 32)}`;
}

export function buildDormantScheduler(config: FoundationConfig): DormantSchedulerState {
  return {
    component: 'pr2-foundation-scheduler',
    registered: false,
    running: false,
    claimAcquirer: false,
    activationEpochEnforced: false,
    pollIntervalMs: config.scheduler.pollIntervalMs,
    leaseMs: config.scheduler.leaseMs,
  };
}
export function runDormantMergeActuator(_config: FoundationConfig): DormantActuatorResult { return { ok: true, executed: false, reason: 'foundation_inert' }; }

export function assertFoundationInert(input: {
  registryChanged: boolean; supervisorChanged: boolean; schedulerRegistered: boolean; schedulerRunning: boolean;
  schedulerClaimAcquirer: boolean; activationEpochEnforced: boolean; liveStoreOpened: boolean; legacyStarterDisabled: boolean;
  nonNotificationRuntimeDelta: boolean; notificationTypedConfigLive: boolean; dormantTypedConfigReaderLive: boolean;
}): { ok: true; result: 'live-acquirers-unchanged' } | { ok: false; reason: string } {
  const failures: Array<[boolean, string]> = [
    [input.registryChanged, 'registry_changed'], [input.supervisorChanged, 'supervisor_changed'],
    [input.schedulerRegistered, 'scheduler_registered'], [input.schedulerRunning, 'scheduler_running'],
    [input.schedulerClaimAcquirer, 'scheduler_claim_acquirer'], [input.activationEpochEnforced, 'activation_epoch_enforced'],
    [input.liveStoreOpened, 'live_store_opened'], [input.legacyStarterDisabled, 'legacy_starter_disabled'],
    [input.nonNotificationRuntimeDelta, 'non_notification_runtime_delta'], [!input.notificationTypedConfigLive, 'notification_config_reader_absent'],
    [input.dormantTypedConfigReaderLive, 'dormant_config_reader_live'],
  ];
  const failure = failures.find(([condition]) => condition);
  return failure ? { ok: false, reason: failure[1] } : { ok: true, result: 'live-acquirers-unchanged' };
}

function liveCandidates(env: NodeJS.ProcessEnv = process.env, repository?: string): ActivatedSchedulerCandidate[] {
  const workerStore = readWorkerStatusStoreFile(resolveWorkerStatusStorePath(env));
  const bindingStore = readPrSessionBindingCacheFile(resolvePrSessionBindingCachePath(env));
  const nowMs = Date.now(); const candidates: ActivatedSchedulerCandidate[] = [];
  for (const row of Object.values(workerStore.records ?? {})) {
    if ((row.derivedStatus ?? row.status) !== 'ready_for_review' || isRowStale(row, nowMs, Number(workerStore.repoTickGeneration ?? 0))) continue;
    const sessionId = String(row.sessionId ?? '').trim();
    const repoSlug = liveCandidateRepository(row, repository);
    if (!sessionId || !repoSlug) continue;
    const binding = lookupBindingBySession(bindingStore, repoSlug, sessionId);
    if (!binding || Number(binding.prNumber ?? 0) <= 0 || !String(binding.headSha ?? '').trim()) continue;
    candidates.push({ sessionId, repoSlug, prNumber: Number(binding.prNumber), boundHeadSha: String(binding.headSha) });
  }
  return candidates;
}

async function ghJson(
  repoRoot: string,
  args: string[],
  acceptedExitCodes: readonly number[] = [0],
): Promise<unknown> {
  const result = await runProcess({ command: `${repoRoot}/scripts/gh`, args, cwd: repoRoot, inheritParentEnv: true, allowEmptyStdout: false, timeoutMs: 30_000 });
  const accepted = result.ok
    || (result.outcome === 'exit' && acceptedExitCodes.includes(result.exitCode ?? -1));
  if (!accepted) throw new Error(`scheduler_gh_failed:${args.join('_')}:${schedulerProcessFailureDiagnostic(result)}`);
  return JSON.parse(result.stdout);
}

export function productionSchedulerBoundary(input: {
  repoRoot: string; sourceRepoRoot?: string; projectId?: string; env?: NodeJS.ProcessEnv; fleetObserver?: SchedulerFleetObserver;
  fleetNudgeActuator?: SchedulerFleetNudgeActuator; fleetEscalation?: SchedulerFleetEscalation;
  escalationStateFile?: string;
  schedulerIntervalMs?: number; activationLineage?: string;
  repository?: string; unresolvedReason?: FleetReconciliationReason; assignmentReconciliation?: SchedulerAssignmentReconciliation;
  fleetBindings?: readonly FleetAssignmentBinding[];
  assignmentLifecycleSweep?: WorkerAssignmentLifecycleSweepResult;
  orchestrationMailReconcile?: SchedulerBoundary['orchestrationMailReconcile'];
  dispatchTerminalMailPulse?: SchedulerBoundary['dispatchTerminalMailPulse'];
  publishHandoff?: SchedulerBoundary['publishHandoff'];
  targetContext?: Pick<TargetContext, 'projectId' | 'repository' | 'defaultBranch' | 'requiredCi'>;
}): SchedulerBoundary {
  const env = input.env ?? process.env; const projectId = input.projectId ?? 'orchestrator-pack';
  const readCurrentPr: SchedulerBoundary['readCurrentPr'] = async (candidate) =>
    ghJson(input.repoRoot, [
      'pr', 'view', String(candidate.prNumber), '--repo', candidate.repoSlug,
      '--json', 'number,headRefOid,state,isDraft,body,baseRefName',
    ]) as Promise<SchedulerCurrentPr>;
  const readChecks: SchedulerBoundary['readChecks'] = async (candidate) =>
    ghJson(input.repoRoot, [
      'pr', 'checks', String(candidate.prNumber), '--repo', candidate.repoSlug,
      '--json', 'name,state,bucket,link,startedAt,completedAt,workflow,description',
    ], [0, 1, 8]) as Promise<Array<{ name?: string; workflow?: string; state?: string; conclusion?: string; status?: string }>>;
  const resolveSchedulerRequiredCi: SchedulerBoundary['resolveRequiredCi'] | undefined = input.targetContext
    ? async (candidate, fresh, expectedHeadSha) => resolveRequiredCi({
        target: input.targetContext!,
        prNumber: candidate.prNumber,
        expectedHeadSha,
        prBaseRef: String(fresh.baseRefName ?? '').trim(),
        readProtection: async (): Promise<RequiredCiProtectionRead> => {
          const result = await runProcess({
            command: `${input.repoRoot}/scripts/gh`,
            args: ['api', requiredStatusChecksEndpoint(candidate.repoSlug, String(fresh.baseRefName ?? '').trim())],
            cwd: input.repoRoot,
            inheritParentEnv: true,
            allowEmptyStdout: false,
            timeoutMs: 30_000,
          });
          if (!result.ok) {
            const match = `${result.stderr}\n${result.stdout}`.match(/\bHTTP\s+(403|404)\b/iu);
            if (match) return { kind: 'unavailable', httpStatus: Number(match[1]) as 403 | 404 };
            throw new Error('scheduler_required_ci_protection_lookup_failed');
          }
          const parsed = JSON.parse(result.stdout) as unknown;
          if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
            throw new Error('scheduler_required_ci_protection_lookup_invalid');
          }
          return { kind: 'ok', policy: parsed as Record<string, unknown> };
        },
        readChecks: () => readChecks(candidate),
        readCurrentPr: async () => {
          const current = await readCurrentPr(candidate);
          return {
            headSha: String(current.headRefOid ?? ''),
            baseRef: String(current.baseRefName ?? ''),
          };
        },
      })
    : undefined;
  return {
    listCandidates: () => liveCandidates(env, input.repository),
    readCurrentPr,
    readChecks,
    ...(resolveSchedulerRequiredCi ? { resolveRequiredCi: resolveSchedulerRequiredCi } : {}),
    listReviewRuns: () => listPackReviewRuns({ projectId }).filter((run) =>
      !input.repository || run.canonicalRepository === input.repository),
    fleetNudgeActuator: input.fleetNudgeActuator ?? createTargetUnresolvedFleetNudgeActuator(),
    projectId,
    ...(input.fleetObserver ? { fleetObserver: input.fleetObserver } : {}),
    ...(input.fleetEscalation ? { fleetEscalation: input.fleetEscalation } : {}),
    ...(input.escalationStateFile ? { escalationStateFile: input.escalationStateFile } : {}),
    ...(input.schedulerIntervalMs === undefined ? {} : { schedulerIntervalMs: input.schedulerIntervalMs }),
    ...(input.activationLineage ? { activationLineage: input.activationLineage } : {}),
    ...(input.repository ? { repository: input.repository } : {}),
    ...(input.unresolvedReason ? { unresolvedReason: input.unresolvedReason } : {}),
    ...(input.assignmentReconciliation ? { assignmentReconciliation: input.assignmentReconciliation } : {}),
    ...(input.fleetBindings ? { fleetBindings: input.fleetBindings } : {}),
    ...(input.assignmentLifecycleSweep ? { assignmentLifecycleSweep: input.assignmentLifecycleSweep } : {}),
    ...(input.orchestrationMailReconcile ? { orchestrationMailReconcile: input.orchestrationMailReconcile } : {}),
    ...(input.dispatchTerminalMailPulse ? { dispatchTerminalMailPulse: input.dispatchTerminalMailPulse } : {}),
    ...(input.publishHandoff ? { publishHandoff: input.publishHandoff } : {}),
    start: async (candidate, freshHeadSha) => {
      const result = await startPackReview({ projectId, linkedSessionId: candidate.sessionId, prNumber: candidate.prNumber, headSha: freshHeadSha, sourceRepoRoot: input.sourceRepoRoot ?? input.repoRoot, startReason: 'scheduler', surface: 'pr2-scheduler', claimMode: 'acquire' });
      return { ok: result.ok === true, ...(typeof result.reason === 'string' ? { reason: result.reason } : {}) };
    },
  };
}

function reconciliationReason(boundary: SchedulerBoundary, outcome: string): FleetReconciliationReason | null {
  if (outcome === 'target_unresolved') return boundary.unresolvedReason ?? 'target_unresolved';
  if (outcome === 'target_stale' || outcome === 'revalidation_failed') return 'target_stale';
  if (outcome === 'dispatch_unknown') return 'dispatch_unknown';
  if (outcome === 'send_failed') return 'effect_untrusted';
  if (outcome === 'observer_untrusted') return 'observer_untrusted';
  if (outcome === 'claim_untrusted') return 'effect_untrusted';
  return null;
}

type SchedulerHandoffCandidate = SchedulerAssignmentReconciliation & { readonly unitRef?: string };

function assignmentEscalationKey(
  assignmentId: string | undefined,
  generation: number | undefined,
  reason: FleetReconciliationReason,
): string | undefined {
  if (!assignmentId || !Number.isInteger(generation) || Number(generation) <= 0) return undefined;
  return createHash('sha256').update(JSON.stringify([assignmentId, generation, reason])).digest('hex');
}

function candidateEscalationKey(boundary: SchedulerBoundary, candidate: SchedulerHandoffCandidate): string | undefined {
  const binding = boundary.fleetBindings?.find((row) => row.unitRef === candidate.unitRef);
  if (binding) return assignmentEscalationKey(binding.assignmentId, binding.assignmentGeneration, candidate.reason);
  const assignment = candidate.assignment ?? (boundary.assignmentReconciliation?.reason === candidate.reason
    ? boundary.assignmentReconciliation.assignment : undefined);
  return assignmentEscalationKey(assignment?.assignmentId, assignment?.generation, candidate.reason);
}

function readEscalationState(file: string): Set<string> {
  try {
    const value: unknown = JSON.parse(readFileSync(file, 'utf8'));
    if (!Array.isArray(value) || value.some((key) => typeof key !== 'string' || !/^[0-9a-f]{64}$/u.test(key))) {
      throw new Error('scheduler_escalation_state_invalid');
    }
    return new Set<string>(value);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return new Set();
    throw error;
  }
}

function writeEscalationState(file: string, keys: ReadonlySet<string>): void {
  mkdirSync(path.dirname(file), { recursive: true });
  const temporary = `${file}.${randomUUID()}.tmp`;
  try {
    const fd = openSync(temporary, 'wx', 0o600);
    try {
      writeFileSync(fd, JSON.stringify([...keys].sort()) + '\n', 'utf8');
      fsyncSync(fd);
    } finally { closeSync(fd); }
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function publishRequiredHandoff(
  boundary: SchedulerBoundary,
  observer: FleetObserverResult,
  fleetNudge: FleetNudgeResult,
): SchedulerPublishedHandoff {
  const candidates: SchedulerHandoffCandidate[] = fleetNudge.outcomes.flatMap((row) => {
    const reason = reconciliationReason(boundary, row.outcome);
    return reason ? [{ reason, unitRef: row.unitRef }] : [];
  });
  if (fleetNudge.status === 'failed') {
    if (candidates.length === 0) {
      candidates.push({ reason: observer.status === 'failed' || fleetNudge.result === 'observer-untrusted'
        ? 'observer_untrusted' : 'effect_untrusted' });
    }
  } else {
    if (boundary.assignmentReconciliation) candidates.push(boundary.assignmentReconciliation);
    // The durable handoff retains the full census. Select the next undelivered
    // primary rather than letting the first persistent row starve later rows.
    if (boundary.escalationStateFile) {
      candidates.push(...(boundary.assignmentLifecycleSweep?.reconciliations ?? []));
    }
  }

  const stateFile = boundary.escalationStateFile;
  const prior = stateFile ? readEscalationState(stateFile) : undefined;
  if (stateFile && prior && observer.status === 'complete' && observer.snapshotCommitted
    && fleetNudge.status === 'complete' && fleetNudge.returnedWithinBudget
    && boundary.assignmentLifecycleSweep?.status === 'ok'
    && boundary.unresolvedReason !== 'assignment_untrusted') {
    // A trusted current census ends an episode when its assignment/generation/
    // reason is absent. Untrusted/failed observations cannot clear suppression.
    const current = new Set(candidates.map((candidate) => candidateEscalationKey(boundary, candidate)));
    const before = prior.size;
    for (const key of prior) {
      if (!current.has(key)) prior.delete(key);
    }
    if (prior.size !== before) writeEscalationState(stateFile, prior);
  }

  const selected = (prior ? candidates.find((candidate) => {
    const key = candidateEscalationKey(boundary, candidate);
    return key === undefined || !prior.has(key);
  }) : undefined) ?? candidates[0];
  if (!selected) return { required: false };
  const { reason, unitRef, assignment } = selected;
  if (!boundary.publishHandoff) throw new Error(`scheduler_reconciliation_handoff_unavailable:${reason}`);
  const result = boundary.publishHandoff({
    reason,
    schedulerGeneration: observer.schedulerGeneration,
    tickSequence: observer.tickSequence,
    ...(unitRef ? { unitRef } : {}),
    ...(assignment ? { assignment } : {}),
  });
  if (!result.ok) throw new Error(`scheduler_reconciliation_handoff_failed:${result.reason ?? reason}`);
  return { required: true, ...(result.record ? { record: result.record } : {}) };
}

async function evaluateFleetEscalation(
  boundary: SchedulerBoundary,
  handoff: SchedulerPublishedHandoff,
  identity: SchedulerFleetIdentity,
): Promise<FleetEscalationInvocationResultV1 | undefined> {
  if (!handoff.required || !boundary.fleetEscalation) return undefined;
  const record = handoff.record;
  const stateFile = boundary.escalationStateFile;
  const key = record && assignmentEscalationKey(record.assignmentId, record.assignmentGeneration, record.reason);
  const prior = stateFile && key ? readEscalationState(stateFile) : undefined;
  if (stateFile && key && prior) {
    if (prior.has(key)) return undefined;
    // Reserve before entering the effect: a killed tick or an ambiguous send
    // must not authorize another copy. Only a proven pre-dispatch failure
    // releases the reservation for the next ordinary scheduler tick.
    prior.add(key);
    writeEscalationState(stateFile, prior);
  }
  const result = await boundary.fleetEscalation({
    evidence: record ?? null,
    committedReadBack: record !== undefined,
    expected: {
      projectId: String(boundary.projectId ?? ''),
      repository: String(boundary.repository ?? ''),
      activationLineage: String(boundary.activationLineage ?? ''),
      schedulerGeneration: identity.schedulerGeneration,
      tickSequence: identity.tickSequence,
    },
  });
  if (stateFile && key && prior
    && (result.publication === 'not_attempted' || result.publication === 'pre_dispatch_failure')) {
    prior.delete(key);
    writeEscalationState(stateFile, prior);
  }
  return result;
}

function publishObserverFailureHandoff(
  boundary: SchedulerBoundary,
  observer: SchedulerFleetObserver,
  tickSequence: number,
  reason: SchedulerObserverFailure,
): { readonly handoff: SchedulerPublishedHandoff; readonly identity: SchedulerFleetIdentity } {
  const schedulerGeneration = String(observer.schedulerGeneration ?? '').trim();
  if (!schedulerGeneration) throw new Error(`scheduler_observer_identity_unavailable:${reason}`);
  if (!boundary.publishHandoff) throw new Error('scheduler_reconciliation_handoff_unavailable:observer_untrusted');
  const published = boundary.publishHandoff({
    reason: 'observer_untrusted',
    schedulerGeneration,
    tickSequence,
  });
  if (!published.ok) throw new Error(`scheduler_reconciliation_handoff_failed:${published.reason ?? 'observer_untrusted'}`);
  return {
    handoff: { required: true, ...(published.record ? { record: published.record } : {}) },
    identity: { schedulerGeneration, tickSequence },
  };
}

function startOrchestrationMailReconcileLoop(
  reconcile: NonNullable<SchedulerBoundary['orchestrationMailReconcile']>,
  intervalMs: number,
): { stop: () => Promise<void> } {
  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let inFlight: Promise<void> | undefined;
  const poll = (): void => {
    if (stopped) return;
    if (!inFlight) {
      inFlight = Promise.resolve()
        .then(reconcile)
        .then(() => undefined, () => undefined)
        .finally(() => { inFlight = undefined; });
    }
    timer = setTimeout(poll, Math.max(1, intervalMs));
  };
  timer = setTimeout(poll, Math.max(1, intervalMs));
  return {
    stop: async () => {
      stopped = true;
      if (timer !== undefined) clearTimeout(timer);
      // A periodic mail reconciliation is best-effort work; joining it here
      // must not extend the scheduler child beyond its supervisor deadline.
    },
  };
}

export async function runSchedulerTick(boundary: SchedulerBoundary, env: NodeJS.ProcessEnv = process.env): Promise<{
  attempted: number;
  started: number;
  skipped: number;
  observer?: FleetObserverResult;
  observerFailure?: SchedulerObserverFailure;
  fleetNudge?: FleetNudgeResult;
  orchestratorRequired?: boolean;
  fleetEscalation?: FleetEscalationInvocationResultV1;
  orchestrationMailReconcile?: import('../cursor-unsent-composer-submit.ts').OrchestrationMailReconcileResult;
  dispatchTerminalMailPulse?: DispatchTerminalMailPulseResult;
  assignmentLifecycleSweep?: WorkerAssignmentLifecycleSweepResult;
}> {
  assertSchedulerEpoch(env);
  let observer: FleetObserverResult | undefined;
  let fleetNudge: FleetNudgeResult | undefined;
  let fleetEscalation: FleetEscalationInvocationResultV1 | undefined;
  let orchestrationMailReconcile: import('../cursor-unsent-composer-submit.ts').OrchestrationMailReconcileResult | undefined;
  let dispatchTerminalMailPulse: DispatchTerminalMailPulseResult | undefined;
  const assignmentLifecycleSweep = boundary.assignmentLifecycleSweep;
  let orchestratorRequired = false;
  const schedulerIntervalMs = boundary.schedulerIntervalMs ?? 5_000; const requestedTickSequence = nextSchedulerTickSequence(boundary);
  if (boundary.fleetObserver) {
    const observerBoundary = boundary.fleetObserver; const observerStartMs = Date.now();
    const observerBudgetMs = observerBoundary.getEffectiveBudgetMs?.(schedulerIntervalMs) ?? Math.max(1, Math.floor(schedulerIntervalMs / 4));
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<{ status: 'timeout' }>((resolve) => {
      deadlineTimer = setTimeout(() => resolve({ status: 'timeout' }), Math.max(1, observerBudgetMs));
    });
    const attempt = Promise.resolve()
      .then(() => observerBoundary.tick({ schedulerIntervalMs, tickSequence: requestedTickSequence, phaseStartMs: observerStartMs }))
      .then((value) => ({ status: 'complete' as const, value }))
      .catch(() => ({ status: 'failed' as const }));
    const completed = await measuredPhase('fleet-observer', () => Promise.race([attempt, timeout]));
    if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
    if (completed.status !== 'complete') {
      observerBoundary.cancel?.();
      const observerFailureReason: SchedulerObserverFailure = completed.status === 'timeout' ? 'observer_timeout' : 'observer_threw';
      const observerFailure = publishObserverFailureHandoff(
        boundary,
        observerBoundary,
        requestedTickSequence,
        observerFailureReason,
      );
      orchestratorRequired = observerFailure.handoff.required;
      fleetEscalation = await evaluateFleetEscalation(
        boundary,
        observerFailure.handoff,
        observerFailure.identity,
      );
      if (!fleetEscalation) throw new Error(`scheduler_observer_untrusted:${observerFailureReason}`);
      return {
        attempted: 0,
        started: 0,
        skipped: 0,
        observerFailure: observerFailureReason,
        ...(orchestratorRequired ? { orchestratorRequired: true } : {}),
        fleetEscalation,
        ...(assignmentLifecycleSweep ? { assignmentLifecycleSweep } : {}),
      };
    }
    observer = completed.value;
  }
  if (observer && boundary.fleetNudgeActuator) {
    const acceptedTickSequence = acceptObserverTickSequence(boundary, requestedTickSequence, observer);
    try {
      assertSchedulerEpoch(env);
      fleetNudge = await measuredPhase('fleet-nudge', () => boundary.fleetNudgeActuator!.tick({ observer, schedulerIntervalMs, tickSequence: acceptedTickSequence, phaseStartMs: Date.now() }));
    } catch {
      fleetNudge = {
        result: 'observer-untrusted', status: 'failed', schedulerGeneration: observer.schedulerGeneration,
        tickSequence: acceptedTickSequence, effectiveS2BudgetMs: 1, settlementReserveMs: 1, candidateOrder: [],
        outcomes: observer.snapshot?.census.map((row) => ({ unitRef: row.unitRef, class: row.class, outcome: 'observer_untrusted' as const })) ?? [],
        claimStarts: 0, sendAttempts: 0, dispatched: 0, returnedWithinBudget: true, targetBindingAvailable: false,
      };
    }
    const handoff = publishRequiredHandoff(boundary, observer, fleetNudge);
    orchestratorRequired = handoff.required;
    fleetEscalation = await evaluateFleetEscalation(boundary, handoff, observer);
    if (fleetNudge.status === 'failed') {
      return {
        attempted: 0,
        started: 0,
        skipped: 0,
        observer,
        fleetNudge,
        ...(orchestratorRequired ? { orchestratorRequired: true } : {}),
        ...(fleetEscalation ? { fleetEscalation } : {}),
        ...(assignmentLifecycleSweep ? { assignmentLifecycleSweep } : {}),
      };
    }
  }
  if (boundary.dispatchTerminalMailPulse) dispatchTerminalMailPulse = boundary.dispatchTerminalMailPulse();
  if (boundary.orchestrationMailReconcile) orchestrationMailReconcile = await measuredPhase('orchestration-mail-reconcile', () => boundary.orchestrationMailReconcile!());
  const mailReconcileLoop = boundary.orchestrationMailReconcile
    ? startOrchestrationMailReconcileLoop(boundary.orchestrationMailReconcile, schedulerIntervalMs)
    : undefined;
  try {
    let attempted = 0; let started = 0; let skipped = 0;
    const candidates = await measuredPhase('list-candidates', async () => boundary.listCandidates());
    for (const candidate of candidates) {
      attempted += 1; assertSchedulerEpoch(env); const fresh = await measuredPhase('read-current-pr', () => boundary.readCurrentPr(candidate)); const freshHead = String(fresh.headRefOid ?? '').trim().toLowerCase();
      if (fresh.state !== 'OPEN' && String(fresh.state).toLowerCase() !== 'open') { skipped += 1; continue; }
      if (fresh.isDraft === true || freshHead !== candidate.boundHeadSha.toLowerCase()) { skipped += 1; continue; }
      let checks: Awaited<ReturnType<SchedulerBoundary['readChecks']>> = [];
      let requiredCi: RequiredCiResult | undefined;
      if (boundary.resolveRequiredCi) {
        try {
          requiredCi = await measuredPhase('resolve-required-ci', () => boundary.resolveRequiredCi!(candidate, fresh, freshHead));
        } catch {
          skipped += 1;
          continue;
        }
      } else {
        checks = await measuredPhase('read-checks', () => boundary.readChecks(candidate));
      }
      const runs = boundary.listReviewRuns();
      const decision = evaluateHeadReadyForReview({
        prNumber: candidate.prNumber,
        headSha: freshHead,
        session: { id: candidate.sessionId, role: 'worker', status: 'ready_for_review', ownedHeadSha: freshHead, reports: [{ reportState: 'ready_for_review', headRefOid: freshHead, accepted: true }] },
        ciChecks: checks,
        ...(requiredCi ? { requiredCi } : {}),
        reviewRuns: runs,
      });
      if (!decision.eligible) { skipped += 1; continue; }
      assertSchedulerEpoch(env); const result = await measuredPhase('start-pack-review', () => boundary.start(candidate, freshHead)); if (result.ok) started += 1; else skipped += 1;
    }
    return {
      attempted,
      started,
      skipped,
      ...(observer ? { observer } : {}),
      ...(fleetNudge ? { fleetNudge } : {}),
      ...(orchestratorRequired ? { orchestratorRequired: true } : {}),
      ...(fleetEscalation ? { fleetEscalation } : {}),
      ...(orchestrationMailReconcile ? { orchestrationMailReconcile } : {}),
      ...(dispatchTerminalMailPulse ? { dispatchTerminalMailPulse } : {}),
      ...(assignmentLifecycleSweep ? { assignmentLifecycleSweep } : {}),
    };
  } finally {
    await mailReconcileLoop?.stop();
  }
}

function productionObserverBoundary(observer: FleetObserver): SchedulerFleetObserver {
  return {
    tick: (input) => observer.tick({ ...input, tickSequence: undefined }),
    getEffectiveBudgetMs: (interval) => observer.getEffectiveBudgetMs(interval),
    cancel: () => observer.cancel(),
    schedulerGeneration: observer.schedulerGeneration,
    snapshotPath: observer.snapshotPath,
  };
}

export function productionFleetObserverSource(
  runtime: FleetObserverSource,
  assignmentBindings: readonly FleetAssignmentBinding[],
): FleetObserverSource {
  return {
    listWorkers: async (_input, options) => {
      const deadlineMs = typeof options?.timeoutMs === 'number'
        ? Date.now() + Math.max(0, options.timeoutMs)
        : undefined;
      const listed = [];
      for (const binding of assignmentBindings) {
        const remainingTimeoutMs = deadlineMs === undefined
          ? undefined
          : deadlineMs - Date.now();
        if (remainingTimeoutMs !== undefined && remainingTimeoutMs <= 0) {
          return runtimeFailure('find_worker', 'phase_budget_expired');
        }
        const lookupOptions = remainingTimeoutMs === undefined
          ? options
          : { ...options, timeoutMs: Math.max(1, Math.floor(remainingTimeoutMs)) };
        const result = await runtime.findWorker(binding.worker, lookupOptions);
        if (result.status !== 'ok') return result;
        listed.push(result);
      }
      const assigned = assignmentBindings.map((binding) => binding.worker);
      return {
        status: 'ok',
        value: listed.flatMap((result) => {
          if (result.status !== 'ok' || result.value === null) return [];
          const worker = result.value;
          return worker.provenance !== 'external'
            || assigned.some((identity) => sameRuntimeWorker(identity, worker.identity))
            ? [worker]
            : [];
        }),
      };
    },
    findWorker: (identity, options) => runtime.findWorker(identity, options),
    readBoundedOutput: (input, options) => runtime.readBoundedOutput(input, options),
    liveness: (input, options) => runtime.liveness(input, options),
  };
}

function operatorHome(env: NodeJS.ProcessEnv): string {
  return String(env.HOME ?? '').trim() || homedir();
}

function productionFleetObserverConfigPath(env: NodeJS.ProcessEnv): string {
  const explicit = String(env.OPK_FLEET_OBSERVER_CONFIG ?? '').trim();
  return explicit || path.join(operatorHome(env), '.config', 'orchestrator-pack', 'fleet-observer.json');
}

function productionFleetObserverSnapshotPath(env: NodeJS.ProcessEnv): string {
  const explicitRoot = String(env.OPK_SIDE_PROCESS_STATE_DIR ?? '').trim();
  return explicitRoot
    ? path.join(explicitRoot, 'fleet-observer-snapshot.json')
    : path.join(operatorHome(env), '.local', 'state', 'orchestrator-pack', 'fleet-observer', 'snapshot.json');
}

export async function loadProductionBoundary(): Promise<{ boundary: SchedulerBoundary; cadence: number }> {
  const parsed = parseFoundationConfig({}); if (!parsed.ok) throw new Error(`${parsed.reason}:${parsed.path}`);
  const cadence = parsed.config.scheduler.pollIntervalMs; const env = process.env;
  const selectedProjectId = String(env.OPK_PROJECT_ID ?? '').trim();
  if (!selectedProjectId) throw new Error('scheduler_project_required');
  const target = resolveTargetContext({ projectId: selectedProjectId, env });
  const projectId = target.projectId;
  const targetRepository = target.repository;
  const packRoot = target.packRoot;
  const sourceRepoRoot = target.primaryRoot;
  const forwardedRepository = String(env.OPK_REPOSITORY ?? '').trim().toLowerCase();
  if (forwardedRepository && forwardedRepository !== targetRepository) throw new Error('scheduler_repository_binding_mismatch');
  assertProjectStateBinding(resolveWakeSupervisorStateRoot({ env, projectId }), { projectId, repository: targetRepository });
  const epoch = assertSchedulerEpoch(env); const activationLineage = schedulerActivationLineage(epoch);
  const assignmentStorePath = resolveWorkerAssignmentStorePath(projectId, env); const storedAssignments = listCurrentWorkerAssignments(assignmentStorePath);
  let mailWorkers: readonly RuntimeWorker[] = [];
  const executeOrchestrationMailReconcile: NonNullable<SchedulerBoundary['orchestrationMailReconcile']> = async () => {
    const runtime = await selectRuntimeAdapter({ env });
    const deps = createAdapterSubmitDeps(runtime);
    return await runOrchestrationMailReconcileTick(createOrcaMessageSubmitDeps(runtime, deps), { workerRoster: mailWorkers });
  };
  const repository = await resolveRepositoryFromRepoRoot(sourceRepoRoot);
  if (repository !== targetRepository) throw new Error('scheduler_repository_binding_mismatch');
  const runSerializedMailTurn = async (): Promise<void> => {
    try {
      await executeOrchestrationMailReconcile();
    } catch {
      // Lifecycle reconciliation remains fail-closed and bounded. The normal
      // tick mail reconcile below remains the visible failure surface/retry.
    }
  };
  const mismatchedAssignment = storedAssignments?.find((assignment) =>
    assignment.projectId !== projectId || assignment.repository !== repository);
  if (mismatchedAssignment) throw new Error('scheduler_assignment_repository_binding_mismatch');
  const scopedAssignment = storedAssignments?.find((assignment) => assignment.repository === repository);
  let fleetObserver: FleetObserver; let fleetNudgeActuator: SchedulerFleetNudgeActuator = createTargetUnresolvedFleetNudgeActuator();
  let unresolvedReason: FleetReconciliationReason = storedAssignments === null ? 'assignment_untrusted' : 'target_unresolved';
  let assignmentReconciliation: SchedulerAssignmentReconciliation | undefined;
  let assignmentReconciliations: WorkerAssignmentLifecycleSweepResult['reconciliations'] = [];
  let assignmentLifecycleSweep: WorkerAssignmentLifecycleSweepResult | undefined;
  let fleetBindings: readonly FleetAssignmentBinding[] = [];
  let mailReconcileLoop: { stop: () => Promise<void> } | undefined;
  try {
    const runtime = await selectRuntimeAdapter({ env });
    await measuredPhase('startup-mail-reconcile', runSerializedMailTurn);
    mailReconcileLoop = startOrchestrationMailReconcileLoop(executeOrchestrationMailReconcile, cadence);
    // The cadence loop services mail while the assignment sweep runs. A second
    // synchronous mail turn every two assignments multiplied LeoPoker's sweep
    // latency without adding work beyond that already serviced loop.
    assignmentLifecycleSweep = await measuredPhase('assignment-lifecycle-reconciliation', () => reconcileWorkerAssignments({
      file: assignmentStorePath,
      repository,
      adapter: runtime,
      timeoutMs: ASSIGNMENT_RESOLUTION_CALL_TIMEOUT_MS,
      batchSize: ASSIGNMENT_LIFECYCLE_BATCH_SIZE,
      terminalMailDeps: { env },
    }));
    if (assignmentLifecycleSweep.status === 'ok') {
      assignmentReconciliations = assignmentLifecycleSweep.reconciliations;
    }
    const built = assignmentLifecycleSweep.status === 'ok'
      ? buildFleetAssignmentBindings(assignmentLifecycleSweep.bindings)
      : null;
    if (assignmentLifecycleSweep.status === 'ok' && built) {
      mailWorkers = assignmentLifecycleSweep.bindings.map(({ worker }) => worker);
      fleetBindings = built;
      fleetObserver = new FleetObserver({
        source: productionFleetObserverSource(runtime, fleetBindings),
        activationLineage,
        assignmentBindings: fleetBindings,
        configPath: productionFleetObserverConfigPath(env),
        snapshotPath: productionFleetObserverSnapshotPath(env),
      });
      const effects = createProductionFleetNudgeEffects({
        projectId,
        assignmentStorePath,
        adapter: runtime,
        resolvedAssignments: assignmentLifecycleSweep.bindings,
        fleetBindings,
        assertEpoch: () => { assertSchedulerEpoch(env); },
        env,
      });
      fleetNudgeActuator = { tick: (input) => runFleetNudgeActuator(input, effects) };
      unresolvedReason = 'target_unresolved';
    } else {
      mailWorkers = [];
      unresolvedReason = 'assignment_untrusted';
      assignmentReconciliation = {
        reason: unresolvedReason,
        ...(scopedAssignment ? { assignment: scopedAssignment } : {}),
      };
      fleetObserver = new FleetObserver({
        source: productionFleetObserverSource(runtime, []),
        activationLineage,
        assignmentBindings: [],
        configPath: productionFleetObserverConfigPath(env),
        snapshotPath: productionFleetObserverSnapshotPath(env),
      });
    }
  } catch {
    unresolvedReason = 'runtime_unavailable';
    assignmentReconciliation = {
      reason: 'runtime_unavailable',
      ...(scopedAssignment ? { assignment: scopedAssignment } : {}),
    };
    fleetObserver = createUnavailableFleetObserver('runtime-adapter-unavailable');
  }
  finally {
    await mailReconcileLoop?.stop();
  }
  const handoffPath = resolveFleetReconciliationHandoffPath(projectId, env);
  // Keep the primary binding for existing escalation consumers; the durable
  // handoff also carries every reconciliation, rather than hiding later rows.
  assignmentReconciliation ??= assignmentReconciliations.at(0);
  const publishHandoff: NonNullable<SchedulerBoundary['publishHandoff']> = ({ reason, schedulerGeneration, tickSequence, unitRef, assignment }) => {
    if (!repository) return { ok: false, reason: 'repository_identity_unresolved' };
    const binding = unitRef ? fleetBindings.find((candidate) => candidate.unitRef === unitRef) : undefined;
    const reconciliationAssignment = !binding
      ? assignment ?? (assignmentReconciliation?.reason === reason ? assignmentReconciliation.assignment : undefined)
      : undefined;
    const assignmentMetadata = binding
      ? {
          role: 'worker' as const,
          issueNumber: binding.issueNumber,
          taskId: binding.taskId,
          assignmentId: binding.assignmentId,
          assignmentGeneration: binding.assignmentGeneration,
        }
      : reconciliationAssignment
        ? {
            role: 'worker' as const,
            issueNumber: reconciliationAssignment.issueNumber,
            taskId: reconciliationAssignment.taskId,
            assignmentId: reconciliationAssignment.assignmentId,
            assignmentGeneration: reconciliationAssignment.generation,
          }
        : {};
    const result = publishFleetReconciliationHandoff({
      file: handoffPath,
      projectId,
      repository,
      activationLineage,
      schedulerGeneration,
      tickSequence,
      reason,
      ...assignmentMetadata,
      reconciliations: assignmentReconciliations.map(({ assignment, reason: reconciliationReason }) => ({
        assignmentId: assignment.assignmentId,
        assignmentGeneration: assignment.generation,
        issueNumber: assignment.issueNumber,
        taskId: assignment.taskId,
        reason: reconciliationReason,
      })),
    });
    return result.ok ? { ok: true, record: result.record } : { ok: false, reason: result.reason };
  };
  const fleetEscalation: SchedulerFleetEscalation = (invocation) => runFleetEscalationDelivery({
    ...invocation,
    // The same operator-selected Run/pin file the fleet alarm path reads, never an assignment row.
    selectedProjectFile: fleetEnvFile(env, projectId),
    primaryRoot: sourceRepoRoot,
    readRunCoordinator: (runId) => readRunCoordinatorVia(defaultOrcaExecutor, runId),
    selectAdapter: () => selectRuntimeAdapter({ env }),
  });
  const orchestrationMailReconcile: NonNullable<SchedulerBoundary['orchestrationMailReconcile']> = async () =>
    await executeOrchestrationMailReconcile();
  return {
    boundary: productionSchedulerBoundary({
      repoRoot: packRoot,
      sourceRepoRoot,
      projectId,
      env,
      fleetObserver: productionObserverBoundary(fleetObserver),
      fleetNudgeActuator,
      fleetEscalation,
      escalationStateFile: path.join(path.dirname(handoffPath), 'fleet-escalation-episodes.json'),
      schedulerIntervalMs: cadence,
      activationLineage,
      repository,
      unresolvedReason,
      ...(assignmentReconciliation ? { assignmentReconciliation } : {}),
      ...(assignmentLifecycleSweep ? { assignmentLifecycleSweep } : {}),
      fleetBindings,
      orchestrationMailReconcile,
      publishHandoff,
      targetContext: target,
    }),
    cadence,
  };
}

function errorText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

export function formatSchedulerError(error: unknown): string {
  if (error instanceof AggregateError) {
    return `${error.message}: ${error.errors.map(errorText).join('; ')}`;
  }
  return errorText(error);
}

export function schedulerFleetPhaseFailure(result: Awaited<ReturnType<typeof runSchedulerTick>>): string | null {
  if (result.observerFailure) return `scheduler_observer_untrusted:${result.observerFailure}`;
  if (result.fleetNudge?.status !== 'failed') return null;
  return `scheduler_fleet_phase_failed:${result.fleetNudge.result}`;
}

export function writeSchedulerTickResult(
  result: Awaited<ReturnType<typeof runSchedulerTick>>,
  write: (value: string) => void = (value) => { process.stdout.write(value); },
): void {
  write(`${JSON.stringify({ scheduler: { result: 'epoch-gated-tick', ...result } })}\n`);
}

async function runSingleTick(): Promise<void> {
  const { boundary } = await measuredPhase('load-production-boundary', loadProductionBoundary);
  const result = await measuredPhase('scheduler-tick', () => runSchedulerTick(boundary));
  writeSchedulerTickResult(result);
  const failure = schedulerFleetPhaseFailure(result);
  if (failure) throw new Error(failure);
}
async function runLoop(): Promise<void> {
  const { boundary, cadence } = await loadProductionBoundary();
  for (;;) {
    try {
      const result = await runSchedulerTick(boundary);
      writeSchedulerTickResult(result);
      const failure = schedulerFleetPhaseFailure(result);
      if (failure) throw new Error(failure);
    }
    catch (error) { process.stderr.write(`${formatSchedulerError(error)}\n`); }
    await new Promise((resolve) => setTimeout(resolve, cadence));
  }
}

if (process.argv[1]?.endsWith('scheduler.ts')) {
  if (process.argv[2] === 'run') runLoop().catch((error) => { process.stderr.write(`${formatSchedulerError(error)}\n`); process.exitCode = 1; });
  else if (process.argv[2] === 'tick') runSingleTick().catch((error) => { process.stderr.write(`${formatSchedulerError(error)}\n`); process.exitCode = 1; });
}
