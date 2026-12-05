import {
  MAX_UNSETTLED_DEAD_OBSERVATION_TICKS,
  currentWorkerAssignmentByDeliverable,
  listCurrentWorkerAssignmentRecords,
  retireCurrentWorkerAssignment,
  sameWorkerAssignmentIdentity,
  setWorkerAssignmentDeadObservationTicks,
  withCurrentWorkerAssignmentFence,
  type WorkerAssignment,
  type WorkerAssignmentRecord,
} from './lib/worker-assignment-store.ts';
import {
  observeCurrentWorkerAssignmentLifecycle,
  type ResolvedWorkerAssignment,
  type WorkerAssignmentLifecycleObservation,
  type WorkerAssignmentReconciliation,
} from './lib/worker-assignment-runtime.ts';
import {
  hasRecordedDispatchTerminalMail,
  maybeNotifyRunOnTerminalDispatch,
  type DispatchTerminalMailDeps,
} from './orca-runtime/dispatch-terminal-mail.ts';
import { sameRuntimeWorker, type RuntimeAdapter } from './runtime/contracts.ts';

export interface WorkerAssignmentReconciliationCounts {
  readonly observed: number;
  /** Positively observed live assignments, including non-actionable parked workers. */
  readonly active: number;
  readonly terminal: number;
  readonly gone: number;
  readonly unresolved: number;
  readonly stale: number;
  readonly protected: number;
  readonly retired: number;
  readonly remoteRetained: number;
  readonly mailTurns: number;
  readonly terminalMailUnsettled: number;
  readonly boundedGiveUps: number;
}

export type WorkerAssignmentLifecycleSweepResult =
  | {
      readonly status: 'ok';
      readonly bindings: readonly ResolvedWorkerAssignment[];
      /** Fresh positive observation only; never a mail or nudge binding. */
      readonly liveUnreadyAssignments?: readonly WorkerAssignmentRecord[];
      readonly reconciliations: readonly WorkerAssignmentReconciliation[];
      readonly counts: WorkerAssignmentReconciliationCounts;
    }
  | {
      readonly status: 'assignment_untrusted';
      readonly bindings: readonly [];
      readonly reconciliations: readonly [];
      readonly counts: WorkerAssignmentReconciliationCounts;
    };

export interface ReconcileWorkerAssignmentsInput {
  readonly file: string;
  readonly repository: string;
  readonly adapter: RuntimeAdapter;
  readonly timeoutMs?: number;
  readonly batchSize?: number;
  readonly terminalMailDeps?: DispatchTerminalMailDeps;
  /** One serialized latency-sensitive turn between lifecycle batches. */
  readonly betweenBatches?: () => void | Promise<void>;
}

function emptyCounts(): WorkerAssignmentReconciliationCounts {
  return {
    observed: 0,
    active: 0,
    terminal: 0,
    gone: 0,
    unresolved: 0,
    stale: 0,
    protected: 0,
    retired: 0,
    remoteRetained: 0,
    mailTurns: 0,
    terminalMailUnsettled: 0,
    boundedGiveUps: 0,
  };
}

function isNumberedAssignment(assignment: WorkerAssignmentRecord): assignment is WorkerAssignment {
  return Number.isInteger(assignment.issueNumber) && Number(assignment.issueNumber) > 0;
}

function isNumberedWorkerPartition(assignment: WorkerAssignmentRecord): assignment is WorkerAssignment {
  return isNumberedAssignment(assignment) && assignment.role !== 'orchestrator';
}

function addReconciliation(
  reconciliations: WorkerAssignmentReconciliation[],
  assignment: WorkerAssignmentRecord,
  reason: WorkerAssignmentReconciliation['reason'] = 'target_unresolved',
  retirementFailure?: WorkerAssignmentReconciliation['retirementFailure'],
  internalFailure?: WorkerAssignmentReconciliation['internalFailure'],
): void {
  // Fleet reconciliation is worker-owned. An orchestrator assignment may be
  // retained or retired by lifecycle reconciliation, but it must not be
  // relabeled into a worker handoff/nudge partition. Legacy missing-role rows
  // retain the pre-role worker-compatible treatment.
  if (!isNumberedAssignment(assignment) || assignment.role === 'orchestrator') return;
  if (reconciliations.some((candidate) => candidate.assignment.assignmentId === assignment.assignmentId
    && candidate.assignment.generation === assignment.generation
    && candidate.reason === reason)) return;
  reconciliations.push({ assignment, reason, ...(retirementFailure ? { retirementFailure } : {}),
    ...(internalFailure ? { internalFailure } : {}) });
}

function mutableCounts(seed: WorkerAssignmentReconciliationCounts): Record<keyof WorkerAssignmentReconciliationCounts, number> {
  return { ...seed };
}

type RetirementClass = 'retired' | 'protected' | 'stale' | 'unresolved';
function classifyRetirement(
  result: Awaited<ReturnType<typeof retireCurrentWorkerAssignment>>,
  counts: Record<keyof WorkerAssignmentReconciliationCounts, number>,
): RetirementClass {
  if (result.ok) {
    counts.retired += 1;
    return 'retired';
  }
  if (result.reason === 'assignment_protected') {
    counts.protected += 1;
    return 'protected';
  }
  if (result.reason === 'assignment_stale') {
    counts.stale += 1;
    return 'stale';
  }
  counts.unresolved += 1;
  return 'unresolved';
}

type AssignmentProgressUpdate = Awaited<ReturnType<typeof setWorkerAssignmentDeadObservationTicks>>;

async function resetActiveDeadObservationProgress(input: {
  readonly file: string;
  readonly assignment: WorkerAssignmentRecord;
}): Promise<AssignmentProgressUpdate> {
  let expected = input.assignment;
  for (;;) {
    const reset = await setWorkerAssignmentDeadObservationTicks({
      file: input.file,
      expected,
      ticks: 0,
    });
    if (reset.ok) return reset;
    if (reset.reason !== 'assignment_stale'
      && reset.reason !== 'assignment_store_busy'
      && reset.reason !== 'assignment_update_failed') return reset;
    const current = currentWorkerAssignmentByDeliverable(
      input.file,
      input.assignment.taskId,
      input.assignment.bindingKey,
    );
    if (!current || !sameWorkerAssignmentIdentity(current, input.assignment)) {
      return { ok: false, reason: 'assignment_stale' };
    }
    if (current.deadObservationTicks === undefined) return { ok: true, assignment: current };
    expected = current;
    await new Promise<void>((resolve) => setTimeout(resolve, 10));
  }
}

async function advanceDeadObservationProgress(input: {
  readonly file: string;
  readonly assignment: WorkerAssignmentRecord;
  readonly counts: Record<keyof WorkerAssignmentReconciliationCounts, number>;
  readonly reconciliations: WorkerAssignmentReconciliation[];
}): Promise<{ readonly assignment: WorkerAssignmentRecord; readonly alreadyAtBound: boolean } | null> {
  const previousTicks = input.assignment.deadObservationTicks ?? 0;
  if (previousTicks >= MAX_UNSETTLED_DEAD_OBSERVATION_TICKS) {
    return { assignment: input.assignment, alreadyAtBound: true };
  }
  const updated = await setWorkerAssignmentDeadObservationTicks({
    file: input.file,
    expected: input.assignment,
    ticks: previousTicks + 1,
  });
  if (!updated.ok) {
    if (updated.reason === 'assignment_stale') input.counts.stale += 1;
    else input.counts.unresolved += 1;
    if (updated.reason !== 'assignment_stale') {
      addReconciliation(input.reconciliations, input.assignment, 'target_unresolved', undefined, updated.reason);
    }
    return null;
  }
  return { assignment: updated.assignment, alreadyAtBound: false };
}

async function retainOrGiveUpDeadAssignment(input: {
  readonly file: string;
  readonly assignment: WorkerAssignmentRecord;
  readonly counts: Record<keyof WorkerAssignmentReconciliationCounts, number>;
  readonly reconciliations: WorkerAssignmentReconciliation[];
  readonly terminalMailUnsettled: boolean;
}): Promise<void> {
  if (input.terminalMailUnsettled) input.counts.terminalMailUnsettled += 1;
  if ((input.assignment.deadObservationTicks ?? 0) >= MAX_UNSETTLED_DEAD_OBSERVATION_TICKS) {
    const retired = await retireCurrentWorkerAssignment({
      file: input.file,
      expected: input.assignment,
    });
    const retirementClass = classifyRetirement(retired, input.counts);
    if (retirementClass === 'retired') input.counts.boundedGiveUps += 1;
    else if (!retired.ok && retired.reason !== 'assignment_stale') {
      addReconciliation(input.reconciliations, input.assignment, 'target_unresolved', {
        result: retired, terminalMailSettled: false,
      });
    }
    return;
  }
  input.counts.unresolved += 1;
  addReconciliation(input.reconciliations, input.assignment);
}

/**
 * Consume a previously observed exact terminal assignment. The mail action is
 * revalidated while holding the assignment fence. Retirement then performs its
 * own exact-current CAS; if replacement wins after mail, the successor is kept.
 */
export async function consumeObservedTerminalAssignment(input: {
  readonly file: string;
  readonly observation: Extract<WorkerAssignmentLifecycleObservation, { readonly status: 'terminal' }>;
  readonly terminalMailDeps?: DispatchTerminalMailDeps;
}): Promise<
  | { readonly status: 'retired' }
  | { readonly status: 'stale' }
  | { readonly status: 'retained_unresolved' }
  | { readonly status: 'protected' | 'notified_retirement_failed'; readonly reason: string;
      readonly retirementFailure: NonNullable<WorkerAssignmentReconciliation['retirementFailure']> }
> {
  const { observation } = input;
  if (!observation.released) {
    return { status: 'retained_unresolved' };
  }
  const snapshot = observation.snapshot;
  if (!snapshot || snapshot.dispatchId.trim() !== observation.assignment.bindingKey.trim()) {
    return { status: 'retained_unresolved' };
  }
  const fenced = await withCurrentWorkerAssignmentFence(input.file, observation.assignment, () =>
    maybeNotifyRunOnTerminalDispatch(snapshot, input.terminalMailDeps));
  if (!fenced.ok) {
    return fenced.reason === 'assignment_stale'
      ? { status: 'stale' }
      : { status: 'retained_unresolved' };
  }
  if (fenced.value.outcome !== 'sent' && fenced.value.outcome !== 'duplicate') {
    return { status: 'retained_unresolved' };
  }
  const retired = await retireCurrentWorkerAssignment({
    file: input.file,
    expected: observation.assignment,
  });
  if (retired.ok) return { status: 'retired' };
  if (retired.reason === 'assignment_stale') return { status: 'stale' };
  return {
    status: retired.reason === 'assignment_protected' ? 'protected' : 'notified_retirement_failed',
    reason: retired.reason,
    retirementFailure: { result: retired, terminalMailSettled: true },
  };
}

export async function reconcileWorkerAssignments(
  input: ReconcileWorkerAssignmentsInput,
): Promise<WorkerAssignmentLifecycleSweepResult> {
  const records = listCurrentWorkerAssignmentRecords(input.file);
  const baseCounts = emptyCounts();
  if (!records) {
    return { status: 'assignment_untrusted', bindings: [], reconciliations: [], counts: baseCounts };
  }

  const counts = mutableCounts(baseCounts);
  const repository = input.repository.trim().toLowerCase();
  // An active Orca observation can consume worker-show plus terminal-show. With
  // the scheduler's 2 s per-call timeout, at most two assignments between mail
  // turns keeps the worst-case serialized lifecycle window at 8 seconds.
  const batchSize = Math.max(1, Math.min(2, Math.floor(input.batchSize ?? 2)));
  const bindings: ResolvedWorkerAssignment[] = [];
  const liveUnreadyAssignments: WorkerAssignmentRecord[] = [];
  const workers = [] as ResolvedWorkerAssignment['worker'][];
  const reconciliations: WorkerAssignmentReconciliation[] = [];

  for (const assignment of records) {
    if (assignment.repository !== repository) continue;
    if (assignment.kind !== 'local') {
      counts.remoteRetained += 1;
      addReconciliation(reconciliations, assignment, 'remote_not_applicable');
      continue;
    }

    const observation = observeCurrentWorkerAssignmentLifecycle({
      file: input.file,
      expected: assignment,
      adapter: input.adapter,
      timeoutMs: input.timeoutMs,
    });
    counts.observed += 1;

    if (observation.status === 'active' || observation.status === 'live_unready') {
      counts.active += 1;
      let activeAssignment = observation.assignment;
      if (activeAssignment.deadObservationTicks !== undefined) {
        const reset = await resetActiveDeadObservationProgress({
          file: input.file,
          assignment: activeAssignment,
        });
        if (!reset.ok) {
          if (reset.reason === 'assignment_stale') counts.stale += 1;
          else counts.unresolved += 1;
          if (reset.reason !== 'assignment_stale') {
            addReconciliation(reconciliations, activeAssignment, 'target_unresolved', undefined, reset.reason);
          }
          if (counts.observed % batchSize === 0 && input.betweenBatches) {
            await input.betweenBatches();
            counts.mailTurns += 1;
          }
          continue;
        }
        activeAssignment = reset.assignment;
      }
      if (observation.status === 'live_unready') {
        liveUnreadyAssignments.push(activeAssignment);
      } else if (isNumberedWorkerPartition(activeAssignment)) {
        if (workers.some((candidate) => sameRuntimeWorker(candidate.identity, observation.worker.identity))) {
          counts.unresolved += 1;
          addReconciliation(reconciliations, activeAssignment, 'target_unresolved', undefined, 'duplicate_runtime_worker');
        } else {
          workers.push(observation.worker);
          bindings.push({ assignment: activeAssignment, worker: observation.worker });
        }
      }
    } else if (observation.status === 'terminal') {
      counts.terminal += 1;
      const progress = await advanceDeadObservationProgress({
        file: input.file,
        assignment: observation.assignment,
        counts,
        reconciliations,
      });
      if (progress) {
        if (progress.alreadyAtBound
          && !hasRecordedDispatchTerminalMail(progress.assignment.bindingKey, input.terminalMailDeps)) {
          await retainOrGiveUpDeadAssignment({
            file: input.file,
            assignment: progress.assignment,
            counts,
            reconciliations,
            terminalMailUnsettled: true,
          });
        } else {
          const consumed = await consumeObservedTerminalAssignment({
            file: input.file,
            observation: { ...observation, assignment: progress.assignment },
            terminalMailDeps: input.terminalMailDeps,
          });
          if (consumed.status === 'retired') counts.retired += 1;
          else if (consumed.status === 'protected') {
            counts.protected += 1;
            addReconciliation(reconciliations, progress.assignment, 'target_unresolved', consumed.retirementFailure);
          } else if (consumed.status === 'stale') counts.stale += 1;
          else if (consumed.status === 'retained_unresolved') {
            await retainOrGiveUpDeadAssignment({
              file: input.file,
              assignment: progress.assignment,
              counts,
              reconciliations,
              terminalMailUnsettled: true,
            });
          } else {
            counts.unresolved += 1;
            addReconciliation(reconciliations, progress.assignment, 'target_unresolved', consumed.retirementFailure);
          }
        }
      }
    } else if (observation.status === 'gone') {
      counts.gone += 1;
      // The at-most-once ledger remains the only settlement authority. Exact
      // producer-backed absence without that proof gets a finite retry lifetime.
      if (!hasRecordedDispatchTerminalMail(observation.assignment.bindingKey, input.terminalMailDeps)) {
        const progress = await advanceDeadObservationProgress({
          file: input.file,
          assignment: observation.assignment,
          counts,
          reconciliations,
        });
        if (progress) {
          await retainOrGiveUpDeadAssignment({
            file: input.file,
            assignment: progress.assignment,
            counts,
            reconciliations,
            terminalMailUnsettled: true,
          });
        }
      } else {
        const retired = await retireCurrentWorkerAssignment({
          file: input.file,
          expected: observation.assignment,
        });
        classifyRetirement(retired, counts);
        if (!retired.ok && retired.reason !== 'assignment_stale') {
          addReconciliation(reconciliations, observation.assignment, 'target_unresolved', {
            result: retired, terminalMailSettled: true,
          });
        }
      }
    } else if (observation.status === 'assignment_stale') {
      counts.stale += 1;
    } else {
      counts.unresolved += 1;
      if (observation.status === 'assignment_untrusted' || observation.status === 'runtime_unavailable'
        || observation.status === 'target_unresolved') {
        addReconciliation(reconciliations, assignment, 'target_unresolved', undefined, observation.status);
      } else {
        addReconciliation(reconciliations, assignment);
      }
    }

    if (counts.observed % batchSize === 0 && input.betweenBatches) {
      await input.betweenBatches();
      counts.mailTurns += 1;
    }
  }

  return {
    status: 'ok',
    bindings,
    ...(liveUnreadyAssignments.length > 0 ? { liveUnreadyAssignments } : {}),
    reconciliations,
    counts: counts as unknown as WorkerAssignmentReconciliationCounts,
  };
}
