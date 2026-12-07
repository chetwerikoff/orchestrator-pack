// @vitest-ci-lane light
// @vitest-pre-topology-seconds 120
import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, relative } from 'node:path';
import { TURN_STATES } from '../chatgpt-browser-turn/contracts.ts';
import type { ProbeStatus } from '../browser-gpt-page-probe.ts';
import { classifyArgv } from './gh-inventory-match.mjs';
import {
  MANAGER_NEXT_ACTION_KINDS,
  managerNextAction,
  evaluateManagerBoundary,
  managerExternalPauseResult,
  validateManagerResult,
} from './manager-boundary-result.ts';
import {
  EXECUTE_ISSUE_PROBE_CLASSIFICATION,
  EXECUTE_ISSUE_TURN_CLASSIFICATION,
  PACK_GPT_REVIEW_RESULT_SCHEMA,
  classifyExecuteIssueManagerRecord,
  isExecuteIssueReadOnlyArgv,
  type ExecuteIssueManagerBoundaryContext,
} from './execute-issue-manager-boundary.ts';
import { runExecuteIssueManagerBoundaryCli } from '../execute-issue-manager-boundary.ts';
import { classifyBrowserGptPageTurnStatus, freshObservationRecoveryAction, originalInvocationHarvestArgv, renderObservationHarvest } from '../chatgpt-browser-turn/state-light-turn-base.ts';
import { configuredProfileKey } from '../chatgpt-browser-turn/storage-common.ts';
import {
  COMPLETION_MODE, HANDOFF_SCHEMA, RECEIPT_LOCATOR_SCHEMA, TERMINAL_SCHEMA,
  invocationReceiptLocatorPath, readInvocationReceiptLocator, runWait,
} from '../flow-manager-long-running-child.ts';

const context: ExecuteIssueManagerBoundaryContext = {
  repository: 'chetwerikoff/orchestrator-pack', issueNumber: 2081, sourceRevision: 'r03', phase: 'smoke',
  productionArgv: ['node', 'scripts/execute-issue-manager-boundary.ts', 'classify'],
  cdp: 'http://127.0.0.1:9222', conversationUrl: 'https://chatgpt.com/c/owned-2081', prNumber: 2083,
  headSha: 'a'.repeat(40),
};
const reviewContext: ExecuteIssueManagerBoundaryContext = {
  ...context, phase: 'review',
  productionArgv: ['node', '--experimental-strip-types', 'scripts/pack-gpt-review.ts', '--pr-number', '2083'],
};
function turn(state: string, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { schema: 'turn-result/v1', state, scope: 'invocation', cause: state, invocation_id: 'invocation-2081', configured_profile_key: 'profile-2081', conversation_id: 'owned-2081', ...overrides };
}
function probe(status: ProbeStatus, overrides: Record<string, unknown> = {}): Record<string, unknown> {
  return { schema: 'browser-gpt-page-probe/v1', operation: 'inspect', status, diagnostic_only: true, workflow_authority: 'none', target_id: 'target-2081', ...overrides };
}
function smoke(
  result: 'PASS' | 'FAIL' | 'BLOCKED',
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  const scenarioCauseFamily = typeof overrides.causeFamily === 'string'
    && ['scenario_precondition_unavailable', 'scenario_assertion_failed', 'scenario_evidence_missing'].includes(overrides.causeFamily)
    ? overrides.causeFamily
    : undefined;
  return {
    schema: 'pack-worker-smoke-report/v1',
    producer: 'orchestrator-pack/worker-smoke-run/v1',
    result,
    issueNumber: context.issueNumber,
    prNumber: context.prNumber,
    headSha: context.headSha,
    trackedFilesUnmodified: result === 'PASS',
    scenarios: [{
      action: 'exercise smoke fixture',
      expected: 'fixture expectation',
      observed: 'fixture observation',
      outcome: result === 'PASS' ? 'pass' : result === 'FAIL' ? 'fail' : 'blocked',
      ...(scenarioCauseFamily ? { causeFamily: scenarioCauseFamily } : {}),
    }],
    ...overrides,
  };
}

/** #2772: a non-identity-bound generating pause names the next read-only step but emits no argv or wake. */
function expectGeneratingPause(evaluated: ReturnType<typeof classifyExecuteIssueManagerRecord>) {
  expect(evaluated).toMatchObject({ exitCode: 4, result: { ok: false, cause: 'external:content_authority_conflict', nextAction: null } });
  if (evaluated.result.ok !== false || !('pause' in evaluated.result)) throw new Error('expected generating pause');
  expect(evaluated.result.pause.remedy).toContain('next existing coordinator/watcher wake');
  expect(evaluated.result.pause.remedy).toContain('exact-original read-only inspect');
  expect(evaluated.result.pause).not.toHaveProperty('wake_owner');
  expect(JSON.stringify(evaluated.result)).not.toMatch(/scripts\/gh|--new-chat|self_recommendation/u);
}

function actionOf(evaluated: ReturnType<typeof classifyExecuteIssueManagerRecord>) {
  return evaluated.result.ok === false && 'nextAction' in evaluated.result ? evaluated.result.nextAction : null;
}
function expectReadOnly(evaluated: ReturnType<typeof classifyExecuteIssueManagerRecord>) {
  const action = actionOf(evaluated);
  if (!action || !('argv' in action)) throw new Error('expected executable read-only action');
  expect(isExecuteIssueReadOnlyArgv(action.argv)).toBe(true);
  return action;
}

describe('execute-Issue manager boundary', () => {
  it('covers every TURN_STATES and ProbeStatus entry', () => {
    expect(Object.keys(EXECUTE_ISSUE_TURN_CLASSIFICATION).sort()).toEqual([...TURN_STATES].sort());
    expect(Object.keys(EXECUTE_ISSUE_PROBE_CLASSIFICATION).sort()).toEqual([
      'ok', 'not_found', 'ambiguous', 'stale_node', 'unsafe_output', 'surface_unknown', 'unavailable',
      'export_failed', 'cleanup_failed', 'input_invalid',
    ].sort());
  });

  it('keeps execute next actions closed and read-only', () => {
    expect(MANAGER_NEXT_ACTION_KINDS.filter((kind) => kind.startsWith('execute-'))).toEqual([
      'execute-observe-owned-turn', 'execute-github-first-read-only', 'execute-review-runner-read-only',
      'execute-harvest-owned-turn',
    ]);
    expect(validateManagerResult({
      ok: false, cause: 'invalid', nextAction: {
        schema: 'manager-next-action/v1', kind: 'execute-send-replacement', binding: {
          repository: context.repository, issueNumber: context.issueNumber, sourceRevision: context.sourceRevision, stage: 'execute:implementation',
        }, argv: ['send'],
      },
    })).toContain('nextAction.kind is outside the closed manager kind set');
  });

  it('projects successful and recoverable turn results', () => {
    expect(classifyExecuteIssueManagerRecord(turn('ok'), context)).toMatchObject({ exitCode: 0, result: { ok: true, nextAction: null } });
    const evaluated = classifyExecuteIssueManagerRecord(turn('observation_uncertain'), context);
    expect(evaluated.exitCode).toBe(3);
    expect(expectReadOnly(evaluated).kind).toBe('execute-observe-owned-turn');
    expect(expectReadOnly(classifyExecuteIssueManagerRecord(turn('orphaned_fresh_turn', { conversation_id: undefined }), { ...context, targetId: undefined, conversationUrl: undefined })).kind).toBe('execute-observe-owned-turn');
  });

  it('pauses when recoverable observation has no retained CDP surface', () => {
    const evaluated = classifyExecuteIssueManagerRecord(
      turn('observation_uncertain'),
      { ...context, cdp: undefined },
    );
    expect(evaluated.exitCode).toBe(4);
    expect(evaluated.result).toMatchObject({
      cause: 'external:chrome_not_running',
      pause: { resume_when: { coordinator: true } },
      nextAction: null,
    });
  });

  it('projects typed external pauses and retains producer evidence', () => {
    const turnPause = classifyExecuteIssueManagerRecord(turn('chrome_not_running', { scope: 'machine' }), context);
    expect(turnPause.exitCode).toBe(4);
    expect(turnPause.result).toMatchObject({ cause: 'external:chrome_not_running', pause: { resume_when: { coordinator: true } }, nextAction: null });
    const envelope = probe('ambiguous', { reason: 'owned marker conflict', evidence_token: 'evidence-2081' });
    const probePause = classifyExecuteIssueManagerRecord(envelope, context);
    expect(probePause.exitCode).toBe(4);
    expect(probePause.result).toMatchObject({ cause: 'external:content_authority_conflict' });
    if (probePause.result.ok !== false || !('pause' in probePause.result)) throw new Error('expected pause');
    expect(JSON.parse(probePause.result.pause.evidence)).toEqual(envelope);
  });

  it('uses GitHub-first reconciliation for the supported conversation causes', () => {
    for (const cause of [
      'message_delivery_timed_out',
      'product_network_error',
      'message_stream_error',
      'stream_recovery_polling_timed_out',
      'product_error_banner',
    ]) {
      const evaluated = classifyExecuteIssueManagerRecord(turn('recovery_required', { scope: 'conversation', cause }), context);
      expect(evaluated.exitCode).toBe(3);
      const action = expectReadOnly(evaluated);
      expect(action.kind).toBe('execute-github-first-read-only');
      expect(action.argv).toEqual(['scripts/gh', 'issue', 'view', '2081', '--json', 'state,title,body,closedAt']);
    }
  });

  it('#2772 AC6: a fixer-bound PR emits the inventory-accepted PR read; other phases keep the Issue read', () => {
    const cause = 'product_network_error';
    const fixer = classifyExecuteIssueManagerRecord(turn('recovery_required', { scope: 'conversation', cause }), { ...context, phase: 'fixer' });
    const action = expectReadOnly(fixer);
    expect(action.argv).toEqual(['scripts/gh', 'pr', 'view', '2083', '--json', 'number,state,headRefOid,headRefName,headRepository']);
    expect(classifyArgv(action.argv.slice(1)).route).not.toBeNull();
    for (const prNumber of [undefined, 0, -1, 1.5]) {
      const unbound = expectReadOnly(classifyExecuteIssueManagerRecord(
        turn('recovery_required', { scope: 'conversation', cause }), { ...context, phase: 'fixer', prNumber }));
      expect(unbound.argv).toEqual(['scripts/gh', 'issue', 'view', '2081', '--json', 'state,title,body,closedAt']);
    }
    const smokeIssue = expectReadOnly(classifyExecuteIssueManagerRecord(turn('recovery_required', { scope: 'conversation', cause }), context));
    expect(classifyArgv(smokeIssue.argv.slice(1)).route).not.toBeNull();
  });

  it('#2772 AC7: no generating row repeats the just-executed argv, and stopped rows still reach GitHub first', () => {
    const executed = ['node', '--experimental-strip-types', 'scripts/browser-gpt-page-probe.ts', 'inspect', '--cdp', context.cdp!];
    const generating = probe('ok', { execution_recovery_inspect: { cause: null, generation_in_progress: true } });
    const paused = classifyExecuteIssueManagerRecord(generating, { ...context, productionArgv: executed });
    expectGeneratingPause(paused);
    expect(JSON.stringify(paused.result)).not.toContain(JSON.stringify(executed));
    const stopped = classifyExecuteIssueManagerRecord(probe('ok', {
      execution_recovery_inspect: { cause: 'message_stream_error', generation_in_progress: false },
    }), { ...context, productionArgv: executed });
    expect(expectReadOnly(stopped).kind).toBe('execute-github-first-read-only');
  });

  it('keeps probe observation read-only until stopped recovery is proven', () => {
    expect(expectReadOnly(classifyExecuteIssueManagerRecord(probe('not_found'), context)).kind).toBe('execute-observe-owned-turn');
    // #2772 AC7: a still-generating non-identity-bound inspect pauses with no immediate argv.
    expectGeneratingPause(classifyExecuteIssueManagerRecord(probe('ok', { execution_recovery_inspect: { cause: null, generation_in_progress: true } }), context));
    for (const cause of ['product_network_error', 'message_stream_error', 'stream_recovery_polling_timed_out']) {
      expect(expectReadOnly(classifyExecuteIssueManagerRecord(probe('ok', { execution_recovery_inspect: { cause, generation_in_progress: false } }), context)).kind).toBe('execute-github-first-read-only');
    }
    expect(classifyExecuteIssueManagerRecord(probe('ok', { execution_recovery_inspect: { reason: 'ambiguous_marker' } }), context)).toMatchObject({ exitCode: 4, result: { cause: 'external:content_authority_conflict' } });
    const unsafe = classifyExecuteIssueManagerRecord(probe('unsafe_output', { reason: 'unsafe-evidence-2081' }), context);
    expect(unsafe.exitCode).toBe(5);
    expect(JSON.stringify(unsafe.result)).toContain('unsafe-evidence-2081');
  });

  describe('Issue #2571: a generating identity-bound inspect has a nonterminal handoff', () => {
    const inspectArgv = [
      'node', '--experimental-strip-types', 'scripts/browser-gpt-page-probe.ts', 'inspect',
      '--cdp', context.cdp!, '--target-id', 'target-2081',
      '--profile', '/operator/profile', '--invocation-id', 'invocation-2571',
    ];
    const bound: ExecuteIssueManagerBoundaryContext = {
      ...context, issueNumber: 2571, sourceRevision: 'r02', phase: 'implementation',
      targetId: 'target-2081', conversationUrl: undefined,
      profile: '/operator/profile', invocationId: 'invocation-2571',
      productionArgv: inspectArgv,
    };
    const recovery = {
      cause: null, owned_user_turn_key: 'owned-user-2571',
      candidate_assistant_turn_key: null, retry_control_present: false,
      generation_in_progress: true,
    };
    const generating = probe('ok', {
      identity_bound: true, observation_phase: 'sent_unharvested',
      execution_recovery_inspect: recovery,
      snapshot: { page_url: 'https://chatgpt.com/c/owned-2081', generation_in_progress: true },
    });

    it('projects an evidence-preserving coordinator pause for exact repeated inspect argv, including the CLI', () => {
      const evaluation = classifyExecuteIssueManagerRecord(generating, bound);
      expect(evaluation).toMatchObject({
        exitCode: 4,
        result: {
          ok: false, cause: 'external:content_authority_conflict',
          nextAction: { kind: 'execute-observe-owned-turn', argv: inspectArgv },
          pause: { resume_when: { coordinator: true }, wake_owner: 'orchestrator_watcher' },
        },
      });
      if (evaluation.result.ok !== false || !('pause' in evaluation.result)) throw new Error('expected external pause');
      expect(JSON.parse(evaluation.result.pause.evidence)).toEqual(generating);
      expect(evaluation.result.pause.remedy).toContain('1_800_000 ms');
      expect(evaluation.result.pause.remedy).toContain('existing coordinator wake');
      expect(evaluation.result.pause.remedy).toContain('orchestrator watcher');
      expect(evaluation.result.nextAction?.argv).toEqual(inspectArgv);
      expect(evaluation.result.pause.remedy).toContain('attributable settlement');
      expect(JSON.stringify(evaluation.result)).not.toContain('--new-chat');
      expect(JSON.stringify(evaluation.result)).not.toContain('self_recommendation');

      const stdout: string[] = [];
      const stderr: string[] = [];
      const exitCode = runExecuteIssueManagerBoundaryCli([
        'classify', '--record', '/fixture/owned-generating.json', '--repo', bound.repository,
        '--issue-number', String(bound.issueNumber), '--source-revision', bound.sourceRevision,
        '--phase', bound.phase, '--production-argv-json', JSON.stringify(inspectArgv),
        '--cdp', bound.cdp!, '--target-id', bound.targetId!,
        '--profile', bound.profile!, '--invocation-id', bound.invocationId!,
      ], {
        readFile: () => JSON.stringify(generating),
        stdout: { write: (chunk) => stdout.push(chunk) },
        stderr: { write: (chunk) => stderr.push(chunk) },
        currentArgv: ['node', 'scripts/execute-issue-manager-boundary.ts', 'classify'],
      });
      expect(exitCode).toBe(4);
      expect(stderr).toEqual([]);
      expect(stdout).toHaveLength(1);
      expect(JSON.parse(stdout[0]!)).toMatchObject({
        cause: 'external:content_authority_conflict',
        nextAction: { kind: 'execute-observe-owned-turn', argv: inspectArgv },
        pause: { resume_when: { coordinator: true }, wake_owner: 'orchestrator_watcher' },
      });
    });

    it('leaves stopped product errors, stopped non-errors, unknown, and ambiguous markers on their old routes', () => {
      const stoppedError = probe('ok', {
        identity_bound: true,
        execution_recovery_inspect: { ...recovery, cause: 'message_stream_error', generation_in_progress: false },
      });
      const product = classifyExecuteIssueManagerRecord(stoppedError, bound);
      expect(product.exitCode).toBe(3);
      expect(expectReadOnly(product).kind).toBe('execute-github-first-read-only');

      for (const generation of [false, 'unknown'] as const) {
        const envelope = probe('ok', {
          identity_bound: true,
          execution_recovery_inspect: { ...recovery, generation_in_progress: generation },
        });
        expect(classifyExecuteIssueManagerRecord(envelope, bound)).toMatchObject({
          exitCode: 5, result: { cause: 'self_recommendation', nextAction: { kind: 'fresh-execution-invocation', resend_allowed: false } },
        });
        const distinctClassifierArgv = { ...bound, productionArgv: ['node', 'scripts/execute-issue-manager-boundary.ts', 'classify'] };
        const recovered = classifyExecuteIssueManagerRecord(envelope, distinctClassifierArgv);
        expect(recovered.exitCode).toBe(3);
        expect(expectReadOnly(recovered).argv).toEqual(inspectArgv);
      }

      const ambiguous = classifyExecuteIssueManagerRecord(probe('ok', {
        ...generating,
        execution_recovery_inspect: { ...recovery, reason: 'ambiguous_marker' },
      }), bound);
      expect(ambiguous).toMatchObject({
        exitCode: 4, result: { cause: 'external:content_authority_conflict', nextAction: null },
      });
      if (ambiguous.result.ok !== false || !('pause' in ambiguous.result)) throw new Error('expected ambiguous-marker pause');
      expect(ambiguous.result.pause.remedy).toContain('ambiguous owned-marker');
    });

    it('does not grant the generation pause to unbound, missing-target, or contradictory producer identity', () => {
      for (const unbound of [
        { ...generating, identity_bound: false },
        { ...generating, identity_bound: undefined },
        { ...generating, target_id: 'sibling-target' },
        { ...generating, profile: '/foreign/profile' },
        { ...generating, invocation_id: 'foreign-invocation' },
      ]) {
        // #2772: never the just-executed inspect again (formerly a rejected self_recommendation).
        expectGeneratingPause(classifyExecuteIssueManagerRecord(unbound, bound));
      }
      for (const unretained of [
        { ...bound, profile: undefined },
        { ...bound, invocationId: undefined },
        { ...bound, targetId: undefined, conversationUrl: undefined },
      ]) {
        // No watcher-wake special case and no immediate argv for an unretained identity.
        expectGeneratingPause(classifyExecuteIssueManagerRecord(generating, unretained));
      }
    });

    it('does not attribute sibling page generation or an uncommitted harvest, but accepts an exact-owned completed harvest', () => {
      const unrelatedGenerator = probe('ok', {
        ...generating,
        execution_recovery_inspect: {
          ...recovery, owned_user_turn_key: null, candidate_assistant_turn_key: 'sibling-answer',
        },
      });
      const paused = classifyExecuteIssueManagerRecord(unrelatedGenerator, bound);
      expect(paused).toMatchObject({
        exitCode: 4,
        result: { ok: false, cause: 'external:content_authority_conflict', nextAction: null },
      });
      if (paused.result.ok !== false || !('pause' in paused.result)) throw new Error('expected uncertainty pause');
      expect(JSON.parse(paused.result.pause.evidence)).toEqual(unrelatedGenerator);
      expect(paused.result.pause.remedy).toContain('does not prove the incumbent');

      // A later snapshot is not an authorized re-inspect from the pause.
      const stoppedNonError = probe('ok', {
        identity_bound: true,
        execution_recovery_inspect: { ...recovery, generation_in_progress: false },
      });
      expect(classifyExecuteIssueManagerRecord(stoppedNonError, bound)).toMatchObject({
        exitCode: 5, result: { cause: 'self_recommendation', nextAction: { kind: 'fresh-execution-invocation', resend_allowed: false } },
      });

      // The existing harvest producer, not this classifier, proves exact ownership.
      // Fixtures do not establish a real Chrome settlement, receipt, or coordinator wake.
      const harvested = probe('ok', {
        operation: 'harvest', diagnostic_only: false, harvested: true, classifier: 'completed',
        observation_phase: 'harvested',
        node: { role: 'assistant', ordinal: 1, message_id: 'owned-assistant-2571' },
        output: '/tmp/owned-2571.txt', byte_length: 5, sha256: 'a'.repeat(64),
      });
      for (const unattributable of [
        { ...harvested, harvested: false, observation_phase: 'sent_unharvested' },
        { ...harvested, node: { role: 'user', message_id: 'sibling-user' } },
      ]) {
        const outcome = classifyExecuteIssueManagerRecord(unattributable, bound);
        expect(outcome.exitCode).not.toBe(0);
        expect(outcome.result).not.toMatchObject({ cause: 'execute_probe_observation_completed' });
      }
      expect(classifyExecuteIssueManagerRecord(harvested, bound)).toMatchObject({
        exitCode: 0, result: { ok: true, cause: 'execute_probe_observation_completed', nextAction: null },
      });
    });
  });

  it('Issue #2495: bound vanished inspect selects only the existing GitHub-first read', () => {
    // The actual error envelope does not echo target, profile, invocation or identity_bound.
    const missing = {
      schema: 'browser-gpt-page-probe/v1', operation: 'inspect',
      status: 'not_found', reason: 'target_not_found',
      diagnostic_only: true, workflow_authority: 'none',
    };
    const bound = { ...context, profile: 'owned-profile', invocationId: 'owned-invocation' };
    for (const identity of [
      { ...bound, targetId: 'owned-target', conversationUrl: undefined },
      { ...bound, targetId: undefined, conversationUrl: 'https://chatgpt.com/c/owned-2081' },
    ]) {
      const evaluated = classifyExecuteIssueManagerRecord(missing, identity);
      expect(evaluated.exitCode).toBe(3);
      const action = expectReadOnly(evaluated);
      expect(action.kind).toBe('execute-github-first-read-only');
      expect(action.argv).toEqual([
        'scripts/gh', 'issue', 'view', '2081', '--json', 'state,title,body,closedAt',
      ]);
    }
    const negatives: Array<[Record<string, unknown>, ExecuteIssueManagerBoundaryContext]> = [
      [missing, context],
      [missing, { ...bound, profile: undefined }],
      [missing, { ...bound, profile: ' ' }],
      [missing, { ...bound, invocationId: undefined }],
      [missing, { ...bound, invocationId: ' ' }],
      [missing, { ...bound, targetId: undefined, conversationUrl: undefined }],
      [missing, { ...bound, targetId: ' ', conversationUrl: ' ' }],
      [{ ...missing, operation: 'export' }, bound],
      [{ ...missing, operation: 'list' }, bound],
      [{ ...missing, reason: 'other_missing_reason' }, bound],
      [{ ...missing, identity_bound: false }, bound],
      [{ ...missing, profile: 'foreign-profile' }, bound],
      [{ ...missing, invocation_id: 'foreign-invocation' }, bound],
      [{ ...missing, target_id: 'foreign-target' }, { ...bound, targetId: 'owned-target' }],
      [{ ...missing, conversation_url: 'https://chatgpt.com/c/foreign' }, bound],
      // A producer-only target locator cannot replace missing trusted manager identity.
      [{ ...missing, target_id: 'producer-target' }, context],
    ];
    for (const [envelope, identity] of negatives) {
      expect(actionOf(classifyExecuteIssueManagerRecord(envelope, identity))?.kind)
        .not.toBe('execute-github-first-read-only');
    }
    for (const status of ['stale_node', 'surface_unknown', 'unavailable', 'ambiguous'] as const) {
      expect(actionOf(classifyExecuteIssueManagerRecord(
        { ...missing, status }, bound,
      ))?.kind).not.toBe('execute-github-first-read-only');
    }
  });

  it('projects review runner success, read-only pass-through, and external failure', () => {
    expect(classifyExecuteIssueManagerRecord({ ok: true, created: true, publicationVerified: true, headSha: context.headSha, publicationHeadSha: context.headSha, prNumber: 2083 }, reviewContext)).toMatchObject({ exitCode: 0 });
    const action = managerNextAction({ kind: 'execute-review-runner-read-only', binding: { ...context, stage: 'execute:review' }, argv: ['scripts/gh', 'pr', 'view', '2083', '--json', 'state'] });
    expect(classifyExecuteIssueManagerRecord({ ok: false, nextAction: action }, reviewContext)).toMatchObject({ exitCode: 3, result: { nextAction: action } });
    const send = classifyExecuteIssueManagerRecord({ ok: false, nextAction: { schema: 'manager-next-action/v1', kind: 'execute-send-replacement', binding: { ...context, stage: 'execute:review' }, argv: ['node', 'scripts/chatgpt-browser-turn.ts', '--new-chat'] } }, reviewContext);
    expect(expectReadOnly(send).kind).toBe('execute-review-runner-read-only');
    expect(classifyExecuteIssueManagerRecord({ ok: false, outcome: 'review_target_unavailable', reason: 'GitHub HTTP 503', prNumber: 2083 }, reviewContext)).toMatchObject({ exitCode: 4, result: { cause: 'external:github_unavailable' } });
  });

  it('projects worker-smoke through the four manager outcomes without prose inference', () => {
    expect(classifyExecuteIssueManagerRecord(smoke('PASS'), context)).toMatchObject({
      exitCode: 0,
      result: { ok: true, verdict: 'PASS', cause: 'execute_worker_smoke_pass', nextAction: null },
    });
    expect(classifyExecuteIssueManagerRecord(smoke('PASS', {
      scenarios: [{
        action: 'exercise smoke fixture',
        expected: 'fixture expectation',
        observed: 'blocked despite PASS',
        outcome: 'blocked',
      }],
    }), context)).toMatchObject({
      exitCode: 5,
      result: { ok: false, cause: 'producer_contract_defect', nextAction: { kind: 'fresh-execution-invocation', resend_allowed: false } },
    });
    expect(classifyExecuteIssueManagerRecord(smoke('PASS', {
      terminalCleanup: 'closed_owned_handle',
      terminalHandle: 'legacy-smoke-terminal',
      orcaExecutable: 'legacy-runtime-adapter',
    }), context)).toMatchObject({
      exitCode: 0,
      result: { ok: true, verdict: 'PASS', cause: 'execute_worker_smoke_pass', nextAction: null },
    });

    const assertionFailure = smoke('FAIL', {
      causeFamily: 'scenario_assertion_failed',
      nonPassCause: 'executed_scenario_failure',
      scenarios: [{
        action: 'assert behavior',
        expected: 'expected behavior',
        observed: 'actual mismatch',
        outcome: 'fail',
        causeFamily: 'scenario_assertion_failed',
      }],
    });
    expect(classifyExecuteIssueManagerRecord(assertionFailure, context)).toMatchObject({
      exitCode: 0,
      result: { ok: true, verdict: 'FAIL', cause: 'execute_worker_smoke_assertion_failed', nextAction: null },
    });

    expect(classifyExecuteIssueManagerRecord(smoke('FAIL', {
      causeFamily: 'scenario_assertion_failed',
      nonPassCause: 'executed_scenario_failure',
      scenarios: [
        {
          action: 'assert behavior',
          expected: 'expected behavior',
          observed: 'actual mismatch',
          outcome: 'fail',
          causeFamily: 'scenario_assertion_failed',
        },
        {
          action: 'later scenario must not run',
          expected: 'not reached',
          observed: 'contradictory second terminal',
          outcome: 'blocked',
          causeFamily: 'scenario_precondition_unavailable',
        },
      ],
    }), context)).toMatchObject({
      exitCode: 5,
      result: { ok: false, cause: 'producer_contract_defect', nextAction: { kind: 'fresh-execution-invocation', resend_allowed: false } },
    });

    expect(classifyExecuteIssueManagerRecord(smoke('BLOCKED', {
      causeFamily: 'scenario_precondition_unavailable',
      nonPassCause: 'login_required',
      scenarios: [{
        action: 'assert behavior',
        expected: 'expected behavior',
        observed: 'actual mismatch',
        outcome: 'fail',
        causeFamily: 'scenario_assertion_failed',
      }],
    }), context)).toMatchObject({
      exitCode: 5,
      result: { ok: false, cause: 'producer_contract_defect', nextAction: { kind: 'fresh-execution-invocation', resend_allowed: false } },
    });

    expect(classifyExecuteIssueManagerRecord(smoke('BLOCKED', {
      causeFamily: 'harness_admission_refused',
      nonPassCause: 'trusted_target_stale',
    }), context)).toMatchObject({
      exitCode: 5,
      result: { ok: false, cause: 'producer_contract_defect', nextAction: { kind: 'fresh-execution-invocation', resend_allowed: false } },
    });

    const externalCases = [
      ['scenario_precondition_unavailable', 'external:smoke_precondition_unavailable'],
      ['browser_cdp_unavailable', 'external:chrome_not_running'],
      ['profile_mismatch', 'external:profile_mismatch'],
      ['login_required', 'external:login_required'],
      ['quota_exhausted', 'external:quota_exhausted'],
      ['product_challenge', 'external:product_challenge'],
    ] as const;
    for (const [nonPassCause, cause] of externalCases) {
      const projected = classifyExecuteIssueManagerRecord(smoke('BLOCKED', {
        causeFamily: 'scenario_precondition_unavailable',
        nonPassCause,
      }), context);
      expect(projected).toMatchObject({
        exitCode: 4,
        result: { cause, pause: { resume_when: { coordinator: true }, remedy: expect.any(String) }, nextAction: null },
      });
      if (projected.result.ok !== false || !('pause' in projected.result)) throw new Error('expected worker-smoke pause');
      const structured = JSON.parse(projected.result.pause.evidence);
      expect(structured).toMatchObject({
        marker: 'pack-worker-smoke-report/v1',
        issueNumber: context.issueNumber,
        prNumber: context.prNumber,
        headSha: context.headSha,
        nonPassCause,
      });
      expect(JSON.stringify(structured)).not.toContain('fixture observation');
    }

    expect(classifyExecuteIssueManagerRecord(smoke('FAIL', {
      causeFamily: 'harness_admission_refused',
      nonPassCause: 'profile_mismatch',
    }), context)).toMatchObject({
      exitCode: 5,
      result: { cause: 'producer_contract_defect', nextAction: { kind: 'fresh-execution-invocation', resend_allowed: false } },
    });
    expect(classifyExecuteIssueManagerRecord(smoke('BLOCKED', {
      causeFamily: 'harness_admission_refused',
      nonPassCause: 'profile_mismatch',
    }), context)).toMatchObject({
      exitCode: 5,
      result: { cause: 'producer_contract_defect', nextAction: { kind: 'fresh-execution-invocation', resend_allowed: false } },
    });

    for (const nonPassCause of [
      'invalid_adapter_arguments',
      'missing_required_flag',
      'unsupported_executor_capability',
      'malformed_producer_output',
      'unknown_new_code',
    ]) {
      expect(classifyExecuteIssueManagerRecord(smoke('BLOCKED', {
        causeFamily: 'harness_admission_refused',
        nonPassCause,
      }), context)).toMatchObject({
        exitCode: 5,
        result: { cause: 'producer_contract_defect', nextAction: { kind: 'fresh-execution-invocation', resend_allowed: false } },
      });
    }

    const proseOnly = smoke('BLOCKED', {
      causeFamily: 'scenario_precondition_unavailable',
      scenarios: [{
        action: 'open browser',
        expected: 'authenticated browser',
        observed: 'login quota challenge chrome unavailable',
        outcome: 'blocked',
        causeFamily: 'scenario_precondition_unavailable',
      }],
    });
    expect(classifyExecuteIssueManagerRecord(proseOnly, context)).toMatchObject({
      exitCode: 5,
      result: { cause: 'producer_contract_defect' },
    });

    expect(classifyExecuteIssueManagerRecord(smoke('FAIL', {
      causeFamily: 'scenario_assertion_failed',
      nonPassCause: 'login_required',
      scenarios: [{
        action: 'assert behavior',
        expected: 'expected',
        observed: 'mismatch',
        outcome: 'fail',
        causeFamily: 'scenario_assertion_failed',
      }],
    }), context)).toMatchObject({ exitCode: 5, result: { cause: 'producer_contract_defect' } });
  });

  it('rejects worker-smoke binding drift before classification', () => {
    expect(classifyExecuteIssueManagerRecord(smoke('PASS', { headSha: 'b'.repeat(40) }), context)).toMatchObject({
      exitCode: 0,
      result: { ok: true, verdict: 'PASS', cause: 'execute_worker_smoke_pass' },
    });
    expect(classifyExecuteIssueManagerRecord(smoke('PASS', { prNumber: 9999 }), context)).toMatchObject({
      exitCode: 5,
      result: { cause: 'producer_contract_defect' },
    });
  });

  it('requires smoke context and consumes the publish record directly without an expected-head witness', () => {
    expect(classifyExecuteIssueManagerRecord(smoke('PASS'), { ...context, phase: 'implementation' })).toMatchObject({
      exitCode: 5, result: { cause: 'producer_contract_defect' },
    });

    const output: string[] = [];
    const errors: string[] = [];
    const code = runExecuteIssueManagerBoundaryCli([
      'classify', '--record', '/fixture/smoke.json', '--repo', context.repository,
      '--issue-number', String(context.issueNumber), '--source-revision', context.sourceRevision,
      '--phase', 'smoke', '--production-argv-json', JSON.stringify(context.productionArgv),
      '--pr-number', String(context.prNumber),
    ], {
      readFile: () => JSON.stringify(smoke('PASS', { headSha: 'b'.repeat(40) })),
      stdout: { write: (value) => output.push(value) },
      stderr: { write: (value) => errors.push(value) },
      currentArgv: ['node', 'scripts/execute-issue-manager-boundary.ts', 'classify'],
    });
    expect(code).toBe(0);
    expect(errors).toEqual([]);
    expect(JSON.parse(output[0]!)).toMatchObject({
      ok: true,
      cause: 'execute_worker_smoke_pass',
      verdict: 'PASS',
      nextAction: null,
    });
  });

  it('accepts only exact read-only argv and rejects send-capable wrappers', () => {
    expect(isExecuteIssueReadOnlyArgv(['node', '--experimental-strip-types', 'scripts/browser-gpt-page-probe.ts', 'inspect', '--cdp', context.cdp!])).toBe(true);
    expect(isExecuteIssueReadOnlyArgv(['scripts/gh', 'pr', 'view', '2083', '--json', 'state'])).toBe(true);
    expect(isExecuteIssueReadOnlyArgv(['node', 'scripts/wrapper.ts', 'scripts/gh', 'pr', 'view', '2083'])).toBe(false);
    expect(isExecuteIssueReadOnlyArgv(['node', '--experimental-strip-types', 'scripts/browser-gpt-page-probe.ts', 'inspect', '--open-if-missing'])).toBe(false);
    expect(isExecuteIssueReadOnlyArgv(['node', 'scripts/chatgpt-browser-turn.ts', '--new-chat'])).toBe(false);
  });

  it('binds a complete identity pair to inspect and refuses census fallback without a target', () => {
    const identityContext = { ...context, profile: '/operator/profile', invocationId: 'invocation-2081' };
    const evaluated = classifyExecuteIssueManagerRecord(turn('observation_uncertain'), identityContext);
    expect(evaluated.exitCode).toBe(3);
    expect(expectReadOnly(evaluated).argv).toEqual([
      'node', '--experimental-strip-types', 'scripts/browser-gpt-page-probe.ts', 'inspect',
      '--cdp', context.cdp, '--url', context.conversationUrl,
      '--profile', '/operator/profile', '--invocation-id', 'invocation-2081',
    ]);

    const withoutTarget = classifyExecuteIssueManagerRecord(
      turn('observation_uncertain', { conversation_id: undefined }),
      { ...identityContext, targetId: undefined, conversationUrl: undefined },
    );
    expect(withoutTarget.exitCode).toBe(5);
    expect(withoutTarget.result).toMatchObject({ cause: 'producer_contract_defect', nextAction: { kind: 'fresh-execution-invocation', resend_allowed: false } });
  });

  it('emits one JSON result and the shared exit discriminator through the CLI', () => {
    const output: string[] = [];
    const errors: string[] = [];
    const code = runExecuteIssueManagerBoundaryCli([
      'classify', '--record', '/fixture/turn.json', '--repo', context.repository, '--issue-number', '2081', '--source-revision', 'r03', '--phase', 'implementation', '--production-argv-json', JSON.stringify(context.productionArgv), '--cdp', context.cdp!, '--conversation-url', context.conversationUrl!,
    ], {
      readFile: () => JSON.stringify(turn('chrome_not_running', { scope: 'machine' })),
      stdout: { write: (value) => output.push(value) }, stderr: { write: (value) => errors.push(value) },
      currentArgv: ['node', 'scripts/execute-issue-manager-boundary.ts', 'classify'],
    });
    expect(code).toBe(4);
    expect(output).toHaveLength(1);
    expect(errors).toEqual([]);
    expect(JSON.parse(output[0]!)).toMatchObject({ cause: 'external:chrome_not_running', nextAction: null });
  });

  it('uses explicit CLI CDP and conversation URL for read-only uncertain-turn inspection', () => {
    const output: string[] = [];
    const errors: string[] = [];
    const code = runExecuteIssueManagerBoundaryCli([
      'classify', '--record', '/fixture/turn.json', '--repo', context.repository, '--issue-number', '2081',
      '--source-revision', 'r03', '--phase', 'implementation', '--production-argv-json', JSON.stringify(context.productionArgv),
      '--cdp', context.cdp!, '--conversation-url', context.conversationUrl!,
    ], {
      readFile: () => JSON.stringify(turn('observation_uncertain')),
      stdout: { write: (value) => output.push(value) }, stderr: { write: (value) => errors.push(value) },
      currentArgv: ['node', 'scripts/execute-issue-manager-boundary.ts', 'classify'],
    });
    expect(code).toBe(3);
    expect(output).toHaveLength(1);
    expect(errors).toEqual([]);
    const result = JSON.parse(output[0]!);
    expect(result.cause).toBe('execute_owned_turn_reobserve');
    expect(result.nextAction.argv).toEqual([
      'node', '--experimental-strip-types', 'scripts/browser-gpt-page-probe.ts', 'inspect',
      '--cdp', context.cdp, '--url', context.conversationUrl,
    ]);
    expect(isExecuteIssueReadOnlyArgv(result.nextAction.argv)).toBe(true);
  });

  it('rejects an incomplete identity pair at the CLI boundary', () => {
    const output: string[] = [];
    const errors: string[] = [];
    const code = runExecuteIssueManagerBoundaryCli([
      'classify', '--record', '/fixture/turn.json', '--repo', context.repository, '--issue-number', '2081', '--source-revision', 'r03', '--phase', 'implementation',
      '--production-argv-json', JSON.stringify(['node', 'producer.ts']), '--profile', '/operator/profile',
    ], {
      readFile: () => JSON.stringify(turn('observation_uncertain')),
      stdout: { write: (value) => output.push(value) }, stderr: { write: (value) => errors.push(value) },
      currentArgv: ['classifier', 'argv'],
    });
    expect(code).toBe(5);
    expect(JSON.parse(output[0]!)).toMatchObject({ cause: 'producer_contract_defect', nextAction: { kind: 'fresh-execution-invocation', resend_allowed: false } });
    expect(errors.join('')).toContain('--profile and --invocation-id must be supplied together');
  });

  it('keeps generic identical argv fail-closed with a fresh execution step; preserves distinct and missing-action paths', () => {
    const action = managerNextAction({
      kind: 'execute-observe-owned-turn',
      binding: { repository: context.repository, issueNumber: context.issueNumber, sourceRevision: context.sourceRevision, stage: 'execute:implementation' },
      argv: ['node', '--experimental-strip-types', 'scripts/browser-gpt-page-probe.ts', 'inspect', '--cdp', context.cdp!, '--url', context.conversationUrl!],
    });
    const classify = (argv: readonly string[], nextAction: unknown) => evaluateManagerBoundary({
      producer: 'generic-producer', currentArgv: argv,
      produce: () => ({ ok: false, cause: 'generic_observation', nextAction }),
    });
    const identical = classify(action.argv, action);
    expect(identical).toMatchObject({
      exitCode: 5, result: {
        cause: 'self_recommendation',
        nextAction: { kind: 'fresh-execution-invocation', producer: 'generic-producer', resend_allowed: false },
      },
    });
    expect(JSON.stringify(identical.result)).not.toContain('--new-chat');
    // A generic external pause cannot authorize repeating the same argv: only
    // the precise retained owned-generation producer may request that exception.
    const unownedPause = managerExternalPauseResult({
      cause: 'external:content_authority_conflict',
      remedy: 'wait for a coordinator decision',
      resumeWhen: { coordinator: true },
      evidence: 'a page-wide generating signal is not turn ownership',
      nextAction: action,
    });
    for (const producer of ['generic-producer', 'browser-gpt-page-probe/v1']) {
      expect(evaluateManagerBoundary({
        producer, currentArgv: action.argv, produce: () => unownedPause,
      })).toMatchObject({
        exitCode: 5,
        result: {
          cause: 'self_recommendation',
          nextAction: { kind: 'fresh-execution-invocation', resend_allowed: false },
        },
      });
    }
    expect(classify(['node', 'other-observation'], action)).toMatchObject({
      exitCode: 3, result: { cause: 'generic_observation', nextAction: action },
    });
    expect(classify(action.argv, null)).toMatchObject({
      exitCode: 5, result: {
        cause: 'producer_contract_defect',
        nextAction: { kind: 'fresh-execution-invocation', resend_allowed: false },
      },
    });
  });

  it('uses production argv for self-recommendation rather than classifier argv', () => {
    const productionArgv = [
      'node', '--experimental-strip-types', 'scripts/browser-gpt-page-probe.ts', 'inspect',
      '--cdp', context.cdp!, '--url', context.conversationUrl!,
    ];
    const run = (argv: readonly string[], classifierArgv: readonly string[]) => {
      const output: string[] = [];
      const code = runExecuteIssueManagerBoundaryCli([
        'classify', '--record', '/fixture/turn.json', '--repo', context.repository, '--issue-number', '2081',
        '--source-revision', 'r03', '--phase', 'implementation', '--production-argv-json', JSON.stringify(argv),
        '--cdp', context.cdp!, '--conversation-url', context.conversationUrl!,
      ], {
        readFile: () => JSON.stringify(turn('observation_uncertain')),
        stdout: { write: (value) => output.push(value) }, stderr: { write: () => undefined },
        currentArgv: classifierArgv,
      });
      return { code, result: JSON.parse(output[0]!) as Record<string, unknown> };
    };

    expect(run(productionArgv, ['classifier', 'different']).code).toBe(5);
    expect(run(productionArgv, ['classifier', 'different']).result).toMatchObject({ cause: 'self_recommendation' });
    expect(run([...productionArgv, 'different'], productionArgv)).toMatchObject({
      code: 3,
      result: { cause: 'execute_owned_turn_reobserve' },
    });
  });
  it('legacy-missing-next-action-bound-pr-read-only', () => {
    const evaluated = classifyExecuteIssueManagerRecord(
      { ok: false, reason: 'harvest_failed', runId: 'fixture-run' },
      reviewContext,
    );
    expect(evaluated.exitCode).toBe(3);
    const action = expectReadOnly(evaluated);
    expect(action.kind).toBe('execute-review-runner-read-only');
    expect(action.argv).toContain('2083');
  });

  it('contradictory-pr-rejected', () => {
    for (const ok of [false, true]) {
      const evaluated = classifyExecuteIssueManagerRecord(
        { ok, created: true, publicationVerified: true, prNumber: 2099, headSha: context.headSha },
        reviewContext,
      );
      expect(evaluated).toMatchObject({ exitCode: 5, result: { cause: 'producer_contract_defect', nextAction: { kind: 'fresh-execution-invocation', resend_allowed: false } } });
    }
  });

  it('missing-trusted-pr-rejected', () => {
    for (const prNumber of [undefined, 2099]) {
      const evaluated = classifyExecuteIssueManagerRecord(
        { ok: false, prNumber, reason: 'review failed' },
        { ...reviewContext, prNumber: undefined },
      );
      expect(evaluated).toMatchObject({ exitCode: 5, result: { cause: 'producer_contract_defect', nextAction: { kind: 'fresh-execution-invocation', resend_allowed: false } } });
    }
  });

  it('positive-but-unfinished-never-completed', () => {
    for (const row of [
      { ok: true, created: true, status: 'reviewing', httpStatus: 202 },
      { ok: true, created: true, reason: 'journal_write_failed' },
      { ok: true, created: true, reason: 'completed_with_delivery_failures' },
      { ok: true, created: true, publicationVerified: false, reason: 'status_unverified' },
      { ok: true, created: false, reused: true, reason: 'terminal_run_exists' },
    ]) {
      const evaluated = classifyExecuteIssueManagerRecord({ prNumber: 2083, ...row }, reviewContext);
      expect(evaluated.exitCode).toBe(3);
      expectReadOnly(evaluated);
    }
    // A legitimately delivered intermediate pending status completes only the runner action.
    expect(classifyExecuteIssueManagerRecord({
      ok: true, created: true, publicationVerified: true,
      prNumber: 2083, headSha: context.headSha, publicationHeadSha: context.headSha, requiredStatusState: 'pending',
    }, reviewContext)).toMatchObject({ exitCode: 0 });
  });

  describe('Issue #2719 settlement and closed producer discrimination', () => {
    const settled = {
      ok: true, created: false, reused: true, reason: 'final_cap_descendant_settled',
      statusPublished: true, publicationVerified: true,
      prNumber: 2083, issueNumber: 2081, headSha: context.headSha,
      publicationHeadSha: context.headSha, requiredStatusState: 'success', httpStatus: 200,
    };
    const contractDefect = { exitCode: 5, result: { cause: 'producer_contract_defect', nextAction: { kind: 'fresh-execution-invocation', resend_allowed: false } } };

    it('completes verified H2 settlement regardless of the secondary claim and notification axes', () => {
      for (const secondary of [
        { claimRelease: { ok: true, outcome: 'released_for_retry' } },
        { claimRelease: { ok: false, outcome: null, reason: 'lost_ownership' } },
        { claimRelease: { ok: false, outcome: null, reason: 'claim_release_threw:EIO' } },
        { claimRelease: { ok: true, outcome: 'released_for_retry' }, ownerNotification: { state: 'notification_unbound' } },
        { ownerNotification: { state: 'failed' } },
      ]) {
        for (const schema of [{}, { schema: PACK_GPT_REVIEW_RESULT_SCHEMA }]) {
          expect(classifyExecuteIssueManagerRecord({ ...settled, ...secondary, ...schema }, reviewContext))
            .toMatchObject({ exitCode: 0, result: { ok: true, cause: 'execute_review_runner_completed' } });
        }
      }
    });

    it('never completes an unverified or contradictory settlement through its claim release', () => {
      const released = { claimRelease: { ok: true, outcome: 'released_for_retry' } };
      for (const row of [
        { requiredStatusState: undefined },
        { requiredStatusState: 'pending' },
        { publicationVerified: false },
        { publicationHeadSha: 'b'.repeat(40) },
        { headSha: 'b'.repeat(40), publicationHeadSha: 'b'.repeat(40) },
        { issueNumber: undefined },
      ]) {
        const evaluated = classifyExecuteIssueManagerRecord({ ...settled, ...released, ...row }, reviewContext);
        expect(evaluated.exitCode).toBe(3);
        expect(expectReadOnly(evaluated).kind).toBe('execute-review-runner-read-only');
      }
      for (const row of [{ prNumber: 2099 }, { issueNumber: 2099 }]) {
        expect(classifyExecuteIssueManagerRecord({ ...settled, ...released, ...row }, reviewContext))
          .toMatchObject(contractDefect);
      }
      // Primary 409 refusal stays noncompleted even with a proven claim release.
      const refusal = classifyExecuteIssueManagerRecord({
        ok: false, created: false, reused: false, httpStatus: 409, prNumber: 2083,
        reason: 'PR body Issue changed after claim', ...released,
        ownerNotification: { state: 'notification_unbound' },
      }, reviewContext);
      expect(refusal.exitCode).toBe(3);
      expectReadOnly(refusal);
    });

    it('requires trusted review phase and pack-review argv for any pack-review record', () => {
      for (const trusted of [
        reviewContext,
        { ...reviewContext, productionArgv: ['npm', 'run', '--silent', 'pack-gpt-review', '--', '--pr-number', '2083'] },
        { ...reviewContext, productionArgv: ['node', '--experimental-strip-types', './scripts/pack-review-runner.ts', 'reconcile', '--pr-number', '2083'] },
      ]) {
        expect(classifyExecuteIssueManagerRecord(settled, trusted)).toMatchObject({ exitCode: 0 });
      }
      for (const untrusted of [
        { ...reviewContext, phase: 'smoke' as const },
        { ...reviewContext, phase: 'implementation' as const },
        { ...reviewContext, productionArgv: ['node', 'scripts/execute-issue-manager-boundary.ts', 'classify'] },
        { ...reviewContext, productionArgv: ['node', 'scripts/flow-manager-long-running-child.ts', 'wait'] },
        { ...reviewContext, productionArgv: ['node', 'scripts/pack-gpt-review.ts', '--pr-number', '2099'] },
        { ...reviewContext, productionArgv: ['node', 'scripts/pack-gpt-review.ts'] },
        { ...reviewContext, productionArgv: ['node', 'scripts/pack-gpt-review.ts', '--pr-number', '2083', '--pr-number', '2099'] },
        { ...reviewContext, productionArgv: ['node', 'scripts/foreign-wrapper.ts', 'scripts/pack-gpt-review.ts', '--pr-number', '2083'] },
        { ...reviewContext, productionArgv: ['node', 'scripts/flow-manager-long-running-child.ts', '--child', 'scripts/pack-gpt-review.ts', '--pr-number', '2083'] },
        { ...reviewContext, productionArgv: ['npm', 'run', 'foreign-review', '--', 'pack-gpt-review', '--pr-number', '2083'] },
        { ...reviewContext, productionArgv: ['bash', '-c', 'npm run pack-gpt-review -- --pr-number 2083'] },
        { ...reviewContext, productionArgv: ['node', '--experimental-strip-types', '--import', 'scripts/pack-gpt-review.ts', 'scripts/foreign-wrapper.ts', '--pr-number', '2083'] },
        { ...reviewContext, productionArgv: ['node', '--require', 'scripts/pack-gpt-review.ts', 'scripts/foreign-wrapper.ts', '--pr-number', '2083'] },
        { ...reviewContext, productionArgv: ['node', '-r', 'scripts/pack-gpt-review.ts', 'scripts/foreign-wrapper.ts', '--pr-number', '2083'] },
      ]) {
        for (const schema of [{}, { schema: PACK_GPT_REVIEW_RESULT_SCHEMA }]) {
          expect(classifyExecuteIssueManagerRecord({ ...settled, ...schema }, untrusted)).toMatchObject(contractDefect);
        }
      }
    });

    it('rejects explicit foreign or unknown schemas before smoke or review shapes', () => {
      for (const record of [
        { ...settled, schema: TERMINAL_SCHEMA },
        { ...settled, schema: 'foreign-review-result/v1' },
        { ...smoke('PASS'), schema: 'unknown-smoke/v9' },
        { ...smoke('PASS'), schema: TERMINAL_SCHEMA },
        { ...smoke('PASS'), schema: undefined, marker: 'pack-worker-smoke-report/v1', producer: 'foreign-producer/v1' },
        { ...settled, schema: PACK_GPT_REVIEW_RESULT_SCHEMA, producer: 'orchestrator-pack/worker-smoke-run/v1' },
        { ...turn('ok'), marker: 'pack-worker-smoke-report/v1', producer: 'orchestrator-pack/worker-smoke-run/v1' },
        { ...turn('ok'), producer: 'orchestrator-pack/worker-smoke-run/v1' },
        { ...probe('not_found'), marker: 'pack-worker-smoke-report/v1' },
        { ...settled, producer: 'flow-manager-long-running-child-terminal/v1' },
        { ...settled, schema: PACK_GPT_REVIEW_RESULT_SCHEMA, producer: 'flow-manager-long-running-child-terminal/v1' },
        { ...settled, marker: 'foreign-marker/v1' },
        { ...settled, schema: PACK_GPT_REVIEW_RESULT_SCHEMA, marker: 'foreign-marker/v1' },
      ]) {
        for (const trusted of [context, reviewContext]) {
          const evaluated = classifyExecuteIssueManagerRecord(record, trusted);
          expect(evaluated).toMatchObject(contractDefect);
          if (record.schema === TERMINAL_SCHEMA) {
            expect(evaluated).toMatchObject({
              result: {
                defect: { producer: 'execute-issue-manager-boundary' },
                nextAction: { producer: 'execute-issue-manager-boundary', resend_allowed: false },
              },
            });
          }
        }
      }
      // A schema-less foreign review lookalike has no trusted review authority.
      expect(classifyExecuteIssueManagerRecord(settled, context)).toMatchObject(contractDefect);
    });

    it('preserves genuine turn, probe and smoke records', () => {
      expect(classifyExecuteIssueManagerRecord(turn('ok'), context).exitCode).toBe(0);
      expect(classifyExecuteIssueManagerRecord(probe('not_found'), context).exitCode).toBe(3);
      expect(classifyExecuteIssueManagerRecord(smoke('PASS'), context)).toMatchObject({ exitCode: 0 });
      const { schema: _schema, ...markerOnly } = smoke('PASS');
      expect(classifyExecuteIssueManagerRecord({ ...markerOnly, marker: 'pack-worker-smoke-report/v1' }, context))
        .toMatchObject({ exitCode: 0 });
    });
  });

  it('external-outage-vs-local-exception', () => {
    expect(classifyExecuteIssueManagerRecord({
      ok: false, outcome: 'review_target_unavailable', reason: 'GitHub HTTP 503', prNumber: 2083,
    }, reviewContext)).toMatchObject({ exitCode: 4, result: { cause: 'external:github_unavailable' } });
    const local = classifyExecuteIssueManagerRecord({
      ok: false, outcome: 'review_target_unavailable',
      reason: 'invalid GitHub configuration argument', prNumber: 2083,
    }, reviewContext);
    expect(local.exitCode).toBe(3);
    expectReadOnly(local);
  });


  it('stage-reuse-unverified-status-advances-manager: ACK is never verified delivery', () => {
    const trusted = reviewContext;
    for (const reason of ['terminal_run_exists', 'review_stage_complete']) {
      for (const publicationVerified of [undefined, false]) {
        const result = classifyExecuteIssueManagerRecord({
          ok: true, created: false, reused: true, reason,
          prNumber: 2083, headSha: context.headSha,
          publicationHeadSha: context.headSha, statusPublished: true,
          ...(publicationVerified === undefined ? {} : { publicationVerified }),
        }, trusted);
        expect(result.exitCode).toBe(3);
        const action = expectReadOnly(result);
        expect(action.kind).toBe('execute-review-runner-read-only');
        expect(action.argv).toEqual(['scripts/gh', 'pr', 'view', '2083', '--json', 'number,headRefOid,baseRefName,state']);
      }
      expect(classifyExecuteIssueManagerRecord({
        ok: true, created: false, reused: true, reason,
        prNumber: 2083, headSha: context.headSha,
        publicationHeadSha: context.headSha, publicationVerified: true, statusPublished: true,
      }, trusted)).toMatchObject({ exitCode: 0, result: { cause: 'execute_review_runner_completed' } });
    }
  });

  it('verified publication must match the trusted current manager head', () => {
    const record = {
      ok: true, created: false, reused: true, reason: 'review_stage_complete',
      prNumber: 2083, headSha: context.headSha,
      publicationHeadSha: context.headSha, publicationVerified: true, statusPublished: true,
    };
    for (const headSha of [undefined, 'b'.repeat(40)]) {
      const result = classifyExecuteIssueManagerRecord(record, { ...reviewContext, headSha });
      expect(result.exitCode).toBe(3);
      expectReadOnly(result);
    }
  });

  it('manager:github-4xx-misclassified-as-outage', () => {
    for (const status of [400, 404, 409, 422]) {
      const result = classifyExecuteIssueManagerRecord({
        ok: false, created: false, outcome: 'review_target_unavailable',
        prNumber: 2083, reason: `GitHub HTTP ${status}`,
      }, reviewContext);
      expect(result.exitCode).toBe(3);
      expect(expectReadOnly(result).argv).toContain('2083');
    }
    for (const [status, cause] of [
      [401, 'external:login_required'],
      [403, 'external:permission_denied'],
      [429, 'external:quota_exhausted'],
      [503, 'external:github_unavailable'],
      [502, 'external:github_unavailable'],
    ] as const) {
      expect(classifyExecuteIssueManagerRecord({
        ok: false, created: false, outcome: 'review_target_unavailable',
        prNumber: 2083, reason: `GitHub HTTP ${status}`,
      }, reviewContext)).toMatchObject({
        exitCode: 4, result: { cause, nextAction: null },
      });
    }
  });

  it('readonly-pr-target-check-bypassed-by-normalized-gh-path', () => {
    const trusted = reviewContext;
    const binding = {
      repository: context.repository, issueNumber: context.issueNumber,
      sourceRevision: context.sourceRevision, stage: 'execute:review' as const,
    };
    const foreign = managerNextAction({
      kind: 'execute-review-runner-read-only',
      binding,
      argv: ['./scripts/gh', 'pr', 'view', '2099', '--json', 'state'],
    });
    expect(isExecuteIssueReadOnlyArgv(foreign.argv)).toBe(true);
    const result = classifyExecuteIssueManagerRecord({
      ok: false, reason: 'harvest_failed', nextAction: foreign,
      // Deliberately omitted legacy producer prNumber.
    }, trusted);
    expect(result.exitCode).toBe(3);
    const safe = expectReadOnly(result);
    expect(safe.argv).toEqual(['scripts/gh', 'pr', 'view', '2083', '--json', 'number,headRefOid,baseRefName,state']);

    // The normalized spelling is allowed when it selects the trusted PR.
    const valid = managerNextAction({
      kind: 'execute-review-runner-read-only',
      binding,
      argv: ['./scripts/gh', 'pr', 'view', '2083', '--json', 'state'],
    });
    const accepted = classifyExecuteIssueManagerRecord({ ok: false, nextAction: valid }, trusted);
    expect(accepted.exitCode).toBe(3);
    expect(expectReadOnly(accepted).argv).toEqual(valid.argv);
  });

});

describe('Issue #2544: unavailable observation and Task-owned receipt recovery', () => {
  const roots: string[] = [];
  const runIdentity = 'run-shared-2544';
  const attemptIdentity = 'attempt-shared-2544';
  const ownTask = 'task-owned-2544';
  const ownDispatch = 'dispatch-owned-2544';

  function fixture(ownerTaskId: string | null = ownTask, ownerDispatchId: string | null = ownDispatch, invocationId = '3082cce5') {
    const root = mkdtempSync(join(tmpdir(), 'opk-2544-owner-'));
    roots.push(root);
    const receiptPath = join(root, 'handoff.json');
    const envelopePath = join(root, 'terminal.json');
    const locatorPath = invocationReceiptLocatorPath(invocationId, root);
    mkdirSync(join(root, 'browser-gpt-receipts'), { recursive: true, mode: 0o700 });
    const receipt = {
      schema: HANDOFF_SCHEMA, run_identity: runIdentity, attempt_identity: attemptIdentity,
      launcher_started_at: '2026-10-13T00:00:00.000Z',
      handoff_committed_at: '2026-10-13T00:00:01.000Z',
      completion_mode: COMPLETION_MODE, invocation_id: invocationId,
      ...(ownerTaskId !== null ? { owner_task_id: ownerTaskId } : {}),
      ...(ownerDispatchId !== null ? { owner_dispatch_id: ownerDispatchId } : {}),
      child_cwd: root, launcher_pid: process.pid,
    };
    const saveReceipt = (updated: Record<string, unknown> = receipt) =>
      writeFileSync(receiptPath, JSON.stringify(updated), { mode: 0o600 });
    saveReceipt();
    writeFileSync(locatorPath, JSON.stringify({
      schema: RECEIPT_LOCATOR_SCHEMA, invocation_id: invocationId,
      run_identity: runIdentity, attempt_identity: attemptIdentity,
      handoff_receipt_path: receiptPath, terminal_envelope_path: envelopePath,
    }), { mode: 0o600 });
    const saveTerminal = (observedInvocationId: string = invocationId) =>
      writeFileSync(envelopePath, JSON.stringify({
        schema: TERMINAL_SCHEMA, run_identity: runIdentity, attempt_identity: attemptIdentity,
        completion_mode: COMPLETION_MODE, handoff_receipt_path: receiptPath,
        launcher_started_at: receipt.launcher_started_at,
        handoff_committed_at: receipt.handoff_committed_at,
        terminal_at: '2026-10-13T00:00:02.000Z',
        lifecycle_outcome: 'success', delivery: 'landed', recovery_available: false,
        observed_invocation_id: observedInvocationId,
      }), { mode: 0o600 });
    return { root, receiptPath, envelopePath, locatorPath, receipt, invocationId, saveReceipt, saveTerminal };
  }

  const indexed = (f: ReturnType<typeof fixture>) => ({
    runIdentity, attemptIdentity, invocationId: f.invocationId,
    terminalEnvelopeRoot: f.root, deadlineMs: 30,
  });
  const explicit = (f: ReturnType<typeof fixture>) => ({
    runIdentity, attemptIdentity, invocationId: f.invocationId,
    handoffReceiptPath: f.receiptPath, terminalEnvelopePath: f.envelopePath,
    terminalEnvelopeRoot: f.root, deadlineMs: 30,
  });
  afterEach(() => {
    for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
  });

  it('keeps target_not_found uncertain, changes observation surface, and never manufactures page death or Send', () => {
    const bound = { ...context, profile: 'owned-profile', invocationId: 'owned-invocation', targetId: 'owned-target' };
    const missing = probe('not_found', {
      reason: 'target_not_found',
      target_id: bound.targetId,
      profile: bound.profile,
      invocation_id: bound.invocationId,
    });
    for (const headSha of ['a'.repeat(40), 'b'.repeat(40)]) {
      const result = classifyExecuteIssueManagerRecord(missing, { ...bound, headSha });
      expect(result.exitCode).toBe(3);
      expect(expectReadOnly(result).kind).toBe('execute-github-first-read-only');
      expect(JSON.stringify(result.result)).not.toContain('dead_turn_page_evidence');
    }
    const unbound = classifyExecuteIssueManagerRecord(missing, context);
    expect(expectReadOnly(unbound)).toMatchObject({ kind: 'execute-observe-owned-turn' });
    expect(expectReadOnly(unbound).argv).toContain('list');
    for (const partial of [
      { ...bound, invocationId: undefined },
      { ...bound, profile: undefined },
    ]) {
      const result = classifyExecuteIssueManagerRecord(missing, partial);
      expect(result.exitCode).toBe(4);
      expect(result.result).toMatchObject({ cause: 'external:content_authority_conflict', nextAction: null });
    }
    const contradictory = classifyExecuteIssueManagerRecord(probe('not_found', {
      reason: 'target_not_found', target_id: bound.targetId,
      profile: 'other-profile', invocation_id: bound.invocationId,
    }), bound);
    expect(contradictory.exitCode).toBe(4);
    const wrongTarget = classifyExecuteIssueManagerRecord(probe('not_found', {
      reason: 'target_not_found', target_id: 'foreign-target',
      profile: bound.profile, invocation_id: bound.invocationId,
    }), bound);
    expect(wrongTarget.exitCode).toBe(4);
    expect(wrongTarget.result).toMatchObject({
      cause: 'external:content_authority_conflict', nextAction: null,
    });
    const absentInspect = classifyExecuteIssueManagerRecord(probe('ok'), bound);
    expect(absentInspect.exitCode).toBe(3);
    expect(expectReadOnly(absentInspect).kind).toBe('execute-observe-owned-turn');
    expect(expectReadOnly(classifyExecuteIssueManagerRecord(probe('surface_unknown'), bound)).kind)
      .toBe('execute-observe-owned-turn');
    expect(classifyExecuteIssueManagerRecord(probe('unavailable', { reason: 'cdp_unavailable' }), bound))
      .toMatchObject({ exitCode: 4, result: { nextAction: null } });
    expectGeneratingPause(classifyExecuteIssueManagerRecord(probe('ok', {
      execution_recovery_inspect: { generation_in_progress: true },
    }), bound));
  });

  it('does not settle the incumbent from actual list, liveness, pending harvest or export observations', () => {
    const retained = {
      ...context, targetId: 'target-2081', profile: 'owned-profile', invocationId: 'owned-invocation',
    };
    const unbound = { ...context, targetId: undefined, conversationUrl: undefined };
    // Real runProbe list returns a census, not a selected/attributable turn.
    const census = {
      schema: 'browser-gpt-page-probe/v1', operation: 'list', status: 'ok',
      diagnostic_only: true, workflow_authority: 'none',
      targets: [{ target_id: 'target-2081', normalized_url: 'https://chatgpt.com/c/owned-2081', title: 'ChatGPT' }],
      targets_truncated: false, observed_compatible_targets: 1,
    };
    const unboundList = classifyExecuteIssueManagerRecord(census, unbound);
    expect(unboundList).toMatchObject({
      exitCode: 4, result: { cause: 'external:content_authority_conflict', nextAction: null },
    });
    expect(JSON.stringify(unboundList.result)).not.toContain('execute_probe_observation_completed');

    const ownedList = classifyExecuteIssueManagerRecord(census, retained);
    expect(ownedList.exitCode).toBe(3);
    expect(expectReadOnly(ownedList)).toMatchObject({ kind: 'execute-observe-owned-turn' });
    expect(expectReadOnly(ownedList).argv).toContain('inspect');

    const liveness = {
      schema: 'browser-gpt-page-probe/v1', operation: 'liveness', status: 'ok',
      diagnostic_only: true, workflow_authority: 'none',
      targets: [{ target_id: 'target-2081', liveness: 'responsive' }],
      targets_truncated: false, observed_compatible_targets: 1,
      unresponsive_target_ids: [], liveness_fan_out: 50,
      liveness_target_timeout_ms: 2000, liveness_total_timeout_ms: 15000,
      liveness_elapsed_ms: 88, liveness_total_deadline_exceeded: false,
    };
    const liveCensus = classifyExecuteIssueManagerRecord(liveness, retained);
    expect(liveCensus.exitCode).toBe(3);
    expect(expectReadOnly(liveCensus).kind).toBe('execute-observe-owned-turn');

    for (const classifier of ['long_running', 'unknown'] as const) {
      const pending = {
        schema: 'browser-gpt-page-probe/v1', operation: 'harvest', status: 'ok',
        diagnostic_only: false, workflow_authority: 'none', harvested: false,
        classifier, observation_phase: 'sent_unharvested',
        conversation_url: 'https://chatgpt.com/c/owned-2081', target_id: 'target-2081',
      };
      const observed = classifyExecuteIssueManagerRecord(pending, retained);
      expect(observed.exitCode).toBe(3);
      expect(expectReadOnly(observed).kind).toBe('execute-observe-owned-turn');
      expect(JSON.stringify(observed.result)).not.toContain('execute_probe_observation_completed');
    }
    const exportedNode = classifyExecuteIssueManagerRecord({
      schema: 'browser-gpt-page-probe/v1', operation: 'export', status: 'ok',
      diagnostic_only: true, workflow_authority: 'none', target_id: 'target-2081',
      node: { role: 'assistant', ordinal: 0 }, byte_length: 4, sha256: 'a'.repeat(64),
    }, retained);
    expect(exportedNode.exitCode).toBe(3);
    expect(expectReadOnly(exportedNode).kind).toBe('execute-observe-owned-turn');
  });

  it('accepts only an owned and positively committed completed harvest, not a claimed/pending harvest', () => {
    const retained = { ...context, profile: 'owned-profile', invocationId: 'owned-invocation' };
    const harvested = {
      schema: 'browser-gpt-page-probe/v1', operation: 'harvest', status: 'ok',
      diagnostic_only: false, workflow_authority: 'none',
      classifier: 'completed', harvested: true, observation_phase: 'harvested',
      conversation_url: 'https://chatgpt.com/c/owned-2081', target_id: 'target-2081',
      node: { role: 'assistant', ordinal: 0, document_ordinal: 1, message_id: 'answer-id' },
      output: '/tmp/owned-reply.txt', byte_length: 5, sha256: 'a'.repeat(64), converged: false,
    };
    expect(classifyExecuteIssueManagerRecord(harvested, retained))
      .toMatchObject({ exitCode: 0, result: { ok: true, nextAction: null } });
    for (const [record, binding] of [
      [{ ...harvested, observation_phase: 'sent_unharvested' }, retained],
      [{ ...harvested, harvested: false }, retained],
      [harvested, { ...context, profile: undefined, invocationId: undefined }],
    ] as const) {
      const result = classifyExecuteIssueManagerRecord(record, binding);
      expect(result.exitCode).not.toBe(0);
    }
  });

  it('checks only the page helper truth-table, not runTurnCore ownership/deadline/two-read proof', () => {
    expect(classifyBrowserGptPageTurnStatus(false, 0)).toBe('dead');
    expect(classifyBrowserGptPageTurnStatus(true, 0)).toBe('long_running');
    expect(classifyBrowserGptPageTurnStatus('unknown', 0)).toBe('unknown');
    expect(classifyBrowserGptPageTurnStatus(false, 1)).toBe('completed');
  });

  it('rejects foreign, missing, blank, Dispatch-drift and wrong Run/attempt/invocation in indexed selection and both wait modes', async () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      for (const foreignOwner of ['task_7788ba8bad1c', null, '']) {
        const f = fixture(foreignOwner);
        expect(() => readInvocationReceiptLocator({
          ...indexed(f), ownerTaskId: ownTask, ownerDispatchId: ownDispatch,
        })).toThrow(/wait_receipt_owner_mismatch/u);
        for (const opts of [indexed(f), explicit(f)]) {
          await expect(runWait({ ...opts, ownerTaskId: ownTask, ownerDispatchId: ownDispatch }))
            .rejects.toThrow(/wait_receipt_owner_mismatch/u);
        }
      }
      const f = fixture();
      await expect(runWait({
        ...indexed(f), receiptLocator: f.locatorPath,
        invocationId: 'f7c20424', ownerTaskId: ownTask,
      })).rejects.toThrow(/receipt_locator_identity_mismatch/u);
      await expect(runWait({
        runIdentity, attemptIdentity, receiptLocator: f.locatorPath,
        ownerTaskId: ownTask, deadlineMs: 30,
      })).rejects.toThrow(/wait_invocation_identity_required/u);
      expect(() => readInvocationReceiptLocator({
        ...indexed(f), ownerTaskId: ownTask, ownerDispatchId: 'dispatch-foreign',
      })).toThrow(/wait_receipt_owner_mismatch/u);
      for (const opts of [indexed(f), explicit(f)]) {
        await expect(runWait({ ...opts, ownerTaskId: ownTask, ownerDispatchId: 'dispatch-foreign' }))
          .rejects.toThrow(/wait_receipt_owner_mismatch/u);
        await expect(runWait({ ...opts, runIdentity: 'other-run', ownerTaskId: ownTask }))
          .rejects.toThrow();
        await expect(runWait({ ...opts, attemptIdentity: 'other-attempt', ownerTaskId: ownTask }))
          .rejects.toThrow();
        await expect(runWait({ ...opts, invocationId: 'f7c20424', ownerTaskId: ownTask }))
          .rejects.toThrow();
      }
      expect(stdout).not.toHaveBeenCalled();
    } finally {
      stdout.mockRestore();
    }
  });

  it('preserves unbound explicit terminal diagnostics with no receipt or a relative caller path', async () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const missing = fixture(null, null, 'legacy-missing-receipt');
      missing.saveTerminal();
      rmSync(missing.receiptPath);
      await runWait({
        runIdentity, attemptIdentity,
        terminalEnvelopePath: missing.envelopePath, handoffReceiptPath: missing.receiptPath, terminalEnvelopeRoot: missing.root,
        deadlineMs: 30,
      });
      expect(JSON.parse(String(stdout.mock.calls.at(-1)?.[0]))).toMatchObject({
        terminal: true, handoff_receipt_observed: false,
        envelope: { delivery: 'landed', lifecycle_outcome: 'success' },
      });

      const matching = fixture(null, null, 'legacy-relative-caller');
      matching.saveTerminal(); // terminal names the absolute receipt
      await runWait({
        runIdentity, attemptIdentity,
        terminalEnvelopePath: matching.envelopePath, terminalEnvelopeRoot: matching.root,
        handoffReceiptPath: relative(process.cwd(), matching.receiptPath),
        deadlineMs: 30,
      });
      expect(JSON.parse(String(stdout.mock.calls.at(-1)?.[0]))).toMatchObject({
        terminal: true, handoff_receipt_observed: true,
        envelope: { delivery: 'landed', handoff_receipt_path: matching.receiptPath },
      });

      // Historical envelopes may also retain a relative receipt path from
      // the original launcher cwd, not the waiter's cwd.
      const historical = fixture(null, null, 'legacy-relative-envelope');
      historical.saveTerminal();
      const saved = JSON.parse(readFileSync(historical.envelopePath, 'utf8')) as Record<string, unknown>;
      writeFileSync(historical.envelopePath, JSON.stringify({
        ...saved, handoff_receipt_path: 'historical/launcher/cwd/handoff.json',
      }), { mode: 0o600 });
      await runWait({
        runIdentity, attemptIdentity,
        terminalEnvelopePath: historical.envelopePath, terminalEnvelopeRoot: historical.root,
        handoffReceiptPath: historical.receiptPath,
        deadlineMs: 30,
      });
      expect(JSON.parse(String(stdout.mock.calls.at(-1)?.[0])).envelope)
        .toMatchObject({ handoff_receipt_path: 'historical/launcher/cwd/handoff.json' });
    } finally {
      stdout.mockRestore();
    }
  });

  it('retains Task-bound explicit launch checks while accepting equivalent relative receipt paths', async () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      const matching = fixture();
      matching.saveTerminal();
      await runWait({
        ...explicit(matching), handoffReceiptPath: relative(process.cwd(), matching.receiptPath),
        ownerTaskId: ownTask, ownerDispatchId: ownDispatch,
      });
      expect(JSON.parse(String(stdout.mock.calls.at(-1)?.[0]))).toMatchObject({
        terminal: true, handoff_receipt_observed: true,
        envelope: { delivery: 'landed' },
      });
      stdout.mockClear();

      for (const conflictingEnvelope of [
        { handoff_receipt_path: join(tmpdir(), 'foreign-handoff.json') },
        { launcher_started_at: '2026-10-13T01:00:00.000Z' },
        { handoff_committed_at: '2026-10-13T01:00:01.000Z' },
      ]) {
        const f = fixture();
        f.saveTerminal();
        const original = JSON.parse(readFileSync(f.envelopePath, 'utf8')) as Record<string, unknown>;
        writeFileSync(f.envelopePath, JSON.stringify({ ...original, ...conflictingEnvelope }), { mode: 0o600 });
        const occupant = readFileSync(f.envelopePath, 'utf8');
        await runWait({ ...explicit(f), ownerTaskId: ownTask, ownerDispatchId: ownDispatch });
        const result = JSON.parse(String(stdout.mock.calls.at(-1)?.[0]));
        expect(result).toMatchObject({ schema: 'flow-manager-long-running-child-wait/v1',
          terminal: false, no_success_authority: true, no_retry_authority: true,
          owner_wait: { effect: 'none', reason: 'terminal_publication_uncertain', no_signal_sent: true } });
        expect(result).not.toHaveProperty('envelope');
        expect(result.owner_wait.nextStep).toContain('read-only');
        expect(result.owner_wait.nextStep).toContain(f.invocationId);
        expect(readFileSync(f.envelopePath, 'utf8')).toBe(occupant);
      }
      expect(stdout).toHaveBeenCalledTimes(3);
    } finally {
      stdout.mockRestore();
    }
  });

  it('returns matching Task/Dispatch receipts and preserves unbound indexed and explicit legacy results', async () => {
    const f = fixture();
    f.saveTerminal();
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      for (const opts of [indexed(f), explicit(f), {
        ...indexed(f), receiptLocator: f.locatorPath,
      }]) {
        await runWait({ ...opts, ownerTaskId: ownTask, ownerDispatchId: ownDispatch });
        expect(JSON.parse(String(stdout.mock.calls.at(-1)?.[0]))).toMatchObject({
          schema: 'flow-manager-long-running-child-wait/v1', terminal: true,
          envelope: { delivery: 'landed', observed_invocation_id: f.invocationId },
        });
      }
      // A legacy receipt without owner fields must remain usable only when unbound.
      const legacy = fixture(null, null, 'legacy-invocation');
      legacy.saveTerminal();
      await runWait(indexed(legacy));
      await runWait({
        runIdentity, attemptIdentity, handoffReceiptPath: legacy.receiptPath,
        terminalEnvelopePath: legacy.envelopePath, terminalEnvelopeRoot: legacy.root, deadlineMs: 30,
      });
      expect(JSON.parse(String(stdout.mock.calls.at(-1)?.[0])).envelope.delivery).toBe('landed');
    } finally {
      stdout.mockRestore();
    }
  });

  it('rejects final receipt replacement on indexed and explicit Task-bound waits before any output', async () => {
    const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(() => true);
    try {
      for (const mode of ['indexed', 'explicit'] as const) {
        const f = fixture();
        const options = mode === 'indexed' ? indexed(f) : explicit(f);
        setTimeout(() => f.saveReceipt({ ...f.receipt, owner_task_id: 'task_7788ba8bad1c' }), 5);
        await expect(runWait({
          ...options, ownerTaskId: ownTask, ownerDispatchId: ownDispatch, deadlineMs: 75,
        })).rejects.toThrow(/wait_receipt_owner_mismatch|wait_receipt_identity_changed/u);
      }
      expect(stdout).not.toHaveBeenCalled();
      const f = fixture();
      f.saveTerminal('foreign-invocation');
      const occupant = readFileSync(f.envelopePath, 'utf8');
      await runWait({ ...explicit(f), ownerTaskId: ownTask, ownerDispatchId: ownDispatch });
      expect(stdout).toHaveBeenCalledTimes(1);
      const result = JSON.parse(String(stdout.mock.calls.at(-1)?.[0]));
      expect(result).toMatchObject({ schema: 'flow-manager-long-running-child-wait/v1',
        terminal: false, no_success_authority: true, no_retry_authority: true,
        owner_wait: { effect: 'none', reason: 'terminal_publication_uncertain', no_signal_sent: true } });
      expect(result).not.toHaveProperty('envelope');
      expect(result.owner_wait.nextStep).toContain('read-only');
      expect(result.owner_wait.nextStep).toContain(f.invocationId);
      expect(readFileSync(f.envelopePath, 'utf8')).toBe(occupant);
    } finally {
      stdout.mockRestore();
    }
  });
});

describe('#2942 selected observation operation', () => {
  const profile = '/tmp/synthetic-profile';
  const cdp = 'http://127.0.0.1:9222';
  const invocationId = 'invocation-2942';
  const output = '/tmp/synthetic-reply.txt';
  const project = 'https://chatgpt.com/g/g-p-synthetic/project';
  const bound = { ...context, phase: 'implementation' as const, profile, cdp, invocationId,
    productionArgv: ['npm', 'run', '--silent', 'flow-manager-browser-gpt-long-run', '--',
      '--profile', profile, '--cdp', cdp, '--invocation-id', invocationId, '--output', output,
      '--input', '/tmp/synthetic-old-prompt.txt', '--new-chat', '--project-url', project,
      '--bound-issue', context.repository + '#' + context.issueNumber] };
  const argv = originalInvocationHarvestArgv(cdp, profile, invocationId, output);
  const raw = turn('observation_uncertain', { cause: 'post_send_absolute_deadline_elapsed',
    invocation_id: invocationId, configured_profile_key: configuredProfileKey(profile, cdp),
    conversation_id: 'https://chatgpt.com/c/29422942-2942-4942-8942-294229422942',
    next_action: renderObservationHarvest(argv), send_count: 1, owned_marker_confirmed: true });
  const fresh = { ...raw, conversation_id: undefined,
    next_action: freshObservationRecoveryAction({ kind: 'issue', repo: context.repository, number: context.issueNumber }) };
  const harvestExpected = {
    exitCode: 3, result: { ok: false, cause: 'execute_owned_turn_harvest',
      nextAction: { kind: 'execute-harvest-owned-turn', argv } },
  };
  const freshExpected = {
    exitCode: 3, result: { ok: false, cause: 'execute_fresh_invocation_new_chat', nextAction: {
      kind: 'fresh-execution-invocation', chat: 'new', baseline: 'github-reconciled', resend_allowed: false,
    } },
  };

  it('selects the locally built harvest or fresh stage regardless of producer next_action prose', () => {
    expect(classifyExecuteIssueManagerRecord(raw, bound)).toMatchObject(harvestExpected);
    expect(isExecuteIssueReadOnlyArgv(argv)).toBe(false);
    expect(classifyExecuteIssueManagerRecord({ ...raw, next_action: 'npm run arbitrary' }, bound))
      .toMatchObject(harvestExpected);
    expect(classifyExecuteIssueManagerRecord(fresh, bound)).toMatchObject(freshExpected);
    expect(classifyExecuteIssueManagerRecord({ ...fresh, next_action: 'manual audit' }, bound))
      .toMatchObject(freshExpected);
  });

  it('uses buildable retained harvest inputs despite identity mismatches, otherwise selects the fresh stage', () => {
    const mismatched = { ...raw, configured_profile_key: 'different-profile', invocation_id: 'different-invocation' };
    const mismatchedLaunch = { ...bound, productionArgv: bound.productionArgv.map((arg) =>
      arg === invocationId ? 'different-launch-invocation' : arg === context.repository + '#' + context.issueNumber
        ? context.repository + '#9999' : arg) };
    expect(classifyExecuteIssueManagerRecord(mismatched, mismatchedLaunch)).toMatchObject(harvestExpected);
    expect(classifyExecuteIssueManagerRecord({ ...mismatched, conversation_id: undefined }, mismatchedLaunch))
      .toMatchObject(freshExpected);
    const absentOutput = { ...bound, productionArgv: bound.productionArgv.filter((arg) =>
      arg !== '--output' && arg !== output) };
    expect(classifyExecuteIssueManagerRecord(mismatched, absentOutput)).toMatchObject(freshExpected);
    expect(classifyExecuteIssueManagerRecord(mismatched, { ...bound, productionArgv: context.productionArgv }))
      .toMatchObject(freshExpected);
  });
});

describe('W3 ARCH17:36 retained-identity no-owned-prompt GitHub-first recheck', () => {
  const retained = { ...context, profile: 'profile-2081', invocationId: 'invocation-2081' };
  const expected = ['scripts/gh', 'issue', 'view', '2081', '--json', 'state,title,body,closedAt'];

  it('rechecks the selected Issue without a CDP or publication witness for independent stale turn records', () => {
    for (const state of ['observation_uncertain', 'rate_limit']) {
      for (const bound of [retained, { ...retained, cdp: undefined, targetId: undefined, conversationUrl: undefined }]) {
        const evaluated = classifyExecuteIssueManagerRecord(turn(state), bound);
        expect(evaluated.exitCode).toBe(3);
        expect(evaluated.result).toMatchObject({ cause: 'execute_github_first_reconciliation' });
        expect(expectReadOnly(evaluated)).toMatchObject({ kind: 'execute-github-first-read-only', argv: expected });
      }
    }
  });

  it('rechecks only a precise retained-identity, no-owned-prompt inspect', () => {
    const input = probe('ok', {
      profile: 'profile-2081', invocation_id: 'invocation-2081',
      identity_bound: true, observation_phase: 'sent_unharvested',
      execution_recovery_inspect: {
        reason: 'no_owned_prompt', owned_user_turn_key: null,
        candidate_assistant_turn_key: null, generation_in_progress: false,
      },
    });
    const evaluated = classifyExecuteIssueManagerRecord(input, retained);
    expect(evaluated.exitCode).toBe(3);
    expect(expectReadOnly(evaluated).argv).toEqual(expected);
    for (const invalid of [
      { ...input, identity_bound: false },
      { ...input, profile: 'foreign' },
      { ...input, invocation_id: 'foreign' },
      { ...input, repository: 'other/repository' },
      { ...input, issueNumber: 999 },
      { ...input, observation_phase: 'harvested' },
      { ...input, execution_recovery_inspect: { ...input.execution_recovery_inspect as object, generation_in_progress: true } },
      { ...input, execution_recovery_inspect: { ...input.execution_recovery_inspect as object, owned_user_turn_key: 'unknown' } },
    ]) {
      expect(actionOf(classifyExecuteIssueManagerRecord(invalid, retained))?.kind).not.toBe('execute-github-first-read-only');
    }
  });

  it('does not authorize a repeated identical read or any Send after an uninformative Issue response', () => {
    const input = turn('observation_uncertain');
    const first = expectReadOnly(classifyExecuteIssueManagerRecord(input, retained));
    // The pure boundary repeats the exact argv. Its existing manager caller
    // must treat a second byte-identical recommendation as a producer defect.
    const second = expectReadOnly(classifyExecuteIssueManagerRecord(input, retained));
    expect(second.argv).toEqual(first.argv);
    const executed: string[] = [];
    let producerDefect = false;
    for (const action of [first, second]) {
      const serialized = JSON.stringify(action.argv);
      if (executed.at(-1) === serialized) { producerDefect = true; break; }
      executed.push(serialized); // Synthetic read-only Issue view; no asserted GitHub effect.
    }
    expect(executed).toHaveLength(1);
    expect(producerDefect).toBe(true);
    expect(first.argv).not.toContain('commit');
    expect(first.argv).not.toContain('comments');
  });

  it('refuses missing and contradictory selected Issue/manager identity', () => {
    for (const bad of [
      { ...retained, profile: undefined },
      { ...retained, invocationId: undefined },
      { ...retained, repository: '' },
      { ...retained, issueNumber: 0 },
    ]) {
      expect(actionOf(classifyExecuteIssueManagerRecord(turn('observation_uncertain'), bad))?.kind)
        .not.toBe('execute-github-first-read-only');
    }
    for (const invalid of [
      turn('rate_limit', { profile: 'foreign' }),
      turn('rate_limit', { invocation_id: 'foreign' }),
      turn('rate_limit', { issue_number: 999 }),
      turn('rate_limit', { repository: 'foreign/repo' }),
    ]) {
      expect(actionOf(classifyExecuteIssueManagerRecord(invalid, retained))?.kind).not.toBe('execute-github-first-read-only');
    }
  });
});

describe('#2907 cut reply is neither completed nor reobserved', () => {
  const nextAction = 'reply_incomplete: send ONE continuation turn in the same chat';
  const bound: ExecuteIssueManagerBoundaryContext = {
    ...context, phase: 'implementation', targetId: 'target-2081', conversationUrl: undefined,
    profile: '/operator/profile', invocationId: 'invocation-2907',
  };

  it('pauses on a reply_incomplete turn with the producer continuation step, not a read-only reobservation', () => {
    const evaluated = classifyExecuteIssueManagerRecord(
      turn('reply_incomplete', { cause: 'reply_end_line_missing', next_action: nextAction }), bound,
    );
    expect(evaluated.exitCode).not.toBe(0);
    expect(evaluated.result).toMatchObject({ ok: false, cause: 'external:content_authority_conflict', pause: { remedy: nextAction } });
    expect(actionOf(evaluated)).toBeNull();
  });

  it('does not accept a harvest envelope that reports reply_incomplete as completed', () => {
    const harvested = probe('ok', {
      operation: 'harvest', diagnostic_only: false, harvested: true, classifier: 'completed',
      observation_phase: 'harvested', node: { role: 'assistant', ordinal: 1, message_id: 'owned-assistant-2907' },
      output: '/tmp/owned-2907.txt', byte_length: 5, sha256: 'a'.repeat(64),
    });
    expect(classifyExecuteIssueManagerRecord(harvested, bound)).toMatchObject({
      exitCode: 0, result: { ok: true, cause: 'execute_probe_observation_completed' },
    });
    for (const incomplete of [
      { reply_state: 'reply_incomplete', reply_complete: false, delivery: 'delivered-incomplete', next_action: nextAction },
      { reply_complete: false },
    ]) {
      const evaluated = classifyExecuteIssueManagerRecord({ ...harvested, ...incomplete }, bound);
      expect(evaluated.exitCode).not.toBe(0);
      expect(JSON.stringify(evaluated.result)).not.toContain('execute_probe_observation_completed');
      expect(evaluated.result).toMatchObject({ ok: false, cause: 'external:content_authority_conflict' });
    }
    expect(classifyExecuteIssueManagerRecord({ ...harvested, reply_complete: true }, bound)).toMatchObject({ exitCode: 0 });
  });
});

// Issue #2921: the three Issue #2916 terminals (saved under ~/.local/state/orchestrator-pack/
// issue-2916-continue-09 / continue-12 / product-error-13 -terminal.json), reduced to the turn
// result fields the manager reads. Same chat 6b103bb8, 2026-12-02.
describe('Issue #2921 dead and never-sent turns name a working next step', () => {
  const chat = 'https://chatgpt.com/g/g-p-6a1920e1c1608191bef6089396d947b4-orchestrator-pack/c/6b103bb8-b04c-83ec-8e4e-7e85354c9bdc';
  const terminal09 = turn('driver_error', {
    cause: 'browser_operation_timeout:locator_count', send_count: 0, delivery: 'not-sent',
    invocation_id: 'inv_issue2916_continue_ac2_ac3_20261202_09', conversation_id: chat,
  });
  const terminal12 = turn('no_reply', {
    scope: 'conversation', cause: 'dead_turn_page_evidence', send_count: 1, delivery: 'landed',
    invocation_id: 'inv_issue2916_continue_reply_20261202_12', conversation_id: chat,
  });
  const terminal13 = turn('ui_contract_mismatch', {
    cause: 'owned_conversation_render_mismatch', send_count: 0, delivery: 'not-sent',
    invocation_id: 'inv_issue2916_product_error_20261202_13', conversation_id: chat,
  });

  function freshAction(evaluated: ReturnType<typeof classifyExecuteIssueManagerRecord>) {
    const action = actionOf(evaluated);
    if (!action || 'argv' in action) throw new Error('expected a fresh-invocation action');
    expect(action).toMatchObject({ kind: 'fresh-execution-invocation', resend_allowed: false, baseline: 'github-reconciled' });
    return action;
  }

  it('maps terminals 09 and 13 (not-sent, send_count 0) to one fresh invocation, never producer_contract_defect', () => {
    for (const record of [terminal09, terminal13]) {
      const evaluated = classifyExecuteIssueManagerRecord(record, context);
      expect(evaluated.exitCode).toBe(3);
      expect(evaluated.result.cause).toBe('execute_fresh_invocation');
      expect(evaluated.result.cause).not.toBe('producer_contract_defect');
      expect(freshAction(evaluated).chat).toBe('same-if-loadable-else-new');
    }
  });

  it('keeps a never-sent turn recoverable without the coordinator, with or without a retained CDP', () => {
    const bare = { ...context, cdp: undefined, conversationUrl: undefined };
    for (const record of [terminal09, terminal13]) {
      const evaluated = classifyExecuteIssueManagerRecord(record, bare);
      expect(evaluated.exitCode).toBe(3);
      expect(evaluated.result).not.toHaveProperty('pause');
      freshAction(evaluated);
    }
  });

  it('does not treat a possibly sent zero-count turn as never sent', () => {
    for (const extra of [{ send_attempted: true }, { delivery: 'possibly-delivered' }, { send_count: 1 }]) {
      const evaluated = classifyExecuteIssueManagerRecord({ ...terminal13, ...extra }, context);
      expect(evaluated.exitCode).toBe(5);
      expect(evaluated.result.cause).toBe('producer_contract_defect');
    }
  });

  it('maps terminal 12 (landed dead_turn_page_evidence) to one new chat with the GitHub-reconciled baseline', () => {
    const evaluated = classifyExecuteIssueManagerRecord(terminal12, context);
    expect(evaluated.exitCode).toBe(3);
    expect(evaluated.result.cause).toBe('execute_fresh_invocation_new_chat');
    expect(freshAction(evaluated).chat).toBe('new');
    // A no_reply with another cause keeps the read-only owned-turn observation.
    const other = classifyExecuteIssueManagerRecord({ ...terminal12, cause: 'observation_exhausted_no_resend' }, context);
    expect(expectReadOnly(other).kind).toBe('execute-observe-owned-turn');
  });

  it('maps conversation_length_limit, before or after Send, to one new chat', () => {
    for (const send_count of [0, 1]) {
      const evaluated = classifyExecuteIssueManagerRecord(turn('recovery_required', {
        scope: send_count ? 'conversation' : 'invocation', cause: 'conversation_length_limit', send_count,
      }), context);
      expect(evaluated.exitCode).toBe(3);
      expect(evaluated.result.cause).toBe('execute_fresh_invocation_new_chat');
      expect(freshAction(evaluated).chat).toBe('new');
    }
  });

  it('still fails an unknown recovery_required cause that was possibly sent', () => {
    const evaluated = classifyExecuteIssueManagerRecord(turn('recovery_required', {
      scope: 'invocation', cause: 'unknown_wall', send_count: 1,
    }), context);
    expect(evaluated.exitCode).toBe(5);
  });
});
