// @vitest-ci-lane light
// @vitest-pre-topology-seconds 60
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  WORKER_ASSIGNMENT_SCHEMA,
  WORKER_ASSIGNMENT_STORE_SCHEMA,
  attachWorkerAssignmentIssueNumber,
  currentWorkerAssignmentByDeliverable,
  publishCurrentWorkerAssignment,
  retireCurrentWorkerAssignment,
  setWorkerAssignmentAtomicReplaceTestHook,
  setWorkerAssignmentDeadObservationTicks,
  workerAssignmentKey,
  listCurrentWorkerAssignmentRecords,
  readOperatorPrimaryBinding,
  sameWorkerAssignmentIdentity,
  type WorkerAssignment,
  type WorkerAssignmentRecord,
  type WorkerAssignmentStore,
} from '../lib/worker-assignment-store.ts';
import {
  type RuntimeAssignmentLifecycleObservation,
  type WorkerAssignmentLifecycleObservation,
} from '../lib/worker-assignment-runtime.ts';
import { runtimeFailure, sameRuntimeWorker, type RuntimeCallOptions, type RuntimeDispatchResult, type RuntimeResult, type RuntimeWorker, type RuntimeWorkerIdentity } from '../runtime/contracts.ts';
import { DeterministicRuntimeAdapter } from '../runtime/test-adapter.ts';
import { OrcaTaskRuntimeAdapter } from '../orca-runtime/task-adapter.ts';
import {
  observeWorkerShowTerminalMail,
  type DispatchTerminalMailDeps,
} from '../orca-runtime/dispatch-terminal-mail.ts';
import type { OrcaJsonResponse, runOrcaJson } from '../orca-runtime/native.ts';
import {
  consumeObservedTerminalAssignment,
  reconcileWorkerAssignments,
} from '../reconcile-worker-assignments.ts';
import { prepareWorktreeWithOrca } from './supervised-task-launch-assistant.ts';
import { publishFleetReconciliationHandoff, readFleetReconciliationHandoff, type FleetReconciliationReason } from './fleet-reconciliation-handoff.ts';
import { buildFleetAssignmentBindings } from './fleet-assignment-binding.ts';
import type { FleetNudgeUnitOutcome } from './fleet-nudge-actuator.ts';
import { runFleetEscalationDelivery } from './fleet-escalation-delivery.ts';
import { createSchedulerEpisodeRouter, runSchedulerTick, type SchedulerBoundary } from './scheduler.ts';

const roots: string[] = [];
const REPOSITORY = 'chetwerikoff/orchestrator-pack';

describe('Issue #2814 producer-terminal assignment lifecycle', () => {
  it.each([
    ['completed', 'succeeded', 'settled'],
    ['failed', 'abandoned', 'terminal_missing'],
    ['circuit_broken', 'failed', 'terminal'],
  ])('classifies %s / %s / %s with a missing terminal as gone', (status, state, stage) => {
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: (() => ({ ok: true, result: {
      dispatch: { status }, worker: { state, stage },
      observation: { exactWorker: false, status: 'missing' },
      terminalResource: { releaseState: 'not_requested' },
    } })) as never });
    expect(adapter.observeAssignmentLifecycle({ provider: 'orca', bindingKey: 'dispatch-2814' }))
      .toEqual({ status: 'ok', value: { kind: 'gone', evidence: 'producer_exact_absence' } });
  });

  it.each([
    ['failed', 'live'], ['dispatched', 'missing'], ['', 'missing'], ['completed', 'unknown'],
  ])('keeps %s / inexact %s unresolved', (status, observationStatus) => {
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: (() => ({ ok: true, result: {
      dispatch: { status }, observation: { exactWorker: false, status: observationStatus },
    } })) as never });
    expect(adapter.observeAssignmentLifecycle({ provider: 'orca', bindingKey: 'dispatch-2814' }))
      .toMatchObject({ status: 'failed', reason: 'assignment_target_unresolved' });
  });

  it.each<OrcaJsonResponse>([
    { ok: true, result: null },
    { ok: false, error: { code: 'timeout', message: 'timed out' } },
  ])('never turns malformed or failed reads into absence', (response) => {
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: (() => response) as never });
    expect(adapter.observeAssignmentLifecycle({ provider: 'orca', bindingKey: 'dispatch-2814' }).status)
      .toBe('failed');
  });
});

describe('Issue #2788 retirement never manufactures dirty-worktree ownership', () => {
  it.each(['failed', 'abandoned', 'cancelled'])('preserves dirty bytes and refuses %s restoration after the normal mail-and-tick retirement', async (state) => {
    const { root, store, ledger } = fixture();
    const tracked = path.join(root, 'tracked-change.txt');
    const untracked = path.join(root, 'untracked-change.txt');
    writeFileSync(tracked, 'retained uncommitted edit\n');
    writeFileSync(untracked, 'retained new bytes\n');
    const published = await publishCurrentWorkerAssignment({ file: store, repository: REPOSITORY,
      issueNumber: 2788, taskId: 'task-2788', kind: 'local', provider: 'orca', bindingKey: 'dispatch-2788', role: 'worker' });
    if (!published.ok) throw new Error(published.reason);
    writeFileSync(ledger, JSON.stringify({ notified: { 'dispatch-2788': 'sent:msg-2788' } }));
    let elapsed = 0;
    const adapter = new class extends DeterministicRuntimeAdapter {
      observeAssignmentLifecycle(): RuntimeResult<RuntimeAssignmentLifecycleObservation> {
        elapsed += 2_000;
        return { status: 'ok', value: { kind: 'terminal', released: true, snapshot: {
          dispatchId: 'dispatch-2788', runId: 'run-2788', state, stage: 'terminal', lastError: null,
          dispatchStatus: state, observationStatus: 'exited',
        } } };
      }
    }();
    const tick = await reconcileWorkerAssignments({ file: store, repository: REPOSITORY, adapter,
      terminalMailDeps: { ledgerPath: ledger, deliverMessage: null } });
    expect(tick.counts.retired).toBe(1);
    expect(elapsed).toBe(2_000);
    expect(currentWorkerAssignmentByDeliverable(store, 'task-2788', 'dispatch-2788')).toBeNull();
    const commands: readonly string[][] = [];
    const observed: string[][] = commands as string[][];
    const restore = await prepareWorktreeWithOrca({ repository: REPOSITORY, issueNumber: 2788,
      taskId: 'task-2788', worktreeSelector: `path:${root}` }, async (argv) => {
      observed.push([...argv]);
      return { ok: true, stdout: JSON.stringify({ ok: true, result: { worktree: { id: 'repo::retained', path: root } } }) };
    });
    expect(restore).toMatchObject({ status: 'continue', cause: 'worktree_reuse_ownership_unproven' });
    expect(observed).toEqual([['orca', 'worktree', 'show', '--worktree', `path:${root}`, '--json']]);
    expect(readFileSync(tracked, 'utf8')).toBe('retained uncommitted edit\n');
    expect(readFileSync(untracked, 'utf8')).toBe('retained new bytes\n');
  });
});


function fixture(): { root: string; store: string; ledger: string } {
  const root = mkdtempSync(path.join(tmpdir(), 'opk-1899-'));
  roots.push(root);
  return {
    root,
    store: path.join(root, 'worker-assignments.json'),
    ledger: path.join(root, 'dispatch-terminal-mail.json'),
  };
}

function assignment(index: number): WorkerAssignmentRecord {
  const base = {
    schema: WORKER_ASSIGNMENT_SCHEMA,
    projectId: 'orchestrator-pack',
    repository: REPOSITORY,
    taskId: `task-${index}`,
    assignmentId: `wa-${index}`,
    generation: 1,
    kind: 'local' as const,
    provider: 'orca',
    bindingKey: `dispatch-${index}`,
    createdAtUtc: '2026-09-04T00:00:00.000Z',
  };
  if (index === 7) return { ...base, role: 'worker' };
  if (index === 5) return { ...base, issueNumber: 1900 + index };
  return {
    ...base,
    issueNumber: 1900 + index,
    role: index === 6 || index === 9 || index === 10 ? 'orchestrator' : 'worker',
  };
}

function write72RowStore(file: string): WorkerAssignmentRecord[] {
  const rows = Array.from({ length: 72 }, (_, index) => assignment(index));
  const assignments = Object.fromEntries(rows.map((row) => [
    workerAssignmentKey(row.taskId, row.bindingKey),
    row,
  ]));
  const protectedRow = rows[11]!;
  const store: WorkerAssignmentStore = {
    schema: WORKER_ASSIGNMENT_STORE_SCHEMA,
    revision: 72,
    assignments,
    operatorPrimary: {
      route: 'operator-primary',
      taskId: protectedRow.taskId,
      bindingKey: protectedRow.bindingKey,
      assignmentId: protectedRow.assignmentId,
      assignmentGeneration: protectedRow.generation,
    },
  };
  writeFileSync(file, `${JSON.stringify(store, null, 2)}\n`);
  return rows;
}

class LifecycleAdapter extends DeterministicRuntimeAdapter {
  readonly observations: string[] = [];
  lifecycleRuntimeCalls = 0;
  nowMs = 0;
  inFlight = 0;
  peakInFlight = 0;

  #enter(): void {
    this.inFlight += 1;
    this.peakInFlight = Math.max(this.peakInFlight, this.inFlight);
  }

  #leave(): void {
    this.inFlight -= 1;
  }

  enterExternalRuntimeCall(): void { this.#enter(); }
  leaveExternalRuntimeCall(): void { this.#leave(); }

  observeAssignmentLifecycle(
    input: { readonly provider: string; readonly bindingKey: string },
    _options: RuntimeCallOptions = {},
  ): RuntimeResult<RuntimeAssignmentLifecycleObservation> {
    this.#enter();
    try {
      this.observations.push(input.bindingKey);
      this.lifecycleRuntimeCalls += 1;
      this.nowMs += 2_000;
      const index = Number(input.bindingKey.split('-').at(-1));
      if (index <= 7) {
        // Production Orca resolves an active assignment with worker-show and
        // then terminal-show. Model both independently bounded runtime calls.
        this.lifecycleRuntimeCalls += 1;
        this.nowMs += 2_000;
        return {
          status: 'ok',
          value: {
            kind: 'active',
            worker: {
              identity: { runtime: 'test', id: `worker-${index}`, generation: 'g1' },
              workspacePath: `/tmp/worker-${index}`,
              title: `worker-${index}`,
              provenance: 'internal',
            },
          },
        };
      }
      if (index >= 8 && index <= 10) {
        return {
          status: 'ok',
          value: {
            kind: 'terminal',
            released: true,
            ...(index === 10 ? {} : {
              snapshot: {
                dispatchId: input.bindingKey,
                runId: `run-${index}`,
                state: 'succeeded',
                stage: 'terminal',
                lastError: null,
                dispatchStatus: 'completed',
                observationStatus: 'exited',
              },
            }),
          },
        };
      }
      return {
        status: 'ok',
        value: { kind: 'gone', evidence: 'producer_exact_absence' },
      };
    } finally {
      this.#leave();
    }
  }
}

afterEach(() => {
  setWorkerAssignmentAtomicReplaceTestHook();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('Issue #2106 bounded scheduler assignment lifecycle reconciliation', () => {
  it('retires producer-terminal missing rows at the existing bound, never before it', async () => {
    const { store, ledger } = fixture();
    const published = await publishCurrentWorkerAssignment({ file: store, repository: REPOSITORY,
      issueNumber: 546, taskId: 'task-546', kind: 'local', provider: 'orca', bindingKey: 'dispatch-546', role: 'worker' });
    if (!published.ok) throw new Error(published.reason);
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: (() => ({ ok: true, result: {
      dispatch: { status: 'failed' }, worker: { state: 'abandoned', stage: 'terminal_missing' },
      observation: { exactWorker: false, status: 'missing' }, terminalResource: { releaseState: 'not_requested' },
    } })) as never });
    for (let tick = 1; tick <= 4; tick += 1) {
      const result = await reconcileWorkerAssignments({ file: store, repository: REPOSITORY, adapter,
        terminalMailDeps: { ledgerPath: ledger, deliverMessage: null } });
      expect(result.counts.boundedGiveUps).toBe(tick === 3 ? 1 : 0);
      const current = currentWorkerAssignmentByDeliverable(store, 'task-546', 'dispatch-546');
      if (tick < 3) expect(current?.deadObservationTicks).toBe(tick);
      else expect(current).toBeNull();
    }
  });

  it('hands off three reconciliations even when the first is persistently unresolved', async () => {
    const { root, store, ledger } = fixture();
    for (let index = 0; index < 3; index += 1) {
      await publishCurrentWorkerAssignment({ file: store, repository: REPOSITORY,
        issueNumber: 2814 + index, taskId: `task-${index}`, kind: index === 2 ? 'remote' : 'local',
        provider: 'orca', bindingKey: `dispatch-${index}`, role: 'worker' });
    }
    const adapter = new class extends DeterministicRuntimeAdapter {
      observeAssignmentLifecycle(): RuntimeResult<RuntimeAssignmentLifecycleObservation> {
        return runtimeFailure('resolve_assignment_worker', 'assignment_target_unresolved');
      }
    }();
    const sweep = await reconcileWorkerAssignments({ file: store, repository: REPOSITORY, adapter,
      terminalMailDeps: { ledgerPath: ledger, deliverMessage: null } });
    const rows = sweep.reconciliations.map(({ assignment: row, reason }) => ({
      assignmentId: row.assignmentId, assignmentGeneration: row.generation,
      issueNumber: row.issueNumber, taskId: row.taskId, reason,
    }));
    expect(rows).toHaveLength(3);
    const target = path.join(root, 'handoff.json');
    expect(publishFleetReconciliationHandoff({ file: target, repository: REPOSITORY,
      activationLineage: 'al-test', schedulerGeneration: 'sg-test', tickSequence: 1,
      ...rows[0]!, reconciliations: rows }).ok).toBe(true);
    expect(readFleetReconciliationHandoff(target)).toMatchObject({ ...rows[0]!, reconciliations: rows, reconciliationCount: 3 });
  });

  it('drains a 72-row history in one observation per local row and only re-observes the retained set', async () => {
    const { store, ledger } = fixture();
    const rows = write72RowStore(store);
    const agedActive = await setWorkerAssignmentDeadObservationTicks({ file: store, expected: rows[0]!, ticks: 2 });
    expect(agedActive.ok).toBe(true);
    writeFileSync(ledger, `${JSON.stringify({
      notified: Object.fromEntries(Array.from({ length: 59 }, (_, offset) => {
        const index = 12 + offset;
        return [`dispatch-${index}`, `sent:history-${index}`];
      })),
    }, null, 2)}\n`);
    const adapter = new LifecycleAdapter();
    const mailTurnTimes: number[] = [];
    const runtimeSendArgs: readonly string[][] = [];
    const sentArgs = runtimeSendArgs as string[][];
    const runJson = ((args: readonly string[]) => {
      adapter.enterExternalRuntimeCall();
      try {
        sentArgs.push([...args]);
        return { ok: true, result: { message_id: `msg-${sentArgs.length}` } };
      } finally {
        adapter.leaveExternalRuntimeCall();
      }
    }) as unknown as typeof runOrcaJson;
    const terminalMailDeps: DispatchTerminalMailDeps = {
      ledgerPath: ledger,
      runJson,
      deliverMessage: null,
    };

    const first = await reconcileWorkerAssignments({
      file: store,
      repository: REPOSITORY,
      adapter,
      timeoutMs: 250,
      // Deliberately request four: reconciliation must cap the effective batch
      // at two because active Orca observations can consume two runtime calls.
      batchSize: 4,
      terminalMailDeps,
      betweenBatches: () => {
        adapter.enterExternalRuntimeCall();
        try { mailTurnTimes.push(adapter.nowMs); } finally { adapter.leaveExternalRuntimeCall(); }
      },
    });

    expect(first.status).toBe('ok');
    expect(first.counts).toMatchObject({
      observed: 72,
      active: 8,
      terminal: 3,
      gone: 61,
      unresolved: 3,
      protected: 0,
      retired: 61,
    });
    expect(first.bindings).toHaveLength(6);
    const activeBinding = first.bindings.find((binding) => binding.assignment.taskId === 'task-0');
    expect(activeBinding).toBeDefined();
    expect(activeBinding?.assignment).not.toHaveProperty('deadObservationTicks');
    expect(first.reconciliations.every((row) => row.assignment.role !== 'orchestrator')).toBe(true);
    expect(adapter.observations).toHaveLength(72);
    expect(new Set(adapter.observations)).toHaveLength(72);
    expect(adapter.lifecycleRuntimeCalls).toBe(80);
    expect(sentArgs).toHaveLength(2);
    expect(sentArgs.every((args) => args[0] === 'orchestration' && args[1] === 'send')).toBe(true);
    expect(mailTurnTimes[0]).toBe(8_000);
    expect(mailTurnTimes[0]).toBeLessThanOrEqual(10_000);
    expect(adapter.peakInFlight).toBe(1);

    adapter.observations.splice(0);
    mailTurnTimes.splice(0);
    const second = await reconcileWorkerAssignments({
      file: store,
      repository: REPOSITORY,
      adapter,
      timeoutMs: 250,
      batchSize: 4,
      terminalMailDeps,
      betweenBatches: () => {
        adapter.enterExternalRuntimeCall();
        try { mailTurnTimes.push(adapter.nowMs); } finally { adapter.leaveExternalRuntimeCall(); }
      },
    });
    expect(second.status).toBe('ok');
    expect(second.counts).toMatchObject({ observed: 11, active: 8, terminal: 1, gone: 2, retired: 0, protected: 0, unresolved: 3 });
    expect(second.reconciliations.every((row) => row.assignment.role !== 'orchestrator')).toBe(true);
    expect(adapter.observations).toHaveLength(11);
    expect(sentArgs).toHaveLength(2);
    expect(adapter.peakInFlight).toBe(1);

    adapter.observations.splice(0);
    const third = await reconcileWorkerAssignments({
      file: store,
      repository: REPOSITORY,
      adapter,
      timeoutMs: 250,
      terminalMailDeps,
    });
    expect(third.status).toBe('ok');
    expect(third.counts).toMatchObject({ observed: 11, active: 8, terminal: 1, gone: 2, retired: 2, protected: 1, unresolved: 0, boundedGiveUps: 2 });
    expect(adapter.observations).toHaveLength(11);
    expect(adapter.observations).toContain('dispatch-10');
    expect(adapter.observations).toContain('dispatch-71');
    expect(sentArgs).toHaveLength(2);
    expect(currentWorkerAssignmentByDeliverable(store, 'task-10', 'dispatch-10')).toBeNull();
    expect(currentWorkerAssignmentByDeliverable(store, 'task-71', 'dispatch-71')).toBeNull();

    adapter.observations.splice(0);
    const fourth = await reconcileWorkerAssignments({
      file: store,
      repository: REPOSITORY,
      adapter,
      timeoutMs: 250,
      terminalMailDeps,
    });
    expect(fourth.status).toBe('ok');
    expect(fourth.counts).toMatchObject({ observed: 9, active: 8, gone: 1, retired: 0, protected: 1, boundedGiveUps: 0 });
    expect(adapter.observations).not.toContain('dispatch-10');
    expect(adapter.observations).not.toContain('dispatch-71');
    expect(adapter.observations).toHaveLength(9);

    const converged = JSON.parse(readFileSync(store, 'utf8')) as WorkerAssignmentStore;
    expect(Object.keys(converged.assignments)).toHaveLength(9);
    expect(converged.operatorPrimary?.assignmentId).toBe('wa-11');
  });

  it('gives up after three persisted exact terminal observations without forging mail settlement', async () => {
    const { store, ledger } = fixture();
    const published = await publishCurrentWorkerAssignment({
      file: store,
      repository: REPOSITORY,
      issueNumber: 1899,
      taskId: 'failed-terminal-task',
      kind: 'local',
      provider: 'orca',
      bindingKey: 'dispatch-8',
      role: 'worker',
    });
    expect(published.ok).toBe(true);
    if (!published.ok) throw new Error(published.reason);

    let sends = 0;
    const persistedTicksAtSend: number[] = [];
    const terminalMailDeps: DispatchTerminalMailDeps = {
      ledgerPath: ledger,
      deliverMessage: null,
      runJson: (() => {
        sends += 1;
        persistedTicksAtSend.push(currentWorkerAssignmentByDeliverable(
          store,
          'failed-terminal-task',
          'dispatch-8',
        )?.deadObservationTicks ?? -1);
        return { ok: false, error: { code: 'injected_failure' } };
      }) as unknown as typeof runOrcaJson,
    };
    const adapter = new LifecycleAdapter();
    for (let tick = 1; tick <= 3; tick += 1) {
      const result = await reconcileWorkerAssignments({
        file: store,
        repository: REPOSITORY,
        adapter,
        terminalMailDeps,
      });
      expect(result.status).toBe('ok');
      expect(result.counts.terminalMailUnsettled).toBe(1);
      expect(result.counts.boundedGiveUps).toBe(tick === 3 ? 1 : 0);
    }

    expect(sends).toBe(3);
    expect(persistedTicksAtSend).toEqual([1, 2, 3]);
    expect(currentWorkerAssignmentByDeliverable(store, 'failed-terminal-task', 'dispatch-8')).toBeNull();
    expect(JSON.parse(readFileSync(ledger, 'utf8'))).toEqual({ notified: {} });
  });

  it('stops unsettled terminal-mail retries at the bound while retaining operator-primary protection', async () => {
    const { store, ledger } = fixture();
    const published = await publishCurrentWorkerAssignment({
      file: store,
      repository: REPOSITORY,
      issueNumber: 1899,
      taskId: 'protected-terminal-task',
      kind: 'local',
      provider: 'orca',
      bindingKey: 'dispatch-8',
      role: 'worker',
    });
    expect(published.ok).toBe(true);
    if (!published.ok) throw new Error(published.reason);

    const current = JSON.parse(readFileSync(store, 'utf8')) as WorkerAssignmentStore;
    writeFileSync(store, `${JSON.stringify({
      ...current,
      operatorPrimary: {
        route: 'operator-primary',
        taskId: published.assignment.taskId,
        bindingKey: published.assignment.bindingKey,
        assignmentId: published.assignment.assignmentId,
        assignmentGeneration: published.assignment.generation,
      },
    }, null, 2)}\n`);

    let sends = 0;
    const terminalMailDeps: DispatchTerminalMailDeps = {
      ledgerPath: ledger,
      deliverMessage: null,
      runJson: (() => {
        sends += 1;
        return { ok: false, error: { code: 'injected_failure' } };
      }) as unknown as typeof runOrcaJson,
    };
    const adapter = new LifecycleAdapter();
    for (let tick = 1; tick <= 4; tick += 1) {
      const result = await reconcileWorkerAssignments({
        file: store,
        repository: REPOSITORY,
        adapter,
        terminalMailDeps,
      });
      expect(result.status).toBe('ok');
      expect(result.counts.terminalMailUnsettled).toBe(1);
      expect(result.counts.protected).toBe(tick >= 3 ? 1 : 0);
      const reconciliation = result.reconciliations.find((row) =>
        row.assignment.assignmentId === published.assignment.assignmentId);
      expect(reconciliation).toBeDefined();
      if (tick < 3) expect(reconciliation?.retirementFailure).toBeUndefined();
      else expect(reconciliation?.retirementFailure).toEqual({
        result: { ok: false, reason: 'assignment_protected' }, terminalMailSettled: false,
      });
    }

    expect(sends).toBe(3);
    expect(currentWorkerAssignmentByDeliverable(
      store,
      published.assignment.taskId,
      published.assignment.bindingKey,
    )).toMatchObject({ ...published.assignment, deadObservationTicks: 3 });
    expect(JSON.parse(readFileSync(store, 'utf8'))).toMatchObject({
      operatorPrimary: { assignmentId: published.assignment.assignmentId },
    });
  });

  it('resets active dead progress after Issue attachment changes mutable assignment fields', async () => {
    const { store } = fixture();
    const published = await publishCurrentWorkerAssignment({
      file: store,
      repository: REPOSITORY,
      taskId: 'active-reset-task',
      kind: 'local',
      provider: 'orca',
      bindingKey: 'dispatch-active-reset',
      role: 'worker',
    });
    if (!published.ok) throw new Error(published.reason);
    const aged = await setWorkerAssignmentDeadObservationTicks({
      file: store,
      expected: published.assignment,
      ticks: 2,
    });
    if (!aged.ok) throw new Error(aged.reason);
    const attached = await attachWorkerAssignmentIssueNumber({
      file: store,
      expected: aged.assignment,
      issueNumber: 1899,
    });
    if (!attached.ok) throw new Error(attached.reason);

    const reset = await setWorkerAssignmentDeadObservationTicks({
      file: store,
      expected: aged.assignment,
      ticks: 0,
    });
    expect(reset).toMatchObject({ ok: true, assignment: { issueNumber: 1899 } });
    if (!reset.ok) throw new Error(reset.reason);
    expect(reset.assignment).not.toHaveProperty('deadObservationTicks');
    expect(currentWorkerAssignmentByDeliverable(
      store,
      published.assignment.taskId,
      published.assignment.bindingKey,
    )).not.toHaveProperty('deadObservationTicks');
  });

  it('keeps retrying active reset until stale dead progress is durably cleared', async () => {
    const { store, ledger } = fixture();
    const published = await publishCurrentWorkerAssignment({
      file: store,
      repository: REPOSITORY,
      issueNumber: 1899,
      taskId: 'active-reset-retry-task',
      kind: 'local',
      provider: 'orca',
      bindingKey: 'dispatch-8',
      role: 'worker',
    });
    if (!published.ok) throw new Error(published.reason);
    const aged = await setWorkerAssignmentDeadObservationTicks({
      file: store,
      expected: published.assignment,
      ticks: 2,
    });
    if (!aged.ok) throw new Error(aged.reason);

    let failedWrites = 0;
    setWorkerAssignmentAtomicReplaceTestHook((phase) => {
      if (phase === 'before_write' && failedWrites < 3) {
        failedWrites += 1;
        throw new Error('injected-active-reset-write-failure');
      }
    });
    const adapter = new class extends LifecycleAdapter {
      #active = true;
      override observeAssignmentLifecycle(
        input: { readonly provider: string; readonly bindingKey: string },
        options: RuntimeCallOptions = {},
      ): RuntimeResult<RuntimeAssignmentLifecycleObservation> {
        if (!this.#active) return super.observeAssignmentLifecycle(input, options);
        this.#active = false;
        return {
          status: 'ok',
          value: {
            kind: 'active',
            worker: {
              identity: { runtime: 'test', id: 'worker-active-reset', generation: 'g1' },
              workspacePath: '/tmp/worker-active-reset',
              title: 'worker-active-reset',
              provenance: 'internal',
            },
          },
        };
      }
    }();
    const terminalMailDeps: DispatchTerminalMailDeps = {
      ledgerPath: ledger,
      deliverMessage: null,
      runJson: (() => ({ ok: false, error: { code: 'injected_failure' } })) as unknown as typeof runOrcaJson,
    };

    const active = await reconcileWorkerAssignments({
      file: store,
      repository: REPOSITORY,
      adapter,
      terminalMailDeps,
    });
    expect(active.status).toBe('ok');
    expect(active.counts.active).toBe(1);
    expect(failedWrites).toBe(3);
    expect(currentWorkerAssignmentByDeliverable(
      store,
      published.assignment.taskId,
      published.assignment.bindingKey,
    )).not.toHaveProperty('deadObservationTicks');

    const terminal = await reconcileWorkerAssignments({
      file: store,
      repository: REPOSITORY,
      adapter,
      terminalMailDeps,
    });
    expect(terminal.status).toBe('ok');
    expect(terminal.counts).toMatchObject({ terminal: 1, terminalMailUnsettled: 1, boundedGiveUps: 0 });
    expect(currentWorkerAssignmentByDeliverable(
      store,
      published.assignment.taskId,
      published.assignment.bindingKey,
    )).toMatchObject({ ...published.assignment, deadObservationTicks: 1 });
  });

  it('does zero mail and zero retirement from stale terminal evidence after Issue attachment', async () => {
    const { store, ledger } = fixture();
    const published = await publishCurrentWorkerAssignment({
      file: store,
      repository: REPOSITORY,
      taskId: 'brief-task',
      kind: 'local',
      provider: 'orca',
      bindingKey: 'dispatch-stale',
      role: 'worker',
    });
    expect(published.ok).toBe(true);
    if (!published.ok) throw new Error(published.reason);
    const staleExpected = published.assignment;
    const attached = await attachWorkerAssignmentIssueNumber({ file: store, expected: staleExpected, issueNumber: 1899 });
    expect(attached.ok).toBe(true);

    let sends = 0;
    const observation: Extract<WorkerAssignmentLifecycleObservation, { readonly status: 'terminal' }> = {
      status: 'terminal',
      assignment: staleExpected,
      released: true,
      snapshot: {
        dispatchId: staleExpected.bindingKey,
        runId: 'run-stale',
        state: 'succeeded',
        stage: 'terminal',
        lastError: null,
        dispatchStatus: 'completed',
        observationStatus: 'exited',
      },
    };
    const consumed = await consumeObservedTerminalAssignment({
      file: store,
      observation,
      terminalMailDeps: {
        ledgerPath: ledger,
        deliverMessage: null,
        runJson: (() => {
          sends += 1;
          return { ok: true, result: { message_id: 'msg-unexpected' } };
        }) as unknown as typeof runOrcaJson,
      },
    });
    expect(consumed).toEqual({ status: 'stale' });
    expect(sends).toBe(0);
    expect(currentWorkerAssignmentByDeliverable(store, staleExpected.taskId, staleExpected.bindingKey)).toEqual(attached.ok ? attached.assignment : null);
  });

  it('retains terminal evidence until exact release is observed', async () => {
    const { store, ledger } = fixture();
    const published = await publishCurrentWorkerAssignment({
      file: store,
      repository: REPOSITORY,
      issueNumber: 1899,
      taskId: 'unreleased-task',
      kind: 'local',
      provider: 'orca',
      bindingKey: 'dispatch-unreleased',
      role: 'worker',
    });
    expect(published.ok).toBe(true);
    if (!published.ok) throw new Error(published.reason);

    let sends = 0;
    const observation: Extract<WorkerAssignmentLifecycleObservation, { readonly status: 'terminal' }> = {
      status: 'terminal',
      assignment: published.assignment,
      released: false,
      snapshot: {
        dispatchId: published.assignment.bindingKey,
        runId: 'run-unreleased',
        state: 'succeeded',
        stage: 'terminal',
        lastError: null,
        dispatchStatus: 'completed',
        observationStatus: 'exited',
      },
    };
    const consumed = await consumeObservedTerminalAssignment({
      file: store,
      observation,
      terminalMailDeps: {
        ledgerPath: ledger,
        deliverMessage: null,
        runJson: (() => {
          sends += 1;
          return { ok: true, result: { message_id: 'msg-unexpected' } };
        }) as unknown as typeof runOrcaJson,
      },
    });
    expect(consumed).toEqual({ status: 'retained_unresolved' });
    expect(sends).toBe(0);
    expect(currentWorkerAssignmentByDeliverable(store, published.assignment.taskId, published.assignment.bindingKey)).toEqual(published.assignment);
  });

  it('retains the typed failure on the first settled-mail direct retirement without advancing progress', async () => {
    const { store, ledger } = fixture();
    const published = await publishCurrentWorkerAssignment({
      file: store, repository: REPOSITORY, issueNumber: 860, taskId: 'fixture-protected-gone',
      kind: 'local', provider: 'orca', bindingKey: 'dispatch-gone-gate', role: 'worker',
    });
    if (!published.ok) throw new Error(published.reason);
    const current = JSON.parse(readFileSync(store, 'utf8')) as WorkerAssignmentStore;
    writeFileSync(store, JSON.stringify({
      ...current,
      operatorPrimary: {
        route: 'operator-primary',
        taskId: published.assignment.taskId,
        bindingKey: published.assignment.bindingKey,
        assignmentId: published.assignment.assignmentId,
        assignmentGeneration: published.assignment.generation,
      },
    }));
    writeFileSync(ledger, JSON.stringify({ notified: { [published.assignment.bindingKey]: 'sent:fixture' } }));
    const result = await reconcileWorkerAssignments({
      file: store, repository: REPOSITORY, adapter: new LifecycleAdapter(),
      terminalMailDeps: { ledgerPath: ledger, deliverMessage: null },
    });
    expect(result.counts).toMatchObject({ gone: 1, protected: 1, retired: 0, mailTurns: 0 });
    expect(result.reconciliations).toEqual([expect.objectContaining({
      assignment: published.assignment, reason: 'target_unresolved',
      retirementFailure: { result: { ok: false, reason: 'assignment_protected' }, terminalMailSettled: true },
    })]);
    expect(currentWorkerAssignmentByDeliverable(store, published.assignment.taskId, published.assignment.bindingKey))
      .not.toHaveProperty('deadObservationTicks');
  });

  it('retains exact gone without terminal-mail proof and retires it after the ledger proves settlement', async () => {
    const { store, ledger } = fixture();
    const published = await publishCurrentWorkerAssignment({
      file: store,
      repository: REPOSITORY,
      issueNumber: 1899,
      taskId: 'gone-gate-task',
      kind: 'local',
      provider: 'orca',
      bindingKey: 'dispatch-gone-gate',
      role: 'worker',
    });
    expect(published.ok).toBe(true);
    if (!published.ok) throw new Error(published.reason);

    const adapter = new LifecycleAdapter();
    const withoutProof = await reconcileWorkerAssignments({
      file: store,
      repository: REPOSITORY,
      adapter,
      terminalMailDeps: { ledgerPath: ledger, deliverMessage: null },
    });
    expect(withoutProof.status).toBe('ok');
    expect(withoutProof.counts).toMatchObject({ observed: 1, gone: 1, unresolved: 1, retired: 0 });
    expect(currentWorkerAssignmentByDeliverable(
      store,
      published.assignment.taskId,
      published.assignment.bindingKey,
    )).toMatchObject({ ...published.assignment, deadObservationTicks: 1 });

    writeFileSync(ledger, `${JSON.stringify({
      notified: { [published.assignment.bindingKey]: 'sent:msg-gone' },
    }, null, 2)}\n`);
    const withProof = await reconcileWorkerAssignments({
      file: store,
      repository: REPOSITORY,
      adapter,
      terminalMailDeps: { ledgerPath: ledger, deliverMessage: null },
    });
    expect(withProof.status).toBe('ok');
    expect(withProof.counts).toMatchObject({ observed: 1, gone: 1, unresolved: 0, retired: 1 });
    expect(currentWorkerAssignmentByDeliverable(
      store,
      published.assignment.taskId,
      published.assignment.bindingKey,
    )).toBeNull();
  });

  it('does not escalate a retained parked live worker, but escalates when its exact terminal becomes unobservable (#2936)', async () => {
    const { store, ledger } = fixture();
    const published = await publishCurrentWorkerAssignment({ file: store, repository: REPOSITORY,
      issueNumber: 2936, taskId: 'task-parked', kind: 'local', provider: 'orca',
      bindingKey: 'dispatch-parked', role: 'worker' });
    if (!published.ok) throw new Error(published.reason);
    const terminal = { handle: 'term-parked', incarnationId: 'generation-parked',
      worktreePath: '/tmp/worktree-parked', status: 'running' };
    let observable = true;
    const calls: string[] = [];
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: ((args: readonly string[]): OrcaJsonResponse => {
      const operation = args.slice(0, 2).join(' ');
      calls.push(operation);
      if (operation === 'orchestration worker-show') return { ok: true, result: {
        dispatch: { status: 'dispatched',
          last_heartbeat_at: new Date(Date.now() - 11 * 60_000).toISOString() },
        worker: { agent_terminal_handle: terminal.handle, state: 'ready', stage: 'input_accepted' },
        terminal: { handle: terminal.handle, incarnationId: terminal.incarnationId },
        observation: { exactWorker: true, status: 'live' },
      } };
      if (operation === 'terminal show' && observable) return { ok: true, result: { terminal } };
      return { ok: false, error: { code: 'terminal_not_found', message: 'synthetic unavailable' } };
    }) as never });
    const sweep = () => reconcileWorkerAssignments({ file: store, repository: REPOSITORY,
      adapter, terminalMailDeps: { ledgerPath: ledger, deliverMessage: null } });
    for (let tick = 0; tick < 3; tick += 1) {
      const result = await sweep();
      expect(result).toMatchObject({ status: 'ok', bindings: [], reconciliations: [],
        liveUnreadyAssignments: [published.assignment],
        counts: { observed: 1, active: 1, unresolved: 0, retired: 0, terminal: 0, gone: 0 } });
      expect(currentWorkerAssignmentByDeliverable(store, 'task-parked', 'dispatch-parked')).toEqual(published.assignment);
    }
    observable = false;
    expect((await sweep()).reconciliations).toEqual([
      { assignment: published.assignment, reason: 'target_unresolved', internalFailure: 'target_unresolved' },
    ]);
    expect(calls).toEqual(Array.from({ length: 4 }, () => ['orchestration worker-show', 'terminal show']).flat());
  });

  it('does not age out generic unknown lifecycle evidence', async () => {
    const { store } = fixture();
    const published = await publishCurrentWorkerAssignment({
      file: store,
      repository: REPOSITORY,
      issueNumber: 1899,
      taskId: 'unknown-lifecycle-task',
      kind: 'local',
      provider: 'orca',
      bindingKey: 'dispatch-unknown',
      role: 'worker',
    });
    expect(published.ok).toBe(true);
    if (!published.ok) throw new Error(published.reason);
    const aged = await setWorkerAssignmentDeadObservationTicks({
      file: store,
      expected: published.assignment,
      ticks: 2,
    });
    expect(aged.ok).toBe(true);
    if (!aged.ok) throw new Error(aged.reason);

    const adapter = new class extends DeterministicRuntimeAdapter {
      observeAssignmentLifecycle(
        _input: { readonly provider: string; readonly bindingKey: string },
        _options: RuntimeCallOptions = {},
      ): RuntimeResult<RuntimeAssignmentLifecycleObservation> {
        return runtimeFailure('find_worker', 'injected_unavailable');
      }
    }();
    const result = await reconcileWorkerAssignments({ file: store, repository: REPOSITORY, adapter });
    expect(result.status).toBe('ok');
    expect(result.counts).toMatchObject({ observed: 1, unresolved: 1, retired: 0, boundedGiveUps: 0 });
    expect(currentWorkerAssignmentByDeliverable(
      store,
      published.assignment.taskId,
      published.assignment.bindingKey,
    )).toMatchObject({ ...aged.assignment, deadObservationTicks: 2 });
  });

  it('exact retirement cannot delete a concurrent replacement', async () => {
    const { store } = fixture();
    const first = await publishCurrentWorkerAssignment({
      file: store,
      repository: REPOSITORY,
      issueNumber: 1899,
      taskId: 'replace-task',
      kind: 'local',
      provider: 'orca',
      bindingKey: 'dispatch-old',
      role: 'worker',
    });
    expect(first.ok).toBe(true);
    if (!first.ok) throw new Error(first.reason);
    const replacement = await publishCurrentWorkerAssignment({
      file: store,
      repository: REPOSITORY,
      issueNumber: 1899,
      taskId: 'replace-task',
      kind: 'local',
      provider: 'orca',
      bindingKey: 'dispatch-new',
      role: 'worker',
      expectedCurrent: { assignmentId: first.assignment.assignmentId, generation: first.assignment.generation },
    });
    expect(replacement.ok).toBe(true);
    const retired = await retireCurrentWorkerAssignment({ file: store, expected: first.assignment });
    expect(retired).toEqual({ ok: false, reason: 'assignment_stale' });
    if (!replacement.ok) throw new Error(replacement.reason);
    expect(currentWorkerAssignmentByDeliverable(store, replacement.assignment.taskId, replacement.assignment.bindingKey)).toEqual(replacement.assignment);
  });

  it('direct terminal-mail fallback skips worker-show when the ledger already proves notification', () => {
    const { ledger } = fixture();
    writeFileSync(ledger, `${JSON.stringify({ notified: { 'dispatch-ledger': 'sent:msg-1' } })}\n`);
    let runtimeCalls = 0;
    const result = observeWorkerShowTerminalMail('dispatch-ledger', {
      ledgerPath: ledger,
      runJson: (() => {
        runtimeCalls += 1;
        return runtimeFailure('find_worker', 'should_not_run');
      }) as unknown as typeof runOrcaJson,
    });
    expect(result).toEqual({ dispatchId: 'dispatch-ledger', outcome: 'duplicate', reason: 'terminal_already_notified' });
    expect(runtimeCalls).toBe(0);
  });

  it('Orca scheduler observation returns terminal evidence without sending mail', () => {
    const calls: string[][] = [];
    const adapter = new OrcaTaskRuntimeAdapter({
      runJson: ((args: readonly string[]) => {
        calls.push([...args]);
        return {
          ok: true,
          result: {
            dispatch: { id: 'dispatch-terminal', run_id: 'run-terminal', status: 'completed', last_heartbeat_at: null },
            worker: { state: 'succeeded', stage: 'terminal', agent_terminal_handle: 'term-1', worktree_id: 'wt-1' },
            terminal: { handle: 'term-1' },
            observation: { exactWorker: true, status: 'exited' },
            terminalResource: {
              terminalHandle: 'term-1',
              worktreeId: 'wt-1',
              originDispatchId: 'dispatch-terminal',
              ownerDispatchId: 'dispatch-terminal',
              releaseState: 'released',
            },
          },
        };
      }) as unknown as typeof runOrcaJson,
    });

    const observed = adapter.observeAssignmentLifecycle({ provider: 'orca', bindingKey: 'dispatch-terminal' });
    expect(observed.status).toBe('ok');
    if (observed.status !== 'ok') throw new Error(observed.reason);
    expect(observed.value.kind).toBe('terminal');
    expect(calls).toEqual([['orchestration', 'worker-show', '--dispatch', 'dispatch-terminal']]);
    expect(calls.some((args) => args[0] === 'orchestration' && args[1] === 'send')).toBe(false);
  });
});


// #2928: the reported LeoPoker incident supplies only these facts. All identities
// and remaining fields below are synthetic; this is not a captured handoff.
const incident860 = {
  recordedAtUtc: '2026-12-04T12:19:00.000Z',
  reason: 'target_unresolved',
  role: 'worker',
  issueNumber: 860,
  assignmentId: 'wa-fixture-860',
} as const;

function episodeFixture(projectId = 'leopoker') {
  const { root, store, ledger } = fixture();
  const repository = 'fixture/' + projectId;
  const handoffFile = path.join(root, 'fleet-reconciliation-handoff.json');
  const episodeFile = path.join(root, 'fleet-escalation-episodes.json');
  const defectLog = path.join(root, 'defects.log');
  const selectedProjectFile = path.join(root, 'selected.env');
  const epochPath = path.join(root, 'epoch.json');
  const env: NodeJS.ProcessEnv = {
    ORCHESTRATOR_CUTOVER_EPOCH_AUTHORITY: epochPath,
    ORCHESTRATOR_CUTOVER_EPOCH_ID: 'epoch-fixture-2928',
    ORCHESTRATOR_CUTOVER_NONCE: 'nonce-fixture-2928',
  };
  writeFileSync(epochPath, JSON.stringify({
    schemaVersion: 1, currentEpochId: env.ORCHESTRATOR_CUTOVER_EPOCH_ID,
    records: [{ epochId: env.ORCHESTRATOR_CUTOVER_EPOCH_ID,
      nonce: env.ORCHESTRATOR_CUTOVER_NONCE, hostId: 'host-fixture',
      repoRoot: process.cwd(), installedCommitSha: 'a'.repeat(40), snapshotDigests: {},
      importDigests: {}, registryHash: 'a', preCommitLogDigest: 'b',
      commitAt: incident860.recordedAtUtc }],
  }));
  writeFileSync(defectLog, 'existing log\n');
  writeFileSync(selectedProjectFile, 'OPK_RUN_ID=run_fixture_2928\nORCH_HANDLE=coord-fixture\n');
  const row: WorkerAssignment = {
    ...assignment(11), projectId, repository, role: incident860.role,
    issueNumber: incident860.issueNumber, assignmentId: incident860.assignmentId,
    taskId: 'fixture-task-860', bindingKey: 'fixture-dispatch-860',
    createdAtUtc: incident860.recordedAtUtc,
  };
  const coordinator: RuntimeWorker = {
    identity: { runtime: 'orca', id: 'coord-fixture', generation: 'coord-generation' },
    workspacePath: root, title: null, provenance: 'internal',
  };
  const paneTexts: string[] = [];
  let lifecycle: 'gone' | 'active' | 'unknown' = 'gone';
  let owned = true;
  let ambiguous = false;
  let revision = 0;
  const adapter = new class extends DeterministicRuntimeAdapter {
    observeAssignmentLifecycle(input: { bindingKey: string }): RuntimeResult<RuntimeAssignmentLifecycleObservation> {
      if (lifecycle === 'unknown') return runtimeFailure('find_worker', 'fixture_unavailable');
      if (lifecycle === 'gone') return { status: 'ok', value: { kind: 'gone', evidence: 'producer_exact_absence' } };
      return { status: 'ok', value: { kind: 'active', worker: {
        identity: { runtime: 'orca', id: input.bindingKey, generation: 'worker-generation' },
        workspacePath: root, title: null, provenance: 'internal',
      } } };
    }
    override findWorkerById(id: string): RuntimeResult<RuntimeWorker | null> {
      return { status: 'ok', value: id === coordinator.identity.id ? coordinator : null };
    }
    override findWorker(identity: RuntimeWorkerIdentity): RuntimeResult<RuntimeWorker | null> {
      return { status: 'ok', value: sameRuntimeWorker(identity, coordinator.identity) ? coordinator : null };
    }
    override dispatchInput(input: { worker: RuntimeWorkerIdentity; text?: string }): RuntimeDispatchResult {
      expect(input.worker).toEqual(coordinator.identity);
      paneTexts.push(input.text ?? '');
      return ambiguous ? { status: 'dispatch_unknown', reason: 'fixture_lost_receipt' } : { status: 'dispatched' };
    }
    override spawnWorker(): never { throw new Error('unexpected worker spawn'); }
    override stopWorker(): never { throw new Error('unexpected worker stop'); }
    override removeWorkspace(): never { throw new Error('unexpected workspace removal'); }
  }();
  function seed(rows: readonly WorkerAssignment[], protectedRow?: WorkerAssignment): void {
    const state: WorkerAssignmentStore = {
      schema: WORKER_ASSIGNMENT_STORE_SCHEMA, revision: ++revision,
      assignments: Object.fromEntries(rows.map((item) => [workerAssignmentKey(item.taskId, item.bindingKey), item])),
      ...(protectedRow ? { operatorPrimary: {
        route: 'operator-primary', taskId: protectedRow.taskId, bindingKey: protectedRow.bindingKey,
        assignmentId: protectedRow.assignmentId, assignmentGeneration: protectedRow.generation,
      } } : {}),
    };
    writeFileSync(store, JSON.stringify(state));
  }
  function settle(...rows: WorkerAssignment[]): void {
    writeFileSync(ledger, JSON.stringify({ notified: Object.fromEntries(rows.map((item) => [item.bindingKey, 'sent:fixture'])) }));
  }
  function current() {
    return currentWorkerAssignmentByDeliverable(store, row.taskId, row.bindingKey);
  }
  function defects(): string[] {
    const lines = readFileSync(defectLog, 'utf8').trimEnd().split('\n');
    expect(lines.shift()).toBe('existing log');
    return lines;
  }
  const diagnostics: string[] = [];
  async function boundary(options: {
    generation?: string;
    observerFailed?: boolean;
    outcomes?: FleetNudgeUnitOutcome;
    startupReason?: FleetReconciliationReason;
    afterSweep?: () => void;
    interrupt?: boolean;
    lifecycleAdapter?: OrcaTaskRuntimeAdapter;
  } = {}): Promise<SchedulerBoundary> {
    const sweep = await reconcileWorkerAssignments({ file: store, repository, adapter: options.lifecycleAdapter ?? adapter,
      terminalMailDeps: { ledgerPath: ledger, deliverMessage: null } });
    const bindings = buildFleetAssignmentBindings(sweep.bindings);
    if (!bindings) throw new Error('fixture binding collision');
    options.afterSweep?.();
    const generation = options.generation ?? 'sg-fixture-a';
    const activationLineage = 'al-fixture-2928';
    const routeEscalation = createSchedulerEpisodeRouter({
      projectId, repository, handoffFile, sweep, bindings,
      startupReason: options.startupReason,
      readCurrent: () => listCurrentWorkerAssignmentRecords(store),
      currentStoreExists: () => existsSync(store),
      // The existing proof seam supplies the selected Run owner witness offline.
      // The exact current pointer is still read from the real assignment store.
      protectionOwner: (subject) => {
        const exact = () => {
          const pointer = readOperatorPrimaryBinding(store, { projectId, repository });
          return owned && pointer.ok && pointer.status === 'binding_current'
            && sameWorkerAssignmentIdentity(pointer.assignment, subject)
            && pointer.assignment.deadObservationTicks === subject.deadObservationTicks;
        };
        return exact() ? exact : undefined;
      },
      defectLog, diagnostic: (message) => diagnostics.push(message),
    });
    return {
      routeEscalation, projectId, repository, activationLineage, assignmentLifecycleSweep: sweep,
      listCandidates: () => [], listReviewRuns: () => [],
      readCurrentPr: async () => { throw new Error('unexpected PR read'); },
      readChecks: async () => { throw new Error('unexpected check read'); },
      start: async () => { throw new Error('unexpected review start'); },
      fleetObserver: {
        schedulerGeneration: generation,
        tick: async (input) => ({
          result: options.observerFailed ? 'observer-failed' : 'census-published-observer-only',
          status: options.observerFailed ? 'failed' : 'complete',
          snapshotCommitted: !options.observerFailed, snapshotPath: path.join(root, 'observer.json'),
          schedulerGeneration: generation, tickSequence: input.tickSequence ?? 1,
          effectiveBudgetMs: 100, schedulerReturnedWithinBudget: true,
          staleCompletionRejected: false, fleetCapFailClosed: false, goneSemanticsClosed: true,
          exceptionCollisionRejected: false, zeroActuation: true,
        }),
      },
      fleetNudgeActuator: {
        tick: async (input) => ({
          result: options.observerFailed ? 'observer-untrusted' : 'one-budgeted-gated-nudge-per-new-eligible-episode',
          status: options.observerFailed ? 'failed' : 'complete',
          schedulerGeneration: generation, tickSequence: input.tickSequence,
          effectiveS2BudgetMs: 100, settlementReserveMs: 10,
          candidateOrder: bindings.map((item) => item.unitRef),
          outcomes: options.outcomes ? bindings.map((item) => ({
            unitRef: item.unitRef, class: 'idle', outcome: options.outcomes!,
          })) : [],
          claimStarts: 0, sendAttempts: 0, dispatched: 0,
          returnedWithinBudget: true, targetBindingAvailable: bindings.length > 0,
        }),
      },
      publishHandoff: ({ reason, schedulerGeneration, tickSequence, assignment: subject, reconciliations }) => {
        return publishFleetReconciliationHandoff({
          file: handoffFile, projectId, repository, activationLineage, schedulerGeneration,
          tickSequence, reason, episodePolicy: 1, reconciliations,
          ...(subject ? { role: 'worker', issueNumber: subject.issueNumber, taskId: subject.taskId,
            assignmentId: subject.assignmentId, assignmentGeneration: subject.generation } : {}),
        });
      },
      fleetEscalation: async (invocation) => {
        if (options.interrupt && invocation.admission) {
          // Simulate process death at the existing delivery boundary, after the
          // router has returned its admission but before any pane effect.
          expect(JSON.parse(readFileSync(episodeFile, 'utf8')).memory.rows).toEqual(
            expect.arrayContaining([expect.objectContaining({ number: invocation.admission.number, reserved: true })]));
          throw new Error('fixture_interrupted_before_effect');
        }
        return runFleetEscalationDelivery({
          ...invocation, selectedProjectFile, primaryRoot: root,
          readRunCoordinator: (runId) => runId === 'run_fixture_2928' ? coordinator.identity.id : undefined,
          selectAdapter: async () => adapter,
        });
      },
    };
  }
  async function run(snapshot: SchedulerBoundary) {
    const previous = process.env.OPK_SCHEDULER_TICK_PHASE_LOG;
    process.env.OPK_SCHEDULER_TICK_PHASE_LOG = path.join(root, 'phases.jsonl');
    try { return await runSchedulerTick(snapshot, env); }
    finally {
      if (previous === undefined) delete process.env.OPK_SCHEDULER_TICK_PHASE_LOG;
      else process.env.OPK_SCHEDULER_TICK_PHASE_LOG = previous;
    }
  }
  async function tick(options?: Parameters<typeof boundary>[0]) {
    return run(await boundary(options));
  }
  return { row, root, store, handoffFile, episodeFile, repository, projectId, ledger, env,
    seed, settle, current, defects, paneTexts, diagnostics, boundary, run, tick,
    active: () => { lifecycle = 'active'; }, gone: () => { lifecycle = 'gone'; },
    unknown: () => { lifecycle = 'unknown'; }, withoutOwner: () => { owned = false; },
    ambiguous: () => { ambiguous = true; } };
}

describe('Issue #2928 fresh scheduler episode regression', () => {
  it('LeoPoker #860 incident-shaped three fresh ticks retire the exact row without a coordinator publication', async () => {
    const f = episodeFixture();
    f.seed([f.row]);
    // Legacy diagnostic handoff, deliberately not a replayable send request.
    expect(publishFleetReconciliationHandoff({
      file: f.handoffFile, projectId: f.projectId, repository: f.repository,
      activationLineage: 'al-fixture', schedulerGeneration: 'sg-fixture-legacy', tickSequence: 1,
      reason: incident860.reason, role: incident860.role, issueNumber: incident860.issueNumber,
      assignmentId: incident860.assignmentId, assignmentGeneration: f.row.generation, taskId: f.row.taskId,
      now: () => new Date(incident860.recordedAtUtc),
    }).ok).toBe(true);
    for (let n = 1; n <= 3; n += 1) {
      const tick = await f.tick({ generation: 'sg-fresh-' + n });
      expect(tick.assignmentLifecycleSweep?.counts.retired).toBe(n === 3 ? 1 : 0);
      if (n < 3) {
        expect(f.current()).toMatchObject({ assignmentId: f.row.assignmentId, generation: f.row.generation, deadObservationTicks: n });
        expect(tick.fleetEscalation).toMatchObject({ reason: 'target_unresolved', attemptCount: 0, publication: 'not_attempted' });
      } else expect(f.current()).toBeNull();
      expect(f.paneTexts).toHaveLength(0);
      expect(f.defects()).toEqual([]);
    }
  });

  it('routes equal bounded retirement progress to one owner publication or one typed internal defect on the third fresh tick', async () => {
    const protectedFixture = episodeFixture();
    const internal = episodeFixture('appliedin');
    const protectedRow = { ...protectedFixture.row, deadObservationTicks: 3 };
    const internalRow = { ...internal.row, deadObservationTicks: 3 };
    protectedFixture.seed([protectedFixture.row], protectedFixture.row);
    for (let n = 1; n <= 2; n += 1) {
      const pending = await protectedFixture.tick();
      expect(pending.assignmentLifecycleSweep?.reconciliations[0]?.retirementFailure).toBeUndefined();
      expect(protectedFixture.current()?.deadObservationTicks).toBe(n);
      expect(protectedFixture.paneTexts).toEqual([]);
    }
    internal.seed([internalRow]);
    for (let n = 1; n <= 5; n += 1) {
      const actionable = await protectedFixture.tick();
      expect(actionable.assignmentLifecycleSweep?.reconciliations[0]?.retirementFailure)
        .toEqual({ result: { ok: false, reason: 'assignment_protected' }, terminalMailSettled: false });
      expect(protectedFixture.paneTexts).toHaveLength(1);
      expect(actionable.fleetEscalation?.attemptCount).toBe(n === 1 ? 1 : 0);
      expect(protectedFixture.current()).toEqual(protectedRow);
      expect(protectedFixture.defects()).toEqual([]);
      setWorkerAssignmentAtomicReplaceTestHook((phase) => {
        if (phase === 'before_write') throw new Error('fixture_retirement_write_failure');
      });
      try {
        const failed = await internal.tick();
        expect(failed.assignmentLifecycleSweep?.reconciliations[0]?.retirementFailure)
          .toEqual({ result: { ok: false, reason: 'assignment_retire_write_failed' }, terminalMailSettled: false });
        expect(failed.fleetEscalation).toMatchObject({ attemptCount: 0, publication: 'not_attempted' });
      } finally { setWorkerAssignmentAtomicReplaceTestHook(); }
      expect(internal.current()).toEqual(internalRow);
      expect(internal.paneTexts).toHaveLength(0);
      expect(internal.defects()).toHaveLength(n < 3 ? 0 : 1);
    }
    expect(internal.defects()[0]).toContain('reason=assignment_retire_write_failed');
    expect(internal.defects()[0]).not.toContain(internalRow.taskId);
    expect(protectedFixture.paneTexts[0]).toContain('Issue #860 (worker)');
    expect(protectedFixture.paneTexts[0]).toContain('resolve pointer protection');
    expect(protectedFixture.paneTexts[0]).not.toContain(protectedRow.assignmentId);
  });

  it('settled-mail direct protection alerts once across five fresh ticks and generation changes, only positive recovery re-arms', async () => {
    const f = episodeFixture();
    f.seed([f.row], f.row);
    f.settle(f.row);
    const ledgerBytes = readFileSync(f.ledger, 'utf8');
    for (let n = 1; n <= 5; n += 1) {
      const result = await f.tick({ generation: n < 3 ? 'sg-a' : 'sg-b' });
      expect(result.assignmentLifecycleSweep?.reconciliations[0]?.retirementFailure?.terminalMailSettled).toBe(true);
      expect(result.fleetEscalation).toMatchObject({ attemptCount: n === 1 ? 1 : 0, publication: n === 1 ? 'submitted' : 'not_attempted' });
      expect(f.current()).not.toHaveProperty('deadObservationTicks');
      expect(f.paneTexts).toHaveLength(1);
    }
    expect(readFileSync(f.ledger, 'utf8')).toBe(ledgerBytes);

    // A truncated diagnostic is not a complete current-assignment census.
    const unrelated = Array.from({ length: 300 }, (_, index) => ({
      assignmentId: 'wa-unrelated-' + index, assignmentGeneration: 1,
      issueNumber: index + 1, taskId: 'fixture-other-' + index, reason: 'target_unresolved' as const,
    }));
    unrelated.push({ assignmentId: f.row.assignmentId, assignmentGeneration: f.row.generation,
      issueNumber: f.row.issueNumber, taskId: f.row.taskId, reason: 'target_unresolved' });
    expect(publishFleetReconciliationHandoff({ file: f.handoffFile, projectId: f.projectId, repository: f.repository,
      activationLineage: 'al-fixture-2928', schedulerGeneration: 'sg-truncated', tickSequence: 1,
      ...unrelated[0]!, reconciliations: unrelated, episodePolicy: 1 }).ok).toBe(true);
    const truncated = readFleetReconciliationHandoff(f.handoffFile)!;
    expect(truncated.reconciliationCount).toBe(unrelated.length);
    expect(truncated.reconciliations?.some((item) => item.assignmentId === f.row.assignmentId)).toBe(false);
    // Missing store, failed lifecycle, and failed observer are not clearance.
    const saved = readFileSync(f.store, 'utf8');
    rmSync(f.store);
    await f.tick();
    writeFileSync(f.store, saved);
    f.unknown();
    await f.tick();
    f.active();
    await f.tick({ observerFailed: true });
    f.gone();
    await f.tick();
    expect(f.paneTexts).toHaveLength(1);

    f.active();
    const cachedRecovery = await f.boundary();
    expect((await f.run(cachedRecovery)).assignmentLifecycleSweep?.counts.active).toBe(1);
    f.gone();
    expect((await f.tick()).fleetEscalation).toMatchObject({ attemptCount: 1, publication: 'submitted' });
    // Reusing the now-stale active snapshot must not clear the new occurrence.
    await f.run(cachedRecovery);
    await f.tick();
    expect(f.paneTexts).toHaveLength(2);
    expect(f.paneTexts[0]).not.toEqual(f.paneTexts[1]);
    expect(f.defects()).toEqual([]);
  });

  it('keeps an exact parked live terminal out of target_unresolved publication and clears its prior dead protection episode (#2936)', async () => {
    const f = episodeFixture();
    f.seed([f.row], f.row);
    f.settle(f.row);
    expect((await f.tick()).fleetEscalation).toMatchObject({ reason: 'target_unresolved', publication: 'submitted', attemptCount: 1 });
    const terminal = { handle: 'term-parked', incarnationId: 'generation-parked',
      worktreePath: f.root, status: 'running' };
    let observable = true;
    const lifecycleAdapter = new OrcaTaskRuntimeAdapter({ runJson: ((args: readonly string[]): OrcaJsonResponse => {
      const operation = args.slice(0, 2).join(' ');
      if (operation === 'orchestration worker-show') return { ok: true, result: {
        dispatch: { status: 'dispatched', last_heartbeat_at: new Date(Date.now() - 11 * 60_000).toISOString() },
        worker: { agent_terminal_handle: terminal.handle, state: 'ready', stage: 'input_accepted' },
        terminal: { handle: terminal.handle, incarnationId: terminal.incarnationId },
        observation: { exactWorker: true, status: 'live' },
      } };
      if (operation === 'terminal show' && observable) return { ok: true, result: { terminal } };
      return { ok: false, error: { code: 'terminal_not_found', message: 'synthetic unavailable' } };
    }) as never });
    for (let n = 0; n < 5; n += 1) {
      const result = await f.tick({ lifecycleAdapter });
      expect(result.assignmentLifecycleSweep).toMatchObject({ status: 'ok', bindings: [],
        liveUnreadyAssignments: [f.row], reconciliations: [], counts: { active: 1, unresolved: 0, retired: 0 } });
      expect(result.orchestratorRequired).toBeFalsy();
      expect(result.fleetEscalation).toBeUndefined();
      expect(f.current()).toEqual(f.row);
      expect(f.paneTexts).toHaveLength(1);
    }
    expect(JSON.parse(readFileSync(f.episodeFile, 'utf8')).memory.rows).toEqual([]);
    observable = false;
    const missing = await f.tick({ lifecycleAdapter });
    expect(missing.assignmentLifecycleSweep?.reconciliations).toEqual([
      { assignment: f.row, reason: 'target_unresolved', internalFailure: 'target_unresolved' },
    ]);
    expect(missing.fleetEscalation).toMatchObject({ reason: 'target_unresolved', publication: 'not_attempted', attemptCount: 0 });
    expect(f.paneTexts).toHaveLength(1);
    // Positive live observation ended the old dead/protected episode;
    // a newly established actual protected retirement is independently eligible.
    expect((await f.tick()).fleetEscalation).toMatchObject({ reason: 'target_unresolved', publication: 'submitted', attemptCount: 1 });
    expect(f.paneTexts).toHaveLength(2);
    await f.tick();
    expect(f.paneTexts).toHaveLength(2);
  });

  it('settled-mail direct success is silent and unknown owner protection never acquires an action', async () => {
    const success = episodeFixture();
    success.seed([success.row]);
    success.settle(success.row);
    expect((await success.tick()).assignmentLifecycleSweep?.counts.retired).toBe(1);
    expect(success.current()).toBeNull();
    expect(success.paneTexts).toEqual([]);
    const noOwner = episodeFixture();
    noOwner.seed([noOwner.row], noOwner.row);
    noOwner.settle(noOwner.row);
    noOwner.withoutOwner();
    for (let n = 1; n <= 4; n += 1) {
      expect((await noOwner.tick()).fleetEscalation).toMatchObject({ attemptCount: 0, publication: 'not_attempted' });
      expect(noOwner.defects()).toHaveLength(n < 3 ? 0 : 1);
    }
    expect(noOwner.paneTexts).toEqual([]);
    expect(noOwner.current()).toEqual(noOwner.row);
  });

  it('isolates identical assignment keys in separate project roots', async () => {
    const a = episodeFixture('leopoker'), b = episodeFixture('appliedin');
    for (const f of [a, b]) {
      f.seed([f.row], f.row);
      f.settle(f.row);
      expect((await f.tick()).fleetEscalation).toMatchObject({ publication: 'submitted', attemptCount: 1 });
      await f.tick();
      expect(f.paneTexts).toHaveLength(1);
      expect(f.paneTexts[0]).toContain(f.projectId + ' — Issue #860');
    }
    expect(a.row.assignmentId).toBe(b.row.assignmentId);
    expect(a.row.taskId).toBe(b.row.taskId);
    expect(a.episodeFile).not.toBe(b.episodeFile);
  });

  it('reserves before delivery and does not replay an interrupted or ambiguous publication after restart', async () => {
    for (const interrupted of [true, false]) {
      const f = episodeFixture();
      f.seed([f.row], f.row);
      f.settle(f.row);
      if (interrupted) {
        await expect(f.tick({ interrupt: true })).rejects.toThrow('fixture_interrupted_before_effect');
      } else {
        f.ambiguous();
        expect((await f.tick()).fleetEscalation).toMatchObject({ attemptCount: 1, publication: 'ambiguous' });
      }
      expect(f.paneTexts).toHaveLength(interrupted ? 0 : 1);
      for (let n = 0; n < 4; n += 1) {
        expect((await f.tick({ generation: 'sg-restarted' })).fleetEscalation)
          .toMatchObject({ attemptCount: 0, publication: 'not_attempted' });
      }
      expect(f.paneTexts).toHaveLength(interrupted ? 0 : 1);
    }
  });

  it('selects both same-Issue dispatch-unknown subjects on separate ticks without starving the second', async () => {
    const f = episodeFixture();
    const second = { ...f.row, assignmentId: 'wa-fixture-second', taskId: 'fixture-task-second', bindingKey: 'fixture-dispatch-second' };
    f.seed([f.row, second]);
    f.active();
    expect((await f.tick({ outcomes: 'dispatch_unknown' })).fleetEscalation)
      .toMatchObject({ reason: 'dispatch_unknown', attemptCount: 1, publication: 'submitted' });
    const first = readFleetReconciliationHandoff(f.handoffFile)!;
    expect(first.reconciliationCount).toBe(2);
    expect((await f.tick()).fleetEscalation).toMatchObject({ reason: 'dispatch_unknown', attemptCount: 1, publication: 'submitted' });
    const next = readFleetReconciliationHandoff(f.handoffFile)!;
    expect(new Set([first.assignmentId, next.assignmentId])).toEqual(new Set([f.row.assignmentId, second.assignmentId]));
    expect(f.paneTexts).toHaveLength(2);
    expect(f.paneTexts[0]).not.toBe(f.paneTexts[1]);
    expect(f.paneTexts.every((line) => line.includes('prior worker dispatch outcome is unknown') && line.includes('do not resend blindly'))).toBe(true);
    const saved = JSON.parse(readFileSync(f.episodeFile, 'utf8')).memory.rows;
    for (const handoff of [first, next]) {
      const reference = saved.find((item: { subject?: { assignmentId: string } }) => item.subject?.assignmentId === handoff.assignmentId);
      expect(reference).toMatchObject({ reserved: true, subject: { taskId: handoff.taskId } });
      expect(f.paneTexts.some((line) => line.includes('condition ' + reference.number + ':'))).toBe(true);
    }
    await f.tick();
    await f.tick({ outcomes: 'dispatch_unknown' });
    expect(f.paneTexts).toHaveLength(2);
  });

  it('withholds a stale subject replaced between the lifecycle snapshot and route selection', async () => {
    const f = episodeFixture();
    f.seed([f.row], f.row);
    f.settle(f.row);
    const replacement = { ...f.row, assignmentId: 'wa-fixture-replacement', generation: 2 };
    const stale = await f.tick({ afterSweep: () => f.seed([replacement], replacement) });
    expect(stale.fleetEscalation).toMatchObject({ attemptCount: 0, publication: 'not_attempted' });
    expect(f.current()).toEqual(replacement);
    expect(f.paneTexts).toEqual([]);
    expect((await f.tick()).fleetEscalation).toMatchObject({ attemptCount: 1, publication: 'submitted' });
    expect(readFleetReconciliationHandoff(f.handoffFile)?.assignmentId).toBe(replacement.assignmentId);
  });

  it('cached scheduler lifecycle evidence cannot advance the defect streak; fresh boundaries can', async () => {
    const f = episodeFixture();
    f.seed([f.row], f.row);
    f.settle(f.row);
    f.withoutOwner();
    const cached = await f.boundary();
    for (let n = 0; n < 5; n += 1) {
      await f.run(cached);
      expect(f.defects()).toEqual([]);
    }
    await f.tick();
    expect(f.defects()).toEqual([]);
    await f.tick();
    expect(f.defects()).toHaveLength(1);
    expect(f.paneTexts).toEqual([]);
  });

  it.each(['target_stale', 'observer_untrusted', 'assignment_untrusted', 'remote_not_applicable',
    'runtime_unavailable', 'effect_untrusted'] as const)('routes %s without pane sends through the scheduler, preserving diagnostic evidence', async (reason) => {
    const f = episodeFixture();
    f.seed([{ ...f.row, kind: reason === 'remote_not_applicable' ? 'remote' : 'local' }]);
    f.active();
    const options: Parameters<typeof f.tick>[0] =
      reason === 'target_stale' ? { outcomes: 'revalidation_failed' }
        : reason === 'observer_untrusted' ? { observerFailed: true }
          : reason === 'effect_untrusted' ? { outcomes: 'claim_untrusted' }
            : reason === 'assignment_untrusted' || reason === 'runtime_unavailable' ? { startupReason: reason } : {};
    for (let n = 1; n <= 4; n += 1) {
      const result = await f.tick(options);
      expect(result.fleetEscalation).toMatchObject({ reason, attemptCount: 0, publication: 'not_attempted' });
      expect(readFleetReconciliationHandoff(f.handoffFile)?.reason).toBe(reason);
      expect(f.paneTexts).toEqual([]);
      expect(f.defects()).toHaveLength(reason === 'remote_not_applicable' || n < 3 ? 0 : 1);
    }
    if (reason === 'observer_untrusted' || reason === 'runtime_unavailable' || reason === 'assignment_untrusted') {
      expect(readFleetReconciliationHandoff(f.handoffFile)).not.toHaveProperty('assignmentId');
    }
  });
});
