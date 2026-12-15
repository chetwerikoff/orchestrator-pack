import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, readdirSync, renameSync, writeFileSync, type Dirent } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import {
  runtimeFailure,
  runtimeUnsupported,
  sameRuntimeWorker,
  type RuntimeCallOptions,
  type RuntimeOperationFailure,
  type RuntimeResult,
  type RuntimeWorker,
  type RuntimeWorkerIdentity,
} from '../runtime/contracts.ts';
import {
  attachRuntimeNativeError,
  neutralFailureReason,
  openCodeControlFromCommand,
  OrcaRuntimeAdapter,
  type OpenCodeControlBinding,
  type OrcaRuntimeAdapterOptions,
} from './adapter.ts';
import {
  runOrcaJson,
  type OrcaJsonResponse,
  type OrcaTerminalSummary,
  type OrcaWorktreeRemoveResult,
  type OrcaWorktreeShow,
} from './native.ts';
import {
  maybeNotifyRunOnTerminalDispatch,
  snapshotFromWorkerShow,
  TERMINAL_DISPATCH_STATES,
  TERMINAL_WORKER_STATES,
} from './dispatch-terminal-mail.ts';
import {
  resolveDispatchTerminalMailLedgerPath,
  resolveWakeSupervisorStateRoot,
} from '../pr2-foundation/wake-supervisor-state-root.ts';
import type { WorkerAssignment } from '../lib/worker-assignment-store.ts';

function usesNativePtyFallback(generation: string): boolean {
  return generation.includes('@@');
}

type UnprovenOwnedPresence = Readonly<{
  identity: RuntimeWorkerIdentity;
  reason: string;
}>;

type OrcaWorkerShowResult = Readonly<{
  dispatch?: Readonly<{
    id?: string | null;
    status?: string | null;
    lastHeartbeatAt?: string | null;
  }>;
  worker?: Readonly<{
    dispatchId?: string | null;
    agentTerminalHandle?: string | null;
    worktreeId?: string | null;
    state?: string | null;
    stage?: string | null;
  }>;
  terminal?: Readonly<{
    handle?: string | null;
    incarnationId?: string | null;
    worktreeId?: string | null;
  }> | null;
  observation: Readonly<{ exactWorker: boolean; status: string }>;
  terminalResource?: Readonly<{
    terminalHandle?: string | null;
    worktreeId?: string | null;
    originDispatchId?: string | null;
    ownerDispatchId?: string | null;
    releaseState?: string | null;
  }> | null;
}>;

type OrcaTerminalListResult = Readonly<{
  terminals?: OrcaTerminalSummary[];
  totalCount?: number;
  truncated?: boolean;
}>;

type OrcaAssignmentActivity = 'active' | 'inactive' | 'live_unready' | 'unresolved';
type OrcaAssignmentLifecycleObservation =
  | { readonly kind: 'active'; readonly worker: RuntimeWorker }
  | { readonly kind: 'live_unready'; readonly identity: RuntimeWorkerIdentity }
  | {
      readonly kind: 'terminal';
      readonly released: boolean;
      readonly snapshot?: NonNullable<ReturnType<typeof snapshotFromWorkerShow>>;
      readonly workerId?: string;
    }
  | { readonly kind: 'gone'; readonly evidence: 'producer_exact_absence' };

const DISPATCH_HEARTBEAT_STALE_AFTER_MS = 10 * 60 * 1_000;
const SQLITE_UTC_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2}) (\d{2}):(\d{2}):(\d{2})$/u;
const RFC3339_UTC_TIMESTAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.(\d{1,3}))?Z$/u;
const LAUNCH_ASSISTANT_TASK_TITLE = /^opk-(?:manager|t[123])-.+$/u;
type LaunchTaskTerminalOwnership = Readonly<{
  title: string;
  workspacePath: string;
  identity: RuntimeWorkerIdentity;
  openCodeControl?: OpenCodeControlBinding;
}>;
type OwnershipRead =
  | { readonly ok: true; readonly value: LaunchTaskTerminalOwnership | null }
  | { readonly ok: false };

function isLaunchAssistantTaskTitle(title: string): boolean {
  return LAUNCH_ASSISTANT_TASK_TITLE.test(title);
}

function launchTaskTerminalOwnershipDirectory(stateRoot: string): string {
  return join(stateRoot, 'launch-task-terminals');
}

function launchTaskTerminalOwnershipPath(title: string, stateRoot: string): string {
  const key = createHash('sha256').update(title).digest('hex');
  return join(launchTaskTerminalOwnershipDirectory(stateRoot), `${key}.json`);
}

function parseOpenCodeControlBinding(value: unknown): OpenCodeControlBinding | null | undefined {
  if (value === undefined) return undefined;
  if (!isRecord(value)) return null;
  const url = typeof value.url === 'string' ? value.url.trim() : '';
  if (!/^http:\/\/127\.0\.0\.1:[1-9]\d*$/u.test(url)) return null;
  if (value.agent !== undefined && (typeof value.agent !== 'string' || !value.agent.trim())) return null;
  const agent = typeof value.agent === 'string' ? value.agent.trim() : undefined;
  return { url, ...(agent ? { agent } : {}) };
}

function readLaunchTaskTerminalOwnership(path: string): OwnershipRead {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, value: null };
    return { ok: false };
  }
  try {
    const parsed: unknown = JSON.parse(text);
    if (!isRecord(parsed) || !isRecord(parsed.identity)) return { ok: false };
    const identity = parsed.identity;
    if (typeof parsed.title !== 'string' || typeof parsed.workspacePath !== 'string'
      || typeof identity.id !== 'string' || typeof identity.generation !== 'string'
      || typeof identity.runtime !== 'string') return { ok: false };
    const openCodeControl = parseOpenCodeControlBinding(parsed.openCodeControl);
    if (openCodeControl === null) return { ok: false };
    return {
      ok: true,
      value: {
        title: parsed.title,
        workspacePath: parsed.workspacePath,
        identity: { id: identity.id, generation: identity.generation, runtime: identity.runtime },
        ...(openCodeControl ? { openCodeControl } : {}),
      },
    };
  } catch {
    return { ok: false };
  }
}

function readLaunchTaskTerminalOwnershipForIdentity(
  stateRoot: string,
  worker: RuntimeWorkerIdentity,
): OwnershipRead {
  let entries: Dirent<string>[];
  try {
    entries = readdirSync(launchTaskTerminalOwnershipDirectory(stateRoot), { withFileTypes: true });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, value: null };
    return { ok: false };
  }

  let match: LaunchTaskTerminalOwnership | null = null;
  for (const entry of entries) {
    if (!entry.isFile() || !entry.name.endsWith('.json')) continue;
    const persisted = readLaunchTaskTerminalOwnership(
      join(launchTaskTerminalOwnershipDirectory(stateRoot), entry.name),
    );
    if (!persisted.ok) return { ok: false };
    const ownership = persisted.value;
    if (!ownership) continue;
    if (!isLaunchAssistantTaskTitle(ownership.title)) return { ok: false };
    if (
      ownership.identity.runtime !== worker.runtime
      || ownership.identity.id !== worker.id
    ) continue;
    if (match) return { ok: false };
    match = ownership;
  }
  return { ok: true, value: match };
}

function persistLaunchTaskTerminalOwnership(path: string, ownership: LaunchTaskTerminalOwnership): boolean {
  const temporaryPath = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    writeFileSync(temporaryPath, `${JSON.stringify(ownership)}\n`, { mode: 0o600, flag: 'wx' });
    renameSync(temporaryPath, path);
    return true;
  } catch {
    return false;
  }
}

function failureDetail(failure: RuntimeOperationFailure): string {
  return `${failure.operation}:${failure.status}:${failure.reason}`;
}

function attachNativeRuntimeError(
  failure: RuntimeOperationFailure,
  response: OrcaJsonResponse,
): RuntimeOperationFailure {
  return attachRuntimeNativeError(failure, {
    code: String(response.error?.code ?? ''),
    message: String(response.error?.message ?? ''),
  });
}

function isRetryableTabNotFound(response: OrcaJsonResponse): boolean {
  return response.error?.code?.trim() === 'runtime_error'
    && response.error?.message?.trim() === 'tab_not_found';
}

function isProducerBackedDispatchAbsent(
  response: OrcaJsonResponse,
  dispatchId: string,
): boolean {
  return response.outcomeCategory === 'supported_operation_failure'
    && response.error?.code?.trim() === 'dispatch_not_found'
    && response.error?.message?.trim() === `Worker Dispatch ${dispatchId} was not found.`;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasNullableStringField(record: Record<string, unknown>, field: string): boolean {
  return !(field in record) || record[field] === null || typeof record[field] === 'string';
}

/** Normalize producer spellings once; an explicit null cannot mask a conflicting alias. */
function normalizeNullableStrings(
  value: unknown,
  fields: readonly (readonly [string, string?])[],
): Record<string, unknown> | null {
  if (!isRecord(value)) return null;
  const normalized = { ...value };
  for (const [field, alias] of fields) {
    if (!hasNullableStringField(value, field)
      || (alias && !hasNullableStringField(value, alias))) return null;
    if (alias && alias in value) {
      if (field in value && value[field] !== value[alias]) return null;
      normalized[field] = value[alias];
      delete normalized[alias];
    }
  }
  return normalized;
}

function conflictingIdentity(...values: unknown[]): boolean {
  return new Set(values.filter((value): value is string =>
    typeof value === 'string' && Boolean(value.trim())).map(value => value.trim())).size > 1;
}

function parseOrcaWorkerShowResult(input: unknown, dispatchId: string): OrcaWorkerShowResult | null {
  if (!isRecord(input)) return null;
  const observation = input.observation;
  if (!isRecord(observation) || typeof observation.status !== 'string') return null;
  const exactWorker = 'exactWorker' in observation ? observation.exactWorker : observation.exact_worker;
  if (typeof exactWorker !== 'boolean'
    || ('exact_worker' in observation && observation.exact_worker !== exactWorker)) return null;

  const dispatch = input.dispatch === undefined ? undefined : normalizeNullableStrings(input.dispatch, [
    ['id'], ['status'], ['lastHeartbeatAt', 'last_heartbeat_at'], ['runId', 'run_id'],
  ]);
  const worker = input.worker === undefined ? undefined : normalizeNullableStrings(input.worker, [
    ['dispatchId', 'dispatch_id'], ['agentTerminalHandle', 'agent_terminal_handle'],
    ['worktreeId', 'worktree_id'], ['state'], ['stage'], ['lastError', 'last_error'],
  ]);
  const terminal = input.terminal == null ? input.terminal : normalizeNullableStrings(input.terminal, [
    ['handle'], ['incarnationId', 'incarnation_id'], ['worktreeId', 'worktree_id'],
  ]);
  const resource = input.terminalResource == null ? input.terminalResource
    : normalizeNullableStrings(input.terminalResource, [
      ['terminalHandle', 'terminal_handle'], ['worktreeId', 'worktree_id'],
      ['originDispatchId', 'origin_dispatch_id'], ['ownerDispatchId', 'owner_dispatch_id'],
      ['releaseState', 'release_state'],
    ]);
  if (dispatch === null || worker === null
    || (input.terminal != null && terminal === null)
    || (input.terminalResource != null && resource === null)) return null;

  const parsed = {
    ...input, dispatch, worker, terminal, terminalResource: resource,
    observation: { ...observation, exactWorker },
  } as OrcaWorkerShowResult;
  // A transferred resource can legitimately have a different historical origin.
  // Its current owner must match; retained/unknown old-owner witnesses must
  // additionally corroborate the original Dispatch, as before.
  if (conflictingIdentity(dispatchId, parsed.dispatch?.id, parsed.worker?.dispatchId,
    parsed.terminalResource?.ownerDispatchId)
    || conflictingIdentity(parsed.worker?.agentTerminalHandle, parsed.terminal?.handle,
      parsed.terminalResource?.terminalHandle)
    || conflictingIdentity(parsed.worker?.worktreeId, parsed.terminal?.worktreeId,
      parsed.terminalResource?.worktreeId)
    || (conflictingIdentity(dispatchId, parsed.terminalResource?.originDispatchId)
      && (parsed.terminalResource?.ownerDispatchId?.trim() !== dispatchId
        || ['retained', 'unknown'].includes(parsed.terminalResource?.releaseState ?? '')))) return null;
  return parsed;
}

function normalizedWorkerLifecycle(result: OrcaWorkerShowResult) {
  return {
    observationStatus: result.observation.status.trim().toLowerCase(),
    workerState: result.worker?.state?.trim().toLowerCase() ?? '',
    workerStage: result.worker?.stage?.trim().toLowerCase() ?? '',
    dispatchStatus: result.dispatch?.status?.trim().toLowerCase() ?? '',
    heartbeatMs: parseOrcaHeartbeatTimestamp(result.dispatch?.lastHeartbeatAt?.trim() ?? ''),
  };
}

function utcTimestampFromMatch(match: RegExpMatchArray): number | null {
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);
  const millisecond = Number((match[7] ?? '').padEnd(3, '0') || '0');
  if (year < 1970) return null;
  const value = Date.UTC(year, month - 1, day, hour, minute, second, millisecond);
  if (!Number.isFinite(value)) return null;
  const parsed = new Date(value);
  if (
    parsed.getUTCFullYear() !== year
    || parsed.getUTCMonth() !== month - 1
    || parsed.getUTCDate() !== day
    || parsed.getUTCHours() !== hour
    || parsed.getUTCMinutes() !== minute
    || parsed.getUTCSeconds() !== second
    || parsed.getUTCMilliseconds() !== millisecond
  ) return null;
  return value;
}

function parseOrcaHeartbeatTimestamp(value: string): number | null {
  const sqlite = value.match(SQLITE_UTC_TIMESTAMP);
  if (sqlite) return utcTimestampFromMatch(sqlite);
  const rfc3339 = value.match(RFC3339_UTC_TIMESTAMP);
  if (rfc3339) return utcTimestampFromMatch(rfc3339);
  return null;
}

function isTerminallyFailedMissingRetained(parsed: OrcaWorkerShowResult): boolean {
  return parsed.observation?.exactWorker === false
    && (parsed.observation?.status?.trim().toLowerCase() ?? '') === 'missing'
    && (parsed.dispatch?.status?.trim().toLowerCase() ?? '') === 'failed'
    && parsed.terminalResource?.releaseState === 'retained';
}

/** An old retained handle is usable only as a denial witness, with correlated old-Dispatch identity. */
function corroboratedRetainedHandle(parsed: OrcaWorkerShowResult, dispatchId: string): string {
  const resource = parsed.terminalResource;
  const historical = String(resource?.terminalHandle ?? '').trim();
  const workerHandle = String(parsed.worker?.agentTerminalHandle ?? '').trim();
  const terminalHandle = String(parsed.terminal?.handle ?? '').trim();
  if (!historical || !workerHandle || historical !== workerHandle
    || (terminalHandle && terminalHandle !== historical)
    || String(resource?.originDispatchId ?? '').trim() !== dispatchId
    || String(resource?.ownerDispatchId ?? '').trim() !== dispatchId) return '';
  return historical;
}

function isTerminallyFailedExactLiveRetained(parsed: OrcaWorkerShowResult): boolean {
  return parsed.observation?.exactWorker === true
    && (parsed.observation?.status?.trim().toLowerCase() ?? '') === 'live'
    && (parsed.dispatch?.status?.trim().toLowerCase() ?? '') === 'failed'
    && parsed.terminalResource?.releaseState === 'retained';
}

function classifyWorkerLifecycle(result: OrcaWorkerShowResult, nowMs = Date.now()): OrcaAssignmentActivity {
  const lifecycle = normalizedWorkerLifecycle(result);
  if (lifecycle.observationStatus === 'exited') return 'inactive';
  if (lifecycle.observationStatus !== 'live' && lifecycle.observationStatus !== 'running') {
    return 'unresolved';
  }

  if (TERMINAL_WORKER_STATES.has(lifecycle.workerState)) return 'inactive';
  if (TERMINAL_DISPATCH_STATES.has(lifecycle.dispatchStatus)) return 'inactive';

  // A binding, idle pane or input_accepted receipt cannot establish activity.
  // A future, malformed or missing heartbeat is not a prior activity witness.
  const heartbeat = lifecycle.heartbeatMs;
  if (lifecycle.dispatchStatus !== 'dispatched' || heartbeat === null || heartbeat > nowMs) {
    return 'unresolved';
  }
  if (lifecycle.workerState === 'ready' && lifecycle.workerStage === 'input_accepted'
    && nowMs - heartbeat <= DISPATCH_HEARTBEAT_STALE_AFTER_MS) return 'active';
  return 'live_unready';
}

export class OrcaTaskRuntimeAdapter extends OrcaRuntimeAdapter {
  readonly #options: OrcaRuntimeAdapterOptions;
  readonly #ownedForStop = new Map<string, RuntimeWorkerIdentity>();
  readonly #stopWorkspace = new Map<string, 'active' | string>();
  readonly #assignmentOwned = new Map<string, RuntimeWorkerIdentity>();
  readonly #unprovenOwnedPresence = new Map<string, UnprovenOwnedPresence>();
  readonly #runJson: typeof runOrcaJson;
  // Within one synchronous dispatch, composer-control recovery may reuse the
  // exact worker just verified by dispatchInput; never carry it to another effect.
  #dispatchRead: { identity: RuntimeWorkerIdentity; worker?: RuntimeWorker; composerRead: boolean } | null = null;

  constructor(options: OrcaRuntimeAdapterOptions = {}) {
    super(options);
    this.#options = options;
    this.#runJson = options.runJson ?? runOrcaJson;
  }

  protected override recoverOpenCodeControl(
    worker: RuntimeWorkerIdentity,
    current: RuntimeWorker,
  ): OpenCodeControlBinding | undefined {
    if (!sameRuntimeWorker(worker, current.identity)) return undefined;
    const persisted = readLaunchTaskTerminalOwnershipForIdentity(
      resolveWakeSupervisorStateRoot({ env: this.#options.env }),
      worker,
    );
    if (!persisted.ok || !persisted.value?.openCodeControl) return undefined;
    const ownership = persisted.value;
    if (
      ownership.workspacePath !== current.workspacePath
      || ownership.identity.runtime !== worker.runtime
      || ownership.identity.id !== worker.id
    ) return undefined;
    return ownership.openCodeControl;
  }

  #run<T>(args: readonly string[], options: RuntimeCallOptions): OrcaJsonResponse<T> {
    return this.#runJson<T>(args, {
      cwd: options.cwd ?? this.#options.cwd,
      timeoutMs: options.timeoutMs ?? this.#options.timeoutMs,
      executable: this.#options.executable,
      runner: this.#options.runner,
      env: this.#options.env,
      killSignal: this.#options.killSignal,
    });
  }

  #recordUnprovenOwnedPresence(
    worker: RuntimeWorkerIdentity,
    reason: string,
  ): RuntimeOperationFailure {
    this.#ownedForStop.delete(worker.id);
    this.#stopWorkspace.delete(worker.id);
    this.#unprovenOwnedPresence.set(worker.id, { identity: worker, reason });
    return runtimeFailure('stop_worker', reason);
  }

  #findOwnedPresence(
    worker: RuntimeWorkerIdentity,
    options: RuntimeCallOptions,
    strict = false,
  ): RuntimeResult<RuntimeWorker | null> {
    const current = super.findWorker(worker, options);
    if (!strict && current.status !== 'ok') return current;
    if (!strict && current.status === 'ok') return current;
    if (
      current.status === 'ok'
      && current.value
      && !sameRuntimeWorker(current.value.identity, worker)
    ) {
      return current;
    }
    const workspace = this.#stopWorkspace.get(worker.id) ?? 'active';
    const response = this.#run<OrcaTerminalListResult>(
      ['terminal', 'list', '--worktree', workspace],
      options,
    );
    if (!response.ok) {
      return runtimeFailure('find_worker', neutralFailureReason(response));
    }

    const terminals = response.result?.terminals;
    const totalCount = response.result?.totalCount;
    if (
      !Array.isArray(terminals)
      || response.result?.truncated !== false
      || !Number.isInteger(totalCount)
      || totalCount !== terminals.length
    ) {
      return runtimeFailure('find_worker', 'runtime_worker_list_incomplete');
    }

    const matches: RuntimeWorker[] = [];
    for (const terminal of terminals) {
      const id = terminal.handle?.trim();
      const generation = terminal.incarnationId?.trim();
      const workspacePath = terminal.worktreePath?.trim();
      if (!id || !generation || !workspacePath) {
        return runtimeUnsupported('find_worker', 'runtime_worker_identity_missing');
      }
      if (id !== worker.id) continue;
      matches.push({
        identity: { runtime: 'orca', id, generation },
        workspacePath,
        title: typeof terminal.title === 'string' ? terminal.title : null,
        provenance: 'external',
      });
    }
    if (matches.length > 1) {
      return runtimeFailure('find_worker', 'worker_identity_ambiguous');
    }
    const match = matches[0];
    if (match && !sameRuntimeWorker(match.identity, worker)) {
      return runtimeFailure('find_worker', 'worker_generation_mismatch');
    }
    if (match) return { status: 'ok', value: this.#assignmentProvenance(match) };
    return { status: 'ok', value: null };
  }

  #assignmentProvenance(worker: RuntimeWorker): RuntimeWorker {
    const assignmentOwned = this.#assignmentOwned.get(worker.identity.id);
    if (assignmentOwned && sameRuntimeWorker(assignmentOwned, worker.identity)) {
      return { ...worker, provenance: 'internal' };
    }
    if (!worker.title || !isLaunchAssistantTaskTitle(worker.title)) return worker;
    const ownershipPath = launchTaskTerminalOwnershipPath(
      worker.title,
      resolveWakeSupervisorStateRoot({ env: this.#options.env }),
    );
    const persisted = readLaunchTaskTerminalOwnership(ownershipPath);
    if (!persisted.ok || !persisted.value) return worker;
    const ownership = persisted.value;
    if (ownership.title !== worker.title || ownership.workspacePath !== worker.workspacePath
      || !sameRuntimeWorker(ownership.identity, worker.identity)) return worker;
    this.#assignmentOwned.set(worker.identity.id, worker.identity);
    return { ...worker, provenance: 'internal' };
  }

  override listWorkers(
    input: { readonly workspace?: 'active' | string },
    options: RuntimeCallOptions = {},
  ): RuntimeResult<readonly RuntimeWorker[]> {
    const current = super.listWorkers(input, options);
    if (current.status !== 'ok') return current;
    return {
      status: 'ok',
      value: current.value.map((worker) => this.#assignmentProvenance(worker)),
    };
  }

  override dispatchInput(
    input: Parameters<OrcaRuntimeAdapter['dispatchInput']>[0],
    options: RuntimeCallOptions = {},
  ): ReturnType<OrcaRuntimeAdapter['dispatchInput']> {
    const previous = this.#dispatchRead;
    this.#dispatchRead = { identity: input.worker, composerRead: false };
    try {
      return super.dispatchInput(input, options);
    } finally {
      this.#dispatchRead = previous;
    }
  }

  override composerControl(
    worker: RuntimeWorkerIdentity,
  ): ReturnType<OrcaRuntimeAdapter['composerControl']> {
    const read = this.#dispatchRead;
    if (!read || !sameRuntimeWorker(read.identity, worker)) return super.composerControl(worker);
    read.composerRead = true;
    try {
      return super.composerControl(worker);
    } finally {
      read.composerRead = false;
    }
  }

  override findWorker(
    worker: RuntimeWorkerIdentity,
    options: RuntimeCallOptions = {},
  ): RuntimeResult<RuntimeWorker | null> {
    const unproven = this.#unprovenOwnedPresence.get(worker.id);
    if (unproven && sameRuntimeWorker(unproven.identity, worker)) {
      return runtimeFailure('find_worker', unproven.reason);
    }
    const read = this.#dispatchRead;
    if (read?.composerRead && read.worker && sameRuntimeWorker(read.identity, worker)) {
      return { status: 'ok', value: read.worker };
    }
    const current = super.findWorker(worker, options);
    if (current.status !== 'ok' || current.value === null) return current;
    const value = this.#assignmentProvenance(current.value);
    if (read && !read.composerRead && !read.worker && sameRuntimeWorker(read.identity, worker)
      && sameRuntimeWorker(value.identity, worker)) read.worker = value;
    return { status: 'ok', value };
  }

  /** Both lifecycle observation and action admission recheck the same native identity. */
  #readExactAssignmentWorker(
    parsed: OrcaWorkerShowResult,
    options: RuntimeCallOptions,
  ): RuntimeResult<RuntimeWorker> {
    const unresolved = () => runtimeFailure('resolve_assignment_worker', 'assignment_target_unresolved');
    const handle = parsed.terminal?.handle?.trim() ?? parsed.worker?.agentTerminalHandle?.trim() ?? '';
    if (!handle) return unresolved();
    const shown = this.#run<{ terminal?: OrcaTerminalSummary }>(
      ['terminal', 'show', '--terminal', handle], options,
    );
    if (!shown.ok) return runtimeFailure('resolve_assignment_worker', neutralFailureReason(shown));
    const terminal = shown.result?.terminal;
    if (!isRecord(terminal) || typeof terminal.handle !== 'string'
      || typeof terminal.worktreePath !== 'string'
      || !hasNullableStringField(terminal, 'incarnationId')
      || !hasNullableStringField(terminal, 'ptyId') || !hasNullableStringField(terminal, 'worktreeId')) return unresolved();
    const generation = terminal.incarnationId?.trim() || terminal.ptyId?.trim();
    const workspacePath = terminal.worktreePath.trim();
    if (terminal.handle.trim() !== handle || terminal.status !== 'running' || !workspacePath || !generation
      || conflictingIdentity(parsed.terminal?.incarnationId, generation)
      || conflictingIdentity(parsed.worker?.worktreeId, parsed.terminal?.worktreeId,
        parsed.terminalResource?.worktreeId, terminal.worktreeId)) return unresolved();
    return { status: 'ok', value: {
      identity: { runtime: 'orca', id: handle, generation },
      workspacePath,
      title: typeof terminal.title === 'string' ? terminal.title : null,
      provenance: 'external',
    } };
  }

  /**
   * Action-free lifecycle observation for the scheduler-owned assignment sweep.
   * No terminal-mail ledger write or send occurs before this method returns.
   */
  observeAssignmentLifecycle(
    input: { readonly provider: string; readonly bindingKey: string },
    options: RuntimeCallOptions = {},
  ): RuntimeResult<OrcaAssignmentLifecycleObservation> {
    if (input.provider.trim().toLowerCase() !== 'orca') {
      return runtimeUnsupported('resolve_assignment_worker', 'assignment_provider_unsupported');
    }
    const dispatchId = input.bindingKey.trim();
    if (!dispatchId) return runtimeFailure('resolve_assignment_worker', 'assignment_binding_missing');
    const shown = this.#run<unknown>(
      ['orchestration', 'worker-show', '--dispatch', dispatchId],
      options,
    );
    if (!shown.ok) {
      if (isProducerBackedDispatchAbsent(shown, dispatchId)) {
        return { status: 'ok', value: { kind: 'gone', evidence: 'producer_exact_absence' } };
      }
      return runtimeFailure('resolve_assignment_worker', neutralFailureReason(shown));
    }
    const parsed = parseOrcaWorkerShowResult(shown.result, dispatchId);
    if (!parsed) {
      return runtimeFailure('resolve_assignment_worker', 'assignment_target_unresolved');
    }
    if (parsed.observation?.exactWorker === false
      && parsed.observation.status === 'missing'
      && TERMINAL_DISPATCH_STATES.has(String(parsed.dispatch?.status ?? '').trim().toLowerCase())) {
      return { status: 'ok', value: { kind: 'gone', evidence: 'producer_exact_absence' } };
    }
    if (parsed.observation?.exactWorker !== true) {
      return runtimeFailure('resolve_assignment_worker', 'assignment_target_unresolved');
    }
    const activity = classifyWorkerLifecycle(parsed);
    if (activity === 'unresolved' || (activity === 'live_unready' && !parsed.terminal?.handle?.trim())) {
      return runtimeFailure('resolve_assignment_worker', 'assignment_target_unresolved');
    }
    if (activity === 'inactive') {
      const released = parsed.observation?.status?.trim().toLowerCase() === 'exited'
        && parsed.terminalResource?.releaseState === 'released';
      const snapshot = snapshotFromWorkerShow(dispatchId, parsed);
      const resourceOwner = String(parsed.terminalResource?.ownerDispatchId ?? '').trim();
      const workerId = released && resourceOwner === dispatchId
        ? String(parsed.terminalResource?.terminalHandle ?? '').trim()
        : isTerminallyFailedExactLiveRetained(parsed)
          ? corroboratedRetainedHandle(parsed, dispatchId)
          : '';
      return {
        status: 'ok',
        value: {
          kind: 'terminal',
          released,
          ...(snapshot ? { snapshot } : {}),
          ...(workerId ? { workerId } : {}),
        },
      };
    }
    const current = this.#readExactAssignmentWorker(parsed, options);
    if (activity === 'live_unready') {
      return current.status === 'ok'
        ? { status: 'ok', value: { kind: 'live_unready', identity: current.value.identity } }
        : runtimeFailure('resolve_assignment_worker', 'assignment_target_unresolved');
    }
    if (current.status !== 'ok') return current;
    this.#assignmentOwned.set(current.value.identity.id, current.value.identity);
    return {
      status: 'ok',
      value: {
        kind: 'active',
        worker: this.#assignmentProvenance(current.value),
      },
    };
  }

  resolveAssignmentWorker(
    input: { readonly provider: string; readonly bindingKey: string },
    options: RuntimeCallOptions = {},
  ): ReturnType<NonNullable<import('../runtime/contracts.ts').RuntimeAdapter['resolveAssignmentWorker']>> {
    if (input.provider.trim().toLowerCase() !== 'orca') {
      return runtimeUnsupported('resolve_assignment_worker', 'assignment_provider_unsupported');
    }
    const dispatchId = input.bindingKey.trim();
    if (!dispatchId) return runtimeFailure('resolve_assignment_worker', 'assignment_binding_missing');
    const shown = this.#run<unknown>(
      ['orchestration', 'worker-show', '--dispatch', dispatchId],
      options,
    );
    if (!shown.ok) {
      if (isProducerBackedDispatchAbsent(shown, dispatchId)) {
        return { status: 'ok', value: { kind: 'gone' } };
      }
      return runtimeFailure('resolve_assignment_worker', neutralFailureReason(shown));
    }
    const parsed = parseOrcaWorkerShowResult(shown.result, dispatchId);
    if (!parsed) {
      return runtimeFailure('resolve_assignment_worker', 'assignment_target_unresolved');
    }
    if (isTerminallyFailedMissingRetained(parsed)) {
      const retainedHandle = corroboratedRetainedHandle(parsed, dispatchId);
      if (!retainedHandle) return runtimeFailure('resolve_assignment_worker', 'assignment_target_unresolved');
      // RuntimeAdapter's public gone shape is narrower. Preserve this internal
      // no-reuse witness through structural typing, as in the exited branch.
      const value = { kind: 'gone' as const, reuseBlockedTerminalId: retainedHandle };
      return { status: 'ok', value };
    }
    const exact = parsed.observation?.exactWorker === true;
    if (!exact) {
      return runtimeFailure('resolve_assignment_worker', 'assignment_target_unresolved');
    }
    const observationStatus = parsed.observation?.status?.trim().toLowerCase() ?? '';
    const releaseState = parsed.terminalResource?.releaseState;
    if (observationStatus === 'exited' && (
      releaseState === 'released'
      || releaseState === 'retained'
      || releaseState === 'unknown'
    )) {
      const terminalSnapshot = snapshotFromWorkerShow(dispatchId, parsed);
      if (terminalSnapshot) {
        maybeNotifyRunOnTerminalDispatch(terminalSnapshot, {
          ledgerPath: resolveDispatchTerminalMailLedgerPath({ env: this.#options.env }),
          env: this.#options.env,
          runJson: this.#runJson,
          deliverMessage: null,
        });
      }
      const resource = parsed.terminalResource;
      const resourceOwner = String(resource?.ownerDispatchId ?? '').trim();
      // Only an exact released terminal may carry the historical handle used
      // for cleanup binding. retained and unknown stay themselves and name the
      // old terminal only as a reuse denial, never as workerId.
      const workerId = releaseState === 'released' && resourceOwner === dispatchId
        ? String(resource?.terminalHandle ?? '').trim()
        : '';
      const reuseBlockedTerminalId = (releaseState === 'retained' || releaseState === 'unknown')
        ? corroboratedRetainedHandle(parsed, dispatchId)
        : '';
      if ((releaseState === 'retained' || releaseState === 'unknown') && !reuseBlockedTerminalId) {
        return runtimeFailure('resolve_assignment_worker', 'assignment_target_unresolved');
      }
      const value = {
        kind: 'gone' as const,
        ...(workerId ? { workerId } : {}),
        ...(reuseBlockedTerminalId ? { reuseBlockedTerminalId } : {}),
      };
      return { status: 'ok', value };
    }
    const activity = classifyWorkerLifecycle(parsed);
    if (activity === 'unresolved' || activity === 'live_unready') {
      return runtimeFailure('resolve_assignment_worker', 'assignment_target_unresolved');
    }
    if (activity === 'inactive') {
      const terminalSnapshot = snapshotFromWorkerShow(dispatchId, parsed);
      if (terminalSnapshot) {
        maybeNotifyRunOnTerminalDispatch(terminalSnapshot, {
          ledgerPath: resolveDispatchTerminalMailLedgerPath({ env: this.#options.env }),
          env: this.#options.env,
          runJson: this.#runJson,
          deliverMessage: null,
        });
      }
      return runtimeFailure('resolve_assignment_worker', 'assignment_target_inactive');
    }
    const current = this.#readExactAssignmentWorker(parsed, options);
    if (current.status !== 'ok') return current;
    this.#assignmentOwned.set(current.value.identity.id, current.value.identity);
    return {
      status: 'ok',
      value: {
        kind: 'resolved',
        worker: this.#assignmentProvenance(current.value),
      },
    };
  }

  override spawnWorker(
    input: {
      readonly title: string;
      readonly command: string;
      readonly workspace?: 'active' | string;
      readonly terminalGoneRecovery?: Readonly<{ assignment: WorkerAssignment; worktreeId: string }>;
      // Only the supervised numbered exact-retry admission supplies this pin.
      // null means first retry placement, not permission to recover an unpinned pane.
      readonly retryPlacement?: Readonly<{
        terminalId: string; terminalGeneration: string; worktreeId: string;
      }> | null;
      readonly retryPredecessorTerminalId?: string;
    },
    options: RuntimeCallOptions = {},
  ): RuntimeResult<RuntimeWorker> {
    const launchTaskTitle = isLaunchAssistantTaskTitle(input.title);
    const ownershipPath = launchTaskTitle
      ? launchTaskTerminalOwnershipPath(
        input.title,
        resolveWakeSupervisorStateRoot({ env: this.#options.env }),
      )
      : null;
    if (input.retryPlacement && (!ownershipPath || !input.workspace || input.workspace === 'active')) {
      return runtimeFailure('spawn_worker', 'launch_retry_placement_unproven');
    }
    if (ownershipPath) {
      const persisted = readLaunchTaskTerminalOwnership(ownershipPath);
      if (!persisted.ok) {
        return runtimeFailure('spawn_worker', 'launch_task_terminal_ownership_unreadable');
      }
      const pin = input.retryPlacement;
      if (pin) {
        const ownership = persisted.value;
        const identity: RuntimeWorkerIdentity = { runtime: this.id, id: pin.terminalId, generation: pin.terminalGeneration };
        if (!ownership || ownership.title !== input.title
          || !sameRuntimeWorker(ownership.identity, identity)
          || ownership.workspacePath !== input.workspace
          || input.terminalGoneRecovery?.worktreeId !== pin.worktreeId
          || input.retryPredecessorTerminalId === pin.terminalId) {
          return runtimeFailure('spawn_worker', 'launch_retry_placement_ownership_unproven');
        }
        const unique = readLaunchTaskTerminalOwnershipForIdentity(
          resolveWakeSupervisorStateRoot({ env: this.#options.env }), identity,
        );
        if (!unique.ok || !unique.value || unique.value.title !== ownership.title
          || !sameRuntimeWorker(unique.value.identity, identity)
          || unique.value.workspacePath !== ownership.workspacePath) {
          return runtimeFailure('spawn_worker', 'launch_retry_placement_ownership_unproven');
        }
        const listed = this.#run<OrcaTerminalListResult>(['terminal', 'list'], options);
        if (!listed.ok || !Array.isArray(listed.result?.terminals)
          || listed.result.truncated !== false || listed.result.totalCount !== listed.result.terminals.length
          || listed.result.terminals.some(row => !row.handle?.trim() || !row.worktreePath?.trim())) {
          return runtimeFailure('spawn_worker', 'launch_retry_placement_inventory_unproven');
        }
        const matches = listed.result.terminals.filter(row => row.handle === identity.id
          || row.worktreeId === pin.worktreeId || row.worktreePath === ownership.workspacePath);
        const exact = (row: OrcaTerminalSummary | undefined) => row
          && row.handle === identity.id && row.incarnationId === identity.generation
          && row.worktreeId === pin.worktreeId && row.worktreePath === ownership.workspacePath;
        if (matches.length !== 1 || !exact(matches[0])) {
          return runtimeFailure('spawn_worker', 'launch_retry_placement_inventory_unproven');
        }
        const shown = this.#run<{ terminal?: OrcaTerminalSummary }>(
          ['terminal', 'show', '--terminal', identity.id], options,
        );
        const terminal = shown.ok ? shown.result?.terminal : undefined;
        if (!terminal || !exact(terminal) || terminal.status !== 'running'
          || !terminal.command?.trim() || terminal.command.trim() !== input.command.trim()) {
          return runtimeFailure('spawn_worker', 'launch_retry_placement_identity_or_executor_unproven');
        }
        // Title is mutable. The admitted pin and durable ownership record,
        // complete census, native incarnation/tree and executor authorize only
        // this pane, never a replacement and never an ownership-record rewrite.
        this.#assignmentOwned.set(identity.id, identity);
        this.#ownedForStop.set(identity.id, identity);
        this.#stopWorkspace.set(identity.id, ownership.workspacePath);
        return { status: 'ok', value: { identity, workspacePath: ownership.workspacePath,
          title: terminal.title ?? null, provenance: 'internal' } };
      }
      if (input.retryPlacement === null && persisted.value
        && persisted.value.identity.id !== input.retryPredecessorTerminalId) {
        return runtimeFailure('spawn_worker', 'launch_retry_placement_missing');
      }
      if (persisted.value) {
        const ownership = persisted.value;
        if (ownership.title !== input.title) {
          return runtimeFailure('spawn_worker', 'launch_task_terminal_title_mismatch');
        }
        const current = super.findWorker(ownership.identity, options);
        if (current.status === 'ok' && current.value
          && sameRuntimeWorker(current.value.identity, ownership.identity)
          && current.value.title === ownership.title
          && current.value.workspacePath === ownership.workspacePath) {
          if (input.retryPlacement === null) {
            return runtimeFailure('spawn_worker', 'launch_retry_placement_missing');
          }
          if (input.workspace && input.workspace !== 'active'
            && resolve(input.workspace) !== resolve(ownership.workspacePath)) {
            return runtimeFailure('spawn_worker', 'launch_task_terminal_workspace_mismatch');
          }
          if (!input.workspace || input.workspace === 'active') {
            const readiness = super.readiness(options);
            if (readiness.status !== 'ok') return readiness;
            if (readiness.value.workspacePath !== ownership.workspacePath) {
              return runtimeFailure('spawn_worker', 'launch_task_terminal_workspace_mismatch');
            }
          }
          this.#assignmentOwned.set(current.value.identity.id, current.value.identity);
          this.#ownedForStop.set(current.value.identity.id, current.value.identity);
          this.#stopWorkspace.set(current.value.identity.id, input.workspace ?? ownership.workspacePath);
          return { status: 'ok', value: { ...current.value, provenance: 'internal' } };
        }

        // Only native terminal-show can prove the old owner has disappeared
        // or that Orca has reassigned the handle to a different pane. A failed
        // adapter lookup alone is never proof that it is safe to spawn.
        const show = this.#run<unknown>(
          ['terminal', 'show', '--terminal', ownership.identity.id], options,
        );
        if (!show.ok) {
          if (!['not_found', 'terminal_not_found', 'terminal_missing', 'terminal_handle_stale']
            .includes(String(show.error?.code ?? '').trim().toLowerCase())) {
            return runtimeFailure('spawn_worker', 'launch_task_terminal_identity_unproven');
          }
        } else {
          const terminal = isRecord(show.result) && isRecord(show.result.terminal)
            ? show.result.terminal : null;
          if (!terminal || String(terminal.handle ?? '').trim() !== ownership.identity.id
            || typeof terminal.title !== 'string' || !terminal.title.trim()
            || typeof terminal.worktreePath !== 'string' || !terminal.worktreePath.trim()
            || (resolve(terminal.worktreePath) === resolve(ownership.workspacePath)
              && (terminal.title === ownership.title
                || typeof terminal.incarnationId !== 'string' || !terminal.incarnationId.trim()
                || terminal.incarnationId === ownership.identity.generation))) {
            return runtimeFailure('spawn_worker', 'launch_task_terminal_identity_unproven');
          }
        }
        // The old owner is provably gone or its handle was reassigned.
        // A title repaint alone is never disappearance. Do not send to the
        // old owner; check for a current title owner before first placement.

      }
      const existingWorkers = super.listWorkers({ workspace: input.workspace ?? 'active' }, options);
      if (existingWorkers.status !== 'ok') return existingWorkers;
      if ((input.retryPlacement === null && existingWorkers.value.length !== 0)
        || existingWorkers.value.some((worker) => worker.title === input.title)) {
        return runtimeFailure('spawn_worker', 'launch_task_terminal_existing_owner_unproven');
      }
    }
    const result = super.spawnWorker(input, options);
    if (result.status !== 'ok') return result;
    let worker = result.value;
    if (usesNativePtyFallback(worker.identity.generation)) {
      const exact = super.findWorkerById(worker.identity.id, options);
      if (exact.status !== 'ok') {
        return runtimeFailure('spawn_worker', `runtime_worker_identity_readback_failed:${exact.reason}`);
      }
      if (!exact.value) return runtimeUnsupported('spawn_worker', 'runtime_worker_identity_missing');
      this.rebindOpenCodeUrl(worker.identity, exact.value.identity);
      worker = { ...exact.value, provenance: 'internal' };
    }
    const openCodeControl = openCodeControlFromCommand(input.command);
    if (ownershipPath && !persistLaunchTaskTerminalOwnership(ownershipPath, {
      title: input.title,
      workspacePath: worker.workspacePath,
      identity: worker.identity,
      ...(openCodeControl ? { openCodeControl } : {}),
    })) {
      return runtimeFailure('spawn_worker', 'launch_task_terminal_ownership_persist_failed');
    }
    this.#unprovenOwnedPresence.delete(worker.identity.id);
    this.#assignmentOwned.set(worker.identity.id, worker.identity);
    this.#ownedForStop.set(worker.identity.id, worker.identity);
    this.#stopWorkspace.set(worker.identity.id, input.workspace ?? 'active');
    return { status: 'ok', value: worker };
  }

  override stopWorker(
    worker: RuntimeWorkerIdentity,
    options: RuntimeCallOptions = {},
  ): RuntimeResult<{ readonly stopped: true }> {
    const owned = this.#ownedForStop.get(worker.id);
    if (!owned || !sameRuntimeWorker(owned, worker)) {
      return runtimeFailure('stop_worker', 'worker_not_owned_by_runtime_instance');
    }

    const current = this.#findOwnedPresence(worker, options);
    if (current.status !== 'ok') {
      return this.#recordUnprovenOwnedPresence(
        worker,
        `unproven_already_absent;inventory_error=${failureDetail(current)}`,
      );
    }
    if (current.value === null) {
      this.#ownedForStop.delete(worker.id);
      this.#stopWorkspace.delete(worker.id);
      return { status: 'ok', value: { stopped: true } };
    }

    this.#ownedForStop.delete(worker.id);
    const response = this.#run(
      ['terminal', 'close', '--terminal', worker.id],
      options,
    );
    if (!response.ok) {
      const presence = this.#findOwnedPresence(
        worker,
        options,
        isRetryableTabNotFound(response),
      );
      if (presence.status === 'ok' && presence.value === null) {
        this.#stopWorkspace.delete(worker.id);
        return { status: 'ok', value: { stopped: true } };
      }
      if (presence.status !== 'ok') {
        const failure = this.#recordUnprovenOwnedPresence(
          worker,
          `unproven_already_absent;close_error=${neutralFailureReason(response)};inventory_error=${failureDetail(presence)}`,
        );
        return attachNativeRuntimeError(failure, response);
      }
      if (isRetryableTabNotFound(response)) {
        const retry = this.#run(
          ['terminal', 'close', '--terminal', worker.id],
          options,
        );
        if (retry.ok) {
          this.#stopWorkspace.delete(worker.id);
          return { status: 'ok', value: { stopped: true } };
        }

        const retryPresence = this.#findOwnedPresence(worker, options, true);
        if (retryPresence.status === 'ok' && retryPresence.value === null) {
          this.#stopWorkspace.delete(worker.id);
          return { status: 'ok', value: { stopped: true } };
        }
        if (retryPresence.status !== 'ok') {
          const failure = this.#recordUnprovenOwnedPresence(
            worker,
            `unproven_already_absent;close_error=${neutralFailureReason(retry)};inventory_error=${failureDetail(retryPresence)}`,
          );
          return attachNativeRuntimeError(failure, retry);
        }
        return attachNativeRuntimeError(
          runtimeFailure('stop_worker', neutralFailureReason(retry)),
          retry,
        );
      }
      return attachNativeRuntimeError(
        runtimeFailure('stop_worker', neutralFailureReason(response)),
        response,
      );
    }

    this.#stopWorkspace.delete(worker.id);
    return { status: 'ok', value: { stopped: true } };
  }

  removeWorkspace(
    input: {
      readonly workspacePath: string;
      readonly expectedHeadSha: string;
    },
    options: RuntimeCallOptions = {},
  ): RuntimeResult<{ readonly removed: true }> {
    const rawPath = input.workspacePath.trim();
    if (!rawPath) {
      return runtimeFailure('remove_workspace', 'runtime_workspace_path_missing');
    }
    const expectedHeadSha = input.expectedHeadSha.trim().toLowerCase();
    if (!expectedHeadSha) {
      return runtimeFailure('remove_workspace', 'runtime_workspace_expected_head_missing');
    }
    const requestedPath = resolve(rawPath);

    const shown = this.#run<OrcaWorktreeShow>(
      ['worktree', 'show', '--worktree', `path:${requestedPath}`],
      options,
    );
    if (!shown.ok) {
      return runtimeFailure('remove_workspace', neutralFailureReason(shown));
    }
    const worktree = shown.result?.worktree;
    const observedPath = worktree?.path?.trim();
    const worktreeId = worktree?.id?.trim();
    if (!observedPath || !worktreeId) {
      return runtimeUnsupported('remove_workspace', 'runtime_workspace_identity_missing');
    }
    if (resolve(observedPath) !== requestedPath) {
      return runtimeFailure('remove_workspace', 'runtime_workspace_path_mismatch');
    }
    const observedHeadSha = worktree?.head?.trim().toLowerCase();
    if (observedHeadSha !== expectedHeadSha) {
      return runtimeFailure('remove_workspace', 'runtime_workspace_head_mismatch');
    }

    const removed = this.#run<OrcaWorktreeRemoveResult>(
      ['worktree', 'rm', '--worktree', `id:${worktreeId}`, '--force'],
      options,
    );
    if (!removed.ok) {
      return runtimeFailure('remove_workspace', neutralFailureReason(removed));
    }
    if (removed.result?.removed === false) {
      return runtimeFailure('remove_workspace', 'runtime_workspace_not_removed');
    }
    return { status: 'ok', value: { removed: true } };
  }
}
