// @vitest-ci-lane light
// @vitest-pre-topology-seconds 120
import { createHash } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { DeterministicRuntimeAdapter } from '../runtime/test-adapter.ts';
import { executeRuntimeTaskLifecycle } from '../runtime/task-lifecycle.ts';
import { parseOrcaJsonOutput, type OrcaJsonResponse } from './native.ts';
import { isOpenCodeComposerEmpty, openCodeControlFromCommand, OrcaRuntimeAdapter } from './adapter.ts';
import { readOrcaTerminal } from './compat.ts';
import { hasExecutorStartupBanner } from '../lib/worker-smoke-bounded-create.ts';
import { OrcaTaskRuntimeAdapter } from './task-adapter.ts';
import { publishCurrentWorkerAssignment, resolveWorkerAssignmentStorePath } from '../lib/worker-assignment-store.ts';
import { createAdapterSubmitDeps, submitOrcaMessageDeliveryPointer } from '../cursor-unsent-composer-submit.ts';

// Producer-backed fixture contract, pinned to stablyai/orca@
// f5fd7303ab00bcfeff72c92f2bc33ba9364cd622:
// - orchestration-worker-control.ts emits `live` and normalizes legacy `running` to it;
// - lifecycle-reconciliation.ts authorizes the exact assignee before recordHeartbeat;
// - dispatch-completion.ts writes heartbeat only while status='dispatched';
// - coordinator-task-dispatch.ts declares 10 minutes as two heartbeat intervals;
// - worker-show does not emit observation.status='gone': an absent local Dispatch
//   is the supported `dispatch_not_found` error `Worker Dispatch <id> was not found.`;
// - the federated no-worker-record path deliberately reuses that error code with a
//   different message and is not local Dispatch-absence authority.
// The timestamp below uses Orca's SQLite datetime('now') storage shape rather
// than a hand-invented worker-show timestamp format.
function currentOrcaHeartbeat(ageMs = 60_000): string {
  return new Date(Date.now() - ageMs).toISOString().replace('T', ' ').replace(/\.\d{3}Z$/u, '');
}

function producerBackedActiveWorkerShow(observationStatus: 'live' | 'running' = 'live') {
  return {
    dispatch: {
      status: 'dispatched',
      last_heartbeat_at: currentOrcaHeartbeat(),
    },
    worker: {
      agent_terminal_handle: 'term-active',
      worktree_id: 'repo::active',
      state: 'ready',
      stage: 'input_accepted',
    },
    terminal: { handle: 'term-active' },
    observation: { exactWorker: true, status: observationStatus },
  } as const;
}

function terminallyFailedMissingRetainedWorkerShow() {
  return {
    dispatch: { status: 'failed', last_heartbeat_at: null },
    worker: { agent_terminal_handle: 'term-missing' },
    terminal: null,
    observation: { exactWorker: false, status: 'missing' },
    terminalResource: {
      terminalHandle: 'term-missing',
      worktreeId: 'repo::missing',
      originDispatchId: 'dispatch-1',
      ownerDispatchId: 'dispatch-1',
      releaseState: 'retained',
    },
  } as const;
}

function terminallyFailedExactLiveRetainedWorkerShow(handle = 'term-retained') {
  return {
    dispatch: { status: 'failed', last_heartbeat_at: null },
    worker: { agent_terminal_handle: handle },
    terminal: { handle },
    observation: { exactWorker: true, status: 'live' },
    terminalResource: {
      terminalHandle: handle,
      worktreeId: 'repo::retained',
      originDispatchId: 'dispatch-1',
      ownerDispatchId: 'dispatch-1',
      releaseState: 'retained',
    },
  } as const;
}

describe('Orca async transport envelope classification', () => {
  it('classifies a non-zero child exit with an error envelope as a runtime response', async () => {
    const directory = mkdtempSync(join(process.cwd(), '.tmp-orca-async-envelope-'));
    const executable = join(directory, 'orca-fixture.mjs');
    const envelope = JSON.stringify({
      ok: false,
      error: { code: 'runtime_error', message: 'supported operation failed' },
    });
    writeFileSync(
      executable,
      `#!/usr/bin/env node\nprocess.stdout.write(${JSON.stringify(envelope)});\nprocess.exitCode = 1;\n`,
    );
    chmodSync(executable, 0o755);

    try {
      const result = await new OrcaRuntimeAdapter({ executable }).listWorkersAsync();
      expect(result).toEqual({
        status: 'failed',
        operation: 'list_workers',
        reason: 'runtime_operation_failed',
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('Orca terminal-show metadata', () => {
  it.each(['turn_started', 'replacement_incarnation', 'accepted_only', 'launch_failed', 'submitOnly', 'writeOnly'] as const)(
    'Issue #2808: unbound OpenCode native prompt delivery: %s', (mode) => {
      const terminal = { handle: 'term-native-prompt', incarnationId: 'inc-native-prompt',
        worktreePath: process.cwd(), agentIdentity: 'opencode', status: 'running' };
      const calls: string[][] = [];
      const adapter = new OrcaRuntimeAdapter({ runJson: ((args: readonly string[]) => {
        calls.push([...args]);
        if (args[1] === 'show') return { ok: true, result: { terminal } };
        if (args[1] === 'send') {
          if (mode === 'launch_failed') return { ok: false, outcomeCategory: 'process_launch_failed',
            error: { code: 'orca_process_launch_failed', message: 'synthetic executable absent' } };
          return { ok: true, result: { send: { handle: terminal.handle, accepted: true, prompt: {
            requestId: 'native-request', processIncarnation: mode === 'replacement_incarnation' ? 'replacement-process' : terminal.incarnationId,
            provider: 'opencode', observation: 'supported',
            stages: mode === 'turn_started' || mode === 'replacement_incarnation' ? ['input_accepted', 'turn_started'] : ['input_accepted'],
          } }, mutation: { requestId: 'native-request', replayed: false } } };
        }
        return { ok: false, error: { code: 'unexpected', message: args.join(' ') } };
      }) as never });
      const result = adapter.dispatchInput({
        worker: { runtime: 'orca', id: terminal.handle, generation: terminal.incarnationId },
        ...(mode === 'submitOnly' ? { submitOnly: true } : { text: 'wake', ...(mode === 'writeOnly' ? { writeOnly: true } : {}) }),
      });
      expect(result).toMatchObject(mode === 'turn_started' ? { status: 'dispatched' }
        : mode === 'accepted_only' || mode === 'replacement_incarnation' ? { status: 'dispatch_unknown' }
          : mode === 'launch_failed' ? { status: 'send_failed' }
            : { status: 'send_failed', reason: 'opencode_control_unbound' });
      const sends = calls.filter((args) => args[1] === 'send');
      expect(sends).toHaveLength(mode === 'submitOnly' || mode === 'writeOnly' ? 0 : 1);
      if (sends.length) expect(sends[0]).toContain('--wait-submit');
    },
  );

  it('preserves an absent command instead of inferring it from other fields', () => {
    const response = parseOrcaJsonOutput<{
      terminal?: { handle: string; worktreeId?: string; worktreePath?: string; agentIdentity?: string; command?: string };
    }>(JSON.stringify({
      ok: true,
      result: {
        terminal: {
          handle: 'term-exact',
          worktreeId: 'repo::/tmp/exact',
          worktreePath: '/tmp/exact',
          agentIdentity: 'opencode',
        },
      },
    }), 'terminal_show');

    expect(response.ok).toBe(true);
    expect(response.result?.terminal?.command).toBeUndefined();
  });
});

function workspaceRunner() {
  return vi.fn((_command: string, args: readonly string[]) => {
    const operation = `${args[0] ?? ''} ${args[1] ?? ''}`;
    const payload = operation === 'worktree show'
      ? {
          ok: true,
          result: {
            worktree: {
              id: 'worktree-1248',
              path: '/tmp/worktree-1248',
              head: 'a'.repeat(40),
            },
          },
        }
      : operation === 'worktree rm'
        ? { ok: true, result: { removed: true } }
        : { ok: false, error: { code: 'unexpected_operation', message: operation } };
    return { stdout: JSON.stringify(payload), stderr: '', status: 0 };
  });
}

describe('Orca task adapter exact spawn identity', () => {
  it('reads back the exact incarnation before task-edge child output observation', () => {
    const handle = 'term-carriage-witness';
    const ptyGeneration = '/tmp/opk-1706-carriage@@pty-generation';
    const exactGeneration = 'incarnation-carriage-generation';
    const workspacePath = '/tmp/opk-1706-carriage';
    const terminal = {
      handle,
      incarnationId: exactGeneration,
      worktreePath: workspacePath,
      title: 'carriage-witness',
      status: 'running' as const,
    };
    const operations: string[] = [];
    const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse => {
      const operation = String(args[0] ?? '') + ' ' + String(args[1] ?? '');
      operations.push(operation);
      switch (operation) {
        case 'terminal create':
          return { ok: true, result: { terminal: { handle, ptyId: ptyGeneration, title: terminal.title } } };
        case 'terminal show':
          return { ok: true, result: { terminal } };
        case 'terminal list':
          return { ok: true, result: { totalCount: 1, truncated: false, terminals: [terminal] } };
        case 'terminal read':
          return { ok: true, result: { terminal: { handle, status: 'running', tail: ['TASK_EDGE_SENTINEL'], nextCursor: '1' } } };
        case 'terminal close':
          return { ok: true, result: { closed: true } };
        default:
          return { ok: false, error: { code: 'unexpected_operation', message: operation } };
      }
    });
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });

    const spawned = adapter.spawnWorker({ title: 'carriage-witness', command: 'node witness', workspace: 'active' });
    expect(spawned.status).toBe('ok');
    if (spawned.status !== 'ok') return;
    expect(spawned.value.identity.generation).toBe(exactGeneration);
    expect(spawned.value.provenance).toBe('internal');

    const read = adapter.readBoundedOutput({ worker: spawned.value.identity, limit: 200 });
    expect(read.status).toBe('ok');
    if (read.status !== 'ok') return;
    expect(read.value.lines.join('\n')).toContain('TASK_EDGE_SENTINEL');

    expect(adapter.stopWorker(spawned.value.identity).status).toBe('ok');
    const createIndex = operations.indexOf('terminal create');
    expect(createIndex).toBeGreaterThanOrEqual(0);
    const showIndex = operations.indexOf('terminal show');
    expect(showIndex).toBeGreaterThan(createIndex);
    expect(operations.slice(createIndex + 1, showIndex)).not.toContain('terminal read');
  });
});

describe('Orca task terminal ownership persistence', () => {
  it('restores only the exact task-owned terminal across adapter instances', () => {
    const stateRoot = mkdtempSync(join(tmpdir(), 'opk-task-terminal-ownership-'));
    const env = { OPK_WAKE_SUPERVISOR_STATE_DIR: stateRoot };
    const workspacePath = '/tmp/opk-task-2107';
    const title = 'opk-t2-task_2107';
    const ownedTerminal = {
      handle: 'term-task-2107',
      incarnationId: 'generation-task-2107',
      worktreePath: workspacePath,
      title,
      status: 'running' as const,
    };
    const foreignTerminal = {
      ...ownedTerminal,
      handle: 'term-task-foreign',
      incarnationId: 'generation-task-foreign',
      title: 'opk-t2-task_9999',
    };
    const terminals: typeof ownedTerminal[] = [];
    let creates = 0;
    const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse => {
      const operation = `${String(args[0] ?? '')} ${String(args[1] ?? '')}`;
      switch (operation) {
        case 'terminal create':
          creates += 1;
          terminals.push(ownedTerminal);
          return { ok: true, result: { terminal: ownedTerminal } };
        case 'terminal show': {
          const handle = String(args[args.indexOf('--terminal') + 1] ?? '');
          const terminal = terminals.find((candidate) => candidate.handle === handle);
          return terminal
            ? { ok: true, result: { terminal } }
            : { ok: false, error: { code: 'not_found', message: 'not found' } };
        }
        case 'terminal list':
          return { ok: true, result: { totalCount: terminals.length, truncated: false, terminals } };
        default:
          return { ok: false, error: { code: 'unexpected_operation', message: operation } };
      }
    });
    try {
      const firstAdapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never, env });
      const first = firstAdapter.spawnWorker({ title, command: 'opencode', workspace: workspacePath });
      expect(first.status).toBe('ok');
      if (first.status !== 'ok') return;
      expect(first.value.provenance).toBe('internal');
      expect(creates).toBe(1);

      terminals.push(foreignTerminal);
      terminals.push({
        ...ownedTerminal,
        handle: 'term-task-impostor',
        incarnationId: 'generation-task-impostor',
      });
      const secondAdapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never, env });
      const reused = secondAdapter.spawnWorker({ title, command: 'opencode', workspace: workspacePath });
      expect(reused).toMatchObject({ status: 'ok', value: { identity: first.value.identity, provenance: 'internal' } });
      expect(creates).toBe(1);
      const listed = secondAdapter.listWorkers({ workspace: workspacePath });
      expect(listed.status).toBe('ok');
      if (listed.status !== 'ok') return;
      expect(listed.value.find((worker) => worker.title === title)?.provenance).toBe('internal');
      expect(listed.value.find((worker) => worker.title === foreignTerminal.title)?.provenance).toBe('external');
      expect(listed.value.find((worker) => worker.identity.id === 'term-task-impostor')?.provenance).toBe('external');
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  function staleLaunchFixture(title: string) {
    const stateRoot = mkdtempSync(join(tmpdir(), 'opk-2794-terminal-recovery-'));
    const env = { OPK_WAKE_SUPERVISOR_STATE_DIR: stateRoot };
    const workspace = '/tmp/opk-2794-workspace';
    const terminals: Array<{ handle: string; incarnationId: string; title: string; worktreePath: string;
      worktreeId: string; command: string; status: 'running' }> = [];
    let creates = 0;
    let showFailure: string | undefined;
    const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse => {
      const operation = `${args[0]} ${args[1]}`;
      if (operation === 'terminal create') {
        creates += 1;
        const terminal = { handle: `terminal-${creates}`, incarnationId: `generation-${creates}`,
          title: String(args[args.indexOf('--title') + 1]), worktreePath: workspace, worktreeId: 'repo::fixture',
          command: String(args[args.indexOf('--command') + 1]), status: 'running' as const };
        terminals.push(terminal);
        return { ok: true, result: { terminal } };
      }
      if (operation === 'terminal show') {
        if (showFailure) return { ok: false, error: { code: showFailure, message: 'native show failure' } };
        const handle = args[args.indexOf('--terminal') + 1];
        const terminal = terminals.find((item) => item.handle === handle);
        return terminal ? { ok: true, result: { terminal } }
          : { ok: false, error: { code: 'not_found', message: 'old terminal absent' } };
      }
      if (operation === 'terminal list') {
        const worktreeIndex = args.indexOf('--worktree');
        const listed = worktreeIndex === -1
          ? terminals : terminals.filter((terminal) => terminal.worktreePath === args[worktreeIndex + 1]);
        return { ok: true, result: { terminals: listed, totalCount: listed.length, truncated: false } };
      }
      return { ok: false, error: { code: 'unexpected', message: operation } };
    });
    const adapter = () => new OrcaTaskRuntimeAdapter({ runJson: runJson as never, env });
    const request = { title, command: 'opencode', workspace };
    const recordPath = join(stateRoot, 'launch-task-terminals',
      `${createHash('sha256').update(title).digest('hex')}.json`);
    const dispose = () => rmSync(stateRoot, { recursive: true, force: true });
    return { terminals, adapter, request, recordPath, stateRoot, runJson, dispose,
      creations: () => creates, failShow: (code?: string) => { showFailure = code; } };
  }

  it.each(['opk-t2-task_2107', 'opk-t2-merge-task_2107'])(
    '#2794 replaces a natively disappeared %s terminal and persists only the new owner', (title) => {
      const world = staleLaunchFixture(title);
      try {
        const first = world.adapter().spawnWorker(world.request);
        expect(first.status).toBe('ok');
        const originalRecord = readFileSync(world.recordPath, 'utf8');
        world.terminals.splice(0);
        const recovered = world.adapter().spawnWorker(world.request);
        expect(recovered).toMatchObject({ status: 'ok', value: {
          identity: { id: 'terminal-2', generation: 'generation-2' }, title,
          workspacePath: world.request.workspace, provenance: 'internal',
        } });
        expect(world.creations()).toBe(2);
        expect(readFileSync(world.recordPath, 'utf8')).not.toBe(originalRecord);
        const durable = JSON.parse(readFileSync(world.recordPath, 'utf8')) as {
          title: string; workspacePath: string; identity: { id: string };
        };
        expect(durable).toMatchObject({ title, workspacePath: world.request.workspace,
          identity: { id: 'terminal-2' } });
        expect(world.adapter().spawnWorker(world.request)).toMatchObject({
          status: 'ok', value: { identity: { id: 'terminal-2' }, provenance: 'internal' },
        });
        expect(world.creations()).toBe(2);
      } finally { world.dispose(); }
    },
  );

  it.each(['title', 'worktree'] as const)(
    '#2794 replaces a live reused handle with a different %s and never sends to that old handle', (mismatch) => {
      const world = staleLaunchFixture('opk-t2-merge-task_2794');
      try {
        expect(world.adapter().spawnWorker(world.request).status).toBe('ok');
        const old = world.terminals[0]!;
        if (mismatch === 'title') {
          old.title = 'unrelated-worker';
          old.incarnationId = 'reassigned-generation';
        } else old.worktreePath = '/tmp/foreign-worktree';
        const refreshed = world.adapter().spawnWorker(world.request);
        expect(refreshed).toMatchObject({
          status: 'ok', value: { identity: { id: 'terminal-2' }, provenance: 'internal' },
        });
        expect(world.creations()).toBe(2);
        const calls = world.runJson.mock.calls.map((call) => call[0] as readonly string[]);
        expect(calls.some((args) => args[0] === 'terminal' && args[1] === 'send'
          && args.includes('terminal-1'))).toBe(false);
        expect(JSON.parse(readFileSync(world.recordPath, 'utf8'))).toMatchObject({
          identity: { id: 'terminal-2' },
        });
      } finally { world.dispose(); }
    },
  );

  it('#2986 a title-only repaint without an admitted retry pin is not disappearance', () => {
    const world = staleLaunchFixture('opk-t2-merge-task_2986');
    try {
      expect(world.adapter().spawnWorker(world.request).status).toBe('ok');
      const record = readFileSync(world.recordPath, 'utf8');
      world.terminals[0]!.title = 'Cursor Agent';
      expect(world.adapter().spawnWorker(world.request)).toMatchObject({
        status: 'failed', reason: 'launch_task_terminal_identity_unproven',
      });
      expect(world.creations()).toBe(1);
      expect(readFileSync(world.recordPath, 'utf8')).toBe(record);
    } finally { world.dispose(); }
  });

  it.each(['stable', 'repaint', 'missing-record', 'foreign-owner', 'changed-incarnation',
    'extra-pane', 'changed-executor', 'missing-pane', 'missing-pin'] as const)(
    '#2986 admitted retry placement: %s', async mode => {
      const world = staleLaunchFixture('opk-t2-task_2986');
      try {
        const published = await publishCurrentWorkerAssignment({ file: join(world.stateRoot, 'assignments.json'),
          projectId: 'fixture-project', repository: 'example/fixture', issueNumber: 1,
          taskId: 'task_2986', bindingKey: 'dispatch-old', provider: 'orca', kind: 'local', role: 'worker' });
        if (!published.ok) throw new Error(published.reason);
        expect(world.adapter().spawnWorker(world.request).status).toBe('ok');
        const record = readFileSync(world.recordPath, 'utf8');
        const native = world.terminals[0]!;
        const request = { ...world.request,
          terminalGoneRecovery: { assignment: published.assignment, worktreeId: native.worktreeId },
          retryPredecessorTerminalId: 'terminal-predecessor',
          retryPlacement: mode === 'missing-pin' ? null : { terminalId: native.handle,
            terminalGeneration: native.incarnationId, worktreeId: native.worktreeId },
        };
        if (mode === 'repaint') native.title = 'Cursor Agent';
        if (mode === 'missing-record') rmSync(world.recordPath);
        if (mode === 'foreign-owner') writeFileSync(join(world.stateRoot, 'launch-task-terminals', 'foreign.json'),
          JSON.stringify({ ...JSON.parse(record), title: 'opk-t2-task_foreign' }));
        if (mode === 'changed-incarnation') native.incarnationId = 'reassigned-generation';
        if (mode === 'extra-pane') world.terminals.push({ ...native, handle: 'terminal-extra' });
        if (mode === 'changed-executor') native.command = 'foreign-executor';
        if (mode === 'missing-pane') world.terminals.splice(0);
        const result = world.adapter().spawnWorker(request);
        if (mode === 'stable' || mode === 'repaint') {
          expect(result).toMatchObject({ status: 'ok', value: {
            identity: { runtime: 'orca', id: 'terminal-1', generation: 'generation-1' },
            title: native.title, workspacePath: world.request.workspace, provenance: 'internal',
          } });
        } else expect(result).toMatchObject({ status: 'failed' });
        expect(world.creations()).toBe(1);
        if (mode === 'missing-record') expect(() => readFileSync(world.recordPath, 'utf8')).toThrow();
        else expect(readFileSync(world.recordPath, 'utf8')).toBe(record);
        expect(world.runJson.mock.calls.some(([argv]) => argv.slice(0, 2).join(' ') === 'terminal send')).toBe(false);
      } finally { world.dispose(); }
    },
  );

  it('#2794 refuses unknown native show failures with no new terminal and preserves the recorded owner', () => {
    const world = staleLaunchFixture('opk-t2-task_2794');
    try {
      expect(world.adapter().spawnWorker(world.request).status).toBe('ok');
      const oldRecord = readFileSync(world.recordPath, 'utf8');
      world.failShow('rpc_timeout');
      expect(world.adapter().spawnWorker(world.request)).toMatchObject({
        status: 'failed', reason: 'launch_task_terminal_identity_unproven',
      });
      expect(world.creations()).toBe(1);
      expect(readFileSync(world.recordPath, 'utf8')).toBe(oldRecord);
    } finally { world.dispose(); }
  });

  it('#2794 refuses a changed incarnation under the same native title/worktree', () => {
    const world = staleLaunchFixture('opk-t2-task_2794');
    try {
      expect(world.adapter().spawnWorker(world.request).status).toBe('ok');
      world.terminals[0]!.incarnationId = 'foreign-generation';
      expect(world.adapter().spawnWorker(world.request)).toMatchObject({
        status: 'failed', reason: 'launch_task_terminal_identity_unproven',
      });
      expect(world.creations()).toBe(1);
    } finally { world.dispose(); }
  });

});

describe('OpenCode durable launch control', () => {
  it('recovers launch control across persisted/live generation shapes and keeps stale live or absent records unbound', async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), 'opk-task-open-code-control-'));
    const emptyStateRoot = mkdtempSync(join(tmpdir(), 'opk-task-open-code-control-empty-'));
    const env = { OPK_WAKE_SUPERVISOR_STATE_DIR: stateRoot };
    const workspacePath = '/tmp/opk-task-2150';
    const title = 'opk-t2-task_2150';
    const handle = 'term_opencode_2150';
    const command = 'opencode --hostname 127.0.0.1 --port 18891 --agent pack-opk-2150';
    let liveGeneration = 'generation-opencode-2150';
    let liveTitle = title;
    let submitted = false;
    let created = false;
    const currentTerminal = () => ({
      handle,
      incarnationId: liveGeneration,
      worktreePath: workspacePath,
      title: liveTitle,
      command,
      status: 'running' as const,
    });
    const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse => {
      const operation = `${String(args[0] ?? '')} ${String(args[1] ?? '')}`;
      if (operation === 'terminal create') {
        created = true;
        return { ok: true, result: { terminal: currentTerminal() } };
      }
      if (operation === 'terminal show') return { ok: true, result: { terminal: currentTerminal() } };
      if (operation === 'terminal list') {
        return created
          ? { ok: true, result: { totalCount: 1, truncated: false, terminals: [currentTerminal()] } }
          : { ok: true, result: { totalCount: 0, truncated: false, terminals: [] } };
      }
      if (operation === 'terminal read') {
        return {
          ok: true,
          result: {
            terminal: {
              ...currentTerminal(),
              tail: submitted ? ['rendered pointer'] : ['┃', '╹▀▀▀▀▀▀'],
              nextCursor: null,
              source: 'screen',
            },
          },
        };
      }
      return { ok: false, error: { code: 'unexpected_operation', message: operation } };
    });
    const requests: string[] = [];
    const openCodeHttpRequest = (input: { url: string; method: 'GET' | 'POST'; body?: string; timeoutMs: number }) => {
      requests.push(input.url);
      if (input.url.endsWith('/global/health')) {
        return { status: 200, body: JSON.stringify({ healthy: true, version: '1.18.25' }) };
      }
      if (input.url.includes('/session?directory=')) {
        return { status: 200, body: JSON.stringify([{ id: 'ses-2150', directory: workspacePath }]) };
      }
      if (input.url.endsWith('/tui/submit-prompt')) submitted = true;
      return { status: 200, body: 'true' };
    };

    try {
      const launcher = new OrcaTaskRuntimeAdapter({ runJson: runJson as never, env, openCodeHttpRequest });
      const launched = launcher.spawnWorker({ title, command, workspace: workspacePath });
      expect(launched.status).toBe('ok');
      if (launched.status !== 'ok') return;

      const recordPath = join(
        stateRoot,
        'launch-task-terminals',
        `${createHash('sha256').update(title).digest('hex')}.json`,
      );
      expect(JSON.parse(readFileSync(recordPath, 'utf8'))).toMatchObject({
        identity: launched.value.identity,
        openCodeControl: {
          url: 'http://127.0.0.1:18891',
          agent: 'pack-opk-2150',
        },
      });

      liveTitle = 'renamed-live-opencode-pane';

      const healthAdapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never, env, openCodeHttpRequest });
      expect(healthAdapter.openCodeHealth(launched.value.identity)).toEqual({
        status: 'ok',
        value: { healthy: true, version: '1.18.25' },
      });

      const deliveryAdapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never, env, openCodeHttpRequest });
      expect(deliveryAdapter.composerControl?.(launched.value.identity)?.kind).toBe('opencode-http');
      let livenessReads = 0;
      const submitDeps = {
        ...createAdapterSubmitDeps(deliveryAdapter, () => ({ ok: true, result: {} })),
        liveness: () => livenessReads++ === 0 ? 'idle' as const : 'busy' as const,
        sentStorePath: undefined,
      };
      const message = {
        id: 'msg_opencode_2150',
        runId: 'run_opencode_2150',
        recipient: launched.value.identity.id,
        consumed: false,
      };
      const delivered = await submitOrcaMessageDeliveryPointer(message.id, {
        lookupMessage: () => ({ ok: true as const, message }),
        resolveWorker: () => ({ ok: true as const, worker: launched.value }),
        submitDeps,
      });
      expect(delivered.terminals[0]).toMatchObject({ reason: 'enter_sent', enter: true });
      expect(requests).toContain('http://127.0.0.1:18891/tui/submit-prompt');

      liveGeneration = 'generation-opencode-2150-next';
      const currentIdentity = { ...launched.value.identity, generation: liveGeneration };
      const generationShapeAdapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never, env, openCodeHttpRequest });
      expect(generationShapeAdapter.composerControl?.(currentIdentity)?.kind).toBe('opencode-http');
      expect(generationShapeAdapter.openCodeHealth(currentIdentity)).toEqual({
        status: 'ok',
        value: { healthy: true, version: '1.18.25' },
      });

      const staleLiveAdapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never, env, openCodeHttpRequest });
      expect(staleLiveAdapter.composerControl?.(launched.value.identity)).toBeUndefined();

      const noRecordAdapter = new OrcaTaskRuntimeAdapter({
        runJson: runJson as never,
        env: { OPK_WAKE_SUPERVISOR_STATE_DIR: emptyStateRoot },
        openCodeHttpRequest,
      });
      expect(noRecordAdapter.composerControl?.(currentIdentity)).toBeUndefined();
      expect(noRecordAdapter.openCodeHealth(currentIdentity)).toMatchObject({
        status: 'unsupported',
        reason: 'runtime_opencode_control_unavailable',
      });
      expect(noRecordAdapter.dispatchInput({ worker: currentIdentity, submitOnly: true })).toEqual({
        status: 'send_failed',
        reason: 'opencode_control_unbound',
      });
      expect(readFileSync(new URL('./task-adapter.ts', import.meta.url), 'utf8')).not.toContain('/proc');
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
      rmSync(emptyStateRoot, { recursive: true, force: true });
    }
  });
});

describe('OpenCode HTTP control plane', () => {
  function makeAdapter(
    http: (input: { url: string; method: 'GET' | 'POST'; body?: string; timeoutMs: number }) => { status: number; body: string },
    now?: () => number,
    onOperation?: (operation: string) => void,
    screenLines: readonly string[] = ['┃', '╹▀▀▀▀▀▀'],
  ) {
    const handle = 'term-opencode-http';
    const workspacePath = process.cwd();
    const terminal = {
      handle,
      incarnationId: 'generation-opencode-http',
      worktreePath: workspacePath,
      title: 'opencode',
      command: 'opencode --hostname 127.0.0.1 --port 18891 --agent pack-opk-fixture',
      status: 'running' as const,
    };
    const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse => {
      const operation = `${args[0] ?? ''} ${args[1] ?? ''}`;
      onOperation?.(operation);
      if (operation === 'terminal create') return { ok: true, result: { terminal } };
      if (operation === 'worktree current') return { ok: false, error: { code: 'not_available', message: 'fixture' } };
      if (operation === 'terminal show') return { ok: true, result: { terminal } };
      if (operation === 'terminal list') return { ok: true, result: { totalCount: 1, truncated: false, terminals: [terminal] } };
      if (operation === 'terminal read') {
        return { ok: true, result: { terminal: { ...terminal, tail: [...screenLines], nextCursor: null, source: 'screen' } } };
      }
      return { ok: false, error: { code: 'unexpected_operation', message: operation } };
    });
    return new OrcaTaskRuntimeAdapter({
      runJson: runJson as never,
      openCodeHttpRequest: http,
      ...(now ? { now } : {}),
    });
  }

  it('classifies exact terminal-show command metadata before any URL-dependent control lookup', () => {
    const terminal = {
      handle: 'term-family-opencode',
      incarnationId: 'generation-family-opencode',
      worktreePath: process.cwd(),
      title: 'opencode',
      command: 'opencode --hostname 127.0.0.1 --port 18891 --agent pack-opk-fixture',
      status: 'running' as const,
    };
    const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse =>
      args[0] === 'terminal' && args[1] === 'show'
        ? { ok: true, result: { terminal } }
        : { ok: false, error: { code: 'unexpected_operation', message: args.join(' ') } });
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });

    expect(adapter.observeComposerFamily?.({
      runtime: 'orca',
      id: terminal.handle,
      generation: terminal.incarnationId,
    })).toEqual({
      status: 'known',
      family: 'opencode',
      command: terminal.command,
      provenance: 'orca-terminal-show',
    });
    expect(adapter.composerControl?.({
      runtime: 'orca',
      id: terminal.handle,
      generation: terminal.incarnationId,
    })).toBeUndefined();
  });

  function procCommandFixture() {
    const root = mkdtempSync(join(tmpdir(), 'opk-2847-proc-'));
    const terminal = {
      handle: 'term-2847-claude',
      incarnationId: 'generation-2847-claude',
      worktreePath: process.cwd(),
      title: 'claude',
      status: 'running' as const,
    };
    const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse =>
      args[0] === 'terminal' && args[1] === 'show'
        ? { ok: true, result: { terminal } }
        : { ok: false, error: { code: 'unexpected_operation', message: args.join(' ') } });
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never, procRoot: root });
    const observe = () => adapter.observeComposerFamily?.({
      runtime: 'orca', id: terminal.handle, generation: terminal.incarnationId,
    });
    const writeProcess = (pid: number, parentPid: number, argv: readonly string[], variables: readonly string[]) => {
      const dir = join(root, String(pid));
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'cmdline'), argv.join('\0') + '\0');
      writeFileSync(join(dir, 'environ'), variables.join('\0') + '\0');
      writeFileSync(join(dir, 'status'), 'Name:\tfixture\nPPid:\t' + parentPid + '\n');
    };
    const handleEnv = 'ORCA_TERMINAL_HANDLE=' + terminal.handle;
    const dispose = () => rmSync(root, { recursive: true, force: true });
    return { root, observe, writeProcess, handleEnv, dispose };
  }

  it('#2847 observes the real Orca-injected Claude argv from a unique /proc root, not inherited MCP or nested Claude', () => {
    const fixture = procCommandFixture();
    const pluginDir = join(homedir(), '.config', 'orca', 'claude-agent-view', 'abcdef0123', 'orca-agent-view');
    const command = `claude --plugin-dir ${pluginDir} --model claude-opus-5-5 --effort medium`;
    try {
      fixture.writeProcess(510, 1, command.split(' '), [
        fixture.handleEnv, 'OPK_PROJECT_ID=fixture-project', 'OTHER_PRIVATE_VALUE=do-not-expose',
      ]);
      fixture.writeProcess(511, 510, ['node', 'mcp-server.js'], [fixture.handleEnv]);
      fixture.writeProcess(512, 510, ['claude', '--model', 'claude-sonnet-5-5'], [fixture.handleEnv]);
      expect(fixture.observe()).toEqual({
        status: 'known', family: 'non-opencode',
        command: "OPK_PROJECT_ID='fixture-project' " + command,
        provenance: 'orca-terminal-show',
      });
      expect(JSON.stringify(fixture.observe())).not.toContain('do-not-expose');

      fixture.writeProcess(510, 1, command.split(' '), [fixture.handleEnv, 'OTHER_PRIVATE_VALUE=do-not-expose']);
      expect(fixture.observe()).toEqual({
        status: 'known', family: 'non-opencode', command,
        provenance: 'orca-terminal-show',
      });
    } finally { fixture.dispose(); }
  });

  it('#2847 presents an absolute Claude argv0 as bare claude with the remaining argv and project prefix intact', () => {
    const fixture = procCommandFixture();
    const pluginDir = join(homedir(), '.config', 'orca', 'claude-agent-view', 'abcdef0123', 'orca-agent-view');
    const argv = ['/usr/local/bin/claude', '--plugin-dir', pluginDir, '--model', 'claude-opus-5-5', '--effort', 'medium'];
    try {
      fixture.writeProcess(513, 1, argv, [fixture.handleEnv, 'OPK_PROJECT_ID=fixture-project']);
      expect(fixture.observe()).toEqual({
        status: 'known', family: 'non-opencode',
        command: "OPK_PROJECT_ID='fixture-project' claude " + argv.slice(1).join(' '),
        provenance: 'orca-terminal-show',
      });
    } finally { fixture.dispose(); }
  });

  it('#2847 keeps two independent handle-bound Claude roots unknown', () => {
    const fixture = procCommandFixture();
    try {
      fixture.writeProcess(610, 1, ['claude', '--model', 'claude-opus-5-5'], [fixture.handleEnv]);
      fixture.writeProcess(611, 1, ['claude', '--model', 'claude-opus-5-5'], [fixture.handleEnv]);
      expect(fixture.observe()).toEqual({
        status: 'unbound', reason: 'runtime_composer_command_unbound', provenance: 'orca-terminal-show',
      });
    } finally { fixture.dispose(); }
  });

  it('#2847 keeps a vanished /proc cmdline entry unknown', () => {
    const fixture = procCommandFixture();
    try {
      const vanished = join(fixture.root, '710');
      mkdirSync(vanished);
      writeFileSync(join(vanished, 'environ'), fixture.handleEnv + '\0');
      expect(fixture.observe()).toEqual({
        status: 'unbound', reason: 'runtime_composer_command_unbound', provenance: 'orca-terminal-show',
      });
    } finally { fixture.dispose(); }
  });

  it('leaves a missing terminal command unbound and keeps ambiguous evidence closed', () => {
    const terminal = {
      handle: 'term-family-unbound',
      incarnationId: 'generation-family-current',
      worktreePath: process.cwd(),
      title: 'family-unbound',
      status: 'running' as const,
    };
    const missingCommand = new OrcaTaskRuntimeAdapter({
      runJson: vi.fn((args: readonly string[]): OrcaJsonResponse =>
        args[0] === 'terminal' && args[1] === 'show'
          ? { ok: true, result: { terminal } }
          : { ok: false, error: { code: 'unexpected_operation', message: args.join(' ') } }) as never,
    });
    expect(missingCommand.observeComposerFamily?.({
      runtime: 'orca',
      id: terminal.handle,
      generation: terminal.incarnationId,
    })).toEqual({
      status: 'unbound',
      reason: 'runtime_composer_command_unbound',
      provenance: 'orca-terminal-show',
    });

    const ambiguousTerminal = { ...terminal, command: 'wrapper-opencode' };
    const ambiguous = new OrcaTaskRuntimeAdapter({
      runJson: vi.fn((args: readonly string[]): OrcaJsonResponse =>
        args[0] === 'terminal' && args[1] === 'show'
          ? { ok: true, result: { terminal: ambiguousTerminal } }
          : { ok: false, error: { code: 'unexpected_operation', message: args.join(' ') } }) as never,
    });
    expect(ambiguous.observeComposerFamily?.({
      runtime: 'orca',
      id: terminal.handle,
      generation: terminal.incarnationId,
    })).toMatchObject({
      status: 'unbound',
      reason: 'runtime_composer_family_ambiguous',
      provenance: 'orca-terminal-show',
    });
  });

  it.each([
    ['opencode', 'opencode'],
    ['cursor', 'non-opencode'],
    ['claude', 'non-opencode'],
    ['Claude', 'non-opencode'],
  ] as const)('uses terminal agentIdentity %s when command metadata is absent', (agentIdentity, family) => {
    const terminal = {
      handle: 'term-family-agent-identity',
      incarnationId: 'generation-family-agent-identity',
      worktreePath: process.cwd(),
      title: 'family-agent-identity',
      status: 'running' as const,
    };
    const identityTerminal = { ...terminal, agentIdentity };
    const adapter = new OrcaTaskRuntimeAdapter({
      runJson: vi.fn((args: readonly string[]): OrcaJsonResponse =>
        args[0] === 'terminal' && args[1] === 'show'
          ? { ok: true, result: { terminal: identityTerminal } }
          : { ok: false, error: { code: 'unexpected_operation', message: args.join(' ') } }) as never,
    });
    expect(adapter.observeComposerFamily?.({
      runtime: 'orca',
      id: terminal.handle,
      generation: terminal.incarnationId,
    })).toEqual({ status: 'known', family, command: '', agentIdentity, provenance: 'orca-terminal-show' });
  });

  it.each([
    ['bare opencode', 'opencode', 'known'],
    ['absolute opencode', '/home/che/.local/bin/opencode', 'known'],
    ['absolute opencode under a versioned prefix', '/opt/opencode-1.18/bin/opencode', 'known'],
    ['absolute non-opencode basename', '/usr/local/bin/wrapper-opencode', 'ambiguous'],
    ['absolute opencode-suffixed basename', '/home/che/bin/opencode-wrapper', 'ambiguous'],
    ['relative path opencode', './bin/opencode', 'ambiguous'],
    ['wrapper after incidental opencode word', '/usr/bin/env FOO=opencode wrapper', 'ambiguous'],
    ['bare token only as a later argument', 'node /x/launcher opencode', 'ambiguous'],
  ] as const)('#2717 C3 composer family from %s terminal command', (_label, executable, expected) => {
    const command = `${executable} --hostname 127.0.0.1 --port 18891 --agent pack-opk-fixture`;
    const terminal = {
      handle: 'term-family-absolute',
      incarnationId: 'generation-family-absolute',
      worktreePath: process.cwd(),
      title: 'family-absolute',
      command,
      status: 'running' as const,
    };
    const adapter = new OrcaTaskRuntimeAdapter({
      runJson: vi.fn((args: readonly string[]): OrcaJsonResponse =>
        args[0] === 'terminal' && args[1] === 'show'
          ? { ok: true, result: { terminal } }
          : { ok: false, error: { code: 'unexpected_operation', message: args.join(' ') } }) as never,
    });
    const observed = adapter.observeComposerFamily?.({
      runtime: 'orca', id: terminal.handle, generation: terminal.incarnationId,
    });
    if (expected === 'known') {
      expect(observed).toEqual({ status: 'known', family: 'opencode', command, provenance: 'orca-terminal-show' });
    } else {
      expect(observed).toMatchObject({
        status: 'unbound', reason: 'runtime_composer_family_ambiguous', provenance: 'orca-terminal-show',
      });
    }
  });

  it.each([
    ['bare', 'opencode'],
    ['absolute', '/home/che/.local/bin/opencode'],
  ] as const)('#2717 C3 durable control binding treats %s opencode identically', (_label, executable) => {
    const inline = `OPENCODE_CONFIG_CONTENT='{"agent":{"pack-opk-fixture":{}}}'`;
    const base = `${executable} --hostname 127.0.0.1 --port 18891 --agent 'pack-opk-fixture'`;
    expect(openCodeControlFromCommand(`${inline} XDG_STATE_HOME='/tmp/state' ${base}`))
      .toMatchObject({ url: 'http://127.0.0.1:18891', agent: 'pack-opk-fixture' });
    expect(openCodeControlFromCommand(`${inline} XDG_STATE_HOME='/tmp/state' ${base} --session 'ses_2717abc'`))
      .toMatchObject({ url: 'http://127.0.0.1:18891', agent: 'pack-opk-fixture', session: 'ses_2717abc' });
    expect(openCodeControlFromCommand(base))
      .toMatchObject({ url: 'http://127.0.0.1:18891', agent: 'pack-opk-fixture' });
  });

  it.each([
    '/usr/local/bin/wrapper-opencode',
    '/home/che/bin/opencode-wrapper',
    '/home/che/bin/notopencode',
  ])('#2717 C3 durable control binding stays unbound for non-opencode basename %s', (executable) => {
    const base = `${executable} --hostname 127.0.0.1 --port 18891 --agent 'pack-opk-fixture'`;
    expect(openCodeControlFromCommand(base)).toBeUndefined();
    // Flag-shaped / executable-shaped text inside the quoted inline config is never control authority.
    const forged = `OPENCODE_CONFIG_CONTENT='{"note":"hello opencode --hostname 127.0.0.1 --port 18891 --agent fixture"}' ${executable} --hostname 127.0.0.1 --port 18892`;
    expect(openCodeControlFromCommand(forged)).toBeUndefined();
    expect(openCodeControlFromCommand(`OPENCODE_CONFIG_CONTENT='{"note":"x /opt/bin/opencode --hostname 127.0.0.1 --port 18891"}' ${executable} --hostname 127.0.0.1 --port 18892 --session 'ses_2717abc'`)).toBeUndefined();
    expect(openCodeControlFromCommand(
      `OPENCODE_CONFIG_CONTENT='{}' XDG_STATE_HOME='/tmp/state' ${base} --session 'ses_2717abc'`,
    )).toBeUndefined();
  });

  it('rejects stale terminal-show generation evidence', () => {
    const staleTerminal = {
      handle: 'term-family-stale',
      incarnationId: 'generation-family-current',
      worktreePath: process.cwd(),
      title: 'family-stale',
      command: 'opencode --agent pack-opk-fixture',
      status: 'running' as const,
    };
    const stale = new OrcaTaskRuntimeAdapter({
      runJson: vi.fn((): OrcaJsonResponse => ({ ok: true, result: { terminal: staleTerminal } })) as never,
    });
    expect(stale.observeComposerFamily?.({
      runtime: 'orca',
      id: staleTerminal.handle,
      generation: 'generation-family-old',
    })).toEqual({
      status: 'unbound',
      reason: 'worker_generation_not_found',
      provenance: 'orca-terminal-show',
    });
  });

  it('classifies trustworthy non-OpenCode terminal-show command metadata for Cursor routing', () => {
    const terminal = {
      handle: 'term-family-cursor',
      incarnationId: 'generation-family-cursor',
      worktreePath: process.cwd(),
      title: 'cursor',
      agentIdentity: 'cursor',
      command: 'cursor-agent --resume fixture',
      status: 'running' as const,
    };
    const adapter = new OrcaTaskRuntimeAdapter({
      runJson: vi.fn((): OrcaJsonResponse => ({ ok: true, result: { terminal } })) as never,
    });
    expect(adapter.observeComposerFamily?.({
      runtime: 'orca',
      id: terminal.handle,
      generation: terminal.incarnationId,
    })).toEqual({
      status: 'known',
      family: 'non-opencode',
      command: terminal.command,
      agentIdentity: terminal.agentIdentity,
      provenance: 'orca-terminal-show',
    });
  });

  it('uses health and visible TUI append/submit for an exact spawned OpenCode worker', () => {
    const requests: Array<{ url: string; method: 'GET' | 'POST'; body?: string; timeoutMs: number }> = [];
    const adapter = makeAdapter((input) => {
      requests.push(input);
      if (input.url.endsWith('/global/health')) return { status: 200, body: JSON.stringify({ healthy: true, version: '1.18.25' }) };
      if (input.url.includes('/session?directory=')) return { status: 200, body: JSON.stringify([{ id: 'ses-visible', directory: process.cwd() }]) };
      return { status: 200, body: 'true' };
    });
    const spawned = adapter.spawnWorker({
      title: 'opencode',
      command: 'opencode --hostname 127.0.0.1 --port 18891 --agent pack-opk-fixture',
    });
    expect(spawned.status).toBe('ok');
    if (spawned.status !== 'ok') return;

    expect(adapter.openCodeHealth(spawned.value.identity)).toEqual({
      status: 'ok', value: { healthy: true, version: '1.18.25' },
    });
    const control = adapter.composerControl?.(spawned.value.identity);
    expect(control?.kind).toBe('opencode-http');
    expect(control?.dispatch({
      worker: spawned.value.identity,
      action: 'submit-prompt',
      text: 'delivery pointer',
    }).status).toBe('dispatched');
    expect(requests.map(({ method, url }) => ({ method, url }))).toEqual([
      { method: 'GET', url: 'http://127.0.0.1:18891/global/health' },
      { method: 'GET', url: 'http://127.0.0.1:18891/session?directory=' + encodeURIComponent(process.cwd()) },
      { method: 'POST', url: 'http://127.0.0.1:18891/tui/append-prompt' },
      { method: 'POST', url: 'http://127.0.0.1:18891/tui/submit-prompt' },
    ]);
    expect(requests[2]?.body).toBe(JSON.stringify({ text: 'delivery pointer' }));
    expect(requests[3]?.body).toBeUndefined();
  });

  it('dispatches through the visible TUI when directory has root and fork sessions', () => {
    const requests: Array<{ url: string; method: 'GET' | 'POST'; body?: string; timeoutMs: number }> = [];
    const adapter = makeAdapter((input) => {
      requests.push(input);
      return { status: 200, body: 'true' };
    });
    const spawned = adapter.spawnWorker({
      title: 'opencode',
      command: 'opencode --hostname 127.0.0.1 --port 18891 --agent pack-opk-fixture',
    });
    expect(spawned.status).toBe('ok');
    if (spawned.status !== 'ok') return;

    expect(adapter.composerControl?.(spawned.value.identity)?.dispatch({
      worker: spawned.value.identity,
      action: 'submit-prompt',
      text: 'root-and-fork-safe',
    })).toMatchObject({ status: 'dispatched' });
    expect(requests.map(({ method, url }) => ({ method, url }))).toEqual([
      { method: 'POST', url: 'http://127.0.0.1:18891/tui/append-prompt' },
      { method: 'POST', url: 'http://127.0.0.1:18891/tui/submit-prompt' },
    ]);
  });

  it('bounds each OpenCode dispatch subcall by one aggregate deadline', () => {
    let clock = 0;
    const requests: Array<{ url: string; timeoutMs: number }> = [];
    const adapter = makeAdapter((input) => {
      requests.push({ url: input.url, timeoutMs: input.timeoutMs });
      if (input.method === 'POST' && input.url.endsWith('/tui/append-prompt')) {
        clock = 101;
      }
      return { status: 200, body: 'true' };
    }, () => clock, (operation) => {
      if (operation === 'terminal list') clock = 80;
    });
    const spawned = adapter.spawnWorker({ title: 'opencode', command: 'opencode --hostname 127.0.0.1 --port 18891 --agent pack-opk-fixture' });
    expect(spawned.status).toBe('ok');
    if (spawned.status !== 'ok') return;

    const result = adapter.composerControl?.(spawned.value.identity)?.dispatch({
      worker: spawned.value.identity,
      action: 'submit-prompt',
      text: 'deadline',
    }, { timeoutMs: 100 });
    expect(result).toEqual({ status: 'send_failed', reason: 'runtime_timeout' });
    expect(requests).toHaveLength(1);
    expect(requests[0]?.timeoutMs).toBeGreaterThan(0);
    expect(requests[0]?.timeoutMs).toBeLessThan(20);
  });

  it('leaves headroom on readiness, append, and submit HTTP subprocesses', () => {
    const outerTimeoutMs = 4_000;
    const requests: number[] = [];
    const adapter = makeAdapter((input) => {
      requests.push(input.timeoutMs);
      if (input.url.endsWith('/global/health')) {
        return { status: 200, body: JSON.stringify({ healthy: true, version: '1.18.25' }) };
      }
      if (input.url.includes('/session?directory=')) {
        return { status: 200, body: JSON.stringify([{ id: 'ses-visible', directory: process.cwd() }]) };
      }
      return { status: 200, body: 'true' };
    });
    const spawned = adapter.spawnWorker({
      title: 'opencode',
      command: 'opencode --hostname 127.0.0.1 --port 18891 --agent pack-opk-fixture',
    });
    expect(spawned.status).toBe('ok');
    if (spawned.status !== 'ok') return;
    expect(adapter.openCodeHealth(spawned.value.identity, { timeoutMs: outerTimeoutMs }).status).toBe('ok');
    expect(adapter.composerControl?.(spawned.value.identity)?.dispatch({
      worker: spawned.value.identity,
      action: 'submit-prompt',
      text: 'bounded delivery',
    }, { timeoutMs: outerTimeoutMs })).toMatchObject({ status: 'dispatched' });
    expect(requests.length).toBeGreaterThanOrEqual(4);
    for (const timeoutMs of requests) {
      expect(timeoutMs).toBeGreaterThan(0);
      expect(timeoutMs).toBeLessThan(outerTimeoutMs);
    }
  });

  it('retains OpenCode control when task adapter upgrades pty identity', () => {
    const handle = 'term-opencode-pty';
    const ptyGeneration = '/tmp/opencode-pty@@pty-generation';
    const exactGeneration = 'incarnation-opencode-generation';
    const command = 'opencode --hostname 127.0.0.1 --port 18891 --agent pack-opk-fixture';
    const terminal = {
      handle,
      incarnationId: exactGeneration,
      worktreePath: process.cwd(),
      title: 'opencode',
      status: 'running' as const,
    };
    const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse => {
      const operation = `${args[0] ?? ''} ${args[1] ?? ''}`;
      if (operation === 'terminal create') {
        return { ok: true, result: { terminal: { handle, ptyId: ptyGeneration, title: 'opencode' } } };
      }
      if (operation === 'terminal show' || operation === 'terminal list') {
        return operation === 'terminal show'
          ? { ok: true, result: { terminal } }
          : { ok: true, result: { totalCount: 1, truncated: false, terminals: [terminal] } };
      }
      if (operation === 'worktree current') {
        return { ok: false, error: { code: 'not_available', message: 'fixture' } };
      }
      return { ok: false, error: { code: 'unexpected_operation', message: operation } };
    });
    const adapter = new OrcaTaskRuntimeAdapter({
      runJson: runJson as never,
      openCodeHttpRequest: (input) => ({
        status: 200,
        body: input.url.includes('/session?directory=')
          ? JSON.stringify([{ id: 'ses-visible', directory: process.cwd() }])
          : JSON.stringify({ healthy: true, version: '1.18.25' }),
      }),
    });

    const spawned = adapter.spawnWorker({ title: 'opencode', command });
    expect(spawned.status).toBe('ok');
    if (spawned.status !== 'ok') return;
    expect(spawned.value.identity.generation).toBe(exactGeneration);
    expect(adapter.openCodeHealth(spawned.value.identity)).toMatchObject({
      status: 'ok',
      value: { healthy: true, version: '1.18.25' },
    });
  });

  it('does not create an OpenCode session when an idle worker has none', () => {
    const requests: Array<{ url: string; method: 'GET' | 'POST'; body?: string }> = [];
    const adapter = makeAdapter((input) => {
      requests.push(input);
      if (input.url.endsWith('/global/health')) {
        return { status: 200, body: JSON.stringify({ healthy: true, version: '1.18.25' }) };
      }
      return { status: 200, body: 'true' };
    });
    const spawned = adapter.spawnWorker({
      title: 'opencode',
      command: 'opencode --hostname 127.0.0.1 --port 18891 --agent pack-opk-fixture',
    });
    expect(spawned.status).toBe('ok');
    if (spawned.status !== 'ok') return;

    const control = adapter.composerControl?.(spawned.value.identity);
    expect(control?.dispatch({
      worker: spawned.value.identity,
      action: 'submit-prompt',
      text: 'first delivery pointer',
    })).toMatchObject({ status: 'dispatched' });
    expect(requests.map(({ method, url }) => ({ method, url }))).toEqual([
      { method: 'POST', url: 'http://127.0.0.1:18891/tui/append-prompt' },
      { method: 'POST', url: 'http://127.0.0.1:18891/tui/submit-prompt' },
    ]);
  });

  it('does not recover OpenCode control from terminal command metadata on a fresh adapter', () => {
    const requests: string[] = [];
    const first = makeAdapter((input) => {
      requests.push(input.url);
      if (input.url.endsWith('/global/health')) return { status: 200, body: JSON.stringify({ healthy: true, version: '1.18.25' }) };
      return { status: 200, body: 'true' };
    });
    const spawned = first.spawnWorker({
      title: 'opencode',
      command: 'opencode --hostname 127.0.0.1 --port 18891 --agent pack-opk-fixture',
    });
    expect(spawned.status).toBe('ok');
    if (spawned.status !== 'ok') return;

    const second = makeAdapter((input) => {
      requests.push(input.url);
      return { status: 200, body: 'true' };
    });
    expect(second.composerControl?.(spawned.value.identity)).toBeUndefined();
    expect(requests).toEqual([]);
  });

  it('bounds health HTTP timeout by the remaining health deadline', () => {
    let clock = 0;
    const requests: Array<{ url: string; timeoutMs: number }> = [];
    const terminal = {
      handle: 'term-opencode-http',
      incarnationId: 'generation-opencode-http',
      worktreePath: process.cwd(),
      title: 'opencode',
      command: 'opencode --hostname 127.0.0.1 --port 18891 --agent pack-opk-fixture',
      status: 'running' as const,
    };
    // The fixture's terminal lookup represents the slow first half of one probe.
    const slow = new OrcaTaskRuntimeAdapter({
      now: () => clock,
      runJson: vi.fn((args: readonly string[]): OrcaJsonResponse => {
        const operation = `${args[0] ?? ''} ${args[1] ?? ''}`;
        if (operation === 'terminal show') return { ok: true, result: { terminal } };
        if (operation === 'terminal list') { clock = 80; return { ok: true, result: { totalCount: 1, truncated: false, terminals: [terminal] } }; }
        return operation === 'worktree current'
          ? { ok: false, error: { code: 'not_available', message: 'fixture' } }
          : operation === 'terminal create'
            ? { ok: true, result: { terminal } }
            : { ok: false, error: { code: 'unexpected_operation', message: operation } };
      }) as never,
      openCodeHttpRequest: (input) => {
        requests.push({ url: input.url, timeoutMs: input.timeoutMs });
        if (input.url.includes('/session')) return { status: 200, body: JSON.stringify([{ id: 'ses-fixture', directory: process.cwd() }]) };
        if (input.url.includes('/event')) return { status: 200, body: '' };
        return { status: 200, body: JSON.stringify({ healthy: true, version: '1.18.25' }) };
      },
    });
    const identity = { runtime: 'orca' as const, id: 'term-opencode-http', generation: 'generation-opencode-http' };
    expect(slow.spawnWorker({ title: 'opencode', command: 'opencode --hostname 127.0.0.1 --port 18891 --agent pack-opk-fixture' }).status).toBe('ok');
    const health = slow.openCodeHealth(identity, { timeoutMs: 100 });
    expect(health.status).toBe('ok');
    expect(requests.length).toBeGreaterThan(0);
    for (const request of requests) {
      expect(request.timeoutMs).toBeGreaterThan(0);
      expect(request.timeoutMs).toBeLessThan(20);
    }
  });

  it('requires a session whose directory matches the worker during readiness', () => {
    const adapter = makeAdapter((input) => input.url.endsWith('/global/health')
      ? { status: 200, body: JSON.stringify({ healthy: true, version: '1.18.25' }) }
      : { status: 200, body: JSON.stringify([{ id: 'ses-other', directory: '/tmp/other-workspace' }]) });
    const spawned = adapter.spawnWorker({ title: 'opencode', command: 'opencode --hostname 127.0.0.1 --port 18891 --agent pack-opk-fixture' });
    expect(spawned.status).toBe('ok');
    if (spawned.status !== 'ok') return;

    expect(adapter.openCodeHealth(spawned.value.identity)).toMatchObject({
      status: 'unsupported',
      reason: 'opencode_session_directory_mismatch',
    });
  });

  it('refuses TUI delivery when the screen predicate finds human-authored text', () => {
    const requests: string[] = [];
    const adapter = makeAdapter((input) => {
      requests.push(input.url);
      return { status: 200, body: 'true' };
    }, undefined, undefined, ['┃ human-authored text', '╹▀▀▀▀▀▀']);
    const spawned = adapter.spawnWorker({ title: 'opencode', command: 'opencode --hostname 127.0.0.1 --port 18891 --agent pack-opk-fixture' });
    expect(spawned.status).toBe('ok');
    if (spawned.status !== 'ok') return;

    expect(adapter.composerControl?.(spawned.value.identity)?.dispatch({
      worker: spawned.value.identity,
      action: 'submit-prompt',
      text: 'delivery pointer',
    })).toEqual({ status: 'send_failed', reason: 'opencode_composer_not_empty' });
    expect(requests).toEqual([]);
  });

  it('uses composer geometry to preserve human-authored OpenCode text', () => {
    expect(isOpenCodeComposerEmpty(['idle splash', '┃', '╹▀▀▀▀▀▀'])).toBe(true);
    expect(isOpenCodeComposerEmpty(['idle splash', '┃   ', '╹▀▀▀▀▀▀'])).toBe(true);
    expect(isOpenCodeComposerEmpty(['idle splash', '\u001b[38;5;250m┃  Ask anything...\u001b[0m', '╹▀▀▀▀▀▀'])).toBe(true);
    expect(isOpenCodeComposerEmpty(['idle splash', '┃  Pack-Opk-151bd854148541919ddf2dd24aa069f5 · GLM 5.3 Flash TeamoRouter', '╹▀▀▀▀▀▀'])).toBe(true);
    expect(isOpenCodeComposerEmpty(['idle splash', '┃  Pack-Opk-                             ·Muse Spark 1.2 Free OpenCode', '┃  D51fd897bc56456082244bcd2e565320                           Zen', '╹▀▀▀▀▀▀'])).toBe(true);
    expect(isOpenCodeComposerEmpty(['idle splash', '┃  TeamoRouter 钱包余额不足，请前往 https://teamorouter.cn/dashboard?buy=1 充值后继续使用', '╹▀▀▀▀▀▀'])).toBe(true);
    expect(isOpenCodeComposerEmpty(['idle splash', '┃  Ask anything... "Fix broken tests"', '╹▀▀▀▀▀▀'])).toBe(true);
    expect(isOpenCodeComposerEmpty(['idle splash', '│ Ask anything…', '╹▀▀▀▀▀▀'])).toBe(true);
    expect(isOpenCodeComposerEmpty(['idle splash', '┃  Ask anything… "Fix a TODO in the codebase"', '╹▀▀▀▀▀▀'])).toBe(true);
    expect(isOpenCodeComposerEmpty(['idle splash', '┃  Ask anything… fix the auth bug', '╹▀▀▀▀▀▀'])).toBe(false);
    expect(isOpenCodeComposerEmpty(['idle splash', '┃ human text', '╹▀▀▀▀▀▀'])).toBe(false);
    expect(isOpenCodeComposerEmpty(['OpenCode', 'no composer'])).toBe(false);
    expect(isOpenCodeComposerEmpty(['╹▀▀▀▀▀▀', '┃ human text', '╹▀▀▀▀▀▀', '┃   ', '╹▀▀▀▀▀▀'])).toBe(true);
  });

  it('treats a measured idle OpenCode pane as empty so a pointer can still be written', () => {
    // Issue #2026 AC5. These two lines were read from live smoke child panes: the quoted
    // suggestion rotates and belongs to the placeholder, not to composer content. Requiring the
    // placeholder to stand alone makes every idle pane look busy, so submit-prompt answers
    // opencode_composer_not_empty and no orchestration pointer is ever written.
    const idlePanes = [
      ['idle splash', '┃', '┃  Ask anything… "Fix a TODO in the codebase"', '┃', '┃  Pack-Opk-Fc8e7b3661df4fcf9dd87c3e1389b93a · GPT-5.6 Luna OpenAI', '╹▀▀▀▀▀▀'],
      ['idle splash', '┃  Ask anything… "What is the tech stack of this project?"', '┃  Pack-Opk-74ee63e8dbab4aeea656692dd8b573fb · GPT-5.6 Luna OpenAI', '╹▀▀▀▀▀▀'],
    ];
    for (const pane of idlePanes) expect(isOpenCodeComposerEmpty(pane)).toBe(true);
    // Captured live from a pane launched by buildExecutorCommand, whose agent is the plain
    // `pack` agent rather than a per-run Pack-Opk-<hash> one. Both status-line shapes exist in
    // production and both must read as chrome, or no pointer can be written to that pane.
    expect(isOpenCodeComposerEmpty([
      '                       ┃',
      '                       ┃  Ask anything… "Fix broken tests"',
      '                       ┃',
      '                       ┃  Pack · GPT-5.6 Luna OpenAI · high',
      '                       ╹▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀▀',
    ])).toBe(true);
    // The hole closed by the original change stays closed: unquoted text after the placeholder,
    // and human text on its own, are composer content.
    expect(isOpenCodeComposerEmpty(['idle splash', '┃  Ask anything… fix the auth bug', '╹▀▀▀▀▀▀'])).toBe(false);
    expect(isOpenCodeComposerEmpty(['idle splash', '┃  fix the auth bug', '╹▀▀▀▀▀▀'])).toBe(false);
  });

  it('rejects malformed TUI prompt API responses', () => {
    const adapter = makeAdapter((input) => {
      return { status: 200, body: '' };
    });
    const spawned = adapter.spawnWorker({ title: 'opencode', command: 'opencode --hostname 127.0.0.1 --port 18891 --agent pack-opk-fixture' });
    expect(spawned.status).toBe('ok');
    if (spawned.status !== 'ok') return;
    const control = adapter.composerControl?.(spawned.value.identity);
    expect(control?.dispatch({ worker: spawned.value.identity, action: 'submit-prompt', text: 'reject' })).toEqual({ status: 'send_failed', reason: 'opencode_tui_response_schema_mismatch' });
  });

  it.each([
    [404, '{}', 'opencode_http_status_404'],
    [200, JSON.stringify({ healthy: true }), 'opencode_health_schema_mismatch'],
  ])('fails loudly on OpenCode health HTTP/schema breakage (%s)', (status, body, reason) => {
    const adapter = makeAdapter(() => ({ status, body }));
    const spawned = adapter.spawnWorker({
      title: 'opencode',
      command: 'opencode --hostname 127.0.0.1 --port 18891 --agent pack-opk-fixture',
    });
    expect(spawned.status).toBe('ok');
    if (spawned.status !== 'ok') return;
    expect(adapter.openCodeHealth(spawned.value.identity)).toMatchObject({ status: expect.any(String), reason });
  });
});

describe('Orca task adapter destructive operations', () => {
  it('prevalidates exact path and head before one remove', () => {
    const runner = workspaceRunner();
    const adapter = new OrcaTaskRuntimeAdapter({ runner: runner as never });
    const result = adapter.removeWorkspace({
      workspacePath: '/tmp/worktree-1248',
      expectedHeadSha: 'a'.repeat(40),
    });
    expect(result).toEqual({ status: 'ok', value: { removed: true } });
    expect(runner.mock.calls.map((call) => call[1]?.slice(0, 2))).toEqual([
      ['worktree', 'show'],
      ['worktree', 'rm'],
    ]);
    expect(runner.mock.calls[1]?.[1]).toContain('id:worktree-1248');
  });

  it('does not remove when the observed head changed', () => {
    const runner = workspaceRunner();
    const adapter = new OrcaTaskRuntimeAdapter({ runner: runner as never });
    const result = adapter.removeWorkspace({
      workspacePath: '/tmp/worktree-1248',
      expectedHeadSha: 'b'.repeat(40),
    });
    expect(result).toEqual({
      status: 'failed',
      operation: 'remove_workspace',
      reason: 'runtime_workspace_head_mismatch',
    });
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it('does not remove when the native path differs', () => {
    const runner = workspaceRunner();
    runner.mockImplementationOnce((_command: string, _args: readonly string[]) => ({
      stdout: JSON.stringify({
        ok: true,
        result: {
          worktree: {
            id: 'foreign',
            path: '/tmp/foreign-worktree',
            head: 'a'.repeat(40),
          },
        },
      }),
      stderr: '', status: 0,
    }));
    const adapter = new OrcaTaskRuntimeAdapter({ runner: runner as never });
    const result = adapter.removeWorkspace({
      workspacePath: '/tmp/worktree-1248',
      expectedHeadSha: 'a'.repeat(40),
    });
    expect(result).toEqual({
      status: 'failed',
      operation: 'remove_workspace',
      reason: 'runtime_workspace_path_mismatch',
    });
    expect(runner).toHaveBeenCalledTimes(1);
  });

  it('consumes close authority before an ambiguous transport result', () => {
    const handle = 'owned-terminal';
    const generation = 'owned-generation';
    const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse => {
      const operation = `${args[0] ?? ''} ${args[1] ?? ''}`;
      switch (operation) {
        case 'terminal create':
          return {
            ok: true,
            result: { terminal: { handle, incarnationId: generation, title: 'owned' } },
          };
        case 'worktree current':
          return {
            ok: true,
            result: { worktree: { path: '/tmp/worktree-1248', head: 'a'.repeat(40) } },
          };
        case 'terminal list':
          return {
            ok: true,
            result: {
              totalCount: 1,
              truncated: false,
              terminals: [{
                handle,
                incarnationId: generation,
                title: 'owned',
                worktreePath: '/tmp/worktree-1248',
                status: 'running',
              }],
            },
          };
        case 'terminal close':
          return {
            ok: false,
            outcomeCategory: 'empty_stdout',
            error: { code: 'empty_stdout', message: 'ambiguous close result' },
          };
        default:
          return {
            ok: false,
            error: { code: 'unexpected_operation', message: operation },
          };
      }
    });
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });
    const spawned = adapter.spawnWorker({ title: 'owned', command: 'cursor-agent' });
    expect(spawned.status).toBe('ok');
    if (spawned.status !== 'ok') return;

    expect(adapter.stopWorker(spawned.value.identity)).toEqual({
      status: 'failed',
      operation: 'stop_worker',
      reason: 'runtime_response_invalid',
    });
    expect(adapter.stopWorker(spawned.value.identity)).toEqual({
      status: 'failed',
      operation: 'stop_worker',
      reason: 'worker_not_owned_by_runtime_instance',
    });
    expect(runJson.mock.calls.filter((call) => call[0]?.[1] === 'close')).toHaveLength(1);
  });

  it('does not retry an explicit runtime_error rejection', () => {
    const handle = 'rejected-terminal';
    const generation = 'rejected-generation';
    const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse => {
      const operation = `${args[0] ?? ''} ${args[1] ?? ''}`;
      switch (operation) {
        case 'terminal create':
          return {
            ok: true,
            result: { terminal: { handle, incarnationId: generation, title: 'owned' } },
          };
        case 'worktree current':
          return {
            ok: true,
            result: { worktree: { path: '/tmp/worktree-1248', head: 'a'.repeat(40) } },
          };
        case 'terminal list':
          return {
            ok: true,
            result: {
              totalCount: 1,
              truncated: false,
              terminals: [{
                handle,
                incarnationId: generation,
                title: 'owned',
                worktreePath: '/tmp/worktree-1248',
                status: 'running',
              }],
            },
          };
        case 'terminal close':
          return {
            ok: false,
            error: { code: 'runtime_error', message: 'explicit rejection' },
          };
        default:
          return {
            ok: false,
            error: { code: 'unexpected_operation', message: operation },
          };
      }
    });
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });
    const spawned = adapter.spawnWorker({ title: 'owned', command: 'cursor-agent' });
    expect(spawned.status).toBe('ok');
    if (spawned.status !== 'ok') return;

    expect(adapter.stopWorker(spawned.value.identity)).toEqual({
      status: 'failed',
      operation: 'stop_worker',
      reason: 'runtime_operation_failed',
    });
    expect(runJson.mock.calls.filter((call) => call[0]?.[1] === 'close')).toHaveLength(1);
    expect(adapter.stopWorker(spawned.value.identity)).toEqual({
      status: 'failed',
      operation: 'stop_worker',
      reason: 'worker_not_owned_by_runtime_instance',
    });
    expect(runJson.mock.calls.filter((call) => call[0]?.[1] === 'close')).toHaveLength(1);
  });

  it('retains deterministic worker identity after one ambiguous dispatch', () => {
    const adapter = new DeterministicRuntimeAdapter();
    const dispatch = vi.spyOn(adapter, 'dispatchInput').mockReturnValue({
      status: 'dispatch_unknown',
      reason: 'transport_interrupted',
    });
    const stop = vi.spyOn(adapter, 'stopWorker');

    const result = executeRuntimeTaskLifecycle({
      adapter,
      title: 'owned',
      command: 'cursor-agent',
      prompt: 'verify',
      acquireClaim: () => ({ ok: true }),
    });

    expect(result).toMatchObject({
      stage: 'dispatch',
      result: { status: 'dispatch_unknown', reason: 'transport_interrupted' },
      worker: {
        identity: {
          runtime: 'test',
          id: 'worker-1',
          generation: 'generation-1',
        },
      },
    });
    expect(dispatch).toHaveBeenCalledTimes(1);
    expect(stop).not.toHaveBeenCalled();
  });

  it('retains Orca worker identity after one ambiguous dispatch', () => {
    const handle = 'ambiguous-terminal';
    const generation = 'ambiguous-generation';
    const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse => {
      const operation = `${args[0] ?? ''} ${args[1] ?? ''}`;
      switch (operation) {
        case 'terminal create':
          return {
            ok: true,
            result: { terminal: { handle, incarnationId: generation, title: 'owned' } },
          };
        case 'worktree current':
          return {
            ok: true,
            result: { worktree: { path: '/tmp/worktree-1248', head: 'a'.repeat(40) } },
          };
        case 'terminal list':
          return {
            ok: true,
            result: {
              totalCount: 1,
              truncated: false,
              terminals: [{
                handle,
                incarnationId: generation,
                title: 'owned',
                worktreePath: '/tmp/worktree-1248',
                status: 'running',
              }],
            },
          };
        case 'terminal send':
          return {
            ok: false,
            outcomeCategory: 'empty_stdout',
            error: { code: 'empty_stdout', message: 'ambiguous send result' },
          };
        default:
          return {
            ok: false,
            error: { code: 'unexpected_operation', message: operation },
          };
      }
    });
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });

    const result = executeRuntimeTaskLifecycle({
      adapter,
      title: 'owned',
      command: 'cursor-agent',
      prompt: 'verify',
      acquireClaim: () => ({ ok: true }),
    });

    expect(result).toMatchObject({
      stage: 'dispatch',
      result: { status: 'dispatch_unknown' },
      worker: { identity: { runtime: 'orca', id: handle, generation } },
    });
    expect(runJson.mock.calls.filter((call) => call[0]?.[1] === 'send')).toHaveLength(1);
    expect(runJson.mock.calls.filter((call) => call[0]?.[1] === 'close')).toHaveLength(0);
  });
});

describe('Orca assignment resolution', () => {
  // Sanitized worker-show JSON boundary fixture (Issue #2991). A terminal
  // binding is not a heartbeat; both public consumers must agree.
  const fixtureTerminal = {
    handle: 'term-fixture', incarnationId: 'generation-fixture', worktreeId: 'tree-fixture',
    worktreePath: '/tmp/synthetic-tree', status: 'running', title: 'synthetic worker',
  };
  const binding = { provider: 'orca', bindingKey: 'dispatch-fixture' };
  const unresolved = {
    status: 'failed', operation: 'resolve_assignment_worker', reason: 'assignment_target_unresolved',
  };
  function producerFixture(heartbeat: string | null | undefined, snake = false) {
    return {
      dispatch: { id: binding.bindingKey, status: 'dispatched',
        ...(heartbeat === undefined ? {} : snake ? { last_heartbeat_at: heartbeat } : { lastHeartbeatAt: heartbeat }) },
      worker: { state: 'ready', stage: 'input_accepted',
        ...(snake ? { agent_terminal_handle: fixtureTerminal.handle, worktree_id: fixtureTerminal.worktreeId }
          : { agentTerminalHandle: fixtureTerminal.handle, worktreeId: fixtureTerminal.worktreeId }) },
      terminal: { handle: fixtureTerminal.handle, incarnationId: fixtureTerminal.incarnationId,
        worktreeId: fixtureTerminal.worktreeId },
      terminalResource: { terminalHandle: fixtureTerminal.handle, worktreeId: fixtureTerminal.worktreeId,
        originDispatchId: binding.bindingKey, ownerDispatchId: binding.bindingKey, releaseState: 'not_requested' },
      observation: { exactWorker: true, status: 'live' },
    };
  }
  function fixtureAdapter(shown: unknown, terminal = fixtureTerminal) {
    const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse => {
      const op = args.slice(0, 2).join(' ');
      if (op === 'orchestration worker-show') return { ok: true, result: shown };
      if (op === 'terminal show') return { ok: true, result: { terminal } };
      return { ok: false, error: { code: 'unexpected_operation', message: op } };
    });
    return { adapter: new OrcaTaskRuntimeAdapter({ runJson: runJson as never }), runJson };
  }

  it.each([false, true])('uses identical lifecycle semantics for snake_case=%s (#2991)', snake => {
    for (const [label, heartbeat] of [
      ['fresh', currentOrcaHeartbeat()],
      ['stale', currentOrcaHeartbeat(11 * 60_000)],
      ['null', null],
      ['missing', undefined],
      ['unknown', 'unknown'],
      ['future', new Date(Date.now() + 60_000).toISOString()],
    ] as const) {
      const { adapter, runJson } = fixtureAdapter(producerFixture(heartbeat, snake));
      const observed = adapter.observeAssignmentLifecycle(binding);
      const resolved = adapter.resolveAssignmentWorker(binding);
      if (label === 'fresh') {
        expect(observed).toMatchObject({ status: 'ok', value: { kind: 'active',
          worker: { identity: { id: fixtureTerminal.handle, generation: fixtureTerminal.incarnationId } } } });
        expect(resolved).toMatchObject({ status: 'ok', value: { kind: 'resolved',
          worker: { identity: { id: fixtureTerminal.handle, generation: fixtureTerminal.incarnationId } } } });
      } else {
        expect(resolved).toEqual(unresolved);
        expect(observed).toEqual(label === 'stale'
          ? { status: 'ok', value: { kind: 'live_unready', identity: {
            runtime: 'orca', id: fixtureTerminal.handle, generation: fixtureTerminal.incarnationId } } }
          : unresolved);
      }
      expect(runJson.mock.calls.every(([args]) => ['orchestration worker-show', 'terminal show']
        .includes(args.slice(0, 2).join(' ')))).toBe(true);
    }
  });

  it('accepts identical aliases but refuses contradictions before native lookup (#2991)', () => {
    const shown = producerFixture(currentOrcaHeartbeat());
    const same = { ...shown, dispatch: { ...shown.dispatch,
      last_heartbeat_at: shown.dispatch.lastHeartbeatAt }, worker: { ...shown.worker,
      agent_terminal_handle: fixtureTerminal.handle, worktree_id: fixtureTerminal.worktreeId } };
    // Both forms carry the very same value, not two independent heartbeats.
    expect(fixtureAdapter(same).adapter.resolveAssignmentWorker(binding)).toMatchObject({
      status: 'ok', value: { kind: 'resolved' },
    });
    const contradictions = [
      { ...same, dispatch: { ...same.dispatch, last_heartbeat_at: null } },
      { ...same, worker: { ...same.worker, agent_terminal_handle: 'foreign-terminal' } },
      { ...same, worker: { ...same.worker, worktree_id: 'foreign-tree' } },
      { ...shown, terminal: { ...shown.terminal, incarnation_id: 'foreign-generation' } },
      { ...shown, terminalResource: { ...shown.terminalResource, owner_dispatch_id: 'foreign-dispatch' } },
      { ...shown, terminalResource: { ...shown.terminalResource, origin_dispatch_id: 'foreign-dispatch' } },
      { ...shown, terminalResource: { ...shown.terminalResource, ownerDispatchId: 'foreign-dispatch' } },
      { ...shown, terminal: { ...shown.terminal, handle: 'foreign-terminal' } },
      { ...shown, terminal: { ...shown.terminal, worktreeId: 'foreign-tree' } },
      { ...shown, dispatch: { ...shown.dispatch, id: 'foreign-dispatch' } },
      { ...shown, terminalResource: { ...shown.terminalResource, releaseState: 'retained',
        originDispatchId: 'foreign-dispatch' } },
      { ...shown, observation: { ...shown.observation, exact_worker: false } },
    ];
    for (const contradiction of contradictions) {
      const { adapter, runJson } = fixtureAdapter(contradiction);
      expect(adapter.observeAssignmentLifecycle(binding)).toEqual(unresolved);
      expect(adapter.resolveAssignmentWorker(binding)).toEqual(unresolved);
      expect(runJson.mock.calls.every(([args]) => args[0] === 'orchestration')).toBe(true);
    }
  });

  it.each([0, 11 * 60_000])('rejects changed native incarnation/worktree at age %s (#2991)', age => {
    const shown = producerFixture(currentOrcaHeartbeat(age));
    for (const native of [
      { ...fixtureTerminal, incarnationId: 'foreign-generation' },
      { ...fixtureTerminal, worktreeId: 'foreign-tree' },
      { ...fixtureTerminal, handle: 'foreign-terminal' },
    ]) {
      const { adapter } = fixtureAdapter(shown, native);
      expect(adapter.observeAssignmentLifecycle(binding)).toEqual(unresolved);
      expect(adapter.resolveAssignmentWorker(binding)).toEqual(unresolved);
    }
  });

  it('accepts a transferred resource only under its exact current owner (#2991)', () => {
    const shown = producerFixture(currentOrcaHeartbeat());
    const { adapter } = fixtureAdapter({ ...shown, terminalResource: {
      ...shown.terminalResource, originDispatchId: 'previous-dispatch',
    } });
    expect(adapter.resolveAssignmentWorker(binding)).toMatchObject({ status: 'ok', value: { kind: 'resolved' } });
    expect(adapter.observeAssignmentLifecycle(binding)).toMatchObject({ status: 'ok', value: { kind: 'active' } });
  });

  it.each([null, undefined, '', '   '])(
    'rejects a foreign-origin resource without explicit current owner (%s) (#2991)',
    ownerDispatchId => {
      const shown = producerFixture(currentOrcaHeartbeat());
      const { terminalHandle, worktreeId, releaseState } = shown.terminalResource;
      const { adapter, runJson } = fixtureAdapter({ ...shown, terminalResource: {
        terminalHandle, worktreeId, releaseState, originDispatchId: 'previous-dispatch',
        ...(ownerDispatchId === undefined ? {} : { ownerDispatchId }),
      } });
      expect(adapter.observeAssignmentLifecycle(binding)).toEqual(unresolved);
      expect(adapter.resolveAssignmentWorker(binding)).toEqual(unresolved);
      expect(runJson.mock.calls.every(([args]) => args[0] === 'orchestration')).toBe(true);
    },
  );

  it('never promotes idle or input_accepted alone for an external worker (#2991)', () => {
    const shown = producerFixture(null);
    for (const stage of ['idle', 'input_accepted']) {
      const { adapter } = fixtureAdapter({ ...shown, worker: { ...shown.worker, stage },
        terminalResource: { ...shown.terminalResource, ownershipState: 'external' } });
      expect(adapter.observeAssignmentLifecycle(binding)).toEqual(unresolved);
      expect(adapter.resolveAssignmentWorker(binding)).toEqual(unresolved);
    }
  });

  it.each(['live', 'running'] as const)(
    'accepts exact %s Dispatch only with the pinned producer-backed active contract',
    (observationStatus) => {
      const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse => {
        const operation = `${args[0] ?? ''} ${args[1] ?? ''}`;
        if (operation === 'orchestration worker-show') {
          return { ok: true, result: producerBackedActiveWorkerShow(observationStatus) };
        }
        if (operation === 'terminal show') {
          return {
            ok: true,
            result: {
              terminal: {
                handle: 'term-active',
                incarnationId: 'generation-active',
                worktreePath: '/tmp/worktree-active',
                title: 'active worker',
                status: 'running',
              },
            },
          };
        }
        return { ok: false, error: { code: 'unexpected_operation', message: operation } };
      });
      const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });

      expect(adapter.resolveAssignmentWorker({ provider: 'orca', bindingKey: 'dispatch-active' })).toEqual({
        status: 'ok',
        value: {
          kind: 'resolved',
          worker: {
            identity: { runtime: 'orca', id: 'term-active', generation: 'generation-active' },
            workspacePath: '/tmp/worktree-active',
            title: 'active worker',
            provenance: 'internal',
          },
        },
      });
      expect(runJson.mock.calls.map((call) => call[0]?.slice(0, 2))).toEqual([
        ['orchestration', 'worker-show'],
        ['terminal', 'show'],
      ]);
    },
  );

  it.each([
    ['stale', currentOrcaHeartbeat(10 * 60 * 1_000 + 5_000)],
    ['malformed', 'not-an-orca-timestamp'],
  ] as const)('rejects %s heartbeat as activity authority', (_label, heartbeat) => {
    const runJson = vi.fn((): OrcaJsonResponse => ({
      ok: true,
      result: {
        ...producerBackedActiveWorkerShow(),
        dispatch: { status: 'dispatched', last_heartbeat_at: heartbeat },
      },
    }));
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });

    expect(adapter.resolveAssignmentWorker({ provider: 'orca', bindingKey: 'dispatch-heartbeat-invalid' })).toEqual({
      status: 'failed',
      operation: 'resolve_assignment_worker',
      reason: 'assignment_target_unresolved',
    });
    expect(runJson).toHaveBeenCalledTimes(1);
  });

  it.each([
    { label: 'parked with stale heartbeat', heartbeat: currentOrcaHeartbeat(11 * 60_000), screen: 'PARKED on architect measurement', expected: true },
    { label: 'idle with stale heartbeat', heartbeat: currentOrcaHeartbeat(11 * 60_000), screen: 'step complete', expected: true },
    { label: 'explicit park without heartbeat', heartbeat: null, screen: 'PARKED on architect measurement', expected: false },
    { label: 'never started', heartbeat: null, screen: 'prompt only', expected: false },
  ])('observes $label without granting action admission (#2936)', ({ heartbeat, screen, expected }) => {
    const terminal = {
      handle: 'term-active', incarnationId: 'generation-active',
      worktreePath: '/tmp/worktree-active', title: 'synthetic worker', status: 'running',
    };
    const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse => {
      const operation = args.slice(0, 2).join(' ');
      if (operation === 'orchestration worker-show') return { ok: true, result: {
        ...producerBackedActiveWorkerShow(),
        dispatch: { status: 'dispatched', last_heartbeat_at: heartbeat },
        terminal: { handle: terminal.handle, incarnationId: terminal.incarnationId },
      } };
      if (operation === 'terminal show') return { ok: true, result: { terminal } };
      if (operation === 'terminal list') return { ok: true, result: { terminals: [terminal] } };
      if (operation === 'terminal read') return { ok: true, result: {
        terminal: { handle: terminal.handle, status: 'running', source: 'screen',
          tail: [screen], nextCursor: '1' },
      } };
      return { ok: false, error: { code: 'unexpected_operation', message: operation } };
    });
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });
    const input = { provider: 'orca', bindingKey: 'dispatch-active' };
    expect(adapter.observeAssignmentLifecycle(input)).toEqual(expected
      ? { status: 'ok', value: { kind: 'live_unready',
        identity: { runtime: 'orca', id: terminal.handle, generation: terminal.incarnationId } } }
      : { status: 'failed', operation: 'resolve_assignment_worker', reason: 'assignment_target_unresolved' });
    expect(adapter.resolveAssignmentWorker(input)).toEqual({
      status: 'failed', operation: 'resolve_assignment_worker', reason: 'assignment_target_unresolved',
    });
    expect(runJson.mock.calls.every(([args]) => ['orchestration worker-show', 'terminal show',
      'terminal list', 'terminal read'].includes(args.slice(0, 2).join(' ')))).toBe(true);
  });

  it.each(['missing', 'exited', 'foreign-handle', 'foreign-incarnation', 'missing-generation'] as const)(
    'retains unresolved for a stale-heartbeat terminal that is %s (#2936)', (mode) => {
      const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse => {
        if (args.slice(0, 2).join(' ') === 'orchestration worker-show') return { ok: true, result: {
          ...producerBackedActiveWorkerShow(),
          dispatch: { status: 'dispatched', last_heartbeat_at: currentOrcaHeartbeat(11 * 60_000) },
          terminal: { handle: 'term-active', incarnationId: 'generation-active' },
        } };
        if (args.slice(0, 2).join(' ') === 'terminal show' && mode !== 'missing') return {
          ok: true, result: { terminal: {
            handle: mode === 'foreign-handle' ? 'term-other' : 'term-active',
            incarnationId: mode === 'foreign-incarnation' ? 'generation-other'
              : mode === 'missing-generation' ? undefined : 'generation-active',
            worktreePath: '/tmp/worktree-active', status: mode === 'exited' ? 'exited' : 'running',
          } },
        };
        return { ok: false, error: { code: 'terminal_not_found', message: 'synthetic missing terminal' } };
      });
      const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });
      expect(adapter.observeAssignmentLifecycle({ provider: 'orca', bindingKey: 'dispatch-active' })).toEqual({
        status: 'failed', operation: 'resolve_assignment_worker', reason: 'assignment_target_unresolved',
      });
    },
  );

  it('rejects ready + input_accepted with no heartbeat because prompt acceptance is not activity proof', () => {
    const runJson = vi.fn((): OrcaJsonResponse => ({
      ok: true,
      result: {
        dispatch: { status: 'dispatched', last_heartbeat_at: null },
        worker: {
          agent_terminal_handle: 'term-never-started',
          state: 'ready',
          stage: 'input_accepted',
        },
        terminal: { handle: 'term-never-started' },
        observation: { exactWorker: true, status: 'live' },
      },
    }));
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });

    expect(adapter.resolveAssignmentWorker({ provider: 'orca', bindingKey: 'dispatch-never-started' })).toEqual({
      status: 'failed',
      operation: 'resolve_assignment_worker',
      reason: 'assignment_target_unresolved',
    });
    expect(runJson).toHaveBeenCalledTimes(1);
  });

  it('freezes the captured running + succeeded + settled lifecycle as inactive, never gone', () => {
    const runJson = vi.fn((): OrcaJsonResponse => ({
      ok: true,
      result: {
        worker: {
          agent_terminal_handle: 'term-settled',
          worktree_id: 'repo::settled',
          state: 'succeeded',
          stage: 'settled',
        },
        terminal: { handle: 'term-settled' },
        observation: { exactWorker: true, status: 'running' },
      },
    }));
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });

    expect(adapter.resolveAssignmentWorker({ provider: 'orca', bindingKey: 'dispatch-settled' })).toEqual({
      status: 'failed',
      operation: 'resolve_assignment_worker',
      reason: 'assignment_target_inactive',
    });
    expect(runJson).toHaveBeenCalledTimes(1);
  });

  it('rejects invented gone plus dispatched heartbeat instead of treating it as producer absence', () => {
    const runJson = vi.fn((): OrcaJsonResponse => ({
      ok: true,
      result: {
        dispatch: { status: 'dispatched', last_heartbeat_at: currentOrcaHeartbeat() },
        worker: {
          agent_terminal_handle: 'term-contradictory',
          state: 'succeeded',
          stage: 'settled',
        },
        observation: { exactWorker: true, status: 'gone' },
      },
    }));
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });

    expect(adapter.resolveAssignmentWorker({ provider: 'orca', bindingKey: 'dispatch-contradictory' })).toEqual({
      status: 'failed',
      operation: 'resolve_assignment_worker',
      reason: 'assignment_target_unresolved',
    });
  });

  it('fails closed on malformed lifecycle fields instead of granting absence', () => {
    const runJson = vi.fn((): OrcaJsonResponse => ({
      ok: true,
      result: {
        worker: { agent_terminal_handle: 'term-malformed', state: 7 },
        observation: { exactWorker: true, status: 'gone' },
      },
    } as unknown as OrcaJsonResponse));
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });

    expect(adapter.resolveAssignmentWorker({ provider: 'orca', bindingKey: 'dispatch-malformed' })).toEqual({
      status: 'failed',
      operation: 'resolve_assignment_worker',
      reason: 'assignment_target_unresolved',
    });
  });

  it('maps only the pinned local dispatch_not_found producer envelope to logical gone', () => {
    const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse => {
      expect(args).toEqual(['orchestration', 'worker-show', '--dispatch', 'dispatch-1']);
      return {
        ok: false,
        outcomeCategory: 'supported_operation_failure',
        error: {
          code: 'dispatch_not_found',
          message: 'Worker Dispatch dispatch-1 was not found.',
        },
      };
    });
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });
    expect(adapter.resolveAssignmentWorker({ provider: 'orca', bindingKey: 'dispatch-1' })).toEqual({
      status: 'ok',
      value: { kind: 'gone' },
    });
  });

  it('does not grant absence for federated no-worker-record dispatch_not_found', () => {
    const runJson = vi.fn((): OrcaJsonResponse => ({
      ok: false,
      outcomeCategory: 'supported_operation_failure',
      error: {
        code: 'dispatch_not_found',
        message: 'Federated Worker Dispatch dispatch-1 has no worker record.',
      },
    }));
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });
    expect(adapter.resolveAssignmentWorker({ provider: 'orca', bindingKey: 'dispatch-1' })).toEqual({
      status: 'failed',
      operation: 'resolve_assignment_worker',
      reason: 'runtime_operation_failed',
    });
  });

  it('keeps an exact exited orphaned external not_requested terminal inactive, not gone (#2982)', () => {
    const shown = {
      dispatch: { status: 'failed' },
      worker: { agent_terminal_handle: 'term-old', worktree_id: 'repo::tree', startOptions: { terminal: 'term-old', agent: null } },
      terminal: { handle: 'term-old', orphaned: true, connected: false, writable: false },
      terminalResource: { terminalHandle: 'term-old', worktreeId: 'repo::tree',
        originDispatchId: 'dispatch-1', ownerDispatchId: 'dispatch-1', ownershipState: 'external',
        retainedReason: 'external_terminal', releaseState: 'not_requested' },
      observation: { exactWorker: true, status: 'exited' },
    };
    const runJson = vi.fn((): OrcaJsonResponse => ({ ok: true, result: shown }));
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });
    const input = { provider: 'orca', bindingKey: 'dispatch-1' };
    expect(adapter.resolveAssignmentWorker(input)).toEqual({
      status: 'failed', operation: 'resolve_assignment_worker', reason: 'assignment_target_inactive',
    });
    expect(adapter.observeAssignmentLifecycle(input)).toEqual({
      status: 'ok', value: { kind: 'terminal', released: false },
    });
    expect(runJson.mock.calls).toHaveLength(2);
  });

  it('classifies an exact exited target as gone after its terminal is released', () => {
    const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse => {
      if (args[0] === 'terminal' && args[1] === 'show') {
        return {
          ok: true,
          result: {
            terminal: {
              handle: 'term-owned',
              incarnationId: 'generation-1',
              worktreePath: '/tmp/worktree',
            },
          },
        };
      }
      expect(args).toEqual(['orchestration', 'worker-show', '--dispatch', 'dispatch-1']);
      return {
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
      };
    });
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });
    expect(adapter.resolveAssignmentWorker({ provider: 'orca', bindingKey: 'dispatch-1' })).toEqual({
      status: 'ok',
      value: { kind: 'gone', workerId: 'term-owned' },
    });
    expect(adapter.observeAssignmentLifecycle({ provider: 'orca', bindingKey: 'dispatch-1' })).toEqual({
      status: 'ok', value: { kind: 'terminal', released: true, workerId: 'term-owned' },
    });
  });

  it.each(['retained', 'unknown'] as const)(
    'admits logical replacement for an exact exited worker when releaseState is %s without treating it as released',
    (releaseState) => {
      const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse => {
        expect(args).toEqual(['orchestration', 'worker-show', '--dispatch', 'dispatch-1']);
        return {
          ok: true,
          result: {
            worker: { agent_terminal_handle: 'term-owned' },
            terminal: { handle: 'term-owned' },
            observation: { exactWorker: true, status: 'exited' },
            terminalResource: {
              terminalHandle: 'term-owned',
              worktreeId: 'repo::worktree',
              originDispatchId: 'dispatch-1',
              ownerDispatchId: 'dispatch-1',
              releaseState,
            },
          },
        };
      });
      const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });
      expect(adapter.resolveAssignmentWorker({ provider: 'orca', bindingKey: 'dispatch-1' })).toEqual({
        status: 'ok',
        value: { kind: 'gone', reuseBlockedTerminalId: 'term-owned' },
      });
      expect(adapter.observeAssignmentLifecycle({ provider: 'orca', bindingKey: 'dispatch-1' })).toEqual({
        status: 'ok',
        value: { kind: 'terminal', released: false },
      });
      expect(runJson.mock.calls.some((call) => {
        const operation = `${call[0]?.[0] ?? ''} ${call[0]?.[1] ?? ''}`;
        return operation === 'terminal close' || operation === 'terminal release';
      })).toBe(false);
    },
  );

  it('classifies an exact exited target as inactive while its terminal remains owned', () => {
    const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse => {
      if (args[0] === 'terminal' && args[1] === 'show') {
        return {
          ok: true,
          result: {
            terminal: {
              handle: 'term-owned',
              incarnationId: 'generation-1',
              worktreePath: '/tmp/worktree',
            },
          },
        };
      }
      expect(args).toEqual(['orchestration', 'worker-show', '--dispatch', 'dispatch-1']);
      return {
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
            releaseState: ' RELEASED ',
          },
        },
      };
    });
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });
    expect(adapter.resolveAssignmentWorker({ provider: 'orca', bindingKey: 'dispatch-1' })).toEqual({
      status: 'failed',
      operation: 'resolve_assignment_worker',
      reason: 'assignment_target_inactive',
    });
  });

  it('does not reinterpret invented gone when exactWorker is not true', () => {
    const runJson = vi.fn((): OrcaJsonResponse => ({
      ok: true,
      result: {
        worker: { agent_terminal_handle: 'term-owned' },
        observation: { exactWorker: false, status: 'gone' },
      },
    }));
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });
    expect(adapter.resolveAssignmentWorker({ provider: 'orca', bindingKey: 'dispatch-1' })).toEqual({
      status: 'failed',
      operation: 'resolve_assignment_worker',
      reason: 'assignment_target_unresolved',
    });
  });

  it.each([undefined, '', 'unknown', 'unverifiable', 'ambiguous'])(
    'fails closed on missing/ambiguous exact observation status %s',
    (status) => {
      const runJson = vi.fn((): OrcaJsonResponse => ({
        ok: true,
        result: {
          worker: { agent_terminal_handle: 'term-owned' },
          terminal: { handle: 'term-owned' },
          observation: { exactWorker: true, ...(status === undefined ? {} : { status }) },
        },
      }));
      const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });
      expect(adapter.resolveAssignmentWorker({ provider: 'orca', bindingKey: 'dispatch-1' })).toEqual({
        status: 'failed',
        operation: 'resolve_assignment_worker',
        reason: 'assignment_target_unresolved',
      });
    },
  );

  it('requires a terminal handle on an exact active observation', () => {
    const runJson = vi.fn((): OrcaJsonResponse => ({
      ok: true,
      result: {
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
      },
    }));
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });
    expect(adapter.resolveAssignmentWorker({ provider: 'orca', bindingKey: 'dispatch-1' })).toEqual({
      status: 'failed',
      operation: 'resolve_assignment_worker',
      reason: 'assignment_target_unresolved',
    });
  });

  it('preserves worker-show transport/runtime failure as unresolved failure, never gone', () => {
    const runJson = vi.fn((): OrcaJsonResponse => ({
      ok: false,
      outcomeCategory: 'empty_stdout',
      error: { code: 'empty_stdout', message: 'no receipt' },
    }));
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });
    expect(adapter.resolveAssignmentWorker({ provider: 'orca', bindingKey: 'dispatch-1' })).toMatchObject({
      status: 'failed',
      operation: 'resolve_assignment_worker',
    });
    expect(adapter.observeAssignmentLifecycle({ provider: 'orca', bindingKey: 'dispatch-1' })).toMatchObject({
      status: 'failed',
      operation: 'resolve_assignment_worker',
    });
  });

  it('classifies a terminally failed missing retained worker-show as gone', () => {
    const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse => {
      expect(args).toEqual(['orchestration', 'worker-show', '--dispatch', 'dispatch-1']);
      return { ok: true, result: terminallyFailedMissingRetainedWorkerShow() };
    });
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });
    expect(adapter.resolveAssignmentWorker({ provider: 'orca', bindingKey: 'dispatch-1' })).toEqual({
      status: 'ok',
      value: { kind: 'gone', reuseBlockedTerminalId: 'term-missing' },
    });
    expect(adapter.observeAssignmentLifecycle({ provider: 'orca', bindingKey: 'dispatch-1' })).toEqual({
      status: 'ok',
      value: { kind: 'gone', evidence: 'producer_exact_absence' },
    });
    expect(runJson.mock.calls.map((call) => call[0])).toEqual([
      ['orchestration', 'worker-show', '--dispatch', 'dispatch-1'],
      ['orchestration', 'worker-show', '--dispatch', 'dispatch-1'],
    ]);
  });

  it.each(['ownerDispatchId', 'originDispatchId', 'terminalHandle'] as const)(
    'refuses missing/failed/retained when the old %s is contradictory',
    (field) => {
      const shown = terminallyFailedMissingRetainedWorkerShow();
      const runJson = vi.fn((): OrcaJsonResponse => ({
        ok: true,
        result: {
          ...shown,
          terminalResource: {
            ...shown.terminalResource,
            [field]: field === 'terminalHandle' ? 'term-foreign' : 'dispatch-foreign',
          },
        },
      }));
      const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });
      expect(adapter.resolveAssignmentWorker({ provider: 'orca', bindingKey: 'dispatch-1' })).toMatchObject({
        status: 'failed', reason: 'assignment_target_unresolved',
      });
      expect(adapter.observeAssignmentLifecycle({ provider: 'orca', bindingKey: 'dispatch-1' })).toMatchObject({
        status: 'failed', reason: 'assignment_target_unresolved',
      });
      expect(runJson.mock.calls.every((call) => call[0]?.[0] === 'orchestration')).toBe(true);
    },
  );

  it('refuses missing/failed/retained when corroborating worker/terminal identity is absent', () => {
    const shown = terminallyFailedMissingRetainedWorkerShow();
    const runJson = vi.fn((): OrcaJsonResponse => ({
      ok: true, result: { ...shown, worker: { agent_terminal_handle: null } },
    }));
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });
    expect(adapter.resolveAssignmentWorker({ provider: 'orca', bindingKey: 'dispatch-1' })).toMatchObject({
      status: 'failed', reason: 'assignment_target_unresolved',
    });
    expect(adapter.observeAssignmentLifecycle({ provider: 'orca', bindingKey: 'dispatch-1' })).toMatchObject({
      status: 'ok', value: { kind: 'gone', evidence: 'producer_exact_absence' },
    });
  });

  it('refuses an external terminal with no correlated native old-dispatch gone witness', () => {
    const shown = terminallyFailedMissingRetainedWorkerShow();
    const runJson = vi.fn((): OrcaJsonResponse => ({
      ok: true, result: { ...shown, terminalResource: undefined, worker: { agent_terminal_handle: 'external-terminal' } },
    }));
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });
    expect(adapter.resolveAssignmentWorker({ provider: 'orca', bindingKey: 'dispatch-1' })).toMatchObject({
      status: 'failed', reason: 'assignment_target_unresolved',
    });
  });

  it('refuses exited retained/unknown when the old resource owner disagrees', () => {
    for (const releaseState of ['retained', 'unknown'] as const) {
      const runJson = vi.fn((): OrcaJsonResponse => ({
        ok: true,
        result: {
          worker: { agent_terminal_handle: 'term-owned' },
          observation: { exactWorker: true, status: 'exited' },
          terminalResource: {
            terminalHandle: 'term-owned', originDispatchId: 'dispatch-1',
            ownerDispatchId: 'dispatch-other', releaseState,
          },
        },
      }));
      const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });
      expect(adapter.resolveAssignmentWorker({ provider: 'orca', bindingKey: 'dispatch-1' })).toMatchObject({
        status: 'failed', reason: 'assignment_target_unresolved',
      });
    }
  });

  it('does not classify a terminally failed exact live retained worker-show as gone', () => {
    const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse => {
      expect(args).toEqual(['orchestration', 'worker-show', '--dispatch', 'dispatch-1']);
      return { ok: true, result: terminallyFailedExactLiveRetainedWorkerShow() };
    });
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });
    expect(adapter.resolveAssignmentWorker({ provider: 'orca', bindingKey: 'dispatch-1' })).toEqual({
      status: 'failed',
      operation: 'resolve_assignment_worker',
      reason: 'assignment_target_inactive',
    });
    expect(adapter.observeAssignmentLifecycle({ provider: 'orca', bindingKey: 'dispatch-1' })).toEqual({
      status: 'ok',
      value: {
        kind: 'terminal',
        released: false,
        workerId: 'term-retained',
      },
    });
    expect(runJson.mock.calls.map((call) => call[0])).toEqual([
      ['orchestration', 'worker-show', '--dispatch', 'dispatch-1'],
      ['orchestration', 'worker-show', '--dispatch', 'dispatch-1'],
    ]);
    expect(runJson.mock.calls.some((call) => `${call[0]?.[0] ?? ''} ${call[0]?.[1] ?? ''}` === 'terminal close')).toBe(false);
  });

  it('notifies terminal mail for a failed exact live retained dispatch before reporting inactive', () => {
    const ledgerDirectory = mkdtempSync(join(process.cwd(), '.tmp-terminal-mail-'));
    const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse => {
      const operation = `${args[0] ?? ''} ${args[1] ?? ''}`;
      if (operation === 'orchestration worker-show') {
        return {
          ok: true,
          result: {
            ...terminallyFailedExactLiveRetainedWorkerShow(),
            dispatch: {
              id: 'dispatch-1',
              status: 'failed',
              last_heartbeat_at: null,
              run_id: 'run-retained',
            },
          },
        };
      }
      if (operation === 'orchestration send') {
        expect(args).toContain('--run');
        expect(args).toContain('run-retained');
        expect(args).toContain('--dispatch-id');
        expect(args).toContain('dispatch-1');
        return { ok: true, result: { message_id: 'msg-terminal' } };
      }
      return { ok: false, error: { code: 'unexpected_operation', message: operation } };
    });
    const adapter = new OrcaTaskRuntimeAdapter({
      runJson: runJson as never,
      env: {
        ...process.env,
        OPK_DISPATCH_TERMINAL_MAIL_LEDGER: join(ledgerDirectory, 'ledger.json'),
      },
    });
    try {
      expect(adapter.resolveAssignmentWorker({ provider: 'orca', bindingKey: 'dispatch-1' })).toEqual({
        status: 'failed',
        operation: 'resolve_assignment_worker',
        reason: 'assignment_target_inactive',
      });
      expect(runJson.mock.calls.map((call) => `${call[0]?.[0] ?? ''} ${call[0]?.[1] ?? ''}`)).toEqual([
        'orchestration worker-show',
        'orchestration send',
      ]);
    } finally {
      rmSync(ledgerDirectory, { recursive: true, force: true });
    }
  });

  it('keeps exactWorker false unresolved while the dispatch is still dispatched', () => {
    const runJson = vi.fn((): OrcaJsonResponse => ({
      ok: true,
      result: {
        ...terminallyFailedMissingRetainedWorkerShow(),
        dispatch: { status: 'dispatched', last_heartbeat_at: currentOrcaHeartbeat() },
      },
    }));
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });
    expect(adapter.resolveAssignmentWorker({ provider: 'orca', bindingKey: 'dispatch-1' })).toEqual({
      status: 'failed',
      operation: 'resolve_assignment_worker',
      reason: 'assignment_target_unresolved',
    });
    expect(adapter.observeAssignmentLifecycle({ provider: 'orca', bindingKey: 'dispatch-1' })).toEqual({
      status: 'failed',
      operation: 'resolve_assignment_worker',
      reason: 'assignment_target_unresolved',
    });
  });

  it('does not classify an exact live idle worker as gone', () => {
    const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse => {
      const operation = `${args[0] ?? ''} ${args[1] ?? ''}`;
      if (operation === 'orchestration worker-show') {
        return { ok: true, result: producerBackedActiveWorkerShow('live') };
      }
      if (operation === 'terminal show') {
        return {
          ok: true,
          result: {
            terminal: {
              handle: 'term-active',
              incarnationId: 'generation-active',
              worktreePath: '/tmp/worktree-active',
              title: 'active worker',
              status: 'running',
            },
          },
        };
      }
      return { ok: false, error: { code: 'unexpected_operation', message: operation } };
    });
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });
    expect(adapter.resolveAssignmentWorker({ provider: 'orca', bindingKey: 'dispatch-active' })).toEqual({
      status: 'ok',
      value: {
        kind: 'resolved',
        worker: {
          identity: { runtime: 'orca', id: 'term-active', generation: 'generation-active' },
          workspacePath: '/tmp/worktree-active',
          title: 'active worker',
          provenance: 'internal',
        },
      },
    });
    expect(adapter.observeAssignmentLifecycle({ provider: 'orca', bindingKey: 'dispatch-active' })).toEqual({
      status: 'ok',
      value: {
        kind: 'active',
        worker: {
          identity: { runtime: 'orca', id: 'term-active', generation: 'generation-active' },
          workspacePath: '/tmp/worktree-active',
          title: 'active worker',
          provenance: 'internal',
        },
      },
    });
  });

  it('fences a remapped Dispatch when Orca cannot prove the exact current target', () => {
    const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse => {
      const operation = `${args[0] ?? ''} ${args[1] ?? ''}`;
      if (operation === 'orchestration worker-show') {
        return {
          ok: true,
          result: {
            worker: { agent_terminal_handle: 'handle-B' },
            terminal: { handle: 'handle-B' },
            observation: { exactWorker: false, status: 'live' },
          },
        };
      }
      return { ok: false, error: { code: 'unexpected_effect', message: operation } };
    });
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });
    expect(adapter.resolveAssignmentWorker({ provider: 'orca', bindingKey: 'dispatch-1441' })).toEqual({
      status: 'failed',
      operation: 'resolve_assignment_worker',
      reason: 'assignment_target_unresolved',
    });
    expect(runJson).toHaveBeenCalledTimes(1);
    expect(runJson.mock.calls[0]?.[0]).toEqual(['orchestration','worker-show','--dispatch','dispatch-1441']);
  });
});

describe('Issue #1489 rendered screen observation', () => {
  it('accepts cursorless sync screen replay without issuing --cursor', () => {
    let readCount = 0;
    const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse => {
      if (args[0] === 'terminal' && args[1] === 'show') return {
        ok: true,
        result: { terminal: { handle: 'screen-terminal', incarnationId: 'screen-generation', worktreePath: '/tmp/screen', status: 'running' } },
      };
      if (args[0] === 'terminal' && args[1] === 'list') return {
        ok: true,
        result: { terminals: [{ handle: 'screen-terminal', incarnationId: 'screen-generation', worktreePath: '/tmp/screen', title: 'screen' }], totalCount: 1, truncated: false },
      };
      readCount += 1;
      expect(args).not.toContain('--cursor');
      return {
        ok: true,
        result: { terminal: { handle: 'screen-terminal', status: 'running', tail: [`visible-${readCount}`], nextCursor: null, source: 'screen' } },
      };
    });
    const adapter = new OrcaRuntimeAdapter({ runJson: runJson as never });
    const worker = { runtime: 'orca' as const, id: 'screen-terminal', generation: 'screen-generation' };
    const first = adapter.readBoundedOutput({ worker, screen: true });
    expect(first.status).toBe('ok');
    if (first.status !== 'ok') return;
    expect(first.value.source).toBe('screen');
    expect(first.value.lines).toEqual(['visible-1']);
    const second = adapter.readBoundedOutput({
      worker,
      previousToken: first.value.observationToken,
      screen: true,
    });
    expect(second.status).toBe('ok');
    expect(readCount).toBe(2);
  });

  it('uses the async all-workspace census and cursorless screen replay', async () => {
    let readCount = 0;
    const runJsonAsync = vi.fn(async (args: readonly string[]): Promise<OrcaJsonResponse> => {
      if (args[0] === 'terminal' && args[1] === 'list') return {
        ok: true,
        result: {
          terminals: [
            { handle: 'async-a', incarnationId: 'generation-a', worktreePath: '/tmp/a', title: 'a' },
            { handle: 'async-b', incarnationId: 'generation-b', worktreePath: '/tmp/b', title: 'b' },
          ],
        },
      };
      if (args[0] === 'terminal' && args[1] === 'show') return {
        ok: true,
        result: { terminal: { handle: args[3], incarnationId: args[3] === 'async-a' ? 'generation-a' : 'generation-b', worktreePath: args[3] === 'async-a' ? '/tmp/a' : '/tmp/b' } },
      };
      readCount += 1;
      expect(args).not.toContain('--cursor');
      return {
        ok: true,
        result: { terminal: { handle: args[3], status: 'running', tail: [`visible-${readCount}`], nextCursor: null, source: 'screen' } },
      };
    });
    const adapter = new OrcaRuntimeAdapter({ runJsonAsync: runJsonAsync as never });
    const listed = await adapter.listWorkersAsync?.();
    expect(listed?.status).toBe('ok');
    expect(runJsonAsync.mock.calls[0]?.[0]).toEqual(['terminal', 'list']);
    const worker = { runtime: 'orca' as const, id: 'async-a', generation: 'generation-a' };
    const first = await adapter.readBoundedOutputAsync?.({ worker, screen: true });
    expect(first?.status).toBe('ok');
    if (first?.status !== 'ok') return;
    const second = await adapter.readBoundedOutputAsync?.({
      worker,
      previousToken: first.value.observationToken,
      screen: true,
    });
    expect(second?.status).toBe('ok');
    expect(readCount).toBe(2);
    expect(runJsonAsync.mock.calls.map(([args]) => args)).toEqual([
      ['terminal', 'list'],
      ['terminal', 'show', '--terminal', 'async-a'],
      ['terminal', 'read', '--terminal', 'async-a', '--screen'],
      ['terminal', 'show', '--terminal', 'async-a'],
      ['terminal', 'read', '--terminal', 'async-a', '--screen'],
    ]);
  });

  it('requests --screen and rejects a stream fallback', () => {
    const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse => {
      if (args[0] === 'terminal' && args[1] === 'show') return {
        ok: true,
        result: { terminal: { handle: 'screen-terminal', incarnationId: 'screen-generation', worktreePath: '/tmp/screen', status: 'running' } },
      };
      if (args[0] === 'terminal' && args[1] === 'read') return {
        ok: true,
        result: { terminal: { handle: 'screen-terminal', status: 'running', tail: ['visible'], nextCursor: 'cursor-1', source: 'stream' } },
      };
      return { ok: false, error: { code: 'unexpected_effect', message: args.join(' ') } };
    });
    const adapter = new OrcaRuntimeAdapter({ runJson: runJson as never });
    const result = adapter.readBoundedOutput({
      worker: { runtime: 'orca', id: 'screen-terminal', generation: 'screen-generation' },
      screen: true,
    });
    expect(result).toEqual({ status: 'unsupported', operation: 'read_bounded_output', reason: 'runtime_output_source_unobservable' });
    expect(runJson.mock.calls.find((call) => call[0]?.[1] === 'read')?.[0]).toEqual([
      'terminal', 'read', '--terminal', 'screen-terminal', '--screen',
    ]);
  });
});

describe('Issue #1835 executor-aware worker-smoke observation', () => {
  it('does not infer OpenCode startup from screen chrome because readiness is HTTP-backed', () => {
    const openCodeLines = ['OpenCode 1.18.25', 'OpenCode Zen · high'];
    expect(hasExecutorStartupBanner('opencode --hostname 127.0.0.1 --port 18891 --agent pack-opk-fixture', openCodeLines)).toBe(false);
    expect(hasExecutorStartupBanner('cursor-agent', openCodeLines)).toBe(false);
  });

  it('keeps Cursor startup and ambiguity fail-closed', () => {
    expect(hasExecutorStartupBanner('cursor-agent', ['Cursor Agent', 'v1.2.3'])).toBe(true);
    expect(hasExecutorStartupBanner('opencode --hostname 127.0.0.1 --port 18891 --agent pack-opk-fixture', ['OpenCode'])).toBe(false);
    expect(hasExecutorStartupBanner('other-agent', ['OpenCode 1.18.25'])).toBe(false);
  });

  it('does not expose or replay a synthetic screen cursor through the compatibility facade', () => {
    const runner = vi.fn((_command: string, args: readonly string[]) => ({
      ok: true,
      stdout: JSON.stringify({
        ok: true,
        result: {
          terminal: {
            handle: args[args.indexOf('--terminal') + 1],
            status: 'running',
            tail: ['visible'],
            nextCursor: 'screen-frame',
            source: 'screen',
          },
        },
      }),
      stderr: '',
      status: 0,
      signal: null,
      error: undefined,
    })) as unknown as NonNullable<Parameters<typeof readOrcaTerminal>[1]>['runner'];

    const first = readOrcaTerminal('screen-terminal', { runner });
    expect(first.ok).toBe(true);
    expect(first.result?.source).toBe('screen');
    expect(first.result?.nextCursor).toBeUndefined();
    readOrcaTerminal('screen-terminal', { runner, cursor: first.result?.nextCursor });
    expect((runner as unknown as { mock: { calls: readonly [string, readonly string[]][] } }).mock.calls[1]?.[1]).not.toContain('--cursor');
  });
});

describe('Issue #1441 stale/reused runtime identity', () => {
  it('performs zero send/read effects when a handle is reused by a new incarnation', () => {
    const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse => {
      const operation = `${args[0] ?? ''} ${args[1] ?? ''}`;
      if (operation === 'terminal show') {
        return {
          ok: true,
          result: {
            terminal: {
              handle: 'pane-handle',
              incarnationId: 'incarnation-B',
              worktreePath: '/tmp/worktree-1441',
              title: 'current worker',
              status: 'running',
            },
          },
        };
      }
      return { ok: false, error: { code: 'unexpected_effect', message: operation } };
    });
    const adapter = new OrcaRuntimeAdapter({ runJson: runJson as never });
    const stale = { runtime: 'orca', id: 'pane-handle', generation: 'incarnation-A' } as const;
    expect(adapter.dispatchInput({ worker: stale, text: 'must not send' })).toEqual({
      status: 'send_failed',
      reason: 'worker_generation_not_found',
    });
    expect(adapter.readBoundedOutput({ worker: stale })).toEqual({
      status: 'failed',
      operation: 'read_bounded_output',
      reason: 'worker_generation_not_found',
    });
    expect(runJson.mock.calls.filter((call) => call[0]?.[1] === 'send')).toHaveLength(0);
    expect(runJson.mock.calls.filter((call) => call[0]?.[1] === 'read')).toHaveLength(0);
  });
});

describe('Issue #1884 pane-key visual layout traversal', () => {
  it('resolves a pane inside a group tab pane tree and preserves its stable key', () => {
    const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse => {
      const operation = `${args[0] ?? ''} ${args[1] ?? ''}`;
      if (operation === 'terminal list') {
        return {
          ok: true,
          result: {
            visualLayouts: [{
              root: {
                type: 'split',
                first: {
                  type: 'group',
                  tabs: [{
                    type: 'tab',
                    panes: [{ handle: 'term-1884-current', tabId: 'tab-1884', leafId: 'leaf-1' }],
                  }],
                },
              },
            }],
            terminals: [],
            totalCount: 1,
            truncated: false,
          },
        };
      }
      if (operation === 'terminal show') {
        return {
          ok: true,
          result: {
            terminal: {
              handle: 'term-1884-current',
              incarnationId: 'generation-1884-current',
              worktreePath: '/tmp/worktree-1884',
              title: 'current worker',
              status: 'running',
            },
          },
        };
      }
      return { ok: false, error: { code: 'unexpected_operation', message: operation } };
    });
    const adapter = new OrcaRuntimeAdapter({ runJson: runJson as never });
    const resolved = adapter.findWorkerByPaneKey('tab-1884:leaf-1');
    expect(resolved).toMatchObject({
      status: 'ok',
      value: {
        identity: { id: 'term-1884-current', generation: 'generation-1884-current' },
        stableKey: 'tab-1884:leaf-1',
      },
    });
  });
});

describe('Issue #1587 accepted terminal-send evidence', () => {
  it('separates accepted write-only and submit-only witnesses from delivery success', () => {
    const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse => {
      const operation = `${args[0] ?? ''} ${args[1] ?? ''}`;
      if (operation === 'terminal show') {
        return {
          ok: true,
          result: {
            terminal: {
              handle: 'busy-agent',
              incarnationId: 'generation-1587',
              worktreePath: '/tmp/worktree-1587',
              title: 'busy-agent',
              status: 'running',
              command: 'cursor-agent --resume fixture',
            },
          },
        };
      }
      if (operation === 'terminal list') {
        return {
          ok: true,
          result: {
            terminals: [{
              handle: 'busy-agent',
              incarnationId: 'generation-1587',
              worktreePath: '/tmp/worktree-1587',
              title: 'busy-agent',
              status: 'running',
            }],
            totalCount: 1,
            truncated: false,
          },
        };
      }
      if (operation === 'terminal send') {
        return { ok: true, result: { send: { accepted: true } } };
      }
      return { ok: false, error: { code: 'unexpected_operation', message: operation } };
    });
    const adapter = new OrcaRuntimeAdapter({ runJson: runJson as never });
    const worker = { runtime: 'orca', id: 'busy-agent', generation: 'generation-1587' } as const;

    expect(adapter.dispatchInput({ worker, text: 'exact pointer', writeOnly: true })).toEqual({
      status: 'dispatch_unknown',
      reason: 'submit_witness_unavailable',
      witness: { operation: 'write', accepted: true, source: 'runtime-response' },
    });
    expect(adapter.dispatchInput({ worker, submitOnly: true })).toEqual({
      status: 'dispatched',
      witness: { operation: 'submit', accepted: true, source: 'runtime-response' },
    });
    expect(runJson.mock.calls.filter((call) => call[0]?.[1] === 'send').map((call) => call[0])).toEqual([
      ['terminal', 'send', '--terminal', 'busy-agent', '--text', 'exact pointer'],
      ['terminal', 'send', '--terminal', 'busy-agent', '--enter'],
    ]);
  });
});

type ClosePresence = 'present' | 'absent' | 'mismatch' | 'unavailable' | 'truncated' | 'duplicate';

function boundedCloseFixture(input: {
  readonly closeResponses: readonly OrcaJsonResponse[];
  readonly presence: readonly ClosePresence[];
}) {
  const handle = 'retry-terminal';
  const generation = 'retry-generation';
  let closeCount = 0;
  let presenceCount = 0;
  let lastPresence: ClosePresence = 'absent';
  const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse => {
    const operation = `${args[0] ?? ''} ${args[1] ?? ''}`;
    if (operation === 'terminal create') {
      return {
        ok: true,
        result: { terminal: { handle, incarnationId: generation, title: 'owned' } },
      };
    }
    if (operation === 'worktree current') {
      return {
        ok: true,
        result: { worktree: { path: '/tmp/worktree-1248', head: 'a'.repeat(40) } },
      };
    }
    if (operation === 'terminal show') {
      if (lastPresence === 'mismatch') {
        return {
          ok: true,
          result: { terminal: { handle, incarnationId: 'other-generation', title: 'owned', worktreePath: '/tmp/worktree-1248' } },
        };
      }
      return { ok: false, error: { code: 'tab_not_found', message: 'tab_not_found' } };
    }
    if (operation === 'terminal list') {
      const state = input.presence[Math.min(presenceCount++, input.presence.length - 1)] ?? 'absent';
      lastPresence = state;
      if (state === 'unavailable') {
        return {
          ok: false,
          error: { code: 'inventory_unavailable', message: 'inventory unavailable' },
        };
      }
      if (state === 'absent') {
        return { ok: true, result: { terminals: [], totalCount: 0, truncated: false } };
      }
      if (state === 'truncated') {
        return { ok: true, result: { terminals: [], totalCount: 1, truncated: true } };
      }
      if (state === 'duplicate') {
        return {
          ok: true,
          result: {
            totalCount: 2,
            truncated: false,
            terminals: [
              { handle, incarnationId: generation, worktreeId: 'worktree-1248', worktreePath: '/tmp/worktree-1248', title: 'owned', status: 'running' },
              { handle, incarnationId: 'other-generation', worktreeId: 'worktree-1248', worktreePath: '/tmp/worktree-1248', title: 'replacement', status: 'running' },
            ],
          },
        };
      }
      return {
        ok: true,
        result: {
          totalCount: 1,
          truncated: false,
          terminals: [{
            handle,
            incarnationId: state === 'mismatch' ? 'other-generation' : generation,
            worktreeId: 'worktree-1248',
            worktreePath: '/tmp/worktree-1248',
            title: 'owned',
            status: 'running',
          }],
        },
      };
    }
    if (operation === 'terminal close') {
      return input.closeResponses[closeCount++]
        ?? { ok: false, error: { code: 'unexpected_close', message: 'unexpected close' } };
    }
    return { ok: false, error: { code: 'unexpected_operation', message: operation } };
  });
  const adapter = new OrcaTaskRuntimeAdapter({ runJson: runJson as never });
  const spawned = adapter.spawnWorker({ title: 'owned', command: 'cursor-agent' });
  if (spawned.status !== 'ok') throw new Error(`fixture spawn failed: ${spawned.reason}`);
  return {
    adapter,
    worker: spawned.value.identity,
    runJson,
    closeCalls: () => closeCount,
  };
}

describe('Orca task adapter bounded tab-not-found close retry', () => {
  const tabNotFound = (): OrcaJsonResponse => ({
    ok: false,
    error: { code: 'runtime_error', message: 'tab_not_found' },
  });

  it('retries once for an exact present identity and succeeds', () => {
    const fixture = boundedCloseFixture({
      closeResponses: [tabNotFound(), { ok: true, result: {} }],
      presence: ['present', 'present'],
    });

    expect(fixture.adapter.stopWorker(fixture.worker)).toEqual({
      status: 'ok',
      value: { stopped: true },
    });
    expect(fixture.closeCalls()).toBe(2);
    expect(fixture.runJson.mock.calls
      .filter((call) => call[0]?.[1] === 'close')
      .every((call) => call[0]?.at(-1) === fixture.worker.id)).toBe(true);
    expect(fixture.adapter.stopWorker(fixture.worker)).toEqual({
      status: 'failed',
      operation: 'stop_worker',
      reason: 'worker_not_owned_by_runtime_instance',
    });
  });

  it('accepts exact absence after the bounded retry fails', () => {
    const fixture = boundedCloseFixture({
      closeResponses: [tabNotFound(), {
        ok: false,
        error: { code: 'runtime_error', message: 'close_failed_again' },
      }],
      presence: ['present', 'present', 'present', 'absent'],
    });

    expect(fixture.adapter.stopWorker(fixture.worker)).toEqual({
      status: 'ok',
      value: { stopped: true },
    });
    expect(fixture.closeCalls()).toBe(2);
  });

  it('fails closed after the second close failure while the exact identity remains', () => {
    const fixture = boundedCloseFixture({
      closeResponses: [tabNotFound(), {
        ok: false,
        error: { code: 'runtime_error', message: 'close_failed_again' },
      }],
      presence: ['present', 'present', 'present'],
    });

    expect(fixture.adapter.stopWorker(fixture.worker)).toMatchObject({
      status: 'failed',
      operation: 'stop_worker',
      reason: 'runtime_operation_failed',
    });
    expect(fixture.closeCalls()).toBe(2);
    expect(fixture.adapter.stopWorker(fixture.worker)).toEqual({
      status: 'failed',
      operation: 'stop_worker',
      reason: 'worker_not_owned_by_runtime_instance',
    });
  });

  it('fails closed when post-error inventory is unavailable and does not retry', () => {
    const fixture = boundedCloseFixture({
      closeResponses: [tabNotFound()],
      presence: ['present', 'unavailable'],
    });

    expect(fixture.adapter.stopWorker(fixture.worker)).toMatchObject({
      status: 'failed',
      operation: 'stop_worker',
      reason: expect.stringContaining('unproven_already_absent;'),
    });
    expect(fixture.closeCalls()).toBe(1);
  });

  it('fails closed when post-error inventory contains duplicate handles', () => {
    const fixture = boundedCloseFixture({
      closeResponses: [tabNotFound()],
      presence: ['present', 'duplicate'],
    });

    expect(fixture.adapter.stopWorker(fixture.worker)).toMatchObject({
      status: 'failed',
      operation: 'stop_worker',
      reason: expect.stringContaining('worker_identity_ambiguous'),
    });
    expect(fixture.closeCalls()).toBe(1);
  });

  it('falls through to a complete absence census after the primary lookup is unavailable', () => {
    const fixture = boundedCloseFixture({
      closeResponses: [tabNotFound()],
      presence: ['present', 'unavailable', 'absent'],
    });

    expect(fixture.adapter.stopWorker(fixture.worker)).toEqual({
      status: 'ok',
      value: { stopped: true },
    });
    expect(fixture.closeCalls()).toBe(1);
  });

  it('fails closed when post-error inventory is truncated', () => {
    const fixture = boundedCloseFixture({
      closeResponses: [tabNotFound()],
      presence: ['present', 'truncated'],
    });

    expect(fixture.adapter.stopWorker(fixture.worker)).toMatchObject({
      status: 'failed',
      operation: 'stop_worker',
      reason: expect.stringContaining('runtime_worker_list_incomplete'),
    });
    expect(fixture.closeCalls()).toBe(1);
  });

  it('does not retry a different native error', () => {
    const fixture = boundedCloseFixture({
      closeResponses: [{
        ok: false,
        error: { code: 'runtime_error', message: 'permission_denied' },
      }],
      presence: ['present', 'present'],
    });

    expect(fixture.adapter.stopWorker(fixture.worker)).toMatchObject({
      status: 'failed',
      operation: 'stop_worker',
      reason: 'runtime_operation_failed',
    });
    expect(fixture.closeCalls()).toBe(1);
  });

  it('rejects a stale generation after the first close error without retrying', () => {
    const fixture = boundedCloseFixture({
      closeResponses: [tabNotFound()],
      presence: ['present', 'mismatch'],
    });

    expect(fixture.adapter.stopWorker(fixture.worker)).toMatchObject({
      status: 'failed',
      operation: 'stop_worker',
      reason: expect.stringContaining('worker_generation_mismatch'),
    });
    expect(fixture.closeCalls()).toBe(1);
  });
});


describe('Orca readiness path fallback', () => {
  const registered = {
    path: '/home/che/orca/workspaces/orchestrator-pack/wrk-ff-smoke-decl-path-skip',
    head: 'a'.repeat(40),
    linkedIssue: null,
  };

  it('does not call worktree show when worktree current succeeds', () => {
    const runJson = vi.fn((args: readonly string[]) => {
      const operation = `${args[0] ?? ''} ${args[1] ?? ''}`;
      if (operation === 'worktree current') {
        return { ok: true, result: { worktree: registered } };
      }
      return { ok: false, error: { code: 'unexpected_operation', message: operation } };
    });
    const adapter = new OrcaRuntimeAdapter({ runJson: runJson as never });
    expect(adapter.readiness({ cwd: registered.path })).toMatchObject({
      status: 'ok',
      value: { ready: true, workspacePath: registered.path, headSha: registered.head },
    });
    expect(runJson.mock.calls.map((call) => call[0])).toEqual([['worktree', 'current']]);
  });

  it('resolves a registered worktree via show path:cwd when current returns selector_not_found', () => {
    const runJson = vi.fn((args: readonly string[]) => {
      const operation = `${args[0] ?? ''} ${args[1] ?? ''}`;
      if (operation === 'worktree current') {
        return {
          ok: false,
          error: {
            code: 'selector_not_found',
            message: `No Orca-managed worktree contains the current directory: ${registered.path}`,
          },
        };
      }
      if (operation === 'worktree show') {
        expect(args).toEqual(['worktree', 'show', '--worktree', `path:${registered.path}`]);
        return { ok: true, result: { worktree: registered } };
      }
      return { ok: false, error: { code: 'unexpected_operation', message: operation } };
    });
    const adapter = new OrcaRuntimeAdapter({ runJson: runJson as never });
    expect(adapter.readiness({ cwd: registered.path })).toMatchObject({
      status: 'ok',
      value: { ready: true, workspacePath: registered.path, headSha: registered.head },
    });
  });
});

describe('Issue #2863 traced pack terminal-create call and orphaned retry', () => {
  it('emits the exact terminal create argv and reuses an orphaned Task-owned terminal without a second create', () => {
    const stateRoot = mkdtempSync(join(tmpdir(), 'opk-2863-terminal-'));
    const env = { OPK_WAKE_SUPERVISOR_STATE_DIR: stateRoot };
    const workspace = '/tmp/opk-2863-worktree';
    const title = 'opk-manager-task_2863';
    const terminal = { handle: 'term-2863', incarnationId: 'generation-2863', worktreePath: workspace,
      worktreeId: 'repo::' + workspace, title, status: 'running' as const, orphaned: true };
    const terminals: typeof terminal[] = [];
    const operations: string[][] = [];
    const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse => {
      operations.push([...args]);
      const operation = `${args[0]} ${args[1]}`;
      if (operation === 'terminal create') {
        terminals.push(terminal);
        return { ok: true, result: { terminal } };
      }
      if (operation === 'terminal show') {
        const shown = terminals.find((item) => item.handle === args[args.indexOf('--terminal') + 1]);
        return shown ? { ok: true, result: { terminal: shown } } : { ok: false, error: { code: 'not_found', message: 'absent' } };
      }
      if (operation === 'terminal list') return { ok: true, result: { totalCount: terminals.length, truncated: false, terminals } };
      return { ok: false, error: { code: 'unexpected_operation', message: operation } };
    });
    try {
      const first = new OrcaTaskRuntimeAdapter({ runJson: runJson as never, env })
        .spawnWorker({ title, command: 'opencode --agent pack', workspace });
      expect(first).toMatchObject({ status: 'ok', value: { identity: { id: 'term-2863', generation: 'generation-2863' } } });
      const creates = () => operations.filter((args) => args[0] === 'terminal' && args[1] === 'create');
      expect(creates()).toHaveLength(1);
      expect(creates()[0]!.slice(0, 8)).toEqual(['terminal', 'create', '--worktree', workspace, '--title', title, '--command', 'opencode --agent pack']);
      // The launch refused the orphaned handle before Dispatch; the retry reuses it.
      const retry = new OrcaTaskRuntimeAdapter({ runJson: runJson as never, env })
        .spawnWorker({ title, command: 'opencode --agent pack', workspace });
      expect(retry).toMatchObject({ status: 'ok', value: { identity: first.status === 'ok' ? first.value.identity : {}, provenance: 'internal' } });
      expect(creates()).toHaveLength(1);
      expect(operations.some((args) => args[1] === 'close')).toBe(false);
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });
});
