#!/usr/bin/env node

import { lstatSync, realpathSync } from 'node:fs';
import { parseGitWorktreePorcelain, normalizeWorktreePath, type GitWorktreeRow } from './core.ts';
import { removeLaunchCopies, type GitResult, type GitRunner, type LaunchCopyResult } from './launch-copies.ts';
import { branchDecision, proveListedCleanupTarget, type BranchDecision, type CommandRunner } from '../worktree-teardown.ts';
import { runProcessSync } from '../kernel/subprocess.ts';
import { collectProcessCensus } from './operations.ts';
import { acquireLifecycleExclusion, DEFAULT_WORKTREE_LIFECYCLE_EXCLUSION_PATH, releaseLifecycleExclusion } from './exclusion.ts';
import { classifyPromptSendReceipt, promptSendArgv } from '../orca-runtime/send-receipt.ts';
import { resolveOrcaExecutable } from '../orca-runtime/native.ts';

export { LAUNCH_COPY_PATHS, removeLaunchCopies } from './launch-copies.ts';
export type { GitResult, GitRunner, LaunchCopyResult } from './launch-copies.ts';

/**
 * Delegated merge cleanup (Issue #2782): exact listed Issue worktrees, proven disposable launch copies and bound branch refs,
 * and the completion/blocker message to the orchestrator, in that order.
 */

export type ListedTreeStatus =
  | 'removed'
  | 'already_absent'
  | 'excluded_own_worktree'
  | 'preserved';

export interface ListedTreeResult {
  readonly path: string;
  readonly status: ListedTreeStatus;
  readonly reason?: string;
  readonly launchCopies?: LaunchCopyResult;
  readonly branch?: string | null;
  readonly branchDeletion?: BranchDecision;
  readonly unreadableProcessObservations?: { readonly cwd: number; readonly fd: number };
}

export interface MergeCleanupDeps {
  readonly git: GitRunner;
  /** Same merged-PR and expected-OID branch authority as ordinary teardown. */
  readonly runner: CommandRunner;
  /** Live holders (readable cwd or fd under the tree, plus descendants) and denied observations. */
  readonly holders: (path: string) => {
    readonly holders: number;
    readonly unreadableCwd: number;
    readonly unreadableFd: number;
  };
  /**
   * Orca runtime state of the tree: whether Orca knows it, its live agents and bound terminals.
   * Must throw when the inventory is unavailable, truncated or malformed (fail closed).
   */
  readonly orcaState: (path: string, expected?: { readonly head: string; readonly branch: string | null; readonly pr: number }) => {
    readonly known: boolean;
    readonly agents: number;
    readonly terminals: number;
  };
  /**
   * Non-force removal of one exact tree. A tree Orca knows is removed only by Orca; its refusal
   * is final. Plain `git worktree remove` (itself non-force) is used only for trees Orca does not know.
   */
  readonly removeTree: (path: string, orcaKnown: boolean) => { readonly ok: boolean; readonly detail: string };
  /** Deliver one line to the orchestrator pane. */
  readonly send: (handle: string, text: string) => { readonly ok: boolean; readonly detail: string };
  readonly exists?: (path: string) => boolean;
  readonly canonical?: (path: string) => string;
  readonly lockPath?: string;
}

export interface MergeCleanupInput {
  readonly primaryRoot: string;
  /** The merge agent's own worktree: never removed here. */
  readonly ownWorktree: string;
  /** Exact trees named in the merge specification. */
  readonly listed: readonly string[];
  readonly prNumber: number;
  readonly mergeSha: string;
  /** Optional saved Task-authorized H0; absent means only live merged PR H1 is authorized. */
  readonly initialHead?: string;
  readonly orchestratorHandle: string;
}

export interface MergeCleanupReport {
  readonly trees: readonly ListedTreeResult[];
  readonly blockers: readonly string[];
  readonly message: string;
  readonly delivery: { readonly ok: boolean; readonly detail: string };
  /** Observed order of effects, for audit. */
  readonly order: readonly string[];
}

function canon(path: string): string {
  const normalized = normalizeWorktreePath(path);
  try {
    return realpathSync(normalized);
  } catch {
    return normalized;
  }
}

function listedGitRows(git: GitRunner, canonical: (path: string) => string): Map<string, GitWorktreeRow> {
  const result = git(['worktree', 'list', '--porcelain']);
  if (!result.ok) throw new TypeError(`git worktree list failed: ${result.stderr.trim() || 'no detail'}`);
  const rows = parseGitWorktreePorcelain(result.stdout);
  const inventory = new Map(rows.map((row) => [canonical(row.path), row]));
  if (rows.length === 0 || inventory.size !== rows.length) throw new TypeError('Git worktree inventory is empty or ambiguous');
  return inventory;
}

function pathExists(path: string): boolean {
  try {
    lstatSync(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

function oneLine(text: string): string {
  return text.replace(/[`!]/g, '').replace(/\s+/g, ' ').trim();
}

function cleanupOneTree(
  path: string,
  primary: string,
  row: GitWorktreeRow,
  input: MergeCleanupInput,
  deps: MergeCleanupDeps,
  exists: (path: string) => boolean,
  canonical: (path: string) => string,
): ListedTreeResult {
  const census = deps.holders(path);
  const unreadable = { cwd: census.unreadableCwd, fd: census.unreadableFd };
  const preserved = (reason: string, details: Partial<ListedTreeResult> = {}): ListedTreeResult => ({
    path, status: 'preserved', reason: `${reason}; next: orchestrator resolves the exact selected target or residual`,
    unreadableProcessObservations: unreadable, ...details,
  });
  if (census.holders > 0) {
    return preserved(`${String(census.holders)} live process(es) hold the tree (readable cwd or fd)`);
  }
  const branch = row.branchName ?? null;
  if (row.prunable || (row.detached === Boolean(branch))) return preserved('Git target branch/detached identity is ambiguous');
  const authority = {
    repositoryRoot: primary, target: path, pr: input.prNumber, mergeSha: input.mergeSha,
    ...(input.initialHead ? { initialHead: input.initialHead } : {}), branch, detached: row.detached,
  };
  let orca: ReturnType<MergeCleanupDeps['orcaState']>;
  try {
    orca = deps.orcaState(path, { head: row.headSha, branch, pr: input.prNumber });
  } catch (error) {
    return preserved(`Orca inventory unavailable or incomplete: ${oneLine(error instanceof Error ? error.message : String(error))}`);
  }
  if (orca.agents > 0) return preserved(`${String(orca.agents)} live Orca agent(s) on the tree`);
  if (orca.terminals > 0) return preserved(`${String(orca.terminals)} Orca terminal(s) still bound to the tree`);

  const clean = () => {
    const status = deps.git(['-C', path, 'status', '--porcelain', '--untracked-files=all']);
    return status.ok && status.stdout.length === 0;
  };
  if (!clean()) return preserved('tracked/untracked work is dirty or unverified');
  const captured = proveListedCleanupTarget(deps.runner, authority);
  if (captured.head !== row.headSha) return preserved('Git target head changed during proof');
  // Re-read the selected target, runtime and tracked state immediately before deleting either copy.
  const fresh = proveListedCleanupTarget(deps.runner, authority);
  const liveOrca = deps.orcaState(path, { head: fresh.head, branch, pr: input.prNumber });
  if (fresh.head !== captured.head || fresh.binding.expectedOid !== captured.binding.expectedOid
    || fresh.binding.finalPrHead !== captured.binding.finalPrHead || liveOrca.known !== orca.known
    || liveOrca.agents > 0 || liveOrca.terminals > 0 || deps.holders(path).holders > 0 || !clean()) {
    return preserved('selected target/ref changed or is no longer clean and quiesced');
  }
  const launchCopies = removeLaunchCopies(path, deps.git);
  if (launchCopies.preserved.length > 0) {
    return preserved(`launch copy kept: ${launchCopies.preserved.map((item) => `${item.path} (${item.reason})`).join(', ')}`, { launchCopies });
  }
  // Non-force removal only. If the ref/identity or holder changes, retain the residual.
  const afterCopies = proveListedCleanupTarget(deps.runner, authority);
  const afterOrca = deps.orcaState(path, { head: afterCopies.head, branch, pr: input.prNumber });
  if (afterCopies.head !== captured.head || afterCopies.binding.expectedOid !== captured.binding.expectedOid
    || afterCopies.binding.finalPrHead !== captured.binding.finalPrHead || afterOrca.known !== orca.known
    || afterOrca.agents > 0 || afterOrca.terminals > 0 || deps.holders(path).holders > 0 || !clean()) {
    return preserved('selected target/ref changed after launch-copy removal', { launchCopies });
  }
  const removal = deps.removeTree(path, orca.known);
  const after = listedGitRows(deps.git, canonical);
  const runtime = deps.orcaState(path);
  if (!removal.ok || after.has(path) || exists(path) || runtime.known || runtime.agents > 0
    || runtime.terminals > 0 || deps.holders(path).holders > 0) {
    return preserved(`removal not observed: ${oneLine(removal.detail) || 'tree, directory, pane or holder still present'}`,
      { launchCopies, branch });
  }
  // Shared branch policy revalidates merged PR, ownership and all-worktree detachment;
  // CAS uses only the OID captured before detachment.
  const branchDeletion = branchDecision(deps.runner, captured.binding);
  if (branchDeletion.decision === 'refused') return preserved(branchDeletion.reason, { launchCopies, branch, branchDeletion });
  return { path, status: 'removed', launchCopies, branch, branchDeletion, unreadableProcessObservations: unreadable };
}

/** Cleanup of exact listed trees, read-back, then the single completion or blocker message. */
export function runMergeCleanup(input: MergeCleanupInput, deps: MergeCleanupDeps): MergeCleanupReport {
  const canonical = deps.canonical ?? canon;
  const exists = deps.exists ?? pathExists;
  const order: string[] = [];
  const primary = canonical(input.primaryRoot);
  const own = canonical(input.ownWorktree);
  const trees: ListedTreeResult[] = [];
  const seen = new Set<string>();

  const lockPath = deps.lockPath ?? DEFAULT_WORKTREE_LIFECYCLE_EXCLUSION_PATH;
  let lock: ReturnType<typeof acquireLifecycleExclusion> = null;
  let lockFailure = `lifecycle exclusion lock is held or unreadable at ${lockPath}`;
  try {
    lock = acquireLifecycleExclusion(lockPath);
  } catch (error) {
    lockFailure = `lifecycle exclusion acquisition failed at ${lockPath}: ${oneLine(error instanceof Error ? error.message : String(error))}`;
  }
  const lockRefusal = `${lockFailure}; next: orchestrator verifies the exclusion owner/state and retries exact listed cleanup after it is available`;

  // Share continuation/ordinary teardown exclusion through the final target read-back.
  try {
    for (const raw of input.listed) {
      const path = canonical(raw);
      if (seen.has(path)) continue;
      seen.add(path);
      if (!lock) {
        trees.push({ path, status: 'preserved', reason: lockRefusal });
        continue;
      }
      let inventory: Map<string, GitWorktreeRow>;
      try {
        inventory = listedGitRows(deps.git, canonical);
        if (inventory.keys().next().value !== primary) throw new TypeError('selected primary repository does not match Git inventory');
      } catch (error) {
        trees.push({ path, status: 'preserved', reason: oneLine(error instanceof Error ? error.message : String(error)) });
        continue;
      }
      if (path === primary) {
        trees.push({ path, status: 'preserved', reason: 'named path is the primary checkout; never removed' });
        continue;
      }
      const caller = canonical(process.cwd());
      if (path === own || caller === path || caller.startsWith(`${path}/`)) {
        trees.push({ path, status: 'excluded_own_worktree', reason: 'merge agent own worktree; orchestrator removes it after the agent stops' });
        continue;
      }
      if (!inventory.has(path)) {
        if (exists(path)) {
          trees.push({ path, status: 'preserved', reason: 'path exists but is not a git worktree of this repository' });
        } else {
          trees.push({ path, status: 'preserved', reason: 'path already absent but associated ref binding is unproven; next: orchestrator verifies the previously captured exact ref and inventories' });
        }
        continue;
      }

      order.push(`cleanup:${path}`);
      try {
        trees.push(cleanupOneTree(path, primary, inventory.get(path)!, input, deps, exists, canonical));
      } catch (error) {
        // One tree failing never silences the coordinator report or stops independent trees.
        trees.push({
          path,
          status: 'preserved',
          reason: `cleanup could not be completed: ${oneLine(error instanceof Error ? error.message : String(error))}; next: orchestrator verifies and reconciles the exact residual`,
        });
      }
    }

    // Re-read every removed target immediately before delivering the aggregate result.
    for (let index = 0; index < trees.length; index += 1) {
      const tree = trees[index]!;
      if (tree.status !== 'removed') continue;
      try {
        const inventory = listedGitRows(deps.git, canonical);
        const runtime = deps.orcaState(tree.path);
        const ref = tree.branch ? deps.runner({ command: 'git', args: ['-C', primary, 'rev-parse', '--verify', '--quiet', `refs/heads/${tree.branch}`] }) : null;
        if (inventory.has(tree.path) || exists(tree.path) || runtime.known || runtime.agents > 0 || runtime.terminals > 0
          || deps.holders(tree.path).holders > 0 || (ref && (ref.ok || ref.outcome !== 'exit' || ref.exitCode !== 1))) {
          trees[index] = { ...tree, status: 'preserved', reason: `final read-back found residual tree, pane, holder or ref ${tree.branch ?? '(detached)'}; next: orchestrator reconciles the exact residual` };
        }
      } catch (error) {
        trees[index] = { ...tree, status: 'preserved', reason: `final read-back unverified: ${oneLine(error instanceof Error ? error.message : String(error))}; next: orchestrator verifies the exact residual` };
      }
    }
  } finally {
    if (lock) releaseLifecycleExclusion(lockPath, lock);
  }

  const blockers = trees
    .filter((tree) => tree.status === 'preserved')
    .map((tree) => `${tree.path}: ${tree.reason ?? 'preserved'}`);
  const head = `${String(input.prNumber)} ${input.mergeSha}`;
  const message = blockers.length === 0
    ? `MERGED ${head}`
    : oneLine(`CLEANUP_BLOCKED ${head} merged; ${blockers.join(' | ')}`);
  // The message is sent only now: after every listed tree was handled and read back.
  order.push('send');
  const delivery = deps.send(input.orchestratorHandle, message);
  return { trees, blockers, message, delivery, order };
}

function spawn(command: string, args: readonly string[], cwd?: string): GitResult {
  const result = runProcessSync({ command, args, cwd, inheritParentEnv: true, timeoutMs: 120_000 });
  return {
    ok: result.ok,
    stdout: result.stdout,
    stderr: `${result.stderr}${result.error ? String(result.error) : ''}`,
  };
}

export function defaultMergeCleanupDeps(repoRoot: string): MergeCleanupDeps {
  return {
    git: (args) => spawn('git', ['-C', repoRoot, ...args]),
    runner: ({ command, args, cwd, timeoutMs }) => runProcessSync({ command, args, cwd, timeoutMs, inheritParentEnv: true }),
    holders: (path) => {
      const census = collectProcessCensus(path);
      const self = new Set<number>([process.pid, process.ppid]);
      return {
        holders: census.processes.filter((row) => !self.has(row.pid)).length,
        unreadableCwd: census.observations.unreadableCwd,
        unreadableFd: census.observations.unreadableFd,
      };
    },
    orcaState: (path, expected) => {
      const list = spawn('orca', ['worktree', 'list', '--json']);
      const ps = spawn('orca', ['worktree', 'ps', '--json']);
      const terminals = spawn('orca', ['terminal', 'list', '--json']);
      if (!list.ok) throw new TypeError(list.stderr.trim() || 'orca worktree list failed');
      if (!ps.ok) throw new TypeError(ps.stderr.trim() || 'orca worktree ps failed');
      if (!terminals.ok) throw new TypeError(terminals.stderr.trim() || 'orca terminal list failed');
      const complete = (value: unknown, key: string, label: string): Record<string, unknown>[] => {
        if ((value as {ok?: unknown} | null)?.ok !== true) throw new TypeError(`${label} did not prove ok=true`);
        const result = (value as { result?: Record<string, unknown> } | null)?.result;
        const rows = result?.[key];
        if (!result || !Array.isArray(rows) || rows.some((row) => !row || typeof row !== 'object' || Array.isArray(row))) throw new TypeError(`${label} omitted or malformed result.${key}[]`);
        if (result.truncated === true) throw new TypeError(`${label} is truncated`);
        if (typeof result.totalCount === 'number' && result.totalCount !== rows.length) {
          throw new TypeError(`${label} totalCount does not match its rows`);
        }
        return rows as Record<string, unknown>[];
      };
      const registered = complete(JSON.parse(list.stdout), 'worktrees', 'orca worktree list');
      const worktrees = complete(JSON.parse(ps.stdout), 'worktrees', 'orca worktree ps');
      const termRows = complete(JSON.parse(terminals.stdout), 'terminals', 'orca terminal list');
      if ([...registered, ...worktrees].some(row => typeof row.path !== 'string' || !row.path)) throw new TypeError('Orca worktree inventory has an unbound row');
      const matches = (row: Record<string, unknown>) => typeof row.path === 'string' && canon(row.path) === path;
      const known = registered.filter(matches);
      const rows = worktrees.filter(matches);
      if (known.length > 1 || rows.length > 1 || known.length !== rows.length) throw new TypeError('Orca selected target binding is ambiguous');
      if (expected && known.length === 1) {
        const row = known[0]!;
        const branch = typeof row.branch === 'string' ? row.branch.replace(/^refs\/heads\//, '') : null;
        if (row.isMainWorktree === true || row.isArchived === true || row.head !== expected.head
          || (expected.branch === null ? row.branch !== '' : branch !== expected.branch)
          || (row.linkedPR !== undefined && row.linkedPR !== null && row.linkedPR !== expected.pr)) {
          throw new TypeError('Orca selected target identity differs from bound Git/PR facts');
        }
      }
      const agents = rows.reduce((sum, row) => {
        if (!Array.isArray(row.agents)) throw new TypeError('Orca selected target agent inventory is malformed');
        if (row.agents.some(agent => !agent || typeof agent.state !== 'string' || typeof agent.interrupted !== 'boolean')) throw new TypeError('Orca selected target agent inventory is malformed');
        return sum + row.agents.filter((agent) => agent.state !== 'done' || agent.interrupted === true).length;
      }, 0);
      const unverifiable = rows.reduce(
        (sum, row) => sum + (typeof row.unverifiableTerminalCount === 'number' ? row.unverifiableTerminalCount : 0),
        0,
      );
      const bound = termRows.filter((row) => typeof row.worktreePath === 'string' && canon(row.worktreePath) === path).length;
      return { known: known.length > 0, agents, terminals: bound + unverifiable };
    },
    removeTree: (path, orcaKnown) => {
      if (orcaKnown) {
        const viaOrca = spawn('orca', ['worktree', 'rm', '--worktree', `path:${path}`, '--json']);
        return { ok: viaOrca.ok, detail: viaOrca.ok ? 'orca worktree rm' : viaOrca.stderr || viaOrca.stdout };
      }
      const viaGit = spawn('git', ['-C', repoRoot, 'worktree', 'remove', path]);
      return { ok: viaGit.ok, detail: viaGit.ok ? 'git worktree remove' : viaGit.stderr };
    },
    send: (handle, text) => {
      try {
        const executable = resolveOrcaExecutable();
        const shown = spawn(executable, ['terminal', 'show', '--terminal', handle, '--json']);
        const observed = shown.ok ? JSON.parse(shown.stdout) : null;
        const terminal = observed?.ok === true ? observed.result?.terminal : null;
        const incarnation = terminal?.handle === handle && typeof terminal.incarnationId === 'string'
          ? terminal.incarnationId : undefined;
        const sent = spawn(executable, promptSendArgv(handle, text));
        const receipt = classifyPromptSendReceipt(sent.ok ? JSON.parse(sent.stdout) : null, handle, incarnation);
        if (receipt.status === 'turn_started') return { ok: true, detail: 'sent' };
      } catch { /* Malformed output cannot prove submission. */ }
      return { ok: false, detail: 'delivery unverified; next: owner reads the exact orchestrator pane; do not resend' };
    },
  };
}

function valuesAfter(argv: readonly string[], name: string): string[] {
  const values: string[] = [];
  argv.forEach((item, index) => {
    if (item === name && argv[index + 1] !== undefined) values.push(argv[index + 1]!);
  });
  return values;
}

function main(argv = process.argv.slice(2)): void {
  const [repoRoot] = valuesAfter(argv, '--repo-root');
  const [primaryRoot] = valuesAfter(argv, '--primary-root');
  if (argv.includes('--launch-copies-only')) {
    console.error('standalone launch-copy removal refused; use exact selected-target teardown or listed cleanup after identity, clean-state and quiescence proof');
    process.exitCode = 2;
    return;
  }
  const [own] = valuesAfter(argv, '--own-worktree');
  const [pr] = valuesAfter(argv, '--pr');
  const [sha] = valuesAfter(argv, '--merge-sha');
  const [initialHead] = valuesAfter(argv, '--expected-head');
  const [handle] = valuesAfter(argv, '--orchestrator-handle');
  const listed = valuesAfter(argv, '--worktree');
  const prNumber = Number.parseInt(pr ?? '', 10);
  if (!repoRoot || !primaryRoot || !own || !sha || !handle || listed.length === 0 || !Number.isInteger(prNumber)) {
    console.error('usage: merge-cleanup.ts --repo-root R --primary-root P --own-worktree W --pr N --merge-sha S [--expected-head H0] --orchestrator-handle H --worktree PATH [--worktree PATH ...]');
    process.exitCode = 2;
    return;
  }
  const report = runMergeCleanup(
    { primaryRoot, ownWorktree: own, listed, prNumber, mergeSha: sha, ...(initialHead ? { initialHead } : {}), orchestratorHandle: handle },
    defaultMergeCleanupDeps(repoRoot),
  );
  console.log(JSON.stringify(report, null, 2));
  process.exitCode = report.delivery.ok && report.blockers.length === 0 ? 0 : 1;
}

if (process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href) main();
