import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { createHash, randomUUID } from 'node:crypto';
import { Worker } from 'node:worker_threads';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import { withCrashRecoverableFileLock } from './journal-lock.ts';
import * as subprocess from '../kernel/subprocess.ts';
import { runProcess, runProcessSync } from '../kernel/subprocess.ts';
import { OrcaTaskRuntimeAdapter } from '../orca-runtime/task-adapter.ts';
import { OrcaRuntimeAdapter, openCodeControlFromCommand } from '../orca-runtime/adapter.ts';
import { lastFleetParkedLine, ownPaneOutcome } from '../fleet/fleet-sweep.ts';
import type { OrcaJsonResponse } from '../orca-runtime/native.ts';
import type { RuntimeAdapter, RuntimeWorker } from '../runtime/contracts.ts';
import { collectProcessCensus, type ProcIo } from '../worktree-lifecycle/operations.ts';
import { readTerminalGoneDispatch, runSupervisedWorkerStart, type SupervisedWorkerStartResult } from './supervised-worker-start.ts';
import { installManagerPushGuard, restoreManagerPushGuardForClaude, runPrePush } from './manager-push-guard.ts';
import {
  currentWorkerAssignment, currentWorkerAssignmentByDeliverable, publishCurrentWorkerAssignment, resolveWorkerAssignmentStorePath,
  acquireWorkerLaunchIntent, updateWorkerLaunchIntent, readWorkerAssignmentStore,
  retireCurrentWorkerAssignment,
  type BriefWorkerAssignment, type DelegatedIntegrationMarker, type WorkerAssignment, type WorkerAssignmentRecord,
} from '../lib/worker-assignment-store.ts';
import {
  createManagerTaskWithOrca, numberedLaunchIdentity, observeKeyedLaunchTasksWithOrca,
  observeRecoveredLaunchWithOrca, replayOwnedStartWithOrca, prepareOwnedExactRetryWithOrca, observeLaunchWorkspaceUnowned,
  createProductionLaunchDependencies,
  captureLaunchShells,
  cleanupLaunchShells,
  launchShellIsIdle,
  claudePaneProfileObserved,
  readManagerBriefTemplateFromDisk,
  parseLaunchAssistantCli,
  prepareWorktreeWithOrca,
  observeFreshManagerBaseWithOrca,
  observeAuthorPrWithOrca,
  observeWorktreeOwnersWithOrca,
  observeSelectedIssueAssignment,
  resolveExecutorProfile,
  resolveLiveExecutorProfile,
  finalizeOpenCodeExecutorProfile,
  parseOpenCodePrimaryProbeArgs,
  runOpenCodePrimaryProbe,
  runExistingOpenCodeResume,
  runSupervisedTaskLaunchAssistant,
  readTerminalAttachment,
  observeQuiescentRestoreCensus,
  LAUNCH_STARTUP_OBSERVATION_WINDOW_MS,
  CANONICAL_MERGE_LAUNCH_COMMAND,
  repoCanonicalKey,
  type DispatchObservation,
  type EdgeResult,
  type LaunchDependencies,
  type LaunchInput,
  type OpenCodeResumeDependencies,
  executorOverrideEnv,
  type TerminalAttachment,
} from './supervised-task-launch-assistant.ts';
import {
  buildExecutorCommand,
  buildOpenCodeAgentOverlay,
  openCodeAgentConfigFromInfo,
  withOpenCodeFleetBrowserDenies,
  buildProviderInvocation,
  catalogIdentityForProfile,
  openCodeAgentSemantics,
  openCodeFleetBrowserDenyRulesAreTerminal,
  openCodeLaunchHasFleetBrowserDenies,
  openCodeControlPort,
  EXECUTOR_FAMILY_DESCRIPTORS,
  profileNamesForTask,
  profileNamesForSmoke,
  pinnedProbeCommand,
  resolveSemanticExecutorProfile,
  withMergeExecutorProfileDefaults,
} from '../executor-profile-policy.ts';
import { executorProfileStorePath, overlayExecutorProfileEnv, readExecutorProfileStore } from '../executor-profile-store.ts';

// Synthetic /proc data shared by the census and the full not_sent retry.
// No native process, actual /proc read or filesystem permission assumption.
function foregroundPaneProcFixture(target: string, terminalId: string) {
  const procRoot = join(target, 'synthetic-proc');
  const shellPid = 101, childPid = 102;
  const kernelStat = (pid: number, ppid: number, pgrp: number, session: number,
    tty: number, tpgid: number, starttime: string) =>
    pid + ' (fixture) ' + ['S', ppid, pgrp, session, tty, tpgid, ...Array(13).fill(0), starttime, ...Array(30).fill(0)].join(' ');
  const shellStat = (overrides: Partial<{ ppid: number; pgrp: number; session: number; tty: number; tpgid: number; starttime: string }> = {}) => {
    const stat = { ppid: 1, pgrp: shellPid, session: shellPid, tty: 34817, tpgid: childPid, starttime: '100', ...overrides };
    return kernelStat(shellPid, stat.ppid, stat.pgrp, stat.session, stat.tty, stat.tpgid, stat.starttime);
  };
  const childStat = (overrides: Partial<{ ppid: number; pgrp: number; session: number; tty: number; tpgid: number; starttime: string }> = {}) => {
    const stat = { ppid: shellPid, pgrp: childPid, session: shellPid, tty: 34817, tpgid: childPid, starttime: '200', ...overrides };
    return kernelStat(childPid, stat.ppid, stat.pgrp, stat.session, stat.tty, stat.tpgid, stat.starttime);
  };
  const errno = (code: string) => Object.assign(new Error(code), { code });
  const files = new Map<string, string | Error>([
    ['101/stat', shellStat()], ['102/stat', childStat()],
    ['101/environ', 'ORCA_TERMINAL_HANDLE=' + terminalId + '\0'],
    ['102/environ', errno('EACCES')],
  ]);
  let deniedEnvironReads = 0;
  const read: ProcIo['readFileSync'] = (path) => {
    const key = path.match(/\/(\d+\/(?:stat|environ))$/u)?.[1];
    const value = key === undefined ? undefined : files.get(key);
    if (value instanceof Error) {
      if (key === '102/environ' && (value as NodeJS.ErrnoException).code === 'EACCES') deniedEnvironReads += 1;
      throw value;
    }
    if (value === undefined) throw errno('ENOENT');
    return value;
  };
  const io: ProcIo = {
    readdirSync: (path) => {
      if (path === '/proc') return ['101', '102'];
      if (path === '/proc/102/fd') throw errno('EACCES');
      throw new Error('unexpected synthetic readdir: ' + path);
    },
    readFileSync: read,
    readlinkSync: (path) => {
      if (path === '/proc/101/cwd') return realpathSync(target);
      if (path === '/proc/102/cwd') throw errno('EACCES');
      throw new Error('unexpected synthetic readlink: ' + path);
    },
  };
  return { procRoot, files, shellStat, childStat, read, errno,
    deniedEnvironReads: () => deniedEnvironReads,
    census: (path: string) => collectProcessCensus(path, io).processes };
}

describe('Issue #2754 AC5 serialized worktree restoration', () => {
  it('Issue #2810 filters foreign native rows before actual adapter identity normalization, retaining complete-list and target proof', async () => {
    const root = mkdtempSync(join(tmpdir(), 'opk-2810-native-census-'));
    const target = join(root, 'target');
    const foreign = join(root, 'foreign');
    mkdirSync(target);
    mkdirSync(foreign);
    const roster = join(root, 'roster.json');
    const executable = join(root, 'orca-fixture.mjs');
    writeFileSync(executable, `#!/usr/bin/env node\nimport { readFileSync } from 'node:fs';\nprocess.stdout.write(readFileSync(${JSON.stringify(roster)}, 'utf8'));\n`);
    chmodSync(executable, 0o755);
    const adapter = new OrcaTaskRuntimeAdapter({ executable });
    const foreignRows = [
      { handle: 'term-foreign', worktreePath: foreign },
      { handle: 'term-deleted', worktreePath: join(root, 'deleted') },
    ];
    const setRows = (terminals: readonly unknown[], metadata = { totalCount: terminals.length, truncated: false }) =>
      writeFileSync(roster, JSON.stringify({ ok: true, result: { terminals, ...metadata } }));
    try {
      setRows(foreignRows);
      expect(await observeQuiescentRestoreCensus(adapter, target, () => [], 'linux'))
        .toEqual({ status: 'ok', value: true });
      // Unscoped enumeration still validates every native identity, as before.
      expect(await adapter.listWorkersAsync()).toMatchObject({ status: 'unsupported', reason: 'runtime_worker_generation_missing' });
      setRows(foreignRows, { totalCount: 3, truncated: true });
      expect(await observeQuiescentRestoreCensus(adapter, target, () => [], 'linux'))
        .toMatchObject({ status: 'continue', cause: 'worktree_restore_terminals_incomplete', evidence: { reason: 'runtime_worker_list_incomplete' } });
      setRows([...foreignRows, { handle: 'term-target', worktreePath: target }]);
      expect(await observeQuiescentRestoreCensus(adapter, target, () => [], 'linux'))
        .toMatchObject({ status: 'continue', cause: 'worktree_restore_terminals_incomplete', evidence: { reason: 'runtime_worker_generation_missing' } });
      setRows([...foreignRows, { handle: 'term-target', worktreePath: target, incarnationId: 'target-generation' }]);
      expect(await observeQuiescentRestoreCensus(adapter, target, () => [], 'linux'))
        .toMatchObject({ status: 'continue', cause: 'worktree_restore_target_terminal_retained' });
      setRows([{ handle: 'unknown-path' }]);
      expect(await observeQuiescentRestoreCensus(adapter, target, () => [], 'linux'))
        .toMatchObject({ status: 'continue', cause: 'worktree_restore_terminals_incomplete', evidence: { reason: 'runtime_worker_workspace_unproven' } });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('requires complete native census and empty Linux process descendants; retained terminal fails even if exited', async () => {
    const root = mkdtempSync(join(tmpdir(), 'opk-2754-restore-'));
    const foreign = join(root, 'foreign');
    mkdirSync(foreign);
    const base = runtimeAdapter();
    const native = (workers: readonly RuntimeWorker[]): RuntimeAdapter => ({
      ...base, listWorkersAsync: async () => ({ status: 'ok', value: workers }),
    });
    const foreignWorker: RuntimeWorker = { ...worker, workspacePath: foreign };
    const atTarget: RuntimeWorker = { ...worker, workspacePath: root };
    try {
      const empty = await observeQuiescentRestoreCensus(native([]), root, () => [], 'linux');
      expect(empty).toEqual({ status: 'ok', value: true });
      const foreignOnly = await observeQuiescentRestoreCensus(native([foreignWorker]), root, () => [], 'linux');
      expect(foreignOnly.status).toBe('ok');
      const foreignInvalid = { ...foreignWorker, identity: { ...worker.identity, generation: '' } };
      const deleted = { ...foreignInvalid, workspacePath: join(root, 'deleted-foreign-worktree') };
      expect(await observeQuiescentRestoreCensus(native([foreignInvalid, deleted]), root, () => [], 'linux'))
        .toEqual({ status: 'ok', value: true });
      expect(await observeQuiescentRestoreCensus(native([{ ...foreignInvalid, workspacePath: root }]), root, () => [], 'linux'))
        .toMatchObject({ status: 'continue', cause: 'worktree_restore_terminal_identity_invalid' });
      const retained = await observeQuiescentRestoreCensus(native([atTarget]), root, () => [], 'linux');
      expect(retained).toMatchObject({ status: 'continue', cause: 'worktree_restore_target_terminal_retained' });
      const placement = { terminalId: atTarget.identity.id, terminalGeneration: atTarget.identity.generation };
      expect(await observeQuiescentRestoreCensus(native([atTarget]), root, () => [], 'linux', placement))
        .toEqual({ status: 'ok', value: true });
      expect(await observeQuiescentRestoreCensus(native([atTarget]), root, () => [], 'linux',
        { ...placement, terminalGeneration: 'stale' }))
        .toMatchObject({ status: 'continue', cause: 'worktree_restore_target_terminal_retained' });
      expect(await observeQuiescentRestoreCensus(native([atTarget, { ...atTarget, identity: { ...atTarget.identity, id: 'term-other' } }]),
        root, () => [], 'linux', placement))
        .toMatchObject({ status: 'continue', cause: 'worktree_restore_target_terminal_retained' });
      expect(await observeQuiescentRestoreCensus(native([atTarget]), root, () => [{ pid: 15 }], 'linux', placement, join(root, 'missing-proc')))
        .toMatchObject({ status: 'continue', cause: 'worktree_restore_target_process_retained' });
      const process = await observeQuiescentRestoreCensus(native([]), root,
        () => [{ pid: 15, ppid: 1, starttime: '1', cwd: root }], 'linux');
      expect(process).toMatchObject({ status: 'continue', cause: 'worktree_restore_target_process_retained' });
      const unreadable = await observeQuiescentRestoreCensus(native([]), root,
        () => { throw new Error('/proc unreadable'); }, 'linux');
      expect(unreadable).toMatchObject({ status: 'continue', cause: 'worktree_restore_process_census_unavailable' });
      const absent = await observeQuiescentRestoreCensus(base, root, () => [], 'linux');
      expect(absent).toMatchObject({ status: 'continue', cause: 'worktree_restore_census_unsupported' });
      const platform = await observeQuiescentRestoreCensus(native([]), root, () => [], 'win32');
      expect(platform).toMatchObject({ status: 'continue', cause: 'worktree_restore_census_unsupported' });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('Issue #2984 admits the EACCES foreground direct child selected via ppid by the real census', async () => {
    const root = mkdtempSync(join(tmpdir(), 'opk-2984-proc-evidence-'));
    const atTarget: RuntimeWorker = { ...worker, workspacePath: root };
    const placement = { terminalId: atTarget.identity.id, terminalGeneration: atTarget.identity.generation };
    const adapter: RuntimeAdapter = { ...runtimeAdapter(), listWorkersAsync: async () => ({ status: 'ok', value: [atTarget] }) };
    const fixture = foregroundPaneProcFixture(root, placement.terminalId);
    try {
      const rows = fixture.census(root);
      expect(rows).toEqual([
        { pid: 101, ppid: 1, starttime: '100', cwd: realpathSync(root) },
        { pid: 102, ppid: 101, starttime: '200', cwd: null, cwdDenied: true, fdDenied: true },
      ]);
      // This is the previously refused two-row topology: the child environ
      // read throws EACCES, but the kernel's foreground-parent proof is intact.
      expect(await observeQuiescentRestoreCensus(adapter, root, fixture.census, 'linux', placement,
        fixture.procRoot, fixture.read)).toEqual({ status: 'ok', value: true });
      expect(fixture.deniedEnvironReads()).toBe(1);
      fixture.files.set('102/environ', 'OTHER=fixture\0');
      expect(await observeQuiescentRestoreCensus(adapter, root, fixture.census, 'linux', placement,
        fixture.procRoot, fixture.read)).toEqual({ status: 'ok', value: true });
      fixture.files.set('102/environ', 'ORCA_TERMINAL_HANDLE=foreign\0');
      expect(await observeQuiescentRestoreCensus(adapter, root, fixture.census, 'linux', placement,
        fixture.procRoot, fixture.read)).toMatchObject({ status: 'continue',
          cause: 'worktree_restore_target_process_retained', evidence: { processCount: 1 } });
      fixture.files.set('102/environ', fixture.errno('EACCES'));
      expect(await observeQuiescentRestoreCensus({ ...adapter, listWorkersAsync: async () => ({
        status: 'ok', value: [atTarget, { ...atTarget, identity: { ...atTarget.identity, id: 'term-extra' } }],
      }) }, root, fixture.census, 'linux', placement, fixture.procRoot, fixture.read))
        .toMatchObject({ status: 'continue', cause: 'worktree_restore_target_terminal_retained' });
      expect(await observeQuiescentRestoreCensus(adapter, root, fixture.census, 'linux', undefined,
        fixture.procRoot, fixture.read)).toMatchObject({ status: 'continue', cause: 'worktree_restore_target_terminal_retained' });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each([
    'stale-child', 'reparented-child', 'unrelated-child', 'background-child', 'not-group-leader',
    'different-tty', 'no-tty', 'different-session', 'no-session', 'changed-parent-foreground',
    'conflicting-handle', 'duplicate-conflicting-handle', 'absent-parent-handle', 'conflicting-parent-handle',
    'unreadable-parent-environ', 'missing-parent-stat', 'malformed-child-stat', 'wrong-stat-pid',
    'malformed-parent-stat', 'missing-child-starttime', 'malformed-row-pid', 'missing-row-ppid',
    'parent-newer-than-child', 'missing-child-environ', 'child-stat-race', 'parent-stat-race',
  ] as const)('Issue #2984 refuses %s without stable exact ownership', async (scenario) => {
    const root = mkdtempSync(join(tmpdir(), 'opk-2984-refuse-'));
    const atTarget: RuntimeWorker = { ...worker, workspacePath: root };
    const placement = { terminalId: atTarget.identity.id, terminalGeneration: atTarget.identity.generation };
    const adapter: RuntimeAdapter = { ...runtimeAdapter(), listWorkersAsync: async () => ({ status: 'ok', value: [atTarget] }) };
    const fixture = foregroundPaneProcFixture(root, placement.terminalId);
    try {
      const child = fixture.census(root).find(row => row.pid === 102)!;
      expect(child).toMatchObject({ ppid: 101, starttime: '200', cwdDenied: true });
      let selected: unknown = child;
      switch (scenario) {
        case 'stale-child': fixture.files.set('102/stat', fixture.childStat({ starttime: '201' })); break;
        case 'reparented-child': fixture.files.set('102/stat', fixture.childStat({ ppid: 1 })); break;
        case 'unrelated-child':
          fixture.files.set('102/stat', fixture.childStat({ ppid: 77 }));
          selected = { ...child, ppid: 77 }; break;
        case 'background-child': fixture.files.set('102/stat', fixture.childStat({ tpgid: 101 })); break;
        case 'not-group-leader': fixture.files.set('102/stat', fixture.childStat({ pgrp: 101, tpgid: 101 })); break;
        case 'different-tty': fixture.files.set('102/stat', fixture.childStat({ tty: 34818 })); break;
        case 'no-tty':
          fixture.files.set('102/stat', fixture.childStat({ tty: 0 }));
          fixture.files.set('101/stat', fixture.shellStat({ tty: 0 })); break;
        case 'different-session': fixture.files.set('102/stat', fixture.childStat({ session: 103 })); break;
        case 'no-session': fixture.files.set('102/stat', fixture.childStat({ session: 0 })); break;
        case 'changed-parent-foreground': fixture.files.set('101/stat', fixture.shellStat({ tpgid: 101 })); break;
        case 'conflicting-handle': fixture.files.set('102/environ', 'ORCA_TERMINAL_HANDLE=foreign\0'); break;
        case 'duplicate-conflicting-handle': fixture.files.set('102/environ',
          'ORCA_TERMINAL_HANDLE=' + placement.terminalId + '\0ORCA_TERMINAL_HANDLE=foreign\0'); break;
        case 'absent-parent-handle': fixture.files.set('101/environ', 'OTHER=fixture\0'); break;
        case 'conflicting-parent-handle': fixture.files.set('101/environ', 'ORCA_TERMINAL_HANDLE=foreign\0'); break;
        case 'unreadable-parent-environ': fixture.files.set('101/environ', fixture.errno('EACCES')); break;
        case 'missing-parent-stat': fixture.files.delete('101/stat'); break;
        case 'malformed-child-stat': fixture.files.set('102/stat', '102 (fixture) S 101'); break;
        case 'wrong-stat-pid': fixture.files.set('102/stat', fixture.childStat().replace(/^102 /u, '999 ')); break;
        case 'malformed-parent-stat': fixture.files.set('101/stat', '101 (fixture) S'); break;
        case 'missing-child-starttime': selected = { ...child, starttime: undefined }; break;
        case 'malformed-row-pid': selected = { ...child, pid: '102' }; break;
        case 'missing-row-ppid': selected = { ...child, ppid: undefined }; break;
        case 'parent-newer-than-child': fixture.files.set('101/stat', fixture.shellStat({ starttime: '201' })); break;
        case 'missing-child-environ': fixture.files.delete('102/environ'); break;
      }
      const read: ProcIo['readFileSync'] = (path, encoding) => {
        const value = fixture.read(path, encoding);
        if (path.endsWith('/101/environ')) {
          if (scenario === 'child-stat-race') fixture.files.set('102/stat', fixture.childStat({ ppid: 1 }));
          if (scenario === 'parent-stat-race') fixture.files.set('101/stat', fixture.shellStat({ starttime: '101' }));
        }
        return value;
      };
      expect(await observeQuiescentRestoreCensus(adapter, root, () => [selected], 'linux', placement,
        fixture.procRoot, read)).toMatchObject({ status: 'continue',
          cause: 'worktree_restore_target_process_retained', evidence: { processCount: 1 } });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each(['same-task', 'new-task', 'failed-same-task'] as const)('Issue #2810 restoration admission before effects: %s', async (mode) => {
    const oldTask = mode === 'new-task' ? 'task-old' : 'task-1';
    const state = mode === 'same-task' ? 'abandoned' : 'failed';
    const prior: WorkerAssignment = {
      schema: 'orchestrator-pack/worker-assignment/v1',
      projectId: 'orchestrator-pack', repository: 'chetwerikoff/orchestrator-pack',
      issueNumber: 2754, taskId: oldTask, assignmentId: 'prior-assignment',
      generation: 1, kind: 'local', provider: 'orca', bindingKey: 'dispatch-old',
      role: 'orchestrator', createdAtUtc: '2026-11-02T00:00:00.000Z',
    };
    const observations: DispatchObservation[] = mode !== 'new-task'
      ? [{ kind: 'present', dispatchId: 'dispatch-old', status: state },
        { kind: 'present', dispatchId: 'dispatch-old', status: state }]
      : [{ kind: 'absent' }, { kind: 'present', dispatchId: 'dispatch-old', status: 'failed' },
        { kind: 'absent' }, { kind: 'present', dispatchId: 'dispatch-old', status: 'failed' }];
    let started = 0;
    let censuses = 0;
    let prepared = 0;
    let spawned = 0;
    const result = await runSupervisedTaskLaunchAssistant({ ...launchInput('manager'), issueNumber: 2754 }, {
      ...deps({ currentAssignment: prior, dispatch: observations,
        adapter: runtimeAdapter({ onSpawn: () => { spawned += 1; } }),
        onSupervised: () => { started += 1; } }),
      proveManagerTaskMembership: async (_runId, taskId) => ({ status: 'ok', value: { taskId } }),
      proveTerminalGone: async (assignment) => ({
        taskId: assignment.taskId, dispatchId: assignment.bindingKey,
        dispatchState: state, worktreeId: 'repo::exact-worktree', workerAbsent: true,
      }),
      resolveRestoreWorktree: async () => ({ status: 'ok', value: {
        id: 'repo::exact-worktree', path: '/tmp/exact-worktree',
      } }),
      observeRestoreQuiescence: async () => {
        censuses += 1;
        return { status: 'ok', value: true };
      },
      prepareWorktree: async () => { prepared += 1; return { status: 'ok', value: {
        id: 'repo::exact-worktree', selector: 'id:manager-worktree',
        path: '/tmp/exact-worktree', setupWitness: 'proven_reuse',
      } }; },
    });
    if (mode === 'failed-same-task') {
      expect(result).toMatchObject({ outcome: 'continue', stage: 'dispatch_admission_early',
        observedCause: 'worktree_restore_task_not_startable', nextAction: { kind: 'reconcile_dispatch' } });
      if (result.outcome !== 'continue') throw new Error('expected early refusal');
      expect(result.nextAction.note).toContain('new Task in the same Run run-1');
      expect(result.nextAction.note).toContain('--task <new Task>');
      expect(result.nextAction.note).toContain("--worktree 'id:manager-worktree'");
      expect([prepared, spawned, started, censuses]).toEqual([0, 0, 0, 0]);
      return;
    }
    expect(result.outcome).toBe('ready');
    expect(censuses).toBe(2);
    expect(started).toBe(1);
  });

  it.each([
    { mode: 'same-task', phase: 'early', state: 'done' },
    { mode: 'same-task', phase: 'early', state: 'completed' },
    { mode: 'same-task', phase: 'final', state: 'done' },
    { mode: 'same-task', phase: 'final', state: 'completed' },
    { mode: 'new-task', phase: 'early', state: 'done' },
    { mode: 'new-task', phase: 'early', state: 'completed' },
    { mode: 'new-task', phase: 'final', state: 'done' },
    { mode: 'new-task', phase: 'final', state: 'completed' },
  ] as const)(
    'refuses AC5 $mode restoration when predecessor is $state at $phase admission', async ({ mode, phase, state }) => {
      const oldTask = mode === 'same-task' ? 'task-1' : 'task-old';
      const prior: WorkerAssignment = {
        schema: 'orchestrator-pack/worker-assignment/v1',
        projectId: 'orchestrator-pack', repository: 'chetwerikoff/orchestrator-pack',
        issueNumber: 2754, taskId: oldTask, assignmentId: 'completed-predecessor',
        generation: 1, kind: 'local', provider: 'orca', bindingKey: 'dispatch-old',
        role: 'orchestrator', createdAtUtc: '2026-11-02T00:00:00.000Z',
      };
      const first = phase === 'early' ? state : 'abandoned';
      const old = (status: string): DispatchObservation =>
        ({ kind: 'present', dispatchId: 'dispatch-old', status });
      const observations: DispatchObservation[] = mode === 'same-task'
        ? [old(first), old(state)]
        : [{ kind: 'absent' }, old(first), { kind: 'absent' }, old(state)];
      let goneReads = 0;
      let spawned = 0;
      let started = 0;
      const result = await runSupervisedTaskLaunchAssistant({
        ...launchInput('manager'), issueNumber: 2754,
      }, {
        ...deps({
          currentAssignment: prior, dispatch: observations,
          adapter: runtimeAdapter({ onSpawn: () => { spawned += 1; } }),
          onSupervised: () => { started += 1; },
        }),
        proveManagerTaskMembership: async (_runId, taskId) => ({
          status: 'ok', value: { taskId },
        }),
        proveTerminalGone: async (assignment) => ({
          taskId: assignment.taskId, dispatchId: assignment.bindingKey,
          dispatchState: goneReads++ === 0 ? first : state,
          worktreeId: 'repo::exact-worktree', workerAbsent: true,
        }),
        resolveRestoreWorktree: async () => ({ status: 'ok', value: {
          id: 'repo::exact-worktree', path: '/tmp/exact-worktree',
        } }),
        observeRestoreQuiescence: async () => ({
          status: 'ok', value: true,
        }),
        prepareWorktree: async () => ({ status: 'ok', value: {
          id: 'repo::exact-worktree', selector: 'id:manager-worktree',
          path: '/tmp/exact-worktree', setupWitness: 'proven_reuse',
        } }),
      });
      expect(result).toMatchObject({
        outcome: 'continue',
        stage: phase === 'early' ? 'dispatch_admission_early' : 'dispatch_admission_final',
        observedCause: phase === 'early'
          ? 'worktree_restore_old_dispatch_unproven' : 'worktree_restore_final_identity_changed',
      });
      expect(spawned).toBe(0);
      expect(started).toBe(0);
    },
  );

  it.each(['appearance', 'disappearance', 'deleted-path'] as const)('Issue #2810 admits unrelated-terminal %s between censuses', async (churn) => {
    const root = mkdtempSync(join(tmpdir(), 'opk-2810-churn-'));
    const foreign = join(root, 'foreign');
    mkdirSync(foreign);
    const prior: WorkerAssignment = {
      schema: 'orchestrator-pack/worker-assignment/v1',
      projectId: 'orchestrator-pack', repository: 'chetwerikoff/orchestrator-pack',
      issueNumber: 2754, taskId: 'task-old', assignmentId: 'prior-assignment',
      generation: 1, kind: 'local', provider: 'orca', bindingKey: 'dispatch-old',
      role: 'orchestrator', createdAtUtc: '2026-11-02T00:00:00.000Z',
    };
    let census = 0;
    let spawned = 0;
    const result = await runSupervisedTaskLaunchAssistant({ ...launchInput('manager'), issueNumber: 2754 }, {
      ...deps({ currentAssignment: prior, adapter: runtimeAdapter({ worker: { ...worker, workspacePath: root },
        onSpawn: () => { spawned += 1; } }),
        dispatch: [{ kind: 'absent' }, { kind: 'present', dispatchId: 'dispatch-old', status: 'failed' },
          { kind: 'absent' }, { kind: 'present', dispatchId: 'dispatch-old', status: 'failed' }] }),
      proveManagerTaskMembership: async (_runId, taskId) => ({ status: 'ok', value: { taskId } }),
      proveTerminalGone: async (assignment) => ({
        taskId: assignment.taskId, dispatchId: assignment.bindingKey,
        dispatchState: 'failed', worktreeId: 'repo::exact-worktree', workerAbsent: true,
      }),
      resolveRestoreWorktree: async () => ({ status: 'ok', value: {
        id: 'repo::exact-worktree', path: root,
      } }),
      observeRestoreQuiescence: async () => {
        census += 1;
        const other = { ...worker, workspacePath: foreign };
        if (churn === 'deleted-path' && census === 2) rmSync(foreign, { recursive: true });
        const workers = churn === 'appearance' ? (census === 1 ? [] : [other])
          : churn === 'disappearance' ? (census === 1 ? [other] : []) : [other];
        return observeQuiescentRestoreCensus({ ...runtimeAdapter(),
          listWorkersAsync: async () => ({ status: 'ok', value: workers }),
        }, root, () => [], 'linux');
      },
      prepareWorktree: async () => ({ status: 'ok', value: {
        id: 'repo::exact-worktree', selector: 'id:manager-worktree',
        path: root, setupWitness: 'proven_reuse',
      } }),
    });
    rmSync(root, { recursive: true, force: true });
    expect(result).toMatchObject({ outcome: 'ready' });
    expect(census).toBe(2);
    expect(spawned).toBe(1);
  });
  it.each([
    ['target-terminal-retained', false],
    ['target-quiescent', true],
  ] as const)('retains B5 on refused Claude manager restore and retires it only before admitted spawn: %s', async (_case, stable) => {
    const prior: WorkerAssignment = {
      schema: 'orchestrator-pack/worker-assignment/v1',
      projectId: 'orchestrator-pack', repository: 'chetwerikoff/orchestrator-pack',
      issueNumber: 2754, taskId: 'task-1', assignmentId: 'claude-prior-assignment',
      generation: 1, kind: 'local', provider: 'orca', bindingKey: 'dispatch-old',
      role: 'orchestrator', createdAtUtc: '2026-11-02T00:00:00.000Z',
    };
    const events: string[] = [];
    let censuses = 0;
    const result = await runSupervisedTaskLaunchAssistant({
      ...launchInput('manager'), issueNumber: 2754,
      env: profileEnv({
        PACK_EXECUTOR_MANAGER_AGENT: 'claude',
        PACK_EXECUTOR_MANAGER_MODEL: 'claude-opus-5-5',
        PACK_EXECUTOR_MANAGER_EFFORT: 'medium',
      }),
    }, {
      ...deps({
        currentAssignment: prior,
        dispatch: [
          { kind: 'present', dispatchId: 'dispatch-old', status: 'abandoned' },
          { kind: 'present', dispatchId: 'dispatch-old', status: 'abandoned' },
        ],
        adapter: runtimeAdapter({ onSpawn: () => { events.push('native-spawn'); } }),
        onSupervised: () => { events.push('native-start'); },
      }),
      proveTerminalGone: async (assignment) => ({
        taskId: assignment.taskId, dispatchId: assignment.bindingKey,
        dispatchState: 'abandoned', worktreeId: 'repo::exact-worktree', workerAbsent: true,
      }),
      resolveRestoreWorktree: async () => ({ status: 'ok', value: {
        id: 'repo::exact-worktree', path: '/tmp/exact-worktree',
      } }),
      observeRestoreQuiescence: async () => {
        censuses += 1;
        return stable || censuses === 1 ? { status: 'ok', value: true }
          : { status: 'continue', cause: 'worktree_restore_target_terminal_retained', actor: 'operator',
            nextAction: { kind: 'reconcile_worktree_setup', note: 'quiesce the selected worktree' } };
      },
      prepareWorktree: async () => ({ status: 'ok', value: {
        id: 'repo::exact-worktree', selector: 'id:manager-worktree',
        path: '/tmp/exact-worktree', setupWitness: 'proven_reuse',
      } }),
      restoreClaudeManagerGuard: () => {
        events.push('guard-retired');
        return { status: 'ok', value: true };
      },
    });
    expect(censuses).toBe(2);
    if (!stable) {
      expect(result).toMatchObject({
        outcome: 'continue', stage: 'dispatch_admission_final',
        observedCause: 'worktree_restore_target_terminal_retained',
      });
      expect(events).toEqual([]);
    } else {
      // Claude's actual pane model/effort observation is separate from this
      // test; the fixture proves guard-retirement ordering, not native readiness.
      expect(events).toContain('guard-retired');
      expect(events.indexOf('guard-retired')).toBeLessThan(events.indexOf('native-spawn'));
    }
  });

});

describe('production manager Run observation command seam', () => {
  it.each([
    { name: 'bound coordinator', runId: 'run-1', run: { id: 'run-1', coordinator_handle: 'term-selected' }, bound: true, ok: true },
    { name: 'unbound caller with exact id', runId: 'run-1', run: { id: 'run-1', coordinator_handle: 'term-selected' }, bound: false, ok: true },
    { name: 'foreign coordinator', runId: 'run-1', run: { id: 'run-1', coordinator_handle: 'term-foreign' }, bound: true, ok: false },
    { name: 'unknown Run', runId: 'run-unknown', run: null, bound: true, ok: false },
    { name: 'missing Run id', runId: 'run-1', run: { coordinator_handle: 'term-selected' }, bound: true, ok: false },
    { name: 'mismatched Run id', runId: 'run-1', run: { id: 'run-other', coordinator_handle: 'term-selected' }, bound: true, ok: false },
    { name: 'missing coordinator', runId: 'run-1', run: { id: 'run-1' }, bound: true, ok: false },
    { name: 'missing selected caller', runId: 'run-1', run: { id: 'run-1', coordinator_handle: 'term-selected' }, bound: true, ok: false },
    { name: 'unreadable Run', runId: 'run-1', run: { id: 'run-1', coordinator_handle: 'term-selected' }, bound: true, ok: false },
    { name: 'no-id fallback', runId: '', run: { id: 'run-1', coordinator_handle: 'term-selected' }, bound: true, ok: true },
  ])('$name', async ({ name, runId, run, bound, ok }) => {
    const config = mkdtempSync(join(tmpdir(), 'manager-run-seam-'));
    const cards = join(config, 'orchestrator-pack', 'projects');
    mkdirSync(cards, { recursive: true });
    writeFileSync(join(cards, 'orchestrator-pack.json'), JSON.stringify({
      projectId: 'orchestrator-pack', repository: 'chetwerikoff/orchestrator-pack',
      primaryRoot: process.cwd(), defaultBranch: 'main', orcaWorkspacePattern: '.*',
      orchestratorTitlePattern: '.*', browserGpt: { projectUrl: 'https://example.test/project' },
    }));
    const commands: string[][] = [];
    const execute = vi.spyOn(subprocess, 'runProcess').mockImplementation(async (options) => {
      const argv = [options.command, ...(options.args ?? [])];
      commands.push(argv);
      const observed = argv.includes('run-current') && !bound ? null : run;
      const result = argv.includes('task-list')
        ? { runId, tasks: [{ id: 'task-1' }] } : { run: observed };
      return { outcome: 'exit', ok: name !== 'unreadable Run', exitCode: name === 'unreadable Run' ? 1 : 0, signal: null, stdout: JSON.stringify({ ok: true, result }), stderr: '', timedOut: false, cancelled: false };
    });
    try {
      const production = await createProductionLaunchDependencies({
        ...launchInput(), projectId: 'orchestrator-pack',
        env: { ...profileEnv(), XDG_CONFIG_HOME: config, ORCA_TERMINAL_HANDLE: name === 'missing selected caller' ? '' : 'term-selected' },
      });
      const result = await production.observeManagerRun(runId);
      expect(result.status).toBe(ok ? 'ok' : 'continue');
      if (ok) expect(result).toMatchObject({ status: 'ok', value: { runId: 'run-1' } });
      else expect(result).toMatchObject({ status: 'continue', cause: 'manager_run_observation_unavailable', nextAction: { kind: 'reconcile_manager_run', note: expect.any(String) } });
      expect(commands).toEqual([runId
        ? ['orca', 'orchestration', 'run-show', '--id', runId, '--full', '--json']
        : ['orca', 'orchestration', 'run-current', '--full', '--json']]);
      if (runId) {
        commands.length = 0;
        let artifacts = 0;
        const result = await runSupervisedTaskLaunchAssistant({ ...launchInput('manager'), runId }, {
          ...deps({ onWorktree: () => { artifacts += 1; }, onSupervised: () => { artifacts += 1; } }),
          observeManagerRun: production.observeManagerRun,
          proveManagerTaskMembership: production.proveManagerTaskMembership,
        });
        expect(result.outcome).toBe(ok ? 'ready' : 'continue');
        expect(artifacts).toBe(ok ? 2 : 0);
        if (!ok) expect(result).toMatchObject({ observedCause: 'manager_run_observation_unavailable', nextAction: { kind: 'reconcile_manager_run' } });
        expect(commands).toEqual([
          ['orca', 'orchestration', 'run-show', '--id', runId, '--full', '--json'],
          ...(ok ? [['orca', 'orchestration', 'task-list', '--run', runId, '--full', '--json']] : []),
        ]);
      }
    } finally { execute.mockRestore(); rmSync(config, { recursive: true, force: true }); }
  });
});

describe('Issue #2547 strict production GitHub origin preflight', () => {
  it.each([
    ['mixed-case SSH', 'git@GITHUB.COM:Chetwerikoff/AppliedIN.git', 'CHETWERIKOFF/AppliedIn', true],
    ['mixed-case HTTPS', 'https://GitHub.com/CHETWERIKOFF/appliedIN.git', 'chetwerikoff/AppliedIn', true],
    ['extra SSH segment', 'git@github.com:other/chetwerikoff/AppliedIn.git', 'chetwerikoff/AppliedIn', false],
    ['extra HTTPS segment', 'https://github.com/other/chetwerikoff/AppliedIn.git', 'chetwerikoff/AppliedIn', false],
    ['confusable HTTP scheme', 'httpſ://github.com/chetwerikoff/AppliedIn.git', 'chetwerikoff/AppliedIn', false],
    ['confusable SSH repository', 'git@github.com:chetwerikoff/Kepo.git', 'chetwerikoff/Kepo', false],
    ['confusable HTTPS repository', 'https://github.com/chetwerikoff/Kepo.git', 'chetwerikoff/Kepo', false],
    ['confusable card repository', 'git@github.com:chetwerikoff/Kepo.git', 'chetwerikoff/Kepo', false],
    ['empty segment', 'git@github.com:chetwerikoff//AppliedIn.git', 'chetwerikoff/AppliedIn', false],
    ['non-GitHub origin', 'git@example.com:chetwerikoff/AppliedIn.git', 'chetwerikoff/AppliedIn', false],
    ['wrong origin', 'git@github.com:other/AppliedIn.git', 'chetwerikoff/AppliedIn', false],
    ['invalid card', 'git@github.com:chetwerikoff/AppliedIn.git', 'other/chetwerikoff/AppliedIn', false],
  ] as const)('direct callback: %s', async (_name, remote, repository, matched) => {
    const config = mkdtempSync(join(tmpdir(), 'production-origin-'));
    const cards = join(config, 'orchestrator-pack', 'projects');
    mkdirSync(cards, { recursive: true });
    writeFileSync(join(cards, 'orchestrator-pack.json'), JSON.stringify({
      projectId: 'orchestrator-pack', repository: 'chetwerikoff/AppliedIn',
      primaryRoot: process.cwd(), defaultBranch: 'main', orcaWorkspacePattern: '.*',
      orchestratorTitlePattern: '.*', browserGpt: { projectUrl: 'https://example.test/project' },
    }));
    const commands: Array<{ argv: string[]; cwd: string | undefined }> = [];
    const mockSync = vi.spyOn(subprocess, 'runProcessSync').mockImplementation(() => ({
      outcome: 'exit', ok: true, exitCode: 0, signal: null,
      stdout: 'https://github.com/chetwerikoff/AppliedIn.git\n', stderr: '',
      timedOut: false, cancelled: false,
    }));
    const mock = vi.spyOn(subprocess, 'runProcess').mockImplementation(async (options) => {
      commands.push({ argv: [options.command, ...(options.args ?? [])], cwd: options.cwd });
      return {
        outcome: 'exit', ok: true, exitCode: 0, signal: null,
        stdout: remote + '\n', stderr: '', timedOut: false, cancelled: false,
      };
    });
    try {
      const production = await createProductionLaunchDependencies({
        ...launchInput(), projectId: 'orchestrator-pack', repository: 'chetwerikoff/AppliedIn',
        env: { ...profileEnv(), XDG_CONFIG_HOME: config },
      });
      const direct = await production.repositoryPreflight(repository);
      expect(direct.status).toBe(matched ? 'ok' : 'continue');
      if (!matched) expect(direct).toMatchObject({ cause: 'repository_preflight_mismatch' });
      expect(commands).toEqual([{ argv: ['git', 'remote', 'get-url', 'origin'], cwd: process.cwd() }]);
      if (matched) {
        commands.length = 0;
        const ordinary = await runSupervisedTaskLaunchAssistant({
          ...launchInput(), repository: 'CHETWERIKOFF/AppliedIn',
        }, { ...deps(), repositoryPreflight: production.repositoryPreflight });
        expect(ordinary.outcome).toBe('ready');
        expect(ordinary.resources.repository).toBe('chetwerikoff/appliedin');
        expect(commands).toEqual([{ argv: ['git', 'remote', 'get-url', 'origin'], cwd: process.cwd() }]);
      }
    } finally {
      mock.mockRestore();
      mockSync.mockRestore();
      rmSync(config, { recursive: true, force: true });
    }
  });

  it.each([
    ['git@GITHUB.COM:CHETWERIKOFF/AppliedIn.git', 'github.com/chetwerikoff/appliedin'],
    ['https://github.com/CHETWERIKOFF/AppliedIn.git', 'github.com/chetwerikoff/appliedin'],
    ['git@github.com:other/chetwerikoff/AppliedIn.git', ''],
    ['https://github.com/other/chetwerikoff/AppliedIn.git', ''],
    ['git@github.com:chetwerikoff//AppliedIn.git', ''],
    ['https://github.com//chetwerikoff/AppliedIn.git', ''],
    ['httpſ://github.com/chetwerikoff/AppliedIn.git', ''],
    ['git@github.com:chetwerikoff/Kepo.git', ''],
    ['https://github.com/chetwerikoff/Kepo.git', ''],
    ['git@elsewhere.example:chetwerikoff/AppliedIn.git', ''],
  ] as const)('normalizes only an exact GitHub owner/repo path: %s', (origin, expected) => {
    expect(repoCanonicalKey(origin)).toBe(expected);
  });
});

const MANAGER_PREAMBLE_FIXTURE = `# Manager launch preamble

Manager work may hand a correction to the firefighter role when required.
Do not classify an ordinary manager launch as firefighter work from the preamble alone.
`;
const FIREFIGHTER_PROMPT_FIXTURE = `# Firefighter universal
Firefighter rules.
`;
const OLDER_MANAGER_PREAMBLE_FIXTURE = `# Manager launch preamble

Older manager work rules differ from the current canonical body.
Older manager body remains ordinary unless the Issue title or delta says firefighter.
`;

const worker: RuntimeWorker = {
  identity: { runtime: 'orca', id: 'terminal-fresh', generation: 'pty-1' },
  workspacePath: '/tmp/exact-worktree',
  title: 'worker',
  provenance: 'internal',
};

function runtimeAdapter(input: {
  worker?: RuntimeWorker;
  liveness?: 'busy' | 'idle' | 'unknown' | 'gone';
  livenessSequence?: readonly ('busy' | 'idle' | 'unknown' | 'gone')[];
  livenessWorker?: RuntimeWorker['identity'];
  onSpawn?: () => void;
  onLiveness?: (observationWindowMs: number) => void;
  onLivenessSample?: (status: 'busy' | 'idle' | 'unknown' | 'gone') => void;
} = {}): RuntimeAdapter {
  const target = input.worker ?? worker;
  const fixedStatus = input.liveness ?? 'idle';
  const livenessSequence = [...(input.livenessSequence ?? [fixedStatus])];
  return {
    id: 'orca',
    readiness: () => ({ status: 'ok', value: { ready: true, workspacePath: target.workspacePath } }),
    listWorkers: () => ({ status: 'ok', value: [target] }),
    findWorkerById: () => ({ status: 'ok', value: target }),
    findWorker: () => ({ status: 'ok', value: target }),
    resolveAssignmentWorker: () => ({ status: 'ok', value: { kind: 'resolved', worker: target } }),
    spawnWorker: () => { input.onSpawn?.(); return { status: 'ok', value: target }; },
    dispatchInput: () => ({ status: 'dispatched' }),
    readBoundedOutput: () => ({ status: 'ok', value: {
      worker: target.identity,
      lines: [],
      observationToken: { opaque: 'token' },
      changed: false,
      terminalState: 'running',
    } }),
    liveness: ({ observationWindowMs }) => {
      input.onLiveness?.(observationWindowMs);
      let status = fixedStatus;
      for (const sample of livenessSequence) {
        status = sample;
        input.onLivenessSample?.(sample);
        if (sample !== 'busy') break;
      }
      return { status, worker: input.livenessWorker ?? target.identity };
    },
    stopWorker: () => ({ status: 'ok', value: { stopped: true } }),
  };
}

const FIXTURE_OPENCODE_BIN = '/opt/opencode/1.18.35/bin/opencode';
const FIXTURE_FORBIDDEN_OPEN_CODE_BASH = [
  ...[
    'bsk', '/bsk', '/*/bsk', '~?bsk', '~?*/bsk', 'env bsk',
    'codex', '/codex', '/*/codex', '~?codex', '~?*/codex', 'env codex',
    'agent-launch', '/agent-launch', '/*/agent-launch', '~?agent-launch', '~?*/agent-launch', 'env agent-launch',
  ].flatMap((pattern) => [pattern, `${pattern} *`]),
  '*codex*', '*agent-launch*', '*/bsk*',
];
const FIXTURE_FORBIDDEN_OPEN_CODE_PERMISSIONS = {
  bash: Object.fromEntries(FIXTURE_FORBIDDEN_OPEN_CODE_BASH.map((pattern) => [pattern, 'deny'])),
  codex: { '*': 'deny' },
  'agent-launch': { '*': 'deny' },
  skill: { 'browser-skill': 'deny' },
  read: { '*.env': 'deny', '*.env.*': 'deny' },
};

function profileEnv(overrides: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return {
    PACK_EXECUTOR_OPENCODE_BIN: FIXTURE_OPENCODE_BIN,
    PACK_EXECUTOR_MANAGER_AGENT: 'cursor-agent', PACK_EXECUTOR_MANAGER_MODEL: 'model', PACK_EXECUTOR_MANAGER_EFFORT: 'medium',
    PACK_EXECUTOR_T1_AGENT: 'cursor-agent', PACK_EXECUTOR_T1_MODEL: 'model', PACK_EXECUTOR_T1_EFFORT: 'medium',
    PACK_EXECUTOR_T2_AGENT: 'cursor-agent', PACK_EXECUTOR_T2_MODEL: 'model', PACK_EXECUTOR_T2_EFFORT: 'medium',
    PACK_EXECUTOR_T3_AGENT: 'cursor-agent', PACK_EXECUTOR_T3_MODEL: 'model', PACK_EXECUTOR_T3_EFFORT: 'medium',
    ...overrides,
  };
}

function opencodeProfileEnv(workClass: LaunchInput['workClass'] = 't2'): NodeJS.ProcessEnv {
  const prefix = workClass === 'manager' ? 'MANAGER' : workClass.toUpperCase();
  return profileEnv({
    [`PACK_EXECUTOR_${prefix}_AGENT`]: 'opencode',
    [`PACK_EXECUTOR_${prefix}_MODEL`]: 'fixture-opencode-model',
    [`PACK_EXECUTOR_${prefix}_EFFORT`]: 'fixture-opencode-effort',
  });
}

function readyStart(taskId: string): SupervisedWorkerStartResult {
  return {
    ok: true,
    reason: 'ready_and_assignment_bound',
    receipt: { taskId, dispatchId: 'dispatch-1', state: 'ready' },
    assignment: {
      schemaVersion: 2,
      assignmentId: 'assignment-1',
      generation: 1,
      projectId: 'orchestrator-pack',
      repository: 'chetwerikoff/orchestrator-pack',
      taskId,
      kind: 'local',
      provider: 'orca',
      bindingKey: 'dispatch-1',
      assignedAt: '2026-08-19T00:00:00.000Z',
    },
  } as unknown as SupervisedWorkerStartResult;
}

function deps(input: {
  adapter?: RuntimeAdapter;
  dispatch?: DispatchObservation[];
  onDispatch?: () => void;
  onWorktree?: () => void;
  managerRun?: EdgeResult<{ readonly runId: string; readonly coordinatorHandle?: string }>;
  managerMembership?: EdgeResult<{ readonly taskId: string }>;
  managerTemplate?: EdgeResult<string>;
  firefighterTemplate?: EdgeResult<string>;
  managerIssueTitle?: EdgeResult<string>;
  managerCreate?: EdgeResult<{ readonly taskId: string; readonly status: string }>;
  onManagerCreate?: (brief: string) => void;
  supervised?: SupervisedWorkerStartResult;
  onSupervised?: () => void;
  currentAssignment?: WorkerAssignment | null;
  proveTerminalGone?: LaunchDependencies['proveTerminalGone'];
  readTerminalAttachment?: LaunchDependencies['readTerminalAttachment'];
  clock?: number[];
} = {}): LaunchDependencies {
  const dispatch = [...(input.dispatch ?? [{ kind: 'absent' }, { kind: 'absent' }])];
  let clockIndex = 0;
  return {
    now: () => input.clock?.[clockIndex++] ?? clockIndex++,
    adapter: input.adapter ?? runtimeAdapter(),
    commandPreflight: () => ({ status: 'ok', value: true }),
    repositoryPreflight: async () => ({ status: 'ok', value: true }),
    installManagerPushGuard: () => ({ status: 'ok', value: true }),
    restoreClaudeManagerGuard: () => ({ status: 'ok', value: true }),
    resolveProfile: (workClass, env, startMode) => resolveExecutorProfile(workClass, env, startMode),
    observeManagerRun: async () => input.managerRun ?? ({ status: 'ok', value: { runId: 'run-1' } }),
    proveManagerTaskMembership: async () => input.managerMembership ?? ({ status: 'ok', value: { taskId: 'task-1' } }),
    readManagerBriefTemplate: async (name) => name === 'manager-preamble.md'
      ? input.managerTemplate ?? ({ status: 'ok', value: MANAGER_PREAMBLE_FIXTURE })
      : input.firefighterTemplate ?? ({ status: 'ok', value: FIREFIGHTER_PROMPT_FIXTURE }),
    readIssueTitle: async () => input.managerIssueTitle ?? ({ status: 'ok', value: 'ordinary issue' }),
    createManagerTask: async (_runId, brief) => {
      input.onManagerCreate?.(brief);
      return input.managerCreate ?? ({ status: 'ok', value: { taskId: 'task-created', status: 'ready' } });
    },
    observeFreshManagerBase: async () => ({ status: 'ok', value: null }),
    observeDispatch: async () => { input.onDispatch?.(); return { status: 'ok', value: dispatch.shift() ?? { kind: 'absent' } }; },
    readCurrentAssignment: () => input.currentAssignment ?? null,
    ...(input.proveTerminalGone ? { proveTerminalGone: input.proveTerminalGone } : {}),
    prepareWorktree: async () => { input.onWorktree?.(); return { status: 'ok', value: {
      id: 'repo::exact-worktree', selector: 'id:repo::exact-worktree', path: '/tmp/exact-worktree', setupWitness: 'same_invocation_complete',
    } }; },
    finalizeProfile: async (profile) => ({ status: 'ok', value: profile }),
    readTerminalAttachment: input.readTerminalAttachment ?? (async () => ({ status: 'attached' })),
    runSupervisedStart: async (start) => { input.onSupervised?.(); return input.supervised ?? readyStart(String(start.orcaArgs[1])); },
  };
}

function launchInput(workClass: LaunchInput['workClass'] = 't2'): LaunchInput {
  return {
    repository: 'chetwerikoff/orchestrator-pack', projectId: 'orchestrator-pack', workClass, issueNumber: 1479,
    taskId: 'task-1', env: profileEnv(), startMode: 'exact_terminal_worktree',
    ...(workClass === 'manager' ? { runId: 'run-1', defaultBranch: 'main', worktreeSelector: 'id:manager-worktree' } : { worktreeName: 'issue-1479' }),
  };
}

describe('Issue #2802 creation-owned idle shells', () => {
  it.each([['absent', false], ['running', false], ['absent', true]] as const)(
    'logs tails and closes only the pre-unit idle snapshot (%s setup receipt, close failure %s)', async (setupState, closeFailure) => {
    const fixture = freshRepoFixture({ setupState });
    const events: string[] = [];
    const shells = ['initial-shell'].map((handle) => ({ handle,
      incarnationId: `generation-${handle}`, worktreeId: 'repo::wt', worktreePath: '/tmp/wt', orphaned: false }));
    let lists = 0;
    let admissions = 0;
    const log = vi.spyOn(console, 'warn').mockImplementation((message) => { events.push(String(message)); });
    const execute: Parameters<typeof prepareWorktreeWithOrca>[1] = async (args, ...rest) => {
      const op = args.slice(0, 3).join(' ');
      if (op === 'orca terminal list') {
        lists += 1;
        return { ok: true, stdout: okEnvelope({ terminals: shells, truncated: false }) };
      }
      const handle = args[args.indexOf('--terminal') + 1]!;
      if (op === 'orca terminal show') return { ok: true,
        stdout: okEnvelope({ terminal: shells.find((shell) => shell.handle === handle) }) };
      if (op === 'orca terminal read') return { ok: true,
        stdout: okEnvelope({ terminal: { handle, tail: ['setup output, including failures'] } }) };
      if (op === 'orca terminal close') {
        events.push(`close:${handle}`);
        return { ok: !closeFailure, stdout: closeFailure ? '' : okEnvelope({}) };
      }
      return fixture.execute(args, ...rest);
    };
    try {
      const result = await runSupervisedTaskLaunchAssistant(launchInput(), {
        ...deps({ adapter: runtimeAdapter({ worker: { ...worker, workspacePath: '/tmp/wt' },
          onSpawn: () => { events.push('unit-start'); shells.push({ ...shells[0]!, handle: 'later-user-shell' }); } }),
        onSupervised: () => { events.push('assignment-bound'); } }),
        observeDispatch: async () => {
          if (++admissions === 2) {
            events.push('late-setup-created');
            shells.push({ ...shells[0]!, handle: 'setup-shell', incarnationId: 'generation-setup-shell' });
          }
          return { status: 'ok', value: { kind: 'absent' } };
        },
        prepareWorktree: (request) => prepareWorktreeWithOrca(request, execute),
        captureLaunchShells: (worktree) => captureLaunchShells(worktree, execute),
        cleanupLaunchShells: (worktree, unit) => cleanupLaunchShells(worktree, unit, execute, () => true),
      });
      expect(result).toMatchObject({ outcome: 'ready' });
      expect(lists).toBe(1);
      if (closeFailure) expect(events.filter((event) => event.includes('close failed:'))).toHaveLength(2);
      expect(events.filter((event) => event.startsWith('close:'))).toEqual(['close:initial-shell', 'close:setup-shell']);
      for (const handle of ['initial-shell', 'setup-shell']) {
        expect(events.indexOf('assignment-bound')).toBeLessThan(events.indexOf(`close:${handle}`));
        expect(events.findIndex((event) => event.includes(`${handle} tail:`))).toBeLessThan(events.indexOf(`close:${handle}`));
      }
    } finally { log.mockRestore(); }
  });

  it('closes nothing when setup explicitly fails', async () => {
    const fixture = freshRepoFixture({ setupState: 'running', waitExitCode: 1 });
    const cleanup = vi.fn();
    const result = await runSupervisedTaskLaunchAssistant(launchInput(), {
      ...deps(), prepareWorktree: (request) => prepareWorktreeWithOrca(request, fixture.execute),
      cleanupLaunchShells: cleanup,
    });
    expect(result).toMatchObject({ outcome: 'continue', observedCause: 'worktree_setup_wait_not_successful' });
    expect(cleanup).not.toHaveBeenCalled();
    expect(fixture.calls.some((call) => call.argv.slice(0, 3).join(' ') === 'orca terminal list')).toBe(false);
  });

  it.each(['proven_reuse', 'same_invocation_complete'] as const)('preserves reused, busy, replaced and unreadable terminals (%s)', async (setupWitness) => {
    const close = vi.fn();
    const log = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const prepared = { id: 'repo::wt', path: '/tmp/wt', selector: 'id:repo::wt', setupWitness,
      creationTerminals: ['busy', 'replaced', 'unreadable', 'unit'].map((handle) => ({ handle, incarnationId: 'original' })) };
    try {
      await cleanupLaunchShells(prepared, 'unit', async (args) => {
        const handle = args[args.indexOf('--terminal') + 1]!;
        if (args[2] === 'close') { close(handle); return { ok: true, stdout: okEnvelope({}) }; }
        return { ok: true, stdout: okEnvelope({ terminal: { handle, incarnationId: handle === 'replaced' ? 'new' : 'original',
          worktreeId: prepared.id, worktreePath: prepared.path, orphaned: false } }) };
      }, (handle) => handle !== 'busy');
      expect(close).not.toHaveBeenCalled();
      if (setupWitness === 'same_invocation_complete') expect(log).toHaveBeenCalledWith(
        '[launch-shell-cleanup] kept busy or unproven: busy');
      if (setupWitness === 'proven_reuse') {
        const census = vi.fn();
        expect(await captureLaunchShells(prepared, census)).toEqual([]);
        expect(census).not.toHaveBeenCalled();
      }
    } finally { log.mockRestore(); }
  });

  it('requires one identified shell with readable empty children, preserving live children and unknown processes', () => {
    const proc = mkdtempSync(join(tmpdir(), 'issue-2802-proc-'));
    const root = join(proc, '123');
    mkdirSync(join(root, 'task', '123'), { recursive: true });
    writeFileSync(join(root, 'comm'), 'bash\n');
    writeFileSync(join(root, 'environ'), 'OTHER=ignored\0ORCA_TERMINAL_HANDLE=owned\0');
    writeFileSync(join(root, 'task', '123', 'children'), '');
    try {
      expect(launchShellIsIdle('owned', proc)).toBe(true);
      expect(launchShellIsIdle('foreign', proc)).toBe(false);
      writeFileSync(join(root, 'task', '123', 'children'), '456 ');
      expect(launchShellIsIdle('owned', proc)).toBe(false);
      rmSync(join(root, 'task', '123', 'children'));
      expect(launchShellIsIdle('owned', proc)).toBe(false);
      writeFileSync(join(root, 'comm'), 'opencode\n');
      expect(launchShellIsIdle('owned', proc)).toBe(false);
    } finally { rmSync(proc, { recursive: true, force: true }); }
  });
});

describe('Issue #2788 explicit selected-project native command', () => {
  it.each(['orchestrator-pack', 'target-project'] as const)('delivers %s to the executable process for manager and worker commands', async (projectId) => {
    for (const workClass of ['manager', 't2'] as const) {
      let command = '';
      const nativeCalls: string[][] = [];
      const native = new OrcaRuntimeAdapter({ runJson: ((argv: readonly string[]) => {
        nativeCalls.push([...argv]);
        command = argv[argv.indexOf('--command') + 1] ?? '';
        return { ok: true, result: { terminal: { handle: worker.identity.id, incarnationId: worker.identity.generation } } };
      }) as never });
      const adapter: RuntimeAdapter = { ...runtimeAdapter(), spawnWorker: (input) => native.spawnWorker(input) };
      const result = await runSupervisedTaskLaunchAssistant({ ...launchInput(workClass), projectId,
        env: profileEnv({ OPK_PROJECT_ID: projectId }),
      }, deps({ adapter }));
      expect(result.outcome).toBe('ready');
      expect(command.startsWith(`OPK_PROJECT_ID='${projectId}' `)).toBe(true);
      expect(nativeCalls).toEqual([['terminal', 'create', '--worktree', worker.workspacePath,
        '--title', `opk-${workClass}-task-1`, '--command', command]]);
      // Execute the actual command, replacing only the selected executor with
      // a disposable process fixture; assignments/quoting remain byte-identical.
      const fixtureCommand = command.replace(/cursor-agent\b/u, `${process.execPath} -e 'process.stdout.write(process.env.OPK_PROJECT_ID)' --`);
      const processResult = await runProcess({ command: 'sh', args: ['-c', fixtureCommand],
        timeoutMs: 5_000, inheritParentEnv: false, allowEmptyStdout: false });
      expect(processResult.ok, processResult.stderr).toBe(true);
      expect(processResult.stdout).toBe(projectId);
    }
  });

  it.each([
    { projectId: undefined, inherited: '', cause: 'project_selection_required' },
    { projectId: 'target-project', inherited: 'orchestrator-pack', cause: 'project_selector_mismatch' },
    { projectId: "target'; touch /tmp/forbidden", inherited: '', cause: 'project_selection_invalid' },
  ])('refuses invalid or contradictory selection before native effects: $cause', async ({ projectId, inherited, cause }) => {
    const spawn = vi.fn();
    const start = vi.fn();
    const result = await runSupervisedTaskLaunchAssistant({ ...launchInput(), projectId,
      env: profileEnv({ OPK_PROJECT_ID: inherited }),
    }, deps({ adapter: runtimeAdapter({ onSpawn: spawn }), onSupervised: start }));
    expect(result).toMatchObject({ outcome: 'continue', observedCause: cause });
    expect(spawn).not.toHaveBeenCalled();
    expect(start).not.toHaveBeenCalled();
  });

  it('refuses existing-terminal reuse without native selected-project command proof', async () => {
    const start = vi.fn();
    const result = await runSupervisedTaskLaunchAssistant({ ...launchInput('manager'),
      existingTerminal: worker.identity.id,
    }, deps({ onSupervised: start }));
    expect(result).toMatchObject({ outcome: 'continue', observedCause: 'existing_terminal_project_unverified' });
    expect(start).not.toHaveBeenCalled();
  });

  it.each(['unchanged', 'model', 'baseline', 'missing-state', 'missing-agent', 'two-agents', 'late-command-drift'] as const)(
    'reproduces the first OpenCode terminal across fresh profile nonces: %s', async (change) => {
      let nativeCommand = '';
      let baselinePrompt = 'original baseline';
      let selectedModel = 'fixture-opencode-model';
      const selectedAgents: string[] = [];
      const spawn = vi.fn();
      const start = vi.fn();
      let observations = 0;
      const adapter: RuntimeAdapter = { ...runtimeAdapter(),
        spawnWorker: (input) => { nativeCommand = input.command; spawn(); return { status: 'ok', value: worker }; },
        observeComposerFamily: () => ({ status: 'known', family: 'opencode', provenance: 'orca-terminal-show',
          command: change === 'late-command-drift' && ++observations > 1 ? nativeCommand + ' --foreign' : nativeCommand }),
      };
      const execute: Parameters<typeof finalizeOpenCodeExecutorProfile>[2] = async (args, _timeout, env) => {
        if (args[2] === 'config') return { ok: true, stdout: '{"default_agent":"build"}', stderr: '' };
        if (args[2] === 'paths') return { ok: true, stdout: env?.XDG_STATE_HOME ?? '', stderr: '' };
        const baseline = { name: 'build', mode: 'primary', prompt: baselinePrompt, permission: [] };
        if (!env?.OPENCODE_CONFIG_CONTENT) return { ok: true, stdout: JSON.stringify(baseline), stderr: '' };
        const overlay = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
        const agent = overlay.agent[args[3]!];
        return { ok: true, stdout: JSON.stringify({ ...baseline, ...agent,
          model: { providerID: 'opencode', modelID: agent.model ?? selectedModel },
        }), stderr: '' };
      };
      const ready = readyStart('task-1');
      const dependencies: LaunchDependencies = { ...deps({ adapter, onSupervised: start,
        supervised: { ...ready, assignment: { ...ready.assignment!, issueNumber: 1479, role: 'orchestrator' },
          receipt: { ...ready.receipt!, effects: [{ kind: 'worktree', action: 'reused', id: 'repo::exact-worktree' }] },
        },
      }),
        resolveProfile: async (_workClass, _env, mode) => {
          const resolved = await resolveLiveExecutorProfile('manager', { ...opencodeProfileEnv('manager'),
            PACK_EXECUTOR_MANAGER_MODEL: selectedModel,
          }, mode, async (args) => {
            const probe = opencodeProbeResult(args);
            return { ...probe, stdout: probe.stdout.replaceAll('fixture-opencode-model', selectedModel) };
          });
          if (resolved.status === 'ok') selectedAgents.push(resolved.value.agentName!);
          return resolved;
        },
        finalizeProfile: (profile, path, session, dataRoot, ids) => finalizeOpenCodeExecutorProfile(
          profile, path, execute, () => true, session, dataRoot, ids),
      };
      const input = { ...launchInput('manager'), env: opencodeProfileEnv('manager') };
      expect((await runSupervisedTaskLaunchAssistant(input, dependencies)).outcome).toBe('ready');
      const originalCommand = nativeCommand;
      expect(originalCommand).toMatch(/XDG_STATE_HOME='[^']*\/opk-opencode-state-[a-f0-9-]{36}'/u);
      const oldAgent = openCodeControlFromCommand(originalCommand)?.agent;
      expect(oldAgent).toMatch(/^pack-opk-[a-f0-9]{32}$/u);
      if (change === 'model') selectedModel = 'changed-model';
      if (change === 'baseline') baselinePrompt = 'changed baseline';
      if (change === 'missing-state') nativeCommand = nativeCommand.replace(/ XDG_STATE_HOME='[^']*'/u, '');
      if (change === 'missing-agent') nativeCommand = nativeCommand.replaceAll(oldAgent!, 'unrecognized-agent');
      if (change === 'two-agents') nativeCommand = nativeCommand.replace(`--agent '${oldAgent}'`, `--agent 'pack-opk-${'a'.repeat(32)}'`);
      start.mockClear();
      const result = await runSupervisedTaskLaunchAssistant({ ...input, existingTerminal: worker.identity.id }, dependencies);
      expect(selectedAgents).toHaveLength(2);
      expect(selectedAgents[0]).not.toBe(selectedAgents[1]);
      expect(spawn).toHaveBeenCalledTimes(1);
      if (change === 'unchanged') {
        expect(result.outcome, JSON.stringify(result)).toBe('ready');
        expect(start).toHaveBeenCalledTimes(1);
        expect(nativeCommand).toBe(originalCommand);
      } else {
        expect(result).toMatchObject({ outcome: 'continue', observedCause: 'existing_terminal_generation_changed' });
        expect(start).not.toHaveBeenCalled();
      }
    },
  );
});

function okEnvelope(result: Record<string, unknown>): string {
  return JSON.stringify({ ok: true, result });
}

function repoListEnvelope(repos: readonly Record<string, unknown>[]): string {
  return okEnvelope({ repos });
}

const REGISTERED_ORCA_ROOT = '/tmp/orca-registered-checkout';

function registeredOrcaRepo(id = 'orca-repo-1', path = REGISTERED_ORCA_ROOT): Record<string, unknown> {
  return {
    id, path, kind: 'git', executionHostId: 'local',
    gitRemoteIdentity: { canonicalKey: 'github.com/upstream/unrelated' },
  };
}

function freshRepoFixture(input: {
  repos?: readonly Record<string, unknown>[];
  listOutput?: string;
  originByPath?: Readonly<Record<string, string>>;
  rootByPath?: Readonly<Record<string, string>>;
  failRoot?: boolean;
  failOrigin?: boolean;
  pruneOk?: boolean;
  gitInventory?: string;
  gitInventoryOk?: boolean;
  prunePreview?: string;
  prunePreviewOk?: boolean;
  setupState?: 'not_configured' | 'running' | 'absent';
  waitExitCode?: number;
  freshStatus?: string;
} = {}) {
  const calls: Array<{ argv: string[]; cwd: string | undefined }> = [];
  const execute = async (
    args: readonly string[], _timeoutMs?: number, _env?: Readonly<NodeJS.ProcessEnv>, cwd?: string,
  ) => {
    const argv = [...args];
    calls.push({ argv, cwd });
    const command = argv.join(' ');
    if (command === 'orca repo list --json') {
      return { ok: true, stdout: input.listOutput ?? repoListEnvelope(input.repos ?? [registeredOrcaRepo()]), stderr: '' };
    }
    if (command === 'git rev-parse --show-toplevel') {
      return {
        ok: !input.failRoot, stdout: (input.rootByPath?.[cwd ?? ''] ?? cwd ?? '') + '\n', stderr: '',
      };
    }
    if (command === 'git remote get-url origin') {
      return {
        ok: !input.failOrigin,
        stdout: (input.originByPath?.[cwd ?? ''] ?? 'git@github.com:chetwerikoff/orchestrator-pack.git') + '\n',
        stderr: '',
      };
    }
    if (command === 'git worktree list --porcelain') return {
      ok: input.gitInventoryOk !== false,
      stdout: input.gitInventory ?? [
        `worktree ${REGISTERED_ORCA_ROOT}`, `HEAD ${'1'.repeat(40)}`,
        'branch refs/heads/main', '',
      ].join('\n'),
      stderr: input.gitInventoryOk === false ? 'fixture: inventory unavailable' : '',
    };
    if (command === 'git worktree prune --dry-run --verbose --expire=now') return {
      ok: input.prunePreviewOk !== false, stdout: input.prunePreview ?? '', stderr: '',
    };
    if (command === 'git worktree prune --expire=now') return {
      ok: input.pruneOk !== false, stdout: '', stderr: input.pruneOk === false ? 'fixture: native prune failed' : '',
    };
    if (command === 'git status --porcelain=v1 --untracked-files=all') {
      return { ok: true, stdout: input.freshStatus ?? '', stderr: '' };
    }
    if (args[0] === 'orca' && args[1] === 'worktree' && args[2] === 'create') {
      const receipt = input.setupState === 'absent' ? {} : {
        setupReceipt: input.setupState === 'running'
          ? { requested: 'run', hookFound: true, state: 'running', terminalHandle: 'setup-term' }
          : { requested: 'run', hookFound: false, state: 'not_configured' },
      };
      return {
        ok: true, stdout: okEnvelope({ worktree: { id: 'repo::wt', path: '/tmp/wt' }, ...receipt }), stderr: '',
      };
    }
    if (args[0] === 'orca' && args[1] === 'terminal' && args[2] === 'wait') {
      return {
        ok: true,
        stdout: okEnvelope({ wait: {
          handle: 'setup-term', satisfied: true, status: 'exited', exitCode: input.waitExitCode ?? 0,
        } }), stderr: '',
      };
    }
    return { ok: false, stdout: '', stderr: 'unexpected command: ' + command };
  };
  return { execute, calls };
}

function managerReuseFixture(input: {
  worktreeId?: string;
  worktreePath?: string;
  head?: string;
  originMain?: string;
  branch?: string;
  remoteUrl?: string;
  status?: string;
  fetchOk?: boolean;
  originResolved?: boolean;
  ancestor?: boolean;
  mergeOk?: boolean;
  sharedBranch?: boolean;
  prOverrides?: Readonly<Record<string, unknown>>;
  noPr?: boolean;
  duplicatePr?: boolean;
  prListOk?: boolean;
  prViewOk?: boolean;
  prChanged?: boolean;
  taskMembership?: boolean;
  localHeadChanged?: boolean;
} = {}) {
  const worktreeId = input.worktreeId ?? 'repo::existing';
  const worktreePath = input.worktreePath ?? '/tmp/existing';
  const originMain = input.originMain ?? '2'.repeat(40);
  const branch = input.branch ?? 'manager-2024';
  let head = input.head ?? '1'.repeat(40);
  let mergeTransitions = 0;
  let headReads = 0;
  const prReads = new Map<number, number>();
  const firstPr: Record<string, unknown> = {
    number: 42,
    body: 'Closes #2430',
    state: 'OPEN',
    baseRefName: 'main',
    headRefName: branch,
    headRefOid: head,
    headRepository: { nameWithOwner: 'chetwerikoff/orchestrator-pack' },
    ...input.prOverrides,
  };
  const prs: Array<Record<string, unknown>> = input.noPr
    ? []
    : input.duplicatePr ? [firstPr, { ...firstPr, number: 43 }] : [firstPr];
  const calls: string[][] = [];
  const execute = async (
    args: readonly string[],
    _timeoutMs?: number,
    _env?: Readonly<NodeJS.ProcessEnv>,
    cwd?: string,
  ) => {
    calls.push([...args]);
    if (args[0] === 'orca') {
      if (args[2] === 'task-list') {
        return { ok: true, stdout: okEnvelope({
          runId: 'run-1',
          tasks: input.taskMembership === false ? [{ id: 'task-other' }] : [{ id: 'task-1' }],
        }), stderr: '' };
      }
      return { ok: true, stdout: okEnvelope({ worktree: { id: worktreeId, path: worktreePath } }), stderr: '' };
    }
    if (cwd !== worktreePath) return { ok: false, stdout: '', stderr: 'wrong cwd' };
    const command = args.join(' ');
    if (args[0] === 'gh' && args[1] === 'pr' && args[2] === 'list') {
      return {
        ok: input.prListOk !== false,
        stdout: JSON.stringify(prs.map((pr) => ({
          number: pr.number, baseRefName: pr.baseRefName, headRefName: pr.headRefName, headRefOid: pr.headRefOid,
        }))),
        stderr: '',
      };
    }
    if (args[0] === 'gh' && args[1] === 'pr' && args[2] === 'view') {
      const number = Number(args[3]);
      const count = (prReads.get(number) ?? 0) + 1;
      prReads.set(number, count);
      const pr = prs.find((candidate) => candidate.number === number);
      return {
        ok: input.prViewOk !== false && Boolean(pr),
        stdout: JSON.stringify(input.prChanged && count > 1 ? { ...pr, headRefOid: 'f'.repeat(40) } : pr),
        stderr: '',
      };
    }
    if (command === 'git symbolic-ref --quiet --short HEAD') {
      return { ok: true, stdout: branch + '\n', stderr: '' };
    }
    if (command === 'git rev-parse --show-toplevel') return { ok: true, stdout: `${worktreePath}\n`, stderr: '' };
    if (command === 'git remote get-url origin') {
      return {
        ok: true,
        stdout: `${input.remoteUrl ?? 'git@github.com:chetwerikoff/orchestrator-pack.git'}\n`,
        stderr: '',
      };
    }
    if (command === 'git worktree list --porcelain') {
      return {
        ok: true,
        stdout: [
          'worktree /tmp/primary',
          `HEAD ${originMain}`,
          'branch refs/heads/main',
          '',
          `worktree ${worktreePath}`,
          `HEAD ${head}`,
          `branch refs/heads/${branch}`,
          ...(input.sharedBranch ? ['', 'worktree /tmp/sibling', `HEAD ${head}`, `branch refs/heads/${branch}`] : []),
          '',
        ].join('\n'),
        stderr: '',
      };
    }
    if (command === 'git fetch --no-tags origin main:refs/remotes/origin/main') {
      return { ok: input.fetchOk !== false, stdout: '', stderr: input.fetchOk === false ? 'fetch failed' : '' };
    }
    if (command === 'git rev-parse --verify refs/remotes/origin/main^{commit}') {
      return input.originResolved === false
        ? { ok: false, stdout: '', stderr: 'origin/main unresolved' }
        : { ok: true, stdout: `${originMain}\n`, stderr: '' };
    }
    if (command === 'git status --porcelain=v1 --untracked-files=all') {
      return { ok: true, stdout: input.status ?? '', stderr: '' };
    }
    if (command === 'git rev-parse --verify HEAD^{commit}') {
      headReads += 1;
      return { ok: true, stdout: (input.localHeadChanged && headReads > 1 ? 'f'.repeat(40) : head) + '\n', stderr: '' };
    }
    if (args[0] === 'git' && args[1] === 'merge-base' && args[2] === '--is-ancestor'
      && args[4] === originMain) {
      return { ok: input.ancestor !== false, stdout: '', stderr: input.ancestor === false ? 'not ancestor' : '' };
    }
    if (args[0] === 'git' && args[1] === 'merge' && args[2] === '--ff-only' && args[3] === originMain) {
      if (input.mergeOk === false) return { ok: false, stdout: '', stderr: 'merge failed' };
      if (head !== originMain) {
        head = originMain;
        mergeTransitions += 1;
      }
      return { ok: true, stdout: '', stderr: '' };
    }
    return { ok: false, stdout: '', stderr: `unexpected command: ${command}` };
  };
  return {
    execute,
    calls,
    head: () => head,
    mergeTransitions: () => mergeTransitions,
    originMain,
    worktreeId,
    worktreePath,
  };
}

function opencodeProbeResult(args: readonly string[], variant = true): { ok: boolean; stdout: string; stderr: string } {
  if (args[0] === FIXTURE_OPENCODE_BIN) return opencodeProbeResult(['opencode', ...args.slice(1)], variant);
  if (args[0] === 'opencode' && args[1] === 'models' && args.includes('--verbose')) {
    return {
      ok: true,
      stdout: [
        'fixture-opencode-model',
        '{',
        '  "variants": {',
        '    "fixture-opencode-effort": { "reasoningEffort": "fixture" }',
        '  }',
        '}',
        '',
      ].join('\n'),
      stderr: '',
    };
  }
  if (args[0] === 'opencode' && args[1] === 'models') return { ok: true, stdout: 'fixture-opencode-model\n', stderr: '' };
  if (args[0] === 'opencode' && args[1] === 'debug' && args[2] === 'agent') {
    if (!variant) return { ok: true, stdout: JSON.stringify({ model: { providerID: 'opencode', modelID: 'fixture-opencode-model' } }), stderr: '' };
    return { ok: true, stdout: JSON.stringify({ model: { providerID: 'opencode', modelID: 'fixture-opencode-model' }, variant: 'fixture-opencode-effort' }), stderr: '' };
  }
  if (args[0] === 'opencode' && args.includes('--help')) {
    return { ok: true, stdout: '', stderr: 'Usage: opencode --agent AGENT\n' };
  }
  if (args[0] === 'orca' || args[0] === 'opencode') return { ok: true, stdout: 'supported help surface\n', stderr: '' };
  if (args[0] === process.execPath) return { ok: true, stdout: '', stderr: '' };
  return { ok: false, stdout: '', stderr: '' };
}

describe('Class A AC3 transient route and effort retry', () => {
  it.each(['route', 'effort', 'contextual', 'persistent-route', 'persistent-effort'] as const)(
    'reobserves the same pinned OpenCode selection before the next effect: %s', async (mode) => {
      const effects: string[] = [];
      const calls: string[][] = [];
      let attempted = 0;
      const observe: Parameters<typeof resolveLiveExecutorProfile>[3] = async (args) => {
        calls.push([...args]);
        if ((mode === 'route' || mode === 'persistent-route') && args.includes('--help')) {
          if (++attempted === 1 || mode === 'persistent-route') return { ok: false, stdout: '', stderr: 'temporary probe failure' };
        }
        if ((mode === 'effort' || mode === 'persistent-effort') && args[1] === 'models') {
          if (++attempted === 1 || mode === 'persistent-effort') return {
            ok: true, stdout: 'fixture-opencode-model\n{"variants":{"other-effort":{}}}', stderr: '',
          };
        }
        return opencodeProbeResult(args);
      };
      const contextualCalls: string[][] = [];
      const contextual: Parameters<typeof finalizeOpenCodeExecutorProfile>[2] = async (args, _timeout, env) => {
        contextualCalls.push([...args]);
        if (args[2] === 'config') {
          if (mode === 'contextual' && ++attempted === 1) return { ok: false, stdout: '', stderr: 'temporary context probe failure' };
          return { ok: true, stdout: '{"default_agent":"build"}', stderr: '' };
        }
        if (args[2] === 'paths') return { ok: true, stdout: env?.XDG_STATE_HOME ?? '', stderr: '' };
        const baseline = { name: 'build', mode: 'primary', prompt: 'original baseline', permission: [] };
        if (!env?.OPENCODE_CONFIG_CONTENT) return { ok: true, stdout: JSON.stringify(baseline), stderr: '' };
        const overlay = JSON.parse(env.OPENCODE_CONFIG_CONTENT);
        const agent = overlay.agent[args[3]!];
        return { ok: true, stdout: JSON.stringify({ ...baseline, ...agent,
          model: { providerID: 'opencode', modelID: agent.model ?? 'fixture-opencode-model' },
        }), stderr: '' };
      };
      const result = await runSupervisedTaskLaunchAssistant({
        ...launchInput('t2'), env: opencodeProfileEnv('t2'),
      }, {
        ...deps({
          onWorktree: () => { effects.push('worktree'); },
          adapter: runtimeAdapter({ onSpawn: () => { effects.push('terminal'); } }),
          onSupervised: () => { effects.push('start'); },
        }),
        resolveProfile: (role, env, startMode) => resolveLiveExecutorProfile(role, env, startMode, observe, true),
        finalizeProfile: (profile, path, session, dataRoot, ids) => finalizeOpenCodeExecutorProfile(
          profile, path, contextual, () => true, session, dataRoot, ids, true),
      });
      expect(attempted).toBe(2);
      if (mode.startsWith('persistent')) {
        expect(result).toMatchObject({ outcome: 'continue',
          observedCause: mode === 'persistent-route' ? 'executor_route_unavailable' : 'executor_effort_channel_unavailable' });
        expect(effects).toEqual([]);
        expect(contextualCalls).toEqual([]);
      } else {
        expect(result.outcome, JSON.stringify(result)).toBe('ready');
        expect(effects).toEqual(['worktree', 'terminal', 'start']);
      }
      expect(calls.filter((args) => args[0] !== process.execPath).every((args) => args[0] === FIXTURE_OPENCODE_BIN)).toBe(true);
      if (mode === 'contextual') expect(contextualCalls.slice(0, 2)).toEqual([
        [FIXTURE_OPENCODE_BIN, 'debug', 'config'], [FIXTURE_OPENCODE_BIN, 'debug', 'config'],
      ]);
      else {
        const repeated = calls.filter((args) => mode.includes('route') ? args.includes('--help') : args[1] === 'models');
        expect(repeated).toHaveLength(2);
        expect(repeated[0]).toEqual(repeated[1]);
      }
    });
});

describe('Issue #2810 recoverable launch refusals', () => {
  it.each([
    ['transient omission', 'transient', 'ready', undefined, 2],
    ['persistent omission', 'missing', 'continue', 'executor_profile_model_unavailable', 2],
    ['unsupported effort', 'effort', 'continue', 'executor_effort_channel_unavailable', 1],
    ['malformed catalog', 'malformed', 'continue', 'executor_profile_catalog_malformed', 1],
    ['catalog command failure', 'failure', 'continue', 'executor_profile_applicability_unproven', 1],
  ] as const)('uses one verbose catalog snapshot: %s', async (_name, mode, outcome, cause, reads) => {
    let catalogs = 0;
    const effects: string[] = [];
    const calls: string[][] = [];
    const result = await runSupervisedTaskLaunchAssistant({ ...launchInput('manager'), env: opencodeProfileEnv('manager') }, {
      ...deps({
        onManagerCreate: () => { effects.push('task'); },
        onWorktree: () => { effects.push('worktree'); },
        adapter: runtimeAdapter({ onSpawn: () => { effects.push('terminal'); } }),
        onSupervised: () => { effects.push('start'); },
      }),
      resolveProfile: (workClass, env, startMode) => resolveLiveExecutorProfile(workClass, env, startMode, async (args) => {
        calls.push([...args]);
        if (args[1] === 'models' && args.includes('--verbose')) {
          catalogs += 1;
          if (mode === 'failure') return { ok: false, stdout: '', stderr: 'catalog failed' };
          if (mode === 'malformed') return { ok: true, stdout: 'fixture-opencode-model\n{ malformed', stderr: '' };
          if (mode === 'missing' || (mode === 'transient' && catalogs === 1)) {
            return { ok: true, stdout: 'other-model\n{"variants":{"medium":{}}}', stderr: '' };
          }
          if (mode === 'effort') return { ok: true, stdout: 'fixture-opencode-model\n{"variants":{"other-effort":{}}}', stderr: '' };
        }
        return opencodeProbeResult(args);
      }),
    });
    expect(result.outcome).toBe(outcome);
    expect(catalogs).toBe(reads);
    expect(calls.filter((args) => args[1] === 'models').every((args) => args.includes('--verbose'))).toBe(true);
    if (result.outcome === 'continue') {
      expect(result.observedCause).toBe(cause);
      expect(result.nextAction.note).toContain('Rerun the same launch command once');
      expect(result.nextAction.note).toContain('opencode models --verbose');
      expect(effects).toEqual([]);
    } else expect(effects).toEqual(['worktree', 'terminal', 'start']);
  });

  it.each(['manager', 't2', 'merge'] as const)('task_not_startable names the terminal and new Task, never retries: %s', async (workClass) => {
    const input = { ...launchInput(workClass), env: opencodeProfileEnv(workClass),
      ...(workClass === 'merge' ? { issueNumber: undefined, primaryRoot: '/tmp/exact-worktree',
        worktreeName: undefined, worktreeSelector: 'path:/tmp/exact-worktree' } : {}),
    };
    const result = await runSupervisedTaskLaunchAssistant(input, {
      ...deps({
      supervised: { ok: false, reason: 'supervised_start_envelope_error', errorCode: 'task_not_startable',
        errorMessage: 'Task is failed', recovery: { requestId: 'request-not-startable' } },
      }),
      resolveProfile: (role, env, mode) => resolveLiveExecutorProfile(role, env, mode, async (args) => opencodeProbeResult(args)),
    });
    expect(result).toMatchObject({ outcome: 'continue', stage: 'supervised_start',
      evidence: { errorCode: 'task_not_startable', requestId: 'request-not-startable' },
      nextAction: { kind: 'reconcile_dispatch', command: `orca terminal close --terminal '${worker.identity.id}' --json` } });
    if (result.outcome !== 'continue') throw new Error('expected native refusal');
    expect(result.nextAction.note).toContain('new startable Task in the same Run');
    expect(JSON.stringify(result.nextAction)).not.toContain('--retry-request');
    expect(result.nextAction.note).not.toContain('continue the existing Task');
  });
});

describe('Issue #2646 OpenCode merge on primary and mandatory browser overlay', () => {

  it('#2762 uses a distinct default merge profile with a medium OpenCode variant and fleet browser denies', () => {
    const names = profileNamesForTask('merge');
    expect(names).toEqual(['PACK_EXECUTOR_MERGE_AGENT', 'PACK_EXECUTOR_MERGE_MODEL', 'PACK_EXECUTOR_MERGE_EFFORT']);
    const resolved = resolveSemanticExecutorProfile({
      surface: 'task', names, env: withMergeExecutorProfileDefaults(profileEnv()),
    });
    if (!resolved.ok) throw new Error('default merge profile must resolve');
    expect(resolved.profile).toMatchObject({
      family: 'opencode', model: 'openai/gpt-6-luna', effort: 'medium',
    });
    const invocation = buildExecutorCommand(resolved.profile);
    expect(invocation.command).toContain('opencode --hostname 127.0.0.1');
    expect(invocation.command).not.toContain('worker-start --agent opencode');
    expect(invocation.command.match(/OPENCODE_CONFIG_CONTENT=/gu)).toHaveLength(1);
    expect(openCodeLaunchHasFleetBrowserDenies(invocation)).toBe(true);
    const config = JSON.parse(invocation.inlineConfigJson ?? '{}') as {
      permission: unknown;
      agent: Record<string, { model?: string; variant?: string; permission: unknown }>;
    };
    expect(config.agent[invocation.agentName!]).toMatchObject({
      model: 'openai/gpt-6-luna', variant: 'medium', permission: config.permission,
    });
    for (const permission of [config.permission, config.agent[invocation.agentName!]!.permission,
      config.agent.general!.permission, config.agent.explore!.permission]) {
      expect(openCodeFleetBrowserDenyRulesAreTerminal(permission)).toBe(true);
    }
  });

  it('#2737 honors explicit merge profile overrides instead of reading manager keys', async () => {
    const env = withMergeExecutorProfileDefaults(profileEnv({
      PACK_EXECUTOR_MERGE_MODEL: 'fixture-opencode-model',
      PACK_EXECUTOR_MERGE_EFFORT: 'fixture-opencode-effort',
    }));
    const resolved = resolveSemanticExecutorProfile({
      surface: 'task', names: profileNamesForTask('merge'), env,
    });
    expect(resolved).toMatchObject({ ok: true, profile: {
      family: 'opencode', model: 'fixture-opencode-model', effort: 'fixture-opencode-effort',
    } });
    const admitted = await resolveLiveExecutorProfile('merge', env, 'exact_terminal_worktree',
      async (args) => opencodeProbeResult(args));
    expect(admitted).toMatchObject({ status: 'ok', value: {
      family: 'opencode', route: 'exact_terminal_worktree',
      names: ['PACK_EXECUTOR_MERGE_AGENT', 'PACK_EXECUTOR_MERGE_MODEL', 'PACK_EXECUTOR_MERGE_EFFORT'],
    } });
    if (admitted.status !== 'ok') throw new Error('overridden merge profile must admit');
    const config = JSON.parse(admitted.value.inlineConfigJson ?? '{}') as {
      agent: Record<string, { model?: string; variant?: string }>;
    };
    expect(config.agent[admitted.value.agentName!]).toMatchObject({
      model: 'fixture-opencode-model', variant: 'fixture-opencode-effort',
    });
    const blankEffort = resolveSemanticExecutorProfile({
      surface: 'task', names: profileNamesForTask('merge'),
      env: withMergeExecutorProfileDefaults({ PACK_EXECUTOR_MERGE_EFFORT: '' }),
    });
    expect(blankEffort).toMatchObject({
      ok: false, code: 'executor_profile_missing', variables: ['PACK_EXECUTOR_MERGE_EFFORT'],
    });
  });

  const primary = '/tmp/issue-2646-selected-primary';
  const delegated: DelegatedIntegrationMarker = {
    prNumber: 2647, expectedHeadSha: 'a'.repeat(40),
    predecessorAssignmentId: 'assignment-predecessor-2646', predecessorGeneration: 1,
  };
  const predecessor: WorkerAssignment = {
    schema: 'orchestrator-pack/worker-assignment/v1',
    projectId: 'orchestrator-pack', repository: 'chetwerikoff/orchestrator-pack',
    issueNumber: 2646, taskId: 'task-1',
    assignmentId: delegated.predecessorAssignmentId, generation: delegated.predecessorGeneration,
    kind: 'local', provider: 'orca', bindingKey: 'dispatch-predecessor',
    createdAtUtc: '2026-10-18T00:00:00.000Z', role: 'worker',
  };
  const mergeInput = (overrides: Partial<LaunchInput> = {}): LaunchInput => ({
    ...launchInput('t2'), workClass: 'merge', issueNumber: 2646,
    worktreeName: undefined, primaryRoot: primary, worktreeSelector: `path:${primary}`,
    delegatedIntegration: delegated, env: opencodeProfileEnv('merge'), ...overrides,
  });
  const mergeReadyStart = (taskId: string): SupervisedWorkerStartResult => {
    const result = readyStart(taskId);
    if (!result.assignment) throw new Error('missing test assignment');
    return { ...result, assignment: {
      ...result.assignment, issueNumber: 2646, role: 'worker', delegatedIntegration: delegated,
    } };
  };


  function lunaMergeProbe(args: readonly string[]): { ok: boolean; stdout: string; stderr: string } {
    if (args[0] === FIXTURE_OPENCODE_BIN) return lunaMergeProbe(['opencode', ...args.slice(1)]);
    if (args[0] === 'opencode' && args[1] === 'models') {
      return { ok: true, stdout: args.includes('--verbose')
        ? 'openai/gpt-6-luna\n{"variants":{"medium":{"reasoningEffort":"medium"},"high":{"reasoningEffort":"high"}}}\n'
        : 'openai/gpt-6-luna\n', stderr: '' };
    }
    if (args[0] === 'opencode' && args[1] === 'debug' && args[2] === 'agent') {
      return { ok: true, stdout: JSON.stringify({
        model: { providerID: 'openai', modelID: 'gpt-6-luna' }, variant: 'medium',
      }), stderr: '' };
    }
    return opencodeProbeResult(args);
  }

  it.each([undefined, 'смерж 2794', 'мерж 2794 без ревью'])(
    '#2805 one-command --pr carries instruction %s into the created Task on primary', async (mergeInstruction) => {
    const prNumber = 2794;
    const headSha = 'c'.repeat(40);
    const packRoot = '/opt/orchestrator-pack';
    const selected = mergeInput({
      prNumber, taskId: undefined, delegatedIntegration: undefined, issueNumber: undefined,
      projectId: 'orchestrator-pack', packRoot, defaultBranch: 'main', env: profileEnv(),
      ...(mergeInstruction !== undefined ? { mergeInstruction, mergeWaiverLine: 'Review waiver authorized by order A.' } : {}),
    });
    const seen: { readonly specs: string[]; readonly tasks: string[]; readonly spawns: string[]; readonly starts: string[] } = {
      specs: [], tasks: [], spawns: [], starts: [],
    };
    const ownWorker: RuntimeWorker = { ...worker, workspacePath: primary };
    const adapter: RuntimeAdapter = {
      ...runtimeAdapter({ worker: ownWorker }),
      spawnWorker: ({ title, workspace }) => {
        seen.spawns.push(`${title}:${workspace}`);
        return { status: 'ok', value: ownWorker };
      },
    };
    const readMergePr = vi.fn(async (repository: string, number: number) => {
      expect(repository).toBe('chetwerikoff/orchestrator-pack');
      expect(number).toBe(prNumber);
      return { status: 'ok' as const, value: {
        number: prNumber, state: 'open' as const,
        baseRepository: repository, baseRef: 'main', headSha,
      } };
    });
    const result = await runSupervisedTaskLaunchAssistant(selected, {
      ...deps({ adapter, managerRun: { status: 'ok', value: { runId: 'run-current', coordinatorHandle: 'orch-project' } } }),
      readMergePr,
      createManagerTask: async (runId, spec) => {
        seen.tasks.push(runId);
        seen.specs.push(spec);
        return { status: 'ok', value: { taskId: 'task-2794', status: 'ready' } };
      },
      resolveProfile: (workClass, env, startMode) => resolveLiveExecutorProfile(
        workClass, env, startMode, async (args) => lunaMergeProbe(args),
      ),
      prepareWorktree: async (request) => {
        expect(request).toMatchObject({
          repository: 'chetwerikoff/orchestrator-pack', taskId: 'task-2794',
          primaryReuseRoot: primary, worktreeSelector: `path:${primary}`,
        });
        return { status: 'ok', value: {
          id: 'repo::primary', selector: 'id:repo::primary', path: primary, setupWitness: 'proven_reuse',
        } };
      },
      runSupervisedStart: async (start) => {
        seen.starts.push(String(start.orcaArgs[1]));
        expect(start.orcaArgs).toEqual([
          '--task', 'task-2794', '--terminal', 'terminal-fresh', '--worktree', 'id:repo::primary',
        ]);
        return readyStart('task-2794');
      },
    });
    expect(result).toMatchObject({
      outcome: 'ready', resources: { taskId: 'task-2794', runId: 'run-current',
        dispatchId: 'dispatch-1', worktreePath: primary },
    });
    expect(readMergePr).toHaveBeenCalledTimes(1);
    expect(seen.tasks).toEqual(['run-current']);
    expect(seen.spawns).toEqual([`opk-t2-merge-task-2794:${primary}`]);
    expect(seen.starts).toEqual(['task-2794']);
    expect(seen.specs).toHaveLength(1);
    const lines = seen.specs[0]!.split('\n');
    expect(lines[0]).toBe(
      `Read and execute /opt/orchestrator-pack/.cursor/skills/merge-with-local-adoption/SKILL.md for PR 2794: «${mergeInstruction ?? 'смерж 2794'}», orchestrator-issued Task mode`,
    );
    if (mergeInstruction !== undefined) expect(lines[1]).toBe('Review waiver authorized by order A.');
    const projectLine = lines[mergeInstruction !== undefined ? 2 : 1];
    expect(projectLine).toContain('OPK_PROJECT_ID=orchestrator-pack; --project orchestrator-pack');
    expect(projectLine).toContain(`primary checkout ${primary}`);
    expect(projectLine).toContain('put /opt/orchestrator-pack/scripts first on PATH; repository chetwerikoff/orchestrator-pack');
    for (const required of [headSha, 'Merge only this head; on drift, report to the coordinator',
      'No Chrome', 'No bsk', 'GNU timeout accepts seconds', 'ADOPTION_STARTED_AT_UTC',
      'ORCH_HANDLE=orch-project', 'orca terminal send --terminal', 'merge-2794 done: <state>, primary at <sha>']) {
      expect(seen.specs[0]).toContain(required);
    }
  });


  it.each(['failed', 'abandoned'] as const)(
    '#2794 --pr ready -> terminal closed -> retained %s Dispatch -> same --task starts a fresh terminal', async (state) => {
      const taskId = 'task-2794-relaunch';
      const oldDispatch = 'dispatch-1';
      const scratch = mkdtempSync(join(tmpdir(), 'opk-2794-relaunch-'));
      const file = join(scratch, 'assignments.json');
      const oldTerminal: RuntimeWorker = { ...worker, identity: {
        runtime: 'orca', id: 'terminal-old', generation: 'pty-old',
      }, workspacePath: primary };
      const freshTerminal: RuntimeWorker = { ...worker, identity: {
        runtime: 'orca', id: 'terminal-new', generation: 'pty-new',
      }, workspacePath: primary };
      const spawns: Array<{ title: string; workspace: string | undefined; recovery: unknown }> = [];
      const nativeReads: string[][] = [];
      const lookups: string[] = [];
      let creates = 0;
      let starts = 0;
      const adapter: RuntimeAdapter = {
        ...runtimeAdapter({ worker: oldTerminal }),
        spawnWorker: (request) => {
          const recovery = (request as typeof request & { readonly terminalGoneRecovery?: unknown }).terminalGoneRecovery;
          spawns.push({ title: request.title, workspace: request.workspace, recovery });
          return { status: 'ok', value: spawns.length === 1 ? oldTerminal : freshTerminal };
        },
        liveness: ({ worker: identity }) => ({ status: 'idle', worker: identity }),
      };
      const inspect = async (argv: readonly string[]) => {
        nativeReads.push([...argv]);
        if (argv[0] === 'orchestration' && argv[1] === 'dispatch-show') return {
          ok: true, stdout: okEnvelope({ dispatch: { id: oldDispatch, status: state } }), stderr: '',
        };
        if (argv[0] === 'orchestration' && argv[1] === 'worker-show') return {
          ok: true, stdout: okEnvelope({
            dispatch: { id: oldDispatch, status: state },
            worker: { agent_terminal_handle: oldTerminal.identity.id, worktree_id: 'repo::primary' },
            terminal: null, observation: { exactWorker: false, status: 'missing' },
          }), stderr: '',
        };
        return { ok: false, stdout: '', stderr: 'unexpected native observation' };
      };
      const selected = mergeInput({
        prNumber: 2794, taskId: undefined, issueNumber: undefined,
        delegatedIntegration: undefined, projectId: 'orchestrator-pack',
        packRoot: '/opt/orchestrator-pack', defaultBranch: 'main', env: profileEnv(),
      });
      const observations: DispatchObservation[] = [
        { kind: 'absent' }, { kind: 'absent' },
        { kind: 'present', dispatchId: oldDispatch, status: state },
        { kind: 'present', dispatchId: oldDispatch, status: state },
      ];
      const launchDeps: LaunchDependencies = {
        ...deps({ adapter, dispatch: observations,
          managerRun: { status: 'ok', value: { runId: 'run-current', coordinatorHandle: 'orch-project' } } }),
        readMergePr: async (repository, number) => ({ status: 'ok', value: {
          number, state: 'open', baseRepository: repository, baseRef: 'main', headSha: 'c'.repeat(40),
        } }),
        createManagerTask: async () => {
          creates += 1;
          return { status: 'ok', value: { taskId, status: 'ready' } };
        },
        readUnnumberedAssignment: (task, dispatch) => {
          lookups.push([task, dispatch].join(':'));
          return currentWorkerAssignmentByDeliverable(file, task, dispatch);
        },
        proveTerminalGone: (assignment) => readTerminalGoneDispatch(assignment, inspect),
        resolveProfile: (workClass, env, mode) =>
          resolveLiveExecutorProfile(workClass, env, mode, async (args) => lunaMergeProbe(args)),
        prepareWorktree: async () => ({ status: 'ok', value: {
          id: 'repo::primary', selector: 'id:repo::primary',
          path: primary, setupWitness: 'proven_reuse',
        } }),
        runSupervisedStart: async () => {
          starts += 1;
          const ready = readyStart(taskId);
          if (!ready.receipt || !ready.assignment) throw new Error('missing synthetic receipt');
          const dispatchId = starts === 1 ? oldDispatch : 'dispatch-new';
          return { ...ready,
            receipt: { ...ready.receipt, dispatchId },
            assignment: { ...ready.assignment, bindingKey: dispatchId },
          };
        },
      };
      try {
        const first = await runSupervisedTaskLaunchAssistant(selected, launchDeps);
        expect(first).toMatchObject({ outcome: 'ready', resources: {
          taskId, dispatchId: oldDispatch, terminal: oldTerminal.identity,
        } });
        const published = await publishCurrentWorkerAssignment({
          file, projectId: 'orchestrator-pack', repository: 'chetwerikoff/orchestrator-pack',
          taskId, kind: 'local', provider: 'orca', bindingKey: oldDispatch, role: 'worker',
        });
        if (!published.ok) throw new Error(published.reason);
        expect(published.assignment.issueNumber).toBeUndefined();
        const resume = parseLaunchAssistantCli([
          '--project', 'orchestrator-pack', '--repository', 'chetwerikoff/orchestrator-pack',
          '--work-class', 'merge', '--task', taskId, '--worktree', 'path:' + primary,
        ], profileEnv(), () => ({
          projectId: 'orchestrator-pack', repository: 'chetwerikoff/orchestrator-pack',
          primaryRoot: primary, defaultBranch: 'main',
        } as ReturnType<typeof import('../lib/target-context.ts').resolveTargetContext>));
        const second = await runSupervisedTaskLaunchAssistant({ ...resume, env: profileEnv() }, launchDeps);
        expect(second).toMatchObject({ outcome: 'ready', resources: {
          taskId, dispatchId: 'dispatch-new', terminal: freshTerminal.identity,
        } });
        expect(creates).toBe(1);
        expect(starts).toBe(2);
        expect(spawns).toHaveLength(2);
        expect(spawns[0]!.recovery).toBeUndefined();
        expect(spawns[1]).toMatchObject({ title: 'opk-t2-merge-' + taskId, workspace: primary,
          recovery: { assignment: { taskId, bindingKey: oldDispatch }, worktreeId: 'repo::primary' },
        });
        expect(lookups).toEqual([taskId + ':' + oldDispatch, taskId + ':' + oldDispatch]);
        expect(nativeReads.map((args) => args[1])).toEqual([
          'dispatch-show', 'worker-show', 'dispatch-show', 'worker-show',
        ]);
      } finally {
        rmSync(scratch, { recursive: true, force: true });
      }
    },
  );

  it.each([
    ['live Dispatch', 'dispatched', 'correct', false],
    ['completed Dispatch', 'completed', 'correct', false],
    ['foreign Dispatch', 'failed', 'foreign', false],
    ['unknown native witness', 'failed', 'correct', false],
    ['gone witness withdrawn at final admission', 'failed', 'correct', true],
  ] as const)('#2794 refuses %s on issue-less --task without spawning', async (label, status, owner, withdrawAtFinal) => {
    const taskId = 'task-2794-existing';
    const assignment: BriefWorkerAssignment = {
      schema: 'orchestrator-pack/worker-assignment/v1', projectId: 'orchestrator-pack',
      repository: 'chetwerikoff/orchestrator-pack', taskId,
      assignmentId: 'assignment-old', generation: 1, kind: 'local',
      provider: 'orca', bindingKey: owner === 'foreign' ? 'dispatch-foreign' : 'dispatch-old',
      role: 'worker', createdAtUtc: '2026-11-06T00:00:00.000Z',
    };
    const dispatch: DispatchObservation = { kind: 'present', dispatchId: 'dispatch-old', status };
    let goneReads = 0;
    let spawns = 0;
    const adapter: RuntimeAdapter = {
      ...runtimeAdapter(), spawnWorker: () => {
        spawns += 1;
        return { status: 'ok', value: worker };
      },
    };
    const result = await runSupervisedTaskLaunchAssistant(mergeInput({
      taskId, issueNumber: undefined, delegatedIntegration: undefined,
      projectId: 'orchestrator-pack', env: profileEnv(),
    }), {
      ...deps({ adapter, dispatch: [dispatch, dispatch] }),
      readUnnumberedAssignment: () => assignment,
      proveTerminalGone: async () => {
        goneReads += 1;
        return label === 'unknown native witness' || (withdrawAtFinal && goneReads === 2)
          ? null : {
            taskId, dispatchId: 'dispatch-old', dispatchState: 'failed',
            worktreeId: 'repo::primary', workerAbsent: true,
          };
      },
      resolveProfile: (workClass, env, mode) =>
        resolveLiveExecutorProfile(workClass, env, mode, async (args) => lunaMergeProbe(args)),
      prepareWorktree: async () => ({ status: 'ok', value: {
        id: 'repo::primary', selector: 'id:repo::primary',
        path: primary, setupWitness: 'proven_reuse',
      } }),
    });
    expect(result).toMatchObject({
      outcome: 'continue',
      stage: withdrawAtFinal ? 'dispatch_admission_final' : 'dispatch_admission_early',
      observedCause: 'fresh_dispatch_not_absent',
    });
    expect(spawns).toBe(0);
    expect(goneReads).toBe(withdrawAtFinal ? 2 : label === 'unknown native witness' ? 1 : 0);
  });

  it.each([
    ['worktree preparation', 'prepare', 'worktree_prepare', 'reconcile_worktree_setup'],
    ['OpenCode finalization', 'finalize', 'worktree_prepare', 'reconcile_worktree_setup'],
    ['terminal spawn', 'spawn', 'terminal_prepare', 'remediate_terminal'],
    ['non-busy liveness', 'liveness', 'terminal_prepare', 'remediate_terminal'],
    ['uncertain supervised start', 'start', 'supervised_start', 'reconcile_dispatch'],
  ] as const)('#2794 post-create %s returns same-Task --task continuation, not --pr', async (_label, mode, stage, action) => {
    const taskId = 'task-2794-postcreate';
    let creates = 0;
    const ownWorker: RuntimeWorker = { ...worker, workspacePath: primary };
    const adapter: RuntimeAdapter = {
      ...runtimeAdapter({ worker: ownWorker, liveness: mode === 'liveness' ? 'unknown' : 'idle' }),
      spawnWorker: () => mode === 'spawn'
        ? { status: 'failed', operation: 'spawn_worker', reason: 'native_unavailable' }
        : { status: 'ok', value: ownWorker },
    };
    const selected = mergeInput({
      prNumber: 2794, taskId: undefined, issueNumber: undefined,
      delegatedIntegration: undefined, projectId: 'orchestrator-pack',
      packRoot: '/opt/orchestrator-pack', defaultBranch: 'main', env: profileEnv(),
    });
    const result = await runSupervisedTaskLaunchAssistant(selected, {
      ...deps({ adapter }),
      observeManagerRun: async () => ({
        status: 'ok', value: { runId: 'run-current', coordinatorHandle: 'orch-project' },
      }),
      readMergePr: async (repository, number) => ({ status: 'ok', value: {
        number, state: 'open', baseRepository: repository,
        baseRef: 'main', headSha: 'b'.repeat(40),
      } }),
      createManagerTask: async () => {
        creates += 1;
        return { status: 'ok', value: { taskId, status: 'ready' } };
      },
      resolveProfile: (workClass, env, selectedMode) =>
        resolveLiveExecutorProfile(workClass, env, selectedMode, async (args) => lunaMergeProbe(args)),
      prepareWorktree: async () => mode === 'prepare'
        ? { status: 'continue', cause: 'fixture_worktree_unavailable', actor: 'provider',
          nextAction: { kind: 'reconcile_worktree_setup', note: 'reconcile selected primary worktree' } }
        : { status: 'ok', value: {
          id: 'repo::primary', selector: 'id:repo::primary', path: primary, setupWitness: 'proven_reuse',
        } },
      finalizeProfile: async (profile) => mode === 'finalize'
        ? { status: 'continue', cause: 'fixture_opencode_finalize_unavailable', actor: 'provider',
          nextAction: { kind: 'reconcile_worktree_setup', note: 'reconcile OpenCode finalization' } }
        : { status: 'ok', value: profile },
      runSupervisedStart: async () => mode === 'start'
        ? { ok: false, reason: 'provider_outcome_unknown' } as SupervisedWorkerStartResult
        : readyStart(taskId),
    });
    expect(creates).toBe(1);
    expect(result).toMatchObject({ outcome: 'continue', stage, resources: { taskId },
      nextAction: { kind: action } });
    if (result.outcome !== 'continue') throw new Error('expected a post-create refusal');
    const command = [
      'node --experimental-strip-types scripts/pr2-foundation/supervised-task-launch-assistant.ts',
      "--project 'orchestrator-pack' --repository 'chetwerikoff/orchestrator-pack'",
      "--work-class merge --task 'task-2794-postcreate'",
      "--worktree 'path:" + primary + "'",
    ].join(' ');
    expect(result.nextAction.command).toBe(command);
    expect(result.nextAction.note).toContain(command);
    expect(result.nextAction.note).toContain('never rerun --pr');
    if (mode === 'start') {
      expect(result.nextAction.note).toContain('dispatch-show and worker-show');
      expect(result.nextAction.note).toContain('reconciling the exact Dispatch/start outcome');
    }
  });

  it('#2794 refuses a mismatched PR/base before creating any Orca Task or terminal', async () => {
    let creates = 0;
    let spawns = 0;
    const selected = mergeInput({
      prNumber: 2794, taskId: undefined, issueNumber: undefined,
      delegatedIntegration: undefined, projectId: 'orchestrator-pack',
      packRoot: '/opt/orchestrator-pack', defaultBranch: 'main', env: profileEnv(),
    });
    const result = await runSupervisedTaskLaunchAssistant(selected, {
      ...deps({ managerRun: { status: 'ok', value: { runId: 'run-current', coordinatorHandle: 'orch-project' } } }),
      readMergePr: async () => ({ status: 'ok', value: {
        number: 2794, state: 'open', baseRepository: 'other/repo',
        baseRef: 'main', headSha: 'a'.repeat(40),
      } }),
      createManagerTask: async () => { creates += 1; throw new Error('must not create'); },
      resolveProfile: (workClass, env, mode) => resolveLiveExecutorProfile(
        workClass, env, mode, async (args) => lunaMergeProbe(args),
      ),
      adapter: { ...runtimeAdapter(), spawnWorker: () => {
        spawns += 1; throw new Error('must not spawn');
      } },
    });
    expect(result).toMatchObject({ outcome: 'continue', stage: 'manager_task',
      observedCause: 'merge_pr_binding_mismatch' });
    expect(creates).toBe(0);
    expect(spawns).toBe(0);
  });

  it.each([undefined, 2739])('#2739 launches Task-mode merge on primary with default Luna medium, optional Issue %s', async (issueNumber) => {
    const input = mergeInput({ issueNumber, delegatedIntegration: undefined, env: profileEnv() });
    const spawned: Array<{ command: string; workspace: string }> = [];
    const taskWorker: RuntimeWorker = { ...worker, workspacePath: primary };
    let prepared = 0;
    let started = 0;
    const adapter: RuntimeAdapter = {
      ...runtimeAdapter({ worker: taskWorker }),
      spawnWorker: ({ command, workspace }) => {
        spawned.push({ command, workspace });
        return { status: 'ok', value: taskWorker };
      },
    };
    const result = await runSupervisedTaskLaunchAssistant(input, {
      ...deps({ adapter }),
      resolveProfile: async (workClass, env, startMode) => {
        const profile = await resolveLiveExecutorProfile(workClass, env, startMode,
          async (args) => lunaMergeProbe(args));
        expect(profile).toMatchObject({ status: 'ok', value: { family: 'opencode', route: 'exact_terminal_worktree' } });
        if (profile.status !== 'ok') return profile;
        const config = JSON.parse(profile.value.inlineConfigJson ?? '{}') as {
          agent: Record<string, { model: string; variant: string }>;
        };
        expect(config.agent[profile.value.agentName!]).toMatchObject({ model: 'openai/gpt-6-luna', variant: 'medium' });
        expect(openCodeLaunchHasFleetBrowserDenies({
          command: profile.value.launchCommand, agentName: profile.value.agentName,
          inlineConfigJson: profile.value.inlineConfigJson,
          ...(profile.value.executable ? { executable: profile.value.executable } : {}),
        })).toBe(true);
        return profile;
      },
      prepareWorktree: async (request) => {
        prepared += 1;
        expect(request).toMatchObject({ primaryReuseRoot: primary, worktreeSelector: `path:${primary}` });
        expect(request.issueNumber).toBe(issueNumber);
        return { status: 'ok', value: {
          id: 'repo::primary', selector: 'id:repo::primary', path: primary, setupWitness: 'proven_reuse',
        } };
      },
      runSupervisedStart: async (start) => {
        started += 1;
        expect(start.issueNumber).toBe(issueNumber);
        expect(start.delegatedIntegration).toBeUndefined();
        expect(start.orcaArgs).toEqual([
          '--task', 'task-1', '--terminal', 'terminal-fresh', '--worktree', 'id:repo::primary',
        ]);
        return readyStart('task-1');
      },
    });
    expect(result).toMatchObject({ outcome: 'ready', resources: { taskId: 'task-1', worktreePath: primary } });
    expect(prepared).toBe(1);
    expect(started).toBe(1);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toMatchObject({ workspace: primary });
    expect(spawned[0]!.command).toContain('OPENCODE_CONFIG_CONTENT=');
  });
  it('launches the existing merge Task only on primary with one denied OpenCode config, no new worktree', async () => {
    const input = mergeInput();
    const worktreeCommands: string[][] = [];
    const spawned: Array<{ title: string; command: string; workspace: string }> = [];
    const nativeStarts: string[][] = [];
    const ownedWorker: RuntimeWorker = { ...worker, workspacePath: primary };
    const adapter: RuntimeAdapter = {
      ...runtimeAdapter({ worker: ownedWorker }),
      spawnWorker: ({ title, command, workspace }) => {
        spawned.push({ title, command, workspace });
        return { status: 'ok', value: ownedWorker };
      },
    };
    const result = await runSupervisedTaskLaunchAssistant(input, {
      ...deps({ adapter, currentAssignment: predecessor }),
      resolveProfile: (workClass, env, startMode) => resolveLiveExecutorProfile(
        workClass, env, startMode, async (args) => opencodeProbeResult(args),
      ),
      prepareWorktree: (request) => prepareWorktreeWithOrca(request, async (args) => {
        worktreeCommands.push([...args]);
        return { ok: true, stdout: okEnvelope({ worktree: { id: 'repo::primary', path: primary } }), stderr: '' };
      }),
      finalizeProfile: async (profile) => {
        const overlay = buildOpenCodeAgentOverlay({
          executable: FIXTURE_OPENCODE_BIN, agentName: 'pack-opk-merge-2646',
          baseline: {
            name: 'build', mode: 'primary',
            permission: [
              { permission: 'bash', pattern: '*', action: 'allow' },
              { permission: 'skill', pattern: '*', action: 'allow' },
            ],
          },
          model: 'fixture-opencode-model', effort: 'fixture-opencode-effort',
          stateRoot: '/tmp/issue-2646-isolated-state',
        });
        return { status: 'ok', value: {
          ...profile, launchCommand: overlay.command,
          agentName: overlay.agentName, inlineConfigJson: overlay.inlineConfigJson,
        } };
      },
      runSupervisedStart: async (start) => {
        nativeStarts.push([...start.orcaArgs]);
        expect(start.delegatedIntegration).toEqual(delegated);
        expect(start.issueNumber).toBe(2646);
        return mergeReadyStart('task-1');
      },
    });
    expect(result.outcome, result.outcome === 'continue' ? `stage=${result.stage}; cause=${result.observedCause}` : '').toBe('ready');
    expect(worktreeCommands).toEqual([[
      'orca', 'worktree', 'show', '--worktree', `path:${primary}`, '--json',
    ]]);
    expect(spawned).toHaveLength(1);
    expect(spawned[0]).toMatchObject({ title: 'opk-t2-merge-task-1', workspace: primary });
    expect(nativeStarts).toEqual([[
      '--task', 'task-1', '--terminal', 'terminal-fresh', '--worktree', 'id:repo::primary',
    ]]);
    expect(nativeStarts[0]).not.toContain('--agent');

    // Regression for the reported /proc/<pid>/environ count 0: the actual
    // spawn command must contain exactly one full OPENCODE_CONFIG_CONTENT.
    const command = spawned[0]!.command;
    expect(command.match(/OPENCODE_CONFIG_CONTENT=/gu)).toHaveLength(1);
    const inline = /^OPK_PROJECT_ID='orchestrator-pack' OPENCODE_CONFIG_CONTENT='([^']+)' XDG_STATE_HOME='[^']+' \/opt\/opencode\/1\.18\.35\/bin\/opencode --hostname 127\.0\.0\.1 --port \d+ --agent '([^']+)'$/u.exec(command);
    expect(inline).not.toBeNull();
    const config = JSON.parse(inline![1]!) as {
      permission: { bash: Record<string, string>; skill: Record<string, string> };
      agent: Record<string, { permission: unknown }>;
    };
    for (const permission of [
      config.permission,
      config.agent[inline![2]!]!.permission,
      config.agent.general!.permission,
      config.agent.explore!.permission,
    ]) {
      expect(openCodeFleetBrowserDenyRulesAreTerminal(permission)).toBe(true);
      const overlay = permission as typeof config.permission;
      expect(overlay.bash.bsk).toBe('deny');
      expect(overlay.bash['bsk *']).toBe('deny');
      expect(overlay.skill['browser-skill']).toBe('deny');
    }
    if (result.outcome === 'ready') {
      expect(result.resources).toMatchObject({
        taskId: 'task-1', worktreePath: primary, worktreeId: 'repo::primary',
      });
    }
  });

  it('persists merge OpenCode ownership and reuses the terminal on a pre-Dispatch retry', async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), 'opk-2646-merge-terminal-'));
    const env = { ...opencodeProfileEnv('merge'), OPK_WAKE_SUPERVISOR_STATE_DIR: stateRoot };
    const title = 'opk-t2-merge-task-1';
    const handle = 'terminal-merge-task-1';
    const generation = 'generation-merge-task-1';
    let creates = 0;
    let createdCommand = '';
    const terminal = () => ({
      handle, incarnationId: generation, worktreePath: primary,
      title, command: createdCommand, status: 'running' as const,
    });
    const runJson = vi.fn((args: readonly string[]): OrcaJsonResponse => {
      const operation = String(args[0] ?? '') + ' ' + String(args[1] ?? '');
      switch (operation) {
        case 'terminal list':
          return { ok: true, result: {
            totalCount: creates ? 1 : 0, truncated: false, terminals: creates ? [terminal()] : [],
          } };
        case 'terminal create':
          expect(args[args.indexOf('--title') + 1]).toBe(title);
          expect(args[args.indexOf('--worktree') + 1]).toBe(primary);
          creates += 1;
          createdCommand = String(args[args.indexOf('--command') + 1] ?? '');
          return { ok: true, result: { terminal: terminal() } };
        case 'terminal show':
          return { ok: true, result: { terminal: terminal() } };
        case 'terminal wait':
          return { ok: true, result: { wait: { status: 'running', satisfied: false } } };
        default:
          return { ok: false, error: { code: 'unexpected_operation', message: operation } };
      }
    });
    const requestedUrls: string[] = [];
    const openCodeHttpRequest = (request: { readonly url: string }) => {
      requestedUrls.push(request.url);
      if (request.url.endsWith('/global/health')) {
        return { status: 200, body: JSON.stringify({ healthy: true, version: '1.18.25' }) };
      }
      if (request.url.endsWith(`/session?directory=${encodeURIComponent(primary)}`)) {
        return { status: 200, body: JSON.stringify([{ id: 'ses-merge-task-1', directory: primary }]) };
      }
      throw new Error(`unexpected OpenCode URL: ${request.url}`);
    };
    const launch = (adapter: OrcaTaskRuntimeAdapter) => runSupervisedTaskLaunchAssistant({
      ...mergeInput({ env }),
    }, {
      ...deps({ adapter, currentAssignment: predecessor }),
      resolveProfile: (workClass, profileEnv, startMode) => resolveLiveExecutorProfile(
        workClass, profileEnv, startMode, async (args) => opencodeProbeResult(args),
      ),
      prepareWorktree: async () => ({ status: 'ok', value: {
        id: 'repo::primary', selector: 'id:repo::primary',
        path: primary, setupWitness: 'proven_reuse',
      } }),
      finalizeProfile: async (profile) => ({ status: 'ok', value: profile }),
      runSupervisedStart: async () => { throw new Error('busy merge terminal must not create a Dispatch'); },
    });

    try {
      const first = await launch(new OrcaTaskRuntimeAdapter({ runJson: runJson as never, env, openCodeHttpRequest }));
      expect(first).toMatchObject({
        outcome: 'continue', stage: 'terminal_prepare', observedCause: 'terminal_liveness_busy',
      });
      expect(creates).toBe(1);
      expect(createdCommand.match(/OPENCODE_CONFIG_CONTENT=/gu)).toHaveLength(1);
      const owned = first.resources.terminal;
      expect(owned).toMatchObject({ runtime: 'orca', id: handle, generation });
      if (!owned) throw new Error('first launch must return the owned terminal');

      const recordPath = join(stateRoot, 'launch-task-terminals',
        createHash('sha256').update(title).digest('hex') + '.json');
      const record = JSON.parse(readFileSync(recordPath, 'utf8')) as {
        title: string; workspacePath: string; identity: RuntimeWorker['identity'];
        openCodeControl: { url: string; agent: string };
      };
      const port = /--port ([1-9]\d*)/u.exec(createdCommand)?.[1];
      expect(port).toBeTruthy();
      expect(record).toMatchObject({
        title, workspacePath: primary, identity: owned,
        openCodeControl: { url: 'http://127.0.0.1:' + port, agent: expect.any(String) },
      });

      const afterRestart = new OrcaTaskRuntimeAdapter({ runJson: runJson as never, env, openCodeHttpRequest });
      expect(afterRestart.composerControl?.(owned)?.kind).toBe('opencode-http');
      expect(afterRestart.openCodeHealth(owned)).toMatchObject({
        status: 'ok', value: { healthy: true, version: '1.18.25' },
      });
      expect(requestedUrls).toEqual([
        `${record.openCodeControl.url}/global/health`,
        `${record.openCodeControl.url}/session?directory=${encodeURIComponent(primary)}`,
      ]);
      const retried = await launch(afterRestart);
      expect(retried).toMatchObject({
        outcome: 'continue', stage: 'terminal_prepare', observedCause: 'terminal_liveness_busy',
        resources: { terminal: owned },
      });
      expect(creates).toBe(1);
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });


  it('replaces the exact live predecessor and publishes an Issue-scoped delegated worker assignment on the same Task', async () => {
    const base = mkdtempSync(join(tmpdir(), 'opk-2646-delegated-handoff-'));
    const env = { ...opencodeProfileEnv('merge'), OPK_BASE_DIR: base };
    const file = resolveWorkerAssignmentStorePath('orchestrator-pack', env);
    try {
      const published = await publishCurrentWorkerAssignment({
        file, projectId: 'orchestrator-pack', repository: 'chetwerikoff/orchestrator-pack',
        issueNumber: 2646, taskId: 'task-1', kind: 'local', provider: 'orca',
        bindingKey: 'dispatch-predecessor', role: 'worker',
      });
      if (!published.ok) throw new Error(published.reason);
      const marker = {
        ...delegated,
        predecessorAssignmentId: published.assignment.assignmentId,
        predecessorGeneration: published.assignment.generation,
      };
      const oldWorker: RuntimeWorker = {
        ...worker, identity: { runtime: 'orca', id: 'term-implementation', generation: 'generation-implementation' },
        workspacePath: primary,
      };
      const mergeWorker: RuntimeWorker = {
        ...worker, identity: { runtime: 'orca', id: 'term-merge', generation: 'generation-merge' },
        workspacePath: primary,
      };
      let oldLive = true;
      let stopCount = 0;
      let starts = 0;
      const adapter: RuntimeAdapter = {
        ...runtimeAdapter({ worker: mergeWorker }),
        resolveAssignmentWorker: ({ bindingKey }) => {
          expect(bindingKey).toBe('dispatch-predecessor');
          return { status: 'ok', value: oldLive ? { kind: 'resolved', worker: oldWorker } : { kind: 'gone' } };
        },
        findWorker: ({ id }) => ({ status: 'ok', value:
          id === oldWorker.identity.id ? (oldLive ? oldWorker : null) : id === mergeWorker.identity.id ? mergeWorker : null }),
        stopWorker: (identity) => {
          expect(identity).toEqual(oldWorker.identity);
          oldLive = false;
          stopCount += 1;
          return { status: 'ok', value: { stopped: true } };
        },
        liveness: ({ worker: identity }) => ({ status: 'idle', worker: identity }),
      };
      const result = await runSupervisedTaskLaunchAssistant(mergeInput({ env, delegatedIntegration: marker }), {
        ...deps({ adapter, dispatch: [
          { kind: 'present', dispatchId: 'dispatch-predecessor' },
          { kind: 'present', dispatchId: 'dispatch-predecessor' },
        ] }),
        readCurrentAssignment: (issueNumber) => currentWorkerAssignment(file, issueNumber),
        resolveProfile: (workClass, inherited, startMode) => resolveLiveExecutorProfile(
          workClass, inherited, startMode, async (args) => opencodeProbeResult(args),
        ),
        prepareWorktree: async () => ({ status: 'ok', value: {
          id: 'repo::primary', selector: 'id:repo::primary', path: primary,
          setupWitness: 'proven_reuse',
        } }),
        runSupervisedStart: (start) => {
          expect(start.delegatedIntegration).toEqual(marker);
          expect(start.issueNumber).toBe(2646);
          return runSupervisedWorkerStart({
            ...start,
            inspect: async (argv) => {
              if (argv[0] === 'terminal' && argv[1] === 'show') {
                return { ok: true, stdout: okEnvelope({ terminal: {
                  handle: 'term-merge', worktreeId: 'repo::primary', incarnationId: 'generation-merge',
                } }) };
              }
              if (argv[0] === 'worktree' && argv[1] === 'show') {
                return { ok: true, stdout: okEnvelope({ worktree: { id: 'repo::primary', path: primary } }) };
              }
              throw new Error('unexpected native inspection');
            },
            execute: async () => {
              expect(oldLive).toBe(false);
              starts += 1;
              return { ok: true, stdout: okEnvelope({
                taskId: 'task-1', dispatchId: 'dispatch-merge', state: 'ready',
                effects: [
                  { kind: 'worktree', action: 'reused', id: 'repo::primary' },
                  { kind: 'terminal', role: 'agent', action: 'reused', id: 'term-merge' },
                  { kind: 'dispatch_input', role: 'agent', id: 'term-merge', state: 'accepted' },
                ],
              }) };
            },
          });
        },
      });
      expect(result).toMatchObject({ outcome: 'ready', resources: {
        issueNumber: 2646, taskId: 'task-1', dispatchId: 'dispatch-merge',
        worktreePath: primary,
      } });
      expect(stopCount).toBe(1);
      expect(starts).toBe(1);
      const current = currentWorkerAssignment(file, 2646);
      expect(current).toMatchObject({
        issueNumber: 2646, taskId: 'task-1', bindingKey: 'dispatch-merge',
        generation: published.assignment.generation + 1, delegatedIntegration: marker,
      });
      expect(current?.assignmentId).not.toBe(published.assignment.assignmentId);
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('requires a valid supplied delegated marker and exact predecessor Dispatch before any merge terminal effect', async () => {
    let spawns = 0;
    let worktrees = 0;
    const adapter = runtimeAdapter({ onSpawn: () => { spawns += 1; } });
    const baseDeps = {
      ...deps({ adapter, onWorktree: () => { worktrees += 1; } }),
      resolveProfile: (workClass: LaunchInput['workClass'], env: Readonly<NodeJS.ProcessEnv>, startMode?: LaunchInput['startMode']) =>
        resolveLiveExecutorProfile(workClass, env, startMode, async (args) => opencodeProbeResult(args)),
    };
    const malformed = await runSupervisedTaskLaunchAssistant(mergeInput({
      delegatedIntegration: { ...delegated, expectedHeadSha: 'not-a-sha' },
    }), baseDeps);
    expect(malformed).toMatchObject({
      outcome: 'continue', stage: 'executor_profile', observedCause: 'merge_delegated_integration_required',
    });
    const missingPredecessor = await runSupervisedTaskLaunchAssistant(mergeInput(), baseDeps);
    expect(missingPredecessor).toMatchObject({
      outcome: 'continue', stage: 'dispatch_admission_early',
      observedCause: 'merge_delegated_predecessor_mismatch',
    });
    const wrongPredecessor = await runSupervisedTaskLaunchAssistant(mergeInput({
      delegatedIntegration: { ...delegated, predecessorAssignmentId: 'other-assignment' },
    }), { ...baseDeps, readCurrentAssignment: () => predecessor });
    expect(wrongPredecessor).toMatchObject({
      outcome: 'continue', stage: 'dispatch_admission_early',
      observedCause: 'merge_delegated_predecessor_mismatch',
    });
    const foreignDispatch = await runSupervisedTaskLaunchAssistant(mergeInput(), {
      ...baseDeps, readCurrentAssignment: () => predecessor,
      observeDispatch: async () => ({ status: 'ok', value: { kind: 'present', dispatchId: 'dispatch-foreign' } }),
    });
    expect(foreignDispatch).toMatchObject({
      outcome: 'continue', stage: 'dispatch_admission_early',
      observedCause: 'fresh_dispatch_not_absent',
    });
    expect(spawns).toBe(0);
    expect(worktrees).toBe(0);
  });

  it('#2739 refuses Task-mode merge on a non-primary selector before any runtime effect', async () => {
    let worktrees = 0; let spawns = 0; let starts = 0;
    const result = await runSupervisedTaskLaunchAssistant(mergeInput({
      issueNumber: undefined, delegatedIntegration: undefined,
      worktreeSelector: 'path:/tmp/non-primary', env: profileEnv(),
    }), { ...deps({
      onWorktree: () => { worktrees += 1; },
      onSupervised: () => { starts += 1; },
      adapter: runtimeAdapter({ onSpawn: () => { spawns += 1; } }),
    }), resolveProfile: (workClass, env, startMode) => resolveLiveExecutorProfile(
      workClass, env, startMode, async (args) => lunaMergeProbe(args),
    ) });
    expect(result).toMatchObject({
      outcome: 'continue', stage: 'executor_profile', observedCause: 'opencode_launch_overlay_required',
      nextAction: { command: CANONICAL_MERGE_LAUNCH_COMMAND },
    });
    expect(worktrees).toBe(0); expect(spawns).toBe(0); expect(starts).toBe(0);
  });

  it('#2739 preserves OpenCode-family and browser-deny gates for Task-mode merge', async () => {
    const profile = await resolveLiveExecutorProfile('merge', profileEnv(), 'exact_terminal_worktree',
      async (args) => lunaMergeProbe(args));
    if (profile.status !== 'ok') throw new Error('default merge profile must resolve');
    for (const altered of [
      { ...profile.value, family: 'cursor' as const },
      { ...profile.value, launchCommand: 'opencode --agent build' },
    ]) {
      let worktrees = 0; let spawns = 0; let starts = 0;
      const result = await runSupervisedTaskLaunchAssistant(mergeInput({
        issueNumber: undefined, delegatedIntegration: undefined, env: profileEnv(),
      }), {
        ...deps({
          onWorktree: () => { worktrees += 1; },
          onSupervised: () => { starts += 1; },
          adapter: runtimeAdapter({ onSpawn: () => { spawns += 1; } }),
        }),
        resolveProfile: async () => ({ status: 'ok', value: altered }),
      });
      expect(result).toMatchObject({
        outcome: 'continue', stage: 'executor_profile', observedCause: 'opencode_launch_overlay_required',
        nextAction: { command: CANONICAL_MERGE_LAUNCH_COMMAND },
      });
      expect(worktrees).toBe(0); expect(spawns).toBe(0); expect(starts).toBe(0);
    }
  });
  it('preserves the exact delegated marker in a bounded supervised-start retry command', async () => {
    const result = await runSupervisedTaskLaunchAssistant(mergeInput(), {
      ...deps({
        adapter: runtimeAdapter({ worker: { ...worker, workspacePath: primary } }),
        currentAssignment: predecessor,
        supervised: { ok: false, reason: 'supervised_start_envelope_error', recovery: { requestId: 'req-merge' } },
      }),
      resolveProfile: (workClass, env, startMode) => resolveLiveExecutorProfile(
        workClass, env, startMode, async (args) => opencodeProbeResult(args),
      ),
      prepareWorktree: async () => ({ status: 'ok', value: {
        id: 'repo::primary', selector: 'id:repo::primary', path: primary, setupWitness: 'proven_reuse',
      } }),
    });
    expect(result).toMatchObject({ outcome: 'continue', stage: 'supervised_start',
      nextAction: { kind: 'retry_supervised_start', requestId: 'req-merge' } });
    if (result.outcome === 'continue') {
      expect(result.nextAction.command).toContain('--issue-number 2646');
      expect(result.nextAction.command).toContain("--delegated-integration '" + JSON.stringify(delegated) + "'");
      expect(result.nextAction.command).toContain('--retry-request');
    }
  });

  it.each(['manager', 't1', 't2', 't3'] as const)(
    'keeps the %s OpenCode launch class instead of suggesting merge after an overlay refusal', async (workClass) => {
      const profile = await resolveLiveExecutorProfile(workClass, opencodeProfileEnv(workClass),
        'exact_terminal_worktree', async (args) => opencodeProbeResult(args));
      if (profile.status !== 'ok') throw new Error('OpenCode test profile must resolve');
      const result = await runSupervisedTaskLaunchAssistant({
        ...launchInput(workClass), env: opencodeProfileEnv(workClass),
      }, {
        ...deps(),
        resolveProfile: () => ({ status: 'ok', value: {
          ...profile.value, launchCommand: 'opencode --agent build',
        } }),
      });
      expect(result).toMatchObject({ outcome: 'continue', stage: 'executor_profile',
        observedCause: 'opencode_launch_overlay_required' });
      if (result.outcome === 'continue') {
        expect(result.nextAction.command).toBeUndefined();
        expect(result.nextAction.note).toContain('--work-class ' + workClass);
        expect(result.nextAction.note).toContain('OPENCODE_CONFIG_CONTENT');
      }
    },
  );


  it.each(['manager', 't2'] as const)(
    'retains the %s launch class when finalization strips the OpenCode deny overlay', async (workClass) => {
      const profile = await resolveLiveExecutorProfile(workClass, opencodeProfileEnv(workClass),
        'exact_terminal_worktree', async (args) => opencodeProbeResult(args));
      if (profile.status !== 'ok') throw new Error('OpenCode test profile must resolve');
      let spawns = 0;
      const result = await runSupervisedTaskLaunchAssistant({
        ...launchInput(workClass), env: opencodeProfileEnv(workClass),
      }, {
        ...deps({ adapter: runtimeAdapter({ onSpawn: () => { spawns += 1; } }) }),
        resolveProfile: () => profile,
        finalizeProfile: async (resolved) => ({ status: 'ok', value: {
          ...resolved, launchCommand: 'opencode --agent build',
        } }),
      });
      expect(result).toMatchObject({ outcome: 'continue', stage: 'terminal_prepare',
        observedCause: 'opencode_launch_overlay_required' });
      if (result.outcome === 'continue') {
        expect(result.nextAction.command).toBeUndefined();
        expect(result.nextAction.note).toContain('--work-class ' + workClass);
      }
      expect(spawns).toBe(0);
    },
  );

  it('refuses a bare OpenCode spawn even when stale metadata claims an overlay', async () => {
    const profile = await resolveLiveExecutorProfile('merge', opencodeProfileEnv('merge'),
      'exact_terminal_worktree', async (args) => opencodeProbeResult(args));
    expect(profile.status).toBe('ok');
    if (profile.status !== 'ok') return;
    const bare = { ...profile.value, launchCommand: 'opencode --hostname 127.0.0.1 --agent build' };
    expect(openCodeLaunchHasFleetBrowserDenies({ command: bare.launchCommand, agentName: bare.agentName, inlineConfigJson: bare.inlineConfigJson })).toBe(false);
    let worktrees = 0;
    let spawns = 0;
    const result = await runSupervisedTaskLaunchAssistant(mergeInput(), {
      ...deps({ adapter: runtimeAdapter({ onSpawn: () => { spawns += 1; } }) }),
      resolveProfile: () => ({ status: 'ok', value: bare }),
      prepareWorktree: async () => { worktrees += 1; throw new Error('must not prepare a worktree'); },
    });
    expect(result).toMatchObject({
      outcome: 'continue', stage: 'executor_profile',
      observedCause: 'opencode_launch_overlay_required',
      nextAction: { command: expect.stringContaining('--delegated-integration') },
    });
    expect(worktrees).toBe(0);
    expect(spawns).toBe(0);
  });

  it('refuses an overlay stripped during finalization before spawning a terminal', async () => {
    const profile = await resolveLiveExecutorProfile('merge', opencodeProfileEnv('merge'),
      'exact_terminal_worktree', async (args) => opencodeProbeResult(args));
    if (profile.status !== 'ok') throw new Error('fixture OpenCode profile must resolve');
    let spawns = 0;
    let starts = 0;
    const result = await runSupervisedTaskLaunchAssistant(mergeInput(), {
      ...deps({ adapter: runtimeAdapter({ onSpawn: () => { spawns += 1; }, worker: { ...worker, workspacePath: primary } }),
        currentAssignment: predecessor, onSupervised: () => { starts += 1; } }),
      resolveProfile: () => profile,
      prepareWorktree: async () => ({ status: 'ok', value: {
        id: 'repo::primary', selector: 'id:repo::primary', path: primary, setupWitness: 'proven_reuse',
      } }),
      finalizeProfile: async (resolved) => ({ status: 'ok', value: {
        ...resolved, launchCommand: 'opencode --agent build',
      } }),
    });
    expect(result).toMatchObject({
      outcome: 'continue', stage: 'terminal_prepare',
      observedCause: 'opencode_launch_overlay_required',
      nextAction: { command: expect.stringContaining('--delegated-integration') },
    });
    expect(spawns).toBe(0);
    expect(starts).toBe(0);
  });

  it('selects primary from the project card, never accepts worktree creation arguments', () => {
    const select = () => ({
      projectId: 'orchestrator-pack', repository: 'chetwerikoff/orchestrator-pack',
      primaryRoot: primary, defaultBranch: 'main',
    } as ReturnType<typeof import('../lib/target-context.ts').resolveTargetContext>);
    const base = [
      '--project', 'orchestrator-pack', '--work-class', 'merge', '--task', 'task-1',
      '--issue-number', '2646', '--delegated-integration', JSON.stringify(delegated),
    ];
    expect(parseLaunchAssistantCli(base, process.env, select)).toMatchObject({
      workClass: 'merge', taskId: 'task-1', primaryRoot: primary,
      issueNumber: 2646, delegatedIntegration: delegated, worktreeSelector: `path:${primary}`,
    });
    for (const forbidden of [['--worktree', 'id:other'], ['--worktree-name', 'new'],
      ['--run', 'run-1'], ['--manager-brief', 'brief']]) {
      expect(() => parseLaunchAssistantCli([...base, ...forbidden], process.env, select)).toThrow();
    }
    expect(() => parseLaunchAssistantCli(base.slice(0, -2), process.env, select)).toThrow();
    expect(() => parseLaunchAssistantCli(base.filter((_, index) => index !== 6 && index !== 7), process.env, select)).toThrow();
    expect(() => parseLaunchAssistantCli([...base.slice(0, -1), '{}'], process.env, select)).toThrow();
    expect(() => parseLaunchAssistantCli([...base.slice(0, -1), 'not-json'], process.env, select)).toThrow();
  });

  it('#2794 accepts the exact four-input --pr route without changing --task merge mode', () => {
    const select = () => ({
      projectId: 'orchestrator-pack', repository: 'chetwerikoff/orchestrator-pack',
      primaryRoot: primary, defaultBranch: 'main', packRoot: '/opt/orchestrator-pack',
    } as ReturnType<typeof import('../lib/target-context.ts').resolveTargetContext>);
    const args = [
      '--project', 'orchestrator-pack', '--repository', 'chetwerikoff/orchestrator-pack',
      '--work-class', 'merge', '--pr', '2794',
    ];
    expect(parseLaunchAssistantCli(args, process.env, select)).toMatchObject({
      prNumber: 2794, workClass: 'merge', projectId: 'orchestrator-pack',
      packRoot: '/opt/orchestrator-pack', primaryRoot: primary,
      repository: 'chetwerikoff/orchestrator-pack', worktreeSelector: `path:${primary}`,
      startMode: 'exact_terminal_worktree',
    });
    const forbidden = [['--task', 'task-1'], ['--worktree', `path:${primary}`],
      ['--run', 'run-1'], ['--worktree-name', 'new'], ['--issue-number', '2794'],
      ['--delegated-integration', JSON.stringify(delegated)]];
    for (const extra of forbidden) expect(() => parseLaunchAssistantCli([...args, ...extra], process.env, select)).toThrow();
    expect(() => parseLaunchAssistantCli(args.slice(2), process.env, select)).toThrow(/merge --pr/u);
    expect(() => parseLaunchAssistantCli([...args.slice(0, -1), '0'], process.env, select)).toThrow(/--pr/u);
    expect(() => parseLaunchAssistantCli([...args.slice(0, -1), '1.5'], process.env, select)).toThrow(/--pr/u);
    expect(() => parseLaunchAssistantCli([...args.slice(0, -1), '999999999999999999999'], process.env, select)).toThrow(/--pr/u);
    expect(() => parseLaunchAssistantCli([...args.slice(0, -1), '2794', '--work-class', 'merge'], process.env, select)).toThrow();
    expect(() => parseLaunchAssistantCli(args.map((arg) => arg === 'merge' ? 't2' : arg), process.env, select)).toThrow(/--pr is merge-only/u);

    const old = [
      '--project', 'orchestrator-pack', '--work-class', 'merge',
      '--task', 'task-existing', '--worktree', `path:${primary}`,
    ];
    expect(parseLaunchAssistantCli(old, process.env, select)).toMatchObject({
      workClass: 'merge', taskId: 'task-existing', worktreeSelector: `path:${primary}`,
    });
  });

  it('#2805 validates exact PR-bound instructions and a single bounded waiver line', () => {
    const select = () => ({
      projectId: 'orchestrator-pack', repository: 'chetwerikoff/orchestrator-pack',
      primaryRoot: primary, defaultBranch: 'main', packRoot: '/opt/orchestrator-pack',
    } as ReturnType<typeof import('../lib/target-context.ts').resolveTargetContext>);
    const args = [
      '--project', 'orchestrator-pack', '--repository', 'chetwerikoff/orchestrator-pack',
      '--work-class', 'merge', '--pr', '2794',
    ];
    const parse = (extra: string[]) => parseLaunchAssistantCli([...args, ...extra], process.env, select);
    for (const mergeInstruction of ['смерж 2794', 'мерж 2794 без ревью']) {
      expect(parse(['--merge-instruction', mergeInstruction, '--merge-waiver-line', 'Waiver: order A.']))
        .toMatchObject({ mergeInstruction, mergeWaiverLine: 'Waiver: order A.' });
    }
    expect(parse([]).mergeInstruction).toBeUndefined();
    expect(parse([]).mergeWaiverLine).toBeUndefined();
    for (const invalid of ['смерж 2805', 'мерж 2805 без ревью', 'merge 2794', 'смерж 2794\nextra', ' смерж 2794']) {
      expect(() => parse(['--merge-instruction', invalid]))
        .toThrow('--merge-instruction must be exactly «смерж 2794» or «мерж 2794 без ревью»');
    }
    expect(parse(['--merge-waiver-line', 'x'.repeat(140)]).mergeWaiverLine).toHaveLength(140);
    for (const invalid of ['x'.repeat(141), 'first\nsecond', 'first\rsecond', 'first\u2028second', 'first\u2029second']) {
      expect(() => parse(['--merge-waiver-line', invalid])).toThrow(/one non-empty line of at most 140 characters/u);
    }
    for (const option of ['--merge-instruction', '--merge-waiver-line']) {
      expect(() => parseLaunchAssistantCli([
        '--project', 'orchestrator-pack', '--work-class', 't2', '--task', 'task-1',
        '--worktree-name', 'fixture', option, 'смерж 2794',
      ], process.env, select)).toThrow(/merge-only/u);
      expect(() => parseLaunchAssistantCli([
        '--project', 'orchestrator-pack', '--work-class', 'merge', '--task', 'task-1',
        '--worktree', `path:${primary}`, option, 'смерж 2794',
      ], process.env, select)).toThrow(/require --pr N/u);
    }
  });

  it('#2739 requires an explicit primary path selector only for Task-mode merge', () => {
    const select = () => ({
      projectId: 'orchestrator-pack', repository: 'chetwerikoff/orchestrator-pack',
      primaryRoot: primary, defaultBranch: 'main',
    } as ReturnType<typeof import('../lib/target-context.ts').resolveTargetContext>);
    const argv = [
      '--project', 'orchestrator-pack', '--work-class', 'merge', '--task', 'task-2739',
      '--worktree', `path:${primary}`,
    ];
    const task = parseLaunchAssistantCli(argv, process.env, select);
    expect(task).toMatchObject({
      workClass: 'merge', taskId: 'task-2739', primaryRoot: primary,
      worktreeSelector: `path:${primary}`, startMode: 'exact_terminal_worktree',
    });
    expect(task.issueNumber).toBeUndefined();
    expect(task.delegatedIntegration).toBeUndefined();
    expect(parseLaunchAssistantCli([...argv, '--issue-number', '2739'], process.env, select))
      .toMatchObject({ issueNumber: 2739, worktreeSelector: `path:${primary}` });
    for (const badSelector of ['id:repo::primary', 'path:/tmp/non-primary']) {
      expect(() => parseLaunchAssistantCli([...argv.slice(0, -1), badSelector], process.env, select))
        .toThrow(/Task-mode merge/u);
    }
    expect(() => parseLaunchAssistantCli(argv.slice(0, -2), process.env, select)).toThrow(/Task-mode merge/u);
    expect(() => parseLaunchAssistantCli(argv.filter((value, index) =>
      value !== '--task' && argv[index - 1] !== '--task'), process.env, select)).toThrow(/Task-mode merge/u);
    expect(() => parseLaunchAssistantCli([...argv, '--worktree-name', 'new'], process.env, select)).toThrow();
    expect(() => parseLaunchAssistantCli([...argv, '--delegated-integration', JSON.stringify(delegated)],
      process.env, select)).toThrow(/delegated merge/u);
    expect(() => parseLaunchAssistantCli([...argv, '--delegated-integration', '{}'],
      process.env, select)).toThrow(/--delegated-integration/u);
  });
  it('rejects an unproven/mismatched primary worktree without creating or refreshing', async () => {
    const seen: string[][] = [];
    const result = await prepareWorktreeWithOrca({
      repository: 'chetwerikoff/orchestrator-pack', taskId: 'task-1',
      worktreeSelector: `path:${primary}`, primaryReuseRoot: primary,
    }, async (args) => {
      seen.push([...args]);
      return { ok: true, stdout: okEnvelope({ worktree: {
        id: 'repo::other', path: '/tmp/unrelated-worktree',
      } }), stderr: '' };
    });
    expect(result).toMatchObject({ status: 'continue', cause: 'merge_primary_checkout_unproven' });
    expect(seen).toEqual([['orca', 'worktree', 'show', '--worktree', `path:${primary}`, '--json']]);
  });
});

describe('supervised Task launch assistant', () => {
  it('refuses an explicit atomic provider fresh start before any unverified setup or worker effect', async () => {
    let preparations = 0;
    let spawns = 0;
    let starts = 0;
    const result = await runSupervisedTaskLaunchAssistant({
      ...launchInput('t2'), startMode: 'provider_new_top_level',
    }, {
      ...deps({
        adapter: runtimeAdapter({ onSpawn: () => { spawns += 1; } }),
        onSupervised: () => { starts += 1; },
      }),
      prepareWorktree: async () => { preparations += 1; return {
        status: 'ok', value: { selector: 'new-top-level', setupWitness: 'provider_top_level' },
      }; },
    });
    expect(result).toMatchObject({
      outcome: 'continue', stage: 'executor_profile',
      observedCause: 'fresh_provider_clean_witness_unavailable',
    });
    expect(preparations).toBe(0);
    expect(spawns).toBe(0);
    expect(starts).toBe(0);
  });

  it.each(['manager', 't1', 't2', 't3'] as const)('reaches ready only through supervised-start for %s', async (workClass) => {
    let supervised = 0;
    const result = await runSupervisedTaskLaunchAssistant(launchInput(workClass), deps({ onSupervised: () => { supervised += 1; } }));
    expect(result.outcome).toBe('ready');
    expect(supervised).toBe(1);
    if (result.outcome === 'ready') {
      expect(result.supervisedStart.reason).toBe('ready_and_assignment_bound');
      expect(result.resources).toMatchObject({ taskId: 'task-1', dispatchId: 'dispatch-1', terminal: worker.identity });
    }
  });

  it('hands the pre-created terminal to supervised-start without an agent selector', async () => {
    let emittedArgs: readonly string[] = [];
    const baseDeps = deps();
    const result = await runSupervisedTaskLaunchAssistant(launchInput(), {
      ...baseDeps,
      runSupervisedStart: async (start) => {
        emittedArgs = [...start.orcaArgs];
        return readyStart(String(start.orcaArgs[1]));
      },
    });
    expect(result.outcome).toBe('ready');
    expect(emittedArgs).toEqual([
      '--task', 'task-1', '--terminal', 'terminal-fresh', '--worktree', 'id:repo::exact-worktree',
    ]);
    expect(emittedArgs).not.toContain('--agent');
  });

  it('Issue #2689: canonical next-Task reuse binds its exact existing manager terminal to the explicit Issue', async () => {
    const base = mkdtempSync(join(tmpdir(), 'issue-2689-existing-terminal-'));
    const env = profileEnv({ OPK_BASE_DIR: base });
    const file = resolveWorkerAssignmentStorePath('orchestrator-pack', env);
    const inspect = async (argv: readonly string[]) => ({
      ok: true, stdout: JSON.stringify({ ok: true, result: argv[0] === 'terminal'
        ? { terminal: { handle: worker.identity.id, incarnationId: worker.identity.generation, worktreeId: 'repo::exact-worktree' } }
        : { worktree: { id: 'repo::exact-worktree', path: worker.workspacePath } } }),
    });
    const nativeStarts: string[][] = [];
    const start = async (args: Parameters<typeof runSupervisedWorkerStart>[0]) =>
      runSupervisedWorkerStart({
        ...args, inspect,
        execute: async (argv) => {
          nativeStarts.push([...argv]);
          return { ok: true, stdout: JSON.stringify({ ok: true, result: {
            taskId: argv[1], dispatchId: argv[1] === 'task-old' ? 'dispatch-old' : 'dispatch-new',
            state: 'ready',
            effects: [
              { kind: 'worktree', action: 'reused', id: 'repo::exact-worktree' },
              { kind: 'terminal', role: 'agent', action: 'reused', id: worker.identity.id },
              { kind: 'dispatch_input', role: 'agent', action: 'accepted', id: worker.identity.id },
            ],
          } }) };
        },
      });
    let spawned = 0;
    let prepared = 0;
    const guardInstalls: string[] = [];
    try {
      const previous = await runSupervisedTaskLaunchAssistant({
        ...launchInput('manager'), issueNumber: undefined, taskId: 'task-old', env,
      }, { ...deps(), proveManagerTaskMembership: async (_runId, taskId) => ({ status: 'ok', value: { taskId } }), runSupervisedStart: start });
      expect(previous.outcome).toBe('ready');
      expect(currentWorkerAssignment(file, 2689)).toBeNull();

      const selectedProfile = resolveExecutorProfile('manager', env, 'exact_terminal_worktree');
      if (selectedProfile.status !== 'ok') throw new Error('fixture profile unavailable');
      const transition = await runSupervisedTaskLaunchAssistant({
        ...launchInput('manager'), issueNumber: 2689, taskId: 'task-new', env, defaultBranch: 'main',
        existingTerminal: worker.identity.id,
      } as LaunchInput & { existingTerminal: string }, {
        ...deps({
          onWorktree: () => { prepared += 1; },
          adapter: runtimeAdapter({ onSpawn: () => { spawned += 1; } }),
        }),
        adapter: { ...runtimeAdapter({ onSpawn: () => { spawned += 1; } }),
          observeComposerFamily: () => ({ status: 'known', family: 'non-opencode', provenance: 'orca-terminal-show',
            command: "OPK_PROJECT_ID='orchestrator-pack' " + selectedProfile.value.launchCommand }) },
        installManagerPushGuard: (request) => { guardInstalls.push(request.worktreePath); return { status: 'ok', value: true }; },
        proveManagerTaskMembership: async (_runId, taskId) => ({ status: 'ok', value: { taskId } }),
        runSupervisedStart: start,
      });
      expect(transition.outcome).toBe('ready');
      expect(spawned).toBe(0);
      expect(prepared).toBe(0);
      expect(guardInstalls).toEqual([worker.workspacePath]);
      expect(nativeStarts.map((argv) => argv[1])).toEqual(['task-old', 'task-new']);
      expect(currentWorkerAssignment(file, 2689)).toMatchObject({
        issueNumber: 2689, role: 'orchestrator', taskId: 'task-new', bindingKey: 'dispatch-new',
      });
    } finally {
      rmSync(base, { recursive: true, force: true });
    }
  });

  it('manager without Issue preserves run/task identity and still reaches ordinary supervised-start', async () => {
    const input = { ...launchInput('manager'), issueNumber: undefined };
    const result = await runSupervisedTaskLaunchAssistant(input, deps());
    expect(result.outcome).toBe('ready');
    if (result.outcome === 'ready') {
      expect(result.resources.issueNumber).toBeUndefined();
      expect(result.resources.runId).toBe('run-1');
    }
  });

  it.each([
    ['executor_profile_missing', { PACK_EXECUTOR_T2_MODEL: '' }],
    ['executor_profile_malformed', { PACK_EXECUTOR_T2_MODEL: 'model with spaces' }],
    ['executor_profile_malformed', { PACK_EXECUTOR_CURSOR_CONTEXT: '272k with spaces' }],
    ['executor_profile_agent_unsupported', { PACK_EXECUTOR_T2_AGENT: 'codex' }],
    ['executor_profile_agent_unsupported', { PACK_EXECUTOR_T2_AGENT: 'cursor' }],
  ] as const)('rejects invalid executor profile before effects: %s', async (cause, overrides) => {
    let worktrees = 0; let spawns = 0;
    const input: LaunchInput = { ...launchInput('t2'), env: profileEnv(overrides) };
    const result = await runSupervisedTaskLaunchAssistant(input, deps({
      onWorktree: () => { worktrees += 1; }, adapter: runtimeAdapter({ onSpawn: () => { spawns += 1; } }),
    }));
    expect(result).toMatchObject({ outcome: 'continue', stage: 'executor_profile', observedCause: cause });
    expect(worktrees).toBe(0); expect(spawns).toBe(0);
  });

  it('pins Cursor spawn context without changing catalog identity', () => {
    const resolved = resolveSemanticExecutorProfile({
      surface: 'task',
      names: profileNamesForTask('t2'),
      env: profileEnv({ PACK_EXECUTOR_CURSOR_CONTEXT: '272k' }),
    });
    if (!resolved.ok) throw new Error('Cursor profile should resolve');
    expect(catalogIdentityForProfile(resolved.profile)).toBe('model-medium');
    expect(buildExecutorCommand(resolved.profile)).toMatchObject({
      executable: 'cursor-agent',
      modelArgument: 'model[context=272k,reasoning=medium,fast=false]',
      command: "cursor-agent --model 'model[context=272k,reasoning=medium,fast=false]'",
    });
    expect(buildProviderInvocation(resolved.profile)).toEqual({
      orcaAgent: 'cursor',
      argv: ['--agent', 'cursor', '--model', 'model[context=272k,reasoning=medium,fast=false]'],
    });
  });

  it('keeps the legacy Cursor spawn identity when context is unset', () => {
    const resolved = resolveSemanticExecutorProfile({
      surface: 'task',
      names: profileNamesForTask('t2'),
      env: profileEnv(),
    });
    if (!resolved.ok) throw new Error('Cursor profile should resolve');
    expect(buildExecutorCommand(resolved.profile).modelArgument).toBe('model-medium');
    expect(buildProviderInvocation(resolved.profile)?.argv).toEqual(['--agent', 'cursor', '--model', 'model-medium']);
  });

  it('ignores Cursor context settings for OpenCode profiles', () => {
    const withoutContext = resolveSemanticExecutorProfile({
      surface: 'task',
      names: profileNamesForTask('t2'),
      env: opencodeProfileEnv('t2'),
    });
    const withContext = resolveSemanticExecutorProfile({
      surface: 'task',
      names: profileNamesForTask('t2'),
      env: { ...opencodeProfileEnv('t2'), PACK_EXECUTOR_CURSOR_CONTEXT: '272k' },
    });
    if (!withoutContext.ok || !withContext.ok) throw new Error('OpenCode profile should resolve');
    expect(withContext.profile).toEqual(withoutContext.profile);
    const contextual = buildExecutorCommand(withContext.profile);
    const ordinary = buildExecutorCommand(withoutContext.profile);
    expect(contextual.executable).toBe(ordinary.executable);
    expect(contextual.agentName).not.toBe(ordinary.agentName);
    expect(JSON.parse(contextual.inlineConfigJson ?? '{}').permission).toEqual(JSON.parse(ordinary.inlineConfigJson ?? '{}').permission);
  });
  it.each([
    ['manager', 'task', profileNamesForTask('manager')],
    ['t1', 'task', profileNamesForTask('t1')],
    ['t2', 'task', profileNamesForTask('t2')],
    ['t3', 'task', profileNamesForTask('t3')],
    ['firefighter-manager', 'task', profileNamesForTask('manager')],
    ['routine-smoke', 'smoke', profileNamesForSmoke('routine')],
    ['complex-smoke', 'smoke', profileNamesForSmoke('complex')],
  ] as const)('emits global and agent browser and .env read denies in OpenCode JSON for %s', (_name, surface, names) => {
    const resolved = resolveSemanticExecutorProfile({
      surface,
      names,
      env: { [names[0]]: 'opencode', [names[1]]: 'fixture/provider-model', [names[2]]: 'high', PACK_EXECUTOR_OPENCODE_BIN: FIXTURE_OPENCODE_BIN },
    });
    if (!resolved.ok) throw new Error('synthetic OpenCode profile should resolve');
    const invocation = buildExecutorCommand(resolved.profile);
    const agentName = invocation.agentName ?? '';
    const config = JSON.parse(invocation.inlineConfigJson ?? '{}') as {
      permission?: { bash?: Record<string, string>; skill?: Record<string, string>; read?: Record<string, string> };
      agent?: Record<string, Record<string, unknown>>;
    };
    const agent = config.agent?.[agentName];
    const bashDenies = FIXTURE_FORBIDDEN_OPEN_CODE_PERMISSIONS.bash;
    expect(agentName).toMatch(/^pack-opk-[a-f0-9]{32}$/u);
    expect(config.agent).not.toHaveProperty('pack');
    expect(config.permission).toEqual({ ...FIXTURE_FORBIDDEN_OPEN_CODE_PERMISSIONS, bash: bashDenies });
    expect(agent).toMatchObject({
      model: 'fixture/provider-model',
      variant: 'high',
      permission: config.permission,
    });
    expect(config.agent?.general?.permission).toEqual(config.permission);
    expect(config.agent?.explore?.permission).toEqual(config.permission);
    expect(invocation.command).toContain(`OPENCODE_CONFIG_CONTENT='${invocation.inlineConfigJson}'`);
    expect(invocation.command).toContain(`--agent '${agentName}'`);
  });

  it('keeps the browser deny in generated unit config, not fleet service or global-config transport', () => {
    const resolved = resolveSemanticExecutorProfile({
      surface: 'task', names: profileNamesForTask('t2'), env: opencodeProfileEnv('t2'),
    });
    if (!resolved.ok) throw new Error('synthetic OpenCode profile should resolve');
    const invocation = buildExecutorCommand(resolved.profile);
    const config = JSON.parse(invocation.inlineConfigJson ?? '{}') as Record<string, unknown>;
    const fleetService = readFileSync(new URL('../fleet/fleet-wake@.service', import.meta.url), 'utf8');
    const fleetEnvironment = readFileSync(new URL('../fleet/fleet-wake.env.example', import.meta.url), 'utf8');
    expect(Object.keys(config).sort()).toEqual(['agent', 'permission']);
    expect(invocation.command.match(/OPENCODE_CONFIG_CONTENT=/gu)).toHaveLength(1);
    expect(invocation.command).not.toContain('--config');
    expect(invocation.command).not.toMatch(/fleet-wake|systemctl/iu);
    expect(`${fleetService}\n${fleetEnvironment}`).not.toMatch(/OPENCODE_CONFIG_CONTENT|browser-skill|\bbsk\b/iu);
  });


  it.each(['manager', 't1', 't2', 't3'] as const)('closed two-family mapping recognizes OpenCode for %s without inventing a route', (workClass) => {
    const result = resolveExecutorProfile(workClass, opencodeProfileEnv(workClass));
    expect(result).toMatchObject({
      status: 'continue', cause: 'executor_route_unavailable', evidence: { executorFamily: 'opencode' },
    });
  });

  it('checks live cursor model applicability before any follow-up child action', async () => {
    const calls: string[][] = [];
    const result = await resolveLiveExecutorProfile('t2', profileEnv(), undefined, async (args) => {
      calls.push([...args]);
      return { ok: true, stdout: 'other-model-low\n' };
    });
    expect(result).toMatchObject({ status: 'continue', cause: 'executor_profile_model_unavailable' });
    expect(calls).toEqual([['cursor-agent', '--list-models']]);
  });

  it('keeps Cursor route admission static and separate from catalog applicability', async () => {
    const calls: string[][] = [];
    const result = await resolveLiveExecutorProfile('t2', profileEnv(), undefined, async (args) => {
      calls.push([...args]);
      if (args[0] === 'cursor-agent') return { ok: true, stdout: 'model-medium\n' };
      return { ok: true, stdout: '' };
    });
    expect(result).toMatchObject({ status: 'ok', value: { family: 'cursor', route: 'provider_new_top_level' } });
    expect(calls[0]).toEqual(['cursor-agent', '--list-models']);
    expect(calls.some((args) => args[0] === 'orca' && args.includes('--help'))).toBe(false);
  });

  it('OpenCode exact-terminal admission depends only on route-specific evidence', async () => {
    const env = opencodeProfileEnv('t2');
    const admittedCalls: string[][] = [];
    const admitted = await resolveLiveExecutorProfile('t2', env, undefined, async (args) => {
      admittedCalls.push([...args]);
      if (args[0] === 'orca') return { ok: false, stdout: '' };
      return opencodeProbeResult(args, true);
    });
    expect(admitted).toMatchObject({
      status: 'ok',
      value: { family: 'opencode', route: 'exact_terminal_worktree' },
    });
    if (admitted.status !== 'ok') throw new Error('synthetic OpenCode route should admit');
    const launchJson = admitted.value.launchCommand.match(/OPENCODE_CONFIG_CONTENT='([^']+)'/u)?.[1];
    const launchConfig = JSON.parse(launchJson ?? '{}') as {
      permission?: Record<string, unknown>;
      agent?: Record<string, { model: string; variant: string; permission: unknown }>;
    };
    const agentName = Object.keys(launchConfig.agent ?? {})[0] ?? '';
    expect(agentName).toMatch(/^pack-opk-[a-f0-9]{32}$/u);
    expect(admitted.value.launchCommand).toContain(`--agent '${agentName}'`);
    expect(launchConfig.agent?.[agentName]).toMatchObject({
      model: 'fixture-opencode-model', variant: 'fixture-opencode-effort', permission: launchConfig.permission,
    });
    expect(launchConfig.permission).toMatchObject({ skill: { 'browser-skill': 'deny' } });
    expect(launchConfig.permission?.bash).toHaveProperty('bsk *', 'deny');
    expect(admittedCalls[0]).toEqual([FIXTURE_OPENCODE_BIN, 'models', '--verbose']);
    expect(admittedCalls).not.toContainEqual([FIXTURE_OPENCODE_BIN, 'models']);
    expect(admittedCalls).toContainEqual([FIXTURE_OPENCODE_BIN, '--help']);
    expect(admittedCalls).toContainEqual([FIXTURE_OPENCODE_BIN, 'models', '--verbose']);
    expect(admittedCalls.some((args) => args[0] === FIXTURE_OPENCODE_BIN && args[1] === 'debug')).toBe(false);
    expect(admittedCalls.some((args) => args[0] === 'orca')).toBe(false);

    const unsupportedEffort = await resolveLiveExecutorProfile('t2', {
      ...env,
      PACK_EXECUTOR_T2_EFFORT: 'fixture-opencode-unsupported-effort',
    }, undefined, async (args) => opencodeProbeResult(args, true));
    expect(unsupportedEffort).toMatchObject({ status: 'continue', cause: 'executor_effort_channel_unavailable' });

    const gated = await resolveLiveExecutorProfile('t2', env, undefined, async (args) => opencodeProbeResult(args, false));
    expect(gated).toMatchObject({ status: 'ok' });

    const mismatch = await resolveLiveExecutorProfile('t2', env, 'provider_new_top_level', async (args) => opencodeProbeResult(args, true));
    expect(mismatch).toMatchObject({ status: 'continue', cause: 'executor_route_mismatch' });
  });

  it('#2717 C3 profile-pinned absolute opencode binary is probed, spawned, admitted and parsed as OpenCode', async () => {
    const pinned = '/home/che/.local/share/mise/installs/opencode/1.18.35/bin/opencode';
    const calls: string[][] = [];
    const resolved = await resolveLiveExecutorProfile('t2', {
      ...opencodeProfileEnv('t2'), PACK_EXECUTOR_OPENCODE_BIN: pinned,
    }, undefined, async (args) => {
      calls.push([...args]);
      return opencodeProbeResult(args[0] === pinned ? ['opencode', ...args.slice(1)] : args, true);
    });
    expect(resolved).toMatchObject({ status: 'ok', value: { family: 'opencode', executable: pinned } });
    expect(calls.length).toBeGreaterThan(0);
    // Only the node env-variable presence check is not an opencode invocation.
    expect(calls.filter((args) => args[0] !== pinned && args[0] !== process.execPath)).toEqual([]);
    expect(calls.filter((args) => args[0] === pinned)).toHaveLength(2);

    const overlay = buildOpenCodeAgentOverlay({
      executable: pinned, agentName: 'pack-opk-c3', model: 'fixture-opencode-model', effort: 'fixture-opencode-effort',
      baseline: { name: 'build', mode: 'primary', prompt: 'synthetic benign task', permission: [] },
      stateRoot: '/tmp/opk-2717-state',
    });
    expect(overlay.executable).toBe(pinned);
    expect(overlay.command).toContain(` ${pinned} --hostname 127.0.0.1 --port `);
    expect(overlay.command).not.toMatch(/ opencode --hostname /u);
    const admission = { command: overlay.command, agentName: overlay.agentName, inlineConfigJson: overlay.inlineConfigJson };
    expect(openCodeLaunchHasFleetBrowserDenies({ ...admission, executable: pinned })).toBe(true);
    expect(openCodeLaunchHasFleetBrowserDenies(admission)).toBe(false);
    expect(openCodeLaunchHasFleetBrowserDenies({ ...admission, executable: '/tmp/other/opencode' })).toBe(false);
    expect(openCodeControlFromCommand(overlay.command)).toMatchObject({ agent: 'pack-opk-c3' });

    expect(() => buildOpenCodeAgentOverlay({
      executable: '/usr/local/bin/wrapper-opencode', agentName: 'pack-opk-c3', model: 'm', effort: 'e',
      baseline: { name: 'build', mode: 'primary', prompt: 'p', permission: [] }, stateRoot: '/tmp/opk-2717-state',
    })).toThrow('opencode_executable_invalid');
  });

  it.each(['', '   ', 'opencode', './opencode', '/usr/local/bin/wrapper-opencode', '/opt/opencode/bin/opencode-wrapper', '/a b/opencode'])(
    '#2717 C3 rejects pin %s as malformed instead of falling back to a PATH search', async (pin) => {
      const calls: string[][] = [];
      const resolved = await resolveLiveExecutorProfile('t2', {
        ...opencodeProfileEnv('t2'), PACK_EXECUTOR_OPENCODE_BIN: pin,
      }, undefined, async (args) => { calls.push([...args]); return opencodeProbeResult(args, true); });
      expect(resolved.status).toBe('continue');
      expect(calls).toEqual([]);
    });

  it('refuses contextual Config/Agent probes before any no-write proof', async () => {
    const resolved = await resolveLiveExecutorProfile('t2', opencodeProfileEnv('t2'), undefined, async (args) => opencodeProbeResult(args, true));
    if (resolved.status !== 'ok') throw new Error('fixture profile should resolve');
    const calls: string[][] = [];
    const result = await finalizeOpenCodeExecutorProfile(resolved.value, '/tmp/exact-worktree', async (args) => {
      calls.push([...args]);
      return { ok: true, stdout: '{}', stderr: '' };
    });
    expect(result).toMatchObject({ status: 'continue', cause: 'executor_effort_channel_unavailable' });
    expect(calls).toEqual([]);
  });

  it.each([
    ['real 1.18.35 normal-config TO-only ordering', 'none', true, 'home'],
    ['tilde runtime allow, only TO moved', 'none', true, 'tilde'],
    ['isolated XDG data-home runtime allow, only TO moved', 'none', true, 'data'],
    ['isolated XDG data-home inherited action drift', 'inherited-drift', false, 'data'],
    ['isolated XDG data-home tool-output action drift', 'changed-action', false, 'data'],
    ['isolated XDG data-home tool-output path drift', 'changed-path', false, 'data'],
    ['foreign XDG data home cannot excuse permission reordering', 'none', false, 'foreign-data'],
    ['unrelated rule reordering', 'other-order', false, 'home'],
    ['an extra allow', 'extra-allow', false, 'home'],
    ['an unchanged inherited external-directory allow', 'inherited-allow', true, 'home'],
    ['a changed inherited external-directory allow', 'inherited-drift', false, 'home'],
    ['a missing deny', 'missing-deny', false, 'home'],
    ['a non-terminal deny', 'non-terminal-deny', false, 'home'],
    ['a changed tool-output action', 'changed-action', false, 'home'],
    ['a changed tool-output path', 'changed-path', false, 'home'],
    ['an unrelated home path', 'none', false, 'foreign'],
    ['model drift', 'model', false, 'home'],
    ['option drift', 'options', false, 'home'],
  ] as const)('contextual tool-output order regression: %s', async (_label, drift, accepted, pathKind) => {
    type FixtureRule = { permission: string; pattern: string; action: string };
    type FixtureAgent = {
      name: string; mode: string; prompt: string; description?: string;
      model: { providerID: string; modelID: string }; variant: string;
      options: Record<string, unknown>; permission: FixtureRule[];
    };
    const fixture = JSON.parse(readFileSync(new URL('./fixtures/opencode-1.18.35-tool-output-order.json', import.meta.url), 'utf8')) as {
      baseline: FixtureAgent; contextual: FixtureAgent;
    };
    // Preserve the historical raw fixture; project the new read policy only in test memory.
    const withSyntheticReadDenies = (rules: FixtureRule[]): FixtureRule[] => {
      const remaining = rules.filter((rule) => rule.permission !== 'read'
        || (rule.pattern !== '*.env' && rule.pattern !== '*.env.*'));
      const lastReadIndex = remaining.findLastIndex((rule) => rule.permission === 'read');
      return [
        ...remaining.slice(0, lastReadIndex + 1),
        { permission: 'read', pattern: '*.env', action: 'deny' },
        { permission: 'read', pattern: '*.env.*', action: 'deny' },
        ...remaining.slice(lastReadIndex + 1),
      ];
    };
    // Preserve captured Bash rules and append only literal launcher denies. This
    // synthetic path does not claim to cover shell quoting/encoding obfuscation.
    const newBash = FIXTURE_FORBIDDEN_OPEN_CODE_BASH
      .map((pattern) => ({ permission: 'bash', pattern, action: 'deny' }));
    const newTools = ['codex', 'agent-launch'].map((permission) => ({ permission, pattern: '*', action: 'deny' }));
    const withCurrentSafetyDenies = (rules: FixtureRule[]): FixtureRule[] => {
      const base = withSyntheticReadDenies(rules);
      const lastBash = base.findLastIndex((rule) => rule.permission === 'bash');
      const insertAt = lastBash < 0 ? base.length : lastBash + 1;
      const insert = [...base.slice(0, insertAt), ...newBash, ...base.slice(insertAt)];
      // Keep inherited Bash grants and all other captured rules in order;
      // the containment denies follow the last inherited Bash rule.
      return [...insert.slice(0, -1), ...newTools, insert[insert.length - 1]!];
    };
    const selectedDataRoot = join(tmpdir(), 'opk2447-synthetic-xdg-data');
    const runtimePattern = pathKind === 'tilde' ? '~/.local/share/opencode/tool-output/*'
      : pathKind === 'data' || pathKind === 'foreign-data'
        ? join(selectedDataRoot, 'opencode', 'tool-output', '*')
        : pathKind === 'foreign' ? join(homedir(), 'unrelated-home', '.local', 'share', 'opencode', 'tool-output', '*')
          : join(homedir(), '.local', 'share', 'opencode', 'tool-output', '*');
    const toolOutput = { permission: 'external_directory', pattern: runtimePattern, action: 'allow' };
    for (const agent of [fixture.baseline, fixture.contextual]) {
      for (const rule of agent.permission) {
        if (rule.permission === 'external_directory' && rule.pattern === '<home>/.local/share/opencode/tool-output/*') {
          rule.pattern = runtimePattern;
        }
      }
    }
    // Replay exactly the 104 raw baseline tuples and 97 contextual canonical
    // tuples supplied by OpenCode 1.18.35 (no Hn alignment or sorting).
    expect(fixture.baseline.permission).toHaveLength(104);
    expect(fixture.contextual.permission).toHaveLength(97);
    expect(fixture.baseline.permission[3]).toEqual(toolOutput);
    expect(fixture.baseline.permission[103]).toEqual(toolOutput);
    expect(fixture.contextual.permission[96]).toEqual(toolOutput);
    expect(fixture.contextual.permission.slice(4, 73)).toEqual(fixture.baseline.permission.slice(5, 74));

    const baselineCanonical = openCodeAgentConfigFromInfo(fixture.baseline).permission;
    const legacyExpected = withOpenCodeFleetBrowserDenies(baselineCanonical);
    const legacyRules = Object.entries(legacyExpected).flatMap(([permission, rules]) =>
      typeof rules === 'string' ? [{ permission, pattern: '*', action: rules }]
        : typeof rules === 'object' && rules !== null
          ? Object.entries(rules).map(([pattern, action]) => ({ permission, pattern, action: String(action) }))
          : []);
    expect(legacyRules[3]).toEqual(toolOutput);
    for (const newRule of [...newBash, ...newTools]) expect(legacyRules).toContainEqual(newRule);
    expect(legacyRules.filter((rule) => rule.permission === 'bash')).toEqual(newBash);
    // This synthetic fixture projects only the new Bash policy; all other
    // captured OpenCode 1.18.35 semantics remain unchanged.
    const contextualWithReadDenies = withSyntheticReadDenies(fixture.contextual.permission);
    const historicalNonShell = legacyRules.filter((rule) => rule.permission !== 'bash'
      && !(rule.permission === toolOutput.permission && rule.pattern === toolOutput.pattern && rule.action === toolOutput.action)
      && !newTools.some((newRule) => newRule.permission === rule.permission
        && newRule.pattern === rule.pattern && newRule.action === rule.action));
    const contextualNonShell = contextualWithReadDenies.filter((rule) => rule.permission !== 'bash');
    expect(historicalNonShell).toEqual(contextualNonShell.slice(0, -1));
    expect(openCodeAgentSemantics({ ...fixture.baseline, permission: legacyExpected }))
      .not.toBe(openCodeAgentSemantics(fixture.contextual));
    const projected = withCurrentSafetyDenies(fixture.contextual.permission);
    expect(openCodeAgentSemantics({ ...fixture.baseline, permission: [...legacyRules.filter((rule) =>
      !(rule.permission === toolOutput.permission && rule.pattern === toolOutput.pattern && rule.action === toolOutput.action)), toolOutput] }))
      .toBe(openCodeAgentSemantics({ ...fixture.contextual, permission: projected }));
    if (drift === 'inherited-allow') {
      const inherited = { permission: 'external_directory', pattern: '~/already-allowed/*', action: 'allow' };
      const baselineIndex = fixture.baseline.permission.findIndex((rule) => rule.permission === 'question');
      const contextualIndex = fixture.contextual.permission.findIndex((rule) => rule.permission === 'question');
      fixture.baseline.permission.splice(baselineIndex, 0, inherited);
      fixture.contextual.permission.splice(contextualIndex, 0, { ...inherited });
    }

    const sandbox = mkdtempSync(join(tmpdir(), 'opk2447-offline-'));
    vi.stubEnv('XDG_CONFIG_HOME', sandbox);
    vi.stubEnv('OPENCODE_CONFIG_DIR', join(sandbox, 'opencode'));
    vi.stubEnv('OPENCODE_CONFIG', join(sandbox, 'synthetic.json'));
    if (pathKind === 'data' || pathKind === 'foreign-data') vi.stubEnv('XDG_DATA_HOME', selectedDataRoot);
    const dataRoot = pathKind === 'data' ? selectedDataRoot
      : pathKind === 'foreign-data' ? join(tmpdir(), 'opk2447-unselected-xdg-data') : undefined;
    try {
      const env = profileEnv({
        PACK_EXECUTOR_T2_AGENT: 'opencode',
        PACK_EXECUTOR_T2_MODEL: 'gpt-6-luna',
        PACK_EXECUTOR_T2_EFFORT: 'medium',
      });
      const profile = await resolveLiveExecutorProfile('t2', env, undefined, async (args) => {
        const probe = opencodeProbeResult(args);
        return { ...probe, stdout: probe.stdout.replaceAll('fixture-opencode-model', 'gpt-6-luna')
          .replaceAll('fixture-opencode-effort', 'medium') };
      });
      if (profile.status !== 'ok') throw new Error('fixture model/variant should resolve');

      const result = await finalizeOpenCodeExecutorProfile(profile.value, join(sandbox, 'worktree'),
        async (args, _timeoutMs, envOverride) => {
          if (args[2] === 'config') return { ok: true, stdout: JSON.stringify({ default_agent: 'build' }), stderr: '' };
          if (args[2] === 'paths') return { ok: true, stdout: envOverride?.XDG_STATE_HOME ?? '', stderr: '' };
          if (args[2] === 'agent' && args[3] === 'build' && !envOverride?.OPENCODE_CONFIG_CONTENT) {
            return { ok: true, stdout: JSON.stringify(fixture.baseline), stderr: '' };
          }
          if (args[2] === 'agent') {
            const name = args[3] ?? '';
            const resolved = JSON.parse(JSON.stringify(fixture.contextual)) as FixtureAgent;
            resolved.name = name;
            resolved.permission = withCurrentSafetyDenies(resolved.permission);
            if (name !== 'general' && name !== 'explore') {
              if (drift === 'other-order') {
                const question = resolved.permission.findIndex((rule) => rule.permission === 'question');
                const planEnter = resolved.permission.findIndex((rule) => rule.permission === 'plan_enter');
                if (question >= 0 && planEnter >= 0) {
                  [resolved.permission[question], resolved.permission[planEnter]] =
                    [resolved.permission[planEnter]!, resolved.permission[question]!];
                }
              }
              if (drift === 'extra-allow') {
                resolved.permission.push({ permission: 'external_directory', pattern: '~/unrelated/*', action: 'allow' });
              }
              if (drift === 'inherited-drift') {
                const inherited = resolved.permission.find((rule) =>
                  rule.permission === 'external_directory' && rule.pattern === '<home>/redacted-2/*');
                if (inherited) inherited.action = 'deny';
              }
              if (drift === 'missing-deny') {
                resolved.permission = resolved.permission.filter((rule) => !(rule.permission === 'bash' && rule.pattern === 'bsk *'));
              }
              if (drift === 'non-terminal-deny') {
                resolved.permission.push({ permission: 'bash', pattern: '*', action: 'allow' });
              }
              if (drift === 'changed-action' || drift === 'changed-path') {
                const rule = resolved.permission.find((item) => item.permission === toolOutput.permission && item.pattern === toolOutput.pattern);
                if (rule) {
                  if (drift === 'changed-action') rule.action = 'ask';
                  else rule.pattern = join(homedir(), '.local', 'share', 'opencode', 'unrelated-output', '*');
                }
              }
              if (drift === 'model') resolved.model.modelID = 'different-model';
              if (drift === 'options') resolved.options = { ...resolved.options, extra: true };
            }
            return { ok: true, stdout: JSON.stringify(resolved), stderr: '' };
          }
          return { ok: false, stdout: '', stderr: 'unexpected fixture probe' };
        }, () => true, undefined, dataRoot);
      expect(result).toMatchObject(accepted
        ? { status: 'ok', evidence: { exactContext: true } }
        : { status: 'continue', cause: 'executor_effort_channel_unavailable' });
      if (pathKind === 'data' && accepted) {
        if (result.status !== 'ok') throw new Error('selected XDG data-home semantics must resolve');
        expect(result.value.launchCommand).toContain(` XDG_DATA_HOME='${selectedDataRoot}' ${FIXTURE_OPENCODE_BIN} --hostname`);
      }
    } finally {
      vi.unstubAllEnvs();
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it('accepts contextual OpenCode probes after a no-write proof', async () => {
    const resolved = await resolveLiveExecutorProfile('t2', opencodeProfileEnv('t2'), undefined, async (args) => opencodeProbeResult(args, true));
    if (resolved.status !== 'ok') throw new Error('fixture profile should resolve');
    const calls: string[][] = [];
    const result = await finalizeOpenCodeExecutorProfile(resolved.value, '/tmp/exact-worktree', async (args, _timeoutMs, envOverride) => {
      calls.push([...args]);
      if (args[1] === 'debug' && args[2] === 'config') {
        return { ok: true, stdout: JSON.stringify({ default_agent: 'build' }), stderr: '' };
      }
      if (args[1] === 'debug' && args[2] === 'agent') {
        const name = args[3] ?? '';
        const baseline = {
          name: 'build', prompt: 'fixture', mode: 'primary', topP: 0.8,
          model: { providerID: 'opencode', modelID: 'fixture-opencode-model' },
          variant: 'fixture-opencode-effort',
          permission: [
            { permission: 'bash', pattern: '*', action: 'allow' },
            { permission: 'skill', pattern: '*', action: 'allow' },
          ],
        };
        if (name === 'build' && !envOverride?.OPENCODE_CONFIG_CONTENT) {
          return { ok: true, stdout: JSON.stringify(baseline), stderr: '' };
        }
        const overlay = JSON.parse(envOverride?.OPENCODE_CONFIG_CONTENT ?? '{}') as {
          permission?: Record<string, string | Record<string, string>>;
          agent?: Record<string, { permission?: Record<string, string | Record<string, string>> }>;
        };
        const flatten = (permissions?: Record<string, string | Record<string, string>>) => Object.entries(permissions ?? {}).flatMap(([permission, patterns]) =>
          typeof patterns === 'string'
            ? [{ permission, pattern: '*', action: patterns }]
            : Object.entries(patterns).map(([pattern, action]) => ({ permission, pattern, action })));
        const effective = [
          ...baseline.permission,
          ...flatten(overlay.permission),
          ...flatten(overlay.agent?.[name]?.permission),
        ];
        return {
          ok: true,
          stdout: JSON.stringify({
            ...baseline, name, permission: effective,
            model: { providerID: 'opencode', modelID: 'fixture-opencode-model' },
          }),
          stderr: '',
        };
      }
      if (args[1] === 'debug' && args[2] === 'paths') {
        return { ok: true, stdout: envOverride?.XDG_STATE_HOME ?? '', stderr: '' };
      }
      return { ok: false, stdout: '', stderr: '' };
    }, () => true);
    expect(result).toMatchObject({ status: 'ok', evidence: { exactContext: true } });
    expect(calls).toContainEqual([FIXTURE_OPENCODE_BIN, 'debug', 'config']);
    expect(calls.filter((args) => args[1] === 'debug' && args[2] === 'agent')).toHaveLength(4);
    expect(calls).toContainEqual([FIXTURE_OPENCODE_BIN, 'debug', 'agent', 'general']);
    expect(calls).toContainEqual([FIXTURE_OPENCODE_BIN, 'debug', 'agent', 'explore']);
    expect(calls).toContainEqual([FIXTURE_OPENCODE_BIN, 'debug', 'paths']);
  });
  it('probe surface equals spawn surface', async () => {
    const profile = resolveSemanticExecutorProfile({ surface: 'task', names: profileNamesForTask('t2'), env: opencodeProfileEnv('t2') });
    if (!profile.ok) throw new Error('semantic profile should be ok');
    const invocation = buildExecutorCommand(profile.profile);
    expect(invocation.command).toContain(`--agent '${invocation.agentName}'`);
    expect(invocation.command).not.toContain('--model');
    expect(invocation.command).not.toContain('--variant');
    expect(invocation.inlineConfigJson).toContain('"model":"fixture-opencode-model"');
    expect(invocation.inlineConfigJson).toContain('"variant":"fixture-opencode-effort"');
    const probes = EXECUTOR_FAMILY_DESCRIPTORS.opencode.capabilityProbeCommands;
    expect(probes.length).toBe(2);
    for (const probe of probes) {
      const probeStr = probe.join(' ');
      expect(probeStr).not.toMatch(/\brun\b/);
      expect(['--help', 'models', 'debug'].some((k) => probeStr.includes(k))).toBe(true);
    }
    expect(probes).toContainEqual(['opencode', '--help']);
    expect(probes).toContainEqual(['opencode', 'models', '--verbose']);
    expect(probes.some((probe) => probe[1] === 'debug')).toBe(false);
    expect(invocation.command).toContain('opencode');
    expect(probes[0]?.join(' ')).toContain('opencode');
  });

  it('projects resolved Agent.Info into a config-valid baseline overlay with terminal browser denies', () => {
    const invocation = buildOpenCodeAgentOverlay({
      executable: FIXTURE_OPENCODE_BIN, agentName: 'pack-opk-fixture',
      baseline: {
        name: 'build', native: true, mode: 'primary', topP: 0.8,
        prompt: 'fixture prompt', options: { temperature: 0.2 },
        permission: [
          { permission: 'edit', pattern: '*', action: 'allow' },
          { permission: 'bash', pattern: '*', action: 'ask' },
        ],
      },
      model: 'fixture/provider-model', effort: 'high',
    });
    const config = JSON.parse(invocation.inlineConfigJson ?? '{}') as {
      permission?: Record<string, unknown>;
      agent?: Record<string, Record<string, unknown>>;
    };
    const agent = config.agent?.['pack-opk-fixture'];
    expect(config.permission).toEqual(FIXTURE_FORBIDDEN_OPEN_CODE_PERMISSIONS);
    expect(config.agent?.general?.permission).toEqual(config.permission);
    expect(config.agent?.explore?.permission).toEqual(config.permission);
    expect(agent).toMatchObject({
      model: 'fixture/provider-model', variant: 'high', mode: 'primary',
      top_p: 0.8, prompt: 'fixture prompt',
    });
    expect(agent?.permission).toMatchObject({
      edit: 'allow',
      bash: FIXTURE_FORBIDDEN_OPEN_CODE_PERMISSIONS.bash,
      codex: { '*': 'deny' }, 'agent-launch': { '*': 'deny' },
      skill: { 'browser-skill': 'deny' },
      read: { '*.env': 'deny', '*.env.*': 'deny' },
    });
    expect(openCodeFleetBrowserDenyRulesAreTerminal(agent?.permission)).toBe(true);
    expect(agent).not.toHaveProperty('native');
    expect(agent).not.toHaveProperty('name');
    expect(openCodeAgentSemantics({ ...agent, name: 'pack-opk-fixture', model: { providerID: 'fixture', modelID: 'provider-model' }, variant: 'high', native: false }))
      .toBe(openCodeAgentSemantics({ name: 'build', native: true, mode: 'primary', topP: 0.8, prompt: 'fixture prompt', options: { temperature: 0.2 }, permission: agent?.permission }));
  });


  it('retains inherited Bash grants and denies common launcher-containing commands while preserving non-shell permissions', () => {
    const invocation = buildOpenCodeAgentOverlay({
      executable: FIXTURE_OPENCODE_BIN, agentName: 'pack-opk-fixture',
      baseline: {
        name: 'build', prompt: 'original prompt', mode: 'primary',
        permission: [
          { permission: 'bash', pattern: 'bsk*', action: 'allow' },
          { permission: 'bash', pattern: 'git *', action: 'allow' },
          { permission: 'bash', pattern: '*', action: 'allow' },
          { permission: 'skill', pattern: 'browser-skill', action: 'allow' },
          { permission: 'skill', pattern: 'fixture-safe', action: 'allow' },
          { permission: 'skill', pattern: '*', action: 'allow' },
          { permission: 'edit', pattern: '*', action: 'allow' },
          { permission: 'read', pattern: '*', action: 'allow' },
          { permission: 'read', pattern: '*.env', action: 'ask' },
          { permission: 'read', pattern: '*.env.*', action: 'ask' },
          { permission: 'read', pattern: '*.env.example', action: 'allow' },
          { permission: 'read', pattern: 'README.md', action: 'allow' },
        ],
      },
      model: 'fixture/provider-model', effort: 'high',
    });
    const parsed = JSON.parse(invocation.inlineConfigJson ?? '{}') as {
      permission?: Record<string, Record<string, unknown>>;
      agent: Record<string, {
        model: string; variant: string; prompt: string;
        permission: { bash: Record<string, unknown>; skill: Record<string, unknown>; read: Record<string, string>; edit: string };
      }>
    };
    const agent = parsed.agent['pack-opk-fixture']!;
    const deniedBash = FIXTURE_FORBIDDEN_OPEN_CODE_BASH;
    expect(agent.model).toBe('fixture/provider-model');
    expect(agent.variant).toBe('high');
    expect(agent.prompt).toBe('original prompt');
    expect(Object.entries(agent.permission.bash).slice(-deniedBash.length))
      .toEqual(deniedBash.map((pattern) => [pattern, 'deny']));
    expect(agent.permission.bash['*']).toBe('allow');
    expect(agent.permission.bash['git *']).toBe('allow');
    const bashAction = (command: string) => Object.entries(agent.permission.bash)
      .filter(([pattern]) => new RegExp('^' + pattern.replaceAll('.', '\\.').replaceAll('*', '.*')
        .replaceAll('?', '.') + '$', 'u').test(command)).at(-1)?.[1];
    expect(bashAction('git status')).toBe('allow');
    for (const wrapped of [
      'env -i codex exec', "sh -c 'codex exec dangerous'", '/usr/local/bin/codex exec',
      'env -i agent-launch --help', "sh -c 'agent-launch dangerous'", '/usr/local/bin/agent-launch dangerous',
    ]) expect(bashAction(wrapped), wrapped).toBe('deny');
    expect(agent.permission.skill).toEqual({ 'fixture-safe': 'allow', '*': 'allow', 'browser-skill': 'deny' });
    expect(agent.permission.edit).toBe('allow');
    const readRules = Object.entries(agent.permission.read);
    expect(readRules).toEqual([
      ['*', 'allow'],
      ['*.env.example', 'allow'],
      ['README.md', 'allow'],
      ['*.env', 'deny'],
      ['*.env.*', 'deny'],
    ]);
    const matchingReadRule = (path: string) => readRules.filter(([pattern]) =>
      new RegExp('^' + pattern.replaceAll('.', '\\.').replaceAll('*', '.*') + '$', 'u').test(path)).at(-1);
    for (const path of ['.env', 'sub/.env', '.env.local', 'sub/.env.local', 'sub/.env.example']) {
      expect(matchingReadRule(path)?.[1]).toBe('deny');
    }
    expect(matchingReadRule('README.md')).toEqual(['README.md', 'allow']);
    expect(parsed.permission).toEqual(FIXTURE_FORBIDDEN_OPEN_CODE_PERMISSIONS);
    expect(openCodeFleetBrowserDenyRulesAreTerminal(agent.permission)).toBe(true);
  });


  it.each([
    ['unchanged', true],
    ['prompt', false],
    ['edit', false],
    ['bash', false],
    ['bash-order', false],
    ['skill', false],
    ['missing-read-deny', false],
    ['non-terminal-read-deny', false],
    ['subagent-read-deny', false],
    ['subagent-bash', false],
    ['subagent-skill', false],
    ['model', false],
    ['effort', false],
  ] as const)('contextual finalization permits only the intended narrowed policy: %s', async (drift, accepted) => {
    const sandbox = mkdtempSync(join(tmpdir(), 'opk2437-offline-'));
    vi.stubEnv('XDG_CONFIG_HOME', sandbox);
    vi.stubEnv('OPENCODE_CONFIG_DIR', join(sandbox, 'opencode'));
    vi.stubEnv('OPENCODE_CONFIG', join(sandbox, 'synthetic.json'));
    try {
      const profile = await resolveLiveExecutorProfile('t2', opencodeProfileEnv('t2'), undefined, async (args) => opencodeProbeResult(args));
      if (profile.status !== 'ok') throw new Error('synthetic OpenCode profile should resolve');
      const baseline = {
        name: 'build', mode: 'primary', prompt: 'original prompt', topP: 0.8,
        options: { temperature: 0.2 },
        model: { providerID: 'opencode', modelID: 'fixture-opencode-model' },
        variant: 'fixture-opencode-effort',
        permission: [
          { permission: 'edit', pattern: '*', action: 'allow' },
          { permission: 'bash', pattern: 'bsk*', action: 'allow' },
          { permission: 'bash', pattern: '*', action: 'allow' },
          { permission: 'skill', pattern: 'browser-skill', action: 'allow' },
          { permission: 'skill', pattern: '*', action: 'allow' },
        ],
      };
      type SyntheticRule = { permission: string; pattern: string; action: string };
      const flatten = (permission?: Record<string, unknown>): SyntheticRule[] => Object.entries(permission ?? {}).flatMap(([scope, patterns]) =>
        typeof patterns === 'string'
          ? [{ permission: scope, pattern: '*', action: patterns }]
          : patterns && typeof patterns === 'object'
            ? Object.entries(patterns).map(([pattern, action]) => ({ permission: scope, pattern, action: String(action) }))
            : []);
      const baselineRules: SyntheticRule[] = baseline.permission;
      const result = await finalizeOpenCodeExecutorProfile(profile.value, join(sandbox, 'worktree'),
        async (args, _timeoutMs, envOverride) => {
          if (args[2] === 'config') return { ok: true, stdout: JSON.stringify({ default_agent: 'build' }), stderr: '' };
          if (args[2] === 'paths') return { ok: true, stdout: envOverride?.XDG_STATE_HOME ?? '', stderr: '' };
          if (args[2] === 'agent' && args[3] === 'build') return { ok: true, stdout: JSON.stringify(baseline), stderr: '' };
          if (args[2] === 'agent') {
            const name = args[3] ?? '';
            const inline = JSON.parse(envOverride?.OPENCODE_CONFIG_CONTENT ?? '{}') as {
              permission?: Record<string, unknown>;
              agent?: Record<string, { permission?: Record<string, unknown> }>;
            };
            const isChild = name === 'general' || name === 'explore';
            const globalRules = flatten(inline.permission);
            const agentRules = flatten(inline.agent?.[name]?.permission);
            if (drift === 'bash-order' && !isChild) {
              // A later wildcard allow must never overrule fail-closed Bash.
              agentRules.push({ permission: 'bash', pattern: '*', action: 'allow' });
            }
            const removeOne = (source: SyntheticRule[], scope: string, pattern: string) => {
              const index = source.findIndex((rule) => rule.permission === scope && rule.pattern === pattern);
              if (index >= 0) source.splice(index, 1);
            };
            if (drift === 'bash' && !isChild) {
              removeOne(globalRules, 'bash', 'bsk *');
              removeOne(agentRules, 'bash', 'bsk *');
            }
            if (drift === 'skill' && !isChild) {
              removeOne(globalRules, 'skill', 'browser-skill');
              removeOne(agentRules, 'skill', 'browser-skill');
            }
            if (drift === 'missing-read-deny' && !isChild) {
              removeOne(globalRules, 'read', '*.env.*');
              removeOne(agentRules, 'read', '*.env.*');
            }
            if (drift === 'non-terminal-read-deny' && !isChild) {
              agentRules.push({ permission: 'read', pattern: '*', action: 'allow' });
            }
            if (drift === 'subagent-read-deny' && name === 'general') {
              removeOne(globalRules, 'read', '*.env.*');
              removeOne(agentRules, 'read', '*.env.*');
            }
            if (drift === 'subagent-bash' && name === 'general') {
              removeOne(globalRules, 'bash', 'bsk *');
              removeOne(agentRules, 'bash', 'bsk *');
            }
            if (drift === 'subagent-skill' && name === 'explore') {
              removeOne(globalRules, 'skill', 'browser-skill');
              removeOne(agentRules, 'skill', 'browser-skill');
            }
            // A new explicit Bash ruleset replaces the inherited Bash scope:
            // the native contextual projection must not resurrect broad Bash
            // allows removed by the fail-closed overlay.
            const rules = [...baselineRules.filter((rule) => rule.permission !== 'bash'),
              ...globalRules, ...agentRules];
            if (drift === 'edit' && !isChild) {
              const edit = [...rules].reverse().find((rule) => rule.permission === 'edit');
              if (edit) edit.action = 'deny';
            }
            const resolved = {
              ...baseline, name, permission: rules,
              prompt: drift === 'prompt' ? 'changed prompt' : baseline.prompt,
              model: { providerID: 'opencode', modelID: drift === 'model' ? 'different-model' : 'fixture-opencode-model' },
              variant: drift === 'effort' ? 'other-effort' : 'fixture-opencode-effort',
            };
            return { ok: true, stdout: JSON.stringify(resolved), stderr: '' };
          }
          return { ok: false, stdout: '', stderr: 'unexpected synthetic probe' };
        }, () => true);
      expect(result.status).toBe(accepted ? 'ok' : 'continue');
      if (!accepted) expect(result).toMatchObject({ status: 'continue', cause: 'executor_effort_channel_unavailable' });
    } finally {
      vi.unstubAllEnvs();
      rmSync(sandbox, { recursive: true, force: true });
    }
  });

  it('encodes duplicate star permission rules as a last-wins string action', () => {
    const config = openCodeAgentConfigFromInfo({
      mode: 'primary',
      permission: [
        { permission: 'question', pattern: '*', action: 'deny' },
        { permission: 'question', pattern: '*', action: 'allow' },
      ],
    });
    expect(config.permission).toEqual({ question: 'allow' });
  });

  it('keeps permission-rule order in overlay semantics because deny precedence is ordered', () => {
    const first = [
      { permission: 'edit', pattern: '*', action: 'allow' },
      { permission: 'bash', pattern: '*', action: 'ask' },
    ];
    const reversed = [...first].reverse();
    expect(openCodeAgentSemantics({ mode: 'primary', permission: first }))
      .not.toBe(openCodeAgentSemantics({ mode: 'primary', permission: reversed }));
  });

  it('agent config effort channel', async () => {
    const env = opencodeProfileEnv('t2');
    const admitted = await resolveLiveExecutorProfile('t2', env, undefined, async (args) => opencodeProbeResult(args, true));
    expect(admitted).toMatchObject({ status: 'ok' });
    const missingVariant = await resolveLiveExecutorProfile('t2', env, undefined, async (args) => opencodeProbeResult(args, false));
    expect(missingVariant).toMatchObject({ status: 'ok' });
    const differentVariant = await resolveLiveExecutorProfile('t2', env, undefined, async (args) => {
      if (args[0] === 'opencode' && args[1] === 'debug' && args[2] === 'agent') {
        return { ok: true, stdout: JSON.stringify({ model: { providerID: 'opencode', modelID: 'fixture-opencode-model' }, variant: 'different-effort' }), stderr: '' };
      }
      return opencodeProbeResult(args, true);
    });
    expect(differentVariant).toMatchObject({ status: 'ok' });
    const failedProbe = await resolveLiveExecutorProfile('t2', env, undefined, async (args) => {
      if (args[0] === 'opencode' && args[1] === 'debug' && args[2] === 'agent') return { ok: false, stdout: '', stderr: '' };
      return opencodeProbeResult(args, true);
    });
    expect(failedProbe).toMatchObject({ status: 'ok' });
  });

  it('production resolveProfile route-unavailable blocks manager Task and all later effects', async () => {
    let managerTaskCreates = 0;
    let worktrees = 0;
    let spawns = 0;
    let supervisedStarts = 0;
    const input: LaunchInput = {
      projectId: 'orchestrator-pack',
      repository: 'chetwerikoff/orchestrator-pack', workClass: 'manager', runId: 'run-1', managerBrief: 'abstract brief',
      worktreeName: 'manager-worktree', env: opencodeProfileEnv('manager'),
    };
    const base = deps({
      onWorktree: () => { worktrees += 1; },
      onSupervised: () => { supervisedStarts += 1; },
      adapter: runtimeAdapter({ onSpawn: () => { spawns += 1; } }),
    });
    const result = await runSupervisedTaskLaunchAssistant(input, {
      ...base,
      resolveProfile: (workClass, env, startMode) => resolveLiveExecutorProfile(
        workClass,
        env,
        startMode,
        async (args) => {
          if (args[0] === FIXTURE_OPENCODE_BIN && args.length === 2 && args[1] === '--help') {
            return { ok: true, stdout: 'Usage: opencode --variant NAME\n' };
          }
          return opencodeProbeResult(args, true);
        },
      ),
      createManagerTask: async () => {
        managerTaskCreates += 1;
        return { status: 'ok', value: { taskId: 'task-created', status: 'ready' } };
      },
    });
    expect(result).toMatchObject({
      outcome: 'continue', stage: 'executor_profile', observedCause: 'executor_route_unavailable',
    });
    expect(managerTaskCreates).toBe(0);
    expect(worktrees).toBe(0);
    expect(spawns).toBe(0);
    expect(supervisedStarts).toBe(0);
  });

  it('manager proves exact current Run before Task membership/effects', async () => {
    let worktrees = 0;
    const result = await runSupervisedTaskLaunchAssistant(launchInput('manager'), deps({
      managerRun: { status: 'ok', value: { runId: 'other-run' } }, onWorktree: () => { worktrees += 1; },
    }));
    expect(result).toMatchObject({ outcome: 'continue', stage: 'manager_run', observedCause: 'manager_run_mismatch' });
    if (result.outcome === 'continue') {
      expect(result.timings.at(-1)).toMatchObject({ stage: 'manager_run', outcome: 'continued' });
    }
    expect(worktrees).toBe(0);
  });

  it('manager existing Task requires exact Task-to-Run membership', async () => {
    let worktrees = 0;
    const result = await runSupervisedTaskLaunchAssistant(launchInput('manager'), deps({
      managerMembership: { status: 'continue', cause: 'manager_task_membership_absent', actor: 'manager', evidence: { matchCount: 0 },
        nextAction: { kind: 'reconcile_manager_task' } }, onWorktree: () => { worktrees += 1; },
    }));
    expect(result).toMatchObject({ outcome: 'continue', stage: 'manager_task', observedCause: 'manager_task_membership_absent' });
    expect(worktrees).toBe(0);
  });

  it('prepends the newline-terminated canonical manager preamble to a fresh manager brief', async () => {
    expect(MANAGER_PREAMBLE_FIXTURE.endsWith('\n')).toBe(true);
    expect(MANAGER_PREAMBLE_FIXTURE.endsWith('\n\n')).toBe(false);
    let createdBrief = '';
    await runSupervisedTaskLaunchAssistant({
      repository: 'chetwerikoff/orchestrator-pack',
      projectId: 'orchestrator-pack',
      workClass: 'manager',
      runId: 'run-1',
      managerBrief: 'ordinary delta',
      worktreeName: 'manager-worktree',
      env: profileEnv(),
    }, deps({ onManagerCreate: (brief) => { createdBrief = brief; } }));
    expect(createdBrief).toBe(`${MANAGER_PREAMBLE_FIXTURE}\nordinary delta`);
  });

  it('leaves an exact newline-terminated manager preamble unchanged for ordinary work', async () => {
    expect(MANAGER_PREAMBLE_FIXTURE.match(/\bfirefighter\b/giu)).toHaveLength(2);
    const alreadyPrepared = `${MANAGER_PREAMBLE_FIXTURE}\nordinary delta`;
    let createdBrief = '';
    await runSupervisedTaskLaunchAssistant({
      repository: 'chetwerikoff/orchestrator-pack',
      projectId: 'orchestrator-pack',
      workClass: 'manager',
      issueNumber: 2385,
      runId: 'run-1',
      managerBrief: alreadyPrepared,
      worktreeName: 'manager-worktree',
      env: profileEnv(),
    }, deps({
      managerIssueTitle: { status: 'ok', value: 'ordinary manager issue' },
      onManagerCreate: (brief) => { createdBrief = brief; },
    }));
    expect(createdBrief).toBe(alreadyPrepared);
  });

  it('inserts the newline-terminated firefighter prompt after an exact canonical manager preamble', async () => {
    expect(FIREFIGHTER_PROMPT_FIXTURE.endsWith('\n')).toBe(true);
    expect(FIREFIGHTER_PROMPT_FIXTURE.endsWith('\n\n')).toBe(false);
    const delta = 'firefighter repair launch';
    let createdBrief = '';
    await runSupervisedTaskLaunchAssistant({
      repository: 'chetwerikoff/orchestrator-pack',
      projectId: 'orchestrator-pack',
      workClass: 'manager',
      runId: 'run-1',
      managerBrief: `${MANAGER_PREAMBLE_FIXTURE}\n${delta}`,
      worktreeName: 'manager-worktree',
      env: profileEnv(),
    }, deps({ onManagerCreate: (brief) => { createdBrief = brief; } }));
    expect(createdBrief).toBe(
      `${MANAGER_PREAMBLE_FIXTURE}\n${FIREFIGHTER_PROMPT_FIXTURE}\n${delta}`,
    );
  });

  it.each([
    ['heading trailing whitespace', MANAGER_PREAMBLE_FIXTURE.replace(
      '# Manager launch preamble',
      '# Manager launch preamble   ',
    )],
    ['CRLF preamble', MANAGER_PREAMBLE_FIXTURE.replaceAll('\n', '\r\n')],
    ['edited whitespace', MANAGER_PREAMBLE_FIXTURE.replace('Manager work', 'Manager  work')],
    ['older preamble body', OLDER_MANAGER_PREAMBLE_FIXTURE],
  ] as const)('passes an already-headed ordinary noncanonical manager brief through unchanged: %s', async (_label, preamble) => {
    let createdBrief = '';
    await runSupervisedTaskLaunchAssistant({
      repository: 'chetwerikoff/orchestrator-pack',
      projectId: 'orchestrator-pack',
      workClass: 'manager',
      issueNumber: 2385,
      runId: 'run-1',
      managerBrief: `${preamble}\nordinary delta`,
      worktreeName: 'manager-worktree',
      env: profileEnv(),
    }, deps({
      managerIssueTitle: { status: 'ok', value: 'ordinary manager issue' },
      onManagerCreate: (brief) => { createdBrief = brief; },
    }));
    expect(createdBrief).toBe(`${preamble}\nordinary delta`);
  });

  it.each([
    ['heading trailing whitespace', MANAGER_PREAMBLE_FIXTURE.replace(
      '# Manager launch preamble',
      '# Manager launch preamble   ',
    )],
    ['CRLF preamble', MANAGER_PREAMBLE_FIXTURE.replaceAll('\n', '\r\n')],
    ['edited whitespace', MANAGER_PREAMBLE_FIXTURE.replace('Manager work', 'Manager  work')],
    ['older preamble content', OLDER_MANAGER_PREAMBLE_FIXTURE],
  ] as const)('fails closed for firefighter composition with a noncanonical manager preamble: %s', async (_label, preamble) => {
    let taskCreates = 0;
    const result = await runSupervisedTaskLaunchAssistant({
      repository: 'chetwerikoff/orchestrator-pack',
      projectId: 'orchestrator-pack',
      workClass: 'manager',
      runId: 'run-1',
      managerBrief: `${preamble}\nfirefighter repair launch`,
      worktreeName: 'manager-worktree',
      env: profileEnv(),
    }, deps({ onManagerCreate: () => { taskCreates += 1; } }));
    expect(result).toMatchObject({
      outcome: 'continue',
      stage: 'manager_task',
      observedCause: 'manager_brief_preamble_noncanonical',
      evidence: { template: 'manager-preamble.md' },
    });
    expect(taskCreates).toBe(0);
  });

  it('prepends the canonical manager preamble when the existing first heading is different', async () => {
    const brief = '# Different manager heading\n\nordinary delta';
    let createdBrief = '';
    await runSupervisedTaskLaunchAssistant({
      repository: 'chetwerikoff/orchestrator-pack',
      projectId: 'orchestrator-pack',
      workClass: 'manager',
      runId: 'run-1',
      managerBrief: brief,
      worktreeName: 'manager-worktree',
      env: profileEnv(),
    }, deps({ onManagerCreate: (created) => { createdBrief = created; } }));
    expect(createdBrief).toBe(`${MANAGER_PREAMBLE_FIXTURE}\n${brief}`);
  });

  it('orders manager preamble then firefighter prompt for firefighter title or delta detection', async () => {
    const created: string[] = [];
    const base: LaunchInput = {
      repository: 'chetwerikoff/orchestrator-pack',
      projectId: 'orchestrator-pack',
      workClass: 'manager',
      runId: 'run-1',
      managerBrief: 'delta only',
      worktreeName: 'manager-worktree',
      env: profileEnv(),
    };
    await runSupervisedTaskLaunchAssistant({ ...base, issueNumber: 2385 }, deps({
      managerIssueTitle: { status: 'ok', value: 'firefighter repair launch' },
      onManagerCreate: (brief) => { created.push(brief); },
    }));
    await runSupervisedTaskLaunchAssistant({ ...base, managerBrief: 'firefighter repair launch' }, deps({
      onManagerCreate: (brief) => { created.push(brief); },
    }));
    expect(created).toEqual([
      `${MANAGER_PREAMBLE_FIXTURE}\n${FIREFIGHTER_PROMPT_FIXTURE}\ndelta only`,
      `${MANAGER_PREAMBLE_FIXTURE}\n${FIREFIGHTER_PROMPT_FIXTURE}\nfirefighter repair launch`,
    ]);
  });

  it('canonical manager CLI carries the existing Issue into title-based firefighter classification', async () => {
    const parsedInput = parseLaunchAssistantCli([
      '--project', 'orchestrator-pack',
      '--work-class', 'manager',
      '--issue-number', '2385',
      '--run', 'run-1',
      '--manager-brief', 'ordinary delta',
      '--worktree-name', 'manager-worktree',
    ], {}, () => ({
      projectId: 'orchestrator-pack',
      repository: 'chetwerikoff/orchestrator-pack',
      primaryRoot: '/fixture/target-root',
      defaultBranch: 'main',
    } as ReturnType<typeof import('../lib/target-context.ts').resolveTargetContext>));
    const input: LaunchInput = { ...parsedInput, env: profileEnv(), startMode: 'exact_terminal_worktree' };
    let createdBrief = '';
    const result = await runSupervisedTaskLaunchAssistant(input, deps({
      managerIssueTitle: { status: 'ok', value: 'repair firefighter launch' },
      onManagerCreate: (brief) => { createdBrief = brief; },
    }));
    expect(result.outcome).toBe('ready');
    expect(input.issueNumber).toBe(2385);
    expect(createdBrief).toBe(`${MANAGER_PREAMBLE_FIXTURE}\n${FIREFIGHTER_PROMPT_FIXTURE}\nordinary delta`);
  });

  it('leaves an already-present newline-terminated firefighter prompt unchanged', async () => {
    const alreadyPrepared = `${MANAGER_PREAMBLE_FIXTURE}\n${FIREFIGHTER_PROMPT_FIXTURE}\nfirefighter: existing delta`;
    let createdBrief = '';
    await runSupervisedTaskLaunchAssistant({
      repository: 'chetwerikoff/orchestrator-pack',
      projectId: 'orchestrator-pack',
      workClass: 'manager',
      runId: 'run-1',
      managerBrief: alreadyPrepared,
      worktreeName: 'manager-worktree',
      env: profileEnv(),
    }, deps({ onManagerCreate: (brief) => { createdBrief = brief; } }));
    expect(createdBrief).toBe(alreadyPrepared);
  });

  it('leaves a complete firefighter prompt section anywhere in the recognized delta unchanged', async () => {
    const delta = `firefighter repair context before the existing section

${FIREFIGHTER_PROMPT_FIXTURE}
context after the existing section`;
    const alreadyPrepared = `${MANAGER_PREAMBLE_FIXTURE}\n${delta}`;
    let createdBrief = '';
    await runSupervisedTaskLaunchAssistant({
      repository: 'chetwerikoff/orchestrator-pack',
      projectId: 'orchestrator-pack',
      workClass: 'manager',
      runId: 'run-1',
      managerBrief: alreadyPrepared,
      worktreeName: 'manager-worktree',
      env: profileEnv(),
    }, deps({ onManagerCreate: (brief) => { createdBrief = brief; } }));
    expect(createdBrief).toBe(alreadyPrepared);
  });

  it('does not mistake an incidental firefighter prompt phrase for its Markdown heading', async () => {
    const delta = `firefighter repair launch

The words Firefighter universal appear here only as prose.`;
    let createdBrief = '';
    await runSupervisedTaskLaunchAssistant({
      repository: 'chetwerikoff/orchestrator-pack',
      projectId: 'orchestrator-pack',
      workClass: 'manager',
      runId: 'run-1',
      managerBrief: `${MANAGER_PREAMBLE_FIXTURE}\n${delta}`,
      worktreeName: 'manager-worktree',
      env: profileEnv(),
    }, deps({ onManagerCreate: (brief) => { createdBrief = brief; } }));
    expect(createdBrief).toBe(
      `${MANAGER_PREAMBLE_FIXTURE}\n${FIREFIGHTER_PROMPT_FIXTURE}\n${delta}`,
    );
  });


  it('fails closed before Task-create when the firefighter template is unavailable', async () => {
    let taskCreates = 0;
    const result = await runSupervisedTaskLaunchAssistant({
      repository: 'chetwerikoff/orchestrator-pack',
      projectId: 'orchestrator-pack',
      workClass: 'manager',
      runId: 'run-1',
      managerBrief: 'firefighter repair launch',
      worktreeName: 'manager-worktree',
      env: profileEnv(),
    }, deps({
      firefighterTemplate: {
        status: 'continue',
        cause: 'manager_brief_template_unavailable',
        actor: 'operator',
        evidence: { template: 'ff-prompt-universal.md', errorCode: 'ENOENT' },
        nextAction: { kind: 'reconcile_manager_task', note: 'restore canonical firefighter template' },
      },
      onManagerCreate: () => { taskCreates += 1; },
    }));
    expect(result).toMatchObject({
      outcome: 'continue',
      stage: 'manager_task',
      observedCause: 'manager_brief_template_unavailable',
      evidence: { template: 'ff-prompt-universal.md', errorCode: 'ENOENT' },
    });
    expect(taskCreates).toBe(0);
  });

  it('blocks Task-create when live Issue title classification cannot be read', async () => {
    let taskCreates = 0;
    const result = await runSupervisedTaskLaunchAssistant({
      repository: 'chetwerikoff/orchestrator-pack',
      projectId: 'orchestrator-pack',
      workClass: 'manager',
      issueNumber: 2385,
      runId: 'run-1',
      managerBrief: 'ordinary delta',
      worktreeName: 'manager-worktree',
      env: profileEnv(),
    }, deps({
      managerIssueTitle: {
        status: 'continue',
        cause: 'manager_issue_title_unavailable',
        actor: 'provider',
        evidence: { repository: 'chetwerikoff/orchestrator-pack', issueNumber: 2385 },
        nextAction: { kind: 'reconcile_manager_task', note: 'restore Issue title read' },
      },
      onManagerCreate: () => { taskCreates += 1; },
    }));
    expect(result).toMatchObject({
      outcome: 'continue',
      stage: 'manager_task',
      observedCause: 'manager_issue_title_unavailable',
    });
    expect(taskCreates).toBe(0);
  });

  it('production template reader fails closed for ENOENT and empty files', () => {
    const directory = mkdtempSync(join(tmpdir(), 'opk-manager-brief-'));
    try {
      const missing = readManagerBriefTemplateFromDisk('manager-preamble.md', directory);
      expect(missing).toMatchObject({
        status: 'continue',
        cause: 'manager_brief_template_unavailable',
        evidence: {
          template: 'manager-preamble.md',
          path: join(directory, 'manager-preamble.md'),
          errorCode: 'ENOENT',
        },
      });

      writeFileSync(join(directory, 'manager-preamble.md'), '', 'utf8');
      const empty = readManagerBriefTemplateFromDisk('manager-preamble.md', directory);
      expect(empty).toMatchObject({
        status: 'continue',
        cause: 'manager_brief_template_unavailable',
        evidence: {
          template: 'manager-preamble.md',
          path: join(directory, 'manager-preamble.md'),
          errorCode: 'empty',
        },
      });
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });

  it('fails closed before Task-create when a required canonical template is unavailable', async () => {
    let taskCreates = 0;
    const result = await runSupervisedTaskLaunchAssistant({
      repository: 'chetwerikoff/orchestrator-pack',
      projectId: 'orchestrator-pack',
      workClass: 'manager',
      runId: 'run-1',
      managerBrief: 'ordinary delta',
      worktreeName: 'manager-worktree',
      env: profileEnv(),
    }, deps({
      managerTemplate: {
        status: 'continue',
        cause: 'manager_brief_template_unavailable',
        actor: 'operator',
        evidence: { template: 'manager-preamble.md', errorCode: 'ENOENT' },
        nextAction: { kind: 'reconcile_manager_task', note: 'restore canonical template' },
      },
      onManagerCreate: () => { taskCreates += 1; },
    }));
    expect(result).toMatchObject({
      outcome: 'continue',
      stage: 'manager_task',
      observedCause: 'manager_brief_template_unavailable',
      evidence: { template: 'manager-preamble.md', errorCode: 'ENOENT' },
    });
    expect(taskCreates).toBe(0);
  });

  it('reconciles an unknown creation without replaying a transformed fresh manager brief', async () => {
    const input: LaunchInput = {
      repository: 'chetwerikoff/orchestrator-pack', workClass: 'manager', issueNumber: 2385, runId: 'run-1',
      projectId: 'orchestrator-pack',
      managerBrief: 'private brief payload', worktreeName: 'manager-worktree', env: profileEnv(),
    };
    let sentBrief = '';
    const result = await runSupervisedTaskLaunchAssistant(input, deps({
      managerIssueTitle: { status: 'ok', value: 'repair firefighter launch' },
      managerCreate: { status: 'continue', cause: 'manager_task_create_outcome_unknown', actor: 'provider',
        evidence: { requestId: 'req-1' }, nextAction: { kind: 'reconcile_manager_task', requestId: 'req-1', note: 'reconcile unknown create' } },
      onManagerCreate: (brief) => { sentBrief = brief; },
    }));
    expect(sentBrief).toBe(`${MANAGER_PREAMBLE_FIXTURE}\n${FIREFIGHTER_PROMPT_FIXTURE}\nprivate brief payload`);
    expect(result).toMatchObject({ outcome: 'continue', stage: 'manager_task', observedCause: 'manager_task_create_outcome_unknown',
      nextAction: { kind: 'reconcile_manager_task', requestId: 'req-1' } });
    expect(JSON.stringify(result)).not.toContain('private brief payload');
  });

  it('represents outcome-unknown Task-create as reconciliation without replay authority', async () => {
    const calls: string[][] = [];
    const result = await createManagerTaskWithOrca('run-1', 'private brief payload', async (args) => {
      calls.push([...args]);
      return { ok: false, stdout: JSON.stringify({ ok: false, error: {
        code: 'operation_unknown', data: { requestId: 'req-1' },
      } }) };
    });
    expect(calls).toEqual([[
      'orca', 'orchestration', 'task-create', '--spec', 'private brief payload', '--run', 'run-1', '--full', '--json',
    ]]);
    expect(result).toMatchObject({
      status: 'continue', cause: 'manager_task_create_outcome_unknown', evidence: { requestId: 'req-1' },
      nextAction: { kind: 'reconcile_manager_task', requestId: 'req-1' },
    });
    if (result.status === 'continue') {
      expect(result.nextAction.command).toBeUndefined();
    }
    expect(JSON.stringify(result)).not.toContain('private brief payload');
  });

  it.each([
    ['mixed malformed orchestration alias', { orchestrationRequestId: 123, requestId: 'req-1' }],
    ['empty orchestration alias', { orchestrationRequestId: '', requestId: 'req-1' }],
    ['conflicting aliases', { orchestrationRequestId: 'req-2', requestId: 'req-1' }],
  ] as const)('retains generic reconciliation for malformed request-id aliases: %s', async (_label, recoveryData) => {
    const result = await createManagerTaskWithOrca('run-1', 'private brief payload', async () => ({
      ok: false,
      stdout: JSON.stringify({ ok: false, error: { code: 'operation_unknown', data: recoveryData } }),
    }));
    expect(result).toMatchObject({
      status: 'continue', cause: 'manager_task_create_failed_or_unknown',
      nextAction: { kind: 'reconcile_manager_task' },
    });
    if (result.status === 'continue') {
      expect(result.nextAction.requestId).toBeUndefined();
    }
  });

  it('early non-null Dispatch creates no worktree or terminal and makes no start', async () => {
    let worktrees = 0; let spawns = 0; let starts = 0;
    const result = await runSupervisedTaskLaunchAssistant(launchInput(), deps({ dispatch: [{ kind: 'present', dispatchId: 'dispatch-existing' }],
      onWorktree: () => { worktrees += 1; }, adapter: runtimeAdapter({ onSpawn: () => { spawns += 1; } }), onSupervised: () => { starts += 1; } }));
    expect(result).toMatchObject({ outcome: 'continue', stage: 'dispatch_admission_early', resources: { dispatchId: 'dispatch-existing' } });
    if (result.outcome === 'continue') {
      expect(result.timings.at(-1)).toMatchObject({ stage: 'dispatch_admission_early', outcome: 'continued' });
    }
    expect(worktrees).toBe(0); expect(spawns).toBe(0); expect(starts).toBe(0);
  });

  it('immediate pre-start Dispatch race is fenced before any terminal spawn and before worker-start', async () => {
    let spawns = 0; let starts = 0;
    const result = await runSupervisedTaskLaunchAssistant(launchInput(), deps({ dispatch: [{ kind: 'absent' }, { kind: 'present', dispatchId: 'dispatch-race' }],
      adapter: runtimeAdapter({ onSpawn: () => { spawns += 1; } }), onSupervised: () => { starts += 1; } }));
    expect(result).toMatchObject({ outcome: 'continue', stage: 'dispatch_admission_final', resources: { dispatchId: 'dispatch-race' } });
    if (result.outcome === 'continue') {
      expect(result.timings.at(-1)).toMatchObject({ stage: 'dispatch_admission_final', outcome: 'continued' });
    }
    expect(spawns).toBe(0); expect(starts).toBe(0);
  });

  const c1Target = () => ({
    projectId: 'orchestrator-pack', repository: 'chetwerikoff/orchestrator-pack',
    primaryRoot: '/tmp/opk-2717-primary', defaultBranch: 'main',
  } as ReturnType<typeof import('../lib/target-context.ts').resolveTargetContext>);

  it.each([
    ['early', [{ kind: 'present', dispatchId: 'dispatch-old', status: 'completed' }] as DispatchObservation[], 'dispatch_admission_early'],
    ['final', [{ kind: 'absent' }, { kind: 'present', dispatchId: 'dispatch-old', status: 'completed' }] as DispatchObservation[], 'dispatch_admission_final'],
  ] as const)('#2788 %s absent-assignment same-Task successor refuses with a conditional new-Task route', async (_when, dispatch, stage) => {
    let spawns = 0; let starts = 0;
    const result = await runSupervisedTaskLaunchAssistant({ ...launchInput(), projectId: 'orchestrator-pack' }, deps({ dispatch: [...dispatch],
      adapter: runtimeAdapter({ onSpawn: () => { spawns += 1; } }), onSupervised: () => { starts += 1; } }));
    expect(result).toMatchObject({
      outcome: 'continue', stage, observedCause: 'fresh_dispatch_not_absent',
      nextAction: { kind: 'start_new_task' }, resources: { dispatchId: 'dispatch-old' },
    });
    expect(spawns).toBe(0); expect(starts).toBe(0);
    if (result.outcome !== 'continue') throw new Error('expected refusal');
    expect(result.nextAction.note).toMatch(/coordinator must supply.*separately authorized new --task.*canonical numbered --worktree-name opk-orchestrator-pack-1479-worker\./u);
    expect(result.nextAction.note).not.toContain('original Run');
    expect(result.nextAction.note).toMatch(/one open same-repository Issue-closing PR/u);
    expect(result.nextAction.command).toBeUndefined();
  });

  it('#2788 coordinator supplies a complete fresh manager launch rather than executing a placeholder retry', async () => {
    let starts = 0;
    const refused = await runSupervisedTaskLaunchAssistant(
      { ...launchInput('manager'), projectId: 'orchestrator-pack' },
      deps({ dispatch: [{ kind: 'present', dispatchId: 'dispatch-old', status: 'completed' }] }));
    expect(refused).toMatchObject({ outcome: 'continue', nextAction: { kind: 'start_new_task' } });
    if (refused.outcome !== 'continue') throw new Error('expected refusal');
    expect(refused.nextAction.command).toBeUndefined();
    const parsed = parseLaunchAssistantCli([
      '--project', 'orchestrator-pack', '--issue-number', '1479', '--work-class', 'manager',
      '--run', 'run-1', '--manager-brief', 'fresh-brief', '--worktree-name', 'manager-new',
    ], {}, c1Target);
    expect(parsed).toMatchObject({ workClass: 'manager', runId: 'run-1', managerBrief: 'fresh-brief', worktreeName: 'manager-new' });
    expect(parsed.taskId).toBeUndefined();
    const started = await runSupervisedTaskLaunchAssistant({ ...parsed, env: profileEnv() }, deps({
      managerIssueTitle: { status: 'ok', value: 'repair launch' }, onSupervised: () => { starts += 1; } }));
    expect(started.outcome).toBe('ready');
    expect(starts).toBe(1);
  });

  it('#2788 rejects a live Issue holder before fresh manager Task/worktree/terminal effects', async () => {
    const effects: string[] = [];
    const current = { ...readyStart('task-old').assignment!, issueNumber: 1479, role: 'orchestrator' } as unknown as WorkerAssignment;
    const input = { ...launchInput('manager'), taskId: undefined, worktreeSelector: undefined,
      managerBrief: 'new manager', worktreeName: 'fresh-manager', baseBranch: 'origin/main' };
    const result = await runSupervisedTaskLaunchAssistant(input, deps({ currentAssignment: current,
      onManagerCreate: () => { effects.push('task-create'); },
      onWorktree: () => { effects.push('worktree-create'); },
      adapter: runtimeAdapter({ onSpawn: () => { effects.push('terminal-create'); } }),
      onSupervised: () => { effects.push('worker-start'); },
    }));
    expect(result).toMatchObject({ outcome: 'continue', observedCause: 'fresh_manager_issue_assignment_present' });
    expect(effects).toEqual([]);
  });

  describe('#2970 settled same-Issue holder', () => {
    const publishHolder = (file: string, taskId: string, bindingKey: string) => publishCurrentWorkerAssignment({
      file, projectId: 'orchestrator-pack', repository: 'chetwerikoff/orchestrator-pack', issueNumber: 1479,
      taskId, bindingKey, role: 'orchestrator', kind: 'local', provider: 'orca' });
    const freshInput = () => ({ ...launchInput('manager'), taskId: undefined, worktreeSelector: undefined,
      managerBrief: 'new manager', worktreeName: 'fresh-manager', baseBranch: 'origin/main' });
    const holderDeps = (file: string, adapter: RuntimeAdapter, firstRead?: WorkerAssignment): LaunchDependencies => {
      let reads = 0;
      return {
        ...deps({ adapter }),
        assignmentStoreFile: file,
        readCurrentAssignment: (issue) => reads++ === 0 && firstRead
          ? firstRead
          : observeSelectedIssueAssignment(file, issue, 'orchestrator-pack', 'chetwerikoff/orchestrator-pack'),
      };
    };
    const withStore = async (run: (file: string) => Promise<void>) => {
      const root = mkdtempSync(join(tmpdir(), 'opk-2970-holder-'));
      try {
        await run(resolveWorkerAssignmentStorePath('orchestrator-pack', { ...process.env, OPK_BASE_DIR: root }));
      } finally { rmSync(root, { recursive: true, force: true }); }
    };
    const lifecycleAdapter = (value: unknown): RuntimeAdapter => {
      const adapter = runtimeAdapter();
      Object.defineProperty(adapter, 'observeAssignmentLifecycle', { value: () => ({ status: 'ok', value }) });
      return adapter;
    };

    it.each([
      ['terminal', { kind: 'terminal', released: false }],
      ['gone', { kind: 'gone', evidence: 'producer_exact_absence' }],
    ])('retires a %s holder by exact-record CAS and continues the launch', async (_name, observed) => {
      await withStore(async (file) => {
        expect((await publishHolder(file, 'task-old', 'dispatch-old')).ok).toBe(true);
        const result = await runSupervisedTaskLaunchAssistant(freshInput(), holderDeps(file, lifecycleAdapter(observed)));
        expect(result.outcome).toBe('ready');
        expect(observeSelectedIssueAssignment(file, 1479, 'orchestrator-pack', 'chetwerikoff/orchestrator-pack')).toBeNull();
      });
    });

    it('keeps the refusal and the record for an active holder', async () => {
      await withStore(async (file) => {
        expect((await publishHolder(file, 'task-old', 'dispatch-old')).ok).toBe(true);
        const before = readFileSync(file, 'utf8');
        const effects: string[] = [];
        const result = await runSupervisedTaskLaunchAssistant(freshInput(), {
          ...holderDeps(file, lifecycleAdapter({ kind: 'active', worker })),
          createManagerTask: async () => { effects.push('task'); return { status: 'ok', value: { taskId: 't', status: 'ready' } }; },
        });
        expect(result).toMatchObject({ outcome: 'continue', observedCause: 'fresh_manager_issue_assignment_present' });
        expect(effects).toEqual([]);
        expect(readFileSync(file, 'utf8')).toBe(before);
      });
    });

    it('refuses and keeps the newer record when the holder read loses to a newer assignment', async () => {
      await withStore(async (file) => {
        const old = await publishHolder(file, 'task-old', 'dispatch-old');
        if (!old.ok) throw new Error('publish failed');
        expect((await retireCurrentWorkerAssignment({ file, expected: old.assignment })).ok).toBe(true);
        expect((await publishHolder(file, 'task-new', 'dispatch-new')).ok).toBe(true);
        const result = await runSupervisedTaskLaunchAssistant(freshInput(), holderDeps(
          file, lifecycleAdapter({ kind: 'terminal', released: false }), old.assignment as WorkerAssignment));
        expect(result).toMatchObject({ outcome: 'continue', observedCause: 'fresh_manager_issue_assignment_present' });
        expect(observeSelectedIssueAssignment(file, 1479, 'orchestrator-pack', 'chetwerikoff/orchestrator-pack'))
          .toMatchObject({ taskId: 'task-new', bindingKey: 'dispatch-new' });
      });
    });
  });

  it.each(['malformed', 'duplicate', 'late-malformed'] as const)(
    '#2788 refuses an untrusted or ambiguous selected Issue census before effects: %s', async (kind) => {
      const root = mkdtempSync(join(tmpdir(), 'opk-2788-census-'));
      try {
      const env = { ...process.env, OPK_BASE_DIR: root };
      const file = resolveWorkerAssignmentStorePath('orchestrator-pack', env);
      for (const issueNumber of [1479, 1480]) {
        const row = await publishCurrentWorkerAssignment({ file, projectId: 'orchestrator-pack',
          repository: 'chetwerikoff/orchestrator-pack', issueNumber, taskId: `claim-${issueNumber}`,
          bindingKey: `dispatch-${issueNumber}`, role: 'orchestrator', kind: 'local', provider: 'orca' });
        expect(row.ok).toBe(true);
      }
      const store = JSON.parse(readFileSync(file, 'utf8'));
      for (const row of Object.values(store.assignments) as Array<{ issueNumber: number }>) row.issueNumber = 1479;
      writeFileSync(file, kind === 'duplicate' ? JSON.stringify(store) : '{invalid');
      if (kind === 'late-malformed') rmSync(file);
      const effects: string[] = [];
      const result = await runSupervisedTaskLaunchAssistant({ ...launchInput('manager'), taskId: undefined,
        worktreeSelector: undefined, managerBrief: 'manager', worktreeName: 'fresh', baseBranch: 'origin/main' }, {
        ...deps({ onManagerCreate: () => { effects.push('task'); },
          onWorktree: () => { effects.push('worktree'); if (kind === 'late-malformed') writeFileSync(file, '{invalid'); },
          adapter: runtimeAdapter({ onSpawn: () => { effects.push('terminal'); } }),
          onSupervised: () => { effects.push('start'); },
        }),
        readCurrentAssignment: (issue) => observeSelectedIssueAssignment(file, issue, 'orchestrator-pack', 'chetwerikoff/orchestrator-pack'),
      });
      if (result.outcome !== 'continue') throw new Error('untrusted census launched a worker');
      expect(result).toMatchObject({ outcome: 'continue',
        observedCause: kind === 'duplicate' ? 'issue_assignment_ambiguous' : 'assignment_store_untrusted' });
      expect(effects).toEqual(kind === 'late-malformed' ? ['task', 'worktree'] : []);
      expect(result.nextAction.note).toContain('read-only');
      if (kind === 'duplicate') {
        expect(result.evidence.claims).toHaveLength(2);
        expect(result.nextAction.note).toContain('claim-1479');
        expect(result.nextAction.note).toContain('claim-1480');
        expect(readFileSync(file, 'utf8')).toBe(JSON.stringify(store));
      } else expect(readFileSync(file, 'utf8')).toBe('{invalid');
      } finally { rmSync(root, { recursive: true, force: true }); }
    },
  );

  it('#2788 exposes exactly one CAS winner and an own-Dispatch stop route for overlapping fresh callers', async () => {
    const root = mkdtempSync(join(tmpdir(), 'opk-2788-overlap-'));
    try {
    const env = { ...process.env, OPK_BASE_DIR: root };
    const file = resolveWorkerAssignmentStorePath('orchestrator-pack', env);
    let entered = 0;
    let release!: () => void;
    const bothNativeStarts = new Promise<void>((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('both native starts did not enter')), 5_000);
      release = () => { clearTimeout(timer); resolve(); };
    });
    const effects = { tasks: 0, worktrees: 0, terminals: 0, nativeStarts: 0, inputs: 0, stops: 0 };
    let publishedWinner: SupervisedWorkerStartResult['assignment'];
    const launches = [1, 2].map((id) => {
      const path = `/tmp/overlap-${id}`;
      const terminal = { ...worker, identity: { ...worker.identity, id: `terminal-${id}` }, workspacePath: path };
      const adapter: RuntimeAdapter = { ...runtimeAdapter(),
        findWorker: () => ({ status: 'ok', value: terminal }),
        findWorkerById: () => ({ status: 'ok', value: terminal }),
        liveness: () => ({ status: 'idle', worker: terminal.identity }),
        spawnWorker: () => { effects.terminals += 1; return { status: 'ok', value: terminal }; },
        stopWorker: () => { effects.stops += 1; return { status: 'ok', value: { stopped: true } }; },
      };
      return runSupervisedTaskLaunchAssistant({ ...launchInput('manager'), taskId: undefined,
        managerBrief: 'fresh manager', worktreeSelector: undefined, worktreeName: `fresh-${id}`, baseBranch: 'origin/main' }, {
        ...deps({ adapter }),
        createManagerTask: async () => { effects.tasks += 1; return { status: 'ok', value: { taskId: `task-${id}`, status: 'pending' } }; },
        prepareWorktree: async () => { effects.worktrees += 1; return { status: 'ok', value: {
          path, selector: `path:${path}`, id: `repo::${path}`, setupWitness: 'same_invocation_complete' } }; },
        readCurrentAssignment: (issue) => observeSelectedIssueAssignment(file, issue, 'orchestrator-pack', 'chetwerikoff/orchestrator-pack'),
        runSupervisedStart: async (start) => {
          const result = await runSupervisedWorkerStart({ mode: 'exact_terminal_worktree', role: 'orchestrator',
          projectId: 'orchestrator-pack', repository: 'chetwerikoff/orchestrator-pack', issueNumber: 1479, env, adapter,
          orcaArgs: start.orcaArgs,
          inspect: async (args) => ({ ok: true, stdout: JSON.stringify({ ok: true, result: args[0] === 'terminal'
            ? { terminal: { handle: terminal.identity.id, incarnationId: terminal.identity.generation, worktreeId: `repo::${path}` } }
            : { worktree: { id: `repo::${path}`, path, head: 'a'.repeat(40) } } }) }),
          execute: async () => {
            effects.nativeStarts += 1;
            if (++entered === 2) release();
            await bothNativeStarts;
            effects.inputs += 1;
            const field = (name: string) => start.orcaArgs[start.orcaArgs.indexOf(name) + 1];
            const launch = { agent: field('--agent'), model: field('--model') };
            return { ok: true, stdout: JSON.stringify({ ok: true, result: { state: 'ready', taskId: `task-${id}`, dispatchId: `dispatch-${id}`,
              worktree: { id: `repo::${path}`, path }, terminal: { handle: terminal.identity.id, runtime: 'orca', generation: terminal.identity.generation },
              setup: { requested: 'run', effective: 'run', state: 'running' }, launch: { requested: launch, effective: launch },
              effects: [{ kind: 'worktree', action: 'reused', id: `repo::${path}` },
                { kind: 'terminal', role: 'agent', action: 'reused', id: terminal.identity.id },
                { kind: 'dispatch_input', role: 'agent', id: terminal.identity.id, state: 'accepted' }],
            } }) };
          },
          });
          if (result.ok) publishedWinner = result.assignment;
          return result;
        },
      });
    });
    const results = await Promise.all(launches);
    expect(effects, JSON.stringify(results)).toEqual({ tasks: 2, worktrees: 2, terminals: 2, nativeStarts: 2, inputs: 2, stops: 0 });
    expect(results.filter((result) => result.outcome === 'ready')).toHaveLength(1);
    const winner = results.find((result) => result.outcome === 'ready')!;
    const loser = results.find((result) => result.outcome === 'continue')!;
    expect(loser).toMatchObject({ outcome: 'continue', observedCause: 'assignment_stale' });
    expect(loser.nextAction.command).toBe(`orca orchestration worker-stop --dispatch '${loser.resources.dispatchId}' --json`);
    expect(loser.nextAction.note).toContain(loser.resources.taskId!);
    expect(loser.nextAction.note).toContain(loser.resources.terminal!.id);
    expect(loser.nextAction.note).not.toContain(winner.resources.dispatchId!);
    expect(currentWorkerAssignment(file, 1479)?.taskId).toBe(winner.resources.taskId);
    expect(currentWorkerAssignment(file, 1479)?.bindingKey).toBe(winner.resources.dispatchId);
    expect(currentWorkerAssignment(file, 1479)).toEqual(publishedWinner);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each(['missing-pr', 'ambiguous-pr', 'wrong-base', 'changed-before-task', 'changed-before-spawn',
    'holder-during-read', 'holder-before-spawn', 'valid'] as const)(
    '#2788 observes the current holder and exact PR before fresh manager effects: %s', async (change) => {
      const effects: string[] = [];
      const input = { ...launchInput('manager'), taskId: undefined, worktreeSelector: undefined,
        managerBrief: 'new manager', worktreeName: 'fresh-manager', baseBranch: 'origin/recovery' };
      const holder = { ...readyStart('task-old').assignment!, issueNumber: 1479, role: 'orchestrator' } as unknown as WorkerAssignment;
      let current: WorkerAssignment | null = null;
      let observations = 0;
      let views = 0;
      const native: Parameters<typeof observeFreshManagerBaseWithOrca>[2] = async (args) => {
        if (args[0] === 'gh' && args[2] === 'list') {
          return { ok: true, stdout: JSON.stringify(change === 'missing-pr' ? []
            : change === 'ambiguous-pr' ? [{ number: 1 }, { number: 2 }] : [{ number: 1 }]), stderr: '' };
        }
        const head = change === 'changed-before-spawn' && observations > 1 ? '2'.repeat(40) : '1'.repeat(40);
        if (args[0] === 'gh') {
          views += 1;
          return { ok: true, stdout: JSON.stringify({ number: Number(args[3]), state: 'OPEN',
            body: 'Closes #1479', baseRefName: change === 'wrong-base' ? 'other' : 'main',
            headRefName: 'recovery', headRefOid: change === 'changed-before-task' && views > 1 ? '2'.repeat(40) : head,
            headRepository: { nameWithOwner: input.repository },
          }), stderr: '' };
        }
        if (args[1] === 'fetch') return { ok: true, stdout: '', stderr: '' };
        if (args[1] === 'rev-parse') return { ok: true, stdout: head, stderr: '' };
        throw new Error('unexpected admission command: ' + args.join(' '));
      };
      const result = await runSupervisedTaskLaunchAssistant(input, {
        ...deps({ onManagerCreate: () => { effects.push('task-create'); },
          onWorktree: () => {
            effects.push('worktree-create');
            if (change === 'holder-before-spawn') current = holder;
          },
          adapter: runtimeAdapter({ onSpawn: () => { effects.push('terminal-create'); } }),
          onSupervised: () => { effects.push('worker-start'); },
        }),
        readCurrentAssignment: () => current,
        observeFreshManagerBase: async () => {
          observations += 1;
          const base = await observeFreshManagerBaseWithOrca({ repository: input.repository, taskId: '',
            issueNumber: 1479, managerRefresh: true, defaultBranch: 'main', baseBranch: input.baseBranch,
          }, '/tmp/selected-primary', native);
          if (change === 'holder-during-read') current = holder;
          return base;
        },
      });
      if (change === 'valid') {
        expect(result.outcome).toBe('ready');
        expect(observations).toBe(2);
        expect(effects).toEqual(['task-create', 'worktree-create', 'terminal-create', 'worker-start']);
      } else {
        const cause = change.startsWith('holder-') ? 'fresh_manager_issue_assignment_present'
          : change.startsWith('changed-') ? 'fresh_pr_head_changed'
            : change === 'wrong-base' ? 'fresh_pr_head_mismatch' : 'fresh_pr_link_ambiguous';
        expect(result).toMatchObject({ outcome: 'continue', observedCause: cause });
        expect(effects).toEqual(change === 'changed-before-spawn' || change === 'holder-before-spawn'
          ? ['task-create', 'worktree-create'] : []);
      }
    },
  );

  it('#2788 coordinator supplies an independent fresh worker Task and worktree', async () => {
    let spawns = 0; let starts = 0;
    const refused = await runSupervisedTaskLaunchAssistant({ ...launchInput(), projectId: 'orchestrator-pack' }, deps({
      dispatch: [{ kind: 'present', dispatchId: 'dispatch-old', status: 'completed' }] }));
    if (refused.outcome !== 'continue') throw new Error('expected refusal');
    expect(refused.nextAction.command).toBeUndefined();
    const parsed = parseLaunchAssistantCli([
      '--project', 'orchestrator-pack', '--issue-number', '1479', '--work-class', 't2',
      '--task', 'task-new', '--worktree-name', 'issue-1479-new',
    ], {}, c1Target);
    const started = await runSupervisedTaskLaunchAssistant({ ...parsed, env: profileEnv() }, deps({
      adapter: runtimeAdapter({ onSpawn: () => { spawns += 1; } }), onSupervised: () => { starts += 1; } }));
    expect(started.outcome).toBe('ready');
    expect(spawns).toBe(1); expect(starts).toBe(1);
    if (started.outcome === 'ready') {
      expect(started.supervisedStart.reason).toBe('ready_and_assignment_bound');
      expect(started.resources).toMatchObject({ taskId: 'task-new' });
    }
  });

  it.each([
    ['terminal_provenance_external', { ...worker, provenance: 'external' as const }, 'idle' as const],
    ['terminal_workspace_mismatch', { ...worker, workspacePath: '/tmp/other' }, 'idle' as const],
    ['terminal_liveness_busy', worker, 'busy' as const],
    ['terminal_liveness_unknown', worker, 'unknown' as const],
  ])('fails the machine-enforced terminal boundary: %s', async (cause, target, liveness) => {
    const result = await runSupervisedTaskLaunchAssistant(launchInput(), deps({ adapter: runtimeAdapter({ worker: target, liveness }) }));
    expect(result).toMatchObject({
      outcome: 'continue', stage: 'terminal_prepare', observedCause: cause,
      resources: { terminal: target.identity },
    });
  });

  it.each(['t2', 'merge'] as const)(
    '#2794 returns an actionable retry on unknown terminal-show for %s', async (workClass) => {
      let starts = 0;
      const badAdapter: RuntimeAdapter = {
        ...runtimeAdapter({ worker: { ...worker, workspacePath: workClass === 'merge' ? '/tmp/issue-2794-primary' : '/tmp/exact-worktree' } }),
        spawnWorker: () => ({
          status: 'failed', operation: 'spawn_worker', reason: 'launch_task_terminal_identity_unproven',
        }),
      };
      const input = workClass === 'merge'
        ? { ...launchInput('t2'), workClass, worktreeName: undefined,
          worktreeSelector: 'path:/tmp/issue-2794-primary', primaryRoot: '/tmp/issue-2794-primary',
          env: opencodeProfileEnv('merge') }
        : launchInput('t2');
      const result = await runSupervisedTaskLaunchAssistant(input, {
        ...deps({ adapter: badAdapter, onSupervised: () => { starts += 1; } }),
        ...(workClass === 'merge' ? {
          resolveProfile: (role: LaunchInput['workClass'], env: Readonly<NodeJS.ProcessEnv>, mode?: import('./supervised-worker-start.ts').WorkerStartMode) =>
            resolveLiveExecutorProfile(role, env, mode, async (args) => opencodeProbeResult(args)),
          prepareWorktree: async () => ({ status: 'ok' as const, value: {
            id: 'repo::primary', selector: 'id:repo::primary',
            path: '/tmp/issue-2794-primary', setupWitness: 'proven_reuse' as const,
          } }),
        } : {}),
      });
      expect(result).toMatchObject({
        outcome: 'continue', stage: 'terminal_prepare', observedCause: 'terminal_spawn_failed',
        evidence: { spawnReason: 'launch_task_terminal_identity_unproven' },
        nextAction: { note: expect.stringContaining('Rerun the same command') },
      });
      if (workClass === 'merge' && result.outcome === 'continue') {
        expect(result.nextAction.note).toContain('--pr N');
      }
      expect(starts).toBe(0);
    },
  );

  it('preserves bounded scrubbed native Orca terminal-create detail in terminal_prepare evidence', async () => {
    const stateRoot = mkdtempSync(join(tmpdir(), 'opk-2387-spawn-detail-'));
    const operations: string[] = [];
    const nativeMessage = `spawn permission denied token=fixture-secret ${'x'.repeat(700)}`;
    const runJson = (args: readonly string[]): OrcaJsonResponse => {
      const operation = `${args[0] ?? ''} ${args[1] ?? ''}`;
      operations.push(operation);
      if (operation === 'terminal list') {
        return { ok: true, result: { totalCount: 0, truncated: false, terminals: [] } };
      }
      if (operation === 'terminal create') {
        return {
          ok: false,
          operation: 'terminal_create',
          outcomeCategory: 'supported_operation_failure',
          error: { code: 'terminal_create_failed', message: nativeMessage },
        };
      }
      return {
        ok: false,
        outcomeCategory: 'supported_operation_failure',
        error: { code: 'unexpected_operation', message: operation },
      };
    };

    try {
      const adapter = new OrcaTaskRuntimeAdapter({
        runJson: runJson as never,
        env: { OPK_WAKE_SUPERVISOR_STATE_DIR: stateRoot },
      });
      const result = await runSupervisedTaskLaunchAssistant(launchInput(), deps({ adapter }));
      expect(operations).toEqual(['terminal list', 'terminal create']);
      expect(result).toMatchObject({
        outcome: 'continue',
        stage: 'terminal_prepare',
        observedCause: 'terminal_spawn_failed',
        evidence: {
          liveness: 'not_observed',
          spawnReason: 'runtime_operation_failed',
          spawnErrorCode: 'terminal_create_failed',
        },
      });
      if (result.outcome === 'continue') {
        const spawnError = String(result.evidence.spawnError ?? '');
        expect(spawnError).toContain('spawn permission denied token=[REDACTED]');
        expect(spawnError).not.toContain('fixture-secret');
        expect(spawnError).toHaveLength(512);
        expect(spawnError.endsWith('…')).toBe(true);
      }
    } finally {
      rmSync(stateRoot, { recursive: true, force: true });
    }
  });

  it('uses the bounded startup window to reach ready when the TUI settles within it', async () => {
    let spawns = 0;
    const windows: number[] = [];
    const samples: string[] = [];
    const adapter = runtimeAdapter({
      livenessSequence: ['busy', 'idle'],
      onSpawn: () => { spawns += 1; },
      onLiveness: (window) => { windows.push(window); },
      onLivenessSample: (status) => { samples.push(status); },
    });
    const result = await runSupervisedTaskLaunchAssistant(launchInput(), deps({ adapter }));
    expect(result).toMatchObject({ outcome: 'ready', resources: { terminal: worker.identity } });
    expect(spawns).toBe(1);
    expect(windows).toEqual([LAUNCH_STARTUP_OBSERVATION_WINDOW_MS]);
    expect(samples).toEqual(['busy', 'idle']);
    expect(LAUNCH_STARTUP_OBSERVATION_WINDOW_MS).toBeGreaterThan(1_000);
  });

  it('continues a busy Task using the same persisted terminal without creating a second pane', async () => {
    const ownership = new Map<string, RuntimeWorker>();
    const spawnAttempts: string[] = [];
    let paneCreations = 0;
    const adapterForInvocation = (): RuntimeAdapter => {
      const base = runtimeAdapter({ liveness: 'busy' });
      return {
        ...base,
        spawnWorker: ({ title }) => {
          spawnAttempts.push(title);
          const existing = ownership.get(title);
          if (existing) return { status: 'ok', value: existing };
          const created = { ...worker, title };
          ownership.set(title, created);
          paneCreations += 1;
          return { status: 'ok', value: created };
        },
      };
    };

    const first = await runSupervisedTaskLaunchAssistant(launchInput(), deps({ adapter: adapterForInvocation() }));
    const continuation = await runSupervisedTaskLaunchAssistant(launchInput(), deps({ adapter: adapterForInvocation() }));

    expect(first).toMatchObject({
      outcome: 'continue', stage: 'terminal_prepare', observedCause: 'terminal_liveness_busy',
      resources: { terminal: worker.identity },
    });
    expect(continuation).toMatchObject({
      outcome: 'continue', stage: 'terminal_prepare', observedCause: 'terminal_liveness_busy',
      resources: { terminal: worker.identity },
      nextAction: { note: expect.stringContaining('Rerun the same command') },
    });
    expect(spawnAttempts).toEqual(['opk-t2-task-1', 'opk-t2-task-1']);
    expect(paneCreations).toBe(1);
  });

  it('fails closed when liveness observes a recreated terminal generation', async () => {
    const result = await runSupervisedTaskLaunchAssistant(launchInput(), deps({
      adapter: runtimeAdapter({ livenessWorker: { ...worker.identity, generation: 'pty-2' } }),
    }));
    expect(result).toMatchObject({
      outcome: 'continue', stage: 'terminal_prepare', observedCause: 'terminal_generation_mismatch',
      resources: { terminal: worker.identity },
    });
  });

  it('drops raw provider receipt, residual resources, provider strings, and recovery command from handled failure', async () => {
    const receipt = {
      taskId: 'task-1', dispatchId: 'dispatch-provider', state: 'unknown', stage: 'launching',
      sentinel: 'RAW_RECEIPT_SENTINEL',
    };
    const residualResources = [{ sentinel: 'RAW_RESIDUAL_SENTINEL' }];
    const recoveryCommand = 'PROVIDER_RECOVERY_SENTINEL';
    const result = await runSupervisedTaskLaunchAssistant(launchInput(), deps({ supervised: {
      ok: false,
      reason: 'supervised_start_envelope_error',
      errorCode: 'runtime_timeout',
      errorMessage: 'PROVIDER_ERROR_MESSAGE_SENTINEL',
      nextSteps: ['PROVIDER_NEXT_STEPS_SENTINEL'],
      receipt,
      residualResources,
      recovery: { requestId: 'request-redaction', dispatchId: 'dispatch-provider', recoveryCommand },
    } }));
    expect(result).toMatchObject({
      outcome: 'continue', stage: 'supervised_start', resources: { dispatchId: 'dispatch-provider' },
      evidence: { errorCode: 'runtime_timeout', requestId: 'request-redaction', dispatchId: 'dispatch-provider' },
      nextAction: { kind: 'retry_supervised_start', requestId: 'request-redaction' },
    });
    const serialized = JSON.stringify(result);
    for (const sentinel of [
      'RAW_RECEIPT_SENTINEL', 'RAW_RESIDUAL_SENTINEL', 'PROVIDER_RECOVERY_SENTINEL',
      'PROVIDER_ERROR_MESSAGE_SENTINEL', 'PROVIDER_NEXT_STEPS_SENTINEL',
    ]) expect(serialized).not.toContain(sentinel);
  });

  it('reports the observed native refusal or names the missing assignment witness', async () => {
    for (const [message, expected] of [
      ['terminal_reuse_unauthorized', 'terminal_reuse_unauthorized'],
      ['resolved_target_liveness_unknown_is_not_assignment_gone_evidence', 'resolved_target_liveness_unknown_is_not_assignment_gone_evidence'],
      [undefined, 'assignment_native_witness_missing'],
    ] as const) {
      const result = await runSupervisedTaskLaunchAssistant(launchInput(), deps({
        supervised: { ok: false, reason: 'target_unresolved', ...(message ? { errorMessage: message } : {}) },
      }));
      expect(result).toMatchObject({
        outcome: 'continue', stage: 'supervised_start',
        observedCause: 'target_unresolved',
        evidence: { admissionDiagnostic: expected },
        nextAction: { kind: 'reconcile_dispatch' },
      });
      expect(JSON.stringify(result)).not.toContain('native cause unavailable');
    }
  });



  it('uses the registered local fork origin, not upstream Orca identity, for both fresh effect boundaries', async () => {
    const repo = {
      ...registeredOrcaRepo('6f030d40'),
      gitRemoteIdentity: { canonicalKey: 'github.com/sayantan94/AppliedIn' },
      repoIcon: { label: 'untrusted/upstream-label' },
    };
    for (const providerTopLevel of [false, true]) {
      const fixture = freshRepoFixture({
        repos: [repo],
        originByPath: { [REGISTERED_ORCA_ROOT]: 'git@GITHUB.COM:CHETWERIKOFF/AppliedIn.git' },
      });
      const result = await prepareWorktreeWithOrca({
        repository: 'Chetwerikoff/aPPLIEDin', taskId: 'task-1', worktreeName: 'wt', issueNumber: 1479,
        providerTopLevel,
      }, fixture.execute);
      if (providerTopLevel) {
        expect(result).toMatchObject({
          status: 'ok', value: {
            selector: 'new-top-level', repositorySelector: 'id:6f030d40', setupWitness: 'provider_top_level',
          },
        });
      } else {
        expect(result).toMatchObject({ status: 'ok', value: { id: 'repo::wt' } });
      }
      expect(fixture.calls.slice(0, 3)).toEqual([
        { argv: ['orca', 'repo', 'list', '--json'], cwd: undefined },
        { argv: ['git', 'rev-parse', '--show-toplevel'], cwd: REGISTERED_ORCA_ROOT },
        { argv: ['git', 'remote', 'get-url', 'origin'], cwd: REGISTERED_ORCA_ROOT },
      ]);
      expect(fixture.calls.filter((call) => call.argv[2] === 'create').map((call) => call.argv)).toEqual(
        providerTopLevel ? [] : [[
          'orca', 'worktree', 'create', '--repo', 'id:6f030d40', '--name', 'wt',
          '--issue', '1479', '--setup', 'run', '--json',
        ]],
      );
    }
  });

  it.each([
    'git@github.com:other/chetwerikoff/AppliedIn.git',
    'https://github.com/other/chetwerikoff/AppliedIn.git',
    'git@github.com:chetwerikoff//AppliedIn.git',
    'https://github.com/chetwerikoff/AppliedIn/extra.git',
  ])('rejects a suffix-match origin in both fresh effect variants: %s', async (origin) => {
    for (const providerTopLevel of [false, true]) {
      const fixture = freshRepoFixture({
        repos: [registeredOrcaRepo()],
        originByPath: { [REGISTERED_ORCA_ROOT]: origin },
      });
      const result = await prepareWorktreeWithOrca({
        repository: 'chetwerikoff/AppliedIn', taskId: 'task-1', worktreeName: 'wt', providerTopLevel,
      }, fixture.execute);
      expect(result).toMatchObject({ status: 'continue', cause: 'worktree_repository_resolution_absent' });
      expect(fixture.calls).toEqual([
        { argv: ['orca', 'repo', 'list', '--json'], cwd: undefined },
        { argv: ['git', 'rev-parse', '--show-toplevel'], cwd: REGISTERED_ORCA_ROOT },
        { argv: ['git', 'remote', 'get-url', 'origin'], cwd: REGISTERED_ORCA_ROOT },
      ]);
    }
  });

  it.each([
    ['confusable HTTP scheme', 'httpſ://github.com/chetwerikoff/AppliedIn.git', 'chetwerikoff/AppliedIn', 'worktree_repository_resolution_absent'],
    ['confusable SSH repository', 'git@github.com:chetwerikoff/Kepo.git', 'chetwerikoff/Kepo', 'worktree_repository_resolution_absent'],
    ['confusable HTTPS repository', 'https://github.com/chetwerikoff/Kepo.git', 'chetwerikoff/Kepo', 'worktree_repository_resolution_absent'],
    ['confusable card repository', 'git@github.com:chetwerikoff/Kepo.git', 'chetwerikoff/Kepo', 'worktree_repository_resolution_malformed'],
  ] as const)('rejects Unicode case-folding at both fresh effect boundaries: %s', async (_name, origin, repository, cause) => {
    for (const providerTopLevel of [false, true]) {
      const fixture = freshRepoFixture({
        repos: [registeredOrcaRepo()],
        originByPath: { [REGISTERED_ORCA_ROOT]: origin },
      });
      const result = await prepareWorktreeWithOrca({
        repository, taskId: 'task-1', worktreeName: 'wt', providerTopLevel,
      }, fixture.execute);
      expect(result).toMatchObject({ status: 'continue', cause });
      expect(fixture.calls.some((call) =>
        call.argv[0] === 'orca' && call.argv[1] === 'worktree' && call.argv[2] === 'create'
      )).toBe(false);
    }
  });

  it.each([
    ['folder under another Git root', { kind: 'folder' }, {}],
    ['ssh-owned colliding local checkout', { executionHostId: 'ssh:remote' }, {}],
    ['runtime-owned colliding local checkout', { executionHostId: 'runtime:other' }, {}],
    ['unknown host', { executionHostId: 'unknown' }, {}],
    ['malformed host', { executionHostId: 42 }, {}],
    ['host connection collision', { executionHostId: 'local', connectionId: 'remote-connection' }, {}],
    ['connection without host', { executionHostId: null, connectionId: 'remote-connection' }, {}],
    ['malformed connection', { connectionId: 42 }, {}],
    ['missing registered path', { path: undefined }, {}],
    ['relative registered path', { path: 'nested/folder' }, {}],
    ['blank registered path', { path: '' }, {}],
    ['missing repository id', { id: undefined }, {}],
    ['unusable repository id', { id: 'unusable id' }, {}],
    ['nested Git directory', {}, { rootByPath: { [REGISTERED_ORCA_ROOT]: '/tmp/parent-root' } }],
    ['failed root probe', {}, { failRoot: true }],
    ['failed origin probe', {}, { failOrigin: true }],
    ['non-GitHub origin', {}, { originByPath: { [REGISTERED_ORCA_ROOT]: 'git@example.com:chetwerikoff/AppliedIn.git' } }],
    ['wrong origin despite matching labels', {
      repoIcon: { label: 'chetwerikoff/AppliedIn' },
      gitRemoteIdentity: { canonicalKey: 'github.com/chetwerikoff/AppliedIn' },
    }, { originByPath: { [REGISTERED_ORCA_ROOT]: 'git@github.com:unrelated/repo.git' } }],
  ] as const)('refuses an ineligible local identity: %s', async (_name, differences, options) => {
    for (const providerTopLevel of [false, true]) {
      const fixture = freshRepoFixture({ repos: [{ ...registeredOrcaRepo(), ...differences }], ...options });
      const result = await prepareWorktreeWithOrca({
        repository: 'chetwerikoff/AppliedIn', taskId: 'task-1', worktreeName: 'wt', providerTopLevel,
      }, fixture.execute);
      expect(result.status).toBe('continue');
      expect(fixture.calls.some((call) => call.argv[0] === 'orca' && call.argv[1] === 'worktree')).toBe(false);
      for (const call of fixture.calls.filter((entry) => entry.argv[0] === 'git')) {
        expect(call.cwd).toBe(REGISTERED_ORCA_ROOT);
      }
    }
  });

  it('accepts an absent legacy kind/host only after the registered Git-root probes', async () => {
    const fixture = freshRepoFixture({
      repos: [{ id: 'legacy-repo', path: REGISTERED_ORCA_ROOT }],
    });
    const result = await prepareWorktreeWithOrca({
      repository: 'chetwerikoff/orchestrator-pack', taskId: 'task-1', worktreeName: 'wt',
      providerTopLevel: true,
    }, fixture.execute);
    expect(result).toMatchObject({
      status: 'ok', value: { selector: 'new-top-level', repositorySelector: 'id:legacy-repo' },
    });
    expect(fixture.calls.slice(1).map((call) => call.cwd)).toEqual([
      REGISTERED_ORCA_ROOT, REGISTERED_ORCA_ROOT, REGISTERED_ORCA_ROOT,
    ]);
  });

  it('refuses two eligible matching registered origins rather than choosing the first', async () => {
    for (const providerTopLevel of [false, true]) {
      const fixture = freshRepoFixture({ repos: [
        registeredOrcaRepo('orca-1', '/tmp/orca-repo-a'),
        registeredOrcaRepo('orca-2', '/tmp/orca-repo-b'),
      ] });
      const result = await prepareWorktreeWithOrca({
        repository: 'chetwerikoff/orchestrator-pack', taskId: 'task-1', worktreeName: 'wt',
        providerTopLevel,
      }, fixture.execute);
      expect(result).toMatchObject({ status: 'continue', cause: 'worktree_repository_resolution_ambiguous' });
      expect(fixture.calls.map((call) => call.cwd)).toEqual([
        undefined, '/tmp/orca-repo-a', '/tmp/orca-repo-a', '/tmp/orca-repo-b', '/tmp/orca-repo-b',
      ]);
      expect(fixture.calls.some((call) => call.argv[2] === 'create')).toBe(false);
    }
  });

  it.each([
    ['missing matching origin', repoListEnvelope([registeredOrcaRepo('other')]), 'worktree_repository_resolution_absent'],
    ['malformed envelope', '{not-json', 'worktree_repository_resolution_malformed'],
    ['malformed row', okEnvelope({ repos: [null] }), 'worktree_repository_resolution_malformed'],
  ] as const)('keeps safe Orca list refusal: %s', async (_name, listed, expectedCause) => {
    const fixture = freshRepoFixture({
      listOutput: listed,
      originByPath: { [REGISTERED_ORCA_ROOT]: 'git@github.com:wrong/repo.git' },
    });
    const result = await prepareWorktreeWithOrca({
      repository: 'chetwerikoff/orchestrator-pack', taskId: 'task-1', worktreeName: 'wt',
      providerTopLevel: true,
    }, fixture.execute);
    expect(result).toMatchObject({
      status: 'continue', cause: expectedCause,
      nextAction: { kind: 'reconcile_worktree_setup' },
    });
    expect(fixture.calls.every((call) => call.argv[2] !== 'create')).toBe(true);
  });

  it('rejects a manager refresh worktree whose origin uses a non-GitHub host', async () => {
    const result = await prepareWorktreeWithOrca({
      repository: 'chetwerikoff/orchestrator-pack', taskId: 'task-1', worktreeSelector: 'id:orca-repo::manager', managerRefresh: true,
    }, async (args) => {
      if (args[1] === 'worktree') return { ok: true, stdout: okEnvelope({ worktree: { id: 'orca-repo::manager', path: '/tmp/manager' } }) };
      if (args[0] === 'git' && args[1] === 'rev-parse' && args[2] === '--show-toplevel') return { ok: true, stdout: '/tmp/manager\n' };
      if (args[0] === 'git' && args[1] === 'remote') return { ok: true, stdout: 'git@git.example.com:chetwerikoff/orchestrator-pack.git\n' };
      return { ok: true, stdout: '' };
    });
    expect(result).toMatchObject({ status: 'continue', cause: 'manager_worktree_repository_identity_mismatch' });
  });

  it('accepts fresh Orca worktree creation when setup is explicitly not configured', async () => {
    const fixture = freshRepoFixture();
    const result = await prepareWorktreeWithOrca({
      repository: 'chetwerikoff/orchestrator-pack', taskId: 'task-1', worktreeName: 'wt', issueNumber: 1479,
    }, fixture.execute);
    expect(result).toMatchObject({ status: 'ok', value: { id: 'repo::wt', setupWitness: 'same_invocation_complete' } });
    expect(fixture.calls.map((call) => call.argv[0])).toEqual(['orca', 'git', 'git', 'git', 'orca', 'git']);
  });

  it('skips native repository-wide prune on an ordinary fresh worktree launch', async () => {
    const fixture = freshRepoFixture();
    const result = await prepareWorktreeWithOrca({
      repository: 'chetwerikoff/orchestrator-pack', taskId: 'task-1', worktreeName: 'wt',
    }, fixture.execute);
    expect(result.status).toBe('ok');
    expect(fixture.calls[3]).toEqual({ argv: ['git', 'worktree', 'list', '--porcelain'], cwd: REGISTERED_ORCA_ROOT });
    expect(fixture.calls[4]?.argv.slice(0, 3)).toEqual(['orca', 'worktree', 'create']);
    expect(fixture.calls.some((call) => call.argv.includes('prune'))).toBe(false);
  });

  it('prunes an exact selected-name stale registration only when the native dry-run proves an isolated effect', async () => {
    const temp = mkdtempSync(join(tmpdir(), 'opk-2754-prune-'));
    const vanished = join(temp, 'wt');
    const foreign = join(temp, 'retained-on-unmounted-volume');
    const main = [`worktree ${REGISTERED_ORCA_ROOT}`, `HEAD ${'1'.repeat(40)}`, 'branch refs/heads/main', ''];
    const entry = (path: string) => [`worktree ${path}`, `HEAD ${'2'.repeat(40)}`,
      'branch refs/heads/recover', 'prunable gitdir file points to non-existent location', ''];
    const invocation = {
      repository: 'chetwerikoff/orchestrator-pack', taskId: 'task-1', worktreeName: 'wt',
    };
    try {
      const inventory = [...main, ...entry(vanished)].join('\n');
      const fixture = freshRepoFixture({
        gitInventory: inventory,
        prunePreview: 'Removing worktrees/wt: gitdir file points to non-existent location\n',
      });
      const result = await prepareWorktreeWithOrca(invocation, fixture.execute);
      expect(result.status).toBe('ok');
      expect(fixture.calls.filter((call) => call.argv[2] === 'prune')).toEqual([
        { argv: ['git', 'worktree', 'prune', '--dry-run', '--verbose', '--expire=now'], cwd: REGISTERED_ORCA_ROOT },
        { argv: ['git', 'worktree', 'prune', '--expire=now'], cwd: REGISTERED_ORCA_ROOT },
      ]);

      const unrelated = freshRepoFixture({ gitInventory: [...main, ...entry(foreign)].join('\n') });
      const unrelatedResult = await prepareWorktreeWithOrca(invocation, unrelated.execute);
      expect(unrelatedResult.status).toBe('ok');
      expect(unrelated.calls.some((call) => call.argv[2] === 'prune')).toBe(false);
      expect(unrelated.calls.some((call) => call.argv[0] === 'orca'
        && call.argv[1] === 'worktree' && call.argv[2] === 'create')).toBe(true);

      for (const [label, options] of [
        ['more than one prunable record', { gitInventory: [...main, ...entry(vanished), ...entry(foreign)].join('\n') }],
        ['dry-run effect not tied to selected name', { gitInventory: inventory, prunePreview: 'Removing worktrees/foreign: unavailable\n' }],
        ['native dry-run unavailable', { gitInventory: inventory, prunePreviewOk: false }],
      ] as const) {
        const ambiguous = freshRepoFixture(options);
        const refused = await prepareWorktreeWithOrca(invocation, ambiguous.execute);
        expect(refused, label).toMatchObject({ status: 'continue', cause: 'worktree_registry_prune_ambiguous',
          nextAction: { note: expect.stringContaining('git worktree list --porcelain') } });
        expect(ambiguous.calls.some((call) => call.argv.includes('create') || (
          call.argv[2] === 'prune' && !call.argv.includes('--dry-run')))).toBe(false);
      }

      const failed = freshRepoFixture({
        gitInventory: inventory,
        prunePreview: 'Removing worktrees/wt: gitdir file points to non-existent location\n',
        pruneOk: false,
      });
      const refused = await prepareWorktreeWithOrca(invocation, failed.execute);
      expect(refused).toMatchObject({ status: 'continue', cause: 'worktree_registry_prune_failed' });
      expect(failed.calls.some((call) => call.argv[2] === 'create')).toBe(false);
    } finally { rmSync(temp, { recursive: true, force: true }); }
  });



  it('accepts a fresh worktree with no setup receipt', async () => {
    const fixture = freshRepoFixture({ setupState: 'absent' });
    const result = await prepareWorktreeWithOrca({
      repository: 'chetwerikoff/orchestrator-pack', taskId: 'task-1', worktreeName: 'wt', issueNumber: 1479,
    }, fixture.execute);
    expect(result).toMatchObject({
      status: 'ok', value: { id: 'repo::wt', setupWitness: 'same_invocation_complete' },
      evidence: { setupState: 'not_configured' },
    });
    expect(fixture.calls[4]?.argv).toEqual([
      'orca', 'worktree', 'create', '--repo', 'id:orca-repo-1', '--name', 'wt',
      '--issue', '1479', '--setup', 'run', '--json',
    ]);
  });

  it('refuses dirty newly created worker worktree without reset or stash', async () => {
    const fixture = freshRepoFixture({ freshStatus: ' M tests/test_database_guard.py\n' });
    const result = await prepareWorktreeWithOrca({
      repository: 'chetwerikoff/orchestrator-pack', taskId: 'task_98269fb5e0c2',
      worktreeName: 'issue-2653', issueNumber: 2653,
    }, fixture.execute);
    expect(result).toMatchObject({ status: 'continue', cause: 'worktree_fresh_dirty' });
    expect(fixture.calls.some((call) => call.argv.join(' ') ===
      'git status --porcelain=v1 --untracked-files=all')).toBe(true);
    expect(fixture.calls.some((call) =>
      call.argv[0] === 'git' && ['reset', 'stash', 'merge', 'clean'].includes(call.argv[1]!))).toBe(false);
  });

  it('waits for the exact fresh setup terminal to exit successfully', async () => {
    const fixture = freshRepoFixture({ setupState: 'running' });
    const result = await prepareWorktreeWithOrca({
      repository: 'chetwerikoff/orchestrator-pack', taskId: 'task-1', worktreeName: 'wt', baseBranch: 'main',
    }, fixture.execute);
    expect(result).toMatchObject({ status: 'ok', value: { setupWitness: 'same_invocation_complete' } });
    expect(fixture.calls[4]?.argv).toEqual([
      'orca', 'worktree', 'create', '--repo', 'id:orca-repo-1', '--name', 'wt',
      '--base-branch', 'main', '--no-parent', '--setup', 'run', '--json',
    ]);
    expect(fixture.calls[5]?.argv).toEqual([
      'orca', 'terminal', 'wait', '--terminal', 'setup-term', '--for', 'exit', '--timeout-ms', '120000', '--json',
    ]);
  });

  it('fails closed when fresh setup exits non-zero', async () => {
    const fixture = freshRepoFixture({ setupState: 'running', waitExitCode: 1 });
    const result = await prepareWorktreeWithOrca({
      repository: 'chetwerikoff/orchestrator-pack', taskId: 'task-1', worktreeName: 'wt',
    }, fixture.execute);
    expect(result).toMatchObject({ status: 'continue', cause: 'worktree_setup_wait_not_successful', evidence: { exitCode: 1 } });
  });

  it('does not infer reuse readiness from worktree path/head alone', async () => {
    const result = await prepareWorktreeWithOrca({
      repository: 'chetwerikoff/orchestrator-pack', taskId: 'task-1', worktreeSelector: 'id:repo::existing',
    }, async () => ({ ok: true, stdout: okEnvelope({ worktree: { id: 'repo::existing', path: '/tmp/existing', head: 'abc' } }) }));
    expect(result).toMatchObject({ status: 'continue', cause: 'worktree_reuse_ownership_unproven', evidence: { worktreeId: 'repo::existing' } });
  });

  it('refreshes a bound clean manager worktree before returning proven reuse', async () => {
    const fixture = managerReuseFixture();
    const result = await prepareWorktreeWithOrca({
      repository: 'chetwerikoff/orchestrator-pack',
      taskId: 'task-1',
      worktreeSelector: 'id:repo::existing',
      managerRefresh: true,
    }, fixture.execute);
    expect(result).toMatchObject({
      status: 'ok',
      value: {
        id: 'repo::existing',
        selector: 'id:repo::existing',
        path: '/tmp/existing',
        setupWitness: 'proven_reuse',
      },
      evidence: { branch: 'manager-2024', refresh: 'fast_forwarded', head: fixture.originMain },
    });
    expect(fixture.head()).toBe(fixture.originMain);
    expect(fixture.mergeTransitions()).toBe(1);
    expect(fixture.calls).toEqual([
      ['orca', 'worktree', 'show', '--worktree', 'id:repo::existing', '--json'],
      ['git', 'rev-parse', '--show-toplevel'],
      ['git', 'remote', 'get-url', 'origin'],
      ['git', 'worktree', 'list', '--porcelain'],
      ['git', 'fetch', '--no-tags', 'origin', 'main:refs/remotes/origin/main'],
      ['git', 'rev-parse', '--verify', 'refs/remotes/origin/main^{commit}'],
      ['git', 'status', '--porcelain=v1', '--untracked-files=all'],
      ['git', 'rev-parse', '--verify', 'HEAD^{commit}'],
      ['git', 'merge-base', '--is-ancestor', '1'.repeat(40), fixture.originMain],
      ['git', 'merge', '--ff-only', fixture.originMain],
      ['git', 'rev-parse', '--verify', 'HEAD^{commit}'],
    ]);
  });

  it('refuses a mismatched manager selector before any git command', async () => {
    const fixture = managerReuseFixture({ worktreeId: 'repo::other' });
    const result = await prepareWorktreeWithOrca({
      repository: 'chetwerikoff/orchestrator-pack',
      taskId: 'task-1',
      worktreeSelector: 'id:repo::expected',
      managerRefresh: true,
    }, fixture.execute);
    expect(result).toMatchObject({ status: 'continue', cause: 'manager_worktree_selector_mismatch' });
    expect(fixture.calls).toEqual([
      ['orca', 'worktree', 'show', '--worktree', 'id:repo::expected', '--json'],
    ]);
  });

  it('allows only read-only identity git before refusing a repository mismatch', async () => {
    const fixture = managerReuseFixture({ remoteUrl: 'git@github.com:other/repo.git' });
    const result = await prepareWorktreeWithOrca({
      repository: 'chetwerikoff/orchestrator-pack',
      taskId: 'task-1',
      worktreeSelector: 'id:repo::existing',
      managerRefresh: true,
    }, fixture.execute);
    expect(result).toMatchObject({ status: 'continue', cause: 'manager_worktree_repository_identity_mismatch' });
    expect(fixture.calls).toEqual([
      ['orca', 'worktree', 'show', '--worktree', 'id:repo::existing', '--json'],
      ['git', 'rev-parse', '--show-toplevel'],
      ['git', 'remote', 'get-url', 'origin'],
    ]);
  });

  it('refuses a failed manager origin/main fetch before status or mutation', async () => {
    const fixture = managerReuseFixture({ fetchOk: false });
    const result = await prepareWorktreeWithOrca({
      repository: 'chetwerikoff/orchestrator-pack',
      taskId: 'task-1',
      worktreeSelector: 'id:repo::existing',
      managerRefresh: true,
    }, fixture.execute);
    expect(result).toMatchObject({ status: 'continue', cause: 'manager_worktree_fetch_failed' });
    expect(fixture.calls.some((args) => args[0] === 'git' && args[1] === 'status')).toBe(false);
    expect(fixture.calls.some((args) => args[0] === 'git' && args[1] === 'merge')).toBe(false);
    expect(fixture.head()).toBe('1'.repeat(40));
  });

  it('refuses an unresolved fetched origin/main before status or mutation', async () => {
    const fixture = managerReuseFixture({ originResolved: false });
    const result = await prepareWorktreeWithOrca({
      repository: 'chetwerikoff/orchestrator-pack',
      taskId: 'task-1',
      worktreeSelector: 'id:repo::existing',
      managerRefresh: true,
    }, fixture.execute);
    expect(result).toMatchObject({ status: 'continue', cause: 'manager_worktree_origin_main_unresolved' });
    expect(fixture.calls.some((args) => args[0] === 'git' && args[1] === 'status')).toBe(false);
    expect(fixture.calls.some((args) => args[0] === 'git' && args[1] === 'merge')).toBe(false);
    expect(fixture.head()).toBe('1'.repeat(40));
  });

  it('fetches but leaves dirty manager worktree bytes untouched', async () => {
    const fixture = managerReuseFixture({ status: '?? local.txt\n' });
    const result = await prepareWorktreeWithOrca({
      repository: 'chetwerikoff/orchestrator-pack',
      taskId: 'task-1',
      worktreeSelector: 'id:repo::existing',
      managerRefresh: true,
    }, fixture.execute);
    expect(result).toMatchObject({ status: 'continue', cause: 'worktree_reuse_ownership_unproven' });
    expect(fixture.head()).toBe('1'.repeat(40));
    expect(fixture.mergeTransitions()).toBe(0);
    expect(fixture.calls.some((args) => args[0] === 'git' && args[1] === 'merge')).toBe(false);
  });

  it('refuses non-ancestor manager HEAD without repair commands', async () => {
    const fixture = managerReuseFixture({ ancestor: false });
    const result = await prepareWorktreeWithOrca({
      repository: 'chetwerikoff/orchestrator-pack',
      taskId: 'task-1',
      worktreeSelector: 'id:repo::existing',
      managerRefresh: true,
    }, fixture.execute);
    expect(result).toMatchObject({ status: 'continue', cause: 'manager_worktree_non_ancestor' });
    expect(fixture.head()).toBe('1'.repeat(40));
    const serialized = JSON.stringify(fixture.calls);
    expect(serialized).not.toContain('reset');
    expect(serialized).not.toContain('rebase');
    expect(serialized).not.toContain('--force');
    expect(fixture.calls.some((args) => args[0] === 'git' && args[1] === 'merge')).toBe(false);
  });

  it('admits one live Issue-closing same-repository PR head without rewriting its manager branch', async () => {
    const fixture = managerReuseFixture({ ancestor: false });
    const request = {
      repository: 'chetwerikoff/orchestrator-pack', taskId: 'task-1',
      managerRefresh: true, managerTaskRunId: 'run-1', issueNumber: 2430,
      worktreeSelector: 'id:repo::existing', defaultBranch: 'main',
    } as const;
    const result = await prepareWorktreeWithOrca(request, fixture.execute);
    expect(result).toMatchObject({
      status: 'ok', value: { id: 'repo::existing', path: '/tmp/existing', setupWitness: 'proven_reuse' },
      evidence: { prNumber: 42, head: '1'.repeat(40), refresh: 'pr_head_preserved' },
    });
    expect(fixture.head()).toBe('1'.repeat(40));
    expect(fixture.mergeTransitions()).toBe(0);
    expect(fixture.calls.filter((args) => args.slice(0, 3).join(' ') === 'gh pr view')).toHaveLength(2);
    expect(fixture.calls.some((args) => args[0] === 'orca' && args[2] === 'task-list' && args[3] === '--run')).toBe(true);
    expect(fixture.calls.some((args) => args[0] === 'git' && ['merge', 'reset', 'rebase'].includes(args[1]!))).toBe(false);

    let started = 0;
    const launch = await runSupervisedTaskLaunchAssistant({
      ...launchInput('manager'), issueNumber: 2430, defaultBranch: 'main',
    }, {
      ...deps({ onSupervised: () => { started += 1; } }),
      prepareWorktree: (input) => prepareWorktreeWithOrca(input, managerReuseFixture({ ancestor: false, worktreeId: 'manager-worktree', worktreePath: '/tmp/exact-worktree' }).execute),
    });
    expect(launch).toMatchObject({
      outcome: 'ready', resources: { runId: 'run-1', taskId: 'task-1', dispatchId: 'dispatch-1' },
    });
    expect(started).toBe(1);
  });

  it('accepts only the real closing line after tilde examples and HTML comments', async () => {
    const fixture = managerReuseFixture({
      ancestor: false,
      prOverrides: { body: "~~~md\nCloses #2430\n~~~\n<!--\nCloses #2430\n-->\nCloses #2430" },
    });
    const result = await prepareWorktreeWithOrca({
      repository: 'chetwerikoff/orchestrator-pack', taskId: 'task-1',
      managerRefresh: true, managerTaskRunId: 'run-1', issueNumber: 2430,
      worktreeSelector: 'id:repo::existing', defaultBranch: 'main',
    }, fixture.execute);
    expect(result).toMatchObject({ status: 'ok', evidence: { prNumber: 42, refresh: 'pr_head_preserved' } });
    expect(fixture.calls.some((args) => args[0] === 'git' && args[1] === 'merge')).toBe(false);
  });

  it.each([
    { name: 'no linked PR', fixture: { noPr: true }, cause: 'manager_pr_resume_link_ambiguous' },
    { name: 'multiple linked PRs', fixture: { duplicatePr: true }, cause: 'manager_pr_resume_link_ambiguous' },
    { name: "tilde-fenced closing example", fixture: { prOverrides: { body: "~~~md\nCloses #2430\n~~~" } }, cause: 'manager_pr_resume_link_ambiguous' },
    { name: "long tilde fence and short delimiter", fixture: { prOverrides: { body: "~~~~text\nCloses #2430\n~~~\nCloses #2430\n~~~~" } }, cause: 'manager_pr_resume_link_ambiguous' },
    { name: "multiline HTML comment", fixture: { prOverrides: { body: "<!--\nCloses #2430\n-->" } }, cause: 'manager_pr_resume_link_ambiguous' },
    { name: "unclosed multiline HTML comment", fixture: { prOverrides: { body: "<!-- sample\nCloses #2430" } }, cause: 'manager_pr_resume_link_ambiguous' },
    { name: "comment cannot join fragments into a closing keyword", fixture: { prOverrides: { body: "Clos<!-- sample -->es #2430" } }, cause: 'manager_pr_resume_link_ambiguous' },
    { name: "HTML comment inside a tilde-fenced example", fixture: { prOverrides: { body: "~~~text\n<!-- Closes #2430 -->\nCloses #2430\n~~~" } }, cause: 'manager_pr_resume_link_ambiguous' },
    { name: 'unlinked body', fixture: { prOverrides: { body: 'Mentioned #2430, no closing line' } }, cause: 'manager_pr_resume_link_ambiguous' },
    { name: 'quoted closing text', fixture: { prOverrides: { body: '> Closes #2430' } }, cause: 'manager_pr_resume_link_ambiguous' },
    { name: 'foreign head repository', fixture: { prOverrides: { headRepository: { nameWithOwner: 'foreign/orchestrator-pack' } } }, cause: 'manager_pr_resume_head_mismatch' },
    { name: 'different base', fixture: { prOverrides: { baseRefName: 'release' } }, cause: 'manager_pr_resume_head_mismatch' },
    { name: 'different head branch', fixture: { prOverrides: { headRefName: 'another-branch' } }, cause: 'manager_pr_resume_head_mismatch' },
    { name: 'unpublished local head', fixture: { prOverrides: { headRefOid: '9'.repeat(40) } }, cause: 'manager_pr_resume_head_mismatch' },
    { name: 'closed PR', fixture: { prOverrides: { state: 'CLOSED' } }, cause: 'manager_pr_resume_head_mismatch' },
    { name: 'PR read unavailable', fixture: { prViewOk: false }, cause: 'manager_pr_resume_pr_unavailable' },
    { name: 'PR inventory unavailable', fixture: { prListOk: false }, cause: 'manager_pr_resume_inventory_unavailable' },
    { name: 'PR changed at final read', fixture: { prChanged: true }, cause: 'manager_pr_resume_pr_changed' },
    { name: 'local HEAD changed before new effects', fixture: { localHeadChanged: true }, cause: 'manager_pr_resume_local_changed' },
    { name: 'Task not in requested Run', fixture: { taskMembership: false }, cause: 'manager_pr_resume_task_unproven' },
  ])('refuses non-ancestor restore on $name', async ({ fixture: options, cause }) => {
    const fixture = managerReuseFixture({ ancestor: false, ...options });
    const result = await prepareWorktreeWithOrca({
      repository: 'chetwerikoff/orchestrator-pack', taskId: 'task-1',
      managerRefresh: true, managerTaskRunId: 'run-1', issueNumber: 2430,
      worktreeSelector: 'id:repo::existing', defaultBranch: 'main',
    }, fixture.execute);
    expect(result).toMatchObject({ status: 'continue', cause });
    if (cause === 'manager_pr_resume_head_mismatch') {
      expect(result).toMatchObject({ evidence: {
        headRefName: options.prOverrides?.headRefName ?? 'manager-2024',
        headRefOid: options.prOverrides?.headRefOid ?? '1'.repeat(40),
        baseRefName: options.prOverrides?.baseRefName ?? 'main',
      } });
      if (result.status !== 'continue') throw new Error('expected refusal');
      expect(result).toMatchObject({ evidence: {
        headRepository: options.prOverrides?.headRepository?.nameWithOwner ?? 'chetwerikoff/orchestrator-pack',
      } });
      if (options.prOverrides && 'headRefOid' in options.prOverrides) {
        expect(result.nextAction.note).toContain('git fetch --no-tags origin <headRefName>');
        expect(result.nextAction.note).toContain('git merge-base --is-ancestor HEAD <headRefOid>');
        expect(result.nextAction.note).toContain('git merge --ff-only <headRefOid>');
        expect(result.nextAction.note).toContain('worktree is clean');
      } else {
        expect(result.nextAction.note).not.toContain('git merge --ff-only');
        expect(result.nextAction.note).toContain('Do not move the branch');
      }
    }
    expect(fixture.head()).toBe('1'.repeat(40));
    expect(fixture.mergeTransitions()).toBe(0);
    expect(fixture.calls.some((args) => args[0] === 'git' && args[1] === 'merge')).toBe(false);
  });

  it('refuses PR-head resume when Issue or native Run/Task binding is absent', async () => {
    for (const missing of ['issue', 'run'] as const) {
      const fixture = managerReuseFixture({ ancestor: false });
      const result = await prepareWorktreeWithOrca({
        repository: 'chetwerikoff/orchestrator-pack', taskId: 'task-1',
        managerRefresh: true, ...(missing === 'issue' ? { managerTaskRunId: 'run-1' } : { issueNumber: 2430 }),
        worktreeSelector: 'id:repo::existing', defaultBranch: 'main',
      }, fixture.execute);
      expect(result).toMatchObject({ status: 'continue', cause: 'manager_worktree_non_ancestor' });
      expect(fixture.calls.some((args) => args[0] === 'gh')).toBe(false);
    }
  });

  it('treats an already-equal manager HEAD as success without a local update', async () => {
    const equal = '3'.repeat(40);
    const fixture = managerReuseFixture({ head: equal, originMain: equal });
    const result = await prepareWorktreeWithOrca({
      repository: 'chetwerikoff/orchestrator-pack',
      taskId: 'task-1',
      worktreeSelector: 'id:repo::existing',
      managerRefresh: true,
    }, fixture.execute);
    expect(result).toMatchObject({ status: 'ok', evidence: { refresh: 'already_equal', head: equal } });
    expect(fixture.mergeTransitions()).toBe(0);
    expect(fixture.calls.some((args) => args[0] === 'git' && args[1] === 'merge')).toBe(false);
  });

  it('rejects a shared manager-local branch before fetch', async () => {
    const fixture = managerReuseFixture({ sharedBranch: true });
    const result = await prepareWorktreeWithOrca({
      repository: 'chetwerikoff/orchestrator-pack',
      taskId: 'task-1',
      worktreeSelector: 'id:repo::existing',
      managerRefresh: true,
    }, fixture.execute);
    expect(result).toMatchObject({ status: 'continue', cause: 'manager_worktree_branch_not_distinct' });
    expect(fixture.calls.some((args) => args[0] === 'git' && args[1] === 'fetch')).toBe(false);
  });

  it('keeps concurrent manager refresh attempts convergent without a second worktree owner', async () => {
    const fixture = managerReuseFixture();
    const request = {
      repository: 'chetwerikoff/orchestrator-pack',
      taskId: 'task-1',
      worktreeSelector: 'id:repo::existing',
      managerRefresh: true,
    } as const;
    const [first, second] = await Promise.all([
      prepareWorktreeWithOrca(request, fixture.execute),
      prepareWorktreeWithOrca(request, fixture.execute),
    ]);
    expect([first.status, second.status].every((status) => status === 'ok' || status === 'continue')).toBe(true);
    expect(fixture.head()).toBe(fixture.originMain);
    expect(fixture.mergeTransitions()).toBe(1);
    expect(fixture.calls.some((args) => args[0] === 'orca' && args[1] === 'worktree' && args[2] === 'create')).toBe(false);
  });

  it('requires the selected default branch when creating a fresh manager worktree', async () => {
    const calls: string[][] = [];
    const result = await prepareWorktreeWithOrca({
      repository: 'chetwerikoff/orchestrator-pack',
      taskId: 'task-1',
      worktreeName: 'manager-2024',
      baseBranch: 'main',
      managerRefresh: true,
    }, async (args) => {
      calls.push([...args]);
      return { ok: false, stdout: '', stderr: '' };
    });
    expect(result).toMatchObject({ status: 'continue', cause: 'manager_worktree_selected_base_required' });
    expect(calls).toEqual([]);
  });

  it('creates a fresh manager worktree from origin/main and proves its distinct local branch', async () => {
    const calls: string[][] = [];
    const path = '/tmp/manager-2024';
    const result = await prepareWorktreeWithOrca({
      repository: 'chetwerikoff/orchestrator-pack',
      issueNumber: 2024,
      taskId: 'task-1',
      worktreeName: 'manager-2024',
      baseBranch: 'origin/main',
      managerRefresh: true,
    }, async (args, _timeoutMs, _env, cwd) => {
      calls.push([...args]);
      if (args[0] === 'orca' && args[1] === 'repo') {
        return { ok: true, stdout: repoListEnvelope([{
          ...registeredOrcaRepo('orca-repo-1', '/tmp/primary'),
        }]), stderr: '' };
      }
      if (args[0] === 'orca' && args[1] === 'worktree') {
        return { ok: true, stdout: okEnvelope({ worktree: { id: 'repo::manager-2024', path } }), stderr: '' };
      }
      if (cwd === '/tmp/primary' && args.join(' ') === 'git rev-parse --show-toplevel') {
        return { ok: true, stdout: '/tmp/primary\n', stderr: '' };
      }
      if (cwd === '/tmp/primary' && args.join(' ') === 'git remote get-url origin') {
        return { ok: true, stdout: 'git@github.com:chetwerikoff/orchestrator-pack.git\n', stderr: '' };
      }
      if (cwd === '/tmp/primary' && args.join(' ') === 'git worktree list --porcelain') {
        return { ok: true, stdout: [
          'worktree /tmp/primary', `HEAD ${'2'.repeat(40)}`, 'branch refs/heads/main', '',
        ].join('\n'), stderr: '' };
      }
      if (cwd !== path) return { ok: false, stdout: '', stderr: 'wrong cwd' };
      const command = args.join(' ');
      if (command === 'git rev-parse --show-toplevel') return { ok: true, stdout: `${path}\n`, stderr: '' };
      if (command === 'git remote get-url origin') {
        return { ok: true, stdout: 'git@github.com:chetwerikoff/orchestrator-pack.git\n', stderr: '' };
      }
      if (command === 'git worktree list --porcelain') {
        return {
          ok: true,
          stdout: [
            'worktree /tmp/primary',
            `HEAD ${'2'.repeat(40)}`,
            'branch refs/heads/main',
            '',
            `worktree ${path}`,
            `HEAD ${'2'.repeat(40)}`,
            'branch refs/heads/manager-2024',
            '',
          ].join('\n'),
          stderr: '',
        };
      }
      if (command === 'git status --porcelain=v1 --untracked-files=all') {
        return { ok: true, stdout: '', stderr: '' };
      }
      return { ok: false, stdout: '', stderr: `unexpected: ${command}` };
    });
    expect(result).toMatchObject({
      status: 'ok',
      value: { id: 'repo::manager-2024', setupWitness: 'same_invocation_complete' },
      evidence: { branch: 'manager-2024' },
    });
    expect(calls[3]).toEqual(['git', 'worktree', 'list', '--porcelain']);
    expect(calls.filter((argv) => argv[2] === 'prune')).toEqual([]);
    expect(calls[4]).toEqual([
      'orca', 'worktree', 'create', '--repo', 'id:orca-repo-1', '--name', 'manager-2024',
      '--base-branch', 'origin/main', '--issue', '2024', '--setup', 'run', '--json',
    ]);
  });

  it('records deterministic assistant-entry and per-stage timings only', async () => {
    const clock = Array.from({ length: 40 }, (_value, index) => 1_000 + index * 10);
    const result = await runSupervisedTaskLaunchAssistant(launchInput(), deps({ clock }));
    expect(result.startedAtMs).toBe(1_000);
    expect(result.elapsedMs).toBeGreaterThan(0);
    expect(result.timings[0]).toMatchObject({ stage: 'command_preflight', elapsedMs: 10 });
    expect(result.timings.at(-1)?.stage).toBe('supervised_start');
  });

  it('records a timing for a direct handled stage failure', async () => {
    const result = await runSupervisedTaskLaunchAssistant({
      repository: 'chetwerikoff/orchestrator-pack', workClass: 'manager', taskId: 'task-1',
      projectId: 'orchestrator-pack',
      worktreeName: 'issue-1479', env: profileEnv(), startMode: 'exact_terminal_worktree',
    }, deps());
    expect(result).toMatchObject({ outcome: 'continue', stage: 'manager_run', observedCause: 'manager_run_required' });
    if (result.outcome === 'continue') {
      expect(result.timings.at(-1)).toMatchObject({ stage: 'manager_run', outcome: 'continued', elapsedMs: 0 });
    }
  });

  it('CLI requires explicit work class and preserves manager argument shapes', () => {
    expect(parseLaunchAssistantCli(
      ['--project', 'orchestrator-pack', '--repository', 'chetwerikoff/orchestrator-pack', '--work-class', 'manager', '--run', 'run-1', '--task', 'task-1', '--worktree', 'id:w'],
      process.env,
      (_input: unknown) => ({
        projectId: 'orchestrator-pack',
        repository: 'chetwerikoff/orchestrator-pack',
        primaryRoot: '/fixture/target-root',
      } as ReturnType<typeof import('../lib/target-context.ts').resolveTargetContext>),
    )).toMatchObject({
      projectId: 'orchestrator-pack', repository: 'chetwerikoff/orchestrator-pack', primaryRoot: '/fixture/target-root',
      workClass: 'manager', runId: 'run-1', taskId: 'task-1', worktreeSelector: 'id:w',
    });
    expect(() => parseLaunchAssistantCli(['--repository', 'chetwerikoff/orchestrator-pack', '--work-class', 'smoke'])).toThrow(/work-class/u);
  });

  it.each([
    ['manager missing run', ['--repository', 'chetwerikoff/orchestrator-pack', '--work-class', 'manager', '--task', 'task-1', '--worktree', 'id:w']],
    ['manager both task and brief', ['--repository', 'chetwerikoff/orchestrator-pack', '--work-class', 'manager', '--run', 'run-1', '--task', 'task-1', '--manager-brief', 'brief', '--worktree', 'id:w']],
    ['manager neither task nor brief', ['--repository', 'chetwerikoff/orchestrator-pack', '--work-class', 'manager', '--run', 'run-1', '--worktree', 'id:w']],
    ['existing manager Task with name', ['--repository', 'chetwerikoff/orchestrator-pack', '--work-class', 'manager', '--run', 'run-1', '--task', 'task-1', '--worktree-name', 'wt']],
    ['fresh manager brief with selector', ['--repository', 'chetwerikoff/orchestrator-pack', '--work-class', 'manager', '--run', 'run-1', '--manager-brief', 'brief', '--worktree', 'id:w']],
    ['worker missing task', ['--repository', 'chetwerikoff/orchestrator-pack', '--work-class', 't2', '--worktree', 'id:w']],
    ['both worktree selectors', ['--repository', 'chetwerikoff/orchestrator-pack', '--work-class', 't2', '--task', 'task-1', '--worktree', 'id:w', '--worktree-name', 'wt']],
    ['neither worktree selector', ['--repository', 'chetwerikoff/orchestrator-pack', '--work-class', 't2', '--task', 'task-1']],
    ['manager-only option on worker', ['--repository', 'chetwerikoff/orchestrator-pack', '--work-class', 't2', '--task', 'task-1', '--run', 'run-1', '--worktree', 'id:w']],
  ] as const)('CLI rejects semantically malformed invocation before effects: %s', (_label, argv) => {
    expect(() => parseLaunchAssistantCli(argv)).toThrow();
  });

  it('CLI entrypoint exits non-zero for semantic shape rejected before dependencies/effects', async () => {
    const entrypoint = fileURLToPath(new URL('./supervised-task-launch-assistant.ts', import.meta.url));
    const execution = await runProcess({
      command: process.execPath,
      args: [
        '--experimental-strip-types', entrypoint,
        '--repository', 'chetwerikoff/orchestrator-pack',
        '--work-class', 'manager',
        '--run', 'run-1',
        '--manager-brief', 'brief',
      ],
      inheritParentEnv: true,
      allowEmptyStdout: true,
      timeoutMs: 5_000,
    });
    expect(execution.ok).toBe(false);
    expect(execution.exitCode).toBe(1);
    expect(execution.stdout).toBe('');
    expect(execution.stderr).toMatch(/target project|worktree/u);
  });

  it.each([
    ['partial issue number', ['--repository', 'chetwerikoff/orchestrator-pack', '--work-class', 't2', '--issue-number', '12abc']],
    ['duplicate option', ['--repository', 'chetwerikoff/orchestrator-pack', '--work-class', 't2', '--task', 'task-1', '--task', 'task-2']],
    ['unknown option', ['--repository', 'chetwerikoff/orchestrator-pack', '--work-class', 't2', '--unexpected', 'value']],
  ] as const)('CLI rejects malformed invocation: %s', (_label, argv) => {
    expect(() => parseLaunchAssistantCli(argv)).toThrow();
  });
});


describe('Issue #2461 bounded pack OpenCode primary probe', () => {
  const args = ['--project', 'orchestrator-pack', '--work-class', 'manager',
    '--start-mode', 'exact_terminal_worktree', '--timeout-ms', '50000'];

  it('rejects unrelated work class, provider route, arguments and zero budget before an action', () => {
    expect(parseOpenCodePrimaryProbeArgs(args)).toEqual({ projectId: 'orchestrator-pack', timeoutMs: 50_000 });
    for (const bad of [
      [...args.slice(0, 3), 't2', ...args.slice(4)],
      [...args.slice(0, 5), 'provider_new_top_level', ...args.slice(6)],
      [...args.slice(0, -1), '0'],
      [...args, '--repository', 'other/repo'],
    ]) expect(() => parseOpenCodePrimaryProbeArgs(bad)).toThrow();
  });

  function syntheticTarget(root: string) {
    return {
      projectId: 'orchestrator-pack', repository: 'chetwerikoff/orchestrator-pack',
      primaryRoot: root,
    } as ReturnType<typeof import('../lib/target-context.ts').resolveTargetContext>;
  }

  it('passes only an adopted pack manager OpenCode route, watches actual debug config and removes owned scratch', async () => {
    const root = mkdtempSync(join(tmpdir(), 'opk2461-primary-'));
    const scratch = join(tmpdir(), `opk-opencode-state-${randomUUID()}`);
    const commands: string[] = [];
    let persistentState = 'unchanged';
    const profile = await resolveLiveExecutorProfile('manager', opencodeProfileEnv('manager'), 'exact_terminal_worktree', async (args) => opencodeProbeResult(args, true));
    if (profile.status !== 'ok') throw new Error('fixture profile failed');
    try {
      const result = await runOpenCodePrimaryProbe(args, {
        resolveTarget: () => syntheticTarget(root),
        resolveProfile: async (_class, _env, _mode, execute) => {
          const catalog = await execute(['opencode', 'models'], 5000);
          if (!catalog.ok) throw new Error('synthetic catalog failed');
          return profile;
        },
        finalizeProfile: async (selected, primaryRoot, execute) => {
          expect(primaryRoot).toBe(root);
          await execute(['opencode', 'debug', 'config'], 5000, { XDG_STATE_HOME: scratch }, primaryRoot);
          return { status: 'ok', value: selected, evidence: { exactContext: true } };
        },
        execute: async (command, timeoutMs, env, cwd) => {
          expect(timeoutMs).toBeGreaterThan(0);
          expect(cwd).toBe(root);
          expect(env?.XDG_CACHE_HOME).toMatch(/opk-launch-canary-/u);
          commands.push(command.join(' '));
          if (command[2] === 'config') {
            mkdirSync(scratch, { recursive: true });
            writeFileSync(join(scratch, 'scratch'), 'owned');
          }
          return { ok: true, stdout: 'synthetic', stderr: '' };
        },
        snapshot: () => persistentState,
      }, opencodeProfileEnv('manager'));
      expect(result).toMatchObject({
        route: 'manager/opencode/exact_terminal_worktree', outcome: 'pass',
        reason: 'installed_primary_context_verified', cleanup_verified: true,
      });
      expect(commands).toEqual(['opencode models', 'opencode debug config']);
      expect(existsSync(scratch)).toBe(false);
      expect(persistentState).toBe('unchanged');
    } finally {
      rmSync(scratch, { recursive: true, force: true });
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails before any executor action on a non-OpenCode manager selection or wrong pack card', async () => {
    const execute = vi.fn(async () => ({ ok: true, stdout: 'irrelevant', stderr: '' }));
    const root = mkdtempSync(join(tmpdir(), 'opk2461-reject-'));
    try {
      const refused = await runOpenCodePrimaryProbe(args, {
        resolveTarget: () => syntheticTarget(root),
        execute,
      }, profileEnv());
      expect(refused).toMatchObject({ outcome: 'incomplete', reason: 'manager_opencode_profile_unverified' });
      const wrong = await runOpenCodePrimaryProbe(args, {
        resolveTarget: () => ({ ...syntheticTarget(root), repository: 'foreign/repository' }),
        execute,
      }, opencodeProfileEnv('manager'));
      expect(wrong).toMatchObject({ outcome: 'incomplete', reason: 'selected_pack_card_mismatch' });
      expect(execute).not.toHaveBeenCalled();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('flags a persistent config write, timeout and never starts an Orca Task or terminal', async () => {
    const root = mkdtempSync(join(tmpdir(), 'opk2461-snapshot-'));
    const profile = await resolveLiveExecutorProfile('manager', opencodeProfileEnv('manager'), 'exact_terminal_worktree', async (args) => opencodeProbeResult(args, true));
    if (profile.status !== 'ok') throw new Error('fixture profile failed');
    let persistentState = 'before';
    const calls: string[][] = [];
    try {
      const result = await runOpenCodePrimaryProbe(args, {
        resolveTarget: () => syntheticTarget(root),
        resolveProfile: async (_class, _env, _mode, execute) => {
          await execute(['opencode', 'debug', 'config'], 2000);
          return profile;
        },
        execute: async (command) => {
          calls.push([...command]);
          persistentState = 'changed';
          return { ok: true, stdout: '', stderr: '' };
        },
        snapshot: () => persistentState,
      }, opencodeProfileEnv('manager'));
      expect(result).toMatchObject({ outcome: 'incomplete', reason: 'persistent_config_changed' });
      expect(calls).toEqual([['opencode', 'debug', 'config']]);
      expect(calls.some((c) => c.includes('orca') || c.includes('start') || c.includes('spawn'))).toBe(false);

      let now = 0;
      const timeout = await runOpenCodePrimaryProbe(
        [...args.slice(0, -1), '100'],
        {
          now: () => (now += 150),
          resolveTarget: () => syntheticTarget(root),
          snapshot: () => 'constant',
          execute: async () => ({ ok: true, stdout: '', stderr: '' }),
        },
        opencodeProfileEnv('manager'),
      );
      expect(timeout).toMatchObject({ outcome: 'incomplete', reason: 'probe_timeout' });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('machine-local executor profile store', () => {
  it('overlays fenced values once, with store values winning in task resolution', () => {
    let reads = 0;
    const env = {
      PATH: '/operator/bin',
      PACK_EXECUTOR_T2_AGENT: 'cursor-agent',
      PACK_EXECUTOR_T2_MODEL: 'live-task-model',
      PACK_EXECUTOR_T2_EFFORT: 'live-task-effort',
      PACK_EXECUTOR_SMOKE_ROUTINE_AGENT: 'cursor',
      PACK_EXECUTOR_SMOKE_ROUTINE_MODEL: 'live-smoke-model',
      PACK_EXECUTOR_SMOKE_ROUTINE_EFFORT: 'live-smoke-effort',
    };
    const effectiveEnv = overlayExecutorProfileEnv(env, {
      storePath: '/operator/executor-profiles.env',
      readFile: () => {
        reads += 1;
        return [
          '# operator-owned profiles',
          'PACK_EXECUTOR_T2_AGENT=cursor-agent',
          'PACK_EXECUTOR_T2_MODEL=store-task-model',
          'PACK_EXECUTOR_T2_EFFORT=store-task-effort',
          'PACK_EXECUTOR_SMOKE_ROUTINE_AGENT=cursor',
          'PACK_EXECUTOR_SMOKE_ROUTINE_MODEL=store-smoke-model',
          'PACK_EXECUTOR_SMOKE_ROUTINE_EFFORT=store-smoke-effort',
        ].join('\n');
      },
    });

    expect(reads).toBe(1);
    expect(effectiveEnv.PATH).toBe('/operator/bin');
    expect(resolveExecutorProfile('t2', effectiveEnv, 'exact_terminal_worktree')).toMatchObject({
      status: 'ok',
      value: { launchCommand: "cursor-agent --model 'store-task-model-store-task-effort'" },
    });

  });

  it('keeps explicit PACK_EXECUTOR_MANAGER_AGENT, MODEL, and EFFORT through the launch overlay', () => {
    const env = {
      PATH: '/operator/bin',
      PACK_EXECUTOR_FF_LOCAL_AGENT: 'cursor-agent',
      PACK_EXECUTOR_FF_LOCAL_MODEL: 'grok-4.7',
      PACK_EXECUTOR_FF_LOCAL_EFFORT: 'high',
      PACK_EXECUTOR_MANAGER_AGENT: 'cursor-agent',
      PACK_EXECUTOR_MANAGER_MODEL: 'grok-4.7',
      PACK_EXECUTOR_MANAGER_EFFORT: 'high',
    };
    const effectiveEnv = overlayExecutorProfileEnv(env, {
      storePath: '/operator/executor-profiles.env',
      readFile: () => [
        'PACK_EXECUTOR_MANAGER_AGENT=opencode',
        'PACK_EXECUTOR_MANAGER_MODEL=openai/gpt-6-luna',
        'PACK_EXECUTOR_MANAGER_EFFORT=medium',
      ].join('\n'),
    });

    expect(effectiveEnv.PACK_EXECUTOR_MANAGER_AGENT).toBe('cursor-agent');
    expect(effectiveEnv.PACK_EXECUTOR_MANAGER_MODEL).toBe('grok-4.7');
    expect(effectiveEnv.PACK_EXECUTOR_MANAGER_EFFORT).toBe('high');
    expect(resolveExecutorProfile('manager', effectiveEnv, 'exact_terminal_worktree')).toMatchObject({
      status: 'ok',
      value: { family: 'cursor', launchCommand: "cursor-agent --model 'grok-4.7-high'" },
    });
  });

  it.each(['', ' \t '])('refuses explicit empty manager overrides instead of the stored manager profile (%j)', (explicit) => {
    const options = {
      storePath: '/operator/executor-profiles.env',
      readFile: () => [
        'PACK_EXECUTOR_MANAGER_AGENT=opencode',
        'PACK_EXECUTOR_MANAGER_MODEL=openai/gpt-6-luna',
        'PACK_EXECUTOR_MANAGER_EFFORT=medium',
        'PACK_EXECUTOR_FF_LOCAL_AGENT=opencode',
        'PACK_EXECUTOR_FF_LOCAL_MODEL=openai/gpt-6.1-sol',
        'PACK_EXECUTOR_FF_LOCAL_EFFORT=medium',
      ].join('\n'),
    };
    const env = {
      PACK_EXECUTOR_MANAGER_AGENT: explicit,
      PACK_EXECUTOR_MANAGER_MODEL: explicit,
      PACK_EXECUTOR_MANAGER_EFFORT: explicit,
    };
    const effective = overlayExecutorProfileEnv(env, options);
    expect(effective).toMatchObject(env);
    expect(effective.PACK_EXECUTOR_MANAGER_MODEL).not.toBe('openai/gpt-6-luna');
    const missingVariables = Object.keys(env);
    expect(resolveExecutorProfile('manager', effective, 'exact_terminal_worktree')).toMatchObject({
      status: 'continue',
      cause: 'executor_profile_missing',
      evidence: { missingVariables },
      nextAction: {
        kind: 'repair_executor_profile',
        note: `export the required stable profile variables: ${missingVariables.join(',')}`,
      },
    });
    expect(overlayExecutorProfileEnv({}, options)).toMatchObject({
      PACK_EXECUTOR_MANAGER_AGENT: 'opencode',
      PACK_EXECUTOR_MANAGER_MODEL: 'openai/gpt-6-luna',
      PACK_EXECUTOR_MANAGER_EFFORT: 'medium',
      PACK_EXECUTOR_FF_LOCAL_AGENT: 'opencode',
      PACK_EXECUTOR_FF_LOCAL_MODEL: 'openai/gpt-6.1-sol',
      PACK_EXECUTOR_FF_LOCAL_EFFORT: 'medium',
    });
  });

  it('rejects a foreign key before applying any store values and never changes PATH', () => {
    const env = { PATH: '/operator/bin', PACK_EXECUTOR_T2_MODEL: 'live-model' };
    expect(() => overlayExecutorProfileEnv(env, {
      storePath: '/operator/executor-profiles.env',
      readFile: () => 'PACK_EXECUTOR_T2_MODEL=store-model\nPATH=/unsafe/bin\n',
    })).toThrow('executor_profile_store_malformed:line=2:key=PATH');
    expect(env).toEqual({ PATH: '/operator/bin', PACK_EXECUTOR_T2_MODEL: 'live-model' });
  });

  it('treats a missing store as no overlay', () => {
    const env = { PATH: '/operator/bin' };
    const missing = () => {
      const error = new Error('missing') as Error & { code?: string };
      error.code = 'ENOENT';
      throw error;
    };
    expect(readExecutorProfileStore({ storePath: '/operator/missing/executor-profiles.env', readFile: missing })).toEqual({});
    expect(overlayExecutorProfileEnv(env, { storePath: '/operator/missing/executor-profiles.env', readFile: missing })).toBe(env);
  });
});

describe('Issue #2655 terminal same-Task start and lossless dirty reuse', () => {
  const nativeGone = (state: 'failed' | 'abandoned' | 'cancelled' | 'done' | 'completed') =>
    async (assignment: WorkerAssignment) => ({
      taskId: assignment.taskId, dispatchId: assignment.bindingKey,
      dispatchState: state, workerAbsent: true as const, worktreeId: 'repo::exact-worktree',
    });

  const terminal = (status: string): DispatchObservation => ({
    kind: 'present', dispatchId: 'ctx_3761867313e2', status,
  });
  const owned = (): WorkerAssignment => ({
    ...readyStart('task-1').assignment,
    role: 'worker',
    bindingKey: 'ctx_3761867313e2',
  } as WorkerAssignment);

  it.each(['failed', 'abandoned', 'cancelled', 'done', 'completed'] as const)(
    'allows the exact %s current Dispatch at both new-start observations', async (status) => {
      let starts = 0;
      const launched = await runSupervisedTaskLaunchAssistant(launchInput('t2'), deps({
        currentAssignment: owned(), dispatch: [terminal(status), terminal(status)],
        proveTerminalGone: nativeGone(status),
        onSupervised: () => { starts += 1; },
      }));
      expect(launched).toMatchObject({
        outcome: 'ready', resources: { taskId: 'task-1', dispatchId: 'dispatch-1' },
      });
      expect(starts).toBe(1);
    },
  );

  it.each([
    { name: 'still-dispatched', early: terminal('dispatched'), final: terminal('dispatched') },
    { name: 'foreign Dispatch', early: { kind: 'present', dispatchId: 'foreign', status: 'failed' }, final: terminal('failed') },
    { name: 'unknown status', early: { kind: 'present', dispatchId: 'ctx_3761867313e2' }, final: terminal('failed') },
  ] as const)('refuses $name without starting an additional worker', async ({ early, final }) => {
    let spawns = 0;
    let starts = 0;
    const launched = await runSupervisedTaskLaunchAssistant(launchInput('t2'), deps({
      currentAssignment: owned(), dispatch: [early, final],
      adapter: runtimeAdapter({ onSpawn: () => { spawns += 1; } }),
      onSupervised: () => { starts += 1; },
    }));
    expect(launched).toMatchObject({
      outcome: 'continue', stage: 'dispatch_admission_early', observedCause: 'fresh_dispatch_not_absent',
    });
    expect(spawns).toBe(0);
    expect(starts).toBe(0);
  });

  it.each(['missing', 'foreign', 'stale-state'] as const)(
    'refuses %s terminal-gone proof before worktree or new terminal effects', async (caseName) => {
      let prepares = 0; let spawns = 0; let starts = 0;
      const old = owned();
      const actual = nativeGone('completed');
      const proof: NonNullable<LaunchDependencies['proveTerminalGone']> = async (assignment) => {
        if (caseName === 'missing') return null;
        const witness = await actual(assignment);
        return caseName === 'foreign'
          ? { ...witness, dispatchId: 'ctx_foreign' }
          : { ...witness, dispatchState: 'failed' };
      };
      const launched = await runSupervisedTaskLaunchAssistant(launchInput('t2'), {
        ...deps({
          currentAssignment: old,
          dispatch: [terminal('completed'), terminal('completed')],
          adapter: runtimeAdapter({ onSpawn: () => { spawns += 1; } }),
          onWorktree: () => { prepares += 1; },
          onSupervised: () => { starts += 1; },
          proveTerminalGone: proof,
        }),
      });
      expect(launched).toMatchObject({
        outcome: 'continue', stage: 'dispatch_admission_early', observedCause: 'fresh_dispatch_not_absent',
      });
      expect(prepares).toBe(0);
      expect(spawns).toBe(0);
      expect(starts).toBe(0);
    },
  );

  it('refuses a Dispatch that becomes live or changes after terminal early witness', async () => {
    let starts = 0;
    const launched = await runSupervisedTaskLaunchAssistant(launchInput('t2'), deps({
      currentAssignment: owned(), dispatch: [terminal('failed'), terminal('dispatched')],
      proveTerminalGone: nativeGone('failed'),
      onSupervised: () => { starts += 1; },
    }));
    expect(launched).toMatchObject({
      outcome: 'continue', stage: 'dispatch_admission_final', observedCause: 'fresh_dispatch_not_absent',
    });
    expect(starts).toBe(0);
  });

  it.each([
    ['assignment retired', null, 'start_new_task'],
    ['assignment still present', 'owned', 'reconcile_dispatch'],
  ] as const)('#2717 C1 refuses before any spawn when the final Dispatch is absent after an owned terminal early proof: %s', async (_label, finalRow, nextKind) => {
    let spawns = 0; let starts = 0; let reads = 0;
    const base = deps({
      currentAssignment: owned(), dispatch: [terminal('failed'), { kind: 'absent' }],
      proveTerminalGone: nativeGone('failed'),
      adapter: runtimeAdapter({ onSpawn: () => { spawns += 1; } }),
      onSupervised: () => { starts += 1; },
    });
    const launched = await runSupervisedTaskLaunchAssistant({ ...launchInput('t2'), projectId: 'orchestrator-pack' }, {
      ...base,
      readCurrentAssignment: () => { reads += 1; return reads === 1 || finalRow === 'owned' ? owned() : null; },
    });
    expect(launched).toMatchObject({
      outcome: 'continue', stage: 'dispatch_admission_final', observedCause: 'fresh_dispatch_not_absent',
      nextAction: { kind: nextKind },
    });
    expect(spawns).toBe(0);
    expect(starts).toBe(0);
  });

  it('#2717 C1 keeps the ordinary first start when both Dispatch reads are absent', async () => {
    let spawns = 0; let starts = 0;
    const launched = await runSupervisedTaskLaunchAssistant(launchInput('t2'), deps({
      dispatch: [{ kind: 'absent' }, { kind: 'absent' }],
      adapter: runtimeAdapter({ onSpawn: () => { spawns += 1; } }),
      onSupervised: () => { starts += 1; },
    }));
    expect(launched.outcome).toBe('ready');
    expect(spawns).toBe(1); expect(starts).toBe(1);
  });

  it('recovers dirty manager without an existing PR only from exact native Run/Task and old worktree', async () => {
    const fixture = managerReuseFixture({ noPr: true, status: ' M tests/test_database_guard.py\n' });
    const expected = {
      ...readyStart('task_old').assignment,
      role: 'orchestrator',
      issueNumber: 2430, taskId: 'task_old', bindingKey: 'ctx_2055f1bb0511',
    } as WorkerAssignment;
    const execute: typeof fixture.execute = async (argv, timeout, env, cwd) => {
      if (argv[0] === 'orca' && argv[1] === 'orchestration') {
        if (argv[2] === 'dispatch-show') {
          expect(argv).toContain('task_old');
          return { ok: true, stdout: okEnvelope({
            dispatch: { id: 'ctx_2055f1bb0511', status: 'failed' },
          }) };
        }
        if (argv[2] === 'worker-show') {
          expect(argv).toContain('ctx_2055f1bb0511');
          return { ok: true, stdout: okEnvelope({
            dispatch: { status: 'failed' },
            worker: { worktree_id: 'repo::existing', state: 'abandoned', stage: 'terminal_missing' },
            terminal: null, observation: { exactWorker: false, status: 'missing' },
          }) };
        }
      }
      return fixture.execute(argv, timeout, env, cwd);
    };
    const result = await prepareWorktreeWithOrca({
      repository: 'chetwerikoff/orchestrator-pack', issueNumber: 2430,
      taskId: 'task-1', worktreeSelector: 'id:repo::existing',
      managerTaskRunId: 'run-1', managerRefresh: true, defaultBranch: 'main',
      reuseAssignment: expected,
    }, execute);
    expect(result).toMatchObject({
      status: 'ok', evidence: {
        reuse: 'dirty_preserved', previousDispatchId: 'ctx_2055f1bb0511',
      },
    });
    expect(fixture.calls.some((argv) => argv[0] === 'gh')).toBe(false);
    expect(fixture.calls.some((argv) =>
      argv[0] === 'git' && ['merge', 'reset', 'stash', 'clean'].includes(argv[1]!))).toBe(false);
    expect(fixture.head()).toBe('1'.repeat(40));
  });

  it('does not launch a foreign manager from an unbound dirty PR with a byte-identical 14-line test diff', async () => {
    const root = mkdtempSync(join(tmpdir(), 'opk-2655-dirty-worktree-'));
    const testFile = join(root, 'tests', 'test_database_guard.py');
    const untracked = join(root, 'migration-backup.diff');
    try {
      mkdirSync(join(root, 'tests'), { recursive: true });
      writeFileSync(testFile, Array.from({ length: 14 }, (_value, index) =>
        `# preserved reboot change ${index + 1}\n`).join(''));
      writeFileSync(untracked, 'diff --git a/old b/new\n+do not delete\n');
      const beforeTest = readFileSync(testFile);
      const beforeUntracked = readFileSync(untracked);
      const dirty = ' M tests/test_database_guard.py\n?? migration-backup.diff\n';
      const fixture = managerReuseFixture({
        worktreeId: 'manager-worktree', worktreePath: root, status: dirty,
      });
      let starts = 0;
      const result = await runSupervisedTaskLaunchAssistant({
        ...launchInput('manager'), issueNumber: 2430, defaultBranch: 'main',
      }, {
        ...deps({
          adapter: runtimeAdapter({ worker: { ...worker, workspacePath: root } }),
          onSupervised: () => { starts += 1; },
        }),
        prepareWorktree: (request) => prepareWorktreeWithOrca(request, fixture.execute),
      });
      expect(result).toMatchObject({
        outcome: 'continue', stage: 'worktree_prepare', observedCause: 'worktree_reuse_ownership_unproven',
      });
      expect(starts).toBe(0);
      expect(readFileSync(testFile)).toEqual(beforeTest);
      expect(readFileSync(untracked)).toEqual(beforeUntracked);
      expect(fixture.head()).toBe('1'.repeat(40));
      expect(fixture.mergeTransitions()).toBe(0);
      expect(fixture.calls.filter((argv) =>
        argv.join(' ') === 'git status --porcelain=v1 --untracked-files=all')).toHaveLength(1);
      expect(fixture.calls.some((argv) =>
        argv[0] === 'git' && ['merge', 'reset', 'stash', 'rebase'].includes(argv[1]!))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('rejects a dirty PR-only checkout without native Task ownership', async () => {
    const dirty = ' M tests/test_database_guard.py\n?? migration-backup.diff\n';
    const fixture = managerReuseFixture({ status: dirty });
    const outcome = await prepareWorktreeWithOrca({
      repository: 'chetwerikoff/orchestrator-pack', taskId: 'task-1',
      managerRefresh: true, managerTaskRunId: 'run-1', issueNumber: 2430,
      worktreeSelector: 'id:repo::existing', defaultBranch: 'main',
    }, fixture.execute);
    expect(outcome).toMatchObject({ status: 'continue', cause: 'worktree_reuse_ownership_unproven' });
    expect(fixture.head()).toBe('1'.repeat(40));
    expect(fixture.mergeTransitions()).toBe(0);
    expect(fixture.calls.filter((argv) => argv.join(' ') === 'git status --porcelain=v1 --untracked-files=all')).toHaveLength(1);
    expect(fixture.calls.some((argv) => argv[0] === 'git' && ['merge', 'reset', 'rebase'].includes(argv[1]!))).toBe(false);
  });

  it('refuses a dirty foreign PR and a dirty manager with no exact Run/Task authorization', async () => {
    for (const options of [{ prOverrides: { headRefOid: '9'.repeat(40) } }, { noPr: true }]) {
      const fixture = managerReuseFixture({ status: ' M tests/test_database_guard.py\n', ...options });
      const outcome = await prepareWorktreeWithOrca({
        repository: 'chetwerikoff/orchestrator-pack', taskId: 'task-1',
        managerRefresh: true, managerTaskRunId: 'run-1', issueNumber: 2430,
        worktreeSelector: 'id:repo::existing', defaultBranch: 'main',
      }, fixture.execute);
      expect(outcome.status).toBe('continue');
      expect(fixture.mergeTransitions()).toBe(0);
    }
    const fixture = managerReuseFixture({ status: ' M tests/test_database_guard.py\n' });
    const outcome = await prepareWorktreeWithOrca({
      repository: 'chetwerikoff/orchestrator-pack', taskId: 'task-1',
      managerRefresh: true, worktreeSelector: 'id:repo::existing',
    }, fixture.execute);
    expect(outcome).toMatchObject({ status: 'continue', cause: 'worktree_reuse_ownership_unproven' });
    expect(fixture.mergeTransitions()).toBe(0);
  });
  it('refuses fresh dirty manager worktree after setup without erasing test changes', async () => {
    const root = '/tmp/fresh-manager';
    const dirty = ' M tests/test_database_guard.py\n';
    const commands: string[][] = [];
    const outcome = await prepareWorktreeWithOrca({
      repository: 'chetwerikoff/orchestrator-pack',
      taskId: 'task-1', issueNumber: 2655,
      worktreeName: 'fresh-manager', baseBranch: 'origin/main', managerRefresh: true,
    }, async (argv, _timeout, _env, cwd) => {
      commands.push([...argv]);
      const joined = argv.join(' ');
      if (joined === 'orca repo list --json')
        return { ok: true, stdout: repoListEnvelope([registeredOrcaRepo('orca-repo-1', '/tmp/primary')]) };
      if (joined === 'git rev-parse --show-toplevel')
        return { ok: true, stdout: (cwd ?? '') + '\n' };
      if (joined === 'git remote get-url origin')
        return { ok: true, stdout: 'git@github.com:chetwerikoff/orchestrator-pack.git\n' };
      if (joined === 'git worktree prune --expire=now' && cwd === '/tmp/primary') {
        return { ok: true, stdout: '' };
      }
      if (joined.startsWith('orca worktree create '))
        return { ok: true, stdout: okEnvelope({ worktree: { id: 'repo::fresh-manager', path: root } }) };
      if (joined === 'git worktree list --porcelain')
        return { ok: true, stdout: [
          'worktree /tmp/primary', `HEAD ${'2'.repeat(40)}`, 'branch refs/heads/main', '',
          `worktree ${root}`, `HEAD ${'2'.repeat(40)}`, 'branch refs/heads/fresh-manager', '',
        ].join('\n') };
      if (joined === 'git status --porcelain=v1 --untracked-files=all')
        return { ok: true, stdout: dirty };
      return { ok: false, stdout: '', stderr: 'unexpected ' + joined };
    });
    expect(outcome).toMatchObject({ status: 'continue', cause: 'manager_worktree_dirty' });
    expect(commands.filter((argv) => argv.join(' ') === 'git worktree prune --expire=now')).toHaveLength(0);
    expect(commands.some((argv) => argv[0] === 'git' && ['merge', 'reset', 'rebase', 'stash'].includes(argv[1]!))).toBe(false);
    expect(commands.some((argv) => argv.join(' ') === 'git status --porcelain=v1 --untracked-files=all')).toBe(true);
  });

});

function exactEmptyWorkerRestoreCensusFixture(expectedPath: string) {
  let terminalLists = 0;
  let processScans = 0;
  const censusAdapter = new OrcaTaskRuntimeAdapter({
    runJson: <T>(args: readonly string[]): OrcaJsonResponse<T> => {
      if (args.join(' ') !== 'terminal list') {
        throw new Error('unexpected synthetic terminal census operation: ' + args.join(' '));
      }
      terminalLists += 1;
      return { ok: true, result: { terminals: [], totalCount: 0, truncated: false } as T };
    },
  });
  return {
    observe: (path: string) => {
      expect(path).toBe(expectedPath);
      return observeQuiescentRestoreCensus(censusAdapter, path, (canonicalPath) => {
        expect(canonicalPath).toBe(realpathSync(expectedPath));
        processScans += 1;
        return [];
      }, 'linux');
    },
    counts: () => ({ terminalLists, processScans }),
  };
}

describe('Issue #2655 worker existing-worktree relaunch', () => {
  const bound = (): WorkerAssignment => ({
    ...readyStart('task_original').assignment,
    role: 'worker',
    issueNumber: 1479, taskId: 'task_original', bindingKey: 'ctx_3761867313e2',
  } as WorkerAssignment);

  it('preserves the exact 14-line diff and untracked bytes on a fresh Task in the old worker worktree', async () => {
    const root = mkdtempSync(join(tmpdir(), 'opk-2655-worker-reboot-'));
    const testFile = join(root, 'tests', 'test_database_guard.py');
    const untracked = join(root, 'migration-backup.diff');
    try {
      mkdirSync(join(root, 'tests'), { recursive: true });
      writeFileSync(testFile, Array.from({ length: 14 }, (_line, n) => `# edit ${n + 1}\n`).join(''));
      writeFileSync(untracked, 'untracked work preserved\n');
      const before = readFileSync(testFile);
      const beforeUntracked = readFileSync(untracked);
      const fixture = managerReuseFixture({
        worktreeId: 'repo::existing', worktreePath: root,
        status: ' M tests/test_database_guard.py\n?? migration-backup.diff\n',
      });
      const inspected: string[][] = [];
      const execute: typeof fixture.execute = async (argv, timeout, env, cwd) => {
        if (argv[0] === 'orca' && argv[1] === 'orchestration') {
          inspected.push([...argv]);
          if (argv[2] === 'dispatch-show') {
            return { ok: true, stdout: okEnvelope({
              dispatch: { id: 'ctx_3761867313e2', status: 'failed' },
            }) };
          }
          if (argv[2] === 'worker-show') {
            return { ok: true, stdout: okEnvelope({
              dispatch: { id: 'ctx_3761867313e2', status: 'failed' },
              worker: { agent_terminal_handle: 'term-old', worktree_id: 'repo::existing', state: 'abandoned', stage: 'terminal_missing' },
              terminal: null, observation: { exactWorker: false, status: 'missing' },
            }) };
          }
        }
        return fixture.execute(argv, timeout, env, cwd);
      };
      const previous = bound();
      const census = exactEmptyWorkerRestoreCensusFixture(root);
      const previousTerminal: DispatchObservation = { kind: 'present', dispatchId: previous.bindingKey, status: 'failed' };
      let started = 0;
      const outcome = await runSupervisedTaskLaunchAssistant({
        ...launchInput('t2'),
        taskId: 'task_6af384b00044', worktreeName: undefined, worktreeSelector: 'id:repo::existing',
      }, {
        ...deps({
          currentAssignment: previous,
          dispatch: [{ kind: 'absent' }, previousTerminal, { kind: 'absent' }, previousTerminal],
          adapter: runtimeAdapter({ worker: { ...worker, workspacePath: root } }),
          onSupervised: () => { started += 1; },
        }),
        proveTerminalGone: (assignment) => readTerminalGoneDispatch(assignment,
          (args) => execute(['orca', ...args])),
        resolveRestoreWorktree: async (selector) => {
          expect(selector).toBe('id:repo::existing');
          return { status: 'ok', value: { id: 'repo::existing', path: root } };
        },
        observeRestoreQuiescence: census.observe,
        prepareWorktree: (request) => prepareWorktreeWithOrca(request, execute),
      });
      expect(outcome).toMatchObject({
        outcome: 'ready', resources: { taskId: 'task_6af384b00044', worktreePath: root },
      });
      expect(started).toBe(1);
      expect(inspected.filter((call) => call[2] === 'dispatch-show')).toHaveLength(3);
      expect(inspected.filter((call) => call[2] === 'worker-show')).toHaveLength(3);
      expect(inspected.every((call) => call.includes(call[2] === 'dispatch-show'
        ? previous.taskId : previous.bindingKey))).toBe(true);
      expect(census.counts()).toEqual({ terminalLists: 2, processScans: 2 });
      expect(readFileSync(testFile)).toEqual(before);
      expect(readFileSync(untracked)).toEqual(beforeUntracked);
      expect(fixture.mergeTransitions()).toBe(0);
      expect(fixture.head()).toBe('1'.repeat(40));
      expect(fixture.calls.some((argv) =>
        argv[0] === 'git' && ['merge', 'reset', 'stash', 'rebase'].includes(argv[1]!))).toBe(false);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it.each(['foreign owner', 'live worker', 'unverified worktree'] as const)(
    'rejects %s before worker effects', async (scenario) => {
      const fixture = managerReuseFixture({ status: ' M tests/test_database_guard.py\n' });
      const execute: typeof fixture.execute = async (argv, timeout, env, cwd) => {
        if (argv[0] === 'orca' && argv[1] === 'orchestration') {
          if (argv[2] === 'dispatch-show') {
            return { ok: true, stdout: okEnvelope({
              dispatch: { id: 'ctx_3761867313e2', status: scenario === 'live worker' ? 'dispatched' : 'failed' },
            }) };
          }
          return { ok: true, stdout: okEnvelope({
            dispatch: { status: 'failed' },
            worker: {
              worktree_id: scenario === 'foreign owner' ? 'repo::foreign'
                : scenario === 'unverified worktree' ? null : 'repo::existing',
              state: 'abandoned', stage: 'terminal_missing',
            },
            terminal: null, observation: { exactWorker: false, status: 'missing' },
          }) };
        }
        return fixture.execute(argv, timeout, env, cwd);
      };
      const response = await prepareWorktreeWithOrca({
        repository: 'chetwerikoff/orchestrator-pack', issueNumber: 1479,
        taskId: 'task_new', worktreeSelector: 'id:repo::existing',
        baseBranch: 'origin/main', defaultBranch: 'main',
        reuseAssignment: bound(),
      }, execute);
      expect(response).toMatchObject({ status: 'continue', cause: 'worktree_reuse_ownership_unproven' });
      expect(fixture.mergeTransitions()).toBe(0);
    },
  );
});

describe('Issue #2655 real parsed Cursor reboot route', () => {
  const target = () => ({
    projectId: 'orchestrator-pack', repository: 'chetwerikoff/orchestrator-pack',
    primaryRoot: '/tmp/primary', defaultBranch: 'main',
  } as ReturnType<typeof import('../lib/target-context.ts').resolveTargetContext>);

  it('chooses exact mode for worker and manager --worktree and refuses conflicting provider route', () => {
    for (const workClass of ['t2', 'manager'] as const) {
      const argv = [
        '--project', 'orchestrator-pack', '--work-class', workClass,
        '--issue-number', '2655',
        ...(workClass === 'manager' ? ['--run', 'run-1'] : []),
        '--task', 'task_new', '--worktree', 'id:repo::existing',
      ];
      expect(parseLaunchAssistantCli(argv, profileEnv(), target).startMode)
        .toBe('exact_terminal_worktree');
      expect(() => parseLaunchAssistantCli([...argv, '--start-mode', 'provider_new_top_level'],
        profileEnv(), target)).toThrow(/exact_terminal_worktree/u);
    }
  });

  it('launches actual supervised start from parsed CLI and native absent Dispatch while preserving dirty bytes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'opk-2655-real-cli-'));
    const edited = join(root, 'tests', 'test_database_guard.py');
    const untracked = join(root, 'local.patch');
    try {
      mkdirSync(join(root, 'tests'), { recursive: true });
      writeFileSync(edited, Array.from({ length: 14 }, (_line, index) =>
        '# kept change ' + (index + 1) + '\n').join(''));
      writeFileSync(untracked, 'uncommitted bytes stay here\n');
      const before = readFileSync(edited);
      const beforeUntracked = readFileSync(untracked);
      const env = profileEnv({ OPK_BASE_DIR: root });
      const input = {
        ...parseLaunchAssistantCli([
          '--project', 'orchestrator-pack', '--work-class', 't2', '--issue-number', '2655',
          '--task', 'task_6af384b00044', '--worktree', 'id:repo::existing',
        ], env, target), env,
      };
      const file = resolveWorkerAssignmentStorePath('orchestrator-pack', env);
      const prev = await publishCurrentWorkerAssignment({
        file, projectId: 'orchestrator-pack', repository: 'chetwerikoff/orchestrator-pack',
        issueNumber: 2655, taskId: 'task_old', kind: 'local', provider: 'orca',
        bindingKey: 'ctx_3761867313e2', role: 'worker',
      });
      if (!prev.ok) throw new Error(prev.reason);
      const fixture = managerReuseFixture({
        worktreePath: root, status: ' M tests/test_database_guard.py\n?? local.patch\n',
      });
      const nativeCalls: string[][] = [];
      const oldShow = {
        dispatch: { id: 'ctx_3761867313e2', status: 'failed', last_heartbeat_at: null },
        worker: { agent_terminal_handle: 'term-old', state: 'abandoned', stage: 'terminal_missing', worktree_id: 'repo::existing' },
        terminal: null, observation: { exactWorker: false, status: 'missing' },
      };
      const inspect = async (argv: readonly string[]) => {
        nativeCalls.push([...argv]);
        if (argv[0] === 'orchestration' && argv[1] === 'dispatch-show') return {
          ok: true, stdout: okEnvelope({ dispatch: { id: 'ctx_3761867313e2', status: 'failed' } }),
        };
        if (argv[0] === 'orchestration' && argv[1] === 'worker-show') return {
          ok: true, stdout: okEnvelope(oldShow),
        };
        if (argv[0] === 'terminal' && argv[1] === 'show') return {
          ok: true, stdout: okEnvelope({ terminal: { handle: 'term-new', worktreeId: 'repo::existing' } }),
        };
        if (argv[0] === 'worktree' && argv[1] === 'show') return {
          ok: true, stdout: okEnvelope({ worktree: { id: 'repo::existing', path: root } }),
        };
        return { ok: false, stdout: '', stderr: 'unexpected native read' };
      };
      const execute = async (argv: readonly string[], timeout?: number,
        extraEnv?: Readonly<NodeJS.ProcessEnv>, cwd?: string) =>
        argv[0] === 'orca' && argv[1] === 'orchestration'
          ? inspect(argv.slice(1)) : fixture.execute(argv, timeout, extraEnv, cwd);
      const live = { ...worker, identity: {
        runtime: 'orca', id: 'term-new', generation: 'pty-new',
      }, workspacePath: root };
      const adapter = runtimeAdapter({ worker: live });
      Object.defineProperty(adapter, 'resolveAssignmentWorker', {
        value: vi.fn(() => ({
          status: 'failed', operation: 'resolve_assignment_worker', reason: 'assignment_target_unresolved',
        })),
      });
      Object.defineProperty(adapter, 'observeAssignmentLifecycle', {
        value: vi.fn(() => ({
          status: 'failed', operation: 'resolve_assignment_worker', reason: 'assignment_target_unresolved',
        })),
      });
      const census = exactEmptyWorkerRestoreCensusFixture(root);
      const oldDispatch: DispatchObservation = { kind: 'present', dispatchId: prev.assignment.bindingKey, status: 'failed' };
      const selectedModes: string[] = [];
      let realStarts = 0;
      const outcome = await runSupervisedTaskLaunchAssistant(input, {
        ...deps({ adapter, currentAssignment: prev.assignment,
          dispatch: [{ kind: 'absent' }, oldDispatch, { kind: 'absent' }, oldDispatch] }),
        resolveProfile: (workClass, inherited, mode) => {
          selectedModes.push(mode ?? 'default');
          return resolveLiveExecutorProfile(workClass, inherited, mode, async (argv) => ({
            ok: true, stdout: argv[0] === 'cursor-agent' ? 'model-medium\n' : '',
          }));
        },
        proveTerminalGone: (assignment) => readTerminalGoneDispatch(assignment, inspect),
        resolveRestoreWorktree: async (selector) => {
          expect(selector).toBe('id:repo::existing');
          return { status: 'ok', value: { id: 'repo::existing', path: root } };
        },
        observeRestoreQuiescence: census.observe,
        prepareWorktree: (request) => prepareWorktreeWithOrca(request, execute),
        runSupervisedStart: (start) => runSupervisedWorkerStart({
          ...start, inspect, execute: async () => {
            realStarts += 1;
            return { ok: true, stdout: okEnvelope({
              taskId: 'task_6af384b00044', dispatchId: 'dispatch-new', state: 'ready',
              effects: [
                { kind: 'worktree', action: 'reused', id: 'repo::existing' },
                { kind: 'setup', action: 'not_applicable', state: 'not_applicable' },
                { kind: 'terminal', role: 'agent', action: 'reused', id: 'term-new' },
                { kind: 'dispatch_input', role: 'agent', id: 'term-new', state: 'accepted' },
              ],
            }) };
          },
        }),
      });
      expect(outcome).toMatchObject({ outcome: 'ready', resources: {
        taskId: 'task_6af384b00044', dispatchId: 'dispatch-new', worktreePath: root,
      } });
      expect(selectedModes).toEqual(['exact_terminal_worktree']);
      expect(realStarts).toBe(1);
      expect(census.counts()).toEqual({ terminalLists: 2, processScans: 2 });
      expect(currentWorkerAssignment(file, 2655)).toMatchObject({
        bindingKey: 'dispatch-new', generation: prev.assignment.generation + 1,
      });
      expect(nativeCalls.some((argv) =>
        argv[0] === 'orchestration' && argv[1] === 'worker-show')).toBe(true);
      expect(readFileSync(edited)).toEqual(before);
      expect(readFileSync(untracked)).toEqual(beforeUntracked);
      expect(fixture.mergeTransitions()).toBe(0);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});

describe('Issue #2655 provider safety and same-unit dirty ownership', () => {
  it('uses the split setup for fresh default Cursor mode and rejects a dirty setup hook before input', async () => {
    const env = profileEnv();
    const selected = resolveExecutorProfile('t2', env);
    expect(selected).toMatchObject({ status: 'ok',
      value: { family: 'cursor', route: 'provider_new_top_level' } });
    const cli = parseLaunchAssistantCli([
      '--project', 'orchestrator-pack', '--work-class', 't2',
      '--issue-number', '2655', '--task', 'task-new', '--worktree-name', 'issue-2655',
    ], env, () => ({
      projectId: 'orchestrator-pack', repository: 'chetwerikoff/orchestrator-pack',
      primaryRoot: '/tmp/primary', defaultBranch: 'main',
    } as ReturnType<typeof import('../lib/target-context.ts').resolveTargetContext>));
    expect(cli.startMode).toBeUndefined();
    const fixture = freshRepoFixture({
      setupState: 'running',
      freshStatus: ' M tests/test_database_guard.py\n?? setup-hook.txt\n',
    });
    let spawns = 0;
    let starts = 0;
    const result = await runSupervisedTaskLaunchAssistant({ ...cli, env }, {
      ...deps({
        adapter: runtimeAdapter({ onSpawn: () => { spawns += 1; } }),
        onSupervised: () => { starts += 1; },
      }),
      prepareWorktree: (request) => prepareWorktreeWithOrca(request, fixture.execute),
    });
    expect(result).toMatchObject({ outcome: 'continue',
      stage: 'worktree_prepare', observedCause: 'worktree_fresh_dirty' });
    expect(fixture.calls.some((call) =>
      call.argv[0] === 'orca' && call.argv[1] === 'worktree' && call.argv[2] === 'create')).toBe(true);
    expect(fixture.calls.some((call) =>
      call.argv[0] === 'orca' && call.argv[1] === 'terminal' && call.argv[2] === 'wait')).toBe(true);
    expect(fixture.calls.some((call) =>
      call.argv.join(' ') === 'git status --porcelain=v1 --untracked-files=all')).toBe(true);
    expect(spawns).toBe(0);
    expect(starts).toBe(0);
  });

  it.each(['manager onto worker', 'worker onto manager'] as const)(
    'rejects %s on a matching Issue and dirty worktree', async (name) => {
      const isManager = name === 'manager onto worker';
      const fixture = managerReuseFixture({ status: ' M tests/test_database_guard.py\n' });
      const previous = {
        ...readyStart('task_old').assignment, taskId: 'task_old', issueNumber: 2655,
        role: isManager ? 'worker' : 'orchestrator',
        bindingKey: 'ctx_3761867313e2',
      } as WorkerAssignment;
      const result = await prepareWorktreeWithOrca({
        repository: 'chetwerikoff/orchestrator-pack', issueNumber: 2655,
        taskId: 'task-1', worktreeSelector: 'id:repo::existing',
        managerRefresh: isManager, ...(isManager ? { managerTaskRunId: 'run-1' } : {}),
        defaultBranch: 'main', reuseAssignment: previous,
      }, fixture.execute);
      expect(result).toMatchObject({ status: 'continue', cause: 'worktree_reuse_ownership_unproven' });
      expect(fixture.calls.some((argv) =>
        argv[0] === 'git' && ['merge', 'reset', 'stash', 'clean'].includes(argv[1]!))).toBe(false);
    },
  );

  it('refuses a foreign manager Task whose Issue-closing PR happens to name its dirty branch', async () => {
    const fixture = managerReuseFixture({ status: ' M tests/test_database_guard.py\n' });
    const result = await prepareWorktreeWithOrca({
      repository: 'chetwerikoff/orchestrator-pack', issueNumber: 2430,
      taskId: 'task-1', worktreeSelector: 'id:repo::existing',
      managerRefresh: true, managerTaskRunId: 'run-1', defaultBranch: 'main',
    }, fixture.execute);
    expect(result).toMatchObject({ status: 'continue', cause: 'worktree_reuse_ownership_unproven' });
    expect(fixture.calls.some((argv) => argv[0] === 'gh')).toBe(false);
  });
});


describe('Issue #2655 r02 fresh PR remote head', () => {
  const head = 'a'.repeat(40);
  const branch = 'issue-2655-reboot-relaunch';
  const repo = 'chetwerikoff/orchestrator-pack';
  const project = () => ({
    projectId: 'orchestrator-pack', repository: repo,
    primaryRoot: '/tmp/primary', defaultBranch: 'main',
  } as ReturnType<typeof import('../lib/target-context.ts').resolveTargetContext>);
  const request = () => ({
    repository: repo, issueNumber: 2655, taskId: 'task_8f2c8e5ccab8',
    worktreeName: 'fresh-2655', baseBranch: 'origin/' + branch,
    defaultBranch: 'main', managerRefresh: true,
  } as const);

  function fixture(options: {
    readonly noPr?: boolean;
    readonly duplicate?: boolean;
    readonly pr?: Record<string, unknown>;
    readonly remoteHead?: string;
    readonly checkoutHead?: string;
    readonly fetchOk?: boolean;
    readonly changed?: boolean;
    readonly dirty?: boolean;
  } = {}) {
    const calls: Array<{ argv: string[]; cwd?: string }> = [];
    const root = '/tmp/primary';
    const newPath = '/tmp/fresh-2655';
    const source = {
      number: 2656, state: 'OPEN', baseRefName: 'main',
      headRefName: branch, headRefOid: head,
      headRepository: { nameWithOwner: repo }, body: 'Closes #2655',
      ...options.pr,
    };
    let reads = 0;
    const execute = async (argv: readonly string[], _ms?: number,
      _env?: Readonly<NodeJS.ProcessEnv>, cwd?: string) => {
      calls.push({ argv: [...argv], cwd });
      const cmd = argv.join(' ');
      if (cmd === 'orca repo list --json') return {
        ok: true, stdout: repoListEnvelope([registeredOrcaRepo('repo-1', root)]),
      };
      if (cmd === 'git rev-parse --show-toplevel') return {
        ok: true, stdout: (cwd ?? '') + '\n',
      };
      if (cmd === 'git remote get-url origin') return {
        ok: true, stdout: 'git@github.com:chetwerikoff/orchestrator-pack.git\n',
      };
      if (cmd === 'git worktree prune --expire=now' && cwd === root) {
        return { ok: true, stdout: '' };
      }
      if (cmd.startsWith('gh pr list ')) return {
        ok: true, stdout: JSON.stringify(options.noPr ? [] :
          options.duplicate ? [{ number: 2656 }, { number: 2657 }] : [{ number: 2656 }]),
      };
      if (cmd.startsWith('gh pr view ')) {
        reads += 1;
        return { ok: true, stdout: JSON.stringify({
          ...source,
          number: Number(argv[3]),
          ...(options.changed && reads > 1 ? { headRefOid: 'b'.repeat(40) } : {}),
        }) };
      }
      if (cmd === 'git fetch --no-tags origin refs/heads/' + branch +
        ':refs/remotes/origin/' + branch) return {
        ok: options.fetchOk !== false, stdout: '',
      };
      if (cmd === 'git rev-parse --verify refs/remotes/origin/' + branch + '^{commit}')
        return { ok: true, stdout: (options.remoteHead ?? head) + '\n' };
      if (cmd.startsWith('orca worktree create ')) return {
        ok: true, stdout: okEnvelope({
          worktree: { id: 'repo::fresh', path: newPath },
          setupReceipt: { requested: 'run', hookFound: false, state: 'not_configured' },
        }),
      };
      if (cmd === 'git worktree list --porcelain') return {
        ok: true, stdout: [
          'worktree /tmp/primary', 'HEAD ' + 'c'.repeat(40),
          'branch refs/heads/main', '',
          'worktree ' + newPath, 'HEAD ' + (options.checkoutHead ?? head),
          'branch refs/heads/fresh-local-2655', '',
        ].join('\n'),
      };
      if (cmd === 'git rev-parse --verify HEAD^{commit}') return {
        ok: true, stdout: (options.checkoutHead ?? head) + '\n',
      };
      if (cmd === 'git status --porcelain=v1 --untracked-files=all')
        return { ok: true, stdout: options.dirty ? '?? hook-output.txt\n' : '' };
      return { ok: false, stdout: '', stderr: 'unexpected ' + cmd };
    };
    return { execute, calls };
  }

  it('parses a requested remote PR branch only with exact Issue and fresh selector', () => {
    const argv = [
      '--project', 'orchestrator-pack', '--work-class', 'manager', '--run', 'run-1',
      '--manager-brief', 'continue Issue #2655', '--issue-number', '2655',
      '--worktree-name', 'fresh-2655', '--base-branch', 'origin/' + branch,
    ];
    const input = parseLaunchAssistantCli(argv, profileEnv(), project);
    expect(input).toMatchObject({
      issueNumber: 2655, baseBranch: 'origin/' + branch, worktreeName: 'fresh-2655',
    });
    expect(input.startMode).toBeUndefined();
    expect(() => parseLaunchAssistantCli(argv.filter((arg, n) =>
      arg !== '--issue-number' && argv[n - 1] !== '--issue-number'),
      profileEnv(), project)).toThrow(/--issue-number/u);
    expect(() => parseLaunchAssistantCli([
      ...argv.slice(0, -1), 'some-local-branch',
    ], profileEnv(), project)).toThrow(/--base-branch/u);
  });

  it('fetches only PR #2656 remote branch and proves the clean fresh HEAD before launching', async () => {
    const f = fixture();
    const response = await prepareWorktreeWithOrca(request(), f.execute);
    expect(response).toMatchObject({
      status: 'ok', value: {
        id: 'repo::fresh', selector: 'id:repo::fresh', path: '/tmp/fresh-2655',
        setupWitness: 'same_invocation_complete',
      }, evidence: { branch: 'fresh-local-2655' },
    });
    expect(f.calls.filter((c) => c.argv.join(' ') === 'git worktree prune --expire=now')).toEqual([]);
    expect(f.calls.some((c) => c.argv.join(' ') === 'git worktree list --porcelain'
      && c.cwd === '/tmp/primary')).toBe(true);
    const created = f.calls.find((c) => c.argv.slice(0, 3).join(' ') === 'orca worktree create');
    expect(created?.argv).toContain('origin/' + branch);
    expect(created?.argv).toContain('--issue');
    expect(created?.argv).toContain('2655');
    expect(f.calls.some((c) => c.argv.join(' ') ===
      'git fetch --no-tags origin refs/heads/' + branch +
      ':refs/remotes/origin/' + branch)).toBe(true);
    expect(f.calls.filter((c) => c.argv.slice(0, 3).join(' ') === 'gh pr view')).toHaveLength(3);
    expect(f.calls.some((c) => c.argv.join(' ') === 'git rev-parse --verify HEAD^{commit}'
      && c.cwd === '/tmp/fresh-2655')).toBe(true);
    expect(f.calls.some((c) => c.argv[0] === 'git'
      && ['merge', 'reset', 'rebase', 'stash', 'clean'].includes(c.argv[1]!))).toBe(false);
  });

  it.each([
    ['foreign head repository', { pr: { headRepository: { nameWithOwner: 'foreign/repo' } } }, 'fresh_pr_head_mismatch'],
    ['wrong base', { pr: { baseRefName: 'release' } }, 'fresh_pr_head_mismatch'],
    ['wrong named branch', { pr: { headRefName: 'unrelated' } }, 'fresh_pr_head_mismatch'],
    ['closed PR', { pr: { state: 'CLOSED' } }, 'fresh_pr_head_mismatch'],
    ['wrong Issue', { pr: { body: 'Closes #119' } }, 'fresh_pr_link_ambiguous'],
    ['missing PR', { noPr: true }, 'fresh_pr_link_ambiguous'],
    ['duplicate Issue-closing PR', { duplicate: true }, 'fresh_pr_link_ambiguous'],
    ['remote fetch unavailable', { fetchOk: false }, 'fresh_pr_remote_fetch_failed'],
    ['remote head moved', { remoteHead: 'b'.repeat(40) }, 'fresh_pr_remote_head_mismatch'],
    ['PR changed during preparation', { changed: true }, 'fresh_pr_head_changed'],
  ] as const)('rejects %s before worktree creation', async (_name, options, cause) => {
    const f = fixture(options);
    const result = await prepareWorktreeWithOrca(request(), f.execute);
    expect(result).toMatchObject({ status: 'continue', cause });
    expect(f.calls.some((call) => call.argv.slice(0, 3).join(' ')
      === 'orca worktree create')).toBe(false);
  });

  it.each([
    ['checkout HEAD differs', { checkoutHead: 'f'.repeat(40) }, 'fresh_pr_head_changed_or_unproven'],
    ['setup dirty', { dirty: true }, 'manager_worktree_dirty'],
  ] as const)('refuses %s after creation, without any spawn authority', async (_name, options, cause) => {
    const f = fixture(options);
    const result = await prepareWorktreeWithOrca(request(), f.execute);
    expect(result).toMatchObject({ status: 'continue', cause });
    expect(f.calls.some((call) => call.argv.slice(0, 3).join(' ')
      === 'orca worktree create')).toBe(true);
    expect(f.calls.some((call) => call.argv[0] === 'git'
      && ['merge', 'reset', 'rebase', 'stash', 'clean'].includes(call.argv[1]!))).toBe(false);
  });
});


describe('Issue #2655 r02 AppliedIn #118 same Task terminal identity retry', () => {
  it('preserves failed start, refuses replaced terminal, and reuses only exactly verified same-Task terminal', async () => {
    const root = mkdtempSync(join(tmpdir(), 'opk2655-same-task-118-'));
    const stateRoot = join(root, 'runtime');
    const worktree = join(root, 'appliedin-mgr-118-fresh-1151');
    mkdirSync(worktree, { recursive: true });
    const env = {
      ...opencodeProfileEnv('manager'), OPK_WAKE_SUPERVISOR_STATE_DIR: stateRoot,
      OPK_BASE_DIR: join(root, 'assignments'),
    };
    const taskId = 'task_8f2c8e5ccab8';
    const runId = 'run_a2645892e047';
    const handle = 'term-exact-118';
    const generation = 'incarnation-118';
    const worktreeId = 'appliedin::manager-118';
    const title = 'opk-manager-' + taskId;
    let created = 0;
    let startCalls = 0;
    let nativeVisibility: 'verified' | 'replaced' | 'foreign' | 'absent' | 'unknown' = 'verified';
    let newCommand = '';
    const terminal = () => ({
      handle, incarnationId: nativeVisibility === 'replaced' ? 'replaced-incarnation' : generation,
      title,
      command: newCommand,
      worktreePath: nativeVisibility === 'foreign' ? '/tmp/other-task-worktree' : worktree,
      status: 'running',
    });
    const runJson = ((argv: readonly string[]): OrcaJsonResponse => {
      const operation = argv.slice(0, 2).join(' ');
      if (operation === 'terminal list') {
        if (nativeVisibility === 'unknown') return {
          ok: false, error: { code: 'unavailable', message: 'native inventory unknown' },
        };
        return { ok: true, result: {
          totalCount: created && nativeVisibility !== 'absent' ? 1 : 0,
          truncated: false,
          terminals: created && nativeVisibility !== 'absent' ? [terminal()] : [],
        } };
      }
      if (operation === 'terminal create') {
        created += 1;
        newCommand = String(argv[argv.indexOf('--command') + 1] ?? '');
        return { ok: true, result: { terminal: terminal() } };
      }
      if (operation === 'terminal show') {
        if (nativeVisibility === 'unknown') return {
          ok: false, error: { code: 'unavailable', message: 'terminal identity unknown' },
        };
        return { ok: true, result: { terminal: nativeVisibility === 'absent' ? null : terminal() } };
      }
      if (operation === 'terminal wait') return {
        ok: true, result: { wait: { status: 'running', satisfied: true } },
      };
      return { ok: false, error: { code: 'unexpected_operation', message: operation } };
    }) as typeof import('../orca-runtime/native.ts').runOrcaJson;
    const attempt = (supervised: LaunchDependencies['runSupervisedStart']) => {
      const adapter = new OrcaTaskRuntimeAdapter({ runJson, env });
      return runSupervisedTaskLaunchAssistant({
        repository: 'chetwerikoff/AppliedIn', projectId: 'orchestrator-pack',
        issueNumber: 118, workClass: 'manager', taskId, runId,
        worktreeSelector: 'id:' + worktreeId, defaultBranch: 'main',
        baseBranch: 'origin/main', env,
      }, {
        ...deps({
          adapter,
          managerRun: { status: 'ok', value: { runId } },
          managerMembership: { status: 'ok', value: { taskId } },
        }),
        resolveProfile: (workClass, inherited, mode) => resolveLiveExecutorProfile(
          workClass, inherited, mode, async (args) => opencodeProbeResult(args),
        ),
        prepareWorktree: async () => ({
          status: 'ok', value: {
            id: worktreeId, selector: 'id:' + worktreeId, path: worktree,
            setupWitness: 'proven_reuse',
          },
        }),
        finalizeProfile: async (profile) => ({ status: 'ok', value: profile }),
        runSupervisedStart: supervised,
      });
    };
    try {
      const first = await attempt(async () => {
        startCalls += 1;
        return { ok: false, reason: 'target_unresolved', errorMessage: 'native cause unavailable' };
      });
      expect(first).toMatchObject({ outcome: 'continue', stage: 'supervised_start',
        observedCause: 'target_unresolved' });
      expect(created).toBe(1);
      expect(startCalls).toBe(1);

      for (const visibility of ['replaced', 'foreign', 'absent', 'unknown'] as const) {
        nativeVisibility = visibility;
        const refused = await attempt(async () => {
          startCalls += 1;
          return readyStart(taskId);
        });
        expect(refused).toMatchObject({ outcome: 'continue', stage: 'terminal_prepare' });
        expect(JSON.stringify(refused)).not.toContain('"outcome":"ready"');
        expect(startCalls).toBe(1);
        expect(created).toBe(1);
      }

      nativeVisibility = 'verified';
      const inspect = async (args: readonly string[]) => {
        if (args[0] === 'terminal' && args[1] === 'show') return {
          ok: true, stdout: okEnvelope({ terminal: { handle, worktreeId } }),
        };
        if (args[0] === 'worktree' && args[1] === 'show') return {
          ok: true, stdout: okEnvelope({ worktree: { id: worktreeId, path: worktree } }),
        };
        return { ok: false, stdout: '', stderr: 'unknown native placement' };
      };
      const third = await attempt((start) => runSupervisedWorkerStart({
        ...start, env, inspect,
        execute: async () => {
          startCalls += 1;
          return { ok: true, stdout: okEnvelope({
            taskId, dispatchId: 'dispatch-118-retry', state: 'ready',
            effects: [
              { kind: 'worktree', action: 'reused', id: worktreeId },
              { kind: 'terminal', role: 'agent', action: 'reused', id: handle },
              { kind: 'dispatch_input', role: 'agent', id: handle, state: 'accepted' },
            ],
          }) };
        },
      }));
      expect(third).toMatchObject({
        outcome: 'ready', resources: { taskId, dispatchId: 'dispatch-118-retry',
          worktreePath: worktree, worktreeId },
      });
      expect(created).toBe(1);
      expect(startCalls).toBe(2);
      expect(currentWorkerAssignment(resolveWorkerAssignmentStorePath('orchestrator-pack', env), 118))
        .toMatchObject({ taskId, bindingKey: 'dispatch-118-retry', role: 'orchestrator' });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});


describe('Issue #2661 B5 existing-session exact intent, census, and safe restart', () => {
  it('B5 extensionless resume entrypoint passes the native Node parser boundary', async () => {
    const entrypoint = fileURLToPath(new URL('../opk-orch-start', import.meta.url));
    for (const flags of [[], ['--experimental-strip-types']]) {
      const parsed = await runProcess({
        command: process.execPath,
        args: [...flags, '--check', entrypoint],
        allowEmptyStdout: true,
      });
      expect(parsed.outcome, parsed.stderr).toBe('exit');
      expect(parsed.exitCode, parsed.stderr).toBe(0);
    }
  });

  const projectId = 'orchestrator-pack';
  const repository = 'chetwerikoff/orchestrator-pack';
  const workspace = '/tmp/opk-2661-selected-workspace';
  const otherWorkspace = '/tmp/opk-2661-other-workspace';
  const session = 'ses_2661requested';
  type NativePane = {
    handle: string;
    incarnationId: string;
    worktreePath: string;
    title: string;
    status: string;
    command: string;
  };
  type FailureMode = 'healthy' | 'first-hang' | 'two-hangs' | 'stop-fails'
    | 'gone-unverified' | 'early-gone' | 'liveness-unknown' | 'generation-drift';

  function resumeFixture(mode: FailureMode = 'healthy', selectedEnv: NodeJS.ProcessEnv = opencodeProfileEnv('manager')) {
    const events: string[] = [];
    const nativePanes: NativePane[] = [];
    const spawnedCommands: string[] = [];
    const queriedUrls: string[] = [];
    const assignment: WorkerAssignment = {
      schema: 'orchestrator-pack/worker-assignment/v1',
      projectId, repository, issueNumber: 2661,
      taskId: 'task-2661', assignmentId: 'assignment-2661', generation: 1,
      kind: 'local', provider: 'orca', bindingKey: 'dispatch-2661',
      role: 'orchestrator', createdAtUtc: '2026-10-19T00:00:00.000Z',
    };
    const state: {
      assignments: WorkerAssignment[];
      catalog: string[];
      unreadableList: boolean;
      rosterMode: 'complete' | 'truncated' | 'count-mismatch';
      truncateAfterStop: boolean;
      catalogRequestFails: boolean;
      extraPane: NativePane | null;
      refuseProfile: boolean;
      assignmentsReadable: boolean;
      sessionOwned: boolean;
      unknownIncumbent: boolean;
      goneIncumbent: boolean;
      workerShowUnknown: boolean;
      catalogShape: 'normal' | 'empty' | 'malformed' | 'wrong-directory';
      injectAssignmentAfterStop: boolean;
      stopReturned: boolean;
    } = {
      assignments: [], catalog: [session], unreadableList: false,
      rosterMode: 'complete', truncateAfterStop: false, catalogRequestFails: false,
      extraPane: null,
      refuseProfile: false, assignmentsReadable: true, sessionOwned: true,
      unknownIncumbent: false, goneIncumbent: false,
      workerShowUnknown: false, catalogShape: 'normal',
      injectAssignmentAfterStop: false, stopReturned: false,
    };
    const asResult = (result: Record<string, unknown>) => ({ ok: true, result });
    const native = ((args: readonly string[]): OrcaJsonResponse => {
      const operation = args.slice(0, 2).join(' ');
      events.push(operation);
      if (operation === 'terminal list') {
        if (state.unreadableList) return asResult({ terminals: null, totalCount: 0, truncated: true });
        const selected = [...nativePanes, ...(state.extraPane ? [state.extraPane] : [])];
        const worktreeIndex = args.indexOf('--worktree');
        const rows = worktreeIndex >= 0
          ? selected.filter((pane) => pane.worktreePath === args[worktreeIndex + 1])
          : selected;
        if (state.stopReturned && !selected.some((pane) => pane.handle === 'term-b5-1')) {
          events.push('gone-readback:term-b5-1');
        }
        return asResult({
          terminals: rows,
          totalCount: rows.length + (state.rosterMode === 'count-mismatch' ? 1 : 0),
          truncated: state.rosterMode === 'truncated' || (state.stopReturned && state.truncateAfterStop),
        });
      }
      if (operation === 'terminal create') {
        const index = spawnedCommands.length + 1;
        const command = args[args.indexOf('--command') + 1] ?? '';
        const pane: NativePane = {
          handle: 'term-b5-' + index,
          incarnationId: 'native-inc-b5-' + index,
          worktreePath: args[args.indexOf('--worktree') + 1] ?? '',
          title: args[args.indexOf('--title') + 1] ?? '',
          status: 'running',
          command,
        };
        spawnedCommands.push(command);
        nativePanes.push(pane);
        events.push('created:' + pane.handle);
        return asResult({ terminal: pane });
      }
      if (operation === 'terminal show') {
        const handle = args[args.indexOf('--terminal') + 1] ?? '';
        return asResult({ terminal: nativePanes.find((pane) => pane.handle === handle)
          ?? (state.extraPane?.handle === handle ? state.extraPane : null) });
      }
      if (operation === 'terminal wait') {
        const handle = args[args.indexOf('--terminal') + 1];
        if (state.goneIncumbent && handle === 'incumbent') {
          return asResult({ wait: { status: 'exited', satisfied: false } });
        }
        if (state.unknownIncumbent && handle === 'incumbent') {
          return { ok: false, error: { code: 'unavailable', message: 'synthetic unknown incumbent' } };
        }
        if (mode === 'early-gone' && handle === 'term-b5-1') {
          return asResult({ wait: { status: 'exited', satisfied: false } });
        }
        if (mode === 'liveness-unknown' && handle === 'term-b5-1') {
          return { ok: false, error: { code: 'unavailable', message: 'synthetic native wait unavailable' } };
        }
        return asResult({ wait: { status: 'running', satisfied: false } });
      }
      if (operation === 'terminal close') {
        const handle = args[args.indexOf('--terminal') + 1];
        events.push('closed:' + handle);
        if (mode === 'stop-fails') {
          return { ok: false, error: { code: 'permission_denied', message: 'synthetic close refused' } };
        }
        state.stopReturned = true;
        const index = nativePanes.findIndex((pane) => pane.handle === handle);
        if (index >= 0 && mode !== 'gone-unverified') nativePanes.splice(index, 1);
        if (state.injectAssignmentAfterStop) state.assignments = [assignment];
        return asResult({ closed: true });
      }
      if (operation === 'orchestration worker-show') {
        if (state.workerShowUnknown) {
          return { ok: false, error: { code: 'unavailable', message: 'synthetic Dispatch unreadable' } };
        }
        return asResult({
          dispatch: { id: assignment.bindingKey, taskId: assignment.taskId, status: 'dispatched' },
          terminal: { worktreePath: workspace },
        });
      }
      return { ok: false, error: { code: 'unexpected_synthetic_operation', message: operation } };
    }) as typeof import('../orca-runtime/native.ts').runOrcaJson;

    // No fake "listener belongs to this worker" oracle: an unrelated responder
    // with the exact same JSON is observationally indistinguishable.
    const openCodeHttpRequest = ({ url }: { readonly url: string; readonly method: 'GET' | 'POST'; readonly timeoutMs: number }) => {
      queriedUrls.push(url);
      events.push('http-request');
      const command = spawnedCommands.at(-1) ?? '';
      const binding = openCodeControlFromCommand(command);
      if (!binding || !url.startsWith(binding.url + '/')) {
        throw new Error('synthetic wrong command-derived control URL');
      }
      const spawnIndex = spawnedCommands.length;
      if ((mode === 'first-hang' && spawnIndex === 1) || mode === 'two-hangs'
        || mode === 'stop-fails' || mode === 'gone-unverified'
        || mode === 'generation-drift') {
        if (mode === 'generation-drift' && nativePanes[0]) {
          nativePanes[0].incarnationId = 'native-recycled-incarnation';
        }
        throw new Error('ECONNREFUSED synthetic selected port');
      }
      if (url.endsWith('/global/health')) return { status: 200, body: JSON.stringify({ healthy: true, version: '1.18.35' }) };
      if (url.endsWith('/session?directory=' + encodeURIComponent(workspace))) {
        if (state.catalogRequestFails) throw new Error('ECONNRESET synthetic catalog request after healthy health');
        if (state.catalogShape === 'malformed') return { status: 200, body: '{invalid-fixture-json' };
        if (state.catalogShape === 'empty') return { status: 200, body: '[]' };
        return { status: 200, body: JSON.stringify(state.catalog.map((id) => ({ id,
          directory: state.catalogShape === 'wrong-directory' ? otherWorkspace : workspace }))) };
      }
      throw new Error('synthetic wrong directory/session request');
    };
    const adapter = new OrcaTaskRuntimeAdapter({ runJson: native, openCodeHttpRequest,
      env: { OPK_WAKE_SUPERVISOR_STATE_DIR: '/tmp/opk-2661-no-persisted-launch-owner' } });
    const deps: OpenCodeResumeDependencies = {
      adapter,
      commandPreflight: () => ({ status: 'ok', value: true }),
      repositoryPreflight: async () => ({ status: 'ok', value: true }),
      resolveProfile: (_workClass, inherited, startMode) => state.refuseProfile
        ? Promise.resolve({ status: 'continue' as const, cause: 'executor_effort_channel_unavailable',
          actor: 'operator' as const, evidence: {},
          nextAction: { kind: 'repair_executor_profile' as const, note: 'synthetic pre-spawn refusal' } })
        : resolveLiveExecutorProfile('manager', inherited, startMode, async (args) => opencodeProbeResult(args)),
      finalizeProfile: async (profile, selectedWorkspace, requestedSession, dataRoot) => {
        expect(selectedWorkspace).toBe(workspace);
        expect(dataRoot).toBe(selectedEnv.XDG_DATA_HOME);
        const selectedInline = JSON.parse(profile.inlineConfigJson ?? '{}') as {
          agent?: Record<string, { model?: string; variant?: string }>;
        };
        const admittedAgent = profile.agentName ? selectedInline.agent?.[profile.agentName] : undefined;
        if (!admittedAgent?.model || !admittedAgent.variant) {
          throw new Error('synthetic fixture has no admitted selected model/variant');
        }
        const overlay = buildOpenCodeAgentOverlay({
          executable: FIXTURE_OPENCODE_BIN, agentName: 'pack-opk-b5-selected', model: admittedAgent.model, effort: admittedAgent.variant,
          baseline: { name: 'build', mode: 'primary', prompt: 'synthetic benign task', permission: [] },
          stateRoot: '/tmp/opk-2661-disposable-state',
          ...(dataRoot !== undefined ? { dataRoot } : {}), resumeSession: requestedSession,
        });
        return { status: 'ok', value: {
          ...profile, launchCommand: overlay.command, agentName: overlay.agentName,
          inlineConfigJson: overlay.inlineConfigJson,
        } };
      },
      managerSessionOwner: async (requested) => state.sessionOwned
        ? { session: requested, runId: 'run_2717_owner', taskId: 'task_2717_owner' } : null,
      listAssignments: () => state.assignmentsReadable ? state.assignments : null,
      assignmentWorkspace: async (row) => {
        const result = native(['orchestration', 'worker-show', '--dispatch', row.bindingKey, '--json']);
        const observation = result.ok ? result.result as {
          dispatch?: { id?: string; taskId?: string };
          terminal?: { worktreePath?: string };
        } : null;
        return observation?.dispatch?.id === row.bindingKey
          && observation.dispatch.taskId === row.taskId
          ? observation.terminal?.worktreePath ?? null : null;
      },
    };
    const run = () => runExistingOpenCodeResume({
      session, projectId, repository, workspace, env: selectedEnv,
    }, deps);
    return { run, deps, adapter, native, nativePanes, spawnedCommands,
      queriedUrls, events, state, assignment };
  }

  it('B5 actual requested --session command, full selected overlay, and deliberate unassignment', async () => {
    const f = resumeFixture();
    f.state.catalog = [session, 'ses_wrongother'];
    const result = await f.run();
    expect(result).toMatchObject({
      outcome: 'catalog_observed_unverified', cause: 'requested_session_directory_catalog_membership_only',
      attempts: 1, unassigned: true, activeSelectionVerified: false, listenerOwnershipVerified: false,
    });
    expect(f.spawnedCommands).toHaveLength(1);
    const command = f.spawnedCommands[0]!;
    expect(command).toMatch(/ --session 'ses_2661requested'$/u);
    expect(command.match(/--session /gu)).toHaveLength(1);
    expect(command.match(/OPENCODE_CONFIG_CONTENT=/gu)).toHaveLength(1);
    const binding = openCodeControlFromCommand(command);
    expect(binding).toMatchObject({ session, agent: 'pack-opk-b5-selected' });
    expect(f.queriedUrls).toEqual([
      binding?.url + '/global/health',
      binding?.url + '/session?directory=' + encodeURIComponent(workspace),
    ]);
    const inline = JSON.parse(command.match(/^OPENCODE_CONFIG_CONTENT='([^']+)'/u)?.[1] ?? '{}') as {
      permission: Record<string, Record<string, string>>;
      agent: Record<string, { model?: string; variant?: string; permission: Record<string, Record<string, string>> }>;
    };
    expect(inline.agent['pack-opk-b5-selected']).toMatchObject({
      model: 'fixture-opencode-model', variant: 'fixture-opencode-effort',
    });
    for (const permission of [inline.permission, inline.agent.general?.permission,
      inline.agent.explore?.permission, inline.agent['pack-opk-b5-selected']?.permission]) {
      expect(permission?.read?.['*.env']).toBe('deny');
      expect(permission?.read?.['*.env.*']).toBe('deny');
    }
    expect(openCodeLaunchHasFleetBrowserDenies({
      command, agentName: 'pack-opk-b5-selected', executable: FIXTURE_OPENCODE_BIN,
      inlineConfigJson: JSON.stringify(inline),
    })).toBe(true);
    expect(f.nativePanes).toHaveLength(1);
    expect(f.nativePanes[0]?.title).toBe('opk-resume-' + session);
    expect(f.events.every((event) => !/orchestration (?:task|dispatch|run)-(?:create|start)/u.test(event))).toBe(true);
    expect(f.state.assignments).toEqual([]);
  });


  it('B5 optional selected XDG_DATA_HOME survives native command quoting, validation and adapter parsing', async () => {
    const dataRoot = "/tmp/opk-2661 disposable/it's database --port 49999 --agent bogus --session ses_spoofed";
    for (const explicit of [false, true]) {
      const selectedEnv = opencodeProfileEnv('manager');
      if (explicit) selectedEnv.XDG_DATA_HOME = dataRoot;
      const f = resumeFixture('healthy', selectedEnv);
      const observation = await f.run();
      expect(observation).toMatchObject({
        outcome: 'catalog_observed_unverified', attempts: 1,
        activeSelectionVerified: false, listenerOwnershipVerified: false,
      });
      expect(f.spawnedCommands).toHaveLength(1);
      const command = f.spawnedCommands[0]!;
      expect(command.match(/OPENCODE_CONFIG_CONTENT=/gu)).toHaveLength(1);
      expect(command).toContain(" XDG_STATE_HOME='/tmp/opk-2661-disposable-state'");
      const inlineConfigJson = command.match(/^OPENCODE_CONFIG_CONTENT='([^']+)'/u)?.[1];
      expect(inlineConfigJson).toBeDefined();
      const inline = JSON.parse(inlineConfigJson ?? '{}') as { agent: Record<string, { model: string; variant: string }> };
      expect(inline.agent['pack-opk-b5-selected']).toMatchObject({
        model: 'fixture-opencode-model', variant: 'fixture-opencode-effort',
      });
      expect(openCodeLaunchHasFleetBrowserDenies({
        command, agentName: 'pack-opk-b5-selected', inlineConfigJson, executable: FIXTURE_OPENCODE_BIN,
      })).toBe(true);
      const binding = openCodeControlFromCommand(command);
      expect(binding).toMatchObject({ agent: 'pack-opk-b5-selected', session });
      expect(binding?.url).toBe(`http://127.0.0.1:${openCodeControlPort('pack-opk-b5-selected')}`);
      expect(f.queriedUrls).toEqual([
        binding?.url + '/global/health',
        `${binding?.url}/session?directory=${encodeURIComponent(workspace)}`,
      ]);
      if (explicit) {
        const quotedData = "'" + dataRoot.replaceAll("'", "'\\''") + "'";
        expect(command).toContain(` XDG_DATA_HOME=${quotedData} ${FIXTURE_OPENCODE_BIN} --hostname 127.0.0.1`);
        expect(openCodeLaunchHasFleetBrowserDenies({
          command: command.replace(`XDG_DATA_HOME=${quotedData}`, `XDG_DATA_HOME=${dataRoot}`),
          agentName: 'pack-opk-b5-selected', inlineConfigJson, executable: FIXTURE_OPENCODE_BIN,
        })).toBe(false);
      } else {
        expect(command).not.toContain('XDG_DATA_HOME=');
        expect(command).toContain(`XDG_STATE_HOME='/tmp/opk-2661-disposable-state' ${FIXTURE_OPENCODE_BIN} --hostname`);
      }
    }
  });

  it('B5 wrong-only catalog is non-ready and identical foreign same-session responder proves no owner', async () => {
    const wrong = resumeFixture();
    wrong.state.catalog = ['ses_otheronly'];
    expect(await wrong.run()).toMatchObject({
      outcome: 'continue', cause: 'resume_control_unavailable', attempts: 1,
      activeSelectionVerified: false, listenerOwnershipVerified: false,
    });
    expect(wrong.spawnedCommands).toHaveLength(1);
    expect(wrong.events).not.toContain('closed:term-b5-1');
    for (const catalogShape of ['empty', 'malformed', 'wrong-directory'] as const) {
      const f = resumeFixture();
      f.state.catalogShape = catalogShape;
      expect(await f.run()).toMatchObject({
        outcome: 'continue', cause: 'resume_control_unavailable', attempts: 1,
      });
      expect(f.events).not.toContain('closed:term-b5-1');
      expect(f.spawnedCommands).toHaveLength(1);
    }

    // The returned bytes deliberately cannot tell a local listener from a
    // foreign server that happens to list the requested session in this directory.
    const foreign = resumeFixture();
    foreign.state.catalog = [session, 'ses_another'];
    const observation = await foreign.run();
    expect(observation).toMatchObject({
      outcome: 'catalog_observed_unverified', attempts: 1,
      activeSelectionVerified: false, listenerOwnershipVerified: false,
    });
    expect(foreign.events).not.toContain('closed:term-b5-1');
  });

  it('B5 cross-adapter-instance unknown and ordinary no-session directory-only control', async () => {
    const f = resumeFixture();
    const observed = await f.run();
    expect(observed.terminal).toBeDefined();
    const fresh = new OrcaTaskRuntimeAdapter({
      runJson: f.native,
      openCodeHttpRequest: () => ({ status: 200, body: '[]' }),
      env: { OPK_WAKE_SUPERVISOR_STATE_DIR: '/tmp/opk-2661-no-persisted-launch-owner' },
    });
    expect(fresh.openCodeHealth(observed.terminal!, { cwd: workspace })).toMatchObject({
      status: 'unsupported', reason: 'runtime_opencode_control_unavailable',
    });
    const ordinary = f.adapter.spawnWorker({
      title: 'ordinary-opencode', workspace,
      command: "opencode --hostname 127.0.0.1 --port 47771 --agent 'general'",
    }, { cwd: workspace });
    expect(ordinary.status).toBe('ok');
    if (ordinary.status === 'ok') {
      f.state.catalog = ['ses_unrelated'];
      expect(f.adapter.openCodeHealth(ordinary.value.identity, { cwd: workspace })).toMatchObject({
        status: 'ok',
      });
      expect(f.adapter.composerControl?.(ordinary.value.identity)?.kind).toBe('opencode-http');
    }
  });

  it('B5 rejects well-formed but incomplete native rosters before spawn and after stopped-worker re-admission', async () => {
    for (const rosterMode of ['truncated', 'count-mismatch'] as const) {
      const f = resumeFixture();
      f.state.rosterMode = rosterMode;
      const census = await f.adapter.listWorkersAsync?.({}, { cwd: workspace });
      expect(census).toMatchObject({ status: 'unsupported', reason: 'runtime_worker_list_incomplete' });
      expect(await f.run()).toMatchObject({
        outcome: 'continue', attempts: 0, cause: 'resume_incumbent_or_assignment_unverified',
      });
      expect(f.spawnedCommands).toHaveLength(0);
    }
    const afterStop = resumeFixture('first-hang');
    afterStop.state.truncateAfterStop = true;
    expect(await afterStop.run()).toMatchObject({
      outcome: 'continue', attempts: 1, cause: 'resume_incumbent_or_assignment_unverified',
    });
    expect(afterStop.events).toContain('closed:term-b5-1');
    expect(afterStop.spawnedCommands).toHaveLength(1);
  });

  it('B5 successful health followed by catalog transport failure never authorizes stop or retry', async () => {
    const f = resumeFixture();
    f.state.catalogRequestFails = true;
    expect(await f.run()).toMatchObject({
      outcome: 'continue', attempts: 1, cause: 'resume_control_unavailable',
    });
    expect(f.queriedUrls.some((url) => url.endsWith('/global/health'))).toBe(true);
    expect(f.queriedUrls.some((url) => url.includes('/session?directory='))).toBe(true);
    expect(f.events).not.toContain('terminal close');
    expect(f.spawnedCommands).toHaveLength(1);
  });

  it('B5 explicit resume never exposes effectful composer control for an unverified listener', async () => {
    const f = resumeFixture();
    f.state.catalog = [session, 'ses_foreignother'];
    const result = await f.run();
    expect(result).toMatchObject({
      outcome: 'catalog_observed_unverified',
      activeSelectionVerified: false, listenerOwnershipVerified: false,
    });
    expect(result.terminal).toBeDefined();
    expect(f.adapter.composerControl?.(result.terminal!)).toBeUndefined();
    expect(f.queriedUrls.some((url) => /\/tui\/(?:append|submit)-prompt$/u.test(url))).toBe(false);
  });

  it('B5 full selected-workspace native worker and assignment/Dispatch census refuses incumbents', async () => {
    for (const census of ['live', 'unknown', 'gone', 'foreign-worker', 'unreadable', 'duplicate'] as const) {
      const f = resumeFixture();
      if (census === 'unreadable') f.state.unreadableList = true;
      else if (census === 'duplicate') {
        f.state.extraPane = { handle: 'other', incarnationId: 'generation-a',
          worktreePath: workspace, title: 'other', status: 'running', command: 'other' };
        f.nativePanes.push({ ...f.state.extraPane });
      } else f.state.extraPane = {
        handle: 'incumbent', incarnationId: 'generation-incumbent',
        worktreePath: census === 'foreign-worker' ? otherWorkspace : workspace,
        title: 'native-existing', status: 'running', command: 'other',
      };
      if (census === 'unknown') {
        f.state.unknownIncumbent = true;
        const value = await f.run();
        expect(value).toMatchObject({ outcome: 'continue', attempts: 0,
          cause: 'resume_incumbent_or_assignment_unverified' });
      } else if (census === 'gone') {
        // A native gone witness alone does not prove anything about an assignment.
        f.state.goneIncumbent = true;
        expect((await f.run()).outcome).toBe('catalog_observed_unverified');
      } else if (census === 'foreign-worker') {
        expect((await f.run()).outcome).toBe('catalog_observed_unverified');
      } else {
        expect(await f.run()).toMatchObject({ attempts: 0,
          cause: 'resume_incumbent_or_assignment_unverified' });
      }
      if (census !== 'foreign-worker' && census !== 'gone') expect(f.spawnedCommands).toHaveLength(0);
    }
    for (const type of ['active', 'unknown', 'still-2655-replaceable',
      'wrong-metadata', 'assignment-list-unreadable', 'ambiguous'] as const) {
      const f = resumeFixture();
      if (type === 'assignment-list-unreadable') {
        f.state.assignmentsReadable = false;
      } else if (type === 'ambiguous') {
        f.state.assignments = [f.assignment, { ...f.assignment, assignmentId: 'second-claim' }];
      } else {
        f.state.assignments = [type === 'wrong-metadata'
          ? { ...f.assignment, bindingKey: '' } : f.assignment];
      }
      if (type === 'unknown') f.state.workerShowUnknown = true;
      if (type === 'still-2655-replaceable') {
        f.state.extraPane = {
          handle: 'incumbent', incarnationId: 'previous-native-generation',
          worktreePath: workspace, title: 'previous-manager', status: 'running', command: 'opencode',
        };
        f.state.goneIncumbent = true; // native gone does not retire Dispatch
        const oldIdentity = { runtime: 'orca' as const, id: 'incumbent', generation: 'previous-native-generation' };
        expect(f.adapter.liveness({ worker: oldIdentity, observationWindowMs: 1_000 },
          { cwd: workspace }).status).toBe('gone');
      }
      expect(await f.run()).toMatchObject({ outcome: 'continue',
        cause: 'resume_incumbent_or_assignment_unverified', attempts: 0 });
      expect(f.spawnedCommands).toHaveLength(0);
    }
  });

  it('B5 first port hang then healthy resume', async () => {
    const f = resumeFixture('first-hang');
    f.state.catalog = [session, 'ses_wrongother'];
    const result = await f.run();
    expect(result).toMatchObject({
      outcome: 'catalog_observed_unverified', attempts: 2,
      unassigned: true, activeSelectionVerified: false, listenerOwnershipVerified: false,
    });
    expect(f.spawnedCommands).toHaveLength(2);
    expect(f.spawnedCommands[1]).toBe(f.spawnedCommands[0]);
    expect(f.events.filter((event) => event === 'terminal close')).toHaveLength(1);
    const firstSpawn = f.events.indexOf('created:term-b5-1');
    const closed = f.events.indexOf('closed:term-b5-1');
    const secondSpawn = f.events.indexOf('created:term-b5-2');
    expect(firstSpawn).toBeGreaterThanOrEqual(0);
    expect(closed).toBeGreaterThan(firstSpawn);
    expect(secondSpawn).toBeGreaterThan(closed);
    expect(f.events.slice(closed + 1, secondSpawn)).toContain('gone-readback:term-b5-1');
    expect(f.events.slice(closed + 1, secondSpawn).filter((event) => event === 'terminal list').length)
      .toBeGreaterThan(0); // separately observed gone and renewed full exclusion
    expect(f.nativePanes.map((pane) => pane.handle)).toEqual(['term-b5-2']);
    expect(f.queriedUrls.at(-1)).toContain('/session?directory=');
  });

  it('B5 hung startup fails closed', async () => {
    const expected = [
      ['two-hangs', 'resume_control_unavailable', 2, 1],
      ['stop-fails', 'resume_stop_unverified', 1, 1],
      ['gone-unverified', 'resume_gone_unverified', 1, 1],
      ['early-gone', 'resume_worker_liveness_unverified', 1, 0],
      ['liveness-unknown', 'resume_worker_liveness_unverified', 1, 0],
      ['generation-drift', 'resume_worker_identity_unverified', 1, 0],
    ] as const;
    for (const [mode, cause, attempts, closeCount] of expected) {
      const f = resumeFixture(mode);
      const observation = await f.run();
      expect(observation).toMatchObject({
        outcome: 'continue', cause, attempts,
        activeSelectionVerified: false, listenerOwnershipVerified: false,
      });
      expect(f.spawnedCommands).toHaveLength(attempts);
      expect(f.events.filter((event) => event === 'terminal close')).toHaveLength(closeCount);
      expect(f.spawnedCommands.length).toBeLessThanOrEqual(2);
    }
    const afterStop = resumeFixture('first-hang');
    afterStop.state.injectAssignmentAfterStop = true;
    expect(await afterStop.run()).toMatchObject({
      outcome: 'continue', cause: 'resume_incumbent_or_assignment_unverified', attempts: 1,
    });
    expect(afterStop.spawnedCommands).toHaveLength(1);
    expect(afterStop.events).toContain('closed:term-b5-1');
    const refusal = resumeFixture();
    refusal.state.refuseProfile = true;
    expect(await refusal.run()).toMatchObject({ outcome: 'continue',
      cause: 'executor_effort_channel_unavailable', attempts: 0 });
    expect(refusal.spawnedCommands).toHaveLength(0);
    const invalid = resumeFixture();
    expect(await runExistingOpenCodeResume({
      session: 'invalid_session_token', projectId, repository, workspace,
      env: opencodeProfileEnv('manager'),
    }, invalid.deps)).toMatchObject({ cause: 'resume_input_invalid', attempts: 0 });
    expect(invalid.spawnedCommands).toHaveLength(0);
  });

  it('#2717 C1 catalog membership alone never spawns a --session terminal and names the new-Task step', async () => {
    const f = resumeFixture();
    f.state.sessionOwned = false;
    const refused = await f.run();
    expect(refused).toMatchObject({
      outcome: 'continue', cause: 'resume_manager_run_task_ownership_unproven', attempts: 0,
      nextAction: { kind: 'start_new_task' },
    });
    expect(refused.nextAction?.note).toMatch(/separately authorize.*new Task/u);
    expect(refused.nextAction?.command).toBeUndefined();
    expect(f.spawnedCommands).toHaveLength(0);
    expect(f.nativePanes).toHaveLength(0);
    expect(f.queriedUrls).toEqual([]);
    expect(f.events.filter((event) => /terminal (?:create|close)|closed:/u.test(event))).toEqual([]);
    const mismatched = resumeFixture();
    const owned = mismatched.deps.managerSessionOwner;
    expect(owned).toBeDefined();
    expect(await runExistingOpenCodeResume({
      session, projectId, repository, workspace, env: opencodeProfileEnv('manager'),
    }, { ...mismatched.deps, managerSessionOwner: async () => ({ session: 'ses_other', runId: 'r', taskId: 't' }) }))
      .toMatchObject({ cause: 'resume_manager_run_task_ownership_unproven', attempts: 0 });
    expect(mismatched.spawnedCommands).toHaveLength(0);
    const production = resumeFixture();
    const { managerSessionOwner: _omitted, ...withoutOwner } = production.deps;
    expect(await runExistingOpenCodeResume({
      session, projectId, repository, workspace, env: opencodeProfileEnv('manager'),
    }, withoutOwner)).toMatchObject({ cause: 'resume_manager_run_task_ownership_unproven', attempts: 0 });
    expect(production.spawnedCommands).toHaveLength(0);
  });

  it('B4 own-last-line synthetic GPT PARKED excludes an in-flight spinner', () => {
    expect(lastFleetParkedLine('older text\nPARKED on GPT turn invocation-2661')).toBe(
      'PARKED on GPT turn invocation-2661',
    );
    expect(lastFleetParkedLine('⠋ PARKED on GPT turn invocation-2661')).toBeUndefined();
    expect(ownPaneOutcome('⠋ PARKED on GPT turn invocation-2661').wait).toBeUndefined();
    expect(lastFleetParkedLine('PARKED on GPT turn invocation-2661\nAssistant: newer own response'))
      .toBeUndefined();
  });
});



describe('Issue #2716 Claude Code canonical executor and supervised readiness', () => {
  const models = [
    ['claude-opus-5-5', 'medium', 'Opus'],
    ['claude-sonnet-5-5', 'high', 'Sonnet'],
  ] as const;
  const nativeHelp = 'Claude Code\n  --model <model>  Select model\n  --effort <level>  Select effort\n';

  function claudeEnv(model: string, effort: string, workClass: 'manager' | 't2' = 'manager'): NodeJS.ProcessEnv {
    const prefix = workClass === 'manager' ? 'MANAGER' : 'T2';
    return profileEnv({
      ['PACK_EXECUTOR_' + prefix + '_AGENT']: 'claude',
      ['PACK_EXECUTOR_' + prefix + '_MODEL']: model,
      ['PACK_EXECUTOR_' + prefix + '_EFFORT']: effort,
      PACK_EXECUTOR_CURSOR_CONTEXT: '272k',
    });
  }

  function observedClaudeAdapter(
    command: string,
    family: string,
    effort: string,
    options: {
      readonly commandOverride?: string;
      readonly commandObserved?: boolean;
      readonly agentIdentity?: string | null;
      readonly modelOverride?: string;
      readonly effortOverride?: string;
      readonly source?: 'screen' | 'stream';
      readonly state?: 'running' | 'exited';
      readonly generation?: string;
      readonly onSpawn?: () => void;
      readonly footerAfterRead?: number;
      readonly hideFooter?: boolean;
      readonly onRead?: (identity: RuntimeWorker['identity']) => void;
    } = {},
  ): RuntimeAdapter {
    let readCount = 0;
    return {
      ...runtimeAdapter({ onSpawn: options.onSpawn }),
      observeComposerFamily: () => ({
        status: 'known', family: 'non-opencode', provenance: 'orca-terminal-show',
        command: options.commandOverride ?? (options.commandObserved ? command : ''),
        ...(options.agentIdentity === null ? {} : { agentIdentity: options.agentIdentity ?? 'claude' }),
      }),
      readBoundedOutputAsync: async ({ worker: identity, screen }) => {
        readCount += 1;
        options.onRead?.(identity);
        expect(screen).toBe(true);
        return { status: 'ok', value: {
          worker: options.generation ? { ...identity, generation: options.generation } : identity,
          lines: [
            '✻ Welcome to Claude Code!',
            '❯',
            '──────────────────────────────────',
            ...(options.hideFooter || readCount < (options.footerAfterRead ?? 1)
              ? [] : ['Claude ' + (options.modelOverride ?? family) + ' 5.5 · effort: ' + (options.effortOverride ?? effort)]),
          ],
          source: options.source ?? 'screen',
          terminalState: options.state ?? 'running',
          observationToken: { opaque: 'claude-pane-screen' },
          changed: true,
        } };
      },
    };
  }

  it.each(models)('closes task and smoke argv for %s %s without a context selector', (model, effort) => {
    const task = resolveSemanticExecutorProfile({
      surface: 'task', names: profileNamesForTask('manager'), env: claudeEnv(model, effort),
    });
    const smokeNames = profileNamesForSmoke('routine');
    const smoke = resolveSemanticExecutorProfile({
      surface: 'smoke', names: smokeNames,
      env: { [smokeNames[0]]: 'claude', [smokeNames[1]]: model, [smokeNames[2]]: effort,
        PACK_EXECUTOR_CURSOR_CONTEXT: '272k' },
    });
    expect(task.ok).toBe(true);
    expect(smoke.ok).toBe(true);
    if (!task.ok || !smoke.ok) throw new Error('supported Claude profile refused');
    expect(task.profile.cursorContext).toBeUndefined();
    expect(smoke.profile.cursorContext).toBeUndefined();
    for (const profile of [task.profile, smoke.profile]) {
      const invocation = buildExecutorCommand(profile);
      expect(invocation).toMatchObject({
        executable: 'claude', modelArgument: model, effortArgument: effort,
        command: "claude --permission-mode bypassPermissions --model '" + model + "' --effort '" + effort + "'",
      });
      expect(invocation.command).not.toMatch(/context|OPENCODE_CONFIG_CONTENT|--agent/iu);
      expect(buildProviderInvocation(profile)).toBeNull();
    }
    expect(EXECUTOR_FAMILY_DESCRIPTORS.claude.catalogCommand).toEqual([]);
    expect(EXECUTOR_FAMILY_DESCRIPTORS.claude.capabilityProbeCommands).toEqual([['claude', '--help']]);
    expect(EXECUTOR_FAMILY_DESCRIPTORS.claude.smokeCapabilityProbeCommands).toEqual([['claude', '--help']]);
    expect(resolveExecutorProfile('manager', claudeEnv(model, effort), 'exact_terminal_worktree')).toMatchObject({
      status: 'ok', value: { family: 'claude', route: 'exact_terminal_worktree',
        model, effort, launchCommand: "claude --permission-mode bypassPermissions --model '" + model + "' --effort '" + effort + "'" },
    });
  });

  it.each(models)('#2884 puts --permission-mode bypassPermissions in the %s %s launch argv', (model, effort) => {
    const resolved = resolveSemanticExecutorProfile({
      surface: 'task', names: profileNamesForTask('manager'), env: claudeEnv(model, effort),
    });
    if (!resolved.ok) throw new Error('supported Claude profile refused');
    const argv = buildExecutorCommand(resolved.profile).command.split(' ');
    expect(argv.slice(0, 3)).toEqual(['claude', '--permission-mode', 'bypassPermissions']);
    expect(argv.slice(3)).toEqual(['--model', "'" + model + "'", '--effort', "'" + effort + "'"]);
  });

  it('#2884 leaves Cursor and OpenCode launch commands without --permission-mode', () => {
    const cursor = resolveSemanticExecutorProfile({ surface: 'task', names: profileNamesForTask('t2'), env: profileEnv() });
    const opencode = resolveSemanticExecutorProfile({ surface: 'task', names: profileNamesForTask('t2'), env: opencodeProfileEnv('t2') });
    if (!cursor.ok || !opencode.ok) throw new Error('cursor/opencode profile should resolve');
    expect(cursor.profile.family).toBe('cursor');
    expect(opencode.profile.family).toBe('opencode');
    for (const profile of [cursor.profile, opencode.profile]) {
      const invocation = buildExecutorCommand(profile);
      expect(invocation.command).not.toContain('--permission-mode');
      expect(invocation.command).not.toContain('bypassPermissions');
    }
  });

  it.each(models)('admits %s %s using only native help and verified child inheritance', async (model, effort) => {
    const calls: string[][] = [];
    const output = await resolveLiveExecutorProfile('manager', claudeEnv(model, effort),
      'exact_terminal_worktree', async (argv) => {
        calls.push([...argv]);
        if (argv[0] === 'claude' && argv[1] === '--help') return { ok: true, stdout: nativeHelp, stderr: '' };
        if (argv[0] === process.execPath) return { ok: true, stdout: '', stderr: '' };
        return { ok: false, stdout: '', stderr: '' };
      });
    expect(output).toMatchObject({
      status: 'ok', value: { family: 'claude', route: 'exact_terminal_worktree', model, effort },
    });
    expect(calls).toHaveLength(2);
    expect(calls[0]).toEqual(['claude', '--help']);
    expect(calls[1]?.[0]).toBe(process.execPath);
    expect(calls[1]).toContain('PACK_EXECUTOR_MANAGER_MODEL');
    expect(calls[1]).toContain('PACK_EXECUTOR_MANAGER_EFFORT');
    expect(calls.some((argv) => argv.includes('models') || argv.includes('--list-models'))).toBe(false);
  });

  it('refuses unknown model, effort and route using the closed vocabulary and a repair action', async () => {
    for (const [env, cause] of [
      [claudeEnv('claude-opus-5-6', 'medium'), 'executor_route_unavailable'],
      [claudeEnv('claude-sonnet-5-5', 'ultra'), 'executor_effort_channel_unavailable'],
    ] as const) {
      const staticResult = resolveExecutorProfile('manager', env, 'exact_terminal_worktree');
      expect(staticResult).toMatchObject({
        status: 'continue', cause, nextAction: { kind: 'repair_executor_profile', note: expect.any(String) },
      });
      const calls: string[][] = [];
      const live = await resolveLiveExecutorProfile('manager', env, 'exact_terminal_worktree', async (argv) => {
        calls.push([...argv]);
        return { ok: true, stdout: nativeHelp, stderr: '' };
      });
      expect(live).toMatchObject({ status: 'continue', cause, nextAction: { kind: 'repair_executor_profile' } });
      expect(calls).toEqual([]);
    }
    const env = claudeEnv('claude-opus-5-5', 'medium');
    const unsupported = resolveExecutorProfile('manager', env, 'provider_new_top_level');
    expect(unsupported).toMatchObject({
      status: 'continue', cause: 'executor_route_mismatch',
      nextAction: { kind: 'repair_executor_profile', note: expect.any(String) },
    });
    for (const [help, cause] of [
      ['Claude Code\n  --model <model>', 'executor_effort_channel_unavailable'],
      ['Claude Code\n  --effort <level>', 'executor_route_unavailable'],
      ['', 'executor_route_unavailable'],
    ] as const) {
      const calls: string[][] = [];
      const result = await resolveLiveExecutorProfile('manager', env, 'exact_terminal_worktree',
        async (argv) => { calls.push([...argv]); return { ok: true, stdout: help, stderr: '' }; });
      expect(result).toMatchObject({
        status: 'continue', cause, nextAction: { kind: 'repair_executor_profile' },
      });
      expect(calls).toEqual([['claude', '--help']]);
    }
    const failedHelp = await resolveLiveExecutorProfile('manager', env, 'exact_terminal_worktree',
      async () => ({ ok: false, stdout: '', stderr: 'unavailable' }));
    expect(failedHelp).toMatchObject({ status: 'continue', cause: 'executor_route_unavailable' });
  });

  it('preserves explicit Claude manager overrides above local store without touching Cursor/OpenCode', () => {
    const env = claudeEnv('claude-sonnet-5-5', 'high');
    const effective = overlayExecutorProfileEnv(env, {
      storePath: '/operator/executor-profiles.env',
      readFile: () => [
        'PACK_EXECUTOR_MANAGER_AGENT=cursor-agent',
        'PACK_EXECUTOR_MANAGER_MODEL=grok-4.7',
        'PACK_EXECUTOR_MANAGER_EFFORT=medium',
      ].join('\n'),
    });
    expect(effective.PACK_EXECUTOR_MANAGER_AGENT).toBe('claude');
    expect(effective.PACK_EXECUTOR_MANAGER_MODEL).toBe('claude-sonnet-5-5');
    expect(effective.PACK_EXECUTOR_MANAGER_EFFORT).toBe('high');
    expect(resolveExecutorProfile('manager', effective, 'exact_terminal_worktree')).toMatchObject({
      status: 'ok', value: { family: 'claude', model: 'claude-sonnet-5-5', effort: 'high' },
    });
    expect(resolveExecutorProfile('manager', profileEnv(), 'exact_terminal_worktree')).toMatchObject({
      status: 'ok', value: { family: 'cursor', launchCommand: "cursor-agent --model 'model-medium'" },
    });
    expect(resolveExecutorProfile('t2', opencodeProfileEnv('t2'), 'exact_terminal_worktree')).toMatchObject({
      status: 'continue', cause: 'executor_route_unavailable',
    });
  });

  it.each(models)('launches a new Claude Code manager terminal for %s %s after screen proof', async (model, effort, family) => {
    const env = claudeEnv(model, effort);
    const command = "claude --permission-mode bypassPermissions --model '" + model + "' --effort '" + effort + "'";
    let spawns = 0;
    let reads = 0;
    let supervised = 0;
    const adapter = observedClaudeAdapter(command, family, effort, {
      commandObserved: true,
      onSpawn: () => { spawns += 1; },
      onRead: () => { reads += 1; },
    });
    const result = await runSupervisedTaskLaunchAssistant({
      ...launchInput('manager'), env, issueNumber: 2716,
      taskId: undefined, managerBrief: 'Implement Issue #2716', worktreeSelector: undefined,
      worktreeName: 'claude-manager-2716',
    }, deps({
      adapter, onSupervised: () => { supervised += 1; },
      managerIssueTitle: { status: 'ok', value: 'firefighter: admit Claude Code executor family' },
    }));
    expect(result).toMatchObject({
      outcome: 'ready', resources: { taskId: 'task-created', terminal: worker.identity },
    });
    expect(spawns).toBe(1);
    expect(reads).toBe(1);
    expect(supervised).toBe(1);
  });

  it.each(models)('reuses the exact Claude manager terminal for %s %s without spawn or profile loss', async (model, effort, family) => {
    const env = claudeEnv(model, effort);
    const command = "OPK_PROJECT_ID='orchestrator-pack' claude --permission-mode bypassPermissions --model '" + model + "' --effort '" + effort + "'";
    const target = () => ({
      projectId: 'orchestrator-pack', repository: 'chetwerikoff/orchestrator-pack',
      primaryRoot: '/tmp/primary', defaultBranch: 'main',
    } as ReturnType<typeof import('../lib/target-context.ts').resolveTargetContext>);
    const parsed = parseLaunchAssistantCli([
      '--project', 'orchestrator-pack', '--work-class', 'manager',
      '--run', 'run-1', '--task', 'task-1', '--issue-number', '2716',
      '--worktree', 'id:manager-worktree', '--existing-terminal', worker.identity.id,
    ], env, target);
    expect(parsed.existingTerminal).toBe(worker.identity.id);
    expect(parsed.startMode).toBe('exact_terminal_worktree');
    let spawns = 0;
    let prepared = 0;
    let supervised = 0;
    const adapter = observedClaudeAdapter(command, family, effort, { commandObserved: true, onSpawn: () => { spawns += 1; } });
    const base = readyStart('task-1');
    if (!base.assignment || !base.receipt) throw new Error('missing fixture receipt');
    const start: SupervisedWorkerStartResult = {
      ...base,
      assignment: { ...base.assignment, issueNumber: 2716, role: 'orchestrator' },
      receipt: { ...base.receipt, effects: [{ kind: 'worktree', action: 'reused', id: 'repo::exact-worktree' }] },
    };
    const result = await runSupervisedTaskLaunchAssistant({
      ...parsed, env,
    }, {
      ...deps({ adapter, supervised: start, onWorktree: () => { prepared += 1; },
        onSupervised: () => { supervised += 1; } }),
    });
    expect(result).toMatchObject({
      outcome: 'ready',
      resources: { taskId: 'task-1', worktreeId: 'repo::exact-worktree', terminal: worker.identity },
    });
    expect(spawns).toBe(0);
    expect(prepared).toBe(0);
    expect(supervised).toBe(1);
  });


  it('admits a late correct footer within the existing startup window on the same bound pane', async () => {
    const env = claudeEnv('claude-sonnet-5-5', 'high');
    const command = "claude --permission-mode bypassPermissions --model 'claude-sonnet-5-5' --effort 'high'";
    const observedIdentities: RuntimeWorker['identity'][] = [];
    let elapsedMs = 0;
    let starts = 0;
    const adapter = observedClaudeAdapter(command, 'Sonnet', 'high', {
      commandObserved: true, footerAfterRead: 3,
      onRead: (identity) => {
        observedIdentities.push(identity);
        elapsedMs += LAUNCH_STARTUP_OBSERVATION_WINDOW_MS / 5;
      },
    });
    const result = await runSupervisedTaskLaunchAssistant({
      ...launchInput('manager'), env, issueNumber: 2716,
    }, {
      ...deps({ adapter, onSupervised: () => { starts += 1; } }),
      now: () => 0, monotonicNow: () => elapsedMs,
      delay: async (ms) => { elapsedMs += ms; },
    });
    expect(result).toMatchObject({ outcome: 'ready', resources: { terminal: worker.identity } });
    expect(observedIdentities).toEqual([worker.identity, worker.identity, worker.identity]);
    expect(elapsedMs).toBeLessThan(LAUNCH_STARTUP_OBSERVATION_WINDOW_MS);
    expect(starts).toBe(1);
  });

  it('refuses without a footer at the shared Claude admission deadline', async () => {
    const env = claudeEnv('claude-sonnet-5-5', 'high');
    const command = "claude --permission-mode bypassPermissions --model 'claude-sonnet-5-5' --effort 'high'";
    let elapsedMs = 0;
    let reads = 0;
    let starts = 0;
    const adapter = observedClaudeAdapter(command, 'Sonnet', 'high', {
      commandObserved: true, hideFooter: true,
      onRead: () => {
        reads += 1;
        elapsedMs += 15_000;
      },
    });
    const result = await runSupervisedTaskLaunchAssistant({
      ...launchInput('manager'), env, issueNumber: 2716,
    }, {
      ...deps({ adapter, onSupervised: () => { starts += 1; } }),
      now: () => 0, monotonicNow: () => elapsedMs,
      delay: async (ms) => { elapsedMs += ms; },
    });
    expect(result).toMatchObject({
      outcome: 'continue', stage: 'terminal_prepare',
      observedCause: 'terminal_observation_deadline',
      nextAction: { kind: 'remediate_terminal' },
    });
    expect(reads).toBe(4);
    expect(elapsedMs).toBeGreaterThanOrEqual(60_000);
    expect(starts).toBe(0);
  });

  it.each([
    ['wrong model', { modelOverride: 'Opus' }],
    ['wrong effort', { effortOverride: 'medium' }],
    ['foreign generation', { generation: 'other-pty' }],
  ] as const)('never admits %s across the full Claude footer observation window', async (_name, overrides) => {
    const env = claudeEnv('claude-sonnet-5-5', 'high');
    const command = "claude --permission-mode bypassPermissions --model 'claude-sonnet-5-5' --effort 'high'";
    let elapsedMs = 0;
    let reads = 0;
    let starts = 0;
    const adapter = observedClaudeAdapter(command, 'Sonnet', 'high', {
      ...overrides, commandObserved: true,
      onRead: () => {
        reads += 1;
        elapsedMs += 15_000;
      },
    });
    const result = await runSupervisedTaskLaunchAssistant({
      ...launchInput('manager'), env, issueNumber: 2716,
    }, {
      ...deps({ adapter, onSupervised: () => { starts += 1; } }),
      now: () => 0, monotonicNow: () => elapsedMs,
      delay: async (ms) => { elapsedMs += ms; },
    });
    expect(result).toMatchObject({
      outcome: 'continue', stage: 'terminal_prepare',
      observedCause: 'terminal_observation_deadline',
    });
    expect(reads).toBe(4);
    expect(elapsedMs).toBeGreaterThanOrEqual(60_000);
    expect(starts).toBe(0);
  });

  it('#2847 admits the decorated Orca Claude splash only for selected Opus 5.5 / medium', async () => {
    const profile = resolveExecutorProfile('manager', claudeEnv('claude-opus-5-5', 'medium'), 'exact_terminal_worktree');
    if (profile.status !== 'ok') throw new Error('Claude fixture profile refused');
    const native = observedClaudeAdapter(profile.value.launchCommand, 'Opus', 'medium', { commandObserved: true });
    const header = '▐▛███▛█   Claude Code v2.1.330';
    for (const [footer, accepted] of [
      ['▝▜██████▀  Opus 5.5 with medium effort · Claude Max', true],
      ['▝▜██████▀  Sonnet 5.5 with medium effort · Claude Max', false],
      ['▝▜██████▀  Opus 5.5 with high effort · Claude Max', false],
    ] as const) {
      const adapter: RuntimeAdapter = { ...native, readBoundedOutputAsync: async (input, options) => {
        const output = await native.readBoundedOutputAsync!(input, options);
        return output.status === 'ok'
          ? { ...output, value: { ...output.value, lines: [header, footer] } }
          : output;
      } };
      expect(await claudePaneProfileObserved(profile.value, worker, adapter)).toBe(accepted);
    }
  });

  it('Issue #2810 accepts a case-insensitive selected model-line effort footer', async () => {
    const profile = resolveExecutorProfile('manager', claudeEnv('claude-sonnet-5-5', 'high'), 'exact_terminal_worktree');
    if (profile.status !== 'ok') throw new Error('Claude fixture profile refused');
    const native = observedClaudeAdapter(profile.value.launchCommand, 'Sonnet', 'high', { commandObserved: true });
    expect(native.observeComposerFamily?.(worker.identity)).toMatchObject({
      status: 'known', family: 'non-opencode', command: profile.value.launchCommand,
    });
    for (const [footer, accepted] of [
      ['sOnNeT 5.5 HiGh', true],
      ['Sonnet 5.5 Medium', false],
      ['Opus 5.5 High', false],
      ['Sonnet 5.5\nHigh', false],
      ['Use Sonnet 5.5 High\nSonnet 5.5 Medium', false],
      ['Sonnet 5.5 High\nSonnet 5.5 Medium', false],
      ['Use Sonnet 5.5 High\nOpus 5.5 High', false],
      ['Sonnet 5.5 · effort: high', true],
      ['Sonnet 5.5 · high effort', true],
    ] as const) {
      const adapter: RuntimeAdapter = { ...native, readBoundedOutputAsync: async (input) => {
        const output = await native.readBoundedOutputAsync!(input);
        return output.status === 'ok' ? { ...output, value: { ...output.value, lines: ['Claude Code', footer] } } : output;
      } };
      expect(await claudePaneProfileObserved(profile.value, worker, adapter)).toBe(accepted);
    }
  });

  it('Issue #2874 admits a matching native --model/--effort command with a model-only footer, never a conflicting one', async () => {
    const profile = resolveExecutorProfile('manager', claudeEnv('claude-sonnet-5-5', 'high'), 'exact_terminal_worktree');
    if (profile.status !== 'ok') throw new Error('Claude fixture profile refused');
    expect(profile.value.launchCommand).toContain("--model 'claude-sonnet-5-5' --effort 'high'");
    const withFooter = (base: RuntimeAdapter, footer: string): RuntimeAdapter => ({
      ...base, readBoundedOutputAsync: async (input) => {
        const output = await base.readBoundedOutputAsync!(input);
        return output.status === 'ok' ? { ...output, value: { ...output.value, lines: ['✻ Welcome to Claude Code!', ...footer.split('\n')] } } : output;
      },
    });
    const native = observedClaudeAdapter(profile.value.launchCommand, 'Sonnet', 'high', { commandObserved: true });
    for (const [footer, accepted] of [
      ['Sonnet 5.5', true],
      ['Claude Sonnet 5.5', true],
      ['Sonnet 5.5 · Claude Max', true],
      ['Sonnet 5.5\neffort: high', true],
      ['Sonnet 5.5 with high effort · Claude Max', true],
      ['Opus 5.5', false],
      ['Sonnet 5.5\neffort: medium', false],
      ['Sonnet 5.5\nmedium effort', false],
      ['Sonnet 5.5\nHigh', false],
      ['Sonnet 5.5\nEffort medium', false],
      ['Sonnet 5.5\nEffort high', true],
      ['Sonnet 5.5\nreasoning effort unknown', false],
      ['Sonnet 5.5 · high effort\nreasoning effort unknown', false],
      ['Sonnet 5.5 · high effort\nHigh', false],
      ['Sonnet 5.5 · Claude Team', false],
      ['Sonnet 5.5\nSonnet 5.5', false],
      ['Sonnet 5.5\nOpus 5.5', false],
      ['```\nSonnet 5.5', false],
      ['Transcript: x\nSonnet 5.5', false],
    ] as const) {
      expect(await claudePaneProfileObserved(profile.value, worker, withFooter(native, footer)), footer).toBe(accepted);
    }
    // The footer never substitutes for the adapter-observed native command.
    const missing = observedClaudeAdapter(profile.value.launchCommand, 'Sonnet', 'high', { commandObserved: false });
    expect(await claudePaneProfileObserved(profile.value, worker, withFooter(missing, 'Sonnet 5.5'))).toBe(false);
    const wrongEffort = observedClaudeAdapter(profile.value.launchCommand, 'Sonnet', 'high', {
      commandOverride: profile.value.launchCommand.replace("--effort 'high'", "--effort 'medium'"),
    });
    expect(await claudePaneProfileObserved(profile.value, worker, withFooter(wrongEffort, 'Sonnet 5.5'))).toBe(false);
    const exited = observedClaudeAdapter(profile.value.launchCommand, 'Sonnet', 'high', { commandObserved: true, state: 'exited' });
    expect(await claudePaneProfileObserved(profile.value, worker, withFooter(exited, 'Sonnet 5.5'))).toBe(false);
    const foreign = observedClaudeAdapter(profile.value.launchCommand, 'Sonnet', 'high', { commandObserved: true, generation: 'pty-other' });
    expect(await claudePaneProfileObserved(profile.value, worker, withFooter(foreign, 'Sonnet 5.5'))).toBe(false);
  });

  it('admits exact native Claude identity without a command, but refuses foreign or missing identity', async () => {
    const env = claudeEnv('claude-opus-5-5', 'medium');
    const profile = resolveExecutorProfile('manager', env, 'exact_terminal_worktree');
    if (profile.status !== 'ok') throw new Error('Claude fixture profile refused');
    const command = profile.value.launchCommand;
    const native = observedClaudeAdapter(command, 'Opus', 'medium');
    expect(native.observeComposerFamily?.(worker.identity)).toMatchObject({
      status: 'known', command: '', agentIdentity: 'claude',
    });
    expect(await claudePaneProfileObserved(profile.value, worker, native)).toBe(false);
    for (const agentIdentity of ['cursor', 'opencode', 'Claude', ' claude', null] as const) {
      let reads = 0;
      const adapter = observedClaudeAdapter(command, 'Opus', 'medium', {
        agentIdentity, onRead: () => { reads += 1; },
      });
      expect(await claudePaneProfileObserved(profile.value, worker, adapter)).toBe(false);
      expect(reads).toBe(0);
    }
  });

  it('preserves command-present equality without requiring native agentIdentity', async () => {
    const env = claudeEnv('claude-opus-5-5', 'medium');
    const profile = resolveExecutorProfile('manager', env, 'exact_terminal_worktree');
    if (profile.status !== 'ok') throw new Error('Claude fixture profile refused');
    const command = profile.value.launchCommand;
    expect(await claudePaneProfileObserved(profile.value, worker,
      observedClaudeAdapter(command, 'Opus', 'medium', { commandObserved: true, agentIdentity: null }))).toBe(true);
    expect(await claudePaneProfileObserved(profile.value, worker,
      observedClaudeAdapter(command, 'Opus', 'medium', {
        commandOverride: 'claude --permission-mode bypassPermissions --model wrong --effort medium', agentIdentity: 'claude',
      }))).toBe(false);
  });

  it('refuses missing or stale native Claude screen/command/model/effort before Dispatch', async () => {
    const env = claudeEnv('claude-opus-5-5', 'medium');
    const result = resolveExecutorProfile('manager', env, 'exact_terminal_worktree');
    if (result.status !== 'ok') throw new Error('Claude fixture profile refused');
    const command = result.value.launchCommand;
    for (const options of [
      { commandOverride: 'claude --permission-mode bypassPermissions --model wrong --effort medium' },
      { modelOverride: 'Sonnet' },
      { effortOverride: 'high' },
      { source: 'stream' as const },
      { state: 'exited' as const },
      { generation: 'other-pty' },
    ]) {
      const adapter = observedClaudeAdapter(command, 'Opus', 'medium', options);
      expect(await claudePaneProfileObserved(result.value, worker, adapter)).toBe(false);
    }
    let starts = 0;
    let elapsedMs = 0;
    let reads = 0;
    const gaps: number[] = [];
    const native = observedClaudeAdapter(command, 'Opus', 'high', {
      commandObserved: true,
      onRead: () => {
        reads += 1;
        elapsedMs += LAUNCH_STARTUP_OBSERVATION_WINDOW_MS / 4;
      },
    });
    const adapter: RuntimeAdapter = {
      ...native,
      observeComposerFamily: (identity, options) => {
        expect(options?.timeoutMs).toBeGreaterThan(0);
        expect(options?.timeoutMs).toBeLessThanOrEqual(2_000);
        return native.observeComposerFamily!(identity, options);
      },
      readBoundedOutputAsync: async (input, options) => {
        expect(options?.timeoutMs).toBeGreaterThan(0);
        expect(options?.timeoutMs).toBeLessThanOrEqual(2_000);
        return native.readBoundedOutputAsync!(input, options);
      },
    };
    const failed = await runSupervisedTaskLaunchAssistant({
      ...launchInput('manager'), env, issueNumber: 2716,
    }, {
      ...deps({ adapter, onSupervised: () => { starts += 1; } }),
      now: () => 0,
      monotonicNow: () => elapsedMs,
      delay: async (ms) => { gaps.push(ms); elapsedMs += ms; },
    });
    expect(failed).toMatchObject({
      outcome: 'continue', stage: 'terminal_prepare',
      observedCause: 'terminal_observation_deadline',
      nextAction: { kind: 'remediate_terminal', note: expect.any(String) },
    });
    // 30s / 4 per read: eight 7.5s synthetic reads and seven 500ms gaps cross the 60s admission deadline.
    expect(reads).toBe(8);
    expect(gaps).toHaveLength(7);
    expect(gaps.every((ms) => ms >= 500)).toBe(true);
    expect(elapsedMs).toBeGreaterThanOrEqual(60_000);
    expect(starts).toBe(0);
  });

  describe('Issue #2842 direct Claude', () => {
    const sonnet = "claude --permission-mode bypassPermissions --model 'claude-sonnet-5-5' --effort 'high'";
    const opus = "claude --permission-mode bypassPermissions --model 'claude-opus-5-5' --effort 'medium'";

    it.each([
      ['Sonnet', 'claude-sonnet-5-5', 'high', sonnet],
      ['Opus', 'claude-opus-5-5', 'medium', opus],
    ])('admits command-present fresh %s; commandless identity is not authority',
      async (family, model, effort, command) => {
        const env = claudeEnv(model, effort);
        let starts = 0;
        const native = observedClaudeAdapter(command, family, effort, { commandObserved: true });
        const result = await runSupervisedTaskLaunchAssistant({ ...launchInput('manager'), env, issueNumber: 2842 },
          deps({ adapter: native, onSupervised: () => { starts += 1; } }));
        expect(result.outcome).toBe('ready');
        expect(starts).toBe(1);
      });

    it('admits the observed Orca plugin-dir command for fresh and reused Claude panes', async () => {
      const pluginDir = join(homedir(), '.config', 'orca', 'claude-agent-view', 'abcdef0123', 'orca-agent-view');
      const command = `claude --plugin-dir ${pluginDir} --permission-mode bypassPermissions --model claude-opus-5-5 --effort medium`;
      const env = claudeEnv('claude-opus-5-5', 'medium');
      let starts = 0;
      const fresh = await runSupervisedTaskLaunchAssistant({ ...launchInput('manager'), env, issueNumber: 2847 },
        deps({ adapter: observedClaudeAdapter(command, 'Opus', 'medium', { commandObserved: true }),
          onSupervised: () => { starts += 1; } }));
      expect(fresh.outcome).toBe('ready');
      expect(starts).toBe(1);

      const reusedCommand = `OPK_PROJECT_ID='orchestrator-pack' ${command}`;
      const base = readyStart('task-1');
      if (!base.assignment || !base.receipt) throw Error('missing supervised fixture');
      const reusedStart: SupervisedWorkerStartResult = {
        ...base,
        assignment: { ...base.assignment, issueNumber: 2847, role: 'orchestrator' },
        receipt: { ...base.receipt, effects: [{ kind: 'worktree', action: 'reused', id: 'repo::exact-worktree' }] },
      };
      const reused = await runSupervisedTaskLaunchAssistant({
        ...launchInput('manager'), env, issueNumber: 2847, existingTerminal: worker.identity.id,
      }, deps({ adapter: observedClaudeAdapter(reusedCommand, 'Opus', 'medium', { commandObserved: true }),
        supervised: reusedStart, onSupervised: () => { starts += 1; } }));
      expect(reused.outcome).toBe('ready');
      expect(starts).toBe(2);
    });

    it('#2884 refuses fresh and reused Claude panes launched without --permission-mode bypassPermissions', async () => {
      const pluginDir = join(homedir(), '.config', 'orca', 'claude-agent-view', 'abcdef0123', 'orca-agent-view');
      const legacy = `claude --plugin-dir ${pluginDir} --model claude-opus-5-5 --effort medium`;
      const env = claudeEnv('claude-opus-5-5', 'medium');
      for (const command of [legacy, "claude --model 'claude-opus-5-5' --effort 'medium'"]) {
        let starts = 0;
        const fresh = await runSupervisedTaskLaunchAssistant({ ...launchInput('manager'), env, issueNumber: 2884 },
          deps({ adapter: observedClaudeAdapter(command, 'Opus', 'medium', { commandObserved: true }),
            onSupervised: () => { starts += 1; } }));
        expect(fresh).toMatchObject({ outcome: 'continue', stage: 'terminal_prepare' });
        expect(starts).toBe(0);
      }

      const base = readyStart('task-1');
      if (!base.assignment || !base.receipt) throw Error('missing supervised fixture');
      const reusedStart: SupervisedWorkerStartResult = {
        ...base,
        assignment: { ...base.assignment, issueNumber: 2884, role: 'orchestrator' },
        receipt: { ...base.receipt, effects: [{ kind: 'worktree', action: 'reused', id: 'repo::exact-worktree' }] },
      };
      let reusedStarts = 0;
      const reused = await runSupervisedTaskLaunchAssistant({
        ...launchInput('manager'), env, issueNumber: 2884, existingTerminal: worker.identity.id,
      }, deps({ adapter: observedClaudeAdapter(`OPK_PROJECT_ID='orchestrator-pack' ${legacy}`, 'Opus', 'medium', { commandObserved: true }),
        supervised: reusedStart, onSupervised: () => { reusedStarts += 1; } }));
      expect(reused.outcome).toBe('continue');
      expect(reusedStarts).toBe(0);
    });

    it('refuses plugin-dir paths outside the exact Orca agent-view hex root', async () => {
      const env = claudeEnv('claude-sonnet-5-5', 'high');
      for (const outside of [
        '/tmp/plugin',
        join(homedir(), '.config', 'orca', 'claude-agent-view', 'not-hex', 'orca-agent-view'),
        join(homedir(), '.config', 'orca', 'claude-agent-view', 'abcdef0123', 'outside'),
      ]) {
        let livenessCalls = 0;
        const command = `claude --plugin-dir '${outside}' --permission-mode bypassPermissions --model 'claude-sonnet-5-5' --effort 'high'`;
        const original = observedClaudeAdapter(command, 'Sonnet', 'high', { commandObserved: true });
        const adapter: RuntimeAdapter = { ...original, liveness: (input, options) => {
          livenessCalls += 1;
          return original.liveness(input, options);
        } };
        const result = await runSupervisedTaskLaunchAssistant({ ...launchInput('manager'), env, issueNumber: 2847 },
          deps({ adapter }));
        expect(result).toMatchObject({ outcome: 'continue', stage: 'terminal_prepare' });
        expect(livenessCalls).toBe(0);
      }
    });

    it('refuses extra unknown Claude flags despite a valid Orca plugin-dir', async () => {
      const pluginDir = join(homedir(), '.config', 'orca', 'claude-agent-view', 'abcdef0123', 'orca-agent-view');
      const command = `claude --plugin-dir '${pluginDir}' --permission-mode bypassPermissions --model 'claude-sonnet-5-5' --effort 'high' --unrecognized`;
      const env = claudeEnv('claude-sonnet-5-5', 'high');
      let livenessCalls = 0;
      const original = observedClaudeAdapter(command, 'Sonnet', 'high', { commandObserved: true });
      const adapter: RuntimeAdapter = { ...original, liveness: (input, options) => {
        livenessCalls += 1;
        return original.liveness(input, options);
      } };
      const result = await runSupervisedTaskLaunchAssistant({ ...launchInput('manager'), env, issueNumber: 2847 },
        deps({ adapter }));
      expect(result).toMatchObject({ outcome: 'continue', stage: 'terminal_prepare' });
      expect(livenessCalls).toBe(0);
    });

    it.each([
      "caveman --plugin-dir '/tmp/plugin' claude --permission-mode bypassPermissions --model 'claude-sonnet-5-5' --effort 'high'",
      "claude --plugin-dir '/tmp/plugin' --permission-mode bypassPermissions --model 'claude-sonnet-5-5' --effort 'high'",
      "claude --permission-mode bypassPermissions --model 'claude-sonnet-5-5' --effort 'high' --effort 'medium'",
      "claude --permission-mode bypassPermissions --model 'claude-sonnet-5-5' --effort 'high'; echo hi",
      "echo claude --permission-mode bypassPermissions --model 'claude-sonnet-5-5' --effort 'high'",
      '',
    ])('refuses unsupported or commandless native %s before liveness', async (nativeCommand) => {
      let livenessCalls = 0;
      const env = claudeEnv('claude-sonnet-5-5', 'high');
      const original = observedClaudeAdapter(sonnet, 'Sonnet', 'high', { commandOverride: nativeCommand });
      const adapter: RuntimeAdapter = { ...original, liveness: (input, options) => {
        livenessCalls += 1;
        return original.liveness(input, options);
      } };
      const result = await runSupervisedTaskLaunchAssistant({ ...launchInput('manager'), env, issueNumber: 2842 },
        deps({ adapter }));
      expect(result).toMatchObject({ outcome: 'continue', stage: 'terminal_prepare' });
      expect(livenessCalls).toBe(0);
    });


    it('rejects conflicting split effort status rows and never starts on that pane', async () => {
      const env = claudeEnv('claude-sonnet-5-5', 'high');
      const profile = resolveExecutorProfile('manager', env, 'exact_terminal_worktree');
      if (profile.status !== 'ok') throw Error('selected Claude profile missing');
      const native = observedClaudeAdapter(sonnet, 'Sonnet', 'high', { commandObserved: true });
      const contradictory = ['Claude Code', 'effort: medium', 'Sonnet 5.5', 'effort: high'];
      for (const [lines, accepted] of [
        [contradictory, false],
        [['Claude Code', 'Sonnet 5.5', 'effort: medium', 'effort: high'], false],
        [['Claude Code', 'effort: high', 'Sonnet 5.5'], true],
        [['Claude Code', 'Sonnet 5.5', 'effort: high'], true],
        [['Claude Code', 'effort: high', 'Sonnet 5.5', 'effort: high'], false],
        [['Claude Code', 'Sonnet 5.5', 'effort: high', 'effort: high'], false],
        [['Claude Code', 'effort: medium', 'Sonnet 5.5 · effort: high'], false],
        [['Claude Code', 'Sonnet 5.5 · effort: high'], true],
        [['Claude Code', 'Sonnet 5.5 · effort: high', 'effort: medium'], false],
      ] as const) {
        const adapter: RuntimeAdapter = { ...native, readBoundedOutputAsync: async (input, options) => {
          const observed = await native.readBoundedOutputAsync!(input, options);
          return observed.status === 'ok' ? { ...observed, value: { ...observed.value, lines } } : observed;
        } };
        expect(await claudePaneProfileObserved(profile.value, worker, adapter)).toBe(accepted);
      }
      let elapsedMs = 0, starts = 0;
      const adapter: RuntimeAdapter = { ...native, readBoundedOutputAsync: async (input, options) => {
        const observed = await native.readBoundedOutputAsync!(input, options);
        elapsedMs += 15_000;
        return observed.status === 'ok'
          ? { ...observed, value: { ...observed.value, lines: contradictory } } : observed;
      } };
      const result = await runSupervisedTaskLaunchAssistant({
        ...launchInput('manager'), env, issueNumber: 2842,
      }, {
        ...deps({ adapter, onSupervised: () => { starts += 1; } }),
        now: () => 0, monotonicNow: () => elapsedMs,
        delay: async (ms) => { expect(ms).toBeGreaterThanOrEqual(500); elapsedMs += ms; },
      });
      expect(result).toMatchObject({
        outcome: 'continue', stage: 'terminal_prepare',
        observedCause: 'terminal_observation_deadline',
      });
      expect(elapsedMs).toBeGreaterThanOrEqual(60_000);
      expect(starts).toBe(0);
    });

    it('accepts normal standalone input glyph, rejects editor and transcript status facsimiles', async () => {
      const env = claudeEnv('claude-sonnet-5-5', 'high');
      const profile = resolveExecutorProfile('manager', env, 'exact_terminal_worktree');
      if (profile.status !== 'ok') throw Error('profile not selected');
      const original = observedClaudeAdapter(sonnet, 'Sonnet', 'high', { commandObserved: true });
      expect(await claudePaneProfileObserved(profile.value, worker, original)).toBe(true);
      for (const lines of [
        ['Claude Code', 'Editor:', 'Sonnet 5.5 · effort: high'],
        ['Claude Code', 'Transcript:', 'Sonnet 5.5 · effort: high'],
        ['Claude Code', '> Sonnet 5.5 · effort: high'],
        ['Claude Code', 'Sonnet 5.5 · effort: high', 'Opus 5.5 · effort: medium'],
      ]) {
        const adapter: RuntimeAdapter = { ...original, readBoundedOutputAsync: async (input, options) => {
          const observed = await original.readBoundedOutputAsync!(input, options);
          return observed.status === 'ok' ? { ...observed, value: { ...observed.value, lines } } : observed;
        } };
        expect(await claudePaneProfileObserved(profile.value, worker, adapter)).toBe(false);
      }
    });
  });

  describe('Issue #2842 observation deadline', () => {
    const command = "claude --permission-mode bypassPermissions --model 'claude-sonnet-5-5' --effort 'high'";
    const env = claudeEnv('claude-sonnet-5-5', 'high');

    it('budgets initial/repeated/final native lookup, show, screen and liveness from one clock', async () => {
      let ticks = 0, starts = 0;
      const calls: Array<{ kind: string; timeoutMs?: number; windowMs?: number }> = [];
      const base = observedClaudeAdapter(command, 'Sonnet', 'high', { commandObserved: true });
      const adapter: RuntimeAdapter = {
        ...base,
        findWorkerById: (id, options) => {
          calls.push({ kind: 'find', timeoutMs: options?.timeoutMs }); ticks += 5;
          return base.findWorkerById(id, options);
        },
        observeComposerFamily: (id, options) => {
          calls.push({ kind: 'show', timeoutMs: options?.timeoutMs }); ticks += 5;
          return base.observeComposerFamily!(id, options);
        },
        readBoundedOutputAsync: async (input, options) => {
          calls.push({ kind: 'screen', timeoutMs: options?.timeoutMs }); ticks += 5;
          return base.readBoundedOutputAsync!(input, options);
        },
        liveness: (input, options) => {
          calls.push({ kind: 'liveness', timeoutMs: options?.timeoutMs, windowMs: input.observationWindowMs });
          ticks += 5; return base.liveness(input, options);
        },
      };
      const start = readyStart('task-1');
      const supervised: SupervisedWorkerStartResult = { ...start,
        assignment: { ...start.assignment!, issueNumber: 2842, role: 'orchestrator' },
        receipt: { ...start.receipt!, effects: [{ kind: 'worktree', action: 'reused', id: 'repo::exact-worktree' }] },
      };
      const result = await runSupervisedTaskLaunchAssistant({
        ...launchInput('manager'), env, issueNumber: 2842, existingTerminal: worker.identity.id,
      }, { ...deps({ adapter, supervised, onSupervised: () => { starts += 1; } }),
        now: () => 0, monotonicNow: () => ticks });
      expect(result.outcome).toBe('ready');
      expect(starts).toBe(1);
      expect(calls.filter((call) => call.kind === 'find')).toHaveLength(3);
      for (const call of calls) {
        expect(call.timeoutMs).toBeGreaterThan(0);
        if (call.kind === 'liveness') {
          expect(call.timeoutMs).toBeLessThanOrEqual(60_000);
          expect(call.windowMs).toBeLessThanOrEqual(30_000);
        } else expect(call.timeoutMs).toBeLessThanOrEqual(2_000);
      }
    });

    it.each([60_000, 60_001])('refuses final awaited Dispatch at %i ms with zero starts', async (late) => {
      let ticks = 0, dispatches = 0, starts = 0;
      const base = deps({ adapter: observedClaudeAdapter(command, 'Sonnet', 'high', { commandObserved: true }) });
      const result = await runSupervisedTaskLaunchAssistant({
        ...launchInput('manager'), env, issueNumber: 2842, existingTerminal: worker.identity.id,
      }, { ...base, now: () => 0, monotonicNow: () => ticks,
        observeDispatch: async () => {
          dispatches += 1;
          if (dispatches === 2) ticks = late;
          return { status: 'ok', value: { kind: 'absent' } };
        },
        runSupervisedStart: async (input) => { starts += 1; return readyStart(String(input.orcaArgs[1])); },
      });
      expect(dispatches).toBe(2);
      expect(result).toMatchObject({ outcome: 'continue', stage: 'dispatch_admission_final',
        observedCause: 'terminal_observation_deadline', nextAction: { kind: 'remediate_terminal' } });
      expect(starts).toBe(0);
    });

    it('forwards bounded outer fresh-spawn timeout and never starts after slow create/fallback', async () => {
      let ticks = 0, liveness = 0, starts = 0, spawns = 0, passedTimeout = 0;
      const base = observedClaudeAdapter(command, 'Sonnet', 'high', { commandObserved: true });
      const adapter: RuntimeAdapter = {
        ...base,
        spawnWorker: (_input, options) => {
          spawns += 1; passedTimeout = options?.timeoutMs ?? 0; ticks = 60_001;
          return { status: 'ok', value: worker };
        },
        liveness: (input, options) => { liveness += 1; return base.liveness(input, options); },
      };
      const result = await runSupervisedTaskLaunchAssistant({ ...launchInput('manager'), env, issueNumber: 2842 },
        { ...deps({ adapter, onSupervised: () => { starts += 1; } }), now: () => 0,
          monotonicNow: () => ticks });
      expect(result).toMatchObject({ outcome: 'continue', stage: 'terminal_prepare',
        observedCause: 'terminal_observation_deadline',
        evidence: { unverifiedSpawnReturn: { runtime: 'orca', id: worker.identity.id,
          generation: worker.identity.generation } },
      });
      expect(passedTimeout).toBe(60_000);
      expect(spawns).toBe(1);
      expect(liveness).toBe(0);
      expect(starts).toBe(0);
    });

    it.each([
      ['find', 1, 60_000], ['find', 2, 60_001], ['find', 3, 60_000],
      ['show', 1, 60_001], ['show', 2, 60_000],
      ['show', 3, 60_001], ['show', 4, 60_000],
      ['liveness', 1, 60_000], ['screen', 1, 60_001],
    ] as const)('refuses slow existing-native %s call #%i after %i ms without downstream start',
      async (kind, ordinal, late) => {
        let ticks = 0, starts = 0, spawns = 0, liveness = 0;
        const counts: Record<string, number> = {};
        const native = observedClaudeAdapter(command, 'Sonnet', 'high', { commandObserved: true });
        const slow = (operation: string) => {
          counts[operation] = (counts[operation] ?? 0) + 1;
          if (operation === kind && counts[operation] === ordinal) ticks = late;
        };
        const adapter: RuntimeAdapter = {
          ...native,
          findWorkerById: (id, options) => {
            const returned = native.findWorkerById(id, options);
            slow('find'); return returned;
          },
          observeComposerFamily: (id, options) => {
            const returned = native.observeComposerFamily!(id, options);
            slow('show'); return returned;
          },
          liveness: (input, options) => {
            liveness += 1;
            const returned = native.liveness(input, options);
            slow('liveness'); return returned;
          },
          readBoundedOutputAsync: async (input, options) => {
            const returned = await native.readBoundedOutputAsync!(input, options);
            slow('screen'); return returned;
          },
          spawnWorker: (input, options) => { spawns += 1; return native.spawnWorker(input, options); },
        };
        const result = await runSupervisedTaskLaunchAssistant({
          ...launchInput('manager'), env, issueNumber: 2842, existingTerminal: worker.identity.id,
        }, { ...deps({ adapter, onSupervised: () => { starts += 1; } }),
          now: () => 0, monotonicNow: () => ticks,
        });
        expect(counts[kind]).toBe(ordinal);
        expect(result).toMatchObject({
          outcome: 'continue', observedCause: 'terminal_observation_deadline',
          nextAction: { kind: 'remediate_terminal' },
        });
        expect(spawns).toBe(0);
        expect(starts).toBe(0);
        if (kind === 'find' && ordinal < 2 || kind === 'show' && ordinal < 3) {
          expect(liveness).toBe(0);
        }
      });

    it.each(['failed', 'unsupported'] as const)(
      'refuses fresh outer spawn %s result without a second spawn or liveness', async (status) => {
        let spawns = 0, starts = 0, liveness = 0;
        const native = observedClaudeAdapter(command, 'Sonnet', 'high', { commandObserved: true });
        const adapter: RuntimeAdapter = {
          ...native,
          spawnWorker: () => {
            spawns += 1;
            return { status, operation: 'spawn_worker', reason: 'synthetic-no-native-identity' };
          },
          liveness: (input, options) => { liveness += 1; return native.liveness(input, options); },
        };
        const result = await runSupervisedTaskLaunchAssistant({ ...launchInput('manager'), env, issueNumber: 2842 },
          deps({ adapter, onSupervised: () => { starts += 1; } }));
        expect(result).toMatchObject({ outcome: 'continue', stage: 'terminal_prepare',
          observedCause: `terminal_spawn_${status}`, nextAction: { kind: 'remediate_terminal' } });
        expect(spawns).toBe(1);
        expect(liveness).toBe(0);
        expect(starts).toBe(0);
      });

    it('limits frozen-clock read attempts to 121 and yields at least 500ms between failed reads', async () => {
      let reads = 0, gaps = 0;
      const native = observedClaudeAdapter(command, 'Sonnet', 'high', {
        commandObserved: true, hideFooter: true, onRead: () => { reads += 1; },
      });
      const result = await runSupervisedTaskLaunchAssistant({ ...launchInput('manager'), env, issueNumber: 2842 },
        { ...deps({ adapter: native }), now: () => 0, monotonicNow: () => 0,
          delay: async (ms) => { expect(ms).toBeGreaterThanOrEqual(500); gaps += 1; } });
      expect(result).toMatchObject({ outcome: 'continue', observedCause: 'executor_effort_channel_unavailable' });
      expect(reads).toBe(121);
      expect(gaps).toBe(120);
    });
  });

  describe('Issue #2842 existing terminal', () => {
    const sonnet = "claude --permission-mode bypassPermissions --model 'claude-sonnet-5-5' --effort 'high'";
    const env = claudeEnv('claude-sonnet-5-5', 'high');

    it('propagates parsed selected project for unprefixed Sonnet; one start, zero new terminals', async () => {
      const parsed = parseLaunchAssistantCli([
        '--project', 'orchestrator-pack', '--work-class', 'manager', '--run', 'run-1',
        '--task', 'task-1', '--issue-number', '2842', '--worktree', 'id:manager-worktree',
        '--existing-terminal', worker.identity.id,
      ], env, () => ({ projectId: 'orchestrator-pack', repository: 'chetwerikoff/orchestrator-pack',
        primaryRoot: '/tmp/primary', defaultBranch: 'main' } as ReturnType<typeof import('../lib/target-context.ts').resolveTargetContext>));
      expect(env.OPK_PROJECT_ID).toBeUndefined();
      expect(parsed.env?.OPK_PROJECT_ID).toBe('orchestrator-pack');
      let starts = 0, spawns = 0;
      let submitted: Parameters<LaunchDependencies['runSupervisedStart']>[0] | undefined;
      const native = observedClaudeAdapter(sonnet, 'Sonnet', 'high', {
        commandObserved: true, onSpawn: () => { spawns += 1; },
      });
      const original = readyStart('task-1');
      const supervised: SupervisedWorkerStartResult = { ...original,
        assignment: { ...original.assignment!, issueNumber: 2842, role: 'orchestrator' },
        receipt: { ...original.receipt!, effects: [{ kind: 'worktree', action: 'reused', id: 'repo::exact-worktree' }] },
      };
      const result = await runSupervisedTaskLaunchAssistant(parsed, {
        ...deps({ adapter: native }),
        runSupervisedStart: async (input) => { submitted = input; starts += 1; return supervised; },
      });
      expect(result.outcome).toBe('ready');
      expect(spawns).toBe(0);
      expect(starts).toBe(1);
      expect(submitted?.env?.OPK_PROJECT_ID).toBe('orchestrator-pack');
      expect(submitted?.projectId).toBe('orchestrator-pack');
      expect(submitted?.repository).toBe('chetwerikoff/orchestrator-pack');
      expect(submitted?.issueNumber).toBe(2842);
      expect(submitted?.orcaArgs).toEqual([
        '--task', 'task-1', '--terminal', worker.identity.id, '--worktree', 'id:manager-worktree',
      ]);
    });


    it('reads the stored Claude manager selection through parsed CLI and production dependencies', async () => {
      const root = mkdtempSync(join(tmpdir(), 'opk-2842-stored-cli-'));
      const config = join(root, 'cards');
      const cards = join(config, 'orchestrator-pack', 'projects');
      const storeDir = join(root, '.local', 'state', 'orchestrator-session');
      mkdirSync(cards, { recursive: true });
      mkdirSync(storeDir, { recursive: true });
      writeFileSync(join(storeDir, 'executor-profiles.env'), [
        'PACK_EXECUTOR_MANAGER_AGENT=claude',
        'PACK_EXECUTOR_MANAGER_MODEL=claude-sonnet-5-5',
        'PACK_EXECUTOR_MANAGER_EFFORT=high',
      ].join('\n'));
      writeFileSync(join(cards, 'orchestrator-pack.json'), JSON.stringify({
        projectId: 'orchestrator-pack', repository: 'chetwerikoff/orchestrator-pack',
        primaryRoot: process.cwd(), defaultBranch: 'main', orcaWorkspacePattern: '.*',
        orchestratorTitlePattern: '.*', browserGpt: { projectUrl: 'https://example.test/project' },
      }));
      const previousHome = process.env.HOME;
      const observed: Array<{ argv: string[]; env: NodeJS.ProcessEnv }> = [];
      const mock = vi.spyOn(subprocess, 'runProcess').mockImplementation(async (options) => {
        observed.push({ argv: [options.command, ...(options.args ?? [])], env: { ...options.env } });
        return { outcome: 'exit', ok: true, exitCode: 0, signal: null,
          stdout: options.command === 'claude' ? nativeHelp : '',
          stderr: '', timedOut: false, cancelled: false };
      });
      try {
        process.env.HOME = root;
        expect(executorProfileStorePath()).toBe(join(storeDir, 'executor-profiles.env'));
        const cliArgs = [
          '--project', 'orchestrator-pack', '--work-class', 'manager', '--run', 'run-1',
          '--task', 'task-1', '--issue-number', '2842', '--worktree', 'id:manager-worktree',
          '--existing-terminal', worker.identity.id,
        ];
        const baseEnv: NodeJS.ProcessEnv = { XDG_CONFIG_HOME: config, ORCA_TERMINAL_HANDLE: 'coordinator-pane' };
        for (const [ambient, model, effort] of [
          [baseEnv, 'claude-sonnet-5-5', 'high'],
          [{ ...baseEnv, PACK_EXECUTOR_MANAGER_AGENT: 'claude',
            PACK_EXECUTOR_MANAGER_MODEL: 'claude-opus-5-5',
            PACK_EXECUTOR_MANAGER_EFFORT: 'medium' }, 'claude-opus-5-5', 'medium'],
        ] as const) {
          const parsed = parseLaunchAssistantCli(cliArgs, ambient);
          expect(parsed.env?.OPK_PROJECT_ID).toBe('orchestrator-pack');
          if (model === 'claude-sonnet-5-5') {
            expect(parsed.env?.PACK_EXECUTOR_MANAGER_AGENT).toBeUndefined();
          }
          const production = await createProductionLaunchDependencies(parsed);
          const before = observed.length;
          const selected = await production.resolveProfile('manager', parsed.env ?? {}, 'exact_terminal_worktree');
          expect(selected).toMatchObject({ status: 'ok', value: {
            family: 'claude', model, effort, route: 'exact_terminal_worktree',
          } });
          const calls = observed.slice(before);
          expect(calls).toHaveLength(2);
          expect(calls[0]?.argv).toEqual(['claude', '--help']);
          expect(calls[1]?.argv[0]).toBe(process.execPath);
          for (const call of calls) {
            expect(call.env.OPK_PROJECT_ID).toBe('orchestrator-pack');
            expect(call.env.PACK_EXECUTOR_MANAGER_AGENT).toBe('claude');
            expect(call.env.PACK_EXECUTOR_MANAGER_MODEL).toBe(model);
            expect(call.env.PACK_EXECUTOR_MANAGER_EFFORT).toBe(effort);
          }
        }
      } finally {
        mock.mockRestore();
        if (previousHome === undefined) delete process.env.HOME;
        else process.env.HOME = previousHome;
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('passes selected project to production assistant-owned child environment without ambient selection', async () => {
      const root = mkdtempSync(join(tmpdir(), 'opk-2842-prod-project-'));
      const cards = join(root, 'orchestrator-pack', 'projects');
      mkdirSync(cards, { recursive: true });
      writeFileSync(join(cards, 'orchestrator-pack.json'), JSON.stringify({
        projectId: 'orchestrator-pack', repository: 'chetwerikoff/orchestrator-pack',
        primaryRoot: process.cwd(), defaultBranch: 'main', orcaWorkspacePattern: '.*',
        orchestratorTitlePattern: '.*', browserGpt: { projectUrl: 'https://example.test/project' },
      }));
      const ambient = { ...env, XDG_CONFIG_HOME: root, ORCA_TERMINAL_HANDLE: 'coordinator-pane' };
      delete ambient.OPK_PROJECT_ID;
      const observed: Array<{ argv: string[]; project?: string }> = [];
      const mock = vi.spyOn(subprocess, 'runProcess').mockImplementation(async (options) => {
        observed.push({ argv: [options.command, ...(options.args ?? [])],
          project: options.env?.OPK_PROJECT_ID });
        return { outcome: 'exit', ok: true, exitCode: 0, signal: null,
          stdout: JSON.stringify({ ok: true, result: { run: {
            id: 'run-1', coordinator_handle: 'coordinator-pane',
          } } }), stderr: '', timedOut: false, cancelled: false };
      });
      try {
        const parsed = parseLaunchAssistantCli([
          '--project', 'orchestrator-pack', '--work-class', 'manager', '--run', 'run-1',
          '--task', 'task-1', '--issue-number', '2842',
          '--worktree', 'id:manager-worktree', '--existing-terminal', worker.identity.id,
        ], ambient);
        const production = await createProductionLaunchDependencies(parsed);
        const result = await production.observeManagerRun('run-1');
        expect(result).toMatchObject({ status: 'ok', value: { runId: 'run-1' } });
        expect(observed).toEqual([{ argv: [
          'orca', 'orchestration', 'run-show', '--id', 'run-1', '--full', '--json',
        ], project: 'orchestrator-pack' }]);
      } finally {
        mock.mockRestore();
        rmSync(root, { recursive: true, force: true });
      }
    });

    it('refuses commandless existing terminal without liveness or start', async () => {
      let starts = 0;
      const result = await runSupervisedTaskLaunchAssistant({
        ...launchInput('manager'), env, issueNumber: 2842, existingTerminal: worker.identity.id,
      }, deps({ adapter: observedClaudeAdapter(sonnet, 'Sonnet', 'high'),
        onSupervised: () => { starts += 1; } }));
      expect(result).toMatchObject({ outcome: 'continue', stage: 'worktree_prepare',
        observedCause: 'existing_terminal_project_unverified' });
      expect(starts).toBe(0);
    });

    it('reproduces real task-adapter old-title internal recovery, then refuses same commandless shape', async () => {
      const root = mkdtempSync(join(tmpdir(), 'opk-2842-recovered-title-'));
      const title = 'opk-manager-task-1';
      const terminal = { handle: worker.identity.id, incarnationId: worker.identity.generation,
        worktreePath: worker.workspacePath, title, status: 'running' as const,
        agentIdentity: 'claude', command: '' };
      const terminals: typeof terminal[] = [];
      let creates = 0;
      const runJson = vi.fn((argv: readonly string[]): OrcaJsonResponse => {
        const operation = String(argv[0] ?? '') + ' ' + String(argv[1] ?? '');
        if (operation === 'terminal create') {
          creates += 1; terminals.push(terminal); return { ok: true, result: { terminal } };
        }
        if (operation === 'terminal list') {
          return { ok: true, result: { totalCount: terminals.length, truncated: false, terminals } };
        }
        if (operation === 'terminal show') {
          const found = terminals.find((row) => row.handle === argv[argv.indexOf('--terminal') + 1]);
          return found ? { ok: true, result: { terminal: found } }
            : { ok: false, error: { code: 'not_found', message: 'missing' } };
        }
        return { ok: false, error: { code: 'unexpected_operation', message: operation } };
      });
      try {
        const state = { OPK_WAKE_SUPERVISOR_STATE_DIR: root };
        const first = new OrcaTaskRuntimeAdapter({ runJson: runJson as never, env: state });
        expect(first.spawnWorker({ title, command: sonnet, workspace: worker.workspacePath }).status).toBe('ok');
        const second = new OrcaTaskRuntimeAdapter({ runJson: runJson as never, env: state });
        const reused = second.spawnWorker({ title,
          command: "claude --permission-mode bypassPermissions --model 'claude-opus-5-5' --effort 'medium'", workspace: worker.workspacePath });
        expect(reused).toMatchObject({ status: 'ok', value: { identity: worker.identity, provenance: 'internal' } });
        expect(creates).toBe(1);
        if (reused.status !== 'ok') throw Error('recovery unavailable');
        const observed = second.observeComposerFamily?.(reused.value.identity);
        expect(observed).toMatchObject({ status: 'known', agentIdentity: 'claude', command: '' });
        const native = observedClaudeAdapter(sonnet, 'Sonnet', 'high');
        let liveness = 0, starts = 0;
        const assistantAdapter: RuntimeAdapter = {
          ...native, spawnWorker: () => reused, observeComposerFamily: () => observed!,
          liveness: (input, options) => { liveness += 1; return native.liveness(input, options); },
        };
        // The real persisted-title adapter and assistant paths share the exact
        // observable identity/empty command; these remain separate harness seams.
        const result = await runSupervisedTaskLaunchAssistant({ ...launchInput('manager'), env, issueNumber: 2842 },
          deps({ adapter: assistantAdapter, onSupervised: () => { starts += 1; } }));
        expect(result).toMatchObject({ outcome: 'continue', stage: 'terminal_prepare' });
        expect(liveness).toBe(0);
        expect(starts).toBe(0);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

    it('reads fixture cases as synthetic rather than claimed native incident captures', () => {
      const fixture = JSON.parse(readFileSync(fileURLToPath(new URL('./fixtures/claude-terminal-prepare-pane-cases.json', import.meta.url)), 'utf8')) as {
        source: string; cases: Array<{ source: string; expected: string }>;
      };
      expect(fixture.source).toBe('synthetic');
      expect(fixture.cases.length).toBeGreaterThanOrEqual(10);
      expect(fixture.cases.every((row) => row.source === 'synthetic')).toBe(true);
      expect(fixture.cases.some((row) => row.expected === 'ready')).toBe(true);
      expect(fixture.cases.some((row) => row.expected === 'continue')).toBe(true);
    });
  });
});

// ---------------------------------------------------------------------------
// Issue #2732 (B5): manager-only pre-push guard, real disposable Git fixtures.
// ---------------------------------------------------------------------------

const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1',
  GIT_AUTHOR_NAME: 'fixture', GIT_AUTHOR_EMAIL: 'fixture@example.test',
  GIT_COMMITTER_NAME: 'fixture', GIT_COMMITTER_EMAIL: 'fixture@example.test',
};
const ZERO = '0'.repeat(40);
const TS_BEFORE = 'export function add(a: number,b: number) {\nreturn a+b;\n}\n';
const TS_AFTER = 'export function add(a: number, b: number) {\n  return a + b;\n}\n';
const TS_SUBSTANTIVE = 'export function add(a: number, b: number) {\n  return a + b + 1;\n}\n';

function git(cwd: string, ...args: string[]): string {
  const result = runProcessSync({ command: 'git', args, cwd, env: GIT_ENV });
  if (!result.ok) throw new Error(`git ${args.join(' ')} failed: ${result.stderr}${result.error ?? ''}`);
  return result.stdout.trim();
}

let toolPath = '';

function gitEnv(): NodeJS.ProcessEnv {
  return toolPath ? { ...GIT_ENV, PATH: `${toolPath}:${GIT_ENV.PATH ?? ''}` } : GIT_ENV;
}

function gitTry(cwd: string, ...args: string[]): { status: number; out: string } {
  const result = runProcessSync({ command: 'git', args, cwd, env: gitEnv() });
  return { status: result.exitCode ?? 1, out: `${result.stdout}${result.stderr}` };
}

function write(dir: string, path: string, content: string): void {
  mkdirSync(join(dir, path, '..'), { recursive: true });
  writeFileSync(join(dir, path), content);
}

function commit(dir: string, message: string, extra: string[] = []): string {
  git(dir, 'add', '-A');
  git(dir, 'commit', '-q', '-m', message, ...extra);
  return git(dir, 'rev-parse', 'HEAD');
}

interface PushWorld {
  readonly base: string;
  readonly bare: string;
  readonly primary: string;
  readonly manager: string;
  readonly seed: string;
}

function installGuard(world: Pick<PushWorld, 'manager'>, seed?: string) {
  return installManagerPushGuard({
    worktreePath: world.manager, defaultBranch: 'trunk', endpointMatchesRepository: () => true,
    ...(seed ? { placementSeedOid: seed } : {}),
  });
}

function pushWorld(options: { prePush?: string; preCommit?: string; hooksPath?: string; install?: boolean | 'unseeded'; python?: boolean | { pyproject: string; uvLock: string; legacy: string } } = {}): PushWorld {
  const base = mkdtempSync(join(tmpdir(), 'opk-b5-'));
  const bare = join(base, 'remote.git');
  const primary = join(base, 'primary');
  const manager = join(base, 'manager');
  git(base, 'init', '-q', '--bare', '-b', 'trunk', bare);
  git(base, 'init', '-q', '-b', 'trunk', primary);
  write(primary, 'src/app.ts', TS_BEFORE);
  write(primary, 'src/util.ts', 'export const one = 1;\nexport const two = 2;\n');
  write(primary, 'src/asi.ts', 'export function f() {\n  return\n  1;\n}\n');
  write(primary, 'src/tpl.ts', 'export const t = `a  b`;\n');
  write(primary, 'src/view.tsx', 'export const v = <p>x  y</p>;\n');
  write(primary, 'tool.py', 'def f():\n    return 1\n');
  write(primary, 'README.md', 'readme\n');
  if (options.python) {
    const real = typeof options.python === 'object' ? options.python : null;
    write(primary, 'pyproject.toml', real?.pyproject ?? '[tool.ruff]\nline-length = 88\n');
    write(primary, 'uv.lock', real?.uvLock ?? '[[package]]\nname = "ruff"\nversion = "0.5.0"\n');
    write(primary, 'legacy.py', real?.legacy ?? 'x = 1  \nif x == None:\n    pass\n');
  }
  git(primary, 'remote', 'add', 'origin', bare);
  commit(primary, 'initial');
  git(primary, 'push', '-q', 'origin', 'trunk');
  git(primary, 'fetch', '-q', 'origin');
  for (const [name, body] of [['pre-push', options.prePush], ['pre-commit', options.preCommit]] as const) {
    if (!body) continue;
    const dir = options.hooksPath ? join(manager, options.hooksPath) : join(primary, '.git', 'hooks');
    if (!options.hooksPath) { writeFileSync(join(dir, name), body); chmodSync(join(dir, name), 0o755); }
  }
  git(primary, 'worktree', 'add', '-q', '--no-track', '-b', 'mgr', manager, 'origin/trunk');
  if (options.hooksPath) {
    git(primary, 'config', 'core.hooksPath', options.hooksPath);
    for (const [name, body] of [['pre-push', options.prePush], ['pre-commit', options.preCommit]] as const) {
      if (!body) continue;
      mkdirSync(join(manager, options.hooksPath), { recursive: true });
      writeFileSync(join(manager, options.hooksPath, name), body);
      chmodSync(join(manager, options.hooksPath, name), 0o755);
    }
  }
  const seed = git(primary, 'rev-parse', 'origin/trunk');
  const world = { base, bare, primary, manager, seed };
  if (options.install !== false) expect(installGuard(world, options.install === 'unseeded' ? undefined : seed).ok).toBe(true);
  return world;
}

function otherClone(world: PushWorld): string {
  const dir = join(world.base, `other-${randomUUID().slice(0, 6)}`);
  git(world.base, 'clone', '-q', world.bare, dir);
  return dir;
}

function remoteRef(world: PushWorld, ref: string, bare = world.bare): string {
  const result = gitTry(bare, 'rev-parse', '--verify', '--quiet', ref);
  return result.status === 0 ? result.out.trim() : '';
}

function managerOn(world: PushWorld, branch: string, from: string): void {
  git(world.manager, 'checkout', '-q', '-B', branch, from);
}

function hookStub(world: PushWorld): string {
  return join(git(world.manager, 'rev-parse', '--absolute-git-dir'), 'opk-manager-push-guard', 'hooks', 'pre-push');
}

function runHook(world: PushWorld, url: string, line: string) {
  const result = runProcessSync({ command: hookStub(world), args: ['origin', url], cwd: world.manager, env: gitEnv(), input: `${line}\n` });
  return { status: result.exitCode ?? 1, out: `${result.stdout}${result.stderr}`, stdout: result.stdout, stderr: result.stderr };
}

function withWorld(options: Parameters<typeof pushWorld>[0], body: (world: PushWorld) => void | Promise<void>): () => Promise<void> {
  return async () => {
    const world = pushWorld(options);
    try { await body(world); } finally { rmSync(world.base, { recursive: true, force: true }); }
  };
}

describe('Issue #2754 AC5 production dirty manager restore (read-only Git)', () => {
  it.each([
    { label: 'same manager Task', taskKind: 'manager', mode: 'same-task' },
    { label: 'new manager Task', taskKind: 'manager', mode: 'new-task' },
    { label: 'same worker Task', taskKind: 'worker', mode: 'same-task' },
    { label: 'new worker Task', taskKind: 'worker', mode: 'new-task' },
  ] as const)(
    'preserves branch, HEAD, tracked and untracked bytes for $label',
    (scenario) => withWorld({ install: false }, async (world) => {
      const tracked = join(world.manager, 'src', 'app.ts');
      const untracked = join(world.manager, 'operator-recovery.diff');
      writeFileSync(tracked, TS_BEFORE + '// preserved operator edit\n');
      writeFileSync(untracked, 'operator-only untracked bytes\n');
      const before = {
        head: git(world.manager, 'rev-parse', 'HEAD'),
        branch: git(world.manager, 'symbolic-ref', '--quiet', '--short', 'HEAD'),
        status: git(world.manager, 'status', '--porcelain=v1', '--untracked-files=all'),
        tracked: readFileSync(tracked),
        untracked: readFileSync(untracked),
      };
      const prior: WorkerAssignment = {
        schema: 'orchestrator-pack/worker-assignment/v1',
        projectId: 'orchestrator-pack', repository: 'chetwerikoff/orchestrator-pack',
        issueNumber: 2754, taskId: 'task-old', assignmentId: 'prior-2754',
        generation: 1, kind: 'local', provider: 'orca', bindingKey: 'dispatch-old',
        role: scenario.taskKind === 'manager' ? 'orchestrator' : 'worker',
        createdAtUtc: '2026-11-02T00:00:00.000Z',
      };
      const currentTask = scenario.mode === 'same-task' ? 'task-old' : 'task-new';
      const worktreeId = 'repo::manager';
      const calls: string[][] = [];
      const execute = async (
        args: readonly string[], _timeoutMs?: number, _env?: Readonly<NodeJS.ProcessEnv>, cwd?: string,
      ) => {
        calls.push([...args]);
        if (args[0] === 'orca') {
          const operation = args.slice(1, 3).join(' ');
          let result: Record<string, unknown>;
          if (operation === 'worktree show') {
            result = { worktree: { id: worktreeId, path: world.manager } };
          } else if (operation === 'orchestration task-list') {
            result = { runId: 'run-1', tasks: [{ id: currentTask }] };
          } else if (operation === 'orchestration dispatch-show') {
            result = { dispatch: { id: 'dispatch-old', status: 'failed' } };
          } else if (operation === 'orchestration worker-show') {
            result = {
              dispatch: { id: 'dispatch-old', status: 'failed' },
              worker: { agent_terminal_handle: 'old-handle', worktree_id: worktreeId },
              observation: { exactWorker: false, status: 'missing' }, terminal: null,
              terminalResource: {
                terminalHandle: 'old-handle', worktreeId,
                originDispatchId: 'dispatch-old', ownerDispatchId: 'dispatch-old',
              },
            };
          } else {
            return { ok: false, stdout: '', stderr: 'unexpected synthetic Orca call: ' + operation };
          }
          return { ok: true, stdout: okEnvelope(result), stderr: '' };
        }
        if (args[0] === 'git' && args[1] === 'remote' && args[2] === 'get-url') {
          return { ok: true, stdout: 'git@github.com:chetwerikoff/orchestrator-pack.git\n', stderr: '' };
        }
        const result = runProcessSync({
          command: args[0]!, args: args.slice(1), cwd: cwd ?? world.manager, env: GIT_ENV,
        });
        return { ok: result.ok, stdout: result.stdout, stderr: result.stderr };
      };
      const prepared = await prepareWorktreeWithOrca({
        repository: 'chetwerikoff/orchestrator-pack', issueNumber: 2754,
        taskId: currentTask, managerRefresh: scenario.taskKind === 'manager',
        ...(scenario.taskKind === 'manager' ? { managerTaskRunId: 'run-1', defaultBranch: 'trunk' } : {}),
        worktreeSelector: 'id:' + worktreeId, reuseAssignment: prior,
      }, execute);
      expect(prepared).toMatchObject({
        status: 'ok',
        value: { id: worktreeId, path: world.manager, setupWitness: 'proven_reuse' },
        evidence: { previousDispatchId: 'dispatch-old', reuse: 'dirty_preserved' },
      });
      expect(git(world.manager, 'rev-parse', 'HEAD')).toBe(before.head);
      expect(git(world.manager, 'symbolic-ref', '--quiet', '--short', 'HEAD')).toBe(before.branch);
      expect(git(world.manager, 'status', '--porcelain=v1', '--untracked-files=all')).toBe(before.status);
      expect(readFileSync(tracked)).toEqual(before.tracked);
      expect(readFileSync(untracked)).toEqual(before.untracked);
      expect(calls.some((args) => args[0] === 'git' &&
        (['checkout', 'fetch', 'merge', 'reset', 'stash', 'clean'].includes(args[1]!)
          || (args[1] === 'worktree' && args[2] !== 'list')))).toBe(false);
      expect(calls.some((args) => args[0] === 'orca' &&
        ['worker-start', 'terminal', 'dispatch-start'].includes(args[2]!))).toBe(false);
    })(),
  );
});

describe('Issue #2754 AC11-AC12 pinned OpenCode task and smoke policy', () => {
  it('uses the same selected binary for task/smoke probes and actual spawn overlay', () => {
    const binary = FIXTURE_OPENCODE_BIN;
    const descriptor = EXECUTOR_FAMILY_DESCRIPTORS.opencode;
    for (const selected of [
      { surface: 'task' as const, names: profileNamesForTask('t2') },
      { surface: 'smoke' as const, names: profileNamesForSmoke('routine') },
      { surface: 'smoke' as const, names: profileNamesForSmoke('complex') },
    ]) {
      const resolved = resolveSemanticExecutorProfile({
        surface: selected.surface, names: selected.names,
        env: {
          [selected.names[0]]: 'opencode', [selected.names[1]]: 'fixture-opencode-model',
          [selected.names[2]]: 'fixture-opencode-effort', PACK_EXECUTOR_OPENCODE_BIN: binary,
        },
      });
      expect(resolved.ok).toBe(true);
      if (!resolved.ok) continue;
      expect(resolved.profile.opencodeExecutable).toBe(binary);
      expect(pinnedProbeCommand(resolved.profile, descriptor.catalogCommand)).toEqual([binary, 'models']);
      const probes = selected.surface === 'task'
        ? descriptor.capabilityProbeCommands : descriptor.smokeCapabilityProbeCommands;
      for (const argv of probes) expect(pinnedProbeCommand(resolved.profile, argv)[0]).toBe(binary);
      const invocation = buildExecutorCommand(resolved.profile);
      expect(invocation.executable).toBe(binary);
      expect(invocation.command).toContain(' ' + binary + ' --hostname 127.0.0.1');
      expect(openCodeLaunchHasFleetBrowserDenies(invocation)).toBe(true);
      expect(openCodeLaunchHasFleetBrowserDenies({
        ...invocation, executable: '/tmp/other/opencode',
      })).toBe(false);
    }
  });

  it('retains inherited Bash grants and denies common launcher-containing commands', () => {
    const inherited = {
      bash: { '*': 'allow', 'git *': 'allow', codex: 'allow', 'codex *': 'allow',
        'agent-launch': 'allow', 'agent-launch *': 'allow' },
      codex: 'allow', 'agent-launch': 'allow', skill: 'allow', read: 'allow',
    };
    const overlay = buildOpenCodeAgentOverlay({
      executable: FIXTURE_OPENCODE_BIN, agentName: 'pack-opk-2754',
      model: 'fixture-opencode-model', effort: 'fixture-opencode-effort',
      baseline: { name: 'build', mode: 'primary', permission: inherited },
    });
    const config = JSON.parse(overlay.inlineConfigJson ?? '{}') as {
      permission: unknown; agent: Record<string, { permission: unknown }>;
    };
    expect(openCodeLaunchHasFleetBrowserDenies(overlay)).toBe(true);
    for (const permission of [
      config.permission, config.agent['pack-opk-2754']?.permission,
      config.agent.general?.permission, config.agent.explore?.permission,
    ]) {
      expect(openCodeFleetBrowserDenyRulesAreTerminal(permission)).toBe(true);
    }
    const selected = config.agent['pack-opk-2754']!.permission as {
      bash: Record<string, string>; codex: Record<string, string>;
      'agent-launch': Record<string, string>; skill: Record<string, string>;
    };
    expect(selected.bash['*']).toBe('allow');
    expect(selected.bash['git *']).toBe('allow');
    expect(selected.bash.codex).toBe('deny');
    expect(selected.bash['codex *']).toBe('deny');
    expect(selected.bash['agent-launch']).toBe('deny');
    expect(selected.bash['agent-launch *']).toBe('deny');
    expect(selected.bash['*codex*']).toBe('deny');
    expect(selected.bash['*agent-launch*']).toBe('deny');
    expect(selected.bash['*/bsk*']).toBe('deny');
    const bashAction = (command: string) => Object.entries(selected.bash)
      .filter(([pattern]) => new RegExp('^' + pattern.replaceAll('.', '\\.').replaceAll('*', '.*')
        .replaceAll('?', '.') + '$', 'u').test(command)).at(-1)?.[1];
    expect(bashAction('git status')).toBe('allow');
    for (const command of [
      'env -i codex exec', "sh -c 'codex exec dangerous'", '/usr/local/bin/codex exec',
      'env -i agent-launch --help', "sh -c 'agent-launch dangerous'", '/usr/local/bin/agent-launch dangerous',
    ]) expect(bashAction(command), command).toBe('deny');
    expect(selected.codex['*']).toBe('deny');
    expect(selected['agent-launch']['*']).toBe('deny');
    expect(selected.skill['browser-skill']).toBe('deny');
  });
});

describe('Issue #2754 AC7 same-second distinct-worktree B5 snapshot race', () => {
  it('both managers observe pre-install siblings before either writes; retain each own hook', withWorld({
    install: false, prePush: '#!/bin/sh\necho original-hook >&2\nexit 0\n',
    preCommit: '#!/bin/sh\necho original-precommit >&2\nexit 0\n',
  }, async (world) => {
    const second = join(world.base, 'manager-second');
    git(world.primary, 'worktree', 'add', '-q', '-b', 'manager-second', second, 'origin/trunk');
    // Start with the shared extension OFF: both installers must tolerate
    // independently activated sibling config.worktree and keep original hooks.
    expect(gitTry(world.primary, 'config', '--get', 'extensions.worktreeConfig').status).not.toBe(0);
    const signal = new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT * 2);
    const view = new Int32Array(signal);
    const moduleUrl = new URL('./manager-push-guard.ts', import.meta.url).href;
    const script = `
      const { parentPort, workerData } = require('node:worker_threads');
      (async () => {
        const { installManagerPushGuard } = await import(workerData.moduleUrl);
        const shared = new Int32Array(workerData.signal);
        const value = installManagerPushGuard({
          worktreePath: workerData.path, defaultBranch: 'trunk',
          placementSeedOid: workerData.seed, endpointMatchesRepository: () => true,
          afterSiblingSnapshot: () => {
            Atomics.add(shared, 0, 1);
            parentPort.postMessage({ type: 'snapshot' });
            const deadline = Date.now() + 15000;
            while (Atomics.load(shared, 1) === 0 && Date.now() < deadline) {
              Atomics.wait(shared, 1, 0, 200);
            }
            if (Atomics.load(shared, 1) === 0) throw new Error('sibling snapshot barrier expired');
          },
        });
        parentPort.postMessage({ type: 'result', value });
      })().catch((error) => parentPort.postMessage({ type: 'error', message: String(error) }));
    `;
    const workers = [world.manager, second].map((path) => new Worker(script, {
      eval: true, execArgv: ['--experimental-strip-types'],
      workerData: { path, seed: world.seed, signal, moduleUrl },
    }));
    try {
      const results = await Promise.all(workers.map((target) => new Promise<{
        readonly ok: boolean; readonly cause?: string;
      }>((resolveResult, reject) => {
        target.on('message', (message: { type: string; value?: { ok: boolean; cause?: string }; message?: string }) => {
          if (message.type === 'snapshot') {
            if (Atomics.load(view, 0) === 2) {
              Atomics.store(view, 1, 1);
              Atomics.notify(view, 1, 2);
            }
          } else if (message.type === 'result' && message.value) resolveResult(message.value);
          else if (message.type === 'error') reject(new Error(message.message ?? 'worker error'));
        });
        target.on('error', reject);
        target.on('exit', (code) => {
          if (code !== 0) reject(new Error('B5 snapshot worker exited: ' + code));
        });
      })));
      expect(Atomics.load(view, 0)).toBe(2);
      expect(results).toEqual([{ ok: true, evidence: expect.any(Object) },
        { ok: true, evidence: expect.any(Object) }]);
      const firstHooks = git(world.manager, 'config', '--worktree', '--get', 'core.hooksPath');
      const secondHooks = git(second, 'config', '--worktree', '--get', 'core.hooksPath');
      expect(firstHooks).not.toBe(secondHooks);
      expect(firstHooks).toBe(join(git(world.manager, 'rev-parse', '--absolute-git-dir'), 'opk-manager-push-guard', 'hooks'));
      expect(secondHooks).toBe(join(git(second, 'rev-parse', '--absolute-git-dir'), 'opk-manager-push-guard', 'hooks'));
      expect(existsSync(join(firstHooks, 'pre-push'))).toBe(true);
      expect(existsSync(join(secondHooks, 'pre-push'))).toBe(true);
      expect(git(world.primary, 'config', '--get', 'extensions.worktreeConfig')).toBe('true');
      expect(gitTry(world.primary, 'config', '--get', 'core.hooksPath').status).not.toBe(0);
      const firstCommit = gitTry(world.manager, 'commit', '--allow-empty', '-m', 'manager-one-hook');
      const secondCommit = gitTry(second, 'commit', '--allow-empty', '-m', 'manager-two-hook');
      expect(firstCommit.status, firstCommit.out).toBe(0);
      expect(secondCommit.status, secondCommit.out).toBe(0);
      expect(firstCommit.out).toContain('original-precommit');
      expect(secondCommit.out).toContain('original-precommit');
      // A failed reinstall must roll back this worktree alone, not deactivate
      // the sibling or its shared extensions.worktreeConfig.
      const rollback = installManagerPushGuard({
        worktreePath: world.manager, defaultBranch: 'wrong-default',
        endpointMatchesRepository: () => true,
      });
      expect(rollback).toMatchObject({ ok: false, cause: 'manager_push_guard_default_branch_changed' });
      expect(git(world.manager, 'config', '--worktree', '--get', 'core.hooksPath')).toBe(firstHooks);
      expect(git(second, 'config', '--worktree', '--get', 'core.hooksPath')).toBe(secondHooks);
      expect(git(world.primary, 'config', '--get', 'extensions.worktreeConfig')).toBe('true');
    } finally {
      Atomics.store(view, 1, 1);
      Atomics.notify(view, 1, 2);
      await Promise.all(workers.map((worker) => worker.terminate()));
    }
  }), 45_000);
});

describe('Issue #2732 manager-only pre-push guard installation', () => {
  it('selects the guard for the manager worktree only and keeps primary/worker hooks and pushes', withWorld({
    prePush: '#!/bin/sh\necho "$@" > "$(dirname "$0")/../hook-ran"\nexit 0\n',
  }, (world) => {
    const worker = join(world.base, 'worker');
    git(world.primary, 'worktree', 'add', '-q', '--no-track', '-b', 'wrk', worker, 'origin/trunk');
    const guardDir = join(git(world.manager, 'rev-parse', '--absolute-git-dir'), 'opk-manager-push-guard', 'hooks');
    expect(git(world.manager, 'config', '--worktree', '--get', 'core.hooksPath')).toBe(guardDir);
    expect(gitTry(world.primary, 'config', '--get', 'core.hooksPath').status).not.toBe(0);
    expect(gitTry(worker, 'config', '--get', 'core.hooksPath').status).not.toBe(0);
    expect(git(worker, 'rev-parse', '--git-path', 'hooks')).not.toContain('opk-manager-push-guard');
    expect(git(world.manager, 'config', '--worktree', '--get', 'opkManagerPushGuard.seedOid')).toBe(world.seed);
    expect(git(world.manager, 'config', '--worktree', '--get', 'opkManagerPushGuard.seedEndpoint')).toBe(realpathSync(world.bare));
    expect(git(world.manager, 'config', '--worktree', '--get', 'opkManagerPushGuard.defaultBranch')).toBe('trunk');
    for (const root of [world.primary, worker, world.manager]) expect(git(root, 'rev-parse', '--show-toplevel')).toBeTruthy();
    // A legitimate worker push still runs only the common hook, never B5.
    write(worker, 'src/util.ts', 'export const one = 1;\nexport const two = 22;\n');
    commit(worker, 'worker edit');
    const pushed = gitTry(worker, 'push', 'origin', 'HEAD:refs/heads/worker-feature');
    expect(pushed.status).toBe(0);
    expect(pushed.out).not.toContain('manager-push-guard');
    expect(existsSync(join(world.primary, '.git', 'hook-ran'))).toBe(true);
  }));

  it('delegates inherited pre-push and pre-commit with original argv/stdin and survives reinstall', withWorld({
    prePush: '#!/bin/sh\necho "$@" > "$(dirname "$0")/../orig-args"\ncat > "$(dirname "$0")/../orig-stdin"\nexit 0\n',
    preCommit: '#!/bin/sh\necho ran > "$(dirname "$0")/../orig-precommit"\n',
  }, (world) => {
    const head = commit(world.manager, 'no content', ['--allow-empty']);
    expect(existsSync(join(world.primary, '.git', 'orig-precommit'))).toBe(true);
    expect(gitTry(world.manager, 'push', 'origin', 'HEAD:refs/heads/feat').status).toBe(0);
    expect(remoteRef(world, 'refs/heads/feat')).toBe(head);
    expect(readFileSync(join(world.primary, '.git', 'orig-args'), 'utf8').trim()).toBe(`origin ${world.bare}`);
    expect(readFileSync(join(world.primary, '.git', 'orig-stdin'), 'utf8')).toBe(`HEAD ${head} refs/heads/feat ${ZERO}\n`);
    // Reinstall keeps the recorded original and the immutable seed, never today's HEAD.
    expect(installGuard(world, head).ok).toBe(true);
    expect(git(world.manager, 'config', '--worktree', '--get', 'opkManagerPushGuard.seedOid')).toBe(world.seed);
    const second = commit(world.manager, 'second', ['--allow-empty']);
    expect(gitTry(world.manager, 'push', 'origin', 'HEAD:refs/heads/feat').status).toBe(0);
    expect(remoteRef(world, 'refs/heads/feat')).toBe(second);
  }));

  it('lets an inherited pre-push veto B5-legal content without relabeling it', withWorld({
    prePush: '#!/bin/sh\necho INHERITED-VERIFIER-REFUSAL >&2\nexit 7\n',
  }, (world) => {
    commit(world.manager, 'no content', ['--allow-empty']);
    const pushed = gitTry(world.manager, 'push', 'origin', 'HEAD:refs/heads/feat');
    expect(pushed.status).not.toBe(0);
    expect(pushed.out).toContain('INHERITED-VERIFIER-REFUSAL');
    expect(pushed.out).not.toMatch(/AC[234]/u);
    expect(remoteRef(world, 'refs/heads/feat')).toBe('');
  }));

  it('resolves a relative original core.hooksPath at the manager worktree root', withWorld({
    hooksPath: '.githooks',
    prePush: '#!/bin/sh\necho manager-root-hook > ran-marker\nexit 0\n',
  }, (world) => {
    git(world.manager, 'commit', '-q', '--allow-empty', '-m', 'no content');
    const relPush = gitTry(world.manager, 'push', 'origin', 'HEAD:refs/heads/feat');
    expect(relPush.status, relPush.out).toBe(0);
    expect(readFileSync(join(world.manager, 'ran-marker'), 'utf8').trim()).toBe('manager-root-hook');
    expect(existsSync(join(world.primary, 'ran-marker'))).toBe(false);
  }));

  it('refuses unsafe shared config with a repair step and changes nothing', withWorld({ install: false }, (world) => {
    git(world.primary, 'config', 'core.bare', 'true');
    const result = installGuard(world, world.seed);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.cause).toBe('manager_push_guard_shared_config_unsafe');
      expect(result.note).toContain('core.bare');
    }
    expect(gitTry(world.primary, 'config', '--get', 'extensions.worktreeConfig').out.trim()).toBe('');
    expect(gitTry(world.manager, 'config', '--worktree', '--get', 'core.hooksPath').status).not.toBe(0);
  }));

  it('refuses to activate a dormant config.worktree hooksPath in the manager or a sibling', withWorld({ install: false }, (world) => {
    const managerAdmin = git(world.manager, 'rev-parse', '--absolute-git-dir');
    const dormantDir = join(world.base, 'dormant-hooks');
    mkdirSync(dormantDir, { recursive: true });
    for (const holder of [join(managerAdmin, 'config.worktree'), join(git(world.primary, 'rev-parse', '--absolute-git-dir'), 'config.worktree')]) {
      git(world.primary, 'config', '--file', holder, 'core.hooksPath', dormantDir);
      const before = git(world.manager, 'rev-parse', '--git-path', 'hooks');
      const result = installGuard(world, world.seed);
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.cause).toBe('manager_push_guard_dormant_worktree_config');
      expect(gitTry(world.primary, 'config', '--get', 'extensions.worktreeConfig').out.trim()).toBe('');
      expect(git(world.manager, 'rev-parse', '--git-path', 'hooks')).toBe(before);
      expect(git(world.primary, 'config', '--file', holder, '--get', 'core.hooksPath')).toBe(dormantDir);
      git(world.primary, 'config', '--file', holder, '--unset', 'core.hooksPath');
    }
    expect(installGuard(world, world.seed).ok).toBe(true);
  }));

  it('installs on fresh manager placement and surfaces a missing observation', withWorld({ install: false }, async (world) => {
    const installs: string[] = [];
    const real: LaunchDependencies['installManagerPushGuard'] = (request) => {
      installs.push(request.worktreePath);
      const installed = installManagerPushGuard({
        worktreePath: request.worktreePath, defaultBranch: request.defaultBranch,
        endpointMatchesRepository: () => true,
        ...(request.placementSeedOid ? { placementSeedOid: request.placementSeedOid } : {}),
      });
      return installed.ok ? { status: 'ok', value: true } : {
        status: 'continue', cause: installed.cause, actor: 'operator', evidence: installed.evidence,
        nextAction: { kind: 'reconcile_worktree_setup', note: installed.note },
      };
    };
    const fresh = await runSupervisedTaskLaunchAssistant({ ...launchInput('manager'), issueNumber: undefined, defaultBranch: 'trunk' }, {
      ...deps(), installManagerPushGuard: real,
      prepareWorktree: async () => ({ status: 'ok', value: {
        id: 'repo::manager', selector: 'id:repo::manager', path: world.manager, setupWitness: 'same_invocation_complete',
        placementSeedOid: world.seed,
      } }),
    });
    expect(fresh.outcome === 'continue' && fresh.observedCause === 'manager_push_guard_unobserved').toBe(false);
    expect(git(world.manager, 'config', '--worktree', '--get', 'opkManagerPushGuard.seedOid')).toBe(world.seed);
    expect(installs).toEqual([world.manager]);
    // A guard that cannot be observed refuses the launch instead of claiming protection.
    const refused = await runSupervisedTaskLaunchAssistant({ ...launchInput('manager'), issueNumber: undefined, defaultBranch: 'trunk' }, {
      ...deps(), installManagerPushGuard: () => ({ status: 'continue', cause: 'manager_push_guard_unobserved', actor: 'operator',
        nextAction: { kind: 'reconcile_worktree_setup', note: 'repair' } }),
    });
    expect(refused.outcome).toBe('continue');
    if (refused.outcome === 'continue') expect(refused.observedCause).toBe('manager_push_guard_unobserved');
  }));
});

describe('Issue #2841 three legitimate pushes', () => {
  it('#634-style test-file-only correction reaches the remote without proof', withWorld({}, (world) => {
    expect(remoteRef(world, 'refs/heads/issue-634')).toBe('');
    write(world.manager, 'tests/ci-fix.test.ts', 'import { test } from "node:test";\ntest("fix", () => {});\n');
    const candidate = commit(world.manager, 'test-only CI fix');
    const pushed = gitTry(world.manager, 'push', 'origin', 'HEAD:refs/heads/issue-634');
    expect(pushed.status, pushed.out).toBe(0);
    expect(remoteRef(world, 'refs/heads/issue-634')).toBe(candidate);
  }));

  it('#638-style sequential two-commit test/CI correction reaches each remote tip', withWorld({}, (world) => {
    const ref = 'refs/heads/issue-638';
    write(world.manager, 'tests/ci-fix.test.ts', 'export const expected = 1;\n');
    const first = commit(world.manager, 'first CI test correction');
    const initial = gitTry(world.manager, 'push', 'origin', 'HEAD:' + ref);
    expect(initial.status, initial.out).toBe(0);
    expect(remoteRef(world, ref)).toBe(first);
    git(world.manager, 'fetch', '-q', 'origin');
    write(world.manager, 'tests/ci-fix.test.ts', 'export const expected = 2;\n');
    const second = commit(world.manager, 'second CI test correction');
    const revised = gitTry(world.manager, 'push', 'origin', 'HEAD:' + ref);
    expect(revised.status, revised.out).toBe(0);
    expect(remoteRef(world, ref)).toBe(second);
    expect(second).not.toBe(first);
  }));

  it('#640-style format-marker relocation reaches the remote', withWorld({}, (world) => {
    const ref = 'refs/heads/issue-640';
    write(world.manager, 'tool.py', '# fmt: off\ndef f():\n    return 1\n# fmt: on\n');
    const initial = commit(world.manager, 'place formatter markers');
    const placed = gitTry(world.manager, 'push', 'origin', 'HEAD:' + ref);
    expect(placed.status, placed.out).toBe(0);
    expect(remoteRef(world, ref)).toBe(initial);
    git(world.manager, 'fetch', '-q', 'origin');
    write(world.manager, 'tool.py', 'def f():\n    # fmt: off\n    return 1\n    # fmt: on\n');
    const relocated = commit(world.manager, 'relocate formatter markers for CI');
    const pushed = gitTry(world.manager, 'push', 'origin', 'HEAD:' + ref);
    expect(pushed.status, pushed.out).toBe(0);
    expect(remoteRef(world, ref)).toBe(relocated);
  }));
});

describe('Issue #2841 out-of-scope allowed', () => {
  it('permits a nondefault edit outside the two Issue-allowed guard/test paths', withWorld({}, (world) => {
    const ref = 'refs/heads/unrelated-content';
    expect(remoteRef(world, ref)).toBe('');
    // Deliberately outside Issue #2841's two allowed roots; this is hook publication, not PR scope approval.
    write(world.manager, 'src/unrelated-service.ts', 'export const policy = "changed";\n');
    const candidate = commit(world.manager, 'substantive out-of-scope example');
    const pushed = gitTry(world.manager, 'push', 'origin', 'HEAD:' + ref);
    expect(pushed.status, pushed.out).toBe(0);
    expect(remoteRef(world, ref)).toBe(candidate);
  }));
});

describe('Issue #2732 AC3 selected default branch (not named main)', () => {
  it('denies implicit, explicit, deleting and multi-ref default updates and leaves every ref unchanged', withWorld({}, (world) => {
    write(world.manager, 'src/app.ts', TS_AFTER);
    commit(world.manager, 'format');
    git(world.manager, 'branch', '-q', '-u', 'origin/trunk');
    const trunk = remoteRef(world, 'refs/heads/trunk');
    const attempts = [
      ['-c', 'push.default=upstream', 'push', 'origin'],
      ['push', 'origin', 'HEAD:trunk'],
      ['push', 'origin', 'HEAD:refs/heads/trunk'],
      ['push', '--force', 'origin', ':trunk'],
      ['push', 'origin', 'HEAD:refs/heads/side', 'HEAD:refs/heads/trunk'],
    ];
    for (const args of attempts) {
      const result = gitTry(world.manager, ...args);
      expect(result.status, args.join(' ')).not.toBe(0);
      expect(result.out).toContain('AC3');
      expect(result.out).toContain('nondefault branch and PR');
    }
    expect(remoteRef(world, 'refs/heads/trunk')).toBe(trunk);
    expect(remoteRef(world, 'refs/heads/side')).toBe('');
  }));
});

describe('Issue #2732 AC4 same-endpoint freshness', () => {
  it('blocks stale and sibling-fetched forced overwrites, then allows clean reconciliation', withWorld({}, (world) => {
    const other = otherClone(world);
    git(other, 'push', '-q', 'origin', 'HEAD:refs/heads/feat');
    git(world.manager, 'fetch', '-q', 'origin');
    managerOn(world, 'work', 'origin/feat');
    write(world.manager, 'src/app.ts', TS_AFTER);
    commit(world.manager, 'format');
    git(other, 'checkout', '-q', '-b', 'advance');
    write(other, 'src/util.ts', 'export const one = 1;\nexport const two = 2;\nexport const three = 3;\n');
    const y = commit(other, 'advance feat');
    git(other, 'push', '-q', 'origin', 'advance:refs/heads/feat');
    const stale = gitTry(world.manager, 'push', '--force', 'origin', 'HEAD:refs/heads/feat');
    expect(stale.status).not.toBe(0);
    expect(stale.out).toContain('AC4');
    expect(stale.out).toContain(world.bare);
    expect(remoteRef(world, 'refs/heads/feat')).toBe(y);
    // A sibling linked worktree fetches Y into the shared tracking ref: advertised == tracking == Y.
    git(world.primary, 'fetch', '-q', 'origin');
    expect(git(world.manager, 'rev-parse', 'refs/remotes/origin/feat')).toBe(y);
    const sibling = gitTry(world.manager, 'push', '--force', 'origin', 'HEAD:refs/heads/feat');
    expect(sibling.status).not.toBe(0);
    expect(sibling.out).toContain('AC4');
    expect(sibling.out).toContain('not contained');
    expect(remoteRef(world, 'refs/heads/feat')).toBe(y);
    // Reconcile without history rewrite: a clean merge of Y then a plain push.
    git(world.manager, 'merge', '-q', '--no-ff', '-m', 'merge Y', 'origin/feat');
    const merged = git(world.manager, 'rev-parse', 'HEAD');
    expect(gitTry(world.manager, 'push', 'origin', 'HEAD:refs/heads/feat').status).toBe(0);
    expect(remoteRef(world, 'refs/heads/feat')).toBe(merged);
  }));

  it('resolves the actual push endpoint, rewrites, custom mappings and unverifiable mappings', withWorld({}, (world) => {
    const other = otherClone(world);
    git(other, 'push', '-q', 'origin', 'HEAD:refs/heads/feat');
    git(world.manager, 'fetch', '-q', 'origin');
    const x = remoteRef(world, 'refs/heads/feat');
    managerOn(world, 'work', 'origin/feat');
    const head = commit(world.manager, 'no content', ['--allow-empty']);
    const tuple = `refs/heads/work ${head} refs/heads/feat ${x}`;
    expect(runHook(world, world.bare, tuple).status).toBe(0);
    // A different push endpoint has no verified fetch baseline.
    const second = join(world.base, 'second.git');
    git(world.base, 'init', '-q', '--bare', second);
    expect(runHook(world, second, tuple).out).toContain('AC4');
    // SSH vs HTTPS spelling is never equivalence by itself.
    git(world.manager, 'remote', 'set-url', 'origin', 'https://example.invalid/o/r.git');
    const https = runHook(world, 'ssh://git@example.invalid/o/r.git', tuple);
    expect(https.out).toContain('AC4');
    expect(https.out).toContain('no configured remote');
    git(world.manager, 'remote', 'set-url', 'origin', world.bare);
    // Effective URL rewriting: the fetch URL is compared after insteadOf.
    git(world.manager, 'config', `url.${world.base}/.insteadOf`, 'mirror:');
    git(world.manager, 'remote', 'set-url', 'origin', 'mirror:remote.git');
    expect(runHook(world, world.bare, tuple).status).toBe(0);
    git(world.manager, 'remote', 'set-url', 'origin', world.bare);
    git(world.manager, 'config', '--unset', `url.${world.base}/.insteadOf`);
    // One valid custom unique mapping works; ambiguous and negative ones fail closed.
    git(world.manager, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/custom/*');
    git(world.manager, 'fetch', '-q', 'origin');
    expect(runHook(world, world.bare, tuple).status).toBe(0);
    git(world.manager, 'config', '--add', 'remote.origin.fetch', '+refs/heads/feat:refs/remotes/dup/feat');
    expect(runHook(world, world.bare, tuple).out).toContain('ambiguous');
    git(world.manager, 'config', '--unset', 'remote.origin.fetch', 'dup');
    git(world.manager, 'config', '--add', 'remote.origin.fetch', '^refs/heads/feat');
    expect(runHook(world, world.bare, tuple).out).toContain('negative');
    // A genuinely new ref is never called stale by AC4.
    git(world.manager, 'config', '--unset-all', 'remote.origin.fetch');
    git(world.manager, 'config', '--add', 'remote.origin.fetch', '+refs/heads/*:refs/remotes/origin/*');
    const created = runHook(world, world.bare, `refs/heads/work ${head} refs/heads/brand-new ${ZERO}`);
    expect(created.out).not.toContain('AC4');
  }));
});

describe('Issue #2732 AC5 single-endpoint all-or-nothing', () => {
  it('rejects the entire invocation on an AC3 default update but allows the nondefault change alone', withWorld({}, (world) => {
    write(world.manager, 'src/app.ts', TS_SUBSTANTIVE);
    const head = commit(world.manager, 'ordinary substantive fix');
    const trunk = remoteRef(world, 'refs/heads/trunk');
    const mixed = gitTry(world.manager, 'push', 'origin', 'HEAD:refs/heads/allowed', 'HEAD:refs/heads/trunk');
    expect(mixed.status).not.toBe(0);
    expect(mixed.out).toContain('AC3');
    expect(remoteRef(world, 'refs/heads/allowed')).toBe('');
    expect(remoteRef(world, 'refs/heads/trunk')).toBe(trunk);
    const individual = gitTry(world.manager, 'push', 'origin', 'HEAD:refs/heads/allowed');
    expect(individual.status, individual.out).toBe(0);
    expect(remoteRef(world, 'refs/heads/allowed')).toBe(head);
  }));

  it('rejects every ref when one existing destination has stale AC4 tracking', withWorld({}, (world) => {
    const other = otherClone(world);
    git(other, 'push', '-q', 'origin', 'HEAD:refs/heads/feature');
    git(world.manager, 'fetch', '-q', 'origin');
    write(world.manager, 'src/app.ts', TS_SUBSTANTIVE);
    commit(world.manager, 'substantive fix');
    git(other, 'checkout', '-q', '-b', 'advance');
    write(other, 'README.md', 'other advance\n');
    const advanced = commit(other, 'advance feature outside manager');
    git(other, 'push', '-q', 'origin', 'HEAD:refs/heads/feature');
    const mixed = gitTry(world.manager, 'push', '--force', 'origin', 'HEAD:refs/heads/good', 'HEAD:refs/heads/feature');
    expect(mixed.status).not.toBe(0);
    expect(mixed.out).toContain('AC4');
    expect(remoteRef(world, 'refs/heads/good')).toBe('');
    expect(remoteRef(world, 'refs/heads/feature')).toBe(advanced);
  }));

  it('retains per-endpoint multi-pushurl sequential behavior when a later AC4 check vetoes', withWorld({}, (world) => {
    const second = join(world.base, 'second.git');
    git(world.base, 'init', '-q', '--bare', '-b', 'trunk', second);
    git(world.primary, 'push', '-q', second, 'trunk:refs/heads/multi');
    const secondBefore = remoteRef(world, 'refs/heads/multi', second);
    git(world.manager, 'config', '--add', 'remote.origin.pushurl', world.bare);
    git(world.manager, 'config', '--add', 'remote.origin.pushurl', second);
    write(world.manager, 'src/app.ts', TS_SUBSTANTIVE);
    const candidate = commit(world.manager, 'substantive multi-endpoint candidate');
    const result = gitTry(world.manager, 'push', 'origin', 'HEAD:refs/heads/multi');
    expect(result.status).not.toBe(0);
    expect(result.out).toContain('AC4');
    expect(remoteRef(world, 'refs/heads/multi')).toBe(candidate);
    expect(remoteRef(world, 'refs/heads/multi', second)).toBe(secondBefore);
  }));
});

describe('Issue #2732 r04 review fixes: endpoint provenance, default binding, hook streams', () => {
  it('uses only the first fetch URL and rejects negative refspecs for existing AC4 destinations', withWorld({}, (world) => {
    const other = otherClone(world);
    git(other, 'push', '-q', 'origin', 'HEAD:refs/heads/feature');
    git(world.manager, 'fetch', '-q', 'origin');
    const featureTip = remoteRef(world, 'refs/heads/feature');
    const candidate = commit(world.manager, 'ordinary update', ['--allow-empty']);
    const tuple = 'HEAD ' + candidate + ' refs/heads/feature ' + featureTip;
    expect(runHook(world, world.bare, tuple).status).toBe(0);

    const elsewhere = join(world.base, 'elsewhere.git');
    git(world.base, 'init', '-q', '--bare', '-b', 'trunk', elsewhere);
    git(world.manager, 'config', 'remote.origin.url', elsewhere);
    git(world.manager, 'config', '--add', 'remote.origin.url', world.bare);
    git(world.manager, 'config', 'remote.origin.pushurl', world.bare);
    const wrongFetch = runHook(world, world.bare, tuple);
    expect(wrongFetch.status).not.toBe(0);
    expect(wrongFetch.out).toContain('AC4');

    git(world.manager, 'config', '--unset-all', 'remote.origin.url');
    git(world.manager, 'config', 'remote.origin.url', world.bare);
    git(world.manager, 'config', '--unset', 'remote.origin.pushurl');
    git(world.manager, 'config', '--add', 'remote.origin.fetch', '^refs/heads/feature');
    const negative = runHook(world, world.bare, tuple);
    expect(negative.status).not.toBe(0);
    expect(negative.out).toContain('AC4');
    expect(negative.out).toContain('negative fetch refspec');
    expect(remoteRef(world, 'refs/heads/feature')).toBe(featureTip);
  }));

  it('binds the selected default, not the PR base, and refuses silent rebinding', withWorld({}, async (world) => {
    const rebind = installManagerPushGuard({
      worktreePath: world.manager, defaultBranch: 'feature', endpointMatchesRepository: () => true,
    });
    expect(rebind.ok).toBe(false);
    if (!rebind.ok) expect(rebind.cause).toBe('manager_push_guard_default_branch_changed');
    expect(git(world.manager, 'config', '--worktree', '--get', 'opkManagerPushGuard.defaultBranch')).toBe('trunk');
    const installs: string[] = [];
    const prBase = await runSupervisedTaskLaunchAssistant({
      ...launchInput('manager'), issueNumber: undefined, baseBranch: 'origin/feature', defaultBranch: undefined,
    }, {
      ...deps(),
      installManagerPushGuard: (request) => { installs.push(request.defaultBranch); return { status: 'ok', value: true }; },
    });
    expect(installs).toEqual([]);
    expect(prBase.outcome).toBe('continue');
    if (prBase.outcome === 'continue') expect(prBase.observedCause).toBe('manager_push_guard_unobserved');
  }));

  it('keeps inherited pre-push stdout and stderr on separate streams', withWorld({
    prePush: '#!/bin/sh\necho hook-stdout\necho hook-stderr >&2\nexit 0\n',
  }, (world) => {
    const head = git(world.manager, 'rev-parse', 'HEAD');
    const result = runHook(world, world.bare, `refs/heads/mgr ${head} refs/heads/brand-new ${ZERO}`);
    expect(result.status).toBe(0);
    expect(result.stdout).toBe('hook-stdout\n');
    expect(result.stderr).toBe('hook-stderr\n');
  }));
});

describe('Issue #2732 r02 review fixes: repoint, dormant sibling config, redaction, local aliases, rollback', () => {
  it('does not relabel refs fetched from endpoint A as published on a repointed endpoint B', withWorld({}, (world) => {
    const feature = (() => {
      const clone = otherClone(world);
      git(clone, 'checkout', '-q', '-b', 'feature');
      write(clone, 'README.md', 'feature\n');
      const tip = commit(clone, 'feature tip');
      git(clone, 'push', '-q', 'origin', 'feature');
      return { clone, tip };
    })();
    const endpointB = join(world.base, 'endpoint-b.git');
    git(world.base, 'clone', '-q', '--bare', world.bare, endpointB);
    // A-only private tip Y: a substantive descendant of feature=X, never published on B.
    git(feature.clone, 'checkout', '-q', '-b', 'private');
    write(feature.clone, 'src/app.ts', TS_SUBSTANTIVE);
    const privateTip = commit(feature.clone, 'A-only substantive');
    git(feature.clone, 'push', '-q', 'origin', 'private');
    git(world.manager, 'fetch', '-q', 'origin');
    expect(git(world.manager, 'rev-parse', 'origin/private')).toBe(privateTip);
    managerOn(world, 'mgr2', privateTip);
    git(world.manager, 'config', 'remote.origin.url', endpointB);
    const pushed = gitTry(world.manager, 'push', 'origin', 'HEAD:refs/heads/feature');
    expect(pushed.status).not.toBe(0);
    expect(pushed.out).toContain('AC4');
    expect(remoteRef(world, 'refs/heads/feature', endpointB)).toBe(feature.tip);
    const reinstall = installGuard(world, world.seed);
    expect(reinstall.ok).toBe(false);
    if (!reinstall.ok) expect(reinstall.cause).toBe('manager_push_guard_endpoint_changed');
  }));

  it('refuses to enable per-worktree config over a dormant sibling pushurl and changes nothing', withWorld({ install: false }, (world) => {
    const worker = join(world.base, 'worker-dormant');
    git(world.primary, 'worktree', 'add', '-q', '--no-track', '-b', 'wrk-dormant', worker, 'origin/trunk');
    const elsewhere = join(world.base, 'elsewhere-push.git');
    git(world.base, 'init', '-q', '--bare', '-b', 'trunk', elsewhere);
    git(world.primary, 'config', '--file', join(git(worker, 'rev-parse', '--absolute-git-dir'), 'config.worktree'), 'remote.origin.pushurl', elsewhere);
    const result = installGuard(world, world.seed);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.cause).toBe('manager_push_guard_dormant_worktree_config');
    expect(gitTry(world.primary, 'config', '--get', 'extensions.worktreeConfig').out.trim()).toBe('');
    expect(git(worker, 'remote', 'get-url', '--push', 'origin')).toBe(world.bare);
  }));

  it('never prints a credential-bearing push URL in a refusal', withWorld({}, (world) => {
    const head = git(world.manager, 'rev-parse', 'HEAD');
    for (const url of ['https://user:ghp_secret-token@example.test/org/repo.git?access_token=qs-secret#frag', 'user:pw-secret@example.test:org/repo.git']) {
      const denied = runHook(world, url, `refs/heads/mgr ${head} refs/heads/trunk ${head}`);
      expect(denied.status).not.toBe(0);
      expect(denied.out).toContain('AC3');
      expect(denied.out).not.toMatch(/ghp_secret-token|qs-secret|pw-secret|frag/u);
      expect(denied.out).toContain('example.test');
      const stale = runHook(world, url, `refs/heads/mgr ${head} refs/heads/feat ${head}`);
      expect(stale.out).not.toMatch(/ghp_secret-token|qs-secret|pw-secret|frag/u);
    }
  }));

  it('rejects an existing destination without an independent AC4 tracking ref', withWorld({}, (world) => {
    const other = otherClone(world);
    git(other, 'push', '-q', 'origin', 'HEAD:refs/heads/feature');
    const before = remoteRef(world, 'refs/heads/feature');
    git(world.manager, 'config', '--unset-all', 'remote.origin.fetch');
    git(world.manager, 'config', 'remote.origin.fetch', '+refs/heads/*:refs/heads/*');
    write(world.manager, 'src/app.ts', TS_SUBSTANTIVE);
    commit(world.manager, 'ordinary edit');
    const pushed = gitTry(world.manager, 'push', 'origin', 'HEAD:refs/heads/feature');
    expect(pushed.status).not.toBe(0);
    expect(pushed.out).toContain('AC4');
    expect(remoteRef(world, 'refs/heads/feature')).toBe(before);
  }));

  it('restores the prior worktree hooksPath and original record when the observation fails, so a retry keeps delegating', withWorld({ install: false }, (world) => {
    const custom = join(world.base, 'custom-hooks');
    mkdirSync(custom, { recursive: true });
    writeFileSync(join(custom, 'pre-push'), '#!/bin/sh\necho custom-ran > "$(dirname "$0")/ran"\nexit 0\n');
    chmodSync(join(custom, 'pre-push'), 0o755);
    git(world.primary, 'config', 'extensions.worktreeConfig', 'true');
    git(world.manager, 'config', '--worktree', 'core.hooksPath', custom);
    const previousOptions = process.env.NODE_OPTIONS;
    process.env.NODE_OPTIONS = '--no-such-node-flag-for-probe';
    let failed: ReturnType<typeof installGuard>;
    try { failed = installGuard(world, world.seed); } finally {
      if (previousOptions === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = previousOptions;
    }
    expect(failed.ok).toBe(false);
    if (!failed.ok) expect(failed.cause).toBe('manager_push_guard_unobserved');
    expect(git(world.manager, 'config', '--worktree', '--get', 'core.hooksPath')).toBe(custom);
    for (const key of ['installed', 'originalHooksPath', 'defaultBranch', 'seedOid', 'boundEndpoint']) {
      expect(gitTry(world.manager, 'config', '--worktree', '--get', `opkManagerPushGuard.${key}`).status).not.toBe(0);
    }
    expect(installGuard(world, world.seed).ok).toBe(true);
    expect(git(world.manager, 'config', '--worktree', '--get', 'opkManagerPushGuard.originalHooksPath')).toBe(custom);
    commit(world.manager, 'no content', ['--allow-empty']);
    expect(gitTry(world.manager, 'push', 'origin', 'HEAD:refs/heads/feat').status).toBe(0);
    expect(existsSync(join(custom, 'ran'))).toBe(true);
  }));
});


// Issue #2841: real Git regressions for the independent B5 protections.
describe('Issue #2841 preserved guards', () => {
  it('keeps AC3 default update/delete denial and all-ref refusal', withWorld({}, (world) => {
    write(world.manager, 'src/app.ts', TS_SUBSTANTIVE);
    const candidate = commit(world.manager, 'ordinary fix');
    const before = remoteRef(world, 'refs/heads/trunk');
    for (const args of [
      ['push', 'origin', 'HEAD:refs/heads/trunk'],
      ['push', '--force', 'origin', ':refs/heads/trunk'],
      ['push', 'origin', 'HEAD:refs/heads/side', 'HEAD:refs/heads/trunk'],
    ]) {
      const attempt = gitTry(world.manager, ...args);
      expect(attempt.status).not.toBe(0);
      expect(attempt.out).toContain('AC3');
      expect(remoteRef(world, 'refs/heads/trunk')).toBe(before);
      expect(remoteRef(world, 'refs/heads/side')).toBe('');
    }
    expect(candidate).toMatch(/^[0-9a-f]{40}$/u);
  }));

  it('keeps AC4 stale and nonancestor refusal without moving either mixed destination', withWorld({}, (world) => {
    const other = otherClone(world);
    git(other, 'push', '-q', 'origin', 'HEAD:refs/heads/feature');
    git(world.manager, 'fetch', '-q', 'origin');
    write(world.manager, 'src/app.ts', TS_SUBSTANTIVE);
    commit(world.manager, 'manager substantive update');
    git(other, 'checkout', '-q', '-b', 'other-change');
    write(other, 'README.md', 'new remote readme\n');
    const advanced = commit(other, 'independent advance');
    git(other, 'push', '-q', 'origin', 'HEAD:refs/heads/feature');
    let denied = gitTry(world.manager, 'push', '--force', 'origin',
      'HEAD:refs/heads/side', 'HEAD:refs/heads/feature');
    expect(denied.status).not.toBe(0);
    expect(denied.out).toContain('AC4');
    expect(remoteRef(world, 'refs/heads/side')).toBe('');
    expect(remoteRef(world, 'refs/heads/feature')).toBe(advanced);
    git(world.manager, 'fetch', '-q', 'origin');
    denied = gitTry(world.manager, 'push', '--force', 'origin',
      'HEAD:refs/heads/side', 'HEAD:refs/heads/feature');
    expect(denied.status).not.toBe(0);
    expect(denied.out).toContain('not contained');
    expect(remoteRef(world, 'refs/heads/side')).toBe('');
    expect(remoteRef(world, 'refs/heads/feature')).toBe(advanced);
  }));

  it('keeps inherited hook argv/stdin and veto exit with no remote update', withWorld({
    prePush: '#!/bin/sh\necho "$@" > "$(dirname "$0")/../original-argv"\ncat > "$(dirname "$0")/../original-tuples"\necho inherited-veto >&2\nexit 7\n',
  }, (world) => {
    write(world.manager, 'src/app.ts', TS_SUBSTANTIVE);
    const head = commit(world.manager, 'substantive but inherited hook refuses');
    const pushed = gitTry(world.manager, 'push', 'origin', 'HEAD:refs/heads/feature');
    expect(pushed.status).not.toBe(0);
    expect(pushed.out).toContain('inherited-veto');
    expect(pushed.out).not.toMatch(/AC[234]/u);
    expect(readFileSync(join(world.primary, '.git', 'original-argv'), 'utf8').trim()).toBe('origin ' + world.bare);
    expect(readFileSync(join(world.primary, '.git', 'original-tuples'), 'utf8'))
      .toBe('HEAD ' + head + ' refs/heads/feature ' + ZERO + '\n');
    expect(remoteRef(world, 'refs/heads/feature')).toBe('');
  }));

  it('preserves existing nondefault deletion after AC4 and rejects a stale deletion', withWorld({}, (world) => {
    const other = otherClone(world);
    git(other, 'push', '-q', 'origin', 'HEAD:refs/heads/feature');
    const first = remoteRef(world, 'refs/heads/feature');
    git(world.manager, 'fetch', '-q', 'origin');
    const deletion = gitTry(world.manager, 'push', 'origin', ':refs/heads/feature');
    expect(deletion.status, deletion.out).toBe(0);
    expect(first).not.toBe('');
    expect(remoteRef(world, 'refs/heads/feature')).toBe('');

    git(other, 'push', '-q', 'origin', 'HEAD:refs/heads/feature');
    git(world.manager, 'fetch', '-q', 'origin');
    git(other, 'checkout', '-q', '-b', 'advance');
    write(other, 'README.md', 'feature advanced\n');
    const advanced = commit(other, 'feature advance');
    git(other, 'push', '-q', 'origin', 'HEAD:refs/heads/feature');
    const stale = gitTry(world.manager, 'push', 'origin', ':refs/heads/feature');
    expect(stale.status).not.toBe(0);
    expect(stale.out).toContain('AC4');
    expect(remoteRef(world, 'refs/heads/feature')).toBe(advanced);
  }));

  it('allows new nondefault refs without an AC2 placement proof, while retaining installer validation', withWorld({
    install: 'unseeded',
  }, (world) => {
    expect(gitTry(world.manager, 'config', '--worktree', '--get', 'opkManagerPushGuard.seedOid').status).not.toBe(0);
    write(world.manager, 'src/app.ts', TS_SUBSTANTIVE);
    const candidate = commit(world.manager, 'substantive edit without seed proof');
    const pushed = gitTry(world.manager, 'push', 'origin', 'HEAD:refs/heads/new-feature');
    expect(pushed.status, pushed.out).toBe(0);
    expect(remoteRef(world, 'refs/heads/new-feature')).toBe(candidate);
  }));

  it('restores only the Claude-family worktree original hooks and keeps sibling B5 selected', withWorld({
    prePush: '#!/bin/sh\nexit 0\n',
  }, (world) => {
    const sibling = join(world.base, 'manager-sibling');
    git(world.primary, 'worktree', 'add', '-q', '--no-track', '-b', 'manager-sibling', sibling, 'origin/trunk');
    const siblingInstalled = installManagerPushGuard({
      worktreePath: sibling, defaultBranch: 'trunk', endpointMatchesRepository: () => true,
      placementSeedOid: world.seed,
    });
    expect(siblingInstalled.ok).toBe(true);
    const siblingHooks = git(sibling, 'config', '--worktree', '--get', 'core.hooksPath');
    const original = git(world.manager, 'config', '--worktree', '--get', 'core.hooksPath');
    expect(original).toContain('opk-manager-push-guard');
    const failedOriginal = git(world.manager, 'config', '--worktree', 'opkManagerPushGuard.originalHooksPath', original);
    expect(failedOriginal).toBe('');
    const refused = restoreManagerPushGuardForClaude(world.manager);
    expect(refused.ok).toBe(false);
    expect(git(world.manager, 'config', '--worktree', '--get', 'core.hooksPath')).toBe(original);
    git(world.manager, 'config', '--worktree', '--unset', 'opkManagerPushGuard.originalHooksPath');
    expect(restoreManagerPushGuardForClaude(world.manager)).toMatchObject({ ok: true });
    expect(gitTry(world.manager, 'config', '--worktree', '--get', 'core.hooksPath').status).not.toBe(0);
    expect(gitTry(world.manager, 'config', '--worktree', '--get', 'opkManagerPushGuard.installed').status).not.toBe(0);
    expect(git(sibling, 'config', '--worktree', '--get', 'core.hooksPath')).toBe(siblingHooks);
    expect(gitTry(world.primary, 'config', '--get', 'extensions.worktreeConfig').out.trim()).toBe('true');
    expect(restoreManagerPushGuardForClaude(world.manager)).toMatchObject({ ok: true });
  }));
});

describe('Issue #2865 per-launch worker executor', () => {
  const STORED_T2_OPENCODE = [
    'PACK_EXECUTOR_T2_AGENT=opencode',
    'PACK_EXECUTOR_T2_MODEL=openai/gpt-6.1-sol',
    'PACK_EXECUTOR_T2_EFFORT=medium',
    '',
  ].join('\n');
  const CURSOR_CATALOG = 'claude-opus-5-5-medium - Claude Opus 5.5\ngrok-4.7-high - Grok 4.7\n';
  const opus = { agent: 'cursor-agent', model: 'claude-opus-5-5', effort: 'medium' };
  const grok = { agent: 'cursor-agent', model: 'grok-4.7', effort: 'high' };

  async function withProductionWorld<T>(
    run: (world: { home: string; store: string; config: string; calls: Array<{ argv: string[]; env: NodeJS.ProcessEnv }> }) => Promise<T>,
  ): Promise<T> {
    const home = mkdtempSync(join(tmpdir(), 'opk2865-home-'));
    const config = mkdtempSync(join(tmpdir(), 'opk2865-config-'));
    const store = executorProfileStorePath(home);
    mkdirSync(join(store, '..'), { recursive: true });
    writeFileSync(store, STORED_T2_OPENCODE);
    const cards = join(config, 'orchestrator-pack', 'projects');
    mkdirSync(cards, { recursive: true });
    writeFileSync(join(cards, 'orchestrator-pack.json'), JSON.stringify({
      projectId: 'orchestrator-pack', repository: 'chetwerikoff/orchestrator-pack',
      primaryRoot: process.cwd(), defaultBranch: 'main', orcaWorkspacePattern: '.*',
      orchestratorTitlePattern: '.*', browserGpt: { projectUrl: 'https://example.test/project' },
    }));
    const calls: Array<{ argv: string[]; env: NodeJS.ProcessEnv }> = [];
    vi.stubEnv('HOME', home);
    const mock = vi.spyOn(subprocess, 'runProcess').mockImplementation(async (options) => {
      const argv = [options.command, ...(options.args ?? [])];
      calls.push({ argv, env: { ...(options.env ?? {}) } });
      const stdout = argv[0] === 'cursor-agent' && argv[1] === '--list-models' ? CURSOR_CATALOG : '';
      return { outcome: 'exit', ok: true, exitCode: 0, signal: null, stdout, stderr: '', timedOut: false, cancelled: false };
    });
    try { return await run({ home, store, config, calls }); }
    finally {
      mock.mockRestore();
      vi.unstubAllEnvs();
      rmSync(home, { recursive: true, force: true });
      rmSync(config, { recursive: true, force: true });
    }
  }

  function spawnRecordingDeps(production: LaunchDependencies, spawned: string[], effects: { count: number }): LaunchDependencies {
    const base = runtimeAdapter();
    return {
      ...deps({ onWorktree: () => { effects.count += 1; }, onSupervised: () => { effects.count += 1; } }),
      adapter: { ...base, spawnWorker: (request, options) => { spawned.push(request.command); return base.spawnWorker(request, options); } },
      resolveProfile: production.resolveProfile,
    };
  }

  it.each([
    ['Cursor Opus 5.5 medium', opus, "OPK_PROJECT_ID='orchestrator-pack' cursor-agent --model 'claude-opus-5-5-medium'"],
    ['Cursor Grok 4.7 high', grok, "OPK_PROJECT_ID='orchestrator-pack' cursor-agent --model 'grok-4.7-high'"],
  ] as const)('%s overrides a conflicting stored T2 OpenCode profile through catalog admission and native spawn', async (_name, executor, command) => {
    await withProductionWorld(async ({ store, config, calls }) => {
      const before = readFileSync(store);
      const processModel = process.env.PACK_EXECUTOR_T2_MODEL;
      const input: LaunchInput = { ...launchInput('t2'), executor, env: { ...profileEnv(), XDG_CONFIG_HOME: config } };
      const production = await createProductionLaunchDependencies(input);
      const spawned: string[] = [];
      const result = await runSupervisedTaskLaunchAssistant(input, spawnRecordingDeps(production, spawned, { count: 0 }));
      expect(result).toMatchObject({ outcome: 'ready',
        executorSelection: { provenance: 'per-launch', requested: executor, admitted: executor } });
      expect(spawned).toEqual([command]);
      expect(calls.map((call) => call.argv)).toContainEqual(['cursor-agent', '--list-models']);
      expect(calls.some((call) => call.argv.includes('models') && call.argv.includes('--verbose'))).toBe(false);
      const inherited = calls.find((call) => call.argv[0] === process.execPath && call.argv.includes('PACK_EXECUTOR_T2_MODEL'));
      expect(inherited?.env).toMatchObject({
        PACK_EXECUTOR_T2_AGENT: executor.agent, PACK_EXECUTOR_T2_MODEL: executor.model, PACK_EXECUTOR_T2_EFFORT: executor.effort,
      });
      expect(readFileSync(store).equals(before)).toBe(true);
      expect(process.env.PACK_EXECUTOR_T2_MODEL).toBe(processModel);
    });
  });

  it('omitting --executor keeps stored-profile precedence and reports stored-profile provenance', async () => {
    await withProductionWorld(async ({ store, config, calls }) => {
      const before = readFileSync(store);
      const input: LaunchInput = { ...launchInput('t2'), env: { ...profileEnv(), XDG_CONFIG_HOME: config } };
      const production = await createProductionLaunchDependencies(input);
      const stored = await production.resolveProfile('t2', input.env!, 'exact_terminal_worktree');
      expect(stored).toMatchObject({ status: 'continue', evidence: { executorFamily: 'opencode' } });
      expect(calls.some((call) => call.argv[0] === 'cursor-agent')).toBe(false);
      expect(readFileSync(store).equals(before)).toBe(true);
    });
    const spawned: string[] = [];
    const base = runtimeAdapter();
    const result = await runSupervisedTaskLaunchAssistant(launchInput('t2'), {
      ...deps(), adapter: { ...base, spawnWorker: (request, options) => { spawned.push(request.command); return base.spawnWorker(request, options); } },
    });
    expect(result).toMatchObject({ outcome: 'ready', executorSelection: { provenance: 'stored-profile',
      admitted: { agent: 'cursor-agent', model: 'model', effort: 'medium' } } });
    expect(result.executorSelection).not.toHaveProperty('requested');
    expect(spawned).toEqual(["OPK_PROJECT_ID='orchestrator-pack' cursor-agent --model 'model-medium'"]);
  });

  it.each([
    ['catalog-absent model', { agent: 'cursor-agent', model: 'not-installed', effort: 'medium' }, 'executor_profile_model_unavailable'],
    ['unsupported agent', { agent: 'bogus-agent', model: 'claude-opus-5-5', effort: 'medium' }, 'executor_profile_agent_unsupported'],
    ['unsupported effort route', { agent: 'claude', model: 'claude-opus-5-5', effort: 'bogus' }, 'executor_effort_channel_unavailable'],
  ] as const)('refuses an inadmissible %s with requested-only JSON and no stored fallback', async (_name, executor, cause) => {
    await withProductionWorld(async ({ config, calls }) => {
      const input: LaunchInput = { ...launchInput('t2'), executor, env: { ...profileEnv(), XDG_CONFIG_HOME: config } };
      const production = await createProductionLaunchDependencies(input);
      const spawned: string[] = [];
      const effects = { count: 0 };
      const result = await runSupervisedTaskLaunchAssistant(input, spawnRecordingDeps(production, spawned, effects));
      expect(result).toMatchObject({ outcome: 'continue', stage: 'executor_profile', observedCause: cause,
        nextAction: { kind: 'repair_executor_profile' }, executorSelection: { provenance: 'per-launch', requested: executor } });
      expect(result.executorSelection).not.toHaveProperty('admitted');
      expect(spawned).toEqual([]);
      expect(effects.count).toBe(0);
      expect(calls.some((call) => call.argv.includes('models') && call.argv.includes('--verbose'))).toBe(false);
    });
  });

  it('refuses manager and merge overrides before any effect while keeping manager explicit env exceptions', async () => {
    for (const workClass of ['manager', 'merge'] as const) {
      const effects = { count: 0 };
      const result = await runSupervisedTaskLaunchAssistant({ ...launchInput(workClass), executor: opus },
        deps({ onWorktree: () => { effects.count += 1; }, onSupervised: () => { effects.count += 1; } }));
      expect(result).toMatchObject({ outcome: 'continue', observedCause: 'executor_override_work_class_invalid' });
      expect(result).not.toHaveProperty('executorSelection');
      expect(effects.count).toBe(0);
      expect(() => executorOverrideEnv(workClass, opus)).toThrow(/t1\|t2\|t3/u);
    }
    expect(executorOverrideEnv('manager')).toEqual({});
    expect(executorOverrideEnv('t1', opus)).toEqual({
      PACK_EXECUTOR_T1_AGENT: 'cursor-agent', PACK_EXECUTOR_T1_MODEL: 'claude-opus-5-5', PACK_EXECUTOR_T1_EFFORT: 'medium',
    });
    const managerEnv = overlayExecutorProfileEnv({ PACK_EXECUTOR_MANAGER_AGENT: 'claude', PACK_EXECUTOR_MANAGER_MODEL: 'claude-sonnet-5-5', PACK_EXECUTOR_MANAGER_EFFORT: 'high' }, {
      storePath: '/operator/executor-profiles.env',
      readFile: () => 'PACK_EXECUTOR_MANAGER_AGENT=opencode\nPACK_EXECUTOR_MANAGER_MODEL=openai/gpt-6-luna\nPACK_EXECUTOR_MANAGER_EFFORT=medium\n',
    });
    expect({ ...managerEnv, ...executorOverrideEnv('t2', grok) }).toMatchObject({
      PACK_EXECUTOR_MANAGER_AGENT: 'claude', PACK_EXECUTOR_MANAGER_MODEL: 'claude-sonnet-5-5', PACK_EXECUTOR_T2_MODEL: 'grok-4.7',
    });
  });

  it('parses one strict --executor object for t1|t2|t3 and rejects every malformed or misrouted form', () => {
    const select = () => ({
      projectId: 'orchestrator-pack', repository: 'chetwerikoff/orchestrator-pack',
      primaryRoot: '/tmp/opk2865-primary', defaultBranch: 'main', packRoot: '/opt/orchestrator-pack',
    } as ReturnType<typeof import('../lib/target-context.ts').resolveTargetContext>);
    const worker = (workClass: string) => ['--project', 'orchestrator-pack', '--work-class', workClass, '--task', 'task-1', '--worktree-name', 'issue-2865'];
    const json = JSON.stringify(opus);
    for (const workClass of ['t1', 't2', 't3']) {
      expect(parseLaunchAssistantCli([...worker(workClass), '--executor', json], profileEnv(), select)).toMatchObject({ workClass, executor: opus });
    }
    expect(parseLaunchAssistantCli([...worker('t2'), '--executor', ' { "agent": " cursor-agent ", "model": "grok-4.7 ", "effort": " high" } '], profileEnv(), select).executor).toEqual(grok);
    expect(parseLaunchAssistantCli(worker('t2'), profileEnv(), select)).not.toHaveProperty('executor');
    for (const malformed of [
      'not-json', '[]', 'null', '"cursor-agent"', '42', '{}',
      '{"agent":"cursor-agent","model":"claude-opus-5-5"}',
      '{"agent":"cursor-agent","model":"claude-opus-5-5","effort":"medium","context":"x"}',
      '{"agent":"","model":"claude-opus-5-5","effort":"medium"}',
      '{"agent":"cursor-agent","model":"  ","effort":"medium"}',
      '{"agent":"cursor-agent","model":"claude-opus-5-5","effort":5}',
      '{"agent":null,"model":"claude-opus-5-5","effort":"medium"}',
      '{"agent":["cursor-agent"],"model":"claude-opus-5-5","effort":"medium"}',
    ]) expect(() => parseLaunchAssistantCli([...worker('t2'), '--executor', malformed], profileEnv(), select)).toThrow(/--executor/u);
    expect(() => parseLaunchAssistantCli([...worker('t2'), '--executor', json, '--executor', json], profileEnv(), select)).toThrow(/duplicate launch option: --executor/u);
    expect(() => parseLaunchAssistantCli([...worker('t2'), '--executor-profile', json], profileEnv(), select)).toThrow(/unknown launch option/u);
    for (const argv of [
      ['--project', 'orchestrator-pack', '--work-class', 'manager', '--run', 'run-1', '--task', 'task-1', '--worktree', 'id:wt'],
      ['--project', 'orchestrator-pack', '--work-class', 'merge', '--task', 'task-1', '--worktree', 'path:/tmp/opk2865-primary'],
      ['--project', 'orchestrator-pack', '--repository', 'chetwerikoff/orchestrator-pack', '--work-class', 'merge', '--pr', '2794'],
      ['--project', 'orchestrator-pack', '--work-class', 'merge', '--task', 'task-1', '--issue-number', '2646', '--delegated-integration',
        JSON.stringify({ prNumber: 926, expectedHeadSha: 'a'.repeat(40), predecessorAssignmentId: 'assignment-1', predecessorGeneration: 1 })],
    ]) expect(() => parseLaunchAssistantCli([...argv, '--executor', json], profileEnv(), select)).toThrow(/--executor applies only to --work-class t1\|t2\|t3/u);
  });

  it('after real placement ordering, the live-holder note limits cleanup to this attempt\'s created resources, then keeps the incumbent stop-then-rerun sequence', async () => {
    const note = 'Sequential handoff: the coordinator ... then rerun the same launch after the current holder ends.';
    const events: string[] = [];
    const base = runtimeAdapter({ onSpawn: () => { events.push('spawn'); } });
    const adapter: RuntimeAdapter = { ...base, stopWorker: (...args: Parameters<RuntimeAdapter['stopWorker']>) => { events.push('stop'); return base.stopWorker(...args); } };
    const result = await runSupervisedTaskLaunchAssistant({ ...launchInput('t2'), executor: opus }, {
      ...deps({ adapter, onWorktree: () => { events.push('worktree'); }, onSupervised: () => { events.push('supervised-start'); }, supervised: {
        ok: false, reason: 'target_unresolved', errorMessage: 'holder_live_no_replacement_authority',
        admissionEvidence: { assignmentTaskId: 'task_old', assignmentDispatchId: 'dispatch_old', terminalHandle: 'term-holder', missingWitness: 'holder_live_no_replacement_authority' },
        nextAction: { note },
      } }),
      resolveProfile: (workClass, env, startMode) => resolveExecutorProfile(workClass, { ...env, ...executorOverrideEnv(workClass, opus) }, startMode),
    });
    expect(events).toEqual(['worktree', 'spawn', 'supervised-start']);
    expect(result).toMatchObject({ outcome: 'continue', stage: 'supervised_start', observedCause: 'target_unresolved',
      evidence: { admissionDiagnostic: 'holder_live_no_replacement_authority' }, nextAction: { kind: 'reconcile_dispatch' },
      executorSelection: { provenance: 'per-launch', requested: opus, admitted: opus } });
    expect(result.nextAction.note).toBe('This losing launch attempt created terminal terminal-fresh and worktree id:repo::exact-worktree (/tmp/exact-worktree); '
      + 'any cleanup of this attempt applies only to those, after the coordinator confirms their current ownership and liveness through the existing native terminal and worktree reads. '
      + note);
    expect(result.nextAction.note).not.toMatch(/never stopping|then rerun\. Sequential/u);
    expect(result.nextAction.note).not.toMatch(/term-holder|dispatch_old/u);
    expect(result.nextAction).not.toHaveProperty('command');
  });
});

describe('Issue #2863 new terminal native attachment before Dispatch and before ready', () => {
  const prepared = { id: 'repo::exact-worktree', selector: 'id:repo::exact-worktree', path: '/tmp/exact-worktree',
    setupWitness: 'same_invocation_complete' as const };
  const shown: Record<string, unknown> = { handle: worker.identity.id, incarnationId: worker.identity.generation,
    worktreeId: prepared.id, worktreePath: prepared.path, orphaned: false, tabId: 'tab-1', leafId: 'leaf-1' };
  const native = (show: Record<string, unknown> | null, rows: readonly Record<string, unknown>[], truncated = false) => {
    const calls: string[][] = [];
    const execute = async (args: readonly string[]) => {
      calls.push([...args]);
      if (args[2] === 'show') return show ? { ok: true, stdout: okEnvelope({ terminal: show }), stderr: '' }
        : { ok: false, stdout: '', stderr: 'terminal_not_found' };
      if (args[2] === 'list') return { ok: true, stdout: okEnvelope({ terminals: rows, totalCount: rows.length, truncated }), stderr: '' };
      return { ok: false, stdout: '', stderr: 'unexpected command' };
    };
    return { calls, execute };
  };

  it('reads back the exact spawned handle with terminal show, then the selected worktree list', async () => {
    const { calls, execute } = native(shown, [{ ...shown, title: 'opk-t2-task-1' }]);
    await expect(readTerminalAttachment(prepared, worker.identity, execute))
      .resolves.toEqual({ status: 'attached', tabId: 'tab-1', leafId: 'leaf-1' });
    expect(calls).toEqual([
      ['orca', 'terminal', 'show', '--terminal', worker.identity.id, '--json'],
      ['orca', 'terminal', 'list', '--worktree', prepared.selector, '--json'],
    ]);
    const { orphaned: _notPromised, ...listRow } = shown;
    await expect(readTerminalAttachment(prepared, worker.identity, native(shown, [listRow]).execute))
      .resolves.toMatchObject({ status: 'attached' });
  });

  const { orphaned: _absent, ...withoutOrphaned } = shown;
  it.each<[string, Record<string, unknown> | null, readonly Record<string, unknown>[], boolean, string]>([
    ['show missing', null, [shown], false, 'terminal_show_missing'],
    ['show orphaned', { ...shown, orphaned: true }, [shown], false, 'terminal_show_orphaned'],
    ['show without orphaned', withoutOrphaned, [shown], false, 'terminal_show_orphaned_unknown'],
    ['show changed incarnation', { ...shown, incarnationId: 'pty-2' }, [shown], false, 'terminal_show_identity_mismatch'],
    ['show mismatched worktree', { ...shown, worktreePath: '/tmp/other' }, [shown], false, 'terminal_show_identity_mismatch'],
    ['show exited', { ...shown, status: 'exited' }, [shown], false, 'terminal_show_exited'],
    ['show disconnected', { ...shown, connected: false }, [shown], false, 'terminal_show_disconnected'],
    ['list missing', shown, [], false, 'terminal_list_missing'],
    ['list ambiguous', shown, [shown, shown], false, 'terminal_list_ambiguous'],
    ['list truncated', shown, [shown], true, 'terminal_list_unavailable'],
    ['list orphaned', shown, [{ ...shown, orphaned: true }], false, 'terminal_list_orphaned'],
    ['list changed incarnation', shown, [{ ...shown, incarnationId: 'pty-2' }], false, 'terminal_list_identity_mismatch'],
    ['list mismatched worktree', shown, [{ ...shown, worktreeId: 'repo::other' }], false, 'terminal_list_identity_mismatch'],
  ])('refuses %s', async (_name, show, rows, truncated, reason) => {
    await expect(readTerminalAttachment(prepared, worker.identity, native(show, rows, truncated).execute))
      .resolves.toEqual({ status: 'unverified', reason });
  });

  it('refuses a prepared worktree without exact identity before any native read', async () => {
    const { calls, execute } = native(shown, [shown]);
    await expect(readTerminalAttachment({ ...prepared, id: undefined }, worker.identity, execute))
      .resolves.toEqual({ status: 'unverified', reason: 'worktree_identity_missing' });
    expect(calls).toEqual([]);
  });

  const launches = [
    ['fresh worker worktree', 't2', 'same_invocation_complete'],
    ['reused manager worktree', 'manager', 'proven_reuse'],
  ] as const;

  it.each(launches)('%s: verifies the spawned handle before supervised start and again after cleanup', async (_name, workClass, setupWitness) => {
    const order: string[] = [];
    const reads: unknown[] = [];
    const base = deps({ adapter: runtimeAdapter({ onSpawn: () => order.push('spawn') }),
      onSupervised: () => order.push('start'),
      readTerminalAttachment: async (worktree, terminal) => {
        order.push('attach');
        reads.push([worktree.id, worktree.selector, worktree.path, terminal]);
        return { status: 'attached' };
      } });
    const result = await runSupervisedTaskLaunchAssistant(launchInput(workClass), { ...base,
      prepareWorktree: async () => { order.push('worktree'); return { status: 'ok', value: { ...prepared, setupWitness } }; },
      captureLaunchShells: async () => [{ handle: 'creation-shell', incarnationId: 'shell-1' }],
      cleanupLaunchShells: async () => { order.push('cleanup'); },
    });
    expect(result.outcome, JSON.stringify(result)).toBe('ready');
    expect(order).toEqual(['worktree', 'spawn', 'attach', 'start',
      ...(setupWitness === 'same_invocation_complete' ? ['cleanup'] : []), 'attach']);
    expect(reads).toEqual([0, 1].map(() => [prepared.id, prepared.selector, prepared.path, worker.identity]));
  });

  it.each(launches.flatMap(([name, workClass, setupWitness]) => [
    'terminal_show_orphaned', 'terminal_show_missing', 'terminal_list_ambiguous',
    'terminal_show_identity_mismatch', 'terminal_list_identity_mismatch',
  ].map((reason) => [name, workClass, setupWitness, reason] as const)))(
    '%s: %s refuses before Dispatch and preserves the created Task, worktree and terminal', async (_name, workClass, setupWitness, reason) => {
      const spawn = vi.fn();
      const start = vi.fn();
      const worktree = vi.fn();
      const cleanup = vi.fn();
      const result = await runSupervisedTaskLaunchAssistant(launchInput(workClass), {
        ...deps({ adapter: runtimeAdapter({ onSpawn: spawn }), onSupervised: start,
          readTerminalAttachment: async () => ({ status: 'unverified', reason }) }),
        prepareWorktree: async () => { worktree(); return { status: 'ok', value: { ...prepared, setupWitness } }; },
        cleanupLaunchShells: async () => { cleanup(); },
      });
      expect(result).toMatchObject({ outcome: 'continue', stage: 'dispatch_admission_final',
        observedCause: 'terminal_attachment_unverified',
        evidence: { attachment: reason, terminalId: worker.identity.id, terminalGeneration: worker.identity.generation },
        nextAction: { kind: 'remediate_terminal' }, resources: { terminal: worker.identity } });
      if (result.outcome !== 'continue') return;
      expect(result.resources.dispatchId).toBeUndefined();
      expect(result.nextAction.note).toContain('No Dispatch was started');
      expect(result.nextAction.note).toContain('do not close it or create another terminal or worktree');
      expect(start).not.toHaveBeenCalled();
      expect(cleanup).not.toHaveBeenCalled();
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(worktree).toHaveBeenCalledTimes(1);
    });

  it.each(['active', 'live_unready', 'wrong-generation', 'wrong-workspace', 'gone'] as const)(
    'Class A AC2 live after attachment loss: %s', async (kind) => {
      const root = mkdtempSync(join(tmpdir(), 'opk-2972-ac2-'));
      try {
        const file = resolveWorkerAssignmentStorePath('orchestrator-pack', { ...process.env, OPK_BASE_DIR: root });
        const launch = launchInput();
        const spawn = vi.fn();
        const start = vi.fn();
        const cleanup = vi.fn();
        const observedWorker = kind === 'wrong-generation'
          ? { ...worker, identity: { ...worker.identity, generation: 'replaced' } }
          : kind === 'wrong-workspace' ? { ...worker, workspacePath: '/tmp/foreign-worktree' } : worker;
        const nativeRead = vi.fn(() => ({ status: 'ok', value: kind === 'live_unready'
          ? { kind: 'live_unready', identity: worker.identity }
          : kind === 'gone' ? { kind: 'gone', evidence: 'producer_exact_absence' }
            : { kind: 'active', worker: observedWorker } }));
        const adapter = runtimeAdapter({ onSpawn: spawn });
        Object.defineProperty(adapter, 'observeAssignmentLifecycle', { value: nativeRead });
        const answers: TerminalAttachment[] = [
          { status: 'attached' }, { status: 'unverified', reason: 'terminal_show_orphaned' },
        ];
        const result = await runSupervisedTaskLaunchAssistant(launch, {
          ...deps({ adapter, readTerminalAttachment: async () => answers.shift()! }),
          assignmentStoreFile: file,
          readCurrentAssignment: (issue) => observeSelectedIssueAssignment(
            file, issue, 'orchestrator-pack', 'chetwerikoff/orchestrator-pack'),
          captureLaunchShells: async () => [{ handle: 'creation-shell', incarnationId: 'shell-1' }],
          cleanupLaunchShells: async () => { cleanup(); },
          runSupervisedStart: async (request) => {
            start(request.orcaArgs);
            const published = await publishCurrentWorkerAssignment({
              file, projectId: 'orchestrator-pack', repository: 'chetwerikoff/orchestrator-pack',
              issueNumber: 1479, taskId: 'task-1', bindingKey: 'dispatch-1',
              role: 'worker', kind: 'local', provider: 'orca',
            });
            if (!published.ok) throw new Error('assignment publication failed');
            return { ...readyStart('task-1'), assignment: published.assignment };
          },
        });
        expect(spawn).toHaveBeenCalledTimes(1);
        expect(start).toHaveBeenCalledTimes(1);
        expect(cleanup).toHaveBeenCalledTimes(1);
        expect(nativeRead).toHaveBeenCalledTimes(1);
        expect(nativeRead).toHaveBeenCalledWith({ provider: 'orca', bindingKey: 'dispatch-1' }, { timeoutMs: 5_000 });
        expect(result.resources).toMatchObject({
          taskId: 'task-1', dispatchId: 'dispatch-1', worktreeId: 'repo::exact-worktree',
          worktreePath: worker.workspacePath, terminal: worker.identity,
        });
        expect(observeSelectedIssueAssignment(file, 1479, 'orchestrator-pack', 'chetwerikoff/orchestrator-pack'))
          .toMatchObject({ taskId: 'task-1', bindingKey: 'dispatch-1', role: 'worker' });
        if (kind === 'active') {
          expect(result).toMatchObject({ outcome: 'ready', supervisedStart: { assignmentBound: true } });
        } else {
          expect(result).toMatchObject({ outcome: 'continue', observedCause: 'terminal_attachment_lost_after_start' });
        }
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

  it('a post-cleanup attachment loss without current native proof reports the started Dispatch instead of ready', async () => {
    const start = vi.fn();
    const answers: TerminalAttachment[] = [{ status: 'attached' }, { status: 'unverified', reason: 'terminal_show_orphaned' }];
    const result = await runSupervisedTaskLaunchAssistant(launchInput(), {
      ...deps({ onSupervised: start, readTerminalAttachment: async () => answers.shift()! }),
      captureLaunchShells: async () => [{ handle: 'creation-shell', incarnationId: 'shell-1' }],
      cleanupLaunchShells: async () => {},
    });
    expect(start).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({ outcome: 'continue', stage: 'supervised_start',
      observedCause: 'terminal_attachment_lost_after_start',
      evidence: { dispatchId: 'dispatch-1', terminalId: worker.identity.id, attachment: 'terminal_show_orphaned' },
      nextAction: { kind: 'reconcile_dispatch' }, resources: { dispatchId: 'dispatch-1', terminal: worker.identity } });
    if (result.outcome === 'continue') expect(result.nextAction.note).toContain('already started');
  });

  it.each<[string, Record<string, unknown>, string]>([
    ['exited', { status: 'exited' }, 'terminal_show_exited'],
    ['disconnected', { connected: false }, 'terminal_show_disconnected'],
  ])('a terminal %s after cleanup with unchanged identity and orphaned=false is not ready', async (_name, lost, reason) => {
    const shows = [{ ...shown, status: 'running', connected: true }, { ...shown, ...lost }];
    const reader = async (worktree: Parameters<typeof readTerminalAttachment>[0], terminal: Parameters<typeof readTerminalAttachment>[1]) => {
      const show = shows.shift()!;
      return readTerminalAttachment(worktree, terminal, native(show, [shown]).execute);
    };
    const result = await runSupervisedTaskLaunchAssistant(launchInput(), {
      ...deps({ readTerminalAttachment: reader }),
      prepareWorktree: async () => ({ status: 'ok', value: prepared }),
      captureLaunchShells: async () => [{ handle: 'creation-shell', incarnationId: 'shell-1' }],
      cleanupLaunchShells: async () => {},
    });
    expect(result).toMatchObject({ outcome: 'continue', stage: 'supervised_start',
      observedCause: 'terminal_attachment_lost_after_start',
      evidence: { dispatchId: 'dispatch-1', terminalId: worker.identity.id, attachment: reason },
      resources: { dispatchId: 'dispatch-1', terminal: worker.identity } });
    expect(shows).toEqual([]);
  });

  it('existing-terminal recovery is unchanged and never consults the new-terminal read-back', async () => {
    const attach = vi.fn(async () => ({ status: 'unverified', reason: 'terminal_show_orphaned' }) as const);
    const result = await runSupervisedTaskLaunchAssistant({ ...launchInput('manager'), existingTerminal: worker.identity.id },
      deps({ readTerminalAttachment: attach }));
    expect(result).toMatchObject({ outcome: 'continue', observedCause: 'existing_terminal_project_unverified' });
    expect(attach).not.toHaveBeenCalled();
  });
});

describe('Issue #2874 explicit author start: GitHub-first PR continuation and first placement', () => {
  const pr = { prNumber: 42, branch: 'issue-1479-pr', head: 'a'.repeat(40) } as const;
  const placement = { id: 'repo::manager-worktree', path: '/tmp/exact-worktree' } as const;
  const managerHolder: WorkerAssignment = {
    schema: 'orchestrator-pack/worker-assignment/v1',
    projectId: 'orchestrator-pack', repository: 'chetwerikoff/orchestrator-pack',
    issueNumber: 1479, taskId: 'task-manager', assignmentId: 'manager-assignment',
    generation: 1, kind: 'local', provider: 'orca', bindingKey: 'dispatch-manager',
    role: 'orchestrator', createdAtUtc: '2026-11-23T00:00:00.000Z',
  };

  function authorHarness(options: {
    readonly prReads?: readonly EdgeResult<{ prNumber: number; branch: string; head: string } | null>[];
    readonly placementHeads?: readonly string[];
    readonly census?: readonly EdgeResult<true>[];
    readonly dispatch?: DispatchObservation[];
    readonly holder?: (call: number) => WorkerAssignment | null;
    readonly owners?: readonly EdgeResult<true>[];
  } = {}) {
    const events: string[] = [];
    const requests: Parameters<LaunchDependencies['prepareWorktree']>[0][] = [];
    const prReads = [...(options.prReads ?? [{ status: 'ok', value: null }])];
    const census = [...(options.census ?? [])];
    const owners = [...(options.owners ?? [])];
    let prepareCalls = 0;
    let holderCalls = 0;
    const base = deps({
      ...(options.dispatch ? { dispatch: options.dispatch } : {}),
      adapter: runtimeAdapter({ onSpawn: () => { events.push('spawn'); } }),
      onSupervised: () => { events.push('start'); },
    });
    const launchDeps: LaunchDependencies = {
      ...base,
      readCurrentAssignment: () => options.holder?.(holderCalls++) ?? null,
      observeAuthorPr: async () => {
        events.push('pr');
        return prReads.length > 1 ? prReads.shift()! : prReads[0]!;
      },
      resolveRestoreWorktree: async () => { events.push('resolve'); return { status: 'ok', value: placement }; },
      observeRestoreQuiescence: async () => {
        events.push('census');
        return census.shift() ?? { status: 'ok', value: true };
      },
      observeWorktreeOwners: async () => {
        events.push('owners');
        return owners.shift() ?? { status: 'ok', value: true };
      },
      prepareWorktree: async (request) => {
        events.push('prepare');
        requests.push(request);
        const head = options.placementHeads?.[prepareCalls] ?? options.placementHeads?.at(-1) ?? pr.head;
        prepareCalls += 1;
        if (request.worktreeSelector) {
          return { status: 'ok', value: { id: placement.id, selector: request.worktreeSelector, path: placement.path, setupWitness: 'proven_reuse' },
            evidence: { branch: pr.branch, head } };
        }
        return { status: 'ok', value: { id: 'repo::fresh', selector: 'id:repo::fresh', path: placement.path, setupWitness: 'same_invocation_complete' } };
      },
    };
    return { events, requests, launchDeps };
  }
  const fresh = (): LaunchInput => ({ ...launchInput('t2'), launchPurpose: 'author' });
  const selected = (): LaunchInput => {
    const { worktreeName: _name, ...rest } = launchInput('t2');
    return { ...rest, worktreeSelector: 'path:/tmp/exact-worktree', launchPurpose: 'author' };
  };

  it('omitted purpose keeps the ordinary worker start without any author GitHub read', async () => {
    const harness = authorHarness({ prReads: [{ status: 'ok', value: pr }] });
    const result = await runSupervisedTaskLaunchAssistant(launchInput('t2'), harness.launchDeps);
    expect(result.outcome).toBe('ready');
    expect(harness.events).not.toContain('pr');
    expect(harness.requests[0]).not.toHaveProperty('authorPr');
    expect(harness.requests[0]).not.toHaveProperty('authorFirstPlacement');
  });

  it.each([
    ['manager', { ...launchInput('manager'), launchPurpose: 'author' as const }],
    ['merge', { ...launchInput('t2'), workClass: 'merge' as const, launchPurpose: 'author' as const }],
    ['issue-less', (() => { const { issueNumber: _i, ...rest } = launchInput('t2'); return { ...rest, launchPurpose: 'author' as const }; })()],
    ['task-less', (() => { const { taskId: _t, ...rest } = launchInput('t2'); return { ...rest, launchPurpose: 'author' as const }; })()],
    ['unknown value', { ...launchInput('t2'), launchPurpose: 'reviewer' as unknown as 'author' }],
  ])('refuses an incompatible author purpose before any effect: %s', async (_name, input) => {
    const harness = authorHarness();
    const result = await runSupervisedTaskLaunchAssistant(input as LaunchInput, harness.launchDeps);
    expect(result).toMatchObject({ outcome: 'continue', observedCause: 'launch_purpose_invalid' });
    expect(harness.events).toEqual([]);
  });

  it('zero verified PRs admits the fresh author start; PR inventory is read before and after placement, before spawn', async () => {
    const harness = authorHarness();
    const result = await runSupervisedTaskLaunchAssistant(fresh(), harness.launchDeps);
    expect(result.outcome).toBe('ready');
    expect(harness.events).toEqual(['pr', 'prepare', 'pr', 'spawn', 'start']);
  });

  it('an existing PR is never continued by a fresh or PR-seeded --worktree-name branch', async () => {
    for (const baseBranch of [undefined, `origin/${pr.branch}`]) {
      const harness = authorHarness({ prReads: [{ status: 'ok', value: pr }] });
      const result = await runSupervisedTaskLaunchAssistant({ ...fresh(), ...(baseBranch ? { baseBranch } : {}) }, harness.launchDeps);
      expect(result).toMatchObject({ outcome: 'continue', stage: 'dispatch_admission_early',
        observedCause: 'author_pr_continuation_required',
        evidence: { prNumber: 42, branch: pr.branch, head: pr.head } });
      if (result.outcome !== 'continue') throw new Error('expected refusal');
      expect(result.nextAction.note).toContain('open no second PR');
      expect(harness.events).toEqual(['pr']);
    }
  });

  it('ambiguous or incomplete GitHub inventory fails closed with zero author effects', async () => {
    const refusal: EdgeResult<null> = { status: 'continue', cause: 'author_pr_link_ambiguous', actor: 'orchestrator',
      evidence: { prNumbers: [42, 43] }, nextAction: { kind: 'reconcile_worktree_setup', note: 'reconcile' } };
    const harness = authorHarness({ prReads: [refusal] });
    const result = await runSupervisedTaskLaunchAssistant(selected(), harness.launchDeps);
    expect(result).toMatchObject({ outcome: 'continue', observedCause: 'author_pr_link_ambiguous', evidence: { prNumbers: [42, 43] } });
    expect(harness.events).toEqual(['pr']);
  });

  it('continues the exact PR branch/head on a clean, unowned, quiescent manager worktree as first placement', async () => {
    const harness = authorHarness({ prReads: [{ status: 'ok', value: pr }] });
    const result = await runSupervisedTaskLaunchAssistant(selected(), harness.launchDeps);
    expect(result.outcome).toBe('ready');
    expect(harness.events).toEqual(['pr', 'resolve', 'census', 'owners', 'prepare', 'pr', 'resolve', 'prepare', 'census', 'owners', 'spawn', 'start']);
    expect(harness.requests[0]).toMatchObject({ authorFirstPlacement: true, authorPr: pr });
    expect(harness.requests[0]).not.toHaveProperty('reuseAssignment');
  });

  it('a moved PR head between reads refuses before spawn', async () => {
    const harness = authorHarness({ prReads: [{ status: 'ok', value: pr }, { status: 'ok', value: { ...pr, head: 'b'.repeat(40) } }] });
    const result = await runSupervisedTaskLaunchAssistant(selected(), harness.launchDeps);
    expect(result).toMatchObject({ outcome: 'continue', stage: 'dispatch_admission_final', observedCause: 'author_pr_head_changed' });
    expect(harness.events).not.toContain('spawn');
    expect(harness.events).not.toContain('start');
  });

  it('a changed local HEAD/status at the final recheck refuses before spawn', async () => {
    const harness = authorHarness({ placementHeads: [pr.head, 'c'.repeat(40)] });
    const result = await runSupervisedTaskLaunchAssistant(selected(), harness.launchDeps);
    expect(result).toMatchObject({ outcome: 'continue', stage: 'dispatch_admission_final', observedCause: 'author_first_placement_changed' });
    expect(harness.events).not.toContain('spawn');
  });

  it('a retained terminal or process refuses first placement with no prepare or spawn', async () => {
    const retained: EdgeResult<true> = { status: 'continue', cause: 'worktree_restore_target_terminal_retained', actor: 'operator',
      evidence: { terminalId: 'term-manager' }, nextAction: { kind: 'reconcile_worktree_setup', note: 'quiesce' } };
    const harness = authorHarness({ census: [retained] });
    const result = await runSupervisedTaskLaunchAssistant(selected(), harness.launchDeps);
    expect(result).toMatchObject({ outcome: 'continue', stage: 'dispatch_admission_early', observedCause: 'worktree_restore_target_terminal_retained' });
    expect(harness.events).toEqual(['pr', 'resolve', 'census']);
  });

  it('an active Dispatch on the new Task refuses before any author effect', async () => {
    const harness = authorHarness({ dispatch: [{ kind: 'present', dispatchId: 'dispatch-live', status: 'running' }] });
    const result = await runSupervisedTaskLaunchAssistant(selected(), harness.launchDeps);
    expect(result).toMatchObject({ outcome: 'continue', stage: 'dispatch_admission_early' });
    expect(harness.events).toEqual([]);
  });

  it('a live manager Issue holder is never transferred by inference: generic restoration still refuses', async () => {
    const harness = authorHarness({ holder: () => managerHolder });
    const result = await runSupervisedTaskLaunchAssistant(selected(), {
      ...harness.launchDeps,
      proveTerminalGone: async () => null,
    });
    expect(result).toMatchObject({ outcome: 'continue', stage: 'dispatch_admission_early', observedCause: 'worktree_restore_ownership_unproven' });
    expect(harness.events).not.toContain('prepare');
    expect(harness.events).not.toContain('spawn');
  });

  it('a live manager Dispatch of a different Issue that owns the selected worktree refuses first placement, early or final', async () => {
    const owned: EdgeResult<true> = { status: 'continue', cause: 'author_first_placement_worktree_owned', actor: 'orchestrator',
      evidence: { taskId: 'task-manager-other', dispatchId: 'dispatch-paused', issueNumber: 9999 },
      nextAction: { kind: 'reconcile_dispatch', note: 'retire the owner' } };
    const early = authorHarness({ owners: [owned] });
    expect(await runSupervisedTaskLaunchAssistant(selected(), early.launchDeps)).toMatchObject({
      outcome: 'continue', stage: 'dispatch_admission_early', observedCause: 'author_first_placement_worktree_owned',
      evidence: { issueNumber: 9999 } });
    expect(early.events).toEqual(['pr', 'resolve', 'census', 'owners']);
    const late = authorHarness({ owners: [{ status: 'ok', value: true }, owned] });
    expect(await runSupervisedTaskLaunchAssistant(selected(), late.launchDeps)).toMatchObject({
      outcome: 'continue', stage: 'dispatch_admission_final', observedCause: 'author_first_placement_worktree_owned' });
    expect(late.events).not.toContain('spawn');
    const { observeWorktreeOwners: _owners, ...withoutOwners } = authorHarness().launchDeps;
    expect(await runSupervisedTaskLaunchAssistant(selected(), withoutOwners)).toMatchObject({
      outcome: 'continue', observedCause: 'author_first_placement_unobserved' });
  });

  it('a holder that appears before start refuses first placement', async () => {
    const harness = authorHarness({ holder: (call) => call >= 2 ? managerHolder : null });
    const result = await runSupervisedTaskLaunchAssistant(selected(), harness.launchDeps);
    expect(result).toMatchObject({ outcome: 'continue', stage: 'dispatch_admission_final',
      observedCause: 'author_first_placement_holder_present', evidence: { taskId: 'task-manager' } });
    expect(harness.events).not.toContain('spawn');
  });
});

describe('Issue #2874 author PR observation and first-placement worktree route', () => {
  const request = { repository: 'chetwerikoff/orchestrator-pack', taskId: 'task-1', issueNumber: 2430, defaultBranch: 'main' };

  it('observes the unique same-repository Issue-closing PR, or null for none, and fails closed otherwise', async () => {
    const one = managerReuseFixture();
    expect(await observeAuthorPrWithOrca(request, one.worktreePath, one.execute)).toMatchObject({
      status: 'ok', value: { prNumber: 42, branch: 'manager-2024', head: '1'.repeat(40) } });
    expect(one.calls.every((args) => args[0] === 'gh')).toBe(true);
    const none = managerReuseFixture({ noPr: true });
    expect(await observeAuthorPrWithOrca(request, none.worktreePath, none.execute)).toMatchObject({ status: 'ok', value: null });
    for (const [fixture, cause] of [
      [managerReuseFixture({ duplicatePr: true }), 'author_pr_link_ambiguous'],
      [managerReuseFixture({ prListOk: false }), 'author_pr_inventory_unavailable'],
      [managerReuseFixture({ prViewOk: false }), 'author_pr_inventory_unavailable'],
      [managerReuseFixture({ prOverrides: { baseRefName: 'develop' } }), 'author_pr_head_mismatch'],
      [managerReuseFixture({ prOverrides: { headRepository: { nameWithOwner: 'fork/orchestrator-pack' } } }), 'author_pr_head_mismatch'],
      [managerReuseFixture({ prOverrides: { headRefOid: 'short' } }), 'author_pr_head_mismatch'],
    ] as const) {
      expect(await observeAuthorPrWithOrca(request, fixture.worktreePath, fixture.execute)).toMatchObject({ status: 'continue', cause });
    }
    const ambiguous = managerReuseFixture({ duplicatePr: true });
    expect(await observeAuthorPrWithOrca(request, ambiguous.worktreePath, ambiguous.execute))
      .toMatchObject({ evidence: { prNumbers: [42, 43] } });
  });

  const placementRequest = (overrides: Record<string, unknown> = {}) => ({
    ...request, worktreeSelector: 'path:/tmp/existing', authorFirstPlacement: true,
    authorPr: { prNumber: 42, branch: 'manager-2024', head: '1'.repeat(40) }, ...overrides,
  }) as Parameters<typeof prepareWorktreeWithOrca>[0];
  const mutating = (calls: readonly string[][]) => calls.some((args) => args[0] === 'git'
    && ['merge', 'fetch', 'checkout', 'switch', 'reset', 'branch', 'stash'].includes(args[1] ?? ''));

  it('admits a clean exact-branch/head first placement read-only, without a prior worker assignment', async () => {
    const fixture = managerReuseFixture();
    const placed = await prepareWorktreeWithOrca(placementRequest(), fixture.execute);
    expect(placed).toMatchObject({ status: 'ok', value: { id: 'repo::existing', path: '/tmp/existing', setupWitness: 'proven_reuse' },
      evidence: { branch: 'manager-2024', head: '1'.repeat(40), placement: 'author_first_placement', prNumber: 42 } });
    expect(mutating(fixture.calls)).toBe(false);
    const noPr = managerReuseFixture();
    const { authorPr: _pr, ...withoutPr } = placementRequest();
    expect(await prepareWorktreeWithOrca(withoutPr, noPr.execute)).toMatchObject({ status: 'ok', evidence: { placement: 'author_first_placement' } });
  });

  it.each([
    ['dirty status', { status: ' M file.ts\n' }, {}, 'author_first_placement_dirty'],
    ['local branch mismatch', {}, { authorPr: { prNumber: 42, branch: 'other-branch', head: '1'.repeat(40) } }, 'author_pr_local_placement_mismatch'],
    ['moved PR head', {}, { authorPr: { prNumber: 42, branch: 'manager-2024', head: '9'.repeat(40) } }, 'author_pr_local_placement_mismatch'],
    ['changed HEAD', { localHeadChanged: true }, {}, 'author_first_placement_local_changed'],
    ['shared branch', { sharedBranch: true }, {}, 'manager_worktree_branch_not_distinct'],
    ['wrong repository', { remoteUrl: 'git@github.com:other/repo.git' }, {}, 'manager_worktree_repository_identity_mismatch'],
    ['wrong worktree', { worktreeId: 'repo::other', worktreePath: '/tmp/other' }, {}, 'manager_worktree_selector_mismatch'],
    ['restoration request', {}, { reuseAssignment: { taskId: 'task-old' } }, 'author_first_placement_route_invalid'],
  ] as const)('refuses first placement: %s', async (_name, fixtureInput, overrides, cause) => {
    const fixture = managerReuseFixture(fixtureInput);
    const placed = await prepareWorktreeWithOrca(placementRequest(overrides), fixture.execute);
    expect(placed).toMatchObject({ status: 'continue', cause });
    expect(mutating(fixture.calls)).toBe(false);
  });

  it('observes every current project assignment (any Issue) against the selected worktree, failing closed', async () => {
    const root = mkdtempSync(join(tmpdir(), 'opk-2874-owners-'));
    const target = join(root, 'manager');
    const other = join(root, 'other');
    mkdirSync(target);
    mkdirSync(other);
    const assignment = (taskId: string, issueNumber: number): WorkerAssignmentRecord => ({
      schema: 'orchestrator-pack/worker-assignment/v1', projectId: 'orchestrator-pack', repository: 'chetwerikoff/orchestrator-pack',
      issueNumber, taskId, assignmentId: `a-${taskId}`, generation: 1, kind: 'local', provider: 'orca',
      bindingKey: `d-${taskId}`, role: 'orchestrator', createdAtUtc: '2026-11-23T00:00:00.000Z',
    } as WorkerAssignmentRecord);
    const inspector = (rows: Record<string, { status: string; worktreeId?: string; path?: string }>) => {
      const calls: string[][] = [];
      return { calls, inspect: async (args: readonly string[]) => {
        calls.push([...args]);
        const taskId = args[1] === 'dispatch-show' ? args[3]! : args[3]!.replace(/^d-/u, '');
        const row = rows[taskId];
        if (!row) return { ok: false, stdout: '', stderr: 'missing' };
        if (args[1] === 'dispatch-show') return { ok: true, stdout: okEnvelope({ dispatch: { id: `d-${taskId}`, taskId, status: row.status } }), stderr: '' };
        return { ok: true, stdout: okEnvelope({
          worker: row.worktreeId ? { worktree_id: row.worktreeId } : null,
          terminal: row.path ? { worktreePath: row.path } : null,
        }), stderr: '' };
      } };
    };
    const selectedWorktree = { id: 'repo::manager', path: target };
    try {
      const paused = inspector({ 'task-m': { status: 'paused', worktreeId: 'repo::manager' } });
      expect(await observeWorktreeOwnersWithOrca([assignment('task-m', 9999)], selectedWorktree, paused.inspect))
        .toMatchObject({ status: 'continue', cause: 'author_first_placement_worktree_owned',
          evidence: { taskId: 'task-m', issueNumber: 9999, dispatchStatus: 'paused' } });
      const byPath = inspector({ 'task-m': { status: 'running', path: target } });
      expect(await observeWorktreeOwnersWithOrca([assignment('task-m', 9999)], selectedWorktree, byPath.inspect))
        .toMatchObject({ status: 'continue', cause: 'author_first_placement_worktree_owned' });
      const elsewhere = inspector({ 'task-x': { status: 'running', worktreeId: 'repo::other', path: other },
        'task-done': { status: 'completed', worktreeId: 'repo::manager' } });
      expect(await observeWorktreeOwnersWithOrca([assignment('task-x', 1), assignment('task-done', 2)], selectedWorktree, elsewhere.inspect))
        .toEqual({ status: 'ok', value: true });
      expect(elsewhere.calls.filter((args) => args[1] === 'worker-show')).toHaveLength(1);
      // Stale assignment binding: the Task's current Dispatch is a different live one.
      const replaced = inspector({ 'task-r': { status: 'running', worktreeId: 'repo::other', path: other } });
      const replacedInspect = async (args: readonly string[]) => args[1] === 'dispatch-show'
        ? { ok: true, stdout: okEnvelope({ dispatch: { id: 'd-new', taskId: 'task-r', status: 'running' } }), stderr: '' }
        : replaced.inspect(args);
      expect(await observeWorktreeOwnersWithOrca([assignment('task-r', 5)], selectedWorktree, replacedInspect))
        .toMatchObject({ status: 'continue', cause: 'author_first_placement_owner_unproven', evidence: { currentDispatchId: 'd-new' } });
      const unreadableDispatch = async (args: readonly string[]) => args[1] === 'dispatch-show'
        ? { ok: false, stdout: '', stderr: 'unavailable' } : replaced.inspect(args);
      expect(await observeWorktreeOwnersWithOrca([assignment('task-r', 5)], selectedWorktree, unreadableDispatch))
        .toMatchObject({ status: 'continue', cause: 'author_first_placement_owner_unproven', evidence: { currentDispatchId: 'unobserved' } });
      const conflictingWorker = async (args: readonly string[]) => args[1] === 'worker-show'
        ? { ok: true, stdout: okEnvelope({ dispatch: { id: 'd-other' }, worker: { worktree_id: 'repo::other' } }), stderr: '' }
        : replaced.inspect(args);
      expect(await observeWorktreeOwnersWithOrca([assignment('task-r', 5)], selectedWorktree, conflictingWorker))
        .toMatchObject({ status: 'continue', cause: 'author_first_placement_owner_unproven' });
      const unknown = inspector({ 'task-u': { status: 'running' } });
      expect(await observeWorktreeOwnersWithOrca([assignment('task-u', 3)], selectedWorktree, unknown.inspect))
        .toMatchObject({ status: 'continue', cause: 'author_first_placement_owner_unproven' });
      const unreadable = inspector({});
      expect(await observeWorktreeOwnersWithOrca([assignment('task-gone', 4)], selectedWorktree, unreadable.inspect))
        .toMatchObject({ status: 'continue', cause: 'author_first_placement_owner_unproven' });
      expect(await observeWorktreeOwnersWithOrca(null, selectedWorktree, unreadable.inspect))
        .toMatchObject({ status: 'continue', cause: 'author_first_placement_owner_unproven' });
      expect(await observeWorktreeOwnersWithOrca([], selectedWorktree, unreadable.inspect)).toEqual({ status: 'ok', value: true });
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('parses --launch-purpose author only for t1|t2|t3 with --issue-number and --task', () => {
    const target = () => ({
      projectId: 'orchestrator-pack', repository: 'chetwerikoff/orchestrator-pack',
      primaryRoot: '/tmp/primary', defaultBranch: 'main',
    } as ReturnType<typeof import('../lib/target-context.ts').resolveTargetContext>);
    const base = ['--project', 'orchestrator-pack', '--work-class', 't2', '--issue-number', '2874', '--task', 'task-1', '--worktree', 'path:/tmp/w'];
    expect(parseLaunchAssistantCli([...base, '--launch-purpose', 'author'], profileEnv(), target)).toMatchObject({ launchPurpose: 'author' });
    expect(parseLaunchAssistantCli(base, profileEnv(), target)).not.toHaveProperty('launchPurpose');
    expect(() => parseLaunchAssistantCli([...base, '--launch-purpose', 'reviewer'], profileEnv(), target)).toThrow(/launch-purpose/u);
    expect(() => parseLaunchAssistantCli(['--project', 'orchestrator-pack', '--work-class', 't2', '--task', 'task-1', '--worktree', 'path:/tmp/w',
      '--launch-purpose', 'author'], profileEnv(), target)).toThrow(/launch-purpose/u);
    expect(() => parseLaunchAssistantCli(['--project', 'orchestrator-pack', '--work-class', 'manager', '--run', 'run-1', '--issue-number', '2874',
      '--task', 'task-1', '--worktree', 'path:/tmp/w', '--launch-purpose', 'author'], profileEnv(), target)).toThrow(/launch-purpose/u);
  });
});

describe('Class A AC1 partial launch reuses identity — Task-create and live assignment slice', () => {
  const exercise = async (mode: 'first' | 'lost-with-request' | 'lost-without-request' | 'multiple'
    | 'mismatched-name' | 'parallel' | 'parallel-competing' | 'failed-create' | 'pre-start-refused') => {
      const root = mkdtempSync(join(tmpdir(), 'opk-2972-ac1-'));
      try {
        const file = resolveWorkerAssignmentStorePath('orchestrator-pack', { ...process.env, OPK_BASE_DIR: root });
        const key = numberedLaunchIdentity('orchestrator-pack', 'chetwerikoff/orchestrator-pack', 1479, 'manager');
        expect(key.taskTitle).toBe('opk:orchestrator-pack#1479:orchestrator');
        expect(key.worktreeName).toBe('opk-orchestrator-pack-1479-orchestrator');
        const taskId = 'task-created';
        const calls: string[][] = [];
        const parallel = mode === 'parallel' || mode === 'parallel-competing';
        let releaseCreate!: () => void;
        let reachedCreate!: () => void;
        const atCreate = new Promise<void>((resolve) => { reachedCreate = resolve; });
        const createGate = new Promise<void>((resolve) => { releaseCreate = resolve; });
        let nativeExists = mode.startsWith('lost') || mode === 'multiple';
        let createFailed = false, startProbeFailed = false, nativeStarts = 0;
        if (mode.startsWith('lost')) {
          const acquired = await acquireWorkerLaunchIntent(file, key);
          if (!acquired.ok) throw new Error(acquired.reason);
          const recorded = await updateWorkerLaunchIntent(file, acquired.intent, {
            pendingMutation: 'task-create',
            ...(mode === 'lost-with-request' ? { request: { mutation: 'task-create', id: 'request-1' } } : {}),
          });
          if (!recorded.ok) throw new Error(recorded.reason);
          const store = readWorkerAssignmentStore(file)!;
          writeFileSync(file, JSON.stringify({ ...store, launchIntents: {
            '1479': { ...recorded.intent, owner: { ...recorded.intent.owner, pid: 2147483647 } },
          } }));
        }
        const launch = { ...launchInput('manager'), taskId: undefined, worktreeSelector: undefined,
          worktreeName: mode === 'mismatched-name' ? 'foreign-name' : undefined, managerBrief: 'new manager',
          env: { ...profileEnv(), OPK_BASE_DIR: root } };
        const spawn = vi.fn();
        const placements = vi.fn();
        const starts = vi.fn();
        // Model the adapter's exact persisted Task terminal lookup only for the new retry case.
        const adapter = runtimeAdapter({ onSpawn: () => {
          if (mode === 'pre-start-refused' && startProbeFailed) {
            expect(readWorkerAssignmentStore(file)?.launchIntents?.['1479']?.startPlacement)
              .toMatchObject({ terminalId: worker.identity.id, terminalGeneration: worker.identity.generation });
          } else spawn();
        } });
        Object.defineProperty(adapter, 'observeAssignmentLifecycle', { value: () => ({ status: 'ok', value: { kind: 'active', worker } }) });
        const dependencies: LaunchDependencies = {
          ...deps({ adapter }),
          assignmentStoreFile: file,
          readCurrentAssignment: (issue) => observeSelectedIssueAssignment(file, issue, key.projectId, key.repository),
          observeKeyedTasks: (runId, title) => observeKeyedLaunchTasksWithOrca(runId, title, async (args) => {
            calls.push([...args]);
            const rows = nativeExists ? [{ id: taskId, title: key.taskTitle, status: 'ready' }] : [];
            if (mode === 'multiple') rows.push({ id: 'extra-task', title: key.taskTitle, status: 'ready' });
            return { ok: true, stdout: okEnvelope({ runId, tasks: rows, truncated: false, totalCount: rows.length }) };
          }),
          createManagerTask: (runId, brief, options) => createManagerTaskWithOrca(runId, brief, async (args) => {
            calls.push([...args]);
            expect(readWorkerAssignmentStore(file)?.launchIntents?.['1479']).toMatchObject({
              worktreeName: key.worktreeName, pendingMutation: 'task-create', owner: { pid: process.pid },
            });
            if (parallel) {
              reachedCreate();
              await createGate;
            }
            if (mode === 'failed-create' && !createFailed) {
              createFailed = true;
              return { ok: false, stdout: '' };
            }
            nativeExists = true;
            return { ok: true, stdout: okEnvelope({ task: { id: taskId, title: key.taskTitle, status: 'ready' } }) };
          }, options),
          observeDispatch: async () => ({ status: 'ok', value: currentWorkerAssignment(file, 1479)
            ? { kind: 'present', dispatchId: 'dispatch-1', status: 'ready' } : { kind: 'absent' } }),
          resolveRestoreWorktree: async () => ({ status: 'ok', value: { id: 'repo::exact-worktree', path: worker.workspacePath } }),
          prepareWorktree: async (request) => {
            if (mode === 'pre-start-refused' && startProbeFailed) {
              expect(request.recoverPreparedWorktree).toBe(true);
              expect(request.launchIntent?.worktreePath).toBe(worker.workspacePath);
              return { status: 'ok', value: { id: 'repo::exact-worktree', selector: 'id:repo::exact-worktree',
                path: worker.workspacePath, setupWitness: 'proven_reuse' } };
            }
            placements(request);
            expect(request.worktreeName).toBe(key.worktreeName);
            expect((await request.beforeWorktreeCreate!()).status).toBe('ok');
            expect(readWorkerAssignmentStore(file)?.launchIntents?.['1479']).toMatchObject({
              taskId, pendingMutation: 'worktree-create', owner: { pid: process.pid },
            });
            return { status: 'ok', value: { id: 'repo::exact-worktree', selector: 'id:repo::exact-worktree',
              path: worker.workspacePath, setupWitness: 'same_invocation_complete' } };
          },
          runSupervisedStart: async (request) => {
            starts(request);
            expect(readWorkerAssignmentStore(file)?.launchIntents?.['1479']).toMatchObject({
              taskId, worktreePath: worker.workspacePath, pendingMutation: 'worker-start',
            });
            if (mode === 'pre-start-refused') {
              const fail = !startProbeFailed;
              startProbeFailed = true;
              expect(request.orcaArgs).toContain(worker.identity.id);
              return runSupervisedWorkerStart({ ...request, adapter,
                inspect: async argv => fail ? { ok: false, stdout: '' } : { ok: true, stdout: okEnvelope(argv[0] === 'terminal'
                  ? { terminal: { handle: worker.identity.id, worktreeId: 'repo::exact-worktree' } }
                  : { worktree: { id: 'repo::exact-worktree' } }) },
                execute: async () => {
                  nativeStarts++;
                  return { ok: true, stdout: okEnvelope({ taskId, dispatchId: 'dispatch-1', state: 'ready',
                    worktree: { id: 'repo::exact-worktree', path: worker.workspacePath }, terminal: { handle: worker.identity.id },
                    effects: [{ kind: 'worktree', action: 'reused', id: 'repo::exact-worktree' },
                      { kind: 'terminal', role: 'agent', action: 'reused', id: worker.identity.id },
                      { kind: 'dispatch_input', role: 'agent', state: 'accepted', id: worker.identity.id }] }) };
                },
              });
            }
            const published = await publishCurrentWorkerAssignment({
              file, projectId: key.projectId, repository: key.repository, issueNumber: 1479,
              taskId, bindingKey: 'dispatch-1', role: 'orchestrator', kind: 'local', provider: 'orca',
              launchIntent: request.launchIntent,
            });
            if (!published.ok) throw new Error(published.reason);
            return { ...readyStart(taskId), assignment: published.assignment };
          },
        };
        let result: Awaited<ReturnType<typeof runSupervisedTaskLaunchAssistant>>;
        let concurrentResult: typeof result | undefined;
        if (parallel) {
          let releaseStore!: () => void;
          let enteredStore!: () => void;
          const entered = new Promise<void>((resolve) => { enteredStore = resolve; });
          const lock = withCrashRecoverableFileLock(file + '.lock', 1, () => {
            enteredStore();
            return new Promise<void>((resolve) => { releaseStore = resolve; });
          });
          await entered;
          const first = runSupervisedTaskLaunchAssistant(launch, dependencies);
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(calls).toEqual([]);
          expect(readWorkerAssignmentStore(file)?.launchIntents).toBeUndefined();
          releaseStore();
          await lock;
          await atCreate;
          const bytesBefore = readFileSync(file, 'utf8');
          const beforeCensus = calls.filter((args) => args.includes('task-list')).length;
          expect(nativeExists).toBe(false);
          const second = runSupervisedTaskLaunchAssistant(mode === 'parallel-competing'
            ? { ...launchInput('t2'), issueNumber: 1479, worktreeSelector: undefined, worktreeName: undefined }
            : { ...launch, worktreeName: key.worktreeName }, dependencies);
          await new Promise<void>((resolve) => setImmediate(resolve));
          expect(readFileSync(file, 'utf8')).toBe(bytesBefore);
          expect(calls.filter((args) => args.includes('task-list'))).toHaveLength(beforeCensus);
          expect(placements).not.toHaveBeenCalled();
          releaseCreate();
          [result, concurrentResult] = await Promise.all([first, second]);
        } else {
          result = await runSupervisedTaskLaunchAssistant(launch, dependencies);
        }
        if (mode === 'failed-create' || mode === 'pre-start-refused') {
          expect(result.outcome).toBe('continue');
          const store = readWorkerAssignmentStore(file)!;
          const intent = store.launchIntents!['1479']!;
          if (mode === 'failed-create') {
            expect(intent).toMatchObject({ pendingMutation: 'task-create', runId: launch.runId });
            expect(nativeExists).toBe(false);
          } else {
            expect(intent.pendingMutation).toBeUndefined();
            expect(intent.startPlacement?.terminalId).toBe(worker.identity.id);
            expect(nativeStarts).toBe(0);
          }
          writeFileSync(file, JSON.stringify({ ...store, launchIntents: {
            '1479': { ...intent, owner: { ...intent.owner, pid: 2147483647 } },
          } }));
          result = await runSupervisedTaskLaunchAssistant(launch, dependencies);
        }
        if (mode === 'multiple' || mode === 'mismatched-name') {
          expect(result).toMatchObject({ outcome: 'continue',
            observedCause: mode === 'multiple' ? 'launch_task_ambiguous' : 'launch_worktree_name_mismatch',
            evidence: mode === 'multiple' ? { taskIds: [taskId, 'extra-task'] } : { requiredName: key.worktreeName },
          });
          expect(placements).not.toHaveBeenCalled();
          expect(spawn).not.toHaveBeenCalled();
          expect(starts).not.toHaveBeenCalled();
          expect(calls.filter((args) => args.includes('task-create'))).toEqual([]);
          return;
        }
        expect(result.outcome, JSON.stringify(result)).toBe('ready');
        const creates = calls.filter((args) => args.includes('task-create'));
        expect(creates).toHaveLength(mode === 'lost-without-request' ? 0 : mode === 'failed-create' ? 2 : 1);
        for (const args of creates) {
          expect(args).toContain('--task-title');
          expect(args[args.indexOf('--task-title') + 1]).toBe(key.taskTitle);
          if (mode === 'lost-with-request') expect(args[args.indexOf('--retry-request') + 1]).toBe('request-1');
          else expect(args).not.toContain('--retry-request');
        }
        expect(readWorkerAssignmentStore(file)?.launchIntents).toBeUndefined();
        const again = concurrentResult ?? await runSupervisedTaskLaunchAssistant({ ...launch, worktreeName: key.worktreeName }, dependencies);
        if (mode === 'parallel-competing') {
          expect(again).toMatchObject({ outcome: 'continue', observedCause: 'fresh_manager_issue_assignment_present' });
          expect(currentWorkerAssignment(file, 1479)).toMatchObject({ taskId, bindingKey: 'dispatch-1', role: 'orchestrator' });
        } else expect(again).toMatchObject({ outcome: 'ready', resources: {
          taskId, dispatchId: 'dispatch-1', worktreeId: 'repo::exact-worktree',
          worktreePath: worker.workspacePath, terminal: worker.identity,
        } });
        expect(placements).toHaveBeenCalledTimes(1);
        expect(spawn).toHaveBeenCalledTimes(1);
        expect(starts).toHaveBeenCalledTimes(mode === 'pre-start-refused' ? 2 : 1);
        if (mode === 'pre-start-refused') expect(nativeStarts).toBe(1);
        expect(readWorkerAssignmentStore(file)?.launchIntents).toBeUndefined();
      } finally { rmSync(root, { recursive: true, force: true }); }
  };
  it.each(['first', 'lost-with-request', 'lost-without-request', 'multiple', 'mismatched-name', 'failed-create', 'pre-start-refused'] as const)(
    'selects the exact native Task before placement: %s', exercise);
  it.each(['parallel', 'parallel-competing'] as const)(
    'Class A AC5 parallel launches wait and converge: %s', exercise, 15_000);

  it.each(['truncated', 'wrong-run', 'malformed', 'duplicate'] as const)(
    'never turns an incomplete Task census into zero: %s', async (kind) => {
      const task = { id: 'task-1', title: 'opk:p#1:worker', status: 'ready' };
      const result = await observeKeyedLaunchTasksWithOrca('run-1', task.title, async () => ({
        ok: true, stdout: okEnvelope({ runId: kind === 'wrong-run' ? 'run-2' : 'run-1',
          truncated: kind === 'truncated',
          tasks: kind === 'malformed' ? [{ id: 'task-1' }] : kind === 'duplicate' ? [task, task] : [] }),
      }));
      expect(result).toMatchObject({ status: 'continue', cause: 'launch_task_census_unavailable' });
    });

  it.each(['task_title-match', 'display_name-only-match'] as const)(
    'reads the keyed Task title from task_title on full rows: %s', async (kind) => {
      const key = 'opk:p#1:worker';
      const row = { id: 'task-1', run_id: 'run-1', status: 'ready',
        task_title: kind === 'task_title-match' ? key : 'opk:p#2:other', display_name: key };
      const result = await observeKeyedLaunchTasksWithOrca('run-1', key, async () => ({
        ok: true, stdout: okEnvelope({ runId: 'run-1', tasks: [row] }),
      }));
      expect(result).toEqual({ status: 'ok',
        value: kind === 'task_title-match' ? [{ taskId: 'task-1', status: 'ready' }] : [] });
    });
});


describe('Issue #2989 cancelled orphan retirement and fresh numbered admission', () => {
  it.each([
    'cancelled', 'crash-after-retirement', 'crash-after-create', 'failed', 'absent-result', 'ambiguous-result',
    'case-different', 'substring', 'missing-completion', 'wrong-run', 'incomplete-task-census',
    'incomplete-worker-census', 'live-successor', 'unknown-exit', 'conflicting-dispatch',
    'foreign-key', 'pending-mutation', 'pending-request', 'placement-retained', 'eperm',
    'owner-drift', 'intent-drift', 'assignment-drift', 'issue-assignment-drift', 'native-drift', 'pr-head-drift', 'pr-head-drift-during-final-history',
    'worker-not-failed', 'worker-not-exited', 'not-exact-worker', 'worker-count-conflict', 'owned',
    'snake-case', 'matching-aliases', 'camel-no-resource', 'resource-matching',
    'resource-handle-conflict', 'resource-dispatch-conflict',
    'camel-handle-conflict', 'camel-dispatch-conflict', 'camel-task-conflict', 'camel-run-conflict', 'camel-worktree-conflict',
    'dual-handle-camel-conflict', 'dual-handle-snake-conflict', 'dual-dispatch-camel-conflict', 'dual-dispatch-snake-conflict',
    'dual-task-conflict', 'dual-run-conflict', 'dual-worktree-camel-conflict', 'dual-worktree-snake-conflict',
    'dual-worktree-no-resource-conflict', 'null-handle-alias',
  ] as const)('uses only exact settled unowned cancellation: %s', async (mode) => {
    const root = mkdtempSync(join(tmpdir(), 'opk-2989-'));
    const key = numberedLaunchIdentity('orchestrator-pack', 'chetwerikoff/orchestrator-pack', 1479, 'manager');
    const file = resolveWorkerAssignmentStorePath(key.projectId, { OPK_BASE_DIR: root });
    const oldPath = join(root, 'retained-different-checkout');
    const newPath = join(root, key.worktreeName);
    mkdirSync(oldPath, { recursive: true });
    const dirty = join(oldPath, 'dirty.txt');
    writeFileSync(dirty, 'preserve exactly');
    const oldTask = 'synthetic-old-task', oldDispatch = 'synthetic-old-dispatch', newTask = 'synthetic-new-task';
    const newDispatch = 'dispatch-1', deadPid = 2147483647;
    const kill = process.kill.bind(process);
    const probe = vi.spyOn(process, 'kill').mockImplementation((pid, signal) => {
      if (pid === deadPid) throw Object.assign(new Error('synthetic owner probe'), { code: mode === 'eperm' ? 'EPERM' : 'ESRCH' });
      return kill(pid, signal);
    });
    try {
      const unrelated = await publishCurrentWorkerAssignment({ file, projectId: key.projectId, repository: key.repository,
        issueNumber: 1480, taskId: 'unrelated-task', bindingKey: 'unrelated-dispatch', role: 'worker', kind: 'local', provider: 'orca' });
      if (!unrelated.ok) throw new Error(unrelated.reason);
      const other = await acquireWorkerLaunchIntent(file, numberedLaunchIdentity(key.projectId, key.repository, 1481, 'manager'));
      if (!other.ok) throw new Error(other.reason);
      const otherSaved = await updateWorkerLaunchIntent(file, other.intent, {
        taskId: 'unrelated-pending-task', runId: 'unrelated-run', pendingMutation: 'worktree-create',
      });
      if (!otherSaved.ok) throw new Error(otherSaved.reason);
      const first = await acquireWorkerLaunchIntent(file, mode === 'foreign-key' ? { ...key, worktreeName: 'foreign-name' } : key);
      if (!first.ok) throw new Error(first.reason);
      const saved = await updateWorkerLaunchIntent(file, first.intent, {
        taskId: oldTask, runId: 'run-1',
        ...(mode === 'pending-mutation' ? { pendingMutation: 'worker-start' as const } : {}),
        ...(mode === 'pending-request' ? { request: { mutation: 'worker-start' as const, id: 'unresolved-request' } } : {}),
        ...(mode === 'placement-retained' ? { worktreePath: oldPath } : {}),
      });
      if (!saved.ok) throw new Error(saved.reason);
      const markDead = () => {
        const state = readWorkerAssignmentStore(file)!;
        const intent = state.launchIntents!['1479']!;
        writeFileSync(file, JSON.stringify({ ...state, launchIntents: { ...state.launchIntents,
          '1479': { ...intent, owner: { ...intent.owner, pid: deadPid } } } }));
      };
      markDead();
      const oldIntent = readWorkerAssignmentStore(file)!.launchIntents!['1479']!;
      if (mode === 'owned') {
        // An exact existing assignment remains the owner of a failed retry.
        const state = readWorkerAssignmentStore(file)!;
        const intents = { ...state.launchIntents };
        delete intents['1479'];
        writeFileSync(file, JSON.stringify({ ...state, launchIntents: intents }));
        const published = await publishCurrentWorkerAssignment({ file, projectId: key.projectId, repository: key.repository,
          issueNumber: 1479, taskId: oldTask, bindingKey: oldDispatch, kind: 'local', provider: 'orca', role: key.role });
        if (!published.ok) throw new Error(published.reason);
        const claim = await acquireWorkerLaunchIntent(file, key);
        if (!claim.ok) throw new Error(claim.reason);
        const updated = await updateWorkerLaunchIntent(file, claim.intent, { taskId: oldTask, runId: 'run-1' });
        if (!updated.ok) throw new Error(updated.reason);
        markDead();
      }
      const resultValue: unknown = mode === 'failed' ? 'failed' : mode === 'absent-result' ? undefined
        : mode === 'ambiguous-result' ? ['cancelled', 'failed'] : mode === 'case-different' ? 'Cancelled'
        : mode === 'substring' ? 'not cancelled' : 'cancelled';
      let freshExists = false, creates = 0, placements = 0, starts = 0, spawned = 0, changed = false;
      let interrupted = false, workerShowReads = 0, baseReads = 0;
      let headDriftedDuringFinalHistory = false;
      const newWorker = { ...worker, workspacePath: newPath };
      const dispatch = { id: oldDispatch, task_id: oldTask, run_id: 'run-1', status: 'failed' };
      // Native worktree identity is independent of both the canonical new
      // worktreeName and the historical checkout basename.
      const oldWorktreeId = 'synthetic-repo::native-old-id';
      const calls: string[][] = [];
      const execute = async (argv: readonly string[]) => {
        calls.push([...argv]);
        const ok = (result: Record<string, unknown>) => ({ ok: true, stdout: okEnvelope(result) });
        switch (argv[2]) {
          case 'task-list': {
            const tasks = [{ run_id: mode === 'wrong-run' ? 'foreign-run' : 'run-1', id: oldTask,
              task_title: key.taskTitle, status: 'failed', result: resultValue,
              ...(mode !== 'missing-completion' ? { completed_at: '2026-01-01T00:00:00Z' } : {}) }];
            return ok({ tasks: [...tasks, ...(freshExists ? [{ run_id: 'run-1', id: newTask, task_title: key.taskTitle, status: 'ready' }] : [])],
              truncated: mode === 'incomplete-task-census' });
          }
          case 'worker-list':
            return ok({ workers: [
              { taskId: oldTask, dispatchId: oldDispatch, dispatchStatus: 'failed', agentTerminalHandle: 'old-handle' },
              ...(mode === 'live-successor' ? [{ taskId: oldTask, dispatchId: 'other-dispatch', dispatchStatus: 'running' }] : []),
            ], page: { hasMore: mode === 'incomplete-worker-census' },
              ...(mode === 'worker-count-conflict' ? { totalCount: 2 } : {}) });
          case 'dispatch-show':
            return ok({ dispatch: mode === 'conflicting-dispatch' ? { ...dispatch, id: 'different-dispatch' } : dispatch });
          case 'worker-show': {
            workerShowReads++;
            // Advance the PR inside the native cancellation proof after placement,
            // not on a PR read or during an earlier pre-create census.
            if (mode === 'pr-head-drift-during-final-history' && placements > 0) {
              headDriftedDuringFinalHistory = true;
            }
            if (!changed && ['owner-drift', 'intent-drift', 'assignment-drift', 'issue-assignment-drift'].includes(mode)) {
              changed = true;
              const state = readWorkerAssignmentStore(file)!;
              if (mode === 'owner-drift' || mode === 'intent-drift') {
                writeFileSync(file, JSON.stringify({ ...state, launchIntents: { ...state.launchIntents,
                  '1479': mode === 'owner-drift' ? { ...oldIntent, owner: { ...oldIntent.owner, nonce: 'other-owner' } }
                    : { ...oldIntent, pendingMutation: 'worker-start' } } }));
              } else if (mode === 'issue-assignment-drift') {
                const competitor = await publishCurrentWorkerAssignment({ file, projectId: key.projectId, repository: key.repository,
                  issueNumber: 1482, taskId: 'competing-task', bindingKey: 'competing-dispatch', kind: 'local', provider: 'orca', role: key.role });
                if (!competitor.ok) throw new Error(competitor.reason);
                const now = readWorkerAssignmentStore(file)!;
                writeFileSync(file, JSON.stringify({ ...now, assignments: Object.fromEntries(Object.entries(now.assignments)
                  .map(([k, row]) => [k, row.taskId === 'competing-task' ? { ...row, issueNumber: 1479 } : row])) }));
              } else {
                // Inject an issue-less competing assignment through the real
                // publisher while the read-only native proof is in flight.
                const assigned = await publishCurrentWorkerAssignment({ file, projectId: key.projectId, repository: key.repository,
                  taskId: oldTask, bindingKey: oldDispatch, kind: 'local', provider: 'orca', role: key.role });
                expect(assigned.ok).toBe(true);
              }
            }
            const camel = {
              agentTerminalHandle: ['camel-handle-conflict', 'dual-handle-camel-conflict'].includes(mode) ? 'foreign-handle' : 'old-handle',
              dispatchId: ['camel-dispatch-conflict', 'dual-dispatch-camel-conflict'].includes(mode) ? 'foreign-dispatch' : oldDispatch,
              worktreeId: ['camel-worktree-conflict', 'dual-worktree-camel-conflict'].includes(mode) ? 'foreign-worktree' : oldWorktreeId,
              ...(mode === 'camel-task-conflict' ? { taskId: 'foreign-task' } : {}),
              ...(mode === 'camel-run-conflict' ? { runId: 'foreign-run' } : {}),
              ...(mode === 'dual-task-conflict' ? { taskId: oldTask } : {}),
              ...(mode === 'dual-run-conflict' ? { runId: 'run-1' } : {}),
            };
            const snake = {
              agent_terminal_handle: mode === 'null-handle-alias' ? null : mode === 'dual-handle-snake-conflict' ? 'foreign-handle' : 'old-handle',
              dispatch_id: mode === 'dual-dispatch-snake-conflict' ? 'foreign-dispatch' : oldDispatch,
              task_id: mode === 'dual-task-conflict' ? 'foreign-task' : oldTask,
              run_id: mode === 'dual-run-conflict' ? 'foreign-run' : 'run-1',
              worktree_id: ['dual-worktree-snake-conflict', 'dual-worktree-no-resource-conflict'].includes(mode) ? 'foreign-worktree' : oldWorktreeId,
            };
            return ok({ dispatch, worker: { state: mode === 'worker-not-failed' ? 'running' : 'failed',
              stage: mode === 'worker-not-exited' ? 'process_running' : 'process_exited',
              ...(mode === 'snake-case' ? {} : camel),
              ...(mode === 'snake-case' || mode === 'matching-aliases' || mode.startsWith('dual-') || mode === 'null-handle-alias' ? snake : {}) },
              observation: { status: mode === 'unknown-exit' ? 'unknown'
                : mode === 'native-drift' && workerShowReads >= 3 ? 'live' : 'exited', exactWorker: mode !== 'not-exact-worker' },
              terminal: { handle: 'old-handle', incarnationId: 'old-incarnation', worktreePath: oldPath },
              ...(['camel-no-resource', 'dual-worktree-no-resource-conflict'].includes(mode) ? {} : {
                terminalResource: {
                  terminalHandle: mode === 'resource-handle-conflict' ? 'foreign-handle' : 'old-handle',
                  worktreeId: oldWorktreeId, ownerDispatchId: oldDispatch,
                  ...(['resource-matching', 'resource-handle-conflict', 'resource-dispatch-conflict'].includes(mode)
                    ? { dispatchId: mode === 'resource-dispatch-conflict' ? 'foreign-dispatch' : oldDispatch } : {}),
                },
              }) });
          }
          case 'task-create':
            creates++;
            expect(readWorkerAssignmentStore(file)?.launchIntents?.['1479']).toMatchObject({ runId: 'run-1', pendingMutation: 'task-create' });
            expect(readWorkerAssignmentStore(file)?.launchIntents?.['1479']?.taskId).toBeUndefined();
            freshExists = true;
            if (mode === 'crash-after-create' && !interrupted) {
              interrupted = true;
              throw new Error('synthetic crash after native create');
            }
            return ok({ task: { id: newTask, title: key.taskTitle, status: 'ready' } });
          default: throw new Error('unexpected native effect: ' + argv.join(' '));
        }
      };
      const adapter = runtimeAdapter({ worker: newWorker, onSpawn: () => { spawned++; } });
      Object.defineProperty(adapter, 'observeAssignmentLifecycle', { value: () => ({ status: 'ok', value: { kind: 'active', worker: newWorker } }) });
      const retry = vi.fn(async () => ({ status: 'continue', cause: 'synthetic_owned_retry', actor: 'orchestrator',
        nextAction: { kind: 'reconcile_dispatch', note: 'owned retry' } }) as const);
      const dependencies: LaunchDependencies = {
        ...deps({ adapter }),
        assignmentStoreFile: file,
        readCurrentAssignment: issue => observeSelectedIssueAssignment(file, issue, key.projectId, key.repository),
        observeKeyedTasks: (run, title) => observeKeyedLaunchTasksWithOrca(run, title, execute),
        createManagerTask: (run, brief, options) => createManagerTaskWithOrca(run, brief, execute, options),
        observeFreshManagerBase: async () => {
          if (mode === 'crash-after-retirement' && !interrupted) {
            interrupted = true;
            expect(readWorkerAssignmentStore(file)?.launchIntents?.['1479']?.taskId).toBeUndefined();
            throw new Error('synthetic crash after retirement');
          }
          // The unique old PR is a seed, never an authorization to reuse its dirty checkout.
          baseReads++;
          return { status: 'ok', value: { prNumber: 8, branch: 'old-pr',
            head: ((mode === 'pr-head-drift' && baseReads > 1) || headDriftedDuringFinalHistory ? 'b' : 'a').repeat(40) } };
        },
        observeDispatch: async task => ({ status: 'ok', value: task === oldTask
          ? { kind: 'present', dispatchId: oldDispatch, status: 'failed' }
          : currentWorkerAssignment(file, 1479) ? { kind: 'present', dispatchId: newDispatch, status: 'ready' } : { kind: 'absent' } }),
        prepareOwnedExactRetry: retry,
        resolveRestoreWorktree: async () => ({ status: 'ok', value: { id: 'repo::new', path: newPath } }),
        prepareWorktree: async request => {
          expect(request.taskId).toBe(newTask);
          expect(request.worktreeName).toBe(key.worktreeName);
          expect((await request.beforeWorktreeCreate!()).status).toBe('ok');
          placements++;
          mkdirSync(newPath, { recursive: true });
          return { status: 'ok', value: { id: 'repo::new', selector: 'id:repo::new', path: newPath,
            setupWitness: 'same_invocation_complete' } };
        },
        runSupervisedStart: async request => {
          starts++;
          const assigned = await publishCurrentWorkerAssignment({ file, projectId: key.projectId, repository: key.repository,
            issueNumber: 1479, taskId: newTask, bindingKey: newDispatch, role: key.role, kind: 'local', provider: 'orca',
            launchIntent: request.launchIntent });
          if (!assigned.ok) throw new Error(assigned.reason);
          return { ...readyStart(newTask), assignment: assigned.assignment };
        },
      };
      const launch = { ...launchInput('manager'), taskId: undefined, worktreeSelector: undefined,
        worktreeName: key.worktreeName, managerBrief: 'separately authorized fresh brief',
        env: { ...profileEnv(), OPK_BASE_DIR: root } };
      const success = ['cancelled', 'crash-after-retirement', 'crash-after-create',
        'snake-case', 'matching-aliases', 'camel-no-resource', 'resource-matching'].includes(mode);
      if (mode.startsWith('crash-')) {
        await expect(runSupervisedTaskLaunchAssistant(launch, dependencies)).rejects.toThrow('synthetic crash');
        markDead();
      }
      const result = await runSupervisedTaskLaunchAssistant(launch, dependencies);
      expect(result.outcome, JSON.stringify(result)).toBe(success ? 'ready' : 'continue');
      if (success) {
        expect(currentWorkerAssignment(file, 1479)).toMatchObject({ taskId: newTask, bindingKey: newDispatch });
        expect(readWorkerAssignmentStore(file)?.launchIntents?.['1479']).toBeUndefined();
        const again = await runSupervisedTaskLaunchAssistant(launch, dependencies);
        expect(again.outcome, JSON.stringify(again)).toBe('ready');
        expect([creates, placements, spawned, starts]).toEqual([1, 1, 1, 1]);
      } else if (mode === 'pr-head-drift' || mode === 'pr-head-drift-during-final-history') {
        if (mode === 'pr-head-drift-during-final-history') expect(headDriftedDuringFinalHistory).toBe(true);
        expect(result).toMatchObject({ observedCause: 'fresh_pr_head_changed' });
        expect([creates, placements, spawned, starts]).toEqual([1, 1, 0, 0]);
        expect(readWorkerAssignmentStore(file)?.launchIntents?.['1479']?.taskId).toBe(newTask);
      } else {
        expect([creates, placements, spawned, starts]).toEqual([0, 0, 0, 0]);
        expect(readWorkerAssignmentStore(file)?.launchIntents?.['1479']?.taskId).toBe(mode === 'native-drift' ? undefined : oldTask);
        if (mode === 'resource-handle-conflict' || mode === 'resource-dispatch-conflict') {
          expect(readWorkerAssignmentStore(file)?.launchIntents?.['1479']).toEqual(oldIntent);
          expect(currentWorkerAssignment(file, 1479)).toBeFalsy();
        }
        if (mode === 'owned') expect(retry).toHaveBeenCalledTimes(1);
        if (mode === 'eperm') expect(calls).toEqual([]);
        if (mode === 'intent-drift') expect(readWorkerAssignmentStore(file)?.launchIntents?.['1479']?.pendingMutation).toBe('worker-start');
        if (mode === 'issue-assignment-drift') expect(currentWorkerAssignment(file, 1479)?.taskId).toBe('competing-task');
      }
      expect(currentWorkerAssignment(file, 1480)).toEqual(unrelated.assignment);
      expect(readWorkerAssignmentStore(file)?.launchIntents?.['1481']).toEqual(otherSaved.intent);
      expect(readFileSync(dirty, 'utf8')).toBe('preserve exactly');
      expect(calls.every(args => ['task-list', 'worker-list', 'dispatch-show', 'worker-show', 'task-create'].includes(args[2]!))).toBe(true);
    } finally { probe.mockRestore(); rmSync(root, { recursive: true, force: true }); }
  }, 20_000);
});

describe('Class A AC1 partial launch reuses identity — committed start before publication', () => {
  it.each(['lost-start', 'lost-start-request', 'provider-owned-start', 'pre-upgrade-keyed-start',
    'foreign-path-owner', 'wrong-run', 'live-unready', 'incomplete-census'] as const)(
    'recovers only the unique exact native live binding: %s', async (mode) => {
      const root = mkdtempSync(join(tmpdir(), 'opk-2972-start-recovery-'));
      try {
        const file = resolveWorkerAssignmentStorePath('orchestrator-pack', { ...process.env, OPK_BASE_DIR: root });
        const key = numberedLaunchIdentity('orchestrator-pack', 'chetwerikoff/orchestrator-pack', 1479, 'manager');
        const taskId = 'task-committed';
        const dispatchId = 'dispatch-committed';
        const path = join(root, 'native-chosen-root', key.worktreeName);
        const nativeWorker = { ...worker, workspacePath: path };
        const treeId = 'repo::actual-native-worktree';
        if (mode !== 'pre-upgrade-keyed-start') {
          const acquired = await acquireWorkerLaunchIntent(file, key);
          if (!acquired.ok) throw new Error(acquired.reason);
          const updated = await updateWorkerLaunchIntent(file, acquired.intent, {
            taskId, pendingMutation: 'worker-start',
            ...(mode === 'provider-owned-start' ? {} : { worktreePath: path }),
            ...(mode === 'lost-start-request' ? {
              request: { mutation: 'worker-start', id: 'request-committed' },
              startPlacement: { terminalId: nativeWorker.identity.id, terminalGeneration: nativeWorker.identity.generation,
                worktreeSelector: 'id:' + treeId },
            } : {}),
          });
          if (!updated.ok) throw new Error(updated.reason);
          writeFileSync(file, JSON.stringify({ ...readWorkerAssignmentStore(file)!, launchIntents: {
            '1479': { ...updated.intent, owner: { ...updated.intent.owner, pid: 2147483647 } },
          } }));
        }
        const effects: string[] = [];
        const calls: string[][] = [];
        const adapter = runtimeAdapter({ worker: nativeWorker, onSpawn: () => effects.push('terminal') });
        Object.defineProperty(adapter, 'observeAssignmentLifecycle', { value: () => ({ status: 'ok',
          value: mode === 'live-unready' ? { kind: 'live_unready', identity: nativeWorker.identity }
            : { kind: 'active', worker: nativeWorker } }) });
        const execute = async (args: readonly string[]) => {
          calls.push([...args]);
          const ok = (result: unknown) => ({ ok: true, stdout: okEnvelope(result), stderr: '' });
          const row = { taskId, dispatchId, dispatchStatus: 'dispatched', agentTerminalHandle: nativeWorker.identity.id };
          if (args[0] === 'orca' && args[2] === 'worker-start') {
            expect(args).toContain('--retry-request');
            expect(args[args.indexOf('--retry-request') + 1]).toBe('request-committed');
            expect(args[args.indexOf('--terminal') + 1]).toBe(nativeWorker.identity.id);
            expect(args[args.indexOf('--worktree') + 1]).toBe('id:' + treeId);
            expect(readWorkerAssignmentStore(file)?.launchIntents?.['1479']?.owner.pid).toBe(process.pid);
            return ok({ taskId, dispatchId, state: 'ready' });
          }
          if (args[0] === 'orca' && args[2] === 'worker-list') {
            if (mode === 'incomplete-census') return ok({ workers: [row], page: { hasMore: true } });
            return ok({ workers: mode === 'foreign-path-owner' ? [row, {
              ...row, taskId: 'foreign-task', dispatchId: 'foreign-dispatch', agentTerminalHandle: 'foreign-terminal',
            }] : [row], page: { hasMore: false } });
          }
          if (args[0] === 'orca' && args[2] === 'dispatch-show') return ok({ dispatch: { id: dispatchId, taskId, status: 'dispatched' } });
          if (args[0] === 'orca' && args[2] === 'worker-show') {
            const foreign = args.includes('foreign-dispatch');
            return ok({ dispatch: { id: foreign ? 'foreign-dispatch' : dispatchId,
              taskId: foreign ? 'foreign-task' : taskId, runId: mode === 'wrong-run' ? 'foreign-run' : 'run-1', status: 'dispatched' },
              observation: { exactWorker: true, status: 'live' }, terminal: {
                handle: foreign ? 'foreign-terminal' : nativeWorker.identity.id,
                incarnationId: nativeWorker.identity.generation, worktreePath: path,
              } });
          }
          if (args[0] === 'orca' && args[2] === 'show') {
            expect(args).toContain('path:' + path);
            return ok({ worktree: { id: treeId, path } });
          }
          if (args[0] === 'git' && args[1] === 'rev-parse') return { ok: true, stdout: path + '\n' };
          if (args[0] === 'git' && args[1] === 'remote') return { ok: true, stdout: 'https://github.com/' + key.repository + '.git\n' };
          if (args[0] === 'git' && args[1] === 'worktree') return { ok: true,
            stdout: 'worktree ' + path + '\nHEAD ' + 'a'.repeat(40) + '\nbranch refs/heads/owned-1479\n\n' };
          throw new Error('Unexpected read ' + args.join(' '));
        };
        const result = await runSupervisedTaskLaunchAssistant({
          ...launchInput('manager'), taskId: undefined, worktreeSelector: undefined, worktreeName: undefined, managerBrief: 'same launch',
        }, {
          ...deps({ adapter, onManagerCreate: () => effects.push('task'), onWorktree: () => effects.push('worktree'),
            onSupervised: () => effects.push('start') }),
          assignmentStoreFile: file,
          readCurrentAssignment: (issue) => observeSelectedIssueAssignment(file, issue, key.projectId, key.repository),
          observeKeyedTasks: async () => ({ status: 'ok', value: [{ taskId, status: 'dispatched' }] }),
          observeDispatch: async () => ({ status: 'ok', value: { kind: 'present', dispatchId, status: 'dispatched' } }),
          replayOwnedStart: (intent) => replayOwnedStartWithOrca(intent, execute),
          observeRecoveredLaunch: (intent, id, runId, selector) => observeRecoveredLaunchWithOrca(intent, id, runId, selector, adapter, execute),
        });
        expect(effects).toEqual([]);
        const positive = ['lost-start', 'lost-start-request', 'provider-owned-start', 'pre-upgrade-keyed-start'].includes(mode);
        if (positive) {
          expect(result).toMatchObject({ outcome: 'ready', resources: { taskId, dispatchId, worktreeId: treeId,
            worktreePath: path, terminal: nativeWorker.identity } });
          expect(currentWorkerAssignment(file, 1479)).toMatchObject({ taskId, bindingKey: dispatchId, role: key.role });
          expect(readWorkerAssignmentStore(file)?.launchIntents).toBeUndefined();
        } else {
          expect(result).toMatchObject({ outcome: 'continue' });
          expect(currentWorkerAssignment(file, 1479)).toBeNull();
          expect(readWorkerAssignmentStore(file)?.launchIntents?.['1479']).toMatchObject({ taskId, owner: { pid: process.pid } });
        }
        expect(calls.filter((args) => args.includes('worker-start'))).toHaveLength(mode === 'lost-start-request' ? 1 : 0);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });
});


describe('Class A AC4 same Task restart and rebind — exact-terminal predecessor preparation', () => {
  it.each(['failed', 'ready', 'dispatched', 'blocked', 'completed', 'unknown-route', 'live-failed'] as const)(
    'holds the existing claim through native predecessor recovery: %s', async (mode) => {
      const root = mkdtempSync(join(tmpdir(), 'opk-2972-retry-'));
      try {
        const key = numberedLaunchIdentity('orchestrator-pack', 'chetwerikoff/orchestrator-pack', 1479, 'manager');
        const file = resolveWorkerAssignmentStorePath(key.projectId, { ...process.env, OPK_BASE_DIR: root });
        const path = join(root, 'observed', key.worktreeName);
        const id = 'repo::observed-worktree';
        const taskId = 'task-owned';
        const dispatchId = 'dispatch-predecessor';
        const prior = await publishCurrentWorkerAssignment({ file, projectId: key.projectId, repository: key.repository,
          issueNumber: key.issueNumber, taskId, bindingKey: dispatchId, role: key.role, kind: 'local', provider: 'orca' });
        if (!prior.ok) throw new Error(prior.reason);
        const claim = await acquireWorkerLaunchIntent(file, key);
        if (!claim.ok) throw new Error(claim.reason);
        const recorded = await updateWorkerLaunchIntent(file, claim.intent, { taskId, worktreePath: path });
        if (!recorded.ok) throw new Error(recorded.reason);
        let state: string = mode === 'live-failed' || mode === 'unknown-route' ? 'failed' : mode;
        let live = mode === 'live-failed';
        const events: string[] = [];
        const stillCurrent = () => readWorkerAssignmentStore(file)?.launchIntents?.['1479']?.owner.nonce === claim.intent.owner.nonce
          && currentWorkerAssignment(file, 1479)?.assignmentId === prior.assignment.assignmentId;
        const execute = async (args: readonly string[]) => {
          const ok = (result: unknown) => ({ ok: true, stdout: okEnvelope(result) });
          const dispatch = { id: dispatchId, taskId, runId: 'run-1', status: 'failed' };
          if (args[2] === 'dispatch-show') return ok({ dispatch });
          if (args[2] === 'worker-show') return ok({ dispatch,
            worker: { worktree_id: id, agent_terminal_handle: 'term-old',
              startOptions: mode === 'unknown-route' ? {} : { terminal: 'term-old', agent: null } },
            terminalResource: { ownershipState: 'external', retainedReason: 'external_terminal',
              originDispatchId: dispatchId, ownerDispatchId: dispatchId, worktreeId: id, terminalHandle: 'term-old' },
            observation: { exactWorker: live, status: live ? 'live' : 'missing' },
            terminal: live ? { handle: 'term-old', incarnationId: 'old-generation', worktreePath: path } : null });
          if (args[2] === 'task-list') return ok({ runId: 'run-1', tasks: [{ id: taskId, status: state, title: key.taskTitle }] });
          if (args[2] === 'worker-stop') {
            expect(args).toContain(dispatchId); expect(stillCurrent()).toBe(true);
            events.push('stop'); live = false; return ok({});
          }
          if (args[2] === 'task-update') {
            expect(args).toEqual(['orca', 'orchestration', 'task-update', '--id', taskId, '--status', 'failed', '--result', 'cancelled', '--json']);
            expect(stillCurrent()).toBe(true); events.push('cancel'); state = 'failed'; return ok({});
          }
          if (args[0] === 'orca' && args[2] === 'show') return ok({ worktree: { id, path } });
          if (args[0] === 'git' && args[1] === 'rev-parse') return { ok: true, stdout: path + '\n' };
          if (args[0] === 'git' && args[1] === 'remote') return { ok: true, stdout: 'https://github.com/' + key.repository + '.git\n' };
          if (args[0] === 'git' && args[1] === 'worktree') return { ok: true,
            stdout: 'worktree ' + path + '\nHEAD ' + 'a'.repeat(40) + '\nbranch refs/heads/owned-1479\n\n' };
          throw new Error('Unexpected native command: ' + args.join(' '));
        };
        const recovered = await prepareOwnedExactRetryWithOrca(prior.assignment, recorded.intent, 'run-1', undefined, stillCurrent,
          async (observedPath) => {
            expect(observedPath).toBe(path); expect(stillCurrent()).toBe(true);
            expect(live).toBe(false); events.push('quiescence'); return { status: 'ok', value: true };
          }, execute);
        if (mode === 'completed' || mode === 'unknown-route') {
          expect(recovered.status).toBe('continue'); expect(events).toEqual([]);
        } else {
          expect(recovered).toMatchObject({ status: 'ok', value: { id, path } });
          expect(events).toEqual(mode === 'live-failed' ? ['stop', 'quiescence'] : mode === 'failed'
            ? ['quiescence'] : ['quiescence', 'cancel']);
        }
        expect(stillCurrent()).toBe(true);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });
});


describe('Class A AC4 same Task restart and rebind — launch and real publication seam', () => {
  it.each([
    ['exact', 'failed'], ['exact', 'ready'], ['exact', 'dispatched'], ['exact', 'blocked'],
    ['provider', 'failed'], ['provider', 'ready'], ['provider', 'dispatched'], ['provider', 'blocked'],
    ['exact', 'gone-ready'], ['provider', 'gone-ready'], ['exact', 'live-failed'], ['provider', 'live-failed'],
    ['exact', 'native-refused'], ['provider', 'native-refused'], ['exact', 'admission-failed'],
    ['exact', 'live-ready'], ['provider', 'live-ready'],
    ['exact', 'not-sent'], ['exact', 'not-sent-foreign-terminal'], ['exact', 'not-sent-stale-generation'],
    ['exact', 'not-sent-process'], ['exact', 'not-sent-stale-tuple'],
    ['exact', 'not-sent-opencode'], ['exact', 'not-sent-opencode-baseline'],
    ['exact', 'not-sent-repaint'], ['exact', 'not-sent-stale-heartbeat'], ['exact', 'not-sent-null-heartbeat'],
    ['exact', 'not-sent-absent-placement'], ['exact', 'not-sent-missing-record'],
    ['exact', 'not-sent-foreign-owner'], ['exact', 'not-sent-missing-pane'],
    ['exact', 'not-sent-race'], ['exact', 'not-sent-pending'], ['exact', 'not-sent-ambiguous'], ['exact', 'not-sent-bound'],
  ] as const)('%s / %s', async (route, scenario) => {
    const root = mkdtempSync(join(tmpdir(), 'opk-2972-ac4-'));
    try {
      const openCode = scenario === 'not-sent-opencode' || scenario === 'not-sent-opencode-baseline';
      const env = { ...(openCode ? opencodeProfileEnv('manager') : profileEnv()), OPK_BASE_DIR: root, OPK_WAKE_SUPERVISOR_STATE_DIR: root };
      const key = numberedLaunchIdentity('orchestrator-pack', 'chetwerikoff/orchestrator-pack', 1479, 'manager');
      const file = resolveWorkerAssignmentStorePath(key.projectId, env);
      const taskId = 'task-1', predecessor = 'dispatch-old', successor = 'dispatch-new', id = 'repo::native-worktree';
      const path = join(root, 'actual-native-root', key.worktreeName);
      const oldWorker: RuntimeWorker = { ...worker, workspacePath: path, identity: { runtime: 'orca', id: 'term-old', generation: 'old-gen' } };
      const nextWorker: RuntimeWorker = { ...worker, workspacePath: path };
      const provider = route === 'provider';
      const notSent = scenario.startsWith('not-sent');
      if (notSent) mkdirSync(path, { recursive: true });
      let rerunning = false;
      let retryCensusCount = 0;
      const retryProc = foregroundPaneProcFixture(path, nextWorker.identity.id);
      let creates = 0;
      let createdCommand = '';
      let baselinePrompt = 'original baseline';
      const contextualProbe: Parameters<typeof finalizeOpenCodeExecutorProfile>[2] = async (args, _timeout, probeEnv) => {
        if (args[2] === 'config') return { ok: true, stdout: '{"default_agent":"build"}', stderr: '' };
        if (args[2] === 'paths') return { ok: true, stdout: probeEnv?.XDG_STATE_HOME ?? '', stderr: '' };
        const baseline = { name: 'build', mode: 'primary', prompt: baselinePrompt, permission: [] };
        if (!probeEnv?.OPENCODE_CONFIG_CONTENT) return { ok: true, stdout: JSON.stringify(baseline), stderr: '' };
        const overlay = JSON.parse(probeEnv.OPENCODE_CONFIG_CONTENT);
        const agent = overlay.agent[args[3]!];
        return { ok: true, stdout: JSON.stringify({ ...baseline, ...agent,
          model: { providerID: 'opencode', modelID: agent.model ?? 'fixture-opencode-model' },
        }), stderr: '' };
      };
      let nativeTitle = 'opk-manager-' + taskId;
      let nativePresent = true;
      let lateRace = false;
      let heartbeat: 'fresh' | 'stale' | 'null' = 'fresh';
      const successfulRetry = ['not-sent', 'not-sent-opencode', 'not-sent-repaint', 'not-sent-stale-heartbeat', 'not-sent-null-heartbeat'].includes(scenario);
      const delayed = scenario === 'not-sent-stale-heartbeat' || scenario === 'not-sent-null-heartbeat';
      const ownershipPath = join(root, 'launch-task-terminals', createHash('sha256').update(nativeTitle).digest('hex') + '.json');
      const nativeTerminal = () => ({ handle: nextWorker.identity.id,
        incarnationId: lateRace ? 'raced-incarnation' : nextWorker.identity.generation,
        worktreePath: path, worktreeId: id, title: nativeTitle, command: createdCommand, status: 'running' });
      const makeNative = () => new OrcaTaskRuntimeAdapter({ env, runJson: ((argv: readonly string[]): OrcaJsonResponse => {
        const operation = argv.slice(0, 2).join(' ');
        if (operation === 'orchestration worker-show') return { ok: true, result: show(argv[argv.indexOf('--dispatch') + 1]!) };
        if (operation === 'terminal list') return { ok: true, result: {
          totalCount: creates && nativePresent ? 1 : 0, truncated: false, terminals: creates && nativePresent ? [nativeTerminal()] : [],
        } };
        if (operation === 'terminal create') {
          expect(argv[argv.indexOf('--title') + 1]).toBe('opk-manager-' + taskId);
          expect(argv[argv.indexOf('--worktree') + 1]).toBe(path);
          creates += 1; events.push('spawn');
          createdCommand = String(argv[argv.indexOf('--command') + 1] ?? '');
          return { ok: true, result: { terminal: nativeTerminal() } };
        }
        if (operation === 'terminal show' && creates && nativePresent) return { ok: true, result: { terminal: nativeTerminal() } };
        if (operation === 'terminal read' && creates && nativePresent) return { ok: true, result: {
          terminal: { handle: nextWorker.identity.id, status: 'running', source: 'screen',
            tail: ['Acknowledged; waiting for instructions.'], nextCursor: '1' },
        } };
        return { ok: false, error: { code: 'unexpected_operation', message: operation } };
      }) as never });
      let native = makeNative();
      const initialStatus = ['gone-ready', 'live-ready'].includes(scenario) ? 'ready'
        : notSent || ['live-failed', 'native-refused', 'admission-failed'].includes(scenario) ? 'failed' : scenario;
      let taskStatus: string = initialStatus;
      let oldDispatchStatus = ['gone-ready', 'live-ready'].includes(scenario) ? 'dispatched' : 'failed';
      let oldLive = ['live-ready', 'live-failed'].includes(scenario);
      let currentDispatch = predecessor;
      let nativeRefused = false;
      const events: string[] = [];
      const starts: string[][] = [];
      const old = await publishCurrentWorkerAssignment({ file, projectId: key.projectId, repository: key.repository,
        issueNumber: 1479, taskId, kind: 'local', provider: 'orca', bindingKey: predecessor, role: key.role });
      if (!old.ok) throw new Error(old.reason);
      const claimHeld = () => {
        expect(readWorkerAssignmentStore(file)?.launchIntents?.['1479']).toMatchObject({ taskId, owner: { pid: process.pid } });
        expect(currentWorkerAssignment(file, 1479)).toEqual(old.assignment);
      };
      const adapter: RuntimeAdapter = {
        ...runtimeAdapter({ worker: nextWorker, liveness: scenario === 'admission-failed' ? 'busy' : 'idle' }),
        ...(openCode ? {
          findWorkerById: (terminalId, options) => native.findWorkerById(terminalId, options),
          observeComposerFamily: (terminalIdentity, options) => native.observeComposerFamily(terminalIdentity, options),
        } : {}),
        resolveAssignmentWorker: (request, options) => notSent && request.bindingKey === predecessor
          ? native.resolveAssignmentWorker(request, options)
          : request.bindingKey === predecessor && !oldLive
            ? { status: 'ok', value: { kind: 'gone' } }
            : { status: 'ok', value: { kind: 'resolved', worker: request.bindingKey === predecessor ? oldWorker : nextWorker } },
        spawnWorker: request => {
          expect(provider).toBe(false); claimHeld();
          expect(request.workspace).toBe(path);
          expect(request.terminalGoneRecovery).toMatchObject({ assignment: old.assignment, worktreeId: id });
          if (notSent) return native.spawnWorker(request);
          if (scenario === 'native-refused' && nativeRefused) {
            expect(readWorkerAssignmentStore(file)?.launchIntents?.['1479']?.startPlacement)
              .toMatchObject({ terminalId: nextWorker.identity.id, terminalGeneration: nextWorker.identity.generation, retryOf: predecessor });
          } else events.push('spawn');
          return { status: 'ok', value: nextWorker };
        },
      };
      Object.defineProperty(adapter, 'observeAssignmentLifecycle', { value: ({ bindingKey }: { bindingKey: string }) =>
        notSent ? native.observeAssignmentLifecycle({ provider: 'orca', bindingKey })
          : bindingKey === predecessor && !oldLive ? { status: 'ok', value: { kind: 'gone', evidence: 'producer_exact_absence' } }
            : { status: 'ok', value: { kind: 'active', worker: bindingKey === predecessor ? oldWorker : nextWorker } } });
      const dispatch = (d: string) => ({ id: d, task_id: taskId, run_id: 'run-1', status: d === predecessor ? oldDispatchStatus : 'dispatched',
        last_heartbeat_at: d === predecessor || heartbeat === 'null' ? null
          : new Date(Date.now() - (heartbeat === 'stale' ? 660_000 : 60_000)).toISOString() });
      const show = (d: string) => {
        const unit = d === predecessor ? oldWorker : nextWorker;
        const live = d !== predecessor || oldLive;
        const exited = notSent && d === predecessor;
        return { dispatch: dispatch(d),
          worker: { worktree_id: id, agent_terminal_handle: unit.identity.id,
            ...(d === successor ? { state: 'ready', stage: 'input_accepted' } : {}),
            startOptions: { terminal: provider ? null : unit.identity.id, agent: provider ? 'cursor' : null } },
          terminalResource: { ownershipState: provider ? 'owned' : 'external', retainedReason: provider ? null : 'external_terminal',
            originDispatchId: d, ownerDispatchId: d, worktreeId: id, terminalHandle: unit.identity.id,
            ...(exited ? { releaseState: 'not_requested' } : {}) },
          observation: { exactWorker: live || exited, status: live ? 'live' : exited ? 'exited' : 'missing' },
          terminal: live || exited ? { handle: unit.identity.id, incarnationId: unit.identity.generation, worktreeId: id, worktreePath: path,
            ...(exited ? { orphaned: true, connected: false, writable: false } : {}) } : null };
      };
      const execute = async (argv: readonly string[]) => {
        const ok = (result: Record<string, unknown>) => ({ ok: true, stdout: okEnvelope(result) });
        const op = argv.slice(0, 3).join(' ');
        if (op === 'orca orchestration task-list') return ok({ runId: 'run-1', tasks: [{ id: taskId, title: key.taskTitle, status: taskStatus }] });
        if (op === 'orca orchestration dispatch-show') return ok({ dispatch: dispatch(currentDispatch) });
        if (op === 'orca orchestration worker-show') return ok(show(argv[argv.indexOf('--dispatch') + 1]!));
        if (op === 'orca orchestration worker-list') return ok({
          workers: [...[predecessor, ...(currentDispatch === successor ? [successor] : [])].map(d => ({ taskId, dispatchId: d,
            dispatchStatus: dispatch(d).status, agentTerminalHandle: d === predecessor ? oldWorker.identity.id : nextWorker.identity.id })),
            ...(rerunning && scenario === 'not-sent-bound' ? [{ taskId: 'task-foreign', dispatchId: 'dispatch-foreign',
              dispatchStatus: 'dispatched', agentTerminalHandle: nextWorker.identity.id }] : [])],
          page: { hasMore: false },
        });
        if (op === 'orca orchestration worker-stop' || op === 'orca orchestration worker-abandon') {
          const stop = argv[2] === 'worker-stop'; claimHeld();
          expect(argv).toEqual(['orca', 'orchestration', argv[2], '--dispatch', predecessor, '--json']);
          expect(oldLive).toBe(stop); events.push(stop ? 'stop' : 'abandon'); oldLive = false;
          oldDispatchStatus = stop ? 'failed' : 'abandoned'; return ok({ dispatchId: predecessor });
        }
        if (op === 'orca orchestration task-update') {
          claimHeld(); expect(events).toContain('quiescence');
          expect(argv).toEqual(['orca', 'orchestration', 'task-update', '--id', taskId, '--status', 'failed', '--result', 'cancelled', '--json']);
          events.push('cancel'); taskStatus = 'failed';
          // Deterministic reconciler tick after cancellation, before retry.
          expect(await retireCurrentWorkerAssignment({ file, expected: old.assignment }))
            .toMatchObject({ ok: false, reason: 'assignment_protected' });
          claimHeld();
          return ok({});
        }
        if (op === 'orca worktree show') { expect(argv).toContain('id:' + id); return ok({ worktree: { id, path } }); }
        if (op === 'orca terminal show') return ok({ terminal: { handle: nextWorker.identity.id,
          incarnationId: nextWorker.identity.generation, worktreeId: id, worktreePath: path } });
        if (argv[0] === 'git' && argv[1] === 'rev-parse') return { ok: true, stdout: argv.includes('--show-toplevel') ? path + '\n' : 'a'.repeat(40) + '\n' };
        if (argv[0] === 'git' && argv[1] === 'remote') return { ok: true, stdout: 'https://github.com/' + key.repository + '.git\n' };
        if (argv[0] === 'git' && argv[1] === 'worktree') return { ok: true, stdout: 'worktree ' + path + '\nHEAD ' + 'a'.repeat(40) + '\nbranch refs/heads/owned-1479\n\n' };
        if (argv[0] === 'git' && argv[1] === 'status') return { ok: true, stdout: ' M retained-dirty-work.txt\n' };
        if (argv[0] === 'git' && argv[1] === 'symbolic-ref') return { ok: true, stdout: 'owned-1479\n' };
        throw new Error('Unexpected native command: ' + argv.join(' '));
      };
      const quiet: NonNullable<LaunchDependencies['observeRestoreQuiescence']> = async (selected, admittedPlacement) => {
        claimHeld(); expect(selected).toBe(path); expect(oldLive).toBe(false);
        events.push('quiescence');
        if (!notSent) return { status: 'ok', value: true };
        const listed: RuntimeAdapter = { ...adapter, listWorkersAsync: async () => {
          const workers = creates && nativePresent ? [nextWorker] : [];
          if (rerunning && scenario === 'not-sent-foreign-terminal') workers.push({
            ...nextWorker, identity: { ...nextWorker.identity, id: 'term-foreign' },
          });
          if (rerunning && scenario === 'not-sent-stale-generation' && workers.length) {
            workers[0] = { ...nextWorker, identity: { ...nextWorker.identity, generation: 'stale-generation' } };
          }
          return { status: 'ok', value: workers };
        } };
        if (rerunning && successfulRetry) expect(admittedPlacement).toEqual({
          terminalId: nextWorker.identity.id, terminalGeneration: nextWorker.identity.generation,
        });
        if (rerunning && scenario === 'not-sent-stale-tuple') expect(admittedPlacement).toBeUndefined();
        if (rerunning && successfulRetry) {
          retryCensusCount += 1;
          return observeQuiescentRestoreCensus(listed, selected, retryProc.census, 'linux',
            admittedPlacement, retryProc.procRoot, retryProc.read);
        }
        return observeQuiescentRestoreCensus(listed, selected,
          () => rerunning && scenario === 'not-sent-process' ? [{ pid: 15 }] : [], 'linux', admittedPlacement, join(selected, 'missing-proc'));
      };
      const launch = { ...launchInput('manager'), taskId, env, worktreeSelector: 'id:' + id };
      const dependencies: LaunchDependencies = {
        ...deps({ adapter, onManagerCreate: () => { throw new Error('replacement Task'); } }),
        ...(openCode ? {
          resolveProfile: (workClass, selectedEnv, mode) => resolveLiveExecutorProfile(workClass, selectedEnv, mode,
            async args => opencodeProbeResult(args)),
          finalizeProfile: (profile, selectedPath, session, dataRoot, ids) => finalizeOpenCodeExecutorProfile(
            profile, selectedPath, contextualProbe, () => true, session, dataRoot, ids),
        } : {}),
        assignmentStoreFile: file,
        readCurrentAssignment: issue => observeSelectedIssueAssignment(file, issue, key.projectId, key.repository),
        observeKeyedTasks: (run, title) => observeKeyedLaunchTasksWithOrca(run, title, execute),
        observeDispatch: async () => ({ status: 'ok', value: { kind: 'present', dispatchId: currentDispatch, status: dispatch(currentDispatch).status } }),
        prepareOwnedExactRetry: (assignment, intent, run, selector, current, protectPredecessor) =>
          prepareOwnedExactRetryWithOrca(assignment, intent, run, selector, current, quiet, execute, protectPredecessor),
        proveTerminalGone: assignment => readTerminalGoneDispatch(assignment, argv => execute(['orca', ...argv])),
        resolveRestoreWorktree: async selector => {
          expect(selector).toBe('id:' + id); return { status: 'ok', value: { id, path } };
        },
        observeRestoreQuiescence: quiet,
        observeRetryPlacementUnbound: (selected, terminalId, task) =>
          observeLaunchWorkspaceUnowned(selected, execute, { terminalId, taskId: task }),
        readTerminalAttachment: async () => {
          if (rerunning && scenario === 'not-sent-race') lateRace = true;
          return { status: 'attached' };
        },
        prepareWorktree: request => { expect(provider).toBe(false); return prepareWorktreeWithOrca(request, execute); },
        observeRecoveredLaunch: (intent, d, run, selector) => observeRecoveredLaunchWithOrca(intent, d, run, selector, adapter, execute),
        runSupervisedStart: request => {
          let proofReads = 0;
          return runSupervisedWorkerStart({ ...request, adapter,
          inspect: argv => {
            if (notSent && !rerunning && argv[1] === 'dispatch-show' && ++proofReads === 2) {
              return Promise.resolve({ ok: true, stdout: okEnvelope({ dispatch: dispatch('dispatch-foreign') }) });
            }
            return execute(['orca', ...argv]);
          }, execute: async argv => {
            claimHeld(); expect(taskStatus).toBe('failed'); starts.push([...argv]); events.push('start');
            expect(argv).toEqual(['--task', taskId, '--retry-of', predecessor,
              ...(provider ? [] : ['--terminal', nextWorker.identity.id]), '--full', '--json']);
            if (scenario === 'native-refused' && !nativeRefused) {
              nativeRefused = true;
              return { ok: false, stdout: JSON.stringify({ ok: false, error: { code: 'task_not_startable', message: 'Native retry refused exactly' } }) };
            }
            currentDispatch = successor; taskStatus = 'dispatched';
            return { ok: true, stdout: okEnvelope({ taskId, dispatchId: successor, state: 'ready',
              worktree: { id, path }, terminal: { handle: nextWorker.identity.id },
              effects: [
                { kind: 'worktree', action: 'reused', id },
                { kind: 'terminal', role: 'agent', action: provider ? 'created' : 'reused', id: nextWorker.identity.id },
                { kind: 'dispatch_input', role: 'agent', state: 'accepted', id: nextWorker.identity.id },
              ] }) };
          },
          });
        },
      };
      const result = await runSupervisedTaskLaunchAssistant(launch, dependencies);
      if (notSent) {
        expect(result, JSON.stringify(result)).toMatchObject({ outcome: 'continue', stage: 'supervised_start',
          observedCause: 'target_unresolved' });
        expect(starts).toHaveLength(0);
        expect(creates).toBe(1);
        expect(currentDispatch).toBe(predecessor);
        const store = readWorkerAssignmentStore(file)!;
        const intent = store.launchIntents!['1479']!;
        expect(intent.pendingMutation).toBeUndefined();
        expect(intent.request).toBeUndefined();
        expect(intent.startPlacement).toMatchObject({ terminalId: nextWorker.identity.id,
          terminalGeneration: nextWorker.identity.generation, worktreeSelector: 'id:' + id,
          retryOf: predecessor, retryAssignmentId: old.assignment.assignmentId, retryAssignmentGeneration: old.assignment.generation });
        const originalCommand = createdCommand;
        if (openCode) {
          expect(originalCommand).toMatch(/XDG_STATE_HOME='[^']*\/opk-opencode-state-[a-f0-9-]{36}'/u);
          expect(openCodeControlFromCommand(originalCommand)?.agent).toMatch(/^pack-opk-[a-f0-9]{32}$/u);
        }
        const ownershipBefore = readFileSync(ownershipPath, 'utf8');
        writeFileSync(file, JSON.stringify({ ...store, launchIntents: { '1479': {
          ...intent, owner: { ...intent.owner, pid: 2147483647 },
          ...(scenario === 'not-sent-stale-tuple' ? { startPlacement: {
            ...intent.startPlacement, retryAssignmentGeneration: old.assignment.generation + 1,
          } } : {}),
          ...(scenario === 'not-sent-absent-placement' ? { startPlacement: undefined } : {}),
          ...(scenario === 'not-sent-pending' || scenario === 'not-sent-ambiguous' ? { pendingMutation: 'worker-start' } : {}),
          ...(scenario === 'not-sent-ambiguous' ? { request: { mutation: 'worker-start', id: 'request-ambiguous' } } : {}),
        } } }));
        if (scenario === 'not-sent-missing-record') rmSync(ownershipPath);
        if (scenario === 'not-sent-foreign-owner') writeFileSync(join(root, 'launch-task-terminals', 'foreign.json'),
          JSON.stringify({ ...JSON.parse(ownershipBefore), title: 'opk-manager-task-foreign' }));
        if (scenario === 'not-sent-missing-pane') nativePresent = false;
        if (scenario === 'not-sent-repaint' || delayed) nativeTitle = 'Cursor Agent';
        if (scenario === 'not-sent-opencode-baseline') baselinePrompt = 'changed baseline';
        if (delayed) heartbeat = scenario === 'not-sent-stale-heartbeat' ? 'stale' : 'null';
        rerunning = true;
        native = makeNative(); // A new invocation cannot rely on adapter-instance ownership.
        const again = await runSupervisedTaskLaunchAssistant(launch, dependencies);
        expect(creates).toBe(1);
        expect(createdCommand).toBe(originalCommand);
        if (successfulRetry) {
          // Predecessor preparation, early/final restore and the last
          // pre-start census all prove this same admitted pane.
          expect(retryCensusCount).toBe(4);
          expect(retryProc.deniedEnvironReads()).toBe(4);
          expect(starts).toHaveLength(1);
          const committed = currentWorkerAssignment(file, 1479)!;
          expect(committed).toMatchObject({ taskId, bindingKey: successor, generation: 2 });
          expect(readWorkerAssignmentStore(file)?.launchIntents).toBeUndefined();
          const ready = { outcome: 'ready', resources: {
            taskId, dispatchId: successor, worktreeId: id, worktreePath: path, terminal: nextWorker.identity,
          } };
          if (delayed) {
            const diagnostic = { outcome: 'continue', observedCause: 'launch_retry_binding_unverified',
              resources: { taskId, dispatchId: successor },
              evidence: { dispatchId: successor, assignmentId: committed.assignmentId, assignmentGeneration: 2,
                predicate: 'assignment_lifecycle_active',
                lifecycleStatus: heartbeat === 'stale' ? 'live_unready' : 'target_unresolved' },
              nextAction: { kind: 'reconcile_dispatch', command: "orca orchestration worker-show --dispatch 'dispatch-new' --full --json" } };
            expect(again, JSON.stringify(again)).toMatchObject(diagnostic);
            const effectsBefore = [...events];
            native = makeNative();
            const stillUnready = await runSupervisedTaskLaunchAssistant(launch, dependencies);
            expect(stillUnready, JSON.stringify(stillUnready)).toMatchObject(diagnostic);
            expect(events).toEqual(effectsBefore);
            expect(readWorkerAssignmentStore(file)?.launchIntents?.['1479']?.startPlacement).toBeUndefined();
            const pending = readWorkerAssignmentStore(file)!;
            const held = pending.launchIntents!['1479']!;
            writeFileSync(file, JSON.stringify({ ...pending, launchIntents: { '1479': {
              ...held, owner: { ...held.owner, pid: 2147483647 },
            } } }));
            heartbeat = 'fresh';
            native = makeNative();
            const settled = await runSupervisedTaskLaunchAssistant(launch, dependencies);
            expect(settled, JSON.stringify(settled)).toMatchObject(ready);
            expect(events).toEqual(effectsBefore);
          } else {
            expect(again, JSON.stringify(again)).toMatchObject(ready);
            const effectsBefore = [...events];
            native = makeNative();
            const settled = await runSupervisedTaskLaunchAssistant(launch, dependencies);
            expect(settled, JSON.stringify(settled)).toMatchObject(ready);
            expect(events).toEqual(effectsBefore);
          }
          expect(creates).toBe(1);
          expect(starts).toHaveLength(1);
          expect(currentWorkerAssignment(file, 1479)).toEqual(committed);
          expect(readWorkerAssignmentStore(file)?.launchIntents).toBeUndefined();
        } else {
          const cause = scenario === 'not-sent-opencode-baseline' ? 'launch_retry_placement_identity_or_executor_unproven'
            : scenario === 'not-sent-process' ? 'worktree_restore_target_process_retained'
            : scenario === 'not-sent-race' ? 'launch_retry_placement_changed'
            : scenario === 'not-sent-pending' ? 'launch_retry_route_unproven'
            : scenario === 'not-sent-ambiguous' ? 'launch_start_replay_unavailable'
            : scenario === 'not-sent-bound' ? 'launch_retry_placement_bound'
            : ['not-sent-missing-record', 'not-sent-foreign-owner', 'not-sent-missing-pane'].includes(scenario)
              ? 'terminal_spawn_failed' : 'worktree_restore_target_terminal_retained';
          expect(again, JSON.stringify(again)).toMatchObject({ outcome: 'continue', observedCause: cause });
          expect(starts).toHaveLength(0);
          expect(currentWorkerAssignment(file, 1479)).toEqual(old.assignment);
          expect(currentDispatch).toBe(predecessor);
          const finalPlacement = readWorkerAssignmentStore(file)?.launchIntents?.['1479']?.startPlacement;
          if (scenario === 'not-sent-absent-placement') expect(finalPlacement).toBeUndefined();
          else expect(finalPlacement).toEqual({ ...intent.startPlacement,
            ...(scenario === 'not-sent-stale-tuple' ? { retryAssignmentGeneration: old.assignment.generation + 1 } : {}) });
        }
        if (scenario === 'not-sent-missing-record') expect(existsSync(ownershipPath)).toBe(false);
        else expect(readFileSync(ownershipPath, 'utf8')).toBe(ownershipBefore);
        return;
      }
      const ordinaryLive = scenario === 'live-ready';
      const refusal = scenario === 'native-refused' || scenario === 'admission-failed';
      expect(starts, JSON.stringify(result)).toHaveLength(!ordinaryLive && scenario !== 'admission-failed' ? 1 : 0);
      expect(events.filter(e => e === 'spawn')).toHaveLength(!provider && !ordinaryLive ? 1 : 0);
      expect(events.filter(e => e === 'stop')).toHaveLength(scenario === 'live-failed' ? 1 : 0);
      expect(events.filter(e => e === 'abandon')).toHaveLength(scenario === 'gone-ready' ? 1 : 0);
      expect(events.filter(e => e === 'cancel')).toHaveLength(!ordinaryLive && initialStatus !== 'failed' ? 1 : 0);
      if (scenario === 'live-failed') expect(events.indexOf('stop')).toBeLessThan(events.indexOf('quiescence'));
      if (events.includes('cancel')) {
        expect(events.indexOf('quiescence')).toBeLessThan(events.indexOf('cancel'));
        if (events.includes('start')) expect(events.indexOf('cancel')).toBeLessThan(events.indexOf('start'));
      }
      if (refusal) {
        expect(result).toMatchObject({ outcome: 'continue' });
        if (scenario === 'native-refused') expect(result).toMatchObject({ evidence: {
          errorCode: 'task_not_startable', errorMessage: 'Native retry refused exactly',
        } });
        expect(currentWorkerAssignment(file, 1479)).toEqual(old.assignment);
        expect(readWorkerAssignmentStore(file)?.launchIntents?.['1479']).toMatchObject({ taskId, worktreePath: path });
        if (scenario === 'native-refused') {
          const store = readWorkerAssignmentStore(file)!;
          const intent = store.launchIntents!['1479']!;
          expect(intent.pendingMutation).toBeUndefined();
          writeFileSync(file, JSON.stringify({ ...store, launchIntents: {
            '1479': { ...intent, owner: { ...intent.owner, pid: 2147483647 } },
          } }));
          const again = await runSupervisedTaskLaunchAssistant(launch, dependencies);
          expect(again, JSON.stringify(again)).toMatchObject({ outcome: 'ready', resources: {
            taskId, dispatchId: successor, worktreeId: id, worktreePath: path, terminal: nextWorker.identity,
          } });
          expect(starts).toHaveLength(2);
          expect(events.filter(e => e === 'spawn')).toHaveLength(provider ? 0 : 1);
          expect(currentWorkerAssignment(file, 1479)).toMatchObject({ taskId, bindingKey: successor, generation: 2 });
          expect(readWorkerAssignmentStore(file)?.launchIntents).toBeUndefined();
        }
      } else {
        expect(result, JSON.stringify(result)).toMatchObject({ outcome: 'ready', resources: {
          taskId, dispatchId: ordinaryLive ? predecessor : successor, worktreeId: id, worktreePath: path,
          terminal: ordinaryLive ? oldWorker.identity : nextWorker.identity,
        } });
        expect(currentWorkerAssignment(file, 1479)).toMatchObject({ taskId,
          bindingKey: ordinaryLive ? predecessor : successor, generation: ordinaryLive ? 1 : 2 });
        expect(readWorkerAssignmentStore(file)?.launchIntents).toBeUndefined();
      }
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});


describe('Class A AC1 partial launch reuses identity — named worktree placement and settled occupants', () => {
  it.each(['lost-placement', 'lost-placement-request', 'prepared-before-terminal', 'clean-settled',
    'dirty-settled', 'live-owned', 'unproven-owner', 'suffix-only'] as const)(
    'selects the observed unsuffixed workspace or refuses without new allocation: %s', async mode => {
      const root = mkdtempSync(join(tmpdir(), 'opk-2972-placement-'));
      try {
        const env = { ...profileEnv(), OPK_BASE_DIR: root };
        const key = numberedLaunchIdentity('orchestrator-pack', 'chetwerikoff/orchestrator-pack', 1479, 'manager');
        const file = resolveWorkerAssignmentStorePath(key.projectId, env);
        const registered = join(root, 'registered');
        const path = join(root, 'native-placement', key.worktreeName + (mode === 'suffix-only' ? '-2' : ''));
        const id = 'repo::observed-worktree';
        const taskId = 'task-1';
        const head = 'a'.repeat(40);
        const claim = await acquireWorkerLaunchIntent(file, key);
        if (!claim.ok) throw new Error(claim.reason);
        const recorded = await updateWorkerLaunchIntent(file, claim.intent, { taskId,
          ...(mode.startsWith('lost-placement') ? { pendingMutation: 'worktree-create' as const } : {}),
          ...(mode === 'lost-placement-request' ? { request: { mutation: 'worktree-create' as const, id: 'request-worktree' } } : {}),
          ...(mode === 'prepared-before-terminal' ? { worktreePath: path } : {}),
        });
        if (!recorded.ok) throw new Error(recorded.reason);
        const calls: string[][] = [];
        const execute: Parameters<typeof prepareWorktreeWithOrca>[1] = async (argv, _timeout, _env, cwd) => {
          calls.push([...argv]);
          const ok = (result: Record<string, unknown>) => ({ ok: true, stdout: okEnvelope(result) });
          const op = argv.slice(0, 3).join(' ');
          if (op === 'orca repo list') return ok({ repos: [registeredOrcaRepo('repo', registered)] });
          if (op === 'orca worktree show') {
            expect(argv).toContain(mode === 'lost-placement-request' ? 'id:' + id : 'path:' + path);
            return ok({ worktree: { id, path } });
          }
          if (op === 'orca worktree create') {
            expect(mode).toBe('lost-placement-request');
            expect(argv).toContain('--retry-request'); expect(argv).toContain('request-worktree');
            expect(argv).toContain(key.worktreeName);
            return ok({ worktree: { id, path }, setup: { state: 'not_configured' } });
          }
          if (op === 'orca orchestration worker-list') return ok({
            workers: mode === 'live-owned' ? [{ taskId: 'foreign-task', dispatchId: 'foreign-dispatch', dispatchStatus: 'dispatched' }] : [],
            page: { hasMore: mode === 'unproven-owner' },
          });
          if (op === 'orca orchestration worker-show') return ok({
            dispatch: { id: 'foreign-dispatch', task_id: 'foreign-task', status: 'dispatched' },
            terminal: { worktreePath: path },
          });
          if (argv[0] === 'git' && argv[1] === 'rev-parse') return { ok: true,
            stdout: argv.includes('--show-toplevel') ? cwd + '\n' : head + '\n' };
          if (argv[0] === 'git' && argv[1] === 'remote') return { ok: true, stdout: 'https://github.com/' + key.repository + '.git\n' };
          if (argv[0] === 'git' && argv[1] === 'worktree') return { ok: true, stdout:
            'worktree ' + registered + '\nHEAD ' + head + '\nbranch refs/heads/main\n\n'
            + 'worktree ' + path + '\nHEAD ' + head + '\nbranch refs/heads/owned-1479\n\n' };
          if (argv[0] === 'git' && argv[1] === 'status') return { ok: true, stdout: mode === 'dirty-settled' ? ' M retained.txt\n' : '' };
          if (argv[0] === 'git' && argv[1] === 'symbolic-ref') return { ok: true, stdout: 'owned-1479\n' };
          throw new Error('unexpected effect: ' + argv.join(' '));
        };
        const witnesses = {
          observeOwners: async () => ({ status: 'ok' as const, value: true as const }),
          observeQuiescence: async (selected: string) => {
            expect(selected).toBe(path);
            return { status: 'ok' as const, value: true as const };
          },
        };
        const request = { repository: key.repository, issueNumber: key.issueNumber, taskId,
          worktreeName: key.worktreeName, baseBranch: 'origin/main', defaultBranch: 'main',
          managerRefresh: true, launchIntent: recorded.intent,
          recoverPreparedWorktree: mode === 'prepared-before-terminal',
          recoverWorktreeMutation: mode.startsWith('lost-placement') };
        const result = await prepareWorktreeWithOrca(request, execute, witnesses);
        if (['dirty-settled', 'live-owned', 'unproven-owner', 'suffix-only'].includes(mode)) {
          expect(result).toMatchObject({ status: 'continue' });
          expect(JSON.stringify(result)).toContain(path);
          expect(JSON.stringify(result).toLowerCase()).toContain('merge cleanup');
        } else {
          expect(result, JSON.stringify(result)).toMatchObject({ status: 'ok', value: { id, path } });
        }
        expect(calls.filter(a => a.slice(0, 3).join(' ') === 'orca worktree create')).toHaveLength(mode === 'lost-placement-request' ? 1 : 0);
        expect(calls.some(a => a.includes('prune') || a.includes('terminal') && a.includes('create'))).toBe(false);
        expect(readWorkerAssignmentStore(file)?.launchIntents?.['1479']?.owner.nonce).toBe(claim.intent.owner.nonce);
      } finally { rmSync(root, { recursive: true, force: true }); }
    });

  it('reclaims a dead owner after pre-create refusal and creates exactly one worktree', async () => {
    const root = mkdtempSync(join(tmpdir(), 'opk-2972-pre-create-'));
    try {
      const env = { ...profileEnv(), OPK_BASE_DIR: root };
      const key = numberedLaunchIdentity('orchestrator-pack', 'chetwerikoff/orchestrator-pack', 1479, 't2');
      const file = resolveWorkerAssignmentStorePath(key.projectId, env);
      const path = join(root, 'native-placement', key.worktreeName);
      const id = 'repo::observed-worktree';
      const taskId = 'task-1';
      const target = { ...worker, workspacePath: path };
      const spawn = vi.fn();
      const adapter = runtimeAdapter({ worker: target, onSpawn: spawn });
      const fixture = freshRepoFixture();
      let registryUnavailable = true;
      const create = vi.fn();
      const execute: Parameters<typeof prepareWorktreeWithOrca>[1] = async (argv, timeout, childEnv, cwd) => {
        if (argv.join(' ') === 'git worktree list --porcelain' && registryUnavailable) {
          return { ok: false, stdout: '', stderr: 'transient registry failure' };
        }
        if (argv.slice(0, 3).join(' ') === 'orca worktree create') {
          create(argv);
          expect(argv).toContain(key.worktreeName);
          expect(readWorkerAssignmentStore(file)?.launchIntents?.['1479']).toMatchObject({
            taskId, pendingMutation: 'worktree-create', owner: { pid: process.pid },
          });
          return { ok: true, stdout: okEnvelope({ worktree: { id, path } }), stderr: '' };
        }
        if (argv.slice(0, 3).join(' ') === 'orca worktree show') {
          return { ok: true, stdout: okEnvelope({ worktree: { id, path } }), stderr: '' };
        }
        return fixture.execute(argv, timeout, childEnv, cwd);
      };
      const start = vi.fn();
      const dependencies: LaunchDependencies = {
        ...deps({ adapter }),
        assignmentStoreFile: file,
        observeKeyedTasks: async () => ({ status: 'ok', value: [] }),
        readCurrentAssignment: issue => observeSelectedIssueAssignment(file, issue, key.projectId, key.repository),
        prepareWorktree: request => prepareWorktreeWithOrca(request, execute),
        runSupervisedStart: async request => {
          start(request);
          const published = await publishCurrentWorkerAssignment({
            file, projectId: key.projectId, repository: key.repository, issueNumber: key.issueNumber,
            taskId, bindingKey: 'dispatch-1', role: 'worker', kind: 'local', provider: 'orca',
            launchIntent: request.launchIntent,
          });
          if (!published.ok) throw new Error(published.reason);
          return { ...readyStart(taskId), assignment: published.assignment };
        },
      };
      const launch = { ...launchInput('t2'), taskId, worktreeName: undefined, env };
      const first = await runSupervisedTaskLaunchAssistant(launch, dependencies);
      expect(first).toMatchObject({ outcome: 'continue', stage: 'worktree_prepare', observedCause: 'worktree_registry_inspect_failed' });
      expect(create).not.toHaveBeenCalled();
      expect(spawn).not.toHaveBeenCalled();
      expect(start).not.toHaveBeenCalled();
      const store = readWorkerAssignmentStore(file)!;
      const intent = store.launchIntents!['1479']!;
      expect(intent.taskId).toBe(taskId);
      expect(intent.pendingMutation).toBeUndefined();
      expect(intent.worktreePath).toBeUndefined();
      writeFileSync(file, JSON.stringify({ ...store, launchIntents: {
        '1479': { ...intent, owner: { ...intent.owner, pid: 2147483647 } },
      } }));
      registryUnavailable = false;
      const second = await runSupervisedTaskLaunchAssistant(launch, dependencies);
      expect(second, JSON.stringify(second)).toMatchObject({ outcome: 'ready', resources: { taskId, worktreeId: id, worktreePath: path } });
      expect(create).toHaveBeenCalledTimes(1);
      expect(spawn).toHaveBeenCalledTimes(1);
      expect(start).toHaveBeenCalledTimes(1);
      expect(readWorkerAssignmentStore(file)?.launchIntents).toBeUndefined();
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('refuses a dirty settled occupant before allocating a fresh manager Task', async () => {
    const root = mkdtempSync(join(tmpdir(), 'opk-2972-preflight-'));
    try {
      const env = { ...profileEnv(), OPK_BASE_DIR: root };
      const key = numberedLaunchIdentity('orchestrator-pack', 'chetwerikoff/orchestrator-pack', 1479, 'manager');
      const file = resolveWorkerAssignmentStorePath(key.projectId, env);
      const path = join(root, 'native-placement', key.worktreeName);
      const registered = join(root, 'registered');
      const head = 'a'.repeat(40);
      const fixture = freshRepoFixture({ repos: [registeredOrcaRepo('repo', registered)], freshStatus: ' M retained.txt\n',
        gitInventory: 'worktree ' + registered + '\nHEAD ' + head + '\nbranch refs/heads/main\n\n'
          + 'worktree ' + path + '\nHEAD ' + head + '\nbranch refs/heads/owned-1479\n\n' });
      const execute: Parameters<typeof prepareWorktreeWithOrca>[1] = async (argv, timeout, env, cwd) => {
        if (argv.slice(0, 3).join(' ') === 'orca worktree show') return { ok: true, stdout: okEnvelope({ worktree: { id: 'repo::occupied', path } }) };
        if (argv.slice(0, 3).join(' ') === 'git rev-parse --verify') return { ok: true, stdout: head + '\n' };
        return fixture.execute(argv, timeout, env, cwd);
      };
      const allocate = vi.fn();
      const result = await runSupervisedTaskLaunchAssistant({ ...launchInput('manager'), taskId: undefined, worktreeSelector: undefined,
        managerBrief: 'fresh manager', baseBranch: 'origin/main', env }, {
        ...deps({ onManagerCreate: allocate, onWorktree: allocate, onSupervised: allocate }),
        assignmentStoreFile: file,
        readCurrentAssignment: issue => observeSelectedIssueAssignment(file, issue, key.projectId, key.repository),
        observeKeyedTasks: async () => ({ status: 'ok', value: [] }),
        inspectNamedWorktree: request => prepareWorktreeWithOrca(request, execute, {
          observeOwners: async () => ({ status: 'ok', value: true }),
          observeQuiescence: async () => ({ status: 'ok', value: true }),
        }),
      });
      expect(result).toMatchObject({ outcome: 'continue', stage: 'worktree_prepare', observedCause: 'launch_worktree_not_clean' });
      expect(JSON.stringify(result)).toContain(path);
      expect(allocate).not.toHaveBeenCalled();
      expect(fixture.calls.some(call => call.argv.includes('create') || call.argv.includes('prune'))).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
});
