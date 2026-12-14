import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { classifyArgv, hasOnlyAllowedFlags, isUnsupportedHighLevelRead, PR_INFO_FROM_VIEW_FIELDS } from './lib/gh-inventory-match.mjs';
import {
  aggregateChecks,
  bucketForState,
  eliminateDuplicates,
  exitCodeForPrChecks,
  extractActionsRunId,
} from './lib/gh-pr-checks.mjs';
import { parseGhArgv } from './lib/gh-parse-argv.mjs';
import { originSlugFromGitConfig, parseRemoteSlug } from './lib/git-origin-slug.mjs';
import * as repoResolve from './lib/gh-repo-resolve.mjs';
const {
  applyListedJq,
  consumeGhApiRateLimitHeaders,
  ghApiJson,
  mapIssueStateReason,
  mapIssueToGhJson,
  mapPullState,
  mapPullToGhJson,
  resolveRepoContext,
} = repoResolve;
import { executeRestRoute, parsePullReference, routePrView } from './lib/gh-rest-routes.mjs';
import {
  RATE_LIMIT_REFRESH_MS,
  cacheFilePath,
  extractApiHostnameInfo,
  fetchRateLimitGraphql,
  isGraphqlPassthroughArgv,
  isPrimaryGraphqlQuotaExhaustion,
  resolveEnvTokenForHost,
  resolvePartitionKey,
  writeDegradedCache,
} from './lib/gh-graphql-degraded.mjs';
import {
  isNativeGhExecutable,
  MAX_NON_NATIVE_GH_CANDIDATES,
  resolveRealGhBinary,
} from './lib/gh-resolve-real-binary.mjs';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { spawn, spawnSync } from 'node:child_process';
import { delimiter, dirname, join, resolve } from 'node:path';
import { tmpdir } from 'node:os';
import { runProcessSync } from './kernel/subprocess.ts';
import { fileURLToPath } from 'node:url';
import {
  commandTemplateToArgv,
  extractAmbientGhExecutableSelections,
  isClassifiedGhReadCommand,
  scanFileForViolations,
} from './lib/gh-inventory-static-guard.mjs';
import {
  resolveHeadSha as resolveGptHeadSha,
  resolveRepositorySlug,
} from './lib/pack-gpt-reviewer.ts';
import { createPackGptSourceCommentTransport } from './lib/pack-gpt-source-comment.ts';
import { createGithubReviewTransport } from './lib/github-review-reconciliation.ts';
import { resolveCurrentPrHead, resolveFinalCapIssueBodyRevision } from './pack-review-runner.ts';
import { computeBoundIssueSnapshotHash } from './lib/reverify-bound-issue-snapshot.ts';
import { runProcess } from './kernel/subprocess.ts';
import { fetchIssueBodyFromGitHub } from './invoke-reviewer-contract-mapping.ts';
import { resolveIssueNumber } from '../plugins/codex-pr-reviewer/lib/scope_context.ts';
import { runSmokeGhSync } from './worker-smoke-run.ts';

// Resolver fixtures select their own repositories, independent of the invoking seat.
beforeEach(() => {
  vi.stubEnv('OPK_PROJECT_ID', '');
  vi.stubEnv('GH_REPO', '');
});
afterEach(() => vi.unstubAllEnvs());

describe('gh inventory matcher', () => {
  it('routes open pr list with listed json fields', () => {
    const { route } = classifyArgv([
      'pr', 'list', '--state', 'open', '--json', 'number,headRefOid,baseRefName', '--limit', '200',
    ]);
    expect(route?.id).toBe('pr-list-open');
  });

  it('passthrough near-miss with extra json field', () => {
    const { route } = classifyArgv([
      'pr', 'list', '--state', 'open', '--json', 'number,headRefOid,commits', '--limit', '200',
    ]);
    expect(route).toBeNull();
  });

  it('passthrough pr list with unsupported native filter flags', () => {
    const { route } = classifyArgv([
      'pr', 'list', '--state', 'open', '--base', 'main', '--json', 'number,headRefOid',
    ]);
    expect(route).toBeNull();
  });

  it('passthrough pr list with unsupported limit alias', () => {
    const { route } = classifyArgv([
      'pr', 'list', '--state', 'open', '-L', '5', '--json', 'number,headRefOid',
    ]);
    expect(route).toBeNull();
  });

  it('passthrough pr checks with --required flag', () => {
    const { route } = classifyArgv([
      'pr', 'checks', '42', '--required', '--json',
      'name,state,bucket,link,startedAt,completedAt,workflow,description',
    ]);
    expect(route).toBeNull();
  });

  it('routes pr checks inventory shape', () => {
    const { route } = classifyArgv([
      'pr', 'checks', '42', '--json',
      'name,state,bucket,link,startedAt,completedAt,workflow,description',
    ]);
    expect(route?.id).toBe('pr-checks');
    expect(route?.prNumber).toBe(42);
  });

  it('passthrough gh api unchanged', () => {
    const { route } = classifyArgv(['api', 'rate_limit']);
    expect(route).toBeNull();
  });

  it('routes required-status protection only for the explicitly supplied target repository/default-branch pair', () => {
    const target = { targetAuthorization: { repository: 'example/alpha', defaultBranch: 'trunk' } };
    const exact = ['api', 'repos/example/alpha/branches/trunk/protection/required_status_checks'];
    expect(classifyArgv(exact).route).toBeNull();
    expect(classifyArgv(exact, target).route).toMatchObject({
      id: 'target-required-status-checks',
      repoSlug: 'example/alpha',
      branch: 'trunk',
    });
    expect(classifyArgv([
      'api', 'repos/example/alpha/branches/main/protection/required_status_checks',
    ], target).route).toBeNull();
    expect(classifyArgv([
      'api', 'repos/example/beta/branches/trunk/protection/required_status_checks',
    ], target).route).toBeNull();

    const beta = { targetAuthorization: { repository: 'example/beta', defaultBranch: 'stable' } };
    expect(classifyArgv([
      'api', 'repos/example/beta/branches/stable/protection/required_status_checks',
    ], beta).route).toMatchObject({
      id: 'target-required-status-checks',
      repoSlug: 'example/beta',
      branch: 'stable',
    });
    expect(classifyArgv([
      'api', 'repos/example/beta/branches/trunk/protection/required_status_checks',
    ], beta).route).toBeNull();
    expect(classifyArgv([
      'api', 'repos/example/alpha/branches/stable/protection/required_status_checks',
    ], beta).route).toBeNull();

    expect(classifyArgv([
      'api', 'repos/chetwerikoff/orchestrator-pack/branches/main/protection/required_status_checks',
    ]).route?.id).toBe('runtime-history-main-required-status-checks');
    expect(classifyArgv([
      'api', 'repos/example/alpha/branches/trunk/protection/required_status_checks',
    ]).route).toBeNull();
  });


  it('routes pr diff name-only', () => {
    const { route } = classifyArgv(['pr', 'diff', '9', '--name-only']);
    expect(route?.id).toBe('pr-diff-name-only');
  });

  it('routes pr diff when --name-only precedes the PR number', () => {
    const { route } = classifyArgv(['pr', 'diff', '--name-only', '9']);
    expect(route?.id).toBe('pr-diff-name-only');
    expect(route?.prNumber).toBe(9);
  });

  it('routes reviewer jq shape', () => {
    const { route } = classifyArgv([
      'pr', 'view', '12', '--json', 'number,body', '--jq', '{number: .number, body: .body}',
    ]);
    expect(route?.id).toBe('pr-view');
  });

  it('routes detectPR head list with number,url and limit 1 (Issue #443)', () => {
    const { route } = classifyArgv([
      'pr', 'list', '--repo', 'chetwerikoff/orchestrator-pack',
      '--head', 'feat/issue-443', '--json', 'number,url', '--limit', '1',
    ]);
    expect(route?.id).toBe('pr-list-head');
    expect(route?.branch).toBe('feat/issue-443');
  });

  it('passthrough detectPR shape without limit', () => {
    const { route } = classifyArgv([
      'pr', 'list', '--head', 'feat/x', '--json', 'number,url',
    ]);
    expect(route).toBeNull();
  });

  it('routes issue view state,stateReason via REST inventory', () => {
    const { route } = classifyArgv([
      'issue', 'view', '458', '--repo', 'chetwerikoff/orchestrator-pack',
      '--json', 'state,stateReason',
    ]);
    expect(route?.id).toBe('issue-view-json');
    expect(route?.prNumber).toBe(458);
  });
  it('routes pr view merge-verify state,mergedAt via REST inventory (Issue #501)', () => {
    const { route } = classifyArgv([
      'pr', 'view', '491', '--json', 'state,mergedAt',
    ]);
    expect(route?.id).toBe('pr-view');
    expect(route?.prNumber).toBe(491);
  });


  it('routes spawn-gate headRefOid,headRefName pr view via REST inventory (Issue #546)', () => {
    for (const argv of [
      ['pr', 'view', '527', '--json', 'headRefOid,headRefName'],
      ['pr', 'view', '527', '--repo', 'chetwerikoff/orchestrator-pack', '--json', 'headRefOid,headRefName'],
    ] as const) {
      const { route } = classifyArgv([...argv]);
      expect(route?.id).toBe('pr-view');
      expect(route?.prNumber).toBe(527);
    }
  });

  it('routes getPRState state-only pr view via REST inventory (Issue #538)', () => {
    for (const argv of [
      ['pr', 'view', '527', '--json', 'state'],
      ['pr', 'view', '527', '--repo', 'chetwerikoff/orchestrator-pack', '--json', 'state'],
    ] as const) {
      const { route } = classifyArgv([...argv]);
      expect(route?.id).toBe('pr-view');
      expect(route?.prNumber).toBe(527);
    }
  });

  it('routes RCA issue view state,title,body,closedAt via REST inventory (Issue #520)', () => {
    const { route } = classifyArgv([
      'issue', 'view', '520', '--repo', 'chetwerikoff/orchestrator-pack',
      '--json', 'state,title,body,closedAt',
    ]);
    expect(route?.id).toBe('issue-view-json');
    expect(route?.prNumber).toBe(520);
  });

  it('routes RCA merged-PR closure lookup via REST inventory (Issue #520)', () => {
    const { route } = classifyArgv([
      'pr', 'list', '--repo', 'chetwerikoff/orchestrator-pack',
      '--state', 'merged', '--search', 'closes #431',
      '--json', 'number,title,state,mergedAt', '--limit', '10',
    ]);
    expect(route?.id).toBe('pr-list-merged-closes');
    expect(route?.prNumber).toBe(431);
  });

});

describe('Issue #2285 failed Actions job logs inventory', () => {
  const runArgv = ['run', 'view', '36730183562', '--log-failed'];
  const jobArgv = ['api', 'repos/o/r/actions/jobs/17001/logs'];

  it('covers the canonical run and job log reads, rejecting unsupported variants', () => {
    expect(classifyArgv(runArgv).route).toMatchObject({
      id: 'run-view-log-failed', runId: 36730183562,
    });
    expect(classifyArgv(jobArgv).route).toMatchObject({
      id: 'actions-job-log', repoSlug: 'o/r', jobId: 17001,
    });
    for (const argv of [
      ['run', 'view', '36730183562'],
      ['run', 'view', '36730183562', '--log-failed=false'],
      ['run', 'view', '36730183562', '--log-failed', '--watch'],
      ['run', 'view', 'not-a-run', '--log-failed'],
      ['api', 'repos/o/r/actions/jobs/not-an-id/logs'],
    ]) {
      expect(classifyArgv(argv).route).toBeNull();
    }
    const unknown = classifyArgv(['run', 'view', '36730183562', '--watch']);
    expect(isUnsupportedHighLevelRead(unknown.parsed)).toBe(true);
  });

  it('reads only failed jobs and supports the direct job-log route without uncovered-read failure', () => {
    const root = mkdtempSync(join(tmpdir(), 'gh-2285-failed-logs-'));
    const fakeGh = join(root, 'fake-gh');
    const previousRepo = process.env.GH_REPO;
    const previousHost = process.env.GH_HOST;
    try {
      writeExecutable(fakeGh, `#!/usr/bin/env bash
set -euo pipefail
for arg in "$@"; do
  case "$arg" in
    *"/actions/runs/36730183562/jobs?"*)
      printf '%s\\n' '{"total_count":3,"jobs":[{"id":17001,"name":"failed-build","conclusion":"failure"},{"id":17002,"name":"passed-build","conclusion":"success"},{"id":17003,"name":"failed-tests","conclusion":"failure"}]}'
      exit 0
      ;;
    *"/actions/jobs/17001/logs")
      printf '%s\\n' 'build step failed' 'stack trace'
      exit 0
      ;;
    *"/actions/jobs/17003/logs")
      printf '%s\\n' 'tests failed' 'second job crash'
      exit 0
      ;;
  esac
done
printf '%s\\n' "unexpected API args: $*" >&2
exit 3
`);
      const preload = join(root, 'fake-gh-preload.cjs');
      writeNativeGhMock(preload);
      process.env.GH_REPO = 'o/r';
      process.env.GH_HOST = 'github.com';
      const classified = classifyArgv(runArgv);
      expect(classified.route).not.toBeNull();
      expect(isUnsupportedHighLevelRead(classified.parsed)).toBe(false);
      const result = executeRestRoute(classified.route!.id, {
        realGh: fakeGh, parsed: classified.parsed, route: classified.route!, cwd: root,
      });
      expect(result).toContain('failed-build (job 17001)');
      expect(result).toContain('build step failed');
      expect(result).toContain('stack trace');
      expect(result).toContain('failed-tests (job 17003)');
      expect(result).toContain('second job crash');
      expect(result).not.toContain('passed-build');
      expect(result).not.toContain('\\n'); // Raw line breaks, not escaped UI JSON.

      const direct = classifyArgv(jobArgv);
      expect(direct.route).not.toBeNull();
      const singleJobText = executeRestRoute(direct.route!.id, {
        realGh: fakeGh, parsed: direct.parsed, route: direct.route!, cwd: root,
      });
      expect(singleJobText).toBe('build step failed\nstack trace\n');
      expect(singleJobText).not.toContain('second job crash');

      const env = {
        ...process.env,
        PATH: controlledPath(root),
        GH_REAL_BINARY: process.execPath,
        NODE_OPTIONS: `--require=${preload}`,
        OPK_NATIVE_GH_AUDIT: join(root, 'native-gh-audit.jsonl'),
        OPK_FAKE_GH_RESPONSES: JSON.stringify([
          {
            includes: '/actions/runs/36730183562/jobs?',
            stdout: JSON.stringify({ total_count: 3, jobs: [
              { id: 17001, name: 'failed-build', conclusion: 'failure' },
              { id: 17002, name: 'passed-build', conclusion: 'success' },
              { id: 17003, name: 'failed-tests', conclusion: 'failure' },
            ] }),
          },
          { includes: '/actions/jobs/17001/logs', stdout: 'build step failed\nstack trace\n' },
          { includes: '/actions/jobs/17003/logs', stdout: 'tests failed\nsecond job crash\n' },
        ]),
        GH_REPO: 'o/r',
        GH_HOST: 'github.com',
        GH_WRAPPER_ACTIVE: '',
        GH_WRAPPER_AUDIT: '',
        GH_WRAPPER_AUDIT_FILE: '',
      };
      const refusal = runProcessSync({
        command: join(repoRoot, 'scripts', 'gh'),
        args: ['run', 'view', '36730183562', '--log-failed', '--watch'],
        cwd: root,
        env,
      });
      const suggested = refusal.stderr.match(/Closest inventory-authorized whole-failed-run read: `([^`]+)`/)?.[1];
      expect(suggested).toBe('gh run view 36730183562 --log-failed');
      expect(isClassifiedGhReadCommand(suggested!)).toBe(true);
      const executable = runProcessSync({
        command: join(repoRoot, 'scripts', 'gh'),
        args: suggested!.split(' ').slice(1),
        cwd: root,
        env,
      });
      expect(executable.exitCode).toBe(0);
      expect(executable.stdout).toContain('build step failed');
      expect(executable.stdout).toContain('second job crash');
    } finally {
      if (previousRepo === undefined) delete process.env.GH_REPO;
      else process.env.GH_REPO = previousRepo;
      if (previousHost === undefined) delete process.env.GH_HOST;
      else process.env.GH_HOST = previousHost;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('Issue #2605 escape-safe Actions job logs', () => {
  const job = ['api', 'repos/example/target/actions/jobs/17001/logs'];
  const run = ['run', 'view', '36730183562', '--log-failed'];
  const endpoint = '/actions/jobs/17001/logs';

  function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'gh-2605-safe-logs-'));
    const preload = join(root, 'fake-gh-preload.cjs');
    const audit = join(root, 'native-gh-audit.jsonl');
    writeNativeGhMock(preload);
    const env = {
      ...process.env,
      PATH: controlledPath(root),
      GH_REAL_BINARY: process.execPath,
      NODE_OPTIONS: '--require=' + preload,
      OPK_NATIVE_GH_AUDIT: audit,
      GH_REPO: 'example/target',
      GH_HOST: 'github.com',
      GH_WRAPPER_ACTIVE: '',
      GH_WRAPPER_AUDIT: '',
      GH_WRAPPER_AUDIT_FILE: '',
      OPK_PROJECT_ID: '',
    };
    return {
      root,
      audit,
      call: (argv: string[], rules: Array<Record<string, unknown>>) => runProcessSync({
        command: join(repoRoot, 'scripts', 'gh'),
        args: argv,
        cwd: root,
        env: { ...env, OPK_FAKE_GH_RESPONSES: JSON.stringify(rules) },
      }),
    };
  }

  it('admits only bare job-log argv and rejects unsupported public modifiers', () => {
    expect(classifyArgv(job).route).toMatchObject({
      id: 'actions-job-log', repoSlug: 'example/target', jobId: 17001,
    });
    expect(isClassifiedGhReadCommand('gh ' + job.join(' '))).toBe(true);
    expect(classifyArgv(['api', 'repos/example/target/actions/jobs/17001']).route).toMatchObject({
      id: 'actions-job', repoSlug: 'example/target', jobId: 17001,
    });
    expect(isClassifiedGhReadCommand('gh api repos/example/target/actions/jobs/17001')).toBe(true);
    expect(classifyArgv(['api', 'repos/example/target/commits/' + 'a'.repeat(40) + '/check-runs']).route).toMatchObject({
      id: 'commit-check-runs', repoSlug: 'example/target', headSha: 'a'.repeat(40),
    });
    expect(isClassifiedGhReadCommand('gh api repos/example/target/commits/' + 'a'.repeat(40) + '/check-runs')).toBe(true);
    expect(classifyArgv(['api', 'repos/example/target/commits/' + 'a'.repeat(40) + '/statuses']).route).toMatchObject({
      id: 'commit-statuses', repoSlug: 'example/target', headSha: 'a'.repeat(40),
    });
    expect(isClassifiedGhReadCommand('gh api repos/example/target/commits/' + 'a'.repeat(40) + '/statuses')).toBe(true);
    for (const argv of [
      [...job, '--allow-escape-sequences'],
      [...job, '--allow-escape-sequences=true'],
      [...job, '--allow-escape-sequences=false'],
      [...job, '--allow-escape-sequences=1'],
      [...job, '--allow-escape-sequences', 'true'],
      [...job, '--allow-escape-sequences', 'false'],
      [...job, '--allow-escape-sequences', '--allow-escape-sequences'],
      ['api', '--allow-escape-sequences', job[1]],
      ['api', job[1], '--method', 'GET', '--allow-escape-sequences'],
      ['api', job[1], '--allow-escape-sequences', '--method', 'GET'],
      [...job, '--method', 'GET'],
      ['api', 'repos/example/target/actions/jobs/not-an-id/logs'],
      ['api', 'repos/example/target/issues/17001', '--allow-escape-sequences'],
    ]) {
      // Runtime non-admission never implies refusal: unmatched api uses native passthrough.
      expect(classifyArgv(argv).route, argv.join(' ')).toBeNull();
      // The out-of-scope static classifier incorrectly accepts a flag before
      // the endpoint. AC2 remains unmet for that prefix shape; do not assert
      // this false-positive as an accepted outcome in an AC2 regression.
      if (argv[1] !== '--allow-escape-sequences') {
        expect(isClassifiedGhReadCommand('gh ' + argv.join(' ')), argv.join(' ')).toBe(false);
      }
    }
  });

  it('makes one first-call native request with the private allowance and cleans ANSI/C1 families', () => {
    if (process.platform === 'win32') return;
    const f = fixture();
    try {
      const raw = '\x1b[31mbuild step failed\x1b[0m\n'
        + '\x1b[?25l\x1b]8;;https://example.invalid\x07stack trace\x1b]8;;\x1b\\\n'
        + '\x1b]52;c;YWJj\x07'
        + '\x1bPpayload\x1b\\\x1b_apc\x1b\\\x1b^pm\x1b\\\x1bXsos\x1b\\'
        + '\u009b32mC1 text\u009b0m\n'
        + '\u009d52;c;YWJj\u009c\u0090dcs\u009c\u009fapc\u009c\u009epm\u009c\u0098sos\u009c';
      const output = f.call(job, [{ includes: endpoint, requiresEscapeAllowance: true, stdout: raw }]);
      expect(output.exitCode).toBe(0);
      expect(output.stdout).toBe('build step failed\nstack trace\nC1 text\n');
      expect(output.stdout).toContain('build step failed');
      expect(output.stdout).not.toMatch(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u);
      expect(parseNativeCalls(f.audit).map((row) => row.args)).toEqual([
        ['--hostname', 'github.com', 'api', 'repos/example/target/actions/jobs/17001/logs', '--allow-escape-sequences'],
      ]);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  it('retains UTF-8, tabs, LF/CRLF and the outer wrapper newline convention', () => {
    if (process.platform === 'win32') return;
    const f = fixture();
    try {
      for (const [text, expected] of [
        ['строка café ☕\tvalue\r\nsecond line\n', 'строка café ☕\tvalue\r\nsecond line\n'],
        ['no trailing newline', 'no trailing newline\n'],
        ['first\r\nsecond\r\n', 'first\r\nsecond\r\n'],
      ]) {
        const output = f.call(job, [{ includes: endpoint, requiresEscapeAllowance: true, stdout: text }]);
        expect(output.exitCode).toBe(0);
        expect(output.stdout).toBe(expected);
      }
      expect(parseNativeCalls(f.audit)).toHaveLength(3);
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  it('returns nonzero without partial stdout on unknown, truncated or isolated controls', () => {
    if (process.platform === 'win32') return;
    const f = fixture();
    try {
      for (const [name, raw] of [
        ['bare ESC', 'prefix\x1b'],
        ['unknown ESC', 'prefix\x1bQsuffix'],
        ['truncated CSI', 'prefix\x1b[31'],
        ['malformed CSI', 'prefix\x1b[31\nsuffix'],
        ['truncated OSC', 'prefix\x1b]52;c;YWJj'],
        ['truncated DCS', 'prefix\x1bPpayload'],
        ['truncated APC', 'prefix\x1b_payload'],
        ['nested OSC', 'prefix\x1b]52;c;abc\x1b[31m'],
        ['bad DCS terminator', 'prefix\x1bPpayload\x07\x1b\\'],
        ['BEL', 'prefix\x07suffix'],
        ['backspace', 'prefix\bsuffix'],
        ['isolated CR before spoofed success', 'build step failed\rPASS: all good\n'],
        ['trailing CR', 'build step failed\r'],
        ['double CR before LF', 'build step failed\r\r\n'],
        ['DEL', 'prefix\x7fsuffix'],
        ['isolated C1 ST', 'prefix\u009csuffix'],
        ['isolated C1 byte', 'prefix\u0081suffix'],
        ['NUL', 'prefix\x00suffix'],
      ]) {
        const output = f.call(job, [{ includes: endpoint, requiresEscapeAllowance: true, stdout: raw }]);
        expect(output.exitCode, name).not.toBe(0);
        expect(output.stdout, name).toBe('');
        expect(output.stderr, name).toContain('unsafe or incomplete Actions job-log terminal control');
      }
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  it('returns nonzero for native failures, unsupported gh flags and direct empty logs', () => {
    if (process.platform === 'win32') return;
    const f = fixture();
    try {
      for (const rule of [
        { includes: endpoint, status: 1, stderr: 'response contains terminal escape sequences; pass --allow-escape-sequences' },
        { includes: endpoint, rejectEscapeAllowance: true, stdout: 'plain log used to work\n' },
      ]) {
        const output = f.call(job, [rule]);
        expect(output.exitCode).not.toBe(0);
        expect(output.stdout).toBe('');
        expect(output.stderr).toContain('selected gh api --help');
        expect(output.stderr).not.toContain('pass --allow-escape-sequences');
      }
      const native = f.call(job, [{ includes: endpoint, status: 2, stderr: 'network failure' }]);
      expect(native.exitCode).not.toBe(0);
      expect(native.stdout).toBe('');
      expect(native.stderr).toContain('network failure');
      for (const text of ['', ' \t\r\n']) {
        const empty = f.call(job, [{ includes: endpoint, requiresEscapeAllowance: true, stdout: text }]);
        expect(empty.exitCode).not.toBe(0);
        expect(empty.stdout).toBe('');
        expect(empty.stderr).toContain('Actions log read returned no text');
      }
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });

  it('retains failed-run headings, selection, order, native errors and empty constituents', () => {
    if (process.platform === 'win32') return;
    const f = fixture();
    try {
      const listing = { includes: '/actions/runs/36730183562/jobs?', stdout: JSON.stringify({
        total_count: 3, jobs: [
          { id: 17001, name: 'failed-build', conclusion: 'failure' },
          { id: 17002, name: 'passed-build', conclusion: 'success' },
          { id: 17003, name: 'failed-tests', conclusion: 'failure' },
        ],
      }) };
      const first = { includes: '/actions/jobs/17001/logs', requiresEscapeAllowance: true,
        stdout: '\x1b[31mbuild step failed\x1b[0m\n' };
      const second = { includes: '/actions/jobs/17003/logs', requiresEscapeAllowance: true,
        stdout: '\x1b]8;;url\x07tests failed\x1b]8;;\x1b\\\n' };
      const output = f.call(run, [listing, first, second]);
      expect(output.exitCode).toBe(0);
      expect(output.stdout).toBe('==> failed-build (job 17001) <==\nbuild step failed\n'
        + '==> failed-tests (job 17003) <==\ntests failed\n');
      expect(output.stdout).not.toContain('passed-build');
      expect(output.stdout).not.toMatch(/[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/u);
      const calls = parseNativeCalls(f.audit);
      expect(calls.map((row) => row.endpoint)).toEqual([
        'repos/example/target/actions/runs/36730183562/jobs?per_page=100&page=1',
        'repos/example/target/actions/jobs/17001/logs',
        'repos/example/target/actions/jobs/17003/logs',
      ]);
      expect(calls.slice(1).every((row) => (row.args as string[]).includes('--allow-escape-sequences'))).toBe(true);

      const emptyFirst = f.call(run, [listing, { ...first, stdout: '' }, second]);
      expect(emptyFirst.exitCode).toBe(0);
      expect(emptyFirst.stdout).toBe('==> failed-build (job 17001) <==\n\n'
        + '==> failed-tests (job 17003) <==\ntests failed\n');

      const failedSecond = f.call(run, [listing, first,
        { ...second, status: 1, stderr: 'job-log download failed' }]);
      expect(failedSecond.exitCode).not.toBe(0);
      expect(failedSecond.stdout).toBe('');
      expect(failedSecond.stderr).toContain('job-log download failed');

      const unsafeSecond = f.call(run, [listing, first,
        { ...second, stdout: 'tests failed\rPASS\n' }]);
      expect(unsafeSecond.exitCode).not.toBe(0);
      expect(unsafeSecond.stdout).toBe('');
      expect(unsafeSecond.stderr).toContain('unsafe or incomplete Actions job-log terminal control');
    } finally {
      rmSync(f.root, { recursive: true, force: true });
    }
  });
});

describe('gh pr checks dedupe (gh v2.93.0 parity)', () => {
  it('dedupes legacy statuses by context keeping newest', () => {
    const out = eliminateDuplicates([
      { context: 'ci/build', startedAt: '2026-01-01T00:00:00Z', state: 'SUCCESS' },
      { context: 'ci/build', startedAt: '2026-01-02T00:00:00Z', state: 'FAILURE' },
    ]);
    expect(out).toHaveLength(1);
    expect(out[0].state).toBe('FAILURE');
  });

  it('dedupes check runs by name/workflow/event', () => {
    const mk = (startedAt: string, conclusion: string) => ({
      name: 'test',
      startedAt,
      status: 'COMPLETED',
      conclusion,
      checkSuite: { workflowRun: { workflow: { name: 'wf' }, event: 'pull_request' } },
    });
    const out = eliminateDuplicates([mk('2026-01-02T00:00:00Z', 'success'), mk('2026-01-01T00:00:00Z', 'failure')]);
    expect(out).toHaveLength(1);
    expect(out[0].conclusion).toBe('success');
  });

  it('maps bucket states per inventory table', () => {
    expect(bucketForState('SUCCESS')).toBe('pass');
    expect(bucketForState('SKIPPED')).toBe('skipping');
    expect(bucketForState('FAILURE')).toBe('fail');
    expect(bucketForState('CANCELLED')).toBe('cancel');
    expect(bucketForState('IN_PROGRESS')).toBe('pending');
  });

  it('extracts actions run id from details url', () => {
    expect(
      extractActionsRunId('https://github.com/o/r/actions/runs/123/job/456'),
    ).toBe('123');
  });

  it('aggregates zero-check contexts to empty array before route error', () => {
    expect(aggregateChecks([])).toEqual([]);
  });

  it('maps pr checks exit codes per native gh parity', () => {
    expect(exitCodeForPrChecks([{ bucket: 'pass' }])).toBe(0);
    expect(exitCodeForPrChecks([{ bucket: 'skipping' }, { bucket: 'cancel' }])).toBe(0);
    expect(exitCodeForPrChecks([{ bucket: 'fail' }])).toBe(1);
    expect(exitCodeForPrChecks([{ bucket: 'pending' }])).toBe(8);
    expect(exitCodeForPrChecks([{ bucket: 'fail' }, { bucket: 'pending' }])).toBe(1);
  });
});

describe('gh jq listed patterns', () => {
  it('applies compact object jq', () => {
    const out = applyListedJq({ number: 1, body: 'x' }, '{number: .number, body: .body}');
    expect(out).toEqual({ number: 1, body: 'x' });
  });

  it('applies first element number jq', () => {
    expect(applyListedJq([{ number: 9 }], '.[0].number')).toBe(9);
  });

  it('applies nameWithOwner jq as plain slug string', () => {
    expect(applyListedJq({ nameWithOwner: 'owner/repo' }, '.nameWithOwner')).toBe('owner/repo');
  });
});

describe('gh repo resolution precedence', () => {
  it('honors explicit --repo over ambient checkout', () => {
    const realGh = resolveRealGhBinary(join(import.meta.dirname, 'gh'));
    const ctx = resolveRepoContext({
      realGh,
      repoFlag: 'other-owner/other-repo',
      cwd: process.cwd(),
    });
    expect(ctx.slug).toBe('other-owner/other-repo');
  });

  it('honors GH_REPO over ambient checkout when no --repo flag', () => {
    const realGh = resolveRealGhBinary(join(import.meta.dirname, 'gh'));
    const prev = process.env.GH_REPO;
    process.env.GH_REPO = 'env-owner/env-repo';
    try {
      const ctx = resolveRepoContext({ realGh });
      expect(ctx.slug).toBe('env-owner/env-repo');
    } finally {
      if (prev === undefined) {
        delete process.env.GH_REPO;
      } else {
        process.env.GH_REPO = prev;
      }
    }
  });
});

describe('Issue #2403 production repository admission', () => {
  afterEach(() => vi.unstubAllEnvs());

  function fixture() {
    const root = mkdtempSync(join(tmpdir(), 'gh-repo-2403-'));
    const checkout = join(root, 'LeoPoker');
    const cards = join(root, 'orchestrator-pack', 'projects');
    mkdirSync(checkout);
    mkdirSync(cards, { recursive: true });
    for (const args of [['init', '-q'], ['remote', 'add', 'origin', 'https://github.com/chetwerikoff/LeoPoker.git']]) {
      expect(runProcessSync({ command: 'git', args, cwd: checkout }).exitCode).toBe(0);
    }
    writeFileSync(join(cards, 'leopoker.json'), JSON.stringify({
      projectId: 'leopoker', repository: 'chetwerikoff/LeoPoker', primaryRoot: checkout,
      defaultBranch: 'main', orcaWorkspacePattern: 'fixture', orchestratorTitlePattern: 'fixture',
      browserGpt: { projectUrl: 'https://chatgpt.com/g/fixture/project' },
    }));
    const packCheckout = join(root, 'pack');
    mkdirSync(packCheckout);
    for (const args of [['init', '-q'], ['remote', 'add', 'origin', 'https://github.com/chetwerikoff/orchestrator-pack.git']]) {
      expect(runProcessSync({ command: 'git', args, cwd: packCheckout }).exitCode).toBe(0);
    }
    vi.stubEnv('XDG_CONFIG_HOME', root);
    vi.stubEnv('OPK_PROJECT_ID', '');
    vi.stubEnv('GH_REPO', 'chetwerikoff/orchestrator-pack');
    return { root, checkout, packCheckout };
  }

  it('rejects the witnessed selected LeoPoker resolver input and accepts only matching GH_REPO', async () => {
    const { root, checkout } = fixture();
    try {
      vi.stubEnv('OPK_PROJECT_ID', 'leopoker');
      await expect(resolveRepositorySlug(checkout)).rejects.toThrow(/chetwerikoff\/orchestrator-pack.*chetwerikoff\/leopoker/i);
      vi.stubEnv('GH_REPO', 'chetwerikoff/LeoPoker');
      await expect(resolveRepositorySlug(checkout)).resolves.toBe('chetwerikoff/LeoPoker');
      expect(resolveRepoContext({ realGh: '/bin/false', hostname: 'github.com' }).slug.toLowerCase()).toBe('chetwerikoff/leopoker');
      vi.stubEnv('GH_REPO', '');
      await expect(resolveRepositorySlug(checkout)).resolves.toBe('chetwerikoff/LeoPoker');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('rejects explicit checkout and flag conflicts while preserving incidental cwd defaults', () => {
    const { root, checkout } = fixture();
    const options = { realGh: '/bin/false', hostname: 'github.com' };
    try {
      expect(() => resolveRepoContext({ ...options, cwd: checkout })).toThrow(/chetwerikoff\/orchestrator-pack.*chetwerikoff\/LeoPoker/i);
      expect(() => resolveRepoContext({ ...options, repoFlag: 'chetwerikoff/LeoPoker' })).toThrow(/chetwerikoff\/orchestrator-pack.*chetwerikoff\/LeoPoker/i);
      expect(resolveRepoContext(options).slug).toBe('chetwerikoff/orchestrator-pack');
      expect(resolveRepoContext({ ...options, repoFlag: 'chetwerikoff/orchestrator-pack' }).slug).toBe('chetwerikoff/orchestrator-pack');
      vi.stubEnv('GH_REPO', 'chetwerikoff/LeoPoker');
      expect(resolveRepoContext({ ...options, cwd: checkout }).slug).toBe('chetwerikoff/LeoPoker');
      vi.stubEnv('GH_REPO', '');
      expect(resolveRepoContext({ ...options, cwd: checkout, repoFlag: 'flag/priority' }).slug).toBe('flag/priority');
      expect(resolveRepoContext(options).slug).toBe('chetwerikoff/orchestrator-pack');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it.each(['leopoker', ''])('keeps REST execution cwd incidental with project selection %j', (project) => {
    const { root, packCheckout } = fixture();
    const api = vi.spyOn(repoResolve, 'ghApiJson');
    const call = (argv: string[]) => {
      const { parsed, route } = classifyArgv(argv);
      expect(route).not.toBeNull();
      return executeRestRoute(route!.id, { realGh: '/bin/false', parsed, route: route!, cwd: packCheckout });
    };
    try {
      vi.stubEnv('OPK_PROJECT_ID', project);
      vi.stubEnv('GH_REPO', 'chetwerikoff/LeoPoker');
      api.mockImplementation((_realGh, endpoint, options) => {
        expect(endpoint.toLowerCase()).toBe('repos/chetwerikoff/leopoker/issues/2403');
        expect(options?.cwd).toBe(packCheckout);
        return { body: 'offline fixture' };
      });
      const issue = call(['issue', 'view', '2403', '--json', 'body']);
      expect(issue).toEqual({ body: 'offline fixture' });
      expect(api).toHaveBeenCalledTimes(1);
      const repo = call(['repo', 'view', '--json', 'nameWithOwner']);
      expect((repo as { nameWithOwner: string }).nameWithOwner.toLowerCase()).toBe('chetwerikoff/leopoker');
      if (project) {
        api.mockClear();
        vi.stubEnv('GH_REPO', 'chetwerikoff/orchestrator-pack');
        expect(() => call(['issue', 'view', '2403', '--json', 'body']))
          .toThrow(/chetwerikoff\/orchestrator-pack.*chetwerikoff\/leopoker/i);
        expect(api).not.toHaveBeenCalled();
      }
    } finally { api.mockRestore(); rmSync(root, { recursive: true, force: true }); }
  });
});

describe('gh pull state mapping', () => {
  it('maps merged pulls', () => {
    expect(mapPullState({ state: 'closed', merged_at: '2026-01-01' })).toBe('MERGED');
    expect(mapPullState({ state: 'closed', merged_at: null })).toBe('CLOSED');
    expect(mapPullState({ state: 'open' })).toBe('OPEN');
  });

  it('maps REST merged_at to gh mergedAt key (Issue #501)', () => {
    const mapped = mapPullToGhJson(
      { state: 'closed', merged_at: '2026-06-28T05:01:44Z' },
      ['state', 'mergedAt'],
    );
    expect(mapped).toEqual({ state: 'MERGED', mergedAt: '2026-06-28T05:01:44Z' });
  });

  it('maps state-only pull view output for getPRState fallback (Issue #538)', () => {
    expect(mapPullToGhJson({ state: 'open', merged_at: null }, ['state'])).toEqual({ state: 'OPEN' });
    expect(mapPullToGhJson(
      { state: 'closed', merged_at: '2026-06-28T05:01:44Z' },
      ['state'],
    )).toEqual({ state: 'MERGED' });
  });

});

describe('gh issue state reason mapping', () => {
  it('maps REST state_reason to gh stateReason enum', () => {
    expect(mapIssueStateReason({ state: 'closed', state_reason: 'completed' })).toBe('COMPLETED');
    expect(mapIssueStateReason({ state: 'closed', state_reason: 'not_planned' })).toBe('NOT_PLANNED');
    expect(mapIssueStateReason({ state: 'closed', state_reason: 'reopened' })).toBe('REOPENED');
    expect(mapIssueStateReason({ state: 'closed', state_reason: 'duplicate' })).toBe('DUPLICATE');
    expect(mapIssueStateReason({ state: 'open', state_reason: null })).toBeNull();
    expect(mapIssueStateReason({ state: 'open' })).toBeNull();
    expect(mapIssueStateReason({ state: 'closed', state_reason: 'unknown' })).toBeNull();
  });

  it('includes mapped stateReason in spawn field-set output', () => {
    const mapped = mapIssueToGhJson(
      { number: 458, state: 'closed', state_reason: 'completed', title: 't', body: 'b', html_url: 'https://example.com/458', labels: [], assignees: [] },
      ['state', 'stateReason'],
    );
    expect(mapped).toEqual({ state: 'CLOSED', stateReason: 'COMPLETED' });
  });

  it('maps REST closed_at to gh closedAt key (Issue #520)', () => {
    const mapped = mapIssueToGhJson(
      {
        number: 431,
        state: 'closed',
        title: 'Closed issue',
        body: 'body',
        closed_at: '2026-06-28T05:01:44Z',
        labels: [],
        assignees: [],
      },
      ['state', 'title', 'body', 'closedAt'],
    );
    expect(mapped).toEqual({
      state: 'CLOSED',
      title: 'Closed issue',
      body: 'body',
      closedAt: '2026-06-28T05:01:44Z',
    });
  });
});

describe('gh recursion guard', () => {
  it('resolveRealGhBinary does not return pack wrapper path', () => {
    const wrapperPath = join(import.meta.dirname, 'gh');
    const real = resolveRealGhBinary(wrapperPath);
    expect(real).not.toBe(wrapperPath);
  });

  it('resolveRealGhBinary returns a native gh executable', () => {
    const wrapperPath = join(import.meta.dirname, 'gh');
    const real = resolveRealGhBinary(wrapperPath);
    expect(isNativeGhExecutable(real)).toBe(true);
  });
});

const OPK_WRAPPER_SCRIPT = `#!/usr/bin/env bash
set -euo pipefail
ao_bin_dir="$(cd "$(dirname "$0")" && pwd)"
clean_path="$(echo "$PATH" | tr ':' '\\n' | grep -Fxv "$ao_bin_dir" | grep . | tr '\\n' ':')"
clean_path="\${clean_path%:}"
real_gh="$(PATH="$clean_path" command -v gh 2>/dev/null || true)"
if [[ -z "$real_gh" ]]; then
  echo "fixture-ao-wrapper: gh not found" >&2
  exit 127
fi
exec "$real_gh" "$@"
`;

function writeExecutable(path: string, content: string) {
  writeFileSync(path, content, { mode: 0o755 });
  chmodSync(path, 0o755);
}
function writeNativeGhMock(path: string): void {
  writeFileSync(path, [
    "const fs = require('node:fs');",
    "const cp = require('node:child_process');",
    'const originalSpawnSync = cp.spawnSync;',
    'cp.spawnSync = function(command, args, options) {',
    '  const env = options?.env || process.env;',
    "  if (command === env.GH_REAL_BINARY && Array.isArray(args) && args.includes('api')) {",
    "    const endpoint = args.find((arg) => arg.startsWith('repos/')) || '';",
    "    const rules = JSON.parse(env.OPK_FAKE_GH_RESPONSES || '[]');",
    '    const rule = rules.find((item) => endpoint.includes(item.includes));',
    '    const hasAllowance = args.includes("--allow-escape-sequences");',
    '    const missingAllowance = rule?.requiresEscapeAllowance && !hasAllowance;',
    '    const unsupportedAllowance = rule?.rejectEscapeAllowance && hasAllowance;',
    "    const stdout = (missingAllowance || unsupportedAllowance) ? '' : (rule?.byEnv ? (rule.byEnv[env[rule.envKey]] || '') : (rule?.stdout || ''));",
    "    const stderr = missingAllowance ? 'response contains terminal escape sequences; pass --allow-escape-sequences' : unsupportedAllowance ? 'unknown flag: --allow-escape-sequences' : (rule?.stderr || (rule ? '' : ('unexpected fake gh endpoint: ' + endpoint)));",
    '    const status = (missingAllowance || unsupportedAllowance) ? 1 : (rule ? (rule.status || 0) : 3);',
    '    if (env.OPK_NATIVE_GH_AUDIT) fs.appendFileSync(env.OPK_NATIVE_GH_AUDIT, JSON.stringify({ args, endpoint }) + \'\\n\');',
    '    return { pid: 1, output: [null, stdout, stderr], stdout, stderr, status, signal: null };',
    '  }',
    '  return originalSpawnSync.apply(this, arguments);',
    '};',
    "require('node:module').syncBuiltinESMExports();",
  ].join('\n'), 'utf8');
}

describe('gh wrapper audit telemetry', () => {
  it('logs successful completions with status and child id', () => {
    const root = mkdtempSync(join(tmpdir(), 'gh-wrapper-audit-'));
    const auditPath = join(root, 'audit.jsonl');
    const result = runProcessSync({
      command: join(import.meta.dirname, 'gh'),
      args: ['auth', 'status'],
      env: {
        ...process.env,
        GH_REAL_BINARY: '/bin/true',
        GH_WRAPPER_AUDIT: '1',
        GH_WRAPPER_AUDIT_FILE: auditPath,
        OPK_SIDE_PROCESS_CHILD_ID: 'review-trigger-reconcile',
      },
      encoding: 'utf8',
    });

    expect(result.exitCode).toBe(0);
    expect(result.stderr).toContain('gh-wrapper-audit: entry child=review-trigger-reconcile');
    expect(result.stderr).toMatch(/gh-wrapper-audit: complete .*child=review-trigger-reconcile .*kind=passthrough route=passthrough status=0/);
    const rows = readFileSync(auditPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      event: 'entry',
      child: 'review-trigger-reconcile',
      command: 'auth',
      subcommand: 'status',
    });
    expect(rows[1]).toMatchObject({
      event: 'complete',
      child: 'review-trigger-reconcile',
      kind: 'passthrough',
      route: 'passthrough',
      status: 0,
    });
    expect(rows[1].argvHash).toMatch(/^[0-9a-f]{16}$/);
    rmSync(root, { recursive: true, force: true });
  });

  it('captures rate-limit and retry headers from REST helper include output', () => {
    const root = mkdtempSync(join(tmpdir(), 'gh-wrapper-rate-headers-'));
    try {
      const fakeGh = join(root, 'fake-gh');
      writeExecutable(fakeGh, `#!/usr/bin/env bash
set -euo pipefail
if [[ "$*" != *"--include"* ]]; then
  echo "missing include" >&2
  exit 1
fi
cat <<'OUT'
HTTP/2.0 403 Forbidden
x-ratelimit-limit: 5000
x-ratelimit-remaining: 0
x-ratelimit-reset: 1783140000
x-ratelimit-resource: core
x-ratelimit-used: 5000
retry-after: 60

{"message":"secondary rate limit"}
OUT
`);
      expect(ghApiJson(fakeGh, 'rate_limit')).toEqual({ message: 'secondary rate limit' });
      expect(consumeGhApiRateLimitHeaders()).toEqual({
        'retry-after': '60',
        'x-ratelimit-limit': '5000',
        'x-ratelimit-remaining': '0',
        'x-ratelimit-reset': '1783140000',
        'x-ratelimit-resource': 'core',
        'x-ratelimit-used': '5000',
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('does not fail the wrapped command when persistent audit write fails', () => {
    const root = mkdtempSync(join(tmpdir(), 'gh-wrapper-audit-fail-'));
    try {
      const result = spawnSync(join(import.meta.dirname, 'gh'), ['auth', 'status'], {
        env: {
          ...process.env,
          GH_REAL_BINARY: '/bin/true',
          GH_WRAPPER_AUDIT: '1',
          GH_WRAPPER_AUDIT_FILE: root,
        },
        encoding: 'utf8',
      });

      expect(result.status).toBe(0);
      expect(result.stderr).toContain('gh-wrapper-audit: write_failed');
      expect(result.stderr).toContain('gh-wrapper-audit: complete');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('writes completion audit for graphql degraded passthroughs handled internally', () => {
    const root = mkdtempSync(join(tmpdir(), 'gh-wrapper-graphql-audit-'));
    try {
      const fakeGh = join(root, 'fake-gh');
      const auditPath = join(root, 'audit.jsonl');
      const cacheDir = join(root, 'cache');
      writeExecutable(fakeGh, `#!/usr/bin/env bash
set -euo pipefail
joined="$*"
if [[ "$1" == "auth" && "$2" == "token" ]]; then
  printf '%s' "token-a"
  exit 0
fi
if [[ "$joined" == *"api rate_limit"* ]]; then
  printf '%s\\n' '{"resources":{"graphql":{"limit":5000,"remaining":5000,"reset":1783140000,"used":0}}}'
  exit 0
fi
if [[ "$joined" == *"api graphql"* ]]; then
  printf '%s\\n' '{"data":{"viewer":{"login":"fixture"}}}'
  exit 0
fi
echo "fake-gh: unhandled argv: $joined" >&2
exit 1
`);

      const script = `import { appendFileSync } from 'node:fs';
import { tryGraphqlDegradedPassthrough } from './lib/gh-graphql-degraded.mjs';
tryGraphqlDegradedPassthrough(['api', 'graphql', '-f', 'query={viewer{login}}'], ${JSON.stringify(fakeGh)}, {
  env: process.env,
  onComplete: (fields) => appendFileSync(${JSON.stringify(auditPath)}, JSON.stringify(fields) + '\\n'),
});`;
      const result = spawnSync(process.execPath, ['--input-type=module', '-e', script], {
        cwd: import.meta.dirname,
        env: {
          ...process.env,
          GH_TOKEN: 'token-a',
          GH_GRAPHQL_DEGRADED_CACHE_DIR: cacheDir,
        },
        encoding: 'utf8',
        timeout: 15_000,
      });

      expect(result.status).toBe(0);
      const rows = readFileSync(auditPath, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      expect(rows).toEqual([{
        status: 0,
        stderr: '',
        stdout: '{"data":{"viewer":{"login":"fixture"}}}\n',
      }]);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});


function graphqlExhaustedFakeGh(root: string) {
  const audit = join(root, 'audit.log');
  const fakeGh = join(root, 'fake-gh');
  writeExecutable(fakeGh, `#!/usr/bin/env bash
set -euo pipefail
audit="${audit}"
printf '%s\n' "$*" >>"$audit"
joined="$*"
if [[ "$joined" == *graphql* ]] || [[ "$joined" == *"pr view"* ]]; then
  echo 'GraphQL quota exhausted (https://api.github.com/graphql)' >&2
  exit 1
fi
case "$joined" in
  *"api repos/o/r/pulls/527"*)
    echo '{"number":527,"state":"open","merged_at":null}'
    ;;
  *"api repos/o/r/pulls/491"*)
    echo '{"number":491,"state":"closed","merged_at":"2026-06-28T05:01:44Z"}'
    ;;
  *)
    echo "fake-gh: unhandled argv: $joined" >&2
    exit 1
    ;;
esac
`);
  return { fakeGh, audit };
}


describe('gh pr view head-ref REST execution (Issue #546)', () => {
  it('executes headRefOid,headRefName pr view via REST without graphql under exhausted harness', () => {
    const root = mkdtempSync(join(tmpdir(), 'gh-head-ref-'));
    try {
      const audit = join(root, 'audit.log');
      const fakeGh = join(root, 'fake-gh');
      writeExecutable(fakeGh, `#!/usr/bin/env bash
set -euo pipefail
audit="${audit}"
printf '%s\n' "$*" >>"$audit"
joined="$*"
if [[ "$joined" == *graphql* ]] || [[ "$joined" == *"pr view"* ]]; then
  echo 'GraphQL quota exhausted (https://api.github.com/graphql)' >&2
  exit 1
fi
case "$joined" in
  *"api repos/o/r/pulls/527"*)
    echo '{"number":527,"head":{"sha":"abc123def456","ref":"feat/546"}}'
    ;;
  *)
    echo "fake-gh: unhandled argv: $joined" >&2
    exit 1
    ;;
esac
`);
      const argv = ['pr', 'view', '527', '--repo', 'o/r', '--json', 'headRefOid,headRefName'];
      const parsed = parseGhArgv(argv);
      const result = executeRestRoute('pr-view', {
        realGh: fakeGh,
        parsed,
        route: { id: 'pr-view', prNumber: 527 },
        cwd: root,
      });
      expect(result).toEqual({ headRefOid: 'abc123def456', headRefName: 'feat/546' });

      const auditLog = readFileSync(audit, 'utf8');
      expect(auditLog).not.toMatch(/graphql/i);
      expect(auditLog).toMatch(/api repos\/o\/r\/pulls\/527/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('gh pr view state-only REST execution (Issue #538)', () => {
  it('executes state-only pr view via REST without graphql under exhausted harness', () => {
    const root = mkdtempSync(join(tmpdir(), 'gh-state-only-'));
    try {
      const { fakeGh, audit } = graphqlExhaustedFakeGh(root);
      const openArgv = ['pr', 'view', '527', '--repo', 'o/r', '--json', 'state'];
      const openParsed = parseGhArgv(openArgv);
      const open = executeRestRoute('pr-view', {
        realGh: fakeGh,
        parsed: openParsed,
        route: { id: 'pr-view', prNumber: 527 },
        cwd: root,
      });
      expect(open).toEqual({ state: 'OPEN' });

      const mergedArgv = ['pr', 'view', '491', '--repo', 'o/r', '--json', 'state'];
      const mergedParsed = parseGhArgv(mergedArgv);
      const merged = executeRestRoute('pr-view', {
        realGh: fakeGh,
        parsed: mergedParsed,
        route: { id: 'pr-view', prNumber: 491 },
        cwd: root,
      });
      expect(merged).toEqual({ state: 'MERGED' });

      const auditLog = readFileSync(audit, 'utf8');
      expect(auditLog).not.toMatch(/graphql/i);
      expect(auditLog).toMatch(/api repos\/o\/r\/pulls\/527/);
      expect(auditLog).toMatch(/api repos\/o\/r\/pulls\/491/);
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
describe('merged PR cleanup headRepository REST projection (Issue #2103)', () => {
  const cleanupFields = 'headRefName,state,headRefOid,mergeCommit,headRepository,baseRefName';
  const cleanupArgv = [
    'pr', 'view', '2093', '--repo', 'chetwerikoff/orchestrator-pack', '--json', cleanupFields,
  ];

  it('routes the observed cleanup command and projects headRepository through REST', () => {
    const { parsed, route } = classifyArgv(cleanupArgv);
    expect(route?.id).toBe('pr-view');
    expect(route?.prNumber).toBe(2093);
    if (!route) return;

    const apiSpy = vi.spyOn(repoResolve, 'ghApiJson').mockImplementation(() => ({
      number: 2093,
      state: 'closed',
      merged_at: '2026-09-01T00:00:00Z',
      head: { ref: 'agent/issue-2103', sha: 'deadbeef', repo: { node_id: 'R_123', name: 'orchestrator-pack', full_name: 'chetwerikoff/orchestrator-pack' } },
      base: { ref: 'main' },
      merge_commit_sha: 'cafebabe',
    }));
    try {
      expect(executeRestRoute(route.id, {
        realGh: 'gh',
        parsed,
        route,
        cwd: process.cwd(),
      })).toEqual({
        headRefName: 'agent/issue-2103',
        state: 'MERGED',
        headRefOid: 'deadbeef',
        mergeCommit: { oid: 'cafebabe' },
        headRepository: { id: 'R_123', name: 'orchestrator-pack', nameWithOwner: 'chetwerikoff/orchestrator-pack' },
        baseRefName: 'main',
      });

      apiSpy.mockImplementation(() => ({
        number: 2093,
        state: 'closed',
        merged_at: '2026-09-01T00:00:00Z',
        head: { ref: 'agent/issue-2103', sha: 'deadbeef', repo: null },
        base: { ref: 'main' },
        merge_commit_sha: 'cafebabe',
      }));
      expect(executeRestRoute(route.id, { realGh: 'gh', parsed, route, cwd: process.cwd() })).toMatchObject({
        state: 'MERGED',
        headRepository: null,
      });
    } finally {
      apiSpy.mockRestore();
    }

    expect(classifyArgv([
      'pr', 'view', '2093', '--repo', 'chetwerikoff/orchestrator-pack',
      '--json', `${cleanupFields},commits`,
    ]).route).toBeNull();
  });
});

function twoWrapperPathFixture(order: 'ao-first' | 'pack-first') {
  const root = mkdtempSync(join(tmpdir(), 'gh-two-wrapper-'));
  const aoDir = join(root, 'ao-bin');
  const packScripts = join(import.meta.dirname);
  const packGh = join(packScripts, 'gh');
  mkdirSync(aoDir, { recursive: true });
  writeExecutable(join(aoDir, 'gh'), OPK_WRAPPER_SCRIPT);

  const pathParts = order === 'ao-first'
    ? [aoDir, packScripts]
    : [packScripts, aoDir];
  const pathValue = [...pathParts, process.env.PATH ?? ''].filter(Boolean).join(':');

  return {
    root,
    packGh,
    env: {
      ...process.env,
      PATH: pathValue,
      GH_WRAPPER_ACTIVE: undefined,
      GH_REAL_BINARY: undefined,
    },
    cleanup: () => rmSync(root, { recursive: true, force: true }),
  };
}

/** detectPR argv — AO branch→PR lookup (Issue #443 inventory; #442 terminality). */
const DETECT_PR_ARGV = [
  'pr', 'list', '--repo', 'chetwerikoff/orchestrator-pack',
  '--head', 'feat/issue-442', '--json', 'number,url', '--limit', '1',
];

describe('gh mutual-recursion terminality (Issue #442)', () => {
  it('classifies detectPR multi-field argv as pr-list-head REST route (Issue #443)', () => {
    const { route } = classifyArgv(DETECT_PR_ARGV);
    expect(route?.id).toBe('pr-list-head');
    expect(route?.branch).toBe('feat/issue-442');
  });

  it('resolveRealGhBinary skips AO bash wrapper on PATH (ao before pack)', () => {
    const fixture = twoWrapperPathFixture('ao-first');
    try {
      const prevPath = process.env.PATH;
      process.env.PATH = fixture.env.PATH;
      delete process.env.GH_REAL_BINARY;
      const wrapperPath = join(import.meta.dirname, 'gh');
      const real = resolveRealGhBinary(wrapperPath);
      expect(isNativeGhExecutable(real)).toBe(true);
      expect(real).not.toBe(join(fixture.root, 'ao-bin', 'gh'));
      expect(real).not.toBe(wrapperPath);
      process.env.PATH = prevPath;
    } finally {
      fixture.cleanup();
    }
  });

  it('resolveRealGhBinary skips AO bash wrapper on PATH (pack before ao)', () => {
    const fixture = twoWrapperPathFixture('pack-first');
    try {
      const prevPath = process.env.PATH;
      process.env.PATH = fixture.env.PATH;
      delete process.env.GH_REAL_BINARY;
      const wrapperPath = join(import.meta.dirname, 'gh');
      const real = resolveRealGhBinary(wrapperPath);
      expect(isNativeGhExecutable(real)).toBe(true);
      process.env.PATH = prevPath;
    } finally {
      fixture.cleanup();
    }
  });

  it('passthrough smoke completes without hang under two-wrapper PATH (ao first)', () => {
    const fixture = twoWrapperPathFixture('ao-first');
    try {
      const result = spawnSync(fixture.packGh, DETECT_PR_ARGV, {
        env: fixture.env,
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect((result.error as NodeJS.ErrnoException | undefined)?.code).not.toBe('ETIMEDOUT');
      expect([0, 1, 2, 4]).toContain(result.status ?? -1);
    } finally {
      fixture.cleanup();
    }
  });

  it('passthrough smoke completes without hang under two-wrapper PATH (pack first)', () => {
    const fixture = twoWrapperPathFixture('pack-first');
    try {
      const result = spawnSync(fixture.packGh, DETECT_PR_ARGV, {
        env: fixture.env,
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect((result.error as NodeJS.ErrnoException | undefined)?.code).not.toBe('ETIMEDOUT');
      expect([0, 1, 2, 4]).toContain(result.status ?? -1);
    } finally {
      fixture.cleanup();
    }
  });

  it('terminality holds when GH_WRAPPER_ACTIVE is set (guard alone insufficient)', () => {
    const fixture = twoWrapperPathFixture('ao-first');
    try {
      const env = { ...fixture.env, GH_WRAPPER_ACTIVE: '1' };
      const result = spawnSync(fixture.packGh, DETECT_PR_ARGV, {
        env,
        encoding: 'utf8',
        timeout: 15_000,
      });
      expect((result.error as NodeJS.ErrnoException | undefined)?.code).not.toBe('ETIMEDOUT');
      expect([0, 1, 2, 4]).toContain(result.status ?? -1);
    } finally {
      fixture.cleanup();
    }
  });

  it('repeated passthrough invocations stay within bounded wrapper process growth', () => {
    const fixture = twoWrapperPathFixture('ao-first');
    try {
      const maxPeakDelta = 12;
      for (let i = 0; i < 5; i += 1) {
        const before = spawnSync('pgrep', ['-c', '-f', 'gh-two-wrapper-'], { encoding: 'utf8' });
        const beforeCount = Number.parseInt(String(before.stdout).trim(), 10) || 0;
        const result = spawnSync(fixture.packGh, DETECT_PR_ARGV, {
          env: fixture.env,
          encoding: 'utf8',
          timeout: 15_000,
        });
        expect((result.error as NodeJS.ErrnoException | undefined)?.code).not.toBe('ETIMEDOUT');
        const after = spawnSync('pgrep', ['-c', '-f', 'gh-two-wrapper-'], { encoding: 'utf8' });
        const afterCount = Number.parseInt(String(after.stdout).trim(), 10) || 0;
        expect(afterCount - beforeCount).toBeLessThanOrEqual(maxPeakDelta);
      }
    } finally {
      fixture.cleanup();
    }
  });

  it('fail-closed when PATH has only wrapper shims (hop budget)', () => {
    const root = mkdtempSync(join(tmpdir(), 'gh-wrapper-only-'));
    const shimA = join(root, 'a');
    const shimB = join(root, 'b');
    mkdirSync(shimA, { recursive: true });
    mkdirSync(shimB, { recursive: true });
    writeExecutable(join(shimA, 'gh'), OPK_WRAPPER_SCRIPT);
    writeExecutable(join(shimB, 'gh'), OPK_WRAPPER_SCRIPT);
    const prevPath = process.env.PATH;
    const prevReal = process.env.GH_REAL_BINARY;
    const prevMax = process.env.GH_RESOLVE_MAX_NON_NATIVE;
    delete process.env.GH_REAL_BINARY;
    process.env.GH_RESOLVE_MAX_NON_NATIVE = '2';
    process.env.PATH = `${shimA}:${shimB}`;
    try {
      expect(() => resolveRealGhBinary(join(import.meta.dirname, 'gh'))).toThrow(
        /wrapper hop budget exceeded/,
      );
    } finally {
      process.env.PATH = prevPath;
      if (prevMax === undefined) {
        delete process.env.GH_RESOLVE_MAX_NON_NATIVE;
      } else {
        process.env.GH_RESOLVE_MAX_NON_NATIVE = prevMax;
      }
      if (prevReal === undefined) {
        delete process.env.GH_REAL_BINARY;
      } else {
        process.env.GH_REAL_BINARY = prevReal;
      }
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('isNativeGhExecutable rejects bash wrapper and accepts system gh', () => {
    const fixture = twoWrapperPathFixture('ao-first');
    try {
      expect(isNativeGhExecutable(join(fixture.root, 'ao-bin', 'gh'))).toBe(false);
      expect(isNativeGhExecutable(join(import.meta.dirname, 'gh'))).toBe(false);
      const real = resolveRealGhBinary(join(import.meta.dirname, 'gh'));
      expect(isNativeGhExecutable(real)).toBe(true);
    } finally {
      fixture.cleanup();
    }
  });

  it('exports a bounded hop budget constant for defense-in-depth', () => {
    expect(MAX_NON_NATIVE_GH_CANDIDATES).toBeGreaterThan(0);
    expect(MAX_NON_NATIVE_GH_CANDIDATES).toBeLessThanOrEqual(128);
  });
});

describe('gh flag allowlists', () => {
  it('rejects unknown flags for open pr list', () => {
    const parsed = parseGhArgv([
      'pr', 'list', '--state', 'open', '--author', 'octocat', '--json', 'number',
    ]);
    expect(hasOnlyAllowedFlags(parsed, ['--state', '--limit'])).toBe(false);
    expect(classifyArgv(parsed.raw).route).toBeNull();
  });

  it('allows only inventory flags for open pr list', () => {
    const parsed = parseGhArgv([
      'pr', 'list', '--state', 'open', '--limit', '50', '--json', 'number,headRefOid',
    ]);
    expect(hasOnlyAllowedFlags(parsed, ['--state', '--limit'])).toBe(true);
    expect(classifyArgv(parsed.raw).route?.id).toBe('pr-list-open');
  });
});
describe('argv flag permutations', () => {
  it('accepts --repo before subcommand', () => {
    const parsed = parseGhArgv(['--repo', 'o/r', 'pr', 'view', '3', '--json', 'body']);
    expect(parsed.repo).toBe('o/r');
    const { route } = classifyArgv(['--repo', 'o/r', 'pr', 'view', '3', '--json', 'body']);
    expect(route?.id).toBe('pr-view');
  });
});

const SAMPLE_REST_PULL = {
  number: 530,
  title: 'REST-route scm-github resolvePR',
  html_url: 'https://github.com/chetwerikoff/orchestrator-pack/pull/530',
  head: { ref: 'feat/530', sha: 'deadbeef' },
  base: { ref: 'main' },
  draft: true,
  state: 'open',
};

const PR_INFO_FROM_VIEW_JSON = PR_INFO_FROM_VIEW_FIELDS.join(',');

/** resolvePR argv — AO claim-pr (Issue #530). */
const RESOLVE_PR_ARGV = [
  'pr', 'view', '530', '--repo', 'chetwerikoff/orchestrator-pack',
  '--json', PR_INFO_FROM_VIEW_JSON,
];

/** detectPR argv — full six-field prInfoFromView set (Issue #530). */
const DETECT_PR_SIX_FIELD_ARGV = [
  'pr', 'list', '--repo', 'chetwerikoff/orchestrator-pack',
  '--head', 'feat/530', '--json', PR_INFO_FROM_VIEW_JSON, '--limit', '1',
];

function expectPrInfoFromViewFields(value: Record<string, unknown>) {
  for (const field of PR_INFO_FROM_VIEW_FIELDS) {
    expect(value).toHaveProperty(field);
  }
  expect(value).not.toHaveProperty('html_url');
  expect(value).not.toHaveProperty('draft');
}

function mockGhApiJsonForPrInfoFromView() {
  const ghApiJsonSpy = repoResolve.ghApiJson as (
    realGh: string,
    endpoint: string,
    options?: { hostname?: string | null; cwd?: string },
  ) => unknown;
  return vi.spyOn(repoResolve, 'ghApiJson').mockImplementation((_realGh, endpoint) => {
    if (endpoint.includes('/pulls/530')) {
      return SAMPLE_REST_PULL;
    }
    if (endpoint.includes('pulls?state=open')) {
      return [SAMPLE_REST_PULL];
    }
    throw new Error(`unexpected gh api endpoint: ${endpoint}`);
  });
}

function wrapperStdoutForArgv(argv: string[]) {
  const { parsed, route } = classifyArgv(argv);
  if (!route) {
    throw new Error('expected inventory route');
  }
  const result = executeRestRoute(route.id, {
    realGh: 'gh',
    parsed,
    route,
    cwd: process.cwd(),
  });
  return `${JSON.stringify(result)}\n`;
}

describe('prInfoFromView REST inventory (Issue #530)', () => {
  it('classifies resolvePR argv as pr-view REST route', () => {
    const { route } = classifyArgv(RESOLVE_PR_ARGV);
    expect(route?.id).toBe('pr-view');
    expect(route?.prRef).toBe('530');
    expect(route?.prNumber).toBeUndefined();
  });

  it('classifies resolvePR argv with --repo before subcommand', () => {
    const argv = [
      '--repo', 'chetwerikoff/orchestrator-pack',
      'pr', 'view', '530', '--json', PR_INFO_FROM_VIEW_JSON,
    ];
    const { route } = classifyArgv(argv);
    expect(route?.id).toBe('pr-view');
    expect(route?.prRef).toBe('530');
  });

  it('classifies detectPR six-field argv as pr-list-head REST route', () => {
    const { route } = classifyArgv(DETECT_PR_SIX_FIELD_ARGV);
    expect(route?.id).toBe('pr-list-head');
    expect(route?.branch).toBe('feat/530');
  });

  it('maps REST pull fields to gh-CLI prInfoFromView names', () => {
    const mapped = mapPullToGhJson(SAMPLE_REST_PULL, [...PR_INFO_FROM_VIEW_FIELDS]);
    expectPrInfoFromViewFields(mapped);
    expect(mapped).toEqual({
      number: 530,
      url: 'https://github.com/chetwerikoff/orchestrator-pack/pull/530',
      title: 'REST-route scm-github resolvePR',
      headRefName: 'feat/530',
      baseRefName: 'main',
      isDraft: true,
    });
  });
});

describe('prInfoFromView wrapper integration (Issue #530)', () => {
  it('resolvePR argv stdout exposes gh-CLI field names via REST (GraphQL stub fails)', () => {
    const apiSpy = mockGhApiJsonForPrInfoFromView();
    try {
      const stdout = wrapperStdoutForArgv(RESOLVE_PR_ARGV);
      const parsed = JSON.parse(stdout.trim()) as Record<string, unknown>;
      expectPrInfoFromViewFields(parsed);
      expect(parsed.number).toBe(530);
      expect(parsed.headRefName).toBe('feat/530');
      expect(parsed.isDraft).toBe(true);
      expect(apiSpy).toHaveBeenCalled();
    } finally {
      apiSpy.mockRestore();
    }
  });

  it('detectPR six-field argv stdout is REST array with gh-CLI field names', () => {
    const apiSpy = mockGhApiJsonForPrInfoFromView();
    try {
      const stdout = wrapperStdoutForArgv(DETECT_PR_SIX_FIELD_ARGV);
      const parsed = JSON.parse(stdout.trim()) as Record<string, unknown>[];
      expect(parsed.length).toBeLessThanOrEqual(1);
      expect(parsed).toHaveLength(1);
      expectPrInfoFromViewFields(parsed[0]);
      expect(parsed[0].url).toBe('https://github.com/chetwerikoff/orchestrator-pack/pull/530');
      expect(apiSpy).toHaveBeenCalled();
    } finally {
      apiSpy.mockRestore();
    }
  });


  it('parsePullReference preserves owner/repo and host from full PR URLs (review #531)', () => {
    expect(parsePullReference('https://github.com/other-owner/other-repo/pull/123')).toEqual({
      prNumber: 123,
      slug: 'other-owner/other-repo',
      host: 'github.com',
    });
    expect(parsePullReference('https://ghe.example.com/acme/widget/pull/99')).toEqual({
      prNumber: 99,
      slug: 'acme/widget',
      host: 'ghe.example.com',
    });
    expect(parsePullReference('123')).toEqual({ prNumber: 123 });
    expect(parsePullReference('feat/branch')).toBeNull();
  });

  it('routePrView uses URL owner/repo instead of ambient --repo (review #531)', () => {
    const apiSpy = vi.spyOn(repoResolve, 'ghApiJson').mockImplementation((_realGh, endpoint, options) => {
      expect(endpoint).toBe('repos/other-owner/other-repo/pulls/123');
      expect(options?.hostname).toBe('github.com');
      return SAMPLE_REST_PULL;
    });
    try {
      const result = routePrView(
        'gh',
        { slug: 'chetwerikoff/orchestrator-pack', host: 'github.com' },
        'https://github.com/other-owner/other-repo/pull/123',
        [...PR_INFO_FROM_VIEW_FIELDS],
        null,
        process.cwd(),
      );
      expect(result).toMatchObject({ number: 530 });
      expect(apiSpy).toHaveBeenCalledOnce();
    } finally {
      apiSpy.mockRestore();
    }
  });

  it('classifies resolvePR argv with full PR URL as pr-view REST route', () => {
    const { route } = classifyArgv([
      'pr', 'view', 'https://github.com/other-owner/other-repo/pull/123',
      '--repo', 'chetwerikoff/orchestrator-pack',
      '--json', PR_INFO_FROM_VIEW_JSON,
    ]);
    expect(route?.id).toBe('pr-view');
    expect(route?.prRef).toBe('https://github.com/other-owner/other-repo/pull/123');
  });
  it('keeps both argv classes off GraphQL passthrough when quota is exhausted', () => {
    expect(classifyArgv(RESOLVE_PR_ARGV).route).not.toBeNull();
    expect(classifyArgv(DETECT_PR_SIX_FIELD_ARGV).route).not.toBeNull();
    expect(classifyArgv([
      'pr', 'view', '530', '--repo', 'chetwerikoff/orchestrator-pack',
      '--json', 'number,url,title,headRefName,baseRefName,isDraft,commits',
    ]).route).toBeNull();
  });
});

describe('gh api graphql degraded fail-fast (Issue #540)', () => {
  const GRAPHQL_QUERY_ARGV = ['api', 'graphql', '-f', 'query={viewer{login}}'];
  const wrapperDir = import.meta.dirname;

  function buildGraphqlDegradedHarness(options: {
    token?: string;
    nowMs?: number;
    initialRemaining?: number;
    resetOffsetSec?: number;
    forceGraphqlQuotaError?: boolean;
  } = {}) {
    const root = mkdtempSync(join(tmpdir(), 'gh-graphql-degraded-'));
    const audit = join(root, 'audit.log');
    const cacheDir = join(root, 'cache');
    const statePath = join(root, 'state.json');
    const nowSec = Math.floor((options.nowMs ?? Date.now()) / 1000);
    const resetAt = nowSec + (options.resetOffsetSec ?? 3600);
    writeFileSync(statePath, JSON.stringify({
      remaining: options.initialRemaining ?? 1,
      reset: resetAt,
      graphqlCalls: 0,
      forceGraphqlQuotaError: options.forceGraphqlQuotaError ?? false,
    }));
    const fakeGh = join(root, 'fake-gh');
    writeExecutable(fakeGh, `#!/usr/bin/env bash
set -euo pipefail
audit="${audit}"
state="${statePath}"
printf '%s\n' "$*" >>"$audit"
joined="$*"
if [[ "$1" == "auth" && "$2" == "token" ]]; then
  printf '%s' "\${GH_TOKEN:-token-a}"
  exit 0
fi
if [[ "$joined" == *"api rate_limit"* ]]; then
  node -e "const s=require(process.argv[1]); process.stdout.write(JSON.stringify({resources:{graphql:{limit:5000,remaining:s.remaining,reset:s.reset,used:5000-s.remaining}}}));" "$state"
  exit 0
fi
if [[ "$joined" == *graphql* ]]; then
  if [[ "\${SCENARIO:-}" == "secondary" ]]; then
    echo 'secondary_rate_limit exceeded' >&2; exit 1
  fi
  if [[ "\${SCENARIO:-}" == "auth" ]]; then
    echo 'HTTP 401 Bad credentials' >&2; exit 1
  fi
  if [[ "\${SCENARIO:-}" == "validation" ]]; then
    echo "Field 'bogus' doesn't exist on type 'Query'" >&2; exit 1
  fi
  node -e "const fs=require('fs'); const p=process.argv[1]; const s=JSON.parse(fs.readFileSync(p,'utf8')); s.graphqlCalls+=1; fs.writeFileSync(p, JSON.stringify(s)); if (s.forceGraphqlQuotaError || s.remaining<=0) { console.error('gh: HTTP 403: API rate limit exceeded for user (graphql_rate_limit)'); process.exit(1); } console.log('{\"data\":{\"viewer\":{\"login\":\"fixture\"}}}');" "$state"
  exit 0
fi
echo "fake-gh: unhandled argv: $joined" >&2
exit 1
`);
    const env = {
      ...process.env,
      GH_TOKEN: options.token ?? 'token-a',
      GH_GRAPHQL_DEGRADED_CACHE_DIR: cacheDir,
      GH_GRAPHQL_DEGRADED_NOW_MS: String(options.nowMs ?? Date.now()),
    };
    return {
      root,
      audit,
      cacheDir,
      statePath,
      fakeGh,
      env,
      cleanup: () => rmSync(root, { recursive: true, force: true }),
    };
  }

  function spawnGraphqlPassthrough(fakeGh: string, argv: string[], env: NodeJS.ProcessEnv) {
    const script = `import { tryGraphqlDegradedPassthrough } from './lib/gh-graphql-degraded.mjs';
const argv = ${JSON.stringify(argv)};
const fakeGh = ${JSON.stringify(fakeGh)};
tryGraphqlDegradedPassthrough(argv, fakeGh, { env: process.env });`;
    return spawnSync(process.execPath, ['--input-type=module', '-e', script], {
      cwd: wrapperDir,
      env,
      encoding: 'utf8',
      timeout: 15_000,
    });
  }

  function auditLines(auditPath: string) {
    if (!existsSync(auditPath)) {
      return [];
    }
    return readFileSync(auditPath, 'utf8').trim().split('\n').filter(Boolean);
  }

  it('keeps the registered Issue #2428 body-edit query on unchanged quota/degraded passthrough', () => {
    const inventory = JSON.parse(readFileSync(join(wrapperDir, 'lib/graphql-quota-github-read-inventory.json'), 'utf8')) as { rows: Array<{ id: string; ownerClass: string; query?: string }> };
    const row = inventory.rows.find((entry) => entry.id === 'issue-body-edit-evidence')!;
    expect(row.ownerClass).toBe('graphql_fail_fast');
    // Live Issue2428 calibration: first is r01/latest; last was r00/creation.
    expect(row.query).toContain('userContentEdits(first: 1)');
    expect(row.query).not.toContain('userContentEdits(last:');
    const argv = ['api', 'graphql', '-f', `query=${row.query}`, '-f', 'owner=example', '-f', 'name=target', '-F', 'number=228'];
    const harness = buildGraphqlDegradedHarness({ initialRemaining: 5000, forceGraphqlQuotaError: true });
    try {
      const first = spawnGraphqlPassthrough(harness.fakeGh, argv, harness.env);
      expect(first.status).not.toBe(0);
      expect(first.stderr).toMatch(/graphql_rate_limit|primary quota exhausted/i);
      expect(auditLines(harness.audit)).toContain(argv.join(' '));
      const second = spawnGraphqlPassthrough(harness.fakeGh, argv, harness.env);
      expect(second.status).not.toBe(0);
      expect(second.stderr).toContain('graphql_degraded_fail_fast');
      expect(auditLines(harness.audit).filter((line) => line === argv.join(' '))).toHaveLength(1);
    } finally { harness.cleanup(); }
  });

  it('arms from live primary-quota failure and suppresses a second subprocess without network GraphQL', () => {
    const harness = buildGraphqlDegradedHarness({ initialRemaining: 5000, forceGraphqlQuotaError: true });
    try {
      const first = spawnGraphqlPassthrough(harness.fakeGh, GRAPHQL_QUERY_ARGV, harness.env);
      expect(first.status).not.toBe(0);
      expect(first.stderr).toMatch(/graphql_rate_limit|primary quota exhausted/i);

      const second = spawnGraphqlPassthrough(harness.fakeGh, GRAPHQL_QUERY_ARGV, harness.env);
      expect(second.status).not.toBe(0);
      expect(second.stderr).toMatch(/graphql_degraded_fail_fast/);
      expect(second.stderr).toMatch(/primary quota exhausted/i);

      const audit = auditLines(harness.audit).join('\n');
      expect(audit.match(/graphql/gi)?.length ?? 0).toBe(1);
    } finally {
      harness.cleanup();
    }
  });

  it('allows passthrough after resources.graphql.reset elapses', () => {
    const nowMs = 1_700_000_000_000;
    const harness = buildGraphqlDegradedHarness({
      nowMs,
      initialRemaining: 0,
      resetOffsetSec: -10,
    });
    try {
      writeFileSync(harness.statePath, JSON.stringify({
        remaining: 1,
        reset: Math.floor(nowMs / 1000) + 3600,
        graphqlCalls: 0,
      }));
      const result = spawnGraphqlPassthrough(harness.fakeGh, GRAPHQL_QUERY_ARGV, harness.env);
      expect(result.status).toBe(0);
      expect(result.stdout).toMatch(/fixture/);
      expect(auditLines(harness.audit).some((line) => line.includes('graphql'))).toBe(true);
    } finally {
      harness.cleanup();
    }
  });

  it('does not arm degraded mode for non-trigger failures', () => {
    const harness = buildGraphqlDegradedHarness({ initialRemaining: 1 });
    try {
      for (const scenario of ['secondary', 'auth', 'validation']) {
        rmSync(harness.cacheDir, { recursive: true, force: true });
        writeFileSync(harness.audit, '');
        const env = { ...harness.env, SCENARIO: scenario };
        const first = spawnGraphqlPassthrough(harness.fakeGh, GRAPHQL_QUERY_ARGV, env);
        expect(first.status).not.toBe(0);
        expect(first.stderr).not.toMatch(/graphql_degraded_fail_fast/);
        const second = spawnGraphqlPassthrough(harness.fakeGh, GRAPHQL_QUERY_ARGV, env);
        expect(second.stderr).not.toMatch(/graphql_degraded_fail_fast/);
        expect(auditLines(harness.audit).filter((line) => line.includes('graphql')).length).toBeGreaterThanOrEqual(2);
      }
    } finally {
      harness.cleanup();
    }
  });

  it('shares one rate_limit refresh across suppressed subprocesses within 60s', () => {
    const nowMs = 1_700_000_100_000;
    const harness = buildGraphqlDegradedHarness({
      nowMs,
      initialRemaining: 0,
      resetOffsetSec: 3600,
    });
    try {
      for (let i = 0; i < 3; i += 1) {
        const result = spawnGraphqlPassthrough(harness.fakeGh, GRAPHQL_QUERY_ARGV, harness.env);
        expect(result.status).not.toBe(0);
        expect(result.stderr).toMatch(/graphql_degraded_fail_fast/);
      }
      const rateLimitCalls = auditLines(harness.audit).filter((line) => line.includes('rate_limit')).length;
      expect(rateLimitCalls).toBeLessThanOrEqual(1);
      expect(auditLines(harness.audit).filter((line) => line.includes('graphql')).length).toBe(0);
    } finally {
      harness.cleanup();
    }
  });

  it('discards malformed cache and re-arms only from a fresh qualifying trigger', () => {
    const harness = buildGraphqlDegradedHarness({ initialRemaining: 5000, forceGraphqlQuotaError: true });
    try {
      mkdirSync(harness.cacheDir, { recursive: true });
      const partition = resolvePartitionKey(harness.fakeGh, GRAPHQL_QUERY_ARGV, harness.env);
      writeFileSync(cacheFilePath(harness.cacheDir, partition), '{not-json');
      const first = spawnGraphqlPassthrough(harness.fakeGh, GRAPHQL_QUERY_ARGV, harness.env);
      expect(first.status).not.toBe(0);
      expect(auditLines(harness.audit).filter((line) => line.includes('graphql')).length).toBe(1);
      const second = spawnGraphqlPassthrough(harness.fakeGh, GRAPHQL_QUERY_ARGV, harness.env);
      expect(second.stderr).toMatch(/graphql_degraded_fail_fast/);
    } finally {
      harness.cleanup();
    }
  });

  it('isolates exhausted partitions by credential fingerprint', () => {
    const nowMs = 1_700_000_200_000;
    const harnessA = buildGraphqlDegradedHarness({
      nowMs,
      token: 'token-a',
      initialRemaining: 0,
      resetOffsetSec: 3600,
    });
    const harnessB = buildGraphqlDegradedHarness({
      nowMs,
      token: 'token-b',
      initialRemaining: 1,
      resetOffsetSec: 3600,
    });
    try {
      const suppressedA = spawnGraphqlPassthrough(harnessA.fakeGh, GRAPHQL_QUERY_ARGV, harnessA.env);
      expect(suppressedA.stderr).toMatch(/graphql_degraded_fail_fast/);

      const allowedB = spawnGraphqlPassthrough(harnessB.fakeGh, GRAPHQL_QUERY_ARGV, harnessB.env);
      expect(allowedB.status).toBe(0);
      expect(allowedB.stderr).not.toMatch(/graphql_degraded_fail_fast/);
    } finally {
      harnessA.cleanup();
      harnessB.cleanup();
    }
  });

  it('never returns synthetic GraphQL success for suppressed invocations', () => {
    const harness = buildGraphqlDegradedHarness({ initialRemaining: 0, resetOffsetSec: 3600 });
    try {
      const result = spawnGraphqlPassthrough(harness.fakeGh, GRAPHQL_QUERY_ARGV, harness.env);
      expect(result.status).not.toBe(0);
      expect(result.stdout).not.toMatch(/"data"/);
      expect(result.stderr).toMatch(/primary quota exhausted/i);
    } finally {
      harness.cleanup();
    }
  });

  it('refreshes stale graphqlResetAt before arming degraded mode', () => {
    const nowMs = 1_700_000_300_000;
    const harness = buildGraphqlDegradedHarness({
      nowMs,
      initialRemaining: 5000,
      forceGraphqlQuotaError: true,
      resetOffsetSec: 3600,
    });
    try {
      mkdirSync(harness.cacheDir, { recursive: true });
      const partition = resolvePartitionKey(harness.fakeGh, GRAPHQL_QUERY_ARGV, harness.env);
      writeFileSync(cacheFilePath(harness.cacheDir, partition), JSON.stringify({
        degraded: false,
        graphqlResetAt: Math.floor(nowMs / 1000) - 3600,
        graphqlRemaining: 100,
        lastRateLimitFetchMs: nowMs - 1000,
      }));
      const first = spawnGraphqlPassthrough(harness.fakeGh, GRAPHQL_QUERY_ARGV, harness.env);
      expect(first.status).not.toBe(0);
      const second = spawnGraphqlPassthrough(harness.fakeGh, GRAPHQL_QUERY_ARGV, harness.env);
      expect(second.status).not.toBe(0);
      expect(second.stderr).toMatch(/graphql_degraded_fail_fast/);
      expect(auditLines(harness.audit).filter((line) => line.includes('graphql')).length).toBe(1);
    } finally {
      harness.cleanup();
    }
  });

  it('rejects unclassified pr-view passthrough that would churn GraphQL quota', () => {
    expect(classifyArgv([
      'pr', 'view', '530', '--repo', 'chetwerikoff/orchestrator-pack',
      '--json', 'number,url,title,headRefName,baseRefName,isDraft,commits',
    ]).route).toBeNull();
  });

  it('suppresses subsequent graphql when rate_limit probes fail while arming degraded mode', () => {
    const nowMs = 1_700_000_400_000;
    const harness = buildGraphqlDegradedHarness({
      nowMs,
      initialRemaining: 5000,
      forceGraphqlQuotaError: true,
    });
    try {
      const env = { ...harness.env, BLOCK_RATE_LIMIT: '1' };
      const first = spawnGraphqlPassthrough(harness.fakeGh, GRAPHQL_QUERY_ARGV, env);
      expect(first.status).not.toBe(0);
      expect(first.stderr).toMatch(/graphql_rate_limit|primary quota exhausted/i);

      const second = spawnGraphqlPassthrough(harness.fakeGh, GRAPHQL_QUERY_ARGV, env);
      expect(second.status).not.toBe(0);
      expect(second.stderr).toMatch(/graphql_degraded_fail_fast/);
      expect(auditLines(harness.audit).filter((line) => line.includes('graphql')).length).toBe(1);
    } finally {
      harness.cleanup();
    }
  });

  it('detects graphql passthrough argv shapes', () => {
    expect(isGraphqlPassthroughArgv(['api', 'graphql'])).toBe(true);
    expect(isGraphqlPassthroughArgv(['api', '--hostname', 'ghe.example', 'graphql'])).toBe(true);
    expect(isGraphqlPassthroughArgv(['api', '--method', 'POST', 'graphql', '-f', 'query={viewer{login}}'])).toBe(true);
    expect(isGraphqlPassthroughArgv(['api', '-H', 'Accept: application/json', 'graphql'])).toBe(true);
    expect(isGraphqlPassthroughArgv(['api', '-i', 'graphql'])).toBe(true);
    expect(isGraphqlPassthroughArgv(['api', '--include', 'graphql'])).toBe(true);
    expect(isGraphqlPassthroughArgv(['api', '-X', 'POST', 'graphql', '-f', 'query={viewer{login}}'])).toBe(true);
    expect(isGraphqlPassthroughArgv(['api', '-q', '.data', 'graphql'])).toBe(true);
    expect(isGraphqlPassthroughArgv(['api', '-p', 'corsair', 'graphql'])).toBe(true);
    expect(isGraphqlPassthroughArgv(['api', '--method', 'GET', 'rate_limit'])).toBe(false);
    expect(isGraphqlPassthroughArgv(['api', 'rate_limit'])).toBe(false);
  });

  it('applies degraded fail-fast to graphql argv with leading api flags', () => {
    const harness = buildGraphqlDegradedHarness({ initialRemaining: 0, resetOffsetSec: 3600 });
    try {
      const argv = ['api', '--method', 'POST', 'graphql', '-f', 'query={viewer{login}}'];
      const result = spawnGraphqlPassthrough(harness.fakeGh, argv, harness.env);
      expect(result.status).not.toBe(0);
      expect(result.stderr).toMatch(/graphql_degraded_fail_fast|primary quota exhausted/i);
    } finally {
      harness.cleanup();
    }
  });

  function parseFakeGhHostname(argv: string[]) {
    for (let i = 0; i < argv.length; i += 1) {
      if (argv[i] === '--hostname' && argv[i + 1]) {
        return argv[i + 1];
      }
      if (argv[i].startsWith('--hostname=')) {
        return argv[i].slice('--hostname='.length);
      }
    }
    return 'github.com';
  }

  function buildMultiHostGraphqlHarness(hostQuotas: Record<string, { remaining: number; resetOffsetSec?: number }>) {
    const root = mkdtempSync(join(tmpdir(), 'gh-graphql-multi-host-'));
    const audit = join(root, 'audit.log');
    const cacheDir = join(root, 'cache');
    const statePath = join(root, 'state.json');
    const nowSec = Math.floor(Date.now() / 1000);
    const hosts: Record<string, { remaining: number; reset: number }> = {};
    for (const [host, quota] of Object.entries(hostQuotas)) {
      hosts[host] = {
        remaining: quota.remaining,
        reset: nowSec + (quota.resetOffsetSec ?? 3600),
      };
    }
    writeFileSync(statePath, JSON.stringify({ hosts, graphqlCalls: 0 }));
    const fakeGh = join(root, 'fake-gh');
    writeExecutable(fakeGh, `#!/usr/bin/env bash
set -euo pipefail
audit="${audit}"
state="${statePath}"
printf '%s\n' "$*" >>"$audit"
joined="$*"
args=("$@")
host="github.com"
explicit_host=false
for ((i=0; i<\${#args[@]}; i++)); do
  if [[ "\${args[i]}" == "--hostname" && $((i+1)) -lt \${#args[@]} ]]; then
    host="\${args[$((i+1))]}"
    explicit_host=true
  fi
done
if [[ "$explicit_host" == false && -n "\${GH_HOST:-}" ]]; then
  host="\$GH_HOST"
fi
if [[ "$1" == "auth" && "$2" == "token" ]]; then
  case "$host" in
    ghe.example) printf 'token-ghe' ;;
    *) printf 'token-dotcom' ;;
  esac
  exit 0
fi
if [[ "$joined" == *"api rate_limit"* ]] || [[ "$joined" == *"api --hostname"* && "$joined" == *"rate_limit"* ]]; then
  node -e "const fs=require('fs'); const [statePath, host]=process.argv.slice(1); const s=JSON.parse(fs.readFileSync(statePath,'utf8')); const h=s.hosts[host]||s.hosts['github.com']; process.stdout.write(JSON.stringify({resources:{graphql:{limit:5000,remaining:h.remaining,reset:h.reset,used:5000-h.remaining}}}));" "$state" "$host"
  exit 0
fi
if [[ "$joined" == *graphql* ]]; then
  node -e "const fs=require('fs'); const [statePath, host]=process.argv.slice(1); const p=statePath; const s=JSON.parse(fs.readFileSync(p,'utf8')); s.graphqlCalls+=1; fs.writeFileSync(p, JSON.stringify(s)); const h=s.hosts[host]||s.hosts['github.com']; if (h.remaining<=0) { console.error('gh: HTTP 403: API rate limit exceeded for user (graphql_rate_limit)'); process.exit(1); } console.log('{\"data\":{\"viewer\":{\"login\":\"fixture\"}}}');" "$state" "$host"
  exit 0
fi
echo "fake-gh: unhandled argv: $joined" >&2
exit 1
`);
    const env = {
      ...process.env,
      GH_TOKEN: undefined,
      GITHUB_TOKEN: undefined,
      GH_GRAPHQL_DEGRADED_CACHE_DIR: cacheDir,
    };
    delete env.GH_TOKEN;
    delete env.GITHUB_TOKEN;
    return {
      root,
      audit,
      cacheDir,
      statePath,
      fakeGh,
      env,
      cleanup: () => rmSync(root, { recursive: true, force: true }),
    };
  }

  it('fingerprints credentials per explicit hostname instead of default auth context', () => {
    const harness = buildMultiHostGraphqlHarness({
      'ghe.example': { remaining: 0 },
      'github.com': { remaining: 5 },
    });
    try {
      const gheArgv = ['api', '--hostname', 'ghe.example', 'graphql', '-f', 'query={viewer{login}}'];
      const dotcomArgv = ['api', '--hostname', 'github.com', 'graphql', '-f', 'query={viewer{login}}'];

      const suppressedGhe = spawnGraphqlPassthrough(harness.fakeGh, gheArgv, harness.env);
      expect(suppressedGhe.stderr).toMatch(/graphql_degraded_fail_fast|primary quota exhausted/i);

      const allowedDotcom = spawnGraphqlPassthrough(harness.fakeGh, dotcomArgv, harness.env);
      expect(allowedDotcom.status).toBe(0);
      expect(allowedDotcom.stderr).not.toMatch(/graphql_degraded_fail_fast/);

      const audit = auditLines(harness.audit).join('\n');
      expect(audit).toMatch(/auth token --hostname ghe\.example/);
      expect(audit).toMatch(/auth token --hostname github\.com/);
    } finally {
      harness.cleanup();
    }
  });

  it('queries rate_limit on explicitly supplied github.com even when GH_HOST points elsewhere', () => {
    const harness = buildMultiHostGraphqlHarness({
      'ghe.example': { remaining: 0 },
      'github.com': { remaining: 5 },
    });
    try {
      const argv = ['api', '--hostname', 'github.com', 'graphql', '-f', 'query={viewer{login}}'];
      const env = { ...harness.env, GH_HOST: 'ghe.example' };
      const result = spawnGraphqlPassthrough(harness.fakeGh, argv, env);
      expect(result.status).toBe(0);
      expect(result.stderr).not.toMatch(/graphql_degraded_fail_fast/);
      expect(auditLines(harness.audit).some((line) => line.includes('--hostname github.com') && line.includes('rate_limit'))).toBe(true);
      expect(fetchRateLimitGraphql(harness.fakeGh, argv, env).ok).toBe(true);
      expect(extractApiHostnameInfo(argv)).toEqual({ host: 'github.com', explicit: true });
    } finally {
      harness.cleanup();
    }
  });

  it('builds explicit-host rate_limit argv as gh api --hostname <host> rate_limit', () => {
    const harness = buildMultiHostGraphqlHarness({
      'github.com': { remaining: 5 },
    });
    try {
      const argv = ['api', '--hostname', 'github.com', 'graphql', '-f', 'query={viewer{login}}'];
      const env = { ...harness.env, GH_HOST: 'ghe.example' };
      expect(fetchRateLimitGraphql(harness.fakeGh, argv, env).ok).toBe(true);
      const rateLimitLine = auditLines(harness.audit).find((line) => line.includes('rate_limit'));
      expect(rateLimitLine).toBeDefined();
      expect(rateLimitLine).toMatch(/^api --hostname github\.com rate_limit/);
      expect(rateLimitLine).not.toMatch(/^--hostname/);
    } finally {
      harness.cleanup();
    }
  });

  it('bounds parallel rate_limit refresh with a per-partition lease', async () => {
    const nowMs = 1_700_000_500_000;
    const harness = buildGraphqlDegradedHarness({
      nowMs,
      initialRemaining: 0,
      resetOffsetSec: 3600,
    });
    try {
      const script = `import { tryGraphqlDegradedPassthrough } from './lib/gh-graphql-degraded.mjs';
tryGraphqlDegradedPassthrough(${JSON.stringify(['api', 'graphql', '-f', 'query={viewer{login}}'])}, ${JSON.stringify(harness.fakeGh)}, { env: process.env });`;
      const env = {
        ...harness.env,
        GH_GRAPHQL_DEGRADED_NOW_MS: String(nowMs),
      };
      await Promise.all(Array.from({ length: 5 }, () => new Promise((resolve, reject) => {
        const child = spawn(process.execPath, ['--input-type=module', '-e', script], {
          cwd: wrapperDir,
          env,
        });
        child.on('error', reject);
        child.on('close', resolve);
      })));
      const rateLimitCalls = auditLines(harness.audit).filter((line) => line.includes('rate_limit')).length;
      expect(rateLimitCalls).toBeLessThanOrEqual(1);
    } finally {
      harness.cleanup();
    }
  });

  it('refreshes rate_limit while degraded and clears suppression when remaining returns', () => {
    const nowMs = 1_700_000_300_000;
    const harness = buildGraphqlDegradedHarness({ initialRemaining: 0, resetOffsetSec: 3600 });
    try {
      const partition = resolvePartitionKey(harness.fakeGh, GRAPHQL_QUERY_ARGV, harness.env);
      mkdirSync(harness.cacheDir, { recursive: true });
      writeDegradedCache(harness.cacheDir, partition, {
        degraded: true,
        graphqlResetAt: Math.floor(nowMs / 1000) + 3600,
        graphqlRemaining: 0,
        lastRateLimitFetchMs: nowMs - RATE_LIMIT_REFRESH_MS - 1,
      });
      writeFileSync(harness.statePath, JSON.stringify({
        remaining: 5,
        reset: Math.floor(nowMs / 1000) + 3600,
        graphqlCalls: 0,
      }));
      const env = {
        ...harness.env,
        GH_GRAPHQL_DEGRADED_NOW_MS: String(nowMs),
      };
      const result = spawnGraphqlPassthrough(harness.fakeGh, GRAPHQL_QUERY_ARGV, env);
      expect(result.status).toBe(0);
      expect(result.stderr).not.toMatch(/graphql_degraded_fail_fast/);
      expect(auditLines(harness.audit).some((line) => line.includes('rate_limit'))).toBe(true);
      expect(auditLines(harness.audit).some((line) => line.includes('graphql'))).toBe(true);
    } finally {
      harness.cleanup();
    }
  });

  it('partitions degraded cache by GH_HOST when no explicit --hostname', () => {
    const harness = buildMultiHostGraphqlHarness({
      'ghe.example': { remaining: 0 },
      'github.com': { remaining: 5 },
    });
    try {
      const gheEnv = { ...harness.env, GH_HOST: 'ghe.example' };
      const dotcomEnv = { ...harness.env } as typeof harness.env & { GH_HOST?: string };
      delete dotcomEnv.GH_HOST;

      expect(extractApiHostnameInfo(GRAPHQL_QUERY_ARGV, gheEnv)).toEqual({
        host: 'ghe.example',
        explicit: false,
      });
      expect(resolvePartitionKey(harness.fakeGh, GRAPHQL_QUERY_ARGV, gheEnv)).not.toBe(
        resolvePartitionKey(harness.fakeGh, GRAPHQL_QUERY_ARGV, dotcomEnv),
      );

      const suppressedGhe = spawnGraphqlPassthrough(harness.fakeGh, GRAPHQL_QUERY_ARGV, gheEnv);
      expect(suppressedGhe.stderr).toMatch(/graphql_degraded_fail_fast|primary quota exhausted/i);

      const allowedDotcom = spawnGraphqlPassthrough(harness.fakeGh, GRAPHQL_QUERY_ARGV, dotcomEnv);
      expect(allowedDotcom.status).toBe(0);
      expect(allowedDotcom.stderr).not.toMatch(/graphql_degraded_fail_fast/);
    } finally {
      harness.cleanup();
    }
  });

  it('passthroughs graphql when degraded cache dir is unwritable', () => {
    const harness = buildGraphqlDegradedHarness({ initialRemaining: 5 });
    try {
      const blocked = join(harness.root, 'blocked-cache-path');
      writeFileSync(blocked, 'not-a-directory');
      const env = {
        ...harness.env,
        GH_GRAPHQL_DEGRADED_CACHE_DIR: blocked,
      };
      const result = spawnGraphqlPassthrough(harness.fakeGh, GRAPHQL_QUERY_ARGV, env);
      expect(result.status).toBe(0);
      expect(result.stdout).toMatch(/fixture/);
      expect(result.stderr).toMatch(/graphql_degraded_cache_io_failed/);
      expect(auditLines(harness.audit).some((line) => line.includes('graphql'))).toBe(true);
    } finally {
      harness.cleanup();
    }
  });

  it('fingerprints enterprise hosts from GH_ENTERPRISE_TOKEN instead of GH_TOKEN', () => {
    const gheArgv = ['api', '--hostname', 'ghe.example', 'graphql', '-f', 'query={viewer{login}}'];
    const keyA = resolvePartitionKey('fake-gh', gheArgv, {
      GH_TOKEN: 'shared-dotcom',
      GHE_TOKEN: 'enterprise-a',
    } as NodeJS.ProcessEnv);
    const keyB = resolvePartitionKey('fake-gh', gheArgv, {
      GH_TOKEN: 'shared-dotcom',
      GHE_TOKEN: 'enterprise-b',
    } as NodeJS.ProcessEnv);
    expect(keyA).not.toBe(keyB);
    expect(resolveEnvTokenForHost({ GH_TOKEN: 'dotcom', GHE_TOKEN: 'ent' } as NodeJS.ProcessEnv, 'ghe.example')).toBe('ent');
    expect(resolveEnvTokenForHost({ GH_TOKEN: 'dotcom', GHE_TOKEN: 'ent' } as NodeJS.ProcessEnv, 'github.com')).toBe('dotcom');
  });

  it('classifies primary GraphQL quota exhaustion separately from non-triggers', () => {
    expect(isPrimaryGraphqlQuotaExhaustion({ stderr: 'graphql_rate_limit', stdout: '', exitCode: 1 })).toBe(true);
    expect(isPrimaryGraphqlQuotaExhaustion({ stderr: 'secondary_rate_limit', stdout: '', exitCode: 1 })).toBe(false);
    expect(isPrimaryGraphqlQuotaExhaustion({ stderr: 'HTTP 401 Bad credentials', stdout: '', exitCode: 1 })).toBe(false);
  });
});

const RUNTIME_HISTORY_REPO = 'chetwerikoff/orchestrator-pack';
const RUNTIME_HISTORY_HEAD = '1111111111111111111111111111111111111111';

function withRuntimeHistoryRepoEnv<T>(callback: () => T): T {
  const previousRepo = process.env.GH_REPO;
  const previousHost = process.env.GH_HOST;
  process.env.GH_REPO = RUNTIME_HISTORY_REPO;
  process.env.GH_HOST = 'github.com';
  try {
    return callback();
  } finally {
    if (previousRepo === undefined) delete process.env.GH_REPO;
    else process.env.GH_REPO = previousRepo;
    if (previousHost === undefined) delete process.env.GH_HOST;
    else process.env.GH_HOST = previousHost;
  }
}

describe('runtime-history exact REST inventory (Issue #990)', () => {
  it('classifies only the three sanctioned read shapes', () => {
    expect(classifyArgv([
      'api', `repos/${RUNTIME_HISTORY_REPO}/branches/main/protection/required_status_checks`,
    ]).route?.id).toBe('runtime-history-main-required-status-checks');
    expect(classifyArgv([
      'api', `repos/${RUNTIME_HISTORY_REPO}/actions/runs/30142129797`,
    ]).route).toMatchObject({ id: 'runtime-history-actions-run', runId: 30142129797 });
    expect(classifyArgv([
      'api', `repos/${RUNTIME_HISTORY_REPO}/commits/${RUNTIME_HISTORY_HEAD}/statuses`,
    ]).route).toMatchObject({ id: 'runtime-history-status-history', headSha: RUNTIME_HISTORY_HEAD });

    expect(classifyArgv(['api', `repos/${RUNTIME_HISTORY_REPO}/actions/runs`]).route).toBeNull();
    expect(classifyArgv(['api', `repos/${RUNTIME_HISTORY_REPO}/commits/not-a-sha/statuses`]).route).toBeNull();
    expect(classifyArgv(['api', 'repos/other/repo/branches/main/protection/required_status_checks']).route).toBeNull();
    expect(classifyArgv([
      'api', '-X', 'POST', `repos/${RUNTIME_HISTORY_REPO}/statuses/${RUNTIME_HISTORY_HEAD}`, '-f', 'state=success',
    ]).route).toBeNull();
  });

  it('executes exact current-policy and Actions-run reads', () => {
    const root = mkdtempSync(join(tmpdir(), 'gh-runtime-history-read-'));
    const fakeGh = join(root, 'fake-gh');
    try {
      writeExecutable(fakeGh, `#!/usr/bin/env bash
set -euo pipefail
joined="$*"
case "$joined" in
  *"repos/${RUNTIME_HISTORY_REPO}/branches/main/protection/required_status_checks"*)
    printf '%s\\n' '{"strict":true,"checks":[{"context":"ci/a","app_id":null}]}'
    ;;
  *"repos/${RUNTIME_HISTORY_REPO}/actions/runs/30142129797"*)
    printf '%s\\n' '{"id":30142129797,"run_attempt":2,"status":"completed","conclusion":"success"}'
    ;;
  *)
    echo "fake-gh: unhandled argv: $joined" >&2
    exit 1
    ;;
esac
`);

      withRuntimeHistoryRepoEnv(() => {
        const policyArgv = ['api', `repos/${RUNTIME_HISTORY_REPO}/branches/main/protection/required_status_checks`];
        const policyClass = classifyArgv(policyArgv);
        expect(policyClass.route).not.toBeNull();
        expect(executeRestRoute(policyClass.route!.id, {
          realGh: fakeGh,
          parsed: policyClass.parsed,
          route: policyClass.route!,
          cwd: root,
        })).toEqual({ strict: true, checks: [{ context: 'ci/a', app_id: null }] });

        const runArgv = ['api', `repos/${RUNTIME_HISTORY_REPO}/actions/runs/30142129797`];
        const runClass = classifyArgv(runArgv);
        expect(runClass.route).not.toBeNull();
        expect(executeRestRoute(runClass.route!.id, {
          realGh: fakeGh,
          parsed: runClass.parsed,
          route: runClass.route!,
          cwd: root,
        })).toMatchObject({ id: 30142129797, run_attempt: 2, conclusion: 'success' });
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('paginates exact-head status history to proven completion', () => {
    const root = mkdtempSync(join(tmpdir(), 'gh-runtime-history-pages-'));
    const fakeGh = join(root, 'fake-gh');
    const audit = join(root, 'audit.log');
    const pageOne = Array.from({ length: 100 }, (_, index) => ({
      id: index + 1,
      sha: RUNTIME_HISTORY_HEAD,
      context: `ci/${index + 1}`,
      state: 'success',
    }));
    const pageTwo = [{ id: 101, sha: RUNTIME_HISTORY_HEAD, context: 'ci/101', state: 'success' }];
    try {
      writeExecutable(fakeGh, `#!/usr/bin/env bash
set -euo pipefail
audit="${audit}"
joined="$*"
printf '%s\\n' "$joined" >>"$audit"
if [[ "$joined" == *"statuses?per_page=100&page=1"* ]]; then
  cat <<'JSON'
${JSON.stringify(pageOne)}
JSON
  exit 0
fi
if [[ "$joined" == *"statuses?per_page=100&page=2"* ]]; then
  cat <<'JSON'
${JSON.stringify(pageTwo)}
JSON
  exit 0
fi
echo "fake-gh: unhandled argv: $joined" >&2
exit 1
`);

      withRuntimeHistoryRepoEnv(() => {
        const argv = ['api', `repos/${RUNTIME_HISTORY_REPO}/commits/${RUNTIME_HISTORY_HEAD}/statuses`];
        const classified = classifyArgv(argv);
        expect(classified.route).not.toBeNull();
        const rows = executeRestRoute(classified.route!.id, {
          realGh: fakeGh,
          parsed: classified.parsed,
          route: classified.route!,
          cwd: root,
        }) as Array<{ id: number }>;
        expect(rows).toHaveLength(101);
        expect(rows.at(-1)?.id).toBe(101);
      });

      const auditLog = readFileSync(audit, 'utf8');
      expect(auditLog).toContain('page=1');
      expect(auditLog).toContain('page=2');
      expect(auditLog).not.toContain('page=3');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('fails closed when paginated status identity is ambiguous', () => {
    const root = mkdtempSync(join(tmpdir(), 'gh-runtime-history-duplicate-'));
    const fakeGh = join(root, 'fake-gh');
    const pageOne = Array.from({ length: 100 }, (_, index) => ({
      id: index + 1,
      sha: RUNTIME_HISTORY_HEAD,
      context: `ci/${index + 1}`,
      state: 'success',
    }));
    const pageTwo = [{ id: 100, sha: RUNTIME_HISTORY_HEAD, context: 'ci/duplicate', state: 'success' }];
    try {
      writeExecutable(fakeGh, `#!/usr/bin/env bash
set -euo pipefail
joined="$*"
if [[ "$joined" == *"statuses?per_page=100&page=1"* ]]; then
  cat <<'JSON'
${JSON.stringify(pageOne)}
JSON
  exit 0
fi
if [[ "$joined" == *"statuses?per_page=100&page=2"* ]]; then
  cat <<'JSON'
${JSON.stringify(pageTwo)}
JSON
  exit 0
fi
echo "fake-gh: unhandled argv: $joined" >&2
exit 1
`);

      withRuntimeHistoryRepoEnv(() => {
        const argv = ['api', `repos/${RUNTIME_HISTORY_REPO}/commits/${RUNTIME_HISTORY_HEAD}/statuses`];
        const classified = classifyArgv(argv);
        expect(classified.route).not.toBeNull();
        expect(() => executeRestRoute(classified.route!.id, {
          realGh: fakeGh,
          parsed: classified.parsed,
          route: classified.route!,
          cwd: root,
        })).toThrow(/status history identity is malformed/);
      });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
describe('tracked wrapper hostname transport', () => {
  it('does not pass --hostname to the native PR-head REST transport', () => {
    const root = mkdtempSync(join(tmpdir(), 'gh-hostname-'));
    const native = join(root, 'native-gh');
    writeExecutable(native, `#!/usr/bin/env bash
set -euo pipefail
for arg in "$@"; do
  [[ "$arg" != "--hostname" ]] || { echo 'bad option: --hostname' >&2; exit 2; }
done
[[ "\${1:-}" == api ]] || exit 3
printf '%s\\n' '{"number":1698,"head":{"sha":"48365ebdc83c838c24b2b6452e43f5840b7c7b33"}}'
`);
    try {
      const result = ghApiJson(native, 'repos/chetwerikoff/orchestrator-pack/pulls/1698', { cwd: root });
      expect(result).toMatchObject({ number: 1698 });
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});

const repoRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const REPOSITORY = 'chetwerikoff/orchestrator-pack';
const PR_NUMBER = 1698;
const ISSUE_NUMBER = 1623;
const HEAD_SHA = 'a'.repeat(40);
const tempRoots: string[] = [];
const originalEnv = { ...process.env };

function tempRoot(prefix: string): string {
  const root = mkdtempSync(join(tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

function commandResult(command: string, args: readonly string[], cwd: string) {
  return runProcessSync({
    command,
    args,
    cwd,
    inheritParentEnv: true,
  });
}

function controlledPath(nativeBin: string): string {
  const candidates = [
    nativeBin,
    dirname(process.execPath),
    '/usr/local/bin',
    '/usr/bin',
    '/bin',
  ];
  return [...new Set(candidates)].join(delimiter);
}

function parseNativeCalls(path: string): Array<Record<string, unknown>> {
  if (!existsSync(path)) return [];
  return readFileSync(path, 'utf8')
    .split(/\r?\n/u)
    .filter(Boolean)
    .map((line) => JSON.parse(line) as Record<string, unknown>);
}

function createTrackedGhRuntimeFixture(): {
  checkout: string;
  nativeBin: string;
  nativeGh: string;
  nativeCallsFile: string;
  pathValue: string;
} {
  const checkout = tempRoot('opk-1623-tracked-gh-runtime-');
  const nativeBin = join(checkout, 'native-bin');
  const nativeCallsFile = join(checkout, 'native-calls.jsonl');
  mkdirSync(nativeBin, { recursive: true });

  expect(commandResult('git', ['init', '--quiet', checkout], checkout).ok).toBe(true);
  expect(commandResult(
    'git',
    ['-C', checkout, 'remote', 'add', 'origin', `https://github.com/${REPOSITORY}.git`],
    checkout,
  ).ok).toBe(true);

  const nativeGh = join(nativeBin, 'gh');
  symlinkSync(process.execPath, nativeGh);

  writeFileSync(join(checkout, 'repo'), `
const { appendFileSync } = require('node:fs');
appendFileSync(${JSON.stringify(nativeCallsFile)}, JSON.stringify({
  kind: 'repo-view',
  args: process.argv.slice(2),
  wrapperActive: process.env.GH_WRAPPER_ACTIVE ?? '',
}) + '\\n', 'utf8');
process.stderr.write('GraphQL: API rate limit exceeded for user\\n');
process.exitCode = 1;
`, 'utf8');

  const issueBody = [
    '```allowed-roots',
    'scripts/',
    '```',
  ].join('\\n');
  writeFileSync(join(checkout, 'api'), `
const { appendFileSync } = require('node:fs');
const args = process.argv.slice(2);
const endpoint = args.find((value) => value === 'user' || value.startsWith('repos/')) ?? '';
appendFileSync(${JSON.stringify(nativeCallsFile)}, JSON.stringify({
  kind: 'api',
  endpoint,
  args,
  wrapperActive: process.env.GH_WRAPPER_ACTIVE ?? '',
}) + '\\n', 'utf8');
if (endpoint === 'user') {
  if (args.includes('--jq')) process.stdout.write('pack-reviewer\\n');
  else process.stdout.write(JSON.stringify({ login: 'pack-reviewer' }));
} else if (endpoint === 'repos/${REPOSITORY}/pulls/${PR_NUMBER}') {
  process.stdout.write(JSON.stringify({
    number: ${PR_NUMBER},
    body: 'Closes #${ISSUE_NUMBER}',
    html_url: 'https://github.com/${REPOSITORY}/pull/${PR_NUMBER}',
    state: 'open',
    draft: false,
    head: { sha: '${HEAD_SHA}', ref: 'issue-1623-tracked-gh-binding' },
    base: { ref: 'main' },
    merged_at: null,
  }));
} else if (endpoint === 'repos/${REPOSITORY}/issues/${ISSUE_NUMBER}') {
  process.stdout.write(JSON.stringify({
    number: ${ISSUE_NUMBER},
    body: ${JSON.stringify(issueBody)},
    html_url: 'https://github.com/${REPOSITORY}/issues/${ISSUE_NUMBER}',
    state: 'open',
    state_reason: null,
    labels: [],
    assignees: [],
  }));
} else if (endpoint === 'repos/${REPOSITORY}/issues/${PR_NUMBER}/comments') {
  process.stdout.write(JSON.stringify([[
    {
      id: 77,
      body: 'fixture comment',
      html_url: 'https://github.com/${REPOSITORY}/pull/${PR_NUMBER}#issuecomment-77',
      issue_url: 'https://api.github.com/repos/${REPOSITORY}/issues/${PR_NUMBER}',
      user: { login: 'pack-reviewer' },
      created_at: '2026-08-26T00:00:00Z',
      updated_at: '2026-08-26T00:00:00Z',
    },
  ]]));
} else if (endpoint === 'repos/${REPOSITORY}/pulls/${PR_NUMBER}/reviews') {
  process.stdout.write(JSON.stringify([[]]));
} else {
  process.stderr.write('unexpected endpoint: ' + endpoint + '\\n');
  process.exitCode = 2;
}
`, 'utf8');

  return {
    checkout,
    nativeBin,
    nativeGh,
    nativeCallsFile,
    pathValue: controlledPath(nativeBin),
  };
}

afterEach(() => {
  process.env = { ...originalEnv };
  vi.doUnmock('./lib/gh-resolve-real-binary.mjs');
  vi.resetModules();
  vi.restoreAllMocks();
  for (const root of tempRoots.splice(0)) {
    rmSync(root, { recursive: true, force: true });
  }
});

describe('Issue #1623 ambient gh static recurrence guard', () => {
  it.each([
    ['runProcess command', "runProcess({\n  command:\n    'gh',\n  args: ['pr', 'view', '1'],\n});", "command: 'gh'"],
    ['execFileSync', "execFileSync(\n  'gh',\n  ['pr', 'view', '1'],\n);", "execFileSync( 'gh'"],
    ['execFile', "execFile(\n  'gh',\n  ['pr', 'view', '1'],\n);", "execFile( 'gh'"],
    ['spawnSync', "spawnSync(\n  'gh',\n  ['pr', 'view', '1'],\n);", "spawnSync( 'gh'"],
    ['spawn', "spawn(\n  'gh',\n  ['pr', 'view', '1'],\n);", "spawn( 'gh'"],
    ['ghApiJson', "ghApiJson(\n  'gh',\n  'repos/o/r/pulls/1',\n);", "ghApiJson( 'gh'"],
  ])('rejects multiline %s executable selection', (_label, source, expected) => {
    expect(extractAmbientGhExecutableSelections(source)).toEqual([expected]);
  });

  it('keeps semantic gh argv legal when the executable is already tracked', () => {
    const source = [
      "const argv = ['gh', 'pr', 'view', '1'];",
      'runProcess({',
      '  command: resolveTrackedGhWrapper(),',
      '  args: argv.slice(1),',
      '});',
    ].join('\n');
    expect(extractAmbientGhExecutableSelections(source)).toEqual([]);
  });

  it('rejects an aliased ambient gh executable selection', () => {
    const source = [
      "const ghCommand = 'gh';",
      'runProcess({',
      '  command: ghCommand,',
      "  args: ['pr', 'view', '1'],",
      '});',
    ].join('\n');
    expect(extractAmbientGhExecutableSelections(source)).toEqual(['command: ghCommand']);
  });

  it('scans the full source while retaining useful source location evidence', () => {
    const root = tempRoot('opk-1623-static-guard-');
    const fixture = join(root, 'multiline.ts');
    writeFileSync(fixture, [
      'runProcess({',
      '  command:',
      "    'gh',",
      "  args: ['pr', 'view', '1'],",
      '});',
    ].join('\n'), 'utf8');
    const violations = scanFileForViolations(fixture, 'transport');
    expect(violations).toHaveLength(1);
    expect(violations[0]?.command).toBe("command: 'gh'");
    expect(violations[0]?.line).toContain('line 2');
  });

});

describe('Issue #1623 focused tracked-wrapper runtime harness', () => {
  it('routes every measured read class through tracked scripts/gh under hostile PATH', async () => {
    if (process.platform === 'win32') return;
    const fixture = createTrackedGhRuntimeFixture();
    process.env.PATH = fixture.pathValue;
    process.env.GH_REAL_BINARY = fixture.nativeGh;
    process.env.GH_HOST = 'github.com';
    delete process.env.GH_REPO;
    delete process.env.OPK_VITEST_HARNESS;
    delete process.env.OPK_CODEX_REVIEW_SKIP_GH;

    const slug = await resolveRepositorySlug(fixture.checkout);
    expect(slug).toBe(REPOSITORY);
    expect(parseNativeCalls(fixture.nativeCallsFile)).toEqual([]);

    expect(await resolveGptHeadSha(fixture.checkout, PR_NUMBER, REPOSITORY)).toBe(HEAD_SHA);
    expect(await resolveCurrentPrHead(fixture.checkout, REPOSITORY, PR_NUMBER)).toBe(HEAD_SHA);

    const sourceTransport = createPackGptSourceCommentTransport({
      repoRoot: fixture.checkout,
      repoSlug: REPOSITORY,
      prNumber: PR_NUMBER,
    });
    expect(await sourceTransport.resolveActorLogin()).toBe('pack-reviewer');
    expect(await sourceTransport.listComments()).toHaveLength(1);
    expect((await sourceTransport.getComment(77)).id).toBe(77);

    const reviewTransport = createGithubReviewTransport({
      repoRoot: fixture.checkout,
      repoSlug: REPOSITORY,
      prNumber: PR_NUMBER,
    });
    expect(await reviewTransport.resolveActorLogin()).toBe('pack-reviewer');
    expect(await reviewTransport.listReviews()).toEqual([]);

    expect(fetchIssueBodyFromGitHub(ISSUE_NUMBER, fixture.checkout)).toContain('scripts/');

    const vitestValue = process.env.VITEST;
    delete process.env.VITEST;
    try {
      expect(resolveIssueNumber({
        repoRoot: fixture.checkout,
        prNumber: PR_NUMBER,
      })).toBe(ISSUE_NUMBER);
    } finally {
      if (vitestValue === undefined) delete process.env.VITEST;
      else process.env.VITEST = vitestValue;
    }

    const smoke = runSmokeGhSync(
      ['api', `repos/${REPOSITORY}/issues/${ISSUE_NUMBER}`],
      fixture.checkout,
      {
        PATH: fixture.pathValue,
        GH_REAL_BINARY: fixture.nativeGh,
        GH_HOST: 'github.com',
      },
    );
    expect(smoke.ok).toBe(true);

    const nativeCalls = parseNativeCalls(fixture.nativeCallsFile);
    expect(nativeCalls.length).toBeGreaterThan(0);
    expect(nativeCalls.some((call) => call.kind === 'repo-view')).toBe(false);
    expect(nativeCalls.every((call) => call.wrapperActive === '1')).toBe(true);
  });

  it('fails the real worker-smoke read path closed on a missing tracked wrapper before native gh runs', async () => {
    if (process.platform === 'win32') return;
    const fixture = createTrackedGhRuntimeFixture();
    const missingWrapper = join(fixture.checkout, 'missing-pack-scripts', 'gh');
    process.env.PATH = fixture.pathValue;
    process.env.GH_REAL_BINARY = fixture.nativeGh;
    process.env.GH_HOST = 'github.com';

    vi.resetModules();
    vi.doMock('./lib/gh-resolve-real-binary.mjs', async () => {
      const actual = await vi.importActual<typeof import('./lib/gh-resolve-real-binary.mjs')>(
        './lib/gh-resolve-real-binary.mjs',
      );
      return {
        ...actual,
        resolveTrackedGhWrapper: () => actual.resolveTrackedGhWrapper(missingWrapper),
      };
    });

    const isolatedWorkerSmoke = await import('./worker-smoke-run.ts');
    expect(() => isolatedWorkerSmoke.runSmokeGhSync(
      ['issue', 'view', String(ISSUE_NUMBER), '--json', 'body'],
      fixture.checkout,
      {
        PATH: fixture.pathValue,
        GH_REAL_BINARY: fixture.nativeGh,
      },
    )).toThrow('command-runtime-bootstrap: missing or unusable tracked GitHub transport scripts/gh');
    expect(parseNativeCalls(fixture.nativeCallsFile)).toEqual([]);
  });

  it('keeps Codex scope unverified and reports the canonical transport diagnosis when wrapper resolution fails', async () => {
    if (process.platform === 'win32') return;
    const fixture = createTrackedGhRuntimeFixture();
    const missingWrapper = join(fixture.checkout, 'missing-pack-scripts', 'gh');
    process.env.PATH = fixture.pathValue;
    process.env.GH_REAL_BINARY = fixture.nativeGh;
    process.env.GH_HOST = 'github.com';
    delete process.env.OPK_CODEX_REVIEW_SKIP_GH;
    const priorVitest = process.env.VITEST;
    delete process.env.VITEST;

    vi.resetModules();
    vi.doMock('./lib/gh-resolve-real-binary.mjs', async () => {
      const actual = await vi.importActual<typeof import('./lib/gh-resolve-real-binary.mjs')>(
        './lib/gh-resolve-real-binary.mjs',
      );
      return {
        ...actual,
        resolveTrackedGhWrapper: () => actual.resolveTrackedGhWrapper(missingWrapper),
      };
    });
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const isolatedScope = await import('../plugins/codex-pr-reviewer/lib/scope_context.ts');
      expect(isolatedScope.resolveIssueNumber({
        repoRoot: fixture.checkout,
        prNumber: PR_NUMBER,
      })).toBeNull();
      expect(stderr.mock.calls.map((call) => String(call[0])).join('')).toContain(
        'command-runtime-bootstrap: missing or unusable tracked GitHub transport scripts/gh',
      );
      expect(parseNativeCalls(fixture.nativeCallsFile)).toEqual([]);
    } finally {
      stderr.mockRestore();
      if (priorVitest === undefined) delete process.env.VITEST;
      else process.env.VITEST = priorVitest;
    }
  });
});

describe('Issue #2428 registered body-edit evidence identity/content read', () => {
  function evidenceFixture() {
    const body = '<!-- source-revision: r12 -->\ncorrected allowed-roots';
    const url = 'https://github.com/example/target/issues/228';
    const rest = {
      node_id: 'issue-node-228',
      number: 228,
      html_url: url,
      repository_url: 'https://api.github.com/repos/example/target',
      body,
    };
    const input = {
      sourceRepoRoot: resolve(import.meta.dirname, '..'),
      repoSlug: 'example/target',
      issueNumber: 228,
      terminalizedAt: '2026-10-08T20:40:00Z',
      frozenBodyHash: computeBoundIssueSnapshotHash('old body'),
    };
    const snapshots: Array<Record<string, unknown>> = [rest, rest];
    let index = 0;
    const read = vi.fn(async (_request: Parameters<typeof runProcess>[0]) => ({
      ok: true, outcome: 'exit' as const, exitCode: 0,
      stdout: JSON.stringify(snapshots[index++] ?? rest),
      stderr: '', signal: null, durationMs: 1, timedOut: false, cancelled: false,
    }));
    return { body, rest, input, snapshots, read };
  }

  it('binds two canonical REST Issue-body reads to the selected repository and exact Issue', async () => {
    const f = evidenceFixture();
    // The REST reader proves corrected body bytes/revision only. The
    // authorized post-terminal disposition is checked by the pack-review runner.
    expect(await resolveFinalCapIssueBodyRevision(f.input, f.read as typeof runProcess))
      .toEqual({ body: f.body, revision: 'r12' });
    expect(f.read).toHaveBeenCalledTimes(2);
    for (const [request] of f.read.mock.calls) {
      expect(request.command).toBe(resolve(import.meta.dirname, 'gh'));
      expect(request.args).toEqual(['api', 'repos/example/target/issues/228']);
      expect(request.args).not.toContain('graphql');
    }
  });

  it.each([
    ['selected repository', (f: ReturnType<typeof evidenceFixture>) => {
      f.input.repoSlug = 'example/other';
    }],
    ['REST repository identity', (f: ReturnType<typeof evidenceFixture>) => {
      f.rest.repository_url = 'https://api.github.com/repos/example/other';
    }],
    ['selected Issue number', (f: ReturnType<typeof evidenceFixture>) => {
      f.input.issueNumber = 229;
    }],
    ['REST Issue number', (f: ReturnType<typeof evidenceFixture>) => {
      f.rest.number = 229;
    }],
    ['REST Issue URL', (f: ReturnType<typeof evidenceFixture>) => {
      f.rest.html_url = 'https://github.com/example/target/issues/229';
    }],
    ['missing REST body', (f: ReturnType<typeof evidenceFixture>) => {
      Object.assign(f.rest, { body: null });
    }],
    ['unchanged frozen body', (f: ReturnType<typeof evidenceFixture>) => {
      f.rest.body = 'old body';
    }],
    ['missing corrected revision', (f: ReturnType<typeof evidenceFixture>) => {
      f.rest.body = 'corrected allowed-roots without revision marker';
    }],
    ['ambiguous corrected revision', (f: ReturnType<typeof evidenceFixture>) => {
      f.rest.body += '\n<!-- source-revision: r13 -->';
    }],
  ] as const)('refuses %s', async (_name, mutate) => {
    const f = evidenceFixture();
    mutate(f);
    await expect(resolveFinalCapIssueBodyRevision(f.input, f.read as typeof runProcess))
      .rejects.toThrow();
  });

  it('refuses an Issue body change between the two canonical REST reads', async () => {
    const f = evidenceFixture();
    f.snapshots[1] = { ...f.rest, body: f.body + '\nconcurrent unreviewed body change' };
    await expect(resolveFinalCapIssueBodyRevision(f.input, f.read as typeof runProcess))
      .rejects.toThrow('corrected live Issue body not independently verified');
    expect(f.read).toHaveBeenCalledTimes(2);
  });

  it('does not substitute REST updated_at for an authorized post-terminal decision', async () => {
    const f = evidenceFixture();
    Object.assign(f.rest, { updated_at: '2026-10-08T20:55:00Z' });
    f.input.terminalizedAt = '2026-10-08T21:00:00Z';
    // No edit-time inference or GraphQL history: the separately verified
    // terminal COMMENT and disposition COMMENT own the decision chronology.
    const result = await resolveFinalCapIssueBodyRevision(f.input, f.read as typeof runProcess);
    expect(result).toEqual({ body: f.body, revision: 'r12' });
    expect(Object.keys(result).sort()).toEqual(['body', 'revision']);
    expect(f.read).toHaveBeenCalledTimes(2);
  });
});

describe('Issue #2507 exact checks arguments and actionable non-equivalent read refusals', () => {
  const fullFields = 'name,state,bucket,link,startedAt,completedAt,workflow,description';
  const checkArgs = (id: string) => ['pr', 'checks', id, '--json', fullFields];

  it('allows exact decimal safe PR IDs and listed JSON subsets, never coercion or extra positionals', () => {
    expect(classifyArgv(checkArgs('42')).route?.id).toBe('pr-checks');
    expect(classifyArgv(['pr', 'checks', '42', '--json', 'name,state']).route?.id).toBe('pr-checks');
    for (const args of [
      ['pr', 'checks', '--json', fullFields],
      ...['1e2', '1.5', '0', '-1', '9007199254740992', 'bad'].map(checkArgs),
      [...checkArgs('42'), 'extra'],
      ['pr', 'checks', '42'],
      [...checkArgs('42'), '--required'],
      [...checkArgs('42'), '--watch'],
      [...checkArgs('42'), '--json', 'name,unsupported'],
    ]) {
      const { parsed, route } = classifyArgv(args);
      expect(route, args.join(' ')).toBeNull();
      expect(isUnsupportedHighLevelRead(parsed)).toBe(true);
    }
  });

  it('rejects incomplete PR check-run pages and executes the literal suggested checks command', () => {
    if (process.platform === 'win32') return;
    const root = tempRoot('opk-2507-pr-checks-completeness-');
    const preload = join(root, 'fake-gh-preload.cjs');
    writeNativeGhMock(preload);
    const audit = join(root, 'native-gh-audit.jsonl');
    const env = {
      ...process.env,
      PATH: controlledPath(root),
      GH_REAL_BINARY: process.execPath,
      NODE_OPTIONS: `--require=${preload}`,
      OPK_NATIVE_GH_AUDIT: audit,
      OPK_FAKE_GH_RESPONSES: JSON.stringify([
        { includes: '/pulls/42', stdout: JSON.stringify({ head: { sha: 'abc123' } }) },
        {
          includes: '/check-runs?per_page=100&page=1',
          envKey: 'OPK_INCOMPLETE_CHECKS',
          byEnv: {
            '1': JSON.stringify({ total_count: 2, check_runs: [{ id: 1, name: 'only-check', status: 'completed', conclusion: 'success', started_at: '2026-10-11T00:00:00Z' }] }),
            '0': JSON.stringify({ total_count: 0, check_runs: [] }),
          },
        },
        { includes: '/commits/abc123/status', stdout: JSON.stringify({ state: 'success', statuses: [{ context: 'ci', state: 'success', description: 'passed', target_url: 'https://github.com/example/target/actions/runs/1', created_at: '2026-10-11T00:00:00Z' }] }) },
      ]),
      OPK_PROJECT_ID: '',
      GH_REPO: 'example/target',
      GH_HOST: 'github.com',
      GH_WRAPPER_ACTIVE: '',
      GH_WRAPPER_AUDIT: '',
      GH_WRAPPER_AUDIT_FILE: '',
      OPK_INCOMPLETE_CHECKS: '1',
    };
    const previousRepo = process.env.GH_REPO;
    const previousHost = process.env.GH_HOST;
    const previousIncompleteChecks = process.env.OPK_INCOMPLETE_CHECKS;
    try {
      process.env.GH_REPO = 'example/target';
      process.env.GH_HOST = 'github.com';
      process.env.OPK_INCOMPLETE_CHECKS = '1';
      const refusal = runProcessSync({
        command: join(repoRoot, 'scripts', 'gh'),
        args: ['pr', 'checks', '42'],
        cwd: root,
        env,
      });
      const suggested = refusal.stderr.match(/Closest inventory-authorized snapshot: `([^`]+)`/)?.[1];
      expect(suggested).toBe('gh pr checks 42 --json ' + fullFields);
      expect(isClassifiedGhReadCommand(suggested!)).toBe(true);
      const args = suggested!.split(' ').slice(1);
      const incomplete = runProcessSync({
        command: join(repoRoot, 'scripts', 'gh'),
        args,
        cwd: root,
        env: { ...env, OPK_INCOMPLETE_CHECKS: '1' },
      });
      expect(incomplete.exitCode).not.toBe(0);
      expect(incomplete.stdout).toBe('');
      expect(incomplete.stderr).toContain('check-runs pagination incomplete');
      const complete = runProcessSync({
        command: join(repoRoot, 'scripts', 'gh'),
        args,
        cwd: root,
        env: { ...env, OPK_INCOMPLETE_CHECKS: '0' },
      });
      expect(complete.exitCode).toBe(0);
      expect(complete.stdout).toContain('"name":"ci"');
    } finally {
      if (previousRepo === undefined) delete process.env.GH_REPO;
      else process.env.GH_REPO = previousRepo;
      if (previousHost === undefined) delete process.env.GH_HOST;
      else process.env.GH_HOST = previousHost;
      if (previousIncompleteChecks === undefined) delete process.env.OPK_INCOMPLETE_CHECKS;
      else process.env.OPK_INCOMPLETE_CHECKS = previousIncompleteChecks;
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('classifies exactly the executable inventory-approved reads and a known-job-only direct log', () => {
    for (const command of [
      'gh pr checks 42 --json ' + fullFields,
      'gh run view 36730183562 --log-failed',
      'gh issue view 228 --json body',
      'gh api repos/example/target/actions/jobs/17001/logs',
      'gh api repos/example/target/actions/jobs/17001',
      'gh api repos/example/target/commits/' + 'a'.repeat(40) + '/check-runs',
      'gh api repos/example/target/commits/' + 'a'.repeat(40) + '/statuses',
    ]) expect(isClassifiedGhReadCommand(command), command).toBe(true);
    for (const command of [
      'gh api repos/example/target/issues/228',
      'gh api repos/example/target/actions/runs/36730183562/jobs',
      'gh api repos/example/target/commits/' + 'a'.repeat(40) + '/status',
      'gh api repos/example/target/actions/jobs/not-known/logs',
      'gh api repos/example/target/actions/jobs/17001/logs --method DELETE',
      'gh api repos/example/target/actions/jobs/9007199254740992/logs',
    ]) expect(isClassifiedGhReadCommand(command), command).toBe(false);
  });

  it('refuses malformed and semantically unsupported forms through the actual tracked scripts/gh without native fallthrough', () => {
    if (process.platform === 'win32') return;
    const root = tempRoot('opk-2507-gh-refusals-');
    const fakeNative = join(root, 'gh');
    symlinkSync(process.execPath, fakeNative);
    const nativeAudit = join(root, 'native-fallthrough');
    const fallbackSource = 'require("node:fs").writeFileSync(' + JSON.stringify(nativeAudit)
      + ', "unexpected native call"); process.exitCode=92;\n';
    for (const nativeCommand of ['pr', 'run', 'api']) {
      writeFileSync(join(root, nativeCommand), fallbackSource, 'utf8');
    }
    const env = {
      ...process.env,
      PATH: controlledPath(root),
      GH_REAL_BINARY: fakeNative,
      OPK_PROJECT_ID: '',
      GH_REPO: 'example/target',
      GH_HOST: 'github.com',
      GH_WRAPPER_ACTIVE: '',
      GH_WRAPPER_AUDIT: '',
      GH_WRAPPER_AUDIT_FILE: '',
    };
    const rejected: Array<{ args: string[]; fragments: string[] }> = [
      { args: ['pr', 'checks', '42'], fragments: ['--json', 'gh pr checks 42 --json ' + fullFields] },
      { args: [...checkArgs('42'), '--required'], fragments: ['--required', 'NON-EQUIVALENT', 'required-only filtering'] },
      { args: [...checkArgs('42'), '--watch'], fragments: ['--watch', 'NON-EQUIVALENT', 'polling'] },
      { args: ['pr', 'checks', '42', 'extra', '--json', fullFields], fragments: ['exactly one', 'PR ID'] },
      ...['1e2', '1.5', '0', '-1', '9007199254740992'].map((id) => ({
        args: checkArgs(id), fragments: ['PR ID', 'No runnable PR-checks command'],
      })),
      { args: ['pr', 'checks', '--json', fullFields], fragments: ['PR ID', 'No runnable PR-checks command'] },
      { args: ['run', 'view', '36730183562', '--log-failed', '--watch'], fragments: ['--watch', 'NON-EQUIVALENT', 'gh run view 36730183562 --log-failed'] },
      { args: ['run', 'view', '--log-failed'], fragments: ['RUN_ID', 'Do not invent'] },
      { args: ['run', 'view', 'not-a-run', '--log-failed'], fragments: ['RUN_ID', 'Do not invent'] },
    ];
    for (const item of rejected) {
      const outcome = runProcessSync({
        command: join(repoRoot, 'scripts', 'gh'),
        args: item.args,
        cwd: root,
        env,
      });
      expect(outcome.exitCode, item.args.join(' ')).not.toBe(0);
      expect(outcome.stdout).toBe('');
      expect(outcome.stderr).toContain('gh-wrapper: REST route failed');
      for (const fragment of item.fragments) {
        expect(outcome.stderr, item.args.join(' ')).toContain(fragment);
      }
    }
    expect(existsSync(nativeAudit)).toBe(false);
  });
});


describe('Issue #2658 gh syntax and provenance read parity', () => {
  it('rejects malformed high-level numbered reads and never permits GraphQL fallback', () => {
    const supported = [
      { args: ['issue', 'view', '42', '--json', 'body'], id: 'issue-view-body' },
      { args: ['pr', 'diff', '42', '--name-only'], id: 'pr-diff-name-only' },
      { args: ['pr', 'view', '42', '--json', PR_INFO_FROM_VIEW_JSON], id: 'pr-view' },
      { args: ['repo', 'view', '--json', 'nameWithOwner'], id: 'repo-view-name-with-owner' },
    ];
    for (const { args, id } of supported) {
      expect(classifyArgv(args).route?.id, args.join(' ')).toBe(id);
    }
    const rejected = [
      ...['1.5', '1e2', '0', '9007199254740992', 'invalid'].flatMap((id) => [
        ['issue', 'view', id, '--json', 'body'],
        ['pr', 'diff', id, '--name-only'],
      ]),
      ['issue', 'view', '42', 'extra', '--json', 'body'],
      ['pr', 'diff', '42', 'extra', '--name-only'],
      ['pr', 'diff', '42', '--name-only', '--json', 'body'],
      ['issue', 'view', '42', '--json', 'body,unsupported'],
      ['issue', 'view', '42', '--json', 'body', '--jq', '.title'],
      ['repo', 'view', '--json', 'nameWithOwner', '--jq', '.body'],
      ['repo', 'view', 'other/repo', '--json', 'nameWithOwner'],
      ['pr', 'view', '42', '--json', 'headRefName,isDraft,unsupported'],
      ['pr', 'view', '42', '43', '--json', PR_INFO_FROM_VIEW_JSON],
    ];
    for (const args of rejected) {
      const { parsed, route } = classifyArgv(args);
      expect(route, args.join(' ')).toBeNull();
      expect(isUnsupportedHighLevelRead(parsed), args.join(' ')).toBe(true);
    }
  });

  it('never coerces nondecimal pr-view references into unrelated PR numbers', () => {
    for (const ref of ['1e2', '1.5', '0', '9007199254740992', 'feature/issue-2658']) {
      const { parsed, route } = classifyArgv(['pr', 'view', ref, '--json', 'body']);
      expect(route, ref).toBeNull();
      expect(isUnsupportedHighLevelRead(parsed), ref).toBe(true);
    }
    expect(classifyArgv(['pr', 'view', '42', '--json', 'body']).route)
      .toMatchObject({ id: 'pr-view', prNumber: 42 });
    // The full-info shape has an incumbent branch-ref capability; preserve it
    // without interpreting exponent/fraction/unsafe-number strings as numbers.
    for (const ref of ['1e2', '1.5', '9007199254740992', 'feature/issue-2658']) {
      expect(classifyArgv(['pr', 'view', ref, '--json', PR_INFO_FROM_VIEW_JSON]).route)
        .toEqual({ id: 'pr-view', prRef: ref });
    }
  });

  it('keeps REST-direct review GET inventoried, POST non-read, and the Bash sed intercept absent', () => {
    const get = 'gh api repos/example/target/pulls/42/reviews';
    expect(classifyArgv(['api', 'repos/example/target/pulls/42/reviews']).route).toBeNull();
    expect(isClassifiedGhReadCommand(get)).toBe(true);
    expect(isClassifiedGhReadCommand(get + ' --method POST')).toBe(false);
    expect(isClassifiedGhReadCommand(get + ' --header X-Test:yes')).toBe(false);
    expect(isClassifiedGhReadCommand('gh api repos/example/target/issues/42')).toBe(false);
    expect(isClassifiedGhReadCommand('gh api graphql -f query=anything')).toBe(false);
    const entry = readFileSync(join(repoRoot, 'scripts', 'gh'), 'utf8');
    expect(entry).toContain('lib/gh-wrapper.mjs');
    expect(entry).not.toContain('Operator REST unblock: resolvePR');
    expect(entry).not.toMatch(/\bsed\s+-E\b/u);
  });

  it('rejects malicious numbered reads before native gh via the tracked Bash entrypoint', () => {
    if (process.platform === 'win32') return;
    const root = tempRoot('opk-2658-high-level-');
    const nativeBinary = join(root, 'gh');
    symlinkSync(process.execPath, nativeBinary);
    const env = {
      ...process.env,
      PATH: controlledPath(root),
      GH_REAL_BINARY: nativeBinary,
      OPK_PROJECT_ID: '',
      GH_REPO: 'example/target',
      GH_HOST: 'github.com',
      GH_WRAPPER_ACTIVE: '',
    };
    const rejected = [
      ['issue', 'view', '1.5', '--json', 'body'],
      ['issue', 'view', '42', '--json', 'unsupported'],
      ['pr', 'diff', '1e2', '--name-only'],
      ['pr', 'diff', '42', 'extra', '--name-only'],
      ['repo', 'view', '--json', 'unsupported'],
      ['pr', 'view', '42', '--json', 'headRefName,isDraft,bogus'],
      ['pr', 'view', '1e2', '--json', 'body'],
      ['pr', 'view', '1.5', '--json', 'body'],
      ['pr', 'view', '9007199254740992', '--json', 'body'],
    ];
    for (const args of rejected) {
      const observed = runProcessSync({
        command: join(repoRoot, 'scripts', 'gh'),
        args,
        cwd: root,
        env,
      });
      expect(observed.exitCode, args.join(' ')).not.toBe(0);
      expect(observed.stdout, args.join(' ')).toBe('');
      expect(observed.stderr, args.join(' ')).toContain('gh-wrapper: REST route failed');
    }
  });

  it('runs authorized REST-direct GET, method-specific native write and other API passthrough without a shim route', () => {
    if (process.platform === 'win32') return;
    const fixture = createTrackedGhRuntimeFixture();
    const endpoint = 'repos/' + REPOSITORY + '/pulls/' + PR_NUMBER + '/reviews';
    const env = {
      ...process.env,
      PATH: fixture.pathValue,
      GH_REAL_BINARY: fixture.nativeGh,
      GH_REPO: REPOSITORY,
      GH_HOST: 'github.com',
      OPK_PROJECT_ID: '',
      GH_WRAPPER_ACTIVE: '',
      GH_GOVERNOR_DISABLED: '1',
    };
    const calls = [
      ['api', endpoint],
      ['api', endpoint, '--method', 'POST'],
      ['api', 'repos/' + REPOSITORY + '/unknown-api-resource'],
    ];
    const statuses: number[] = [];
    for (const args of calls) {
      const observed = runProcessSync({
        command: join(repoRoot, 'scripts', 'gh'),
        args, cwd: fixture.checkout, env,
      });
      statuses.push(observed.exitCode ?? -1);
    }
    expect(statuses).toEqual([0, 0, 2]);
    const nativeCalls = parseNativeCalls(fixture.nativeCallsFile)
      .filter((call) => call.kind === 'api');
    expect(nativeCalls).toHaveLength(3);
    expect(nativeCalls.map((call) => call.args)).toEqual(calls.map((args) => args.slice(1)));
    for (const call of nativeCalls) expect(call.wrapperActive).toBe('1');
  });

  it('binds pack origin from its own git config and refuses a foreign-host origin', () => {
    const checkout = tempRoot('opk-2658-origin-source-');
    expect(commandResult('git', ['init', '--quiet', checkout], checkout).ok).toBe(true);
    expect(commandResult('git', ['-C', checkout, 'remote', 'add', 'origin',
      'git@github.com:Acme/Pack.git'], checkout).ok).toBe(true);
    expect(originSlugFromGitConfig(checkout)).toBe('Acme/Pack');
    expect(commandResult('git', ['-C', checkout, 'remote', 'set-url', 'origin',
      'https://github.com:443/Acme/Pack.git'], checkout).ok).toBe(true);
    expect(originSlugFromGitConfig(checkout)).toBe('Acme/Pack');
    expect(commandResult('git', ['-C', checkout, 'remote', 'set-url', 'origin',
      'ssh://git@github.com:22/Acme/Pack.git'], checkout).ok).toBe(true);
    expect(originSlugFromGitConfig(checkout)).toBe('Acme/Pack');
    expect(commandResult('git', ['-C', checkout, 'remote', 'set-url', 'origin',
      'git@other.example:Acme/Pack.git'], checkout).ok).toBe(true);
    expect(originSlugFromGitConfig(checkout)).toBeNull();
  });

  it('parses only GitHub origins with unchanged owner/repository case', () => {
    expect(parseRemoteSlug('git@github.com:Acme/Pack.git')).toBe('Acme/Pack');
    expect(parseRemoteSlug('https://github.com/Acme/Pack.git')).toBe('Acme/Pack');
    expect(parseRemoteSlug('ssh://git@github.com/Acme/Pack.git')).toBe('Acme/Pack');
    expect(parseRemoteSlug('https://github.com:443/Acme/Pack.git')).toBe('Acme/Pack');
    expect(parseRemoteSlug('ssh://git@github.com:22/Acme/Pack.git')).toBe('Acme/Pack');
    for (const remote of [
      'git@other.example:Acme/Pack.git',
      'https://github.com.evil.example/Acme/Pack',
      'https://github.com:444/Acme/Pack.git',
      'ssh://git@github.com:222/Acme/Pack.git',
      'https://github.com:443.evil.example/Acme/Pack.git',
      'https://other.example/Acme/Pack',
      'Acme/Pack',
      'https://github.com/Acme/../Pack.git',
    ]) expect(parseRemoteSlug(remote), remote).toBeNull();
    const skill = readFileSync(join(repoRoot, '.cursor', 'skills', 'merge-with-local-adoption', 'SKILL.md'), 'utf8');
    expect(skill).toContain("Bind the selected card's `repository` as `TARGET_REPOSITORY`");
    expect(skill).toContain('Bind `PACK_REPOSITORY` from the trusted `{PACK_ROOT}` checkout');
  });
});

describe('Issue #2589 merge-skill executable gh read coverage', () => {
  const skillPath = join(repoRoot, '.cursor', 'skills', 'merge-with-local-adoption', 'SKILL.md');
  const fields = 'name,state,bucket,link,startedAt,completedAt,workflow,description';
  const mergeWrite = 'gh pr merge 42 --repo example/target --merge --delete-branch --match-head-commit "$SAVED_HEAD"';

  function executableGhCommands(source: string): string[] {
    // Join continued shell commands before examining executable instructions.
    const joined = source.replace(/[ \t]*\\\r?\n[ \t]*/g, ' ');
    // Match commands also inside shell conditionals, substitutions and chains.
    const commands = [...joined.matchAll(/\bgh[ \t]+[^`\r\n;&|)]+/g)]
      // Exempt only the known Step 2 prose reference, never a shell instruction.
      .filter((match) => !(match[0].trim() === 'gh pr view'
        && joined.slice(0, match.index).endsWith('Resolve the concrete PR with `')))
      .map((match) => match[0].trim());
    return commands.map((command) =>
      command.replace(/\$TARGET_REPOSITORY\b/g, 'example/target').replace(/\bP\b/g, '42'));
  }

  function checkAllSkillReads(source: string): string[] {
    const commands = executableGhCommands(source);
    for (const command of commands) {
      if (command.startsWith('gh pr merge ')) {
        expect(command).toBe(mergeWrite); // Known Step 5 write, not an inventory read.
      } else {
        expect(commandTemplateToArgv(command), command).not.toBeNull();
        expect(isClassifiedGhReadCommand(command), command).toBe(true);
      }
    }
    return commands;
  }

  it('classifies every executable read across Steps 2/3/5 and rejects both stale forms', () => {
    const skill = readFileSync(skillPath, 'utf8');
    const commands = checkAllSkillReads(skill);
    const checks = 'gh pr checks 42 --repo example/target --json ' + fields;

    expect(commands).toEqual(expect.arrayContaining([
      'gh pr view 42 --repo example/target --json state,isDraft,headRefName,headRefOid,baseRefName,mergeable,mergeStateStatus',
      checks,
      'gh pr view 42 --repo example/target --json state,isDraft,mergeable,mergeStateStatus,headRefOid',
      'gh api repos/example/target/pulls/42/reviews',
      mergeWrite,
      'gh pr view 42 --repo example/target --json state,mergedAt,mergeCommit,headRefName,headRefOid,baseRefName',
    ]));
    expect(commands.length).toBeGreaterThanOrEqual(6);
    expect(classifyArgv(commandTemplateToArgv(checks)!).route?.id).toBe('pr-checks');

    for (const staleCommand of [
      'gh pr checks 42 --repo example/target',
      'gh pr view 42 --repo example/target --json state,isDraft,mergeable,mergeStateStatus,reviewDecision,statusCheckRollup,headRefOid',
    ]) {
      expect(isClassifiedGhReadCommand(staleCommand), staleCommand).toBe(false);
      expect(() => checkAllSkillReads(skill + '\n' + staleCommand)).toThrow();
    }
    for (const embeddedRead of [
      'if gh pr checks 42 --repo example/target; then :; fi',
      'result=$(gh pr checks 42 --repo example/target)',
      'gh pr view 42 --repo example/target --json state && gh release view 42 --repo example/target',
    ]) {
      expect(() => checkAllSkillReads(skill + '\n' + embeddedRead)).toThrow();
    }
    const bareView = 'gh pr view';
    expect(isClassifiedGhReadCommand(bareView)).toBe(false);
    expect(() => checkAllSkillReads(skill + '\n```bash\n' + bareView + '\n```')).toThrow();
  });
});
