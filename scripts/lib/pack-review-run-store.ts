import {
  appendFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import type { PackReviewer, PackReviewerResolutionSource } from './resolve-pack-reviewer.ts';
import {
  arbiterOccurrences,
  isArbiterNotFixingFinding,
  isArbiterSourceFinding,
  normalizeArbiterRecord,
  projectArbiterUnion,
  type ArbiterUnionFinding,
  type PackReviewGptArbiterRecord,
} from './pack-review-arbiter.ts';
import { TURN_STATES } from '../chatgpt-browser-turn/contracts.ts';
import {
  PACK_REVIEW_CAPS,
  PACK_REVIEW_CAP_MAP_VERSION,
  PACK_REVIEW_LOGICAL_CAPS,
  PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
  PACK_REVIEW_TIERED_SOURCE_ACCOUNTING_VERSION,
  PACK_REVIEW_TWO_SOURCE_ACCOUNTING_VERSION,
  PACK_REVIEW_DISTINCT_HEAD_CAP_MAP_VERSION,
  PACK_REVIEW_DISTINCT_HEAD_CAPS,
  PACK_REVIEW_LEGACY_CAP_MAP_VERSION,
  selectPackReviewGptSourceCardinality,
  readPackReviewAuthorityUnderHeldStoreLock,
  stableJson,
  type PackReviewAutomaticBudgetDisposition,
  type PackReviewAuthorityDocument,
} from '../pack-review-state.ts';

export const PACK_REVIEW_RUN_STORE_SCHEMA_VERSION = 1;
export const PACK_REVIEW_ACTIVE_STATUSES = new Set(['queued', 'preparing', 'running', 'reviewing']);
export const PACK_REVIEW_TERMINAL_STATUSES = new Set([
  'up_to_date',
  'commented',
  'changes_requested',
  'failed',
  'timed_out',
  'cancelled',
]);

export type PackReviewRunStatus =
  | 'queued'
  | 'preparing'
  | 'running'
  | 'reviewing'
  | 'up_to_date'
  | 'commented'
  | 'changes_requested'
  | 'failed'
  | 'timed_out'
  | 'cancelled';

const PACK_REVIEW_VERDICT_TERMINAL_STATUSES = new Set<PackReviewRunStatus>([
  'up_to_date',
  'commented',
  'changes_requested',
]);

export type GithubCommentReviewReconciliationPhase =
  | 'prepared'
  | 'comment_posted'
  | 'dismissals_pending'
  | 'complete';

export interface GithubCommentReviewReconciliation {
  schemaVersion: 1;
  event: 'COMMENT';
  phase: GithubCommentReviewReconciliationPhase;
  actorLogin: string;
  commentBody: string;
  commentReviewId?: number | string;
  commentReviewUrl?: string;
  pendingDismissalReviewIds: Array<number | string>;
  dismissedReviewIds: Array<number | string>;
  preparedAtUtc: string;
  updatedAtUtc: string;
  lastError?: string;
}

export type PackReviewDeliveryChannel = 'githubComment' | 'requiredStatus' | 'workerNotification' | 'noJudgmentWorkerNotification';
export type PackReviewDeliveryState = 'succeeded' | 'delivered' | 'failed' | 'escalated';

export interface PackReviewDeliveryOutcome {
  state: PackReviewDeliveryState;
  recordedAtUtc: string;
  reason: string;
  idempotencyKey: string;
}

export interface PackReviewJournalOutcome {
  state: 'persisted' | 'journal_write_failed';
  recordedAtUtc: string;
  reason: string;
  idempotencyKey: string;
  attempts: number;
}

export type PackReviewSourceSlotLifecycle = 'planned' | 'invocation_started' | 'terminal';
export interface PackReviewSourceSlotAttemptHistory {
  invocationId: string;
  attemptOrdinal: number;
  terminalClass: string;
}

export interface PackReviewSourceSlotRecord {
  slotId: string;
  ordinal: number;
  lifecycle: PackReviewSourceSlotLifecycle;
  invocationId?: string;
  attemptOrdinal?: number;
  admissionStartedAtUtc?: string;
  launchProfileKey?: string;
  launchCdpUrl?: string;
  terminalClass?: string;
  attemptHistory?: PackReviewSourceSlotAttemptHistory[];
  terminalResult?: unknown;
  payload?: unknown;
}

export interface PackReviewGptRoundRecord {
  schema: 'pack-review-gpt-round/v1';
  reviewer: 'gpt';
  tier: 'T1' | 'T2' | 'T3';
  accountingVersion?: string;
  roundOrdinal: number;
  cardinality: number;
  issueNumber: number;
  boundIssueSnapshotDigest: string;
  sourceSlots: PackReviewSourceSlotRecord[];
  settledSourceCount?: number;
}

export type PackReviewGptCoverageKind = 'complete' | 'partial' | 'empty';

export interface PackReviewGptCoverage {
  kind: PackReviewGptCoverageKind;
  completedSourceCount: number;
  cardinality: number;
  completedSourceSlotIds: string[];
  incompleteSources: Array<{
    sourceSlotId: string;
    lifecycle: PackReviewSourceSlotLifecycle;
    terminalClass?: string;
    invocationId?: string;
    timedOut: boolean;
    cancelled: boolean;
    reason?: string;
  }>;
}

export function derivePackReviewGptCoverage(round: PackReviewGptRoundRecord | undefined): PackReviewGptCoverage | undefined {
  if (!round || round.reviewer !== 'gpt') return undefined;
  const completed = round.sourceSlots.filter((slot) => (
    slot.lifecycle === 'terminal'
    && (slot.terminalClass === 'complete_clean' || slot.terminalClass === 'complete_findings')
  ));
  const completedIds = new Set(completed.map((slot) => slot.slotId));
  const incompleteSources = round.sourceSlots
    .filter((slot) => !completedIds.has(slot.slotId))
    .map((slot) => {
      const terminal = slot.terminalResult
        && typeof slot.terminalResult === 'object'
        && !Array.isArray(slot.terminalResult)
        ? slot.terminalResult as Record<string, unknown>
        : {};
      const reason = String(
        terminal.cause
        ?? terminal.source_comment_reason
        ?? terminal.error
        ?? '',
      ).trim();
      return {
        sourceSlotId: slot.slotId,
        lifecycle: slot.lifecycle,
        ...(slot.terminalClass ? { terminalClass: slot.terminalClass } : {}),
        ...(slot.invocationId ? { invocationId: slot.invocationId } : {}),
        timedOut: terminal.process_timed_out === true || terminal.process_exit_code === 124,
        cancelled: terminal.process_cancelled === true,
        ...(reason ? { reason: reason.slice(0, 240) } : {}),
      };
    });
  return {
    kind: completed.length === 0
      ? 'empty'
      : completed.length === round.cardinality
        ? 'complete'
        : 'partial',
    completedSourceCount: completed.length,
    cardinality: round.cardinality,
    completedSourceSlotIds: completed.map((slot) => slot.slotId),
    incompleteSources,
  };
}

/**
 * An unfinished GPT source census is not a logical review round charge.
 * This is a read-time outcome, never a mutable run disposition. Callers must
 * supply the current canonical consumed ordinals rather than inferring a cap
 * charge from automaticBudgetDisposition (verdict eligibility).
 */
export function derivePackReviewNoJudgmentBudgetOutcome(
  run: PackReviewRunRecord,
  consumedRoundOrdinals: readonly number[],
): 'non_consuming_no_judgment' | null {
  const coverage = derivePackReviewGptCoverage(run.reviewRound);
  if (![PACK_REVIEW_LOGICAL_CAP_MAP_VERSION, PACK_REVIEW_TIERED_SOURCE_ACCOUNTING_VERSION, PACK_REVIEW_TWO_SOURCE_ACCOUNTING_VERSION].includes(run.accountingVersion ?? '')
    || !Number.isInteger(run.logicalRoundOrdinal)
    || !['failed', 'timed_out', 'cancelled'].includes(run.status)
    || run.automaticBudgetDisposition !== 'consume'
    || !coverage || coverage.kind !== 'empty'
    || hasPersistedPackReviewVerdict(run)
    || run.reviewVerdict !== undefined
    || run.journalOutcome?.state === 'persisted'
    || consumedRoundOrdinals.includes(run.logicalRoundOrdinal!)) return null;
  return 'non_consuming_no_judgment';
}

export interface PackReviewNativeAttemptBinding {
  schema: 'pack-review-native-attempt/v1';
  reviewer: 'codex' | 'claude';
  invocationOrdinal: number;
  startedAtUtc: string;
  effectiveBudgetMs: number;
  wrapperPid?: number;
  processGroupId?: number;
  childPid?: number;
  childProcessGroupId?: number;
  childStartedAtUtc?: string;
}

/** Identity for a frozen, non-cap-consuming final FINDINGS delta review.
 * This is an ordinary persisted review run; its verdict, sources and journal
 * stay in the existing run fields and existing claim/recovery path.
 */
export interface PackReviewFinalCapDelta {
  originalRunId: string;
  originalCycleId: string;
  repository: string;
  prNumber: number;
  selectedBaseRef: string;
  fromSha: string;
  toSha: string;
  reviewer: PackReviewer;
  sourceSlotIds: string[];
  issueDigest: string;
  contextDigest: string;
  priorFindings: unknown[];
}

export interface PackReviewRunRecord {
  schemaVersion: 1;
  id: string;
  runId: string;
  projectId: string;
  key: string;
  prNumber: number;
  targetSha: string;
  headSha: string;
  status: PackReviewRunStatus;
  latestRunStatus: PackReviewRunStatus;
  linkedSessionId: string;
  startReason: string;
  surface: string;
  trustedPackRoot: string;
  sourceRepoRoot: string;
  automaticBudgetDisposition: PackReviewAutomaticBudgetDisposition;
  accountingVersion?: string;
  reviewCycleId?: string;
  logicalRoundOrdinal?: number;
  logicalRoundCap?: number;
  resolvedReviewer?: PackReviewer;
  resolvedReviewerSource?: PackReviewerResolutionSource;
  /** Reviewer that produced an accepted verdict, not a hypothetical reviewer selection. */
  executedReviewer?: PackReviewer;
  reviewerExecutionRunId?: string;
  reviewerInvokedForThisRun?: boolean;
  nativeAttempt?: PackReviewNativeAttemptBinding;
  reviewTargetRoot?: string;
  runnerPid: number;
  createdAt: string;
  updatedAt: string;
  heartbeatAtUtc: string;
  sameKeyOrder?: number;
  completedAtUtc?: string;
  exitCode?: number | null;
  failureReason?: string;
  githubReviewId?: number | string;
  githubReviewUrl?: string;
  githubReviewEvent?: 'APPROVE' | 'COMMENT' | 'REQUEST_CHANGES';
  githubReviewReconciliation?: GithubCommentReviewReconciliation;
  reviewVerdict?: 'clean' | 'findings';
  findingCount?: number;
  findings: unknown[];
  journalOutcome?: PackReviewJournalOutcome;
  deliveryOutcomes: Partial<Record<PackReviewDeliveryChannel, PackReviewDeliveryOutcome>>;
  canonicalRepository?: string;
  reviewRound?: PackReviewGptRoundRecord;
  finalCapDelta?: PackReviewFinalCapDelta;
  /** Opus arbiter decisions and findings for the settled GPT round (Issue #2892). */
  gptArbiter?: PackReviewGptArbiterRecord;
  /** Immutable exact body for native as well as GPT verdicts. */
  boundIssueSnapshotDigest?: string;
  stale?: boolean;
}

export const PACK_REVIEW_STALE_FAILURE_REASON = 'runner_disappeared_stale';
export const PACK_REVIEW_PR_CLOSED_FAILURE_REASON = 'pr_closed';

export interface PackReviewStoreOptions {
  projectId?: string;
  storeRoot?: string;
  now?: Date;
}

export function hasValidPackReviewJournalOutcome(record: PackReviewRunRecord): boolean {
  const journal = record.journalOutcome;
  return Boolean(
    journal
      && (journal.state === 'persisted' || journal.state === 'journal_write_failed')
      && typeof journal.recordedAtUtc === 'string'
      && journal.recordedAtUtc.length > 0
      && typeof journal.reason === 'string'
      && journal.reason.length > 0
      && journal.idempotencyKey === `verdict:${record.id}:${record.targetSha}`
      && Number.isInteger(journal.attempts)
      && journal.attempts > 0,
  );
}

export function hasValidPackReviewDeliveryOutcome(
  outcome: unknown,
  expectedIdempotencyKey?: string,
): outcome is PackReviewDeliveryOutcome {
  if (!outcome || typeof outcome !== 'object' || Array.isArray(outcome)) return false;
  const candidate = outcome as Partial<PackReviewDeliveryOutcome>;
  return (candidate.state === 'succeeded'
      || candidate.state === 'delivered'
      || candidate.state === 'failed'
      || candidate.state === 'escalated')
    && typeof candidate.recordedAtUtc === 'string'
    && candidate.recordedAtUtc.length > 0
    && typeof candidate.reason === 'string'
    && candidate.reason.length > 0
    && typeof candidate.idempotencyKey === 'string'
    && candidate.idempotencyKey.length > 0
    && (!expectedIdempotencyKey || candidate.idempotencyKey === expectedIdempotencyKey);
}

export function hasValidPackReviewGithubReconciliation(
  value: unknown,
  expectedPhase?: GithubCommentReviewReconciliationPhase,
): value is GithubCommentReviewReconciliation {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const candidate = value as Partial<GithubCommentReviewReconciliation>;
  return candidate.schemaVersion === 1
    && candidate.event === 'COMMENT'
    && (candidate.phase === 'prepared'
      || candidate.phase === 'comment_posted'
      || candidate.phase === 'dismissals_pending'
      || candidate.phase === 'complete')
    && (!expectedPhase || candidate.phase === expectedPhase)
    && typeof candidate.actorLogin === 'string'
    && typeof candidate.commentBody === 'string'
    && Array.isArray(candidate.pendingDismissalReviewIds)
    && Array.isArray(candidate.dismissedReviewIds)
    && typeof candidate.preparedAtUtc === 'string'
    && candidate.preparedAtUtc.length > 0
    && typeof candidate.updatedAtUtc === 'string'
    && candidate.updatedAtUtc.length > 0;
}

export interface CreatePackReviewRunInput extends PackReviewStoreOptions {
  prNumber: number;
  headSha: string;
  linkedSessionId?: string;
  startReason?: string;
  surface?: string;
  trustedPackRoot: string;
  sourceRepoRoot: string;
  canonicalRepository?: string;
  legacyRepositoryBySourceRoot?: Record<string, string>;
  reviewRound?: PackReviewGptRoundRecord;
  finalCapDelta?: PackReviewFinalCapDelta;
  /** Not persisted; the runner's positive final-cap admission. */
  allowRunnerFinalCapDeltaStart?: boolean;
  boundIssueSnapshotDigest?: string;
  accountingVersion?: string;
  reviewCycleId?: string;
  logicalRoundOrdinal?: number;
  logicalRoundCap?: number;
  resolvedReviewer?: PackReviewer;
  resolvedReviewerSource?: PackReviewerResolutionSource;
  automaticBudgetDisposition?: PackReviewAutomaticBudgetDisposition;
  /** Ephemeral authorization from an explicit post-cap PR-led invocation; never stored. */
  allowExplicitSupplementalStart?: boolean;
  allowCompletedSameHeadReplay?: boolean;
  allowSameRoundReplacement?: boolean;
}

interface LockHandle {
  lockDir: string;
}

const DEFAULT_PROJECT_ID = 'orchestrator-pack';
const DEFAULT_STALE_MINUTES = 10;
const SAFE_STALE_FLOOR_MINUTES = 2;
const LOCK_WAIT_ATTEMPTS = 400;
const LOCK_WAIT_MS = 25;
const LOCK_UNREADABLE_STALE_MS = 30_000;
const RECORD_RENAME_ATTEMPTS = 4;
const RECORD_RENAME_BACKOFF_MS = 10;
const TRANSIENT_RENAME_ERROR_CODES = new Set(['EACCES', 'EBUSY', 'EPERM']);
const PACK_REVIEW_SOURCE_SLOT_LIFECYCLE_RANK: Record<PackReviewSourceSlotLifecycle, number> = {
  planned: 0,
  invocation_started: 1,
  terminal: 2,
};
const COMPLETE_GPT_TERMINAL_CLASSES = new Set(['complete_clean', 'complete_findings']);
const HARVEST_GPT_TERMINAL_CLASSES = new Set(['harvest_failed', 'no_reply', 'forbidden_verdict_envelope']);
const GPT_BROWSER_TURN_STATES = new Set<string>(TURN_STATES);

function sleepSync(milliseconds: number): void {
  const cell = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(cell, 0, 0, milliseconds);
}

function errorCode(error: unknown): string {
  return error instanceof Error && 'code' in error
    ? String((error as NodeJS.ErrnoException).code ?? '')
    : '';
}

function renameRecordWithRetry(temp: string, path: string): void {
  // On Linux/POSIX, rename(2) atomically replaces an existing file (not a directory),
  // so readers see prior or new content without an absence window. Windows may report
  // transient contention (EPERM/EBUSY/EACCES); retry rename itself, never pre-delete.
  for (let attempt = 1; attempt <= RECORD_RENAME_ATTEMPTS; attempt += 1) {
    try {
      renameSync(temp, path);
      return;
    } catch (error) {
      const code = errorCode(error);
      if (!TRANSIENT_RENAME_ERROR_CODES.has(code)) throw error;
      if (attempt === RECORD_RENAME_ATTEMPTS) {
        throw new Error(
          `pack review run store atomic replace failed: rename_retry_exhausted code=${code} attempts=${RECORD_RENAME_ATTEMPTS} destination=${path}`,
          { cause: error },
        );
      }
      sleepSync(RECORD_RENAME_BACKOFF_MS * attempt);
    }
  }
}

export function trimPackReviewValue(value: unknown): string {
  return String(value ?? '').trim();
}

export function describePackReviewError(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function asObject(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('pack review run record must be a JSON object');
  }
  return value as Record<string, unknown>;
}

function requiredString(value: unknown, name: string, path = ''): string {
  const text = String(value ?? '').trim();
  if (!text) throw new Error(`corrupt pack review run record${path ? ` at ${path}` : ''}: missing ${name}`);
  return text;
}

function requiredPositiveInteger(value: unknown, name: string, path = ''): number {
  const number = Number(value);
  if (!Number.isInteger(number) || number <= 0) {
    throw new Error(`corrupt pack review run record${path ? ` at ${path}` : ''}: invalid ${name}`);
  }
  return number;
}

function requiredJsonString(value: unknown, name: string, path = ''): string {
  if (typeof value !== 'string') {
    throw new Error(`corrupt pack review run record${path ? ` at ${path}` : ''}: invalid ${name} type`);
  }
  const text = value.trim();
  if (!text) throw new Error(`corrupt pack review run record${path ? ` at ${path}` : ''}: missing ${name}`);
  return text;
}

function requiredJsonPositiveInteger(value: unknown, name: string, path = ''): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value <= 0) {
    throw new Error(`corrupt pack review run record${path ? ` at ${path}` : ''}: invalid ${name}`);
  }
  return value;
}

function requiredJsonNonNegativeInteger(value: unknown, name: string, path: string): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 0) {
    throw new Error(`corrupt pack review run record at ${path}: invalid ${name}`);
  }
  return value;
}

function normalizeAutomaticBudgetDisposition(
  value: unknown,
  path = '',
): PackReviewAutomaticBudgetDisposition {
  const disposition = value === undefined || value === null || value === '' ? 'consume' : String(value);
  if (disposition !== 'consume' && disposition !== 'non_consuming_explicit') {
    throw new Error(`corrupt pack review run record${path ? ` at ${path}` : ''}: invalid automaticBudgetDisposition`);
  }
  return disposition;
}

function normalizePackReviewFinalCapDelta(value: unknown, path = ''): PackReviewFinalCapDelta {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`corrupt pack review run record at ${path}: invalid finalCapDelta`);
  }
  const v = value as Record<string, unknown>;
  const required = (key: string) => requiredJsonString(v[key], `finalCapDelta ${key}`, path);
  const sha = (key: string) => {
    const text = required(key).toLowerCase();
    if (!/^[0-9a-f]{40}$/.test(text)) throw new Error(`invalid finalCapDelta ${key}`);
    return text;
  };
  const originalRunId = required('originalRunId');
  if (!/^prr-[a-zA-Z0-9._-]+$/.test(originalRunId)) throw new Error('invalid finalCapDelta originalRunId');
  const originalCycleId = required('originalCycleId');
  const repository = normalizePackReviewCanonicalRepository(required('repository'));
  const prNumber = requiredJsonPositiveInteger(v.prNumber, 'finalCapDelta prNumber', path);
  const selectedBaseRef = required('selectedBaseRef');
  if (!/^origin\/[a-zA-Z0-9][a-zA-Z0-9._/-]*$/.test(selectedBaseRef)
      || selectedBaseRef.includes('..') || selectedBaseRef.endsWith('.lock')) {
    throw new Error('invalid finalCapDelta selectedBaseRef');
  }
  const fromSha = sha('fromSha'), toSha = sha('toSha');
  if (fromSha === toSha) throw new Error('finalCapDelta from/to must differ');
  const reviewer = required('reviewer');
  if (!['gpt', 'codex', 'claude'].includes(reviewer)) throw new Error('invalid finalCapDelta reviewer');
  if (!Array.isArray(v.sourceSlotIds)
      || !v.sourceSlotIds.every((slot) => typeof slot === 'string' && slot.trim().length > 0)
      || new Set(v.sourceSlotIds).size !== v.sourceSlotIds.length
      || (reviewer === 'gpt' && v.sourceSlotIds.length === 0)
      || (reviewer !== 'gpt' && v.sourceSlotIds.length !== 0)) {
    throw new Error('invalid finalCapDelta sourceSlotIds');
  }
  const sourceSlotIds = [...v.sourceSlotIds] as string[];
  const issueDigest = required('issueDigest');
  const contextDigest = required('contextDigest').toLowerCase();
  if (!/^[0-9a-f]{64}$/.test(contextDigest)) throw new Error('invalid finalCapDelta contextDigest');
  if (!Array.isArray(v.priorFindings)
      || !v.priorFindings.every((f) => f && typeof f === 'object' && !Array.isArray(f))) {
    throw new Error('invalid finalCapDelta priorFindings');
  }
  // Context is the exact ordinary review input, not a caller-supplied label.
  const expectedContext = createHash('sha256').update(stableJson({
    originalRunId, cycleId: originalCycleId, repository, prNumber,
    selectedBaseRef, fromSha, toSha, reviewer, sourceSlotIds,
    issueDigest, unresolved: v.priorFindings,
  })).digest('hex');
  if (expectedContext !== contextDigest) {
    throw new Error('finalCapDelta contextDigest is not the frozen input digest');
  }
  return { originalRunId, originalCycleId, repository, prNumber, selectedBaseRef,
    fromSha, toSha, reviewer: reviewer as PackReviewer, sourceSlotIds, issueDigest, contextDigest,
    priorFindings: structuredClone(v.priorFindings) };
}

/** Shared by the two selected-project CLIs and their existing prompt builders.
 * No arbitrary CLI flag can opt into delta mode: the persisted run, original
 * capped terminal, selected repository/base, frozen reviewer and exact T must match.
 */
export function authenticatedPackReviewFinalCapDelta(input: {
  env?: NodeJS.ProcessEnv;
  repository: string;
  selectedBaseRef: string;
  headSha?: string;
  reviewer?: PackReviewer;
}): PackReviewFinalCapDelta | null {
  const env = input.env ?? process.env;
  const runId = (env.PACK_REVIEW_RUN_ID ?? '').trim();
  const projectId = (env.PACK_REVIEW_PROJECT_ID ?? '').trim();
  const configuredRoot = (env.PACK_REVIEW_RUN_STORE_ROOT ?? '').trim();
  const headSha = (input.headSha ?? env.PACK_REVIEW_TARGET_HEAD_SHA ?? '').trim().toLowerCase();
  if (!runId || !projectId || !configuredRoot || !/^[0-9a-f]{40}$/.test(headSha)
      || env.PACK_REVIEW_TARGET_HEAD_SHA?.toLowerCase() !== headSha) return null;
  try {
    const storeRoot = resolvePackReviewRunStoreRoot({ projectId, storeRoot: configuredRoot });
    const run = getPackReviewRun(runId, { projectId, storeRoot });
    if (!run?.finalCapDelta || run.projectId !== projectId || run.id !== runId
        || run.targetSha !== headSha || run.canonicalRepository !== input.repository.toLowerCase()
        || run.automaticBudgetDisposition !== 'non_consuming_explicit') return null;
    const delta = run.finalCapDelta;
    if (delta.repository !== input.repository.toLowerCase()
        || delta.selectedBaseRef !== input.selectedBaseRef || delta.toSha !== headSha
        || (input.reviewer && delta.reviewer !== input.reviewer)
        || run.resolvedReviewer !== delta.reviewer
        || run.reviewCycleId !== delta.originalCycleId
        || run.boundIssueSnapshotDigest !== delta.issueDigest) return null;
    const original = getPackReviewRun(delta.originalRunId, { projectId, storeRoot });
    // Original immutable run identity remains the fundamental credential.
    if (!original || !hasPersistedPackReviewVerdict(original)
        || original.reviewVerdict !== 'findings'
        || original.prNumber !== run.prNumber
        || original.targetSha === delta.toSha
        || original.reviewCycleId !== delta.originalCycleId
        || original.canonicalRepository !== delta.repository
        || original.resolvedReviewer !== delta.reviewer
        || !isDeepStrictEqual(original.reviewRound?.sourceSlots.map((slot) => slot.slotId) ?? [], delta.sourceSlotIds)) return null;
    return delta;
  } catch { return null; }
}

function normalizeNewAutomaticBudgetDisposition(
  value: unknown,
  input: CreatePackReviewRunInput,
): PackReviewAutomaticBudgetDisposition {
  const disposition = normalizeAutomaticBudgetDisposition(value);
  const delta = input.finalCapDelta;
  const runnerDelta = Boolean(input.allowRunnerFinalCapDeltaStart === true && delta
    && input.surface === 'pack-review-runner' && input.startReason === 'final-cap-delta'
    && input.logicalRoundOrdinal === undefined && input.logicalRoundCap === undefined
    && input.reviewCycleId === delta.originalCycleId
    && input.resolvedReviewer === delta.reviewer);
  if (disposition === 'non_consuming_explicit' && !runnerDelta && !(
    input.allowExplicitSupplementalStart === true
    && input.surface === 'pack-gpt-review'
    && input.startReason === 'manual-browser-gpt'
    && input.resolvedReviewerSource === 'invocation-bound'
    && input.resolvedReviewer !== undefined
    && input.logicalRoundOrdinal === undefined
    && input.logicalRoundCap === undefined
    && Boolean(input.reviewCycleId)
  )) {
    throw new Error('non_consuming_explicit is only producible by an explicit post-cap supplemental review; cannot be produced by an ordinary start');
  }
  return disposition;
}

function validateCompleteGptPayload(payload: unknown, terminalClass: string, path: string): void {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new Error(`corrupt pack review run record at ${path}: ${terminalClass} requires a valid payload`);
  }
  const raw = payload as Record<string, unknown>;
  if (raw.verdict !== 'clean' && raw.verdict !== 'findings') {
    throw new Error(`corrupt pack review run record at ${path}: invalid complete-source payload verdict`);
  }
  const findingCount = requiredJsonNonNegativeInteger(raw.findingCount, 'payload findingCount', path);
  if (!Array.isArray(raw.findings)) {
    throw new Error(`corrupt pack review run record at ${path}: invalid complete-source payload findings`);
  }
  if (raw.findings.length !== findingCount) {
    throw new Error(`corrupt pack review run record at ${path}: payload findingCount does not match findings length`);
  }
  if (raw.findings.some((finding) => !finding || typeof finding !== 'object' || Array.isArray(finding))) {
    throw new Error(`corrupt pack review run record at ${path}: invalid complete-source finding`);
  }
  if (terminalClass === 'complete_clean'
    && (raw.verdict !== 'clean' || findingCount !== 0)) {
    throw new Error(`corrupt pack review run record at ${path}: complete_clean payload is class-inconsistent`);
  }
  if (terminalClass === 'complete_findings'
    && (raw.verdict !== 'findings' || findingCount === 0)) {
    throw new Error(`corrupt pack review run record at ${path}: complete_findings payload is class-inconsistent`);
  }
}

function isRetryableZeroSendCollisionTuple(state: string, cause: string, sendCount: number): boolean {
  return sendCount === 0 && (
    (state === 'profile_busy' && cause === 'profile_busy')
    || (state === 'ui_contract_mismatch' && cause === 'composer_unavailable')
    || (state === 'driver_error' && cause === 'state_light_new_chat_send_slot_timeout')
  );
}

function validateGptHarvestEvidence(
  result: Record<string, unknown>,
  terminalClass: string,
  state: string,
  sendCount: number,
  path: string,
): void {
  if (sendCount < 1) {
    throw new Error(`corrupt pack review run record at ${path}: ${terminalClass} requires a sent terminalResult`);
  }
  if (result.review_harvest_class !== terminalClass) {
    throw new Error(`corrupt pack review run record at ${path}: harvest class is terminalResult-inconsistent`);
  }
  if (terminalClass === 'no_reply') {
    if (state !== 'ok' && state !== 'no_reply') {
      throw new Error(`corrupt pack review run record at ${path}: no_reply requires an ok/no_reply sent terminalResult`);
    }
  } else if (state !== 'ok') {
    throw new Error(`corrupt pack review run record at ${path}: ${terminalClass} requires an ok sent terminalResult`);
  }
  if (!result.review_evidence || typeof result.review_evidence !== 'object' || Array.isArray(result.review_evidence)) {
    throw new Error(`corrupt pack review run record at ${path}: ${terminalClass} requires durable review_evidence`);
  }
  const evidence = result.review_evidence as Record<string, unknown>;
  for (const field of ['adapterPromptPath', 'terminalReplyPath', 'mappingErrorPath', 'adapterStdoutPath']) {
    requiredJsonString(evidence[field], `review_evidence ${field}`, path);
  }
}

function validateGptTerminalEvidence(slot: PackReviewSourceSlotRecord, path: string): void {
  if (slot.lifecycle !== 'terminal') {
    if (slot.terminalClass !== undefined || slot.terminalResult !== undefined || slot.payload !== undefined) {
      throw new Error(`corrupt pack review run record at ${path}: terminal evidence requires terminal lifecycle`);
    }
    return;
  }

  const terminalClass = typeof slot.terminalClass === 'string' ? slot.terminalClass.trim() : '';
  if (!terminalClass) {
    throw new Error(`corrupt pack review run record at ${path}: terminal source slot lacks terminal outcome`);
  }
  if (!slot.terminalResult || typeof slot.terminalResult !== 'object' || Array.isArray(slot.terminalResult)) {
    throw new Error(`corrupt pack review run record at ${path}: terminal source slot lacks valid terminalResult`);
  }
  const result = slot.terminalResult as Record<string, unknown>;
  const complete = COMPLETE_GPT_TERMINAL_CLASSES.has(terminalClass);

  if (result.schema === 'turn-result/v1') {
    const state = requiredJsonString(result.state, 'terminalResult state', path);
    if (!GPT_BROWSER_TURN_STATES.has(state)) {
      throw new Error(`corrupt pack review run record at ${path}: unsupported terminalResult state`);
    }
    requiredJsonString(result.scope, 'terminalResult scope', path);
    const cause = requiredJsonString(result.cause, 'terminalResult cause', path);
    const invocationId = requiredJsonString(result.invocation_id, 'terminalResult invocation_id', path);
    const sendCount = requiredJsonNonNegativeInteger(result.send_count, 'terminalResult send_count', path);
    if (slot.invocationId !== invocationId) {
      throw new Error(`corrupt pack review run record at ${path}: terminalResult invocation_id is not bound to slot`);
    }

    if (complete) {
      if (state !== 'ok' || sendCount < 1) {
        throw new Error(`corrupt pack review run record at ${path}: ${terminalClass} requires successful sent terminalResult`);
      }
      validateCompleteGptPayload(slot.payload, terminalClass, path);
      return;
    }
    if (slot.payload !== undefined) {
      throw new Error(`corrupt pack review run record at ${path}: non-complete terminal class cannot carry payload`);
    }
    if (HARVEST_GPT_TERMINAL_CLASSES.has(terminalClass)) {
      validateGptHarvestEvidence(result, terminalClass, state, sendCount, path);
      return;
    }
    if (terminalClass === 'reviewer_output_malformed') {
      if (state !== 'ok' || sendCount < 1) {
        throw new Error(`corrupt pack review run record at ${path}: reviewer_output_malformed requires a successful sent terminalResult`);
      }
      return;
    }
    if (terminalClass === 'possible_delivery') {
      if ((sendCount < 1 && result.send_attempted !== true) || state === 'ok') {
        throw new Error(`corrupt pack review run record at ${path}: possible_delivery requires a non-ok sent terminalResult (or a non-ok explicitly attempted zero-count terminalResult)`);
      }
      return;
    }
    if (terminalClass === 'explicit_refusal:zero_send_collision_exhausted') {
      if ((slot.attemptOrdinal ?? 0) < 2 || !isRetryableZeroSendCollisionTuple(state, cause, sendCount)) {
        throw new Error(`corrupt pack review run record at ${path}: exhausted collision class is terminalResult-inconsistent`);
      }
      return;
    }
    if (sendCount === 0 && state !== 'ok') {
      if (isRetryableZeroSendCollisionTuple(state, cause, sendCount)) {
        throw new Error(`corrupt pack review run record at ${path}: retryable zero-send collision requires exhausted-attempt refusal evidence`);
      }
      if (terminalClass !== `${state}:${cause}`) {
        throw new Error(`corrupt pack review run record at ${path}: zero-send terminal class is terminalResult-inconsistent`);
      }
      return;
    }
    throw new Error(`corrupt pack review run record at ${path}: unsupported terminal class for turn-result/v1`);
  }

  if (typeof result.kind === 'string' && result.kind.trim()) {
    if (slot.payload !== undefined) {
      throw new Error(`corrupt pack review run record at ${path}: non-complete terminal class cannot carry payload`);
    }
    const expectedKind = terminalClass === 'possible_delivery/missing_result'
      ? 'missing_terminal_result'
      : terminalClass === 'pre_launch_interrupted'
        ? 'stale_pre_launch_interruption'
        : '';
    if (!expectedKind || result.kind.trim() !== expectedKind || result.noResend !== true) {
      throw new Error(`corrupt pack review run record at ${path}: stale terminal evidence is class-inconsistent`);
    }
    return;
  }

  const hasExitCode = Object.prototype.hasOwnProperty.call(result, 'exitCode');
  const hasStderr = Object.prototype.hasOwnProperty.call(result, 'stderr');
  if (!hasExitCode && !hasStderr) {
    throw new Error(`corrupt pack review run record at ${path}: unsupported terminalResult evidence`);
  }
  if (hasExitCode && result.exitCode !== null && !Number.isInteger(result.exitCode)) {
    throw new Error(`corrupt pack review run record at ${path}: invalid terminalResult exitCode`);
  }
  if (hasStderr && typeof result.stderr !== 'string') {
    throw new Error(`corrupt pack review run record at ${path}: invalid terminalResult stderr`);
  }
  if (complete) {
    throw new Error(`corrupt pack review run record at ${path}: ${terminalClass} requires turn-result/v1 evidence`);
  }
  if (slot.payload !== undefined) {
    throw new Error(`corrupt pack review run record at ${path}: non-complete terminal class cannot carry payload`);
  }
  if (terminalClass !== 'reviewer_output_malformed'
    && terminalClass !== 'possible_delivery/missing_result') {
    throw new Error(`corrupt pack review run record at ${path}: process terminal evidence is class-inconsistent`);
  }
}

function normalizePackReviewGptRoundRecord(value: unknown, path = ''): PackReviewGptRoundRecord {
  const raw = asObject(value);
  if (raw.schema !== 'pack-review-gpt-round/v1') {
    throw new Error(`corrupt pack review run record${path ? ` at ${path}` : ''}: invalid reviewRound schema`);
  }
  if (raw.reviewer !== 'gpt') {
    throw new Error(`corrupt pack review run record${path ? ` at ${path}` : ''}: invalid reviewRound reviewer`);
  }
  if (raw.tier !== 'T1' && raw.tier !== 'T2' && raw.tier !== 'T3') {
    throw new Error(`corrupt pack review run record${path ? ` at ${path}` : ''}: invalid reviewRound tier`);
  }
  const tier = raw.tier;
  const accountingVersion = raw.accountingVersion === undefined
    ? PACK_REVIEW_DISTINCT_HEAD_CAP_MAP_VERSION
    : requiredJsonString(raw.accountingVersion, 'reviewRound accountingVersion', path);
  if (![PACK_REVIEW_CAP_MAP_VERSION, PACK_REVIEW_LOGICAL_CAP_MAP_VERSION, PACK_REVIEW_TIERED_SOURCE_ACCOUNTING_VERSION, PACK_REVIEW_TWO_SOURCE_ACCOUNTING_VERSION, PACK_REVIEW_DISTINCT_HEAD_CAP_MAP_VERSION, PACK_REVIEW_LEGACY_CAP_MAP_VERSION]
      .includes(accountingVersion)) {
    throw new Error(`corrupt pack review run record${path ? ` at ${path}` : ''}: invalid reviewRound accountingVersion`);
  }
  const roundOrdinal = requiredJsonPositiveInteger(raw.roundOrdinal, 'reviewRound roundOrdinal', path);
  const cardinality = requiredJsonPositiveInteger(raw.cardinality, 'reviewRound cardinality', path);
  const tierCap = (accountingVersion === PACK_REVIEW_LOGICAL_CAP_MAP_VERSION
    || accountingVersion === PACK_REVIEW_TIERED_SOURCE_ACCOUNTING_VERSION
    || accountingVersion === PACK_REVIEW_TWO_SOURCE_ACCOUNTING_VERSION)
    ? PACK_REVIEW_LOGICAL_CAPS[tier]
    : PACK_REVIEW_DISTINCT_HEAD_CAPS[tier];
  if (roundOrdinal > tierCap) {
    throw new Error(`corrupt pack review run record${path ? ` at ${path}` : ''}: reviewRound ordinal exceeds tier cap`);
  }
  const expectedCardinality = selectPackReviewGptSourceCardinality({
    reviewer: 'gpt',
    tier,
    accountingVersion,
    roundOrdinal,
  });
  if (cardinality !== expectedCardinality) {
    throw new Error(`corrupt pack review run record${path ? ` at ${path}` : ''}: reviewRound cardinality violates tier/round policy`);
  }
  const issueNumber = requiredJsonPositiveInteger(raw.issueNumber, 'reviewRound issueNumber', path);
  const boundIssueSnapshotDigest = requiredJsonString(
    raw.boundIssueSnapshotDigest,
    'reviewRound boundIssueSnapshotDigest',
    path,
  );
  if (!Array.isArray(raw.sourceSlots)) {
    throw new Error(`corrupt pack review run record${path ? ` at ${path}` : ''}: missing reviewRound sourceSlots`);
  }
  if (raw.sourceSlots.length !== cardinality) {
    throw new Error(
      `corrupt pack review run record${path ? ` at ${path}` : ''}: reviewRound sourceSlots cardinality mismatch`,
    );
  }

  const slotIds = new Set<string>();
  const ordinals = new Set<number>();
  const invocationIds = new Set<string>();
  const sourceSlots = raw.sourceSlots.map((value, index): PackReviewSourceSlotRecord => {
    const slotPath = `${path || '<record>'}.reviewRound.sourceSlots[${index}]`;
    const slot = asObject(value);
    const slotId = requiredJsonString(slot.slotId, 'slotId', slotPath);
    const ordinal = requiredJsonPositiveInteger(slot.ordinal, 'ordinal', slotPath);
    if (ordinal > cardinality) {
      throw new Error(`corrupt pack review run record at ${slotPath}: ordinal exceeds cardinality`);
    }
    const expectedSlotId = `source-${String(ordinal).padStart(2, '0')}`;
    if (slotId !== expectedSlotId) {
      throw new Error(
        `corrupt pack review run record at ${slotPath}: slotId '${slotId}' is not bound to ordinal ${ordinal}`,
      );
    }
    if (slotIds.has(slotId)) {
      throw new Error(`corrupt pack review run record at ${slotPath}: duplicate slotId '${slotId}'`);
    }
    if (ordinals.has(ordinal)) {
      throw new Error(`corrupt pack review run record at ${slotPath}: duplicate ordinal ${ordinal}`);
    }
    slotIds.add(slotId);
    ordinals.add(ordinal);

    const lifecycle = requiredJsonString(slot.lifecycle, 'lifecycle', slotPath) as PackReviewSourceSlotLifecycle;
    if (lifecycle !== 'planned' && lifecycle !== 'invocation_started' && lifecycle !== 'terminal') {
      throw new Error(`corrupt pack review run record at ${slotPath}: invalid lifecycle '${lifecycle}'`);
    }

    let invocationId: string | undefined;
    if (slot.invocationId !== undefined) {
      invocationId = requiredJsonString(slot.invocationId, 'invocationId', slotPath);
      if (invocationIds.has(invocationId)) {
        throw new Error(`corrupt pack review run record at ${slotPath}: duplicate invocationId '${invocationId}'`);
      }
      invocationIds.add(invocationId);
    }

    let attemptOrdinal: number | undefined;
    if (slot.attemptOrdinal !== undefined) {
      attemptOrdinal = requiredJsonPositiveInteger(slot.attemptOrdinal, 'attemptOrdinal', slotPath);
    }

    let admissionStartedAtUtc: string | undefined;
    if (slot.admissionStartedAtUtc !== undefined) {
      admissionStartedAtUtc = requiredJsonString(slot.admissionStartedAtUtc, 'admissionStartedAtUtc', slotPath);
    }

    let launchProfileKey: string | undefined;
    if (slot.launchProfileKey !== undefined) {
      launchProfileKey = requiredJsonString(slot.launchProfileKey, 'launchProfileKey', slotPath);
    }

    let launchCdpUrl: string | undefined;
    if (slot.launchCdpUrl !== undefined) {
      launchCdpUrl = requiredJsonString(slot.launchCdpUrl, 'launchCdpUrl', slotPath);
    }

    let terminalClass: string | undefined;
    if (slot.terminalClass !== undefined) {
      terminalClass = requiredJsonString(slot.terminalClass, 'terminalClass', slotPath);
    }

    const normalizedSlot: PackReviewSourceSlotRecord = {
      ...(slot as unknown as PackReviewSourceSlotRecord),
      slotId,
      ordinal,
      lifecycle,
      ...(invocationId === undefined ? {} : { invocationId }),
      ...(attemptOrdinal === undefined ? {} : { attemptOrdinal }),
      ...(admissionStartedAtUtc === undefined ? {} : { admissionStartedAtUtc }),
      ...(launchProfileKey === undefined ? {} : { launchProfileKey }),
      ...(launchCdpUrl === undefined ? {} : { launchCdpUrl }),
      ...(terminalClass === undefined ? {} : { terminalClass }),
    };
    validateGptTerminalEvidence(normalizedSlot, slotPath);
    return normalizedSlot;
  });

  for (let ordinal = 1; ordinal <= cardinality; ordinal += 1) {
    if (!ordinals.has(ordinal)) {
      throw new Error(
        `corrupt pack review run record${path ? ` at ${path}` : ''}: missing source slot ordinal ${ordinal}`,
      );
    }
  }

  let settledSourceCount: number | undefined;
  if (raw.settledSourceCount !== undefined) {
    settledSourceCount = requiredJsonPositiveInteger(
      raw.settledSourceCount,
      'reviewRound settledSourceCount',
      path,
    );
    const fullCensus = settledSourceCount === cardinality;
    const allowedDegraded = cardinality === 3 && settledSourceCount === 2
      && (accountingVersion === PACK_REVIEW_LOGICAL_CAP_MAP_VERSION
        || (accountingVersion === PACK_REVIEW_TIERED_SOURCE_ACCOUNTING_VERSION && tier === 'T3')
        || (accountingVersion !== PACK_REVIEW_TIERED_SOURCE_ACCOUNTING_VERSION
          && accountingVersion !== PACK_REVIEW_LOGICAL_CAP_MAP_VERSION
          && accountingVersion !== PACK_REVIEW_TWO_SOURCE_ACCOUNTING_VERSION));
    if (!fullCensus && !allowedDegraded) {
      throw new Error(
        `corrupt pack review run record${path ? ` at ${path}` : ''}: invalid reviewRound settledSourceCount`,
      );
    }
    const usableSourceCount = sourceSlots.filter((slot) => (
      slot.lifecycle === 'terminal' && COMPLETE_GPT_TERMINAL_CLASSES.has(slot.terminalClass ?? '')
    )).length;
    if (usableSourceCount !== settledSourceCount) {
      throw new Error(
        `corrupt pack review run record${path ? ` at ${path}` : ''}: settledSourceCount does not match usable source census`,
      );
    }
  }

  return {
    ...(raw as unknown as PackReviewGptRoundRecord),
    schema: 'pack-review-gpt-round/v1',
    reviewer: 'gpt',
    tier,
    roundOrdinal,
    cardinality,
    issueNumber,
    boundIssueSnapshotDigest,
    sourceSlots,
    ...(settledSourceCount === undefined ? {} : { settledSourceCount }),
  };
}

function assertFrozenGptRoundIdentity(
  existing: PackReviewGptRoundRecord,
  incoming: PackReviewGptRoundRecord,
  path: string,
): void {
  const immutableFields: Array<keyof Pick<
    PackReviewGptRoundRecord,
    'schema' | 'reviewer' | 'tier' | 'accountingVersion' | 'roundOrdinal' | 'cardinality' | 'issueNumber' | 'boundIssueSnapshotDigest'
  >> = [
    'schema',
    'reviewer',
    'tier',
    'accountingVersion',
    'roundOrdinal',
    'cardinality',
    'issueNumber',
    'boundIssueSnapshotDigest',
  ];
  for (const field of immutableFields) {
    if (existing[field] !== incoming[field]) {
      throw new Error(`corrupt pack review run record at ${path}: frozen reviewRound ${field} cannot change`);
    }
  }
  if (existing.sourceSlots.length !== incoming.sourceSlots.length) {
    throw new Error(`corrupt pack review run record at ${path}: frozen reviewRound source census cannot change`);
  }
  for (const existingSlot of existing.sourceSlots) {
    const incomingSlot = incoming.sourceSlots.find((slot) => slot.ordinal === existingSlot.ordinal);
    if (!incomingSlot || incomingSlot.slotId !== existingSlot.slotId) {
      throw new Error(
        `corrupt pack review run record at ${path}: frozen reviewRound source slot ${existingSlot.slotId} cannot change`,
      );
    }
  }
}

function isCredentialedGptSourceRecovery(
  existing: PackReviewSourceSlotRecord,
  incoming: PackReviewSourceSlotRecord,
): boolean {
  if (existing.lifecycle !== 'terminal' || incoming.lifecycle !== 'terminal') return false;
  if (COMPLETE_GPT_TERMINAL_CLASSES.has(existing.terminalClass ?? '')
    || !COMPLETE_GPT_TERMINAL_CLASSES.has(incoming.terminalClass ?? '')) return false;
  const result = incoming.terminalResult;
  if (!result || typeof result !== 'object' || Array.isArray(result)) return false;
  const raw = result as Record<string, unknown>;
  return raw.schema === 'turn-result/v1'
    && raw.source_comment_authority === 'credentialed_github'
    && raw.source_comment_receipt !== undefined
    && raw.source_comment_receipt !== null
    && typeof raw.source_comment_receipt === 'object'
    && !Array.isArray(raw.source_comment_receipt);
}

function mergeFrozenGptSlot(
  existing: PackReviewSourceSlotRecord,
  incoming: PackReviewSourceSlotRecord,
  path: string,
): PackReviewSourceSlotRecord {
  const existingAttempt = existing.attemptOrdinal;
  const incomingAttempt = incoming.attemptOrdinal;
  const existingComplete = existing.lifecycle === 'terminal'
    && COMPLETE_GPT_TERMINAL_CLASSES.has(existing.terminalClass ?? '');
  // A published complete source slot is first-writer immutable. A duplicate,
  // delayed or conflicting result from another attempt cannot poison that run.
  if (existingComplete) return existing;
  // The stale-run terminalizer can mark a never-invoked planned slot
  // pre_launch_interrupted. Its exact no-send marker permits the first
  // invocation to supersede that terminal in one locked store write.
  // Do not extend this exception to contradictory or ambiguous evidence.
  const preLaunchTerminal = existing.terminalResult;
  const firstPreLaunchAttempt = existing.lifecycle === 'terminal'
    && existing.terminalClass === 'pre_launch_interrupted'
    && preLaunchTerminal !== null && typeof preLaunchTerminal === 'object'
    && !Array.isArray(preLaunchTerminal)
    && (preLaunchTerminal as Record<string, unknown>).kind === 'stale_pre_launch_interruption'
    && (preLaunchTerminal as Record<string, unknown>).noResend === true
    && Object.keys(preLaunchTerminal).length === 2
    && existing.invocationId === undefined
    && existingAttempt === undefined
    && incoming.lifecycle === 'invocation_started'
    && incomingAttempt === 1
    && incoming.terminalClass === undefined
    && incoming.terminalResult === undefined
    && incoming.payload === undefined;
  const legalAttemptIdentityRotation = !existingComplete
    && incomingAttempt !== undefined
    && incomingAttempt > (existingAttempt ?? 0)
    && (existing.invocationId !== undefined || firstPreLaunchAttempt)
    && incoming.invocationId !== undefined
    && existing.invocationId !== incoming.invocationId;
  let invocationId = legalAttemptIdentityRotation
    ? incoming.invocationId
    : existing.invocationId ?? incoming.invocationId;
  if (existing.invocationId !== undefined
    && incoming.invocationId !== undefined
    && existing.invocationId !== incoming.invocationId
    && !legalAttemptIdentityRotation) {
    throw new Error(`corrupt pack review run record at ${path}: invocationId cannot change without a newer unresolved-source attempt`);
  }

  const attemptOrdinal = existingAttempt === undefined
    ? incomingAttempt
    : incomingAttempt === undefined
      ? existingAttempt
      : Math.max(existingAttempt, incomingAttempt);

  let admissionStartedAtUtc = existing.admissionStartedAtUtc ?? incoming.admissionStartedAtUtc;
  if (existing.admissionStartedAtUtc !== undefined
    && incoming.admissionStartedAtUtc !== undefined
    && existing.admissionStartedAtUtc !== incoming.admissionStartedAtUtc) {
    if ((incomingAttempt ?? 0) > (existingAttempt ?? 0)) {
      admissionStartedAtUtc = incoming.admissionStartedAtUtc;
    } else if ((incomingAttempt ?? 0) < (existingAttempt ?? 0)) {
      admissionStartedAtUtc = existing.admissionStartedAtUtc;
    } else {
      throw new Error(`corrupt pack review run record at ${path}: admissionStartedAtUtc changed without a new attempt`);
    }
  }

  const mergeAttemptBoundString = (
    name: 'launchProfileKey' | 'launchCdpUrl',
    existingValue: string | undefined,
    incomingValue: string | undefined,
  ): string | undefined => {
    if (existingValue !== undefined
        && incomingValue !== undefined
        && existingValue !== incomingValue) {
      if ((incomingAttempt ?? 0) > (existingAttempt ?? 0)) return incomingValue;
      if ((incomingAttempt ?? 0) < (existingAttempt ?? 0)) return existingValue;
      throw new Error(`corrupt pack review run record at ${path}: ${name} changed without a new attempt`);
    }
    return incomingValue ?? existingValue;
  };
  const launchProfileKey = mergeAttemptBoundString(
    'launchProfileKey',
    existing.launchProfileKey,
    incoming.launchProfileKey,
  );
  const launchCdpUrl = mergeAttemptBoundString(
    'launchCdpUrl',
    existing.launchCdpUrl,
    incoming.launchCdpUrl,
  );

  const mergeEvidence = (name: 'terminalClass' | 'terminalResult' | 'payload'): unknown => {
    if (legalAttemptIdentityRotation) return incoming[name];
    const existingValue = existing[name];
    const incomingValue = incoming[name];
    if (existingValue !== undefined
      && incomingValue !== undefined
      && !isDeepStrictEqual(existingValue, incomingValue)) {
      throw new Error(`corrupt pack review run record at ${path}: ${name} cannot change`);
    }
    return existingValue ?? incomingValue;
  };

  const credentialedRecovery = isCredentialedGptSourceRecovery(existing, incoming);
  const terminalClass = credentialedRecovery
    ? incoming.terminalClass
    : mergeEvidence('terminalClass') as string | undefined;
  const terminalResult = credentialedRecovery
    ? incoming.terminalResult
    : mergeEvidence('terminalResult');
  const payload = credentialedRecovery
    ? incoming.payload
    : mergeEvidence('payload');
  const lifecycle = legalAttemptIdentityRotation
    ? incoming.lifecycle
    : PACK_REVIEW_SOURCE_SLOT_LIFECYCLE_RANK[existing.lifecycle]
      >= PACK_REVIEW_SOURCE_SLOT_LIFECYCLE_RANK[incoming.lifecycle]
      ? existing.lifecycle
      : incoming.lifecycle;

  invocationId = invocationId?.trim() || undefined;
  return {
    ...existing,
    ...incoming,
    slotId: existing.slotId,
    ordinal: existing.ordinal,
    lifecycle,
    ...(invocationId === undefined ? { invocationId: undefined } : { invocationId }),
    ...(attemptOrdinal === undefined ? { attemptOrdinal: undefined } : { attemptOrdinal }),
    ...(admissionStartedAtUtc === undefined
      ? { admissionStartedAtUtc: undefined }
      : { admissionStartedAtUtc }),
    ...(launchProfileKey === undefined ? { launchProfileKey: undefined } : { launchProfileKey }),
    ...(launchCdpUrl === undefined ? { launchCdpUrl: undefined } : { launchCdpUrl }),
    ...(terminalClass === undefined ? { terminalClass: undefined } : { terminalClass }),
    ...(terminalResult === undefined ? { terminalResult: undefined } : { terminalResult }),
    ...(payload === undefined ? { payload: undefined } : { payload }),
  };
}

function mergeFrozenGptRound(
  existing: PackReviewGptRoundRecord,
  incoming: PackReviewGptRoundRecord,
  path: string,
  aggregateCommitted: boolean,
): PackReviewGptRoundRecord {
  assertFrozenGptRoundIdentity(existing, incoming, path);
  // The actual aggregate terminal, not an earlier 2/3 checkpoint,
  // seals the source slots and quorum. Never change a committed round.
  if (aggregateCommitted) return existing;
  const sourceSlots = existing.sourceSlots.map((existingSlot) => {
    const incomingSlot = incoming.sourceSlots.find((slot) => slot.ordinal === existingSlot.ordinal)!;
    return mergeFrozenGptSlot(
      existingSlot,
      incomingSlot,
      `${path}.reviewRound.sourceSlots[${existingSlot.ordinal - 1}]`,
    );
  });
  const censusStaged = existing.settledSourceCount !== undefined
    || incoming.settledSourceCount !== undefined;
  const settledSourceCount = censusStaged
    ? sourceSlots.filter((slot) => slot.lifecycle === 'terminal'
      && COMPLETE_GPT_TERMINAL_CLASSES.has(slot.terminalClass ?? '')).length
    : undefined;
  return {
    ...existing,
    ...(settledSourceCount === undefined ? {} : { settledSourceCount }),
    sourceSlots,
  };
}

function assertCompleteGptRound(round: PackReviewGptRoundRecord, path: string): void {
  const settledSourceCount = round.settledSourceCount;
  let usableSourceCount = 0;
  for (const slot of round.sourceSlots) {
    if (slot.lifecycle !== 'terminal') {
      if (settledSourceCount !== undefined) continue;
      throw new Error(
        `corrupt pack review run record at ${path}: mandatory source slot ${slot.slotId} is not terminal`,
      );
    }
    validateGptTerminalEvidence(
      slot,
      `${path}.reviewRound.sourceSlots[${slot.ordinal - 1}]`,
    );
    if (COMPLETE_GPT_TERMINAL_CLASSES.has(slot.terminalClass ?? '')) usableSourceCount += 1;
  }
  if (settledSourceCount !== undefined && usableSourceCount !== settledSourceCount) {
    throw new Error(
      `corrupt pack review run record at ${path}: settledSourceCount does not match usable source census`,
    );
  }
}

export interface PackReviewGptAggregate {
  reviewVerdict: 'clean' | 'findings';
  findingCount: number;
  findings: unknown[];
}

function deriveCompleteGptRoundAggregate(
  round: PackReviewGptRoundRecord,
  path: string,
  arbiter?: PackReviewGptArbiterRecord,
): PackReviewGptAggregate {
  assertCompleteGptRound(round, path);
  const union: unknown[] = [];
  for (const slot of round.sourceSlots) {
    if (!COMPLETE_GPT_TERMINAL_CLASSES.has(slot.terminalClass ?? '')) continue;
    const payload = slot.payload as { findings: Array<Record<string, unknown>> };
    union.push(...payload.findings.map((finding) => ({
      ...finding,
      sourceSlotId: slot.slotId,
    })));
  }
  const findings = projectArbiterUnion(union as ArbiterUnionFinding[], arbiter);
  return {
    reviewVerdict: findings.length > 0 ? 'findings' : 'clean',
    findingCount: findings.length,
    findings,
  };
}

function hasNonHarvestIncompleteGptSource(round: PackReviewGptRoundRecord): boolean {
  if (round.settledSourceCount !== undefined) return false;
  return round.sourceSlots.some((slot) => {
    const terminalClass = slot.terminalClass ?? '';
    return slot.lifecycle === 'terminal'
      && !COMPLETE_GPT_TERMINAL_CLASSES.has(terminalClass)
      && !HARVEST_GPT_TERMINAL_CLASSES.has(terminalClass);
  });
}

function assertGptRoundAggregate(
  round: PackReviewGptRoundRecord,
  aggregate: {
    reviewVerdict: unknown;
    findingCount: unknown;
    findings: unknown;
  },
  path: string,
  arbiter?: PackReviewGptArbiterRecord,
): void {
  const expected = deriveCompleteGptRoundAggregate(round, path, arbiter);
  if (aggregate.reviewVerdict !== expected.reviewVerdict) {
    throw new Error(
      `corrupt pack review run record at ${path}: reviewVerdict does not match terminal source census`,
    );
  }
  const findingCount = requiredJsonNonNegativeInteger(
    aggregate.findingCount,
    'findingCount',
    path,
  );
  if (findingCount !== expected.findingCount) {
    throw new Error(
      `corrupt pack review run record at ${path}: findingCount does not match terminal source census`,
    );
  }
  if (!Array.isArray(aggregate.findings)) {
    throw new Error(`corrupt pack review run record at ${path}: invalid findings`);
  }
  if (!isDeepStrictEqual(aggregate.findings, expected.findings)) {
    throw new Error(
      `corrupt pack review run record at ${path}: findings do not match terminal source census`,
    );
  }
}

function hasRecordedGptRoundLifecycleOrEvidence(record: PackReviewRunRecord): boolean {
  return record.reviewRound?.sourceSlots.some((slot) => slot.lifecycle !== 'planned'
    || slot.invocationId !== undefined
    || slot.attemptOrdinal !== undefined
    || slot.admissionStartedAtUtc !== undefined
    || slot.terminalClass !== undefined
    || slot.terminalResult !== undefined
    || slot.payload !== undefined) ?? false;
}

export function normalizePackReviewCanonicalRepository(value: string): string {
  const slug = String(value ?? '').trim();
  if (!/^[^/\s]+\/[^/\s]+$/.test(slug)) {
    throw new Error(`invalid pack review canonical repository '${value}'`);
  }
  return slug;
}

function normalizePackReviewNativeAttempt(value: unknown, path = ''): PackReviewNativeAttemptBinding | undefined {
  if (value === undefined || value === null) return undefined;
  const raw = asObject(value);
  if (raw.schema !== 'pack-review-native-attempt/v1') {
    throw new Error(`corrupt pack review run record${path ? ` at ${path}` : ''}: invalid nativeAttempt schema`);
  }
  if (raw.reviewer !== 'codex' && raw.reviewer !== 'claude') {
    throw new Error(`corrupt pack review run record${path ? ` at ${path}` : ''}: invalid nativeAttempt reviewer`);
  }
  const invocationOrdinal = requiredJsonPositiveInteger(raw.invocationOrdinal, 'nativeAttempt invocationOrdinal', path);
  const startedAtUtc = requiredJsonString(raw.startedAtUtc, 'nativeAttempt startedAtUtc', path);
  const effectiveBudgetMs = requiredJsonPositiveInteger(raw.effectiveBudgetMs, 'nativeAttempt effectiveBudgetMs', path);
  const optionalPid = (name: string): number | undefined => raw[name] === undefined
    ? undefined
    : requiredJsonPositiveInteger(raw[name], `nativeAttempt ${name}`, path);
  const wrapperPid = optionalPid('wrapperPid');
  const childStartedAtUtc = raw.childStartedAtUtc === undefined
    ? undefined
    : requiredJsonString(raw.childStartedAtUtc, 'nativeAttempt childStartedAtUtc', path);
  return {
    schema: 'pack-review-native-attempt/v1',
    reviewer: raw.reviewer,
    invocationOrdinal,
    startedAtUtc,
    effectiveBudgetMs,
    ...(wrapperPid === undefined ? {} : { wrapperPid }),
    ...(optionalPid('processGroupId') === undefined ? {} : { processGroupId: optionalPid('processGroupId') }),
    ...(optionalPid('childPid') === undefined ? {} : { childPid: optionalPid('childPid') }),
    ...(optionalPid('childProcessGroupId') === undefined ? {} : { childProcessGroupId: optionalPid('childProcessGroupId') }),
    ...(childStartedAtUtc === undefined ? {} : { childStartedAtUtc }),
  };
}

function packReviewRunKey(
  prNumber: number,
  headSha: string,
  canonicalRepository?: string,
): string {
  void canonicalRepository;
  return `pr-${prNumber}-${headSha}`;
}

function canonicalRepositoryFromRunKey(
  key: string,
  prNumber: number,
  headSha: string,
): string | undefined {
  const match = key.match(new RegExp(`^pr-([^/\\s]+/[^/\\s]+)-${prNumber}-${headSha}$`));
  return match?.[1] ? normalizePackReviewCanonicalRepository(match[1]) : undefined;
}

function samePackReviewRunIdentity(left: PackReviewRunRecord, right: PackReviewRunRecord): boolean {
  if (left.projectId !== right.projectId
    || left.prNumber !== right.prNumber
    || left.targetSha !== right.targetSha) {
    return false;
  }
  const leftRepository = left.canonicalRepository
    ?? canonicalRepositoryFromRunKey(left.key, left.prNumber, left.targetSha);
  const rightRepository = right.canonicalRepository
    ?? canonicalRepositoryFromRunKey(right.key, right.prNumber, right.targetSha);
  if (leftRepository && rightRepository) {
    return leftRepository === rightRepository;
  }
  if (left.sourceRepoRoot && right.sourceRepoRoot) {
    return resolve(left.sourceRepoRoot) === resolve(right.sourceRepoRoot);
  }
  return false;
}

function matchesPackReviewRunInput(
  record: PackReviewRunRecord,
  projectId: string,
  prNumber: number,
  headSha: string,
  canonicalRepository?: string,
  sourceRepoRoot?: string,
  reviewCycleId?: string,
  logicalRoundOrdinal?: number,
): boolean {
  if (record.projectId !== projectId || record.prNumber !== prNumber || record.targetSha !== headSha) {
    return false;
  }
  if (reviewCycleId !== undefined && record.reviewCycleId !== reviewCycleId) return false;
  if (logicalRoundOrdinal !== undefined && record.logicalRoundOrdinal !== logicalRoundOrdinal) return false;
  const recordRepository = record.canonicalRepository
    ?? canonicalRepositoryFromRunKey(record.key, record.prNumber, record.targetSha);
  if (canonicalRepository && recordRepository) return canonicalRepository === recordRepository;
  return Boolean(
    sourceRepoRoot
    && record.sourceRepoRoot
    && resolve(sourceRepoRoot) === resolve(record.sourceRepoRoot),
  );
}

export function normalizePackReviewHeadSha(value: string): string {
  const sha = String(value ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    throw new Error(`pack review run store requires a full 40-hex head SHA; got '${value}'`);
  }
  return sha;
}

export function normalizePackReviewProjectId(value = DEFAULT_PROJECT_ID): string {
  const project = String(value ?? '').trim() || DEFAULT_PROJECT_ID;
  const slug = project.toLowerCase().replace(/[^a-z0-9._-]+/g, '-');
  if (!slug) throw new Error(`invalid pack review project id '${value}'`);
  return slug;
}

export function resolvePackReviewRunStoreRoot(options: PackReviewStoreOptions = {}): string {
  if (options.storeRoot) return resolve(options.storeRoot);
  const explicit = process.env.PACK_REVIEW_RUN_STORE_ROOT?.trim();
  if (explicit) return resolve(explicit);
  const stateRoot = process.env.ORCHESTRATOR_PACK_STATE_ROOT?.trim() || join(homedir(), '.orchestrator-pack');
  return join(stateRoot, 'review-runs', normalizePackReviewProjectId(options.projectId));
}

export function packReviewRunStaleMinutes(): number {
  const parsed = Number(process.env.PACK_REVIEW_RUN_STALE_MINUTES ?? DEFAULT_STALE_MINUTES);
  if (!Number.isFinite(parsed)) return DEFAULT_STALE_MINUTES;
  return Math.max(SAFE_STALE_FLOOR_MINUTES, Math.floor(parsed));
}

function recordsDir(storeRoot: string): string {
  return join(storeRoot, 'runs');
}

export function packReviewWorktreesDir(storeRoot: string): string {
  return join(storeRoot, 'worktrees');
}

export function packReviewLogsDir(storeRoot: string): string {
  return join(storeRoot, 'logs');
}

function lockDir(storeRoot: string): string {
  return join(storeRoot, '.store-lock');
}

export function initializePackReviewRunStore(storeRoot: string): void {
  for (const path of [storeRoot, recordsDir(storeRoot), packReviewWorktreesDir(storeRoot), packReviewLogsDir(storeRoot)]) {
    mkdirSync(path, { recursive: true });
  }
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String((error as NodeJS.ErrnoException).code) : '';
    return code === 'EPERM';
  }
}

function lockIsAbandoned(path: string): boolean {
  if (!existsSync(path)) return false;
  const ownerPath = join(path, 'owner.json');
  try {
    const owner = asObject(JSON.parse(readFileSync(ownerPath, 'utf8')));
    const pid = Number(owner.pid);
    if (Number.isInteger(pid) && pid > 0) return !processAlive(pid);
  } catch {
    // A creator can exist briefly before owner.json is visible. Age-gate cleanup.
  }
  try {
    return Date.now() - statSync(path).mtimeMs >= LOCK_UNREADABLE_STALE_MS;
  } catch {
    return false;
  }
}

function acquireStoreLock(storeRoot: string): LockHandle {
  initializePackReviewRunStore(storeRoot);
  const path = lockDir(storeRoot);
  for (let attempt = 0; attempt < LOCK_WAIT_ATTEMPTS; attempt += 1) {
    try {
      mkdirSync(path);
      writeFileSync(
        join(path, 'owner.json'),
        `${JSON.stringify({ pid: process.pid, processGuid: randomUUID(), acquiredAtUtc: new Date().toISOString() })}\n`,
        'utf8',
      );
      return { lockDir: path };
    } catch {
      if (lockIsAbandoned(path)) {
        rmSync(path, { recursive: true, force: true });
        continue;
      }
      sleepSync(LOCK_WAIT_MS);
    }
  }
  throw new Error('pack review run store unavailable: store_lock_timeout');
}

function releaseStoreLock(handle: LockHandle): void {
  rmSync(handle.lockDir, { recursive: true, force: true });
}

function withStoreLock<T>(storeRoot: string, action: () => T): T {
  const handle = acquireStoreLock(storeRoot);
  try {
    return action();
  } finally {
    releaseStoreLock(handle);
  }
}

function recordPath(storeRoot: string, runId: string): string {
  if (!/^prr-[a-zA-Z0-9._-]+$/.test(runId)) throw new Error(`invalid pack review run id '${runId}'`);
  return join(recordsDir(storeRoot), `${runId}.json`);
}

function parseRecord(
  value: unknown,
  path = '',
): PackReviewRunRecord {
  const raw = asObject(value);
  const schemaVersion = Number(raw.schemaVersion);
  if (schemaVersion !== PACK_REVIEW_RUN_STORE_SCHEMA_VERSION) {
    throw new Error(`unsupported pack review run schema${path ? ` at ${path}` : ''}: ${String(raw.schemaVersion)}`);
  }
  const id = requiredString(raw.id, 'id', path);
  if (!/^prr-[a-zA-Z0-9._-]+$/.test(id)) throw new Error(`corrupt pack review run record at ${path}: invalid id`);
  const projectId = requiredString(raw.projectId, 'projectId', path);
  const prNumber = requiredPositiveInteger(raw.prNumber, 'prNumber', path);
  const targetSha = normalizePackReviewHeadSha(requiredString(raw.targetSha, 'targetSha', path));
  const key = requiredString(raw.key, 'key', path);
  const canonicalRepository = raw.canonicalRepository === undefined
    ? undefined
    : normalizePackReviewCanonicalRepository(String(raw.canonicalRepository));
  const canonicalKeyRepository = canonicalRepositoryFromRunKey(key, prNumber, targetSha);
  if (key !== packReviewRunKey(prNumber, targetSha)
    && !(canonicalKeyRepository
      && (!canonicalRepository || canonicalRepository === canonicalKeyRepository))) {
    throw new Error(`corrupt pack review run record at ${path}: key does not match PR/head/repository`);
  }
  const status = requiredString(raw.status, 'status', path) as PackReviewRunStatus;
  if (!PACK_REVIEW_ACTIVE_STATUSES.has(status) && !PACK_REVIEW_TERMINAL_STATUSES.has(status)) {
    throw new Error(`corrupt pack review run record at ${path}: unknown status '${status}'`);
  }
  const createdAt = requiredString(raw.createdAt, 'createdAt', path);
  const updatedAt = requiredString(raw.updatedAt, 'updatedAt', path);
  const automaticBudgetDisposition = normalizeAutomaticBudgetDisposition(raw.automaticBudgetDisposition, path);
  const accountingVersion = raw.accountingVersion === undefined
    ? undefined
    : requiredJsonString(raw.accountingVersion, 'accountingVersion', path);
  if (accountingVersion !== undefined
      && ![PACK_REVIEW_CAP_MAP_VERSION, PACK_REVIEW_LOGICAL_CAP_MAP_VERSION, PACK_REVIEW_TIERED_SOURCE_ACCOUNTING_VERSION, PACK_REVIEW_TWO_SOURCE_ACCOUNTING_VERSION, PACK_REVIEW_DISTINCT_HEAD_CAP_MAP_VERSION, PACK_REVIEW_LEGACY_CAP_MAP_VERSION]
        .includes(accountingVersion)) {
    throw new Error(`corrupt pack review run record at ${path}: invalid accountingVersion`);
  }
  const reviewCycleId = raw.reviewCycleId === undefined
    ? undefined
    : requiredJsonString(raw.reviewCycleId, 'reviewCycleId', path);
  const logicalRoundOrdinal = raw.logicalRoundOrdinal === undefined
    ? undefined
    : requiredJsonPositiveInteger(raw.logicalRoundOrdinal, 'logicalRoundOrdinal', path);
  const logicalRoundCap = raw.logicalRoundCap === undefined
    ? undefined
    : requiredJsonPositiveInteger(raw.logicalRoundCap, 'logicalRoundCap', path);
  if (logicalRoundOrdinal !== undefined && logicalRoundCap !== undefined && logicalRoundOrdinal > logicalRoundCap) {
    throw new Error(`corrupt pack review run record at ${path}: logicalRoundOrdinal exceeds logicalRoundCap`);
  }
  const resolvedReviewer = raw.resolvedReviewer === undefined
    ? undefined
    : String(raw.resolvedReviewer);
  if (resolvedReviewer !== undefined && !['gpt', 'codex', 'claude'].includes(resolvedReviewer)) {
    throw new Error(`corrupt pack review run record at ${path}: invalid resolvedReviewer`);
  }
  const resolvedReviewerSource = raw.resolvedReviewerSource;
  if (resolvedReviewerSource !== undefined
      && !['invocation-bound', 'persistent-preference', 'legacy-env', 'none'].includes(String(resolvedReviewerSource))) {
    throw new Error(`corrupt pack review run record at ${path}: invalid resolvedReviewerSource`);
  }
  if (resolvedReviewerSource !== undefined && !resolvedReviewer) {
    throw new Error(`corrupt pack review run record at ${path}: reviewer source without selection`);
  }
  const executedReviewer = raw.executedReviewer;
  if (executedReviewer !== undefined && !['gpt', 'codex', 'claude'].includes(String(executedReviewer))) {
    throw new Error(`corrupt pack review run record at ${path}: invalid executedReviewer`);
  }
  const reviewerExecutionRunId = raw.reviewerExecutionRunId;
  if (reviewerExecutionRunId !== undefined
      && (typeof reviewerExecutionRunId !== 'string' || !reviewerExecutionRunId.trim())) {
    throw new Error(`corrupt pack review run record at ${path}: invalid reviewerExecutionRunId`);
  }
  const reviewerInvokedForThisRun = raw.reviewerInvokedForThisRun;
  if (reviewerInvokedForThisRun !== undefined && typeof reviewerInvokedForThisRun !== 'boolean') {
    throw new Error(`corrupt pack review run record at ${path}: invalid reviewerInvokedForThisRun`);
  }
  if ((executedReviewer !== undefined && !reviewerExecutionRunId)
      || (reviewerInvokedForThisRun !== undefined && !reviewerExecutionRunId)
      || (reviewerExecutionRunId !== undefined && reviewerInvokedForThisRun === undefined)) {
    throw new Error(`corrupt pack review run record at ${path}: incomplete reviewer execution provenance`);
  }
  if (reviewerInvokedForThisRun === true
      && (reviewerExecutionRunId !== id || executedReviewer === undefined
        || executedReviewer !== resolvedReviewer)) {
    throw new Error(`corrupt pack review run record at ${path}: fresh reviewer execution provenance mismatch`);
  }
  if (reviewerInvokedForThisRun === false && reviewerExecutionRunId === id) {
    throw new Error(`corrupt pack review run record at ${path}: carried-over verdict cannot have a fresh execution run`);
  }
  const nativeAttempt = normalizePackReviewNativeAttempt(raw.nativeAttempt, path);
  if (nativeAttempt && resolvedReviewer && nativeAttempt.reviewer !== resolvedReviewer) {
    throw new Error(`corrupt pack review run record at ${path}: nativeAttempt reviewer mismatch`);
  }
  const reviewRound = raw.reviewRound === undefined || raw.reviewRound === null
    ? undefined
    : normalizePackReviewGptRoundRecord(raw.reviewRound, path);
  const boundIssueSnapshotDigest = raw.boundIssueSnapshotDigest === undefined
    ? undefined
    : requiredJsonString(raw.boundIssueSnapshotDigest, 'boundIssueSnapshotDigest', path);
  const finalCapDelta = raw.finalCapDelta === undefined
    ? undefined : normalizePackReviewFinalCapDelta(raw.finalCapDelta, path);
  if (finalCapDelta && (automaticBudgetDisposition !== 'non_consuming_explicit'
      || raw.surface !== 'pack-review-runner' || raw.startReason !== 'final-cap-delta'
      || logicalRoundOrdinal !== undefined || logicalRoundCap !== undefined
      || reviewCycleId !== finalCapDelta.originalCycleId
      || resolvedReviewer !== finalCapDelta.reviewer
      || prNumber !== finalCapDelta.prNumber || targetSha !== finalCapDelta.toSha
      || canonicalRepository !== finalCapDelta.repository
      || boundIssueSnapshotDigest !== finalCapDelta.issueDigest
      || (reviewRound && (finalCapDelta.reviewer !== 'gpt'
        || !isDeepStrictEqual(reviewRound.sourceSlots.map((slot) => slot.slotId), finalCapDelta.sourceSlotIds)))
      || (finalCapDelta.reviewer === 'gpt' && !reviewRound))) {
    throw new Error(`corrupt pack review run record at ${path}: unbound finalCapDelta`);
  }
  if (!finalCapDelta && raw.startReason === 'final-cap-delta') {
    throw new Error(`corrupt pack review run record at ${path}: missing finalCapDelta`);
  }
  if (reviewRound && boundIssueSnapshotDigest !== undefined
      && boundIssueSnapshotDigest !== reviewRound.boundIssueSnapshotDigest) {
    throw new Error(`corrupt pack review run record at ${path}: GPT/native bound Issue digest differs`);
  }
  const logicalSourceVersions = [PACK_REVIEW_LOGICAL_CAP_MAP_VERSION, PACK_REVIEW_TIERED_SOURCE_ACCOUNTING_VERSION, PACK_REVIEW_TWO_SOURCE_ACCOUNTING_VERSION];
  if (reviewRound && (logicalSourceVersions.includes(accountingVersion ?? '')
      || logicalSourceVersions.includes(reviewRound.accountingVersion ?? ''))) {
    // Supplemental reviews may carry the cycle's historical source version but
    // never consume a logical ordinal. Only required GPT rounds have cap identity.
    // The saved cap is the one valid when the round was created; read does not
    // compare it with today's cap. Current caps gate new-round admission.
    const supplemental = automaticBudgetDisposition === 'non_consuming_explicit'
      && logicalRoundOrdinal === undefined && logicalRoundCap === undefined;
    if (accountingVersion !== reviewRound.accountingVersion
        || resolvedReviewer !== 'gpt'
        || (!supplemental && (reviewCycleId === undefined
          || logicalRoundOrdinal !== reviewRound.roundOrdinal
          || logicalRoundCap === undefined))) {
      throw new Error(`corrupt pack review run record at ${path}: GPT logical source version/round identity mismatch`);
    }
  }
  let gptArbiter: PackReviewGptArbiterRecord | undefined;
  if (raw.gptArbiter !== undefined) {
    try {
      gptArbiter = normalizeArbiterRecord(raw.gptArbiter);
    } catch (error) {
      throw new Error(`corrupt pack review run record at ${path}: invalid gptArbiter (${describePackReviewError(error)})`);
    }
  }
  const reviewVerdict = raw.reviewVerdict === 'clean' || raw.reviewVerdict === 'findings'
    ? raw.reviewVerdict
    : undefined;
  const findingCount = Number.isInteger(raw.findingCount) ? Number(raw.findingCount) : undefined;
  const findings = Array.isArray(raw.findings) ? [...raw.findings] : [];
  const journalOutcome = raw.journalOutcome && typeof raw.journalOutcome === 'object' && !Array.isArray(raw.journalOutcome)
    ? raw.journalOutcome as unknown as PackReviewJournalOutcome
    : undefined;
  const deliveryOutcomes = raw.deliveryOutcomes && typeof raw.deliveryOutcomes === 'object' && !Array.isArray(raw.deliveryOutcomes)
    ? raw.deliveryOutcomes as Partial<Record<PackReviewDeliveryChannel, PackReviewDeliveryOutcome>>
    : {};
  let authoritativeReviewVerdict: PackReviewRunRecord['reviewVerdict'] = reviewVerdict;
  let authoritativeFindingCount = findingCount;
  let authoritativeFindings = findings;
  if (reviewRound && (PACK_REVIEW_VERDICT_TERMINAL_STATUSES.has(status)
    || reviewVerdict !== undefined
    || journalOutcome?.state === 'persisted')) {
    const aggregate = {
      reviewVerdict: raw.reviewVerdict,
      findingCount: raw.findingCount,
      findings: raw.findings,
    };
    const completedBlockingFinding = findings.some((finding) => {
      if (!finding || typeof finding !== 'object' || Array.isArray(finding)) return true;
      const severity = String((finding as Record<string, unknown>).severity ?? '').trim().toLowerCase();
      return !new Set(['warning', 'info', 'non-blocking']).has(severity);
    });
    if (hasNonHarvestIncompleteGptSource(reviewRound) && !completedBlockingFinding) {
      throw new Error(
        `corrupt pack review run record at ${path || '<record>'}: reviewVerdict does not match terminal source census`,
      );
    }
    assertGptRoundAggregate(reviewRound, aggregate, path || '<record>', gptArbiter);
  }
  return {
    ...(raw as unknown as PackReviewRunRecord),
    schemaVersion: 1,
    id,
    runId: requiredString(raw.runId ?? raw.id, 'runId', path),
    projectId,
    key,
    prNumber,
    targetSha,
    headSha: normalizePackReviewHeadSha(requiredString(raw.headSha ?? raw.targetSha, 'headSha', path)),
    status,
    latestRunStatus: String(raw.latestRunStatus ?? status) as PackReviewRunStatus,
    linkedSessionId: String(raw.linkedSessionId ?? ''),
    startReason: String(raw.startReason ?? ''),
    surface: String(raw.surface ?? ''),
    trustedPackRoot: String(raw.trustedPackRoot ?? ''),
    sourceRepoRoot: String(raw.sourceRepoRoot ?? ''),
    automaticBudgetDisposition,
    accountingVersion,
    reviewCycleId,
    logicalRoundOrdinal,
    logicalRoundCap,
    resolvedReviewer: resolvedReviewer as PackReviewRunRecord['resolvedReviewer'],
    resolvedReviewerSource: resolvedReviewerSource as PackReviewRunRecord['resolvedReviewerSource'],
    executedReviewer: executedReviewer as PackReviewRunRecord['executedReviewer'],
    reviewerExecutionRunId: reviewerExecutionRunId as PackReviewRunRecord['reviewerExecutionRunId'],
    reviewerInvokedForThisRun: reviewerInvokedForThisRun as PackReviewRunRecord['reviewerInvokedForThisRun'],
    nativeAttempt,
    reviewRound,
    finalCapDelta,
    ...(gptArbiter ? { gptArbiter } : {}),
    boundIssueSnapshotDigest,
    runnerPid: Number(raw.runnerPid ?? 0),
    createdAt,
    updatedAt,
    heartbeatAtUtc: String(raw.heartbeatAtUtc ?? updatedAt),
    sameKeyOrder: raw.sameKeyOrder === undefined
      ? undefined
      : requiredPositiveInteger(raw.sameKeyOrder, 'sameKeyOrder', path),
    reviewVerdict: authoritativeReviewVerdict,
    findingCount: authoritativeFindingCount,
    findings: authoritativeFindings,
    journalOutcome,
    deliveryOutcomes,
    canonicalRepository,
  };
}

function readRecordsUnlocked(storeRoot: string): PackReviewRunRecord[] {
  const records: PackReviewRunRecord[] = [];
  const ids = new Set<string>();
  for (const name of readdirSync(recordsDir(storeRoot))) {
    if (!name.endsWith('.json')) continue;
    const path = join(recordsDir(storeRoot), name);
    let parsed: unknown;
    try {
      parsed = JSON.parse(readFileSync(path, 'utf8'));
    } catch (error) {
      throw new Error(`corrupt pack review run record at ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
    const record = parseRecord(parsed, path);
    if (basename(path, '.json') !== record.id) throw new Error(`corrupt pack review run record at ${path}: filename/id mismatch`);
    if (ids.has(record.id)) throw new Error(`ambiguous pack review run store: duplicate run id '${record.id}'`);
    ids.add(record.id);
    records.push(record);
  }

  const activeRecords: PackReviewRunRecord[] = [];
  for (const record of records) {
    if (!PACK_REVIEW_ACTIVE_STATUSES.has(record.status) || isPackReviewRunStale(record)) continue;
    const existing = activeRecords.find((candidate) => samePackReviewRunIdentity(candidate, record));
    if (existing) throw new Error(`ambiguous pack review run store: multiple active records for ${record.key}`);
    activeRecords.push(record);
  }
  return records;
}

export function packReviewRunGraceElapsed(record: PackReviewRunRecord, now = new Date()): boolean {
  const heartbeatMs = Date.parse(record.heartbeatAtUtc || record.updatedAt);
  if (!Number.isFinite(heartbeatMs)) return true;
  return now.getTime() - heartbeatMs >= packReviewRunStaleMinutes() * 60_000;
}

export function isPackReviewRunStale(record: PackReviewRunRecord, now = new Date()): boolean {
  if (!PACK_REVIEW_ACTIVE_STATUSES.has(record.status)) return false;
  if (!packReviewRunGraceElapsed(record, now)) return false;
  return !processAlive(Number(record.runnerPid));
}

function consumerRow(record: PackReviewRunRecord, now = new Date()): PackReviewRunRecord {
  if (!isPackReviewRunStale(record, now)) return { ...record };
  return {
    ...record,
    status: 'failed',
    latestRunStatus: 'failed',
    failureReason: PACK_REVIEW_STALE_FAILURE_REASON,
    stale: true,
  };
}

export function isPackReviewStaleTerminalRun(record: PackReviewRunRecord): boolean {
  return record.status === 'failed' && record.failureReason === PACK_REVIEW_STALE_FAILURE_REASON;
}

export function isPackReviewUnfinishedTerminalRun(record: PackReviewRunRecord): boolean {
  return (record.status === 'failed' || record.status === 'timed_out' || record.status === 'cancelled')
    && record.failureReason !== PACK_REVIEW_PR_CLOSED_FAILURE_REASON
    && !hasPersistedPackReviewVerdict(record);
}

export function listPackReviewRunRecordsRaw(options: PackReviewStoreOptions = {}): PackReviewRunRecord[] {
  const storeRoot = resolvePackReviewRunStoreRoot(options);
  return withStoreLock(storeRoot, () => readRecordsUnlocked(storeRoot)
    .filter((record) => !options.projectId || record.projectId === options.projectId));
}

export function listPackReviewRunRecordsReadonly(options: PackReviewStoreOptions = {}): PackReviewRunRecord[] {
  const storeRoot = resolvePackReviewRunStoreRoot(options);
  if (!existsSync(recordsDir(storeRoot))) return [];
  return readRecordsUnlocked(storeRoot)
    .filter((record) => !options.projectId || record.projectId === options.projectId);
}

export function terminalizePackReviewStaleRun(
  runId: string,
  options: PackReviewStoreOptions = {},
): { changed: boolean; run: PackReviewRunRecord } {
  const storeRoot = resolvePackReviewRunStoreRoot(options);
  const recordPathValue = recordPath(storeRoot, runId);
  if (!existsSync(recordPathValue)) throw new Error(`pack review run not found: ${runId}`);
  const existing = parseRecord(JSON.parse(readFileSync(recordPathValue, 'utf8')), recordPathValue);
  if (isPackReviewStaleTerminalRun(existing)) {
    return { changed: false, run: existing };
  }
  if (!isPackReviewRunStale(existing, options.now)) {
    return { changed: false, run: existing };
  }
  let recoveredRound = existing.reviewRound;
  if (existing.reviewRound?.sourceSlots.some((slot) => slot.lifecycle !== 'terminal')) {
    const reviewRound = {
      ...existing.reviewRound,
      sourceSlots: existing.reviewRound.sourceSlots.map((slot) => {
        if (slot.lifecycle === 'terminal') return slot;
        if (slot.lifecycle === 'invocation_started') {
          return {
            ...slot,
            lifecycle: 'terminal' as const,
            terminalClass: 'possible_delivery/missing_result',
            terminalResult: { kind: 'missing_terminal_result', noResend: true },
          };
        }
        return {
          ...slot,
          lifecycle: 'terminal' as const,
          terminalClass: 'pre_launch_interrupted',
          terminalResult: { kind: 'stale_pre_launch_interruption', noResend: true },
        };
      }),
    };
    recoveredRound = updatePackReviewRun(runId, { reviewRound }, options).reviewRound;
  }
  const run = setPackReviewRunTerminal(runId, 'failed', {
    failureReason: PACK_REVIEW_STALE_FAILURE_REASON,
    stale: true,
    exitCode: 1,
    ...(recoveredRound ? { reviewRound: recoveredRound } : {}),
  }, options);
  return { changed: true, run };
}

export type PackReviewRunOrderResolution =
  | { kind: 'newer'; run: PackReviewRunRecord }
  | { kind: 'none' }
  | { kind: 'ambiguous'; reason: 'legacy_order_ambiguous' };

function compareSameKeyRuns(left: PackReviewRunRecord, right: PackReviewRunRecord): number | null {
  if (left.sameKeyOrder !== undefined && right.sameKeyOrder !== undefined) {
    if (left.sameKeyOrder === right.sameKeyOrder) {
      const leftOrdinal = left.logicalRoundOrdinal;
      const rightOrdinal = right.logicalRoundOrdinal;
      if (left.reviewCycleId !== undefined
        && left.reviewCycleId === right.reviewCycleId
        && leftOrdinal !== undefined && Number.isInteger(leftOrdinal) && leftOrdinal > 0
        && rightOrdinal !== undefined && Number.isInteger(rightOrdinal) && rightOrdinal > 0
        && leftOrdinal !== rightOrdinal) {
        return leftOrdinal > rightOrdinal ? 1 : -1;
      }
      return null;
    }
    return left.sameKeyOrder > right.sameKeyOrder ? 1 : -1;
  }
  if (left.sameKeyOrder !== undefined) return 1;
  if (right.sameKeyOrder !== undefined) return -1;
  const leftCreatedAt = Date.parse(left.createdAt);
  const rightCreatedAt = Date.parse(right.createdAt);
  if (!Number.isFinite(leftCreatedAt) || !Number.isFinite(rightCreatedAt)) return null;
  if (leftCreatedAt === rightCreatedAt) return null;
  return leftCreatedAt > rightCreatedAt ? 1 : -1;
}

function hasLegacyOrderAmbiguity(
  records: readonly PackReviewRunRecord[],
  run: PackReviewRunRecord,
): boolean {
  const sameKeyRecords = records.filter((record) => samePackReviewRunIdentity(record, run));
  if (sameKeyRecords.some((record) => record.sameKeyOrder !== undefined)) return false;
  const legacy = sameKeyRecords.filter((record) => record.sameKeyOrder === undefined);
  for (let index = 0; index < legacy.length; index += 1) {
    for (let next = index + 1; next < legacy.length; next += 1) {
      if (Date.parse(legacy[index]!.createdAt) === Date.parse(legacy[next]!.createdAt)) return true;
    }
  }
  return false;
}

export function resolvePackReviewRunOrder(
  records: readonly PackReviewRunRecord[],
  run: PackReviewRunRecord,
): PackReviewRunOrderResolution {
  if (hasLegacyOrderAmbiguity(records, run)) {
    return { kind: 'ambiguous', reason: 'legacy_order_ambiguous' };
  }
  let newer: PackReviewRunRecord | undefined;
  for (const candidate of records) {
    if (!samePackReviewRunIdentity(candidate, run) || candidate.id === run.id) continue;
    const comparison = compareSameKeyRuns(candidate, run);
    if (comparison === null) return { kind: 'ambiguous', reason: 'legacy_order_ambiguous' };
    if (comparison <= 0) continue;
    if (!newer) {
      newer = candidate;
      continue;
    }
    const latestComparison = compareSameKeyRuns(candidate, newer);
    if (latestComparison === null) return { kind: 'ambiguous', reason: 'legacy_order_ambiguous' };
    if (latestComparison > 0) newer = candidate;
  }
  return newer ? { kind: 'newer', run: newer } : { kind: 'none' };
}

function selectLatestSameKeyRun(
  records: readonly PackReviewRunRecord[],
  candidates: readonly PackReviewRunRecord[],
): PackReviewRunRecord | null {
  if (candidates.length === 0) return null;
  const orderedCandidates = candidates.filter((candidate) => candidate.sameKeyOrder !== undefined);
  if (orderedCandidates.length > 0) {
    let latest = orderedCandidates[0]!;
    for (const candidate of orderedCandidates.slice(1)) {
      const comparison = compareSameKeyRuns(candidate, latest);
      if (comparison === null) {
        throw new Error(`ambiguous pack review run order for ${latest.key}: legacy_order_ambiguous`);
      }
      if (comparison > 0) latest = candidate;
    }
    return latest;
  }
  const reference = candidates[0]!;
  if (hasLegacyOrderAmbiguity(records, reference)) {
    throw new Error(`ambiguous pack review run order for ${reference.key}: legacy_order_ambiguous`);
  }
  let latest = candidates[0]!;
  for (const candidate of candidates.slice(1)) {
    const comparison = compareSameKeyRuns(candidate, latest);
    if (comparison === null) {
      throw new Error(`ambiguous pack review run order for ${reference.key}: legacy_order_ambiguous`);
    }
    if (comparison > 0) latest = candidate;
  }
  return latest;
}

/** Required-status ordering must never select or be displaced by an advisory run. */
export function resolvePackReviewRequiredRunOrder(
  records: readonly PackReviewRunRecord[],
  run: PackReviewRunRecord,
): PackReviewRunOrderResolution {
  if (run.automaticBudgetDisposition === 'non_consuming_explicit') return { kind: 'none' };
  return resolvePackReviewRunOrder(
    records.filter((candidate) => candidate.automaticBudgetDisposition !== 'non_consuming_explicit'),
    run,
  );
}

export function hasNewerPackReviewRunForKey(
  records: readonly PackReviewRunRecord[],
  run: PackReviewRunRecord,
): boolean {
  return resolvePackReviewRunOrder(records, run).kind === 'newer';
}

export function hasPersistedPackReviewVerdict(record: PackReviewRunRecord): boolean {
  return hasValidPackReviewJournalOutcome(record)
    && record.journalOutcome?.state === 'persisted'
    && (record.reviewVerdict === 'clean' || record.reviewVerdict === 'findings')
    && Number.isInteger(record.findingCount)
    && Number(record.findingCount) >= 0
    && record.findings.length === Number(record.findingCount);
}

/** A terminal delta allocation is reusable only when durable evidence proves
 * that no reviewer invocation or source attempt ever began. */
export function packReviewFinalCapDeltaProvesNoInvocation(record: PackReviewRunRecord): boolean {
  if (!record.finalCapDelta || record.status !== 'failed' || hasPersistedPackReviewVerdict(record)
      || record.reviewerInvokedForThisRun !== undefined || record.reviewerExecutionRunId !== undefined
      || record.nativeAttempt !== undefined) return false;
  const round = record.reviewRound;
  return !round || (round.settledSourceCount === undefined
    && round.sourceSlots.every((slot) => slot.lifecycle === 'planned'
      && slot.invocationId === undefined && slot.attemptOrdinal === undefined
      && slot.admissionStartedAtUtc === undefined && slot.terminalClass === undefined
      && slot.terminalResult === undefined && slot.attemptHistory === undefined));
}

/** #2973: one delivered findings delta at the required GPT T3 round-2
 * cap is the only frontier that may receive another non-consuming review.
 * The caller still proves exact current-head CI and strict Git ancestry.
 */
export function isFinalCapFixVerificationFrontier(
  authority: PackReviewAuthorityDocument,
  original: PackReviewRunRecord,
  prior: PackReviewRunRecord,
): boolean {
  const cycle = authority.cycle;
  const delta = prior.finalCapDelta;
  return Boolean(cycle && cycle.frozenTier === 'T3' && cycle.frozenCap === 2
    && cycle.capMapVersion === PACK_REVIEW_LOGICAL_CAP_MAP_VERSION
    && ['at_cap_open_findings', 'at_cap_continuation_required'].includes(cycle.state)
    && cycle.reviewStageComplete !== true
    && isDeepStrictEqual(cycle.consumedRoundOrdinals, [1, 2])
    && authority.terminal?.runId === original.id
    && authority.terminal.logicalRoundOrdinal === 2
    && authority.terminal.reviewStatus === 'changes_requested'
    && authority.terminal.reviewVerdict === 'findings'
    && original.resolvedReviewer === 'gpt'
    && original.reviewRound?.roundOrdinal === 2
    && prior.resolvedReviewer === 'gpt'
    && prior.automaticBudgetDisposition === 'non_consuming_explicit'
    && prior.reviewerInvokedForThisRun === true
    && prior.reviewerExecutionRunId === prior.id
    && PACK_REVIEW_VERDICT_TERMINAL_STATUSES.has(prior.status)
    && prior.reviewVerdict === 'findings' && hasPersistedPackReviewVerdict(prior)
    && prior.deliveryOutcomes.githubComment?.state === 'succeeded'
    && delta && delta.originalRunId === original.id && delta.originalCycleId === cycle.cycleId
    && delta.fromSha === original.targetSha && delta.toSha === prior.targetSha
    && delta.fromSha !== delta.toSha
    && delta.repository === original.canonicalRepository
    && delta.prNumber === original.prNumber
    && isDeepStrictEqual(delta.sourceSlotIds, original.reviewRound.sourceSlots.map(slot => slot.slotId)));
}

function writeRecordUnlocked(storeRoot: string, record: PackReviewRunRecord, createOnly = false): void {
  const path = recordPath(storeRoot, record.id);
  if (createOnly && existsSync(path)) throw new Error(`pack review run already exists: ${record.id}`);
  const validated = parseRecord(record, path);
  mkdirSync(dirname(path), { recursive: true });
  const temp = join(dirname(path), `.${randomUUID()}.tmp`);
  writeFileSync(temp, `${JSON.stringify(validated)}\n`, 'utf8');
  try {
    renameRecordWithRetry(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

/** A refusal is an occurrence, not a reviewer run or a verdict. Its suffix
 * keeps older v1 run readers and existing round accounting unchanged. */
export interface PackReviewFinalCapRefusal {
  schema: 'pack-review-final-cap-refusal/v1';
  id: string;
  projectId: string;
  canonicalRepository: string;
  prNumber: number;
  headSha?: string;
  reason: string;
  recordedAtUtc: string;
}

type FinalCapRefusalIdentity = Pick<PackReviewFinalCapRefusal,
  'projectId' | 'canonicalRepository' | 'prNumber' | 'headSha' | 'reason'>;

export type PackReviewFinalCapRefusalMeasurement =
  | { state: 'recorded'; occurrence: PackReviewFinalCapRefusal }
  | (FinalCapRefusalIdentity & {
      state: 'unrecorded' | 'unconfirmed';
      measurementFailure: 'store_access_or_write_failed' | 'store_readback_failed';
      nextAction: string;
    });

function finalCapRefusalPath(storeRoot: string, id: string): string {
  if (!/^refusal-[a-f0-9-]{36}$/.test(id)) throw new Error('invalid final-cap refusal id');
  return join(recordsDir(storeRoot), id + '.refusal');
}

function refusalIdentity(input: FinalCapRefusalIdentity): FinalCapRefusalIdentity {
  if (!/^[a-z][a-z0-9_]*$/.test(input.reason)) throw new Error('invalid final-cap refusal reason code');
  return {
    projectId: normalizePackReviewProjectId(input.projectId),
    canonicalRepository: normalizePackReviewCanonicalRepository(input.canonicalRepository),
    prNumber: requiredPositiveInteger(input.prNumber, 'prNumber'),
    ...(input.headSha === undefined ? {} : { headSha: normalizePackReviewHeadSha(input.headSha) }),
    reason: input.reason,
  };
}

function readFinalCapRefusal(storeRoot: string, id: string): PackReviewFinalCapRefusal {
  const value = asObject(JSON.parse(readFileSync(finalCapRefusalPath(storeRoot, id), 'utf8')));
  if (value.schema !== 'pack-review-final-cap-refusal/v1' || value.id !== id
      || typeof value.projectId !== 'string' || typeof value.canonicalRepository !== 'string'
      || typeof value.prNumber !== 'number' || typeof value.reason !== 'string'
      || (value.headSha !== undefined && typeof value.headSha !== 'string')
      || typeof value.recordedAtUtc !== 'string' || !Number.isFinite(Date.parse(value.recordedAtUtc))) {
    throw new Error('invalid final-cap refusal occurrence');
  }
  return {
    schema: 'pack-review-final-cap-refusal/v1', id,
    ...refusalIdentity({
      projectId: value.projectId, canonicalRepository: value.canonicalRepository,
      prNumber: value.prNumber, reason: value.reason,
      ...(typeof value.headSha === 'string' ? { headSha: value.headSha } : {}),
    }),
    recordedAtUtc: value.recordedAtUtc,
  };
}

/** Read occurrences through the existing run-store lock, separately from
 * listPackReviewRuns so that no refusal can charge review accounting. */
export function listPackReviewFinalCapRefusals(options: PackReviewStoreOptions = {}): PackReviewFinalCapRefusal[] {
  const storeRoot = resolvePackReviewRunStoreRoot(options);
  return withStoreLock(storeRoot, () => readdirSync(recordsDir(storeRoot))
    .filter((name) => /^refusal-[a-f0-9-]{36}\.refusal$/.test(name))
    .map((name) => readFinalCapRefusal(storeRoot, basename(name, '.refusal')))
    .filter((record) => !options.projectId || record.projectId === normalizePackReviewProjectId(options.projectId))
    .sort((left, right) => left.recordedAtUtc.localeCompare(right.recordedAtUtc) || left.id.localeCompare(right.id)));
}

/** Best-effort measurement only: no retry of an uncertain write and no raw
 * exception text. Read the occurrence back in a new locked store access. */
export function recordPackReviewFinalCapRefusal(
  input: FinalCapRefusalIdentity & PackReviewStoreOptions,
): PackReviewFinalCapRefusalMeasurement {
  const identity = refusalIdentity(input);
  const storeRoot = resolvePackReviewRunStoreRoot(input);
  const occurrence: PackReviewFinalCapRefusal = {
    schema: 'pack-review-final-cap-refusal/v1', id: 'refusal-' + randomUUID(),
    ...identity, recordedAtUtc: (input.now ?? new Date()).toISOString(),
  };
  let publicationAttempted = false;
  let writeCompleted = false;
  try {
    withStoreLock(storeRoot, () => {
      const path = finalCapRefusalPath(storeRoot, occurrence.id);
      if (existsSync(path)) throw new Error('final-cap refusal occurrence already exists');
      const temp = join(recordsDir(storeRoot), '.' + randomUUID() + '.tmp');
      try {
        writeFileSync(temp, JSON.stringify(occurrence) + '\n', { encoding: 'utf8', flag: 'wx' });
        publicationAttempted = true;
        // Measurement is best-effort; never retry an unchanged failed write.
        renameSync(temp, path);
      } finally {
        rmSync(temp, { force: true });
      }
    });
    writeCompleted = true;
    const observed = withStoreLock(storeRoot, () => readFinalCapRefusal(storeRoot, occurrence.id));
    if (!isDeepStrictEqual(observed, occurrence)) throw new Error('final-cap refusal readback mismatch');
    return { state: 'recorded', occurrence: observed };
  } catch {
    return {
      ...identity,
      state: publicationAttempted ? 'unconfirmed' : 'unrecorded',
      measurementFailure: writeCompleted ? 'store_readback_failed' : 'store_access_or_write_failed',
      nextAction: 'Restore access to and writability of the existing pack-review run store, then observe/reconcile existing authority before continuation; do not resend a review.',
    };
  }
}

export function listPackReviewRuns(options: PackReviewStoreOptions = {}): PackReviewRunRecord[] {
  const storeRoot = resolvePackReviewRunStoreRoot(options);
  const now = options.now ?? new Date();
  return withStoreLock(storeRoot, () => readRecordsUnlocked(storeRoot)
    .filter((record) => !options.projectId || record.projectId === options.projectId)
    .sort((left, right) => {
      if (!samePackReviewRunIdentity(left, right)) return Date.parse(right.createdAt) - Date.parse(left.createdAt);
      const comparison = compareSameKeyRuns(right, left);
      if (comparison === null) return left.id.localeCompare(right.id);
      return comparison;
    })
    .map((record) => consumerRow(record, now)));
}

export function getPackReviewRun(runId: string, options: PackReviewStoreOptions = {}): PackReviewRunRecord | null {
  const storeRoot = resolvePackReviewRunStoreRoot(options);
  return withStoreLock(storeRoot, () => {
    const path = recordPath(storeRoot, runId);
    if (!existsSync(path)) return null;
    return parseRecord(JSON.parse(readFileSync(path, 'utf8')), path);
  });
}

export function validatePersistedPackReviewGptAggregate(
  runId: string,
  aggregate: {
    reviewVerdict: unknown;
    findingCount: unknown;
    findings: unknown;
  },
  options: PackReviewStoreOptions = {},
): PackReviewGptAggregate {
  const storeRoot = resolvePackReviewRunStoreRoot(options);
  return withStoreLock(storeRoot, () => {
    const path = recordPath(storeRoot, runId);
    if (!existsSync(path)) throw new Error(`pack review run not found: ${runId}`);
    const record = parseRecord(JSON.parse(readFileSync(path, 'utf8')), path);
    if (!record.reviewRound) {
      throw new Error(`pack review run ${runId} has no persisted GPT round`);
    }
    assertGptRoundAggregate(record.reviewRound, aggregate, path, record.gptArbiter);
    return deriveCompleteGptRoundAggregate(record.reviewRound, path, record.gptArbiter);
  });
}

export function createPackReviewRun(input: CreatePackReviewRunInput): {
  created: boolean;
  reused: boolean;
  reason: string;
  run: PackReviewRunRecord;
  storeRoot: string;
} {
  const projectId = input.projectId?.trim() || DEFAULT_PROJECT_ID;
  if (!Number.isInteger(input.prNumber) || input.prNumber <= 0) throw new Error('pack review runner requires a positive PR number');
  const headSha = normalizePackReviewHeadSha(input.headSha);
  const storeRoot = resolvePackReviewRunStoreRoot(input);
  // Legacy explicit replay can reuse a consuming run, but cannot create a new one.
  const legacyReplayOnly = input.automaticBudgetDisposition === 'non_consuming_explicit'
    && input.allowCompletedSameHeadReplay === true
    && input.allowExplicitSupplementalStart !== true
    && input.resolvedReviewer === undefined;
  const disposition = legacyReplayOnly
    ? 'consume'
    : normalizeNewAutomaticBudgetDisposition(input.automaticBudgetDisposition, input);
  if (input.finalCapDelta && !input.allowRunnerFinalCapDeltaStart) {
    throw new Error('finalCapDelta creation requires runner-owned final-cap admission');
  }
  return withStoreLock(storeRoot, () => {
    const records = readRecordsUnlocked(storeRoot);
    const legacyRepositoryBindings = new Map(
      Object.entries(input.legacyRepositoryBySourceRoot ?? {}).map(([sourceRoot, repository]) => [
        resolve(sourceRoot),
        normalizePackReviewCanonicalRepository(repository),
      ]),
    );
    const boundRecords = records.map((record) => {
      if (record.canonicalRepository) return record;
      const repository = canonicalRepositoryFromRunKey(record.key, record.prNumber, record.targetSha)
        ?? legacyRepositoryBindings.get(resolve(record.sourceRepoRoot));
      return repository ? { ...record, canonicalRepository: repository } : record;
    });
    const canonicalRepository = input.canonicalRepository
      ? normalizePackReviewCanonicalRepository(input.canonicalRepository)
      : undefined;
    if (input.finalCapDelta) {
      const delta = normalizePackReviewFinalCapDelta(input.finalCapDelta);
      const authority = readPackReviewAuthorityUnderHeldStoreLock(input.prNumber, { storeRoot });
      const original = boundRecords.find((record) => record.id === delta.originalRunId);
      const hasCompletedFrontier = delta.fromSha === original?.targetSha
        || boundRecords.some((record) => record.finalCapDelta?.originalRunId === delta.originalRunId
          && record.finalCapDelta.originalCycleId === delta.originalCycleId
          && record.targetSha === delta.fromSha
          && record.canonicalRepository === delta.repository
          && record.resolvedReviewer === delta.reviewer
          && record.deliveryOutcomes.githubComment?.state === 'succeeded'
          && hasPersistedPackReviewVerdict(record));
      if (!hasCompletedFrontier || !authority?.cycle || !authority.terminal
          || authority.cycle.capMapVersion !== PACK_REVIEW_LOGICAL_CAP_MAP_VERSION
          || !(['at_cap_open_findings', 'at_cap_continuation_required'].includes(authority.cycle.state)
            || (authority.cycle.state === 'closed' && authority.cycle.reviewStageComplete === true
              && authority.terminal.targetSha !== delta.toSha))
          || authority.cycle.consumedRoundOrdinals?.length !== authority.cycle.frozenCap
          || authority.terminal.runId !== delta.originalRunId
          || authority.terminal.reviewVerdict !== 'findings'
          || authority.terminal.targetSha !== original?.targetSha
          || authority.currentHeadSha !== delta.toSha
          || authority.cycle.cycleId !== delta.originalCycleId
          || !original || !hasPersistedPackReviewVerdict(original)
          || original.reviewVerdict !== 'findings'
          || original.reviewCycleId !== delta.originalCycleId
          || original.resolvedReviewer !== delta.reviewer
          || !isDeepStrictEqual(original.reviewRound?.sourceSlots.map((slot) => slot.slotId) ?? [], delta.sourceSlotIds)
          || !canonicalRepository || canonicalRepository !== delta.repository
          || original.canonicalRepository !== delta.repository
          || delta.prNumber !== input.prNumber || delta.toSha !== headSha
          || input.boundIssueSnapshotDigest !== delta.issueDigest
          || input.reviewCycleId !== delta.originalCycleId
          || input.resolvedReviewer !== delta.reviewer
          || (delta.reviewer === 'gpt' && !input.reviewRound)
          || (input.reviewRound && !isDeepStrictEqual(
            input.reviewRound.sourceSlots.map((slot) => slot.slotId), delta.sourceSlotIds))
          || (delta.reviewer === 'gpt' && input.reviewRound?.boundIssueSnapshotDigest !== delta.issueDigest)) {
        throw new Error('runner final-cap delta admission does not match original review and current authority');
      }
      // The cycle-wide election remains under the existing store lock.
      // Exact reuse always wins, including a partially delivered H3. A
      // distinct second allocation is legal only from the completed H2
      // findings frontier of the original active required T3 round 2.
      const incumbents = boundRecords.filter((record) =>
        record.projectId === projectId && record.prNumber === input.prNumber
        && record.canonicalRepository === canonicalRepository
        && record.finalCapDelta?.originalCycleId === delta.originalCycleId
        && !packReviewFinalCapDeltaProvesNoInvocation(record));
      const exact = incumbents.find((record) => isDeepStrictEqual(record.finalCapDelta, delta));
      const first = incumbents[0];
      const admitsVerification = !exact && incumbents.length === 1 && first
        && isFinalCapFixVerificationFrontier(authority, original, first)
        && delta.fromSha === first.targetSha && delta.toSha !== first.targetSha
        && delta.selectedBaseRef === first.finalCapDelta?.selectedBaseRef
        && isDeepStrictEqual(delta.priorFindings, [...first.finalCapDelta!.priorFindings, ...first.findings]);
      if (exact || (first && !admitsVerification)) {
        // After H3 allocation, even an unfinished record owns the existing
        // election; another competing head cannot allocate a replacement.
        const incumbent = exact ?? incumbents.find(record =>
          record.finalCapDelta?.fromSha !== original.targetSha) ?? first!;
        return { created: false, reused: true, reason: 'final_cap_delta_cycle_incumbent',
          run: consumerRow(incumbent), storeRoot };
      }
    }
    const key = packReviewRunKey(input.prNumber, headSha, canonicalRepository);
    const matchesTargetIdentity = (record: PackReviewRunRecord) => matchesPackReviewRunInput(
      record,
      projectId,
      input.prNumber,
      headSha,
      canonicalRepository,
      input.sourceRepoRoot,
    );
    const matchesInput = (record: PackReviewRunRecord) => matchesPackReviewRunInput(
      record,
      projectId,
      input.prNumber,
      headSha,
      canonicalRepository,
      input.sourceRepoRoot,
      input.reviewCycleId,
      input.logicalRoundOrdinal,
    ) && record.automaticBudgetDisposition === disposition
      && (input.finalCapDelta
        ? isDeepStrictEqual(record.finalCapDelta, normalizePackReviewFinalCapDelta(input.finalCapDelta))
        : record.finalCapDelta === undefined)
      // Only the proof-backed dead foreign owner may be bypassed by a DIFFERENT
      // selected reviewer. Its source slots and old journal remain immutable.
      && !(record.failureReason === 'explicit_reviewer_superseded_proven_dead_original'
        && input.resolvedReviewer !== undefined
        && record.resolvedReviewer !== input.resolvedReviewer)
      && (disposition !== 'non_consuming_explicit'
        || record.resolvedReviewer === input.resolvedReviewer)
      && (!input.boundIssueSnapshotDigest
        || record.boundIssueSnapshotDigest === input.boundIssueSnapshotDigest
        // Native runs created before digest persistence may be replaced only
        // after the caller has proven the same-round replacement ceiling.
        // Never treat a different populated digest or a GPT round as an alias.
        || (input.allowSameRoundReplacement === true
          && record.boundIssueSnapshotDigest === undefined
          && record.reviewRound === undefined
          && input.reviewRound === undefined
          && input.reviewCycleId !== undefined
          && record.reviewCycleId === input.reviewCycleId
          && input.logicalRoundOrdinal !== undefined
          && record.logicalRoundOrdinal === input.logicalRoundOrdinal));
    const active = boundRecords.filter((record) => matchesTargetIdentity(record)
      && PACK_REVIEW_ACTIVE_STATUSES.has(record.status)
      && !isPackReviewRunStale(record));
    const replaceableActive = active.filter((record) => input.allowSameRoundReplacement === true
      && matchesInput(record)
      && input.resolvedReviewer !== undefined
      && record.resolvedReviewer === input.resolvedReviewer);
    const blockingActive = active.filter((record) => !replaceableActive.includes(record));
    if (replaceableActive.length > 1 || blockingActive.length > 1) {
      throw new Error(`ambiguous pack review run store: multiple active records for ${key}`);
    }
    if (blockingActive.length === 1) {
      return {
        created: false,
        reused: true,
        reason: 'active_run_exists',
        run: consumerRow(blockingActive[0]!),
        storeRoot,
      };
    }

    const completed = boundRecords
      .filter((record) => matchesInput(record)
        && PACK_REVIEW_VERDICT_TERMINAL_STATUSES.has(record.status)
        && hasPersistedPackReviewVerdict(record));
    const latestCompleted = selectLatestSameKeyRun(boundRecords, completed);
    if (latestCompleted) {
      return { created: false, reused: true, reason: 'terminal_run_exists', run: consumerRow(latestCompleted), storeRoot };
    }

    const uncertain = boundRecords.filter((record) => matchesInput(record)
      && record.reviewRound?.sourceSlots.some((slot) => slot.terminalClass === 'possible_delivery/missing_result'));
    const latestUncertain = selectLatestSameKeyRun(boundRecords, uncertain);
    if (latestUncertain && input.allowSameRoundReplacement !== true) {
      return {
        created: false,
        reused: true,
        reason: 'possible_delivery_requires_settlement',
        run: consumerRow(latestUncertain),
        storeRoot,
      };
    }

    const persistedGptRounds = boundRecords.filter((record) => matchesInput(record)
      && hasRecordedGptRoundLifecycleOrEvidence(record));
    const latestPersistedGptRound = selectLatestSameKeyRun(boundRecords, persistedGptRounds);
    if (latestPersistedGptRound && input.allowSameRoundReplacement !== true) {
      return {
        created: false,
        reused: true,
        reason: 'gpt_round_requires_settlement',
        run: consumerRow(latestPersistedGptRound),
        storeRoot,
      };
    }

    // A legacy replay may return an existing run, never manufacture an advisory one.
    if (legacyReplayOnly) normalizeNewAutomaticBudgetDisposition(input.automaticBudgetDisposition, input);
    const now = (input.now ?? new Date()).toISOString();
    // A runner-owned non-consuming GPT delta retains the original source
    // accounting version even though it has no required-round ordinal.
    // Preserve the cross-field parser invariant rather than relaxing it.
    const accountingVersion = input.accountingVersion
      ?? (input.finalCapDelta ? input.reviewRound?.accountingVersion : undefined);
    const sameKeyOrders = boundRecords
      .filter((record) => matchesTargetIdentity(record) && record.sameKeyOrder !== undefined)
      .map((record) => record.sameKeyOrder!);
    const sameKeyOrder = (sameKeyOrders.length > 0 ? Math.max(...sameKeyOrders) : 0) + 1;
    const runId = `prr-${randomUUID().replaceAll('-', '')}`;
    const record: PackReviewRunRecord = {
      schemaVersion: 1,
      id: runId,
      runId,
      projectId,
      key,
      prNumber: input.prNumber,
      targetSha: headSha,
      headSha,
      status: 'queued',
      latestRunStatus: 'queued',
      linkedSessionId: input.linkedSessionId?.trim() || '',
      startReason: input.startReason?.trim() || '',
      surface: input.surface?.trim() || 'pack-review-runner',
      trustedPackRoot: resolve(input.trustedPackRoot),
      sourceRepoRoot: resolve(input.sourceRepoRoot),
      automaticBudgetDisposition: disposition,
      canonicalRepository,
      ...(accountingVersion ? { accountingVersion } : {}),
      ...(input.reviewCycleId ? { reviewCycleId: input.reviewCycleId } : {}),
      ...(input.logicalRoundOrdinal ? { logicalRoundOrdinal: input.logicalRoundOrdinal } : {}),
      ...(input.logicalRoundCap ? { logicalRoundCap: input.logicalRoundCap } : {}),
      ...(input.resolvedReviewer ? { resolvedReviewer: input.resolvedReviewer } : {}),
      ...(input.resolvedReviewerSource ? { resolvedReviewerSource: input.resolvedReviewerSource } : {}),
      // Freeze the caller-selected source generation together with the round
      // when creating a record. An omitted round version is only filled at
      // creation; previously persisted versions are never migrated on read.
      ...(input.finalCapDelta ? { finalCapDelta: normalizePackReviewFinalCapDelta(input.finalCapDelta) } : {}),
      ...(input.reviewRound ? { reviewRound: {
        ...input.reviewRound,
        ...(input.reviewRound.accountingVersion === undefined && accountingVersion
          ? { accountingVersion } : {}),
      } } : {}),
      ...(input.boundIssueSnapshotDigest ? { boundIssueSnapshotDigest: input.boundIssueSnapshotDigest } : {}),
      runnerPid: process.pid,
      createdAt: now,
      updatedAt: now,
      heartbeatAtUtc: now,
      sameKeyOrder,
      findings: [],
      deliveryOutcomes: {},
    };
    writeRecordUnlocked(storeRoot, record, true);
    return { created: true, reused: false, reason: 'created', run: record, storeRoot };
  });
}

function buildUpdatedPackReviewRun(
  existing: PackReviewRunRecord,
  fields: Partial<PackReviewRunRecord>,
  path: string,
  updatedAt: string,
): PackReviewRunRecord {
  const staleNoJudgmentTerminal = fields.failureReason?.startsWith('gpt_source_non_complete:') === true
    && hasPersistedPackReviewVerdict(existing);
  // Delivery writers frequently carry an entire map loaded before another
  // independent channel completed. Rebase every channel under the store lock,
  // including stale values for the *same* channel, not just disjoint keys.
  const mergedDeliveryOutcomes: PackReviewRunRecord['deliveryOutcomes'] = {
    ...existing.deliveryOutcomes,
  };
  for (const channel of Object.keys(fields.deliveryOutcomes ?? {}) as PackReviewDeliveryChannel[]) {
    const incoming = fields.deliveryOutcomes?.[channel];
    if (!incoming) continue;
    const current = existing.deliveryOutcomes[channel];
    const currentAt = current ? Date.parse(current.recordedAtUtc) : NaN;
    const incomingAt = Date.parse(incoming.recordedAtUtc);
    const sameKey = current?.idempotencyKey === incoming.idempotencyKey;
    // Timestamp precedence only applies to the *same* delivery attempt.
    // Different keys can legitimately replace an earlier pending projection
    // even when an injected or imported fixture has an older timestamp.
    const olderSnapshot = current && sameKey
      && Number.isFinite(currentAt) && Number.isFinite(incomingAt)
      && incomingAt < currentAt;
    // A stale in-flight claim cannot undo a proven submission, including
    // equal-clock writer races. A deliberate failed delivery correction with
    // its own evidence is not a stale 'escalated' claim.
    const submittedDowngrade = current && sameKey
      && (current.state === 'succeeded' || current.state === 'delivered')
      && incoming.state === 'escalated';
    // Credentialed same-run recovery owns the verdict projection even if an
    // unfinished writer's stale snapshot happens to have an equal timestamp.
    const obsoleteVerdictStatus = channel === 'requiredStatus'
      && current
      && hasPersistedPackReviewVerdict(existing)
      && current.idempotencyKey === `required-status:orchestrator-pack/pack-review:${existing.targetSha}`
      && incoming.idempotencyKey !== current.idempotencyKey;
    if (olderSnapshot || submittedDowngrade || obsoleteVerdictStatus) continue;
    mergedDeliveryOutcomes[channel] = incoming;
  }
  const verdictAlreadyCommitted = hasPersistedPackReviewVerdict(existing);
  // The pre-aggregate native verdict's severity may still be re-evaluated by
  // the established status writer. An authoritative committed terminal, or a
  // frozen GPT quorum, never grants that mutable pre-aggregate exception.
  // buildUpdatedPackReviewRun runs inside withStoreLock on the same root.
  // Reacquiring that directory lock via readPackReviewAuthority self-blocks
  // every update until the nested lock times out.
  const aggregateCommitted = readPackReviewAuthorityUnderHeldStoreLock(existing.prNumber, {
    storeRoot: dirname(dirname(path)),
  })?.terminal?.runId === existing.id;
  const allowPreAggregateSeverityUpdate = verdictAlreadyCommitted
    && !aggregateCommitted
    && existing.reviewRound === undefined
    && fields.findings !== undefined
    && fields.reviewVerdict === undefined
    && fields.findingCount === undefined
    && fields.journalOutcome === undefined;
  const candidate: Record<string, unknown> = {
    ...existing,
    ...fields,
    ...(verdictAlreadyCommitted ? {
      reviewVerdict: existing.reviewVerdict,
      findingCount: existing.findingCount,
      findings: allowPreAggregateSeverityUpdate ? fields.findings : existing.findings,
      journalOutcome: existing.journalOutcome,
    } : {}),
    ...(staleNoJudgmentTerminal ? {
      status: existing.status,
      latestRunStatus: existing.latestRunStatus,
      failureReason: existing.failureReason,
      completedAtUtc: existing.completedAtUtc,
      exitCode: existing.exitCode,
    } : {}),
    // Delivery writers may have independently loaded stale whole-record maps.
    // Rebase each supplied channel on the most recent record under this lock.
    deliveryOutcomes: mergedDeliveryOutcomes,
    automaticBudgetDisposition: existing.automaticBudgetDisposition,
    sameKeyOrder: existing.sameKeyOrder,
    id: existing.id,
    runId: existing.runId,
    key: existing.key,
    prNumber: existing.prNumber,
    targetSha: existing.targetSha,
    headSha: existing.headSha,
    canonicalRepository: existing.canonicalRepository ?? fields.canonicalRepository,
    accountingVersion: existing.accountingVersion ?? fields.accountingVersion,
    reviewCycleId: existing.reviewCycleId ?? fields.reviewCycleId,
    logicalRoundOrdinal: existing.logicalRoundOrdinal ?? fields.logicalRoundOrdinal,
    logicalRoundCap: existing.logicalRoundCap ?? fields.logicalRoundCap,
    boundIssueSnapshotDigest: existing.boundIssueSnapshotDigest ?? fields.boundIssueSnapshotDigest,
    finalCapDelta: existing.finalCapDelta,
    schemaVersion: 1,
    updatedAt,
    heartbeatAtUtc: PACK_REVIEW_ACTIVE_STATUSES.has(String(fields.status ?? existing.status))
      ? updatedAt
      : String(fields.heartbeatAtUtc ?? existing.heartbeatAtUtc),
  };
  if (existing.reviewRound) {
    if (candidate.reviewRound === undefined || candidate.reviewRound === null) {
      throw new Error(`corrupt pack review run record at ${path}: frozen reviewRound cannot be removed`);
    }
    candidate.reviewRound = mergeFrozenGptRound(
      existing.reviewRound,
      normalizePackReviewGptRoundRecord(candidate.reviewRound, path),
      path,
      aggregateCommitted,
    );
  } else if (candidate.reviewRound !== undefined && candidate.reviewRound !== null) {
    candidate.reviewRound = normalizePackReviewGptRoundRecord(candidate.reviewRound, path);
  }
  const parsed = parseRecord(candidate, path);
  return parsed;
}

export function updatePackReviewRun(
  runId: string,
  fields: Partial<PackReviewRunRecord>,
  options: PackReviewStoreOptions = {},
): PackReviewRunRecord {
  const storeRoot = resolvePackReviewRunStoreRoot(options);
  return withStoreLock(storeRoot, () => {
    const path = recordPath(storeRoot, runId);
    if (!existsSync(path)) throw new Error(`pack review run not found: ${runId}`);
    const existing = parseRecord(JSON.parse(readFileSync(path, 'utf8')), path);
    const updatedAt = (options.now ?? new Date()).toISOString();
    const next = buildUpdatedPackReviewRun(existing, fields, path, updatedAt);
    writeRecordUnlocked(storeRoot, next);
    return next;
  });
}

export function updatePackReviewRunIf(
  runId: string,
  predicate: (records: readonly PackReviewRunRecord[]) => boolean,
  fields: Partial<PackReviewRunRecord> | ((existing: PackReviewRunRecord) => Partial<PackReviewRunRecord>),
  options: PackReviewStoreOptions = {},
): PackReviewRunRecord | null {
  const storeRoot = resolvePackReviewRunStoreRoot(options);
  return withStoreLock(storeRoot, () => {
    const records = readRecordsUnlocked(storeRoot);
    if (!predicate(records)) return null;
    const path = recordPath(storeRoot, runId);
    if (!existsSync(path)) throw new Error(`pack review run not found: ${runId}`);
    const existing = parseRecord(JSON.parse(readFileSync(path, 'utf8')), path);
    const updatedAt = (options.now ?? new Date()).toISOString();
    const nextFields = typeof fields === 'function' ? fields(existing) : fields;
    const next = buildUpdatedPackReviewRun(existing, nextFields, path, updatedAt);
    writeRecordUnlocked(storeRoot, next);
    return next;
  });
}

function onePhysicalKnownNotFixingField(value: unknown, limit: number): string {
  return String(value ?? '').replace(/[|\r\n\t\x00-\x1f\x7f]/g, ' ')
    .replace(/\s+/g, ' ').trim().slice(0, limit);
}

/**
 * Append one line per arbiter `not-fixing` occurrence of a persisted run to the
 * per-project known-not-fixing.md (Issue #2892). Idempotent per
 * `runId slot=<slotId>:<index>`; a failure is returned, never thrown. This
 * never touches review-todo.md.
 */
export function appendPackReviewKnownNotFixing(
  runId: string,
  options: PackReviewStoreOptions = {},
): { appended: number; skipped: number; error?: string; path?: string } {
  try {
    const storeRoot = resolvePackReviewRunStoreRoot(options);
    return withStoreLock(storeRoot, () => {
      const path = recordPath(storeRoot, runId);
      if (!existsSync(path)) return { appended: 0, skipped: 0, error: 'run_missing' };
      const run = parseRecord(JSON.parse(readFileSync(path, 'utf8')), path);
      const arbiter = run.gptArbiter;
      if (!arbiter || !arbiter.decisions.some((entry) => entry.decision === 'not-fixing')) {
        return { appended: 0, skipped: 0 };
      }
      const project = normalizePackReviewProjectId(run.projectId);
      if (project !== run.projectId) return { appended: 0, skipped: 0, error: 'project_identity_untrusted' };
      const gptFindings = run.findings.filter((finding) => !isArbiterSourceFinding(finding));
      const downgraded = arbiterOccurrences(gptFindings as ArbiterUnionFinding[])
        .filter((entry) => isArbiterNotFixingFinding(entry.finding));
      const home = process.env.HOME || homedir();
      const target = join(home, '.local', 'state', 'orchestrator-session', project, 'known-not-fixing.md');
      let appended = 0;
      let skipped = 0;
      try {
        mkdirSync(dirname(target), { recursive: true });
        if (existsSync(target) && !lstatSync(target).isFile()) {
          return { appended, skipped, error: 'known_not_fixing_target_not_regular_file', path: target };
        }
        let existing = existsSync(target) ? readFileSync(target, 'utf8') : '';
        for (const { slotId, index, finding } of downgraded) {
          const identity = `runId=${run.id} slot=${slotId}:${index}`;
          if (existing.split('\n').some((line) => line.includes(` | ${identity} | `))) { skipped += 1; continue; }
          const date = (options.now ?? new Date()).toISOString().slice(0, 10);
          const line = [
            date,
            `repo=${onePhysicalKnownNotFixingField(run.canonicalRepository, 120)}`,
            `PR=#${run.prNumber}`,
            `head=${run.targetSha}`,
            identity,
            `title=${onePhysicalKnownNotFixingField(finding.title ?? finding.code, 180)}`,
            `reason=${onePhysicalKnownNotFixingField(finding.arbiterReason, 400)}`,
          ].join(' | ') + '\n';
          appendFileSync(target, line, 'utf8');
          existing += line;
          appended += 1;
        }
        return { appended, skipped, path: target };
      } catch (error) {
        return { appended, skipped, error: describePackReviewError(error), path: target };
      }
    });
  } catch (error) {
    return { appended: 0, skipped: 0, error: describePackReviewError(error) };
  }
}

export function heartbeatPackReviewRun(runId: string, options: PackReviewStoreOptions = {}): PackReviewRunRecord {
  return updatePackReviewRun(runId, { runnerPid: process.pid }, options);
}

export function setPackReviewRunTerminal(
  runId: string,
  status: Extract<PackReviewRunStatus, 'up_to_date' | 'commented' | 'changes_requested' | 'failed' | 'timed_out' | 'cancelled'>,
  fields: Partial<PackReviewRunRecord> = {},
  options: PackReviewStoreOptions = {},
): PackReviewRunRecord {
  if (!PACK_REVIEW_TERMINAL_STATUSES.has(status)) throw new Error(`invalid terminal review status '${status}'`);
  const verdictTerminal = PACK_REVIEW_VERDICT_TERMINAL_STATUSES.has(status);
  return updatePackReviewRun(runId, {
    ...fields,
    ...(verdictTerminal ? { failureReason: undefined, stale: undefined } : {}),
    status,
    latestRunStatus: status,
    completedAtUtc: (options.now ?? new Date()).toISOString(),
  }, options);
}
