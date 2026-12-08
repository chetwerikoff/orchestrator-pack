import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isRetryablePackReviewZeroSendCollision,
  reconcileStalePackReviewRuns,
  startPackReview,
} from '../pack-review-runner.ts';
import { runExecuteIssueManagerBoundaryCli } from '../execute-issue-manager-boundary.ts';
import { initializePackReviewAuthority, PACK_REVIEW_LOGICAL_CAP_MAP_VERSION, readPackReviewAuthority } from '../pack-review-state.ts';
import {
  createPackReviewRun,
  getPackReviewRun,
  setPackReviewRunTerminal,
  updatePackReviewRun,
  type PackReviewGptRoundRecord,
} from './pack-review-run-store.ts';
import {
  formatPackGptSourceCommentEnvelope,
  type PackGptSourceIdentity,
} from './pack-gpt-source-comment-contract.ts';
import type {
  PackGptSourceCommentTransport,
  PackGptSourceGithubComment,
} from './pack-gpt-source-comment.ts';
import { buildGptReviewPrompt } from './pack-pr-review-contract.ts';
import { computeBoundIssueSnapshotHash } from './reverify-bound-issue-snapshot.ts';
import type {
  GithubReviewSummary,
  GithubReviewTransport,
} from './github-review-reconciliation.ts';

const REPO = 'chetwerikoff/orchestrator-pack';
const HEAD = 'a'.repeat(40);
const ISSUE_BODY = [
  '```complexity-tier',
  'tier: T1',
  'advisory-prior: T1',
  '```',
].join('\n');
const T3_ISSUE_BODY = ISSUE_BODY.replaceAll('T1', 'T3');
const originalEnv = { ...process.env };
const roots: string[] = [];

type PublishedSource = {
  identity: PackGptSourceIdentity;
  payload: string;
};

function tempRoot(): string {
  const root = mkdtempSync(join(tmpdir(), 'opk-1435-source-runner-'));
  roots.push(root);
  return root;
}

function sentTerminal(invocationId = 'ffffffff-ffff-4fff-8fff-ffffffffffff'): string {
  return JSON.stringify({
    schema: 'turn-result/v1',
    state: 'ok',
    scope: 'none',
    cause: 'completed_page_only',
    invocation_id: invocationId,
    send_count: 1,
  });
}

function zeroSendTerminal(invocationId: string): string {
  return JSON.stringify({
    schema: 'turn-result/v1',
    state: 'profile_busy',
    scope: 'profile',
    cause: 'profile_busy',
    invocation_id: invocationId,
    send_count: 0,
  });
}

function findingSourcePayload(code = 'GPT-1435'): string {
  return JSON.stringify({
    findings: [{
      type: 'quality',
      code,
      severity: 'blocking',
      path: 'scripts/pack-review-runner.ts',
      summary: 'fixture blocking finding',
      source: 'gpt-browser',
    }],
  });
}

function sourceComment(publication: PublishedSource, id: number): PackGptSourceGithubComment {
  const timestamp = '2026-08-17T00:00:00Z';
  return {
    id,
    body: formatPackGptSourceCommentEnvelope(publication.identity, publication.payload),
    url: `https://github.com/${REPO}/pull/${publication.identity.prNumber}#issuecomment-${id}`,
    issueUrl: `https://api.github.com/repos/${REPO}/issues/${publication.identity.prNumber}`,
    actorLogin: 'browser-gpt-bot',
    createdAt: timestamp,
    updatedAt: timestamp,
  };
}

function dynamicTransport(
  publications: Map<string, PublishedSource>,
  counters?: { listCalls: number },
): PackGptSourceCommentTransport {
  const census = (): PackGptSourceGithubComment[] => [...publications.values()].map((publication, index) => (
    sourceComment(publication, 5000 + index)
  ));
  return {
    resolveActorLogin: async () => 'browser-gpt-bot',
    listComments: async () => {
      if (counters) counters.listCalls += 1;
      return census();
    },
    getComment: async (id) => {
      const selected = census().find((row) => row.id === id);
      if (!selected) throw new Error(`fixture comment ${String(id)} missing`);
      return selected;
    },
  };
}

function finalReviewTransport(counters: { posts: number }): GithubReviewTransport {
  const reviews: GithubReviewSummary[] = [];
  return {
    resolveActorLogin: async () => 'pack-runner-bot',
    listReviews: async () => [...reviews],
    postReview: async ({ body, commitId }) => {
      counters.posts += 1;
      const id = 9000 + counters.posts;
      const url = `https://github.com/${REPO}/pull/1436#pullrequestreview-${id}`;
      reviews.push({
        id,
        state: 'COMMENTED',
        userLogin: 'pack-runner-bot',
        submittedAt: new Date().toISOString(),
        body,
        commitId,
        url,
      });
      return { id, url };
    },
    dismissReview: async () => {},
  };
}

function baseStart(storeRoot: string, transport: PackGptSourceCommentTransport) {
  return {
    projectId: 'orchestrator-pack',
    storeRoot,
    sourceRepoRoot: process.cwd(),
    prNumber: 1436,
    headSha: HEAD,
    tier: 'T1' as const,
    fixtureIssueTitle: "[T1] Source comment fixture", fixtureIssueBody: ISSUE_BODY,
    fixtureIssueNumber: 1435,
    fixtureCurrentPrHeadSha: HEAD,
    fixturePostReviewHeadSha: HEAD,
    fixturePrState: 'OPEN',
    fixtureRepoSlug: REPO,
    claimMode: 'preacquired' as const,
    fixtureReviewBySourceSlot: {
      'source-01': [{ stdout: sentTerminal() }],
      'source-02': [{ stdout: sentTerminal() }],
      'source-03': [{ stdout: sentTerminal() }],
    },
    fixtureGptSourceCommentTransport: transport,
    fixtureGithubReviewId: 9001,
    fixtureRequiredStatusWriter: async () => {},
    fixtureWorkerNotifier: async () => ({ state: 'delivered' as const, reason: 'fixture' }),
  };
}

/** Keep the original three-source transport scenarios on a pre-#2960 T3 cycle. */
function threeSourceStart(storeRoot: string, transport: PackGptSourceCommentTransport) {
  const options = { storeRoot };
  if (!readPackReviewAuthority(1436, options)) {
    const authority = initializePackReviewAuthority({
      prNumber: 1436, headSha: HEAD, tier: 'T3', capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION, options,
    });
    delete authority.cycle!.gptSourceAccountingVersion;
    writeFileSync(join(storeRoot, 'authority', 'pr-1436.json'), JSON.stringify(authority));
  }
  return {
    ...baseStart(storeRoot, transport),
    tier: 'T3' as const,
    fixtureIssueTitle: '[T3] Source comment fixture',
    fixtureIssueBody: T3_ISSUE_BODY,
  };
}

function threeSlotRound(): PackReviewGptRoundRecord {
  return {
    schema: 'pack-review-gpt-round/v1',
    reviewer: 'gpt',
    tier: 'T1',
    roundOrdinal: 1,
    cardinality: 3,
    issueNumber: 1435,
    boundIssueSnapshotDigest: computeBoundIssueSnapshotHash(ISSUE_BODY),
    sourceSlots: [1, 2, 3].map((ordinal) => ({
      slotId: `source-${String(ordinal).padStart(2, '0')}`,
      ordinal,
      lifecycle: 'planned' as const,
    })),
  };
}

function listedTransport(comments: () => PackGptSourceGithubComment[]): PackGptSourceCommentTransport {
  return {
    resolveActorLogin: async () => 'browser-gpt-bot',
    listComments: async () => comments(),
    getComment: async (id) => {
      const selected = comments().find((row) => row.id === id);
      if (!selected) throw new Error(`fixture comment ${String(id)} missing`);
      return selected;
    },
  };
}

function timedComment(publication: PublishedSource, id: number, createdAt: string): PackGptSourceGithubComment {
  return { ...sourceComment(publication, id), createdAt, updatedAt: createdAt };
}

function recoveryInput(
  storeRoot: string,
  transport: PackGptSourceCommentTransport,
  review: { posts: number },
) {
  return {
    repoSlug: REPO,
    sourceRepoRoot: process.cwd(),
    projectId: 'orchestrator-pack',
    storeRoot,
    fixtureCurrentPrHeadSha: HEAD,
    fixtureGptSourceCommentTransport: transport,
    fixtureGithubReviewTransport: finalReviewTransport(review),
    fixtureRequiredStatusWriter: async () => {},
    fixtureWorkerNotifier: async () => ({ state: 'delivered' as const, reason: 'fixture' }),
    fixtureIssueTitle: '[T1] Source recovery fixture', fixtureIssueBody: ISSUE_BODY,
    fixtureIssueNumber: 1435,
    fixtureChangedPaths: ['scripts/pack-review-runner.ts'],
    fixtureBoundIssueSnapshotBytes: ISSUE_BODY,
    resolveRepositorySlug: async () => REPO,
  };
}

function startedStaleRun(storeRoot: string, staleAt = new Date('2026-08-16T00:00:00Z')): {
  runId: string;
  publications: Map<string, PublishedSource>;
} {
  initializePackReviewAuthority({
    prNumber: 1436,
    headSha: HEAD,
    tier: 'T1',
    options: { storeRoot, now: staleAt },
  });
  const created = createPackReviewRun({
    projectId: 'orchestrator-pack',
    storeRoot,
    now: staleAt,
    prNumber: 1436,
    headSha: HEAD,
    linkedSessionId: 'worker-fixture',
    trustedPackRoot: process.cwd(),
    sourceRepoRoot: process.cwd(),
    canonicalRepository: REPO,
    reviewRound: threeSlotRound(),
  });
  const publications = new Map<string, PublishedSource>();
  const startedRound: PackReviewGptRoundRecord = {
    ...created.run.reviewRound!,
    sourceSlots: created.run.reviewRound!.sourceSlots.map((slot, index) => {
      const invocationId = `11111111-1111-4111-8111-${String(index + 1).padStart(12, '0')}`;
      const identity = {
        repository: REPO,
        prNumber: 1436,
        headSha: HEAD,
        runId: created.run.id,
        slotId: slot.slotId,
        invocationId,
      };
      publications.set(slot.slotId, {
        identity,
        payload: index === 0 ? findingSourcePayload() : 'NO_FINDINGS',
      });
      return {
        ...slot,
        lifecycle: 'invocation_started' as const,
        invocationId,
        attemptOrdinal: 1,
        admissionStartedAtUtc: staleAt.toISOString(),
      };
    }),
  };
  updatePackReviewRun(created.run.id, {
    status: 'running',
    latestRunStatus: 'running',
    runnerPid: 2147483647,
    reviewRound: startedRound,
  }, { projectId: 'orchestrator-pack', storeRoot, now: staleAt });
  return { runId: created.run.id, publications };
}

function invocationLogCount(path: string): number {
  if (!existsSync(path)) return 0;
  return readFileSync(path, 'utf8').split(/\r?\n/).filter((line) => line.trim()).length;
}

function receiptBackedRound(runId: string): PackReviewGptRoundRecord {
  return {
    ...threeSlotRound(),
    sourceSlots: threeSlotRound().sourceSlots.map((slot, index) => {
      const invocationId = `22222222-2222-4222-8222-${String(index + 1).padStart(12, '0')}`;
      const timestamp = '2026-08-17T00:00:00Z';
      return {
        ...slot,
        lifecycle: 'terminal' as const,
        invocationId,
        attemptOrdinal: 1,
        admissionStartedAtUtc: timestamp,
        terminalClass: 'complete_clean',
        terminalResult: {
          schema: 'turn-result/v1',
          state: 'ok',
          scope: 'none',
          cause: 'github_source_comment_credentialed',
          invocation_id: invocationId,
          send_count: 1,
          source_comment_authority: 'credentialed_github',
          source_comment_receipt: {
            repository: REPO,
            prNumber: 1436,
            headSha: HEAD,
            runId,
            slotId: slot.slotId,
            invocationId,
            commentId: 7000 + index,
            commentUrl: `https://github.com/${REPO}/pull/1436#issuecomment-${7000 + index}`,
            actorLogin: 'browser-gpt-bot',
            createdAt: timestamp,
            updatedAt: timestamp,
            bodySha256: '0'.repeat(64),
          },
        },
        payload: { verdict: 'clean', findingCount: 0, findings: [] },
      };
    }),
  };
}

function legacyBrowserOnlyRound(): PackReviewGptRoundRecord {
  return {
    ...threeSlotRound(),
    sourceSlots: threeSlotRound().sourceSlots.map((slot, index) => {
      const invocationId = `33333333-3333-4333-8333-${String(index + 1).padStart(12, '0')}`;
      return {
        ...slot,
        lifecycle: 'terminal' as const,
        invocationId,
        attemptOrdinal: 1,
        admissionStartedAtUtc: '2026-08-17T00:00:00Z',
        terminalClass: 'complete_clean',
        terminalResult: {
          schema: 'turn-result/v1',
          state: 'ok',
          scope: 'none',
          cause: 'completed_page_only',
          invocation_id: invocationId,
          send_count: 1,
        },
        payload: { verdict: 'clean', findingCount: 0, findings: [] },
      };
    }),
  };
}

function journaledRun(storeRoot: string, receiptBacked: boolean): string {
  const created = createPackReviewRun({
    projectId: 'orchestrator-pack',
    storeRoot,
    prNumber: 1436,
    headSha: HEAD,
    linkedSessionId: 'worker-fixture',
    trustedPackRoot: process.cwd(),
    sourceRepoRoot: process.cwd(),
    canonicalRepository: REPO,
    reviewRound: threeSlotRound(),
  });
  const reviewRound = receiptBacked
    ? receiptBackedRound(created.run.id)
    : legacyBrowserOnlyRound();
  setPackReviewRunTerminal(created.run.id, 'up_to_date', {
    reviewVerdict: 'clean',
    findingCount: 0,
    findings: [],
    reviewRound,
    journalOutcome: {
      state: 'persisted',
      recordedAtUtc: new Date().toISOString(),
      reason: 'fixture journaled verdict',
      idempotencyKey: `verdict:${created.run.id}:${HEAD}`,
      attempts: 1,
    },
  }, { projectId: 'orchestrator-pack', storeRoot });
  return created.run.id;
}

afterEach(() => {
  process.env = { ...originalEnv };
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('pack runner GitHub-first GPT source authority (Issue #1435)', () => {
  it('completes from GitHub source comments even when browser stdout has no review payload', async () => {
    const storeRoot = tempRoot();
    process.env.OPK_VITEST_HARNESS = '1';
    process.env.PACK_REVIEWER = 'gpt';
    process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/g-fixture/project';
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;

    const publications = new Map<string, PublishedSource>();
    const transport = dynamicTransport(publications);
    const result = await startPackReview({
      ...baseStart(storeRoot, transport),
      fixtureGithubReviewTransport: finalReviewTransport({ posts: 0 }),
      fixtureBeforeGptSourceCommentCensus: ({ identity }) => {
        publications.set(identity.slotId, { identity, payload: 'NO_FINDINGS' });
      },
    });

    expect(result.ok).toBe(true);
    expect(result.status).toBe('up_to_date');
    const run = getPackReviewRun(String(result.runId), { projectId: 'orchestrator-pack', storeRoot });
    expect(run?.reviewVerdict).toBe('clean');
    expect(run?.reviewRound?.sourceSlots.every((slot) => (
      slot.terminalClass === 'complete_clean'
      && (slot.terminalResult as Record<string, unknown>).source_comment_authority === 'credentialed_github'
    ))).toBe(true);
  });

  it('credentials a mixed findings/clean source round once and publishes one final review and status', async () => {
    const storeRoot = tempRoot();
    process.env.OPK_VITEST_HARNESS = '1';
    process.env.PACK_REVIEWER = 'gpt';
    process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/g-fixture/project';
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;

    const publications = new Map<string, PublishedSource>();
    const review = { posts: 0 };
    const statusWrites: unknown[] = [];
    const workerWrites: unknown[] = [];
    const transport = dynamicTransport(publications);
    const result = await startPackReview({
      ...threeSourceStart(storeRoot, transport),
      fixtureGithubReviewTransport: finalReviewTransport(review),
      fixtureRequiredStatusWriter: async (request) => { statusWrites.push(request); },
      fixtureRequiredStatusReader: async (headSha) => headSha === HEAD
        ? (statusWrites.at(-1) as { state?: string } | undefined)?.state : undefined,
      fixtureWorkerNotifier: async (request) => {
        workerWrites.push(request);
        return { state: 'delivered' as const, reason: 'fixture' };
      },
      fixtureBeforeGptSourceCommentCensus: ({ identity }) => {
        const payload = identity.slotId === 'source-01'
          ? findingSourcePayload('GPT-MIX-01')
          : identity.slotId === 'source-03'
            ? findingSourcePayload('GPT-MIX-03')
            : 'NO_FINDINGS';
        publications.set(identity.slotId, { identity, payload });
      },
    });

    expect(result.ok, JSON.stringify({ reason: result.reason, publicationReason: result.publicationReason })).toBe(true);
    expect(review.posts).toBe(1);
    expect(statusWrites).toHaveLength(2);
    expect(statusWrites.map((request) => (request as { state?: string }).state)).toEqual(['pending', 'failure']);
    expect(workerWrites).toHaveLength(1);
    const run = getPackReviewRun(String(result.runId), { projectId: 'orchestrator-pack', storeRoot });
    const slots = run?.reviewRound?.sourceSlots ?? [];
    expect(slots).toHaveLength(3);
    expect(slots.map((slot) => slot.terminalClass)).toEqual([
      'complete_findings',
      'complete_clean',
      'complete_findings',
    ]);
    for (const slot of slots) {
      const terminal = slot.terminalResult as Record<string, unknown>;
      const receipt = terminal.source_comment_receipt as Record<string, unknown>;
      expect(terminal.source_comment_authority).toBe('credentialed_github');
      expect(receipt).toMatchObject({
        repository: REPO,
        prNumber: 1436,
        headSha: HEAD,
        runId: run?.id,
        slotId: slot.slotId,
        invocationId: slot.invocationId,
        actorLogin: 'browser-gpt-bot',
        createdAt: '2026-08-17T00:00:00Z',
        updatedAt: '2026-08-17T00:00:00Z',
      });
    }
    expect(run?.reviewVerdict).toBe('findings');
    expect(run?.findingCount).toBe(2);
    const findings = run?.findings as Array<{ sourceSlotId: string; fingerprint: string }> | undefined;
    expect(findings?.map((finding) => finding.sourceSlotId)).toEqual(['source-01', 'source-03']);
    expect(new Set(findings?.map((finding) => finding.fingerprint)).size).toBe(2);
    expect(run?.deliveryOutcomes.githubComment?.state).toBe('succeeded');
    expect(run?.deliveryOutcomes.requiredStatus?.state).toBe('succeeded');
    expect(run?.deliveryOutcomes.workerNotification?.state).toBe('delivered');
  });

  it('rejects a source round when the connected head advances before comment creation', async () => {
    const storeRoot = tempRoot();
    process.env.OPK_VITEST_HARNESS = '1';
    process.env.PACK_REVIEWER = 'gpt';
    process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/g-fixture/project';
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;

    const publications = new Map<string, PublishedSource>();
    const census = { listCalls: 0 };
    const startedSlots: string[] = [];
    const review = { posts: 0 };
    const statusWrites: unknown[] = [];
    const transport = dynamicTransport(publications, census);
    const result = await startPackReview({
      ...threeSourceStart(storeRoot, transport),
      fixturePostReviewHeadSha: 'b'.repeat(40),
      fixtureReviewBySourceSlot: {
        'source-01': [{ stdout: '', exitCode: 13 }],
        'source-02': [{ stdout: '', exitCode: 13 }],
        'source-03': [{ stdout: '', exitCode: 13 }],
      },
      fixtureGithubReviewTransport: finalReviewTransport(review),
      fixtureRequiredStatusWriter: async (request) => { statusWrites.push(request); },
      fixtureAfterGptInvocationBound: ({ slotId }) => { startedSlots.push(slotId); },
    });

    expect(result.ok).toBe(false);
    expect(String(result.reason)).toContain('review target head changed after reviewer returned');
    expect(startedSlots).toEqual(['source-01', 'source-02', 'source-03']);
    expect(publications).toHaveLength(0);
    expect(census.listCalls).toBe(0);
    expect(review.posts).toBe(0);
    expect(statusWrites.some((request) => (request as { state?: string }).state === 'error')).toBe(true);
  });

  it('standalone reconcile recovers source comments and completes final review/status/worker delivery', async () => {
    const storeRoot = tempRoot();
    process.env.OPK_VITEST_HARNESS = '1';
    const { runId, publications } = startedStaleRun(storeRoot);
    const review = { posts: 0 };
    const statusWrites: unknown[] = [];
    const workerWrites: unknown[] = [];

    const result = await reconcileStalePackReviewRuns({
      repoSlug: REPO,
      sourceRepoRoot: process.cwd(),
      projectId: 'orchestrator-pack',
      storeRoot,
      fixtureCurrentPrHeadSha: HEAD,
      fixtureGptSourceCommentTransport: dynamicTransport(publications),
      fixtureGithubReviewTransport: finalReviewTransport(review),
      fixtureRequiredStatusWriter: async (request) => { statusWrites.push(request); },
      fixtureWorkerNotifier: async (request) => {
        workerWrites.push(request);
        return { state: 'delivered' as const, reason: 'fixture' };
      },
      fixtureIssueTitle: "[T1] Source recovery fixture", fixtureIssueBody: ISSUE_BODY,
      fixtureIssueNumber: 1435,
      fixtureChangedPaths: ['scripts/pack-review-runner.ts'],
      fixtureBoundIssueSnapshotBytes: ISSUE_BODY,
      resolveRepositorySlug: async () => REPO,
    });

    expect(result.results).toContainEqual(expect.objectContaining({
      runId,
      recovered: true,
      deliveryReason: 'completed',
      reason: 'gpt_source_comments_recovered_and_delivered',
    }));
    expect(review.posts).toBe(1);
    expect(statusWrites).toHaveLength(1);
    expect(workerWrites).toHaveLength(1);
    const recovered = getPackReviewRun(runId, { projectId: 'orchestrator-pack', storeRoot });
    expect(recovered?.id).toBe(runId);
    expect(recovered?.journalOutcome?.state).toBe('persisted');
    expect(recovered?.reviewVerdict).toBe('findings');
    expect(recovered?.deliveryOutcomes.githubComment?.state).toBe('succeeded');
    expect(recovered?.deliveryOutcomes.requiredStatus?.state).toBe('succeeded');
    expect(recovered?.deliveryOutcomes.workerNotification?.state).toBe('delivered');
  });

  it('incident 1710: a dead runner pid inside grace finalizes from already-published credentialable sources', async () => {
    const storeRoot = tempRoot();
    process.env.OPK_VITEST_HARNESS = '1';
    const { runId, publications } = startedStaleRun(storeRoot, new Date());
    const review = { posts: 0 };
    const result = await reconcileStalePackReviewRuns(
      recoveryInput(storeRoot, dynamicTransport(publications), review),
    );
    expect(result.results, JSON.stringify(result)).toContainEqual(expect.objectContaining({
      runId, recovered: true, reason: 'gpt_source_comments_recovered_and_delivered',
    }));
    expect(review.posts).toBe(1);
    const recovered = getPackReviewRun(runId, { projectId: 'orchestrator-pack', storeRoot });
    expect(recovered?.reviewVerdict).toBe('findings');
    expect(recovered?.deliveryOutcomes.githubComment?.state).toBe('succeeded');
  });

  it('incident 1710: a dead runner pid inside grace without published sources keeps the existing recovery state', async () => {
    const storeRoot = tempRoot();
    process.env.OPK_VITEST_HARNESS = '1';
    const { runId } = startedStaleRun(storeRoot, new Date());
    const review = { posts: 0 };
    const result = await reconcileStalePackReviewRuns(
      recoveryInput(storeRoot, dynamicTransport(new Map()), review),
    );
    expect(result.results, JSON.stringify(result)).toContainEqual(expect.objectContaining({
      runId, terminalized: false,
      reason: expect.stringMatching(/^dead_runner_sources_not_published:/),
      nextAction: expect.any(String),
    }));
    expect(review.posts).toBe(0);
    const unchanged = getPackReviewRun(runId, { projectId: 'orchestrator-pack', storeRoot });
    expect(unchanged?.status).toBe('running');
    expect(unchanged?.reviewVerdict).toBeUndefined();
  });

  it.each([
    ['later createdAt wins over a higher id', [6001, '2026-08-17T00:00:00Z'], [6000, '2026-08-17T00:05:00Z'], 6000],
    ['numeric id breaks an equal createdAt', [6000, '2026-08-17T00:00:00Z'], [6002, '2026-08-17T00:00:00Z'], 6002],
  ] as const)('incident 1716: before freeze the %s among duplicate exact-identity comments', async (_name, loser, winner, expectedId) => {
    const storeRoot = tempRoot();
    process.env.OPK_VITEST_HARNESS = '1';
    const { runId, publications } = startedStaleRun(storeRoot);
    const first = publications.get('source-01')!;
    const comments = [
      timedComment(first, loser[0], loser[1]),
      timedComment({ ...first, payload: 'NO_FINDINGS' }, winner[0], winner[1]),
      timedComment(publications.get('source-02')!, 6010, '2026-08-17T00:00:00Z'),
      timedComment(publications.get('source-03')!, 6020, '2026-08-17T00:00:00Z'),
    ];
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const review = { posts: 0 };
      const result = await reconcileStalePackReviewRuns(
        recoveryInput(storeRoot, listedTransport(() => comments), review),
      );
      expect(result.results, JSON.stringify(result)).toContainEqual(expect.objectContaining({ runId, recovered: true }));
      const recovered = getPackReviewRun(runId, { projectId: 'orchestrator-pack', storeRoot });
      const slot = recovered?.reviewRound?.sourceSlots.find((entry) => entry.slotId === 'source-01');
      expect((slot?.terminalResult as { source_comment_receipt?: { commentId?: number } })
        .source_comment_receipt?.commentId).toBe(expectedId);
      expect(recovered?.reviewVerdict).toBe('clean');
      expect(stderr.mock.calls.map(([chunk]) => String(chunk)).join(''))
        .toContain(`duplicate source comment elected: source-01 selected=${expectedId} ignored=${loser[0]}`);
    } finally { stderr.mockRestore(); }
  });

  it('incident 1716: before freeze an edited or malformed newer marker copy cannot block electing the latest valid duplicate', async () => {
    const storeRoot = tempRoot();
    process.env.OPK_VITEST_HARNESS = '1';
    const { runId, publications } = startedStaleRun(storeRoot);
    const first = publications.get('source-01')!;
    const edited = { ...timedComment(first, 6003, '2026-08-17T00:09:00Z'), updatedAt: '2026-08-17T00:10:00Z' };
    const valid = timedComment({ ...first, payload: 'NO_FINDINGS' }, 6001, '2026-08-17T00:05:00Z');
    const malformed = timedComment(first, 6004, '2026-08-17T00:11:00Z');
    malformed.body = valid.body.split('\n', 1)[0] + '\nnot a source envelope';
    const comments = [
      timedComment(first, 6000, '2026-08-17T00:00:00Z'), valid, edited, malformed,
      timedComment(publications.get('source-02')!, 6010, '2026-08-17T00:00:00Z'),
      timedComment(publications.get('source-03')!, 6020, '2026-08-17T00:00:00Z'),
    ];
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      const result = await reconcileStalePackReviewRuns(
        recoveryInput(storeRoot, listedTransport(() => comments), { posts: 0 }),
      );
      expect(result.results, JSON.stringify(result)).toContainEqual(expect.objectContaining({ runId, recovered: true }));
      const recovered = getPackReviewRun(runId, { projectId: 'orchestrator-pack', storeRoot });
      const slot = recovered?.reviewRound?.sourceSlots.find((entry) => entry.slotId === 'source-01');
      expect((slot?.terminalResult as { source_comment_receipt?: { commentId?: number } })
        .source_comment_receipt?.commentId).toBe(6001);
      expect(recovered?.reviewVerdict).toBe('clean');
      expect(stderr.mock.calls.map(([chunk]) => String(chunk)).join(''))
        .toContain('duplicate source comment elected: source-01 selected=6001 ignored=6000,6003,6004');
    } finally { stderr.mockRestore(); }
  });

  it('incident 1716: after freeze the frozen receipt stands and a later duplicate is ignored and logged', async () => {
    const storeRoot = tempRoot();
    process.env.OPK_VITEST_HARNESS = '1';
    const { runId, publications } = startedStaleRun(storeRoot, new Date());
    const frozen = timedComment(publications.get('source-01')!, 6000, '2026-08-17T00:00:00Z');
    const comments = [frozen];
    const transport = listedTransport(() => comments);
    const review = { posts: 0 };
    const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
    try {
      await reconcileStalePackReviewRuns(recoveryInput(storeRoot, transport, review));
      const frozenSlot = getPackReviewRun(runId, { projectId: 'orchestrator-pack', storeRoot })
        ?.reviewRound?.sourceSlots.find((entry) => entry.slotId === 'source-01');
      expect(frozenSlot?.terminalClass).toBe('complete_findings');
      comments.push(
        timedComment({ ...publications.get('source-01')!, payload: 'NO_FINDINGS' }, 6100, '2026-08-17T00:09:00Z'),
        timedComment(publications.get('source-02')!, 6010, '2026-08-17T00:00:00Z'),
        timedComment(publications.get('source-03')!, 6020, '2026-08-17T00:00:00Z'),
      );
      const result = await reconcileStalePackReviewRuns(recoveryInput(storeRoot, transport, review));
      expect(result.results, JSON.stringify(result)).toContainEqual(expect.objectContaining({ runId, recovered: true }));
      const recovered = getPackReviewRun(runId, { projectId: 'orchestrator-pack', storeRoot });
      const slot = recovered?.reviewRound?.sourceSlots.find((entry) => entry.slotId === 'source-01');
      expect(slot?.terminalResult).toEqual(frozenSlot?.terminalResult);
      expect(recovered?.reviewVerdict).toBe('findings');
      expect(review.posts).toBe(1);
      expect(stderr.mock.calls.map(([chunk]) => String(chunk)).join(''))
        .toContain('frozen source slot kept; later duplicate ignored: source-01 selected=6000 ignored=6100');
    } finally { stderr.mockRestore(); }
  });

  it('settles an active all-slots-credentialed crash without reviewer resend and preserves a lost browser finding', async () => {
    const storeRoot = tempRoot();
    const invocationLog = join(storeRoot, 'invocations.jsonl');
    process.env.OPK_VITEST_HARNESS = '1';
    process.env.PACK_REVIEWER = 'gpt';
    process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/g-fixture/project';
    process.env.PACK_REVIEW_RUNNER_INVOCATION_LOG = invocationLog;
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;

    const publications = new Map<string, PublishedSource>();
    const review = { posts: 0 };
    const statusWrites: unknown[] = [];
    const workerWrites: unknown[] = [];
    const transport = dynamicTransport(publications);
    const common = {
      ...threeSourceStart(storeRoot, transport),
      fixtureGithubReviewTransport: finalReviewTransport(review),
      fixtureRequiredStatusWriter: async (request: unknown) => { statusWrites.push(request); },
      fixtureRequiredStatusReader: async (headSha: string) => headSha === HEAD
        ? (statusWrites.at(-1) as { state?: string } | undefined)?.state : undefined,
      fixtureWorkerNotifier: async (request: unknown) => {
        workerWrites.push(request);
        return { state: 'delivered' as const, reason: 'fixture' };
      },
      fixtureReviewBySourceSlot: {
        'source-01': [{ stdout: '', exitCode: 13 }],
        'source-02': [{ stdout: sentTerminal() }],
        'source-03': [{ stdout: sentTerminal() }],
      },
      fixtureBeforeGptSourceCommentCensus: ({ identity }: { identity: PackGptSourceIdentity }) => {
        publications.set(identity.slotId, {
          identity,
          payload: identity.slotId === 'source-01' ? findingSourcePayload('GPT-LOST-RETURN') : 'NO_FINDINGS',
        });
      },
    };

    const first = await startPackReview({
      ...common,
      fixtureCrashAfterGptSourceCredentialedCount: 3,
    });
    expect(first.ok).toBe(false);
    expect(first.reason).toBe('fixture_crash_after_gpt_source_comment_credentialed');
    expect(publications.size).toBe(3);
    expect(invocationLogCount(invocationLog)).toBe(3);
    const runId = String(first.runId);
    const beforeRecovery = getPackReviewRun(runId, { projectId: 'orchestrator-pack', storeRoot });
    expect(beforeRecovery?.status).toBe('preparing');
    expect(beforeRecovery?.reviewVerdict).toBeUndefined();

    const second = await startPackReview(common);
    expect(second.ok, JSON.stringify({ reason: second.reason, publicationReason: second.publicationReason })).toBe(true);
    expect(String(second.reason ?? '')).not.toBe('reply_recovery_required');
    expect(invocationLogCount(invocationLog)).toBe(3);
    expect(review.posts).toBe(1);
    expect(statusWrites.length).toBeGreaterThanOrEqual(1);
    expect(workerWrites).toHaveLength(1);
    const recovered = getPackReviewRun(runId, { projectId: 'orchestrator-pack', storeRoot });
    expect(recovered?.id).toBe(runId);
    expect(recovered?.reviewVerdict).toBe('findings');
    expect(recovered?.findingCount).toBe(1);
    expect(recovered?.journalOutcome?.state).toBe('persisted');
    expect(recovered?.deliveryOutcomes.requiredStatus?.state).toBe('succeeded');
    expect(recovered?.reviewRound?.sourceSlots.every((slot) => slot.terminalClass === 'complete_clean'
      || slot.terminalClass === 'complete_findings')).toBe(true);
    const boundaryOutput: string[] = [];
    const boundaryErrors: string[] = [];
    const boundaryExit = runExecuteIssueManagerBoundaryCli([
      'classify',
      '--record', '/fixture/recovered-review.json',
      '--repo', REPO,
      '--issue-number', '1435',
      '--source-revision', 'r02',
      '--phase', 'review',
      '--production-argv-json', JSON.stringify([
        'node', '--experimental-strip-types', 'scripts/pack-review-runner.ts', 'reconcile',
        '--source-repo-root', process.cwd(), '--repo-slug', REPO,
        '--pr-number', '1436', '--immediate',
      ]),
      '--pr-number', '1436',
      '--head-sha', HEAD,
    ], {
      readFile: () => JSON.stringify(second),
      stdout: { write: (value) => boundaryOutput.push(String(value)) },
      stderr: { write: (value) => boundaryErrors.push(String(value)) },
      currentArgv: ['node', 'scripts/execute-issue-manager-boundary.ts', 'classify'],
    });
    expect(boundaryExit, JSON.stringify({ recoveredRunner: second, boundaryErrors, boundaryOutput })).toBe(0);
    expect(boundaryErrors).toEqual([]);
    expect(boundaryOutput).toHaveLength(1);
    expect(JSON.parse(boundaryOutput[0]!)).toMatchObject({
      ok: true,
      cause: 'execute_review_runner_completed',
      nextAction: null,
    });
  });

  it('binds zero-send retry proof to the persisted invocation and treats mismatched terminal identity as census-only ambiguity', async () => {
    const storeRoot = tempRoot();
    const invocationLog = join(storeRoot, 'invocations.jsonl');
    process.env.OPK_VITEST_HARNESS = '1';
    process.env.PACK_REVIEWER = 'gpt';
    process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/g-fixture/project';
    process.env.PACK_REVIEW_RUNNER_INVOCATION_LOG = invocationLog;
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;

    const processResult = {
      outcome: 'exit' as const,
      ok: false,
      exitCode: 13,
      signal: null,
      stdout: zeroSendTerminal('wrong-invocation'),
      stderr: '',
      timedOut: false,
      cancelled: false,
    };
    expect(isRetryablePackReviewZeroSendCollision(processResult, 'expected-invocation')).toBe(false);

    const publications = new Map<string, PublishedSource>();
    const census = { listCalls: 0 };
    const statusWrites: unknown[] = [];
    const transport = dynamicTransport(publications, census);
    const result = await startPackReview({
      ...threeSourceStart(storeRoot, transport),
      fixtureGithubReviewTransport: finalReviewTransport({ posts: 0 }),
      fixtureRequiredStatusWriter: async (request) => { statusWrites.push(request); },
      fixtureRequiredStatusReader: async (headSha) => headSha === HEAD
        ? (statusWrites.at(-1) as { state?: string } | undefined)?.state : undefined,
      fixtureReviewBySourceSlot: {
        'source-01': [{ stdout: zeroSendTerminal('wrong-source-01'), exitCode: 13 }, { stdout: sentTerminal() }],
        'source-02': [{ stdout: zeroSendTerminal('wrong-source-02'), exitCode: 13 }, { stdout: sentTerminal() }],
        'source-03': [{ stdout: zeroSendTerminal('wrong-source-03'), exitCode: 13 }, { stdout: sentTerminal() }],
      },
      fixtureBeforeGptSourceCommentCensus: ({ identity }) => {
        publications.set(identity.slotId, { identity, payload: 'NO_FINDINGS' });
      },
    });

    expect(result.ok, JSON.stringify({ reason: result.reason, publicationReason: result.publicationReason })).toBe(true);
    expect(invocationLogCount(invocationLog)).toBe(3);
    expect(census.listCalls).toBeGreaterThanOrEqual(3);
    const run = getPackReviewRun(String(result.runId), { projectId: 'orchestrator-pack', storeRoot });
    expect(run?.reviewRound?.sourceSlots.every((slot) => slot.attemptOrdinal === 1)).toBe(true);
  });

  it('refuses a legacy browser-only journal as delivery authority but resumes the same shape when every complete source has a credentialed receipt', async () => {
    process.env.OPK_VITEST_HARNESS = '1';
    process.env.PACK_REVIEWER = 'gpt';
    process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/g-fixture/project';
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;

    const legacyRoot = tempRoot();
    const legacyRunId = journaledRun(legacyRoot, false);
    const legacyReview = { posts: 0 };
    const legacy = await startPackReview({
      ...baseStart(legacyRoot, dynamicTransport(new Map())),
      fixtureReviewTimedOut: true,
      fixtureGithubReviewTransport: finalReviewTransport(legacyReview),
    });
    expect(legacy.reason).not.toBe('resumed_journaled_delivery');
    expect(legacyReview.posts).toBe(0);
    expect(getPackReviewRun(legacyRunId, { projectId: 'orchestrator-pack', storeRoot: legacyRoot })?.githubReviewId).toBeUndefined();

    const receiptRoot = tempRoot();
    const receiptRunId = journaledRun(receiptRoot, true);
    const receiptReview = { posts: 0 };
    const statusWrites: unknown[] = [];
    const workerWrites: unknown[] = [];
    const resumed = await startPackReview({
      ...baseStart(receiptRoot, dynamicTransport(new Map())),
      fixtureGithubReviewTransport: finalReviewTransport(receiptReview),
      fixtureRequiredStatusWriter: async (request) => { statusWrites.push(request); },
      fixtureWorkerNotifier: async (request) => {
        workerWrites.push(request);
        return { state: 'delivered' as const, reason: 'fixture' };
      },
    });
    expect(resumed.ok).toBe(true);
    expect(resumed.reason).toBe('resumed_journaled_delivery');
    expect(resumed.runId).toBe(receiptRunId);
    expect(receiptReview.posts).toBe(1);
    expect(statusWrites).toHaveLength(1);
    expect(workerWrites).toHaveLength(1);
  });

  it('states the one-attempt comment-create fence in the runner-bound Browser-GPT prompt', () => {
    const identity: PackGptSourceIdentity = {
      repository: REPO,
      prNumber: 1436,
      headSha: HEAD,
      runId: 'prr-fixture',
      slotId: 'source-01',
      invocationId: '44444444-4444-4444-8444-444444444444',
    };
    const prompt = buildGptReviewPrompt({
      prUrl: `https://github.com/${REPO}/pull/1436`,
      headSha: HEAD,
      sourceIdentity: identity,
      scope: {
        issueNumber: 1435,
        hasScope: false,
        issueConstraints: null,
        declaredPaths: [],
        declaredGlobs: [],
        unverifiedIssueConstraints: true,
      },
    });
    expect(prompt).toContain('at most one send-capable top-level');
    expect(prompt).toContain('never invoke comment creation again for this invocation');
    expect(prompt).toContain('runner-side GitHub census');
  });
});