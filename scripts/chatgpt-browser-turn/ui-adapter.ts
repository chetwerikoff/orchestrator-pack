// Issue #1937 keeps the existing UI adapter implementation isolated below and
// adds one narrow execute-Issue recovery classifier at the public adapter edge.
// All ordinary Browser-GPT behavior continues to delegate to the existing
// implementation; this file owns only the reserved exact product-error literals and
// their bounded owned-turn confirmation.
export * from './ui-adapter-base.ts';

import * as base from './ui-adapter-base.ts';
import {
  ASSISTANT_MESSAGE_SELECTOR,
  ASSISTANT_MESSAGE_STYLE,
  ASSISTANT_TURN_ACTION_SELECTOR,
  CONVERSATION_TURN_SECTION_SELECTOR,
  MESSAGE_AUTHOR_ROLE_ATTR,
  MESSAGE_UNIT_KEY_ATTR,
  MESSAGE_NODE_SELECTOR,
  PRE_SEND_ALERT_ATTR,
  PRE_SEND_ALERT_SELECTOR,
  PRODUCT_STATUS_PROBE_SELECTORS,
  REGENERATE_THREAD_ERROR_BUTTON_SELECTOR,
  STOP_BUTTON_SELECTOR,
  UI_COLLAPSE_AFFIX_RE,
  USER_MESSAGE_STYLE,
} from './product-page-selectors.ts';
import {
  currentOwnedPromptMarker,
  ownedPromptMarkerMatches,
} from './owned-prompt-marker.ts';
import { recoveryMarkerCardinality } from './state-light-turn-recovery.ts';

export type ExecutionRecoveryProductCause =
  | 'message_delivery_timed_out'
  | 'product_network_error'
  | 'message_stream_error'
  | 'stream_recovery_polling_timed_out'
  | 'product_error_banner';

export interface ExecutionRecoveryMessage {
  readonly role: 'user' | 'assistant';
  readonly text: string;
  readonly turnKey?: string;
}

export type ExecutionRecoveryReasonCode =
  | 'no_owned_prompt'
  | 'generation_active'
  | 'literal_not_found'
  | 'retry_control_missing'
  | 'later_user_turn'
  | 'extra_assistant_carrier'
  | 'turn_not_successor'
  | 'mixed_carrier'
  | 'ambiguous_marker'
  | 'transcript_incomplete';

export interface ExecutionRecoveryBannerCandidate {
  readonly turnKey?: string;
  readonly paragraphTexts: readonly string[];
  readonly retryControlPresent: boolean;
  readonly hasNonBannerContent?: boolean;
}

export interface ExecutionRecoveryProductErrorEvidence {
  readonly marker: string;
  readonly transcriptComplete: boolean;
  readonly generationInProgress: boolean | 'unknown';
  readonly messages: readonly ExecutionRecoveryMessage[];
  readonly conversationTurnKeys: readonly string[];
  readonly bannerCandidates: readonly ExecutionRecoveryBannerCandidate[];
  readonly markerCandidates?: readonly { readonly text: string; readonly turnKey?: string }[];
  readonly productSurfaces?: readonly { readonly text: string; readonly turnKey?: string }[];
}

export interface ExecutionRecoveryClassification {
  readonly cause?: ExecutionRecoveryProductCause;
  readonly reason?: ExecutionRecoveryReasonCode;
  readonly owned_user_turn_key?: string;
  readonly candidate_assistant_turn_key?: string;
  readonly retry_control_present: boolean;
}

export interface ProductStatusSurface extends base.ProductStatusSurface {
  /** Internal proof consumed only by the state-light wall projection. */
  readonly execution_recovery_cause_stable?: ExecutionRecoveryProductCause;
}

/**
 * Own cause of ChatGPT's conversation-length page. It is deliberately not an
 * ExecutionRecoveryProductCause: the same chat can never take another turn, so
 * no same-chat continuation applies; the next step is a new chat.
 */
export const CONVERSATION_LENGTH_LIMIT_CAUSE = 'conversation_length_limit';
export type ConversationLengthLimitCause = typeof CONVERSATION_LENGTH_LIMIT_CAUSE;

export type ProductWallClassification =
  | ReturnType<typeof base.classifyProductWall>
  | { state: 'recovery_required'; cause: ExecutionRecoveryProductCause | ConversationLengthLimitCause };

type OperationWaitSource = number | (() => number);

const DEFAULT_CONFIRM_BUDGET_MS = 5_000;
const EXECUTION_RECOVERY_CONFIRM_DELAY_MS = 100;
const EXECUTION_RECOVERY_EVIDENCE_READ_CAP_MS = 300;
const MESSAGE_DELIVERY_TIMED_OUT_TEXT = 'Message delivery timed out. Please try again.';
const PRODUCT_NETWORK_ERROR_TEXT = 'A network error occurred. Please check your connection and try again. If this issue persists please contact us through our help center at help.openai.com.';
const MESSAGE_STREAM_ERROR_TEXT = 'Error in message stream';
const STREAM_RECOVERY_POLLING_TIMED_OUT_TEXT = 'ChatGPT stream recovery polling timed out';
const OWNED_TURN_GENERATION_SELECTOR = STOP_BUTTON_SELECTOR;

// The execute-Issue recovery projection is intentionally narrower than the
// shared product-status helper. Other state-light consumers (notably session
// mode used by create/review flows) import this adapter too, but Issue #1937
// must not grant those workflows new recovery authority. Ordinary turn mode
// enters this process-local scope for the duration of runStateLightTurn.
let executionRecoveryProductWallScopeDepth = 0;

export function enterExecutionRecoveryProductWallScope(): () => void {
  executionRecoveryProductWallScopeDepth += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    executionRecoveryProductWallScopeDepth = Math.max(0, executionRecoveryProductWallScopeDepth - 1);
  };
}

interface OwnedTurnSnapshot {
  readonly complete: boolean;
  readonly generationInProgress: boolean | 'unknown';
  readonly rows: readonly ExecutionRecoveryMessage[];
  readonly conversationTurnKeys: readonly string[];
  readonly bannerCandidates: readonly ExecutionRecoveryBannerCandidate[];
  readonly markerCandidates: readonly { readonly text: string; readonly turnKey?: string }[];
  readonly productSurfaces: readonly { readonly text: string; readonly turnKey?: string }[];
}

function normalizeExecutionRecoveryProductText(value: string): string {
  return value
    .replace(/\p{White_Space}+/gu, ' ')
    // The network-error copy ends with a rendered help-center link followed by
    // punctuation. DOM extraction may expose one separator between the anchor
    // text and that punctuation; normalize only this known link-rendering seam.
    .replace(/help\.openai\.com \.$/u, 'help.openai.com.')
    .trim();
}

function stripExecutionRecoveryCollapseLabels(value: string): string {
  let result = value;
  for (let pass = 0; pass < 3; pass++) {
    const next = result.replace(UI_COLLAPSE_AFFIX_RE, '').trim();
    if (next === result) break;
    result = next;
  }
  return result;
}

function matchesExecutionRecoveryProductText(value: string, exact: string): boolean {
  const normalized = normalizeExecutionRecoveryProductText(value);
  if (normalized === exact) return true;

  const withoutCollapseLabel = stripExecutionRecoveryCollapseLabels(normalized);
  if (withoutCollapseLabel !== normalized && withoutCollapseLabel === exact) return true;

  // Existing collapse rendering can append an ellipsis to an otherwise exact
  // sentence. Preserve the canonical terminal period as part of the authority:
  // a near-match missing that punctuation must still fail closed.
  return withoutCollapseLabel === `${exact}…`
    || withoutCollapseLabel === `${exact}...`;
}

const ROLELESS_SURFACE_CAUSES: readonly (readonly [string, ExecutionRecoveryProductCause])[] = [
  [STREAM_RECOVERY_POLLING_TIMED_OUT_TEXT, 'stream_recovery_polling_timed_out'],
  [MESSAGE_STREAM_ERROR_TEXT, 'message_stream_error'],
];

const UNRENDERED_OWNER_ALERT_CAUSES: readonly (readonly [string, ExecutionRecoveryProductCause])[] = [
  ...ROLELESS_SURFACE_CAUSES,
  [MESSAGE_DELIVERY_TIMED_OUT_TEXT, 'message_delivery_timed_out'],
  [PRODUCT_NETWORK_ERROR_TEXT, 'product_network_error'],
];

// Current ChatGPT alerts whose detail lines vary; only the heading line is stable.
const UNRENDERED_OWNER_ALERT_HEADING_CAUSES: readonly (readonly [string, ExecutionRecoveryProductCause])[] = [
  ['Network error', 'product_network_error'],
  ['Resume stream unavailable', 'stream_recovery_polling_timed_out'],
];

function exactAlertCause(
  value: string,
  causes: readonly (readonly [string, ExecutionRecoveryProductCause])[],
): ExecutionRecoveryProductCause | undefined {
  const normalized = normalizeExecutionRecoveryProductText(value);
  for (const [text, cause] of causes) {
    if (normalized === text || normalized === `${text} Retry`) return cause;
  }
  return undefined;
}

/**
 * Exact live `[role="alert"]` banner that ChatGPT can render outside every
 * message node, with or without its Retry label.
 */
export function rolelessRecoverySurfaceCause(value: string): ExecutionRecoveryProductCause | undefined {
  return exactAlertCause(value, ROLELESS_SURFACE_CAUSES);
}

/** First line of an alert, as the product renders its heading. */
export function alertHeading(value: string): string {
  return normalizeExecutionRecoveryProductText(value.trim().split('\n')[0] ?? '');
}

/**
 * Any non-empty `[role="alert"]` banner of a fresh conversation whose owned
 * messages never rendered; known texts keep their specific cause. Only the
 * caller's bound-conversation gate makes it attributable, and product walls
 * (usage limits and the like) are classified before this point.
 */
export function unrenderedOwnerAlertCause(value: string): ExecutionRecoveryProductCause | undefined {
  const exact = exactAlertCause(value, UNRENDERED_OWNER_ALERT_CAUSES);
  if (exact) return exact;
  const heading = alertHeading(value);
  if (!heading) return undefined;
  return UNRENDERED_OWNER_ALERT_HEADING_CAUSES.find(([text]) => heading === text)?.[1] ?? 'product_error_banner';
}

function executionRecoveryCauseFromText(value: string): ExecutionRecoveryProductCause | undefined {
  if (matchesExecutionRecoveryProductText(value, MESSAGE_DELIVERY_TIMED_OUT_TEXT)) {
    return 'message_delivery_timed_out';
  }
  if (matchesExecutionRecoveryProductText(value, PRODUCT_NETWORK_ERROR_TEXT)) {
    return 'product_network_error';
  }
  if (matchesExecutionRecoveryProductText(value, MESSAGE_STREAM_ERROR_TEXT)) {
    return 'message_stream_error';
  }
  if (normalizeExecutionRecoveryProductText(value) === STREAM_RECOVERY_POLLING_TIMED_OUT_TEXT) {
    return 'stream_recovery_polling_timed_out';
  }
  return undefined;
}

function uniqueTurnKeysInOrder(messages: readonly ExecutionRecoveryMessage[]): string[] {
  const keys: string[] = [];
  const seen = new Set<string>();
  for (const message of messages) {
    if (!message.turnKey || seen.has(message.turnKey)) continue;
    seen.add(message.turnKey);
    keys.push(message.turnKey);
  }
  return keys;
}

function successorTurnKey(turnKeys: readonly string[], ownedTurnKey: string): string | undefined {
  const index = turnKeys.indexOf(ownedTurnKey);
  if (index < 0 || index + 1 >= turnKeys.length) return undefined;
  return turnKeys[index + 1];
}

function paragraphCause(text: string): ExecutionRecoveryProductCause | undefined {
  return executionRecoveryCauseFromText(text);
}

function candidateHasNonBannerParagraph(candidate: ExecutionRecoveryBannerCandidate): boolean {
  return candidate.paragraphTexts.some((text) => !paragraphCause(text) && normalizeExecutionRecoveryProductText(text).length > 0);
}

function candidateHasNonBannerContent(candidate: ExecutionRecoveryBannerCandidate): boolean {
  return candidate.hasNonBannerContent === true || candidateHasNonBannerParagraph(candidate);
}

function emptyClassification(
  reason: ExecutionRecoveryReasonCode,
  extra: Omit<ExecutionRecoveryClassification, 'reason' | 'retry_control_present'> & {
    readonly retry_control_present?: boolean;
  } = {},
): ExecutionRecoveryClassification {
  return {
    reason,
    retry_control_present: extra.retry_control_present === true,
    ...(extra.owned_user_turn_key ? { owned_user_turn_key: extra.owned_user_turn_key } : {}),
    ...(extra.candidate_assistant_turn_key
      ? { candidate_assistant_turn_key: extra.candidate_assistant_turn_key }
      : {}),
  };
}

function rolelessBannerCause(
  evidence: ExecutionRecoveryProductErrorEvidence,
): ExecutionRecoveryProductCause | undefined {
  const causes = new Set<ExecutionRecoveryProductCause>();
  for (const surface of evidence.productSurfaces ?? []) {
    const cause = rolelessRecoverySurfaceCause(surface.text);
    if (cause) causes.add(cause);
  }
  for (const text of evidence.bannerCandidates.flatMap((candidate) => candidate.paragraphTexts)) {
    if (executionRecoveryCauseFromText(text) === 'stream_recovery_polling_timed_out') {
      causes.add('stream_recovery_polling_timed_out');
    }
  }
  return causes.size === 1 ? [...causes][0] : undefined;
}

/**
 * Roleless banner path: ownership comes from the unique owned marker, even when
 * ChatGPT dropped role-bearing message nodes. `message_stream_error` takes this
 * path only while no assistant carrier follows the owned prompt; otherwise the
 * carrier gates below stay authoritative. Returns undefined to fall through.
 */
function classifyRolelessBanner(
  evidence: ExecutionRecoveryProductErrorEvidence,
  cause: ExecutionRecoveryProductCause,
  turnKeys: readonly string[],
  retryPresentAnywhere: boolean,
): ExecutionRecoveryClassification | undefined {
  const messageCardinality = recoveryMarkerCardinality(evidence.messages, evidence.marker);
  const fallbackMarkerCandidates = messageCardinality.exactMarkerTokenCount === 0
    ? (evidence.markerCandidates ?? [])
    : [];
  const ownershipMessages: ExecutionRecoveryMessage[] = [
    ...evidence.messages,
    ...fallbackMarkerCandidates.map((candidate) => ({
      role: 'user' as const,
      text: candidate.text,
      ...(candidate.turnKey ? { turnKey: candidate.turnKey } : {}),
    })),
  ];
  const cardinality = recoveryMarkerCardinality(ownershipMessages, evidence.marker);
  if (cardinality.matchingUserCarrierCount === 0 || cardinality.exactMarkerTokenCount === 0) {
    return emptyClassification('no_owned_prompt', { retry_control_present: retryPresentAnywhere });
  }
  if (cardinality.matchingUserCarrierCount !== 1 || cardinality.exactMarkerTokenCount !== 1) {
    return emptyClassification('ambiguous_marker', { retry_control_present: retryPresentAnywhere });
  }
  const owned = ownershipMessages.filter((message) => (
    message.role === 'user' && ownedPromptMarkerMatches(message.text, evidence.marker)
  ));
  if (owned.length !== 1) {
    return emptyClassification('ambiguous_marker', { retry_control_present: retryPresentAnywhere });
  }
  if (cause === 'message_stream_error') {
    const ownedIndex = evidence.messages.indexOf(owned[0]!);
    const followers = ownedIndex >= 0 ? evidence.messages.slice(ownedIndex + 1) : evidence.messages;
    if (followers.some((message) => message.role === 'assistant')) return undefined;
  }
  const ownedTurnKey = owned[0]!.turnKey;
  if (ownedTurnKey) {
    const ownedTurnIndex = turnKeys.indexOf(ownedTurnKey);
    const hasLaterUserTurn = ownedTurnIndex >= 0 && evidence.messages.some((message) => {
      if (message.role !== 'user' || !message.turnKey) return false;
      const index = turnKeys.indexOf(message.turnKey);
      return index > ownedTurnIndex;
    });
    if (hasLaterUserTurn) {
      return emptyClassification('later_user_turn', {
        retry_control_present: retryPresentAnywhere,
        owned_user_turn_key: ownedTurnKey,
      });
    }
  }
  return {
    cause,
    ...(ownedTurnKey ? { owned_user_turn_key: ownedTurnKey } : {}),
    retry_control_present: retryPresentAnywhere,
  };
}

/**
 * Sole matcher/owned-turn classifier for the reserved execute-Issue product
 * errors. Product text alone is never recovery authority: every cause requires
 * a unique exact owned prompt and stopped generation. Delivery, network, and
 * message-stream causes retain the successor-assistant-carrier and same-carrier
 * Retry gates. The stream-recovery timeout and message-stream error
 * additionally accept the exact roleless `[role="alert"]` banner with the same
 * unique owned marker when no assistant carrier was rendered.
 */
export function classifyExecutionRecoveryProductError(
  evidence: ExecutionRecoveryProductErrorEvidence,
): ExecutionRecoveryClassification {
  const turnKeys = evidence.conversationTurnKeys.length > 0
    ? evidence.conversationTurnKeys
    : uniqueTurnKeysInOrder(evidence.messages);
  const retryPresentAnywhere = evidence.bannerCandidates.some((candidate) => candidate.retryControlPresent);

  if (!evidence.transcriptComplete) {
    return emptyClassification('transcript_incomplete', { retry_control_present: retryPresentAnywhere });
  }
  if (evidence.generationInProgress !== false) {
    return emptyClassification('generation_active', { retry_control_present: retryPresentAnywhere });
  }

  const rolelessCause = rolelessBannerCause(evidence);
  if (rolelessCause) {
    const roleless = classifyRolelessBanner(evidence, rolelessCause, turnKeys, retryPresentAnywhere);
    if (roleless) return roleless;
  }

  const cardinality = recoveryMarkerCardinality(evidence.messages, evidence.marker);
  if (cardinality.matchingUserCarrierCount === 0 || cardinality.exactMarkerTokenCount === 0) {
    return emptyClassification('no_owned_prompt', { retry_control_present: retryPresentAnywhere });
  }
  if (
    cardinality.matchingUserCarrierCount !== 1
    || cardinality.exactMarkerTokenCount !== 1
  ) {
    return emptyClassification('ambiguous_marker', { retry_control_present: retryPresentAnywhere });
  }

  const owned = evidence.messages
    .map((message, index) => ({ message, index }))
    .filter(({ message }) => (
      message.role === 'user'
      && ownedPromptMarkerMatches(message.text, evidence.marker)
    ));
  if (owned.length !== 1) {
    return emptyClassification('no_owned_prompt', { retry_control_present: retryPresentAnywhere });
  }

  const ownedMessage = owned[0]!;
  const ownedTurnKey = ownedMessage.message.turnKey;
  const suffix = evidence.messages.slice(ownedMessage.index + 1);
  if (suffix.some((message) => message.role === 'user')) {
    return emptyClassification('later_user_turn', {
      retry_control_present: retryPresentAnywhere,
      ...(ownedTurnKey ? { owned_user_turn_key: ownedTurnKey } : {}),
    });
  }

  const assistants = suffix.filter((message) => message.role === 'assistant');
  if (assistants.length > 1) {
    return emptyClassification('extra_assistant_carrier', {
      retry_control_present: retryPresentAnywhere,
      ...(ownedTurnKey ? { owned_user_turn_key: ownedTurnKey } : {}),
    });
  }
  if (assistants.length !== 1 || !ownedTurnKey) {
    return emptyClassification('literal_not_found', {
      retry_control_present: retryPresentAnywhere,
      ...(ownedTurnKey ? { owned_user_turn_key: ownedTurnKey } : {}),
    });
  }

  const assistantTurnKey = assistants[0]!.turnKey;
  const successor = successorTurnKey(turnKeys, ownedTurnKey);
  if (!assistantTurnKey || !successor || assistantTurnKey !== successor) {
    return emptyClassification('turn_not_successor', {
      retry_control_present: retryPresentAnywhere,
      owned_user_turn_key: ownedTurnKey,
      ...(assistantTurnKey ? { candidate_assistant_turn_key: assistantTurnKey } : {}),
    });
  }

  const holder = evidence.bannerCandidates.filter((candidate) => candidate.turnKey === assistantTurnKey);
  const retryInHolder = holder.some((candidate) => candidate.retryControlPresent);
  const classifiedFromHolder = holder.flatMap((candidate) => (
    candidate.paragraphTexts
      .map((text) => paragraphCause(text))
      .filter((cause): cause is ExecutionRecoveryProductCause => Boolean(cause))
  ));
  const uniqueCauses = [...new Set(classifiedFromHolder)];

  if (uniqueCauses.length !== 1) {
    return emptyClassification('literal_not_found', {
      retry_control_present: retryInHolder,
      owned_user_turn_key: ownedTurnKey,
      candidate_assistant_turn_key: assistantTurnKey,
    });
  }
  if (holder.some(candidateHasNonBannerContent)) {
    return emptyClassification('mixed_carrier', {
      retry_control_present: retryInHolder,
      owned_user_turn_key: ownedTurnKey,
      candidate_assistant_turn_key: assistantTurnKey,
    });
  }
  if (!retryInHolder) {
    return emptyClassification('retry_control_missing', {
      retry_control_present: false,
      owned_user_turn_key: ownedTurnKey,
      candidate_assistant_turn_key: assistantTurnKey,
    });
  }

  return {
    cause: uniqueCauses[0],
    owned_user_turn_key: ownedTurnKey,
    candidate_assistant_turn_key: assistantTurnKey,
    retry_control_present: true,
  };
}

async function boundedRead<T>(operation: Promise<T>, timeoutMs: number): Promise<T> {
  if (timeoutMs <= 0) throw new Error('product_status_confirmation_budget_exhausted');
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      operation,
      new Promise<never>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error('product_status_confirmation_timeout')),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function delay(page: any, milliseconds: number): Promise<void> {
  if (milliseconds <= 0) return;
  if (typeof page?.waitForTimeout === 'function') {
    await page.waitForTimeout(milliseconds);
    return;
  }
  await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
}

async function readOwnedTurnSnapshot(
  page: any,
  remainingMs: () => number,
): Promise<OwnedTurnSnapshot | undefined> {
  try {
    const waitMs = Math.min(
      EXECUTION_RECOVERY_EVIDENCE_READ_CAP_MS,
      Math.max(0, remainingMs()),
    );
    if (waitMs <= 0) return undefined;
    const nodes = page.locator(MESSAGE_NODE_SELECTOR);
    if (typeof nodes?.evaluateAll !== 'function') return undefined;
    return await boundedRead(
      nodes.evaluateAll((allElements: Element[], args: {
        roleAttribute: string;
        userMessageStyle: string;
        unitKeyAttribute: string;
        assistantMessageStyle: string;
        generationSelector: string;
        turnSelector: string;
        assistantSelector: string;
        retrySelector: string;
        chromeSelector: string;
        timeoutText: string;
        networkText: string;
        streamText: string;
        productSelector: string;
        preSendAlertAttr: string;
      }) => {
        const elements = allElements.filter((element) => element.getBoundingClientRect().height > 0);
        const normalize = (value: string): string => value.replace(/\s+/g, ' ').replace(/help\.openai\.com \.$/u, 'help.openai.com.').trim();
        const collapseRe = /(?:\s*(?:show more|read more|see more|view more|continue reading)\s*)+$/iu;
        const isReservedBanner = (value: string): boolean => {
          const normalized = normalize(value);
          if (normalized === args.timeoutText || normalized === args.networkText || normalized === args.streamText) return true;
          const stripped = normalized.replace(collapseRe, '').trim();
          return stripped === args.timeoutText
            || stripped === args.networkText
            || stripped === args.streamText
            || stripped === `${args.timeoutText}…`
            || stripped === `${args.timeoutText}...`
            || stripped === `${args.networkText}…`
            || stripped === `${args.networkText}...`
            || stripped === `${args.streamText}…`
            || stripped === `${args.streamText}...`;
        };
        const hasNonBannerVisibleText = (assistant: Element): boolean => {
          let remaining = normalize((assistant as HTMLElement).innerText || '');
          for (const paragraph of Array.from(assistant.querySelectorAll('p'))) {
            const text = (paragraph as HTMLElement).innerText || '';
            if (text && isReservedBanner(text)) remaining = remaining.replace(normalize(text), '');
          }
          try {
            const retry = assistant.querySelector(args.retrySelector);
            if (retry) remaining = remaining.replace(normalize((retry as HTMLElement).innerText || ''), '');
          } catch {
            /* retry absence is classified separately */
          }
          try {
            for (const chrome of Array.from(assistant.querySelectorAll(`${args.chromeSelector}, .sr-only, [role="alert"]`))) {
              remaining = remaining.replace(normalize((chrome as HTMLElement).innerText || ''), '');
            }
          } catch {
            /* chrome absence is not mixed-carrier evidence */
          }
          return remaining.replace(/\s+/g, ' ').trim().length > 0;
        };
        const rows: Array<{ role: 'user' | 'assistant'; text: string; turnKey?: string }> = [];
        const conversationTurnKeys: string[] = [];
        const bannerCandidates: Array<{
          turnKey?: string;
          paragraphTexts: string[];
          retryControlPresent: boolean;
          hasNonBannerContent: boolean;
        }> = [];
        const markerCandidates: Array<{ text: string; turnKey?: string }> = [];
        const productSurfaces: Array<{ text: string; turnKey?: string }> = [];
        let complete = true;
        try {
          for (const section of Array.from(document.querySelectorAll(args.turnSelector))) {
            const turnKey = section.getAttribute('data-turn-key');
            if (turnKey) conversationTurnKeys.push(turnKey);
            const text = (section as HTMLElement).innerText;
            if (typeof text === 'string' && text.includes('OPKTURNV1')) {
              markerCandidates.push({ text, ...(turnKey ? { turnKey } : {}) });
            }
          }
        } catch {
          complete = false;
        }
        try {
          for (const surface of Array.from(document.querySelectorAll(args.productSelector)).slice(-20)) {
            if (surface.hasAttribute(args.preSendAlertAttr)) continue;
            const text = (surface as HTMLElement).innerText;
            if (typeof text !== 'string') {
              complete = false;
              continue;
            }
            const turnKey = surface.closest(args.turnSelector)?.getAttribute('data-turn-key') ?? undefined;
            productSurfaces.push({ text, ...(turnKey ? { turnKey } : {}) });
          }
        } catch {
          complete = false;
        }
        for (const element of elements) {
          try {
            const rawStyle = element.querySelector(`[${args.roleAttribute}]`)?.getAttribute(args.roleAttribute);
            const style = rawStyle === args.userMessageStyle || rawStyle === args.assistantMessageStyle
              ? rawStyle
              : (element.getAttribute?.(args.unitKeyAttribute) ?? '').endsWith(':user') ? args.userMessageStyle : undefined;
            const role = style === args.userMessageStyle ? 'user' : style === args.assistantMessageStyle ? 'assistant' : '';
            const text = (element as HTMLElement).innerText;
            if (role === 'user' || role === 'assistant') {
              const turnKey = element.closest(args.turnSelector)?.getAttribute('data-turn-key') ?? undefined;
              rows.push({ role, text, ...(turnKey ? { turnKey } : {}) });
            } else {
              complete = false;
            }
          } catch {
            complete = false;
          }
        }
        try {
          for (const assistant of Array.from(document.querySelectorAll(args.assistantSelector)).filter((node) => node.getBoundingClientRect().height > 0)) {
            const turnKey = assistant.closest(args.turnSelector)?.getAttribute('data-turn-key') ?? undefined;
            const paragraphTexts: string[] = [];
            for (const paragraph of Array.from(assistant.querySelectorAll('p'))) {
              const text = (paragraph as HTMLElement).innerText;
              if (typeof text === 'string' && text) paragraphTexts.push(text);
            }
            let retryControlPresent = false;
            try {
              retryControlPresent = Boolean(assistant.querySelector(args.retrySelector));
            } catch {
              complete = false;
            }
            let hasNonBannerContent = false;
            try {
              hasNonBannerContent = hasNonBannerVisibleText(assistant);
            } catch {
              complete = false;
            }
            bannerCandidates.push({
              paragraphTexts,
              retryControlPresent,
              hasNonBannerContent,
              ...(turnKey ? { turnKey } : {}),
            });
          }
        } catch {
          complete = false;
        }
        let generationInProgress: boolean | 'unknown' = 'unknown';
        try {
          generationInProgress = Array.from(document.querySelectorAll(args.generationSelector))
            .some((node) => node.getBoundingClientRect().height > 0);
        } catch {
          generationInProgress = 'unknown';
        }
        return {
          complete,
          generationInProgress,
          rows,
          conversationTurnKeys,
          bannerCandidates,
          markerCandidates,
          productSurfaces,
        };
      }, {
        roleAttribute: MESSAGE_AUTHOR_ROLE_ATTR,
        userMessageStyle: USER_MESSAGE_STYLE,
        unitKeyAttribute: MESSAGE_UNIT_KEY_ATTR,
        assistantMessageStyle: ASSISTANT_MESSAGE_STYLE,
        generationSelector: OWNED_TURN_GENERATION_SELECTOR,
        turnSelector: CONVERSATION_TURN_SECTION_SELECTOR,
        assistantSelector: ASSISTANT_MESSAGE_SELECTOR,
        retrySelector: REGENERATE_THREAD_ERROR_BUTTON_SELECTOR,
        chromeSelector: ASSISTANT_TURN_ACTION_SELECTOR,
        timeoutText: MESSAGE_DELIVERY_TIMED_OUT_TEXT,
        networkText: PRODUCT_NETWORK_ERROR_TEXT,
        streamText: MESSAGE_STREAM_ERROR_TEXT,
        productSelector: PRODUCT_STATUS_PROBE_SELECTORS.join(', '),
        preSendAlertAttr: PRE_SEND_ALERT_ATTR,
      }),
      waitMs,
    ) as OwnedTurnSnapshot;
  } catch {
    return undefined;
  }
}

/** Alerts visible right before a send belong to an earlier turn; recovery readers skip them. */
export async function markPreSendAlerts(page: any, waitMs: number): Promise<void> {
  if (typeof page?.evaluate !== 'function' || waitMs <= 0) return;
  try {
    await boundedRead(
      page.evaluate((args: { selector: string; attr: string }) => {
        for (const alert of Array.from(document.querySelectorAll(args.selector))) alert.setAttribute(args.attr, '');
      }, { selector: PRE_SEND_ALERT_SELECTOR, attr: PRE_SEND_ALERT_ATTR }),
      waitMs,
    );
  } catch {
    // An unmarked earlier alert is still gated by the post-send Stop grace.
  }
}

/** Live recovery alerts, excluding those marked before this turn's send. */
export const UNMARKED_ALERT_SELECTOR = `${PRE_SEND_ALERT_SELECTOR}:not([${PRE_SEND_ALERT_ATTR}])`;

function recoveryCauseFromSnapshot(
  snapshot: OwnedTurnSnapshot | undefined,
  marker: string,
  allowGenerationSelectorCandidate = false,
 ): ExecutionRecoveryProductCause | undefined {
  if (!snapshot) return undefined;
  return classifyExecutionRecoveryProductError({
    marker,
    transcriptComplete: snapshot.complete,
    generationInProgress: allowGenerationSelectorCandidate && snapshot.generationInProgress === true
      ? false
      : snapshot.generationInProgress,
    messages: snapshot.rows,
    conversationTurnKeys: snapshot.conversationTurnKeys,
    bannerCandidates: snapshot.bannerCandidates,
    markerCandidates: snapshot.markerCandidates,
    productSurfaces: snapshot.productSurfaces,
  }).cause;
}

/**
 * Reuses the canonical product-status surface and adds one bounded second read
 * only as owned-turn confirmation. It never clicks Retry and never enters a
 * send path.
 */
export async function productStatusText(
  page: any,
  waitSource?: OperationWaitSource,
): Promise<ProductStatusSurface> {
  const startedAt = Date.now();
  const fixedDeadline = startedAt + (
    typeof waitSource === 'number' ? waitSource : DEFAULT_CONFIRM_BUDGET_MS
  );
  const remainingMs = (): number => {
    const callerRemaining = typeof waitSource === 'function'
      ? waitSource()
      : fixedDeadline - Date.now();
    return Math.max(0, callerRemaining);
  };
  const remainingSource = (): number => remainingMs();

  const initial = await base.productStatusText(page, remainingSource);
  if (executionRecoveryProductWallScopeDepth <= 0) return initial;
  const marker = currentOwnedPromptMarker();
  if (!marker) return initial;

  const firstSnapshot = await readOwnedTurnSnapshot(page, remainingMs);
  const firstCause = recoveryCauseFromSnapshot(firstSnapshot, marker, true);
  if (!firstCause) return initial;

  await delay(page, EXECUTION_RECOVERY_CONFIRM_DELAY_MS);
  if (remainingMs() <= 0) return initial;

  const confirmed = await base.productStatusText(page, remainingSource);
  const secondSnapshot = await readOwnedTurnSnapshot(page, remainingMs);
  const secondCause = recoveryCauseFromSnapshot(secondSnapshot, marker, true);
  if (secondCause !== firstCause) return confirmed;

  return { ...confirmed, execution_recovery_cause_stable: firstCause };
}

/** The banner sentence alone (fleet banners keep only the alert's first line). */
export const CONVERSATION_LENGTH_LIMIT_TEXT_RE = /^you(?:['\u2019]ve| have) reached the maximum length for this conversation\b/iu;
const START_NEW_CHAT_BUTTON_TEXT_RE = /^start new chat$/iu;
const ALERT_PART_SELECTOR = '[role="alert"]';

/**
 * ChatGPT's conversation-length banner: a `[role="alert"]` node holding the
 * "reached the maximum length" sentence and its "Start new chat" button. The
 * composer stays rendered under it, so a missing composer is never the signal.
 */
export function isConversationLengthLimitBanner(text: string): boolean {
  const lines = text.split('\n').map((line) => normalizeExecutionRecoveryProductText(line)).filter(Boolean);
  return lines.some((line) => CONVERSATION_LENGTH_LIMIT_TEXT_RE.test(line))
    && lines.some((line) => START_NEW_CHAT_BUTTON_TEXT_RE.test(line));
}

export function surfaceHasConversationLengthLimit(surface: base.ProductStatusSurface): boolean {
  return Boolean(surface.parts?.some((part) =>
    part.selector === ALERT_PART_SELECTOR && isConversationLengthLimitBanner(part.text)));
}

/** Shared wall projection consumed by state-light callers. */
export function classifyProductWall(surface: ProductStatusSurface): ProductWallClassification {
  if (executionRecoveryProductWallScopeDepth > 0 && surfaceHasConversationLengthLimit(surface)) {
    return { state: 'recovery_required', cause: CONVERSATION_LENGTH_LIMIT_CAUSE };
  }
  if (surface.execution_recovery_cause_stable) {
    return {
      state: 'recovery_required',
      cause: surface.execution_recovery_cause_stable,
    };
  }
  return base.classifyProductWall(surface);
}
