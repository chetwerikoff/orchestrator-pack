import { closeSync, existsSync, fsyncSync, mkdirSync, openSync, writeSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { homedir } from 'node:os';
import path from 'node:path';
import type { FoundationConfig } from './config.ts';
import { parseFoundationConfig } from './config.ts';
import { FileEpochAuthority } from '../lib/cutover/activation-epoch-authority.ts';
import { resolveTargetContext, type TargetContext } from '../lib/target-context.ts';
import { fleetEnvFile, readRunCoordinatorVia, readSelectedProjectFile } from '../orca-runtime/orchestrator-attach.ts';
import { runOrcaJson } from '../orca-runtime/native.ts';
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
  MAX_UNSETTLED_DEAD_OBSERVATION_TICKS,
  listCurrentWorkerAssignments,
  listCurrentWorkerAssignmentRecords,
  readOperatorPrimaryBinding,
  sameWorkerAssignmentIdentity,
  resolveWorkerAssignmentStorePath,
  type WorkerAssignment,
  type WorkerAssignmentRecord,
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
  observeFleetEpisodes,
  fleetEpisodeKey,
  resolveFleetReconciliationHandoffPath,
  type FleetEpisodeCondition,
  type FleetEpisodeSubject,
  type FleetAssignmentReconciliation,
  type FleetReconciliationHandoff,
  type FleetReconciliationReason,
} from './fleet-reconciliation-handoff.ts';
import {
  runFleetEscalationDelivery,
  type FleetEscalationAdmission,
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
  input: Pick<FleetEscalationInvocationInput, 'evidence' | 'committedReadBack' | 'expected' | 'admission'>,
) => Promise<FleetEscalationInvocationResultV1>;
interface SchedulerAssignmentReconciliation {
  readonly reason: FleetReconciliationReason;
  readonly assignment?: WorkerAssignment;
}
interface SchedulerPublishedHandoff {
  readonly required: boolean;
  readonly record?: FleetReconciliationHandoff;
  readonly admission?: FleetEscalationAdmission;
}
interface SchedulerFleetIdentity {
  readonly schedulerGeneration: string;
  readonly tickSequence: number;
}

type SchedulerObserverFailure = 'observer_timeout' | 'observer_threw';
interface SchedulerEscalationObservation {
  readonly observer?: FleetObserverResult;
  readonly fleetNudge?: FleetNudgeResult;
  readonly observerFailure?: SchedulerObserverFailure;
}
interface SchedulerEscalationSelection {
  readonly reason: FleetReconciliationReason;
  readonly assignment?: WorkerAssignment;
  readonly admission?: FleetEscalationAdmission;
  readonly reconciliations?: readonly FleetAssignmentReconciliation[];
}
type SchedulerEpisodeRouter = (observation: SchedulerEscalationObservation) => SchedulerEscalationSelection | undefined;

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
  projectId?: string;
  activationLineage?: string;
  repository?: string;
  unresolvedReason?: FleetReconciliationReason;
  assignmentReconciliation?: SchedulerAssignmentReconciliation;
  fleetBindings?: readonly FleetAssignmentBinding[];
  routeEscalation?: SchedulerEpisodeRouter;
  publishHandoff?: (input: {
    reason: FleetReconciliationReason;
    schedulerGeneration: string;
    tickSequence: number;
    unitRef?: string;
    assignment?: WorkerAssignment;
    projectWide?: boolean;
    reconciliations?: readonly FleetAssignmentReconciliation[];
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
  schedulerIntervalMs?: number; activationLineage?: string;
  repository?: string; unresolvedReason?: FleetReconciliationReason; assignmentReconciliation?: SchedulerAssignmentReconciliation;
  fleetBindings?: readonly FleetAssignmentBinding[];
  routeEscalation?: SchedulerEpisodeRouter;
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
    ...(input.schedulerIntervalMs === undefined ? {} : { schedulerIntervalMs: input.schedulerIntervalMs }),
    ...(input.activationLineage ? { activationLineage: input.activationLineage } : {}),
    ...(input.repository ? { repository: input.repository } : {}),
    ...(input.unresolvedReason ? { unresolvedReason: input.unresolvedReason } : {}),
    ...(input.assignmentReconciliation ? { assignmentReconciliation: input.assignmentReconciliation } : {}),
    ...(input.fleetBindings ? { fleetBindings: input.fleetBindings } : {}),
    ...(input.routeEscalation ? { routeEscalation: input.routeEscalation } : {}),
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

function reconciliationReason(boundary: Pick<SchedulerBoundary, 'unresolvedReason'>, outcome: string): FleetReconciliationReason | null {
  if (outcome === 'target_unresolved') return boundary.unresolvedReason ?? 'target_unresolved';
  if (outcome === 'target_stale' || outcome === 'revalidation_failed') return 'target_stale';
  if (outcome === 'dispatch_unknown') return 'dispatch_unknown';
  if (outcome === 'send_failed') return 'effect_untrusted';
  if (outcome === 'observer_untrusted') return 'observer_untrusted';
  if (outcome === 'claim_untrusted') return 'effect_untrusted';
  return null;
}

function publishRequiredHandoff(
  boundary: SchedulerBoundary,
  observer: FleetObserverResult,
  fleetNudge: FleetNudgeResult,
): SchedulerPublishedHandoff {
  const selected = boundary.routeEscalation?.({ observer, fleetNudge });
  const candidate = fleetNudge.outcomes.find((row) => reconciliationReason(boundary, row.outcome) !== null);
  let reason: FleetReconciliationReason | null = null;
  let unitRef: string | undefined;
  if (selected) {
    reason = selected.reason;
  } else if (candidate) {
    reason = reconciliationReason(boundary, candidate.outcome)!;
    unitRef = candidate.unitRef;
  } else if (fleetNudge.status === 'failed') {
    reason = observer.status === 'failed' || fleetNudge.result === 'observer-untrusted'
      ? 'observer_untrusted'
      : 'effect_untrusted';
  } else if (boundary.assignmentReconciliation) {
    reason = boundary.assignmentReconciliation.reason;
  }
  if (!reason) return { required: false };
  if (!boundary.publishHandoff) throw new Error(`scheduler_reconciliation_handoff_unavailable:${reason}`);
  const result = boundary.publishHandoff({
    reason,
    schedulerGeneration: observer.schedulerGeneration,
    tickSequence: observer.tickSequence,
    ...(unitRef ? { unitRef } : {}),
    ...(selected?.assignment ? { assignment: selected.assignment } : {}),
    ...((selected && !selected.assignment) || ['observer_untrusted', 'runtime_unavailable', 'assignment_untrusted'].includes(reason)
      ? { projectWide: true } : {}),
    ...(selected?.reconciliations ? { reconciliations: selected.reconciliations } : {}),
  });
  if (!result.ok) throw new Error(`scheduler_reconciliation_handoff_failed:${result.reason ?? reason}`);
  return { required: true, ...(result.record ? { record: result.record } : {}),
    ...(selected?.admission ? { admission: selected.admission } : {}) };
}

async function evaluateFleetEscalation(
  boundary: SchedulerBoundary,
  handoff: SchedulerPublishedHandoff,
  identity: SchedulerFleetIdentity,
): Promise<FleetEscalationInvocationResultV1 | undefined> {
  if (!handoff.required || !boundary.fleetEscalation) return undefined;
  return boundary.fleetEscalation({
    evidence: handoff.record ?? null,
    committedReadBack: handoff.record !== undefined,
    ...(handoff.admission ? { admission: handoff.admission } : {}),
    expected: {
      projectId: String(boundary.projectId ?? ''),
      repository: String(boundary.repository ?? ''),
      activationLineage: String(boundary.activationLineage ?? ''),
      schedulerGeneration: identity.schedulerGeneration,
      tickSequence: identity.tickSequence,
    },
  });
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
  const selected = boundary.routeEscalation?.({ observerFailure: reason });
  const published = boundary.publishHandoff({
    reason: selected?.reason ?? 'observer_untrusted',
    schedulerGeneration,
    tickSequence,
    // The episode router opts into subject classification; preserve the legacy
    // observer-failure handoff shape for independent boundaries without it.
    ...(selected?.assignment ? { assignment: selected.assignment }
      : boundary.routeEscalation ? { projectWide: true } : {}),
    ...(selected?.reconciliations ? { reconciliations: selected.reconciliations } : {}),
  });
  if (!published.ok) throw new Error(`scheduler_reconciliation_handoff_failed:${published.reason ?? 'observer_untrusted'}`);
  return {
    handoff: { required: true, ...(published.record ? { record: published.record } : {}),
      ...(selected?.admission ? { admission: selected.admission } : {}) },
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

function episodeSubject(assignment: WorkerAssignment): FleetEpisodeSubject {
  return { assignmentId: assignment.assignmentId, assignmentGeneration: assignment.generation,
    taskId: assignment.taskId, bindingKey: assignment.bindingKey, issueNumber: assignment.issueNumber };
}

function matchesEpisodeSubject(row: WorkerAssignmentRecord, subject: FleetEpisodeSubject): boolean {
  return row.assignmentId === subject.assignmentId && row.generation === subject.assignmentGeneration
    && row.taskId === subject.taskId && row.bindingKey === subject.bindingKey
    && row.issueNumber === subject.issueNumber;
}

/**
 * Bind pointer protection to the selected Run through the existing native
 * Task-selected Dispatch read. A pointer alone is not an owner witness.
 * The delivery seam separately revalidates the selected coordinator seat.
 */
function protectedRetirementOwner(input: {
  readonly file: string;
  readonly projectId: string;
  readonly repository: string;
  readonly assignment: WorkerAssignment;
  readonly env: NodeJS.ProcessEnv;
}): (() => boolean) | undefined {
  const { file, projectId, repository, assignment, env } = input;
  if (assignment.kind !== 'local' || assignment.provider !== 'orca') return undefined;
  const selectedFile = fleetEnvFile(env, projectId);
  const selected = readSelectedProjectFile(selectedFile);
  if (!selected.ok || !selected.handle) return undefined;
  const pointerStillCurrent = (): boolean => {
    const pointer = readOperatorPrimaryBinding(file, { projectId, repository });
    const now = readSelectedProjectFile(selectedFile);
    return pointer.ok && pointer.status === 'binding_current'
      && sameWorkerAssignmentIdentity(pointer.assignment, assignment)
      && pointer.assignment.issueNumber === assignment.issueNumber
      && pointer.assignment.deadObservationTicks === assignment.deadObservationTicks
      && now.ok && now.runId === selected.runId && now.handle === selected.handle;
  };
  if (!pointerStillCurrent()) return undefined;
  const shown = runOrcaJson<{ dispatch?: { id?: unknown; taskId?: unknown; task_id?: unknown; runId?: unknown; run_id?: unknown } }>(
    ['orchestration', 'dispatch-show', '--task', assignment.taskId],
    { env, timeoutMs: ASSIGNMENT_RESOLUTION_CALL_TIMEOUT_MS },
  );
  const dispatch = shown.ok ? shown.result?.dispatch : undefined;
  if (!dispatch || dispatch.id !== assignment.bindingKey
    || (dispatch.taskId !== undefined && dispatch.taskId !== assignment.taskId)
    || (dispatch.task_id !== undefined && dispatch.task_id !== assignment.taskId)
    || (dispatch.runId ?? dispatch.run_id) !== selected.runId
    || (dispatch.runId !== undefined && dispatch.run_id !== undefined && dispatch.runId !== dispatch.run_id)
    || !pointerStillCurrent()) return undefined;
  return pointerStillCurrent;
}

/**
 * One fresh supervised lifecycle snapshot supplies the notification policy.
 * The cached runLoop boundary may still emit ordinary diagnostics but cannot
 * advance or clear episodes from the same lifecycle evidence again.
 */
export function createSchedulerEpisodeRouter(input: {
  readonly projectId: string;
  readonly repository: string;
  readonly handoffFile: string;
  readonly sweep?: WorkerAssignmentLifecycleSweepResult;
  readonly startupReason?: FleetReconciliationReason;
  readonly bindings: readonly FleetAssignmentBinding[];
  readonly readCurrent: () => readonly WorkerAssignmentRecord[] | null;
  readonly currentStoreExists?: () => boolean;
  readonly protectionOwner: (assignment: WorkerAssignment) => (() => boolean) | undefined;
  readonly defectLog?: string;
  readonly diagnostic: (message: string) => void;
}): SchedulerEpisodeRouter {
  let fresh = true;
  return (observation) => {
    if (!fresh) return undefined;
    fresh = false;
    const { observer, fleetNudge, observerFailure } = observation;
    const conditions: FleetEpisodeCondition[] = [];
    const candidates = new Map<string, { assignment: WorkerAssignment; stillCurrent: () => boolean }>();
    const diagnostics = new Map<string, WorkerAssignment>();
    const current = input.readCurrent();
    const trustedRows = current && current.every((row) => row.projectId === input.projectId && row.repository === input.repository)
      ? current : null;
    const exactCurrent = (assignment: WorkerAssignment): boolean => {
      const rows = input.readCurrent();
      return Boolean(rows && rows.every((row) => row.projectId === input.projectId && row.repository === input.repository)
        && rows.some((row) => sameWorkerAssignmentIdentity(row, assignment)
          && row.issueNumber === assignment.issueNumber));
    };
    const add = (reason: FleetReconciliationReason, cause: string, assignment?: WorkerAssignment,
      action?: FleetEpisodeCondition['action'], stillCurrent?: () => boolean): void => {
      if (reason === 'remote_not_applicable') return;
      const condition: FleetEpisodeCondition = { reason, cause,
        ...(assignment ? { subject: episodeSubject(assignment) } : {}), ...(action ? { action } : {}) };
      const key = fleetEpisodeKey(condition);
      if (conditions.some((other) => fleetEpisodeKey(other) === key)) return;
      conditions.push(condition);
      if (assignment) diagnostics.set(key, assignment);
      if (assignment && action && stillCurrent) candidates.set(key, { assignment, stillCurrent });
    };
    const healthyObserver = observer?.status === 'complete' && observer.snapshotCommitted === true;
    const matchingNudge = healthyObserver && fleetNudge !== undefined
      && fleetNudge.schedulerGeneration === observer.schedulerGeneration && fleetNudge.tickSequence === observer.tickSequence;
    const healthyNudge = matchingNudge && fleetNudge.status === 'complete';
    const startupReason = input.startupReason ?? (!trustedRows || input.sweep?.status === 'assignment_untrusted'
      ? 'assignment_untrusted' : undefined);
    if (startupReason) add(startupReason, startupReason);
    else if (observerFailure || !healthyObserver) add('observer_untrusted', 'observer_untrusted');
    const rows = input.sweep?.status === 'ok' ? input.sweep.reconciliations : [];
    if (!startupReason && trustedRows) {
      for (const row of rows) {
        const assignment = row.assignment;
        const currentRow = trustedRows.find((item) => sameWorkerAssignmentIdentity(item, assignment)
          && item.issueNumber === assignment.issueNumber);
        if (!currentRow || row.reason === 'remote_not_applicable') continue;
        if (row.retirementFailure) {
          const reason = row.retirementFailure.result.reason;
          if (reason === 'assignment_stale') continue;
          if (reason === 'assignment_protected'
            && (row.retirementFailure.terminalMailSettled || (assignment.deadObservationTicks ?? 0) >= MAX_UNSETTLED_DEAD_OBSERVATION_TICKS)) {
            const owner = input.protectionOwner(assignment);
            if (owner) {
              add('target_unresolved', 'assignment_protected', assignment, 'protected_retirement',
                () => exactCurrent(assignment) && owner());
              continue;
            }
          }
          add(reason === 'assignment_store_untrusted' ? 'assignment_untrusted' : 'target_unresolved', reason, assignment);
        } else if (row.internalFailure) {
          const cause = row.internalFailure;
          if (cause === 'assignment_untrusted' || cause === 'runtime_unavailable') add(cause, cause);
          else add('target_unresolved', cause, assignment);
        }
        // A plain reconciliation is not evidence of a fault: dead/terminal mail
        // settlement below the existing bound remains entirely supervisor-owned.
      }
      if (matchingNudge && fleetNudge) {
        for (const outcome of fleetNudge.outcomes) {
          const binding = input.bindings.find((row) => row.unitRef === outcome.unitRef);
          const assignment = binding && input.sweep?.status === 'ok'
            ? input.sweep.bindings.find(({ assignment: row }) => row.assignmentId === binding.assignmentId
              && row.generation === binding.assignmentGeneration && row.taskId === binding.taskId)?.assignment
            : undefined;
          const currentAssignment = assignment && exactCurrent(assignment) ? assignment : undefined;
          if (outcome.outcome === 'dispatch_unknown' && currentAssignment) {
            add('dispatch_unknown', 'dispatch_unknown', currentAssignment, 'dispatch_unknown',
              () => exactCurrent(currentAssignment));
          } else {
            const reason = reconciliationReason({ unresolvedReason: 'target_unresolved' }, outcome.outcome);
            if (!reason || reason === 'remote_not_applicable') continue;
            if (reason === 'observer_untrusted') add(reason, reason);
            else if (assignment && !currentAssignment) continue; // observed replacement/retirement, not a fault
            else add(reason, reason, currentAssignment);
          }
        }
        if (fleetNudge.status === 'failed' && !fleetNudge.outcomes.some((row) =>
          reconciliationReason({}, row.outcome) !== null)) {
          const reason = fleetNudge.result === 'observer-untrusted' ? 'observer_untrusted' : 'effect_untrusted';
          add(reason, reason);
        }
      }
    }
    const cleared = (condition: FleetEpisodeCondition): boolean => {
      if (condition.subject) {
        if (!trustedRows || input.currentStoreExists?.() === false) return false;
        const row = trustedRows.find((candidate) => matchesEpisodeSubject(candidate, condition.subject!));
        if (!row) return true; // complete trusted current assignment store proves retirement/replacement
        if (condition.action === 'dispatch_unknown' || condition.reason === 'dispatch_unknown') return false;
        const active = input.sweep?.status === 'ok' && input.sweep.bindings.some(({ assignment }) =>
          sameWorkerAssignmentIdentity(row, assignment) && assignment.issueNumber === row.issueNumber);
        // An active exact binding proves the dead/protected or missing-binding
        // condition cleared. A missing journal outcome alone never clears unknown dispatch.
        const liveUnready = input.sweep?.status === 'ok'
          && input.sweep.liveUnreadyAssignments?.some((assignment) =>
            sameWorkerAssignmentIdentity(row, assignment) && assignment.issueNumber === row.issueNumber);
        // Positive parked-terminal evidence clears a missing-target/dead
        // protection condition without creating an actionable fleet binding.
        const recoveredTarget = liveUnready && condition.reason === 'target_unresolved'
          && (condition.cause === 'target_unresolved' || condition.cause === 'assignment_protected');
        return Boolean((active || recoveredTarget) && healthyObserver && (!condition.cause.startsWith('assignment_retire_')));
      }
      if (condition.reason === 'runtime_unavailable' || condition.reason === 'assignment_untrusted') {
        return !startupReason && input.sweep?.status === 'ok' && Boolean(trustedRows)
          && !conditions.some((row) => row.reason === condition.reason);
      }
      if (condition.reason === 'dispatch_unknown') return false;
      return Boolean(healthyNudge && !startupReason && !conditions.some((row) => row.reason === condition.reason));
    };
    // A one-shot actuator may not report the unknown outcome again. An unsent
    // independent condition remains eligible only if its exact assignment is
    // still bound in this fresh trusted sweep.
    const retainAction = (condition: FleetEpisodeCondition): boolean => {
      if (startupReason || !healthyObserver || condition.action !== 'dispatch_unknown' || !condition.subject
        || !trustedRows || input.sweep?.status !== 'ok') return false;
      const found = input.sweep.bindings.find(({ assignment }) => matchesEpisodeSubject(assignment, condition.subject!));
      if (!found || !exactCurrent(found.assignment)) return false;
      const key = fleetEpisodeKey(condition);
      candidates.set(key, { assignment: found.assignment, stillCurrent: () => exactCurrent(found.assignment) });
      diagnostics.set(key, found.assignment);
      conditions.push(condition);
      return true;
    };
    let memory: ReturnType<typeof observeFleetEpisodes> = null;
    try {
      memory = observeFleetEpisodes({ handoffFile: input.handoffFile, projectId: input.projectId,
        repository: input.repository, conditions, cleared, retainAction, defectLog: input.defectLog, diagnostic: input.diagnostic });
    } catch {
      input.diagnostic('fleet escalation episode processing failed; notification withheld');
    }
    const reconciliations: FleetAssignmentReconciliation[] = rows.map(({ assignment, reason }) => ({
      assignmentId: assignment.assignmentId, assignmentGeneration: assignment.generation,
      issueNumber: assignment.issueNumber, taskId: assignment.taskId, reason,
    }));
    for (const condition of conditions) {
      const assignment = diagnostics.get(fleetEpisodeKey(condition));
      if (!assignment || reconciliations.some((row) => row.assignmentId === assignment.assignmentId
        && row.assignmentGeneration === assignment.generation && row.reason === condition.reason)) continue;
      reconciliations.push({ assignmentId: assignment.assignmentId, assignmentGeneration: assignment.generation,
        issueNumber: assignment.issueNumber, taskId: assignment.taskId, reason: condition.reason });
    }
    for (const episode of memory?.eligible ?? []) {
      const candidate = candidates.get(fleetEpisodeKey(episode));
      if (!episode.action || !episode.subject || !candidate || !candidate.stillCurrent()) continue;
      if (!memory!.reserve(episode.number)) break;
      return { reason: episode.reason, assignment: candidate.assignment, reconciliations, admission: {
        action: episode.action, subject: episode.subject, number: episode.number, stillCurrent: candidate.stillCurrent,
      } };
    }
    const first = conditions[0];
    if (first) return { reason: first.reason, assignment: diagnostics.get(fleetEpisodeKey(first)), reconciliations };
    if (rows.length > 0) return { reason: rows[0]!.reason, assignment: rows[0]!.assignment, reconciliations };
    return undefined;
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
  const publishHandoff: NonNullable<SchedulerBoundary['publishHandoff']> = ({ reason, schedulerGeneration, tickSequence, unitRef, assignment, projectWide, reconciliations }) => {
    if (!repository) return { ok: false, reason: 'repository_identity_unresolved' };
    const binding = unitRef ? fleetBindings.find((candidate) => candidate.unitRef === unitRef) : undefined;
    const reconciliationAssignment = assignment ?? (!projectWide && !binding && assignmentReconciliation?.reason === reason
      ? assignmentReconciliation.assignment
      : undefined);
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
      episodePolicy: 1,
      reconciliations: reconciliations ?? assignmentReconciliations.map(({ assignment, reason: reconciliationReason }) => ({
        assignmentId: assignment.assignmentId,
        assignmentGeneration: assignment.generation,
        issueNumber: assignment.issueNumber,
        taskId: assignment.taskId,
        reason: reconciliationReason,
      })),
    });
    return result.ok ? { ok: true, record: result.record } : { ok: false, reason: result.reason };
  };
  const routeEscalation = createSchedulerEpisodeRouter({
    projectId, repository, handoffFile: handoffPath, sweep: assignmentLifecycleSweep,
    ...(unresolvedReason === 'runtime_unavailable' || unresolvedReason === 'assignment_untrusted'
      ? { startupReason: unresolvedReason } : {}),
    bindings: fleetBindings,
    // A missing store is not affirmative clearance of a previously recorded row.
    readCurrent: () => existsSync(assignmentStorePath) ? listCurrentWorkerAssignmentRecords(assignmentStorePath)
      : storedAssignments?.length === 0 ? [] : null,
    currentStoreExists: () => existsSync(assignmentStorePath),
    protectionOwner: (assignment) => protectedRetirementOwner({
      file: assignmentStorePath, projectId, repository, assignment, env,
    }),
    defectLog: env.FLEET_DEFECT_LOG,
    diagnostic: (message) => { process.stderr.write(message + '\n'); },
  });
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
      routeEscalation,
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
