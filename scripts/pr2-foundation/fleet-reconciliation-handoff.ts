import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  appendFileSync,
  constants,
  statSync,
  fstatSync,
  existsSync,
  fsyncSync,
  mkdirSync,
  // Handoff durability intentionally uses the same fs primitives as other atomic state writers.
  openSync,
  readFileSync,
  renameSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';

export const FLEET_RECONCILIATION_HANDOFF_SCHEMA = 'fleet-reconciliation-handoff/v1' as const;
export const MAX_FLEET_RECONCILIATION_HANDOFF_BYTES = 16_384 as const;

export type FleetReconciliationReason =
  | 'target_unresolved'
  | 'target_stale'
  | 'observer_untrusted'
  | 'assignment_untrusted'
  | 'remote_not_applicable'
  | 'runtime_unavailable'
  | 'dispatch_unknown'
  | 'effect_untrusted';

export interface FleetAssignmentReconciliation {
  readonly assignmentId: string;
  readonly assignmentGeneration: number;
  readonly issueNumber: number;
  readonly taskId: string;
  readonly reason: FleetReconciliationReason;
}

export interface FleetReconciliationHandoff {
  readonly schema: typeof FLEET_RECONCILIATION_HANDOFF_SCHEMA;
  readonly projectId: string;
  readonly repository: string;
  readonly activationLineage: string;
  readonly schedulerGeneration: string;
  readonly tickSequence: number;
  readonly decision: 'orchestrator_required';
  readonly reason: FleetReconciliationReason;
  readonly role?: 'manager' | 'worker';
  readonly issueNumber?: number;
  readonly taskId?: string;
  readonly assignmentId?: string;
  readonly assignmentGeneration?: number;
  readonly reconciliations?: readonly FleetAssignmentReconciliation[];
  readonly reconciliationCount?: number;
  /** New-policy evidence is diagnostic, never by itself send authority. */
  readonly episodePolicy?: 1;
  readonly recordedAtUtc: string;
  readonly payloadDigest: string;
}

export function resolveFleetReconciliationHandoffPath(
  projectId = 'orchestrator-pack',
  env: NodeJS.ProcessEnv = process.env,
): string {
  const root = env.OPK_BASE_DIR?.trim()
    ? path.resolve(env.OPK_BASE_DIR)
    : path.join(env.HOME ?? homedir(), '.orchestrator-pack');
  return path.join(root, 'projects', projectId.trim() || 'orchestrator-pack', 'fleet-reconciliation-handoff.json');
}

function canonicalPayload(input: Omit<FleetReconciliationHandoff, 'payloadDigest'>): string {
  return JSON.stringify(input);
}

function validRepository(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || value.length > 240 || value === 'unknown/repository') return false;
  return /^[^/\s]+\/[^/\s]+$/u.test(value);
}

function valid(value: unknown): value is FleetReconciliationHandoff {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as Partial<FleetReconciliationHandoff>;
  if (row.schema !== FLEET_RECONCILIATION_HANDOFF_SCHEMA
    || !row.projectId || !validRepository(row.repository) || !row.activationLineage
    || !row.schedulerGeneration || !Number.isInteger(row.tickSequence) || Number(row.tickSequence) <= 0
    || row.decision !== 'orchestrator_required'
    || !row.reason || !row.recordedAtUtc || !row.payloadDigest) return false;
  const { payloadDigest, ...payload } = row as FleetReconciliationHandoff;
  return payloadDigest === createHash('sha256').update(canonicalPayload(payload), 'utf8').digest('hex');
}

export function readFleetReconciliationHandoff(file: string): FleetReconciliationHandoff | null {
  if (!existsSync(file)) return null;
  try {
    const bytes = readFileSync(file, 'utf8');
    if (Buffer.byteLength(bytes, 'utf8') > MAX_FLEET_RECONCILIATION_HANDOFF_BYTES) return null;
    const parsed = JSON.parse(bytes) as unknown;
    return valid(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

export function publishFleetReconciliationHandoff(input: {
  readonly file: string;
  readonly projectId?: string;
  readonly repository: string;
  readonly activationLineage: string;
  readonly schedulerGeneration: string;
  readonly tickSequence: number;
  readonly reason: FleetReconciliationReason;
  readonly role?: 'manager' | 'worker';
  readonly issueNumber?: number;
  readonly taskId?: string;
  readonly assignmentId?: string;
  readonly assignmentGeneration?: number;
  readonly reconciliations?: readonly FleetAssignmentReconciliation[];
  readonly episodePolicy?: 1;
  readonly now?: () => Date;
}): { readonly ok: true; readonly record: FleetReconciliationHandoff } | { readonly ok: false; readonly reason: string } {
  const payload = {
    schema: FLEET_RECONCILIATION_HANDOFF_SCHEMA,
    projectId: input.projectId?.trim() || 'orchestrator-pack',
    repository: input.repository.trim().toLowerCase(),
    activationLineage: input.activationLineage.trim(),
    schedulerGeneration: input.schedulerGeneration.trim(),
    tickSequence: input.tickSequence,
    decision: 'orchestrator_required' as const,
    reason: input.reason,
    ...(input.role ? { role: input.role } : {}),
    ...(input.issueNumber ? { issueNumber: input.issueNumber } : {}),
    ...(input.taskId ? { taskId: input.taskId } : {}),
    ...(input.assignmentId ? { assignmentId: input.assignmentId } : {}),
    ...(input.assignmentGeneration ? { assignmentGeneration: input.assignmentGeneration } : {}),
    ...(input.reconciliations ? { reconciliations: [] as FleetAssignmentReconciliation[], reconciliationCount: input.reconciliations.length } : {}),
    ...(input.episodePolicy === 1 ? { episodePolicy: 1 as const } : {}),
    recordedAtUtc: (input.now?.() ?? new Date()).toISOString(),
  };
  if (!validRepository(payload.repository) || !payload.activationLineage || !payload.schedulerGeneration
    || !Number.isInteger(payload.tickSequence) || payload.tickSequence <= 0) {
    return { ok: false, reason: validRepository(payload.repository) ? 'handoff_input_invalid' : 'handoff_repository_unresolved' };
  }
  // Reserve the fixed-size digest and formatting overhead before accepting rows.
  // A truncated handoff preserves its primary binding and reports the full total.
  if (input.reconciliations) {
    for (const row of input.reconciliations) {
      payload.reconciliations!.push(row);
      if (Buffer.byteLength(`${JSON.stringify({ ...payload, payloadDigest: '0'.repeat(64) }, null, 2)}\n`, 'utf8')
        > MAX_FLEET_RECONCILIATION_HANDOFF_BYTES) {
        payload.reconciliations!.pop();
        break;
      }
    }
  }
  const record: FleetReconciliationHandoff = {
    ...payload,
    payloadDigest: createHash('sha256').update(canonicalPayload(payload), 'utf8').digest('hex'),
  };
  const bytes = `${JSON.stringify(record, null, 2)}\n`;
  if (Buffer.byteLength(bytes, 'utf8') > MAX_FLEET_RECONCILIATION_HANDOFF_BYTES) {
    return { ok: false, reason: 'handoff_too_large' };
  }
  const directory = path.dirname(input.file);
  mkdirSync(directory, { recursive: true });
  const temporary = path.join(directory, `.${randomUUID().replace(/-/g, '')}.tmp`);
  try {
    writeFileSync(temporary, bytes, { encoding: 'utf8', mode: 0o600 });
    const fd = openSync(temporary, 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temporary, input.file);
    const reread = readFleetReconciliationHandoff(input.file);
    if (!reread || reread.payloadDigest !== record.payloadDigest) {
      return { ok: false, reason: 'handoff_readback_failed' };
    }
    return { ok: true, record };
  } catch {
    rmSync(temporary, { force: true });
    return { ok: false, reason: 'handoff_commit_failed' };
  }
}

/** Notification-only state. It never authorizes a worker effect or review. */
export interface FleetEpisodeSubject {
  readonly assignmentId: string;
  readonly assignmentGeneration: number;
  readonly taskId: string;
  readonly bindingKey: string;
  readonly issueNumber: number;
}
export type FleetEpisodeAction = 'protected_retirement' | 'dispatch_unknown';
export interface FleetEpisodeCondition {
  readonly reason: FleetReconciliationReason;
  readonly cause: string;
  readonly subject?: FleetEpisodeSubject;
  readonly action?: FleetEpisodeAction;
}
interface FleetEpisodeRow extends FleetEpisodeCondition {
  readonly number: number;
  readonly streak: number;
  readonly lastObserved: number;
  readonly reserved: boolean;
}
interface FleetEpisodeMemory {
  readonly version: 1;
  readonly projectId: string;
  readonly repository: string;
  readonly tick: number;
  readonly nextNumber: number;
  readonly rows: readonly FleetEpisodeRow[];
}
const EPISODE_MAX_ROWS = 2048;
const EPISODE_MAX_BYTES = 1_048_576;
export function fleetEpisodeKey(condition: FleetEpisodeCondition): string {
  const subject = condition.subject;
  return JSON.stringify([condition.reason, condition.cause, condition.action ?? null,
    subject?.assignmentId ?? null, subject?.assignmentGeneration ?? null,
    subject?.taskId ?? null, subject?.bindingKey ?? null, subject?.issueNumber ?? null]);
}
function validEpisodeText(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= 256
    && !/[\u0000-\u001f\u007f-\u009f]/u.test(value);
}
function validEpisodeSubject(value: unknown): value is FleetEpisodeSubject {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const row = value as FleetEpisodeSubject;
  return validEpisodeText(row.assignmentId) && validEpisodeText(row.taskId) && validEpisodeText(row.bindingKey)
    && Number.isSafeInteger(row.assignmentGeneration) && row.assignmentGeneration > 0
    && Number.isSafeInteger(row.issueNumber) && row.issueNumber > 0;
}
function validEpisodeCondition(row: FleetEpisodeCondition): boolean {
  return ['target_unresolved', 'target_stale', 'observer_untrusted', 'assignment_untrusted',
    'remote_not_applicable', 'runtime_unavailable', 'dispatch_unknown', 'effect_untrusted'].includes(row.reason)
    && /^[a-z][a-z0-9_]{0,79}$/u.test(row.cause)
    && (row.subject === undefined || validEpisodeSubject(row.subject))
    && (row.action === undefined || (row.subject !== undefined &&
      ((row.action === 'protected_retirement' && row.reason === 'target_unresolved')
        || (row.action === 'dispatch_unknown' && row.reason === 'dispatch_unknown'))));
}
function validEpisodeMemory(value: unknown, projectId: string, repository: string): value is FleetEpisodeMemory {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const state = value as FleetEpisodeMemory;
  if (state.version !== 1 || state.projectId !== projectId || state.repository !== repository
    || !Number.isSafeInteger(state.tick) || state.tick < 0
    || !Number.isSafeInteger(state.nextNumber) || state.nextNumber < 1
    || !Array.isArray(state.rows) || state.rows.length > EPISODE_MAX_ROWS) return false;
  if (!state.rows.every((row) => row && typeof row === 'object' && validEpisodeCondition(row)
    && Number.isSafeInteger(row.number) && row.number > 0 && row.number < state.nextNumber
    && Number.isSafeInteger(row.streak) && row.streak >= 1 && row.streak <= 3
    && Number.isSafeInteger(row.lastObserved) && row.lastObserved > 0 && row.lastObserved <= state.tick
    && typeof row.reserved === 'boolean')) return false;
  return new Set(state.rows.map(fleetEpisodeKey)).size === state.rows.length
    && new Set(state.rows.map((row) => row.number)).size === state.rows.length;
}
function persistEpisodeMemory(file: string, memory: FleetEpisodeMemory): boolean {
  const payload = JSON.stringify(memory);
  const bytes = JSON.stringify({ memory, digest: createHash('sha256').update(payload, 'utf8').digest('hex') }) + '\n';
  if (Buffer.byteLength(bytes, 'utf8') > EPISODE_MAX_BYTES || !validEpisodeMemory(memory, memory.projectId, memory.repository)) return false;
  const directory = path.dirname(file);
  const temporary = path.join(directory, `.${randomUUID()}.episodes.tmp`);
  try {
    mkdirSync(directory, { recursive: true });
    writeFileSync(temporary, bytes, { encoding: 'utf8', mode: 0o600 });
    const fd = openSync(temporary, 'r');
    try { fsyncSync(fd); } finally { closeSync(fd); }
    renameSync(temporary, file);
    const dir = openSync(directory, 'r');
    try { fsyncSync(dir); } finally { closeSync(dir); }
    return readFileSync(file, 'utf8') === bytes;
  } catch {
    try { rmSync(temporary, { force: true }); } catch { /* diagnostic is returned to caller */ }
    return false;
  }
}
/** One fresh serialized supervisor tick. Absence from a handoff is never clearance. */
export function observeFleetEpisodes(input: {
  readonly handoffFile: string;
  readonly projectId: string;
  readonly repository: string;
  readonly conditions: readonly FleetEpisodeCondition[];
  readonly cleared: (condition: FleetEpisodeCondition) => boolean;
  /** Keep a previously observed, unsent unknown dispatch eligible only with a fresh exact binding. */
  readonly retainAction?: (condition: FleetEpisodeCondition) => boolean;
  readonly defectLog?: string;
  readonly diagnostic: (message: string) => void;
}): { readonly eligible: readonly FleetEpisodeRow[]; readonly reserve: (number: number) => boolean } | null {
  const file = path.join(path.dirname(input.handoffFile), 'fleet-escalation-episodes.json');
  let state: FleetEpisodeMemory;
  try {
    if (!existsSync(file)) {
      // A legacy handoff cannot reconstruct historical attempts. A new-policy
      // handoff with lost memory, however, cannot authorize a replay.
      if (existsSync(input.handoffFile)) {
        const previous = readFleetReconciliationHandoff(input.handoffFile);
        if (!previous || previous.episodePolicy === 1) throw new Error('episode_memory_missing');
      }
      state = { version: 1, projectId: input.projectId, repository: input.repository, tick: 0, nextNumber: 1, rows: [] };
    } else {
      if (statSync(file).size > EPISODE_MAX_BYTES) throw new Error('episode_memory_oversize');
      const parsed = JSON.parse(readFileSync(file, 'utf8')) as { memory?: unknown; digest?: unknown } | null;
      if (!parsed || typeof parsed.digest !== 'string' || !validEpisodeMemory(parsed.memory, input.projectId, input.repository)
        || parsed.digest !== createHash('sha256').update(JSON.stringify(parsed.memory), 'utf8').digest('hex')) {
        throw new Error('episode_memory_invalid');
      }
      state = parsed.memory;
    }
  } catch {
    input.diagnostic('fleet escalation episode memory missing or untrusted; inspect existing project state');
    return null;
  }
  const current = new Map<string, FleetEpisodeCondition>();
  for (const condition of input.conditions) {
    if (!validEpisodeCondition(condition)) {
      input.diagnostic('fleet escalation condition invalid; notification withheld');
      continue;
    }
    current.set(fleetEpisodeKey(condition), condition);
  }
  for (const row of state.rows) {
    const key = fleetEpisodeKey(row);
    if (row.action && !row.reserved && !current.has(key) && input.retainAction?.(row)) {
      const { number, streak, lastObserved, reserved, ...condition } = row;
      current.set(key, condition);
    }
  }
  const tick = state.tick + 1;
  let nextNumber = state.nextNumber;
  const rows = state.rows.filter((row) => current.has(fleetEpisodeKey(row)) || !input.cleared(row));
  const prior = new Map(rows.map((row) => [fleetEpisodeKey(row), row]));
  const updated = rows.filter((row) => !current.has(fleetEpisodeKey(row)));
  for (const [key, condition] of current) {
    const old = prior.get(key);
    updated.push({
      ...condition, number: old?.number ?? nextNumber++,
      streak: old?.lastObserved === state.tick ? Math.min(3, old.streak + 1) : 1,
      lastObserved: tick, reserved: old?.reserved ?? false,
    });
  }
  state = { ...state, tick, nextNumber, rows: updated };
  const save = (next: FleetEpisodeMemory): boolean => {
    if (next.rows.length > EPISODE_MAX_ROWS || !persistEpisodeMemory(file, next)) {
      input.diagnostic('fleet escalation episode memory unwritable or full; notification withheld');
      return false;
    }
    state = next;
    return true;
  };
  if (!save(state)) return null;
  const reserve = (number: number): boolean => {
    const row = state.rows.find((candidate) => candidate.number === number);
    if (!row || row.reserved || row.lastObserved !== tick) return false;
    return save({ ...state, rows: state.rows.map((candidate) =>
      candidate.number === number ? { ...candidate, reserved: true } : candidate) });
  };
  for (const row of state.rows) {
    if (row.action || row.reserved || row.lastObserved !== tick || row.streak < 3) continue;
    if (!input.defectLog || !path.isAbsolute(input.defectLog)) {
      input.diagnostic('shared defect log unavailable; designate existing destination; reason=' + row.cause);
      continue;
    }
    let fd: number;
    try {
      if (!statSync(input.defectLog).isFile()) throw new Error('defect_log_not_file');
      fd = openSync(input.defectLog, constants.O_WRONLY | constants.O_APPEND);
    }
    catch {
      input.diagnostic('shared defect log unavailable; check existing destination; reason=' + row.cause);
      continue;
    }
    try {
      if (!fstatSync(fd).isFile()) throw new Error('defect_log_not_file');
      if (!reserve(row.number)) continue;
      // No raw task/assignment/Dispatch values in the shared log. The stable
      // condition number identifies the exact subject in private project state.
      const project = /^[a-zA-Z0-9_.-]{1,128}$/u.test(input.projectId) ? input.projectId : '[redacted]';
      appendFileSync(fd, new Date().toISOString() + ' fleet-scheduler defect reason=' + row.cause
        + ' project=' + project + ' condition=' + row.number
        + (row.subject ? ' issue=' + row.subject.issueNumber : '') + '\n', 'utf8');
      fsyncSync(fd);
    } catch {
      input.diagnostic('shared defect log append unverified; reason=' + row.cause);
    } finally { closeSync(fd); }
  }
  return { eligible: state.rows.filter((row) => row.action && !row.reserved && row.lastObserved === tick)
    .sort((a, b) => a.number - b.number), reserve };
}
