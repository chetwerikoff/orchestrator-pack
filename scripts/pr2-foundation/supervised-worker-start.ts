import { runProcess } from '../kernel/subprocess.ts';
import {
  attachWorkerAssignmentIssueNumber,
  currentWorkerAssignment,
  currentWorkerAssignmentByDeliverable,
  inspectWorkerAssignmentStore,
  parseDelegatedIntegrationMarker,
  sameDelegatedIntegrationMarker,
  parseWorkerAssignmentRole,
  publishCurrentWorkerAssignment,
  resolveWorkerAssignmentStorePath, workerLaunchIntentStillCurrent,
  type WorkerLaunchIntent,
  type DelegatedIntegrationMarker,
  type WorkerAssignment,
  type WorkerAssignmentExpectation,
  type WorkerAssignmentRecord,
  type WorkerAssignmentRole,
  type WorkerAssignmentStoreTrustCause,
} from '../lib/worker-assignment-store.ts';
import { existsSync, readFileSync } from 'node:fs';
import { isAbsolute, resolve } from 'node:path';
import {
  admitCurrentWorkerAssignmentReplacement,
  resolveCurrentWorkerAssignmentTarget,
  type TerminalGoneAssignmentEvidence,
} from '../lib/worker-assignment-runtime.ts';
import { withCurrentWorkerAssignmentFence } from '../lib/worker-assignment-store.ts';
import { selectRuntimeAdapter } from '../runtime/registry.ts';
import type { RuntimeAdapter } from '../runtime/contracts.ts';
import { resolveTargetContext } from '../lib/target-context.ts';

export interface SupervisedWorkerStartReceipt {
  readonly runId?: string;
  readonly taskId?: string;
  readonly dispatchId?: string;
  readonly state?: string;
  readonly stage?: string;
  readonly setup?: unknown;
  readonly launch?: unknown;
  readonly worktree?: unknown;
  readonly terminal?: unknown;
  readonly effects?: readonly unknown[];
  readonly residualResources?: readonly unknown[];
}

export type WorkerStartMode = 'exact_terminal_worktree' | 'provider_new_top_level';

/** worker-show --full exposes persisted worker.startOptions (terminal, agent) and
 * terminalResource ownership. Producer: stablyai/orca@f5fd7303ab00bcfeff72c92f2bc33ba9364cd622,
 * orchestration-workers.ts / orchestration-worker-observation.ts. A released
 * resource alone does not distinguish routes; use the original start options. */
export function ownedPredecessorRoute(worker: unknown, resource: unknown, dispatchId: string): WorkerStartMode | null {
  if (!isRecord(worker) || !isRecord(worker.startOptions) || !isRecord(resource)
    || resource.originDispatchId !== dispatchId || resource.ownerDispatchId !== dispatchId
    || resource.retainedReason === 'legacy_ambiguous') return null;
  const options = worker.startOptions;
  if (providerText(options.terminal) && ['external', 'released'].includes(providerText(resource.ownershipState))) {
    return 'exact_terminal_worktree';
  }
  if (options.terminal === null && providerText(options.agent)
    && ['owned', 'released'].includes(providerText(resource.ownershipState))) return 'provider_new_top_level';
  return null;
}

interface OrcaWorkerStartEnvelope {
  readonly ok?: boolean;
  readonly result?: unknown;
  readonly error?: {
    readonly code?: unknown;
    readonly message?: unknown;
    readonly data?: unknown;
  };
}

interface OrcaPlacementEnvelope {
  readonly ok?: boolean;
  readonly result?: unknown;
}

interface OrcaPlacementWitness {
  readonly terminalHandle: string;
  readonly worktreeId: string;
}

interface ChildResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr?: string;
}

export interface SupervisedWorkerStartResidual {
  readonly authority: 'non_authoritative';
  readonly disposition: 'operator_manual';
  readonly taskId: string;
  readonly dispatchId: string;
  readonly expectedCurrent:
    | { readonly kind: 'none' }
    | { readonly kind: 'exact'; readonly assignmentId: string; readonly generation: number };
  readonly publicationReason: 'assignment_stale' | 'assignment_store_busy';
  readonly residualResources?: readonly unknown[];
}

export interface SupervisedWorkerStartRecoveryEvidence {
  readonly requestId: string;
  readonly dispatchId?: string;
  readonly recoveryCommand?: string;
}

export interface SupervisedWorkerStartResult {
  readonly ok: boolean;
  /** Owned launch only: proof that this attempt sent no start, or was definitively rejected before effects. */
  readonly nativeStartOutcome?: 'not_sent' | 'refused';
  readonly reason: string;
  readonly cause?: WorkerAssignmentStoreTrustCause;
  /** Exact provider error code from a structurally valid Orca error envelope. */
  readonly errorCode?: string;
  /** Bounded provider message from a structurally valid Orca error envelope. */
  readonly errorMessage?: string;
  /** Read-only native holder diagnostics; never replacement or effect authority. */
  readonly admissionEvidence?: Readonly<Record<string, string>>;
  /** Bounded provider next-step strings from Orca error.data, when present. */
  readonly nextSteps?: readonly string[];
  /** Exact non-secret provider recovery fields from Orca error.data, when present. */
  readonly recovery?: SupervisedWorkerStartRecoveryEvidence;
  readonly receipt?: SupervisedWorkerStartReceipt;
  readonly residualResources?: readonly unknown[];
  readonly assignment?: WorkerAssignmentRecord;
  readonly residual?: SupervisedWorkerStartResidual;
  /** Plain-text coordinator guidance; never an executable command or effect authority. */
  readonly nextAction?: { readonly note: string };
}

function sequentialHandoffNote(evidence: Readonly<Record<string, string>>): string {
  const terminal = evidence.terminalHandle ? `named holder terminal ${evidence.terminalHandle}` : 'named holder terminal';
  return `Sequential handoff: the coordinator that owns the live current holder (Task ${evidence.assignmentTaskId}) may end that holder's Dispatch ${evidence.assignmentDispatchId} with the existing worker-stop operation, or close its ${terminal} with the existing terminal-close operation, then rerun the same launch after the current holder ends. `
    + 'The worker-start refusal itself stopped, closed and started nothing; a different Task or Issue number is not replacement authority.';
}

async function unresolvedHolderEvidence(
  expected: WorkerAssignmentRecord, inspect: (args: readonly string[]) => Promise<ChildResult>,
): Promise<Readonly<Record<string, string>>> {
  const evidence: Record<string, string> = { assignmentTaskId: expected.taskId, assignmentDispatchId: expected.bindingKey };
  let shown: Record<string, unknown> | null;
  try { shown = parsePlacementEnvelope(await inspect([
    'orchestration', 'worker-show', '--dispatch', expected.bindingKey, '--full', '--json',
  ])); } catch { shown = null; }
  if (!shown) return { ...evidence, missingWitness: 'native_worker_show_unreadable' };
  const dispatch = isRecord(shown.dispatch) ? shown.dispatch : null;
  if (!dispatch || providerText(dispatch.id) !== expected.bindingKey
    || providerText(dispatch.taskId) !== expected.taskId) {
    return { ...evidence, missingWitness: 'native_dispatch_identity_missing_or_foreign' };
  }
  evidence.dispatchState = providerText(dispatch.status);
  const observation = isRecord(shown.observation) ? shown.observation : null;
  if (!observation || typeof observation.exactWorker !== 'boolean' || !providerText(observation.status)) {
    return { ...evidence, missingWitness: 'native_worker_observation_malformed' };
  }
  evidence.observationStatus = providerText(observation.status);
  const terminal = isRecord(shown.terminal) ? shown.terminal : null;
  if (terminal && providerText(terminal.handle)) evidence.terminalHandle = providerText(terminal.handle);
  if (terminal && providerText(terminal.incarnationId)) evidence.terminalIncarnation = providerText(terminal.incarnationId);
  evidence.missingWitness = observation.exactWorker === true && observation.status === 'live'
    ? 'holder_live_no_replacement_authority' : 'exact_terminal_gone_or_retained_reuse_unproven';
  return evidence;
}

export type SupervisedWorkerIssueAttachResult =
  | { readonly ok: true; readonly reason: 'issue_metadata_attached'; readonly assignment: WorkerAssignment }
  | { readonly ok: false; readonly reason: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function nonEmpty(value: unknown): string {
  return String(value ?? '').trim();
}

function providerText(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function providerErrorMessage(error: unknown): string | undefined {
  const message = isRecord(error) ? providerText(error.message) : '';
  return message.length >= 1 && message.length <= 2048 ? message : undefined;
}

function providerNextSteps(error: unknown): readonly string[] | undefined {
  if (!isRecord(error) || !isRecord(error.data) || !Array.isArray(error.data.nextSteps)) return undefined;
  const steps = error.data.nextSteps
    .filter((step): step is string => typeof step === 'string')
    .map((step) => step.trim())
    .filter((step) => step.length >= 1 && step.length <= 512)
    .slice(0, 8);
  return steps.length > 0 ? steps : undefined;
}

function recoveryRequestIdField(
  data: Record<string, unknown>,
  name: 'orchestrationRequestId' | 'requestId',
): { readonly present: boolean; readonly value: string } | null {
  if (!Object.hasOwn(data, name)) return { present: false, value: '' };
  const value = providerText(data[name]);
  return value ? { present: true, value } : null;
}

function recoveryEvidence(error: unknown): SupervisedWorkerStartRecoveryEvidence | undefined {
  if (!isRecord(error) || !isRecord(error.data)) return undefined;
  const orchestrationRequestId = recoveryRequestIdField(error.data, 'orchestrationRequestId');
  const requestId = recoveryRequestIdField(error.data, 'requestId');
  if (!orchestrationRequestId || !requestId) return undefined;
  if (orchestrationRequestId.present && requestId.present
    && orchestrationRequestId.value !== requestId.value) return undefined;
  const exactRequestId = orchestrationRequestId.value || requestId.value;
  if (!exactRequestId) return undefined;
  const dispatchId = providerText(error.data.dispatchId);
  const recoveryCommand = providerText(error.data.recoveryCommand);
  return {
    requestId: exactRequestId,
    ...(dispatchId ? { dispatchId } : {}),
    ...(recoveryCommand ? { recoveryCommand } : {}),
  };
}

function residualResources(receipt: SupervisedWorkerStartReceipt): readonly unknown[] | undefined {
  if (Array.isArray(receipt.residualResources)) return receipt.residualResources;
  return Array.isArray(receipt.effects) ? receipt.effects : undefined;
}

function rejectedStart(
  reason: string,
  receipt?: SupervisedWorkerStartReceipt,
  errorCode?: string,
  recovery?: SupervisedWorkerStartRecoveryEvidence,
  cause?: WorkerAssignmentStoreTrustCause,
  providerMessage?: string,
  providerSteps?: readonly string[],
): SupervisedWorkerStartResult {
  const resources = receipt ? residualResources(receipt) : undefined;
  return {
    ok: false,
    reason,
    ...(cause ? { cause } : {}),
    ...(errorCode ? { errorCode } : {}),
    ...(providerMessage ? { errorMessage: providerMessage } : {}),
    ...(providerSteps && providerSteps.length > 0 ? { nextSteps: providerSteps } : {}),
    ...(recovery ? { recovery } : {}),
    ...(receipt ? { receipt } : {}),
    ...(resources ? { residualResources: resources } : {}),
  };
}

function exactOption(args: readonly string[], name: string): string | null {
  const indexes = args
    .map((arg, index) => arg === name ? index : -1)
    .filter((index) => index >= 0);
  if (indexes.length !== 1) return null;
  const value = String(args[indexes[0]! + 1] ?? '').trim();
  return value && !value.startsWith('--') ? value : null;
}

function providerOption(args: readonly string[], name: string): string | null {
  return exactOption(args, name);
}

function providerLaunchField(value: unknown, name: 'agent' | 'model' | 'effort'): string {
  return isRecord(value) ? providerText(value[name]) : '';
}

function validateProviderTopLevelReceipt(
  receipt: SupervisedWorkerStartReceipt,
  args: readonly string[],
): string | null {
  const worktree = isRecord(receipt.worktree) ? receipt.worktree : null;
  const terminal = isRecord(receipt.terminal) ? receipt.terminal
    : isRecord((receipt as Record<string, unknown>).agentTerminal)
      ? (receipt as Record<string, unknown>).agentTerminal as Record<string, unknown>
      : null;

  const effects = receipt.effects;
  if (!Array.isArray(effects)) return 'supervised_start_effect_witness_unavailable';
  const worktreeEffects = effects.filter((raw) => isRecord(raw)
    && providerText(raw.kind) === 'worktree'
    && (providerText(raw.action) === 'created' || providerText(raw.action) === 'created_top_level'));
  const terminalEffects = effects.filter((raw) => isRecord(raw)
    && providerText(raw.kind) === 'terminal' && providerText(raw.role) === 'agent'
    && (providerText(raw.action) === 'created'
      || providerText(raw.action) === 'created_agent_terminal'
      || providerText(raw.action) === 'reused_agent_terminal'));
  const dispatchInputEffects = effects.filter((raw) => isRecord(raw)
    && providerText(raw.kind) === 'dispatch_input'
    && providerText(raw.role) === 'agent'
    && providerText(raw.state) === 'accepted');
  const worktreeEffect = isRecord(worktreeEffects[0]) ? worktreeEffects[0] : null;
  const terminalEffect = isRecord(terminalEffects[0]) ? terminalEffects[0] : null;
  const dispatchInputEffect = isRecord(dispatchInputEffects[0]) ? dispatchInputEffects[0] : null;
  const worktreeId = providerText(worktree?.id) || providerText(worktreeEffect?.id);
  const worktreePath = providerText(worktree?.path) || worktreeId.split('::').slice(1).join('::').trim();
  const terminalHandle = providerText(terminal?.handle) || providerText(terminal?.id) || providerText(terminalEffect?.id);
  if (!worktreeId || !worktreePath || worktreeEffects.length !== 1) return 'supervised_start_provider_placement_missing';
  if (providerText(worktreeEffect?.id) !== worktreeId) return 'supervised_start_provider_worktree_mismatch';
  if (!terminalHandle || terminalEffects.length !== 1) return 'supervised_start_provider_placement_missing';
  if (providerText(terminalEffect?.id) !== terminalHandle) return 'supervised_start_provider_terminal_mismatch';
  if (dispatchInputEffects.length !== 1) return 'supervised_start_provider_dispatch_input_missing';
  if (providerText(dispatchInputEffect?.id) !== terminalHandle) return 'supervised_start_provider_dispatch_input_mismatch';

  const worktreeSelector = providerOption(args, '--worktree');
  const repository = providerOption(args, '--repo');
  const name = providerOption(args, '--name');
  const agent = providerOption(args, '--agent');
  const model = providerOption(args, '--model');
  const setupRequest = providerOption(args, '--setup');
  if (worktreeSelector !== 'new-top-level' || !repository?.startsWith('id:')
    || !name || agent !== 'cursor' || !model || args.includes('--effort') || setupRequest !== 'run') {
    return 'supervised_start_provider_request_invalid';
  }

  const setup = isRecord(receipt.setup) ? receipt.setup : null;
  const setupState = providerText(setup?.state);
  const setupRequested = providerText(setup?.requested);
  if (setupRequested !== 'run' || !['running', 'succeeded', 'not_configured'].includes(setupState)) {
    return 'supervised_start_provider_setup_invalid';
  }

  const launch = isRecord(receipt.launch) ? receipt.launch : null;
  const requested = launch && isRecord(launch.requested) ? launch.requested : null;
  const effective = launch && isRecord(launch.effective) ? launch.effective : null;
  if (!requested || !effective
    || providerLaunchField(requested, 'agent') !== agent
    || providerLaunchField(requested, 'model') !== model
    || providerLaunchField(requested, 'effort')
    || providerLaunchField(effective, 'agent') !== agent
    || providerLaunchField(effective, 'model') !== model
    || providerLaunchField(effective, 'effort')) {
    return 'supervised_start_provider_launch_mismatch';
  }
  return null;
}

function expectedCurrentForPublish(
  current: WorkerAssignment | null,
): WorkerAssignmentExpectation | undefined {
  return current
    ? { assignmentId: current.assignmentId, generation: current.generation }
    : undefined;
}

async function stopDelegatedImplementationPredecessor(input: {
  readonly file: string;
  readonly expected: WorkerAssignment;
  readonly adapter: RuntimeAdapter;
  readonly cwd?: string;
}): Promise<string | null> {
  const fenced = await withCurrentWorkerAssignmentFence(input.file, input.expected, async () => {
    const target = resolveCurrentWorkerAssignmentTarget({
      file: input.file,
      expected: input.expected,
      adapter: input.adapter,
    });
    if (target.status === 'gone') return null;
    if (target.status !== 'resolved') return `predecessor_${target.status}`;

    const callOptions = input.cwd ? { cwd: input.cwd } : undefined;
    const stopped = input.adapter.stopWorker(target.worker.identity, callOptions);
    if (stopped.status !== 'ok') return `predecessor_stop_${stopped.reason}`;
    const readback = input.adapter.findWorker(target.worker.identity, callOptions);
    if (readback.status !== 'ok') return `predecessor_stop_readback_${readback.reason}`;
    return readback.value === null ? null : 'predecessor_stop_readback_still_live';
  });
  if (!fenced.ok) return fenced.reason;
  return fenced.value;
}

function residualDiagnostic(input: {
  readonly taskId: string;
  readonly dispatchId: string;
  readonly current: WorkerAssignment | null;
  readonly publicationReason: 'assignment_stale' | 'assignment_store_busy';
  readonly receipt: SupervisedWorkerStartReceipt;
}): SupervisedWorkerStartResidual {
  const resources = residualResources(input.receipt);
  return {
    authority: 'non_authoritative',
    disposition: 'operator_manual',
    taskId: input.taskId,
    dispatchId: input.dispatchId,
    expectedCurrent: input.current
      ? {
          kind: 'exact',
          assignmentId: input.current.assignmentId,
          generation: input.current.generation,
        }
      : { kind: 'none' },
    publicationReason: input.publicationReason,
    ...(resources ? { residualResources: resources } : {}),
  };
}

function parsePlacementEnvelope(execution: ChildResult): Record<string, unknown> | null {
  if (!execution.ok || !execution.stdout.trim()) return null;
  try {
    const parsed: unknown = JSON.parse(execution.stdout);
    if (!isRecord(parsed) || parsed.ok !== true || !isRecord(parsed.result)) return null;
    return parsed.result;
  } catch {
    return null;
  }
}


/**
 * Native Orca evidence complements an adapter-unresolved post-reboot worker;
 * it does not turn a failed adapter call or an old terminal handle into absence.
 * Both queries are exact. Replacement rechecks them under the assignment
 * fence; pre-start worktree reuse treats the same read as provisional evidence.
 */
export async function readTerminalGoneDispatch(
  expected: WorkerAssignmentRecord,
  inspect: (args: readonly string[]) => Promise<ChildResult>,
): Promise<TerminalGoneAssignmentEvidence | null> {
  if (expected.kind !== 'local' || expected.provider !== 'orca') return null;
  const selected = parsePlacementEnvelope(await inspect([
    'orchestration', 'dispatch-show', '--task', expected.taskId, '--full', '--json',
  ]));
  const nativeDispatch = isRecord(selected?.dispatch) ? selected.dispatch : null;
  const status = providerText(nativeDispatch?.status).toLowerCase();
  if (providerText(nativeDispatch?.id) !== expected.bindingKey
    || (nativeDispatch?.taskId !== undefined && nativeDispatch.taskId !== expected.taskId)
    || !['failed', 'abandoned', 'cancelled', 'done', 'completed'].includes(status)) return null;

  const shown = parsePlacementEnvelope(await inspect([
    'orchestration', 'worker-show', '--dispatch', expected.bindingKey, '--full', '--json',
  ]));
  const dispatch = isRecord(shown?.dispatch) ? shown.dispatch : null;
  const worker = isRecord(shown?.worker) ? shown.worker : null;
  const observation = isRecord(shown?.observation) ? shown.observation : null;
  const resource = isRecord(shown?.terminalResource) ? shown.terminalResource : null;
  // worker-show is selected by an exact --dispatch argument; some supported
  // producer envelopes omit dispatch.id. A contradictory id must still refuse.
  const observedId = providerText(dispatch?.id);
  const workerTerminalId = providerText(worker?.agent_terminal_handle);
  const resourceTerminalId = providerText(resource?.terminalHandle);
  const workerWorktreeId = providerText(worker?.worktree_id);
  const resourceWorktreeId = providerText(resource?.worktreeId);
  const terminal = isRecord(shown?.terminal) ? shown.terminal : null;
  const terminalHandle = providerText(terminal?.handle);
  const missingTerminal = observation?.exactWorker === false
    && ['missing', 'terminal_missing'].includes(providerText(observation?.status).toLowerCase())
    && shown?.terminal === null;
  const exitedOrphanedTerminal = observation?.exactWorker === true
    && providerText(observation?.status) === 'exited'
    && terminal?.orphaned === true
    && Boolean(terminalHandle)
    && Boolean(workerTerminalId || resourceTerminalId)
    && (!workerTerminalId || terminalHandle === workerTerminalId)
    && (!resourceTerminalId || terminalHandle === resourceTerminalId);
  if ((observedId && observedId !== expected.bindingKey)
    || (dispatch?.taskId !== undefined && dispatch.taskId !== expected.taskId)
    || providerText(dispatch?.status).toLowerCase() !== status
    || (!missingTerminal && !exitedOrphanedTerminal)
    || (shown?.worker !== null && shown?.worker !== undefined && !isRecord(shown.worker))
    || (shown?.terminalResource !== null && shown?.terminalResource !== undefined && !isRecord(shown.terminalResource))
    || (workerTerminalId && resourceTerminalId && workerTerminalId !== resourceTerminalId)
    || (workerWorktreeId && resourceWorktreeId && workerWorktreeId !== resourceWorktreeId)
    || (resource !== null && (
      providerText(resource.originDispatchId) !== expected.bindingKey
      || providerText(resource.ownerDispatchId) !== expected.bindingKey
    ))) return null;

  const priorTerminalId = workerTerminalId || resourceTerminalId || (exitedOrphanedTerminal ? terminalHandle : '');
  const worktreeId = workerWorktreeId || resourceWorktreeId;
  return {
    taskId: expected.taskId,
    dispatchId: expected.bindingKey,
    dispatchState: status as TerminalGoneAssignmentEvidence['dispatchState'],
    ...(priorTerminalId ? { priorTerminalId } : {}),
    ...(worktreeId ? { worktreeId } : {}),
    workerAbsent: true,
  };
}

async function resolveCanonicalTerminalHandle(
  selector: string,
  inspect: (args: readonly string[]) => Promise<ChildResult>,
): Promise<string | null> {
  const execution = await inspect(['terminal', 'show', '--terminal', selector, '--json']);
  const parsed = parsePlacementEnvelope(execution);
  const terminal = parsed && isRecord(parsed.terminal) ? parsed.terminal : null;
  const handle = nonEmpty(terminal?.handle);
  return handle || null;
}

async function resolvePlacementWitness(input: {
  readonly terminalSelector: string;
  readonly worktreeSelector: string;
  readonly inspect: (args: readonly string[]) => Promise<ChildResult>;
}): Promise<{ readonly ok: true; readonly witness: OrcaPlacementWitness } | { readonly ok: false; readonly reason: string }> {
  const terminalExecution = await input.inspect([
    'terminal', 'show', '--terminal', input.terminalSelector, '--json',
  ]);
  const terminalResult = parsePlacementEnvelope(terminalExecution);
  const terminal = terminalResult && isRecord(terminalResult.terminal) ? terminalResult.terminal : null;
  const terminalHandle = nonEmpty(terminal?.handle);
  const terminalWorktreeId = nonEmpty(terminal?.worktreeId);
  if (!terminalHandle || !terminalWorktreeId) {
    return { ok: false, reason: 'supervised_start_terminal_witness_unavailable' };
  }

  const worktreeExecution = await input.inspect([
    'worktree', 'show', '--worktree', input.worktreeSelector, '--json',
  ]);
  const worktreeResult = parsePlacementEnvelope(worktreeExecution);
  const worktree = worktreeResult && isRecord(worktreeResult.worktree) ? worktreeResult.worktree : null;
  const worktreeId = nonEmpty(worktree?.id);
  if (!worktreeId) {
    return { ok: false, reason: 'supervised_start_worktree_witness_unavailable' };
  }
  if (terminalWorktreeId !== worktreeId) {
    return { ok: false, reason: 'supervised_start_terminal_worktree_mismatch' };
  }
  return { ok: true, witness: { terminalHandle, worktreeId } };
}

function validateReceiptPlacement(
  receipt: SupervisedWorkerStartReceipt,
  witness: OrcaPlacementWitness,
): string | null {
  if (!Array.isArray(receipt.effects)) return 'supervised_start_effect_witness_unavailable';
  let worktreeSeen = false;
  let agentTerminalSeen = false;
  for (const raw of receipt.effects) {
    if (!isRecord(raw)) continue;
    const kind = nonEmpty(raw.kind);
    const role = nonEmpty(raw.role);
    const action = nonEmpty(raw.action);
    const id = nonEmpty(raw.id);
    if (kind === 'worktree') {
      if (!id) return 'supervised_start_worktree_witness_unavailable';
      worktreeSeen = true;
      if (id !== witness.worktreeId) return 'supervised_start_worktree_mismatch';
      if (action !== 'reused') return 'supervised_start_worktree_action_mismatch';
      continue;
    }
    if (kind === 'terminal' && role === 'agent') {
      if (!id) return 'supervised_start_terminal_witness_unavailable';
      agentTerminalSeen = true;
      if (id !== witness.terminalHandle) return 'supervised_start_terminal_mismatch';
      if (action !== 'reused' && action !== 'reused_agent_terminal') {
        return 'supervised_start_terminal_action_mismatch';
      }
      continue;
    }
    if (kind === 'dispatch_input' && role === 'agent' && raw.id !== undefined) {
      if (!id || id !== witness.terminalHandle) return 'supervised_start_dispatch_terminal_mismatch';
    }
  }
  if (!worktreeSeen) return 'supervised_start_worktree_witness_unavailable';
  if (!agentTerminalSeen) return 'supervised_start_terminal_witness_unavailable';
  return null;
}

/** Provider retry must reuse the same actual native workspace, not fresh top-level setup. */
async function validateProviderRetryReceipt(
  receipt: SupervisedWorkerStartReceipt, worktreeId: string, path: string,
  inspect: (args: readonly string[]) => Promise<ChildResult>,
): Promise<string | null> {
  if (!isAbsolute(path) || !Array.isArray(receipt.effects)) return 'supervised_start_retry_placement_unverified';
  const effects = receipt.effects.filter(isRecord);
  const trees = effects.filter(effect => effect.kind === 'worktree');
  const terminals = effects.filter(effect => effect.kind === 'terminal' && effect.role === 'agent');
  const inputs = effects.filter(effect => effect.kind === 'dispatch_input' && effect.role === 'agent');
  const handle = nonEmpty(terminals[0]?.id);
  if (trees.length !== 1 || trees[0]?.action !== 'reused' || trees[0]?.id !== worktreeId
    || terminals.length !== 1 || !handle || !['created', 'created_agent_terminal', 'reused_agent_terminal'].includes(nonEmpty(terminals[0]?.action))
    || inputs.length !== 1 || inputs[0]?.id !== handle || inputs[0]?.state !== 'accepted') {
    return 'supervised_start_retry_placement_unverified';
  }
  const tree = parsePlacementEnvelope(await inspect(['worktree', 'show', '--worktree', `id:${worktreeId}`, '--json']));
  const observedTree = isRecord(tree?.worktree) ? tree.worktree : null;
  if (observedTree?.id !== worktreeId || !isAbsolute(nonEmpty(observedTree.path))
    || resolve(nonEmpty(observedTree.path)) !== resolve(path)) return 'supervised_start_retry_placement_unverified';
  const selected = parsePlacementEnvelope(await inspect(['orchestration', 'dispatch-show', '--task', receipt.taskId!, '--full', '--json']));
  const dispatch = isRecord(selected?.dispatch) ? selected.dispatch : null;
  const shown = parsePlacementEnvelope(await inspect(['orchestration', 'worker-show', '--dispatch', receipt.dispatchId!, '--full', '--json']));
  const observed = isRecord(shown?.observation) ? shown.observation : null;
  const terminal = isRecord(shown?.terminal) ? shown.terminal : null;
  const worker = isRecord(shown?.worker) ? shown.worker : null;
  const shownDispatch = isRecord(shown?.dispatch) ? shown.dispatch : null;
  if (!dispatch || dispatch.id !== receipt.dispatchId || (dispatch.taskId ?? dispatch.task_id) !== receipt.taskId
    || !shownDispatch || shownDispatch.id !== receipt.dispatchId || (shownDispatch.taskId ?? shownDispatch.task_id) !== receipt.taskId
    || observed?.exactWorker !== true || !['live', 'running'].includes(nonEmpty(observed.status))
    || terminal?.handle !== handle || !nonEmpty(terminal.incarnationId) || terminal.worktreePath !== path
    || worker?.worktree_id !== worktreeId || worker.agent_terminal_handle !== handle
    || ownedPredecessorRoute(worker, shown?.terminalResource, receipt.dispatchId!) !== 'provider_new_top_level') {
    return 'supervised_start_retry_binding_unverified';
  }
  return null;
}

export async function runSupervisedWorkerStart(input: {
  readonly mode?: WorkerStartMode;
  readonly issueNumber?: number;
  readonly repository: string;
  readonly projectId?: string;
  readonly role?: WorkerAssignmentRole | string;
  readonly delegatedIntegration?: DelegatedIntegrationMarker;
  readonly launchIntent?: WorkerLaunchIntent;
  readonly retryPredecessor?: { readonly dispatchId: string; readonly worktreeId: string };
  readonly orcaArgs: readonly string[];
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly adapter?: RuntimeAdapter;
  readonly execute?: (args: readonly string[]) => Promise<ChildResult>;
  readonly inspect?: (args: readonly string[]) => Promise<ChildResult>;
}): Promise<SupervisedWorkerStartResult> {
  const notSent = input.launchIntent ? { nativeStartOutcome: 'not_sent' as const } : {};
  const repository = input.repository.trim().toLowerCase();
  const role = parseWorkerAssignmentRole(input.role);
  const delegatedIntegration = input.delegatedIntegration === undefined
    ? undefined
    : parseDelegatedIntegrationMarker(input.delegatedIntegration);
  const mode = input.mode ?? 'exact_terminal_worktree';
  if (mode !== 'exact_terminal_worktree' && mode !== 'provider_new_top_level') {
    return { ok: false, ...notSent, reason: 'supervised_start_mode_invalid' };
  }
  if (!repository
    || (input.issueNumber !== undefined
      && (!Number.isInteger(input.issueNumber) || input.issueNumber <= 0))
    || (input.delegatedIntegration !== undefined && !delegatedIntegration)
    || (delegatedIntegration && (input.issueNumber === undefined || role !== 'worker'))) {
    return { ok: false, ...notSent, reason: 'supervised_start_input_invalid' };
  }
  if (!role) {
    return { ok: false, ...notSent, reason: 'assignment_role_invalid' };
  }
  const args = [...input.orcaArgs];
  if (args.length === 0 || args[0] !== '--task' || !String(args[1] ?? '').trim()) {
    return { ok: false, ...notSent, reason: 'supervised_start_task_must_be_first' };
  }
  const requestedTaskId = String(args[1]).trim();
  const terminal = exactOption(args, '--terminal');
  const worktree = exactOption(args, '--worktree');
  const retry = input.retryPredecessor;
  const providerRetry = Boolean(retry && mode === 'provider_new_top_level');
  const retryArgs = retry ? ['--task', requestedTaskId, '--retry-of', retry.dispatchId,
    ...(providerRetry ? [] : ['--terminal', terminal ?? ''])] : [];
  if (retry && (!input.launchIntent || delegatedIntegration || !retry.worktreeId
    || (!providerRetry && !terminal)
    || args.filter(arg => arg !== '--full' && arg !== '--json').join('\0') !== retryArgs.join('\0'))) {
    return { ok: false, ...notSent, reason: 'supervised_start_retry_identity_invalid' };
  }
  if (!retry && args.includes('--retry-of')) return { ok: false, ...notSent, reason: 'supervised_start_retry_identity_invalid' };
  if (mode === 'exact_terminal_worktree' && (!terminal || (!worktree && !retry))) {
    return { ok: false, ...notSent, reason: 'supervised_start_exact_terminal_worktree_required' };
  }
  if (mode === 'provider_new_top_level' && !providerRetry
    && (terminal || worktree !== 'new-top-level'
      || !providerOption(args, '--repo')?.startsWith('id:')
      || !providerOption(args, '--name')
      || providerOption(args, '--agent') !== 'cursor'
      || !providerOption(args, '--model')
      || args.includes('--effort')
      || providerOption(args, '--setup') !== 'run')) {
    return { ok: false, ...notSent, reason: 'supervised_start_provider_request_invalid' };
  }
  // Atomic provider worker-start can accept dispatch input while setup is still
  // running. There is no authoritative pre-input clean status on that route.
  // Split worktree setup, native setup completion, Git clean read, then use
  // exact_terminal_worktree instead; refuse before worker-start effects here.
  if (mode === 'provider_new_top_level' && !providerRetry) {
    return { ok: false, ...notSent, reason: 'supervised_start_provider_clean_witness_unavailable' };
  }

  const file = resolveWorkerAssignmentStorePath(input.projectId, input.env ?? process.env);
  if (existsSync(file)) {
    let raw: string;
    try { raw = readFileSync(file, 'utf8'); }
    catch {
      return { ok: false, ...notSent, reason: 'assignment_store_untrusted', cause: 'json_invalid' };
    }
    const inspected = inspectWorkerAssignmentStore(raw);
    if (!inspected.ok) {
      return { ok: false, ...notSent, reason: 'assignment_store_untrusted', cause: inspected.cause };
    }
    const intent = input.issueNumber === undefined ? undefined : inspected.store.launchIntents?.[String(input.issueNumber)];
    if (intent && !input.launchIntent) return { ok: false, ...notSent, reason: 'assignment_store_busy' };
  }
  const claimCurrent = () => !input.launchIntent || (input.launchIntent.taskId === requestedTaskId
    && input.launchIntent.issueNumber === input.issueNumber && input.launchIntent.repository === repository
    && input.launchIntent.projectId === input.projectId && input.launchIntent.role === role
    && workerLaunchIntentStillCurrent(file, input.launchIntent));
  if (!claimCurrent()) return { ok: false, ...notSent, reason: 'assignment_stale' };
  const expectedCurrent = input.issueNumber === undefined
    ? null
    : currentWorkerAssignment(file, input.issueNumber);
  if (expectedCurrent?.repository !== undefined && expectedCurrent.repository !== repository) {
    return { ok: false, ...notSent, reason: 'assignment_stale' };
  }
  const sameCurrentDelegatedIntegration = Boolean(
    delegatedIntegration
    && expectedCurrent?.role === 'worker'
    && expectedCurrent.taskId === requestedTaskId
    && sameDelegatedIntegrationMarker(
      expectedCurrent.delegatedIntegration,
      delegatedIntegration,
    )
  );
  const exactImplementationPredecessor = Boolean(
    delegatedIntegration
    && expectedCurrent?.role === 'worker'
    && expectedCurrent.taskId === requestedTaskId
    && !expectedCurrent.delegatedIntegration
    && expectedCurrent.assignmentId === delegatedIntegration.predecessorAssignmentId
    && expectedCurrent.generation === delegatedIntegration.predecessorGeneration
  );
  if (delegatedIntegration
    && !sameCurrentDelegatedIntegration
    && !exactImplementationPredecessor) {
    return { ok: false, ...notSent, reason: 'delegated_integration_predecessor_mismatch' };
  }
  if (expectedCurrent && expectedCurrent.taskId !== requestedTaskId && expectedCurrent.kind !== 'local') {
    return { ok: false, ...notSent, reason: 'assignment_stale' };
  }
  const inspect = input.inspect ?? (async (inspectArgs) => {
    const result = await runProcess({
      command: 'orca',
      args: [...inspectArgs],
      cwd: input.cwd ?? process.cwd(),
      env: input.env,
      inheritParentEnv: true,
      allowEmptyStdout: false,
      timeoutMs: 15_000,
    });
    return { ok: result.ok, stdout: result.stdout, stderr: result.stderr || result.error };
  });

  if (retry) {
    const prior = input.launchIntent?.providerRetry;
    const placement = input.launchIntent?.startPlacement;
    if (!expectedCurrent || (providerRetry
      ? prior?.dispatchId !== retry.dispatchId || prior.assignmentId !== expectedCurrent.assignmentId
        || prior.generation !== expectedCurrent.generation || prior.worktreeId !== retry.worktreeId
      : placement?.retryOf !== retry.dispatchId || placement.retryAssignmentId !== expectedCurrent.assignmentId
        || placement.retryAssignmentGeneration !== expectedCurrent.generation
        || placement.terminalId !== terminal || placement.worktreeSelector !== `id:${retry.worktreeId}`)
      || expectedCurrent.taskId !== requestedTaskId || expectedCurrent.bindingKey !== retry.dispatchId
      || expectedCurrent.projectId !== input.projectId || expectedCurrent.role !== role || expectedCurrent.kind !== 'local') {
      return { ok: false, ...notSent, reason: 'assignment_stale' };
    }
    const shown = parsePlacementEnvelope(await inspect(['orchestration', 'worker-show', '--dispatch', retry.dispatchId, '--full', '--json']));
    if (ownedPredecessorRoute(shown?.worker, shown?.terminalResource, retry.dispatchId) !== mode) {
      return { ok: false, ...notSent, reason: 'supervised_start_retry_route_unproven' };
    }
    const gone = await readTerminalGoneDispatch(expectedCurrent, inspect);
    if (!gone?.workerAbsent || gone.worktreeId !== retry.worktreeId || !['failed', 'abandoned', 'cancelled'].includes(gone.dispatchState)) {
      return { ok: false, ...notSent, reason: 'supervised_start_retry_predecessor_unproven' };
    }
  }
  let admittedTerminalId = '';
  if (expectedCurrent?.kind === 'local') {
    let adapter = input.adapter;
    if (!adapter) {
      try {
        const env = input.env ?? process.env;
        adapter = await selectRuntimeAdapter(
          { env },
          { cwd: input.cwd ?? process.cwd(), transport: { env } },
        );
      } catch {
        return { ok: false, ...notSent, reason: 'runtime_unavailable' };
      }
    }
    if (terminal && mode === 'exact_terminal_worktree') {
      admittedTerminalId = (await resolveCanonicalTerminalHandle(terminal, inspect)) ?? '';
      if (!admittedTerminalId) {
        // Keep the existing bounded second native read, never admit an unidentified destination.
        admittedTerminalId = (await resolveCanonicalTerminalHandle(terminal, inspect)) ?? '';
      }
      if (!admittedTerminalId) {
        return { ok: false, ...notSent, reason: 'supervised_start_terminal_witness_unavailable' };
      }
    }
    const selectedAdapter = adapter;
    const observeReplacement = () => admitCurrentWorkerAssignmentReplacement({
      file,
      expected: expectedCurrent,
      adapter: selectedAdapter,
      expectedWorktreeId: retry?.worktreeId,
      ...(mode === 'exact_terminal_worktree' || providerRetry
        ? { proveTerminalGone: (expected: WorkerAssignmentRecord) => readTerminalGoneDispatch(expected, inspect) }
        : {}),
      ...(admittedTerminalId
        ? { requestedTerminalId: admittedTerminalId, env: input.env ?? process.env }
        : {}),
    });
    let admission = await observeReplacement();
    // The shared S2 fence remains a single attempt. Only the owner-bearing
    // launch path reobserves a pre-action busy refusal, with the store's
    // existing ten-attempt / 200ms linear-backoff budget.
    if (input.launchIntent) {
      for (let attempt = 1; admission.status === 'assignment_store_busy' && attempt < 10; attempt++) {
        await new Promise<void>((resolve) => setTimeout(resolve, 200 * attempt));
        if (!claimCurrent()) return { ok: false, ...notSent, reason: 'assignment_stale' };
        admission = await observeReplacement();
      }
    }
    if (admission.status !== 'replaceable') {
      if (sameCurrentDelegatedIntegration && expectedCurrent && admission.status === 'skipped_live') {
        return {
          ok: true,
          reason: 'delegated_integration_assignment_reused',
          assignment: expectedCurrent,
        };
      }
      if (delegatedIntegration
        && exactImplementationPredecessor
        && expectedCurrent
        && admission.status === 'skipped_live') {
        const stopFailure = await stopDelegatedImplementationPredecessor({
          file,
          expected: expectedCurrent,
          adapter,
          cwd: input.cwd,
        });
        if (stopFailure) {
          return {
            ok: false, ...notSent,
            reason: 'delegated_integration_predecessor_shutdown_failed',
            errorMessage: stopFailure,
          };
        }
      } else {
        const admissionEvidence = admission.status === 'target_unresolved' && !admission.reason && expectedCurrent
          ? await unresolvedHolderEvidence(expectedCurrent, inspect) : undefined;
        return {
          ok: false, ...notSent,
          reason: admission.status,
          ...(admission.status === 'target_unresolved'
            ? { errorMessage: admission.reason?.trim() || admissionEvidence?.missingWitness || 'assignment_native_witness_missing',
              ...(admissionEvidence ? { admissionEvidence } : {}),
              ...(admissionEvidence?.missingWitness === 'holder_live_no_replacement_authority'
                ? { nextAction: { note: sequentialHandoffNote(admissionEvidence) } } : {}) }
            : {}),
        };
      }
    }
  }

  const placement = mode === 'exact_terminal_worktree'
    ? await resolvePlacementWitness({
      terminalSelector: terminal!,
      worktreeSelector: retry ? `id:${retry.worktreeId}` : worktree!,
      inspect,
    })
    : { ok: true as const, witness: undefined };
  if (!placement.ok) return { ok: false, ...notSent, reason: placement.reason };
  if (admittedTerminalId && placement.witness?.terminalHandle !== admittedTerminalId) {
    return { ok: false, ...notSent, reason: 'supervised_start_terminal_witness_changed' };
  }

  if (!args.includes('--full')) args.push('--full');
  if (!args.includes('--json')) args.push('--json');
  const execute = input.execute ?? (async (workerArgs) => {
    const result = await runProcess({
      command: 'orca',
      args: ['orchestration', 'worker-start', ...workerArgs],
      cwd: input.cwd ?? process.cwd(),
      env: input.env,
      inheritParentEnv: true,
      allowEmptyStdout: false,
      timeoutMs: 120_000,
    });
    return { ok: result.ok, stdout: result.stdout, stderr: result.stderr || result.error };
  });
  if (!claimCurrent()) return { ok: false, ...notSent, reason: 'assignment_stale' };
  const execution = await execute(args);
  let envelope: OrcaWorkerStartEnvelope;
  try {
    const parsed: unknown = JSON.parse(execution.stdout);
    if (!isRecord(parsed)) {
      return rejectedStart('supervised_start_receipt_invalid');
    }
    const errorRecord = isRecord(parsed.error) ? parsed.error : null;
    const errorCode = nonEmpty(errorRecord?.code);
    const errorMessage = providerErrorMessage(errorRecord);
    const nextSteps = providerNextSteps(errorRecord);
    const recovery = recoveryEvidence(errorRecord);
    if (!isRecord(parsed.result)) {
      const refusal = errorCode
        ? rejectedStart('supervised_start_envelope_error', undefined, errorCode, recovery, undefined, errorMessage, nextSteps)
        : rejectedStart('supervised_start_receipt_invalid');
      // Only explicit pre-action rejection codes with no effect or request evidence.
      // Transport failures, unknown codes and ambiguous recovery metadata stay pending.
      const definiteRefusal = input.launchIntent && parsed.ok === false && parsed.result == null
        && ['task_not_startable', 'agent_unconfigured'].includes(errorCode)
        && errorRecord && (errorRecord.data === undefined || errorRecord.data === null)
        && !recovery && !['requestId', 'orchestrationRequestId', 'dispatchId', 'effects', 'residualResources']
          .some(key => Object.hasOwn(parsed, key) || Object.hasOwn(errorRecord, key));
      return definiteRefusal ? { ...refusal, nativeStartOutcome: 'refused' } : refusal;
    }
    envelope = parsed as OrcaWorkerStartEnvelope;
  } catch {
    return rejectedStart('supervised_start_receipt_invalid');
  }
  const receipt = envelope.result as SupervisedWorkerStartReceipt;
  const errorCode = nonEmpty(envelope.error?.code);
  const errorMessage = providerErrorMessage(envelope.error);
  const nextSteps = providerNextSteps(envelope.error);
  const recovery = recoveryEvidence(envelope.error);
  if (envelope.ok !== true) {
    return rejectedStart('supervised_start_envelope_not_ok', receipt, errorCode || undefined, recovery, undefined, errorMessage, nextSteps);
  }
  if (!execution.ok || receipt.state !== 'ready') {
    return rejectedStart(`supervised_start_${receipt.state || 'failed'}`, receipt, errorCode || undefined, recovery, undefined, errorMessage, nextSteps);
  }
  const taskId = String(receipt.taskId ?? '').trim();
  const dispatchId = String(receipt.dispatchId ?? '').trim();
  if (!taskId || !dispatchId) {
    return rejectedStart('supervised_start_identity_missing', receipt);
  }
  if (retry && dispatchId === retry.dispatchId) return rejectedStart('supervised_start_retry_dispatch_unchanged', receipt);
  if (taskId !== requestedTaskId) {
    return rejectedStart('supervised_start_task_mismatch', receipt);
  }
  const placementReason = mode === 'exact_terminal_worktree'
    ? validateReceiptPlacement(receipt, placement.witness!)
    : providerRetry && retry ? await validateProviderRetryReceipt(receipt, retry.worktreeId, input.launchIntent!.worktreePath!, inspect)
      : validateProviderTopLevelReceipt(receipt, args);
  if (placementReason) return rejectedStart(placementReason, receipt);

  const publishBase = {
    file,
    projectId: input.projectId,
    repository,
    taskId,
    kind: 'local' as const,
    provider: 'orca',
    bindingKey: dispatchId,
    expectedCurrent: expectedCurrentForPublish(expectedCurrent),
    role,
    ...(delegatedIntegration ? { delegatedIntegration } : {}),
    ...(input.launchIntent ? { launchIntent: input.launchIntent } : {}),
  };
  const published = input.issueNumber === undefined
    ? await publishCurrentWorkerAssignment(publishBase)
    : await publishCurrentWorkerAssignment({ ...publishBase, issueNumber: input.issueNumber });
  if (!published.ok) {
    if (published.reason === 'assignment_stale' || published.reason === 'assignment_store_busy') {
      const resources = residualResources(receipt);
      return {
        ok: false,
        reason: published.reason,
        receipt,
        ...(resources ? { residualResources: resources } : {}),
        residual: residualDiagnostic({
          taskId,
          dispatchId,
          current: expectedCurrent,
          publicationReason: published.reason,
          receipt,
        }),
      };
    }
    return rejectedStart(published.reason, receipt, undefined, undefined, published.cause);
  }
  return { ok: true, reason: 'ready_and_assignment_bound', receipt, assignment: published.assignment };
}

/** Read-only fresh-instance external-terminal stop admission (Issue #2754 AC6).
 * This entrypoint deliberately has no stop effect without observed native
 * generation-bound close AND same-Dispatch abandon capabilities. In particular,
 * RuntimeAdapter.stopWorker is owned-instance/handle-only and is not AC6 proof.
 */
export interface ExternalTerminalStopInput {
  readonly repository: string;
  readonly projectId?: string;
  readonly issueNumber: number;
  readonly role: WorkerAssignmentRole;
  readonly runId: string;
  readonly taskId: string;
  readonly dispatchId: string;
  readonly assignmentId: string;
  readonly assignmentGeneration: number;
  readonly worktreeId: string;
  readonly worktreePath: string;
  readonly terminalHandle: string;
  readonly terminalGeneration: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly cwd?: string;
  readonly adapter?: RuntimeAdapter;
  readonly inspect?: (args: readonly string[]) => Promise<ChildResult>;
}

export interface ExternalTerminalStopResult {
  readonly ok: false;
  readonly status: 'unsupported' | 'stop_unknown';
  readonly reason: string;
  readonly nextAction: string;
}

export async function inspectExternalTerminalStop(
  input: ExternalTerminalStopInput,
): Promise<ExternalTerminalStopResult> {
  const recovery = 'inspect the exact orca orchestration run-show/task-list/dispatch-show/worker-show, worktree show and terminal show; use a supported generation-safe exact terminal close and same-Dispatch abandon only when installed native capabilities prove both, read back both states, then have the coordinator/operator reconcile and retry';
  const unknown = (reason: string): ExternalTerminalStopResult => ({
    ok: false, status: 'stop_unknown', reason, nextAction: recovery,
  });
  const expectedPath = input.worktreePath.trim();
  if (!input.repository.trim() || !Number.isSafeInteger(input.issueNumber) || input.issueNumber <= 0
    || !['worker', 'orchestrator'].includes(input.role)
    || !input.runId.trim() || !input.taskId.trim() || !input.dispatchId.trim()
    || !input.assignmentId.trim() || !Number.isSafeInteger(input.assignmentGeneration)
    || input.assignmentGeneration <= 0 || !input.worktreeId.trim()
    || !isAbsolute(expectedPath) || !input.terminalHandle.trim() || !input.terminalGeneration.trim()) {
    return unknown('external_stop_input_invalid');
  }
  const file = resolveWorkerAssignmentStorePath(input.projectId, input.env ?? process.env);
  if (existsSync(file)) {
    let raw: string;
    try { raw = readFileSync(file, 'utf8'); }
    catch { return unknown('external_stop_assignment_store_unreadable'); }
    if (!inspectWorkerAssignmentStore(raw).ok) return unknown('external_stop_assignment_store_untrusted');
  }
  const assigned = currentWorkerAssignment(file, input.issueNumber);
  if (!assigned || assigned.repository !== input.repository.trim().toLowerCase()
    || assigned.kind !== 'local' || assigned.provider !== 'orca'
    || assigned.role !== input.role || assigned.taskId !== input.taskId
    || assigned.bindingKey !== input.dispatchId || assigned.assignmentId !== input.assignmentId
    || assigned.generation !== input.assignmentGeneration) return unknown('external_stop_assignment_stale');

  const inspect = input.inspect ?? (async (args: readonly string[]) => {
    const result = await runProcess({
      command: 'orca', args: [...args], cwd: input.cwd ?? process.cwd(), env: input.env,
      inheritParentEnv: true, allowEmptyStdout: false, timeoutMs: 15_000,
    });
    return { ok: result.ok, stdout: result.stdout, stderr: result.stderr || result.error };
  });
  const read = async (args: readonly string[]): Promise<Record<string, unknown> | null> =>
    parsePlacementEnvelope(await inspect(args));

  const run = await read(['orchestration', 'run-show', '--id', input.runId, '--full', '--json']);
  if (!isRecord(run?.run) || providerText(run.run.id) !== input.runId) return unknown('external_stop_run_unproven');
  const list = await read(['orchestration', 'task-list', '--run', input.runId, '--full', '--json']);
  const listRun = isRecord(list?.run) ? providerText(list.run.id) : providerText(list?.runId);
  const tasks = Array.isArray(list?.tasks) ? list.tasks : [];
  if (!list || (listRun && listRun !== input.runId)
    || tasks.filter((t) => isRecord(t) && providerText(t.id) === input.taskId).length !== 1) {
    return unknown('external_stop_task_run_membership_unproven');
  }
  const selected = await read(['orchestration', 'dispatch-show', '--task', input.taskId, '--full', '--json']);
  const dispatch = isRecord(selected?.dispatch) ? selected.dispatch : null;
  if (!dispatch || providerText(dispatch.id) !== input.dispatchId
    || (providerText(dispatch.taskId) && providerText(dispatch.taskId) !== input.taskId)
    || (providerText(dispatch.run_id) && providerText(dispatch.run_id) !== input.runId)) {
    return unknown('external_stop_dispatch_unproven');
  }
  const shown = await read(['orchestration', 'worker-show', '--dispatch', input.dispatchId, '--full', '--json']);
  const worker = isRecord(shown?.worker) ? shown.worker : null;
  const resource = isRecord(shown?.terminalResource) ? shown.terminalResource : null;
  const terminal = isRecord(shown?.terminal) ? shown.terminal : null;
  const observation = isRecord(shown?.observation) ? shown.observation : null;
  const shownDispatch = isRecord(shown?.dispatch) ? shown.dispatch : null;
  if (!worker || !resource || !terminal || observation?.exactWorker !== true
    || (providerText(shownDispatch?.id) && providerText(shownDispatch?.id) !== input.dispatchId)
    || providerText(worker.agent_terminal_handle) !== input.terminalHandle
    || providerText(worker.worktree_id) !== input.worktreeId
    || providerText(resource.terminalHandle) !== input.terminalHandle
    || providerText(resource.worktreeId) !== input.worktreeId
    || providerText(resource.originDispatchId) !== input.dispatchId
    || providerText(resource.ownerDispatchId) !== input.dispatchId
    || providerText(terminal.handle) !== input.terminalHandle) {
    return unknown('external_stop_dispatch_terminal_binding_unproven');
  }

  const worktree = await read(['worktree', 'show', '--worktree', `id:${input.worktreeId}`, '--json']);
  const selectedWorktree = isRecord(worktree?.worktree) ? worktree.worktree : null;
  if (providerText(selectedWorktree?.id) !== input.worktreeId
    || !isAbsolute(providerText(selectedWorktree?.path))
    || resolve(providerText(selectedWorktree?.path)) !== resolve(expectedPath)) {
    return unknown('external_stop_worktree_unproven');
  }
  const shownTerminal = await read(['terminal', 'show', '--terminal', input.terminalHandle, '--json']);
  const liveTerminal = isRecord(shownTerminal?.terminal) ? shownTerminal.terminal : null;
  const generation = providerText(liveTerminal?.incarnationId) || providerText(liveTerminal?.ptyId);
  if (providerText(liveTerminal?.handle) !== input.terminalHandle
    || generation !== input.terminalGeneration
    || providerText(liveTerminal?.worktreePath) !== expectedPath
    || (providerText(liveTerminal?.worktreeId) && providerText(liveTerminal?.worktreeId) !== input.worktreeId)) {
    return unknown('external_stop_terminal_generation_or_workspace_unproven');
  }

  let adapter: RuntimeAdapter;
  try {
    const env = input.env ?? process.env;
    adapter = input.adapter ?? await selectRuntimeAdapter(
      { env }, { cwd: input.cwd ?? process.cwd(), transport: { env } },
    );
  } catch { return unknown('external_stop_registered_runtime_unavailable'); }
  if (adapter.id !== 'orca') return unknown('external_stop_runtime_mismatch');
  const current = adapter.findWorkerById(input.terminalHandle, {
    ...(input.cwd ? { cwd: input.cwd } : {}),
  });
  if (current.status !== 'ok' || !current.value
    || current.value.identity.runtime !== 'orca'
    || current.value.identity.id !== input.terminalHandle
    || current.value.identity.generation !== input.terminalGeneration
    || resolve(current.value.workspacePath) !== resolve(expectedPath)) {
    return unknown('external_stop_runtime_identity_changed');
  }
  // The bound handle is read-only evidence, NOT safe authority for a close.
  // Neither a generation-qualified native close nor same-Dispatch abandon has
  // been established on the installed producer/registered adapter boundary.
  return {
    ok: false, status: 'unsupported',
    reason: 'external_stop_native_generation_bound_close_abandon_unproven',
    nextAction: recovery,
  };
}

export async function attachSupervisedWorkerIssue(input: {
  readonly repository: string;
  readonly issueNumber: number;
  readonly taskId: string;
  readonly dispatchId: string;
  readonly assignmentId: string;
  readonly generation: number;
  readonly projectId?: string;
  readonly env?: NodeJS.ProcessEnv;
}): Promise<SupervisedWorkerIssueAttachResult> {
  const repository = input.repository.trim().toLowerCase();
  const taskId = input.taskId.trim();
  const dispatchId = input.dispatchId.trim();
  const assignmentId = input.assignmentId.trim();
  if (!repository || !Number.isInteger(input.issueNumber) || input.issueNumber <= 0
    || !taskId || !dispatchId || !assignmentId
    || !Number.isInteger(input.generation) || input.generation <= 0) {
    return { ok: false, reason: 'assignment_input_invalid' };
  }
  const file = resolveWorkerAssignmentStorePath(input.projectId, input.env ?? process.env);
  const current = currentWorkerAssignmentByDeliverable(file, taskId, dispatchId);
  if (!current
    || current.repository !== repository
    || current.assignmentId !== assignmentId
    || current.generation !== input.generation) {
    return { ok: false, reason: 'assignment_stale' };
  }
  const attached = await attachWorkerAssignmentIssueNumber({
    file,
    expected: current,
    issueNumber: input.issueNumber,
  });
  if (!attached.ok) return attached;
  return { ok: true, reason: 'issue_metadata_attached', assignment: attached.assignment };
}

function optionValue(args: readonly string[], name: string): string {
  const index = args.indexOf(name);
  return index >= 0 ? String(args[index + 1] ?? '').trim() : '';
}

function countFlag(args: readonly string[], name: string): number {
  return args.filter((arg) => arg === name).length;
}

function parseStartCli(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): {
  mode?: WorkerStartMode;
  issueNumber?: number;
  repository: string;
  projectId: string;
  role?: string;
  delegatedIntegration?: DelegatedIntegrationMarker;
  orcaArgs: string[];
} {
  const separator = argv.indexOf('--');
  if (separator < 0) throw new Error('usage: supervised-worker-start [--project id] [--repository owner/repo] [--issue-number N] --role worker|orchestrator [--delegated-integration JSON] -- --task task_id --terminal handle --worktree selector ...');
  const own = argv.slice(0, separator);
  const orcaArgs = argv.slice(separator + 1);
  if (countFlag(own, '--role') !== 1) throw new Error('exactly one --role worker|orchestrator is required');
  if (countFlag(own, '--project') > 1) throw new Error('at most one --project is allowed');
  if (countFlag(own, '--repository') > 1) throw new Error('at most one --repository is allowed');
  if (countFlag(own, '--mode') > 1) throw new Error('at most one --mode is allowed');
  if (countFlag(own, '--delegated-integration') > 1) throw new Error('at most one --delegated-integration is allowed');
  if (own.includes('--project-id')) throw new Error('--project-id is not a target selector; use --project <id>');
  const modeRaw = optionValue(own, '--mode');
  if (modeRaw && modeRaw !== 'exact_terminal_worktree' && modeRaw !== 'provider_new_top_level') {
    throw new Error('--mode must be exact_terminal_worktree|provider_new_top_level');
  }
  const target = resolveTargetContext({ projectId: optionValue(own, '--project'), env });
  const explicitRepository = optionValue(own, '--repository').toLowerCase();
  if (explicitRepository && explicitRepository !== target.repository) {
    throw new Error(`--repository ${explicitRepository} disagrees with selected project card repository ${target.repository}`);
  }
  const issueNumberRaw = optionValue(own, '--issue-number');
  const delegatedIntegrationRaw = optionValue(own, '--delegated-integration');
  let delegatedIntegration: DelegatedIntegrationMarker | undefined;
  if (delegatedIntegrationRaw) {
    let parsed: unknown;
    try { parsed = JSON.parse(delegatedIntegrationRaw); }
    catch { throw new Error('--delegated-integration must be valid JSON'); }
    delegatedIntegration = parseDelegatedIntegrationMarker(parsed) ?? undefined;
    if (!delegatedIntegration) {
      throw new Error('--delegated-integration must contain exactly prNumber, expectedHeadSha, predecessorAssignmentId, and predecessorGeneration');
    }
  }
  return {
    ...(modeRaw ? { mode: modeRaw as WorkerStartMode } : {}),
    ...(issueNumberRaw ? { issueNumber: Number(issueNumberRaw) } : {}),
    repository: target.repository,
    projectId: target.projectId,
    role: optionValue(own, '--role'),
    ...(delegatedIntegration ? { delegatedIntegration } : {}),
    orcaArgs,
  };
}

function parseAttachCli(argv: readonly string[], env: NodeJS.ProcessEnv = process.env): Parameters<typeof attachSupervisedWorkerIssue>[0] {
  const target = resolveTargetContext({ projectId: optionValue(argv, '--project'), env });
  const explicitRepository = optionValue(argv, '--repository').toLowerCase();
  if (explicitRepository && explicitRepository !== target.repository) {
    throw new Error(`--repository ${explicitRepository} disagrees with selected project card repository ${target.repository}`);
  }
  return {
    repository: target.repository,
    issueNumber: Number(optionValue(argv, '--issue-number')),
    taskId: optionValue(argv, '--task-id'),
    dispatchId: optionValue(argv, '--dispatch-id'),
    assignmentId: optionValue(argv, '--assignment-id'),
    generation: Number(optionValue(argv, '--generation')),
    projectId: target.projectId,
  };
}

function parseExternalStopCli(
  argv: readonly string[],
  env: NodeJS.ProcessEnv = process.env,
): ExternalTerminalStopInput {
  const fields = new Set([
    '--project', '--repository', '--issue-number', '--role', '--run-id',
    '--task-id', '--dispatch-id', '--assignment-id', '--assignment-generation',
    '--worktree-id', '--worktree-path', '--terminal-handle', '--terminal-generation',
  ]);
  const values = new Map<string, string>();
  if (argv.length % 2 !== 0) throw new Error('stop-external requires exact option/value pairs');
  for (let i = 0; i < argv.length; i += 2) {
    const name = argv[i] ?? '';
    const value = argv[i + 1]?.trim() ?? '';
    if (!fields.has(name) || values.has(name) || !value || value.startsWith('--')) {
      throw new Error('stop-external has an unknown, duplicate or empty argument');
    }
    values.set(name, value);
  }
  const target = resolveTargetContext({ projectId: values.get('--project'), env });
  const repository = values.get('--repository')?.toLowerCase() ?? target.repository;
  if (repository !== target.repository) throw new Error('stop-external repository mismatches selected project card');
  const role = parseWorkerAssignmentRole(values.get('--role'));
  if (!role) throw new Error('stop-external role must be worker|orchestrator');
  return {
    repository, projectId: target.projectId,
    issueNumber: Number(values.get('--issue-number')),
    role, runId: values.get('--run-id') ?? '',
    taskId: values.get('--task-id') ?? '', dispatchId: values.get('--dispatch-id') ?? '',
    assignmentId: values.get('--assignment-id') ?? '',
    assignmentGeneration: Number(values.get('--assignment-generation')),
    worktreeId: values.get('--worktree-id') ?? '',
    worktreePath: values.get('--worktree-path') ?? '',
    terminalHandle: values.get('--terminal-handle') ?? '',
    terminalGeneration: values.get('--terminal-generation') ?? '',
    env,
  };
}

async function main(argv: readonly string[] = process.argv.slice(2)): Promise<void> {
  const result = argv[0] === 'attach-issue'
    ? await attachSupervisedWorkerIssue(parseAttachCli(argv.slice(1), process.env))
    : argv[0] === 'stop-external'
      ? await inspectExternalTerminalStop(parseExternalStopCli(argv.slice(1), process.env))
      : await runSupervisedWorkerStart(parseStartCli(argv, process.env));
  process.stdout.write(`${JSON.stringify(result)}\n`);
  if (!result.ok) process.exitCode = 1;
}

if (process.argv[1]?.endsWith('supervised-worker-start.ts')) {
  main().catch((error) => {
    process.stderr.write(`${error instanceof Error ? error.message : String(error)}\n`);
    process.exitCode = 1;
  });
}
