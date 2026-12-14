// @vitest-ci-lane light
// @vitest-pre-topology-seconds 120
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, describe, expect, it } from 'vitest';
import {
  PACK_REVIEW_CAP_MAP_VERSION,
  PACK_REVIEW_LEGACY_CAP_MAP_VERSION,
  PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
  PACK_REVIEW_TIERED_SOURCE_ACCOUNTING_VERSION,
  PACK_REVIEW_TWO_SOURCE_ACCOUNTING_VERSION,
  createNewPackReviewCycle,
  acknowledgePackReviewReset,
  beginPackReviewBodyAmendmentContinuation,
  commitPackReviewAuthorityTransition,
  commitPackReviewTerminal,
  commitPackReviewTriage,
  createInitialPackReviewAuthority,
  initializePackReviewAuthority,
  observePackReviewHead,
  packReviewFindingsSatisfiedByStrictDescendant,
  PackReviewAuthorityError,
  readPackReviewAuthority,
  reconcilePackReviewTier,
  recordPackReviewPublication,
  reopenPackReviewAuthorityForExplicitExtraReview,
  retainPersistedOpenCycle,
  listPackReviewImmutableRecords,
  settleAtCapPackReviewFindingByArchitectDefer,
  settleAtCapPackReviewDeltaFindingByArchitectDefer,
  soleBlockingQualityFindingCode,
  selectPackReviewGptSourceCardinality,
  sha256,
  stableJson,
  selectPackReviewEvidence,
  settleLogicalPackReviewFindingsByStrictDescendant,
  settleLogicalPackReviewFindingsByRewrittenHead,
  stagePackReviewImmutableRecord,
  terminalConsumesCapSlot,
  validateTerminalV2,
} from './pack-review-state.ts';
import {
  boundIssueSnapshotArtifactPaths,
  captureBoundIssueSnapshot,
  computeBoundIssueSnapshotHash,
  loadValidatedBoundSnapshotBody,
  resolveBoundIssueSnapshot,
} from './lib/reverify-bound-issue-snapshot.ts';
import {
  createPackReviewRun,
  getPackReviewRun,
  setPackReviewRunTerminal,
  updatePackReviewRun,
  validatePersistedPackReviewGptAggregate,
  type PackReviewRunRecord,
  type PackReviewGptRoundRecord,
} from './lib/pack-review-run-store.ts';

const roots: string[] = [];
const repoRoot = join(dirname(fileURLToPath(import.meta.url)), '..');
const sha = (char: string) => char.repeat(40);
const options = () => {
  const storeRoot = mkdtempSync(join(tmpdir(), 'pack-review-state-test-'));
  roots.push(storeRoot);
  return { storeRoot, now: new Date('2026-08-03T00:00:00.000Z') };
};
const findingsTerminal = (runId: string, targetSha: string) => ({
  schemaVersion: 1 as const,
  terminalContractVersion: 2 as const,
  terminalSource: 'normal' as const,
  runId,
  targetSha,
  reviewVerdict: 'findings' as const,
  findingCount: 1,
  findingsDigest: `findings-${runId}`,
});

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

describe('Issue #2653 stableJson JSON-persistence parity', () => {
  it('omits unsupported object fields and encodes unsupported array entries as null', () => {
    const mapped = {
      verdict: 'findings',
      findings: [{ title: 'optional file path', filePath: undefined }],
      optional: undefined,
      ignoredFunction: () => 'not JSON',
      ignoredSymbol: Symbol('not JSON'),
      array: [undefined, () => 'not JSON', Symbol('not JSON'), NaN, Infinity],
    };
    const persisted = JSON.parse(JSON.stringify(mapped)) as Record<string, unknown>;

    const actual = stableJson(mapped);
    expect(actual).toBe(stableJson(persisted));
    expect(JSON.parse(actual)).toEqual(persisted);
    expect(JSON.parse(actual)).toMatchObject({ array: [null, null, null, null, null] });
    expect(actual).not.toContain('undefined');
    expect(actual).not.toContain('ignoredFunction');
    expect(actual).not.toContain('ignoredSymbol');
    expect((persisted.findings as Array<Record<string, unknown>>)[0]).not.toHaveProperty('filePath');
  });

  it('keeps the historic sorted bytes and hashes of persisted JSON, including integer-like keys', () => {
    const persisted = JSON.parse('{"value":null,"records":{"2":"two","10":"ten"},"empty":[]}');
    const previouslyPersistedStable = '{"empty":[],"records":{"10":"ten","2":"two"},"value":null}';

    expect(stableJson(persisted)).toBe(previouslyPersistedStable);
    expect(sha256(stableJson(persisted))).toBe(sha256(previouslyPersistedStable));
  });
});

describe('Issue #2565 completed findings logical reset', () => {
  function completedFindings(tier: 'T2' | 'T3' = 'T2') {
    const config = options();
    const prNumber = 2565;
    let state = initializePackReviewAuthority({
      prNumber, headSha: sha('a'), tier,
      capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION, options: config,
    });
    // A terminal at the genuine last ordinal; T3 must first consume round one.
    if (tier === 'T3') {
      state = commitPackReviewTerminal({
        prNumber, expectedTransitionSeq: state.transitionSeq,
        terminal: { ...findingsTerminal('round-one', sha('a')),
          logicalRoundOrdinal: 1, automaticBudgetDisposition: 'consume' },
        status: 'changes_requested', findingCount: 1, options: config,
      });
      state = observePackReviewHead({
        prNumber, expectedTransitionSeq: state.transitionSeq, headSha: sha('b'), options: config,
      });
      state = settleLogicalPackReviewFindingsByStrictDescendant({
        prNumber, expectedTransitionSeq: state.transitionSeq, reviewedHeadSha: sha('a'),
        currentHeadSha: sha('b'), reviewedHeadIsAncestor: true, options: config,
      });
    }
    const terminalHead = tier === 'T2' ? sha('a') : sha('b');
    const descendant = tier === 'T2' ? sha('b') : sha('c');
    state = commitPackReviewTerminal({
      prNumber, expectedTransitionSeq: state.transitionSeq,
      terminal: { ...findingsTerminal('last-findings', terminalHead),
        logicalRoundOrdinal: tier === 'T2' ? 1 : 2, automaticBudgetDisposition: 'consume' },
      status: 'changes_requested', findingCount: 1, options: config,
    });
    state = observePackReviewHead({
      prNumber, expectedTransitionSeq: state.transitionSeq, headSha: descendant, options: config,
    });
    // Ancestry alone is no longer evidence that the original blockers were fixed.
    // The dedicated runner must first authenticate an ordinary delta verdict.
    expect(() => settleLogicalPackReviewFindingsByStrictDescendant({
      prNumber, expectedTransitionSeq: state.transitionSeq, reviewedHeadSha: terminalHead,
      currentHeadSha: descendant, reviewedHeadIsAncestor: true, options: config,
    })).toThrow(/final_cap_delta_review_required/);
    expect(readPackReviewAuthority(prNumber, config)?.cycle?.reviewStageComplete).not.toBe(true);
    state = settleLogicalPackReviewFindingsByStrictDescendant({
      prNumber, expectedTransitionSeq: state.transitionSeq, reviewedHeadSha: terminalHead,
      currentHeadSha: descendant, reviewedHeadIsAncestor: true,
      verifiedDeltaRunId: 'authenticated-ordinary-delta-at-' + descendant,
      options: config,
    });
    expect(state.cycle).toMatchObject({
      state: 'closed', reviewStageComplete: true, frozenTier: tier,
      frozenCap: tier === 'T2' ? 1 : 2,
    });
    expect(state.cycle?.atCapHash).toBeUndefined();
    return { state, config, prNumber, descendant };
  }

  it.each(['T2', 'T3'] as const)('completed logical reset without at-cap hash: %s', (tier) => {
    const { state, config, prNumber, descendant } = completedFindings(tier);
    const previous = state.cycle!.cycleId;
    const provenance = {
      priorCycleId: previous, actor: 'actual-operator', reason: 'Issue amended',
      timestampUtc: '2026-10-14T01:00:00.000Z', nonce: 'amend-1',
    };
    const reset = acknowledgePackReviewReset({
      prNumber, expectedTransitionSeq: state.transitionSeq, headSha: descendant,
      tier, capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      completedFindingsBodyAmended: true, provenance, options: config,
    });
    expect(reset.cycle).toMatchObject({
      state: 'open', frozenTier: tier, frozenCap: tier === 'T2' ? 1 : 2,
      consumedRoundOrdinals: [], resetProvenance: provenance,
    });
    expect(reset.cycle?.cycleId).not.toBe(previous);
    expect(readPackReviewAuthority(prNumber, config)?.cycle?.resetProvenance).toEqual(provenance);
  });

  it('completed reset eligibility negatives: clean, unrelated, nonlogical and unproved amendment', () => {
    const { state, config, prNumber, descendant } = completedFindings();
    const provenance = {
      priorCycleId: state.cycle!.cycleId, actor: 'operator', reason: 'amended',
      timestampUtc: '2026-10-14T01:00:00.000Z', nonce: 'amend-neg',
    };
    const input = {
      prNumber, expectedTransitionSeq: state.transitionSeq, headSha: descendant,
      tier: 'T2' as const, capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      provenance, options: config,
    };
    expect(() => acknowledgePackReviewReset(input)).toThrow(/reset_invalid/);
    expect(() => acknowledgePackReviewReset({
      ...input, completedFindingsBodyAmended: true,
      provenance: { ...provenance, priorCycleId: 'wrong-cycle' },
    })).toThrow(/reset_invalid/);
    // Completed clean T2 consumes its cap and is not a findings-bearing reset.
    const cleanOptions = options();
    let clean = initializePackReviewAuthority({
      prNumber: 2566, headSha: sha('d'), tier: 'T2',
      capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION, options: cleanOptions,
    });
    clean = commitPackReviewTerminal({
      prNumber: 2566, expectedTransitionSeq: clean.transitionSeq,
      terminal: { schemaVersion: 1, terminalContractVersion: 2,
        terminalSource: 'normal', runId: 'clean-last', targetSha: sha('d'),
        logicalRoundOrdinal: 1, automaticBudgetDisposition: 'consume',
        reviewVerdict: 'clean', findingCount: 0, findingsDigest: 'clean' },
      status: 'clean', findingCount: 0, options: cleanOptions,
    });
    expect(() => acknowledgePackReviewReset({
      ...input, prNumber: 2566, expectedTransitionSeq: clean.transitionSeq,
      headSha: sha('d'), completedFindingsBodyAmended: true,
      provenance: { ...provenance, priorCycleId: clean.cycle!.cycleId },
      options: cleanOptions,
    })).toThrow(/reset_invalid/);
    expect(readPackReviewAuthority(2566, cleanOptions)?.cycle?.reviewStageComplete).toBe(true);
  });

  it('does not introduce hashless completed-cycle reset for T1', () => {
    const config = options();
    const prNumber = 2567;
    let state = initializePackReviewAuthority({
      prNumber, headSha: sha('a'), tier: 'T1',
      capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION, options: config,
    });
    state = commitPackReviewTerminal({
      prNumber, expectedTransitionSeq: state.transitionSeq,
      terminal: { ...findingsTerminal('t1-last', sha('a')),
        logicalRoundOrdinal: 1, automaticBudgetDisposition: 'consume' },
      status: 'changes_requested', findingCount: 1, options: config,
    });
    state = observePackReviewHead({
      prNumber, expectedTransitionSeq: state.transitionSeq, headSha: sha('b'), options: config,
    });
    expect(() => settleLogicalPackReviewFindingsByStrictDescendant({
      prNumber, expectedTransitionSeq: state.transitionSeq,
      reviewedHeadSha: sha('a'), currentHeadSha: sha('b'),
      reviewedHeadIsAncestor: true, options: config,
    })).toThrow(/final_cap_delta_review_required/);
    expect(readPackReviewAuthority(prNumber, config)?.cycle?.reviewStageComplete).not.toBe(true);
    state = settleLogicalPackReviewFindingsByStrictDescendant({
      prNumber, expectedTransitionSeq: state.transitionSeq,
      reviewedHeadSha: sha('a'), currentHeadSha: sha('b'),
      reviewedHeadIsAncestor: true, verifiedDeltaRunId: 'verified-gpt-source-t1-delta',
      options: config,
    });
    expect(state.cycle).toMatchObject({ state: 'closed', frozenTier: 'T1',
      reviewStageComplete: true, consumedRoundOrdinals: [1] });
    expect(() => acknowledgePackReviewReset({
      prNumber, expectedTransitionSeq: state.transitionSeq,
      headSha: sha('b'), tier: 'T1',
      capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      completedFindingsBodyAmended: true,
      provenance: {
        priorCycleId: state.cycle!.cycleId, actor: 'owner', reason: 'amended',
        timestampUtc: '2026-10-14T01:00:00.000Z', nonce: 't1-not-eligible',
      },
      options: config,
    })).toThrow(/reset_invalid/);
    expect(readPackReviewAuthority(prNumber, config)?.cycle?.cycleId).toBe(state.cycle?.cycleId);
  });

  it('reset validates optional at-cap hash on pending and completed cycles', () => {
    const { state, config, prNumber, descendant } = completedFindings();
    const provenance = {
      priorCycleId: state.cycle!.cycleId, actor: 'operator', reason: 'amended',
      timestampUtc: '2026-10-14T01:00:00.000Z', nonce: 'amend-hash',
    };
    expect(() => acknowledgePackReviewReset({
      prNumber, expectedTransitionSeq: state.transitionSeq, headSha: descendant,
      tier: 'T2', capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      completedFindingsBodyAmended: true,
      provenance: { ...provenance, priorAtCapHash: 'a'.repeat(64) },
      options: config,
    })).toThrow(/reset_invalid/);
    expect(readPackReviewAuthority(prNumber, config)?.cycle?.cycleId).toBe(state.cycle!.cycleId);
  });
});

describe('Issue #898 authority and cap state', () => {
  it('preserves issue 1063 caps for new cycles and retains open frozen cap without retroactive rewrite', () => {
    const current = createInitialPackReviewAuthority({
      prNumber: 898,
      headSha: sha('a'),
      tier: 'T3',
      options: options(),
    });
    expect(current.cycle).toMatchObject({
      frozenTier: 'T3',
      frozenCap: 4,
      capMapVersion: PACK_REVIEW_CAP_MAP_VERSION,
    });

    const retained = retainPersistedOpenCycle({
      cycleId: 'legacy-cycle',
      state: 'open',
      frozenTier: 'T1',
      frozenCap: 2,
      openedAtUtc: '2026-08-01T00:00:00.000Z',
      consumedHeadShas: [sha('b')],
    });
    expect(retained).toMatchObject({
      frozenCap: 2,
      capMapVersion: PACK_REVIEW_LEGACY_CAP_MAP_VERSION,
      frozenMapOrigin: 'persisted-open-cycle',
      consumedHeadShas: [sha('b')],
    });
  });

  it('opens a fresh cycle when a clean head changes', () => {
    const storeOptions = options();
    let state = initializePackReviewAuthority({
      prNumber: 898,
      headSha: sha('a'),
      tier: 'T1',
      options: storeOptions,
    });
    state = commitPackReviewTerminal({
      prNumber: 898,
      expectedTransitionSeq: state.transitionSeq,
      terminal: {
        schemaVersion: 1,
        terminalContractVersion: 2,
        terminalSource: 'normal',
        runId: 'clean-run-a',
        targetSha: sha('a'),
        reviewVerdict: 'clean',
        findingCount: 0,
        findingsDigest: 'clean',
      },
      status: 'clean',
      findingCount: 0,
      options: storeOptions,
    });
    const closedCycleId = state.cycle!.cycleId;
    expect(state.cycle?.state).toBe('closed');

    state = observePackReviewHead({
      prNumber: 898,
      expectedTransitionSeq: state.transitionSeq,
      headSha: sha('b'),
      options: storeOptions,
    });

    expect(state.cycle).toMatchObject({
      state: 'open',
      frozenTier: 'T1',
      frozenCap: 1,
      consumedHeadShas: [],
    });
    expect(state.cycle?.cycleId).not.toBe(closedCycleId);
  });

  it('latches at cap, denies an extra consuming terminal, and keeps the latch after head shift', () => {
    const storeOptions = options();
    let state = initializePackReviewAuthority({
      prNumber: 898,
      headSha: sha('a'),
      tier: 'T1',
      options: storeOptions,
    });
    state = commitPackReviewTerminal({
      prNumber: 898,
      expectedTransitionSeq: state.transitionSeq,
      terminal: findingsTerminal('run-a', sha('a')),
      status: 'changes_requested',
      findingCount: 1,
      options: storeOptions,
    });
    expect(state.cycle).toMatchObject({
      frozenCap: 1,
      state: 'at_cap_open_findings',
      consumedHeadShas: [sha('a')],
    });
    expect(state.cycle?.atCapHash).toMatch(/^[0-9a-f]{64}$/);

    state = observePackReviewHead({
      prNumber: 898,
      expectedTransitionSeq: state.transitionSeq,
      headSha: sha('b'),
      options: storeOptions,
    });
    expect(state.cycle).toMatchObject({
      state: 'at_cap_continuation_required',
      frozenCap: 1,
      consumedHeadShas: [sha('a')],
    });
    expect(() => commitPackReviewTerminal({
      prNumber: 898,
      expectedTransitionSeq: state.transitionSeq,
      terminal: findingsTerminal('run-b', sha('b')),
      status: 'changes_requested',
      findingCount: 1,
      options: storeOptions,
    })).toThrow(/cap_exhausted/);
  });

  it('ACK_RESET is the audited at-cap empty-cycle boundary and adopts live 1/2/4', () => {
    const storeOptions = options();
    let state = initializePackReviewAuthority({
      prNumber: 898,
      headSha: sha('a'),
      tier: 'T1',
      options: storeOptions,
    });
    state = commitPackReviewTerminal({
      prNumber: 898,
      expectedTransitionSeq: state.transitionSeq,
      terminal: findingsTerminal('run-a', sha('a')),
      status: 'changes_requested',
      findingCount: 1,
      options: storeOptions,
    });
    const priorCycleId = state.cycle!.cycleId;
    const priorAtCapHash = state.cycle!.atCapHash!;
    state = acknowledgePackReviewReset({
      prNumber: 898,
      expectedTransitionSeq: state.transitionSeq,
      headSha: sha('b'),
      tier: 'T2',
      provenance: {
        priorCycleId,
        priorAtCapHash,
        actor: 'operator',
        reason: 'audited reset',
        timestampUtc: '2026-08-03T00:01:00.000Z',
        nonce: 'nonce-1',
      },
      options: storeOptions,
    });
    expect(state.cycle).toMatchObject({
      state: 'open',
      frozenTier: 'T2',
      frozenCap: 2,
      capMapVersion: PACK_REVIEW_CAP_MAP_VERSION,
      consumedHeadShas: [],
    });
    expect(state.cycle?.cycleId).not.toBe(priorCycleId);
  });

  it('uses transitionSeq compare-and-swap and persists one canonical authority document', () => {
    const storeOptions = options();
    const initial = initializePackReviewAuthority({
      prNumber: 898,
      headSha: sha('a'),
      tier: 'T2',
      options: storeOptions,
    });
    const next = observePackReviewHead({
      prNumber: 898,
      expectedTransitionSeq: initial.transitionSeq,
      headSha: sha('b'),
      options: storeOptions,
    });
    expect(next.transitionSeq).toBe(1);
    expect(() => observePackReviewHead({
      prNumber: 898,
      expectedTransitionSeq: initial.transitionSeq,
      headSha: sha('c'),
      options: storeOptions,
    })).toThrow(/authority_transition_conflict/);
    expect(readPackReviewAuthority(898, storeOptions)?.currentHeadSha).toBe(sha('b'));
  });

  it('keeps timeout/no-verdict and malformed execution failures non-consuming', () => {
    expect(terminalConsumesCapSlot({ status: 'timed_out', failureClass: 'timeout_no_verdict' })).toBe(false);
    expect(terminalConsumesCapSlot({ status: 'failed', failureClass: 'parse_error' })).toBe(false);
    expect(terminalConsumesCapSlot({ status: 'failed', findingCount: 0 })).toBe(false);
    expect(terminalConsumesCapSlot({ status: 'failed', findingCount: 2 })).toBe(true);
    expect(terminalConsumesCapSlot({ status: 'changes_requested', findingCount: 2 })).toBe(true);
  });

  it('only selects an immutable evidence row matching its ID, key, and digest', () => {
    const storeOptions = options();
    let state = initializePackReviewAuthority({
      prNumber: 898,
      headSha: sha('a'),
      tier: 'T1',
      options: storeOptions,
    });
    state = commitPackReviewTerminal({
      prNumber: 898,
      expectedTransitionSeq: state.transitionSeq,
      terminal: findingsTerminal('run-a', sha('a')),
      status: 'changes_requested',
      findingCount: 1,
      options: storeOptions,
    });
    const staged = stagePackReviewImmutableRecord({
      kind: 'evidence',
      key: 'mte-key-a',
      value: {
        schema: 'merge-triage-evidence/v1',
        evidenceId: 'mte-key-a',
        expectedEvidenceKey: 'key-a',
        pathId: 'scope-denylist-current-head/v1',
        producer: 'scripts/merge-triage-evidence.ts',
        tuple: { prNumber: 898, cycleId: state.cycle!.cycleId, currentHeadSha: sha('a') },
        changedPaths: [],
        denylistPatterns: ['packages/core/**'],
        matchedPaths: [],
        predicateResult: 'no_intersection',
      },
      options: storeOptions,
    });
    expect(() => selectPackReviewEvidence({
      prNumber: 898,
      expectedTransitionSeq: state.transitionSeq,
      expectedEvidenceKey: 'key-a',
      selectedEvidenceId: 'mte-key-a',
      selectedEvidenceDigest: 'forged',
      options: storeOptions,
    })).toThrow(/evidence_selection_invalid/);

    state = selectPackReviewEvidence({
      prNumber: 898,
      expectedTransitionSeq: state.transitionSeq,
      expectedEvidenceKey: 'key-a',
      selectedEvidenceId: 'mte-key-a',
      selectedEvidenceDigest: staged.digest,
      options: storeOptions,
    });
    expect(state.evidence).toMatchObject({
      expectedEvidenceKey: 'key-a',
      selectedEvidenceId: 'mte-key-a',
      selectedEvidenceDigest: staged.digest,
    });
  });

  it('requires complete composite terminal-v2 authority under schema-v1 storage', () => {
    const row = validateTerminalV2({
      schemaVersion: 1,
      terminalContractVersion: 2,
      terminalSource: 'merge_composite',
      runId: 'focused-terminal',
      targetSha: sha('c'),
      reviewVerdict: 'clean',
      findingCount: 0,
      findingsDigest: 'none',
      sourceCleanRunId: 'source-clean',
      sourceHeadSha: sha('a'),
      mergeBaseSha: sha('d'),
      mainSha: sha('b'),
      orderedParentShas: [sha('a'), sha('b')],
      replayDigest: 'replay',
      bundleDigest: 'bundle',
      helperVersion: 'pack-review-carryover/v2',
      focusedResolutionRunId: 'focused-run',
      focusedResolutionVerdict: 'clean',
    });
    expect(row.terminalContractVersion).toBe(2);
    expect(() => validateTerminalV2({ ...row, focusedResolutionVerdict: undefined })).toThrow(
      /focused resolution is not clean/,
    );
    expect(() => validateTerminalV2({ ...row, terminalContractVersion: 3 })).toThrow(
      /terminal_contract_invalid/,
    );
  });
});

describe('Issue #1417 explicit extra-review legacy helper', () => {
  it('cannot supersede same-head findings with non-consuming clean evidence', () => {
    const storeOptions = options();
    const head = sha('a');
    let state = initializePackReviewAuthority({
      prNumber: 1417,
      headSha: head,
      tier: 'T1',
      options: storeOptions,
    });
    state = commitPackReviewTerminal({
      prNumber: 1417,
      expectedTransitionSeq: state.transitionSeq,
      terminal: {
        ...findingsTerminal('auto-run', head),
        automaticBudgetDisposition: 'consume',
      },
      status: 'changes_requested',
      findingCount: 1,
      options: storeOptions,
    });
    expect(state.cycle).toMatchObject({
      state: 'at_cap_open_findings',
      consumedHeadShas: [head],
    });
    state = recordPackReviewPublication({
      prNumber: 1417,
      expectedTransitionSeq: state.transitionSeq,
      publication: {
        headSha: head,
        terminalRunId: 'auto-run',
        status: 'succeeded',
        publicationDigest: 'pub-auto',
        recordedAtUtc: '2026-08-03T00:00:00.000Z',
      },
      options: storeOptions,
    });
    expect(state.phase).toBe('external_published');
    const cycleBefore = structuredClone(state.cycle);
    const triageBefore = structuredClone(state.triage);

    state = reopenPackReviewAuthorityForExplicitExtraReview({
      prNumber: 1417,
      expectedTransitionSeq: state.transitionSeq,
      headSha: head,
      options: storeOptions,
    });
    expect(state.phase).toBe('head_observed');
    expect(state.cycle).toEqual(cycleBefore);
    expect(state.triage).toEqual(triageBefore);

    expect(() => commitPackReviewTerminal({
      prNumber: 1417,
      expectedTransitionSeq: state.transitionSeq,
      terminal: {
        schemaVersion: 1,
        terminalContractVersion: 2,
        terminalSource: 'normal',
        runId: 'explicit-run',
        targetSha: head,
        reviewVerdict: 'clean',
        findingCount: 0,
        findingsDigest: 'clean-explicit',
        automaticBudgetDisposition: 'non_consuming_explicit',
      },
      status: 'clean',
      findingCount: 0,
      options: storeOptions,
    })).toThrow(/terminal_precedence_conflict/);

    const persisted = readPackReviewAuthority(1417, storeOptions);
    expect(persisted?.phase).toBe('head_observed');
    expect(persisted?.cycle).toEqual(cycleBefore);
    expect(persisted?.triage).toEqual(triageBefore);
    expect(persisted?.terminal?.runId).toBe('auto-run');

    expect(() => reopenPackReviewAuthorityForExplicitExtraReview({
      prNumber: 1417,
      expectedTransitionSeq: persisted!.transitionSeq,
      headSha: sha('b'),
      options: storeOptions,
    })).toThrow(PackReviewAuthorityError);
    expect(() => reopenPackReviewAuthorityForExplicitExtraReview({
      prNumber: 1417,
      expectedTransitionSeq: persisted!.transitionSeq,
      headSha: sha('b'),
      options: storeOptions,
    })).toThrow(/exact current head/);
  });
});

describe('Issue #2761 tiered GPT source accounting (separate from logical cycle caps)', () => {
  it.each([
    ['T1', 1, 1], ['T2', 1, 2], ['T3', 1, 3], ['T3', 2, 3],
  ] as const)('new %s round %s selects %s source slots', (tier, roundOrdinal, expected) => {
    expect(selectPackReviewGptSourceCardinality({
      reviewer:'gpt',tier,roundOrdinal,
      accountingVersion:PACK_REVIEW_TIERED_SOURCE_ACCOUNTING_VERSION,
    })).toBe(expected);
    expect(selectPackReviewGptSourceCardinality({
      reviewer:'gpt',tier,roundOrdinal,
      accountingVersion:PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
    })).toBe(3);
  });

  it('rejects T1/T2 second ordinal and unknown source versions', () => {
    for (const tier of ['T1','T2'] as const) {
      expect(() => selectPackReviewGptSourceCardinality({
        reviewer:'gpt',tier,roundOrdinal:2,
        accountingVersion:PACK_REVIEW_TIERED_SOURCE_ACCOUNTING_VERSION,
      })).toThrow(/round ordinal exceeds logical tier cap/);
    }
    expect(() => selectPackReviewGptSourceCardinality({
      reviewer:'gpt',tier:'T3',roundOrdinal:1,accountingVersion:'unknown-version',
    })).toThrow(/unknown GPT source accounting version/);
  });
});

describe('Issue #2960 frozen GPT source accounting', () => {
  it.each([
    ['T1', 1, 2], ['T2', 1, 2], ['T3', 1, 2], ['T3', 2, 2],
  ] as const)('new %s round %s selects %s source slots', (tier, roundOrdinal, expected) => {
    const cycle = createNewPackReviewCycle(tier, { capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION });
    expect(cycle.gptSourceAccountingVersion).toBe(PACK_REVIEW_TWO_SOURCE_ACCOUNTING_VERSION);
    expect(cycle.capMapVersion).toBe(PACK_REVIEW_LOGICAL_CAP_MAP_VERSION);
    expect(selectPackReviewGptSourceCardinality({
      reviewer: 'gpt', tier, roundOrdinal, accountingVersion: cycle.gptSourceAccountingVersion,
    })).toBe(expected);
  });

  it('preserves logical caps and the non-GPT and prelogical selector rules', () => {
    for (const tier of ['T1', 'T2'] as const) {
      expect(selectPackReviewGptSourceCardinality({
        reviewer: 'gpt', tier, roundOrdinal: 2, accountingVersion: PACK_REVIEW_TWO_SOURCE_ACCOUNTING_VERSION,
      })).toBe(1);
      const cycle = createNewPackReviewCycle(tier, { capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION });
      expect(cycle.frozenCap).toBe(1);
      const round = { ...plannedAggregateTestRound(), tier, roundOrdinal: 2,
        accountingVersion: PACK_REVIEW_TWO_SOURCE_ACCOUNTING_VERSION, cardinality: 1,
        sourceSlots: plannedAggregateTestRound().sourceSlots.slice(0, 1) };
      expect(() => createPackReviewRun({
        projectId: 'orchestrator-pack', storeRoot: aggregateTestStoreRoot(), prNumber: 1276,
        headSha: sha('a'), trustedPackRoot: repoRoot, sourceRepoRoot: repoRoot,
        reviewRound: round,
      })).toThrow(/ordinal exceeds tier cap/);
      expect(selectPackReviewGptSourceCardinality({ reviewer: 'gpt', tier, roundOrdinal: 2 })).toBe(1);
    }
    expect(selectPackReviewGptSourceCardinality({
      reviewer: 'codex', tier: 'T3', roundOrdinal: 2, accountingVersion: PACK_REVIEW_TWO_SOURCE_ACCOUNTING_VERSION,
    })).toBe(1);
  });
  it.each(['T1', 'T2', 'T3'] as const)('rejects a three-slot record under the new %s policy', (tier) => {
    const round = { ...plannedAggregateTestRound(), tier, accountingVersion: PACK_REVIEW_TWO_SOURCE_ACCOUNTING_VERSION };
    expect(() => createPackReviewRun({
      projectId: 'orchestrator-pack', storeRoot: aggregateTestStoreRoot(), prNumber: 1276,
      headSha: sha('a'), trustedPackRoot: repoRoot, sourceRepoRoot: repoRoot,
      reviewRound: round,
    })).toThrow(/cardinality violates tier\/round policy/);
  });
});

describe('Issue #1276 GPT source cardinality', () => {
  it.each([
    ['T1', 1, 3],
    ['T2', 1, 3],
    ['T3', 1, 3],
    ['T1', 2, 1],
    ['T2', 2, 1],
    ['T3', 2, 3],
  ] as const)('selects %s round %s as %s source(s)', (tier, roundOrdinal, expected) => {
    expect(selectPackReviewGptSourceCardinality({ reviewer: 'gpt', tier, roundOrdinal })).toBe(expected);
  });

  it('keeps non-GPT reviewers single-source', () => {
    expect(selectPackReviewGptSourceCardinality({ reviewer: 'codex', tier: 'T3', roundOrdinal: 1 })).toBe(1);
  });

  it('rejects persisted cardinality and ordinal outside the frozen tier policy', () => {
    const cases: Array<{ name: string; round: PackReviewGptRoundRecord; pattern: RegExp }> = [];

    const t2Round2Wrong = plannedAggregateTestRound();
    t2Round2Wrong.tier = 'T2';
    t2Round2Wrong.roundOrdinal = 2;
    cases.push({ name: 'T2 round 2 with three sources', round: t2Round2Wrong, pattern: /cardinality violates tier\/round policy/ });

    const t3Round2Wrong = plannedAggregateTestRound();
    t3Round2Wrong.tier = 'T3';
    t3Round2Wrong.roundOrdinal = 2;
    t3Round2Wrong.cardinality = 1;
    t3Round2Wrong.sourceSlots = [t3Round2Wrong.sourceSlots[0]!];
    cases.push({ name: 'T3 round 2 with one source', round: t3Round2Wrong, pattern: /cardinality violates tier\/round policy/ });

    const t1Round2 = plannedAggregateTestRound();
    t1Round2.tier = 'T1';
    t1Round2.roundOrdinal = 2;
    t1Round2.cardinality = 1;
    t1Round2.sourceSlots = [t1Round2.sourceSlots[0]!];
    cases.push({ name: 'T1 round 2 beyond cap', round: t1Round2, pattern: /ordinal exceeds tier cap/ });

    for (const item of cases) {
      const storeRoot = aggregateTestStoreRoot();
      expect(() => createPackReviewRun({
        projectId: 'orchestrator-pack',
        storeRoot,
        prNumber: 1276,
        headSha: sha('a'),
        trustedPackRoot: repoRoot,
        sourceRepoRoot: repoRoot,
        reviewRound: item.round,
      }), item.name).toThrow(item.pattern);
    }
  });

  it('accepts persisted later-round cardinality only for valid T2 and T3 policy rows', () => {
    const validT2 = plannedAggregateTestRound();
    validT2.tier = 'T2';
    validT2.roundOrdinal = 2;
    validT2.cardinality = 1;
    validT2.sourceSlots = [validT2.sourceSlots[0]!];
    expect(createPackReviewRun({
      projectId: 'orchestrator-pack',
      storeRoot: aggregateTestStoreRoot(),
      prNumber: 1276,
      headSha: sha('b'),
      trustedPackRoot: repoRoot,
      sourceRepoRoot: repoRoot,
      reviewRound: validT2,
    }).created).toBe(true);

    const validT3 = plannedAggregateTestRound();
    validT3.tier = 'T3';
    validT3.roundOrdinal = 2;
    expect(createPackReviewRun({
      projectId: 'orchestrator-pack',
      storeRoot: aggregateTestStoreRoot(),
      prNumber: 1276,
      headSha: sha('c'),
      trustedPackRoot: repoRoot,
      sourceRepoRoot: repoRoot,
      reviewRound: validT3,
    }).created).toBe(true);
  });
});

function aggregateTestRound(terminalClass: 'complete_findings' | 'reviewer_output_malformed'): PackReviewGptRoundRecord {
  const sourceSlots = Array.from({ length: 3 }, (_, index) => {
    const ordinal = index + 1;
    const slotId = `source-${String(ordinal).padStart(2, '0')}`;
    const invocationId = `aggregate-inv-${ordinal}`;
    return {
      slotId,
      ordinal,
      lifecycle: 'terminal' as const,
      invocationId,
      attemptOrdinal: 1,
      terminalClass: 'complete_clean',
      terminalResult: {
        schema: 'turn-result/v1',
        state: 'ok',
        scope: 'invocation',
        cause: 'completed_page_only',
        invocation_id: invocationId,
        send_count: 1,
      },
      payload: { verdict: 'clean', findingCount: 0, findings: [] },
    };
  });
  if (terminalClass === 'complete_findings') {
    sourceSlots[0] = {
      ...sourceSlots[0]!,
      terminalClass,
      payload: {
        verdict: 'findings',
        findingCount: 2,
        findings: [
          { title: 'same occurrence', severity: 'blocking' },
          { title: 'same occurrence', severity: 'blocking' },
        ],
      },
    };
  } else {
    sourceSlots[1] = {
      ...sourceSlots[1]!,
      terminalClass,
      terminalResult: { exitCode: 1, stderr: 'invalid reviewer output' },
      payload: undefined,
    };
  }
  return {
    schema: 'pack-review-gpt-round/v1',
    reviewer: 'gpt',
    tier: 'T1',
    roundOrdinal: 1,
    cardinality: 3,
    issueNumber: 1276,
    boundIssueSnapshotDigest: 'aggregate-fixture',
    sourceSlots,
  };
}

function plannedAggregateTestRound(): PackReviewGptRoundRecord {
  const round = aggregateTestRound('complete_findings');
  return {
    ...round,
    sourceSlots: round.sourceSlots.map((slot) => ({
      slotId: slot.slotId,
      ordinal: slot.ordinal,
      lifecycle: 'planned' as const,
    })),
  };
}

function aggregateTestStoreRoot(): string {
  const storeRoot = mkdtempSync(join(tmpdir(), 'pack-review-gpt-aggregate-test-'));
  roots.push(storeRoot);
  return storeRoot;
}

function createAggregateTestRun(storeRoot: string) {
  return createPackReviewRun({
    projectId: 'orchestrator-pack',
    storeRoot,
    prNumber: 1276,
    headSha: sha('a'),
    trustedPackRoot: repoRoot,
    sourceRepoRoot: repoRoot,
    reviewRound: plannedAggregateTestRound(),
  }).run;
}

const attributedAggregateFindings = [
  { title: 'same occurrence', severity: 'blocking', sourceSlotId: 'source-01' },
  { title: 'same occurrence', severity: 'blocking', sourceSlotId: 'source-01' },
];

describe('Issue #1276 GPT aggregate/source census settlement', () => {
  it('rejects update, terminal, journal, and resume divergence while preserving every occurrence', () => {
    const storeRoot = aggregateTestStoreRoot();
    const run = createAggregateTestRun(storeRoot);
    const reviewRound = aggregateTestRound('complete_findings');
    const storeOptions = { projectId: 'orchestrator-pack', storeRoot };

    expect(() => updatePackReviewRun(run.id, {
      reviewRound,
      reviewVerdict: 'clean',
      findingCount: 0,
      findings: [],
    }, storeOptions)).toThrow(/reviewVerdict does not match terminal source census/);

    expect(() => setPackReviewRunTerminal(run.id, 'commented', {
      reviewRound,
      reviewVerdict: 'findings',
      findingCount: 1,
      findings: [attributedAggregateFindings[0]],
    }, storeOptions)).toThrow(/findingCount does not match terminal source census/);

    expect(() => updatePackReviewRun(run.id, {
      reviewRound,
      reviewVerdict: 'findings',
      findingCount: 2,
      findings: attributedAggregateFindings.map(({ sourceSlotId: _sourceSlotId, ...finding }) => finding),
      journalOutcome: {
        state: 'persisted',
        recordedAtUtc: '2026-08-05T00:00:00.000Z',
        reason: 'fixture',
        idempotencyKey: 'aggregate-fixture',
        attempts: 1,
      },
    }, storeOptions)).toThrow(/findings do not match terminal source census/);

    const persisted = updatePackReviewRun(run.id, {
      reviewRound,
      reviewVerdict: 'findings',
      findingCount: 2,
      findings: attributedAggregateFindings,
      journalOutcome: {
        state: 'persisted',
        recordedAtUtc: '2026-08-05T00:00:00.000Z',
        reason: 'fixture',
        idempotencyKey: 'aggregate-fixture',
        attempts: 1,
      },
    }, storeOptions);
    expect(persisted.findings).toEqual(attributedAggregateFindings);
    expect(persisted.findings).toHaveLength(2);

    const recordPath = join(storeRoot, 'runs', `${run.id}.json`);
    const raw = JSON.parse(readFileSync(recordPath, 'utf8')) as Record<string, unknown>;
    raw.reviewVerdict = 'clean';
    raw.findingCount = 0;
    raw.findings = [];
    writeFileSync(recordPath, `${JSON.stringify(raw)}\n`, 'utf8');
    expect(() => getPackReviewRun(run.id, storeOptions)).toThrow(
      /reviewVerdict does not match terminal source census/,
    );
  });

  it('reloads and validates the persisted aggregate before settlement authority can consume it', () => {
    const storeRoot = aggregateTestStoreRoot();
    const run = createAggregateTestRun(storeRoot);
    const storeOptions = { projectId: 'orchestrator-pack', storeRoot };
    updatePackReviewRun(run.id, { reviewRound: aggregateTestRound('complete_findings') }, storeOptions);

    const validated = validatePersistedPackReviewGptAggregate(run.id, {
      reviewVerdict: 'findings',
      findingCount: 2,
      findings: attributedAggregateFindings,
    }, storeOptions);
    expect(validated).toEqual({
      reviewVerdict: 'findings',
      findingCount: 2,
      findings: attributedAggregateFindings,
    });

    expect(() => validatePersistedPackReviewGptAggregate(run.id, {
      reviewVerdict: 'clean',
      findingCount: 0,
      findings: [],
    }, storeOptions)).toThrow(/reviewVerdict does not match terminal source census/);
  });

  it('closes the successful-sent terminal class matrix and preserves the malformed-output class', () => {
    const invalidCases: Array<{ name: string; mutate: (round: PackReviewGptRoundRecord) => void; pattern: RegExp }> = [
      {
        name: 'generic ok class',
        mutate: (round) => {
          const slot = round.sourceSlots[0]!;
          slot.terminalClass = 'ok:completed_page_only';
          slot.payload = undefined;
        },
        pattern: /unsupported terminal class/,
      },
      {
        name: 'possible delivery with ok result',
        mutate: (round) => {
          const slot = round.sourceSlots[0]!;
          slot.terminalClass = 'possible_delivery';
          slot.payload = undefined;
        },
        pattern: /possible_delivery requires a non-ok sent terminalResult/,
      },
      {
        name: 'collision exhausted on first attempt',
        mutate: (round) => {
          const slot = round.sourceSlots[0]!;
          slot.terminalClass = 'explicit_refusal:zero_send_collision_exhausted';
          slot.payload = undefined;
          slot.attemptOrdinal = 1;
          slot.terminalResult = {
            schema: 'turn-result/v1',
            state: 'profile_busy',
            scope: 'profile',
            cause: 'profile_busy',
            invocation_id: slot.invocationId,
            send_count: 0,
          };
        },
        pattern: /exhausted collision class is terminalResult-inconsistent/,
      },
    ];

    for (const item of invalidCases) {
      const round = aggregateTestRound('complete_findings');
      item.mutate(round);
      expect(() => createPackReviewRun({
        projectId: 'orchestrator-pack',
        storeRoot: aggregateTestStoreRoot(),
        prNumber: 1276,
        headSha: sha('d'),
        trustedPackRoot: repoRoot,
        sourceRepoRoot: repoRoot,
        reviewRound: round,
      }), item.name).toThrow(item.pattern);
    }

    const malformed = aggregateTestRound('complete_findings');
    const malformedSlot = malformed.sourceSlots[0]!;
    malformedSlot.terminalClass = 'reviewer_output_malformed';
    malformedSlot.payload = undefined;
    expect(createPackReviewRun({
      projectId: 'orchestrator-pack',
      storeRoot: aggregateTestStoreRoot(),
      prNumber: 1276,
      headSha: sha('e'),
      trustedPackRoot: repoRoot,
      sourceRepoRoot: repoRoot,
      reviewRound: malformed,
    }).created).toBe(true);
  });

  it('forbids a clean aggregate when any frozen source is non-complete', () => {
    const storeRoot = aggregateTestStoreRoot();
    const run = createAggregateTestRun(storeRoot);
    expect(() => updatePackReviewRun(run.id, {
      reviewRound: aggregateTestRound('reviewer_output_malformed'),
      reviewVerdict: 'clean',
      findingCount: 0,
      findings: [],
    }, { projectId: 'orchestrator-pack', storeRoot })).toThrow(
      /reviewVerdict does not match terminal source census/,
    );
  });
});


describe('Issue #1887 strict-descendant findings settlement', () => {
  it('requires different heads and positive ancestry', () => {
    const head = sha('a');
    const next = sha('b');
    expect(packReviewFindingsSatisfiedByStrictDescendant({
      reviewedHeadSha: head,
      currentHeadSha: head,
      reviewedHeadIsAncestor: true,
    })).toBe(false);
    expect(packReviewFindingsSatisfiedByStrictDescendant({
      reviewedHeadSha: head,
      currentHeadSha: next,
      reviewedHeadIsAncestor: false,
    })).toBe(false);
    expect(packReviewFindingsSatisfiedByStrictDescendant({
      reviewedHeadSha: head,
      currentHeadSha: next,
      reviewedHeadIsAncestor: true,
    })).toBe(true);
  });

  it('closes a T2 findings round after one strict descendant without triage evidence', () => {
    const storeOptions = options();
    const reviewed = sha('c');
    const current = sha('d');
    let state = initializePackReviewAuthority({
      prNumber: 1887,
      headSha: reviewed,
      tier: 'T2',
      options: storeOptions,
    });
    state = commitPackReviewTerminal({
      prNumber: 1887,
      expectedTransitionSeq: state.transitionSeq,
      terminal: {
        ...findingsTerminal('issue-1887-t2', reviewed),
        logicalRoundOrdinal: 1,
      },
      status: 'changes_requested',
      findingCount: 1,
      options: storeOptions,
    });
    expect(state.cycle).toMatchObject({
      state: 'at_cap_open_findings',
      consumedRoundOrdinals: [1],
    });

    state = observePackReviewHead({
      prNumber: 1887,
      expectedTransitionSeq: state.transitionSeq,
      headSha: current,
      options: storeOptions,
    });
    expect(state.cycle?.state).toBe('at_cap_continuation_required');

    expect(() => settleLogicalPackReviewFindingsByStrictDescendant({
      prNumber: 1887,
      expectedTransitionSeq: state.transitionSeq,
      reviewedHeadSha: reviewed,
      currentHeadSha: current,
      reviewedHeadIsAncestor: true,
      options: storeOptions,
    })).toThrow(/final_cap_delta_review_required/);
    expect(readPackReviewAuthority(1887, storeOptions)?.cycle?.state).toBe('at_cap_continuation_required');
    state = settleLogicalPackReviewFindingsByStrictDescendant({
      prNumber: 1887,
      expectedTransitionSeq: state.transitionSeq,
      reviewedHeadSha: reviewed,
      currentHeadSha: current,
      reviewedHeadIsAncestor: true,
      verifiedDeltaRunId: 'verified-ordinary-delta-1887',
      options: storeOptions,
    });
    expect(state.cycle).toMatchObject({
      state: 'closed',
      consumedRoundOrdinals: [1],
      reviewStageComplete: true,
    });
    expect(state.triage).toBeUndefined();
  });

  it('keeps immutable H1 terminal when a separately proved transient C anchors strict descent', () => {
    const storeOptions = options();
    const original = sha('1');
    const rebasedIntermediate = sha('2');
    const fixedHead = sha('3');
    let state = initializePackReviewAuthority({
      prNumber: 2790, headSha: original, tier: 'T2', options: storeOptions,
    });
    state = commitPackReviewTerminal({
      prNumber: 2790, expectedTransitionSeq: state.transitionSeq,
      terminal: { ...findingsTerminal('issue-2790-final', original), logicalRoundOrdinal: 1 },
      status: 'changes_requested', findingCount: 1, options: storeOptions,
    });
    state = observePackReviewHead({
      prNumber: 2790, expectedTransitionSeq: state.transitionSeq,
      headSha: fixedHead, options: storeOptions,
    });
    const seq = state.transitionSeq;
    expect(() => settleLogicalPackReviewFindingsByStrictDescendant({
      prNumber: 2790, expectedTransitionSeq: seq,
      reviewedHeadSha: original, currentHeadSha: fixedHead,
      reviewedHeadIsAncestor: false, options: storeOptions,
    })).toThrow(/findings_settlement_invalid/);
    expect(() => settleLogicalPackReviewFindingsByStrictDescendant({
      prNumber: 2790, expectedTransitionSeq: seq,
      reviewedHeadSha: rebasedIntermediate, currentHeadSha: fixedHead,
      ancestryAnchorSha: rebasedIntermediate,
      reviewedHeadIsAncestor: true, options: storeOptions,
    })).toThrow(/findings_settlement_invalid/);
    expect(() => settleLogicalPackReviewFindingsByStrictDescendant({
      prNumber: 2790, expectedTransitionSeq: seq,
      reviewedHeadSha: original, currentHeadSha: fixedHead,
      ancestryAnchorSha: fixedHead,
      reviewedHeadIsAncestor: true, options: storeOptions,
    })).toThrow(/findings_settlement_invalid/);
    expect(readPackReviewAuthority(2790, storeOptions)?.transitionSeq).toBe(seq);
    const settled = settleLogicalPackReviewFindingsByStrictDescendant({
      prNumber: 2790, expectedTransitionSeq: seq,
      reviewedHeadSha: original, currentHeadSha: fixedHead,
      ancestryAnchorSha: rebasedIntermediate,
      reviewedHeadIsAncestor: true, options: storeOptions,
    });
    expect(settled.terminal?.targetSha).toBe(original);
    expect(settled.cycle).toMatchObject({ state: 'closed', reviewStageComplete: true });
  });

  it('latches a clean T2 terminal without publication evidence', () => {
    const storeOptions = options();
    const head = sha('a');
    let state = initializePackReviewAuthority({
      prNumber: 1889,
      headSha: head,
      tier: 'T2',
      options: storeOptions,
    });
    state = commitPackReviewTerminal({
      prNumber: 1889,
      expectedTransitionSeq: state.transitionSeq,
      terminal: {
        schemaVersion: 1,
        terminalContractVersion: 2,
        terminalSource: 'normal',
        runId: 'issue-1887-t2-clean',
        targetSha: head,
        reviewVerdict: 'clean',
        findingCount: 0,
        findingsDigest: 'clean',
        logicalRoundOrdinal: 1,
      },
      status: 'clean',
      findingCount: 0,
      options: storeOptions,
    });
    expect(state.cycle).toMatchObject({
      state: 'closed',
      consumedRoundOrdinals: [1],
      reviewStageComplete: true,
    });
    expect(state.publication).toBeUndefined();
  });

  it('settles T3 round one on a descendant but leaves round two required', () => {
    const storeOptions = options();
    const reviewed = sha('e');
    const current = sha('f');
    let state = initializePackReviewAuthority({
      prNumber: 1888,
      headSha: reviewed,
      tier: 'T3',
      options: storeOptions,
    });
    state = commitPackReviewTerminal({
      prNumber: 1888,
      expectedTransitionSeq: state.transitionSeq,
      terminal: {
        ...findingsTerminal('issue-1887-t3-round1', reviewed),
        logicalRoundOrdinal: 1,
      },
      status: 'changes_requested',
      findingCount: 1,
      options: storeOptions,
    });
    state = observePackReviewHead({
      prNumber: 1888,
      expectedTransitionSeq: state.transitionSeq,
      headSha: current,
      options: storeOptions,
    });
    state = settleLogicalPackReviewFindingsByStrictDescendant({
      prNumber: 1888,
      expectedTransitionSeq: state.transitionSeq,
      reviewedHeadSha: reviewed,
      currentHeadSha: current,
      reviewedHeadIsAncestor: true,
      options: storeOptions,
    });
    expect(state.cycle).toMatchObject({
      state: 'open',
      consumedRoundOrdinals: [1],
    });
    expect(state.cycle?.reviewStageComplete).not.toBe(true);

    state = observePackReviewHead({
      prNumber: 1888,
      expectedTransitionSeq: state.transitionSeq,
      headSha: current,
      options: storeOptions,
    });
    expect(state.terminal).toBeUndefined();
  });
});


describe('Issue #2767 rewritten-head findings settlement', () => {
  it('settles only a changed pre-cap T3 findings head without consuming round 2', () => {
    const storeOptions = options();
    const reviewed = sha('1');
    const rewritten = sha('2');
    let state = initializePackReviewAuthority({
      prNumber: 2767, headSha: reviewed, tier: 'T3',
      capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION, options: storeOptions,
    });
    state = commitPackReviewTerminal({
      prNumber: 2767, expectedTransitionSeq: state.transitionSeq,
      terminal: { ...findingsTerminal('issue-2767-round1', reviewed), logicalRoundOrdinal: 1 },
      status: 'changes_requested', findingCount: 1, options: storeOptions,
    });
    expect(state.cycle).toMatchObject({
      state: 'open_findings', frozenTier: 'T3', frozenCap: 2, consumedRoundOrdinals: [1],
    });
    expect(() => settleLogicalPackReviewFindingsByRewrittenHead({
      prNumber: 2767, expectedTransitionSeq: state.transitionSeq,
      reviewedHeadSha: reviewed, currentHeadSha: reviewed, options: storeOptions,
    })).toThrow(/findings_settlement_invalid/);

    state = observePackReviewHead({
      prNumber: 2767, expectedTransitionSeq: state.transitionSeq,
      headSha: rewritten, options: storeOptions,
    });
    expect(() => settleLogicalPackReviewFindingsByStrictDescendant({
      prNumber: 2767, expectedTransitionSeq: state.transitionSeq,
      reviewedHeadSha: reviewed, currentHeadSha: rewritten,
      reviewedHeadIsAncestor: false, options: storeOptions,
    })).toThrow(/findings_settlement_invalid/);
    state = settleLogicalPackReviewFindingsByRewrittenHead({
      prNumber: 2767, expectedTransitionSeq: state.transitionSeq,
      reviewedHeadSha: reviewed, currentHeadSha: rewritten, options: storeOptions,
    });
    expect(state.currentHeadSha).toBe(rewritten);
    expect(state.cycle).toMatchObject({
      state: 'open', frozenTier: 'T3', frozenCap: 2,
      consumedRoundOrdinals: [1], settlementKind: 'rewritten_head',
    });
    expect(state.cycle?.reviewStageComplete).not.toBe(true);
    state = observePackReviewHead({
      prNumber: 2767, expectedTransitionSeq: state.transitionSeq,
      headSha: rewritten, options: storeOptions,
    });
    expect(state.terminal).toBeUndefined();
  });

  it('does not settle final-cap findings just because the head was rewritten', () => {
    const storeOptions = options();
    const reviewed = sha('3');
    const rewritten = sha('4');
    let state = initializePackReviewAuthority({
      prNumber: 2768, headSha: reviewed, tier: 'T2',
      capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION, options: storeOptions,
    });
    state = commitPackReviewTerminal({
      prNumber: 2768, expectedTransitionSeq: state.transitionSeq,
      terminal: { ...findingsTerminal('issue-2767-final-cap', reviewed), logicalRoundOrdinal: 1 },
      status: 'changes_requested', findingCount: 1, options: storeOptions,
    });
    state = observePackReviewHead({
      prNumber: 2768, expectedTransitionSeq: state.transitionSeq,
      headSha: rewritten, options: storeOptions,
    });
    expect(state.cycle?.state).toBe('at_cap_continuation_required');
    expect(() => settleLogicalPackReviewFindingsByRewrittenHead({
      prNumber: 2768, expectedTransitionSeq: state.transitionSeq,
      reviewedHeadSha: reviewed, currentHeadSha: rewritten, options: storeOptions,
    })).toThrow(/findings_settlement_invalid/);
    expect(readPackReviewAuthority(2768, storeOptions)?.cycle?.state).toBe('at_cap_continuation_required');
  });
});

describe('Issue #1887 logical triage is diagnostic only', () => {
  it('does not settle final-cap findings on the same head through architect DEFER or publication', () => {
    const storeOptions = options();
    const head = sha('7');
    let state = initializePackReviewAuthority({
      prNumber: 18970,
      headSha: head,
      tier: 'T2',
      capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      options: storeOptions,
    });
    state = commitPackReviewTerminal({
      prNumber: 18970,
      expectedTransitionSeq: state.transitionSeq,
      terminal: {
        ...findingsTerminal('issue-1887-triage-final', head),
        logicalRoundOrdinal: 1,
      },
      status: 'changes_requested',
      findingCount: 1,
      options: storeOptions,
    });
    expect(state.cycle).toMatchObject({
      state: 'at_cap_open_findings',
      consumedRoundOrdinals: [1],
    });

    state = commitPackReviewTriage({
      prNumber: 18970,
      expectedTransitionSeq: state.transitionSeq,
      triage: {
        verdict: 'DEFER',
        source: 'architect',
        findingSnapshotDigest: 'same-head-final',
        committedAtUtc: '2026-09-02T00:00:00.000Z',
      },
      options: storeOptions,
    });
    expect(state.cycle?.state).toBe('at_cap_open_findings');
    expect(state.cycle?.reviewStageComplete).not.toBe(true);

    state = recordPackReviewPublication({
      prNumber: 18970,
      expectedTransitionSeq: state.transitionSeq,
      publication: {
        headSha: head,
        terminalRunId: 'issue-1887-triage-final',
        status: 'succeeded',
        publicationDigest: 'same-head-publication',
        recordedAtUtc: '2026-09-02T00:01:00.000Z',
      },
      options: storeOptions,
    });
    expect(state.cycle?.state).toBe('at_cap_open_findings');
    expect(state.cycle?.reviewStageComplete).not.toBe(true);
  });

  it('does not reopen a pre-cap logical round on same-head architect DEFER', () => {
    const storeOptions = options();
    const head = sha('8');
    let state = initializePackReviewAuthority({
      prNumber: 18971,
      headSha: head,
      tier: 'T3',
      capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      options: storeOptions,
    });
    state = commitPackReviewTerminal({
      prNumber: 18971,
      expectedTransitionSeq: state.transitionSeq,
      terminal: {
        ...findingsTerminal('issue-1887-triage-round1', head),
        logicalRoundOrdinal: 1,
      },
      status: 'changes_requested',
      findingCount: 1,
      options: storeOptions,
    });
    expect(state.cycle?.state).toBe('open_findings');

    state = commitPackReviewTriage({
      prNumber: 18971,
      expectedTransitionSeq: state.transitionSeq,
      triage: {
        verdict: 'DEFER',
        source: 'architect',
        findingSnapshotDigest: 'same-head-round1',
        committedAtUtc: '2026-09-02T00:02:00.000Z',
      },
      options: storeOptions,
    });
    expect(state.cycle?.state).toBe('open_findings');
    expect(state.cycle?.reviewStageComplete).not.toBe(true);
  });
});

describe('Issue #2250 smoke-ordering no longer governs pack-review authority', () => {
  it('preserves historical smoke facts without vetoing tier reconciliation or changing them on new heads', () => {
    const storeOptions = options();
    const oldHead = sha('a');
    const nextHead = sha('b');
    let authority = initializePackReviewAuthority({
      prNumber: 2250, headSha: oldHead, tier: 'T1', options: storeOptions,
    });
    authority = commitPackReviewAuthorityTransition({
      prNumber: 2250,
      expectedTransitionSeq: authority.transitionSeq,
      nextPhase: authority.phase,
      options: storeOptions,
      mutate(current) {
        current.smokeOrdering = {
          independent: {
            startedEver: true,
            headSha: oldHead,
            status: 'started',
            updatedAtUtc: '2026-09-30T00:00:00.000Z',
          },
        };
        return current;
      },
    });
    const oldOrdering = authority.smokeOrdering;
    authority = reconcilePackReviewTier({ prNumber: 2250, tier: 'T2', options: storeOptions });
    expect(authority.cycle?.frozenTier).toBe('T2');
    expect(authority.smokeOrdering).toEqual(oldOrdering);
    authority = observePackReviewHead({
      prNumber: 2250,
      expectedTransitionSeq: authority.transitionSeq,
      headSha: nextHead,
      options: storeOptions,
    });
    expect(authority.currentHeadSha).toBe(nextHead);
    expect(authority.smokeOrdering).toEqual(oldOrdering);
  });
});


describe('Issue #2537 monotonic linked-Issue tier promotion', () => {
  it('promotes consumed T2 findings to a second required T3 round without rewriting its first terminal', () => {
    const opts = options();
    const old = sha('a');
    const next = sha('b');
    let authority = initializePackReviewAuthority({
      prNumber: 2537, headSha: old, tier: 'T2',
      capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION, options: opts,
    });
    const cycleId = authority.cycle!.cycleId;
    authority = commitPackReviewTerminal({
      prNumber: 2537, expectedTransitionSeq: authority.transitionSeq,
      terminal: { ...findingsTerminal('old-tier-first-round', old), logicalRoundOrdinal: 1 },
      status: 'changes_requested', findingCount: 1, options: opts,
    });
    expect(authority.cycle).toMatchObject({
      frozenTier: 'T2', frozenCap: 1, state: 'at_cap_open_findings',
      consumedRoundOrdinals: [1],
    });
    const historicalTerminal = authority.terminal;

    authority = reconcilePackReviewTier({
      prNumber: 2537, tier: 'T3', startedRunExists: true, options: opts,
    });
    expect(authority.cycle).toMatchObject({
      cycleId, frozenTier: 'T3', frozenCap: 2,
      state: 'open_findings', consumedRoundOrdinals: [1],
    });
    expect(authority.terminal).toEqual(historicalTerminal);
    expect(authority.cycle!.atCapHash).toMatch(/^[0-9a-f]{64}$/);
    expect(authority.cycle!.reviewStageComplete).not.toBe(true);

    authority = observePackReviewHead({
      prNumber: 2537, expectedTransitionSeq: authority.transitionSeq,
      headSha: next, options: opts,
    });
    authority = settleLogicalPackReviewFindingsByStrictDescendant({
      prNumber: 2537, expectedTransitionSeq: authority.transitionSeq,
      reviewedHeadSha: old, currentHeadSha: next,
      reviewedHeadIsAncestor: true, options: opts,
    });
    expect(authority.cycle).toMatchObject({ state: 'open', consumedRoundOrdinals: [1] });
    expect(authority.cycle!.reviewStageComplete).not.toBe(true);

    authority = observePackReviewHead({
      prNumber: 2537, expectedTransitionSeq: authority.transitionSeq,
      headSha: next, options: opts,
    });
    authority = commitPackReviewTerminal({
      prNumber: 2537, expectedTransitionSeq: authority.transitionSeq,
      terminal: {
        schemaVersion: 1, terminalContractVersion: 2, terminalSource: 'normal',
        runId: 'raised-tier-second-round', targetSha: next,
        reviewVerdict: 'clean', findingCount: 0, findingsDigest: 'clean',
        logicalRoundOrdinal: 2,
      },
      status: 'clean', findingCount: 0, options: opts,
    });
    expect(authority.cycle).toMatchObject({
      cycleId, frozenTier: 'T3', frozenCap: 2,
      state: 'closed', consumedRoundOrdinals: [1, 2],
      reviewStageComplete: true,
    });
  });

  it('keeps an already started zero-consumed run in the same cycle when its tier rises', () => {
    const opts = options();
    let authority = initializePackReviewAuthority({
      prNumber: 2538, headSha: sha('a'), tier: 'T2',
      capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION, options: opts,
    });
    const cycleId = authority.cycle!.cycleId;
    authority = reconcilePackReviewTier({
      prNumber: 2538, tier: 'T3', startedRunExists: true, options: opts,
    });
    expect(authority.cycle).toMatchObject({
      cycleId, frozenTier: 'T3', frozenCap: 2, consumedRoundOrdinals: [],
    });
    authority = reconcilePackReviewTier({
      prNumber: 2538, tier: 'T1', startedRunExists: true, options: opts,
    });
    expect(authority.cycle).toMatchObject({ cycleId, frozenTier: 'T3', frozenCap: 2 });
  });

  it('does not promote a merged or durably completed T2 cycle', () => {
    const opts = options();
    let authority = initializePackReviewAuthority({
      prNumber: 2539, headSha: sha('a'), tier: 'T2',
      capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION, options: opts,
    });
    const cycleId = authority.cycle!.cycleId;
    authority = reconcilePackReviewTier({
      prNumber: 2539, tier: 'T3', prMerged: true, options: opts,
    });
    expect(authority.cycle).toMatchObject({ cycleId, frozenTier: 'T2', frozenCap: 1 });
    authority = commitPackReviewTerminal({
      prNumber: 2539, expectedTransitionSeq: authority.transitionSeq,
      terminal: {
        schemaVersion: 1, terminalContractVersion: 2, terminalSource: 'normal',
        runId: 'settled-first', targetSha: sha('a'), reviewVerdict: 'clean',
        findingCount: 0, findingsDigest: 'clean', logicalRoundOrdinal: 1,
      },
      status: 'clean', findingCount: 0, options: opts,
    });
    expect(authority.cycle?.reviewStageComplete).toBe(true);
    authority = reconcilePackReviewTier({
      prNumber: 2539, tier: 'T3', startedRunExists: true, options: opts,
    });
    expect(authority.cycle).toMatchObject({ cycleId, frozenTier: 'T2', frozenCap: 1 });
  });
});

describe('Issue #2659 immutable same-head body-amendment authority', () => {
  const digest = (digit: string) => `sha256:${digit.repeat(64)}`;
  it('starts one cap-one continuation, preserves original verdict, and serializes a second amendment', () => {
    const opts = options();
    const prNumber = 2659;
    const first = initializePackReviewAuthority({
      prNumber, headSha: sha('a'), tier: 'T2',
      capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION, options: opts,
    });
    const final = commitPackReviewTerminal({
      prNumber, expectedTransitionSeq: first.transitionSeq,
      terminal: { ...findingsTerminal('original-final', sha('a')),
        logicalRoundOrdinal: 1, automaticBudgetDisposition: 'consume' },
      status: 'changes_requested', findingCount: 1, options: opts,
    });
    expect(final.cycle).toMatchObject({
      frozenCap: 1, state: 'at_cap_open_findings', consumedRoundOrdinals: [1],
    });
    const original = structuredClone(final.terminal);
    const continuation = beginPackReviewBodyAmendmentContinuation({
      prNumber, expectedTransitionSeq: final.transitionSeq,
      headSha: sha('a'), closingIssueNumber: 2659,
      priorTerminalRunId: 'original-final',
      reviewedBodyDigest: digest('0'), amendedBodyDigest: digest('1'),
      options: opts,
    });
    expect(continuation.cycle).toMatchObject({
      frozenTier: 'T2', frozenCap: 1, consumedRoundOrdinals: [], state: 'open',
      amendmentOrigin: {
        originalCycleId: final.cycle!.cycleId,
        originalTerminalRunId: 'original-final',
        previousTerminalRunId: 'original-final',
        reviewedBodyDigest: digest('0'), amendedBodyDigest: digest('1'),
        previouslyAdmittedBodyDigests: [digest('0')],
      },
    });
    expect(continuation.cycle!.cycleId).not.toBe(final.cycle!.cycleId);
    expect(continuation.terminal).toBeUndefined();
    expect(original?.runId).toBe('original-final');
    expect(readPackReviewAuthority(prNumber, opts)?.cycle!.cycleId).toBe(continuation.cycle!.cycleId);
    expect(() => beginPackReviewBodyAmendmentContinuation({
      prNumber, expectedTransitionSeq: continuation.transitionSeq,
      headSha: sha('a'), closingIssueNumber: 2659,
      priorTerminalRunId: 'original-final',
      reviewedBodyDigest: digest('0'), amendedBodyDigest: digest('1'),
      options: opts,
    })).toThrow(/eligible|unverified/);
    const cleanB1 = commitPackReviewTerminal({
      prNumber, expectedTransitionSeq: continuation.transitionSeq,
      terminal: {
        schemaVersion: 1, terminalContractVersion: 2, terminalSource: 'normal',
        runId: 'first-amendment', targetSha: sha('a'),
        reviewVerdict: 'clean', findingCount: 0,
        findingsDigest: 'clean-first', logicalRoundOrdinal: 1,
        automaticBudgetDisposition: 'consume',
      },
      status: 'up_to_date', findingCount: 0, options: opts,
    });
    expect(cleanB1.cycle).toMatchObject({
      state: 'closed', reviewStageComplete: true, frozenCap: 1,
      consumedRoundOrdinals: [1],
    });
    const continuation2 = beginPackReviewBodyAmendmentContinuation({
      prNumber, expectedTransitionSeq: cleanB1.transitionSeq,
      headSha: sha('a'), closingIssueNumber: 2659,
      priorTerminalRunId: 'first-amendment',
      reviewedBodyDigest: digest('1'), amendedBodyDigest: digest('2'),
      options: opts,
    });
    expect(continuation2.cycle?.amendmentOrigin).toMatchObject({
      originalTerminalRunId: 'original-final',
      originalCycleId: final.cycle!.cycleId,
      previousCycleId: cleanB1.cycle!.cycleId,
      previousTerminalRunId: 'first-amendment',
      previouslyAdmittedBodyDigests: [digest('0'), digest('1')],
      amendedBodyDigest: digest('2'),
    });
    expect(continuation2.cycle?.frozenCap).toBe(1);
    const cleanB2 = commitPackReviewTerminal({
      prNumber, expectedTransitionSeq: continuation2.transitionSeq,
      terminal: {
        schemaVersion: 1, terminalContractVersion: 2, terminalSource: 'normal',
        runId: 'second-amendment', targetSha: sha('a'),
        reviewVerdict: 'clean', findingCount: 0,
        findingsDigest: 'clean-second', logicalRoundOrdinal: 1,
        automaticBudgetDisposition: 'consume',
      },
      status: 'up_to_date', findingCount: 0, options: opts,
    });
    const returned = beginPackReviewBodyAmendmentContinuation({
      prNumber, expectedTransitionSeq: cleanB2.transitionSeq,
      headSha: sha('a'), closingIssueNumber: 2659,
      priorTerminalRunId: 'second-amendment',
      reviewedBodyDigest: digest('2'), amendedBodyDigest: digest('0'),
      options: opts,
    });
    expect(returned.cycle?.cycleId).not.toBe(final.cycle?.cycleId);
    expect(returned.cycle?.cycleId).not.toBe(cleanB2.cycle?.cycleId);
    expect(returned.cycle?.consumedRoundOrdinals).toEqual([]);
    expect(returned.terminal).toBeUndefined();
    expect(readPackReviewAuthority(prNumber, opts)?.cycle?.amendmentOrigin?.amendedBodyDigest)
      .toBe(digest('0'));
  });

  it('opens a same-H1 B1 review after a completed clean B0 without audited reset', () => {
    const opts = options();
    const prNumber = 2661;
    const base = initializePackReviewAuthority({
      prNumber, headSha: sha('a'), tier: 'T2',
      capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION, options: opts,
    });
    const cleanB0 = commitPackReviewTerminal({
      prNumber, expectedTransitionSeq: base.transitionSeq,
      terminal: {
        schemaVersion: 1, terminalContractVersion: 2, terminalSource: 'normal',
        runId: 'original-clean', targetSha: sha('a'),
        reviewVerdict: 'clean', findingCount: 0, findingsDigest: 'clean-B0',
        logicalRoundOrdinal: 1, automaticBudgetDisposition: 'consume',
      },
      status: 'up_to_date', findingCount: 0, options: opts,
    });
    expect(cleanB0.cycle).toMatchObject({
      reviewStageComplete: true, state: 'closed', frozenCap: 1,
      consumedRoundOrdinals: [1],
    });
    const next = beginPackReviewBodyAmendmentContinuation({
      prNumber, expectedTransitionSeq: cleanB0.transitionSeq,
      headSha: sha('a'), closingIssueNumber: 2661,
      priorTerminalRunId: 'original-clean',
      reviewedBodyDigest: digest('0'), amendedBodyDigest: digest('1'),
      options: opts,
    });
    expect(next.currentHeadSha).toBe(cleanB0.currentHeadSha);
    expect(next.cycle).toMatchObject({
      frozenCap: 1, state: 'open', consumedRoundOrdinals: [],
      amendmentOrigin: {
        originalCycleId: cleanB0.cycle!.cycleId,
        originalTerminalRunId: 'original-clean',
        reviewedBodyDigest: digest('0'), amendedBodyDigest: digest('1'),
      },
    });
    expect(next.cycle!.cycleId).not.toBe(cleanB0.cycle!.cycleId);
    expect(next.cycle!.resetProvenance).toBeUndefined();
    expect(next.terminal).toBeUndefined();
    expect(() => beginPackReviewBodyAmendmentContinuation({
      prNumber, expectedTransitionSeq: next.transitionSeq,
      headSha: sha('a'), closingIssueNumber: 2661,
      priorTerminalRunId: 'original-clean',
      reviewedBodyDigest: digest('0'), amendedBodyDigest: digest('1'),
      options: opts,
    })).toThrow(/eligible|unverified/);
  });

  it('retains ordinary T3 cap two and fails closed for unaccepted origin/head', () => {
    const opts = options();
    const initial = initializePackReviewAuthority({
      prNumber: 2660, headSha: sha('c'), tier: 'T3',
      capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION, options: opts,
    });
    expect(initial.cycle!.frozenCap).toBe(2);
    expect(() => beginPackReviewBodyAmendmentContinuation({
      prNumber: 2660, expectedTransitionSeq: initial.transitionSeq,
      headSha: sha('d'), closingIssueNumber: 2660,
      priorTerminalRunId: 'invented', reviewedBodyDigest: digest('0'),
      amendedBodyDigest: digest('1'), options: opts,
    })).toThrow(/eligible|unverified/);
    expect(readPackReviewAuthority(2660, opts)?.cycle!.frozenCap).toBe(2);
  });
});

describe('Issue #2659 H1/B0 and H1/B1 digest-qualified snapshots', () => {
  it('preserves the original body, selects both exact digests and rejects ambiguous head-only recovery', () => {
    const stateBaseDir = mkdtempSync(join(tmpdir(), 'pack-review-amendment-snapshot-'));
    roots.push(stateBaseDir);
    const key = { projectId: 'orchestrator-pack', prNumber: 2659,
      prHeadSha: sha('b'), issueNumber: 2659, stateBaseDir };
    const oldBody = '## Acceptance criteria\n- old behavior\n';
    const newBody = '## Acceptance criteria\n- amended behavior\n';
    const b0 = captureBoundIssueSnapshot({ ...key, issueBody: oldBody });
    const newDigest = computeBoundIssueSnapshotHash(newBody);
    const b1 = captureBoundIssueSnapshot({
      ...key, issueBody: newBody, snapshotDigest: newDigest,
    });
    expect(b1.created).toBe(true);
    expect(b1.snapshotPath).not.toBe(b0.snapshotPath);
    expect(readFileSync(b0.snapshotPath, 'utf8')).toBe(oldBody);
    expect(readFileSync(b1.snapshotPath, 'utf8')).toBe(newBody);
    expect(resolveBoundIssueSnapshot(key).status).toBe('corrupted');
    const old = resolveBoundIssueSnapshot({ ...key, snapshotDigest: b0.snapshotHash });
    const fresh = resolveBoundIssueSnapshot({ ...key, snapshotDigest: newDigest });
    expect(old).toMatchObject({ status: 'found', snapshotPath: b0.snapshotPath });
    expect(fresh).toMatchObject({ status: 'found', snapshotPath: b1.snapshotPath });
    expect(loadValidatedBoundSnapshotBody({
      ...key, snapshotDigest: newDigest, snapshotFilePath: b1.snapshotPath,
    }).body).toBe(newBody);
    expect(captureBoundIssueSnapshot({
      ...key, issueBody: oldBody, snapshotDigest: b0.snapshotHash,
    }).created).toBe(false);
    expect(captureBoundIssueSnapshot({
      ...key, issueBody: newBody, snapshotDigest: newDigest,
    }).created).toBe(false);
    expect(() => captureBoundIssueSnapshot({ ...key, issueBody: newBody })).toThrow();
    expect(() => captureBoundIssueSnapshot({
      ...key, issueBody: newBody, snapshotDigest: b0.snapshotHash,
    })).toThrow(/digest differs/);
    const paths = boundIssueSnapshotArtifactPaths({ ...key, snapshotDigest: newDigest });
    expect(paths.snapshotPath).toBe(b1.snapshotPath);
  });
});

describe('Issue #2659 shared run-store and authority lock regression', () => {
  it('updates a run with missing and existing authority without reacquiring its held .store-lock', () => {
    const config = options();
    const storeOptions = { projectId: 'orchestrator-pack', storeRoot: config.storeRoot };
    const prNumber = 26591;
    const headSha = sha('a');
    const run = createPackReviewRun({
      ...storeOptions, prNumber, headSha,
      trustedPackRoot: repoRoot, sourceRepoRoot: repoRoot,
    }).run;

    // Both paths require the normal validated authority lookup, but the
    // run-store writer already owns the shared non-reentrant directory lock.
    expect(updatePackReviewRun(run.id, { status: 'preparing' }, storeOptions).status).toBe('preparing');
    const authority = initializePackReviewAuthority({
      prNumber, headSha, tier: 'T2',
      capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION, options: config,
    });
    expect(authority.currentHeadSha).toBe(headSha);
    expect(updatePackReviewRun(run.id, { status: 'running' }, storeOptions).status).toBe('running');
    expect(readPackReviewAuthority(prNumber, config)?.transitionSeq).toBe(authority.transitionSeq);
    expect(getPackReviewRun(run.id, storeOptions)?.status).toBe('running');
  });
});

describe('Issue #2870 architect DEFER at-cap settlement', () => {
  const qualityFinding = {
    code: 'quality-sole', type: 'quality', severity: 'blocking', message: 'sole blocking quality issue',
  };
  const nonBlocking = {
    code: 'nit-1', type: 'quality', severity: 'non-blocking', message: 'minor nit',
  };
  const defaultFindings = [qualityFinding, nonBlocking];

  function atCapFixture(prNumber: number, findings: readonly unknown[] = defaultFindings, headChar = '7') {
    const storeOptions = options();
    const head = sha(headChar);
    const runId = `issue-2870-run-${prNumber}`;
    let state = initializePackReviewAuthority({
      prNumber,
      headSha: head,
      tier: 'T2',
      capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      options: storeOptions,
    });
    state = commitPackReviewTerminal({
      prNumber,
      expectedTransitionSeq: state.transitionSeq,
      terminal: {
        ...findingsTerminal(runId, head),
        findingCount: findings.length,
        findingsDigest: sha256(JSON.stringify(findings)),
        logicalRoundOrdinal: 1,
      },
      status: 'changes_requested',
      findingCount: findings.length,
      options: storeOptions,
    });
    expect(state.cycle?.state).toBe('at_cap_open_findings');
    const row = (overrides: Record<string, unknown> = {}) => ({
      event: 'merge_triage_verdict',
      finding_id: 'quality-sole',
      pr_number: prNumber,
      head_sha: head,
      verdict: 'DEFER',
      reason: 'architect_adjudication',
      actor: 'architect',
      ...overrides,
    });
    const settle = (overrides: Record<string, unknown> = {}) => settleAtCapPackReviewFindingByArchitectDefer({
      prNumber,
      expectedTransitionSeq: readPackReviewAuthority(prNumber, storeOptions)!.transitionSeq,
      reviewedHeadSha: head,
      terminalRunId: runId,
      findings,
      findingSnapshotDigest: sha256(stableJson(findings)),
      adjudication: row(),
      committedAtUtc: '2026-11-22T00:00:00.000Z',
      options: storeOptions,
      ...overrides,
    } as Parameters<typeof settleAtCapPackReviewFindingByArchitectDefer>[0]);
    return { storeOptions, head, runId, state, row, settle };
  }

  function expectRefused(prNumber: number, fixture: ReturnType<typeof atCapFixture>, action: () => unknown, code = /findings_settlement_/) {
    const seq = readPackReviewAuthority(prNumber, fixture.storeOptions)!.transitionSeq;
    expect(action).toThrow(code);
    expect(action).toThrow(PackReviewAuthorityError);
    const after = readPackReviewAuthority(prNumber, fixture.storeOptions)!;
    expect(after.transitionSeq).toBe(seq);
    expect(after.cycle?.state).toBe('at_cap_open_findings');
    expect(after.cycle?.reviewStageComplete).not.toBe(true);
  }

  it('closes the at-cap cycle for a sole blocking quality finding and keeps the terminal and cap as history', () => {
    const fixture = atCapFixture(28701);
    const before = fixture.state;
    const frozenCap = before.cycle!.frozenCap;
    const terminalBefore = { ...before.terminal! };
    const settled = fixture.settle();
    expect(settled.cycle).toMatchObject({ state: 'closed', reviewStageComplete: true, frozenCap });
    expect(settled.terminal).toMatchObject({
      reviewVerdict: 'findings',
      digest: terminalBefore.digest,
      runId: terminalBefore.runId,
    });
    expect(settled.cycle?.settlementKind).toBeUndefined();
    expect(settled.triage).toMatchObject({
      verdict: 'DEFER',
      source: 'architect',
      committedAtUtc: '2026-11-22T00:00:00.000Z',
    });
    expect(readPackReviewAuthority(28701, fixture.storeOptions)?.cycle?.state).toBe('closed');
  });

  it('binds three distinct digests, each against its own field', () => {
    const fixture = atCapFixture(28702);
    const settled = fixture.settle();
    const stableDigest = sha256(stableJson(defaultFindings));
    const jsonDigest = sha256(JSON.stringify(defaultFindings));
    expect(settled.triage?.findingSnapshotDigest).toBe(stableDigest);
    const records = listPackReviewImmutableRecords('terminal', fixture.storeOptions)
      .filter((entry) => (entry.value as { runId?: string }).runId === fixture.runId);
    expect(records).toHaveLength(1);
    const record = records[0]!;
    expect((record.value as { findingsDigest: string }).findingsDigest).toBe(jsonDigest);
    expect(settled.terminal?.digest).toBe(record.digest);
    expect(record.digest).toBe(sha256(readFileSync(record.path)));
    // The three digests are distinct values bound to distinct fields.
    expect(stableDigest).not.toBe(jsonDigest);
    expect(settled.terminal?.digest).not.toBe((record.value as { findingsDigest: string }).findingsDigest);
  });

  it('refuses a wrong pr_number, wrong head_sha, or finding_id that differs from the code', () => {
    const f1 = atCapFixture(28703);
    expectRefused(28703, f1, () => f1.settle({ adjudication: f1.row({ pr_number: 99999 }) }));
    const f2 = atCapFixture(28704);
    expectRefused(28704, f2, () => f2.settle({ adjudication: f2.row({ head_sha: sha('9') }) }));
    const f3 = atCapFixture(28705);
    expectRefused(28705, f3, () => f3.settle({ adjudication: f3.row({ finding_id: 'other-code' }) }));
  });

  it('refuses rows whose reason is not architect_adjudication or verdict is not DEFER', () => {
    const f1 = atCapFixture(28706);
    expectRefused(28706, f1, () => f1.settle({ adjudication: f1.row({ reason: 'marker_match' }) }));
    const f2 = atCapFixture(28707);
    expectRefused(28707, f2, () => f2.settle({ adjudication: f2.row({ verdict: 'BLOCK' }) }));
  });

  it('refuses two distinct blocking codes and non-quality sole blocking findings', () => {
    const two = [qualityFinding, { ...qualityFinding, code: 'quality-second' }];
    const f1 = atCapFixture(28708, two);
    expectRefused(28708, f1, () => f1.settle());
    expect(soleBlockingQualityFindingCode(two)).toBeUndefined();
    for (const [index, type] of ['scope', 'security'].entries()) {
      const findings = [{ ...qualityFinding, type }, nonBlocking];
      const pr = 28709 + index;
      const f = atCapFixture(pr, findings);
      expectRefused(pr, f, () => f.settle());
      expect(soleBlockingQualityFindingCode(findings)).toBeUndefined();
    }
    expect(soleBlockingQualityFindingCode(defaultFindings)).toBe('quality-sole');
    expect(soleBlockingQualityFindingCode([nonBlocking])).toBeUndefined();
  });

  it('refuses findings that do not match the immutable terminal or a wrong snapshot digest', () => {
    const f1 = atCapFixture(28711);
    const tampered = [{ ...qualityFinding, message: 'different message' }, nonBlocking];
    expectRefused(28711, f1, () => f1.settle({
      findings: tampered,
      findingSnapshotDigest: sha256(stableJson(tampered)),
    }));
    const f2 = atCapFixture(28712);
    expectRefused(28712, f2, () => f2.settle({ findingSnapshotDigest: '0'.repeat(64) }));
  });

  it('refuses when the authority current head moved to another head', () => {
    const f = atCapFixture(28713);
    const moved = observePackReviewHead({
      prNumber: 28713,
      expectedTransitionSeq: f.state.transitionSeq,
      headSha: sha('8'),
      options: f.storeOptions,
    });
    expect(moved.cycle?.state).toBe('at_cap_continuation_required');
    expect(() => f.settle()).toThrow(PackReviewAuthorityError);
    expect(readPackReviewAuthority(28713, f.storeOptions)?.cycle?.state).toBe('at_cap_continuation_required');
    expect(readPackReviewAuthority(28713, f.storeOptions)?.cycle?.reviewStageComplete).not.toBe(true);
  });

  it('bare commitPackReviewTriage architect DEFER does not close the at-cap logical cycle', () => {
    const f = atCapFixture(28714);
    const state = commitPackReviewTriage({
      prNumber: 28714,
      expectedTransitionSeq: f.state.transitionSeq,
      triage: {
        verdict: 'DEFER',
        source: 'architect',
        findingSnapshotDigest: sha256(stableJson(defaultFindings)),
        committedAtUtc: '2026-11-22T00:00:00.000Z',
      },
      options: f.storeOptions,
    });
    expect(state.cycle?.state).toBe('at_cap_open_findings');
    expect(state.cycle?.reviewStageComplete).not.toBe(true);
  });
});

describe('class B architect DEFER reuse — delta state authority', () => {
  const projectId = 'orchestrator-pack';
  const repository = 'chetwerikoff/orchestrator-pack';
  const prNumber = 2973;
  const h1 = sha('7');
  const h2 = sha('8');
  const quality = { code: 'class-b-quality', type: 'quality', severity: 'blocking', title: 'synthetic quality finding' };
  const journal = { state: 'persisted' as const, recordedAtUtc: '2026-08-05T00:00:00.000Z',
    reason: 'fixture', idempotencyKey: 'verdict-fixture', attempts: 1 };
  function fixture(carried = quality) {
    const config = options();
    const storeOptions = { ...config, projectId };
    const issueDigest = computeBoundIssueSnapshotHash('## Acceptance criteria\n- synthetic');
    const round = { ...aggregateTestRound('complete_findings'), tier: 'T2' as const,
      accountingVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      boundIssueSnapshotDigest: issueDigest,
      sourceSlots: aggregateTestRound('complete_findings').sourceSlots.map((slot, index) => index === 0
        ? { ...slot, payload: { verdict: 'findings' as const, findingCount: 1, findings: [quality] } }
        : slot) };
    const planned = { ...round, settledSourceCount: undefined,
      sourceSlots: round.sourceSlots.map(slot => ({ slotId: slot.slotId, ordinal: slot.ordinal, lifecycle: 'planned' as const })) };
    const initial = initializePackReviewAuthority({
      prNumber, headSha: h1, tier: 'T2', capMapVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      options: config,
    });
    const common = { ...storeOptions, prNumber, sourceRepoRoot: repoRoot, trustedPackRoot: repoRoot,
      canonicalRepository: repository, resolvedReviewer: 'gpt' as const,
      reviewCycleId: initial.cycle!.cycleId, accountingVersion: PACK_REVIEW_LOGICAL_CAP_MAP_VERSION,
      boundIssueSnapshotDigest: issueDigest };
    const original = createPackReviewRun({ ...common, headSha: h1, reviewRound: planned,
      logicalRoundOrdinal: 1, logicalRoundCap: 1 }).run;
    const originalFindings = [{ ...carried, sourceSlotId: 'source-01' }];
    const originalRound = { ...round, sourceSlots: round.sourceSlots.map((slot, index) => index === 0
      ? { ...slot, payload: { verdict: 'findings' as const, findingCount: 1, findings: [carried] } }
      : slot) };
    setPackReviewRunTerminal(original.id, 'changes_requested', {
      reviewRound: originalRound, findings: originalFindings, findingCount: 1, reviewVerdict: 'findings',
      journalOutcome: { ...journal, idempotencyKey: 'verdict:' + original.id + ':' + h1 },
    }, storeOptions);
    const capped = commitPackReviewTerminal({
      prNumber, expectedTransitionSeq: initial.transitionSeq, status: 'changes_requested', findingCount: 1,
      terminal: { ...findingsTerminal(original.id, h1), findingsDigest: sha256(JSON.stringify(originalFindings)),
        logicalRoundOrdinal: 1, automaticBudgetDisposition: 'consume' },
      options: config,
    });
    const moved = observePackReviewHead({ prNumber, expectedTransitionSeq: capped.transitionSeq, headSha: h2, options: config });
    const sourceSlotIds = round.sourceSlots.map(slot => slot.slotId);
    const delta = createPackReviewRun({
      ...common, headSha: h2, reviewRound: planned, automaticBudgetDisposition: 'non_consuming_explicit',
      surface: 'pack-review-runner', startReason: 'final-cap-delta',
      allowRunnerFinalCapDeltaStart: true,
      finalCapDelta: {
        originalRunId: original.id, originalCycleId: initial.cycle!.cycleId,
        repository, prNumber, selectedBaseRef: 'origin/main', fromSha: h1, toSha: h2, reviewer: 'gpt',
        sourceSlotIds, issueDigest, priorFindings: originalFindings,
        contextDigest: sha256(stableJson({
          originalRunId: original.id, cycleId: initial.cycle!.cycleId, repository, prNumber,
          selectedBaseRef: 'origin/main', fromSha: h1, toSha: h2, reviewer: 'gpt',
          sourceSlotIds, issueDigest, unresolved: originalFindings,
        })),
      },
    }).run;
    const deltaFindings = [{ ...quality, sourceSlotId: 'source-01' }];
    setPackReviewRunTerminal(delta.id, 'changes_requested', {
      reviewRound: round, findings: deltaFindings, findingCount: 1, reviewVerdict: 'findings',
      journalOutcome: { ...journal, idempotencyKey: 'verdict:' + delta.id + ':' + h2 },
      deliveryOutcomes: { githubComment: { state: 'succeeded', recordedAtUtc: journal.recordedAtUtc,
        reason: 'comment_posted', idempotencyKey: 'github-comment:' + delta.id + ':' + h2 } },
    }, storeOptions);
    const findings = [...originalFindings, ...deltaFindings];
    const row = { pr_number: prNumber, head_sha: h2, finding_id: quality.code,
      verdict: 'DEFER', reason: 'architect_adjudication' };
    const args = {
      prNumber, expectedTransitionSeq: moved.transitionSeq, terminalRunId: original.id, deltaRunId: delta.id,
      deltaHeadSha: h2, projectId, repository, findings, findingSnapshotDigest: sha256(stableJson(findings)),
      adjudication: row, committedAtUtc: journal.recordedAtUtc, options: config,
    };
    return { config, storeOptions, moved, delta, capped, deltaFindings, args };
  }

  it('settles only the exact persisted delta, preserving H1 terminal and raw findings', () => {
    const f = fixture();
    const rawBefore = getPackReviewRun(f.delta.id, f.storeOptions);
    const recordsBefore = listPackReviewImmutableRecords('terminal', f.config);
    const settled = settleAtCapPackReviewDeltaFindingByArchitectDefer(f.args);
    expect(settled.cycle).toMatchObject({ state: 'closed', reviewStageComplete: true, consumedRoundOrdinals: [1] });
    expect(settled.terminal).toEqual(f.capped.terminal);
    expect(settled.triage).toMatchObject({ verdict: 'DEFER', source: 'architect',
      findingSnapshotDigest: f.args.findingSnapshotDigest });
    expect(getPackReviewRun(f.delta.id, f.storeOptions)).toEqual(rawBefore);
    expect(listPackReviewImmutableRecords('terminal', f.config)).toEqual(recordsBefore);
  });

  it.each(['wrong-run', 'wrong-head', 'wrong-pr', 'wrong-finding', 'wrong-digest', 'omit-carried',
    'not-authoritative', 'block'] as const)('refuses %s without closing or mutating H1', variant => {
    const f = fixture();
    const args = { ...f.args };
    switch (variant) {
      case 'wrong-run': args.deltaRunId = 'prr-other'; break;
      case 'wrong-head': args.deltaHeadSha = sha('9'); break;
      case 'wrong-pr': args.adjudication = { ...args.adjudication, pr_number: 99 }; break;
      case 'wrong-finding': args.adjudication = { ...args.adjudication, finding_id: 'other' }; break;
      case 'wrong-digest': args.findingSnapshotDigest = '0'.repeat(64); break;
      case 'omit-carried':
        args.findings = f.deltaFindings;
        args.findingSnapshotDigest = sha256(stableJson(args.findings));
        break;
      case 'not-authoritative': args.adjudication = { ...args.adjudication, reason: 'issue_comment' }; break;
      case 'block': args.adjudication = { ...args.adjudication, verdict: 'BLOCK' }; break;
    }
    expect(() => settleAtCapPackReviewDeltaFindingByArchitectDefer(args)).toThrow(PackReviewAuthorityError);
    expect(readPackReviewAuthority(prNumber, f.config)).toEqual(f.moved);
  });

  it('cannot drop a different carried blocking quality code', () => {
    const f = fixture({ ...quality, code: 'other-carried-blocker' });
    expect(() => settleAtCapPackReviewDeltaFindingByArchitectDefer(f.args)).toThrow(PackReviewAuthorityError);
    expect(readPackReviewAuthority(prNumber, f.config)).toEqual(f.moved);
  });
});
