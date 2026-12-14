import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { performance } from 'node:perf_hooks';
import {
  acquireReviewStartClaim,
  bindReviewStartClaimToInitiatingRun,
  bindReviewStartClaimToVisibleRun,
  completeAfterRunInvoke,
  completeReviewStartClaim,
  getActiveRecords,
} from './lib/review-start-claim-store.ts';
import {
  createPackReviewRun, listPackReviewRuns, setPackReviewRunTerminal, updatePackReviewRun,
  type PackReviewRunRecord, type PackReviewGptRoundRecord,
} from './lib/pack-review-run-store.ts';

import { releaseAfterRunFailure } from './lib/review-start-claim-cli.ts';
import { PACK_REVIEW_LOGICAL_CAP_MAP_VERSION, initializePackReviewAuthority, commitPackReviewTerminal,
  recordPackReviewPublication } from './pack-review-state.ts';
import { createHash } from 'node:crypto';

describe('review-start claim TypeScript authority', () => {
  it('admits one exact PR/head owner and rejects an overlapping owner', () => {
    const namespace = mkdtempSync(path.join(os.tmpdir(), 'opk-claim-authority-'));
    try {
      const input = {
        projectId: 'orchestrator-pack',
        prNumber: 1248,
        headSha: 'c'.repeat(40),
        surface: 'claim-authority-test',
        startReason: 'claim-authority-test',
        namespace,
        reviewRuns: [],
      };
      const first = acquireReviewStartClaim(input);
      const second = acquireReviewStartClaim({ ...input, surface: 'overlap-test' });
      expect(first.acquired, JSON.stringify(first)).toBe(true);
      expect(second).toMatchObject({ acquired: false, reason: 'claimed' });
      expect(getActiveRecords(namespace)).toHaveLength(1);
      expect(completeReviewStartClaim(first, 'test_complete')).toMatchObject({ ok: true });
      expect(getActiveRecords(namespace)).toHaveLength(0);
    } finally {
      rmSync(namespace, { recursive: true, force: true });
    }
  });

  it('keeps the removed PowerShell bridge absent', () => {
    expect(existsSync(path.resolve('scripts/lib/Review-StartClaimLifecycle.ps1'))).toBe(false);
  });
  function currentRunFixture() {
    const root = mkdtempSync(path.join(os.tmpdir(), 'opk-2679-terminal-'));
    const namespace = path.join(root, 'claims');
    const storeRoot = path.join(root, 'runs');
    const projectId = 'orchestrator-pack';
    const prNumber = 267901;
    const headSha = 'e'.repeat(40);
    const makeRun = (logicalRoundOrdinal?: number) => createPackReviewRun({
      projectId, storeRoot, prNumber, headSha,
      trustedPackRoot: process.cwd(), sourceRepoRoot: process.cwd(),
      ...(logicalRoundOrdinal ? {
        reviewCycleId: 't3-two-round-claim-fixture', logicalRoundOrdinal, logicalRoundCap: 2,
      } : {}),
    }).run;
    const acquire = () => acquireReviewStartClaim({
      namespace, projectId, prNumber, headSha, surface: 'unit-owner',
      startReason: 'unit', reviewRuns: [],
    });
    return { root, namespace, storeRoot, projectId, prNumber, headSha, makeRun, acquire };
  }

  it('class B post-exit clean: visibility-only binding cannot downgrade explicit run ownership', () => {
    const fx = currentRunFixture();
    try {
      const claim = fx.acquire();
      expect(claim.acquired).toBe(true);
      const run = fx.makeRun();
      setPackReviewRunTerminal(run.id, 'up_to_date', {}, fx);
      const reviewRuns = listPackReviewRuns(fx);
      expect(bindReviewStartClaimToVisibleRun(claim, reviewRuns))
        .toMatchObject({ ok: true, boundRunId: run.id });
      expect(getActiveRecords(fx.namespace)[0]).toMatchObject({
        boundRunId: run.id, visibilityOnlyBoundRunId: run.id,
      });

      // An actual delivery owner can bind the same persisted run. A later
      // visibility observation must never turn that live owner into a
      // recoverable visibility-only generation.
      expect(bindReviewStartClaimToInitiatingRun(claim, run.id, fx))
        .toMatchObject({ ok: true, boundRunId: run.id });
      expect(getActiveRecords(fx.namespace)[0]).not.toHaveProperty('visibilityOnlyBoundRunId');
      expect(bindReviewStartClaimToVisibleRun(claim, reviewRuns))
        .toMatchObject({ ok: true, boundRunId: run.id });
      expect(getActiveRecords(fx.namespace)[0]).not.toHaveProperty('visibilityOnlyBoundRunId');
      expect(completeReviewStartClaim(claim, 'test_cleanup')).toMatchObject({ ok: true });
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  });

  it.each(['clean', 'findings', 'notification-unknown', 'wrong-run', 'partial'] as const)(
    'class B post-exit clean or ambiguous claim boundary: %s', mode => {
      const fx = currentRunFixture();
      try {
        const { prNumber, headSha, projectId, storeRoot } = fx;
        const repository = 'chetwerikoff/orchestrator-pack';
        const authority = initializePackReviewAuthority({ prNumber, headSha, tier: 'T1',
          capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION, options: { storeRoot } });
        const claim = fx.acquire();
        const round: PackReviewGptRoundRecord = {
          schema: 'pack-review-gpt-round/v1', reviewer: 'gpt', tier: 'T1',
          accountingVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
          roundOrdinal: 1, cardinality: 3, issueNumber: prNumber,
          boundIssueSnapshotDigest: 'a'.repeat(64),
          sourceSlots: [1, 2, 3].map(ordinal => ({
            slotId: 'source-' + String(ordinal).padStart(2, '0'), ordinal, lifecycle: 'planned' as const,
          })),
        };
        const run = createPackReviewRun({ ...fx, trustedPackRoot: process.cwd(), sourceRepoRoot: process.cwd(),
          canonicalRepository: repository, resolvedReviewer: 'gpt', automaticBudgetDisposition: 'consume',
          accountingVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION, reviewCycleId: authority.cycle!.cycleId,
          logicalRoundOrdinal: 1, logicalRoundCap: 1, reviewRound: round }).run;
        expect(bindReviewStartClaimToInitiatingRun(claim, run.id, fx)).toMatchObject({ ok: true });
        const finding = { type: 'quality', code: 'synthetic', title: 'synthetic blocking finding', severity: 'blocking' };
        const verdict = mode === 'findings' ? 'findings' : 'clean';
        const findings = verdict === 'findings' ? [{ ...finding, sourceSlotId: 'source-01' }] : [];
        const sourceSlots = round.sourceSlots.map((slot, index) => {
          const invocationId = '29732973-2973-4273-8273-' + String(index + 1).padStart(12, '0');
          const slotFindings = verdict === 'findings' && index === 0 ? [finding] : [];
          const commentId = 297301 + index;
          const identity = { repository, prNumber, headSha, runId: run.id, slotId: slot.slotId, invocationId };
          return {
            ...slot, lifecycle: 'terminal' as const, invocationId, attemptOrdinal: 1,
            terminalClass: slotFindings.length ? 'complete_findings' : 'complete_clean',
            payload: { verdict: slotFindings.length ? 'findings' : 'clean', findingCount: slotFindings.length, findings: slotFindings },
            terminalResult: { schema: 'turn-result/v1', state: 'ok', cause: 'github_source_comment_credentialed',
              scope: 'none', invocation_id: invocationId, send_count: 1,
              source_comment_authority: 'credentialed_github',
              source_comment_receipt: { ...identity, commentId,
                commentUrl: 'https://github.com/' + repository + '/pull/' + prNumber + '#issuecomment-' + commentId,
                actorLogin: 'synthetic-gpt', createdAt: '2026-10-14T00:00:00Z', updatedAt: '2026-10-14T00:00:00Z',
                bodySha256: 'a'.repeat(64) } },
          };
        });
        const status = verdict === 'clean' ? 'success' : 'failure';
        const now = '2026-10-14T00:00:00Z';
        const outcome = (key: string, reason: string, state: 'succeeded' | 'delivered' | 'escalated' = 'succeeded') =>
          ({ state, recordedAtUtc: now, reason, idempotencyKey: key });
        updatePackReviewRun(run.id, {
          workerNotificationBinding: { schemaVersion: 1, runtime: 'orca', id: 'synthetic-owner',
            generation: 'synthetic-generation', workspacePath: process.cwd(), headSha },
        } as unknown as Partial<PackReviewRunRecord>, fx);
        if (mode !== 'partial') {
          setPackReviewRunTerminal(run.id, verdict === 'clean' ? 'up_to_date' : 'changes_requested', {
            reviewRound: { ...round, settledSourceCount: 3, sourceSlots },
            reviewVerdict: verdict, findings, findingCount: findings.length,
            journalOutcome: { state: 'persisted', reason: 'fixture', recordedAtUtc: now,
              idempotencyKey: 'verdict:' + run.id + ':' + headSha, attempts: 1 },
            githubReviewId: 297310, githubReviewEvent: 'COMMENT',
            deliveryOutcomes: {
              githubComment: outcome('github-comment:' + run.id + ':' + headSha, 'comment_posted'),
              requiredStatus: outcome('required-status:orchestrator-pack/pack-review:' + headSha, 'status_' + status),
              workerNotification: outcome('worker-notification:' + run.id + ':' + headSha,
                mode === 'notification-unknown' ? 'submission_outcome_unresolved' : 'fixture',
                mode === 'notification-unknown' ? 'escalated' : 'delivered'),
            },
          }, fx);
          const terminal = commitPackReviewTerminal({
            prNumber, expectedTransitionSeq: authority.transitionSeq,
            status: verdict === 'clean' ? 'clean' : 'changes_requested', findingCount: findings.length,
            terminal: { schemaVersion: 1, terminalContractVersion: 2, terminalSource: 'normal',
              runId: run.id, targetSha: headSha, logicalRoundOrdinal: 1, automaticBudgetDisposition: 'consume',
              reviewVerdict: verdict, findingCount: findings.length,
              findingsDigest: createHash('sha256').update(JSON.stringify(findings)).digest('hex') },
            options: { storeRoot },
          });
          recordPackReviewPublication({ prNumber, expectedTransitionSeq: terminal.transitionSeq,
            nextPhase: 'external_published', publication: { headSha, terminalRunId: run.id, status: 'succeeded',
              publicationDigest: 'synthetic-confirmed-publication', recordedAtUtc: now }, options: { storeRoot } });
        }
        const result = releaseAfterRunFailure(claim, listPackReviewRuns(fx), 'synthetic exit', {
          runId: mode === 'wrong-run' ? 'different-run' : run.id, projectId, storeRoot, requiredStatusState: status,
        });
        expect(result).toMatchObject({ ok: true, outcome: mode === 'clean' || mode === 'findings'
          ? 'released_after_run_terminalized' : 'escalated_ambiguous' });
        expect(getActiveRecords(fx.namespace)).toHaveLength(0);
      } finally { rmSync(fx.root, { recursive: true, force: true }); }
    });

  it.each(['failed', 'timed_out', 'cancelled'] as const)(
    'audits exact %s current-invocation terminal completion without a covering run', (status) => {
      const fx = currentRunFixture();
      try {
        const claim = fx.acquire();
        expect(claim.acquired).toBe(true);
        const run = fx.makeRun();
        expect(bindReviewStartClaimToInitiatingRun(claim, run.id, fx)).toMatchObject({
          ok: true, boundRunId: run.id,
        });
        setPackReviewRunTerminal(run.id, status, {}, fx);
        const began = performance.now();
        const outcome = completeAfterRunInvoke(claim, [], {
          runId: run.id, projectId: fx.projectId, storeRoot: fx.storeRoot,
        });
        expect(performance.now() - began).toBeLessThan(5_000);
        expect(outcome).toMatchObject({ ok: true, outcome: 'released_after_run_terminalized' });
        const terminal = JSON.parse(readFileSync(String(outcome.terminalPath), 'utf8'));
        const audit = JSON.parse(readFileSync(String(outcome.auditPath), 'utf8'));
        expect(terminal).toMatchObject({
          state: 'terminal', outcome: 'released_after_run_terminalized',
          runId: run.id, boundRunId: run.id, runStatus: status, latestRunStatus: status,
        });
        expect(audit).toMatchObject({
          outcome: 'released_after_run_terminalized', decisionSource: 'completion',
          runId: run.id, runStatus: status, latestRunStatus: status,
        });
        expect(getActiveRecords(fx.namespace)).toHaveLength(0);
      } finally {
        rmSync(fx.root, { recursive: true, force: true });
      }
    },
  );

  it('rejects an older failed run A and in-flight run B as current-write claim evidence', () => {
    const fx = currentRunFixture();
    try {
      const old = fx.makeRun();
      setPackReviewRunTerminal(old.id, 'failed', {}, fx);
      const live = fx.makeRun();
      expect(live.id).not.toBe(old.id);
      const claim = fx.acquire();
      expect(claim.acquired).toBe(true);
      expect(bindReviewStartClaimToInitiatingRun(claim, live.id, fx)).toMatchObject({ ok: true });
      expect(completeReviewStartClaim(claim, 'released_after_run_terminalized', [], {}, {
        runId: old.id, projectId: fx.projectId, storeRoot: fx.storeRoot,
      })).toMatchObject({ ok: false, reason: 'initiating_run_mismatch' });
      expect(completeReviewStartClaim(claim, 'released_after_run_terminalized', [], {}, {
        runId: live.id, projectId: fx.projectId, storeRoot: fx.storeRoot,
      })).toMatchObject({ ok: false, reason: 'initiating_terminal_evidence_missing' });
      // A stale consumer projection must not transform an on-disk running B into failed.
      updatePackReviewRun(live.id, { status: 'running', latestRunStatus: 'running' }, fx);
      expect(completeReviewStartClaim(claim, 'released_after_run_terminalized',
        [{ ...live, status: 'failed', latestRunStatus: 'failed', stale: true }], {}, {
          runId: live.id, projectId: fx.projectId, storeRoot: fx.storeRoot,
        })).toMatchObject({ ok: false, reason: 'initiating_terminal_evidence_missing' });
      expect(getActiveRecords(fx.namespace)).toHaveLength(1);
      setPackReviewRunTerminal(live.id, 'cancelled', {}, fx);
      expect(completeAfterRunInvoke(claim, [], { runId: live.id, projectId: fx.projectId, storeRoot: fx.storeRoot }))
        .toMatchObject({ ok: true, outcome: 'released_after_run_terminalized' });
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  });

  it('rejects wrong store, identity, holder and pre-existing terminal resume authority', () => {
    const fx = currentRunFixture();
    try {
      const run = fx.makeRun();
      const claim = fx.acquire();
      expect(claim.acquired).toBe(true);
      expect(bindReviewStartClaimToInitiatingRun(claim, run.id, fx)).toMatchObject({ ok: true });
      setPackReviewRunTerminal(run.id, 'failed', {}, fx);
      // A journaled failed resume knows the ID, but has NO new terminal-write proof.
      expect(completeReviewStartClaim(claim, 'released_after_run_terminalized'))
        .toMatchObject({ ok: false, reason: 'current_terminal_write_required' });
      const evidence = { runId: run.id, projectId: fx.projectId, storeRoot: fx.storeRoot };
      expect(completeReviewStartClaim(claim, 'released_after_run_terminalized', [], {},
        { ...evidence, storeRoot: path.join(fx.root, 'wrong-store') }))
        .toMatchObject({ ok: false, reason: 'initiating_terminal_evidence_missing' });
      expect(completeReviewStartClaim(claim, 'released_after_run_terminalized', [], {},
        { ...evidence, projectId: 'another-project' }))
        .toMatchObject({ ok: false, reason: 'initiating_run_mismatch' });
      expect(completeReviewStartClaim(claim, 'released_after_run_terminalized', [], {},
        { ...evidence, runId: 'another-run-id' }))
        .toMatchObject({ ok: false, reason: 'initiating_run_mismatch' });
      const lost = { ...claim, claim: { ...claim.claim!,
        holder: { ...claim.claim!.holder, generation: 'lost-generation' },
      } };
      expect(completeReviewStartClaim(lost, 'released_after_run_terminalized', [], {}, evidence))
        .toMatchObject({ ok: false, reason: 'lost_ownership' });
      expect(getActiveRecords(fx.namespace)).toHaveLength(1);
      expect(completeReviewStartClaim(claim, 'test_cleanup')).toMatchObject({ ok: true });
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  });

  it('completes bound T3 round 2 over an older same-head findings terminal A', () => {
    const fx = currentRunFixture();
    try {
      const older = fx.makeRun(1);
      setPackReviewRunTerminal(older.id, 'changes_requested', {}, fx);
      const claim = fx.acquire();
      expect(claim.acquired).toBe(true);
      const current = fx.makeRun(2);
      expect(current.id).not.toBe(older.id);
      expect(bindReviewStartClaimToInitiatingRun(claim, current.id, fx))
        .toMatchObject({ ok: true, boundRunId: current.id });
      setPackReviewRunTerminal(current.id, 'up_to_date', {}, fx);
      const reviewRuns = listPackReviewRuns(fx);
      expect(reviewRuns.map((run) => run.id)).toEqual([current.id, older.id]);
      expect(reviewRuns.map((run) => run.logicalRoundOrdinal)).toEqual([2, 1]);

      // Before the fix, the key-only selector chooses older A and returns run_not_visible.
      const completion = completeReviewStartClaim(claim, 'run_started', reviewRuns);
      expect(completion).toMatchObject({ ok: true, outcome: 'run_started' });
      const terminal = JSON.parse(readFileSync(String(completion.terminalPath), 'utf8'));
      const audit = JSON.parse(readFileSync(String(completion.auditPath), 'utf8'));
      expect(terminal).toMatchObject({ state: 'terminal', outcome: 'run_started', boundRunId: current.id });
      expect(audit).toMatchObject({ outcome: 'run_started', decisionSource: 'completion' });
      expect(getActiveRecords(fx.namespace)).toHaveLength(0);
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  });

  it('finishes bound clean T3 round 2 promptly without a false fence from clean round 1', () => {
    const fx = currentRunFixture();
    try {
      const older = fx.makeRun(1);
      setPackReviewRunTerminal(older.id, 'up_to_date', {}, fx);
      const claim = fx.acquire();
      expect(claim.acquired).toBe(true);
      const current = fx.makeRun(2);
      expect(current.id).not.toBe(older.id);
      expect(bindReviewStartClaimToInitiatingRun(claim, current.id, fx))
        .toMatchObject({ ok: true, boundRunId: current.id });
      setPackReviewRunTerminal(current.id, 'up_to_date', {}, fx);
      const reviewRuns = listPackReviewRuns(fx);
      expect(reviewRuns.map((run) => run.id)).toEqual([current.id, older.id]);
      expect(reviewRuns.map((run) => run.logicalRoundOrdinal)).toEqual([2, 1]);

      const start = performance.now();
      const completion = completeAfterRunInvoke(claim, reviewRuns);
      expect(performance.now() - start).toBeLessThan(5_000);
      expect(completion).toMatchObject({ ok: true, outcome: 'run_started' });
      const terminal = JSON.parse(readFileSync(String(completion.terminalPath), 'utf8'));
      const audit = JSON.parse(readFileSync(String(completion.auditPath), 'utf8'));
      expect(terminal).toMatchObject({ state: 'terminal', outcome: 'run_started', boundRunId: current.id });
      expect(audit).toMatchObject({ outcome: 'run_started', decisionSource: 'completion' });
      expect(getActiveRecords(fx.namespace)).toHaveLength(0);
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  });

  it('rejects wrong bound run identity/head/project/status and retains unbound selection', () => {
    const fx = currentRunFixture();
    try {
      const older = fx.makeRun(1);
      setPackReviewRunTerminal(older.id, 'up_to_date', {}, fx);
      const current = fx.makeRun(2);
      setPackReviewRunTerminal(current.id, 'up_to_date', {}, fx);
      const claim = fx.acquire();
      expect(claim.acquired).toBe(true);
      expect(bindReviewStartClaimToInitiatingRun(claim, current.id, fx))
        .toMatchObject({ ok: true, boundRunId: current.id });

      const invalidRows = [
        { ...current, projectId: 'wrong-project' },
        { ...current, prNumber: fx.prNumber + 1 },
        { ...current, targetSha: 'f'.repeat(40) },
        { ...current, headSha: 'f'.repeat(40) },
        { ...current, id: older.id },
        { ...current, runId: older.id },
        { ...current, status: 'failed', latestRunStatus: 'failed' },
      ];
      for (const invalid of invalidRows) {
        expect(completeReviewStartClaim(claim, 'run_started', [invalid, older]))
          .toMatchObject({ ok: false, reason: 'run_not_visible' });
      }
      expect(getActiveRecords(fx.namespace)).toHaveLength(1);
      expect(completeReviewStartClaim(claim, 'run_started', listPackReviewRuns(fx)))
        .toMatchObject({ ok: true, outcome: 'run_started' });
      const unbound = fx.acquire();
      expect(unbound.acquired).toBe(true);
      expect(completeReviewStartClaim(unbound, 'run_started', [older]))
        .toMatchObject({ ok: true, outcome: 'run_started' });
    } finally {
      rmSync(fx.root, { recursive: true, force: true });
    }
  });

});
