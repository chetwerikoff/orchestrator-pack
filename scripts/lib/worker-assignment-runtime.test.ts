// @vitest-ci-lane light
// @vitest-pre-topology-seconds 60

import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { RuntimeAdapter } from '../runtime/contracts.ts';
import { DeterministicRuntimeAdapter } from '../runtime/test-adapter.ts';
import { OrcaTaskRuntimeAdapter } from '../orca-runtime/task-adapter.ts';
import type { OrcaJsonResponse } from '../orca-runtime/native.ts';
import { readTerminalGoneDispatch } from '../pr2-foundation/supervised-worker-start.ts';
import {
  publishCurrentWorkerAssignment,
  resolveWorkerAssignmentStorePath,
  type WorkerAssignment,
} from './worker-assignment-store.ts';
import {
  admitCurrentWorkerAssignmentReplacement,
  observeCurrentWorkerAssignmentLifecycle,
  resolveCurrentWorkerAssignmentBindings,
  resolveCurrentWorkerAssignmentTarget,
} from './worker-assignment-runtime.ts';

const roots: string[] = [];

function assignmentFile(): string {
  const root = mkdtempSync(path.join(tmpdir(), 'opk-1416-runtime-'));
  roots.push(root);
  const env: NodeJS.ProcessEnv = { ...process.env, OPK_BASE_DIR: root };
  return resolveWorkerAssignmentStorePath('orchestrator-pack', env);
}

async function publish(file: string, input: {
  kind?: 'local' | 'remote';
  taskId?: string;
  provider?: string;
  bindingKey: string;
}): Promise<WorkerAssignment> {
  const result = await publishCurrentWorkerAssignment({
    file,
    repository: 'chetwerikoff/orchestrator-pack',
    issueNumber: 1416,
    taskId: input.taskId ?? 'task-1416',
    kind: input.kind ?? 'local',
    provider: input.provider ?? 'orca',
    bindingKey: input.bindingKey,
    role: 'worker',
  });
  if (!result.ok) throw new Error(result.reason);
  return result.assignment;
}

function runtimeWith(
  resolution: ReturnType<NonNullable<RuntimeAdapter['resolveAssignmentWorker']>>,
) {
  const base = new DeterministicRuntimeAdapter();
  const spawned = base.spawnWorker({
    title: 'worker-1416',
    command: 'cursor-agent',
    workspace: '/tmp/worktree-1416',
  });
  if (spawned.status !== 'ok') throw new Error('test worker spawn failed');
  const adapter = base as unknown as RuntimeAdapter;
  Object.defineProperty(adapter, 'resolveAssignmentWorker', {
    configurable: true,
    value: vi.fn(() => resolution),
  });
  return { adapter, worker: spawned.value };
}

function currentOrcaHeartbeat(ageMs = 60_000): string {
  return new Date(Date.now() - ageMs).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/u, '');
}

function terminallyFailedExactLiveRetainedShow(handle = 'term-retained') {
  return {
    observation: { exactWorker: true, status: 'live' },
    dispatch: { status: 'failed', last_heartbeat_at: null },
    terminal: { handle },
    worker: { agent_terminal_handle: handle },
    terminalResource: { releaseState: 'retained', terminalHandle: handle, worktreeId: 'repo::assignment-retained', originDispatchId: 'dispatch-1', ownerDispatchId: 'dispatch-1' },
  } as const;
}

function missingRetainedWorkerShow() {
  return {
    observation: { exactWorker: false, status: 'missing' },
    dispatch: { status: 'failed', last_heartbeat_at: null },
    terminal: null,
    worker: { agent_terminal_handle: 'term-missing' },
    terminalResource: { releaseState: 'retained', terminalHandle: 'term-missing', worktreeId: 'repo::assignment-missing', originDispatchId: 'dispatch-1', ownerDispatchId: 'dispatch-1' },
  } as const;
}

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('WorkerAssignment runtime target truth', () => {
  it('preserves an exact resolved RuntimeWorker only while the logical assignment is current', async () => {
    const file = assignmentFile();
    const assignment = await publish(file, { bindingKey: 'dispatch-1' });
    const runtime = runtimeWith({ status: 'ok', value: { kind: 'gone' } });
    Object.defineProperty(runtime.adapter, 'resolveAssignmentWorker', {
      configurable: true,
      value: vi.fn(() => ({ status: 'ok', value: { kind: 'resolved', worker: runtime.worker } })),
    });

    expect(resolveCurrentWorkerAssignmentTarget({
      file,
      expected: assignment,
      adapter: runtime.adapter,
    })).toEqual({ status: 'resolved', assignment, worker: runtime.worker });
  });

  it('preserves affirmative exact-target gone evidence without widening fleet handoff vocabulary', async () => {
    const file = assignmentFile();
    const assignment = await publish(file, { bindingKey: 'dispatch-gone' });
    const { adapter } = runtimeWith({ status: 'ok', value: { kind: 'gone' } });

    expect(resolveCurrentWorkerAssignmentTarget({ file, expected: assignment, adapter }))
      .toEqual({ status: 'gone', assignment });
    expect(resolveCurrentWorkerAssignmentBindings({
      file,
      repository: 'chetwerikoff/orchestrator-pack',
      adapter,
    })).toEqual({
      status: 'ok',
      bindings: [],
      reconciliations: [{ assignment, reason: 'target_unresolved' }],
    });
  });

  it('keeps runtime failure and generic unresolved evidence fail-closed', async () => {
    const file = assignmentFile();
    const assignment = await publish(file, { bindingKey: 'dispatch-unresolved' });
    const { adapter } = runtimeWith({
      status: 'failed',
      operation: 'resolve_assignment_worker',
      reason: 'assignment_target_unresolved',
    });

    expect(resolveCurrentWorkerAssignmentTarget({ file, expected: assignment, adapter }))
      .toEqual({ status: 'target_unresolved' });
    expect(resolveCurrentWorkerAssignmentBindings({
      file,
      repository: 'chetwerikoff/orchestrator-pack',
      adapter,
    })).toEqual({
      status: 'ok',
      bindings: [],
      reconciliations: [{ assignment, reason: 'target_unresolved' }],
    });
  });

  it('treats remote ownership as not_applicable without consulting local runtime', async () => {
    const file = assignmentFile();
    const assignment = await publish(file, {
      kind: 'remote',
      taskId: 'task-remote',
      provider: 'browser-gpt',
      bindingKey: 'remote-task-1',
    });
    const runtime = runtimeWith({ status: 'ok', value: { kind: 'gone' } });

    expect(resolveCurrentWorkerAssignmentTarget({
      file,
      expected: assignment,
      adapter: runtime.adapter,
    })).toEqual({ status: 'remote_not_applicable', assignment });
    expect(runtime.adapter.resolveAssignmentWorker).not.toHaveBeenCalled();
  });
});

describe('real Orca assignment target resolution', () => {
  it('resolves exact live Dispatch only after a current producer-shaped dispatch heartbeat', async () => {
    const file = assignmentFile();
    const assignment = await publish(file, { bindingKey: 'dispatch-active' });
    const activeWorker = {
      agent_terminal_handle: 'term-active',
      state: 'ready',
      stage: 'input_accepted',
    } as const;
    const activeDispatch = {
      status: 'dispatched',
      last_heartbeat_at: currentOrcaHeartbeat(),
    } as const;
    const activeObservation = { exactWorker: true, status: 'live' } as const;
    const activeTerminal = {
      handle: 'term-active',
      incarnationId: 'generation-active',
      worktreePath: '/tmp/worktree-active',
      title: 'active',
      status: 'running',
    } as const;
    const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse => {
      const operation = `${args[0] ?? ''} ${args[1] ?? ''}`;
      if (operation === 'orchestration worker-show') {
        return {
          ok: true,
          result: {
            dispatch: activeDispatch,
            worker: activeWorker,
            terminal: { handle: 'term-active' },
            observation: activeObservation,
          },
        };
      }
      if (operation === 'terminal show') {
        return {
          ok: true,
          result: {
            terminal: activeTerminal,
          },
        };
      }
      if (operation === 'terminal list') {
        return {
          ok: true,
          result: { terminals: [activeTerminal] },
        };
      }
      if (operation === 'terminal wait') {
        return {
          ok: true,
          result: { wait: { status: 'running', satisfied: true } },
        };
      }
      return { ok: false, error: { code: 'unexpected_operation', message: operation } };
    });
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });

    const result = resolveCurrentWorkerAssignmentTarget({ file, expected: assignment, adapter });
    expect(result.status).toBe('resolved');
    if (result.status === 'resolved') {
      expect(result.worker.identity).toEqual({
        runtime: 'orca',
        id: 'term-active',
        generation: 'generation-active',
      });
    }
    expect(await admitCurrentWorkerAssignmentReplacement({
      file,
      expected: assignment,
      adapter,
    })).toMatchObject({
      status: 'skipped_live',
      reason: 'runtime_idle',
    });
    expect(runJson.mock.calls.some((call) => {
      const operation = `${call[0]?.[0] ?? ''} ${call[0]?.[1] ?? ''}`;
      return operation === 'terminal close' || operation === 'terminal release';
    })).toBe(false);
  });

  it('retains a parked exact live terminal without making it actionable or replaceable (#2936)', async () => {
    const file = assignmentFile();
    const assignment = await publish(file, { bindingKey: 'dispatch-parked' });
    const terminal = {
      handle: 'term-parked', incarnationId: 'generation-parked',
      worktreePath: '/tmp/worktree-parked', status: 'running',
    };
    const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse => {
      if (args.slice(0, 2).join(' ') === 'orchestration worker-show') return { ok: true, result: {
        dispatch: { status: 'dispatched', last_heartbeat_at: currentOrcaHeartbeat(11 * 60_000) },
        worker: { agent_terminal_handle: terminal.handle, state: 'ready', stage: 'input_accepted' },
        terminal: { handle: terminal.handle, incarnationId: terminal.incarnationId },
        observation: { exactWorker: true, status: 'live' },
      } };
      if (args.slice(0, 2).join(' ') === 'terminal show') return { ok: true, result: { terminal } };
      return { ok: false, error: { code: 'unexpected_operation', message: args.join(' ') } };
    });
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });
    expect(observeCurrentWorkerAssignmentLifecycle({ file, expected: assignment, adapter })).toEqual({
      status: 'live_unready', assignment,
      identity: { runtime: 'orca', id: terminal.handle, generation: terminal.incarnationId },
    });
    expect(resolveCurrentWorkerAssignmentTarget({ file, expected: assignment, adapter })).toEqual({ status: 'target_unresolved' });
    const proveTerminalGone = vi.fn(async () => ({
      taskId: assignment.taskId, dispatchId: assignment.bindingKey,
      dispatchState: 'failed' as const, workerAbsent: true as const,
    }));
    expect(await admitCurrentWorkerAssignmentReplacement({
      file, expected: assignment, adapter, requestedTerminalId: terminal.handle, proveTerminalGone,
    })).toEqual({ status: 'target_unresolved' });
    expect(proveTerminalGone).not.toHaveBeenCalled();
  });

  it('keeps ready + input_accepted without heartbeat unresolved and non-replaceable', async () => {
    const file = assignmentFile();
    const assignment = await publish(file, { bindingKey: 'dispatch-no-heartbeat' });
    const runJson = vi.fn((): OrcaJsonResponse => ({
      ok: true,
      result: {
        dispatch: { status: 'dispatched', last_heartbeat_at: null },
        worker: {
          agent_terminal_handle: 'term-no-heartbeat',
          state: 'ready',
          stage: 'input_accepted',
        },
        terminal: { handle: 'term-no-heartbeat' },
        observation: { exactWorker: true, status: 'live' },
      },
    }));
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });

    expect(resolveCurrentWorkerAssignmentTarget({ file, expected: assignment, adapter }))
      .toEqual({ status: 'target_unresolved' });
    expect(await admitCurrentWorkerAssignmentReplacement({
      file,
      expected: assignment,
      adapter,
    })).toEqual({ status: 'target_unresolved' });
  });

  it('keeps captured running + succeeded + settled non-active and non-replaceable', async () => {
    const file = assignmentFile();
    const assignment = await publish(file, { bindingKey: 'dispatch-settled' });
    const settledResult = {
      worker: {
        agent_terminal_handle: 'term-settled',
        state: 'succeeded',
        stage: 'settled',
      },
      terminal: { handle: 'term-settled' },
      observation: { exactWorker: true, status: 'running' },
    } as const;
    const runJson = vi.fn((): OrcaJsonResponse => ({
      ok: true,
      result: settledResult,
    }));
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });

    expect(resolveCurrentWorkerAssignmentTarget({ file, expected: assignment, adapter }))
      .toEqual({ status: 'target_unresolved' });
    expect(await admitCurrentWorkerAssignmentReplacement({
      file,
      expected: assignment,
      adapter,
    })).toEqual({ status: 'target_unresolved' });
    expect(runJson.mock.calls.every((call) => call[0]?.slice(0, 2).join(' ') === 'orchestration worker-show')).toBe(true);
  });

  it('keeps invented gone plus dispatched heartbeat non-replaceable', async () => {
    const file = assignmentFile();
    const assignment = await publish(file, { bindingKey: 'dispatch-gone-but-dispatched' });
    const runJson = vi.fn((): OrcaJsonResponse => ({
      ok: true,
      result: {
        dispatch: { status: 'dispatched', last_heartbeat_at: currentOrcaHeartbeat() },
        worker: {
          agent_terminal_handle: 'term-gone-but-dispatched',
          state: 'succeeded',
          stage: 'settled',
        },
        observation: { exactWorker: true, status: 'gone' },
      },
    }));
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });

    expect(resolveCurrentWorkerAssignmentTarget({ file, expected: assignment, adapter }))
      .toEqual({ status: 'target_unresolved' });
    expect(await admitCurrentWorkerAssignmentReplacement({
      file,
      expected: assignment,
      adapter,
    })).toEqual({ status: 'target_unresolved' });
  });

  it('refuses same-terminal reuse for the missing-terminal gone path after a failed dispatch', async () => {
    const file = assignmentFile();
    const assignment = await publish(file, { bindingKey: 'dispatch-1' });
    const runJson = vi.fn((): OrcaJsonResponse => ({
      ok: true,
      result: missingRetainedWorkerShow(),
    }));
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });
    expect(resolveCurrentWorkerAssignmentTarget({ file, expected: assignment, adapter }))
      .toEqual({ status: 'gone', assignment, reuseBlockedTerminalId: 'term-missing' });
    expect(await admitCurrentWorkerAssignmentReplacement({
      file,
      expected: assignment,
      adapter,
      requestedTerminalId: 'term-missing',
    })).toEqual({ status: 'target_unresolved', reason: 'terminal_reuse_unauthorized' });
  });

  it('keeps exited plus released as gone and replaceable', async () => {
    const file = assignmentFile();
    const assignment = await publish(file, { bindingKey: 'dispatch-1' });
    const runJson = vi.fn((): OrcaJsonResponse => ({
      ok: true,
      result: {
        worker: { agent_terminal_handle: 'term-owned' },
        terminal: null,
        observation: { exactWorker: true, status: 'exited' },
        terminalResource: {
          terminalHandle: 'term-owned',
          worktreeId: 'repo::worktree',
          originDispatchId: 'dispatch-1',
          ownerDispatchId: 'dispatch-1',
          releaseState: 'released',
        },
      },
    }));
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });
    expect(resolveCurrentWorkerAssignmentTarget({ file, expected: assignment, adapter }))
      .toEqual({ status: 'gone', assignment, workerId: 'term-owned' });
    expect(await admitCurrentWorkerAssignmentReplacement({
      file,
      expected: assignment,
      adapter,
    })).toEqual({ status: 'replaceable', expected: assignment });
  });

  it.each(['retained', 'unknown'] as const)(
    'admits replacement for an exact exited worker when releaseState is %s without a cleanup handle',
    async (releaseState) => {
      const file = assignmentFile();
      const assignment = await publish(file, { bindingKey: `dispatch-${releaseState}` });
      const runJson = vi.fn((): OrcaJsonResponse => ({
        ok: true,
        result: {
          worker: { agent_terminal_handle: 'term-owned' },
          terminal: { handle: 'term-owned' },
          observation: { exactWorker: true, status: 'exited' },
          terminalResource: {
            terminalHandle: 'term-owned',
            worktreeId: 'repo::worktree',
            originDispatchId: `dispatch-${releaseState}`,
            ownerDispatchId: `dispatch-${releaseState}`,
            releaseState,
          },
        },
      }));
      const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });
      expect(resolveCurrentWorkerAssignmentTarget({ file, expected: assignment, adapter }))
        .toEqual({ status: 'gone', assignment, reuseBlockedTerminalId: 'term-owned' });
      expect(await admitCurrentWorkerAssignmentReplacement({
        file,
        expected: assignment,
        adapter,
      })).toEqual({ status: 'replaceable', expected: assignment });
      expect(await admitCurrentWorkerAssignmentReplacement({
        file,
        expected: assignment,
        adapter,
        requestedTerminalId: 'term-owned',
      })).toEqual({ status: 'target_unresolved', reason: 'terminal_reuse_unauthorized' });
      expect(await admitCurrentWorkerAssignmentReplacement({
        file,
        expected: assignment,
        adapter,
        requestedTerminalId: 'term-other',
      })).toEqual({ status: 'replaceable', expected: assignment });
      expect(runJson.mock.calls.some((call) => {
        const operation = `${call[0]?.[0] ?? ''} ${call[0]?.[1] ?? ''}`;
        return operation === 'terminal close' || operation === 'terminal release';
      })).toBe(false);
    },
  );

  it('admits replacement only for the pinned local dispatch_not_found producer envelope', async () => {
    const file = assignmentFile();
    const assignment = await publish(file, { bindingKey: 'dispatch-exact-gone' });
    const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse => {
      expect(args).toEqual(['orchestration', 'worker-show', '--dispatch', 'dispatch-exact-gone']);
      return {
        ok: false,
        outcomeCategory: 'supported_operation_failure',
        error: {
          code: 'dispatch_not_found',
          message: 'Worker Dispatch dispatch-exact-gone was not found.',
        },
      };
    });
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });

    expect(resolveCurrentWorkerAssignmentTarget({ file, expected: assignment, adapter }))
      .toEqual({ status: 'gone', assignment });
    expect(await admitCurrentWorkerAssignmentReplacement({
      file,
      expected: assignment,
      adapter,
    })).toEqual({ status: 'replaceable', expected: assignment });
  });

  it('does not grant replacement for federated no-worker-record dispatch_not_found', async () => {
    const file = assignmentFile();
    const assignment = await publish(file, { bindingKey: 'dispatch-federated-missing-worker' });
    const runJson = vi.fn((): OrcaJsonResponse => ({
      ok: false,
      outcomeCategory: 'supported_operation_failure',
      error: {
        code: 'dispatch_not_found',
        message: 'Federated Worker Dispatch dispatch-federated-missing-worker has no worker record.',
      },
    }));
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });

    expect(resolveCurrentWorkerAssignmentTarget({ file, expected: assignment, adapter }))
      .toEqual({ status: 'target_unresolved' });
    expect(await admitCurrentWorkerAssignmentReplacement({ file, expected: assignment, adapter }))
      .toEqual({ status: 'target_unresolved' });
  });

  it.each([false, undefined] as const)(
    'does not upgrade invented gone to exact absence when exactWorker=%s',
    async (exactWorker) => {
      const file = assignmentFile();
      const assignment = await publish(file, { bindingKey: `dispatch-not-exact-${String(exactWorker)}` });
      const runJson = vi.fn((): OrcaJsonResponse => ({
        ok: true,
        result: {
          worker: { agent_terminal_handle: 'term-owned' },
          observation: { ...(exactWorker === undefined ? {} : { exactWorker }), status: 'gone' },
        },
      }));
      const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });
      expect(resolveCurrentWorkerAssignmentTarget({ file, expected: assignment, adapter }))
        .toEqual({ status: 'target_unresolved' });
    },
  );

  it.each([undefined, '', 'unknown', 'unverifiable'])(
    'fails closed on missing or ambiguous exact observation status %s',
    async (status) => {
      const file = assignmentFile();
      const assignment = await publish(file, { bindingKey: `dispatch-status-${String(status)}` });
      const runJson = vi.fn((): OrcaJsonResponse => ({
        ok: true,
        result: {
          worker: { agent_terminal_handle: 'term-owned' },
          terminal: { handle: 'term-owned' },
          observation: { exactWorker: true, ...(status === undefined ? {} : { status }) },
        },
      }));
      const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });
      expect(resolveCurrentWorkerAssignmentTarget({ file, expected: assignment, adapter }))
        .toEqual({ status: 'target_unresolved' });
    },
  );

  it('requires a terminal handle for an exact active target', async () => {
    const file = assignmentFile();
    const assignment = await publish(file, { bindingKey: 'dispatch-live-no-terminal' });
    const nullActiveResult = {
      dispatch: {
        status: 'dispatched',
        last_heartbeat_at: currentOrcaHeartbeat(),
      },
      worker: {
        agent_terminal_handle: null,
        state: 'ready',
        stage: 'input_accepted',
      },
      terminal: null,
      observation: { exactWorker: true, status: 'live' },
    } as const;
    const runJson = vi.fn((): OrcaJsonResponse => ({
      ok: true,
      result: nullActiveResult,
    }));
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });
    expect(resolveCurrentWorkerAssignmentTarget({ file, expected: assignment, adapter }))
      .toEqual({ status: 'target_unresolved' });
  });

  it('admits same-terminal continuation for a failed exact live retained worker', async () => {
    const file = assignmentFile();
    const assignment = await publish(file, { bindingKey: 'dispatch-1' });
    const ledger = path.join(path.dirname(file), 'terminal-mail-ledger.json');
    const mailEnv = { ...process.env, OPK_DISPATCH_TERMINAL_MAIL_LEDGER: ledger };
    const shown = {
      ...terminallyFailedExactLiveRetainedShow(),
      dispatch: { id: 'dispatch-1', status: 'failed', last_heartbeat_at: null, run_id: 'run-retained' },
    };
    const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse => {
      const operation = `${args[0] ?? ''} ${args[1] ?? ''}`;
      if (operation === 'orchestration worker-show') return { ok: true, result: shown };
      if (operation === 'orchestration send') return { ok: true, result: { message_id: 'msg-terminal' } };
      return { ok: false, error: { code: 'unexpected_operation', message: operation } };
    });
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never, env: mailEnv });
    expect(resolveCurrentWorkerAssignmentTarget({ file, expected: assignment, adapter }))
      .toEqual({ status: 'target_unresolved' });
    expect(await admitCurrentWorkerAssignmentReplacement({
      file,
      expected: assignment,
      adapter,
      requestedTerminalId: 'term-retained',
      env: mailEnv,
    })).toEqual({ status: 'replaceable', expected: assignment });
    expect(runJson.mock.calls.some((call) => call[0]?.slice(0, 2).join(' ') === 'orchestration send')).toBe(true);
    expect(runJson.mock.calls.some((call) => call[0]?.slice(0, 2).join(' ') === 'terminal close')).toBe(false);
  });

  it('does not admit same-terminal continuation when terminal-mail send fails', async () => {
    const file = assignmentFile();
    const assignment = await publish(file, { bindingKey: 'dispatch-1' });
    const ledger = path.join(path.dirname(file), 'terminal-mail-ledger.json');
    const mailEnv = { ...process.env, OPK_DISPATCH_TERMINAL_MAIL_LEDGER: ledger };
    const shown = {
      ...terminallyFailedExactLiveRetainedShow(),
      dispatch: { id: 'dispatch-1', status: 'failed', last_heartbeat_at: null, run_id: 'run-retained' },
    };
    const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse => {
      const operation = `${args[0] ?? ''} ${args[1] ?? ''}`;
      if (operation === 'orchestration worker-show') return { ok: true, result: shown };
      if (operation === 'orchestration send') return { ok: false, error: { code: 'send_failed', message: 'send failed' } };
      return { ok: false, error: { code: 'unexpected_operation', message: operation } };
    });
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never, env: mailEnv });
    expect(await admitCurrentWorkerAssignmentReplacement({
      file,
      expected: assignment,
      adapter,
      requestedTerminalId: 'term-retained',
      env: mailEnv,
    })).toEqual({ status: 'target_unresolved' });
  });

  it('refuses a different terminal while a failed exact live retained worker is still present', async () => {
    const file = assignmentFile();
    const assignment = await publish(file, { bindingKey: 'dispatch-1' });
    const runJson = vi.fn((): OrcaJsonResponse => ({
      ok: true,
      result: terminallyFailedExactLiveRetainedShow(),
    }));
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });
    expect(await admitCurrentWorkerAssignmentReplacement({
      file,
      expected: assignment,
      adapter,
      requestedTerminalId: 'term-other',
    })).toEqual({ status: 'target_unresolved' });
  });

  it('keeps worker-show transport failure unresolved rather than treating it as gone', async () => {
    const file = assignmentFile();
    const assignment = await publish(file, { bindingKey: 'dispatch-runtime-failure' });
    const runJson = vi.fn((): OrcaJsonResponse => ({
      ok: false,
      outcomeCategory: 'empty_stdout',
      error: { code: 'empty_stdout', message: 'no receipt' },
    }));
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });
    expect(resolveCurrentWorkerAssignmentTarget({ file, expected: assignment, adapter }))
      .toEqual({ status: 'target_unresolved' });
  });
});

describe('Issue #2655 exact reboot evidence with adapter-unresolved assignment', () => {
  const orcaRuntimeWith = (resolution: ReturnType<NonNullable<RuntimeAdapter['resolveAssignmentWorker']>>) => {
    const runtime = runtimeWith(resolution);
    // The mock must carry the exact provider identity, not the generic
    // DeterministicRuntimeAdapter's 'test' id.
    Object.defineProperty(runtime.adapter, 'id', { configurable: true, value: 'orca' });
    return runtime;
  };

  it('admits an exact terminal/gone predecessor without a terminal-mail ledger', async () => {
    const file = assignmentFile();
    const expected = await publish(file, { bindingKey: 'ctx_3761867313e2', taskId: 'task_6af384b00044' });
    const { adapter } = orcaRuntimeWith({
      status: 'failed', operation: 'resolve_assignment_worker', reason: 'assignment_target_unresolved',
    });
    Object.defineProperty(adapter, 'observeAssignmentLifecycle', {
      configurable: true,
      value: vi.fn(() => ({
        status: 'failed', operation: 'resolve_assignment_worker', reason: 'assignment_target_unresolved',
      })),
    });
    const witness = vi.fn(async () => ({
      taskId: 'task_6af384b00044', dispatchId: 'ctx_3761867313e2',
      dispatchState: 'failed' as const, priorTerminalId: 'term-old', workerAbsent: true as const,
    }));
    expect(await admitCurrentWorkerAssignmentReplacement({
      file, expected, adapter, requestedTerminalId: 'term-new', proveTerminalGone: witness,
    })).toEqual({ status: 'replaceable', expected });
    expect(witness).toHaveBeenCalledWith(expected);
    expect(await admitCurrentWorkerAssignmentReplacement({
      file, expected, adapter, requestedTerminalId: 'term-old', proveTerminalGone: witness,
    })).toEqual({ status: 'target_unresolved', reason: 'terminal_reuse_unauthorized' });
  });

  it.each([
    { name: 'foreign Dispatch', dispatchId: 'ctx_2055f1bb0511', state: 'failed', prior: 'term-old' },
    { name: 'foreign Task', dispatchId: 'ctx_3761867313e2', taskId: 'task-other', state: 'failed', prior: 'term-old' },
    { name: 'still dispatched', dispatchId: 'ctx_3761867313e2', state: 'dispatched', prior: 'term-old' },
    { name: 'no former terminal', dispatchId: 'ctx_3761867313e2', state: 'failed', prior: '' },
  ])('rejects $name as replacement evidence', async ({ dispatchId, taskId, state, prior }) => {
    const file = assignmentFile();
    const expected = await publish(file, { bindingKey: 'ctx_3761867313e2', taskId: 'task_6af384b00044' });
    const { adapter } = orcaRuntimeWith({
      status: 'failed', operation: 'resolve_assignment_worker', reason: 'assignment_target_unresolved',
    });
    const result = await admitCurrentWorkerAssignmentReplacement({
      file, expected, adapter, proveTerminalGone: async () => ({
        taskId: taskId ?? expected.taskId, dispatchId,
        dispatchState: state as 'failed', priorTerminalId: prior, workerAbsent: true,
      }),
    });
    expect(result).toEqual({ status: 'target_unresolved' });
  });

  it('never substitutes a terminal witness for a live adapter worker or incomplete unreleased-terminal evidence', async () => {
    const file = assignmentFile();
    const expected = await publish(file, { bindingKey: 'ctx_3761867313e2' });
    const active = orcaRuntimeWith({ status: 'ok', value: { kind: 'gone' } });
    Object.defineProperty(active.adapter, 'resolveAssignmentWorker', {
      configurable: true,
      value: vi.fn(() => ({ status: 'ok', value: { kind: 'resolved', worker: active.worker } })),
    });
    const witness = vi.fn(async () => ({
      taskId: expected.taskId, dispatchId: expected.bindingKey,
      dispatchState: 'failed' as const, priorTerminalId: 'term-old', workerAbsent: true as const,
    }));
    expect((await admitCurrentWorkerAssignmentReplacement({
      file, expected, adapter: active.adapter, proveTerminalGone: witness,
    })).status).toBe('skipped_live');
    expect(witness).not.toHaveBeenCalled();

    const unresolved = orcaRuntimeWith({
      status: 'failed', operation: 'resolve_assignment_worker', reason: 'assignment_target_unresolved',
    });
    Object.defineProperty(unresolved.adapter, 'observeAssignmentLifecycle', {
      configurable: true,
      value: vi.fn(() => ({ status: 'ok', value: { kind: 'terminal', released: false } })),
    });
    expect(await admitCurrentWorkerAssignmentReplacement({
      file, expected, adapter: unresolved.adapter, proveTerminalGone: witness,
    })).toEqual({ status: 'target_unresolved' });
    expect(witness).toHaveBeenCalledWith(expected);
  });

  it('refuses a liveness observation from a different terminal incarnation', async () => {
    const file = assignmentFile();
    const expected = await publish(file, { bindingKey: 'ctx-exact' });
    const runtime = orcaRuntimeWith({ status: 'ok', value: { kind: 'gone' } });
    Object.defineProperty(runtime.adapter, 'resolveAssignmentWorker', { configurable: true,
      value: () => ({ status: 'ok', value: { kind: 'resolved', worker: runtime.worker } }) });
    Object.defineProperty(runtime.adapter, 'liveness', { configurable: true,
      value: () => ({ status: 'idle', worker: { ...runtime.worker.identity, generation: 'foreign' } }) });
    expect(await admitCurrentWorkerAssignmentReplacement({ file, expected, adapter: runtime.adapter }))
      .toEqual({ status: 'target_unresolved', reason: 'resolved_target_liveness_identity_mismatch' });
  });
});

describe('Issue #2982 exact inactive predecessor admission', () => {
  it.each(['exact', 'same-terminal', 'stale-generation', 'wrong-task', 'wrong-dispatch', 'wrong-worktree',
    'foreign-owner', 'foreign-origin', 'ambiguous', 'missing-worktree', 'missing-prior-terminal'] as const)(
    'requires fenced native absence evidence: %s', async mode => {
      const file = assignmentFile();
      const expected = await publish(file, { taskId: 'task-2982', bindingKey: 'dispatch-old' });
      const id = 'repo::tree-2982';
      const priorTerminalId = 'term-old';
      const dispatch = { id: expected.bindingKey, taskId: expected.taskId, status: 'failed' };
      const shown = {
        dispatch,
        worker: { agent_terminal_handle: priorTerminalId, worktree_id: id,
          startOptions: { terminal: priorTerminalId, agent: null } },
        terminal: { handle: priorTerminalId, orphaned: true, connected: false, writable: false },
        terminalResource: { terminalHandle: priorTerminalId, worktreeId: id, ownershipState: 'external',
          retainedReason: 'external_terminal', releaseState: 'not_requested',
          ownerDispatchId: mode === 'foreign-owner' ? 'dispatch-foreign' : expected.bindingKey,
          originDispatchId: mode === 'foreign-origin' ? 'dispatch-foreign' : expected.bindingKey },
        observation: { exactWorker: true, status: 'exited' },
      };
      const runJson = vi.fn((): OrcaJsonResponse => ({ ok: true, result: shown }));
      const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never, env: { OPK_BASE_DIR: roots.at(-1) } });
      const inspect = async (argv: readonly string[]) => ({
        ok: true, stdout: JSON.stringify({ ok: true, result: argv[1] === 'dispatch-show'
          ? { dispatch } : { ...shown, ...(mode === 'ambiguous' ? { observation: { exactWorker: false, status: 'exited' } } : {}) } }),
      });
      const witness = vi.fn(async () => {
        const native = await readTerminalGoneDispatch(expected, inspect);
        if (!native) return null;
        return { ...native,
          ...(mode === 'wrong-task' ? { taskId: 'task-foreign' } : {}),
          ...(mode === 'wrong-dispatch' ? { dispatchId: 'dispatch-foreign' } : {}),
          ...(mode === 'wrong-worktree' ? { worktreeId: 'repo::other' } : {}),
          ...(mode === 'missing-worktree' ? { worktreeId: undefined } : {}),
          ...(mode === 'missing-prior-terminal' ? { priorTerminalId: undefined } : {}),
        };
      });
      const result = await admitCurrentWorkerAssignmentReplacement({
        file, expected: mode === 'stale-generation' ? { ...expected, generation: expected.generation + 1 } : expected,
        adapter, requestedTerminalId: mode === 'same-terminal' ? priorTerminalId : 'term-new',
        expectedWorktreeId: id, proveTerminalGone: witness,
      });
      if (mode === 'exact') expect(result).toEqual({ status: 'replaceable', expected });
      else if (mode === 'same-terminal') expect(result).toEqual({ status: 'target_unresolved', reason: 'terminal_reuse_unauthorized' });
      else expect(result.status).toBe(mode === 'stale-generation' ? 'assignment_stale' : 'target_unresolved');
      if (mode === 'stale-generation') expect(witness).not.toHaveBeenCalled();
      else expect(witness).toHaveBeenCalledWith(expected);
    });
});
