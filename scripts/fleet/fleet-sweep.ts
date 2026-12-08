#!/usr/bin/env -S node --experimental-strip-types
import '../toolchain/native-entrypoint-preflight.ts';

import { createHash } from 'node:crypto';
import { runProcessSync } from '../kernel/subprocess.ts';
import { resolveOrcaExecutable } from '../orca-runtime/native.ts';
import { existsSync, mkdirSync, readFileSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { resolveTargetContext } from '../lib/target-context.ts';

export type FleetPaneState = 'busy' | 'STOPPED' | 'POLLING' | 'PARKED' | 'PERMISSION';

// A projection of visible UI, not a backend permission request or an approval.
export interface FleetPermissionObservation {
  readonly action: string;
  readonly target: string;
  readonly excerpt: string;
  readonly fingerprint: string;
}

export interface FleetTerminal {
  readonly handle: string;
  readonly title: string;
  readonly worktreePath: string;
  // Set by Orca only for panes that run an agent CLI, not for plain shells.
  readonly agentIdentity?: string;
  readonly branch?: string;
  readonly incarnationId?: string;
  readonly status?: string;
  // Native terminal output-progress metadata; never an agent-child liveness witness.
  readonly lastOutputAt?: number;
}

export interface FleetPaneObservation extends FleetTerminal {
  readonly state: FleetPaneState;
  readonly lines: readonly string[];
  readonly wait?: string;
  /** Positively bounded own final PARKED line; independent of r05 final-visible park authority. */
  readonly ownParkObservation?: string;
  readonly taskBinding?: string;
  readonly permission?: FleetPermissionObservation;
  // Positive observation of distinguishable own work; ambiguous/empty screens never clear an episode.
  readonly permissionCleared?: boolean;
}

export interface OrcaCommandResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
  readonly exitCode: number | null;
}

export type OrcaExecutor = (args: readonly string[]) => OrcaCommandResult;

export interface FleetPollingStore {
  hasPollingMark(handle: string): boolean;
  setPollingMark(handle: string): void;
  clearPollingMark(handle: string): void;
  readPaneWait?(handle: string): FleetPaneWait | undefined;
  writePaneWait?(handle: string, wait: FleetPaneWait): void;
  clearPaneWait?(handle: string): void;
  prunePaneWaits?(handles: ReadonlySet<string>): void;
  readDiagnosticHistory?(handle: string): FleetDiagnosticHistory | undefined;
  writeDiagnosticHistory?(handle: string, observation: FleetDiagnosticHistory): void;
  clearDiagnosticHistory?(handle: string): void;
}

export interface FleetPaneWait {
  readonly binding: string;
  readonly wait: string;
}

// Ephemeral per-project evidence only. Never consulted by the operational classifier or sender.
export interface FleetDiagnosticHistory {
  readonly key: string;
  readonly designatedAgent: boolean;
  readonly agentIdentity?: string;
  readonly tailHash: string;
  readonly firstUnchangedObservedAt: number;
  readonly lastOutputAt?: number;
}

export type FleetDiagnosticReason =
  | 'primary_binding_missing'
  | 'terminal_exited'
  | 'suspected_bare_shell'
  | 'suspected_hung'
  | 'agent_unverified'
  | 'unverified:screen_unreadable'
  | 'fleet_census_unreadable';

export interface FleetDiagnostic {
  readonly handle?: string;
  readonly incarnationId?: string;
  readonly title?: string;
  readonly worktreePath?: string;
  readonly state?: FleetPaneState;
  readonly reason: FleetDiagnosticReason;
  readonly evidence: string;
}

export interface FleetDiagnosticOptions {
  readonly projectId: string;
  readonly primary: string;
  readonly workspaceRe?: RegExp;
  readonly coordinatorHandle?: string;
  readonly coordinatorTitleRe?: RegExp;
  readonly architectHandle?: string;
  readonly executor?: OrcaExecutor;
  readonly store?: FleetPollingStore;
  readonly terminals?: readonly FleetTerminal[];
  readonly now?: () => number;
  readonly busyRe?: RegExp;
  readonly observations?: readonly FleetPaneObservation[];
}

export interface FleetSweepOptions {
  readonly projectId?: string;
  readonly primary: string;
  readonly workspaceRe?: RegExp;
  readonly coordinatorHandle?: string;
  readonly coordinatorTitleRe?: RegExp;
  readonly architectHandle?: string;
  readonly busyRe?: RegExp;
  readonly lines?: number;
  readonly json?: boolean;
  readonly executor?: OrcaExecutor;
  readonly store?: FleetPollingStore;
  readonly terminals?: readonly FleetTerminal[];
  /** Read-only hint for an excluded primary-root agent; never promotes it to a unit. */
  readonly onMissingPrimaryBinding?: (terminal: FleetTerminal) => void;
  /**
   * Opt-in isolation: a selected non-primary pane whose screen cannot be read is reported here and
   * left out of the observations instead of failing the whole sweep. Without it the read error throws.
   */
  readonly onUnreadable?: (terminal: FleetTerminal, error: FleetScreenReadError, primaryBound?: boolean) => void;
}

const DEFAULT_AGENT_TITLE_RE = /(?:\bOpenCode\b|\bCursor\b|\bClaude\b|\bOC\s*\||✳|…\s*Agent|[⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏])/iu;
export const DEFAULT_BUSY_RE = /(?:esc\s+(?:to\s+)?interrupt|ctrl\+c\s+to\s+stop)/iu;
const POLLING_RE = /(?:\bsleep\s+\d+(?:\.\d+)?\b|\bWAIT_EXIT\s*=\s*124\b|\bexit(?:[_ -]?code)?\s*[:=]?\s*124\b)/iu;
const CHROME_LINE_RE = /^(?:Cursor Agent|OpenCode|Claude Code)(?:\s|$)|^(?:model|context|tokens?)\s*:|^(?:\+\s*)?Thought\s*[·:]/iu;
// Agent TUIs frame content with box glyphs and add a model line and a status bar; none of it is
// pane content. OpenCode: `┃  …`, `╹▀▀▀…`, `▣  Pack-Opk-… · GPT-… · medium`, `⬝⬝■■ esc interrupt  175K (64%)  ctrl+p commands`.
const TUI_FRAME_PREFIX_RE = /^[\s┃│╹╻▀▄█▌▐⬝■▣◆●•·]+/u;
const TUI_STATUS_LINE_RE = /esc\s+(?:to\s+)?interrupt|ctrl\+[cp]\s+(?:to\s+stop|commands)|\b\d+(?:\.\d+)?K\s*\(\d+%\)|^Pack-Opk-|\s·\s*(?:GPT|OpenAI|Claude)\b|^Click to expand$|^Tip:|^…$/iu;
const GLYPH_ONLY_LINE_RE = /^(?:[▀▄╹╻⬝■┃│\s]+|\s*[─━═-]{8,}\s*)$/u;
// A braille spinner in front of a line marks the command or step that is running right now.
const RUNNING_SPINNER_PREFIX_RE = /^[\u2800-\u28FF]\s+/u;

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&');
}

function normalizedPath(value: string): string {
  return resolve(value).replaceAll('\\', '/');
}

export function defaultWorkspaceRegex(primary: string): RegExp {
  const normalizedPrimary = normalizedPath(primary);
  const workspaceMatch = normalizedPrimary.match(/(?:^|\/)orca\/workspaces\/([^/]+)\/[^/]+(?:\/|$)/u);
  const project = workspaceMatch?.[1] ?? basename(resolve(primary));
  return new RegExp(`(?:^|/)orca/workspaces/${escapeRegExp(project)}/`, 'u');
}

export function compileRegex(raw: string | undefined, fallback: RegExp): RegExp {
  if (!raw?.trim()) return fallback;
  return new RegExp(raw, 'iu');
}

export function looksLikeAgentPane(title: string): boolean {
  return DEFAULT_AGENT_TITLE_RE.test(title);
}

function isAgentTerminal(terminal: FleetTerminal): boolean {
  return terminal.agentIdentity !== undefined
    ? Boolean(terminal.agentIdentity.trim()) : looksLikeAgentPane(terminal.title);
}

// Every supported TUI renders its running-turn marker in the bottom status region. Scrollback
// above it can quote another pane's screen (e.g. `orca terminal read` output), whose status bar
// must not make an idle pane look busy. A marker pushed above the window yields a spurious
// STOPPED (one extra alarm), which is the safe direction; a false busy silences alarms.
export const BUSY_MARKER_WINDOW_LINES = 12;

export function isBusyScreen(screen: string, busyRe: RegExp = DEFAULT_BUSY_RE): boolean {
  const statusRegion = screen
    .split(/\r?\n/u)
    .filter((line) => line.trim() !== '')
    .slice(-BUSY_MARKER_WINDOW_LINES)
    .join('\n');
  // OpenCode prints "esc interrupt" in its status bar only while a turn runs;
  // the idle status bar shows the worktree path there instead.
  // A native braille spinner is positive active work. An active command may
  // wrap once (for example, a long sleep/CI command followed by "description")
  // before the model/status chrome; do not require the spinner to be the
  // literal final content line. Older spinner scrollback with later content
  // remains ineligible.
  const activeContent = contentLines(statusRegion);
  const last = activeContent.at(-1);
  if (last?.running || (activeContent.at(-2)?.running && last
    && !/^(?:>|User:|Assistant:|Tool:|\$|[→⚙])/u.test(last.text))) return true;
  busyRe.lastIndex = 0;
  return busyRe.test(statusRegion);
}

export function hasPollingEvidence(screen: string): boolean {
  const content = contentLines(screen);
  const recent = content.slice(-2).map((line) => line.text).join('\n');
  if (POLLING_RE.test(recent)) return true;
  // A long running command wraps over several lines; its first line carries the spinner.
  const running = [...content].reverse().find((line) => line.running);
  return running !== undefined && POLLING_RE.test(running.text);
}

interface ContentLine {
  readonly text: string;
  readonly running: boolean;
}

function contentLines(screen: string): ContentLine[] {
  const lines: ContentLine[] = [];
  for (const raw of screen.split(/\r?\n/u)) {
    const framed = raw.replace(/\s+$/u, '').replace(TUI_FRAME_PREFIX_RE, '');
    if (!framed.trim() || GLYPH_ONLY_LINE_RE.test(framed)) continue;
    const running = RUNNING_SPINNER_PREFIX_RE.test(framed);
    const text = framed.replace(RUNNING_SPINNER_PREFIX_RE, '').trim();
    if (!text || CHROME_LINE_RE.test(text) || TUI_STATUS_LINE_RE.test(text)) continue;
    lines.push({ text, running });
  }
  return lines;
}

function nonChromeLines(screen: string): string[] {
  return contentLines(screen).map((line) => line.text);
}


export class FleetScreenReadError extends Error {
  readonly handle: string;

  constructor(handle: string, detail: string) {
    super(`${handle} unreadable: ${detail}`);
    this.name = 'FleetScreenReadError';
    this.handle = handle;
  }
}

export class FileFleetStateStore implements FleetPollingStore {
  readonly root: string;

  constructor(projectId: string, env: NodeJS.ProcessEnv = process.env) {
    const runtime = env.XDG_RUNTIME_DIR?.trim();
    if (!runtime) throw new Error('XDG_RUNTIME_DIR is required for fleet-sweep state');
    if (!projectId.trim()) throw new Error('projectId is required for fleet-sweep state');
    this.root = join(runtime, 'fleet-sweep', projectId.trim());
  }

  private pollingPath(handle: string): string {
    const key = createHash('sha256').update(handle).digest('hex').slice(0, 24);
    return join(this.root, `poll-${key}.mark`);
  }

  hasPollingMark(handle: string): boolean {
    return existsSync(this.pollingPath(handle));
  }

  setPollingMark(handle: string): void {
    mkdirSync(this.root, { recursive: true });
    writeFileSync(this.pollingPath(handle), `${handle}\n`, 'utf8');
  }

  clearPollingMark(handle: string): void {
    rmSync(this.pollingPath(handle), { force: true });
  }

  private waitPath(handle: string): string {
    const key = createHash('sha256').update(handle).digest('hex').slice(0, 24);
    return join(this.root, `wait-${key}.json`);
  }

  readPaneWait(handle: string): FleetPaneWait | undefined {
    try {
      const value = JSON.parse(readFileSync(this.waitPath(handle), 'utf8')) as FleetPaneWait;
      return typeof value.binding === 'string' && typeof value.wait === 'string' ? value : undefined;
    } catch {
      return undefined;
    }
  }

  writePaneWait(handle: string, wait: FleetPaneWait): void {
    mkdirSync(this.root, { recursive: true });
    writeFileSync(this.waitPath(handle), JSON.stringify({ handle, ...wait }), 'utf8');
  }

  clearPaneWait(handle: string): void {
    rmSync(this.waitPath(handle), { force: true });
  }

  prunePaneWaits(handles: ReadonlySet<string>): void {
    if (!existsSync(this.root)) return;
    for (const name of readdirSync(this.root)) {
      if (!/^wait-[0-9a-f]{24}\.json$/u.test(name)) continue;
      try {
        const value = JSON.parse(readFileSync(join(this.root, name), 'utf8')) as { handle?: string };
        if (!value.handle || !handles.has(value.handle)) rmSync(join(this.root, name), { force: true });
      } catch {
        rmSync(join(this.root, name), { force: true });
      }
    }
  }

  private diagnosticPath(handle: string): string {
    const key = createHash('sha256').update(handle).digest('hex').slice(0, 24);
    return join(this.root, `diagnostic-${key}.json`);
  }

  readDiagnosticHistory(handle: string): FleetDiagnosticHistory | undefined {
    try {
      const value = JSON.parse(readFileSync(this.diagnosticPath(handle), 'utf8')) as FleetDiagnosticHistory;
      if (typeof value.key !== 'string' || !value.key
        || typeof value.designatedAgent !== 'boolean'
        || (value.designatedAgent && (typeof value.agentIdentity !== 'string' || !value.agentIdentity.trim()))
        || (value.agentIdentity !== undefined && (typeof value.agentIdentity !== 'string' || !value.agentIdentity))
        || typeof value.tailHash !== 'string' || !/^[0-9a-f]{64}$/u.test(value.tailHash)
        || !Number.isFinite(value.firstUnchangedObservedAt)
        || (value.lastOutputAt !== undefined && !Number.isFinite(value.lastOutputAt))) return undefined;
      return value;
    } catch { return undefined; }
  }

  writeDiagnosticHistory(handle: string, observation: FleetDiagnosticHistory): void {
    mkdirSync(this.root, { recursive: true });
    writeFileSync(this.diagnosticPath(handle), JSON.stringify(observation), 'utf8');
  }

  clearDiagnosticHistory(handle: string): void {
    rmSync(this.diagnosticPath(handle), { force: true });
  }
}

export function defaultOrcaExecutor(args: readonly string[]): OrcaCommandResult {
  const result = runProcessSync({
    command: resolveOrcaExecutable(),
    args,
    timeoutMs: 15_000,
    inheritParentEnv: true,
  });
  return {
    ok: result.ok,
    stdout: result.stdout,
    stderr: result.stderr || result.error || '',
    exitCode: result.exitCode,
  };
}

function terminalCensus(payload: unknown): FleetTerminal[] {
  if (!payload || typeof payload !== 'object') {
    throw new Error('terminal list unreadable: malformed census');
  }
  const record = payload as Record<string, unknown>;
  const result = record.result;
  if (record.ok !== true || !result || typeof result !== 'object') {
    throw new Error('terminal list unreadable: malformed census');
  }
  const resultRecord = result as Record<string, unknown>;
  const terminals = resultRecord.terminals;
  const totalCount = resultRecord.totalCount;
  const truncated = resultRecord.truncated;
  if (!Array.isArray(terminals)
    || truncated !== false
    || typeof totalCount !== 'number'
    || !Number.isInteger(totalCount)
    || totalCount !== terminals.length) {
    throw new Error('terminal list unreadable: incomplete census');
  }
  return terminals.map((value, index): FleetTerminal => {
    if (!value || typeof value !== 'object') {
      throw new Error(`terminal list unreadable: malformed row ${index}`);
    }
    const item = value as Record<string, unknown>;
    const handle = typeof item.handle === 'string' ? item.handle.trim() : '';
    const worktreePath = typeof item.worktreePath === 'string' ? item.worktreePath.trim() : '';
    if (!handle || !worktreePath) {
      throw new Error(`terminal list unreadable: malformed row ${index}`);
    }
    return {
      handle,
      title: typeof item.title === 'string' ? item.title : '',
      worktreePath,
      ...(typeof item.agentIdentity === 'string' && item.agentIdentity ? { agentIdentity: item.agentIdentity } : {}),
      ...(typeof item.branch === 'string' && item.branch ? { branch: item.branch } : {}),
      ...(typeof item.incarnationId === 'string' && item.incarnationId ? { incarnationId: item.incarnationId } : {}),
      ...(typeof item.status === 'string' ? { status: item.status } : {}),
      ...(typeof item.lastOutputAt === 'number' && Number.isFinite(item.lastOutputAt)
        ? { lastOutputAt: item.lastOutputAt } : {}),
    };
  });
}

export function listFleetTerminals(executor: OrcaExecutor = defaultOrcaExecutor): FleetTerminal[] {
  const response = executor(['terminal', 'list', '--json']);
  if (!response.ok) {
    throw new Error(`terminal list unreadable: ${response.stderr || `exit ${String(response.exitCode)}`}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(response.stdout) as unknown;
  } catch (error) {
    throw new Error(`terminal list unreadable: invalid JSON (${error instanceof Error ? error.message : String(error)})`);
  }
  return terminalCensus(parsed);
}

export function readFleetScreen(handle: string, executor: OrcaExecutor = defaultOrcaExecutor): string {
  const response = executor(['terminal', 'read', '--terminal', handle, '--screen']);
  if (!response.ok) {
    throw new FleetScreenReadError(handle, response.stderr || `exit ${String(response.exitCode)}`);
  }
  // Orca's CLI header describes this read, not a quoted foreign pane in its screen.
  const boundary = response.stdout.indexOf('\n\n');
  return response.stdout.startsWith(`handle: ${handle}\n`) && boundary >= 0
    ? response.stdout.slice(boundary + 2) : response.stdout;
}

export const DEFAULT_ORCHESTRATOR_TITLE_RE = /Cursor/iu;

export function selectAgentTerminals(
  terminals: readonly FleetTerminal[],
  primary: string,
  workspaceRe: RegExp = defaultWorkspaceRegex(primary),
  coordinatorHandle?: string,
  _coordinatorTitleRe: RegExp = DEFAULT_ORCHESTRATOR_TITLE_RE,
  architectHandle?: string,
  primaryBindings: ReadonlyMap<string, string> = new Map(),
): FleetTerminal[] {
  const primaryPath = normalizedPath(primary);
  return terminals.filter((terminal) => {
    if (!terminal.worktreePath) return false;
    if (terminal.handle === coordinatorHandle || terminal.handle === architectHandle) return false;
    const isPrimary = normalizedPath(terminal.worktreePath) === primaryPath;
    const worktree = terminal.worktreePath.replaceAll('\\', '/');
    workspaceRe.lastIndex = 0;
    const inWorkspace = workspaceRe.test(worktree);
    // A primary-root title or workspace-pattern match is never a Dispatch witness.
    // The exact current worker-list/worker-show/run-show binding wins for every
    // primary pane; non-primary workspace selection is unchanged.
    if (isPrimary) return primaryBindings.has(terminal.handle);
    return inWorkspace && isAgentTerminal(terminal);
  });
}

// Read-only, per-tick admission. Run's recorded coordinator handle is historical:
// the exact selected coordinator must also be present and not exited in this census.
function verifiedPrimaryBindings(
  terminals: readonly FleetTerminal[],
  primary: string,
  projectId: string | undefined,
  coordinatorHandle: string | undefined,
  architectHandle: string | undefined,
  executor: OrcaExecutor,
): Map<string, string> {
  const verified = new Map<string, string>();
  if (!projectId?.trim() || !coordinatorHandle?.trim()) return verified;
  const root = normalizedPath(primary);
  const coordinator = terminals.filter((terminal) => terminal.handle === coordinatorHandle);
  if (coordinator.length !== 1 || !coordinator[0]?.worktreePath
    || normalizedPath(coordinator[0].worktreePath) !== root
    || coordinator[0].status?.trim().toLowerCase() === 'exited') return verified;
  const candidates = terminals.filter((terminal) => {
    if (terminal.handle === coordinatorHandle || terminal.handle === architectHandle
      || !terminal.worktreePath || normalizedPath(terminal.worktreePath) !== root
      || ![terminal.handle, terminal.incarnationId, terminal.worktreePath]
        .every((value) => typeof value === 'string' && value.trim().length > 0)
      || terminals.filter((other) => other.handle === terminal.handle).length !== 1) return false;
    return true;
  });
  if (candidates.length === 0) return verified;

  const read = (args: readonly string[]): Record<string, unknown> | undefined => {
    const response = executor(args);
    if (!response.ok) return undefined;
    try {
      const payload = JSON.parse(response.stdout) as { ok?: boolean; result?: unknown } | null;
      return payload?.ok === true && payload.result !== null
        && typeof payload.result === 'object' && !Array.isArray(payload.result)
        ? payload.result as Record<string, unknown> : undefined;
    } catch { return undefined; }
  };
  const rows: Record<string, unknown>[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const census = read(['orchestration', 'worker-list', ...(cursor ? ['--cursor', cursor] : []), '--full', '--json']);
    const page = census?.page as { hasMore?: unknown; nextCursor?: unknown } | undefined;
    const workers = census?.workers;
    if (!Array.isArray(workers) || typeof page?.hasMore !== 'boolean'
      || !workers.every((row) => row && typeof row === 'object' && !Array.isArray(row))) return verified;
    rows.push(...(workers as Record<string, unknown>[]));
    if (!page.hasMore) break;
    if (typeof page.nextCursor !== 'string' || !page.nextCursor.trim()
      || cursors.has(page.nextCursor)) return verified;
    cursor = page.nextCursor;
    cursors.add(cursor);
  } while (cursor);

  for (const terminal of candidates) {
    // No status shortcut: a failed/exited Dispatch may retain exact terminal identity.
    const matches = rows.filter((row) => row.agentTerminalHandle === terminal.handle);
    if (matches.length !== 1) continue;
    const row = matches[0]!;
    if (typeof row.taskId !== 'string' || !row.taskId.trim()
      || typeof row.dispatchId !== 'string' || !row.dispatchId.trim()) continue;
    // Terminal list need not contain branch. Reconcile it from native show only
    // when its handle, incarnation and worktree still match the same census.
    const detailed = terminal.branch?.trim() ? terminal : diagnosticTerminalDetails(terminal, executor, true);
    if (!detailed.branch?.trim()) continue;
    const shown = read(['orchestration', 'worker-show', '--dispatch', row.dispatchId, '--full', '--json']);
    // Native worker-show reports the Run as camelCase `runId`; `run_id` is the legacy spelling.
    const dispatch = shown?.dispatch as {
      id?: unknown; taskId?: unknown; runId?: unknown; run_id?: unknown; status?: unknown;
    } | undefined;
    const dispatchRunId = dispatch?.runId ?? dispatch?.run_id;
    const observation = shown?.observation as { exactWorker?: unknown; status?: unknown } | undefined;
    const observed = shown?.terminal as Partial<FleetTerminal> | undefined;
    if (dispatch?.id !== row.dispatchId || dispatch.taskId !== row.taskId
      || typeof dispatchRunId !== 'string' || !dispatchRunId.trim()
      || observation?.exactWorker !== true || typeof observation.status !== 'string'
      || !observation.status.trim()
      || !observed || ![observed.handle, observed.incarnationId, observed.worktreePath, observed.branch]
        .every((value) => typeof value === 'string' && value.trim().length > 0)
      || observed.handle !== terminal.handle || observed.incarnationId !== terminal.incarnationId
      || observed.worktreePath !== terminal.worktreePath || observed.branch !== detailed.branch
      || (typeof row.dispatchStatus === 'string' && typeof dispatch.status === 'string'
        && row.dispatchStatus !== dispatch.status)) continue;
    const runResult = read(['orchestration', 'run-show', '--id', dispatchRunId, '--full', '--json']);
    const run = runResult?.run as { id?: unknown; coordinator_handle?: unknown } | undefined;
    if (run?.id !== dispatchRunId || run.coordinator_handle !== coordinatorHandle) continue;
    verified.set(terminal.handle, JSON.stringify([
      projectId, terminal.handle, terminal.incarnationId, terminal.worktreePath, detailed.branch,
      row.taskId, row.dispatchId, dispatchRunId,
    ]));
  }
  return verified;
}

// OpenCode's idle composer is the final gutter block closed by its `╹▀▀▀` border. On a
// wide pane its right column wraps `<worktree path>:<branch>`. The block is stripped only
// when that column is proven; the footer below the border can be overwritten by status
// text, so its content is never read. Any other gutter text stays an incoming message.
function withoutOpenCodeComposer(screen: string): string {
  const lines = screen.split(/\r?\n/u);
  let border = lines.length - 1;
  const borderRe = /^\s*╹▀{8,}(?:\s+(\S+))?\s*$/u;
  while (border >= 0 && !borderRe.test(lines[border]!)) border -= 1;
  if (border < 0) return screen;
  let start = border;
  let indent: number | undefined;
  const borderTail = borderRe.exec(lines[border]!)?.[1];
  const column: string[] = borderTail ? [borderTail] : [];
  while (start > 0 && /^\s*┃/u.test(lines[start - 1]!)) {
    // A narrow pane wraps the column onto the model status row: `┃  <model · …>   <fragment>`.
    const modelRow = /^(\s*┃\s+(\S.*?)\s{2,})(\S+)\s*$/u.exec(lines[start - 1]!);
    const right = /^(\s*┃\s{20,})(\S+)\s*$/u.exec(lines[start - 1]!)
      ?? (modelRow && TUI_STATUS_LINE_RE.test(modelRow[2]!) ? [modelRow[0], modelRow[1], modelRow[3]] : null);
    if (right && (indent === undefined || right[1]!.length === indent)) {
      indent = right[1]!.length;
      column.unshift(right[2]!);
    } else if (right || contentLines(lines[start - 1]!).length > 0) break;
    start -= 1;
  }
  const path = /^(~?\/[^\s:]+):[^\s:]+$/u.exec(column.join(''))?.[1];
  if (!path) return screen;
  return lines.slice(0, start).join('\n');
}

// A finished turn's completion banner reports its duration, not a new outcome: Claude Code
// `✻ Cooked for 51s · done 11:01 AM`, OpenCode `▣  Build · glm-5.3 · 2m 3s`.
const COMPLETION_BANNER_RE = /^(?:[✻✶✳✢✽*]\s+)?[A-Z]\p{Ll}+ for \d+(?:\.\d+)?[hms](?:\s+\d+(?:\.\d+)?[hms])*(?:\s+·\s+done(?:\s+\d{1,2}:\d{2}(?:\s*[AP]M)?)?)?$|^[A-Z][\w-]* · [^·]+ · \d+(?:\.\d+)?[hms](?:\s+\d+(?:\.\d+)?[hms])*$/u;

const OWN_TOOL_LINE_RE = /^(?:Tool:|\$|#\s*Running\b|[→⚙]\s|Click to expand\b|[\[{]|"[^"]+"\s*:|```|===|handle:|source:|(?:[┌└├]\s*)?(?:Bash|Shell|Read|Write|Edit|Grep|Glob)\b|(?:orca|gh|git|node|npm|mise|python|curl|bash|sh)\s)/iu;
const NEW_OUTCOME_RE = /\?\s*$|\b(?:STOPPED|done|finished|handed[- ]off|worker_done|error)\b/iu;

/**
 * Join pane rows of one wrapped outcome. A row break normally stands for a space; a terminal that
 * hard-wraps inside a 40-hex head SHA splits the token, so a hex tail and a hex head that together
 * make exactly 40 digits rejoin without the space.
 */
export function joinWrappedRows(rows: readonly string[]): string {
  let out = '';
  for (const row of rows) {
    if (!out) { out = row; continue; }
    const tail = /(?:^|\s)([0-9a-f]{1,39})$/u.exec(out)?.[1];
    const head = /^([0-9a-f]{1,39})(?=\s|$)/u.exec(row)?.[1];
    out += tail && head && tail.length + head.length === 40 ? row : ' ' + row;
  }
  return out.trim();
}

// Only the final own response is an outcome. A park quoted in a tool result, instruction,
// table or older response does not authorize waiting. Wrapped outcome lines are joined.
export function ownPaneOutcome(screen: string): { wait?: string; acknowledgment: boolean } {
  const toolLine = OWN_TOOL_LINE_RE;
  // Raw OpenCode gutters render both incoming messages and own tools. Only a
  // non-tool block advances the incoming boundary; subsequent tool blocks stay own work.
  const rawLines = withoutBannerTail(withoutOpenCodeComposer(screen).split(/\r?\n/u));
  let incoming = -1;
  let toolBlock = false;
  for (let index = 0; index < rawLines.length;) {
    if (!/^\s*┃/u.test(rawLines[index]!)) { index += 1; continue; }
    const start = index;
    while (index < rawLines.length && /^\s*┃/u.test(rawLines[index]!)) index += 1;
    const block = rawLines.slice(start, index);
    const first = block.find((raw) => raw.replace(TUI_FRAME_PREFIX_RE, '').trim());
    if (!first || !/^\s*┃[ \t]{2,}/u.test(first)) continue;
    if (toolLine.test(first.replace(TUI_FRAME_PREFIX_RE, '').trim())) toolBlock = true;
    else if (nonChromeLines(block.join('\n')).length > 0) { incoming = index - 1; toolBlock = false; }
  }
  screen = rawLines.slice(incoming + 1).join('\n');
  const paragraphs = screen.split(/\r?\n\s*(?:[┃│]\s*)?\r?\n/u).map((part) => nonChromeLines(part)
    .filter((line) => !/^(?:>|→ Add a follow-up|\d+ tasks?)\s*$/u.test(line))).filter((part) => part.length > 0);
  const lines = paragraphs.at(-1) ?? [];
  const boundary = lines.reduce((last, line, index) => /^(?:>\s+|User:|Assistant:)/iu.test(line) ? index : last, -1);
  const spoken = boundary < 0 ? lines : /^Assistant:/iu.test(lines[boundary]!)
    ? [lines[boundary]!.replace(/^Assistant:\s*/iu, ''), ...lines.slice(boundary + 1)].filter(Boolean)
    : lines.slice(boundary + 1);
  const start = spoken.reduce((last, line, index) => /^PARKED(?: on\b|:)/iu.test(line) ? index : last, -1);
  // The last PARKED line wins over a trailing completion banner; the banner never joins its reason.
  const own = start < 0 ? spoken
    : [...spoken.slice(0, start + 1), ...spoken.slice(start + 1).filter((line) => !COMPLETION_BANNER_RE.test(line))];
  const response = joinWrappedRows(own.slice(Math.max(0, start)));
  const context = own.slice(0, Math.max(0, start));
  const newOutcome = NEW_OUTCOME_RE;
  // A blank paragraph does not terminate a foreign tool or incoming User boundary.
  // Only an explicit Assistant: header can positively reset that provenance.
  const preceding = paragraphs.slice(0, -1).flat();
  const precedingBoundary = preceding.reduce((last, line, index) =>
    (/^(?:>\s+|User:|Assistant:)/iu.test(line) || toolLine.test(line)) ? index : last, -1);
  const precedingForeign = precedingBoundary >= 0
    && !/^Assistant:/iu.test(preceding[precedingBoundary]!);
  const explicitOwn = boundary >= 0 && /^Assistant:/iu.test(lines[boundary]!);
  const foreign = (boundary >= 0 && /^User:/iu.test(lines[boundary]!))
    || context.some((line) => toolLine.test(line))
    || (precedingForeign && !explicitOwn);
  const superseded = own.slice(Math.max(0, start) + 1).some((line) => toolLine.test(line) || newOutcome.test(line));
  const lastContent = contentLines(screen).at(-1);
  const inFlightPark = lastContent?.running && /^PARKED(?:\s+on\b|:)/iu.test(lastContent.text);
  const wait = !inFlightPark && !foreign && !superseded
    && /^PARKED(?: on\s+|:\s*(?:wait\s+)?)(.+)$/iu.exec(response)?.[1];
  // The turn, including tool paragraphs before its final summary, must be a short own
  // response with no work or new outcome. Its natural language does not authorize parking.
  const turn = paragraphs.flat();
  const turnBoundary = turn.reduce((last, line, index) => /^(?:>\s+|User:|PARKED(?: on\b|:))/iu.test(line) ? index : last, -1);
  const turnLines = turn.slice(turnBoundary + 1).map((line) => line.replace(/^Assistant:\s*/iu, '')).filter(Boolean);
  const acknowledgment = !foreign && !toolBlock && turnLines.length <= 3
    && !turnLines.some((line) => toolLine.test(line) || newOutcome.test(line));
  return { ...(wait ? { wait: `PARKED on ${wait}` } : {}), acknowledgment };
}

// Use the already-owned Orca task/runtime evidence; screen text never supplies task identity.
function liveTaskBinding(terminal: FleetTerminal, projectId: string, executor: OrcaExecutor): string | undefined {
  const read = (args: readonly string[]): Record<string, unknown> | undefined => {
    const result = executor(args);
    if (!result.ok) return undefined;
    try {
      const receipt = JSON.parse(result.stdout) as { ok?: boolean; result?: Record<string, unknown> };
      return receipt.ok === true ? receipt.result : undefined;
    } catch { return undefined; }
  };
  const rows: Record<string, unknown>[] = [];
  const cursors = new Set<string>();
  let cursor: string | undefined;
  do {
    const census = read(['orchestration', 'worker-list', ...(cursor ? ['--cursor', cursor] : []), '--full', '--json']);
    const page = census?.page as { hasMore?: boolean; nextCursor?: string } | undefined;
    if (!Array.isArray(census?.workers) || typeof page?.hasMore !== 'boolean') return undefined;
    rows.push(...census.workers.filter((value): value is Record<string, unknown> => Boolean(value) && typeof value === 'object'));
    if (!page.hasMore) break;
    if (!page.nextCursor || cursors.has(page.nextCursor)) return undefined;
    cursor = page.nextCursor;
    cursors.add(cursor);
  } while (cursor);
  const matches = rows.filter((value) => value.agentTerminalHandle === terminal.handle
    && value.dispatchStatus === 'dispatched');
  if (matches.length !== 1) return undefined;
  const row = matches[0] as { dispatchId?: string; taskId?: string };
  if (!row.dispatchId || !row.taskId) return undefined;
  const worker = read(['orchestration', 'worker-show', '--dispatch', row.dispatchId, '--full', '--json']);
  const dispatch = worker?.dispatch as { id?: string; taskId?: string; status?: string } | undefined;
  const observed = worker?.terminal as FleetTerminal | undefined;
  const observation = worker?.observation as { status?: string; exactWorker?: boolean } | undefined;
  if (dispatch?.id !== row.dispatchId || dispatch.taskId !== row.taskId || dispatch.status !== 'dispatched'
    || observation?.status !== 'live' || observation.exactWorker !== true
    || observed?.handle !== terminal.handle || observed.incarnationId !== terminal.incarnationId
    || observed.worktreePath !== terminal.worktreePath || observed.branch !== terminal.branch) return undefined;
  return JSON.stringify([projectId, terminal.handle, terminal.incarnationId, terminal.worktreePath, terminal.branch, row.taskId, row.dispatchId]);
}
// A new own message or tool start: Claude bullet glyph lines, or a tool/command line.
const OWN_MESSAGE_START_RE = /^\s*[●⏺]\s*\S/u;
// A user prompt with text: Claude `❯ text`, `> text`, `User: text`; `Assistant:` starts a new own message. An empty prompt glyph is chrome.
const USER_PROMPT_RE = /^\s*(?:[❯>]\s+\S|(?:User|Assistant):\s*\S)/u;

function bannerRow(raw: string): boolean {
  const row = contentLines(raw)[0];
  return row !== undefined && !row.running && COMPLETION_BANNER_RE.test(row.text);
}

// A completion banner ends the turn: the recap, update notice and footer rows below it are chrome.
// The tail is dropped only below the first banner that follows the last own PARKED line.
function withoutBannerTail(lines: readonly string[]): string[] {
  let park = -1;
  lines.forEach((raw, index) => { if (/^PARKED on\s+\S/u.test(raw.replace(TUI_FRAME_PREFIX_RE, '').trim())) park = index; });
  if (park < 0) return [...lines];
  const banner = lines.findIndex((raw, index) => index > park && bannerRow(raw));
  return banner < 0 ? [...lines] : lines.slice(0, banner + 1);
}

/**
 * Denylist park rule. The park is the last line starting with `PARKED on`. It is current unless a
 * later line is a user prompt with text, a new own message or tool start, a new outcome, a running
 * spinner, or a non-empty OpenCode gutter row left after the composer is stripped. A completion
 * banner ends the window: recap, update banner and footer rows below it are ignored. Rows that
 * wrap the park line directly below it join it; text after a blank row is a new paragraph.
 */
function currentParkLine(screen: string): string | undefined {
  const lines = withoutOpenCodeComposer(screen).split(/\r?\n/u);
  let park = -1;
  lines.forEach((raw, index) => {
    const framed = raw.replace(/\s+$/u, '').replace(TUI_FRAME_PREFIX_RE, '');
    if (!RUNNING_SPINNER_PREFIX_RE.test(framed) && /^PARKED on\s+\S/u.test(framed.trim())) park = index;
  });
  if (park < 0) return undefined;
  const rows = [lines[park]!.replace(/\s+$/u, '').replace(TUI_FRAME_PREFIX_RE, '').trim()];
  let gap = false;
  for (const raw of lines.slice(park + 1)) {
    const trimmed = raw.replace(/\s+$/u, '');
    if (!trimmed.trim()) { gap = true; continue; }
    if (GLYPH_ONLY_LINE_RE.test(trimmed.replace(TUI_FRAME_PREFIX_RE, ''))) { gap = true; continue; }
    if (USER_PROMPT_RE.test(trimmed) || OWN_MESSAGE_START_RE.test(trimmed)) return undefined;
    const row = contentLines(raw)[0];
    // An OpenCode gutter row with content that is not chrome is an incoming message.
    if (/^\s*┃/u.test(raw)) { if (row) return undefined; continue; }
    if (!row) continue;
    if (!row.running && COMPLETION_BANNER_RE.test(row.text)) break;
    if (row.running || OWN_TOOL_LINE_RE.test(row.text) || NEW_OUTCOME_RE.test(row.text)) return undefined;
    if (gap) return undefined;
    rows.push(row.text);
  }
  return joinWrappedRows(rows);
}

/** The last `PARKED on` line is park authority unless a later user prompt, own message/tool start, spinner or gutter row follows it. */
export function lastFleetParkedLine(screen: string): string | undefined {
  return currentParkLine(screen);
}

export function classifyFleetPane(
  screen: string,
  handle: string,
  store: FleetPollingStore,
  busyRe: RegExp = DEFAULT_BUSY_RE,
): FleetPaneState {
  const parked = lastFleetParkedLine(screen);
  if (parked) {
    store.clearPollingMark(handle);
    return 'PARKED';
  }
  const busy = isBusyScreen(screen, busyRe);
  if (!busy) {
    store.clearPollingMark(handle);
    return ownPaneOutcome(screen).wait ? 'PARKED' : 'STOPPED';
  }

  if (!hasPollingEvidence(screen)) {
    store.clearPollingMark(handle);
    return 'busy';
  }

  const consecutive = store.hasPollingMark(handle);
  store.setPollingMark(handle);
  return consecutive ? 'POLLING' : 'busy';
}

// All permission-derived output is a small, inert structural projection. Do not
// include arbitrary TUI text, tool arguments or raw screen tails in JSON or alarms.
function stripPermissionControls(value: string): string {
  return value
    .replace(/\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)/gu, ' ')
    .replace(/\u001b\[[0-?]*[ -/]*[@-~]/gu, ' ')
    .replace(/\u001b[@-_]/gu, ' ')
    .replace(/[\u0000-\u001f\u007f-\u009f\u061c\u200b-\u200f\u202a-\u202e\u2060-\u2069\ufeff]/gu, ' ');
}

function permissionUiLines(screen: string): string[] {
  return screen.split(/\r?\n/u).map((line) => stripPermissionControls(line)
    .replace(/^\s*[┃│║]\s*/u, '').trim());
}

function safePermissionTarget(value: string): string | undefined {
  if (value.length === 0 || value.length > 160 || !/^[a-zA-Z0-9._/-]+$/u.test(value)
    || value.startsWith('/') || value.startsWith('-') || value.includes('..')
    || value.includes('//') || /^[A-Za-z]:/u.test(value)
    || !/[a-zA-Z0-9]/u.test(value)) return undefined;
  // Redact recognizable credentials and secret-bearing path components before
  // projecting either the target or excerpt. .env and benign fixture names stay literal.
  if (value.split('/').some((part) =>
    /^(?:gh[pousr]_[a-zA-Z0-9_]{15,}|github_pat_[a-zA-Z0-9_]{15,}|sk-(?:proj-)?[a-zA-Z0-9_-]{16,}|xox[baprs]-[a-zA-Z0-9-]{10,}|AKIA[A-Z0-9]{16})$/u.test(part)
    || /(?:^|[._-])(?:token|secret|private|password|passwd|credentials?|api[-_]?key|access[-_]?key|bearer)(?:$|[._-])/iu.test(part))) {
    return '[redacted]';
  }
  return value;
}

// OpenCode v1.18.35 shows "△ Permission required" with a separate "→ Read"
// tool line and a Path field. Recognize that structural UI, not a quoted phrase.
// The screen transport cannot distinguish a byte-identical copied active UI.
const PERMISSION_HEADER_RE = /^(?:△\s*)?Permission required(?:\s*[:—-]\s*.*)?$/iu;

export function visibleOpenCodePermission(screen: string): FleetPermissionObservation | undefined {
  const lines = permissionUiLines(screen);
  const headers = lines.flatMap((line, index) =>
    PERMISSION_HEADER_RE.test(line) ? [index] : []);
  if (headers.length === 0) return undefined;
  const start = headers.at(-1)!;
  // Reject an obvious quoted/tool-output or fenced occurrence.
  const above = lines.slice(0, start);
  if (above.filter((line) => /^\x60\x60\x60/u.test(line)).length % 2 === 1
    || /^\s*(?:>|Tool:|Output:|\$)/iu.test(lines[start - 1] ?? '')) return undefined;
  const region = lines.slice(start).filter(Boolean);
  if (region.length < 3 || region.length > 18) return undefined;
  // An inline header/tool label remains recognizable, but a separate Read
  // request must have an associated matching native Path field. Do not search
  // arbitrary quoted prose or the menu footer for a coincidental tool name.
  const inline = /^(?:△\s*)?Permission required\s*[:—-]\s*(Read|Write|Edit|Bash|Grep|Glob)\s+(\S+)$/iu.exec(region[0]!);
  const tool = region.slice(1, 5).map((line) =>
    /^→\s*(Read|Write|Edit|Bash|Grep|Glob)\s+(\S+)$/iu.exec(line)).find(Boolean);
  const pair = inline ?? tool;
  if (!pair) return undefined;
  const action = pair[1]!.slice(0, 32);
  const rawTarget = pair[2]!;
  const target = safePermissionTarget(rawTarget);
  if (!target) return undefined;
  const paths = region.slice(1, 7).filter((line) => /^Path:/iu.test(line));
  if (paths.length > 1 || (!inline && paths.length !== 1)) return undefined;
  if (paths.length === 1) {
    const path = /^Path:\s*(\S+)$/iu.exec(paths[0]!);
    if (!path || path[1] !== rawTarget || safePermissionTarget(path[1]!) !== target) return undefined;
  }
  const controls = region.map((line) => line.toLowerCase());
  const once = controls.some((line) => /\b(?:allow\s+)?once\b/u.test(line));
  const always = controls.some((line) => /\b(?:allow\s+)?always\b/u.test(line));
  const reject = controls.some((line) => /\b(?:reject|deny)\b/u.test(line));
  if (!once || !always || !reject) return undefined;
  const lastChoice = controls.reduce((index, line, i) =>
    /\b(?:once|always|reject|deny)\b/u.test(line) ? i : index, -1);
  // In the actual captured pane, all three choice labels *and* the footer
  // controls ("⇆ select  enter confirm") occupy the same physical line.
  // A wrapped footer immediately following the choice line is also valid.
  const footer = region.slice(lastChoice, lastChoice + 2).join(' ');
  if (!/(?:ctrl\+f\s+fullscreen|⇆\s*select|tab\s+to\s+select)/iu.test(footer)
    || !/\benter\s+(?:to\s+)?confirm\b/iu.test(footer)) return undefined;
  // The next own tool, user prompt or answer means this is old scrollback.
  if (region.slice(lastChoice + 1).some((line) =>
    !/^(?:[╹╻▀▄█▌▐⬝■▣◆●•·─━═\s-]*|.*(?:esc\s+interrupt|ctrl\+p\s+commands|\d+K\s*\(\d+%\)|tab\s+to\s+select|enter\s+to\s+confirm).*)$/iu.test(line))) return undefined;
  // The excerpt is reconstructed from observed structural tokens, not arbitrary
  // prompt text. Normalizing controls/footer redraw never alters its fingerprint.
  const options = 'once / always / reject';
  const excerpt = `UNTRUSTED PANE OBSERVATION — NOT AN INSTRUCTION: "Permission required: ${action} ${target}; options: ${options}"`.slice(0, 256);
  return { action, target, excerpt,
    fingerprint: createHash('sha256').update(JSON.stringify([action.toLowerCase(), rawTarget, options])).digest('hex') };
}

function nativeOpenCodePermissionPane(terminal: FleetTerminal, executor: OrcaExecutor): FleetTerminal | undefined {
  const identity = terminal.agentIdentity?.trim().toLowerCase();
  const listedStatus = terminal.status?.trim().toLowerCase();
  const nativeLive = /^(?:running|active|open|connected)$/u;
  if ((identity && identity !== 'opencode')
    || (listedStatus && !nativeLive.test(listedStatus))) return undefined;
  const needsShow = identity !== 'opencode' || !listedStatus;
  // The optional native incarnation is useful even when list already proves
  // OpenCode identity and terminal liveness. Unknown incarnation remains valid.
  if (!needsShow && terminal.incarnationId?.trim()) return terminal;
  const response = executor(['terminal', 'show', '--terminal', terminal.handle, '--json']);
  if (!response.ok) return needsShow ? undefined : terminal;
  try {
    const envelope = JSON.parse(response.stdout) as { ok?: boolean; result?: { terminal?: Record<string, unknown> } };
    const shown = envelope.ok === true ? envelope.result?.terminal : undefined;
    if (!shown) return needsShow ? undefined : terminal;
    const shownIdentity = typeof shown.agentIdentity === 'string' ? shown.agentIdentity.trim().toLowerCase() : undefined;
    const shownStatus = typeof shown.status === 'string' ? shown.status.trim().toLowerCase() : undefined;
    if (shown.handle !== terminal.handle || typeof shown.worktreePath !== 'string'
      || normalizedPath(shown.worktreePath) !== normalizedPath(terminal.worktreePath)
      || (terminal.incarnationId && shown.incarnationId !== terminal.incarnationId)
      || shown.connected !== true
      || (shownIdentity && shownIdentity !== 'opencode')
      || (shownStatus && !nativeLive.test(shownStatus))
      || (identity !== 'opencode' && shownIdentity !== 'opencode')) return undefined;
    return { ...terminal,
      ...(identity !== 'opencode' ? { agentIdentity: 'opencode' } : {}),
      ...(typeof shown.incarnationId === 'string' && shown.incarnationId
        ? { incarnationId: shown.incarnationId } : {}),
      ...(shownStatus ? { status: shownStatus } : {}) };
  } catch { return needsShow ? undefined : terminal; }
}

function positivePermissionClearance(screen: string): boolean {
  const lines = permissionUiLines(screen);
  // The modal's "→ Read" is not completed own work. Require a distinguishable
  // completed ordinary response; header loss, menu fragments and partial
  // redraws cannot re-arm an already attempted permission warning.
  const completedWork = /^(?:Assistant:\s+\S|Tool:\s+(?:completed|finished|done|result|success)\b)/iu;
  const lastHeader = lines.reduce((index, line, i) =>
    PERMISSION_HEADER_RE.test(line) ? i : index, -1);
  if (lastHeader >= 0) {
    const lastDecision = lines.reduce((index, line, i) =>
      i > lastHeader && /\b(?:Allow once|Allow always|Reject|Deny)\b/iu.test(line) ? i : index, -1);
    return lastDecision >= 0 && lines.slice(lastDecision + 1).some((line) => completedWork.test(line));
  }
  if (lines.some((line) =>
    /^(?:→\s*(?:Read|Write|Edit|Bash|Grep|Glob)\b|Path:\s*\S)/iu.test(line)
    || /\b(?:Allow once|Allow always|Reject|Deny)\b|⇆\s*select|\benter\s+confirm\b|ctrl\+f\s+fullscreen/iu.test(line))) {
    return false;
  }
  return lines.some((line) => completedWork.test(line));
}

export function runFleetSweep(options: FleetSweepOptions): FleetPaneObservation[] {
  const executor = options.executor ?? defaultOrcaExecutor;
  const store = options.store ?? new FileFleetStateStore(options.projectId ?? '');
  const terminals = options.terminals ?? listFleetTerminals(executor);
  const workspaceRe = options.workspaceRe ?? defaultWorkspaceRegex(options.primary);
  const coordinatorHandle = options.coordinatorHandle ?? process.env.ORCH_HANDLE?.trim();
  const architectHandle = options.architectHandle ?? process.env.ARCHITECT_HANDLE?.trim();
  const censusCache = new Map<string, OrcaCommandResult>();
  const bindingExecutor: OrcaExecutor = (args) => {
    if (args[0] !== 'orchestration' || args[1] !== 'worker-list') return executor(args);
    const key = JSON.stringify(args);
    if (!censusCache.has(key)) censusCache.set(key, executor(args));
    return censusCache.get(key)!;
  };
  const primaryBindings = verifiedPrimaryBindings(
    terminals, options.primary, options.projectId,
    coordinatorHandle, architectHandle, bindingExecutor,
  );
  // The caller's existing log is the recovery surface for missing Dispatch evidence.
  // Report only agent-looking primary candidates, not the coordinator/architect.
  if (options.onMissingPrimaryBinding) {
    const root = normalizedPath(options.primary);
    const reported = new Set<string>();
    for (const terminal of terminals) {
      if (!terminal.worktreePath || normalizedPath(terminal.worktreePath) !== root
        || terminal.handle === coordinatorHandle || terminal.handle === architectHandle
        || !isAgentTerminal(terminal) || primaryBindings.has(terminal.handle)
        || reported.has(terminal.handle)) continue;
      reported.add(terminal.handle);
      options.onMissingPrimaryBinding(terminal);
    }
  }
  const selected = selectAgentTerminals(
    terminals,
    options.primary,
    workspaceRe,
    coordinatorHandle,
    options.coordinatorTitleRe ?? compileRegex(process.env.ORCH_TITLE_RE, DEFAULT_ORCHESTRATOR_TITLE_RE),
    architectHandle,
    primaryBindings,
  );
  const lineCount = options.lines ?? 4;
  store.prunePaneWaits?.(new Set(selected.map((terminal) => terminal.handle)));
  if (!Number.isInteger(lineCount) || lineCount < 0) throw new Error('--lines must be a non-negative integer');
  const busyRe = options.busyRe ?? DEFAULT_BUSY_RE;

  return selected.flatMap((terminal): FleetPaneObservation[] => {
    const primaryBinding = primaryBindings.get(terminal.handle);
    if (primaryBinding && terminal.status?.trim().toLowerCase() === 'exited') {
      store.clearPollingMark(terminal.handle);
      store.clearPaneWait?.(terminal.handle);
      return [{ ...terminal, state: 'STOPPED', lines: [], taskBinding: primaryBinding }];
    }
    let screen: string;
    try {
      screen = readFleetScreen(terminal.handle, executor);
    } catch (error) {
      store.clearPollingMark(terminal.handle);
      if (primaryBinding) {
        store.clearPaneWait?.(terminal.handle);
        // Still a selected native contender: reported so callers never treat it as absent.
        if (options.onUnreadable && error instanceof FleetScreenReadError) options.onUnreadable(terminal, error, true);
        return []; // No inferred state for an unreadable primary pane; preserve readable peers.
      }
      if (options.onUnreadable && error instanceof FleetScreenReadError) {
        options.onUnreadable(terminal, error);
        return []; // Diagnosed separately; no state, and never a Wake recipient.
      }
      throw error;
    }
    const outcome = ownPaneOutcome(screen);
    const parkedLine = lastFleetParkedLine(screen);
    const binding = primaryBinding ?? (terminal.incarnationId && terminal.status !== 'exited'
      ? liveTaskBinding(terminal, options.projectId ?? '', bindingExecutor)
        ?? JSON.stringify([options.projectId ?? '', terminal.handle, terminal.incarnationId, terminal.worktreePath, terminal.branch])
      : undefined);
    const previous = store.readPaneWait?.(terminal.handle);
    // Acknowledgment-only retention belongs to the previous Task/incarnation.
    // A literal final PARKED line still needs no Task or generation proof.
    const retained = outcome.acknowledgment && previous && previous.binding === binding ? previous.wait : undefined;
    const baseState = classifyFleetPane(screen, terminal.handle, store, busyRe);
    // Only this new branch consults native OpenCode/liveness metadata; the
    // existing classifier and all other agents retain their original inputs.
    const candidatePermission = visibleOpenCodePermission(screen);
    const candidateClearance = !candidatePermission && positivePermissionClearance(screen);
    const nativeCandidate = !terminal.agentIdentity?.trim()
      || terminal.agentIdentity.trim().toLowerCase() === 'opencode';
    const permissionTerminal = nativeCandidate && (candidatePermission || candidateClearance)
      ? nativeOpenCodePermissionPane(terminal, executor) : undefined;
    const permission = permissionTerminal ? candidatePermission : undefined;
    const permissionCleared = Boolean(permissionTerminal && candidateClearance);
    const state: FleetPaneState = permission ? 'PERMISSION' : baseState;
    const stale = previous && previous.binding !== binding && previous.wait === outcome.wait;
    const wait = !permission && state !== 'busy' && state !== 'POLLING'
      ? parkedLine ?? (terminal.status !== 'exited' && (!stale || outcome.acknowledgment) ? outcome.wait ?? retained : undefined)
      : undefined;
    if (state !== 'busy' && state !== 'POLLING') {
      if (binding && wait) store.writePaneWait?.(terminal.handle, { binding, wait });
      // Keep a mismatched old outcome only as rejection evidence until it leaves the screen.
      else if (!stale) store.clearPaneWait?.(terminal.handle);
    }
    return [{
      ...terminal,
      ...(permissionTerminal?.incarnationId && !terminal.incarnationId
        ? { incarnationId: permissionTerminal.incarnationId } : {}),
      state: permission ? 'PERMISSION' : wait ? 'PARKED' : state === 'PARKED' ? 'STOPPED' : state,
      ...(permission ? { permission } : {}),
      ...(permissionCleared ? { permissionCleared: true } : {}),
      ...(wait ? { wait } : {}),
      ...(wait && outcome.wait === wait && state === 'PARKED'
        ? { ownParkObservation: nonChromeLines(withoutBannerTail(withoutOpenCodeComposer(screen).split(/\r?\n/u)).join('\n'))
          .filter((line) => !COMPLETION_BANNER_RE.test(line)).at(-1) ?? outcome.wait } : {}),
      ...(binding ? { taskBinding: binding } : {}),
      lines: permission || lineCount === 0 ? [] : nonChromeLines(screen).slice(-lineCount),
    }];
  });
}

// Advisory projection. Unlike runFleetSweep, this tolerates one unreadable screen and
// includes historical shell candidates; none of its outputs enter actionablePanes.
const SHELL_TITLE_RE = /^(?:bash|zsh|fish|sh|dash|ksh)(?:\s|$|[-:])/iu;
const HUNG_AFTER_MS = 900_000;

// The terminal-list summary contract does not promise branch or agentIdentity.
// Terminal show is the existing native field-bearing read; consume it only after
// checking the list incarnation/worktree/handle against the returned metadata.
function diagnosticTerminalDetails(
  terminal: FleetTerminal, executor: OrcaExecutor, allowExited = false,
): FleetTerminal {
  if (!terminal.incarnationId?.trim() || (terminal.status === 'exited' && !allowExited)
    || (terminal.branch?.trim() && terminal.agentIdentity?.trim())) return terminal;
  const response = executor(['terminal', 'show', '--terminal', terminal.handle, '--json']);
  if (!response.ok) return terminal;
  try {
    const envelope = JSON.parse(response.stdout) as { ok?: boolean; result?: { terminal?: Record<string, unknown> } };
    const shown = envelope.ok === true ? envelope.result?.terminal : undefined;
    if (!shown) return terminal;
    if (shown.handle !== terminal.handle || shown.incarnationId !== terminal.incarnationId
      || typeof shown.worktreePath !== 'string'
      || normalizedPath(shown.worktreePath) !== normalizedPath(terminal.worktreePath)) {
      // A contradictory native show invalidates history even if list had a branch.
      return { ...terminal, branch: '' };
    }
    // Conflicting list/show branch or agent identity is not trustworthy
    // attribution. Withhold the key rather than promoting either candidate.
    if ((terminal.branch && typeof shown.branch === 'string' && terminal.branch !== shown.branch)
      || (terminal.agentIdentity && typeof shown.agentIdentity === 'string'
        && terminal.agentIdentity !== shown.agentIdentity)) return { ...terminal, branch: '' };
    return {
      ...terminal,
      ...(typeof shown.branch === 'string' && shown.branch.trim() && !terminal.branch
        ? { branch: shown.branch } : {}),
      ...(typeof shown.agentIdentity === 'string' && shown.agentIdentity.trim() && !terminal.agentIdentity
        ? { agentIdentity: shown.agentIdentity } : {}),
      ...(typeof shown.lastOutputAt === 'number' && Number.isFinite(shown.lastOutputAt)
        && terminal.lastOutputAt === undefined ? { lastOutputAt: shown.lastOutputAt } : {}),
      ...(typeof shown.status === 'string' && !terminal.status ? { status: shown.status } : {}),
    };
  } catch {
    return terminal;
  }
}

function diagnosticKey(project: string, terminal: FleetTerminal): string | undefined {
  if (![project, terminal.handle, terminal.incarnationId, terminal.worktreePath, terminal.branch]
    .every((part) => typeof part === 'string' && part.trim().length > 0)) return undefined;
  return JSON.stringify([project, terminal.handle, terminal.incarnationId, normalizedPath(terminal.worktreePath), terminal.branch]);
}

export function collectFleetDiagnostics(options: FleetDiagnosticOptions): FleetDiagnostic[] {
  const executor = options.executor ?? defaultOrcaExecutor;
  const store = options.store ?? new FileFleetStateStore(options.projectId);
  let terminals: readonly FleetTerminal[];
  try {
    terminals = options.terminals ?? listFleetTerminals(executor);
  } catch {
    return [{ reason: 'fleet_census_unreadable', evidence: 'terminal list --json: incomplete_or_malformed' }];
  }
  const workspaceRe = options.workspaceRe ?? defaultWorkspaceRegex(options.primary);
  const primary = normalizedPath(options.primary);
  const primaryBindings = verifiedPrimaryBindings(
    terminals, options.primary, options.projectId,
    options.coordinatorHandle, options.architectHandle, executor,
  );
  const now = (options.now ?? Date.now)();
  const diagnostics: FleetDiagnostic[] = [];
  for (const listed of terminals) {
    if (listed.handle === options.coordinatorHandle || listed.handle === options.architectHandle) continue;
    if (!listed.worktreePath || !listed.handle) continue;
    workspaceRe.lastIndex = 0;
    const inWorkspace = workspaceRe.test(listed.worktreePath.replaceAll('\\', '/'));
    const boundPrimary = primaryBindings.has(listed.handle);
    // Primary-root evidence is Dispatch/Run-only even when the workspace regex
    // also happens to match the primary checkout.
    if (normalizedPath(listed.worktreePath) === primary && !boundPrimary) {
      if (isAgentTerminal(listed)) diagnostics.push({
        handle: listed.handle, title: listed.title, worktreePath: listed.worktreePath,
        ...(listed.incarnationId ? { incarnationId: listed.incarnationId } : {}),
        reason: 'primary_binding_missing',
        evidence: 'next: owner reports the exact Dispatch, or the orchestrator reads the pane',
      });
      continue;
    }
    if (!boundPrimary && !inWorkspace) continue;
    const old = store.readDiagnosticHistory?.(listed.handle);
    // Never-agent shells without exact historical designation are not diagnostic candidates.
    if (!boundPrimary && !listed.agentIdentity && !looksLikeAgentPane(listed.title)
      && listed.status?.toLowerCase() !== 'exited' && !(old?.designatedAgent && old.agentIdentity)) continue;
    const terminal = diagnosticTerminalDetails(listed, executor);
    const key = diagnosticKey(options.projectId, terminal);
    const prior = key && old?.key === key ? old : undefined;
    if (!key || (old && !prior)) store.clearDiagnosticHistory?.(terminal.handle);
    const designated = typeof terminal.agentIdentity === 'string' && terminal.agentIdentity.trim().length > 0;
    const shell = SHELL_TITLE_RE.test(terminal.title);
    const previouslyDesignated = prior?.designatedAgent === true && Boolean(prior.agentIdentity);
    const formerAgentShell = shell && previouslyDesignated;
    if (!boundPrimary && !designated && !looksLikeAgentPane(terminal.title) && !previouslyDesignated
      && terminal.status?.toLowerCase() !== 'exited') continue;
    const fields = {
      handle: terminal.handle,
      ...(terminal.incarnationId ? { incarnationId: terminal.incarnationId } : {}),
      title: terminal.title,
    };
    if (terminal.status?.toLowerCase() === 'exited') {
      store.clearDiagnosticHistory?.(terminal.handle);
      diagnostics.push({ ...fields, state: 'STOPPED', reason: 'terminal_exited', evidence: 'terminal.status=exited (terminal only)' });
      continue;
    }
    let screen: string;
    try {
      screen = readFleetScreen(terminal.handle, executor);
    } catch {
      store.clearDiagnosticHistory?.(terminal.handle);
      diagnostics.push({ ...fields, reason: 'unverified:screen_unreadable', evidence: 'terminal read --screen unavailable' });
      continue;
    }
    // Diagnostics use the operational screen classifier without mutating its
    // polling marks; liveness remains independently "agent_unverified".
    const classified = classifyFleetPane(screen, terminal.handle, {
      hasPollingMark: (handle) => store.hasPollingMark(handle),
      setPollingMark: () => {},
      clearPollingMark: () => {},
    }, options.busyRe ?? DEFAULT_BUSY_RE);
    const operational = options.observations?.find((pane) =>
      pane.handle === terminal.handle && pane.incarnationId === terminal.incarnationId
      && normalizedPath(pane.worktreePath) === normalizedPath(terminal.worktreePath));
    const state: FleetPaneState = formerAgentShell ? 'STOPPED'
      : operational?.state ?? (visibleOpenCodePermission(screen) ? 'PERMISSION' : classified);
    // Ignore TUI chrome, clocks and status bars; cap retained content and hash it.
    const tail = nonChromeLines(screen).slice(-20).join('\n').slice(-4096);
    const tailHash = createHash('sha256').update(tail).digest('hex');
    const progress = terminal.lastOutputAt;
    const unchanged = Boolean(prior && prior.agentIdentity === (designated ? terminal.agentIdentity : undefined)
      && prior.tailHash === tailHash && prior.lastOutputAt === progress
      && prior.firstUnchangedObservedAt <= now);
    const firstUnchangedObservedAt = unchanged ? prior!.firstUnchangedObservedAt : now;
    if (key && Number.isFinite(now)) {
      try {
        store.writeDiagnosticHistory?.(terminal.handle, {
          key, designatedAgent: designated || previouslyDesignated,
          ...(designated ? { agentIdentity: terminal.agentIdentity }
            : previouslyDesignated && prior?.agentIdentity ? { agentIdentity: prior.agentIdentity } : {}),
          tailHash, firstUnchangedObservedAt, ...(progress !== undefined ? { lastOutputAt: progress } : {}),
        });
      } catch {
        // Advisory persistence failure cannot erase an already detected bare shell.
      }
    }
    const suspectedHung = key && unchanged && now - firstUnchangedObservedAt >= HUNG_AFTER_MS
      && state === 'busy' && !formerAgentShell;
    diagnostics.push({
      ...fields, state,
      reason: formerAgentShell ? 'suspected_bare_shell' : suspectedHung ? 'suspected_hung' : 'agent_unverified',
      evidence: formerAgentShell ? 'prior agentIdentity + exact handle/incarnation/worktree/branch; shell title'
        : suspectedHung ? 'unchanged normalized tail + available output progress for >=900s; possible intentional wait'
          : designated ? 'terminal.agentIdentity + screen; child process unverified'
            : previouslyDesignated ? 'prior exact agentIdentity; current title/agent identity unverified'
              : 'agent-looking title + screen; child process unverified',
    });
  }
  return diagnostics;
}

export function formatFleetDiagnostics(rows: readonly FleetDiagnostic[]): string {
  return rows.map((row) =>
    `DIAG handle=${row.handle ?? 'none'} incarnation=${row.incarnationId ?? 'unknown'} state=${row.state ?? 'unverified'} reason=${row.reason} evidence=${row.evidence}`,
  ).join('\n');
}

/** Diagnostic-only rows deliberately have no operational state. */
export function fleetSweepJsonRows(
  observations: readonly FleetPaneObservation[], diagnostics: readonly FleetDiagnostic[],
  terminals: readonly FleetTerminal[],
): unknown[] {
  const reported = observations.map((pane) => {
    const diagnostic = diagnostics.find((row) => row.handle === pane.handle);
    return diagnostic ? { ...pane, diagnostic: { reason: diagnostic.reason, evidence: diagnostic.evidence } } : pane;
  });
  const observed = new Set(observations.map((pane) => pane.handle));
  return [...reported, ...diagnostics.filter((row) => !observed.has(row.handle ?? '')).map((row) => {
    const terminal = terminals.find((pane) => pane.handle === row.handle);
    return { handle: row.handle, title: row.title ?? terminal?.title,
      worktreePath: row.worktreePath ?? terminal?.worktreePath,
      diagnostic: { reason: row.reason, evidence: row.evidence } };
  })];
}

export function formatFleetSweep(observations: readonly FleetPaneObservation[]): string {
  return observations
    .flatMap((pane) => [
      `=== ${pane.state}  ${pane.handle}  ${pane.title}`,
      ...(pane.permission ? [pane.permission.excerpt] : pane.lines),
    ])
    .join('\n');
}

interface SweepCliOptions {
  projectId: string;
  primary: string;
  workspaceRe: RegExp;
  coordinatorTitleRe: RegExp;
  busyRe?: RegExp;
  lines: number;
  json: boolean;
  coordinatorHandle?: string;
  architectHandle?: string;
}

export function parseSweepCli(
  argv: readonly string[],
  _cwd = process.cwd(),
  env: NodeJS.ProcessEnv = process.env,
): SweepCliOptions {
  let projectId: string | undefined;
  let busyRaw: string | undefined;
  let lines = 4;
  let json = false;
  for (let index = 0; index < argv.length; index += 1) {
    const token = argv[index];
    if (token === '--project') {
      const value = argv[++index];
      if (!value) throw new Error('--project requires an id');
      projectId = value;
    } else if (token === '--busy-re') {
      const value = argv[++index];
      if (!value) throw new Error('--busy-re requires a pattern');
      busyRaw = value;
    } else if (token === '--lines') {
      const value = Number(argv[++index]);
      if (!Number.isInteger(value) || value < 0) throw new Error('--lines must be a non-negative integer');
      lines = value;
    } else if (token === '--json') {
      json = true;
    } else if (token === '--help' || token === '-h') {
      throw new Error('Usage: fleet-sweep [--project <id>] [--busy-re <regex>] [--lines <n>] [--json]');
    } else {
      throw new Error(`unknown argument: ${token}`);
    }
  }
  const target = resolveTargetContext({ projectId, env });
  return {
    projectId: target.projectId,
    primary: target.primaryRoot,
    workspaceRe: compileRegex(target.orcaWorkspacePattern, defaultWorkspaceRegex(target.primaryRoot)),
    coordinatorTitleRe: compileRegex(target.orchestratorTitlePattern, DEFAULT_ORCHESTRATOR_TITLE_RE),
    ...(env.ORCH_HANDLE?.trim() ? { coordinatorHandle: env.ORCH_HANDLE.trim() } : {}),
    ...(env.ARCHITECT_HANDLE?.trim() ? { architectHandle: env.ARCHITECT_HANDLE.trim() } : {}),
    ...(busyRaw ? { busyRe: compileRegex(busyRaw, DEFAULT_BUSY_RE) } : {}),
    lines,
    json,
  };
}

function isDirectExecution(): boolean {
  return Boolean(process.argv[1]) && resolve(process.argv[1]!) === fileURLToPath(import.meta.url);
}

if (isDirectExecution()) {
  try {
    const options = parseSweepCli(process.argv.slice(2));
    const store = new FileFleetStateStore(options.projectId);
    // Preserve the operational sweep's fail-closed exit, but still expose independently
    // readable diagnostic peers when a single legacy terminal read fails.
    const reportIncomplete = (rows: readonly FleetDiagnostic[]) => {
      const report = options.json
        ? JSON.stringify({ diagnostics: rows, incomplete: true }, null, 2)
        : formatFleetDiagnostics(rows);
      if (report) process.stdout.write(report + '\n');
    };
    let terminals: FleetTerminal[];
    try {
      terminals = listFleetTerminals();
    } catch (error) {
      reportIncomplete([{ reason: 'fleet_census_unreadable', evidence: 'terminal list --json: incomplete_or_malformed' }]);
      throw error;
    }
    let observations: FleetPaneObservation[];
    try {
      observations = runFleetSweep({ ...options, store, terminals });
    } catch (error) {
      // Failure of one legacy read does not hide independently readable peers.
      try { reportIncomplete(collectFleetDiagnostics({ ...options, store, terminals })); }
      catch { process.stderr.write('fleet-sweep: diagnostic projection unverified\n'); }
      throw error;
    }
    let diagnostics: FleetDiagnostic[] = [];
    try {
      diagnostics = collectFleetDiagnostics({ ...options, store, terminals, observations });
    } catch {
      // Advisory store failure must not suppress the pre-existing operational sweep.
      process.stderr.write('fleet-sweep: diagnostic projection unverified\n');
    }
    process.stdout.write(options.json
      ? `${JSON.stringify(fleetSweepJsonRows(observations, diagnostics, terminals), null, 2)}\n`
      : [formatFleetSweep(observations), formatFleetDiagnostics(diagnostics)].filter(Boolean).join('\n') + '\n');
  } catch (error) {
    process.stderr.write(`fleet-sweep: ${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  }
}
