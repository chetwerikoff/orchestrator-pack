// @vitest-ci-lane light
// @vitest-pre-topology-seconds 120
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mapGptReplyToReviewPayload } from './lib/pack-gpt-reviewer.ts';
import { scrubForProviderInput, MAPPING_PREFLIGHT_SCRUB_OPTIONS } from './lib/reviewer-contract-mapping.ts';
import { authorizeTargetGhInvocation, TargetGhAuthorizationError } from './lib/gh-target-authorization.ts';
import { resolveTargetContext } from './lib/target-context.ts';
import { PACK_GPT_REVIEW_RESULT_SCHEMA, runPackGptReviewCommand } from './pack-gpt-review.ts';
import { classifyExecuteIssueManagerRecord } from './lib/execute-issue-manager-boundary.ts';
import * as prScopeDeclaration from './pr-scope-declaration.ts';

// Carries an actual runner result through the CLI and the manager boundary.
async function cliAndBoundary(
  outcome: Awaited<ReturnType<typeof startPackReview>>,
  binding: { prNumber: number; issueNumber: number; headSha: string },
) {
  const execution = await runPackGptReviewCommand({ prNumber: binding.prNumber }, {
    env: {}, stderr: { write: () => undefined }, startReview: async () => outcome,
  });
  const boundary = classifyExecuteIssueManagerRecord(execution.result, {
    repository: 'chetwerikoff/orchestrator-pack', issueNumber: binding.issueNumber, sourceRevision: 'r03',
    phase: 'review', prNumber: binding.prNumber, headSha: binding.headSha,
    productionArgv: ['npm', 'run', '--silent', 'pack-gpt-review', '--', '--pr-number', String(binding.prNumber)],
  });
  return { execution, boundary };
}
import {
  GithubReviewPostError,
  reconcileGithubCommentReview,
  type GithubReviewSummary,
  type GithubReviewTransport,
} from './lib/github-review-reconciliation.ts';
import { formatPackGptSourceCommentEnvelope, type PackGptSourceIdentity } from './lib/pack-gpt-source-comment-contract.ts';
import {
  resolvePackGptSourceComment,
  type PackGptSourceCommentTransport,
  type PackGptSourceGithubComment,
} from './lib/pack-gpt-source-comment.ts';
import {
  observeGptPackReviewAttempt,
  observeNativePackReviewAttempt,
  recordClaudeNativeChildFrame,
  parseAuthoritativeTier,
  reconcileStalePackReviewRuns,
  maybeAdmitPackReviewBodyAmendment,
  resetPackReview,
  applyCliTargetProject,
  resolvePackReviewReconcileCliTarget,
  parseArgs,
  resolveGithubCommitIsStrictDescendant,
  finalCapPureSelectedBaseMerge,
  handoffFinalCapDeltaFindings,
  finalCapBoundReachedNextAction,
  finalCapFindingsNextAction,
  startPackReview,
  PACK_REVIEW_REVIEWER_KILL_GRACE_MS,
} from './pack-review-runner.ts';
import {
  createPackReviewRun,
  getPackReviewRun,
  isPackReviewRunStale,
  listPackReviewRuns,
  listPackReviewFinalCapRefusals,
  recordPackReviewFinalCapRefusal,
  packReviewRunStaleMinutes,
  resolvePackReviewRequiredRunOrder,
  resolvePackReviewRunStoreRoot,
  setPackReviewRunTerminal,
  updatePackReviewRun,
  type PackReviewRunRecord,
  type PackReviewGptRoundRecord,
} from './lib/pack-review-run-store.ts';
import {
  recordPackReviewPendingStatus,
  recordPackReviewStaleRequiredStatus,
  deliverPackReviewVerdict,
} from './lib/pack-review-delivery.ts';
import type { CarryoverReplayResult } from './pack-review-carryover.ts';
import { runProcess, runProcessSync } from './kernel/subprocess.ts';
import { parseArgs as parseSelectedGptReviewArgs } from './run-pack-review-gpt.ts';
import { parseReviewArgs as parseSelectedNativeReviewArgs } from '../plugins/codex-pr-reviewer/lib/review_cli.ts';
import { buildReviewPrompt as buildSelectedNativePrompt } from '../plugins/codex-pr-reviewer/lib/prompt.ts';

// Inject an actual read-back I/O failure only for the selected refusal
// occurrence after its real filesystem write. All other reads remain real.
const refusalReadbackFault = vi.hoisted(() => ({ root: '', reads: 0 }));
// Target the actual authority document read at a specific production operation,
// rather than substituting a fabricated authority or refusal result.
const authorityReadFault = vi.hoisted(() => ({ path: '', caller: '', operation: '', skip: 0, reads: 0 }));
const journalReadFault = vi.hoisted(() => ({ path: '', skip: 0, hits: 0, failures: 0 }));
const concurrentAuthority = vi.hoisted(() => ({ path: '', replacement: undefined as string | undefined, hits: 0 }));
vi.mock('node:fs', async (importOriginal) => {
  const actual = await importOriginal<typeof import('node:fs')>();
  const readFile = ((...args: Parameters<typeof actual.readFileSync>) => {
    if (refusalReadbackFault.root && typeof args[0] === 'string'
        && args[0].startsWith(refusalReadbackFault.root) && args[0].endsWith('.refusal')) {
      refusalReadbackFault.reads++;
      throw new Error('synthetic refusal readback I/O failure');
    }
    if (journalReadFault.path && args[0] === journalReadFault.path
        && /getPackReviewRun[^\n]*\n\s+at (?:async )?runFinalCapOrdinaryDelta\b/.test(new Error().stack ?? '')) {
      if (++journalReadFault.hits > journalReadFault.skip) {
        journalReadFault.failures++;
        throw new Error('synthetic reused journal read I/O failure');
      }
    }
    if (authorityReadFault.path && args[0] === authorityReadFault.path
        && new Error().stack?.includes(authorityReadFault.caller)
        && (!authorityReadFault.operation || new Error().stack?.includes(authorityReadFault.operation))) {
      authorityReadFault.reads++;
      if (authorityReadFault.reads > authorityReadFault.skip) {
        throw new Error('synthetic authority document I/O failure');
      }
    }
    return actual.readFileSync(...args);
  }) as typeof actual.readFileSync;
  const exists = ((path: Parameters<typeof actual.existsSync>[0]) => {
    if (concurrentAuthority.path && path === concurrentAuthority.path
        && new Error().stack?.includes('reconcileFinalCapSettlementImpl')) {
      concurrentAuthority.hits++;
      const replacement = concurrentAuthority.replacement;
      concurrentAuthority.path = '';
      if (replacement === undefined) actual.rmSync(path);
      else actual.writeFileSync(path, replacement);
    }
    return actual.existsSync(path);
  }) as typeof actual.existsSync;
  return { ...actual, readFileSync: readFile, existsSync: exists };
});

// Behavior-preserving spy: lets a test read the reviewer child's real options.
vi.mock('./kernel/subprocess.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./kernel/subprocess.ts')>();
  return { ...actual, runProcess: vi.fn(actual.runProcess), runProcessSync: vi.fn(actual.runProcessSync) };
});
import { getPackReviewerPreferencePath, writePackReviewerPreference } from './lib/pack-reviewer-preference.ts';
import { configuredProfileKey, profileDirs } from './chatgpt-browser-turn/storage-common.ts';
import { observationRecordPath } from './chatgpt-browser-turn/state-light-turn-observation.ts';
import {
  acquireReviewStartClaim, bindReviewStartClaimToInitiatingRun, claimPath, completeAfterRunInvoke, resolveReviewStartClaimNamespace,
  releaseAfterRunFailure,
} from './lib/review-start-claim-store.ts';
import {
  boundIssueSnapshotArtifactPaths,
  captureBoundIssueSnapshot,
  computeBoundIssueSnapshotHash,
  resolveBoundIssueSnapshot,
} from './lib/reverify-bound-issue-snapshot.ts';
import {
  PACK_REVIEW_LOGICAL_CAPS,
  PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
  PACK_REVIEW_TIERED_SOURCE_ACCOUNTING_VERSION,
  commitPackReviewTerminal,
  createNewPackReviewCycle,
  initializePackReviewAuthority,
  observePackReviewHead,
  readPackReviewAuthority,
  reconcilePackReviewTier,
  selectPackReviewGptSourceCardinality,
  settleLogicalPackReviewFindingsByStrictDescendant,
  soleBlockingQualityFindingCode,
  stableJson,
} from './pack-review-state.ts';

const roots: string[] = [];
const originalEnv = { ...process.env };
const HEAD = 'a'.repeat(40);

describe('Issue #2635 public command incumbent 409 recovery actions', () => {
  it.each([
    'gpt_incumbent_owner_not_dead',
    'gpt_incumbent_claim_not_owned',
    'gpt_incumbent_identity_mismatch',
    'gpt_incumbent_ambiguous_run',
    'gpt_incumbent_authority_changed',
    'gpt_incumbent_concurrent_update',
    'gpt_preacquired_claim_not_owned',
    'gpt_original_invocation_recovery_required',
    'reply_recovery_required',
    'gpt_observation_unavailable',
  ])('preserves executable nextAction for %s', async (reason) => {
    const nextAction = reason.includes('claim_not_owned')
      ? 'npm run --silent pack-gpt-review -- --project orchestrator-pack --pr-number 2635'
      : 'node --experimental-strip-types scripts/pack-review-runner.ts reconcile --source-repo-root "/fixture/repo" --repo-slug chetwerikoff/orchestrator-pack --pr-number 2635 --immediate';
    const execution = await runPackGptReviewCommand({ prNumber: 2635 }, {
      env: {},
      stderr: { write: () => undefined },
      startReview: async () => ({
        ok: false, created: false, reused: true, reason, nextAction,
        reviewer: 'gpt', prNumber: 2635, headSha: HEAD, httpStatus: 409,
      }),
    });
    expect(execution.exitCode).toBe(1);
    expect(execution.result.runnerReason).toBe(reason);
    expect(execution.result.nextAction).toBe(nextAction);
    expect(nextAction.startsWith('npm run --silent pack-gpt-review')
      || nextAction.startsWith('node --experimental-strip-types scripts/pack-review-runner.ts reconcile')).toBe(true);
    expect(nextAction.startsWith('observe')).toBe(false);
  });
});

describe('Issue #2565 CLI help smoke regression', () => {
  it.each(['--help', '-h'] as const)(
    'accepts standalone %s and prints audited reset usage successfully', (flag) => {
      const output = runProcessSync({
        command: process.execPath,
        args: ['--experimental-strip-types', 'scripts/pack-review-runner.ts', flag],
        cwd: process.cwd(),
        inheritParentEnv: false,
      });
      expect(output).toMatchObject({ outcome: 'exit', ok: true, exitCode: 0 });
      for (const fragment of ['reset --project <id>', '--pr-number <n>',
        '--actor <actor>', '--reason <text>', '--nonce <value>']) {
        expect(output.stdout).toContain(fragment);
      }
      expect(output.stderr).not.toContain('unknown subcommand');
    },
  );
});

describe('Issue #1887 GitHub compare ancestry normalization', () => {
  it('fails closed when compare transport throws', async () => {
    const reviewed = '1'.repeat(40);
    const current = '2'.repeat(40);
    const result = await resolveGithubCommitIsStrictDescendant(
      process.cwd(),
      'chetwerikoff/orchestrator-pack',
      reviewed,
      current,
      async () => { throw new Error('compare unavailable'); },
    );
    expect(result).toBe(false);
  });

  it('rejects equality before querying compare', async () => {
    const head = '3'.repeat(40);
    const result = await resolveGithubCommitIsStrictDescendant(
      process.cwd(),
      'chetwerikoff/orchestrator-pack',
      head,
      head,
      async () => { throw new Error('must not be called'); },
    );
    expect(result).toBe(false);
  });
});

// Historical cardinality fixtures model a cycle persisted before #2960.
function historicalGptCycle(storeRoot: string, prNumber: number, headSha: string, tier: 'T1' | 'T2' | 'T3') {
  const options = { storeRoot };
  const existing = readPackReviewAuthority(prNumber, options);
  if (existing) return existing;
  const authority = initializePackReviewAuthority({
    prNumber, headSha, tier, capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION, options,
  });
  delete authority.cycle!.gptSourceAccountingVersion;
  writeFileSync(join(storeRoot, 'authority', `pr-${prNumber}.json`), JSON.stringify(authority));
  return authority;
}

function setupHarness(storeRoot: string): void {
  process.env.OPK_VITEST_HARNESS = '1';
  process.env.PACK_REVIEWER = 'codex';
  process.env.PACK_REVIEW_BOUND_REVIEWER = 'codex';
  process.env.XDG_CONFIG_HOME = join(storeRoot, 'test-config');
  const projects = join(process.env.XDG_CONFIG_HOME, 'orchestrator-pack', 'projects');
  mkdirSync(projects, { recursive: true });
  writeFileSync(join(projects, 'orchestrator-pack.json'), JSON.stringify({
    projectId: 'orchestrator-pack', repository: 'chetwerikoff/orchestrator-pack',
    primaryRoot: process.cwd(), defaultBranch: 'main',
    orcaWorkspacePattern: '^test-only$', orchestratorTitlePattern: '^test-only$',
    browserGpt: { projectUrl: 'https://example.invalid/test-only' },
  }));
  process.env.OPK_BASE_DIR = join(storeRoot, 'base');
  process.env.OPK_REVIEW_CLAIM_DIR = join(storeRoot, 'base', 'projects', 'orchestrator-pack', 'review-start-claims');
  process.env.OPK_BOUND_ISSUE_SNAPSHOT_STORE_DIR = join(storeRoot, 'bound-issue-snapshots');
}

function cleanPayload(): string {
  return JSON.stringify({ verdict: 'clean', findingCount: 0, findings: [] });
}

function mergeCompositeReplay(targetHeadSha: string): CarryoverReplayResult {
  const sourceHeadSha = '6'.repeat(40);
  const mainSha = '7'.repeat(40);
  const mergeBaseSha = '8'.repeat(40);
  return {
    kind: 'merge_composite',
    sourceHeadSha,
    mainSha,
    targetHeadSha,
    mergeBaseSha,
    replayTreeSha: '9'.repeat(40),
    replayDigest: 'fixture-replay',
    bundle: {
      schema: 'merge-resolution-bundle/v2',
      helperVersion: 'pack-review-carryover/v2',
      sourceHeadSha,
      mainSha,
      targetHeadSha,
      mergeBaseSha,
      orderedParentShas: [sourceHeadSha, mainSha],
      gitVersion: 'fixture',
      replayConfigDigest: 'fixture-config',
      replayDigest: 'fixture-replay',
      conflictCount: 1,
      conflicts: [],
      framedBytesBase64: '',
      bundleDigest: 'fixture-bundle',
    },
  };
}

afterEach(() => {
  process.env = { ...originalEnv };
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('Issue #1826 reviewer-native replacement observation', () => {
  function gptRun(admissionStartedAtUtc: string): PackReviewRunRecord {
    return {
      schemaVersion: 1,
      id: 'prr-gpt-observation',
      runId: 'prr-gpt-observation',
      projectId: 'orchestrator-pack',
      key: `pr-1826-${HEAD}`,
      prNumber: 1826,
      targetSha: HEAD,
      headSha: HEAD,
      status: 'failed',
      latestRunStatus: 'failed',
      linkedSessionId: 'worker',
      startReason: 'automatic',
      surface: 'test',
      trustedPackRoot: process.cwd(),
      sourceRepoRoot: process.cwd(),
      automaticBudgetDisposition: 'consume',
      canonicalRepository: 'chetwerikoff/orchestrator-pack',
      accountingVersion: 'issue-1826-logical-rounds-1-1-2',
      reviewCycleId: 'cycle-1826',
      logicalRoundOrdinal: 1,
      logicalRoundCap: 2,
      resolvedReviewer: 'gpt',
      reviewRound: {
        schema: 'pack-review-gpt-round/v1',
        reviewer: 'gpt',
        tier: 'T3',
        accountingVersion: 'issue-1826-logical-rounds-1-1-2',
        roundOrdinal: 1,
        cardinality: 3,
        issueNumber: 1826,
        boundIssueSnapshotDigest: 'd'.repeat(64),
        sourceSlots: [
          {
            slotId: 'slot-01',
            ordinal: 1,
            lifecycle: 'invocation_started',
            invocationId: 'invocation-01',
            attemptOrdinal: 1,
            admissionStartedAtUtc,
            launchProfileKey: 'profile-01',
            launchCdpUrl: 'http://127.0.0.1:9222',
          },
          { slotId: 'slot-02', ordinal: 2, lifecycle: 'planned' },
          { slotId: 'slot-03', ordinal: 3, lifecycle: 'planned' },
        ],
      },
      runnerPid: process.pid,
      createdAt: admissionStartedAtUtc,
      updatedAt: admissionStartedAtUtc,
      heartbeatAtUtc: admissionStartedAtUtc,
      findings: [],
      deliveryOutcomes: {},
    };
  }

  function gptObservationDeps(input: {
    markerPresent: boolean;
    generating: boolean | 'unknown';
    replyPresent?: boolean;
    nodesTruncated?: boolean;
  }) {
    const marker = `OPKTURNV1${'a'.repeat(32)}`;
    const listTargets = async () => [{
      id: 'target-1',
      type: 'page',
      url: 'https://chatgpt.com/c/one',
      title: 'one',
      webSocketDebuggerUrl: 'ws://127.0.0.1/target-1',
    }];
    const evaluate = async () => ({
      status: 'ok',
      page_url: 'https://chatgpt.com/c/one',
      ready_state: 'complete',
      title: 'one',
      generation_in_progress: input.generating,
      nodes_truncated: input.nodesTruncated === true,
      nodes: [
        ...(input.markerPresent ? [{
          role: 'user',
          document_ordinal: 1,
          innerText: { head: `${marker} prompt`, byte_length: 64 },
        }] : []),
        ...(input.replyPresent ? [{
          role: 'assistant',
          document_ordinal: 2,
          innerText: { head: 'done', byte_length: 4 },
        }] : []),
      ],
    });
    const readObservation = () => ({
      schema: 'state-light-turn-observation/v1' as const,
      version: 1 as const,
      invocation_id: 'invocation-01',
      profile_key: 'profile-01',
      marker,
      phase: 'sent_unharvested' as const,
      send_witness: 'owned_marker' as const,
      send_count: 1,
      conversation_url: 'https://chatgpt.com/c/one',
      transitioned_at: '2026-08-30T00:00:00.000Z',
      transition_reason: 'fixture',
    });
    const resolveSourceComment = async () => ({
      kind: 'missing' as const,
      reason: 'fixture_source_comment_missing',
    });
    return {
      listTargets: listTargets as never,
      evaluate: evaluate as never,
      readObservation: readObservation as never,
      resolveSourceComment: resolveSourceComment as never,
    };
  }

  it('authorizes all-zero-send same-round replacement after exact GitHub absence without CDP observation', async () => {
    const run = gptRun('2026-08-30T00:00:00.000Z');
    run.reviewRound!.sourceSlots = [1, 2, 3].map((ordinal) => ({
      slotId: `slot-0${ordinal}`,
      ordinal,
      lifecycle: 'terminal' as const,
      invocationId: `invocation-0${ordinal}`,
      attemptOrdinal: 2,
      terminalClass: 'explicit_refusal:zero_send_collision_exhausted',
      terminalResult: { state: 'profile_busy', cause: 'profile_busy', send_count: 0 },
    }));
    let observationReads = 0;
    let cdpReads = 0;
    const observed = await observeGptPackReviewAttempt(run, Date.parse('2026-08-30T00:20:00.000Z'), {
      resolveSourceComment: (async () => ({ kind: 'missing' as const, reason: 'fixture_source_comment_missing' })) as never,
      readObservation: (() => { observationReads += 1; throw new Error('state_light_should_not_run_for_authoritative_pre_send'); }) as never,
      listTargets: (async () => { cdpReads += 1; throw new Error('cdp_should_not_run_for_authoritative_pre_send'); }) as never,
    });
    expect(observed).toMatchObject({ state: 'replacement_eligible', replacementEligible: true, replacementEligibleSlotIds: ['slot-01', 'slot-02', 'slot-03'] });
    expect(observationReads).toBe(0);
    expect(cdpReads).toBe(0);
  });

  describe('Issue #2897 missing-result partial recovery', () => {
    function partialRun(mutate: (slots: NonNullable<PackReviewRunRecord['reviewRound']>['sourceSlots']) => void = () => undefined) {
      const run = gptRun('2026-08-30T00:00:00.000Z');
      run.reviewRound!.cardinality = 2;
      run.reviewRound!.sourceSlots = [
        {
          slotId: 'slot-01', ordinal: 1, lifecycle: 'terminal', invocationId: 'invocation-00',
          attemptOrdinal: 1, terminalClass: 'complete_clean', payload: JSON.parse(cleanPayload()),
          launchProfileKey: 'profile-01', launchCdpUrl: 'http://127.0.0.1:9222',
        },
        {
          slotId: 'slot-02', ordinal: 2, lifecycle: 'terminal', invocationId: 'invocation-01',
          attemptOrdinal: 1, terminalClass: 'possible_delivery/missing_result',
          terminalResult: { kind: 'missing_terminal_result', noResend: true },
          launchProfileKey: 'profile-01', launchCdpUrl: 'http://127.0.0.1:9222',
        },
      ];
      mutate(run.reviewRound!.sourceSlots);
      return run;
    }
    const unobservable = () => ({
      ...gptObservationDeps({ markerPresent: false, generating: false }),
      readObservation: (() => { throw new Error('observation_gone'); }) as never,
    });

    it('allows one retry of the lone missing-result slot after exact GitHub absence', async () => {
      const observed = await observeGptPackReviewAttempt(partialRun(), Date.parse('2026-08-30T00:20:00.000Z'), unobservable());
      expect(observed).toMatchObject({ state: 'replacement_eligible', replacementEligible: true, replacementEligibleSlotIds: ['slot-02'] });
    });

    it('Issue #2906: a lost slot with a readable observation and a gone target is retried once', async () => {
      const now = Date.parse('2026-08-30T00:20:00.000Z');
      for (const deps of [
        { ...gptObservationDeps({ markerPresent: true, generating: false }), listTargets: (async () => []) as never },
        { ...gptObservationDeps({ markerPresent: false, generating: false }) },
      ]) {
        expect(await observeGptPackReviewAttempt(partialRun(), now, deps)).toMatchObject({
          state: 'replacement_eligible', replacementEligible: true, replacementEligibleSlotIds: ['slot-02'],
        });
      }
    });

    it('Issue #2906: a lost slot whose GitHub comment is present is hydrated, never retried', async () => {
      const observed = await observeGptPackReviewAttempt(partialRun(), Date.parse('2026-08-30T00:20:00.000Z'), {
        ...gptObservationDeps({ markerPresent: false, generating: false }),
        resolveSourceComment: (async () => ({ kind: 'credentialed' as const })) as never,
      });
      expect(observed).toMatchObject({ state: 'reply_recovery_required', replacementEligible: false });
    });

    it('never retries a slot whose GitHub census is not exactly missing', async () => {
      const observed = await observeGptPackReviewAttempt(partialRun(), Date.parse('2026-08-30T00:20:00.000Z'), {
        ...unobservable(),
        resolveSourceComment: (async () => { throw new Error('census_unavailable'); }) as never,
      });
      expect(observed).toMatchObject({ state: 'observation_unavailable', replacementEligible: false });
    });

    it('never retries a live generating owner or a replied chat', async () => {
      const generating = await observeGptPackReviewAttempt(partialRun(), Date.parse('2026-08-30T00:20:00.000Z'),
        gptObservationDeps({ markerPresent: true, generating: true }));
      expect(generating).toMatchObject({ state: 'generating', replacementEligible: false });
      const replied = await observeGptPackReviewAttempt(partialRun(), Date.parse('2026-08-30T00:20:00.000Z'),
        gptObservationDeps({ markerPresent: true, generating: false, replyPresent: true }));
      expect(replied).toMatchObject({ state: 'reply_recovery_required', replacementEligible: false });
    });

    it.each([
      ['an exhausted single retry', (slots: Array<Record<string, unknown>>) => {
        slots[1]!.attemptOrdinal = 2;
        slots[1]!.attemptHistory = [{ invocationId: 'old', attemptOrdinal: 1, terminalClass: 'possible_delivery/missing_result' }];
      }],
      ['a second unresolved source', (slots: Array<Record<string, unknown>>) => {
        slots[0]!.terminalClass = 'possible_delivery/missing_result';
        delete slots[0]!.payload;
      }],
    ] as const)('refuses recovery for %s', async (_name, mutate) => {
      const observed = await observeGptPackReviewAttempt(partialRun((slots) => mutate(slots as never)),
        Date.parse('2026-08-30T00:20:00.000Z'), unobservable());
      expect(observed?.replacementEligible).toBe(false);
    });
  });

  it('allows replacement only for an attempted action with exact affirmative no-dispatch evidence', async () => {
    const cause = 'affirmative_pre_actionability_no_dispatch';
    const run = gptRun('2026-08-30T00:00:00.000Z');
    const slot = run.reviewRound!.sourceSlots[0]!;
    slot.lifecycle = 'terminal';
    slot.terminalClass = 'send_failed:affirmative_pre_actionability_no_dispatch';
    slot.terminalResult = {
      state: 'send_failed', cause, send_attempted: true, send_count: 0,
      invocation_id: slot.invocationId, configured_profile_key: 'profile-01',
    };
    const readObservation = vi.fn(() => ({
      schema: 'state-light-turn-observation/v1' as const, version: 1 as const,
      invocation_id: slot.invocationId, profile_key: 'profile-01',
      marker: `OPKTURNV1${'a'.repeat(32)}`,
      phase: 'not_sent' as const, transition_reason: cause,
      send_count: 0, send_witness: 'none' as const, conversation_url: null,
      transitioned_at: '2026-08-30T00:00:00.000Z',
    }));
    const listTargets = vi.fn(async () => {
      throw new Error('affirmative_pre_dispatch_never_needs_cdp_observation');
    });
    const observed = await observeGptPackReviewAttempt(run, Date.parse('2026-08-30T00:01:00.000Z'), {
      ...gptObservationDeps({ markerPresent: false, generating: false }),
      readObservation: readObservation as never, listTargets: listTargets as never,
    });
    expect(observed).toMatchObject({
      state: 'replacement_eligible', replacementEligible: true,
      replacementEligibleSlotIds: ['slot-01'],
    });
    expect(readObservation).toHaveBeenCalledWith('profile-01', 'invocation-01');
    expect(listTargets).not.toHaveBeenCalled();
  });

  it.each(['dispatching', 'unreadable', 'unbound', 'wrong_identity', 'not_sent'] as const)(
    'requires affirmative exact pre-dispatch evidence for legacy zero-count terminals: %s', async (mode) => {
      const run = gptRun('2026-08-30T00:00:00.000Z');
      const slot = run.reviewRound!.sourceSlots[0]!;
      slot.lifecycle = 'terminal';
      slot.terminalClass = 'driver_error:locator_timeout';
      slot.terminalResult = {
        state: 'driver_error', cause: 'locator_timeout', send_count: 0,
        ...(mode === 'not_sent' ? { send_attempted: true } : {}),
      };
      if (mode === 'unbound') delete slot.launchProfileKey;
      const deps = gptObservationDeps({ markerPresent: true, generating: true });
      const readObservation = vi.fn(() => {
        if (mode === 'unreadable') throw new Error('fixture_observation_unavailable');
        return {
          schema: 'state-light-turn-observation/v1', version: 1, profile_key: 'profile-01',
          marker: `OPKTURNV1${'a'.repeat(32)}`, conversation_url: 'https://chatgpt.com/c/one',
          transitioned_at: '2026-08-30T00:00:00.000Z', transition_reason: 'fixture',
          phase: mode === 'not_sent' ? 'not_sent' : 'dispatching', send_count: 0, send_witness: 'none',
          invocation_id: mode === 'wrong_identity' ? 'foreign-invocation' : slot.invocationId,
        };
      });
      const observed = await observeGptPackReviewAttempt(run, Date.parse('2026-08-30T00:01:00.000Z'), {
        ...deps, readObservation: readObservation as never,
      });
      expect(observed).toMatchObject({
        state: mode === 'not_sent' || mode === 'dispatching' ? 'generating' : 'observation_unavailable',
        replacementEligible: false,
      });
      // The historical attempted-zero not_sent/locator_timeout/fixture record
      // cannot acquire affirmative no-dispatch authority by its phase alone.
      expect(observed?.replacementEligibleSlotIds).toEqual([]);
      if (mode !== 'unbound') expect(readObservation).toHaveBeenCalledWith('profile-01', 'invocation-01');
    },
  );

  it('lets exact GitHub publication override authoritative zero-send replacement', async () => {
    const run = gptRun('2026-08-30T00:00:00.000Z');
    const slot = run.reviewRound!.sourceSlots[0]!;
    slot.lifecycle = 'terminal';
    slot.terminalClass = 'explicit_refusal:zero_send_collision_exhausted';
    slot.terminalResult = { state: 'profile_busy', cause: 'profile_busy', send_count: 0 };
    delete slot.launchProfileKey;
    delete slot.launchCdpUrl;
    let cdpReads = 0;
    const observed = await observeGptPackReviewAttempt(run, Date.parse('2026-08-30T00:20:00.000Z'), {
      resolveSourceComment: (async () => ({ kind: 'credentialed' as const, payload: {}, receipt: {} })) as never,
      listTargets: (async () => { cdpReads += 1; return []; }) as never,
    });
    expect(observed).toMatchObject({ state: 'reply_recovery_required', replacementEligible: false });
    expect(cdpReads).toBe(0);
  });

  it('skips non-conversation and locator-proven foreign failures while retaining foreign-owner diagnostics', async () => {
    const marker = `OPKTURNV1${'a'.repeat(32)}`;
    const foreignMarker = `OPKTURNV1${'b'.repeat(32)}`;
    const evaluated: string[] = [];
    const observed = await observeGptPackReviewAttempt(gptRun('2026-08-30T00:00:00.000Z'), Date.parse('2026-08-30T00:01:00.000Z'), {
      resolveSourceComment: (async () => ({ kind: 'missing' as const, reason: 'fixture_source_comment_missing' })) as never,
      readObservation: (() => ({
        schema: 'state-light-turn-observation/v1' as const, version: 1 as const, invocation_id: 'invocation-01',
        profile_key: 'profile-01', marker, phase: 'sent_unharvested' as const, send_witness: 'owned_marker' as const,
        send_count: 1, conversation_url: 'https://chatgpt.com/c/one', transitioned_at: '2026-08-30T00:00:00.000Z', transition_reason: 'fixture',
      })) as never,
      listTargets: (async () => [
        { id: 'root', type: 'page', url: 'https://chatgpt.com/', title: 'ChatGPT', webSocketDebuggerUrl: 'ws://root' },
        { id: 'settings', type: 'page', url: 'https://chatgpt.com/settings', title: 'Settings', webSocketDebuggerUrl: 'ws://settings' },
        { id: 'broken', type: 'page', url: 'https://chatgpt.com/c/broken', title: 'Broken foreign', webSocketDebuggerUrl: 'ws://broken' },
        { id: 'foreign', type: 'page', url: 'https://chatgpt.com/c/foreign', title: 'Foreign owner', webSocketDebuggerUrl: 'ws://foreign' },
        { id: 'owned', type: 'page', url: 'https://chatgpt.com/c/one', title: 'Owned', webSocketDebuggerUrl: 'ws://owned' },
      ]) as never,
      evaluate: (async (target: { normalized_url?: string }) => {
        evaluated.push(String(target.normalized_url));
        if (target.normalized_url?.endsWith('/c/broken')) throw new Error('foreign_read_failed');
        const isOwned = target.normalized_url?.endsWith('/c/one');
        return { status: 'ok', generation_in_progress: !isOwned, nodes_truncated: false, nodes: [
          { role: 'user', document_ordinal: 1, innerText: { head: `${isOwned ? marker : foreignMarker} prompt`, byte_length: 64 } },
        ] };
      }) as never,
    });
    expect(observed).toMatchObject({ state: 'replacement_eligible', replacementEligible: true });
    expect(evaluated).not.toContain('https://chatgpt.com');
    expect(observed?.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ surfaceClass: 'listing', cause: 'surface_skipped' }),
      expect.objectContaining({ surfaceClass: 'non_chat', cause: 'surface_skipped' }),
      expect.objectContaining({ surfaceClass: 'ownership_unknown', title: 'Broken foreign', cause: 'ownership_ambiguous' }),
      expect.objectContaining({ surfaceClass: 'foreign_chat', title: 'Foreign owner', cause: 'foreign_owner' }),
      expect.objectContaining({ surfaceClass: 'owned_conversation', title: 'Owned', cause: 'owned_marker' }),
    ]));
    const foreignOwner = observed?.diagnostics?.find((item) => item.cause === 'foreign_owner')?.foreignOwner;
    expect(foreignOwner).toMatch(/^foreign_owner:[0-9a-f]{12}$/u);
    expect(foreignOwner).not.toContain(foreignMarker);
  });

  it('keeps a successful census without the exact owned marker observation-unavailable', async () => {
    const observed = await observeGptPackReviewAttempt(gptRun('2026-08-30T00:00:00.000Z'), Date.parse('2026-08-30T00:01:00.000Z'),
      gptObservationDeps({ markerPresent: false, generating: false }));
    expect(observed).toMatchObject({ state: 'observation_unavailable', replacementEligible: false });
    expect(observed?.diagnostics).toEqual(expect.arrayContaining([
      expect.objectContaining({ surfaceClass: 'foreign_chat', cause: 'foreign_conversation' }),
    ]));
  });

  it('fails closed with ownership_unknown when a legacy no-locator conversation cannot be inspected', async () => {
    const deps = gptObservationDeps({ markerPresent: false, generating: false });
    const observed = await observeGptPackReviewAttempt(gptRun('2026-08-30T00:00:00.000Z'), Date.parse('2026-08-30T00:01:00.000Z'), {
      ...deps,
      readObservation: (() => ({ ...deps.readObservation(), conversation_url: undefined })) as never,
      evaluate: (async () => { throw new Error('legacy_conversation_unreadable'); }) as never,
    });
    expect(observed).toMatchObject({ state: 'observation_unavailable', replacementEligible: false });
    expect(observed?.diagnostics).toEqual(expect.arrayContaining([expect.objectContaining({ surfaceClass: 'ownership_unknown', cause: 'ownership_ambiguous' })]));
  });

  it('keeps duplicate exact markers ambiguous even when one conversation is the retained locator', async () => {
    const marker = `OPKTURNV1${'a'.repeat(32)}`;
    const observed = await observeGptPackReviewAttempt(gptRun('2026-08-30T00:00:00.000Z'), Date.parse('2026-08-30T00:01:00.000Z'), {
      resolveSourceComment: (async () => ({ kind: 'missing' as const, reason: 'fixture_source_comment_missing' })) as never,
      readObservation: (() => ({
        schema: 'state-light-turn-observation/v1' as const, version: 1 as const, invocation_id: 'invocation-01',
        profile_key: 'profile-01', marker, phase: 'sent_unharvested' as const, send_witness: 'owned_marker' as const,
        send_count: 1, conversation_url: 'https://chatgpt.com/c/one', transitioned_at: '2026-08-30T00:00:00.000Z', transition_reason: 'fixture',
      })) as never,
      listTargets: (async () => [
        { id: 'one', type: 'page', url: 'https://chatgpt.com/c/one', title: 'One', webSocketDebuggerUrl: 'ws://one' },
        { id: 'two', type: 'page', url: 'https://chatgpt.com/c/two', title: 'Two', webSocketDebuggerUrl: 'ws://two' },
      ]) as never,
      evaluate: (async () => ({ status: 'ok', generation_in_progress: false, nodes_truncated: false, nodes: [
        { role: 'user', document_ordinal: 1, innerText: { head: `${marker} prompt`, byte_length: 64 } },
      ] })) as never,
    });
    expect(observed).toMatchObject({ state: 'ownership_ambiguous', replacementEligible: false });
  });

  it('does not replace a Browser GPT turn that is still generating before 15 minutes', async () => {
    const start = Date.parse('2026-08-30T00:00:00.000Z');
    const observed = await observeGptPackReviewAttempt(
      gptRun(new Date(start).toISOString()),
      start + 14 * 60_000,
      gptObservationDeps({ markerPresent: true, generating: true }),
    );
    expect(observed).toMatchObject({ state: 'generating', replacementEligible: false });
  });

  it('Issue #2719: keeps a Browser GPT turn still generating after 15 minutes visible and non-replaceable', async () => {
    const start = Date.parse('2026-08-30T00:00:00.000Z');
    const observed = await observeGptPackReviewAttempt(
      gptRun(new Date(start).toISOString()),
      start + 15 * 60_000,
      gptObservationDeps({ markerPresent: true, generating: true }),
    );
    // Elapsed time alone never proves zero-send; a possibly delivered source stays observed.
    expect(observed).toMatchObject({
      state: 'generating', replacementEligible: false, generationAgeCeilingExceeded: true, elapsedMs: 15 * 60_000,
    });
  });

  it('Issue #2719: never admits a still-generating GPT source slot on its age alone', async () => {
    const now = Date.parse('2026-08-30T00:15:10.000Z');
    const run = gptRun('2026-08-30T00:00:00.000Z');
    run.reviewRound!.sourceSlots = [
      {
        slotId: 'slot-01',
        ordinal: 1,
        lifecycle: 'invocation_started',
        invocationId: 'invocation-01',
        attemptOrdinal: 1,
        admissionStartedAtUtc: '2026-08-30T00:00:00.000Z',
        launchProfileKey: 'profile-01',
        launchCdpUrl: 'http://127.0.0.1:9222',
      },
      {
        slotId: 'slot-02',
        ordinal: 2,
        lifecycle: 'invocation_started',
        invocationId: 'invocation-02',
        attemptOrdinal: 1,
        admissionStartedAtUtc: '2026-08-30T00:00:30.000Z',
        launchProfileKey: 'profile-02',
        launchCdpUrl: 'http://127.0.0.1:9222',
      },
      {
        slotId: 'slot-03',
        ordinal: 3,
        lifecycle: 'terminal',
        invocationId: 'invocation-03',
        attemptOrdinal: 1,
        terminalClass: 'complete_clean',
      },
    ];
    const markers: Record<string, string> = {
      'invocation-01': 'OPKTURNV1' + '1'.repeat(32),
      'invocation-02': 'OPKTURNV1' + '2'.repeat(32),
    };
    const targets = [
      {
        id: 'target-1',
        type: 'page',
        url: 'https://chatgpt.com/c/one',
        title: 'one',
        webSocketDebuggerUrl: 'ws://127.0.0.1/target-1',
      },
      {
        id: 'target-2',
        type: 'page',
        url: 'https://chatgpt.com/c/two',
        title: 'two',
        webSocketDebuggerUrl: 'ws://127.0.0.1/target-2',
      },
    ];
    const observed = await observeGptPackReviewAttempt(run, now, {
      listTargets: (async () => targets) as never,
      evaluate: (async (target: { normalized_url?: string }) => {
        const invocationId = target.normalized_url?.endsWith('/one') ? 'invocation-01' : 'invocation-02';
        return {
          status: 'ok',
          generation_in_progress: true,
          nodes_truncated: false,
          nodes: [{
            role: 'user',
            document_ordinal: 1,
            innerText: { head: markers[invocationId] + ' prompt', byte_length: 64 },
          }],
        };
      }) as never,
      readObservation: ((_: string, invocationId: string) => ({
        schema: 'state-light-turn-observation/v1' as const,
        version: 1 as const,
        invocation_id: invocationId,
        profile_key: invocationId === 'invocation-01' ? 'profile-01' : 'profile-02',
        marker: markers[invocationId],
        phase: 'sent_unharvested' as const,
        send_witness: 'owned_marker' as const,
        send_count: 1,
        conversation_url: invocationId === 'invocation-01'
          ? 'https://chatgpt.com/c/one'
          : 'https://chatgpt.com/c/two',
        transitioned_at: invocationId === 'invocation-01'
          ? '2026-08-30T00:00:00.000Z'
          : '2026-08-30T00:00:30.000Z',
        transition_reason: 'fixture',
      })) as never,
      resolveSourceComment: (async () => ({
        kind: 'missing' as const,
        reason: 'fixture_source_comment_missing',
      })) as never,
    });

    expect(observed).toMatchObject({ state: 'generating', replacementEligible: false });
    expect(observed?.replacementEligibleSlotIds ?? []).toEqual([]);
  });

  it('continues never-sent GPT slots as initial-launch work after a stagger crash', async () => {
    const run = gptRun('2026-08-30T00:00:00.000Z');
    run.reviewRound!.sourceSlots = [
      {
        slotId: 'slot-01',
        ordinal: 1,
        lifecycle: 'terminal',
        invocationId: 'invocation-01',
        attemptOrdinal: 1,
        terminalClass: 'complete_clean',
      },
      {
        slotId: 'slot-02',
        ordinal: 2,
        lifecycle: 'terminal',
        terminalClass: 'pre_launch_interrupted',
      },
      {
        slotId: 'slot-03',
        ordinal: 3,
        lifecycle: 'planned',
      },
    ];

    const observed = await observeGptPackReviewAttempt(run);
    expect(observed).toMatchObject({
      state: 'continuation_eligible',
      replacementEligible: false,
      initialLaunchSlotIds: ['slot-02', 'slot-03'],
      replacementEligibleSlotIds: [],
    });
  });

  it('checks exact GitHub publication before consulting direct CDP replacement evidence', async () => {
    const start = Date.parse('2026-08-30T00:00:00.000Z');
    let cdpReads = 0;
    const observed = await observeGptPackReviewAttempt(
      gptRun(new Date(start).toISOString()),
      start + 20 * 60_000,
      {
        ...gptObservationDeps({ markerPresent: true, generating: true }),
        listTargets: (async () => {
          cdpReads += 1;
          return [];
        }) as never,
        resolveSourceComment: (async () => ({
          kind: 'credentialed',
          payload: {},
          receipt: {},
        })) as never,
      },
    );
    expect(observed).toMatchObject({ state: 'reply_recovery_required', replacementEligible: false });
    expect(cdpReads).toBe(0);
  });

  it('does not authorize replacement from a truncated all-tab message census', async () => {
    const start = Date.parse('2026-08-30T00:00:00.000Z');
    const observed = await observeGptPackReviewAttempt(
      gptRun(new Date(start).toISOString()),
      start + 20 * 60_000,
      gptObservationDeps({ markerPresent: false, generating: false, nodesTruncated: true }),
    );
    expect(observed).toMatchObject({ state: 'observation_unavailable', replacementEligible: false });
  });
  it('requires recovery of an attributable finished reply instead of replacement', async () => {
    const start = Date.parse('2026-08-30T00:00:00.000Z');
    const observed = await observeGptPackReviewAttempt(
      gptRun(new Date(start).toISOString()),
      start + 60_000,
      gptObservationDeps({ markerPresent: true, generating: false, replyPresent: true }),
    );
    expect(observed).toMatchObject({ state: 'reply_recovery_required', replacementEligible: false });
  });

  it('uses the live fallback Claude child after same-run active-binding rollover until its own ceiling', async () => {
    if (process.platform === 'win32') return;
    const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
    const firstStartedAt = '2026-08-30T00:00:00.000Z';
    const fallbackStartedAt = '2026-08-30T00:05:00.000Z';
    let resolveFirstPid!: (pid: number) => void;
    const firstPidReady = new Promise<number>((resolve) => { resolveFirstPid = resolve; });
    const firstResult = runProcess({
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      allowEmptyStdout: true,
      onSpawn: resolveFirstPid,
    });
    const firstPid = await firstPidReady;

    const run = gptRun(firstStartedAt);
    run.reviewRound = undefined;
    run.resolvedReviewer = 'claude';
    run.nativeAttempt = {
      schema: 'pack-review-native-attempt/v1',
      reviewer: 'claude',
      invocationOrdinal: 1,
      startedAtUtc: firstStartedAt,
      effectiveBudgetMs: 30 * 60_000,
      wrapperPid: firstPid,
      processGroupId: firstPid,
      childPid: firstPid,
      childProcessGroupId: firstPid,
      childStartedAtUtc: firstStartedAt,
    };

    process.kill(-firstPid, 'SIGKILL');
    await firstResult;

    let resolveFallbackPid!: (pid: number) => void;
    const fallbackPidReady = new Promise<number>((resolve) => { resolveFallbackPid = resolve; });
    const fallbackResult = runProcess({
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      allowEmptyStdout: true,
      onSpawn: resolveFallbackPid,
    });
    const fallbackPid = await fallbackPidReady;
    try {
      run.nativeAttempt = {
        schema: 'pack-review-native-attempt/v1',
        reviewer: 'claude',
        invocationOrdinal: 2,
        startedAtUtc: fallbackStartedAt,
        effectiveBudgetMs: 30 * 60_000,
        wrapperPid: fallbackPid,
        processGroupId: fallbackPid,
        childPid: fallbackPid,
        childProcessGroupId: fallbackPid,
        childStartedAtUtc: fallbackStartedAt,
      };

      expect(observeNativePackReviewAttempt(run, Date.parse(fallbackStartedAt) + 14 * 60_000))
        .toMatchObject({
          reviewer: 'claude',
          state: 'running',
          replacementEligible: false,
          nativeReplacementCeilingMs: 15 * 60_000,
        });
      expect(observeNativePackReviewAttempt(run, Date.parse(fallbackStartedAt) + 15 * 60_000))
        .toMatchObject({
          reviewer: 'claude',
          state: 'running',
          replacementEligible: true,
          nativeReplacementCeilingMs: 15 * 60_000,
        });
    } finally {
      try { process.kill(-fallbackPid, 'SIGKILL'); } catch { /* already gone */ }
      await fallbackResult;
    }
  });
  it('keeps factual native unavailability but releases replacement at the persisted ceiling', () => {
    const run = gptRun('2026-08-30T00:00:00.000Z');
    run.reviewRound = undefined;
    run.resolvedReviewer = 'claude';
    run.nativeAttempt = {
      schema: 'pack-review-native-attempt/v1',
      reviewer: 'claude',
      invocationOrdinal: 2,
      startedAtUtc: '2026-08-30T00:00:00.000Z',
      effectiveBudgetMs: 30 * 60_000,
      wrapperPid: process.pid,
    };
    expect(observeNativePackReviewAttempt(run, Date.parse('2026-08-30T00:14:00.000Z')))
      .toMatchObject({ state: 'observation_unavailable', replacementEligible: false });
    expect(observeNativePackReviewAttempt(run, Date.parse('2026-08-30T00:15:00.000Z')))
      .toMatchObject({ state: 'observation_unavailable', replacementEligible: true });
  });
});


describe('Issue #2474 Claude same-ordinal child rollover and original budget', () => {
  it('records both real child frames and observes the newest live group without resetting the clock', async () => {
    if (process.platform === 'win32') return;
    const root = mkdtempSync(join(tmpdir(), 'pack-review-2474-children-'));
    roots.push(root);
    const storeRoot = join(root, 'store');
    setupHarness(storeRoot);
    const started = '2026-10-10T00:00:00.000Z';
    const repairedAt = '2026-10-10T00:09:00.000Z';
    const run = createPackReviewRun({
      projectId: 'orchestrator-pack', storeRoot, prNumber: 2474,
      headSha: HEAD, trustedPackRoot: process.cwd(), sourceRepoRoot: process.cwd(),
      canonicalRepository: 'chetwerikoff/orchestrator-pack', resolvedReviewer: 'claude',
    });
    const runId = run.run.id;
    updatePackReviewRun(runId, {
      nativeAttempt: {
        schema: 'pack-review-native-attempt/v1', reviewer: 'claude',
        invocationOrdinal: 1, startedAtUtc: started,
        effectiveBudgetMs: 10 * 60_000, wrapperPid: process.pid,
      },
    }, { projectId: 'orchestrator-pack', storeRoot });
    const binding = { runId, projectId: 'orchestrator-pack', storeRoot, invocationOrdinal: 1 };
    const initial = {
      schema: 'pack-review-native-child/v1', runId,
      reviewer: 'claude', pid: 91_001, processGroupId: 91_001, startedAtUtc: started,
    };
    expect(recordClaudeNativeChildFrame(initial, { ...binding, invocationOrdinal: 2 })).toBe(false);
    expect(recordClaudeNativeChildFrame({ ...initial, reviewer: 'codex' }, binding)).toBe(false);
    expect(recordClaudeNativeChildFrame(initial, binding)).toBe(true);

    // Start a private detached synthetic group; no live Claude or external review.
    // Using the existing process primitive keeps the group observation factual.
    let resolvePid!: (pid: number) => void;
    const spawned = new Promise<number>((resolve) => { resolvePid = resolve; });
    const childExit = runProcess({
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      allowEmptyStdout: true,
      onSpawn: resolvePid,
    });
    const activePid = await spawned;
    try {
      expect(recordClaudeNativeChildFrame({
        ...initial, pid: activePid, processGroupId: activePid, startedAtUtc: repairedAt,
      }, binding)).toBe(true);
      const persisted = getPackReviewRun(runId, { projectId: 'orchestrator-pack', storeRoot })!;
      expect(persisted.nativeAttempt).toMatchObject({
        reviewer: 'claude', invocationOrdinal: 1,
        startedAtUtc: started, childStartedAtUtc: repairedAt,
        childPid: activePid, childProcessGroupId: activePid,
      });
      expect(observeNativePackReviewAttempt(persisted, Date.parse(started) + 9 * 60_000))
        .toMatchObject({
          reviewer: 'claude', state: 'running', elapsedMs: 9 * 60_000,
          nativeReplacementCeilingMs: 600_000, replacementEligible: false,
        });
      expect(observeNativePackReviewAttempt(persisted, Date.parse(started) + 10 * 60_000))
        .toMatchObject({
          reviewer: 'claude', state: 'running', elapsedMs: 600_000,
          replacementEligible: true,
        });
      process.kill(-activePid, 'SIGKILL');
      await childExit;
      expect(observeNativePackReviewAttempt(persisted, Date.parse(started) + 9 * 60_000 + 1))
        .toMatchObject({ state: 'stopped', replacementEligible: true, elapsedMs: 540_001 });
    } finally {
      try { process.kill(-activePid, 'SIGKILL'); } catch { /* already stopped */ }
      await childExit;
    }
  });

  it('keeps ordinal-2 conflict fallback independently armed and does not alter Codex clock behavior', async () => {
    if (process.platform === 'win32') return;
    const start = '2026-10-10T00:00:00.000Z';
    const arm2 = '2026-10-10T00:05:00.000Z';
    const repair2 = '2026-10-10T00:09:00.000Z';
    let resolvePid!: (pid: number) => void;
    const spawned = new Promise<number>((resolve) => { resolvePid = resolve; });
    const childExit = runProcess({
      command: process.execPath,
      args: ['-e', 'setInterval(() => {}, 1000)'],
      allowEmptyStdout: true,
      onSpawn: resolvePid,
    });
    const pid = await spawned;
    try {
      const base = {
        nativeAttempt: {
          schema: 'pack-review-native-attempt/v1', reviewer: 'claude',
          invocationOrdinal: 2, startedAtUtc: arm2,
          childStartedAtUtc: repair2, effectiveBudgetMs: 600_000,
          wrapperPid: pid, processGroupId: pid,
          childPid: pid, childProcessGroupId: pid,
        },
      } as PackReviewRunRecord;
      expect(observeNativePackReviewAttempt(base, Date.parse(arm2) + 9 * 60_000))
        .toMatchObject({ state: 'running', replacementEligible: false, elapsedMs: 540_000 });
      expect(observeNativePackReviewAttempt(base, Date.parse(arm2) + 10 * 60_000))
        .toMatchObject({ state: 'running', replacementEligible: true, elapsedMs: 600_000 });
      base.nativeAttempt = {
        ...base.nativeAttempt!, reviewer: 'codex', invocationOrdinal: 1,
        startedAtUtc: start, processGroupId: pid,
      };
      expect(observeNativePackReviewAttempt(base, Date.parse(start) + 10 * 60_000))
        .toMatchObject({ reviewer: 'codex', state: 'running', replacementEligible: false, elapsedMs: 60_000 });
    } finally {
      try { process.kill(-pid, 'SIGKILL'); } catch { /* already stopped */ }
      await childExit;
    }
  });

  it('keeps an accepted Claude T2 fixture to one logical review round on the same head', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pack-review-2474-round-'));
    roots.push(root);
    const storeRoot = join(root, 'store');
    setupHarness(storeRoot);
    const prNumber = 2474;
    const options = { storeRoot };
    const common = {
      projectId: 'orchestrator-pack', storeRoot, sourceRepoRoot: process.cwd(),
      prNumber, headSha: HEAD, claimMode: 'preacquired' as const,
      fixtureCurrentPrHeadSha: HEAD, fixturePostReviewHeadSha: HEAD,
      fixturePrState: 'OPEN' as const,
      fixturePrBody: 'Closes #2474', fixturePostReviewPrBody: 'Closes #2474',
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack', fixtureIssueNumber: 2474,
      fixtureIssueTitle: "[T2] Accepted reviewer fixture", fixtureIssueBody: '```complexity-tier\ntier: T2\n```',
      fixtureReviewStdout: cleanPayload(), fixtureGithubReviewId: 247401,
      fixtureReviewerLayerOverrides: { Process: 'claude', User: 'claude' },
      fixtureEmulateWin32Selector: true,
      fixtureRequiredStatusWriter: async () => {},
      fixtureWorkerNotifier: async () => ({ state: 'delivered' as const, reason: 'fixture' }),
    };
    const one = await startPackReview(common);
    expect(one).toMatchObject({ ok: true, created: true });
    expect(readPackReviewAuthority(prNumber, options)?.cycle?.consumedRoundOrdinals).toEqual([1]);
    await startPackReview(common);
    expect(readPackReviewAuthority(prNumber, options)?.cycle?.consumedRoundOrdinals).toEqual([1]);
  });
});

describe('Issue #1826 native initial pre-spawn binding', () => {
  it('keeps a bounded retry clock if the runner dies after initial arm but before onSpawn', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'pack-review-1826-initial-pre-spawn-'));
    roots.push(parent);
    const storeRoot = join(parent, 'store');
    setupHarness(storeRoot);
    const prNumber = 1830;
    const head = '6'.repeat(40);
    let armedRunId = '';

    const crashed = await startPackReview({
      projectId: 'orchestrator-pack',
      storeRoot,
      sourceRepoRoot: process.cwd(),
      prNumber,
      headSha: head,
      claimMode: 'preacquired',
      fixtureCurrentPrHeadSha: head,
      fixturePostReviewHeadSha: head,
      fixturePrState: 'OPEN',
      fixturePrBody: 'Closes #' + prNumber,
      fixturePostReviewPrBody: 'Closes #' + prNumber,
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
      fixtureIssueNumber: prNumber,
      fixtureIssueTitle: "[T3] Multi-round review fixture", fixtureIssueBody: '```complexity-tier\ntier: T3\nadvisory-prior: T3\n```',
      fixtureReviewStdout: cleanPayload(),
      fixtureReviewerLayerOverrides: { Process: 'codex', User: 'codex' },
      fixtureEmulateWin32Selector: true,
      fixtureRequiredStatusWriter: async () => {},
      fixtureWorkerNotifier: async () => ({ state: 'delivered' as const, reason: 'fixture' }),
      fixtureAfterNativeInitialArmed: async (run) => {
        armedRunId = run.id;
        throw new Error('fixture_crash_after_initial_arm');
      },
    });

    expect(crashed).toMatchObject({
      ok: false,
      created: true,
      reason: 'fixture_crash_after_initial_arm',
      runId: armedRunId,
    });
    expect(armedRunId).not.toBe('');

    const persisted = getPackReviewRun(armedRunId, { projectId: 'orchestrator-pack', storeRoot });
    expect(persisted?.nativeAttempt).toMatchObject({
      reviewer: 'codex',
      invocationOrdinal: 1,
      effectiveBudgetMs: expect.any(Number),
    });
    expect(persisted?.nativeAttempt?.wrapperPid).toBeUndefined();
    expect(persisted?.nativeAttempt?.processGroupId).toBeUndefined();

    const armedAtMs = Date.parse(persisted!.nativeAttempt!.startedAtUtc);
    const nativeCeilingMs = Math.min(persisted!.nativeAttempt!.effectiveBudgetMs, 15 * 60_000);
    expect(observeNativePackReviewAttempt(persisted!, armedAtMs + nativeCeilingMs - 1))
      .toMatchObject({
        state: 'observation_unavailable',
        replacementEligible: false,
        nativeReplacementCeilingMs: nativeCeilingMs,
      });
    expect(observeNativePackReviewAttempt(persisted!, armedAtMs + nativeCeilingMs))
      .toMatchObject({
        state: 'observation_unavailable',
        replacementEligible: true,
        nativeReplacementCeilingMs: nativeCeilingMs,
      });
  });
});

describe('Issue #1826 native fallback pre-spawn binding', () => {
  it('keeps a bounded retry clock if the runner dies after fallback rollover but before onSpawn', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'pack-review-1826-fallback-pre-spawn-'));
    roots.push(parent);
    const storeRoot = join(parent, 'store');
    setupHarness(storeRoot);
    process.env.PACK_REVIEW_BOUND_REVIEWER = 'claude';
    const prNumber = 1829;
    const head = '5'.repeat(40);
    let armedRunId = '';

    const crashed = await startPackReview({
      projectId: 'orchestrator-pack',
      storeRoot,
      sourceRepoRoot: process.cwd(),
      prNumber,
      headSha: head,
      claimMode: 'preacquired',
      fixtureCurrentPrHeadSha: head,
      fixturePostReviewHeadSha: head,
      fixturePrState: 'OPEN',
      fixturePrBody: 'Closes #' + prNumber,
      fixturePostReviewPrBody: 'Closes #' + prNumber,
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
      fixtureIssueNumber: prNumber,
      fixtureIssueTitle: "[T3] Carryover round fixture", fixtureIssueBody: '```complexity-tier\ntier: T3\nadvisory-prior: T3\n```',
      fixtureCarryoverReplay: mergeCompositeReplay(head),
      fixtureCarryoverSourceCleanRunId: 'fixture-source-clean',
      fixtureFocusedResolutionBundleDigest: 'wrong-bundle',
      fixtureReviewStdout: cleanPayload(),
      fixtureFallbackReviewStdout: cleanPayload(),
      fixtureReviewerLayerOverrides: { Process: 'claude', User: 'claude' },
      fixtureEmulateWin32Selector: true,
      fixtureRequiredStatusWriter: async () => {},
      fixtureWorkerNotifier: async () => ({ state: 'delivered' as const, reason: 'fixture' }),
      fixtureAfterNativeFallbackArmed: async (run) => {
        armedRunId = run.id;
        throw new Error('fixture_crash_after_fallback_arm');
      },
    });
    expect(crashed).toMatchObject({
      ok: false,
      created: true,
      reason: 'fixture_crash_after_fallback_arm',
      runId: armedRunId,
    });

    expect(armedRunId).not.toBe('');
    const persisted = getPackReviewRun(armedRunId, { projectId: 'orchestrator-pack', storeRoot });
    expect(persisted?.nativeAttempt).toMatchObject({
      reviewer: 'claude',
      invocationOrdinal: 2,
      effectiveBudgetMs: expect.any(Number),
    });
    expect(persisted?.nativeAttempt?.wrapperPid).toBeUndefined();
    expect(persisted?.nativeAttempt?.processGroupId).toBeUndefined();
    expect(persisted?.nativeAttempt?.childProcessGroupId).toBeUndefined();

    const armedAtMs = Date.parse(persisted!.nativeAttempt!.startedAtUtc);
    const nativeCeilingMs = Math.min(persisted!.nativeAttempt!.effectiveBudgetMs, 15 * 60_000);
    expect(nativeCeilingMs).toBeGreaterThan(0);
    expect(observeNativePackReviewAttempt(persisted!, armedAtMs + nativeCeilingMs - 1))
      .toMatchObject({
        state: 'observation_unavailable',
        replacementEligible: false,
        nativeReplacementCeilingMs: nativeCeilingMs,
      });
    expect(observeNativePackReviewAttempt(persisted!, armedAtMs + nativeCeilingMs))
      .toMatchObject({
        state: 'observation_unavailable',
        replacementEligible: true,
        nativeReplacementCeilingMs: nativeCeilingMs,
      });
  });
});

describe('Issue #1826 logical-round smoke independence', () => {
  it('admits T3 round 2 on the same head without requiring a second worker smoke', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'pack-review-1826-round2-smoke-'));
    roots.push(parent);
    const storeRoot = join(parent, 'store');
    setupHarness(storeRoot);
    const head1 = '1'.repeat(40);
    const head2 = head1;
    const prNumber = 1826;
    const issueBody = [
      '```complexity-tier\ntier: T3\nadvisory-prior: T3\n```',
      '```smoke-test-plan\nscenarios:\n  - action: exact head smoke | expected: PASS\n```',
    ].join('\n\n');
    const options = { storeRoot };
    initializePackReviewAuthority({
      prNumber,
      headSha: head1,
      tier: 'T3',
      capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      options,
    });

    const round1 = await startPackReview({
      projectId: 'orchestrator-pack',
      storeRoot,
      sourceRepoRoot: process.cwd(),
      prNumber,
      headSha: head1,
      claimMode: 'preacquired',
      fixtureCurrentPrHeadSha: head1,
      fixturePostReviewHeadSha: head1,
      fixturePrState: 'OPEN',
      fixturePrBody: 'Closes #1826',
      fixturePostReviewPrBody: 'Closes #1826',
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
      fixtureIssueNumber: 1826,
      fixtureIssueTitle: "[T3] Same-head two rounds fixture", fixtureIssueBody: issueBody,
      fixtureReviewStdout: cleanPayload(),
      fixtureGithubReviewId: 182601,
      fixtureReviewerLayerOverrides: { Process: 'codex', User: 'codex' },
      fixtureEmulateWin32Selector: true,
      fixtureRequiredStatusWriter: async () => {},
      fixtureWorkerNotifier: async () => ({ state: 'delivered' as const, reason: 'fixture' }),
    });
    expect(round1).toMatchObject({ ok: true, created: true });
    expect(readPackReviewAuthority(prNumber, options)?.cycle?.consumedRoundOrdinals).toEqual([1]);

    const round2 = await startPackReview({
      projectId: 'orchestrator-pack',
      storeRoot,
      sourceRepoRoot: process.cwd(),
      prNumber,
      headSha: head2,
      claimMode: 'preacquired',
      fixtureCurrentPrHeadSha: head2,
      fixturePostReviewHeadSha: head2,
      fixturePrState: 'OPEN',
      fixturePrBody: 'Closes #1826',
      fixturePostReviewPrBody: 'Closes #1826',
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
      fixtureIssueNumber: 1826,
      fixtureIssueTitle: "[T3] Second round fixture", fixtureIssueBody: issueBody,
      fixtureReviewStdout: cleanPayload(),
      fixtureGithubReviewId: 182602,
      fixtureReviewerLayerOverrides: { Process: 'codex', User: 'codex' },
      fixtureEmulateWin32Selector: true,
      fixtureRequiredStatusWriter: async () => {},
      fixtureWorkerNotifier: async () => ({ state: 'delivered' as const, reason: 'fixture' }),
    });

    expect(round2).toMatchObject({ ok: true, created: true });
    const finalAuthority = readPackReviewAuthority(prNumber, options);
    expect(finalAuthority?.cycle?.consumedRoundOrdinals).toEqual([1, 2]);
    expect(finalAuthority?.cycle?.reviewStageComplete).toBe(true);
    expect(finalAuthority?.smokeOrdering).toBeUndefined();
  });
  it('blocks same-head T3 round 2 findings but admits round 2 after a strict descendant', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'pack-review-1826-round1-findings-gate-'));
    roots.push(parent);
    const storeRoot = join(parent, 'store');
    setupHarness(storeRoot);
    const head = '5'.repeat(40);
    const prNumber = 1829;
    const issueBody = [
      '```complexity-tier\ntier: T3\nadvisory-prior: T3\n```',
      '```smoke-test-plan\nscenarios:\n  - action: exact head smoke | expected: PASS\n```',
    ].join('\n\n');
    const options = { storeRoot };
    initializePackReviewAuthority({
      prNumber,
      headSha: head,
      tier: 'T3',
      capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      options,
    });

    const common = {
      projectId: 'orchestrator-pack',
      storeRoot,
      sourceRepoRoot: process.cwd(),
      prNumber,
      headSha: head,
      claimMode: 'preacquired' as const,
      fixtureCurrentPrHeadSha: head,
      fixturePostReviewHeadSha: head,
      fixturePrState: 'OPEN' as const,
      fixturePrBody: `Closes #${prNumber}`,
      fixturePostReviewPrBody: `Closes #${prNumber}`,
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
      fixtureIssueNumber: prNumber,
      fixtureIssueTitle: "[T3] Findings descendant fixture", fixtureIssueBody: issueBody,
      fixtureReviewerLayerOverrides: { Process: 'codex', User: 'codex' },
      fixtureEmulateWin32Selector: true,
      fixtureRequiredStatusWriter: async () => {},
      fixtureWorkerNotifier: async () => ({ state: 'delivered' as const, reason: 'fixture' }),
    };
    const round1 = await startPackReview({
      ...common,
      fixtureReviewStdout: JSON.stringify({
        verdict: 'findings',
        findingCount: 1,
        findings: [{ severity: 'blocking', title: 'round one finding' }],
      }),
      fixtureGithubReviewId: 182901,
    });
    expect(round1).toMatchObject({ ok: true, created: true });
    expect(readPackReviewAuthority(prNumber, options)?.cycle).toMatchObject({
      state: 'open_findings',
      consumedRoundOrdinals: [1],
    });

    const round2 = await startPackReview({
      ...common,
      fixtureReviewStdout: cleanPayload(),
      fixtureGithubReviewId: 182902,
    });
    expect(round2).toMatchObject({
      ok: false,
      created: false,
      reason: 'prior_round_findings_unresolved',
      httpStatus: 409,
    });
    expect(readPackReviewAuthority(prNumber, options)?.cycle?.consumedRoundOrdinals).toEqual([1]);

    const descendant = '6'.repeat(40);
    const descendantRound2 = await startPackReview({
      ...common,
      headSha: descendant,
      fixtureCurrentPrHeadSha: descendant,
      fixturePostReviewHeadSha: descendant,
      fixtureReviewCompareStatus: 'ahead',
      fixtureReviewStdout: cleanPayload(),
      fixtureGithubReviewId: 182903,
    });
    expect(descendantRound2).toMatchObject({ ok: true, created: true });
    expect(readPackReviewAuthority(prNumber, options)?.cycle).toMatchObject({
      state: 'closed',
      consumedRoundOrdinals: [1, 2],
      reviewStageComplete: true,
    });
  });
  it('Issue #2767: admits round 2 on a verified rebased head but refuses same-head and unverified ancestry', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'pack-review-2767-rebased-head-'));
    roots.push(parent);
    const storeRoot = join(parent, 'store');
    setupHarness(storeRoot);
    const findingsHead = '7'.repeat(40);
    const rebasedHead = '8'.repeat(40);
    const prNumber = 2767;
    const issueBody = [
      '```complexity-tier\ntier: T3\nadvisory-prior: T3\n```',
      '```smoke-test-plan\nscenarios:\n  - action: review rebased head | expected: PASS\n```',
    ].join('\n\n');
    const options = { storeRoot };
    initializePackReviewAuthority({
      prNumber, headSha: findingsHead, tier: 'T3',
      capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION, options,
    });
    const common = {
      projectId: 'orchestrator-pack',
      storeRoot,
      sourceRepoRoot: process.cwd(),
      prNumber,
      headSha: findingsHead,
      claimMode: 'preacquired' as const,
      fixtureCurrentPrHeadSha: findingsHead,
      fixturePostReviewHeadSha: findingsHead,
      fixturePrState: 'OPEN' as const,
      fixturePrBody: `Closes #${prNumber}`,
      fixturePostReviewPrBody: `Closes #${prNumber}`,
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
      fixtureIssueNumber: prNumber,
      fixtureIssueTitle: '[T3] Rebased head fixture', fixtureIssueBody: issueBody,
      fixtureReviewerLayerOverrides: { Process: 'codex', User: 'codex' },
      fixtureEmulateWin32Selector: true,
      fixtureRequiredStatusWriter: async () => {},
      fixtureWorkerNotifier: async () => ({ state: 'delivered' as const, reason: 'fixture' }),
    };
    const first = await startPackReview({
      ...common,
      fixtureReviewStdout: JSON.stringify({
        verdict: 'findings', findingCount: 1,
        findings: [{ severity: 'blocking', title: 'round one finding' }],
      }),
      fixtureGithubReviewId: 276701,
    });
    expect(first).toMatchObject({ ok: true, created: true });
    expect(readPackReviewAuthority(prNumber, options)?.cycle).toMatchObject({
      state: 'open_findings', frozenTier: 'T3', frozenCap: 2,
      consumedRoundOrdinals: [1],
    });

    const sameHead = await startPackReview({
      ...common, fixtureReviewStdout: cleanPayload(), fixtureGithubReviewId: 276702,
    });
    expect(sameHead).toMatchObject({
      ok: false, created: false, reason: 'prior_round_findings_unresolved', httpStatus: 409,
    });
    expect(String(sameHead.nextAction)).toContain('a rebase is allowed');

    const rebasedInput = {
      ...common,
      headSha: rebasedHead,
      fixtureCurrentPrHeadSha: rebasedHead,
      fixturePostReviewHeadSha: rebasedHead,
      fixtureReviewStdout: cleanPayload(),
      fixtureGithubReviewId: 276703,
    };
    const unknown = await startPackReview({
      ...rebasedInput, fixtureReviewCompareStatus: 'unavailable',
    });
    expect(unknown).toMatchObject({
      ok: false, created: false, reason: 'prior_round_findings_unresolved',
    });
    expect(readPackReviewAuthority(prNumber, options)?.cycle?.consumedRoundOrdinals).toEqual([1]);

    const round2 = await startPackReview({
      ...rebasedInput, fixtureReviewCompareStatus: 'diverged',
    });
    expect(round2).toMatchObject({ ok: true, created: true, headSha: rebasedHead });
    expect(readPackReviewAuthority(prNumber, options)).toMatchObject({
      currentHeadSha: rebasedHead,
      cycle: {
        state: 'closed', frozenTier: 'T3', frozenCap: 2,
        consumedRoundOrdinals: [1, 2],
        settlementKind: 'rewritten_head', reviewStageComplete: true,
      },
    });
  });

  it('does not create a native same-round replacement when the prior run lacks a native binding', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'pack-review-1826-native-unbound-'));
    roots.push(parent);
    const storeRoot = join(parent, 'store');
    setupHarness(storeRoot);
    const prNumber = 1827;
    const head = '3'.repeat(40);
    const options = { storeRoot };
    const authority = initializePackReviewAuthority({
      prNumber,
      headSha: head,
      tier: 'T3',
      capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      options,
    });
    const prior = createPackReviewRun({
      projectId: 'orchestrator-pack',
      storeRoot,
      prNumber,
      headSha: head,
      trustedPackRoot: process.cwd(),
      sourceRepoRoot: process.cwd(),
      canonicalRepository: 'chetwerikoff/orchestrator-pack',
      accountingVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      reviewCycleId: authority.cycle!.cycleId,
      logicalRoundOrdinal: 1,
      logicalRoundCap: 2,
      resolvedReviewer: 'codex',
    });

    const result = await startPackReview({
      projectId: 'orchestrator-pack',
      storeRoot,
      sourceRepoRoot: process.cwd(),
      prNumber,
      headSha: head,
      claimMode: 'preacquired',
      fixtureCurrentPrHeadSha: head,
      fixturePostReviewHeadSha: head,
      fixturePrState: 'OPEN',
      fixturePrBody: `Closes #${prNumber}`,
      fixturePostReviewPrBody: `Closes #${prNumber}`,
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
      fixtureIssueNumber: prNumber,
      fixtureIssueTitle: "[T3] Native incumbent fixture", fixtureIssueBody: '```complexity-tier\ntier: T3\nadvisory-prior: T3\n```',
      fixtureReviewStdout: cleanPayload(),
      fixtureReviewerLayerOverrides: { Process: 'codex', User: 'codex' },
      fixtureEmulateWin32Selector: true,
      fixtureRequiredStatusWriter: async () => {},
      fixtureWorkerNotifier: async () => ({ state: 'delivered' as const, reason: 'fixture' }),
    });

    expect(result).toMatchObject({
      ok: false,
      reused: true,
      reason: 'native_observation_unavailable',
      runId: prior.run.id,
      replacementEligible: false,
    });
  });

  it('bypasses the exact active native run only after its persisted replacement ceiling', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'pack-review-1826-native-ceiling-'));
    roots.push(parent);
    const storeRoot = join(parent, 'store');
    setupHarness(storeRoot);
    process.env.PACK_REVIEW_RUN_STALE_MINUTES = '60';
    const prNumber = 1828;
    const head = '4'.repeat(40);
    const options = { storeRoot };
    const authority = initializePackReviewAuthority({
      prNumber,
      headSha: head,
      tier: 'T3',
      capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      options,
    });
    // The persisted 30-minute native attempt has actually exceeded its ceiling;
    // a 20-minute active run would correctly be reused instead.
    const startedAt = new Date(Date.now() - 40 * 60_000);
    const prior = createPackReviewRun({
      projectId: 'orchestrator-pack',
      storeRoot,
      prNumber,
      headSha: head,
      trustedPackRoot: process.cwd(),
      sourceRepoRoot: process.cwd(),
      canonicalRepository: 'chetwerikoff/orchestrator-pack',
      accountingVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      reviewCycleId: authority.cycle!.cycleId,
      logicalRoundOrdinal: 1,
      logicalRoundCap: 2,
      resolvedReviewer: 'codex',
      now: startedAt,
    });
    updatePackReviewRun(prior.run.id, {
      nativeAttempt: {
        schema: 'pack-review-native-attempt/v1',
        reviewer: 'codex',
        invocationOrdinal: 1,
        startedAtUtc: startedAt.toISOString(),
        effectiveBudgetMs: 30 * 60_000,
        wrapperPid: process.pid,
      },
    }, { projectId: 'orchestrator-pack', storeRoot, now: startedAt });

    const result = await startPackReview({
      projectId: 'orchestrator-pack',
      storeRoot,
      sourceRepoRoot: process.cwd(),
      prNumber,
      headSha: head,
      claimMode: 'preacquired',
      fixtureCurrentPrHeadSha: head,
      fixturePostReviewHeadSha: head,
      fixturePrState: 'OPEN',
      fixturePrBody: `Closes #${prNumber}`,
      fixturePostReviewPrBody: `Closes #${prNumber}`,
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
      fixtureIssueNumber: prNumber,
      fixtureIssueTitle: "[T3] Reviewer retry fixture", fixtureIssueBody: '```complexity-tier\ntier: T3\nadvisory-prior: T3\n```',
      fixtureReviewStdout: cleanPayload(),
      fixtureReviewerLayerOverrides: { Process: 'codex', User: 'codex' },
      fixtureEmulateWin32Selector: true,
      fixtureRequiredStatusWriter: async () => {},
      fixtureWorkerNotifier: async () => ({ state: 'delivered' as const, reason: 'fixture' }),
    });

    expect(result, JSON.stringify(result)).toMatchObject({ ok: true, created: true, reused: false });
    expect(result.runId).not.toBe(prior.run.id);
  });
});

describe('Issue #2412 first bound snapshot tier admission', () => {
  it('captures nothing for bare T2, admits its correction, and preserves the valid snapshot', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'pack-review-2412-tier-admission-'));
    roots.push(parent);
    const storeRoot = join(parent, 'store');
    setupHarness(storeRoot);
    process.env.PACK_REVIEW_BOUND_REVIEWER = 'codex';
    const head = '68beb271cd2332928f0e74dafb6e9ea837d513a4';
    const binding = {
      projectId: 'orchestrator-pack',
      prNumber: 2411,
      prHeadSha: head,
      issueNumber: 2408,
      storeDirOverride: process.env.OPK_BOUND_ISSUE_SNAPSHOT_STORE_DIR,
    };
    const paths = boundIssueSnapshotArtifactPaths(binding);
    const common = {
      projectId: binding.projectId,
      storeRoot,
      sourceRepoRoot: process.cwd(),
      prNumber: binding.prNumber,
      headSha: head,
      fixtureCurrentPrHeadSha: head,
      fixturePostReviewHeadSha: head,
      fixturePrState: 'OPEN' as const,
      fixturePrBody: 'Closes #2408',
      fixturePostReviewPrBody: 'Closes #2408',
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
      fixtureIssueNumber: binding.issueNumber,
      fixtureReviewStdout: cleanPayload(),
      fixtureGithubReviewId: 241201,
      fixtureRequiredStatusWriter: async () => {},
      fixtureWorkerNotifier: async () => ({ state: 'delivered' as const, reason: 'fixture' }),
    };
    const malformedBody = '```complexity-tier\nT2\n```';
    const rejected = await startPackReview({ ...common, fixtureIssueTitle: "[T2] Rejected malformed block", fixtureIssueBody: malformedBody });
    expect(rejected).toMatchObject({ ok: false, created: false });
    expect(existsSync(paths.snapshotPath)).toBe(false);
    expect(existsSync(paths.metadataPath)).toBe(false);
    expect(resolveBoundIssueSnapshot(binding).status).toBe('missing');
    expect(rejected.reason).toContain('Issue #2408');
    expect(rejected.reason).toContain('tier: T1|T2|T3');

    const correctedBody = '```complexity-tier\ntier: T2\n```';
    const admitted = await startPackReview({ ...common, fixtureIssueTitle: "[T2] Corrected block", fixtureIssueBody: correctedBody });
    expect(admitted).toMatchObject({ ok: true, created: true });
    const snapshot = resolveBoundIssueSnapshot(binding);
    expect(snapshot.status).toBe('found');
    expect(readFileSync(paths.snapshotPath, 'utf8')).toBe(correctedBody);
    const metadataBytes = readFileSync(paths.metadataPath, 'utf8');

    const reused = await startPackReview({ ...common, fixtureIssueTitle: "[T2] Historical frozen block", fixtureIssueBody: correctedBody });
    expect(reused).toMatchObject({ ok: true, created: false, reused: true });
    expect(readFileSync(paths.snapshotPath, 'utf8')).toBe(correctedBody);
    expect(readFileSync(paths.metadataPath, 'utf8')).toBe(metadataBytes);
    expect(resolveBoundIssueSnapshot(binding).snapshotHash).toBe(snapshot.snapshotHash);
  });
});

describe('Issue #1647 authoritative tier resolution', () => {
  it('uses the canonical default for a legal Issue without a complexity-tier fence', () => {
    expect(parseAuthoritativeTier('# Firefighter repair\n\nNo tier is required.')).toBe('T2');
  });

  it('uses the canonical default for an explicit no-tier Issue', () => {
    expect(parseAuthoritativeTier('```complexity-tier\nskip-line: true\n```')).toBe('T2');
  });

  it('continues to reject an invalid complexity-tier fence', () => {
    expect(() => parseAuthoritativeTier('```complexity-tier\ntier: T4\n```'))
      .toThrow('authoritative Issue tier is invalid');
  });

  it('rejects an unterminated complexity-tier fence instead of defaulting', () => {
    expect(() => parseAuthoritativeTier('```complexity-tier\ntier: T3'))
      .toThrow('authoritative Issue tier is invalid');
  });

  it('allows pack-review to produce a verdict for a firefighter Issue without a tier fence', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'pack-review-1647-tierless-'));
    roots.push(parent);
    const storeRoot = join(parent, 'store');
    setupHarness(storeRoot);

    const result = await startPackReview({
      projectId: 'orchestrator-pack',
      storeRoot,
      sourceRepoRoot: process.cwd(),
      prNumber: 1647,
      headSha: HEAD,
      fixtureCurrentPrHeadSha: HEAD,
      fixturePrState: 'OPEN',
      fixturePrBody: 'Closes #1647',
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
      fixturePostReviewHeadSha: HEAD,
      fixturePostReviewPrBody: 'Closes #1647',
      fixtureIssueTitle: "Firefighter repair", fixtureIssueBody: '# Firefighter repair\n\nNo complexity tier is required.',
      fixtureReviewStdout: cleanPayload(),
      fixtureGithubReviewId: 1647,
      fixtureRequiredStatusWriter: async () => {},
      fixtureWorkerNotifier: async () => ({ state: 'delivered' as const, reason: 'fixture' }),
    });

    expect(result).toMatchObject({ ok: true, created: true, reused: false });
  });
});


describe('Issue #2719 primary start result with secondary claim release', () => {
  function driftInput(storeRoot: string) {
    return {
      projectId: 'orchestrator-pack',
      storeRoot,
      sourceRepoRoot: process.cwd(),
      prNumber: 2719,
      headSha: HEAD,
      fixtureCurrentPrHeadSha: HEAD,
      fixturePrState: 'OPEN',
      fixturePrBody: 'Closes #2719',
      fixturePrBodyAfterClaim: 'Closes #9999',
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
      fixturePostReviewHeadSha: HEAD,
      fixturePostReviewPrBody: 'Closes #2719',
      fixtureIssueTitle: 'Drift', fixtureIssueBody: '# Drift\n',
      fixtureReviewStdout: cleanPayload(),
      fixtureGithubReviewId: 2719,
      fixtureRequiredStatusWriter: async () => {},
    };
  }

  it('keeps head/Issue drift HTTP 409 primary while the runless claim release is secondary', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'pack-review-2719-drift-'));
    roots.push(parent);
    const storeRoot = join(parent, 'store');
    setupHarness(storeRoot);

    const first = await startPackReview(driftInput(storeRoot));
    expect(first).toMatchObject({
      ok: false, created: false, reused: false, httpStatus: 409,
      reason: expect.stringContaining('9999'),
      claimRelease: { ok: true, outcome: 'released_for_retry' },
      ownerNotification: { state: 'notification_unbound', reason: 'no_current_owner_dispatch_binding' },
    });
    expect(first.reason).not.toBe('released_for_retry');
    expect(listPackReviewRuns({ projectId: 'orchestrator-pack', storeRoot })).toEqual([]);
    const { execution, boundary } = await cliAndBoundary(first, { prNumber: 2719, issueNumber: 2719, headSha: HEAD });
    expect(execution).toMatchObject({ exitCode: 1, result: {
      ok: false, outcome: 'review_not_started', reason: first.reason, runnerReason: first.reason, httpStatus: 409,
      claimRelease: { ok: true, outcome: 'released_for_retry' },
    } });
    expect(boundary.exitCode).toBe(3);

    // Repeated observation re-acquires and releases the same claim without a run.
    const repeated = await startPackReview(driftInput(storeRoot));
    expect(repeated).toMatchObject({
      ok: false, httpStatus: 409, reason: first.reason,
      claimRelease: { ok: true, outcome: 'released_for_retry' },
    });
  });

  it('runs the budget-timed reviewer with a bounded TERM grace', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'pack-review-2719-grace-'));
    roots.push(parent);
    const storeRoot = join(parent, 'store');
    setupHarness(storeRoot);
    const spawned = vi.mocked(runProcess);
    const actual = spawned.getMockImplementation()!;
    const reviewerCalls: Array<Parameters<typeof runProcess>[0]> = [];
    // Record the real reviewer options and stand in a timed-out child result.
    spawned.mockImplementation(async (options) => {
      if (!options.args?.includes('--script')) return actual(options);
      reviewerCalls.push(options);
      return { outcome: 'timeout', ok: false, exitCode: null, signal: null,
        stdout: '', stderr: '', timedOut: true, cancelled: false };
    });
    try {
      const realHead = runProcessSync({ command: 'git', args: ['rev-parse', 'HEAD'], inheritParentEnv: true }).stdout.trim();
      await startPackReview({
        ...driftInput(storeRoot), fixturePrBodyAfterClaim: undefined, fixtureReviewStdout: undefined,
        headSha: realHead, fixtureCurrentPrHeadSha: realHead, fixturePostReviewHeadSha: realHead,
        fixtureWorkerNotifier: async () => ({ state: 'delivered' as const, reason: 'fixture' }),
      }).catch(() => undefined);
    } finally {
      spawned.mockImplementation(actual);
    }
    expect(reviewerCalls.length).toBeGreaterThan(0);
    for (const options of reviewerCalls) {
      expect(options.timeoutMs).toBeGreaterThan(0);
      expect(Number.isFinite(options.killGraceMs)).toBe(true);
      expect(options.killGraceMs).toBe(PACK_REVIEW_REVIEWER_KILL_GRACE_MS);
      expect(options.killGraceMs).toBeGreaterThan(250);
      expect(options.killGraceMs).toBeLessThanOrEqual(750);
    }
  });
});

describe('Issue #1887 immediate final-cap descendant reconciliation', () => {
  it('observes a strict descendant but refuses unreviewed H1..H2 without smoke or start observation', async () => {
    const parent = mkdtempSync(join(tmpdir(), 'pack-review-1887-immediate-settlement-'));
    roots.push(parent);
    const storeRoot = join(parent, 'store');
    setupHarness(storeRoot);

    const prNumber = 18972;
    const reviewed = 'b'.repeat(40);
    const current = 'c'.repeat(40);
    const authorityOptions = { storeRoot };
    const originalBody = '<!-- source-revision: r01 -->\n```complexity-tier\ntier: T2\n```\n';
    captureBoundIssueSnapshot({
      projectId: 'orchestrator-pack', prNumber, prHeadSha: reviewed,
      issueNumber: prNumber, issueBody: originalBody,
    });
    let authority = initializePackReviewAuthority({
      prNumber,
      headSha: reviewed,
      tier: 'T2',
      capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      options: authorityOptions,
    });

    const run = createPackReviewRun({
      projectId: 'orchestrator-pack',
      storeRoot,
      prNumber,
      headSha: reviewed,
      trustedPackRoot: process.cwd(),
      sourceRepoRoot: process.cwd(),
      canonicalRepository: 'chetwerikoff/orchestrator-pack',
      accountingVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      reviewCycleId: authority.cycle!.cycleId,
      logicalRoundOrdinal: 1,
      logicalRoundCap: 1,
      resolvedReviewer: 'codex',
      automaticBudgetDisposition: 'consume',
    }).run;
    setPackReviewRunTerminal(run.id, 'changes_requested', {
      reviewVerdict: 'findings',
      findingCount: 1,
      findings: [{ severity: 'blocking', title: 'fixture finding' }],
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
        targetSha: reviewed,
        reviewVerdict: 'findings',
        findingCount: 1,
        findingsDigest: 'issue-1887-immediate-fixture',
        automaticBudgetDisposition: 'consume',
        logicalRoundOrdinal: 1,
      },
      status: 'changes_requested',
      findingCount: 1,
      options: authorityOptions,
    });
    expect(authority.cycle).toMatchObject({
      state: 'at_cap_open_findings',
      consumedRoundOrdinals: [1],
    });
    expect(authority.currentHeadSha).toBe(reviewed);

    let publishedStatus: string | undefined;
    const reconciled = await reconcileStalePackReviewRuns({
      projectId: 'orchestrator-pack',
      storeRoot,
      sourceRepoRoot: process.cwd(),
      repoSlug: 'chetwerikoff/orchestrator-pack',
      prNumber,
      immediate: true,
      fixtureCurrentPrHeadSha: current,
      fixtureReviewCompareStatus: 'ahead',
      fixturePrBody: `Closes #${prNumber}`, fixtureIssueNumber: prNumber,
      fixtureIssueTitle: '[T2] Final findings issue', fixtureIssueBody: originalBody,
      fixtureRequiredStatusReader: async () => publishedStatus,
      fixtureRequiredStatusWriter: async (request) => { publishedStatus = request.state; },
    });

    // An observed strict descendant without an authenticated F..T ordinary
    // reviewer result must not close the original capped FINDINGS stage.
    expect(reconciled.results).toContainEqual(expect.objectContaining({
      prNumber,
      headSha: current,
      finalCapSettlement: true,
      settled: false,
      reason: 'final_cap_original_reviewer_unverified',
      nextAction: expect.stringContaining('delta run/source census'),
    }));
    const unsettled = readPackReviewAuthority(prNumber, authorityOptions);
    expect(unsettled?.terminal?.runId).toBe(run.id);
    expect(unsettled?.cycle).toMatchObject({
      state: 'at_cap_continuation_required',
      consumedRoundOrdinals: [1],
    });
    expect(unsettled?.cycle?.reviewStageComplete).not.toBe(true);
    expect(publishedStatus).not.toBe('success');
  });
});

describe('Issue #2565 strict-descendant final-cap body binding', () => {
  const repository = 'chetwerikoff/orchestrator-pack';
  const originalBody = '<!-- source-revision: r01 -->\n```complexity-tier\ntier: T2\n```\nBinding r01\n';
  function fixture(
    reviewer: 'codex' | 'claude' | 'gpt' = 'codex', reviewedBody = originalBody, credentialed = false,
    legacyBody?: string, terminalVerdict: 'findings' | 'clean' = 'findings',
    incident?: { prNumber: number; issueNumber: number; settledSourceCount: 2 },
    history?: { reviewed: string; current: string; sourceRepoRoot: string },
  ) {
    const root = mkdtempSync(join(tmpdir(), 'pack-review-2565-'));
    roots.push(root);
    const storeRoot = join(root, 'store');
    setupHarness(storeRoot);
    const projectId = 'orchestrator-pack';
    const prNumber = incident?.prNumber ?? 25651;
    const issueNumber = incident?.issueNumber ?? 2565;
    const reviewed = history?.reviewed ?? '4'.repeat(40);
    const current = history?.current ?? '5'.repeat(40);
    const options = { projectId, storeRoot };
    captureBoundIssueSnapshot({
      projectId, prNumber, issueNumber, prHeadSha: reviewed,
      issueBody: legacyBody ?? reviewedBody,
    });
    if (legacyBody) captureBoundIssueSnapshot({
      projectId, prNumber, issueNumber, prHeadSha: reviewed,
      issueBody: reviewedBody, snapshotDigest: computeBoundIssueSnapshotHash(reviewedBody),
    });
    let authority = initializePackReviewAuthority({
      prNumber, headSha: reviewed, tier: 'T2',
      capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION, options,
    });
    const run = createPackReviewRun({
      ...options, prNumber, headSha: reviewed,
      trustedPackRoot: process.cwd(), sourceRepoRoot: history?.sourceRepoRoot ?? process.cwd(),
      canonicalRepository: repository, resolvedReviewer: reviewer,
      accountingVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      reviewCycleId: authority.cycle!.cycleId, logicalRoundOrdinal: 1, logicalRoundCap: 1,
      automaticBudgetDisposition: 'consume',
      ...(legacyBody ? { boundIssueSnapshotDigest: computeBoundIssueSnapshotHash(reviewedBody) } : {}),
    }).run;
    if (credentialed) updatePackReviewRun(run.id, { githubReviewId: 8000000099 }, options);
    const findings = [{ severity: 'blocking', title: 'old findings',
      ...(reviewer === 'gpt' ? { sourceSlotId: 'source-01' } : {}) }];
    setPackReviewRunTerminal(run.id, terminalVerdict === 'clean' ? 'up_to_date' : 'changes_requested', {
      reviewVerdict: terminalVerdict,
      findingCount: terminalVerdict === 'clean' ? 0 : 1,
      findings: terminalVerdict === 'clean' ? [] : findings,
      automaticBudgetDisposition: 'consume',
      ...(credentialed ? {
        journalOutcome: { state: 'persisted' as const,
          recordedAtUtc: '2026-10-19T00:00:00.000Z',
          reason: 'verdict_persisted', idempotencyKey: `verdict:${run.id}:${reviewed}`,
          attempts: 1 },
        deliveryOutcomes: { githubComment: { state: 'succeeded' as const,
          recordedAtUtc: '2026-10-19T00:00:00.000Z',
          reason: 'comment_published', idempotencyKey: `github-comment:${run.id}` } },
      } : {}),
    }, options);
    if (reviewer === 'gpt') {
      updatePackReviewRun(run.id, { reviewRound: {
        schema: 'pack-review-gpt-round/v1', reviewer: 'gpt', tier: 'T2',
        accountingVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
        roundOrdinal: 1, cardinality: 3, issueNumber,
        boundIssueSnapshotDigest: computeBoundIssueSnapshotHash(reviewedBody),
        sourceSlots: [1, 2, 3].map((ordinal) => {
          const slotId = `source-${String(ordinal).padStart(2, '0')}`;
          const invocationId = `fixture-2565-${ordinal}`;
          if (incident?.settledSourceCount === 2 && ordinal === 3) {
            return { slotId, ordinal, invocationId, lifecycle: 'terminal' as const,
              terminalClass: 'driver_error:original_source_incomplete',
              attemptOrdinal: 1,
              terminalResult: { schema: 'turn-result/v1', state: 'driver_error',
                cause: 'original_source_incomplete', scope: 'none', send_count: 0,
                invocation_id: invocationId } };
          }
          return {
            slotId, ordinal, invocationId, lifecycle: 'terminal' as const,
            terminalClass: ordinal === 1 ? 'complete_findings' : 'complete_clean',
            attemptOrdinal: 1,
            payload: ordinal === 1
              ? { verdict: 'findings', findingCount: 1, findings }
              : { verdict: 'clean', findingCount: 0, findings: [] },
            terminalResult: {
              schema: 'turn-result/v1', state: 'ok', scope: 'none', send_count: 1,
              cause: 'github_source_comment_credentialed', invocation_id: invocationId,
              source_comment_authority: 'credentialed_github',
              source_comment_receipt: { repository, prNumber, headSha: reviewed, runId: run.id,
                slotId, invocationId, commentId: 8000000000 + ordinal,
                commentUrl: `https://github.com/${repository}/pull/${prNumber}#issuecomment-${8000000000 + ordinal}`,
                actorLogin: 'chetwerikoff', createdAt: '2026-10-14T01:00:00Z',
                updatedAt: '2026-10-14T01:00:00Z', bodySha256: 'a'.repeat(64) },
            },
          };
        }),
        settledSourceCount: incident?.settledSourceCount ?? 3,
      } }, options);
    }
    authority = commitPackReviewTerminal({
      prNumber, expectedTransitionSeq: authority.transitionSeq,
      terminal: { schemaVersion: 1, terminalContractVersion: 2,
        terminalSource: 'normal', runId: run.id, targetSha: reviewed,
        logicalRoundOrdinal: 1, reviewVerdict: terminalVerdict,
        findingCount: terminalVerdict === 'clean' ? 0 : 1,
        findingsDigest: 'fixture-final-findings', automaticBudgetDisposition: 'consume' },
      status: terminalVerdict === 'clean' ? 'up_to_date' : 'changes_requested',
      findingCount: terminalVerdict === 'clean' ? 0 : 1, options,
    });
    let status = 'pending';
    const statusWrites: string[] = [];
    const request = (body: string) => ({
      ...options, repoSlug: repository, fixtureRepoSlug: repository,
      sourceRepoRoot: history?.sourceRepoRoot ?? process.cwd(), prNumber,
      immediate: true, fixtureCurrentPrHeadSha: current,
      fixturePrState: 'OPEN', fixturePrBody: `Closes #${issueNumber}`,
      fixtureIssueNumber: issueNumber, fixtureIssueTitle: '[T2] Final findings Issue',
      fixtureIssueBody: body, fixtureReviewCompareStatus: 'ahead',
      fixtureRequiredStatusReader: async () => status,
      fixtureRequiredStatusWriter: async (value: { state: string }) => {
        status = value.state;
        statusWrites.push(value.state);
      },
    });
    return { ...options, repository, prNumber, issueNumber, reviewed, current, run, authority,
      request, statusWrites, getStatus: () => status,
      setStatus: (value: string) => { status = value; }, root };
  }

  it.each(['codex', 'gpt'] as const)(
    'final-cap unchanged Issue strict descendant, exact preflight %s snapshot', async (reviewer) => {
      const f = fixture(reviewer);
      const settled = await reconcileStalePackReviewRuns(f.request(originalBody));
      // Snapshot equivalence alone does not supply an H1..T ordinary reviewer
      // result or resolve the original blocking findings.
      expect(settled.results).toContainEqual(expect.objectContaining({
        prNumber: f.prNumber, settled: false,
        reason: 'final_cap_original_reviewer_unverified',
        nextAction: expect.stringContaining('delta run/source census'),
      }));
      expect(readPackReviewAuthority(f.prNumber, { storeRoot: f.storeRoot })?.cycle)
        .toMatchObject({ state: 'at_cap_continuation_required', consumedRoundOrdinals: [1] });
      expect(readPackReviewAuthority(f.prNumber, { storeRoot: f.storeRoot })?.cycle?.reviewStageComplete)
        .not.toBe(true);
      expect(f.statusWrites).not.toContain('success');
    },
  );

  it.each(['codex', 'claude'] as const)(
    'Issue #2790: native %s final-cap delivery/REVIEW/Issue/CI evidence stays independent of GPT slots', async (reviewer) => {
      for (const entry of ['scoped', 'start'] as const) {
        for (const mode of ['valid', 'missing-review', 'wrong-actor', 'wrong-head', 'wrong-run', 'failed-read',
          'missing-delivery', 'stale-issue', 'stale-ci'] as const) {
          const f = fixture(reviewer, originalBody, true);
          if (mode === 'missing-delivery') updatePackReviewRun(f.run.id, {
            deliveryOutcomes: { githubComment: { state: 'failed', reason: 'delivery failed',
              recordedAtUtc: '2026-10-19T00:00:00Z', idempotencyKey: 'github-comment:' + f.run.id } },
          }, f);
          const review: GithubReviewSummary = {
            id: 8000000099, state: 'COMMENTED', userLogin: mode === 'wrong-actor' ? 'foreign' : 'chetwerikoff',
            url: 'https://github.com/' + repository + '/pull/' + f.prNumber + '#pullrequestreview-8000000099',
            commitId: mode === 'wrong-head' ? f.current : f.reviewed,
            body: '## Pack review — findings\n\nRun: `' + (mode === 'wrong-run' ? 'prr-foreign' : f.run.id)
              + '`\nHead: `' + f.reviewed + '`\n',
            submittedAt: '2026-10-19T00:00:00Z',
          };
          const transport: GithubReviewTransport = {
            resolveActorLogin: async () => 'chetwerikoff',
            listReviews: async () => {
              if (mode === 'failed-read') throw new Error('unreadable REVIEW');
              return mode === 'missing-review' ? [] : [review];
            },
            dismissReview: async () => { throw new Error('no live review changes'); },
            postReview: async () => { throw new Error('no live review changes'); },
          };
          const input = { ...f.request(mode === 'stale-issue' ? originalBody + 'changed\n' : originalBody),
            fixtureGithubReviewTransport: transport,
            fixtureRequiredCiPolicy: { contexts: ['CI'], checks: [] },
            fixtureRequiredCiChecks: [{ name: 'CI', state: mode === 'stale-ci' ? 'FAILURE' : 'SUCCESS' }],
          };
          const outcome = entry === 'scoped'
            ? (await reconcileStalePackReviewRuns(input)).results[0]!
            : await startPackReview({ ...input, headSha: f.current, claimMode: 'preacquired',
              fixturePostReviewHeadSha: f.current, fixturePostReviewPrBody: input.fixturePrBody });
          const ok = 'settled' in outcome ? outcome.settled : outcome.ok;
          expect(ok, mode + ':' + JSON.stringify(outcome)).toBe(false);
          // Even fully credentialed old native H1 evidence cannot substitute
          // for a completed ordinary delta. Each negative source/CI/Issue
          // mode remains a non-success, independent of GPT source slots.
          if (mode === 'valid') {
            expect(outcome.reason).toBe('final_cap_delta_frontier_not_ancestor');
          }
          expect(getPackReviewRun(f.run.id, f)?.reviewRound).toBeUndefined();
          expect(f.statusWrites).not.toContain('success');
          expect(readPackReviewAuthority(f.prNumber, f)?.cycle?.reviewStageComplete).not.toBe(true);
        }
      }
    },
  );

  it.each(['codex', 'gpt'] as const)(
    'final-cap amended Issue strict descendant refuses unchanged source-revision for %s', async (reviewer) => {
      const f = fixture(reviewer);
      const result = await reconcileStalePackReviewRuns(f.request(originalBody + 'new authoritative requirement\n'));
      expect(result.results).toContainEqual(expect.objectContaining({
        settled: false, reason: 'final_cap_issue_body_amended',
        nextAction: expect.stringContaining('Establish the active cycle criteria'),
      }));
      expect(f.statusWrites).not.toContain('success');
      expect(readPackReviewAuthority(f.prNumber, { storeRoot: f.storeRoot })?.cycle?.reviewStageComplete)
        .not.toBe(true);
    },
  );

  it.each([
    ['codex', false], ['codex', true], ['gpt', false], ['gpt', true],
  ] as const)(
    'Issue #2875: PR 715 shape, missing vs redundant denylist fence keeps %s final-cap parity (credentialed=%s)',
    async (reviewer, credentialed) => {
      // First review accepted this body without a fenced denylist.
      const B0 = '<!-- source-revision: r02 -->\n```complexity-tier\ntier: T2\n```\n'
        + '## Files out of scope\n\nAll other paths.\n\n'
        + '```allowed-roots\nscripts/pack-review-runner.ts\n```\n'
        + '## Acceptance criteria\n- unchanged\n';
      const redundant = B0.replace('All other paths.\n\n',
        'All other paths.\n\n```denylist\nvendor/**\npackages/core/**\n```\n\n');
      const fence = (entries: string) => 'All other paths.\n\n```denylist\n' + entries + '```\n\n';
      const effective = B0.replace('All other paths.\n\n', fence('vendor/**\nscripts/**\n'));
      const outcomeFor = async (body: string, reviewedBody = B0) => {
        const f = fixture(reviewer, reviewedBody, credentialed);
        const { results } = await reconcileStalePackReviewRuns({
          ...f.request(body), fixtureChangedPaths: ['scripts/pack-review-runner.ts'],
        });
        // A credentialed GPT fixture also reports its unrelated journaled resume first.
        const result = results.find((entry) => 'finalCapSettlement' in entry
          || 'amendmentAdmission' in entry)!;
        expect(result, JSON.stringify(results)).toBeDefined();
        expect(f.statusWrites, JSON.stringify(result)).not.toContain('success');
        // A genuine criteria amendment keeps its existing ordinary admission.
        if (result.amendmentAdmission === true) return result;
        expect(listPackReviewRuns({ projectId: f.projectId, storeRoot: f.storeRoot })).toHaveLength(1);
        expect(readPackReviewAuthority(f.prNumber, { storeRoot: f.storeRoot })?.cycle)
          .toMatchObject({ consumedRoundOrdinals: [1] });
        return result;
      };
      const mismatch = ['final_cap_live_scope_unverified', 'final_cap_issue_body_amended'];
      const guarded = ['final_cap_issue_body_amended', 'body_amendment_admitted'];
      const original = await outcomeFor(B0);
      expect(mismatch).not.toContain(original.reason);
      expect(String(original.detail ?? '')).not.toContain('denylist');
      // A restatement of already-effective repository roots is not an amendment.
      const restated = await outcomeFor(redundant);
      expect(restated.reason, JSON.stringify(restated)).toBe(original.reason);
      expect(restated.amendmentAdmission).not.toBe(true);
      // Criteria equality is independent of effective scope: test actual
      // path admission, including scope text edits that do not block the PR.
      const criteriaB0 = B0.replace('- unchanged\n', '- output:\n\n\n  B\n');
      const literalB0 = B0.replace('- unchanged\n', '- exact output:\n\n```text\nA\nB\n```\n');
      const controls: Array<[string, string, string, string[]]> = [
        ['effective scope change', effective, B0, ['final_cap_live_scope_unverified']],
        ['reverse fence deletion', B0, redundant, [String(original.reason)]],
        ['extra repository-denied root', B0.replace('All other paths.\n\n',
          fence('vendor/**\npackages/core/**\nsecrets/**\n')), B0, [String(original.reason)]],
        // A criteria byte change is a genuine amendment, never form-only.
        ['criteria blank-line change with redundant fence',
          criteriaB0.replace('\n\n\n  B', '\n\n  B').replace('All other paths.\n\n',
            fence('vendor/**\npackages/core/**\n')), criteriaB0, guarded],
        ['whitespace-only edit without fence',
          criteriaB0.replace('\n\n\n  B', '\n\n  B'), criteriaB0, guarded],
        // The exact redundant fence inside a criteria literal block changes criteria.
        ['redundant fence inside criteria literal block',
          literalB0.replace('A\nB\n', 'A\n```denylist\nvendor/**\npackages/core/**\n```\nB\n'),
          literalB0, guarded],
      ];
      for (const [label, live, reviewed, expected] of controls) {
        const changed = await outcomeFor(live, reviewed);
        expect(expected, label + ':' + JSON.stringify(changed)).toContain(changed.reason);
        if (!expected.includes('body_amendment_admitted')) expect(changed.amendmentAdmission).not.toBe(true);
      }
    },
  );

  it('final-cap native snapshot binding rejects missing preflight metadata and wrong actual closing Issue', async () => {
    const f = fixture();
    const paths = boundIssueSnapshotArtifactPaths({
      projectId: 'orchestrator-pack', prNumber: f.prNumber,
      prHeadSha: f.reviewed, issueNumber: f.issueNumber,
    });
    rmSync(paths.metadataPath);
    const missing = await reconcileStalePackReviewRuns(f.request(originalBody));
    expect(missing.results).toContainEqual(expect.objectContaining({
      settled: false, reason: 'final_cap_review_binding_unverified',
    }));
    const wrong = await reconcileStalePackReviewRuns({
      ...f.request(originalBody), fixturePrBody: 'Closes #98765',
    });
    expect(wrong.results).toContainEqual(expect.objectContaining({
      settled: false, reason: 'final_cap_review_binding_unverified',
    }));
    expect(f.statusWrites).not.toContain('success');
  });

  it('normal PR-led start propagates the same amended final-cap refusal without a new review run', async () => {
    const f = fixture();
    const body = originalBody + 'new issue authority\n';
    const beforeCycle = readPackReviewAuthority(f.prNumber, { storeRoot: f.storeRoot })?.cycle?.cycleId;
    const outcome = await startPackReview({
      ...f.request(body), headSha: f.current, immediate: undefined,
      claimMode: 'preacquired', fixturePostReviewHeadSha: f.current,
      fixturePostReviewPrBody: `Closes #${f.issueNumber}`,
      fixtureReviewStdout: JSON.stringify({ verdict: 'clean', findingCount: 0, findings: [] }),
    });
    expect(outcome).toMatchObject({
      ok: false, created: false, reason: 'final_cap_issue_body_amended',
      nextAction: expect.stringContaining('Establish the active cycle criteria'),
    });
    expect(readPackReviewAuthority(f.prNumber, { storeRoot: f.storeRoot })?.cycle)
      .toMatchObject({ cycleId: beforeCycle, consumedRoundOrdinals: [1] });
    expect(f.statusWrites).not.toContain('success');
  });

  it('final-cap native snapshot binding rejects post-terminal Issue rebinding and ambiguous originals on reconcile and start', async () => {
    const f = fixture('codex');
    const issueB = f.issueNumber + 1;
    const bodyB = originalBody + 'Second Issue body at unchanged r01\n';
    const closingB = 'Closes #' + issueB;
    // A normal at-cap PR-led start can capture B/H0 before refusing a
    // second terminal, but that later snapshot cannot prove the old A run.
    const sameHeadStart = await startPackReview({
      ...f.request(bodyB), headSha: f.reviewed, immediate: undefined,
      claimMode: 'preacquired', fixtureCurrentPrHeadSha: f.reviewed,
      fixturePrBody: closingB, fixtureIssueNumber: issueB,
      fixtureIssueTitle: '[T2] Second Issue',
      fixturePostReviewHeadSha: f.reviewed, fixturePostReviewPrBody: closingB,
      fixtureReviewStdout: cleanPayload(),
    });
    expect(sameHeadStart).toMatchObject({
      ok: true, created: false, reused: true, reason: 'terminal_run_exists',
    });
    expect(resolveBoundIssueSnapshot({
      projectId: f.projectId, prNumber: f.prNumber,
      prHeadSha: f.reviewed, issueNumber: issueB,
    }).status).toBe('found');
    const changedClosing = {
      ...f.request(bodyB), fixturePrBody: closingB, fixtureIssueNumber: issueB,
      fixtureIssueTitle: '[T2] Second Issue',
    };
    const reconciled = await reconcileStalePackReviewRuns(changedClosing);
    expect(reconciled.results).toContainEqual(expect.objectContaining({
      settled: false, reason: 'final_cap_review_binding_unverified',
    }));
    const started = await startPackReview({
      ...changedClosing, headSha: f.current, immediate: undefined,
      claimMode: 'preacquired', fixturePostReviewHeadSha: f.current,
      fixturePostReviewPrBody: closingB,
    });
    expect(started).toMatchObject({
      ok: false, created: false, reason: 'final_cap_review_binding_unverified',
    });
    expect(f.statusWrites).not.toContain('success');

    const ambiguous = fixture('codex');
    captureBoundIssueSnapshot({
      projectId: ambiguous.projectId, prNumber: ambiguous.prNumber,
      prHeadSha: ambiguous.reviewed, issueNumber: ambiguous.issueNumber + 1,
      issueBody: originalBody, capturedAt: new Date(Date.parse(ambiguous.run.createdAt) - 1000).toISOString(),
    });
    const refused = await reconcileStalePackReviewRuns(ambiguous.request(originalBody));
    expect(refused.results).toContainEqual(expect.objectContaining({
      settled: false, reason: 'final_cap_review_binding_unverified',
      detail: expect.stringContaining('ambiguous'),
    }));
    expect(ambiguous.statusWrites).not.toContain('success');
  });

  it('final-cap diverged-head start refuses amended body without treating unreviewed H2 as complete', async () => {
    const f = fixture('codex');
    const unreviewed = await reconcileStalePackReviewRuns(f.request(originalBody));
    expect(unreviewed.results).toContainEqual(expect.objectContaining({
      settled: false, reason: 'final_cap_original_reviewer_unverified',
    }));
    const priorSuccessCount = f.statusWrites.filter((s) => s === 'success').length;
    expect(priorSuccessCount).toBe(0);
    const diverged = '6'.repeat(40);
    const refused = await startPackReview({
      ...f.request(originalBody + 'Changed binding at unchanged r01\n'),
      headSha: diverged, fixtureCurrentPrHeadSha: diverged,
      fixtureReviewCompareStatus: 'diverged', immediate: undefined,
      claimMode: 'preacquired', fixturePostReviewHeadSha: diverged,
      fixturePostReviewPrBody: 'Closes #' + f.issueNumber,
    });
    expect(refused).toMatchObject({
      ok: false, created: false, reason: 'final_cap_strict_descendant_required',
    });
    expect(f.statusWrites.filter((s) => s === 'success')).toHaveLength(priorSuccessCount);
    expect(readPackReviewAuthority(f.prNumber, { storeRoot: f.storeRoot })?.cycle)
      .toMatchObject({ state: 'at_cap_continuation_required', consumedRoundOrdinals: [1] });
    expect(readPackReviewAuthority(f.prNumber, { storeRoot: f.storeRoot })?.cycle?.reviewStageComplete)
      .not.toBe(true);
  });

  it.each(['codex', 'gpt'] as const)(
    'Issue #2659: admits one exact same-H1 B1 after a committed %s findings terminal and pending read-back', async (reviewer) => {
      const B0 = '<!-- source-revision: r01 -->\\n```complexity-tier\\ntier: T2\\n```\\n## Acceptance criteria\\n- old required behavior\\n\\n## Verification\\n- stable\\n'.replaceAll('\\n', '\n');
      const B1 = B0.replace('old required behavior', 'amended required behavior');
      const B2 = B0.replace('old required behavior', 'further required behavior');
      const f = fixture(reviewer, B0, true);
      const original = resolveBoundIssueSnapshot({
        projectId: f.projectId, prNumber: f.prNumber,
        prHeadSha: f.reviewed, issueNumber: f.issueNumber,
        snapshotDigest: computeBoundIssueSnapshotHash(B0),
      });
      expect(original.status).toBe('found');
      expect(readFileSync(original.snapshotPath!, 'utf8')).toBe(B0);
      let publicStatus = 'success';
      const writes: string[] = [];
      const request = (body: string) => ({
        ...f.request(body), fixtureCurrentPrHeadSha: f.reviewed,
        fixtureRequiredStatusReader: async () => publicStatus,
        fixtureRequiredStatusWriter: async (value: { state: string }) => {
          writes.push(value.state);
          publicStatus = value.state;
        },
      });
      const admission = await maybeAdmitPackReviewBodyAmendment(request(B1), {
        projectId: f.projectId, storeRoot: f.storeRoot, repoSlug: f.repository,
      });
      expect(admission).toMatchObject({
        amendmentAdmission: true, reason: 'body_amendment_admitted',
        headSha: f.reviewed, requiredStatusState: 'pending', settled: false,
      });
      expect(writes).toEqual(['pending']);
      expect(publicStatus).toBe('pending');
      const newAuthority = readPackReviewAuthority(f.prNumber, { storeRoot: f.storeRoot });
      expect(newAuthority?.cycle).toMatchObject({
        frozenCap: 1, state: 'open', consumedRoundOrdinals: [],
        amendmentOrigin: {
          originalCycleId: f.authority.cycle!.cycleId,
          originalTerminalRunId: f.run.id,
          reviewedBodyDigest: computeBoundIssueSnapshotHash(B0),
          amendedBodyDigest: computeBoundIssueSnapshotHash(B1),
        },
      });
      expect(newAuthority?.terminal).toBeUndefined();
      expect(readFileSync(original.snapshotPath!, 'utf8')).toBe(B0);
      expect(await maybeAdmitPackReviewBodyAmendment(request(B1), {
        projectId: f.projectId, storeRoot: f.storeRoot, repoSlug: f.repository,
      })).toBeNull();
      const editorialB1 = B1.replace('## Acceptance criteria', 'Editorial prose.\n\n## Fix criteria');
      expect(await maybeAdmitPackReviewBodyAmendment(request(editorialB1), {
        projectId: f.projectId, storeRoot: f.storeRoot, repoSlug: f.repository,
      })).toBeNull();
      expect(readPackReviewAuthority(f.prNumber, { storeRoot: f.storeRoot })?.cycle?.cycleId)
        .toBe(newAuthority?.cycle!.cycleId);
      const replaced = await maybeAdmitPackReviewBodyAmendment(request(B2), {
        projectId: f.projectId, storeRoot: f.storeRoot, repoSlug: f.repository,
      });
      expect(replaced).toMatchObject({ amendmentAdmission: true, reason: 'body_amendment_admitted' });
      expect(replaced?.cycleId).not.toBe(newAuthority?.cycle!.cycleId);
      const returned = await maybeAdmitPackReviewBodyAmendment(request(B0), {
        projectId: f.projectId, storeRoot: f.storeRoot, repoSlug: f.repository,
      });
      expect(returned).toMatchObject({ amendmentAdmission: true, reason: 'body_amendment_admitted' });
      expect(returned?.cycleId).not.toBe(replaced?.cycleId);
      expect(returned?.cycleId).not.toBe(f.authority.cycle!.cycleId);
      expect(await maybeAdmitPackReviewBodyAmendment(request(B0), {
        projectId: f.projectId, storeRoot: f.storeRoot, repoSlug: f.repository,
      })).toBeNull();
      expect(readPackReviewAuthority(f.prNumber, { storeRoot: f.storeRoot })?.cycle?.cycleId).toBe(returned?.cycleId);
      expect(writes).toEqual(['pending']);
    },
  );

  it('Issue #2916: A to B to A on one head executes two distinct amended cycles, not historical reuse', async () => {
    const A = '<!-- source-revision: r01 -->\n```complexity-tier\ntier: T2\n```\n## Acceptance criteria\n- original behavior\n';
    const B = A.replace('original behavior', 'amended behavior');
    const editedB = B.replace('r01', 'r02').replace('## Acceptance criteria', 'Editorial prose.\n\n## Fix criteria');
    const f = fixture('codex', A, true);
    const options = { projectId: f.projectId, storeRoot: f.storeRoot, repoSlug: f.repository };
    const request = (body: string) => ({ ...f.request(body), fixtureCurrentPrHeadSha: f.reviewed });
    const start = (body: string, id: number) => startPackReview({
      ...request(body), headSha: f.reviewed, immediate: undefined,
      claimMode: 'preacquired' as const, surface: 'pack-gpt-review' as const,
      reviewerOverride: 'codex' as const,
      fixturePostReviewHeadSha: f.reviewed,
      fixturePostReviewPrBody: `Closes #${f.issueNumber}`,
      fixtureReviewStdout: JSON.stringify({ verdict: 'clean', findingCount: 0, findings: [] }),
      fixtureGithubReviewId: id,
      fixtureRequiredCiPolicy: { contexts: ['CI'], checks: [] },
      fixtureRequiredCiChecks: [{ name: 'CI', state: 'SUCCESS' }],
      fixtureRequiredCiHeadAfterGate: f.reviewed,
      fixtureWorkerNotifier: async () => ({ state: 'delivered' as const, reason: 'fixture' }),
    });
    f.setStatus('success');
    const firstAdmission = await maybeAdmitPackReviewBodyAmendment(request(B), options);
    expect(firstAdmission).toMatchObject({ amendmentAdmission: true });
    expect(f.getStatus()).toBe('pending');
    expect(await maybeAdmitPackReviewBodyAmendment(request(editedB), options)).toBeNull();
    const first = await start(editedB, 29160051);
    expect(first, JSON.stringify(first)).toMatchObject({ ok: true, created: true });
    const firstRun = getPackReviewRun(String(first.runId), f);
    expect(firstRun?.boundIssueSnapshotDigest).toBe(computeBoundIssueSnapshotHash(editedB));
    expect(firstRun?.reviewCycleId).toBe(firstAdmission?.cycleId);
    expect(f.getStatus()).toBe('success');
    const secondAdmission = await maybeAdmitPackReviewBodyAmendment(request(A), options);
    expect(secondAdmission).toMatchObject({ amendmentAdmission: true });
    expect(secondAdmission?.cycleId).not.toBe(firstAdmission?.cycleId);
    expect(secondAdmission?.cycleId).not.toBe(f.authority.cycle!.cycleId);
    expect(f.getStatus()).toBe('pending');
    expect(await maybeAdmitPackReviewBodyAmendment(request(A), options)).toBeNull();
    const second = await start(A, 29160052);
    expect(second, JSON.stringify(second)).toMatchObject({ ok: true, created: true });
    const secondRun = getPackReviewRun(String(second.runId), f);
    expect(secondRun?.reviewCycleId).toBe(secondAdmission?.cycleId);
    expect(secondRun?.boundIssueSnapshotDigest).toBe(computeBoundIssueSnapshotHash(A));
    expect(second.runId).not.toBe(first.runId);
    expect(await maybeAdmitPackReviewBodyAmendment(request(A), options)).toBeNull();
    expect(listPackReviewRuns(f)).toHaveLength(3);
    expect(readPackReviewAuthority(f.prNumber, f)?.cycle?.consumedRoundOrdinals).toEqual([1]);
  });

  it('Issue #2916: PR-led initial store failure records an unconfirmed measurement without invoking review', async () => {
    const f = fixture('codex');
    const blockedStore = join(f.storeRoot, 'not-a-directory');
    writeFileSync(blockedStore, 'synthetic obstruction');
    const writer = vi.fn(async () => { throw new Error('must not write status'); });
    const outcome = await startPackReview({
      ...f.request(originalBody), headSha: f.reviewed, fixtureCurrentPrHeadSha: f.reviewed,
      immediate: undefined, storeRoot: blockedStore, surface: 'pack-gpt-review',
      fixtureRequiredStatusWriter: writer,
    });
    expect(outcome).toMatchObject({ ok: false, created: false,
      reason: 'final_cap_run_store_access_failed', prNumber: f.prNumber, headSha: f.reviewed,
      refusalMeasurement: { state: 'unrecorded', measurementFailure: 'store_access_or_write_failed',
        reason: 'final_cap_run_store_access_failed', prNumber: f.prNumber, headSha: f.reviewed },
    });
    expect(writer).not.toHaveBeenCalled();
    expect(JSON.stringify(outcome)).not.toContain(blockedStore);
    expect(listPackReviewRuns(f)).toHaveLength(1);
  });

  it.each(['scoped', 'pr-led', 'readback-failure'] as const)(
    'Issue #2916: %s amendment immutable terminal census I/O failure preserves the original cycle', async (entry) => {
      const A = '<!-- source-revision: r01 -->\n```complexity-tier\ntier: T2\n```\n## Acceptance criteria\n- original behavior\n';
      const B = A.replace('original behavior', 'amended behavior');
      const f = fixture('codex', A, true);
      const request = { ...f.request(B), fixtureCurrentPrHeadSha: f.reviewed };
      const options = { projectId: f.projectId, storeRoot: f.storeRoot, repoSlug: f.repository };
      const before = readPackReviewAuthority(f.prNumber, f);
      const original = getPackReviewRun(f.run.id, f);
      const terminals = join(f.storeRoot, 'immutable', 'terminal');
      const saved = terminals + '-saved';
      const invocations = join(f.root, 'amendment-census-invocations.jsonl');
      process.env.PACK_REVIEW_RUNNER_INVOCATION_LOG = invocations;
      f.setStatus('success');
      renameSync(terminals, saved);
      writeFileSync(terminals, 'synthetic terminal census obstruction');
      const readbackFails = entry === 'readback-failure';
      refusalReadbackFault.root = readbackFails ? f.storeRoot : '';
      refusalReadbackFault.reads = 0;
      try {
        const outcome = entry === 'pr-led' ? await startPackReview({
          ...request, headSha: f.reviewed, immediate: undefined,
          claimMode: 'preacquired', surface: 'pack-gpt-review',
          fixturePostReviewHeadSha: f.reviewed, fixturePostReviewPrBody: request.fixturePrBody,
          fixtureReviewStdout: cleanPayload(), fixtureGithubReviewId: 29160083,
          fixtureRequiredCiPolicy: { contexts: ['CI'], checks: [] },
          fixtureRequiredCiChecks: [{ name: 'CI', state: 'SUCCESS' }],
          fixtureRequiredCiHeadAfterGate: f.reviewed,
        }) : (await reconcileStalePackReviewRuns(request)).results.find((row) => row.refusalMeasurement);
        expect(outcome, JSON.stringify(outcome)).toMatchObject({
          prNumber: f.prNumber, headSha: f.reviewed, settled: false,
          reason: 'final_cap_run_store_access_failed',
          nextAction: expect.stringContaining('existing pack-review run store'),
          refusalMeasurement: readbackFails ? {
            state: 'unconfirmed', measurementFailure: 'store_readback_failed',
            projectId: f.projectId, canonicalRepository: f.repository, prNumber: f.prNumber,
            headSha: f.reviewed, reason: 'final_cap_run_store_access_failed',
          } : { state: 'recorded' },
        });
        expect(refusalReadbackFault.reads).toBe(readbackFails ? 1 : 0);
        expect(readPackReviewAuthority(f.prNumber, f)).toEqual(before);
        expect(getPackReviewRun(f.run.id, f)).toEqual(original);
        expect(f.statusWrites).toEqual([]);
        expect(existsSync(invocations)).toBe(false);
        expect(JSON.stringify(outcome)).not.toContain(terminals);
      } finally {
        refusalReadbackFault.root = '';
        rmSync(terminals);
        renameSync(saved, terminals);
      }
      const reopened = listPackReviewFinalCapRefusals(f);
      expect(reopened).toHaveLength(1);
      expect(reopened[0]).toMatchObject({ projectId: f.projectId, canonicalRepository: f.repository,
        prNumber: f.prNumber, headSha: f.reviewed, reason: 'final_cap_run_store_access_failed' });
      // The correction is restoration of the original immutable store, then
      // observation/admission of B. No new reviewer is needed to prove admission.
      const restored = await reconcileStalePackReviewRuns(request);
      expect(restored.results, JSON.stringify(restored)).toContainEqual(expect.objectContaining({
        reason: 'body_amendment_admitted', amendmentAdmission: true, requiredStatusState: 'pending',
      }));
      expect(readPackReviewAuthority(f.prNumber, f)?.cycle).toMatchObject({
        state: 'open', consumedRoundOrdinals: [], amendmentOrigin: { originalCycleId: before?.cycle?.cycleId },
      });
      expect(f.statusWrites).toEqual(['pending']);
      expect(f.getStatus()).toBe('pending');
      expect(listPackReviewRuns(f)).toHaveLength(1);
      expect(getPackReviewRun(f.run.id, f)).toEqual(original);
      expect(listPackReviewFinalCapRefusals(f)).toEqual(reopened);
      expect(await maybeAdmitPackReviewBodyAmendment(request, options)).toBeNull();
      expect(existsSync(invocations)).toBe(false);
    },
  );

  it('Issue #2743: admitted amendment on A restores pending on descendant B before review start', async () => {
    const B0 = '<!-- source-revision: r01 -->\n```complexity-tier\ntier: T2\n```\n## Acceptance criteria\n- original behavior\n';
    const B1 = B0.replace('original behavior', 'amended behavior');
    const f = fixture('codex', B0, true);
    const statuses = new Map<string, string>([[f.reviewed, 'success']]);
    const writes: Array<{
      head: string; state: string; context: string;
      description: string; idempotencyKey: string;
    }> = [];
    let liveHead = f.reviewed;
    const request = () => ({
      ...f.request(B1),
      fixtureCurrentPrHeadSha: liveHead,
      fixtureRequiredStatusReader: async (head: string) => statuses.get(head),
      fixtureRequiredStatusWriter: async (status: {
        state: string; context: string; description: string; idempotencyKey: string;
      }) => {
        writes.push({ head: liveHead, ...status });
        statuses.set(liveHead, status.state);
      },
    });
    const admitted = await maybeAdmitPackReviewBodyAmendment(request(), {
      projectId: f.projectId, storeRoot: f.storeRoot, repoSlug: f.repository,
    });
    expect(admitted).toMatchObject({
      amendmentAdmission: true, headSha: f.reviewed,
      requiredStatusState: 'pending',
    });
    const admittedCycle = readPackReviewAuthority(f.prNumber, { storeRoot: f.storeRoot })!.cycle!;
    expect(admittedCycle.consumedRoundOrdinals).toEqual([]);
    expect(statuses.get(f.reviewed)).toBe('pending');

    liveHead = f.current;
    expect(statuses.has(f.current)).toBe(false);
    const started = await startPackReview({
      ...request(),
      headSha: f.current,
      immediate: undefined,
      claimMode: 'preacquired' as const,
      surface: 'pack-gpt-review' as const,
      reviewerOverride: 'codex' as const,
      fixtureReviewCompareStatus: 'ahead',
      fixturePostReviewHeadSha: f.current,
      fixturePostReviewPrBody: `Closes #${f.issueNumber}`,
      fixtureReviewStdout: JSON.stringify({ verdict: 'clean', findingCount: 0, findings: [] }),
      fixtureGithubReviewId: 27430001,
      fixtureRequiredCiPolicy: { contexts: ['CI'], checks: [] },
      fixtureRequiredCiChecks: [{ name: 'CI', state: 'SUCCESS' }],
      fixtureRequiredCiHeadAfterGate: f.current,
      fixtureWorkerNotifier: async () => ({ state: 'delivered' as const, reason: 'fixture' }),
    });
    expect(started, JSON.stringify(started)).toMatchObject({ ok: true, created: true, headSha: f.current });
    expect(writes).toContainEqual({
      head: f.current,
      state: 'pending',
      context: 'orchestrator-pack/pack-review',
      description: 'review_cycle_pending: amended Issue behavior requires a new review',
      idempotencyKey: `body-amendment:${f.prNumber}:${f.current}:${computeBoundIssueSnapshotHash(B1)}`,
    });
    expect(readPackReviewAuthority(f.prNumber, { storeRoot: f.storeRoot })?.cycle)
      .toMatchObject({ cycleId: admittedCycle.cycleId, consumedRoundOrdinals: [1] });
  });

  it('Issue #2743: a non-descendant cannot inherit amended pending and gives a runnable nextAction', async () => {
    const B0 = '<!-- source-revision: r01 -->\n```complexity-tier\ntier: T2\n```\n## Acceptance criteria\n- original behavior\n';
    const B1 = B0.replace('original behavior', 'amended behavior');
    const f = fixture('codex', B0, true);
    let pending = 'success';
    const initial = await maybeAdmitPackReviewBodyAmendment({
      ...f.request(B1),
      fixtureCurrentPrHeadSha: f.reviewed,
      fixtureRequiredStatusReader: async () => pending,
      fixtureRequiredStatusWriter: async (request) => { pending = request.state; },
    }, { projectId: f.projectId, storeRoot: f.storeRoot, repoSlug: f.repository });
    expect(initial).toMatchObject({ amendmentAdmission: true });
    const diverged = '6'.repeat(40);
    const blocked = await maybeAdmitPackReviewBodyAmendment({
      ...f.request(B1),
      fixtureCurrentPrHeadSha: diverged,
      fixtureReviewCompareStatus: 'diverged',
      fixtureRequiredStatusReader: async () => undefined,
      fixtureRequiredStatusWriter: async () => { throw new Error('non-descendant must not write'); },
    }, { projectId: f.projectId, storeRoot: f.storeRoot, repoSlug: f.repository });
    expect(blocked).toMatchObject({
      amendmentAdmission: false,
      reason: 'amendment_head_not_descendant',
      headSha: diverged,
      nextAction: expect.stringContaining('./scripts/gh api "repos/'),
    });
    expect(String(blocked?.nextAction)).toContain('./scripts/gh pr view');
    expect(readPackReviewAuthority(f.prNumber, { storeRoot: f.storeRoot })?.cycle)
      .toMatchObject({ consumedRoundOrdinals: [] });
  });

  it('Issue #2659: failed same-head pending write never admits an amended reviewer', async () => {
    const B0 = '<!-- source-revision: r01 -->\n```complexity-tier\ntier: T2\n```\n## Acceptance criteria\n- original\n';
    const B1 = B0.replace('- original', '- amended');
    const f = fixture('codex', B0, true);
    const before = readPackReviewAuthority(f.prNumber, { storeRoot: f.storeRoot });
    const refused = await maybeAdmitPackReviewBodyAmendment({
      ...f.request(B1), fixtureCurrentPrHeadSha: f.reviewed,
      fixtureRequiredStatusWriter: async () => { throw new Error('pending rejected'); },
      fixtureRequiredStatusReader: async () => 'success',
    }, { projectId: f.projectId, storeRoot: f.storeRoot, repoSlug: f.repository });
    expect(refused).toMatchObject({ amendmentAdmission: false, reason: 'amendment_admission_unverified' });
    expect(readPackReviewAuthority(f.prNumber, { storeRoot: f.storeRoot })?.cycle!.cycleId)
      .toBe(before?.cycle!.cycleId);
    expect(readPackReviewAuthority(f.prNumber, { storeRoot: f.storeRoot })?.terminal?.runId)
      .toBe(f.run.id);
  });

  it.each([
    ['pending write rejected', 'amendment_admission_unverified', 'required_status', 'exact-head pack-review status'],
    ['criteria removed', 'amendment_behavior_criteria_missing_or_invalid', 'issue_criteria', 'reviewed Issue behavior criteria'],
    ['Issue read throws a source/HTTP-worded error', 'amendment_live_issue_unavailable', 'issue_body_digest', 'Restore the linked Issue body'],
  ] as const)('incident 1721: amendment failure (%s) names its failed binding and one legal nextAction',
    async (mode, reason, failedBinding, nextAction) => {
      const B0 = '<!-- source-revision: r01 -->\n```complexity-tier\ntier: T2\n```\n## Acceptance criteria\n- original\n';
      const B1 = mode === 'criteria removed' ? B0.replace('## Acceptance criteria\n- original\n', 'No criteria here\n')
        : B0.replace('- original', '- amended');
      const f = fixture('codex', B0, true);
      let status = 'success';
      const request = {
        ...f.request(B1), fixtureCurrentPrHeadSha: f.reviewed,
        fixtureRequiredStatusWriter: async (value: { state: string }) => {
          if (mode === 'pending write rejected') throw new Error('raw-transport-secret-1721 HTTP 422 pending rejected');
          status = value.state;
        },
        fixtureRequiredStatusReader: async () => status,
      };
      if (mode === 'Issue read throws a source/HTTP-worded error') {
        Object.defineProperty(request, 'fixtureIssueBody', {
          get: () => { throw new Error('raw-transport-secret-1721 source unavailable HTTP 502 status'); },
        });
      }
      const refused = await maybeAdmitPackReviewBodyAmendment(request,
        { projectId: f.projectId, storeRoot: f.storeRoot, repoSlug: f.repository });
      expect(refused, JSON.stringify(refused)).toMatchObject({
        amendmentAdmission: false, reason, failedBinding,
        nextAction: expect.stringContaining(nextAction),
      });
      expect(typeof refused?.nextAction).toBe('string');
      expect(JSON.stringify(refused)).not.toContain('raw-transport-secret-1721');
      const occurrences = listPackReviewFinalCapRefusals({ projectId: f.projectId, storeRoot: f.storeRoot });
      expect(occurrences).toContainEqual(expect.objectContaining({
        prNumber: f.prNumber, headSha: f.reviewed, canonicalRepository: f.repository, reason,
      }));
      expect(listPackReviewRuns({ projectId: f.projectId, storeRoot: f.storeRoot })).toHaveLength(1);
    },
  );


  describe('Issue #2900 Fix criteria amendments and changed bound Issue', () => {
    const tierT2 = '<!-- source-revision: r01 -->\n```complexity-tier\ntier: T2\n```\n';
    const acceptanceBody = (text: string) => `${tierT2}## Acceptance criteria\n- ${text}\n`;
    const fixBody = (text: string) => `${tierT2}## Fix criteria\n- ${text}\n`;
    const admitOptions = (f: { projectId: string; storeRoot: string; repository: string }) =>
      ({ projectId: f.projectId, storeRoot: f.storeRoot, repoSlug: f.repository });
    function harness(f: ReturnType<typeof fixture>, head = f.reviewed) {
      const writes: string[] = [];
      let status = 'success';
      const request = (body: string, overrides: Record<string, unknown> = {}) => ({
        ...f.request(body), fixtureCurrentPrHeadSha: head,
        fixtureRequiredStatusReader: async () => status,
        fixtureRequiredStatusWriter: async (value: { state: string }) => {
          writes.push(value.state);
          status = value.state;
        },
        ...overrides,
      });
      return { writes, request, getStatus: () => status, fixtureRef: f };
    }

    it.each(['codex', 'gpt'] as const)('%s: a real Fix criteria amendment enters the ordinary amendment round with pending read-back', async (reviewer) => {
      const f = fixture(reviewer, fixBody('original'), true);
      const h = harness(f);
      const admitted = await maybeAdmitPackReviewBodyAmendment(h.request(fixBody('amended')), admitOptions(f));
      expect(admitted).toMatchObject({
        amendmentAdmission: true, reason: 'body_amendment_admitted', requiredStatusState: 'pending',
      });
      expect(h.writes).toEqual(['pending']);
      expect(readPackReviewAuthority(f.prNumber, { storeRoot: f.storeRoot })?.cycle?.amendmentOrigin)
        .toMatchObject({
          closingIssueNumber: f.issueNumber,
          reviewedBodyDigest: computeBoundIssueSnapshotHash(fixBody('original')),
          amendedBodyDigest: computeBoundIssueSnapshotHash(fixBody('amended')),
        });
    });

    it.each(['scrub', 'different-raw', 'criteria'] as const)('class B redaction amendment %s at repeated live read', async mode => {
      const original = fixBody('original');
      const f = fixture('gpt', original, true);
      const h = harness(f);
      const raw = tierT2 + '## Prerequisite\napi_key = synthetic-fixture-only\n\n## Fix criteria\n- amended behavior\n';
      const scrub = scrubForProviderInput(raw, MAPPING_PREFLIGHT_SCRUB_OPTIONS);
      if (!scrub.ok) throw new Error('standalone fixture credential unexpectedly decision-bearing');
      expect(scrub.scrubbed).not.toBe(raw);
      const observed = mode === 'scrub' ? scrub.scrubbed
        : mode === 'different-raw' ? raw.replace('synthetic-fixture-only', 'different-synthetic-fixture')
        : scrub.scrubbed.replace('amended behavior', 'unreviewed behavior');
      const request = h.request(raw);
      const writer = request.fixtureRequiredStatusWriter;
      request.fixtureRequiredStatusWriter = async value => {
        await writer(value);
        request.fixtureIssueBody = observed;
      };
      const result = await maybeAdmitPackReviewBodyAmendment(request, admitOptions(f));
      if (mode === 'scrub') {
        expect(result).toMatchObject({ amendmentAdmission: true, reason: 'body_amendment_admitted' });
        expect(readPackReviewAuthority(f.prNumber, { storeRoot: f.storeRoot })?.cycle?.amendmentOrigin)
          .toMatchObject({ amendedBodyDigest: computeBoundIssueSnapshotHash(raw) });
      } else {
        expect(result).toMatchObject({ amendmentAdmission: false });
        expect(readPackReviewAuthority(f.prNumber, { storeRoot: f.storeRoot })?.cycle?.amendmentOrigin)
          .toBeUndefined();
      }
      expect(h.getStatus()).not.toBe('success');
      const snapshot = resolveBoundIssueSnapshot({ projectId: f.projectId, prNumber: f.prNumber,
        prHeadSha: f.reviewed, issueNumber: f.issueNumber, snapshotDigest: computeBoundIssueSnapshotHash(original) });
      expect(readFileSync(snapshot.snapshotPath!, 'utf8')).toBe(original);
    });

    it('heading spelling alone is not a behavior change; mixed, duplicate and empty criteria name the accepted headings and recover', async () => {
      const f = fixture('codex', acceptanceBody('original'), true);
      const h = harness(f);
      // Same criteria text under the other heading spelling: no fabricated change.
      expect(await maybeAdmitPackReviewBodyAmendment(h.request(fixBody('original')), admitOptions(f)))
        .toBeNull();
      expect(h.getStatus()).toBe('success');
      for (const bad of [
        `${fixBody('amended')}\n## Acceptance criteria\n- both\n`,
        `${fixBody('amended')}\n## Fix criteria\n- twice\n`,
        `${tierT2}## Fix criteria\n\n`,
      ]) {
        const refused = await maybeAdmitPackReviewBodyAmendment(h.request(bad), admitOptions(f));
        expect(refused).toMatchObject({
          amendmentAdmission: false, reason: 'amendment_behavior_criteria_missing_or_invalid',
          nextAction: expect.stringContaining('## Fix criteria'),
        });
        expect(h.getStatus()).toBe('error');
      }
      // The advertised recovery (one valid section with a real change) progresses through the same route.
      expect(await maybeAdmitPackReviewBodyAmendment(h.request(fixBody('amended')), admitOptions(f)))
        .toMatchObject({ amendmentAdmission: true, reason: 'body_amendment_admitted' });
      expect(h.getStatus()).toBe('pending');
    });

    describe.each([
      ['same head', 'reviewed'],
      ['descendant head', 'current'],
    ] as const)('rebind to a different valid Issue on %s', (_label, which) => {
      it('admits exactly one ordinary continuation for Issue B even when its criteria text equals A', async () => {
        const bodyA = acceptanceBody('shared behavior');
        const bodyB = fixBody('shared behavior');
        const f = fixture('gpt', bodyA, true);
        const issueB = f.issueNumber + 7;
        const h = harness(f, which === 'reviewed' ? f.reviewed : f.current);
        const request = () => h.request(bodyB, {
          fixturePrBody: `Part of #${issueB}`, fixtureIssueNumber: issueB,
          fixtureIssueTitle: '[T2] Rebound Issue',
        });
        const original = resolveBoundIssueSnapshot({
          projectId: f.projectId, prNumber: f.prNumber, prHeadSha: f.reviewed,
          issueNumber: f.issueNumber, snapshotDigest: computeBoundIssueSnapshotHash(bodyA),
        });
        const admitted = await maybeAdmitPackReviewBodyAmendment(request(), admitOptions(f));
        expect(admitted, JSON.stringify(admitted)).toMatchObject({
          amendmentAdmission: true, reason: 'body_amendment_admitted',
          requiredStatusState: 'pending', reboundFromIssue: f.issueNumber, reboundToIssue: issueB,
        });
        expect(h.writes).toEqual(['pending']);
        const cycle = readPackReviewAuthority(f.prNumber, { storeRoot: f.storeRoot })?.cycle;
        expect(cycle).toMatchObject({
          frozenCap: 1, consumedRoundOrdinals: [],
          amendmentOrigin: {
            closingIssueNumber: issueB,
            reviewedBodyDigest: computeBoundIssueSnapshotHash(bodyA),
            amendedBodyDigest: computeBoundIssueSnapshotHash(bodyB),
          },
        });
        // Repeated reconcile for the same admitted binding consumes nothing and writes nothing.
        expect(await maybeAdmitPackReviewBodyAmendment(request(), admitOptions(f))).toBeNull();
        expect(readPackReviewAuthority(f.prNumber, { storeRoot: f.storeRoot })?.cycle?.cycleId).toBe(cycle?.cycleId);
        expect(h.writes).toEqual(['pending']);
        // A's historical snapshot is untouched.
        expect(readFileSync(original.snapshotPath!, 'utf8')).toBe(bodyA);
      });
    });

    it('rebind refusals name a concrete correction and the recovery progresses through the same route', async () => {
      const bodyA = acceptanceBody('A behavior');
      const f = fixture('gpt', bodyA, true);
      const issueB = f.issueNumber + 3;
      const h = harness(f);
      const asB = (body: string, overrides: Record<string, unknown> = {}) => h.request(body, {
        fixturePrBody: `Closes #${issueB}`, fixtureIssueNumber: issueB,
        fixtureIssueTitle: '[T2] Rebound Issue', ...overrides,
      });
      // Invalid B contract: no criteria section.
      const noCriteria = await maybeAdmitPackReviewBodyAmendment(asB(`${tierT2}No criteria here\n`), admitOptions(f));
      expect(noCriteria).toMatchObject({
        amendmentAdmission: false, reason: 'amendment_behavior_criteria_missing_or_invalid',
        nextAction: expect.stringContaining('## Fix criteria'),
      });
      expect(h.getStatus()).toBe('error');
      // Ambiguous binding: two closing references.
      const ambiguous = await maybeAdmitPackReviewBodyAmendment(
        asB(fixBody('B behavior'), { fixturePrBody: `Closes #${issueB}\nFixes #${issueB + 1}` }), admitOptions(f));
      expect(ambiguous).toMatchObject({
        amendmentAdmission: false, reason: 'amendment_closing_issue_unverified',
        nextAction: expect.stringContaining('exactly one Issue'),
      });
      expect(h.writes).not.toContain('success');
      // None of the refusals consumed a round or changed the settled cycle.
      expect(readPackReviewAuthority(f.prNumber, { storeRoot: f.storeRoot })?.cycle)
        .toMatchObject({ consumedRoundOrdinals: [1] });
      // Corrected input through the same public route admits ordinary review of B.
      expect(await maybeAdmitPackReviewBodyAmendment(asB(fixBody('B behavior')), admitOptions(f)))
        .toMatchObject({ amendmentAdmission: true, reason: 'body_amendment_admitted' });
      expect(h.getStatus()).toBe('pending');
    });

    it('rebind to a byte-identical body replaces the old green with a read-back non-success and names the correction', async () => {
      const bodyA = acceptanceBody('A behavior');
      const f = fixture('gpt', bodyA, true);
      const issueB = f.issueNumber + 3;
      const h = harness(f);
      expect(h.getStatus()).toBe('success');
      const refused = await maybeAdmitPackReviewBodyAmendment(h.request(bodyA, {
        fixturePrBody: `Closes #${issueB}`, fixtureIssueNumber: issueB, fixtureIssueTitle: '[T2] Rebound Issue',
      }), admitOptions(f));
      expect(refused).toMatchObject({
        amendmentAdmission: false, reason: 'amendment_rebind_body_identical',
        nextAction: expect.stringContaining('its own contract text'),
      });
      expect(h.getStatus()).toBe('error');
      expect(h.writes).toEqual(['error']);
    });

    it('rebind with a different authoritative tier names the correction and never claims success', async () => {
      const f = fixture('gpt', acceptanceBody('A behavior'), true);
      const issueB = f.issueNumber + 3;
      const h = harness(f);
      const refused = await maybeAdmitPackReviewBodyAmendment(h.request(
        '<!-- source-revision: r01 -->\n```complexity-tier\ntier: T3\n```\n## Fix criteria\n- B behavior\n',
        { fixturePrBody: `Closes #${issueB}`, fixtureIssueNumber: issueB, fixtureIssueTitle: '[T3] Rebound Issue' },
      ), admitOptions(f));
      expect(refused).toMatchObject({
        amendmentAdmission: false, reason: 'amendment_rebind_tier_mismatch',
        nextAction: expect.stringContaining('set the authoritative tier of Issue #' + issueB),
      });
      expect(refused.nextAction).toContain('open a new PR from the same head that references Issue #' + issueB);
      expect(refused.nextAction).not.toContain('audited review-cycle reset');
      // The prior green on the same head is replaced by an actual non-success read-back.
      expect(h.getStatus()).toBe('error');
      expect(h.writes).toEqual(['error']);
    });

    it('rebind to an Issue with an invalid authoritative tier replaces the old green with a read-back non-success', async () => {
      const f = fixture('gpt', acceptanceBody('A behavior'), true);
      const issueB = f.issueNumber + 3;
      const h = harness(f);
      expect(h.getStatus()).toBe('success');
      const refused = await maybeAdmitPackReviewBodyAmendment(h.request(
        '<!-- source-revision: r01 -->\n```complexity-tier\ntier: T9\n```\n## Fix criteria\n- B behavior\n',
        { fixturePrBody: `Closes #${issueB}`, fixtureIssueNumber: issueB, fixtureIssueTitle: 'Rebound Issue' },
      ), admitOptions(f));
      expect(refused).toMatchObject({
        amendmentAdmission: false, reason: 'amendment_tier_invalid',
        nextAction: expect.stringContaining('valid authoritative complexity tier'),
      });
      expect(h.getStatus()).toBe('error');
      expect(h.writes).toEqual(['error']);
    });

    it('an unresolvable A snapshot still admits the rebind on the digest A recorded (fresh ordinary cycle for B)', async () => {
      const bodyA = acceptanceBody('A behavior');
      const f = fixture('gpt', bodyA, true);
      const issueB = f.issueNumber + 5;
      const original = resolveBoundIssueSnapshot({
        projectId: f.projectId, prNumber: f.prNumber, prHeadSha: f.reviewed,
        issueNumber: f.issueNumber, snapshotDigest: computeBoundIssueSnapshotHash(bodyA),
      });
      rmSync(original.snapshotPath!, { force: true });
      const h = harness(f);
      const admitted = await maybeAdmitPackReviewBodyAmendment(h.request(fixBody('B behavior'), {
        fixturePrBody: `Part of #${issueB}`, fixtureIssueNumber: issueB, fixtureIssueTitle: '[T2] Rebound Issue',
      }), admitOptions(f));
      expect(admitted).toMatchObject({ amendmentAdmission: true, reboundToIssue: issueB });
      expect(h.getStatus()).toBe('pending');
    });

    it('PR-led start after a rebind reviews Issue B once with its own snapshot and does not reuse the old green', async () => {
      const bodyA = acceptanceBody('A behavior');
      const bodyB = fixBody('B behavior');
      const f = fixture('gpt', bodyA, true);
      const issueB = f.issueNumber + 9;
      const h = harness(f, f.current);
      const request = () => h.request(bodyB, {
        fixturePrBody: `Part of #${issueB}`, fixtureIssueNumber: issueB,
        fixtureIssueTitle: '[T2] Rebound Issue',
      });
      expect(await maybeAdmitPackReviewBodyAmendment(request(), admitOptions(f)))
        .toMatchObject({ amendmentAdmission: true });
      expect(h.getStatus()).toBe('pending');
      const started = await startPackReview({
        ...request(), headSha: f.current, immediate: undefined,
        claimMode: 'preacquired' as const, surface: 'pack-gpt-review' as const,
        reviewerOverride: 'codex' as const, fixtureReviewCompareStatus: 'ahead',
        fixturePostReviewHeadSha: f.current, fixturePostReviewPrBody: `Part of #${issueB}`,
        fixtureReviewStdout: JSON.stringify({ verdict: 'clean', findingCount: 0, findings: [] }),
        fixtureGithubReviewId: 29000001,
        fixtureRequiredCiPolicy: { contexts: ['CI'], checks: [] },
        fixtureRequiredCiChecks: [{ name: 'CI', state: 'SUCCESS' }],
        fixtureRequiredCiHeadAfterGate: f.current,
        fixtureWorkerNotifier: async () => ({ state: 'delivered' as const, reason: 'fixture' }),
      });
      expect(started, JSON.stringify(started)).toMatchObject({ ok: true, created: true, headSha: f.current });
      expect(resolveBoundIssueSnapshot({
        projectId: f.projectId, prNumber: f.prNumber, prHeadSha: f.current,
        issueNumber: issueB, snapshotDigest: computeBoundIssueSnapshotHash(bodyB),
      }).status).toBe('found');
      expect(readPackReviewAuthority(f.prNumber, { storeRoot: f.storeRoot })?.cycle)
        .toMatchObject({ consumedRoundOrdinals: [1], amendmentOrigin: { closingIssueNumber: issueB } });
    });

    describe('production review command target binding', () => {
      const HEAD = 'a'.repeat(40);
      const reviewCommand = async (prBody: string) => {
        const storeRoot = mkdtempSync(join(tmpdir(), 'pack-review-2900-cmd-'));
        roots.push(storeRoot);
        setupHarness(storeRoot);
        return runPackGptReviewCommand({ prNumber: 29001 }, {
          env: {}, stderr: { write: () => undefined },
          startReview: (input) => startPackReview({
            ...input, projectId: 'orchestrator-pack', storeRoot, sourceRepoRoot: process.cwd(),
            headSha: HEAD, fixtureCurrentPrHeadSha: HEAD, fixturePrState: 'OPEN',
            fixturePrBody: prBody, fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
            fixturePostReviewHeadSha: HEAD, fixturePostReviewPrBody: prBody,
            fixtureIssueTitle: '[T2] Bound Issue', fixtureIssueBody: acceptanceBody('x'),
            fixtureReviewStdout: JSON.stringify({ verdict: 'clean', findingCount: 0, findings: [] }),
            fixtureGithubReviewId: 29001, fixtureRequiredStatusWriter: async () => {},
            fixtureWorkerNotifier: async () => ({ state: 'delivered' as const, reason: 'fixture' }),
          }),
        });
      };

      it('a Part of only PR binds Issue 2900 for the review start', async () => {
        const execution = await reviewCommand('Part of #2900');
        expect(execution.result, JSON.stringify(execution.result)).toMatchObject({ ok: true });
      });

      it.each([
        ['Closes #2900\nFixes #2901', /several closing references/],
        ['Part of #2900\nPart of #2901', /several Part of references/],
        ['Refs #2900', /names no Issue/],
      ])('%j is refused with a concrete PR-body correction, not a retry', async (body, correction) => {
        const execution = await reviewCommand(body);
        expect(execution.exitCode).toBe(1);
        expect(execution.result, JSON.stringify(execution.result)).toMatchObject({ outcome: "review_target_unavailable" });
        expect(String(execution.result.reason)).toMatch(correction);
        expect(String(execution.result.nextAction)).toMatch(/^edit the PR body: /);
        expect(String(execution.result.nextAction)).not.toMatch(/before retrying/);
      });
    });

    it('a native terminal that records no reviewed Issue keeps the final-cap refusal and names a concrete next step', async () => {
      const f = fixture('codex');
      const issueB = f.issueNumber + 1;
      const refused = await reconcileStalePackReviewRuns({
        ...f.request(fixBody('B behavior')),
        fixturePrBody: `Closes #${issueB}`, fixtureIssueNumber: issueB, fixtureIssueTitle: '[T2] Second Issue',
      });
      expect(refused.results).toContainEqual(expect.objectContaining({
        settled: false, reason: 'final_cap_review_binding_unverified',
        nextAction: expect.stringContaining('open a new PR from the same head'),
      }));
      expect(f.statusWrites).not.toContain('success');
    });
  });

  it('Issue #2659: B1 terminal cannot publish success if B2 arrives after native invocation', async () => {
    const B0 = '<!-- source-revision: r01 -->\n```complexity-tier\ntier: T2\n```\n## Acceptance criteria\n- original behavior\n';
    const B1 = B0.replace('original behavior', 'first amended behavior');
    const B2 = B0.replace('original behavior', 'second amended behavior');
    const f = fixture('codex', B0, true);
    f.setStatus('success');
    const amended = {
      ...f.request(B1), fixtureCurrentPrHeadSha: f.reviewed,
    };
    const admitted = await maybeAdmitPackReviewBodyAmendment(amended, {
      projectId: f.projectId, storeRoot: f.storeRoot, repoSlug: f.repository,
    });
    expect(admitted).toMatchObject({ amendmentAdmission: true, reason: 'body_amendment_admitted' });
    expect(f.getStatus()).toBe('pending');
    const startInput = {
      ...amended, headSha: f.reviewed, immediate: undefined,
      claimMode: 'preacquired' as const, surface: 'pack-gpt-review' as const,
      reviewerOverride: 'codex' as const,
      fixturePostReviewHeadSha: f.reviewed,
      fixturePostReviewPrBody: `Closes #${f.issueNumber}`,
      fixtureReviewStdout: JSON.stringify({ verdict: 'clean', findingCount: 0, findings: [] }),
      fixtureGithubReviewId: 26590019,
      fixtureRequiredCiPolicy: { contexts: ['CI'], checks: [] },
      fixtureRequiredCiChecks: [{ name: 'CI', state: 'SUCCESS' }],
      fixtureRequiredCiHeadAfterGate: f.reviewed,
      fixtureAfterNativeInitialArmed: async () => { startInput.fixtureIssueBody = B2; },
    };
    const outcome = await startPackReview(startInput);
    expect(outcome).toMatchObject({
      ok: false, created: true, reason: 'amendment_status_unverified',
      publicationVerified: false,
    });
    expect(f.statusWrites).not.toContain('success');
    expect(f.getStatus()).toBe('pending');
    const persisted = listPackReviewRuns({ projectId: f.projectId, storeRoot: f.storeRoot });
    expect(persisted).toHaveLength(2);
    expect(persisted.find((run) => run.id === outcome.runId)?.boundIssueSnapshotDigest)
      .toBe(computeBoundIssueSnapshotHash(B1));
    expect(readPackReviewAuthority(f.prNumber, { storeRoot: f.storeRoot })?.cycle)
      .toMatchObject({ consumedRoundOrdinals: [1] });
  });


  it('does not claim to detect a comment-only amendment when Issue body is identical', async () => {
    const f = fixture();
    // Comment text never enters computeBoundIssueSnapshotHash; only a folded body would differ.
    const result = await reconcileStalePackReviewRuns(f.request(originalBody));
    expect(result.results).toContainEqual(expect.objectContaining({
      settled: false, reason: 'final_cap_original_reviewer_unverified',
    }));
    expect(f.statusWrites).not.toContain('success');
    expect(readPackReviewAuthority(f.prNumber, f)?.cycle?.reviewStageComplete).not.toBe(true);
  });

  it.each(['codex', 'gpt'] as const)(
    'Issue #2659: H1/B0 and H1/B1 coexist; final-cap %s terminal resolves only its B1 digest on H2',
    async (reviewer) => {
      const B0 = '<!-- source-revision: r02 -->\n```complexity-tier\ntier: T2\n```\nOld reviewed body\n';
      const B1 = B0.replace('Old reviewed body', 'New digest-bound reviewed body');
      const f = fixture(reviewer, B1, true, B0);
      const original = resolveBoundIssueSnapshot({
        projectId: f.projectId, prNumber: f.prNumber, prHeadSha: f.reviewed,
        issueNumber: f.issueNumber, snapshotDigest: computeBoundIssueSnapshotHash(B0),
      });
      const amended = resolveBoundIssueSnapshot({
        projectId: f.projectId, prNumber: f.prNumber, prHeadSha: f.reviewed,
        issueNumber: f.issueNumber, snapshotDigest: computeBoundIssueSnapshotHash(B1),
      });
      expect(original.status).toBe('found');
      expect(amended.status).toBe('found');
      expect(readFileSync(original.snapshotPath!, 'utf8')).toBe(B0);
      expect(readFileSync(amended.snapshotPath!, 'utf8')).toBe(B1);
      expect(resolveBoundIssueSnapshot({
        projectId: f.projectId, prNumber: f.prNumber,
        prHeadSha: f.reviewed, issueNumber: f.issueNumber,
      }).status).toBe('corrupted'); // Intentionally ambiguous without a digest.
      const settled = await reconcileStalePackReviewRuns(f.request(B1));
      // Correct B1 digest resolution is necessary but still not an F..H2
      // review; neither the historical B0 nor B1 grants descendant success.
      expect(settled.results).toContainEqual(expect.objectContaining({
        reason: 'final_cap_delta_frontier_not_ancestor', settled: false,
      }));
      expect(f.statusWrites).not.toContain('success');
      expect(readFileSync(original.snapshotPath!, 'utf8')).toBe(B0);
      expect(readFileSync(amended.snapshotPath!, 'utf8')).toBe(B1);
      expect(readPackReviewAuthority(f.prNumber, f)?.cycle?.reviewStageComplete).not.toBe(true);
    },
  );

  it('Issue #2659: a historical native B0 terminal still resolves its original legacy digest after B1 arrives', async () => {
    const B0 = '<!-- source-revision: r02 -->\n```complexity-tier\ntier: T2\n```\nOriginal native\n';
    const f = fixture('codex', B0, true);
    const B1 = B0.replace('Original native', 'Later same-head body');
    captureBoundIssueSnapshot({
      projectId: f.projectId, prNumber: f.prNumber,
      prHeadSha: f.reviewed, issueNumber: f.issueNumber,
      issueBody: B1, snapshotDigest: computeBoundIssueSnapshotHash(B1),
      capturedAt: new Date(Date.parse(f.run.createdAt) + 1000).toISOString(),
    });
    const settled = await reconcileStalePackReviewRuns(f.request(B0));
    expect(settled.results).toContainEqual(expect.objectContaining({
      reason: 'final_cap_delta_frontier_not_ancestor', settled: false,
    }));
    expect(f.statusWrites).not.toContain('success');
    expect(readPackReviewAuthority(f.prNumber, f)?.cycle?.reviewStageComplete).not.toBe(true);
    expect(resolveBoundIssueSnapshot({
      projectId: f.projectId, prNumber: f.prNumber,
      prHeadSha: f.reviewed, issueNumber: f.issueNumber,
      snapshotDigest: computeBoundIssueSnapshotHash(B0),
    }).status).toBe('found');
  });

  it('Issue #2916: changed Binding with identical criteria retains credentialed clean authority without minting review', async () => {
    const B0 = '<!-- source-revision: r02 -->\n```complexity-tier\ntier: T2\n```\n## Binding\nold\n## Acceptance criteria\n- unchanged\n';
    const B1 = B0.replace('old\n## Acceptance criteria', 'different contract\n## Acceptance criteria');
    const f = fixture('codex', B0, true, undefined, 'clean');
    updatePackReviewRun(f.run.id, { boundIssueSnapshotDigest: computeBoundIssueSnapshotHash(B0) }, f);
    f.setStatus('success');
    const outcome = await startPackReview({
      ...f.request(B1), headSha: f.reviewed, fixtureCurrentPrHeadSha: f.reviewed,
      immediate: undefined, claimMode: 'preacquired',
      fixtureGithubReviewTransport: {
        resolveActorLogin: async () => 'chetwerikoff',
        listReviews: async () => [{ id: 8000000099, state: 'COMMENTED', userLogin: 'chetwerikoff',
          commitId: f.reviewed, body: `## Pack review — no findings\nRun: \`${f.run.id}\`\nHead: \`${f.reviewed}\``,
          submittedAt: '2026-10-19T00:00:00.000Z',
          url: `https://github.com/${f.repository}/pull/${f.prNumber}#pullrequestreview-8000000099` }],
        postReview: async () => { throw new Error('must not send a replacement review'); },
        dismissReview: async () => { throw new Error('must not dismiss original review'); },
      },
      fixturePostReviewHeadSha: f.reviewed, fixturePostReviewPrBody: `Closes #${f.issueNumber}`,
    });
    expect(outcome).toMatchObject({
      ok: true, created: false,
    });
    expect(f.statusWrites).not.toContain('error');
    expect(f.getStatus()).toBe('success');
    expect(readPackReviewAuthority(f.prNumber, { storeRoot: f.storeRoot })?.terminal?.runId)
      .toBe(f.run.id);
    expect(listPackReviewRuns({ projectId: f.projectId, storeRoot: f.storeRoot })).toHaveLength(1);
  });

  it('Issue #2659: absent canonical review credentials also prevents completed-stage success reuse', async () => {
    const B0 = '<!-- source-revision: r02 -->\n```complexity-tier\ntier: T2\n```\n## Binding\nold\n## Acceptance criteria\n- unchanged\n';
    const f = fixture('codex', B0, false, undefined, 'clean');
    f.setStatus('success');
    const outcome = await startPackReview({
      ...f.request(B0.replace('## Binding\nold', '## Binding\nnew')), headSha: f.reviewed,
      fixtureCurrentPrHeadSha: f.reviewed, immediate: undefined,
      claimMode: 'preacquired', fixturePostReviewHeadSha: f.reviewed,
      fixturePostReviewPrBody: `Closes #${f.issueNumber}`,
    });
    expect(outcome).toMatchObject({
      ok: false, created: false, reason: 'stage_complete_issue_body_unverified',
    });
    expect(f.getStatus()).toBe('error');
    expect(f.statusWrites).not.toContain('success');
  });

  it('Issue #2659: merged PR may only restore its credentialed pre-merge findings status on original SHA', async () => {
    const f = fixture('codex', originalBody, true);
    const run = getPackReviewRun(f.run.id, { projectId: f.projectId, storeRoot: f.storeRoot })!;
    const mergedAt = new Date(Date.parse(run.completedAtUtc!) + 60_000).toISOString();
    const prior = readPackReviewAuthority(f.prNumber, { storeRoot: f.storeRoot });
    const publication = await reconcileStalePackReviewRuns({
      ...f.request(originalBody),
      fixtureCurrentPrHeadSha: f.reviewed, fixturePrState: 'CLOSED',
      fixturePrMerged: true, fixturePrMergedAt: mergedAt,
    });
    expect(publication.results).toContainEqual(expect.objectContaining({
      reason: 'merged_pr_historical_terminal_status_restored', statusReconciled: true,
      runId: f.run.id, headSha: f.reviewed,
    }));
    expect(f.getStatus()).toBe('failure');
    expect(readPackReviewAuthority(f.prNumber, { storeRoot: f.storeRoot })?.terminal)
      .toEqual(prior?.terminal);
    expect(readPackReviewAuthority(f.prNumber, { storeRoot: f.storeRoot })?.cycle?.cycleId)
      .toBe(prior?.cycle?.cycleId);
  });

  it.each(['wrong-head', 'wrong-closing-issue', 'missing-merge-time', 'post-merge-terminal'] as const)(
    'Issue #2659: merged status refuses %s evidence without status mutation',
    async (variation) => {
      const f = fixture('codex', originalBody, true);
      const run = getPackReviewRun(f.run.id, { projectId: f.projectId, storeRoot: f.storeRoot })!;
      const mergedAt = new Date(Date.parse(run.completedAtUtc!) + 60_000).toISOString();
      const result = await reconcileStalePackReviewRuns({
        ...f.request(originalBody), fixtureCurrentPrHeadSha: variation === 'wrong-head'
          ? 'f'.repeat(40) : f.reviewed,
        fixturePrState: 'CLOSED', fixturePrMerged: true,
        fixturePrMergedAt: variation === 'missing-merge-time' ? undefined
          : variation === 'post-merge-terminal'
            ? new Date(Date.parse(run.completedAtUtc!) - 1000).toISOString() : mergedAt,
        fixturePrBody: variation === 'wrong-closing-issue' ? 'Closes #12345'
          : `Closes #${f.issueNumber}`,
      });
      expect(result.results).toContainEqual(expect.objectContaining({
        mergedTerminalStatusRecovery: true, settled: false,
      }));
      expect(f.statusWrites).not.toContain('success');
      expect(f.statusWrites).not.toContain('failure');
    },
  );

});

describe('Issue #2565 selected-target reset and immutable H1/B0 to H2/B1 review', () => {
  it('reset target project card; start after completed logical reset; completed reset required status deassertion; completed reset stale snapshot H1 to H2', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pack-review-2565-selected-'));
    roots.push(root);
    setupHarness(join(root, 'pack-harness'));
    const primaryRoot = join(root, 'actual-target');
    mkdirSync(primaryRoot, { recursive: true });
    expect(runProcessSync({
      command: 'git', args: ['init', '-q', primaryRoot], cwd: root, inheritParentEnv: false,
    }).ok).toBe(true);
    expect(runProcessSync({
      command: 'git', args: ['-C', primaryRoot, 'remote', 'add', 'origin',
        'https://github.com/chetwerikoff/AppliedIn.git'], cwd: root, inheritParentEnv: false,
    }).ok).toBe(true);
    const projectId = 'appliedin-2565';
    const repository = 'chetwerikoff/appliedin';
    const projectCard = join(process.env.XDG_CONFIG_HOME!, 'orchestrator-pack', 'projects',
      `${projectId}.json`);
    writeFileSync(projectCard, JSON.stringify({
      projectId, repository, primaryRoot, defaultBranch: 'main',
      orcaWorkspacePattern: '^test-only$', orchestratorTitlePattern: '^test-only$',
      browserGpt: { projectUrl: 'https://example.invalid/test-only' },
    }));
    process.env.OPK_PROJECT_ID = projectId;
    process.env.ORCHESTRATOR_PACK_STATE_ROOT = join(root, 'state');
    const storeRoot = resolvePackReviewRunStoreRoot({ projectId });
    const prNumber = 38;
    const issueNumber = 39;
    const H0 = '6'.repeat(40);
    const H1 = '7'.repeat(40);
    const H2 = '8'.repeat(40);
    const B0 = '<!-- source-revision: r04 -->\n```complexity-tier\ntier: T2\n```\nOld body\n';
    const B1 = '<!-- source-revision: r04 -->\n```complexity-tier\ntier: T2\n```\nFolded architect amendment\n';
    const opts = { projectId, storeRoot };
    for (const head of [H0, H1]) {
      captureBoundIssueSnapshot({
        projectId, prNumber, issueNumber, prHeadSha: head, issueBody: B0,
      });
    }
    let authority = initializePackReviewAuthority({
      prNumber, headSha: H0, tier: 'T2',
      capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION, options: opts,
    });
    const run = createPackReviewRun({
      ...opts, prNumber, headSha: H0,
      trustedPackRoot: process.cwd(), sourceRepoRoot: primaryRoot,
      canonicalRepository: repository, resolvedReviewer: 'codex',
      accountingVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      reviewCycleId: authority.cycle!.cycleId,
      logicalRoundOrdinal: 1, logicalRoundCap: 1, automaticBudgetDisposition: 'consume',
    }).run;
    setPackReviewRunTerminal(run.id, 'changes_requested', {
      reviewVerdict: 'findings', findingCount: 1,
      findings: [{ severity: 'blocking', title: 'fixed by amended Issue' }],
      automaticBudgetDisposition: 'consume',
    }, opts);
    authority = commitPackReviewTerminal({
      prNumber, expectedTransitionSeq: authority.transitionSeq,
      terminal: { schemaVersion: 1, terminalContractVersion: 2,
        terminalSource: 'normal', runId: run.id, targetSha: H0,
        logicalRoundOrdinal: 1, reviewVerdict: 'findings', findingCount: 1,
        findingsDigest: 'immutable-final', automaticBudgetDisposition: 'consume' },
      status: 'changes_requested', findingCount: 1, options: opts,
    });
    // Reset coverage needs a previously completed cycle, not the newly
    // prohibited ancestry-only findings settlement. Use the independently
    // verified same-head Issue-resolution lane for this synthetic fixture.
    authority = settleLogicalPackReviewFindingsByStrictDescendant({
      prNumber, expectedTransitionSeq: authority.transitionSeq,
      reviewedHeadSha: H0, currentHeadSha: H0, reviewedHeadIsAncestor: false,
      sameHeadIssueResolution: {
        runId: run.id, cycleId: authority.cycle!.cycleId, logicalRoundOrdinal: 1,
      },
      options: opts,
    });
    authority = observePackReviewHead({
      prNumber, expectedTransitionSeq: authority.transitionSeq, headSha: H1, options: opts,
    });
    const priorCycleId = authority.cycle!.cycleId;
    expect(authority.cycle).toMatchObject({
      state: 'closed', reviewStageComplete: true, consumedRoundOrdinals: [1],
    });
    expect(authority.cycle?.atCapHash).toBeUndefined();
    let status = 'success';
    const statusWrites: string[] = [];
    const writeStatus = async (value: { state: string }) => {
      status = value.state;
      statusWrites.push(value.state);
    };
    const cli = parseArgs([
      '--project', projectId, '--pr-number', String(prNumber),
      '--actor', 'owner', '--reason', 'body amended',
      '--nonce', 'operator-2565',
    ]);
    applyCliTargetProject(cli as { targetProjectId?: string; projectId?: string }, process.env);
    expect(cli).toMatchObject({ projectId, prNumber, actor: 'owner', nonce: 'operator-2565' });
    expect(() => applyCliTargetProject({
      targetProjectId: projectId, projectId: 'wrong-store',
    }, process.env)).toThrow(/conflicts|mismatch/);
    const request = {
      ...cli, fixturePrState: 'OPEN', fixtureRepoSlug: 'forged/wrong',
      fixtureCurrentPrHeadSha: H1, fixturePrBody: `Closes #${issueNumber}`,
      fixtureIssueNumber: issueNumber, fixtureIssueTitle: '[T2] Amended real Issue',
      fixtureIssueBody: B1, fixtureRequiredStatusWriter: writeStatus,
      fixtureRequiredStatusReader: async () => status,
    };
    await expect(resetPackReview({
      ...request, storeRoot: join(root, 'wrong-project-store'),
    })).rejects.toThrow(/selected project\/store mismatch/);
    expect(statusWrites).toEqual([]);
    await expect(resetPackReview({
      ...request, fixtureRequiredStatusReader: async () => 'success',
    })).rejects.toThrow(/pending status/);
    expect(readPackReviewAuthority(prNumber, opts)?.cycle?.cycleId).toBe(priorCycleId);
    expect(statusWrites).toEqual(['pending']);
    status = 'success';
    const reset = await resetPackReview(request);
    const resetCycleId = String(reset.cycleId);
    expect(reset).toMatchObject({
      ok: true, projectId, repository, headSha: H1,
      requiredStatusState: 'pending', previousCycleId: priorCycleId,
    });
    expect(status).toBe('pending');
    const audited = readPackReviewAuthority(prNumber, opts)!;
    expect(audited.cycle).toMatchObject({
      cycleId: resetCycleId, frozenTier: 'T2', frozenCap: 1,
      state: 'open', consumedRoundOrdinals: [],
      resetProvenance: { priorCycleId, actor: 'owner', reason: 'body amended',
        nonce: 'operator-2565' },
    });
    expect(audited.cycle?.resetProvenance?.priorAtCapHash).toBeUndefined();

    const commonStart = {
      projectId, prNumber, storeRoot,
      claimMode: 'preacquired' as const,
      fixturePrState: 'OPEN', fixtureRepoSlug: 'forged/wrong',
      fixturePrBody: `Closes #${issueNumber}`,
      fixtureIssueNumber: issueNumber, fixtureIssueTitle: '[T2] Current real Issue',
      fixtureIssueBody: B1, fixtureReviewStdout: cleanPayload(),
      fixtureGithubReviewId: 38, fixtureRequiredStatusWriter: writeStatus,
      fixtureRequiredStatusReader: async () => status,
      fixtureWorkerNotifier: async () => ({ state: 'delivered' as const, reason: 'fixture' }),
    };
    const stale = await startPackReview({
      ...commonStart, headSha: H1, fixtureCurrentPrHeadSha: H1,
      fixturePostReviewHeadSha: H1, fixturePostReviewPrBody: `Closes #${issueNumber}`,
    });
    expect(stale).toMatchObject({
      ok: false, created: false, reason: 'completed_reset_stale_exact_head_snapshot',
      nextAction: expect.stringContaining('advance this same PR to a fresh head'),
    });
    expect(readPackReviewAuthority(prNumber, opts)?.cycle?.cycleId).toBe(resetCycleId);
    expect(readPackReviewAuthority(prNumber, opts)?.cycle?.consumedRoundOrdinals).toEqual([]);
    expect(status).toBe('pending');
    expect(resolveBoundIssueSnapshot({
      projectId, prNumber, issueNumber, prHeadSha: H1,
    }).snapshotHash).toBe(computeBoundIssueSnapshotHash(B0));

    const fresh = await startPackReview({
      ...commonStart, headSha: H2, fixtureCurrentPrHeadSha: H2,
      fixturePostReviewHeadSha: H2, fixturePostReviewPrBody: `Closes #${issueNumber}`,
    });
    expect(fresh).toMatchObject({ ok: true, created: true });
    const following = readPackReviewAuthority(prNumber, opts);
    expect(following?.cycle?.cycleId).toBe(resetCycleId);
    expect(following?.cycle?.resetProvenance).toMatchObject({
      priorCycleId, actor: 'owner', reason: 'body amended', nonce: 'operator-2565',
    });
    expect(resolveBoundIssueSnapshot({
      projectId, prNumber, issueNumber, prHeadSha: H2,
    })).toMatchObject({ status: 'found', snapshotHash: computeBoundIssueSnapshotHash(B1) });
    expect(resolveBoundIssueSnapshot({
      projectId, prNumber, issueNumber, prHeadSha: H1,
    }).snapshotHash).toBe(computeBoundIssueSnapshotHash(B0));
  });
});

describe('Issue #2420 stale reconciliation linked-owner notification', () => {
  function fixture(linkedSessionId: string | undefined = 'synthetic-owner-2420') {
    const root = mkdtempSync(join(tmpdir(), 'pack-review-2420-'));
    roots.push(root);
    const storeRoot = join(root, 'store');
    setupHarness(storeRoot);
    const options = { projectId: 'orchestrator-pack', storeRoot };
    const create = () => createPackReviewRun({
      ...options, prNumber: 2420, headSha: HEAD, linkedSessionId,
      trustedPackRoot: process.cwd(), sourceRepoRoot: process.cwd(),
      canonicalRepository: 'chetwerikoff/orchestrator-pack', resolvedReviewer: 'codex',
    }).run;
    const run = create();
    updatePackReviewRun(run.id, {
      status: 'running', runnerPid: 99999999,
    }, { ...options, now: new Date('2026-01-01T00:00:00.000Z') });
    const notifications: Array<{ message: string; idempotencyKey: string; reviewRunId?: string }> = [];
    const statuses: string[] = [];
    const input = {
      ...options, prNumber: 2420, sourceRepoRoot: process.cwd(),
      repoSlug: 'chetwerikoff/orchestrator-pack',
      fixtureRequiredStatusWriter: async (request: { state: string }) => { statuses.push(request.state); },
      fixtureWorkerNotifier: async (request: typeof notifications[number]) => {
        notifications.push(request);
        return { state: 'delivered' as const, reason: 'intercepted' };
      },
    };
    return { options, run, create, input, notifications, statuses };
  }

  it('terminalizes the authoritative stale run and wakes its exact linked owner', async () => {
    const f = fixture();
    await reconcileStalePackReviewRuns(f.input);
    expect(getPackReviewRun(f.run.id, f.options)).toMatchObject({
      status: 'failed', failureReason: 'runner_disappeared_stale',
      linkedSessionId: 'synthetic-owner-2420',
      deliveryOutcomes: { workerNotification: { state: 'delivered', reason: 'intercepted' } },
    });
    expect(f.statuses).toEqual(['error']);
    expect(f.notifications).toHaveLength(1);
    expect(f.notifications[0]).toMatchObject({
      reviewRunId: f.run.id, idempotencyKey: `worker-notification:${f.run.id}:${HEAD}`,
    });
    expect(f.notifications[0].message).toContain('runner_disappeared_stale');
    expect(f.notifications[0].message).toContain('GitHub-first');
    expect(f.notifications[0].message).toContain('docs/orchestration-runbook.md');
  });

  it('preserves persisted notification evidence on repeated reconciliation', async () => {
    const f = fixture();
    await reconcileStalePackReviewRuns(f.input);
    const before = getPackReviewRun(f.run.id, f.options)?.deliveryOutcomes;
    await reconcileStalePackReviewRuns(f.input);
    expect(f.notifications).toHaveLength(1);
    expect(getPackReviewRun(f.run.id, f.options)?.deliveryOutcomes).toEqual(before);
    expect(f.statuses).toEqual(['error']);
  });

  it('does not wake a superseded stale owner or overwrite newer authority', async () => {
    const f = fixture();
    const newer = f.create();
    await reconcileStalePackReviewRuns(f.input);
    expect(f.notifications).toEqual([]);
    expect(f.statuses).toEqual(['pending']);
    expect(getPackReviewRun(newer.id, f.options)?.status).toBe('queued');
  });

  it('does not invent an owner for an unlinked stale run', async () => {
    const f = fixture('');
    await reconcileStalePackReviewRuns(f.input);
    expect(f.notifications).toEqual([]);
    expect(f.statuses).toEqual(['error']);
  });

  it('does not notify when newer authority appears during the status write', async () => {
    const f = fixture();
    let newer: PackReviewRunRecord | undefined;
    await reconcileStalePackReviewRuns({
      ...f.input, fixturePauseAfterStaleStatusWrite: () => { newer = f.create(); },
    });
    expect(f.notifications).toEqual([]);
    expect(f.statuses).toEqual(['error', 'pending']);
    expect(getPackReviewRun(newer!.id, f.options)?.status).toBe('queued');
  });

  it('preserves notification failure without retrying or pretending it was delivered', async () => {
    const f = fixture();
    let attempts = 0;
    const input = { ...f.input, fixtureWorkerNotifier: async () => {
      attempts += 1;
      throw new Error('intercepted notification failure');
    } };
    await reconcileStalePackReviewRuns(input);
    const before = getPackReviewRun(f.run.id, f.options)?.deliveryOutcomes;
    await reconcileStalePackReviewRuns(input);
    expect(attempts).toBe(1);
    expect(before?.workerNotification).toMatchObject({
      state: 'failed', reason: 'intercepted notification failure',
    });
    expect(getPackReviewRun(f.run.id, f.options)?.deliveryOutcomes).toEqual(before);
  });

  it('recovers a missing notification after stale status was already journaled', async () => {
    const f = fixture('');
    await reconcileStalePackReviewRuns(f.input);
    const before = getPackReviewRun(f.run.id, f.options)?.deliveryOutcomes.requiredStatus;
    updatePackReviewRun(f.run.id, { linkedSessionId: 'synthetic-owner-2420' }, f.options);
    await reconcileStalePackReviewRuns(f.input);
    expect(f.notifications).toHaveLength(1);
    expect(f.statuses).toEqual(['error']);
    expect(getPackReviewRun(f.run.id, f.options)?.deliveryOutcomes.requiredStatus).toEqual(before);
  });
});

describe('Issue #2428 production scoped same-head Issue resolution', () => {
  const repository = 'chetwerikoff/orchestrator-pack';
  const prNumber = 245;
  const issueNumber = 228;
  const reviewedHead = '491c0d17a3532d9c53d4993e05bfcdeda6ec6591';
  const signature = 'c1218bc3453f2182a38b07ff4c4bbe8a24da86a2777fcaa9cb6d88ec9d37cc9e';
  const code = '228:r13-test-outside-allowed-roots';
  const syntheticCriteria = '\n## Acceptance criteria\n\n- Synthetic behavior criteria remain unchanged across the disposition.\n';
  const revisedBody = '<!-- source-revision: r12 -->\n```allowed-roots\nsrc/**\ntests/spot/test_field_benchmark_r13.py\n```\n```denylist\nvendor/**\npackages/core/**\n```\n' + syntheticCriteria;
  const terminalAt = '2026-10-08T20:40:00Z';
  const fingerprint = (value: unknown) => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  // Captured raw source payload, PR245 comment6068701751, updated_at2026-10-08T20:44:03Z.
  // Map through the same production source parser/emit seam rather than inventing a runtime finding.
  const witnessSource = { findings: [
    { type: 'scope', code, severity: 'blocking', path: 'tests/spot/test_field_benchmark_r13.py',
      summary: 'FIX_NOW: PR #245 modifies this r13 golden-test file although it is absent from the explicitly bound allowed-roots fence in both the review request and Issue #228. The r12 A8 amendment does specifically authorize switching its evaluator-entering cases to evaluate_field_adjustment_v1, but it did not amend the fenced path scope. This is a concrete scope mismatch, not an objection to that small test correction; merging as-is either violates the declared file boundary or requires bypassing its enforcement. Have the operator reconcile the r12 exception with the authoritative allowed-roots/runner declaration (add this one exact test path) and re-run the ordinary scope check; alternatively remove the out-of-scope edit and resolve A8 within an expressly authorized boundary. No new machinery is needed.', source: 'gpt-browser' },
    { type: 'quality', code: 'field:ambiguous-complete-window-undercount', severity: 'non-blocking', path: 'src/leopoker/spot/field.py',
      summary: 'DEFER: _quality_summary_v2 sets per-month and aggregate complete_response_windows to eligible-parent count minus ambiguous_response_parents. Trigger: 120 already-admitted parents, one legal complete direct SB-call/BB-raise or SB-first-aggression prefix. It reports 119 complete windows and zero incomplete_eligible_windows even though all 120 #180 direct windows passed response_window_outcome; ambiguity is the unobserved later continuation, not a missing/invalid direct window. This makes operator source-completeness diagnostics misleading, but the count-qualified ambiguous cell already refuses before frequencies or EV, so it need not block merge. Cheap correction: retain structural complete-window count N and report the ambiguous-parent count separately, as /1 does for structurally valid unsupported prefixes; no new state or gate.', source: 'gpt-browser' },
  ] };

  function fixture(settings: { scopeType?: string; scopePath?: string; allowedRoot?: string; denylist?: string[]; summary?: string; details?: string; dispositionSignature?: string; frozenBodyOverride?: string; reviewedHeadSha?: string; sourceRepoRoot?: string; projectId?: string; repositorySlug?: string; settledSourceCount?: 2 | 3; twoSource?: boolean } = {}) {
    const tier = settings.twoSource ? 'T2' : 'T3';
    const roundOrdinal = settings.twoSource ? 1 : 2;
    const accountingVersion = settings.twoSource ? PACK_REVIEW_TIERED_SOURCE_ACCOUNTING_VERSION : PACK_REVIEW_LOGICAL_CAP_MAP_VERSION;
    const sourceOrdinals = settings.twoSource ? [1, 2] : [1, 2, 3];
    const selectedHead = settings.reviewedHeadSha ?? reviewedHead;
    const selectedRepository = settings.repositorySlug ?? repository;
    const selectedProjectId = settings.projectId ?? 'orchestrator-pack';
    const scopePath = settings.scopePath ?? witnessSource.findings[0]!.path;
    const allowedRoot = settings.allowedRoot ?? scopePath;
    const liveBody = `<!-- source-revision: r12 -->\n\`\`\`allowed-roots\nsrc/**\n${allowedRoot}\n\`\`\`\n\`\`\`denylist\n${(settings.denylist ?? ['vendor/**', 'packages/core/**']).join('\n')}\n\`\`\`\n` + syntheticCriteria;
    const root = mkdtempSync(join(tmpdir(), 'pack-review-2428-'));
    roots.push(root);
    const storeRoot = join(root, 'store');
    setupHarness(storeRoot);
    const options = { projectId: selectedProjectId, storeRoot };
    if (settings.projectId) {
      const cardPath = join(process.env.XDG_CONFIG_HOME!, 'orchestrator-pack',
        'projects', selectedProjectId + '.json');
      writeFileSync(cardPath, JSON.stringify({
        projectId: selectedProjectId, repository: selectedRepository,
        primaryRoot: settings.sourceRepoRoot ?? process.cwd(), defaultBranch: 'main',
        orcaWorkspacePattern: '^synthetic-only$', orchestratorTitlePattern: '^synthetic-only$',
        browserGpt: { projectUrl: 'https://example.invalid/synthetic-only' },
      }));
    }
    const frozenBody = settings.frozenBodyOverride ?? '<!-- source-revision: r12 -->\n```allowed-roots\nsrc/**\n```\n```denylist\nvendor/**\npackages/core/**\n```\n' + syntheticCriteria;
    captureBoundIssueSnapshot({ ...options, prNumber, prHeadSha: selectedHead, issueNumber, issueBody: frozenBody });
    let authority = initializePackReviewAuthority({
      prNumber, headSha: selectedHead, tier, capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION, options,
    });
    if (!settings.twoSource) authority = commitPackReviewTerminal({
      prNumber, expectedTransitionSeq: authority.transitionSeq, status: 'clean', findingCount: 0, options,
      terminal: { schemaVersion: 1, terminalContractVersion: 2, terminalSource: 'normal', runId: 'fixture-r1',
        targetSha: selectedHead, reviewVerdict: 'clean', findingCount: 0, findingsDigest: fingerprint([]),
        automaticBudgetDisposition: 'consume', logicalRoundOrdinal: 1 },
    });
    const sourcePayload = JSON.stringify({ findings: [
      { ...witnessSource.findings[0], type: settings.scopeType ?? 'scope', path: scopePath,
        summary: settings.summary ?? witnessSource.findings[0]!.summary,
        ...(settings.details ? { details: settings.details } : {}) }, witnessSource.findings[1],
    ] });
    const mapped = mapGptReplyToReviewPayload(sourcePayload);
    const [blocker, deferred] = mapped.findings;
    if (!blocker || !deferred) throw new Error('observed source payload lost its two findings');
    const sourceSignature = settings.dispositionSignature ?? blocker.fingerprint;
    const run = createPackReviewRun({ ...options, prNumber, headSha: selectedHead, trustedPackRoot: process.cwd(),
      sourceRepoRoot: settings.sourceRepoRoot ?? process.cwd(), canonicalRepository: selectedRepository, resolvedReviewer: 'gpt',
      accountingVersion, reviewCycleId: authority.cycle!.cycleId,
      logicalRoundOrdinal: roundOrdinal, logicalRoundCap: roundOrdinal, now: new Date(terminalAt),
    }).run;
    const sourceProofs = sourceOrdinals.map((ordinal) => {
      const slotId = `source-${String(ordinal).padStart(2, '0')}`;
      const invocationId = `24280000-0000-4000-8000-${String(ordinal).padStart(12, '0')}`;
      const identity = { repository: selectedRepository, prNumber, headSha: selectedHead, runId: run.id, slotId, invocationId };
      const body = formatPackGptSourceCommentEnvelope(identity, ordinal === 1 ? sourcePayload : 'NO_FINDINGS');
      const comment: PackGptSourceGithubComment = {
        id: 6068301800 + ordinal, body, actorLogin: 'chetwerikoff',
        createdAt: terminalAt, updatedAt: terminalAt,
        url: `https://github.com/${selectedRepository}/pull/${prNumber}#issuecomment-${6068301800 + ordinal}`,
        issueUrl: `https://api.github.com/repos/${selectedRepository}/issues/${prNumber}`,
      };
      return { identity, comment, receipt: {
        ...identity, commentId: comment.id, commentUrl: comment.url, actorLogin: comment.actorLogin,
        createdAt: comment.createdAt, updatedAt: comment.updatedAt,
        bodySha256: createHash('sha256').update(body, 'utf8').digest('hex'),
      } };
    });
    const sourceTransport: PackGptSourceCommentTransport = {
      resolveActorLogin: async () => 'chetwerikoff',
      listComments: async () => sourceProofs.slice(0, settings.settledSourceCount ?? sourceOrdinals.length).map((item) => item.comment),
      getComment: async (id) => {
        const match = sourceProofs.find((item) => item.comment.id === id);
        if (!match) throw new Error('original exact source comment missing');
        return match.comment;
      },
    };
    const findings = [{ ...blocker, sourceSlotId: 'source-01' }, { ...deferred, sourceSlotId: 'source-01' }];
    updatePackReviewRun(run.id, { reviewRound: {
      schema: 'pack-review-gpt-round/v1', reviewer: 'gpt', tier, accountingVersion,
      roundOrdinal, cardinality: sourceOrdinals.length, issueNumber, boundIssueSnapshotDigest: computeBoundIssueSnapshotHash(frozenBody),
      settledSourceCount: settings.settledSourceCount ?? sourceOrdinals.length,
      sourceSlots: sourceOrdinals.map((ordinal) => {
        const slotId = `source-${String(ordinal).padStart(2, '0')}`;
        const invocationId = sourceProofs[ordinal - 1]!.identity.invocationId;
        if (ordinal === 3 && settings.settledSourceCount === 2) return {
          slotId, ordinal, lifecycle: 'terminal' as const, invocationId, attemptOrdinal: 1,
          terminalClass: 'driver_error:original_source_incomplete',
          terminalResult: { schema: 'turn-result/v1', state: 'driver_error', cause: 'original_source_incomplete',
            scope: 'none', send_count: 0, invocation_id: invocationId },
        };
        return { slotId, ordinal, lifecycle: 'terminal' as const, invocationId, attemptOrdinal: 1,
          terminalClass: ordinal === 1 ? 'complete_findings' : 'complete_clean',
          payload: ordinal === 1 ? { verdict: 'findings', findingCount: 2, findings: [blocker, deferred] } : { verdict: 'clean', findingCount: 0, findings: [] },
          terminalResult: { schema: 'turn-result/v1', state: 'ok', cause: 'github_source_comment_credentialed', scope: 'none', send_count: 1, invocation_id: invocationId, source_comment_authority: 'credentialed_github',
            source_comment_receipt: sourceProofs[ordinal - 1]!.receipt } };
      }),
    } }, options);
    setPackReviewRunTerminal(run.id, 'changes_requested',
      { reviewVerdict: 'findings', findingCount: 2, findings },
      { ...options, now: new Date('2026-10-08T20:46:00Z') });
    authority = commitPackReviewTerminal({
      prNumber, expectedTransitionSeq: authority.transitionSeq, status: 'changes_requested', findingCount: 2, options,
      terminal: { schemaVersion: 1, terminalContractVersion: 2, terminalSource: 'normal', runId: run.id,
        targetSha: selectedHead, reviewVerdict: 'findings', findingCount: 2, findingsDigest: fingerprint(findings),
        automaticBudgetDisposition: 'consume', logicalRoundOrdinal: roundOrdinal },
    });
    const reviewId = 6068701800;
    updatePackReviewRun(run.id, { githubReviewId: reviewId, githubReviewEvent: 'COMMENT' }, options);
    const review: GithubReviewSummary = {
      id: reviewId, state: 'COMMENTED', userLogin: 'chetwerikoff',
      submittedAt: '2026-10-08T20:45:00Z', commitId: selectedHead,
      url: `https://github.com/${selectedRepository}/pull/${prNumber}#pullrequestreview-${reviewId}`,
      body: `## Pack review — findings\n\nRun: \`${run.id}\`\nHead: \`${selectedHead}\`\n`
        + (settings.settledSourceCount === 2 ? 'Sources: 2/3 (degraded after timeout)\n' : '')
        + `\n### scope finding\n${blocker.body}\n`,
    };
    const reviewTransport: GithubReviewTransport = {
      resolveActorLogin: async () => 'chetwerikoff',
      listReviews: async () => [review],
      postReview: async () => { throw new Error('offline review POST forbidden'); },
      dismissReview: async () => { throw new Error('offline review dismissal forbidden'); },
    };
    // Captured witness R2 ordinary bullet shape; earlier R1 FIXED text must not authorize R2.
    const comment = { id: 6068301792, issue_url: `https://api.github.com/repos/${selectedRepository}/issues/${prNumber}`,
      html_url: `https://github.com/${selectedRepository}/pull/${prNumber}#issuecomment-6068301792`,
      user: { login: 'chetwerikoff' }, author_association: 'OWNER',
      created_at: '2026-10-08T20:50:00Z', updated_at: '2026-10-08T20:51:48Z',
      body: `R1 FIXED in code.\n\n## R2 dispositions — run \`${run.id}\`, head \`${selectedHead}\`\n\nTerminal REVIEW: \`${reviewId}\`\nReviewed Issue digest: \`${computeBoundIssueSnapshotHash(frozenBody)}\`\nCorrected Issue revision: \`r12\`\n\n- **FIXED — blocking scope finding \`${code}\`** (source signature \`${sourceSignature}\`). The live r12 Issue now includes \`${allowedRoot}\` in \`allowed-roots\`, under the operator amendment note.${allowedRoot === scopePath ? '' : ` This root covers \`${scopePath}\`.`} No code or behavior change was made for this disposition.\n- **DEFER — non-blocking \`field:ambiguous-complete-window-undercount\`**.`,
    };
    const issue = { node_id: 'fixture-issue-node', number: issueNumber, html_url: `https://github.com/${selectedRepository}/issues/${issueNumber}`,
      repository_url: `https://api.github.com/repos/${selectedRepository}`, body: liveBody };
    const statuses: Array<{ state: string; context: string }> = [];
    const transports = { issue, comment, review, sourceProofs,
      files: [{ filename: scopePath, sha: 'b'.repeat(40), status: 'modified',
        patch: '@@ -1 +1 @@\n-old fixture\n+corrected fixture' }],
      pr: { number: prNumber, url: `https://api.github.com/repos/${selectedRepository}/pulls/${prNumber}`,
        head: { sha: selectedHead }, base: { ref: 'main' }, state: 'open', changed_files: 1, body: `Closes #${issueNumber}` } };
    const read = vi.fn(async (request: Parameters<typeof runProcess>[0]) => {
      const args = request.args ?? [];
      const endpoint = args.find((arg) => String(arg).startsWith('repos/')) ?? (args.includes('user') ? 'user' : undefined);
      const response = endpoint === `repos/${selectedRepository}/pulls/${prNumber}` ? transports.pr
        : endpoint?.includes(`/pulls/${prNumber}/files?`) ? transports.files
        : endpoint === `repos/${selectedRepository}/issues/${issueNumber}` ? transports.issue
        : endpoint?.endsWith('/comments') ? [[transports.comment]]
        : endpoint?.includes('/issues/comments/') ? transports.comment
        : endpoint === 'user' ? { login: 'chetwerikoff' } : undefined;
      if (!response) throw new Error(`unexpected offline transport: ${args.join(' ')}`);
      return { ok: true, outcome: 'exit' as const, exitCode: 0, stdout: endpoint === 'user' ? 'chetwerikoff' : JSON.stringify(response), stderr: '',
        timedOut: false, cancelled: false, signal: null, durationMs: 1 };
    });
    const input = { ...options, sourceRepoRoot: settings.sourceRepoRoot ?? process.cwd(), repoSlug: selectedRepository, prNumber, immediate: true,
      fixtureCurrentPrHeadSha: selectedHead, fixtureReviewCompareStatus: 'identical',
      fixturePrState: 'OPEN', fixturePrBody: `Closes #${issueNumber}`,
      fixtureIssueNumber: issueNumber, fixtureIssueTitle: '[T3] Synthetic scope-only resolution',
      fixtureIssueBody: liveBody,
      fixtureGptSourceCommentTransport: sourceTransport,
      fixtureGithubReviewTransport: reviewTransport,
      fixtureSameHeadIssueResolutionRunner: read as typeof runProcess,
      fixtureRequiredCiPolicy: { contexts: ['CI', 'orchestrator-pack/pack-review'] },
      fixtureRequiredCiChecks: [{ name: 'CI', state: 'SUCCESS' }, { name: 'orchestrator-pack/pack-review', state: 'FAILURE' }],
      fixtureRequiredStatusWriter: async (request: { state: string; context: string }) => { statuses.push(request); },
      fixtureRequiredStatusReader: async (_headSha: string) => statuses.at(-1)?.state,
    };
    return { input, options, authority, run, transports, read, statuses, frozenBody, sourcePayload };
  }

  // Strict-descendant status recovery cases now carry a preflight snapshot of
  // the *same* live Issue body. The original fixture above remains amended
  // for the separate same-head Issue-only authority tests.
  function unchangedDescendantFixture() {
    const f = fixture({ frozenBodyOverride: revisedBody });
    Object.assign(f.input, {
      fixturePrBody: `Closes #${issueNumber}`, fixtureIssueNumber: issueNumber,
      fixturePrState: 'OPEN', fixtureIssueTitle: '[T3] Frozen Issue 228',
      fixtureIssueBody: revisedBody,
    });
    return f;
  }

  function authenticateFinalCapOriginal(f: ReturnType<typeof fixture>) {
    updatePackReviewRun(f.run.id, {
      boundIssueSnapshotDigest: computeBoundIssueSnapshotHash(f.frozenBody),
      journalOutcome: {
        state: 'persisted', recordedAtUtc: '2026-10-08T20:46:00Z',
        reason: 'original-authenticated-review',
        idempotencyKey: 'verdict:' + f.run.id + ':' + f.authority.terminal!.targetSha,
        attempts: 1,
      },
      deliveryOutcomes: {
        githubComment: {
          state: 'succeeded', recordedAtUtc: '2026-10-08T20:46:00Z',
          reason: 'comment_posted',
          idempotencyKey: 'github-comment:' + f.run.id + ':' + f.authority.terminal!.targetSha,
        },
        requiredStatus: {
          state: 'succeeded', recordedAtUtc: '2026-10-08T20:46:00Z',
          reason: 'status_failure',
          idempotencyKey: 'required-status:orchestrator-pack/pack-review:' + f.authority.terminal!.targetSha,
        },
      },
    }, f.options);
    return getPackReviewRun(f.run.id, f.options)!;
  }

  // A completed runner-owned ordinary delta is created by the same protected
  // run-store API as production, rather than an ad-hoc in-memory verdict.
  // Each frozen GPT source slot has ordinary clean terminal evidence. This
  // fixture proves reloaded exact-F/T reuse; no reviewer is sent again.
  function completeFinalCapDelta(
    f: ReturnType<typeof fixture>,
    toSha: string,
    issueBody: string,
    fromSha: string = f.authority.terminal!.targetSha,
    outstanding?: unknown[],
    verdict: 'clean' | 'findings' = 'clean',
    delivered = true,
  ) {
    const original = authenticateFinalCapOriginal(f);
    const oldRound = original.reviewRound!;
    const outstandingFindings = outstanding ?? [...original.findings];
    let authority = readPackReviewAuthority(prNumber, f.options)!;
    if (authority.currentHeadSha !== toSha) {
      authority = observePackReviewHead({
        prNumber, expectedTransitionSeq: authority.transitionSeq, headSha: toSha,
        options: f.options,
      });
    }
    const digest = computeBoundIssueSnapshotHash(issueBody);
    const identityInput = {
      originalRunId: original.id, originalCycleId: authority.cycle!.cycleId,
      repository: f.input.repoSlug, prNumber,
      selectedBaseRef: 'origin/main', fromSha, toSha,
      reviewer: 'gpt' as const,
      sourceSlotIds: oldRound.sourceSlots.map((slot) => slot.slotId),
      issueDigest: digest, priorFindings: outstandingFindings,
    };
    const contextDigest = createHash('sha256').update(stableJson({
      originalRunId: identityInput.originalRunId,
      cycleId: identityInput.originalCycleId,
      repository: identityInput.repository.toLowerCase(),
      prNumber: identityInput.prNumber,
      selectedBaseRef: identityInput.selectedBaseRef,
      fromSha: identityInput.fromSha, toSha: identityInput.toSha,
      reviewer: identityInput.reviewer,
      sourceSlotIds: identityInput.sourceSlotIds,
      issueDigest: identityInput.issueDigest, unresolved: identityInput.priorFindings,
    })).digest('hex');
    const deltaIdentity = { ...identityInput, contextDigest };
    const plannedRound = {
      ...oldRound, boundIssueSnapshotDigest: digest, settledSourceCount: undefined,
      sourceSlots: oldRound.sourceSlots.map((slot) =>
        ({ slotId: slot.slotId, ordinal: slot.ordinal, lifecycle: 'planned' as const })),
    };
    const delta = createPackReviewRun({
      ...f.options, prNumber, headSha: toSha,
      sourceRepoRoot: f.input.sourceRepoRoot, trustedPackRoot: process.cwd(),
      canonicalRepository: f.input.repoSlug, resolvedReviewer: 'gpt',
      reviewCycleId: authority.cycle!.cycleId,
      accountingVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      surface: 'pack-review-runner', startReason: 'final-cap-delta',
      automaticBudgetDisposition: 'non_consuming_explicit',
      allowRunnerFinalCapDeltaStart: true, boundIssueSnapshotDigest: digest,
      finalCapDelta: deltaIdentity, reviewRound: plannedRound,
    });
    expect(delta.created, JSON.stringify(delta)).toBe(true);
    const { sourceSlotId: _slot, ...deltaFinding } = (original.findings[0] ?? {}) as Record<string, unknown>;
    const sourceSlots = oldRound.sourceSlots.map((slot, index) => {
      const invocationId = `28350000-0000-4000-8000-${String(slot.ordinal).padStart(12, '0')}`;
      const findings = verdict === 'findings' && index === 0 ? [deltaFinding] : [];
      const commentIdentity = {
        repository: f.input.repoSlug, prNumber, headSha: toSha,
        runId: delta.run.id, slotId: slot.slotId, invocationId,
      };
      const sourceReply = findings.length > 0
        ? JSON.stringify({ findings: [JSON.parse(f.sourcePayload).findings[0]] }) : 'NO_FINDINGS';
      const sourceBody = formatPackGptSourceCommentEnvelope(commentIdentity, sourceReply);
      return {
        slotId: slot.slotId, ordinal: slot.ordinal, lifecycle: 'terminal' as const,
        invocationId, attemptOrdinal: 1,
        terminalClass: findings.length > 0 ? 'complete_findings' : 'complete_clean',
        payload: { verdict: findings.length > 0 ? 'findings' : 'clean', findingCount: findings.length, findings },
        terminalResult: {
          schema: 'turn-result/v1', state: 'ok', scope: 'none', send_count: 1,
          cause: 'github_source_comment_credentialed', invocation_id: invocationId,
          source_comment_authority: 'credentialed_github',
          source_comment_receipt: {
            ...commentIdentity, commentId: 28350000 + slot.ordinal,
            commentUrl: `https://github.com/${f.input.repoSlug}/pull/${prNumber}#issuecomment-${28350000 + slot.ordinal}`,
            actorLogin: 'chetwerikoff', createdAt: '2026-10-14T01:00:00Z',
            updatedAt: '2026-10-14T01:00:00Z',
            bodySha256: createHash('sha256').update(sourceBody).digest('hex'),
          },
        },
      };
    });
    updatePackReviewRun(delta.run.id, {
      reviewRound: { ...plannedRound, settledSourceCount: sourceSlots.length, sourceSlots },
    }, f.options);
    const deltaReviewId = 28360000 + (toSha === fromSha ? 0 : 1);
    const deltaReviewUrl = `https://github.com/${f.input.repoSlug}/pull/${prNumber}#pullrequestreview-${deltaReviewId}`;
    const deltaFindings = verdict === 'findings'
      ? [{ ...deltaFinding, sourceSlotId: sourceSlots[0]!.slotId }] : [];
    setPackReviewRunTerminal(delta.run.id, verdict === 'findings' ? 'changes_requested' : 'up_to_date', {
      reviewVerdict: verdict, findingCount: deltaFindings.length, findings: deltaFindings,
      ...(delivered ? {
        githubReviewId: deltaReviewId, githubReviewUrl: deltaReviewUrl,
        githubReviewEvent: 'COMMENT' as const,
        githubReviewReconciliation: {
          schemaVersion: 1 as const, event: 'COMMENT' as const, phase: 'complete' as const,
          actorLogin: 'chetwerikoff',
          commentBody: `## Pack review — ${verdict === 'findings' ? 'findings' : 'no findings'}\n\nRun: \`${delta.run.id}\`\nHead: \`${toSha}\`\n`,
          commentReviewId: deltaReviewId, commentReviewUrl: deltaReviewUrl,
          pendingDismissalReviewIds: [], dismissedReviewIds: [],
          preparedAtUtc: '2026-10-14T01:00:00Z', updatedAtUtc: '2026-10-14T01:00:00Z',
        },
      } : {}),
      journalOutcome: {
        state: 'persisted', recordedAtUtc: new Date().toISOString(),
        reason: 'ordinary-delta-source-census', idempotencyKey: 'verdict:' + delta.run.id + ':' + toSha,
        attempts: 1,
      },
      deliveryOutcomes: delivered ? {
        githubComment: {
          state: 'succeeded', recordedAtUtc: new Date().toISOString(),
          reason: 'comment_posted', idempotencyKey: 'github-comment:' + delta.run.id + ':' + toSha,
        },
      } : {},
    }, f.options);
    const reloaded = getPackReviewRun(delta.run.id, f.options)!;
    expect(reloaded.finalCapDelta).toEqual(deltaIdentity);
    expect(reloaded.reviewVerdict).toBe(verdict);
    expect(reloaded.reviewRound?.sourceSlots.map((slot) => slot.terminalClass))
      .toEqual(sourceSlots.map((slot) => slot.terminalClass));
    expect(reloaded.automaticBudgetDisposition).toBe('non_consuming_explicit');
    expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.consumedRoundOrdinals).toEqual([1, 2]);
    return reloaded;
  }

  it('Issue #2835: a persisted clean T that omitted H1 blocking findings cannot settle', async () => {
    const f = unchangedDescendantFixture();
    const delta = completeFinalCapDelta(f, HEAD, revisedBody, reviewedHead, []);
    // This is a fully journaled, source-complete, self-digest-consistent
    // ordinary result, but its prompt context omitted the outstanding H1
    // blocker. Neither current-head ancestry nor an accepted COMMENT erases it.
    expect(delta.finalCapDelta?.priorFindings).toEqual([]);
    expect(getPackReviewRun(f.run.id, f.options)?.findings.length).toBeGreaterThan(0);
    f.input.fixtureCurrentPrHeadSha = HEAD;
    f.input.fixtureReviewCompareStatus = 'ahead';
    const result = await reconcileStalePackReviewRuns(f.input);
    expect(result.results).toContainEqual(expect.objectContaining({
      prNumber, headSha: HEAD, finalCapSettlement: true, settled: false,
      reason: 'final_cap_delta_review_chain_unverified',
    }));
    expect(f.statuses.some((status) => status.state === 'success')).toBe(false);
    expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.reviewStageComplete).not.toBe(true);
    expect(listPackReviewRuns(f.options)).toHaveLength(2);
  });

  it.each(['scoped reconcile', 'PR-led start', 'unauthorized', 'wrong-head', 'wrong-diff',
    'changed-behavior', 'body-drift', 'not-descendant', 'outside-scope', 'red-ci',
    'guarded-declaration', 'guarded-declaration-start', 'guard-free-declaration',
    'unverified-declaration', 'wrong-issue-declaration', 'denied-declaration'] as const)(
    'Issue #2815: generic scope-only strict-descendant settlement via %s', async (mode) => {
      const f = fixture({ settledSourceCount: 2,
        ...(mode === 'denied-declaration' ? {
          denylist: ['vendor/**', 'packages/core/**', 'docs/declarations/**'],
          frozenBodyOverride: revisedBody.replace('tests/spot/test_field_benchmark_r13.py\n', '')
            .replace('vendor/**\n', 'vendor/**\ndocs/declarations/**\n'),
        } : {}) });
      const guard = mode.includes('declaration')
        ? vi.spyOn(prScopeDeclaration, 'resolvePrScopeGuardApplicability').mockReturnValue({
          repository, status: mode === 'guard-free-declaration' ? 'guard-free'
            : mode === 'unverified-declaration' ? 'unverified' : 'guarded',
        }) : null;
      try {
      const before = getPackReviewRun(f.run.id, f.options)!;
      f.transports.pr.head.sha = HEAD;
      if (guard) {
        f.transports.files.push({ filename: `docs/declarations/${mode === 'wrong-issue-declaration' ? issueNumber + 1 : issueNumber}.pr-scope.json`,
          sha: 'c'.repeat(40), status: 'modified', patch: '@@ -1 +1 @@\n-old declaration\n+regenerated declaration' });
        f.transports.pr.changed_files = f.transports.files.length;
      }
      const digest = createHash('sha256').update(stableJson(f.transports.files.map((file) => ({
        ...file, previous_filename: null,
      })).sort((a, b) => a.filename.localeCompare(b.filename)))).digest('hex');
      f.transports.comment.body += `\nFix head: \`${mode === 'wrong-head' ? 'f'.repeat(40) : HEAD}\`\nFix diff: \`${mode === 'wrong-diff' ? '0'.repeat(64) : digest}\`\n`;
      if (mode === 'unauthorized') f.transports.comment.user.login = 'untrusted';
      if (mode === 'changed-behavior') f.transports.issue.body += 'New behavior requirement\n';
      if (mode === 'body-drift') f.transports.issue.body = 'Unrelated prose\n' + f.transports.issue.body;
      if (mode === 'outside-scope') f.transports.files[0]!.filename = 'unrelated/other.ts';
      const target = { ...f.input, fixtureCurrentPrHeadSha: HEAD,
        fixtureIssueBody: f.transports.issue.body,
        fixtureReviewCompareStatus: mode === 'not-descendant' ? 'diverged' : 'ahead',
        fixtureRequiredCiChecks: [{ name: 'CI', state: mode === 'red-ci' ? 'FAILURE' : 'SUCCESS' }],
      };
      const positive = mode === 'scoped reconcile' || mode === 'PR-led start'
        || mode === 'guarded-declaration' || mode === 'guarded-declaration-start';
      if (positive) completeFinalCapDelta(f, HEAD, f.transports.issue.body);
      if (mode === 'PR-led start' || mode === 'guarded-declaration-start') {
        const result = await startPackReview({ ...target, headSha: HEAD, claimMode: 'acquire',
          fixtureRepoSlug: repository, fixturePostReviewHeadSha: HEAD,
          fixturePostReviewPrBody: 'Closes #' + issueNumber });
        expect(result, JSON.stringify(result)).toMatchObject({ ok: true, created: false,
          reason: 'final_cap_descendant_settled', publicationVerified: true });
      } else {
        const result = await reconcileStalePackReviewRuns(target);
        expect(result.results.some((entry) => entry.settled === true), JSON.stringify(result)).toBe(positive);
        if (!positive) expect(result.results.some((entry) => typeof entry.nextAction === 'string')).toBe(true);
      }
      expect(f.statuses.some((status) => status.state === 'success')).toBe(positive);
      expect(getPackReviewRun(f.run.id, f.options)?.reviewRound).toEqual(before.reviewRound);
      expect(readPackReviewAuthority(prNumber, f.options)?.terminal).toEqual(f.authority.terminal);
      expect(listPackReviewRuns(f.options)).toHaveLength(positive ? 2 : 1);
      if (positive) {
        const again = await reconcileStalePackReviewRuns(target);
        expect(again.results, JSON.stringify(again)).toContainEqual(expect.objectContaining({ settled: true }));
        expect(f.statuses.filter((status) => status.state === 'success')).toHaveLength(1);
      }
      } finally { guard?.mockRestore(); }
    },
  );


  it('Issue #2790: one registered non-pack target-mode corrected-scope final-cap fixture authorizes each observed REST/COMMENT or registered GraphQL call', async () => {
    const projectId = 'synthetic-2790';
    const targetRepository = 'chetwerikoff/synthetic-2790';
    const primaryRoot = mkdtempSync(join(tmpdir(), 'pack-review-2790-target-'));
    roots.push(primaryRoot);
    expect(runProcessSync({
      command: 'git', args: ['init', '-q', primaryRoot], cwd: process.cwd(), inheritParentEnv: false,
    }).ok).toBe(true);
    expect(runProcessSync({
      command: 'git', args: ['-C', primaryRoot, 'remote', 'add', 'origin',
        `https://github.com/${targetRepository}.git`], cwd: process.cwd(), inheritParentEnv: false,
    }).ok).toBe(true);
    const f = fixture({ projectId, repositorySlug: targetRepository, sourceRepoRoot: primaryRoot });
    const selected = resolveTargetContext({ projectId, env: process.env });
    expect(selected.repository).toBe(targetRepository);
    expect(selected.projectId).toBe(projectId);
    expect(targetRepository).not.toBe(repository);
    expect(f.authority.terminal?.targetSha).toBe(reviewedHead);
    expect(f.authority.cycle).toMatchObject({
      state: 'at_cap_open_findings', consumedRoundOrdinals: [1, 2], frozenCap: 2,
    });
    const originalRun = getPackReviewRun(f.run.id, f.options);
    expect(originalRun?.reviewRound?.sourceSlots).toHaveLength(3);
    expect(originalRun?.githubReviewId).toBe(f.transports.review.id);
    const observedArgv: string[][] = [];
    const refusals: string[] = [];
    const targetRunner = vi.fn(async (request: Parameters<typeof runProcess>[0]) => {
      const args = (request.args ?? []).map(String);
      observedArgv.push(args);
      try {
        authorizeTargetGhInvocation({
          context: selected,
          argv: args,
          env: { ...process.env, GH_REPO: targetRepository, GH_HOST: 'github.com' },
        });
      } catch (error) {
        if (error instanceof TargetGhAuthorizationError) refusals.push(error.code);
        throw error;
      }
      return f.read(request);
    });
    const result = await reconcileStalePackReviewRuns({
      ...f.input,
      fixtureSameHeadIssueResolutionRunner: targetRunner,
    });
    const graphql = observedArgv.filter((args) => args[0] === 'api' && args[1] === 'graphql');
    if (graphql.length > 0) {
      const inventory = JSON.parse(readFileSync(join(process.cwd(),
        'scripts/lib/graphql-quota-github-read-inventory.json'), 'utf8')) as {
          rows: Array<{ id: string; query: string }>;
        };
      const registered = inventory.rows.filter((row) => row.id === 'issue-body-edit-evidence');
      expect(registered).toHaveLength(1);
      expect(graphql).toEqual([[
        'api', 'graphql', '-f', 'query=' + registered[0]!.query,
        '-f', 'owner=chetwerikoff', '-f', 'name=synthetic-2790',
        '-F', 'number=' + issueNumber,
      ]]);
      expect(refusals).toContain('target-gh-graphql-unsupported');
      expect(result.results).toContainEqual(expect.objectContaining({
        settled: false, reason: 'same_head_resolution_unproven',
      }));
      expect(f.statuses.some((item) => item.state === 'success')).toBe(false);
    } else {
      expect(refusals).toEqual([]);
      expect(result.results).toContainEqual(expect.objectContaining({
        prNumber, headSha: reviewedHead, settled: true,
        reason: 'final_cap_same_head_issue_resolution_settled',
        statusPublished: true,
      }));
      expect(observedArgv.filter((args) =>
        args.join(' ') === 'api repos/' + targetRepository + '/issues/' + issueNumber,
      )).toHaveLength(3);
      // The live Issue body is the scope authority: no disposition COMMENT census.
      expect(observedArgv.some((args) =>
        args.includes('repos/' + targetRepository + '/issues/' + prNumber + '/comments'),
      )).toBe(false);
      expect(f.statuses).toContainEqual(expect.objectContaining({
        state: 'success', context: 'orchestrator-pack/pack-review',
      }));
      expect(readPackReviewAuthority(prNumber, f.options)?.terminal).toEqual(f.authority.terminal);
      expect(readPackReviewAuthority(prNumber, f.options)?.cycle).toMatchObject({
        state: 'closed', reviewStageComplete: true, settlementKind: 'same_head_issue_resolution',
      });
    }
    expect(observedArgv.length).toBeGreaterThanOrEqual(3);
    expect(targetRunner).toHaveBeenCalledTimes(observedArgv.length);
    expect(observedArgv.some((args) => args.some((arg) =>
      arg.startsWith('repos/' + repository + '/')))).toBe(false);
  });

  it('Issue #2748: transient 409 on exact-head status read retries observation without another round', async () => {
    const f = fixture();
    let reads = 0;
    Object.assign(f.input, {
      fixtureRequiredStatusReader: async () => {
        reads += 1;
        if (reads <= 2) throw new Error('HTTP 409: synthetic GitHub conflict');
        return f.statuses.at(-1)?.state;
      },
    });
    const result = await reconcileStalePackReviewRuns(f.input);
    expect(result.results).toContainEqual(expect.objectContaining({
      settled: true, reason: 'final_cap_same_head_issue_resolution_settled',
    }));
    expect(reads).toBeGreaterThanOrEqual(4);
    expect(f.statuses.filter((row) => row.state === 'success')).toHaveLength(1);
    expect(listPackReviewRuns(f.options)).toHaveLength(1);
    expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.consumedRoundOrdinals).toEqual([1, 2]);
  });

  it('Issue #2748: persistent exact-head status 409 never confirms success or spends a round', async () => {
    const f = fixture();
    let reads = 0;
    Object.assign(f.input, {
      fixtureRequiredStatusReader: async () => {
        reads += 1;
        throw new Error('HTTP 409: persistent synthetic GitHub conflict');
      },
    });
    const result = await reconcileStalePackReviewRuns(f.input);
    expect(result.results).toContainEqual(expect.objectContaining({
      settled: false, reason: 'status_not_published',
      detail: expect.stringContaining('final_cap_status_read_failed'),
    }));
    expect(reads).toBe(3);
    expect(f.statuses.some((row) => row.state === 'success')).toBe(false);
    expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.consumedRoundOrdinals).toEqual([1, 2]);
    expect(listPackReviewRuns(f.options)).toHaveLength(1);
  });

  it('settles the observed final R2 same-head Issue-only scope correction and publishes status', async () => {
    const f = fixture();
    expect(Date.parse(getPackReviewRun(f.run.id, f.options)?.completedAtUtc ?? '')).toBeGreaterThan(
      Date.parse(f.transports.review.submittedAt),
    );
    const before = getPackReviewRun(f.run.id, f.options);
    expect(before?.findings[0]).toMatchObject({ category: 'scope', fingerprint: signature, body: expect.stringContaining('type: scope\n') });
    const result = await reconcileStalePackReviewRuns(f.input);
    expect(result.results).toContainEqual(expect.objectContaining({ settled: true, reason: 'final_cap_same_head_issue_resolution_settled' }));
    expect(readPackReviewAuthority(prNumber, f.options)).toMatchObject({
      terminal: f.authority.terminal, currentHeadSha: reviewedHead,
      cycle: { state: 'closed', reviewStageComplete: true, consumedRoundOrdinals: [1, 2],
        settlementKind: 'same_head_issue_resolution', cycleId: f.authority.cycle!.cycleId },
    });
    expect(f.statuses).toContainEqual(expect.objectContaining({ state: 'success', context: 'orchestrator-pack/pack-review' }));
    expect(getPackReviewRun(f.run.id, f.options)?.reviewRound).toEqual(before?.reviewRound);
    const settled = readPackReviewAuthority(prNumber, f.options);
    await reconcileStalePackReviewRuns(f.input);
    expect(readPackReviewAuthority(prNumber, f.options)?.transitionSeq).toBe(settled?.transitionSeq);
  });


  it.each(['authority-file', 'head-read', 'malformed-head'] as const)(
    'Issue #2916: scoped original findings precheck %s preserves requested identity and restores same-head disposition', async (fault) => {
      const f = fixture();
      authenticateFinalCapOriginal(f);
      const before = listPackReviewRuns(f.options).map((run) => run.id).sort();
      const original = getPackReviewRun(f.run.id, f.options);
      const authorityFile = join(f.options.storeRoot, 'authority', `pr-${prNumber}.json`);
      const savedAuthority = readFileSync(authorityFile);
      const sends = vi.fn(async () => { throw new Error('replacement source forbidden'); });
      const post = vi.fn(async () => { throw new Error('replacement COMMENT forbidden'); });
      const input = { ...f.input, fixtureBeforeGptSourceCommentCensus: sends,
        fixtureGithubReviewTransport: { ...f.input.fixtureGithubReviewTransport, postReview: post } };
      if (fault === 'authority-file') {
        rmSync(authorityFile);
        mkdirSync(authorityFile);
      }
      try {
        const blocked = await reconcileStalePackReviewRuns({
          ...input, ...(fault === 'authority-file' ? {} : {
            fixtureReadCurrentPrHead: async () => {
              if (fault === 'head-read') throw new Error('synthetic head read outage');
              return 'not-a-sha';
            },
          }),
        });
        const reason = fault === 'authority-file'
          ? 'final_cap_run_store_access_failed' : 'final_cap_settlement_head_not_observed';
        expect(blocked.results).toHaveLength(1);
        expect(blocked.results[0]).toMatchObject({ prNumber, reason, settled: false,
          refusalMeasurement: { state: 'recorded' },
          nextAction: expect.stringContaining(fault === 'authority-file'
            ? 'original authority document' : 'Restore the live GitHub PR head read'),
        });
        expect(blocked.results[0]).not.toHaveProperty('headSha');
        const occurrences = listPackReviewFinalCapRefusals(f.options);
        expect(occurrences).toHaveLength(1);
        expect(occurrences[0]).toMatchObject({ projectId: f.options.projectId,
          canonicalRepository: repository, prNumber, reason });
        expect(occurrences[0]).not.toHaveProperty('headSha');
        expect(f.statuses).toEqual([]);
        expect(listPackReviewRuns(f.options).map((run) => run.id).sort()).toEqual(before);
      } finally {
        if (fault === 'authority-file') {
          rmSync(authorityFile, { recursive: true });
          writeFileSync(authorityFile, savedAuthority);
        }
      }
      expect(readFileSync(authorityFile)).toEqual(savedAuthority);
      const restored = await reconcileStalePackReviewRuns(input);
      expect(restored.results, JSON.stringify(restored)).toContainEqual(expect.objectContaining({
        reason: 'final_cap_same_head_issue_resolution_settled', settled: true, statusPublished: true,
      }));
      expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.consumedRoundOrdinals).toEqual([1, 2]);
      expect(listPackReviewRuns(f.options).map((run) => run.id).sort()).toEqual(before);
      expect(getPackReviewRun(f.run.id, f.options)?.reviewRound).toEqual(original?.reviewRound);
      expect(listPackReviewFinalCapRefusals(f.options)).toHaveLength(1);
      expect(sends).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
    },
  );

  it('Issue #2748: removing a frozen allowed root cannot use a disposition-only correction', async () => {
    const f = fixture();
    f.transports.issue.body = f.transports.issue.body.replace('src/**\n', '');
    f.input.fixtureIssueBody = f.transports.issue.body;
    const original = readPackReviewAuthority(prNumber, f.options);
    const result = await reconcileStalePackReviewRuns(f.input);
    expect(result.results).toContainEqual(expect.objectContaining({
      settled: false, reason: 'same_head_resolution_unproven',
      detail: expect.stringContaining('unrelated changes beyond added scope roots'),
    }));
    expect(readPackReviewAuthority(prNumber, f.options)).toEqual(original);
    expect(f.statuses).toEqual([]);
  });

  it('Issue #2748: reactions cannot change an accepted same-head publication digest', async () => {
    const f = fixture();
    const first = await reconcileStalePackReviewRuns(f.input);
    expect(first.results).toContainEqual(expect.objectContaining({ settled: true }));
    const settled = readPackReviewAuthority(prNumber, f.options);
    Object.assign(f.transports.comment, { reactions: { total_count: 1, '+1': 1 } });
    const again = await reconcileStalePackReviewRuns(f.input);
    expect(again.results).toContainEqual(expect.objectContaining({ settled: true }));
    expect(readPackReviewAuthority(prNumber, f.options)?.transitionSeq).toBe(settled?.transitionSeq);
    expect(f.statuses.filter((status) => status.state === 'success')).toHaveLength(1);
  });


  it.each(['recorded', 'readback-failure', 'status-write-failure', 'both-failures'] as const)(
    'Issue #2748/#2916: completed B1 rollback preserves its nested refusal (%s)', async (mode) => {
    const f = fixture();
    // The PR-led stage guard requires a persisted original verdict before it
    // can reach nested same-head verification. Seed the actual journal and
    // delivery evidence, as in the authenticated delta fixtures above.
    authenticateFinalCapOriginal(f);
    const initial = await reconcileStalePackReviewRuns(f.input);
    expect(initial.results).toContainEqual(expect.objectContaining({
      settled: true, reason: 'final_cap_same_head_issue_resolution_settled',
    }));
    const frozen = f.frozenBody;
    f.transports.issue.body = frozen;
    f.input.fixtureIssueBody = frozen;
    // Exercise the completed-stage digest guard with a genuinely owned start.
    // An unowned preacquired claim must fail earlier for a different reason.
    const rollbackClaim = acquireReviewStartClaim({
      projectId: 'orchestrator-pack', prNumber, headSha: reviewedHead,
      surface: 'fixture-owned-rollback', startReason: 'fixture-completed-stage-rollback',
      reviewRuns: listPackReviewRuns(f.options),
    });
    expect(rollbackClaim.acquired, JSON.stringify(rollbackClaim)).toBe(true);
    const failedReadback = mode === 'readback-failure' || mode === 'both-failures';
    const failedStatus = mode === 'status-write-failure' || mode === 'both-failures';
    const writeStatus = f.input.fixtureRequiredStatusWriter;
    const statusAttempts = vi.fn(async (request: Parameters<typeof writeStatus>[0]) => {
      if (failedStatus && request.state === 'error') throw new Error('synthetic status write outage');
      await writeStatus(request);
    });
    refusalReadbackFault.root = failedReadback ? f.options.storeRoot : '';
    refusalReadbackFault.reads = 0;
    const statusCount = f.statuses.length;
    let outcome: Awaited<ReturnType<typeof startPackReview>>;
    try {
      outcome = await startPackReview({
        ...f.input, headSha: reviewedHead, fixtureRepoSlug: repository,
        fixturePostReviewHeadSha: reviewedHead, fixtureRequiredStatusWriter: statusAttempts,
        fixturePostReviewPrBody: `Closes #${issueNumber}`, claimMode: 'preacquired',
        preacquiredClaim: rollbackClaim,
      });
      expect(outcome, JSON.stringify(outcome)).toMatchObject({
        ok: false, reason: 'same_head_resolution_unproven',
        ...(failedStatus ? { statusPublicationUnconfirmed: true }
          : { requiredStatusState: 'error' }),
        refusalMeasurement: failedReadback ? {
          state: 'unconfirmed', measurementFailure: 'store_readback_failed',
          projectId: f.options.projectId, canonicalRepository: repository, prNumber,
          headSha: reviewedHead, reason: 'same_head_resolution_unproven',
        } : { state: 'recorded' }, prNumber, headSha: reviewedHead,
      });
      expect(refusalReadbackFault.reads).toBe(failedReadback ? 1 : 0);
      expect(statusAttempts).toHaveBeenCalledWith(expect.objectContaining({ state: 'error' }));
      expect(f.statuses.slice(statusCount).some((request) => request.state === 'success')).toBe(false);
      if (failedReadback) expect(outcome.nextAction).toContain('existing pack-review run store');
      if (failedStatus) expect(outcome.nextAction).toContain('required-status projection');
      else expect(f.statuses.at(-1)?.state).toBe('error');
    } finally { refusalReadbackFault.root = ''; }
    const refused = listPackReviewFinalCapRefusals(f.options);
    expect(refused).toHaveLength(1);
    expect(refused[0]).toMatchObject({ projectId: f.options.projectId, canonicalRepository: repository,
      prNumber, headSha: reviewedHead, reason: 'same_head_resolution_unproven' });
    expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.reviewStageComplete).toBe(true);
    const runs = listPackReviewRuns(f.options);
    f.transports.issue.body = revisedBody;
    f.input.fixtureIssueBody = revisedBody;
    const restored = await reconcileStalePackReviewRuns(f.input);
    expect(restored.results, JSON.stringify(restored)).toContainEqual(expect.objectContaining({
      settled: true, reason: 'final_cap_same_head_issue_resolution_settled',
    }));
    expect(f.statuses.at(-1)?.state).toBe('success');
    expect(listPackReviewFinalCapRefusals(f.options)).toEqual(refused);
    expect(listPackReviewRuns(f.options).map((run) => [run.id, run.reviewRound?.sourceSlots]))
      .toEqual(runs.map((run) => [run.id, run.reviewRound?.sourceSlots]));
    expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.consumedRoundOrdinals).toEqual([1, 2]);
  });
  it.each(['scoped reconcile', 'PR-led start'] as const)(
    'completed same-head Issue resolution projects unchanged B1 to descendant without a new review via %s',
    async (entrypoint) => {
      const f = fixture();
      let liveHead = reviewedHead;
      const statusesByHead = new Map<string, string>();
      f.input.fixtureRequiredStatusWriter = async (request) => {
        f.statuses.push(request);
        statusesByHead.set(liveHead, request.state);
      };
      f.input.fixtureRequiredStatusReader = async (head) => statusesByHead.get(head);
      const initial = await reconcileStalePackReviewRuns(f.input);
      expect(initial.results).toContainEqual(expect.objectContaining({
        settled: true, reason: 'final_cap_same_head_issue_resolution_settled',
      }));
      expect(statusesByHead.get(reviewedHead)).toBe('success');
      liveHead = HEAD;
      // Synthetic REST PR and the independent current-head fixture must
      // describe the same actual H2 PR; a stale H1 REST row must fail closed.
      f.transports.pr.head.sha = HEAD;
      completeFinalCapDelta(f, HEAD, revisedBody);
      const target = {
        ...f.input, fixtureCurrentPrHeadSha: HEAD,
        fixturePrState: 'OPEN', fixturePrBody: 'Closes #' + issueNumber,
        fixtureIssueNumber: issueNumber, fixtureIssueTitle: '[T3] Amended scope Issue',
        fixtureIssueBody: revisedBody, fixtureReviewCompareStatus: 'ahead',
      };
      if (entrypoint === 'scoped reconcile') {
        const result = await reconcileStalePackReviewRuns(target);
        expect(result.results).toContainEqual(expect.objectContaining({
          settled: true, reason: 'final_cap_descendant_settled', headSha: HEAD,
        }));
      } else {
        const outcome = await startPackReview({
          ...target, headSha: HEAD, immediate: undefined, claimMode: 'preacquired',
          fixtureRepoSlug: repository,
          fixturePostReviewHeadSha: HEAD,
          fixturePostReviewPrBody: 'Closes #' + issueNumber,
        });
        expect(outcome).toMatchObject({
          ok: true, created: false, reason: 'review_stage_complete',
        });
      }
      expect(statusesByHead.get(HEAD)).toBe('success');
      expect(readPackReviewAuthority(prNumber, f.options)?.cycle).toMatchObject({
        state: 'closed', reviewStageComplete: true,
        consumedRoundOrdinals: [1, 2],
      });
      // Delta evidence is a protected ordinary run, not a new settlementKind
      // receipt value or another required logical review round.
      expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.settlementKind).toBeUndefined();
      expect(getPackReviewRun(f.run.id, f.options)?.reviewVerdict).toBe('findings');
    },
  );

  it.each(['released', 'lost', 'notification-failed'] as const)(
    'Issue #2719: PR-led start keeps verified H2 settlement primary with %s secondary claim cleanup',
    async (variation) => {
      const f = unchangedDescendantFixture();
    // Ancestry alone is not enough: this is the persisted, authenticated
    // ordinary delta result from the real protected run store.
    completeFinalCapDelta(f, HEAD, revisedBody);
      const statusesByHead = new Map<string, string>();
      const activeClaim = claimPath(resolveReviewStartClaimNamespace({ projectId: 'orchestrator-pack' }), prNumber, HEAD);
      f.input.fixtureRequiredStatusReader = async (head) => statusesByHead.get(head);
      f.input.fixtureRequiredStatusWriter = async (request) => {
        f.statuses.push(request);
        statusesByHead.set(HEAD, request.state);
        // Secondary claim completion then reads no active claim: lost ownership.
        if (variation === 'lost') rmSync(activeClaim, { force: true });
      };
      const before = readPackReviewAuthority(prNumber, f.options);
      const outcome = await startPackReview({
        ...f.input, headSha: HEAD, immediate: undefined, claimMode: 'acquire',
        fixtureCurrentPrHeadSha: HEAD, fixtureReviewCompareStatus: 'ahead',
        fixtureRepoSlug: repository,
        fixturePostReviewHeadSha: HEAD,
        fixturePostReviewPrBody: 'Closes #' + issueNumber,
        ...(variation === 'notification-failed' ? {
          fixtureWorkerNotifier: async () => { throw new Error('notification transport offline'); },
        } : {}),
      });
      expect(outcome).toMatchObject({
        ok: true, created: false, reused: true, reason: 'final_cap_descendant_settled',
        statusPublished: true, publicationVerified: true,
        headSha: HEAD, publicationHeadSha: HEAD, requiredStatusState: 'success',
        issueNumber, httpStatus: 200,
        ownerNotification: { state: 'notification_unbound' },
      });
      expect(outcome.claimRelease).toEqual(variation === 'lost'
        ? expect.objectContaining({ ok: false, outcome: null, reason: 'ambiguous_claim',
            nextAction: expect.stringContaining('Read-ReviewStartClaimRecord') })
        : { ok: true, outcome: 'released_for_retry' });
      expect(outcome.nextAction).toBeUndefined();
      expect(statusesByHead.get(HEAD)).toBe('success');
      const after = readPackReviewAuthority(prNumber, f.options);
      expect(after?.cycle).toMatchObject({ state: 'closed', reviewStageComplete: true, consumedRoundOrdinals: [1, 2] });
      expect(after?.terminal).toEqual(before?.terminal);
      expect(getPackReviewRun(f.run.id, f.options)?.reviewVerdict).toBe('findings');
      const { execution, boundary } = await cliAndBoundary(outcome, { prNumber, issueNumber, headSha: HEAD });
      expect(execution).toMatchObject({ exitCode: 0, result: {
        ok: true, reason: 'final_cap_descendant_settled', publicationHeadSha: HEAD,
        schema: PACK_GPT_REVIEW_RESULT_SCHEMA, claimRelease: outcome.claimRelease,
      } });
      expect(boundary).toMatchObject({ exitCode: 0, result: { ok: true, cause: 'execute_review_runner_completed' } });
      // A wrong trusted Issue or head never completes through the release outcome.
      for (const binding of [
        { prNumber, issueNumber: issueNumber + 1, headSha: HEAD },
        { prNumber, issueNumber, headSha: reviewedHead },
      ]) {
        expect((await cliAndBoundary(outcome, binding)).boundary.exitCode).not.toBe(0);
      }
    },
  );

  it('Issue #2719: an unverified H2 settlement stays primary non-success despite a released claim', async () => {
    const f = unchangedDescendantFixture();
    // Ancestry alone is not enough: this is the persisted, authenticated
    // ordinary delta result from the real protected run store.
    completeFinalCapDelta(f, HEAD, revisedBody);
    f.input.fixtureRequiredStatusReader = async () => undefined;
    f.input.fixtureRequiredStatusWriter = async (request) => { f.statuses.push(request); };
    const outcome = await startPackReview({
      ...f.input, headSha: HEAD, immediate: undefined, claimMode: 'acquire',
      fixtureCurrentPrHeadSha: HEAD, fixtureReviewCompareStatus: 'ahead',
      fixtureRepoSlug: repository,
      fixturePostReviewHeadSha: HEAD,
      fixturePostReviewPrBody: 'Closes #' + issueNumber,
    });
    expect(outcome).toMatchObject({
      ok: false, httpStatus: 409, reason: 'status_not_published',
      claimRelease: { ok: true, outcome: 'released_for_retry' },
      ownerNotification: { state: 'notification_unbound' },
    });
    expect(outcome.publicationHeadSha).toBeUndefined();
    expect(String(outcome.nextAction)).not.toBe('');
    const { execution, boundary } = await cliAndBoundary(outcome, { prNumber, issueNumber, headSha: HEAD });
    expect(execution).toMatchObject({ exitCode: 1, result: { ok: false, runnerReason: 'status_not_published' } });
    expect(boundary.exitCode).not.toBe(0);
  });

  it('R1 findings regression: accepts the observed raw type scope source through mapping and production reconcile', async () => {
    const f = fixture();
    expect(getPackReviewRun(f.run.id, f.options)?.findings[0]).toMatchObject({ category: 'scope', fingerprint: signature });
    const result = await reconcileStalePackReviewRuns(f.input);
    expect(result.results).toContainEqual(expect.objectContaining({ settled: true, reason: 'final_cap_same_head_issue_resolution_settled' }));
  });
  it.each(['tests/spot/**', 'tests/spot/'])('R1 findings regression: accepts an effective wildcard/prefix root %s', async (allowedRoot) => {
    const f = fixture({ scopeType: 'scope-violation', allowedRoot });
    const result = await reconcileStalePackReviewRuns(f.input);
    expect(result.results).toContainEqual(expect.objectContaining({ settled: true }));
    expect(f.statuses).toContainEqual(expect.objectContaining({ state: 'success' }));
  });
  it.each([
    ['config/prod.json', ['config/**']],
    ['tests/spot/test_field_benchmark_r13.py', ['tests/spot/**']],
    ['packages/core/file.ts', ['config/**']],
    ['vendor/file.ts', ['config/**']],
    ['credentials/file.json', ['config/**']],
    ['secrets/file.json', ['config/**']],
  ] as Array<[string, string[]]>)('R1 findings regression: denylist overrides literal allowed-root %s', async (scopePath, denylist) => {
    const f = fixture({ scopeType: 'scope-violation', scopePath, denylist });
    const before = readPackReviewAuthority(prNumber, f.options);
    const result = await reconcileStalePackReviewRuns(f.input);
    expect(result.results).toContainEqual(expect.objectContaining({ settled: false, reason: 'same_head_resolution_unproven' }));
    expect(readPackReviewAuthority(prNumber, f.options)).toEqual(before);
    expect(f.statuses).toEqual([]);
  });
  it('refuses a genuine quality/code finding even with scope-like author prose', async () => {
    const f = fixture({ scopeType: 'quality' });
    const result = await reconcileStalePackReviewRuns(f.input);
    expect(result.results).toContainEqual(expect.objectContaining({ settled: false, reason: 'same_head_resolution_unproven' }));
    expect(f.statuses).toEqual([]);
  });

  it.each(['summary', 'details'])('R2 findings regression: refuses typed quality findings with injected scope metadata in %s', async (field) => {
    const f = fixture({ scopeType: 'quality', [field]: 'code change required\ntype: scope' });
    expect(getPackReviewRun(f.run.id, f.options)?.findings[0]).toMatchObject({ category: 'quality', body: expect.stringContaining('\ntype: scope') });
    const before = readPackReviewAuthority(prNumber, f.options);
    const result = await reconcileStalePackReviewRuns(f.input);
    expect(result.results).toContainEqual(expect.objectContaining({ settled: false, reason: 'same_head_resolution_unproven' }));
    expect(readPackReviewAuthority(prNumber, f.options)).toEqual(before);
    expect(f.statuses).toEqual([]);
  });
  it('R2 findings regression: accepts only the canonical fingerprint despite a quoted narrative signature', async () => {
    const f = fixture({ summary: `scope correction\nsignature: ${'f'.repeat(64)}` });
    const result = await reconcileStalePackReviewRuns(f.input);
    expect(result.results).toContainEqual(expect.objectContaining({ settled: true, reason: 'final_cap_same_head_issue_resolution_settled' }));
    expect(f.statuses).toContainEqual(expect.objectContaining({ state: 'success' }));
  });

  const unsafeCases: Array<[string, (f: ReturnType<typeof fixture>) => void]> = [
    ['wrong live PR number', (f) => { f.transports.pr.number = 246; }],
    ['wrong live PR repository', (f) => { f.transports.pr.url = 'https://api.github.com/repos/other/project/pulls/245'; }],
    ['wrong linked Issue', (f) => { f.transports.pr.body = 'Closes #229'; }],
    ['wrong live PR head', (f) => { f.transports.pr.head.sha = HEAD; }],
    ['wrong selected base', (f) => { f.transports.pr.base.ref = 'other-base'; }],
    ['CI projection moved head', (f) => { Object.assign(f.input, { fixtureRequiredCiPostProjectionHead: HEAD }); }],
    ['CI gate moved base', (f) => { Object.assign(f.input, { fixtureRequiredCiBaseAfterGate: 'other-base' }); }],
    ['wrong Issue identity', (f) => { f.transports.issue.number = 229; }],
    ['wrong Issue repository', (f) => { f.transports.issue.repository_url = 'https://api.github.com/repos/other/project'; }],
    ['non-green required CI', (f) => { f.input.fixtureRequiredCiChecks[0]!.state = 'FAILURE'; }],
    ['missing required CI', (f) => { f.input.fixtureRequiredCiChecks = []; }],
    ['canonical REVIEW wrong commit', (f) => { f.transports.review.commitId = HEAD; }],
    ['canonical REVIEW wrong actor', (f) => { f.transports.review.userLogin = 'other-principal'; }],
    ['canonical REVIEW timestamp missing', (f) => { f.transports.review.submittedAt = ''; }],
    ['canonical REVIEW wrong run', (f) => { f.transports.review.body = f.transports.review.body.replace(f.run.id, 'prr-elsewhere'); }],
    ['canonical REVIEW wrong verdict', (f) => { f.transports.review.body = f.transports.review.body.replace('Pack review — findings', 'Pack review — no findings'); }],
    ['source COMMENT edited', (f) => { f.transports.sourceProofs[0]!.comment.updatedAt = '2026-10-08T20:40:03Z'; }],
    ['source COMMENT wrong author', (f) => { f.transports.sourceProofs[1]!.comment.actorLogin = 'untrusted'; }],
    ['source COMMENT other invocation', (f) => { f.transports.sourceProofs[2]!.comment.body += '\nwrong invocation'; }],
    ['current body drift', (f) => {
      // Preserve complete behavior criteria while drifting unrelated Issue prose,
      // testing the REST-body guard rather than the criteria-specific refusal.
      f.transports.issue.body = f.transports.issue.body.replace(
        '## Acceptance criteria', 'Unrelated prose outside criteria.\n\n## Acceptance criteria',
      );
    }],
    ['no corrected root in Issue', (f) => { f.transports.issue.body = revisedBody.replace('tests/spot/test_field_benchmark_r13.py', 'other.py'); }],
    ['same-r12 extra unreviewed allowed root', (f) => {
      f.transports.issue.body = f.transports.issue.body.replace(
        'tests/spot/test_field_benchmark_r13.py\n',
        'tests/spot/test_field_benchmark_r13.py\nscripts/unreviewed/**\n',
      );
      f.input.fixtureIssueBody = f.transports.issue.body;
    }],
    ['same-r12 unrelated Issue prose', (f) => {
      f.transports.issue.body += '\nUnreviewed body text under the same revision label.';
      f.input.fixtureIssueBody = f.transports.issue.body;
    }],
  ];
  it.each(unsafeCases)('refuses %s through production scoped reconcile', async (_name, mutate) => {
    const f = fixture();
    mutate(f);
    const before = readPackReviewAuthority(prNumber, f.options);
    const result = await reconcileStalePackReviewRuns(f.input);
    // The REST proof and current body must agree before any completion
    // transition. A changed body is not merely a failed status POST.
    expect(result.results).toContainEqual(expect.objectContaining({
      settled: false, reason: 'same_head_resolution_unproven',
      nextAction: expect.any(String),
      ...(_name === 'current body drift'
        ? { detail: 'corrected Issue has unrelated changes beyond added scope roots' } : {}),
    }));
    expect(readPackReviewAuthority(prNumber, f.options)).toEqual(before);
    expect(f.statuses.some((request) => request.state === 'success')).toBe(false);
  });

  it.each([
    ['untrusted source actor', (f: ReturnType<typeof fixture>) => {
      f.transports.sourceProofs[1]!.comment.actorLogin = 'untrusted';
    }, 'scope_proof_witness', 'restore the original credentialed sources'],
    ['status-worded transport exception', (f: ReturnType<typeof fixture>) => {
      const original = f.input.fixtureGptSourceCommentTransport!;
      f.input.fixtureGptSourceCommentTransport = { ...original,
        listComments: async () => { throw new Error('untrusted required status pending HTTP 500'); } };
    }, 'scope_proof_witness', 'restore the original credentialed sources'],
    ['unrelated corrected Issue prose', (f: ReturnType<typeof fixture>) => {
      f.transports.issue.body = f.transports.issue.body.replace(
        '## Acceptance criteria', 'Unrelated prose outside criteria.\n\n## Acceptance criteria');
      f.input.fixtureIssueBody = f.transports.issue.body;
    }, 'issue_body_digest', 'restore the linked Issue body'],
  ] as const)('incident 1722: criteria-equal %s leaves same-head disposition to the substantive scope owner', async (_name, mutate) => {
    const f = fixture();
    updatePackReviewRun(f.run.id, {
      boundIssueSnapshotDigest: computeBoundIssueSnapshotHash(f.frozenBody),
      journalOutcome: {
        state: 'persisted', recordedAtUtc: '2026-10-08T20:46:00Z', reason: 'original-authenticated-review',
        idempotencyKey: 'verdict:' + f.run.id + ':' + f.authority.terminal!.targetSha, attempts: 1,
      },
      deliveryOutcomes: {
        githubComment: {
          state: 'succeeded', recordedAtUtc: '2026-10-08T20:46:00Z', reason: 'comment_posted',
          idempotencyKey: 'github-comment:' + f.run.id + ':' + f.authority.terminal!.targetSha,
        },
      },
    }, f.options);
    mutate(f);
    const result = await maybeAdmitPackReviewBodyAmendment(f.input, {
      projectId: 'orchestrator-pack', storeRoot: f.options.storeRoot, repoSlug: f.input.repoSlug,
    });
    // No digest-only refusal or amended cycle. The original scope-only
    // disposition still requires independently credentialed evidence.
    expect(result).toBeNull();
    const before = readPackReviewAuthority(prNumber, f.options);
    const reconciled = await reconcileStalePackReviewRuns(f.input);
    expect(reconciled.results).toContainEqual(expect.objectContaining({
      settled: false, reason: 'same_head_resolution_unproven',
      nextAction: expect.stringContaining('verify the original exact-run sources'),
      refusalMeasurement: expect.objectContaining({ state: 'recorded',
        occurrence: expect.objectContaining({ prNumber, headSha: reviewedHead, reason: 'same_head_resolution_unproven' }) }),
    }));
    expect(readPackReviewAuthority(prNumber, f.options)).toEqual(before);
    expect(f.statuses.some((request) => request.state === 'success')).toBe(false);
  });

  it.each(['missing', 'duplicate'] as const)(
    'Issue #2748: %s Acceptance criteria refuses an otherwise authorized same-head scope disposition',
    async (mode) => {
      const f = fixture();
      const original = f.transports.issue.body;
      f.transports.issue.body = mode === 'missing'
        ? original.replace(syntheticCriteria, '')
        : original + syntheticCriteria;
      f.input.fixtureIssueBody = f.transports.issue.body;
      const before = readPackReviewAuthority(prNumber, f.options);
      const result = await reconcileStalePackReviewRuns(f.input);
      expect(result.results).toEqual(expect.arrayContaining([
        expect.objectContaining({ settled: false, nextAction: expect.any(String) }),
      ]));
      expect(f.statuses.some((request) => request.state === 'success')).toBe(false);
      expect(readPackReviewAuthority(prNumber, f.options)).toEqual(before);
    },
  );

  it.each(['cycle', 'source-coverage', 'source-identity', 'repository'])('refuses %s mismatch in disposable persisted evidence', async (kind) => {
    const f = fixture();
    const path = join(f.options.storeRoot, 'runs', `${f.run.id}.json`);
    const raw = JSON.parse(readFileSync(path, 'utf8')) as PackReviewRunRecord;
    if (kind === 'cycle') raw.reviewCycleId = 'other-cycle';
    if (kind === 'repository') raw.canonicalRepository = 'other/project';
    if (kind === 'source-identity') {
      const receipt = (raw.reviewRound!.sourceSlots[2]!.terminalResult as { source_comment_receipt: { runId: string } }).source_comment_receipt;
      receipt.runId = 'other-run';
    }
    if (kind === 'source-coverage') {
      raw.reviewRound!.settledSourceCount = 2;
      Object.assign(raw.reviewRound!.sourceSlots[2]!, { terminalClass: 'profile_busy:profile_lease_contended',
        terminalResult: { schema: 'turn-result/v1', state: 'profile_busy', cause: 'profile_lease_contended', send_count: 0, scope: 'profile',
          invocation_id: raw.reviewRound!.sourceSlots[2]!.invocationId } });
      delete raw.reviewRound!.sourceSlots[2]!.payload;
    }
    // Deliberately malformed/adversarial fixture evidence; never a live runtime record.
    writeFileSync(path, JSON.stringify(raw));
    const before = readPackReviewAuthority(prNumber, f.options);
    const result = await reconcileStalePackReviewRuns(f.input);
    expect(result.results).toContainEqual(expect.objectContaining({ settled: false, reason: 'same_head_resolution_unproven' }));
    expect(readPackReviewAuthority(prNumber, f.options)).toEqual(before);
    expect(f.statuses.some((request) => request.state === 'success')).toBe(false);
  });

  it('keeps changed-head settlement on the observed strict-descendant route', async () => {
    const f = unchangedDescendantFixture();
    // Ancestry alone is not enough: this is the persisted, authenticated
    // ordinary delta result from the real protected run store.
    completeFinalCapDelta(f, HEAD, revisedBody);
    f.input.fixtureCurrentPrHeadSha = HEAD;
    f.input.fixtureReviewCompareStatus = 'ahead';
    const result = await reconcileStalePackReviewRuns(f.input);
    expect(result.results).toContainEqual(expect.objectContaining({ headSha: HEAD, settled: true, reason: 'final_cap_descendant_settled' }));
    expect(readPackReviewAuthority(prNumber, f.options)?.cycle).toMatchObject({ state: 'closed', reviewStageComplete: true, consumedRoundOrdinals: [1, 2] });
    expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.settlementKind).toBeUndefined();
    expect(f.read).not.toHaveBeenCalled();
  });

  it('refuses an unrelated changed head without adopting it or using same-head settlement', async () => {
    const f = unchangedDescendantFixture();
    const before = readPackReviewAuthority(prNumber, f.options);
    f.input.fixtureCurrentPrHeadSha = HEAD;
    f.input.fixtureReviewCompareStatus = 'diverged';
    const result = await reconcileStalePackReviewRuns(f.input);
    // A moved-head ancestry failure is distinct from same-head disposition.
    expect(result.results).toContainEqual(expect.objectContaining({
      settled: false, reason: 'final_cap_strict_descendant_required',
    }));
    // An unproven descendant is observed as a candidate only; authority keeps
    // the original reviewed head and terminal instead of adopting the divergence.
    expect(readPackReviewAuthority(prNumber, f.options)?.currentHeadSha).toBe(reviewedHead);
    expect(readPackReviewAuthority(prNumber, f.options)?.terminal).toEqual(before?.terminal);
    expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.reviewStageComplete).not.toBe(true);
    expect(f.read).not.toHaveBeenCalled();
  });

  it('Issue #2835: refuses final-cap success when the selected PR base drifts at status publication', async () => {
    const f = unchangedDescendantFixture();
    completeFinalCapDelta(f, HEAD, revisedBody);
    f.input.fixtureCurrentPrHeadSha = HEAD;
    f.input.fixtureReviewCompareStatus = 'ahead';
    let reads = 0;
    f.input.fixtureRequiredStatusReader = async () => {
      if (++reads === 1) f.input.fixtureRequiredCiBaseAfterGate = 'other-base';
      return undefined;
    };
    const result = await reconcileStalePackReviewRuns(f.input);
    expect(result.results).toContainEqual(expect.objectContaining({
      settled: false, reason: 'status_not_published',
    }));
    expect(f.statuses.some((status) => status.state === 'success')).toBe(false);
    expect(readPackReviewAuthority(prNumber, f.options)?.publication?.status).not.toBe('succeeded');
  });

  it.each(['FAILURE', 'PENDING'] as const)(
    'Issue #2916: a clean ordinary F..T delta does not settle while required CI is %s',
    async (ciState) => {
      const f = unchangedDescendantFixture();
      completeFinalCapDelta(f, HEAD, revisedBody);
      f.input.fixtureCurrentPrHeadSha = HEAD;
      f.input.fixtureReviewCompareStatus = 'ahead';
      f.input.fixtureRequiredCiChecks = [{ name: 'CI', state: ciState }];
      const result = await reconcileStalePackReviewRuns(f.input);
      expect(result.results, JSON.stringify(result)).toContainEqual(expect.objectContaining({
        headSha: HEAD, settled: false, reason: 'final_cap_required_ci_not_green',
        refusalMeasurement: expect.objectContaining({ state: 'recorded' }),
      }));
      expect(listPackReviewFinalCapRefusals(f.options)).toContainEqual(expect.objectContaining({
        prNumber, headSha: HEAD, reason: 'final_cap_required_ci_not_green',
      }));
      expect(listPackReviewRuns(f.options)).toHaveLength(2);
      expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.reviewStageComplete).not.toBe(true);
      expect(f.statuses.some((status) => status.state === 'success')).toBe(false);
      expect(f.input.fixtureRequiredCiChecks).toEqual([{ name: 'CI', state: ciState }]);
    },
  );

  it.each([
    ['same-head scope proof', 'valid'], ['clean F..T delta', 'valid'],
    ['same-head scope proof', 'edited'], ['clean F..T delta', 'edited'],
    ['clean F..T delta', 'malformed'],
  ] as const)(
    'incident 1716: a late %s duplicate (%s) of a frozen original findings source does not veto settlement',
    async (lane, kind) => {
      const f = lane === 'clean F..T delta' ? unchangedDescendantFixture() : fixture();
      if (lane === 'clean F..T delta') {
        completeFinalCapDelta(f, HEAD, revisedBody);
        f.input.fixtureCurrentPrHeadSha = HEAD;
        f.input.fixtureReviewCompareStatus = 'ahead';
      }
      const frozen = f.transports.sourceProofs[0]!.comment;
      const duplicate: PackGptSourceGithubComment = {
        ...frozen, id: frozen.id + 1000, createdAt: '2026-10-08T21:30:00Z',
        updatedAt: kind === 'edited' ? '2026-10-08T21:31:00Z' : '2026-10-08T21:30:00Z',
        body: kind === 'malformed' ? frozen.body.split('\n', 1)[0] + '\nnot a source envelope' : frozen.body,
        url: frozen.url.replace(String(frozen.id), String(frozen.id + 1000)),
      };
      const original = f.input.fixtureGptSourceCommentTransport!;
      f.input.fixtureGptSourceCommentTransport = {
        resolveActorLogin: () => original.resolveActorLogin(),
        listComments: async () => [...await original.listComments(), duplicate],
        getComment: async (id) => id === duplicate.id ? duplicate : original.getComment(id),
      };
      const before = getPackReviewRun(f.run.id, f.options);
      const stderr = vi.spyOn(process.stderr, 'write').mockImplementation(() => true);
      try {
        const result = await reconcileStalePackReviewRuns(f.input);
        expect(result.results, JSON.stringify(result)).toContainEqual(expect.objectContaining({
          settled: true,
          reason: lane === 'clean F..T delta'
            ? 'final_cap_descendant_settled' : 'final_cap_same_head_issue_resolution_settled',
        }));
        expect(stderr.mock.calls.map(([chunk]) => String(chunk)).join(''))
          .toContain(`frozen source slot kept; later duplicate ignored: source-01 selected=${frozen.id} ignored=${duplicate.id}`);
      } finally { stderr.mockRestore(); }
      expect(f.statuses).toContainEqual(expect.objectContaining({ state: 'success' }));
      const after = getPackReviewRun(f.run.id, f.options);
      expect(after?.reviewRound).toEqual(before?.reviewRound);
      expect(after?.findings).toEqual(before?.findings);
    },
  );

  it('Issue #2916: required CI regressing after a clean delta prevents exact-T success', async () => {
    const f = unchangedDescendantFixture();
    completeFinalCapDelta(f, HEAD, revisedBody);
    f.input.fixtureCurrentPrHeadSha = HEAD;
    f.input.fixtureReviewCompareStatus = 'ahead';
    const statusesByHead = new Map<string, string>();
    let reads = 0;
    f.input.fixtureRequiredStatusReader = async (headSha: string) => {
      if (++reads === 1) f.input.fixtureRequiredCiChecks = [{ name: 'CI', state: 'FAILURE' }];
      return statusesByHead.get(headSha);
    };
    f.input.fixtureRequiredStatusWriter = async (request) => {
      f.statuses.push(request);
      statusesByHead.set(HEAD, request.state);
    };
    const result = await reconcileStalePackReviewRuns(f.input);
    expect(result.results, JSON.stringify(result)).toContainEqual(expect.objectContaining({
      settled: false, reason: 'status_not_published',
      refusalMeasurement: expect.objectContaining({ state: 'recorded' }),
    }));
    expect(f.statuses.some((request) => request.state === 'success')).toBe(false);
    expect(statusesByHead.get(HEAD)).not.toBe('success');
    expect(f.input.fixtureRequiredCiChecks).toEqual([{ name: 'CI', state: 'FAILURE' }]);
    expect(readPackReviewAuthority(prNumber, f.options)?.publication?.status).not.toBe('succeeded');
  });

  it('incident 1733: a findings delta never publishes success even with green required CI', async () => {
    const f = unchangedDescendantFixture();
    completeFinalCapDelta(f, HEAD, revisedBody, undefined, undefined, 'findings');
    f.input.fixtureCurrentPrHeadSha = HEAD;
    f.input.fixtureReviewCompareStatus = 'ahead';
    f.input.fixtureRequiredCiChecks = [{ name: 'CI', state: 'SUCCESS' }];
    const result = await reconcileStalePackReviewRuns(f.input);
    expect(result.results.some((entry) => entry.settled === true), JSON.stringify(result)).toBe(false);
    expect(result.results.some((entry) => typeof entry.nextAction === 'string')).toBe(true);
    expect(result.results).toContainEqual(expect.objectContaining({
      settled: false, reason: 'final_cap_delta_exact_result_reused', findingsHandoff: expect.any(Object),
    }));
    expect(f.statuses.some((status) => status.state === 'success')).toBe(false);
    // Issue #2897: the initial persisted-findings branch carries the full ordered route.
    const row = result.results.find((entry) => entry.reason === 'final_cap_delta_exact_result_reused');
    const next = String(row?.nextAction);
    expect(next).toContain('(1) make one final fix commit');
    expect(next).toContain('(2) obtain final_cap_delta_findings_bound_reached');
    expect(next).toContain('(3) get the architect diff check');
    expect(next).toContain('--merge-waiver-line');
    expect(next).not.toContain('then review only the next F..T');
    const handoffState = (row?.findingsHandoff as { state?: string } | undefined)?.state;
    if (handoffState !== 'submitted' && handoffState !== 'already_attempted') {
      expect(next).toContain('findings notification state: ' + (handoffState ?? 'none'));
    }
  });

  // Real linear H1 -> H2 -> H3 lineage; the merge variant ends with a clean
  // merge of the advanced selected base into H2 instead of a new code commit.
  function finalCapDeltaBoundGraph(kind: 'linear' | 'pure-merge' | 'divergent') {
    const root = mkdtempSync(join(tmpdir(), 'pack-review-delta-bound-'));
    roots.push(root);
    const remote = join(root, 'selected-remote.git');
    const checkout = join(root, 'checkout');
    mkdirSync(checkout);
    const git = (cwd: string, ...args: string[]) => {
      const result = runProcessSync({ command: 'git', args, cwd, inheritParentEnv: true });
      if (!result.ok) throw new Error('delta bound fixture: ' + args.join(' ') + ': ' + result.stderr);
      return result.stdout.trim();
    };
    const commit = (file: string, bytes: string, message: string) => {
      writeFileSync(join(checkout, file), bytes);
      git(checkout, 'add', file);
      git(checkout, 'commit', '-m', message);
      return git(checkout, 'rev-parse', 'HEAD');
    };
    git(root, 'init', '--bare', remote);
    git(checkout, 'init', '-b', 'main');
    git(checkout, 'config', 'user.name', 'Synthetic');
    git(checkout, 'config', 'user.email', 'fixture@example.test');
    git(checkout, 'remote', 'add', 'origin', remote);
    commit('base.txt', 'base\n', 'base');
    git(checkout, 'push', '-u', 'origin', 'main');
    git(checkout, 'checkout', '-b', 'review');
    const h1 = commit('feature.txt', 'reviewed H1\n', 'reviewed H1');
    const h2 = commit('fix.txt', 'delta fix H2\n', 'fix H2');
    let h3: string;
    if (kind === 'linear') {
      h3 = commit('fix.txt', 'second fix H3\n', 'fix H3');
    } else if (kind === 'divergent') {
      git(checkout, 'checkout', '-b', 'divergent', h1);
      h3 = commit('fix.txt', 'different fix H3\n', 'divergent fix H3');
    } else {
      git(checkout, 'checkout', 'main');
      commit('unrelated.txt', 'base advance\n', 'base advance');
      git(checkout, 'push', 'origin', 'main');
      git(checkout, 'checkout', 'review');
      git(checkout, 'merge', '--no-ff', '-m', 'merge selected base', 'main');
      h3 = git(checkout, 'rev-parse', 'HEAD');
    }
    return { checkout, h1, h2, h3 };
  }

  function failedFinalCapDelta(
    f: ReturnType<typeof fixture>,
    g: ReturnType<typeof finalCapDeltaBoundGraph>,
    sourceAttempted = false,
    leaveRunning = false,
  ) {
    const original = authenticateFinalCapOriginal(f);
    const authority = observePackReviewHead({
      prNumber, expectedTransitionSeq: f.authority.transitionSeq, headSha: g.h2, options: f.options,
    });
    const issueDigest = computeBoundIssueSnapshotHash(revisedBody);
    const sourceSlotIds = original.reviewRound!.sourceSlots.map((slot) => slot.slotId);
    const delta = {
      originalRunId: original.id, originalCycleId: authority.cycle!.cycleId,
      repository: repository.toLowerCase(), prNumber, selectedBaseRef: 'origin/main',
      fromSha: g.h1, toSha: g.h2, reviewer: 'gpt' as const, sourceSlotIds,
      issueDigest, priorFindings: original.findings,
      contextDigest: createHash('sha256').update(stableJson({
        originalRunId: original.id, cycleId: authority.cycle!.cycleId,
        repository: repository.toLowerCase(), prNumber, selectedBaseRef: 'origin/main',
        fromSha: g.h1, toSha: g.h2, reviewer: 'gpt', sourceSlotIds,
        issueDigest, unresolved: original.findings,
      })).digest('hex'),
    };
    const failed = createPackReviewRun({
      ...f.options, prNumber, headSha: g.h2, sourceRepoRoot: g.checkout,
      trustedPackRoot: process.cwd(), canonicalRepository: repository,
      resolvedReviewer: 'gpt', reviewCycleId: authority.cycle!.cycleId,
      accountingVersion: original.accountingVersion,
      surface: 'pack-review-runner', startReason: 'final-cap-delta',
      automaticBudgetDisposition: 'non_consuming_explicit', allowRunnerFinalCapDeltaStart: true,
      boundIssueSnapshotDigest: issueDigest, finalCapDelta: delta,
      reviewRound: { ...original.reviewRound!, boundIssueSnapshotDigest: issueDigest,
        settledSourceCount: undefined,
        sourceSlots: original.reviewRound!.sourceSlots.map((slot) => sourceAttempted
          ? { slotId: slot.slotId, ordinal: slot.ordinal, lifecycle: 'invocation_started' as const,
            invocationId: `28350000-0000-4000-8000-${String(slot.ordinal).padStart(12, '0')}`,
            attemptOrdinal: 1, admissionStartedAtUtc: '2026-10-14T01:00:00.000Z' }
          : { slotId: slot.slotId, ordinal: slot.ordinal, lifecycle: 'planned' as const }) },
    });
    expect(failed.created).toBe(true);
    if (sourceAttempted) updatePackReviewRun(failed.run.id, {
      executedReviewer: 'gpt', reviewerExecutionRunId: failed.run.id,
      reviewerInvokedForThisRun: true,
    }, f.options);
    if (!leaveRunning) setPackReviewRunTerminal(failed.run.id, 'failed', {
      failureReason: sourceAttempted ? 'final_cap_delta_incomplete' : 'final_cap_delta_pre_invocation_failed',
    }, f.options);
    return { original, authority, delta: getPackReviewRun(failed.run.id, f.options)! };
  }

  it.each([
    { sourceAttempted: false, expected: 'released_for_retry' },
    { sourceAttempted: true, expected: 'escalated_ambiguous' },
  ] as const)('class B post-exit delta claim release: sourceAttempted=$sourceAttempted', ({ sourceAttempted, expected }) => {
    const g = finalCapDeltaBoundGraph('linear');
    const f = fixture({ frozenBodyOverride: revisedBody, reviewedHeadSha: g.h1, sourceRepoRoot: g.checkout });
    const claim = acquireReviewStartClaim({ projectId: f.options.projectId, prNumber, headSha: g.h2,
      surface: 'pack-review-runner', startReason: 'final-cap-delta', reviewRuns: [] });
    expect(claim.acquired).toBe(true);
    const { delta } = failedFinalCapDelta(f, g, sourceAttempted, true);
    expect(bindReviewStartClaimToInitiatingRun(claim, delta.id, f.options)).toMatchObject({ ok: true });
    setPackReviewRunTerminal(delta.id, 'failed', {
      failureReason: sourceAttempted ? 'final_cap_delta_incomplete' : 'final_cap_delta_pre_invocation_failed',
    }, f.options);
    const runs = listPackReviewRuns(f.options);
    expect(runs.find(run => run.id === delta.id)).toMatchObject({
      status: 'failed', automaticBudgetDisposition: 'non_consuming_explicit',
    });
    const result = releaseAfterRunFailure(claim, runs, 'final_cap_settlement_refused');
    expect(result).toMatchObject({ ok: true, outcome: expected });
    expect(existsSync(claim.path!)).toBe(false);
    expect(JSON.parse(readFileSync(String(result.terminalPath), 'utf8'))).toMatchObject({
      state: 'terminal', outcome: expected, boundRunId: delta.id,
    });
    expect(getPackReviewRun(delta.id, f.options)?.reviewVerdict).toBeUndefined();
  });

  function finalCapDeltaBoundCase(kind: 'linear' | 'pure-merge', firstDelta: 'clean' | 'findings') {
    const g = finalCapDeltaBoundGraph(kind);
    const f = fixture({ frozenBodyOverride: revisedBody, reviewedHeadSha: g.h1, sourceRepoRoot: g.checkout });
    Object.assign(f.input, {
      fixturePrBody: `Closes #${issueNumber}`, fixtureIssueNumber: issueNumber,
      fixturePrState: 'OPEN', fixtureIssueTitle: '[T3] Frozen Issue 228',
      fixtureIssueBody: revisedBody,
    });
    completeFinalCapDelta(f, g.h2, revisedBody, g.h1, undefined, firstDelta);
    f.input.fixtureCurrentPrHeadSha = g.h3;
    f.input.fixtureReviewCompareStatus = 'ahead';
    const claim = vi.fn(() => true);
    Object.assign(f.input, { deltaClaimOwned: claim });
    return { ...f, g, claim };
  }

  // Direct store admission uses the exact runner-owned request, not a
  // hand-constructed durable record. The runner proves Git ancestry and CI;
  // this seam exercises atomic allocation against the observed head.
  function requestClassBDelta(f: ReturnType<typeof fixture>, fromSha: string,
    toSha: string, priorFindings: unknown[]) {
    const original = authenticateFinalCapOriginal(f);
    let authority = readPackReviewAuthority(prNumber, f.options)!;
    if (authority.currentHeadSha !== toSha) {
      authority = observePackReviewHead({
        prNumber, expectedTransitionSeq: authority.transitionSeq, headSha: toSha, options: f.options,
      });
    }
    const issueDigest = computeBoundIssueSnapshotHash(f.frozenBody);
    const sourceSlotIds = original.reviewRound!.sourceSlots.map(slot => slot.slotId);
    const delta = {
      originalRunId: original.id, originalCycleId: authority.cycle!.cycleId,
      repository: repository.toLowerCase(), prNumber, selectedBaseRef: 'origin/main',
      fromSha, toSha, reviewer: 'gpt' as const, sourceSlotIds, issueDigest, priorFindings,
      contextDigest: createHash('sha256').update(stableJson({
        originalRunId: original.id, cycleId: authority.cycle!.cycleId,
        repository: repository.toLowerCase(), prNumber, selectedBaseRef: 'origin/main',
        fromSha, toSha, reviewer: 'gpt', sourceSlotIds, issueDigest, unresolved: priorFindings,
      })).digest('hex'),
    };
    return createPackReviewRun({
      ...f.options, prNumber, headSha: toSha, sourceRepoRoot: f.input.sourceRepoRoot,
      trustedPackRoot: process.cwd(), canonicalRepository: repository, resolvedReviewer: 'gpt',
      reviewCycleId: authority.cycle!.cycleId, accountingVersion: original.accountingVersion,
      surface: 'pack-review-runner', startReason: 'final-cap-delta',
      automaticBudgetDisposition: 'non_consuming_explicit', allowRunnerFinalCapDeltaStart: true,
      boundIssueSnapshotDigest: issueDigest, finalCapDelta: delta,
      reviewRound: { ...original.reviewRound!, boundIssueSnapshotDigest: issueDigest,
        settledSourceCount: undefined, sourceSlots: original.reviewRound!.sourceSlots.map(slot =>
          ({ slotId: slot.slotId, ordinal: slot.ordinal, lifecycle: 'planned' as const })) },
    });
  }

  function markClassBInvoked(f: ReturnType<typeof fixture>, runId: string) {
    updatePackReviewRun(runId, {
      executedReviewer: 'gpt', reviewerExecutionRunId: runId, reviewerInvokedForThisRun: true,
    }, f.options);
    return getPackReviewRun(runId, f.options)!;
  }

  it('class B store-locked delta admission: first request, delivered H2 findings, exact H3 reuse and competing H3 rejection', () => {
    const g = finalCapDeltaBoundGraph('linear');
    const f = fixture({ frozenBodyOverride: revisedBody, reviewedHeadSha: g.h1, sourceRepoRoot: g.checkout });
    const original = authenticateFinalCapOriginal(f);
    // No H2: existing first allocation and identical incumbent reuse.
    const first = requestClassBDelta(f, g.h1, g.h2, original.findings);
    expect(first.created).toBe(true);
    expect(requestClassBDelta(f, g.h1, g.h2, original.findings).run.id).toBe(first.run.id);
    // A proven uninvoked failure leaves the first actual batch available.
    setPackReviewRunTerminal(first.run.id, 'failed', { failureReason: 'final_cap_delta_pre_invocation_failed' }, f.options);
    const h2 = markClassBInvoked(f, completeFinalCapDelta(f, g.h2, revisedBody, g.h1,
      original.findings, 'findings').id);
    const carried = [...h2.finalCapDelta!.priorFindings, ...h2.findings];
    const h3 = requestClassBDelta(f, g.h2, g.h3, carried);
    expect(h3.created).toBe(true);
    expect(h3.run.id).not.toBe(h2.id);
    const exact = requestClassBDelta(f, g.h2, g.h3, carried);
    expect(exact).toMatchObject({ created: false, reused: true, run: { id: h3.run.id } });
    const competitor = requestClassBDelta(f, g.h2, 'd'.repeat(40), carried);
    expect(competitor).toMatchObject({ created: false, reused: true, run: { id: h3.run.id } });
    expect(listPackReviewRuns(f.options).filter(run => run.finalCapDelta)).toHaveLength(3);
    expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.consumedRoundOrdinals).toEqual([1, 2]);
  });

  it.each([{ verdict: 'clean', delivered: true }, { verdict: 'findings', delivered: false }] as const)(
    'class B store-locked delta admission: no second allocation for $verdict delivered=$delivered',
    ({ verdict, delivered }) => {
      const g = finalCapDeltaBoundGraph('linear');
      const f = fixture({ frozenBodyOverride: revisedBody, reviewedHeadSha: g.h1, sourceRepoRoot: g.checkout });
      const original = authenticateFinalCapOriginal(f);
      const h2 = markClassBInvoked(f, completeFinalCapDelta(f, g.h2, revisedBody, g.h1,
        original.findings, verdict, delivered).id);
      const carried = [...h2.finalCapDelta!.priorFindings, ...h2.findings];
      if (delivered) {
        expect(requestClassBDelta(f, g.h2, g.h3, carried)).toMatchObject({
          created: false, reused: true, run: { id: h2.id },
        });
      } else {
        expect(() => requestClassBDelta(f, g.h2, g.h3, carried)).toThrow(/admission does not match/);
      }
      expect(listPackReviewRuns(f.options).filter(run => run.finalCapDelta)).toHaveLength(1);
    });

  it.each(['H1', 'delta'] as const)('class B architect DEFER reuse from real journal on %s', async mode => {
    const g = finalCapDeltaBoundGraph('linear');
    const body = revisedBody.replace('src/**', 'src/**\nfeature.txt\nfix.txt');
    const f = fixture({ frozenBodyOverride: body, reviewedHeadSha: g.h1, sourceRepoRoot: g.checkout,
      scopeType: 'quality', scopePath: 'feature.txt',
      summary: 'Synthetic blocking quality finding: review a missing validation on the feature path.' });
    const original = authenticateFinalCapOriginal(f);
    const head = mode === 'H1' ? g.h1 : g.h2;
    const delta = mode === 'delta' ? completeFinalCapDelta(f, head, body, g.h1, undefined, 'findings') : undefined;
    const code = soleBlockingQualityFindingCode(original.findings);
    expect(code).toBeDefined();
    const stateRoot = join(f.options.storeRoot, 'class-b-triage');
    process.env.ORCHESTRATOR_PACK_STATE_ROOT = stateRoot;
    const journalFinding = (delta?.findings[0] ?? original.findings[0]) as Record<string, unknown>;
    const finding = { ...journalFinding, id: code, prNumber, headSha: head, status: 'open' };
    function adjudicate(verdict: 'DEFER' | 'BLOCK') {
      const call = (command: string, data: Record<string, unknown>) => {
        const result = runProcessSync({ command: process.execPath,
          args: [join(process.cwd(), 'docs/merge-triage-gate.mjs'), command],
          cwd: process.cwd(), inheritParentEnv: true,
          env: { OPK_SESSION_KIND: 'architect', ORCHESTRATOR_PACK_STATE_ROOT: stateRoot },
          input: JSON.stringify({ stateRoot, ...data }),
        });
        expect(result.ok, result.stderr).toBe(true);
        return JSON.parse(result.stdout);
      };
      const appeal = call('fileWorkerAppeal', { prNumber, headSha: head, finding, gateRunId: 'class-b-' + verdict });
      const adjudicationId = appeal.inbox.adjudication_id;
      const token = call('issueArchitectToken', { adjudicationId });
      expect(call('adjudicateArchitectFinding', { adjudicationId,
        adjudicationProvenanceToken: token.adjudication_provenance_token, actorSession: 'synthetic-architect',
        verdict, finding, findings: [finding] }).verdict).toBe(verdict);
    }
    const send = vi.fn(() => { throw new Error('exact result reuse must not send a reviewer'); });
    const request = { ...f.input, fixtureCurrentPrHeadSha: head, fixtureIssueBody: body,
      fixtureReviewCompareStatus: mode === 'H1' ? 'identical' : 'ahead',
      fixtureChangedPaths: ['feature.txt', 'fix.txt'], fixtureStrictDescendantTreeChanged: true,
      deltaClaimOwned: send };
    const initialTerminal = readPackReviewAuthority(prNumber, f.options)?.terminal;
    adjudicate('DEFER');
    const settled = await reconcileStalePackReviewRuns(request);
    expect(settled.results, JSON.stringify(settled)).toContainEqual(expect.objectContaining({
      settled: true, reason: 'final_cap_architect_defer_settled', publicationHeadSha: head,
    }));
    expect(f.statuses.at(-1)?.state).toBe('success');
    expect(readPackReviewAuthority(prNumber, f.options)?.terminal).toEqual(initialTerminal);
    if (delta) expect(getPackReviewRun(delta.id, f.options)?.findings).toEqual(delta.findings);
    const runCount = listPackReviewRuns(f.options).length;
    await reconcileStalePackReviewRuns(request);
    expect(listPackReviewRuns(f.options)).toHaveLength(runCount);
    expect(send).not.toHaveBeenCalled();
    adjudicate('BLOCK');
    const blocked = await reconcileStalePackReviewRuns(request);
    expect(blocked.results).toContainEqual(expect.objectContaining({ settled: false }));
    expect(f.statuses.at(-1)?.state).not.toBe('success');
  });

  it.each(['clean', 'findings'] as const)('class B round-2 fixer %s', async verdict => {
    const g = finalCapDeltaBoundGraph('linear');
    const body = revisedBody.replace('src/**', 'src/**\nfeature.txt\nfix.txt');
    const f = fixture({ frozenBodyOverride: body, reviewedHeadSha: g.h1, sourceRepoRoot: g.checkout,
      scopeType: 'quality' });
    const original = authenticateFinalCapOriginal(f);
    const comments = f.transports.sourceProofs.map(row => row.comment);
    const reviews: GithubReviewSummary[] = [f.transports.review];
    const sends: PackGptSourceIdentity[] = [];
    const notify = vi.fn(async () => ({ state: 'delivered' as const, reason: 'fixture' }));
    const statusesByHead = new Map<string, string>();
    let liveHead = g.h2;
    const input = {
      ...f.input, fixtureCurrentPrHeadSha: g.h2, fixtureReadCurrentPrHead: async () => liveHead,
      fixtureReviewCompareStatus: 'ahead', fixtureIssueBody: body,
      fixtureIssueTitle: '[T3] Frozen Issue 228', fixturePrBody: `Closes #${issueNumber}`,
      fixtureIssueNumber: issueNumber, fixturePrState: 'OPEN',
      fixtureChangedPaths: ['feature.txt', 'fix.txt'], fixtureStrictDescendantTreeChanged: true,
      fixtureReviewStdout: cleanPayload(), fixtureWorkerNotifier: notify,
      fixtureRequiredStatusReader: async (head: string) => statusesByHead.get(head),
      fixtureRequiredStatusWriter: async (request: { state: string; context: string }) => {
        statusesByHead.set(liveHead, request.state);
      },
      fixtureGithubReviewTransport: {
        ...f.input.fixtureGithubReviewTransport,
        listReviews: async () => [...reviews],
        postReview: async ({ body, commitId }: { body: string; commitId: string }) => {
          const id = 29730000 + reviews.length;
          const url = `https://github.com/${repository}/pull/${prNumber}#pullrequestreview-${id}`;
          reviews.push({ id, url, body, commitId, userLogin: 'chetwerikoff',
            state: 'COMMENTED', submittedAt: new Date().toISOString() });
          return { id, url };
        },
      },
      fixtureGptSourceCommentTransport: {
        resolveActorLogin: async () => 'chetwerikoff',
        listComments: async () => [...comments],
        getComment: async (id: number | string) => {
          const comment = comments.find(row => String(row.id) === String(id));
          if (!comment) throw new Error('synthetic source missing');
          return comment;
        },
      },
      fixtureBeforeGptSourceCommentCensus: async ({ identity }: { identity: PackGptSourceIdentity }) => {
        sends.push(identity);
        const id = 29731000 + sends.length;
        const timestamp = new Date().toISOString();
        const findings = liveHead === g.h2 || verdict === 'findings';
        const payload = findings && identity.slotId === original.reviewRound!.sourceSlots[0]!.slotId
          ? JSON.stringify({ findings: [{ ...witnessSource.findings[0], type: 'quality' }] })
          : 'NO_FINDINGS';
        comments.push({ id, body: formatPackGptSourceCommentEnvelope(identity, payload),
          actorLogin: 'chetwerikoff', createdAt: timestamp, updatedAt: timestamp,
          url: `https://github.com/${repository}/pull/${prNumber}#issuecomment-${id}`,
          issueUrl: `https://api.github.com/repos/${repository}/issues/${prNumber}` });
      },
      deltaClaimOwned: vi.fn(() => true),
    };
    const execute = (head: string) => reconcileStalePackReviewRuns({ ...input, fixtureCurrentPrHeadSha: head });
    const first = await execute(g.h2);
    expect(first.results, JSON.stringify(first)).toContainEqual(expect.objectContaining({
      settled: false, reason: 'final_cap_delta_findings_fixer_verification_required',
      nextAction: expect.stringContaining('one non-consuming F..T fix-verification batch'),
    }));
    const h2 = listPackReviewRuns(f.options).find(run => run.finalCapDelta)!;
    expect(h2.reviewVerdict).toBe('findings');
    expect(statusesByHead.get(g.h2)).toBe('failure');
    expect(notify).toHaveBeenCalledTimes(1);
    const slots = original.reviewRound!.cardinality;
    expect(sends).toHaveLength(slots);
    await execute(g.h2);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(sends).toHaveLength(slots);
    // Simulated fixer advances the live head without granting review success.
    liveHead = g.h3;
    expect(statusesByHead.get(g.h3)).not.toBe('success');
    const next = await execute(g.h3);
    expect(next.results, JSON.stringify(next)).toContainEqual(expect.objectContaining(verdict === 'clean'
      ? { settled: true, reason: 'final_cap_descendant_settled', publicationHeadSha: g.h3 }
      : { settled: false, reason: 'final_cap_delta_findings_bound_reached',
          nextAction: expect.stringContaining('make one final fix commit') }));
    const deltas = listPackReviewRuns(f.options).filter(run => run.finalCapDelta);
    expect(deltas).toHaveLength(2);
    expect(deltas.find(run => run.targetSha === g.h3)).toMatchObject({
      reviewVerdict: verdict, finalCapDelta: { fromSha: g.h2, toSha: g.h3, originalRunId: original.id },
    });
    expect(sends).toHaveLength(2 * slots);
    expect(statusesByHead.get(g.h3)).toBe(verdict === 'clean' ? 'success' : 'failure');
    expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.consumedRoundOrdinals).toEqual([1, 2]);
    const notificationCount = notify.mock.calls.length;
    await execute(g.h3);
    expect(sends).toHaveLength(2 * slots);
    expect(notify).toHaveBeenCalledTimes(notificationCount);
    if (verdict === 'findings') {
      // A later non-equivalent head receives order C, not a third batch.
      const git = (...args: string[]) => runProcessSync({ command: 'git', args, cwd: g.checkout, inheritParentEnv: true });
      writeFileSync(join(g.checkout, 'fix.txt'), 'third fix H4\n');
      expect(git('add', 'fix.txt').ok).toBe(true);
      expect(git('commit', '-m', 'fix H4').ok).toBe(true);
      liveHead = git('rev-parse', 'HEAD').stdout.trim();
      const later = await execute(liveHead);
      expect(later.results, JSON.stringify(later)).toContainEqual(expect.objectContaining({
        settled: false, reason: 'final_cap_delta_findings_bound_reached',
        nextAction: expect.stringContaining('architect diff check'),
      }));
      expect(sends).toHaveLength(2 * slots);
      expect(listPackReviewRuns(f.options).filter(run => run.finalCapDelta)).toHaveLength(2);
      expect(statusesByHead.get(liveHead)).not.toBe('success');
    }
  });

  it('PR 2852: a nonqualifying legacy findings delta retains the architect diff-check route', async () => {
    const f = finalCapDeltaBoundCase('linear', 'findings');
    const runsBefore = listPackReviewRuns(f.options).length;
    const result = await reconcileStalePackReviewRuns(f.input);
    const row = result.results.find((entry) => entry.headSha === f.g.h3);
    expect(row, JSON.stringify(result)).toMatchObject({
      settled: false, reason: 'final_cap_delta_findings_bound_reached',
    });
    expect(row?.nextAction).toContain('architect diff check');
    expect(row?.nextAction).toContain('--merge-waiver-line');
    // Issue #2897: the bound-reached head continues at the architect check, no fix and no same-head review.
    const next = String(row?.nextAction);
    const order = ['(1) get the architect diff check', '(2) on PASS run smoke', '(3) merge with'];
    expect(order.map((step) => next.indexOf(step)).every((at, i, all) => at >= 0 && (i === 0 || at > all[i - 1]!))).toBe(true);
    expect(next).not.toContain('make one final fix commit');
    expect(next).toContain('no further delta review on this head');
    expect(row).not.toHaveProperty('findingsHandoff');
    expect(row).not.toHaveProperty('deltaRunId');
    expect(f.claim).not.toHaveBeenCalled();
    expect(listPackReviewRuns(f.options)).toHaveLength(runsBefore);
    expect(f.statuses.some((status) => status.state === 'success')).toBe(false);
    expect(f.statuses).toContainEqual(expect.objectContaining({
      state: 'failure', context: 'orchestrator-pack/pack-review',
    }));
  });

  it('Issue #2897: next actions preserve the actual unbound notification state', () => {
    const unbound = finalCapFindingsNextAction(2897, 'notification_unbound');
    expect(unbound).toContain('findings notification state: notification_unbound');
    expect(unbound).toContain('(5) merge with');
    expect(finalCapBoundReachedNextAction(2897, 'escalated_ambiguous')).toContain('notification state: escalated_ambiguous');
    expect(finalCapFindingsNextAction(2897, 'submitted')).not.toContain('notification state');
  });

  it('Issue #2906: no runner text names an audited review-cycle reset', () => {
    const source = readFileSync(join(process.cwd(), 'scripts/pack-review-runner.ts'), 'utf8');
    expect(source).not.toContain('review-cycle reset');
  });

  it.each([
    { entry: 'scoped', lateSource: false, moved: 'none', graph: 'linear' },
    { entry: 'pr-led', lateSource: false, moved: 'none', graph: 'linear' },
    { entry: 'scoped', lateSource: true, moved: 'none', graph: 'linear' },
    { entry: 'pr-led', lateSource: true, moved: 'none', graph: 'linear' },
    { entry: 'scoped', lateSource: true, moved: 'source', graph: 'linear' },
    { entry: 'pr-led', lateSource: true, moved: 'source', graph: 'divergent' },
    { entry: 'scoped', lateSource: false, moved: 'comment', graph: 'divergent' },
    { entry: 'pr-led', lateSource: false, moved: 'comment', graph: 'linear' },
  ] as const)(
    'Issue #2916: criteria-equal edit invokes all original delta sources once through $entry (late source=$lateSource, moved=$moved)', async ({ entry, lateSource, moved, graph }) => {
      const g = finalCapDeltaBoundGraph(graph);
      const reviewed = revisedBody.replace('src/**', 'src/**\nfeature.txt\nfix.txt');
      const edited = reviewed.replace('r12', 'r13').replace('## Acceptance criteria',
        'Synthetic noncriteria prose.\n\n## Fix criteria');
      const f = fixture({ frozenBodyOverride: reviewed, reviewedHeadSha: g.h1, sourceRepoRoot: g.checkout });
      const original = authenticateFinalCapOriginal(f);
      const comments = f.transports.sourceProofs.map((row) => row.comment);
      const reviews: GithubReviewSummary[] = [f.transports.review];
      const sends: PackGptSourceIdentity[] = [];
      let withheld: PackGptSourceGithubComment | undefined;
      let withheldReview: GithubReviewSummary | undefined;
      let newerBlocker: GithubReviewSummary | undefined;
      const exposeNewerBlocker = () => {
        newerBlocker = { id: 29169999, url: `https://github.com/${repository}/pull/${prNumber}#pullrequestreview-29169999`,
          body: 'Synthetic newer-head blocking review', commitId: g.h3, userLogin: 'chetwerikoff',
          state: 'CHANGES_REQUESTED', submittedAt: new Date(Date.now() - 1_000).toISOString() };
      };
      let postReadOutage = false;
      let historicalStoreFault = false;
      let historicalSourceStoreFault = false;
      const runsDir = join(f.options.storeRoot, 'runs');
      const savedRuns = join(f.options.storeRoot, 'historical-saved-runs');
      let postAttempts = 0;
      let compete: (() => Promise<void>) | undefined;
      const invocations = join(f.options.storeRoot, 'delta-invocations.jsonl');
      process.env.PACK_REVIEW_RUNNER_INVOCATION_LOG = invocations;
      const sourceTransport: PackGptSourceCommentTransport = {
        resolveActorLogin: async () => 'chetwerikoff',
        listComments: async () => {
          if (historicalSourceStoreFault) {
            historicalSourceStoreFault = false;
            renameSync(runsDir, savedRuns);
            writeFileSync(runsDir, 'synthetic source census persistence obstruction');
          }
          return [...comments];
        },
        getComment: async (id) => {
          const comment = comments.find((row) => row.id === id);
          if (!comment) throw new Error('synthetic source missing');
          return comment;
        },
      };
      const reviewTransport: GithubReviewTransport = {
        resolveActorLogin: async () => 'chetwerikoff',
        listReviews: async () => {
          if (historicalStoreFault) {
            historicalStoreFault = false;
            renameSync(runsDir, savedRuns);
            writeFileSync(runsDir, 'synthetic historical recovery store obstruction');
            throw new Error('synthetic historical delivery census outage');
          }
          if (postReadOutage) {
            postReadOutage = false;
            throw new Error('synthetic COMMENT readback outage');
          }
          return [...reviews, ...(newerBlocker ? [newerBlocker] : [])];
        },
        postReview: async ({ body, commitId }) => {
          postAttempts++;
          const id = 29160000 + reviews.length;
          const url = `https://github.com/${repository}/pull/${prNumber}#pullrequestreview-${id}`;
          const review: GithubReviewSummary = { id, url, body, commitId, userLogin: 'chetwerikoff',
            state: 'COMMENTED', submittedAt: new Date().toISOString() };
          if (moved === 'comment' && postAttempts === 1) {
            withheldReview = review;
            postReadOutage = true;
            throw new Error('synthetic accepted COMMENT response lost');
          }
          reviews.push(review);
          return { id, url };
        },
        dismissReview: async () => { throw new Error('synthetic dismissal not expected'); },
      };
      const input = {
        ...f.input, fixtureCurrentPrHeadSha: g.h2, fixtureReviewCompareStatus: 'ahead',
        fixtureIssueBody: edited, fixtureIssueTitle: '[T3] Synthetic final cap',
        fixtureStrictDescendantTreeChanged: true,
        fixtureChangedPaths: ['feature.txt', 'fix.txt'],
        fixtureReviewStdout: cleanPayload(),
        fixtureGptSourceCommentTransport: sourceTransport,
        fixtureGithubReviewTransport: reviewTransport,
        fixtureBeforeGptSourceCommentCensus: async ({ identity }: { identity: PackGptSourceIdentity }) => {
          sends.push(identity);
          const id = 29161000 + sends.length;
          const timestamp = new Date().toISOString();
          const comment: PackGptSourceGithubComment = { id, body: formatPackGptSourceCommentEnvelope(identity, 'NO_FINDINGS'),
            actorLogin: 'chetwerikoff', createdAt: timestamp, updatedAt: timestamp,
            url: `https://github.com/${repository}/pull/${prNumber}#issuecomment-${id}`,
            issueUrl: `https://api.github.com/repos/${repository}/issues/${prNumber}` };
          if (lateSource && identity.slotId === original.reviewRound!.sourceSlots.at(-1)!.slotId) {
            withheld = comment;
          } else {
            comments.push(comment);
          }
          // The source comment exists, but the incumbent has not yet finished
          // its census/journal. Run the competing production entrypoint here.
          if (sends.length === 1) await compete?.();
        },
      };
      const execute = async (body: string, caller: 'scoped' | 'pr-led' = entry, head = g.h2) => caller === 'scoped'
        ? (await reconcileStalePackReviewRuns({ ...input, fixtureIssueBody: body, fixtureCurrentPrHeadSha: head })).results
        : [await startPackReview({ ...input, fixtureIssueBody: body, headSha: head, fixtureCurrentPrHeadSha: head,
          fixtureRepoSlug: repository, claimMode: 'acquire',
          fixturePostReviewHeadSha: head, fixturePostReviewPrBody: input.fixturePrBody })];
      const otherEntry = entry === 'scoped' ? 'pr-led' : 'scoped';
      let competingCalls = 0;
      let competing: Awaited<ReturnType<typeof execute>> | undefined;
      let competingDeltas: ReturnType<typeof listPackReviewRuns> = [];
      compete = async () => {
        competingCalls++;
        competing = await execute(edited, otherEntry);
        competingDeltas = listPackReviewRuns(f.options).filter((row) => row.finalCapDelta);
      };
      let first = await execute(edited);
      // Assert outside the source census callback: its production error handling
      // deliberately converts callback exceptions to source-census conflicts.
      expect(competingCalls).toBe(1);
      expect(competing, JSON.stringify(competing)).toContainEqual(expect.objectContaining({
        reason: 'final_cap_delta_incumbent_observation_required', finalCapProgress: true,
      }));
      expect(competing?.some((row) => row.statusPublished === true || row.settled === true)).toBe(false);
      expect(competingDeltas).toHaveLength(1);
      expect(competingDeltas[0]?.reviewVerdict).toBeUndefined();
      expect(competingDeltas[0]?.journalOutcome?.state).not.toBe('persisted');
      if (lateSource) {
        expect(first, JSON.stringify(first)).toContainEqual(expect.objectContaining({
          reason: 'final_cap_delta_incumbent_observation_required', finalCapProgress: true,
        }));
        const incumbent = listPackReviewRuns(f.options).find((row) => row.finalCapDelta)!;
        expect(incumbent.reviewVerdict).toBeUndefined();
        expect(incumbent.reviewRound?.settledSourceCount).toBeUndefined();
        expect(sends).toHaveLength(original.reviewRound!.cardinality);
        expect(reviews).toHaveLength(1);
        expect(f.statuses.some((row) => row.state === 'success')).toBe(false);
        // Simulate the original owner disappearing and the existing grace
        // expiring. All invocations already occurred; no replacement is sent.
        updatePackReviewRun(incumbent.id, { runnerPid: 99999999 }, f.options);
        vi.useFakeTimers({ toFake: ['Date'], now: new Date(Date.now() + (packReviewRunStaleMinutes() + 2) * 60_000) });
        try {
          const recoveryHead = moved === 'source' ? g.h3 : g.h2;
          if (moved === 'source') exposeNewerBlocker();
          const waiting = await execute(edited, 'scoped', recoveryHead);
          expect(waiting, JSON.stringify(waiting)).toContainEqual(expect.objectContaining({
            reason: 'final_cap_delta_findings_bound_reached', finalCapProgress: true,
            nextAction: expect.stringContaining('architect diff check'),
          }));
          const partial = getPackReviewRun(incumbent.id, f.options)!;
          expect(partial).toMatchObject({ status: 'timed_out', failureReason: 'runner_dead' });
          expect(partial.reviewVerdict).toBeUndefined();
          expect(partial.journalOutcome?.state).not.toBe('persisted');
          expect(partial.reviewRound?.settledSourceCount).toBeUndefined();
          expect(reviews).toHaveLength(1);
          expect(f.statuses.some((row) => row.state === 'success')).toBe(false);
          expect(listPackReviewFinalCapRefusals(f.options)).toHaveLength(0);
          // Only the original source becomes observable, with its original
          // identity and bytes. Recovery must credential it, not launch it.
          expect(withheld).toBeDefined();
          comments.push(withheld!);
          if (moved === 'source') {
            historicalSourceStoreFault = true;
            try {
              const failed = await execute(edited, 'scoped', recoveryHead);
              expect(failed, JSON.stringify(failed)).toContainEqual(expect.objectContaining({
                reason: 'final_cap_delta_source_census_unverified', prNumber, headSha: g.h2,
                refusalMeasurement: expect.objectContaining({
                  state: 'unrecorded', measurementFailure: 'store_access_or_write_failed',
                  projectId: f.options.projectId, canonicalRepository: repository,
                  reason: 'final_cap_delta_source_census_unverified', prNumber, headSha: g.h2,
                }),
                nextAction: expect.stringContaining('existing pack-review run store'),
              }));
              expect(failed.filter((row) => row.refusalMeasurement)).toHaveLength(1);
              expect(postAttempts).toBe(0);
              expect(sends).toHaveLength(original.reviewRound!.cardinality);
              expect(f.statuses.some((row) => row.state === 'success')).toBe(false);
            } finally {
              historicalSourceStoreFault = false;
              if (existsSync(savedRuns)) {
                rmSync(runsDir, { force: true });
                renameSync(savedRuns, runsDir);
              }
            }
            expect(listPackReviewFinalCapRefusals(f.options)).toHaveLength(0);
            expect(getPackReviewRun(incumbent.id, f.options)?.reviewRound?.sourceSlots).toEqual(partial.reviewRound?.sourceSlots);
          }
          first = await execute(edited, 'scoped', recoveryHead);
        } finally {
          vi.useRealTimers();
        }
      }
      if (moved === 'comment') {
        expect(first, JSON.stringify(first)).toContainEqual(expect.objectContaining({
          reason: 'final_cap_delta_delivery_unconfirmed',
          refusalMeasurement: expect.objectContaining({ state: 'recorded' }),
        }));
        const incumbent = listPackReviewRuns(f.options).find((row) => row.finalCapDelta)!;
        expect(incumbent.journalOutcome?.state).toBe('persisted');
        expect(incumbent.githubReviewReconciliation).toMatchObject({ postOutcome: 'ambiguous' });
        const frozenSlots = incumbent.reviewRound!.sourceSlots;
        exposeNewerBlocker();
        const waiting = await execute(edited, otherEntry, g.h3);
        expect(waiting, JSON.stringify(waiting)).toContainEqual(expect.objectContaining({
          reason: 'final_cap_delta_incumbent_observation_required', finalCapProgress: true,
        }));
        expect(postAttempts).toBe(1);
        expect(getPackReviewRun(incumbent.id, f.options)?.githubReviewReconciliation).toMatchObject({ postOutcome: 'ambiguous' });
        expect(getPackReviewRun(incumbent.id, f.options)?.reviewRound?.sourceSlots).toEqual(frozenSlots);
        const occurrences = listPackReviewFinalCapRefusals(f.options);
        historicalStoreFault = true;
        let blocked: Awaited<ReturnType<typeof execute>>;
        try {
          blocked = await execute(edited, otherEntry, g.h3);
          expect(blocked, JSON.stringify(blocked)).toContainEqual(expect.objectContaining({
            prNumber, headSha: g.h2, reason: 'final_cap_delta_journal_delivery_requires_reconcile',
            refusalMeasurement: expect.objectContaining({
              state: 'unrecorded', measurementFailure: 'store_access_or_write_failed',
              projectId: f.options.projectId, canonicalRepository: repository, prNumber, headSha: g.h2,
              reason: 'final_cap_delta_journal_delivery_requires_reconcile',
            }),
            nextAction: expect.stringContaining('existing pack-review run store'),
          }));
          expect(blocked.filter((row) => row.refusalMeasurement)).toHaveLength(1);
          expect(postAttempts).toBe(1);
          expect(sends).toHaveLength(original.reviewRound!.cardinality);
          expect(JSON.stringify(blocked)).not.toContain(runsDir);
          expect(f.statuses.some((row) => row.state === 'success')).toBe(false);
        } finally {
          historicalStoreFault = false;
          if (existsSync(savedRuns)) {
            rmSync(runsDir, { force: true });
            renameSync(savedRuns, runsDir);
          }
        }
        expect(listPackReviewFinalCapRefusals(f.options)).toEqual(occurrences);
        expect(getPackReviewRun(incumbent.id, f.options)?.reviewRound?.sourceSlots).toEqual(frozenSlots);
        expect(withheldReview).toBeDefined();
        reviews.push(withheldReview!);
        first = await execute(edited, entry, g.h3);
        expect(getPackReviewRun(incumbent.id, f.options)?.reviewRound?.sourceSlots).toEqual(frozenSlots);
        expect(listPackReviewFinalCapRefusals(f.options)).toContainEqual(expect.objectContaining({
          projectId: f.options.projectId, canonicalRepository: repository, prNumber,
          reason: 'final_cap_delta_delivery_unconfirmed', headSha: g.h2,
        }));
      }
      if (moved === 'none') {
        expect(first, JSON.stringify(first)).toContainEqual(expect.objectContaining({
          reason: 'final_cap_descendant_settled', statusPublished: true, publicationHeadSha: g.h2,
        }));
      } else {
        expect(first, JSON.stringify(first)).toContainEqual(expect.objectContaining({
          reason: 'final_cap_delta_findings_bound_reached', finalCapProgress: true,
          nextAction: expect.stringContaining('architect diff check'),
        }));
        expect(first.some((row) => row.statusPublished === true || row.settled === true)).toBe(false);
        expect(f.statuses.some((row) => row.state === 'success')).toBe(false);
      }
      const deltas = listPackReviewRuns(f.options).filter((row) => row.finalCapDelta);
      expect(deltas).toHaveLength(1);
      expect(deltas[0]).toMatchObject({
        finalCapDelta: { fromSha: g.h1, toSha: g.h2, originalCycleId: original.reviewCycleId,
          sourceSlotIds: original.reviewRound!.sourceSlots.map((slot) => slot.slotId) },
        automaticBudgetDisposition: 'non_consuming_explicit', reviewVerdict: 'clean',
        reviewRound: { cardinality: original.reviewRound!.cardinality, settledSourceCount: original.reviewRound!.cardinality },
      });
      expect(sends.map((send) => send.slotId).sort()).toEqual(original.reviewRound!.sourceSlots.map((slot) => slot.slotId).sort());
      const actualInvocations = readFileSync(invocations, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      expect(actualInvocations).toHaveLength(original.reviewRound!.cardinality);
      expect(new Set(sends.map((send) => send.runId))).toEqual(new Set([deltas[0]!.id]));
      const delta = deltas[0]!;
      expect(delta.reviewRound?.accountingVersion).toBe(original.reviewRound!.accountingVersion);
      expect(delta.boundIssueSnapshotDigest).toBe(computeBoundIssueSnapshotHash(edited));
      for (const slot of delta.reviewRound!.sourceSlots) {
        const send = sends.find((identity) => identity.slotId === slot.slotId)!;
        expect(slot.invocationId).toBe(send.invocationId);
        expect(slot.terminalResult).toMatchObject({
          source_comment_authority: 'credentialed_github',
          source_comment_receipt: send,
        });
      }
      expect(postAttempts).toBe(1);
      expect(reviews).toHaveLength(2);
      expect(reviews[1]?.commitId).toBe(g.h2);
      expect(delta.deliveryOutcomes.githubComment?.state).toBe('succeeded');
      expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.consumedRoundOrdinals).toEqual([1, 2]);
      if (moved !== 'none') {
        const repeat = await execute(edited.replace('Synthetic noncriteria prose.', 'Further noncriteria prose.'), otherEntry, g.h3);
        expect(repeat, JSON.stringify(repeat)).toContainEqual(expect.objectContaining({
          reason: 'final_cap_delta_findings_bound_reached', finalCapProgress: true,
        }));
        expect(repeat.some((row) => row.statusPublished === true || row.settled === true)).toBe(false);
        expect(f.statuses.some((row) => row.state === 'success')).toBe(false);
        expect(sends).toHaveLength(original.reviewRound!.cardinality);
        expect(readFileSync(invocations, 'utf8').trim().split('\n')).toHaveLength(original.reviewRound!.cardinality);
        expect(postAttempts).toBe(1);
        expect(reviews).toHaveLength(2);
        expect(newerBlocker?.state).toBe('CHANGES_REQUESTED');
        expect(getPackReviewRun(delta.id, f.options)?.reviewRound?.sourceSlots).toEqual(delta.reviewRound?.sourceSlots);
        expect(listPackReviewRuns(f.options).filter((row) => row.finalCapDelta)).toHaveLength(1);
        expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.consumedRoundOrdinals).toEqual([1, 2]);
        return;
      }
      const repeat = await execute(edited.replace('Synthetic noncriteria prose.', 'Further noncriteria prose.'));
      expect(repeat, JSON.stringify(repeat)).toContainEqual(expect.objectContaining({
        statusPublished: true, publicationHeadSha: g.h2,
      }));
      expect(sends).toHaveLength(original.reviewRound!.cardinality);
      expect(readFileSync(invocations, 'utf8').trim().split('\n')).toHaveLength(original.reviewRound!.cardinality);
      expect(listPackReviewRuns(f.options).filter((row) => row.finalCapDelta)).toHaveLength(1);
      expect(reviews).toHaveLength(2);
      const crossEntry = await execute(edited, otherEntry);
      expect(crossEntry, JSON.stringify(crossEntry)).toContainEqual(expect.objectContaining({
        statusPublished: true, publicationHeadSha: g.h2,
      }));
      expect(sends).toHaveLength(original.reviewRound!.cardinality);
      expect(readFileSync(invocations, 'utf8').trim().split('\n')).toHaveLength(original.reviewRound!.cardinality);
      expect(listPackReviewRuns(f.options).filter((row) => row.finalCapDelta)).toHaveLength(1);
      expect(reviews).toHaveLength(2);
      expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.consumedRoundOrdinals).toEqual([1, 2]);
      const statusCount = f.statuses.length;
      const later = await execute(edited, otherEntry, g.h3);
      expect(later, JSON.stringify(later)).toContainEqual(expect.objectContaining({
        reason: 'final_cap_delta_findings_bound_reached', finalCapProgress: true,
        nextAction: expect.stringContaining('architect diff check'),
      }));
      expect(later.some((row) => row.statusPublished === true || row.settled === true)).toBe(false);
      expect(f.statuses.slice(statusCount).some((row) => row.state === 'success')).toBe(false);
      expect(sends).toHaveLength(original.reviewRound!.cardinality);
      expect(readFileSync(invocations, 'utf8').trim().split('\n')).toHaveLength(original.reviewRound!.cardinality);
      expect(listPackReviewRuns(f.options).filter((row) => row.finalCapDelta)).toHaveLength(1);
      expect(reviews).toHaveLength(2);
      expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.consumedRoundOrdinals).toEqual([1, 2]);
    },
  );

  it.each(['scoped', 'pr-led'] as const)(
    'Issue #2916: a terminal pre-invocation delta failure permits the first actual batch through %s',
    async (entry) => {
      const g = finalCapDeltaBoundGraph('linear');
      const f = fixture({ frozenBodyOverride: revisedBody, reviewedHeadSha: g.h1, sourceRepoRoot: g.checkout });
      const original = authenticateFinalCapOriginal(f);
      const authority = observePackReviewHead({
        prNumber, expectedTransitionSeq: f.authority.transitionSeq, headSha: g.h2, options: f.options,
      });
      const issueDigest = computeBoundIssueSnapshotHash(revisedBody);
      const sourceSlotIds = original.reviewRound!.sourceSlots.map((slot) => slot.slotId);
      const delta = {
        originalRunId: original.id, originalCycleId: authority.cycle!.cycleId,
        repository: repository.toLowerCase(), prNumber, selectedBaseRef: 'origin/main',
        fromSha: g.h1, toSha: g.h2, reviewer: 'gpt' as const, sourceSlotIds,
        issueDigest, priorFindings: original.findings,
        contextDigest: createHash('sha256').update(stableJson({
          originalRunId: original.id, cycleId: authority.cycle!.cycleId,
          repository: repository.toLowerCase(), prNumber, selectedBaseRef: 'origin/main',
          fromSha: g.h1, toSha: g.h2, reviewer: 'gpt', sourceSlotIds,
          issueDigest, unresolved: original.findings,
        })).digest('hex'),
      };
      const failed = createPackReviewRun({
        ...f.options, prNumber, headSha: g.h2, sourceRepoRoot: g.checkout,
        trustedPackRoot: process.cwd(), canonicalRepository: repository,
        resolvedReviewer: 'gpt', reviewCycleId: authority.cycle!.cycleId,
        accountingVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
        surface: 'pack-review-runner', startReason: 'final-cap-delta',
        automaticBudgetDisposition: 'non_consuming_explicit', allowRunnerFinalCapDeltaStart: true,
        boundIssueSnapshotDigest: issueDigest, finalCapDelta: delta,
        reviewRound: { ...original.reviewRound!, boundIssueSnapshotDigest: issueDigest,
          settledSourceCount: undefined,
          sourceSlots: original.reviewRound!.sourceSlots.map((slot) =>
            ({ slotId: slot.slotId, ordinal: slot.ordinal, lifecycle: 'planned' as const })) },
      });
      expect(failed.created).toBe(true);
      setPackReviewRunTerminal(failed.run.id, 'failed', { failureReason: 'final_cap_delta_incomplete' }, f.options);

      const sends: PackGptSourceIdentity[] = [];
      const comments = f.transports.sourceProofs.map((row) => row.comment);
      const reviews: GithubReviewSummary[] = [f.transports.review];
      const reviewTransport: GithubReviewTransport = {
        ...f.input.fixtureGithubReviewTransport!,
        listReviews: async () => [...reviews],
        postReview: async ({ body, commitId }) => {
          const id = 29162000 + reviews.length;
          const url = `https://github.com/${repository}/pull/${prNumber}#pullrequestreview-${id}`;
          reviews.push({ id, url, body, commitId, userLogin: 'chetwerikoff',
            state: 'COMMENTED', submittedAt: new Date().toISOString() });
          return { id, url };
        },
      };
      const invocations = join(f.options.storeRoot, 'pre-invocation-recovery.jsonl');
      process.env.PACK_REVIEW_RUNNER_INVOCATION_LOG = invocations;
      const input = { ...f.input, fixtureCurrentPrHeadSha: g.h2, fixtureReviewCompareStatus: 'ahead',
        fixtureIssueBody: revisedBody, fixtureIssueTitle: '[T3] Frozen Issue 228',
        fixturePrBody: `Closes #${issueNumber}`, fixtureIssueNumber: issueNumber, fixturePrState: 'OPEN',
        fixtureReviewStdout: cleanPayload(),
        fixtureGithubReviewTransport: reviewTransport,
        fixtureGptSourceCommentTransport: {
          resolveActorLogin: async () => 'chetwerikoff',
          listComments: async () => [...comments],
          getComment: async (id: number | string) => {
            const comment = comments.find((row) => String(row.id) === String(id));
            if (!comment) throw new Error('synthetic delta source missing');
            return comment;
          },
        },
        fixtureBeforeGptSourceCommentCensus: async ({ identity }: { identity: PackGptSourceIdentity }) => {
          sends.push(identity);
          const id = 29161000 + sends.length;
          const timestamp = new Date().toISOString();
          comments.push({ id, body: formatPackGptSourceCommentEnvelope(identity, 'NO_FINDINGS'),
            actorLogin: 'chetwerikoff', createdAt: timestamp, updatedAt: timestamp,
            url: `https://github.com/${repository}/pull/${prNumber}#issuecomment-${id}`,
            issueUrl: `https://api.github.com/repos/${repository}/issues/${prNumber}` });
        },
        deltaClaimOwned: vi.fn(() => true),
      };
      const oldDeltaSnapshot = getPackReviewRun(failed.run.id, f.options)!;
      const result = entry === 'scoped' ? (await reconcileStalePackReviewRuns(input)).results
        : [await startPackReview({ ...input, headSha: g.h2, fixtureRepoSlug: repository,
          claimMode: 'acquire', fixturePostReviewHeadSha: g.h2, fixturePostReviewPrBody: input.fixturePrBody })];
      expect(result, JSON.stringify(result)).toContainEqual(expect.objectContaining({
        reason: 'final_cap_descendant_settled',
      }));
      expect(result.some((row) => row.settled === true || row.publicationVerified === true)).toBe(true);
      expect(sends).toHaveLength(original.reviewRound!.cardinality);
      expect(readFileSync(invocations, 'utf8').trim().split('\n')).toHaveLength(original.reviewRound!.cardinality);
      const deltas = listPackReviewRuns(f.options).filter((run) => run.finalCapDelta);
      expect(deltas).toHaveLength(2);
      expect(deltas.find((run) => run.id === failed.run.id)).toEqual(oldDeltaSnapshot);
      const completed = deltas.find((run) => run.id !== failed.run.id)!;
      expect(completed).toMatchObject({ reviewVerdict: 'clean', automaticBudgetDisposition: 'non_consuming_explicit',
        reviewRound: { cardinality: original.reviewRound!.cardinality,
          settledSourceCount: original.reviewRound!.cardinality },
        deliveryOutcomes: { githubComment: { state: 'succeeded' } } });
      expect(new Set(sends.map((identity) => identity.runId))).toEqual(new Set([completed.id]));
      expect(getPackReviewRun(failed.run.id, f.options)).toMatchObject({
        status: 'failed', reviewerInvokedForThisRun: undefined, reviewVerdict: undefined,
      });
      expect(f.statuses.some((status) => status.state === 'success')).toBe(true);

      updatePackReviewRun(failed.run.id, {
        executedReviewer: 'gpt', reviewerExecutionRunId: failed.run.id,
        reviewerInvokedForThisRun: true,
      }, f.options);
      const uncertain = entry === 'scoped' ? (await reconcileStalePackReviewRuns(input)).results
        : [await startPackReview({ ...input, headSha: g.h2, fixtureRepoSlug: repository,
          claimMode: 'acquire', fixturePostReviewHeadSha: g.h2, fixturePostReviewPrBody: input.fixturePrBody })];
      expect(uncertain, JSON.stringify(uncertain)).not.toContainEqual(expect.objectContaining({
        reason: 'final_cap_delta_incumbent_observation_required',
      }));
      expect(uncertain, JSON.stringify(uncertain)).toContainEqual(expect.objectContaining({
        reason: entry === 'scoped' ? 'final_cap_descendant_settled' : 'review_stage_complete',
      }));
      expect(sends).toHaveLength(original.reviewRound!.cardinality);
    },
  );

  it.each(['scoped', 'pr-led'] as const)(
    'Issue #2916: proven pre-invocation delta failure does not block an amended cycle through %s',
    async (entry) => {
      const g = finalCapDeltaBoundGraph('linear');
      const f = fixture({ frozenBodyOverride: revisedBody, reviewedHeadSha: g.h1, sourceRepoRoot: g.checkout });
      const { delta } = failedFinalCapDelta(f, g);
      const amendedBody = revisedBody.replace(
        'Synthetic behavior criteria remain unchanged across the disposition.',
        'Synthetic behavior criteria now require a distinct corrected behavior.',
      );
      const sends = vi.fn(async () => { throw new Error('no source send before amended-cycle admission'); });
      const input = {
        ...f.input, immediate: true, prNumber, fixtureCurrentPrHeadSha: g.h2,
        fixtureReviewCompareStatus: 'ahead', fixtureIssueBody: amendedBody,
        fixtureIssueTitle: '[T3] Frozen Issue 228', fixturePrBody: `Closes #${issueNumber}`,
        fixtureIssueNumber: issueNumber, fixturePrState: 'OPEN',
        fixtureBeforeGptSourceCommentCensus: sends,
        fixtureRequiredCiPolicy: { contexts: ['CI'], checks: [] },
        fixtureRequiredCiChecks: [{ name: 'CI', state: 'FAILURE' }],
      };
      const result = entry === 'scoped'
        ? (await reconcileStalePackReviewRuns(input)).results
        : [await startPackReview({ ...input, headSha: g.h2, fixtureRepoSlug: repository,
          claimMode: 'acquire', fixturePostReviewHeadSha: g.h2, fixturePostReviewPrBody: input.fixturePrBody })];
      expect(result, JSON.stringify(result)).not.toContainEqual(expect.objectContaining({
        reason: 'amendment_incumbent_observation_required',
      }));
      const authority = readPackReviewAuthority(prNumber, f.options);
      expect(authority?.cycle?.cycleId).not.toBe(delta.reviewCycleId);
      expect(authority?.cycle?.amendmentOrigin?.behaviorCriteria).toBeDefined();
      expect(f.statuses.some((status) => status.state === 'pending')).toBe(true);
      expect(sends).not.toHaveBeenCalled();
      expect(getPackReviewRun(delta.id, f.options)).toMatchObject({
        status: 'failed', reviewerInvokedForThisRun: undefined, reviewVerdict: undefined,
        finalCapDelta: delta.finalCapDelta,
        reviewRound: delta.reviewRound,
      });
      expect(listPackReviewRuns(f.options).filter((run) => run.finalCapDelta)).toHaveLength(1);
    },
  );

  it.each([true, false])('Issue #2962: closed PR (merged=%s) retires a possible-delivery delta and releases its Git checkout', async (merged) => {
    const g = finalCapDeltaBoundGraph('linear');
    const f = fixture({ frozenBodyOverride: revisedBody, reviewedHeadSha: g.h1,
      sourceRepoRoot: g.checkout, twoSource: true });
    const { delta } = failedFinalCapDelta(f, g, true);
    const target = join(f.options.storeRoot, 'worktrees', delta.id);
    mkdirSync(dirname(target), { recursive: true });
    const git = (...args: string[]) => {
      const result = runProcessSync({ command: 'git', args, cwd: g.checkout,
        inheritParentEnv: true, allowEmptyStdout: true });
      if (!result.ok) throw new Error('delta worktree fixture: ' + result.stderr);
      return result.stdout;
    };
    const registered = () => git('worktree', 'list', '--porcelain').split(/\r?\n/)
      .includes('worktree ' + target);
    git('worktree', 'add', '--detach', target, g.h2);
    const missingRound = {
      ...delta.reviewRound!,
      sourceSlots: delta.reviewRound!.sourceSlots.map((slot) => ({
        ...slot, lifecycle: 'terminal' as const,
        terminalClass: 'possible_delivery/missing_result',
        terminalResult: { kind: 'missing_terminal_result', noResend: true, cause: 'source_comment_missing' },
      })),
    };
    updatePackReviewRun(delta.id, {
      reviewTargetRoot: target, runnerPid: 99999999,
      heartbeatAtUtc: '2000-01-01T00:00:00.000Z', reviewRound: missingRound,
    }, f.options);
    expect(registered()).toBe(true);
    const listComments = vi.fn(async () => { throw new Error('closed PR must not observe sources'); });
    const result = await reconcileStalePackReviewRuns({
      ...f.input, fixtureCurrentPrHeadSha: g.h2, fixturePrState: 'CLOSED',
      fixturePrMerged: merged, fixturePrMergedAt: '2026-12-08T05:00:00Z',
      fixtureGptSourceCommentTransport: { ...f.input.fixtureGptSourceCommentTransport, listComments },
    });
    expect(result.results).toContainEqual(expect.objectContaining({
      runId: delta.id, terminalized: true, reason: 'pr_closed',
    }));
    const retired = getPackReviewRun(delta.id, f.options)!;
    expect(retired).toMatchObject({
      status: 'cancelled', latestRunStatus: 'cancelled', failureReason: 'pr_closed',
    });
    expect(retired.reviewVerdict).toBeUndefined();
    expect(retired.reviewRound!.sourceSlots).toEqual(missingRound.sourceSlots);
    expect(listComments).not.toHaveBeenCalled();

    const otherPr = prNumber + 2962;
    let started = false;
    await startPackReview({
      ...f.options, sourceRepoRoot: g.checkout, prNumber: otherPr, headSha: g.h2,
      claimMode: 'preacquired', fixtureCurrentPrHeadSha: g.h2, fixturePostReviewHeadSha: g.h2,
      fixturePrState: 'OPEN', fixturePrBody: 'Closes #' + otherPr,
      fixturePostReviewPrBody: 'Closes #' + otherPr, fixtureRepoSlug: repository,
      fixtureIssueNumber: otherPr, fixtureIssueTitle: '[T2] Disposable local Git lifecycle',
      fixtureIssueBody: '\x60\x60\x60complexity-tier\ntier: T2\n\x60\x60\x60',
      fixtureReviewStdout: cleanPayload(), fixtureUseRealReviewWorktree: true,
      fixtureGithubReviewId: otherPr, fixtureRequiredStatusWriter: async () => {},
      fixtureWorkerNotifier: async () => ({ state: 'delivered' as const, reason: 'fixture' }),
      onRunStarted: () => { started = true; },
    });
    expect(started).toBe(true);
    expect(existsSync(target)).toBe(false);
    expect(registered()).toBe(false);
  });

  it('Issue #2934: dead stale running two-source final-cap delta reaches order C without resend', async () => {
    const g = finalCapDeltaBoundGraph('linear');
    const f = fixture({ frozenBodyOverride: revisedBody, reviewedHeadSha: g.h1,
      sourceRepoRoot: g.checkout, twoSource: true });
    const { delta } = failedFinalCapDelta(f, g, true, true);
    const missingRound = {
      ...delta.reviewRound!,
      sourceSlots: delta.reviewRound!.sourceSlots.map((slot) => ({
        ...slot, lifecycle: 'terminal' as const,
        terminalClass: 'possible_delivery/missing_result',
        terminalResult: { kind: 'missing_terminal_result', noResend: true, cause: 'source_comment_missing' },
      })),
    };
    expect(missingRound.sourceSlots).toHaveLength(2);
    updatePackReviewRun(delta.id, {
      status: 'running', latestRunStatus: 'running', runnerPid: 99999999,
      reviewRound: missingRound,
    }, f.options);
    const slots = getPackReviewRun(delta.id, f.options)!.reviewRound!.sourceSlots;
    const sends = vi.fn(async () => { throw new Error('stale delta must not resend sources'); });
    const invocations = join(f.options.storeRoot, 'issue-2934-invocations.jsonl');
    process.env.PACK_REVIEW_RUNNER_INVOCATION_LOG = invocations;
    const input = {
      ...f.input, immediate: true, prNumber, fixtureCurrentPrHeadSha: g.h2,
      fixtureReviewCompareStatus: 'ahead', fixtureIssueBody: revisedBody,
      fixtureIssueTitle: '[T2] Synthetic final cap', fixturePrBody: `Closes #${issueNumber}`,
      fixtureIssueNumber: issueNumber, fixturePrState: 'OPEN',
      fixtureBeforeGptSourceCommentCensus: sends,
    };
    const expectObservation = async () => {
      const result = (await reconcileStalePackReviewRuns(input)).results;
      expect(result, JSON.stringify(result)).toContainEqual(expect.objectContaining({
        reason: 'final_cap_delta_incumbent_observation_required', finalCapProgress: true,
      }));
      expect(result).not.toContainEqual(expect.objectContaining({
        reason: 'final_cap_delta_findings_bound_reached',
      }));
      const current = getPackReviewRun(delta.id, f.options)!;
      expect(current.status).toBe('running');
      expect(current.reviewRound!.sourceSlots).toEqual(slots);
    };

    // A dead PID without elapsed heartbeat grace still owns the observation.
    expect(isPackReviewRunStale(getPackReviewRun(delta.id, f.options)!)).toBe(false);
    await expectObservation();
    const old = new Date(Date.now() - (packReviewRunStaleMinutes() + 2) * 60_000);
    // Old heartbeat alone cannot retire a live runner.
    updatePackReviewRun(delta.id, { runnerPid: process.pid }, { ...f.options, now: old });
    expect(isPackReviewRunStale(getPackReviewRun(delta.id, f.options)!)).toBe(false);
    await expectObservation();

    updatePackReviewRun(delta.id, { runnerPid: 99999999 }, { ...f.options, now: old });
    expect(isPackReviewRunStale(getPackReviewRun(delta.id, f.options)!)).toBe(true);
    const result = (await reconcileStalePackReviewRuns(input)).results;
    expect(result, JSON.stringify(result)).toContainEqual(expect.objectContaining({
      runId: delta.id, terminalized: true, reason: 'final_cap_delta_terminal_source_missing',
    }));
    expect(result, JSON.stringify(result)).toContainEqual(expect.objectContaining({
      reason: 'final_cap_delta_findings_bound_reached', finalCapProgress: true,
      nextAction: expect.stringContaining('architect diff check'),
    }));
    const terminal = getPackReviewRun(delta.id, f.options)!;
    expect(terminal).toMatchObject({
      status: 'timed_out', latestRunStatus: 'timed_out', failureReason: 'runner_dead',
      reviewerInvokedForThisRun: true, finalCapDelta: delta.finalCapDelta,
      reviewVerdict: undefined,
    });
    expect(terminal.reviewRound!.sourceSlots).toEqual(slots);
    expect(sends).not.toHaveBeenCalled();
    expect(existsSync(invocations)).toBe(false);
    expect(listPackReviewRuns(f.options).filter((run) => run.finalCapDelta).map((run) => run.id)).toEqual([delta.id]);
    expect(f.statuses.some((status) => status.context === 'orchestrator-pack/pack-review'
      && status.state === 'failure')).toBe(true);
    expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.reviewStageComplete).not.toBe(true);
  });

  it.each(['scoped', 'pr-led'] as const)(
    'Issue #2916: terminal delta with exact missing source census reaches order C through %s',
    async (entry) => {
      const g = finalCapDeltaBoundGraph('linear');
      const f = fixture({ frozenBodyOverride: revisedBody, reviewedHeadSha: g.h1, sourceRepoRoot: g.checkout });
      const { delta } = failedFinalCapDelta(f, g, true);
      const sends = vi.fn(async () => { throw new Error('failed delta must not resend sources'); });
      const originalTransport = f.input.fixtureGptSourceCommentTransport!;
      const deltaIdentity = {
        repository, prNumber, headSha: g.h2, runId: delta.id,
        slotId: 'source-01', invocationId: delta.reviewRound!.sourceSlots[0]!.invocationId!,
      };
      const deltaComment: PackGptSourceGithubComment = {
        id: 28350001, body: formatPackGptSourceCommentEnvelope(deltaIdentity, 'NO_FINDINGS'),
        actorLogin: 'chetwerikoff', createdAt: '2026-10-14T02:00:00.000Z',
        updatedAt: '2026-10-14T02:00:00.000Z',
        url: `https://github.com/${repository}/pull/${prNumber}#issuecomment-28350001`,
        issueUrl: `https://api.github.com/repos/${repository}/issues/${prNumber}`,
      };
      const input = {
        ...f.input, immediate: true, prNumber, fixtureCurrentPrHeadSha: g.h2,
        fixtureReviewCompareStatus: 'ahead', fixtureIssueBody: revisedBody,
        fixtureIssueTitle: '[T3] Frozen Issue 228', fixturePrBody: `Closes #${issueNumber}`,
        fixtureIssueNumber: issueNumber, fixturePrState: 'OPEN',
        fixtureBeforeGptSourceCommentCensus: sends,
        fixtureGptSourceCommentTransport: {
          resolveActorLogin: () => originalTransport.resolveActorLogin(),
          listComments: async () => [...await originalTransport.listComments(), deltaComment],
          getComment: async (id: number | string) => String(id) === String(deltaComment.id)
            ? deltaComment : originalTransport.getComment(id),
        },
      };
      const result = entry === 'scoped'
        ? (await reconcileStalePackReviewRuns(input)).results
        : [await startPackReview({ ...input, headSha: g.h2, fixtureRepoSlug: repository,
          claimMode: 'acquire', fixturePostReviewHeadSha: g.h2, fixturePostReviewPrBody: input.fixturePrBody })];
      expect(result, JSON.stringify(result)).toContainEqual(expect.objectContaining({
        reason: 'final_cap_delta_findings_bound_reached',
        nextAction: expect.stringContaining('architect diff check'),
      }));
      expect(sends).not.toHaveBeenCalled();
      expect(getPackReviewRun(delta.id, f.options)).toMatchObject({
        status: 'failed', reviewerInvokedForThisRun: true, reviewVerdict: undefined,
        reviewRound: { sourceSlots: [
          { slotId: 'source-01', lifecycle: 'terminal', terminalClass: 'complete_clean' },
          { slotId: 'source-02', lifecycle: 'invocation_started' },
          { slotId: 'source-03', lifecycle: 'invocation_started' },
        ] },
      });
      expect(listPackReviewRuns(f.options).filter((run) => run.finalCapDelta)).toHaveLength(1);
      expect(f.statuses.some((status) =>
        status.context === 'orchestrator-pack/pack-review' && status.state === 'failure')).toBe(true);
      expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.reviewStageComplete).not.toBe(true);
    },
  );

  it.each([
    ['run-level invocation marker with all slots planned', 'planned'],
    ['one recovered source and remaining slots never started', 'mixed'],
  ] as const)(
    'Issue #2916: terminal delta with %s reaches order C through scoped reconciliation',
    async (_name, mode) => {
      const g = finalCapDeltaBoundGraph('linear');
      const f = fixture({ frozenBodyOverride: revisedBody, reviewedHeadSha: g.h1, sourceRepoRoot: g.checkout });
      const { delta } = failedFinalCapDelta(f, g);
      const slots = delta.reviewRound!.sourceSlots.map((slot, index) => mode === 'mixed' && index === 0
        ? { slotId: slot.slotId, ordinal: slot.ordinal, lifecycle: 'invocation_started' as const,
          invocationId: '28350000-0000-4000-8000-000000000001', attemptOrdinal: 1,
          admissionStartedAtUtc: '2026-10-14T01:00:00.000Z' }
        : { slotId: slot.slotId, ordinal: slot.ordinal, lifecycle: 'planned' as const });
      updatePackReviewRun(delta.id, {
        executedReviewer: 'gpt', reviewerExecutionRunId: delta.id, reviewerInvokedForThisRun: true,
        reviewRound: { ...delta.reviewRound!, sourceSlots: slots },
      }, f.options);
      const identity: PackGptSourceIdentity = {
        repository, prNumber, headSha: g.h2, runId: delta.id,
        slotId: 'source-01', invocationId: '28350000-0000-4000-8000-000000000001',
      };
      const comment: PackGptSourceGithubComment = {
        id: 28350002, body: formatPackGptSourceCommentEnvelope(identity, 'NO_FINDINGS'),
        actorLogin: 'chetwerikoff', createdAt: '2026-10-14T02:00:00.000Z',
        updatedAt: '2026-10-14T02:00:00.000Z',
        url: `https://github.com/${repository}/pull/${prNumber}#issuecomment-28350002`,
        issueUrl: `https://api.github.com/repos/${repository}/issues/${prNumber}`,
      };
      const originalTransport = f.input.fixtureGptSourceCommentTransport!;
      const sends = vi.fn(async () => { throw new Error('terminal delta must not resend sources'); });
      const input = {
        ...f.input, immediate: true, prNumber, fixtureCurrentPrHeadSha: g.h2,
        fixtureReviewCompareStatus: 'ahead', fixtureIssueBody: revisedBody,
        fixtureIssueTitle: '[T3] Frozen Issue 228', fixturePrBody: `Closes #${issueNumber}`,
        fixtureIssueNumber: issueNumber, fixturePrState: 'OPEN',
        fixtureBeforeGptSourceCommentCensus: sends,
        fixtureGptSourceCommentTransport: {
          resolveActorLogin: () => originalTransport.resolveActorLogin(),
          listComments: async () => [...await originalTransport.listComments(), ...(mode === 'mixed' ? [comment] : [])],
          getComment: async (id: number | string) => String(id) === String(comment.id)
            ? comment : originalTransport.getComment(id),
        },
      };
      const result = (await reconcileStalePackReviewRuns(input)).results;
      expect(result, JSON.stringify(result)).toContainEqual(expect.objectContaining({
        reason: 'final_cap_delta_findings_bound_reached',
        nextAction: expect.stringContaining('architect diff check'),
      }));
      expect(sends).not.toHaveBeenCalled();
      expect(getPackReviewRun(delta.id, f.options)).toMatchObject({
        status: 'failed', reviewerInvokedForThisRun: true, reviewVerdict: undefined,
      });
      expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.reviewStageComplete).not.toBe(true);
    },
  );

  it.each(['scoped', 'pr-led'] as const)(
    'Issue #2916: terminal missing-source delta permits a genuine criteria amendment through %s',
    async (entry) => {
      const g = finalCapDeltaBoundGraph('linear');
      const f = fixture({ frozenBodyOverride: revisedBody, reviewedHeadSha: g.h1, sourceRepoRoot: g.checkout });
      const { delta } = failedFinalCapDelta(f, g, true);
      const amendedBody = revisedBody.replace(
        'Synthetic behavior criteria remain unchanged across the disposition.',
        'Synthetic behavior criteria now require a distinct corrected behavior.',
      );
      const originalTransport = f.input.fixtureGptSourceCommentTransport!;
      const identity: PackGptSourceIdentity = {
        repository, prNumber, headSha: g.h2, runId: delta.id,
        slotId: 'source-01', invocationId: delta.reviewRound!.sourceSlots[0]!.invocationId!,
      };
      const comment: PackGptSourceGithubComment = {
        id: 28350003, body: formatPackGptSourceCommentEnvelope(identity, 'NO_FINDINGS'),
        actorLogin: 'chetwerikoff', createdAt: '2026-10-14T02:00:00.000Z',
        updatedAt: '2026-10-14T02:00:00.000Z',
        url: `https://github.com/${repository}/pull/${prNumber}#issuecomment-28350003`,
        issueUrl: `https://api.github.com/repos/${repository}/issues/${prNumber}`,
      };
      const sends = vi.fn(async () => { throw new Error('old terminal batch must not resend'); });
      const input = {
        ...f.input, immediate: true, prNumber, fixtureCurrentPrHeadSha: g.h2,
        fixtureReviewCompareStatus: 'ahead', fixtureIssueBody: amendedBody,
        fixtureIssueTitle: '[T3] Frozen Issue 228', fixturePrBody: `Closes #${issueNumber}`,
        fixtureIssueNumber: issueNumber, fixturePrState: 'OPEN',
        fixtureBeforeGptSourceCommentCensus: sends,
        fixtureRequiredCiPolicy: { contexts: ['CI'], checks: [] },
        fixtureRequiredCiChecks: [{ name: 'CI', state: 'FAILURE' }],
        fixtureGptSourceCommentTransport: {
          resolveActorLogin: () => originalTransport.resolveActorLogin(),
          listComments: async () => [...await originalTransport.listComments(), comment],
          getComment: async (id: number | string) => String(id) === String(comment.id)
            ? comment : originalTransport.getComment(id),
        },
      };
      const result = entry === 'scoped' ? (await reconcileStalePackReviewRuns(input)).results
        : [await startPackReview({ ...input, headSha: g.h2, fixtureRepoSlug: repository,
          claimMode: 'acquire', fixturePostReviewHeadSha: g.h2, fixturePostReviewPrBody: input.fixturePrBody })];
      expect(result, JSON.stringify(result)).not.toContainEqual(expect.objectContaining({
        reason: 'amendment_incumbent_observation_required',
      }));
      const authority = readPackReviewAuthority(prNumber, f.options);
      expect(authority?.cycle?.cycleId).not.toBe(delta.reviewCycleId);
      expect(authority?.cycle?.amendmentOrigin?.behaviorCriteria).toBeDefined();
      expect(f.statuses.some((status) => status.state === 'pending')).toBe(true);
      expect(sends).not.toHaveBeenCalled();
      expect(getPackReviewRun(delta.id, f.options)).toMatchObject({
        status: 'failed', reviewerInvokedForThisRun: true, reviewVerdict: undefined,
      });
    },
  );

  it.each(['scoped', 'pr-led'] as const)(
    'Issue #2916: moved head observes unresolved original COMMENT without a replacement delta through %s', async (entry) => {
      const g = finalCapDeltaBoundGraph('linear');
      const reviewed = revisedBody.replace('src/**', 'src/**\nfeature.txt\nfix.txt');
      const f = fixture({ frozenBodyOverride: reviewed, reviewedHeadSha: g.h1, sourceRepoRoot: g.checkout });
      const delta = completeFinalCapDelta(f, g.h2, reviewed, g.h1, undefined, 'clean', false);
      const sends = vi.fn(async () => { throw new Error('replacement source forbidden'); });
      const postReview = vi.fn(async () => { throw new Error('moved-head COMMENT forbidden'); });
      const before = listPackReviewRuns(f.options).map((run) => run.id).sort();
      const invocations = join(f.options.storeRoot, 'moved-head-invocations.jsonl');
      process.env.PACK_REVIEW_RUNNER_INVOCATION_LOG = invocations;
      const input = {
        ...f.input, fixtureCurrentPrHeadSha: g.h3, fixtureReviewCompareStatus: 'ahead',
        fixtureIssueBody: reviewed, fixtureIssueTitle: '[T3] Synthetic final cap',
        fixtureStrictDescendantTreeChanged: true,
        fixtureChangedPaths: ['feature.txt', 'fix.txt'],
        fixtureReviewStdout: cleanPayload(), fixtureBeforeGptSourceCommentCensus: sends,
        fixtureGithubReviewTransport: { ...f.input.fixtureGithubReviewTransport, postReview },
      };
      const results = entry === 'scoped' ? (await reconcileStalePackReviewRuns(input)).results
        : [await startPackReview({ ...input, headSha: g.h3, fixtureRepoSlug: repository,
          claimMode: 'acquire', fixturePostReviewHeadSha: g.h3, fixturePostReviewPrBody: input.fixturePrBody })];
      expect(results, JSON.stringify(results)).toContainEqual(expect.objectContaining({
        reason: 'final_cap_delta_incumbent_observation_required', finalCapProgress: true,
      }));
      expect(sends).not.toHaveBeenCalled();
      expect(postReview).not.toHaveBeenCalled();
      expect(existsSync(invocations)).toBe(false);
      expect(listPackReviewRuns(f.options).map((run) => run.id).sort()).toEqual(before);
      expect(getPackReviewRun(delta.id, f.options)?.deliveryOutcomes.githubComment?.state).not.toBe('succeeded');
      expect(getPackReviewRun(delta.id, f.options)?.reviewRound?.sourceSlots).toEqual(delta.reviewRound?.sourceSlots);
      expect(f.statuses.some((status) => status.state === 'success')).toBe(false);
      expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.consumedRoundOrdinals).toEqual([1, 2]);
      expect(listPackReviewFinalCapRefusals(f.options)).toHaveLength(0);
    },
  );

  it('Issue #2916: actual admission-time store access failure preserves the measured refusal result', async () => {
    const g = finalCapDeltaBoundGraph('linear');
    const reviewed = revisedBody.replace('src/**', 'src/**\nfeature.txt\nfix.txt');
    const f = fixture({ frozenBodyOverride: reviewed, reviewedHeadSha: g.h1, sourceRepoRoot: g.checkout });
    authenticateFinalCapOriginal(f);
    const before = listPackReviewRuns(f.options).map((run) => run.id).sort();
    const runsDir = join(f.options.storeRoot, 'runs');
    const savedRuns = join(f.options.storeRoot, 'saved-runs');
    const sends = vi.fn(async () => { throw new Error('reviewer invocation forbidden'); });
    const claim = vi.fn(() => {
      // The real run admission opens this directory after the ownership check.
      // Replace it with a file so admission and refusal measurement both fail.
      renameSync(runsDir, savedRuns);
      writeFileSync(runsDir, 'synthetic admission obstruction');
      return true;
    });
    const invocations = join(f.options.storeRoot, 'failed-admission-invocations.jsonl');
    process.env.PACK_REVIEW_RUNNER_INVOCATION_LOG = invocations;
    try {
      const result = await reconcileStalePackReviewRuns({
        ...f.input, fixtureCurrentPrHeadSha: g.h2, fixtureReviewCompareStatus: 'ahead',
        fixtureIssueBody: reviewed, fixtureIssueTitle: '[T3] Synthetic final cap',
        fixtureStrictDescendantTreeChanged: true,
        fixtureChangedPaths: ['feature.txt', 'fix.txt'],
        fixtureReviewStdout: cleanPayload(), fixtureBeforeGptSourceCommentCensus: sends,
        deltaClaimOwned: claim,
      });
      expect(result.results, JSON.stringify(result)).toContainEqual(expect.objectContaining({
        prNumber, headSha: g.h2, settled: false, reason: 'final_cap_delta_run_admission_failed',
        refusalMeasurement: expect.objectContaining({
          state: 'unrecorded', measurementFailure: 'store_access_or_write_failed',
          projectId: f.options.projectId, canonicalRepository: repository, prNumber,
          headSha: g.h2, reason: 'final_cap_delta_run_admission_failed',
        }),
        nextAction: expect.stringContaining('existing pack-review run store'),
      }));
      expect(claim).toHaveBeenCalledTimes(1);
      expect(sends).not.toHaveBeenCalled();
      expect(existsSync(invocations)).toBe(false);
      expect(f.statuses.some((status) => status.state === 'success')).toBe(false);
      expect(JSON.stringify(result)).not.toContain(runsDir);
      expect(readFileSync(runsDir, 'utf8')).toBe('synthetic admission obstruction');
    } finally {
      if (existsSync(savedRuns)) {
        rmSync(runsDir, { force: true });
        renameSync(savedRuns, runsDir);
      }
    }
    expect(listPackReviewRuns(f.options).map((run) => run.id).sort()).toEqual(before);
    expect(listPackReviewFinalCapRefusals(f.options)).toHaveLength(0);
    expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.consumedRoundOrdinals).toEqual([1, 2]);
  });

  it('Issue #2916: scoped reconcile cannot spend the used delta budget on a later head', async () => {
    const f = finalCapDeltaBoundCase('linear', 'clean');
    delete (f.input as { deltaClaimOwned?: unknown }).deltaClaimOwned;
    const runsBefore = listPackReviewRuns(f.options).length;
    const result = await reconcileStalePackReviewRuns(f.input);
    const row = result.results.find((entry) => entry.headSha === f.g.h3);
    expect(row, JSON.stringify(result)).toMatchObject({
      settled: false, reason: 'final_cap_delta_findings_bound_reached',
      finalCapProgress: true,
    });
    expect(String(row?.nextAction)).toContain('architect diff check');
    expect(listPackReviewRuns(f.options)).toHaveLength(runsBefore);
    expect(f.statuses.some((status) => status.state === 'success')).toBe(false);
  });

  it.each(['initializePackReviewAuthority', 'reconcilePackReviewTier'] as const)(
    'Issue #2916: PR-led %s authority I/O failure restores the original store and reaches order C', async (caller) => {
      const f = finalCapDeltaBoundCase('linear', 'clean');
      const originalIds = listPackReviewRuns(f.options).map((run) => run.id).sort();
      const sends = vi.fn(async () => { throw new Error('replacement source forbidden'); });
      const post = vi.fn(async () => { throw new Error('replacement COMMENT forbidden'); });
      const input = {
        ...f.input, headSha: f.g.h3, fixtureCurrentPrHeadSha: f.g.h3, fixtureRepoSlug: repository,
        claimMode: 'acquire' as const, fixtureReviewStdout: cleanPayload(),
        fixturePostReviewHeadSha: f.g.h3, fixturePostReviewPrBody: f.input.fixturePrBody,
        fixtureBeforeGptSourceCommentCensus: sends,
        fixtureGithubReviewTransport: { ...f.input.fixtureGithubReviewTransport, postReview: post },
      };
      authorityReadFault.path = join(f.options.storeRoot, 'authority', 'pr-' + prNumber + '.json');
      authorityReadFault.caller = caller;
      authorityReadFault.reads = 0;
      try {
        const refused = await startPackReview(input);
        expect(refused, JSON.stringify(refused)).toMatchObject({
          ok: false, created: false, prNumber, headSha: f.g.h3,
          reason: 'final_cap_run_store_access_failed',
          refusalMeasurement: { state: 'recorded' },
          nextAction: expect.stringContaining('existing pack-review run store'),
        });
        expect(authorityReadFault.reads).toBe(1);
        expect(f.statuses.some((status) => status.state === 'success')).toBe(false);
        expect(listPackReviewRuns(f.options).map((run) => run.id).sort()).toEqual(originalIds);
        expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.consumedRoundOrdinals).toEqual([1, 2]);
      } finally { authorityReadFault.path = ''; authorityReadFault.caller = ''; }
      const occurrences = listPackReviewFinalCapRefusals(f.options);
      expect(occurrences).toHaveLength(1);
      expect(occurrences[0]).toMatchObject({ projectId: f.options.projectId, canonicalRepository: repository,
        prNumber, headSha: f.g.h3, reason: 'final_cap_run_store_access_failed' });
      const restored = await startPackReview(input);
      expect(restored, JSON.stringify(restored)).toMatchObject({
        reason: 'final_cap_delta_findings_bound_reached', finalCapProgress: true,
        nextAction: expect.stringContaining('architect diff check'),
      });
      expect(listPackReviewRuns(f.options).map((run) => run.id).sort()).toEqual(originalIds);
      expect(listPackReviewFinalCapRefusals(f.options)).toEqual(occurrences);
      expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.consumedRoundOrdinals).toEqual([1, 2]);
      expect(sends).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
      expect(f.statuses.some((status) => status.state === 'success')).toBe(false);
    },
  );

  it('Issue #2916: scoped stage-supersession authority read failure is measured and restores the same stage', async () => {
    const f = fixture();
    authenticateFinalCapOriginal(f);
    const first = await reconcileStalePackReviewRuns(f.input);
    expect(first.results).toContainEqual(expect.objectContaining({
      reason: 'final_cap_same_head_issue_resolution_settled', settled: true,
    }));
    const original = getPackReviewRun(f.run.id, f.options)!;
    expect(original.journalOutcome?.state).toBe('persisted');
    const beforeRuns = listPackReviewRuns(f.options).map((run) => run.id).sort();
    updatePackReviewRun(f.run.id, {
      deliveryOutcomes: {
        ...original.deliveryOutcomes,
        githubComment: {
          state: 'failed', recordedAtUtc: new Date().toISOString(),
          reason: 'synthetic historical delivery recovery',
          idempotencyKey: original.deliveryOutcomes.githubComment?.idempotencyKey ?? `github-comment:${f.run.id}`,
        },
      },
    }, f.options);
    const sends = vi.fn(async () => { throw new Error('stage read failure must not send a reviewer batch'); });
    const post = vi.fn(async () => { throw new Error('stage read failure must not post a COMMENT'); });
    const input = { ...f.input, fixtureBeforeGptSourceCommentCensus: sends,
      fixtureGithubReviewTransport: { ...f.input.fixtureGithubReviewTransport, postReview: post } };
    authorityReadFault.path = join(f.options.storeRoot, 'authority', `pr-${prNumber}.json`);
    authorityReadFault.caller = 'reconcileStalePackReviewRuns';
    authorityReadFault.operation = 'readPackReviewAuthority';
    authorityReadFault.skip = 0;
    authorityReadFault.reads = 0;
    try {
      const blocked = await reconcileStalePackReviewRuns(input);
      expect(blocked.results, JSON.stringify(blocked)).toContainEqual(expect.objectContaining({
        prNumber, headSha: reviewedHead, reason: 'final_cap_run_store_access_failed',
        refusalMeasurement: expect.objectContaining({ state: 'recorded' }),
        nextAction: expect.stringContaining('original authority document'),
      }));
      expect(authorityReadFault.reads).toBe(1);
    } finally {
      authorityReadFault.path = ''; authorityReadFault.caller = '';
      authorityReadFault.operation = ''; authorityReadFault.skip = 0;
    }
    expect(listPackReviewFinalCapRefusals(f.options)).toContainEqual(expect.objectContaining({
      projectId: f.options.projectId, canonicalRepository: repository, prNumber,
      headSha: reviewedHead, reason: 'final_cap_run_store_access_failed',
    }));
    const restored = await reconcileStalePackReviewRuns(input);
    expect(restored.results.some((row) => row.reason === 'final_cap_same_head_issue_resolution_settled')).toBe(true);
    expect(listPackReviewRuns(f.options).map((run) => run.id).sort()).toEqual(beforeRuns);
    expect(sends).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
    expect(f.statuses.some((status) => status.state === 'success')).toBe(true);
  });

  it('Issue #2916: PR-led final-cap resume census authority read failure is measured before claim or send', async () => {
    const f = finalCapDeltaBoundCase('linear', 'clean');
    const beforeRuns = listPackReviewRuns(f.options).map((run) => run.id).sort();
    const sends = vi.fn(async () => { throw new Error('resume census failure must not send sources'); });
    const post = vi.fn(async () => { throw new Error('resume census failure must not post COMMENT'); });
    const input = { ...f.input, headSha: f.g.h3, fixtureCurrentPrHeadSha: f.g.h3,
      fixtureRepoSlug: repository, claimMode: 'acquire' as const, surface: 'pack-gpt-review',
      fixtureReviewStdout: cleanPayload(), fixturePostReviewHeadSha: f.g.h3,
      fixturePostReviewPrBody: f.input.fixturePrBody,
      fixtureBeforeGptSourceCommentCensus: sends,
      fixtureGithubReviewTransport: { ...f.input.fixtureGithubReviewTransport, postReview: post } };
    authorityReadFault.path = join(f.options.storeRoot, 'authority', `pr-${prNumber}.json`);
    authorityReadFault.caller = 'startPackReviewBody';
    authorityReadFault.operation = 'readPackReviewAuthority';
    authorityReadFault.skip = 4;
    authorityReadFault.reads = 0;
    try {
      const blocked = await startPackReview(input);
      expect(blocked, JSON.stringify(blocked)).toMatchObject({
        ok: false, prNumber, headSha: f.g.h3, reason: 'final_cap_run_store_access_failed',
        refusalMeasurement: expect.objectContaining({ state: 'recorded' }),
        nextAction: expect.stringContaining('existing pack-review run store'),
      });
      expect(authorityReadFault.reads).toBe(5);
    } finally {
      authorityReadFault.path = ''; authorityReadFault.caller = '';
      authorityReadFault.operation = ''; authorityReadFault.skip = 0;
    }
    const occurrences = listPackReviewFinalCapRefusals(f.options);
    expect(occurrences).toHaveLength(1);
    expect(occurrences[0]).toMatchObject({ projectId: f.options.projectId,
      canonicalRepository: repository, prNumber, headSha: f.g.h3,
      reason: 'final_cap_run_store_access_failed' });
    expect(listPackReviewRuns(f.options).map((run) => run.id).sort()).toEqual(beforeRuns);
    const restored = await startPackReview(input);
    expect(restored, JSON.stringify(restored)).toMatchObject({
      reason: 'final_cap_delta_findings_bound_reached', finalCapProgress: true,
      nextAction: expect.stringContaining('architect diff check'),
    });
    expect(listPackReviewRuns(f.options).map((run) => run.id).sort()).toEqual(beforeRuns);
    expect(listPackReviewFinalCapRefusals(f.options)).toEqual(occurrences);
    expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.consumedRoundOrdinals).toEqual([1, 2]);
    expect(sends).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
    expect(f.statuses.some((status) => status.state === 'success')).toBe(false);
  });

  it.each([
    { entry: 'scoped', operation: 'readPackReviewAuthority', readback: false },
    { entry: 'pr-led', operation: 'readPackReviewAuthority', readback: false },
    { entry: 'scoped', operation: 'listPackReviewRuns', readback: true },
    { entry: 'pr-led', operation: 'listPackReviewRuns', readback: false },
  ] as const)(
    'Issue #2916: $entry delta $operation I/O refusal restores the same cycle (readback=$readback)', async ({ entry, operation, readback }) => {
      const f = finalCapDeltaBoundCase('linear', 'clean');
      const before = listPackReviewRuns(f.options);
      const runsBefore = before.map((run) => run.id).sort();
      const sourcesBefore = before.map((run) => [run.id, run.reviewRound?.sourceSlots]);
      const sends = vi.fn(async () => { throw new Error('replacement source forbidden'); });
      const post = vi.fn(async () => { throw new Error('replacement COMMENT forbidden'); });
      const input = {
        ...f.input, fixtureBeforeGptSourceCommentCensus: sends,
        fixtureGithubReviewTransport: { ...f.input.fixtureGithubReviewTransport, postReview: post },
      };
      const observe = async () => entry === 'scoped'
        ? (await reconcileStalePackReviewRuns(input)).results
        : [await startPackReview({ ...input, headSha: f.g.h3, fixtureRepoSlug: repository,
            claimMode: 'acquire', fixtureReviewStdout: cleanPayload(),
            fixturePostReviewHeadSha: f.g.h3, fixturePostReviewPrBody: input.fixturePrBody })];
      authorityReadFault.path = operation === 'readPackReviewAuthority'
        ? join(f.options.storeRoot, 'authority', 'pr-' + prNumber + '.json')
        : join(f.options.storeRoot, 'runs', f.run.id + '.json');
      authorityReadFault.caller = 'runFinalCapOrdinaryDelta';
      authorityReadFault.operation = operation;
      authorityReadFault.reads = 0;
      refusalReadbackFault.root = readback ? f.options.storeRoot : '';
      refusalReadbackFault.reads = 0;
      try {
        const refused = await observe();
        expect(refused, JSON.stringify(refused)).toContainEqual(expect.objectContaining({
          prNumber, headSha: f.g.h3, reason: 'final_cap_run_store_access_failed',
          settled: false, nextAction: expect.stringContaining('existing pack-review run store'),
          refusalMeasurement: readback ? expect.objectContaining({
            state: 'unconfirmed', measurementFailure: 'store_readback_failed',
            projectId: f.options.projectId, canonicalRepository: repository,
            prNumber, headSha: f.g.h3, reason: 'final_cap_run_store_access_failed',
          }) : expect.objectContaining({ state: 'recorded' }),
        }));
        expect(authorityReadFault.reads).toBe(1);
        expect(refusalReadbackFault.reads).toBe(readback ? 1 : 0);
        expect(f.statuses.some((status) => status.state === 'success')).toBe(false);
      } finally {
        authorityReadFault.path = ''; authorityReadFault.caller = ''; authorityReadFault.operation = '';
        refusalReadbackFault.root = '';
      }
      const occurrences = listPackReviewFinalCapRefusals(f.options);
      expect(occurrences).toHaveLength(1);
      expect(occurrences[0]).toMatchObject({ projectId: f.options.projectId, canonicalRepository: repository,
        prNumber, headSha: f.g.h3, reason: 'final_cap_run_store_access_failed' });
      expect(listPackReviewRuns(f.options).map((run) => run.id).sort()).toEqual(runsBefore);
      const restored = await observe();
      expect(restored, JSON.stringify(restored)).toContainEqual(expect.objectContaining({
        reason: 'final_cap_delta_findings_bound_reached', finalCapProgress: true,
        nextAction: expect.stringContaining('architect diff check'),
      }));
      expect(listPackReviewRuns(f.options).map((run) => run.id).sort()).toEqual(runsBefore);
      expect(listPackReviewRuns(f.options).map((run) => [run.id, run.reviewRound?.sourceSlots])).toEqual(sourcesBefore);
      expect(listPackReviewFinalCapRefusals(f.options)).toEqual(occurrences);
      expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.consumedRoundOrdinals).toEqual([1, 2]);
      expect(sends).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
      expect(f.statuses.some((status) => status.state === 'success')).toBe(false);
    },
  );

  it('Issue #2916: selected-project absence and conflicting scoped repository never attribute another PR; corrected base reaches order C', async () => {
    const f = finalCapDeltaBoundCase('linear', 'clean');
    const runs = listPackReviewRuns(f.options);
    const cardPath = join(process.env.XDG_CONFIG_HOME!, 'orchestrator-pack', 'projects', 'orchestrator-pack.json');
    const card = readFileSync(cardPath);
    delete process.env.OPK_PROJECT_ID;
    const startReview = vi.fn(async (request: Parameters<typeof startPackReview>[0]) => startPackReview({
      ...f.input, ...request, sourceRepoRoot: f.g.checkout, headSha: f.g.h3,
      fixtureRepoSlug: repository, claimMode: 'acquire', fixtureReviewStdout: cleanPayload(),
      fixturePostReviewHeadSha: f.g.h3, fixturePostReviewPrBody: f.input.fixturePrBody,
    }));
    const runCommand = () => runPackGptReviewCommand({ prNumber, projectId: f.options.projectId }, {
      env: { ...process.env, OPK_PROJECT_ID: undefined }, stderr: { write: () => undefined }, startReview,
    });
    rmSync(cardPath);
    try {
      const missing = await runCommand();
      expect(missing.result).toMatchObject({ ok: false, outcome: 'review_target_unavailable', prNumber,
        reason: expect.stringContaining('project card not found') });
      expect(missing.result).not.toHaveProperty('headSha');
      expect(missing.result).not.toHaveProperty('refusalMeasurement');
      expect(startReview).not.toHaveBeenCalled();
      expect(listPackReviewFinalCapRefusals(f.options)).toEqual([]);
    } finally { writeFileSync(cardPath, card); }
    const corrected = await runCommand();
    expect(corrected.result, JSON.stringify(corrected)).toMatchObject({
      reason: 'final_cap_delta_findings_bound_reached', finalCapProgress: true,
      nextAction: expect.stringContaining('architect diff check'),
    });
    const cli = { ...f.options, targetProjectId: f.options.projectId, sourceRepoRoot: f.g.checkout,
      repoSlug: repository, prNumber, immediate: true, baseRef: 'origin/not-selected' };
    await expect(resolvePackReviewReconcileCliTarget({ ...cli, repoSlug: 'synthetic/wrong' }))
      .rejects.toThrow(new RegExp('does not match selected target.*requested PR #' + prNumber));
    expect(listPackReviewFinalCapRefusals(f.options)).toEqual([]);
    const invalidBase = await resolvePackReviewReconcileCliTarget({ ...cli });
    expect(invalidBase).toMatchObject({ refusal: { prNumber, settled: false,
      reason: 'final_cap_delta_project_issue_base_unverified',
      refusalMeasurement: { state: 'recorded' }, nextAction: expect.stringContaining('origin/main') } });
    if (!('refusal' in invalidBase)) throw new Error('expected base refusal');
    expect(invalidBase.refusal).not.toHaveProperty('headSha');
    const occurrences = listPackReviewFinalCapRefusals(f.options);
    expect(occurrences).toHaveLength(1);
    expect(occurrences[0]).toMatchObject({ projectId: f.options.projectId, canonicalRepository: repository,
      prNumber, reason: 'final_cap_delta_project_issue_base_unverified' });
    expect(occurrences[0]).not.toHaveProperty('headSha');
    const binding = await resolvePackReviewReconcileCliTarget({ ...cli, baseRef: 'origin/main' });
    if (!('target' in binding)) throw new Error('corrected scoped binding refused');
    const restored = await reconcileStalePackReviewRuns({ ...f.input, ...binding.target });
    expect(restored.results, JSON.stringify(restored)).toContainEqual(expect.objectContaining({
      reason: 'final_cap_delta_findings_bound_reached', finalCapProgress: true,
      nextAction: expect.stringContaining('architect diff check'),
    }));
    expect(listPackReviewFinalCapRefusals(f.options)).toEqual(occurrences);
    expect(listPackReviewRuns(f.options).map((run) => [run.id, run.reviewRound?.sourceSlots]))
      .toEqual(runs.map((run) => [run.id, run.reviewRound?.sourceSlots]));
    expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.consumedRoundOrdinals).toEqual([1, 2]);
    expect(f.statuses.some((status) => status.state === 'success')).toBe(false);
  });

  it('Issue #2916: PR-led null settlement after loss of authority records the actual PR and resumes order C after restoration', async () => {
    const f = finalCapDeltaBoundCase('linear', 'clean');
    const runs = listPackReviewRuns(f.options);
    const prior = readPackReviewAuthority(prNumber, f.options)!;
    const observed = observePackReviewHead({ prNumber, expectedTransitionSeq: prior.transitionSeq,
      headSha: f.g.h3, options: f.options });
    const authorityPath = join(f.options.storeRoot, 'authority', 'pr-' + prNumber + '.json');
    const bytes = readFileSync(authorityPath);
    const input = { ...f.input, headSha: f.g.h3, fixtureRepoSlug: repository,
      claimMode: 'preacquired' as const, fixtureReviewStdout: cleanPayload(),
      fixturePostReviewHeadSha: f.g.h3, fixturePostReviewPrBody: f.input.fixturePrBody };
    concurrentAuthority.path = authorityPath;
    concurrentAuthority.replacement = undefined;
    concurrentAuthority.hits = 0;
    try {
      const refused = await startPackReview(input);
      expect(refused, JSON.stringify(refused)).toMatchObject({ ok: false, settled: false,
        prNumber, headSha: f.g.h3, reason: 'final_cap_settlement_unverified',
        refusalMeasurement: { state: 'recorded' },
        nextAction: expect.stringContaining('existing pack-review run store') });
      expect(concurrentAuthority.hits).toBe(1);
      expect(existsSync(authorityPath)).toBe(false);
      expect(f.statuses.some((status) => status.state === 'success')).toBe(false);
    } finally { concurrentAuthority.path = ''; writeFileSync(authorityPath, bytes); }
    const occurrences = listPackReviewFinalCapRefusals(f.options);
    expect(occurrences).toHaveLength(1);
    expect(occurrences[0]).toMatchObject({ projectId: f.options.projectId, canonicalRepository: repository,
      prNumber, headSha: f.g.h3, reason: 'final_cap_settlement_unverified' });
    expect(readPackReviewAuthority(prNumber, f.options)).toEqual(observed);
    const resumed = await startPackReview(input);
    expect(resumed, JSON.stringify(resumed)).toMatchObject({
      reason: 'final_cap_delta_findings_bound_reached', finalCapProgress: true });
    expect(listPackReviewFinalCapRefusals(f.options)).toEqual(occurrences);
    expect(listPackReviewRuns(f.options).map((run) => [run.id, run.reviewRound?.sourceSlots]))
      .toEqual(runs.map((run) => [run.id, run.reviewRound?.sourceSlots]));
    expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.consumedRoundOrdinals).toEqual([1, 2]);
    expect(f.statuses.some((status) => status.state === 'success')).toBe(false);
  });

  it('Issue #2916: missing original findings refusal is measured on the live head and restoration reaches order C', async () => {
    const f = finalCapDeltaBoundCase('linear', 'clean');
    const before = listPackReviewRuns(f.options).map((run) => run.id).sort();
    const originalPath = join(f.options.storeRoot, 'runs', f.run.id + '.json');
    const saved = readFileSync(originalPath);
    rmSync(originalPath);
    try {
      const refused = await reconcileStalePackReviewRuns(f.input);
      expect(refused.results, JSON.stringify(refused)).toContainEqual(expect.objectContaining({
        prNumber, headSha: f.g.h3, settled: false,
        reason: 'final_cap_settlement_prior_findings_missing',
        refusalMeasurement: expect.objectContaining({ state: 'recorded' }),
        nextAction: expect.stringContaining('Restore the original capped findings run'),
      }));
      const reopened = listPackReviewFinalCapRefusals(f.options);
      expect(reopened).toHaveLength(1);
      expect(reopened[0]).toMatchObject({
        projectId: f.options.projectId, canonicalRepository: repository, prNumber, headSha: f.g.h3,
        reason: 'final_cap_settlement_prior_findings_missing',
      });
      expect(f.claim).not.toHaveBeenCalled();
      expect(f.statuses.some((status) => status.state === 'success')).toBe(false);
    } finally {
      // Execute the returned restoration action with the original immutable
      // bytes, not a new run or a replacement reviewer.
      writeFileSync(originalPath, saved);
    }
    const resumed = await reconcileStalePackReviewRuns(f.input);
    expect(resumed.results, JSON.stringify(resumed)).toContainEqual(expect.objectContaining({
      reason: 'final_cap_delta_findings_bound_reached', finalCapProgress: true,
      nextAction: expect.stringContaining('architect diff check'),
    }));
    expect(listPackReviewRuns(f.options).map((run) => run.id).sort()).toEqual(before);
    expect(listPackReviewFinalCapRefusals(f.options)).toHaveLength(1);
    expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.consumedRoundOrdinals).toEqual([1, 2]);
    expect(f.claim).not.toHaveBeenCalled();
    expect(f.statuses.some((status) => status.state === 'success')).toBe(false);
  });

  it.each([
    { kind: 'missing-issue', reason: 'final_cap_settlement_issue_unresolved', correction: 'bind exactly one Issue', headKnown: true },
    { kind: 'ambiguous-issue', reason: 'final_cap_settlement_issue_unresolved', correction: 'bind exactly one Issue', headKnown: true },
    { kind: 'stale-head', reason: 'final_cap_settlement_head_changed', correction: 'remove the stale requested --head-sha', headKnown: true },
    { kind: 'malformed-head', reason: 'final_cap_settlement_head_not_observed', correction: 'Restore the live GitHub PR head read', headKnown: false },
    { kind: 'closed-pr', reason: 'final_cap_review_binding_unverified', correction: 'Only an open unmerged PR', headKnown: true },
    { kind: 'post-claim-issue', reason: 'final_cap_review_binding_unverified', correction: 'Restore the unique original PR/Issue binding', headKnown: true },
    { kind: 'snapshot-path', reason: 'final_cap_review_binding_unverified', correction: 'OPK_BOUND_ISSUE_SNAPSHOT_PATH', headKnown: true },
  ] as const)('Issue #2916: PR-led $kind refusal is measured and its correction reaches order C', async ({
    kind, reason, correction, headKnown,
  }) => {
    const f = finalCapDeltaBoundCase('linear', 'clean');
    const before = listPackReviewRuns(f.options).map((run) => run.id).sort();
    const sends = vi.fn(async () => { throw new Error('replacement source forbidden'); });
    const post = vi.fn(async () => { throw new Error('replacement COMMENT forbidden'); });
    const runInput = {
      ...f.input, headSha: f.g.h3, fixtureCurrentPrHeadSha: f.g.h3, fixtureRepoSlug: repository,
      claimMode: 'acquire' as const, fixtureReviewStdout: cleanPayload(),
      fixturePostReviewHeadSha: f.g.h3, fixturePostReviewPrBody: f.input.fixturePrBody,
      fixtureBeforeGptSourceCommentCensus: sends,
      fixtureGithubReviewTransport: { ...f.input.fixtureGithubReviewTransport, postReview: post },
    };
    const defect = kind === 'missing-issue' ? { fixturePrBody: 'Synthetic unbound PR', fixtureIssueNumber: undefined }
      : kind === 'ambiguous-issue' ? { fixturePrBody: `Closes #${issueNumber}\nCloses #${issueNumber + 1}`, fixtureIssueNumber: undefined }
      : kind === 'stale-head' ? { headSha: f.g.h2 }
      : kind === 'malformed-head' ? { fixtureCurrentPrHeadSha: 'not-a-sha' }
      : kind === 'post-claim-issue' ? { fixturePrBodyAfterClaim: 'Synthetic missing binding after claim' }
      : kind === 'closed-pr' ? { fixturePrState: 'CLOSED' } : {};
    const oldSnapshotPath = process.env.OPK_BOUND_ISSUE_SNAPSHOT_PATH;
    let refused: Awaited<ReturnType<typeof startPackReview>>;
    try {
      if (kind === 'snapshot-path') process.env.OPK_BOUND_ISSUE_SNAPSHOT_PATH = join(f.options.storeRoot, 'wrong-snapshot.md');
      refused = await startPackReview({ ...runInput, ...defect });
    } finally {
      if (oldSnapshotPath === undefined) delete process.env.OPK_BOUND_ISSUE_SNAPSHOT_PATH;
      else process.env.OPK_BOUND_ISSUE_SNAPSHOT_PATH = oldSnapshotPath;
    }
    expect(refused, JSON.stringify(refused)).toMatchObject({
      ok: false, created: false, prNumber, reason,
      nextAction: expect.stringContaining(correction),
      refusalMeasurement: { state: 'recorded' },
    });
    if (headKnown) expect(refused.headSha).toBe(f.g.h3);
    else expect(refused).not.toHaveProperty('headSha');
    const records = listPackReviewFinalCapRefusals(f.options);
    expect(records).toHaveLength(1);
    expect(records[0]).toMatchObject({ projectId: f.options.projectId,
      canonicalRepository: repository, prNumber, reason });
    if (headKnown) expect(records[0]?.headSha).toBe(f.g.h3);
    else expect(records[0]).not.toHaveProperty('headSha');
    // Follow the concrete correction, not an unchanged start/reconcile loop.
    // Closed PR coverage models an operator-authorized reopen, never a
    // reviewer-owned mutation. All other corrections restore live binding.
    const resumed = await startPackReview(runInput);
    expect(resumed, JSON.stringify(resumed)).toMatchObject({
      reason: 'final_cap_delta_findings_bound_reached', finalCapProgress: true,
      nextAction: expect.stringContaining('architect diff check'),
    });
    expect(listPackReviewFinalCapRefusals(f.options)).toEqual(records);
    expect(listPackReviewRuns(f.options).map((run) => run.id).sort()).toEqual(before);
    expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.consumedRoundOrdinals).toEqual([1, 2]);
    expect(sends).not.toHaveBeenCalled();
    expect(post).not.toHaveBeenCalled();
    expect(f.statuses.some((status) => status.state === 'success')).toBe(false);
  });

  it.each([
    { entry: 'pr-led', reason: 'unresolved' },
    { entry: 'pr-led', reason: 'ambiguous' },
    { entry: 'scoped', reason: 'unresolved' },
    { entry: 'scoped', reason: 'ambiguous' },
  ] as const)(
    'Issue #2916: $entry legacy repository identity $reason restores the original checkout without allocating a reviewer',
    async ({ entry, reason }) => {
      const f = finalCapDeltaBoundCase('linear', 'clean');
      // A historical pre-invocation v1 row may lack a canonical repository.
      // Its actual source checkout, not the current caller, resolves identity.
      const legacyRoot = join(f.options.storeRoot, 'legacy-checkout');
      const historical = createPackReviewRun({ ...f.options, prNumber, headSha: f.g.h3,
        sourceRepoRoot: legacyRoot, trustedPackRoot: process.cwd(),
        now: new Date('2026-10-01T00:00:00Z') }).run;
      setPackReviewRunTerminal(historical.id, 'failed', {
        failureReason: 'synthetic_pre_invocation_failure',
      }, f.options);
      expect(getPackReviewRun(historical.id, f.options)?.canonicalRepository).toBeUndefined();
      const before = listPackReviewRuns(f.options).map((run) => run.id).sort();
      const sends = vi.fn(async () => { throw new Error('replacement source forbidden'); });
      const post = vi.fn(async () => { throw new Error('replacement COMMENT forbidden'); });
      let checkoutRestored = false;
      const resolveIdentity = vi.fn(async (root: string) => {
        if (root === legacyRoot && !checkoutRestored) {
          if (reason === 'unresolved') throw new Error('synthetic checkout unavailable');
          return 'not a canonical repository';
        }
        return repository;
      });
      const input = {
        ...f.input, headSha: f.g.h3, fixtureRepoSlug: repository,
        claimMode: 'acquire' as const, fixtureReviewStdout: cleanPayload(),
        fixtureResolveRepositorySlug: resolveIdentity,
        fixturePostReviewHeadSha: f.g.h3, fixturePostReviewPrBody: f.input.fixturePrBody,
        fixtureBeforeGptSourceCommentCensus: sends,
        fixtureGithubReviewTransport: { ...f.input.fixtureGithubReviewTransport, postReview: post },
      };
      const execute = async () => entry === 'pr-led'
        ? [await startPackReview(input)]
        : (await reconcileStalePackReviewRuns({ ...input, resolveRepositorySlug: resolveIdentity })).results;
      const refusal = await execute();
      expect(refusal, JSON.stringify(refusal)).toContainEqual(expect.objectContaining({
        prNumber, headSha: f.g.h3, runId: historical.id,
        reason: 'repository_identity_' + reason,
        refusalMeasurement: expect.objectContaining({ state: 'recorded' }),
        nextAction: expect.stringContaining('Restore the original legacy run checkout'),
      }));
      const occurrences = listPackReviewFinalCapRefusals(f.options);
      expect(occurrences).toHaveLength(1);
      expect(occurrences[0]).toMatchObject({ projectId: f.options.projectId,
        canonicalRepository: repository, prNumber, headSha: f.g.h3, reason: 'repository_identity_' + reason });
      expect(resolveIdentity).toHaveBeenCalledWith(legacyRoot);
      checkoutRestored = true;
      const resumed = await execute();
      expect(resumed, JSON.stringify(resumed)).toContainEqual(expect.objectContaining({
        reason: 'final_cap_delta_findings_bound_reached', finalCapProgress: true,
        nextAction: expect.stringContaining('architect diff check'),
      }));
      expect(listPackReviewFinalCapRefusals(f.options)).toEqual(occurrences);
      expect(listPackReviewRuns(f.options).map((run) => run.id).sort()).toEqual(before);
      expect(getPackReviewRun(historical.id, f.options)?.canonicalRepository).toBeUndefined();
      expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.consumedRoundOrdinals).toEqual([1, 2]);
      expect(sends).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
      expect(f.statuses.some((status) => status.state === 'success')).toBe(false);
    },
  );

  it.each(['scoped', 'pr-led'] as const)(
    'Issue #2916: %s repairs stale green before order C without another batch or COMMENT', async (entry) => {
      const f = finalCapDeltaBoundCase('linear', 'clean');
      const before = listPackReviewRuns(f.options).map((run) => run.id).sort();
      const sends = vi.fn(async () => { throw new Error('replacement source forbidden'); });
      const post = vi.fn(async () => { throw new Error('replacement COMMENT forbidden'); });
      let state = 'success';
      let writes = 0;
      let restored = false;
      const input = { ...f.input, headSha: f.g.h3, fixtureRepoSlug: repository,
        claimMode: 'acquire' as const, fixtureReviewStdout: cleanPayload(),
        fixturePostReviewHeadSha: f.g.h3, fixturePostReviewPrBody: f.input.fixturePrBody,
        fixtureBeforeGptSourceCommentCensus: sends,
        fixtureGithubReviewTransport: { ...f.input.fixtureGithubReviewTransport, postReview: post },
        fixtureRequiredStatusReader: async () => state,
        fixtureRequiredStatusWriter: async (request: { state: string; context: string }) => {
          writes++;
          if (!restored) throw new Error('synthetic required-status write unavailable');
          state = request.state;
          f.statuses.push(request);
        },
      };
      const execute = async () => entry === 'pr-led' ? [await startPackReview(input)]
        : (await reconcileStalePackReviewRuns(input)).results;
      const failure = await execute();
      expect(failure, JSON.stringify(failure)).toContainEqual(expect.objectContaining({
        prNumber, headSha: f.g.h3, reason: 'status_not_published',
        refusalMeasurement: expect.objectContaining({ state: 'recorded' }),
        nextAction: expect.stringContaining('confirm non-success on the exact live PR head'),
      }));
      expect(failure.some((row) => row.statusPublished === true || row.settled === true)).toBe(false);
      expect(writes).toBe(1);
      const occurrences = listPackReviewFinalCapRefusals(f.options);
      expect(occurrences).toHaveLength(1);
      expect(occurrences[0]).toMatchObject({ projectId: f.options.projectId,
        canonicalRepository: repository, prNumber, headSha: f.g.h3, reason: 'status_not_published' });
      restored = true;
      const resumed = await execute();
      expect(resumed, JSON.stringify(resumed)).toContainEqual(expect.objectContaining({
        reason: 'final_cap_delta_findings_bound_reached', finalCapProgress: true,
        nextAction: expect.stringContaining('architect diff check'),
      }));
      expect(state).toBe('failure');
      expect(writes).toBe(2);
      expect(sends).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
      expect(listPackReviewRuns(f.options).map((run) => run.id).sort()).toEqual(before);
      expect(listPackReviewFinalCapRefusals(f.options)).toEqual(occurrences);
      expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.consumedRoundOrdinals).toEqual([1, 2]);
      expect(f.statuses.some((row) => row.state === 'success')).toBe(false);
    },
  );

  it('Issue #2916: later non-equivalent head after a clean delta goes to order C without a new claim', async () => {
    const f = finalCapDeltaBoundCase('linear', 'clean');
    const runsBefore = listPackReviewRuns(f.options).length;
    const result = await reconcileStalePackReviewRuns(f.input);
    expect(result.results).toContainEqual(expect.objectContaining({
      settled: false, reason: 'final_cap_delta_findings_bound_reached',
      nextAction: expect.stringContaining('architect diff check'),
    }));
    expect(f.claim).not.toHaveBeenCalled();
    expect(listPackReviewRuns(f.options)).toHaveLength(runsBefore);
    expect(f.statuses.some((status) => status.state === 'success')).toBe(false);
  });

  it('Issue #2897: a pure selected-base merge after a settled clean delta carries the clean settlement without a new review', async () => {
    const f = finalCapDeltaBoundCase('pure-merge', 'clean');
    const runsBefore = listPackReviewRuns(f.options).length;
    const result = await reconcileStalePackReviewRuns(f.input);
    const row = result.results.find((entry) => entry.headSha === f.g.h3);
    expect(row, JSON.stringify(result)).toBeDefined();
    expect(row).toMatchObject({ settled: true, reason: 'final_cap_descendant_settled' });
    expect(f.claim).not.toHaveBeenCalled();
    expect(listPackReviewRuns(f.options)).toHaveLength(runsBefore);
  });

  it('Issue #2897: a legacy ancestry-only success receipt on a changed fix head is not clean-review proof', async () => {
    const f = finalCapDeltaBoundCase('linear', 'clean');
    for (const run of listPackReviewRuns(f.options)) {
      if (run.finalCapDelta) rmSync(join(f.options.storeRoot, 'runs', `${run.id}.json`), { force: true });
    }
    const file = join(f.options.storeRoot, 'authority', `pr-${prNumber}.json`);
    const doc = JSON.parse(readFileSync(file, 'utf8'));
    doc.publication = {
      headSha: f.g.h3, terminalRunId: f.run.id, status: 'succeeded',
      publicationDigest: 'a'.repeat(64), recordedAtUtc: new Date().toISOString(),
    };
    writeFileSync(file, JSON.stringify(doc));
    const result = await reconcileStalePackReviewRuns(f.input);
    const row = result.results.find((entry) => entry.headSha === f.g.h3);
    expect(row?.reason).not.toBe('final_cap_settled_head_reused');
    expect(row?.reason).not.toBe('final_cap_descendant_settled');
    expect(row?.settled).not.toBe(true);
  });

  it('Issue #2897: a head that is not a descendant of the settled head still refuses with the frontier error', async () => {
    const f = finalCapDeltaBoundCase('linear', 'clean');
    const g = f.g;
    const git = (...args: string[]) => {
      const out = runProcessSync({ command: 'git', args, cwd: g.checkout, inheritParentEnv: true });
      if (!out.ok) throw new Error(args.join(' ') + ': ' + out.stderr);
      return out.stdout.trim();
    };
    git('checkout', '-q', '--detach', g.h1);
    writeFileSync(join(g.checkout, 'diverged.txt'), 'diverged\n');
    git('add', 'diverged.txt');
    git('-c', 'user.name=Synthetic', '-c', 'user.email=fixture@example.test', 'commit', '-q', '-m', 'divergent head');
    f.input.fixtureCurrentPrHeadSha = git('rev-parse', 'HEAD');
    const result = await reconcileStalePackReviewRuns(f.input);
    expect(JSON.stringify(result)).not.toContain('"settled":true');
    expect(f.claim).not.toHaveBeenCalledWith(expect.anything());
  });

  it('PR 2852: a pure selected-base merge after a findings delta keeps the zero-call route', async () => {
    const f = finalCapDeltaBoundCase('pure-merge', 'findings');
    const runsBefore = listPackReviewRuns(f.options).length;
    const result = await reconcileStalePackReviewRuns(f.input);
    expect(result.results, JSON.stringify(result)).toContainEqual(expect.objectContaining({
      headSha: f.g.h3, settled: false,
      reason: 'final_cap_pure_merge_original_findings_still_unresolved',
    }));
    expect(f.claim).not.toHaveBeenCalled();
    expect(listPackReviewRuns(f.options)).toHaveLength(runsBefore);
  });

  it.each(['normal', 'initial-read', 'post-delivery-read'] as const)(
    'incident 1732 / Issue #2916: reused final-cap journal delivery (%s)', async (mode) => {
    const f = unchangedDescendantFixture();
    const delta = completeFinalCapDelta(f, HEAD, revisedBody, undefined, undefined, 'clean', false);
    const runCount = listPackReviewRuns(f.options).length;
    const reviews: GithubReviewSummary[] = [f.transports.review];
    const posted: string[] = [];
    f.input.fixtureGithubReviewTransport = {
      resolveActorLogin: async () => 'chetwerikoff',
      listReviews: async () => [...reviews],
      postReview: async ({ body, commitId }) => {
        const id = 28370001 + posted.length;
        const url = `https://github.com/${repository}/pull/${prNumber}#pullrequestreview-${id}`;
        posted.push(body);
        reviews.push({ id, state: 'COMMENTED', userLogin: 'chetwerikoff',
          submittedAt: new Date().toISOString(), commitId, body, url });
        return { id, url };
      },
      dismissReview: async () => { throw new Error('offline review dismissal forbidden'); },
    };
    const actual = await vi.importActual<typeof import('./kernel/subprocess.ts')>('./kernel/subprocess.ts');
    vi.mocked(runProcess).mockImplementation(async (request) => {
      const args = request.args ?? [];
      return request.command === 'git' && args[0] === 'merge-base' && args[1] === '--is-ancestor'
          && args[2] === reviewedHead && args[3] === HEAD
        ? { ok: true, outcome: 'exit', exitCode: 0, signal: null, stdout: '', stderr: '',
            timedOut: false, cancelled: false, durationMs: 1 }
        : actual.runProcess(request);
    });
    const request = { ...f.input, headSha: HEAD, fixtureCurrentPrHeadSha: HEAD,
      fixtureReviewCompareStatus: 'ahead', claimMode: 'acquire' as const,
      fixtureRepoSlug: repository, fixturePostReviewHeadSha: HEAD,
      fixturePostReviewPrBody: 'Closes #' + issueNumber };
    const invocations = join(f.options.storeRoot, 'journal-reuse-invocations.jsonl');
    process.env.PACK_REVIEW_RUNNER_INVOCATION_LOG = invocations;
    try {
      if (mode !== 'normal') {
        journalReadFault.path = join(f.options.storeRoot, 'runs', delta.id + '.json');
        journalReadFault.skip = mode === 'post-delivery-read' ? 1 : 0;
        journalReadFault.hits = 0;
        journalReadFault.failures = 0;
        refusalReadbackFault.root = mode === 'post-delivery-read' ? f.options.storeRoot : '';
        refusalReadbackFault.reads = 0;
        let refused: Awaited<ReturnType<typeof startPackReview>>;
        try {
          refused = await startPackReview(request);
          const reason = mode === 'post-delivery-read'
            ? 'final_cap_delta_journal_delivery_requires_reconcile' : 'final_cap_run_store_access_failed';
          expect(refused, JSON.stringify(refused)).toMatchObject({
            ok: false, settled: false, prNumber, headSha: HEAD, reason,
            nextAction: expect.stringContaining('existing pack-review run store'),
            refusalMeasurement: mode === 'post-delivery-read' ? {
              state: 'unconfirmed', measurementFailure: 'store_readback_failed',
              projectId: f.options.projectId, canonicalRepository: repository, prNumber,
              headSha: HEAD, reason,
            } : { state: 'recorded' },
          });
          expect(journalReadFault.failures).toBe(1);
          expect(refusalReadbackFault.reads).toBe(mode === 'post-delivery-read' ? 1 : 0);
          expect(posted).toHaveLength(mode === 'post-delivery-read' ? 1 : 0);
          expect(f.statuses.some((status) => status.state === 'success')).toBe(false);
        } finally { journalReadFault.path = ''; refusalReadbackFault.root = ''; }
        const occurrences = listPackReviewFinalCapRefusals(f.options);
        expect(occurrences).toHaveLength(1);
        expect(occurrences[0]).toMatchObject({ projectId: f.options.projectId, canonicalRepository: repository,
          prNumber, headSha: HEAD, reason: mode === 'post-delivery-read'
            ? 'final_cap_delta_journal_delivery_requires_reconcile' : 'final_cap_run_store_access_failed' });
        expect(listPackReviewRuns(f.options)).toHaveLength(runCount);
        expect(getPackReviewRun(delta.id, f.options)?.reviewRound?.sourceSlots)
          .toEqual(delta.reviewRound?.sourceSlots);
        const restored = await startPackReview(request);
        expect(restored, JSON.stringify(restored)).toMatchObject({ ok: true, created: false, reused: true });
        expect(listPackReviewFinalCapRefusals(f.options)).toEqual(occurrences);
      } else {
        await startPackReview(request);
      }
    } finally { vi.mocked(runProcess).mockImplementation(actual.runProcess); }
    expect(existsSync(invocations)).toBe(false);
    expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.consumedRoundOrdinals).toEqual([1, 2]);
    expect(listPackReviewRuns(f.options)).toHaveLength(runCount);
    expect(getPackReviewRun(delta.id, f.options)?.reviewRound?.sourceSlots)
      .toEqual(delta.reviewRound?.sourceSlots);
    expect(getPackReviewRun(delta.id, f.options)?.deliveryOutcomes.githubComment?.state)
      .toBe('succeeded');
    expect(posted).toHaveLength(1);
    expect(posted[0]).toContain(`Mode: required final-cap delta review \`${reviewedHead}..${HEAD}\``);
    expect(posted[0]).not.toContain('supplemental advisory');
  });

  it('Issue #2451: head moving during final-cap success cannot produce a settled receipt', async () => {
    const f = fixture();
    let currentHead = reviewedHead;
    Object.assign(f.input, {
      fixtureReadCurrentPrHead: async () => currentHead,
      fixtureRequiredStatusWriter: async (request: { state: string; context: string }) => {
        f.statuses.push(request);
        currentHead = HEAD;
      },
    });
    const first = await reconcileStalePackReviewRuns(f.input);
    expect(first.results).toContainEqual(expect.objectContaining({
      settled: false, reason: 'status_not_published',
      detail: 'final_cap_head_or_authority_changed_during_status',
    }));
    expect(readPackReviewAuthority(prNumber, f.options)?.publication?.status).not.toBe('succeeded');
    expect(f.statuses).toHaveLength(1);
  });

  it.each(['unavailable', 'malformed', 'readback-failure'] as const)(
    'Issue #2916: %s live head refusal records or truthfully reports the requested PR and restores the reused delta', async (mode) => {
      const f = unchangedDescendantFixture();
      const delta = completeFinalCapDelta(f, HEAD, revisedBody);
      f.input.fixtureCurrentPrHeadSha = HEAD;
      f.input.fixtureReviewCompareStatus = 'ahead';
      const originalIds = listPackReviewRuns(f.options).map((run) => run.id).sort();
      const sends = vi.fn(async () => { throw new Error('replacement source forbidden'); });
      const readbackFails = mode === 'readback-failure';
      refusalReadbackFault.root = readbackFails ? f.options.storeRoot : '';
      refusalReadbackFault.reads = 0;
      const blocked = await reconcileStalePackReviewRuns({
        ...f.input, fixtureBeforeGptSourceCommentCensus: sends,
        fixtureReadCurrentPrHead: async () => {
          if (mode === 'unavailable') throw new Error('synthetic head read outage');
          return 'not-a-sha';
        },
      }).finally(() => { refusalReadbackFault.root = ''; });
      const refused = blocked.results.find((row) => row.reason === 'final_cap_settlement_head_not_observed');
      expect(refused, JSON.stringify(blocked)).toMatchObject({
        prNumber, settled: false,
        nextAction: expect.stringContaining(readbackFails
          ? 'existing pack-review run store' : 'Restore the live GitHub PR head read'),
        refusalMeasurement: readbackFails ? {
          state: 'unconfirmed', measurementFailure: 'store_readback_failed',
          projectId: f.options.projectId, canonicalRepository: repository, prNumber,
          reason: 'final_cap_settlement_head_not_observed',
        } : { state: 'recorded' },
      });
      expect(refusalReadbackFault.reads).toBe(readbackFails ? 1 : 0);
      expect(blocked.results.filter((row) => row.refusalMeasurement)).toHaveLength(1);
      if (readbackFails) {
        expect(refused?.refusalMeasurement).not.toHaveProperty('headSha');
        expect(refused?.refusalMeasurement).not.toHaveProperty('occurrence');
      }
      expect(refused).not.toHaveProperty('headSha');
      const reopened = listPackReviewFinalCapRefusals(f.options);
      expect(reopened).toHaveLength(1);
      expect(reopened[0]).toMatchObject({
        projectId: f.options.projectId, canonicalRepository: repository, prNumber,
        reason: 'final_cap_settlement_head_not_observed',
      });
      expect(reopened[0]).not.toHaveProperty('headSha');
      expect(f.statuses.some((row) => row.state === 'success')).toBe(false);
      const restored = await reconcileStalePackReviewRuns({
        ...f.input, fixtureBeforeGptSourceCommentCensus: sends,
        fixtureReadCurrentPrHead: async () => HEAD,
      });
      expect(restored.results, JSON.stringify(restored)).toContainEqual(expect.objectContaining({
        reason: 'final_cap_descendant_settled', statusPublished: true, publicationHeadSha: HEAD,
      }));
      expect(sends).not.toHaveBeenCalled();
      expect(listPackReviewRuns(f.options).map((run) => run.id).sort()).toEqual(originalIds);
      expect(getPackReviewRun(delta.id, f.options)?.reviewRound?.sourceSlots).toEqual(delta.reviewRound?.sourceSlots);
      expect(listPackReviewFinalCapRefusals(f.options)).toEqual(reopened);
      expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.consumedRoundOrdinals).toEqual([1, 2]);
    },
  );

  it('Issue #2451: strict descendant retries failed publication without a second settlement', async () => {
    const f = unchangedDescendantFixture();
    // Ancestry alone is not enough: this is the persisted, authenticated
    // ordinary delta result from the real protected run store.
    completeFinalCapDelta(f, HEAD, revisedBody);
    f.input.fixtureCurrentPrHeadSha = HEAD;
    f.input.fixtureReviewCompareStatus = 'ahead';
    f.input.fixtureRequiredStatusWriter = async () => { throw new Error('offline descendant status failure'); };
    const first = await reconcileStalePackReviewRuns(f.input);
    expect(first.results).toContainEqual(expect.objectContaining({
      settled: false, reason: 'status_not_published',
      detail: expect.stringContaining('offline descendant status failure'),
      refusalMeasurement: expect.objectContaining({ state: 'recorded' }),
    }));
    const originalRuns = listPackReviewRuns(f.options);
    const refusals = listPackReviewFinalCapRefusals(f.options);
    expect(refusals).toContainEqual(expect.objectContaining({
      projectId: f.options.projectId, canonicalRepository: repository, prNumber,
      headSha: HEAD, reason: 'status_not_published',
    }));
    const before = readPackReviewAuthority(prNumber, f.options);
    expect(before?.cycle).toMatchObject({ state: 'closed', reviewStageComplete: true, consumedRoundOrdinals: [1, 2] });
    f.input.fixtureRequiredStatusWriter = async (request) => { f.statuses.push(request); };
    const retried = await reconcileStalePackReviewRuns(f.input);
    expect(retried.results).toContainEqual(expect.objectContaining({
      settled: true, statusPublished: true, publicationHeadSha: HEAD,
      reason: 'final_cap_descendant_settled',
    }));
    expect(f.statuses).toContainEqual(expect.objectContaining({ state: 'success' }));
    expect(readPackReviewAuthority(prNumber, f.options)?.transitionSeq).toBe(before!.transitionSeq + 1);
    expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.consumedRoundOrdinals).toEqual([1, 2]);
    expect(listPackReviewRuns(f.options).map((run) => run.id).sort())
      .toEqual(originalRuns.map((run) => run.id).sort());
    expect(listPackReviewFinalCapRefusals(f.options)).toEqual(refusals);
  });


  it('Issue #2451: a closed descendant with a missing GitHub status retries, then confirms without duplicate publication', async () => {
    const f = unchangedDescendantFixture();
    // Ancestry alone is not enough: this is the persisted, authenticated
    // ordinary delta result from the real protected run store.
    completeFinalCapDelta(f, HEAD, revisedBody);
    f.input.fixtureCurrentPrHeadSha = HEAD;
    f.input.fixtureReviewCompareStatus = 'ahead';
    const statusesByHead = new Map<string, string>();
    f.input.fixtureRequiredStatusReader = async (headSha: string) => statusesByHead.get(headSha);
    f.input.fixtureRequiredStatusWriter = async (request) => {
      f.statuses.push(request);
      statusesByHead.set(HEAD, request.state);
    };
    const first = await reconcileStalePackReviewRuns(f.input);
    expect(first.results).toContainEqual(expect.objectContaining({
      settled: true, statusPublished: true, publicationHeadSha: HEAD,
      reason: 'final_cap_descendant_settled',
    }));
    const closed = readPackReviewAuthority(prNumber, f.options);
    expect(closed?.publication).toMatchObject({ status: 'succeeded', headSha: HEAD });
    expect(f.statuses).toHaveLength(1);

    // A persisted success receipt does not prove the corresponding GitHub status
    // still exists. This is the production missing-status-after-settlement case.
    statusesByHead.delete(HEAD);
    const recovered = await reconcileStalePackReviewRuns(f.input);
    expect(recovered.results).toContainEqual(expect.objectContaining({
      settled: true, statusPublished: true, publicationHeadSha: HEAD,
      reason: 'final_cap_descendant_settled',
    }));
    expect(f.statuses).toHaveLength(2);
    expect(statusesByHead.get(HEAD)).toBe('success');
    expect(readPackReviewAuthority(prNumber, f.options)?.transitionSeq).toBe(closed?.transitionSeq);
    expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.consumedRoundOrdinals).toEqual([1, 2]);

    const confirmedAgain = await reconcileStalePackReviewRuns(f.input);
    expect(confirmedAgain.results).toContainEqual(expect.objectContaining({
      settled: true, statusPublished: true, publicationHeadSha: HEAD,
    }));
    expect(f.statuses).toHaveLength(2);
    expect(readPackReviewAuthority(prNumber, f.options)?.transitionSeq).toBe(closed?.transitionSeq);
  });

  it('Issue #2916: completed H2 never projects success on H3 before the architect diff check', async () => {
    const f = unchangedDescendantFixture();
    // Ancestry alone is not enough: this is the persisted, authenticated
    // ordinary delta result from the real protected run store.
    completeFinalCapDelta(f, HEAD, revisedBody);
    let liveHead = HEAD;
    const statusByHead = new Map<string, string>();
    f.input.fixtureCurrentPrHeadSha = HEAD;
    f.input.fixtureReviewCompareStatus = 'ahead';
    f.input.fixtureReadCurrentPrHead = async () => liveHead;
    f.input.fixtureRequiredStatusReader = async (headSha: string) => statusByHead.get(headSha);
    f.input.fixtureRequiredStatusWriter = async (request) => {
      f.statuses.push(request);
      statusByHead.set(liveHead, request.state);
    };
    const first = await reconcileStalePackReviewRuns(f.input);
    expect(first.results).toContainEqual(expect.objectContaining({
      settled: true, statusPublished: true, publicationHeadSha: HEAD,
      reason: 'final_cap_descendant_settled',
    }));
    const beforeHeadAdvance = readPackReviewAuthority(prNumber, f.options);
    expect(f.statuses).toHaveLength(1);

    liveHead = 'd'.repeat(40);
    f.input.fixtureCurrentPrHeadSha = liveHead;
    const unreviewedH3 = await reconcileStalePackReviewRuns(f.input);
    expect(unreviewedH3.results).toContainEqual(expect.objectContaining({
      headSha: liveHead, settled: false,
      reason: 'final_cap_delta_findings_bound_reached',
      nextAction: expect.any(String),
    }));
    expect(statusByHead.get(liveHead)).not.toBe('success');
    expect(f.statuses.filter((status) => status.state === 'success')).toHaveLength(1);
    expect(readPackReviewAuthority(prNumber, f.options)?.cycle).toMatchObject({
      cycleId: beforeHeadAdvance?.cycle?.cycleId,
      state: 'closed', reviewStageComplete: true, consumedRoundOrdinals: [1, 2],
    });

    expect(listPackReviewRuns(f.options).filter((run) => run.finalCapDelta)).toHaveLength(1);
    const repeated = await reconcileStalePackReviewRuns(f.input);
    expect(repeated.results).toContainEqual(expect.objectContaining({
      settled: false, reason: 'final_cap_delta_findings_bound_reached',
      nextAction: expect.stringContaining('architect diff check'),
    }));
    expect(statusByHead.get(liveHead)).not.toBe('success');
    expect(listPackReviewRuns(f.options).filter((run) => run.finalCapDelta)).toHaveLength(1);
  });

  it('Issue #2451: an acknowledged write without a GitHub success status stays unsettled and is retryable', async () => {
    const f = unchangedDescendantFixture();
    // Ancestry alone is not enough: this is the persisted, authenticated
    // ordinary delta result from the real protected run store.
    completeFinalCapDelta(f, HEAD, revisedBody);
    f.input.fixtureCurrentPrHeadSha = HEAD;
    f.input.fixtureReviewCompareStatus = 'ahead';
    let githubStatus: string | undefined;
    f.input.fixtureRequiredStatusReader = async () => githubStatus;
    f.input.fixtureRequiredStatusWriter = async (request) => { f.statuses.push(request); };
    const failed = await reconcileStalePackReviewRuns(f.input);
    expect(failed.results).toContainEqual(expect.objectContaining({
      settled: false, reason: 'status_not_published',
      detail: 'final_cap_success_status_unconfirmed_on_current_head',
    }));
    expect(f.statuses).toHaveLength(1);
    expect(readPackReviewAuthority(prNumber, f.options)?.publication?.status).not.toBe('succeeded');
    const beforeRetry = readPackReviewAuthority(prNumber, f.options);

    f.input.fixtureRequiredStatusWriter = async (request) => {
      f.statuses.push(request);
      githubStatus = request.state;
    };
    const retry = await reconcileStalePackReviewRuns(f.input);
    expect(retry.results).toContainEqual(expect.objectContaining({
      settled: true, statusPublished: true, publicationHeadSha: HEAD,
      reason: 'final_cap_descendant_settled',
    }));
    expect(f.statuses).toHaveLength(2);
    expect(readPackReviewAuthority(prNumber, f.options)?.transitionSeq).toBe(beforeRetry!.transitionSeq + 1);
    expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.consumedRoundOrdinals).toEqual([1, 2]);
  });

  it('Issue #2451: changing the selected run verdict authority during awaited publication cannot claim success', async () => {
    const f = unchangedDescendantFixture();
    // Ancestry alone is not enough: this is the persisted, authenticated
    // ordinary delta result from the real protected run store.
    completeFinalCapDelta(f, HEAD, revisedBody);
    f.input.fixtureCurrentPrHeadSha = HEAD;
    f.input.fixtureReviewCompareStatus = 'ahead';
    let githubStatus: string | undefined;
    f.input.fixtureRequiredStatusReader = async () => githubStatus;
    f.input.fixtureRequiredStatusWriter = async (request) => {
      f.statuses.push(request);
      githubStatus = request.state;
      const path = join(f.options.storeRoot, 'runs', `${f.run.id}.json`);
      const latest = JSON.parse(readFileSync(path, 'utf8')) as PackReviewRunRecord;
      writeFileSync(path, JSON.stringify({ ...latest, reviewCycleId: 'other-cycle' }));
    };
    const result = await reconcileStalePackReviewRuns(f.input);
    expect(result.results).toContainEqual(expect.objectContaining({
      settled: false, reason: 'status_not_published',
      detail: 'final_cap_head_or_authority_changed_during_status',
    }));
    expect(readPackReviewAuthority(prNumber, f.options)?.publication?.status).not.toBe('succeeded');
    expect(f.statuses).toHaveLength(1);
  });


  // Issue #2790: a real protected-main advance must be observed through one
  // live bare remote; reviewed H1 is not an ancestor of the rebased H2.
  function realRebasedGitGraph(extraDelta?: (root: string, git: (cwd: string, ...args: string[]) => string, base: string) => void) {
    const root = mkdtempSync(join(tmpdir(), 'pack-review-2790-real-git-'));
    roots.push(root);
    const remote = join(root, 'selected-remote.git');
    const checkout = join(root, 'checkout');
    mkdirSync(checkout);
    const git = (cwd: string, ...args: string[]) => {
      const result = runProcessSync({ command: 'git', args, cwd, inheritParentEnv: true });
      if (!result.ok) throw new Error('real Git #2790 fixture: ' + args.join(' ') + ': ' + result.stderr);
      return result.stdout.trim();
    };
    git(root, 'init', '--bare', remote);
    git(checkout, 'init', '-b', 'main');
    git(checkout, 'config', 'user.name', 'Synthetic');
    git(checkout, 'config', 'user.email', 'fixture@example.test');
    git(checkout, 'remote', 'add', 'origin', remote);
    writeFileSync(join(checkout, 'original.txt'), 'unchanged reviewed base\n');
    git(checkout, 'add', 'original.txt');
    git(checkout, 'commit', '-m', 'review base B1');
    const b1 = git(checkout, 'rev-parse', 'HEAD');
    git(checkout, 'push', '-u', 'origin', 'main');
    git(remote, 'symbolic-ref', 'HEAD', 'refs/heads/main');
    git(checkout, 'checkout', '-b', 'review');
    writeFileSync(join(checkout, 'feature.txt'), 'reviewed feature bytes\n');
    extraDelta?.(checkout, git, b1);
    git(checkout, 'add', 'feature.txt');
    git(checkout, 'commit', '-m', 'reviewed H1');
    const h1 = git(checkout, 'rev-parse', 'HEAD');
    git(checkout, 'checkout', 'main');
    writeFileSync(join(checkout, 'unrelated.txt'), 'protected main B2\n');
    git(checkout, 'add', 'unrelated.txt');
    git(checkout, 'commit', '-m', 'unrelated protected main advance');
    const b2 = git(checkout, 'rev-parse', 'HEAD');
    git(checkout, 'push', 'origin', 'main');
    git(checkout, 'checkout', 'review');
    git(checkout, 'rebase', 'main');
    const c = git(checkout, 'rev-parse', 'HEAD');
    writeFileSync(join(checkout, 'fix.txt'), 'genuine code fix after rebase\n');
    git(checkout, 'add', 'fix.txt');
    git(checkout, 'commit', '-m', 'separate changed-tree H2 fix');
    const h2 = git(checkout, 'rev-parse', 'HEAD');
    expect(git(checkout, 'merge-base', '--all', h1, b2)).toBe(b1);
    expect(git(checkout, 'merge-base', '--all', h2, b2)).toBe(b2);
    expect(git(checkout, 'merge-base', '--is-ancestor', b1, b2)).toBe('');
    const h1Ancestor = runProcessSync({
      command: 'git', args: ['merge-base', '--is-ancestor', h1, h2],
      cwd: checkout, inheritParentEnv: true,
    });
    expect(h1Ancestor.exitCode).toBe(1);
    expect(git(checkout, 'merge-base', '--is-ancestor', c, h2)).toBe('');
    expect(git(checkout, 'rev-parse', 'origin/main')).toBe(b2);
    expect(git(checkout, 'ls-remote', remote, 'refs/heads/main')).toBe(b2 + '\trefs/heads/main');
    return { root, remote, checkout, git, b1, b2, h1, c, h2 };
  }

  function eligibleRebaseCase(graph: ReturnType<typeof realRebasedGitGraph>, settledSourceCount: 2 | 3 = 3) {
    const f = fixture({
      frozenBodyOverride: revisedBody,
      reviewedHeadSha: graph.h1,
      sourceRepoRoot: graph.checkout,
      settledSourceCount,
    });
    // The real Git C topology is the test subject, not incomplete delivery of
    // the earlier H1 GPT terminal. Its source-census journal and ordinary
    // COMMENT/failure-status writes were completed before H2 was constructed.
    updatePackReviewRun(f.run.id, {
      boundIssueSnapshotDigest: computeBoundIssueSnapshotHash(revisedBody),
      journalOutcome: {
        state: 'persisted', recordedAtUtc: '2026-10-08T20:46:00Z',
        reason: 'original-c-rebase-terminal',
        idempotencyKey: 'verdict:' + f.run.id + ':' + graph.h1,
        attempts: 1,
      },
      deliveryOutcomes: {
        githubComment: {
          state: 'succeeded', recordedAtUtc: '2026-10-08T20:46:00Z',
          reason: 'h1-comment-published',
          idempotencyKey: 'github-comment:' + f.run.id + ':' + graph.h1,
        },
        requiredStatus: {
          state: 'succeeded', recordedAtUtc: '2026-10-08T20:46:00Z',
          reason: 'h1-blocker-status-published',
          idempotencyKey: 'required-status:orchestrator-pack/pack-review:' + graph.h1,
        },
      },
    }, f.options);
    expect(getPackReviewRun(f.run.id, f.options)?.journalOutcome?.state).toBe('persisted');
    const input: Parameters<typeof reconcileStalePackReviewRuns>[0] & { fixtureCurrentPrHeadSha: string } = {
      ...f.input, fixtureCurrentPrHeadSha: graph.h2,
      fixtureIssueBody: revisedBody, fixtureReviewCompareStatus: 'diverged',
      fixtureIssueNumber: issueNumber, fixtureIssueTitle: '[T3] Synthetic unchanged criteria',
      fixtureRebaseOriginRepository: repository,
      fixtureRebaseProtectionRunner: async () => ({ ok: true, outcome: 'exit', exitCode: 0,
        stdout: JSON.stringify({ allow_force_pushes: { enabled: false }, allow_deletions: { enabled: false } }),
        stderr: '', timedOut: false, cancelled: false, signal: null }),
    };
    return { ...f, input };
  }

  type RebaseCase = ReturnType<typeof eligibleRebaseCase>;
  function indexRawPath(root: string, byte: number, blob?: string) {
    const oid = blob ?? runProcessSync({ command: 'git', args: ['hash-object', '-w', '--stdin'],
      input: 'raw path\n', cwd: root, inheritParentEnv: true }).stdout.trim();
    const result = runProcessSync({ command: 'git', args: ['update-index', '-z', '--index-info'],
      input: Buffer.concat([Buffer.from((blob === '0'.repeat(40) ? '0 ' : '100644 ') + oid + '\tpath-'),
        Buffer.from([byte, 0])]), cwd: root, inheritParentEnv: true });
    expect(result.ok, result.stderr).toBe(true);
    return oid;
  }
  async function enterRebase(f: RebaseCase, entry: 'scoped' | 'start') {
    if (entry === 'scoped') {
      const result = await reconcileStalePackReviewRuns(f.input);
      return result.results.find((row) => row.prNumber === prNumber)!;
    }
    const { immediate: _immediate, ...input } = f.input;
    return startPackReview({
      ...input, headSha: input.fixtureCurrentPrHeadSha, claimMode: 'preacquired',
      fixtureRepoSlug: repository, fixturePostReviewHeadSha: input.fixtureCurrentPrHeadSha,
      fixturePostReviewPrBody: input.fixturePrBody,
    });
  }

  function expectRebaseRefusal(f: RebaseCase, result: Awaited<ReturnType<typeof enterRebase>>) {
    expect('settled' in result ? result.settled : result.ok).not.toBe(true);
    expect(result.nextAction).toBeTruthy();
    expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.reviewStageComplete).not.toBe(true);
    expect(readPackReviewAuthority(prNumber, f.options)?.terminal).toEqual(f.authority.terminal);
    expect(f.statuses.some((row) => row.state === 'success')).toBe(false);
  }

  // Intercept only the named Git seam; all other commands execute normally in
  // disposable repositories. Restore even when an assertion fails.
  async function withRebaseGitRead(
    rewrite: (args: readonly string[], output: string) => string,
    action: () => Promise<void>,
  ) {
    const actual = await vi.importActual<typeof import('./kernel/subprocess.ts')>('./kernel/subprocess.ts');
    vi.mocked(runProcess).mockImplementation(async (request) => {
      const result = await actual.runProcess(request);
      return request.command === 'git'
        ? { ...result, stdout: rewrite(request.args ?? [], result.stdout) } : result;
    });
    try { await action(); }
    finally { vi.mocked(runProcess).mockImplementation(actual.runProcess); }
  }

  it.each(['scoped', 'start'] as const)(
    'Issue #2790: %s proves real C first settlement, exact-H2 readback and unmodified consumer projection', async (entry) => {
      const g = realRebasedGitGraph();
      const f = eligibleRebaseCase(g);
      const reads: string[] = [];
      const writes: Array<{ head: string; state: string; description?: string }> = [];
      f.input.fixtureRequiredStatusReader = async (head) => { reads.push(head); return f.statuses.at(-1)?.state; };
      f.input.fixtureRequiredStatusWriter = async (request) => {
        f.statuses.push(request);
        writes.push({ ...request, head: g.h2 });
      };
      const result = await enterRebase(f, entry);
      expect(result).toMatchObject({ reason: 'final_cap_descendant_settled', headSha: g.h2 });
      expect('settled' in result ? result.settled : result.ok).toBe(true);
      expect(reads).toContain(g.h2);
      expect(writes).toContainEqual(expect.objectContaining({ state: 'success', head: g.h2 }));
      expect(readPackReviewAuthority(prNumber, f.options)?.terminal).toEqual(f.authority.terminal);
      expect(readPackReviewAuthority(prNumber, f.options)?.cycle).toMatchObject({ state: 'closed', reviewStageComplete: true });
      if (entry === 'start') {
        const projected = await cliAndBoundary(result as Awaited<ReturnType<typeof startPackReview>>, {
          prNumber, issueNumber, headSha: g.h2,
        });
        expect(projected.execution.exitCode).toBe(0);
        expect(projected.boundary.exitCode).toBe(0);
      }
      const reused = await enterRebase(f, 'start');
      expect(reused).toMatchObject({ ok: true, created: false, reused: true, reason: 'review_stage_complete',
        publicationVerified: true, publicationHeadSha: g.h2, headSha: g.h2, httpStatus: 200 });
      expect(reused).not.toHaveProperty('requiredStatusState');
    },
  );

  it.each(['scoped', 'start'] as const)(
    'Issue #2790: %s vetoes real empty H1 descendants but preserves changed-tree descendants', async (entry) => {
      const g = realRebasedGitGraph();
      const tree = (sha: string) => g.git(g.checkout, 'rev-parse', sha + '^{tree}');
      const actual = await vi.importActual<typeof import('./kernel/subprocess.ts')>('./kernel/subprocess.ts');
      vi.mocked(runProcess).mockImplementation(async (request) => {
        if (request.args?.[1]?.includes('/compare/')) return {
          ok: true, outcome: 'exit', exitCode: 0, signal: null,
          stdout: '{"status":"ahead"}', stderr: '', timedOut: false, cancelled: false,
        };
        return actual.runProcess(request);
      });
      try {
        for (const changed of [false, true]) {
          const h2 = g.git(g.checkout, 'commit-tree', tree(changed ? g.h2 : g.h1), '-p', g.h1, '-m', 'ordinary descendant');
          expect(g.git(g.checkout, 'merge-base', '--is-ancestor', g.h1, h2)).toBe('');
          const f = eligibleRebaseCase({ ...g, h2 });
          f.input.fixtureReviewCompareStatus = undefined;
          const result = await enterRebase(f, entry);
          expectRebaseRefusal(f, result);
          if (changed) {
            // An actual changed-tree strict descendant needs the ordinary
            // reviewer; tree difference by itself cannot settle H1 findings.
            expect(result.reason, JSON.stringify(result)).not.toBe('final_cap_descendant_settled');
            expect(result.reason).not.toBe('final_cap_strict_descendant_required');
          } else {
            // Even an ancestor-only no-op is not the clean merge-tree exception.
            expect(result.reason).toBe('final_cap_strict_descendant_required');
          }
        }
      } finally { vi.mocked(runProcess).mockImplementation(actual.runProcess); }
    },
  );

  it.each(['scoped', 'start'] as const)(
    'Issue #2790: %s reuses a prior completed stage on unequal-tree rewritten head without C', async (entry) => {
      const g = realRebasedGitGraph();
      const f = eligibleRebaseCase(g);
      expect((await enterRebase(f, 'scoped')).reason).toBe('final_cap_descendant_settled');
      // This head has no reviewed feature or matching C at all. Completion is
      // independently durable; it must not reopen or invent H1 ancestry.
      const h3 = g.git(g.checkout, 'commit-tree', g.git(g.checkout, 'rev-parse', g.b2 + '^{tree}'),
        '-p', g.b2, '-m', 'later unequal-tree rewritten head');
      f.input.fixtureCurrentPrHeadSha = h3;
      const result = await enterRebase(f, entry);
      expect('settled' in result ? result.settled : result.ok).toBe(false);
      expect(result.reason).not.toBe('final_cap_descendant_settled');
      expect(result.nextAction).toBeTruthy();
      expect(readPackReviewAuthority(prNumber, f.options)?.terminal).toEqual(f.authority.terminal);
      // Original C settlement is retained for H2 only, never projected onto
      // unrelated new H3 code without an H2..H3 ordinary review.
      expect(f.statuses.filter((row) => row.state === 'success')).toHaveLength(1);
    },
  );

  it.each(['scoped', 'start'] as const)(
    'Issue #2790: %s requires fresh original GPT quorum/REVIEW and H2 CI for C, including frozen 2/3', async (entry) => {
      const g = realRebasedGitGraph();
      const partial = eligibleRebaseCase(g, 2);
      const positive = await enterRebase(partial, entry);
      expect(positive.reason, JSON.stringify(positive)).toBe('final_cap_descendant_settled');
      expect('settled' in positive ? positive.settled : positive.ok).toBe(true);
      for (const mode of ['zero-sources', 'one-source', 'wrong-source-actor', 'cross-run-source',
        'failed-source-read', 'missing-review', 'wrong-review-actor', 'wrong-review-head', 'wrong-review-run',
        'failed-review-read', 'stale-ci', 'stale-body'] as const) {
        const f = eligibleRebaseCase(g);
        const source = f.input.fixtureGptSourceCommentTransport!;
        const review = f.input.fixtureGithubReviewTransport!;
        if (mode === 'zero-sources' || mode === 'one-source') {
          const allowed = f.transports.sourceProofs.slice(0, mode === 'zero-sources' ? 0 : 1);
          f.input.fixtureGptSourceCommentTransport = { ...source, listComments: async () => allowed.map((r) => r.comment),
            getComment: async (id) => {
              const row = allowed.find((p) => p.comment.id === id);
              if (!row) throw new Error('original source missing');
              return row.comment;
            } };
        }
        if (mode === 'wrong-source-actor') f.transports.sourceProofs[0]!.comment.actorLogin = 'foreign';
        if (mode === 'cross-run-source') f.transports.sourceProofs[0]!.comment.body =
          f.transports.sourceProofs[0]!.comment.body.replace(f.run.id, 'prr-other');
        if (mode === 'failed-source-read') f.input.fixtureGptSourceCommentTransport = {
          ...source, listComments: async () => { throw new Error('unreadable sources'); },
        };
        if (mode === 'missing-review') f.input.fixtureGithubReviewTransport = { ...review, listReviews: async () => [] };
        if (mode === 'failed-review-read') f.input.fixtureGithubReviewTransport = {
          ...review, listReviews: async () => { throw new Error('unreadable REVIEW'); },
        };
        if (mode === 'wrong-review-actor') f.transports.review.userLogin = 'foreign';
        if (mode === 'wrong-review-head') f.transports.review.commitId = g.h2;
        if (mode === 'wrong-review-run') f.transports.review.body = f.transports.review.body.replace(f.run.id, 'prr-other');
        if (mode === 'stale-ci') f.input.fixtureRequiredCiChecks = [{ name: 'synthetic-ci', state: 'FAILURE' }];
        if (mode === 'stale-body') f.input.fixtureIssueBody = revisedBody + '\nUnreviewed requirement\n';
        expectRebaseRefusal(f, await enterRebase(f, entry));
      }
    },
  );

  it.each(['scoped', 'start'] as const)(
    'Issue #2790: %s accepts side-parent C without requiring M2 ancestry', async (entry) => {
      const g = realRebasedGitGraph();
      const c = g.git(g.checkout, 'commit-tree', g.git(g.checkout, 'rev-parse', g.c + '^{tree}'), '-p', g.b1, '-m', 'side-parent C');
      const h2 = g.git(g.checkout, 'commit-tree', g.git(g.checkout, 'rev-parse', g.h2 + '^{tree}'), '-p', c, '-p', g.b2, '-m', 'integrate base after C');
      expect(runProcessSync({ command: 'git', args: ['merge-base', '--is-ancestor', g.b2, c], cwd: g.checkout }).exitCode).toBe(1);
      const f = eligibleRebaseCase({ ...g, c, h2 });
      const result = await enterRebase(f, entry);
      expect(result.reason).toBe('final_cap_descendant_settled');
      expect('settled' in result ? result.settled : result.ok).toBe(true);
    },
  );

  it.each(['scoped', 'start'] as const)(
    'Issue #2790: %s refuses squash, C=H2, unchanged fix, duplicate C and changed preblob', async (entry) => {
      const g = realRebasedGitGraph();
      const tree = (sha: string) => g.git(g.checkout, 'rev-parse', sha + '^{tree}');
      const commit = (t: string, parent: string, message: string) => g.git(g.checkout, 'commit-tree', t, '-p', parent, '-m', message);
      const duplicate = commit(tree(g.c), g.c, 'second identical C');
      for (const h2 of [
        commit(tree(g.h2), g.b2, 'squashed reviewed delta and fix'),
        g.c,
        commit(tree(g.c), g.c, 'empty fix'),
        commit(tree(g.h2), duplicate, 'fix after duplicate Cs'),
      ]) {
        const f = eligibleRebaseCase({ ...g, h2 });
        expectRebaseRefusal(f, await enterRebase(f, entry));
      }
      // Same resulting H2 tree does not repair a changed PR-touched preblob.
      g.git(g.checkout, 'checkout', '--detach', g.b2);
      writeFileSync(join(g.checkout, 'feature.txt'), 'different base-owned preblob\n');
      g.git(g.checkout, 'add', 'feature.txt');
      const changedBase = commit(g.git(g.checkout, 'write-tree'), g.b2, 'base now owns different feature');
      g.git(g.checkout, 'push', 'origin', changedBase + ':refs/heads/main');
      g.git(g.checkout, 'fetch', 'origin', 'main');
      const c = commit(tree(g.c), changedBase, 'rebased changed preblob');
      const h2 = commit(tree(g.h2), c, 'fix after changed preblob');
      const f = eligibleRebaseCase({ ...g, c, h2 });
      expectRebaseRefusal(f, await enterRebase(f, entry));
    },
  );

  it.each(['scoped', 'start'] as const)(
    'Issue #2790: %s refuses real criss-cross bases on either side and false M1/M2 ancestry', async (entry) => {
      const g = realRebasedGitGraph();
      const tree = (sha: string) => g.git(g.checkout, 'rev-parse', sha + '^{tree}');
      const commit = (t: string, parents: string[], message: string) => g.git(g.checkout, 'commit-tree', t,
        ...parents.flatMap((p) => ['-p', p]), '-m', message);
      const a = commit(tree(g.b1), [g.b1], 'left');
      const b = g.b2;
      const base = commit(tree(g.b2), [a, b], 'base merge');
      g.git(g.checkout, 'push', 'origin', base + ':refs/heads/main');
      g.git(g.checkout, 'fetch', 'origin', 'main');
      for (const side of ['reviewed', 'current'] as const) {
        const merge = commit(tree(side === 'reviewed' ? g.h1 : g.h2), [b, a], 'opposite merge');
        expect(g.git(g.checkout, 'merge-base', '--all', merge, base).split('\n')).toHaveLength(2);
        const f = eligibleRebaseCase({ ...g, ...(side === 'reviewed' ? { h1: merge } : { h2: merge }) });
        expectRebaseRefusal(f, await enterRebase(f, entry));
      }
      // Keep the live base unchanged: reviewed H1 includes the current base,
      // whereas the rewritten H2 branches from its earlier ancestor.
      const h1 = commit(tree(g.h1), [base], 'reviewed on later base');
      const h2 = commit(tree(g.h2), [g.b1], 'current on earlier base');
      const f = eligibleRebaseCase({ ...g, h1, h2 });
      const result = await enterRebase(f, entry);
      expectRebaseRefusal(f, result);
      expect(result).toHaveProperty('detail', expect.stringContaining('M1/M2 ancestry false'));
    },
  );

  it.each(['scoped', 'start'] as const)(
    'Issue #2815: %s refuses unprotected oldbase rewrite despite matching raw C and ancestry', async (entry) => {
      const g = realRebasedGitGraph();
      const addOldbase = (parent: string, message: string) => {
        g.git(g.checkout, 'checkout', '--detach', parent);
        writeFileSync(join(g.checkout, 'oldbase.txt'), 'formerly base-owned\n');
        g.git(g.checkout, 'add', 'oldbase.txt');
        g.git(g.checkout, 'commit', '-m', message);
        return g.git(g.checkout, 'rev-parse', 'HEAD');
      };
      const historicalBase = addOldbase(g.b1, 'historical oldbase B1');
      const h1Tree = addOldbase(g.h1, 'review tree including oldbase');
      const h1 = g.git(g.checkout, 'commit-tree', g.git(g.checkout, 'rev-parse', h1Tree + '^{tree}'), '-p', historicalBase, '-m', 'H1');
      const c = addOldbase(g.c, 'C spuriously reintroduces oldbase');
      const fixed = addOldbase(g.h2, 'H2 including oldbase');
      const h2 = g.git(g.checkout, 'commit-tree', g.git(g.checkout, 'rev-parse', fixed + '^{tree}'), '-p', c, '-m', 'H2 fix');
      expect(g.git(g.checkout, 'merge-base', '--all', h1, g.b2)).toBe(g.b1);
      expect(g.git(g.checkout, 'merge-base', '--is-ancestor', g.b1, g.b2)).toBe('');
      const raw = (from: string, to: string) => g.git(g.checkout, 'diff', '--raw', '-z', '--no-renames', '--abbrev=40', from, to);
      expect(raw(g.b1, h1)).toBe(raw(g.b2, c));
      const f = eligibleRebaseCase({ ...g, h1, c, h2 });
      f.input.fixtureRebaseProtectionRunner = async () => ({ ok: true, outcome: 'exit', exitCode: 0,
        stdout: JSON.stringify({ allow_force_pushes: { enabled: true }, allow_deletions: { enabled: false } }),
        stderr: '', timedOut: false, cancelled: false, signal: null });
      expectRebaseRefusal(f, await enterRebase(f, entry));
    },
  );

  it.each(['scoped', 'start'] as const)(
    'Issue #2790: %s checks full raw mode/deletion/symlink/gitlink and non-UTF-8 bytes', async (entry) => {
      const g = realRebasedGitGraph((root, git, base) => {
        rmSync(join(root, 'original.txt'));
        chmodSync(join(root, 'feature.txt'), 0o755);
        symlinkSync('feature.txt', join(root, 'link'));
        git(root, 'add', '-A');
        indexRawPath(root, 0xff);
        git(root, 'update-index', '--add', '--cacheinfo', '160000,' + base + ',gitlink');
      });
      const f = eligibleRebaseCase(g);
      const result = await enterRebase(f, entry);
      expect(result.reason).toBe('final_cap_descendant_settled');
      expect('settled' in result ? result.settled : result.ok).toBe(true);
      const raw = runProcessSync({ command: 'git', args: ['diff', '--raw', '-z', '--abbrev=40', g.b1, g.h1],
        cwd: g.checkout, encoding: 'latin1' }).stdout;
      expect(raw).toContain('100755');
      expect(raw).toContain('120000');
      expect(raw).toContain('160000');
      expect(raw).toContain('0'.repeat(40));
      expect(Buffer.from(raw, 'latin1'), JSON.stringify(raw)).toContain(0xff);
    },
  );

  it.each(['scoped', 'start'] as const)(
    'Issue #2790: %s rejects byte-distinct paths that collide under UTF-8 decoding', async (entry) => {
      const g = realRebasedGitGraph((root, git) => {
        git(root, 'add', '-A');
        indexRawPath(root, 0xff);
      });
      const replacePath = (sha: string, parent: string) => {
        g.git(g.checkout, 'read-tree', sha);
        indexRawPath(g.checkout, 0xff, '0'.repeat(40));
        indexRawPath(g.checkout, 0xfe);
        return g.git(g.checkout, 'commit-tree', g.git(g.checkout, 'write-tree'), '-p', parent, '-m', 'byte-distinct path');
      };
      const c = replacePath(g.c, g.b2);
      const h2 = replacePath(g.h2, c);
      const delta = (from: string, to: string) => Buffer.from(runProcessSync({ command: 'git',
        args: ['diff', '--raw', '-z', '--abbrev=40', from, to], cwd: g.checkout, encoding: 'latin1' }).stdout, 'latin1');
      expect(delta(g.b1, g.h1).toString('utf8')).toBe(delta(g.b2, c).toString('utf8'));
      expect(delta(g.b1, g.h1).equals(delta(g.b2, c))).toBe(false);
      const f = eligibleRebaseCase({ ...g, c, h2 });
      expectRebaseRefusal(f, await enterRebase(f, entry));
    },
  );

  it.each(['scoped', 'start'] as const)(
    'Issue #2790: %s refuses missing/malformed/duplicate live refs, missing objects and unsupported formats', async (entry) => {
      const g = realRebasedGitGraph();
      const cases: Array<(args: readonly string[], output: string) => string> = [
        (args, out) => args[0] === 'ls-remote' ? '' : out,
        (args, out) => args[0] === 'ls-remote' ? 'abc\trefs/heads/main\n' : out,
        (args, out) => args[0] === 'ls-remote' ? out + out : out,
        (args, out) => args[0] === 'ls-remote' ? out.replace('refs/heads/main', 'refs/heads/other') : out,
        (args, out) => args.includes('--show-object-format=storage') ? 'sha256\n' : out,
        (args, out) => args[0] === 'merge-base' && args[1] === '--all' ? 'a'.repeat(39) + '\n' : out,
        (args, out) => args[0] === 'merge-base' && args[1] === '--all' ? 'a'.repeat(40) + '\n' : out,
        (args, out) => args[0] === 'rev-list' ? 'bad-C\n' : out,
      ];
      for (const rewrite of cases) {
        const f = eligibleRebaseCase(g);
        await withRebaseGitRead(rewrite, async () => expectRebaseRefusal(f, await enterRebase(f, entry)));
      }
      const f = eligibleRebaseCase({ ...g, h1: 'f'.repeat(40) });
      expectRebaseRefusal(f, await enterRebase(f, entry));
    },
  );

  it.each(['scoped', 'start'] as const)(
    'Issue #2790: %s refuses failed Git reads and truncated or malformed full raw records', async (entry) => {
      const g = realRebasedGitGraph();
      const actual = await vi.importActual<typeof import('./kernel/subprocess.ts')>('./kernel/subprocess.ts');
      for (const command of ['ls-remote', 'merge-base', 'diff']) {
        const f = eligibleRebaseCase(g);
        const failure = { ok: false, outcome: 'exit' as const, exitCode: 128, stdout: '', stderr: 'unavailable',
          timedOut: false, cancelled: false, signal: null, durationMs: 1 };
        if (command === 'diff') vi.mocked(runProcessSync).mockImplementation((request) =>
          request.command === 'git' && request.args?.[0] === command ? failure : actual.runProcessSync(request));
        else vi.mocked(runProcess).mockImplementation(async (request) =>
          request.command === 'git' && request.args?.[0] === command ? failure : actual.runProcess(request));
        try {
          const result = await enterRebase(f, entry);
          expectRebaseRefusal(f, result);
          if (command === 'ls-remote') expect(result.nextAction).toBe('rerun when the remote is reachable');
        } finally {
          vi.mocked(runProcess).mockImplementation(actual.runProcess);
          vi.mocked(runProcessSync).mockImplementation(actual.runProcessSync);
        }
      }
      for (const corrupt of [(s: string) => s.slice(0, -1), (s: string) => s.replace(/[0-9a-f]{40}/, 'abc')]) {
        const f = eligibleRebaseCase(g);
        vi.mocked(runProcessSync).mockImplementation((request) => {
          const result = actual.runProcessSync(request);
          return request.command === 'git' && request.args?.[0] === 'diff'
            ? { ...result, stdout: corrupt(result.stdout) } : result;
        });
        try { expectRebaseRefusal(f, await enterRebase(f, entry)); }
        finally { vi.mocked(runProcessSync).mockImplementation(actual.runProcessSync); }
      }
    },
  );

  it.each(['scoped', 'start'] as const)(
    'Issue #2790: %s rejects PR/card/origin drift before command and before durable settlement', async (entry) => {
      const g = realRebasedGitGraph();
      for (const phase of ['entry', 'recheck'] as const) {
        for (const identity of ['number', 'head', 'base', 'origin', 'card', 'repository'] as const) {
          const f = eligibleRebaseCase(g);
          const authorityFile = join(f.options.storeRoot, 'authority', 'pr-' + prNumber + '.json');
          const cardPath = join(process.env.XDG_CONFIG_HOME!, 'orchestrator-pack', 'projects', 'orchestrator-pack.json');
          const originalCard = readFileSync(cardPath, 'utf8');
          let snapshot: Buffer | undefined;
          let moved = phase === 'entry';
          const move = () => {
            if (identity === 'origin') g.git(g.checkout, 'remote', 'set-url', 'origin', 'https://github.com/example/wrong.git');
            if (identity === 'card') writeFileSync(cardPath, originalCard.replace('"main"', '"other"'));
            if (identity === 'repository') writeFileSync(cardPath, originalCard.replace(repository, 'example/other'));
          };
          f.input.fixtureRebasePrReader = async () => ({
            prNumber: moved && identity === 'number' ? prNumber + 1 : prNumber,
            headSha: moved && identity === 'head' ? g.h1 : g.h2,
            baseRef: moved && identity === 'base' ? 'other' : 'main', body: 'Closes #' + issueNumber,
          });
          if (identity === 'origin' && phase === 'entry') f.input.fixtureRebaseOriginRepository = undefined;
          if (phase === 'entry') move();
          else f.input.fixtureBeforeRebaseSettlementRecheck = () => {
            snapshot = readFileSync(authorityFile); moved = true; move();
          };
          try {
            expectRebaseRefusal(f, await enterRebase(f, entry));
            if (snapshot) expect(readFileSync(authorityFile)).toEqual(snapshot);
          } finally {
            g.git(g.checkout, 'remote', 'set-url', 'origin', g.remote);
            writeFileSync(cardPath, originalCard);
          }
        }
      }
    },
  );

  it.each(['scoped', 'start'] as const)(
    'Issue #2790: %s refuses required-CI-only card drift before durable C settlement', async (entry) => {
      const g = realRebasedGitGraph();
      const f = eligibleRebaseCase(g);
      const authorityFile = join(f.options.storeRoot, 'authority', 'pr-' + prNumber + '.json');
      const cardPath = join(process.env.XDG_CONFIG_HOME!, 'orchestrator-pack', 'projects', 'orchestrator-pack.json');
      const originalCard = readFileSync(cardPath, 'utf8');
      let snapshot: Buffer | undefined;
      f.input.fixtureBeforeRebaseSettlementRecheck = () => {
        snapshot = readFileSync(authorityFile);
        writeFileSync(cardPath, JSON.stringify({ ...JSON.parse(originalCard),
          requiredCi: ['New required workflow / missing H2 job'] }));
      };
      try {
        expectRebaseRefusal(f, await enterRebase(f, entry));
        expect(snapshot).toBeDefined();
        expect(readFileSync(authorityFile)).toEqual(snapshot);
      } finally { writeFileSync(cardPath, originalCard); }
    },
  );

  it('Issue #2815: tracked protection GET 403 refuses rebased C with fresh review next step', async () => {
    const g = realRebasedGitGraph();
    const f = eligibleRebaseCase(g);
    f.input.fixtureRebaseProtectionRunner = undefined;
    const preload = join(g.root, 'native-gh.cjs');
    const audit = join(g.root, 'native-argv.json');
    writeFileSync(preload, [
      "const fs = require('node:fs');",
      "if (process.argv[1] && /(?:^|\\/)api$/.test(process.argv[1])) {",
      "  fs.writeFileSync(process.env.TEST_NATIVE_ARGV, JSON.stringify(['api', ...process.argv.slice(2)]));",
      "  process.stderr.write('HTTP 403: Resource not accessible');",
      "  process.exit(1);",
      "}",
    ].join('\n'));
    const actual = await vi.importActual<typeof import('./kernel/subprocess.ts')>('./kernel/subprocess.ts');
    vi.mocked(runProcess).mockImplementation((request) => actual.runProcess({
      ...request, env: { ...process.env, OPK_PROJECT_ID: '', OPK_SIDE_PROCESS_CHILD_ID: '',
        GH_REAL_BINARY: process.execPath, NODE_OPTIONS: '--require=' + preload,
        TEST_NATIVE_ARGV: audit, GH_WRAPPER_ACTIVE: '', GH_WRAPPER_AUDIT_FILE: '' },
    }));
    try {
      const result = await enterRebase(f, 'scoped');
      expectRebaseRefusal(f, result);
      expect(result).toMatchObject({ reason: 'final_cap_strict_descendant_required', detail: 'base_trust_unprovable' });
      expect(result.nextAction).toContain('head rewrote history and base trust cannot be read on this repository');
      expect(result.nextAction).toContain('restore authenticated read access to the selected base branch protection');
      expect(result.nextAction).toContain('do not start another review round at the cap');
      expect(JSON.parse(readFileSync(audit, 'utf8'))).toEqual([
        'api', 'repos/chetwerikoff/orchestrator-pack/branches/main/protection',
      ]);
    } finally { vi.mocked(runProcess).mockImplementation(actual.runProcess); }
    // There is no caller-supplied protection argv: polluted base/repository
    // bindings fail before invoking the runner transport, not at a matcher.
    for (const baseRef of ['other', 'main -X POST', 'main --header unsafe', 'main/protection?extra=1']) {
      const bad = eligibleRebaseCase(g);
      bad.input.baseRef = baseRef;
      expectRebaseRefusal(bad, await enterRebase(bad, 'scoped'));
    }
  });

  it('Issue #2790: real Git B1/H1 -> unrelated B2 -> C -> changed-tree H2 settles with immutable H1 and current-H2 status', async () => {
    const g = realRebasedGitGraph();
    const f = eligibleRebaseCase(g);
    const first = await reconcileStalePackReviewRuns(f.input);
    expect(first.results).toContainEqual(expect.objectContaining({
      prNumber, headSha: g.h2, settled: true,
      reason: 'final_cap_descendant_settled', publicationHeadSha: g.h2,
      statusPublished: true,
    }));
    expect(f.statuses).toContainEqual(expect.objectContaining({
      state: 'success', context: 'orchestrator-pack/pack-review',
    }));
    const completed = readPackReviewAuthority(prNumber, f.options);
    expect(completed?.terminal).toEqual(f.authority.terminal);
    expect(completed?.cycle).toMatchObject({
      state: 'closed', reviewStageComplete: true, consumedRoundOrdinals: [1, 2],
    });
    expect(completed?.currentHeadSha).toBe(g.h2);
    const again = await reconcileStalePackReviewRuns(f.input);
    expect(again.results).toContainEqual(expect.objectContaining({
      settled: true, publicationHeadSha: g.h2,
    }));
    expect(readPackReviewAuthority(prNumber, f.options)?.terminal).toEqual(f.authority.terminal);
  });

  it.each(['scoped', 'start'] as const)('Issue #2916: %s restores denied base-trust read without a cap+1 round', async (entry) => {
    const g = realRebasedGitGraph();
    const f = eligibleRebaseCase(g);
    const trustedProtectionReader = f.input.fixtureRebaseProtectionRunner;
    const before = listPackReviewRuns(f.options).map((run) => run.id);
    f.input.fixtureRebaseProtectionRunner = async () => ({ ok: false, outcome: 'exit', exitCode: 1,
      stdout: '', stderr: 'HTTP 403', timedOut: false, cancelled: false, signal: null });
    const result = await enterRebase(f, entry);
    expectRebaseRefusal(f, result);
    expect(result.reason).toBe('final_cap_strict_descendant_required');
    expect(result.detail).toBe('base_trust_unprovable');
    expect(result.nextAction).toContain('restore authenticated read access to the selected base branch protection');
    expect(result.nextAction).toContain('do not start another review round at the cap');
    expect(result.refusalMeasurement).toMatchObject({ state: 'recorded' });
    const occurrences = listPackReviewFinalCapRefusals(f.options);
    expect(occurrences).toHaveLength(1);
    expect(occurrences[0]).toMatchObject({ projectId: f.options.projectId,
      canonicalRepository: repository, prNumber, headSha: g.h2, reason: 'final_cap_strict_descendant_required' });
    f.input.fixtureRebaseProtectionRunner = trustedProtectionReader;
    const resumed = await enterRebase(f, entry);
    expect(resumed, JSON.stringify(resumed)).toMatchObject({ reason: 'final_cap_descendant_settled', headSha: g.h2 });
    expect('settled' in resumed ? resumed.settled : resumed.ok).toBe(true);
    expect(listPackReviewRuns(f.options).map((run) => run.id)).toEqual(before);
    expect(listPackReviewFinalCapRefusals(f.options)).toEqual(occurrences);
    expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.consumedRoundOrdinals).toEqual([1, 2]);
  });

  it('Issue #2815: restored protection policy still refuses unsafe or incomplete settings', async () => {
    const g = realRebasedGitGraph();
    for (const policy of [
      { allow_force_pushes: { enabled: true }, allow_deletions: { enabled: false } },
      { allow_force_pushes: { enabled: false }, allow_deletions: { enabled: true } },
      { allow_force_pushes: { enabled: false } },
      { allow_force_pushes: null, allow_deletions: { enabled: false } },
      { allow_force_pushes: { enabled: 'false' }, allow_deletions: { enabled: false } },
      {},
    ]) {
      const f = eligibleRebaseCase(g);
      f.input.fixtureRebaseProtectionRunner = async () => ({ ok: true, outcome: 'exit', exitCode: 0,
        stdout: JSON.stringify(policy), stderr: '', timedOut: false, cancelled: false, signal: null });
      expectRebaseRefusal(f, await enterRebase(f, 'scoped'));
    }
  });

  it.each(['scoped', 'start'] as const)('Issue #2790: %s selected bare remote fast-forward requires fresh local origin/main before C settlement', async (entry) => {
    const g = realRebasedGitGraph();
    const f = eligibleRebaseCase(g);
    const other = join(g.root, 'other');
    g.git(g.root, 'clone', g.remote, other);
    g.git(other, 'config', 'user.name', 'Synthetic');
    g.git(other, 'config', 'user.email', 'fixture@example.test');
    writeFileSync(join(other, 'new-main.txt'), 'later protected base tip B3\n');
    g.git(other, 'add', 'new-main.txt');
    g.git(other, 'commit', '-m', 'protected fast-forward B3');
    const b3 = g.git(other, 'rev-parse', 'HEAD');
    g.git(other, 'push', 'origin', 'main');
    expect(g.git(g.checkout, 'rev-parse', 'origin/main')).toBe(g.b2);
    expect(g.git(g.checkout, 'ls-remote', g.remote, 'refs/heads/main'))
      .toBe(b3 + '\trefs/heads/main');
    const first = await enterRebase(f, entry);
    expectRebaseRefusal(f, first);
    expect(first).toMatchObject({
      reason: 'final_cap_strict_descendant_required',
      nextAction: expect.stringContaining('git fetch origin main'),
    });
    expectRebaseRefusal(f, await enterRebase(f, entry));
    expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.reviewStageComplete).not.toBe(true);
    g.git(g.checkout, 'fetch', 'origin', 'main');
    expect(g.git(g.checkout, 'rev-parse', 'origin/main')).toBe(b3);
    const settled = await enterRebase(f, entry);
    expect(settled).toMatchObject({ reason: 'final_cap_descendant_settled', publicationHeadSha: g.h2 });
    expect('settled' in settled ? settled.settled : settled.ok).toBe(true);
  });

  it.each(['scoped', 'start'] as const)('Issue #2790: %s live B moves between two ls-remote reads; post-observation authority bytes stay immutable', async (entry) => {
    const g = realRebasedGitGraph();
    const f = eligibleRebaseCase(g);
    const other = join(g.root, 'other');
    g.git(g.root, 'clone', g.remote, other);
    g.git(other, 'config', 'user.name', 'Synthetic');
    g.git(other, 'config', 'user.email', 'fixture@example.test');
    const authorityFile = join(f.options.storeRoot, 'authority', 'pr-' + prNumber + '.json');
    let preRecheck: Buffer | undefined;
    let calls = 0;
    Object.assign(f.input, {
      fixtureBeforeRebaseSettlementRecheck: () => {
        preRecheck = readFileSync(authorityFile);
        calls += 1;
        writeFileSync(join(other, 'tip-move.txt'), 'new B3 after first observation\n');
        g.git(other, 'add', 'tip-move.txt');
        g.git(other, 'commit', '-m', 'protected tip moved during C proof');
        g.git(other, 'push', 'origin', 'main');
      },
    });
    const first = await enterRebase(f, entry);
    expect(calls).toBe(1);
    expectRebaseRefusal(f, first);
    expect(first.reason).toContain('final_cap_settlement_incomplete');
    expect(readFileSync(authorityFile)).toEqual(preRecheck);
    expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.reviewStageComplete).not.toBe(true);
    expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.state)
      .toMatch(/^at_cap_/);
    expect(readPackReviewAuthority(prNumber, f.options)?.terminal).toEqual(f.authority.terminal);
    expectRebaseRefusal(f, await enterRebase(f, entry));
    Object.assign(f.input, { fixtureBeforeRebaseSettlementRecheck: undefined });
    g.git(g.checkout, 'fetch', 'origin', 'main');
    const success = await enterRebase(f, entry);
    expect(success.reason).toBe('final_cap_descendant_settled');
    expect('settled' in success ? success.settled : success.ok).toBe(true);
  });

  it('retries status publication without a new logical round or duplicate settlement transition', async () => {
    const f = fixture();
    f.input.fixtureRequiredStatusWriter = async () => { throw new Error('offline status transport failed'); };
    const first = await reconcileStalePackReviewRuns(f.input);
    expect(first.results).toContainEqual(expect.objectContaining({
      settled: false, reason: 'status_not_published',
      detail: expect.stringContaining('offline status transport failed'),
    }));
    const before = readPackReviewAuthority(prNumber, f.options);
    f.input.fixtureRequiredStatusWriter = async (request) => { f.statuses.push(request); };
    const retried = await reconcileStalePackReviewRuns(f.input);
    expect(retried.results).toContainEqual(expect.objectContaining({ settled: true }));
    expect(readPackReviewAuthority(prNumber, f.options)?.transitionSeq).toBe(before!.transitionSeq + 1);
    expect(readPackReviewAuthority(prNumber, f.options)?.cycle?.consumedRoundOrdinals).toEqual([1, 2]);
  });
});

describe('Issue #2479 frozen reviewer and accepted-verdict provenance', () => {
  function harness(prNumber: number, head: string, storeRoot: string) {
    return {
      projectId: 'orchestrator-pack',
      storeRoot,
      sourceRepoRoot: process.cwd(),
      prNumber,
      headSha: head,
      claimMode: 'preacquired' as const,
      fixtureCurrentPrHeadSha: head,
      fixturePostReviewHeadSha: head,
      fixturePrState: 'OPEN' as const,
      fixturePrBody: `Closes #${prNumber}`,
      fixturePostReviewPrBody: `Closes #${prNumber}`,
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
      fixtureIssueNumber: prNumber,
      fixtureIssueTitle: "[T2] Delivery retry fixture", fixtureIssueBody: '```complexity-tier\ntier: T2\n```',
      fixtureReviewStdout: cleanPayload(),
      fixtureRequiredStatusWriter: async () => {},
      fixtureWorkerNotifier: async () => ({ state: 'delivered' as const, reason: 'fixture' }),
    };
  }

  function captureComment(bodies: string[]) {
    const reviews: Array<{
      id: number; state: string; userLogin: string; submittedAt: string;
      body: string; commitId: string; url: string;
    }> = [];
    return {
      resolveActorLogin: async () => 'fixture-pack-reviewer',
      listReviews: async () => reviews.map((review) => ({ ...review })),
      postReview: async (input: { body: string; commitId: string }) => {
        const review = {
          id: 247901 + reviews.length,
          state: 'COMMENTED',
          userLogin: 'fixture-pack-reviewer',
          submittedAt: new Date().toISOString(),
          body: input.body,
          commitId: input.commitId,
          url: `https://example.test/reviews/${247901 + reviews.length}`,
        };
        reviews.push(review);
        bodies.push(input.body);
        return { id: review.id, url: review.url };
      },
      dismissReview: async () => {},
    };
  }

  it('freezes saved Claude selection despite a preference and ambient change at the pre-spawn boundary', async () => {
    const root = mkdtempSync(join(tmpdir(), 'opk-2479-frozen-'));
    roots.push(root);
    const storeRoot = join(root, 'store');
    setupHarness(storeRoot);
    delete process.env.PACK_REVIEW_BOUND_REVIEWER; // preserve saved-over-legacy precedence
    const config = getPackReviewerPreferencePath(process.env);
    writePackReviewerPreference('claude', config);
    process.env.PACK_REVIEWER = 'gpt';
    const logPath = join(root, 'invocations.jsonl');
    process.env.PACK_REVIEW_RUNNER_INVOCATION_LOG = logPath;
    const comments: string[] = [];
    const head = '4'.repeat(40);
    const result = await startPackReview({
      ...harness(247901, head, storeRoot),
      fixtureGithubReviewTransport: captureComment(comments),
      fixtureAfterNativeInitialArmed: async (run) => {
        expect(run).toMatchObject({
          resolvedReviewer: 'claude',
          resolvedReviewerSource: 'persistent-preference',
          executedReviewer: undefined,
        });
        writePackReviewerPreference('codex', config);
        process.env.PACK_REVIEWER = 'codex';
        process.env.PACK_REVIEW_BOUND_REVIEWER = 'gpt';
      },
    });
    expect(result).toMatchObject({
      ok: true, created: true, resolvedReviewer: 'claude',
      resolvedReviewerSource: 'persistent-preference',
      executedReviewer: 'claude', reviewerInvokedForThisRun: true,
    });
    const run = getPackReviewRun(String(result.runId), { projectId: 'orchestrator-pack', storeRoot });
    expect(run).toMatchObject({
      resolvedReviewer: 'claude', resolvedReviewerSource: 'persistent-preference',
      executedReviewer: 'claude', reviewerExecutionRunId: result.runId,
      reviewerInvokedForThisRun: true,
    });
    expect(JSON.parse(readFileSync(logPath, 'utf8').trim()).reviewer).toBe('claude');
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain('Selected reviewer: `claude`');
    expect(comments[0]).toContain('Selection source: `persistent-preference`');
    expect(comments[0]).toContain('Verdict reviewer: `claude`');
    expect(comments[0]).toContain(`Verdict execution run: \`${result.runId}\``);
  });

  it('keeps selected Claude separate from a credentialed source GPT clean carry-over without new invocation', async () => {
    const root = mkdtempSync(join(tmpdir(), 'opk-2479-carryover-'));
    roots.push(root);
    const storeRoot = join(root, 'store');
    setupHarness(storeRoot);
    delete process.env.PACK_REVIEW_BOUND_REVIEWER; // preserve saved-over-legacy precedence
    const config = getPackReviewerPreferencePath(process.env);
    writePackReviewerPreference('claude', config);
    process.env.PACK_REVIEWER = 'gpt';
    const head0 = '5'.repeat(40);
    const head1 = '6'.repeat(40);
    const prNumber = 247902;
    const source = createPackReviewRun({
      projectId: 'orchestrator-pack', storeRoot, prNumber,
      headSha: head0, trustedPackRoot: process.cwd(),
      sourceRepoRoot: process.cwd(), canonicalRepository: 'chetwerikoff/orchestrator-pack',
      resolvedReviewer: 'gpt', resolvedReviewerSource: 'legacy-env',
    }).run;
    updatePackReviewRun(source.id, {
      status: 'up_to_date', latestRunStatus: 'up_to_date',
      reviewVerdict: 'clean', findingCount: 0, findings: [],
      executedReviewer: 'gpt', reviewerInvokedForThisRun: true, reviewerExecutionRunId: source.id,
      journalOutcome: {
        state: 'persisted', reason: 'verdict_persisted', recordedAtUtc: '2026-10-10T00:00:00.000Z',
        idempotencyKey: `verdict:${source.id}:${head0}`, attempts: 1,
      },
    }, { projectId: 'orchestrator-pack', storeRoot });
    const logPath = join(root, 'carryover-invocations.jsonl');
    process.env.PACK_REVIEW_RUNNER_INVOCATION_LOG = logPath;
    const comments: string[] = [];
    const result = await startPackReview({
      ...harness(prNumber, head1, storeRoot),
      fixtureGithubReviewTransport: captureComment(comments),
      fixtureCarryoverSourceCleanRunId: source.id,
      fixtureCarryoverReplay: {
        kind: 'conflict_free_carryover', sourceHeadSha: head0, targetHeadSha: head1,
        mainSha: '7'.repeat(40), mergeBaseSha: '8'.repeat(40),
        replayTreeSha: '9'.repeat(40), replayDigest: 'synthetic-replay',
      },
    });
    expect(result).toMatchObject({
      ok: true, created: true, resolvedReviewer: 'claude',
      resolvedReviewerSource: 'persistent-preference',
      executedReviewer: 'gpt', reviewerExecutionRunId: source.id,
      reviewerInvokedForThisRun: false,
    });
    expect(existsSync(logPath)).toBe(false);
    const run = getPackReviewRun(String(result.runId), { projectId: 'orchestrator-pack', storeRoot });
    expect(run).toMatchObject({
      resolvedReviewer: 'claude', resolvedReviewerSource: 'persistent-preference',
      executedReviewer: 'gpt', reviewerExecutionRunId: source.id,
      reviewerInvokedForThisRun: false,
    });
    expect(comments).toHaveLength(1);
    expect(comments[0]).toContain('Selected reviewer: `claude`');
    expect(comments[0]).toContain(`Reviewer invocation: none for this run; carried-over clean verdict from \`${source.id}\` by \`gpt\`.`);
  });

  it('validates new optional provenance and keeps historical v1 records unretagged', () => {
    const root = mkdtempSync(join(tmpdir(), 'opk-2479-v1-'));
    roots.push(root);
    const storeRoot = join(root, 'store');
    setupHarness(storeRoot);
    const old = createPackReviewRun({
      projectId: 'orchestrator-pack', storeRoot, prNumber: 247903,
      headSha: '3'.repeat(40), trustedPackRoot: process.cwd(),
      sourceRepoRoot: process.cwd(), canonicalRepository: 'chetwerikoff/orchestrator-pack',
      resolvedReviewer: 'codex',
    }).run;
    const options = { projectId: 'orchestrator-pack', storeRoot };
    expect(getPackReviewRun(old.id, options)).toMatchObject({
      resolvedReviewer: 'codex', resolvedReviewerSource: undefined,
      executedReviewer: undefined, reviewerExecutionRunId: undefined,
      reviewerInvokedForThisRun: undefined,
    });
    expect(() => updatePackReviewRun(old.id, {
      resolvedReviewerSource: 'forged' as 'invocation-bound',
    }, options)).toThrow(/invalid resolvedReviewerSource/);
    expect(() => updatePackReviewRun(old.id, {
      executedReviewer: 'gpt', reviewerInvokedForThisRun: true,
      reviewerExecutionRunId: old.id,
    }, options)).toThrow(/fresh reviewer execution provenance mismatch/);
    expect(() => updatePackReviewRun(old.id, {
      reviewerInvokedForThisRun: 'false' as unknown as boolean,
    }, options)).toThrow(/invalid reviewerInvokedForThisRun/);
    expect(getPackReviewRun(old.id, options)?.resolvedReviewer).toBe('codex');
  });

  it('rejects journal-only scoped recovery before any status write for invalid saved preference or missing roots', async () => {
    const root = mkdtempSync(join(tmpdir(), 'opk-2479-resume-veto-'));
    roots.push(root);
    const storeRoot = join(root, 'store');
    setupHarness(storeRoot);
    const head = '2'.repeat(40);
    const prNumber = 247904;
    const config = getPackReviewerPreferencePath(process.env);
    const run = createPackReviewRun({
      projectId: 'orchestrator-pack', storeRoot, prNumber,
      headSha: head, trustedPackRoot: process.cwd(),
      sourceRepoRoot: process.cwd(), canonicalRepository: 'chetwerikoff/orchestrator-pack',
      resolvedReviewer: 'gpt', resolvedReviewerSource: 'legacy-env',
    }).run;
    updatePackReviewRun(run.id, {
      status: 'failed', latestRunStatus: 'failed',
      reviewVerdict: 'clean', findingCount: 0, findings: [],
      executedReviewer: 'gpt', reviewerExecutionRunId: run.id, reviewerInvokedForThisRun: true,
      journalOutcome: {
        state: 'persisted', reason: 'verdict_persisted', recordedAtUtc: '2026-10-10T00:00:00.000Z',
        idempotencyKey: `verdict:${run.id}:${head}`, attempts: 1,
      },
    }, { projectId: 'orchestrator-pack', storeRoot });
    const before = getPackReviewRun(run.id, { projectId: 'orchestrator-pack', storeRoot });
    const writeRequiredStatus = vi.fn(async () => {});
    const common = {
      repoSlug: 'chetwerikoff/orchestrator-pack',
      sourceRepoRoot: process.cwd(),
      projectId: 'orchestrator-pack', storeRoot, prNumber,
      fixtureRequiredStatusWriter: writeRequiredStatus,
      fixtureCurrentPrHeadSha: head,
    };
    writeFileSync(config, '{invalid-json');
    await expect(reconcileStalePackReviewRuns(common))
      .rejects.toThrow(/OPK_PACK_REVIEW_RESUME_REVIEWER_AUTHORITY_INVALID.*Repair/);
    await expect(startPackReview({
      ...harness(prNumber, head, storeRoot),
      reviewerOverride: 'claude',
      fixtureRequiredStatusWriter: writeRequiredStatus,
    })).rejects.toThrow(/OPK_PACK_REVIEW_RESUME_REVIEWER_AUTHORITY_INVALID.*Repair/);
    expect(writeRequiredStatus).not.toHaveBeenCalled();
    expect(getPackReviewRun(run.id, { projectId: 'orchestrator-pack', storeRoot })).toEqual(before);
    process.env.XDG_CONFIG_HOME = '';
    process.env.HOME = '';
    process.env.PACK_REVIEW_BOUND_REVIEWER = 'claude';
    await expect(reconcileStalePackReviewRuns(common))
      .rejects.toThrow(/OPK_PACK_REVIEW_RESUME_REVIEWER_AUTHORITY_INVALID.*CONFIG_ROOT_MISSING/);
    expect(writeRequiredStatus).not.toHaveBeenCalled();
    process.env.XDG_CONFIG_HOME = join(storeRoot, 'test-config');
    writePackReviewerPreference('claude', config);
    expect(getPackReviewRun(run.id, { projectId: 'orchestrator-pack', storeRoot }))
      .toMatchObject({ resolvedReviewer: 'gpt', executedReviewer: 'gpt' });
  });
});

describe('Issue #2496 r03 native reviewer no-regression controls', () => {
  function fixture(prNumber: number, reviewer: 'codex' | 'claude' = 'codex') {
    const root = mkdtempSync(join(tmpdir(), 'opk-2496-native-'));
    roots.push(root);
    const storeRoot = join(root, 'store');
    setupHarness(storeRoot);
    const writes: string[] = [];
    const input = {
      projectId: 'orchestrator-pack', storeRoot, sourceRepoRoot: process.cwd(),
      prNumber, headSha: HEAD, claimMode: 'preacquired' as const,
      fixtureCurrentPrHeadSha: HEAD, fixturePostReviewHeadSha: HEAD,
      fixturePrState: 'OPEN' as const,
      fixturePrBody: `Closes #${prNumber}`, fixturePostReviewPrBody: `Closes #${prNumber}`,
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
      fixtureIssueNumber: prNumber,
      fixtureIssueTitle: "[T2] Verdict state fixture", fixtureIssueBody: '```complexity-tier\ntier: T2\n```',
      reviewerOverride: reviewer,
      fixtureReviewStdout: cleanPayload(),
      fixtureGithubReviewId: 249601,
      fixtureRequiredStatusWriter: async (request: { state: string }) => { writes.push(request.state); },
      fixtureWorkerNotifier: async () => ({ state: 'delivered' as const, reason: 'fixture' }),
    };
    return { input, writes, storeRoot };
  }

  it.each(['codex', 'claude'] as const)(
    'native %s fresh publication never invokes GPT-only status observation or forced repost',
    async (reviewer) => {
      const f = fixture(24962, reviewer);
      const statusReader = vi.fn(async () => { throw new Error('native status reader must not be used'); });
      const result = await startPackReview({
        ...f.input, fixtureRequiredStatusReader: statusReader,
      });
      expect(result).toMatchObject({
        ok: true, created: true, reason: 'completed', status: 'up_to_date',
        httpStatus: 201, resolvedReviewer: reviewer,
      });
      expect(result).not.toHaveProperty('publicationVerified');
      expect(result).not.toHaveProperty('publicationReason');
      expect(statusReader).not.toHaveBeenCalled();
      expect(f.writes).toEqual(['pending', 'success']);
      expect(readPackReviewAuthority(f.input.prNumber, { storeRoot: f.storeRoot })?.publication)
        .toMatchObject({ status: 'succeeded', headSha: HEAD });
    },
  );

  it('native notification-only failure preserves incumbent successful publication', async () => {
    const f = fixture(24961);
    const result = await startPackReview({
      ...f.input, fixtureWorkerNotifier: async () => { throw new Error('native notifier down'); },
      fixtureRequiredStatusReader: async () => { throw new Error('native must not read status'); },
    });
    expect(result).toMatchObject({ ok: true, reason: 'completed', httpStatus: 201 });
    expect(result).not.toHaveProperty('publicationVerified');
    expect(f.writes).toEqual(['pending', 'success']);
  });

  it('native failed required-status POST retains existing no-retry delivery behavior', async () => {
    const f = fixture(24963);
    let failed = false;
    const reader = vi.fn(async () => { throw new Error('native status reader must not be used'); });
    const result = await startPackReview({
      ...f.input, fixtureRequiredStatusReader: reader,
      fixtureRequiredStatusWriter: async (request) => {
        f.writes.push(request.state);
        if (request.state === 'success' && !failed) {
          failed = true;
          throw new Error('native status authorization denied');
        }
      },
    });
    expect(result).toMatchObject({
      ok: true, created: true, reason: 'completed_with_delivery_failures', httpStatus: 201,
    });
    expect(result).not.toHaveProperty('publicationVerified');
    expect(f.writes).toEqual(['pending', 'success']);
    expect(reader).not.toHaveBeenCalled();
    expect(getPackReviewRun(String(result.runId), { projectId: 'orchestrator-pack', storeRoot: f.storeRoot })
      ?.deliveryOutcomes.requiredStatus?.state).toBe('failed');
  });

  it('native accepted status is not changed by later observed external status drift', async () => {
    const f = fixture(24964);
    let externalStatus: string | undefined;
    const reader = vi.fn(async () => externalStatus);
    const result = await startPackReview({
      ...f.input, fixtureRequiredStatusReader: reader,
      fixtureRequiredStatusWriter: async (request) => {
        f.writes.push(request.state);
        externalStatus = request.state === 'success' ? 'error' : request.state;
      },
    });
    expect(result).toMatchObject({ ok: true, reason: 'completed', httpStatus: 201 });
    expect(result).not.toHaveProperty('publicationVerified');
    expect(reader).not.toHaveBeenCalled();
    expect(f.writes).toEqual(['pending', 'success']);
    expect(externalStatus).toBe('error');
  });

  it.each(['codex', 'claude'] as const)(
    'native %s journaled resume does not read or republish status beyond the incumbent channels',
    async (reviewer) => {
      const f = fixture(24966, reviewer);
      const seed = createPackReviewRun({
        projectId: 'orchestrator-pack', storeRoot: f.storeRoot,
        prNumber: f.input.prNumber, headSha: HEAD,
        trustedPackRoot: process.cwd(), sourceRepoRoot: process.cwd(),
        canonicalRepository: 'chetwerikoff/orchestrator-pack',
        resolvedReviewer: reviewer,
      }).run;
      const now = '2026-10-11T00:00:00.000Z';
      updatePackReviewRun(seed.id, {
        status: 'reviewing', latestRunStatus: 'reviewing',
        reviewVerdict: 'clean', findingCount: 0, findings: [],
        journalOutcome: {
          state: 'persisted', reason: 'verdict_persisted',
          recordedAtUtc: now, idempotencyKey: `verdict:${seed.id}:${HEAD}`, attempts: 1,
        },
        githubReviewId: 249602, githubReviewUrl: 'fixture://review/249602',
        githubReviewEvent: 'COMMENT',
        deliveryOutcomes: {
          githubComment: {
            state: 'succeeded', reason: 'comment_posted',
            recordedAtUtc: now, idempotencyKey: `github-comment:${seed.id}:${HEAD}`,
          },
        },
      }, { projectId: 'orchestrator-pack', storeRoot: f.storeRoot });
      const reader = vi.fn(async () => { throw new Error('native resume must not read status'); });
      const resumed = await startPackReview({ ...f.input, fixtureRequiredStatusReader: reader });
      expect(resumed).toMatchObject({
        ok: true, created: false, reused: true, recovered: true,
        reason: 'resumed_journaled_delivery', deliveryReason: 'completed',
        httpStatus: 200,
      });
      expect(resumed).not.toHaveProperty('publicationVerified');
      expect(reader).not.toHaveBeenCalled();
      expect(f.writes).toEqual(['success']);
      expect(readPackReviewAuthority(f.input.prNumber, { storeRoot: f.storeRoot })?.publication)
        .toMatchObject({ status: 'succeeded', headSha: HEAD });
    },
  );
});


describe('Issue #2537 linked Issue title and body tier authority', () => {
  const fenced = (tier: string) => `\`\`\`complexity-tier\ntier: ${tier}\n\`\`\``;

  it('takes the higher valid linked-Issue tier in both disagreement directions', () => {
    expect(parseAuthoritativeTier(fenced('T2'), '[T3] Actual linked Issue')).toBe('T3');
    expect(parseAuthoritativeTier(fenced('T3'), '[T2] Actual linked Issue')).toBe('T3');
    expect(parseAuthoritativeTier(fenced('T1'), '2537 — [T2] Actual Issue')).toBe('T2');
    expect(parseAuthoritativeTier(fenced('T2'), '2537 – [T3] Actual Issue')).toBe('T3');
    expect(parseAuthoritativeTier(fenced('T1'), '[T1] Actual Issue')).toBe('T1');
  });

  it('honors valid missing tiers without inventing a title or interpreting prose', () => {
    expect(parseAuthoritativeTier('No fenced tier.', '[T1] Bare title')).toBe('T1');
    expect(parseAuthoritativeTier(fenced('T1'), 'Markerless linked Issue')).toBe('T1');
    expect(parseAuthoritativeTier('Ordinary body', 'Markerless linked Issue')).toBe('T2');
    expect(parseAuthoritativeTier('Ordinary body [T3] tier T3', 'A title with later [T3]'))
      .toBe('T2');
    expect(parseAuthoritativeTier('No tier here', '2537 — [T2] Normal Issue')).toBe('T2');
    expect(parseAuthoritativeTier('No tier here', '[T3] A real Issue')).toBe('T3');
    expect(parseAuthoritativeTier('No tier here', '[Task] Normal labeled Issue')).toBe('T2');
    expect(parseAuthoritativeTier('No tier here')).toBe('T2');
    expect(parseAuthoritativeTier('<!-- ARCH tier T3 -->', 'Markerless linked Issue')).toBe('T2');
    expect(parseAuthoritativeTier('no authority', 'Title with incidental [T3]')).toBe('T2');
    expect(parseAuthoritativeTier('no authority', '[T1] Simple')).toBe('T1');
  });

  it('does not allow skip-line to erase an explicitly higher fenced tier', () => {
    const body = ['```complexity-tier', 'tier: T3', 'skip-line: true', '```'].join('\n');
    expect(parseAuthoritativeTier(body, '[T1] Real Issue')).toBe('T3');
  });

  it('rejects malformed leading title markers and malformed fenced tiers', () => {
    expect(() => parseAuthoritativeTier(fenced('T2'), '[T4] Unsupported'))
      .toThrow('title tier marker is malformed');
    expect(() => parseAuthoritativeTier(fenced('T1'), '[T3 Not Closed'))
      .toThrow('title tier marker is malformed');
    expect(() => parseAuthoritativeTier(fenced('T4'), '[T3] Looks valid'))
      .toThrow('authoritative Issue tier is invalid');
    expect(() => parseAuthoritativeTier('```complexity-tier\ntier: T2', '[T3] Valid title'))
      .toThrow('authoritative Issue tier is invalid');
    for (const opener of ['```complexity-tier draft', '```complexity-tier extra']) {
      expect(() => parseAuthoritativeTier([opener, 'tier: T3', '```'].join('\n'), '[T2] Lower title'))
        .toThrow('authoritative Issue tier is invalid');
    }
  });

  it('fails fresh linked-Issue admission on an unrecognized tier opening rather than freezing T2', async () => {
    for (const [index, suffix] of ['draft', 'extra'].entries()) {
      const root = mkdtempSync(join(tmpdir(), 'pack-review-2537-malformed-'));
      roots.push(root);
      const storeRoot = join(root, 'store');
      setupHarness(storeRoot);
      const prNumber = 253750 + index;
      const rejected = await startPackReview({
        projectId: 'orchestrator-pack', storeRoot, sourceRepoRoot: process.cwd(),
        prNumber, headSha: HEAD,
        fixtureCurrentPrHeadSha: HEAD, fixturePrState: 'OPEN',
        fixturePrBody: `Closes #${prNumber}`,
        fixtureRepoSlug: 'chetwerikoff/orchestrator-pack', fixtureIssueNumber: prNumber,
        fixtureIssueTitle: '[T2] Real lower linked title',
        fixtureIssueBody: ['```complexity-tier ' + suffix, 'tier: T3', '```'].join('\n'),
        fixtureReviewStdout: cleanPayload(), fixtureGithubReviewId: 2537501 + index,
      });
      expect(rejected).toMatchObject({ ok: false, created: false });
      expect(String(rejected.reason)).toContain('tier');
      expect(readPackReviewAuthority(prNumber, { storeRoot })?.cycle?.consumedRoundOrdinals ?? [])
        .toEqual([]);
    }
  });

  it('uses independently authored higher title to freeze cap 2 and publishes pending after clean ordinal one', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pack-review-2537-title-cap-'));
    roots.push(root);
    const storeRoot = join(root, 'store');
    setupHarness(storeRoot);
    const statuses: string[] = [];
    const prNumber = 25371;
    const result = await startPackReview({
      projectId: 'orchestrator-pack', storeRoot, sourceRepoRoot: process.cwd(),
      prNumber, headSha: HEAD,
      fixtureCurrentPrHeadSha: HEAD, fixturePostReviewHeadSha: HEAD,
      fixturePrState: 'OPEN', fixturePrBody: 'Closes #25371',
      fixturePostReviewPrBody: 'Closes #25371',
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
      fixtureIssueNumber: 25371,
      fixtureIssueTitle: '25371 — [T3] independently authored title',
      fixtureIssueBody: fenced('T2'),
      fixtureReviewStdout: cleanPayload(),
      fixtureGithubReviewId: 2537101,
      fixtureRequiredStatusWriter: async (request) => { statuses.push(request.state); },
      fixtureWorkerNotifier: async () => ({ state: 'delivered' as const, reason: 'fixture' }),
    });
    expect(result).toMatchObject({ ok: true, created: true });
    const authority = readPackReviewAuthority(prNumber, { storeRoot });
    expect(authority?.cycle).toMatchObject({
      frozenTier: 'T3', frozenCap: 2, state: 'open',
      consumedRoundOrdinals: [1],
    });
    expect(authority?.cycle?.reviewStageComplete).not.toBe(true);
    expect(statuses.at(-1)).toBe('pending');
  });
});


describe('Issue #2537 promoted T2-at-cap second-round required CI gate', () => {
  it.each([false, true])('denies round two until exact descendant CI is green (concurrent promotion=%s)', async (race) => {
    const root = mkdtempSync(join(tmpdir(), 'pack-review-2537-ci-'));
    roots.push(root);
    const storeRoot = join(root, 'store');
    setupHarness(storeRoot);
    const prNumber = 25372;
    const reviewed = '1'.repeat(40);
    const descendant = '2'.repeat(40);
    const base = {
      projectId: 'orchestrator-pack', storeRoot, sourceRepoRoot: process.cwd(),
      prNumber, claimMode: 'preacquired' as const,
      fixturePrState: 'OPEN' as const, fixturePrBody: `Closes #${prNumber}`,
      fixturePostReviewPrBody: `Closes #${prNumber}`,
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
      fixtureIssueNumber: prNumber,
      fixtureReviewerLayerOverrides: { Process: 'codex', User: 'codex' },
      fixtureEmulateWin32Selector: true,
      fixtureRequiredStatusWriter: async () => {},
      fixtureWorkerNotifier: async () => ({ state: 'delivered' as const, reason: 'fixture' }),
    };
    const first = await startPackReview({
      ...base, headSha: reviewed,
      fixtureCurrentPrHeadSha: reviewed, fixturePostReviewHeadSha: reviewed,
      fixtureIssueTitle: '[T2] Original linked Issue',
      fixtureIssueBody: '```complexity-tier\ntier: T2\n```',
      fixtureReviewStdout: JSON.stringify({ verdict: 'findings', findingCount: 1,
        findings: [{ severity: 'blocking', title: 'fix before round two' }] }),
      fixtureGithubReviewId: 2537201,
    });
    expect(first).toMatchObject({ ok: true, created: true });
    const historicCycle = readPackReviewAuthority(prNumber, { storeRoot })!.cycle!;
    expect(historicCycle).toMatchObject({
      frozenTier: 'T2', frozenCap: 1, state: 'at_cap_open_findings',
      consumedRoundOrdinals: [1],
    });
    const issueAmendment = {
      ...base, surface: 'pr2-scheduler', headSha: descendant,
      fixtureCurrentPrHeadSha: descendant, fixturePostReviewHeadSha: descendant,
      fixtureReviewCompareStatus: 'ahead',
      fixtureIssueTitle: '[T3] Promoted linked Issue',
      fixtureIssueBody: '```complexity-tier\ntier: T3\n```',
      fixtureReviewStdout: cleanPayload(), fixtureGithubReviewId: 2537202,
      fixtureRequiredCiPolicy: { contexts: ['CI'] },
      fixtureRequiredCiChecks: [] as Array<{name: string; state: string}>,
    };
    if (race) {
    // A separate invocation can promote the very same authority after the
    // caller observes a capped terminal but before the scoped settlement read.
    // Use the real state producer to construct the successor, then publish its
    // exact bytes at that read boundary in the isolated test store.
    const capped = readPackReviewAuthority(prNumber, { storeRoot })!;
    const observed = observePackReviewHead({ prNumber, expectedTransitionSeq: capped.transitionSeq,
      headSha: descendant, options: { storeRoot } });
    const path = join(storeRoot, 'authority', 'pr-' + prNumber + '.json');
    const originalBytes = readFileSync(path);
    const promoted = reconcilePackReviewTier({ prNumber, tier: 'T3', startedRunExists: true,
      options: { storeRoot } });
    const successorBytes = readFileSync(path, 'utf8');
    writeFileSync(path, originalBytes);
    const originalRuns = listPackReviewRuns({ projectId: 'orchestrator-pack', storeRoot });
    concurrentAuthority.path = path;
    concurrentAuthority.replacement = successorBytes;
    concurrentAuthority.hits = 0;
    try {
      const raced = await startPackReview({ ...issueAmendment, fixtureIssueTitle: '[T2] Original linked Issue',
        fixtureIssueBody: '```complexity-tier\ntier: T2\n```' });
      expect(raced, JSON.stringify(raced)).toMatchObject({
        ok: false, created: false, reused: true, finalCapProgress: true,
        reason: 'final_cap_delta_incumbent_observation_required', prNumber, headSha: descendant,
        cycleId: promoted.cycle!.cycleId, nextAction: expect.stringContaining('successor cycle'),
      });
      expect(concurrentAuthority.hits).toBe(1);
      expect(raced).not.toHaveProperty('refusalMeasurement');
      expect(readPackReviewAuthority(prNumber, { storeRoot })).toEqual(promoted);
      expect(promoted.transitionSeq).toBeGreaterThan(observed.transitionSeq);
      expect(listPackReviewRuns({ projectId: 'orchestrator-pack', storeRoot })).toEqual(originalRuns);
      expect(listPackReviewFinalCapRefusals({ projectId: 'orchestrator-pack', storeRoot })).toEqual([]);
    } finally { concurrentAuthority.path = ''; }
    }
    const absent = await startPackReview(issueAmendment);
    expect(absent).toMatchObject({
      ok: false, created: false, reason: 'required_ci_not_green_for_current_head',
    });
    const amended = readPackReviewAuthority(prNumber, { storeRoot })!.cycle!;
    expect(amended).toMatchObject({
      cycleId: historicCycle.cycleId, frozenTier: 'T3', frozenCap: 2,
      state: race ? 'open_findings' : 'open', consumedRoundOrdinals: [1],
    });
    const checks = [{ name: 'CI', state: 'SUCCESS' }];
    for (const negative of [
      { fixtureRequiredCiChecks: [{ name: 'CI', state: 'PENDING' }] },
      { fixtureRequiredCiChecks: [{ name: 'CI', state: 'FAILURE' }] },
      { fixtureRequiredCiChecks: checks, fixtureRequiredCiPostProjectionHead: reviewed },
      { fixtureRequiredCiChecks: checks, fixtureRequiredCiPostProjectionBase: 'other-base' },
      { fixtureRequiredCiChecks: checks, fixtureRequiredCiHeadAfterGate: reviewed },
    ]) {
      const result = await startPackReview({ ...issueAmendment, ...negative });
      expect(result).toMatchObject({
        ok: false, created: false, reason: 'required_ci_not_green_for_current_head',
      });
      expect(readPackReviewAuthority(prNumber, { storeRoot })!.cycle!.consumedRoundOrdinals)
        .toEqual([1]);
    }
    const admitted = await startPackReview({
      ...issueAmendment, fixtureRequiredCiChecks: checks,
    });
    expect(admitted).toMatchObject({ ok: true, created: true });
    expect(readPackReviewAuthority(prNumber, { storeRoot })!.cycle).toMatchObject({
      cycleId: historicCycle.cycleId, frozenTier: 'T3', frozenCap: 2,
      consumedRoundOrdinals: [1, 2], reviewStageComplete: true,
    });
  });
});


/** Synthetic historical checkpoint: older logical cycles kept advisory findings
 * at cap even though the GitHub success status had already been published.
 * Current tiered runs must NOT recreate this state through normal review.
 */
function restoreHistoricalAdvisoryAtCap(prNumber: number, storeRoot: string): void {
  const file = join(storeRoot, 'authority', `pr-${prNumber}.json`);
  const historical = readPackReviewAuthority(prNumber, { storeRoot });
  if (!historical?.cycle || historical.cycle.state !== 'closed'
      || historical.cycle.consumedRoundOrdinals?.length !== historical.cycle.frozenCap) {
    throw new Error('expected completed synthetic advisory cycle before historic restoration');
  }
  historical.cycle.state = 'at_cap_open_findings';
  delete historical.cycle.closedAtUtc;
  delete historical.cycle.reviewStageComplete;
  delete historical.cycle.reviewStageCompletedAtUtc;
  historical.cycle.atCapHash = createHash('sha256').update(stableJson({
    cycleId: historical.cycle.cycleId,
    frozenCap: historical.cycle.frozenCap,
    consumedRoundOrdinals: historical.cycle.consumedRoundOrdinals,
  })).digest('hex');
  writeFileSync(file, JSON.stringify(historical));
  expect(readPackReviewAuthority(prNumber, { storeRoot })?.cycle?.state)
    .toBe('at_cap_open_findings');
}

describe('Issue #2537 historical first-round status readback', () => {
  it('repairs old same-head cap-one success to pending without starting another reviewer', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pack-review-2537-old-success-'));
    roots.push(root);
    const storeRoot = join(root, 'store');
    setupHarness(storeRoot);
    const prNumber = 25373;
    const statuses: string[] = [];
    let currentStatus: string | undefined;
    const common = {
      projectId: 'orchestrator-pack', storeRoot, sourceRepoRoot: process.cwd(),
      prNumber, headSha: HEAD, claimMode: 'preacquired' as const,
      fixtureCurrentPrHeadSha: HEAD, fixturePostReviewHeadSha: HEAD,
      fixturePrState: 'OPEN' as const,
      fixturePrBody: `Closes #${prNumber}`, fixturePostReviewPrBody: `Closes #${prNumber}`,
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack', fixtureIssueNumber: prNumber,
      fixtureReviewerLayerOverrides: { Process: 'codex', User: 'codex' },
      fixtureEmulateWin32Selector: true,
      fixtureRequiredStatusReader: async () => currentStatus,
      fixtureRequiredStatusWriter: async (request: { state: string }) => {
        currentStatus = request.state; statuses.push(request.state);
      },
      fixtureWorkerNotifier: async () => ({ state: 'delivered' as const, reason: 'fixture' }),
    };
    const first = await startPackReview({
      ...common,
      fixtureIssueTitle: '[T2] Original Issue title',
      fixtureIssueBody: '```complexity-tier\ntier: T2\n```',
      fixtureReviewStdout: JSON.stringify({
        verdict: 'findings', findingCount: 1,
        findings: [{ severity: 'warning', title: 'non-blocking note' }],
      }),
      fixtureGithubReviewId: 2537301,
    });
    expect(first).toMatchObject({ ok: true, created: true });
    expect(currentStatus).toBe('success');
    restoreHistoricalAdvisoryAtCap(prNumber, storeRoot);
    const original = readPackReviewAuthority(prNumber, { storeRoot })!;
    expect(original.cycle).toMatchObject({ frozenTier: 'T2', frozenCap: 1,
      state: 'at_cap_open_findings', consumedRoundOrdinals: [1] });
    const runId = original.terminal!.runId;
    const old = getPackReviewRun(runId, { projectId: 'orchestrator-pack', storeRoot })!;
    expect(old.logicalRoundCap).toBe(1);
    expect(old.logicalRoundOrdinal).toBe(1);
    const reentered = await startPackReview({
      ...common,
      fixtureIssueTitle: '[T3] Amended linked Issue',
      fixtureIssueBody: '```complexity-tier\ntier: T3\n```',
      fixtureReviewStdout: cleanPayload(), fixtureGithubReviewId: 2537302,
    });
    expect(reentered).toMatchObject({
      ok: false, created: false, reason: 'prior_round_findings_unresolved',
    });
    const current = readPackReviewAuthority(prNumber, { storeRoot })!;
    expect(current.cycle).toMatchObject({
      cycleId: original.cycle!.cycleId, frozenTier: 'T3', frozenCap: 2,
      state: 'open_findings', consumedRoundOrdinals: [1],
    });
    expect(currentStatus).toBe('pending');
    expect(statuses).toContain('success');
    expect(statuses.at(-1)).toBe('pending');
    const historical = getPackReviewRun(runId, { projectId: 'orchestrator-pack', storeRoot })!;
    expect(historical.logicalRoundCap).toBe(1);
    expect(historical.logicalRoundOrdinal).toBe(1);
    expect(historical.reviewRound?.tier).toBeUndefined();
  });
});


describe('Issue #2537 in-flight first-round escalation', () => {
  it('raises persisted T2 cap one before clean terminal while preserving the native run and publishing pending', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pack-review-2537-inflight-'));
    roots.push(root);
    const storeRoot = join(root, 'store');
    setupHarness(storeRoot);
    const prNumber = 25374;
    const statuses: string[] = [];
    const messages: string[] = [];
    let currentStatus: string | undefined;
    const reader = vi.fn(async (head: string) => {
      expect(head).toBe(HEAD);
      return currentStatus;
    });
    let armedRunId = '';
    const input = {
      projectId: 'orchestrator-pack', storeRoot, sourceRepoRoot: process.cwd(),
      prNumber, headSha: HEAD, claimMode: 'preacquired' as const,
      fixtureCurrentPrHeadSha: HEAD, fixturePostReviewHeadSha: HEAD,
      fixturePrState: 'OPEN' as const,
      fixturePrBody: `Closes #${prNumber}`,
      fixturePostReviewPrBody: `Closes #${prNumber}`,
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack', fixtureIssueNumber: prNumber,
      fixtureIssueTitle: '[T2] Original linked Issue',
      fixtureIssueBody: '```complexity-tier\ntier: T2\n```',
      fixtureReviewStdout: cleanPayload(), fixtureGithubReviewId: 2537401,
      fixtureReviewerLayerOverrides: { Process: 'codex', User: 'codex' },
      fixtureEmulateWin32Selector: true,
      fixtureRequiredStatusReader: reader,
      fixtureRequiredStatusWriter: async (request: {state: string}) => {
        statuses.push(request.state); currentStatus = request.state;
      },
      fixtureWorkerNotifier: async (request: {message: string}) => {
        messages.push(request.message);
        return { state: 'delivered' as const, reason: 'fixture' };
      },
      fixtureAfterNativeInitialArmed: async (run: PackReviewRunRecord) => {
        armedRunId = run.id;
        expect(run.logicalRoundOrdinal).toBe(1);
        expect(run.logicalRoundCap).toBe(1);
        input.fixtureIssueTitle = '[T3] Real Issue amended during round one';
        input.fixtureIssueBody = '```complexity-tier\ntier: T3\n```';
      },
    };
    const first = await startPackReview(input);
    expect(first).toMatchObject({
      ok: true, created: true, runId: armedRunId,
      publicationVerified: true, requiredStatusState: 'pending',
    });
    const authority = readPackReviewAuthority(prNumber, { storeRoot });
    expect(authority?.cycle).toMatchObject({
      frozenTier: 'T3', frozenCap: 2, state: 'open',
      consumedRoundOrdinals: [1],
    });
    expect(authority?.cycle?.reviewStageComplete).not.toBe(true);
    expect(statuses.at(-1)).toBe('pending');
    expect(messages).toEqual([expect.stringContaining('Pack-review status: pending')]);
    expect(messages[0]).not.toContain('Pack-review status: success');
    expect(reader).toHaveBeenCalledWith(HEAD);
    expect(getPackReviewRun(armedRunId, { projectId: 'orchestrator-pack', storeRoot }))
      .toMatchObject({ logicalRoundOrdinal: 1, logicalRoundCap: 1,
        accountingVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION });
  });
});

describe('Issue #2537 scoped final-cap promotion and status integrity', () => {
  async function seed(prNumber: number) {
    const root = mkdtempSync(join(tmpdir(), 'pack-review-2537-finalcap-'));
    roots.push(root);
    const storeRoot = join(root, 'store');
    setupHarness(storeRoot);
    const statuses: string[] = [];
    let published: string | undefined;
    const writer = async (request: {state: string}) => {
      published = request.state;
      statuses.push(request.state);
    };
    const first = await startPackReview({
      projectId: 'orchestrator-pack', storeRoot, sourceRepoRoot: process.cwd(),
      prNumber, headSha: HEAD, claimMode: 'preacquired',
      fixtureCurrentPrHeadSha: HEAD, fixturePostReviewHeadSha: HEAD,
      fixturePrState: 'OPEN', fixturePrBody: `Closes #${prNumber}`,
      fixturePostReviewPrBody: `Closes #${prNumber}`,
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack', fixtureIssueNumber: prNumber,
      fixtureIssueTitle: '[T2] Original linked Issue',
      fixtureIssueBody: '```complexity-tier\ntier: T2\n```',
      fixtureReviewerLayerOverrides: { Process: 'codex', User: 'codex' },
      fixtureEmulateWin32Selector: true,
      fixtureReviewStdout: JSON.stringify({ verdict: 'findings', findingCount: 1,
        findings: [{ severity: 'warning', title: 'historical nonblocking finding' }] }),
      fixtureGithubReviewId: prNumber,
      fixtureRequiredStatusWriter: writer,
      fixtureWorkerNotifier: async () => ({ state: 'delivered' as const, reason: 'fixture' }),
    });
    expect(first).toMatchObject({ ok: true, created: true });
    restoreHistoricalAdvisoryAtCap(prNumber, storeRoot);
    const authority = readPackReviewAuthority(prNumber, { storeRoot })!;
    expect(authority.cycle).toMatchObject({
      frozenTier: 'T2', frozenCap: 1, state: 'at_cap_open_findings',
      consumedRoundOrdinals: [1],
    });
    expect(published).toBe('success');
    return { storeRoot, authority, statuses, writer, getPublished: () => published };
  }

  function promotedInput(prNumber: number, seedState: Awaited<ReturnType<typeof seed>>) {
    return {
      projectId: 'orchestrator-pack', storeRoot: seedState.storeRoot,
      sourceRepoRoot: process.cwd(), repoSlug: 'chetwerikoff/orchestrator-pack',
      prNumber, immediate: true,
      fixtureCurrentPrHeadSha: HEAD, fixturePrState: 'OPEN',
      fixturePrMerged: false, fixturePrBody: `Closes #${prNumber}`,
      fixtureIssueNumber: prNumber, fixtureIssueTitle: '[T3] Raised linked Issue',
      fixtureIssueBody: '```complexity-tier\ntier: T3\n```',
      fixtureRequiredStatusWriter: seedState.writer,
      fixtureRequiredStatusReader: async (head: string) => {
        expect(head).toBe(HEAD);
        return seedState.getPublished();
      },
    };
  }

  it.each([
    { label: 'merged PR', override: { fixturePrState: 'CLOSED', fixturePrMerged: true } },
    { label: 're-linked Issue', override: { fixturePrBody: 'Closes #999999' } },
    { label: 'changed PR head', override: { fixtureCurrentPrHeadSha: 'b'.repeat(40) } },
  ])('does not promote a historical cap-one cycle for a $label', async ({ override }) => {
    const prNumber = 253760 + (override.fixturePrBody ? 1 : override.fixtureCurrentPrHeadSha ? 2 : 0);
    const seeded = await seed(prNumber);
    const result = await reconcileStalePackReviewRuns({ ...promotedInput(prNumber, seeded), ...override });
    expect(result.results).toEqual(expect.arrayContaining([
      expect.objectContaining({
        reason: override.fixturePrMerged
          ? 'merged_pr_metadata_unverified'
          : 'final_cap_promotion_pr_binding_unverified',
        settled: false,
      }),
    ]));
    const after = readPackReviewAuthority(prNumber, { storeRoot: seeded.storeRoot })!;
    expect(after.cycle).toMatchObject({
      cycleId: seeded.authority.cycle!.cycleId, frozenTier: 'T2',
      frozenCap: 1, state: 'at_cap_open_findings', consumedRoundOrdinals: [1],
    });
    expect(seeded.getPublished()).toBe('success');
    expect(seeded.statuses).toEqual(['pending', 'success']);
  });

  it('repairs historical same-head success after a verified final-cap raise and independently reads pending', async () => {
    const prNumber = 253764;
    const seeded = await seed(prNumber);
    const runId = seeded.authority.terminal!.runId;
    const result = await reconcileStalePackReviewRuns(promotedInput(prNumber, seeded));
    expect(result.results).toEqual(expect.arrayContaining([
      expect.objectContaining({ reason: 'prior_round_findings_unresolved_after_promotion' }),
      expect.objectContaining({ runId, reason: 'promoted_current_head_pending_verified' }),
    ]));
    const current = readPackReviewAuthority(prNumber, { storeRoot: seeded.storeRoot })!;
    expect(current.cycle).toMatchObject({
      cycleId: seeded.authority.cycle!.cycleId, frozenTier: 'T3',
      frozenCap: 2, state: 'open_findings', consumedRoundOrdinals: [1],
    });
    expect(current.cycle?.reviewStageComplete).not.toBe(true);
    expect(seeded.statuses).toEqual(['pending', 'success', 'pending']);
    expect(seeded.getPublished()).toBe('pending');
    expect(getPackReviewRun(runId, { projectId: 'orchestrator-pack', storeRoot: seeded.storeRoot }))
      .toMatchObject({ logicalRoundCap: 1, logicalRoundOrdinal: 1 });
  });
});

describe('Issue #2573 complete-slot persisted JSON reconciliation', () => {
  const repository = 'chetwerikoff/orchestrator-pack';
  const prNumber = 257301;
  const issueBody = '# Synthetic pathless-source review';
  const rawPathlessFinding = JSON.stringify({
    findings: [{
      type: 'quality',
      code: 'GPT-2573-PATHLESS',
      severity: 'blocking',
      path: null,
      summary: 'A source finding without a file path',
      source: 'gpt-browser',
    }],
  });

  async function fixture(mode: 'findings' | 'clean' | 'advisory' = 'findings', tier: 'T1' | 'T3' = 'T1') {
    const boundBody = tier === 'T3' ? issueBody + '\n\n```complexity-tier\ntier: T3\n```' : issueBody;
    const root = mkdtempSync(join(tmpdir(), 'pack-review-2573-persisted-json-'));
    roots.push(root);
    const storeRoot = join(root, 'store');
    setupHarness(storeRoot);
    process.env.PACK_REVIEWER = 'gpt';
    process.env.PACK_REVIEW_BOUND_REVIEWER = 'gpt';

    const mapped = mapGptReplyToReviewPayload(rawPathlessFinding);
    expect(mapped).toMatchObject({ verdict: 'findings', findingCount: 1 });
    expect(Object.prototype.hasOwnProperty.call(mapped.findings[0], 'filePath')).toBe(true);
    expect(mapped.findings[0]!.filePath).toBeUndefined();

    const options = { projectId: 'orchestrator-pack', storeRoot };
    const authority = initializePackReviewAuthority({
      prNumber, headSha: HEAD, tier,
      capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION, options: { storeRoot },
    });
    const round: PackReviewGptRoundRecord = {
      schema: 'pack-review-gpt-round/v1',
      reviewer: 'gpt',
      tier,
      roundOrdinal: 1,
      cardinality: 3,
      issueNumber: prNumber,
      boundIssueSnapshotDigest: computeBoundIssueSnapshotHash(boundBody),
      sourceSlots: [1, 2, 3].map((ordinal) => ({
        slotId: 'source-' + String(ordinal).padStart(2, '0'),
        ordinal,
        lifecycle: 'planned' as const,
      })),
    };
    const run = createPackReviewRun({
      ...options, prNumber, headSha: HEAD,
      trustedPackRoot: process.cwd(), sourceRepoRoot: process.cwd(),
      canonicalRepository: repository,
      reviewCycleId: authority.cycle!.cycleId,
      logicalRoundOrdinal: 1, logicalRoundCap: tier === 'T3' ? 2 : 1,
      resolvedReviewer: 'gpt', automaticBudgetDisposition: 'consume',
      linkedSessionId: tier === 'T3' ? '' : 'synthetic-class-b-owner',
      reviewRound: round,
    }).run;

    const comments: PackGptSourceGithubComment[] = [];
    const transport: PackGptSourceCommentTransport = {
      resolveActorLogin: async () => 'synthetic-gpt-reviewer',
      listComments: async () => [...comments],
      getComment: async (id) => {
        const comment = comments.find((item) => item.id === id);
        if (!comment) throw new Error('missing original synthetic source comment');
        return comment;
      },
    };
    const sourceSlots = await Promise.all(round.sourceSlots.map(async (slot, index) => {
      const invocationId = '25732573-2573-4257-8257-' + String(index + 1).padStart(12, '0');
      const identity: PackGptSourceIdentity = {
        repository, prNumber, headSha: HEAD, runId: run.id,
        slotId: slot.slotId, invocationId,
      };
      const commentId = 25730100 + index;
      comments.push({
        id: commentId,
        body: formatPackGptSourceCommentEnvelope(
          identity, index === 0 && mode !== 'clean'
            ? (mode === 'advisory'
              ? rawPathlessFinding.replace('"severity":"blocking"', '"severity":"non-blocking"')
              : rawPathlessFinding)
            : 'NO_FINDINGS',
        ),
        url: 'https://github.com/' + repository + '/pull/' + prNumber + '#issuecomment-' + commentId,
        issueUrl: 'https://api.github.com/repos/' + repository + '/issues/' + prNumber,
        actorLogin: 'synthetic-gpt-reviewer',
        createdAt: '2026-10-14T00:00:00Z',
        updatedAt: '2026-10-14T00:00:00Z',
      });
      const witnessed = await resolvePackGptSourceComment({ identity, transport });
      if (witnessed.kind !== 'credentialed') throw new Error('synthetic source was not credentialed');
      return {
        ...slot, lifecycle: 'terminal' as const, invocationId,
        attemptOrdinal: 1, admissionStartedAtUtc: '2026-10-14T00:00:00Z',
        terminalClass: index === 0 && mode !== 'clean' ? 'complete_findings' : 'complete_clean',
        terminalResult: {
          schema: 'turn-result/v1', state: 'ok', scope: 'none',
          cause: 'github_source_comment_credentialed',
          invocation_id: invocationId, send_count: 1,
          source_comment_authority: 'credentialed_github',
          source_comment_receipt: witnessed.receipt,
        },
        payload: witnessed.payload,
      };
    }));
    updatePackReviewRun(run.id, {
      status: 'reviewing', latestRunStatus: 'reviewing',
      runnerPid: 2147483647,
      reviewRound: { ...round, sourceSlots },
    }, options);

    const restored = getPackReviewRun(run.id, options)!;
    const storedPayload = restored.reviewRound!.sourceSlots[0]!.payload as {
      verdict: string; findings: Array<{ filePath?: string; body: string }>;
    };
    if (mode !== 'clean') {
      expect(storedPayload.verdict).toBe('findings');
      expect(storedPayload.findings[0]!.body).toContain('path: (none)');
      expect(Object.prototype.hasOwnProperty.call(storedPayload.findings[0], 'filePath')).toBe(false);
    } else expect(storedPayload.verdict).toBe('clean');
    const originalBody = comments[0]!.body;
    const originalReceipt = (restored.reviewRound!.sourceSlots[0]!.terminalResult as {
      source_comment_receipt: Record<string, unknown>;
    }).source_comment_receipt;

    const reviews: Array<{
      id: number; state: string; userLogin: string; submittedAt: string;
      body: string; commitId: string; url: string;
    }> = [];
    let currentStatus: string | undefined;
    const statuses: string[] = [];
    const notify = vi.fn(async () => ({ state: 'delivered' as const, reason: 'fixture' }));
    const bindClaim = (liveHolder = false) => {
      const claim = acquireReviewStartClaim({ projectId: options.projectId, prNumber, headSha: HEAD,
        surface: 'class-b-dead-runner', startReason: 'manual', reviewRuns: [],
        holderContext: { pid: liveHolder ? process.pid : 2147483647 } });
      expect(claim.acquired).toBe(true);
      expect(bindReviewStartClaimToInitiatingRun(claim, run.id, options)).toMatchObject({ ok: true });
      if (tier !== 'T3') updatePackReviewRun(run.id, { workerNotificationBinding: {
        schemaVersion: 1, runtime: 'orca', id: 'synthetic-worker', generation: 'synthetic-generation',
        workspacePath: process.cwd(), headSha: HEAD,
      } } as unknown as Partial<PackReviewRunRecord>, options);
      return claim;
    };
    const reconcile = () => reconcileStalePackReviewRuns({
      ...options, sourceRepoRoot: process.cwd(), repoSlug: repository,
      prNumber, immediate: true, fixtureCurrentPrHeadSha: HEAD,
      fixtureGptSourceCommentTransport: transport,
      fixtureGithubReviewTransport: {
        resolveActorLogin: async () => 'synthetic-final-reviewer',
        listReviews: async () => [...reviews],
        postReview: async ({ body, commitId }) => {
          const id = 25730190 + reviews.length;
          const url = 'https://github.com/' + repository + '/pull/' + prNumber + '#pullrequestreview-' + id;
          reviews.push({
            id, state: 'COMMENTED', userLogin: 'synthetic-final-reviewer',
            submittedAt: new Date().toISOString(), body, commitId, url,
          });
          return { id, url };
        },
        dismissReview: async () => {},
      },
      fixtureRequiredStatusReader: async () => currentStatus,
      fixtureRequiredStatusWriter: async (request) => {
        currentStatus = request.state;
        statuses.push(request.state);
      },
      fixtureWorkerNotifier: notify,
      fixturePrBody: `Closes #${prNumber}`,
      fixtureIssueTitle: '[' + tier + '] Synthetic pathless source',
      fixtureIssueBody: boundBody, fixtureIssueNumber: prNumber,
      fixtureChangedPaths: ['scripts/pack-review-runner.ts'],
      fixtureBoundIssueSnapshotBytes: boundBody,
      resolveRepositorySlug: async () => repository,
    });
    return { runId: run.id, storeRoot, options, comments, originalBody, originalReceipt, reviews, statuses, reconcile, notify, bindClaim, transport };
  }

  it.each(['clean', 'findings', 'advisory'] as const)('class B post-exit clean or deliverable findings: %s', async mode => {
    const f = await fixture(mode);
    const claim = f.bindClaim();
    const result = await f.reconcile();
    expect(result.results, JSON.stringify(result)).toContainEqual(expect.objectContaining({
      runId: f.runId, recovered: true, statusReconciled: true,
      claimRelease: { ok: true, outcome: 'released_after_run_terminalized' },
      ownerNotification: expect.objectContaining({ state: 'delivered' }),
    }));
    expect(existsSync(claim.path!)).toBe(false);
    expect(f.statuses.at(-1)).toBe(mode === 'findings' ? 'failure' : 'success');
    const settled = getPackReviewRun(f.runId, f.options);
    expect(settled?.reviewVerdict).toBe(mode === 'clean' ? 'clean' : 'findings');
    if (mode === 'advisory') {
      expect(settled).toMatchObject({ status: 'commented', findingCount: 1,
        reviewRound: { settledSourceCount: 3 },
        deliveryOutcomes: { requiredStatus: { state: 'succeeded' } } });
      expect(readPackReviewAuthority(prNumber, f.options)).toMatchObject({
        terminal: { runId: f.runId, reviewVerdict: 'findings', reviewStatus: 'commented' },
        cycle: { state: 'closed', reviewStageComplete: true },
      });
    }
    expect(f.notify).toHaveBeenCalledTimes(1);
    const writes = f.statuses.length;
    await f.reconcile();
    expect(f.notify).toHaveBeenCalledTimes(1);
    expect(f.statuses).toHaveLength(writes);
    expect(f.reviews).toHaveLength(1);
  });

  it('class B post-exit clean: overlapping reconciles observe the elected owner before terminal and notification', async () => {
    const f = await fixture('clean');
    const claim = f.bindClaim();
    const gate = () => {
      let entered!: () => void;
      let release!: () => void;
      const reached = new Promise<void>(resolve => { entered = resolve; });
      const resume = new Promise<void>(resolve => { release = resolve; });
      return { reached, release, pause: async () => { entered(); await resume; } };
    };
    const census = gate();
    const notification = gate();
    const list = f.transport.listComments;
    vi.spyOn(f.transport, 'listComments').mockImplementationOnce(async () => {
      await census.pause();
      return list();
    });
    f.notify.mockImplementationOnce(async () => {
      await notification.pause();
      return { state: 'delivered' as const, reason: 'fixture' };
    });
    const winner = f.reconcile();
    const waitForGate = (reached: Promise<void>) => Promise.race([
      reached,
      winner.then(result => { throw new Error('recovery returned before gate: ' + JSON.stringify(result)); }),
    ]);
    const expectObserver = async (generation: string) => {
      const before = readFileSync(claim.path!, 'utf8');
      const observer = await f.reconcile();
      expect(observer.results, JSON.stringify(observer)).toContainEqual(expect.objectContaining({
        runId: f.runId, recovered: false, statusReconciled: false,
        reason: 'post_exit_recovery_incumbent_observation_required',
      }));
      expect(readFileSync(claim.path!, 'utf8')).toBe(before);
      expect(JSON.parse(before).holder.generation).toBe(generation);
    };
    try {
      await waitForGate(census.reached);
      const elected = JSON.parse(readFileSync(claim.path!, 'utf8'));
      expect(elected.holder.generation).not.toBe(claim.claim!.holder.generation);
      expect(elected.holder.pid).toBe(process.pid);
      expect(elected.boundRunId).toBe(f.runId);
      expect(readPackReviewAuthority(prNumber, f.options)?.terminal).toBeUndefined();
      await expectObserver(elected.holder.generation);
      expect(f.reviews).toHaveLength(0);
      census.release();
      await waitForGate(notification.reached);
      expect(f.statuses.at(-1)).toBe('success');
      await expectObserver(elected.holder.generation);
      expect(f.notify).toHaveBeenCalledTimes(1);
    } finally {
      census.release();
      notification.release();
      await winner;
    }
    const result = await winner;
    expect(result.results).toContainEqual(expect.objectContaining({
      runId: f.runId, recovered: true, statusReconciled: true,
      claimRelease: { ok: true, outcome: 'released_after_run_terminalized' },
      ownerNotification: expect.objectContaining({ state: 'delivered' }),
    }));
    expect(existsSync(claim.path!)).toBe(false);
    expect(f.reviews).toHaveLength(1);
    expect(f.statuses).toEqual(['success']);
    expect(f.notify).toHaveBeenCalledTimes(1);
    await f.reconcile();
    expect(f.reviews).toHaveLength(1);
    expect(f.statuses).toEqual(['success']);
    expect(f.notify).toHaveBeenCalledTimes(1);
  });

  it('class B post-exit clean: unbound dead T3 R1 releases before same-head R2 without a success notification', async () => {
    const f = await fixture('clean', 'T3');
    const claim = f.bindClaim();
    const result = await f.reconcile();
    expect(result.results, JSON.stringify(result)).toContainEqual(expect.objectContaining({
      runId: f.runId, recovered: true, statusReconciled: true,
      claimRelease: { ok: true, outcome: 'released_after_run_terminalized' },
    }));
    expect(f.statuses).toEqual(['pending']);
    expect(f.notify).not.toHaveBeenCalled();
    const cycle = readPackReviewAuthority(prNumber, f.options)?.cycle;
    expect(cycle?.consumedRoundOrdinals).toEqual([1]);
    expect(cycle?.reviewStageComplete).not.toBe(true);
    expect(existsSync(claim.path!)).toBe(false);
    const r2 = acquireReviewStartClaim({ projectId: f.options.projectId, prNumber, headSha: HEAD,
      surface: 'class-b-required-r2', startReason: 'fixture-r2', reviewRuns: listPackReviewRuns(f.options) });
    expect(r2.acquired).toBe(true);
    const before = readFileSync(r2.path!, 'utf8');
    await f.reconcile();
    expect(readFileSync(r2.path!, 'utf8')).toBe(before);
    expect(f.reviews).toHaveLength(1);
    expect(f.notify).not.toHaveBeenCalled();
  });

  it('class B post-exit clean: a live claim holder on a dead runner is observed, not taken over', async () => {
    const f = await fixture('clean');
    const claim = f.bindClaim(true);
    const before = readFileSync(claim.path!, 'utf8');
    const authority = readPackReviewAuthority(prNumber, f.options);
    const run = getPackReviewRun(f.runId, f.options);
    const result = await f.reconcile();
    expect(result.results, JSON.stringify(result)).toContainEqual(expect.objectContaining({
      runId: f.runId, recovered: false, statusReconciled: false,
      reason: 'post_exit_recovery_incumbent_observation_required',
    }));
    expect(readFileSync(claim.path!, 'utf8')).toBe(before);
    expect(readPackReviewAuthority(prNumber, f.options)).toEqual(authority);
    expect(getPackReviewRun(f.runId, f.options)).toEqual(run);
    expect(f.reviews).toHaveLength(0);
    expect(f.statuses).toHaveLength(0);
    expect(f.notify).not.toHaveBeenCalled();
  });

  it.each(['before-notification', 'after-notification', 'unknown-notification'] as const)(
    'class B post-exit clean: interrupted durable delivery %s', async interruption => {
      const f = await fixture('clean');
      // Build the actual durable verdict/COMMENT/status via isolated normal
      // reconciliation. Reconstruct the interrupted exact claim and channel
      // receipt boundary without a second source invocation.
      await f.reconcile();
      const claim = f.bindClaim();
      const file = join(f.storeRoot, 'runs', f.runId + '.json');
      const persisted = JSON.parse(readFileSync(file, 'utf8')) as PackReviewRunRecord;
      expect(persisted.deliveryOutcomes.requiredStatus?.state).toBe('succeeded');
      expect(persisted.deliveryOutcomes.workerNotification?.state).toBe('delivered');
      if (interruption === 'before-notification') {
        delete persisted.deliveryOutcomes.workerNotification;
        f.notify.mockClear();
      } else if (interruption === 'unknown-notification') {
        persisted.deliveryOutcomes.workerNotification = {
          ...persisted.deliveryOutcomes.workerNotification!,
          state: 'escalated', reason: 'submission_outcome_unresolved',
        };
      }
      writeFileSync(file, JSON.stringify(persisted));
      const writes = f.statuses.length;
      const result = await f.reconcile();
      const confirmed = interruption !== 'unknown-notification';
      expect(result.results, JSON.stringify(result)).toContainEqual(expect.objectContaining({
        runId: f.runId, claimRelease: { ok: confirmed, outcome: confirmed
          ? 'released_after_run_terminalized' : 'escalated_ambiguous' },
      }));
      expect(existsSync(claim.path!)).toBe(false);
      expect(f.statuses).toHaveLength(writes);
      expect(f.reviews).toHaveLength(1);
      expect(f.notify).toHaveBeenCalledTimes(1);
      await f.reconcile();
      expect(f.notify).toHaveBeenCalledTimes(1);
      expect(f.reviews).toHaveLength(1);
    });

  it.each(['missing', 'conflicting'] as const)('class B post-exit ambiguous: %s source evidence', async mode => {
    const f = await fixture('clean');
    const claim = f.bindClaim();
    if (mode === 'missing') f.comments.pop();
    else f.comments[0]!.body += '\n';
    const result = await f.reconcile();
    expect(result.results).toContainEqual(expect.objectContaining({
      runId: f.runId, recovered: false, reason: 'post_exit_state_ambiguous',
      claimRelease: { ok: false, outcome: 'escalated_ambiguous' },
    }));
    expect(existsSync(claim.path!)).toBe(false);
    expect(f.statuses).not.toContain('success');
    expect(f.notify).not.toHaveBeenCalled();
    expect(getPackReviewRun(f.runId, f.options)?.reviewVerdict).toBeUndefined();
  });

  it('complete slot persisted JSON accepts a reloaded pathless finding and settles scoped reconcile', async () => {
    const f = await fixture();
    const result = await f.reconcile();
    expect(result.results).toContainEqual(expect.objectContaining({
      runId: f.runId, recovered: true, statusReconciled: true,
      reason: 'gpt_source_comments_recovered_and_delivered',
      deliveryReason: 'completed',
    }));
    const settled = getPackReviewRun(f.runId, f.options);
    expect(settled).toMatchObject({
      reviewVerdict: 'findings', findingCount: 1,
      journalOutcome: { state: 'persisted' },
      deliveryOutcomes: {
        githubComment: { state: 'succeeded' },
        requiredStatus: { state: 'succeeded' },
      },
    });
    expect(settled?.reviewRound?.settledSourceCount).toBe(3);
    expect(f.reviews).toHaveLength(1);
    expect(f.statuses).toContain('failure');
  });

  it.each(['GitHub body', 'stored receipt', 're-parsed verdict', 'finding content'] as const)(
    'complete slot genuine mismatch refuses %s without settling', async (kind) => {
      const f = await fixture();
      const file = join(f.storeRoot, 'runs', f.runId + '.json');
      const persisted = JSON.parse(readFileSync(file, 'utf8')) as PackReviewRunRecord;
      const slot = persisted.reviewRound!.sourceSlots[0]!;
      if (kind === 'GitHub body') {
        f.comments[0]!.body += '\n';
      } else if (kind === 'stored receipt') {
        (slot.terminalResult as { source_comment_receipt: { bodySha256: string } })
          .source_comment_receipt.bodySha256 = '0'.repeat(64);
      } else if (kind === 're-parsed verdict') {
        slot.terminalClass = 'complete_clean';
        slot.payload = { verdict: 'clean', findingCount: 0, findings: [] };
      } else {
        (slot.payload as { findings: Array<{ body: string }> }).findings[0]!.body =
          'Altered stored finding text, with the original comment and receipt intact';
      }
      if (kind !== 'GitHub body') writeFileSync(file, JSON.stringify(persisted));

      if (kind === 're-parsed verdict' || kind === 'finding content') {
        expect(f.comments[0]!.body).toBe(f.originalBody);
        const unchangedReceipt = (getPackReviewRun(f.runId, f.options)!
          .reviewRound!.sourceSlots[0]!.terminalResult as {
            source_comment_receipt: Record<string, unknown>;
          }).source_comment_receipt;
        expect(unchangedReceipt).toEqual(f.originalReceipt);
      }

      const result = await f.reconcile();
      expect(result.results).toContainEqual(expect.objectContaining({
        runId: f.runId, terminalized: false,
        reason: expect.stringContaining('gpt_complete_source_uncredentialable:source-01:stored_publication_mismatch'),
      }));
      expect(getPackReviewRun(f.runId, f.options)?.reviewVerdict).toBeUndefined();
      expect(f.reviews).toEqual([]);
      expect(f.statuses).not.toContain('success');
    },
  );
});


describe('Issue #2576 owned worktree lifecycle with real disposable Git', () => {
  const projectId = 'orchestrator-pack';
  const repository = 'chetwerikoff/orchestrator-pack';

  function git(repo: string, ...args: string[]): string {
    const result = runProcessSync({
      command: 'git', args, cwd: repo, inheritParentEnv: true, allowEmptyStdout: true,
    });
    if (!result.ok) throw new Error('disposable Git command failed: ' + args.join(' ') + ': ' + result.stderr);
    return result.stdout.trim();
  }

  function realGitFixture() {
    const root = mkdtempSync(join(tmpdir(), 'pack-review-2576-git-'));
    roots.push(root);
    const repo = join(root, 'source');
    mkdirSync(repo);
    git(repo, 'init', '-q', '-b', 'main');
    git(repo, '-c', 'user.name=Fixture', '-c', 'user.email=fixture@example.invalid',
      'commit', '-q', '--allow-empty', '-m', 'test source');
    const head = git(repo, 'rev-parse', 'HEAD');
    git(repo, 'update-ref', 'refs/remotes/origin/main', head);
    const storeRoot = join(root, 'store');
    setupHarness(storeRoot);
    return { root, repo, head, storeRoot };
  }

  function registered(repo: string, path: string): boolean {
    return git(repo, 'worktree', 'list', '--porcelain').split(/\r?\n/)
      .some((line) => line === 'worktree ' + path);
  }

  function input(f: ReturnType<typeof realGitFixture>, prNumber: number) {
    return {
      projectId,
      storeRoot: f.storeRoot,
      sourceRepoRoot: f.repo,
      prNumber,
      headSha: f.head,
      claimMode: 'preacquired' as const,
      fixtureCurrentPrHeadSha: f.head,
      fixturePostReviewHeadSha: f.head,
      fixturePrState: 'OPEN',
      fixturePrBody: 'Closes #' + prNumber,
      fixturePostReviewPrBody: 'Closes #' + prNumber,
      fixtureRepoSlug: repository,
      fixtureIssueNumber: prNumber,
      fixtureIssueTitle: '[T2] Disposable local Git lifecycle',
      fixtureIssueBody: '```complexity-tier\ntier: T2\n```',
      fixtureReviewStdout: cleanPayload(),
      fixtureUseRealReviewWorktree: true,
      fixtureGithubReviewId: prNumber,
      fixtureRequiredStatusWriter: async () => {},
      fixtureWorkerNotifier: async () => ({ state: 'delivered' as const, reason: 'fixture' }),
    };
  }

  function seedCheckout(
    f: ReturnType<typeof realGitFixture>,
    prNumber: number,
    ownerPid = 99999999,
  ) {
    const created = createPackReviewRun({
      projectId, storeRoot: f.storeRoot, prNumber, headSha: f.head,
      trustedPackRoot: process.cwd(), sourceRepoRoot: f.repo,
      canonicalRepository: repository,
    });
    const runId = created.run.id;
    const target = join(f.storeRoot, 'worktrees', runId);
    mkdirSync(join(f.storeRoot, 'worktrees'), { recursive: true });
    git(f.repo, 'worktree', 'add', '--detach', target, f.head);
    setPackReviewRunTerminal(runId, 'changes_requested', {
      reviewTargetRoot: target,
      runnerPid: ownerPid,
      heartbeatAtUtc: '2000-01-01T00:00:00.000Z',
    }, { projectId, storeRoot: f.storeRoot });
    return { runId, target };
  }

  it.each([
    { label: 'clean', stdout: cleanPayload(), code: 0, timeout: false },
    { label: 'changes_requested', stdout: JSON.stringify({
      verdict: 'findings', findingCount: 1,
      findings: [{ title: 'Local Git fixture finding', severity: 'blocking', body: 'one finding' }],
    }), code: 0, timeout: false },
    { label: 'reviewer failure', stdout: '', code: 1, timeout: false },
    { label: 'reviewer timeout', stdout: '', code: 124, timeout: true },
  ])('unregisters the real owned checkout after $label', async ({ stdout, code, timeout }) => {
    const f = realGitFixture();
    const prNumber = 257600 + (timeout ? 3 : code !== 0 ? 2 : stdout === cleanPayload() ? 0 : 1);
    let checkout = '';
    await startPackReview({
      ...input(f, prNumber),
      fixtureReviewStdout: stdout,
      fixtureReviewExitCode: code,
      fixtureReviewTimedOut: timeout,
      onRunStarted: ({ runId }) => {
        checkout = join(f.storeRoot, 'worktrees', runId);
        expect(existsSync(checkout)).toBe(true);
        expect(registered(f.repo, checkout)).toBe(true);
      },
    });
    expect(checkout).not.toBe('');
    expect(existsSync(checkout)).toBe(false);
    expect(registered(f.repo, checkout)).toBe(false);
  });

  it('owns an actual registration before a post-add exception and cleans it in outer finally', async () => {
    const f = realGitFixture();
    let checkout = '';
    await startPackReview({
      ...input(f, 257605),
      fixtureAfterReviewWorktreeAdd: (path) => {
        checkout = path;
        expect(existsSync(path)).toBe(true);
        expect(registered(f.repo, path)).toBe(true);
        throw new Error('fixture failed after real git worktree add');
      },
    }).catch(() => undefined);
    expect(checkout).not.toBe('');
    expect(existsSync(checkout)).toBe(false);
    expect(registered(f.repo, checkout)).toBe(false);
  });

  it('keeps a failed targeted Git removal visible until an eligible later ordinary start', async () => {
    const f = realGitFixture();
    let runId = '';
    await expect(startPackReview({
      ...input(f, 257606),
      fixtureReviewWorktreeRemoveFailure: true,
      onRunStarted: ({ runId: id }) => { runId = id; },
    })).rejects.toThrow('Git worktree removal failed');
    const checkout = join(f.storeRoot, 'worktrees', runId);
    expect(existsSync(checkout)).toBe(true);
    expect(registered(f.repo, checkout)).toBe(true);
    // Simulate the original runner having exited and the existing heartbeat grace having elapsed.
    updatePackReviewRun(runId, {
      runnerPid: 99999999, heartbeatAtUtc: '2000-01-01T00:00:00.000Z',
    }, { projectId, storeRoot: f.storeRoot });
    await startPackReview(input(f, 257607));
    expect(existsSync(checkout)).toBe(false);
    expect(registered(f.repo, checkout)).toBe(false);
  });

  it('reclaims a real missing-directory registration and protects unrelated Git worktrees across starts', async () => {
    const f = realGitFixture();
    const stale = seedCheckout(f, 257608);
    const unrelated = join(f.root, 'unrelated-checkout');
    git(f.repo, 'worktree', 'add', '--detach', unrelated, f.head);
    rmSync(stale.target, { recursive: true, force: true });
    expect(registered(f.repo, stale.target)).toBe(true);
    expect(existsSync(stale.target)).toBe(false);
    await startPackReview(input(f, 257609));
    await startPackReview(input(f, 257610));
    expect(registered(f.repo, stale.target)).toBe(false);
    expect(existsSync(stale.target)).toBe(false);
    expect(registered(f.repo, unrelated)).toBe(true);
    expect(existsSync(unrelated)).toBe(true);
  });

  it('reclaims a hard-killed, grace-expired active PR A checkout on an ordinary PR B start', async () => {
    const f = realGitFixture();
    const original = createPackReviewRun({
      projectId, storeRoot: f.storeRoot, prNumber: 257630, headSha: f.head,
      trustedPackRoot: process.cwd(), sourceRepoRoot: f.repo, canonicalRepository: repository,
    }).run;
    const target = join(f.storeRoot, 'worktrees', original.id);
    mkdirSync(join(f.storeRoot, 'worktrees'), { recursive: true });
    git(f.repo, 'worktree', 'add', '--detach', target, f.head);
    updatePackReviewRun(original.id, {
      status: 'reviewing', latestRunStatus: 'reviewing', reviewTargetRoot: target,
      runnerPid: 99999999,
    }, { projectId, storeRoot: f.storeRoot, now: new Date('2000-01-01T00:00:00.000Z') });
    const before = getPackReviewRun(original.id, { projectId, storeRoot: f.storeRoot });
    expect(before?.status).toBe('reviewing');
    expect(registered(f.repo, target)).toBe(true);

    await startPackReview(input(f, 257631));
    expect(existsSync(target)).toBe(false);
    expect(registered(f.repo, target)).toBe(false);
    // The cleanup sweep never terminalizes, reclaims or edits another PR's run record.
    expect(getPackReviewRun(original.id, { projectId, storeRoot: f.storeRoot })).toEqual(before);
  });

  it('Issue #2962: a preserved PR A checkout is logged and does not block PR B start', async () => {
    const f = realGitFixture();
    const old = seedCheckout(f, 257632, process.pid);
    const diagnostics: string[] = [];
    const write = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      diagnostics.push(String(chunk));
      return true;
    });
    let started = false;
    try {
      await startPackReview({ ...input(f, 257634), onRunStarted: () => { started = true; } });
    } finally {
      write.mockRestore();
    }
    expect(started).toBe(true);
    expect(diagnostics.join('')).toContain('preserved ' + old.runId + ': live or recoverable run holds checkout');
    expect(existsSync(old.target)).toBe(true);
    expect(registered(f.repo, old.target)).toBe(true);
  });

  it.each([
    { label: 'merged', holderPr: { state: 'closed', merged: true, mergedAt: '2026-12-08T05:00:00Z' } },
    { label: 'closed', holderPr: { state: 'closed', merged: false } },
  ])('Issue #2964: a stale failed run of a $label PR A held by its unsettled round is retired and its checkout removed on a PR B start', async ({ holderPr }) => {
    const f = realGitFixture();
    const old = seedCheckout(f, 257640);
    const options = { projectId, storeRoot: f.storeRoot };
    updatePackReviewRun(old.runId, {
      status: 'failed', latestRunStatus: 'failed', failureReason: 'runner_disappeared_stale',
      reviewRound: { schema: 'pack-review-gpt-round/v1', reviewer: 'gpt', tier: 'T2',
        roundOrdinal: 1, cardinality: 3, issueNumber: 1, boundIssueSnapshotDigest: 'd',
        sourceSlots: [1, 2, 3].map((ordinal) => ({
          slotId: 'source-0' + ordinal, ordinal, lifecycle: 'planned' as const })) },
    }, options);
    const holder = getPackReviewRun(old.runId, options)!;
    expect(holder.reviewRound!.settledSourceCount).toBeUndefined();
    expect(holder.reviewVerdict).toBeUndefined();
    expect(registered(f.repo, old.target)).toBe(true);

    await startPackReview({ ...input(f, 257642), fixtureHolderPrStates: { 257640: holderPr } });

    expect(existsSync(old.target)).toBe(false);
    expect(registered(f.repo, old.target)).toBe(false);
    expect(getPackReviewRun(old.runId, options)).toMatchObject({
      status: 'cancelled', latestRunStatus: 'cancelled', failureReason: 'pr_closed',
    });
  });

  it('Issue #2964: the same stale run of an open PR A is untouched and its checkout preserved', async () => {
    const f = realGitFixture();
    const old = seedCheckout(f, 257643);
    const options = { projectId, storeRoot: f.storeRoot };
    updatePackReviewRun(old.runId, {
      status: 'failed', latestRunStatus: 'failed', failureReason: 'runner_disappeared_stale',
      reviewRound: { schema: 'pack-review-gpt-round/v1', reviewer: 'gpt', tier: 'T2',
        roundOrdinal: 1, cardinality: 3, issueNumber: 1, boundIssueSnapshotDigest: 'd',
        sourceSlots: [1, 2, 3].map((ordinal) => ({
          slotId: 'source-0' + ordinal, ordinal, lifecycle: 'planned' as const })) },
    }, options);
    const before = getPackReviewRun(old.runId, options);
    const diagnostics: string[] = [];
    const write = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      diagnostics.push(String(chunk));
      return true;
    });
    try {
      await startPackReview({ ...input(f, 257645),
        fixtureHolderPrStates: { 257643: { state: 'open', merged: false } } });
    } finally {
      write.mockRestore();
    }
    expect(diagnostics.join('')).toContain('preserved ' + old.runId + ': live or recoverable run holds checkout');
    expect(existsSync(old.target)).toBe(true);
    expect(registered(f.repo, old.target)).toBe(true);
    expect(getPackReviewRun(old.runId, options)).toEqual(before);
  });

  it('does not delete an outside-store persisted path, a symlink, or a cross-record live alias', async () => {
    const f = realGitFixture();
    const outside = join(f.root, 'private-unrelated');
    mkdirSync(outside);
    writeFileSync(join(outside, 'keep.txt'), 'do not remove');
    const malicious = createPackReviewRun({
      projectId, storeRoot: f.storeRoot, prNumber: 257611, headSha: f.head,
      trustedPackRoot: process.cwd(), sourceRepoRoot: f.repo, canonicalRepository: repository,
    }).run;
    setPackReviewRunTerminal(malicious.id, 'failed', {
      runnerPid: 99999999, heartbeatAtUtc: '2000-01-01T00:00:00.000Z',
      reviewTargetRoot: outside,
    }, { projectId, storeRoot: f.storeRoot });

    const symlinkOwner = createPackReviewRun({
      projectId, storeRoot: f.storeRoot, prNumber: 257612, headSha: f.head,
      trustedPackRoot: process.cwd(), sourceRepoRoot: f.repo, canonicalRepository: repository,
    }).run;
    const symlinkPath = join(f.storeRoot, 'worktrees', symlinkOwner.id);
    mkdirSync(join(f.storeRoot, 'worktrees'), { recursive: true });
    symlinkSync(outside, symlinkPath, 'dir');
    setPackReviewRunTerminal(symlinkOwner.id, 'failed', {
      runnerPid: 99999999, heartbeatAtUtc: '2000-01-01T00:00:00.000Z',
      reviewTargetRoot: symlinkPath,
    }, { projectId, storeRoot: f.storeRoot });

    const formerlyOwned = seedCheckout(f, 257613);
    const live = createPackReviewRun({
      projectId, storeRoot: f.storeRoot, prNumber: 257614, headSha: f.head,
      trustedPackRoot: process.cwd(), sourceRepoRoot: f.repo, canonicalRepository: repository,
    }).run;
    updatePackReviewRun(live.id, {
      reviewTargetRoot: formerlyOwned.target, runnerPid: process.pid,
    }, { projectId, storeRoot: f.storeRoot });

    await startPackReview(input(f, 257615));
    expect(readFileSync(join(outside, 'keep.txt'), 'utf8')).toBe('do not remove');
    expect(existsSync(symlinkPath)).toBe(true);
    expect(existsSync(formerlyOwned.target)).toBe(true);
    expect(registered(f.repo, formerlyOwned.target)).toBe(true);
    setPackReviewRunTerminal(live.id, 'failed', {
      runnerPid: 99999999, heartbeatAtUtc: '2000-01-01T00:00:00.000Z',
    }, { projectId, storeRoot: f.storeRoot });
    await startPackReview(input(f, 257616));
    expect(existsSync(formerlyOwned.target)).toBe(false);
    expect(registered(f.repo, formerlyOwned.target)).toBe(false);
    expect(existsSync(symlinkPath)).toBe(true);
    expect(existsSync(outside)).toBe(true);
  });

  it('preserves an abandoned owner while a live run references its checkout through a symlink alias', async () => {
    const f = realGitFixture();
    const old = seedCheckout(f, 257621);
    const alias = join(f.root, 'alias-to-live-review');
    symlinkSync(old.target, alias, 'dir');
    const live = createPackReviewRun({
      projectId, storeRoot: f.storeRoot, prNumber: 257622, headSha: f.head,
      trustedPackRoot: process.cwd(), sourceRepoRoot: f.repo, canonicalRepository: repository,
    }).run;
    updatePackReviewRun(live.id, {
      reviewTargetRoot: alias, runnerPid: process.pid,
    }, { projectId, storeRoot: f.storeRoot });
    await startPackReview(input(f, 257623));
    expect(existsSync(old.target)).toBe(true);
    expect(registered(f.repo, old.target)).toBe(true);

    setPackReviewRunTerminal(live.id, 'failed', {
      runnerPid: 99999999, heartbeatAtUtc: '2000-01-01T00:00:00.000Z',
    }, { projectId, storeRoot: f.storeRoot });
    await startPackReview(input(f, 257624));
    // Stale status alone does not clear the still-resolving aliased reference.
    expect(existsSync(old.target)).toBe(true);
    expect(registered(f.repo, old.target)).toBe(true);

    // Reclamation becomes safe only after the alias no longer references the checkout.
    rmSync(alias);
    await startPackReview(input(f, 257625));
    expect(existsSync(old.target)).toBe(false);
    expect(registered(f.repo, old.target)).toBe(false);
  });

  it('preserves a registered checkout whose on-disk Git identity was replaced', async () => {
    const f = realGitFixture();
    const owned = seedCheckout(f, 257619);
    const foreign = join(f.root, 'foreign-source');
    mkdirSync(foreign);
    git(foreign, 'init', '-q', '-b', 'main');
    // Keep the selected repository's original registration; substitute only its
    // working directory Gitfile with a foreign repository binding.
    writeFileSync(join(owned.target, '.git'), 'gitdir: ' + join(foreign, '.git') + '\n');
    expect(registered(f.repo, owned.target)).toBe(true);

    await startPackReview(input(f, 257620));
    expect(existsSync(owned.target)).toBe(true);
    expect(registered(f.repo, owned.target)).toBe(true);
  });

  it('refuses a same-repository sibling Gitdir substituted into a registered checkout', async () => {
    const f = realGitFixture();
    const owned = seedCheckout(f, 257632);
    const sibling = join(f.root, 'sibling-worktree');
    git(f.repo, 'worktree', 'add', '--detach', sibling, f.head);
    const originalGitDir = git(owned.target, 'rev-parse', '--absolute-git-dir');
    const siblingGitDir = git(sibling, 'rev-parse', '--absolute-git-dir');
    expect(originalGitDir).not.toBe(siblingGitDir);
    writeFileSync(join(owned.target, '.git'), readFileSync(join(sibling, '.git'), 'utf8'));
    // These were the old, insufficient identity checks: both still succeed.
    expect(resolve(owned.target, git(owned.target, 'rev-parse', '--git-common-dir')))
      .toBe(resolve(f.repo, git(f.repo, 'rev-parse', '--git-common-dir')));
    expect(git(owned.target, 'rev-parse', '--show-toplevel')).toBe(owned.target);
    expect(git(owned.target, 'rev-parse', '--absolute-git-dir')).toBe(siblingGitDir);

    const diagnostics: string[] = [];
    const write = vi.spyOn(process.stderr, 'write').mockImplementation((chunk) => {
      diagnostics.push(String(chunk));
      return true;
    });
    try {
      await startPackReview(input(f, 257633));
    } finally {
      write.mockRestore();
    }
    expect(diagnostics.join('')).toContain('registered checkout Git identity differs from selected source repository');
    expect(existsSync(owned.target)).toBe(true);
    expect(registered(f.repo, owned.target)).toBe(true);
    expect(existsSync(sibling)).toBe(true);
    expect(registered(f.repo, sibling)).toBe(true);
  });

  it('repairs a missing-directory GPT same-round registration without losing saved source slots', async () => {
    const f = realGitFixture();
    const prNumber = 257640;
    historicalGptCycle(f.storeRoot, prNumber, f.head, 'T2');
    process.env.PACK_REVIEWER = 'gpt';
    process.env.PACK_REVIEW_BOUND_REVIEWER = 'gpt';
    process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/fixture/project';
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;

    const sourceClean = (invocationId: string) => JSON.stringify({
      schema: 'turn-result/v1', state: 'ok', scope: 'invocation',
      cause: 'completed_page_only', invocation_id: invocationId, send_count: 1,
    }) + '\n' + cleanPayload();
    const busy = JSON.stringify({
      schema: 'turn-result/v1', state: 'profile_busy', scope: 'profile',
      cause: 'profile_busy', invocation_id: 'inv-busy-2576', send_count: 0,
    });
    const first = await startPackReview({
      ...input(f, prNumber),
      fixtureReviewBySourceSlot: {
        'source-01': [{ stdout: sourceClean('inv-2576-source-01') }],
        'source-02': [{ stdout: busy, exitCode: 13 }, { stdout: busy, exitCode: 13 }],
        'source-03': [{ stdout: sourceClean('inv-2576-source-03') }],
      },
    });
    expect(first, JSON.stringify(first)).toMatchObject({
      ok: true, status: 'reviewing',
      coverage: { kind: 'partial', completedSourceCount: 1, cardinality: 2 },
    });
    const runId = String(first.runId);
    const target = join(f.storeRoot, 'worktrees', runId);
    const before = getPackReviewRun(runId, { projectId, storeRoot: f.storeRoot })!;
    const completed = before.reviewRound!.sourceSlots
      .filter((slot) => slot.slotId !== 'source-02')
      .map((slot) => ({ slotId: slot.slotId, invocationId: slot.invocationId, payload: slot.payload }));
    expect(existsSync(target)).toBe(true);
    expect(registered(f.repo, target)).toBe(true);

    // Reproduce the legacy rmSync-only crash footprint while retaining Git registration.
    rmSync(target, { recursive: true, force: true });
    expect(existsSync(target)).toBe(false);
    expect(registered(f.repo, target)).toBe(true);
    updatePackReviewRun(runId, { runnerPid: 99999999 }, {
      projectId, storeRoot: f.storeRoot, now: new Date('2000-01-01T00:00:00.000Z'),
    });
    let readded = false;
    const second = await startPackReview({
      ...input(f, prNumber),
      claimMode: 'acquire',
      fixtureGptAttemptObserver: async () => ({
        state: 'replacement_eligible' as const, replacementEligible: true, slotId: 'source-02',
      }),
      fixtureReviewBySourceSlot: {
        'source-02': [{ stdout: sourceClean('inv-2576-replacement-02') }],
      },
      fixtureAfterReviewWorktreeAdd: (path) => {
        expect(path).toBe(target);
        expect(existsSync(path)).toBe(true);
        expect(registered(f.repo, path)).toBe(true);
        readded = true;
      },
    });
    expect(second.ok, JSON.stringify(second)).toBe(true);
    expect(second.runId).toBe(runId);
    expect(readded).toBe(true);
    const after = getPackReviewRun(runId, { projectId, storeRoot: f.storeRoot })!;
    expect(after.reviewRound!.sourceSlots
      .filter((slot) => slot.slotId !== 'source-02')
      .map((slot) => ({ slotId: slot.slotId, invocationId: slot.invocationId, payload: slot.payload })))
      .toEqual(completed);
    expect(existsSync(target)).toBe(false);
    expect(registered(f.repo, target)).toBe(false);
  });

  it('Issue #2897: retries only the missing-result slot once, keeping the valid source and attempt history', async () => {
    const f = realGitFixture();
    const prNumber = 289701;
    historicalGptCycle(f.storeRoot, prNumber, f.head, 'T2');
    process.env.PACK_REVIEWER = 'gpt';
    process.env.PACK_REVIEW_BOUND_REVIEWER = 'gpt';
    process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/fixture/project';
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;
    const sourceClean = (invocationId: string) => JSON.stringify({
      schema: 'turn-result/v1', state: 'ok', scope: 'invocation',
      cause: 'completed_page_only', invocation_id: invocationId, send_count: 1,
    }) + '\n' + cleanPayload();
    const first = await startPackReview({
      ...input(f, prNumber),
      fixtureReviewBySourceSlot: {
        'source-01': [{ stdout: sourceClean('inv-2897-source-01') }],
        'source-02': [{ stdout: '', exitCode: 1 }],
        'source-03': [{ stdout: sourceClean('inv-2897-source-03') }],
      },
    });
    const runId = String(first.runId);
    const before = getPackReviewRun(runId, { projectId, storeRoot: f.storeRoot })!;
    const lost = before.reviewRound!.sourceSlots.find((slot) => slot.terminalClass === 'possible_delivery/missing_result');
    expect(lost, JSON.stringify(before.reviewRound!.sourceSlots)).toBeDefined();
    const validBefore = before.reviewRound!.sourceSlots.filter((slot) => slot.slotId !== lost!.slotId);
    updatePackReviewRun(runId, { runnerPid: 99999999 }, {
      projectId, storeRoot: f.storeRoot, now: new Date('2000-01-01T00:00:00.000Z'),
    });
    const launched: string[] = [];
    const second = await startPackReview({
      ...input(f, prNumber),
      claimMode: 'acquire',
      fixtureGptAttemptObserver: async () => ({
        state: 'replacement_eligible' as const, replacementEligible: true, slotId: lost!.slotId,
        replacementEligibleSlotIds: [lost!.slotId],
      }),
      fixtureAfterGptInvocationBound: ({ slotId }) => { launched.push(slotId); },
      fixtureReviewBySourceSlot: {
        [lost!.slotId]: [{ stdout: sourceClean('inv-2897-replacement') }],
      },
    });
    expect(second.ok, JSON.stringify(second)).toBe(true);
    expect(second.runId).toBe(runId);
    expect(launched).toEqual([lost!.slotId]);
    const after = getPackReviewRun(runId, { projectId, storeRoot: f.storeRoot })!;
    expect(after.reviewRound!.sourceSlots.filter((slot) => slot.slotId !== lost!.slotId)
      .map((slot) => ({ slotId: slot.slotId, invocationId: slot.invocationId, payload: slot.payload })))
      .toEqual(validBefore.map((slot) => ({ slotId: slot.slotId, invocationId: slot.invocationId, payload: slot.payload })));
    const replaced = after.reviewRound!.sourceSlots.find((slot) => slot.slotId === lost!.slotId)!;
    expect(replaced.attemptOrdinal).toBe(2);
    expect(replaced.attemptHistory).toEqual([{
      invocationId: lost!.invocationId, attemptOrdinal: 1, terminalClass: 'possible_delivery/missing_result',
    }]);
  });

  it.each([
    ['the same missing-result class', 289702, { stdout: '', exitCode: 1 }],
    ['a different non-success terminal class', 289703, { stdout: 'not a verdict', exitCode: 0 }],
  ] as const)('Issue #2897: an exhausted missing-result retry ending in %s keeps the valid source and never starts a whole-round replacement', async (_name, prNumber, replacement) => {
    const f = realGitFixture();
    historicalGptCycle(f.storeRoot, prNumber, f.head, 'T2');
    process.env.PACK_REVIEWER = 'gpt';
    process.env.PACK_REVIEW_BOUND_REVIEWER = 'gpt';
    process.env.PACK_GPT_BROWSER_PROJECT_URL = 'https://chatgpt.com/g/fixture/project';
    delete process.env.PACK_GPT_BROWSER_CHAT_URL;
    const sourceClean = (invocationId: string) => JSON.stringify({
      schema: 'turn-result/v1', state: 'ok', scope: 'invocation',
      cause: 'completed_page_only', invocation_id: invocationId, send_count: 1,
    }) + '\n' + cleanPayload();
    const first = await startPackReview({
      ...input(f, prNumber),
      fixtureReviewBySourceSlot: {
        'source-01': [{ stdout: sourceClean('inv-2897-x-source-01') }],
        'source-02': [{ stdout: '', exitCode: 1 }],
        'source-03': [{ stdout: sourceClean('inv-2897-x-source-03') }],
      },
    });
    const runId = String(first.runId);
    const lostSlot = getPackReviewRun(runId, { projectId, storeRoot: f.storeRoot })!.reviewRound!.sourceSlots
      .find((slot) => slot.terminalClass === 'possible_delivery/missing_result')!.slotId;
    const deadOwner = () => updatePackReviewRun(runId, { runnerPid: 99999999 }, {
      projectId, storeRoot: f.storeRoot, now: new Date('2000-01-01T00:00:00.000Z'),
    });
    deadOwner();
    const observer = async () => ({
      state: 'replacement_eligible' as const, replacementEligible: true, slotId: lostSlot,
      replacementEligibleSlotIds: [lostSlot],
    });
    const launched: string[] = [];
    await startPackReview({
      ...input(f, prNumber), claimMode: 'acquire', fixtureGptAttemptObserver: observer,
      fixtureAfterGptInvocationBound: ({ slotId }) => { launched.push(slotId); },
      fixtureReviewBySourceSlot: { [lostSlot]: [{ ...replacement }] },
    });
    expect(launched).toEqual([lostSlot]);
    const spent = getPackReviewRun(runId, { projectId, storeRoot: f.storeRoot })!;
    const spentSlot = spent.reviewRound!.sourceSlots.find((slot) => slot.slotId === lostSlot)!;
    expect(spentSlot.attemptOrdinal).toBe(2);
    expect(spentSlot.attemptHistory?.[0]?.terminalClass).toBe('possible_delivery/missing_result');
    if (_name.startsWith('a different')) expect(spentSlot.terminalClass).not.toBe('possible_delivery/missing_result');
    deadOwner();
    const runsBefore = listPackReviewRuns({ projectId, storeRoot: f.storeRoot }).length;
    const again = await startPackReview({
      ...input(f, prNumber), claimMode: 'acquire', fixtureGptAttemptObserver: observer,
      fixtureAfterGptInvocationBound: ({ slotId }) => { launched.push(slotId); },
    });
    expect(launched).toEqual([lostSlot]);
    expect(again.created).not.toBe(true);
    expect(listPackReviewRuns({ projectId, storeRoot: f.storeRoot })).toHaveLength(runsBefore);
    const kept = getPackReviewRun(runId, { projectId, storeRoot: f.storeRoot })!;
    expect(kept.reviewRound!.sourceSlots.filter((slot) => slot.slotId !== lostSlot).some((slot) => slot.payload !== undefined)).toBe(true);
  });

  it('preserves a terminal-status owner paused before finally and removes only after it exits', async () => {
    const f = realGitFixture();
    let releaseCleanup!: () => void;
    let announcePause!: (path: string) => void;
    const pause = new Promise<void>((resolve) => { releaseCleanup = resolve; });
    const reached = new Promise<string>((resolve) => { announcePause = resolve; });
    const first = startPackReview({
      ...input(f, 257617),
      fixtureReviewStdout: JSON.stringify({
        verdict: 'findings', findingCount: 1,
        findings: [{ title: 'terminal-but-live', severity: 'blocking', body: 'fixture' }],
      }),
      fixtureBeforeReviewWorktreeCleanup: async (run, target) => {
        expect(getPackReviewRun(run.id, { projectId, storeRoot: f.storeRoot })?.status)
          .toBe('changes_requested');
        announcePause(target);
        await pause;
      },
    });
    const target = await reached;
    try {
      expect(registered(f.repo, target)).toBe(true);
      await startPackReview(input(f, 257618));
      expect(existsSync(target)).toBe(true);
      expect(registered(f.repo, target)).toBe(true);
    } finally {
      releaseCleanup();
      await first;
    }
    expect(existsSync(target)).toBe(false);
    expect(registered(f.repo, target)).toBe(false);
  });
});

describe('Issue #2607 supplemental reviewer provenance and required-status isolation', () => {
  function setup() {
    const storeRoot = mkdtempSync(join(tmpdir(), 'opk-review-2607-'));
    roots.push(storeRoot);
    return { projectId: 'orchestrator-pack', storeRoot };
  }

  it('requires explicit admission and disjoint reviewer reuse without changing run schema', () => {
    const store = setup();
    const base = {
      ...store, prNumber: 2607, headSha: HEAD, trustedPackRoot: process.cwd(),
      sourceRepoRoot: process.cwd(), canonicalRepository: 'chetwerikoff/orchestrator-pack',
      surface: 'pack-gpt-review', startReason: 'manual-browser-gpt',
      resolvedReviewerSource: 'invocation-bound' as const,
      reviewCycleId: 'existing-2607-cycle',
      automaticBudgetDisposition: 'non_consuming_explicit' as const,
    };
    expect(() => createPackReviewRun({ ...base, resolvedReviewer: 'codex' })).toThrow(/non_consuming_explicit/);
    const admissible = { ...base, allowExplicitSupplementalStart: true };
    const original = createPackReviewRun({ ...admissible, resolvedReviewer: 'codex' });
    expect(original.created).toBe(true);
    const date = new Date().toISOString();
    setPackReviewRunTerminal(original.run.id, 'commented', {
      reviewVerdict: 'clean', findingCount: 0, findings: [],
      journalOutcome: {
        state: 'persisted', reason: 'fixture-accepted',
        idempotencyKey: `verdict:${original.run.id}:${HEAD}`,
        recordedAtUtc: date, attempts: 1,
      },
    }, store);
    const sameReviewer = createPackReviewRun({ ...admissible, resolvedReviewer: 'codex' });
    expect(sameReviewer).toMatchObject({ created: false, reused: true, reason: 'terminal_run_exists' });
    expect(sameReviewer.run.id).toBe(original.run.id);
    const differentReviewer = createPackReviewRun({ ...admissible, resolvedReviewer: 'claude' });
    expect(differentReviewer.created).toBe(true);
    expect(differentReviewer.run.sameKeyOrder).toBeGreaterThan(original.run.sameKeyOrder ?? 0);
    setPackReviewRunTerminal(differentReviewer.run.id, 'commented', {
      reviewVerdict: 'clean', findingCount: 0, findings: [],
      journalOutcome: {
        state: 'persisted', reason: 'fixture-accepted',
        idempotencyKey: `verdict:${differentReviewer.run.id}:${HEAD}`,
        recordedAtUtc: date, attempts: 1,
      },
    }, store);
    const required = createPackReviewRun({
      ...base, automaticBudgetDisposition: 'consume',
      allowExplicitSupplementalStart: undefined,
      resolvedReviewer: 'claude',
      logicalRoundOrdinal: 1, logicalRoundCap: 2,
    });
    expect(required.created).toBe(true);
    const ordered = resolvePackReviewRequiredRunOrder(
      [original.run, differentReviewer.run, required.run], required.run,
    );
    expect(ordered.kind).toBe('none');
    expect(getPackReviewRun(original.run.id, store)?.automaticBudgetDisposition).toBe('non_consuming_explicit');
    expect(getPackReviewRun(required.run.id, store)?.automaticBudgetDisposition).toBe('consume');
  });

  it('never publishes pending/stale required statuses from a supplemental run', async () => {
    const store = setup();
    const supplemental = createPackReviewRun({
      ...store, prNumber: 2607, headSha: HEAD,
      trustedPackRoot: process.cwd(), sourceRepoRoot: process.cwd(),
      canonicalRepository: 'chetwerikoff/orchestrator-pack',
      surface: 'pack-gpt-review', startReason: 'manual-browser-gpt',
      resolvedReviewer: 'codex', resolvedReviewerSource: 'invocation-bound',
      reviewCycleId: 'cycle-2607',
      automaticBudgetDisposition: 'non_consuming_explicit',
      allowExplicitSupplementalStart: true,
      linkedSessionId: 'fixture-worker',
    }).run;
    const writeRequiredStatus = vi.fn(async () => undefined);
    const notifyWorker = vi.fn(async () => ({ state: 'delivered' as const, reason: 'unexpected' }));
    const pending = await recordPackReviewPendingStatus({
      ...store, run: supplemental, writeRequiredStatus,
    });
    const stale = await recordPackReviewStaleRequiredStatus({
      ...store, run: supplemental, writeRequiredStatus, notifyWorker,
    });
    expect(pending.reason).toBe('supplemental_no_required_status');
    expect(stale.reason).toBe('supplemental_no_required_status');
    expect(writeRequiredStatus).not.toHaveBeenCalled();
    expect(notifyWorker).not.toHaveBeenCalled();
    expect(getPackReviewRun(supplemental.id, store)?.deliveryOutcomes.requiredStatus).toBeUndefined();
  });

  it('advisory verdict delivery journals the original run and never updates required status or worker', async () => {
    const store = setup();
    const run = createPackReviewRun({
      ...store, prNumber: 2607, headSha: HEAD,
      trustedPackRoot: process.cwd(), sourceRepoRoot: process.cwd(),
      canonicalRepository: 'chetwerikoff/orchestrator-pack',
      surface: 'pack-gpt-review', startReason: 'manual-browser-gpt',
      resolvedReviewer: 'claude', resolvedReviewerSource: 'invocation-bound',
      reviewCycleId: 'cycle-2607',
      automaticBudgetDisposition: 'non_consuming_explicit',
      allowExplicitSupplementalStart: true,
      linkedSessionId: 'fixture-worker',
    }).run;
    const writeRequiredStatus = vi.fn(async () => undefined);
    const notifyWorker = vi.fn(async () => ({ state: 'delivered' as const, reason: 'unexpected' }));
    const postGithubComment = vi.fn(async () => ({
      id: 2607, url: 'https://github.com/example/repo/pull/42#issuecomment-2607',
      event: 'COMMENT' as const,
    }));
    await deliverPackReviewVerdict({
      ...store, run, payload: { verdict: 'clean', findingCount: 0, findings: [] },
      writeRequiredStatus, notifyWorker, postGithubComment,
    });
    const persisted = getPackReviewRun(run.id, store);
    expect(persisted?.journalOutcome?.state).toBe('persisted');
    expect(persisted?.reviewVerdict).toBe('clean');
    expect(postGithubComment).toHaveBeenCalledTimes(1);
    expect(writeRequiredStatus).not.toHaveBeenCalled();
    expect(notifyWorker).not.toHaveBeenCalled();
    expect(persisted?.deliveryOutcomes.requiredStatus).toBeUndefined();
    expect(persisted?.deliveryOutcomes.workerNotification).toBeUndefined();
  });
});

describe('Issue #2607 first-round findings: exact-head CLI and COMMENT resume', () => {
  const repository = 'chetwerikoff/orchestrator-pack';
  const issueBody = [
    String.fromCharCode(96).repeat(3) + 'complexity-tier',
    'tier: T1',
    String.fromCharCode(96).repeat(3),
  ].join('\n');


  function fixtureRoot2607(prefix: string): string {
    const root = mkdtempSync(join(tmpdir(), prefix));
    roots.push(root);
    return root;
  }

  function commandStart2607(storeRoot: string, overrides: Record<string, unknown> = {}) {
    return (input: Parameters<typeof startPackReview>[0]) => startPackReview({
      ...input,
      projectId: 'orchestrator-pack', storeRoot, sourceRepoRoot: process.cwd(),
      fixtureCurrentPrHeadSha: HEAD,
      fixtureRequiredCiPolicy: {
        contexts: ['verify orchestrator-pack structure', 'pr scope guard', 'orchestrator-pack/pack-review'],
        checks: [],
      },
      fixtureRequiredCiChecks: [
        { name: 'verify orchestrator-pack structure', state: 'SUCCESS' },
        { name: 'pr scope guard', state: 'SUCCESS' },
        { name: 'orchestrator-pack/pack-review', state: 'PENDING' },
      ],
      fixtureRequiredCiHeadAfterGate: HEAD,
      fixturePrState: 'OPEN',
      fixtureRepoSlug: 'chetwerikoff/orchestrator-pack',
      fixturePostReviewHeadSha: HEAD,
      fixtureReviewStdout: cleanPayload(),
      ...overrides,
    });
  }

  async function completedRequiredStage(prNumber: number) {
    const storeRoot = fixtureRoot2607('opk-2607-reviewed-delivery-');
    setupHarness(storeRoot);
    process.env.PACK_REVIEWER = 'codex';
    const statusWrites: string[] = [];
    let notifications = 0;
    const fixture = {
      fixtureCurrentPrHeadSha: HEAD,
      fixturePostReviewHeadSha: HEAD,
      fixturePrState: 'OPEN' as const,
      fixturePrBody: 'Closes #' + prNumber,
      fixturePostReviewPrBody: 'Closes #' + prNumber,
      fixtureRepoSlug: repository,
      fixtureIssueNumber: prNumber,
      fixtureIssueTitle: '[T1] Existing required review',
      fixtureIssueBody: issueBody,
      fixtureReviewStdout: cleanPayload(),
      fixtureRequiredStatusWriter: async (request: { state: string }) => {
        statusWrites.push(request.state);
      },
      fixtureWorkerNotifier: async () => {
        notifications += 1;
        return { state: 'delivered' as const, reason: 'fixture' };
      },
    };
    const required = await startPackReview({
      projectId: 'orchestrator-pack', storeRoot, sourceRepoRoot: process.cwd(),
      prNumber, headSha: HEAD, ...fixture,
    });
    expect(required, JSON.stringify(required)).toMatchObject({ ok: true, created: true });
    expect(readPackReviewAuthority(prNumber, { storeRoot })?.cycle?.reviewStageComplete).toBe(true);
    const statusCount = statusWrites.length;
    const notificationCount = notifications;
    return {
      storeRoot, fixture, statusWrites, statusCount, notificationCount,
      getNotificationCount: () => notifications,
    };
  }

  function reviewTransport(prNumber: number, mode: 'success' | 'missing' | 'confirmed' | 'ambiguous') {
    const reviews: GithubReviewSummary[] = [];
    let posts = 0;
    let visible = mode === 'success';
    let permitPost = mode === 'success';
    const transport: GithubReviewTransport = {
      resolveActorLogin: async () => 'fixture-2607-reviewer',
      listReviews: async () => {
        // No authoritative absence was observed in these older acknowledgement
        // fixtures; a successful empty read now authorizes a later retry.
        if (!visible && (mode === 'confirmed' || mode === 'ambiguous')) {
          throw new Error('synthetic review list unavailable');
        }
        return visible ? [...reviews] : [];
      },
      postReview: async ({ body, commitId }) => {
        posts += 1;
        if (mode === 'missing' && !permitPost) {
          throw new GithubReviewPostError('definitely_rejected', 'synthetic definite COMMENT rejection');
        }
        const id = prNumber * 100 + posts;
        const review: GithubReviewSummary = {
          id, body, commitId, state: 'COMMENTED',
          submittedAt: new Date().toISOString(),
          userLogin: 'fixture-2607-reviewer',
          url: 'https://github.com/' + repository + '/pull/' + prNumber + '#pullrequestreview-' + id,
        };
        if (mode === 'confirmed' || mode === 'ambiguous') {
          if (mode === 'confirmed') reviews.push(review);
          throw new Error('synthetic ambiguous COMMENT acknowledgement');
        }
        reviews.push(review);
        if (mode === 'missing') visible = true;
        return { id, url: review.url };
      },
      dismissReview: async () => undefined,
    };
    return {
      transport, posts: () => posts, bodies: () => reviews.map((review) => review.body),
      expose: () => { visible = true; },
      permitPost: () => { permitPost = true; },
    };
  }

  function originalSourceTransport(prNumber: number) {
    const comments: PackGptSourceGithubComment[] = [];
    let invocations = 0;
    const transport: PackGptSourceCommentTransport = {
      resolveActorLogin: async () => 'fixture-2607-gpt-source',
      listComments: async () => [...comments],
      getComment: async (id) => {
        const found = comments.find((item) => item.id === id);
        if (!found) throw new Error('original GPT source comment unavailable');
        return found;
      },
    };
    return {
      transport, sent: () => invocations,
      publishOriginal: async ({ identity }: { identity: PackGptSourceIdentity }) => {
        invocations += 1;
        const id = prNumber * 1000 + invocations;
        const timestamp = new Date().toISOString();
        comments.push({
          id, body: formatPackGptSourceCommentEnvelope(identity, 'NO_FINDINGS'),
          actorLogin: 'fixture-2607-gpt-source',
          createdAt: timestamp, updatedAt: timestamp,
          url: 'https://github.com/' + repository + '/pull/' + prNumber + '#issuecomment-' + id,
          issueUrl: 'https://api.github.com/repos/' + repository + '/issues/' + prNumber,
        });
      },
    };
  }

  it('passes real final required Codex runner output to explicit CLI with verified head', async () => {
    const storeRoot = fixtureRoot2607('opk-2607-native-final-cli-');
    setupHarness(storeRoot);
    const prNumber = 260711;
    const execution = await runPackGptReviewCommand({ prNumber, reviewer: 'codex' }, {
      env: process.env,
      stderr: { write: () => undefined },
      startReview: commandStart2607(storeRoot, {
        fixturePrBody: 'Closes #' + prNumber,
        fixturePostReviewPrBody: 'Closes #' + prNumber,
        fixtureIssueNumber: prNumber,
        fixtureIssueTitle: '[T1] Native required review',
        fixtureIssueBody: issueBody,
        fixtureReviewStdout: cleanPayload(),
      }),
    });
    expect(execution, JSON.stringify(execution.result)).toMatchObject({
      exitCode: 0,
      result: {
        ok: true, created: true, reason: 'completed',
        prNumber, headSha: HEAD, targetSha: HEAD,
        resolvedReviewer: 'codex', executedReviewer: 'codex',
        reviewerInvokedForThisRun: true,
      },
    });
    expect(execution.result.reviewerExecutionRunId).toBe(execution.result.runId);
    expect(execution.result.outcome).not.toBe('supplemental_review_delivered');
    expect(listPackReviewRuns({ projectId: 'orchestrator-pack', storeRoot })).toHaveLength(1);
  });

  it.each(['success', 'confirmed'] as const)(
    'delivers credentialed supplemental GPT %s through real runner and CLI without required-status writes',
    async (mode) => {
      const prNumber = mode === 'success' ? 260712 : 260713;
      const f = await completedRequiredStage(prNumber);
      const source = originalSourceTransport(prNumber);
      const review = reviewTransport(prNumber, mode);
      const startReview = commandStart2607(f.storeRoot, {
        ...f.fixture,
        fixtureReviewStdout: cleanPayload(),
        fixtureGptSourceCommentTransport: source.transport,
        fixtureBeforeGptSourceCommentCensus: source.publishOriginal,
        fixtureGithubReviewTransport: review.transport,
      });
      const first = await runPackGptReviewCommand({ prNumber, reviewer: 'gpt' }, {
        env: process.env, stderr: { write: () => undefined }, startReview,
      });
      if (mode === 'confirmed') {
        expect(first.exitCode).toBe(1);
        const journaled = getPackReviewRun(String(first.result.runId), {
          projectId: 'orchestrator-pack', storeRoot: f.storeRoot,
        });
        expect(journaled).toMatchObject({
          automaticBudgetDisposition: 'non_consuming_explicit',
          journalOutcome: { state: 'persisted' },
          executedReviewer: 'gpt',
          reviewerExecutionRunId: first.result.runId,
        });
        review.expose();
      }
      const final = mode === 'confirmed'
        ? await runPackGptReviewCommand({ prNumber, reviewer: 'gpt' }, {
            env: process.env, stderr: { write: () => undefined }, startReview,
          })
        : first;
      expect(final, JSON.stringify(final.result)).toMatchObject({
        exitCode: 0,
        result: {
          ok: true, reason: 'supplemental_review_delivered',
          outcome: 'supplemental_review_delivered', reviewVerdict: 'clean',
          headSha: HEAD, targetSha: HEAD, prNumber,
          resolvedReviewer: 'gpt', executedReviewer: 'gpt',
          reviewerInvokedForThisRun: true,
          githubReviewId: expect.any(Number),
          githubReviewUrl: expect.stringContaining('pullrequestreview-'),
        },
      });
      expect(final.result.reviewerExecutionRunId).toBe(final.result.runId);
      if (mode === 'confirmed') {
        expect(final.result.runId).toBe(first.result.runId);
        expect(final.result.recovered).toBe(true);
      }
      expect(final.result).not.toHaveProperty('publicationVerified');
      expect(review.posts()).toBe(1);
      // Incident 1732: a true manual supplemental keeps its advisory label.
      expect(review.bodies().at(-1)).toContain(
        'Mode: supplemental advisory review (does not change required pack-review status).');
      expect(source.sent()).toBeGreaterThan(0);
      expect(listPackReviewRuns({ projectId: 'orchestrator-pack', storeRoot: f.storeRoot })).toHaveLength(2);
      const advisory = getPackReviewRun(String(final.result.runId), {
        projectId: 'orchestrator-pack', storeRoot: f.storeRoot,
      });
      expect(advisory).toMatchObject({
        automaticBudgetDisposition: 'non_consuming_explicit',
        reviewVerdict: 'clean', journalOutcome: { state: 'persisted' },
        deliveryOutcomes: { githubComment: { state: 'succeeded' } },
      });
      expect(advisory?.deliveryOutcomes.requiredStatus).toBeUndefined();
      expect(f.statusWrites).toHaveLength(f.statusCount);
      expect(f.getNotificationCount()).toBe(f.notificationCount);
      expect(readPackReviewAuthority(prNumber, { storeRoot: f.storeRoot })?.cycle?.reviewStageComplete).toBe(true);
    },
  );

  it.each(['missing', 'confirmed', 'ambiguous'] as const)(
    'resumes only the original native supplemental COMMENT for %s delivery evidence',
    async (mode) => {
      const prNumber = mode === 'missing' ? 260714 : mode === 'confirmed' ? 260715 : 260716;
      const f = await completedRequiredStage(prNumber);
      const review = reviewTransport(prNumber, mode);
      let nativeInvocations = 0;
      const startReview = commandStart2607(f.storeRoot, {
        ...f.fixture,
        fixtureGithubReviewTransport: review.transport,
        fixtureAfterNativeInitialArmed: async () => { nativeInvocations += 1; },
      });
      const first = await runPackGptReviewCommand({ prNumber, reviewer: 'codex' }, {
        env: process.env, stderr: { write: () => undefined }, startReview,
      });
      expect(first.exitCode).toBe(1);
      const originalRunId = String(first.result.runId);
      const incomplete = getPackReviewRun(originalRunId, {
        projectId: 'orchestrator-pack', storeRoot: f.storeRoot,
      });
      expect(incomplete).toMatchObject({
        automaticBudgetDisposition: 'non_consuming_explicit',
        journalOutcome: { state: 'persisted' }, reviewVerdict: 'clean',
        resolvedReviewer: 'codex', executedReviewer: 'codex',
        reviewerExecutionRunId: originalRunId,
      });
      if (mode === 'confirmed') review.expose();
      if (mode === 'missing') review.permitPost();
      const second = await runPackGptReviewCommand({ prNumber, reviewer: 'codex' }, {
        env: process.env, stderr: { write: () => undefined }, startReview,
      });
      if (mode === 'ambiguous') {
        expect(second.exitCode).toBe(1);
        expect(second.result.runnerReason).not.toBe('supplemental_review_delivered');
        expect(review.posts()).toBe(1);
      } else {
        expect(second, JSON.stringify(second.result)).toMatchObject({
          exitCode: 0,
          result: {
            ok: true, recovered: true, reused: true, created: false,
            outcome: 'supplemental_review_delivered',
            reason: 'supplemental_review_delivered', reviewVerdict: 'clean',
            targetSha: HEAD, headSha: HEAD,
            resolvedReviewer: 'codex', executedReviewer: 'codex',
            githubReviewId: expect.any(Number),
          },
        });
        expect(review.posts()).toBe(mode === 'missing' ? 2 : 1);
      }
      expect(String(second.result.runId)).toBe(originalRunId);
      expect(nativeInvocations).toBe(1);
      expect(listPackReviewRuns({ projectId: 'orchestrator-pack', storeRoot: f.storeRoot })).toHaveLength(2);
      const after = getPackReviewRun(originalRunId, {
        projectId: 'orchestrator-pack', storeRoot: f.storeRoot,
      });
      expect(after?.deliveryOutcomes.requiredStatus).toBeUndefined();
      expect(f.statusWrites).toHaveLength(f.statusCount);
      expect(f.getNotificationCount()).toBe(f.notificationCount);
    },
  );
  it.each(['immediate-absence', 'later-absence', 'later-present'] as const)(
    'Issue #2902 recovers the elected COMMENT after transport failure (%s)',
    async (mode) => {
      const prNumber = 290200 + ['immediate-absence', 'later-absence', 'later-present'].indexOf(mode);
      const storeRoot = fixtureRoot2607('opk-2902-comment-');
      setupHarness(storeRoot);
      const options = { projectId: 'orchestrator-pack', storeRoot };
      const run = createPackReviewRun({
        ...options, prNumber, headSha: HEAD, sourceRepoRoot: process.cwd(),
        trustedPackRoot: process.cwd(), canonicalRepository: repository,
        resolvedReviewer: 'codex',
      }).run;
      const body = 'Run: `' + run.id + '`\nHead: `' + HEAD + '`\nOriginal review';
      const changed = body + '\nReplacement rendering';
      const error = 'GitHub PR review post failed: unexpected end of JSON input';
      const reviews: GithubReviewSummary[] = [];
      const posts: Array<{ event: string; body: string; commitId: string }> = [];
      let readable = mode === 'immediate-absence';
      const transport: GithubReviewTransport = {
        resolveActorLogin: async () => 'fixture-2902-reviewer',
        listReviews: async () => {
          if (!readable) throw new Error('synthetic listReviews transport failure');
          return [...reviews];
        },
        postReview: async (input) => {
          posts.push(input);
          if (posts.length === 1) {
            // The in-flight election must not be released by a competing caller.
            await expect(resume(changed)).rejects.toThrow('GitHub review reconciliation body changed');
            if (readable) {
              await expect(resume(body)).rejects.toThrow('outcome remains ambiguous');
              expect(getPackReviewRun(run.id, options)?.githubReviewReconciliation)
                .toMatchObject({ phase: 'prepared', postOutcome: 'ambiguous' });
            }
            if (mode !== 'later-present') throw new GithubReviewPostError('ambiguous', error);
          }
          const review: GithubReviewSummary = {
            id: 2902000 + posts.length, body: input.body, commitId: input.commitId,
            userLogin: 'fixture-2902-reviewer', state: 'COMMENTED',
            submittedAt: new Date().toISOString(), url: 'fixture://2902/review/' + posts.length,
          };
          reviews.push(review);
          if (posts.length === 1) throw new GithubReviewPostError('ambiguous', error);
          return { id: review.id, url: review.url };
        },
        dismissReview: async () => undefined,
      };
      const resume = (renderedBody: string) => reconcileGithubCommentReview({
        ...options, run, body: renderedBody, transport,
      });
      await expect(resume(body)).rejects.toThrow(error);
      const state = () => getPackReviewRun(run.id, options)?.githubReviewReconciliation;
      expect(state()).toMatchObject({
        phase: 'prepared', commentBody: body,
        postOutcome: mode === 'immediate-absence' ? 'definitely_rejected' : 'ambiguous',
        lastError: expect.stringContaining(error),
      });
      expect(posts).toHaveLength(1);
      readable = true;
      if (mode === 'later-absence') {
        await expect(resume(changed)).rejects.toThrow('resume the original run');
        expect(state()).toMatchObject({ phase: 'prepared', postOutcome: 'definitely_rejected', commentBody: body });
        expect(posts).toHaveLength(1);
      }
      const result = await resume(changed);
      expect(result.id).toBe(mode === 'later-present' ? 2902001 : 2902002);
      expect(state()).toMatchObject({
        phase: 'complete', postOutcome: 'accepted', commentBody: body, commentReviewId: result.id,
      });
      expect(posts).toEqual(Array.from({ length: mode === 'later-present' ? 1 : 2 },
        () => ({ event: 'COMMENT', body, commitId: HEAD })));
      await expect(resume(body)).resolves.toMatchObject({ id: result.id });
      await expect(resume(changed)).rejects.toThrow('GitHub review reconciliation body changed');
      expect(posts).toHaveLength(mode === 'later-present' ? 1 : 2);
      expect(listPackReviewRuns(options).map((record) => record.id)).toEqual([run.id]);
    },
  );

  it('Issue #2902 resumes journaled GPT delivery without a new run or GPT source', async () => {
    const prNumber = 290204;
    const f = await completedRequiredStage(prNumber);
    const source = originalSourceTransport(prNumber);
    const reviews: GithubReviewSummary[] = [];
    const posts: Array<{ event: string; body: string; commitId: string }> = [];
    const transport: GithubReviewTransport = {
      resolveActorLogin: async () => 'fixture-2902-reviewer',
      listReviews: async () => [...reviews],
      postReview: async (input) => {
        posts.push(input);
        if (posts.length === 1) {
          throw new GithubReviewPostError('ambiguous', 'GitHub PR review post failed: unexpected end of JSON input');
        }
        const review: GithubReviewSummary = {
          id: 2902042, state: 'COMMENTED', userLogin: 'fixture-2902-reviewer',
          body: input.body, commitId: input.commitId, submittedAt: new Date().toISOString(),
          url: 'https://github.com/' + repository + '/pull/' + prNumber + '#pullrequestreview-2902042',
        };
        reviews.push(review);
        return { id: review.id, url: review.url };
      },
      dismissReview: async () => undefined,
    };
    const startReview = commandStart2607(f.storeRoot, {
      ...f.fixture, fixtureGithubReviewTransport: transport,
      fixtureGptSourceCommentTransport: source.transport,
      fixtureBeforeGptSourceCommentCensus: source.publishOriginal,
    });
    const invoke = () => runPackGptReviewCommand({ prNumber, reviewer: 'gpt' }, {
      env: process.env, stderr: { write: () => undefined }, startReview,
    });
    const first = await invoke();
    expect(first.exitCode).toBe(1);
    const runId = String(first.result.runId);
    const options = { projectId: 'orchestrator-pack', storeRoot: f.storeRoot };
    const stored = getPackReviewRun(runId, options);
    expect(stored?.githubReviewReconciliation).toMatchObject({
      phase: 'prepared', postOutcome: 'definitely_rejected', commentBody: posts[0]?.body,
    });
    expect(posts).toHaveLength(1);
    const sourceCount = source.sent();
    expect(sourceCount).toBeGreaterThan(0);
    const second = await invoke();
    expect(second, JSON.stringify(second.result)).toMatchObject({
      exitCode: 0, result: { ok: true, created: false, recovered: true,
        runId, targetSha: HEAD, githubReviewId: 2902042 },
    });
    expect(posts).toEqual([posts[0], posts[0]]);
    expect(posts[0]).toMatchObject({ event: 'COMMENT', commitId: HEAD });
    expect(source.sent()).toBe(sourceCount);
    expect(listPackReviewRuns(options)).toHaveLength(2);
    expect(getPackReviewRun(runId, options)?.githubReviewReconciliation).toMatchObject({
      phase: 'complete', postOutcome: 'accepted', commentReviewId: 2902042,
      commentBody: posts[0]?.body,
    });
  });

  it('executes explicit Codex on T3 conflict-free H2 without a synthetic carry-over terminal', async () => {
    const prNumber = 260717;
    const h1 = '1'.repeat(40);
    const h2 = '2'.repeat(40);
    const storeRoot = fixtureRoot2607('opk-2607-exact-h2-carryover-');
    setupHarness(storeRoot);
    let observedStatus: string | undefined;
    const base = {
      projectId: 'orchestrator-pack', storeRoot, sourceRepoRoot: process.cwd(),
      prNumber, fixturePrState: 'OPEN' as const,
      fixturePrBody: 'Closes #' + prNumber,
      fixturePostReviewPrBody: 'Closes #' + prNumber,
      fixtureRepoSlug: repository, fixtureIssueNumber: prNumber,
      fixtureIssueTitle: '[T3] Explicit H2 reviewer',
      fixtureIssueBody: ['```complexity-tier', 'tier: T3', '```'].join('\n'),
      fixtureReviewStdout: cleanPayload(),
      fixtureRequiredStatusWriter: async (request: { state: string }) => { observedStatus = request.state; },
      fixtureRequiredStatusReader: async () => observedStatus,
      fixtureWorkerNotifier: async () => ({ state: 'delivered' as const, reason: 'fixture' }),
    };
    const first = await startPackReview({
      ...base, headSha: h1, fixtureCurrentPrHeadSha: h1, fixturePostReviewHeadSha: h1,
    });
    expect(first, JSON.stringify(first)).toMatchObject({ ok: true, created: true });
    expect(readPackReviewAuthority(prNumber, { storeRoot })?.cycle?.consumedRoundOrdinals).toEqual([1]);
    const log = join(storeRoot, 'actual-h2-invocations.jsonl');
    process.env.PACK_REVIEW_RUNNER_INVOCATION_LOG = log;
    const beforeInvocation = vi.fn(async () => {
      const authority = readPackReviewAuthority(prNumber, { storeRoot });
      expect(authority?.terminal?.targetSha).not.toBe(h2);
      expect(authority?.cycle?.consumedRoundOrdinals).toEqual([1]);
    });
    const second = await startPackReview({
      ...base, headSha: h2, fixtureCurrentPrHeadSha: h2, fixturePostReviewHeadSha: h2,
      reviewerOverride: 'codex', surface: 'pack-gpt-review',
      fixtureRequiredCiPolicy: { contexts: ['pr scope guard'], checks: [] },
      fixtureRequiredCiChecks: [{ name: 'pr scope guard', state: 'SUCCESS' }],
      fixtureRequiredCiHeadAfterGate: h2,
      fixtureCarryoverReplay: {
        kind: 'conflict_free_carryover', sourceHeadSha: h1, targetHeadSha: h2,
        mainSha: '3'.repeat(40), mergeBaseSha: '4'.repeat(40),
        replayTreeSha: '5'.repeat(40), replayDigest: 'two-parent-clean-merge',
      },
      fixtureCarryoverSourceCleanRunId: String(first.runId),
      fixtureAfterNativeInitialArmed: beforeInvocation,
    });
    expect(second, JSON.stringify(second)).toMatchObject({
      ok: true, created: true, headSha: h2, targetSha: h2,
      resolvedReviewer: 'codex', executedReviewer: 'codex',
      reviewerInvokedForThisRun: true,
    });
    expect(second.reviewerExecutionRunId).toBe(second.runId);
    expect(beforeInvocation).toHaveBeenCalledTimes(1);
    expect(JSON.parse(readFileSync(log, 'utf8').trim()).reviewer).toBe('codex');
    expect(readPackReviewAuthority(prNumber, { storeRoot })?.cycle?.consumedRoundOrdinals).toEqual([1, 2]);
  });

  it('accepts a real required native journal and COMMENT/status resume through explicit CLI', async () => {
    const prNumber = 260718;
    const storeRoot = fixtureRoot2607('opk-2607-native-required-resume-');
    setupHarness(storeRoot);
    const review = reviewTransport(prNumber, 'success');
    let observedStatus: string | undefined;
    let nativeInvocations = 0;
    const startReview = commandStart2607(storeRoot, {
      fixturePrBody: 'Closes #' + prNumber,
      fixturePostReviewPrBody: 'Closes #' + prNumber,
      fixtureIssueNumber: prNumber, fixtureIssueTitle: '[T3] Required journal resume',
      fixtureIssueBody: ['```complexity-tier', 'tier: T3', '```'].join('\n'),
      fixtureGithubReviewTransport: review.transport,
      fixtureAfterNativeInitialArmed: async () => { nativeInvocations += 1; },
      fixtureRequiredStatusWriter: async (request: { state: string }) => { observedStatus = request.state; },
      fixtureRequiredStatusReader: async () => observedStatus,
      fixtureWorkerNotifier: async () => ({ state: 'delivered' as const, reason: 'fixture' }),
    });
    const seeded = createPackReviewRun({
      projectId: 'orchestrator-pack', storeRoot, prNumber, headSha: HEAD,
      trustedPackRoot: process.cwd(), sourceRepoRoot: process.cwd(),
      canonicalRepository: repository, resolvedReviewer: 'codex',
    }).run;
    const recordedAtUtc = new Date().toISOString();
    updatePackReviewRun(seeded.id, {
      status: 'reviewing', latestRunStatus: 'reviewing',
      resolvedReviewer: 'codex', executedReviewer: 'codex',
      reviewerInvokedForThisRun: true, reviewerExecutionRunId: seeded.id,
      reviewVerdict: 'clean', findingCount: 0, findings: [],
      journalOutcome: {
        state: 'persisted', reason: 'verdict_persisted', recordedAtUtc,
        idempotencyKey: `verdict:${seeded.id}:${HEAD}`, attempts: 1,
      },
      deliveryOutcomes: {
        githubComment: {
          state: 'failed', recordedAtUtc, reason: 'initial COMMENT transport failed',
          idempotencyKey: `github-comment:${seeded.id}:${HEAD}`,
        },
      },
    }, { projectId: 'orchestrator-pack', storeRoot });
    const resumed = await runPackGptReviewCommand({ prNumber, reviewer: 'codex' }, {
      env: process.env, stderr: { write: () => undefined }, startReview,
    });
    expect(resumed, JSON.stringify(resumed.result)).toMatchObject({
      exitCode: 0,
      result: {
        ok: true, created: false, reused: true, recovered: true,
        reason: 'resumed_journaled_delivery', deliveryReason: 'completed',
        headSha: HEAD, targetSha: HEAD, runId: seeded.id,
        resolvedReviewer: 'codex', executedReviewer: 'codex',
        reviewerInvokedForThisRun: true,
        deliveryOutcomes: {
          githubComment: { state: 'succeeded' },
          requiredStatus: { state: 'succeeded' },
        },
      },
    });
    expect(resumed.result.reviewerExecutionRunId).toBe(seeded.id);
    expect(resumed.result).not.toHaveProperty('publicationVerified');
    expect(nativeInvocations).toBe(0);
    expect(review.posts()).toBe(1);
  });

  it('recovers a crash before required GPT aggregate from original credentialed comments through explicit CLI', async () => {
    const prNumber = 260719;
    const storeRoot = fixtureRoot2607('opk-2607-required-gpt-crash-');
    setupHarness(storeRoot);
    historicalGptCycle(storeRoot, prNumber, HEAD, 'T1');
    const source = originalSourceTransport(prNumber);
    const review = reviewTransport(prNumber, 'success');
    let observedStatus: string | undefined;
    const fixture = {
      fixturePrBody: 'Closes #' + prNumber,
      fixturePostReviewPrBody: 'Closes #' + prNumber,
      fixtureIssueNumber: prNumber, fixtureIssueTitle: '[T1] Required GPT crash',
      fixtureIssueBody: issueBody,
      fixtureGptSourceCommentTransport: source.transport,
      fixtureBeforeGptSourceCommentCensus: source.publishOriginal,
      fixtureGithubReviewTransport: review.transport,
      fixtureRequiredStatusWriter: async (request: { state: string }) => { observedStatus = request.state; },
      fixtureRequiredStatusReader: async () => observedStatus,
    };
    const first = await runPackGptReviewCommand({ prNumber, reviewer: 'gpt' }, {
      env: process.env, stderr: { write: () => undefined },
      startReview: commandStart2607(storeRoot, {
        ...fixture, fixtureCrashAfterGptSourceCredentialedCount: 1,
      }),
    });
    expect(first.exitCode).toBe(1);
    expect(source.sent()).toBe(1);
    const originalId = String(first.result.runId);
    expect(getPackReviewRun(originalId, { projectId: 'orchestrator-pack', storeRoot })).toMatchObject({
      reviewerExecutionRunId: undefined, executedReviewer: undefined,
      reviewVerdict: undefined,
    });
    const resumed = await runPackGptReviewCommand({ prNumber, reviewer: 'gpt' }, {
      env: process.env, stderr: { write: () => undefined },
      startReview: commandStart2607(storeRoot, fixture),
    });
    expect(resumed, JSON.stringify(resumed.result)).toMatchObject({
      exitCode: 0,
      result: {
        ok: true, created: false, reused: true, recovered: true,
        reason: 'resumed_journaled_delivery', runId: originalId,
        headSha: HEAD, targetSha: HEAD,
        publicationVerified: true, publicationHeadSha: HEAD,
        resolvedReviewer: 'gpt', executedReviewer: 'gpt',
        reviewerInvokedForThisRun: true,
        githubReviewId: expect.any(Number),
      },
    });
    expect(resumed.result.reviewerExecutionRunId).toBe(originalId);
    expect(source.sent()).toBe(1);
    expect(review.posts()).toBe(1);
    expect(listPackReviewRuns({ projectId: 'orchestrator-pack', storeRoot })).toHaveLength(1);
    expect(getPackReviewRun(originalId, { projectId: 'orchestrator-pack', storeRoot }))
      .toMatchObject({
        reviewVerdict: 'clean', reviewerExecutionRunId: originalId,
        reviewerInvokedForThisRun: true, journalOutcome: { state: 'persisted' },
        deliveryOutcomes: {
          githubComment: { state: 'succeeded' },
          requiredStatus: { state: 'succeeded' },
        },
      });
  });

  it('refuses contradictory invocation provenance during required GPT credentialed recovery', async () => {
    const prNumber = 260720;
    const storeRoot = fixtureRoot2607('opk-2607-required-gpt-origin-conflict-');
    setupHarness(storeRoot);
    historicalGptCycle(storeRoot, prNumber, HEAD, 'T1');
    const source = originalSourceTransport(prNumber);
    const review = reviewTransport(prNumber, 'success');
    const fixture = {
      fixturePrBody: 'Closes #' + prNumber,
      fixturePostReviewPrBody: 'Closes #' + prNumber,
      fixtureIssueNumber: prNumber, fixtureIssueTitle: '[T1] Credentialed original',
      fixtureIssueBody: issueBody,
      fixtureGptSourceCommentTransport: source.transport,
      fixtureBeforeGptSourceCommentCensus: source.publishOriginal,
      fixtureGithubReviewTransport: review.transport,
      fixtureRequiredStatusWriter: async () => undefined,
      fixtureRequiredStatusReader: async () => 'success',
    };
    const first = await runPackGptReviewCommand({ prNumber, reviewer: 'gpt' }, {
      env: process.env, stderr: { write: () => undefined },
      startReview: commandStart2607(storeRoot, {
        ...fixture, fixtureCrashAfterGptSourceCredentialedCount: 1,
      }),
    });
    expect(first.exitCode).toBe(1);
    const id = String(first.result.runId);
    updatePackReviewRun(id, {
      executedReviewer: 'codex', reviewerInvokedForThisRun: false, reviewerExecutionRunId: 'foreign-run-id',
    }, { projectId: 'orchestrator-pack', storeRoot });
    const second = await runPackGptReviewCommand({ prNumber, reviewer: 'gpt' }, {
      env: process.env, stderr: { write: () => undefined },
      startReview: commandStart2607(storeRoot, fixture),
    });
    expect(second.exitCode).toBe(1);
    const original = getPackReviewRun(id, { projectId: 'orchestrator-pack', storeRoot });
    expect(original?.reviewerInvokedForThisRun).toBe(false);
    expect(original?.executedReviewer).toBe('codex');
    expect(original?.reviewerExecutionRunId).toBe('foreign-run-id');
    expect(original?.journalOutcome?.state).not.toBe('persisted');
    expect(review.posts()).toBe(0);
  });

  describe('Issue #2679 runner-level acquired claims', () => {
    it('keeps a previously failed supplemental journal fenced without another send or publication', async () => {
      const prNumber = 260721;
      const f = await completedRequiredStage(prNumber);
      const review = reviewTransport(prNumber, 'ambiguous');
      const source = originalSourceTransport(prNumber);
      const gptSends: string[] = [];
      const startReview = commandStart2607(f.storeRoot, {
        ...f.fixture, fixtureGithubReviewTransport: review.transport,
        fixtureGptSourceCommentTransport: source.transport,
        fixtureBeforeGptSourceCommentCensus: source.publishOriginal,
        fixtureAfterGptInvocationBound: async ({ slotId }: { slotId: string }) => {
          gptSends.push(slotId);
        },
      });
      const invoke = () => runPackGptReviewCommand({ prNumber, reviewer: 'gpt' }, {
        env: process.env, stderr: { write: () => undefined }, startReview,
      });
      const first = await invoke();
      expect(first.exitCode).toBe(1);
      const runId = String(first.result.runId);
      const options = { projectId: 'orchestrator-pack', storeRoot: f.storeRoot };
      expect(getPackReviewRun(runId, options)).toMatchObject({
        reviewVerdict: 'clean', journalOutcome: { state: 'persisted' },
        automaticBudgetDisposition: 'non_consuming_explicit',
      });
      const sentCount = gptSends.length;
      const sourceCount = source.sent();
      expect(sentCount).toBeGreaterThan(0);
      expect(sourceCount).toBeGreaterThan(0);
      expect(review.posts()).toBe(1);
      // The original status predates the new claim; its raw failed row is not
      // proof that the resumed invocation just wrote the terminal.
      setPackReviewRunTerminal(runId, 'failed', { failureReason: 'prior_invocation_failed' }, options);
      const old = getPackReviewRun(runId, options);
      expect(old).toMatchObject({ status: 'failed', latestRunStatus: 'failed' });
      const dir = process.env.OPK_REVIEW_CLAIM_DIR!;
      const terminalDir = join(dir, 'terminal'), auditDir = join(dir, 'audit');
      const beforeTerminals = new Set(readdirSync(terminalDir));
      const beforeAudits = new Set(readdirSync(auditDir));

      // Journal delivery may restore a covering verdict after the previous
      // invocation's failed row. Its ordinary run_started completion is not
      // the fresh-terminal fast release and never makes this claim retryable.
      const resumed = await invoke();
      // The CLI intentionally maps every created:false failure to review_not_started.
      // runnerReason preserves startPackReview's exact supplemental disposition.
      expect(resumed).toMatchObject({
        exitCode: 1, result: { ok: false, created: false, reused: true,
          reason: 'review_not_started', runnerReason: 'supplemental_delivery_unverified', runId },
      });
      const terminal = readdirSync(terminalDir).filter((name) => !beforeTerminals.has(name))
        .map((name) => JSON.parse(readFileSync(join(terminalDir, name), 'utf8')));
      expect(terminal).toContainEqual(expect.objectContaining({
        state: 'terminal', outcome: 'run_started', boundRunId: runId,
        projectNamespace: 'orchestrator-pack', prNumber, headSha: HEAD,
      }));
      expect(terminal.some((x) => x.outcome === 'released_after_run_terminalized')).toBe(false);
      const audit = readdirSync(auditDir).filter((name) => !beforeAudits.has(name))
        .map((name) => JSON.parse(readFileSync(join(auditDir, name), 'utf8')));
      expect(audit).toContainEqual(expect.objectContaining({
        outcome: 'run_started', decisionSource: 'completion',
      }));
      expect(audit.some((x) => x.outcome === 'released_after_run_terminalized')).toBe(false);
      expect(existsSync(join(dir, 'pr-' + prNumber + '-' + HEAD + '.json'))).toBe(false);
      expect(getPackReviewRun(runId, options)).toMatchObject({
        status: 'up_to_date', latestRunStatus: 'up_to_date',
        journalOutcome: old!.journalOutcome,
        deliveryOutcomes: { githubComment: expect.objectContaining({ state: 'failed' }) },
      });
      expect(gptSends).toHaveLength(sentCount);
      expect(source.sent()).toBe(sourceCount);
      expect(review.posts()).toBe(1);
      expect(f.statusWrites).toHaveLength(f.statusCount);
    });

    it('audits a freshly failed harvest claim after review publication, without a repeat send or post', async () => {
      const prNumber = 260722;
      const storeRoot = fixtureRoot2607('opk-2679-harvest-');
      setupHarness(storeRoot);
      historicalGptCycle(storeRoot, prNumber, HEAD, 'T3');
      process.env.PACK_REVIEWER = 'gpt';
      process.env.PACK_REVIEW_BOUND_REVIEWER = 'gpt';
      const source = originalSourceTransport(prNumber);
      const review = reviewTransport(prNumber, 'success');
      const sent: string[] = [];
      const attempts: Record<string, Array<{ stdout: string; exitCode: number }>> = {};
      const input: Parameters<typeof startPackReview>[0] = {
        projectId: 'orchestrator-pack', storeRoot, sourceRepoRoot: process.cwd(),
        prNumber, headSha: HEAD, reviewerOverride: 'gpt',
        fixtureCurrentPrHeadSha: HEAD, fixturePostReviewHeadSha: HEAD,
        fixturePrState: 'OPEN', fixtureRepoSlug: repository,
        fixturePrBody: 'Closes #' + prNumber, fixturePostReviewPrBody: 'Closes #' + prNumber,
        fixtureIssueNumber: prNumber, fixtureIssueTitle: '[T3] Acquired harvest failure',
        fixtureIssueBody: ['```complexity-tier', 'tier: T3', '```'].join('\n'), fixtureReviewStdout: cleanPayload(),
        fixtureReviewBySourceSlot: attempts,
        fixtureAfterGptInvocationBound: async ({ slotId, invocationId }) => {
          sent.push(slotId);
          const terminal = {
            schema: 'turn-result/v1', state: 'ok', scope: 'invocation',
            cause: 'completed_page_only', invocation_id: invocationId, send_count: 1,
          };
          attempts[slotId] = slotId === 'source-02'
            ? [{ exitCode: 1, stdout: JSON.stringify({
              ...terminal, review_harvest_class: 'harvest_failed',
              review_evidence: {
                adapterPromptPath: '/fixture/' + invocationId + '/adapter-prompt.txt',
                terminalReplyPath: '/fixture/' + invocationId + '/terminal-reply.txt',
                mappingErrorPath: '/fixture/' + invocationId + '/mapping-error.txt',
                adapterStdoutPath: '/fixture/' + invocationId + '/adapter-stdout.json',
              },
            }) }]
            : [{ exitCode: 0, stdout: JSON.stringify(terminal) + '\n' + cleanPayload() }];
        },
        // The harvest path uses the existing harness source resolution; a
        // credentialed census transport would divert into early scoped recovery.
        fixtureBeforeGptSourceCommentCensus: async ({ slotId, identity }) => {
          if (slotId !== 'source-02') await source.publishOriginal({ identity });
        },
        fixtureGithubReviewTransport: review.transport,
        fixtureRequiredStatusWriter: async () => undefined,
      };
      const startedAt = Date.now();
      const failed = await startPackReview(input);
      expect(Date.now() - startedAt).toBeLessThan(5_000);
      expect(failed).toMatchObject({
        ok: false, created: true, reused: false, reason: 'harvest_failed',
        status: 'failed', githubReviewId: expect.any(Number),
      });
      const runId = String(failed.runId);
      const options = { projectId: 'orchestrator-pack', storeRoot };
      expect(getPackReviewRun(runId, options)).toMatchObject({
        id: runId, projectId: 'orchestrator-pack', prNumber, targetSha: HEAD,
        status: 'failed', latestRunStatus: 'failed', failureReason: 'harvest_failed',
        githubReviewId: failed.githubReviewId, githubReviewUrl: failed.githubReviewUrl,
        githubReviewEvent: 'COMMENT',
      });
      const dir = process.env.OPK_REVIEW_CLAIM_DIR!;
      const terminals = readdirSync(join(dir, 'terminal'))
        .map((name) => JSON.parse(readFileSync(join(dir, 'terminal', name), 'utf8')))
        .filter((x) => x.prNumber === prNumber && x.headSha === HEAD);
      expect(terminals.filter((x) => x.outcome === 'released_after_run_terminalized')).toHaveLength(1);
      expect(terminals).toContainEqual(expect.objectContaining({
        state: 'terminal', outcome: 'released_after_run_terminalized',
        projectNamespace: 'orchestrator-pack', prNumber, headSha: HEAD,
        runId, boundRunId: runId, runStatus: 'failed', latestRunStatus: 'failed',
        holder: expect.objectContaining({ generation: expect.any(String) }),
      }));
      const audit = readdirSync(join(dir, 'audit'))
        .map((name) => JSON.parse(readFileSync(join(dir, 'audit', name), 'utf8')))
        .filter((x) => x.prNumber === prNumber && x.headSha === HEAD);
      expect(audit).toContainEqual(expect.objectContaining({
        outcome: 'released_after_run_terminalized', decisionSource: 'completion',
        runId, boundRunId: runId, runStatus: 'failed', latestRunStatus: 'failed',
      }));
      expect(existsSync(join(dir, 'pr-' + prNumber + '-' + HEAD + '.json'))).toBe(false);
      const sentBefore = sent.length, sourcesBefore = source.sent();
      expect(sentBefore).toBeGreaterThan(0);
      expect(sourcesBefore).toBeGreaterThan(0);
      expect(review.posts()).toBe(1);
      const repeated = await startPackReview(input);
      expect(repeated.created).not.toBe(true);
      expect(sent).toHaveLength(sentBefore);
      expect(source.sent()).toBe(sourcesBefore);
      expect(review.posts()).toBe(1);
      expect(getPackReviewRun(runId, options)?.status).toBe('failed');
    });
  });

});


describe('Issue #2629 zero-dispatch rate-limit terminal recovery', () => {
  const projectId = 'leopoker';
  const prNumber = 345;
  const repository = 'chetwerikoff/orchestrator-pack';
  const issueBody = [
    String.fromCharCode(96).repeat(3) + 'complexity-tier',
    'tier: T2',
    String.fromCharCode(96).repeat(3),
  ].join('\n');
  const exactCommand = 'OPK_PROJECT_ID=leopoker npm run --silent pack-gpt-review -- --project leopoker --pr-number 345';

  function fixture(input: {
    mutate?: (slot: PackReviewGptRoundRecord['sourceSlots'][number]) =>
      PackReviewGptRoundRecord['sourceSlots'][number];
    commentMode?: 'missing' | 'duplicate' | 'unavailable-actor' | 'unavailable-census';
    historicalClaim?: boolean;
    logicalRoundCap?: number;
    reviewCycleId?: string;
    tieredHistory?: boolean;
  } = {}) {
    const root = mkdtempSync(join(tmpdir(), 'opk-2629-rate-limit-'));
    roots.push(root);
    const storeRoot = join(root, 'store');
    setupHarness(storeRoot);
    const projects = join(process.env.XDG_CONFIG_HOME!, 'orchestrator-pack', 'projects');
    writeFileSync(join(projects, 'leopoker.json'), JSON.stringify({
      projectId, repository, primaryRoot: process.cwd(), defaultBranch: 'main',
      orcaWorkspacePattern: '^test-only$', orchestratorTitlePattern: '^test-only$',
      browserGpt: { projectUrl: 'https://chatgpt.com/g/fixture/project' },
    }));
    process.env.OPK_PROJECT_ID = projectId;
    process.env.PACK_REVIEWER = 'gpt';
    process.env.PACK_REVIEW_BOUND_REVIEWER = 'gpt';
    process.env.PACK_GPT_BROWSER_PROFILE = join(root, 'chrome-profile');
    process.env.PACK_GPT_BROWSER_CDP = 'http://127.0.0.1:9222';
    process.env.CHATGPT_BROWSER_TURN_STATE_DIR = join(root, 'browser-state');
    const profileKey = configuredProfileKey(
      process.env.PACK_GPT_BROWSER_PROFILE,
      process.env.PACK_GPT_BROWSER_CDP,
    );
    const options = { projectId, storeRoot };
    const authority = input.reviewCycleId
      ? initializePackReviewAuthority({ prNumber, headSha: HEAD, tier: 'T2', options: { storeRoot } })
      : historicalGptCycle(storeRoot, prNumber, HEAD, 'T2');
    const accountingVersion = input.tieredHistory ? PACK_REVIEW_TIERED_SOURCE_ACCOUNTING_VERSION : PACK_REVIEW_LOGICAL_CAP_MAP_VERSION;
    const cardinality = input.tieredHistory ? 2 : 3;
    const round: PackReviewGptRoundRecord = {
      schema: 'pack-review-gpt-round/v1', reviewer: 'gpt', tier: 'T2',
      accountingVersion,
      roundOrdinal: 1, cardinality, issueNumber: prNumber,
      boundIssueSnapshotDigest: computeBoundIssueSnapshotHash(issueBody),
      sourceSlots: Array.from({ length: cardinality }, (_, index) => index + 1).map((ordinal) => {
        const invocationId = '00002629-0000-4000-8000-00000000000' + ordinal;
        const cause = ordinal === 1 ? 'account_conversations_http_429' : 'account_cooldown_active';
        const slot: PackReviewGptRoundRecord['sourceSlots'][number] = {
          slotId: 'source-' + String(ordinal).padStart(2, '0'),
          ordinal, lifecycle: 'terminal', invocationId, attemptOrdinal: 1,
          admissionStartedAtUtc: '2026-01-01T00:00:00.000Z',
          launchProfileKey: profileKey,
          launchCdpUrl: process.env.PACK_GPT_BROWSER_CDP,
          terminalClass: 'rate_limit:' + cause,
          terminalResult: {
            schema: 'turn-result/v1', state: 'rate_limit', cause,
            scope: 'invocation', invocation_id: invocationId,
            send_count: 0, send_attempted: false,
          },
        };
        return ordinal === 1 && input.mutate ? input.mutate(slot) : slot;
      }),
    };
    const original = createPackReviewRun({
      ...options, prNumber, headSha: HEAD,
      trustedPackRoot: process.cwd(), sourceRepoRoot: process.cwd(),
      canonicalRepository: repository,
      accountingVersion,
      reviewCycleId: input.reviewCycleId ?? authority.cycle!.cycleId,
      logicalRoundOrdinal: 1, logicalRoundCap: input.logicalRoundCap ?? 1,
      automaticBudgetDisposition: 'consume',
      resolvedReviewer: 'gpt', reviewRound: round,
    }).run;
    let historicalClaimPath: string | undefined;
    if (input.historicalClaim) {
      const claim = acquireReviewStartClaim({
        projectId, prNumber, headSha: HEAD,
        surface: 'fixture-2629-historical-claim', startReason: 'fixture-first-attempt',
        reviewRuns: listPackReviewRuns(options),
      });
      expect(claim.acquired, JSON.stringify(claim)).toBe(true);
      const completed = completeAfterRunInvoke(claim, listPackReviewRuns(options));
      expect(completed).toMatchObject({ ok: true, outcome: 'run_started' });
      historicalClaimPath = String(completed.terminalPath);
      expect(existsSync(historicalClaimPath)).toBe(true);
    }
    updatePackReviewRun(original.id, {
      status: 'failed', latestRunStatus: 'failed',
      failureReason: `gpt_source_non_complete:after_grace_zero_usable:0/${cardinality}`,
      completedAtUtc: new Date().toISOString(),
      runnerPid: 2147483647,
    }, options);
    const originalSlots = getPackReviewRun(original.id, options)!.reviewRound!.sourceSlots;
    const comments: PackGptSourceGithubComment[] = [];
    const actor = 'fixture-2629-source';
    const commentTransport: PackGptSourceCommentTransport = {
      resolveActorLogin: async () => {
        if (input.commentMode === 'unavailable-actor') throw new Error('synthetic actor lookup failure');
        return actor;
      },
      listComments: async () => {
        if (input.commentMode === 'unavailable-census') throw new Error('synthetic paginated census failure');
        return [...comments];
      },
      getComment: async (id) => {
        const found = comments.find((item) => item.id === id);
        if (!found) throw new Error('original comment unreadable');
        return found;
      },
    };
    const publish = ({ identity }: { identity: PackGptSourceIdentity }) => {
      const index = comments.length + 1;
      const timestamp = new Date().toISOString();
      const id = 2629000 + index;
      comments.push({
        id, body: formatPackGptSourceCommentEnvelope(identity, 'NO_FINDINGS'),
        actorLogin: actor, createdAt: timestamp, updatedAt: timestamp,
        url: 'https://github.com/' + repository + '/pull/' + prNumber + '#issuecomment-' + id,
        issueUrl: 'https://api.github.com/repos/' + repository + '/issues/' + prNumber,
      });
    };
    if (input.commentMode === 'duplicate') {
      const first = originalSlots[0]!;
      const identity: PackGptSourceIdentity = {
        repository, prNumber, headSha: HEAD, runId: original.id,
        slotId: first.slotId, invocationId: first.invocationId!,
      };
      publish({ identity });
      publish({ identity });
    }
    const reviews: GithubReviewSummary[] = [];
    const reviewTransport: GithubReviewTransport = {
      resolveActorLogin: async () => 'fixture-2629-final',
      listReviews: async () => [...reviews],
      postReview: async ({ body, commitId }) => {
        const id = 2629990 + reviews.length;
        const url = 'https://github.com/' + repository + '/pull/' + prNumber + '#pullrequestreview-' + id;
        reviews.push({
          id, body, commitId, state: 'COMMENTED',
          submittedAt: new Date().toISOString(),
          userLogin: 'fixture-2629-final', url,
        });
        return { id, url };
      },
      dismissReview: async () => undefined,
    };
    let requiredStatus: string | undefined;
    const statusWrites: string[] = [];
    const writeRequiredStatus = async (request: { state: string }) => {
      requiredStatus = request.state;
      statusWrites.push(request.state);
    };
    const common = {
      ...options, prNumber, repoSlug: repository, sourceRepoRoot: process.cwd(), headSha: HEAD,
      fixtureCurrentPrHeadSha: HEAD, fixturePostReviewHeadSha: HEAD,
      fixtureRepoSlug: repository, fixturePrState: 'OPEN' as const,
      fixturePrBody: 'Closes #' + prNumber,
      fixturePostReviewPrBody: 'Closes #' + prNumber,
      fixtureIssueNumber: prNumber,
      fixtureIssueTitle: '[T2] Synthetic LeoPoker GPT rate limit',
      fixtureIssueBody: issueBody,
      fixtureGptSourceCommentTransport: commentTransport,
      fixtureRequiredStatusWriter: writeRequiredStatus,
      fixtureRequiredStatusReader: async () => requiredStatus,
      fixtureWorkerNotifier: async () => ({ state: 'delivered' as const, reason: 'fixture' }),
    };
    const reconcile = (overrides: Record<string, unknown> = {}) => reconcileStalePackReviewRuns({
      ...common, ...overrides,
    });
    const freshStarts: string[] = [];
    const start = (overrides: Record<string, unknown> = {}) =>
      runPackGptReviewCommand({ projectId, prNumber }, {
        env: process.env, stderr: { write: () => undefined },
        startReview: (request) => startPackReview({
          ...request,
          ...common,
          fixtureRequiredCiPolicy: {
            contexts: ['verify orchestrator-pack structure', 'pr scope guard', 'orchestrator-pack/pack-review'],
            checks: [],
          },
          fixtureRequiredCiChecks: [
            { name: 'verify orchestrator-pack structure', state: 'SUCCESS' },
            { name: 'pr scope guard', state: 'SUCCESS' },
            { name: 'orchestrator-pack/pack-review', state: 'PENDING' },
          ],
          fixtureRequiredCiHeadAfterGate: HEAD,
          fixtureReviewStdout: cleanPayload(),
          fixtureBeforeGptSourceCommentCensus: publish,
          fixtureGithubReviewTransport: reviewTransport,
          fixtureAfterGptInvocationBound: ({ slotId }) => { freshStarts.push(slotId); },
          ...overrides,
        }),
      });
    const cooldownPath = join(profileDirs(profileKey).locks, 'state-light-account-cooldown.v1.json');
    const setCooldown = (value?: unknown) => {
      if (value !== undefined) writeFileSync(cooldownPath, JSON.stringify({ cooldown_until_ms: value }));
    };
    return {
      options, original, originalSlots, profileKey, comments, publish, commentTransport,
      reconcile, start, setCooldown, statusWrites, reviews, freshStarts,
      cooldownPath, historicalClaimPath,
    };
  }

  it.each(['future', 'expired', 'malformed', 'unavailable', 'invalid', 'unreadable', 'unresolvable'] as const)(
    'returns a verified fresh-run command after rate-limit recovery with %s cooldown',
    async (mode) => {
      const f = fixture();
      const future = Date.now() + 240_000;
      if (mode === 'future') f.setCooldown(future);
      if (mode === 'expired') f.setCooldown(Date.now() - 10_000);
      if (mode === 'malformed') f.setCooldown('not-a-number');
      if (mode === 'invalid') f.setCooldown(Date.now() + 600_000);
      if (mode === 'unreadable') mkdirSync(f.cooldownPath);
      if (mode === 'unresolvable') delete process.env.PACK_GPT_BROWSER_PROFILE;
      const result = await f.reconcile();
      const row = result.results.find((item) => item.runId === f.original.id && typeof item.nextAction === 'string');
      expect(row).toMatchObject({ terminalized: false, statusReconciled: true });
      expect(String(row!.nextAction)).toContain(exactCommand);
      expect(String(row!.nextAction)).not.toContain('scripts/pack-review-runner.ts reconcile');
      if (mode === 'future') {
        expect(String(row!.nextAction)).toContain(new Date(future).toISOString());
        expect(String(row!.nextAction)).toContain('after the shared account cooldown');
      } else {
        expect(String(row!.nextAction)).toContain('start the fresh review run now:');
      }
      expect(getPackReviewRun(f.original.id, f.options)).toMatchObject({
        status: 'failed', failureReason: 'gpt_source_non_complete:after_grace_zero_usable:0/3',
        deliveryOutcomes: { requiredStatus: { state: 'succeeded' } },
      });
      expect(readPackReviewAuthority(prNumber, { storeRoot: f.options.storeRoot })
        ?.cycle?.consumedRoundOrdinals).toEqual([]);
    },
  );

  it('enters one original-SHA PR-led fresh run, preserves historic failed source IDs and terminal claim', async () => {
    const f = fixture({ historicalClaim: true });
    f.setCooldown(Date.now() - 5_000);
    const historicalClaimPath = f.historicalClaimPath!;
    expect(existsSync(historicalClaimPath)).toBe(true);
    const originalClaimBytes = readFileSync(historicalClaimPath, 'utf8');
    const reconciled = await f.reconcile();
    expect(String(reconciled.results.find((row) => row.runId === f.original.id && typeof row.nextAction === 'string')?.nextAction))
      .toContain(exactCommand);

    const next = await f.start();
    expect(next.result, JSON.stringify(next.result)).toMatchObject({
      created: true, reused: false, prNumber, headSha: HEAD, publicationVerified: true,
    });
    const newId = String(next.result.runId);
    expect(newId).not.toBe(f.original.id);
    expect(f.freshStarts).toEqual(['source-01', 'source-02', 'source-03']);
    const old = getPackReviewRun(f.original.id, f.options)!;
    expect(old).toMatchObject({
      id: f.original.id, status: 'failed',
      failureReason: 'gpt_source_non_complete:after_grace_zero_usable:0/3',
    });
    expect(old.reviewVerdict).toBeUndefined();
    expect(old.journalOutcome).toBeUndefined();
    expect(old.reviewRound!.sourceSlots).toEqual(f.originalSlots);
    expect(listPackReviewRuns(f.options)).toHaveLength(2);
    expect(getPackReviewRun(newId, f.options)?.reviewRound?.sourceSlots.map((slot) => slot.invocationId))
      .not.toEqual(f.originalSlots.map((slot) => slot.invocationId));
    expect(existsSync(historicalClaimPath)).toBe(true);
    expect(readFileSync(historicalClaimPath, 'utf8')).toBe(originalClaimBytes);
    expect(f.reviews).toHaveLength(1);
    expect(readPackReviewAuthority(prNumber, { storeRoot: f.options.storeRoot })
      ?.cycle?.consumedRoundOrdinals).toEqual([1]);

    const repeated = await f.start();
    expect(repeated.result.created).not.toBe(true);
    expect(listPackReviewRuns(f.options)).toHaveLength(2);
    expect(f.reviews).toHaveLength(1);
  });

  it.each([
    ['positive send count within rate_limit terminal', (slot: PackReviewGptRoundRecord['sourceSlots'][number]) => ({
      ...slot, terminalClass: 'possible_delivery',
      terminalResult: {
        ...(slot.terminalResult as Record<string, unknown>),
        send_count: 1, send_attempted: true,
      },
    })],
    ['send attempted despite count zero', (slot: PackReviewGptRoundRecord['sourceSlots'][number]) => ({
      ...slot, terminalResult: { ...(slot.terminalResult as Record<string, unknown>), send_attempted: true },
    })],
    ['persisted dispatch phase', (slot: PackReviewGptRoundRecord['sourceSlots'][number]) => ({
      ...slot, terminalResult: {
        ...(slot.terminalResult as Record<string, unknown>),
        diagnostics: { persisted_observation: { phase: 'dispatching', send_count: 0 } },
      },
    })],
    ['unknown original send count', (slot: PackReviewGptRoundRecord['sourceSlots'][number]) => ({
      ...slot, terminalClass: 'possible_delivery/missing_result',
      terminalResult: { kind: 'missing_terminal_result', noResend: true },
    })],
    ['missing original terminal evidence', (slot: PackReviewGptRoundRecord['sourceSlots'][number]) => ({
      ...slot, lifecycle: 'invocation_started' as const,
      terminalClass: undefined, terminalResult: undefined,
    })],
    ['rotated original invocation identity', (slot: PackReviewGptRoundRecord['sourceSlots'][number]) => ({
      ...slot,
      invocationId: '00002629-0000-4000-8000-000000000099',
      attemptOrdinal: 2,
      attemptHistory: [{
        invocationId: slot.invocationId!, attemptOrdinal: 1, terminalClass: slot.terminalClass!,
      }],
      terminalResult: {
        ...(slot.terminalResult as Record<string, unknown>),
        invocation_id: '00002629-0000-4000-8000-000000000099',
      },
    })],
    ['second attempt', (slot: PackReviewGptRoundRecord['sourceSlots'][number]) => ({
      ...slot, attemptOrdinal: 2,
    })],
    ['attempt history', (slot: PackReviewGptRoundRecord['sourceSlots'][number]) => ({
      ...slot, attemptHistory: [{
        invocationId: 'previous-2629', attemptOrdinal: 1, terminalClass: 'rate_limit:account_cooldown_active',
      }],
    })],
    ['possible delivery', (slot: PackReviewGptRoundRecord['sourceSlots'][number]) => ({
      ...slot, terminalClass: 'possible_delivery',
      terminalResult: { ...(slot.terminalResult as Record<string, unknown>), send_attempted: true },
    })],
    ['contradictory source reconciliation', (slot: PackReviewGptRoundRecord['sourceSlots'][number]) => ({
      ...slot, terminalResult: { ...(slot.terminalResult as Record<string, unknown>), source_comment_reconciliation: 'conflict' },
    })],
  ] as const)('starts a fresh run ID after terminal failed history with %s', async (_name, mutate) => {
    // Issue #2870: a failed no-verdict GPT run is history whatever its source
    // evidence. It is never resumed, resent or mutated; a new run ID starts.
    const f = fixture({ mutate });
    const reconciled = await f.reconcile();
    const nextAction = String(reconciled.results.find(
      (row) => row.runId === f.original.id && typeof row.nextAction === 'string',
    )?.nextAction);
    expect(nextAction).toContain(exactCommand);
    expect(nextAction).toContain('start the fresh review run now:');
    expect(nextAction).not.toContain('observe the original GPT turn');
    expect(f.freshStarts).toEqual([]);
    const next = await f.start();
    expect(next.result, JSON.stringify(next.result)).toMatchObject({ created: true, reused: false });
    expect(String(next.result.runId)).not.toBe(f.original.id);
    expect(listPackReviewRuns(f.options)).toHaveLength(2);
    // Only the fresh run's slots launch; the failed invocation is never resent.
    expect(f.freshStarts).toEqual(['source-01', 'source-02', 'source-03']);
    expect(getPackReviewRun(f.original.id, f.options)).toMatchObject({
      status: 'failed', reviewRound: { roundOrdinal: 1 },
    });
    expect(getPackReviewRun(f.original.id, f.options)?.reviewVerdict).toBeUndefined();
    expect(getPackReviewRun(f.original.id, f.options)?.reviewRound?.sourceSlots)
      .toEqual(f.originalSlots);
  });

  it.each(['duplicate', 'unavailable-actor', 'unavailable-census'] as const)(
    'starts a fresh run ID after terminal failed history with %s original comment census', async (commentMode) => {
      const f = fixture({ commentMode });
      // A failed census cannot reconcile the status, so reconcile may keep its
      // evidence-restoration action; the start path no longer depends on it.
      await f.reconcile();
      expect(f.freshStarts).toEqual([]);
      const next = await f.start();
      expect(next.result, JSON.stringify(next.result)).toMatchObject({ created: true, reused: false });
      expect(String(next.result.runId)).not.toBe(f.original.id);
      expect(listPackReviewRuns(f.options)).toHaveLength(2);
      expect(getPackReviewRun(f.original.id, f.options)).toMatchObject({
        status: 'failed', reviewRound: { roundOrdinal: 1 },
      });
      expect(getPackReviewRun(f.original.id, f.options)?.reviewVerdict).toBeUndefined();
    },
  );

  it('does not claim fresh-run authority for a changed head or unowned claim', async () => {
    const moved = fixture();
    const movedHead = 'b'.repeat(40);
    const changed = await moved.reconcile({ fixtureCurrentPrHeadSha: movedHead });
    expect(String(changed.results.find((item) => item.runId === moved.original.id && typeof item.nextAction === 'string')?.nextAction))
      .not.toContain(exactCommand);
    expect(listPackReviewRuns(moved.options)).toHaveLength(1);

    const claim = fixture();
    const noClaim = await startPackReview({
      ...claim.options, sourceRepoRoot: process.cwd(), prNumber, headSha: HEAD,
      claimMode: 'preacquired', fixtureRepoSlug: repository,
      fixtureCurrentPrHeadSha: HEAD, fixturePrState: 'OPEN',
      fixturePrBody: 'Closes #' + prNumber, fixtureIssueNumber: prNumber,
      fixtureIssueTitle: '[T2] Synthetic LeoPoker GPT rate limit',
      fixtureIssueBody: issueBody,
      fixtureGptSourceCommentTransport: {
        resolveActorLogin: async () => 'fixture-2629-source',
        listComments: async () => [],
        getComment: async () => { throw new Error('absent'); },
      },
      fixtureRequiredStatusWriter: async () => {},
    });
    expect(noClaim).toMatchObject({ ok: false, created: false });
    expect(listPackReviewRuns(claim.options)).toHaveLength(1);
  });


  it.each(['planned', 'prelaunch'] as const)(
    'accepts a pristine %s slot alongside original zero-send rate-limit slots', async (mode) => {
      const f = fixture({ mutate: (slot) => mode === 'planned'
        ? { slotId: slot.slotId, ordinal: slot.ordinal, lifecycle: 'planned' as const }
        : {
            slotId: slot.slotId, ordinal: slot.ordinal, lifecycle: 'terminal' as const,
            terminalClass: 'pre_launch_interrupted',
            terminalResult: { kind: 'stale_pre_launch_interruption', noResend: true },
          } });
      const result = await f.reconcile();
      expect(result.results).toEqual(expect.arrayContaining([
        expect.objectContaining({ runId: f.original.id, statusReconciled: true, nextAction: expect.stringContaining(exactCommand) }),
      ]));
    },
  );

  it('returns the fresh-run command for an original numeric zero-send observation and ignores a later contradictory observation', async () => {
    const f = fixture();
    const invocationId = f.originalSlots[0]!.invocationId!;
    mkdirSync(join(profileDirs(f.profileKey).root, 'observations'), { recursive: true });
    const path = observationRecordPath(f.profileKey, invocationId);
    const originalObservation = {
      schema: 'state-light-turn-observation/v1', version: 1,
      invocation_id: invocationId, profile_key: f.profileKey,
      marker: 'OPKTURNV1-2629-original', phase: 'not_sent',
      send_count: 0, send_witness: 'numeric_send_count',
      conversation_url: null, transitioned_at: new Date().toISOString(),
      transition_reason: 'account_cooldown_active',
    };
    writeFileSync(path, JSON.stringify(originalObservation));
    const confirmed = await f.reconcile();
    expect(confirmed.results).toEqual(expect.arrayContaining([
      expect.objectContaining({ runId: f.original.id, nextAction: expect.stringContaining(exactCommand) }),
    ]));
    writeFileSync(path, JSON.stringify({
      ...originalObservation, phase: 'dispatching', transition_reason: 'send_delivery_unproven',
    }));
    const contradicted = await f.reconcile();
    const action = contradicted.results.find(
      (item) => item.runId === f.original.id && typeof item.nextAction === 'string',
    )?.nextAction;
    // Issue #2870: the failed run is history, so a later observation neither
    // blocks nor changes the fresh-review command; a new run ID starts.
    expect(String(action)).toContain(exactCommand);
    const started = await f.start();
    expect(started.result, JSON.stringify(started.result)).toMatchObject({ created: true, reused: false });
    expect(String(started.result.runId)).not.toBe(f.original.id);
    expect(listPackReviewRuns(f.options)).toHaveLength(2);
    expect(getPackReviewRun(f.original.id, f.options)).toMatchObject({ status: 'failed' });
    expect(getPackReviewRun(f.original.id, f.options)?.reviewRound?.sourceSlots)
      .toEqual(f.originalSlots);
  });


  it('keeps a published source comment under the last original invocation untouched while a fresh run ID starts', async () => {
    const f = fixture();
    const last = f.originalSlots[2]!;
    f.publish({ identity: {
      repository, prNumber, headSha: HEAD, runId: f.original.id,
      slotId: last.slotId, invocationId: last.invocationId!,
    } });
    const posted = f.comments[0]!;
    expect(posted.body).toContain(`slot=${last.slotId} invocation=${last.invocationId}`);
    // Issue #2870: the failed original is history. Repeating reconcile never
    // resends or rewrites the published comment and launches nothing.
    for (let attempt = 0; attempt < 2; attempt += 1) {
      await f.reconcile();
      expect(f.comments).toEqual([posted]);
      expect(f.freshStarts).toEqual([]);
    }
    const next = await f.start();
    expect(next.result, JSON.stringify(next.result)).toMatchObject({ created: true, reused: false });
    expect(String(next.result.runId)).not.toBe(f.original.id);
    // Only the fresh run's slots launch; the old invocation is never resent.
    expect(f.freshStarts).toEqual(['source-01', 'source-02', 'source-03']);
    expect(f.comments[0]).toEqual(posted);
    expect(listPackReviewRuns(f.options)).toHaveLength(2);
    expect(getPackReviewRun(f.original.id, f.options)).toMatchObject({ status: 'failed' });
    expect(getPackReviewRun(f.original.id, f.options)?.reviewVerdict).toBeUndefined();
  });

  it('does not override a concurrently active claim for this exact PR/head', async () => {
    const f = fixture();
    const active = acquireReviewStartClaim({
      projectId, prNumber, headSha: HEAD,
      surface: 'fixture-2629-active-claim', startReason: 'fixture-competing-start',
      reviewRuns: listPackReviewRuns(f.options),
    });
    expect(active.acquired, JSON.stringify(active)).toBe(true);
    const next = await f.start();
    expect(next.result.created).not.toBe(true);
    expect(f.freshStarts).toEqual([]);
    expect(listPackReviewRuns(f.options)).toHaveLength(1);
  });

  it('refuses exceptional same-head admission with a mismatched reviewer', async () => {
    const f = fixture();
    expect(() => updatePackReviewRun(f.original.id, { resolvedReviewer: 'codex' }, f.options))
      .toThrow(/GPT logical source version\/round identity mismatch/);
    expect(getPackReviewRun(f.original.id, f.options)?.resolvedReviewer).toBe('gpt');
    expect(f.freshStarts).toEqual([]);
    expect(listPackReviewRuns(f.options)).toHaveLength(1);
  });

  it('starts a fresh run ID after terminal failed history even with a mismatched cycle', async () => {
    const f = fixture({ reviewCycleId: 'different-cycle-2629' });
    expect(getPackReviewRun(f.original.id, f.options)?.reviewCycleId).toBe('different-cycle-2629');
    const next = await f.start();
    expect(next.result, JSON.stringify(next.result)).toMatchObject({ created: true, reused: false });
    expect(String(next.result.runId)).not.toBe(f.original.id);
    expect(f.freshStarts).toEqual(['source-01', 'source-02']);
    expect(listPackReviewRuns(f.options)).toHaveLength(2);
    expect(getPackReviewRun(f.original.id, f.options)).toMatchObject({
      status: 'failed', reviewCycleId: 'different-cycle-2629',
    });
    expect(getPackReviewRun(f.original.id, f.options)?.reviewRound?.sourceSlots)
      .toEqual(f.originalSlots);
  });

  it('refuses another review after a schema-valid completed verdict and settled authority', async () => {
    const f = fixture();
    const first = await f.start();
    expect(first.result.created).toBe(true);
    const completed = getPackReviewRun(String(first.result.runId), f.options)!;
    expect(completed).toMatchObject({ reviewVerdict: 'clean', findingCount: 0, findings: [] });
    const authority = readPackReviewAuthority(prNumber, { storeRoot: f.options.storeRoot });
    expect(authority?.terminal?.runId).toBe(completed.id);
    expect(authority?.cycle?.reviewStageComplete).toBe(true);

    const repeated = await f.start();
    expect(repeated.result.created).not.toBe(true);
    expect(listPackReviewRuns(f.options)).toHaveLength(2);
    expect(f.reviews).toHaveLength(1);
    expect(f.freshStarts).toEqual(['source-01', 'source-02', 'source-03']);
  });

  it('never replays the historical HEAD as the current PR-led target after a head change', async () => {
    const f = fixture();
    const advancedHead = 'b'.repeat(40);
    await f.start({
      fixtureCurrentPrHeadSha: advancedHead,
      fixturePostReviewHeadSha: advancedHead,
      fixtureRequiredCiHeadAfterGate: advancedHead,
    });
    expect(getPackReviewRun(f.original.id, f.options)?.targetSha).toBe(HEAD);
    for (const record of listPackReviewRuns(f.options)) {
      if (record.id !== f.original.id) expect(record.targetSha).toBe(advancedHead);
    }
  });

  it.each([
    ['safe repeated 429, source admission gate first', false, 'admission'],
    ['safe repeated 429, dead-runner stale gate first', false, 'stale'],
    ['unsafe older attempted send', true, 'admission'],
  ] as const)('starts R3 as a fresh run ID after terminal failed R1/R2 history with %s', async (_case, unsafeOlder, firstGate) => {
    const f = fixture({ historicalClaim: true, tieredHistory: true });
    const claimBytes = readFileSync(f.historicalClaimPath!, 'utf8');
    const zeroSendAttempts: Record<string, Array<{ stdout: string; exitCode: number }>> = {};
    // Freeze Date before R2 creation/start, then deliberately move its persisted
    // dead-runner heartbeat away from source admission. Real timers remain real.
    const graceMs = packReviewRunStaleMinutes() * 60_000;
    // Preserve the original R1 -> R2 creation order while freezing R2 timestamps.
    vi.useFakeTimers({ toFake: ['Date'], now: new Date(Date.now() + 1_000) });
    let r2Id = '';
    try {
      const r2 = await f.start({
        fixtureReviewBySourceSlot: zeroSendAttempts,
        fixtureBeforeGptSourceCommentCensus: async () => undefined,
        fixtureAfterGptInvocationBound: ({ slotId, invocationId }: { slotId: string; invocationId: string }) => {
          f.freshStarts.push(slotId);
          zeroSendAttempts[slotId] = [{
            stdout: JSON.stringify({
              schema: 'turn-result/v1', state: 'rate_limit', cause: 'account_cooldown_active',
              scope: 'invocation', invocation_id: invocationId, send_count: 0, send_attempted: false,
            }),
            exitCode: 13,
          }];
        },
      });
      expect(r2.result, JSON.stringify(r2.result)).toMatchObject({
        created: true, headSha: HEAD, runnerReason: 'gpt_sources_incomplete_after_grace:0/2',
      });
      r2Id = String(r2.result.runId);
      expect(r2Id).not.toBe(f.original.id);
      expect(getPackReviewRun(r2Id, f.options)?.status).toBe('preparing');

      // A fresh T2 is exactly 2/2 and has no legacy 2/3 degraded grace.
      // Source admission alone never terminalizes: a dead-owner stale check
      // remains authoritative even when the source grace clock is older.
      const activeR2 = getPackReviewRun(r2Id, f.options)!;
      const admissions = activeR2.reviewRound!.sourceSlots
        .map((slot) => Date.parse(slot.admissionStartedAtUtc ?? ''))
        .filter((stamp) => Number.isFinite(stamp));
      const graceAnchor = admissions.length > 0 ? Math.min(...admissions) : Date.parse(activeR2.createdAt);
      expect(Number.isFinite(graceAnchor)).toBe(true);
      const heartbeatOffsetMs = firstGate === 'stale' ? -10_000 : 10_000;
      vi.setSystemTime(new Date(graceAnchor + heartbeatOffsetMs));
      const deadR2 = updatePackReviewRun(r2Id, { runnerPid: 2147483647 }, f.options);
      const staleAnchor = Date.parse(deadR2.heartbeatAtUtc || deadR2.updatedAt);
      expect(Number.isFinite(staleAnchor)).toBe(true);
      expect(staleAnchor - graceAnchor).toBe(heartbeatOffsetMs);
      const staleBoundary = staleAnchor + graceMs;
      const zeroSendBoundary = graceAnchor + graceMs;
      const firstBoundary = Math.min(staleBoundary, zeroSendBoundary);
      const settleBoundary = Math.max(staleBoundary, zeroSendBoundary);
      expect(firstBoundary).toBeLessThan(settleBoundary);
      expect(firstBoundary).toBe(firstGate === 'stale' ? staleBoundary : zeroSendBoundary);
      expect(isPackReviewRunStale(deadR2, new Date(staleBoundary - 1))).toBe(false);
      expect(isPackReviewRunStale(deadR2, new Date(staleBoundary))).toBe(true);

      vi.setSystemTime(new Date(firstBoundary - 1));
      const beforeEitherGate = await f.reconcile({ runId: r2Id });
      expect(beforeEitherGate.results.some((row) => row.runId === r2Id && row.terminalized)).toBe(false);
      expect(getPackReviewRun(r2Id, f.options)?.status).toBe('preparing');

      vi.setSystemTime(new Date(firstBoundary));
      const afterFirstDeadline = await f.reconcile({ runId: r2Id });
      if (firstGate === 'stale') {
        // Tiered T2 0/2 does not wait for the old 2/3 grace deadline.
        expect(afterFirstDeadline.results.find((row) => row.runId === r2Id && row.terminalized))
          .toMatchObject({ terminalized: true, statusReconciled: true });
      } else {
        // Source deadline alone cannot prove the runner is dead.
        expect(afterFirstDeadline.results.some((row) => row.runId === r2Id && row.terminalized))
          .toBe(false);
        expect(getPackReviewRun(r2Id, f.options)?.status).toBe('preparing');
        vi.setSystemTime(new Date(staleBoundary - 1));
        const justBeforeStale = await f.reconcile({ runId: r2Id });
        expect(justBeforeStale.results.some((row) => row.runId === r2Id && row.terminalized))
          .toBe(false);
        vi.setSystemTime(new Date(staleBoundary));
        const atStale = await f.reconcile({ runId: r2Id });
        expect(atStale.results.find((row) => row.runId === r2Id && row.terminalized))
          .toMatchObject({ terminalized: true, statusReconciled: true });
      }
    } finally {
      vi.useRealTimers();
    }
    expect(getPackReviewRun(r2Id, f.options)).toMatchObject({
      status: 'failed', failureReason: expect.stringContaining('gpt_source_non_complete:'),
    });
    expect(getPackReviewRun(r2Id, f.options)?.reviewRound?.sourceSlots.every(
      (slot) => slot.terminalClass?.startsWith('rate_limit:')
        && (slot.terminalResult as Record<string, unknown>)?.send_count === 0,
    )).toBe(true);
    expect(f.comments).toHaveLength(0);
    const reconciled = await f.reconcile();
    expect(String(reconciled.results.find((row) => row.runId === r2Id && typeof row.nextAction === 'string')?.nextAction))
      .toContain(exactCommand);

    if (unsafeOlder) {
      const path = join(f.options.storeRoot, 'runs', f.original.id + '.json');
      const older = JSON.parse(readFileSync(path, 'utf8')) as PackReviewRunRecord;
      (older.reviewRound!.sourceSlots[0]!.terminalResult as Record<string, unknown>).send_attempted = true;
      writeFileSync(path, JSON.stringify(older));
    }
    const oldSlots = getPackReviewRun(f.original.id, f.options)!.reviewRound!.sourceSlots;
    const r2Slots = getPackReviewRun(r2Id, f.options)!.reviewRound!.sourceSlots;
    const r3 = await f.start();
    // Issue #2870: older attempted-send evidence no longer blocks; both
    // failed runs are history and R3 is a fresh run ID.
    expect(r3.result, JSON.stringify(r3.result)).toMatchObject({
      created: true, reused: false, headSha: HEAD, publicationVerified: true,
    });
    expect(String(r3.result.runId)).not.toBe(r2Id);
    expect(String(r3.result.runId)).not.toBe(f.original.id);
    expect(listPackReviewRuns(f.options)).toHaveLength(3);
    expect(f.reviews).toHaveLength(1);
    expect(f.freshStarts).toHaveLength(4);
    expect(readPackReviewAuthority(prNumber, { storeRoot: f.options.storeRoot })
      ?.cycle?.consumedRoundOrdinals).toEqual([1]);
    expect(getPackReviewRun(f.original.id, f.options)).toMatchObject({
      status: 'failed', reviewRound: { sourceSlots: oldSlots },
    });
    expect(getPackReviewRun(r2Id, f.options)).toMatchObject({
      status: 'failed', reviewRound: { sourceSlots: r2Slots },
    });
    expect(readFileSync(f.historicalClaimPath!, 'utf8')).toBe(claimBytes);
  });

  it.each([
    ['first zero-send attempt', 1, 'none'],
    ['persisted source-01 with an optional undefined mapped field', 1, 'optional_undefined_finding'],
    ['two consecutive zero-send attempts', 2, 'none'],
    ['three consecutive zero-send attempts', 3, 'none'],
    ['historical attempted send', 2, 'historical_send_attempted'],
    ['historical positive send count', 2, 'historical_send_count'],
    ['historical possible delivery witness', 2, 'historical_owned_marker'],
    ['historical dispatching phase', 2, 'historical_dispatching'],
    ['historical changed profile key', 2, 'historical_rotated_profile'],
    ['historical credentialed comment', 2, 'historical_posted_comment'],
    ['historical non-rate-limit terminal', 2, 'historical_other_class'],
    ['missing historical observation', 2, 'historical_observation_absent'],
    ['current attempted send', 2, 'current_send_attempted'],
    ['current possible delivery', 2, 'current_possible_delivery'],
    ['missing current pre-send observation', 2, 'current_observation_absent'],
  ] as const)('starts a fresh run ID after terminal failed 1/3 history with %s', async (_case, attemptCount, violation) => {
    const f = fixture();
    const oldSlots = getPackReviewRun(f.original.id, f.options)!.reviewRound!.sourceSlots;
    const replacement = createPackReviewRun({
      ...f.options, prNumber, headSha: HEAD,
      trustedPackRoot: process.cwd(), sourceRepoRoot: process.cwd(),
      canonicalRepository: repository,
      accountingVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      reviewCycleId: f.original.reviewCycleId, logicalRoundOrdinal: 1, logicalRoundCap: 1,
      automaticBudgetDisposition: 'consume', resolvedReviewer: 'gpt',
      // A new run freezes its own planned slots, never the older 0/3
      // invocation identities. Source evidence is populated below.
      reviewRound: {
        ...f.original.reviewRound!,
        sourceSlots: oldSlots.map(({ slotId, ordinal }) => ({
          slotId, ordinal, lifecycle: 'planned' as const,
        })),
      },
      allowSameRoundReplacement: true,
    });
    expect(replacement.created).toBe(true);
    const newer = replacement.run;
    expect(newer.id).not.toBe(f.original.id);

    const sourceOneId = '00002644-0000-4000-8000-000000000001';
    const identity: PackGptSourceIdentity = {
      repository, prNumber, headSha: HEAD, runId: newer.id,
      slotId: 'source-01', invocationId: sourceOneId,
    };
    f.publish({ identity });
    if (violation === 'optional_undefined_finding') {
      // A finding without a path maps to { filePath: undefined }; JSON store
      // persistence omits that property, while re-credentialing maps it again.
      f.comments[f.comments.length - 1]!.body = formatPackGptSourceCommentEnvelope(
        identity,
        JSON.stringify({ findings: [{
          type: 'quality', code: 'quality:2653-optional-path', severity: 'blocking',
          summary: 'source-01 finding with no optional path', path: null, source: 'gpt-browser',
        }] }),
      );
    }
    const posted = await resolvePackGptSourceComment({
      identity, transport: f.commentTransport,
    });
    if (posted.kind !== 'credentialed') throw new Error('fixture source-01 was not credentialed');
    if (violation === 'optional_undefined_finding') {
      expect(posted.payload).toMatchObject({ verdict: 'findings', findingCount: 1 });
      expect(posted.payload.findings[0]).toHaveProperty('filePath', undefined);
    }

    const writeObservation = (
      invocationId: string,
      phase: 'prepared' | 'not_sent',
      overrides: Record<string, unknown> = {},
      profileKey = f.profileKey,
    ) => {
      const path = observationRecordPath(profileKey, invocationId);
      mkdirSync(dirname(path), { recursive: true });
      writeFileSync(path, JSON.stringify({
        schema: 'state-light-turn-observation/v1', version: 1,
        invocation_id: invocationId, profile_key: profileKey,
        marker: 'fixture-marker-' + invocationId, phase,
        send_count: 0, send_witness: 'none', conversation_url: null,
        transitioned_at: '2026-01-01T00:00:00.000Z', transition_reason: 'admitted_before_send',
        ...overrides,
      }));
    };

    const newerSlots = newer.reviewRound!.sourceSlots.map((slot, index) => {
      const invocationId = '00002644-0000-4000-8000-00000000000' + (index + 1);
      const admitted = {
        ...slot, lifecycle: 'terminal' as const, invocationId, attemptOrdinal: 1,
        admissionStartedAtUtc: '2026-01-01T00:00:00.000Z',
        launchProfileKey: f.profileKey,
        launchCdpUrl: process.env.PACK_GPT_BROWSER_CDP,
      };
      if (index === 0) return {
        ...admitted,
        terminalClass: violation === 'optional_undefined_finding' ? 'complete_findings' : 'complete_clean',
        terminalResult: {
          schema: 'turn-result/v1', state: 'ok', scope: 'none',
          cause: 'github_source_comment_credentialed', invocation_id: invocationId,
          send_count: 1, source_comment_authority: 'credentialed_github',
          source_comment_receipt: posted.receipt,
        },
        payload: posted.payload,
      };
      const unsafe = index === 1;
      const attemptHistory = Array.from({ length: attemptCount - 1 }, (_, previousIndex) => {
        const previousId = '00002648-0000-4000-8000-0000000000' + (index + 1) + (previousIndex + 1);
        const firstUnsafe = unsafe && previousIndex === 0;
        if (!(firstUnsafe && violation === 'historical_observation_absent')) {
          writeObservation(previousId, 'prepared', {
            ...(firstUnsafe && violation === 'historical_send_attempted' ? { send_attempted: true } : {}),
            ...(firstUnsafe && violation === 'historical_send_count' ? { send_count: 1 } : {}),
            ...(firstUnsafe && violation === 'historical_owned_marker' ? { send_witness: 'owned_marker' } : {}),
            ...(firstUnsafe && violation === 'historical_dispatching' ? { phase: 'dispatching' } : {}),
          });
        }
        return {
          invocationId: previousId, attemptOrdinal: previousIndex + 1,
          terminalClass: firstUnsafe && violation === 'historical_other_class'
            ? 'driver_error:connect_over_cdp_failed'
            : 'rate_limit:account_cooldown_active',
        };
      });
      const currentProfile = unsafe && violation === 'historical_rotated_profile'
        ? f.profileKey + '-rotated' : f.profileKey;
      if (!(unsafe && violation === 'current_observation_absent')) {
        writeObservation(invocationId, 'not_sent', {}, currentProfile);
      }
      return {
        ...admitted,
        attemptOrdinal: attemptCount,
        launchProfileKey: currentProfile,
        ...(attemptHistory.length > 0 ? { attemptHistory } : {}),
        terminalClass: 'rate_limit:account_cooldown_active',
        terminalResult: {
          schema: 'turn-result/v1', state: 'rate_limit', cause: 'account_cooldown_active',
          scope: 'invocation', invocation_id: invocationId,
          send_count: 0, send_attempted: unsafe && violation === 'current_send_attempted',
          ...(unsafe && violation === 'current_possible_delivery'
            ? { diagnostics: { persisted_observation: { phase: 'dispatching', send_count: 0 } } } : {}),
        },
      };
    });
    if (violation === 'historical_posted_comment') {
      const sourceTwo = newerSlots[1] as PackReviewGptRoundRecord['sourceSlots'][number];
      const prior = sourceTwo.attemptHistory?.[0];
      if (!prior) throw new Error('fixture source-02 history missing');
      f.publish({ identity: {
        repository, prNumber, headSha: HEAD, runId: newer.id, slotId: 'source-02',
        invocationId: prior.invocationId,
      } });
    }
    updatePackReviewRun(newer.id, {
      status: 'failed', latestRunStatus: 'failed',
      failureReason: 'runner_disappeared_stale',
      completedAtUtc: new Date().toISOString(),
      runnerPid: 2147483647,
      heartbeatAtUtc: '2026-01-01T00:00:00.000Z',
      reviewRound: { ...newer.reviewRound!, sourceSlots: newerSlots },
    }, f.options);
    const savedPartial = getPackReviewRun(newer.id, f.options)!.reviewRound!.sourceSlots[0]!;
    if (violation === 'optional_undefined_finding') {
      // The run store JSON round trip keeps every completed slot, not undefined keys.
      expect(savedPartial.terminalClass).toBe('complete_findings');
      expect(savedPartial.payload?.findings[0]).not.toHaveProperty('filePath');
      expect(stableJson(posted.payload)).toBe(stableJson(savedPartial.payload));
    }
    const postedSourceOne = f.comments[0]!;
    const commentsBefore = [...f.comments];
    expect(listPackReviewRuns(f.options)).toHaveLength(2);
    expect(getPackReviewRun(f.original.id, f.options)).toMatchObject({
      status: 'failed', failureReason: 'gpt_source_non_complete:after_grace_zero_usable:0/3',
    });

    const reconciled = await f.reconcile({ immediate: true });
    // Issue #2870: a terminal failed no-verdict run is history whatever its
    // published source count; reconcile never offers a same-run retry.
    expect(reconciled.results.some((row) => row.runId === newer.id && row.terminalized)).toBe(false);
    expect(f.freshStarts).toEqual([]);
    expect(f.comments).toEqual(commentsBefore);
    expect(getPackReviewRun(newer.id, f.options)?.reviewRound?.sourceSlots[0])
      .toEqual(savedPartial);
    expect(getPackReviewRun(f.original.id, f.options)?.reviewRound?.sourceSlots)
      .toEqual(oldSlots);

    const result = await f.start();
    expect(result.result, JSON.stringify(result.result)).toMatchObject({
      created: true, reused: false, headSha: HEAD, publicationVerified: true,
    });
    // A new run ID, never the 1/3 run: only its own slots launch and the
    // published source-01 comment of the failed run is not resent or rewritten.
    expect(String(result.result.runId)).not.toBe(newer.id);
    expect(String(result.result.runId)).not.toBe(f.original.id);
    expect(f.freshStarts).toEqual(['source-01', 'source-02', 'source-03']);
    expect(f.comments[0]).toEqual(postedSourceOne);
    expect(f.comments.filter((comment) => comment.body.includes(sourceOneId))).toHaveLength(1);
    expect(f.comments).toHaveLength(commentsBefore.length + 3);
    expect(f.reviews).toHaveLength(1);
    expect(listPackReviewRuns(f.options)).toHaveLength(3);
    expect(getPackReviewRun(newer.id, f.options)).toMatchObject({ status: 'failed' });
    expect(getPackReviewRun(newer.id, f.options)?.reviewVerdict).toBeUndefined();
    expect(getPackReviewRun(newer.id, f.options)?.reviewRound?.sourceSlots[0])
      .toEqual(savedPartial);
    expect(getPackReviewRun(f.original.id, f.options)?.reviewRound?.sourceSlots)
      .toEqual(oldSlots);
    expect(getPackReviewRun(f.original.id, f.options)?.reviewVerdict).toBeUndefined();
  });

  it('treats unrelated non-rate-limit terminal failures as history and starts a fresh run ID', async () => {
    const f = fixture({ mutate: (slot) => ({
      ...slot,
      terminalClass: 'driver_error:connect_over_cdp_failed',
      terminalResult: {
        ...(slot.terminalResult as Record<string, unknown>), state: 'driver_error', cause: 'connect_over_cdp_failed',
      },
    }) });
    const result = await f.reconcile();
    const action = result.results.find((item) => item.runId === f.original.id && typeof item.nextAction === 'string')?.nextAction;
    // Issue #2870: failed no-verdict history, whatever the terminal class.
    expect(String(action)).toContain(exactCommand);
    expect(String(action)).not.toContain('scripts/pack-review-runner.ts reconcile');
    const next = await f.start();
    expect(next.result, JSON.stringify(next.result)).toMatchObject({ created: true, reused: false });
    expect(String(next.result.runId)).not.toBe(f.original.id);
    expect(f.freshStarts).toEqual(['source-01', 'source-02', 'source-03']);
    expect(listPackReviewRuns(f.options)).toHaveLength(2);
    expect(getPackReviewRun(f.original.id, f.options)).toMatchObject({ status: 'failed' });
    expect(getPackReviewRun(f.original.id, f.options)?.reviewRound?.sourceSlots)
      .toEqual(f.originalSlots);
  });
});

describe('Issue #2777 historical logical round cap on read', () => {
  const projectId = 'orchestrator-pack';
  const histVersion = 'issue-1826-logical-rounds-1-1-2';

  function harness() {
    const root = mkdtempSync(join(tmpdir(), 'opk-2777-historical-cap-'));
    roots.push(root);
    const storeRoot = join(root, 'store');
    setupHarness(storeRoot);
    process.env.PACK_REVIEWER = 'gpt';
    process.env.PACK_REVIEW_BOUND_REVIEWER = 'gpt';
    return { storeRoot, options: { projectId, storeRoot } };
  }

  function t3Run(storeRoot: string, input: { ordinal: number; cap?: number; roundOrdinal?: number }) {
    const round: PackReviewGptRoundRecord = {
      schema: 'pack-review-gpt-round/v1', reviewer: 'gpt', tier: 'T3',
      accountingVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      roundOrdinal: input.roundOrdinal ?? input.ordinal, cardinality: 3, issueNumber: 2777,
      boundIssueSnapshotDigest: 'd'.repeat(64),
      sourceSlots: [1, 2, 3].map((ordinal) => ({
        slotId: 'source-0' + ordinal, ordinal, lifecycle: 'planned' as const,
      })),
    };
    return createPackReviewRun({
      projectId, storeRoot, prNumber: 515, headSha: HEAD,
      trustedPackRoot: process.cwd(), sourceRepoRoot: process.cwd(),
      canonicalRepository: 'chetwerikoff/orchestrator-pack',
      accountingVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      reviewCycleId: 'cycle-2777', logicalRoundOrdinal: input.ordinal,
      ...(input.cap === undefined ? {} : { logicalRoundCap: input.cap }),
      automaticBudgetDisposition: 'consume', resolvedReviewer: 'gpt', reviewRound: round,
    }).run;
  }

  it('loads a saved T3 record whose cap (1) differs from today\'s T3 cap', () => {
    expect(PACK_REVIEW_LOGICAL_CAPS.T3).not.toBe(1);
    const { storeRoot, options } = harness();
    const created = t3Run(storeRoot, { ordinal: 1, cap: PACK_REVIEW_LOGICAL_CAPS.T3 });
    const path = join(storeRoot, 'runs', `${created.id}.json`);
    const saved = JSON.parse(readFileSync(path, 'utf8')) as PackReviewRunRecord;
    // Realistic historical file: written when the T3 cap was 1.
    saved.logicalRoundCap = 1;
    saved.accountingVersion = histVersion;
    writeFileSync(path, JSON.stringify(saved));
    expect(PACK_REVIEW_LOGICAL_CAP_MAP_VERSION).toBe(histVersion);
    expect(getPackReviewRun(created.id, options)).toMatchObject({
      id: created.id, logicalRoundCap: 1, logicalRoundOrdinal: 1, accountingVersion: histVersion,
    });
    // The project-store scan is not aborted by the historical row.
    expect(listPackReviewRuns(options).map((run) => run.id)).toEqual([created.id]);
  });

  it('still enforces current caps at new-round admission', () => {
    const { storeRoot, options } = harness();
    const overCap = PACK_REVIEW_LOGICAL_CAPS.T3 + 1;
    expect(() => t3Run(storeRoot, { ordinal: overCap, cap: PACK_REVIEW_LOGICAL_CAPS.T3 })).toThrow();
    expect(() => selectPackReviewGptSourceCardinality({
      reviewer: 'gpt', tier: 'T3', roundOrdinal: overCap, accountingVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
    })).toThrow(/exceeds logical tier cap/);
    expect(createNewPackReviewCycle('T3', { capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION }).frozenCap)
      .toBe(PACK_REVIEW_LOGICAL_CAPS.T3);
    expect(listPackReviewRuns(options)).toEqual([]);
  });

  it('keeps the other logical identity checks', () => {
    const { storeRoot } = harness();
    expect(() => t3Run(storeRoot, { ordinal: 1 }))
      .toThrow(/GPT logical source version\/round identity mismatch/);
    expect(() => t3Run(storeRoot, { ordinal: 2, cap: 2, roundOrdinal: 1 }))
      .toThrow(/GPT logical source version\/round identity mismatch/);
    expect(() => t3Run(storeRoot, { ordinal: 2, cap: 1, roundOrdinal: 2 }))
      .toThrow(/logicalRoundOrdinal exceeds logicalRoundCap/);
  });
});

describe('Issue #2835 final-cap protected non-consuming delta and F/S frontiers', () => {
  const fixtureRoots: string[] = [];
  afterEach(() => {
    for (const root of fixtureRoots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  function nativeDeltaFixture(reviewer: 'codex' | 'claude' = 'codex') {
    const storeRoot = mkdtempSync(join(tmpdir(), 'pack-2835-store-'));
    fixtureRoots.push(storeRoot);
    const options = { projectId: 'orchestrator-pack', storeRoot };
    const h1 = '1'.repeat(40), h2 = '2'.repeat(40), h3 = '3'.repeat(40);
    const originalIssueDigest = 'reviewed-issue-2835';
    let authority = initializePackReviewAuthority({
      prNumber: 2835, headSha: h1, tier: 'T2',
      capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      options,
    });
    const original = createPackReviewRun({
      ...options, prNumber: 2835, headSha: h1,
      sourceRepoRoot: process.cwd(), trustedPackRoot: process.cwd(),
      canonicalRepository: 'chetwerikoff/orchestrator-pack',
      reviewCycleId: authority.cycle!.cycleId,
      logicalRoundOrdinal: 1, logicalRoundCap: 1,
      accountingVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      automaticBudgetDisposition: 'consume',
      resolvedReviewer: reviewer,
      boundIssueSnapshotDigest: originalIssueDigest,
    }).run;
    const oldFinding = { severity: 'blocking', title: 'H1 blocker', path: 'scripts/pack-review-runner.ts' };
    setPackReviewRunTerminal(original.id, 'changes_requested', {
      reviewVerdict: 'findings', findingCount: 1, findings: [oldFinding],
      journalOutcome: { state: 'persisted', recordedAtUtc: new Date().toISOString(),
        reason: 'test-original-final-cap',
        idempotencyKey: 'verdict:' + original.id + ':' + h1, attempts: 1 },
    }, options);
    authority = commitPackReviewTerminal({
      prNumber: 2835, expectedTransitionSeq: authority.transitionSeq,
      terminal: { schemaVersion: 1, terminalContractVersion: 2,
        terminalSource: 'normal', runId: original.id, targetSha: h1,
        logicalRoundOrdinal: 1, reviewVerdict: 'findings', findingCount: 1,
        findingsDigest: 'original-2835',
        automaticBudgetDisposition: 'consume' },
      status: 'changes_requested', findingCount: 1, options,
    });
    authority = observePackReviewHead({
      prNumber: 2835, expectedTransitionSeq: authority.transitionSeq, headSha: h2, options,
    });
    const identity = (
      fromSha: string, toSha: string, digest?: string,
      priorFindings: unknown[] = [oldFinding],
    ) => {
      const details = {
        originalRunId: original.id, originalCycleId: authority.cycle!.cycleId,
        repository: 'chetwerikoff/orchestrator-pack', prNumber: 2835,
        selectedBaseRef: 'origin/main', fromSha, toSha, reviewer,
        sourceSlotIds: [], issueDigest: originalIssueDigest,
        priorFindings,
      };
      const contextDigest = digest ?? createHash('sha256').update(stableJson({
        originalRunId: details.originalRunId, cycleId: details.originalCycleId,
        repository: details.repository, prNumber: details.prNumber,
        selectedBaseRef: details.selectedBaseRef, fromSha, toSha,
        reviewer: details.reviewer, sourceSlotIds: details.sourceSlotIds,
        issueDigest: details.issueDigest, unresolved: details.priorFindings,
      })).digest('hex');
      return { ...details, contextDigest };
    };
    const create = (
      fromSha: string, toSha: string, digest?: string,
      priorFindings: unknown[] = [oldFinding],
    ) =>
      createPackReviewRun({
        ...options, prNumber: 2835, headSha: toSha,
        sourceRepoRoot: process.cwd(), trustedPackRoot: process.cwd(),
        canonicalRepository: 'chetwerikoff/orchestrator-pack',
        surface: 'pack-review-runner', startReason: 'final-cap-delta',
        automaticBudgetDisposition: 'non_consuming_explicit',
        allowRunnerFinalCapDeltaStart: true,
        finalCapDelta: identity(fromSha, toSha, digest, priorFindings),
        reviewCycleId: authority.cycle!.cycleId, resolvedReviewer: reviewer,
        boundIssueSnapshotDigest: originalIssueDigest,
      });
    return { options, original, oldFinding, h1, h2, h3, create, identity };
  }


  it('hands off persisted H2 blocking findings once through the existing claimed worker channel', async () => {
    const f = nativeDeltaFixture();
    const delta = f.create(f.h1, f.h2).run;
    setPackReviewRunTerminal(delta.id, 'changes_requested', {
      reviewVerdict: 'findings', findingCount: 1,
      findings: [{ severity: 'blocking', title: 'H2 defect' }],
      journalOutcome: {
        state: 'persisted', recordedAtUtc: new Date().toISOString(),
        reason: 'verdict_persisted', idempotencyKey: 'verdict:' + delta.id + ':' + f.h2,
        attempts: 1,
      },
      deliveryOutcomes: { githubComment: {
        state: 'succeeded', recordedAtUtc: new Date().toISOString(),
        reason: 'comment_posted', idempotencyKey: 'github-comment:' + delta.id + ':' + f.h2,
      } },
    }, f.options);
    const messages: string[] = [];
    const notifier = vi.fn(async (request: { message: string; idempotencyKey: string; reviewRunId: string }) => {
      messages.push(request.message);
      expect(request.reviewRunId).toBe(delta.id);
      expect(request.idempotencyKey).toBe('worker-notification:' + delta.id + ':' + f.h2);
      return { state: 'submitted' as const, reason: 'offline_claimed_send' };
    });
    const request = {
      runId: delta.id, originalRunId: f.original.id,
      projectId: f.options.projectId, storeRoot: f.options.storeRoot,
      notifier,
    };
    expect(await handoffFinalCapDeltaFindings(request)).toMatchObject({
      state: 'submitted', reason: 'offline_claimed_send',
    });
    expect(await handoffFinalCapDeltaFindings(request)).toMatchObject({
      state: 'submitted', reason: 'persisted_worker_notification_submission',
    });
    expect(notifier).toHaveBeenCalledTimes(1);
    expect(messages[0]).toContain('Verdict: findings');
    expect(getPackReviewRun(delta.id, f.options)?.deliveryOutcomes.workerNotification)
      .toMatchObject({ state: 'succeeded', idempotencyKey: 'worker-notification:' + delta.id + ':' + f.h2 });
    expect(getPackReviewRun(delta.id, f.options)?.deliveryOutcomes.requiredStatus).toBeUndefined();
    expect(readPackReviewAuthority(2835, f.options)?.cycle?.consumedRoundOrdinals).toEqual([1]);
  });

  it('never repeats a possibly-dispatched H2 findings handoff on reconciliation', async () => {
    const f = nativeDeltaFixture();
    const delta = f.create(f.h1, f.h2).run;
    setPackReviewRunTerminal(delta.id, 'changes_requested', {
      reviewVerdict: 'findings', findingCount: 1, findings: [{ severity: 'blocking', title: 'H2' }],
      journalOutcome: { state: 'persisted', recordedAtUtc: new Date().toISOString(),
        reason: 'verdict_persisted', idempotencyKey: 'verdict:' + delta.id + ':' + f.h2, attempts: 1 },
      deliveryOutcomes: { githubComment: { state: 'succeeded', recordedAtUtc: new Date().toISOString(),
        reason: 'comment_posted', idempotencyKey: 'github-comment:' + delta.id + ':' + f.h2 } },
    }, f.options);
    let attempts = 0;
    const request = { runId: delta.id, originalRunId: f.original.id,
      projectId: f.options.projectId, storeRoot: f.options.storeRoot,
      notifier: async () => { attempts++; throw new Error('send outcome unknown'); } };
    expect(await handoffFinalCapDeltaFindings(request)).toMatchObject({ state: 'unverified' });
    expect(await handoffFinalCapDeltaFindings(request)).toMatchObject({
      state: 'unverified', reason: 'prior_worker_notification_outcome_unconfirmed',
    });
    expect(attempts).toBe(1);
    expect(getPackReviewRun(delta.id, f.options)?.deliveryOutcomes.workerNotification?.state)
      .toBe('escalated');
  });

  it('accepts authentic F for the selected native Codex/Claude parser and native prompt', () => {
    const cardHome = mkdtempSync(join(tmpdir(), 'opk-2835-selected-cli-'));
    fixtureRoots.push(cardHome);
    const directory = join(cardHome, 'orchestrator-pack', 'projects');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'orchestrator-pack.json'), JSON.stringify({
      projectId: 'orchestrator-pack', repository: 'chetwerikoff/orchestrator-pack',
      primaryRoot: process.cwd(), defaultBranch: 'main',
      orcaWorkspacePattern: '^fixture$', orchestratorTitlePattern: '^fixture$',
      browserGpt: { projectUrl: 'https://example.invalid/opk' },
    }));
    process.env.OPK_PROJECT_ID = 'orchestrator-pack';
    process.env.XDG_CONFIG_HOME = cardHome;
    process.env.PACK_REVIEW_PROJECT_ID = 'orchestrator-pack';
    const scope = { hasScope: false, issueNumber: null, issueConstraints: null,
      declaredPaths: [], declaredGlobs: [], unverifiedIssueConstraints: false };
    for (const reviewer of ['codex', 'claude'] as const) {
      const f = nativeDeltaFixture(reviewer);
      const saved = f.create(f.h1, f.h2).run;
      process.env.PACK_REVIEW_RUN_STORE_ROOT = f.options.storeRoot;
      process.env.PACK_REVIEW_RUN_ID = saved.id;
      process.env.PACK_REVIEW_TARGET_HEAD_SHA = f.h2;
      process.env.PACK_REVIEWER = reviewer;
      const parsed = parseSelectedNativeReviewArgs([
        '--repo-root', process.cwd(), '--pr-number', '2835', '--base', f.h1,
      ]);
      expect(parsed.baseRef).toBe(f.h1);
      const prompt = buildSelectedNativePrompt({ scope, source: 'codex-local', baseRef: parsed.baseRef });
      expect(prompt).toContain('F=');
      expect(prompt).toContain(f.h1);
      expect(prompt).toContain(f.h2);
      expect(prompt).toContain('H1 blocker');
      expect(prompt).toContain('F..T changes');
      expect(() => parseSelectedNativeReviewArgs([
        '--repo-root', process.cwd(), '--base', f.h3,
      ])).toThrow(/does not match selected target base/);
      delete process.env.PACK_REVIEW_RUN_ID;
      expect(() => parseSelectedNativeReviewArgs([
        '--repo-root', process.cwd(), '--base', f.h1,
      ])).toThrow(/does not match selected target base/);
    }
  });

  it('keeps normal selected GPT base and rejects untrusted native final-cap F', () => {
    const cardHome = mkdtempSync(join(tmpdir(), 'opk-2835-gpt-cli-'));
    fixtureRoots.push(cardHome);
    const directory = join(cardHome, 'orchestrator-pack', 'projects');
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'orchestrator-pack.json'), JSON.stringify({
      projectId: 'orchestrator-pack', repository: 'chetwerikoff/orchestrator-pack',
      primaryRoot: process.cwd(), defaultBranch: 'main',
      orcaWorkspacePattern: '^fixture$', orchestratorTitlePattern: '^fixture$',
      browserGpt: { projectUrl: 'https://example.invalid/opk' },
    }));
    process.env.OPK_PROJECT_ID = 'orchestrator-pack';
    process.env.XDG_CONFIG_HOME = cardHome;
    const f = nativeDeltaFixture('codex');
    const saved = f.create(f.h1, f.h2).run;
    process.env.PACK_REVIEW_PROJECT_ID = 'orchestrator-pack';
    process.env.PACK_REVIEW_RUN_STORE_ROOT = f.options.storeRoot;
    process.env.PACK_REVIEW_RUN_ID = saved.id;
    process.env.PACK_REVIEW_TARGET_HEAD_SHA = f.h2;
    expect(parseSelectedGptReviewArgs(['--base', 'origin/main']).baseRef).toBe('origin/main');
    expect(() => parseSelectedGptReviewArgs(['--base', f.h1]))
      .toThrow(/does not match selected target base/);
  });
  it('serializes, reloads and exactly reuses a clean H1..H2 review without charging cap', () => {
    const f = nativeDeltaFixture();
    const delta = f.create(f.h1, f.h2);
    expect(delta.created).toBe(true);
    expect(delta.run.finalCapDelta).toEqual(f.identity(f.h1, f.h2));
    const completed = setPackReviewRunTerminal(delta.run.id, 'up_to_date', {
      reviewVerdict: 'clean', findingCount: 0, findings: [],
      journalOutcome: { state: 'persisted', recordedAtUtc: new Date().toISOString(),
        reason: 'final_cap_ordinary_delta_result',
        idempotencyKey: 'verdict:' + delta.run.id + ':' + f.h2, attempts: 1 },
    }, f.options);
    expect(completed.finalCapDelta).toEqual(f.identity(f.h1, f.h2));
    expect(getPackReviewRun(delta.run.id, f.options)?.finalCapDelta).toEqual(f.identity(f.h1, f.h2));
    expect(f.create(f.h1, f.h2)).toMatchObject({ created: false, reused: true,
      reason: 'final_cap_delta_cycle_incumbent', run: { id: delta.run.id } });
    const state = readPackReviewAuthority(2835, f.options);
    expect(state?.cycle?.consumedRoundOrdinals).toEqual([1]);
    expect(state?.cycle?.reviewStageComplete).not.toBe(true);
  });

  it('Issue #2916: persists H2 findings and refuses a second run allocation on H3', () => {
    const f = nativeDeltaFixture('claude');
    const h2Review = f.create(f.h1, f.h2).run;
    const h2Finding = {
      severity: 'blocking', title: 'H2 still broken', path: 'scripts/worker-smoke-run.ts',
    };
    setPackReviewRunTerminal(h2Review.id, 'changes_requested', {
      reviewVerdict: 'findings', findingCount: 1, findings: [h2Finding],
      journalOutcome: {
        state: 'persisted', recordedAtUtc: new Date().toISOString(),
        reason: 'H2 delta findings', idempotencyKey: 'verdict:' + h2Review.id + ':' + f.h2,
        attempts: 1,
      },
    }, f.options);
    updatePackReviewRun(h2Review.id, { deliveryOutcomes: {
      githubComment: {
        state: 'succeeded', recordedAtUtc: new Date().toISOString(),
        reason: 'comment_posted', idempotencyKey: 'github-comment:' + h2Review.id,
      },
    } }, f.options);
    const before = readPackReviewAuthority(2835, f.options)!;
    expect(before.cycle).toMatchObject({
      state: 'at_cap_continuation_required', consumedRoundOrdinals: [1],
    });
    expect(before.cycle?.reviewStageComplete).not.toBe(true);
    observePackReviewHead({
      prNumber: 2835, expectedTransitionSeq: before.transitionSeq,
      headSha: f.h3, options: f.options,
    });
    const outstanding = [f.oldFinding, h2Finding];
    const next = f.create(f.h2, f.h3, undefined, outstanding);
    expect(next).toMatchObject({ created: false, reused: true,
      reason: 'final_cap_delta_cycle_incumbent', run: { id: h2Review.id } });
    expect(getPackReviewRun(h2Review.id, f.options)?.finalCapDelta).toEqual(f.identity(f.h1, f.h2));
    expect(getPackReviewRun(h2Review.id, f.options)?.findings).toEqual([h2Finding]);
    expect(f.create(f.h2, f.h3, undefined, outstanding)).toMatchObject({
      created: false, reused: true, run: { id: h2Review.id },
    });
    expect(f.create(f.h1, f.h3, undefined, outstanding)).toMatchObject({
      created: false, reused: true, run: { id: h2Review.id },
    });
    expect(listPackReviewRuns(f.options).filter((row) => row.finalCapDelta)).toHaveLength(1);
    expect(readPackReviewAuthority(2835, f.options)?.cycle).toMatchObject({
      consumedRoundOrdinals: [1],
    });
    expect(readPackReviewAuthority(2835, f.options)?.cycle?.reviewStageComplete)
      .not.toBe(true);
  });

  it('rejects unowned admission, does not alias changed F/context, or resend uncertain result', () => {
    const f = nativeDeltaFixture();
    const incomplete = f.create(f.h1, f.h2);
    expect(() => createPackReviewRun({
      ...f.options, prNumber: 2835, headSha: f.h2,
      sourceRepoRoot: process.cwd(), trustedPackRoot: process.cwd(),
      canonicalRepository: 'chetwerikoff/orchestrator-pack',
      surface: 'pack-review-runner', startReason: 'final-cap-delta',
      automaticBudgetDisposition: 'non_consuming_explicit',
      finalCapDelta: f.identity(f.h1, f.h2),
      reviewCycleId: f.identity(f.h1, f.h2).originalCycleId,
      resolvedReviewer: 'codex',
      boundIssueSnapshotDigest: 'reviewed-issue-2835',
    })).toThrow(/runner-owned|runner-only|finalCapDelta|non_consuming_explicit/);
    const incumbent = f.create(f.h1, f.h2);
    expect(incumbent.created).toBe(false);
    expect(incumbent.run.id).toBe(incomplete.run.id);
    expect(() => f.create(f.h1, f.h2, 'b'.repeat(64)))
      .toThrow(/contextDigest is not the frozen input digest/);
    expect(getPackReviewRun(incomplete.run.id, f.options)?.finalCapDelta)
      .toEqual(f.identity(f.h1, f.h2));
  });
});

describe('Issue #2835 pure base-merge safety proof', () => {
  it('accepts only a clean selected-base merge tree and refuses PR edits or later base drift', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pack-2835-merge-'));
    const git = (args: string[]): string => {
      const r = runProcessSync({ command: 'git', args, cwd: root,
        inheritParentEnv: true });
      expect(r.ok, r.stderr).toBe(true);
      return r.stdout.trim();
    };
    try {
      git(['init', '--quiet']);
      git(['config', 'user.name', 'pack-fixture']);
      git(['config', 'user.email', 'pack@example.invalid']);
      writeFileSync(join(root, 'base.txt'), 'base A\n');
      git(['add', 'base.txt']);
      git(['commit', '--quiet', '-m', 'base A']);
      git(['branch', '-M', 'main']);
      git(['checkout', '-q', '-b', 'feature']);
      writeFileSync(join(root, 'feature.txt'), 'owned F\n');
      git(['add', 'feature.txt']);
      git(['commit', '--quiet', '-m', 'owned F']);
      const f = git(['rev-parse', 'HEAD']);
      git(['checkout', '-q', 'main']);
      writeFileSync(join(root, 'base.txt'), 'base B\n');
      git(['add', 'base.txt']);
      git(['commit', '--quiet', '-m', 'base B']);
      git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
      git(['checkout', '-q', 'feature']);
      git(['merge', '--no-ff', '--quiet', '-m', 'merge selected base', 'main']);
      const merged = git(['rev-parse', 'HEAD']);
      expect(await finalCapPureSelectedBaseMerge(root, f, merged, 'origin/main')).toBe(true);
      // A second genuine base merge remains zero-owned-change despite using
      // a different base tip from the first merge.
      git(['checkout', '-q', 'main']);
      writeFileSync(join(root, 'base.txt'), 'base C\n');
      git(['add', 'base.txt']);
      git(['commit', '--quiet', '-m', 'base C']);
      git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
      git(['checkout', '-q', 'feature']);
      git(['merge', '--no-ff', '--quiet', '-m', 'merge second selected base', 'main']);
      const secondMerge = git(['rev-parse', 'HEAD']);
      expect(await finalCapPureSelectedBaseMerge(root, f, secondMerge, 'origin/main')).toBe(true);
      writeFileSync(join(root, 'owned.txt'), 'new owned code\n');
      git(['add', 'owned.txt']);
      git(['commit', '--quiet', '-m', 'PR-owned after merge']);
      expect(await finalCapPureSelectedBaseMerge(root, f, git(['rev-parse', 'HEAD']),
        'origin/main')).toBe(false);
      git(['checkout', '-q', 'main']);
      writeFileSync(join(root, 'base.txt'), 'base D\n');
      git(['add', 'base.txt']);
      git(['commit', '--quiet', '-m', 'later base movement']);
      git(['update-ref', 'refs/remotes/origin/main', 'HEAD']);
      expect(await finalCapPureSelectedBaseMerge(root, f, merged, 'origin/main')).toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });
  it('refuses a foreign first merge even when the selected base later adopts that side commit', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pack-2835-later-adopted-'));
    const git = (args: string[]) => {
      const result = runProcessSync({ command: 'git', args, cwd: root, inheritParentEnv: true });
      expect(result.ok, result.stderr).toBe(true);
      return result.stdout.trim();
    };
    try {
      git(['init', '--quiet']);
      git(['config', 'user.name', 'pack-fixture']);
      git(['config', 'user.email', 'pack@example.invalid']);
      writeFileSync(join(root, 'base.txt'), 'base 0\n');
      git(['add', '.']);
      git(['commit', '--quiet', '-m', 'base 0']);
      git(['branch', '-M', 'main']);
      git(['checkout', '-q', '-b', 'feature']);
      writeFileSync(join(root, 'feature.txt'), 'reviewed F\n');
      git(['add', '.']);
      git(['commit', '--quiet', '-m', 'reviewed F']);
      const reviewedF = git(['rev-parse', 'HEAD']);
      git(['checkout', '-q', 'main']);
      git(['checkout', '-q', '-b', 'foreign']);
      writeFileSync(join(root, 'foreign.txt'), 'foreign owned code\n');
      git(['add', '.']);
      git(['commit', '--quiet', '-m', 'foreign side S']);
      git(['checkout', '-q', 'feature']);
      git(['merge', '--no-ff', '--quiet', '-m', 'PR adopts foreign S', 'foreign']);
      const firstMerge = git(['rev-parse', 'HEAD']);
      git(['checkout', '-q', 'main']);
      git(['merge', '--no-ff', '--quiet', '-m', 'main later adopts S', 'foreign']);
      const selectedBaseTip = git(['rev-parse', 'HEAD']);
      git(['update-ref', 'refs/remotes/origin/main', selectedBaseTip]);
      git(['checkout', '-q', 'feature']);
      git(['merge', '--no-ff', '--quiet', '-m', 'PR merges selected base', 'main']);
      const secondMerge = git(['rev-parse', 'HEAD']);
      expect(git(['rev-list', '--parents', '-n', '1', firstMerge]).split(' ')).toHaveLength(3);
      expect(git(['rev-list', '--parents', '-n', '1', secondMerge]).split(' ')).toHaveLength(3);
      // Both merges have clean trees. Only the actual history of the first
      // merged parent reveals that it was foreign when merged.
      expect(await finalCapPureSelectedBaseMerge(root, reviewedF, secondMerge, 'origin/main'))
        .toBe(false);
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

});

describe('Issue #2906 lost GPT source slot reconcile route', () => {
  const repository = 'chetwerikoff/orchestrator-pack';
  const issueBody = '# Synthetic lost source slot';

  type LostSlotObserver = NonNullable<Parameters<typeof reconcileStalePackReviewRuns>[0]['fixtureGptAttemptObserver']>;
  const goneTarget: LostSlotObserver = async () => ({
    state: 'replacement_eligible' as const, replacementEligible: true,
    slotId: 'source-02', replacementEligibleSlotIds: ['source-02'],
  });
  async function lostSlotFixture(prNumber: number, mode: 'dead' | 'live' | 'present',
    observer: LostSlotObserver = goneTarget) {
    const root = mkdtempSync(join(tmpdir(), 'pack-review-2906-lost-slot-'));
    roots.push(root);
    const storeRoot = join(root, 'store');
    setupHarness(storeRoot);
    process.env.PACK_REVIEWER = 'gpt';
    process.env.PACK_REVIEW_BOUND_REVIEWER = 'gpt';
    const options = { projectId: 'orchestrator-pack', storeRoot };
    const authority = initializePackReviewAuthority({
      prNumber, headSha: HEAD, tier: 'T2',
      capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION, options: { storeRoot },
    });
    const round: PackReviewGptRoundRecord = {
      schema: 'pack-review-gpt-round/v1', reviewer: 'gpt', tier: 'T2', roundOrdinal: 1, cardinality: 2,
      accountingVersion: PACK_REVIEW_TIERED_SOURCE_ACCOUNTING_VERSION,
      issueNumber: prNumber, boundIssueSnapshotDigest: computeBoundIssueSnapshotHash(issueBody),
      sourceSlots: [1, 2].map((ordinal) => ({
        slotId: 'source-' + String(ordinal).padStart(2, '0'), ordinal, lifecycle: 'planned' as const,
      })),
    };
    const run = createPackReviewRun({
      ...options, prNumber, headSha: HEAD,
      trustedPackRoot: process.cwd(), sourceRepoRoot: process.cwd(), canonicalRepository: repository,
      reviewCycleId: authority.cycle!.cycleId, logicalRoundOrdinal: 1, logicalRoundCap: 1,
      resolvedReviewer: 'gpt', automaticBudgetDisposition: 'consume', reviewRound: round,
      accountingVersion: PACK_REVIEW_TIERED_SOURCE_ACCOUNTING_VERSION,
    }).run;
    const comments: PackGptSourceGithubComment[] = [];
    const transport: PackGptSourceCommentTransport = {
      resolveActorLogin: async () => 'synthetic-gpt-reviewer',
      listComments: async () => [...comments],
      getComment: async (id) => {
        const comment = comments.find((item) => item.id === id);
        if (!comment) throw new Error('missing synthetic source comment');
        return comment;
      },
    };
    const publish = async (slotId: string, invocationId: string, commentId: number) => {
      const identity: PackGptSourceIdentity = {
        repository, prNumber, headSha: HEAD, runId: run.id, slotId, invocationId,
      };
      comments.push({
        id: commentId, body: formatPackGptSourceCommentEnvelope(identity, 'NO_FINDINGS'),
        url: 'https://github.com/' + repository + '/pull/' + prNumber + '#issuecomment-' + commentId,
        issueUrl: 'https://api.github.com/repos/' + repository + '/issues/' + prNumber,
        actorLogin: 'synthetic-gpt-reviewer', createdAt: '2026-10-14T00:00:00Z', updatedAt: '2026-10-14T00:00:00Z',
      });
      const witnessed = await resolvePackGptSourceComment({ identity, transport });
      if (witnessed.kind !== 'credentialed') throw new Error('synthetic source was not credentialed');
      return witnessed;
    };
    const inv1 = '29062906-2906-4290-8290-000000000001';
    const inv2 = '29062906-2906-4290-8290-000000000002';
    const first = await publish('source-01', inv1, 29060100);
    if (mode === 'present') await publish('source-02', inv2, 29060101);
    const sourceSlots = [
      {
        ...round.sourceSlots[0]!, lifecycle: 'terminal' as const, invocationId: inv1,
        attemptOrdinal: 1, admissionStartedAtUtc: '2026-10-14T00:00:00Z', terminalClass: 'complete_clean',
        terminalResult: {
          schema: 'turn-result/v1', state: 'ok', scope: 'none', cause: 'github_source_comment_credentialed',
          invocation_id: inv1, send_count: 1, source_comment_authority: 'credentialed_github',
          source_comment_receipt: first.receipt,
        },
        payload: first.payload,
      },
      {
        ...round.sourceSlots[1]!, lifecycle: 'terminal' as const, invocationId: inv2,
        attemptOrdinal: 1, admissionStartedAtUtc: '2026-10-14T00:00:00Z',
        terminalClass: 'possible_delivery/missing_result',
        terminalResult: { kind: 'missing_terminal_result', noResend: true },
        launchProfileKey: 'profile-01', launchCdpUrl: 'http://127.0.0.1:9222',
      },
    ];
    updatePackReviewRun(run.id, {
      status: 'reviewing', latestRunStatus: 'reviewing',
      runnerPid: mode === 'live' ? process.pid : 2147483647,
      reviewRound: { ...round, sourceSlots },
    }, mode === 'live' ? options : { ...options, now: new Date('2000-01-01T00:00:00.000Z') });
    const reconcile = () => reconcileStalePackReviewRuns({
      ...options, sourceRepoRoot: process.cwd(), repoSlug: repository,
      prNumber, immediate: true, fixtureCurrentPrHeadSha: HEAD,
      fixtureGptSourceCommentTransport: transport, fixtureGptAttemptObserver: observer,
      fixtureGithubReviewTransport: {
        resolveActorLogin: async () => 'synthetic-final-reviewer',
        listReviews: async () => [],
        postReview: async () => ({ id: 1, url: 'https://github.com/' + repository + '/pull/' + prNumber + '#pullrequestreview-1' }),
        dismissReview: async () => {},
      },
      fixtureRequiredStatusReader: async () => 'pending',
      fixtureRequiredStatusWriter: async () => {},
      fixtureWorkerNotifier: async () => ({ state: 'delivered' as const, reason: 'fixture' }),
      fixtureIssueTitle: '[T2] Synthetic lost source', fixtureIssueBody: issueBody, fixtureIssueNumber: prNumber,
      fixtureChangedPaths: ['scripts/pack-review-runner.ts'],
      fixtureBoundIssueSnapshotBytes: issueBody,
      resolveRepositorySlug: async () => repository,
    });
    return { runId: run.id, options, transport, reconcile };
  }

  const command = (prNumber: number) =>
    `OPK_PROJECT_ID=orchestrator-pack npm run --silent pack-gpt-review -- --project orchestrator-pack --pr-number ${prNumber}`;

  it('a dead-owner lost source with no comment names the PR-led command, and the observer then admits exactly that slot once', async () => {
    const f = await lostSlotFixture(290602, 'dead');
    const result = await f.reconcile();
    const row = result.results.find((entry) => entry.runId === f.runId);
    expect(row, JSON.stringify(result)).toBeDefined();
    expect(String(row!.nextAction)).toContain(command(290602));
    expect(String(row!.nextAction)).toContain('source-02');
    expect(String(row!.nextAction)).not.toContain('reconcile --source-repo-root');
    // Follow it: the start path's observer admits that one slot for the single replacement.
    const stored = getPackReviewRun(f.runId, f.options)!;
    const observed = await observeGptPackReviewAttempt(stored, Date.parse('2026-10-14T01:00:00.000Z'), {
      resolveSourceComment: (identity) => resolvePackGptSourceComment({ identity, transport: f.transport }),
      readObservation: (() => { throw new Error('observation_gone'); }) as never,
      listTargets: (async () => []) as never,
    });
    expect(observed).toMatchObject({ replacementEligible: true, replacementEligibleSlotIds: ['source-02'] });
  });

  it.each([
    ['generating', { state: 'generating' as const, replacementEligible: false, slotId: 'source-02', elapsedMs: 1000 }],
    ['reply_recovery_required', { state: 'reply_recovery_required' as const, replacementEligible: false, slotId: 'source-02' }],
    ['observation_unavailable', { state: 'observation_unavailable' as const, replacementEligible: false, slotId: 'source-02' }],
  ] as const)('Issue #2906: a dead owner whose original conversation is %s names the observe route, not the PR-led command', async (state, observation) => {
    const f = await lostSlotFixture(290605, 'dead', async () => observation);
    const result = await f.reconcile();
    const row = result.results.find((entry) => entry.runId === f.runId);
    expect(row, JSON.stringify(result)).toBeDefined();
    const next = String(row!.nextAction);
    expect(next).not.toContain('pack-gpt-review');
    expect(next).toContain('source-02');
    expect(next).toContain(state);
    expect(next).toContain('do not resend');
  });

  it('a live owner keeps the observe-and-wait route and names no replacement command', async () => {
    const f = await lostSlotFixture(290603, 'live');
    const result = await f.reconcile();
    const row = result.results.find((entry) => entry.runId === f.runId);
    expect(String(row?.nextAction ?? '')).not.toContain('pack-gpt-review');
  });

  it('a present source comment is hydrated and settles without a replacement command', async () => {
    const f = await lostSlotFixture(290604, 'present');
    const result = await f.reconcile();
    const row = result.results.find((entry) => entry.runId === f.runId);
    expect(row, JSON.stringify(result)).toMatchObject({ recovered: true });
    expect(String(row?.nextAction ?? '')).not.toContain('pack-gpt-review');
  });
});

describe('Issue #2916 final-cap refusal occurrences', () => {
  it('retains repeated and distinct pre-head/head-bound refusals without creating reviewer runs', () => {
    const storeRoot = mkdtempSync(join(tmpdir(), 'pack-final-cap-refusal-'));
    try {
      const identity = { storeRoot, projectId: 'synthetic-project',
        canonicalRepository: 'synthetic-owner/synthetic-repo', prNumber: 2916 };
      const first = recordPackReviewFinalCapRefusal({ ...identity, reason: 'final_cap_live_issue_invalid' });
      const second = recordPackReviewFinalCapRefusal({ ...identity, reason: 'final_cap_live_issue_invalid' });
      const third = recordPackReviewFinalCapRefusal({ ...identity, headSha: 'a'.repeat(40),
        reason: 'final_cap_delta_head_drift_before_review' });
      expect(first.state).toBe('recorded');
      expect(second.state).toBe('recorded');
      expect(third.state).toBe('recorded');
      const reopened = listPackReviewFinalCapRefusals({ storeRoot, projectId: identity.projectId });
      expect(reopened).toHaveLength(3);
      expect(new Set(reopened.map((row) => row.id)).size).toBe(3);
      expect(reopened.every((row) => row.prNumber === identity.prNumber
        && row.canonicalRepository === identity.canonicalRepository)).toBe(true);
      expect(reopened.filter((row) => row.reason === 'final_cap_live_issue_invalid')).toHaveLength(2);
      expect(reopened.filter((row) => row.reason === 'final_cap_live_issue_invalid')
        .every((row) => row.headSha === undefined)).toBe(true);
      expect(reopened.find((row) => row.reason === 'final_cap_delta_head_drift_before_review')?.headSha)
        .toBe('a'.repeat(40));
      expect(listPackReviewRuns({ storeRoot })).toEqual([]);
    } finally {
      rmSync(storeRoot, { recursive: true, force: true });
    }
  });

  it('immediate scoped reconcile reports an actual pre-head store access failure without review or status writes', async () => {
    const root = mkdtempSync(join(tmpdir(), 'pack-final-cap-scoped-failure-'));
    try {
      const storeRoot = join(root, 'not-a-directory');
      writeFileSync(storeRoot, 'synthetic obstruction');
      const writer = vi.fn(async () => { throw new Error('must not write status'); });
      const result = await reconcileStalePackReviewRuns({
        projectId: 'synthetic-project', repoSlug: 'synthetic-owner/synthetic-repo',
        sourceRepoRoot: root, storeRoot, prNumber: 2916, immediate: true,
        fixtureRequiredStatusWriter: writer,
      });
      expect(result.results).toHaveLength(1);
      expect(result.results[0]).toMatchObject({
        prNumber: 2916, settled: false, reason: 'final_cap_run_store_access_failed',
        refusalMeasurement: {
          state: 'unrecorded', measurementFailure: 'store_access_or_write_failed',
          projectId: 'synthetic-project', canonicalRepository: 'synthetic-owner/synthetic-repo',
          prNumber: 2916, reason: 'final_cap_run_store_access_failed',
        },
        nextAction: expect.stringContaining('existing pack-review run store'),
      });
      expect(result.results[0]).not.toHaveProperty('headSha');
      expect(result.results[0]?.refusalMeasurement).not.toHaveProperty('headSha');
      expect(writer).not.toHaveBeenCalled();
      expect(JSON.stringify(result)).not.toContain(storeRoot);
      expect(readFileSync(storeRoot, 'utf8')).toBe('synthetic obstruction');
    } finally { rmSync(root, { recursive: true, force: true }); }
  });

  it('returns original identity and stable reason on actual inaccessible store without claiming persistence', () => {
    const root = mkdtempSync(join(tmpdir(), 'pack-final-cap-refusal-failure-'));
    try {
      const storeRoot = join(root, 'not-a-directory');
      writeFileSync(storeRoot, 'synthetic obstruction');
      const result = recordPackReviewFinalCapRefusal({
        storeRoot, projectId: 'synthetic-project', canonicalRepository: 'synthetic-owner/synthetic-repo',
        prNumber: 2916, reason: 'final_cap_delta_run_admission_failed',
      });
      expect(result).toMatchObject({
        state: 'unrecorded', measurementFailure: 'store_access_or_write_failed',
        projectId: 'synthetic-project', canonicalRepository: 'synthetic-owner/synthetic-repo',
        prNumber: 2916, reason: 'final_cap_delta_run_admission_failed',
      });
      expect(result).not.toHaveProperty('occurrence');
      expect(result).not.toHaveProperty('headSha');
      expect(JSON.stringify(result)).not.toContain(storeRoot);
      expect(readFileSync(storeRoot, 'utf8')).toBe('synthetic obstruction');
      if (result.state !== 'recorded') expect(result.nextAction).toContain('existing pack-review run store');
    } finally {
      rmSync(root, { recursive: true, force: true });
    }
  });
});
