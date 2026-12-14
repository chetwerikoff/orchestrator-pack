import { lstatSync, rmSync } from 'node:fs';
import { join } from 'node:path';

/** The only disposable ignored launch-copy paths (Issues #2782, #2974). */
export const LAUNCH_COPY_PATHS: readonly string[] = [
  '.env',
  '.claude/skills/discuss-with-gpt/local.config.json',
];

export type LaunchCopyPreserveReason = 'unverified' | 'not_ignored' | 'remove_failed';

export interface LaunchCopyResult {
  readonly removed: readonly string[];
  readonly preserved: readonly { readonly path: string; readonly reason: LaunchCopyPreserveReason }[];
}

export interface GitResult {
  readonly ok: boolean;
  readonly stdout: string;
  readonly stderr: string;
}

export type GitRunner = (args: readonly string[]) => GitResult;

type PathInspection = 'absent' | 'regular-file' | 'nonregular' | 'error';

/** Never follow a symlink in the relative path, including an intermediate directory. */
function inspectPath(worktree: string, relative: string): PathInspection {
  const segments = relative.split('/');
  let path = worktree;
  try {
    for (const [index, segment] of segments.entries()) {
      path = join(path, segment);
      const stat = lstatSync(path);
      if (stat.isSymbolicLink()) return 'nonregular';
      if (index === segments.length - 1) return stat.isFile() ? 'regular-file' : 'nonregular';
      if (!stat.isDirectory()) return 'nonregular';
    }
    return 'error';
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'ENOENT' ? 'absent' : 'error';
  }
}

/** Non-mutating inspection; the caller owns exact-target, clean-state and quiescence proof. */
export function inspectLaunchCopies(worktree: string, git: GitRunner): {
  readonly removable: readonly string[];
  readonly preserved: LaunchCopyResult['preserved'];
} {
  const removable: string[] = [];
  const preserved: { path: string; reason: LaunchCopyPreserveReason }[] = [];
  for (const relative of LAUNCH_COPY_PATHS) {
    const inspection = inspectPath(worktree, relative);
    if (inspection === 'absent') continue;
    if (inspection !== 'regular-file') {
      preserved.push({ path: relative, reason: 'unverified' });
      continue;
    }
    const ignored = git(['-C', worktree, 'check-ignore', '-q', '--', relative]);
    const tracked = git(['-C', worktree, 'ls-files', '--cached', '-z', '--', relative]);
    if (!tracked.ok) {
      preserved.push({ path: relative, reason: 'unverified' });
    } else if (!ignored.ok || tracked.stdout.length !== 0) {
      preserved.push({ path: relative, reason: 'not_ignored' });
    } else {
      removable.push(relative);
    }
  }
  return { removable, preserved };
}

/**
 * Remove only the two regular, proven untracked and ignored copies in an already-authorized,
 * quiesced, clean selected tree. Primary counterparts are not inspected and bytes are never read.
 * An unknown/nonregular/tracked path or removal failure remains a refusal.
 */
export function removeLaunchCopies(worktree: string, git: GitRunner): LaunchCopyResult {
  const { removable, preserved: refused } = inspectLaunchCopies(worktree, git);
  const removed: string[] = [];
  const preserved = [...refused];
  if (preserved.length > 0) return { removed, preserved };
  for (const relative of removable) {
    // Recheck path shape immediately before unlinking, including its parent directories.
    if (inspectPath(worktree, relative) !== 'regular-file') {
      preserved.push({ path: relative, reason: 'unverified' });
      break;
    }
    try {
      rmSync(join(worktree, relative));
      removed.push(relative);
    } catch {
      preserved.push({ path: relative, reason: 'remove_failed' });
      break;
    }
  }
  return { removed, preserved };
}
