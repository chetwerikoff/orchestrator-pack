import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, readdirSync } from 'node:fs';
import { renameSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';

export const PACK_REVIEW_AUTHORITY_SCHEMA_VERSION = 1;
export const PACK_REVIEW_TERMINAL_CONTRACT_VERSION = 2;
export const PACK_REVIEW_CAP_MAP_VERSION = 'issue-1063-1-2-4';
export const PACK_REVIEW_LOGICAL_CAP_MAP_VERSION = 'issue-1826-logical-rounds-1-1-2';
export const PACK_REVIEW_TIERED_SOURCE_ACCOUNTING_VERSION = 'issue-2761-tiered-sources-1-2-3';
export const PACK_REVIEW_TWO_SOURCE_ACCOUNTING_VERSION = 'issue-2960-gpt-sources-2-2-2';
export const PACK_REVIEW_DISTINCT_HEAD_CAP_MAP_VERSION = PACK_REVIEW_CAP_MAP_VERSION;
export const PACK_REVIEW_LEGACY_CAP_MAP_VERSION = 'legacy-frozen';
export const PACK_REVIEW_CAPS = Object.freeze({ T1: 1, T2: 2, T3: 4 });
export const PACK_REVIEW_LOGICAL_CAPS = Object.freeze({ T1: 1, T2: 1, T3: 2 });
export const PACK_REVIEW_DISTINCT_HEAD_CAPS = PACK_REVIEW_CAPS;
export const PACK_REVIEW_GPT_SOURCE_ADMISSION_INTERVAL_MS = 30_000;
export const PACK_REVIEW_AUTHORITY_PHASES = Object.freeze([
  'head_observed',
  'claim_acquired',
  'review_or_bundle_staged',
  'terminal_and_cap_committed',
  'evidence_selected',
  'triage_committed',
  'external_published',
] as const);

export type PackReviewTier = keyof typeof PACK_REVIEW_CAPS;
export type PackReviewAuthorityPhase = (typeof PACK_REVIEW_AUTHORITY_PHASES)[number];
export type PackReviewAutomaticBudgetDisposition = 'consume' | 'non_consuming_explicit';
export type SmokeOrderingStatus = 'started' | 'passed' | 'failed';
export type SmokeOrderingFailureKind = 'finding' | 'retryable' | 'aborted';

interface SmokeOrderingOwnerFields {
  attemptId?: string;
  supervisorPid?: number;
  runId?: string;
}

export interface PackReviewSmokeOrdering {
  workerOwned?: SmokeOrderingOwnerFields & {
    headSha: string;
    status: SmokeOrderingStatus;
    updatedAtUtc: string;
    failureKind?: SmokeOrderingFailureKind;
  };
  reviewSettledHeadSha?: string;
  independent?: SmokeOrderingOwnerFields & {
    startedEver: boolean;
    headSha: string;
    status: SmokeOrderingStatus;
    updatedAtUtc: string;
    failureKind?: SmokeOrderingFailureKind;
    failureHeadSha?: string;
  };
}

export function selectPackReviewGptSourceCardinality(input: {
  reviewer: string;
  tier: PackReviewTier;
  roundOrdinal: number;
  accountingVersion?: string;
}): number {
  if (input.reviewer.trim().toLowerCase() !== 'gpt') return 1;
  if (!Number.isInteger(input.roundOrdinal) || input.roundOrdinal <= 0) {
    throw new PackReviewAuthorityError('cap_state_invalid', 'roundOrdinal must be a positive integer');
  }
  if (input.accountingVersion === PACK_REVIEW_TWO_SOURCE_ACCOUNTING_VERSION) {
    // Cardinality is not admission: the actual frozen logical cap is enforced
    // by cycle/runner admission and persisted round validation independently.
    return input.roundOrdinal === 1 || input.tier === 'T3' ? 2 : 1;
  }
  if (input.accountingVersion === PACK_REVIEW_TIERED_SOURCE_ACCOUNTING_VERSION) {
    if (input.roundOrdinal > PACK_REVIEW_LOGICAL_CAPS[input.tier]) {
      throw new PackReviewAuthorityError('cap_state_invalid', 'tiered source round ordinal exceeds logical tier cap');
    }
    return input.tier === 'T1' ? 1 : input.tier === 'T2' ? 2 : 3;
  }
  if (input.accountingVersion === PACK_REVIEW_LOGICAL_CAP_MAP_VERSION) {
    if (input.roundOrdinal > PACK_REVIEW_LOGICAL_CAPS[input.tier]) {
      throw new PackReviewAuthorityError('cap_state_invalid', 'historical source round ordinal exceeds logical tier cap');
    }
    return 3;
  }
  if (input.accountingVersion !== undefined
      && input.accountingVersion !== PACK_REVIEW_CAP_MAP_VERSION
      && input.accountingVersion !== PACK_REVIEW_DISTINCT_HEAD_CAP_MAP_VERSION
      && input.accountingVersion !== PACK_REVIEW_LEGACY_CAP_MAP_VERSION) {
    throw new PackReviewAuthorityError('cap_state_invalid', 'unknown GPT source accounting version');
  }
  // Prelogical records retain the original distinct-head source selection.
  return input.roundOrdinal === 1 || input.tier === 'T3' ? 3 : 1;
}
export type PackReviewCycleState =
  | 'open'
  | 'open_findings'
  | 'at_cap_open_findings'
  | 'at_cap_continuation_required'
  | 'closed';

export type PackReviewTerminalSource =
  | 'normal'
  | 'conflict_free_carryover'
  | 'merge_composite';

export interface PackReviewTerminalV2 {
  schemaVersion: 1;
  terminalContractVersion: 2;
  terminalSource: PackReviewTerminalSource;
  automaticBudgetDisposition?: PackReviewAutomaticBudgetDisposition;
  runId: string;
  targetSha: string;
  logicalRoundOrdinal?: number;
  reviewVerdict: 'clean' | 'findings';
  findingCount: number;
  findingsDigest: string;
  deliveryDigest?: string;
  sourceCleanRunId?: string;
  sourceHeadSha?: string;
  mergeBaseSha?: string;
  mainSha?: string;
  orderedParentShas?: [string, string];
  replayDigest?: string;
  bundleDigest?: string;
  helperVersion?: string;
  focusedResolutionRunId?: string;
  focusedResolutionVerdict?: 'clean';
}

export interface PackReviewBodyAmendmentOrigin {
  originalTerminalRunId: string;
  originalCycleId: string;
  previousCycleId: string;
  previousTerminalRunId: string;
  closingIssueNumber: number;
  reviewedBodyDigest: string;
  amendedBodyDigest: string;
  /** Parsed behavior contract of the active cycle; optional for historical v1 records. */
  behaviorCriteria?: string;
  /** Historical digest census, not replay/admission authority. */
  previouslyAdmittedBodyDigests: string[];
}

export interface PackReviewCycle {
  cycleId: string;
  amendmentOrigin?: PackReviewBodyAmendmentOrigin;
  state: PackReviewCycleState;
  frozenTier: PackReviewTier;
  frozenCap: number;
  capMapVersion:
    | typeof PACK_REVIEW_CAP_MAP_VERSION
    | typeof PACK_REVIEW_LOGICAL_CAP_MAP_VERSION
    | typeof PACK_REVIEW_DISTINCT_HEAD_CAP_MAP_VERSION
    | typeof PACK_REVIEW_LEGACY_CAP_MAP_VERSION;
  /** Missing on pre-#2960 cycles; their persisted run policy remains authoritative. */
  gptSourceAccountingVersion?: typeof PACK_REVIEW_TWO_SOURCE_ACCOUNTING_VERSION;
  frozenMapOrigin?: 'persisted-open-cycle';
  openedAtUtc: string;
  closedAtUtc?: string;
  consumedHeadShas: string[];
  consumedRoundOrdinals?: number[];
  atCapHash?: string;
  reviewStageComplete?: boolean;
  reviewStageCompletedAtUtc?: string;
  settlementKind?: 'same_head_issue_resolution' | 'rewritten_head' | 'delta_review';
  reviewStartConsumed?: boolean;
  resetProvenance?: PackReviewResetProvenance;
}

export interface PackReviewResetProvenance {
  priorCycleId: string;
  priorAtCapHash?: string;
  actor: string;
  reason: string;
  timestampUtc: string;
  nonce: string;
}

export interface PackReviewEvidenceSelection {
  expectedEvidenceKey: string;
  selectedEvidenceId: string;
  selectedEvidenceDigest: string;
  selectedAtUtc: string;
}

export interface PackReviewTriageState {
  verdict: 'BLOCK' | 'PENDING_ARCHITECT' | 'PENDING_OPERATOR' | 'DEFER';
  source: 'automatic' | 'architect';
  findingSnapshotDigest: string;
  actor?: string;
  tokenDigest?: string;
  committedAtUtc: string;
}

export interface PackReviewPublicationState {
  headSha: string;
  terminalRunId: string;
  status: 'pending' | 'succeeded' | 'failed' | 'superseded';
  publicationDigest: string;
  recordedAtUtc: string;
}

export interface PackReviewAuthorityDocument {
  schemaVersion: 1;
  prNumber: number;
  transitionSeq: number;
  phase: PackReviewAuthorityPhase;
  currentHeadSha: string;
  updatedAtUtc: string;
  authorityConflict?: {
    key: string;
    existingDigest: string;
    attemptedDigest: string;
    recordedAtUtc: string;
  };
  terminal?: {
    runId: string;
    digest: string;
    targetSha: string;
    logicalRoundOrdinal?: number;
    reviewVerdict: 'clean' | 'findings';
    terminalSource: PackReviewTerminalSource;
    automaticBudgetDisposition?: PackReviewAutomaticBudgetDisposition;
    reviewStatus?: string;
  };
  cycle: PackReviewCycle | null;
  evidence?: PackReviewEvidenceSelection;
  triage?: PackReviewTriageState;
  publication?: PackReviewPublicationState;
  smokeOrdering?: PackReviewSmokeOrdering;
}

export interface PackReviewAuthorityOptions {
  storeRoot: string;
  now?: Date;
  lockAttempts?: number;
  lockWaitMs?: number;
}

export interface PackReviewStartConsumptionRecord {
  id?: unknown;
  runId?: unknown;
  prNumber: number;
  targetSha?: unknown;
  headSha?: unknown;
  status?: unknown;
  automaticBudgetDisposition?: unknown;
  stale?: unknown;
  createdAt?: unknown;
  failureReason?: unknown;
}

export class PackReviewAuthorityError extends Error {
  readonly code: string;

  constructor(code: string, detail: string) {
    super(`${code}: ${detail}`);
    this.code = code;
    this.name = 'PackReviewAuthorityError';
  }
}

function sleepSync(milliseconds: number): void {
  const cell = new Int32Array(new SharedArrayBuffer(4));
  Atomics.wait(cell, 0, 0, milliseconds);
}

function nowIso(options: PackReviewAuthorityOptions): string {
  return (options.now ?? new Date()).toISOString();
}

function normalizeSha(value: unknown, label = 'headSha'): string {
  const sha = String(value ?? '').trim().toLowerCase();
  if (!/^[0-9a-f]{40}$/.test(sha)) {
    throw new PackReviewAuthorityError('authority_input_invalid', `${label} must be full 40-hex`);
  }
  return sha;
}

export function packReviewFindingsSatisfiedByStrictDescendant(input: {
  reviewedHeadSha: string;
  currentHeadSha: string;
  reviewedHeadIsAncestor: boolean;
}): boolean {
  const reviewedHeadSha = normalizeSha(input.reviewedHeadSha, 'reviewedHeadSha');
  const currentHeadSha = normalizeSha(input.currentHeadSha, 'currentHeadSha');
  return reviewedHeadSha !== currentHeadSha && input.reviewedHeadIsAncestor === true;
}

function positiveInteger(value: unknown, label: string): number {
  const parsed = Number(value);
  if (!Number.isInteger(parsed) || parsed <= 0) {
    throw new PackReviewAuthorityError('authority_input_invalid', `${label} must be positive integer`);
  }
  return parsed;
}

function nonEmpty(value: unknown, label: string): string {
  const text = String(value ?? '').trim();
  if (!text) throw new PackReviewAuthorityError('authority_input_invalid', `${label} is required`);
  return text;
}

function smokeOrderingOwnerFields(input: {
  attemptId?: string;
  supervisorPid?: number;
  runId?: string;
}): SmokeOrderingOwnerFields {
  const anyOwnerField = input.attemptId !== undefined
    || input.supervisorPid !== undefined
    || input.runId !== undefined;
  if (!anyOwnerField) return {};
  const attemptId = nonEmpty(input.attemptId, 'attemptId');
  const supervisorPid = positiveInteger(input.supervisorPid, 'supervisorPid');
  const runId = input.runId === undefined ? undefined : nonEmpty(input.runId, 'runId');
  if (runId && runId !== attemptId) {
    throw new PackReviewAuthorityError('authority_input_invalid', 'smoke ordering runId must equal attemptId');
  }
  return { attemptId, supervisorPid, ...(runId ? { runId } : {}) };
}

function validateSmokeOrderingOwnerFields(
  marker: SmokeOrderingOwnerFields,
  label: string,
): void {
  const anyOwnerField = marker.attemptId !== undefined
    || marker.supervisorPid !== undefined
    || marker.runId !== undefined;
  if (!anyOwnerField) return;
  const owner = smokeOrderingOwnerFields(marker);
  if (!owner.attemptId || !owner.supervisorPid) {
    throw new PackReviewAuthorityError('authority_schema_invalid', `${label} owner incomplete`);
  }
}

export function stableJson(value: unknown): string {
  // First apply JSON persistence semantics (toJSON, omitted object fields,
  // null array entries, and non-finite numbers). Only then sort object keys.
  // Sorting manually preserves the established lexical ordering of numeric
  // string keys used by hashes of already persisted JSON.
  const persisted = JSON.stringify(value);
  if (persisted === undefined) return persisted;
  const encode = (jsonValue: unknown): string => {
    if (Array.isArray(jsonValue)) return `[${jsonValue.map(encode).join(',')}]`;
    if (jsonValue && typeof jsonValue === 'object') {
      const record = jsonValue as Record<string, unknown>;
      return `{${Object.keys(record)
        .sort()
        .map((key) => `${JSON.stringify(key)}:${encode(record[key])}`)
        .join(',')}}`;
    }
    return JSON.stringify(jsonValue);
  };
  return encode(JSON.parse(persisted) as unknown);
}

export function sha256(value: string | Uint8Array): string {
  return createHash('sha256').update(value).digest('hex');
}

function storeRoot(options: PackReviewAuthorityOptions): string {
  return resolve(options.storeRoot);
}

function authorityDir(options: PackReviewAuthorityOptions): string {
  return join(storeRoot(options), 'authority');
}

function authorityPath(prNumber: number, options: PackReviewAuthorityOptions): string {
  return join(authorityDir(options), `pr-${positiveInteger(prNumber, 'prNumber')}.json`);
}

function immutableRoot(options: PackReviewAuthorityOptions): string {
  return join(storeRoot(options), 'immutable');
}

function lockPath(options: PackReviewAuthorityOptions): string {
  return join(storeRoot(options), '.store-lock');
}

function ensureStore(options: PackReviewAuthorityOptions): void {
  mkdirSync(authorityDir(options), { recursive: true });
  mkdirSync(immutableRoot(options), { recursive: true });
}

function processAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return error instanceof Error && 'code' in error
      && String((error as NodeJS.ErrnoException).code) === 'EPERM';
  }
}

function abandonedLock(path: string): boolean {
  try {
    const owner = JSON.parse(readFileSync(join(path, 'owner.json'), 'utf8')) as { pid?: number };
    if (Number.isInteger(owner.pid) && Number(owner.pid) > 0) return !processAlive(Number(owner.pid));
  } catch {
    // The owner file can be briefly absent while the creator writes it.
  }
  try {
    return Date.now() - statSync(path).mtimeMs > 30_000;
  } catch {
    return false;
  }
}

export function withPackReviewAuthorityLock<T>(
  options: PackReviewAuthorityOptions,
  action: () => T,
): T {
  ensureStore(options);
  const path = lockPath(options);
  const attempts = options.lockAttempts ?? 400;
  const waitMs = options.lockWaitMs ?? 25;
  let acquired = false;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      mkdirSync(path);
      writeFileSync(
        join(path, 'owner.json'),
        `${JSON.stringify({ pid: process.pid, nonce: randomUUID(), acquiredAtUtc: nowIso(options) })}\n`,
        'utf8',
      );
      acquired = true;
      break;
    } catch (error) {
      if (existsSync(path) && abandonedLock(path)) {
        rmSync(path, { recursive: true, force: true });
        continue;
      }
      if (attempt + 1 === attempts) {
        throw new PackReviewAuthorityError(
          'authority_lock_timeout',
          error instanceof Error ? error.message : String(error),
        );
      }
      sleepSync(waitMs);
    }
  }
  if (!acquired) throw new PackReviewAuthorityError('authority_lock_timeout', 'unreachable');
  try {
    return action();
  } finally {
    rmSync(path, { recursive: true, force: true });
  }
}

function atomicWriteJson(path: string, value: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  const temp = join(dirname(path), `.${randomUUID()}.tmp`);
  writeFileSync(temp, `${JSON.stringify(value)}\n`, { encoding: 'utf8', mode: 0o600 });
  try {
    renameSync(temp, path);
  } finally {
    rmSync(temp, { force: true });
  }
}

function phaseIndex(phase: PackReviewAuthorityPhase): number {
  const index = PACK_REVIEW_AUTHORITY_PHASES.indexOf(phase);
  if (index < 0) throw new PackReviewAuthorityError('authority_input_invalid', `unknown phase ${phase}`);
  return index;
}

function validateBudgetDisposition(value: unknown, label: string): PackReviewAutomaticBudgetDisposition {
  const disposition = value ?? 'consume';
  if (disposition !== 'consume' && disposition !== 'non_consuming_explicit') {
    throw new PackReviewAuthorityError('authority_schema_invalid', label);
  }
  return disposition;
}

function isLogicalRoundCycle(cycle: PackReviewCycle): boolean {
  return cycle.capMapVersion === PACK_REVIEW_LOGICAL_CAP_MAP_VERSION;
}

function cycleConsumedCount(cycle: PackReviewCycle): number {
  return isLogicalRoundCycle(cycle)
    ? (cycle.consumedRoundOrdinals?.length ?? 0)
    : cycle.consumedHeadShas.length;
}

function validateCycle(cycle: PackReviewCycle | null): void {
  if (!cycle) return;
  nonEmpty(cycle.cycleId, 'cycleId');
  if (!(cycle.frozenTier in PACK_REVIEW_CAPS)) {
    throw new PackReviewAuthorityError('cap_state_invalid', `unknown tier ${cycle.frozenTier}`);
  }
  positiveInteger(cycle.frozenCap, 'frozenCap');
  if (!Array.isArray(cycle.consumedHeadShas)) {
    throw new PackReviewAuthorityError('cap_state_invalid', 'consumedHeadShas must be array');
  }
  const normalized = cycle.consumedHeadShas.map((sha) => normalizeSha(sha, 'consumedHeadSha'));
  if (new Set(normalized).size !== normalized.length) {
    throw new PackReviewAuthorityError('cap_state_invalid', 'duplicate consumed head');
  }
  if (!['open', 'open_findings', 'at_cap_open_findings', 'at_cap_continuation_required', 'closed'].includes(cycle.state)) {
    throw new PackReviewAuthorityError('cap_state_invalid', `unknown cycle state ${cycle.state}`);
  }
  if (![PACK_REVIEW_CAP_MAP_VERSION, PACK_REVIEW_LOGICAL_CAP_MAP_VERSION, PACK_REVIEW_DISTINCT_HEAD_CAP_MAP_VERSION, PACK_REVIEW_LEGACY_CAP_MAP_VERSION]
      .includes(cycle.capMapVersion)) {
    throw new PackReviewAuthorityError('cap_state_invalid', `unknown cap map ${cycle.capMapVersion}`);
  }

  if (cycle.gptSourceAccountingVersion !== undefined
      && cycle.gptSourceAccountingVersion !== PACK_REVIEW_TWO_SOURCE_ACCOUNTING_VERSION) {
    throw new PackReviewAuthorityError('cap_state_invalid', 'unknown cycle GPT source accounting version');
  }
  let consumedCount: number;
  if (cycle.capMapVersion === PACK_REVIEW_LOGICAL_CAP_MAP_VERSION) {
    if (cycle.frozenCap !== (cycle.amendmentOrigin ? 1 : PACK_REVIEW_LOGICAL_CAPS[cycle.frozenTier])
        || cycle.frozenMapOrigin !== undefined) {
      throw new PackReviewAuthorityError('cap_state_invalid', 'current-map cycle has mismatched discriminator');
    }
    if (cycle.amendmentOrigin) {
      const origin = cycle.amendmentOrigin;
      nonEmpty(origin.originalTerminalRunId, 'amendment originalTerminalRunId');
      nonEmpty(origin.originalCycleId, 'amendment originalCycleId');
      nonEmpty(origin.previousCycleId, 'amendment previousCycleId');
      nonEmpty(origin.previousTerminalRunId, 'amendment previousTerminalRunId');
      positiveInteger(origin.closingIssueNumber, 'amendment closingIssueNumber');
      for (const digest of [origin.reviewedBodyDigest, origin.amendedBodyDigest, ...(origin.previouslyAdmittedBodyDigests ?? [])]) {
        if (!/^sha256:[0-9a-f]{64}$/.test(digest)) {
          throw new PackReviewAuthorityError('cap_state_invalid', 'amendment digest is invalid');
        }
      }
      if (origin.behaviorCriteria !== undefined
          && (typeof origin.behaviorCriteria !== 'string' || !origin.behaviorCriteria.trim())) {
        throw new PackReviewAuthorityError('cap_state_invalid', 'amendment behavior criteria invalid');
      }
      if (!Array.isArray(origin.previouslyAdmittedBodyDigests)
          || new Set(origin.previouslyAdmittedBodyDigests).size !== origin.previouslyAdmittedBodyDigests.length
          || !origin.previouslyAdmittedBodyDigests.includes(origin.reviewedBodyDigest)
          || cycle.resetProvenance !== undefined) {
        throw new PackReviewAuthorityError('cap_state_invalid', 'amendment origin/replay invalid');
      }
    }
    if (!Array.isArray(cycle.consumedRoundOrdinals)) {
      throw new PackReviewAuthorityError('cap_state_invalid', 'logical-round cycle lacks consumedRoundOrdinals');
    }
    const rounds = cycle.consumedRoundOrdinals.map((value) => positiveInteger(value, 'consumedRoundOrdinal'));
    if (new Set(rounds).size !== rounds.length) {
      throw new PackReviewAuthorityError('cap_state_invalid', 'duplicate consumed logical round');
    }
    for (let index = 0; index < rounds.length; index += 1) {
      if (rounds[index] !== index + 1) {
        throw new PackReviewAuthorityError('cap_state_invalid', 'logical rounds must be contiguous from ordinal 1');
      }
    }
    consumedCount = rounds.length;
  } else {
    if (cycle.consumedRoundOrdinals !== undefined || cycle.amendmentOrigin !== undefined) {
      throw new PackReviewAuthorityError('cap_state_invalid', 'legacy cycle cannot carry logical-round accounting');
    }
    if (cycle.capMapVersion === PACK_REVIEW_DISTINCT_HEAD_CAP_MAP_VERSION) {
      if (cycle.frozenCap !== PACK_REVIEW_DISTINCT_HEAD_CAPS[cycle.frozenTier] || cycle.frozenMapOrigin !== undefined) {
        throw new PackReviewAuthorityError('cap_state_invalid', 'distinct-head cycle has mismatched discriminator');
      }
    } else if (cycle.frozenMapOrigin !== 'persisted-open-cycle') {
      throw new PackReviewAuthorityError('cap_state_invalid', 'legacy cycle lacks persisted origin');
    }
    consumedCount = normalized.length;
  }

  if (consumedCount > cycle.frozenCap) {
    throw new PackReviewAuthorityError('cap_state_invalid', 'consumed review units exceed frozen cap');
  }
  if (cycle.reviewStageComplete === true && !cycle.reviewStageCompletedAtUtc) {
    throw new PackReviewAuthorityError('cap_state_invalid', 'completed review stage lacks timestamp');
  }
  if (cycle.reviewStageComplete !== true && cycle.reviewStageCompletedAtUtc !== undefined) {
    throw new PackReviewAuthorityError('cap_state_invalid', 'incomplete review stage carries completion timestamp');
  }
  const atCap = consumedCount === cycle.frozenCap;
  const preCapFindings = cycle.state === 'open_findings';
  const atCapState = cycle.state === 'at_cap_open_findings' || cycle.state === 'at_cap_continuation_required';
  if (preCapFindings && (
    !isLogicalRoundCycle(cycle)
    || atCap
    || !cycle.atCapHash
    || !/^[0-9a-f]{64}$/.test(cycle.atCapHash)
  )) {
    throw new PackReviewAuthorityError('cap_state_invalid', 'open-findings cycle lacks a pre-cap finding checkpoint');
  }
  if (atCapState && (!atCap || !cycle.atCapHash || !/^[0-9a-f]{64}$/.test(cycle.atCapHash))) {
    throw new PackReviewAuthorityError('cap_state_invalid', 'at-cap cycle lacks full consumption/hash');
  }
  if (!preCapFindings && !atCapState && cycle.atCapHash !== undefined) {
    throw new PackReviewAuthorityError('cap_state_invalid', 'cycle carries finding checkpoint outside a finding state');
  }
}

function validateAuthority(document: PackReviewAuthorityDocument): void {
  if (document.schemaVersion !== 1) {
    throw new PackReviewAuthorityError('authority_schema_invalid', String(document.schemaVersion));
  }
  positiveInteger(document.prNumber, 'prNumber');
  if (!Number.isInteger(document.transitionSeq) || document.transitionSeq < 0) {
    throw new PackReviewAuthorityError('authority_schema_invalid', 'transitionSeq');
  }
  normalizeSha(document.currentHeadSha, 'currentHeadSha');
  phaseIndex(document.phase);
  validateCycle(document.cycle);
  if (document.terminal) {
    normalizeSha(document.terminal.targetSha, 'terminal.targetSha');
    nonEmpty(document.terminal.runId, 'terminal.runId');
    nonEmpty(document.terminal.digest, 'terminal.digest');
    validateBudgetDisposition(document.terminal.automaticBudgetDisposition, 'terminal.automaticBudgetDisposition');
  }
  if (document.smokeOrdering) {
    const ordering = document.smokeOrdering;
    if (ordering.workerOwned) {
      normalizeSha(ordering.workerOwned.headSha, 'smokeOrdering.workerOwned.headSha');
      if (!['started', 'passed', 'failed'].includes(ordering.workerOwned.status)) {
        throw new PackReviewAuthorityError('authority_schema_invalid', 'smokeOrdering.workerOwned.status');
      }
      nonEmpty(ordering.workerOwned.updatedAtUtc, 'smokeOrdering.workerOwned.updatedAtUtc');
      validateSmokeOrderingOwnerFields(ordering.workerOwned, 'smokeOrdering.workerOwned');
      if (ordering.workerOwned.failureKind !== undefined
          && !['finding', 'retryable', 'aborted'].includes(ordering.workerOwned.failureKind)) {
        throw new PackReviewAuthorityError('authority_schema_invalid', 'smokeOrdering.workerOwned.failureKind');
      }
    }
    if (ordering.reviewSettledHeadSha) {
      normalizeSha(ordering.reviewSettledHeadSha, 'smokeOrdering.reviewSettledHeadSha');
    }
    if (ordering.independent) {
      normalizeSha(ordering.independent.headSha, 'smokeOrdering.independent.headSha');
      if (ordering.independent.startedEver !== true) {
        throw new PackReviewAuthorityError('authority_schema_invalid', 'smokeOrdering.independent.startedEver');
      }
      if (!['started', 'passed', 'failed'].includes(ordering.independent.status)) {
        throw new PackReviewAuthorityError('authority_schema_invalid', 'smokeOrdering.independent.status');
      }
      nonEmpty(ordering.independent.updatedAtUtc, 'smokeOrdering.independent.updatedAtUtc');
      validateSmokeOrderingOwnerFields(ordering.independent, 'smokeOrdering.independent');
      if (ordering.independent.failureKind !== undefined
          && !['finding', 'retryable', 'aborted'].includes(ordering.independent.failureKind)) {
        throw new PackReviewAuthorityError('authority_schema_invalid', 'smokeOrdering.independent.failureKind');
      }
    }
  }
}

function readAuthorityUnlocked(
  prNumber: number,
  options: PackReviewAuthorityOptions,
): PackReviewAuthorityDocument | null {
  const path = authorityPath(prNumber, options);
  if (!existsSync(path)) return null;
  let parsed: PackReviewAuthorityDocument;
  try {
    parsed = JSON.parse(readFileSync(path, 'utf8')) as PackReviewAuthorityDocument;
  } catch (error) {
    throw new PackReviewAuthorityError(
      'authority_document_corrupt',
      error instanceof Error ? error.message : String(error),
    );
  }
  validateAuthority(parsed);
  return parsed;
}

export function readPackReviewAuthority(
  prNumber: number,
  options: PackReviewAuthorityOptions,
): PackReviewAuthorityDocument | null {
  return withPackReviewAuthorityLock(options, () => readAuthorityUnlocked(prNumber, options));
}

/**
 * The run store and authority use the same non-reentrant .store-lock.
 * Only call this while the caller already holds that lock for options.storeRoot;
 * never acquire it again from inside a run-store mutation. The existing
 * readAuthorityUnlocked performs the full authority validation.
 */
export function readPackReviewAuthorityUnderHeldStoreLock(
  prNumber: number,
  options: PackReviewAuthorityOptions,
): PackReviewAuthorityDocument | null {
  return readAuthorityUnlocked(prNumber, options);
}

export function createNewPackReviewCycle(
  tier: PackReviewTier,
  options: Pick<PackReviewAuthorityOptions, 'now'> & {
    capMapVersion?: typeof PACK_REVIEW_CAP_MAP_VERSION | typeof PACK_REVIEW_LOGICAL_CAP_MAP_VERSION;
    amendmentOrigin?: PackReviewBodyAmendmentOrigin;
  } = {},
  resetProvenance?: PackReviewResetProvenance,
): PackReviewCycle {
  if (!(tier in PACK_REVIEW_CAPS)) {
    throw new PackReviewAuthorityError('cap_state_invalid', `unknown tier ${tier}`);
  }
  const capMapVersion = options.capMapVersion ?? PACK_REVIEW_CAP_MAP_VERSION;
  const logicalAccounting = capMapVersion === PACK_REVIEW_LOGICAL_CAP_MAP_VERSION;
  if (options.amendmentOrigin && (!logicalAccounting || resetProvenance)) {
    throw new PackReviewAuthorityError('cap_state_invalid', 'amendment requires an unreset logical cycle');
  }
  return {
    ...(options.amendmentOrigin ? { amendmentOrigin: options.amendmentOrigin } : {}),
    cycleId: `cycle-${randomUUID().replaceAll('-', '')}`,
    state: 'open',
    frozenTier: tier,
    frozenCap: options.amendmentOrigin ? 1
      : logicalAccounting ? PACK_REVIEW_LOGICAL_CAPS[tier] : PACK_REVIEW_CAPS[tier],
    capMapVersion,
    openedAtUtc: (options.now ?? new Date()).toISOString(),
    consumedHeadShas: [],
    ...(logicalAccounting ? {
      consumedRoundOrdinals: [],
      gptSourceAccountingVersion: PACK_REVIEW_TWO_SOURCE_ACCOUNTING_VERSION,
    } : {}),
    resetProvenance,
  };
}

/**
 * One durable continuation under the existing PR authority lock. An Issue-body
 * amendment does not mutate the original final-cap terminal/cycle or require
 * an audited reset. It consumes its own ordinary, capped logical round.
 */
export function beginPackReviewBodyAmendmentContinuation(input: {
  prNumber: number;
  expectedTransitionSeq: number;
  headSha: string;
  closingIssueNumber: number;
  priorTerminalRunId: string;
  reviewedBodyDigest: string;
  amendedBodyDigest: string;
  reviewedBehaviorCriteria?: string;
  amendedBehaviorCriteria?: string;
  /** Existing run census read under the shared authority lock. */
  unstartedAmendmentIsEmpty?: () => boolean;
  options: PackReviewAuthorityOptions;
}): PackReviewAuthorityDocument {
  const headSha = normalizeSha(input.headSha);
  if (input.reviewedBodyDigest === input.amendedBodyDigest) {
    throw new PackReviewAuthorityError('amendment_not_changed', 'Issue body digest unchanged');
  }
  return commitPackReviewAuthorityTransition({
    prNumber: input.prNumber,
    expectedTransitionSeq: input.expectedTransitionSeq,
    nextPhase: 'head_observed',
    options: input.options,
    mutate(current) {
      const previous = current.cycle;
      const old = previous?.amendmentOrigin;
      const unused = Boolean(old && previous?.state === 'open'
        && current.phase === 'head_observed' && !current.terminal
        && cycleConsumedCount(previous!) === 0
        && old.previousTerminalRunId === input.priorTerminalRunId
        && input.unstartedAmendmentIsEmpty?.());
      if (current.currentHeadSha !== headSha
          || !previous || !isLogicalRoundCycle(previous)
          || (!unused && (!['closed', 'at_cap_open_findings', 'at_cap_continuation_required'].includes(previous.state)
            || cycleConsumedCount(previous) !== previous.frozenCap
            || !current.terminal
            || (current.terminal.reviewVerdict !== 'findings'
              && !(current.terminal.reviewVerdict === 'clean' && previous.reviewStageComplete === true))
            || current.terminal.runId !== input.priorTerminalRunId))) {
        throw new PackReviewAuthorityError('amendment_authority_unverified',
          'exact final-cap terminal or unstarted amendment/head/cycle not eligible');
      }
      if (old && (old.closingIssueNumber !== input.closingIssueNumber
          || (old.behaviorCriteria !== undefined
            ? old.behaviorCriteria !== input.reviewedBehaviorCriteria
            : old.amendedBodyDigest !== input.reviewedBodyDigest))) {
        throw new PackReviewAuthorityError('amendment_serial_order_invalid',
          'prior amendment body or closing Issue changed');
      }
      const previouslyAdmittedBodyDigests = [...new Set([
        ...(old?.previouslyAdmittedBodyDigests ?? []), input.reviewedBodyDigest,
      ])];
      current.cycle = createNewPackReviewCycle(previous.frozenTier, {
        now: input.options.now,
        capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
        amendmentOrigin: {
          originalCycleId: old?.originalCycleId ?? previous.cycleId,
          originalTerminalRunId: old?.originalTerminalRunId ?? input.priorTerminalRunId,
          previousCycleId: previous.cycleId,
          previousTerminalRunId: input.priorTerminalRunId,
          closingIssueNumber: input.closingIssueNumber,
          reviewedBodyDigest: input.reviewedBodyDigest,
          amendedBodyDigest: input.amendedBodyDigest,
          ...(input.amendedBehaviorCriteria ? { behaviorCriteria: input.amendedBehaviorCriteria } : {}),
          previouslyAdmittedBodyDigests,
        },
      });
      current.terminal = undefined;
      current.evidence = undefined;
      current.triage = undefined;
      current.publication = undefined;
      return current;
    },
  });
}

export function retainPersistedOpenCycle(raw: unknown): PackReviewCycle {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new PackReviewAuthorityError('cap_state_invalid', 'persisted open cycle is missing');
  }
  const input = raw as Partial<PackReviewCycle>;
  const cycle: PackReviewCycle = {
    cycleId: nonEmpty(input.cycleId, 'cycleId'),
    state: input.state ?? 'open',
    frozenTier: String(input.frozenTier ?? '') as PackReviewTier,
    frozenCap: positiveInteger(input.frozenCap, 'frozenCap'),
    capMapVersion: PACK_REVIEW_LEGACY_CAP_MAP_VERSION,
    frozenMapOrigin: 'persisted-open-cycle',
    openedAtUtc: nonEmpty(input.openedAtUtc, 'openedAtUtc'),
    closedAtUtc: input.closedAtUtc,
    consumedHeadShas: Array.isArray(input.consumedHeadShas)
      ? input.consumedHeadShas.map((sha) => normalizeSha(sha, 'consumedHeadSha'))
      : [],
    atCapHash: input.atCapHash,
    reviewStageComplete: input.reviewStageComplete === true ? true : undefined,
    reviewStageCompletedAtUtc: input.reviewStageComplete === true
      ? nonEmpty(input.reviewStageCompletedAtUtc, 'reviewStageCompletedAtUtc')
      : undefined,
    resetProvenance: input.resetProvenance,
  };
  validateCycle(cycle);
  return cycle;
}

export function createInitialPackReviewAuthority(input: {
  prNumber: number;
  headSha: string;
  tier: PackReviewTier;
  retainedOpenCycle?: unknown;
  capMapVersion?: typeof PACK_REVIEW_CAP_MAP_VERSION | typeof PACK_REVIEW_LOGICAL_CAP_MAP_VERSION;
  options: PackReviewAuthorityOptions;
}): PackReviewAuthorityDocument {
  const currentHeadSha = normalizeSha(input.headSha);
  const cycle = input.retainedOpenCycle
    ? retainPersistedOpenCycle(input.retainedOpenCycle)
    : createNewPackReviewCycle(input.tier, {
        ...input.options,
        capMapVersion: input.capMapVersion,
      });
  return {
    schemaVersion: 1,
    prNumber: positiveInteger(input.prNumber, 'prNumber'),
    transitionSeq: 0,
    phase: 'head_observed',
    currentHeadSha,
    updatedAtUtc: nowIso(input.options),
    cycle,
  };
}

function writeAuthorityUnlocked(
  document: PackReviewAuthorityDocument,
  options: PackReviewAuthorityOptions,
): PackReviewAuthorityDocument {
  validateAuthority(document);
  atomicWriteJson(authorityPath(document.prNumber, options), document);
  return document;
}

export function initializePackReviewAuthority(input: {
  prNumber: number;
  headSha: string;
  tier: PackReviewTier;
  retainedOpenCycle?: unknown;
  capMapVersion?: typeof PACK_REVIEW_CAP_MAP_VERSION | typeof PACK_REVIEW_LOGICAL_CAP_MAP_VERSION;
  options: PackReviewAuthorityOptions;
}): PackReviewAuthorityDocument {
  return withPackReviewAuthorityLock(input.options, () => {
    const existing = readAuthorityUnlocked(input.prNumber, input.options);
    if (existing) return existing;
    return writeAuthorityUnlocked(createInitialPackReviewAuthority({
      ...input,
      capMapVersion: input.capMapVersion ?? PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
    }), input.options);
  });
}

export function reconcilePackReviewTier(input: {
  prNumber: number;
  tier: PackReviewTier;
  options: PackReviewAuthorityOptions;
  /** A started run, even before its first consumed terminal, owns the cycle identity. */
  startedRunExists?: boolean;
  /** Only an open, unmerged PR can gain another required round. */
  prMerged?: boolean;
}): PackReviewAuthorityDocument {
  const current = readPackReviewAuthority(input.prNumber, input.options);
  if (!current) throw new PackReviewAuthorityError('authority_missing', `PR ${input.prNumber}`);
  if (!current.cycle || current.cycle.frozenTier === input.tier) return current;
  const cycle = current.cycle;
  const consumed = cycleConsumedCount(cycle);
  const safelyReplaceable = cycle.state === 'open'
    && consumed === 0
    && cycle.consumedHeadShas.length === 0
    && input.startedRunExists !== true
    && input.prMerged !== true
    && cycle.reviewStageComplete !== true
    && !current.terminal
    && !current.evidence
    && !current.triage
    && !current.publication
    // An audited reset's empty new cycle is not a replaceable fresh cycle:
    // preserve its exact ID and actor/reason/nonce through the next start.
    && !cycle.resetProvenance;
  if (safelyReplaceable) {
    return commitPackReviewAuthorityTransition({
      prNumber: input.prNumber,
      expectedTransitionSeq: current.transitionSeq,
      nextPhase: current.phase,
      mutate(authority) {
        authority.cycle = createNewPackReviewCycle(input.tier, {
          now: input.options.now,
          capMapVersion: isLogicalRoundCycle(cycle)
            ? PACK_REVIEW_LOGICAL_CAP_MAP_VERSION
            : PACK_REVIEW_CAP_MAP_VERSION,
        });
        return authority;
      },
      options: input.options,
    });
  }

  // Frozen history never moves downward. A completed/merged review never reopens.
  const tierRank = { T1: 1, T2: 2, T3: 3 } as const;
  if (tierRank[input.tier] <= tierRank[cycle.frozenTier]
      || input.prMerged === true
      || cycle.reviewStageComplete === true
      || cycle.state === 'closed') return current;
  if (!isLogicalRoundCycle(cycle)) {
    throw new PackReviewAuthorityError(
      'tier_change_requires_reset',
      `persisted ${cycle.frozenTier} cycle uses legacy accounting and cannot be promoted`,
    );
  }
  return commitPackReviewAuthorityTransition({
    prNumber: input.prNumber,
    expectedTransitionSeq: current.transitionSeq,
    nextPhase: current.phase,
    mutate(authority) {
      const promoted = authority.cycle!;
      if (promoted.cycleId !== cycle.cycleId || promoted.reviewStageComplete
          || promoted.state === 'closed') {
        throw new PackReviewAuthorityError('authority_transition_conflict', 'cycle settled during tier promotion');
      }
      promoted.frozenTier = input.tier;
      promoted.frozenCap = PACK_REVIEW_LOGICAL_CAPS[input.tier];
      // The consumed ordinal, terminal, publication, triage and evidence are historical.
      // Reclassify the *open* finding checkpoint under the expanded cap; a strict
      // descendant remains required before the next reviewer can be admitted.
      if (consumed < promoted.frozenCap
          && ['open_findings', 'at_cap_open_findings', 'at_cap_continuation_required']
            .includes(promoted.state)) {
        if (authority.terminal?.reviewVerdict !== 'findings') {
          throw new PackReviewAuthorityError('cap_state_invalid', 'promoted finding checkpoint lacks its terminal');
        }
        promoted.state = 'open_findings';
        promoted.closedAtUtc = undefined;
        promoted.atCapHash = sha256(stableJson({
          cycleId: promoted.cycleId,
          frozenCap: promoted.frozenCap,
          consumedRoundOrdinals: promoted.consumedRoundOrdinals,
          terminalRunId: authority.terminal.runId,
          terminalDigest: authority.terminal.digest,
        }));
      }
      return authority;
    },
    options: input.options,
  });
}

export function commitPackReviewAuthorityTransition(input: {
  prNumber: number;
  expectedTransitionSeq: number;
  nextPhase: PackReviewAuthorityPhase;
  mutate: (current: PackReviewAuthorityDocument) => PackReviewAuthorityDocument;
  options: PackReviewAuthorityOptions;
}): PackReviewAuthorityDocument {
  return withPackReviewAuthorityLock(input.options, () => {
    const current = readAuthorityUnlocked(input.prNumber, input.options);
    if (!current) throw new PackReviewAuthorityError('authority_missing', `PR ${input.prNumber}`);
    if (current.transitionSeq !== input.expectedTransitionSeq) {
      throw new PackReviewAuthorityError(
        'authority_transition_conflict',
        `expected ${input.expectedTransitionSeq}, actual ${current.transitionSeq}`,
      );
    }
    const next = input.mutate(structuredClone(current));
    if (next.prNumber !== current.prNumber || next.schemaVersion !== 1) {
      throw new PackReviewAuthorityError('authority_identity_conflict', 'immutable identity changed');
    }
    if (phaseIndex(input.nextPhase) < phaseIndex(current.phase)
        && input.nextPhase !== 'head_observed') {
      throw new PackReviewAuthorityError(
        'authority_transition_invalid',
        `${current.phase} -> ${input.nextPhase}`,
      );
    }
    next.phase = input.nextPhase;
    next.transitionSeq = current.transitionSeq + 1;
    next.updatedAtUtc = nowIso(input.options);
    validateAuthority(next);
    return writeAuthorityUnlocked(next, input.options);
  });
}

export function observePackReviewHead(input: {
  prNumber: number;
  expectedTransitionSeq: number;
  headSha: string;
  options: PackReviewAuthorityOptions;
  reviewRuns?: readonly PackReviewStartConsumptionRecord[];
}): PackReviewAuthorityDocument {
  const headSha = normalizeSha(input.headSha);
  return commitPackReviewAuthorityTransition({
    ...input,
    nextPhase: 'head_observed',
    mutate(current) {
      const consumedRunEvidence = input.reviewRuns
        ? reviewRunEvidence(current, input.reviewRuns)
        : false;
      if (current.currentHeadSha === headSha) {
        if (current.cycle && !current.cycle.reviewStageComplete && consumedRunEvidence) {
          markReviewStageComplete(current, nowIso(input.options));
          current.cycle.reviewStartConsumed = true;
        }
        const cycle = current.cycle;
        const consumedLogicalRounds = cycle && isLogicalRoundCycle(cycle)
          ? cycleConsumedCount(cycle)
          : 0;
        if (cycle
            && isLogicalRoundCycle(cycle)
            && cycle.state === 'open'
            && consumedLogicalRounds > 0
            && consumedLogicalRounds < cycle.frozenCap) {
          current.terminal = undefined;
          current.evidence = undefined;
          current.triage = undefined;
          current.publication = undefined;
        }
        return current;
      }
      const completed = current.cycle?.reviewStageComplete === true
        || (current.cycle?.state === 'closed'
          && current.publication?.status === 'succeeded')
        || consumedRunEvidence;
      if (completed && current.cycle && current.cycle.reviewStageComplete !== true) {
        current.cycle.reviewStageComplete = true;
        current.cycle.reviewStageCompletedAtUtc = current.publication?.recordedAtUtc ?? nowIso(input.options);
        if (consumedRunEvidence) current.cycle.reviewStartConsumed = true;
      }
      current.currentHeadSha = headSha;
      current.evidence = undefined;
      current.triage = undefined;
      current.publication = undefined;
      if (current.cycle?.reviewStageComplete === true) return current;
      if (current.cycle?.state === 'closed') {
        current.cycle = createNewPackReviewCycle(current.cycle.frozenTier, {
          now: input.options.now,
          capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
        });
      } else if (current.cycle?.state === 'at_cap_open_findings'
          || current.cycle?.state === 'at_cap_continuation_required') {
        current.cycle.state = 'at_cap_continuation_required';
      }
      return current;
    },
  });
}

export function reopenPackReviewAuthorityForExplicitExtraReview(input: {
  prNumber: number;
  expectedTransitionSeq: number;
  headSha: string;
  options: PackReviewAuthorityOptions;
}): PackReviewAuthorityDocument {
  const headSha = normalizeSha(input.headSha);
  const current = readPackReviewAuthority(input.prNumber, input.options);
  if (!current) throw new PackReviewAuthorityError('authority_missing', `PR ${input.prNumber}`);
  if (current.currentHeadSha !== headSha) {
    throw new PackReviewAuthorityError(
      'authority_transition_invalid',
      'explicit extra review reopen requires the exact current head',
    );
  }
  if (phaseIndex(current.phase) <= phaseIndex('head_observed')) return current;
  return observePackReviewHead(input);
}

export function terminalConsumesCapSlot(terminal: {
  status: string;
  findingCount?: number;
  failureClass?: string;
  reaperKilled?: boolean;
  superseded?: boolean;
  stale?: boolean;
  automaticBudgetDisposition?: PackReviewAutomaticBudgetDisposition;
}): boolean {
  if (terminal.superseded || terminal.stale || terminal.reaperKilled) return false;
  const status = String(terminal.status).toLowerCase();
  const findings = Number(terminal.findingCount ?? 0);
  if (status === 'timed_out' || terminal.failureClass === 'timeout_no_verdict') return false;
  if (['parse_error', 'process_error', 'empty_output'].includes(String(terminal.failureClass))) return false;
  if (status === 'up_to_date' || status === 'clean' || status === 'commented'
      || status === 'changes_requested') return true;
  if ((status === 'failed' || status === 'cancelled') && findings > 0) return true;
  return false;
}

export function validateTerminalV2(value: unknown): PackReviewTerminalV2 {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new PackReviewAuthorityError('terminal_contract_invalid', 'terminal row must be object');
  }
  const row = value as Partial<PackReviewTerminalV2>;
  if (row.schemaVersion !== 1 || row.terminalContractVersion !== 2) {
    throw new PackReviewAuthorityError('terminal_contract_invalid', 'requires schemaVersion 1 / terminalContractVersion 2');
  }
  if (!['normal', 'conflict_free_carryover', 'merge_composite'].includes(String(row.terminalSource))) {
    throw new PackReviewAuthorityError('terminal_contract_invalid', 'unknown terminalSource');
  }
  const normalized: PackReviewTerminalV2 = {
    ...row,
    schemaVersion: 1,
    terminalContractVersion: 2,
    terminalSource: row.terminalSource as PackReviewTerminalSource,
    automaticBudgetDisposition: validateBudgetDisposition(
      row.automaticBudgetDisposition,
      'terminal.automaticBudgetDisposition',
    ),
    runId: nonEmpty(row.runId, 'runId'),
    targetSha: normalizeSha(row.targetSha, 'targetSha'),
    reviewVerdict: row.reviewVerdict === 'clean' || row.reviewVerdict === 'findings'
      ? row.reviewVerdict
      : (() => { throw new PackReviewAuthorityError('terminal_contract_invalid', 'reviewVerdict'); })(),
    findingCount: Number(row.findingCount),
    findingsDigest: nonEmpty(row.findingsDigest, 'findingsDigest'),
    ...(row.logicalRoundOrdinal === undefined
      ? {}
      : { logicalRoundOrdinal: positiveInteger(row.logicalRoundOrdinal, 'logicalRoundOrdinal') }),
  } as PackReviewTerminalV2;
  if (!Number.isInteger(normalized.findingCount) || normalized.findingCount < 0) {
    throw new PackReviewAuthorityError('terminal_contract_invalid', 'findingCount');
  }
  if (normalized.reviewVerdict === 'clean' && normalized.findingCount !== 0) {
    throw new PackReviewAuthorityError('terminal_contract_invalid', 'clean with findings');
  }
  if (normalized.terminalSource === 'merge_composite') {
    const required = [
      'sourceCleanRunId', 'sourceHeadSha', 'mergeBaseSha', 'mainSha', 'replayDigest',
      'bundleDigest', 'helperVersion', 'focusedResolutionRunId',
    ] as const;
    for (const key of required) nonEmpty(normalized[key], key);
    normalizeSha(normalized.sourceHeadSha, 'sourceHeadSha');
    normalizeSha(normalized.mergeBaseSha, 'mergeBaseSha');
    normalizeSha(normalized.mainSha, 'mainSha');
    if (!Array.isArray(normalized.orderedParentShas) || normalized.orderedParentShas.length !== 2) {
      throw new PackReviewAuthorityError('terminal_contract_invalid', 'orderedParentShas');
    }
    const parents = normalized.orderedParentShas.map((sha) => normalizeSha(sha, 'orderedParentSha'));
    if (parents[0] !== normalized.sourceHeadSha || parents[1] !== normalized.mainSha) {
      throw new PackReviewAuthorityError('terminal_contract_invalid', 'ordered parents do not match source/main');
    }
    if (normalized.focusedResolutionVerdict !== 'clean') {
      throw new PackReviewAuthorityError('terminal_contract_invalid', 'focused resolution is not clean');
    }
  }
  if (normalized.terminalSource === 'conflict_free_carryover') {
    nonEmpty(normalized.sourceCleanRunId, 'sourceCleanRunId');
    normalizeSha(normalized.sourceHeadSha, 'sourceHeadSha');
    normalizeSha(normalized.mainSha, 'mainSha');
    nonEmpty(normalized.replayDigest, 'replayDigest');
  }
  return normalized;
}

export function stagePackReviewImmutableRecord(input: {
  kind: 'terminal' | 'bundle' | 'evidence';
  key: string;
  value: unknown;
  options: PackReviewAuthorityOptions;
}): { id: string; digest: string; path: string; created: boolean } {
  const key = nonEmpty(input.key, 'key');
  if (!/^[a-zA-Z0-9._-]+$/.test(key)) {
    throw new PackReviewAuthorityError('authority_input_invalid', 'immutable key');
  }
  const bytes = `${stableJson(input.value)}\n`;
  const digest = sha256(bytes);
  const id = `${input.kind}-${key}`;
  const path = join(immutableRoot(input.options), input.kind, `${key}.json`);
  return withPackReviewAuthorityLock(input.options, () => {
    if (existsSync(path)) {
      const existingBytes = readFileSync(path, 'utf8');
      const existingDigest = sha256(existingBytes);
      if (existingDigest !== digest) {
        throw new PackReviewAuthorityError(
          'authority_conflict',
          `${id} existing=${existingDigest} attempted=${digest}`,
        );
      }
      return { id, digest, path, created: false };
    }
    mkdirSync(dirname(path), { recursive: true });
    const temp = join(dirname(path), `.${randomUUID()}.tmp`);
    writeFileSync(temp, bytes, { encoding: 'utf8', mode: 0o600 });
    try {
      renameSync(temp, path);
    } finally {
      rmSync(temp, { force: true });
    }
    const persistedDigest = sha256(readFileSync(path));
    return { id, digest: persistedDigest, path, created: true };
  });
}

export function commitPackReviewTerminal(input: {
  prNumber: number;
  expectedTransitionSeq: number;
  terminal: PackReviewTerminalV2;
  status: string;
  findingCount?: number;
  failureClass?: string;
  reaperKilled?: boolean;
  superseded?: boolean;
  stale?: boolean;
  options: PackReviewAuthorityOptions;
}): PackReviewAuthorityDocument {
  const terminal = validateTerminalV2(input.terminal);
  const staged = stagePackReviewImmutableRecord({
    kind: 'terminal',
    key: terminal.runId,
    value: terminal,
    options: input.options,
  });
  return commitPackReviewAuthorityTransition({
    ...input,
    nextPhase: 'terminal_and_cap_committed',
    mutate(current) {
      if (terminal.targetSha !== current.currentHeadSha) {
        throw new PackReviewAuthorityError('terminal_head_stale', terminal.targetSha);
      }
      if (current.terminal?.targetSha === terminal.targetSha
          && current.terminal.reviewVerdict === 'findings'
          && terminal.reviewVerdict === 'clean') {
        throw new PackReviewAuthorityError('terminal_precedence_conflict', 'findings outrank clean');
      }
      current.terminal = {
        runId: terminal.runId,
        digest: staged.digest,
        targetSha: terminal.targetSha,
        ...(terminal.logicalRoundOrdinal === undefined ? {} : { logicalRoundOrdinal: terminal.logicalRoundOrdinal }),
        reviewVerdict: terminal.reviewVerdict,
        terminalSource: terminal.terminalSource,
        automaticBudgetDisposition: terminal.automaticBudgetDisposition,
        reviewStatus: input.status,
      };
      const cycle = current.cycle;
      if (!cycle) return current;
      if (isLogicalRoundCycle(cycle) && terminal.logicalRoundOrdinal === undefined) {
        cycle.capMapVersion = PACK_REVIEW_DISTINCT_HEAD_CAP_MAP_VERSION;
        cycle.frozenCap = PACK_REVIEW_DISTINCT_HEAD_CAPS[cycle.frozenTier];
        cycle.consumedRoundOrdinals = undefined;
      }
      const consumesAutomaticReviewBudget = terminal.terminalSource !== 'conflict_free_carryover';
      const consumesSlot = consumesAutomaticReviewBudget
        && terminalConsumesCapSlot({ ...input, automaticBudgetDisposition: terminal.automaticBudgetDisposition });
      if (consumesSlot) {
        if (isLogicalRoundCycle(cycle)) {
          const rounds = cycle.consumedRoundOrdinals!;
          const expectedOrdinal = rounds.length + 1;
          const ordinal = terminal.logicalRoundOrdinal ?? expectedOrdinal;
          if (!Number.isInteger(ordinal) || Number(ordinal) <= 0) {
            throw new PackReviewAuthorityError('cap_state_invalid', 'logical-round terminal has invalid round ordinal');
          }
          if (!rounds.includes(Number(ordinal))) {
            if (Number(ordinal) !== expectedOrdinal) {
              throw new PackReviewAuthorityError(
                'cap_state_invalid',
                `logical round ordinal ${String(ordinal)} does not match expected ${expectedOrdinal}`,
              );
            }
            if (rounds.length >= cycle.frozenCap) {
              throw new PackReviewAuthorityError('cap_exhausted', 'terminal cannot consume an extra logical round');
            }
            rounds.push(Number(ordinal));
          }
          if (!cycle.consumedHeadShas.includes(terminal.targetSha)) cycle.consumedHeadShas.push(terminal.targetSha);
        } else if (!cycle.consumedHeadShas.includes(terminal.targetSha)) {
          if (cycle.consumedHeadShas.length >= cycle.frozenCap) {
            throw new PackReviewAuthorityError('cap_exhausted', 'terminal cannot consume an extra head');
          }
          cycle.consumedHeadShas.push(terminal.targetSha);
        }
      }
      const consumedCount = cycleConsumedCount(cycle);
      // Preserve the immutable raw terminal as "findings"; the canonical
      // already-classified COMMENT status alone describes whether these
      // findings contain any effective blockers. Advisory-only findings are
      // a completed review, not a mandatory fixer or a fabricated clean run.
      const nonBlockingLogicalFindings = isLogicalRoundCycle(cycle)
        && terminal.reviewVerdict === 'findings'
        && input.status === 'commented';
      if ((terminal.reviewVerdict === 'clean' && terminal.findingCount === 0)
          || nonBlockingLogicalFindings) {
        if (!isLogicalRoundCycle(cycle) || consumedCount >= cycle.frozenCap) {
          cycle.state = 'closed';
          cycle.closedAtUtc = nowIso(input.options);
          cycle.atCapHash = undefined;
          if (isLogicalRoundCycle(cycle)) markReviewStageComplete(current, cycle.closedAtUtc);
        } else {
          cycle.state = 'open';
          cycle.closedAtUtc = undefined;
          cycle.atCapHash = undefined;
        }
      } else if (consumedCount === cycle.frozenCap) {
        cycle.state = 'at_cap_open_findings';
        cycle.atCapHash = sha256(stableJson(isLogicalRoundCycle(cycle) ? {
          cycleId: cycle.cycleId,
          frozenCap: cycle.frozenCap,
          consumedRoundOrdinals: cycle.consumedRoundOrdinals,
        } : {
          cycleId: cycle.cycleId,
          frozenCap: cycle.frozenCap,
          consumedHeadShas: cycle.consumedHeadShas,
        }));
      } else if (isLogicalRoundCycle(cycle)) {
        cycle.state = 'open_findings';
        cycle.closedAtUtc = undefined;
        cycle.atCapHash = sha256(stableJson({
          cycleId: cycle.cycleId,
          frozenCap: cycle.frozenCap,
          consumedRoundOrdinals: cycle.consumedRoundOrdinals,
          terminalRunId: terminal.runId,
          findingsDigest: terminal.findingsDigest,
        }));
      }
      return current;
    },
  });
}

export function selectPackReviewEvidence(input: {
  prNumber: number;
  expectedTransitionSeq: number;
  expectedEvidenceKey: string;
  selectedEvidenceId: string;
  selectedEvidenceDigest: string;
  options: PackReviewAuthorityOptions;
}): PackReviewAuthorityDocument {
  return commitPackReviewAuthorityTransition({
    ...input,
    nextPhase: 'evidence_selected',
    mutate(current) {
      if (!current.cycle || !['open_findings', 'at_cap_open_findings', 'at_cap_continuation_required'].includes(current.cycle.state)) {
        throw new PackReviewAuthorityError('evidence_selection_invalid', 'cycle has no unresolved finding checkpoint');
      }
      const expectedEvidenceKey = nonEmpty(input.expectedEvidenceKey, 'expectedEvidenceKey');
      const selectedEvidenceId = nonEmpty(input.selectedEvidenceId, 'selectedEvidenceId');
      const selectedEvidenceDigest = nonEmpty(input.selectedEvidenceDigest, 'selectedEvidenceDigest');
      const evidenceRecords = listPackReviewImmutableRecordsUnlocked('evidence', input.options);
      if (evidenceRecords.some((entry) => entry.malformed)) {
        throw new PackReviewAuthorityError('evidence_selection_invalid', 'malformed evidence record');
      }
      const matches = evidenceRecords.filter((entry) =>
        canonicalEvidenceRecordMatches(
          entry.value,
          expectedEvidenceKey,
          selectedEvidenceId,
          current,
        ) && entry.digest === selectedEvidenceDigest,
      );
      if (matches.length !== 1) {
        throw new PackReviewAuthorityError(
          'evidence_selection_invalid',
          'selected evidence does not match the immutable current-head record',
        );
      }
      current.evidence = {
        expectedEvidenceKey,
        selectedEvidenceId,
        selectedEvidenceDigest,
        selectedAtUtc: nowIso(input.options),
      };
      return current;
    },
  });
}

function markReviewStageComplete(
  current: PackReviewAuthorityDocument,
  completedAtUtc: string,
): void {
  if (!current.cycle || current.cycle.reviewStageComplete === true) return;
  current.cycle.reviewStageComplete = true;
  current.cycle.reviewStageCompletedAtUtc = completedAtUtc;
}

export function settleLogicalPackReviewFindingsByStrictDescendant(input: {
  prNumber: number;
  expectedTransitionSeq: number;
  reviewedHeadSha: string;
  currentHeadSha: string;
  reviewedHeadIsAncestor: boolean;
  /** Transient Git-proven ancestry anchor C; original terminal/review H1 remains reviewedHeadSha. */
  ancestryAnchorSha?: string;
  /** Validated by scoped reconcile from live Issue/disposition/source/CI evidence. */
  sameHeadIssueResolution?: { runId: string; cycleId: string; logicalRoundOrdinal: number };
  /** Runner-verified ordinary clean F..T terminal on exactly currentHeadSha. */
  verifiedDeltaRunId?: string;
  /** Runner-verified clean merge tree AND previously resolved H1 blockers. */
  verifiedPureBaseMerge?: boolean;
  options: PackReviewAuthorityOptions;
}): PackReviewAuthorityDocument {
  const reviewedHeadSha = normalizeSha(input.reviewedHeadSha, 'reviewedHeadSha');
  const currentHeadSha = normalizeSha(input.currentHeadSha, 'currentHeadSha');
  const ancestryAnchorSha = input.ancestryAnchorSha === undefined
    ? reviewedHeadSha : normalizeSha(input.ancestryAnchorSha, 'ancestryAnchorSha');
  const sameHead = input.sameHeadIssueResolution;
  if (!(sameHead && reviewedHeadSha === currentHeadSha) && !packReviewFindingsSatisfiedByStrictDescendant({
    reviewedHeadSha: ancestryAnchorSha,
    currentHeadSha,
    reviewedHeadIsAncestor: input.reviewedHeadIsAncestor,
  })) {
    throw new PackReviewAuthorityError(
      'findings_settlement_invalid',
      'findings require a strict descendant of the reviewed head',
    );
  }

  return commitPackReviewAuthorityTransition({
    prNumber: input.prNumber,
    expectedTransitionSeq: input.expectedTransitionSeq,
    nextPhase: 'head_observed',
    options: input.options,
    mutate(current) {
      if (current.currentHeadSha !== currentHeadSha) {
        throw new PackReviewAuthorityError('findings_settlement_head_stale', current.currentHeadSha);
      }
      const cycle = current.cycle;
      if (!cycle
          || !isLogicalRoundCycle(cycle)
          || current.terminal?.reviewVerdict !== 'findings'
          || current.terminal.targetSha !== reviewedHeadSha) {
        throw new PackReviewAuthorityError(
          'findings_settlement_invalid',
          'logical findings terminal is not authoritative for the reviewed head',
        );
      }

      const consumedCount = cycleConsumedCount(cycle);
      // The final capped findings terminal never becomes clean from ancestry.
      // Only the runner's exact T ordinary delta verdict, or an independently
      // verified pure-base-merge after prior clean assessment, permits closure.
      if (!sameHead && ancestryAnchorSha === reviewedHeadSha
          && ['at_cap_open_findings', 'at_cap_continuation_required'].includes(cycle.state)
          && consumedCount === cycle.frozenCap
          && !input.verifiedPureBaseMerge
          && !input.verifiedDeltaRunId) {
        throw new PackReviewAuthorityError(
          'final_cap_delta_review_required',
          'the strict descendant requires a bound ordinary delta review before final-cap settlement',
        );
      }
      if (sameHead && (reviewedHeadSha !== currentHeadSha
          || current.terminal.runId !== sameHead.runId
          || cycle.cycleId !== sameHead.cycleId
          || current.terminal.logicalRoundOrdinal !== sameHead.logicalRoundOrdinal
          || sameHead.logicalRoundOrdinal !== cycle.frozenCap
          || consumedCount !== cycle.frozenCap
          || !['at_cap_open_findings', 'at_cap_continuation_required'].includes(cycle.state))) {
        throw new PackReviewAuthorityError('findings_settlement_invalid', 'same-head Issue resolution is not the exact final capped terminal');
      }
      if (cycle.state === 'open_findings' && consumedCount < cycle.frozenCap) {
        cycle.state = 'open';
        cycle.closedAtUtc = undefined;
        cycle.atCapHash = undefined;
      } else if (
        (cycle.state === 'at_cap_open_findings' || cycle.state === 'at_cap_continuation_required')
        && consumedCount === cycle.frozenCap
      ) {
        cycle.state = 'closed';
        cycle.closedAtUtc = nowIso(input.options);
        cycle.atCapHash = undefined;
        markReviewStageComplete(current, cycle.closedAtUtc);
        if (sameHead) cycle.settlementKind = 'same_head_issue_resolution';
        // Original strict-descendant settlements have no settlementKind.
        // Authenticated delta evidence changes eligibility, not the
        // persisted receipt grammar or capped-round identity.
      } else if (
        cycle.state === 'closed' && cycle.reviewStageComplete === true
        && consumedCount === cycle.frozenCap
        && (input.verifiedDeltaRunId || input.verifiedPureBaseMerge)
      ) {
        // After an accepted clean H2, a newly reviewed H3 can update S
        // without reopening or consuming a required round. The runner must
        // still verify the exact ordinary delta result and current-head gates.
        // The only exceptional receipt shape was the independently proven
        // same-head Issue correction. Once H2 has an ordinary clean delta,
        // current-head publication (not a second cycle/round) owns settlement.
        cycle.settlementKind = undefined;
      } else {
        throw new PackReviewAuthorityError(
          'findings_settlement_invalid',
          `cycle state ${cycle.state} cannot settle findings at logical count ${consumedCount}`,
        );
      }

      current.evidence = undefined;
      current.triage = undefined;
      current.publication = undefined;
      return current;
    },
  });
}

/** Existing `docs/merge-triage-gate.mjs::adjudicateArchitectFinding` journal row fields. */
export interface PackReviewArchitectAdjudicationRow {
  pr_number: unknown;
  head_sha: unknown;
  finding_id: unknown;
  verdict: unknown;
  reason: unknown;
}

/**
 * Issue #2870: the sole blocking non-scope `quality` finding code of an
 * at-cap findings terminal, or undefined when the findings do not qualify.
 */
export function soleBlockingQualityFindingCode(findings: readonly unknown[]): string | undefined {
  const blocking = findings.filter((finding) => (
    finding !== null && typeof finding === 'object'
    && ['blocking', 'error'].includes(String((finding as Record<string, unknown>).severity))
  )) as Array<Record<string, unknown>>;
  const codes = new Set<string>();
  for (const finding of blocking) {
    if (finding.severity === 'blocking') {
      if (finding.type !== 'quality' || typeof finding.code !== 'string' || !finding.code.trim()
          || (finding.category !== undefined && finding.category !== 'quality')) return undefined;
      codes.add(finding.code);
      continue;
    }
    // The existing structured reviewer emitter maps blocking -> error,
    // type -> category, and puts the original code in the fixed header of
    // body. Read only that canonical header, never a code in summary/details.
    // The raw persisted findings and their digests are not rewritten.
    if (finding.category !== 'quality' || typeof finding.body !== 'string') return undefined;
    const header = /^type: quality\r?\ncode: ([^\r\n]+)\r?\nseverity: blocking\r?\npath: /.exec(finding.body);
    const code = header?.[1];
    if (!code || code !== code.trim()
        || (finding.type !== undefined && finding.type !== 'quality')
        || (finding.code !== undefined && finding.code !== code)) return undefined;
    codes.add(code);
  }
  return codes.size === 1 ? [...codes][0] : undefined;
}

/**
 * Issue #2870: close an existing logical at-cap findings cycle when an
 * existing architect DEFER adjudication row matches the PR, the reviewed
 * head and the sole blocking quality finding code. The original findings
 * terminal, its digests and the cap stay unchanged as history.
 */
export function settleAtCapPackReviewFindingByArchitectDefer(input: {
  prNumber: number;
  expectedTransitionSeq: number;
  reviewedHeadSha: string;
  terminalRunId: string;
  findings: readonly unknown[];
  findingSnapshotDigest: string;
  adjudication: PackReviewArchitectAdjudicationRow;
  committedAtUtc: string;
  options: PackReviewAuthorityOptions;
}): PackReviewAuthorityDocument {
  const reviewedHeadSha = normalizeSha(input.reviewedHeadSha, 'reviewedHeadSha');
  const code = soleBlockingQualityFindingCode(input.findings);
  if (!code) {
    throw new PackReviewAuthorityError('findings_settlement_invalid',
      'architect DEFER settles only one blocking non-scope quality finding code');
  }
  const row = input.adjudication;
  if (row.reason !== 'architect_adjudication' || row.verdict !== 'DEFER'
      || Number(row.pr_number) !== input.prNumber
      || String(row.head_sha ?? '').trim().toLowerCase() !== reviewedHeadSha
      || row.finding_id !== code) {
    throw new PackReviewAuthorityError('findings_settlement_invalid',
      'architect DEFER adjudication does not match the PR, reviewed head and finding code');
  }
  if (input.findingSnapshotDigest !== sha256(stableJson(input.findings))) {
    throw new PackReviewAuthorityError('findings_settlement_invalid', 'finding snapshot digest mismatch');
  }
  return commitPackReviewAuthorityTransition({
    prNumber: input.prNumber,
    expectedTransitionSeq: input.expectedTransitionSeq,
    // Same as strict-descendant settlement: the original findings status may
    // already be published; the final-cap status publication follows.
    nextPhase: 'head_observed',
    options: input.options,
    mutate(current) {
      const cycle = current.cycle;
      if (current.currentHeadSha !== reviewedHeadSha) {
        throw new PackReviewAuthorityError('findings_settlement_head_stale', current.currentHeadSha);
      }
      if (!cycle || !isLogicalRoundCycle(cycle)
          || cycle.state !== 'at_cap_open_findings'
          || cycleConsumedCount(cycle) !== cycle.frozenCap
          || current.terminal?.reviewVerdict !== 'findings'
          || current.terminal.runId !== input.terminalRunId
          || current.terminal.targetSha !== reviewedHeadSha) {
        throw new PackReviewAuthorityError('findings_settlement_invalid',
          'no authoritative at-cap findings terminal for the reviewed head');
      }
      const terminalDigest = current.terminal.digest;
      const immutable = listPackReviewImmutableRecordsUnlocked('terminal', input.options)
        .filter((entry) => entry.digest === terminalDigest);
      const value = immutable.length === 1 ? immutable[0]!.value as PackReviewTerminalV2 | undefined : undefined;
      if (!value || value.runId !== input.terminalRunId
          || value.findingsDigest !== sha256(JSON.stringify(input.findings))) {
        throw new PackReviewAuthorityError('findings_settlement_invalid',
          'immutable terminal findings digest does not match the original findings');
      }
      cycle.state = 'closed';
      cycle.closedAtUtc = nowIso(input.options);
      cycle.atCapHash = undefined;
      markReviewStageComplete(current, cycle.closedAtUtc);
      current.triage = {
        verdict: 'DEFER',
        source: 'architect',
        findingSnapshotDigest: input.findingSnapshotDigest,
        committedAtUtc: input.committedAtUtc,
      };
      current.publication = undefined;
      return current;
    },
  });
}

/**
 * #2973: an architect can adjudicate the sole unresolved blocking quality
 * code of an exact persisted ordinary delta. The required-round H1 terminal
 * remains authoritative history; the findings delta is never a clean witness.
 */
export function settleAtCapPackReviewDeltaFindingByArchitectDefer(input: {
  prNumber: number;
  expectedTransitionSeq: number;
  terminalRunId: string;
  deltaRunId: string;
  deltaHeadSha: string;
  projectId: string;
  repository: string;
  findings: readonly unknown[];
  findingSnapshotDigest: string;
  adjudication: PackReviewArchitectAdjudicationRow;
  committedAtUtc: string;
  options: PackReviewAuthorityOptions;
}): PackReviewAuthorityDocument {
  const deltaHeadSha = normalizeSha(input.deltaHeadSha, 'deltaHeadSha');
  const code = soleBlockingQualityFindingCode(input.findings);
  const row = input.adjudication;
  if (!code || row.reason !== 'architect_adjudication' || row.verdict !== 'DEFER'
      || Number(row.pr_number) !== input.prNumber
      || String(row.head_sha ?? '').trim().toLowerCase() !== deltaHeadSha
      || row.finding_id !== code
      || input.findingSnapshotDigest !== sha256(stableJson(input.findings))) {
    throw new PackReviewAuthorityError('findings_settlement_invalid',
      'architect DEFER must match the exact delta head and sole unresolved quality finding digest');
  }
  if (!/^prr-[a-zA-Z0-9._-]+$/.test(input.deltaRunId)) {
    throw new PackReviewAuthorityError('findings_settlement_invalid', 'invalid delta run identity');
  }
  return commitPackReviewAuthorityTransition({
    prNumber: input.prNumber,
    expectedTransitionSeq: input.expectedTransitionSeq,
    nextPhase: 'head_observed',
    options: input.options,
    mutate(current) {
      const cycle = current.cycle;
      if (current.currentHeadSha !== deltaHeadSha) {
        throw new PackReviewAuthorityError('findings_settlement_head_stale', current.currentHeadSha);
      }
      if (!cycle || !isLogicalRoundCycle(cycle)
          || !['at_cap_open_findings', 'at_cap_continuation_required'].includes(cycle.state)
          || cycleConsumedCount(cycle) !== cycle.frozenCap
          || current.terminal?.reviewVerdict !== 'findings'
          || current.terminal.runId !== input.terminalRunId
          || current.terminal.targetSha === deltaHeadSha) {
        throw new PackReviewAuthorityError('findings_settlement_invalid',
          'no authoritative capped original findings terminal for this delta');
      }

      // The authority and run store share this existing lock. Compare the
      // caller's verified evidence with the durable record while holding it;
      // a caller-supplied self-consistent digest alone cannot settle findings.
      let persisted: import('./lib/pack-review-run-store.ts').PackReviewRunRecord;
      try {
        persisted = JSON.parse(readFileSync(join(input.options.storeRoot, 'runs',
          input.deltaRunId + '.json'), 'utf8'));
      } catch {
        throw new PackReviewAuthorityError('findings_settlement_invalid', 'persisted delta run unavailable');
      }
      const delta = persisted?.finalCapDelta;
      if (!persisted || persisted.id !== input.deltaRunId || persisted.runId !== input.deltaRunId
          || persisted.schemaVersion !== 1 || persisted.prNumber !== input.prNumber
          || persisted.projectId !== input.projectId
          || persisted.canonicalRepository !== input.repository.toLowerCase()
          || persisted.reviewCycleId !== cycle.cycleId
          || persisted.targetSha !== deltaHeadSha || persisted.headSha !== deltaHeadSha
          || persisted.automaticBudgetDisposition !== 'non_consuming_explicit'
          || persisted.reviewVerdict !== 'findings'
          || !['up_to_date', 'commented', 'changes_requested'].includes(persisted.status)
          || persisted.journalOutcome?.state !== 'persisted'
          || persisted.journalOutcome.idempotencyKey !== `verdict:${input.deltaRunId}:${deltaHeadSha}`
          || !Number.isInteger(persisted.journalOutcome.attempts) || persisted.journalOutcome.attempts < 1
          || persisted.deliveryOutcomes?.githubComment?.state !== 'succeeded'
          || persisted.deliveryOutcomes.githubComment.idempotencyKey !== `github-comment:${input.deltaRunId}:${deltaHeadSha}`
          || !Array.isArray(persisted.findings) || persisted.findingCount !== persisted.findings.length
          || !delta || delta.originalRunId !== input.terminalRunId
          || delta.originalCycleId !== cycle.cycleId
          || delta.repository !== input.repository.toLowerCase() || delta.prNumber !== input.prNumber
          || delta.toSha !== deltaHeadSha || delta.fromSha === deltaHeadSha
          || !Array.isArray(delta.priorFindings)
          || sha256(stableJson([...delta.priorFindings, ...persisted.findings])) !== input.findingSnapshotDigest) {
        throw new PackReviewAuthorityError('findings_settlement_invalid',
          'persisted delta run/head/findings or carried blockers do not match adjudication');
      }

      cycle.state = 'closed';
      cycle.closedAtUtc = nowIso(input.options);
      cycle.atCapHash = undefined;
      markReviewStageComplete(current, cycle.closedAtUtc);
      current.triage = {
        verdict: 'DEFER',
        source: 'architect',
        findingSnapshotDigest: input.findingSnapshotDigest,
        committedAtUtc: input.committedAtUtc,
      };
      current.publication = undefined;
      return current;
    },
  });
}

export function settleLogicalPackReviewFindingsByRewrittenHead(input: {
  prNumber: number;
  expectedTransitionSeq: number;
  reviewedHeadSha: string;
  currentHeadSha: string;
  options: PackReviewAuthorityOptions;
}): PackReviewAuthorityDocument {
  const reviewedHeadSha = normalizeSha(input.reviewedHeadSha, 'reviewedHeadSha');
  const currentHeadSha = normalizeSha(input.currentHeadSha, 'currentHeadSha');
  if (reviewedHeadSha === currentHeadSha) {
    throw new PackReviewAuthorityError('findings_settlement_invalid', 'rewritten head must differ from reviewed findings head');
  }
  return commitPackReviewAuthorityTransition({
    prNumber: input.prNumber,
    expectedTransitionSeq: input.expectedTransitionSeq,
    nextPhase: 'head_observed',
    options: input.options,
    mutate(current) {
      if (current.currentHeadSha !== currentHeadSha) {
        throw new PackReviewAuthorityError('findings_settlement_head_stale', current.currentHeadSha);
      }
      const cycle = current.cycle;
      if (!cycle || !isLogicalRoundCycle(cycle)
          || cycle.state !== 'open_findings'
          || cycle.reviewStageComplete === true
          || cycleConsumedCount(cycle) < 1
          || cycleConsumedCount(cycle) >= cycle.frozenCap
          || current.terminal?.reviewVerdict !== 'findings'
          || current.terminal.targetSha !== reviewedHeadSha) {
        throw new PackReviewAuthorityError(
          'findings_settlement_invalid',
          'rewritten head requires the exact unfinished pre-cap logical findings checkpoint',
        );
      }
      cycle.state = 'open';
      cycle.closedAtUtc = undefined;
      cycle.atCapHash = undefined;
      cycle.settlementKind = 'rewritten_head';
      current.evidence = undefined;
      current.triage = undefined;
      current.publication = undefined;
      return current;
    },
  });
}

function reviewStartConsumedEvidence(
  authority: PackReviewAuthorityDocument,
  reviewRuns: readonly PackReviewStartConsumptionRecord[],
): boolean {
  if (['BLOCK', 'PENDING_ARCHITECT', 'PENDING_OPERATOR'].includes(authority.triage?.verdict ?? '')) return false;
  const reviewStatus = String(authority.terminal?.reviewStatus ?? '').toLowerCase();
  return reviewStatus === 'failed'
    || reviewStatus === 'error'
    || reviewStatus === 'changes_requested'
    || Boolean(authority.cycle && authority.cycle.consumedHeadShas.length >= authority.cycle.frozenCap)
    || reviewRunEvidence(authority, reviewRuns);
}

function reviewRunEvidence(
  authority: PackReviewAuthorityDocument,
  reviewRuns: readonly PackReviewStartConsumptionRecord[],
): boolean {
  if (!authority.cycle || isLogicalRoundCycle(authority.cycle)) return false;
  const cycleOpenedAt = Date.parse(authority.cycle.openedAtUtc);
  if (!Number.isFinite(cycleOpenedAt)) return false;
  return reviewRuns.some((run) => {
    const runCreatedAt = typeof run.createdAt === 'string' ? Date.parse(run.createdAt) : Number.NaN;
    return run.prNumber === authority.prNumber
      && run.stale !== true
      && run.automaticBudgetDisposition === 'consume'
      && String(run.status ?? '').toLowerCase() === 'failed'
      && Number.isFinite(runCreatedAt)
      && runCreatedAt >= cycleOpenedAt;
  });
}

function reviewObligationsSettled(authority: PackReviewAuthorityDocument): boolean {
  const cycle = authority.cycle;
  if (cycle?.reviewStageComplete === true) return true;
  if (!cycle) return false;
  const reviewStatus = authority.terminal?.reviewStatus;
  if (isLogicalRoundCycle(cycle)) {
    const clearTerminal = reviewStatus === 'clean' || reviewStatus === 'up_to_date' || reviewStatus === 'commented';
    if (cycleConsumedCount(cycle) < cycle.frozenCap) return false;
    if (cycle.state === 'closed' && clearTerminal) return true;
    return false;
  }
  if (cycle.state === 'closed') return true;
  if (reviewStatus === 'clean' || reviewStatus === 'up_to_date' || reviewStatus === 'commented') return true;
  return (cycle.state === 'at_cap_open_findings' || cycle.state === 'at_cap_continuation_required')
    && authority.triage?.source === 'architect'
    && authority.triage.verdict === 'DEFER';
}

export function commitPackReviewTriage(input: {
  prNumber: number;
  expectedTransitionSeq: number;
  triage: PackReviewTriageState;
  options: PackReviewAuthorityOptions;
}): PackReviewAuthorityDocument {
  return commitPackReviewAuthorityTransition({
    ...input,
    nextPhase: 'triage_committed',
    mutate(current) {
      let automaticEvidencePredicate: 'intersection' | 'no_intersection' | undefined;
      let automaticFindingResolution: Record<string, unknown> | undefined;
      if (input.triage.source === 'automatic') {
        if (input.triage.verdict !== 'PENDING_OPERATOR' && !current.evidence) {
          throw new PackReviewAuthorityError('triage_invalid', 'automatic triage lacks selected evidence');
        }
        if (current.evidence) {
          const evidenceRecords = listPackReviewImmutableRecordsUnlocked('evidence', input.options);
          const canonical = evidenceRecords.filter((entry) => canonicalEvidenceRecordMatches(
            entry.value,
            current.evidence!.expectedEvidenceKey,
            current.evidence!.selectedEvidenceId,
            current,
          ) && entry.digest === current.evidence!.selectedEvidenceDigest);
          if (evidenceRecords.some((entry) => entry.malformed) || canonical.length !== 1) {
            throw new PackReviewAuthorityError('triage_invalid', 'automatic triage evidence is not canonical');
          }
          const value = canonical[0]!.value as Record<string, unknown>;
          automaticEvidencePredicate = value.predicateResult === 'intersection'
            || value.predicateResult === 'no_intersection'
            ? value.predicateResult
            : undefined;
          const resolution = value.findingResolution;
          automaticFindingResolution = resolution && typeof resolution === 'object' && !Array.isArray(resolution)
            ? resolution as Record<string, unknown>
            : undefined;
        }
        const resolution = automaticFindingResolution;
        const findingCount = Number(resolution?.findingCount);
        const blockingFindingCount = Number(resolution?.blockingFindingCount);
        const nonBlockingFindingCount = Number(resolution?.nonBlockingFindingCount);
        const unresolvedBlockingFindingCount = Number(resolution?.unresolvedBlockingFindingCount);
        const finalFixResolutionBound = resolution?.predicateResult === 'resolved'
          && resolution.resolutionBasis === 'explicit_current_head_finding_selection'
          && resolution.findingSnapshotDigest === input.triage.findingSnapshotDigest
          && resolution.priorReviewedHeadSha === current.terminal?.targetSha
          && resolution.currentHeadSha === current.currentHeadSha
          && Number.isInteger(findingCount)
          && findingCount > 0
          && Number.isInteger(blockingFindingCount)
          && blockingFindingCount >= 0
          && blockingFindingCount <= findingCount
          && Number.isInteger(nonBlockingFindingCount)
          && nonBlockingFindingCount === findingCount - blockingFindingCount
          && Number.isInteger(unresolvedBlockingFindingCount)
          && unresolvedBlockingFindingCount === 0;
        const finalFixSettlement = input.triage.verdict === 'DEFER'
          && current.cycle?.state === 'at_cap_continuation_required'
          && cycleConsumedCount(current.cycle) === current.cycle.frozenCap
          && current.terminal?.reviewVerdict === 'findings'
          && current.terminal.targetSha !== current.currentHeadSha
          && automaticEvidencePredicate === 'no_intersection'
          && finalFixResolutionBound;
        const priorRoundFindingSettlement = input.triage.verdict === 'DEFER'
          && current.cycle?.state === 'open_findings'
          && isLogicalRoundCycle(current.cycle)
          && cycleConsumedCount(current.cycle) < current.cycle.frozenCap
          && current.terminal?.reviewVerdict === 'findings'
          && automaticEvidencePredicate === 'no_intersection'
          && finalFixResolutionBound;
        if (input.triage.verdict === 'DEFER' && !finalFixSettlement && !priorRoundFindingSettlement) {
          throw new PackReviewAuthorityError(
            'triage_invalid',
            isLogicalRoundCycle(current.cycle!)
              ? 'automatic DEFER requires a bounded logical-round finding checkpoint or final-cap continuation with no-intersection scope evidence and exact finding-resolution evidence'
              : 'automatic DEFER requires final-cap continuation, no-intersection scope evidence, and exact finding-resolution evidence',
          );
        }
      } else if (!['BLOCK', 'DEFER'].includes(input.triage.verdict)) {
        throw new PackReviewAuthorityError('triage_invalid', 'architect verdict must be BLOCK or DEFER');
      }
      current.triage = { ...input.triage };
      const automaticFinalFixSettlement = input.triage.source === 'automatic'
        && input.triage.verdict === 'DEFER'
        && current.cycle != null
        && !isLogicalRoundCycle(current.cycle)
        && current.cycle.state !== 'open';
      if (automaticFinalFixSettlement
          || (current.publication?.status === 'succeeded' && reviewObligationsSettled(current))) {
        markReviewStageComplete(current, input.triage.committedAtUtc);
      }
      return current;
    },
  });
}

export function recordPackReviewPublication(input: {
  prNumber: number;
  expectedTransitionSeq: number;
  publication: PackReviewPublicationState;
  options: PackReviewAuthorityOptions;
  nextPhase?: PackReviewAuthorityPhase;
}): PackReviewAuthorityDocument {
  return commitPackReviewAuthorityTransition({
    ...input,
    nextPhase: input.nextPhase ?? 'external_published',
    mutate(current) {
      if (!current.terminal || current.terminal.runId !== input.publication.terminalRunId) {
        throw new PackReviewAuthorityError('publication_invalid', 'terminal is not authoritative');
      }
      if (input.publication.headSha !== current.currentHeadSha) {
        throw new PackReviewAuthorityError('publication_head_stale', input.publication.headSha);
      }
      current.publication = { ...input.publication };
      if (input.publication.status === 'succeeded' && reviewObligationsSettled(current)) {
        markReviewStageComplete(current, input.publication.recordedAtUtc);
      }
      return current;
    },
  });
}

export function acknowledgePackReviewReset(input: {
  prNumber: number;
  expectedTransitionSeq: number;
  headSha: string;
  tier: PackReviewTier;
  provenance: PackReviewResetProvenance;
  /** Runner proved a changed linked body against the terminal's immutable snapshot. */
  completedFindingsBodyAmended?: boolean;
  capMapVersion?: typeof PACK_REVIEW_CAP_MAP_VERSION | typeof PACK_REVIEW_LOGICAL_CAP_MAP_VERSION;
  options: PackReviewAuthorityOptions;
}): PackReviewAuthorityDocument {
  const headSha = normalizeSha(input.headSha);
  return commitPackReviewAuthorityTransition({
    ...input,
    nextPhase: 'head_observed',
    mutate(current) {
      const cycle = current.cycle;
      const pendingAtCap = cycle && ['at_cap_open_findings', 'at_cap_continuation_required'].includes(cycle.state)
        && cycle.reviewStageComplete !== true;
      const completedFindings = cycle && input.completedFindingsBodyAmended === true
        && cycle.capMapVersion === PACK_REVIEW_LOGICAL_CAP_MAP_VERSION
        && cycle.frozenTier !== 'T1'
        && cycle.state === 'closed' && cycle.reviewStageComplete === true
        && cycle.consumedRoundOrdinals?.length === cycle.frozenCap
        && cycle.consumedRoundOrdinals.at(-1) === cycle.frozenCap
        && current.terminal?.reviewVerdict === 'findings'
        && current.terminal.logicalRoundOrdinal === cycle.frozenCap
        && (cycle.settlementKind === 'same_head_issue_resolution'
          || current.currentHeadSha !== current.terminal.targetSha);
      if (!pendingAtCap && !completedFindings) {
        throw new PackReviewAuthorityError('reset_invalid', 'cycle is not an eligible findings cap');
      }
      if (input.provenance.priorCycleId !== cycle!.cycleId
          || (cycle!.atCapHash
            ? input.provenance.priorAtCapHash !== cycle!.atCapHash
            : !completedFindings || input.provenance.priorAtCapHash !== undefined)) {
        throw new PackReviewAuthorityError('reset_invalid', 'prior cycle/hash mismatch');
      }
      if (input.capMapVersion === PACK_REVIEW_LOGICAL_CAP_MAP_VERSION
          && ({ T1: 1, T2: 2, T3: 3 } as const)[input.tier] < ({ T1: 1, T2: 2, T3: 3 } as const)[cycle!.frozenTier]) {
        throw new PackReviewAuthorityError('reset_invalid', 'authoritative tier cannot be lowered');
      }
      nonEmpty(input.provenance.actor, 'actor');
      nonEmpty(input.provenance.reason, 'reason');
      nonEmpty(input.provenance.timestampUtc, 'timestampUtc');
      nonEmpty(input.provenance.nonce, 'nonce');
      current.currentHeadSha = headSha;
      current.cycle = createNewPackReviewCycle(input.tier, {
        ...input.options,
        capMapVersion: input.capMapVersion,
      }, input.provenance);
      current.terminal = undefined;
      current.evidence = undefined;
      current.triage = undefined;
      current.publication = undefined;
      return current;
    },
  });
}

function canonicalEvidenceRecordMatches(
  value: unknown,
  expectedEvidenceKey: string,
  selectedEvidenceId: string,
  authority: PackReviewAuthorityDocument,
): boolean {
  if (!value || typeof value !== 'object' || Array.isArray(value) || !authority.cycle) return false;
  const record = value as Record<string, unknown>;
  const tuple = record.tuple;
  if (!tuple || typeof tuple !== 'object' || Array.isArray(tuple)) return false;
  const tupleRecord = tuple as Record<string, unknown>;
  return record.schema === 'merge-triage-evidence/v1'
    && record.pathId === 'scope-denylist-current-head/v1'
    && record.producer === 'scripts/merge-triage-evidence.ts'
    && record.evidenceId === `mte-${expectedEvidenceKey}`
    && record.evidenceId === selectedEvidenceId
    && record.expectedEvidenceKey === expectedEvidenceKey
    && tupleRecord.prNumber === authority.prNumber
    && tupleRecord.cycleId === authority.cycle.cycleId
    && tupleRecord.currentHeadSha === authority.currentHeadSha
    && Array.isArray(record.changedPaths)
    && Array.isArray(record.denylistPatterns)
    && Array.isArray(record.matchedPaths)
    && (record.predicateResult === 'intersection' || record.predicateResult === 'no_intersection');
}

function listPackReviewImmutableRecordsUnlocked(
  kind: 'terminal' | 'bundle' | 'evidence',
  options: PackReviewAuthorityOptions,
): Array<{ path: string; value: unknown; digest: string; malformed?: boolean }> {
  const dir = join(immutableRoot(options), kind);
  if (!existsSync(dir)) return [];
  return readdirSync(dir)
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => {
      const path = join(dir, name);
      const bytes = readFileSync(path);
      const digest = sha256(bytes);
      try {
        return { path, value: JSON.parse(bytes.toString('utf8')), digest };
      } catch {
        return { path, value: undefined, digest, malformed: true };
      }
    });
}

export function listPackReviewImmutableRecords(
  kind: 'terminal' | 'bundle' | 'evidence',
  options: PackReviewAuthorityOptions,
): Array<{ path: string; value: unknown; digest: string; malformed?: boolean }> {
  return withPackReviewAuthorityLock(options, () => listPackReviewImmutableRecordsUnlocked(kind, options));
}
