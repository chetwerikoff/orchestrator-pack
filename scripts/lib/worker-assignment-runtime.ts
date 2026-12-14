import {
  sameRuntimeWorker,
  type RuntimeAdapter,
  type RuntimeCallOptions,
  type RuntimeResult,
  type RuntimeWorker,
  type RuntimeWorkerIdentity,
} from '../runtime/contracts.ts';
import {
  assignmentStillCurrent,
  listCurrentWorkerAssignmentRecords,
  readWorkerAssignmentStore,
  withCurrentWorkerAssignmentFence,
  workerAssignmentKey,
  type BriefWorkerAssignment,
  type RetireWorkerAssignmentResult,
  type WorkerAssignment,
  type WorkerAssignmentRecord,
} from './worker-assignment-store.ts';
import { hasRecordedDispatchTerminalMail } from '../orca-runtime/dispatch-terminal-mail.ts';

export interface ResolvedWorkerAssignment {
  readonly assignment: WorkerAssignment;
  /** Exact runtime-private identity is deliberately held only in memory. */
  readonly worker: RuntimeWorker;
}

export interface ResolvedBriefWorkerAssignment {
  readonly assignment: BriefWorkerAssignment;
  /** Exact runtime-private identity is deliberately held only in memory. */
  readonly worker: RuntimeWorker;
}

export interface ResolvedIssueWorkerAssignment extends ResolvedWorkerAssignment {}

export interface WorkerAssignmentReconciliation {
  readonly assignment: WorkerAssignment;
  readonly reason: 'target_unresolved' | 'remote_not_applicable';
  /** Failure of the observation/progress path, not affirmative dead-row evidence. */
  readonly internalFailure?: 'assignment_untrusted' | 'runtime_unavailable' | 'target_unresolved'
    | 'assignment_input_invalid' | 'assignment_store_untrusted' | 'assignment_store_busy'
    | 'assignment_update_failed' | 'duplicate_runtime_worker';
  /** Evidence from an actual retirement attempt, not inferred from progress counters. */
  readonly retirementFailure?: {
    readonly result: Extract<RetireWorkerAssignmentResult, { readonly ok: false }>;
    readonly terminalMailSettled: boolean;
  };
}

export interface AssignmentTerminalLifecycleSnapshot {
  readonly dispatchId: string;
  readonly runId: string;
  readonly state: string;
  readonly stage: string;
  readonly lastError: string | null;
  readonly dispatchStatus: string;
  readonly observationStatus: string;
}

/**
 * Action-free runtime observation used by the scheduler-owned lifecycle sweep.
 * `terminal` is deliberately distinct from `gone`: a provider may release the
 * runtime target while a terminal-mail obligation still has to be settled.
 */
export type RuntimeAssignmentLifecycleObservation =
  | { readonly kind: 'active'; readonly worker: RuntimeWorker }
  | { readonly kind: 'live_unready'; readonly identity: RuntimeWorkerIdentity }
  | {
      readonly kind: 'terminal';
      readonly released: boolean;
      readonly snapshot?: AssignmentTerminalLifecycleSnapshot;
      readonly workerId?: string;
    }
  | { readonly kind: 'gone'; readonly evidence: 'producer_exact_absence' };

type AssignmentLifecycleObservingAdapter = RuntimeAdapter & {
  readonly observeAssignmentLifecycle?: (
    input: { readonly provider: string; readonly bindingKey: string },
    options?: RuntimeCallOptions,
  ) => RuntimeResult<RuntimeAssignmentLifecycleObservation>;
};

export type WorkerAssignmentLifecycleObservation =
  | { readonly status: 'active'; readonly assignment: WorkerAssignmentRecord; readonly worker: RuntimeWorker }
  /** Positive terminal observation, not an actionable worker binding. */
  | { readonly status: 'live_unready'; readonly assignment: WorkerAssignmentRecord; readonly identity: RuntimeWorkerIdentity }
  | {
      readonly status: 'terminal';
      readonly assignment: WorkerAssignmentRecord;
      readonly released: boolean;
      readonly snapshot?: AssignmentTerminalLifecycleSnapshot;
      readonly workerId?: string;
    }
  | { readonly status: 'gone'; readonly assignment: WorkerAssignmentRecord }
  | { readonly status: 'remote_not_applicable'; readonly assignment: WorkerAssignmentRecord }
  | {
      readonly status:
        | 'assignment_stale'
        | 'assignment_untrusted'
        | 'runtime_unavailable'
        | 'target_unresolved';
    };

export type WorkerAssignmentTargetResolution =
  | { readonly status: 'resolved'; readonly assignment: WorkerAssignmentRecord; readonly worker: RuntimeWorker }
  | {
      readonly status: 'gone';
      readonly assignment: WorkerAssignmentRecord;
      readonly workerId?: string;
      /** Old terminal that logical replacement must not reuse. Not cleanup authority. */
      readonly reuseBlockedTerminalId?: string;
    }
  | { readonly status: 'remote_not_applicable'; readonly assignment: WorkerAssignmentRecord }
  | { readonly status: 'assignment_stale' | 'assignment_untrusted' | 'runtime_unavailable' | 'target_unresolved' };

/** Positive, exact current-Dispatch evidence from the existing native read surface. */
export interface TerminalGoneAssignmentEvidence {
  readonly taskId: string;
  readonly dispatchId: string;
  readonly dispatchState: 'failed' | 'abandoned' | 'cancelled' | 'done' | 'completed';
  /** Present only when the native producer retains a corroborated old handle. */
  readonly priorTerminalId?: string;
  /** Exact Orca worktree ownership witness, when the native observation provides it. */
  readonly worktreeId?: string;
  readonly workerAbsent: true;
}

export type WorkerAssignmentReplacementAdmission =
  | { readonly status: 'replaceable'; readonly expected: WorkerAssignmentRecord }
  | {
      readonly status: 'skipped_live';
      readonly expected: WorkerAssignmentRecord;
      readonly worker: RuntimeWorker;
      readonly reason: 'runtime_busy' | 'runtime_idle';
    }
  | {
      readonly status:
        | 'assignment_stale'
        | 'assignment_store_busy'
        | 'assignment_fence_failed'
        | 'assignment_untrusted'
        | 'runtime_unavailable'
        | 'target_unresolved';
      readonly reason?: string;
    };

export type WorkerAssignmentResolution =
  | {
      readonly status: 'ok';
      readonly bindings: readonly ResolvedWorkerAssignment[];
      /** Pre-Issue assignments resolved by the same repository/provider/binding authority. */
      readonly briefBindings?: readonly ResolvedBriefWorkerAssignment[];
      readonly reconciliations: readonly WorkerAssignmentReconciliation[];
    }
  | {
      readonly status: 'assignment_untrusted' | 'runtime_unavailable';
      readonly bindings: readonly [];
      readonly reconciliations: readonly [];
    };

function isNumberedAssignment(assignment: WorkerAssignmentRecord): assignment is WorkerAssignment {
  return Number.isInteger(assignment.issueNumber) && Number(assignment.issueNumber) > 0;
}

function canonicalTerminalHandle(value: string): string {
  const trimmed = value.trim();
  return trimmed.toLowerCase().startsWith('terminal:')
    ? trimmed.slice('terminal:'.length).trim()
    : trimmed;
}

function sameTerminalHandle(left: string, right: string): boolean {
  const canonicalLeft = canonicalTerminalHandle(left);
  const canonicalRight = canonicalTerminalHandle(right);
  return canonicalLeft.length > 0 && canonicalLeft === canonicalRight;
}

function sameLogicalAssignment(left: WorkerAssignmentRecord | undefined, right: WorkerAssignmentRecord): boolean {
  return Boolean(left
    && left.assignmentId === right.assignmentId
    && left.generation === right.generation
    && left.issueNumber === right.issueNumber
    && left.taskId === right.taskId
    && left.kind === right.kind
    && left.provider === right.provider
    && left.bindingKey === right.bindingKey
    && left.role === right.role);
}

/**
 * Observe one exact assignment for the scheduler without producing mail or any
 * other lifecycle effect. The adapter result is revalidated against the same
 * logical assignment after the runtime call, so a concurrent replacement or
 * Issue attachment invalidates the observation before a consumer may act.
 */
export function observeCurrentWorkerAssignmentLifecycle(input: {
  readonly file: string;
  readonly expected: WorkerAssignmentRecord;
  readonly adapter: RuntimeAdapter;
  readonly timeoutMs?: number;
}): WorkerAssignmentLifecycleObservation {
  const store = readWorkerAssignmentStore(input.file);
  if (!store) return { status: 'assignment_untrusted' };
  const key = workerAssignmentKey(input.expected.taskId, input.expected.bindingKey);
  const current = key ? store.assignments[key] : undefined;
  if (!current || !sameLogicalAssignment(current, input.expected)) {
    return { status: 'assignment_stale' };
  }
  if (current.kind !== 'local') {
    return { status: 'remote_not_applicable', assignment: current };
  }
  const observe = (input.adapter as AssignmentLifecycleObservingAdapter).observeAssignmentLifecycle;
  if (typeof observe !== 'function') return { status: 'runtime_unavailable' };
  const observed = observe.call(
    input.adapter,
    { provider: current.provider, bindingKey: current.bindingKey },
    { timeoutMs: input.timeoutMs ?? 5_000 },
  );
  if (observed.status !== 'ok') return { status: 'target_unresolved' };
  if (!assignmentStillCurrent(input.file, current)) return { status: 'assignment_stale' };
  if (observed.value.kind === 'gone') {
    return observed.value.evidence === 'producer_exact_absence'
      ? { status: 'gone', assignment: current }
      : { status: 'target_unresolved' };
  }
  if (observed.value.kind === 'terminal') {
    return {
      status: 'terminal',
      assignment: current,
      released: observed.value.released === true,
      ...(observed.value.snapshot ? { snapshot: observed.value.snapshot } : {}),
      ...(observed.value.workerId?.trim() ? { workerId: observed.value.workerId.trim() } : {}),
    };
  }
  if (observed.value.kind === 'live_unready') {
    const identity = observed.value.identity;
    if (!identity || identity.runtime !== input.adapter.id || !identity.id.trim() || !identity.generation.trim()) {
      return { status: 'target_unresolved' };
    }
    return { status: 'live_unready', assignment: current, identity };
  }
  if (observed.value.kind !== 'active' || !observed.value.worker) {
    return { status: 'target_unresolved' };
  }
  return { status: 'active', assignment: current, worker: observed.value.worker };
}

/**
 * Resolve one exact expected current assignment without collapsing affirmative
 * gone evidence into generic unresolved state. This function observes only;
 * callers that authorize an effect must still hold withCurrentWorkerAssignmentFence.
 *
 * Orca may attach a producer-backed historical terminal handle to affirmative
 * gone evidence. That handle is optional, in-memory-only evidence used by
 * destructive cleanup to bind an existing pack reservation to this Dispatch;
 * it is never persisted as WorkerAssignment authority.
 */
export function resolveCurrentWorkerAssignmentTarget(input: {
  readonly file: string;
  readonly expected: WorkerAssignmentRecord;
  readonly adapter: RuntimeAdapter;
  readonly timeoutMs?: number;
}): WorkerAssignmentTargetResolution {
  const store = readWorkerAssignmentStore(input.file);
  if (!store) return { status: 'assignment_untrusted' };
  const key = workerAssignmentKey(input.expected.taskId, input.expected.bindingKey);
  const current = key ? store.assignments[key] : undefined;
  if (!current || !sameLogicalAssignment(current, input.expected)) {
    return { status: 'assignment_stale' };
  }
  if (current.kind !== 'local') {
    return { status: 'remote_not_applicable', assignment: current };
  }
  if (typeof input.adapter.resolveAssignmentWorker !== 'function') {
    return { status: 'runtime_unavailable' };
  }
  const resolved = input.adapter.resolveAssignmentWorker(
    { provider: current.provider, bindingKey: current.bindingKey },
    { timeoutMs: input.timeoutMs ?? 5_000 },
  );
  if (resolved.status !== 'ok') return { status: 'target_unresolved' };
  if (!assignmentStillCurrent(input.file, current)) return { status: 'assignment_stale' };
  if (resolved.value.kind === 'gone') {
    const workerId = String(
      (resolved.value as { readonly workerId?: unknown }).workerId ?? '',
    ).trim();
    const reuseBlockedTerminalId = String(
      (resolved.value as { readonly reuseBlockedTerminalId?: unknown }).reuseBlockedTerminalId ?? '',
    ).trim();
    return {
      status: 'gone',
      assignment: current,
      ...(workerId ? { workerId } : {}),
      ...(reuseBlockedTerminalId ? { reuseBlockedTerminalId } : {}),
    };
  }
  return { status: 'resolved', assignment: current, worker: resolved.value.worker };
}

/**
 * Admit a logical replacement while the exact expected assignment is fenced.
 * Remote current ownership needs only exact-current serialization. Current local
 * ownership additionally requires affirmative assignment-resolution `gone`, or a
 * failed exact live retained worker on the same requested terminal. A still-
 * dispatched resolved busy/idle worker is live and not replaceable. Unknown or
 * contradictory liveness is not absence evidence and fails closed. This path
 * does not stop or close a runtime target.
 */
export async function admitCurrentWorkerAssignmentReplacement(input: {
  readonly file: string;
  readonly expected: WorkerAssignmentRecord;
  readonly adapter: RuntimeAdapter;
  readonly timeoutMs?: number;
  readonly observationWindowMs?: number;
  readonly requestedTerminalId?: string;
  readonly expectedWorktreeId?: string;
  readonly env?: NodeJS.ProcessEnv;
  /** Only a read-only producer witness; queried under the exact assignment fence. */
  readonly proveTerminalGone?: (expected: WorkerAssignmentRecord) => Promise<TerminalGoneAssignmentEvidence | null>;
}): Promise<WorkerAssignmentReplacementAdmission> {
  const fenced = await withCurrentWorkerAssignmentFence(input.file, input.expected, async () => {
    if (input.expected.kind !== 'local') {
      return { status: 'replaceable', expected: input.expected } as const;
    }
    const target = resolveCurrentWorkerAssignmentTarget({
      file: input.file,
      expected: input.expected,
      adapter: input.adapter,
      timeoutMs: input.timeoutMs,
    });
    if (target.status === 'gone') {
      const blockedTerminalId = target.reuseBlockedTerminalId?.trim() ?? '';
      const requestedTerminalId = input.requestedTerminalId?.trim() ?? '';
      if (
        blockedTerminalId
        && requestedTerminalId
        && sameTerminalHandle(requestedTerminalId, blockedTerminalId)
      ) {
        return {
          status: 'target_unresolved',
          reason: 'terminal_reuse_unauthorized',
        } as const;
      }
      return { status: 'replaceable', expected: input.expected } as const;
    }
    if (target.status === 'resolved') {
      const liveness = input.adapter.liveness({
        worker: target.worker.identity,
        observationWindowMs: input.observationWindowMs ?? 50,
      }, { timeoutMs: input.timeoutMs ?? 5_000 });
      if (liveness.worker.runtime !== target.worker.identity.runtime
        || liveness.worker.id !== target.worker.identity.id
        || liveness.worker.generation !== target.worker.identity.generation) {
        return { status: 'target_unresolved', reason: 'resolved_target_liveness_identity_mismatch' } as const;
      }
      if (liveness.status === 'busy' || liveness.status === 'idle') {
        return {
          status: 'skipped_live',
          expected: input.expected,
          worker: target.worker,
          reason: `runtime_${liveness.status}` as 'runtime_busy' | 'runtime_idle',
        } as const;
      }
      return {
        status: 'target_unresolved',
        reason: `resolved_target_liveness_${liveness.status}_is_not_assignment_gone_evidence`,
      } as const;
    }
    if (target.status === 'remote_not_applicable') {
      return { status: 'assignment_stale' } as const;
    }
    const requestedTerminalId = input.requestedTerminalId?.trim() ?? '';
    if (target.status === 'target_unresolved' && requestedTerminalId) {
      const observed = observeCurrentWorkerAssignmentLifecycle({
        file: input.file,
        expected: input.expected,
        adapter: input.adapter,
        timeoutMs: input.timeoutMs,
      });
      if (
        observed.status === 'terminal'
        && observed.released !== true
        && observed.workerId
        && sameTerminalHandle(requestedTerminalId, observed.workerId)
        && hasRecordedDispatchTerminalMail(input.expected.bindingKey, { env: input.env })
      ) {
        return { status: 'replaceable', expected: input.expected } as const;
      }
    }
    if (target.status === 'target_unresolved'
      && input.expected.provider === input.adapter.id
      && input.proveTerminalGone) {
      // Adapter failure alone is never gone evidence. A second adapter lifecycle
      // observation must not contradict the separately bound native absence.
      const lifecycle = observeCurrentWorkerAssignmentLifecycle({
        file: input.file, expected: input.expected, adapter: input.adapter, timeoutMs: input.timeoutMs,
      });
      const unreleasedTerminal = lifecycle.status === 'terminal' && lifecycle.released === false;
      if (lifecycle.status === 'target_unresolved' || lifecycle.status === 'gone' || unreleasedTerminal) {
        const evidence = await input.proveTerminalGone(input.expected);
        if (evidence?.workerAbsent === true
          && evidence.taskId === input.expected.taskId
          && evidence.dispatchId === input.expected.bindingKey
          && (input.expectedWorktreeId === undefined || evidence.worktreeId === input.expectedWorktreeId)
          && (!unreleasedTerminal || (typeof evidence.worktreeId === 'string' && Boolean(evidence.worktreeId.trim())
            && typeof evidence.priorTerminalId === 'string' && Boolean(evidence.priorTerminalId.trim())))
          && ['failed', 'abandoned', 'cancelled', 'done', 'completed'].includes(evidence.dispatchState)
          && (evidence.priorTerminalId === undefined
            || (typeof evidence.priorTerminalId === 'string' && Boolean(evidence.priorTerminalId.trim())))) {
          if (requestedTerminalId && evidence.priorTerminalId
            && sameTerminalHandle(requestedTerminalId, evidence.priorTerminalId)) {
            return { status: 'target_unresolved', reason: 'terminal_reuse_unauthorized' } as const;
          }
          return { status: 'replaceable', expected: input.expected } as const;
        }
      }
    }
    return { status: target.status } as const;
  });
  if (!fenced.ok) return { status: fenced.reason };
  return fenced.value;
}

export function resolveCurrentWorkerAssignmentBindings(input: {
  readonly file: string;
  readonly repository: string;
  readonly adapter: RuntimeAdapter;
  readonly timeoutMs?: number;
}): WorkerAssignmentResolution {
  const assignments = listCurrentWorkerAssignmentRecords(input.file);
  if (!assignments) return { status: 'assignment_untrusted', bindings: [], reconciliations: [] };
  if (typeof input.adapter.resolveAssignmentWorker !== 'function') {
    return { status: 'runtime_unavailable', bindings: [], reconciliations: [] };
  }
  const repository = input.repository.trim().toLowerCase();
  const bindings: ResolvedWorkerAssignment[] = [];
  const briefBindings: ResolvedBriefWorkerAssignment[] = [];
  const reconciliations: WorkerAssignmentReconciliation[] = [];
  const resolvedWorkers: RuntimeWorker[] = [];
  for (const assignment of assignments) {
    if (assignment.repository !== repository) continue;
    const numbered = isNumberedAssignment(assignment);
    if (assignment.kind !== 'local') {
      if (numbered && assignmentStillCurrent(input.file, assignment)) {
        reconciliations.push({ assignment, reason: 'remote_not_applicable' });
      }
      continue;
    }
    const resolved = input.adapter.resolveAssignmentWorker(
      { provider: assignment.provider, bindingKey: assignment.bindingKey },
      { timeoutMs: input.timeoutMs ?? 5_000 },
    );
    if (resolved.status !== 'ok') {
      if (numbered && assignmentStillCurrent(input.file, assignment)) {
        reconciliations.push({ assignment, reason: 'target_unresolved' });
      }
      continue;
    }
    if (!assignmentStillCurrent(input.file, assignment)) continue;
    if (resolved.value.kind === 'gone') {
      // Fleet reconciliation is Issue-scoped and has no authority to act on a
      // brief-only row. Numbered rows preserve the existing generic handoff.
      if (numbered) reconciliations.push({ assignment, reason: 'target_unresolved' });
      continue;
    }
    const worker = resolved.value.worker;
    if (resolvedWorkers.some((candidate) => sameRuntimeWorker(candidate.identity, worker.identity))) {
      return { status: 'assignment_untrusted', bindings: [], reconciliations: [] };
    }
    resolvedWorkers.push(worker);
    if (numbered) bindings.push({ assignment, worker });
    else briefBindings.push({ assignment, worker });
  }
  return {
    status: 'ok',
    bindings,
    reconciliations,
    ...(briefBindings.length > 0 ? { briefBindings } : {}),
  };
}

export function bindingForIssue(
  bindings: readonly ResolvedWorkerAssignment[],
  issueNumber: number,
): ResolvedIssueWorkerAssignment | null {
  const matches = bindings.filter((binding) => binding.assignment.issueNumber === issueNumber);
  return matches.length === 1 ? matches[0]! : null;
}
