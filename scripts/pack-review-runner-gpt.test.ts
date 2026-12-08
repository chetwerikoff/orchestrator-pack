import { createHash } from 'node:crypto';
import { parseArgs as parseSelectedGptReviewArgs } from './run-pack-review-gpt.ts';
import { buildGptReviewPrompt } from './lib/pack-pr-review-contract.ts';
import { arbiterOutstandingFindings } from './lib/pack-review-arbiter.ts';
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { readdirSync, realpathSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { runProcessSync } from './kernel/subprocess.js';
import {
  PACK_GPT_REVIEW_RESULT_SCHEMA,
  parsePackGptReviewArgs,
  runPackGptReviewCommand,
} from './pack-gpt-review.js';
import { classifyExecuteIssueManagerRecord } from './lib/execute-issue-manager-boundary.js';
import {
  applyCliTargetProject,
  bindReviewerProjectSelection,
  isRetryablePackReviewZeroSendCollision,
  parseArgs,
  reconcileStalePackReviewRuns,
  frozenSavedGptSourceIdentity,
  maybeAdmitPackReviewBodyAmendment,
  observeGptPackReviewAttempt,
  resolveCurrentPrHead,
  resolvePackReviewReconcileRepository,
  startPackReview,
} from './pack-review-runner.js';
import type { CarryoverReplayResult } from './pack-review-carryover.js';
import {
  PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
  PACK_REVIEW_TIERED_SOURCE_ACCOUNTING_VERSION,
  PACK_REVIEW_TWO_SOURCE_ACCOUNTING_VERSION,
  selectPackReviewGptSourceCardinality,
  PACK_REVIEW_DISTINCT_HEAD_CAP_MAP_VERSION,
  commitPackReviewTerminal,
  initializePackReviewAuthority,
  observePackReviewHead,
  stableJson,
  readPackReviewAuthority,
  reconcilePackReviewTier,
} from './pack-review-state.js';
import { classifyPackReviewPayload, packReviewDeliveryNeedsResume, restorePackReviewAuthoritativeRequiredStatus } from './lib/pack-review-delivery.js';
import {
  appendPackReviewKnownNotFixing,
  createPackReviewRun,
  derivePackReviewNoJudgmentBudgetOutcome,
  getPackReviewRun,
  listPackReviewRuns,
  setPackReviewRunTerminal,
  terminalizePackReviewStaleRun,
  updatePackReviewRun,
  type PackReviewRunRecord,
  type PackReviewGptRoundRecord,
} from './lib/pack-review-run-store.js';
import { acquireReviewStartClaim, bindReviewStartClaimToVisibleRun, testReviewStartClaimOwnership } from './lib/review-start-claim-store.js';
import type { StateLightTurnObservationRecord } from './chatgpt-browser-turn/state-light-turn-observation.js';
import { PACK_REVIEW_BOUND_REVIEWER_ENV } from './lib/resolve-pack-reviewer.js';
import { captureBoundIssueSnapshot, computeBoundIssueSnapshotHash } from './lib/reverify-bound-issue-snapshot.js';
import {
  formatPackGptSourceCommentEnvelope,
  type PackGptSourceIdentity,
} from './lib/pack-gpt-source-comment-contract.js';
import {
  resolvePackGptSourceComment,
  type PackGptSourceCommentTransport,
  type PackGptSourceGithubComment,
} from './lib/pack-gpt-source-comment.js';
import type {
  GithubReviewSummary,
  GithubReviewTransport,
} from './lib/github-review-reconciliation.js';
import { reconcileGithubCommentReview } from './lib/github-review-reconciliation.js';

const repoRoot = path.join(path.dirname(new URL(import.meta.url).pathname), '..');
const HEAD_A = 'a'.repeat(40);
const HEAD_B = 'b'.repeat(40);
const tempRoots: string[] = [];
const originalEnv = { ...process.env };

describe('Issue #2815 single canonical REVIEW POST election', () => {
  it('executes the documented recipe with review failure and successful wake without masking exit', () => {
    const root = tempRoot('opk-review-recipe-exit-');
    const recipe = readFileSync(path.join(repoRoot, 'docs/orchestration-runbook.md'), 'utf8')
      .split('\n').find((line) => line.startsWith('orca terminal create --worktree path:<owned-worktree>'))!;
    const command = recipe.match(/--command "(.*)"$/)![1]!
      .replaceAll('\\$', '$').replaceAll('\\"', '"')
      .replaceAll('<PACK_ROOT>', repoRoot).replaceAll('<PROJECT_ID>', 'fixture')
      .replaceAll('<PR_NUMBER>', '2825').replaceAll('<review-log>', path.join(root, 'review.log'))
      .replaceAll('<caller-pane>', 'fixture-caller');
    const result = runProcessSync({ command: 'bash', args: ['-c',
      `npm() { return 7; }; orca() { return 0; }; ${command}`], inheritParentEnv: false });
    expect(result.exitCode, result.stderr).toBe(7);
  });

  it.each(['before-post', 'after-accepted', 'definitely-rejected', 'empty-lookup', 'failed-lookup'] as const)(
    'concurrent deliveries elect one POST and the loser reads the same id: %s', async (mode) => {
      const storeRoot = tempRoot('opk-single-review-post-');
      harnessEnv(storeRoot, path.join(storeRoot, 'capture.json'));
      const options = { projectId: 'orchestrator-pack', storeRoot };
      const run = createPackReviewRun({ ...options, prNumber: 2825, headSha: HEAD_A,
        linkedSessionId: '', startReason: 'fixture', surface: 'fixture',
        trustedPackRoot: repoRoot, sourceRepoRoot: repoRoot,
        canonicalRepository: 'chetwerikoff/orchestrator-pack' }).run;
      const body = `## Pack review — clean\nRun: \`${run.id}\`\nHead: \`${HEAD_A}\``;
      if (mode === 'definitely-rejected') updatePackReviewRun(run.id, {
        githubReviewReconciliation: { schemaVersion: 1, event: 'COMMENT', phase: 'prepared',
          actorLogin: 'fixture', commentBody: body, ...{ postOutcome: 'definitely_rejected' as const },
          pendingDismissalReviewIds: [], dismissedReviewIds: [],
          preparedAtUtc: new Date().toISOString(), updatedAtUtc: new Date().toISOString() },
      }, options);
      let releaseSecondActor!: () => void;
      const secondActorGate = new Promise<void>((resolve) => { releaseSecondActor = resolve; });
      let postEntered!: () => void;
      const posting = new Promise<void>((resolve) => { postEntered = resolve; });
      let releasePost!: () => void;
      const postGate = new Promise<void>((resolve) => { releasePost = resolve; });
      let lookupEntered!: () => void;
      const lookup = new Promise<void>((resolve) => { lookupEntered = resolve; });
      let published!: () => void;
      const accepted = new Promise<void>((resolve) => { published = resolve; });
      let ownerFinished!: () => void;
      const ownerComplete = new Promise<void>((resolve) => { ownerFinished = resolve; });
      const reviews: GithubReviewSummary[] = [];
      let actors = 0;
      const transport: GithubReviewTransport = {
        resolveActorLogin: async () => { if (++actors === 2) await secondActorGate; return 'fixture'; },
        listReviews: async () => {
          lookupEntered();
          if ((mode === 'empty-lookup' || mode === 'failed-lookup') && reviews.length === 0) {
            // Capture an immediately empty response, then let the winner finish
            // before the losing caller's async lookup continuation resumes.
            const empty: GithubReviewSummary[] = [];
            await ownerComplete;
            if (mode === 'failed-lookup') throw new Error('lookup failed after winner completed');
            return empty;
          }
          await accepted; return reviews;
        },
        postReview: vi.fn(async (input) => {
          postEntered(); await postGate;
          const review = { id: 282501, url: 'https://github.com/fixture/repo/pull/2825#pullrequestreview-282501' };
          reviews.push({ ...review, state: 'COMMENTED', userLogin: 'fixture',
            submittedAt: new Date().toISOString(), body: input.body, commitId: input.commitId });
          published(); return review;
        }),
        dismissReview: async () => undefined,
      };
      const invoke = () => reconcileGithubCommentReview({ ...options, run, body, transport });
      const original = invoke();
      const follower = invoke();
      await posting;
      if (mode === 'after-accepted') {
        releasePost(); await original; releaseSecondActor();
      } else {
        releaseSecondActor(); await lookup; releasePost();
        if (mode === 'empty-lookup' || mode === 'failed-lookup') {
          await original;
          expect(getPackReviewRun(run.id, options)?.githubReviewReconciliation)
            .toMatchObject({ phase: 'complete', commentReviewId: 282501 });
          ownerFinished();
        }
      }
      const results = await Promise.all([original, follower]);
      expect(transport.postReview).toHaveBeenCalledTimes(1);
      expect(results.map((result) => result.id)).toEqual([282501, 282501]);
      expect(getPackReviewRun(run.id, options)?.githubReviewReconciliation)
        .toMatchObject({ phase: 'complete', postOutcome: 'accepted', commentReviewId: 282501 });
    },
  );
});

function tempRoot(prefix: string): string {
  const root = mkdtempSync(path.join(tmpdir(), prefix));
  tempRoots.push(root);
  return root;
}

function harnessEnv(storeRoot: string, capture: string): void {
  process.env.OPK_VITEST_HARNESS = '1';
  process.env.PACK_REVIEWER = 'gpt';
  process.env.PACK_REVIEW_BOUND_REVIEWER = 'gpt';
  process.env.PACK_REVIEW_GITHUB_REVIEW_CAPTURE_FILE = capture;
  process.env.OPK_BASE_DIR = path.join(storeRoot, 'ao-base');
  process.env.OPK_REVIEW_CLAIM_DIR = path.join(
    storeRoot,
    'ao-base',
    'projects',
    'orchestrator-pack',
    'review-start-claims',
  );
}

/** Serialize the exact pre-#2960 cycle shape in the isolated test store. */
function historicalGptCycle(storeRoot: string, prNumber: number, tier: 'T1' | 'T2' | 'T3', headSha = HEAD_A) {
  const options = { storeRoot };
  if (readPackReviewAuthority(prNumber, options)) return;
  const authority = initializePackReviewAuthority({
    prNumber, headSha, tier, capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION, options,
  });
  delete authority.cycle!.gptSourceAccountingVersion;
  writeFileSync(path.join(storeRoot, 'authority', `pr-${prNumber}.json`), JSON.stringify(authority));
}

/** Prepare original GitHub comments and their immutable terminal evidence
 * together, before the fixture first persists any completed source slot. */
async function credentialFixtureCompleteSources(
  run: { id: string; targetSha: string; reviewRound: PackReviewGptRoundRecord },
  prNumber: number,
  sourceReply = 'NO_FINDINGS',
): Promise<{ reviewRound: PackReviewGptRoundRecord; transport: PackGptSourceCommentTransport }> {
  const { id: runId, reviewRound } = run;
  const repository = 'chetwerikoff/orchestrator-pack';
  const timestamp = new Date().toISOString();
  const complete = reviewRound.sourceSlots.filter((slot) =>
    slot.lifecycle === 'terminal' &&
    (slot.terminalClass === 'complete_clean' || slot.terminalClass === 'complete_findings') &&
    Boolean(slot.invocationId));
  const comments: PackGptSourceGithubComment[] = complete.map((slot, index) => {
    const id = prNumber * 1000 + index + 1;
    const identity: PackGptSourceIdentity = {
      repository, prNumber, headSha: run.targetSha, runId,
      slotId: slot.slotId, invocationId: slot.invocationId!,
    };
    return {
      id, body: formatPackGptSourceCommentEnvelope(identity, sourceReply),
      actorLogin: 'browser-gpt-bot',
      createdAt: timestamp, updatedAt: timestamp,
      url: 'https://github.com/' + repository + '/pull/' + prNumber + '#issuecomment-' + id,
      issueUrl: 'https://api.github.com/repos/' + repository + '/issues/' + prNumber,
    };
  });
  const transport: PackGptSourceCommentTransport = {
    resolveActorLogin: async () => 'browser-gpt-bot',
    listComments: async () => [...comments],
    getComment: async (id) => {
      const comment = comments.find((entry) => entry.id === id);
      if (!comment) throw new Error('unavailable synthetic original source comment');
      return comment;
    },
  };
  const sourceSlots = await Promise.all(reviewRound.sourceSlots.map(async (slot) => {
    if (!complete.some((item) => item.slotId === slot.slotId)) return slot;
    const identity: PackGptSourceIdentity = {
      repository, prNumber, headSha: run.targetSha, runId,
      slotId: slot.slotId, invocationId: slot.invocationId!,
    };
    const witnessed = await resolvePackGptSourceComment({ identity, transport });
    if (witnessed.kind !== 'credentialed') throw new Error('synthetic original comment is not credentialed');
    return {
      ...slot,
      terminalClass: witnessed.payload.verdict === 'clean' ? 'complete_clean' : 'complete_findings',
      terminalResult: {
        ...slot.terminalResult,
        source_comment_authority: 'credentialed_github',
        source_comment_receipt: witnessed.receipt,
      },
      payload: witnessed.payload,
    };
  }));
  return { reviewRound: { ...reviewRound, sourceSlots }, transport };
}
function selectProjectCard(storeRoot: string): void {
  const configHome = path.join(storeRoot, 'config');
  const projects = path.join(configHome, 'orchestrator-pack', 'projects');
  mkdirSync(projects, { recursive: true });
  writeFileSync(path.join(projects, 'orchestrator-pack.json'), JSON.stringify({
    projectId: 'orchestrator-pack',
    repository: 'chetwerikoff/orchestrator-pack',
    primaryRoot: repoRoot,
    defaultBranch: 'main',
    orcaWorkspacePattern: 'orca/workspaces/orchestrator-pack/',
    orchestratorTitlePattern: 'orchestrator-pack',
    browserGpt: { projectUrl: 'https://chatgpt.com/g/orchestrator-pack/project' },
  }), 'utf8');
  process.env.HOME = storeRoot;
  process.env.XDG_CONFIG_HOME = configHome;
  process.env.OPK_PROJECT_ID = 'orchestrator-pack';
}

function ownedFixtureReviewStartClaim(storeRoot: string, prNumber: number, headSha: string) {
  const claim = acquireReviewStartClaim({
    projectId: 'orchestrator-pack', prNumber, headSha,
    surface: 'fixture-owned-continuation', startReason: 'fixture-restart',
    reviewRuns: listPackReviewRuns({ projectId: 'orchestrator-pack', storeRoot }),
  });
  expect(claim.acquired, JSON.stringify(claim)).toBe(true);
  expect(testReviewStartClaimOwnership(claim)).toBe(true);
  return claim;
}

function cleanTerminalPayload(): string {
  return JSON.stringify({ verdict: 'clean', findingCount: 0, findings: [] });
}

function successfulCleanReviewPayload(invocationId: string): string {
  return terminalTurnPayload({
    state: 'ok',
    cause: 'completed_page_only',
    sendCount: 1,
    invocationId,
  }) + String.fromCharCode(10) + cleanTerminalPayload();
}

function terminalTurnPayload(input: {
  state: string;
  cause: string;
  sendCount?: number;
  invocationId?: string;
}): string {
  return JSON.stringify({
    schema: 'turn-result/v1',
    state: input.state,
    scope: input.state === 'profile_busy' ? 'profile' : 'invocation',
    cause: input.cause,
    invocation_id: input.invocationId ?? `inv-${input.state}`,
    send_count: input.sendCount ?? 0,
  });
}

function harvestTerminalPayload(
  invocationId: string,
  harvestClass: 'harvest_failed' | 'no_reply' | 'forbidden_verdict_envelope' = 'harvest_failed',
): string {
  const evidenceRoot = `/fixture/gpt-evidence/${invocationId}`;
  return JSON.stringify({
    schema: 'turn-result/v1',
    state: harvestClass === 'no_reply' ? 'no_reply' : 'ok',
    scope: 'invocation',
    cause: harvestClass === 'no_reply' ? 'no_reply' : 'completed_page_only',
    invocation_id: invocationId,
    send_count: 1,
    review_harvest_class: harvestClass,
    review_evidence: {
      adapterPromptPath: `${evidenceRoot}/adapter-prompt.txt`,
      terminalReplyPath: `${evidenceRoot}/terminal-reply.txt`,
      mappingErrorPath: `${evidenceRoot}/mapping-error.txt`,
      adapterStdoutPath: `${evidenceRoot}/adapter-stdout.json`,
    },
  });
}

function findingsPayload(title: string, severity = 'blocking'): string {
  return terminalTurnPayload({
    state: 'ok',
    cause: 'completed_page_only',
    sendCount: 1,
    invocationId: `inv-${title}`,
  }) + String.fromCharCode(10) + JSON.stringify({
    verdict: 'findings',
    findingCount: 1,
    findings: [{ title, body: 'body-' + title, severity }],
  });
}

function mergeCompositeReplay(): CarryoverReplayResult {
  const sourceHeadSha = 'c'.repeat(40);
  const mainSha = 'd'.repeat(40);
  const mergeBaseSha = 'e'.repeat(40);
  const bundle = {
    schema: 'merge-resolution-bundle/v2' as const,
    helperVersion: 'pack-review-carryover/v2' as const,
    sourceHeadSha,
    mainSha,
    targetHeadSha: HEAD_A,
    mergeBaseSha,
    orderedParentShas: [sourceHeadSha, mainSha] as [string, string],
    gitVersion: 'fixture',
    replayConfigDigest: 'fixture-config',
    replayDigest: 'fixture-replay',
    conflictCount: 1,
    conflicts: [],
    framedBytesBase64: '',
    bundleDigest: 'fixture-bundle',
  };
  return {
    kind: 'merge_composite',
    sourceHeadSha,
    mainSha,
    targetHeadSha: HEAD_A,
    mergeBaseSha,
    replayTreeSha: 'f'.repeat(40),
    replayDigest: 'fixture-replay',
    bundle,
  };
}

function canonicalCommandRunner(storeRoot: string, overrides: Record<string, unknown> = {}) {
  return (input: Parameters<typeof startPackReview>[0]) => startPackReview({
    ...input,
    projectId: 'orchestrator-pack',
    storeRoot,
    sourceRepoRoot: repoRoot,
    fixtureCurrentPrHeadSha: HEAD_A,
    fixtureRequiredCiPolicy: {
      contexts: ['verify orchestrator-pack structure', 'pr scope guard', 'orchestrator-pack/pack-review'],
      checks: [],
    },
    fixtureRequiredCiChecks: [
      { name: 'verify orchestrator-pack structure', state: 'SUCCESS' },
      { name: 'pr scope guard', state: 'SUCCESS' },
      { name: 'orchestrator-pack/pack-review', state: 'PENDING' },
    ],
    fixtureRequiredCiHeadAfterGate: HEAD_A,
    fixturePrState: 'OPEN',
    fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
    fixturePostReviewHeadSha: HEAD_A,
    fixtureReviewStdout: cleanTerminalPayload(),
    fixtureReviewerLayerOverrides: { Process: 'codex', User: 'claude' },
    fixtureEmulateWin32Selector: true,
    ...overrides,
  });
}

function engagementCount(pathValue: string): number {
  if (!existsSync(pathValue)) return 0;
  return readFileSync(pathValue, 'utf8').trim().split('\n').filter(Boolean).length;
}

function writeClosedPrGhFixture(binRoot: string): void {
  if (process.platform === 'win32') {
    writeFileSync(path.join(binRoot, 'gh.cmd'), [
      '@echo off',
      'if "%1"=="repo" (',
      '  echo chetwerikoff/orchestrator-pack',
      '  exit /b 0',
      ')',
      'if "%1"=="pr" (',
      `  echo ${HEAD_A} CLOSED`,
      '  exit /b 0',
      ')',
      'exit /b 2',
      '',
    ].join('\r\n'), 'utf8');
    return;
  }

  const fixture = path.join(binRoot, 'gh');
  writeFileSync(fixture, [
    '#!/usr/bin/env node',
    "const args = process.argv.slice(2);",
    "if (args[0] === 'repo' && args[1] === 'view') {",
    "  process.stdout.write('chetwerikoff/orchestrator-pack\\n');",
    "} else if (args[0] === 'pr' && args[1] === 'view') {",
    `  process.stdout.write('${HEAD_A} CLOSED\\n');`,
    "} else if (args[0] === 'api' && /\\/pulls\\/\\d+$/.test(args[1] ?? '')) {",
    `  process.stdout.write(JSON.stringify({ number: 1111, state: 'closed', body: 'Closes #2346', head: { sha: '${HEAD_A}' }, base: { ref: 'main' } }));`,
    '} else {',
    '  process.exitCode = 2;',
    '}',
    '',
  ].join('\n'), 'utf8');
  chmodSync(fixture, 0o755);
}

function writeSuccessfulGhFixture(binRoot: string): void {
  if (process.platform === 'win32') {
    writeFileSync(path.join(binRoot, 'gh.cmd'), '@echo off\r\nexit /b 0\r\n', 'utf8');
    return;
  }
  const fixture = path.join(binRoot, 'gh');
  writeFileSync(fixture, '#!/usr/bin/env node\nprocess.exitCode = 0;\n', 'utf8');
  chmodSync(fixture, 0o755);
}

afterEach(() => {
  vi.useRealTimers();
  process.env = { ...originalEnv };
  for (const root of tempRoots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('pack-review current-head REST read', () => {
  function processResult(stdout: string) {
    return {
      outcome: 'exit' as const,
      ok: true,
      exitCode: 0,
      signal: null,
      stdout,
      stderr: '',
      timedOut: false,
      cancelled: false,
    };
  }

  it('requests inventory-routable JSON without jq and parses the open head', async () => {
    const invocations: Array<{ command: string; args?: readonly string[] }> = [];
    const head = await resolveCurrentPrHead(repoRoot, 'chetwerikoff/orchestrator-pack', 1517, async (options) => {
      invocations.push({ command: options.command, args: options.args });
      return processResult(JSON.stringify({ headRefOid: HEAD_A, state: 'OPEN' }));
    });

    expect(head).toBe(HEAD_A);
    expect(invocations).toEqual([{
      command: path.join(repoRoot, 'scripts', 'gh'),
      args: ['api', 'repos/chetwerikoff/orchestrator-pack/pulls/1517'],
    }]);
  });

  it('preserves malformed-head and non-open PR failures', async () => {
    await expect(resolveCurrentPrHead(repoRoot, 'chetwerikoff/orchestrator-pack', 1517, async () => (
      processResult(JSON.stringify({ headRefOid: 'short', state: 'OPEN' }))
    ))).rejects.toThrow('PR #1517 returned invalid head SHA');

    await expect(resolveCurrentPrHead(repoRoot, 'chetwerikoff/orchestrator-pack', 1517, async () => (
      processResult(JSON.stringify({ headRefOid: HEAD_A, state: 'CLOSED' }))
    ))).rejects.toThrow('PR #1517 is not open');

    await expect(resolveCurrentPrHead(repoRoot, 'chetwerikoff/orchestrator-pack', 1517, async () => (
      processResult('not-json')
    ))).rejects.toThrow('PR #1517 returned invalid JSON');
  });
});


describe('Issue #1417 direct-CLI operator-only pack-review start', () => {
  const issueBody = [
    '```complexity-tier',
    'tier: T1',
    'advisory-prior: T1',
    '```',
  ].join('\n');
  const snapshot = computeBoundIssueSnapshotHash(issueBody);

  function directOperatorStart(
    storeRoot: string,
    stdinOverrides: Record<string, unknown> = {},
  ) {
    const commandRoot = tempRoot('opk-1417-gh-bin-');
    writeSuccessfulGhFixture(commandRoot);
    const explicitCapture = path.join(storeRoot, 'explicit-github-review.json');
    const childEnv = {
      ...process.env,
      OPK_VITEST_HARNESS: '1',
      PACK_REVIEWER: 'codex',
      PACK_REVIEW_BOUND_REVIEWER: 'codex',
      PACK_REVIEW_GITHUB_REVIEW_CAPTURE_FILE: explicitCapture,
      PATH: `${commandRoot}${path.delimiter}${process.env.PATH ?? ''}`,
    };
    return runProcessSync({
      command: process.execPath,
      args: [
        '--experimental-strip-types',
        path.join(repoRoot, 'scripts', 'pack-review-runner.ts'),
        'start',
        '--pr-number', '1341',
        '--head-sha', HEAD_A,
        '--operator-repository', 'chetwerikoff/orchestrator-pack',
        '--operator-issue-number', '1341',
        '--operator-bound-snapshot', snapshot,
        '--operator-reason', 'direct operator recovery for the exact blocked review',
      ],
      cwd: repoRoot,
      encoding: 'utf8',
      env: childEnv,
      input: JSON.stringify({
        projectId: 'orchestrator-pack',
        storeRoot,
        sourceRepoRoot: repoRoot,
        fixtureCurrentPrHeadSha: HEAD_A,
        fixturePrState: 'OPEN',
        fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
        fixturePostReviewHeadSha: HEAD_A,
        fixtureIssueTitle: "Independent operator Issue", fixtureIssueBody: issueBody,
        fixtureIssueNumber: 1341,
        fixtureReviewStdout: cleanTerminalPayload(),
        fixtureReviewExitCode: 0,
        fixtureGithubReviewId: 1417,
        ...stdinOverrides,
      }),
    });
  }

  it('rejects a programmatic operator tuple before run creation', async () => {
    const storeRoot = tempRoot('opk-1417-programmatic-operator-');
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);
    process.env.PACK_REVIEWER = 'codex';
    process.env.PACK_REVIEW_BOUND_REVIEWER = 'codex';

    const forged = {
      projectId: 'orchestrator-pack',
      storeRoot,
      sourceRepoRoot: repoRoot,
      prNumber: 1341,
      headSha: HEAD_A,
      operatorRepository: 'chetwerikoff/orchestrator-pack',
      operatorIssueNumber: 1341,
      operatorBoundSnapshot: snapshot,
      operatorReason: 'forged programmatic operator start',
      fixtureCurrentPrHeadSha: HEAD_A,
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
      fixtureIssueTitle: "Independent operator Issue", fixtureIssueBody: issueBody,
      fixtureIssueNumber: 1341,
      fixtureReviewStdout: cleanTerminalPayload(),
    } as unknown as Parameters<typeof startPackReview>[0];

    await expect(startPackReview(forged)).rejects.toThrow(
      'operator pack-review start inputs are accepted only from direct CLI arguments',
    );
    expect(listPackReviewRuns({ projectId: 'orchestrator-pack', storeRoot })).toEqual([]);
  });

  it('rejects an operator tuple supplied through stdin', () => {
    const storeRoot = tempRoot('opk-1417-stdin-operator-');
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);
    process.env.PACK_REVIEWER = 'codex';
    process.env.PACK_REVIEW_BOUND_REVIEWER = 'codex';
    const result = runProcessSync({
      command: process.execPath,
      args: [
        '--experimental-strip-types',
        path.join(repoRoot, 'scripts', 'pack-review-runner.ts'),
        'start',
      ],
      cwd: repoRoot,
      encoding: 'utf8',
      env: process.env,
      input: JSON.stringify({
        projectId: 'orchestrator-pack',
        storeRoot,
        sourceRepoRoot: repoRoot,
        prNumber: 1341,
        headSha: HEAD_A,
        operatorRepository: 'chetwerikoff/orchestrator-pack',
        operatorIssueNumber: 1341,
        operatorBoundSnapshot: snapshot,
        operatorReason: 'stdin operator start',
      }),
    });

    expect(result.exitCode).toBe(1);
    expect(result.stderr).toContain('operator pack-review start inputs are accepted only from direct CLI arguments');
    expect(listPackReviewRuns({ projectId: 'orchestrator-pack', storeRoot })).toEqual([]);
  });

  it('keeps an active same-head run deduped even for direct-CLI explicit review', () => {
    const storeRoot = tempRoot('opk-1417-explicit-active-');
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);
    process.env.PACK_REVIEWER = 'codex';
    process.env.PACK_REVIEW_BOUND_REVIEWER = 'codex';
    const created = createPackReviewRun({
      projectId: 'orchestrator-pack',
      storeRoot,
      prNumber: 1341,
      headSha: HEAD_A,
      linkedSessionId: 'original-session',
      startReason: 'original reason',
      surface: 'original surface',
      trustedPackRoot: repoRoot,
      sourceRepoRoot: repoRoot,
      canonicalRepository: 'chetwerikoff/orchestrator-pack',
    });

    const explicit = directOperatorStart(storeRoot);
    expect(explicit.exitCode).toBe(0);
    const result = JSON.parse(explicit.stdout.trim().split(/\r?\n/).filter(Boolean).at(-1)!) as Record<string, unknown>;
    expect(result).toMatchObject({ ok: true, created: false, reused: true, reason: 'active_run_exists' });
    const stored = getPackReviewRun(created.run.id, { projectId: 'orchestrator-pack', storeRoot });
    expect(stored?.startReason).toBe('original reason');
    expect(stored?.surface).toBe('original surface');
    expect(stored?.linkedSessionId).toBe('original-session');
    expect(listPackReviewRuns({ projectId: 'orchestrator-pack', storeRoot })).toHaveLength(1);
  });

  it('requires an explicit PR number when no operator target is supplied', async () => {
    const storeRoot = tempRoot('opk-1341-no-pr-');
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);
    await expect(startPackReview({
      projectId: 'orchestrator-pack',
      storeRoot,
      sourceRepoRoot: repoRoot,
      headSha: HEAD_A,
      fixtureCurrentPrHeadSha: HEAD_A,
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
    })).rejects.toThrow('pack review start requires --pr-number <n>');
    expect(listPackReviewRuns({ projectId: 'orchestrator-pack', storeRoot })).toEqual([]);
  });
});

describe('GPT zero-send collision retry tuples (Issue #1276 AC20)', () => {
  const failedTurn = (state: string, cause: string, sendCount: number) => ({
    outcome: 'exit' as const,
    ok: false,
    exitCode: 13,
    signal: null,
    stdout: JSON.stringify({
      schema: 'turn-result/v1',
      state,
      scope: state === 'profile_busy' ? 'profile' : 'invocation',
      cause,
      invocation_id: 'collision-test',
      send_count: sendCount,
    }),
    stderr: '',
    timedOut: false,
    cancelled: false,
  });

  it('retries canonical profile and composer zero-send collisions only', () => {
    expect(isRetryablePackReviewZeroSendCollision(
      failedTurn('profile_busy', 'profile_busy', 0),
    )).toBe(true);
    expect(isRetryablePackReviewZeroSendCollision(
      failedTurn('ui_contract_mismatch', 'composer_unavailable', 0),
    )).toBe(true);
    expect(isRetryablePackReviewZeroSendCollision(
      failedTurn('profile_busy', 'profile_busy', 1),
    )).toBe(false);
    expect(isRetryablePackReviewZeroSendCollision(
      failedTurn('ui_contract_mismatch', 'composer_unavailable', 1),
    )).toBe(false);
  });

  it('never retries a collision tuple contradicted by attempted-send evidence', () => {
    const result = failedTurn('profile_busy', 'profile_busy', 0);
    result.stdout = JSON.stringify({ ...JSON.parse(result.stdout), send_attempted: true });
    expect(isRetryablePackReviewZeroSendCollision(result, 'collision-test')).toBe(false);
  });
});

describe('GPT stale-head guard (Issue #1031 AC10)', () => {
  it('rejects a GPT payload when PR head advanced before publication', async () => {
    const storeRoot = tempRoot('opk-gpt-stale-head-');
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);

    const result = await startPackReview({
      projectId: 'orchestrator-pack',
      storeRoot,
      sourceRepoRoot: repoRoot,
      prNumber: 1031,
      headSha: HEAD_A,
      fixturePostReviewHeadSha: HEAD_B,
      claimMode: 'preacquired',
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
      fixtureReviewStdout: cleanTerminalPayload(),
    });

    expect(result.ok).toBe(false);
    expect(String(result.reason)).toContain('head changed after reviewer returned');
    expect(() => readFileSync(capture, 'utf8')).toThrow();
  });

  it('runs stale-head guard when User layer selects gpt but Process still has codex', async () => {
    const storeRoot = tempRoot('opk-gpt-stale-user-layer-');
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);
    process.env.PACK_REVIEWER = 'codex';
    delete process.env.PACK_REVIEW_BOUND_REVIEWER; // exercise the legacy Win32 User/Process selector

    const result = await startPackReview({
      projectId: 'orchestrator-pack',
      storeRoot,
      sourceRepoRoot: repoRoot,
      prNumber: 1031,
      headSha: HEAD_A,
      fixturePostReviewHeadSha: HEAD_B,
      claimMode: 'preacquired',
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
      fixtureReviewStdout: cleanTerminalPayload(),
      fixtureReviewerLayerOverrides: { Process: 'codex', User: 'gpt' },
      fixtureEmulateWin32Selector: true,
    });

    expect(result.ok).toBe(false);
    expect(String(result.reason)).toContain('head changed after reviewer returned');
    expect(() => readFileSync(capture, 'utf8')).toThrow();
  });

  it('publishes GPT clean payload through the common runner path when head is unchanged', async () => {
    const storeRoot = tempRoot('opk-gpt-clean-');
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);

    const result = await startPackReview({
      projectId: 'orchestrator-pack',
      storeRoot,
      sourceRepoRoot: repoRoot,
      prNumber: 1031,
      headSha: HEAD_A,
      fixturePostReviewHeadSha: HEAD_A,
      claimMode: 'preacquired',
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
      fixtureReviewStdout: cleanTerminalPayload(),
    });

    expect(result.ok).toBe(true);
    const posted = JSON.parse(readFileSync(capture, 'utf8')) as { event: string };
    expect(posted.event).toBe('COMMENT');
  });
});

describe('GPT failure matrix (Issue #1031 AC5)', () => {
  const failureCases = [
    { name: 'malformed stdout', stdout: 'not-json-at-all', exitCode: 0 },
    { name: 'nonzero reviewer exit', stdout: '', exitCode: 1 },
    { name: 'reviewer timeout', timedOut: true as const },
    { name: 'stale head after review', postHead: HEAD_B, stdout: cleanTerminalPayload(), exitCode: 0 },
  ];

  for (const failureCase of failureCases) {
    it(`fails closed for ${failureCase.name} without Codex failover`, async () => {
      const storeRoot = tempRoot(`opk-gpt-fail-${failureCase.name}-`);
      const capture = path.join(storeRoot, 'github-review.json');
      const invocationLog = path.join(storeRoot, 'invocations.jsonl');
      harnessEnv(storeRoot, capture);
      process.env.PACK_REVIEW_RUNNER_INVOCATION_LOG = invocationLog;
      const statusRequests: Array<{ state: string }> = [];

      const result = await startPackReview({
        projectId: 'orchestrator-pack',
        storeRoot,
        sourceRepoRoot: repoRoot,
        prNumber: 1031,
        headSha: HEAD_A,
        fixturePostReviewHeadSha: failureCase.postHead ?? HEAD_A,
        claimMode: 'preacquired',
        fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
        fixtureReviewStdout: failureCase.timedOut ? undefined : failureCase.stdout,
        fixtureReviewExitCode: failureCase.exitCode,
        fixtureReviewTimedOut: failureCase.timedOut,
        fixtureRequiredStatusWriter: async (request) => {
          statusRequests.push(request);
          if (request.state === 'error') {
            expect(listPackReviewRuns({ projectId: 'orchestrator-pack', storeRoot })[0]?.status).toMatch(/failed|timed_out/);
          }
        },
      });

      expect(result.ok).toBe(false);
      expect(statusRequests.map((request) => request.state)).toEqual(['pending', 'error']);
      expect(process.env.PACK_REVIEWER).toBe('gpt');
      expect(() => readFileSync(capture, 'utf8')).toThrow();
      expect(process.env.PACK_REVIEWER).toBe('gpt');

      const lines = readFileSync(invocationLog, 'utf8').trim().split('\n').filter(Boolean);
      expect(lines.length).toBeGreaterThan(0);
      for (const line of lines) {
        const entry = JSON.parse(line) as { reviewer?: string; args?: string[] };
        expect(entry.reviewer).toBe('gpt');
        const args = entry.args?.join(' ') ?? '';
        expect(args).toContain('Invoke-TypeScriptCli.ts');
        expect(args).toContain('run-pack-review-gpt.ts');
        expect(args).not.toContain('invoke-pack-review.ps1');
        expect(args).not.toContain('run-pack-review.ps1');
      }
    });
  }
});

describe('GPT terminal persistence claim handling (Issue #1307)', () => {
  const fallbackFailureCases = [
    {
      name: 'timeout',
      fixtureFallbackReviewTimedOut: true,
      expectedFailure: 'reviewer_process_timeout',
    },
    {
      name: 'process failure',
      fixtureFallbackReviewExitCode: 7,
      fixtureFallbackReviewStdout: '',
      expectedFailure: 'reviewer_process_failed',
    },
    {
      name: 'malformed output',
      fixtureFallbackReviewStdout: 'not-json',
      expectedFailure: 'reviewer_output_malformed',
    },
  ] as const;

  for (const failureCase of fallbackFailureCases) {
    it(`preserves the controlled cause for carryover fallback ${failureCase.name}`, async () => {
      const storeRoot = tempRoot(`opk-1307-carryover-fallback-${failureCase.name}-`);
      const capture = path.join(storeRoot, 'github-review.json');
      const statusRequests: Array<{ state: string }> = [];
      harnessEnv(storeRoot, capture);

      const result = await startPackReview({
        projectId: 'orchestrator-pack',
        storeRoot,
        sourceRepoRoot: repoRoot,
        prNumber: 1031,
        headSha: HEAD_A,
        claimMode: 'preacquired',
        fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
        fixtureCarryoverReplay: mergeCompositeReplay(),
        fixtureCarryoverSourceCleanRunId: 'source-clean',
        fixtureFocusedResolutionBundleDigest: 'wrong-bundle',
        fixtureReviewStdout: cleanTerminalPayload(),
        ...failureCase,
        fixtureRequiredStatusWriter: async (request) => {
          statusRequests.push(request);
        },
      });

      const persisted = getPackReviewRun(result.runId, { projectId: 'orchestrator-pack', storeRoot });
      expect(result.ok).toBe(false);
      expect(persisted?.failureReason).toContain(failureCase.expectedFailure);
      expect(statusRequests.map((request) => request.state)).toEqual(['pending', 'error']);
    });
  }

  it('fails closed before reviewer invocation when a same-head legacy repository is unresolved', async () => {
    const storeRoot = tempRoot('opk-1307-unresolved-legacy-repository-');
    const capture = path.join(storeRoot, 'github-review.json');
    const invocationLog = path.join(storeRoot, 'invocations.jsonl');
    const missingCheckout = path.join(storeRoot, 'deleted-checkout');
    harnessEnv(storeRoot, capture);
    process.env.PACK_REVIEW_RUNNER_INVOCATION_LOG = invocationLog;
    const legacy = createPackReviewRun({
      projectId: 'orchestrator-pack',
      storeRoot,
      prNumber: 1031,
      headSha: HEAD_A,
      linkedSessionId: 'legacy-unresolved',
      startReason: 'fixture',
      surface: 'pack-review-runner-gpt-test',
      trustedPackRoot: repoRoot,
      sourceRepoRoot: missingCheckout,
    }).run;

    const result = await startPackReview({
      projectId: 'orchestrator-pack',
      storeRoot,
      sourceRepoRoot: repoRoot,
      prNumber: 1031,
      headSha: HEAD_A,
      claimMode: 'acquire',
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
      fixtureResolveRepositorySlug: async (sourceRoot) => {
        if (sourceRoot === missingCheckout) throw new Error('legacy checkout unavailable');
        return 'chetwerikoff/orchestrator-pack';
      },
      fixtureReviewStdout: cleanTerminalPayload(),
    });

    expect(result).toMatchObject({
      ok: false,
      created: false,
      reason: 'repository_identity_unresolved',
      runId: legacy.id,
    });
    expect(listPackReviewRuns({ projectId: 'orchestrator-pack', storeRoot })).toHaveLength(1);
    expect(() => readFileSync(invocationLog, 'utf8')).toThrow();
  });

  it('retains the acquired claim when required-status outcome persistence fails', async () => {
    const storeRoot = tempRoot('opk-1307-claim-persistence-');
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);

    const result = await startPackReview({
      projectId: 'orchestrator-pack',
      storeRoot,
      sourceRepoRoot: repoRoot,
      prNumber: 1031,
      headSha: HEAD_A,
      claimMode: 'acquire',
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
      fixtureReviewStdout: '',
      fixtureReviewExitCode: 1,
      fixtureRequiredStatusWriter: async (request) => {
        if (request.state === 'error') {
          chmodSync(path.join(storeRoot, 'runs'), 0o555);
        }
      },
    });

    chmodSync(path.join(storeRoot, 'runs'), 0o755);
    expect(result.ok).toBe(false);
    expect(getPackReviewRun(result.runId, { projectId: 'orchestrator-pack', storeRoot })?.deliveryOutcomes.requiredStatus)
      .toMatchObject({ state: 'succeeded', reason: 'status_pending' });
    expect(existsSync(path.join(
      storeRoot,
      'ao-base',
      'projects',
      'orchestrator-pack',
      'review-start-claims',
      `pr-1031-${HEAD_A}.json`,
    ))).toBe(true);
  });
});

describe('GPT claim race (Issue #1031 AC11)', () => {
  it('records exactly one GPT reviewer engagement for a claimed run', async () => {
    const storeRoot = tempRoot('opk-gpt-race-');
    const capture = path.join(storeRoot, 'github-review.json');
    const engagement = path.join(storeRoot, 'gpt-engagements.jsonl');
    harnessEnv(storeRoot, capture);
    process.env.PACK_REVIEW_RUNNER_GPT_ENGAGEMENT_FILE = engagement;

    const result = await startPackReview({
      projectId: 'orchestrator-pack',
      storeRoot,
      sourceRepoRoot: repoRoot,
      prNumber: 1031,
      headSha: HEAD_A,
      fixturePostReviewHeadSha: HEAD_A,
      claimMode: 'preacquired',
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
      fixtureReviewStdout: cleanTerminalPayload(),
    });

    expect(result.ok, JSON.stringify(result)).toBe(true);
    const lines = readFileSync(engagement, 'utf8').trim().split('\n').filter(Boolean);
    expect(lines).toHaveLength(1);
  });

  it('admits only one concurrent GPT start for the same PR head', async () => {
    const storeRoot = tempRoot('opk-gpt-concurrent-');
    const capture = path.join(storeRoot, 'github-review.json');
    const engagement = path.join(storeRoot, 'gpt-engagements.jsonl');
    harnessEnv(storeRoot, capture);
    process.env.PACK_REVIEW_RUNNER_GPT_ENGAGEMENT_FILE = engagement;

    const shared = {
      projectId: 'orchestrator-pack',
      storeRoot,
      sourceRepoRoot: repoRoot,
      prNumber: 1031,
      headSha: HEAD_A,
      fixturePostReviewHeadSha: HEAD_A,
      claimMode: 'acquire' as const,
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
      fixtureReviewStdout: cleanTerminalPayload(),
    };

    const [first, second] = await Promise.all([
      startPackReview(shared),
      startPackReview(shared),
    ]);

    const successes = [first, second].filter((result) => result.ok);
    expect(successes).toHaveLength(1);
    const blocked = [first, second].filter((result) => !result.ok || result.reused);
    expect(blocked.length).toBeGreaterThan(0);
    const lines = readFileSync(engagement, 'utf8').trim().split('\n').filter(Boolean);
    expect(lines).toHaveLength(1);
  });
});

describe('GPT crash/browser ambiguity (Issue #1031 AC12)', () => {
  it('does not publish GitHub review or emit clean terminal success on ambiguous reviewer failure', async () => {
    const storeRoot = tempRoot('opk-gpt-crash-');
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);

    const result = await startPackReview({
      projectId: 'orchestrator-pack',
      storeRoot,
      sourceRepoRoot: repoRoot,
      prNumber: 1031,
      headSha: HEAD_A,
      claimMode: 'preacquired',
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
      fixtureReviewExitCode: 1,
      fixtureReviewStdout: '',
    });

    expect(result.ok).toBe(false);
    expect(result.status).not.toBe('commented');
    expect(() => readFileSync(capture, 'utf8')).toThrow();
    expect(process.env.PACK_REVIEWER).toBe('gpt');
  });

  it('does not publish when reviewer times out before a valid terminal payload exists', async () => {
    const storeRoot = tempRoot('opk-gpt-timeout-');
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);

    const result = await startPackReview({
      projectId: 'orchestrator-pack',
      storeRoot,
      sourceRepoRoot: repoRoot,
      prNumber: 1031,
      headSha: HEAD_A,
      claimMode: 'preacquired',
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
      fixtureReviewTimedOut: true,
    });

    expect(result.ok).toBe(false);
    expect(() => readFileSync(capture, 'utf8')).toThrow();
  });
});

describe('pack-review runner target selection CLI', () => {
  it('accepts --project, validates its card, and propagates it to reviewer child environment', () => {
    const storeRoot = tempRoot('opk-runner-project-flag-');
    selectProjectCard(storeRoot);

    const input = parseArgs(['--project', 'orchestrator-pack']);
    applyCliTargetProject(input as { targetProjectId?: string; projectId?: string });

    expect(input).toMatchObject({ targetProjectId: 'orchestrator-pack', projectId: 'orchestrator-pack' });
    expect(process.env.OPK_PROJECT_ID).toBe('orchestrator-pack');
  });

  it('canonicalizes mixed-case explicit reconcile repository before run identity matching', async () => {
    const storeRoot = tempRoot('opk-issue-2376-repo-case-');
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);
    const canonicalRepository = 'chetwerikoff/LeoPoker';
    const run = createPackReviewRun({
      projectId: 'orchestrator-pack',
      storeRoot,
      prNumber: 160,
      headSha: HEAD_A,
      trustedPackRoot: repoRoot,
      sourceRepoRoot: repoRoot,
      canonicalRepository,
    }).run;
    setPackReviewRunTerminal(run.id, 'failed', {
      failureReason: 'fixture-unfinished',
    }, { projectId: 'orchestrator-pack', storeRoot });

    const input = parseArgs([
      '--source-repo-root', '/fixture/leopoker',
      '--repo-slug', 'chetwerikoff/leopoker',
      '--pr-number', '160',
      '--immediate',
    ]);
    let observedReads = 0;
    const repository = await resolvePackReviewReconcileRepository({
      sourceRepoRoot: String(input.sourceRepoRoot),
      explicitRepoSlug: String(input.repoSlug),
      selectedTarget: { repository: canonicalRepository },
      resolveRepository: async () => {
        observedReads += 1;
        return 'chetwerikoff/orchestrator-pack';
      },
    });

    expect(repository).toBe(canonicalRepository);
    expect(observedReads).toBe(0);

    const reconciliation = await reconcileStalePackReviewRuns({
      repoSlug: repository,
      sourceRepoRoot: repoRoot,
      projectId: 'orchestrator-pack',
      storeRoot,
      prNumber: 160,
      fixtureRequiredStatusWriter: async () => {},
    });
    expect(reconciliation.results).toEqual(expect.arrayContaining([
      expect.objectContaining({ runId: run.id }),
    ]));
    expect(reconciliation.results).not.toEqual(expect.arrayContaining([
      expect.objectContaining({ runId: run.id, reason: 'repository_mismatch' }),
    ]));
  });
});

describe('Issue #2376 pre-start credentialed recovery isolation', () => {
  it('leaves unrelated final-cap authority unchanged before an ordinary start claim refusal', async () => {
    const storeRoot = tempRoot('opk-issue-2376-prestart-final-cap-');
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);
    const prNumber = 2376;
    const logicalRoundOrdinal = 1;
    const issueBody = '```complexity-tier\ntier: T1\n```';
    const authorityOptions = { storeRoot };
    let authority = initializePackReviewAuthority({
      prNumber,
      headSha: HEAD_A,
      tier: 'T1',
      capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      options: authorityOptions,
    });
    const run = createPackReviewRun({
      projectId: 'orchestrator-pack',
      storeRoot,
      prNumber,
      headSha: HEAD_A,
      trustedPackRoot: repoRoot,
      sourceRepoRoot: repoRoot,
      canonicalRepository: 'chetwerikoff/orchestrator-pack',
      accountingVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      reviewCycleId: authority.cycle!.cycleId,
      logicalRoundOrdinal,
      logicalRoundCap: 1,
      resolvedReviewer: 'gpt',
      automaticBudgetDisposition: 'consume',
    }).run;
    setPackReviewRunTerminal(run.id, 'changes_requested', {
      reviewVerdict: 'findings',
      findingCount: 1,
      findings: [{ severity: 'blocking', title: 'unrelated final-cap finding' }],
      automaticBudgetDisposition: 'consume',
    }, { projectId: 'orchestrator-pack', storeRoot });
    authority = commitPackReviewTerminal({
      prNumber,
      expectedTransitionSeq: authority.transitionSeq,
      terminal: {
        schemaVersion: 1,
        terminalContractVersion: 2,
        terminalSource: 'normal',
        runId: run.id,
        targetSha: HEAD_A,
        reviewVerdict: 'findings',
        findingCount: 1,
        findingsDigest: 'issue-2376-unrelated-final-cap',
        automaticBudgetDisposition: 'consume',
        logicalRoundOrdinal,
      },
      status: 'changes_requested',
      findingCount: 1,
      options: authorityOptions,
    });
    expect(authority.cycle).toMatchObject({
      state: 'at_cap_open_findings',
      consumedRoundOrdinals: [logicalRoundOrdinal],
    });

    const claim = acquireReviewStartClaim({
      projectId: 'orchestrator-pack',
      prNumber,
      headSha: HEAD_B,
      surface: 'fixture-existing-claim',
      startReason: 'fixture-existing-claim',
      reviewRuns: listPackReviewRuns({ projectId: 'orchestrator-pack', storeRoot }),
    });
    expect(claim.acquired, JSON.stringify(claim)).toBe(true);

    const result = await startPackReview({
      projectId: 'orchestrator-pack',
      storeRoot,
      sourceRepoRoot: repoRoot,
      prNumber,
      headSha: HEAD_B,
      fixtureCurrentPrHeadSha: HEAD_B,
      fixturePrState: 'OPEN',
      fixturePrBody: `Closes #${prNumber}`,
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
      fixtureIssueTitle: "Independent linked Issue", fixtureIssueBody: issueBody,
      fixtureIssueNumber: prNumber,
      fixtureChangedPaths: ['scripts/pack-review-runner.ts'],
      fixtureBoundIssueSnapshotBytes: issueBody,
      fixtureRequiredStatusWriter: async () => {},
    });

    expect(result).toMatchObject({
      ok: false,
      created: false,
      reused: true,
      reason: 'claimed',
    });
    const after = readPackReviewAuthority(prNumber, authorityOptions);
    expect(after?.currentHeadSha).toBe(HEAD_A);
    expect(after?.cycle).toMatchObject({
      state: 'at_cap_open_findings',
      consumedRoundOrdinals: [logicalRoundOrdinal],
    });
    expect(after?.cycle?.reviewStageComplete).not.toBe(true);
  });
});

describe('programmatic pack-review project binding', () => {
  it('overrides absent or stale ambient selection with the runner project id', () => {
    expect(bindReviewerProjectSelection({}, 'leopoker')).toEqual({ OPK_PROJECT_ID: 'leopoker' });
    expect(bindReviewerProjectSelection({ OPK_PROJECT_ID: 'orchestrator-pack', PATH: '/bin' }, 'leopoker'))
      .toEqual({ OPK_PROJECT_ID: 'leopoker', PATH: '/bin' });
  });
});

describe('canonical Browser-GPT PR command (Issue #1111)', () => {
  it('accepts PR number with optional project/session binding and rejects caller-supplied head SHA', () => {
    expect(parsePackGptReviewArgs(['--pr-number', '1111'])).toEqual({
      prNumber: 1111,
      timeoutSeconds: undefined,
    });
    expect(parsePackGptReviewArgs([
      '--project', 'leopoker',
      '--session-id', 'leopoker-mgr-145',
      '--pr-number', '1111',
    ])).toEqual({
      prNumber: 1111,
      projectId: 'leopoker',
      sessionId: 'leopoker-mgr-145',
      timeoutSeconds: undefined,
    });
    expect(() => parsePackGptReviewArgs([])).toThrow('--pr-number is required');
    expect(() => parsePackGptReviewArgs(['--session-id'])).toThrow('--session-id requires a value');
    expect(() => parsePackGptReviewArgs([
      '--pr-number', '1111', '--head-sha', HEAD_A,
    ])).toThrow("unknown argument '--head-sha'");
  });

  it('keeps the documented npm invocation stdout to one JSON object', () => {
    const fixtureRoot = tempRoot('opk-issue-1111-npm-stdout-');
    const commandRoot = tempRoot('opk-issue-1111-gh-bin-');
    writeClosedPrGhFixture(commandRoot);
    const childEnv = {
      ...process.env,
      OPK_BASE_DIR: path.join(fixtureRoot, 'ao-base'),
      PATH: `${commandRoot}${path.delimiter}${process.env.PATH ?? ''}`,
      npm_config_update_notifier: 'false',
    };
    delete childEnv.OPK_VITEST_HARNESS;

    const result = runProcessSync({
      command: process.platform === 'win32' ? 'npm.cmd' : 'npm',
      args: ['run', '--silent', 'pack-gpt-review', '--', '--pr-number', '1111'],
      cwd: repoRoot,
      encoding: 'utf8',
      env: childEnv,
    });

    expect(result.exitCode, result.stderr).toBe(1);
    const lines = result.stdout.trim().split(/\r?\n/).filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(JSON.parse(lines[0]!)).toMatchObject({
      ok: false,
      outcome: 'review_target_unavailable',
      prNumber: 1111,
    });
    expect(result.stdout).not.toContain('> orchestrator-pack@');
    expect(result.stdout).not.toContain('> npm run check:node-major');
  });

  it('keeps canonical --project selection through the runner when ambient OPK_PROJECT_ID is absent', () => {
    const fixtureRoot = tempRoot('opk-issue-2346-explicit-project-');
    const commandRoot = tempRoot('opk-issue-2346-explicit-project-gh-');
    writeClosedPrGhFixture(commandRoot);
    const configHome = path.join(fixtureRoot, 'config');
    const projects = path.join(configHome, 'orchestrator-pack', 'projects');
    mkdirSync(projects, { recursive: true });
    writeFileSync(path.join(projects, 'orchestrator-pack.json'), JSON.stringify({
      projectId: 'orchestrator-pack',
      repository: 'chetwerikoff/orchestrator-pack',
      primaryRoot: repoRoot,
      defaultBranch: 'main',
      orcaWorkspacePattern: 'orca/workspaces/orchestrator-pack/',
      orchestratorTitlePattern: 'orchestrator-pack',
      browserGpt: { projectUrl: 'https://chatgpt.com/g/orchestrator-pack/project' },
    }), 'utf8');
    const childEnv = {
      ...process.env,
      XDG_CONFIG_HOME: configHome,
      PATH: `${commandRoot}${path.delimiter}${process.env.PATH ?? ''}`,
      GH_HOST: 'git.example.test',
      npm_config_update_notifier: 'false',
    };
    delete childEnv.OPK_PROJECT_ID;
    delete childEnv.OPK_VITEST_HARNESS;

    const result = runProcessSync({
      command: process.platform === 'win32' ? 'npm.cmd' : 'npm',
      args: ['run', '--silent', 'pack-gpt-review', '--', '--project', 'orchestrator-pack', '--pr-number', '1111'],
      cwd: repoRoot,
      encoding: 'utf8',
      env: childEnv,
    });

    expect(result.exitCode).toBe(1);
    const payload = JSON.parse(result.stdout.trim()) as Record<string, unknown>;
    expect(payload).toMatchObject({ ok: false, outcome: 'review_target_unavailable', prNumber: 1111 });
    expect(String(payload.reason)).not.toContain('missing-selection');
    expect(String(payload.reason)).toContain('gh api PR read 1111');
    expect(String(payload.reason)).toContain(
      'target gh host mismatch from GH_HOST: expected github.com, got git.example.test',
    );
  });

  it('forwards only an explicit launch-session binding to the review start', async () => {
    const starts: Array<Parameters<typeof startPackReview>[0]> = [];
    const startReview = async (input: Parameters<typeof startPackReview>[0]) => {
      starts.push(input);
      return {
        ok: true,
        created: true,
        reused: false,
        reason: 'completed',
        prNumber: 1111,
        headSha: HEAD_A,
        publicationHeadSha: HEAD_A,
        publicationVerified: true,
        runId: `prr-session-${starts.length}`,
        status: 'up_to_date',
      };
    };

    const bound = await runPackGptReviewCommand({
      prNumber: 1111,
      sessionId: 'leopoker-mgr-145',
      timeoutSeconds: 37,
    }, {
      env: {},
      stderr: { write: () => undefined },
      startReview,
    });
    const unbound = await runPackGptReviewCommand({
      prNumber: 1111,
      timeoutSeconds: 37,
    }, {
      env: {},
      stderr: { write: () => undefined },
      startReview,
    });

    expect(bound.exitCode).toBe(0);
    expect(unbound.exitCode).toBe(0);
    expect(bound.result).toMatchObject({
      publicationVerified: true, publicationHeadSha: HEAD_A, reason: 'completed',
    });
    expect(starts[0]).toMatchObject({
      prNumber: 1111,
      sessionId: 'leopoker-mgr-145',
      startReason: 'manual-browser-gpt',
      surface: 'pack-gpt-review',
    });
    expect(starts[1]).not.toHaveProperty('sessionId');
  });

  it('delivers a cross-project manual review notification to the launching session', async () => {
    const storeRoot = tempRoot('opk-issue-2372-cross-project-');
    const reviewCapture = path.join(storeRoot, 'github-review.json');
    const notificationCapture = path.join(storeRoot, 'worker-notification.json');
    harnessEnv(storeRoot, reviewCapture);
    process.env.OPK_REVIEW_CLAIM_DIR = path.join(
      storeRoot,
      'ao-base',
      'projects',
      'leopoker',
      'review-start-claims',
    );
    process.env.PACK_REVIEW_WORKER_NOTIFICATION_CAPTURE_FILE = notificationCapture;

    const result = await startPackReview({
      projectId: 'leopoker',
      storeRoot,
      sourceRepoRoot: repoRoot,
      sessionId: 'leopoker-mgr-145',
      prNumber: 1111,
      headSha: HEAD_A,
      startReason: 'manual-browser-gpt',
      surface: 'pack-gpt-review',
      fixtureCurrentPrHeadSha: HEAD_A,
      fixturePrState: 'OPEN',
      fixtureRepoSlug: 'chetwerikoff/LeoPoker',
      fixturePostReviewHeadSha: HEAD_A,
      fixtureReviewBySourceSlot: {
        'source-01': [{ stdout: successfulCleanReviewPayload('inv-2372-source-01') }],
        'source-02': [{ stdout: successfulCleanReviewPayload('inv-2372-source-02') }],
        'source-03': [{ stdout: successfulCleanReviewPayload('inv-2372-source-03') }],
      },
      fixtureIssueTitle: "[T1] GPT source fixture", fixtureIssueBody: '```complexity-tier\ntier: T1\n```',
      fixtureIssueNumber: 2372,
    });

    expect(result).toMatchObject({ ok: true, created: true });
    const runs = listPackReviewRuns({ projectId: 'leopoker', storeRoot });
    expect(runs).toHaveLength(1);
    expect(runs[0]).toMatchObject({
      projectId: 'leopoker',
      linkedSessionId: 'leopoker-mgr-145',
      deliveryOutcomes: {
        workerNotification: { state: 'succeeded' },
      },
    });
    expect(JSON.parse(readFileSync(notificationCapture, 'utf8'))).toMatchObject({
      workerId: 'leopoker-mgr-145',
    });
  });

  it('resolves a PR-only target without imposing GPT and emits one start indication', async () => {
    const storeRoot = tempRoot('opk-issue-1111-fresh-');
    const capture = path.join(storeRoot, 'github-review.json');
    const engagement = path.join(storeRoot, 'gpt-engagements.jsonl');
    const invocationLog = path.join(storeRoot, 'invocations.jsonl');
    harnessEnv(storeRoot, capture);
    process.env.PACK_REVIEWER = 'codex';
    delete process.env.PACK_REVIEW_BOUND_REVIEWER; // canonical route must not bind a reviewer
    process.env.XDG_CONFIG_HOME = path.join(storeRoot, 'isolated-reviewer-config');
    process.env.PACK_REVIEW_RUNNER_GPT_ENGAGEMENT_FILE = engagement;
    process.env.PACK_REVIEW_RUNNER_INVOCATION_LOG = invocationLog;
    const stderr: string[] = [];

    const execution = await runPackGptReviewCommand({ prNumber: 1111, timeoutSeconds: 37 }, {
      env: process.env,
      stderr: { write: (chunk) => stderr.push(chunk) },
      startReview: canonicalCommandRunner(storeRoot),
    });

    expect(execution.exitCode).toBe(0);
    expect(execution.result).toMatchObject({ ok: true, created: true });
    expect(stderr).toHaveLength(1);
    expect(stderr[0]).toMatch(new RegExp(
      `started pr=1111 head=${HEAD_A} run=prr-[a-z0-9]+ timeout_seconds=37`,
    ));
    // The fixture's Win32 legacy User layer is claude; route name must not
    // substitute GPT (or process-layer codex) for the real selector.
    expect(JSON.parse(readFileSync(invocationLog, 'utf8').trim()).reviewer).toBe('claude');
    expect(engagementCount(engagement)).toBe(0);
    expect(execution.result).toMatchObject({
      resolvedReviewer: 'claude',
      resolvedReviewerSource: 'legacy-env',
      executedReviewer: 'claude',
      reviewerInvokedForThisRun: true,
      reason: 'completed',
      httpStatus: 201,
    });
    // Native result retains the pre-#2496 acknowledged-delivery shape;
    // the GPT-only publication proof is not retroactively imposed on Claude.
    expect(execution.result).not.toHaveProperty('publicationVerified');
    expect(process.env.PACK_REVIEWER).toBe('codex');
    expect(process.env[PACK_REVIEW_BOUND_REVIEWER_ENV]).toBeUndefined();
  });

  it.each([403, 404] as const)(
    'admits manual start on HTTP %i protection lookup only when project-card requiredCi proves the same head green',
    async (policyStatus) => {
      const storeRoot = tempRoot(`opk-issue-2346-card-${policyStatus}-green-`);
      const capture = path.join(storeRoot, 'github-review.json');
      harnessEnv(storeRoot, capture);

      const execution = await runPackGptReviewCommand({ prNumber: 1111 }, {
        env: process.env,
        stderr: { write: () => undefined },
        startReview: canonicalCommandRunner(storeRoot, {
          fixtureRequiredCi: ['CI / checks'],
          fixtureRequiredCiPolicy: null,
          fixtureRequiredCiPolicyHttpStatus: policyStatus,
          fixtureRequiredCiChecks: [
            { workflow: 'CI', name: 'checks', state: 'SUCCESS' },
          ],
        }),
      });

      expect(execution.exitCode).toBe(0);
      expect(execution.result).toMatchObject({
        ok: true,
        created: true,
      });
      expect(listPackReviewRuns({ projectId: 'orchestrator-pack', storeRoot })).toEqual([
        expect.objectContaining({
          prNumber: 1111,
          headSha: HEAD_A,
        }),
      ]);
    },
  );

  it('does not retain the Issue #2344 bare-check fallback when protection is unavailable and the card has no requiredCi', async () => {
    const storeRoot = tempRoot('opk-issue-2346-no-card-403-');
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);
    const execution = await runPackGptReviewCommand({ prNumber: 1111 }, {
      env: process.env,
      stderr: { write: () => undefined },
      startReview: canonicalCommandRunner(storeRoot, {
        fixtureRequiredCiPolicy: null,
        fixtureRequiredCiPolicyHttpStatus: 403,
        fixtureRequiredCiChecks: [{ workflow: 'CI', name: 'checks', state: 'SUCCESS' }],
      }),
    });
    expect(execution.exitCode).toBe(1);
    expect(execution.result).toMatchObject({
      runnerReason: 'required_ci_not_green_for_current_head',
    });
  });

  it.each([
    ['pending', 'PENDING'],
    ['failed', 'FAILURE'],
  ] as const)(
    'refuses manual start on HTTP 403 policy lookup when checks is %s',
    async (_label, state) => {
      const storeRoot = tempRoot(`opk-issue-2344-policy-403-${state.toLowerCase()}-`);
      const capture = path.join(storeRoot, 'github-review.json');
      harnessEnv(storeRoot, capture);

      const execution = await runPackGptReviewCommand({ prNumber: 1111 }, {
        env: process.env,
        stderr: { write: () => undefined },
        startReview: canonicalCommandRunner(storeRoot, {
          fixtureRequiredCi: ['CI / checks'],
          fixtureRequiredCiPolicy: null,
          fixtureRequiredCiPolicyHttpStatus: 403,
          fixtureRequiredCiChecks: [
            { workflow: 'CI', name: 'checks', state },
          ],
        }),
      });

      expect(execution.exitCode).toBe(1);
      expect(execution.result).toMatchObject({
        reason: 'review_not_started',
        runnerReason: 'required_ci_not_green_for_current_head',
        prNumber: 1111,
        headSha: HEAD_A,
      });
      expect(listPackReviewRuns({ projectId: 'orchestrator-pack', storeRoot })).toHaveLength(0);
    },
  );

  it('keeps unrelated required-status policy lookup failures fail-closed', async () => {
    const storeRoot = tempRoot('opk-issue-2344-policy-500-');
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);

    const execution = await runPackGptReviewCommand({ prNumber: 1111 }, {
      env: process.env,
      stderr: { write: () => undefined },
      startReview: canonicalCommandRunner(storeRoot, {
        fixtureRequiredCiPolicy: null,
        fixtureRequiredCiPolicyHttpStatus: 500,
        fixtureRequiredCiChecks: [
          { name: 'checks', state: 'SUCCESS' },
        ],
      }),
    });

    expect(execution.exitCode).toBe(1);
    expect(execution.result).toMatchObject({
      reason: 'review_not_started',
      runnerReason: 'required_ci_not_green_for_current_head',
      prNumber: 1111,
      headSha: HEAD_A,
    });
    expect(listPackReviewRuns({ projectId: 'orchestrator-pack', storeRoot })).toHaveLength(0);
  });

  it.each([
    ['pending', 'PENDING'],
    ['failed', 'FAILURE'],
    ['cancelled', 'CANCELLED'],
  ] as const)('refuses manual start when a required review-independent check is %s', async (_label, state) => {
    const storeRoot = tempRoot('opk-issue-1958-ci-refusal-');
    const capture = path.join(storeRoot, 'github-review.json');
    const engagement = path.join(storeRoot, 'gpt-engagements.jsonl');
    harnessEnv(storeRoot, capture);
    process.env.PACK_REVIEW_RUNNER_GPT_ENGAGEMENT_FILE = engagement;

    const execution = await runPackGptReviewCommand({ prNumber: 1111 }, {
      env: process.env,
      stderr: { write: () => undefined },
      startReview: canonicalCommandRunner(storeRoot, {
        fixtureRequiredCiChecks: [
          { name: 'verify orchestrator-pack structure', state },
          { name: 'pr scope guard', state: 'SUCCESS' },
          { name: 'orchestrator-pack/pack-review', state: 'PENDING' },
        ],
      }),
    });

    expect(execution.exitCode).toBe(1);
    expect(execution.result).toMatchObject({
      created: false,
      outcome: 'review_not_started',
      reason: 'review_not_started',
      runnerReason: 'required_ci_not_green_for_current_head',
      prNumber: 1111,
      headSha: HEAD_A,
    });
    expect(listPackReviewRuns({ projectId: 'orchestrator-pack', storeRoot })).toHaveLength(0);
    expect(engagementCount(engagement)).toBe(0);
  });

  it('refuses missing required CI and exact-head drift before review admission', async () => {
    const storeRoot = tempRoot('opk-issue-1958-ci-missing-drift-');
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);

    const unprovable = await runPackGptReviewCommand({ prNumber: 1111 }, {
      env: process.env,
      stderr: { write: () => undefined },
      startReview: canonicalCommandRunner(storeRoot, {
        fixtureRequiredCiPolicy: null,
      }),
    });
    expect(unprovable.result).toMatchObject({
      reason: 'review_not_started',
      runnerReason: 'required_ci_not_green_for_current_head',
    });

    const missing = await runPackGptReviewCommand({ prNumber: 1111 }, {
      env: process.env,
      stderr: { write: () => undefined },
      startReview: canonicalCommandRunner(storeRoot, {
        fixtureRequiredCiChecks: [
          { name: 'verify orchestrator-pack structure', state: 'SUCCESS' },
          { name: 'orchestrator-pack/pack-review', state: 'SUCCESS' },
        ],
      }),
    });
    expect(missing.result).toMatchObject({
      reason: 'review_not_started',
      runnerReason: 'required_ci_not_green_for_current_head',
    });

    const drifted = await runPackGptReviewCommand({ prNumber: 1111 }, {
      env: process.env,
      stderr: { write: () => undefined },
      startReview: canonicalCommandRunner(storeRoot, {
        fixtureRequiredCiPostProjectionHead: HEAD_A,
        fixtureRequiredCiHeadAfterGate: HEAD_B,
      }),
    });
    expect(drifted.result).toMatchObject({
      reason: 'review_not_started',
      runnerReason: 'required_ci_not_green_for_current_head',
    });

    const retargeted = await runPackGptReviewCommand({ prNumber: 1111 }, {
      env: process.env,
      stderr: { write: () => undefined },
      startReview: canonicalCommandRunner(storeRoot, {
        fixtureRequiredCiPostProjectionHead: HEAD_A,
        fixtureRequiredCiPostProjectionBase: 'main',
        fixtureRequiredCiHeadAfterGate: HEAD_A,
        fixtureRequiredCiBaseAfterGate: 'release',
      }),
    });
    expect(retargeted.result).toMatchObject({
      reason: 'review_not_started',
      runnerReason: 'required_ci_not_green_for_current_head',
    });
    expect(listPackReviewRuns({ projectId: 'orchestrator-pack', storeRoot })).toHaveLength(0);
  });

  it('refuses non-green CI before mutating an existing stale run', async () => {
    const storeRoot = tempRoot('opk-issue-1958-ci-stale-');
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);
    const old = new Date(Date.now() - 10 * 60_000);
    const seeded = createPackReviewRun({
      projectId: 'orchestrator-pack',
      storeRoot,
      now: old,
      prNumber: 1111,
      headSha: HEAD_A,
      linkedSessionId: 'fixture-stale-run',
      startReason: 'fixture-stale-run',
      surface: 'fixture-stale-run',
      trustedPackRoot: repoRoot,
      sourceRepoRoot: repoRoot,
      canonicalRepository: 'chetwerikoff/orchestrator-pack',
    }).run;
    updatePackReviewRun(seeded.id, { runnerPid: 2147483647 }, {
      projectId: 'orchestrator-pack',
      storeRoot,
      now: old,
    });
    const before = readFileSync(path.join(storeRoot, 'runs', `${seeded.id}.json`), 'utf8');

    const execution = await runPackGptReviewCommand({ prNumber: 1111 }, {
      env: process.env,
      stderr: { write: () => undefined },
      startReview: canonicalCommandRunner(storeRoot, {
        fixtureRequiredCiChecks: [
          { name: 'verify orchestrator-pack structure', state: 'FAILURE' },
          { name: 'pr scope guard', state: 'SUCCESS' },
        ],
      }),
    });

    expect(execution.result).toMatchObject({
      reason: 'review_not_started',
      runnerReason: 'required_ci_not_green_for_current_head',
    });
    expect(readFileSync(path.join(storeRoot, 'runs', `${seeded.id}.json`), 'utf8')).toBe(before);
    expect(listPackReviewRuns({ projectId: 'orchestrator-pack', storeRoot })).toHaveLength(1);
  });

  it('maps same-head active reuse to non-zero review_not_started without GPT engagement', async () => {
    const storeRoot = tempRoot('opk-issue-1111-active-reuse-');
    const capture = path.join(storeRoot, 'github-review.json');
    const engagement = path.join(storeRoot, 'gpt-engagements.jsonl');
    harnessEnv(storeRoot, capture);
    process.env.PACK_REVIEW_RUNNER_GPT_ENGAGEMENT_FILE = engagement;
    createPackReviewRun({
      projectId: 'orchestrator-pack',
      storeRoot,
      prNumber: 1111,
      headSha: HEAD_A,
      linkedSessionId: 'fixture-active-run',
      startReason: 'fixture-active-run',
      surface: 'fixture-active-run',
      trustedPackRoot: repoRoot,
      sourceRepoRoot: repoRoot,
      canonicalRepository: 'chetwerikoff/orchestrator-pack',
    });
    const stderr: string[] = [];

    const execution = await runPackGptReviewCommand({ prNumber: 1111 }, {
      env: process.env,
      stderr: { write: (chunk) => stderr.push(chunk) },
      startReview: canonicalCommandRunner(storeRoot),
    });

    expect(execution.exitCode).toBe(1);
    expect(execution.result).toMatchObject({
      outcome: 'review_not_started',
      reason: 'review_not_started',
      runnerReason: 'active_run_exists',
      prNumber: 1111,
      headSha: HEAD_A,
    });
    expect(stderr).toHaveLength(0);
    expect(engagementCount(engagement)).toBe(0);
  });

  it('maps same-head terminal reuse to non-zero review_not_started without another GPT send', async () => {
    const storeRoot = tempRoot('opk-issue-1111-reuse-');
    const capture = path.join(storeRoot, 'github-review.json');
    const engagement = path.join(storeRoot, 'gpt-engagements.jsonl');
    harnessEnv(storeRoot, capture);
    process.env.PACK_REVIEW_RUNNER_GPT_ENGAGEMENT_FILE = engagement;

    const first = await runPackGptReviewCommand({ prNumber: 1111, reviewer: 'gpt' }, {
      env: process.env,
      stderr: { write: () => undefined },
      startReview: canonicalCommandRunner(storeRoot),
    });
    const secondStderr: string[] = [];
    const second = await runPackGptReviewCommand({ prNumber: 1111, reviewer: 'gpt' }, {
      env: process.env,
      stderr: { write: (chunk) => secondStderr.push(chunk) },
      startReview: canonicalCommandRunner(storeRoot),
    });

    expect(first.exitCode).toBe(0);
    expect(second.exitCode).toBe(1);
    expect(second.result).toMatchObject({
      outcome: 'review_not_started',
      reason: 'review_not_started',
      runnerReason: 'terminal_run_exists',
      prNumber: 1111,
      headSha: HEAD_A,
    });
    expect(secondStderr).toHaveLength(0);
    expect(engagementCount(engagement)).toBe(1);
  });

  it('maps start-claim refusal to non-zero review_not_started without GPT engagement', async () => {
    const storeRoot = tempRoot('opk-issue-1111-claim-refusal-');
    const capture = path.join(storeRoot, 'github-review.json');
    const engagement = path.join(storeRoot, 'gpt-engagements.jsonl');
    harnessEnv(storeRoot, capture);
    process.env.PACK_REVIEW_RUNNER_GPT_ENGAGEMENT_FILE = engagement;
    const claim = acquireReviewStartClaim({
      projectId: 'orchestrator-pack',
      prNumber: 1111,
      headSha: HEAD_A,
      surface: 'fixture-existing-claim',
      startReason: 'fixture-existing-claim',
      reviewRuns: [],
    });
    expect(claim.acquired, JSON.stringify(claim)).toBe(true);
    const stderr: string[] = [];

    const execution = await runPackGptReviewCommand({ prNumber: 1111 }, {
      env: process.env,
      stderr: { write: (chunk) => stderr.push(chunk) },
      startReview: canonicalCommandRunner(storeRoot),
    });

    expect(execution.exitCode).toBe(1);
    expect(execution.result).toMatchObject({
      outcome: 'review_not_started',
      reason: 'review_not_started',
      runnerReason: 'claimed',
      prNumber: 1111,
      headSha: HEAD_A,
    });
    expect(stderr).toHaveLength(0);
    expect(engagementCount(engagement)).toBe(0);
  });

  it('fails a closed PR before reviewer engagement and names timeout as non-success', async () => {
    const closedRoot = tempRoot('opk-issue-1111-closed-');
    const closedCapture = path.join(closedRoot, 'github-review.json');
    const engagement = path.join(closedRoot, 'gpt-engagements.jsonl');
    harnessEnv(closedRoot, closedCapture);
    process.env.PACK_REVIEW_RUNNER_GPT_ENGAGEMENT_FILE = engagement;

    const closed = await runPackGptReviewCommand({ prNumber: 1111 }, {
      env: process.env,
      stderr: { write: () => undefined },
      startReview: canonicalCommandRunner(closedRoot, { fixturePrState: 'CLOSED' }),
    });

    expect(closed.exitCode).toBe(1);
    expect(closed.result.outcome).toBe('review_target_unavailable');
    expect(String(closed.result.reason)).toContain('PR #1111 is not open');
    expect(existsSync(engagement)).toBe(false);

    const timeoutRoot = tempRoot('opk-issue-1111-timeout-');
    const timeoutCapture = path.join(timeoutRoot, 'github-review.json');
    harnessEnv(timeoutRoot, timeoutCapture);
    const stderr: string[] = [];
    const timedOut = await runPackGptReviewCommand({ prNumber: 1111, timeoutSeconds: 2 }, {
      env: process.env,
      stderr: { write: (chunk) => stderr.push(chunk) },
      startReview: canonicalCommandRunner(timeoutRoot, {
        fixtureReviewStdout: undefined,
        fixtureReviewTimedOut: true,
      }),
    });

    expect(timedOut.exitCode).toBe(1);
    expect(timedOut.result).toMatchObject({ created: true, status: 'timed_out' });
    expect(String(timedOut.result.reason)).toContain('reviewer process timed out');
    expect(stderr).toHaveLength(1);
  });
});


describe('GPT plural source round (Issue #1276)', () => {
  it('freezes three slots and settles every source before publication', async () => {
    const storeRoot = tempRoot('opk-gpt-plural-');
    historicalGptCycle(storeRoot, 1276, 'T3');
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);
    process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/fixture/project';
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;

    const result = await startPackReview({
      projectId: 'orchestrator-pack',
      storeRoot,
      sourceRepoRoot: repoRoot,
      prNumber: 1276,
      headSha: HEAD_A,
      fixtureCurrentPrHeadSha: HEAD_A,
      fixturePrState: 'OPEN',
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
      fixturePostReviewHeadSha: HEAD_A,
      fixtureReviewBySourceSlot: {
        'source-01': [{ stdout: successfulCleanReviewPayload('inv-plural-source-01') }],
        'source-02': [{ stdout: successfulCleanReviewPayload('inv-plural-source-02') }],
        'source-03': [{ stdout: successfulCleanReviewPayload('inv-plural-source-03') }],
      },
      fixtureIssueTitle: "[T3] Existing three-source cardinality", fixtureIssueBody: '```complexity-tier\ntier: T3\n```',
      fixtureIssueNumber: 1276,
      claimMode: 'preacquired',
    });

    expect(result.ok).toBe(true);
    const run = getPackReviewRun(String(result.runId), { projectId: 'orchestrator-pack', storeRoot });
    expect(run?.reviewRound).toMatchObject({ tier: 'T3', roundOrdinal: 1, cardinality: 3 });
    expect(run?.reviewRound?.sourceSlots).toHaveLength(3);
    expect(run?.reviewRound?.sourceSlots.every((slot) => slot.lifecycle === 'terminal')).toBe(true);
  });
});

describe('Issue #1276 deterministic smoke fixtures', () => {
  function pluralStart(
    storeRoot: string,
    capture: string,
    overrides: Record<string, unknown> = {},
  ): Parameters<typeof startPackReview>[0] {
    historicalGptCycle(storeRoot, 1276, 'T3');
    return {
      projectId: 'orchestrator-pack',
      storeRoot,
      sourceRepoRoot: repoRoot,
      prNumber: 1276,
      headSha: HEAD_A,
      fixtureCurrentPrHeadSha: HEAD_A,
      fixturePrState: 'OPEN',
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
      fixturePostReviewHeadSha: HEAD_A,
      fixtureReviewStdout: cleanTerminalPayload(),
      fixtureIssueTitle: "[T3] Three-source confirmation", fixtureIssueBody: '```complexity-tier\ntier: T3\n```',
      fixtureIssueNumber: 1276,
      claimMode: 'preacquired',
      ...overrides,
    };
  }

  it.each(['early-send', 'unsettled-send', 'pre-send-terminal', 'possible-delivery'] as const)(
    'paces three GPT admissions by start time without requiring prior send settlement (%s)', async (mode) => {
      const storeRoot = tempRoot('opk-gpt-admission-2426-');
      const capture = path.join(storeRoot, 'github-review.json');
      harnessEnv(storeRoot, capture);
      selectProjectCard(storeRoot);
      delete process.env.PACK_GPT_BROWSER_PROJECT_URL;
      process.env.PACK_GPT_BROWSER_PROFILE = path.join(storeRoot, 'browser-profile');
      process.env.PACK_GPT_BROWSER_CDP = 'http://127.0.0.1:9222';
      delete process.env.PACK_GPT_BROWSER_CHAT_URL;
      vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
      const trace: Array<{ slotId: string; invocationId: string; at: number }> = [];
      const releases = new Map<string, () => void>();
      const fixtures: Record<string, Array<{ stdout: string; exitCode: number }>> = {};
      // In the unsettled case, state-light never advances to send_count=1.
      // This fixture forces the production 30s interval, but admission must not read it.
      const readObservation = vi.fn((profileKey: string, invocationId: string) => ({
        profile_key: profileKey, invocation_id: invocationId,
        send_count: mode === 'early-send' ? 1 : 0,
        phase: mode === 'early-send' ? 'sent_unharvested' : 'dispatching',
      }));
      const pending = startPackReview(pluralStart(storeRoot, capture, {
        fixtureGptAdmissionReadObservation: readObservation,
        fixtureReviewBySourceSlot: fixtures,
        fixtureAfterGptInvocationBound: async ({ slotId, invocationId }: { slotId: string; invocationId: string }) => {
          trace.push({ slotId, invocationId, at: Date.now() });
          fixtures[slotId] = [{ stdout: successfulCleanReviewPayload(invocationId), exitCode: 0 }];
          if (slotId === 'source-01' && (mode === 'pre-send-terminal' || mode === 'possible-delivery')) {
            fixtures[slotId] = [{ stdout: JSON.stringify({
              schema: 'turn-result/v1', state: 'driver_error', scope: 'invocation',
              cause: mode === 'possible-delivery' ? 'send_delivery_unproven' : 'pre_send_refused',
              invocation_id: invocationId, send_count: 0, send_attempted: mode === 'possible-delivery',
            }), exitCode: 1 }];
            return;
          }
          // The first source's invocation remains in flight throughout both
          // later admissions, without a terminal result or settled send witness.
          await new Promise<void>((resolve) => { releases.set(slotId, resolve); });
        },
      }));
      await vi.waitFor(() => expect(trace).toHaveLength(1));
      const first = trace[0]!;
      if (mode === 'unsettled-send') {
        const source = getPackReviewRun(listPackReviewRuns({ projectId: 'orchestrator-pack', storeRoot })[0]!.id,
          { projectId: 'orchestrator-pack', storeRoot })!.reviewRound!.sourceSlots[0]!;
        expect(source).toMatchObject({ lifecycle: 'invocation_started', invocationId: first.invocationId });
        expect(source.terminalResult).toBeUndefined();
      }
      await vi.advanceTimersByTimeAsync(29_000);
      expect(trace).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(trace).toHaveLength(2));
      const second = trace[1]!;
      expect(second.at - first.at).toBeGreaterThanOrEqual(30_000);
      expect(second.at - first.at).toBeLessThan(31_000);
      await vi.advanceTimersByTimeAsync(29_000);
      expect(trace).toHaveLength(2);
      await vi.advanceTimersByTimeAsync(1_000);
      await vi.waitFor(() => expect(trace).toHaveLength(3));
      expect(trace.map((entry) => entry.slotId)).toEqual(['source-01', 'source-02', 'source-03']);
      expect(new Set(trace.map((entry) => entry.invocationId)).size).toBe(3);
      expect(trace[2]!.at - first.at).toBeGreaterThanOrEqual(60_000);
      expect(trace[2]!.at - first.at).toBeLessThan(62_000);
      expect(readObservation).not.toHaveBeenCalled();

      // Sources 2 and 3 must reach terminal independently while source 1 is hung.
      releases.get('source-02')?.();
      releases.get('source-03')?.();
      const runId = String(listPackReviewRuns({ projectId: 'orchestrator-pack', storeRoot })[0]!.id);
      await vi.waitFor(() => {
        const slots = getPackReviewRun(runId, { projectId: 'orchestrator-pack', storeRoot })!.reviewRound!.sourceSlots;
        expect(slots.slice(1).map((slot) => slot.lifecycle)).toEqual(['terminal', 'terminal']);
      });
      if (mode === 'unsettled-send') {
        const source = getPackReviewRun(runId, { projectId: 'orchestrator-pack', storeRoot })!.reviewRound!.sourceSlots[0]!;
        expect(source).toMatchObject({ lifecycle: 'invocation_started', invocationId: first.invocationId });
        expect(source.terminalResult).toBeUndefined();
      }
      // Independent admission and two terminal sources are not a canonical
      // aggregate verdict; the frozen T2/T3 cap cannot be spent here.
      const authorityBeforeLastSource = readPackReviewAuthority(1276, { storeRoot });
      expect(authorityBeforeLastSource?.cycle?.consumedRoundOrdinals).toEqual([]);
      expect(trace.map((entry) => entry.slotId)).toEqual(['source-01', 'source-02', 'source-03']);
      releases.get('source-01')?.();
      const result = await pending;
      const run = getPackReviewRun(String(result.runId), { projectId: 'orchestrator-pack', storeRoot });
      expect(run?.reviewRound?.sourceSlots.map((slot) => slot.attemptOrdinal)).toEqual([1, 1, 1]);
      if (mode === 'possible-delivery') {
        expect(run?.reviewRound?.sourceSlots[0]?.terminalClass).toBe('possible_delivery');
        expect(run?.reviewRound?.sourceSlots[0]?.terminalResult).toMatchObject({ send_count: 0, send_attempted: true });
      }
    },
  );

  it('Issue #2748: source-02/03 bind at 30s intervals while source-01 bind remains unresolved', async () => {
    const storeRoot = tempRoot('opk-gpt-blocked-bind-2748-');
    harnessEnv(storeRoot, path.join(storeRoot, 'github-review.json'));
    selectProjectCard(storeRoot);
    delete process.env.PACK_GPT_BROWSER_PROJECT_URL;
    process.env.PACK_GPT_BROWSER_PROFILE = path.join(storeRoot, 'browser-profile');
    process.env.PACK_GPT_BROWSER_CDP = 'http://127.0.0.1:9222';
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    let unblockFirst!: () => void;
    const firstBindHeld = new Promise<void>((resolve) => { unblockFirst = resolve; });
    let firstBindEntered = false;
    const trace: Array<{ slotId: string; invocationId: string; at: number }> = [];
    const fixtureAttempts: Record<string, Array<{ stdout: string; exitCode: number }>> = {};
    // Measure against the batch invocation, not vi.waitFor's fake-timer ticks.
    const started = Date.now();
    const pending = startPackReview(pluralStart(storeRoot, path.join(storeRoot, 'github-review.json'), {
      fixtureGptAdmissionReadObservation: () => { throw new Error('must not read an admission predecessor'); },
      fixtureReviewBySourceSlot: fixtureAttempts,
      fixtureBeforeGptInvocationBound: async ({ slotId }: { slotId: string }) => {
        if (slotId === 'source-01') {
          firstBindEntered = true;
          await firstBindHeld;
        }
      },
      fixtureAfterGptInvocationBound: ({ slotId, invocationId }: { slotId: string; invocationId: string }) => {
        trace.push({ slotId, invocationId, at: Date.now() });
        fixtureAttempts[slotId] = [{ stdout: successfulCleanReviewPayload(invocationId), exitCode: 0 }];
      },
    }));
    await vi.waitFor(() => expect(firstBindEntered).toBe(true));
    expect(trace).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(29_000);
    expect(trace).toHaveLength(0);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(trace.map((entry) => entry.slotId)).toEqual(['source-02']));
    expect(trace[0]!.at - started).toBeGreaterThanOrEqual(30_000);
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(trace.map((entry) => entry.slotId)).toEqual(['source-02', 'source-03']));
    expect(trace[1]!.at - trace[0]!.at).toBeGreaterThanOrEqual(30_000);
    expect(trace[1]!.at - trace[0]!.at).toBeLessThan(31_000);
    expect(new Set(trace.map((entry) => entry.invocationId)).size).toBe(2);
    const runId = listPackReviewRuns({ projectId: 'orchestrator-pack', storeRoot })[0]!.id;
    const stored = getPackReviewRun(runId, { projectId: 'orchestrator-pack', storeRoot })!;
    expect(stored.reviewRound!.sourceSlots[0]!.lifecycle).toBe('planned');
    expect(stored.reviewRound!.sourceSlots.slice(1).every((slot) => slot.invocationId)).toBe(true);
    expect(readPackReviewAuthority(1276, { storeRoot })?.cycle?.consumedRoundOrdinals).toEqual([]);
    unblockFirst();
    const result = await pending;
    expect(result.ok).toBe(true);
    const settled = getPackReviewRun(String(result.runId), { projectId: 'orchestrator-pack', storeRoot })!;
    expect(settled.reviewRound?.sourceSlots.map((slot) => slot.lifecycle)).toEqual(['terminal', 'terminal', 'terminal']);
    expect(settled.reviewRound?.sourceSlots.map((slot) => slot.attemptOrdinal)).toEqual([1, 1, 1]);
    expect(new Set(settled.reviewRound!.sourceSlots.map((slot) => slot.invocationId)).size).toBe(3);
  });


  it('Issue #2748: zero-send retry preserves spacing after independent initial source starts', async () => {
    const storeRoot = tempRoot('opk-gpt-zero-send-spacing-2748-');
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);
    selectProjectCard(storeRoot);
    delete process.env.PACK_GPT_BROWSER_PROJECT_URL;
    process.env.PACK_GPT_BROWSER_PROFILE = path.join(storeRoot, 'browser-profile');
    process.env.PACK_GPT_BROWSER_CDP = 'http://127.0.0.1:9222';
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    const fixtureAttempts: Record<string, Array<{ stdout: string; exitCode: number }>> = {};
    const trace: Array<{ slotId: string; attemptOrdinal: number; invocationId: string; at: number }> = [];
    const started = Date.now();
    const pending = startPackReview(pluralStart(storeRoot, capture, {
      fixtureGptAdmissionReadObservation: () => { throw new Error('sibling admission must not serialize'); },
      fixtureReviewBySourceSlot: fixtureAttempts,
      fixtureAfterGptInvocationBound: ({ slotId, attemptOrdinal, invocationId }: {
        slotId: string; attemptOrdinal: number; invocationId: string;
      }) => {
        trace.push({ slotId, attemptOrdinal, invocationId, at: Date.now() });
        if (slotId === 'source-01' && attemptOrdinal === 1) {
          fixtureAttempts[slotId] = [{ stdout: JSON.stringify({
            schema: 'turn-result/v1', state: 'profile_busy', scope: 'profile',
            cause: 'profile_busy', invocation_id: invocationId, send_count: 0,
          }), exitCode: 13 }];
        } else if (slotId === 'source-01') {
          const first = fixtureAttempts[slotId]?.[0];
          if (!first) throw new Error('missing first zero-send collision fixture');
          fixtureAttempts[slotId] = [first, { stdout: successfulCleanReviewPayload(invocationId), exitCode: 0 }];
        } else {
          fixtureAttempts[slotId] = [{ stdout: successfulCleanReviewPayload(invocationId), exitCode: 0 }];
        }
      },
    }));
    await vi.waitFor(() => expect(trace).toHaveLength(1));
    expect(trace[0]).toMatchObject({ slotId: 'source-01', attemptOrdinal: 1 });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(trace).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(trace).toHaveLength(2));
    expect(trace[1]).toMatchObject({ slotId: 'source-02', attemptOrdinal: 1 });
    await vi.advanceTimersByTimeAsync(30_000);
    await vi.waitFor(() => expect(trace).toHaveLength(3));
    expect(trace[2]).toMatchObject({ slotId: 'source-03', attemptOrdinal: 1 });
    await vi.advanceTimersByTimeAsync(29_000);
    expect(trace).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1_000);
    await vi.waitFor(() => expect(trace).toHaveLength(4));
    expect(trace[3]).toMatchObject({ slotId: 'source-01', attemptOrdinal: 2 });
    expect(trace[1]!.at - trace[0]!.at).toBeGreaterThanOrEqual(30_000);
    expect(trace[2]!.at - trace[1]!.at).toBeGreaterThanOrEqual(30_000);
    expect(trace[3]!.at - trace[2]!.at).toBeGreaterThanOrEqual(30_000);
    expect(new Set(trace.map((entry) => entry.invocationId)).size).toBe(4);
    const result = await pending;
    expect(result.ok).toBe(true);
    const run = getPackReviewRun(String(result.runId), { projectId: 'orchestrator-pack', storeRoot })!;
    expect(run.reviewRound!.sourceSlots.map((slot) => slot.attemptOrdinal)).toEqual([2, 1, 1]);
  });

  it.each([true, false].flatMap((published) => [true, false].map((sendAttempted) => ({ published, sendAttempted }))))(
    'censuses attempted zero-count sources without a second send (published $published, attempt flag $sendAttempted)', async ({ published, sendAttempted }) => {
    const storeRoot = tempRoot('opk-gpt-attempted-zero-census-');
    const capture = path.join(storeRoot, 'github-review.json');
    const invocationLog = path.join(storeRoot, 'invocations.jsonl');
    harnessEnv(storeRoot, capture);
    process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/fixture/project';
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;
    process.env.PACK_REVIEW_RUNNER_INVOCATION_LOG = invocationLog;
    const comments: PackGptSourceGithubComment[] = [];
    const fixtures: Record<string, Array<{ stdout: string; exitCode: number }>> = {};
    const sourceTransport: PackGptSourceCommentTransport = {
      resolveActorLogin: async () => 'browser-gpt-bot',
      listComments: async () => comments,
      getComment: async (id) => comments.find((comment) => comment.id === id)!,
    };
    const censusSlots: string[] = [];
    const result = await startPackReview(pluralStart(storeRoot, capture, {
      fixtureGptSourceCommentTransport: sourceTransport,
      fixtureReviewBySourceSlot: fixtures,
      fixtureAfterGptInvocationBound: ({ slotId, invocationId }: { slotId: string; invocationId: string }) => {
        fixtures[slotId] = [{ stdout: JSON.stringify({
          schema: 'turn-result/v1', state: 'send_failed', scope: 'invocation',
          cause: 'send_delivery_unproven', invocation_id: invocationId, send_count: 0,
          ...(sendAttempted ? { send_attempted: true } : {}),
        }), exitCode: 1 }];
        if (published) {
          const id = 2424000 + comments.length;
          const identity: PackGptSourceIdentity = {
            repository: 'chetwerikoff/orchestrator-pack', prNumber: 1276, headSha: HEAD_A,
            runId: listPackReviewRuns({ projectId: 'orchestrator-pack', storeRoot })[0]!.id, slotId, invocationId,
          };
          comments.push({ id, body: formatPackGptSourceCommentEnvelope(identity, 'NO_FINDINGS'),
            actorLogin: 'browser-gpt-bot', createdAt: '2026-08-29T03:01:00.000Z', updatedAt: '2026-08-29T03:01:00.000Z',
            url: `https://github.com/chetwerikoff/orchestrator-pack/pull/1276#issuecomment-${id}`,
            issueUrl: 'https://api.github.com/repos/chetwerikoff/orchestrator-pack/issues/1276',
          });
        }
      },
      fixtureBeforeGptSourceCommentCensus: ({ slotId }: { slotId: string }) => { censusSlots.push(slotId); },
    }));
    const run = getPackReviewRun(String(result.runId), { projectId: 'orchestrator-pack', storeRoot });
    expect(censusSlots).toEqual(['source-01', 'source-02', 'source-03']);
    expect(engagementCount(invocationLog)).toBe(3);
    expect(run?.reviewRound?.sourceSlots.map((slot) => slot.attemptOrdinal)).toEqual([1, 1, 1]);
    expect(run?.reviewRound?.sourceSlots.map((slot) => slot.terminalClass), JSON.stringify(result)).toEqual(
      Array(3).fill(published ? 'complete_clean' : sendAttempted ? 'possible_delivery' : 'send_failed:send_delivery_unproven'),
    );
    expect(run?.reviewRound?.sourceSlots.every((slot) => {
      const terminal = slot.terminalResult as any;
      return (published ? terminal.browser_terminal?.send_count : terminal.send_count) === 0;
    })).toBe(true);
    if (published) expect(result).toMatchObject({ status: 'up_to_date', coverage: { completedSourceCount: 3 } });
    },
  );

  it('fails plural fixed-chat configuration before invoking any source', async () => {
    const storeRoot = tempRoot('opk-gpt-fixed-chat-');
    const capture = path.join(storeRoot, 'github-review.json');
    const invocationLog = path.join(storeRoot, 'invocations.jsonl');
    harnessEnv(storeRoot, capture);
    delete process.env.PACK_GPT_BROWSER_PROJECT_URL;
    process.env.PACK_GPT_BROWSER_CHAT_URL = 'https://chatgpt.com/c/fixed';
    process.env.PACK_REVIEW_RUNNER_INVOCATION_LOG = invocationLog;

    const result = await startPackReview(pluralStart(storeRoot, capture));
    expect(result).toMatchObject({ ok: false, created: false, reused: false });
    expect(String(result.reason)).toMatch(/plural GPT review forbids a fixed chat URL/);
    expect(engagementCount(invocationLog)).toBe(0);
    expect(() => readFileSync(capture, 'utf8')).toThrow();
  });

  it('rejects terminal-evidence-free clean payloads and keeps sibling outcomes', async () => {
    const storeRoot = tempRoot('opk-gpt-prelaunch-failure-');
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);
    process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/fixture/project';
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;

    const result = await startPackReview(pluralStart(storeRoot, capture, {
      fixtureReviewBySourceSlot: {
        'source-01': [{ stdout: cleanTerminalPayload() }],
        'source-02': [{ stdout: terminalTurnPayload({ state: 'driver_error', cause: 'rate_limit_detected' }), exitCode: 13 }],
        'source-03': [{ stdout: cleanTerminalPayload() }],
      },
    }));
    const run = getPackReviewRun(String(result.runId), { projectId: 'orchestrator-pack', storeRoot });
    expect(run?.reviewRound?.sourceSlots.map((slot) => slot.terminalClass)).toEqual([
      'reviewer_output_malformed',
      'driver_error:rate_limit_detected',
      'reviewer_output_malformed',
    ]);
    expect(run?.reviewRound?.sourceSlots.map((slot) => slot.attemptOrdinal)).toEqual([1, 1, 1]);
    expect(run?.reviewRound?.sourceSlots).toHaveLength(3);
  });

  it('does not relay or publish while an earlier source is terminal and siblings are pending', async () => {
    const storeRoot = tempRoot('opk-gpt-no-early-relay-');
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);
    process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/fixture/project';
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;
    const statusStates: string[] = [];
    const notifications: string[] = [];
    const earlyObservations: string[] = [];
    // This timing fixture also expects a final success POST. Model the
    // original credentialed GitHub COMMENTs and canonical REVIEW explicitly:
    // browser-terminal output or a local journal is not public evidence.
    const sourceComments: PackGptSourceGithubComment[] = [];
    const sourceTransport: PackGptSourceCommentTransport = {
      resolveActorLogin: async () => 'browser-gpt-bot',
      listComments: async () => [...sourceComments],
      getComment: async (id) => {
        const found = sourceComments.find((comment) => comment.id === id);
        if (!found) throw new Error('missing synthetic source COMMENT');
        return found;
      },
    };
    const reviews: GithubReviewSummary[] = [];
    const reviewTransport: GithubReviewTransport = {
      resolveActorLogin: async () => 'pack-review-bot',
      listReviews: async () => [...reviews],
      postReview: async ({ body, commitId }) => {
        const id = 127611 + reviews.length;
        const url = `https://github.com/chetwerikoff/orchestrator-pack/pull/1276#pullrequestreview-${id}`;
        reviews.push({
          id, body, commitId, state: 'COMMENTED', userLogin: 'pack-review-bot',
          submittedAt: new Date().toISOString(), url,
        });
        return { id, url };
      },
      dismissReview: async () => { throw new Error('synthetic REVIEW dismissal not authorized'); },
    };

    const result = await startPackReview(pluralStart(storeRoot, capture, {
      fixtureGptSourceCommentTransport: sourceTransport,
      fixtureGithubReviewTransport: reviewTransport,
      fixtureBeforeGptSourceCommentCensus: ({ identity }) => {
        if (sourceComments.some((comment) => comment.body.includes(`invocation=${identity.invocationId}`))) return;
        const ordinal = Number(identity.slotId.slice(-2));
        const id = 127600 + ordinal;
        const createdAt = new Date().toISOString();
        sourceComments.push({
          id, body: formatPackGptSourceCommentEnvelope(identity, 'NO_FINDINGS'),
          actorLogin: 'browser-gpt-bot', createdAt, updatedAt: createdAt,
          url: `https://github.com/chetwerikoff/orchestrator-pack/pull/1276#issuecomment-${id}`,
          issueUrl: 'https://api.github.com/repos/chetwerikoff/orchestrator-pack/issues/1276',
        });
      },
      fixtureRequiredStatusReader: async () => statusStates.at(-1),
      fixtureRequiredStatusWriter: async (request) => {
        statusStates.push(request.state);
      },
      fixtureWorkerNotifier: async (request) => {
        notifications.push(request.message);
        return { state: 'delivered', reason: 'fixture' };
      },
      fixtureAfterGptSourceSlotTerminal: async ({ slotId, round }) => {
        earlyObservations.push(`${slotId}:${round.sourceSlots.filter((slot) => slot.lifecycle === 'terminal').length}`);
        expect(statusStates).toEqual(['pending']);
        expect(notifications).toHaveLength(0);
      },
      fixtureReviewBySourceSlot: {
        'source-01': [{ stdout: successfulCleanReviewPayload('inv-source-01') }],
        'source-02': [{ stdout: successfulCleanReviewPayload('inv-source-02') }],
        'source-03': [{ stdout: successfulCleanReviewPayload('inv-source-03') }],
      },
    }));

    expect(result.ok).toBe(true);
    expect(earlyObservations).toEqual(['source-01:1', 'source-02:2', 'source-03:3']);
    expect(statusStates).toHaveLength(2);
    expect(notifications).toHaveLength(1);
  });

  it('retains disjoint source findings with source-slot attribution', async () => {
    const storeRoot = tempRoot('opk-gpt-finding-union-');
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);
    process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/fixture/project';
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;

    const result = await startPackReview(pluralStart(storeRoot, capture, {
      fixtureReviewBySourceSlot: {
        'source-01': [{ stdout: findingsPayload('finding-01') }],
        'source-02': [{ stdout: findingsPayload('finding-02') }],
        'source-03': [{ stdout: findingsPayload('finding-03') }],
      },
    }));

    const run = getPackReviewRun(String(result.runId), { projectId: 'orchestrator-pack', storeRoot });
    const sourceFindings = run?.reviewRound?.sourceSlots
      .flatMap((slot) => (slot.payload as { findings?: Array<{ title?: string }> } | undefined)?.findings ?? []);
    expect(sourceFindings?.map((finding) => finding.title)).toEqual(['finding-01', 'finding-02', 'finding-03']);
    expect(readFileSync(capture, 'utf8')).toContain('finding-01');
    expect(readFileSync(capture, 'utf8')).toContain('finding-02');
    expect(readFileSync(capture, 'utf8')).toContain('finding-03');
  });

  it('preserves a 2/3 partial after one zero-send source exhausts its retry', async () => {
    const storeRoot = tempRoot('opk-gpt-zero-send-exhausted-');
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);
    process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/fixture/project';
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;

    const result = await startPackReview(pluralStart(storeRoot, capture, {
      fixtureReviewBySourceSlot: {
        'source-01': [{ stdout: successfulCleanReviewPayload('inv-source-01') }],
        'source-02': [
          { stdout: terminalTurnPayload({ state: 'profile_busy', cause: 'profile_busy' }), exitCode: 13 },
          { stdout: terminalTurnPayload({ state: 'profile_busy', cause: 'profile_busy' }), exitCode: 13 },
        ],
        'source-03': [{ stdout: successfulCleanReviewPayload('inv-source-03') }],
      },
    }));

    const run = getPackReviewRun(String(result.runId), { projectId: 'orchestrator-pack', storeRoot });
    const exhausted = run?.reviewRound?.sourceSlots.find((slot) => slot.slotId === 'source-02');
    expect(exhausted).toMatchObject({
      lifecycle: 'terminal',
      attemptOrdinal: 2,
      terminalClass: 'explicit_refusal:zero_send_collision_exhausted',
    });
    expect(result).toMatchObject({
      ok: true,
      status: 'reviewing',
      reason: 'gpt_sources_partial_pending_reconcile:2/3',
      coverage: {
        kind: 'partial',
        completedSourceCount: 2,
        cardinality: 3,
      },
    });
    expect(run?.status).toBe('reviewing');
    expect(run?.failureReason).toBeUndefined();
    expect(run?.reviewRound?.settledSourceCount).toBeUndefined();
    expect(run?.reviewVerdict).toBeUndefined();
    expect(() => readFileSync(capture, 'utf8')).toThrow();
  });

  function markFixtureRunnerDead(storeRoot: string, runId: string) {
    process.env.PACK_REVIEW_RUN_STALE_MINUTES = '2';
    updatePackReviewRun(runId, { runnerPid: 2147483647 }, {
      projectId: 'orchestrator-pack', storeRoot, now: new Date(Date.now() - 5 * 60_000),
    });
  }

  it('continues the same durable GPT round and relaunches only unresolved source slots', async () => {
    const storeRoot = tempRoot('opk-gpt-same-round-continuation-');
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);
    process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/fixture/project';
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;

    const first = await startPackReview(pluralStart(storeRoot, capture, {
      fixtureReviewBySourceSlot: {
        'source-01': [{ stdout: successfulCleanReviewPayload('inv-source-01') }],
        'source-02': [
          { stdout: terminalTurnPayload({ state: 'profile_busy', cause: 'profile_busy' }), exitCode: 13 },
          { stdout: terminalTurnPayload({ state: 'profile_busy', cause: 'profile_busy' }), exitCode: 13 },
        ],
        'source-03': [{ stdout: successfulCleanReviewPayload('inv-source-03') }],
      },
    }));
    expect(first).toMatchObject({
      ok: true,
      status: 'reviewing',
      coverage: { kind: 'partial', completedSourceCount: 2, cardinality: 3 },
    });
    const firstRunId = String(first.runId);
    const before = getPackReviewRun(firstRunId, { projectId: 'orchestrator-pack', storeRoot });
    expect(before?.reviewRound?.sourceSlots.map((slot) => slot.attemptOrdinal)).toEqual([1, 2, 1]);
    const completedBefore = before!.reviewRound!.sourceSlots
      .filter((slot) => slot.slotId !== 'source-02')
      .map((slot) => ({ slotId: slot.slotId, invocationId: slot.invocationId, payload: slot.payload }));
    const replacedBefore = before!.reviewRound!.sourceSlots.find((slot) => slot.slotId === 'source-02')!;

    markFixtureRunnerDead(storeRoot, firstRunId);
    const relaunched: string[] = [];
    const second = await startPackReview(pluralStart(storeRoot, capture, {
      preacquiredClaim: ownedFixtureReviewStartClaim(storeRoot, 1276, HEAD_A),
      fixtureGptAttemptObserver: async () => ({
        state: 'replacement_eligible' as const,
        replacementEligible: true,
        slotId: 'source-02',
      }),
      fixtureAfterGptInvocationBound: async ({ slotId }) => { relaunched.push(slotId); },
      fixtureReviewBySourceSlot: {
        'source-02': [{ stdout: successfulCleanReviewPayload('inv-source-02-replacement') }],
      },
    }));

    expect(second.ok).toBe(true);
    expect(second.runId).toBe(firstRunId);
    expect(relaunched).toEqual(['source-02']);
    const after = getPackReviewRun(firstRunId, { projectId: 'orchestrator-pack', storeRoot });
    expect(after?.reviewRound?.sourceSlots.map((slot) => slot.attemptOrdinal)).toEqual([1, 3, 1]);
    const replacedAfter = after!.reviewRound!.sourceSlots.find((slot) => slot.slotId === 'source-02')!;
    expect(replacedAfter.invocationId).not.toBe(replacedBefore.invocationId);
    expect(replacedAfter.attemptHistory).toEqual([{
      invocationId: replacedBefore.invocationId,
      attemptOrdinal: replacedBefore.attemptOrdinal,
      terminalClass: replacedBefore.terminalClass,
    }]);
    expect(after?.reviewRound?.sourceSlots.every((slot) => slot.terminalClass === 'complete_clean')).toBe(true);
    expect(after!.reviewRound!.sourceSlots
      .filter((slot) => slot.slotId !== 'source-02')
      .map((slot) => ({ slotId: slot.slotId, invocationId: slot.invocationId, payload: slot.payload })))
      .toEqual(completedBefore);
  });
  it('does not let an unverdicted same-round GPT run on an older head block a run on the current head', async () => {
    const storeRoot = tempRoot('opk-gpt-same-round-other-head-');
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);
    process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/fixture/project';
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;

    const first = await startPackReview(pluralStart(storeRoot, capture, {
      fixtureReviewBySourceSlot: {
        'source-01': [{ stdout: successfulCleanReviewPayload('inv-source-01') }],
        'source-02': [
          { stdout: terminalTurnPayload({ state: 'profile_busy', cause: 'profile_busy' }), exitCode: 13 },
          { stdout: terminalTurnPayload({ state: 'profile_busy', cause: 'profile_busy' }), exitCode: 13 },
        ],
        'source-03': [{ stdout: successfulCleanReviewPayload('inv-source-03') }],
      },
    }));
    expect(first).toMatchObject({ ok: true, status: 'reviewing' });
    const firstRunId = String(first.runId);
    markFixtureRunnerDead(storeRoot, firstRunId);
    const recoveryObserver = async () => ({
      state: 'reply_recovery_required' as const,
      replacementEligible: false,
    });

    const sameHead = await startPackReview(pluralStart(storeRoot, capture, {
      preacquiredClaim: ownedFixtureReviewStartClaim(storeRoot, 1276, HEAD_A),
      fixtureGptAttemptObserver: recoveryObserver,
    }));
    expect(sameHead).toMatchObject({
      ok: false,
      reused: true,
      reason: 'reply_recovery_required',
      runId: firstRunId,
    });

    const newHead = await startPackReview(pluralStart(storeRoot, capture, {
      preacquiredClaim: ownedFixtureReviewStartClaim(storeRoot, 1276, HEAD_B),
      headSha: HEAD_B,
      fixtureCurrentPrHeadSha: HEAD_B,
      fixturePostReviewHeadSha: HEAD_B,
      fixtureGptAttemptObserver: recoveryObserver,
      fixtureReviewBySourceSlot: {
        'source-01': [{ stdout: successfulCleanReviewPayload('inv-b-source-01') }],
        'source-02': [{ stdout: successfulCleanReviewPayload('inv-b-source-02') }],
        'source-03': [{ stdout: successfulCleanReviewPayload('inv-b-source-03') }],
      },
    }));
    expect(newHead.reason).not.toBe('reply_recovery_required');
    expect(newHead.created).toBe(true);
    expect(newHead.runId).not.toBe(firstRunId);
    expect(getPackReviewRun(String(newHead.runId), { projectId: 'orchestrator-pack', storeRoot })?.targetSha)
      .toBe(HEAD_B);
  });

  it('does not relaunch an unresolved GPT sibling whose own replacement gate is still closed', async () => {
    const storeRoot = tempRoot('opk-gpt-slot-scoped-replacement-');
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);
    process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/fixture/project';
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;

    const blocked = (invocationId: string) => ({
      stdout: terminalTurnPayload({ state: 'profile_busy', cause: 'profile_busy', invocationId }),
      exitCode: 13,
    });
    const first = await startPackReview(pluralStart(storeRoot, capture, {
      fixtureReviewBySourceSlot: {
        'source-01': [blocked('inv-source-01-a'), blocked('inv-source-01-b')],
        'source-02': [blocked('inv-source-02-a'), blocked('inv-source-02-b')],
        'source-03': [{ stdout: successfulCleanReviewPayload('inv-source-03') }],
      },
    }));
    expect(first).toMatchObject({
      ok: true,
      status: 'reviewing',
      coverage: { kind: 'partial', completedSourceCount: 1, cardinality: 3 },
    });
    const firstRunId = String(first.runId);
    const before = getPackReviewRun(firstRunId, { projectId: 'orchestrator-pack', storeRoot });
    const protectedSibling = before!.reviewRound!.sourceSlots.find((slot) => slot.slotId === 'source-02')!;

    // The prior runner has actually stopped. A live first-run owner would
    // correctly refuse replacement before the per-slot gate is considered.
    markFixtureRunnerDead(storeRoot, firstRunId);
    const relaunched: string[] = [];
    const second = await startPackReview(pluralStart(storeRoot, capture, {
      preacquiredClaim: ownedFixtureReviewStartClaim(storeRoot, 1276, HEAD_A),
      fixtureGptAttemptObserver: async () => ({
        state: 'replacement_eligible' as const,
        replacementEligible: true,
        slotId: 'source-01',
        replacementEligibleSlotIds: ['source-01'],
      }),
      fixtureAfterGptInvocationBound: async ({ slotId }) => { relaunched.push(slotId); },
      fixtureReviewBySourceSlot: {
        'source-01': [{ stdout: successfulCleanReviewPayload('inv-source-01-replacement') }],
      },
    }));

    expect(second.ok, JSON.stringify(second)).toBe(true);
    expect(second.runId).toBe(firstRunId);
    expect(relaunched).toEqual(['source-01']);
    const after = getPackReviewRun(firstRunId, { projectId: 'orchestrator-pack', storeRoot });
    const stillProtected = after!.reviewRound!.sourceSlots.find((slot) => slot.slotId === 'source-02')!;
    expect(stillProtected.attemptOrdinal).toBe(protectedSibling.attemptOrdinal);
    expect(stillProtected.invocationId).toBe(protectedSibling.invocationId);
    expect(stillProtected.terminalClass).toBe(protectedSibling.terminalClass);
  });

  /** Start with already-credentialed immutable complete slots, instead of
   * retroactively rewriting terminalResult on a finished harness run. */
  async function seededCredentialedPartial(completedCount: number) {
    const storeRoot = tempRoot('opk-gpt-credentialed-partial-');
    harnessEnv(storeRoot, path.join(storeRoot, 'github-review.json'));
    process.env.PACK_REVIEW_RUN_STALE_MINUTES = '2';
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-27T10:00:00.000Z'));
    const options = { projectId: 'orchestrator-pack', storeRoot };
    const repository = 'chetwerikoff/orchestrator-pack';
    const issueBody = [String.fromCharCode(96).repeat(3) + 'complexity-tier',
      'tier: T1', String.fromCharCode(96).repeat(3)].join('\n');
    const authority = initializePackReviewAuthority({
      prNumber: 1276, headSha: HEAD_A, tier: 'T1',
      capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION, options: { storeRoot },
    });
    const planned = plannedStoredGptRound();
    planned.boundIssueSnapshotDigest = computeBoundIssueSnapshotHash(issueBody);
    const created = createPackReviewRun({
      ...options, prNumber: 1276, headSha: HEAD_A,
      trustedPackRoot: repoRoot, sourceRepoRoot: repoRoot,
      canonicalRepository: repository,
      reviewCycleId: authority.cycle!.cycleId, logicalRoundOrdinal: 1,
      logicalRoundCap: 1, resolvedReviewer: 'gpt',
      automaticBudgetDisposition: 'consume', reviewRound: planned,
    }).run;
    const sourceSlots = planned.sourceSlots.map((slot, index) => {
      const invocationId = '12761276-1276-4276-8276-' + String(index + 1).padStart(12, '0');
      const completed = index < completedCount;
      return {
        ...slot, lifecycle: 'terminal' as const,
        invocationId, attemptOrdinal: 1,
        admissionStartedAtUtc: '2026-08-27T10:00:00.000Z',
        terminalClass: completed ? 'complete_clean' : 'driver_error:connect_over_cdp_failed',
        terminalResult: storedTerminalTurnResult(invocationId, completed
          ? {} : {
            state: 'driver_error', cause: 'connect_over_cdp_failed',
            send_count: 0, send_attempted: false,
          }),
        ...(completed ? { payload: { verdict: 'clean' as const, findingCount: 0, findings: [] } } : {}),
      };
    });
    const evidence = await credentialFixtureCompleteSources({
      id: created.id, targetSha: HEAD_A,
      reviewRound: { ...planned, sourceSlots },
    }, 1276);
    updatePackReviewRun(created.id, {
      reviewRound: evidence.reviewRound, status: 'reviewing',
      latestRunStatus: 'reviewing', runnerPid: 2147483647,
    }, options);
    vi.setSystemTime(new Date('2026-08-27T10:05:00.000Z'));
    const reconcileInput: Parameters<typeof reconcileStalePackReviewRuns>[0] = {
      ...options, repoSlug: repository, sourceRepoRoot: repoRoot,
      prNumber: 1276, fixtureCurrentPrHeadSha: HEAD_A,
      fixtureGptSourceCommentTransport: evidence.transport,
    };
    return { ...options, runId: created.id, reconcileInput };
  }

  it('fails an explicitly reconciled 1/3 partial after grace with the recovery reason', async () => {
    const f = await seededCredentialedPartial(1);
    const statuses: Array<{ state: string; description?: string }> = [];
    const reconciliation = await reconcileStalePackReviewRuns({
      ...f.reconcileInput, immediate: true,
      fixtureRequiredStatusWriter: async (request) => {
        statuses.push({ state: request.state, description: request.description });
      },
    });
    expect(reconciliation.results).toEqual(expect.arrayContaining([
      expect.objectContaining({
        runId: f.runId, terminalized: true, statusReconciled: true,
        reason: 'gpt_sources_incomplete_after_grace:1/3',
        status: 'failed',
        coverage: expect.objectContaining({
          kind: 'partial', completedSourceCount: 1, cardinality: 3,
        }),
      }),
    ]));
    expect(getPackReviewRun(f.runId, { projectId: 'orchestrator-pack', storeRoot: f.storeRoot })).toMatchObject({
      status: 'failed', failureReason: 'gpt_sources_incomplete_after_grace:1/3',
    });
    expect(statuses.map((request) => request.state)).toEqual(['error']);
    expect(statuses.at(-1)?.description).toContain('partial source evidence (1/3)');
    expect(readPackReviewAuthority(1276, { storeRoot: f.storeRoot })?.cycle?.consumedRoundOrdinals).toEqual([]);
  });

  it.each([1, 2])('does not let non-immediate stale reconciliation settle an ordinary %i/3 partial after grace', async (completedCount) => {
    const f = await seededCredentialedPartial(completedCount);
    const reconciliation = await reconcileStalePackReviewRuns({
      ...f.reconcileInput, settlePartialAfterGrace: false,
      fixtureRequiredStatusWriter: async () => {},
    });
    expect(reconciliation.results).toEqual(expect.arrayContaining([
      expect.objectContaining({
        runId: f.runId, terminalized: false, statusReconciled: false,
        reason: 'gpt_partial_requires_explicit_immediate_reconcile',
        coverage: expect.objectContaining({
          kind: 'partial', completedSourceCount: completedCount, cardinality: 3,
        }),
      }),
    ]));
    const after = getPackReviewRun(f.runId, { projectId: 'orchestrator-pack', storeRoot: f.storeRoot });
    expect(after?.status).toBe('reviewing');
    expect(after?.reviewRound?.settledSourceCount).toBeUndefined();
  });

  it('keeps a possible-delivery source non-retryable while preserving 2/3 partial evidence', async () => {
    const storeRoot = tempRoot('opk-gpt-possible-delivery-');
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);
    selectProjectCard(storeRoot);
    delete process.env.PACK_GPT_BROWSER_PROJECT_URL;
    process.env.PACK_GPT_BROWSER_PROFILE = path.join(storeRoot, 'browser-profile');
    process.env.PACK_GPT_BROWSER_CDP = 'http://127.0.0.1:9222';

    const result = await startPackReview(pluralStart(storeRoot, capture, {
      fixtureReviewBySourceSlot: {
        'source-01': [{ stdout: successfulCleanReviewPayload('inv-source-01') }],
        'source-02': [{ stdout: terminalTurnPayload({ state: 'driver_error', cause: 'browser_lost', sendCount: 1 }), exitCode: 13 }],
        'source-03': [{ stdout: successfulCleanReviewPayload('inv-source-03') }],
      },
    }));

    const run = getPackReviewRun(String(result.runId), { projectId: 'orchestrator-pack', storeRoot });
    const uncertain = run?.reviewRound?.sourceSlots.find((slot) => slot.slotId === 'source-02');
    expect(uncertain?.terminalClass).toBe('possible_delivery');
    expect(uncertain?.attemptOrdinal).toBe(1);
    expect(uncertain?.launchProfileKey).toMatch(/^profile-[0-9a-f]{32}$/);
    expect(uncertain?.launchCdpUrl).toBe('http://127.0.0.1:9222');
    expect(result).toMatchObject({
      ok: true,
      status: 'reviewing',
      reason: 'gpt_sources_partial_pending_reconcile:2/3',
      coverage: {
        kind: 'partial',
        completedSourceCount: 2,
        cardinality: 3,
      },
    });
    expect(run?.status).toBe('reviewing');
    expect(run?.failureReason).toBeUndefined();
    expect(run?.reviewRound?.settledSourceCount).toBeUndefined();
    expect(run?.reviewVerdict).toBeUndefined();
    expect(() => readFileSync(capture, 'utf8')).toThrow();
  });

  it('does not let an ordinary blocking finding shorten the pre-grace 3/3 census', async () => {
    const storeRoot = tempRoot('opk-gpt-blocking-partial-');
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);
    process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/fixture/project';
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;

    const result = await startPackReview(pluralStart(storeRoot, capture, {
      fixtureRequiredStatusWriter: async () => {},
      fixtureReviewBySourceSlot: {
        'source-01': [{ stdout: findingsPayload('real-blocker') }],
        'source-02': [
          { stdout: terminalTurnPayload({ state: 'profile_busy', cause: 'profile_busy' }), exitCode: 13 },
          { stdout: terminalTurnPayload({ state: 'profile_busy', cause: 'profile_busy' }), exitCode: 13 },
        ],
        'source-03': [{ stdout: successfulCleanReviewPayload('inv-source-03') }],
      },
    }));

    expect(result).toMatchObject({
      ok: true,
      status: 'reviewing',
      reason: 'gpt_sources_partial_pending_reconcile:2/3',
      coverage: {
        kind: 'partial',
        completedSourceCount: 2,
        cardinality: 3,
      },
    });
    const run = getPackReviewRun(String(result.runId), { projectId: 'orchestrator-pack', storeRoot });
    expect(run?.reviewVerdict).toBeUndefined();
    expect(run?.reviewRound?.settledSourceCount).toBeUndefined();
    expect(() => readFileSync(capture, 'utf8')).toThrow();
  });

  it('aggregates all findings when 3/3 sources finish before grace', async () => {
    const storeRoot = tempRoot('opk-gpt-blocking-full-census-');
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);
    process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/fixture/project';
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;

    const result = await startPackReview(pluralStart(storeRoot, capture, {
      fixtureRequiredStatusWriter: async () => {},
      fixtureReviewBySourceSlot: {
        'source-01': [{ stdout: findingsPayload('blocker-one') }],
        'source-02': [{ stdout: findingsPayload('blocker-two') }],
        'source-03': [{ stdout: successfulCleanReviewPayload('inv-source-03') }],
      },
    }));

    expect(result).toMatchObject({
      ok: true,
      status: 'changes_requested',
      coverage: { kind: 'complete', completedSourceCount: 3, cardinality: 3 },
    });
    const run = getPackReviewRun(String(result.runId), { projectId: 'orchestrator-pack', storeRoot });
    expect(run?.reviewRound?.settledSourceCount).toBe(3);
    expect(run?.findingCount).toBe(2);
    const posted = readFileSync(capture, 'utf8');
    expect(posted).toContain('blocker-one');
    expect(posted).toContain('blocker-two');
    expect(posted).not.toContain('degraded after timeout');
  });

  it.each([
    ['harvest_failed', 'harvest_failed', successfulCleanReviewPayload('inv-source-01')],
    ['no_reply', 'no_reply', successfulCleanReviewPayload('inv-source-01')],
    ['forbidden_verdict_envelope', 'forbidden_verdict_envelope', successfulCleanReviewPayload('inv-source-01')],
    ['harvest_failed with non-blocking finding', 'harvest_failed', findingsPayload('non-blocking-real', 'non-blocking')],
  ] as const)('publishes diagnostic COMMENT and terminal error for %s without synthetic code findings', async (_name, harvestClass, sourceOne) => {
    const storeRoot = tempRoot('opk-gpt-harvest-incident-');
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);
    process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/fixture/project';
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;
    const statusStates: string[] = [];

    const result = await startPackReview(pluralStart(storeRoot, capture, {
      fixtureRequiredStatusWriter: async (request) => {
        statusStates.push(request.state);
      },
      fixtureReviewBySourceSlot: {
        'source-01': [{ stdout: sourceOne }],
        'source-02': [{ stdout: harvestTerminalPayload('inv-source-02', harvestClass), exitCode: 1 }],
        'source-03': [{ stdout: successfulCleanReviewPayload('inv-source-03') }],
      },
    }));

    const run = getPackReviewRun(String(result.runId), { projectId: 'orchestrator-pack', storeRoot });
    expect(result).toMatchObject({ ok: false, status: 'failed', reason: 'harvest_failed' });
    expect(run?.reviewVerdict).toBeUndefined();
    expect(statusStates).toEqual(['pending', 'error']);
    const posted = readFileSync(capture, 'utf8');
    expect(posted).toContain('Review harvest incidents');
    expect(posted).toContain('source-02');
    expect(run?.reviewRound?.sourceSlots[1]?.terminalClass).toBe(harvestClass);
    expect(run?.reviewRound?.sourceSlots[1]?.terminalResult).toMatchObject({
      review_evidence: expect.objectContaining({
        adapterPromptPath: '/fixture/gpt-evidence/inv-source-02/adapter-prompt.txt',
      }),
    });
    expect(posted).toContain(harvestClass);
    expect(posted).toContain('/fixture/gpt-evidence/inv-source-02/adapter-prompt.txt');
    expect(posted).not.toContain('GPT source source-02 did not complete');
  });

  it('keeps ordinary partial blockers pending under the same severity semantics as delivery classification', async () => {
    const storeRoot = tempRoot('opk-gpt-critical-blocking-partial-');
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);
    process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/fixture/project';
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;

    const result = await startPackReview(pluralStart(storeRoot, capture, {
      fixtureReviewBySourceSlot: {
        'source-01': [{ stdout: findingsPayload('critical-blocker', 'critical') }],
        'source-02': [
          { stdout: terminalTurnPayload({ state: 'profile_busy', cause: 'profile_busy' }), exitCode: 13 },
          { stdout: terminalTurnPayload({ state: 'profile_busy', cause: 'profile_busy' }), exitCode: 13 },
        ],
        'source-03': [{ stdout: successfulCleanReviewPayload('inv-source-03') }],
      },
    }));

    expect(result).toMatchObject({
      ok: true,
      status: 'reviewing',
      reason: 'gpt_sources_partial_pending_reconcile:2/3',
      coverage: { kind: 'partial', completedSourceCount: 2, cardinality: 3 },
    });
    expect(getPackReviewRun(String(result.runId), {
      projectId: 'orchestrator-pack',
      storeRoot,
    })?.reviewVerdict).toBeUndefined();
  });

  it.each([
    'harvest_failed',
    'no_reply',
    'forbidden_verdict_envelope',
  ] as const)('keeps real blocking findings pending when %s leaves the census partial', async (harvestClass) => {
    const storeRoot = tempRoot('opk-gpt-harvest-blocking-');
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);
    process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/fixture/project';
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;

    const result = await startPackReview(pluralStart(storeRoot, capture, {
      fixtureReviewBySourceSlot: {
        'source-01': [{ stdout: findingsPayload('real-blocker') }],
        'source-02': [{ stdout: harvestTerminalPayload('inv-source-02', harvestClass), exitCode: 1 }],
        'source-03': [{ stdout: successfulCleanReviewPayload('inv-source-03') }],
      },
    }));

    const run = getPackReviewRun(String(result.runId), { projectId: 'orchestrator-pack', storeRoot });
    expect(result).toMatchObject({
      ok: true,
      status: 'reviewing',
      reason: 'gpt_sources_partial_pending_reconcile:2/3',
      coverage: { kind: 'partial', completedSourceCount: 2, cardinality: 3 },
    });
    expect(run?.reviewVerdict).toBeUndefined();
    expect(run?.findingCount).toBeUndefined();
    expect(run?.reviewRound?.settledSourceCount).toBeUndefined();
    expect(run?.reviewRound?.sourceSlots[1]?.terminalClass).toBe(harvestClass);
    expect(() => readFileSync(capture, 'utf8')).toThrow();
  });

  it('terminalizes launched slots as possible-delivery evidence on stale recovery', () => {
    const storeRoot = tempRoot('opk-gpt-stale-round-');
    const created = createPackReviewRun({
      projectId: 'orchestrator-pack',
      storeRoot,
      prNumber: 1276,
      headSha: HEAD_A,
      trustedPackRoot: repoRoot,
      sourceRepoRoot: repoRoot,
    });
    const reviewRound = {
      schema: 'pack-review-gpt-round/v1' as const,
      reviewer: 'gpt' as const,
      tier: 'T1' as const,
      roundOrdinal: 1,
      cardinality: 3,
      issueNumber: 1276,
      boundIssueSnapshotDigest: 'fixture-digest',
      sourceSlots: [
        terminalStoredSlot({ slotId: 'source-01', ordinal: 1, lifecycle: 'planned' }),
        { slotId: 'source-02', ordinal: 2, lifecycle: 'invocation_started' as const, invocationId: 'inv-02' },
        { slotId: 'source-03', ordinal: 3, lifecycle: 'planned' as const },
      ],
    };
    updatePackReviewRun(created.run.id, { runnerPid: 999999, reviewRound }, { projectId: 'orchestrator-pack', storeRoot });

    const recovered = terminalizePackReviewStaleRun(created.run.id, {
      projectId: 'orchestrator-pack',
      storeRoot,
      now: new Date(Date.now() + 11 * 60_000),
    });

    expect(recovered.changed).toBe(true);
    expect(recovered.run.status).toBe('failed');
    expect(recovered.run.reviewRound?.sourceSlots[1]).toMatchObject({
      lifecycle: 'terminal',
      terminalClass: 'possible_delivery/missing_result',
      terminalResult: { noResend: true },
    });
    expect(recovered.run.reviewRound?.sourceSlots[2]).toMatchObject({
      lifecycle: 'terminal',
      terminalClass: 'pre_launch_interrupted',
      terminalResult: { noResend: true },
    });
  });
});

function storedTerminalTurnResult(
  invocationId: string,
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    schema: 'turn-result/v1',
    state: 'ok',
    scope: 'invocation',
    cause: 'completed_page_only',
    invocation_id: invocationId,
    send_count: 1,
    ...overrides,
  };
}

function storedGptRound(): PackReviewGptRoundRecord {
  return {
    schema: 'pack-review-gpt-round/v1',
    reviewer: 'gpt',
    tier: 'T1',
    roundOrdinal: 1,
    cardinality: 3,
    issueNumber: 1276,
    boundIssueSnapshotDigest: 'fixture-digest',
    sourceSlots: Array.from({ length: 3 }, (_, index) => terminalStoredSlot({
      slotId: `source-${String(index + 1).padStart(2, '0')}`,
      ordinal: index + 1,
      lifecycle: 'planned',
    })),
  };
}

describe('GPT run-store source-slot identity validation (Issue #1276 scenario 23)', () => {
  it('rejects malformed source census on create, update, read, and terminal settlement', () => {
    const malformedCases: Array<{
      name: string;
      mutate: (round: PackReviewGptRoundRecord) => void;
    }> = [
      {
        name: 'missing slot',
        mutate: (round) => { round.sourceSlots.pop(); },
      },
      {
        name: 'duplicate slot identity',
        mutate: (round) => { round.sourceSlots[1] = { ...round.sourceSlots[0]! }; },
      },
      {
        name: 'missing slot id',
        mutate: (round) => { round.sourceSlots[1]!.slotId = ''; },
      },
      {
        name: 'unbound slot id',
        mutate: (round) => { round.sourceSlots[1]!.slotId = 'source-99'; },
      },
      {
        name: 'ordinal outside cardinality',
        mutate: (round) => { round.sourceSlots[1]!.ordinal = 4; },
      },
      {
        name: 'duplicate invocation identity',
        mutate: (round) => { round.sourceSlots[1]!.invocationId = round.sourceSlots[0]!.invocationId; },
      },
    ];

    for (const malformedCase of malformedCases) {
      const storeRoot = tempRoot(`opk-gpt-source-id-${malformedCase.name.replaceAll(' ', '-')}-`);
      const reviewRound = storedGptRound();
      malformedCase.mutate(reviewRound);
      expect(() => createPackReviewRun({
        projectId: 'orchestrator-pack',
        storeRoot,
        prNumber: 1276,
        headSha: HEAD_A,
        trustedPackRoot: repoRoot,
        sourceRepoRoot: repoRoot,
        reviewRound,
      }), malformedCase.name).toThrow(/reviewRound|sourceSlots|slotId|ordinal|invocationId/);
    }

    const storeRoot = tempRoot('opk-gpt-source-id-boundary-');
    const created = createPackReviewRun({
      projectId: 'orchestrator-pack',
      storeRoot,
      prNumber: 1276,
      headSha: HEAD_A,
      trustedPackRoot: repoRoot,
      sourceRepoRoot: repoRoot,
      reviewRound: storedGptRound(),
    });

    const missingSlotRound = storedGptRound();
    missingSlotRound.sourceSlots.pop();
    expect(() => updatePackReviewRun(
      created.run.id,
      { reviewRound: missingSlotRound },
      { projectId: 'orchestrator-pack', storeRoot },
    )).toThrow(/sourceSlots cardinality mismatch/);

    const duplicateInvocationRound = storedGptRound();
    duplicateInvocationRound.sourceSlots[1]!.invocationId = duplicateInvocationRound.sourceSlots[0]!.invocationId;
    expect(() => setPackReviewRunTerminal(
      created.run.id,
      'commented',
      { reviewRound: duplicateInvocationRound },
      { projectId: 'orchestrator-pack', storeRoot },
    )).toThrow(/duplicate invocationId/);
    expect(getPackReviewRun(created.run.id, { projectId: 'orchestrator-pack', storeRoot })?.status).toBe('queued');

    const recordPath = path.join(storeRoot, 'runs', `${created.run.id}.json`);
    const raw = JSON.parse(readFileSync(recordPath, 'utf8')) as { reviewRound: PackReviewGptRoundRecord };
    raw.reviewRound.sourceSlots[1]!.slotId = 'source-99';
    writeFileSync(recordPath, `${JSON.stringify(raw)}\n`, 'utf8');
    expect(() => getPackReviewRun(created.run.id, {
      projectId: 'orchestrator-pack',
      storeRoot,
    })).toThrow(/not bound to ordinal/);
  });
});

function plannedStoredGptRound(): PackReviewGptRoundRecord {
  const round = storedGptRound();
  round.sourceSlots = round.sourceSlots.map((slot) => ({
    slotId: slot.slotId,
    ordinal: slot.ordinal,
    lifecycle: 'planned',
  }));
  return round;
}

function terminalStoredSlot(slot: PackReviewGptRoundRecord['sourceSlots'][number]) {
  const invocationId = `inv-${slot.ordinal}`;
  return {
    ...slot,
    lifecycle: 'terminal' as const,
    invocationId,
    attemptOrdinal: 1,
    terminalClass: 'complete_clean',
    terminalResult: storedTerminalTurnResult(invocationId),
    payload: { verdict: 'clean', findingCount: 0, findings: [] },
  };
}

function terminalClassOnlyStoredGptRound(): PackReviewGptRoundRecord {
  const round = plannedStoredGptRound();
  round.sourceSlots = round.sourceSlots.map((slot) => ({
    ...slot,
    lifecycle: 'terminal',
    invocationId: `inv-${slot.ordinal}`,
    attemptOrdinal: 1,
    terminalClass: 'complete_clean',
  }));
  return round;
}

describe('GPT run-store terminal evidence validation (Issue #1276 r08)', () => {
  it.each(['attempted_zero', 'positive_count', 'bare_zero', 'foreign_invocation', 'ok_state', 'with_payload', 'complete_zero'] as const)(
    'persists only bound truthful possible-delivery evidence: %s', (scenario) => {
      const storeRoot = tempRoot('opk-gpt-attempted-durable-');
      const options = { projectId: 'orchestrator-pack', storeRoot };
      const created = createPackReviewRun({
        ...options, prNumber: 1276, headSha: HEAD_A, trustedPackRoot: repoRoot, sourceRepoRoot: repoRoot,
        reviewRound: plannedStoredGptRound(),
      }).run;
      const round = plannedStoredGptRound();
      round.sourceSlots[0] = {
        slotId: 'source-01', ordinal: 1, lifecycle: 'terminal', invocationId: 'inv-1', attemptOrdinal: 1,
        terminalClass: scenario === 'complete_zero' ? 'complete_clean' : 'possible_delivery',
        terminalResult: storedTerminalTurnResult(scenario === 'foreign_invocation' ? 'inv-foreign' : 'inv-1', {
          state: scenario === 'ok_state' || scenario === 'complete_zero' ? 'ok' : 'send_failed',
          cause: 'send_delivery_unproven', send_count: scenario === 'positive_count' ? 1 : 0,
          ...(scenario === 'bare_zero' || scenario === 'positive_count' ? {} : { send_attempted: true }),
        }),
        ...(scenario === 'with_payload' || scenario === 'complete_zero' ? { payload: { verdict: 'clean', findingCount: 0, findings: [] } } : {}),
      };
      const write = () => updatePackReviewRun(created.id, { reviewRound: round }, options);
      if (scenario === 'attempted_zero' || scenario === 'positive_count') {
        expect(write).not.toThrow();
        expect(getPackReviewRun(created.id, options)?.reviewRound?.sourceSlots[0]).toMatchObject({
          lifecycle: 'terminal', invocationId: 'inv-1', terminalClass: 'possible_delivery',
          terminalResult: { state: 'send_failed', send_count: scenario === 'positive_count' ? 1 : 0 },
        });
      } else {
        const error = scenario === 'foreign_invocation' ? /invocation_id is not bound/
          : scenario === 'with_payload' ? /non-complete terminal class cannot carry payload/
          : scenario === 'complete_zero' ? /complete_clean requires successful sent/
          : /possible_delivery requires a non-ok/;
        expect(write).toThrow(error);
        expect(getPackReviewRun(created.id, options)?.reviewRound?.sourceSlots[0].lifecycle).toBe('planned');
      }
    },
  );

  it('rejects terminal-class-only slots across create, update, settlement, journal, and read', () => {
    const createRoot = tempRoot('opk-gpt-terminal-evidence-create-');
    expect(() => createPackReviewRun({
      projectId: 'orchestrator-pack',
      storeRoot: createRoot,
      prNumber: 1276,
      headSha: HEAD_A,
      trustedPackRoot: repoRoot,
      sourceRepoRoot: repoRoot,
      reviewRound: terminalClassOnlyStoredGptRound(),
    })).toThrow(/lacks valid terminalResult/);

    const storeRoot = tempRoot('opk-gpt-terminal-evidence-boundaries-');
    const created = createPackReviewRun({
      projectId: 'orchestrator-pack',
      storeRoot,
      prNumber: 1276,
      headSha: HEAD_A,
      trustedPackRoot: repoRoot,
      sourceRepoRoot: repoRoot,
      reviewRound: plannedStoredGptRound(),
    });
    const terminalClassOnly = terminalClassOnlyStoredGptRound();

    expect(() => updatePackReviewRun(
      created.run.id,
      { reviewRound: terminalClassOnly },
      { projectId: 'orchestrator-pack', storeRoot },
    )).toThrow(/lacks valid terminalResult/);
    expect(() => setPackReviewRunTerminal(
      created.run.id,
      'commented',
      {
        reviewRound: terminalClassOnly,
        reviewVerdict: 'clean',
        findingCount: 0,
        findings: [],
      },
      { projectId: 'orchestrator-pack', storeRoot },
    )).toThrow(/lacks valid terminalResult/);
    expect(() => updatePackReviewRun(
      created.run.id,
      {
        reviewRound: terminalClassOnly,
        journalOutcome: {
          state: 'persisted',
          recordedAtUtc: new Date().toISOString(),
          reason: 'fixture',
          idempotencyKey: 'fixture-terminal-evidence',
          attempts: 1,
        },
      },
      { projectId: 'orchestrator-pack', storeRoot },
    )).toThrow(/lacks valid terminalResult/);
    expect(getPackReviewRun(created.run.id, { projectId: 'orchestrator-pack', storeRoot })?.status).toBe('queued');

    const readRoot = tempRoot('opk-gpt-terminal-evidence-read-');
    const readable = createPackReviewRun({
      projectId: 'orchestrator-pack',
      storeRoot: readRoot,
      prNumber: 1276,
      headSha: HEAD_A,
      trustedPackRoot: repoRoot,
      sourceRepoRoot: repoRoot,
      reviewRound: storedGptRound(),
    });
    const recordPath = path.join(readRoot, 'runs', `${readable.run.id}.json`);
    const raw = JSON.parse(readFileSync(recordPath, 'utf8')) as { reviewRound: PackReviewGptRoundRecord };
    delete raw.reviewRound.sourceSlots[0]!.terminalResult;
    writeFileSync(recordPath, `${JSON.stringify(raw)}\n`, 'utf8');
    expect(() => getPackReviewRun(readable.run.id, {
      projectId: 'orchestrator-pack',
      storeRoot: readRoot,
    })).toThrow(/lacks valid terminalResult/);
  });

  it('rejects malformed and class-inconsistent terminal evidence', () => {
    const malformedCases: Array<{
      name: string;
      mutate: (round: PackReviewGptRoundRecord) => void;
    }> = [
      {
        name: 'malformed turn result',
        mutate: (round) => {
          round.sourceSlots[0]!.terminalResult = { schema: 'turn-result/v1', state: 'ok' };
        },
      },
      {
        name: 'complete clean without a successful send',
        mutate: (round) => {
          const slot = round.sourceSlots[0]!;
          slot.terminalResult = storedTerminalTurnResult(slot.invocationId!, { send_count: 0 });
        },
      },
      {
        name: 'complete clean with findings payload',
        mutate: (round) => {
          round.sourceSlots[0]!.payload = {
            verdict: 'findings',
            findingCount: 1,
            findings: [{ title: 'unexpected' }],
          };
        },
      },
      {
        name: 'complete findings with clean payload',
        mutate: (round) => {
          round.sourceSlots[0]!.terminalClass = 'complete_findings';
        },
      },
      {
        name: 'non-complete class carrying complete payload',
        mutate: (round) => {
          round.sourceSlots[0]!.terminalClass = 'possible_delivery';
        },
      },
      {
        name: 'terminal class mismatched to turn result',
        mutate: (round) => {
          const slot = round.sourceSlots[0]!;
          slot.terminalClass = 'driver_error:rate_limit_detected';
          slot.payload = undefined;
          slot.terminalResult = storedTerminalTurnResult(slot.invocationId!, {
            state: 'profile_busy',
            scope: 'profile',
            cause: 'profile_busy',
            send_count: 0,
          });
        },
      },
      {
        name: 'unsupported synthetic evidence',
        mutate: (round) => {
          round.sourceSlots[0]!.terminalResult = { kind: 'completed', sendCount: 1 };
        },
      },
    ];

    for (const malformedCase of malformedCases) {
      const storeRoot = tempRoot(`opk-gpt-terminal-evidence-${malformedCase.name.replaceAll(' ', '-')}-`);
      const round = storedGptRound();
      malformedCase.mutate(round);
      expect(() => createPackReviewRun({
        projectId: 'orchestrator-pack',
        storeRoot,
        prNumber: 1276,
        headSha: HEAD_A,
        trustedPackRoot: repoRoot,
        sourceRepoRoot: repoRoot,
        reviewRound: round,
      }), malformedCase.name).toThrow(/terminalResult|payload|class-inconsistent|non-complete|terminal class|zero-send collision|zero-send collision/);
    }
  });
});

describe('GPT frozen census persistence and stale recovery (Issue #1276 r08)', () => {
  it('rejects a self-consistent replacement census while preserving intermediate updates', () => {
    const storeRoot = tempRoot('opk-gpt-frozen-census-');
    const created = createPackReviewRun({
      projectId: 'orchestrator-pack',
      storeRoot,
      prNumber: 1276,
      headSha: HEAD_A,
      trustedPackRoot: repoRoot,
      sourceRepoRoot: repoRoot,
      reviewRound: plannedStoredGptRound(),
    });
    const intermediate = plannedStoredGptRound();
    intermediate.sourceSlots[0] = {
      ...intermediate.sourceSlots[0]!,
      lifecycle: 'invocation_started',
      attemptOrdinal: 1,
      admissionStartedAtUtc: new Date().toISOString(),
    };
    const updated = updatePackReviewRun(
      created.run.id,
      { reviewRound: intermediate },
      { projectId: 'orchestrator-pack', storeRoot },
    );
    expect(updated.reviewRound?.sourceSlots[0]?.lifecycle).toBe('invocation_started');

    const replacement: PackReviewGptRoundRecord = {
      ...plannedStoredGptRound(),
      cardinality: 1,
      sourceSlots: [{ slotId: 'source-01', ordinal: 1, lifecycle: 'planned' }],
    };
    expect(() => updatePackReviewRun(
      created.run.id,
      { reviewRound: replacement },
      { projectId: 'orchestrator-pack', storeRoot },
    )).toThrow(/frozen reviewRound cardinality cannot change|cardinality violates tier\/round policy|cardinality violates tier\/round policy/);
    expect(getPackReviewRun(created.run.id, {
      projectId: 'orchestrator-pack',
      storeRoot,
    })?.reviewRound?.sourceSlots).toHaveLength(3);
  });

  it('blocks verdict terminal settlement until every frozen source slot is terminal', () => {
    const storeRoot = tempRoot('opk-gpt-incomplete-terminal-');
    const round = plannedStoredGptRound();
    round.sourceSlots[0] = terminalStoredSlot(round.sourceSlots[0]!);
    const created = createPackReviewRun({
      projectId: 'orchestrator-pack',
      storeRoot,
      prNumber: 1276,
      headSha: HEAD_A,
      trustedPackRoot: repoRoot,
      sourceRepoRoot: repoRoot,
      reviewRound: round,
    });

    expect(() => setPackReviewRunTerminal(
      created.run.id,
      'commented',
      { reviewVerdict: 'findings', findingCount: 0, findings: [] },
      { projectId: 'orchestrator-pack', storeRoot },
    )).toThrow(/mandatory source slot source-02 is not terminal/);
    expect(getPackReviewRun(created.run.id, {
      projectId: 'orchestrator-pack',
      storeRoot,
    })?.status).toBe('queued');
  });

  it('rejects string-coerced decision-bearing round fields', () => {
    const storeRoot = tempRoot('opk-gpt-strict-round-types-');
    const malformed = plannedStoredGptRound() as unknown as Record<string, unknown>;
    malformed.cardinality = '3';
    expect(() => createPackReviewRun({
      projectId: 'orchestrator-pack',
      storeRoot,
      prNumber: 1276,
      headSha: HEAD_A,
      trustedPackRoot: repoRoot,
      sourceRepoRoot: repoRoot,
      reviewRound: malformed as unknown as PackReviewGptRoundRecord,
    })).toThrow(/invalid reviewRound cardinality/);
  });

  it('never opens a same-head replacement after terminal or mixed source evidence is stale', () => {
    const variants: Array<{ name: string; round: PackReviewGptRoundRecord }> = [
      {
        name: 'terminal-plus-planned',
        round: (() => {
          const round = plannedStoredGptRound();
          round.sourceSlots[0] = terminalStoredSlot(round.sourceSlots[0]!);
          return round;
        })(),
      },
      {
        name: 'all-terminal-unjournaled',
        round: (() => {
          const round = plannedStoredGptRound();
          round.sourceSlots = round.sourceSlots.map(terminalStoredSlot);
          return round;
        })(),
      },
    ];

    for (const variant of variants) {
      const storeRoot = tempRoot(`opk-gpt-stale-no-replacement-${variant.name}-`);
      const staleAt = new Date(Date.now() - 11 * 60_000);
      const created = createPackReviewRun({
        projectId: 'orchestrator-pack',
        storeRoot,
        prNumber: 1276,
        headSha: HEAD_A,
        trustedPackRoot: repoRoot,
        sourceRepoRoot: repoRoot,
        reviewRound: variant.round,
        now: staleAt,
      });
      updatePackReviewRun(
        created.run.id,
        { runnerPid: 999999 },
        { projectId: 'orchestrator-pack', storeRoot, now: staleAt },
      );
      const recovered = terminalizePackReviewStaleRun(created.run.id, {
        projectId: 'orchestrator-pack',
        storeRoot,
        now: new Date(),
      });
      expect(recovered.run.status, variant.name).toBe('failed');

      const replacement = createPackReviewRun({
        projectId: 'orchestrator-pack',
        storeRoot,
        prNumber: 1276,
        headSha: HEAD_A,
        trustedPackRoot: repoRoot,
        sourceRepoRoot: repoRoot,
        reviewRound: plannedStoredGptRound(),
      });
      expect(replacement.created, variant.name).toBe(false);
      expect(replacement.reused, variant.name).toBe(true);
      expect(replacement.reason, variant.name).toBe('gpt_round_requires_settlement');
      expect(replacement.run.id, variant.name).toBe(created.run.id);
    }
  });
});

describe('Issue #1393 legacy aggregate compatibility and runner harvest matrix', () => {
  type HarvestClass = 'harvest_failed' | 'no_reply' | 'forbidden_verdict_envelope';

  function issue1393Start(
    storeRoot: string,
    overrides: Record<string, unknown> = {},
  ): Parameters<typeof startPackReview>[0] {
    historicalGptCycle(storeRoot, 1276, 'T3');
    return {
      projectId: 'orchestrator-pack',
      storeRoot,
      sourceRepoRoot: repoRoot,
      prNumber: 1276,
      headSha: HEAD_A,
      fixtureCurrentPrHeadSha: HEAD_A,
      fixturePrState: 'OPEN',
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
      fixturePostReviewHeadSha: HEAD_A,
      fixtureIssueTitle: "[T3] Source slot recovery", fixtureIssueBody: '```complexity-tier\ntier: T3\n```',
      fixtureIssueNumber: 1276,
      claimMode: 'preacquired',
      ...overrides,
    };
  }

  function expectPersistedHarvestSlot(
    runId: string,
    storeRoot: string,
    slotId: string,
    fixtureInvocationId: string,
    harvestClass: HarvestClass,
  ): void {
    const run = getPackReviewRun(runId, { projectId: 'orchestrator-pack', storeRoot });
    const slot = run?.reviewRound?.sourceSlots.find((candidate) => candidate.slotId === slotId);
    const evidenceRoot = `/fixture/gpt-evidence/${fixtureInvocationId}`;
    const persistedInvocationId = slot?.invocationId;
    expect(persistedInvocationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i);
    expect(persistedInvocationId).not.toBe(fixtureInvocationId);
    expect(slot).toMatchObject({
      slotId,
      lifecycle: 'terminal',
      invocationId: persistedInvocationId,
      terminalClass: harvestClass,
      terminalResult: {
        invocation_id: persistedInvocationId,
        send_count: 1,
        review_harvest_class: harvestClass,
        review_evidence: {
          adapterPromptPath: `${evidenceRoot}/adapter-prompt.txt`,
          terminalReplyPath: `${evidenceRoot}/terminal-reply.txt`,
          mappingErrorPath: `${evidenceRoot}/mapping-error.txt`,
          adapterStdoutPath: `${evidenceRoot}/adapter-stdout.json`,
        },
      },
    });
    expect(slot?.payload).toBeUndefined();
  }

  function expectSingleReconciledComment(
    runId: string,
    storeRoot: string,
    capture: string,
    reviewId: number,
  ): void {
    const url = `fixture://pull/1276/review/${reviewId}`;
    const run = getPackReviewRun(runId, { projectId: 'orchestrator-pack', storeRoot });
    expect(run?.githubReviewReconciliation).toMatchObject({
      event: 'COMMENT',
      phase: 'complete',
      commentReviewId: reviewId,
      commentReviewUrl: url,
    });
    const captured = JSON.parse(readFileSync(capture, 'utf8')) as {
      event: string;
      body: string;
      actions: Array<{ kind: string; event: string }>;
    };
    expect(captured.event).toBe('COMMENT');
    expect(captured.actions.filter((action) => action.kind === 'post' && action.event === 'COMMENT')).toHaveLength(1);
  }

  it('rejects the legacy schema-v1 synthetic aggregate instead of reading it as findings', async () => {
    const storeRoot = tempRoot('opk-1393-legacy-synthetic-read-');
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);
    process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/fixture/project';
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;

    const legacyRound = storedGptRound();
    legacyRound.issueNumber = 1393;
    const malformed = legacyRound.sourceSlots[1]!;
    legacyRound.sourceSlots[1] = {
      ...malformed,
      terminalClass: 'reviewer_output_malformed',
      terminalResult: storedTerminalTurnResult(malformed.invocationId!),
      payload: undefined,
    };
    const legacy = createPackReviewRun({
      projectId: 'orchestrator-pack',
      storeRoot,
      prNumber: 1393,
      headSha: HEAD_B,
      trustedPackRoot: repoRoot,
      sourceRepoRoot: repoRoot,
      canonicalRepository: 'chetwerikoff/orchestrator-pack',
      reviewRound: legacyRound,
    }).run;
    const recordPath = path.join(storeRoot, 'runs', `${legacy.id}.json`);
    const raw = JSON.parse(readFileSync(recordPath, 'utf8')) as Record<string, unknown>;
    const syntheticFinding = {
      title: 'GPT source source-02 did not complete',
      body: 'The frozen GPT source slot settled as reviewer_output_malformed; the round cannot be clean.',
      severity: 'blocking',
      sourceSlotId: 'source-02',
    };
    const recordedAtUtc = new Date().toISOString();
    Object.assign(raw, {
      status: 'changes_requested',
      latestRunStatus: 'changes_requested',
      completedAtUtc: recordedAtUtc,
      exitCode: 0,
      reviewVerdict: 'findings',
      findingCount: 1,
      findings: [syntheticFinding],
      journalOutcome: {
        state: 'persisted',
        recordedAtUtc,
        reason: 'legacy schema-v1 persisted verdict',
        idempotencyKey: `verdict:${legacy.id}:${HEAD_B}`,
        attempts: 1,
      },
    });
    writeFileSync(recordPath, `${JSON.stringify(raw)}\n`, 'utf8');

    expect(() => listPackReviewRuns({ projectId: 'orchestrator-pack', storeRoot }))
      .toThrow(/reviewVerdict does not match terminal source census/);
    rmSync(recordPath);

    const result = await startPackReview(issue1393Start(storeRoot, {
      fixtureReviewBySourceSlot: {
        'source-01': [{ stdout: successfulCleanReviewPayload('inv-current-source-01') }],
        'source-02': [{ stdout: successfulCleanReviewPayload('inv-current-source-02') }],
        'source-03': [{ stdout: successfulCleanReviewPayload('inv-current-source-03') }],
      },
    }));
    expect(result.ok).toBe(true);
    expect(listPackReviewRuns({ projectId: 'orchestrator-pack', storeRoot })).toHaveLength(1);
  });

  it.each([
    ['harvest_failed', 139301],
    ['no_reply', 139302],
    ['forbidden_verdict_envelope', 139303],
  ] as const)('carries %s through runner persistence, error status, reconciliation, and receipt', async (harvestClass, reviewId) => {
    const storeRoot = tempRoot(`opk-1393-runner-${harvestClass}-`);
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);
    process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/fixture/project';
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;
    const statusStates: string[] = [];

    const result = await startPackReview(issue1393Start(storeRoot, {
      fixtureGithubReviewId: reviewId,
      fixtureRequiredStatusWriter: async (request) => {
        statusStates.push(request.state);
      },
      fixtureReviewBySourceSlot: {
        'source-01': [{ stdout: successfulCleanReviewPayload('inv-source-01') }],
        'source-02': [{ stdout: harvestTerminalPayload('inv-source-02', harvestClass), exitCode: 1 }],
        'source-03': [{ stdout: successfulCleanReviewPayload('inv-source-03') }],
      },
    }));

    const expectedUrl = `fixture://pull/1276/review/${reviewId}`;
    expect(result).toMatchObject({
      ok: false,
      status: 'failed',
      reason: 'harvest_failed',
      githubReviewId: reviewId,
      githubReviewUrl: expectedUrl,
    });
    expect(statusStates).toEqual(['pending', 'error']);
    expectPersistedHarvestSlot(String(result.runId), storeRoot, 'source-02', 'inv-source-02', harvestClass);
    const run = getPackReviewRun(String(result.runId), { projectId: 'orchestrator-pack', storeRoot });
    expect(run?.reviewVerdict).toBeUndefined();
    expect(run?.findingCount ?? 0).toBe(0);
    expect(run?.findings).toEqual([]);
    expectSingleReconciledComment(String(result.runId), storeRoot, capture, reviewId);
    const posted = readFileSync(capture, 'utf8');
    expect(posted).toContain('source-02');
    expect(posted).toContain(harvestClass);
    expect(posted).toContain('/fixture/gpt-evidence/inv-source-02/adapter-prompt.txt');
    expect(posted).not.toContain('GPT source source-02 did not complete');
  });

  it('persists multiple different harvest incident classes in one round with one reconciled COMMENT', async () => {
    const storeRoot = tempRoot('opk-1393-runner-multi-harvest-');
    const capture = path.join(storeRoot, 'github-review.json');
    const reviewId = 139304;
    harnessEnv(storeRoot, capture);
    process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/fixture/project';
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;
    const statusStates: string[] = [];

    const result = await startPackReview(issue1393Start(storeRoot, {
      fixtureGithubReviewId: reviewId,
      fixtureRequiredStatusWriter: async (request) => {
        statusStates.push(request.state);
      },
      fixtureReviewBySourceSlot: {
        'source-01': [{ stdout: harvestTerminalPayload('inv-source-01', 'harvest_failed'), exitCode: 1 }],
        'source-02': [{ stdout: harvestTerminalPayload('inv-source-02', 'no_reply'), exitCode: 1 }],
        'source-03': [{ stdout: harvestTerminalPayload('inv-source-03', 'forbidden_verdict_envelope'), exitCode: 1 }],
      },
    }));

    const expectedUrl = `fixture://pull/1276/review/${reviewId}`;
    expect(result).toMatchObject({
      ok: false,
      status: 'failed',
      reason: 'harvest_failed',
      githubReviewId: reviewId,
      githubReviewUrl: expectedUrl,
    });
    expect(statusStates).toEqual(['pending', 'error']);
    expectPersistedHarvestSlot(String(result.runId), storeRoot, 'source-01', 'inv-source-01', 'harvest_failed');
    expectPersistedHarvestSlot(String(result.runId), storeRoot, 'source-02', 'inv-source-02', 'no_reply');
    expectPersistedHarvestSlot(
      String(result.runId),
      storeRoot,
      'source-03',
      'inv-source-03',
      'forbidden_verdict_envelope',
    );
    const run = getPackReviewRun(String(result.runId), { projectId: 'orchestrator-pack', storeRoot });
    expect(run?.reviewVerdict).toBeUndefined();
    expect(run?.findingCount ?? 0).toBe(0);
    expect(run?.findings).toEqual([]);
    expectSingleReconciledComment(String(result.runId), storeRoot, capture, reviewId);
    const posted = readFileSync(capture, 'utf8');
    for (const value of [
      'source-01',
      'harvest_failed',
      'source-02',
      'no_reply',
      'source-03',
      'forbidden_verdict_envelope',
    ]) {
      expect(posted).toContain(value);
    }
    expect(posted).not.toContain('GPT source source-01 did not complete');
    expect(posted).not.toContain('GPT source source-02 did not complete');
    expect(posted).not.toContain('GPT source source-03 did not complete');
  });
});

describe('Issue #1741 failed GPT round source-comment settlement', () => {
  it('hydrates complete GitHub sources after stale terminalization without replacing the run', async () => {
    const storeRoot = tempRoot('opk-gpt-1741-settlement-');
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);
    process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/fixture/project';
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;

    initializePackReviewAuthority({
      prNumber: 1740,
      headSha: HEAD_A,
      tier: 'T1',
      options: { storeRoot },
    });
    const invocationIds = [
      '11111111-1111-4111-8111-000000000001',
      '11111111-1111-4111-8111-000000000002',
      '11111111-1111-4111-8111-000000000003',
    ];
    const sourceSlots = invocationIds.map((invocationId, index) => ({
      slotId: `source-${String(index + 1).padStart(2, '0')}`,
      ordinal: index + 1,
      lifecycle: 'terminal' as const,
      invocationId,
      attemptOrdinal: 1,
      admissionStartedAtUtc: '2026-08-27T09:00:00.000Z',
      terminalClass: 'reviewer_output_malformed',
      terminalResult: {
        ...storedTerminalTurnResult(invocationId),
        source_comment_reconciliation: 'conflict',
      },
    }));
    const created = createPackReviewRun({
      projectId: 'orchestrator-pack',
      storeRoot,
      prNumber: 1740,
      headSha: HEAD_A,
      trustedPackRoot: repoRoot,
      sourceRepoRoot: path.join(storeRoot, 'fm-pointer-notification-episodes'),
      canonicalRepository: 'chetwerikoff/orchestrator-pack',
      reviewRound: {
        schema: 'pack-review-gpt-round/v1',
        reviewer: 'gpt',
        tier: 'T1',
        roundOrdinal: 1,
        cardinality: 3,
        issueNumber: 1741,
        boundIssueSnapshotDigest: computeBoundIssueSnapshotHash('```complexity-tier\ntier: T1\n```'),
        sourceSlots,
      },
    }).run;
    const failed = setPackReviewRunTerminal(created.id, 'failed', {
      exitCode: 1,
      failureReason: 'stale_head_before_terminal',
    }, { projectId: 'orchestrator-pack', storeRoot });
    expect(failed).toMatchObject({ status: 'failed', failureReason: 'stale_head_before_terminal' });
    expect(failed.reviewVerdict).toBeUndefined();

    const identities = new Map<string, PackGptSourceIdentity>();
    const sourceCommentIds = [5437227435, 5437250730, 5437258834];
    const sourceTransport: PackGptSourceCommentTransport = {
      resolveActorLogin: async () => 'browser-gpt-bot',
      listComments: async (): Promise<PackGptSourceGithubComment[]> => sourceCommentIds.map((id, index) => {
        const identity = identities.get(`source-${String(index + 1).padStart(2, '0')}`)!;
        const timestamp = '2026-08-27T09:00:00.000Z';
        return {
          id,
          body: formatPackGptSourceCommentEnvelope(identity, 'NO_FINDINGS'),
          actorLogin: 'browser-gpt-bot',
          createdAt: timestamp,
          updatedAt: timestamp,
          url: `https://github.com/chetwerikoff/orchestrator-pack/pull/1740#issuecomment-${id}`,
          issueUrl: 'https://api.github.com/repos/chetwerikoff/orchestrator-pack/issues/1740',
        };
      }),
      getComment: async (id): Promise<PackGptSourceGithubComment> => {
        const comment = (await sourceTransport.listComments()).find((candidate) => candidate.id === id);
        if (!comment) throw new Error(`fixture source comment ${String(id)} missing`);
        return comment;
      },
    };
    for (const slot of failed.reviewRound!.sourceSlots) {
      identities.set(slot.slotId, {
        repository: 'chetwerikoff/orchestrator-pack',
        prNumber: 1740,
        headSha: HEAD_A,
        runId: failed.id,
        slotId: slot.slotId,
        invocationId: slot.invocationId!,
      });
    }

    const replacement = createPackReviewRun({
      projectId: 'orchestrator-pack',
      storeRoot,
      prNumber: 1740,
      headSha: HEAD_A,
      trustedPackRoot: repoRoot,
      sourceRepoRoot: repoRoot,
      canonicalRepository: 'chetwerikoff/orchestrator-pack',
      reviewRound: {
        schema: 'pack-review-gpt-round/v1',
        reviewer: 'gpt',
        tier: 'T1',
        roundOrdinal: 1,
        cardinality: 3,
        issueNumber: 1741,
        boundIssueSnapshotDigest: computeBoundIssueSnapshotHash('```complexity-tier\ntier: T1\n```'),
        sourceSlots: invocationIds.map((invocationId, index) => ({
          slotId: `source-${String(index + 1).padStart(2, '0')}`,
          ordinal: index + 1,
          lifecycle: 'planned' as const,
        })),
      },
    });
    expect(replacement.created).toBe(false);
    expect(replacement.reused).toBe(true);
    expect(replacement.reason).toBe('gpt_round_requires_settlement');
    expect(replacement.run.id).toBe(failed.id);

    const reviews: GithubReviewSummary[] = [];
    let finalReviewPosts = 0;
    const finalReviewTransport: GithubReviewTransport = {
      resolveActorLogin: async () => 'pack-review-bot',
      listReviews: async () => [...reviews],
      postReview: async ({ body, commitId }) => {
        finalReviewPosts += 1;
        const id = 174100 + finalReviewPosts;
        const review: GithubReviewSummary = {
          id,
          body,
          commitId,
          url: `https://github.com/chetwerikoff/orchestrator-pack/pull/1740#pullrequestreview-${id}`,
          state: 'COMMENTED',
          userLogin: 'pack-review-bot',
          submittedAt: '2026-08-27T10:00:00.000Z',
        };
        reviews.push(review);
        return { id, url: review.url };
      },
      dismissReview: async () => {},
    };

    const reconciliation = await reconcileStalePackReviewRuns({
      repoSlug: 'chetwerikoff/orchestrator-pack',
      sourceRepoRoot: path.join(storeRoot, 'fm-pointer-notification-episodes'),
      projectId: 'orchestrator-pack',
      storeRoot,
      prNumber: 1740,
      immediate: true,
      fixtureCurrentPrHeadSha: HEAD_A,
      fixtureGptSourceCommentTransport: sourceTransport,
      fixtureGithubReviewTransport: finalReviewTransport,
      fixtureRequiredStatusWriter: async () => {},
      fixtureWorkerNotifier: async () => ({ state: 'delivered' as const, reason: 'fixture' }),
      fixtureIssueTitle: "[T1] Recovery notification", fixtureIssueBody: '```complexity-tier\ntier: T1\n```',
      fixtureIssueNumber: 1741,
      fixtureChangedPaths: ['scripts/pack-review-runner.ts'],
      fixtureBoundIssueSnapshotBytes: '```complexity-tier\ntier: T1\n```',
    });

    expect(reconciliation.results).toEqual(expect.arrayContaining([
      expect.objectContaining({ runId: failed.id, recovered: true, statusReconciled: true }),
    ]));
    const settled = getPackReviewRun(failed.id, { projectId: 'orchestrator-pack', storeRoot });
    expect(settled).toMatchObject({
      status: 'up_to_date',
      reviewVerdict: 'clean',
      journalOutcome: { state: 'persisted' },
    });
    expect(settled?.reviewRound?.sourceSlots.every((slot) => slot.terminalClass === 'complete_clean')).toBe(true);
    expect(listPackReviewRuns({ projectId: 'orchestrator-pack', storeRoot })).toHaveLength(1);
    expect(finalReviewPosts).toBe(1);
  });

  it('recovers all-complete unjournaled GPT rounds through the start path', async () => {
    const storeRoot = tempRoot('opk-gpt-1741-all-complete-');
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);
    process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/fixture/project';
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;

    const round: PackReviewGptRoundRecord = {
      schema: 'pack-review-gpt-round/v1',
      reviewer: 'gpt',
      tier: 'T1',
      roundOrdinal: 1,
      cardinality: 3,
      issueNumber: 1741,
      boundIssueSnapshotDigest: computeBoundIssueSnapshotHash('```complexity-tier\ntier: T1\n```'),
      sourceSlots: Array.from({ length: 3 }, (_, index) => ({
        slotId: `source-${String(index + 1).padStart(2, '0')}`,
        ordinal: index + 1,
        lifecycle: 'planned' as const,
      })),
    };
    const created = createPackReviewRun({
      projectId: 'orchestrator-pack',
      storeRoot,
      prNumber: 1741,
      headSha: HEAD_A,
      trustedPackRoot: repoRoot,
      sourceRepoRoot: repoRoot,
      canonicalRepository: 'chetwerikoff/orchestrator-pack',
      reviewRound: round,
    }).run;
    const invocationIds = Array.from({ length: 3 }, (_, index) =>
      '17411741-1741-4174-8174-' + String(index + 1).padStart(12, '0'));
    const completeRound: PackReviewGptRoundRecord = {
      ...round,
      sourceSlots: round.sourceSlots.map((slot, index) => ({
        ...slot,
        lifecycle: 'terminal' as const,
        invocationId: invocationIds[index]!,
        attemptOrdinal: 1,
        admissionStartedAtUtc: new Date().toISOString(),
        terminalClass: 'complete_clean',
        terminalResult: storedTerminalTurnResult(invocationIds[index]!),
        payload: { verdict: 'clean', findingCount: 0, findings: [] },
      })),
    };
    const originalEvidence = await credentialFixtureCompleteSources({
      id: created.id, targetSha: created.targetSha, reviewRound: completeRound,
    }, 1741);
    updatePackReviewRun(created.id, { reviewRound: originalEvidence.reviewRound }, { projectId: 'orchestrator-pack', storeRoot });
    const failed = setPackReviewRunTerminal(created.id, 'failed', {
      exitCode: 1,
      failureReason: 'stale_head_before_terminal',
    }, { projectId: 'orchestrator-pack', storeRoot });
    expect(packReviewDeliveryNeedsResume(failed)).toBe(true);
    const originalComments = originalEvidence.transport;

    const reviews: GithubReviewSummary[] = [];
    const result = await startPackReview({
      projectId: 'orchestrator-pack',
      storeRoot,
      sourceRepoRoot: repoRoot,
      prNumber: 1741,
      headSha: HEAD_A,
      fixtureCurrentPrHeadSha: HEAD_A,
      fixturePrState: 'OPEN',
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
      fixtureGptSourceCommentTransport: originalComments,
      fixtureGithubReviewTransport: {
        resolveActorLogin: async () => 'pack-review-bot',
        listReviews: async () => [...reviews],
        postReview: async ({ body, commitId }) => {
          const id = 1741100 + reviews.length;
          const review: GithubReviewSummary = {
            id,
            body,
            commitId,
            url: `https://github.com/chetwerikoff/orchestrator-pack/pull/1741#pullrequestreview-${id}`,
            state: 'COMMENTED',
            userLogin: 'pack-review-bot',
            submittedAt: '2026-08-27T10:00:00.000Z',
          };
          reviews.push(review);
          return { id, url: review.url };
        },
        dismissReview: async () => {},
      },
      fixtureRequiredStatusWriter: async () => {},
      fixtureWorkerNotifier: async () => ({ state: 'delivered' as const, reason: 'fixture' }),
      fixtureIssueTitle: "[T1] Recovered journal", fixtureIssueBody: '```complexity-tier\ntier: T1\n```',
      fixtureIssueNumber: 1741,
      fixtureChangedPaths: ['scripts/pack-review-runner.ts'],
      fixtureBoundIssueSnapshotBytes: '```complexity-tier\ntier: T1\n```',
      fixtureReviewStdout: cleanTerminalPayload(),
    });

    expect(result).toMatchObject({ ok: true, created: false, reused: true });
    expect(getPackReviewRun(failed.id, { projectId: 'orchestrator-pack', storeRoot })).toMatchObject({
      status: 'up_to_date',
      reviewVerdict: 'clean',
      journalOutcome: { state: 'persisted' },
    });
    expect(reviews).toHaveLength(1);
    expect(listPackReviewRuns({ projectId: 'orchestrator-pack', storeRoot })).toHaveLength(1);
  });
});



describe('recovered sub-quorum blocking source regression', () => {
  it('keeps a credentialed recovered 1/3 blocker incomplete after grace', async () => {
    const storeRoot = tempRoot('opk-gpt-recovered-one-blocker-');
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);
    const issueBody = '```complexity-tier\ntier: T3\n```';
    const sourceOneInvocation = '77777777-1111-4111-8111-111111111111';
    const sourceTwoInvocation = '77777777-2222-4222-8222-222222222222';
    const sourceThreeInvocation = '77777777-3333-4333-8333-333333333333';

    initializePackReviewAuthority({
      prNumber: 1787,
      headSha: HEAD_A,
      tier: 'T3',
      options: { storeRoot },
    });

    const reviewRound: PackReviewGptRoundRecord = {
      schema: 'pack-review-gpt-round/v1',
      reviewer: 'gpt',
      tier: 'T3',
      roundOrdinal: 1,
      cardinality: 3,
      issueNumber: 1787,
      boundIssueSnapshotDigest: computeBoundIssueSnapshotHash(issueBody),
      sourceSlots: [
        {
          slotId: 'source-01',
          ordinal: 1,
          lifecycle: 'terminal',
          invocationId: sourceOneInvocation,
          attemptOrdinal: 1,
          admissionStartedAtUtc: '2026-08-29T03:00:00.000Z',
          terminalClass: 'reviewer_output_malformed',
          terminalResult: {
            ...storedTerminalTurnResult(sourceOneInvocation),
            source_comment_reconciliation: 'conflict',
          },
        },
        {
          slotId: 'source-02',
          ordinal: 2,
          lifecycle: 'terminal',
          invocationId: sourceTwoInvocation,
          attemptOrdinal: 2,
          terminalClass: 'explicit_refusal:zero_send_collision_exhausted',
          terminalResult: storedTerminalTurnResult(
            sourceTwoInvocation,
            { state: 'profile_busy', scope: 'profile', cause: 'profile_busy', send_count: 0 },
          ),
        },
        {
          slotId: 'source-03',
          ordinal: 3,
          lifecycle: 'terminal',
          invocationId: sourceThreeInvocation,
          attemptOrdinal: 2,
          terminalClass: 'explicit_refusal:zero_send_collision_exhausted',
          terminalResult: storedTerminalTurnResult(
            sourceThreeInvocation,
            { state: 'profile_busy', scope: 'profile', cause: 'profile_busy', send_count: 0 },
          ),
        },
      ],
    };

    const created = createPackReviewRun({
      projectId: 'orchestrator-pack',
      storeRoot,
      prNumber: 1787,
      headSha: HEAD_A,
      trustedPackRoot: repoRoot,
      sourceRepoRoot: repoRoot,
      canonicalRepository: 'chetwerikoff/orchestrator-pack',
      reviewRound,
    }).run;
    const failed = setPackReviewRunTerminal(created.id, 'failed', {
      exitCode: 1,
      failureReason: 'stale_head_before_terminal',
    }, { projectId: 'orchestrator-pack', storeRoot });

    const sourceOneIdentity: PackGptSourceIdentity = {
      repository: 'chetwerikoff/orchestrator-pack',
      prNumber: 1787,
      headSha: HEAD_A,
      runId: failed.id,
      slotId: 'source-01',
      invocationId: sourceOneInvocation,
    };
    const sourceOneReply = JSON.stringify({
      findings: [{
        type: 'quality',
        code: 'quality:recovered-blocker',
        severity: 'blocking',
        path: 'scripts/pack-review-runner.ts',
        summary: 'recovered-blocker',
        source: 'gpt-browser',
      }],
    });
    const sourceComment: PackGptSourceGithubComment = {
      id: 1787001,
      body: formatPackGptSourceCommentEnvelope(sourceOneIdentity, sourceOneReply),
      actorLogin: 'browser-gpt-bot',
      createdAt: '2026-08-29T03:01:00.000Z',
      updatedAt: '2026-08-29T03:01:00.000Z',
      url: 'https://github.com/chetwerikoff/orchestrator-pack/pull/1787#issuecomment-1787001',
      issueUrl: 'https://api.github.com/repos/chetwerikoff/orchestrator-pack/issues/1787',
    };
    const sourceTransport: PackGptSourceCommentTransport = {
      resolveActorLogin: async () => 'browser-gpt-bot',
      listComments: async () => [sourceComment],
      getComment: async (id) => {
        if (id !== sourceComment.id) throw new Error(`unexpected source comment ${String(id)}`);
        return sourceComment;
      },
    };

    const reviewBodies: string[] = [];
    const statusStates: string[] = [];
    const reviews: GithubReviewSummary[] = [];
    const finalReviewTransport: GithubReviewTransport = {
      resolveActorLogin: async () => 'pack-review-bot',
      listReviews: async () => [...reviews],
      postReview: async ({ body, commitId }) => {
        reviewBodies.push(body);
        const review: GithubReviewSummary = {
          id: 178701,
          body,
          commitId,
          url: 'https://github.com/chetwerikoff/orchestrator-pack/pull/1787#pullrequestreview-178701',
          state: 'COMMENTED',
          userLogin: 'pack-review-bot',
          submittedAt: '2026-08-29T03:30:00.000Z',
        };
        reviews.push(review);
        return { id: review.id, url: review.url };
      },
      dismissReview: async () => {},
    };

    const reconciliation = await reconcileStalePackReviewRuns({
      repoSlug: 'chetwerikoff/orchestrator-pack',
      sourceRepoRoot: repoRoot,
      projectId: 'orchestrator-pack',
      storeRoot,
      prNumber: 1787,
      immediate: true,
      fixtureCurrentPrHeadSha: HEAD_A,
      fixtureGptSourceCommentTransport: sourceTransport,
      fixtureGithubReviewTransport: finalReviewTransport,
      fixtureRequiredStatusWriter: async (request) => {
        statusStates.push(request.state);
      },
      fixtureWorkerNotifier: async () => ({ state: 'delivered' as const, reason: 'fixture' }),
      fixtureIssueTitle: "Independent linked Issue", fixtureIssueBody: issueBody,
      fixtureIssueNumber: 1787,
      fixtureChangedPaths: ['scripts/pack-review-runner.ts'],
      fixtureBoundIssueSnapshotBytes: issueBody,
    });

    expect(reconciliation.results).toEqual(expect.arrayContaining([
      expect.objectContaining({
        runId: failed.id,
        terminalized: false,
        statusReconciled: false,
        usableSourceCount: 1,
        graceExpired: true,
        reason: 'gpt_sources_incomplete_after_grace:1/3',
      }),
    ]));
    const unsettled = getPackReviewRun(failed.id, { projectId: 'orchestrator-pack', storeRoot });
    expect(unsettled?.reviewRound?.settledSourceCount).toBeUndefined();
    expect(unsettled?.reviewVerdict).toBeUndefined();
    expect(unsettled?.findingCount).toBeUndefined();
    expect(statusStates).toEqual([]);
    expect(reviewBodies).toEqual([]);
  });
});


describe('Issue #2451 zero-judgment budget and wrapper projection', () => {
  it.each(['review_stage_complete', 'terminal_run_exists'] as const)(
    'accepts only current-head published %s reuse without launching GPT', async (reason) => {
      const startReview = vi.fn(async () => ({
        ok: true, created: false, reused: true, reason,
        prNumber: 2451, headSha: HEAD_A,
        publicationHeadSha: HEAD_A, statusPublished: true, publicationVerified: true,
      }));
      const execution = await runPackGptReviewCommand({ prNumber: 2451 }, {
        env: {}, stderr: { write: () => undefined },
        startReview,
      });
      expect(execution).toMatchObject({
        exitCode: 0, result: { ok: true, created: false, reason, publicationHeadSha: HEAD_A },
      });
      expect(startReview).toHaveBeenCalledTimes(1);
    },
  );

  it.each([
    { reason: 'terminal_run_exists', statusPublished: false, publicationHeadSha: HEAD_A },
    { reason: 'review_stage_complete', statusPublished: true, publicationHeadSha: HEAD_B },
    { reason: 'active_run_exists', statusPublished: true, publicationHeadSha: HEAD_A },
  ])('refuses unproven non-created result $reason ($statusPublished)', async (reply) => {
    const execution = await runPackGptReviewCommand({ prNumber: 2451 }, {
      env: {}, stderr: { write: () => undefined },
      startReview: async () => ({
        ok: true, created: false, reused: true, prNumber: 2451,
        headSha: HEAD_A, ...reply,
      }),
    });
    expect(execution).toMatchObject({
      exitCode: 1, result: { outcome: 'review_not_started', runnerReason: reply.reason },
    });
  });

  it('derives the zero-judgment terminal without rewriting verdict-eligible consumption', () => {
    const storeRoot = tempRoot('opk-2451-no-judgment-census-');
    const options = { projectId: 'orchestrator-pack', storeRoot };
    const round = plannedStoredGptRound();
    round.tier = 'T2';
    round.accountingVersion = PACK_REVIEW_LOGICAL_CAP_MAP_VERSION;
    round.sourceSlots = round.sourceSlots.map((slot) => ({
      ...slot, lifecycle: 'terminal' as const, invocationId: `inv-${slot.ordinal}`,
      attemptOrdinal: 1,
      terminalClass: 'driver_error:connect_over_cdp_failed',
      terminalResult: storedTerminalTurnResult(`inv-${slot.ordinal}`, {
        state: 'driver_error', cause: 'connect_over_cdp_failed', send_count: 0,
      }),
    }));
    const created = createPackReviewRun({
      ...options, prNumber: 2451, headSha: HEAD_A,
      canonicalRepository: 'chetwerikoff/orchestrator-pack',
      trustedPackRoot: repoRoot, sourceRepoRoot: repoRoot,
      accountingVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      reviewCycleId: 'cycle-2451', logicalRoundOrdinal: 1, logicalRoundCap: 1,
      resolvedReviewer: 'gpt', automaticBudgetDisposition: 'consume', reviewRound: round,
    }).run;
    const failed = setPackReviewRunTerminal(created.id, 'failed', {
      failureReason: 'gpt_source_non_complete:source-01:connect_over_cdp_failed',
    }, options);
    expect(derivePackReviewNoJudgmentBudgetOutcome(failed, [])).toBe('non_consuming_no_judgment');
    expect(derivePackReviewNoJudgmentBudgetOutcome(failed, [1])).toBeNull();
    expect(failed.automaticBudgetDisposition).toBe('consume');
    expect(failed.reviewVerdict).toBeUndefined();
    expect(failed.journalOutcome).toBeUndefined();
    expect(failed.reviewRound?.sourceSlots).toHaveLength(3);
  });

  it('merges independent verdict and failure notifications under the store lock', () => {
    const storeRoot = tempRoot('opk-2451-outcome-lock-');
    const options = { projectId: 'orchestrator-pack', storeRoot };
    const run = createPackReviewRun({
      ...options, prNumber: 2451, headSha: HEAD_A,
      trustedPackRoot: repoRoot, sourceRepoRoot: repoRoot,
    }).run;
    const stamp = '2026-10-10T00:00:00.000Z';
    const status = { state: 'succeeded' as const, reason: 'status_success',
      recordedAtUtc: stamp, idempotencyKey: `required-status:orchestrator-pack/pack-review:${HEAD_A}` };
    const failure = { state: 'escalated' as const, reason: 'submission_outcome_unresolved',
      recordedAtUtc: stamp, idempotencyKey: `worker-notification:no-judgment:${run.id}:${HEAD_A}` };
    updatePackReviewRun(run.id, { deliveryOutcomes: { requiredStatus: status } }, options);
    // Simulate a stale full-map writer racing the successful status outcome.
    updatePackReviewRun(run.id, { deliveryOutcomes: { noJudgmentWorkerNotification: failure } }, options);
    expect(getPackReviewRun(run.id, options)?.deliveryOutcomes).toMatchObject({
      requiredStatus: status, noJudgmentWorkerNotification: failure,
    });
  });
});


describe('Issue #2451 three-source no-judgment delivery', () => {
  it.each(['submitted', 'pre_dispatch_failure', 'ambiguous'] as const)(
    'submits the bounded failure-only notification once (%s)', async (submissionState) => {
      const storeRoot = tempRoot('opk-2451-zero-source-');
      const capture = path.join(storeRoot, 'review.json');
      harnessEnv(storeRoot, capture);
      process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/fixture/project';
      delete process.env.PACK_GPT_BROWSER_CHAT_URL;
      const options = { projectId: 'orchestrator-pack', storeRoot };
      const slots: Record<string, Array<{ stdout: string; exitCode: number }>> = {};
      const notifications: string[] = [];
      const statusStates: string[] = [];
      const result = await startPackReview({
        ...options, sourceRepoRoot: repoRoot, prNumber: 2451, headSha: HEAD_A,
        tier: 'T2', fixtureCurrentPrHeadSha: HEAD_A, fixturePostReviewHeadSha: HEAD_A,
        fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
        fixturePrState: 'OPEN',
        claimMode: 'preacquired',
        fixtureIssueTitle: "[T2] Journaled delivery", fixtureIssueBody: ['```complexity-tier', 'tier: T2', '```'].join('\n'),
        fixtureIssueNumber: 2451,
        fixtureReviewBySourceSlot: slots,
        fixtureAfterGptInvocationBound: ({ slotId, invocationId }) => {
          slots[slotId] = [{ stdout: terminalTurnPayload({
            state: 'driver_error', cause: 'connect_over_cdp_failed', invocationId,
          }), exitCode: 1 }];
          // A fixture-only exact generation binding. A plain session string
          // cannot qualify as authorization for the notification channel.
          const run = listPackReviewRuns(options)[0];
          if (run) updatePackReviewRun(run.id, {
            workerNotificationBinding: {
              schemaVersion: 1, runtime: 'cursor', id: 'fixture-worker-2451',
              generation: 'fixture-generation', workspacePath: '/fixture/worktree',
              headSha: HEAD_A,
            },
          } as unknown as Parameters<typeof updatePackReviewRun>[1], options);
        },
        fixtureRequiredStatusWriter: async (request) => { statusStates.push(request.state); },
        fixtureWorkerNotifier: async (request) => {
          notifications.push(request.idempotencyKey);
          return { state: submissionState, reason: 'fixture-' + submissionState };
        },
      });
      expect(result, JSON.stringify(result)).toMatchObject({
        ok: false, created: true, status: 'failed',
        budgetOutcome: 'non_consuming_no_judgment',
        requiredStatusPublication: 'published',
        noJudgmentWorkerNotification: { state: submissionState },
      });
      const run = getPackReviewRun(String(result.runId), options)!;
      expect(run.reviewVerdict).toBeUndefined();
      expect(run.journalOutcome).toBeUndefined();
      expect(run.automaticBudgetDisposition).toBe('consume');
      expect(readPackReviewAuthority(2451, { storeRoot })?.cycle?.consumedRoundOrdinals).toEqual([]);
      expect(notifications).toEqual([`worker-notification:no-judgment:${run.id}:${HEAD_A}`]);
      expect(run.deliveryOutcomes.noJudgmentWorkerNotification).toMatchObject({
        state: submissionState === 'submitted' ? 'succeeded'
          : submissionState === 'pre_dispatch_failure' ? 'failed' : 'escalated',
      });
      expect(run.deliveryOutcomes.workerNotification).toBeUndefined();
      expect(statusStates).toContain('error');
      expect(statusStates).not.toContain('success');
      expect(existsSync(capture)).toBe(false);
      // A second scoped read may recover evidence, but must never blindly
      // resubmit the already claimed failure-only channel.
      await reconcileStalePackReviewRuns({
        ...options, sourceRepoRoot: repoRoot, repoSlug: 'chetwerikoff/orchestrator-pack',
        prNumber: 2451, fixtureCurrentPrHeadSha: HEAD_A,
        fixtureGptSourceCommentTransport: {
          resolveActorLogin: async () => 'browser-gpt-bot',
          listComments: async () => [], getComment: async () => { throw new Error('unavailable'); },
        },
        fixtureRequiredStatusWriter: async (request) => { statusStates.push(request.state); },
        fixtureWorkerNotifier: async (request) => {
          notifications.push(request.idempotencyKey);
          return { state: 'submitted', reason: 'duplicate' };
        },
      });
      expect(notifications).toHaveLength(1);
    },
  );
});


describe('Issue #2451 final-cap fixer regressions', () => {
  const optionsFor = (storeRoot: string) => ({ projectId: 'orchestrator-pack', storeRoot });

  async function failedZeroJudgmentFixture() {
    const storeRoot = tempRoot('opk-2451-fixer-');
    historicalGptCycle(storeRoot, 2451, 'T2');
    const capture = path.join(storeRoot, 'review.json');
    harnessEnv(storeRoot, capture);
    process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/fixture/project';
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;
    const options = optionsFor(storeRoot);
    const slots: Record<string, Array<{ stdout: string; exitCode: number }>> = {};
    const started = await startPackReview({
      ...options, sourceRepoRoot: repoRoot, prNumber: 2451, headSha: HEAD_A,
      tier: 'T2', fixtureCurrentPrHeadSha: HEAD_A, fixturePostReviewHeadSha: HEAD_A,
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
      fixturePrState: 'OPEN', claimMode: 'preacquired',
      fixtureIssueTitle: "[T2] Later head", fixtureIssueBody: ["```complexity-tier", 'tier: T2', "```"].join('\n'),
      fixtureIssueNumber: 2451,
      fixtureReviewBySourceSlot: slots,
      fixtureAfterGptInvocationBound: ({ slotId, invocationId }) => {
        slots[slotId] = [{
          stdout: terminalTurnPayload({
            state: 'driver_error', cause: 'connect_over_cdp_failed', invocationId,
          }),
          exitCode: 1,
        }];
      },
      fixtureRequiredStatusWriter: async (request) => {
        if (request.state === 'error') throw new Error('first no-judgment status write unavailable');
      },
    });
    expect(started, JSON.stringify(started)).toMatchObject({
      ok: false, status: 'failed', budgetOutcome: 'non_consuming_no_judgment',
      requiredStatusPublication: 'status_not_published',
      noJudgmentWorkerNotification: { state: 'skipped_unbound' },
    });
    const runId = String(started.runId);
    expect(getPackReviewRun(runId, options)?.deliveryOutcomes.requiredStatus?.state).toBe('failed');
    return { runId, storeRoot, options };
  }

  function emptyComments(): PackGptSourceCommentTransport {
    return {
      resolveActorLogin: async () => 'browser-gpt-bot',
      listComments: async () => [],
      getComment: async () => { throw new Error('no synthetic comment'); },
    };
  }

  it.each(['status-first', 'notification-first'] as const)(
    'retains newer independent channels when both writers submit full stale maps (%s)', (order) => {
      const storeRoot = tempRoot('opk-2451-fixer-full-map-');
      const options = optionsFor(storeRoot);
      const run = createPackReviewRun({
        ...options, prNumber: 2451, headSha: HEAD_A,
        trustedPackRoot: repoRoot, sourceRepoRoot: repoRoot,
      }).run;
      const first = '2026-10-10T00:00:00.000Z';
      const later = '2026-10-10T00:00:01.000Z';
      const statusKey = 'required-status:orchestrator-pack/pack-review:' + HEAD_A;
      const failureKey = 'worker-notification:no-judgment:' + run.id + ':' + HEAD_A;
      const oldStatus = { state: 'failed' as const, reason: 'not_published',
        idempotencyKey: statusKey, recordedAtUtc: first };
      const oldFailure = { state: 'escalated' as const, reason: 'submission_unresolved',
        idempotencyKey: failureKey, recordedAtUtc: first };
      updatePackReviewRun(run.id, {
        deliveryOutcomes: { requiredStatus: oldStatus, noJudgmentWorkerNotification: oldFailure },
      }, options);
      const stale = { ...getPackReviewRun(run.id, options)!.deliveryOutcomes };
      const currentStatus = { ...oldStatus, state: 'succeeded' as const,
        reason: 'status_published', recordedAtUtc: later };
      const currentFailure = { ...oldFailure, state: 'succeeded' as const,
        reason: 'submit_succeeded', recordedAtUtc: later };
      if (order === 'status-first') {
        updatePackReviewRun(run.id, { deliveryOutcomes: { requiredStatus: currentStatus } }, options);
        updatePackReviewRun(run.id, {
          deliveryOutcomes: { ...stale, noJudgmentWorkerNotification: currentFailure },
        }, options);
      } else {
        updatePackReviewRun(run.id, {
          deliveryOutcomes: { noJudgmentWorkerNotification: currentFailure },
        }, options);
        updatePackReviewRun(run.id, {
          deliveryOutcomes: { ...stale, requiredStatus: currentStatus },
        }, options);
      }
      const verdict = { state: 'succeeded' as const, reason: 'verdict_submitted',
        idempotencyKey: 'worker-notification:' + run.id + ':' + HEAD_A,
        recordedAtUtc: later };
      updatePackReviewRun(run.id, {
        deliveryOutcomes: { ...stale, workerNotification: verdict },
      }, options);
      expect(getPackReviewRun(run.id, options)?.deliveryOutcomes).toMatchObject({
        requiredStatus: currentStatus,
        noJudgmentWorkerNotification: currentFailure,
        workerNotification: verdict,
      });
      // Even an equal-clock stale claim cannot revoke completed submission.
      updatePackReviewRun(run.id, {
        deliveryOutcomes: {
          noJudgmentWorkerNotification: { ...oldFailure, recordedAtUtc: later },
        },
      }, options);
      expect(getPackReviewRun(run.id, options)?.deliveryOutcomes.noJudgmentWorkerNotification)
        .toEqual(currentFailure);
    },
  );

  it('retries missing status and failure-only submission after empty source recovery', async () => {
    const f = await failedZeroJudgmentFixture();
    updatePackReviewRun(f.runId, {
      workerNotificationBinding: {
        schemaVersion: 1, runtime: 'cursor', id: 'fixture-worker-2451',
        generation: 'fixture-generation', workspacePath: '/fixture/worktree',
        headSha: HEAD_A,
      },
    } as unknown as Parameters<typeof updatePackReviewRun>[1], f.options);
    const statuses: string[] = [];
    const notifications: string[] = [];
    const input = {
      ...f.options, sourceRepoRoot: repoRoot,
      repoSlug: 'chetwerikoff/orchestrator-pack',
      prNumber: 2451, fixtureCurrentPrHeadSha: HEAD_A,
      fixtureGptSourceCommentTransport: emptyComments(),
      fixtureRequiredStatusWriter: async (request: { state: string }) => { statuses.push(request.state); },
      fixtureWorkerNotifier: async (request: { idempotencyKey: string }) => {
        notifications.push(request.idempotencyKey);
        return { state: 'submitted' as const, reason: 'fixture_submit_only' };
      },
    };
    const reconciled = await reconcileStalePackReviewRuns(input);
    expect(reconciled.results).toEqual(expect.arrayContaining([
      expect.objectContaining({ runId: f.runId, statusReconciled: true }),
    ]));
    expect(statuses).toEqual(['error']);
    expect(notifications).toEqual([
      'worker-notification:no-judgment:' + f.runId + ':' + HEAD_A,
    ]);
    expect(getPackReviewRun(f.runId, f.options)?.deliveryOutcomes).toMatchObject({
      requiredStatus: { state: 'succeeded' },
      noJudgmentWorkerNotification: { state: 'succeeded' },
    });
    await reconcileStalePackReviewRuns(input);
    expect(statuses).toEqual(['error']);
    expect(notifications).toHaveLength(1);
    expect(readPackReviewAuthority(2451, { storeRoot: f.storeRoot })?.cycle?.consumedRoundOrdinals)
      .toEqual([]);
  });

  it('restores a same-run credentialed verdict when a stale reconcile error lands last', async () => {
    const f = await failedZeroJudgmentFixture();
    const published: string[] = [];
    let recovered = false;
    const result = await reconcileStalePackReviewRuns({
      ...f.options, sourceRepoRoot: repoRoot,
      repoSlug: 'chetwerikoff/orchestrator-pack',
      prNumber: 2451, fixtureCurrentPrHeadSha: HEAD_A,
      fixtureGptSourceCommentTransport: emptyComments(),
      fixtureRequiredStatusWriter: async (request) => {
        if (request.state === 'error' && !recovered) {
          recovered = true;
          const run = getPackReviewRun(f.runId, f.options)!;
          const now = '2026-10-10T00:00:01.000Z';
          // The incumbent frozen-source merge admits a completed comment for
          // its original invocation only with credentialed GitHub evidence.
          // Two of the three original zero-send slots become a sufficient,
          // explicitly settled source quorum; the third stays non-complete.
          const recoveredRound = {
            ...run.reviewRound!,
            settledSourceCount: 2,
            sourceSlots: run.reviewRound!.sourceSlots.map((slot, index) => index < 2
              ? {
                  ...slot,
                  terminalClass: 'complete_clean',
                  terminalResult: {
                    schema: 'turn-result/v1',
                    state: 'ok', scope: 'invocation', cause: 'completed_page_only',
                    invocation_id: slot.invocationId, send_count: 1,
                    source_comment_authority: 'credentialed_github',
                    source_comment_receipt: { id: 245100 + index },
                  },
                  payload: { verdict: 'clean' as const, findingCount: 0, findings: [] },
                }
              : slot),
          };
          updatePackReviewRun(run.id, { reviewRound: recoveredRound }, f.options);
          // Barrier fixture: a second reconciler has committed this validated
          // same-run credentialed verdict and published success while the
          // first reconciler's obsolete error write is still awaiting.
          setPackReviewRunTerminal(run.id, 'up_to_date', {
            reviewVerdict: 'clean', findingCount: 0, findings: [],
            journalOutcome: {
              state: 'persisted', reason: 'credentialed_verdict',
              recordedAtUtc: now, idempotencyKey: 'verdict:' + run.id + ':' + HEAD_A,
              attempts: 1,
            },
          }, f.options);
          const authority = readPackReviewAuthority(2451, { storeRoot: f.storeRoot })!;
          commitPackReviewTerminal({
            prNumber: 2451, expectedTransitionSeq: authority.transitionSeq,
            terminal: {
              schemaVersion: 1, terminalContractVersion: 2, terminalSource: 'normal',
              runId: run.id, targetSha: HEAD_A, reviewVerdict: 'clean',
              findingCount: 0, findingsDigest: 'fixture-2451-credentialed-verdict',
              automaticBudgetDisposition: 'consume', logicalRoundOrdinal: 1,
            },
            status: 'clean', findingCount: 0, options: { storeRoot: f.storeRoot },
          });
          published.push('success', 'error');
        } else {
          published.push(request.state);
        }
      },
    });
    expect(recovered).toBe(true);
    expect(published).toEqual(['success', 'error', 'success']);
    expect(result.results).toEqual(expect.arrayContaining([
      expect.objectContaining({
        runId: f.runId, statusReconciled: false,
        reason: 'same_run_verdict_status_restored',
        statusPublication: 'authoritative_verdict_restored',
      }),
    ]));
    expect(getPackReviewRun(f.runId, f.options)).toMatchObject({
      status: 'up_to_date', reviewVerdict: 'clean',
      deliveryOutcomes: { requiredStatus: { state: 'succeeded' } },
    });
    expect(readPackReviewAuthority(2451, { storeRoot: f.storeRoot })?.cycle?.consumedRoundOrdinals)
      .toEqual([1]);
  });
});

describe('Issue #2469 proven 0/3 orphan terminal/status repair', () => {
  const projectId = 'orchestrator-pack';
  const repoSlug = 'chetwerikoff/orchestrator-pack';
  const prNumber = 2469;
  const failure = 'gpt_source_non_complete:after_grace_zero_usable:0/3';
  const issueBody = ['```complexity-tier', 'tier: T2', '```'].join('\n');

  function seedOrphan(
    slotMode: 'planned' | 'first-attempt' | 'prelaunch' = 'first-attempt',
    firstSlotOverride?: (slot: PackReviewGptRoundRecord['sourceSlots'][number]) =>
      PackReviewGptRoundRecord['sourceSlots'][number],
  ) {
    const storeRoot = tempRoot('opk-2469-orphan-');
    harnessEnv(storeRoot, path.join(storeRoot, 'review.json'));
    process.env.PACK_REVIEW_RUN_STALE_MINUTES = '2';
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-10T08:00:00.000Z'));
    const options = { projectId, storeRoot };
    const authority = initializePackReviewAuthority({
      prNumber, headSha: HEAD_A, tier: 'T2',
      capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      options: { storeRoot },
    });
    const round = plannedStoredGptRound();
    round.tier = 'T2';
    round.accountingVersion = PACK_REVIEW_LOGICAL_CAP_MAP_VERSION;
    round.issueNumber = prNumber;
    round.boundIssueSnapshotDigest = computeBoundIssueSnapshotHash(issueBody);
    if (slotMode === 'first-attempt') {
      round.sourceSlots[0] = {
        ...round.sourceSlots[0]!,
        lifecycle: 'terminal',
        invocationId: 'inv-2469-first-attempt',
        attemptOrdinal: 1,
        terminalClass: 'driver_error:connect_over_cdp_failed',
        terminalResult: storedTerminalTurnResult('inv-2469-first-attempt', {
          state: 'driver_error', cause: 'connect_over_cdp_failed', send_count: 0,
        }),
      };
    }
    if (slotMode === 'prelaunch') {
      round.sourceSlots[0] = {
        ...round.sourceSlots[0]!,
        lifecycle: 'terminal',
        terminalClass: 'pre_launch_interrupted',
        terminalResult: { kind: 'stale_pre_launch_interruption', noResend: true },
      };
    }
    if (firstSlotOverride) round.sourceSlots[0] = firstSlotOverride(round.sourceSlots[0]!);
    const created = createPackReviewRun({
      ...options, prNumber, headSha: HEAD_A,
      canonicalRepository: repoSlug,
      trustedPackRoot: repoRoot, sourceRepoRoot: repoRoot,
      accountingVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      reviewCycleId: authority.cycle!.cycleId,
      logicalRoundOrdinal: 1, logicalRoundCap: 1,
      automaticBudgetDisposition: 'consume',
      resolvedReviewer: 'gpt', reviewRound: round,
    }).run;
    updatePackReviewRun(created.id, {
      status: 'reviewing', latestRunStatus: 'reviewing',
      runnerPid: 2147483647,
    }, options);
    const emptyComments: PackGptSourceCommentTransport = {
      resolveActorLogin: async () => 'synthetic-reviewer',
      listComments: async () => [],
      getComment: async () => { throw new Error('no comment for exact invocation'); },
    };
    const input: Parameters<typeof reconcileStalePackReviewRuns>[0] = {
      ...options, prNumber, sourceRepoRoot: repoRoot, repoSlug,
      fixtureCurrentPrHeadSha: HEAD_A,
      fixtureGptSourceCommentTransport: emptyComments,
      fixtureRequiredStatusWriter: async () => {},
    };
    return {
      runId: created.id, options, input,
      expire: () => vi.setSystemTime(new Date('2026-10-10T08:05:00.000Z')),
    };
  }

  it.each(['planned', 'first-attempt', 'prelaunch'] as const)(
    'terminalizes only proven dead-runner after grace: %s', async (mode) => {
      const f = seedOrphan(mode);
      const written: string[] = [];
      const before = await reconcileStalePackReviewRuns({
        ...f.input, immediate: true,
      });
      expect(before.results).not.toEqual(expect.arrayContaining([
        expect.objectContaining({ runId: f.runId, terminalized: true }),
      ]));
      expect(getPackReviewRun(f.runId, f.options)?.status).toBe('reviewing');
      f.expire();
      updatePackReviewRun(f.runId, { runnerPid: process.pid }, f.options);
      await reconcileStalePackReviewRuns({ ...f.input, immediate: true });
      expect(getPackReviewRun(f.runId, f.options)?.status).toBe('reviewing');
      updatePackReviewRun(f.runId, { runnerPid: 2147483647 }, f.options);
      // An active-run update legitimately refreshes its heartbeat. Age the
      // dead runner again before testing the post-grace transition.
      vi.setSystemTime(new Date('2026-10-10T08:10:00.000Z'));
      const result = await reconcileStalePackReviewRuns({
        ...f.input,
        fixtureRequiredStatusWriter: async ({ state }) => { written.push(state); },
      });
      expect(result.results).toEqual(expect.arrayContaining([
        expect.objectContaining({ runId: f.runId, terminalized: true, statusReconciled: true }),
      ]));
      const stored = getPackReviewRun(f.runId, f.options)!;
      expect(stored).toMatchObject({
        status: 'failed', failureReason: failure,
        automaticBudgetDisposition: 'consume',
        deliveryOutcomes: { requiredStatus: { state: 'succeeded' } },
      });
      expect(stored.reviewVerdict).toBeUndefined();
      expect(stored.journalOutcome).toBeUndefined();
      expect(stored.reviewRound?.sourceSlots).toHaveLength(3);
      expect(readPackReviewAuthority(prNumber, { storeRoot: f.options.storeRoot })?.cycle?.consumedRoundOrdinals).toEqual([]);
      expect(written).toEqual(['error']);
    },
  );

  it.each([
    ['second-attempt-without-prior-proof', (slot: PackReviewGptRoundRecord['sourceSlots'][number]) => ({
      ...slot, attemptOrdinal: 2,
    })],
    ['summary-history-only', (slot: PackReviewGptRoundRecord['sourceSlots'][number]) => ({
      ...slot, attemptHistory: [{
        invocationId: 'inv-prior', attemptOrdinal: 1, terminalClass: 'driver_error:connect_over_cdp_failed',
      }],
    })],
    ['possible-delivery-zero-send', (slot: PackReviewGptRoundRecord['sourceSlots'][number]) => ({
      ...slot, terminalClass: 'possible_delivery',
      terminalResult: storedTerminalTurnResult('inv-2469-first-attempt', {
        state: 'driver_error', cause: 'connect_over_cdp_failed',
        send_count: 0, send_attempted: true,
      }),
    })],
    ['possible-delivery-send-one', (slot: PackReviewGptRoundRecord['sourceSlots'][number]) => ({
      ...slot, terminalClass: 'possible_delivery',
      terminalResult: storedTerminalTurnResult('inv-2469-first-attempt', {
        state: 'driver_error', cause: 'connect_over_cdp_failed',
        send_count: 1,
      }),
    })],
    ['contradictory-dispatch-phase', (slot: PackReviewGptRoundRecord['sourceSlots'][number]) => ({
      ...slot,
      terminalResult: storedTerminalTurnResult('inv-2469-first-attempt', {
        state: 'driver_error', cause: 'connect_over_cdp_failed', send_count: 0,
        diagnostics: { persisted_observation: { phase: 'dispatching', send_count: 0 } },
      }),
    })],
    ['conflicting-comment-provenance', (slot: PackReviewGptRoundRecord['sourceSlots'][number]) => ({
      ...slot,
      terminalResult: storedTerminalTurnResult('inv-2469-first-attempt', {
        state: 'driver_error', cause: 'connect_over_cdp_failed', send_count: 0,
        source_comment_reconciliation: 'conflict',
      }),
    })],
    ['contradictory-send-flag', (slot: PackReviewGptRoundRecord['sourceSlots'][number]) => ({
      ...slot,
      terminalResult: storedTerminalTurnResult('inv-2469-first-attempt', {
        state: 'driver_error', cause: 'connect_over_cdp_failed', send_count: 0,
        send_attempted: 'unknown',
      }),
    })],
    ['started-without-terminal', (slot: PackReviewGptRoundRecord['sourceSlots'][number]) => ({
      slotId: slot.slotId, ordinal: slot.ordinal, lifecycle: 'invocation_started' as const,
      attemptOrdinal: 1, invocationId: 'inv-2469-first-attempt',
    })],
  ])('does not classify unsafe 0/3 witness: %s', async (name, mutate) => {
    // Build persisted negative evidence directly. The incumbent store rightly
    // rejects overwriting terminal attempt results after they are recorded.
    const f = seedOrphan(name === 'started-without-terminal' ? 'planned' : 'first-attempt', mutate);
    f.expire();
    const result = await reconcileStalePackReviewRuns(f.input);
    expect(result.results).toEqual(expect.arrayContaining([
      expect.objectContaining({
        runId: f.runId, terminalized: false, statusReconciled: false,
        reason: 'gpt_zero_judgment_first_attempt_or_comment_census_unproven',
      }),
    ]));
    expect(getPackReviewRun(f.runId, f.options)?.status).toBe('reviewing');
  });

  it.each(['actor-failure', 'census-failure'] as const)(
    'fails closed on incomplete typed comment witness (%s)', async (mode) => {
      const f = seedOrphan();
      f.expire();
      const result = await reconcileStalePackReviewRuns({
        ...f.input,
        fixtureGptSourceCommentTransport: {
          resolveActorLogin: async () => {
            if (mode === 'actor-failure') throw new Error('synthetic actor offline');
            return 'synthetic-reviewer';
          },
          listComments: async () => {
            if (mode === 'census-failure') throw new Error('synthetic page failed');
            return [];
          },
          getComment: async () => { throw new Error('not credentialed'); },
        },
      });
      expect(result.results).toEqual(expect.arrayContaining([
        expect.objectContaining({ runId: f.runId, terminalized: false, statusReconciled: false }),
      ]));
      expect(getPackReviewRun(f.runId, f.options)?.status).toBe('reviewing');
    },
  );

  it('returns the fresh-review command for a terminalized 0/3 run, never a same-run reconcile loop', async () => {
    // Issue #2870: a terminal failed no-verdict GPT run is history; the next
    // step is a fresh same-head review run, not another reconcile of this run.
    const f = seedOrphan();
    f.expire();
    const output = await reconcileStalePackReviewRuns(f.input);
    const terminal = output.results.find((row) => row.runId === f.runId && row.terminalized === true)!;
    const action = String(terminal.nextAction);
    expect(action).toMatch(/^(start the fresh review run now: |after the shared account cooldown expires at )/);
    expect(action).toContain('pack-gpt-review');
    expect(action).toContain('--project ' + projectId);
    expect(action).toContain('--pr-number 2469');
    expect(action).not.toContain('scripts/pack-review-runner.ts reconcile');
    expect(action).not.toMatch(/(?:\s)(?:retry|reset)(?:\s|$)/);
    const again = await reconcileStalePackReviewRuns(f.input);
    const repeated = again.results.find((row) => row.runId === f.runId && typeof row.nextAction === 'string');
    expect(String(repeated?.nextAction)).not.toContain('scripts/pack-review-runner.ts reconcile');
  });

  it('starts a fresh run ID after zero-judgment failed history even when the old attempt is unobservable', async () => {
    const f = seedOrphan();
    f.expire();
    await reconcileStalePackReviewRuns(f.input);
    vi.useRealTimers();
    selectProjectCard(f.options.storeRoot);
    process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/fixture/project';
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;
    const invocations: string[] = [];
    const failedBefore = getPackReviewRun(f.runId, f.options)!;
    const result = await startPackReview({
      ...f.options,
      sourceRepoRoot: repoRoot, prNumber, headSha: HEAD_A,
      tier: 'T2', claimMode: 'preacquired',
      preacquiredClaim: ownedFixtureReviewStartClaim(f.options.storeRoot, prNumber, HEAD_A),
      fixturePrState: 'OPEN', fixtureRepoSlug: repoSlug,
      fixtureCurrentPrHeadSha: HEAD_A, fixturePostReviewHeadSha: HEAD_A,
      fixtureIssueTitle: "Independent linked Issue", fixtureIssueBody: issueBody,
      fixtureIssueNumber: prNumber,
      fixtureGptAttemptObserver: async () => ({
        state: 'observation_unavailable' as const, replacementEligible: false,
      }),
      fixtureAfterGptInvocationBound: async ({ slotId }) => { invocations.push(slotId); },
      fixtureReviewBySourceSlot: {
        'source-01': [{ stdout: successfulCleanReviewPayload('inv-source-01') }],
        'source-02': [{ stdout: successfulCleanReviewPayload('inv-source-02') }],
        'source-03': [{ stdout: successfulCleanReviewPayload('inv-source-03') }],
      },
      fixtureRequiredStatusWriter: async () => {},
    });
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, created: true });
    expect(result.reason).not.toBe('observation_unavailable');
    expect(String(result.runId)).not.toBe(f.runId);
    // Only the fresh run launches; the failed run is never resumed or resent.
    expect(invocations.length).toBeGreaterThan(0);
    const failedAfter = getPackReviewRun(f.runId, f.options)!;
    expect(failedAfter).toMatchObject({ status: 'failed', failureReason: failure });
    expect(failedAfter.reviewVerdict).toBeUndefined();
    expect(failedAfter.reviewRound?.sourceSlots).toEqual(failedBefore.reviewRound?.sourceSlots);
  });

  it('consumes ordinal 1 once through a fresh run ID after terminal failed 0/3 history', async () => {
    const f = seedOrphan();
    f.expire();
    await reconcileStalePackReviewRuns(f.input);
    vi.useRealTimers();
    selectProjectCard(f.options.storeRoot);
    process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/fixture/project';
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;
    const launched: string[] = [];
    const result = await startPackReview({
      ...f.options,
      sourceRepoRoot: repoRoot, prNumber, headSha: HEAD_A,
      tier: 'T2', claimMode: 'preacquired',
      preacquiredClaim: ownedFixtureReviewStartClaim(f.options.storeRoot, prNumber, HEAD_A),
      fixturePrState: 'OPEN', fixtureRepoSlug: repoSlug,
      fixtureCurrentPrHeadSha: HEAD_A, fixturePostReviewHeadSha: HEAD_A,
      fixtureIssueTitle: "Independent linked Issue", fixtureIssueBody: issueBody,
      fixtureIssueNumber: prNumber,
      fixtureAfterGptInvocationBound: async ({ slotId }) => { launched.push(slotId); },
      fixtureReviewBySourceSlot: {
        'source-01': [{ stdout: successfulCleanReviewPayload('inv-source-01') }],
        'source-02': [{ stdout: successfulCleanReviewPayload('inv-source-02') }],
        'source-03': [{ stdout: successfulCleanReviewPayload('inv-source-03') }],
      },
      fixtureRequiredStatusWriter: async () => {},
    });
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, created: true });
    const freshId = String(result.runId);
    expect(freshId).not.toBe(f.runId);
    expect(launched.length).toBeGreaterThan(0);
    expect(getPackReviewRun(f.runId, f.options)).toMatchObject({ status: 'failed', failureReason: failure });
    expect(getPackReviewRun(f.runId, f.options)?.reviewVerdict).toBeUndefined();
    expect(getPackReviewRun(freshId, f.options)?.reviewVerdict).toBe('clean');
    expect(readPackReviewAuthority(prNumber, { storeRoot: f.options.storeRoot })?.cycle?.consumedRoundOrdinals)
      .toEqual([1]);
  });

  it('preserves failure-only notification channel across repeated 0/3 reconciliation', async () => {
    const f = seedOrphan();
    updatePackReviewRun(f.runId, {
      workerNotificationBinding: {
        schemaVersion: 1, runtime: 'cursor', id: 'synthetic-worker-2469',
        generation: 'synthetic-generation', workspacePath: '/synthetic/worktree',
        headSha: HEAD_A,
      },
    } as unknown as Parameters<typeof updatePackReviewRun>[1], f.options);
    f.expire();
    const sent: string[] = [];
    const input = {
      ...f.input,
      fixtureWorkerNotifier: async (request: { idempotencyKey: string }) => {
        sent.push(request.idempotencyKey);
        return { state: 'submitted' as const, reason: 'synthetic-notification-sent' };
      },
    };
    await reconcileStalePackReviewRuns(input);
    await reconcileStalePackReviewRuns(input);
    expect(sent).toEqual([`worker-notification:no-judgment:${f.runId}:${HEAD_A}`]);
    expect(getPackReviewRun(f.runId, f.options)?.deliveryOutcomes.noJudgmentWorkerNotification)
      .toMatchObject({ state: 'succeeded' });
  });

  it('republishes same-run pending after a delayed zero-judgment error finishes', async () => {
    const f = seedOrphan();
    f.expire();
    const external: string[] = [];
    let requeued = false;
    const result = await reconcileStalePackReviewRuns({
      ...f.input,
      fixtureRequiredStatusWriter: async (request) => {
        if (request.state === 'error' && !requeued) {
          requeued = true;
          updatePackReviewRun(f.runId, {
            status: 'queued', latestRunStatus: 'queued',
            failureReason: undefined, stale: undefined,
          }, f.options);
          external.push('pending');
        }
        external.push(request.state);
      },
    });
    expect(external).toEqual(['pending', 'error', 'pending']);
    expect(result.results).toEqual(expect.arrayContaining([
      expect.objectContaining({
        runId: f.runId, statusReconciled: false,
        reason: 'same_run_pending_status_restored',
        statusPublication: 'authoritative_pending_restored',
      }),
    ]));
    expect(getPackReviewRun(f.runId, f.options)).toMatchObject({
      status: 'queued', deliveryOutcomes: { requiredStatus: { state: 'succeeded' } },
    });
    expect(readPackReviewAuthority(prNumber, { storeRoot: f.options.storeRoot })?.cycle?.consumedRoundOrdinals).toEqual([]);
  });

  it.each(['write-failed', 'head-advanced'] as const)(
    'never claims 0/3 error publication without verified status (%s)', async (mode) => {
      const f = seedOrphan();
      f.expire();
      let head = HEAD_A;
      const result = await reconcileStalePackReviewRuns({
        ...f.input,
        fixtureReadCurrentPrHead: async () => head,
        fixtureRequiredStatusWriter: async (request) => {
          if (request.state !== 'error') return;
          if (mode === 'write-failed') throw new Error('synthetic status outage');
          head = HEAD_B;
        },
      });
      expect(result.results).toEqual(expect.arrayContaining([
        expect.objectContaining({ runId: f.runId, statusReconciled: false }),
      ]));
      expect(getPackReviewRun(f.runId, f.options)?.failureReason).toBe(failure);
    },
  );
});

describe('Issue #2496 r03 public GPT command settlement', () => {
  it('partial-202-not-settled', async () => {
    const result = await runPackGptReviewCommand({ prNumber: 2496 }, {
      env: {}, stderr: { write: () => undefined },
      startReview: async () => ({
        ok: true, created: true, reason: 'gpt_sources_partial_pending_reconcile:2/3',
        prNumber: 2496, headSha: HEAD_A, runId: 'prr-partial',
        status: 'reviewing', httpStatus: 202,
      }),
    });
    expect(result.exitCode).toBe(1);
    expect(result.result).toMatchObject({
      ok: false, created: true, runnerReason: 'gpt_sources_partial_pending_reconcile:2/3',
      status: 'reviewing', runId: 'prr-partial',
      outcome: 'review_not_settled', nextAction: expect.stringContaining('observe'),
    });
  });

  it('journal-failed-not-complete', async () => {
    const result = await runPackGptReviewCommand({ prNumber: 2496 }, {
      env: {}, stderr: { write: () => undefined },
      startReview: async () => ({
        ok: true, created: true, reason: 'journal_write_failed',
        prNumber: 2496, headSha: HEAD_A, runId: 'prr-journal',
        status: 'up_to_date', httpStatus: 201,
      }),
    });
    expect(result.exitCode).toBe(1);
    expect(result.result).toMatchObject({
      ok: false, outcome: 'review_not_settled', runId: 'prr-journal',
      runnerReason: 'journal_write_failed', nextAction: expect.stringContaining('journal'),
    });
  });

  it('prose-harvest-failed-actionable', async () => {
    const result = await runPackGptReviewCommand({ prNumber: 2496 }, {
      env: {}, stderr: { write: () => undefined },
      startReview: async () => ({
        ok: false, created: true, reason: 'harvest_failed', status: 'failed',
        prNumber: 2496, headSha: HEAD_A, runId: 'prr-prose',
      }),
    });
    expect(result.exitCode).toBe(1);
    expect(result.result).toMatchObject({
      ok: false, runnerReason: 'harvest_failed', status: 'failed',
      nextAction: expect.stringContaining('same-run slots'),
    });
  });

  it('accepts a verified delivered round but not an unobserved status', async () => {
    for (const verified of [false, true]) {
      const result = await runPackGptReviewCommand({ prNumber: 2496 }, {
        env: {}, stderr: { write: () => undefined },
        startReview: async () => ({
          ok: true, created: true, reason: 'completed', status: 'commented',
          prNumber: 2496, headSha: HEAD_A, runId: 'prr-verified',
          publicationHeadSha: HEAD_A, publicationVerified: verified,
        }),
      });
      expect(result.exitCode).toBe(verified ? 0 : 1);
    }
  });

  it('retains a distinct publication failure even when the runner accepted delivery work', async () => {
    const result = await runPackGptReviewCommand({ prNumber: 2496 }, {
      env: {}, stderr: { write: () => undefined },
      startReview: async () => ({
        ok: true, created: true, reason: 'completed_with_delivery_failures',
        publicationVerified: false,
        publicationReason: 'review_comment_not_published',
        prNumber: 2496, headSha: HEAD_A, runId: 'prr-comment-uncertain',
        status: 'up_to_date',
      }),
    });
    expect(result.exitCode).toBe(1);
    expect(result.result).toMatchObject({
      ok: false, created: true, outcome: 'review_not_settled',
      reason: 'review_comment_not_published',
      runnerReason: 'completed_with_delivery_failures',
      runId: 'prr-comment-uncertain',
      headSha: HEAD_A,
      nextAction: expect.stringContaining('do not blindly duplicate'),
    });
  });
});

describe('Issue #2496 r03 genuine GPT source delivery and status observation', () => {
  function fixture(prNumber: number, tier: 'T1' | 'T2' | 'T3' = 'T2', historical = true) {
    const storeRoot = tempRoot('opk-2496-gpt-observed-status-');
    if (historical) historicalGptCycle(storeRoot, prNumber, tier);
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);
    process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/fixture/project';
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;
    const statuses: string[] = [];
    let observed: string | undefined;
    // Explicit synthetic GitHub surfaces: an original COMMENT and a canonical
    // REVIEW must both exist and match the immutable run, even in Vitest.
    const sourceComments: PackGptSourceGithubComment[] = [];
    const sourceTransport: PackGptSourceCommentTransport = {
      resolveActorLogin: async () => 'browser-gpt-bot',
      listComments: async () => [...sourceComments],
      getComment: async (id) => {
        const found = sourceComments.find((comment) => comment.id === id);
        if (!found) throw new Error('synthetic original source missing');
        return found;
      },
    };
    const reviews: GithubReviewSummary[] = [];
    const reviewTransport: GithubReviewTransport = {
      resolveActorLogin: async () => 'pack-review-bot',
      listReviews: async () => [...reviews],
      postReview: async ({ body, commitId }) => {
        const id = prNumber * 10 + 11 + reviews.length;
        const url = `https://github.com/chetwerikoff/orchestrator-pack/pull/${prNumber}#pullrequestreview-${id}`;
        reviews.push({
          id, body, commitId, state: 'COMMENTED', userLogin: 'pack-review-bot',
          submittedAt: new Date().toISOString(), url,
        });
        return { id, url };
      },
      dismissReview: async () => { throw new Error('synthetic REVIEW dismissal not authorized'); },
    };
    const input = {
      projectId: 'orchestrator-pack', storeRoot, sourceRepoRoot: repoRoot,
      prNumber, headSha: HEAD_A, reviewerOverride: 'gpt' as const,
      fixtureCurrentPrHeadSha: HEAD_A, fixturePostReviewHeadSha: HEAD_A,
      fixturePrState: 'OPEN' as const,
      fixturePrBody: `Closes #${prNumber}`, fixturePostReviewPrBody: `Closes #${prNumber}`,
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
      fixtureIssueNumber: prNumber,
      fixtureIssueTitle: `[${tier}] Same head status`, fixtureIssueBody: `\`\`\`complexity-tier\ntier: ${tier}\n\`\`\``,
      claimMode: 'preacquired' as const,
      fixtureGptSourceCommentTransport: sourceTransport,
      fixtureGithubReviewTransport: reviewTransport,
      fixtureBeforeGptSourceCommentCensus: async ({ identity }: { identity: PackGptSourceIdentity }) => {
        if (sourceComments.some((comment) => comment.body.includes(`invocation=${identity.invocationId}`))) return;
        const id = prNumber * 100 + sourceComments.length + 1;
        const createdAt = new Date().toISOString();
        sourceComments.push({
          id, body: formatPackGptSourceCommentEnvelope(identity, 'NO_FINDINGS'),
          actorLogin: 'browser-gpt-bot', createdAt, updatedAt: createdAt,
          url: `https://github.com/chetwerikoff/orchestrator-pack/pull/${prNumber}#issuecomment-${id}`,
          issueUrl: `https://api.github.com/repos/chetwerikoff/orchestrator-pack/issues/${prNumber}`,
        });
      },
      fixtureReviewBySourceSlot: {
        'source-01': [{ stdout: successfulCleanReviewPayload('inv-2496-gpt-source-01') }],
        'source-02': [{ stdout: successfulCleanReviewPayload('inv-2496-gpt-source-02') }],
        'source-03': [{ stdout: successfulCleanReviewPayload('inv-2496-gpt-source-03') }],
      },
      fixtureRequiredStatusReader: async (headSha: string) => {
        expect(headSha).toBe(HEAD_A);
        return observed;
      },
      fixtureRequiredStatusWriter: async (request: { state: string }) => {
        statuses.push(request.state);
        observed = request.state;
      },
      fixtureWorkerNotifier: async () => ({ state: 'delivered' as const, reason: 'fixture' }),
    };
    return {
      input, statuses, storeRoot, reviews,
      setObserved: (value: string | undefined) => { observed = value; },
      getObserved: () => observed,
    };
  }

  it.each([false, true])('Issue #2960: persisted ordinary T3 rounds use their frozen policy (historical=%s)', async (historical) => {
    const prNumber = historical ? 296002 : 296001;
    const f = fixture(prNumber, 'T3', historical);
    process.env.OPK_BOUND_ISSUE_SNAPSHOT_STORE_DIR = path.join(f.storeRoot, 'bound-issue-snapshots');
    const version = historical ? PACK_REVIEW_TIERED_SOURCE_ACCOUNTING_VERSION : PACK_REVIEW_TWO_SOURCE_ACCOUNTING_VERSION;
    const count = historical ? 3 : 2;
    const slots = Array.from({ length: count }, (_, index) => 'source-' + String(index + 1).padStart(2, '0'));
    const originalBody = f.input.fixtureIssueBody + '\n\n## Acceptance criteria\n- Preserve original behavior.\n';
    const input = {
      ...f.input, fixtureIssueBody: originalBody,
      fixtureRequiredCiPolicy: { contexts: ['CI'], checks: [] },
      fixtureRequiredCiChecks: [{ name: 'CI', state: 'SUCCESS' }],
      fixtureRequiredCiHeadAfterGate: HEAD_A,
    };
    const options = { projectId: f.input.projectId, storeRoot: f.storeRoot };
    const startRound = async (body: string, ordinal: number, cap: number, expectedVersion: string, expectedSlots: string[]) => {
      const attempts: Record<string, Array<{ stdout: string; exitCode: number }>> = {};
      const launched: string[] = [];
      const result = await startPackReview({
        ...input, fixtureIssueBody: body,
        fixtureReviewBySourceSlot: attempts,
        fixtureAfterGptInvocationBound: ({ slotId, invocationId }) => {
          launched.push(slotId);
          attempts[slotId] = [{ stdout: successfulCleanReviewPayload(invocationId), exitCode: 0 }];
        },
      });
      expect(result, JSON.stringify(result)).toMatchObject({
        ok: true, created: true,
        coverage: { kind: 'complete', completedSourceCount: expectedSlots.length, cardinality: expectedSlots.length },
      });
      const run = getPackReviewRun(String(result.runId), options)!;
      expect(launched).toEqual(expectedSlots);
      expect(run).toMatchObject({
        accountingVersion: expectedVersion, logicalRoundOrdinal: ordinal, logicalRoundCap: cap,
        reviewVerdict: 'clean',
        reviewRound: { accountingVersion: expectedVersion, roundOrdinal: ordinal,
          cardinality: expectedSlots.length, settledSourceCount: expectedSlots.length },
      });
      expect(run.reviewRound!.sourceSlots.map((slot) => slot.slotId)).toEqual(expectedSlots);
      expect(run.reviewRound!.sourceSlots.every((slot) => slot.terminalClass === 'complete_clean')).toBe(true);
      expect(f.reviews.at(-1)?.body).not.toContain('degraded after timeout');
      return run;
    };

    const first = await startRound(originalBody, 1, 2, version, slots);
    const cycle = readPackReviewAuthority(prNumber, { storeRoot: f.storeRoot })!.cycle!;
    expect(cycle.consumedRoundOrdinals).toEqual([1]);
    expect(cycle.gptSourceAccountingVersion).toBe(historical ? undefined : PACK_REVIEW_TWO_SOURCE_ACCOUNTING_VERSION);
    expect(cycle.reviewStageComplete).not.toBe(true);
    expect(f.getObserved()).toBe('pending');
    const second = await startRound(originalBody, 2, 2, version, slots);
    expect(second.id).not.toBe(first.id);
    expect(second.reviewCycleId).toBe(first.reviewCycleId);
    expect(readPackReviewAuthority(prNumber, { storeRoot: f.storeRoot })?.cycle).toMatchObject({
      cycleId: cycle.cycleId, frozenCap: 2, consumedRoundOrdinals: [1, 2], reviewStageComplete: true,
    });
    expect(f.getObserved()).toBe('success');
    expect(getPackReviewRun(first.id, options)?.reviewRound).toEqual(first.reviewRound);

    if (!historical) {
      const amendedBody = originalBody.replace('Preserve original behavior.', 'Require the corrected behavior.');
      const admitted = await maybeAdmitPackReviewBodyAmendment({
        ...input, fixtureIssueBody: amendedBody, repoSlug: input.fixtureRepoSlug,
      }, { ...options, repoSlug: input.fixtureRepoSlug });
      expect(admitted, JSON.stringify(admitted)).toMatchObject({
        amendmentAdmission: true, reason: 'body_amendment_admitted', requiredStatusState: 'pending',
      });
      const amendment = readPackReviewAuthority(prNumber, { storeRoot: f.storeRoot })!.cycle!;
      expect(amendment.cycleId).not.toBe(cycle.cycleId);
      expect(amendment).toMatchObject({
        frozenTier: 'T3', frozenCap: 1, gptSourceAccountingVersion: PACK_REVIEW_TWO_SOURCE_ACCOUNTING_VERSION,
      });
      const final = await startRound(amendedBody, 1, 1, PACK_REVIEW_TWO_SOURCE_ACCOUNTING_VERSION, ['source-01', 'source-02']);
      expect(final.reviewCycleId).toBe(amendment.cycleId);
      expect(f.getObserved()).toBe('success');
      expect(readPackReviewAuthority(prNumber, { storeRoot: f.storeRoot })?.cycle).toMatchObject({
        cycleId: amendment.cycleId, consumedRoundOrdinals: [1], reviewStageComplete: true,
      });
      expect(listPackReviewRuns(options)).toHaveLength(3);
    }
  });

  it.each(['T1', 'T2'] as const)('Issue #2960: new %s requires and persists both sources', async (tier) => {
    const f = fixture(tier === 'T1' ? 296003 : 296004, tier, false);
    const launched: string[] = [];
    const result = await startPackReview({
      ...f.input, fixtureAfterGptInvocationBound: ({ slotId }) => { launched.push(slotId); },
    });
    expect(result, JSON.stringify(result)).toMatchObject({
      ok: true, created: true,
      coverage: { kind: 'complete', cardinality: 2, completedSourceCount: 2 },
    });
    const run = getPackReviewRun(String(result.runId), { projectId: f.input.projectId, storeRoot: f.storeRoot })!;
    expect(launched).toEqual(['source-01', 'source-02']);
    expect(run).toMatchObject({
      accountingVersion: PACK_REVIEW_TWO_SOURCE_ACCOUNTING_VERSION, logicalRoundOrdinal: 1, logicalRoundCap: 1,
      reviewRound: { accountingVersion: PACK_REVIEW_TWO_SOURCE_ACCOUNTING_VERSION, cardinality: 2, settledSourceCount: 2 },
    });
    expect(run.reviewRound!.sourceSlots.map((slot) => slot.slotId)).toEqual(['source-01', 'source-02']);
    expect(run.reviewRound!.sourceSlots.every((slot) => slot.terminalClass === 'complete_clean')).toBe(true);
    expect(f.getObserved()).toBe('success');
  });

  it.each(['source', 'review'] as const)(
    'Issue #2748: missing modeled original %s GitHub evidence cannot confirm success in harness',
    async (missing) => {
      const f = fixture(249606);
      const result = await startPackReview({
        ...f.input,
        ...(missing === 'source'
          ? { fixtureGptSourceCommentTransport: undefined }
          : { fixtureGithubReviewTransport: undefined }),
      });
      expect(result.publicationVerified).not.toBe(true);
      expect(f.statuses).not.toContain('success');
    },
  );

  it('gpt-verified-delivery-and-notification-only-nonblocking', async () => {
    const f = fixture(249601);
    const reader = vi.fn(f.input.fixtureRequiredStatusReader);
    const result = await startPackReview({
      ...f.input,
      fixtureRequiredStatusReader: reader,
      fixtureWorkerNotifier: async () => { throw new Error('offline GPT worker notification failure'); },
    });
    expect(result).toMatchObject({
      ok: true, created: true, reason: 'completed',
      publicationVerified: true, publicationHeadSha: HEAD_A, requiredStatusState: 'success',
    });
    const run = getPackReviewRun(String(result.runId), { projectId: 'orchestrator-pack', storeRoot: f.storeRoot });
    expect(run?.reviewRound?.reviewer).toBe('gpt');
    expect(run?.reviewRound?.sourceSlots).toHaveLength(2);
    expect(run?.deliveryOutcomes.workerNotification?.state).toBe('failed');
    expect(f.statuses).toEqual(['pending', 'success']);
    expect(reader).toHaveBeenCalledWith(HEAD_A);
  });

  it('Issue #2815: yielded concurrent delivery resumes the terminal journal without source resend', async () => {
    const f = fixture(281511);
    const sourceLaunch = vi.fn();
    const first = await startPackReview({ ...f.input,
      fixtureAfterGptInvocationBound: sourceLaunch,
      fixtureBeforeGptAggregateSettlement: async ({ runId }) => {
        await reconcileStalePackReviewRuns({ ...f.input, repoSlug: f.input.fixtureRepoSlug,
           runId, immediate: true, recoverActiveGptSources: true,
           fixtureGithubReviewTransport: { ...f.input.fixtureGithubReviewTransport,
             resolveActorLogin: async () => { throw new Error('synthetic reconciler exits before REVIEW preparation'); } },
        });
      },
    });
    expect(first).toMatchObject({ reason: 'concurrent_reconcile_owns_delivery', publicationVerified: false });
    expect(f.reviews).toHaveLength(0);
    const before = getPackReviewRun(String(first.runId), { projectId: f.input.projectId, storeRoot: f.storeRoot })!;
    expect(before).toMatchObject({ status: 'up_to_date', journalOutcome: { state: 'persisted' } });
    const sourceCount = sourceLaunch.mock.calls.length;
    const resume = await reconcileStalePackReviewRuns({ ...f.input, repoSlug: f.input.fixtureRepoSlug,
      runId: before.id, immediate: true });
    expect(resume.results, JSON.stringify(resume)).toContainEqual(expect.objectContaining({
      runId: before.id, reason: 'gpt_journaled_delivery_resumed', statusReconciled: true,
    }));
    expect(f.reviews).toHaveLength(1);
    expect(f.reviews[0]!.body).toContain('Run: `' + before.id + '`');
    expect(f.reviews[0]!.commitId).toBe(HEAD_A);
    expect(getPackReviewRun(before.id, { projectId: f.input.projectId, storeRoot: f.storeRoot })?.reviewRound)
      .toEqual(before.reviewRound);
    expect(sourceLaunch).toHaveBeenCalledTimes(sourceCount);
    expect(listPackReviewRuns({ projectId: f.input.projectId, storeRoot: f.storeRoot })).toHaveLength(1);
    await reconcileStalePackReviewRuns({ ...f.input, repoSlug: f.input.fixtureRepoSlug, immediate: true });
    expect(f.reviews).toHaveLength(1);
  });

  it('status-post-late-ack-restores-or-unresolved for genuine GPT', async () => {
    const f = fixture(249602);
    const result = await startPackReview({
      ...f.input,
      fixtureRequiredStatusWriter: async (request) => {
        f.statuses.push(request.state);
        const attempts = f.statuses.filter((state) => state === 'success').length;
        // The first ACK is followed by a visible older error status.
        f.setObserved(request.state === 'success' && attempts === 1 ? 'error' : request.state);
      },
    });
    expect(result).toMatchObject({
      ok: true, created: true, publicationVerified: true,
      publicationHeadSha: HEAD_A, requiredStatusState: 'success',
    });
    expect(f.statuses.filter((state) => state === 'success')).toHaveLength(2);
    expect(f.getObserved()).toBe('success');
  });

  it('status-ack-unobserved-not-settled for genuine GPT', async () => {
    const f = fixture(249603);
    const result = await startPackReview({
      ...f.input,
      fixtureRequiredStatusReader: async () => undefined,
    });
    expect(result).toMatchObject({
      ok: false, created: true, reason: 'status_not_published:current_head_status_unconfirmed',
      publicationVerified: false,
      publicationReason: 'status_not_published:current_head_status_unconfirmed',
      nextAction: expect.any(String),
    });
    expect(result).not.toHaveProperty('publicationHeadSha');
    expect(f.statuses.filter((state) => state === 'success')).toHaveLength(2);
  });


  it('Issue #2748: persistent fresh-run 409 status observation cannot report completed', async () => {
    const f = fixture(249607);
    let reads = 0;
    const result = await startPackReview({
      ...f.input,
      fixtureRequiredStatusReader: async () => {
        reads += 1;
        throw new Error('HTTP 409: persistent synthetic exact-head status conflict');
      },
    });
    expect(result).toMatchObject({
      ok: false, created: true, publicationVerified: false,
      nextAction: expect.any(String), httpStatus: 409,
    });
    expect(result.reason).not.toBe('completed');
    expect(result).not.toHaveProperty('publicationHeadSha');
    expect(reads).toBeGreaterThanOrEqual(3);
    expect(f.statuses).toContain('success');
  });

  it('status-failed-comment-success-reposts via the same GPT journaled PR-led resume', async () => {
    const f = fixture(249604);
    let denyFirstTerminalPost = true;
    const writer = async (request: { state: string }) => {
      f.statuses.push(request.state);
      if (request.state === 'success' && denyFirstTerminalPost) {
        denyFirstTerminalPost = false;
        throw new Error('offline required-status POST failed');
      }
      f.setObserved(request.state);
    };
    const first = await startPackReview({ ...f.input, fixtureRequiredStatusWriter: writer });
    expect(first).toMatchObject({
      ok: false, created: true, publicationVerified: false,
      publicationReason: 'status_not_published:failed_required_status_channel',
    });
    expect(f.statuses.filter((state) => state === 'success')).toHaveLength(1);
    const priorRun = getPackReviewRun(String(first.runId), { projectId: 'orchestrator-pack', storeRoot: f.storeRoot });
    const priorAttempts = priorRun?.reviewRound?.sourceSlots.map((slot) => ({
      slotId: slot.slotId, invocationId: slot.invocationId, attemptOrdinal: slot.attemptOrdinal,
    }));
    expect(priorAttempts).toHaveLength(2);
    const noNewSourceInvocations = vi.fn(() => { throw new Error('journaled status resume must never resend GPT sources'); });
    const recovered = await startPackReview({
      ...f.input,
      fixtureRequiredStatusWriter: writer,
      fixtureAfterGptInvocationBound: noNewSourceInvocations,
    });
    expect(recovered).toMatchObject({
      ok: true, created: false, reused: true, recovered: true,
      runId: first.runId, reason: 'resumed_journaled_delivery',
      publicationVerified: true, publicationHeadSha: HEAD_A, requiredStatusState: 'success',
    });
    expect(f.statuses.filter((state) => state === 'success')).toHaveLength(2);
    const runs = listPackReviewRuns({ projectId: 'orchestrator-pack', storeRoot: f.storeRoot });
    expect(runs).toHaveLength(1);
    expect(runs[0]?.reviewRound?.sourceSlots.map((slot) => ({
      slotId: slot.slotId, invocationId: slot.invocationId, attemptOrdinal: slot.attemptOrdinal,
    }))).toEqual(priorAttempts);
    expect(noNewSourceInvocations).not.toHaveBeenCalled();
  });

  it('genuine GPT head drift does not inherit an earlier acknowledged status', async () => {
    const f = fixture(249605);
    let liveHead = HEAD_A;
    const result = await startPackReview({
      ...f.input,
      fixtureReadCurrentPrHead: async () => liveHead,
      fixtureRequiredStatusWriter: async (request) => {
        f.statuses.push(request.state);
        f.setObserved(request.state);
        if (request.state === 'success') liveHead = HEAD_B;
      },
    });
    expect(result).toMatchObject({
      ok: false, created: true, publicationVerified: false,
      publicationReason: expect.stringContaining('status_not_published'),
    });
    expect(result).not.toHaveProperty('publicationHeadSha');
  });
});

describe('Issue #2496 native PR-only command settlement compatibility', () => {
  it.each(['claude', 'codex'] as const)(
    'keeps a delivered %s result successful without GPT-only publication proof',
    async (reviewer) => {
      const execution = await runPackGptReviewCommand({ prNumber: 1111 }, {
        env: {}, stderr: { write: () => undefined },
        startReview: async () => ({
          ok: true, created: true, reused: false, resolvedReviewer: reviewer,
          reason: 'completed', status: 'up_to_date', httpStatus: 201,
          prNumber: 1111, headSha: HEAD_A, runId: `prr-native-${reviewer}`,
        }),
      });
      expect(execution).toMatchObject({
        exitCode: 0, result: {
          ok: true, created: true, resolvedReviewer: reviewer,
          reason: 'completed', status: 'up_to_date',
        },
      });
      expect(execution.result).not.toHaveProperty('publicationVerified');
    },
  );

  it.each([
    ['unselected', undefined, 'completed', 'up_to_date', 201, undefined],
    ['GPT without status observation', 'gpt', 'completed', 'up_to_date', 201, undefined],
    ['native failed delivery', 'claude', 'completed_with_delivery_failures', 'up_to_date', 201, undefined],
    ['native unfinished review', 'codex', 'completed', 'reviewing', 201, undefined],
    ['native accepted-but-pending', 'codex', 'completed', 'up_to_date', 202, undefined],
    ['native explicit unverified publication', 'claude', 'completed', 'up_to_date', 201, false],
  ] as const)(
    'does not turn %s into a settled terminal result',
    async (_label, reviewer, reason, status, httpStatus, publicationVerified) => {
      const execution = await runPackGptReviewCommand({ prNumber: 1111 }, {
        env: {}, stderr: { write: () => undefined },
        startReview: async () => ({
          ok: true, created: true, reused: false,
          ...(reviewer ? { resolvedReviewer: reviewer } : {}),
          ...(publicationVerified === undefined ? {} : { publicationVerified }),
          reason, status, httpStatus,
          prNumber: 1111, headSha: HEAD_A, runId: 'prr-negative-native-shape',
        }),
      });
      expect(execution).toMatchObject({
        exitCode: 1, result: {
          ok: false, created: true, outcome: 'review_not_settled',
          runnerReason: reason,
          nextAction: expect.any(String),
        },
      });
    },
  );
});


describe('Issue #2523 persisted zero-send and credentialed source recovery', () => {
  const projectId = 'orchestrator-pack';
  const repoSlug = 'chetwerikoff/orchestrator-pack';
  const prNumber = 2523;
  const issueBody = [String.fromCharCode(96).repeat(3) + 'complexity-tier',
    'tier: T2', String.fromCharCode(96).repeat(3)].join('\n');

  function seed(commentsToPublish: number, sourceReplies: Record<number, string> = {}, tier: 'T2' | 'T3' = 'T2') {
    const sourceIssueBody = tier === 'T2' ? issueBody : issueBody.replace('tier: T2', 'tier: T3');
    const storeRoot = tempRoot('opk-2523-source-recovery-');
    harnessEnv(storeRoot, path.join(storeRoot, 'review.json'));
    process.env.PACK_REVIEW_RUN_STALE_MINUTES = '2';
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-10-10T08:00:00.000Z'));
    const options = { projectId, storeRoot };
    const authority = initializePackReviewAuthority({
      prNumber, headSha: HEAD_A, tier,
      capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      options: { storeRoot },
    });
    const invocationIds = Array.from({ length: 3 }, (_, index) =>
      '25232523-2523-4252-8252-' + String(index + 1).padStart(12, '0'));
    const reviewRound: PackReviewGptRoundRecord = {
      schema: 'pack-review-gpt-round/v1', reviewer: 'gpt', tier,
      roundOrdinal: 1, cardinality: 3, issueNumber: 2523,
      boundIssueSnapshotDigest: computeBoundIssueSnapshotHash(sourceIssueBody),
      sourceSlots: invocationIds.map((invocationId, index) => ({
        slotId: 'source-' + String(index + 1).padStart(2, '0'),
        ordinal: index + 1, lifecycle: 'terminal' as const,
        invocationId, attemptOrdinal: 1,
        admissionStartedAtUtc: '2026-10-10T08:00:00.000Z',
        terminalClass: 'driver_error:connect_over_cdp_failed',
        terminalResult: storedTerminalTurnResult(invocationId, {
          state: 'driver_error', cause: 'connect_over_cdp_failed',
          send_count: 0, send_attempted: false,
        }),
      })),
    };
    const run = createPackReviewRun({
      ...options, prNumber, headSha: HEAD_A, canonicalRepository: repoSlug,
      trustedPackRoot: repoRoot, sourceRepoRoot: repoRoot,
      accountingVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      reviewCycleId: authority.cycle!.cycleId, logicalRoundOrdinal: 1,
      logicalRoundCap: tier === 'T3' ? 2 : 1, automaticBudgetDisposition: 'consume',
      resolvedReviewer: 'gpt', reviewRound,
    }).run;
    updatePackReviewRun(run.id, {
      status: 'reviewing', latestRunStatus: 'reviewing',
      runnerPid: 2147483647,
    }, options);
    const comments: PackGptSourceGithubComment[] = invocationIds
      .slice(0, commentsToPublish).map((invocationId, index) => {
        const id = 2523001 + index;
        const identity: PackGptSourceIdentity = {
          repository: repoSlug, prNumber, headSha: HEAD_A, runId: run.id,
          slotId: 'source-' + String(index + 1).padStart(2, '0'),
          invocationId,
        };
        return {
          id,
          body: formatPackGptSourceCommentEnvelope(identity, sourceReplies[index] ?? 'NO_FINDINGS'),
          actorLogin: 'browser-gpt-bot',
          createdAt: '2026-10-10T08:01:00.000Z',
          updatedAt: '2026-10-10T08:01:00.000Z',
          url: 'https://github.com/chetwerikoff/orchestrator-pack/pull/2523#issuecomment-' + id,
          issueUrl: 'https://api.github.com/repos/chetwerikoff/orchestrator-pack/issues/2523',
        };
      });
    const sourceTransport: PackGptSourceCommentTransport = {
      resolveActorLogin: async () => 'browser-gpt-bot',
      listComments: async () => comments,
      getComment: async (id) => {
        const comment = comments.find((item) => item.id === id);
        if (!comment) throw new Error('synthetic comment unavailable');
        return comment;
      },
    };
    const reviews: GithubReviewSummary[] = [];
    const reviewBodies: string[] = [];
    const finalReviewTransport: GithubReviewTransport = {
      resolveActorLogin: async () => 'pack-review-bot',
      listReviews: async () => [...reviews],
      postReview: async ({ body, commitId }) => {
        const id = 2523100 + reviews.length;
        reviewBodies.push(body);
        const review: GithubReviewSummary = {
          id, body, commitId, state: 'COMMENTED', userLogin: 'pack-review-bot',
          submittedAt: '2026-10-10T08:06:00.000Z',
          url: 'https://github.com/chetwerikoff/orchestrator-pack/pull/2523#pullrequestreview-' + id,
        };
        reviews.push(review);
        return { id, url: review.url };
      },
      dismissReview: async () => {},
    };
    const statusStates: string[] = [];
    const input: Parameters<typeof reconcileStalePackReviewRuns>[0] = {
      ...options, sourceRepoRoot: repoRoot, repoSlug, prNumber, immediate: true,
      fixtureCurrentPrHeadSha: HEAD_A,
      fixtureGptSourceCommentTransport: sourceTransport,
      fixtureGithubReviewTransport: finalReviewTransport,
      fixtureRequiredStatusWriter: async (request) => { statusStates.push(request.state); },
      fixtureIssueTitle: "Independent linked Issue", fixtureIssueBody: sourceIssueBody, fixtureIssueNumber: 2523,
      fixtureChangedPaths: ['scripts/pack-review-runner.ts'],
      fixtureBoundIssueSnapshotBytes: sourceIssueBody,
    };
    return {
      runId: run.id, storeRoot, options, input, sourceTransport,
      reviewBodies, statusStates, comments, invocationIds,
      expireGrace: () => vi.setSystemTime(new Date('2026-10-10T08:05:00.000Z')),
    };
  }

  function installNewerCleanRun(f: ReturnType<typeof seed>): string {
    const older = getPackReviewRun(f.runId, f.options)!;
    const replacement = createPackReviewRun({
      ...f.options, prNumber, headSha: HEAD_A, canonicalRepository: repoSlug,
      trustedPackRoot: repoRoot, sourceRepoRoot: repoRoot,
      accountingVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      reviewCycleId: older.reviewCycleId, logicalRoundOrdinal: 1,
      logicalRoundCap: Number(older.logicalRoundCap ?? 1),
      automaticBudgetDisposition: 'consume', resolvedReviewer: 'gpt',
      allowSameRoundReplacement: true,
    });
    expect(replacement.created).toBe(true);
    expect(replacement.run.id).not.toBe(f.runId);
    const recordedAtUtc = new Date().toISOString();
    setPackReviewRunTerminal(replacement.run.id, 'up_to_date', {
      reviewVerdict: 'clean', findingCount: 0, findings: [],
      journalOutcome: {
        state: 'persisted', reason: 'newer_credentialed_verdict',
        recordedAtUtc, idempotencyKey: 'verdict:' + replacement.run.id + ':' + HEAD_A,
        attempts: 1,
      },
    }, f.options);
    const authority = readPackReviewAuthority(prNumber, { storeRoot: f.storeRoot })!;
    commitPackReviewTerminal({
      prNumber, expectedTransitionSeq: authority.transitionSeq,
      terminal: {
        schemaVersion: 1, terminalContractVersion: 2, terminalSource: 'normal',
        runId: replacement.run.id, targetSha: HEAD_A,
        reviewVerdict: 'clean', findingCount: 0,
        findingsDigest: 'fixture-2523-newer-clean',
        automaticBudgetDisposition: 'consume', logicalRoundOrdinal: 1,
      },
      status: 'clean', findingCount: 0, options: { storeRoot: f.storeRoot },
    });
    return replacement.run.id;
  }

  it.each(['alive', 'fresh', 'stale', 'failed', 'timed_out', 'cancelled'] as const)(
    'Issue #2815: incomplete sources give owner-aware recovery advice for %s owner', async (owner) => {
      const f = seed(1);
      if (owner !== 'fresh') f.expireGrace();
      // Do not refresh the persisted heartbeat while choosing a live owner.
      if (owner === 'alive') {
        const file = path.join(f.storeRoot, 'runs', f.runId + '.json');
        const saved = JSON.parse(readFileSync(file, 'utf8'));
        saved.runnerPid = process.pid;
        writeFileSync(file, JSON.stringify(saved));
      }
      if (owner === 'failed' || owner === 'timed_out' || owner === 'cancelled') {
        setPackReviewRunTerminal(f.runId, owner, {}, f.options);
      }
      const originalOwner = getPackReviewRun(f.runId, f.options)!;
      const result = await reconcileStalePackReviewRuns(f.input);
      const row = result.results.find((entry) => entry.runId === f.runId)!;
      expect(row, JSON.stringify(result)).toBeDefined();
      if (owner === 'alive' || owner === 'fresh') {
        expect(row.nextAction).toContain('observe the original run');
        const graceEnd = new Date(Date.parse(originalOwner.heartbeatAtUtc || originalOwner.updatedAt) + 2 * 60_000).toISOString();
        expect(row.nextAction).toContain(`graceEndsAtUtc=${graceEnd}`);
        expect(row.nextAction).not.toContain('retry the missing');
      } else {
        expect(row.nextAction).toContain('reconcile');
        expect(row.nextAction).not.toContain('let its live or unproven owner finish');
      }
      expect(f.reviewBodies).toEqual([]);
    },
  );

  it('settles 3/3 later credentialed comments after three persisted first-attempt zero-sends', async () => {
    const f = seed(3);
    const before = getPackReviewRun(f.runId, f.options)!;
    expect(before.reviewRound?.sourceSlots.every((slot) =>
      (slot.terminalResult as { send_count?: number })?.send_count === 0)).toBe(true);
    expect(before.reviewVerdict).toBeUndefined();
    const result = await reconcileStalePackReviewRuns(f.input);
    expect(result.results).toEqual(expect.arrayContaining([
      expect.objectContaining({
        runId: f.runId, recovered: true, statusReconciled: true,
        reason: 'gpt_source_comments_recovered_and_delivered',
        settledSourceCount: 3,
      }),
    ]));
    const settled = getPackReviewRun(f.runId, f.options)!;
    expect(settled).toMatchObject({
      status: 'up_to_date', reviewVerdict: 'clean', findingCount: 0,
      journalOutcome: { state: 'persisted' },
      deliveryOutcomes: { requiredStatus: { state: 'succeeded' } },
    });
    expect(settled.reviewRound?.sourceSlots.every((slot) => slot.terminalClass === 'complete_clean')).toBe(true);
    expect(f.reviewBodies).toHaveLength(1);
    expect(f.statusStates).toEqual(['success']);
    expect(readPackReviewAuthority(prNumber, { storeRoot: f.storeRoot })?.cycle?.consumedRoundOrdinals)
      .toEqual([1]);
    await reconcileStalePackReviewRuns(f.input);
    expect(f.reviewBodies).toHaveLength(1);
    expect(f.statusStates).toEqual(['success']);
  });

  it('Issue #2815: recovered R1 releases its initiating claim before the first same-head R2 start', async () => {
    const f = seed(3, {}, 'T3');
    f.input.fixtureRequiredStatusReader = async () => f.statusStates.at(-1);
    const claim = acquireReviewStartClaim({ projectId, prNumber, headSha: HEAD_A,
      surface: 'fixture-recovered-r1', startReason: 'fixture-r1', reviewRuns: [] });
    expect(claim.acquired).toBe(true);
    expect(bindReviewStartClaimToVisibleRun(claim, listPackReviewRuns(f.options))).toMatchObject({
      ok: true, boundRunId: f.runId,
    });
    const result = await reconcileStalePackReviewRuns(f.input);
    expect(result.results, JSON.stringify(result)).toContainEqual(expect.objectContaining({
      runId: f.runId, statusReconciled: true,
    }));
    const cycle = readPackReviewAuthority(prNumber, { storeRoot: f.storeRoot })?.cycle;
    expect(cycle?.consumedRoundOrdinals).toEqual([1]);
    expect(cycle?.reviewStageComplete).not.toBe(true);
    expect(testReviewStartClaimOwnership(claim)).toBe(false);
    const r2 = acquireReviewStartClaim({ projectId, prNumber, headSha: HEAD_A,
      surface: 'fixture-required-r2', startReason: 'fixture-r2', reviewRuns: listPackReviewRuns(f.options) });
    expect(r2, JSON.stringify(r2)).toMatchObject({ acquired: true });
    const before = readFileSync(r2.path!, 'utf8');
    await reconcileStalePackReviewRuns(f.input);
    expect(readFileSync(r2.path!, 'utf8')).toBe(before);
    expect(f.reviewBodies).toHaveLength(1);
  });

  it('Issue #2748: ordinary verdict read retries two transient exact-head 409s without another source send', async () => {
    const f = seed(3);
    let reads = 0;
    const result = await reconcileStalePackReviewRuns({
      ...f.input,
      fixtureRequiredStatusReader: async () => {
        reads += 1;
        if (reads <= 2) throw new Error('HTTP 409: temporary GitHub status outage');
        return f.statusStates.at(-1);
      },
    });
    expect(result.results).toEqual(expect.arrayContaining([
      expect.objectContaining({
        runId: f.runId, recovered: true, statusReconciled: true,
        reason: 'gpt_source_comments_recovered_and_delivered',
      }),
    ]));
    expect(reads).toBeGreaterThanOrEqual(3);
    expect(f.statusStates).toEqual(['success']);
    expect(f.reviewBodies).toHaveLength(1);
    expect(listPackReviewRuns(f.options)).toHaveLength(1);
    expect(readPackReviewAuthority(prNumber, { storeRoot: f.storeRoot })?.cycle?.consumedRoundOrdinals)
      .toEqual([1]);
  });

  it('Issue #2748: ordinary 409 retry refuses changed closing-Issue bytes on the same head', async () => {
    const f = seed(3);
    let reads = 0;
    const input = { ...f.input };
    input.fixtureRequiredStatusReader = async () => {
      reads += 1;
      if (reads === 1) {
        input.fixtureIssueBody = f.input.fixtureIssueBody + '\nUnreviewed body amendment';
        throw new Error('HTTP 409: synthetic status read interruption');
      }
      return f.statusStates.at(-1);
    };
    const result = await reconcileStalePackReviewRuns(input);
    expect(result.results).toEqual(expect.arrayContaining([
      expect.objectContaining({ runId: f.runId, statusReconciled: false }),
    ]));
    expect(reads).toBeGreaterThanOrEqual(2);
    expect(f.reviewBodies).toHaveLength(1);
    expect(listPackReviewRuns(f.options)).toHaveLength(1);
    expect(readPackReviewAuthority(prNumber, { storeRoot: f.storeRoot })?.cycle?.consumedRoundOrdinals)
      .toEqual([1]);
  });

  it.each(['edited-source', 'deleted-source', 'dismissed-review', 'rebound-review'] as const)(
    'Issue #2748: ordinary final-required 409 readback refuses invalidated GitHub %s evidence',
    async (mode) => {
      const f = seed(3);
      const input = { ...f.input };
      let reads = 0;
      const originalReviewTransport = input.fixtureGithubReviewTransport!;
      const invalidate = () => {
        if (mode === 'edited-source') {
          f.comments[0]!.body += '\nEdited after original credentialed source delivery';
        } else if (mode === 'deleted-source') {
          f.comments.splice(0, 1);
        } else {
          input.fixtureGithubReviewTransport = {
            ...originalReviewTransport,
            listReviews: async () => (await originalReviewTransport.listReviews()).map((review) => ({
              ...review,
              ...(mode === 'dismissed-review'
                ? { state: 'DISMISSED' }
                : { commitId: HEAD_B }),
            })),
          };
        }
      };
      input.fixtureRequiredStatusReader = async () => {
        reads += 1;
        if (reads === 1) {
          invalidate();
          throw new Error('HTTP 409: synthetic GitHub status read race');
        }
        return f.statusStates.at(-1);
      };
      const result = await reconcileStalePackReviewRuns(input);
      expect(result.results).toEqual(expect.arrayContaining([
        expect.objectContaining({ runId: f.runId, statusReconciled: false }),
      ]));
      expect(reads).toBeGreaterThanOrEqual(2);
      expect(f.reviewBodies).toHaveLength(1);
      expect(f.statusStates).toEqual(['success']);
      expect(listPackReviewRuns(f.options)).toHaveLength(1);
      expect(readPackReviewAuthority(prNumber, { storeRoot: f.storeRoot })?.cycle?.consumedRoundOrdinals)
        .toEqual([1]);
    },
  );

  it('prefers a credentialed 3/3 census even after degraded-quorum grace', async () => {
    const f = seed(3);
    f.expireGrace();
    const result = await reconcileStalePackReviewRuns(f.input);
    expect(result.results).toEqual(expect.arrayContaining([
      expect.objectContaining({
        runId: f.runId, statusReconciled: true, recovered: true,
        settledSourceCount: 3, degraded: false,
      }),
    ]));
    expect(getPackReviewRun(f.runId, f.options)?.reviewRound?.settledSourceCount).toBe(3);
    expect(f.reviewBodies).toHaveLength(1);
    expect(f.statusStates).toEqual(['success']);
    expect(readPackReviewAuthority(prNumber, { storeRoot: f.storeRoot })?.cycle?.consumedRoundOrdinals)
      .toEqual([1]);
  });

  it('explicit scoped reconcile rejects an acknowledged status without exact-head confirmation', async () => {
    const f = seed(3);
    const result = await reconcileStalePackReviewRuns({
      ...f.input,
      staleOnly: false,
      fixtureRequiredStatusReader: async () => 'pending',
    });
    expect(result.results).toEqual(expect.arrayContaining([
      expect.objectContaining({
        runId: f.runId, recovered: true, statusReconciled: false,
        reason: expect.stringContaining('gpt_source_comments_recovered_delivery_unverified:'),
      }),
    ]));
    expect(getPackReviewRun(f.runId, f.options)).toMatchObject({
      reviewVerdict: 'clean', reviewRound: { settledSourceCount: 3 },
    });
    expect(f.reviewBodies).toHaveLength(1);
    expect(f.statusStates.length).toBeGreaterThanOrEqual(1);
    expect(readPackReviewAuthority(prNumber, { storeRoot: f.storeRoot })?.cycle?.consumedRoundOrdinals)
      .toEqual([1]);
  });

  it('fleet stale-only 1/3 error without verdict cannot claim success when status read-back disagrees', async () => {
    const f = seed(1);
    f.expireGrace();
    const result = await reconcileStalePackReviewRuns({
      ...f.input, staleOnly: true, settlePartialAfterGrace: true,
      fixtureRequiredStatusReader: async () => 'pending',
    });
    const row = result.results.find((item) => item.runId === f.runId);
    expect(row).toMatchObject({ runId: f.runId, statusReconciled: false });
    expect(getPackReviewRun(f.runId, f.options)?.reviewVerdict).toBeUndefined();
    expect(getPackReviewRun(f.runId, f.options)?.reviewRound?.settledSourceCount).toBeUndefined();
    expect(readPackReviewAuthority(prNumber, { storeRoot: f.storeRoot })?.cycle?.consumedRoundOrdinals)
      .toEqual([]);
    expect(result.results.every((item) => item.statusReconciled !== true)).toBe(true);
  });

  it('fleet stale-only settlement does not claim verified status when exact-head read-back rejects the write', async () => {
    const f = seed(3);
    f.expireGrace();
    const result = await reconcileStalePackReviewRuns({
      ...f.input, staleOnly: true,
      fixtureRequiredStatusReader: async () => 'pending',
    });
    expect(result.results).toEqual(expect.arrayContaining([
      expect.objectContaining({
        runId: f.runId, recovered: true, statusReconciled: false,
        reason: expect.stringContaining('gpt_source_comments_recovered_delivery_unverified:'),
      }),
    ]));
    expect(getPackReviewRun(f.runId, f.options)).toMatchObject({
      reviewVerdict: 'clean', reviewRound: { settledSourceCount: 3 },
    });
    expect(f.statusStates.length).toBeGreaterThanOrEqual(1);
    expect(readPackReviewAuthority(prNumber, { storeRoot: f.storeRoot })?.cycle?.consumedRoundOrdinals)
      .toEqual([1]);
  });

  it('does not freeze a locally complete source whose original GitHub comment disappeared', async () => {
    const f = seed(3);
    const identity: PackGptSourceIdentity = {
      repository: repoSlug, prNumber, headSha: HEAD_A, runId: f.runId,
      slotId: 'source-03', invocationId: f.invocationIds[2]!,
    };
    const original = await resolvePackGptSourceComment({
      identity, transport: f.sourceTransport,
    });
    expect(original.kind).toBe('credentialed');
    if (original.kind !== 'credentialed') throw new Error('fixture original source is not credentialed');
    const stored = getPackReviewRun(f.runId, f.options)!;
    const slots = stored.reviewRound!.sourceSlots.map((slot) => slot.slotId !== 'source-03'
      ? slot
      : {
        ...slot,
        lifecycle: 'terminal' as const,
        terminalClass: 'complete_clean',
        terminalResult: {
          schema: 'turn-result/v1', state: 'ok', scope: 'none',
          cause: 'github_source_comment_credentialed',
          invocation_id: identity.invocationId, send_count: 1,
          source_comment_authority: 'credentialed_github',
          source_comment_receipt: original.receipt,
        },
        payload: original.payload,
      });
    updatePackReviewRun(f.runId, {
      reviewRound: { ...stored.reviewRound!, sourceSlots: slots },
    }, f.options);
    f.comments.splice(2, 1);
    f.expireGrace();
    const result = await reconcileStalePackReviewRuns(f.input);
    expect(result.results).toEqual(expect.arrayContaining([
      expect.objectContaining({
        runId: f.runId, statusReconciled: false,
        reason: expect.stringContaining('gpt_complete_source_uncredentialable:source-03'),
      }),
    ]));
    const after = getPackReviewRun(f.runId, f.options)!;
    expect(after.reviewRound?.settledSourceCount).toBeUndefined();
    expect(after.reviewRound?.sourceSlots[2]).toEqual(slots[2]);
    expect(after.reviewVerdict).toBeUndefined();
    expect(f.reviewBodies).toEqual([]);
    expect(f.statusStates).toEqual([]);
    expect(readPackReviewAuthority(prNumber, { storeRoot: f.storeRoot })?.cycle?.consumedRoundOrdinals)
      .toEqual([]);
  });

  it('hydrates a blocking third source after staged 2/3 but before aggregate commit', async () => {
    const f = seed(2);
    f.expireGrace();
    let interrupted = false;
    const first = await reconcileStalePackReviewRuns({
      ...f.input,
      fixtureAfterGptRoundFreeze: () => {
        interrupted = true;
        throw new Error('fixture_crash_after_freeze_before_verdict');
      },
    }).catch((error: unknown) => {
      expect(String(error)).toContain('fixture_crash_after_freeze_before_verdict');
      return null;
    });
    expect(interrupted).toBe(true);
    expect(first).toBeNull();
    expect(getPackReviewRun(f.runId, f.options)?.reviewRound?.settledSourceCount).toBe(2);
    expect(getPackReviewRun(f.runId, f.options)?.reviewVerdict).toBeUndefined();
    const stagedRound = structuredClone(getPackReviewRun(f.runId, f.options)!.reviewRound!);

    const lastIdentity: PackGptSourceIdentity = {
      repository: repoSlug, prNumber, headSha: HEAD_A, runId: f.runId,
      slotId: 'source-03', invocationId: f.invocationIds[2]!,
    };
    const blocker = JSON.stringify({ findings: [{
      type: 'quality', code: 'quality:third-before-aggregate',
      severity: 'blocking', path: 'scripts/lib/pack-review-run-store.ts',
      summary: 'Credentialed third source blocks a false clean aggregate',
      source: 'gpt-browser',
    }] });
    f.comments.push({
      ...f.comments[1]!, id: 2556003,
      body: formatPackGptSourceCommentEnvelope(lastIdentity, blocker),
      url: `https://github.com/${repoSlug}/pull/${prNumber}#issuecomment-2556003`,
    });
    const resumed = await reconcileStalePackReviewRuns(f.input);
    expect(resumed.results).toEqual(expect.arrayContaining([
      expect.objectContaining({
        runId: f.runId, recovered: true, statusReconciled: true,
        settledSourceCount: 3, degraded: false,
      }),
    ]));
    const committed = getPackReviewRun(f.runId, f.options)!;
    expect(committed).toMatchObject({
      reviewVerdict: 'findings', findingCount: 1,
      reviewRound: { settledSourceCount: 3 },
    });
    expect(committed.findings).toEqual([
      expect.objectContaining({
        title: 'Credentialed third source blocks a false clean aggregate',
        fingerprint: createHash('sha256').update([
          'quality', 'quality:third-before-aggregate',
          'scripts/lib/pack-review-run-store.ts',
        ].join('\n'), 'utf8').digest('hex'),
        severity: 'error',
        sourceSlotId: 'source-03',
        filePath: 'scripts/lib/pack-review-run-store.ts',
        body: expect.stringContaining('code: quality:third-before-aggregate'),
      }),
    ]);
    expect(f.reviewBodies).toHaveLength(1);
    expect(f.statusStates).toEqual(['failure']);
    expect(readPackReviewAuthority(prNumber, { storeRoot: f.storeRoot })?.cycle?.consumedRoundOrdinals)
      .toEqual([1]);
    // Only the actual committed terminal freezes the slots and source count.
    updatePackReviewRun(f.runId, { reviewRound: stagedRound }, f.options);
    expect(getPackReviewRun(f.runId, f.options)?.reviewRound).toEqual(committed.reviewRound);
    expect(getPackReviewRun(f.runId, f.options)?.findings).toEqual(committed.findings);
  });

  it('waits for 2/3 before grace then settles the existing degraded quorum after grace', async () => {
    const f = seed(2);
    const before = await reconcileStalePackReviewRuns(f.input);
    expect(before.results).toEqual(expect.arrayContaining([
      expect.objectContaining({
        runId: f.runId, statusReconciled: false,
        reason: 'gpt_sources_waiting_for_grace:2/3',
      }),
    ]));
    expect(f.statusStates).toEqual([]);
    f.expireGrace();
    const after = await reconcileStalePackReviewRuns(f.input);
    expect(after.results).toEqual(expect.arrayContaining([
      expect.objectContaining({
        runId: f.runId, statusReconciled: true, recovered: true,
        degraded: true, settledSourceCount: 2,
      }),
    ]));
    expect(getPackReviewRun(f.runId, f.options)).toMatchObject({
      status: 'up_to_date', reviewVerdict: 'clean',
      reviewRound: { settledSourceCount: 2 },
    });
    expect(f.reviewBodies).toHaveLength(1);
    expect(f.statusStates).toEqual(['success']);
  });

  it('retains explicit disabled partial-settlement behavior', async () => {
    const f = seed(2);
    f.expireGrace();
    const result = await reconcileStalePackReviewRuns({
      ...f.input, settlePartialAfterGrace: false,
    });
    expect(result.results).toEqual(expect.arrayContaining([
      expect.objectContaining({
        runId: f.runId, terminalized: false, statusReconciled: false,
        reason: 'gpt_partial_requires_explicit_immediate_reconcile',
      }),
    ]));
    expect(getPackReviewRun(f.runId, f.options)?.reviewVerdict).toBeUndefined();
    expect(f.statusStates).toEqual([]);
  });

  it.each(['write-failed', 'written', 'head-advanced'] as const)(
    'reports truthful below-quorum terminal required-status delivery: %s', async (mode) => {
      const f = seed(1);
      f.expireGrace();
      let currentHead = HEAD_A;
      const statuses: string[] = [];
      const result = await reconcileStalePackReviewRuns({
        ...f.input,
        fixtureReadCurrentPrHead: async () => currentHead,
        fixtureRequiredStatusWriter: async (request) => {
          statuses.push(request.state);
          if (mode === 'write-failed') throw new Error('synthetic status writer failed');
          if (mode === 'head-advanced') currentHead = HEAD_B;
        },
      });
      expect(result.results).toEqual(expect.arrayContaining([
        expect.objectContaining({
          runId: f.runId, terminalized: true,
          statusReconciled: mode === 'written',
          reason: 'gpt_sources_incomplete_after_grace:1/3',
          ...(mode === 'write-failed' ? {
            nextAction: expect.stringContaining('reconcile --source-repo-root'),
          } : mode === 'head-advanced' ? {
            nextAction: 'run review for the current PR head',
          } : {}),
        }),
      ]));
      expect(getPackReviewRun(f.runId, f.options)).toMatchObject({
        status: 'failed', reviewRound: { cardinality: 3 },
        deliveryOutcomes: {
          requiredStatus: { state: mode === 'write-failed' ? 'failed' : 'succeeded' },
        },
      });
      expect(statuses).toEqual(['error']);
      expect(f.reviewBodies).toEqual([]);
      expect(readPackReviewAuthority(prNumber, { storeRoot: f.storeRoot })?.cycle?.consumedRoundOrdinals)
        .toEqual([]);
    },
  );

  it('repairs a failed post-grace 1/3 status on the recommended non-immediate second reconcile', async () => {
    const f = seed(1);
    f.expireGrace();
    const writes: string[] = [];
    let failStatus = true;
    const input = {
      ...f.input,
      fixtureRequiredStatusWriter: async (request: { state: string }) => {
        writes.push(request.state);
        if (failStatus) throw new Error('synthetic one-time status outage');
      },
    };
    const first = await reconcileStalePackReviewRuns(input);
    expect(first.results).toEqual(expect.arrayContaining([
      expect.objectContaining({
        runId: f.runId, statusReconciled: false,
        reason: 'gpt_sources_incomplete_after_grace:1/3',
        nextAction: expect.stringContaining('reconcile --source-repo-root'),
      }),
    ]));
    const afterFirst = getPackReviewRun(f.runId, f.options)!;
    expect(afterFirst).toMatchObject({
      status: 'failed', failureReason: 'gpt_sources_incomplete_after_grace:1/3',
      deliveryOutcomes: { requiredStatus: { state: 'failed' } },
    });
    failStatus = false;
    const second = await reconcileStalePackReviewRuns({ ...input, immediate: false });
    expect(second.results).toEqual(expect.arrayContaining([
      expect.objectContaining({
        runId: f.runId, statusReconciled: true,
        reason: 'status_unfinished_execution',
      }),
    ]));
    const repaired = getPackReviewRun(f.runId, f.options)!;
    expect(repaired).toMatchObject({
      status: 'failed', failureReason: 'gpt_sources_incomplete_after_grace:1/3',
      deliveryOutcomes: { requiredStatus: { state: 'succeeded' } },
    });
    expect(repaired.reviewRound).toEqual(afterFirst.reviewRound);
    expect(writes).toEqual(['error', 'error']);
    expect(f.reviewBodies).toEqual([]);
    expect(readPackReviewAuthority(prNumber, { storeRoot: f.storeRoot })?.cycle?.consumedRoundOrdinals)
      .toEqual([]);
    const repeated = await reconcileStalePackReviewRuns({ ...input, immediate: false });
    expect(repeated.results).toEqual(expect.arrayContaining([
      expect.objectContaining({ runId: f.runId, reason: 'status_already_reconciled' }),
    ]));
    expect(writes).toEqual(['error', 'error']);
  });

  it('does not publish an older 1/3 error if a newer same-key clean run wins before the write', async () => {
    const f = seed(1);
    f.expireGrace();
    let newerId: string | undefined;
    const originalList = f.sourceTransport.listComments;
    const result = await reconcileStalePackReviewRuns({
      ...f.input,
      fixtureGptSourceCommentTransport: {
        ...f.sourceTransport,
        listComments: async () => {
          if (!newerId) newerId = installNewerCleanRun(f);
          return originalList();
        },
      },
    });
    expect(newerId).toBeDefined();
    expect(result.results).toEqual(expect.arrayContaining([
      expect.objectContaining({
        runId: f.runId, terminalized: false,
        statusReconciled: true, reason: 'newer_run_authoritative',
      }),
    ]));
    expect(f.statusStates).toEqual(['success']);
    expect(getPackReviewRun(f.runId, f.options)?.reviewVerdict).toBeUndefined();
    expect(getPackReviewRun(newerId!, f.options)).toMatchObject({
      status: 'up_to_date', reviewVerdict: 'clean',
      deliveryOutcomes: { requiredStatus: { state: 'succeeded' } },
    });
  });

  it('restores the newer same-key clean status when its success is overwritten during the older error write', async () => {
    const f = seed(1);
    f.expireGrace();
    const externalWrites: string[] = [];
    let newerId: string | undefined;
    const result = await reconcileStalePackReviewRuns({
      ...f.input,
      fixtureRequiredStatusWriter: async (request) => {
        if (request.state === 'error' && !newerId) {
          newerId = installNewerCleanRun(f);
          // The newer run publishes success before this old awaited error
          // completes; recording the writes in actual external completion order.
          externalWrites.push('success');
          await Promise.resolve();
        }
        externalWrites.push(request.state);
      },
    });
    expect(newerId).toBeDefined();
    expect(externalWrites).toEqual(['success', 'error', 'success']);
    expect(result.results).toEqual(expect.arrayContaining([
      expect.objectContaining({
        runId: f.runId, terminalized: true,
        statusReconciled: true, reason: 'newer_run_authoritative',
      }),
    ]));
    expect(getPackReviewRun(newerId!, f.options)).toMatchObject({
      status: 'up_to_date', reviewVerdict: 'clean',
      deliveryOutcomes: { requiredStatus: { state: 'succeeded' } },
    });
    expect(getPackReviewRun(f.runId, f.options)?.reviewVerdict).toBeUndefined();
    expect(readPackReviewAuthority(prNumber, { storeRoot: f.storeRoot })?.terminal?.runId)
      .toBe(newerId);
  });

  async function credentialSameRunSources(f: ReturnType<typeof seed>): Promise<void> {
    const original = getPackReviewRun(f.runId, f.options)!;
    // The competing reviewer has authentic, exact-invocation 3/3 source
    // evidence. Prepare it before triggering the concurrent verdict so the
    // in-progress reconciler sees no malformed or partially written witness.
    const sourceSlots = await Promise.all(original.reviewRound!.sourceSlots.map(async (slot) => {
      const identity: PackGptSourceIdentity = {
        repository: repoSlug, prNumber, headSha: HEAD_A, runId: f.runId,
        slotId: slot.slotId, invocationId: slot.invocationId!,
      };
      const resolved = await resolvePackGptSourceComment({
        identity, transport: f.sourceTransport,
      });
      if (resolved.kind !== 'credentialed') throw new Error('same-run fixture requires credentialed sources');
      return {
        ...slot,
        lifecycle: 'terminal' as const,
        terminalClass: resolved.payload.verdict === 'findings' ? 'complete_findings' : 'complete_clean',
        terminalResult: {
          schema: 'turn-result/v1', state: 'ok', scope: 'invocation',
          cause: 'completed_page_only', invocation_id: identity.invocationId, send_count: 1,
          source_comment_authority: 'credentialed_github',
          source_comment_receipt: resolved.receipt,
        },
        payload: resolved.payload,
      };
    }));
    updatePackReviewRun(f.runId, {
      reviewRound: { ...original.reviewRound!, sourceSlots },
    }, f.options);
  }

  function installSameRunVerdict(
    f: ReturnType<typeof seed>, verdict: 'clean' | 'findings' = 'clean',
  ): void {
    const original = getPackReviewRun(f.runId, f.options)!;
    const sources = original.reviewRound!.sourceSlots;
    expect(sources.every((slot) => slot.lifecycle === 'terminal'
      && (slot.terminalClass === 'complete_clean' || slot.terminalClass === 'complete_findings')))
      .toBe(true);
    const findings = sources.flatMap((slot) =>
      ((slot.payload as { findings: Array<Record<string, unknown>> }).findings).map((finding) => ({
        ...finding, sourceSlotId: slot.slotId,
      })));
    expect(findings.length > 0 ? 'findings' : 'clean').toBe(verdict);
    const recordedAtUtc = new Date().toISOString();
    setPackReviewRunTerminal(f.runId, verdict === 'clean' ? 'up_to_date' : 'changes_requested', {
      reviewVerdict: verdict, findingCount: findings.length, findings,
      journalOutcome: {
        state: 'persisted', reason: 'synthetic_concurrent_verdict',
        recordedAtUtc, idempotencyKey: 'verdict:' + f.runId + ':' + HEAD_A,
        attempts: 1,
      },
    }, f.options);
    const authority = readPackReviewAuthority(prNumber, { storeRoot: f.storeRoot })!;
    commitPackReviewTerminal({
      prNumber, expectedTransitionSeq: authority.transitionSeq,
      terminal: {
        schemaVersion: 1, terminalContractVersion: 2, terminalSource: 'normal',
        runId: f.runId, targetSha: HEAD_A,
        reviewVerdict: verdict, findingCount: findings.length,
        findingsDigest: 'synthetic-2523-head-drift-verdict',
        automaticBudgetDisposition: 'consume', logicalRoundOrdinal: 1,
      },
      status: verdict, findingCount: findings.length,
      options: { storeRoot: f.storeRoot },
    });
    expect(getPackReviewRun(f.runId, f.options)?.reviewCycleId)
      .toBe(original.reviewCycleId);
  }

  describe('scoped reconcile head drift (Issue #2580)', () => {
    it('head drift staleOnly preserves confirmed original-SHA error after head movement', async () => {
      const f = seed(3);
      f.expireGrace();
      const writes: string[] = [];
      const reads: string[] = [];
      let observed = 'pending';
      const result = await reconcileStalePackReviewRuns({
        ...f.input, runId: f.runId, staleOnly: true,
        fixtureCurrentPrHeadSha: HEAD_B,
        fixtureRequiredStatusWriter: async (request) => {
          writes.push(request.state);
          observed = request.state;
        },
        fixtureRequiredStatusReader: async (sha) => {
          reads.push(sha);
          return sha === HEAD_A ? observed : undefined;
        },
      });
      expect(result.results).toEqual(expect.arrayContaining([
        expect.objectContaining({
          runId: f.runId, terminalized: true, statusReconciled: true,
          reason: 'gpt_source_head_changed',
          nextAction: expect.stringContaining('review-cap rules'),
        }),
      ]));
      expect(getPackReviewRun(f.runId, f.options)).toMatchObject({
        targetSha: HEAD_A, status: 'failed',
        failureReason: 'stale_head_before_terminal',
        deliveryOutcomes: { requiredStatus: {
          state: 'succeeded', reason: 'status_unfinished_execution',
        } },
      });
      expect(reads).toEqual([HEAD_A]);
      expect(writes).toEqual(['error']);
      expect(f.reviewBodies).toEqual([]);
      expect(readPackReviewAuthority(prNumber, { storeRoot: f.storeRoot })?.cycle?.consumedRoundOrdinals)
        .toEqual([]);
    });

    it('head drift staleOnly reports the original-SHA error as unverified if overwritten', async () => {
      const f = seed(3);
      f.expireGrace();
      const writes: string[] = [];
      const result = await reconcileStalePackReviewRuns({
        ...f.input, runId: f.runId, staleOnly: true,
        fixtureCurrentPrHeadSha: HEAD_B,
        fixtureRequiredStatusWriter: async ({ state }) => { writes.push(state); },
        fixtureRequiredStatusReader: async (sha) => {
          expect(sha).toBe(HEAD_A);
          return 'pending';
        },
      });
      expect(result.results).toEqual(expect.arrayContaining([
        expect.objectContaining({
          runId: f.runId, terminalized: true, statusReconciled: false,
          reason: 'status_unverified:gpt_source_head_changed',
        }),
      ]));
      expect(writes).toEqual(['error']);
    });

    it.each(['early', 'after-census'] as const)(
      'closes a 3/3 original-head run and publishes its error only once: %s', async (timing) => {
        const f = seed(3);
        f.expireGrace();
        const input = {
          ...f.input, fixtureCurrentPrHeadSha: timing === 'early' ? HEAD_B : HEAD_A,
        };
        if (timing === 'after-census') {
          const originalList = f.sourceTransport.listComments;
          input.fixtureGptSourceCommentTransport = {
            ...f.sourceTransport,
            listComments: async () => {
              input.fixtureCurrentPrHeadSha = HEAD_B;
              return originalList();
            },
          };
        }
        const result = await reconcileStalePackReviewRuns(input);
        const after = getPackReviewRun(f.runId, f.options)!;
        expect(result.results).toEqual(expect.arrayContaining([
          expect.objectContaining({
            runId: f.runId, terminalized: true, statusReconciled: true,
            reason: timing === 'early'
              ? 'gpt_source_head_changed' : 'gpt_source_head_changed_after_census',
            nextAction: expect.stringContaining('review-cap rules'),
          }),
        ]));
        expect(result.results.find((row) => row.runId === f.runId)?.nextAction)
          .toContain(HEAD_B);
        expect(after).toMatchObject({
          targetSha: HEAD_A, status: 'failed', latestRunStatus: 'failed',
          failureReason: 'stale_head_before_terminal', exitCode: 1,
          deliveryOutcomes: { requiredStatus: { state: 'succeeded',
            reason: 'status_unfinished_execution' } },
        });
        expect(after.completedAtUtc).toEqual(expect.any(String));
        expect(after.reviewVerdict).toBeUndefined();
        expect(f.statusStates).toEqual(['error']);
        expect(f.reviewBodies).toEqual([]);
        expect(readPackReviewAuthority(prNumber, { storeRoot: f.storeRoot })?.cycle?.consumedRoundOrdinals)
          .toEqual([]);
        const saved = getPackReviewRun(f.runId, f.options);
        const second = await reconcileStalePackReviewRuns({ ...input, immediate: false });
        expect(second.results).toEqual(expect.arrayContaining([
          expect.objectContaining({
            runId: f.runId, terminalized: false, reason: 'status_already_reconciled',
          }),
        ]));
        expect(getPackReviewRun(f.runId, f.options)).toEqual(saved);
        expect(f.statusStates).toEqual(['error']);
      },
    );

    it.each(['clean', 'findings'] as const)(
      'head drift same-run verdict preserves persisted %s during source census', async (verdict) => {
        const f = seed(3, verdict === 'findings' ? {
          0: JSON.stringify({ findings: [{
            type: 'quality', code: 'quality:head-drift-fixture',
            severity: 'blocking', path: 'scripts/pack-review-runner.ts',
            summary: 'synthetic existing finding', source: 'gpt-browser',
          }] }),
        } : {});
        f.expireGrace();
        await credentialSameRunSources(f);
        const input = { ...f.input, fixtureCurrentPrHeadSha: HEAD_A };
        let settled = false;
        input.fixtureGptSourceCommentTransport = {
          ...f.sourceTransport,
          listComments: async () => {
            if (!settled) {
              settled = true;
              installSameRunVerdict(f, verdict);
            }
            input.fixtureCurrentPrHeadSha = HEAD_B;
            return f.sourceTransport.listComments();
          },
        };
        const result = await reconcileStalePackReviewRuns(input);
        const stored = getPackReviewRun(f.runId, f.options)!;
        expect(result.results).toEqual(expect.arrayContaining([
          expect.objectContaining({
            runId: f.runId, terminalized: false, statusReconciled: true,
            reason: 'same_run_verdict_authoritative',
          }),
        ]));
        expect(stored).toMatchObject({
          status: verdict === 'clean' ? 'up_to_date' : 'changes_requested',
          reviewVerdict: verdict, journalOutcome: { state: 'persisted' },
        });
        expect(stored.failureReason).not.toBe('stale_head_before_terminal');
        expect(stored.findings).toHaveLength(verdict === 'clean' ? 0 : 1);
        expect(f.statusStates).toEqual([verdict === 'clean' ? 'success' : 'failure']);
        expect(f.statusStates).not.toContain('error');
      },
    );

    it('head drift same-run verdict wins directly before the conditional store write', async () => {
      const f = seed(3);
      f.expireGrace();
      await credentialSameRunSources(f);
      let called = 0;
      const result = await reconcileStalePackReviewRuns({
        ...f.input, fixtureCurrentPrHeadSha: HEAD_B,
        beforeStaleStatusWrite: async () => {
          called += 1;
          installSameRunVerdict(f);
        },
      });
      expect(called).toBe(1);
      expect(result.results).toEqual(expect.arrayContaining([
        expect.objectContaining({
          runId: f.runId, terminalized: false, statusReconciled: true,
          reason: 'same_run_verdict_authoritative',
        }),
      ]));
      expect(getPackReviewRun(f.runId, f.options)).toMatchObject({
        status: 'up_to_date', reviewVerdict: 'clean', journalOutcome: { state: 'persisted' },
      });
      expect(f.statusStates).toEqual(['success']);
    });

    it('head drift same-run verdict restores after an obsolete error POST in flight', async () => {
      const f = seed(3);
      f.expireGrace();
      await credentialSameRunSources(f);
      const writes: string[] = [];
      let restored = false;
      const result = await reconcileStalePackReviewRuns({
        ...f.input, fixtureCurrentPrHeadSha: HEAD_B,
        fixtureRequiredStatusWriter: async (request) => {
          if (request.state === 'error' && !restored) {
            restored = true;
            installSameRunVerdict(f);
            writes.push('success');
            await Promise.resolve();
          }
          writes.push(request.state);
        },
      });
      expect(writes).toEqual(['success', 'error', 'success']);
      expect(result.results).toEqual(expect.arrayContaining([
        expect.objectContaining({
          runId: f.runId, terminalized: true, statusReconciled: true,
          reason: 'same_run_verdict_authoritative',
        }),
      ]));
      expect(getPackReviewRun(f.runId, f.options)).toMatchObject({
        reviewVerdict: 'clean', journalOutcome: { state: 'persisted' },
        deliveryOutcomes: { requiredStatus: { state: 'succeeded' } },
      });
    });

    it('head drift newer authority suppresses obsolete error for a pre-existing winner', async () => {
      const f = seed(3);
      f.expireGrace();
      const newerId = installNewerCleanRun(f);
      const result = await reconcileStalePackReviewRuns({
        ...f.input, fixtureCurrentPrHeadSha: HEAD_B,
      });
      expect(result.results).toEqual(expect.arrayContaining([
        expect.objectContaining({
          runId: f.runId, terminalized: true, statusReconciled: true,
          reason: 'newer_run_authoritative',
        }),
      ]));
      expect(f.statusStates).toEqual(['success']);
      expect(getPackReviewRun(f.runId, f.options)).toMatchObject({
        status: 'failed', failureReason: 'stale_head_before_terminal',
        deliveryOutcomes: { requiredStatus: { reason: 'newer_run_authoritative' } },
      });
      expect(getPackReviewRun(newerId, f.options)).toMatchObject({
        status: 'up_to_date', reviewVerdict: 'clean',
        deliveryOutcomes: { requiredStatus: { state: 'succeeded' } },
      });
      const saved = getPackReviewRun(f.runId, f.options);
      await reconcileStalePackReviewRuns({ ...f.input, fixtureCurrentPrHeadSha: HEAD_B, immediate: false });
      expect(getPackReviewRun(f.runId, f.options)).toEqual(saved);
      expect(f.statusStates).toEqual(['success']);
    });

    it('head drift newer authority suppresses error for a winner before the status writer', async () => {
      const f = seed(3);
      f.expireGrace();
      let newerId: string | undefined;
      const result = await reconcileStalePackReviewRuns({
        ...f.input, fixtureCurrentPrHeadSha: HEAD_B,
        fixturePauseBeforeStaleStatusWrite: async () => {
          if (!newerId) newerId = installNewerCleanRun(f);
        },
      });
      expect(newerId).toBeDefined();
      expect(result.results).toEqual(expect.arrayContaining([
        expect.objectContaining({
          runId: f.runId, terminalized: true, statusReconciled: true,
          reason: 'newer_run_authoritative',
        }),
      ]));
      expect(f.statusStates).toEqual(['success']);
      expect(getPackReviewRun(newerId!, f.options)?.reviewVerdict).toBe('clean');
    });

    it('head drift newer authority restores after an old-head error POST', async () => {
      const f = seed(3);
      f.expireGrace();
      const writes: string[] = [];
      let newerId: string | undefined;
      const result = await reconcileStalePackReviewRuns({
        ...f.input, fixtureCurrentPrHeadSha: HEAD_B,
        fixtureRequiredStatusWriter: async (request) => {
          if (request.state === 'error' && !newerId) {
            newerId = installNewerCleanRun(f);
            writes.push('success');
            await Promise.resolve();
          }
          writes.push(request.state);
        },
      });
      expect(writes).toEqual(['success', 'error', 'success']);
      expect(result.results).toEqual(expect.arrayContaining([
        expect.objectContaining({
          runId: f.runId, terminalized: true, statusReconciled: true,
          reason: 'newer_run_authoritative',
        }),
      ]));
      expect(getPackReviewRun(newerId!, f.options)?.reviewVerdict).toBe('clean');
      expect(getPackReviewRun(f.runId, f.options)?.deliveryOutcomes.requiredStatus).toMatchObject({
        state: 'succeeded', reason: 'newer_run_authoritative',
      });
    });

    it('head drift newer authority keeps legitimate pending with an outstanding required round', async () => {
      const f = seed(3, {}, 'T3');
      f.expireGrace();
      const newerId = installNewerCleanRun(f);
      const result = await reconcileStalePackReviewRuns({
        ...f.input, fixtureCurrentPrHeadSha: HEAD_B,
      });
      expect(result.results).toEqual(expect.arrayContaining([
        expect.objectContaining({
          runId: f.runId, terminalized: true, statusReconciled: true,
          reason: 'newer_run_authoritative',
        }),
      ]));
      expect(f.statusStates).toEqual(['pending']);
      expect(getPackReviewRun(newerId, f.options)).toMatchObject({
        reviewVerdict: 'clean',
        deliveryOutcomes: { requiredStatus: {
          state: 'succeeded', reason: 'status_pending_round_restored',
        } },
      });
      const saved = getPackReviewRun(f.runId, f.options);
      await reconcileStalePackReviewRuns({
        ...f.input, fixtureCurrentPrHeadSha: HEAD_B, immediate: false,
      });
      expect(f.statusStates).toEqual(['pending']);
      expect(getPackReviewRun(f.runId, f.options)).toEqual(saved);
    });

    it('head drift newer authority force-restores findings after an in-flight older clean verdict status', async () => {
      const f = seed(3, {}, 'T3');
      f.expireGrace();
      await credentialSameRunSources(f);
      const writes: string[] = [];
      let observed: string | undefined = 'pending';
      let newerId: string | undefined;
      const result = await reconcileStalePackReviewRuns({
        ...f.input, fixtureCurrentPrHeadSha: HEAD_B,
        beforeStaleStatusWrite: async () => { installSameRunVerdict(f); },
        fixtureRequiredStatusWriter: async (request) => {
          if (request.state === 'pending' && !newerId) {
            // Clean T3 round 1 projects pending because round 2 is required.
            // The second, findings-bearing round wins and posts failure while
            // this older clean projection is still awaiting its POST.
            const old = getPackReviewRun(f.runId, f.options)!;
            const created = createPackReviewRun({
              ...f.options, prNumber, headSha: HEAD_A, canonicalRepository: repoSlug,
              trustedPackRoot: repoRoot, sourceRepoRoot: repoRoot,
              accountingVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
              reviewCycleId: old.reviewCycleId, logicalRoundOrdinal: 2, logicalRoundCap: 2,
              automaticBudgetDisposition: 'consume', resolvedReviewer: 'gpt',
            });
            expect(created.created).toBe(true);
            newerId = created.run.id;
            expect(created.run.sameKeyOrder).toBeGreaterThan(old.sameKeyOrder!);
            const finding = {
              type: 'quality', code: 'quality:newer-findings-wins',
              severity: 'blocking', path: 'scripts/pack-review-runner.ts',
              summary: 'synthetic newer source finding', source: 'gpt-browser',
            };
            setPackReviewRunTerminal(newerId, 'changes_requested', {
              reviewVerdict: 'findings', findingCount: 1, findings: [finding],
              journalOutcome: {
                state: 'persisted', reason: 'newer_credentialed_findings',
                recordedAtUtc: new Date().toISOString(),
                idempotencyKey: 'verdict:' + newerId + ':' + HEAD_A,
                attempts: 1,
              },
            }, f.options);
            const authority = readPackReviewAuthority(prNumber, { storeRoot: f.storeRoot })!;
            commitPackReviewTerminal({
              prNumber, expectedTransitionSeq: authority.transitionSeq,
              terminal: {
                schemaVersion: 1, terminalContractVersion: 2, terminalSource: 'normal',
                runId: newerId, targetSha: HEAD_A,
                reviewVerdict: 'findings', findingCount: 1,
                findingsDigest: 'fixture-2580-newer-round-2-findings',
                automaticBudgetDisposition: 'consume', logicalRoundOrdinal: 2,
              },
              status: 'changes_requested', findingCount: 1, options: { storeRoot: f.storeRoot },
            });
            const newer = getPackReviewRun(newerId, f.options)!;
            const published = await restorePackReviewAuthoritativeRequiredStatus({
              run: newer, projectId, storeRoot: f.storeRoot,
              writeRequiredStatus: async (next) => {
                writes.push(next.state);
                observed = next.state;
              },
              forceRepublish: true,
            });
            expect(published).toMatchObject({
              state: 'succeeded', reason: 'status_failure_restored',
            });
            // Complete the older pending write after newer failure: without a
            // forced newer projection the original SHA ends incorrectly pending.
            await Promise.resolve();
          }
          writes.push(request.state);
          observed = request.state;
        },
        fixtureRequiredStatusReader: async (sha) => {
          expect(sha).toBe(HEAD_A);
          return observed;
        },
      });
      expect(newerId).toBeDefined();
      expect(writes).toEqual(['failure', 'pending', 'failure']);
      expect(observed).toBe('failure');
      expect(result.results).toEqual(expect.arrayContaining([
        expect.objectContaining({
          runId: f.runId, terminalized: false, statusReconciled: true,
          reason: 'newer_run_authoritative',
          nextAction: expect.stringContaining('review-cap rules'),
        }),
      ]));
      expect(getPackReviewRun(f.runId, f.options)).toMatchObject({
        status: 'up_to_date', reviewVerdict: 'clean', journalOutcome: { state: 'persisted' },
      });
      expect(getPackReviewRun(newerId!, f.options)).toMatchObject({
        status: 'changes_requested', reviewVerdict: 'findings', findingCount: 1,
        deliveryOutcomes: { requiredStatus: {
          state: 'succeeded', reason: 'status_failure_restored',
        } },
      });
      expect(f.reviewBodies).toEqual([]);
      expect(readPackReviewAuthority(prNumber, { storeRoot: f.storeRoot })?.cycle?.consumedRoundOrdinals)
        .toEqual([1, 2]);
    });

    it('head drift staleOnly confirms the newer original-SHA projection without live-head equality', async () => {
      const f = seed(3);
      f.expireGrace();
      let observed = 'pending';
      const reads: string[] = [];
      let newerId: string | undefined;
      const result = await reconcileStalePackReviewRuns({
        ...f.input, runId: f.runId, staleOnly: true,
        fixtureCurrentPrHeadSha: HEAD_B,
        fixtureRequiredStatusWriter: async (request) => {
          if (request.state === 'error' && !newerId) {
            newerId = installNewerCleanRun(f);
            observed = 'success';
            await Promise.resolve();
          }
          observed = request.state;
        },
        fixtureRequiredStatusReader: async (sha) => {
          reads.push(sha);
          return sha === HEAD_A ? observed : undefined;
        },
      });
      expect(newerId).toBeDefined();
      expect(result.results).toEqual(expect.arrayContaining([
        expect.objectContaining({
          runId: f.runId, terminalized: true,
          statusReconciled: true, reason: 'newer_run_authoritative',
        }),
      ]));
      expect(observed).toBe('success');
      expect(reads).toEqual([HEAD_A]);
      expect(getPackReviewRun(f.runId, f.options)?.deliveryOutcomes.requiredStatus).toMatchObject({
        state: 'succeeded', reason: 'newer_run_authoritative',
      });
    });

    it('head drift newer authority reports a failed winner restoration as unresolved', async () => {
      const f = seed(3);
      f.expireGrace();
      installNewerCleanRun(f);
      const writes: string[] = [];
      const result = await reconcileStalePackReviewRuns({
        ...f.input, fixtureCurrentPrHeadSha: HEAD_B,
        fixtureRequiredStatusWriter: async (request) => {
          writes.push(request.state);
          throw new Error('synthetic newer restoration failure');
        },
      });
      expect(result.results).toEqual(expect.arrayContaining([
        expect.objectContaining({
          runId: f.runId, terminalized: true, statusReconciled: false,
          reason: 'newer_run_restore_failed',
          nextAction: expect.stringContaining('Rerun scoped reconcile'),
        }),
      ]));
      expect(writes).not.toContain('error');
    });

    it('keeps a failed old-head status delivery repairable without re-terminalizing', async () => {
      const f = seed(3);
      f.expireGrace();
      let fail = true;
      const writes: string[] = [];
      const input = {
        ...f.input, fixtureCurrentPrHeadSha: HEAD_B,
        fixtureRequiredStatusWriter: async (request: { state: string }) => {
          writes.push(request.state);
          if (fail) throw new Error('synthetic head-drift status outage');
        },
      };
      const first = await reconcileStalePackReviewRuns(input);
      expect(first.results).toEqual(expect.arrayContaining([
        expect.objectContaining({
          runId: f.runId, terminalized: true, statusReconciled: false,
        }),
      ]));
      expect(getPackReviewRun(f.runId, f.options)).toMatchObject({
        status: 'failed', failureReason: 'stale_head_before_terminal',
        deliveryOutcomes: { requiredStatus: { state: 'failed' } },
      });
      fail = false;
      const second = await reconcileStalePackReviewRuns({ ...input, immediate: false });
      expect(second.results).toEqual(expect.arrayContaining([
        expect.objectContaining({ runId: f.runId, terminalized: false, statusReconciled: true }),
      ]));
      expect(writes).toEqual(['error', 'error']);
      const saved = getPackReviewRun(f.runId, f.options);
      await reconcileStalePackReviewRuns({ ...input, immediate: false });
      expect(getPackReviewRun(f.runId, f.options)).toEqual(saved);
      expect(writes).toEqual(['error', 'error']);
    });
  });

  it('keeps incomplete actor/census evidence distinct from a missing-comment census', async () => {
    const f = seed(0);
    f.expireGrace();
    const result = await reconcileStalePackReviewRuns({
      ...f.input,
      fixtureGptSourceCommentTransport: {
        ...f.sourceTransport,
        resolveActorLogin: async () => { throw new Error('synthetic GitHub actor outage'); },
      },
    });
    expect(result.results).toEqual(expect.arrayContaining([
      expect.objectContaining({
        runId: f.runId, terminalized: false, statusReconciled: false,
        reason: expect.stringContaining('source_comment_actor_resolution_failed'),
        nextAction: expect.stringContaining('GitHub'),
      }),
    ]));
    expect(getPackReviewRun(f.runId, f.options)?.status).toBe('reviewing');
    expect(f.reviewBodies).toEqual([]);
    expect(f.statusStates).toEqual([]);
  });

  it('preserves blocking findings through the credentialed aggregate and status path', async () => {
    const blockingReply = JSON.stringify({ findings: [{
      type: 'quality', code: 'quality:synthetic-blocker',
      severity: 'blocking', path: 'scripts/pack-review-runner.ts',
      summary: 'synthetic blocker', source: 'gpt-browser',
    }] });
    const f = seed(3, { 0: blockingReply });
    const result = await reconcileStalePackReviewRuns(f.input);
    expect(result.results).toEqual(expect.arrayContaining([
      expect.objectContaining({ runId: f.runId, recovered: true, statusReconciled: true }),
    ]));
    expect(getPackReviewRun(f.runId, f.options)).toMatchObject({
      status: 'changes_requested', reviewVerdict: 'findings', findingCount: 1,
    });
    expect(f.reviewBodies).toHaveLength(1);
    expect(f.statusStates).not.toContain('success');
  });
});


describe('Issue #2659 ARCH23:01 old cooldown history versus a newer partial source', () => {
  it('resumes only the newer 1/3 run while the terminal 0/3 cooldown consumes no round', async () => {
    const projectId = 'orchestrator-pack';
    const repository = 'chetwerikoff/orchestrator-pack';
    const prNumber = 265915;
    const issueBody = ['```complexity-tier', 'tier: T2', '```',
      '## Acceptance criteria', '- original B0 required behavior', ''].join('\n');
    const storeRoot = tempRoot('opk-2659-cooldown-history-');
    harnessEnv(storeRoot, path.join(storeRoot, 'review.json'));
    selectProjectCard(storeRoot);
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;
    process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/fixture/project';
    process.env.PACK_REVIEW_RUN_STALE_MINUTES = '2';
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date('2026-10-12T00:00:00.000Z'));
    const options = { projectId, storeRoot };
    const authority = initializePackReviewAuthority({
      prNumber, headSha: HEAD_A, tier: 'T2',
      capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION, options: { storeRoot },
    });
    const digest = computeBoundIssueSnapshotHash(issueBody);
    captureBoundIssueSnapshot({
      projectId, prNumber, prHeadSha: HEAD_A,
      issueNumber: prNumber, issueBody,
    });
    const oldRound = plannedStoredGptRound();
    Object.assign(oldRound, {
      tier: 'T2', accountingVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      issueNumber: prNumber, boundIssueSnapshotDigest: digest,
    });
    oldRound.sourceSlots = oldRound.sourceSlots.map((slot) => {
      const invocationId = '26591500-0000-4000-8000-' + String(slot.ordinal).padStart(12, '0');
      return {
        ...slot, lifecycle: 'terminal' as const, invocationId, attemptOrdinal: 1,
        launchProfileKey: 'profile-' + 'a'.repeat(32),
        terminalClass: 'rate_limit:account_cooldown_active',
        terminalResult: storedTerminalTurnResult(invocationId, {
          state: 'rate_limit', cause: 'account_cooldown_active', scope: 'invocation',
          send_count: 0, send_attempted: false,
        }),
      };
    });
    const original = createPackReviewRun({
      ...options, prNumber, headSha: HEAD_A,
      canonicalRepository: repository, trustedPackRoot: repoRoot, sourceRepoRoot: repoRoot,
      accountingVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      reviewCycleId: authority.cycle!.cycleId, logicalRoundOrdinal: 1, logicalRoundCap: 1,
      automaticBudgetDisposition: 'consume', resolvedReviewer: 'gpt', reviewRound: oldRound,
    }).run;
    setPackReviewRunTerminal(original.id, 'failed', {
      failureReason: 'gpt_source_non_complete:account_cooldown_active:0/3',
    }, options);
    const frozenZero = getPackReviewRun(original.id, options)!;
    expect(derivePackReviewNoJudgmentBudgetOutcome(frozenZero, [])).toBe('non_consuming_no_judgment');
    expect(readPackReviewAuthority(prNumber, { storeRoot })?.cycle?.consumedRoundOrdinals)
      .toEqual([]);

    const partialRound = plannedStoredGptRound();
    Object.assign(partialRound, {
      tier: 'T2', accountingVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      issueNumber: prNumber, boundIssueSnapshotDigest: digest,
    });
    const successor = createPackReviewRun({
      ...options, prNumber, headSha: HEAD_A,
      canonicalRepository: repository, trustedPackRoot: repoRoot, sourceRepoRoot: repoRoot,
      accountingVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      reviewCycleId: authority.cycle!.cycleId, logicalRoundOrdinal: 1, logicalRoundCap: 1,
      automaticBudgetDisposition: 'consume', resolvedReviewer: 'gpt',
      allowSameRoundReplacement: true, reviewRound: partialRound,
    }).run;
    const comments: PackGptSourceGithubComment[] = [];
    const makeComment = (slotId: string, invocationId: string, id: number): PackGptSourceGithubComment => ({
      id,
      body: formatPackGptSourceCommentEnvelope({
        repository, prNumber, headSha: HEAD_A, runId: successor.id, slotId, invocationId,
      }, 'NO_FINDINGS'),
      actorLogin: 'browser-gpt-bot',
      createdAt: '2026-10-12T00:01:00.000Z', updatedAt: '2026-10-12T00:01:00.000Z',
      url: 'https://github.com/' + repository + '/pull/' + prNumber + '#issuecomment-' + id,
      issueUrl: 'https://api.github.com/repos/' + repository + '/issues/' + prNumber,
    });
    const sourceTransport: PackGptSourceCommentTransport = {
      resolveActorLogin: async () => 'browser-gpt-bot',
      listComments: async () => [...comments],
      getComment: async (id) => {
        const comment = comments.find((item) => item.id === id);
        if (!comment) throw new Error('original source comment missing');
        return comment;
      },
    };
    const firstInvocation = '26591501-0000-4000-8000-000000000001';
    comments.push(makeComment('source-01', firstInvocation, 265915001));
    const credential = await resolvePackGptSourceComment({
      identity: { repository, prNumber, headSha: HEAD_A, runId: successor.id,
        slotId: 'source-01', invocationId: firstInvocation },
      transport: sourceTransport,
    });
    expect(credential.kind).toBe('credentialed');
    if (credential.kind !== 'credentialed') throw new Error('source-01 must be credentialed');
    partialRound.sourceSlots[0] = {
      slotId: 'source-01', ordinal: 1, lifecycle: 'terminal',
      invocationId: firstInvocation, attemptOrdinal: 1,
      terminalClass: 'complete_clean',
      terminalResult: storedTerminalTurnResult(firstInvocation, {
        source_comment_authority: 'credentialed_github',
        source_comment_receipt: credential.receipt,
      }),
      payload: credential.payload,
    };
    updatePackReviewRun(successor.id, {
      reviewRound: partialRound, status: 'preparing', latestRunStatus: 'preparing',
      runnerPid: 2147483647,
    }, options);
    vi.setSystemTime(new Date('2026-10-12T00:20:00.000Z'));

    // Independently model the exact original canonical REVIEW, not a journal ACK.
    const reviews: GithubReviewSummary[] = [];
    const reviewTransport: GithubReviewTransport = {
      resolveActorLogin: async () => 'pack-review-bot',
      listReviews: async () => [...reviews],
      postReview: async ({ body, commitId }) => {
        const id = prNumber * 10 + 11 + reviews.length;
        const url = `https://github.com/${repository}/pull/${prNumber}#pullrequestreview-${id}`;
        reviews.push({
          id, body, commitId, state: 'COMMENTED', userLogin: 'pack-review-bot',
          submittedAt: new Date().toISOString(), url,
        });
        return { id, url };
      },
      dismissReview: async () => { throw new Error('synthetic REVIEW dismissal not authorized'); },
    };
    const launches: string[] = [];
    const attempts: Record<string, Array<{ stdout: string; exitCode: number }>> = {};
    const result = await startPackReview({
      ...options, sourceRepoRoot: repoRoot, prNumber, headSha: HEAD_A,
      claimMode: 'acquire', tier: 'T2',
      fixtureCurrentPrHeadSha: HEAD_A, fixturePostReviewHeadSha: HEAD_A,
      fixturePrState: 'OPEN', fixturePrBody: 'Closes #' + prNumber,
      fixturePostReviewPrBody: 'Closes #' + prNumber,
      fixtureRepoSlug: repository, fixtureIssueNumber: prNumber,
      fixtureIssueTitle: '[T2] Same-head cooldown recovery', fixtureIssueBody: issueBody,
      fixtureGptSourceCommentTransport: sourceTransport,
      fixtureGithubReviewTransport: reviewTransport,
      fixtureGptAttemptObserver: async () => ({
        state: 'continuation_eligible' as const, replacementEligible: false,
        initialLaunchSlotIds: ['source-02', 'source-03'],
      }),
      fixtureReviewBySourceSlot: attempts,
      fixtureAfterGptInvocationBound: ({ slotId, invocationId }) => {
        launches.push(slotId);
        attempts[slotId] = [{ stdout: successfulCleanReviewPayload(invocationId), exitCode: 0 }];
      },
      fixtureBeforeGptSourceCommentCensus: ({ slotId, invocationId }) => {
        if (slotId !== 'source-01') {
          comments.push(makeComment(slotId, invocationId, slotId === 'source-02' ? 265915002 : 265915003));
        }
      },
      fixtureRequiredStatusWriter: async () => {},
    });
    expect(result, JSON.stringify(result)).toMatchObject({
      ok: true, runId: successor.id, created: true,
      coverage: { kind: 'complete', completedSourceCount: 3, cardinality: 3 },
    });
    expect(launches.slice().sort()).toEqual(['source-02', 'source-03']);
    expect(getPackReviewRun(successor.id, options)?.reviewRound?.sourceSlots[0]?.invocationId)
      .toBe(firstInvocation);
    expect(getPackReviewRun(original.id, options)?.reviewRound).toEqual(frozenZero.reviewRound);
    expect(getPackReviewRun(original.id, options)?.reviewVerdict).toBeUndefined();
    expect(readPackReviewAuthority(prNumber, { storeRoot })?.cycle?.consumedRoundOrdinals)
      .toEqual([1]);

    // An amended B1 on exactly the same SHA has its own active cycle. The old
    // B0 zero-judgment cooldown must remain history, not a new incumbent.
    const B1 = issueBody.replace('original B0 required behavior', 'amended B1 required behavior');
    let publicStatus = 'success';
    const newCycleInput = {
      ...options, sourceRepoRoot: repoRoot, repoSlug: repository, prNumber,
      fixtureCurrentPrHeadSha: HEAD_A,
      fixturePrState: 'OPEN', fixturePrBody: 'Closes #' + prNumber,
      fixtureIssueNumber: prNumber, fixtureIssueTitle: '[T2] Amended B1 behavior',
      fixtureIssueBody: B1,
      fixtureGithubReviewTransport: reviewTransport,
      fixtureRequiredStatusReader: async () => publicStatus,
      fixtureRequiredStatusWriter: async (request: { state: string }) => {
        publicStatus = request.state;
      },
      fixtureRequiredCiPolicy: { contexts: ['CI'], checks: [] },
      fixtureRequiredCiChecks: [{ name: 'CI', state: 'SUCCESS' as const }],
    };
    const amended = await maybeAdmitPackReviewBodyAmendment(newCycleInput, {
      projectId, storeRoot, repoSlug: repository,
    });
    expect(amended, JSON.stringify(amended)).toMatchObject({
      amendmentAdmission: true, reason: 'body_amendment_admitted',
      requiredStatusState: 'pending',
    });
    const newCycle = readPackReviewAuthority(prNumber, { storeRoot })!.cycle!;
    expect(newCycle.cycleId).not.toBe(authority.cycle!.cycleId);
    expect(publicStatus).toBe('pending');

    const b1Comments: PackGptSourceGithubComment[] = [];
    const b1Transport: PackGptSourceCommentTransport = {
      resolveActorLogin: async () => 'browser-gpt-bot',
      listComments: async () => [...b1Comments],
      getComment: async (id) => {
        const found = b1Comments.find((comment) => comment.id === id);
        if (!found) throw new Error('missing B1 comment');
        return found;
      },
    };
    const b1Attempts: Record<string, Array<{ stdout: string; exitCode: number }>> = {};
    const b1Result = await startPackReview({
      ...newCycleInput, headSha: HEAD_A, tier: 'T2', claimMode: 'acquire',
      fixturePostReviewHeadSha: HEAD_A,
      fixturePostReviewPrBody: 'Closes #' + prNumber,
      fixtureGptSourceCommentTransport: b1Transport,
      fixtureReviewBySourceSlot: b1Attempts,
      fixtureAfterGptInvocationBound: ({ slotId, invocationId }) => {
        b1Attempts[slotId] = [{ stdout: successfulCleanReviewPayload(invocationId), exitCode: 0 }];
      },
      fixtureBeforeGptSourceCommentCensus: ({ slotId, invocationId }) => {
        const fresh = listPackReviewRuns(options).find((candidate) =>
          candidate.reviewCycleId === newCycle.cycleId && candidate.reviewRound?.reviewer === 'gpt');
        if (!fresh) throw new Error('B1 fresh-cycle run missing');
        const id = 265915100 + Number(slotId.slice(-2));
        b1Comments.push({
          id, body: formatPackGptSourceCommentEnvelope({
            repository, prNumber, headSha: HEAD_A, runId: fresh.id,
            slotId, invocationId,
          }, 'NO_FINDINGS'),
          actorLogin: 'browser-gpt-bot',
          createdAt: '2026-10-12T00:21:00.000Z',
          updatedAt: '2026-10-12T00:21:00.000Z',
          url: 'https://github.com/' + repository + '/pull/' + prNumber + '#issuecomment-' + id,
          issueUrl: 'https://api.github.com/repos/' + repository + '/issues/' + prNumber,
        });
      },
    });
    expect(b1Result, JSON.stringify(b1Result)).toMatchObject({
      ok: true, created: true, status: 'up_to_date',
      coverage: { kind: 'complete', completedSourceCount: 2, cardinality: 2 },
    });
    expect(getPackReviewRun(String(b1Result.runId), options)?.accountingVersion).toBe(PACK_REVIEW_TWO_SOURCE_ACCOUNTING_VERSION);
    expect(b1Result.runId).not.toBe(original.id);
    expect(b1Result.runId).not.toBe(successor.id);
    expect(getPackReviewRun(original.id, options)?.reviewVerdict).toBeUndefined();
    expect(listPackReviewRuns(options)).toHaveLength(3);
    expect(readPackReviewAuthority(prNumber, { storeRoot })?.cycle).toMatchObject({
      cycleId: newCycle.cycleId, consumedRoundOrdinals: [1],
    });
  });
});

describe('Issue #2532 dead partial GPT incumbent through public start', () => {
  const projectId = 'orchestrator-pack';
  const repository = 'chetwerikoff/orchestrator-pack';
  const prNumber = 2532;
  const issueBody = ['```complexity-tier', 'tier: T2', '```'].join('\n');
  const originalSource01 = '25320001-0000-4000-8000-000000000001';
  const originalSource02 = '25320002-0000-4000-8000-000000000002';
  const originalSource03 = '26350003-0000-4000-8000-000000000003';
  const oldPid = 2147483647;
  const staleAt = '2026-10-12T00:00:00.000Z';
  const restartAt = '2026-10-12T00:20:00.000Z';

  async function seedDeadIncumbent(config: {
    source02Comment?: boolean;
    orphanedPair?: boolean;
    prelaunchPair?: 'unstarted' | 'hybrid';
    source01Findings?: boolean;
    unsafePrelaunch?: 'attempted' | 'sent' | 'possible-delivery';
    canonicalRepository?: string;
    sourceRepoRoot?: string;
    snapshotDigest?: string;
  } = {}) {
    const storeRoot = tempRoot('opk-2532-dead-partial-');
    const capture = path.join(storeRoot, 'review.json');
    harnessEnv(storeRoot, capture);
    selectProjectCard(storeRoot);
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;
    process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/fixture/project';
    process.env.PACK_REVIEW_RUN_STALE_MINUTES = '2';
    vi.useFakeTimers({ toFake: ['Date', 'setTimeout', 'clearTimeout'] });
    vi.setSystemTime(new Date(staleAt));

    const options = { projectId, storeRoot };
    const authority = initializePackReviewAuthority({
      prNumber, headSha: HEAD_A, tier: 'T2',
      capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      options: { storeRoot },
    });
    const round = plannedStoredGptRound();
    round.tier = 'T2';
    round.accountingVersion = PACK_REVIEW_LOGICAL_CAP_MAP_VERSION;
    round.issueNumber = prNumber;
    round.boundIssueSnapshotDigest = config.snapshotDigest ?? computeBoundIssueSnapshotHash(issueBody);
    const created = createPackReviewRun({
      ...options, prNumber, headSha: HEAD_A, canonicalRepository: config.canonicalRepository ?? repository,
      trustedPackRoot: repoRoot, sourceRepoRoot: config.sourceRepoRoot ?? repoRoot,
      accountingVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      reviewCycleId: authority.cycle!.cycleId,
      logicalRoundOrdinal: 1, logicalRoundCap: 1,
      automaticBudgetDisposition: 'consume',
      resolvedReviewer: 'gpt', reviewRound: round,
    });
    expect(created.created).toBe(true);
    const runId = created.run.id;

    const makeComment = (slotId: string, invocationId: string, id: number): PackGptSourceGithubComment => {
      const identity: PackGptSourceIdentity = {
        repository, prNumber, headSha: HEAD_A, runId, slotId, invocationId,
      };
      return {
        id, body: formatPackGptSourceCommentEnvelope(identity,
          slotId === 'source-01' && config.source01Findings
            ? JSON.stringify({ findings: [{
                type: 'quality', code: 'quality:fixture-2692-source-one',
                severity: 'blocking', path: 'scripts/pack-review-runner.ts',
                summary: 'synthetic completed-source finding', source: 'gpt-browser',
              }] })
            : 'NO_FINDINGS'),
        actorLogin: 'browser-gpt-bot',
        createdAt: '2026-10-12T00:01:00.000Z',
        updatedAt: '2026-10-12T00:01:00.000Z',
        url: `https://github.com/${repository}/pull/${prNumber}#issuecomment-${id}`,
        issueUrl: `https://api.github.com/repos/${repository}/issues/${prNumber}`,
      };
    };
    const comments: PackGptSourceGithubComment[] = [
      makeComment('source-01', originalSource01, 2532001),
      ...(config.source02Comment === false ? [] : [makeComment('source-02', originalSource02, 2532002)]),
    ];
    const addSource02Comment = () => {
      if (!comments.some((comment) => comment.id === 2532002)) {
        comments.push(makeComment('source-02', originalSource02, 2532002));
      }
    };
    const sourceTransport: PackGptSourceCommentTransport = {
      resolveActorLogin: async () => 'browser-gpt-bot',
      listComments: async () => [...comments],
      getComment: async (id) => {
        const comment = comments.find((candidate) => candidate.id === id);
        if (!comment) throw new Error('missing exact synthetic source comment');
        return comment;
      },
    };
    const reviews: GithubReviewSummary[] = [];
    const reviewTransport: GithubReviewTransport = {
      resolveActorLogin: async () => 'pack-review-bot',
      listReviews: async () => [...reviews],
      postReview: async ({ body, commitId }) => {
        const id = prNumber * 10 + 11 + reviews.length;
        const url = `https://github.com/${repository}/pull/${prNumber}#pullrequestreview-${id}`;
        reviews.push({
          id, body, commitId, state: 'COMMENTED', userLogin: 'pack-review-bot',
          submittedAt: new Date().toISOString(), url,
        });
        return { id, url };
      },
      dismissReview: async () => { throw new Error('synthetic REVIEW dismissal not authorized'); },
    };
    const firstSource = await resolvePackGptSourceComment({
      identity: { repository, prNumber, headSha: HEAD_A, runId, slotId: 'source-01', invocationId: originalSource01 },
      transport: sourceTransport,
    });
    if (firstSource.kind !== 'credentialed') throw new Error('source-01 synthetic comment is not credentialed');
    const firstSlot = {
      ...round.sourceSlots[0]!,
      lifecycle: 'terminal' as const,
      invocationId: originalSource01,
      attemptOrdinal: 1,
      admissionStartedAtUtc: staleAt,
      terminalClass: firstSource.payload.verdict === 'findings' ? 'complete_findings' : 'complete_clean',
      terminalResult: {
        schema: 'turn-result/v1',
        state: 'ok', scope: 'none', cause: 'github_source_comment_credentialed',
        invocation_id: originalSource01, send_count: 1,
        source_comment_authority: 'credentialed_github',
        source_comment_receipt: firstSource.receipt,
      },
      payload: firstSource.payload,
    };
    round.sourceSlots[0] = firstSlot;
    if (config.prelaunchPair) {
      for (const [index, oldInvocation] of [[1, originalSource02], [2, originalSource03]] as const) {
        round.sourceSlots[index] = {
          ...round.sourceSlots[index]!,
          lifecycle: 'terminal',
          ...(config.prelaunchPair === 'hybrid'
            ? { invocationId: oldInvocation, attemptOrdinal: 1, admissionStartedAtUtc: staleAt }
            : {}),
          terminalClass: 'pre_launch_interrupted',
          terminalResult: { kind: 'stale_pre_launch_interruption', noResend: true,
            ...(config.unsafePrelaunch === 'attempted' ? { send_attempted: true } : {}),
            ...(config.unsafePrelaunch === 'sent' ? { send_count: 1 } : {}),
            ...(config.unsafePrelaunch === 'possible-delivery' ? { delivery: 'POSSIBLY_DELIVERED' } : {}) },
        };
      }
    } else {
      round.sourceSlots[1] = {
        ...round.sourceSlots[1]!,
        lifecycle: 'invocation_started',
        invocationId: originalSource02,
        attemptOrdinal: config.orphanedPair ? 2 : 1,
        admissionStartedAtUtc: '2026-10-12T00:00:30.000Z',
        launchProfileKey: 'profile-' + 'a'.repeat(32),
        launchCdpUrl: 'http://127.0.0.1:9222',
      };
      if (config.orphanedPair) {
        round.sourceSlots[2] = {
          ...round.sourceSlots[2]!,
          lifecycle: 'invocation_started',
          invocationId: originalSource03,
          attemptOrdinal: 2,
          admissionStartedAtUtc: '2026-10-12T00:00:45.000Z',
          launchProfileKey: 'profile-' + 'b'.repeat(32),
          launchCdpUrl: 'http://127.0.0.1:9222',
        };
      }
    }
    updatePackReviewRun(runId, {
      reviewRound: round, status: 'preparing', latestRunStatus: 'preparing',
      runnerPid: oldPid,
    }, options);
    const firstSnapshot = getPackReviewRun(runId, options)!.reviewRound!.sourceSlots[0]!;
    expect(firstSnapshot.terminalClass).toBe(config.source01Findings ? 'complete_findings' : 'complete_clean');
    expect(getPackReviewRun(runId, options)!.reviewRound!.sourceSlots.map((slot) => slot.lifecycle))
      .toEqual(config.prelaunchPair
        ? ['terminal', 'terminal', 'terminal']
        : ['terminal', 'invocation_started', config.orphanedPair ? 'invocation_started' : 'planned']);
    vi.setSystemTime(new Date(restartAt));

    const statusStates: string[] = [];
    const attempts: Record<string, Array<{ stdout: string; exitCode: number }>> = {};
    const launches: Array<{ slotId: string; invocationId: string; timeMs: number }> = [];
    const input: Parameters<typeof startPackReview>[0] = {
      ...options, sourceRepoRoot: repoRoot, prNumber, headSha: HEAD_A,
      tier: 'T2', fixtureCurrentPrHeadSha: HEAD_A, fixturePostReviewHeadSha: HEAD_A,
      fixturePrState: 'OPEN', fixtureRepoSlug: repository,
      fixtureIssueNumber: prNumber, fixtureIssueTitle: "Independent linked Issue", fixtureIssueBody: issueBody,
      fixtureGptSourceCommentTransport: sourceTransport,
      fixtureGithubReviewTransport: reviewTransport,
      // Supplying an observation-reader fixture keeps the real 30s admission interval.
      // Admission itself must not consult the unreadable state-light observation.
      fixtureGptAdmissionReadObservation: () => { throw new Error('synthetic state-light unavailable'); },
      fixtureReviewBySourceSlot: attempts,
      fixtureAfterGptInvocationBound: ({ slotId, invocationId }) => {
        launches.push({ slotId, invocationId, timeMs: Date.now() });
        attempts[slotId] = [{ stdout: successfulCleanReviewPayload(invocationId), exitCode: 0 }];
      },
      fixtureBeforeGptSourceCommentCensus: ({ slotId, invocationId }) => {
        if (slotId === 'source-03') comments.push(makeComment(slotId, invocationId, 2532003));
      },
      fixtureRequiredStatusWriter: async ({ state }) => { statusStates.push(state); },
    };
    return { runId, options, input, launches, originalFirst: firstSnapshot, statusStates,
      sourceTransport, addSource02Comment, comments, makeComment };
  }

  // Issue #2870: start a fresh same-head run after terminal failed history.
  // Source comments are published under the fresh run identity, and the
  // production 30 s admission pacing is bypassed (synthetic clock is frozen).
  function startFresh(
    f: Awaited<ReturnType<typeof seedDeadIncumbent>>,
    extra: Partial<Parameters<typeof startPackReview>[0]> = {},
  ) {
    return startPackReview({
      ...f.input, claimMode: 'acquire', fixtureGptAdmissionReadObservation: undefined,
      fixtureBeforeGptSourceCommentCensus: ({ identity }) => {
        const id = 2870100 + f.comments.length;
        f.comments.push({
          id, body: formatPackGptSourceCommentEnvelope(identity, 'NO_FINDINGS'),
          actorLogin: 'browser-gpt-bot', createdAt: restartAt, updatedAt: restartAt,
          url: `https://github.com/${repository}/pull/${prNumber}#issuecomment-${id}`,
          issueUrl: `https://api.github.com/repos/${repository}/issues/${prNumber}`,
        });
      },
      ...extra,
    });
  }

  it.each(['unstarted', 'hybrid'] as const)(
    'Issue #2692: public resume rotates %s prelaunch slots atomically without losing source-01 findings',
    async (mode) => {
      const f = await seedDeadIncumbent({
        prelaunchPair: mode, source01Findings: true, source02Comment: false,
      });
      const initial = getPackReviewRun(f.runId, f.options)!;
      const completed = structuredClone(initial.reviewRound!.sourceSlots[0]!);
      expect(completed.terminalClass).toBe('complete_findings');
      expect(completed.terminalResult).toMatchObject({ source_comment_authority: 'credentialed_github' });
      const originalBind = f.input.fixtureAfterGptInvocationBound;
      const admissions: Array<{ slotId: string; invocationId: string }> = [];
      const resumeInput: Parameters<typeof startPackReview>[0] = {
        ...f.input, claimMode: 'acquire', fixtureGptAdmissionReadObservation: undefined,
        fixtureGptAttemptObserver: (run) => observeGptPackReviewAttempt(run, Date.now(), {
          resolveSourceComment: (identity) => resolvePackGptSourceComment({
            identity, transport: f.sourceTransport,
          }),
        }),
        fixtureAfterGptInvocationBound: (binding) => {
          const stored = getPackReviewRun(f.runId, f.options)!.reviewRound!;
          const slot = stored.sourceSlots.find((candidate) => candidate.slotId === binding.slotId)!;
          expect(slot).toMatchObject({
            lifecycle: 'invocation_started', invocationId: binding.invocationId,
            attemptOrdinal: mode === 'hybrid' ? 2 : 1,
            admissionStartedAtUtc: expect.any(String),
          });
          expect(slot.terminalClass).toBeUndefined();
          expect(slot.terminalResult).toBeUndefined();
          expect(slot.payload).toBeUndefined();
          expect(stored.sourceSlots[0]).toEqual(completed);
          admissions.push({ slotId: binding.slotId, invocationId: binding.invocationId });
          return originalBind?.(binding);
        },
        fixtureBeforeGptSourceCommentCensus: ({ slotId, invocationId }) => {
          if (slotId === 'source-02' || slotId === 'source-03') {
            f.comments.push(f.makeComment(slotId, invocationId, 2692000 + Number(slotId.slice(-2))));
          }
        },
      };
      const result = await startPackReview(resumeInput);
      expect(result, JSON.stringify(result)).toMatchObject({
        ok: true, runId: f.runId,
        coverage: { kind: 'complete', completedSourceCount: 3, cardinality: 3 },
      });
      expect(f.launches.map(({ slotId }) => slotId).sort()).toEqual(['source-02', 'source-03']);
      expect(admissions.map(({ slotId }) => slotId).sort()).toEqual(['source-02', 'source-03']);
      const settled = getPackReviewRun(f.runId, f.options)!;
      expect(settled.reviewRound?.settledSourceCount).toBe(3);
      expect(settled.reviewRound!.sourceSlots[0]).toEqual(completed);
      expect(settled.reviewVerdict).toBe('findings');
      expect(settled.findings).toEqual(expect.arrayContaining([
        expect.objectContaining({
          sourceSlotId: 'source-01',
          category: 'quality',
          title: 'synthetic completed-source finding',
          severity: 'error',
          filePath: 'scripts/pack-review-runner.ts',
          body: expect.stringContaining('code: quality:fixture-2692-source-one'),
        }),
      ]));
      for (const [index, oldInvocation] of [[1, originalSource02], [2, originalSource03]] as const) {
        const slot = settled.reviewRound!.sourceSlots[index]!;
        expect(slot).toMatchObject({
          lifecycle: 'terminal', terminalClass: 'complete_clean',
          attemptOrdinal: mode === 'hybrid' ? 2 : 1,
          invocationId: admissions.find(({ slotId }) => slotId === slot.slotId)!.invocationId,
          terminalResult: { source_comment_authority: 'credentialed_github' },
        });
        expect(slot.attemptHistory).toEqual(mode === 'hybrid'
          ? [{ invocationId: oldInvocation, attemptOrdinal: 1, terminalClass: 'pre_launch_interrupted' }]
          : undefined);
      }
      const settledSlots = structuredClone(settled.reviewRound!.sourceSlots);
      await startPackReview(resumeInput);
      expect(f.launches).toHaveLength(2);
      expect(getPackReviewRun(f.runId, f.options)!.reviewRound!.sourceSlots).toEqual(settledSlots);
      expect(listPackReviewRuns(f.options)).toHaveLength(1);
      expect(readPackReviewAuthority(prNumber, { storeRoot: f.options.storeRoot })?.cycle?.consumedRoundOrdinals)
        .toEqual([1]);
    },
  );

  it.each(['attempted', 'sent', 'possible-delivery'] as const)(
    'Issue #2692: prelaunch %s evidence never grants resend',
    async (mode) => {
    const f = await seedDeadIncumbent({
      prelaunchPair: 'unstarted', source02Comment: false, unsafePrelaunch: mode,
    });
    const originalSlots = structuredClone(getPackReviewRun(f.runId, f.options)!.reviewRound!.sourceSlots);
    const result = await startPackReview({
      ...f.input, claimMode: 'acquire', fixtureGptAdmissionReadObservation: undefined,
      fixtureGptAttemptObserver: (run) => observeGptPackReviewAttempt(run, Date.now(), {
        resolveSourceComment: (identity) => resolvePackGptSourceComment({
          identity, transport: f.sourceTransport,
        }),
      }),
    });
    expect(result.ok).toBe(false);
    expect(f.launches).toEqual([]);
    expect(getPackReviewRun(f.runId, f.options)!.reviewRound!.sourceSlots).toEqual(originalSlots);
  });

  it('Issue #2635: reclaims dead post-grace runner with two attempt-2 invocation_started orphans', async () => {
    const f = await seedDeadIncumbent({ source02Comment: false, orphanedPair: true });
    const original = getPackReviewRun(f.runId, f.options)!.reviewRound!;
    expect(original.sourceSlots.map((slot) => slot.lifecycle))
      .toEqual(['terminal', 'invocation_started', 'invocation_started']);
    const result = await startPackReview({
      ...f.input, claimMode: 'acquire',
      // The synthetic clock stays frozen while two fresh attempts are admitted.
      // Only this fixture bypasses the production 30-second pacing timer.
      fixtureGptAdmissionReadObservation: undefined,
      fixtureGptAttemptObserver: async () => ({
        state: 'replacement_eligible' as const,
        replacementEligible: true,
        replacementEligibleSlotIds: ['source-02', 'source-03'],
      }),
      onRunStarted: () => {
        // The original invocations must be terminal before their successors
        // receive another attempt ordinal.
        const incumbent = getPackReviewRun(f.runId, f.options)!;
        for (const slot of incumbent.reviewRound!.sourceSlots.slice(1)) {
          expect(slot).toMatchObject({
            lifecycle: 'terminal',
            terminalClass: 'possible_delivery/missing_result',
            terminalResult: { kind: 'missing_terminal_result', noResend: true },
          });
        }
      },
      fixtureBeforeGptSourceCommentCensus: ({ slotId, invocationId }) => {
        if (slotId === 'source-02' || slotId === 'source-03') {
          f.comments.push(f.makeComment(slotId, invocationId, slotId === 'source-02' ? 2635002 : 2635003));
        }
      },
    });
    expect(result, JSON.stringify(result)).toMatchObject({
      ok: true, runId: f.runId,
      coverage: { kind: 'complete', completedSourceCount: 3, cardinality: 3 },
    });
    expect(f.launches.map((launch) => launch.slotId).sort()).toEqual(['source-02', 'source-03']);
    const recovered = getPackReviewRun(f.runId, f.options)!;
    expect(recovered.reviewRound?.sourceSlots[0]).toEqual(f.originalFirst);
    for (const [index, originalInvocation] of [[1, originalSource02], [2, originalSource03]] as const) {
      const slot = recovered.reviewRound!.sourceSlots[index]!;
      expect(slot).toMatchObject({
        lifecycle: 'terminal', terminalClass: 'complete_clean', attemptOrdinal: 3,
        attemptHistory: [{
          invocationId: originalInvocation, attemptOrdinal: 2,
          terminalClass: 'possible_delivery/missing_result',
        }],
      });
      expect(slot.invocationId).not.toBe(originalInvocation);
    }
    expect(listPackReviewRuns(f.options)).toHaveLength(1);
    expect(readPackReviewAuthority(prNumber, { storeRoot: f.options.storeRoot })?.cycle?.consumedRoundOrdinals)
      .toEqual([1]);
  });

  it('Issue #2635/#2870: leaves a late original-invocation comment on terminal 900 s partial history and starts a fresh run ID', async () => {
    const f = await seedDeadIncumbent({ source02Comment: false, orphanedPair: true });
    const terminalRound = structuredClone(getPackReviewRun(f.runId, f.options)!.reviewRound!);
    for (const slot of terminalRound.sourceSlots.slice(1)) {
      slot.lifecycle = 'terminal';
      slot.terminalClass = 'possible_delivery/missing_result';
      slot.terminalResult = {
        kind: 'missing_terminal_result', noResend: true,
        process_timed_out: true, timeout_seconds: 900,
      };
    }
    updatePackReviewRun(f.runId, {
      status: 'failed', latestRunStatus: 'failed',
      failureReason: 'gpt_sources_incomplete_after_grace:1/3',
      reviewRound: terminalRound, runnerPid: oldPid,
    }, { ...f.options, now: new Date(staleAt) });
    const lateAt = '2026-10-12T00:19:00.000Z';
    f.comments.push({
      ...f.makeComment('source-02', originalSource02, 26352002),
      createdAt: lateAt, updatedAt: lateAt,
    });
    const before = getPackReviewRun(f.runId, f.options)!;
    expect(before.reviewRound!.sourceSlots.slice(1).map((slot) => slot.terminalClass))
      .toEqual(['possible_delivery/missing_result', 'possible_delivery/missing_result']);

    // Issue #2870: the terminal failed 1/3 run is history. A late original
    // comment is never harvested into it and its missing sources are never
    // retried; a fresh same-head run ID starts instead.
    const beforeSlots = structuredClone(before.reviewRound!.sourceSlots);
    const commentsBefore = [...f.comments];
    const result = await startFresh(f);
    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, created: true });
    expect(result.reason).not.toBe('gpt_incumbent_owner_not_dead');
    expect(result.runId).not.toBe(f.runId);
    const after = getPackReviewRun(f.runId, f.options)!;
    expect(after).toMatchObject({ status: 'failed', failureReason: 'gpt_sources_incomplete_after_grace:1/3' });
    expect(after.reviewVerdict).toBeUndefined();
    // The failed run is never resumed or retried. (Start-time reconcile may
    // still hydrate an already-published credentialed comment into a slot of
    // the failed run; it stays failed with no verdict and nothing is resent.)
    expect(after.reviewRound!.sourceSlots[0]).toEqual(beforeSlots[0]);
    expect(after.reviewRound!.sourceSlots[2]).toEqual(beforeSlots[2]);
    expect(f.comments.slice(0, commentsBefore.length)).toEqual(commentsBefore);
    expect(f.launches.map((launch) => launch.invocationId))
      .not.toEqual(expect.arrayContaining([originalSource02]));
    expect(f.launches.map((launch) => launch.invocationId))
      .not.toEqual(expect.arrayContaining([originalSource03]));
    const fresh = listPackReviewRuns(f.options).filter((run) => run.id !== f.runId);
    expect(fresh.length).toBeGreaterThan(0);
  });

  it('hydrates the original credentialed source-02 and admits only source-03 after real predecessor pacing', async () => {
    const f = await seedDeadIncumbent();
    const result = await startPackReview({ ...f.input, claimMode: 'acquire' });
    expect(result, JSON.stringify(result)).toMatchObject({
      ok: true, runId: f.runId, status: 'up_to_date',
      coverage: { kind: 'complete', completedSourceCount: 3, cardinality: 3 },
    });
    expect(f.launches.map((launch) => launch.slotId)).toEqual(['source-03']);
    expect(f.launches[0]!.timeMs - Date.parse('2026-10-12T00:00:30.000Z')).toBeGreaterThanOrEqual(30_000);
    const stored = getPackReviewRun(f.runId, f.options)!;
    expect(stored.reviewRound!.sourceSlots[0]).toEqual(f.originalFirst);
    expect(stored.reviewRound!.sourceSlots[1]).toMatchObject({
      lifecycle: 'terminal', terminalClass: 'complete_clean',
      invocationId: originalSource02, attemptOrdinal: 1,
      terminalResult: { source_comment_authority: 'credentialed_github' },
    });
    expect(stored.reviewRound!.sourceSlots[1]!.attemptHistory).toBeUndefined();
    expect(stored.reviewRound!.sourceSlots[2]).toMatchObject({
      lifecycle: 'terminal', terminalClass: 'complete_clean', attemptOrdinal: 1,
    });
    expect(listPackReviewRuns(f.options)).toHaveLength(1);
    expect(readPackReviewAuthority(prNumber, { storeRoot: f.options.storeRoot })?.cycle?.consumedRoundOrdinals).toEqual([1]);
  });

  it('settles a pending original source that posts while the last source runs', async () => {
    const f = await seedDeadIncumbent({ source02Comment: false });
    const originalLaunch = f.input.fixtureAfterGptInvocationBound;
    const result = await startPackReview({
      ...f.input,
      claimMode: 'acquire',
      fixtureGptAdmissionReadObservation: () => source02Observation('sent_unharvested'),
      fixtureAfterGptInvocationBound: (launch) => {
        originalLaunch?.(launch);
        if (launch.slotId === 'source-03') f.addSource02Comment();
      },
    });
    expect(result, JSON.stringify(result)).toMatchObject({
      ok: true, created: true, publicationVerified: true,
      publicationHeadSha: HEAD_A, reason: 'completed',
      requiredStatusState: 'success', status: 'up_to_date',
      coverage: { kind: 'complete', completedSourceCount: 3, cardinality: 3 },
    });
    expect(f.launches.map((launch) => launch.slotId)).toEqual(['source-03']);
    expect(f.statusStates).toEqual(['pending', 'success']);
    const settled = getPackReviewRun(f.runId, f.options)!;
    expect(settled.reviewRound).toMatchObject({ settledSourceCount: 3 });
    expect(settled.reviewRound?.sourceSlots[1]).toMatchObject({
      lifecycle: 'terminal', terminalClass: 'complete_clean',
      invocationId: originalSource02, attemptOrdinal: 1,
    });
    expect(settled.reviewRound?.sourceSlots[1]?.attemptHistory).toBeUndefined();
    expect(listPackReviewRuns(f.options)).toHaveLength(1);
    expect(readPackReviewAuthority(prNumber, { storeRoot: f.options.storeRoot })?.cycle?.consumedRoundOrdinals)
      .toEqual([1]);
  });

  it('normal runner exit reconciles the exact last comment missed by local harvesting', async () => {
    const f = await seedDeadIncumbent();
    const result = await startPackReview({
      ...f.input,
      fixtureBeforeGptSourceCommentCensus: undefined,
      fixtureAfterGptSourceSlotTerminal: ({ slotId, round }) => {
        if (slotId !== 'source-03') return;
        const source = round.sourceSlots.find((slot) => slot.slotId === slotId);
        if (!source?.invocationId) throw new Error('missing original third invocation');
        f.comments.push(f.makeComment(slotId, source.invocationId, 2532003));
      },
    });
    expect(result, JSON.stringify(result)).toMatchObject({
      ok: true, created: true, publicationVerified: true,
      publicationHeadSha: HEAD_A, reason: 'completed', status: 'up_to_date',
      coverage: { kind: 'complete', completedSourceCount: 3, cardinality: 3 },
    });
    expect(f.launches.map((launch) => launch.slotId)).toEqual(['source-03']);
    expect(f.statusStates).toEqual(['pending', 'success']);
    expect(readPackReviewAuthority(prNumber, { storeRoot: f.options.storeRoot })?.cycle?.consumedRoundOrdinals)
      .toEqual([1]);
    expect(getPackReviewRun(f.runId, f.options)?.reviewRound?.settledSourceCount).toBe(3);
  });

  it('normal-exit credentialed blocking source preserves findings and verifies failure status', async () => {
    const f = await seedDeadIncumbent();
    const thirdFinding = JSON.stringify({ findings: [{
      type: 'quality', code: 'quality:fixture-blocking-third',
      severity: 'blocking', path: 'scripts/pack-review-runner.ts',
      summary: 'synthetic third-source blocker', source: 'gpt-browser',
    }] });
    const result = await startPackReview({
      ...f.input, fixtureBeforeGptSourceCommentCensus: undefined,
      fixtureAfterGptSourceSlotTerminal: ({ slotId, round }) => {
        if (slotId !== 'source-03') return;
        const source = round.sourceSlots.find((slot) => slot.slotId === slotId);
        if (!source?.invocationId) throw new Error('missing bound third-source identity');
        const original = f.makeComment(slotId, source.invocationId, 2532003);
        const identity: PackGptSourceIdentity = {
          repository, prNumber, headSha: HEAD_A, runId: f.runId,
          slotId, invocationId: source.invocationId,
        };
        f.comments.push({
          ...original,
          body: formatPackGptSourceCommentEnvelope(identity, thirdFinding),
        });
      },
    });
    expect(result, JSON.stringify(result)).toMatchObject({
      ok: true, publicationVerified: true,
      publicationHeadSha: HEAD_A, status: 'changes_requested',
      requiredStatusState: 'failure', reason: 'completed',
    });
    expect(getPackReviewRun(f.runId, f.options)).toMatchObject({
      reviewVerdict: 'findings', findingCount: 1,
      reviewRound: { settledSourceCount: 3 },
    });
    expect(f.statusStates).toEqual(['pending', 'failure']);
    expect(readPackReviewAuthority(prNumber, { storeRoot: f.options.storeRoot })?.cycle?.consumedRoundOrdinals)
      .toEqual([1]);
  });

  it('normal-exit writer failure leaves verified publication false on the same settled run', async () => {
    const f = await seedDeadIncumbent();
    let rejectedWrites = 0;
    const result = await startPackReview({
      ...f.input, fixtureBeforeGptSourceCommentCensus: undefined,
      fixtureAfterGptSourceSlotTerminal: ({ slotId, round }) => {
        if (slotId !== 'source-03') return;
        const source = round.sourceSlots.find((slot) => slot.slotId === slotId);
        if (!source?.invocationId) throw new Error('missing bound third-source identity');
        f.comments.push(f.makeComment(slotId, source.invocationId, 2532003));
      },
      fixtureRequiredStatusWriter: async () => {
        rejectedWrites += 1;
        throw new Error('synthetic_required_status_refused');
      },
    });
    expect(result, JSON.stringify(result)).toMatchObject({
      ok: false, publicationVerified: false, status: 'up_to_date',
      nextAction: expect.stringContaining('reconcile'),
    });
    expect(rejectedWrites).toBeGreaterThanOrEqual(1);
    expect(getPackReviewRun(f.runId, f.options)).toMatchObject({
      reviewVerdict: 'clean',
      deliveryOutcomes: { requiredStatus: { state: 'failed' } },
    });
    expect(getPackReviewRun(f.runId, f.options)?.reviewRound?.settledSourceCount).toBe(3);
  });

  it('preserves original T2 GPT source identity after live T3 promotion and confirms pending on the exact head', async () => {
    const f = await seedDeadIncumbent();
    const before = getPackReviewRun(f.runId, f.options)!;
    const initialCycle = readPackReviewAuthority(prNumber, { storeRoot: f.options.storeRoot })!.cycle!;
    const oldRound = structuredClone(before.reviewRound!);
    // Freeze the T2 body under the standard snapshot-store transport. The
    // independent mutable title/body below must never rewrite this artifact.
    process.env.OPK_BOUND_ISSUE_SNAPSHOT_STORE_DIR = path.join(f.options.storeRoot, 'bound-snapshots');
    captureBoundIssueSnapshot({
      projectId, prNumber, prHeadSha: HEAD_A, issueNumber: prNumber, issueBody,
      storeDirOverride: process.env.OPK_BOUND_ISSUE_SNAPSHOT_STORE_DIR,
    });
    f.input.fixtureIssueTitle = '[T3] Real amended linked Issue';
    f.input.fixtureIssueBody = ['```complexity-tier', 'tier: T3', '```'].join('\n');
    f.input.fixtureRequiredStatusReader = async (headSha) => {
      expect(headSha).toBe(HEAD_A);
      return f.statusStates.at(-1);
    };
    const resumed = await startPackReview({ ...f.input, claimMode: 'acquire' });
    expect(resumed, JSON.stringify(resumed)).toMatchObject({
      ok: true, runId: f.runId, status: 'up_to_date',
      publicationVerified: true, requiredStatusState: 'pending',
    });
    const after = getPackReviewRun(f.runId, f.options)!;
    const authority = readPackReviewAuthority(prNumber, { storeRoot: f.options.storeRoot })!;
    expect(authority.cycle).toMatchObject({
      cycleId: initialCycle.cycleId, frozenTier: 'T3', frozenCap: 2,
      consumedRoundOrdinals: [1], state: 'open',
    });
    expect(authority.cycle?.reviewStageComplete).not.toBe(true);
    expect(after.logicalRoundCap).toBe(1);
    expect(after.logicalRoundOrdinal).toBe(1);
    expect(after.reviewRound).toMatchObject({
      tier: 'T2', roundOrdinal: 1,
      boundIssueSnapshotDigest: oldRound.boundIssueSnapshotDigest,
    });
    expect(after.reviewRound?.sourceSlots[0]?.invocationId)
      .toBe(oldRound.sourceSlots[0]?.invocationId);
    expect(after.reviewRound?.sourceSlots[1]?.invocationId)
      .toBe(oldRound.sourceSlots[1]?.invocationId);
    expect(f.launches.map((launch) => launch.slotId)).toEqual(['source-03']);
    expect(f.statusStates.at(-1)).toBe('pending');
    expect(f.statusStates).not.toContain('success');
    expect(listPackReviewRuns(f.options)).toHaveLength(1);
  });

  it('continues the same dead GPT round with a genuinely held preacquired claim', async () => {
    const f = await seedDeadIncumbent();
    const claim = acquireReviewStartClaim({
      projectId, prNumber, headSha: HEAD_A,
      surface: 'fixture-preacquired-owner', startReason: 'fixture-restart',
      reviewRuns: listPackReviewRuns(f.options),
    });
    expect(claim.acquired, JSON.stringify(claim)).toBe(true);
    expect(testReviewStartClaimOwnership(claim)).toBe(true);
    const result = await startPackReview({ ...f.input, claimMode: 'preacquired', preacquiredClaim: claim });
    expect(result, JSON.stringify(result)).toMatchObject({
      ok: true, runId: f.runId, status: 'up_to_date',
      coverage: { kind: 'complete', completedSourceCount: 3, cardinality: 3 },
    });
    expect(f.launches.map((launch) => launch.slotId)).toEqual(['source-03']);
    expect(getPackReviewRun(f.runId, f.options)?.reviewRound?.sourceSlots[1]).toMatchObject({
      invocationId: originalSource02, attemptOrdinal: 1, terminalClass: 'complete_clean',
    });
    expect(listPackReviewRuns(f.options)).toHaveLength(1);
    expect(f.statusStates).not.toContain('error');
  });

  it('rejects an unowned preacquired continuation before PID rebind or a new source-03 send', async () => {
    const f = await seedDeadIncumbent();
    // A foreign live holder is not an invitation to rerun this exact claim.
    const foreign = acquireReviewStartClaim({
      projectId, prNumber, headSha: HEAD_A,
      surface: 'fixture-foreign-owner', startReason: 'holding-claim',
      reviewRuns: listPackReviewRuns(f.options),
    });
    expect(foreign.acquired).toBe(true);
    expect(testReviewStartClaimOwnership(foreign)).toBe(true);
    const result = await startPackReview({ ...f.input, claimMode: 'preacquired' });
    expect(result, JSON.stringify(result)).toMatchObject({
      ok: false, created: false, runId: f.runId, reason: 'gpt_preacquired_claim_not_owned',
    });
    expect(result.nextAction).toContain('Read-ReviewStartClaimRecord');
    expect(result.nextAction).toContain('review-start-claims');
    expect(result.nextAction).not.toContain('pack-gpt-review');
    const stored = getPackReviewRun(f.runId, f.options)!;
    expect(stored.runnerPid).toBe(oldPid);
    expect(stored.reviewRound!.sourceSlots[0]).toEqual(f.originalFirst);
    expect(stored.reviewRound!.sourceSlots[1]).toMatchObject({
      invocationId: originalSource02, attemptOrdinal: 1, terminalClass: 'complete_clean',
    });
    expect(stored.reviewRound!.sourceSlots[2]!.lifecycle).toBe('planned');
    expect(f.launches).toEqual([]);
    expect(f.statusStates).not.toContain('success');
    expect(stored.reviewVerdict).toBeUndefined();
    expect(listPackReviewRuns(f.options)).toHaveLength(1);
    expect(readPackReviewAuthority(prNumber, { storeRoot: f.options.storeRoot })?.cycle?.consumedRoundOrdinals).toEqual([]);
  });


  it.each([
    ['alive', '2', 2], ['fresh', '2', 2], ['fresh', '17', 17],
    ['fresh', 'invalid', 10], ['fresh', '0', 2], ['fresh', '3.9', 3],
  ] as const)(
    'does not rebind a %s original runner and exposes grace with configuration %s', async (mode, configured, minutes) => {
      const f = await seedDeadIncumbent({ source02Comment: false, orphanedPair: true });
      process.env.PACK_REVIEW_RUN_STALE_MINUTES = configured;
      updatePackReviewRun(f.runId, { runnerPid: mode === 'alive' ? process.pid : oldPid }, {
        ...f.options, now: new Date(mode === 'alive' ? staleAt : restartAt),
      });
      const before = getPackReviewRun(f.runId, f.options)!;
      const result = await startPackReview({ ...f.input, claimMode: 'acquire' });
      expect(result.reason).toBe('gpt_incumbent_owner_not_dead');
      expect(result.graceEndsAtUtc).toBe(new Date(
        Date.parse(before.heartbeatAtUtc || before.updatedAt) + minutes * 60_000,
      ).toISOString());
      expect(result.ok).toBe(false);
      expect(result.nextAction).toMatch(/^node --experimental-strip-types scripts\/pack-review-runner\.ts list --project-id orchestrator-pack$/);
      expect(getPackReviewRun(f.runId, f.options)?.runnerPid).toBe(before.runnerPid);
      expect(getPackReviewRun(f.runId, f.options)?.reviewRound?.sourceSlots).toEqual(before.reviewRound?.sourceSlots);
      expect(f.launches).toEqual([]);
      expect(f.statusStates).not.toContain('success');
    },
  );

  it.each(['repository', 'source-root', 'snapshot'] as const)(
    'rejects a %s-mismatched same-head incumbent before observer or PID takeover', async (mode) => {
      const f = await seedDeadIncumbent({
        ...(mode === 'repository' ? { canonicalRepository: 'synthetic/foreign' } : {}),
        ...(mode === 'source-root' ? { sourceRepoRoot: path.join(repoRoot, 'synthetic-other-root') } : {}),
        ...(mode === 'snapshot' ? { snapshotDigest: 'f'.repeat(64) } : {}),
      });
      const result = await startPackReview({ ...f.input, claimMode: 'acquire' });
      expect(result.ok).toBe(false);
      expect(result.reason).toBe('gpt_incumbent_identity_mismatch');
      expect(result.nextAction).toMatch(/^node --experimental-strip-types scripts\/pack-review-runner\.ts reconcile /);
      expect(getPackReviewRun(f.runId, f.options)?.runnerPid).toBe(oldPid);
      expect(f.launches).toEqual([]);
    },
  );

  it('rejects ambiguous competing same-round records instead of choosing the latest timestamp', async () => {
    const f = await seedDeadIncumbent();
    const incumbent = getPackReviewRun(f.runId, f.options)!;
    const duplicateId = 'prr-synthetic-second-owner';
    const duplicate = {
      ...incumbent, id: duplicateId, runId: duplicateId,
      sameKeyOrder: (incumbent.sameKeyOrder ?? 1) + 1,
    };
    writeFileSync(path.join(f.options.storeRoot, 'runs', duplicateId + '.json'), JSON.stringify(duplicate));
    const result = await startPackReview({ ...f.input, claimMode: 'acquire' });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('gpt_incumbent_ambiguous_run');
    expect(result.nextAction).toMatch(/^node --experimental-strip-types scripts\/pack-review-runner\.ts reconcile /);
    expect(getPackReviewRun(f.runId, f.options)?.runnerPid).toBe(oldPid);
    expect(f.launches).toEqual([]);
  });

  it('loses conditional rebind to a concurrently credentialed original source comment', async () => {
    const f = await seedDeadIncumbent({ source02Comment: false });
    const result = await startPackReview({
      ...f.input, claimMode: 'acquire',
      fixtureGptAttemptObserver: async () => {
        f.addSource02Comment();
        await reconcileStalePackReviewRuns({
          ...f.options, prNumber, sourceRepoRoot: repoRoot, repoSlug: repository,
          fixtureCurrentPrHeadSha: HEAD_A,
          fixtureGptSourceCommentTransport: f.sourceTransport,
          fixtureRequiredStatusWriter: async () => {},
          recoverActiveGptSources: true, settlePartialAfterGrace: false,
        });
        return {
          state: 'continuation_eligible' as const,
          replacementEligible: false,
          initialLaunchSlotIds: ['source-03'],
        };
      },
    });
    expect(result.ok).toBe(false);
    expect(result.reason).toBe('gpt_incumbent_concurrent_update');
    expect(result.nextAction).toMatch(/^node --experimental-strip-types scripts\/pack-review-runner\.ts reconcile /);
    expect(f.launches).toEqual([]);
    expect(getPackReviewRun(f.runId, f.options)?.runnerPid).toBe(oldPid);
    expect(getPackReviewRun(f.runId, f.options)?.reviewRound?.sourceSlots[1]).toMatchObject({
      invocationId: originalSource02, terminalClass: 'complete_clean',
    });
  });

  function source02Observation(phase: 'sent_unharvested' | 'sent_unbound'): StateLightTurnObservationRecord {
    return {
      schema: 'state-light-turn-observation/v1', version: 1,
      invocation_id: originalSource02, profile_key: 'profile-' + 'a'.repeat(32),
      marker: 'OPKTURNV1fixture-owned-2532', phase, send_count: 1,
      send_witness: 'numeric_send_count', conversation_url: null,
      transitioned_at: staleAt, transition_reason: 'synthetic-send',
    };
  }

  it.each(['empty-reply', 'sent_unbound'] as const)(
    'retries an orphaned invocation only after real observer %s replacement eligibility', async (mode) => {
      const f = await seedDeadIncumbent({ source02Comment: false });
      const observations: Array<{ replacementEligible: boolean; state: string }> = [];
      const result = await startPackReview({
        ...f.input, claimMode: 'acquire',
        fixtureGptAdmissionReadObservation: undefined,
        fixtureGptAttemptObserver: async (run) => {
          const observation = await observeGptPackReviewAttempt(run, Date.now(), {
            readObservation: () => source02Observation(mode === 'sent_unbound' ? 'sent_unbound' : 'sent_unharvested'),
            resolveSourceComment: (identity) => resolvePackGptSourceComment({
              identity, transport: f.sourceTransport,
            }),
            listTargets: async () => [{
              id: 'synthetic-source-02-tab', type: 'page',
              url: 'https://chatgpt.com/c/00000000-0000-4000-8000-000000000002',
              title: 'Synthetic GPT source',
            }],
            evaluate: async () => ({
              status: 'ok', nodes_truncated: false,
              generation_in_progress: mode === 'generating',
              nodes: [{
                role: 'user', document_ordinal: 0,
                innerText: { head: 'OPKTURNV1fixture-owned-2532' },
              }],
            }),
          });
          if (observation) observations.push(observation);
          return observation;
        },
      });
      expect(observations).toEqual([expect.objectContaining({
        replacementEligible: true, state: 'replacement_eligible',
      })]);
      expect(result.runId).toBe(f.runId);
      expect(f.launches.map((launch) => launch.slotId)).toContain('source-02');
      expect(getPackReviewRun(f.runId, f.options)?.reviewRound?.sourceSlots[1]).toMatchObject({
        attemptOrdinal: 2,
        attemptHistory: [{
          invocationId: originalSource02, attemptOrdinal: 1,
          terminalClass: 'possible_delivery/missing_result',
        }],
      });
    },
  );

  it('keeps a still-generating possibly delivered source past the age ceiling as visible non-success', async () => {
    const f = await seedDeadIncumbent({ source02Comment: false });
    const observations: Array<{ replacementEligible: boolean; state: string; elapsedMs?: number }> = [];
    const result = await startPackReview({
      ...f.input, claimMode: 'acquire',
      fixtureGptAdmissionReadObservation: undefined,
      fixtureGptAttemptObserver: async (run) => {
        const observation = await observeGptPackReviewAttempt(run, Date.now(), {
          readObservation: () => source02Observation('sent_unbound'),
          resolveSourceComment: (identity) => resolvePackGptSourceComment({
            identity, transport: f.sourceTransport,
          }),
          listTargets: async () => [{
            id: 'synthetic-source-02-tab', type: 'page',
            url: 'https://chatgpt.com/c/00000000-0000-4000-8000-000000000002',
            title: 'Synthetic GPT source',
          }],
          evaluate: async () => ({
            status: 'ok', nodes_truncated: false, generation_in_progress: true,
            nodes: [{ role: 'user', document_ordinal: 0, innerText: { head: 'OPKTURNV1fixture-owned-2532' } }],
          }),
        });
        if (observation) observations.push(observation);
        return observation;
      },
    });
    expect(observations).toEqual([expect.objectContaining({
      replacementEligible: false, state: 'generating', generationAgeCeilingExceeded: true,
    })]);
    expect(observations[0]!.elapsedMs).toBeGreaterThanOrEqual(15 * 60 * 1_000);
    expect(result).toMatchObject({
      ok: false, runId: f.runId, reason: 'gpt_original_invocation_recovery_required',
      observationState: 'generating', replacementEligible: false, generationAgeCeilingExceeded: true,
      generatingSlotId: 'source-02',
    });
    expect(Number(result.elapsedMs)).toBeGreaterThanOrEqual(15 * 60 * 1_000);
    expect(String(result.nextAction)).toContain('do not resend');
    expect(f.launches.map((launch) => launch.slotId)).not.toContain('source-02');
    expect(getPackReviewRun(f.runId, f.options)?.reviewRound?.sourceSlots[1]).toMatchObject({
      lifecycle: 'invocation_started', invocationId: originalSource02, attemptOrdinal: 1,
    });
    expect(getPackReviewRun(f.runId, f.options)?.reviewVerdict).toBeUndefined();
  });

  it('admits source-03 independently when source-02 predecessor send observation stays unreadable', async () => {
    const f = await seedDeadIncumbent({ source02Comment: false });
    const result = await startPackReview({ ...f.input, claimMode: 'acquire' });
    expect(result).toMatchObject({
      ok: false, runId: f.runId, reason: 'gpt_original_invocation_recovery_required',
      coverage: { kind: 'partial', completedSourceCount: 2, cardinality: 3 },
    });
    expect(String(result.nextAction)).toContain('source-02');
    expect(String(result.nextAction)).toContain(originalSource02);
    expect(f.launches.map(({ slotId }) => slotId)).toEqual(['source-03']);
    expect(f.launches[0]!.timeMs - Date.parse('2026-10-12T00:00:30.000Z')).toBeGreaterThanOrEqual(30_000);
    const stored = getPackReviewRun(f.runId, f.options)!;
    expect(stored.reviewRound?.sourceSlots[1]).toMatchObject({
      lifecycle: 'invocation_started', invocationId: originalSource02, attemptOrdinal: 1,
    });
    expect(stored.reviewRound?.sourceSlots[1]?.terminalResult).toBeUndefined();
    expect(stored.reviewRound?.sourceSlots[1]?.attemptHistory).toBeUndefined();
    expect(stored.reviewRound?.sourceSlots[2]).toMatchObject({
      lifecycle: 'terminal', terminalClass: 'complete_clean',
      invocationId: f.launches[0]!.invocationId, attemptOrdinal: 1,
    });
    expect(stored.reviewRound?.settledSourceCount).toBeUndefined();
    expect(stored.reviewVerdict).toBeUndefined();
    expect(f.statusStates).not.toContain('error');
    expect(f.statusStates).not.toContain('success');
  });

  it('returns a true pending 2/3 when the started predecessor has exactly one matching send', async () => {
    const f = await seedDeadIncumbent({ source02Comment: false });
    const result = await startPackReview({
      ...f.input, claimMode: 'acquire',
      fixtureGptAdmissionReadObservation: () => source02Observation('sent_unharvested'),
    });
    expect(result).toMatchObject({
      ok: false, runId: f.runId, reason: 'gpt_original_invocation_recovery_required',
      coverage: { kind: 'partial', completedSourceCount: 2, cardinality: 3 },
    });
    expect(f.launches.map((launch) => launch.slotId)).toEqual(['source-03']);
    expect(String(result.nextAction)).toContain(originalSource02);
    const stored = getPackReviewRun(f.runId, f.options)!;
    expect(stored.reviewRound?.sourceSlots[1]).toMatchObject({
      lifecycle: 'invocation_started', invocationId: originalSource02, attemptOrdinal: 1,
    });
    expect(stored.reviewRound?.settledSourceCount).toBeUndefined();
    expect(stored.reviewVerdict).toBeUndefined();
    expect(f.statusStates).not.toContain('error');
    expect(f.statusStates).not.toContain('success');
  });

  it('rejects a real preacquired claim bound to a different PR head', async () => {
    const f = await seedDeadIncumbent();
    const foreign = acquireReviewStartClaim({
      projectId, prNumber, headSha: HEAD_B,
      surface: 'fixture-foreign-preacquired', startReason: 'fixture-restart', reviewRuns: [],
    });
    expect(foreign.acquired, JSON.stringify(foreign)).toBe(true);
    const result = await startPackReview({ ...f.input, claimMode: 'preacquired', preacquiredClaim: foreign });
    expect(result).toMatchObject({
      ok: false, created: false, runId: f.runId, reason: 'gpt_preacquired_claim_not_owned',
    });
    expect(getPackReviewRun(f.runId, f.options)?.runnerPid).toBe(oldPid);
    expect(getPackReviewRun(f.runId, f.options)?.reviewRound?.sourceSlots[2]?.lifecycle).toBe('planned');
    expect(f.launches).toEqual([]);
    expect(f.statusStates).not.toContain('success');
    expect(listPackReviewRuns(f.options)).toHaveLength(1);
  });

  describe('Issue #2870 terminal failed no-verdict history', () => {
    const zeroFailure = 'gpt_source_non_complete:after_grace_zero_usable:0/3';
    const partialFailure = 'gpt_sources_incomplete_after_grace:1/3';

    // Failed 0/N: the seeded run is rewritten on disk so every source slot is
    // planned again and no source comment exists (terminal slot evidence
    // cannot be overwritten through the incumbent store API).
    async function seedFailedZero() {
      const f = await seedDeadIncumbent({ source02Comment: false });
      const recordPath = path.join(f.options.storeRoot, 'runs', `${f.runId}.json`);
      const record = JSON.parse(readFileSync(recordPath, 'utf8')) as PackReviewRunRecord;
      record.reviewRound!.sourceSlots = record.reviewRound!.sourceSlots.map(({ slotId, ordinal }) => ({
        slotId, ordinal, lifecycle: 'planned' as const,
      }));
      record.status = 'failed';
      record.latestRunStatus = 'failed';
      record.failureReason = zeroFailure;
      record.completedAtUtc = restartAt;
      writeFileSync(recordPath, JSON.stringify(record));
      f.comments.length = 0;
      return f;
    }

    // Failed 1/N: source-01 is published and credentialed; the rest is missing.
    async function seedFailedPartial() {
      const f = await seedDeadIncumbent({ source02Comment: false });
      updatePackReviewRun(f.runId, {
        status: 'failed', latestRunStatus: 'failed',
        failureReason: partialFailure, completedAtUtc: restartAt, runnerPid: oldPid,
      }, f.options);
      return f;
    }

    const oldInvocations = [originalSource01, originalSource02, originalSource03];

    it('(a) failed 0/N: start creates a new run ID and leaves the old run unchanged', async () => {
      const f = await seedFailedZero();
      const before = structuredClone(getPackReviewRun(f.runId, f.options)!);
      const result = await startFresh(f);
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, created: true });
      expect(String(result.runId)).not.toBe(f.runId);
      expect(listPackReviewRuns(f.options)).toHaveLength(2);
      const after = getPackReviewRun(f.runId, f.options)!;
      expect(after).toMatchObject({ status: 'failed', failureReason: zeroFailure });
      expect(after.reviewVerdict).toBeUndefined();
      expect(after.reviewRound).toEqual(before.reviewRound);
      expect(f.launches.length).toBeGreaterThan(0);
      for (const launch of f.launches) expect(oldInvocations).not.toContain(launch.invocationId);
      expect(getPackReviewRun(String(result.runId), f.options)?.reviewVerdict).toBe('clean');
    });

    it('(b) failed 1/N with a published source-01 comment: new run ID, old run and comment unchanged', async () => {
      const f = await seedFailedPartial();
      const publishedSource01 = structuredClone(f.comments[0]!);
      const before = structuredClone(getPackReviewRun(f.runId, f.options)!);
      expect(before.reviewRound!.sourceSlots[0]).toMatchObject({ terminalClass: 'complete_clean' });
      const result = await startFresh(f);
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, created: true });
      expect(String(result.runId)).not.toBe(f.runId);
      expect(listPackReviewRuns(f.options)).toHaveLength(2);
      const after = getPackReviewRun(f.runId, f.options)!;
      expect(after).toMatchObject({ status: 'failed', failureReason: partialFailure });
      expect(after.reviewVerdict).toBeUndefined();
      expect(after.reviewRound!.sourceSlots[0]).toEqual(before.reviewRound!.sourceSlots[0]);
      expect(f.comments[0]).toEqual(publishedSource01);
      // Neither the old source-01 nor the missing sources are retried on the old run.
      for (const launch of f.launches) expect(oldInvocations).not.toContain(launch.invocationId);
      expect(getPackReviewRun(String(result.runId), f.options)?.reviewVerdict).toBe('clean');
    });

    it('(c) an active run with a live non-stale owner still blocks and no new run is created', async () => {
      const f = await seedDeadIncumbent({ source02Comment: false });
      updatePackReviewRun(f.runId, { runnerPid: process.pid }, f.options);
      const result = await startFresh(f);
      expect(result.created).not.toBe(true);
      expect(result.ok).not.toBe(true);
      expect(result.runnerReason ?? result.reason).toBe('gpt_incumbent_owner_not_dead');
      expect(listPackReviewRuns(f.options)).toHaveLength(1);
      expect(f.launches).toEqual([]);
      expect(getPackReviewRun(f.runId, f.options)).toMatchObject({ status: 'preparing' });
    });

    it('(d) a persisted valid verdict on the same round blocks another fresh run', async () => {
      const f = await seedFailedPartial();
      const first = await startFresh(f);
      expect(first, JSON.stringify(first)).toMatchObject({ ok: true, created: true });
      expect(getPackReviewRun(String(first.runId), f.options)?.reviewVerdict).toBe('clean');
      const launchesAfterFirst = f.launches.length;
      const second = await startFresh(f);
      expect(second.created).not.toBe(true);
      expect(listPackReviewRuns(f.options)).toHaveLength(2);
      expect(f.launches).toHaveLength(launchesAfterFirst);
      expect(getPackReviewRun(f.runId, f.options)).toMatchObject({ status: 'failed' });
    });

    it('(e) a failed run for a different head SHA is not history for the head being started', async () => {
      const f = await seedFailedPartial();
      const before = structuredClone(getPackReviewRun(f.runId, f.options)!);
      const result = await startFresh(f, {
        headSha: HEAD_B, fixtureCurrentPrHeadSha: HEAD_B, fixturePostReviewHeadSha: HEAD_B,
      });
      // The HEAD_A failed run is never reused, resumed or treated as the
      // fresh-round predecessor of HEAD_B; any run this start creates is HEAD_B's.
      expect(result, JSON.stringify(result)).toMatchObject({ ok: true, created: true, headSha: HEAD_B });
      expect(result.runId).not.toBe(f.runId);
      for (const run of listPackReviewRuns(f.options)) {
        if (run.id !== f.runId) expect(run.targetSha).toBe(HEAD_B);
      }
      for (const launch of f.launches) expect(oldInvocations).not.toContain(launch.invocationId);
      const after = getPackReviewRun(f.runId, f.options)!;
      expect(after).toMatchObject({ status: 'failed', targetSha: HEAD_A, failureReason: partialFailure });
      expect(after.reviewRound).toEqual(before.reviewRound);
    });

    it('(f) reconcile of a failed 0/N run returns the fresh-review command, never a reconcile loop', async () => {
      const f = await seedFailedZero();
      const reconcileInput: Parameters<typeof reconcileStalePackReviewRuns>[0] = {
        ...f.options, prNumber, sourceRepoRoot: repoRoot, repoSlug: repository,
        fixtureCurrentPrHeadSha: HEAD_A,
        fixtureGptSourceCommentTransport: f.sourceTransport,
        fixtureRequiredStatusWriter: async () => {},
      };
      for (const attempt of [1, 2]) {
        const output = await reconcileStalePackReviewRuns(reconcileInput);
        const row = output.results.find((item) => item.runId === f.runId && typeof item.nextAction === 'string');
        expect(row, 'attempt ' + attempt + ' ' + JSON.stringify(output.results)).toBeDefined();
        const action = String(row!.nextAction);
        expect(action).toContain('pack-gpt-review');
        expect(action).not.toContain('pack-review-runner.ts reconcile');
        expect(action).toMatch(/^(start the fresh review run now: |after the shared account cooldown expires at )/);
        if (attempt === 2) expect(row!.reason).toBe('status_already_reconciled');
      }
      expect(getPackReviewRun(f.runId, f.options)).toMatchObject({ status: 'failed', failureReason: zeroFailure });
    });
  });
});

describe('Issue #2537 GPT delayed no-judgment error cannot restore cap-one success', () => {
  it('restores and independently observes pending when the same-run verdict supersedes an error', async () => {
    const storeRoot = tempRoot('opk-2537-gpt-error-race-');
    historicalGptCycle(storeRoot, 253770, 'T2');
    harnessEnv(storeRoot, path.join(storeRoot, 'review.json'));
    process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/fixture/project';
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;
    const prNumber = 253770;
    const opts = { projectId: 'orchestrator-pack', storeRoot };
    const slots: Record<string, Array<{ stdout: string; exitCode: number }>> = {};
    const writes: string[] = [];
    let currentStatus: string | undefined;
    let raced = false;
    const input = {
      ...opts, sourceRepoRoot: repoRoot, prNumber, headSha: HEAD_A,
      tier: 'T2' as const, claimMode: 'preacquired' as const,
      fixtureCurrentPrHeadSha: HEAD_A, fixturePostReviewHeadSha: HEAD_A,
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack', fixturePrState: 'OPEN',
      fixturePrBody: `Closes #${prNumber}`,
      fixtureIssueNumber: prNumber,
      fixtureIssueTitle: '[T2] Original linked Issue',
      fixtureIssueBody: ['```complexity-tier', 'tier: T2', '```'].join('\n'),
      fixtureReviewBySourceSlot: slots,
      fixtureAfterGptInvocationBound: ({ slotId, invocationId }: {slotId: string; invocationId: string}) => {
        slots[slotId] = [{ stdout: terminalTurnPayload({
          state: 'driver_error', cause: 'connect_over_cdp_failed', invocationId,
        }), exitCode: 1 }];
      },
      fixtureRequiredStatusReader: async (headSha: string) => {
        expect(headSha).toBe(HEAD_A);
        return currentStatus;
      },
      fixtureRequiredStatusWriter: async (request: {state: string}) => {
        currentStatus = request.state;
        writes.push(request.state);
        if (request.state !== 'error' || raced) return;
        raced = true;
        const run = listPackReviewRuns(opts)[0]!;
        const upgraded = reconcilePackReviewTier({
          prNumber, tier: 'T3', startedRunExists: true, options: { storeRoot },
        });
        expect(upgraded.cycle).toMatchObject({ frozenTier: 'T3', frozenCap: 2 });
        // A same-run verdict requires authenticated original source evidence;
        // otherwise the run store correctly rejects a synthetic clean verdict.
        updatePackReviewRun(run.id, {
          reviewRound: {
            ...run.reviewRound!,
            settledSourceCount: 2,
            sourceSlots: run.reviewRound!.sourceSlots.map((slot, index) => index < 2
              ? {
                  ...slot,
                  terminalClass: 'complete_clean',
                  terminalResult: {
                    schema: 'turn-result/v1', state: 'ok',
                    scope: 'invocation', cause: 'completed_page_only',
                    invocation_id: slot.invocationId, send_count: 1,
                    source_comment_authority: 'credentialed_github',
                    source_comment_receipt: { id: 253770 + index },
                  },
                  payload: { verdict: 'clean' as const, findingCount: 0, findings: [] },
                }
              : slot),
          },
        }, opts);
        const now = '2026-10-13T00:00:00.000Z';
        setPackReviewRunTerminal(run.id, 'up_to_date', {
          reviewVerdict: 'clean', findingCount: 0, findings: [],
          journalOutcome: {
            state: 'persisted', reason: 'credentialed_verdict',
            recordedAtUtc: now, idempotencyKey: `verdict:${run.id}:${HEAD_A}`,
            attempts: 1,
          },
        }, opts);
        commitPackReviewTerminal({
          prNumber, expectedTransitionSeq: upgraded.transitionSeq,
          terminal: {
            schemaVersion: 1, terminalContractVersion: 2, terminalSource: 'normal',
            runId: run.id, targetSha: HEAD_A, reviewVerdict: 'clean',
            findingCount: 0, findingsDigest: 'fixture-2537-credentialed-verdict',
            automaticBudgetDisposition: 'consume', logicalRoundOrdinal: 1,
          },
          status: 'clean', findingCount: 0, options: { storeRoot },
        });
      },
    };
    await startPackReview(input);
    expect(raced).toBe(true);
    expect(writes.at(-1)).toBe('pending');
    expect(writes).not.toEqual(expect.arrayContaining(['success']));
    const authority = readPackReviewAuthority(prNumber, { storeRoot })!;
    expect(authority.cycle).toMatchObject({
      frozenTier: 'T3', frozenCap: 2, consumedRoundOrdinals: [1],
    });
    expect(authority.cycle?.reviewStageComplete).not.toBe(true);
    const historical = listPackReviewRuns(opts)[0]!;
    expect(historical).toMatchObject({ logicalRoundCap: 1, logicalRoundOrdinal: 1 });
  });
});

describe('Issue #2719 CLI and manager interpretation of primary and secondary results', () => {
  const head = 'c'.repeat(40);
  const settled = {
    ok: true, created: false, reused: true, reason: 'final_cap_descendant_settled',
    statusPublished: true, publicationVerified: true, prNumber: 2719, issueNumber: 2700,
    headSha: head, publicationHeadSha: head, requiredStatusState: 'success', httpStatus: 200,
  };
  const reviewContext = {
    repository: 'chetwerikoff/orchestrator-pack', issueNumber: 2700, sourceRevision: 'r03',
    phase: 'review' as const, prNumber: 2719, headSha: head,
    productionArgv: ['node', '--experimental-strip-types', 'scripts/pack-gpt-review.ts', '--pr-number', '2719'],
  };
  async function run(result: Record<string, unknown>) {
    return runPackGptReviewCommand({ prNumber: 2719 }, {
      env: {}, stderr: { write: () => undefined }, startReview: async () => result as never,
    });
  }

  it.each([
    ['released', { claimRelease: { ok: true, outcome: 'released_for_retry' } }],
    ['lost', { claimRelease: { ok: false, outcome: null, reason: 'lost_ownership' } }],
    ['throwing', { claimRelease: { ok: false, outcome: null, reason: 'claim_release_threw:EIO' } }],
    ['notification failed', { ownerNotification: { state: 'notification_unbound' } }],
  ] as const)('settles the verified H2 stage with %s secondary diagnostics', async (_label, secondary) => {
    const execution = await run({ ...settled, ...secondary });
    expect(execution).toMatchObject({ exitCode: 0, result: {
      ...secondary, ok: true, reason: 'final_cap_descendant_settled', schema: PACK_GPT_REVIEW_RESULT_SCHEMA,
    } });
    expect(classifyExecuteIssueManagerRecord(execution.result, reviewContext))
      .toMatchObject({ exitCode: 0, result: { cause: 'execute_review_runner_completed' } });
  });

  it.each([
    ['missing status', { requiredStatusState: undefined }],
    ['pending status', { requiredStatusState: 'pending' }],
    ['wrong publication head', { publicationHeadSha: 'd'.repeat(40) }],
    ['unverified publication', { publicationVerified: false }],
    ['primary refusal', { ok: false, httpStatus: 409, reason: 'head drifted after claim' }],
  ] as const)('keeps %s nonzero despite a released claim', async (_label, row) => {
    const execution = await run({ ...settled, claimRelease: { ok: true, outcome: 'released_for_retry' }, ...row });
    expect(execution.exitCode).toBe(1);
    expect(execution.result).toMatchObject({
      ok: false, schema: PACK_GPT_REVIEW_RESULT_SCHEMA, claimRelease: { ok: true, outcome: 'released_for_retry' },
    });
    if (row.ok === false) {
      expect(execution.result).toMatchObject({
        reason: 'head drifted after claim', runnerReason: 'head drifted after claim', httpStatus: 409,
      });
    }
    expect(classifyExecuteIssueManagerRecord(execution.result, reviewContext).exitCode).not.toBe(0);
  });

  it('gives a foreign schema or untrusted phase no review authority', () => {
    const contractDefect = { exitCode: 5, result: { cause: 'producer_contract_defect', nextAction: { kind: 'fresh-execution-invocation', producer: 'execute-issue-manager-boundary', resend_allowed: false } } };
    for (const schema of ['flow-manager-long-running-child-terminal/v1', 'foreign-review-result/v1']) {
      expect(classifyExecuteIssueManagerRecord({ ...settled, schema }, reviewContext)).toMatchObject(contractDefect);
    }
    expect(classifyExecuteIssueManagerRecord(settled, { ...reviewContext, phase: 'smoke' })).toMatchObject(contractDefect);
    expect(classifyExecuteIssueManagerRecord(settled, {
      ...reviewContext, productionArgv: ['node', 'scripts/foreign-reviewer.ts', '--pr-number', '2719'],
    })).toMatchObject(contractDefect);
    // Genuine legacy schema-less and current schema-tagged records stay accepted.
    for (const record of [settled, { ...settled, schema: PACK_GPT_REVIEW_RESULT_SCHEMA }]) {
      expect(classifyExecuteIssueManagerRecord(record, reviewContext)).toMatchObject({ exitCode: 0 });
    }
  });
});


describe('Issue #2796 plain source union and Issue #2892 Opus arbiter', () => {
  async function settled(options: {
    clean?: boolean; advisoryOnly?: boolean; t3Blockers?: boolean; arbiterSentinel?: boolean;
    arbiterCommand?: (storeRoot: string) => string; arbiterTimeoutMs?: number;
  } = {}) {
    const storeRoot = tempRoot('opk-2796-union-');
    const capture = path.join(storeRoot, 'github-review.json');
    harnessEnv(storeRoot, capture);
    selectProjectCard(storeRoot);
    process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/fixture/project';
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;
    process.env.HOME = storeRoot;
    const bin = path.join(storeRoot, 'bin');
    mkdirSync(bin);
    const invoked = path.join(storeRoot, 'unexpected-claude-invocation');
    const sentinel = path.join(bin, 'claude');
    writeFileSync(sentinel, '#!/bin/sh\nprintf invoked > "' + invoked + '"\nexit 99\n');
    chmodSync(sentinel, 0o755);
    process.env.PATH = bin + path.delimiter + (process.env.PATH ?? '');
    const statuses: string[] = [];
    const notifications: string[] = [];
    const fence = String.fromCharCode(96).repeat(3);
    const tier = options.clean || options.advisoryOnly || options.t3Blockers ? 'T3' : 'T2';
    const blocker = {
      type: 'quality', code: 'quality:duplicate', severity: 'blocking',
      path: 'scripts/pack-review-runner.ts', summary: 'Original duplicate blocker',
      details: 'Original blocking explanation and location must reach the fixer.',
      source: 'gpt-browser',
    };
    const advisory = {
      type: 'quality', code: 'quality:cosmetic', severity: 'non-blocking',
      path: 'scripts/lib/pack-review-delivery.ts', summary: 'Original cosmetic advisory',
      details: 'Original advisory detail must remain visible.', source: 'gpt-browser',
    };
    const sourcePayload = (invocationId: string, findings: unknown[]) =>
      terminalTurnPayload({ state: 'ok', cause: 'completed_page_only', sendCount: 1, invocationId })
      + '\n' + JSON.stringify({ verdict: 'findings', findingCount: findings.length, findings });
    historicalGptCycle(storeRoot, 2796, tier);
    const output = await startPackReview({
      projectId: 'orchestrator-pack', storeRoot,
      sourceRepoRoot: repoRoot, prNumber: 2796, headSha: HEAD_A,
      fixtureCurrentPrHeadSha: HEAD_A, fixturePrState: 'OPEN',
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
      fixturePostReviewHeadSha: HEAD_A,
      fixtureIssueTitle: '[' + tier + '] Synthetic plain source union',
      fixtureIssueBody: fence + 'complexity-tier\ntier: ' + tier + '\n' + fence,
      fixtureIssueNumber: 2796, claimMode: 'preacquired',
      ...(options.arbiterSentinel || options.arbiterCommand ? {
        fixtureArbiterCommand: options.arbiterCommand ? options.arbiterCommand(storeRoot) : sentinel,
        fixtureArbiterTimeoutMs: options.arbiterTimeoutMs,
      } : {}),
      fixtureReviewBySourceSlot: options.clean ? {
        'source-01': [{ stdout: successfulCleanReviewPayload('inv-source-01') }],
        'source-02': [{ stdout: successfulCleanReviewPayload('inv-source-02') }],
        'source-03': [{ stdout: successfulCleanReviewPayload('inv-source-03') }],
      } : options.t3Blockers ? {
        'source-01': [{ stdout: sourcePayload('inv-duplicate-01', [blocker]) }],
        'source-02': [{ stdout: sourcePayload('inv-duplicate-02', [blocker, advisory]) }],
        'source-03': [{ stdout: successfulCleanReviewPayload('inv-source-03') }],
      } : options.advisoryOnly ? {
        'source-01': [{ stdout: findingsPayload('advice-01', 'warning') }],
        'source-02': [{ stdout: findingsPayload('advice-02', 'info') }],
        'source-03': [{ stdout: successfulCleanReviewPayload('inv-source-03') }],
      } : {
        'source-01': [{ stdout: sourcePayload('inv-duplicate-01', [blocker]) }],
        'source-02': [{ stdout: sourcePayload('inv-duplicate-02', [blocker, advisory]) }],
      },
      fixtureRequiredStatusWriter: async (request) => { statuses.push(request.state); },
      fixtureWorkerNotifier: async (request) => {
        notifications.push(request.message);
        return { state: 'delivered', reason: 'fixture' };
      },
    });
    const run = getPackReviewRun(String(output.runId),
      { projectId: 'orchestrator-pack', storeRoot });
    return { output, run, statuses, notifications, storeRoot, capture, invoked, blocker, advisory };
  }

  it('plain union after Opus removal', async () => {
    // The arbiter is attempted and fails (the sentinel exits 99): the review is the baseline union.
    const result = await settled({ arbiterSentinel: true });
    expect(result.output, JSON.stringify(result.output)).toMatchObject({ ok: true });
    expect(result.run?.reviewVerdict).toBe('findings');
    expect(result.run?.status).toBe('changes_requested');
    expect(result.run?.findings).toEqual([
      { ...result.blocker, sourceSlotId: 'source-01' },
      { ...result.blocker, sourceSlotId: 'source-02' },
      { ...result.advisory, sourceSlotId: 'source-02' },
    ]);
    expect(result.run?.findingCount).toBe(3);
    const posted = (JSON.parse(readFileSync(result.capture, 'utf8')) as { body: string }).body;
    expect((posted.match(/### quality:duplicate/g) ?? [])).toHaveLength(2);
    const occurrences = posted.split('### ').slice(1);
    for (const [index, original] of [result.blocker, result.blocker, result.advisory].entries()) {
      const occurrence = occurrences[index]!;
      for (const field of [original.code, original.summary, original.path,
        original.details, original.severity]) expect(occurrence).toContain(field);
    }
    const sourceLine = (id: string) => 'Source slot: ' + String.fromCharCode(96) + id + String.fromCharCode(96);
    const first = posted.indexOf(sourceLine('source-01'));
    const second = posted.indexOf(sourceLine('source-02'));
    const third = posted.lastIndexOf(sourceLine('source-02'));
    expect(first).toBeGreaterThanOrEqual(0);
    expect(second).toBeGreaterThan(first);
    expect(third).toBeGreaterThan(second);
    expect(posted).toContain('Severity: ' + String.fromCharCode(96) + 'blocking' + String.fromCharCode(96));
    expect(posted).toContain('Severity: ' + String.fromCharCode(96) + 'non-blocking' + String.fromCharCode(96));
    expect(posted).not.toMatch(/FIX_NOW fixer packet|ORIGINAL_BLOCKER|effective-finding groups/);
    expect(result.statuses.at(-1)).toBe('failure');
    expect(result.notifications).toEqual([[
      'Pack review completed for PR #2796.',
      'Run: ' + result.run!.id, 'Head: ' + HEAD_A,
      'Verdict: findings', 'Findings: 3', 'Pack-review status: failure',
    ].join('\n')]);
    expect(existsSync(result.invoked)).toBe(true);
    expect(existsSync(path.join(result.storeRoot,'.local','state',
      'orchestrator-session','orchestrator-pack',['review','todo.md'].join('-')))).toBe(false);
    expect(existsSync(path.join(result.storeRoot,'.local','state',
      'orchestrator-session','orchestrator-pack','known-not-fixing.md'))).toBe(false);
  });

  it('legacy triage record ignored', async () => {
    for (const advisoryOnly of [false, true]) {
      const result = await settled({ advisoryOnly });
      expect(result.output).toMatchObject({ ok: true });
      const run = result.run!;
      const record = path.join(result.storeRoot, 'runs', run.id + '.json');
      const original = JSON.parse(readFileSync(record, 'utf8')) as Record<string, unknown>;
      const identity = {
        runId: run.id, targetSha: run.targetSha, cycleId: run.reviewCycleId,
        roundOrdinal: run.logicalRoundOrdinal,
        issueDigest: run.reviewRound!.boundIssueSnapshotDigest,
        rawFindingsDigest: createHash('sha256').update(JSON.stringify(run.findings)).digest('hex'),
      };
      const members = advisoryOnly ? ['source-01:0'] : ['source-01:0', 'source-02:0'];
      const group = (keys: string[], decision: string) => ({
        groupId: 'g-' + createHash('sha256').update(JSON.stringify([
          run.id, run.targetSha, keys,
        ])).digest('hex').slice(0, 20),
        members: keys, slotIds: [...new Set(keys.map((key) => key.split(':')[0]))],
        decision, reason: 'Original source judgment retained', code: 'UNSPECIFIED',
      });
      const variants = [
        {
          gptTriage: { schema: 'pack-review-gpt-triage/v1', ...identity,
            groups: [group(members, advisoryOnly ? 'DEFER' : 'FIX_NOW'),
              group([advisoryOnly ? 'source-02:0' : 'source-02:1'], 'DEFER')]
              .sort((a, b) => a.groupId.localeCompare(b.groupId)) },
          gptTriageAttempt: { schema: 'pack-review-gpt-triage-attempt/v1', ...identity,
            attemptedAtUtc: run.createdAt },
        },
        { gptTriage: 'malformed', gptTriageAttempt: null },
        { gptTriage: { partial: true }, gptTriageAttempt: {} },
      ];
      const source = await credentialFixtureCompleteSources({
        id: run.id, targetSha: run.targetSha, reviewRound: run.reviewRound!,
      }, 2796, JSON.stringify({ findings: [{
        type: 'quality', code: 'quality:legacy', path: 'scripts/pack-review-runner.ts',
        severity: advisoryOnly ? 'non-blocking' : 'blocking',
        summary: 'Original legacy finding', source: 'gpt-browser',
      }] }));
      const recoveredFindings = source.reviewRound.sourceSlots.flatMap((slot) =>
        (slot.payload as { findings: Record<string, unknown>[] }).findings.map((finding) =>
          ({ ...finding, sourceSlotId: slot.slotId })));
      const tier = advisoryOnly ? 'T3' : 'T2';
      const issueBody = '```complexity-tier\ntier: ' + tier + '\n```';
      const reconcile = (reviews: GithubReviewSummary[]) => reconcileStalePackReviewRuns({
        projectId: 'orchestrator-pack', storeRoot: result.storeRoot,
        sourceRepoRoot: repoRoot, repoSlug: 'chetwerikoff/orchestrator-pack',
        prNumber: 2796, immediate: true, fixtureCurrentPrHeadSha: HEAD_A,
        fixtureGptSourceCommentTransport: source.transport,
        fixtureGithubReviewTransport: {
          resolveActorLogin: async () => 'fixture-pack-reviewer',
          listReviews: async () => reviews,
          postReview: async ({ body, commitId }) => {
            const review = { id: 2796100, body, commitId, state: 'COMMENTED',
              userLogin: 'fixture-pack-reviewer', submittedAt: new Date().toISOString(),
              url: 'https://example.test/reviews/2796100' };
            reviews.push(review);
            return { id: review.id, url: review.url };
          },
          dismissReview: async () => {},
        },
        fixtureRequiredStatusWriter: async (request) => { result.statuses.push(request.state); },
        fixtureWorkerNotifier: async (request) => {
          result.notifications.push(request.message);
          return { state: 'delivered' as const, reason: 'fixture' };
        },
        fixtureIssueTitle: '[' + tier + '] Synthetic plain source union', fixtureIssueBody: issueBody,
        fixtureIssueNumber: 2796, fixtureBoundIssueSnapshotBytes: issueBody,
      });
      for (const extra of variants) {
        // Reading and reconciling fully delivered history must not migrate it.
        writeFileSync(record, JSON.stringify({ ...original, ...extra }) + '\n');
        const previous = readFileSync(record, 'utf8');
        const loaded = getPackReviewRun(run.id,
          { projectId: 'orchestrator-pack', storeRoot: result.storeRoot });
        expect(loaded?.findings).toEqual(run.findings);
        await reconcile([]);
        expect(readFileSync(record, 'utf8')).toBe(previous);

        // An interrupted source-settled run recovers through ordinary reconciliation,
        // while an ambiguous notification attempt remains send-once.
        const unjournaled = { ...original, ...extra, reviewRound: source.reviewRound,
          status: 'failed', failureReason: 'stale_head_before_terminal',
          findings: [], findingCount: 0, deliveryOutcomes: {
            workerNotification: { ...run.deliveryOutcomes.workerNotification, state: 'failed',
              reason: 'historical ambiguous notification attempt' },
          } };
        for (const key of ['reviewVerdict', 'journalOutcome', 'githubReviewReconciliation',
          'githubReviewId', 'githubReviewUrl']) delete (unjournaled as Record<string, unknown>)[key];
        writeFileSync(record, JSON.stringify(unjournaled) + '\n');
        const reviews: GithubReviewSummary[] = [];
        const recovered = await reconcile(reviews);
        expect(recovered.results, JSON.stringify(recovered)).toEqual(expect.arrayContaining([
          expect.objectContaining({ runId: run.id, recovered: true }),
        ]));
        const saved = getPackReviewRun(run.id,
          { projectId: 'orchestrator-pack', storeRoot: result.storeRoot })!;
        expect(saved.findings).toEqual(recoveredFindings);
        expect(saved.status).toBe(advisoryOnly ? 'commented' : 'changes_requested');
        expect(result.statuses.at(-1)).toBe(advisoryOnly ? 'pending' : 'failure');
        expect(reviews).toHaveLength(1);
        const delivered = readFileSync(record, 'utf8');
        await reconcile(reviews);
        expect(reviews).toHaveLength(1);
        expect(readFileSync(record, 'utf8')).toBe(delivered);
      }
      expect(result.notifications).toHaveLength(1);
      expect(existsSync(result.invoked)).toBe(false);
      expect(existsSync(path.join(result.storeRoot, '.local', 'state',
        'orchestrator-session', 'orchestrator-pack', ['review', 'todo.md'].join('-')))).toBe(false);
    }
  });


  // ---- Issue #2892 Opus arbiter -------------------------------------------------
  const ARBITER_FINDING = {
    title: 'Arbiter own blocker', body: 'Trigger, harm and cheapest reaction.',
    path: 'scripts/pack-review-runner.ts', severity: 'blocking',
  };
  const decisionsFor = (map: Record<string, 'fix' | 'not-fixing'>) => ({
    decisions: Object.entries(map).map(([key, decision]) => {
      const [slotId, index] = key.split(':');
      return { slotId, index: Number(index), decision, reason: 'Reason for ' + key + '.' };
    }),
  });
  function fakeClaude(root: string, spec: {
    turn1?: unknown; turn2?: unknown; exit?: number; sleep?: number;
  }): string {
    const dir = path.join(root, 'fake-claude');
    const log = path.join(dir, 'log');
    mkdirSync(log, { recursive: true });
    const raw = (value: unknown) => typeof value === 'string' ? value : JSON.stringify(value);
    writeFileSync(path.join(dir, 'turn1.txt'), raw(spec.turn1 ?? { findings: [] }));
    writeFileSync(path.join(dir, 'turn2.txt'), raw(spec.turn2 ?? { decisions: [] }));
    const script = path.join(dir, 'claude');
    writeFileSync(script, [
      '#!/bin/sh',
      'i=$(( $(ls "' + log + '" | grep -c "^args-") + 1 ))',
      'printf "%s\\n" "$@" > "' + log + '/args-$i"',
      'pwd -P > "' + log + '/cwd-$i"',
      'cat > "' + log + '/input-$i"',
      ...(spec.exit !== undefined ? ['exit ' + spec.exit] : []),
      ...(spec.sleep !== undefined ? ['exec sleep ' + spec.sleep] : []),
      'if [ "$i" = 1 ]; then cat "' + dir + '/turn1.txt"; else cat "' + dir + '/turn2.txt"; fi',
      '',
    ].join('\n'));
    chmodSync(script, 0o755);
    return script;
  }
  const calls = (root: string) => {
    const log = path.join(root, 'fake-claude', 'log');
    if (!existsSync(log)) return [];
    const count = readdirSync(log).filter((name) => name.startsWith('args-')).length;
    return Array.from({ length: count }, (_unused, index) => ({
      args: readFileSync(path.join(log, 'args-' + (index + 1)), 'utf8').split('\n').filter(Boolean),
      cwd: readFileSync(path.join(log, 'cwd-' + (index + 1)), 'utf8').trim(),
      input: readFileSync(path.join(log, 'input-' + (index + 1)), 'utf8'),
    }));
  };
  const knownNotFixing = (root: string) => path.join(root, '.local', 'state',
    'orchestrator-session', 'orchestrator-pack', 'known-not-fixing.md');

  it('arbiter applies decisions end to end', async () => {
    const result = await settled({
      arbiterCommand: (root) => fakeClaude(root, {
        turn1: { findings: [ARBITER_FINDING] },
        turn2: decisionsFor({ 'source-01:0': 'not-fixing', 'source-02:0': 'fix', 'source-02:1': 'fix' }),
      }),
    });
    expect(result.output, JSON.stringify(result.output)).toMatchObject({ ok: true });
    const run = result.run!;
    // Two turns of one session in the review worktree, read-only Opus.
    const made = calls(result.storeRoot);
    expect(made).toHaveLength(2);
    const [first, second] = made;
    expect(first!.args).toContain('--session-id');
    expect(second!.args).toContain('--resume');
    expect(first!.args[first!.args.indexOf('--session-id') + 1])
      .toBe(second!.args[second!.args.indexOf('--resume') + 1]);
    for (const call of made) {
      expect(call.args[call.args.indexOf('--model') + 1]).toBe('claude-opus-5-5');
      expect(call.args[call.args.indexOf('--tools') + 1]).toBe('Read,Grep,Glob');
      expect(call.cwd).toBe(path.join(realpathSync(path.dirname(run.reviewTargetRoot!)), path.basename(run.reviewTargetRoot!)));
    }
    expect(first!.input).not.toContain('Original duplicate blocker');
    expect(first!.input).toContain('Blocking is an economic decision');
    expect(first!.input).toContain('complexity-tier');
    expect(second!.input).toContain('Original duplicate blocker');
    // Persisted payload: GPT occurrences in source order, then the arbiter finding.
    expect(run.findings).toEqual([
      { ...result.blocker, sourceSlotId: 'source-01', severity: 'non-blocking', originalSeverity: 'blocking',
        arbiterDecision: 'not-fixing', arbiterReason: 'Reason for source-01:0.' },
      { ...result.blocker, sourceSlotId: 'source-02' },
      { ...result.advisory, sourceSlotId: 'source-02' },
      expect.objectContaining({ sourceSlotId: 'arbiter-01', severity: 'blocking', title: ARBITER_FINDING.title }),
    ]);
    expect(run.findingCount).toBe(4);
    expect(run.status).toBe('changes_requested');
    expect(result.statuses.at(-1)).toBe('failure');
    expect(arbiterOutstandingFindings(run.findings)).toHaveLength(3);
    // Verdict comment.
    const posted = (JSON.parse(readFileSync(result.capture, 'utf8')) as { body: string }).body;
    expect(posted).toContain('Source: Opus arbiter');
    expect(posted).toContain('## Not fixing');
    expect(posted.slice(posted.indexOf('## Not fixing'))).toContain('`source-01`: ');
    expect(posted.slice(posted.indexOf('## Not fixing'))).toContain('Reason for source-01:0.');
    expect(posted.slice(posted.indexOf('## Not fixing'))).not.toContain('source-02');
    // known-not-fixing.md: one line, idempotent, never review-todo.md.
    const lines = readFileSync(knownNotFixing(result.storeRoot), 'utf8').split('\n').filter(Boolean);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toMatch(new RegExp(
      '^\\d{4}-\\d{2}-\\d{2} \\| repo=chetwerikoff/orchestrator-pack \\| PR=#2796 \\| head=' + HEAD_A
      + ' \\| runId=' + run.id + ' slot=source-01:0 \\| title=[^|]+ \\| reason=Reason for source-01:0\\.$'));
    expect(appendPackReviewKnownNotFixing(run.id, { projectId: 'orchestrator-pack', storeRoot: result.storeRoot }))
      .toMatchObject({ appended: 0, skipped: 1 });
    expect(existsSync(path.join(path.dirname(knownNotFixing(result.storeRoot)), ['review', 'todo.md'].join('-')))).toBe(false);
    // The persisted record reloads and the arbiter result is stored once.
    expect(getPackReviewRun(run.id, { projectId: 'orchestrator-pack', storeRoot: result.storeRoot })?.gptArbiter)
      .toMatchObject({ schema: 'pack-review-gpt-arbiter/v1' });
  });

  it('arbiter starts a two-turn session for a zero-finding round', async () => {
    const result = await settled({
      clean: true,
      arbiterCommand: (root) => fakeClaude(root, { turn1: { findings: [] }, turn2: { decisions: [] } }),
    });
    expect(result.output).toMatchObject({ ok: true });
    expect(calls(result.storeRoot)).toHaveLength(2);
    expect(result.run?.findings).toEqual([]);
    expect(existsSync(knownNotFixing(result.storeRoot))).toBe(false);
  });

  it('arbiter downgrading every blocker leaves the round non-blocking', async () => {
    const t2 = await settled({
      arbiterCommand: (root) => fakeClaude(root, {
        turn2: decisionsFor({ 'source-01:0': 'not-fixing', 'source-02:0': 'not-fixing', 'source-02:1': 'fix' }),
      }),
    });
    expect(t2.output).toMatchObject({ ok: true });
    expect(t2.run?.findings.map((finding) => (finding as { severity: string }).severity))
      .toEqual(['non-blocking', 'non-blocking', 'non-blocking']);
    expect(t2.run?.status).toBe('commented');
    // The harness has no GitHub evidence for a success write, so assert the projection itself.
    expect(classifyPackReviewPayload({ verdict: 'findings', findingCount: 3, findings: t2.run!.findings }, t2.run!))
      .toMatchObject({ blocking: false, requiredStatus: 'success' });
    expect(readFileSync(knownNotFixing(t2.storeRoot), 'utf8').split('\n').filter(Boolean)).toHaveLength(2);

    const t3 = await settled({
      t3Blockers: true,
      arbiterCommand: (root) => fakeClaude(root, {
        turn2: decisionsFor({ 'source-01:0': 'not-fixing', 'source-02:0': 'not-fixing', 'source-02:1': 'fix' }),
      }),
    });
    expect(t3.output).toMatchObject({ ok: true });
    expect(t3.run?.status).toBe('commented');
    expect(t3.statuses.at(-1)).toBe('pending');
  });

  describe('arbiter fallback', () => {
    const decided = decisionsFor({ 'source-01:0': 'not-fixing', 'source-02:0': 'not-fixing', 'source-02:1': 'fix' });
    const normalize = (text: string, runId: string) => text.split(runId).join('<run>');
    it.each([
      ['binary absent', { command: (root: string) => path.join(root, 'no-such-claude') }],
      ['non-zero exit', { spec: { exit: 3 } }],
      ['timeout', { spec: { sleep: 20 }, timeoutMs: 600 }],
      ['unparseable output', { spec: { turn2: 'I will not answer in JSON' } }],
      ['a missing occurrence', { spec: { turn2: { decisions: decided.decisions.slice(1) } } }],
      ['an unknown occurrence', { spec: { turn2: { decisions: [...decided.decisions,
        { slotId: 'source-07', index: 0, decision: 'fix', reason: 'x' }] } } }],
      ['a duplicated occurrence', { spec: { turn2: { decisions: [...decided.decisions, decided.decisions[0]] } } }],
    ] as const)('yields the baseline result for %s', async (_label, variant) => {
      const baseline = await settled();
      const result = await settled({
        arbiterCommand: (root) => 'command' in variant
          ? variant.command(root)
          : fakeClaude(root, { turn1: { findings: [ARBITER_FINDING] }, ...variant.spec }),
        arbiterTimeoutMs: 'timeoutMs' in variant ? variant.timeoutMs : undefined,
      });
      const base = baseline.run!;
      const run = result.run!;
      expect(result.output).toMatchObject({ ok: true });
      expect(run.findings).toEqual(base.findings);
      expect(run.findingCount).toBe(base.findingCount);
      expect(run.reviewVerdict).toBe(base.reviewVerdict);
      expect(run.status).toBe(base.status);
      expect(run.gptArbiter).toBeUndefined();
      expect(result.statuses).toEqual(baseline.statuses);
      expect(result.notifications.map((text) => normalize(text, run.id)))
        .toEqual(baseline.notifications.map((text) => normalize(text, base.id)));
      const body = (file: string, id: string) => normalize((JSON.parse(readFileSync(file, 'utf8')) as { body: string }).body, id);
      expect(body(result.capture, run.id)).toBe(body(baseline.capture, base.id));
      expect(body(result.capture, run.id)).not.toContain('## Not fixing');
      expect(existsSync(knownNotFixing(result.storeRoot))).toBe(false);
    });
  });

  it.each([
    ['clean', { clean: true }, 'up_to_date'],
    ['advisory-only', { advisoryOnly: true }, 'commented'],
  ] as const)('T3 first %s round remains aggregate pending', async (_label, options, local) => {
    const result = await settled(options);
    expect(result.output).toMatchObject({ ok: true });
    expect(result.run?.status).toBe(local);
    expect(result.statuses.at(-1)).toBe('pending');
    expect(result.notifications[0]).toContain('Pack-review status: pending');
    expect(existsSync(result.invoked)).toBe(false);
  });

  it('tiered source coverage retains 1/2/3 slots and historical three-slot runs', () => {
    for (const [tier, cardinality] of [['T1',1], ['T2',2], ['T3',3]] as const) {
      expect(selectPackReviewGptSourceCardinality({
        reviewer:'gpt', tier, roundOrdinal:1,
        accountingVersion:PACK_REVIEW_TIERED_SOURCE_ACCOUNTING_VERSION,
      })).toBe(cardinality);
      expect(selectPackReviewGptSourceCardinality({
        reviewer:'gpt', tier, roundOrdinal:1,
        accountingVersion:PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      })).toBe(3);
    }
  });
});

describe('Issue #2761: legacy unversioned source-accounting recovery identity', () => {
  function roundWithSources(
    version: string,
    count: number,
    usable: number,
  ): PackReviewGptRoundRecord {
    return {
      schema: 'pack-review-gpt-round/v1', reviewer: 'gpt',
      tier: 'T2', accountingVersion: version, roundOrdinal: 1,
      cardinality: count, issueNumber: 2761,
      boundIssueSnapshotDigest: 'b'.repeat(64),
      sourceSlots: Array.from({ length: count }, (_, index) => ({
        slotId: 'source-' + String(index + 1).padStart(2, '0'),
        ordinal: index + 1,
        lifecycle: index < usable ? 'terminal' as const : 'planned' as const,
        ...(index < usable ? {
          terminalClass: 'complete_clean',
          terminalResult: { source_comment_authority: 'credentialed_github' },
          payload: { findings: [] },
        } : {}),
      })),
    };
  }
  it.each([0, 1])('preserves prelogical missing-run-version source identity for %i/3', (usable) => {
    const round = roundWithSources(PACK_REVIEW_DISTINCT_HEAD_CAP_MAP_VERSION, 3, usable);
    const run = { reviewRound: round, accountingVersion: undefined } as PackReviewRunRecord;
    expect(frozenSavedGptSourceIdentity(run)).toBe(true);
    expect(frozenSavedGptSourceIdentity({ ...run, reviewRound: {
      ...round, cardinality: 2, sourceSlots: round.sourceSlots.slice(0, 2),
    } })).toBe(false);
  });
  it('retains strict version equality for logical/tiered generations', () => {
    const oldLogical = roundWithSources(PACK_REVIEW_LOGICAL_CAP_MAP_VERSION, 3, 0);
    expect(frozenSavedGptSourceIdentity({
      reviewRound: oldLogical, accountingVersion: undefined,
    } as PackReviewRunRecord)).toBe(false);
    const tiered = roundWithSources(PACK_REVIEW_TIERED_SOURCE_ACCOUNTING_VERSION, 2, 1);
    expect(frozenSavedGptSourceIdentity({
      reviewRound: tiered, accountingVersion: undefined,
    } as PackReviewRunRecord)).toBe(false);
    expect(frozenSavedGptSourceIdentity({
      reviewRound: tiered, accountingVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
    } as PackReviewRunRecord)).toBe(false);
    expect(frozenSavedGptSourceIdentity({
      reviewRound: tiered, accountingVersion: PACK_REVIEW_TIERED_SOURCE_ACCOUNTING_VERSION,
    } as PackReviewRunRecord)).toBe(true);
  });
});


describe('Issue #2835 selected GPT final-cap F..T parser, prompt, protected source slots', () => {
  it('uses actual existing GPT run-store evidence to admit F and retain original source cardinality', () => {
    const storeRoot = tempRoot('pack-2835-gpt-input-');
    harnessEnv(storeRoot, path.join(storeRoot, 'capture.json'));
    const configHome = path.join(storeRoot, 'config');
    const cardDir = path.join(configHome, 'orchestrator-pack', 'projects');
    mkdirSync(cardDir, { recursive: true });
    writeFileSync(path.join(cardDir, 'orchestrator-pack.json'), JSON.stringify({
      projectId: 'orchestrator-pack', repository: 'chetwerikoff/orchestrator-pack',
      primaryRoot: repoRoot, defaultBranch: 'main',
      orcaWorkspacePattern: '^fixture$', orchestratorTitlePattern: '^fixture$',
      browserGpt: { projectUrl: 'https://example.invalid/pack' },
    }));
    process.env.XDG_CONFIG_HOME = configHome;
    process.env.OPK_PROJECT_ID = 'orchestrator-pack';
    process.env.PACK_REVIEW_PROJECT_ID = 'orchestrator-pack';
    process.env.PACK_REVIEW_RUN_STORE_ROOT = storeRoot;
    const opts = { projectId: 'orchestrator-pack', storeRoot };
    const prNumber = 2835;
    const digest = 'gpt-2835-reviewed-issue';
    const originalFinding = {
      type: 'quality', code: 'gpt:original-blocker', severity: 'blocking',
      path: 'scripts/pack-review-runner.ts', summary: 'H1 GPT blocker', source: 'gpt-browser',
    };
    const sourceSlots = Array.from({ length: 3 }, (_, index) => {
      const ordinal = index + 1;
      const invocationId = 'original-gpt-' + ordinal;
      const first = ordinal === 1;
      return {
        slotId: 'source-0' + ordinal, ordinal, lifecycle: 'terminal' as const,
        invocationId, attemptOrdinal: 1,
        terminalClass: first ? 'complete_findings' : 'complete_clean',
        terminalResult: {
          schema: 'turn-result/v1', state: 'ok', scope: 'invocation',
          cause: 'completed_page_only', invocation_id: invocationId, send_count: 1,
        },
        payload: first
          ? { verdict: 'findings', findingCount: 1, findings: [originalFinding] }
          : { verdict: 'clean', findingCount: 0, findings: [] },
      };
    });
    const originalRound: PackReviewGptRoundRecord = {
      schema: 'pack-review-gpt-round/v1',
      reviewer: 'gpt', tier: 'T1', roundOrdinal: 1, cardinality: 3,
      accountingVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      issueNumber: prNumber, boundIssueSnapshotDigest: digest,
      sourceSlots, settledSourceCount: 3,
    };
    let authority = initializePackReviewAuthority({
      prNumber, headSha: HEAD_A, tier: 'T1',
      capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      options: opts,
    });
    const original = createPackReviewRun({
      ...opts, prNumber, headSha: HEAD_A,
      trustedPackRoot: repoRoot, sourceRepoRoot: repoRoot,
      canonicalRepository: 'chetwerikoff/orchestrator-pack',
      reviewCycleId: authority.cycle!.cycleId,
      logicalRoundOrdinal: 1, logicalRoundCap: 1,
      accountingVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      automaticBudgetDisposition: 'consume',
      resolvedReviewer: 'gpt', reviewRound: originalRound,
      boundIssueSnapshotDigest: digest,
    }).run;
    const ordinaryFinding = { ...originalFinding, sourceSlotId: 'source-01' };
    setPackReviewRunTerminal(original.id, 'changes_requested', {
      reviewVerdict: 'findings', findingCount: 1,
      findings: [ordinaryFinding],
      journalOutcome: { state: 'persisted', reason: 'test H1', recordedAtUtc: new Date().toISOString(),
        idempotencyKey: 'verdict:' + original.id + ':' + HEAD_A, attempts: 1 },
    }, opts);
    authority = commitPackReviewTerminal({
      prNumber, expectedTransitionSeq: authority.transitionSeq,
      terminal: { schemaVersion: 1, terminalContractVersion: 2,
        terminalSource: 'normal', runId: original.id, targetSha: HEAD_A,
        logicalRoundOrdinal: 1, reviewVerdict: 'findings',
        findingCount: 1, findingsDigest: 'gpt-original-findings',
        automaticBudgetDisposition: 'consume' },
      status: 'changes_requested', findingCount: 1, options: opts,
    });
    authority = observePackReviewHead({
      prNumber, expectedTransitionSeq: authority.transitionSeq,
      headSha: HEAD_B, options: opts,
    });
    const selectedBaseRef = 'origin/main';
    const context = {
      originalRunId: original.id, cycleId: authority.cycle!.cycleId,
      repository: 'chetwerikoff/orchestrator-pack', prNumber,
      selectedBaseRef, fromSha: HEAD_A, toSha: HEAD_B,
      reviewer: 'gpt', sourceSlotIds: sourceSlots.map(slot => slot.slotId),
      issueDigest: digest, unresolved: [ordinaryFinding],
    };
    const contextDigest = createHash('sha256').update(stableJson(context)).digest('hex');
    const deltaRound: PackReviewGptRoundRecord = {
      ...originalRound, settledSourceCount: undefined,
      sourceSlots: sourceSlots.map(({ slotId, ordinal }) => ({
        slotId, ordinal, lifecycle: 'planned' as const,
      })),
    };
    const delta = createPackReviewRun({
      ...opts, prNumber, headSha: HEAD_B,
      trustedPackRoot: repoRoot, sourceRepoRoot: repoRoot,
      canonicalRepository: context.repository,
      surface: 'pack-review-runner', startReason: 'final-cap-delta',
      automaticBudgetDisposition: 'non_consuming_explicit',
      allowRunnerFinalCapDeltaStart: true,
      reviewCycleId: authority.cycle!.cycleId,
      resolvedReviewer: 'gpt', reviewRound: deltaRound,
      boundIssueSnapshotDigest: digest,
      finalCapDelta: {
        originalRunId: original.id, originalCycleId: authority.cycle!.cycleId,
        repository: context.repository, prNumber, selectedBaseRef,
        fromSha: HEAD_A, toSha: HEAD_B, reviewer: 'gpt',
        sourceSlotIds: context.sourceSlotIds,
        issueDigest: digest, contextDigest, priorFindings: [ordinaryFinding],
      },
    }).run;
    expect(getPackReviewRun(delta.id, opts)?.finalCapDelta?.sourceSlotIds).toHaveLength(3);
    // The real create -> parse -> readback path must not reject its own
    // GPT logical source version when the delta has no consuming ordinal.
    expect(getPackReviewRun(delta.id, opts)?.accountingVersion)
      .toBe(PACK_REVIEW_LOGICAL_CAP_MAP_VERSION);
    process.env.PACK_REVIEW_RUN_ID = delta.id;
    process.env.PACK_REVIEW_TARGET_HEAD_SHA = HEAD_B;
    process.env.PACK_REVIEWER = 'gpt';
    const selected = parseSelectedGptReviewArgs(['--base', HEAD_A, '--pr-number', String(prNumber)]);
    expect(selected.baseRef).toBe(HEAD_A);
    const scope = { hasScope: false, issueNumber: null, issueConstraints: null,
      declaredPaths: [], declaredGlobs: [], unverifiedIssueConstraints: false };
    const prompt = buildGptReviewPrompt({
      prUrl: 'https://github.com/chetwerikoff/orchestrator-pack/pull/' + prNumber,
      headSha: HEAD_B, scope,
    });
    expect(prompt).toContain('Authenticated final-cap delta review');
    expect(prompt).toContain(HEAD_A);
    expect(prompt).toContain(HEAD_B);
    expect(prompt).toContain('H1 GPT blocker');
    expect(prompt).toContain('F..T delta');
    expect(() => parseSelectedGptReviewArgs(['--base', 'f'.repeat(40)]))
      .toThrow(/does not match selected target base/);
    delete process.env.PACK_REVIEW_RUN_ID;
    expect(() => parseSelectedGptReviewArgs(['--base', HEAD_A]))
      .toThrow(/does not match selected target base/);
    expect(parseSelectedGptReviewArgs(['--base', 'origin/main']).baseRef).toBe('origin/main');
  });
});
