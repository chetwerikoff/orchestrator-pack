#!/usr/bin/env -S node --experimental-strip-types
import './toolchain/native-entrypoint-preflight.ts';
import { createHash } from 'node:crypto';
import { closeSync, constants, mkdirSync, openSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { runOrcaJson, type OrcaJsonResponse } from './orca-runtime/native.ts';
import { openCodeComposerContentLines } from './orca-runtime/opencode-composer.ts';
import {
  type RuntimeAdapter,
  type RuntimeComposerControl,
  type RuntimeComposerFamilyObservation,
  type RuntimeDispatchResult,
  type RuntimeLiveness,
  type RuntimeWorker,
  type RuntimeWorkerIdentity,
} from './runtime/contracts.ts';
import { selectRuntimeAdapter } from './runtime/registry.ts';
import {
  releaseHeldFileLock,
  replaceLockedFileContents,
  tryAcquireHeldFileLock,
} from './runtime/single-instance-lease.ts';
import { resolveWakeSupervisorStateRoot } from './pr2-foundation/wake-supervisor-state-root.ts';

const UNBOXED_BOX_CHROME = /^[▀▄]+$/u;
const UNBOXED_CTRL_C = /^ctrl\+c to stop\b/iu;
const UNBOXED_STATUS_FOOTER = /^(?:Cursor|GPT-\S+|Composer|Grok|Claude)\s.+(?:\d+(?:\.\d+)?%|Run Everything)/iu;
const UNBOXED_CWD_FOOTER = /^(?:~[/\\]|[A-Za-z]:[\\/]|\/)/u;
const EMPTY_COMPOSER = /^(?:→\s*)?Add a follow-up\b/iu;
export const ORCHESTRATION_NOTICE = /^You have \d+ orchestration messages?\.(?: .*)? Run `orca orchestration check(?: --run \S+| --terminal \S+)?`\.$/iu;
const ORCHESTRATION_CHECK_COMMAND = /orca orchestration check(?: --run \S+| --terminal \S+)?/iu;
const LONE_ARROW = /^→$/u;
const UNBOXED_PROMPT_MARKER = /^→(?:\s|$)/u;
const UNBOXED_TASK_COUNT = /^\d+ tasks?$/iu;
const CURSOR_TRAILING_NOTICE = /^(?:→\s*)?(?:(?:Tip|Notice):|.*\b(?:switch|switching|switched)\b.*\bCLI\b|.*\bCLI\b.*\b(?:switch|switching|switched)\b)/iu;
const BOX_TOP = /^\s*▄{8,}\s*$/u;
const BOX_BOTTOM = /^\s*▀{8,}\s*$/u;
const DEFAULT_INTERVAL_MS = 2_000;
const DELIVERY_RENDER_GRACE_MS = 250;
const DELIVERY_LIVENESS_WINDOW_MS = 25;
export const WATCH_LOCK_PATH = join(tmpdir(), 'opk-cursor-unsent-composer-submit.lock');
export const SENT_STORE_PATH = join(tmpdir(), 'opk-cursor-unsent-composer-submit.sent.json');
export const ORCHESTRATION_RECONCILE_LEDGER_PATH = join(
  resolveWakeSupervisorStateRoot(),
  'orchestration-mail-reconcile.json',
);
export const ORCHESTRATION_RECONCILE_LOCK_PATH = join(
  resolveWakeSupervisorStateRoot(),
  'orchestration-mail-reconcile.lock',
);
export const ORCHESTRATION_RUN_PANE_KEY_PATH = join(
  resolveWakeSupervisorStateRoot(),
  'orchestration-run-pane-keys.json',
);
const ORCHESTRATION_RECONCILE_WINDOW_MS = 60_000;
const ORCHESTRATION_RECONCILE_MAX_BACKOFF_MS = 30 * 60_000;
export const ORCHESTRATION_POINTER_ABSENT_BACKOFF_MS = 5_000;
export const ORCHESTRATION_STALE_POINTER_DRAIN_MS = 10_000;
// Unread mail older than this whose recipient does not resolve to a live worker is
// backlog (settled dispatches, closed panes). Its failed resolution is cached so each
// pass does not re-query every dead target through the runtime CLI.
export const ORCHESTRATION_STALE_TARGET_MIN_AGE_MS = 60 * 60_000;
export const ORCHESTRATION_STALE_TARGET_BACKOFF_MS = 15 * 60_000;
/**
 * Wall-clock budget for one reconcile pass. The supervisor kills a scheduler
 * tick after 70 s; whatever backlog shape Orca holds, the pass stops starting
 * new rows here and the rest are taken next tick, oldest attempt first.
 */
export const ORCHESTRATION_RECONCILE_TICK_BUDGET_MS = 20_000;
export const ORCHESTRATION_DISPATCH_SETTLED = 'orchestration_dispatch_settled';
const SETTLED_DISPATCH_STATUSES: ReadonlySet<string> = new Set(['completed', 'failed']);
const ORCHESTRATION_INBOX_LIMIT = 5_000;
const RECONCILE_COMMAND_TIMEOUT_MS = 10_000;

export type CursorComposerKind = 'empty' | 'non_empty';

function composerInterior(preview: string): string[] | undefined {
  const raw = preview.split(/\r?\n/);
  let top = -1;
  for (let index = 0; index < raw.length; index += 1) {
    if (BOX_TOP.test(raw[index] ?? '')) top = index;
  }
  if (top < 0) return undefined;
  for (let index = top + 1; index < raw.length; index += 1) {
    if (BOX_BOTTOM.test(raw[index] ?? '')) return raw.slice(top + 1, index);
  }
  return undefined;
}

function trimNonEmpty(lines: readonly string[]): string[] {
  return lines.map((line) => line.trim()).filter(Boolean);
}

function composerContentLines(
  lines: readonly string[],
  includeTrailingNotices = false,
 ): string[] {
  const content = trimNonEmpty(lines)
    .filter((line) => !LONE_ARROW.test(line) && !UNBOXED_CTRL_C.test(line))
    .map((line) => line.replace(/^→\s*/u, '').trim())
    .filter(Boolean);
  // A live orchestration notice can be rendered inside the box after the
  // user's text. Preserve a notice in the first line for compatibility with
  // a user-entered poke, but exclude trailing notices from the fingerprint.
  return includeTrailingNotices
    ? content
    : content.filter((line, index) => index === 0 || !ORCHESTRATION_NOTICE.test(line));
}

function isCursorFooterNotice(line: string): boolean {
  return CURSOR_TRAILING_NOTICE.test(line) || ORCHESTRATION_NOTICE.test(line)
    || UNBOXED_BOX_CHROME.test(line) || UNBOXED_CTRL_C.test(line);
}

// Find the current status/cwd pair before looking for the prompt arrow. Cursor
// can render a CLI-switch notice below that pair, including its own arrow.
function unboxedFooterStart(lines: readonly string[]): number {
  for (let index = lines.length - 2; index >= 0; index -= 1) {
    if (!UNBOXED_STATUS_FOOTER.test(lines[index] ?? '')) continue;
    let cwd = index + 1;
    while (cwd < lines.length && isCursorFooterNotice(lines[cwd] ?? '')) cwd += 1;
    if (!UNBOXED_CWD_FOOTER.test(lines[cwd] ?? '')
      || !lines.slice(cwd + 1).every(isCursorFooterNotice)) continue;
    let start = index;
    if (UNBOXED_TASK_COUNT.test(lines[start - 1] ?? '')) start -= 1;
    // In a cropped box the bottom border is still a structural boundary.
    let border = start - 1;
    while (border >= 0 && isCursorFooterNotice(lines[border] ?? '')
      && !BOX_BOTTOM.test(lines[border] ?? '')) border -= 1;
    if (BOX_BOTTOM.test(lines[border] ?? '')) start = border;
    return start;
  }
  return -1;
}

function unboxedRegionLines(preview: string): string[] {
  const lines = trimNonEmpty(preview.split(/\r?\n/));
  const footer = unboxedFooterStart(lines);
  const end = footer < 0 ? lines.length : footer;
  let markerIndex = -1;
  for (let index = 0; index < end; index += 1) {
    if (UNBOXED_PROMPT_MARKER.test(lines[index] ?? '')) markerIndex = index;
  }
  return markerIndex < 0 ? lines : lines.slice(markerIndex);
}

function unboxedComposerLines(preview: string, includeTrailingNotices = false): string[] {
  const lines = unboxedRegionLines(preview);
  const footer = unboxedFooterStart(lines);
  return footer < 0 ? [] : composerContentLines(lines.slice(0, footer), includeTrailingNotices);
}

function isRecognizedComposerPreview(preview: string): boolean {
  if (composerInterior(preview)) return true;
  const lines = unboxedRegionLines(preview);
  if (unboxedFooterStart(lines) >= 0) return true;
  const content = lines.map((line) => line.replace(/^→\s*/u, '').trim()).filter(Boolean);
  while (content.length && (UNBOXED_BOX_CHROME.test(content.at(-1) ?? '')
    || UNBOXED_CTRL_C.test(content.at(-1) ?? ''))) content.pop();
  return content.length === 1 && EMPTY_COMPOSER.test(content[0] ?? '');
}

function classifyContent(
  lines: readonly string[],
  trailingPlaceholderMeansEmpty = false,
): CursorComposerKind {
  return lines.length === 0
    || (EMPTY_COMPOSER.test(lines.at(-1) ?? '')
      && (trailingPlaceholderMeansEmpty || lines.length === 1))
    ? 'empty'
    : 'non_empty';
}

export function classifyCursorComposer(preview: string): CursorComposerKind {
  const interior = composerInterior(preview);
  if (interior) return classifyContent(composerContentLines(interior));
  return classifyContent(unboxedComposerLines(preview), true);
}

export function cursorComposerLooksUnsent(preview: string): boolean {
  return classifyCursorComposer(preview) === 'non_empty';
}

export function composerPokeFingerprint(preview: string): string {
  const interior = composerInterior(preview);
  const source = interior ? composerContentLines(interior) : unboxedComposerLines(preview);
  return source.join('\n');
}

interface ExactOrchestrationPointer {
  readonly command: string;
  readonly text: string;
}

function exactOrchestrationPointer(preview: string): ExactOrchestrationPointer | undefined {
  const interior = composerInterior(preview);
  const openCodeContent = interior
    ? undefined
    : openCodeComposerContentLines(preview.split(/\r?\n/));
  const source = interior
    ? composerContentLines(interior, true)
    : openCodeContent ?? unboxedComposerLines(preview, true);
  // Cursor may wrap between words or inside the command token. Try both
  // reconstructions, and accept repeated banners only when their commands match.
  const candidates = [source.join(''), source.join(' '), preview.trim()];
  const pointerPattern = /You have \d+ orchestration messages?\b[^\x60]*\x60(orca orchestration check(?: --run \S+| --terminal \S+)?)\x60\./giu;
  for (const candidate of candidates) {
    const normalizedCandidate = candidate.replace(/→\s*(?=You have)/gu, '');
    const matches = [...normalizedCandidate.matchAll(pointerPattern)];
    const commands = matches.map((match) => match[1] ?? '');
    const remainder = normalizedCandidate.replace(pointerPattern, '').replace(/\s+/gu, '');
    const command = commands[0];
    if (command && !remainder && commands.every((candidateCommand) => candidateCommand === command)) {
      const observed = source.join(' ').match(/You have \d+ orchestration messages?\b.*?Run \x60[^\x60]+\x60\./iu)?.[0];
      const text = observed
        ? observed.replace(/\s+/gu, ' ').replace(/\x60[^\x60]+\x60(?=\.$)/u, '`' + command + '`')
        : matches[0]?.[0];
      if (text) return { command, text };
    }
  }
  return undefined;
}

export function exactOrchestrationPointerFingerprint(preview: string): string | undefined {
  return exactOrchestrationPointer(preview)?.command;
}

/**
 * Caller-owned text is matched only against the composer region, never the
 * transcript. A rendered line break may be a soft wrap within a word or at a
 * space. Preserve all other characters and require all visible composer text
 * to match the caller's text, not just a prefix of the composer.
 */
export function cursorComposerSubmissionFingerprint(
  preview: string,
  sentText?: string,
): string | undefined {
  const pointer = exactOrchestrationPointerFingerprint(preview);
  if (pointer) return pointer;
  if (!sentText?.trim() || classifyCursorComposer(preview) !== 'non_empty') return undefined;
  const interior = composerInterior(preview);
  const region = unboxedRegionLines(preview);
  // Without a box or a prompt marker the screen can start in old output.
  if (!interior && !UNBOXED_PROMPT_MARKER.test(region[0] ?? '')
    && !region.some((line) => BOX_BOTTOM.test(line))) return undefined;
  const lines = interior ? composerContentLines(interior) : unboxedComposerLines(preview);
  const expected = sentText.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean).join(' ');
  let offset = 0;
  for (const line of lines) {
    if (offset > 0 && expected[offset] === ' ') offset += 1;
    const remaining = expected.slice(offset);
    if (!remaining.startsWith(line)) return undefined;
    offset += line.length;
  }
  return offset === expected.length
    ? 'sent-text:' + createHash('sha256').update(expected).digest('hex')
    : undefined;
}

export function workerKey(identity: RuntimeWorkerIdentity): string {
  return `${identity.runtime}\u0000${identity.id}\u0000${identity.generation}`;
}

function workspaceSelectorsFromList(response: OrcaJsonResponse<unknown>): string[] {
  const selectors = ['active'];
  const result = response.result;
  if (!result || typeof result !== 'object') return selectors;
  const worktrees = 'worktrees' in result && Array.isArray(result.worktrees)
    ? result.worktrees
    : [];
  for (const row of worktrees) {
    if (!row || typeof row !== 'object') continue;
    const path = (row as { path?: unknown }).path;
    if (typeof path === 'string' && path.trim()) selectors.push(path.trim());
  }
  return [...new Set(selectors)];
}

interface WatchStoreIdentityRow {
  readonly runtime: string;
  readonly id: string;
  readonly generation: string;
  readonly fingerprint: string;
  readonly ambiguous?: boolean;
}

interface WatchStore {
  readonly submitted: readonly WatchStoreIdentityRow[];
  readonly observations: readonly (WatchStoreIdentityRow & { readonly changedAt: number })[];
}

function identityFromKey(key: string, fingerprint: string): WatchStoreIdentityRow | undefined {
  const [runtime, id, generation] = key.split('\u0000');
  if (!runtime || !id || !generation) return undefined;
  return { runtime, id, generation, fingerprint };
}

function readIdentityRow(row: unknown): WatchStoreIdentityRow | undefined {
  if (!row || typeof row !== 'object') return undefined;
  const runtime = (row as { runtime?: unknown }).runtime;
  const id = (row as { id?: unknown }).id;
  const generation = (row as { generation?: unknown }).generation;
  const fingerprint = (row as { fingerprint?: unknown }).fingerprint;
  const ambiguous = (row as { ambiguous?: unknown }).ambiguous;
  if (
    typeof runtime !== 'string' || !runtime
    || typeof id !== 'string' || !id
    || typeof generation !== 'string' || !generation
    || typeof fingerprint !== 'string' || !fingerprint
  ) return undefined;
  return { runtime, id, generation, fingerprint, ...(ambiguous === true ? { ambiguous: true } : {}) };
}

export function loadWatchStore(path: string): WatchStore {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    if (Array.isArray(parsed)) {
      return { submitted: parsed.flatMap((row) => readIdentityRow(row) ? [readIdentityRow(row)!] : []), observations: [] };
    }
    if (!parsed || typeof parsed !== 'object') return { submitted: [], observations: [] };
    const submittedRaw = (parsed as { submitted?: unknown }).submitted;
    const observationsRaw = (parsed as { observations?: unknown }).observations;
    const submitted = Array.isArray(submittedRaw)
      ? submittedRaw.flatMap((row) => { const parsedRow = readIdentityRow(row); return parsedRow ? [parsedRow] : []; })
      : [];
    const observations = Array.isArray(observationsRaw)
      ? observationsRaw.flatMap((row) => {
        const parsedRow = readIdentityRow(row);
        const changedAt = (row as { changedAt?: unknown }).changedAt;
        if (!parsedRow || !Number.isFinite(changedAt)) return [];
        return [{ ...parsedRow, changedAt: Number(changedAt) }];
      })
      : [];
    return { submitted, observations };
  } catch {
    return { submitted: [], observations: [] };
  }
}

export function loadSubmittedFingerprints(path: string): Map<string, string> {
  const loaded = new Map<string, string>();
  for (const row of loadWatchStore(path).submitted) {
    loaded.set(workerKey(row), row.fingerprint);
  }
  return loaded;
}

export function saveSubmittedFingerprints(path: string, submitted: ReadonlyMap<string, string>): void {
  saveWatchStore(path, {
    submittedFingerprint: submitted,
    ambiguousSubmittedFingerprints: new Map(),
    lastFingerprint: new Map(),
    lastChangedAt: new Map(),
  });
}

interface PersistableWatchState {
  readonly submittedFingerprint: ReadonlyMap<string, string>;
  readonly ambiguousSubmittedFingerprints: ReadonlyMap<string, ReadonlySet<string>>;
  readonly lastFingerprint: ReadonlyMap<string, string>;
  readonly lastChangedAt: ReadonlyMap<string, number>;
}

function saveWatchStore(path: string, state: PersistableWatchState): void {
  const submittedRows = new Map<string, WatchStoreIdentityRow>();
  for (const [key, fingerprint] of state.submittedFingerprint.entries()) {
    const row = identityFromKey(key, fingerprint);
    if (!row) continue;
    const ambiguous = state.ambiguousSubmittedFingerprints.get(key)?.has(fingerprint) ?? false;
    submittedRows.set(`${key}\u0000${fingerprint}`, ambiguous ? { ...row, ambiguous: true } : row);
  }
  for (const [key, fingerprints] of state.ambiguousSubmittedFingerprints.entries()) {
    for (const fingerprint of fingerprints) {
      const row = identityFromKey(key, fingerprint);
      if (row) submittedRows.set(`${key}\u0000${fingerprint}`, { ...row, ambiguous: true });
    }
  }
  const submitted = [...submittedRows.values()];
  const observations = [...state.lastFingerprint.entries()].flatMap(([key, fingerprint]) => {
    const row = identityFromKey(key, fingerprint);
    const changedAt = state.lastChangedAt.get(key);
    if (!row || !Number.isFinite(changedAt)) return [];
    return [{ ...row, changedAt: changedAt as number }];
  });
  writeFileSync(path, `${JSON.stringify({ submitted, observations })}\n`);
}

function hydrateSubmitted(state: UnsentComposerWatchState, path: string | undefined): void {
  if (!path) return;
  const store = loadWatchStore(path);
  for (const row of store.submitted) {
    const key = workerKey(row);
    if (!state.submittedFingerprint.has(key)) state.submittedFingerprint.set(key, row.fingerprint);
    if (row.ambiguous) {
      const fingerprints = state.ambiguousSubmittedFingerprints.get(key) ?? new Set<string>();
      fingerprints.add(row.fingerprint);
      state.ambiguousSubmittedFingerprints.set(key, fingerprints);
    }
  }
  for (const row of store.observations) {
    const key = workerKey(row);
    if (!state.lastFingerprint.has(key)) {
      state.lastFingerprint.set(key, row.fingerprint);
      state.lastChangedAt.set(key, row.changedAt);
    }
  }
}

function persistSubmitted(state: UnsentComposerWatchState, path: string | undefined): void {
  if (!path) return;
  saveWatchStore(path, state);
}

export interface UnsentComposerSubmitDeps {
  readonly [key: string]: unknown;
  readonly listWorkers: () => { ok: true; workers: readonly RuntimeWorker[] } | { ok: false; reason: string };
  readonly listWorkersAsync?: () => PromiseLike<
    { ok: true; workers: readonly RuntimeWorker[] } | { ok: false; reason: string }
  >;
  readonly read: (worker: RuntimeWorkerIdentity) =>
    | { ok: true; lines: readonly string[]; source: 'screen' }
    | { ok: false; reason: string };
  readonly readAsync?: (worker: RuntimeWorkerIdentity) => PromiseLike<
    | { ok: true; lines: readonly string[]; source: 'screen' }
    | { ok: false; reason: string }
  >;
  readonly submit: (worker: RuntimeWorkerIdentity) => RuntimeDispatchResult;
  readonly composerFamily?: (worker: RuntimeWorkerIdentity) => RuntimeComposerFamilyObservation | undefined;
  readonly composerControl?: (worker: RuntimeWorkerIdentity) => RuntimeComposerControl | undefined;
  readonly liveness?: (worker: RuntimeWorkerIdentity, observationWindowMs: number) =>
    RuntimeLiveness;
  readonly sleepAsync?: (milliseconds: number) => PromiseLike<void>;
  readonly sleep?: (milliseconds: number) => void;
  readonly now?: () => number;
  readonly sentStorePath?: string;
}

export interface UnsentComposerSubmitInput {
  readonly terminals?: readonly string[];
  readonly sentText?: string;
  readonly dryRun?: boolean;
  readonly watch?: boolean;
  readonly intervalMs?: number;
}

interface DeliveryTerminalSubmitResolver {
  findWorkerById(
    id: string,
  ): ReturnType<RuntimeAdapter['findWorkerById']>;
}

interface OrcaInboxMessageRow {
  readonly id?: string;
  readonly run_id?: string;
  readonly to_handle?: string;
  readonly read?: number | boolean;
  readonly created_at?: string | number;
}

interface OrcaInboxFullResult {
  readonly messages?: readonly OrcaInboxMessageRow[];
}

interface OrcaRunShowResult {
  readonly run?: {
    readonly id?: string;
    readonly coordinator_handle?: string;
    readonly coordinator_pane_key?: string;
  };
}

interface DeliveryMessage {
  readonly id: string;
  readonly runId: string;
  readonly recipient: string;
  readonly consumed: boolean;
}

interface DeliveryPointerSubmitOptions {
  readonly reconcileLedgerPath?: string;
  readonly reconcileLockPath?: string;
  readonly now?: () => number;
}

interface EpisodeOrigin {
  readonly pid: number;
  readonly repoRoot: string;
}

interface EpisodeRecord {
  readonly messageId: string;
  readonly runId: string;
  readonly recipient: string;
  readonly workerKey: string;
  readonly stableKey?: string;
  readonly firstSeenAt?: number;
  readonly origin?: EpisodeOrigin;
  readonly nextEligibleAt: number;
  readonly backoffMs?: number;
  readonly reason?: string;
  readonly state: 'claimed' | 'pointer-visible' | 'confirmed' | 'refused';
}

interface StalePointerObservation {
  readonly fingerprint: string;
  readonly firstSeenAt: number;
}

interface PersistedReconcileState {
  readonly messages: Record<string, number>;
  readonly episodes: Record<string, EpisodeRecord>;
  staleObservations?: Record<string, StalePointerObservation>;
  submittedFingerprint?: Record<string, string>;
  unresolvedTargets?: Record<string, number>;
  /** Recipients whose Orca Dispatch is completed or failed; mail to them is never deliverable. */
  settledTargets?: Record<string, number>;
}

function recipientEpisodeKey(worker: RuntimeWorker): string {
  const stableKey = worker.stableKey?.trim();
  return stableKey ? `stable\u0000${stableKey}` : workerKey(worker.identity);
}

function episodeKey(message: DeliveryMessage, worker: RuntimeWorker): string {
  return `${recipientEpisodeKey(worker)}\u0000message\u0000${message.id}`;
}

function pointerLedgerKey(message: DeliveryMessage, worker: RuntimeWorker): string {
  return `${recipientEpisodeKey(worker)}\u0000pointer\u0000${buildDeliveryPointer(message)}`;
}

function hasPendingPointerClaim(
  state: PersistedReconcileState | undefined,
  message: DeliveryMessage,
  worker: RuntimeWorker,
  now: number,
  currentKey: string,
 ): boolean {
  const targetPointerKey = pointerLedgerKey(message, worker);
  const targetWorkerKey = workerKey(worker.identity);
  return state !== undefined && Object.entries(state.episodes).some(([key, episode]) => {
    if (key === currentKey || episode.state !== 'pointer-visible' || episode.workerKey !== targetWorkerKey) return false;
    if (now >= episode.nextEligibleAt) return false;
    return pointerLedgerKey({
      id: episode.messageId,
      runId: episode.runId,
      recipient: episode.recipient,
      consumed: false,
    }, worker) === targetPointerKey;
  });
}

function loadReconcileState(path: string): PersistedReconcileState {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object') return { messages: {}, episodes: {}, staleObservations: {}, submittedFingerprint: {} };
    const record = parsed as Record<string, unknown>;
    const messages: Record<string, number> = {};
    const episodes: Record<string, EpisodeRecord> = {};
    const staleObservations: Record<string, StalePointerObservation> = {};
    const submittedFingerprint: Record<string, string> = {};
    const messageSource = record.messages && typeof record.messages === 'object'
      ? record.messages as Record<string, unknown>
      : record;
    for (const [id, value] of Object.entries(messageSource)) {
      if (typeof value === 'number' && Number.isFinite(value)) messages[id] = value;
    }
    if (record.episodes && typeof record.episodes === 'object') {
      for (const [key, value] of Object.entries(record.episodes as Record<string, unknown>)) {
        if (!value || typeof value !== 'object') continue;
        const row = value as Partial<EpisodeRecord> & { readonly sealed?: unknown; readonly state?: unknown };
        if (
          typeof row.messageId === 'string' && row.messageId
          && typeof row.runId === 'string' && row.runId
          && typeof row.recipient === 'string' && row.recipient
          && typeof row.workerKey === 'string' && row.workerKey
          && typeof row.nextEligibleAt === 'number' && Number.isFinite(row.nextEligibleAt)
          && (row.backoffMs === undefined || (typeof row.backoffMs === 'number' && Number.isFinite(row.backoffMs)))
        ) episodes[key] = {
          messageId: row.messageId,
          runId: row.runId,
          recipient: row.recipient,
          workerKey: row.workerKey,
          ...(typeof row.stableKey === 'string' && row.stableKey.trim() ? { stableKey: row.stableKey.trim() } : {}),
          ...(typeof row.firstSeenAt === 'number' && Number.isFinite(row.firstSeenAt) ? { firstSeenAt: row.firstSeenAt } : {}),
          ...(row.origin && typeof row.origin === 'object'
            && typeof (row.origin as { readonly pid?: unknown }).pid === 'number'
            && Number.isFinite((row.origin as { readonly pid: number }).pid)
            && typeof (row.origin as { readonly repoRoot?: unknown }).repoRoot === 'string'
            && (row.origin as { readonly repoRoot: string }).repoRoot.trim()
              ? { origin: {
                pid: (row.origin as { readonly pid: number }).pid,
                repoRoot: (row.origin as { readonly repoRoot: string }).repoRoot.trim(),
              } }
              : {}),
          ...(typeof row.reason === 'string' && row.reason.trim() ? { reason: row.reason.trim() } : {}),
          nextEligibleAt: row.nextEligibleAt,
          ...(typeof row.backoffMs === 'number' ? { backoffMs: row.backoffMs } : {}),
          state: row.state === 'confirmed' || row.sealed === true
            ? 'confirmed'
            : row.state === 'pointer-visible'
              ? 'pointer-visible'
              : row.state === 'refused'
                ? 'refused'
                : 'claimed',
        };
      }
    }
    if (record.staleObservations && typeof record.staleObservations === 'object' && !Array.isArray(record.staleObservations)) {
      for (const [key, value] of Object.entries(record.staleObservations as Record<string, unknown>)) {
        if (!value || typeof value !== 'object') continue;
        const row = value as { readonly fingerprint?: unknown; readonly firstSeenAt?: unknown };
        if (typeof row.fingerprint === 'string' && row.fingerprint.trim() && typeof row.firstSeenAt === 'number' && Number.isFinite(row.firstSeenAt)) {
          staleObservations[key] = { fingerprint: row.fingerprint, firstSeenAt: row.firstSeenAt };
        }
      }
    }
    if (record.submittedFingerprint && typeof record.submittedFingerprint === 'object' && !Array.isArray(record.submittedFingerprint)) {
      for (const [key, value] of Object.entries(record.submittedFingerprint as Record<string, unknown>)) {
        if (typeof value === 'string' && value.trim()) submittedFingerprint[key] = value;
      }
    }
    const unresolvedTargets: Record<string, number> = {};
    if (record.unresolvedTargets && typeof record.unresolvedTargets === 'object' && !Array.isArray(record.unresolvedTargets)) {
      for (const [key, value] of Object.entries(record.unresolvedTargets as Record<string, unknown>)) {
        if (typeof value === 'number' && Number.isFinite(value)) unresolvedTargets[key] = value;
      }
    }
    const settledTargets: Record<string, number> = {};
    if (record.settledTargets && typeof record.settledTargets === 'object' && !Array.isArray(record.settledTargets)) {
      for (const [key, value] of Object.entries(record.settledTargets as Record<string, unknown>)) {
        if (typeof value === 'number' && Number.isFinite(value)) settledTargets[key] = value;
      }
    }
    return { messages, episodes, staleObservations, submittedFingerprint, unresolvedTargets, settledTargets };
  } catch {
    return { messages: {}, episodes: {}, staleObservations: {}, submittedFingerprint: {}, unresolvedTargets: {}, settledTargets: {} };
  }
}

type RunPaneKeys = Record<string, { readonly handle: string; readonly paneKey: string }>;

function loadRunPaneKeys(path: string): RunPaneKeys {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return {};
    const keys: RunPaneKeys = {};
    for (const [runId, value] of Object.entries(parsed)) {
      const entry = value as { handle?: unknown; paneKey?: unknown };
      if (typeof entry?.handle === 'string' && typeof entry.paneKey === 'string') {
        keys[runId] = { handle: entry.handle, paneKey: entry.paneKey };
      }
    }
    return keys;
  } catch {
    return {};
  }
}

function saveReconcileState(path: string, state: PersistedReconcileState): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify({
    messages: state.messages,
    episodes: state.episodes,
    staleObservations: state.staleObservations ?? {},
    submittedFingerprint: state.submittedFingerprint ?? {},
    unresolvedTargets: state.unresolvedTargets ?? {},
    settledTargets: state.settledTargets ?? {},
  }) + '\n');
}

interface DeliveryMessageSubmitDeps {
  readonly readInbox?: () => OrcaJsonResponse<OrcaInboxFullResult>;
  readonly lookupMessage: (messageId: string) =>
    | { readonly ok: true; readonly message: DeliveryMessage }
    | { readonly ok: false; readonly reason: string };
  readonly resolveWorker: (message: DeliveryMessage) =>
    | { readonly ok: true; readonly worker: RuntimeWorker | null }
    | { readonly ok: false; readonly reason: string };
  readonly isMessageRetrievable?: (message: DeliveryMessage, worker: RuntimeWorker) =>
    | { readonly ok: true }
    | { readonly ok: false; readonly reason: string };
  readonly observeRetrievableMessageIds?: (worker: RuntimeWorker) =>
    | { readonly ok: true; readonly messageIds: ReadonlySet<string> }
    | { readonly ok: false; readonly reason: string };
  readonly submitDeps: UnsentComposerSubmitDeps;
  readonly pointerWriteLedger?: Map<string, number>;
  readonly reconcileClock?: () => number;
  readonly episodeStatePath?: string;
  readonly episodeLockPath?: string;
  readonly episodeState?: PersistedReconcileState;
}

export interface OrchestrationMailDeliveryEvidence {
  readonly workerGeneration: string;
  readonly runId: string;
  readonly messageId: string;
  readonly delivery: 'delivered-looking';
  readonly terminalReceipt: 'unproven';
}

export interface OrchestrationMailReconcileResult {
  readonly ok: boolean;
  readonly attempted: number;
  readonly nudged: number;
  readonly skipped: number;
  readonly reasons: readonly string[];
  readonly deliveryEvidence: readonly OrchestrationMailDeliveryEvidence[];
}

export interface UnsentComposerWatchState {
  readonly lastFingerprint: Map<string, string>;
  readonly lastChangedAt: Map<string, number>;
  readonly submittedFingerprint: Map<string, string>;
  readonly ambiguousSubmittedFingerprints: Map<string, Set<string>>;
}

export interface UnsentComposerTerminalResult {
  readonly terminal: string;
  readonly generation: string;
  readonly ok: boolean;
  readonly unsent: boolean;
  readonly enter: boolean;
  readonly reason: string;
  readonly dispatchStatus?: RuntimeDispatchResult['status'];
}

export interface UnsentComposerSubmitResult {
  readonly ok: boolean;
  readonly dryRun: boolean;
  readonly watch: boolean;
  readonly terminals: UnsentComposerTerminalResult[];
}

export function createUnsentComposerWatchState(): UnsentComposerWatchState {
  return {
    lastFingerprint: new Map(),
    lastChangedAt: new Map(),
    submittedFingerprint: new Map(),
    ambiguousSubmittedFingerprints: new Map(),
  };
}

function clearObservation(state: UnsentComposerWatchState, key: string): void {
  state.lastFingerprint.delete(key);
  state.lastChangedAt.delete(key);
}

type ComposerReadResult = ReturnType<UnsentComposerSubmitDeps['read']>;

function currentLiveness(
  deps: UnsentComposerSubmitDeps,
  identity: RuntimeWorkerIdentity,
): RuntimeLiveness {
  // Older test-only callers have no liveness seam; production adapters always do.
  return deps.liveness?.(identity, DELIVERY_LIVENESS_WINDOW_MS) ?? 'idle';
}

function livenessDeferral(
  identity: RuntimeWorkerIdentity,
  status: RuntimeLiveness,
): UnsentComposerTerminalResult {
  return {
    terminal: identity.id,
    generation: identity.generation,
    ok: true,
    unsent: true,
    enter: false,
    reason: `worker_${status}`,
  };
}

function settleComposerObservation(
  worker: RuntimeWorker,
  input: UnsentComposerSubmitInput,
  deps: UnsentComposerSubmitDeps,
  state: UnsentComposerWatchState,
  shown: ComposerReadResult,
  allowAmbiguousRetry = false,
  allowNonIdle = false,
  requireConsumption = false,
  _submitCount = 1,
 ): UnsentComposerTerminalResult {
  const identity = worker.identity;
  const key = workerKey(identity);
  const base = { terminal: identity.id, generation: identity.generation };
  const family = deps.composerFamily?.(identity);
  if (!family || family.status === 'unbound') {
    return {
      ...base,
      ok: false,
      unsent: true,
      enter: false,
      reason: family?.status === 'unbound' ? family.reason : 'composer_family_unbound',
    };
  }
  const openCodeControl = family.family === 'opencode'
    ? deps.composerControl?.(identity)
    : undefined;
  if (family.family === 'opencode' && openCodeControl?.kind !== 'opencode-http') {
    return { ...base, ok: false, unsent: true, enter: false, reason: 'opencode_control_unbound' };
  }
  if (!shown.ok) {
    return { ...base, ok: false, unsent: false, enter: false, reason: shown.reason };
  }
  const preview = shown.lines.join('\n');
  const kind = classifyCursorComposer(preview);
  const sentText = family.family === 'non-opencode'
    && (family.agentIdentity?.toLowerCase() === 'cursor' || /(?:^|[\/\s])(?:cursor-agent|cursor)(?:\s|$)/iu.test(family.command))
    ? input.sentText : undefined;
  const fingerprint = cursorComposerSubmissionFingerprint(preview, sentText);
  const callerText = fingerprint?.startsWith('sent-text:') === true;
  if (kind === 'empty' && !fingerprint) {
    clearObservation(state, key);
    if (!state.ambiguousSubmittedFingerprints.has(key)) state.submittedFingerprint.delete(key);
    return { ...base, ok: true, unsent: false, enter: false, reason: requireConsumption ? 'pointer_consumed' : 'composer_empty' };
  }
  if (!fingerprint) {
    clearObservation(state, key);
    return {
      ...base,
      ok: true,
      unsent: true,
      enter: false,
      reason: 'composer_not_orchestration_pointer',
    };
  }
  const ambiguous = state.ambiguousSubmittedFingerprints.get(key)?.has(fingerprint) ?? false;
  if (
    (state.submittedFingerprint.get(key) === fingerprint && !(allowAmbiguousRetry && ambiguous))
    || (ambiguous && !allowAmbiguousRetry)
  ) {
    return { ...base, ok: true, unsent: true, enter: false, reason: 'already_submitted' };
  }
  if (input.dryRun) {
    return { ...base, ok: true, unsent: true, enter: false, reason: 'dry_run' };
  }
  if (family.family === 'opencode') {
    const beforeLiveness = currentLiveness(deps, identity);
    if (beforeLiveness === 'gone' || beforeLiveness === 'unknown') {
      return livenessDeferral(identity, beforeLiveness);
    }
    const pointer = exactOrchestrationPointer(preview);
    if (!pointer || !openCodeControl) {
      return { ...base, ok: false, unsent: true, enter: false, reason: 'opencode_control_unbound' };
    }
    const submitted = openCodeControl.dispatch({
      worker: identity,
      action: 'submit-prompt',
      text: pointer.text,
    });
    if (submitted.status === 'send_failed') {
      state.submittedFingerprint.delete(key);
      return { ...base, ok: false, unsent: true, enter: false, reason: submitted.reason, dispatchStatus: submitted.status };
    }
    if (submitted.status === 'dispatch_unknown') {
      const fingerprints = state.ambiguousSubmittedFingerprints.get(key) ?? new Set<string>();
      fingerprints.add(fingerprint);
      state.ambiguousSubmittedFingerprints.set(key, fingerprints);
      state.submittedFingerprint.set(key, fingerprint);
      return { ...base, ok: true, unsent: true, enter: false, reason: submitted.reason, dispatchStatus: submitted.status };
    }
    state.submittedFingerprint.set(key, fingerprint);
    const fingerprints = state.ambiguousSubmittedFingerprints.get(key);
    fingerprints?.delete(fingerprint);
    if (fingerprints?.size === 0) state.ambiguousSubmittedFingerprints.delete(key);
    return { ...base, ok: true, unsent: true, enter: true, reason: 'enter_sent', dispatchStatus: submitted.status };
  }
  const beforeLiveness = currentLiveness(deps, identity);
  if (beforeLiveness !== 'idle' && !(allowNonIdle && beforeLiveness !== 'gone')) {
    return livenessDeferral(identity, beforeLiveness);
  }

  const submitted = deps.submit(identity);
  if (submitted.status === 'send_failed') {
    state.submittedFingerprint.delete(key);
    return { ...base, ok: false, unsent: true, enter: false, reason: submitted.reason, dispatchStatus: submitted.status };
  }
  if (!deps.liveness && submitted.status === 'dispatch_unknown') {
    const fingerprints = state.ambiguousSubmittedFingerprints.get(key) ?? new Set<string>();
    fingerprints.add(fingerprint);
    state.ambiguousSubmittedFingerprints.set(key, fingerprints);
    state.submittedFingerprint.set(key, fingerprint);
    return { ...base, ok: true, unsent: true, enter: false, reason: submitted.reason, dispatchStatus: submitted.status };
  }

  // Transport acceptance is not submission evidence. For delivery, the exact
  // pointer must disappear from the observable composer after Enter; a busy
  // liveness result alone is not a submission witness.
  const afterShown = deps.liveness || requireConsumption || callerText
    ? deps.read(identity)
    : { ok: true as const, lines: [], source: 'screen' as const };
  const afterLiveness = deps.liveness ? currentLiveness(deps, identity) : 'busy';
  const afterFingerprint = afterShown.ok
    ? cursorComposerSubmissionFingerprint(afterShown.lines.join('\n'), sentText)
    : undefined;
  const consumed = afterShown.ok && afterFingerprint !== fingerprint;
  const started = requireConsumption || callerText
    ? consumed
    : afterShown.ok && afterLiveness === 'busy';
  if (!started) {
    const fingerprints = state.ambiguousSubmittedFingerprints.get(key) ?? new Set<string>();
    fingerprints.add(fingerprint);
    state.ambiguousSubmittedFingerprints.set(key, fingerprints);
    state.submittedFingerprint.set(key, fingerprint);
    return {
      ...base,
      ok: false,
      unsent: true,
      enter: false,
      reason: 'submission_unconfirmed',
      dispatchStatus: submitted.status,
    };
  }

  state.submittedFingerprint.set(key, fingerprint);
  const fingerprints = state.ambiguousSubmittedFingerprints.get(key);
  fingerprints?.delete(fingerprint);
  if (fingerprints?.size === 0) state.ambiguousSubmittedFingerprints.delete(key);
  return { ...base, ok: true, unsent: true, enter: true, reason: 'enter_sent', dispatchStatus: submitted.status };
}

function submitOne(
  worker: RuntimeWorker,
  input: UnsentComposerSubmitInput,
  deps: UnsentComposerSubmitDeps,
  state: UnsentComposerWatchState,
): UnsentComposerTerminalResult {
  return settleComposerObservation(worker, input, deps, state, deps.read(worker.identity));
}

async function submitOneAsync(
  worker: RuntimeWorker,
  input: UnsentComposerSubmitInput,
  deps: UnsentComposerSubmitDeps,
  state: UnsentComposerWatchState,
): Promise<UnsentComposerTerminalResult> {
  const shown = deps.readAsync
    ? await deps.readAsync(worker.identity)
    : deps.read(worker.identity);
  return settleComposerObservation(worker, input, deps, state, shown);
}

export function submitUnsentCursorComposer(
  input: UnsentComposerSubmitInput = {},
  deps: UnsentComposerSubmitDeps,
  state: UnsentComposerWatchState = createUnsentComposerWatchState(),
): UnsentComposerSubmitResult {
  hydrateSubmitted(state, deps.sentStorePath);
  const dryRun = Boolean(input.dryRun);
  const watch = Boolean(input.watch);
  const listed = deps.listWorkers();
  if (!listed.ok) {
    return {
      ok: false,
      dryRun,
      watch,
      terminals: [{
        terminal: '',
        generation: '',
        ok: false,
        unsent: false,
        enter: false,
        reason: listed.reason,
      }],
    };
  }
  const requested = (input.terminals ?? []).map((handle) => handle.trim()).filter(Boolean);
  const workers = requested.length === 0
    ? listed.workers
    : listed.workers.filter((worker) => requested.includes(worker.identity.id));
  const terminals = workers.map((worker) => submitOne(worker, { ...input, watch }, deps, state));
  persistSubmitted(state, deps.sentStorePath);
  return {
    ok: terminals.every((row) => row.ok),
    dryRun,
    watch,
    terminals,
  };
}

function sleepSync(milliseconds: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Math.max(1, milliseconds));
}

export function submitUnsentCursorComposerOnce(
  input: UnsentComposerSubmitInput = {},
  deps: UnsentComposerSubmitDeps,
  state: UnsentComposerWatchState = createUnsentComposerWatchState(),
): UnsentComposerSubmitResult {
  const result = submitUnsentCursorComposer({ ...input, watch: true }, deps, state);
  return { ...result, watch: false };
}

function sleepAsync(milliseconds: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, milliseconds));
}

export function buildDeliveryPointer(message: DeliveryMessage): string {
  const check = message.recipient.startsWith('dispatch:')
    ? 'orca orchestration check'
    : message.recipient.startsWith('run:')
      ? `orca orchestration check --run ${message.runId}`
      : message.recipient.startsWith('term_')
        ? `orca orchestration check --terminal ${message.recipient}`
        : `orca orchestration check --run ${message.runId}`;
  const prose = message.recipient.startsWith('run:')
    ? 'Read orchestration mail, check the fleet, and clear blockers so the fleet does not idle.'
    : 'Read and act on your orchestration message.';
  return `You have 1 orchestration message. ${prose} Run \`${check}\`.`;
}

function pointerMatchesDelivery(
  pointer: string,
  message: DeliveryMessage,
  worker: RuntimeWorker,
 ): boolean {
  if (message.recipient.startsWith('dispatch:')) return pointer === 'orca orchestration check';
  if (message.recipient.startsWith('run:')) {
    const runId = message.recipient.slice('run:'.length).trim();
    return runId === message.runId && pointer === `orca orchestration check --run ${runId}`;
  }
  if (message.recipient.startsWith('term_')) {
    return worker.identity.id === message.recipient
      && pointer === `orca orchestration check --terminal ${message.recipient}`;
  }
  return false;
}

/** Immediate delivery-scoped observation plus one bounded render-race retry. */
export async function submitUnsentCursorComposerOnceForWorker(
  worker: RuntimeWorker,
  deps: UnsentComposerSubmitDeps,
  state: UnsentComposerWatchState = createUnsentComposerWatchState(),
  allowNonIdle = false,
  requireConsumption = false,
 ): Promise<UnsentComposerSubmitResult> {
  let shown = deps.readAsync
    ? await deps.readAsync(worker.identity)
    : deps.read(worker.identity);
  if (shown.ok && classifyCursorComposer(shown.lines.join('\n')) === 'empty') {
    await (deps.sleepAsync ?? sleepAsync)(DELIVERY_RENDER_GRACE_MS);
    shown = deps.readAsync
      ? await deps.readAsync(worker.identity)
      : deps.read(worker.identity);
  }
  const terminal = settleComposerObservation(
    worker,
    { watch: true },
    deps,
    state,
    shown,
    true,
    allowNonIdle,
    requireConsumption,
  );
  return {
    ok: terminal.ok,
    dryRun: false,
    watch: false,
    terminals: [terminal],
  };
}

/** Resolve one live terminal identity, then apply the bounded delivery reaction. */
export async function submitUnsentCursorComposerDeliveryForTerminal(
  terminal: string,
  resolver: DeliveryTerminalSubmitResolver,
  deps: UnsentComposerSubmitDeps,
): Promise<UnsentComposerSubmitResult> {
  const handle = terminal.trim();
  if (!handle) {
    return {
      ok: false,
      dryRun: false,
      watch: false,
      terminals: [{
        terminal: '',
        generation: '',
        ok: false,
        unsent: false,
        enter: false,
        reason: 'runtime_worker_id_missing',
      }],
    };
  }
  const resolved = resolver.findWorkerById(handle);
  if (resolved.status !== 'ok') {
    return {
      ok: false,
      dryRun: false,
      watch: false,
      terminals: [{
        terminal: handle,
        generation: '',
        ok: false,
        unsent: false,
        enter: false,
        reason: resolved.reason,
      }],
    };
  }
  if (resolved.value === null) {
    return {
      ok: true,
      dryRun: false,
      watch: false,
      terminals: [{
        terminal: handle,
        generation: '',
        ok: true,
        unsent: false,
        enter: false,
        reason: 'worker_gone',
      }],
    };
  }
  return submitUnsentCursorComposerOnceForWorker(resolved.value, deps);
}

function deliveryNoEffect(
  reason: string,
  worker?: RuntimeWorker,
  ok = true,
): UnsentComposerSubmitResult {
  return {
    ok,
    dryRun: false,
    watch: false,
    terminals: [{
      terminal: worker?.identity.id ?? '',
      generation: worker?.identity.generation ?? '',
      ok,
      unsent: false,
      enter: false,
      reason,
    }],
  };
}

function deliveryMessageFromInboxRow(row: OrcaInboxMessageRow):
  | { readonly ok: true; readonly message: DeliveryMessage }
  | { readonly ok: false; readonly reason: string } {
  const id = row.id?.trim() ?? '';
  const runId = row.run_id?.trim() ?? '';
  const recipient = row.to_handle?.trim() ?? '';
  if (!id || !runId || !recipient) return { ok: false, reason: 'orchestration_message_binding_incomplete' };
  return {
    ok: true,
    message: {
      id,
      runId,
      recipient,
      consumed: row.read === 1 || row.read === true,
    },
  };
}

function episodeStateRank(state: EpisodeRecord['state']): number {
  return state === 'confirmed' ? 3 : state === 'pointer-visible' ? 2 : 1;
}

function migrateLegacyEpisodeKeys(
  state: PersistedReconcileState,
  unreadEpisodeKeysByMessage: ReadonlyMap<string, string>,
 ): void {
  for (const [messageId, currentKey] of unreadEpisodeKeysByMessage) {
    const legacy = Object.entries(state.episodes).find(([candidateKey, candidate]) =>
      candidateKey !== currentKey && candidate.messageId === messageId);
    if (!legacy) continue;
    const current = state.episodes[currentKey];
    if (!current || episodeStateRank(legacy[1].state) > episodeStateRank(current.state)) {
      state.episodes[currentKey] = legacy[1];
    }
    delete state.episodes[legacy[0]];
  }
}

function releaseClaimsForConsumedMessages(
  state: PersistedReconcileState,
  activeMessageIds: ReadonlySet<string>,
  activeEpisodeKeys: ReadonlySet<string>,
): void {
  for (const [key, episode] of Object.entries(state.episodes)) {
    if (activeEpisodeKeys.has(key) && !activeMessageIds.has(episode.messageId)) {
      delete state.episodes[key];
    }
  }
}

function releaseEpisodeWhenMailboxEmpty(
  state: PersistedReconcileState,
  deps: DeliveryMessageSubmitDeps,
  message: DeliveryMessage,
): void {
  const response = deps.readInbox?.();
  if (!response?.ok) return;
  const resolved = deps.resolveWorker(message);
  if (!resolved.ok || !resolved.worker) return;
  const mailboxKey = episodeKey(message, resolved.worker);
  const hasUnreadSibling = (response.result?.messages ?? []).some((row) => {
    if (row.read === 1 || row.read === true) return false;
    const parsed = deliveryMessageFromInboxRow(row);
    if (!parsed.ok) return false;
    const sibling = deps.resolveWorker(parsed.message);
    return sibling.ok
      && sibling.worker !== null
      && episodeKey(parsed.message, sibling.worker) === mailboxKey;
  });
  if (!hasUnreadSibling) {
    for (const [key, episode] of Object.entries(state.episodes)) {
      if (key === mailboxKey || episode.messageId === message.id) delete state.episodes[key];
    }
  }
}

/** Bind one Orca message to one exact recipient, then submit its visible pointer. */
export async function submitOrcaMessageDeliveryPointer(
  messageId: string,
  deps: DeliveryMessageSubmitDeps,
  options: DeliveryPointerSubmitOptions = {},
): Promise<UnsentComposerSubmitResult> {
  const id = messageId.trim();
  if (!id) return deliveryNoEffect('orchestration_message_id_missing', undefined, false);
  const statePath = options.reconcileLedgerPath ?? deps.episodeStatePath;
  const lockPath = options.reconcileLockPath ?? deps.episodeLockPath;
  if (!statePath) {
    const found = deps.lookupMessage(id);
    if (!found.ok) return deliveryNoEffect(found.reason, undefined, false);
    const result = await submitOrcaMessageDeliveryPointerForMessage(found.message, deps);
    if (found.message.consumed && deps.episodeState) releaseEpisodeWhenMailboxEmpty(deps.episodeState, deps, found.message);
    return result;
  }
  const held = tryAcquireHeldFileLock(lockPath ?? ORCHESTRATION_RECONCILE_LOCK_PATH);
  if (!held.acquired) return deliveryNoEffect(`reconcile_lock_${held.reason}`, undefined, false);
  replaceLockedFileContents(held.descriptor, `${process.pid}\n`);
  try {
    const current = options.now?.() ?? deps.reconcileClock?.() ?? Date.now();
    const state = loadReconcileState(statePath);
    const found = deps.lookupMessage(id);
    if (!found.ok) return deliveryNoEffect(found.reason, undefined, false);
    let result: UnsentComposerSubmitResult;
    if (found.message.consumed) {
      result = deliveryNoEffect('delivery_already_consumed');
    } else {
      const resolved = deps.resolveWorker(found.message);
      if (!resolved.ok) {
        result = deliveryNoEffect(resolved.reason, undefined, false);
      } else if (!resolved.worker) {
        result = deliveryNoEffect('worker_gone');
      } else {
        let eligible = true;
        let eligibilityReason = 'orchestration_message_unretrievable';
        if (deps.isMessageRetrievable) {
          const observed = deps.isMessageRetrievable(found.message, resolved.worker);
          eligible = observed.ok;
          if (!observed.ok) eligibilityReason = observed.reason;
        } else if (deps.observeRetrievableMessageIds) {
          const observed = deps.observeRetrievableMessageIds(resolved.worker);
          eligible = observed.ok && observed.messageIds.has(found.message.id);
          if (!observed.ok) eligibilityReason = observed.reason;
        }
        result = !eligible
          ? deliveryNoEffect(eligibilityReason, resolved.worker, false)
          : await submitOrcaMessageDeliveryPointerForMessage(found.message, {
            ...deps,
            resolveWorker: () => resolved,
            reconcileClock: options.now ?? deps.reconcileClock ?? (() => current),
            episodeStatePath: statePath,
            episodeLockPath: lockPath,
            episodeState: state,
          });
      }
    }
    state.messages[id] = current;
    if (found.message.consumed || result.terminals[0]?.reason === 'worker_gone' || result.terminals[0]?.reason?.includes('unretrievable') || result.terminals[0]?.reason === 'orchestration_message_unretrievable') {
      releaseEpisodeWhenMailboxEmpty(state, deps, found.message);
    }
    saveReconcileState(statePath, state);
    return result;
  } finally {
    releaseHeldFileLock(held.descriptor);
  }
}
async function submitOrcaMessageDeliveryPointerForMessage(
  message: DeliveryMessage,
  deps: DeliveryMessageSubmitDeps,
  allowConsumedRetry = false,
): Promise<UnsentComposerSubmitResult> {
  if (message.consumed && !allowConsumedRetry) return deliveryNoEffect('delivery_already_consumed');
  const resolved = deps.resolveWorker(message);
  if (!resolved.ok) return deliveryNoEffect(resolved.reason, undefined, false);
  if (resolved.worker === null) return deliveryNoEffect('worker_gone');
  const worker = resolved.worker;
  if (!worker.identity.runtime || !worker.identity.id.trim() || !worker.identity.generation.trim()) {
    return deliveryNoEffect('orchestration_worker_identity_incomplete', worker, false);
  }
  const pointer = buildDeliveryPointer(message);
  const key = episodeKey(message, worker);
  const stableKey = worker.stableKey?.trim();
  const pointerKey = pointerLedgerKey(message, worker);
  if (deps.pointerWriteLedger?.has(pointerKey)) return deliveryNoEffect('orchestration_episode_already_claimed', worker, false);
  const now = deps.reconcileClock?.() ?? Date.now();
  let state = deps.episodeState;
  if (!state && deps.episodeStatePath) state = loadReconcileState(deps.episodeStatePath);
  let existing = state?.episodes[key];
  // Migrate any pre-message-key claim for the same message without sharing it with siblings.
  if (!existing && state) {
    const legacy = Object.entries(state.episodes).find(([candidate, row]) =>
      candidate !== key && row.messageId === message.id);
    if (legacy) {
      existing = {
        ...legacy[1],
        workerKey: workerKey(worker.identity),
        ...(stableKey ? { stableKey } : {}),
      };
      state.episodes[key] = existing;
      delete state.episodes[legacy[0]];
    }
  }
  const firstSeenAt = existing?.firstSeenAt ?? now;
  const origin = existing?.origin ?? { pid: process.pid, repoRoot: process.cwd() };
  if (existing?.state === 'refused') {
    const refusalReason = existing.reason ?? 'pointer_absent_orca_did_not_notify';
    if (now < existing.nextEligibleAt) return deliveryNoEffect(refusalReason, worker, false);
    if (state) delete state.episodes[key];
    existing = undefined;
  }
  // A claimed episode is an in-flight lease; if its process died, reclaim it under the ledger lock.
  if (existing?.state === 'claimed') {
    if (state) delete state.episodes[key];
    existing = undefined;
  }
  if (state && hasPendingPointerClaim(state, message, worker, now, key)) {
    return deliveryNoEffect('orchestration_episode_already_claimed', worker, false);
  }

  const family = deps.submitDeps.composerFamily?.(worker.identity);
  if (!family || family.status === 'unbound') {
    const reason = family?.status === 'unbound' ? family.reason : 'composer_family_unbound';
    return deliveryNoEffect(reason, worker, false);
  }
  if (family?.status === 'known' && family.family === 'opencode') {
    const control = deps.submitDeps.composerControl?.(worker.identity);
    if (control?.kind !== 'opencode-http') {
      return deliveryNoEffect('opencode_control_unbound', worker, false);
    }
    const liveness = currentLiveness(deps.submitDeps, worker.identity);
    if (liveness === 'gone' || liveness === 'unknown') {
      return deliveryNoEffect(`worker_${liveness}`, worker);
    }

    if (existing?.state === 'confirmed') return deliveryNoEffect('orchestration_episode_already_delivered', worker, false);
    if (existing && now < existing.nextEligibleAt) return deliveryNoEffect('orchestration_episode_backoff', worker, false);
    const priorBackoff = existing?.backoffMs ?? ORCHESTRATION_RECONCILE_WINDOW_MS;
    const nextBackoff = Math.min(priorBackoff * 2, ORCHESTRATION_RECONCILE_MAX_BACKOFF_MS);
    if (existing) {
      const observedLiveness = currentLiveness(deps.submitDeps, worker.identity);
      if (observedLiveness !== 'idle' && observedLiveness !== 'busy') {
        return deliveryNoEffect(`worker_${observedLiveness}`, worker);
      }
      const base = { terminal: worker.identity.id, generation: worker.identity.generation };
      if (observedLiveness === 'busy') {
        if (state) {
          state.episodes[key] = { ...existing, state: 'confirmed' };
          if (deps.episodeStatePath && !deps.episodeState) saveReconcileState(deps.episodeStatePath, state);
        }
        return { ok: true, dryRun: false, watch: false, terminals: [{ ...base, unsent: true, enter: true, ok: true, reason: 'enter_sent' }] };
      }
      if (state) {
        state.episodes[key] = { ...existing, state: 'pointer-visible', nextEligibleAt: now + nextBackoff, backoffMs: nextBackoff };
        if (deps.episodeStatePath && !deps.episodeState) saveReconcileState(deps.episodeStatePath, state);
      }
      return { ok: false, dryRun: false, watch: false, terminals: [{ ...base, unsent: true, enter: false, ok: false, reason: 'submission_unconfirmed' }] };
    }
    if (state && !existing) {
      state.episodes[key] = {
        messageId: message.id,
        runId: message.runId,
        recipient: message.recipient,
        workerKey: workerKey(worker.identity),
        ...(stableKey ? { stableKey } : {}),
        firstSeenAt,
        origin,
        nextEligibleAt: now + priorBackoff,
        backoffMs: nextBackoff,
        state: 'claimed',
      };
      if (deps.episodeStatePath && !deps.episodeState) saveReconcileState(deps.episodeStatePath, state);
    }
    if (deps.pointerWriteLedger) deps.pointerWriteLedger.set(pointerKey, now);
    const createdClaim = !existing;
    const before = deps.submitDeps.readAsync
      ? await deps.submitDeps.readAsync(worker.identity)
      : deps.submitDeps.read(worker.identity);
    if (!before.ok) {
      if (state && createdClaim) {
        delete state.episodes[key];
        if (deps.episodeStatePath && !deps.episodeState) saveReconcileState(deps.episodeStatePath, state);
      }
      deps.pointerWriteLedger?.delete(pointerKey);
      return deliveryNoEffect(before.reason, worker, false);
    }
    const submitted = control.dispatch({ worker: worker.identity, action: 'submit-prompt', text: pointer });
    if (submitted.status === 'send_failed') {
      if (state && createdClaim) {
        delete state.episodes[key];
        if (deps.episodeStatePath && !deps.episodeState) saveReconcileState(deps.episodeStatePath, state);
      }
      deps.pointerWriteLedger?.delete(pointerKey);
      return { ok: false, dryRun: false, watch: false, terminals: [{ terminal: worker.identity.id, generation: worker.identity.generation, unsent: true, enter: false, ok: false, reason: submitted.reason, dispatchStatus: submitted.status }] };
    }
    const base = { terminal: worker.identity.id, generation: worker.identity.generation };
    if (state) state.episodes[key] = { ...state.episodes[key]!, state: 'pointer-visible' };
    if (submitted.status === 'dispatch_unknown') {
      if (deps.episodeStatePath && !deps.episodeState) saveReconcileState(deps.episodeStatePath, state!);
      return { ok: false, dryRun: false, watch: false, terminals: [{ ...base, unsent: true, enter: false, ok: false, reason: 'submission_unconfirmed', dispatchStatus: submitted.status }] };
    }
    if (liveness === 'busy') {
      if (state) {
        state.episodes[key] = { ...state.episodes[key]!, state: 'confirmed' };
        if (deps.episodeStatePath && !deps.episodeState) saveReconcileState(deps.episodeStatePath, state);
      }
      return { ok: true, dryRun: false, watch: false, terminals: [{ ...base, unsent: true, enter: true, ok: true, reason: 'enter_sent', dispatchStatus: submitted.status }] };
    }
    // Transport acceptance is not submission evidence for an idle worker. Re-read the pane and
    // require the observed idle-to-busy transition before recording confirmation.
    const afterShown = deps.submitDeps.liveness
      ? deps.submitDeps.read(worker.identity)
      : { ok: true as const, lines: [], source: 'screen' as const };
    const afterLiveness = deps.submitDeps.liveness
      ? currentLiveness(deps.submitDeps, worker.identity)
      : 'busy';
    if (!(afterShown.ok && afterLiveness === 'busy')) {
      if (deps.episodeStatePath && !deps.episodeState) saveReconcileState(deps.episodeStatePath, state!);
      return { ok: false, dryRun: false, watch: false, terminals: [{ ...base, unsent: true, enter: false, ok: false, reason: 'submission_unconfirmed', dispatchStatus: submitted.status }] };
    }
    const after = deps.submitDeps.readAsync
      ? await deps.submitDeps.readAsync(worker.identity)
      : deps.submitDeps.read(worker.identity);
    if (!after.ok || after.lines.join('\n') === before.lines.join('\n')) {
      return { ok: true, dryRun: false, watch: false, terminals: [{ ...base, unsent: true, enter: false, ok: true, reason: 'opencode_panel_visibility_unconfirmed', dispatchStatus: 'dispatch_unknown' }] };
    }
    if (state) {
      state.episodes[key] = { ...state.episodes[key]!, state: 'confirmed' };
      if (deps.episodeStatePath && !deps.episodeState) saveReconcileState(deps.episodeStatePath, state);
    }
    return { ok: true, dryRun: false, watch: false, terminals: [{ ...base, unsent: true, enter: true, ok: true, reason: 'enter_sent', dispatchStatus: submitted.status }] };
  }

  let shown = deps.submitDeps.readAsync
    ? await deps.submitDeps.readAsync(worker.identity)
    : deps.submitDeps.read(worker.identity);
  if (!shown.ok) return deliveryNoEffect(shown.reason, worker, false);
  let composerKind = classifyCursorComposer(shown.lines.join('\n'));
  if (composerKind === 'empty') {
    await (deps.submitDeps.sleepAsync ?? sleepAsync)(DELIVERY_RENDER_GRACE_MS);
    shown = deps.submitDeps.readAsync
      ? await deps.submitDeps.readAsync(worker.identity)
      : deps.submitDeps.read(worker.identity);
    if (!shown.ok) return deliveryNoEffect(shown.reason, worker, false);
    composerKind = classifyCursorComposer(shown.lines.join('\n'));
  }
  const preview = shown.lines.join('\n');
  const observedPointer = exactOrchestrationPointerFingerprint(preview);
  const previewUnrecognized = observedPointer === undefined && !isRecognizedComposerPreview(preview);
  const alreadyShown = observedPointer !== undefined;
  if (alreadyShown && !pointerMatchesDelivery(observedPointer, message, worker)) {
    return deliveryNoEffect('orchestration_pointer_target_mismatch', worker);
  }
  const contradicted = existing?.state === 'confirmed' && alreadyShown && now >= existing.nextEligibleAt;
  if (contradicted) {
    const liveness = currentLiveness(deps.submitDeps, worker.identity);
    if (liveness === 'gone') return deliveryNoEffect(`worker_${liveness}`, worker);
  }
  if (contradicted && state) {
    existing = { ...existing!, state: 'pointer-visible', nextEligibleAt: now };
    state.episodes[key] = existing;
  }
  if (existing?.state === 'confirmed' && !contradicted) {
    return deliveryNoEffect('orchestration_episode_already_delivered', worker, false);
  }
  const priorBackoff = existing?.backoffMs ?? ORCHESTRATION_RECONCILE_WINDOW_MS;
  const nextBackoff = Math.min(priorBackoff * 2, ORCHESTRATION_RECONCILE_MAX_BACKOFF_MS);
  if (existing && now < existing.nextEligibleAt) {
    return deliveryNoEffect('orchestration_episode_backoff', worker, false);
  }
  if (!alreadyShown && existing?.state !== 'pointer-visible') {
    const pointerAbsent = composerKind === 'empty' && !previewUnrecognized;
    const refusalReason = previewUnrecognized
      ? 'composer_preview_unrecognized'
      : pointerAbsent
        ? 'pointer_absent_orca_did_not_notify'
        : 'composer_not_orchestration_pointer';
    if (state) {
      state.episodes[key] = {
        messageId: message.id,
        runId: message.runId,
        recipient: message.recipient,
        workerKey: workerKey(worker.identity),
        ...(stableKey ? { stableKey } : {}),
        firstSeenAt,
        origin,
        reason: refusalReason,
        nextEligibleAt: pointerAbsent ? now + ORCHESTRATION_POINTER_ABSENT_BACKOFF_MS : now + nextBackoff,
        ...(pointerAbsent ? {} : { backoffMs: nextBackoff }),
        state: 'refused',
      };
      if (deps.episodeStatePath && !deps.episodeState) saveReconcileState(deps.episodeStatePath, state);
    }
    return deliveryNoEffect(refusalReason, worker);
  }
  if (composerKind !== 'empty' && !alreadyShown) {
    return deliveryNoEffect('composer_not_orchestration_pointer', worker);
  }

  const claimExists = Boolean(existing);
  if (!alreadyShown && !claimExists) {
    const liveness = currentLiveness(deps.submitDeps, worker.identity);
    if (liveness === 'gone') return deliveryNoEffect(`worker_${liveness}`, worker);
  }
  if (state && !existing) {
    state.episodes[key] = {
      messageId: message.id,
      runId: message.runId,
      recipient: message.recipient,
      workerKey: workerKey(worker.identity),
      ...(stableKey ? { stableKey } : {}),
      firstSeenAt,
      origin,
      nextEligibleAt: now + priorBackoff,
      backoffMs: nextBackoff,
      state: alreadyShown ? 'pointer-visible' : 'claimed',
    };
    if (deps.episodeStatePath && !deps.episodeState) saveReconcileState(deps.episodeStatePath, state);
  }
  let result: UnsentComposerSubmitResult;
  if (claimExists && existing?.state === 'pointer-visible' && !alreadyShown && composerKind === 'empty') {
    // A missing pointer after a prior claim is the consumption witness; do not re-Enter.
    const liveness = currentLiveness(deps.submitDeps, worker.identity);
    if (liveness === 'gone') return deliveryNoEffect(`worker_${liveness}`, worker);
    if (state) {
      state.episodes[key] = {
        ...existing!,
        state: 'confirmed',
        nextEligibleAt: now + ORCHESTRATION_RECONCILE_WINDOW_MS,
      };
      if (deps.episodeStatePath && !deps.episodeState) saveReconcileState(deps.episodeStatePath, state);
    }
    const base = { terminal: worker.identity.id, generation: worker.identity.generation };
    result = { ok: true, dryRun: false, watch: false, terminals: [{ ...base, unsent: true, enter: false, ok: true, reason: 'pointer_consumed' }] };
  } else {
    const terminal = settleComposerObservation(
      worker,
      { watch: true },
      deps.submitDeps,
      createUnsentComposerWatchState(),
      shown,
      true,
      true,
      true,
    );
    result = {
      ok: terminal.ok,
      dryRun: false,
      watch: false,
      terminals: [terminal],
    };
  }
  const terminal = result.terminals[0];
  if (state && (terminal?.reason === 'enter_sent' || terminal?.reason === 'pointer_consumed')) {
    state.episodes[key] = {
      ...state.episodes[key]!,
      reason: terminal.reason,
      state: 'confirmed',
      nextEligibleAt: now + ORCHESTRATION_RECONCILE_WINDOW_MS,
    };
  } else if (state && terminal?.reason === 'submission_unconfirmed') {
    state.episodes[key] = { ...state.episodes[key]!, state: 'pointer-visible', nextEligibleAt: now + priorBackoff, backoffMs: nextBackoff };
  } else if (state && terminal?.dispatchStatus === 'send_failed') {
    const { backoffMs: _backoffMs, ...episodeWithoutBackoff } = state.episodes[key]!;
    state.episodes[key] = { ...episodeWithoutBackoff, state: 'pointer-visible', nextEligibleAt: now };
  }
  if (state && deps.episodeStatePath && !deps.episodeState) saveReconcileState(deps.episodeStatePath, state);
  return result;
}

function deliveryLookingEvidence(
  message: DeliveryMessage,
  worker: RuntimeWorker,
  result: UnsentComposerSubmitResult,
): OrchestrationMailDeliveryEvidence | undefined {
  const messageId = message.id.trim();
  const runId = message.runId.trim();
  const workerGeneration = worker.identity.generation.trim();
  const terminal = result.terminals.length === 1 ? result.terminals[0] : undefined;
  if (
    !messageId || !runId || !workerGeneration || !terminal?.enter
    || terminal.terminal !== worker.identity.id
    || terminal.generation !== worker.identity.generation
  ) return undefined;
  return {
    workerGeneration,
    runId,
    messageId,
    delivery: 'delivered-looking',
    terminalReceipt: 'unproven',
  };
}

export function createOrcaMessageSubmitDeps(
  adapter: RuntimeAdapter,
  submitDeps = createAdapterSubmitDeps(adapter),
  runJson: typeof runOrcaJson = runOrcaJson,
  runPaneKeyPath = ORCHESTRATION_RUN_PANE_KEY_PATH,
): DeliveryMessageSubmitDeps {
  const rememberRunPaneKey = (runId: string, handle: string): void => {
    const keys = loadRunPaneKeys(runPaneKeyPath);
    if (keys[runId]?.handle === handle) return;
    const shown = runJson<{ readonly terminal?: { readonly tabId?: string; readonly leafId?: string } }>(
      ['terminal', 'show', '--terminal', handle],
      { timeoutMs: RECONCILE_COMMAND_TIMEOUT_MS },
    );
    const tabId = shown.ok ? shown.result?.terminal?.tabId?.trim() ?? '' : '';
    const leafId = shown.ok ? shown.result?.terminal?.leafId?.trim() ?? '' : '';
    if (!tabId || !leafId) return;
    keys[runId] = { handle, paneKey: `${tabId}:${leafId}` };
    mkdirSync(dirname(runPaneKeyPath), { recursive: true });
    writeFileSync(runPaneKeyPath, JSON.stringify(keys) + '\n');
  };
  const readInbox = () => runJson<OrcaInboxFullResult>(
    ['orchestration', 'inbox', '--full', '--limit', String(ORCHESTRATION_INBOX_LIMIT)],
    { timeoutMs: RECONCILE_COMMAND_TIMEOUT_MS },
  );
  const isDispatchSettled = (dispatchId: string): boolean => {
    const shown = runJson<{ readonly dispatch?: { readonly status?: string } }>(
      ['orchestration', 'worker-show', '--dispatch', dispatchId],
      { timeoutMs: RECONCILE_COMMAND_TIMEOUT_MS },
    );
    const status = shown.ok ? shown.result?.dispatch?.status?.trim().toLowerCase() ?? '' : '';
    return SETTLED_DISPATCH_STATUSES.has(status);
  };
  const resolveWorker: DeliveryMessageSubmitDeps['resolveWorker'] = (message) => {
      if (message.recipient.startsWith('dispatch:')) {
        if (!adapter.resolveAssignmentWorker) return { ok: false, reason: 'runtime_assignment_resolution_unsupported' };
        const bindingKey = message.recipient.slice('dispatch:'.length).trim();
        const resolved = adapter.resolveAssignmentWorker({ provider: 'orca', bindingKey });
        if (resolved.status === 'ok' && resolved.value.kind === 'resolved') return { ok: true, worker: resolved.value.worker };
        // No live target: a completed or failed Dispatch never takes mail again.
        if (isDispatchSettled(bindingKey)) return { ok: false, reason: ORCHESTRATION_DISPATCH_SETTLED };
        if (resolved.status !== 'ok') return { ok: false, reason: resolved.reason };
        return { ok: true, worker: null };
      }
      let handle = message.recipient;
      if (message.recipient.startsWith('run:')) {
        const runId = message.recipient.slice('run:'.length).trim();
        if (runId !== message.runId) return { ok: false, reason: 'orchestration_message_run_mismatch' };
        const response = runJson<OrcaRunShowResult>(['orchestration', 'run-show', '--id', runId], { timeoutMs: RECONCILE_COMMAND_TIMEOUT_MS });
        if (!response.ok) return { ok: false, reason: response.error?.code ?? 'orchestration_run_unavailable' };
        if (response.result?.run?.id?.trim() !== runId) return { ok: false, reason: 'orchestration_run_binding_mismatch' };
        const paneKey = response.result?.run?.coordinator_pane_key?.trim() ?? '';
        if (paneKey) {
          if (!adapter.findWorkerByPaneKey) return { ok: false, reason: 'runtime_pane_key_resolution_unsupported' };
          const resolved = adapter.findWorkerByPaneKey(paneKey);
          if (resolved.status !== 'ok') return { ok: false, reason: resolved.reason };
          return { ok: true, worker: resolved.value };
        }
        handle = response.result?.run?.coordinator_handle?.trim() ?? '';
        if (!handle.startsWith('term_')) return { ok: false, reason: 'orchestration_recipient_unresolved' };
        const resolved = adapter.findWorkerById(handle);
        if (resolved.status === 'ok') {
          if (resolved.value) rememberRunPaneKey(runId, handle);
          return { ok: true, worker: resolved.value };
        }
        // An Orca app restart rotates terminal handles, and the Run keeps the
        // dead one until run-use. The remembered tabId:leafId survives restart.
        const remembered = loadRunPaneKeys(runPaneKeyPath)[runId];
        if (remembered && adapter.findWorkerByPaneKey) {
          const byPane = adapter.findWorkerByPaneKey(remembered.paneKey);
          if (byPane.status === 'ok' && byPane.value) return { ok: true, worker: byPane.value };
        }
        return { ok: false, reason: resolved.reason };
      }
      if (!handle.startsWith('term_')) return { ok: false, reason: 'orchestration_recipient_unresolved' };
      const resolved = adapter.findWorkerById(handle);
      if (resolved.status !== 'ok') return { ok: false, reason: resolved.reason };
      return { ok: true, worker: resolved.value };
  };
  return {
    readInbox,
    lookupMessage: (messageId) => {
      const response = readInbox();
      if (!response.ok) return { ok: false, reason: response.error?.code ?? 'orchestration_inbox_unavailable' };
      const matches = (response.result?.messages ?? []).filter((message) => message.id?.trim() === messageId);
      if (matches.length !== 1) {
        return { ok: false, reason: matches.length === 0 ? 'orchestration_message_missing' : 'orchestration_message_ambiguous' };
      }
      const row = matches[0];
      const runId = row?.run_id?.trim() ?? '';
      const recipient = row?.to_handle?.trim() ?? '';
      if (!runId || !recipient) return { ok: false, reason: 'orchestration_message_binding_incomplete' };
      const message: DeliveryMessage = {
        id: messageId,
        runId,
        recipient,
        consumed: row?.read === 1 || row?.read === true,
      };
      const resolved = resolveWorker(message);
      return { ok: true, message };
    },
    resolveWorker,
    observeRetrievableMessageIds: (worker) => {
      const response = runJson<OrcaInboxFullResult>([
        'orchestration', 'check', '--terminal', worker.identity.id, '--peek',
      ], { timeoutMs: RECONCILE_COMMAND_TIMEOUT_MS });
      if (!response.ok) return { ok: false, reason: response.error?.code ?? 'orchestration_check_unavailable' };
      return { ok: true, messageIds: new Set((response.result?.messages ?? []).flatMap((row) => {
        const id = row.id?.trim();
        return id ? [id] : [];
      })) };
    },
    isMessageRetrievable: (message, worker) => {
      const checkOptions = { timeoutMs: RECONCILE_COMMAND_TIMEOUT_MS };
      const runRecipient = message.recipient.startsWith('run:');
      let observed = runRecipient
        ? runJson<OrcaInboxFullResult>(['orchestration', 'check', '--run', message.runId, '--peek'], checkOptions)
        : runJson<OrcaInboxFullResult>(['orchestration', 'check', '--terminal', worker.identity.id, '--peek'], checkOptions);
      const runPeekMissingMessage = runRecipient && observed.ok
        && !(observed.result?.messages ?? []).some((row) => row.id?.trim() === message.id);
      if (runRecipient && ((!observed.ok && observed.error?.code === 'consumer_fenced') || runPeekMissingMessage)) {
        // A Run peek may be empty even while the bound terminal exposes the unread message.
        observed = runJson<OrcaInboxFullResult>(['orchestration', 'check', '--terminal', worker.identity.id, '--peek'], checkOptions);
      }
      if (!observed.ok) return { ok: false, reason: observed.error?.code ?? 'orchestration_check_unavailable' };
      return (observed.result?.messages ?? []).some((row) => row.id?.trim() === message.id)
        ? { ok: true }
        : { ok: false, reason: 'orchestration_message_unretrievable' };
    },
    submitDeps,
    episodeStatePath: ORCHESTRATION_RECONCILE_LEDGER_PATH,
    episodeLockPath: ORCHESTRATION_RECONCILE_LOCK_PATH,
  };
}
function stalePointerTargetRecipient(
  pointer: string,
  worker: RuntimeWorker,
  resolveWorker: DeliveryMessageSubmitDeps['resolveWorker'],
 ): string | undefined {
  const terminalMatch = /^orca orchestration check --terminal (\S+)$/u.exec(pointer);
  if (terminalMatch) return terminalMatch[1] === worker.identity.id ? worker.identity.id : undefined;
  const runMatch = /^orca orchestration check --run (\S+)$/u.exec(pointer);
  if (!runMatch) return undefined;
  const runId = runMatch[1]!;
  const resolved = resolveWorker({
    id: 'stale-pointer-target',
    runId,
    recipient: `run:${runId}`,
    consumed: false,
  });
  return resolved.ok && resolved.worker && workerKey(resolved.worker.identity) === workerKey(worker.identity)
    ? `run:${runId}`
    : undefined;
}

function isLiveCursorRecipient(worker: RuntimeWorker): boolean {
  return worker.identity.runtime === 'orca' && worker.identity.id.startsWith('term_');
}

async function drainStalePointers(
  deps: DeliveryMessageSubmitDeps,
  state: PersistedReconcileState,
  inboxRows: readonly OrcaInboxMessageRow[],
  current: number,
  resolveWorker: DeliveryMessageSubmitDeps['resolveWorker'],
  reasons: string[],
  workers: readonly RuntimeWorker[],
  touchedWorkerKeys: ReadonlySet<string>,
 ): Promise<number> {
  const staleObservations = state.staleObservations ?? (state.staleObservations = {});
  const submittedFingerprint = state.submittedFingerprint ?? (state.submittedFingerprint = {});
  const liveKeys = new Set(workers.filter(isLiveCursorRecipient).map((worker) => workerKey(worker.identity)));
  const observations = await Promise.all(workers
    .filter((worker) => isLiveCursorRecipient(worker) && !touchedWorkerKeys.has(workerKey(worker.identity)))
    .map(async (worker) => {
      const key = workerKey(worker.identity);
      const family = deps.submitDeps.composerFamily?.(worker.identity);
      if (!family || family.status === 'unbound') {
        return { worker, key, skipped: true as const, reason: family?.reason ?? 'composer_family_unbound' };
      }
      if (family.family === 'opencode') {
        const control = deps.submitDeps.composerControl?.(worker.identity);
        return {
          worker,
          key,
          skipped: true as const,
          ...(control?.kind === 'opencode-http' ? {} : { reason: 'opencode_control_unbound' }),
        };
      }
      const liveness = currentLiveness(deps.submitDeps, worker.identity);
      if (liveness !== 'idle' && liveness !== 'busy') {
        return { worker, key, skipped: true as const };
      }
      const shown = deps.submitDeps.readAsync
        ? await deps.submitDeps.readAsync(worker.identity)
        : deps.submitDeps.read(worker.identity);
      return { worker, key, skipped: false as const, shown };
    }));
  let nudged = 0;
  for (const observation of observations) {
    const { worker, key } = observation;
    if (observation.skipped) {
      delete staleObservations[key];
      if ('reason' in observation && observation.reason) reasons.push(`${worker.identity.id}:${observation.reason}`);
      continue;
    }
    const { shown } = observation;
    if (!shown.ok) {
      delete staleObservations[key];
      continue;
    }
    const preview = shown.lines.join('\n');
    const fingerprint = exactOrchestrationPointerFingerprint(preview);
    if (!fingerprint) {
      delete staleObservations[key];
      continue;
    }
    const recipient = stalePointerTargetRecipient(fingerprint, worker, resolveWorker);
    if (!recipient) {
      delete staleObservations[key];
      reasons.push(`${worker.identity.id}:orchestration_pointer_target_mismatch`);
      continue;
    }
    const hasUnread = inboxRows.some((row) => {
      const id = row.id?.trim() ?? '';
      return id && row.to_handle?.trim() === recipient && !(row.read === 1 || row.read === true);
    });
    if (hasUnread) {
      delete staleObservations[key];
      continue;
    }
    if (submittedFingerprint[key] === fingerprint) {
      delete staleObservations[key];
      continue;
    }
    const previous = staleObservations[key];
    if (!previous || previous.fingerprint !== fingerprint) {
      staleObservations[key] = { fingerprint, firstSeenAt: current };
      continue;
    }
    if (current - previous.firstSeenAt < ORCHESTRATION_STALE_POINTER_DRAIN_MS) continue;
    const resultState = createUnsentComposerWatchState();
    const terminal = settleComposerObservation(
      worker,
      { watch: true },
      deps.submitDeps,
      resultState,
      shown,
      true,
      true,
      true,
    );
    if (terminal.dispatchStatus !== undefined && terminal.dispatchStatus !== 'send_failed') {
      submittedFingerprint[key] = fingerprint;
    }
    if (terminal.reason === 'enter_sent' && terminal.enter) {
      delete staleObservations[key];
      reasons.push(`${worker.identity.id}:stale_pointer_drained`);
      nudged += 1;
    } else if (terminal.reason && terminal.reason !== 'composer_not_orchestration_pointer') {
      reasons.push(`${worker.identity.id}:${terminal.reason}`);
    }
  }
  for (const key of Object.keys(staleObservations)) {
    if (!liveKeys.has(key)) delete staleObservations[key];
  }
  return nudged;
}
/** Reconcile unread Orca mail without inspecting composer screens globally. */
export async function runOrchestrationMailReconcileTick(
  deps: DeliveryMessageSubmitDeps,
  options: { readonly ledgerPath?: string; readonly lockPath?: string; readonly now?: () => number; readonly maxRecipientGroups?: number; readonly maxMessages?: number; readonly workerRoster?: readonly RuntimeWorker[]; readonly budgetMs?: number; readonly elapsedMs?: () => number } = {},
): Promise<OrchestrationMailReconcileResult> {
  const startedAt = performance.now();
  const elapsedMs = options.elapsedMs ?? (() => performance.now() - startedAt);
  const budgetMs = options.budgetMs ?? ORCHESTRATION_RECONCILE_TICK_BUDGET_MS;
  const overBudget = (): boolean => elapsedMs() >= budgetMs;
  const ledgerPath = options.ledgerPath ?? deps.episodeStatePath ?? ORCHESTRATION_RECONCILE_LEDGER_PATH;
  const lockPath = options.lockPath ?? deps.episodeLockPath ?? ORCHESTRATION_RECONCILE_LOCK_PATH;
  const held = tryAcquireHeldFileLock(lockPath);
  if (!held.acquired) return { ok: false, attempted: 0, nudged: 0, skipped: 0, reasons: [`reconcile_lock_${held.reason}`], deliveryEvidence: [] };
  replaceLockedFileContents(held.descriptor, `${process.pid}\n`);
  try {
    const now = options.now ?? Date.now;
    const current = now();
    const state = loadReconcileState(ledgerPath);
    const response = deps.readInbox
      ? deps.readInbox()
      : runOrcaJson<OrcaInboxFullResult>(
        ['orchestration', 'inbox', '--full', '--limit', String(ORCHESTRATION_INBOX_LIMIT)],
        { timeoutMs: RECONCILE_COMMAND_TIMEOUT_MS },
      );
    if (!response.ok) return { ok: false, attempted: 0, nudged: 0, skipped: 0, reasons: [response.error?.code ?? 'orchestration_inbox_unavailable'], deliveryEvidence: [] };
    const workerRoster = options.workerRoster ?? (() => {
      const listed = deps.submitDeps.listWorkers();
      return listed.ok ? listed.workers : [];
    })();
    const inboxRows = response.result?.messages ?? [];
    const unread = inboxRows.filter((row) => {
      const id = row.id?.trim() ?? '';
      return id && !(row.read === 1 || row.read === true);
    });
    const unreadIds = new Set(unread.map((row) => row.id!.trim()));
    const recentArrivalIds = new Set(inboxRows.flatMap((row) => {
      const id = row.id?.trim() ?? '';
      const createdAt = typeof row.created_at === 'number'
        ? (Number.isFinite(row.created_at) && row.created_at > 0 ? row.created_at : 0)
        : Date.parse(String(row.created_at ?? ''));
      return id
        && Number.isFinite(createdAt)
        && createdAt <= current
        && current - createdAt <= ORCHESTRATION_RECONCILE_WINDOW_MS
        ? [id]
        : [];
    }));
    // Orca may mark a message read while the child is still waiting for the
    // pack-side delivery pass. Keep recently-created read rows eligible once.
    const retryableEpisodeIds = new Set(Object.values(state.episodes)
      .filter((episode) => episode.state !== 'confirmed'
        && current >= episode.nextEligibleAt)
      .map((episode) => episode.messageId));
    const trackedReadIds = new Set([
      ...Object.keys(state.messages),
      ...Object.values(state.episodes)
        .filter((episode) => episode.state !== 'confirmed')
        .map((episode) => episode.messageId),
    ]);
    const recentReadRows = inboxRows.filter((row) => {
      const id = row.id?.trim() ?? '';
      if (!id || !(row.read === 1 || row.read === true) || retryableEpisodeIds.has(id) || !trackedReadIds.has(id)) return false;
      const createdAt = typeof row.created_at === 'number'
        ? (Number.isFinite(row.created_at) && row.created_at > 0 ? row.created_at : 0)
        : Date.parse(String(row.created_at ?? ''));
      return Number.isFinite(createdAt)
        && createdAt <= current
        && current - createdAt <= ORCHESTRATION_RECONCILE_WINDOW_MS;
    });
    const recentReadIds = new Set(recentReadRows.map((row) => row.id!.trim()));
    for (const id of Object.keys(state.messages)) {
      if ((!unreadIds.has(id) && !retryableEpisodeIds.has(id))
        || current - state.messages[id]! > ORCHESTRATION_RECONCILE_WINDOW_MS) delete state.messages[id];
    }
    // A read row stays retryable only inside the same window as recentReadRows:
    // after it the recipient has consumed the message, and retrying a refused
    // episode every tick for hours only costs Orca calls and pane reads.
    const retryableRows = inboxRows.filter((row) => {
      const id = row.id?.trim() ?? '';
      return id && retryableEpisodeIds.has(id) && recentArrivalIds.has(id) && (row.read === 1 || row.read === true);
    });
    const activeRows = [...unread, ...retryableRows, ...recentReadRows];
    const activeMessageIds = new Set(activeRows.map((row) => row.id!.trim()));
    const rankedRows = activeRows.map((row) => {
      const id = row.id!.trim();
      const createdAt = typeof row.created_at === 'number'
        ? (Number.isFinite(row.created_at) && row.created_at > 0 ? row.created_at : 0)
        : (() => {
          const parsed = Date.parse(String(row.created_at ?? ''));
          return Number.isFinite(parsed) && parsed > 0 ? parsed : 0;
        })();
      const firstSeenFreshArrival = state.messages[id] === undefined
        && (unreadIds.has(id) || recentReadIds.has(id));
      const agePromoted = createdAt > 0
        && current >= createdAt
        && current - createdAt >= ORCHESTRATION_RECONCILE_WINDOW_MS * 2;
      const retryDue = retryableEpisodeIds.has(id);
      return {
        row,
        id,
        groupKey: `${row.to_handle?.trim() ?? ''}\u0000${row.run_id?.trim() ?? ''}`,
        priority: agePromoted ? 0 : firstSeenFreshArrival ? 1 : retryDue ? 2 : 3,
        createdAt,
        lastAttempt: state.messages[id] ?? createdAt,
      };
    }).sort((left, right) => {
      if (left.priority !== right.priority) return left.priority - right.priority;
      if (left.priority === 0 && left.createdAt !== right.createdAt) return left.createdAt - right.createdAt;
      if (left.priority === 1 && left.createdAt !== right.createdAt) return right.createdAt - left.createdAt;
      if (left.lastAttempt !== right.lastAttempt) return left.lastAttempt - right.lastAttempt;
      if (left.createdAt !== right.createdAt) return left.createdAt - right.createdAt;
      return left.id < right.id ? -1 : left.id > right.id ? 1 : 0;
    });
    const groupOrder = [...new Set(rankedRows.map((candidate) => candidate.groupKey))];
    const maxRecipientGroups = options.maxRecipientGroups === undefined
      ? undefined
      : Math.max(1, Math.floor(options.maxRecipientGroups));
    const maxMessages = options.maxMessages === undefined
      ? undefined
      : Math.max(1, Math.floor(options.maxMessages));
    const selectedGroups = maxRecipientGroups === undefined
      ? new Set(groupOrder)
      : new Set(groupOrder.slice(0, maxRecipientGroups));
    const candidateRows = maxRecipientGroups === undefined
      ? rankedRows
      : rankedRows.filter((candidate) => selectedGroups.has(candidate.groupKey));
    const rowsToProcess = maxMessages === undefined
      ? candidateRows.map((candidate) => candidate.row)
      : candidateRows.slice(0, maxMessages).map((candidate) => candidate.row);
    const rowsById = new Map<string, OrcaInboxMessageRow[]>();
    for (const row of activeRows) {
      const id = row.id!.trim();
      const rows = rowsById.get(id) ?? [];
      rows.push(row);
      rowsById.set(id, rows);
    }
    type Resolution = ReturnType<DeliveryMessageSubmitDeps['resolveWorker']>;
    const resolutions = new Map<string, Resolution>();
    const retrievable = new Map<string, ReturnType<NonNullable<DeliveryMessageSubmitDeps['isMessageRetrievable']>> | { readonly ok: true; readonly messageIds: ReadonlySet<string> } | { readonly ok: false; readonly reason: string }>();
    const createdAtById = new Map(rankedRows.map((candidate) => [candidate.id, candidate.createdAt]));
    const unresolvedTargets = state.unresolvedTargets ?? {};
    state.unresolvedTargets = unresolvedTargets;
    for (const [key, until] of Object.entries(unresolvedTargets)) {
      if (current >= until) delete unresolvedTargets[key];
    }
    const settledTargets = state.settledTargets ?? {};
    state.settledTargets = settledTargets;
    const activeTargetKeys = new Set(activeRows.map((row) => `${row.to_handle?.trim() ?? ''}\u0000${row.run_id?.trim() ?? ''}`));
    for (const key of Object.keys(settledTargets)) {
      if (!activeTargetKeys.has(key)) delete settledTargets[key];
    }
    const isStaleBacklog = (message: DeliveryMessage): boolean => {
      const createdAt = createdAtById.get(message.id) ?? 0;
      return createdAt > 0 && current - createdAt >= ORCHESTRATION_STALE_TARGET_MIN_AGE_MS;
    };
    const resolveWorker = (message: DeliveryMessage): Resolution => {
      const cacheKey = message.recipient + '\u0000' + message.runId;
      const cached = resolutions.get(cacheKey);
      if (cached) return cached;
      if (settledTargets[cacheKey] !== undefined) return { ok: false, reason: ORCHESTRATION_DISPATCH_SETTLED };
      const staleBacklog = isStaleBacklog(message);
      if (staleBacklog && unresolvedTargets[cacheKey] !== undefined) {
        return { ok: false, reason: 'orchestration_target_unresolved_backoff' };
      }
      const resolved = deps.resolveWorker(message);
      resolutions.set(cacheKey, resolved);
      if (!resolved.ok && resolved.reason === ORCHESTRATION_DISPATCH_SETTLED) {
        settledTargets[cacheKey] = current;
        delete unresolvedTargets[cacheKey];
        return resolved;
      }
      if (resolved.ok && resolved.worker) delete unresolvedTargets[cacheKey];
      else if (staleBacklog) unresolvedTargets[cacheKey] = current + ORCHESTRATION_STALE_TARGET_BACKOFF_MS;
      return resolved;
    };
    const activeEpisodeKeys = new Set<string>();
    const activeEpisodeKeysByMessage = new Map<string, string>();
    let unresolvedActive = false;
    for (const row of activeRows) {
      if (overBudget()) {
        unresolvedActive = true;
        break;
      }
      const parsed = deliveryMessageFromInboxRow(row);
      if (!parsed.ok) {
        unresolvedActive = true;
        continue;
      }
      const resolved = resolveWorker(parsed.message);
      if (!resolved.ok || !resolved.worker) {
        unresolvedActive = true;
        continue;
      }
      const key = episodeKey(parsed.message, resolved.worker);
      activeEpisodeKeys.add(key);
      activeEpisodeKeysByMessage.set(parsed.message.id, key);
    }
    if (!unresolvedActive) {
      migrateLegacyEpisodeKeys(state, activeEpisodeKeysByMessage);
      releaseClaimsForConsumedMessages(state, activeMessageIds, activeEpisodeKeys);
      for (const key of Object.keys(state.episodes)) {
        if (!activeEpisodeKeys.has(key)) delete state.episodes[key];
      }
    } else {
      // An unresolved row blocks the exact key sweep above, and after an Orca
      // restart one always exists. Episodes of messages that are no longer
      // active at all can never be processed again; drop them regardless.
      for (const [key, episode] of Object.entries(state.episodes)) {
        if (!activeMessageIds.has(episode.messageId)) delete state.episodes[key];
      }
    }
    const reconcileDeps: DeliveryMessageSubmitDeps = {
      ...deps,
      resolveWorker,
      episodeStatePath: ledgerPath,
      episodeLockPath: lockPath,
      episodeState: state,
      reconcileClock: () => current,
    };
    const reasons: string[] = [];
    const deliveryEvidence: OrchestrationMailDeliveryEvidence[] = [];
    const coalescedPointerKeys = new Set<string>();
    const touchedWorkerKeys = new Set<string>();
    let attempted = 0; let nudged = 0; let skipped = 0;
    let budgetExhausted = false;
    for (const row of rowsToProcess) {
      if (overBudget()) {
        budgetExhausted = true;
        break;
      }
      const id = row.id!.trim();
      attempted += 1;
      const rows = rowsById.get(id) ?? [];
      const found = rows.length === 1
        ? deliveryMessageFromInboxRow(rows[0]!)
        : { ok: false as const, reason: 'orchestration_message_ambiguous' };
      let result: UnsentComposerSubmitResult;
      if (!found.ok) {
        result = deliveryNoEffect(found.reason, undefined, false);
      } else {
        const resolved = resolveWorker(found.message);
        if (!resolved.ok) {
          result = deliveryNoEffect(resolved.reason, undefined, false);
        } else if (!resolved.worker) {
          result = deliveryNoEffect('worker_gone', undefined, false);
        } else {
          const worker = resolved.worker;
          touchedWorkerKeys.add(workerKey(worker.identity));
          const message = found.message;
          const runRecipient = message.recipient.startsWith('run:');
          const cacheKey = runRecipient
            ? workerKey(worker.identity) + '\u0000' + message.runId + '\u0000' + message.id
            : workerKey(worker.identity) + '\u0000' + message.runId;
          let observed = retrievable.get(cacheKey);
          if (!observed) {
            observed = runRecipient
              ? deps.isMessageRetrievable
                ? deps.isMessageRetrievable(found.message, worker)
                : { ok: false as const, reason: 'orchestration_retrievability_unavailable' }
              : deps.observeRetrievableMessageIds
                ? deps.observeRetrievableMessageIds(worker)
                : deps.isMessageRetrievable
                  ? deps.isMessageRetrievable(found.message, worker)
                  : { ok: false as const, reason: 'orchestration_retrievability_unavailable' };
            retrievable.set(cacheKey, observed);
          }
          const freshInboxRowAlreadyVisible = state.messages[message.id] === undefined
            && (unreadIds.has(message.id) || recentReadIds.has(message.id))
            && recentArrivalIds.has(message.id)
            && observed !== undefined
            && !('messageIds' in observed)
            && !observed.ok
            && observed.reason === 'orchestration_message_unretrievable';
          const retryableInboxRowAlreadyVisible = retryableEpisodeIds.has(message.id)
            && observed !== undefined
            && !('messageIds' in observed)
            && !observed.ok
            && observed.reason === 'orchestration_message_unretrievable';
          // A fenced check is not authorization to create prompt text. The target
          // pane remains the independent authority for an already-visible pointer.
          const consumerFenced = !observed.ok && observed.reason === 'consumer_fenced';
          const qualifies = freshInboxRowAlreadyVisible || retryableInboxRowAlreadyVisible
            || consumerFenced
            || (observed !== undefined && ('messageIds' in observed
              ? observed.ok && observed.messageIds.has(message.id)
              : observed.ok));
          if (!qualifies) {
            const reason = observed && !observed.ok ? observed.reason : 'orchestration_message_unretrievable';
            result = deliveryNoEffect(reason, worker, false);
          } else {
            const pointerKey = pointerLedgerKey(message, worker);
            if (coalescedPointerKeys.has(pointerKey)) {
              result = deliveryNoEffect('orchestration_episode_already_claimed', worker, false);
            } else {
              const submissionDeps = consumerFenced
                ? {
                    ...reconcileDeps,
                    // Runtime-specific prompt submission must not create a pointer after a fenced check.
                    submitDeps: {
                      ...reconcileDeps.submitDeps,
                      composerControl: () => undefined,
                      submit: (identity: RuntimeWorkerIdentity) => {
                        const currentPointer = reconcileDeps.submitDeps.read(identity);
                        if (!currentPointer.ok) {
                          return { status: 'send_failed' as const, reason: 'orchestration_pointer_not_visible' };
                        }
                        const observedPointer = exactOrchestrationPointerFingerprint(currentPointer.lines.join('\n'));
                        if (observedPointer === undefined || !pointerMatchesDelivery(observedPointer, message, worker)) {
                          return { status: 'send_failed' as const, reason: 'orchestration_pointer_not_visible' };
                        }
                        return reconcileDeps.submitDeps.submit(identity);
                      },
                    },
                  }
                : reconcileDeps;
              result = await submitOrcaMessageDeliveryPointerForMessage(
                message,
                submissionDeps,
                retryableEpisodeIds.has(id) || recentReadIds.has(id),
              );
              const terminal = result.terminals[0];
              const pointerAttempted = terminal?.enter
                || (terminal?.dispatchStatus !== undefined && terminal.dispatchStatus !== 'send_failed')
                || terminal?.reason === 'pointer_consumed';
              if (pointerAttempted) coalescedPointerKeys.add(pointerKey);
              const evidence = deliveryLookingEvidence(message, worker, result);
              if (evidence) deliveryEvidence.push(evidence);
            }
          }
        }
      }
      if (result.terminals[0]?.reason === 'orchestration_episode_backoff'
        || result.terminals[0]?.reason === 'orchestration_episode_already_claimed'
        || result.terminals[0]?.reason === 'orchestration_episode_already_delivered') skipped += 1;
      if (result.terminals[0]?.enter || result.terminals[0]?.reason === 'dispatch_unknown' || result.terminals[0]?.reason === 'send_failed') nudged += 1;
      state.messages[id] = current;
      if (result.terminals[0]?.reason) reasons.push(`${id}:${result.terminals[0].reason}`);
    }
    if (budgetExhausted || overBudget()) reasons.push('orchestration_reconcile_budget_exhausted');
    else nudged += await drainStalePointers(deps, state, inboxRows, current, resolveWorker, reasons, workerRoster, touchedWorkerKeys);
    saveReconcileState(ledgerPath, state);
    return { ok: reasons.every((reason) => !/:send_failed$|:dispatch_unknown$|:submission_unconfirmed$/u.test(reason)), attempted, nudged, skipped, reasons, deliveryEvidence };
  } finally {
    releaseHeldFileLock(held.descriptor);
  }
}
let heldLockFd: number | undefined;

export function acquireWatchLock(lockPath = WATCH_LOCK_PATH): void {
  const held = tryAcquireHeldFileLock(lockPath);
  if (!held.acquired) {
    throw new Error(held.reason === 'busy' ? 'already running' : `lock ${held.reason}`);
  }
  heldLockFd = held.descriptor;
  replaceLockedFileContents(held.descriptor, `${process.pid}\n`);
}

export function releaseWatchLock(): void {
  if (heldLockFd === undefined) return;
  try {
    releaseHeldFileLock(heldLockFd);
  } catch {
    /* lock already released */
  }
  heldLockFd = undefined;
}

function installLockRelease(): void {
  const release = (): void => {
    releaseWatchLock();
  };
  process.on('exit', release);
  process.on('SIGINT', () => {
    release();
    process.exit(130);
  });
  process.on('SIGTERM', () => {
    release();
    process.exit(143);
  });
}

export function createAdapterSubmitDeps(
  adapter: RuntimeAdapter,
  listWorkspaces: () => OrcaJsonResponse<unknown> = () => runOrcaJson(['worktree', 'list']),
): UnsentComposerSubmitDeps {
  return {
    listWorkersAsync: async () => {
      if (!adapter.listWorkersAsync) return { ok: false, reason: 'runtime_async_list_unsupported' };
      const listed = await adapter.listWorkersAsync();
      if (listed.status !== 'ok') return { ok: false, reason: listed.reason };
      const workers: RuntimeWorker[] = [];
      const seen = new Set<string>();
      for (const worker of listed.value) {
        const key = workerKey(worker.identity);
        if (seen.has(key)) continue;
        seen.add(key);
        workers.push(worker);
      }
      return { ok: true, workers };
    },
    listWorkers: () => {
      const selectors = workspaceSelectorsFromList(listWorkspaces());
      const workers: RuntimeWorker[] = [];
      const seen = new Set<string>();
      for (const workspace of selectors) {
        const listed = adapter.listWorkers({ workspace });
        if (listed.status !== 'ok') {
          return { ok: false, reason: listed.reason };
        }
        for (const worker of listed.value) {
          const key = workerKey(worker.identity);
          if (seen.has(key)) continue;
          seen.add(key);
          workers.push(worker);
        }
      }
      return { ok: true, workers };
    },
    readAsync: async (worker) => {
      if (!adapter.readBoundedOutputAsync) return { ok: false, reason: 'runtime_async_read_unsupported' };
      const output = await adapter.readBoundedOutputAsync({ worker, screen: true });
      if (output.status !== 'ok') return { ok: false, reason: output.reason };
      if (output.value.source !== 'screen') {
        return { ok: false, reason: 'runtime_output_source_unobservable' };
      }
      return { ok: true, lines: output.value.lines, source: 'screen' };
    },
    read: (worker) => {
      const output = adapter.readBoundedOutput({ worker, screen: true });
      if (output.status !== 'ok') return { ok: false, reason: output.reason };
      if (output.value.source !== 'screen') {
        return { ok: false, reason: 'runtime_output_source_unobservable' };
      }
      return { ok: true, lines: output.value.lines, source: 'screen' };
    },
    submit: (worker) => adapter.dispatchInput({ worker, submitOnly: true }),
    composerFamily: (worker) => adapter.observeComposerFamily?.(worker),
    composerControl: (worker) => adapter.composerControl?.(worker),
    liveness: (worker, observationWindowMs) => adapter.liveness({ worker, observationWindowMs }).status,
    sentStorePath: SENT_STORE_PATH,
  };
}

export async function runSupervisorUnsentComposerTick(
  providedDeps?: UnsentComposerSubmitDeps,
  state: UnsentComposerWatchState = createUnsentComposerWatchState(),
): Promise<UnsentComposerSubmitResult> {
  const deps = providedDeps ?? createAdapterSubmitDeps(await selectRuntimeAdapter());
  hydrateSubmitted(state, deps.sentStorePath);
  const listed = deps.listWorkersAsync
    ? await deps.listWorkersAsync()
    : deps.listWorkers();
  if (!listed.ok) {
    return {
      ok: false,
      dryRun: false,
      watch: true,
      terminals: [{ terminal: '', generation: '', ok: false, unsent: false, enter: false, reason: listed.reason }],
    };
  }
  let persistTail = Promise.resolve();
  const persistAfterObservation = (): Promise<void> => {
    persistTail = persistTail.then(() => {
      persistSubmitted(state, deps.sentStorePath);
    });
    return persistTail;
  };
  const runWorker = async (worker: RuntimeWorker): Promise<UnsentComposerTerminalResult> => {
    const workerDeps: UnsentComposerSubmitDeps = {
      ...deps,
      listWorkers: () => ({ ok: true, workers: [worker] }),
      sentStorePath: undefined,
    };
    const result = deps.readAsync
      ? await submitOneAsync(worker, { terminals: [worker.identity.id], watch: true }, workerDeps, state)
      : submitOne(worker, { terminals: [worker.identity.id], watch: true }, workerDeps, state);
    await persistAfterObservation();
    return result ?? {
      terminal: worker.identity.id,
      generation: worker.identity.generation,
      ok: false,
      unsent: false,
      enter: false,
      reason: 'composer_result_missing',
    };
  };
  const terminals = await Promise.all(listed.workers.map(runWorker));
  await persistTail;
  return { ok: terminals.every((row) => row.ok), dryRun: false, watch: true, terminals };
}

function parsePositiveInt(value: string | undefined, fallback: number): number {
  const parsed = Number.parseInt(value ?? '', 10);
  return Number.isInteger(parsed) && parsed > 0 ? parsed : fallback;
}

function parseArgs(argv: readonly string[]): UnsentComposerSubmitInput & {
  readonly once: boolean;
  readonly delivery: boolean;
  readonly reconcile: boolean;
  readonly messageId: string;
  readonly maxRecipientGroups?: number;
  readonly maxMessages?: number;
} {
  const terminals: string[] = [];
  let dryRun = false;
  let once = false;
  let delivery = false;
  let reconcile = false;
  let messageId = '';
  let intervalMs = DEFAULT_INTERVAL_MS;
  let sentText: string | undefined;
  let maxRecipientGroups: number | undefined;
  let maxMessages: number | undefined;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--terminal') {
      const value = argv[++index]?.trim() ?? '';
      if (value) terminals.push(value);
      continue;
    }
    if (token === '--sent-text-file') {
      const path = argv[++index];
      if (!path) throw new Error('--sent-text-file requires a path');
      sentText = readFileSync(path, 'utf8');
      if (!sentText.trim()) throw new Error('--sent-text-file must contain the sent text');
      continue;
    }
    if (token === '--dry-run') {
      dryRun = true;
      continue;
    }
    if (token === '--once') {
      once = true;
      continue;
    }
    if (token === '--delivery') {
      delivery = true;
      continue;
    }
    if (token === '--reconcile') {
      reconcile = true;
      continue;
    }
    if (token === '--max-recipient-groups') {
      maxRecipientGroups = parsePositiveInt(argv[++index], 1);
      continue;
    }
    if (token === '--max-messages') {
      maxMessages = parsePositiveInt(argv[++index], 1);
      continue;
    }
    if (token === '--message-id') {
      messageId = argv[++index]?.trim() ?? '';
      continue;
    }
    if (token === '--watch') {
      once = false;
      continue;
    }
    if (token === '--interval-ms') {
      intervalMs = parsePositiveInt(argv[++index], DEFAULT_INTERVAL_MS);
      continue;
    }
    throw new Error(`unknown argument: ${token}`);
  }
  if (sentText !== undefined && (!once || terminals.length !== 1 || delivery || reconcile)) {
    throw new Error('--sent-text-file requires --once and one --terminal');
  }
  return { terminals, dryRun, once, delivery, reconcile, messageId, intervalMs, maxRecipientGroups, maxMessages, sentText };
}

function shouldLogWatchTick(result: UnsentComposerSubmitResult): boolean {
  return result.terminals.some((row) => row.enter || !row.ok || row.reason === 'submit_witness_unavailable');
}

function isDirectCliExecution(): boolean {
  const script = process.argv[1];
  if (!script) return false;
  return import.meta.url === pathToFileURL(script).href;
}

async function main(): Promise<void> {
  const parsed = parseArgs(process.argv.slice(2));
  const adapter = await selectRuntimeAdapter();
  const deps = createAdapterSubmitDeps(adapter);
  if (parsed.reconcile) {
    const result = await runOrchestrationMailReconcileTick(createOrcaMessageSubmitDeps(adapter, deps), { maxRecipientGroups: parsed.maxRecipientGroups, maxMessages: parsed.maxMessages });
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (!result.ok) process.exitCode = 1;
    return;
  }
  if (parsed.delivery) {
    if (parsed.dryRun || parsed.once || (parsed.messageId && parsed.terminals?.length)) {
      throw new Error('delivery mode requires one --message-id or one --terminal and cannot combine with --dry-run or --once');
    }
    const result = parsed.messageId
      ? await submitOrcaMessageDeliveryPointer(
        parsed.messageId,
        createOrcaMessageSubmitDeps(adapter, deps),
        { reconcileLedgerPath: ORCHESTRATION_RECONCILE_LEDGER_PATH },
      )
      : parsed.terminals?.length === 1
        ? await submitUnsentCursorComposerDeliveryForTerminal(parsed.terminals[0] ?? '', adapter, deps)
        : (() => { throw new Error('delivery mode requires one --message-id or one --terminal'); })();
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (!result.ok) process.exitCode = 1;
    return;
  }
  acquireWatchLock();
  installLockRelease();
  if (parsed.once) {
    const result = submitUnsentCursorComposerOnce({ ...parsed }, deps);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    if (!result.ok) process.exitCode = 1;
    return;
  }
  const state = createUnsentComposerWatchState();
  const sleep = deps.sleep ?? sleepSync;
  for (;;) {
    const result = submitUnsentCursorComposer({ ...parsed, watch: true }, deps, state);
    if (shouldLogWatchTick(result)) {
      process.stdout.write(`${JSON.stringify(result)}\n`);
    }
    if (!result.ok) process.exitCode = 1;
    sleep(parsed.intervalMs ?? DEFAULT_INTERVAL_MS);
  }
}

if (isDirectCliExecution()) {
  try {
    await main();
  } catch (error) {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
