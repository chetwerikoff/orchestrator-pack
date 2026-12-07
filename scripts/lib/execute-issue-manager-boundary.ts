import { TURN_STATES, type TurnResultV1, type TurnState } from '../chatgpt-browser-turn/contracts.ts';
import { isAbsolute } from 'node:path';
import { configuredProfileKey } from '../chatgpt-browser-turn/storage-common.ts';
import { isSupportedChatGptConversationUrl } from '../chatgpt-browser-turn/state-light-cancellation.ts';
import { freshObservationRecoveryAction, isObservationRecoveryCause, originalInvocationHarvestArgv, renderObservationHarvest } from '../chatgpt-browser-turn/state-light-turn-base.ts';
import { COMPLETION_MODE, TERMINAL_SCHEMA } from '../flow-manager-long-running-child.ts';
import {
  projectExecutionRecoveryInspect,
  type ExecutionRecoveryInspectEvidence,
  type ProbeStatus,
} from '../browser-gpt-page-probe.ts';
import {
  MANAGER_NEXT_ACTION_KINDS,
  managerExternalPauseResult,
  managerNextAction,
  managerRecoverableResult,
  managerTerminalResult,
  validateManagerNextAction,
  type ManagerActionBinding,
  type ManagerExternalPauseCause,
  type ManagerNextAction,
  evaluateManagerBoundary,
  type ManagerBoundaryEvaluation,
} from './manager-boundary-result.ts';
import {
  SMOKE_REPORT_MARKER,
  SMOKE_REPORT_PRODUCER,
  isWorkerSmokeCauseFamily,
  isWorkerSmokeScenarioCauseFamily,
  normalizeSmokeReport,
  smokeResultForWorkerSmokeCauseFamily,
  type SmokeReport,
} from './worker-smoke-core-base.ts';

export const EXECUTE_ISSUE_PHASES = ['implementation', 'review', 'fixer', 'smoke'] as const;
// Mirrors PACK_GPT_REVIEW_RESULT_SCHEMA in scripts/pack-gpt-review.ts without
// importing the review runtime into this classifier.
export const PACK_GPT_REVIEW_RESULT_SCHEMA = 'pack-gpt-review-result/v1';
const SUPPORTED_PRODUCER_SCHEMAS: ReadonlySet<unknown> = new Set([
  'turn-result/v1', 'browser-gpt-page-probe/v1', PACK_GPT_REVIEW_RESULT_SCHEMA, SMOKE_REPORT_MARKER, TERMINAL_SCHEMA,
]);
export type ExecuteIssuePhase = typeof EXECUTE_ISSUE_PHASES[number];

type ClassificationClass = 'completed' | 'recoverable' | 'external_pause' | 'contract_defect' | 'conditional';

/** Reserved execute-Issue product causes that enter Product-error recovery (GitHub-first). */
const GITHUB_FIRST_RECOVERY_CAUSES: ReadonlySet<string> = new Set([
  'message_delivery_timed_out',
  'product_network_error',
  'message_stream_error',
  'stream_recovery_polling_timed_out',
  'product_error_banner',
]);

export const EXECUTE_ISSUE_TURN_CLASSIFICATION = {
  ok: 'completed',
  input_invalid: 'conditional',
  quota: 'external_pause',
  rate_limit: 'recoverable',
  challenge: 'external_pause',
  login: 'external_pause',
  stream_timeout: 'recoverable',
  send_failed: 'recoverable',
  no_reply: 'recoverable',
  chrome_not_running: 'external_pause',
  driver_error: 'conditional',
  profile_mismatch: 'conditional',
  recovery_required: 'conditional',
  orphaned_fresh_turn: 'recoverable',
  ui_contract_mismatch: 'conditional',
  foreign_activity: 'external_pause',
  observation_uncertain: 'recoverable',
  output_conflict: 'external_pause',
  conversation_busy: 'recoverable',
  profile_busy: 'recoverable',
  incompatible_record: 'conditional',
  reply_incomplete: 'recoverable',
} as const satisfies Record<TurnState, ClassificationClass>;

export const EXECUTE_ISSUE_PROBE_CLASSIFICATION = {
  ok: 'conditional',
  not_found: 'recoverable',
  ambiguous: 'external_pause',
  stale_node: 'recoverable',
  unsafe_output: 'contract_defect',
  surface_unknown: 'recoverable',
  unavailable: 'conditional',
  export_failed: 'recoverable',
  cleanup_failed: 'recoverable',
  input_invalid: 'conditional',
} as const satisfies Record<ProbeStatus, ClassificationClass>;

export interface ExecuteIssueManagerBoundaryContext {
  repository: string;
  issueNumber: number;
  sourceRevision: string;
  phase: ExecuteIssuePhase;
  productionArgv: readonly string[];
  cdp?: string;
  targetId?: string;
  conversationUrl?: string;
  profile?: string;
  invocationId?: string;
  prNumber?: number;
  headSha?: string;
}

type JsonRecord = Record<string, unknown>;

function record(value: unknown): JsonRecord | null {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as JsonRecord
    : null;
}

function text(value: unknown): string {
  return typeof value === 'string' ? value.trim() : '';
}

function evidence(value: unknown): string {
  try {
    const serialized = JSON.stringify(value);
    return serialized && serialized !== '{}' ? serialized : 'execute-Issue producer result';
  } catch {
    return 'execute-Issue producer result';
  }
}

function actionBinding(context: ExecuteIssueManagerBoundaryContext): ManagerActionBinding {
  return {
    repository: context.repository,
    issueNumber: context.issueNumber,
    sourceRevision: context.sourceRevision,
    stage: ('execute:' + context.phase) as ManagerActionBinding['stage'],
  };
}

function conversationUrlFromTurn(value: JsonRecord): string {
  const id = text(value.conversation_id);
  return id ? 'https://chatgpt.com/c/' + encodeURIComponent(id) : '';
}

function nestedPageUrl(value: JsonRecord): string {
  const snapshot = record(value.snapshot);
  return snapshot ? text(snapshot.page_url) : '';
}

function hasIdentity(context: ExecuteIssueManagerBoundaryContext): boolean {
  return context.profile !== undefined || context.invocationId !== undefined;
}

function observeAction(
  context: ExecuteIssueManagerBoundaryContext,
  producerRecord: JsonRecord,
 ): ManagerNextAction | null {
  const cdp = text(context.cdp);
  if (!cdp) return null;
  const profile = text(context.profile);
  const invocationId = text(context.invocationId);
  const identityPresent = hasIdentity(context);
  if (identityPresent && (!profile || !invocationId)) return null;
  const targetId = text(context.targetId) || text(producerRecord.target_id);
  const conversationUrl = text(context.conversationUrl)
    || nestedPageUrl(producerRecord)
    || conversationUrlFromTurn(producerRecord);
  if (!targetId && !conversationUrl) return null;

  const argv = [
    'node',
    '--experimental-strip-types',
    'scripts/browser-gpt-page-probe.ts',
    'inspect',
    '--cdp',
    cdp,
    ...(targetId ? ['--target-id', targetId] : ['--url', conversationUrl]),
    ...(identityPresent ? ['--profile', profile, '--invocation-id', invocationId] : []),
  ];
  return managerNextAction({
    kind: 'execute-observe-owned-turn',
    binding: actionBinding(context),
    argv,
  });
}

function censusAction(context: ExecuteIssueManagerBoundaryContext): ManagerNextAction | null {
  const cdp = text(context.cdp);
  if (!cdp) return null;
  return managerNextAction({
    kind: 'execute-observe-owned-turn',
    binding: actionBinding(context),
    argv: [
      'node',
      '--experimental-strip-types',
      'scripts/browser-gpt-page-probe.ts',
      'list',
      '--cdp',
      cdp,
    ],
  });
}

/** The fixer phase is the PR author: its trusted original-bound target is the manager's bound PR. */
function boundPrNumber(context: ExecuteIssueManagerBoundaryContext): number | undefined {
  const raw = context.prNumber;
  return context.phase === 'fixer' && Number.isSafeInteger(raw) && raw! >= 1 ? raw : undefined;
}

// Inventory-listed read-only forms only (scripts/lib/gh-inventory-match.mjs); never `issue view --json state,body`.
function githubFirstAction(context: ExecuteIssueManagerBoundaryContext): ManagerNextAction {
  const pr = boundPrNumber(context);
  return managerNextAction({
    kind: 'execute-github-first-read-only',
    binding: actionBinding(context),
    argv: pr !== undefined
      ? ['scripts/gh', 'pr', 'view', String(pr), '--json', 'number,state,headRefOid,headRefName,headRepository']
      : ['scripts/gh', 'issue', 'view', String(context.issueNumber), '--json', 'state,title,body,closedAt'],
  });
}

function runnerReadOnlyAction(
  context: ExecuteIssueManagerBoundaryContext,
  producerRecord: JsonRecord,
 ): ManagerNextAction | null {
  // The manager's bound PR is the only read target. A producer-supplied PR
  // may be missing in older results but must never override or contradict it.
  const raw = context.prNumber;
  if (!Number.isSafeInteger(raw) || raw! < 1
    || (producerRecord.prNumber !== undefined && producerRecord.prNumber !== raw)) return null;
  return managerNextAction({
    kind: 'execute-review-runner-read-only',
    binding: actionBinding(context),
    argv: [
      'scripts/gh',
      'pr',
      'view',
      String(raw),
      '--json',
      'number,headRefOid,baseRefName,state',
    ],
  });
}

function normalizeCommandToken(value: string): string {
  return value.replaceAll('\\', '/').replace(/^\.\//u, '');
}

export function isExecuteIssueReadOnlyArgv(argv: readonly string[]): boolean {
  if (argv.length === 0) return false;
  if (argv.some((part) => part === '--new-chat' || /fresh[-_ ]conversation|replacement[-_ ]send/u.test(part))) {
    return false;
  }
  const normalized = argv.map(normalizeCommandToken);

  const probePrefix = [
    'node',
    '--experimental-strip-types',
    'scripts/browser-gpt-page-probe.ts',
  ];
  if (probePrefix.every((part, index) => normalized[index] === part)) {
    const operation = normalized[probePrefix.length];
    return (operation === 'inspect' || operation === 'list')
      && !normalized.includes('--open-if-missing');
  }

  if (normalized[0] === 'scripts/gh') {
    return (normalized[1] === 'issue' || normalized[1] === 'pr')
      && normalized[2] === 'view';
  }
  return false;
}

function boundary(
  context: ExecuteIssueManagerBoundaryContext,
  producer: string,
  produce: () => unknown,
 ): ManagerBoundaryEvaluation {
  return evaluateManagerBoundary({
    producer,
    currentArgv: context.productionArgv,
    produce,
  });
}

function completed(
  context: ExecuteIssueManagerBoundaryContext,
  producer: string,
  cause: string,
  verdict?: 'PASS' | 'FAIL',
 ): ManagerBoundaryEvaluation {
  return boundary(context, producer, () => managerTerminalResult({
    ok: true,
    cause,
    ...(verdict ? { verdict } : {}),
  }));
}

function recoverable(
  context: ExecuteIssueManagerBoundaryContext,
  producer: string,
  cause: string,
  nextAction: ManagerNextAction,
  blocker?: string,
 ): ManagerBoundaryEvaluation {
  return boundary(context, producer, () => managerRecoverableResult({
    cause,
    ...(blocker ? { blocker } : {}),
    nextAction,
  }));
}

function pause(
  context: ExecuteIssueManagerBoundaryContext,
  producer: string,
  cause: ManagerExternalPauseCause,
  producerRecord: unknown,
  remedy: string,
  nextAction?: ManagerNextAction,
  wakeOwner?: 'orchestrator_watcher',
 ): ManagerBoundaryEvaluation {
  return boundary(context, producer, () => managerExternalPauseResult({
    cause,
    remedy,
    resumeWhen: { coordinator: true },
    evidence: evidence(producerRecord),
    ...(nextAction ? { nextAction } : {}),
    ...(wakeOwner ? { wakeOwner } : {}),
  }));
}

function defect(
  context: ExecuteIssueManagerBoundaryContext,
  producer: string,
  detail: string,
 ): ManagerBoundaryEvaluation {
  return boundary(context, producer, () => {
    throw new Error('execute-Issue producer contract defect: ' + detail);
  });
}

function recoverObservation(
  context: ExecuteIssueManagerBoundaryContext,
  producer: string,
  producerRecord: JsonRecord,
  cause: string,
 ): ManagerBoundaryEvaluation {
  const nextAction = observeAction(context, producerRecord);
  if (nextAction) return recoverable(context, producer, cause, nextAction);
  if (hasIdentity(context)) {
    return defect(context, producer, 'identity-bound observation requires an exact inspect target');
  }
  const census = censusAction(context);
  return census
    ? recoverable(context, producer, cause, census)
    : defect(context, producer, 'read-only observation requires a retained CDP surface');
}

// #2907: a settled but cut reply needs one continuation turn in the same chat. The read-only
// observation boundary cannot send, so it pauses with the producer's continuation step instead of
// reobserving or accepting the partial text.
function incompleteReplyPause(
  context: ExecuteIssueManagerBoundaryContext,
  producer: string,
  value: JsonRecord,
 ): ManagerBoundaryEvaluation {
  return pause(
    context,
    producer,
    'external:content_authority_conflict',
    value,
    text(value.next_action)
      || 'the reply was cut short: send one continuation turn in the same chat; do not open a fresh chat or resend the original prompt',
  );
}

function externalCauseFromText(value: string): ManagerExternalPauseCause | null {
  const lower = value.toLowerCase();
  if (/chrome|cdp|browser unavailable|browser_not_running/u.test(lower)) return 'external:chrome_not_running';
  if (/login|sign[- ]?in|challenge|authentication/u.test(lower)) return 'external:login_required';
  if (/quota|429|rate.?limit/u.test(lower)) return 'external:quota_exhausted';
  if (/permission|forbidden|\b403\b/u.test(lower)) return 'external:permission_denied';
  if (/github|\b50[234]\b|http\s*5\d\d/u.test(lower)) return 'external:github_unavailable';
  return null;
}

function readOnlyCorrectionCause(value: string): boolean {
  return /(inspect|observation|target|conversation|cdp).*(argument|option|identity)|(?:argument|option).*(inspect|observation|target|conversation|cdp)/iu.test(value);
}

// A retained manager identity authorizes a selected-Issue read, not Send or
// attribution of a GitHub effect to the inspected Browser-GPT invocation.
function exactRetainedIssueIdentity(value: JsonRecord, context: ExecuteIssueManagerBoundaryContext): boolean {
  if (!text(context.profile) || !text(context.invocationId)
    || !/^[^\s/]+\/[^\s/]+$/u.test(text(context.repository))
    || !Number.isSafeInteger(context.issueNumber) || context.issueNumber <= 0) return false;
  for (const [key, expected] of [
    ['configured_profile_key', context.profile], ['profile', context.profile],
    ['invocation_id', context.invocationId], ['invocationId', context.invocationId],
    ['repository', context.repository], ['repository_full_name', context.repository],
  ] as const) {
    if (value[key] !== undefined && text(value[key]) !== text(expected)) return false;
  }
  for (const key of ['issue_number', 'issueNumber']) {
    if (value[key] !== undefined && value[key] !== context.issueNumber) return false;
  }
  return true;
}

// The driver's own cause for ChatGPT's conversation-length page (ui-adapter.ts).
const CONVERSATION_LENGTH_LIMIT_CAUSE = 'conversation_length_limit';

/**
 * One fresh invocation of the same task. The chat is the same one only when it
 * can still take a turn; a dead or maximum-length chat gets a new chat with the
 * GitHub-reconciled baseline. Never a resend, never producer repair.
 */
function freshInvocation(
  context: ExecuteIssueManagerBoundaryContext,
  producer: string,
  cause: string,
  chat: 'new' | 'same-if-loadable-else-new',
 ): ManagerBoundaryEvaluation {
  return boundary(context, producer, () => managerRecoverableResult({
    cause,
    nextAction: {
      kind: 'fresh-execution-invocation', producer, resend_allowed: false, chat, baseline: 'github-reconciled',
    },
  }));
}

function retainedLaunchOption(context: ExecuteIssueManagerBoundaryContext, flag: string): string {
  const argv = context.productionArgv;
  const i = argv.indexOf(flag);
  if (i < 0 || i !== argv.lastIndexOf(flag)) return '';
  const arg = argv[i + 1];
  return arg && !arg.startsWith('--') ? arg : '';
}

/** #2942: the caller retains original launch inputs; producer prose is never executed. */
function observationRecovery(
  value: JsonRecord, context: ExecuteIssueManagerBoundaryContext, producer: string,
): ManagerBoundaryEvaluation | null {
  if (!isObservationRecoveryCause(text(value.cause))
    || (context.phase !== 'implementation' && context.phase !== 'fixer')) return null;
  const invocation = text(context.invocationId);
  if (!invocation || value.invocation_id !== invocation) return null;
  const originalOption = (flag: string): string => retainedLaunchOption(context, flag);
  const profile = originalOption('--profile');
  const cdp = originalOption('--cdp');
  const output = originalOption('--output');
  const boundInvocation = originalOption('--invocation-id');
  const issue = originalOption('--bound-issue');
  const repo = originalOption('--repo');
  const pr = originalOption('--pr');
  const issueMatches = issue === context.repository + '#' + context.issueNumber && !repo && !pr;
  const prMatches = !issue && repo === context.repository && Number.isSafeInteger(context.prNumber)
    && Number(context.prNumber) > 0 && pr === String(context.prNumber);
  const targetMatches = prMatches || (context.phase === 'implementation' && issueMatches);
  if (!targetMatches || boundInvocation !== invocation || !isAbsolute(profile)
    || !isAbsolute(output) || cdp !== text(context.cdp)) return null;
  const profileKey = configuredProfileKey(profile, cdp);
  if (value.configured_profile_key !== profileKey
    || (context.profile !== profile && context.profile !== profileKey)) return null;
  const url = text(value.conversation_id);
  const argv = originalInvocationHarvestArgv(cdp, profile, invocation, output);
  if (isSupportedChatGptConversationUrl(url)) {
    if (value.next_action !== renderObservationHarvest(argv)) {
      return pause(context, producer, 'external:content_authority_conflict', value,
        'restore the original invocation harvest inputs without guessing');
    }
    return recoverable(context, producer, 'execute_owned_turn_harvest', managerNextAction({
      kind: 'execute-harvest-owned-turn', binding: actionBinding(context), argv,
    }));
  }
  // No owned usable locator was projected. The existing stage constructs a
  // new live-target prompt, not a replay of the original argv or input bytes.
  const expectedAction = freshObservationRecoveryAction(prMatches
    ? { kind: 'pr', repo: context.repository, number: context.prNumber! }
    : { kind: 'issue', repo: context.repository, number: context.issueNumber });
  if (value.next_action !== expectedAction) {
    return pause(context, producer, 'external:content_authority_conflict', value,
      'restore the selected observation recovery action and original stage target without guessing');
  }
  return freshInvocation(context, producer, 'execute_fresh_invocation_new_chat', 'new');
}

/** Consume only the named terminal projection from an exact retained launch.
 * Existing foreign, success and unrelated incident envelope handling is not widened. */
function classifyObservationTerminal(
  value: JsonRecord, context: ExecuteIssueManagerBoundaryContext,
): ManagerBoundaryEvaluation {
  // The envelope is input evidence, not a new manager action producer.
  // Keep the boundary identity for both rejection and recovery projection.
  const producer = 'execute-issue-manager-boundary';
  const option = (flag: string) => retainedLaunchOption(context, flag);
  const profile = option('--profile');
  const cdp = option('--cdp');
  const receipt = option('--handoff-receipt');
  const run = option('--run-identity');
  const attempt = option('--attempt-identity');
  const invocation = option('--invocation-id');
  const deadlineLanded = value.turn_result_cause === 'post_send_absolute_deadline_elapsed'
    && value.delivery === 'landed';
  const validOutcome = deadlineLanded
    ? value.lifecycle_outcome === 'recoverable' && value.incident === undefined && value.send_count === 1
    : value.lifecycle_outcome === 'incident' && value.incident === 'child_turn_state:observation_uncertain'
      && ['POSSIBLY_DELIVERED', 'landed', 'not-sent'].includes(String(value.delivery));
  const validLocator = value.recovery_available === true
    ? isSupportedChatGptConversationUrl(text(value.conversation_locator))
    : value.recovery_available === false && value.conversation_locator === undefined;
  if (!validOutcome || !validLocator || value.completion_mode !== COMPLETION_MODE
    || value.turn_result_state !== 'observation_uncertain'
    || !isObservationRecoveryCause(text(value.turn_result_cause))
    || !run || !attempt || !invocation || !isAbsolute(receipt)
    || value.run_identity !== run || value.attempt_identity !== attempt
    || value.handoff_receipt_path !== receipt || value.observed_invocation_id !== invocation
    || invocation !== context.invocationId || !profile || !cdp
    || !['launcher_started_at', 'handoff_committed_at', 'terminal_at'].every((key) =>
      Number.isFinite(Date.parse(text(value[key]))))) {
    return defect(context, producer, TERMINAL_SCHEMA + ': not an exact named observation recovery terminal for the retained launch');
  }
  const recovery = observationRecovery({
    ...value,
    cause: value.turn_result_cause,
    invocation_id: invocation,
    configured_profile_key: configuredProfileKey(profile, cdp),
    conversation_id: value.conversation_locator,
  }, context, producer);
  return recovery ?? defect(context, producer, TERMINAL_SCHEMA + ': retained execute stage or original launch inputs do not match the terminal');
}

/** Not-sent: no Send was made or attempted, so a fresh invocation cannot duplicate one. */
function neverSent(value: JsonRecord): boolean {
  return value.send_count === 0
    && value.send_attempted !== true
    && (value.delivery === undefined || value.delivery === 'not-sent');
}

function classifyTurn(
  value: JsonRecord,
  context: ExecuteIssueManagerBoundaryContext,
 ): ManagerBoundaryEvaluation {
  const producer = 'chatgpt-browser-turn-record/v1';
  const state = value.state;
  if (!TURN_STATES.includes(state as TurnState)) {
    return defect(context, producer, 'unknown turn state ' + String(state));
  }
  const turn = value as unknown as TurnResultV1;
  switch (turn.state) {
    case 'ok':
      return completed(context, producer, 'execute_turn_completed');
    case 'quota':
      return pause(context, producer, 'external:quota_exhausted', value, 'restore ChatGPT quota, then resume the same execute-Issue Dispatch');
    case 'challenge':
    case 'login':
      return pause(context, producer, 'external:login_required', value, 'restore the authenticated ChatGPT surface, then resume the same execute-Issue Dispatch');
    case 'chrome_not_running':
      return pause(context, producer, 'external:chrome_not_running', value, 'restore the retained Chrome/CDP surface, then resume the same execute-Issue Dispatch');
    case 'foreign_activity':
    case 'output_conflict':
      return pause(context, producer, 'external:content_authority_conflict', value, 'resolve the content-authority conflict, then resume the same execute-Issue Dispatch');
    case 'observation_uncertain': {
      const recovery = observationRecovery(value, context, producer);
      if (recovery) return recovery;
      if (exactRetainedIssueIdentity(value, context)) {
        return recoverable(context, producer, 'execute_github_first_reconciliation', githubFirstAction(context));
      }
      return text(context.cdp)
        ? recoverObservation(context, producer, value, 'execute_owned_turn_reobserve')
        : pause(
          context,
          producer,
          'external:chrome_not_running',
          value,
          'restore the retained Chrome/CDP surface, then resume the same execute-Issue Dispatch',
        );
    }
    case 'no_reply':
      // A landed turn whose page shows no reply and no generation is dead: one new chat.
      if (turn.cause === 'dead_turn_page_evidence') {
        return freshInvocation(context, producer, 'execute_fresh_invocation_new_chat', 'new');
      }
      return recoverObservation(context, producer, value, 'execute_owned_turn_reobserve');
    case 'stream_timeout':
    case 'conversation_busy':
    case 'profile_busy':
    case 'send_failed':
      return recoverObservation(context, producer, value, 'execute_owned_turn_reobserve');
    case 'reply_incomplete':
      return incompleteReplyPause(context, producer, value);
    case 'rate_limit':
      return exactRetainedIssueIdentity(value, context)
        ? recoverable(context, producer, 'execute_github_first_reconciliation', githubFirstAction(context))
        : recoverObservation(context, producer, value, 'execute_owned_turn_reobserve');
    case 'orphaned_fresh_turn': {
      const action = observeAction(context, value);
      if (action) return recoverable(context, producer, 'execute_owned_conversation_reconcile', action);
      if (hasIdentity(context)) {
        return defect(context, producer, 'identity-bound observation requires an exact inspect target');
      }
      const census = censusAction(context);
      return census
        ? recoverable(context, producer, 'execute_owned_conversation_reconcile', census)
        : pause(
          context,
          producer,
          'external:chrome_not_running',
          value,
          'restore the retained Chrome/CDP surface so the orphaned fresh turn can be reconciled read-only',
        );
    }
    case 'profile_mismatch':
    case 'incompatible_record': {
      const action = observeAction(context, value);
      if (action) return recoverable(context, producer, 'execute_owned_turn_identity_reobserve', action);
      return pause(
        context,
        producer,
        text(context.cdp) ? 'external:content_authority_conflict' : 'external:chrome_not_running',
        value,
        'restore the retained profile/CDP/conversation identity without guessing, then resume the same execute-Issue Dispatch',
      );
    }
    case 'recovery_required':
      if (
        turn.scope === 'conversation'
        && GITHUB_FIRST_RECOVERY_CAUSES.has(String(turn.cause))
      ) {
        return recoverable(
          context,
          producer,
          'execute_github_first_reconciliation',
          githubFirstAction(context),
        );
      }
      if (turn.scope === 'blocking_domain') {
        const external = externalCauseFromText(turn.cause);
        if (external === 'external:login_required' || external === 'external:quota_exhausted') {
          return pause(context, producer, external, value, 'clear the observed blocking-domain wall, then resume the same execute-Issue Dispatch');
        }
      }
      if (turn.cause === CONVERSATION_LENGTH_LIMIT_CAUSE) {
        return freshInvocation(context, producer, 'execute_fresh_invocation_new_chat', 'new');
      }
      if (neverSent(value)) {
        return freshInvocation(context, producer, 'execute_fresh_invocation', 'same-if-loadable-else-new');
      }
      return defect(context, producer, 'unsupported recovery_required scope/cause combination');
    case 'input_invalid':
      if (readOnlyCorrectionCause(turn.cause)) {
        const action = observeAction(context, value);
        if (action) return recoverable(context, producer, 'execute_read_only_argument_correction', action);
      }
      return defect(context, producer, 'input_invalid does not identify a safe read-only observation correction');
    case 'ui_contract_mismatch':
    case 'driver_error':
      if (readOnlyCorrectionCause(turn.cause)) {
        const action = observeAction(context, value);
        if (action) return recoverable(context, producer, 'execute_read_only_driver_observation_correction', action);
      }
      if (neverSent(value)) {
        return freshInvocation(context, producer, 'execute_fresh_invocation', 'same-if-loadable-else-new');
      }
      return defect(context, producer, turn.state + ' requires producer repair rather than send authority');
  }
}

function executionRecoveryInspect(value: JsonRecord): ExecutionRecoveryInspectEvidence | null {
  const embedded = record(value.execution_recovery_inspect);
  if (embedded) {
    if (embedded.reason === 'ambiguous_marker') {
      return embedded as unknown as ExecutionRecoveryInspectEvidence;
    }
    const generation = embedded.generation_in_progress;
    if (generation === true || generation === false || generation === 'unknown') {
      return embedded as unknown as ExecutionRecoveryInspectEvidence;
    }
  }
  if (!Object.prototype.hasOwnProperty.call(value, 'execution_recovery_evidence')) return null;
  return projectExecutionRecoveryInspect(value);
}

// An error-shaped target_not_found probe cannot prove ownership by itself.
// Use the retained manager inspect binding; supplied conflicting echoes fail closed.
function trustedMissingInspectTarget(
  value: JsonRecord,
  context: ExecuteIssueManagerBoundaryContext,
): boolean {
  if (value.operation !== 'inspect' || text(value.reason) !== 'target_not_found'
    || !text(context.profile) || !text(context.invocationId)
    || (!text(context.targetId) && !text(context.conversationUrl))
    || value.identity_bound === false) return false;
  for (const [field, expected] of [
    ['profile', context.profile],
    ['invocation_id', context.invocationId],
    ['invocationId', context.invocationId],
    ['target_id', context.targetId],
    ['targetId', context.targetId],
    ['conversation_url', context.conversationUrl],
    ['conversationUrl', context.conversationUrl],
  ] as const) {
    if (value[field] !== undefined
      && (!text(expected) || text(value[field]) !== text(expected))) return false;
  }
  return true;
}

function classifyProbe(
  value: JsonRecord,
  context: ExecuteIssueManagerBoundaryContext,
 ): ManagerBoundaryEvaluation {
  const producer = 'browser-gpt-page-probe/v1';
  const status = value.status as ProbeStatus;
  if (!Object.prototype.hasOwnProperty.call(EXECUTE_ISSUE_PROBE_CLASSIFICATION, status)) {
    return defect(context, producer, 'unknown probe status ' + String(value.status));
  }
  const reason = text(value.reason);
  switch (status) {
    case 'ok': {
      if (value.operation === 'harvest'
        && (value.reply_state === 'reply_incomplete' || value.reply_complete === false)) {
        return incompleteReplyPause(context, producer, value);
      }
      // Only harvest commits an owned invocation's assistant reply. Its producer
      // reads the record by profile/invocation; the envelope has no identity echo.
      // Require the retained manager pair and the committed harvest result.
      if (value.operation === 'harvest'
        && text(context.profile) && text(context.invocationId)
        && value.harvested === true
        && value.classifier === 'completed'
        && value.observation_phase === 'harvested'
        && record(value.node)?.role === 'assistant'
        && text(value.output)
        && typeof value.byte_length === 'number'
        && Number.isSafeInteger(value.byte_length) && value.byte_length >= 0
        && /^[0-9a-f]{64}$/u.test(text(value.sha256))) {
        return completed(context, producer, 'execute_probe_observation_completed');
      }
      if (value.operation !== 'inspect') {
        // A list/liveness census, an export, or an unharvested/unknown reply
        // cannot settle the incumbent. Do not recommend repeating the same
        // unbound census when no exact owned inspect target can be retained.
        const action = observeAction(context, value);
        return action
          ? recoverable(context, producer, 'execute_probe_reobserve', action)
          : pause(
            context, producer, 'external:content_authority_conflict', value,
            'recover the retained exact owned target/profile/invocation via the existing supervisor path; do not send',
          );
      }
      const inspect = executionRecoveryInspect(value);
      if (value.identity_bound === true && value.observation_phase === 'sent_unharvested'
        && inspect?.reason === 'no_owned_prompt' && inspect.generation_in_progress === false
        && inspect.owned_user_turn_key === null && inspect.candidate_assistant_turn_key === null
        && exactRetainedIssueIdentity(value, context)) {
        return recoverable(context, producer, 'execute_github_first_reconciliation', githubFirstAction(context));
      }
      if (inspect?.reason === 'ambiguous_marker') {
        return pause(
          context,
          producer,
          'external:content_authority_conflict',
          value,
          'resolve the ambiguous owned-marker authority before any replacement send',
        );
      }
      if (
        GITHUB_FIRST_RECOVERY_CAUSES.has(String(inspect?.cause))
        && inspect?.generation_in_progress === false
      ) {
        return recoverable(context, producer, 'execute_github_first_reconciliation', githubFirstAction(context));
      }
      // A page-wide Stop/generating signal does not attribute the active turn.
      // Hand the exact retained invocation to its existing coordinator-owned
      // observation episode instead of recommending the just-executed inspect.
      if (
        inspect?.generation_in_progress === true
        && value.identity_bound === true
        && text(context.cdp) && text(context.profile) && text(context.invocationId)
        && (text(context.targetId) || text(context.conversationUrl))
        && (!text(context.targetId) || text(value.target_id) === text(context.targetId))
        && (value.profile === undefined || text(value.profile) === text(context.profile))
        && (value.invocation_id === undefined || text(value.invocation_id) === text(context.invocationId))
      ) {
        // The probe loads the original marker from the retained profile/invocation pair.
        // An owned user turn plus no candidate assistant is safe to reobserve, but the
        // page-wide generating control cannot attribute the active generation to it.
        const ownedUnsettled = value.observation_phase === 'sent_unharvested'
          && typeof inspect.owned_user_turn_key === 'string'
          && inspect.owned_user_turn_key.trim().length > 0
          && inspect.candidate_assistant_turn_key === null;
        const nextAction = ownedUnsettled ? observeAction(context, value) : null;
        return pause(
          context, producer, 'external:content_authority_conflict', value,
          (nextAction ? 'The existing orchestrator watcher owns the wake; wait for that wake before rerunning only the retained read-only nextAction.argv. ' : '')
          + 'preserve this exact unsettled invocation and its original single 1_800_000 ms post-checkpoint observation episode (never reset it); on an existing coordinator wake use only the caller-retained Task/Run/attempt/receipt-bound finite wait within the remaining budget, when its original receipt is trustworthy; harvest only after exact-owned attributable settlement; on exhaustion or missing original waiter/receipt keep the Dispatch nonterminal for existing supervisor recovery; the page-wide generation signal does not prove the incumbent is generating; do not send, replace, or create a wake',
          nextAction ?? undefined,
          nextAction ? 'orchestrator_watcher' : undefined,
        );
      }
      // Any other still-generating inspect is a pause: no immediate argv (never the just-executed
      // inspect again, never a GitHub-first read while generating, never an invented wake).
      if (inspect?.generation_in_progress === true) {
        return pause(
          context, producer, 'external:content_authority_conflict', value,
          'the Page is still generating and this inspect cannot attribute it to the retained invocation; '
          + 'on the next existing coordinator/watcher wake, run only the exact-original read-only inspect of the retained '
          + 'profile/invocation/target (or the original owner wait on its receipt); do not send, replace, Stop or create a wake',
        );
      }
      if (inspect) {
        return recoverObservation(context, producer, value, 'execute_owned_turn_reobserve');
      }
      // A successful inspect transport without owned recovery evidence is not settlement.
      return recoverObservation(context, producer, value, 'execute_probe_observation_unavailable');
    }
    case 'not_found':
      if (reason === 'target_not_found') {
        if (trustedMissingInspectTarget(value, context)) {
          return recoverable(context, producer, 'execute_github_first_reconciliation', githubFirstAction(context));
        }
        // Missing CDP target is not owned-page death; do not retry that target blindly.
        if (hasIdentity(context)) {
          return pause(context, producer, 'external:content_authority_conflict', value,
            'recover the retained exact profile/invocation/target binding before further owned observation');
        }
        const census = censusAction(context);
        return census
          ? recoverable(context, producer, 'execute_probe_target_unavailable', census)
          : pause(context, producer, 'external:chrome_not_running', value,
            'restore CDP for a distinct read-only census; preserve the incumbent invocation');
      }
      return recoverObservation(context, producer, value, 'execute_probe_reobserve');
    case 'stale_node':
    case 'surface_unknown':
    case 'export_failed':
    case 'cleanup_failed':
      return recoverObservation(context, producer, value, 'execute_probe_reobserve');
    case 'ambiguous':
      return pause(
        context,
        producer,
        'external:content_authority_conflict',
        value,
        'resolve the ambiguous probe ownership before any replacement send',
      );
    case 'unsafe_output':
      return defect(
        context,
        producer,
        'unsafe_output probe envelope cannot authorize manager continuation: ' + evidence(value),
      );
    case 'unavailable': {
      const external = externalCauseFromText(reason);
      if (external === 'external:chrome_not_running' || external === 'external:login_required') {
        return pause(context, producer, external, value, 'restore the unavailable external observation surface, then resume the same execute-Issue Dispatch');
      }
      return recoverObservation(context, producer, value, 'execute_probe_reobserve');
    }
    case 'input_invalid':
      if (readOnlyCorrectionCause(reason)) {
        const action = observeAction(context, value);
        if (action) return recoverable(context, producer, 'execute_read_only_probe_argument_correction', action);
      }
      return defect(context, producer, 'input_invalid probe envelope lacks a safe read-only correction');
  }
}

function structuredNextAction(value: unknown): ManagerNextAction | null {
  if (validateManagerNextAction(value).length > 0) return null;
  const action = value as ManagerNextAction;
  return (MANAGER_NEXT_ACTION_KINDS as readonly string[]).includes(action.kind) ? action : null;
}

const WORKER_SMOKE_EXTERNAL_CAUSES: Readonly<Record<string, ManagerExternalPauseCause>> = {
  scenario_precondition_unavailable: 'external:smoke_precondition_unavailable',
  browser_cdp_unavailable: 'external:chrome_not_running',
  profile_mismatch: 'external:profile_mismatch',
  login_required: 'external:login_required',
  quota_exhausted: 'external:quota_exhausted',
  product_challenge: 'external:product_challenge',
};

const WORKER_SMOKE_CONTRACT_CAUSES = new Set([
  'invalid_adapter_arguments',
  'missing_required_flag',
  'unsupported_executor_capability',
  'malformed_producer_output',
] as const);

function isWorkerSmokeRecord(value: JsonRecord): boolean {
  return value.schema === SMOKE_REPORT_MARKER
    || value.marker === SMOKE_REPORT_MARKER
    || value.producer === SMOKE_REPORT_PRODUCER;
}

// Every smoke identity field that is present must name worker-smoke.
function consistentWorkerSmokeRecord(value: JsonRecord): boolean {
  return (value.schema === undefined || value.schema === SMOKE_REPORT_MARKER)
    && (value.marker === undefined || value.marker === SMOKE_REPORT_MARKER)
    && (value.producer === undefined || value.producer === SMOKE_REPORT_PRODUCER);
}

function workerSmokeStructuredEvidence(value: JsonRecord): JsonRecord {
  return {
    marker: SMOKE_REPORT_MARKER,
    producer: value.producer,
    issueNumber: value.issueNumber,
    prNumber: value.prNumber,
    headSha: value.headSha,
    result: value.result,
    causeFamily: value.causeFamily,
    nonPassCause: value.nonPassCause,
  };
}

function classifyWorkerSmoke(
  value: JsonRecord,
  context: ExecuteIssueManagerBoundaryContext,
): ManagerBoundaryEvaluation {
  const producer = SMOKE_REPORT_PRODUCER;
  if (context.phase !== 'smoke') {
    return defect(context, producer, 'worker-smoke report requires the smoke manager phase');
  }
  if (value.producer !== SMOKE_REPORT_PRODUCER) {
    return defect(context, producer, 'worker-smoke record has an invalid producer');
  }
  const issueNumber = Number(value.issueNumber);
  const prNumber = Number(value.prNumber);
  const headSha = text(value.headSha).toLowerCase();
  if (issueNumber !== context.issueNumber) {
    return defect(context, producer, 'worker-smoke issue binding does not match the manager target');
  }
  if (!Number.isSafeInteger(context.prNumber) || context.prNumber! < 1 || prNumber !== context.prNumber) {
    return defect(context, producer, 'worker-smoke PR binding does not match the manager target');
  }
  if (!/^[0-9a-f]{40}$/u.test(headSha)) {
    return defect(context, producer, 'worker-smoke head binding is missing or invalid');
  }
  if (!Array.isArray(value.scenarios) || value.scenarios.length === 0) {
    return defect(context, producer, 'worker-smoke scenarios are missing');
  }

  const result = text(value.result).toUpperCase();
  const causeFamily = text(value.causeFamily);
  const nonPassCause = text(value.nonPassCause);
  if (result !== 'PASS' && result !== 'FAIL' && result !== 'BLOCKED') {
    return defect(context, producer, 'worker-smoke result is outside PASS|FAIL|BLOCKED');
  }
  if (causeFamily && !isWorkerSmokeCauseFamily(causeFamily)) {
    return defect(context, producer, 'worker-smoke causeFamily is outside the closed vocabulary');
  }
  if (isWorkerSmokeCauseFamily(causeFamily) && smokeResultForWorkerSmokeCauseFamily(causeFamily) !== result) {
    return defect(context, producer, 'worker-smoke result contradicts causeFamily');
  }

  if (result !== 'PASS' && !causeFamily) {
    return defect(context, producer, 'worker-smoke non-PASS lacks a closed causeFamily');
  }

  if (result === 'PASS') {
    const normalized = normalizeSmokeReport(
      value as unknown as Partial<SmokeReport>,
      { issueNumber, prNumber, headSha },
    );
    if (!normalized.ok) {
      return defect(context, producer, 'worker-smoke PASS failed canonical normalization: ' + normalized.reason);
    }
    if (normalized.report.result !== 'PASS'
      || normalized.report.trackedFilesUnmodified !== true
      || normalized.report.causeFamily
      || normalized.report.nonPassCause) {
      return defect(context, producer, 'worker-smoke PASS contradicts its canonical structured evidence');
    }
    return completed(context, producer, 'execute_worker_smoke_pass', 'PASS');
  }

  const normalizedNonPass = normalizeSmokeReport(
    value as unknown as Partial<SmokeReport>,
    { issueNumber, prNumber, headSha },
  );
  if (!normalizedNonPass.ok) {
    return defect(context, producer, 'worker-smoke non-PASS failed canonical normalization: ' + normalizedNonPass.reason);
  }
  const normalizedTerminalRows = normalizedNonPass.report.scenarios.filter(
    (scenario) => scenario.outcome === 'fail' || scenario.outcome === 'blocked',
  );
  if (normalizedTerminalRows.length !== 1) {
    return defect(context, producer, 'worker-smoke non-PASS must contain exactly one terminal non-PASS scenario');
  }
  const normalizedScenarioFamily = normalizedTerminalRows[0]?.causeFamily;
  if (isWorkerSmokeScenarioCauseFamily(causeFamily)) {
    if (normalizedNonPass.report.result !== result
      || normalizedNonPass.report.causeFamily !== causeFamily
      || normalizedScenarioFamily !== causeFamily) {
      return defect(context, producer, 'worker-smoke non-PASS contradicts canonical scenario evidence');
    }
  } else if (normalizedScenarioFamily && normalizedScenarioFamily !== 'unknown') {
    return defect(context, producer, 'worker-smoke harness non-PASS contradicts scenario evidence');
  }

  const provedAssertionFailure = result === 'FAIL'
    && causeFamily === 'scenario_assertion_failed'
    && nonPassCause === 'executed_scenario_failure'
    && normalizedScenarioFamily === 'scenario_assertion_failed';
  if (provedAssertionFailure) {
    return completed(context, producer, 'execute_worker_smoke_assertion_failed', 'FAIL');
  }

  if (!nonPassCause) {
    return defect(context, producer, 'worker-smoke non-PASS lacks a closed structured nonPassCause');
  }
  if (causeFamily === 'scenario_assertion_failed') {
    return defect(context, producer, 'worker-smoke assertion causeFamily is not a proved FAIL');
  }

  const externalCause = WORKER_SMOKE_EXTERNAL_CAUSES[nonPassCause];
  if (externalCause) {
    if (causeFamily !== 'scenario_precondition_unavailable') {
      return defect(context, producer, 'worker-smoke external nonPassCause contradicts causeFamily');
    }
    return pause(
      context,
      producer,
      externalCause,
      workerSmokeStructuredEvidence(value),
      'restore the structured worker-smoke external dependency, then resume the same execute-Issue Dispatch',
    );
  }

  if (WORKER_SMOKE_CONTRACT_CAUSES.has(nonPassCause as never)) {
    return defect(context, producer, 'worker-smoke producer contract defect: ' + nonPassCause);
  }

  return defect(context, producer, 'worker-smoke structured nonPassCause is unrecognized: ' + nonPassCause);
}
function reviewRunnerExternalCause(reason: string): ManagerExternalPauseCause | null {
  // Local argument/configuration failures are not external GitHub outages,
  // even if their diagnostic happens to mention GitHub.
  if (/\b(?:invalid|argument|configuration|unknown flag|must be|typeerror|syntaxerror)\b/iu.test(reason)) return null;
  if (/\b(?:github|gh api)\b/iu.test(reason)) {
    const status = /\b(?:http\s*)?([45]\d\d)\b/iu.exec(reason);
    if (status) {
      const code = Number(status[1]);
      if (code === 401) return 'external:login_required';
      if (code === 403) return 'external:permission_denied';
      if (code === 429) return 'external:quota_exhausted';
      if (code === 408 || code >= 500) return 'external:github_unavailable';
      // 400/404/409/422 etc. require target/input correction, not outage parking.
      return null;
    }
    if (/quota|rate.?limit/iu.test(reason)) return 'external:quota_exhausted';
    if (/login|sign[- ]?in|authentication required/iu.test(reason)) return 'external:login_required';
    if (/permission denied|forbidden/iu.test(reason)) return 'external:permission_denied';
    if (/unavailable|timeout|timed out|connection refused|network|econnreset|dns failure/iu.test(reason)) {
      return 'external:github_unavailable';
    }
  }
  if (/\b(?:chrome|cdp|browser)\b/iu.test(reason)
    && /\b(?:unavailable|not running|connection refused|timed out)\b/iu.test(reason)) {
    return externalCauseFromText(reason);
  }
  return null;
}

const PACK_REVIEW_PRODUCER_SCRIPTS = ['scripts/pack-gpt-review.ts', 'scripts/pack-review-runner.ts'];

const NODE_VALUE_FREE_FLAGS: ReadonlySet<string> = new Set([
  '--experimental-strip-types', '--experimental-transform-types', '--no-warnings', '--enable-source-maps',
]);

function commandName(part: string | undefined): string {
  return (part ?? '').split('/').pop() ?? '';
}

// Review authority comes from the manager's trusted phase and the argv it ran,
// never from the producer record shape. The pack command must be the invoked
// entrypoint (direct Node script or `npm run pack-gpt-review`), not an operand
// of another command, and must name exactly the trusted manager PR.
function trustedPackReviewContext(context: ExecuteIssueManagerBoundaryContext): boolean {
  if (context.phase !== 'review') return false;
  const argv = context.productionArgv.map(normalizeCommandToken);
  let index = 1;
  let packReviewCommand = false;
  if (commandName(argv[0]) === 'node') {
    // Only value-free flags may precede the entrypoint; an option operand such
    // as --import/--require would otherwise be mistaken for the executed script.
    while (NODE_VALUE_FREE_FLAGS.has(argv[index] ?? '')) index += 1;
    const entrypoint = argv[index] ?? '';
    packReviewCommand = PACK_REVIEW_PRODUCER_SCRIPTS
      .some((script) => entrypoint === script || entrypoint.endsWith('/' + script));
  } else if (commandName(argv[0]) === 'npm' && argv[1] === 'run') {
    index = 2;
    while (argv[index]?.startsWith('--')) index += 1;
    packReviewCommand = argv[index] === 'pack-gpt-review';
  }
  if (!packReviewCommand) return false;
  const prFlags = argv.flatMap((part, at) => (part === '--pr-number' ? [at] : []));
  return prFlags.length === 1 && argv[prFlags[0]! + 1] === String(context.prNumber);
}

function classifyReviewRunner(
  value: JsonRecord,
  context: ExecuteIssueManagerBoundaryContext,
 ): ManagerBoundaryEvaluation {
  const producer = 'pack-gpt-review';
  // A producer result cannot supply a missing trusted PR, nor retarget the manager.
  if (!Number.isSafeInteger(context.prNumber) || context.prNumber! < 1) {
    return defect(context, producer, 'review runner requires a trusted context PR');
  }
  if (value.prNumber !== undefined && value.prNumber !== context.prNumber) {
    return defect(context, producer, 'review runner producer PR contradicts the trusted manager PR');
  }
  if (value.issueNumber !== undefined && value.issueNumber !== context.issueNumber) {
    return defect(context, producer, 'review runner producer Issue contradicts the trusted manager Issue');
  }
  const reason = text(value.runnerReason) || text(value.reason);
  const stageReuse = value.created === false && value.reused === true
    && value.statusPublished === true
    && value.publicationVerified === true
    && (value.reason === 'review_stage_complete' || value.reason === 'terminal_run_exists');
  const deliveredRound = value.publicationVerified === true
    && (value.created === true || (value.reused === true && value.reason === 'resumed_journaled_delivery'));
  // The current manager's trusted exact head, rather than two agreeing
  // producer fields, must bind the verified required-status observation.
  const boundHead = text(context.headSha).toLowerCase();
  const verifiedHead = /^[0-9a-f]{40}$/u.test(boundHead)
    && text(value.headSha).toLowerCase() === boundHead
    && text(value.publicationHeadSha).toLowerCase() === boundHead;
  // An already complete review stage settled on the trusted strict descendant
  // head with a success required status. Secondary claim release and owner
  // notification fields never decide this; they stay visible diagnostics.
  const settledDescendant = value.created === false && value.reused === true
    && value.reason === 'final_cap_descendant_settled'
    && value.statusPublished === true
    && value.publicationVerified === true
    && value.requiredStatusState === 'success'
    && value.issueNumber === context.issueNumber;
  if (value.ok === true && verifiedHead && settledDescendant) {
    return completed(context, producer, 'execute_review_runner_completed');
  }
  if (value.ok === true && verifiedHead && (stageReuse || deliveredRound)
    && value.status !== 'reviewing' && value.reason !== 'journal_write_failed'
    && value.reason !== 'completed_with_delivery_failures') {
    // This completes the command action, not any remaining tier-required round.
    return completed(context, producer, 'execute_review_runner_completed');
  }

  const external = reviewRunnerExternalCause(reason);
  if (external) {
    return pause(context, producer, external, value, 'restore the observed external review dependency, then resume the same execute-Issue Dispatch');
  }

  const candidate = structuredNextAction(value.nextAction);
  const binding = actionBinding(context);
  const argv = candidate?.argv.map(normalizeCommandToken);
  if (candidate && isExecuteIssueReadOnlyArgv(candidate.argv)
    && candidate.binding.repository === binding.repository
    && candidate.binding.issueNumber === binding.issueNumber
    && candidate.binding.sourceRevision === binding.sourceRevision
    && candidate.binding.stage === binding.stage
    && !(argv?.[0] === 'scripts/gh' && argv[1] === 'pr'
      && argv[2] === 'view' && argv[3] !== String(context.prNumber))) {
    return recoverable(context, producer, 'execute_review_runner_read_only', candidate);
  }

  // Positive dispatch/HTTP 202 and failed or uncertain delivery are observations,
  // not completed verdicts. Reuse the incumbent exact-PR read-only action even
  // when the producer omitted nextAction or supplied prose/non-read-only advice.
  const nextAction = runnerReadOnlyAction(context, value);
  return nextAction
    ? recoverable(context, producer, 'execute_review_runner_reconcile', nextAction)
    : defect(context, producer, 'review runner has no exact trusted PR for read-only reconciliation');
}

export function classifyExecuteIssueManagerRecord(
  input: unknown,
  context: ExecuteIssueManagerBoundaryContext,
): ManagerBoundaryEvaluation {
  const value = record(input);
  if (!value) return defect(context, 'execute-issue-manager-boundary', 'input record must be a JSON object');
  // An invalid caller-bound Issue is never an inspect or GitHub reconciliation target.
  if (!/^[^/\s]+\/[^/\s]+$/u.test(text(context.repository))
    || !Number.isSafeInteger(context.issueNumber) || context.issueNumber <= 0) {
    return defect(context, 'execute-issue-manager-boundary', 'selected repository/Issue binding invalid');
  }
  // Closed positive discrimination: an explicit foreign or unknown schema is
  // rejected before any smoke marker/producer or review-like shape is read.
  if (value.schema !== undefined && !SUPPORTED_PRODUCER_SCHEMAS.has(value.schema)) {
    return defect(context, 'execute-issue-manager-boundary', 'foreign or unknown producer schema: ' + text(value.schema));
  }
  // Any worker-smoke identity field must agree with every other one before a
  // schema-specific route (turn, probe, smoke or review) may see the record.
  if (isWorkerSmokeRecord(value) && !consistentWorkerSmokeRecord(value)) {
    return defect(context, 'execute-issue-manager-boundary', 'worker-smoke schema/marker/producer contradict each other');
  }
  if (value.schema === TERMINAL_SCHEMA) return classifyObservationTerminal(value, context);
  if (value.schema === 'turn-result/v1') return classifyTurn(value, context);
  if (value.schema === 'browser-gpt-page-probe/v1') return classifyProbe(value, context);
  if (isWorkerSmokeRecord(value)) return classifyWorkerSmoke(value, context);
  // Genuine pack-review output carries no producer/marker identity; any explicit
  // one names a foreign producer even under trusted review argv.
  if (value.producer !== undefined || value.marker !== undefined) {
    return defect(context, 'execute-issue-manager-boundary', 'review-shaped record names a foreign producer or marker');
  }
  if (!trustedPackReviewContext(context)) {
    return defect(context, 'execute-issue-manager-boundary', 'review-shaped record lacks trusted pack-review phase and production argv');
  }
  return classifyReviewRunner(value, context);
}
