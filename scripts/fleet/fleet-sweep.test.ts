// @vitest-ci-lane light
// @vitest-pre-topology-seconds 60
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createHash } from 'node:crypto';
import { describe, expect, it, vi } from 'vitest';
import * as targetContext from '../lib/target-context.ts';
import {
  classifyFleetPane,
  lastFleetParkedLine,
  ownPaneOutcome,
  visibleOpenCodePermission,
  collectFleetDiagnostics,
  defaultOrcaExecutor,
  parseSweepCli,
  FileFleetStateStore,
  formatFleetDiagnostics,
  fleetSweepJsonRows,
  defaultWorkspaceRegex,
  isBusyScreen,
  runFleetSweep,
  selectAgentTerminals,
  type FleetPollingStore,
  type FleetPaneObservation,
  type FleetTerminal,
  type OrcaCommandResult,
  type OrcaExecutor,
} from './fleet-sweep.ts';

class MemoryPollingStore implements FleetPollingStore {
  readonly marks = new Set<string>();
  hasPollingMark(handle: string): boolean { return this.marks.has(handle); }
  setPollingMark(handle: string): void { this.marks.add(handle); }
  clearPollingMark(handle: string): void { this.marks.delete(handle); }
}

function result(stdout = '', ok = true): OrcaCommandResult {
  return { ok, stdout, stderr: ok ? '' : 'failed', exitCode: ok ? 0 : 1 };
}

function fakeExecutor(
  terminals: readonly FleetTerminal[],
  screens: Readonly<Record<string, string>>,
  calls: string[][] = [],
  shows: Readonly<Record<string, Record<string, unknown>>> = {},
): OrcaExecutor {
  return (args) => {
    calls.push([...args]);
    if (args[0] === 'terminal' && args[1] === 'list') {
      return result(JSON.stringify({
        ok: true,
        result: { terminals, totalCount: terminals.length, truncated: false },
      }));
    }
    if (args[0] === 'terminal' && args[1] === 'read') {
      const handle = args[args.indexOf('--terminal') + 1] ?? '';
      return handle in screens ? result(screens[handle] ?? '') : result('', false);
    }
    if (args[0] === 'terminal' && args[1] === 'show') {
      const handle = args[args.indexOf('--terminal') + 1] ?? '';
      return shows[handle] ? result(JSON.stringify({ ok: true, result: { terminal: shows[handle] } })) : result('', false);
    }
    return result('', false);
  };
}

const primary = '/home/user/project';
const workerPath = '/home/user/.local/share/orca/workspaces/project/worker-1';

function pane(handle: string, title: string, worktreePath = workerPath): FleetTerminal {
  return { handle, title, worktreePath };
}


interface PrimaryWorkerFixture {
  readonly terminal: FleetTerminal;
  readonly runId: string;
  readonly coordinator: string;
  readonly dispatchStatus?: string;
  readonly observationStatus?: string;
  readonly shownTerminal?: FleetTerminal | null;
  readonly exactWorker?: boolean;
  /** Emit the legacy snake_case `run_id` instead of the native camelCase `runId`. */
  readonly legacyRunIdKey?: boolean;
}

function primaryTerminal(handle: string, title = 'OpenCode merge worker', status = 'running'): FleetTerminal {
  return { handle, title, worktreePath: primary, incarnationId: 'inc-' + handle,
    branch: 'refs/heads/merge-task', status, agentIdentity: 'opencode' };
}

// Read-only fake of the real worker-list -> worker-show -> run-show Orca envelopes.
function primaryOrcaExecutor(
  terminals: readonly FleetTerminal[],
  screens: Readonly<Record<string, string>>,
  workers: readonly PrimaryWorkerFixture[],
  calls: string[][] = [],
  shows: Readonly<Record<string, Record<string, unknown>>> = {},
): OrcaExecutor {
  const terminalExecutor = fakeExecutor(terminals, screens, calls, shows);
  return (args) => {
    if (args[0] !== 'orchestration') return terminalExecutor(args);
    calls.push([...args]);
    if (args[1] === 'worker-list') {
      return result(JSON.stringify({ ok: true, result: {
        workers: workers.map((worker, index) => ({
          agentTerminalHandle: worker.terminal.handle, taskId: 'task-' + index,
          dispatchId: 'dispatch-' + index, dispatchStatus: worker.dispatchStatus ?? 'dispatched',
        })),
        page: { hasMore: false },
      } }));
    }
    if (args[1] === 'worker-show') {
      const dispatchId = args[args.indexOf('--dispatch') + 1];
      const index = workers.findIndex((_worker, i) => dispatchId === 'dispatch-' + i);
      if (index < 0) return result('', false);
      const worker = workers[index]!;
      return result(JSON.stringify({ ok: true, result: {
        dispatch: { id: dispatchId, taskId: 'task-' + index, task_id: 'task-' + index,
          [worker.legacyRunIdKey ? 'run_id' : 'runId']: worker.runId,
          status: worker.dispatchStatus ?? 'dispatched' },
        observation: { exactWorker: worker.exactWorker ?? true, status: worker.observationStatus ?? 'live' },
        ...(worker.shownTerminal === null ? {} : { terminal: worker.shownTerminal ?? worker.terminal }),
      } }));
    }
    if (args[1] === 'run-show') {
      const runId = args[args.indexOf('--id') + 1];
      const worker = workers.find((entry) => entry.runId === runId);
      return worker ? result(JSON.stringify({ ok: true, result: {
        run: { id: runId, coordinator_handle: worker.coordinator },
      } })) : result('', false);
    }
    return result('', false);
  };
}

describe('fleet sweep classification', () => {
  it.each([
    ['OpenCode', 'doing work\nesc interrupt\n'],
    ['Cursor', 'doing work\nctrl+c to stop\n'],
    ['Claude', 'doing work\nesc to interrupt\n'],
  ])('classifies %s running-turn marker as busy', (_name, screen) => {
    expect(classifyFleetPane(screen, 'p1', new MemoryPollingStore())).toBe('busy');
  });

  it('ignores a quoted status bar in scrollback of an idle pane', () => {
    const screen = readFileSync(new URL('./fixtures/cursor-idle-quoted-opencode-status.screen.txt', import.meta.url), 'utf8');
    expect(screen).toMatch(/esc interrupt/u);
    expect(isBusyScreen(screen)).toBe(false);
    expect(classifyFleetPane(screen, 'p1', new MemoryPollingStore())).toBe('STOPPED');
  });

  it('still sees the marker of a busy pane below a quoted status bar', () => {
    const screen = readFileSync(new URL('./fixtures/cursor-idle-quoted-opencode-status.screen.txt', import.meta.url), 'utf8')
      .replace(/→ Add a follow-up\s*$/mu, '→ Add a follow-up                                   ctrl+c to stop');
    expect(isBusyScreen(screen)).toBe(true);
  });

  it('classifies stopped and parked panes', () => {
    const store = new MemoryPollingStore();
    expect(classifyFleetPane('finished\n>', 'p1', store)).toBe('STOPPED');
    expect(classifyFleetPane('done\nPARKED on PR #1 merged; resume step: x\n>', 'p2', store)).toBe('PARKED');
  });

  it.each([
    '> PARKED on PR #1 merged',
    'finished own task\n> foreign pane: PARKED on PR #1 merged',
    'PARKED on PR #1 merged\nfinished new work',
    'PARKED on PR #1 merged\nMay I deploy?',
    '```text\nPARKED on PR #1 merged\n```',
    'PARKED on PR #1 merged\n\nImplementation complete; no dependency remains.',
  ])('does not classify a non-final PARKED marker: %s', (screen) => {
    expect(classifyFleetPane(screen, 'p1', new MemoryPollingStore())).toBe('STOPPED');
  });

  it.each([
    'User: End your turn with\nPARKED on 00000000-0000-4000-8000-000000000001',
    'Tool: orca terminal read --terminal foreign\nPARKED on 00000000-0000-4000-8000-000000000001',
  ])('r05: final visible PARKED line alone is park authority: %s', (screen) => {
    expect(classifyFleetPane(screen, 'p1', new MemoryPollingStore())).toBe('PARKED');
  });

  it('recognizes a final rendered and wrapped own outcome', () => {
    expect(classifyFleetPane('┃ PARKED: wait PR #1\n┃ merged; resume step: deploy\n>', 'p1', new MemoryPollingStore())).toBe('PARKED');
  });

  it('r05: last-line PARKED wins even when preceding scrollback describes another pane', () => {
    const terminals = [pane('own', 'OpenCode worker')];
    const outer = 'handle: own\nstatus: running\nsource: screen\n\n';
    const sweep = (screen: string) => runFleetSweep({
      primary, terminals, store: new MemoryPollingStore(),
      executor: fakeExecutor(terminals, { own: `${outer}${screen}` }),
    })[0]?.state;
    expect(sweep('PARKED on PR #1 merged')).toBe('PARKED');
    expect(sweep('Tool: foreign pane\nhandle: foreign\nsource: screen\nPARKED on PR #1 merged')).toBe('PARKED');
  });
  it.each([
    ['sleep', 'running sleep 60 && gh pr view 1\nesc interrupt'],
    ['wait exit', 'WAIT_EXIT=124\nesc interrupt'],
    ['exit code', 'last exit code: 124\nesc interrupt'],
  ])('requires two consecutive sweeps before %s is POLLING and clears the mark after progress', (_name, screen) => {
    const store = new MemoryPollingStore();
    expect(classifyFleetPane(screen, 'p1', store)).toBe('busy');
    expect(store.marks.has('p1')).toBe(true);
    expect(classifyFleetPane(screen, 'p1', store)).toBe('POLLING');
    expect(classifyFleetPane('real work\nesc interrupt', 'p1', store)).toBe('busy');
    expect(store.marks.has('p1')).toBe(false);
    expect(classifyFleetPane(screen, 'p1', store)).toBe('busy');
  });

  it('r05: recognizes a last-line UUID park without a Task, wait object, receipt or generation', () => {
    const term = pane('solo', 'OpenCode manager');
    const uuid = '12345678-1111-4222-8333-abcdef123456';
    const screens = { solo: 'running\nPARKED on ' + uuid + '\n' };
    const rows = runFleetSweep({
      projectId: 'project', primary, terminals: [term], store: new MemoryPollingStore(),
      executor: fakeExecutor([term], screens),
    });
    expect(rows).toHaveLength(1);
    expect(rows[0]?.state).toBe('PARKED');
    expect(rows[0]?.wait).toBe('PARKED on ' + uuid);
    expect(rows[0]?.taskBinding).toBeUndefined();
  });

  it('clears a polling mark when polling text is stale scrollback behind newer busy work', () => {
    const store = new MemoryPollingStore();
    store.setPollingMark('p1');
    expect(classifyFleetPane(
      'sleep 60\nold wait output\nnew useful work\nesc interrupt',
      'p1',
      store,
    )).toBe('busy');
    expect(store.marks.has('p1')).toBe(false);
  });
});

describe('fleet sweep on real OpenCode screens', () => {
  const fixture = (name: string): string =>
    readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
  // The captured screen shows `$ sleep 60 && …` as finished scrollback followed by newer work.
  // Real idle OpenCode status bar: the worktree path replaces the running "esc interrupt" marker.
  const idleStatusBar = fixture('opencode-idle-own-stop.screen.txt').trimEnd().split('\n').at(-1)!;

  it('Issue #2773: real idle own stop line is STOPPED; the same pane with a final PARKED line is PARKED', () => {
    const idle = fixture('opencode-idle-own-stop.screen.txt');
    expect(isBusyScreen(idle)).toBe(false);
    expect(classifyFleetPane(idle, 'p1', new MemoryPollingStore())).toBe('STOPPED');
    const parked = idle.replace('     and remain parked awaiting the updated-head merge result.\n',
      '     and remain parked awaiting the updated-head merge result.\n     PARKED on merge-2770\n');
    expect(parked).not.toBe(idle);
    expect(classifyFleetPane(parked, 'p1', new MemoryPollingStore())).toBe('PARKED');
    // A final PARKED line wins even while the status bar still shows the running marker.
    const working = fixture('opencode-working-no-spinner.screen.txt');
    const parkedWhileFooterRuns = [parked.trimEnd().split('\n').slice(0, -1).join('\n'),
      working.trimEnd().split('\n').at(-1)].join('\n');
    expect(classifyFleetPane(parkedWhileFooterRuns, 'p1', new MemoryPollingStore())).toBe('PARKED');
  });

  it('Issue #2773: real working pane without a spinner is busy from its running status bar', () => {
    const working = fixture('opencode-working-no-spinner.screen.txt');
    expect(isBusyScreen(working)).toBe(true);
    expect(classifyFleetPane(working, 'p1', new MemoryPollingStore())).toBe('busy');
  });

  // Rebuild the same real screen as it looked while that command was still running: the command
  // line carries OpenCode's spinner and is directly followed by the model line and status bar.
  const runningSleepScreen = (): string => {
    const lines = fixture('opencode-stale-sleep.screen.txt').split('\n');
    const command = lines.findIndex((line) => line.includes('$ sleep 60 && scripts/gh pr checks 2095'));
    const chrome = lines.findIndex((line) => line.includes('Pack-Opk-') && !line.includes('OpenAI'));
    return [
      ...lines.slice(0, command),
      lines[command]!.replace('$ sleep', '\u280f sleep'),
      lines[command + 1]!,
      ...lines.slice(chrome),
    ].join('\n');
  };

  it('reports POLLING on the second sweep while a wrapped sleep command is running', () => {
    const screen = runningSleepScreen();
    const store = new MemoryPollingStore();
    // The native spinner is on the command line, one content line before the
    // final wrapped argument. The ctrl+p commands status bar is not activity.
    expect(isBusyScreen(screen)).toBe(true);
    expect(classifyFleetPane(screen, 'p1', store)).toBe('busy');
    expect(classifyFleetPane(screen, 'p1', store)).toBe('POLLING');
  });

  it('B9-5: later own content clears a stale wrapped spinner under the idle OpenCode status bar', () => {
    const wrapped = runningSleepScreen();
    const completed = wrapped.replace('  ┃  description\n',
      '  ┃  description\n  ┃  Assistant: completed and waiting\n')
      .replace(/^.*esc interrupt.*$/mu, idleStatusBar);
    expect(completed).not.toBe(wrapped);
    expect(isBusyScreen(completed)).toBe(false);
    const store = new MemoryPollingStore();
    expect(classifyFleetPane(completed, 'p1', store)).toBe('STOPPED');
    expect(store.marks.has('p1')).toBe(false);
  });

  it('keeps a pane busy when the only sleep is stale scrollback behind newer work', () => {
    const screen = fixture('opencode-stale-sleep.screen.txt');
    const store = new MemoryPollingStore();
    expect(classifyFleetPane(screen, 'p1', store)).toBe('busy');
    expect(classifyFleetPane(screen, 'p1', store)).toBe('busy');
  });

  it('prints content lines, not TUI frame, model line or status bar', () => {
    const terminals = [pane('p1', 'OC | worker')];
    const [observation] = runFleetSweep({
      projectId: 'orchestrator-pack',
      primary,
      terminals,
      lines: 4,
      executor: fakeExecutor(terminals, { p1: runningSleepScreen() }),
      store: new MemoryPollingStore(),
    });
    expect(observation?.lines.length).toBeGreaterThan(0);
    for (const line of observation?.lines ?? []) {
      expect(line).not.toMatch(/[┃╹▀⬝■▣]|Pack-Opk-|esc interrupt|ctrl\+p commands|\(\d+%\)/u);
    }
    expect(observation?.lines.at(-2)).toMatch(/^sleep 60 && scripts\/gh pr checks 2095/u);
  });
});

describe('fleet sweep pane selection and reads', () => {
  it('Issue #2808: uses native agent identity before mutable titles without broadening project or primary ownership', () => {
    const native = { ...pane('native', 'bash'), agentIdentity: 'opencode' };
    const exited = { ...pane('exited', 'zsh'), agentIdentity: 'claude', status: 'exited' };
    const rows = [native, exited, pane('shell', 'bash'),
      { ...pane('blank', 'OpenCode'), agentIdentity: '' },
      { ...native, handle: 'foreign', worktreePath: '/tmp/foreign' },
      { ...native, handle: 'primary-agent', worktreePath: primary },
      { ...native, handle: 'coord' }, { ...native, handle: 'arch' }];
    expect(selectAgentTerminals(rows, primary, defaultWorkspaceRegex(primary), 'coord', undefined, 'arch')
      .map((row) => row.handle)).toEqual(['native', 'exited']);
  });

  it('Issue #2808: reports missing primary binding without a callback and preserves diagnostic-only JSON rows', () => {
    const unbound = { ...primaryTerminal('unbound'), title: 'bash' };
    const worker = pane('worker', 'OpenCode');
    const rows = [unbound, worker];
    const options = { primary, projectId: 'orchestrator-pack', terminals: rows,
      store: new MemoryPollingStore(), executor: fakeExecutor(rows, { worker: 'done' }) };
    const observations = runFleetSweep(options);
    expect(observations.map((row) => row.handle)).toEqual(['worker']);
    const diagnostics = collectFleetDiagnostics({ ...options, observations });
    expect(diagnostics[0]).toMatchObject({ handle: 'unbound', reason: 'primary_binding_missing',
      evidence: expect.stringContaining('orchestrator reads the pane') });
    const reported = fleetSweepJsonRows(observations, diagnostics, rows);
    expect(reported[0]).toEqual({ ...observations[0], diagnostic: {
      reason: diagnostics[1]!.reason, evidence: diagnostics[1]!.evidence,
    } });
    expect(reported[1]).toEqual({ handle: unbound.handle, title: 'bash', worktreePath: primary,
      diagnostic: { reason: diagnostics[0]!.reason, evidence: diagnostics[0]!.evidence } });
    expect(reported[1]).not.toHaveProperty('state');
    expect(fleetSweepJsonRows([], diagnostics.slice(0, 1), rows)).toHaveLength(1);
  });

  it.each([true, false])('one-off sweep consumes the exact optional ARCHITECT_HANDLE: %s (#2422)', (exclude) => {
    const handle = 'term_721dce76-e932-460a-8ebe-e9f80da9f056';
    const census = [pane(handle, 'Claude Code architect', workerPath), pane('worker', 'OpenCode worker'), pane('other', 'Claude Code architect')];
    const calls: string[][] = [];
    try {
      vi.stubEnv('ARCHITECT_HANDLE', exclude ? ` ${handle} ` : '');
      const observed = runFleetSweep({
        primary, workspaceRe: /\/home\/user\//u, terminals: census, store: new MemoryPollingStore(),
        executor: fakeExecutor(census, { [handle]: 'Ready.\n>', worker: 'done', other: 'Ready.\n>' }, calls),
      });
      expect(observed.map((item) => [item.handle, item.state])).toEqual([
        ...(!exclude ? [[handle, 'STOPPED']] : []), ['worker', 'STOPPED'], ['other', 'STOPPED'],
      ]);
      expect(calls.some((call) => call[1] === 'read' && call.includes(handle))).toBe(!exclude);
    } finally { vi.unstubAllEnvs(); }
  });

  it('includes primary-worktree agents while excluding the coordinator, outside worktrees, and plain shells', () => {
    const workspacePrimary = '/home/user/orca/workspaces/project/primary';
    const terminals = [
      pane('worker', 'OpenCode — manager'),
      pane('shell', 'zsh'),
      pane('outside', 'Cursor', '/tmp/other'),
      pane('primary-agent', 'OpenCode — primary agent', workspacePrimary),
      pane('coordinator', 'Cursor coordinator', workspacePrimary),
      pane('claude', 'Claude Code'),
    ];
    expect(selectAgentTerminals(terminals, workspacePrimary, defaultWorkspaceRegex(workspacePrimary)).map((item) => item.handle))
      .toEqual(['worker', 'claude']);
  });

  it('sweeps primary-worktree agent panes but excludes the exact coordinator pane', () => {
    const workspacePrimary = '/home/che/orca/workspaces/orchestrator-pack/smoke-2124';
    const terminals = [
      pane('primary-agent', 'OpenCode — smoke worker', workspacePrimary),
      pane('coordinator', 'OpenCode fixture-coordinator', workspacePrimary),
      pane('sibling-a', 'OpenCode — agent', '/home/che/orca/workspaces/orchestrator-pack/other-checkout'),
      pane('sibling-b', 'Claude Code — agent', '/home/che/orca/workspaces/orchestrator-pack/another-checkout'),
    ];
    const observed = runFleetSweep({
      primary: workspacePrimary,
      coordinatorHandle: 'coordinator',
      terminals,
      executor: fakeExecutor(terminals, {
        'primary-agent': 'done\n>',
        'sibling-a': 'working\nesc interrupt\n',
        'sibling-b': 'done\n',
      }),
      store: new MemoryPollingStore(),
    });

    expect(observed.map(({ handle }) => handle)).toEqual(['sibling-a', 'sibling-b']);
    expect(observed.some(({ handle }) => handle === 'coordinator')).toBe(false);
  });

  it('reads every selected pane exactly once and performs no Orca mutation', () => {
    const calls: string[][] = [];
    const terminals = [pane('a', 'OC | worker'), pane('b', 'Cursor worker')];
    const executor = fakeExecutor(terminals, {
      a: 'working\nesc interrupt\nline-a',
      b: 'done\nline-b',
    }, calls);
    const observed = runFleetSweep({ primary, executor, store: new MemoryPollingStore(), lines: 1 });
    expect(observed.map(({ handle, state, lines }) => ({ handle, state, lines }))).toEqual([
      { handle: 'a', state: 'busy', lines: ['line-a'] },
      { handle: 'b', state: 'STOPPED', lines: ['line-b'] },
    ]);
    expect(calls.filter((call) => call[1] === 'read')).toHaveLength(2);
    expect(calls.every((call) => call[1] === 'list' || call[1] === 'read')).toBe(true);
  });

  it('fails closed on incomplete or malformed terminal census data', () => {
    const terminal = pane('a', 'OpenCode worker');
    const payloads = [
      { ok: true, result: { terminals: [terminal], totalCount: 1, truncated: true } },
      { ok: true, result: { terminals: [terminal], totalCount: 2, truncated: false } },
      { ok: true, result: { terminals: [{ handle: 'a', title: 'OpenCode worker' }], totalCount: 1, truncated: false } },
    ];
    for (const payload of payloads) {
      const executor: OrcaExecutor = (args) => (
        args[0] === 'terminal' && args[1] === 'list'
          ? result(JSON.stringify(payload))
          : result('', false)
      );
      expect(() => runFleetSweep({ primary, executor, store: new MemoryPollingStore() }))
        .toThrow(/terminal list unreadable/u);
    }
  });

  it('isolates one unreadable pane through onUnreadable and still throws by default (#2731)', () => {
    const terminals = [pane('a', 'OpenCode worker'), pane('b', 'OpenCode peer')];
    const executor = fakeExecutor(terminals, { b: 'done\nline-b' });
    expect(() => runFleetSweep({ primary, executor, store: new MemoryPollingStore() }))
      .toThrow(/a unreadable/u);
    const seen: string[] = [];
    const observed = runFleetSweep({
      primary, executor, store: new MemoryPollingStore(),
      onUnreadable: (terminal) => { seen.push(terminal.handle); },
    });
    expect(seen).toEqual(['a']);
    expect(observed.map((row) => row.handle)).toEqual(['b']);
  });

  it('returns no pane lines when --lines is zero', () => {
    const observed = runFleetSweep({
      projectId: 'orchestrator-pack',
      primary,
      executor: fakeExecutor([pane('a', 'OpenCode worker')], { a: 'done\nline-a' }),
      store: new MemoryPollingStore(),
      lines: 0,
    });
    expect(observed).toHaveLength(1);
    expect(observed[0]?.lines).toEqual([]);
  });
});


describe('Issue #2585 supervised primary-root admission', () => {
  const currentCoordinator = pane('coordinator', 'Cursor coordinator', primary);
  const opts = { projectId: 'project', primary, coordinatorHandle: 'coordinator',
    store: new MemoryPollingStore() };

  it('primary-root bound worker: reports STOPPED and consecutive POLLING without losing a workspace peer', () => {
    const merge = primaryTerminal('merge');
    const workspace = pane('workspace', 'Claude Code workspace worker');
    const terminals = [currentCoordinator, merge, workspace];
    const workers: PrimaryWorkerFixture[] = [{ terminal: merge, runId: 'run-main', coordinator: 'coordinator' }];
    const calls: string[][] = [];
    const executor = primaryOrcaExecutor(terminals, { merge: 'done', workspace: 'done' }, workers, calls);
    const initial = runFleetSweep({ ...opts, terminals, executor });
    expect(initial.map(({ handle, state }) => [handle, state])).toEqual([
      ['merge', 'STOPPED'], ['workspace', 'STOPPED'],
    ]);
    expect(initial[0]?.taskBinding).toContain('run-main');
    const diagnostic = collectFleetDiagnostics({ ...opts, terminals, executor, observations: initial });
    expect(diagnostic.find((row) => row.handle === 'merge')?.state).toBe('STOPPED');

    const polling = primaryOrcaExecutor(terminals, { merge: '⠏ sleep 30\nesc interrupt', workspace: 'done' }, workers);
    const first = runFleetSweep({ ...opts, terminals, executor: polling });
    const second = runFleetSweep({ ...opts, terminals, executor: polling });
    expect(first[0]?.state).toBe('busy');
    expect(second[0]?.state).toBe('POLLING');
    expect(second.find((row) => row.handle === 'workspace')?.state).toBe('STOPPED');
    expect(calls.every((args) =>
      (args[0] === 'terminal' && ['list', 'read', 'show'].includes(args[1]!))
      || (args[0] === 'orchestration' && ['worker-list', 'worker-show', 'run-show'].includes(args[1]!)))).toBe(true);
  });

  it('Issue #2784: every worker-list/worker-show/run-show read requests --full and parses the full record', () => {
    const merge = primaryTerminal('merge');
    const terminals = [currentCoordinator, merge];
    const calls: string[][] = [];
    const executor = primaryOrcaExecutor(terminals, { merge: 'done' },
      [{ terminal: merge, runId: 'run-main', coordinator: 'coordinator' }], calls);
    const observed = runFleetSweep({ ...opts, terminals, executor });
    expect(observed[0]?.taskBinding).toContain('run-main');
    const orchestration = calls.filter((args) => args[0] === 'orchestration');
    expect(new Set(orchestration.map((args) => args[1]))).toEqual(new Set(['worker-list', 'worker-show', 'run-show']));
    for (const args of orchestration) expect(args).toContain('--full');
  });

  it('Issue #2784: default executor launches the natively resolved Orca executable, not a hardcoded orca', () => {
    const dir = mkdtempSync(join(tmpdir(), 'fleet-sweep-orca-'));
    const previous = process.env.OPK_RUNTIME_CLI_COMMAND;
    try {
      const fake = join(dir, 'fake-orca');
      writeFileSync(fake, '#!/bin/sh\nprintf \'{"argv":"%s"}\' "$*"\n', { mode: 0o755 });
      process.env.OPK_RUNTIME_CLI_COMMAND = fake;
      const out = defaultOrcaExecutor(['orchestration', 'worker-list', '--full', '--json']);
      expect(out.ok).toBe(true);
      expect(JSON.parse(out.stdout)).toEqual({ argv: 'orchestration worker-list --full --json' });
    } finally {
      if (previous === undefined) delete process.env.OPK_RUNTIME_CLI_COMMAND;
      else process.env.OPK_RUNTIME_CLI_COMMAND = previous;
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('primary-root branchless native census: uses same-generation show branch for STOPPED, POLLING and diagnostics', () => {
    const complete = primaryTerminal('native-merge');
    const listed = { ...complete, branch: undefined }; // OrcaTerminalSummary has no branch.
    const terminals = [currentCoordinator, listed];
    const workers: PrimaryWorkerFixture[] = [{ terminal: complete, runId: 'run-main', coordinator: 'coordinator' }];
    const calls: string[][] = [];
    const executor = primaryOrcaExecutor(terminals, { 'native-merge': 'done' }, workers, calls,
      { 'native-merge': complete });
    const stopped = runFleetSweep({ ...opts, terminals, executor });
    expect(stopped.map((row) => [row.handle, row.state])).toEqual([['native-merge', 'STOPPED']]);
    expect(stopped[0]?.taskBinding).toContain('refs/heads/merge-task');
    expect(collectFleetDiagnostics({ ...opts, terminals, executor, observations: stopped }))
      .toMatchObject([{ handle: 'native-merge', state: 'STOPPED', reason: 'agent_unverified' }]);

    const polling = primaryOrcaExecutor(terminals, { 'native-merge': '⠏ sleep 30\nesc interrupt' },
      workers, calls, { 'native-merge': complete });
    expect(runFleetSweep({ ...opts, terminals, executor: polling })[0]?.state).toBe('busy');
    expect(runFleetSweep({ ...opts, terminals, executor: polling })[0]?.state).toBe('POLLING');
    expect(calls.filter((args) => args[0] === 'terminal' && args[1] === 'show'))
      .toHaveLength(5); // diagnostics independently reconcile branch for attribution
    expect(calls.filter((args) => args[0] === 'terminal' && args[1] === 'read'))
      .toHaveLength(4);
    expect(calls.every((args) => args[0] === 'terminal'
      ? ['list', 'show', 'read'].includes(args[1]!)
      : args[0] === 'orchestration' && ['worker-list', 'worker-show', 'run-show'].includes(args[1]!))).toBe(true);
  });

  it('reports an unreadable primary-bound pane through onUnreadable without observing it (#2731)', () => {
    const complete = primaryTerminal('native-merge');
    const terminals = [currentCoordinator, { ...complete, branch: undefined }];
    const workers: PrimaryWorkerFixture[] = [{ terminal: complete, runId: 'run-main', coordinator: 'coordinator' }];
    const executor = primaryOrcaExecutor(terminals, {}, workers, [], { 'native-merge': complete });
    const seen: Array<[string, boolean | undefined]> = [];
    const observed = runFleetSweep({ ...opts, terminals, executor,
      onUnreadable: (terminal, _error, primaryBound) => { seen.push([terminal.handle, primaryBound]); } });
    expect(observed).toEqual([]);
    expect(seen).toEqual([['native-merge', true]]);
  });

  it('primary-root branchless native census: rejects absent, mismatched and conflicting show evidence', () => {
    const complete = primaryTerminal('native-merge');
    const listed = { ...complete, branch: undefined };
    const terminals = [currentCoordinator, listed];
    const workers: PrimaryWorkerFixture[] = [{ terminal: complete, runId: 'run-main', coordinator: 'coordinator' }];
    const cases: readonly [string, FleetTerminal | undefined][] = [
      ['unavailable', undefined],
      ['wrong handle', { ...complete, handle: 'reused' }],
      ['reused incarnation', { ...complete, incarnationId: 'new-incarnation' }],
      ['wrong checkout', { ...complete, worktreePath: '/other/checkout' }],
      ['missing branch', { ...complete, branch: undefined }],
      ['conflicting worker branch', { ...complete, branch: 'refs/heads/other' }],
    ];
    for (const [label, shown] of cases) {
      const calls: string[][] = [];
      const executor = primaryOrcaExecutor(terminals, { 'native-merge': 'done' }, workers, calls,
        shown ? { 'native-merge': shown } : {});
      expect(runFleetSweep({ ...opts, terminals, executor }), label).toEqual([]);
      expect(collectFleetDiagnostics({ ...opts, terminals, executor }), label).toEqual([
        expect.objectContaining({ handle: 'native-merge', reason: 'primary_binding_missing' }),
      ]);
      expect(calls.some((args) => args[0] === 'terminal' && args[1] === 'read'), label).toBe(false);
      expect(calls.filter((args) => args[0] === 'terminal' && args[1] === 'show'), label).toHaveLength(2);
    }
  });

  it('primary-root branchless native census: retains exact native exited worker without a screen read', () => {
    const complete = primaryTerminal('native-exited', 'OpenCode merge worker', 'exited');
    const listed = { ...complete, branch: undefined };
    const terminals = [currentCoordinator, listed];
    const workers: PrimaryWorkerFixture[] = [{ terminal: complete, runId: 'run-main',
      coordinator: 'coordinator', dispatchStatus: 'failed', observationStatus: 'exited' }];
    const calls: string[][] = [];
    const executor = primaryOrcaExecutor(terminals, {}, workers, calls, { 'native-exited': complete });
    const observed = runFleetSweep({ ...opts, terminals, executor });
    expect(observed.map((row) => [row.handle, row.state])).toEqual([['native-exited', 'STOPPED']]);
    expect(collectFleetDiagnostics({ ...opts, terminals, executor, observations: observed }))
      .toMatchObject([{ handle: 'native-exited', state: 'STOPPED', reason: 'terminal_exited' }]);
    expect(calls.some((args) => args[0] === 'terminal' && args[1] === 'read')).toBe(false);
  });

  it('primary-root foreign Run: excludes valid foreign, ambiguous and incomplete identities before reading', () => {
    const allowed = primaryTerminal('allowed');
    const foreign = primaryTerminal('foreign', 'Cursor merge worker');
    const duplicate = primaryTerminal('duplicate');
    const noGeneration = { ...primaryTerminal('no-inc'), incarnationId: undefined };
    const wrongBranch = primaryTerminal('wrong-branch');
    const terminals = [currentCoordinator, allowed, foreign, duplicate, noGeneration, wrongBranch];
    const workers: PrimaryWorkerFixture[] = [
      { terminal: allowed, runId: 'run-main', coordinator: 'coordinator' },
      { terminal: foreign, runId: 'run-foreign', coordinator: 'other-coordinator' },
      { terminal: duplicate, runId: 'run-main', coordinator: 'coordinator' },
      { terminal: duplicate, runId: 'run-main', coordinator: 'coordinator' },
      { terminal: noGeneration, runId: 'run-main', coordinator: 'coordinator' },
      { terminal: wrongBranch, runId: 'run-main', coordinator: 'coordinator',
        shownTerminal: { ...wrongBranch, branch: 'refs/heads/reused' } },
    ];
    const calls: string[][] = [];
    const executor = primaryOrcaExecutor(terminals, { allowed: 'done', foreign: 'done',
      duplicate: 'done', 'no-inc': 'done', 'wrong-branch': 'done' }, workers, calls);
    expect(runFleetSweep({ ...opts, terminals, executor }).map((row) => row.handle)).toEqual(['allowed']);
    expect(collectFleetDiagnostics({ ...opts, terminals, executor }).map((row) => row.handle))
      .toEqual(['allowed', 'foreign', 'duplicate', 'no-inc', 'wrong-branch']);
    expect(calls.filter((args) => args[0] === 'terminal' && args[1] === 'read')
      .map((args) => args[args.indexOf('--terminal') + 1])).toEqual(['allowed', 'allowed']);
    expect(calls.some((args) => args[1] === 'run-show' && args.includes('run-foreign'))).toBe(true);
    expect(runFleetSweep({ ...opts, coordinatorHandle: 'missing',
      terminals, executor }).map((row) => row.handle)).toEqual([]);
    expect(collectFleetDiagnostics({ ...opts, coordinatorHandle: undefined,
      terminals, executor }).every((row) => row.reason === 'primary_binding_missing')).toBe(true);
    const exitedCoordinator = [{ ...currentCoordinator, status: 'exited' }, ...terminals.slice(1)];
    expect(runFleetSweep({ ...opts, terminals: exitedCoordinator, executor }).map((row) => row.handle)).toEqual([]);
  });

  it('primary-root Cursor titles: admits bound Cursor while excluding coordinator, architect and unbound operators', () => {
    const bound = primaryTerminal('bound-cursor', 'Cursor merge agent');
    const architect = primaryTerminal('architect', 'Claude architect');
    const unbound = primaryTerminal('unbound-cursor', 'Cursor coordinator');
    const operator = primaryTerminal('operator', 'Claude Code operator');
    const shell = primaryTerminal('shell', 'bash');
    const terminals = [currentCoordinator, bound, architect, unbound, operator, shell];
    const workers: PrimaryWorkerFixture[] = [
      { terminal: bound, runId: 'run-main', coordinator: 'coordinator' },
      { terminal: currentCoordinator, runId: 'run-main', coordinator: 'coordinator' },
      { terminal: architect, runId: 'run-main', coordinator: 'coordinator' },
    ];
    const calls: string[][] = [];
    const executor = primaryOrcaExecutor(terminals, { 'bound-cursor': 'done', architect: 'done',
      coordinator: 'done', 'unbound-cursor': 'done', operator: 'done', shell: 'done' }, workers, calls);
    const options = { ...opts, architectHandle: 'architect', terminals, executor };
    expect(runFleetSweep(options).map((row) => row.handle)).toEqual(['bound-cursor']);
    expect(collectFleetDiagnostics(options).map((row) => row.handle))
      .toEqual(['bound-cursor', 'unbound-cursor', 'operator', 'shell']);
    expect(calls.filter((args) => args[1] === 'read').every((args) => args.includes('bound-cursor'))).toBe(true);
    expect(calls.filter((args) => args[1] === 'read')).toHaveLength(2);
  });

  it('primary-root native worker-show shape (camelCase runId): admits an exact exited merge agent, excludes operator panes (#1407)', () => {
    const merge = primaryTerminal('merge', 'OpenCode merge agent', 'exited');
    const legacy = primaryTerminal('legacy', 'OpenCode merge agent');
    const operator = primaryTerminal('operator', 'Claude Code operator');
    const foreign = primaryTerminal('foreign', 'OpenCode merge agent');
    const inexact = primaryTerminal('inexact', 'OpenCode merge agent');
    const terminals = [currentCoordinator, merge, legacy, operator, foreign, inexact];
    const workers: PrimaryWorkerFixture[] = [
      { terminal: merge, runId: 'run-main', coordinator: 'coordinator', dispatchStatus: 'failed',
        observationStatus: 'exited' },
      { terminal: legacy, runId: 'run-main', coordinator: 'coordinator', legacyRunIdKey: true },
      { terminal: foreign, runId: 'run-foreign', coordinator: 'other-coordinator' },
      { terminal: inexact, runId: 'run-main', coordinator: 'coordinator', exactWorker: false },
    ];
    const executor = primaryOrcaExecutor(terminals, { merge: 'done', legacy: 'done', operator: 'done',
      foreign: 'done', inexact: 'done' }, workers);
    const handles = runFleetSweep({ ...opts, terminals, executor }).map((row) => row.handle);
    expect(handles).toContain('merge');
    expect(handles).toContain('legacy');
    expect(handles).not.toContain('operator');
    expect(handles).not.toContain('foreign');
    expect(handles).not.toContain('inexact');
  });

  it('primary-root exited and unreadable: native exact exit alarms without screen and does not hide stopped peer', () => {
    const exited = primaryTerminal('exited', 'OpenCode merge worker', 'exited');
    const missingTuple = primaryTerminal('missing-tuple', 'OpenCode merge worker', 'exited');
    const unreadable = primaryTerminal('unreadable');
    const peer = primaryTerminal('peer');
    const terminals = [currentCoordinator, exited, missingTuple, unreadable, peer];
    const workers: PrimaryWorkerFixture[] = [
      { terminal: exited, runId: 'run-main', coordinator: 'coordinator',
        dispatchStatus: 'failed', observationStatus: 'exited' },
      { terminal: missingTuple, runId: 'run-main', coordinator: 'coordinator',
        dispatchStatus: 'failed', observationStatus: 'exited', shownTerminal: null },
      { terminal: unreadable, runId: 'run-main', coordinator: 'coordinator' },
      { terminal: peer, runId: 'run-main', coordinator: 'coordinator' },
    ];
    const calls: string[][] = [];
    const executor = primaryOrcaExecutor(terminals, { peer: 'done' }, workers, calls);
    const observations = runFleetSweep({ ...opts, terminals, executor });
    expect(observations.map((row) => [row.handle, row.state])).toEqual([
      ['exited', 'STOPPED'], ['peer', 'STOPPED'],
    ]);
    expect(observations[0]?.lines).toEqual([]);
    const diagnostics = collectFleetDiagnostics({ ...opts, terminals, executor, observations });
    expect(diagnostics.map((row) => [row.handle, row.reason])).toEqual([
      ['exited', 'terminal_exited'], ['missing-tuple', 'primary_binding_missing'],
      ['unreadable', 'unverified:screen_unreadable'], ['peer', 'agent_unverified'],
    ]);
    expect(diagnostics[0]?.state).toBe('STOPPED');
    expect(diagnostics[1]?.state).toBeUndefined();
    expect(calls.filter((args) => args[1] === 'read')
      .every((args) => !args.includes('exited') && !args.includes('missing-tuple'))).toBe(true);
    expect(calls.filter((args) => args[1] === 'read')
      .map((args) => args[args.indexOf('--terminal') + 1]))
      .toEqual(['unreadable', 'peer', 'unreadable', 'peer']);
  });
});

describe('Issue #2441 observational-only fleet diagnostics', () => {
  const designated = (handle = 'agent', incarnationId = 'inc-1'): FleetTerminal => ({
    handle, incarnationId, title: 'OpenCode manager', worktreePath: workerPath,
    branch: 'refs/heads/diagnostic', agentIdentity: 'opencode',
  });
  const shell = (handle = 'agent', incarnationId = 'inc-1'): FleetTerminal => ({
    handle, incarnationId, title: 'bash', worktreePath: workerPath,
    branch: 'refs/heads/diagnostic',
  });
  const withStore = (run: (store: FileFleetStateStore) => void): void => {
    const xdg = mkdtempSync(join(tmpdir(), 'fleet-2441-'));
    try { run(new FileFleetStateStore('project', { XDG_RUNTIME_DIR: xdg })); }
    finally { rmSync(xdg, { recursive: true, force: true }); }
  };
  const diagnose = (store: FileFleetStateStore, terminals: FleetTerminal[], screens: Record<string, string>, now: number,
    calls: string[][] = [], shows: Readonly<Record<string, Record<string, unknown>>> = {},
    observations?: readonly FleetPaneObservation[]) =>
    collectFleetDiagnostics({ projectId: 'project', primary, workspaceRe: /orca\/workspaces\/project\//u,
      store, terminals, executor: fakeExecutor(terminals, screens, calls, shows), now: () => now,
      ...(observations ? { observations } : {}) });

  it('uses capture-shaped terminal evidence without command/PID/agent_alive and preserves the old classifier', () => withStore((store) => {
    const agent = designated();
    const exited = { ...designated('exited', 'inc-2'), status: 'exited' };
    const captured = designated('captured', 'inc-3');
    // Native Orca terminal metadata contains none of these child-liveness witnesses.
    for (const field of ['agent_alive', 'pid', 'command']) {
      expect(Object.hasOwn(captured, field)).toBe(false);
    }
    const terminals = [agent, exited, captured];
    const calls: string[][] = [];
    const rows = diagnose(store, terminals, {
      agent: 'work\nesc interrupt', captured: 'work\nesc interrupt',
    }, 0, calls);
    expect(rows.map((row) => [row.handle, row.reason])).toEqual([
      ['agent', 'agent_unverified'], ['exited', 'terminal_exited'], ['captured', 'agent_unverified'],
    ]);
    expect(rows[0]?.state).toBe('busy');
    expect(rows[1]?.evidence).toContain('terminal only');
    expect(formatFleetDiagnostics(rows)).not.toMatch(/agent_alive|pid=|command=/u);
    expect(calls.every((call) => call[0] === 'terminal' && call[1] === 'read')).toBe(true);
    expect(calls.some((call) => call.includes('exited'))).toBe(false);
    const standard = runFleetSweep({ projectId: 'project', primary, terminals: [agent],
      store, executor: fakeExecutor([agent], { agent: 'PARKED on PR #1 merged' }) });
    expect(standard[0]?.state).toBe('PARKED');
  }));

  it('requires prior native agentIdentity and exact nonempty composite identity for shell suspicion', () => withStore((store) => {
    const agent = designated();
    const normal = { agent: 'busy\nesc interrupt' };
    expect(diagnose(store, [agent], normal, 0)[0]?.reason).toBe('agent_unverified');
    expect(diagnose(store, [shell()], { agent: 'user@host:~$' }, 300_000)).toMatchObject([
      { handle: 'agent', state: 'STOPPED', reason: 'suspected_bare_shell' },
    ]);
    expect(store.readDiagnosticHistory('agent')?.agentIdentity).toBe('opencode');
    expect(diagnose(store, [shell()], { agent: 'user@host:~$' }, 450_000)[0]?.reason).toBe('suspected_bare_shell');
    expect(diagnose(store, [shell('never')], { never: '$' }, 300_000)).toEqual([]);

    const changed = { ...shell(), incarnationId: 'inc-replaced' };
    expect(diagnose(store, [changed], { agent: '$' }, 600_000)).toEqual([]);
    expect(diagnose(store, [shell()], { agent: '$' }, 900_000)).toEqual([]);
    expect(diagnose(store, [agent], normal, 1_200_000)[0]?.reason).toBe('agent_unverified');
    expect(diagnose(store, [{ ...shell(), branch: 'refs/heads/other' }], { agent: '$' }, 1_500_000)).toEqual([]);
    expect(diagnose(store, [shell()], { agent: '$' }, 1_800_000)).toEqual([]);
    expect(diagnose(store, [{ ...shell(), incarnationId: '' }], { agent: '$' }, 2_100_000)).toEqual([]);
  }));

  it('omits cold/invalid history and title-only prior agent-looking panes', () => withStore((store) => {
    expect(diagnose(store, [shell()], { agent: '$' }, 0)).toEqual([]);
    const titleOnly = { ...designated(), agentIdentity: undefined };
    expect(diagnose(store, [titleOnly], { agent: 'busy\nesc interrupt' }, 300_000)[0]?.reason).toBe('agent_unverified');
    expect(diagnose(store, [shell()], { agent: '$' }, 600_000)).toEqual([]);
    const path = join(store.root, 'diagnostic-' + createHash('sha256').update('agent').digest('hex').slice(0, 24) + '.json');
    writeFileSync(path, JSON.stringify({ key: 'legacy', designatedAgent: true, firstUnchangedObservedAt: 0 }), 'utf8');
    expect(diagnose(store, [shell()], { agent: '$' }, 900_000)).toEqual([]);
    const matchingKey = JSON.stringify(['project', 'agent', 'inc-1', workerPath, 'refs/heads/diagnostic']);
    writeFileSync(path, JSON.stringify({ key: matchingKey, designatedAgent: true,
      tailHash: 'a'.repeat(64), firstUnchangedObservedAt: 0 }), 'utf8');
    expect(diagnose(store, [shell()], { agent: '$' }, 1_200_000)).toEqual([]);
  }));

  it('flags stable busy at >=900s; resets for progress, content, identity and cosmetic chrome', () => withStore((store) => {
    const agent = designated();
    const normal = '┃ working on task\n▣  Pack-Opk-… · GPT-6 · medium\n⬝⬝ esc interrupt';
    const cosmetic = '┃ working on task\n▣  Pack-Opk-… · GPT-6 · medium 12:01\n⬝⬝ esc interrupt';
    const row = (now: number, screen = normal, value: FleetTerminal = agent) =>
      diagnose(store, [value], { agent: screen }, now)[0];
    expect(row(0)?.reason).toBe('agent_unverified');
    expect(row(300_000, cosmetic)?.reason).toBe('agent_unverified');
    expect(row(600_000)?.reason).toBe('agent_unverified');
    expect(row(899_999)?.reason).toBe('agent_unverified');
    expect(row(900_000)?.reason).toBe('suspected_hung');
    expect(row(1_200_000, normal, { ...agent, lastOutputAt: 12 })?.reason).toBe('agent_unverified');
    expect(row(2_100_000, normal, { ...agent, lastOutputAt: 12 })?.reason).toBe('suspected_hung');
    expect(row(2_400_000, '┃ new output\n⬝⬝ esc interrupt', { ...agent, lastOutputAt: 12 })?.reason).toBe('agent_unverified');
    expect(row(3_300_000, normal, designated('agent', 'new-incarnation'))?.reason).toBe('agent_unverified');
  }));

  it('never upgrades own PARKED or an existing polling mark to suspected death', () => withStore((store) => {
    const parked = designated('parked', 'inc-p');
    const poll = designated('poll', 'inc-q');
    store.setPollingMark('poll');
    const stable = { parked: 'PARKED on PR #1 merged', poll: '⠏ sleep 300\nesc interrupt' };
    const operational: FleetPaneObservation[] = [
      { ...parked, state: 'PARKED', lines: [], wait: 'PARKED on PR #1 merged', taskBinding: 'synthetic-exact-binding' },
      { ...poll, state: 'POLLING', lines: [] },
    ];
    expect(diagnose(store, [parked, poll], stable, 0, [], {}, operational).map((row) => row.state)).toEqual(['PARKED', 'POLLING']);
    const late = diagnose(store, [parked, poll], stable, 900_000, [], {}, operational);
    expect(late.map((row) => row.state)).toEqual(['PARKED', 'POLLING']);
    expect(late.every((row) => row.reason === 'agent_unverified')).toBe(true);
  }));

  it('distinguishes one malformed global census from isolated unreadable peer', () => withStore((store) => {
    const agent = designated();
    const peer = designated('peer', 'inc-peer');
    const bad: OrcaExecutor = (args) => args[1] === 'list'
      ? result(JSON.stringify({ ok: true, result: { terminals: [agent], totalCount: 2, truncated: true } }))
      : result('', false);
    const malformed = collectFleetDiagnostics({ projectId: 'project', primary, store, executor: bad });
    expect(malformed).toMatchObject([{ reason: 'fleet_census_unreadable' }]);
    expect(malformed).toHaveLength(1);
    const calls: string[][] = [];
    const good = collectFleetDiagnostics({ projectId: 'project', primary, store,
      executor: fakeExecutor([agent, peer], { peer: 'doing work\nesc interrupt' }, calls), now: () => 0 });
    expect(good.map((row) => [row.handle, row.reason])).toEqual([
      ['agent', 'unverified:screen_unreadable'], ['peer', 'agent_unverified'],
    ]);
    expect(calls.filter((call) => call[1] === 'read')).toHaveLength(2);
    expect(calls.every((call) => call[1] === 'list' || call[1] === 'read')).toBe(true);
  }));


  it.each(['ORCH_HANDLE', 'ARCHITECT_HANDLE'] as const)(
    'forwards %s CLI exclusion into read-only collection without a read or history entry', (variable) => withStore((store) => {
      const parsedTarget = vi.spyOn(targetContext, 'resolveTargetContext').mockReturnValue({
        projectId: 'project', repository: 'example/test', primaryRoot: primary, defaultBranch: 'main',
        orcaWorkspacePattern: '/orca/workspaces/project/', orchestratorTitlePattern: 'Cursor',
        browserGpt: { projectUrl: 'https://chatgpt.com/g/g-p/example/project' },
        packRoot: '/pack', cardPath: '/synthetic/project.json',
      });
      try {
        const parsed = parseSweepCli(['--project', 'project'], primary, { [variable]: ' agent ' });
        const agent = designated(), peer = designated('peer', 'inc-peer');
        const calls: string[][] = [];
        const rows = collectFleetDiagnostics({ ...parsed, terminals: [agent, peer], store,
          executor: fakeExecutor([agent, peer], { agent: 'done', peer: 'done' }, calls), now: () => 0 });
        expect(rows.map((r) => r.handle)).toEqual(['peer']);
        expect(calls.filter((args) => args[1] === 'read' || args[1] === 'show')
          .every((args) => !args.includes('agent'))).toBe(true);
        expect(store.readDiagnosticHistory('agent')).toBeUndefined();
      } finally { parsedTarget.mockRestore(); }
    }),
  );

  it('reads exact native terminal-show metadata when list summary omits branch and agentIdentity', () => withStore((store) => {
    const complete = designated();
    const listOnly = { handle: complete.handle, title: complete.title,
      incarnationId: complete.incarnationId, worktreePath: complete.worktreePath };
    const shown = { agent: { handle: complete.handle, incarnationId: complete.incarnationId,
      worktreePath: complete.worktreePath, branch: complete.branch, agentIdentity: 'opencode', lastOutputAt: 5 } };
    const calls: string[][] = [];
    const first = diagnose(store, [listOnly], { agent: 'work\nesc interrupt' }, 0, calls, shown);
    expect(first[0]?.reason).toBe('agent_unverified');
    expect(store.readDiagnosticHistory('agent')?.agentIdentity).toBe('opencode');
    expect(calls.filter((args) => args[1] === 'show')).toEqual([
      ['terminal', 'show', '--terminal', 'agent', '--json'],
    ]);
    const shellList = { ...listOnly, title: 'bash' };
    const lastShow = { agent: { ...shown.agent, agentIdentity: undefined } };
    expect(diagnose(store, [shellList], { agent: '$' }, 300_000, [], lastShow)[0]?.reason)
      .toBe('suspected_bare_shell');
    expect(store.readDiagnosticHistory('agent')?.agentIdentity).toBe('opencode');
  }));

  it('never manufactures history from missing/mismatched show evidence', () => withStore((store) => {
    const missing = { handle: 'agent', incarnationId: 'inc-1', title: 'OpenCode manager', worktreePath: workerPath };
    const showMismatch = { agent: { handle: 'agent', incarnationId: 'other-inc',
      worktreePath: workerPath, branch: 'refs/heads/diagnostic', agentIdentity: 'opencode' } };
    expect(diagnose(store, [missing], { agent: 'work\nesc interrupt' }, 0, [], showMismatch)[0]?.reason)
      .toBe('agent_unverified');
    expect(store.readDiagnosticHistory('agent')).toBeUndefined();
    expect(diagnose(store, [missing], { agent: 'work\nesc interrupt' }, 900_000)[0]?.reason)
      .toBe('agent_unverified');
    expect(store.readDiagnosticHistory('agent')).toBeUndefined();
    expect(diagnose(store, [{ ...missing, title: 'bash' }], { agent: '$' }, 1_200_000)).toEqual([]);
    // A stable list key must not override a contradictory fresh terminal-show identity.
    const complete = designated();
    expect(diagnose(store, [complete], { agent: 'work\nesc interrupt' }, 1_500_000)[0]?.reason)
      .toBe('agent_unverified');
    const currentShell = { ...complete, title: 'bash', agentIdentity: undefined };
    const conflicting = { agent: { handle: 'agent', incarnationId: 'replaced-incarnation',
      worktreePath: workerPath, branch: complete.branch } };
    expect(diagnose(store, [currentShell], { agent: '$' }, 1_800_000, [], conflicting)).toEqual([]);
    expect(store.readDiagnosticHistory('agent')).toBeUndefined();
  }));

  it('reports exact prior agent with missing or unknown new title as unverified, not disappeared or dead', () => withStore((store) => {
    const initial = designated();
    expect(diagnose(store, [initial], { agent: 'work\nesc interrupt' }, 0)[0]?.reason)
      .toBe('agent_unverified');
    const unknown = { ...initial, agentIdentity: undefined, title: '' };
    const calls: string[][] = [];
    const current = diagnose(store, [unknown], { agent: 'current screen' }, 300_000, calls);
    expect(current).toMatchObject([{ handle: 'agent', reason: 'agent_unverified' }]);
    expect(current[0]?.state).toBe('STOPPED');
    expect(current[0]?.evidence).toContain('prior exact agentIdentity');
    expect(calls.some((args) => args[1] === 'read' && args.includes('agent'))).toBe(true);
    expect(diagnose(store, [{ ...unknown, incarnationId: 'new' }], { agent: 'current screen' }, 600_000)).toEqual([]);
    expect(diagnose(store, [{ ...unknown, handle: 'never' }], { never: 'current screen' }, 600_000)).toEqual([]);
  }));

  it('never reports a stable finished STOPPED pane as hung after 900 seconds', () => withStore((store) => {
    const terminal = designated();
    const operational: FleetPaneObservation[] = [{ ...terminal, state: 'STOPPED', lines: ['done'] }];
    expect(diagnose(store, [terminal], { agent: 'done' }, 0, [], {}, operational)[0]?.reason)
      .toBe('agent_unverified');
    const late = diagnose(store, [terminal], { agent: 'done' }, 900_000, [], {}, operational);
    expect(late[0]?.state).toBe('STOPPED');
    expect(late[0]?.reason).toBe('agent_unverified');
  }));

  it('retains PARKED acknowledgment only for the same binding; a replacement still accepts a fresh PARKED line', () => withStore((store) => {
    const terminal = designated();
    const perform = (current: FleetTerminal, screen: string, now: number) => {
      const observations = runFleetSweep({ projectId: 'project', primary, terminals: [current], store,
        executor: fakeExecutor([current], { agent: screen }) });
      const before = store.readPaneWait('agent');
      const rows = diagnose(store, [current], { agent: screen }, now, [], {}, observations);
      expect(store.readPaneWait('agent')).toEqual(before);
      return { state: observations[0]?.state, diagnostic: rows[0]?.state };
    };
    const parked = perform(terminal, 'PARKED on PR #1 merged', 0);
    expect(parked).toEqual({ state: 'PARKED', diagnostic: 'PARKED' });
    const acknowledged = perform(terminal, 'Acknowledged', 300_000);
    expect(acknowledged).toEqual({ state: 'PARKED', diagnostic: 'PARKED' });
    const replacement = perform({ ...terminal, incarnationId: 'inc-new' }, 'Acknowledged', 600_000);
    expect(replacement).toEqual({ state: 'STOPPED', diagnostic: 'STOPPED' });
    expect(store.readPaneWait('agent')).toBeUndefined();
    const changed = perform({ ...terminal, incarnationId: 'inc-new' }, 'PARKED on PR #1 merged', 600_001);
    expect(changed).toEqual({ state: 'PARKED', diagnostic: 'PARKED' });
  }));

  it('r05: reports PARKED without an Orca Task binding or incarnation', () => withStore((store) => {
    const unbound = { ...designated(), incarnationId: undefined };
    const observations = runFleetSweep({ projectId: 'project', primary, terminals: [unbound], store,
      executor: fakeExecutor([unbound], { agent: 'PARKED on PR #1 merged' }) });
    const rows = diagnose(store, [unbound], { agent: 'PARKED on PR #1 merged' }, 0, [], {}, observations);
    expect(observations[0]?.taskBinding).toBeUndefined();
    expect(observations[0]?.state).toBe('PARKED');
    expect(observations[0]?.wait).toBe('PARKED on PR #1 merged');
    expect(rows[0]?.state).toBe('PARKED');
    expect(rows[0]?.reason).toBe('agent_unverified');
  }));
});


describe('Issue #2661 B4 native pane observation remains classification only', () => {
  it('admits the captured OpenCode permission UI without treating an old GPT park as the last own line', () => {
    const modal = [
      '  ┃  △ Permission required',
      '  ┃    → Read permission-probe.txt',
      '  ┃',
      '  ┃  Path: permission-probe.txt',
      '  ┃',
      '  ┃   Allow once   Allow always   Reject                                 ctrl+f fullscreen  ⇆ select  enter confirm',
      '',
    ].join('\n');
    expect(visibleOpenCodePermission(modal)).toMatchObject({
      action: 'Read', target: 'permission-probe.txt',
    });
    const native: FleetTerminal = {
      handle: 'mgr2661', title: 'OpenCode manager', worktreePath: workerPath,
      incarnationId: 'incarnation-2661', branch: 'refs/heads/issue-2661',
      agentIdentity: 'opencode', status: 'running',
    };
    const observation = runFleetSweep({
      primary, terminals: [native], store: new MemoryPollingStore(),
      executor: fakeExecutor([native], { mgr2661: modal }),
    })[0];
    expect(observation?.state).toBe('PERMISSION');
    expect(observation?.permission?.fingerprint).toMatch(/^[0-9a-f]{64}$/u);
    expect(observation?.permission?.excerpt).not.toContain('ctrl+f');

    const own = 'prior unrelated sentence\nPARKED on GPT turn inv-2661';
    const stale = 'PARKED on GPT turn inv-2661\nAssistant: independent newer work';
    expect(lastFleetParkedLine(own)).toBe('PARKED on GPT turn inv-2661');
    expect(classifyFleetPane(own, 'mgr2661', new MemoryPollingStore())).toBe('PARKED');
    expect(lastFleetParkedLine(stale)).toBeUndefined();
    expect(classifyFleetPane(stale, 'mgr2661', new MemoryPollingStore())).toBe('STOPPED');
  });
});


describe('Issue #2687 r04: own park-line observation without expanding r05 classifier', () => {
  const agent: FleetTerminal = { handle: 'fleet-2687-own', title: 'OpenCode manager',
    incarnationId: '2687-inc', branch: 'refs/heads/fix/2687',
    worktreePath: workerPath, agentIdentity: 'opencode' };
  const observed = (screen: string) => runFleetSweep({
    projectId: 'project', primary, workspaceRe: /orca\/workspaces\/project\//u,
    terminals: [agent], store: new MemoryPollingStore(),
    executor: fakeExecutor([agent], { [agent.handle]: screen }),
  })[0];

  it('preserves exact visible GPT/time/PID/triplet PARKED states and positively recognizes the own outcome', () => {
    for (const screen of [
      'PARKED on GPT turns inv-a, inv-b, inv-c',
      'PARKED on time 2026-10-22T11:43:00Z',
      'PARKED on process pid 2612721 startticks 123456789',
      'PARKED on unknown-producer',
      'Parked on exact-head CI run 39709787057 / job 119598115677',
    ]) {
      const row = observed(screen);
      expect(row?.state).toBe('PARKED');
      expect(row?.wait).toMatch(/^PARKED on\s+\S/iu);
      expect(row?.ownParkObservation).toBeTruthy();
    }
  });

  it('retains foreign/quoted final-marker r05 PARKED without promoting it to a positively own unknown alarm', () => {
    for (const screen of [
      'Tool: foreign pane\nhandle: foreign\nsource: screen\nPARKED on unrecognized-event',
      'User: End your turn with\nPARKED on unrecognized-event',
    ]) {
      const row = observed(screen);
      expect(row?.state).toBe('PARKED');
      expect(row?.wait).toBe('PARKED on unrecognized-event');
      expect(row?.ownParkObservation).toBeUndefined();
    }
    for (const screen of [
      'PARKED on old-event\nnewer finished work',
      'PARKED on old-event\nDo you want me to continue?',
      'PARKED until 2026-10-22T11:43:00Z',
      'Status inventory: a different pane is PARKED on GPT turn 2687',
    ]) {
      const row = observed(screen);
      expect(row?.state).toBe('STOPPED');
      expect(row?.ownParkObservation).toBeUndefined();
    }
    // The incumbent last-visible marker takes priority over earlier spinner chrome.
    expect(observed('PARKED on GPT turns inv-a, inv-b, inv-c\nesc interrupt')?.state)
      .toBe('PARKED');
  });

  it('keeps blank-separated foreign/tool and User final PARKED visible but never positively own', () => {
    for (const screen of [
      'Tool: foreign pane\nhandle: foreign\n\nPARKED on unknown-producer',
      'Tool: foreign pane\n\nPARKED on unknown-producer',
      'User: quote this text\n\nPARKED on unknown-producer',
    ]) {
      const row = observed(screen);
      expect(row?.state).toBe('PARKED');
      expect(row?.wait).toBe('PARKED on unknown-producer');
      expect(row?.ownParkObservation).toBeUndefined();
    }
    expect(observed('ordinary own response\n\nPARKED on unknown-producer')?.ownParkObservation)
      .toBe('PARKED on unknown-producer');
  });

  it('F7 reports exact native previously-designated shell only, never a guessed dead child', () => {
    const xdg = mkdtempSync(join(tmpdir(), 'fleet-2687-f7-'));
    try {
      const store = new FileFleetStateStore('project', { XDG_RUNTIME_DIR: xdg });
      const rows = (terminal: FleetTerminal, screen: string) => collectFleetDiagnostics({
        projectId: 'project', primary, workspaceRe: /orca\/workspaces\/project\//u,
        terminals: [terminal], store,
        executor: fakeExecutor([terminal], { [terminal.handle]: screen }),
      });
      const first = rows(agent, 'working\nesc interrupt');
      expect(first[0]?.reason).toBe('agent_unverified');
      const agentLike = rows(agent, '$ ');
      expect(agentLike[0]?.reason).toBe('agent_unverified');
      expect(agentLike[0]?.reason).not.toBe('suspected_bare_shell');
      const shell = { ...agent, title: 'zsh', agentIdentity: undefined };
      const ended = rows(shell, 'user@host:~$ ');
      expect(ended[0]).toMatchObject({ reason: 'suspected_bare_shell', state: 'STOPPED' });
      expect(ended[0]?.evidence).toContain('prior agentIdentity');
      expect(JSON.stringify(ended)).not.toMatch(/DEAD|child-exited|agent_alive/u);
      expect(rows({ ...shell, incarnationId: 'reused' }, '$')).toEqual([]);
    } finally { rmSync(xdg, { recursive: true, force: true }); }
  });
});

describe('Issue #2749 B9-5/B9-6: observed idle and primary Dispatch-only selection', () => {
  it('B9-5: ignores the idle OpenCode model/context/ctrl+p chrome but observes the running spinner', () => {
    const agent: FleetTerminal = { ...pane('idle', 'OpenCode worker'),
      agentIdentity: 'opencode', incarnationId: 'idle-inc', branch: 'refs/heads/idle', status: 'running' };
    const idle = [
      '┃  Completed earlier work',
      '┃  >',
      '▣  Pack-Opk-example · GPT-6 · medium',
      '   /home/user/orca/workspaces/project/worker          175K (64%)  ctrl+p commands',
    ].join('\n');
    const working = [
      '┃  Completed earlier work',
      '┃  ⠏ Working on current change',
      '▣  Pack-Opk-example · GPT-6 · medium',
      '⬝⬝■■ esc interrupt 175K (64%) ctrl+p commands',
    ].join('\n');
    for (const [screen, state] of [[idle, 'STOPPED'], [working, 'busy']] as const) {
      const terminals = [agent], store = new MemoryPollingStore();
      const executor = fakeExecutor(terminals, { idle: screen });
      const operational = runFleetSweep({ projectId: 'project', primary, terminals, executor, store });
      expect(isBusyScreen(screen)).toBe(state === 'busy');
      expect(operational[0]?.state).toBe(state);
      for (const observations of [undefined, operational] as const) {
        const rows = collectFleetDiagnostics({ projectId: 'project', primary,
          terminals, executor, store, ...(observations ? { observations } : {}) });
        expect(rows).toMatchObject([{ handle: 'idle', state, reason: 'agent_unverified' }]);
      }
    }
    const parked = '┃  PARKED on GPT turn synthetic-id\n⬝⬝■■ esc interrupt 175K (64%) ctrl+p commands';
    expect(classifyFleetPane(parked, 'idle', new MemoryPollingStore())).toBe('PARKED');
    expect(classifyFleetPane('┃  ⠏ sleep 30\n⬝⬝■■ esc interrupt', 'idle', new MemoryPollingStore())).toBe('busy');
  });

  it('B9-6: title-only primary is excluded even when workspace regex matches it; exact Dispatch enters once', () => {
    const coordinator = pane('coordinator', 'Cursor coordinator', primary);
    const bound = primaryTerminal('bound');
    const unbound = primaryTerminal('title-only');
    const architect = primaryTerminal('architect', 'Claude architect');
    const terminals = [coordinator, bound, unbound, architect];
    const worker: PrimaryWorkerFixture = { terminal: bound, runId: 'run-main', coordinator: 'coordinator' };
    const screens = { bound: 'done', 'title-only': 'done', architect: 'done' };
    const matchingWorkspace = /(?:\/home\/user\/project$|\/orca\/workspaces\/project\/)/u;
    for (const workspaceRe of [defaultWorkspaceRegex(primary), matchingWorkspace]) {
      const executor = primaryOrcaExecutor(terminals, screens, [worker]);
      const options = { projectId: 'project', primary, terminals, executor,
        coordinatorHandle: coordinator.handle, architectHandle: architect.handle, workspaceRe,
        store: new MemoryPollingStore() };
      const missing: string[] = [];
      expect(runFleetSweep({ ...options,
        onMissingPrimaryBinding: (terminal) => { missing.push(terminal.handle); },
      }).map((row) => row.handle)).toEqual(['bound']);
      expect(missing).toEqual(['title-only']);
      expect(collectFleetDiagnostics(options).map((row) => row.handle)).toEqual(['bound', 'title-only']);
      const withoutDispatch = primaryOrcaExecutor(terminals, screens, []);
      const entirelyUnbound: string[] = [];
      expect(runFleetSweep({ ...options, executor: withoutDispatch,
        onMissingPrimaryBinding: (terminal) => { entirelyUnbound.push(terminal.handle); },
      })).toEqual([]);
      expect(entirelyUnbound).toEqual(['bound', 'title-only']);
      expect(collectFleetDiagnostics({ ...options, executor: withoutDispatch }).map((row) => [row.handle, row.reason]))
        .toEqual([['bound', 'primary_binding_missing'], ['title-only', 'primary_binding_missing']]);
    }
    const duplicate = primaryOrcaExecutor(terminals, screens, [worker, worker]);
    expect(runFleetSweep({ projectId: 'project', primary, terminals, executor: duplicate,
      coordinatorHandle: coordinator.handle, workspaceRe: matchingWorkspace,
      store: new MemoryPollingStore() })).toEqual([]);
  });
});

describe('Issue #2863 wide OpenCode idle composer is chrome, not the final or incoming line', () => {
  const gate = 'PARKED on operator 5433 gate for PR 692';
  const composer = [
    '     ▣  Pack-Opk-00000000000000000000000000000689 · GPT-6 Luna · 4.0s',
    '  ┃',
    '  ┃' + ' '.repeat(92) + '~/orca/workspaces/project/leopoker-',
    '  ┃' + ' '.repeat(92) + 'mgr-689:feat/689-operator-gate',
    '  ┃  Pack-Opk-00000000000000000000000000000689 · GPT-6 Luna OpenAI · medium',
    '  ╹' + '▀'.repeat(100),
    '   /home/user/orca/workspaces/project/leopoker-mgr-689         131.1K (48%)  ctrl+p commands    • OpenCode 1.19.3',
  ];
  // Synthetic hypothesis in the layout of a live wide OpenCode frame; baseline: STOPPED.
  const frame = (...body: string[]) => [
    '  ┃', '  ┃  Hold PR 692 for my operator 5433 gate; I release it myself.', '  ┃',
    '     + Thought: Holding for operator gate · 2.1s', ...body, ...composer,
  ].join('\n');
  const native: FleetTerminal = { handle: 'term_f0fc4804', title: 'OpenCode', worktreePath: workerPath,
    incarnationId: 'inc-689', branch: 'refs/heads/feat/689', status: 'running', agentIdentity: 'opencode' };
  const sweep = (screen: string) => runFleetSweep({ primary, terminals: [native], store: new MemoryPollingStore(),
    executor: fakeExecutor([native], { [native.handle]: screen }) })[0];

  it('keeps the own final park of a wide pane PARKED with its exact own observation', () => {
    const screen = frame('     PR #692 is green; merging needs the operator 5433 gate.', '     ' + gate);
    expect(lastFleetParkedLine(screen)).toBe(gate);
    expect(classifyFleetPane(screen, native.handle, new MemoryPollingStore())).toBe('PARKED');
    expect(sweep(screen)).toMatchObject({ state: 'PARKED', wait: gate, ownParkObservation: gate });
  });

  it('Issue #2949: a saved OpenCode screen with a wrapped border and footer stays PARKED', () => {
    const screen = readFileSync(new URL('./fixtures/b2-2942-opencode-footer-wrap-screen.txt', import.meta.url), 'utf8');
    expect(lastFleetParkedLine(screen)).toBe('PARKED on CI on bfcf9c94b20a52bbfbb4b597bf762ffea8b875d7');
    expect(classifyFleetPane(screen, native.handle, new MemoryPollingStore())).toBe('PARKED');
  });

  it('Issue #2955: a Claude Code recap paragraph after the completion banner is chrome, the park stays final', () => {
    const screen = readFileSync(new URL('./fixtures/ff2953-claude-recap-screen.txt', import.meta.url), 'utf8');
    expect(lastFleetParkedLine(screen)).toBe('PARKED on CI on 9f716ee2c6c771e0128850731252b1639ad2d8de');
  });

  it('Issue #2953: a saved OpenCode screen with an overwritten footer path stays PARKED', () => {
    const screen = readFileSync(new URL('./fixtures/ff2951-opencode-footer-overlap-screen.txt', import.meta.url), 'utf8');
    expect(lastFleetParkedLine(screen)).toBe('PARKED on CI on 0ef87924324e29dd33297e5685210a387e8d81fa');
  });

  // Issue #2958: the park is the last `PARKED on` line unless a denylisted line follows it.
  it.each([
    ['orch-claude-update-available-screen.txt', 'PARKED on CI on c33a1f88871b40edec82311347ca8c2cda630c15'],
    ['ff2953-claude-recap-screen.txt', 'PARKED on CI on 9f716ee2c6c771e0128850731252b1639ad2d8de'],
    ['ff2951-opencode-footer-overlap-screen.txt', 'PARKED on CI on 0ef87924324e29dd33297e5685210a387e8d81fa'],
  ])('Issue #2958: saved screen %s stays PARKED on its own park line', (name, park) => {
    const screen = readFileSync(new URL(`./fixtures/${name}`, import.meta.url), 'utf8');
    expect(lastFleetParkedLine(screen)).toBe(park);
    expect(ownPaneOutcome(screen).wait).toBe(park);
    expect(classifyFleetPane(screen, native.handle, new MemoryPollingStore())).toBe('PARKED');
    expect(sweep(screen)).toMatchObject({ state: 'PARKED', wait: park, ownParkObservation: park });
  });

  it.each([
    ['a Claude prompt with text', '❯ new instruction'],
    ['a `>` prompt with text', '> new instruction'],
    ['a User: line', 'User: new instruction'],
    ['a Claude bullet message', '● New work started.'],
    ['a tool line', '  Bash(git status)'],
    ['a running spinner', '⠋ Running tests'],
    ['an OpenCode gutter row', '  ┃  New instruction: rebase now.'],
  ])('Issue #2958: %s after the park supersedes it', (_name, later) => {
    const screen = ['● CI is running.', '  PARKED on CI on 0000000000000000000000000000000000000001', later].join('\n');
    expect(lastFleetParkedLine(screen)).toBeUndefined();
  });

  it('Issue #2958: an empty prompt glyph, rule and status rows after the park are ignored', () => {
    const park = 'PARKED on CI on 0000000000000000000000000000000000000001';
    const screen = ['● CI is running.', `  ${park}`, '✻ Sautéed for 9s · done 11:05 PM',
      '                      Update available · run mise upgrade claude', '─'.repeat(60), '❯', '─'.repeat(60),
      '  bypass permissions on (shift+tab to cycle)'].join('\n');
    expect(lastFleetParkedLine(screen)).toBe(park);
    expect(ownPaneOutcome(screen).wait).toBe(park);
  });

  it('a gutter message directly above the composer rows stays incoming and supersedes the park', () => {
    const lines = frame('     ' + gate).split('\n');
    const at = lines.findIndex((line) => line.includes('~/orca/workspaces'));
    lines.splice(at, 0, '  ┃  New instruction: rebase PR 692 now.');
    const screen = lines.join('\n');
    expect(sweep(screen)?.ownParkObservation).toBeUndefined();
    expect(sweep(screen)?.state).toBe('STOPPED');
  });

  it.each([
    ['padded incoming text', '  ┃' + ' '.repeat(24) + 'User: new instructions'],
    ['padded one-word incoming text', '  ┃' + ' '.repeat(24) + 'rebase-now'],
    ['padded incoming text in the composer column', '  ┃' + ' '.repeat(92) + 'User: new instructions'],
    ['a path-like row in the composer column', '  ┃' + ' '.repeat(92) + '/tmp/x:y'],
  ])('%s directly above the composer rows is not stripped and supersedes the park', (_name, row) => {
    const lines = frame('     ' + gate).split('\n');
    lines.splice(lines.findIndex((line) => line.includes('~/orca/workspaces')), 0, row);
    const screen = lines.join('\n');
    expect(lastFleetParkedLine(screen)).not.toBe(gate);
    expect(sweep(screen)?.ownParkObservation).toBeUndefined();
    expect(sweep(screen)?.state).toBe('STOPPED');
  });

  it('an unsent composer draft is not stripped as chrome', () => {
    const screen = frame('     ' + gate).replace('  ┃' + ' '.repeat(92) + '~/orca', '  ┃  approve merge' + ' '.repeat(77) + '~/orca');
    expect(lastFleetParkedLine(screen)).toBeUndefined();
    expect(sweep(screen)?.ownParkObservation).toBeUndefined();
  });

  it('a genuinely stopped wide pane stays STOPPED', () => {
    expect(sweep(frame('     Implementation complete; no step remains.'))?.state).toBe('STOPPED');
  });

  // Issue #2876: the last own PARKED line wins over a non-outcome tail.
  it('a composer that wraps the branch onto the model row stays chrome and the park wins', () => {
    const at = composer.findIndex((line) => line.includes('mgr-689:'));
    const wrapped = [...composer];
    wrapped.splice(at, 2, '  ┃' + ' '.repeat(92) + 'mgr-689:',
      '  ┃  Pack-Opk-00000000000000000000000000000689 · GPT-6 Luna OpenAI · medium'.padEnd(95) + 'feat/689-operator-gate');
    const screen = frame('     ' + gate).split('\n').slice(0, -composer.length).concat(wrapped).join('\n');
    expect(lastFleetParkedLine(screen)).toBe(gate);
    expect(classifyFleetPane(screen, native.handle, new MemoryPollingStore())).toBe('PARKED');
    expect(sweep(screen)).toMatchObject({ state: 'PARKED', wait: gate });
  });

  it.each([
    ['Claude completion banner', '✻ Cooked for 51s · done 11:01 AM'],
    ['Claude completion banner with minutes', '✻ Worked for 2m 3s'],
    ['OpenCode completion banner', '     ▣  Build · glm-5.3 · 2m 3s'],
  ])('a %s after the final park keeps it PARKED with the last park as reason', (_name, banner) => {
    const older = 'PARKED on CI on 0000000000000000000000000000000000000000';
    const screen = ['● CI started on the new head.', `  ${older}`, '● Review is running.', `  ${gate}`, banner].join('\n');
    expect(lastFleetParkedLine(screen)).toBe(gate);
    expect(ownPaneOutcome(screen).wait).toBe(gate);
    expect(classifyFleetPane(screen, native.handle, new MemoryPollingStore())).toBe('PARKED');
    expect(sweep(screen)).toMatchObject({ state: 'PARKED', wait: gate, ownParkObservation: gate });
    const unknown = 'PARKED on unknown-producer hold';
    expect(sweep(`  ${unknown}\n${banner}`)).toMatchObject({ state: 'PARKED', ownParkObservation: unknown });
  });

  it('a banner does not hide a new outcome or a missing park', () => {
    for (const screen of [
      [`  ${gate}`, 'Done: PR 692 merged.', '✻ Cooked for 51s · done 11:01 AM'].join('\n'),
      ['Implementation complete; no step remains.', '✻ Cooked for 51s · done 11:01 AM'].join('\n'),
    ]) {
      expect(lastFleetParkedLine(screen)).toBeUndefined();
      expect(classifyFleetPane(screen, native.handle, new MemoryPollingStore())).toBe('STOPPED');
    }
  });
});
