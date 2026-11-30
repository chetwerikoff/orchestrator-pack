import { createHash, randomUUID } from 'node:crypto';
import {
  closeSync,
  constants,
  fstatSync,
  fsyncSync,
  linkSync,
  lstatSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmdirSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { basename, join, resolve } from 'node:path';
import { atomicJson, fsyncDirectory, profileDirs, profileStatePaths } from './storage-common.ts';

export const STATE_LIGHT_TURN_OBSERVATION_SCHEMA = 'state-light-turn-observation/v1' as const;
export type StateLightTurnObservationPhase =
  | 'prepared'
  // #2718: a bound PR author's persisted pre-SEND claim; never a dispatch.
  | 'sending'
  | 'dispatching'
  | 'not_sent'
  | 'sent_unbound'
  | 'sent_unharvested'
  | 'harvested';

export type StateLightTurnSendWitness = 'none' | 'numeric_send_count' | 'owned_marker';

export interface StateLightTurnPrimaryBinding {
  readonly target: string;
  readonly byte_length: number;
  readonly sha256: string;
  /**
   * #2907: stored with the bytes. true = the reply carried its end line, false = it did not,
   * absent = a binding written before the end line existed (classified as before).
   */
  readonly reply_complete?: boolean;
}

export interface StateLightTurnObservationRecord {
  readonly schema: typeof STATE_LIGHT_TURN_OBSERVATION_SCHEMA;
  readonly version: 1;
  readonly invocation_id: string;
  readonly profile_key: string;
  readonly marker: string;
  readonly phase: StateLightTurnObservationPhase;
  readonly send_count?: number;
  readonly send_witness: StateLightTurnSendWitness;
  /** Set only from a complete unique first-token marker on the original Page. */
  readonly owned_marker_confirmed?: true;
  readonly conversation_url: string | null;
  /** CDP-pinned original target, captured at allocation, never a URL-derived claim. */
  readonly owned_target?: {
    readonly id: string;
    readonly created: boolean;
    readonly cdp_sha256: string;
    readonly initial_route: string;
  };
  /** Process that pinned owned_target; lets an external sweeper prove a dead owner (#2726). */
  readonly owner_pid?: number;
  readonly primary?: StateLightTurnPrimaryBinding;
  readonly transitioned_at: string;
  readonly transition_reason: string;
}

export interface ObservationMutationLease {
  readonly profileKey: string;
  readonly recordKey: string;
  readonly owner: string;
  readonly slotPath: string;
  readonly ownerChildPath: string;
}

export interface ObservationPrimaryPublisherResult {
  readonly state: 'committed_ok' | 'conflict' | 'error';
  readonly cause?: string;
  readonly output_bytes?: number;
  readonly output_sha256?: string;
}

export interface ObservationPrimaryFinalizationResult extends ObservationPrimaryPublisherResult {
  readonly converged?: boolean;
  readonly expected_byte_length: number;
  readonly expected_sha256: string;
  readonly observed_byte_length?: number;
  readonly observed_sha256?: string;
  readonly retirement_cleanup_required?: boolean;
}

const LEGAL_NEXT: Readonly<Record<StateLightTurnObservationPhase, ReadonlySet<StateLightTurnObservationPhase>>> = {
  prepared: new Set(['prepared', 'sending', 'dispatching', 'not_sent']),
  sending: new Set(['sending', 'dispatching', 'not_sent']),
  dispatching: new Set(['dispatching', 'not_sent', 'sent_unbound', 'sent_unharvested']),
  not_sent: new Set(['not_sent']),
  sent_unbound: new Set(['sent_unbound', 'sent_unharvested', 'harvested']),
  sent_unharvested: new Set(['sent_unharvested', 'harvested']),
  harvested: new Set(['harvested']),
};

const SEND_WITNESS_ORDER: Readonly<Record<StateLightTurnSendWitness, number>> = {
  none: 0,
  owned_marker: 1,
  numeric_send_count: 2,
};

function observationRoot(profileKey: string): string {
  return join(profileDirs(profileKey).root, 'observations');
}

export function observationRecordKey(invocationId: string): string {
  return createHash('sha256').update(invocationId, 'utf8').digest('hex');
}

export function observationRecordPath(profileKey: string, invocationId: string): string {
  return join(profileStatePaths(profileKey).root, 'observations', `${observationRecordKey(invocationId)}.json`);
}

function bindingFor(
  target: string,
  bytes: Uint8Array | string,
  replyComplete?: boolean,
): StateLightTurnPrimaryBinding {
  const payload = typeof bytes === 'string' ? Buffer.from(bytes, 'utf8') : Buffer.from(bytes);
  return {
    target: resolve(target),
    byte_length: payload.byteLength,
    sha256: createHash('sha256').update(payload).digest('hex'),
    ...(replyComplete === undefined ? {} : { reply_complete: replyComplete }),
  };
}

function sameBinding(
  left: StateLightTurnPrimaryBinding | undefined,
  right: StateLightTurnPrimaryBinding | undefined,
): boolean {
  if (!left || !right) return left === right;
  // Two publishers of the same bytes must agree on completeness when both state it. A binding
  // without it is a pre-#2907 record and keeps its legacy meaning.
  return left.target === right.target
    && left.byte_length === right.byte_length
    && left.sha256 === right.sha256
    && (left.reply_complete === undefined || right.reply_complete === undefined
      || left.reply_complete === right.reply_complete);
}

function parseRecord(raw: string): StateLightTurnObservationRecord {
  const value = JSON.parse(raw) as StateLightTurnObservationRecord;
  if (value.schema !== STATE_LIGHT_TURN_OBSERVATION_SCHEMA
    || value.version !== 1
    || typeof value.invocation_id !== 'string'
    || value.invocation_id.length === 0
    || typeof value.profile_key !== 'string'
    || value.profile_key.length === 0
    || typeof value.marker !== 'string'
    || value.marker.length === 0
    || !(value.phase in LEGAL_NEXT)
    || !['none', 'numeric_send_count', 'owned_marker'].includes(value.send_witness)
    || (value.owned_marker_confirmed !== undefined && value.owned_marker_confirmed !== true)
    || (value.conversation_url !== null && (typeof value.conversation_url !== 'string' || value.conversation_url.length === 0))
    || typeof value.transitioned_at !== 'string'
    || typeof value.transition_reason !== 'string') {
    throw new Error('observation_record_malformed');
  }
  if (value.send_count !== undefined && (!Number.isSafeInteger(value.send_count) || value.send_count < 0)) {
    throw new Error('observation_send_count_invalid');
  }
  if (value.send_witness === 'numeric_send_count' && value.send_count === undefined) {
    throw new Error('observation_numeric_witness_without_count');
  }
  if (value.owned_target) {
    const target = value.owned_target;
    if (typeof target.id !== 'string' || !/^[A-Za-z0-9._:-]{1,256}$/u.test(target.id)
      || typeof target.created !== 'boolean'
      || typeof target.cdp_sha256 !== 'string' || !/^[a-f0-9]{64}$/u.test(target.cdp_sha256)
      || typeof target.initial_route !== 'string' || !/^https:\/\/(?:chatgpt\.com|chat\.openai\.com)\//u.test(target.initial_route)) {
      throw new Error('observation_owned_target_invalid');
    }
  }
  if (value.owner_pid !== undefined && (!Number.isSafeInteger(value.owner_pid) || value.owner_pid <= 0)) {
    throw new Error('observation_owner_pid_invalid');
  }
  if (value.primary) {
    if (typeof value.primary.target !== 'string'
      || value.primary.target.length === 0
      || resolve(value.primary.target) !== value.primary.target
      || !Number.isSafeInteger(value.primary.byte_length)
      || value.primary.byte_length < 0
      || !/^[0-9a-f]{64}$/u.test(value.primary.sha256)
      || (value.primary.reply_complete !== undefined && typeof value.primary.reply_complete !== 'boolean')) {
      throw new Error('observation_primary_binding_invalid');
    }
  }
  return value;
}

function rereadExact(path: string): StateLightTurnObservationRecord {
  return parseRecord(readFileSync(path, 'utf8'));
}

export function readStateLightTurnObservation(
  profileKey: string,
  invocationId: string,
): StateLightTurnObservationRecord {
  const path = observationRecordPath(profileKey, invocationId);
  const record = rereadExact(path);
  if (record.profile_key !== profileKey || record.invocation_id !== invocationId) {
    throw new Error('observation_identity_mismatch');
  }
  if (observationRecordKey(record.invocation_id) !== basename(path, '.json')) {
    throw new Error('observation_record_key_mismatch');
  }
  return record;
}

/**
 * True only when this profile's own records prove that a different invocation
 * created `targetId` on the same CDP endpoint and every other record bound to
 * that exact target is terminal. URL/route evidence never enters this proof.
 */
export function packCreatedTerminalTarget(input: {
  readonly profileKey: string;
  readonly targetId: string;
  readonly cdpSha256: string;
  readonly currentInvocationId: string;
}): boolean {
  const root = join(profileStatePaths(input.profileKey).root, 'observations');
  let created = false;
  try {
    for (const name of readdirSync(root)) {
      if (!name.endsWith('.json')) continue;
      const raw = readFileSync(join(root, name), 'utf8');
      if (!raw.includes(input.targetId)) continue;
      const record = parseRecord(raw);
      if (record.owned_target?.id !== input.targetId
        || record.invocation_id === input.currentInvocationId) continue;
      if (record.profile_key !== input.profileKey
        || observationRecordKey(record.invocation_id) !== basename(name, '.json')
        || record.owned_target.cdp_sha256 !== input.cdpSha256
        || (record.phase !== 'harvested' && record.phase !== 'not_sent')) return false;
      if (record.owned_target.created) created = true;
    }
  } catch { return false; }
  return created;
}

export function admitStateLightTurnObservation(input: {
  readonly profileKey: string;
  readonly invocationId: string;
  readonly marker: string;
  readonly now?: Date;
}): StateLightTurnObservationRecord {
  if (!input.invocationId) throw new Error('observation_invocation_id_required');
  if (!input.marker) throw new Error('observation_marker_required');
  const dir = observationRoot(input.profileKey);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const finalPath = observationRecordPath(input.profileKey, input.invocationId);
  const proposed: StateLightTurnObservationRecord = {
    schema: STATE_LIGHT_TURN_OBSERVATION_SCHEMA,
    version: 1,
    invocation_id: input.invocationId,
    profile_key: input.profileKey,
    marker: input.marker,
    phase: 'prepared',
    send_witness: 'none',
    conversation_url: null,
    transitioned_at: (input.now ?? new Date()).toISOString(),
    transition_reason: 'admitted_before_send',
  };
  const tempPath = join(dir, `.${observationRecordKey(input.invocationId)}.${randomUUID()}.tmp`);
  const fd = openSync(tempPath, 'wx', 0o600);
  try {
    writeFileSync(fd, `${JSON.stringify(proposed)}\n`, 'utf8');
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  const staged = rereadExact(tempPath);
  if (JSON.stringify(staged) !== JSON.stringify(proposed)) {
    try { unlinkSync(tempPath); } catch { /* best effort */ }
    throw new Error('observation_staging_readback_mismatch');
  }
  try {
    linkSync(tempPath, finalPath);
    fsyncDirectory(dir);
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String((error as NodeJS.ErrnoException).code) : '';
    if (code !== 'EEXIST') throw error;
  } finally {
    try { unlinkSync(tempPath); } catch { /* best effort */ }
  }
  const winner = readStateLightTurnObservation(input.profileKey, input.invocationId);
  if (winner.marker !== input.marker) throw new Error('observation_marker_conflict');
  return winner;
}

function ownerPidProvablyDead(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return false;
  } catch (error) {
    return error instanceof Error && 'code' in error && (error as NodeJS.ErrnoException).code === 'ESRCH';
  }
}

function mutationSlotPath(profileKey: string, recordKey: string): string {
  return join(profileDirs(profileKey).locks, `state-light-turn-observation-${recordKey}.slot`);
}

function ownerChild(slotPath: string, owner: string): string {
  return join(slotPath, `owner-${owner}.json`);
}

function readOwner(slotPath: string): { child: string; owner: string; pid: number } | undefined {
  try {
    if (!lstatSync(slotPath).isDirectory()) return undefined;
    const ownerFiles = readdirSync(slotPath);
    if (ownerFiles.length !== 1 || !/^owner-[0-9a-f-]+\.json$/u.test(ownerFiles[0]!)) return undefined;
    const child = join(slotPath, ownerFiles[0]!);
    const raw = JSON.parse(readFileSync(child, 'utf8')) as { owner?: unknown; pid?: unknown };
    if (typeof raw.owner !== 'string'
      || !Number.isSafeInteger(raw.pid)
      || Number(raw.pid) <= 0
      || ownerFiles[0] !== `owner-${raw.owner}.json`) {
      return undefined;
    }
    return { child, owner: raw.owner, pid: Number(raw.pid) };
  } catch {
    return undefined;
  }
}

function retireEmptyMutationSlot(slotPath: string): boolean {
  try {
    if (!lstatSync(slotPath).isDirectory()) return false;
    if (readdirSync(slotPath).length !== 0) return false;
    rmdirSync(slotPath);
    return true;
  } catch {
    return false;
  }
}

function reclaimDeadOwner(slotPath: string): boolean {
  const incumbent = readOwner(slotPath);
  if (!incumbent || !ownerPidProvablyDead(incumbent.pid)) return false;
  try {
    const confirm = readOwner(slotPath);
    if (!confirm
      || confirm.owner !== incumbent.owner
      || confirm.pid !== incumbent.pid
      || confirm.child !== incumbent.child) {
      return false;
    }
    unlinkSync(incumbent.child);
    rmdirSync(slotPath);
    return true;
  } catch {
    return false;
  }
}

export function acquireObservationMutation(
  profileKey: string,
  invocationId: string,
): ObservationMutationLease {
  const recordKey = observationRecordKey(invocationId);
  const locks = profileDirs(profileKey).locks;
  const slotPath = mutationSlotPath(profileKey, recordKey);
  for (let attempt = 0; attempt < 2; attempt++) {
    const owner = randomUUID();
    const staging = join(locks, `.state-light-turn-observation-${recordKey}.${owner}.tmp`);
    mkdirSync(staging, { mode: 0o700 });
    const child = ownerChild(staging, owner);
    const fd = openSync(child, 'wx', 0o600);
    try {
      writeFileSync(fd, `${JSON.stringify({ owner, pid: process.pid, acquired_at: new Date().toISOString() })}\n`, 'utf8');
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    const stagedOwner = JSON.parse(readFileSync(child, 'utf8')) as { owner?: string; pid?: number };
    if (stagedOwner.owner !== owner || stagedOwner.pid !== process.pid) {
      throw new Error('observation_mutation_owner_readback_mismatch');
    }
    fsyncDirectory(staging);
    try {
      renameSync(staging, slotPath);
      fsyncDirectory(locks);
      const lease = { profileKey, recordKey, owner, slotPath, ownerChildPath: ownerChild(slotPath, owner) };
      verifyObservationMutation(lease);
      return lease;
    } catch (error) {
      try { unlinkSync(child); } catch { /* best effort */ }
      try { rmdirSync(staging); } catch { /* best effort */ }
      const code = error instanceof Error && 'code' in error ? String((error as NodeJS.ErrnoException).code) : '';
      if (code !== 'EEXIST' && code !== 'ENOTEMPTY') throw error;
      if (retireEmptyMutationSlot(slotPath)) continue;
      if (!reclaimDeadOwner(slotPath)) throw new Error('observation_mutation_busy');
    }
  }
  throw new Error('observation_mutation_busy');
}

export function verifyObservationMutation(lease: ObservationMutationLease): void {
  const raw = JSON.parse(readFileSync(lease.ownerChildPath, 'utf8')) as { owner?: string; pid?: number };
  if (raw.owner !== lease.owner || raw.pid !== process.pid) throw new Error('observation_mutation_owner_lost');
}

export function releaseObservationMutation(lease: ObservationMutationLease): boolean {
  try {
    const raw = JSON.parse(readFileSync(lease.ownerChildPath, 'utf8')) as { owner?: string; pid?: number };
    if (raw.owner !== lease.owner || raw.pid !== process.pid) return false;
    unlinkSync(lease.ownerChildPath);
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String((error as NodeJS.ErrnoException).code) : '';
    if (code === 'ENOENT') return retireEmptyMutationSlot(lease.slotPath);
    return false;
  }
  return retireEmptyMutationSlot(lease.slotPath);
}

function validateTransition(
  current: StateLightTurnObservationRecord,
  next: StateLightTurnObservationRecord,
): void {
  if (current.invocation_id !== next.invocation_id
    || current.profile_key !== next.profile_key
    || current.marker !== next.marker) {
    throw new Error('observation_immutable_identity_changed');
  }
  if (!LEGAL_NEXT[current.phase].has(next.phase)) throw new Error('observation_phase_transition_invalid');
  if (current.owned_target && JSON.stringify(current.owned_target) !== JSON.stringify(next.owned_target)) {
    throw new Error('observation_owned_target_rebind');
  }
  if (current.primary && !sameBinding(current.primary, next.primary)) {
    throw new Error('observation_primary_binding_conflict');
  }
  if (current.conversation_url && next.conversation_url !== current.conversation_url) {
    throw new Error('observation_conversation_rebind');
  }
  if (current.owned_marker_confirmed && next.owned_marker_confirmed !== true) {
    throw new Error('observation_owned_marker_regression');
  }
  if (current.send_count !== undefined && next.send_count !== current.send_count) {
    throw new Error('observation_send_count_changed');
  }
  if (SEND_WITNESS_ORDER[next.send_witness] < SEND_WITNESS_ORDER[current.send_witness]) {
    throw new Error('observation_send_witness_regression');
  }
  if (next.send_witness === 'numeric_send_count' && next.send_count === undefined) {
    throw new Error('observation_numeric_witness_without_count');
  }
}

function commitWithinLease(
  lease: ObservationMutationLease,
  current: StateLightTurnObservationRecord,
  next: StateLightTurnObservationRecord,
): StateLightTurnObservationRecord {
  validateTransition(current, next);
  verifyObservationMutation(lease);
  atomicJson(observationRecordPath(lease.profileKey, current.invocation_id), next);
  const committed = readStateLightTurnObservation(lease.profileKey, current.invocation_id);
  if (JSON.stringify(committed) !== JSON.stringify(next)) throw new Error('observation_mutation_readback_mismatch');
  return committed;
}

export function mutateStateLightTurnObservation(
  profileKey: string,
  invocationId: string,
  mutation: (current: StateLightTurnObservationRecord) => StateLightTurnObservationRecord,
): StateLightTurnObservationRecord {
  const lease = acquireObservationMutation(profileKey, invocationId);
  let committed: StateLightTurnObservationRecord;
  try {
    const current = readStateLightTurnObservation(profileKey, invocationId);
    committed = commitWithinLease(lease, current, mutation(current));
  } catch (error) {
    releaseObservationMutation(lease);
    throw error;
  }
  if (!releaseObservationMutation(lease)) {
    throw new Error('observation_mutation_retirement_cleanup_required');
  }
  return committed;
}

export function transitionStateLightTurnObservation(input: {
  readonly profileKey: string;
  readonly invocationId: string;
  readonly phase: StateLightTurnObservationPhase;
  readonly reason: string;
  readonly sendCount?: number;
  readonly sendWitness?: StateLightTurnSendWitness;
  readonly ownedMarkerConfirmed?: true;
  readonly conversationUrl?: string | null;
}): StateLightTurnObservationRecord {
  return mutateStateLightTurnObservation(input.profileKey, input.invocationId, (current) => ({
    ...current,
    phase: input.phase,
    ...(input.sendCount !== undefined ? { send_count: input.sendCount } : {}),
    ...(input.sendWitness !== undefined ? { send_witness: input.sendWitness } : {}),
    ...(input.ownedMarkerConfirmed ? { owned_marker_confirmed: true as const } : {}),
    ...(input.conversationUrl !== undefined ? { conversation_url: input.conversationUrl } : {}),
    transitioned_at: new Date().toISOString(),
    transition_reason: input.reason,
  }));
}

/** Capture the original exact new/selected target before any Send; no later takeover. */
export function bindStateLightOwnedTarget(input: {
  readonly profileKey: string;
  readonly invocationId: string;
  readonly targetId: string;
  readonly created: boolean;
  readonly cdp: string;
  readonly initialRoute: string;
}): StateLightTurnObservationRecord {
  const witness = {
    id: input.targetId,
    created: input.created,
    cdp_sha256: createHash('sha256').update(input.cdp, 'utf8').digest('hex'),
    initial_route: input.initialRoute,
  };
  return mutateStateLightTurnObservation(input.profileKey, input.invocationId, (current) => {
    if (current.owned_target && JSON.stringify(current.owned_target) !== JSON.stringify(witness)) {
      throw new Error('observation_owned_target_conflict');
    }
    return {
      ...current,
      owned_target: current.owned_target ?? witness,
      owner_pid: process.pid,
      transitioned_at: new Date().toISOString(),
      transition_reason: 'own_target_pinned_before_send',
    };
  });
}

export function bindPrimaryPublication(input: {
  readonly profileKey: string;
  readonly invocationId: string;
  readonly target: string;
  readonly bytes: Uint8Array | string;
  readonly replyComplete?: boolean;
}): StateLightTurnObservationRecord {
  const binding = bindingFor(input.target, input.bytes, input.replyComplete);
  return mutateStateLightTurnObservation(input.profileKey, input.invocationId, (current) => {
    if (current.phase !== 'sent_unbound' && current.phase !== 'sent_unharvested' && current.phase !== 'harvested') {
      throw new Error('observation_primary_binding_phase_invalid');
    }
    if (current.primary && !sameBinding(current.primary, binding)) {
      throw new Error('observation_primary_binding_conflict');
    }
    return {
      ...current,
      primary: current.primary ?? binding,
      transitioned_at: new Date().toISOString(),
      transition_reason: current.primary ? 'primary_binding_verified' : 'primary_binding_established',
    };
  });
}

export function primaryBindingMatches(
  record: StateLightTurnObservationRecord,
  target: string,
  bytes: Uint8Array | string,
): boolean {
  return sameBinding(record.primary, bindingFor(target, bytes));
}

function inspectExistingPrimary(target: string): {
  readonly state: 'absent' | 'exact' | 'mismatch' | 'unsafe';
  readonly byte_length?: number;
  readonly sha256?: string;
} {
  const finalPath = resolve(target);
  try {
    const entry = lstatSync(finalPath);
    if (!entry.isFile() || entry.isSymbolicLink()) return { state: 'unsafe' };
  } catch (error) {
    const code = error instanceof Error && 'code' in error ? String((error as NodeJS.ErrnoException).code) : '';
    return code === 'ENOENT' ? { state: 'absent' } : { state: 'unsafe' };
  }

  const noFollow = typeof constants.O_NOFOLLOW === 'number' ? constants.O_NOFOLLOW : 0;
  let fd = -1;
  try {
    fd = openSync(finalPath, constants.O_RDONLY | noFollow);
    const stat = fstatSync(fd);
    if (!stat.isFile()) return { state: 'unsafe' };
    const bytes = readFileSync(fd);
    return {
      state: 'mismatch',
      byte_length: bytes.byteLength,
      sha256: createHash('sha256').update(bytes).digest('hex'),
    };
  } catch {
    return { state: 'unsafe' };
  } finally {
    if (fd >= 0) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
  }
}

/**
 * The independent Page probe can publish this invocation's primary before the
 * driver finishes its DOM poll. A phase or path alone is never sufficient:
 * verify the exact identity/binding AND committed ordinary-file bytes.
 */
export function readVerifiedStateLightHarvestedPrimary(input: {
  readonly profileKey: string;
  readonly invocationId: string;
  readonly marker: string;
  readonly target: string;
}): {
  readonly byteLength: number;
  readonly sha256: string;
  readonly sendWitness: StateLightTurnSendWitness;
  /** #2907: stored completeness; absent for a pre-end-line binding. */
  readonly replyComplete?: boolean;
} | null {
  const record = readStateLightTurnObservation(input.profileKey, input.invocationId);
  if (record.phase !== 'harvested'
    || record.marker !== input.marker
    || record.invocation_id !== input.invocationId
    || record.profile_key !== input.profileKey
    || !record.primary || record.primary.target !== resolve(input.target)
    || (record.send_count !== undefined && record.send_count !== 1)
    || record.send_witness === 'none') return null;
  const actual = inspectExistingPrimary(record.primary.target);
  return actual.state === 'mismatch'
    && actual.byte_length === record.primary.byte_length
    && actual.sha256 === record.primary.sha256
    ? {
      byteLength: record.primary.byte_length,
      sha256: record.primary.sha256,
      sendWitness: record.send_witness,
      ...(record.primary.reply_complete === undefined ? {} : { replyComplete: record.primary.reply_complete }),
    }
    : null;
}

export async function finalizeStateLightPrimaryPublication(input: {
  readonly profileKey: string;
  readonly invocationId: string;
  readonly target: string;
  readonly bytes: Uint8Array | string;
  /** #2907: end-line classification of the observed reply, persisted with the bytes. */
  readonly replyComplete?: boolean;
  readonly publish: () => ObservationPrimaryPublisherResult | Promise<ObservationPrimaryPublisherResult>;
}): Promise<ObservationPrimaryFinalizationResult> {
  const payload = typeof input.bytes === 'string' ? Buffer.from(input.bytes, 'utf8') : Buffer.from(input.bytes);
  const binding = bindingFor(input.target, payload, input.replyComplete);
  const lease = acquireObservationMutation(input.profileKey, input.invocationId);
  let returned: ObservationPrimaryFinalizationResult | undefined;
  const finish = (result: ObservationPrimaryFinalizationResult): ObservationPrimaryFinalizationResult => {
    returned = result;
    return result;
  };
  try {
    let current = readStateLightTurnObservation(input.profileKey, input.invocationId);
    if (current.phase !== 'sent_unbound' && current.phase !== 'sent_unharvested' && current.phase !== 'harvested') {
      throw new Error('observation_primary_finalization_phase_invalid');
    }
    if (current.primary && !sameBinding(current.primary, binding)) {
      throw new Error('observation_primary_binding_conflict');
    }

    if (current.phase === 'harvested') {
      if (!current.primary || !sameBinding(current.primary, binding)) {
        throw new Error('observation_harvested_binding_mismatch');
      }
      const existing = inspectExistingPrimary(binding.target);
      if (existing.state === 'mismatch'
        && existing.byte_length === binding.byte_length
        && existing.sha256 === binding.sha256) {
        return finish({
          state: 'committed_ok',
          converged: true,
          output_bytes: binding.byte_length,
          output_sha256: binding.sha256,
          expected_byte_length: binding.byte_length,
          expected_sha256: binding.sha256,
          observed_byte_length: existing.byte_length,
          observed_sha256: existing.sha256,
        });
      }
      return finish({
        state: existing.state === 'unsafe' ? 'error' : 'conflict',
        cause: existing.state === 'unsafe' ? 'output_existing_unsafe' : 'output_existing_mismatch',
        expected_byte_length: binding.byte_length,
        expected_sha256: binding.sha256,
        ...(existing.byte_length !== undefined ? { observed_byte_length: existing.byte_length } : {}),
        ...(existing.sha256 !== undefined ? { observed_sha256: existing.sha256 } : {}),
      });
    }

    if (!current.primary) {
      current = commitWithinLease(lease, current, {
        ...current,
        primary: binding,
        transitioned_at: new Date().toISOString(),
        transition_reason: 'primary_binding_established',
      });
    }

    verifyObservationMutation(lease);
    let publication = await input.publish();
    if (publication.state === 'committed_ok') {
      if ((publication.output_bytes !== undefined && publication.output_bytes !== binding.byte_length)
        || (publication.output_sha256 !== undefined && publication.output_sha256 !== binding.sha256)) {
        publication = { state: 'error', cause: 'output_publication_witness_mismatch' };
      }
    }

    let converged = publication.state === 'committed_ok';
    let observedByteLength = publication.output_bytes;
    let observedSha256 = publication.output_sha256;
    if (!converged && publication.state === 'conflict') {
      const existing = inspectExistingPrimary(binding.target);
      observedByteLength = existing.byte_length;
      observedSha256 = existing.sha256;
      converged = existing.state === 'mismatch'
        && existing.byte_length === binding.byte_length
        && existing.sha256 === binding.sha256;
      if (!converged) {
        return finish({
          state: existing.state === 'unsafe' ? 'error' : 'conflict',
          cause: existing.state === 'unsafe' ? 'output_existing_unsafe' : 'output_existing_mismatch',
          expected_byte_length: binding.byte_length,
          expected_sha256: binding.sha256,
          ...(observedByteLength !== undefined ? { observed_byte_length: observedByteLength } : {}),
          ...(observedSha256 !== undefined ? { observed_sha256: observedSha256 } : {}),
        });
      }
    }
    if (!converged) {
      return finish({
        ...publication,
        expected_byte_length: binding.byte_length,
        expected_sha256: binding.sha256,
        ...(observedByteLength !== undefined ? { observed_byte_length: observedByteLength } : {}),
        ...(observedSha256 !== undefined ? { observed_sha256: observedSha256 } : {}),
      });
    }

    current = readStateLightTurnObservation(input.profileKey, input.invocationId);
    if (!current.primary || !sameBinding(current.primary, binding)) {
      throw new Error('observation_primary_binding_lost');
    }
    const harvested = commitWithinLease(lease, current, {
      ...current,
      phase: 'harvested',
      transitioned_at: new Date().toISOString(),
      transition_reason: publication.state === 'committed_ok'
        ? 'primary_publication_committed'
        : 'primary_publication_converged',
    });
    if (harvested.phase !== 'harvested') throw new Error('observation_harvested_readback_missing');
    return finish({
      state: 'committed_ok',
      ...(publication.state !== 'committed_ok' ? { converged: true } : {}),
      output_bytes: binding.byte_length,
      output_sha256: binding.sha256,
      expected_byte_length: binding.byte_length,
      expected_sha256: binding.sha256,
      ...(observedByteLength !== undefined ? { observed_byte_length: observedByteLength } : {}),
      ...(observedSha256 !== undefined ? { observed_sha256: observedSha256 } : {}),
    });
  } finally {
    if (!releaseObservationMutation(lease) && returned) {
      Object.assign(returned, { retirement_cleanup_required: true });
    }
  }
}
