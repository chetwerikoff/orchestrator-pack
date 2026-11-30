import { createHash } from 'node:crypto';
import { constants as fsConstants } from 'node:fs';
import { lstat, open, unlink, type FileHandle } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { isSupportedChatGptConversationUrl } from './chatgpt-browser-turn/state-light-cancellation.ts';
import {
  ASSISTANT_MESSAGE_SELECTOR,
  ASSISTANT_MESSAGE_STYLE,
  COMPOSER_SELECTOR,
  ASSISTANT_TURN_ACTION_SELECTOR,
  ASSISTANT_TURN_IN_PROGRESS_SELECTOR,
  USER_MESSAGE_SELECTOR,
  CONVERSATION_TURN_SECTION_SELECTOR,
  MESSAGE_AUTHOR_ROLE_ATTR,
  MESSAGE_ID_ATTR,
  MESSAGE_NODE_SELECTOR,
  MESSAGE_UNIT_KEY_ATTR,
  PRODUCT_STATUS_PROBE_SELECTORS,
  REGENERATE_THREAD_ERROR_BUTTON_SELECTOR,
  STOP_BUTTON_SELECTOR,
  USER_MESSAGE_STYLE,
} from './chatgpt-browser-turn/product-page-selectors.ts';
import {
  classifyOwnedReplyEnd,
  extractOwnedPromptMarkerToken,
  isOwnedPromptMarker,
  promptCarriesEndLine,
  replyIncompleteNextAction,
} from './chatgpt-browser-turn/owned-prompt-marker.ts';
import { configuredProfileKey } from './chatgpt-browser-turn/storage-common.ts';
import {
  finalizeStateLightPrimaryPublication,
  readStateLightTurnObservation,
  transitionStateLightTurnObservation,
  type StateLightTurnObservationPhase,
} from './chatgpt-browser-turn/state-light-turn-observation.ts';
import { recoveryMarkerCardinality } from './chatgpt-browser-turn/state-light-turn-recovery.ts';
import {
  classifyBrowserGptPageTurnStatus,
  ownedPromptMatches,
  publishStateLightReply,
  type StateLightPublicationResult,
} from './chatgpt-browser-turn/state-light-turn.ts';
import {
  classifyExecutionRecoveryProductError,
  type ExecutionRecoveryBannerCandidate,
  type ExecutionRecoveryMessage,
  type ExecutionRecoveryProductCause,
  type ExecutionRecoveryReasonCode,
} from './chatgpt-browser-turn/ui-adapter.ts';

export const PROBE_SCHEMA = 'browser-gpt-page-probe/v1';
export const MAX_TARGETS = 50;
export const MAX_MESSAGE_SUMMARIES = 100;
export const MAX_TEXT_CODE_POINTS = 160;
export const MAX_NORMALIZED_URL_CODE_POINTS = 2_048;
export const EXECUTION_RECOVERY_MAX_TEXT_CODE_POINTS = 8_192;
export const EXECUTION_RECOVERY_MAX_PRODUCT_SURFACES = 20;
export const CDP_REQUEST_TIMEOUT_MS = 10_000;
export const ACQUISITION_READINESS_TIMEOUT_MS = 10_000;
export const ACQUISITION_READINESS_INTERVAL_MS = 250;
export const HARVEST_COMPLETION_CONFIRM_INTERVAL_MS = 1_000;
export const LIVENESS_TARGET_TIMEOUT_MS = 2_000;
export const LIVENESS_TOTAL_TIMEOUT_MS = 15_000;
export const LIVENESS_FAN_OUT = MAX_TARGETS;

const CHATGPT_HOSTS = new Set(['chatgpt.com', 'chat.openai.com']);
const SHA256_RE = /^[0-9a-f]{64}$/;
const TARGET_ID_RE = /^[A-Za-z0-9._:-]{1,256}$/;
const MESSAGE_ID_RE = /^[^\u0000-\u001f\u007f]{1,512}$/u;
const ALLOWLISTED_ATTRIBUTES = [
  MESSAGE_ID_ATTR,
  MESSAGE_AUTHOR_ROLE_ATTR,
  'data-turn-key',
  'data-testid',
  'aria-busy',
  'data-is-streaming',
  'data-state',
] as const;
const ALLOWLISTED_ATTRIBUTE_SET = new Set<string>(ALLOWLISTED_ATTRIBUTES);

export type ProbeOperation = 'list' | 'inspect' | 'export' | 'liveness' | 'harvest';
export type ProbeStatus =
  | 'ok'
  | 'not_found'
  | 'ambiguous'
  | 'stale_node'
  | 'unsafe_output'
  | 'surface_unknown'
  | 'unavailable'
  | 'export_failed'
  | 'cleanup_failed'
  | 'input_invalid';
export type MessageRole = 'user' | 'assistant';
export type TextRepresentation = 'innerText' | 'textContent';

export interface CdpTarget {
  readonly id?: string;
  readonly type?: string;
  readonly url?: string;
  readonly title?: string;
  readonly webSocketDebuggerUrl?: string;
}

export interface CompatibleTarget {
  readonly target_id: string;
  readonly normalized_url: string;
  readonly title: string;
  readonly web_socket_debugger_url?: string;
}

export interface TextSummary {
  readonly byte_length: number;
  readonly code_point_length: number;
  readonly sha256: string;
  readonly head: string;
  readonly tail: string;
}

export interface NodeSummary {
  readonly role: MessageRole;
  readonly ordinal: number;
  readonly document_ordinal: number;
  readonly message_id: string | null;
  readonly message_id_unique: boolean;
  readonly attributes: Readonly<Record<string, string>>;
  readonly innerText: TextSummary;
  readonly textContent: TextSummary;
}

export interface InspectionSnapshot {
  readonly page_url: string;
  readonly ready_state: 'loading' | 'interactive' | 'complete';
  readonly title: string;
  readonly generation_in_progress: boolean | 'unknown';
  readonly observed_user_nodes: number;
  readonly observed_assistant_nodes: number;
  readonly observed_message_nodes: number;
  readonly nodes: readonly NodeSummary[];
  readonly nodes_truncated: boolean;
  readonly last_assistant_text_length: number;
  readonly last_assistant_text_byte_length: number;
  readonly last_assistant_text_head: string;
  readonly last_assistant_sha256: string | null;
}

interface ExecutionRecoveryProbeSurface {
  readonly text: string;
  readonly turn_key?: string;
}

interface ExecutionRecoveryProbeBannerCandidate {
  readonly turn_key?: string;
  readonly paragraph_texts: readonly string[];
  readonly retry_control_present: boolean;
  readonly has_non_banner_content: boolean;
}

interface ExecutionRecoveryProbeEvidence {
  readonly transcript_complete: boolean;
  readonly generation_in_progress: boolean | 'unknown';
  readonly messages: readonly ExecutionRecoveryMessage[];
  readonly marker_candidates: readonly ExecutionRecoveryProbeSurface[];
  readonly product_surfaces: readonly ExecutionRecoveryProbeSurface[];
  readonly conversation_turn_keys: readonly string[];
  readonly banner_candidates: readonly ExecutionRecoveryProbeBannerCandidate[];
}

export interface ExecutionRecoveryInspectEvidence {
  readonly cause: ExecutionRecoveryProductCause | null;
  readonly owned_user_turn_key: string | null;
  readonly candidate_assistant_turn_key: string | null;
  readonly retry_control_present: boolean;
  readonly generation_in_progress: boolean | 'unknown';
  readonly reason?: ExecutionRecoveryReasonCode;
}

interface InspectionExpressionResult {
  readonly status: 'ok' | 'surface_unknown';
  readonly reason?: string;
  readonly page_url?: string;
  readonly ready_state?: 'loading' | 'interactive' | 'complete';
  readonly title?: string;
  readonly generation_in_progress?: boolean | 'unknown';
  readonly observed_user_nodes?: number;
  readonly observed_assistant_nodes?: number;
  readonly observed_message_nodes?: number;
  readonly nodes?: readonly NodeSummary[];
  readonly nodes_truncated?: boolean;
  readonly last_assistant_text_length?: number;
  readonly last_assistant_text_byte_length?: number;
  readonly last_assistant_text_head?: string;
  readonly last_assistant_sha256?: string | null;
  readonly execution_recovery_evidence?: ExecutionRecoveryProbeEvidence;
}

interface ExportExpressionResult {
  readonly status: 'ok' | 'not_found' | 'ambiguous' | 'stale_node' | 'surface_unknown';
  readonly reason?: string;
  readonly page_url?: string;
  readonly title?: string;
  readonly role?: MessageRole;
  readonly ordinal?: number;
  readonly document_ordinal?: number;
  readonly message_id?: string | null;
  readonly representation?: TextRepresentation;
  readonly byte_length?: number;
  readonly sha256?: string;
  readonly text?: string;
}

interface HarvestRow {
  readonly role: MessageRole;
  readonly ordinal: number;
  readonly document_ordinal: number;
  readonly message_id: string | null;
  readonly text: string;
  readonly byte_length: number;
  readonly sha256: string;
  readonly completion_ready: boolean | null;
}

interface HarvestSnapshot {
  readonly page_url: string;
  readonly generation_in_progress: boolean | 'unknown';
  readonly rows: readonly HarvestRow[];
}

export interface ProbeDependencies {
  readonly listTargets: (cdp: string) => Promise<readonly CdpTarget[]>;
  readonly evaluate: (target: CompatibleTarget, expression: string, timeoutMs?: number) => Promise<unknown>;
  readonly publish: (destination: string, bytes: Uint8Array) => Promise<void>;
  readonly publishPrimary?: (
    destination: string,
    invocationId: string,
    reply: string,
  ) => Promise<StateLightPublicationResult> | StateLightPublicationResult;
  readonly createPage?: (cdp: string, conversationUrl: string) => Promise<CdpTarget | readonly CdpTarget[]>;
  readonly closePage?: (cdp: string, targetId: string) => Promise<'closed' | 'already_gone'>;
  readonly setTimeout?: (callback: () => void, delay: number) => ReturnType<typeof setTimeout>;
  readonly clearTimeout?: (handle: ReturnType<typeof setTimeout>) => void;
  readonly now?: () => number;
  readonly sleep?: (delay: number) => Promise<void>;
}

export interface ParsedListArgs {
  readonly operation: 'list';
  readonly cdp: string;
}

export interface ParsedInspectArgs {
  readonly operation: 'inspect';
  readonly cdp: string;
  readonly targetId?: string;
  readonly conversationUrl?: string;
  readonly openIfMissing?: true;
  readonly profile?: string;
  readonly invocationId?: string;
}

export interface ParsedExportArgs {
  readonly operation: 'export';
  readonly cdp: string;
  readonly targetId: string;
  readonly role: MessageRole;
  readonly ordinal: number;
  readonly messageId?: string;
  readonly representation: TextRepresentation;
  readonly expectedByteLength: number;
  readonly expectedSha256: string;
  readonly output: string;
}

export interface ParsedLivenessArgs {
  readonly operation: 'liveness';
  readonly cdp: string;
}

export interface ParsedHarvestArgs {
  readonly operation: 'harvest';
  readonly cdp: string;
  readonly profile: string;
  readonly invocationId: string;
  readonly output: string;
}

export type ParsedArgs = ParsedListArgs | ParsedInspectArgs | ParsedExportArgs | ParsedLivenessArgs | ParsedHarvestArgs;

interface ProbeEnvelope {
  readonly schema: typeof PROBE_SCHEMA;
  readonly operation: ProbeOperation;
  readonly status: ProbeStatus;
  readonly diagnostic_only: boolean;
  readonly workflow_authority: 'none';
  readonly [key: string]: unknown;
}

class ProbeError extends Error {
  readonly status: ProbeStatus;
  readonly reason: string;
  readonly details?: Readonly<Record<string, unknown>>;

  constructor(status: ProbeStatus, reason: string, detail?: string, details?: Readonly<Record<string, unknown>>) {
    super(detail ? `${reason}:${detail}` : reason);
    this.name = 'ProbeError';
    this.status = status;
    this.reason = reason;
    this.details = details;
  }
}

function boundedCodePoints(value: string, limit = MAX_TEXT_CODE_POINTS): string {
  return Array.from(value).slice(0, limit).join('');
}

function boundedTailCodePoints(value: string, limit = MAX_TEXT_CODE_POINTS): string {
  const points = Array.from(value);
  return points.slice(Math.max(0, points.length - limit)).join('');
}

function boundedDetail(value: unknown): string {
  return boundedCodePoints(value instanceof Error ? value.message : String(value), MAX_TEXT_CODE_POINTS);
}

function hashBytes(bytes: Uint8Array): string {
  return createHash('sha256').update(bytes).digest('hex');
}

export function summarizeText(value: string): TextSummary {
  const bytes = Buffer.from(value, 'utf8');
  return {
    byte_length: bytes.byteLength,
    code_point_length: Array.from(value).length,
    sha256: hashBytes(bytes),
    head: boundedCodePoints(value),
    tail: boundedTailCodePoints(value),
  };
}

export function normalizeConversationUrl(value: string): string {
  const url = new URL(value);
  if (url.username || url.password) throw new Error('credentials_not_allowed');
  if (url.protocol !== 'https:' && url.protocol !== 'http:') throw new Error('unsupported_protocol');
  url.hash = '';
  url.search = '';
  url.hostname = url.hostname.toLowerCase();
  url.pathname = url.pathname.replace(/\/+$/u, '') || '/';
  return url.toString().replace(/\/$/u, '');
}

export function isCompatibleChatGptUrl(value: string): boolean {
  try {
    const url = new URL(value);
    const hostname = url.hostname.toLowerCase();
    return (CHATGPT_HOSTS.has(hostname) || hostname.endsWith('.chatgpt.com'))
      && (url.protocol === 'https:' || url.protocol === 'http:');
  } catch {
    return false;
  }
}

export function isConversationUrl(value: string): boolean {
  if (!isCompatibleChatGptUrl(value)) return false;
  try {
    return /(?:^|\/)c\/[^/]+(?:$|\/)/u.test(new URL(value).pathname);
  } catch {
    return false;
  }
}

export type ChatGptSurfaceClass = 'conversation' | 'listing' | 'non_chat';

export function classifyChatGptSurfaceUrl(value: string): ChatGptSurfaceClass {
  if (!isCompatibleChatGptUrl(value)) return 'non_chat';
  if (isConversationUrl(value)) return 'conversation';
  try {
    const pathname = new URL(value).pathname.replace(/\/+$/u, '') || '/';
    if (pathname === '/' || /^\/g\/[^/]+$/u.test(pathname) || /^\/gpts(?:\/|$)/u.test(pathname)) {
      return 'listing';
    }
  } catch {
    return 'non_chat';
  }
  return 'non_chat';
}

function safeTitle(value: unknown): string {
  return boundedCodePoints(typeof value === 'string' ? value : '');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isNonNegativeSafeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isBoundedString(value: unknown, maxCodePoints: number): value is string {
  return typeof value === 'string' && Array.from(value).length <= maxCodePoints;
}

function isSha256(value: unknown): value is string {
  return typeof value === 'string' && SHA256_RE.test(value);
}

function isDebuggerWebSocketUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length === 0 || Array.from(value).length > MAX_NORMALIZED_URL_CODE_POINTS) return false;
  try {
    const url = new URL(value);
    return (url.protocol === 'ws:' || url.protocol === 'wss:') && Boolean(url.hostname);
  } catch {
    return false;
  }
}

function malformedSurface(reason = 'malformed_snapshot'): never {
  throw new ProbeError('surface_unknown', reason);
}

function validateTextSummary(value: unknown): TextSummary {
  if (!isRecord(value)
    || !isNonNegativeSafeInteger(value.byte_length)
    || !isNonNegativeSafeInteger(value.code_point_length)
    || !isSha256(value.sha256)
    || !isBoundedString(value.head, MAX_TEXT_CODE_POINTS)
    || !isBoundedString(value.tail, MAX_TEXT_CODE_POINTS)) {
    return malformedSurface();
  }
  const expectedBoundedLength = Math.min(value.code_point_length, MAX_TEXT_CODE_POINTS);
  const headLength = Array.from(value.head).length;
  const tailLength = Array.from(value.tail).length;
  if (headLength !== expectedBoundedLength
    || tailLength !== expectedBoundedLength
    || value.byte_length < value.code_point_length
    || value.byte_length > value.code_point_length * 4) {
    return malformedSurface();
  }
  if (value.code_point_length <= MAX_TEXT_CODE_POINTS) {
    const bytes = Buffer.from(value.head, 'utf8');
    if (value.head !== value.tail
      || bytes.byteLength !== value.byte_length
      || hashBytes(bytes) !== value.sha256) {
      return malformedSurface();
    }
  }
  return {
    byte_length: value.byte_length,
    code_point_length: value.code_point_length,
    sha256: value.sha256,
    head: boundedCodePoints(value.head),
    tail: boundedTailCodePoints(value.tail),
  };
}

function validateAttributes(value: unknown): Readonly<Record<string, string>> {
  if (!isRecord(value)) return malformedSurface();
  const attributes: Record<string, string> = {};
  for (const [name, rawValue] of Object.entries(value)) {
    if (!ALLOWLISTED_ATTRIBUTE_SET.has(name) || !isBoundedString(rawValue, MAX_TEXT_CODE_POINTS)) {
      return malformedSurface();
    }
    attributes[name] = boundedCodePoints(rawValue);
  }
  return attributes;
}

function validateNodeSummary(value: unknown, snapshot: {
  readonly observed_user_nodes: number;
  readonly observed_assistant_nodes: number;
  readonly observed_message_nodes: number;
}): NodeSummary {
  if (!isRecord(value)
    || (value.role !== 'user' && value.role !== 'assistant')
    || !isNonNegativeSafeInteger(value.ordinal)
    || !isNonNegativeSafeInteger(value.document_ordinal)
    || typeof value.message_id_unique !== 'boolean') {
    return malformedSurface();
  }
  if (value.message_id !== null && (typeof value.message_id !== 'string' || !MESSAGE_ID_RE.test(value.message_id))) {
    return malformedSurface();
  }
  if ((value.message_id !== null) !== value.message_id_unique
    || value.ordinal >= (value.role === 'user' ? snapshot.observed_user_nodes : snapshot.observed_assistant_nodes)) {
    return malformedSurface();
  }
  const attributes = validateAttributes(value.attributes);
  const roleStyle = value.role === 'user' ? USER_MESSAGE_STYLE : ASSISTANT_MESSAGE_STYLE;
  if (attributes[MESSAGE_AUTHOR_ROLE_ATTR] !== roleStyle
    || (value.message_id !== null
      && attributes[MESSAGE_ID_ATTR] !== boundedCodePoints(value.message_id))) {
    return malformedSurface();
  }
  return {
    role: value.role,
    ordinal: value.ordinal,
    document_ordinal: value.document_ordinal,
    message_id: value.message_id,
    message_id_unique: value.message_id_unique,
    attributes,
    innerText: validateTextSummary(value.innerText),
    textContent: validateTextSummary(value.textContent),
  };
}

function validateBannerCandidate(value: unknown): ExecutionRecoveryProbeBannerCandidate | undefined {
  if (!isRecord(value)
    || !Array.isArray(value.paragraph_texts)
    || value.paragraph_texts.length > EXECUTION_RECOVERY_MAX_PRODUCT_SURFACES
    || typeof value.retry_control_present !== 'boolean'
    || typeof value.has_non_banner_content !== 'boolean'
    || (value.turn_key !== undefined && !isBoundedString(value.turn_key, MAX_TEXT_CODE_POINTS))) {
    return undefined;
  }
  const paragraphTexts: string[] = [];
  for (const rawText of value.paragraph_texts) {
    if (!isBoundedString(rawText, EXECUTION_RECOVERY_MAX_TEXT_CODE_POINTS)) return undefined;
    paragraphTexts.push(rawText);
  }
  return {
    paragraph_texts: paragraphTexts,
    retry_control_present: value.retry_control_present,
    has_non_banner_content: value.has_non_banner_content,
    ...(typeof value.turn_key === 'string' && value.turn_key ? { turn_key: value.turn_key } : {}),
  };
}

function validateExecutionRecoveryEvidence(value: unknown): ExecutionRecoveryProbeEvidence | undefined {
  if (!isRecord(value)
    || typeof value.transcript_complete !== 'boolean'
    || (typeof value.generation_in_progress !== 'boolean' && value.generation_in_progress !== 'unknown')
    || !Array.isArray(value.messages)
    || value.messages.length > MAX_MESSAGE_SUMMARIES
    || !Array.isArray(value.marker_candidates)
    || value.marker_candidates.length > MAX_MESSAGE_SUMMARIES
    || !Array.isArray(value.product_surfaces)
    || value.product_surfaces.length > EXECUTION_RECOVERY_MAX_PRODUCT_SURFACES
    || !Array.isArray(value.conversation_turn_keys)
    || value.conversation_turn_keys.length > MAX_MESSAGE_SUMMARIES
    || !Array.isArray(value.banner_candidates)
    || value.banner_candidates.length > MAX_MESSAGE_SUMMARIES) {
    return undefined;
  }
  const messages: ExecutionRecoveryMessage[] = [];
  for (const rawMessage of value.messages) {
    if (!isRecord(rawMessage)
      || (rawMessage.role !== 'user' && rawMessage.role !== 'assistant')
      || !isBoundedString(rawMessage.text, EXECUTION_RECOVERY_MAX_TEXT_CODE_POINTS)
      || (rawMessage.turn_key !== undefined && !isBoundedString(rawMessage.turn_key, MAX_TEXT_CODE_POINTS))) {
      return undefined;
    }
    messages.push({
      role: rawMessage.role,
      text: rawMessage.text,
      ...(typeof rawMessage.turn_key === 'string' && rawMessage.turn_key ? { turnKey: rawMessage.turn_key } : {}),
    });
  }
  const markerCandidates: ExecutionRecoveryProbeSurface[] = [];
  for (const rawCandidate of value.marker_candidates) {
    if (!isRecord(rawCandidate)
      || !isBoundedString(rawCandidate.text, EXECUTION_RECOVERY_MAX_TEXT_CODE_POINTS)
      || (rawCandidate.turn_key !== undefined && !isBoundedString(rawCandidate.turn_key, MAX_TEXT_CODE_POINTS))) {
      return undefined;
    }
    markerCandidates.push({
      text: rawCandidate.text,
      ...(typeof rawCandidate.turn_key === 'string' && rawCandidate.turn_key ? { turn_key: rawCandidate.turn_key } : {}),
    });
  }
  const productSurfaces: ExecutionRecoveryProbeSurface[] = [];
  for (const rawSurface of value.product_surfaces) {
    if (!isRecord(rawSurface)
      || !isBoundedString(rawSurface.text, EXECUTION_RECOVERY_MAX_TEXT_CODE_POINTS)
      || (rawSurface.turn_key !== undefined && !isBoundedString(rawSurface.turn_key, MAX_TEXT_CODE_POINTS))) {
      return undefined;
    }
    productSurfaces.push({
      text: rawSurface.text,
      ...(typeof rawSurface.turn_key === 'string' && rawSurface.turn_key ? { turn_key: rawSurface.turn_key } : {}),
    });
  }
  const conversationTurnKeys: string[] = [];
  for (const rawKey of value.conversation_turn_keys) {
    if (!isBoundedString(rawKey, MAX_TEXT_CODE_POINTS)) return undefined;
    conversationTurnKeys.push(rawKey);
  }
  const bannerCandidates: ExecutionRecoveryProbeBannerCandidate[] = [];
  for (const rawCandidate of value.banner_candidates) {
    const candidate = validateBannerCandidate(rawCandidate);
    if (!candidate) return undefined;
    bannerCandidates.push(candidate);
  }
  return {
    transcript_complete: value.transcript_complete,
    generation_in_progress: value.generation_in_progress,
    messages,
    marker_candidates: markerCandidates,
    product_surfaces: productSurfaces,
    conversation_turn_keys: conversationTurnKeys,
    banner_candidates: bannerCandidates,
  };
}

function toClassifierBannerCandidates(
  candidates: readonly ExecutionRecoveryProbeBannerCandidate[],
): ExecutionRecoveryBannerCandidate[] {
  return candidates.map((candidate) => ({
    paragraphTexts: candidate.paragraph_texts,
    retryControlPresent: candidate.retry_control_present,
    hasNonBannerContent: candidate.has_non_banner_content,
    ...(candidate.turn_key ? { turnKey: candidate.turn_key } : {}),
  }));
}

function inspectEvidenceFromClassification(
  generationInProgress: boolean | 'unknown',
  classified: ReturnType<typeof classifyExecutionRecoveryProductError>,
  fallbackReason?: ExecutionRecoveryReasonCode,
): ExecutionRecoveryInspectEvidence {
  const cause = classified.cause ?? null;
  return {
    cause,
    owned_user_turn_key: classified.owned_user_turn_key ?? null,
    candidate_assistant_turn_key: classified.candidate_assistant_turn_key ?? null,
    retry_control_present: classified.retry_control_present,
    generation_in_progress: generationInProgress,
    ...(cause ? {} : { reason: classified.reason ?? fallbackReason ?? 'literal_not_found' }),
  };
}

export function projectExecutionRecoveryInspect(
  value: unknown,
  expectedMarker?: string,
): ExecutionRecoveryInspectEvidence | null {
  if (!isRecord(value) || value.status !== 'ok') return null;
  const evidence = validateExecutionRecoveryEvidence(value.execution_recovery_evidence);
  if (!evidence) {
    return {
      cause: null,
      owned_user_turn_key: null,
      candidate_assistant_turn_key: null,
      retry_control_present: false,
      generation_in_progress: 'unknown',
      reason: 'literal_not_found',
    };
  }

  const bannerCandidates = toClassifierBannerCandidates(evidence.banner_candidates);
  const markerCandidates = evidence.marker_candidates.map((candidate) => ({
    text: candidate.text,
    ...(candidate.turn_key ? { turnKey: candidate.turn_key } : {}),
  }));
  const productSurfaces = evidence.product_surfaces.map((surface) => ({
    text: surface.text,
    ...(surface.turn_key ? { turnKey: surface.turn_key } : {}),
  }));
  if (expectedMarker !== undefined) {
    const classified = classifyExecutionRecoveryProductError({
      marker: expectedMarker,
      transcriptComplete: evidence.transcript_complete,
      generationInProgress: evidence.generation_in_progress,
      messages: evidence.messages,
      conversationTurnKeys: evidence.conversation_turn_keys,
      bannerCandidates,
      markerCandidates,
      productSurfaces,
    });
    return inspectEvidenceFromClassification(evidence.generation_in_progress, classified);
  }

  const markers = new Set<string>();
  for (const message of evidence.messages) {
    if (message.role !== 'user') continue;
    const marker = extractOwnedPromptMarkerToken(message.text);
    if (isOwnedPromptMarker(marker)) markers.add(marker);
  }
  for (const candidate of markerCandidates) {
    const marker = extractOwnedPromptMarkerToken(candidate.text);
    if (isOwnedPromptMarker(marker)) markers.add(marker);
  }

  if (markers.size > 1) {
    return {
      cause: null,
      owned_user_turn_key: null,
      candidate_assistant_turn_key: null,
      retry_control_present: evidence.banner_candidates.some((candidate) => candidate.retry_control_present),
      generation_in_progress: evidence.generation_in_progress,
      reason: 'ambiguous_marker',
    };
  }

  const classified = classifyExecutionRecoveryProductError({
    marker: [...markers][0] ?? '',
    transcriptComplete: evidence.transcript_complete,
    generationInProgress: evidence.generation_in_progress,
    messages: evidence.messages,
    conversationTurnKeys: evidence.conversation_turn_keys,
    bannerCandidates,
    markerCandidates,
    productSurfaces,
  });
  return inspectEvidenceFromClassification(evidence.generation_in_progress, classified);
}

interface IdentityBoundInspectObservation {
  readonly phase: StateLightTurnObservationPhase;
  readonly expectedMarker: string | null;
  readonly conversationUrl: string | null;
}

function readIdentityBoundInspectObservation(args: ParsedInspectArgs): IdentityBoundInspectObservation | null {
  const hasProfile = args.profile !== undefined;
  const hasInvocationId = args.invocationId !== undefined;
  if (hasProfile !== hasInvocationId) {
    throw new ProbeError('input_invalid', 'identity_pair_required');
  }
  if (!hasProfile || !hasInvocationId) return null;
  if (!args.profile || !args.invocationId) {
    throw new ProbeError('input_invalid', 'identity_pair_required');
  }

  const profileKey = configuredProfileKey(args.profile, args.cdp);
  let record;
  try {
    record = readStateLightTurnObservation(profileKey, args.invocationId);
  } catch (error) {
    throw new ProbeError('not_found', 'observation_not_found', boundedDetail(error));
  }
  if (!isOwnedPromptMarker(record.marker)) {
    throw new ProbeError('surface_unknown', 'observation_marker_invalid');
  }
  const observationEligible = record.phase === 'dispatching'
    || record.phase === 'sent_unbound'
    || record.phase === 'sent_unharvested'
    || record.phase === 'harvested';
  return {
    phase: record.phase,
    expectedMarker: observationEligible ? record.marker : null,
    conversationUrl: record.conversation_url,
  };
}

function requireIdentityBoundConversation(
  observation: IdentityBoundInspectObservation | null,
  actualUrl: string,
): void {
  if (!observation?.conversationUrl) return;
  let expected: string;
  let actual: string;
  try {
    expected = normalizeConversationUrl(observation.conversationUrl);
    actual = normalizeConversationUrl(actualUrl);
  } catch {
    throw new ProbeError('surface_unknown', 'conversation_identity_mismatch', undefined, {
      requested_page_url: observation.conversationUrl,
      observed_page_url_hash: hashBytes(Buffer.from(actualUrl, 'utf8')),
    });
  }
  if (!sameConversationIdentity(expected, actual)) {
    throw new ProbeError('surface_unknown', 'conversation_identity_mismatch', undefined, {
      requested_page_url: expected,
      observed_page_url: actual,
    });
  }
}

export function projectExecutionRecoveryCause(value: unknown): ExecutionRecoveryProductCause | null {
  return projectExecutionRecoveryInspect(value)?.cause ?? null;
}

function inspectRecoveryEnvelopeFields(
  value: unknown,
  identityObservation: IdentityBoundInspectObservation | null = null,
): {
  readonly execution_recovery_cause: ExecutionRecoveryProductCause | null;
  readonly execution_recovery_inspect: ExecutionRecoveryInspectEvidence | null;
  readonly identity_bound?: true;
  readonly observation_phase?: StateLightTurnObservationPhase;
} {
  const inspect = identityObservation?.expectedMarker === null
    ? null
    : projectExecutionRecoveryInspect(value, identityObservation?.expectedMarker);
  return {
    execution_recovery_cause: inspect?.cause ?? null,
    execution_recovery_inspect: inspect,
    ...(identityObservation ? {
      identity_bound: true as const,
      observation_phase: identityObservation.phase,
    } : {}),
  };
}

function identityBoundSnapshot(snapshot: InspectionSnapshot): Readonly<Record<string, unknown>> {
  return {
    page_url: snapshot.page_url,
    ready_state: snapshot.ready_state,
    generation_in_progress: snapshot.generation_in_progress,
    observed_user_nodes: snapshot.observed_user_nodes,
    observed_assistant_nodes: snapshot.observed_assistant_nodes,
    observed_message_nodes: snapshot.observed_message_nodes,
    nodes_truncated: snapshot.nodes_truncated,
    last_assistant_text_length: snapshot.last_assistant_text_length,
    last_assistant_text_byte_length: snapshot.last_assistant_text_byte_length,
    last_assistant_sha256: snapshot.last_assistant_sha256,
    text_witnesses_redacted: true,
  };
}

function validateInspectionSnapshot(
  value: unknown,
  target: CompatibleTarget,
  requireResolvedUrlMatch: boolean,
): InspectionSnapshot {
  if (!isRecord(value)) return malformedSurface();
  if (value.status === 'surface_unknown') {
    const reason = isBoundedString(value.reason, MAX_TEXT_CODE_POINTS) ? value.reason : 'uninterpretable_surface';
    throw new ProbeError('surface_unknown', reason);
  }
  if (value.status !== 'ok'
    || !isBoundedString(value.page_url, MAX_NORMALIZED_URL_CODE_POINTS)
    || (value.ready_state !== 'loading'
      && value.ready_state !== 'interactive'
      && value.ready_state !== 'complete')
    || !isBoundedString(value.title, MAX_TEXT_CODE_POINTS)
    || (typeof value.generation_in_progress !== 'boolean' && value.generation_in_progress !== 'unknown')
    || !isNonNegativeSafeInteger(value.observed_user_nodes)
    || !isNonNegativeSafeInteger(value.observed_assistant_nodes)
    || !isNonNegativeSafeInteger(value.observed_message_nodes)
    || !Array.isArray(value.nodes)
    || value.nodes.length > MAX_MESSAGE_SUMMARIES
    || typeof value.nodes_truncated !== 'boolean'
    || !isNonNegativeSafeInteger(value.last_assistant_text_length)
    || !isNonNegativeSafeInteger(value.last_assistant_text_byte_length)
    || !isBoundedString(value.last_assistant_text_head, MAX_TEXT_CODE_POINTS)
    || (value.last_assistant_sha256 !== null && !isSha256(value.last_assistant_sha256))) {
    return malformedSurface();
  }
  if (value.observed_message_nodes !== value.observed_user_nodes + value.observed_assistant_nodes
    || (value.nodes_truncated
      ? value.nodes.length !== MAX_MESSAGE_SUMMARIES || value.observed_message_nodes <= value.nodes.length
      : value.nodes.length !== value.observed_message_nodes)) {
    return malformedSurface();
  }
  const nodeContext = {
    observed_user_nodes: value.observed_user_nodes,
    observed_assistant_nodes: value.observed_assistant_nodes,
    observed_message_nodes: value.observed_message_nodes,
  };
  const nodes = value.nodes.map((node) => validateNodeSummary(node, nodeContext));
  let previousDocumentOrdinal = -1;
  const previousRoleOrdinal: Partial<Record<MessageRole, number>> = {};
  for (const node of nodes) {
    if (node.document_ordinal <= previousDocumentOrdinal) return malformedSurface();
    previousDocumentOrdinal = node.document_ordinal;
    const previous = previousRoleOrdinal[node.role];
    if (previous !== undefined && node.ordinal !== previous + 1) return malformedSurface();
    previousRoleOrdinal[node.role] = node.ordinal;
  }
  if (value.observed_assistant_nodes === 0) {
    if (value.last_assistant_text_length !== 0
      || value.last_assistant_text_byte_length !== 0
      || value.last_assistant_text_head !== ''
      || value.last_assistant_sha256 !== null) return malformedSurface();
  } else {
    if (value.last_assistant_sha256 === null) return malformedSurface();
    const expectedHeadLength = Math.min(value.last_assistant_text_length, MAX_TEXT_CODE_POINTS);
    const lastHeadLength = Array.from(value.last_assistant_text_head).length;
    if (lastHeadLength !== expectedHeadLength
      || value.last_assistant_text_byte_length < value.last_assistant_text_length
      || value.last_assistant_text_byte_length > value.last_assistant_text_length * 4) {
      return malformedSurface();
    }
    if (value.last_assistant_text_length <= MAX_TEXT_CODE_POINTS) {
      const lastBytes = Buffer.from(value.last_assistant_text_head, 'utf8');
      if (lastBytes.byteLength !== value.last_assistant_text_byte_length
        || hashBytes(lastBytes) !== value.last_assistant_sha256) {
        return malformedSurface();
      }
    }
  }
  return {
    page_url: requireActualTargetIdentity(target, value.page_url, requireResolvedUrlMatch),
    ready_state: value.ready_state,
    title: boundedCodePoints(value.title),
    generation_in_progress: value.generation_in_progress,
    observed_user_nodes: value.observed_user_nodes,
    observed_assistant_nodes: value.observed_assistant_nodes,
    observed_message_nodes: value.observed_message_nodes,
    nodes,
    nodes_truncated: value.nodes_truncated,
    last_assistant_text_length: value.last_assistant_text_length,
    last_assistant_text_byte_length: value.last_assistant_text_byte_length,
    last_assistant_text_head: boundedCodePoints(value.last_assistant_text_head),
    last_assistant_sha256: value.last_assistant_sha256,
  };
}

export function toCompatibleTargets(targets: readonly CdpTarget[]): CompatibleTarget[] {
  const compatible: CompatibleTarget[] = [];
  for (const target of targets) {
    if (!isRecord(target) || target.type !== 'page'
      || typeof target.id !== 'string'
      || !TARGET_ID_RE.test(target.id)
      || typeof target.url !== 'string'
      || !isCompatibleChatGptUrl(target.url)) continue;
    let normalized: string;
    try {
      normalized = normalizeConversationUrl(target.url);
    } catch {
      continue;
    }
    if (Array.from(normalized).length > MAX_NORMALIZED_URL_CODE_POINTS) continue;
    compatible.push({
      target_id: target.id,
      normalized_url: normalized,
      title: safeTitle(target.title),
      ...(typeof target.webSocketDebuggerUrl === 'string' ? { web_socket_debugger_url: target.webSocketDebuggerUrl } : {}),
    });
  }
  return compatible;
}

function baseEnvelope(operation: ProbeOperation, status: ProbeStatus): ProbeEnvelope {
  return {
    schema: PROBE_SCHEMA,
    operation,
    status,
    diagnostic_only: operation !== 'harvest',
    workflow_authority: 'none',
  };
}

function parseOptionPairs(tokens: readonly string[]): ReadonlyMap<string, string> {
  const values = new Map<string, string>();
  for (let index = 0; index < tokens.length; index += 2) {
    const key = tokens[index];
    const value = tokens[index + 1];
    if (!key?.startsWith('--') || value === undefined || value.startsWith('--')) {
      throw new ProbeError('input_invalid', 'invalid_option_shape');
    }
    if (values.has(key)) throw new ProbeError('input_invalid', 'duplicate_option', key);
    values.set(key, value);
  }
  return values;
}

function requireOnly(values: ReadonlyMap<string, string>, allowed: readonly string[]): void {
  const set = new Set(allowed);
  for (const key of values.keys()) {
    if (!set.has(key)) throw new ProbeError('input_invalid', 'unknown_option', key);
  }
}

function required(values: ReadonlyMap<string, string>, key: string): string {
  const value = values.get(key);
  if (!value) throw new ProbeError('input_invalid', 'missing_option', key);
  return value;
}

function parseNonNegativeInteger(value: string, key: string): number {
  if (!/^(?:0|[1-9][0-9]*)$/u.test(value)) throw new ProbeError('input_invalid', 'invalid_integer', key);
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed)) throw new ProbeError('input_invalid', 'invalid_integer', key);
  return parsed;
}

function validateCdp(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw new ProbeError('input_invalid', 'invalid_cdp_url');
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') {
    throw new ProbeError('input_invalid', 'invalid_cdp_url');
  }
  return value;
}

export function parseCliArgs(argv: readonly string[]): ParsedArgs {
  const operation = argv[0];
  if (operation !== 'list' && operation !== 'inspect' && operation !== 'export' && operation !== 'liveness' && operation !== 'harvest') {
    throw new ProbeError('input_invalid', 'unknown_operation');
  }
  if ((argv.length - 1) % 2 !== 0) throw new ProbeError('input_invalid', 'invalid_option_shape');
  const values = parseOptionPairs(argv.slice(1));
  const cdp = validateCdp(required(values, '--cdp'));

  if (operation === 'list' || operation === 'liveness') {
    requireOnly(values, ['--cdp']);
    return { operation, cdp };
  }

  if (operation === 'harvest') {
    requireOnly(values, ['--cdp', '--profile', '--invocation-id', '--output']);
    return {
      operation,
      cdp,
      profile: required(values, '--profile'),
      invocationId: required(values, '--invocation-id'),
      output: required(values, '--output'),
    };
  }

  if (operation === 'inspect') {
    requireOnly(values, ['--cdp', '--target-id', '--url', '--open-if-missing', '--profile', '--invocation-id']);
    const targetId = values.get('--target-id');
    const conversationUrl = values.get('--url');
    const openIfMissingValue = values.get('--open-if-missing');
    const hasProfile = values.has('--profile');
    const hasInvocationId = values.has('--invocation-id');
    if (hasProfile !== hasInvocationId) {
      throw new ProbeError('input_invalid', 'identity_pair_required');
    }
    const profile = hasProfile ? required(values, '--profile') : undefined;
    const invocationId = hasInvocationId ? required(values, '--invocation-id') : undefined;
    if ((targetId ? 1 : 0) + (conversationUrl ? 1 : 0) !== 1) {
      throw new ProbeError('input_invalid', 'exactly_one_page_selector_required');
    }
    if (targetId && !TARGET_ID_RE.test(targetId)) throw new ProbeError('input_invalid', 'invalid_target_id');
    if (conversationUrl && !isConversationUrl(conversationUrl)) {
      throw new ProbeError('input_invalid', 'invalid_conversation_url');
    }
    if (openIfMissingValue !== undefined && openIfMissingValue !== 'true') {
      throw new ProbeError('input_invalid', 'open_if_missing_must_be_true');
    }
    if (openIfMissingValue === 'true' && targetId) {
      throw new ProbeError('input_invalid', 'open_if_missing_requires_url');
    }
    return {
      operation,
      cdp,
      ...(targetId ? { targetId } : {}),
      ...(conversationUrl ? { conversationUrl } : {}),
      ...(openIfMissingValue === 'true' ? { openIfMissing: true as const } : {}),
      ...(profile ? { profile } : {}),
      ...(invocationId ? { invocationId } : {}),
    };
  }

  requireOnly(values, [
    '--cdp', '--target-id', '--role', '--ordinal', '--message-id', '--representation',
    '--expected-byte-length', '--expected-sha256', '--output',
  ]);
  const targetId = required(values, '--target-id');
  if (!TARGET_ID_RE.test(targetId)) throw new ProbeError('input_invalid', 'invalid_target_id');
  const role = required(values, '--role');
  if (role !== 'user' && role !== 'assistant') throw new ProbeError('input_invalid', 'invalid_role');
  const representation = required(values, '--representation');
  if (representation !== 'innerText' && representation !== 'textContent') {
    throw new ProbeError('input_invalid', 'invalid_representation');
  }
  const expectedSha256 = required(values, '--expected-sha256').toLowerCase();
  if (!SHA256_RE.test(expectedSha256)) throw new ProbeError('input_invalid', 'invalid_expected_sha256');
  const messageId = values.get('--message-id');
  if (messageId && !MESSAGE_ID_RE.test(messageId)) throw new ProbeError('input_invalid', 'invalid_message_id');
  return {
    operation,
    cdp,
    targetId,
    role,
    ordinal: parseNonNegativeInteger(required(values, '--ordinal'), '--ordinal'),
    ...(messageId ? { messageId } : {}),
    representation,
    expectedByteLength: parseNonNegativeInteger(required(values, '--expected-byte-length'), '--expected-byte-length'),
    expectedSha256,
    output: required(values, '--output'),
  };
}

function cdpBase(cdp: string): string {
  const url = new URL(cdp);
  url.hash = '';
  url.search = '';
  url.pathname = '';
  return url.toString().replace(/\/$/u, '');
}

async function defaultListTargets(cdp: string): Promise<readonly CdpTarget[]> {
  const response = await fetch(`${cdpBase(cdp)}/json/list`, {
    signal: AbortSignal.timeout(CDP_REQUEST_TIMEOUT_MS),
    headers: { accept: 'application/json' },
  });
  if (!response.ok) throw new Error(`cdp_list_http_${response.status}`);
  const value: unknown = await response.json();
  if (!Array.isArray(value)) throw new Error('cdp_list_not_array');
  return value as readonly CdpTarget[];
}

async function defaultCreatePage(cdp: string, conversationUrl: string): Promise<CdpTarget> {
  const response = await fetch(`${cdpBase(cdp)}/json/new?${encodeURIComponent(conversationUrl)}`, {
    method: 'PUT',
    signal: AbortSignal.timeout(CDP_REQUEST_TIMEOUT_MS),
    headers: { accept: 'application/json' },
  });
  if (!response.ok) throw new Error(`cdp_create_http_${response.status}`);
  const value: unknown = await response.json();
  if (!isRecord(value)) throw new Error('cdp_create_not_object');
  return value as CdpTarget;
}

async function defaultClosePage(cdp: string, targetId: string): Promise<'closed' | 'already_gone'> {
  const response = await fetch(`${cdpBase(cdp)}/json/close/${encodeURIComponent(targetId)}`, {
    signal: AbortSignal.timeout(CDP_REQUEST_TIMEOUT_MS),
    headers: { accept: 'text/plain' },
  });
  if (response.status === 404) return 'already_gone';
  if (!response.ok) throw new Error(`cdp_close_http_${response.status}`);
  return 'closed';
}

interface WebSocketLike {
  addEventListener(type: string, listener: (event: { readonly data?: unknown }) => void, options?: { readonly once?: boolean }): void;
  send(data: string): void;
  close(): void;
}

interface WebSocketConstructorLike {
  new(url: string): WebSocketLike;
}

async function defaultEvaluate(target: CompatibleTarget, expression: string, timeoutMs = CDP_REQUEST_TIMEOUT_MS): Promise<unknown> {
  if (!target.web_socket_debugger_url) throw new Error('target_websocket_unavailable');
  const WebSocketCtor = (globalThis as unknown as { WebSocket?: WebSocketConstructorLike }).WebSocket;
  if (!WebSocketCtor) throw new Error('websocket_unavailable');
  const socket = new WebSocketCtor(target.web_socket_debugger_url);
  const commandId = 1;
  return await new Promise<unknown>((resolve, reject) => {
    let settled = false;
    const timer = setTimeout(() => finishReject(new Error('cdp_evaluate_timeout')), timeoutMs);
    const finishResolve = (value: unknown) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.close(); } catch { /* ignore */ }
      resolve(value);
    };
    const finishReject = (error: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      try { socket.close(); } catch { /* ignore */ }
      reject(error);
    };
    socket.addEventListener('open', () => {
      try {
        socket.send(JSON.stringify({
          id: commandId,
          method: 'Runtime.evaluate',
          params: {
            expression,
            returnByValue: true,
            awaitPromise: true,
            userGesture: false,
          },
        }));
      } catch (error) {
        finishReject(error instanceof Error ? error : new Error(String(error)));
      }
    }, { once: true });
    socket.addEventListener('error', () => finishReject(new Error('cdp_websocket_error')), { once: true });
    socket.addEventListener('close', () => {
      if (!settled) finishReject(new Error('cdp_websocket_closed'));
    }, { once: true });
    socket.addEventListener('message', (event) => {
      try {
        const payload = JSON.parse(String(event.data)) as {
          readonly id?: number;
          readonly error?: { readonly message?: string };
          readonly result?: {
            readonly exceptionDetails?: { readonly text?: string };
            readonly result?: { readonly value?: unknown };
          };
        };
        if (payload.id !== commandId) return;
        if (payload.error) return finishReject(new Error(payload.error.message ?? 'cdp_evaluate_error'));
        if (payload.result?.exceptionDetails) {
          return finishReject(new Error(payload.result.exceptionDetails.text ?? 'cdp_expression_exception'));
        }
        finishResolve(payload.result?.result?.value);
      } catch (error) {
        finishReject(error instanceof Error ? error : new Error(String(error)));
      }
    });
  });
}

export interface PublishOperations {
  readonly lstat: typeof lstat;
  readonly open: typeof open;
  readonly unlink: typeof unlink;
}

export const defaultPublishOperations: PublishOperations = { lstat, open, unlink };

export async function publishExactBytes(
  destination: string,
  bytes: Uint8Array,
  ops: PublishOperations = defaultPublishOperations,
): Promise<void> {
  const parent = dirname(destination);
  let parentStat;
  try {
    parentStat = await ops.lstat(parent);
  } catch {
    throw new ProbeError('unsafe_output', 'parent_unavailable');
  }
  if (!parentStat.isDirectory()) throw new ProbeError('unsafe_output', 'parent_not_directory');

  try {
    await ops.lstat(destination);
    throw new ProbeError('unsafe_output', 'destination_exists');
  } catch (error) {
    if (error instanceof ProbeError) throw error;
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== 'ENOENT') throw new ProbeError('unsafe_output', 'destination_uninspectable', code);
  }

  let handle: FileHandle | undefined;
  let created = false;
  try {
    handle = await ops.open(
      destination,
      fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY,
      0o600,
    );
    created = true;
    const stat = await handle.stat();
    if (!stat.isFile()) throw new Error('created_target_not_regular_file');
    let offset = 0;
    while (offset < bytes.byteLength) {
      const result = await handle.write(bytes, offset, bytes.byteLength - offset, offset);
      if (result.bytesWritten <= 0) throw new Error('short_write');
      offset += result.bytesWritten;
    }
    await handle.sync();
    await handle.close();
    handle = undefined;
  } catch (error) {
    if (!created) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code === 'EEXIST' || code === 'ELOOP' || code === 'EISDIR' || code === 'ENOTDIR' || code === 'ENOENT') {
        throw new ProbeError('unsafe_output', 'exclusive_create_refused', code);
      }
      throw new ProbeError('unsafe_output', 'exclusive_create_unavailable', code ?? boundedDetail(error));
    }
    if (handle) {
      try { await handle.close(); } catch { /* cleanup below */ }
    }
    try { await ops.unlink(destination); } catch { /* best effort; never claim validity */ }
    throw new ProbeError('export_failed', 'file_publication_failed', boundedDetail(error));
  }
}

export const defaultDependencies: ProbeDependencies = {
  listTargets: defaultListTargets,
  evaluate: defaultEvaluate,
  publish: publishExactBytes,
  publishPrimary: (destination, invocationId, reply) => publishStateLightReply(destination, invocationId, reply),
  createPage: defaultCreatePage,
  closePage: defaultClosePage,
};

function inspectionExpression(): string {
  const attributes = JSON.stringify(ALLOWLISTED_ATTRIBUTES);
  const productSelector = JSON.stringify(PRODUCT_STATUS_PROBE_SELECTORS.join(', '));
  const turnSelector = JSON.stringify(CONVERSATION_TURN_SECTION_SELECTOR);
  const assistantSelector = JSON.stringify(ASSISTANT_MESSAGE_SELECTOR);
  const retrySelector = JSON.stringify(REGENERATE_THREAD_ERROR_BUTTON_SELECTOR);
  const stopSelector = JSON.stringify(STOP_BUTTON_SELECTOR);
  return `(async () => {
    const MAX_NODES = ${MAX_MESSAGE_SUMMARIES};
    const MAX_TEXT = ${MAX_TEXT_CODE_POINTS};
    const MAX_RECOVERY_TEXT = ${EXECUTION_RECOVERY_MAX_TEXT_CODE_POINTS};
    const MAX_PRODUCT_SURFACES = ${EXECUTION_RECOVERY_MAX_PRODUCT_SURFACES};
    const ATTRS = ${attributes};
    const PRODUCT_SELECTOR = ${productSelector};
    const TURN_SELECTOR = ${turnSelector};
    const ASSISTANT_SELECTOR = ${assistantSelector};
    const RETRY_SELECTOR = ${retrySelector};
    const STOP_SELECTOR = ${stopSelector};
    const CHROME_SELECTOR = ${JSON.stringify(`${ASSISTANT_TURN_ACTION_SELECTOR}, .sr-only, [role="alert"]`)};
    const TIMEOUT_TEXT = ${JSON.stringify('Message delivery timed out. Please try again.')};
    const NETWORK_TEXT = ${JSON.stringify('A network error occurred. Please check your connection and try again. If this issue persists please contact us through our help center at help.openai.com.')};
    const STREAM_TEXT = ${JSON.stringify('Error in message stream')};
    const STREAM_TIMEOUT_TEXT = ${JSON.stringify('ChatGPT stream recovery polling timed out')};
    const MAX_RECOVERY_TURNS = ${MAX_MESSAGE_SUMMARIES};
    const points = (value) => Array.from(value);
    const head = (value) => points(value).slice(0, MAX_TEXT).join('');
    const tail = (value) => { const p = points(value); return p.slice(Math.max(0, p.length - MAX_TEXT)).join(''); };
    const digest = async (value) => {
      const bytes = new TextEncoder().encode(value);
      const hash = await crypto.subtle.digest('SHA-256', bytes);
      return { byte_length: bytes.byteLength, code_point_length: points(value).length, sha256: Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join(''), head: head(value), tail: tail(value) };
    };
    const raw = Array.from(document.querySelectorAll(${JSON.stringify(MESSAGE_NODE_SELECTOR)})).filter((node) => node.getBoundingClientRect().height > 0);
    const roleCounts = { user: 0, assistant: 0 };
    const observed = [];
    for (let documentOrdinal = 0; documentOrdinal < raw.length; documentOrdinal++) {
      const node = raw[documentOrdinal];
      const styleNode = node.querySelector(${JSON.stringify(`[${MESSAGE_AUTHOR_ROLE_ATTR}]`)});
      const rawStyle = styleNode?.getAttribute(${JSON.stringify(MESSAGE_AUTHOR_ROLE_ATTR)});
      const style = rawStyle === ${JSON.stringify(USER_MESSAGE_STYLE)} || rawStyle === ${JSON.stringify(ASSISTANT_MESSAGE_STYLE)} ? rawStyle : String(node.getAttribute(${JSON.stringify(MESSAGE_UNIT_KEY_ATTR)}) || '').endsWith(':user') ? ${JSON.stringify(USER_MESSAGE_STYLE)} : undefined;
      const role = style === ${JSON.stringify(USER_MESSAGE_STYLE)} ? 'user' : style === ${JSON.stringify(ASSISTANT_MESSAGE_STYLE)} ? 'assistant' : undefined;
      if (!role) continue;
      const ordinal = roleCounts[role]++;
      observed.push({ node, styleNode, style, documentOrdinal, role, ordinal, rawMessageId: node.getAttribute(${JSON.stringify(MESSAGE_ID_ATTR)}) });
    }
    if (observed.length === 0) {
      // A fresh turn is active only while the live Stop control exists. The
      // stream-recovery timeout surface is a settled recovery witness even
      // when ChatGPT has dropped all role-bearing message nodes.
      let generatingWithoutNodes = false;
      let rolelessRecoveryHint = false;
      try {
        generatingWithoutNodes = Array.from(document.querySelectorAll(STOP_SELECTOR)).some((element) => element.getBoundingClientRect().height > 0);
      } catch {
        generatingWithoutNodes = false;
      }
      try {
        const markerVisible = Array.from(document.querySelectorAll(TURN_SELECTOR)).some((section) => {
          const text = typeof section.innerText === 'string' ? section.innerText : '';
          return text.includes('OPKTURNV1');
        });
        const rolelessBannerVisible = Array.from(document.querySelectorAll(PRODUCT_SELECTOR)).some((surface) => {
          const text = typeof surface.innerText === 'string' ? surface.innerText.replace(/\\s+/g, ' ').trim() : '';
          return [STREAM_TIMEOUT_TEXT, STREAM_TEXT].some((banner) => text === banner || text === banner + ' Retry');
        });
        rolelessRecoveryHint = markerVisible && rolelessBannerVisible;
      } catch {
        rolelessRecoveryHint = false;
      }
      if (!generatingWithoutNodes && !rolelessRecoveryHint) {
        return { status: 'surface_unknown', reason: 'message_nodes_missing', page_url: location.href, ready_state: document.readyState };
      }
    }
    const messageIdCounts = new Map();
    for (const entry of observed) if (entry.rawMessageId) messageIdCounts.set(entry.rawMessageId, (messageIdCounts.get(entry.rawMessageId) || 0) + 1);
    const selected = observed.slice(Math.max(0, observed.length - MAX_NODES));
    const nodes = [];
    const recoveryMessages = [];
    let recoveryComplete = observed.length <= MAX_NODES;
    for (const entry of selected) {
      const innerText = typeof entry.node.innerText === 'string' ? entry.node.innerText : null;
      const textContent = typeof entry.node.textContent === 'string' ? entry.node.textContent : null;
      if (innerText === null || textContent === null) return { status: 'surface_unknown', reason: 'text_representation_unavailable', page_url: location.href, ready_state: document.readyState };
      const attrs = {};
      for (const name of ATTRS) {
        const value = name === ${JSON.stringify(MESSAGE_AUTHOR_ROLE_ATTR)}
          ? entry.style
          : entry.node.getAttribute(name);
        if (typeof value === 'string') attrs[name] = head(value);
      }
      const unique = Boolean(entry.rawMessageId && messageIdCounts.get(entry.rawMessageId) === 1);
      nodes.push({
        role: entry.role,
        ordinal: entry.ordinal,
        document_ordinal: entry.documentOrdinal,
        message_id: unique ? entry.rawMessageId : null,
        message_id_unique: unique,
        attributes: attrs,
        innerText: await digest(innerText),
        textContent: await digest(textContent),
      });
      {
        let turnKey;
        try { turnKey = entry.node.closest(TURN_SELECTOR)?.getAttribute('data-turn-key') || undefined; } catch { recoveryComplete = false; }
        const boundedText = points(innerText).slice(0, MAX_RECOVERY_TEXT).join('');
        recoveryMessages.push({ role: entry.role, text: boundedText, ...(turnKey ? { turn_key: turnKey } : {}) });
      }
    }
    const lastAssistant = [...observed].reverse().find((entry) => entry.role === 'assistant');
    let lastDigest = null;
    if (lastAssistant) {
      const lastInnerText = typeof lastAssistant.node.innerText === 'string' ? lastAssistant.node.innerText : null;
      if (lastInnerText === null) return { status: 'surface_unknown', reason: 'last_assistant_text_unavailable', page_url: location.href, ready_state: document.readyState };
      lastDigest = await digest(lastInnerText.replace(/\\s+/gu, ' ').trim());
    }
    let generating = 'unknown';
    try {
      generating = Array.from(document.querySelectorAll(STOP_SELECTOR)).some((element) => element.getBoundingClientRect().height > 0);
    } catch {
      generating = 'unknown';
    }
    const productSurfaces = [];
    try {
      const rawProductSurfaces = Array.from(document.querySelectorAll(PRODUCT_SELECTOR));
      for (const surface of rawProductSurfaces.slice(Math.max(0, rawProductSurfaces.length - MAX_PRODUCT_SURFACES))) {
        const text = typeof surface.innerText === 'string' ? surface.innerText : null;
        if (text === null || points(text).length > MAX_RECOVERY_TEXT) {
          recoveryComplete = false;
          continue;
        }
        let turnKey;
        try { turnKey = surface.closest(TURN_SELECTOR)?.getAttribute('data-turn-key') || undefined; } catch { recoveryComplete = false; }
        productSurfaces.push({ text, ...(turnKey ? { turn_key: turnKey } : {}) });
      }
    } catch {
      recoveryComplete = false;
    }
    const conversationTurnKeys = [];
    const markerCandidates = [];
    try {
      for (const section of Array.from(document.querySelectorAll(TURN_SELECTOR))) {
        if (section.getBoundingClientRect().height === 0) continue;
        const turnKey = section.getAttribute('data-turn-key');
        if (typeof turnKey === 'string' && turnKey) conversationTurnKeys.push(turnKey);
        const text = typeof section.innerText === 'string' ? section.innerText : '';
        if (text.includes('OPKTURNV1')) {
          const boundedText = points(text).slice(0, MAX_RECOVERY_TEXT).join('');
          markerCandidates.push({ text: boundedText, ...(turnKey ? { turn_key: turnKey } : {}) });
        }
      }
      if (conversationTurnKeys.length > MAX_RECOVERY_TURNS) {
        conversationTurnKeys.splice(0, conversationTurnKeys.length - MAX_RECOVERY_TURNS);
      }
    } catch {
      recoveryComplete = false;
    }
    const bannerCandidates = [];
    try {
      const assistants = Array.from(document.querySelectorAll(ASSISTANT_SELECTOR));
      const selectedAssistants = assistants.slice(Math.max(0, assistants.length - MAX_RECOVERY_TURNS));
      const collapseRe = /(?:\\s*(?:show more|read more|see more|view more|continue reading)\\s*)+$/iu;
      const normalize = (value) => String(value || '').replace(/\\s+/g, ' ').replace(/help\\.openai\\.com \\.$/u, 'help.openai.com.').trim();
      const isReservedBanner = (value) => {
        const normalized = normalize(value);
        if (normalized === TIMEOUT_TEXT || normalized === NETWORK_TEXT || normalized === STREAM_TEXT) return true;
        const stripped = normalized.replace(collapseRe, '').trim();
        return stripped === TIMEOUT_TEXT || stripped === NETWORK_TEXT || stripped === STREAM_TEXT
          || stripped === TIMEOUT_TEXT + '…' || stripped === TIMEOUT_TEXT + '...'
          || stripped === NETWORK_TEXT + '…' || stripped === NETWORK_TEXT + '...'
          || stripped === STREAM_TEXT + '…' || stripped === STREAM_TEXT + '...';
      };
      const hasNonBannerVisibleText = (assistant) => {
        let remaining = normalize(assistant.innerText || '');
        for (const paragraph of Array.from(assistant.querySelectorAll('p'))) {
          const text = paragraph.innerText || '';
          if (text && isReservedBanner(text)) remaining = remaining.replace(normalize(text), '');
        }
        try {
          const retry = assistant.querySelector(RETRY_SELECTOR);
          if (retry) remaining = remaining.replace(normalize(retry.innerText || ''), '');
        } catch {}
        try {
          for (const chrome of Array.from(assistant.querySelectorAll(CHROME_SELECTOR))) {
            remaining = remaining.replace(normalize(chrome.innerText || ''), '');
          }
        } catch {}
        return remaining.replace(/\\s+/g, ' ').trim().length > 0;
      };
      for (const assistant of selectedAssistants) {
        const paragraphTexts = [];
        for (const paragraph of Array.from(assistant.querySelectorAll('p'))) {
          const text = typeof paragraph.innerText === 'string' ? paragraph.innerText : null;
          if (text === null) {
            recoveryComplete = false;
            continue;
          }
          const bounded = points(text).slice(0, MAX_RECOVERY_TEXT).join('');
          if (bounded) paragraphTexts.push(bounded);
        }
        let retryControlPresent = false;
        try { retryControlPresent = Boolean(assistant.querySelector(RETRY_SELECTOR)); } catch { recoveryComplete = false; }
        let hasNonBannerContent = false;
        try { hasNonBannerContent = hasNonBannerVisibleText(assistant); } catch { recoveryComplete = false; }
        let turnKey;
        try { turnKey = assistant.closest(TURN_SELECTOR)?.getAttribute('data-turn-key') || undefined; } catch { recoveryComplete = false; }
        bannerCandidates.push({
          paragraph_texts: paragraphTexts,
          retry_control_present: retryControlPresent,
          has_non_banner_content: hasNonBannerContent,
          ...(turnKey ? { turn_key: turnKey } : {}),
        });
      }
    } catch {
      recoveryComplete = false;
    }
    return {
      status: 'ok',
      page_url: location.href,
      ready_state: document.readyState,
      title: head(document.title || ''),
      generation_in_progress: generating,
      observed_user_nodes: roleCounts.user,
      observed_assistant_nodes: roleCounts.assistant,
      observed_message_nodes: observed.length,
      nodes,
      nodes_truncated: observed.length > MAX_NODES,
      last_assistant_text_length: lastDigest ? lastDigest.code_point_length : 0,
      last_assistant_text_byte_length: lastDigest ? lastDigest.byte_length : 0,
      last_assistant_text_head: lastDigest ? lastDigest.head : '',
      last_assistant_sha256: lastDigest ? lastDigest.sha256 : null,
      execution_recovery_evidence: {
        transcript_complete: recoveryComplete,
        generation_in_progress: generating,
        messages: recoveryMessages,
        marker_candidates: markerCandidates,
        product_surfaces: productSurfaces,
        conversation_turn_keys: conversationTurnKeys,
        banner_candidates: bannerCandidates,
      },
    };
  })()`;
}

export const INSPECTION_EXPRESSION = inspectionExpression();

export const LIVENESS_EXPRESSION = `(() => ({
  status: 'ok',
  ready_state: document.readyState,
  page_url: location.href,
}))()`;

export const HARVEST_EXPRESSION = `(async () => {
  const raw = Array.from(document.querySelectorAll(${JSON.stringify(MESSAGE_NODE_SELECTOR)})).filter((node) => node.getBoundingClientRect().height > 0);
  const roleCounts = { user: 0, assistant: 0 };
  const rows = [];
  for (let documentOrdinal = 0; documentOrdinal < raw.length; documentOrdinal++) {
    const node = raw[documentOrdinal];
    const rawStyle = node.querySelector(${JSON.stringify(`[${MESSAGE_AUTHOR_ROLE_ATTR}]`)})?.getAttribute(${JSON.stringify(MESSAGE_AUTHOR_ROLE_ATTR)});
    const style = rawStyle === ${JSON.stringify(USER_MESSAGE_STYLE)} || rawStyle === ${JSON.stringify(ASSISTANT_MESSAGE_STYLE)} ? rawStyle : String(node.getAttribute(${JSON.stringify(MESSAGE_UNIT_KEY_ATTR)}) || '').endsWith(':user') ? ${JSON.stringify(USER_MESSAGE_STYLE)} : undefined;
    const role = style === ${JSON.stringify(USER_MESSAGE_STYLE)} ? 'user' : style === ${JSON.stringify(ASSISTANT_MESSAGE_STYLE)} ? 'assistant' : undefined;
    if (!role) continue;
    const text = typeof node.innerText === 'string' ? node.innerText : null;
    if (text === null) return { status: 'surface_unknown', reason: 'text_representation_unavailable', page_url: location.href };
    const bytes = new TextEncoder().encode(text);
    const hash = await crypto.subtle.digest('SHA-256', bytes);
    let completion_ready = null;
    if (role === 'assistant') {
      try {
        const turn = node.closest(${JSON.stringify(CONVERSATION_TURN_SECTION_SELECTOR)}) || node;
        completion_ready = !turn.querySelector(${JSON.stringify(ASSISTANT_TURN_IN_PROGRESS_SELECTOR)})
          && Boolean(turn.querySelector(${JSON.stringify(ASSISTANT_TURN_ACTION_SELECTOR)}));
      } catch {
        completion_ready = false;
      }
    }
    rows.push({
      role,
      ordinal: roleCounts[role]++,
      document_ordinal: documentOrdinal,
      message_id: node.getAttribute(${JSON.stringify(MESSAGE_ID_ATTR)}),
      text,
      byte_length: bytes.byteLength,
      sha256: Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join(''),
      completion_ready,
    });
  }
  if (rows.length === 0) return { status: 'surface_unknown', reason: 'message_nodes_missing', page_url: location.href };
  let generation_in_progress = 'unknown';
  try {
    generation_in_progress = Boolean(document.querySelector(${JSON.stringify(STOP_BUTTON_SELECTOR)}));
  } catch {
    generation_in_progress = 'unknown';
  }
  return { status: 'ok', page_url: location.href, generation_in_progress, rows };
})()`;

interface LivenessRow {
  readonly target_id: string;
  readonly normalized_url: string;
  readonly title: string;
  readonly liveness: 'responsive' | 'unresponsive' | 'unavailable';
  readonly reason: string;
}

function clockNow(deps: ProbeDependencies): number {
  return deps.now?.() ?? Date.now();
}

function delay(deps: ProbeDependencies, milliseconds: number): Promise<void> {
  if (deps.sleep) return deps.sleep(milliseconds);
  return new Promise((resolve) => {
    const timer = deps.setTimeout ?? setTimeout;
    timer(resolve, milliseconds);
  });
}

function withTimeout<T>(
  promise: Promise<T>,
  milliseconds: number,
  deps: ProbeDependencies,
  reason: string,
): Promise<T> {
  const setTimer = deps.setTimeout ?? setTimeout;
  const clearTimer = deps.clearTimeout ?? clearTimeout;
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    const timer = setTimer(() => {
      if (settled) return;
      settled = true;
      reject(new ProbeError('unavailable', reason));
    }, milliseconds);
    promise.then((value) => {
      if (settled) return;
      settled = true;
      clearTimer(timer);
      resolve(value);
    }, (error: unknown) => {
      if (settled) return;
      settled = true;
      clearTimer(timer);
      reject(error);
    });
  });
}

function readinessKey(snapshot: InspectionSnapshot): string {
  return JSON.stringify({
    observed_user_nodes: snapshot.observed_user_nodes,
    user_nodes: snapshot.nodes
      .filter((node) => node.role === 'user')
      .map((node) => ({
        ordinal: node.ordinal,
        document_ordinal: node.document_ordinal,
        message_id: node.message_id,
        innerText_sha256: node.innerText.sha256,
        textContent_sha256: node.textContent.sha256,
      })),
  });
}

function normalizedConversationIdentity(value: unknown): string | undefined {
  if (!isRecord(value) || typeof value.page_url !== 'string' || !isConversationUrl(value.page_url)) return undefined;
  try {
    const normalized = normalizeConversationUrl(value.page_url);
    return Array.from(normalized).length <= MAX_NORMALIZED_URL_CODE_POINTS ? normalized : undefined;
  } catch {
    return undefined;
  }
}

function conversationIdFromUrl(value: string): string | undefined {
  if (!isConversationUrl(value)) return undefined;
  try {
    const match = /(?:^|\/)c\/([^/]+)(?:$|\/)/u.exec(new URL(value).pathname);
    return match?.[1];
  } catch {
    return undefined;
  }
}

function sameConversationIdentity(expected: string, actual: string): boolean {
  if (expected === actual) return true;
  const expectedId = conversationIdFromUrl(expected);
  const actualId = conversationIdFromUrl(actual);
  return expectedId !== undefined && actualId !== undefined && expectedId === actualId;
}

function conversationIdentityMismatchDetails(
  requestedUrl: string,
  value: unknown,
): Readonly<Record<string, unknown>> {
  const details: Record<string, unknown> = { requested_page_url: requestedUrl };
  const observed = normalizedConversationIdentity(value);
  if (observed !== undefined) {
    details.observed_page_url = observed;
  } else if (isRecord(value) && typeof value.page_url === 'string') {
    details.observed_page_url_hash = hashBytes(Buffer.from(value.page_url, 'utf8'));
  }
  return details;
}

function readinessTimeoutError(
  lastRejectionReason: string,
  readyState: InspectionSnapshot['ready_state'] | 'unknown',
): ProbeError {
  return new ProbeError('surface_unknown', 'readiness_timeout', undefined, {
    last_rejection_reason: lastRejectionReason,
    ready_state: readyState,
  });
}

async function inspectWithReadiness(
  target: CompatibleTarget,
  requestedIdentity: string,
  deps: ProbeDependencies,
): Promise<{ readonly snapshot: InspectionSnapshot; readonly raw: unknown }> {
  const deadline = clockNow(deps) + ACQUISITION_READINESS_TIMEOUT_MS;
  let previousKey: string | undefined;
  let lastRejectionReason = 'no_sample';
  let lastReadyState: InspectionSnapshot['ready_state'] | 'unknown' = 'unknown';
  while (clockNow(deps) < deadline) {
    const remaining = deadline - clockNow(deps);
    if (remaining <= 0) break;
    let value: unknown;
    try {
      value = await withTimeout(
        deps.evaluate(target, INSPECTION_EXPRESSION, Math.min(CDP_REQUEST_TIMEOUT_MS, remaining)),
        remaining,
        deps,
        'readiness_sample_timeout',
      );
    } catch (error) {
      if ((error instanceof ProbeError && error.reason === 'readiness_sample_timeout')
        || (error instanceof Error && error.message === 'cdp_evaluate_timeout')) {
        throw readinessTimeoutError(lastRejectionReason, lastReadyState);
      }
      throw new ProbeError('unavailable', 'target_read_unavailable', boundedDetail(error));
    }
    if (isRecord(value)
      && (value.ready_state === 'loading'
        || value.ready_state === 'interactive'
        || value.ready_state === 'complete')) {
      lastReadyState = value.ready_state;
    }
    if (clockNow(deps) >= deadline) {
      throw readinessTimeoutError(lastRejectionReason, lastReadyState);
    }
    const actualIdentity = normalizedConversationIdentity(value);
    if (actualIdentity !== undefined && !sameConversationIdentity(requestedIdentity, actualIdentity)) {
      throw new ProbeError(
        'surface_unknown',
        'conversation_identity_mismatch',
        undefined,
        conversationIdentityMismatchDetails(requestedIdentity, value),
      );
    }
    try {
      const snapshot = validateInspectionSnapshot(value, target, false);
      if (!sameConversationIdentity(requestedIdentity, snapshot.page_url)) {
        throw new ProbeError(
          'surface_unknown',
          'conversation_identity_mismatch',
          undefined,
          conversationIdentityMismatchDetails(requestedIdentity, snapshot),
        );
      }
      if (snapshot.ready_state !== 'loading') {
        const key = readinessKey(snapshot);
        if (key === previousKey) return { snapshot, raw: value };
        previousKey = key;
        lastRejectionReason = 'readiness_not_stable';
      } else {
        previousKey = undefined;
        lastRejectionReason = 'document_loading';
      }
    } catch (error) {
      if (!(error instanceof ProbeError) || error.status !== 'surface_unknown') throw error;
      lastRejectionReason = error.reason;
    }
    if (clockNow(deps) >= deadline) break;
    await delay(deps, Math.min(ACQUISITION_READINESS_INTERVAL_MS, Math.max(0, deadline - clockNow(deps))));
  }
  throw readinessTimeoutError(lastRejectionReason, lastReadyState);
}

function validateCreatedTarget(
  value: unknown,
  requestedIdentity: string,
  preExistingTargetIds: ReadonlySet<string>,
): CompatibleTarget {
  if (Array.isArray(value)) throw new ProbeError('unavailable', 'create_result_ambiguous');
  if (!isRecord(value)) throw new ProbeError('unavailable', 'create_result_malformed');
  const rawTarget = value as CdpTarget;
  if (rawTarget.type !== 'page'
    || typeof rawTarget.id !== 'string'
    || !TARGET_ID_RE.test(rawTarget.id)
    || preExistingTargetIds.has(rawTarget.id)) {
    throw new ProbeError('unavailable', preExistingTargetIds.has(rawTarget.id ?? '') ? 'create_result_contradictory' : 'create_result_malformed');
  }
  if (!isDebuggerWebSocketUrl(rawTarget.webSocketDebuggerUrl)) {
    throw new ProbeError('unavailable', 'create_target_websocket_unavailable');
  }
  let normalizedUrl = requestedIdentity;
  if (typeof rawTarget.url === 'string' && isCompatibleChatGptUrl(rawTarget.url)) {
    try {
      normalizedUrl = normalizeConversationUrl(rawTarget.url);
    } catch {
      normalizedUrl = requestedIdentity;
    }
  }
  return {
    target_id: rawTarget.id,
    normalized_url: normalizedUrl,
    title: safeTitle(rawTarget.title),
    web_socket_debugger_url: rawTarget.webSocketDebuggerUrl,
  };
}

async function inspectAcquiredUrl(
  args: ParsedInspectArgs,
  deps: ProbeDependencies,
  identityObservation: IdentityBoundInspectObservation | null = null,
): Promise<ProbeEnvelope> {
  const requestedIdentity = normalizeConversationUrl(args.conversationUrl!);
  const rawTargets = await listTargetCensus(args.cdp, deps);
  const targets = toCompatibleTargets(rawTargets);
  const preExistingTargetIds = new Set(
    rawTargets
      .filter((target) => typeof target.id === 'string' && TARGET_ID_RE.test(target.id))
      .map((target) => target.id as string),
  );
  const matches = targets.filter((target) => target.normalized_url === requestedIdentity);
  if (matches.length > 1) throw new ProbeError('ambiguous', 'target_url_ambiguous');
  if (matches.length === 1) {
    const target = matches[0]!;
    if (!target.web_socket_debugger_url) throw new ProbeError('unavailable', 'target_attach_unavailable');
    let value: unknown;
    try {
      value = await deps.evaluate(target, INSPECTION_EXPRESSION);
    } catch (error) {
      throw new ProbeError('unavailable', 'target_read_unavailable', boundedDetail(error));
    }
    const snapshot = validateInspectionSnapshot(value, target, true);
    return {
      ...baseEnvelope('inspect', 'ok'),
      target_id: target.target_id,
      acquisition: 'reused',
      ...inspectRecoveryEnvelopeFields(value, identityObservation),
      snapshot: identityObservation ? identityBoundSnapshot(snapshot) : snapshot,
    };
  }
  if (!args.openIfMissing && !identityObservation) throw new ProbeError('not_found', 'target_not_found');
  if (!deps.createPage) throw new ProbeError('unavailable', 'page_create_unavailable');

  let ownedTarget: CompatibleTarget;
  try {
    const created = await withTimeout(
      deps.createPage(args.cdp, requestedIdentity),
      CDP_REQUEST_TIMEOUT_MS,
      deps,
      'page_create_timeout',
    );
    ownedTarget = validateCreatedTarget(created, requestedIdentity, preExistingTargetIds);
  } catch (error) {
    if (error instanceof ProbeError) throw error;
    throw new ProbeError('unavailable', 'page_create_failed', boundedDetail(error));
  }

  let primaryError: ProbeError | undefined;
  let finalInspection: Awaited<ReturnType<typeof inspectWithReadiness>> | undefined;
  try {
    finalInspection = await inspectWithReadiness(ownedTarget, requestedIdentity, deps);
  } catch (error) {
    primaryError = error instanceof ProbeError
      ? error
      : new ProbeError('unavailable', 'target_read_unavailable', boundedDetail(error));
  }

  let cleanup: 'closed' | 'already_gone' | 'cleanup_failed';
  let cleanupDetail: string | undefined;
  try {
    if (!deps.closePage) throw new Error('page_close_unavailable');
    const result = await withTimeout(
      deps.closePage(args.cdp, ownedTarget.target_id),
      CDP_REQUEST_TIMEOUT_MS,
      deps,
      'page_close_timeout',
    );
    if (result !== 'closed' && result !== 'already_gone') throw new Error('invalid_close_result');
    cleanup = result;
  } catch (error) {
    cleanup = 'cleanup_failed';
    cleanupDetail = boundedDetail(error);
  }

  const details = {
    ...primaryError?.details,
    acquisition: 'created',
    owned_target_id: ownedTarget.target_id,
    readiness_timeout_ms: ACQUISITION_READINESS_TIMEOUT_MS,
    readiness_interval_ms: ACQUISITION_READINESS_INTERVAL_MS,
    cleanup,
    ...(cleanupDetail ? { cleanup_detail: cleanupDetail } : {}),
  };
  if (primaryError) {
    throw new ProbeError(primaryError.status, primaryError.reason, primaryError.message, details);
  }
  if (cleanup === 'cleanup_failed') {
    throw new ProbeError('cleanup_failed', 'cleanup_failed', cleanupDetail, details);
  }
  return {
    ...baseEnvelope('inspect', 'ok'),
    target_id: ownedTarget.target_id,
    acquisition: 'created',
    owned_target_id: ownedTarget.target_id,
    readiness_timeout_ms: ACQUISITION_READINESS_TIMEOUT_MS,
    readiness_interval_ms: ACQUISITION_READINESS_INTERVAL_MS,
    cleanup,
    ...(identityObservation ? inspectRecoveryEnvelopeFields(finalInspection!.raw, identityObservation) : {
      execution_recovery_cause: null,
      execution_recovery_inspect: {
        cause: null,
        owned_user_turn_key: null,
        candidate_assistant_turn_key: null,
        retry_control_present: false,
        generation_in_progress: 'unknown',
        reason: 'no_owned_prompt',
      },
    }),
    snapshot: identityObservation
      ? identityBoundSnapshot(finalInspection!.snapshot)
      : finalInspection!.snapshot,
  };
}

function livenessRow(
  target: CompatibleTarget,
  liveness: LivenessRow['liveness'],
  reason: string,
): LivenessRow {
  return {
    target_id: target.target_id,
    normalized_url: target.normalized_url,
    title: target.title,
    liveness,
    reason: boundedCodePoints(reason),
  };
}

async function settleLivenessTarget(target: CompatibleTarget, deps: ProbeDependencies): Promise<LivenessRow> {
  if (!target.web_socket_debugger_url) {
    return livenessRow(target, 'unavailable', 'target_websocket_unavailable');
  }
  try {
    const value = await withTimeout(
      deps.evaluate(target, LIVENESS_EXPRESSION, LIVENESS_TARGET_TIMEOUT_MS),
      LIVENESS_TARGET_TIMEOUT_MS,
      deps,
      'liveness_target_timeout',
    );
    if (!isRecord(value)
      || value.status !== 'ok'
      || (value.ready_state !== 'loading' && value.ready_state !== 'interactive' && value.ready_state !== 'complete')) {
      return livenessRow(target, 'unavailable', 'invalid_liveness_response');
    }
    return livenessRow(target, 'responsive', 'target_probe_ok');
  } catch (error) {
    if ((error instanceof ProbeError && error.reason === 'liveness_target_timeout')
      || (error instanceof Error && error.message === 'cdp_evaluate_timeout')) {
      return livenessRow(target, 'unresponsive', 'liveness_target_timeout');
    }
    return livenessRow(target, 'unavailable', boundedDetail(error));
  }
}

async function runLiveness(args: ParsedLivenessArgs, deps: ProbeDependencies): Promise<ProbeEnvelope> {
  if (CDP_REQUEST_TIMEOUT_MS + LIVENESS_TARGET_TIMEOUT_MS >= LIVENESS_TOTAL_TIMEOUT_MS) {
    throw new ProbeError('unavailable', 'invalid_liveness_deadline_constants');
  }
  const startedAt = clockNow(deps);
  let targets: CompatibleTarget[];
  try {
    const rawTargets = await withTimeout(
      deps.listTargets(args.cdp),
      CDP_REQUEST_TIMEOUT_MS,
      deps,
      'liveness_census_timeout',
    );
    targets = toCompatibleTargets(rawTargets);
  } catch (error) {
    if (error instanceof ProbeError && error.reason === 'liveness_census_timeout') throw error;
    throw new ProbeError('unavailable', 'cdp_unavailable', boundedDetail(error));
  }
  const admitted = targets.slice(0, LIVENESS_FAN_OUT);
  const rows = await Promise.all(admitted.map((target) => settleLivenessTarget(target, deps)));
  const elapsed = clockNow(deps) - startedAt;
  return {
    ...baseEnvelope('liveness', 'ok'),
    targets: rows,
    targets_truncated: targets.length > LIVENESS_FAN_OUT,
    observed_compatible_targets: targets.length,
    unresponsive_target_ids: rows.filter((row) => row.liveness === 'unresponsive').map((row) => row.target_id),
    liveness_fan_out: LIVENESS_FAN_OUT,
    liveness_target_timeout_ms: LIVENESS_TARGET_TIMEOUT_MS,
    liveness_total_timeout_ms: LIVENESS_TOTAL_TIMEOUT_MS,
    liveness_elapsed_ms: Math.max(0, elapsed),
    liveness_total_deadline_exceeded: elapsed > LIVENESS_TOTAL_TIMEOUT_MS,
  };
}

export interface ExportWitness {
  readonly role: MessageRole;
  readonly ordinal: number;
  readonly messageId?: string;
  readonly representation: TextRepresentation;
  readonly expectedByteLength: number;
  readonly expectedSha256: string;
}

export function buildExportExpression(witness: ExportWitness): string {
  const encoded = Buffer.from(JSON.stringify(witness), 'utf8').toString('base64');
  return `(async () => {
    const witness = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob('${encoded}'), (c) => c.charCodeAt(0))));
    const raw = Array.from(document.querySelectorAll(${JSON.stringify(MESSAGE_NODE_SELECTOR)})).filter((node) => node.getBoundingClientRect().height > 0);
    const roleCounts = { user: 0, assistant: 0 };
    const nodes = raw.map((node, documentOrdinal) => {
      const rawStyle = node.querySelector(${JSON.stringify(`[${MESSAGE_AUTHOR_ROLE_ATTR}]`)})?.getAttribute(${JSON.stringify(MESSAGE_AUTHOR_ROLE_ATTR)});
      const style = rawStyle === ${JSON.stringify(USER_MESSAGE_STYLE)} || rawStyle === ${JSON.stringify(ASSISTANT_MESSAGE_STYLE)} ? rawStyle : String(node.getAttribute(${JSON.stringify(MESSAGE_UNIT_KEY_ATTR)}) || '').endsWith(':user') ? ${JSON.stringify(USER_MESSAGE_STYLE)} : undefined;
      const role = style === ${JSON.stringify(USER_MESSAGE_STYLE)} ? 'user' : style === ${JSON.stringify(ASSISTANT_MESSAGE_STYLE)} ? 'assistant' : undefined;
      if (!role) return null;
      const ordinal = roleCounts[role]++;
      return { node, role, ordinal, documentOrdinal, messageId: node.getAttribute(${JSON.stringify(MESSAGE_ID_ATTR)}) };
    }).filter(Boolean);
    if (nodes.length === 0) return { status: 'surface_unknown', reason: 'message_nodes_missing' };
    const idCounts = new Map();
    for (const entry of nodes) if (entry.messageId) idCounts.set(entry.messageId, (idCounts.get(entry.messageId) || 0) + 1);
    let candidates;
    if (witness.messageId) {
      candidates = nodes.filter((entry) => entry.messageId === witness.messageId);
      if (candidates.length === 0) return { status: 'not_found', reason: 'message_id_not_found' };
      if (candidates.length > 1) return { status: 'ambiguous', reason: 'message_id_ambiguous' };
    } else {
      candidates = nodes.filter((entry) => entry.role === witness.role && entry.ordinal === witness.ordinal);
      if (candidates.length === 0) return { status: 'not_found', reason: 'role_ordinal_not_found' };
      if (candidates.length > 1) return { status: 'ambiguous', reason: 'role_ordinal_ambiguous' };
    }
    const candidate = candidates[0];
    if (candidate.role !== witness.role || candidate.ordinal !== witness.ordinal) return { status: 'stale_node', reason: 'role_ordinal_changed' };
    if (witness.messageId && candidate.messageId !== witness.messageId) return { status: 'stale_node', reason: 'message_id_changed' };
    if (!witness.messageId && candidate.messageId && idCounts.get(candidate.messageId) === 1) return { status: 'stale_node', reason: 'message_id_required' };
    const text = witness.representation === 'innerText'
      ? (typeof candidate.node.innerText === 'string' ? candidate.node.innerText : null)
      : (typeof candidate.node.textContent === 'string' ? candidate.node.textContent : null);
    if (text === null) return { status: 'surface_unknown', reason: 'text_representation_unavailable' };
    const bytes = new TextEncoder().encode(text);
    const hash = await crypto.subtle.digest('SHA-256', bytes);
    const sha256 = Array.from(new Uint8Array(hash), (b) => b.toString(16).padStart(2, '0')).join('');
    if (bytes.byteLength !== witness.expectedByteLength || sha256 !== witness.expectedSha256) return { status: 'stale_node', reason: 'representation_witness_mismatch' };
    return {
      status: 'ok',
      page_url: location.href,
      title: Array.from(document.title || '').slice(0, ${MAX_TEXT_CODE_POINTS}).join(''),
      role: candidate.role,
      ordinal: candidate.ordinal,
      document_ordinal: candidate.documentOrdinal,
      message_id: witness.messageId || null,
      representation: witness.representation,
      byte_length: bytes.byteLength,
      sha256,
      text,
    };
  })()`;
}

function resolveTargetById(targets: readonly CompatibleTarget[], targetId: string): CompatibleTarget {
  const matches = targets.filter((target) => target.target_id === targetId);
  if (matches.length === 0) throw new ProbeError('not_found', 'target_not_found');
  if (matches.length > 1) throw new ProbeError('ambiguous', 'target_id_ambiguous');
  return matches[0]!;
}

function resolveTargetByUrl(targets: readonly CompatibleTarget[], conversationUrl: string): CompatibleTarget {
  const normalized = normalizeConversationUrl(conversationUrl);
  const matches = targets.filter((target) => target.normalized_url === normalized);
  if (matches.length === 0) throw new ProbeError('not_found', 'target_not_found');
  if (matches.length > 1) throw new ProbeError('ambiguous', 'target_url_ambiguous');
  return matches[0]!;
}

async function listTargetCensus(cdp: string, deps: ProbeDependencies): Promise<readonly CdpTarget[]> {
  try {
    return await withTimeout(deps.listTargets(cdp), CDP_REQUEST_TIMEOUT_MS, deps, 'target_census_timeout');
  } catch (error) {
    throw new ProbeError('unavailable', 'cdp_unavailable', boundedDetail(error));
  }
}

async function availableTargets(cdp: string, deps: ProbeDependencies): Promise<CompatibleTarget[]> {
  return toCompatibleTargets(await listTargetCensus(cdp, deps));
}

function requireActualTargetIdentity(
  target: CompatibleTarget,
  rawPageUrl: string | undefined,
  requireResolvedUrlMatch: boolean,
): string {
  if (!rawPageUrl || !isCompatibleChatGptUrl(rawPageUrl)) {
    throw new ProbeError('surface_unknown', 'page_url_unavailable');
  }
  const actual = normalizeConversationUrl(rawPageUrl);
  if (Array.from(actual).length > MAX_NORMALIZED_URL_CODE_POINTS) {
    throw new ProbeError('surface_unknown', 'page_url_too_long');
  }
  if (requireResolvedUrlMatch && actual !== target.normalized_url) {
    throw new ProbeError('not_found', 'target_url_changed');
  }
  return actual;
}

function validateHarvestSnapshot(value: unknown, target: CompatibleTarget): HarvestSnapshot {
  if (!isRecord(value)) return malformedSurface('malformed_harvest_snapshot');
  if (value.status === 'surface_unknown') {
    throw new ProbeError('surface_unknown', typeof value.reason === 'string' ? value.reason : 'harvest_surface_unknown');
  }
  if (value.status !== 'ok'
    || typeof value.page_url !== 'string'
    || (typeof value.generation_in_progress !== 'boolean' && value.generation_in_progress !== 'unknown')
    || !Array.isArray(value.rows)) {
    return malformedSurface('malformed_harvest_snapshot');
  }
  const pageUrl = requireActualTargetIdentity(target, value.page_url, false);
  const rows: HarvestRow[] = [];
  let previousDocumentOrdinal = -1;
  for (const raw of value.rows) {
    if (!isRecord(raw)
      || (raw.role !== 'user' && raw.role !== 'assistant')
      || !isNonNegativeSafeInteger(raw.ordinal)
      || !isNonNegativeSafeInteger(raw.document_ordinal)
      || raw.document_ordinal <= previousDocumentOrdinal
      || (raw.message_id !== null && (typeof raw.message_id !== 'string' || !MESSAGE_ID_RE.test(raw.message_id)))
      || typeof raw.text !== 'string'
      || !isNonNegativeSafeInteger(raw.byte_length)
      || !isSha256(raw.sha256)
      || (raw.role === 'assistant' ? typeof raw.completion_ready !== 'boolean' : raw.completion_ready !== null)) {
      return malformedSurface('malformed_harvest_snapshot');
    }
    const bytes = Buffer.from(raw.text, 'utf8');
    if (bytes.byteLength !== raw.byte_length || hashBytes(bytes) !== raw.sha256) {
      throw new ProbeError('stale_node', 'harvest_page_host_witness_mismatch');
    }
    previousDocumentOrdinal = raw.document_ordinal;
    rows.push({
      role: raw.role,
      ordinal: raw.ordinal,
      document_ordinal: raw.document_ordinal,
      message_id: raw.message_id,
      text: raw.text,
      byte_length: raw.byte_length,
      sha256: raw.sha256,
      completion_ready: raw.completion_ready as boolean | null,
    });
  }
  return {
    page_url: pageUrl,
    generation_in_progress: value.generation_in_progress,
    rows,
  };
}

async function readHarvestSnapshot(
  target: CompatibleTarget, deps: ProbeDependencies, budgetMs = CDP_REQUEST_TIMEOUT_MS,
): Promise<HarvestSnapshot> {
  if (!target.web_socket_debugger_url) throw new ProbeError('unavailable', 'target_attach_unavailable');
  let value: unknown;
  try {
    value = await withTimeout(
      deps.evaluate(target, HARVEST_EXPRESSION, budgetMs),
      Math.max(1, budgetMs), deps, 'harvest_target_read_timeout',
    );
  } catch (error) {
    throw new ProbeError('unavailable', 'target_read_unavailable', boundedDetail(error));
  }
  return validateHarvestSnapshot(value, target);
}

function ownedHarvestWindow(snapshot: HarvestSnapshot, marker: string): {
  readonly owned: HarvestRow;
  readonly assistants: readonly HarvestRow[];
} | null {
  const markerCardinality = recoveryMarkerCardinality(snapshot.rows, marker);
  if (markerCardinality.matchingUserCarrierCount > 1 || markerCardinality.exactMarkerTokenCount > 1) {
    throw new ProbeError('ambiguous', 'owned_turn_marker_ambiguous');
  }
  const owned = snapshot.rows.filter((row) => row.role === 'user' && ownedPromptMatches(row.text, marker));
  if (owned.length === 0) return null;
  if (owned.length > 1 || markerCardinality.exactMarkerTokenCount !== 1) {
    throw new ProbeError('ambiguous', 'owned_turn_marker_ambiguous');
  }
  const index = snapshot.rows.indexOf(owned[0]!);
  const suffix = snapshot.rows.slice(index + 1);
  const nextUser = suffix.findIndex((row) => row.role === 'user');
  const window = nextUser >= 0 ? suffix.slice(0, nextUser) : suffix;
  return { owned: owned[0]!, assistants: window.filter((row) => row.role === 'assistant') };
}

function harvestReadinessKey(snapshot: HarvestSnapshot, marker: string): string | undefined {
  const window = ownedHarvestWindow(snapshot, marker);
  if (!window) return undefined;
  return JSON.stringify({
    page_url: snapshot.page_url,
    owned: {
      ordinal: window.owned.ordinal,
      document_ordinal: window.owned.document_ordinal,
      message_id: window.owned.message_id,
      byte_length: window.owned.byte_length,
      sha256: window.owned.sha256,
    },
  });
}

function sameHarvestRow(left: HarvestRow, right: HarvestRow): boolean {
  return left.role === right.role
    && left.ordinal === right.ordinal
    && left.document_ordinal === right.document_ordinal
    && left.message_id === right.message_id
    && left.byte_length === right.byte_length
    && left.sha256 === right.sha256
    && left.text === right.text
    && left.completion_ready === right.completion_ready;
}

async function confirmStableHarvestCompletion(
  target: CompatibleTarget,
  marker: string,
  initialSnapshot: HarvestSnapshot,
  initialWindow: { readonly owned: HarvestRow; readonly assistants: readonly HarvestRow[] },
  deps: ProbeDependencies,
): Promise<HarvestRow> {
  const initialAssistant = initialWindow.assistants.at(-1);
  if (!initialAssistant || initialAssistant.text.trim().length === 0) {
    throw new ProbeError('surface_unknown', 'harvest_completion_empty');
  }
  if (initialSnapshot.generation_in_progress !== false || initialAssistant.completion_ready !== true) {
    throw new ProbeError('surface_unknown', 'harvest_completion_unproven');
  }

  await delay(deps, HARVEST_COMPLETION_CONFIRM_INTERVAL_MS);
  const confirmedSnapshot = await readHarvestSnapshot(target, deps);
  const confirmedWindow = ownedHarvestWindow(confirmedSnapshot, marker);
  if (!confirmedWindow) throw new ProbeError('surface_unknown', 'harvest_completion_ownership_changed');
  const confirmedClassifier = classifyBrowserGptPageTurnStatus(
    confirmedSnapshot.generation_in_progress,
    confirmedWindow.assistants.length,
  );
  const confirmedAssistant = confirmedWindow.assistants.at(-1);
  if (confirmedClassifier !== 'completed'
    || !confirmedAssistant
    || confirmedAssistant.completion_ready !== true
    || confirmedAssistant.text.trim().length === 0
    || confirmedSnapshot.page_url !== initialSnapshot.page_url
    || !sameHarvestRow(initialWindow.owned, confirmedWindow.owned)
    || !sameHarvestRow(initialAssistant, confirmedAssistant)) {
    throw new ProbeError('surface_unknown', 'harvest_completion_unstable', undefined, {
      confirmed_classifier: confirmedClassifier,
    });
  }
  return confirmedAssistant;
}

async function harvestWithReadiness(
  target: CompatibleTarget,
  requestedIdentity: string,
  marker: string,
  deps: ProbeDependencies,
): Promise<HarvestSnapshot> {
  const deadline = clockNow(deps) + ACQUISITION_READINESS_TIMEOUT_MS;
  let previousKey: string | undefined;
  while (clockNow(deps) < deadline) {
    const remaining = deadline - clockNow(deps);
    if (remaining <= 0) break;
    let value: unknown;
    try {
      value = await withTimeout(
        deps.evaluate(target, HARVEST_EXPRESSION, Math.min(CDP_REQUEST_TIMEOUT_MS, remaining)),
        remaining,
        deps,
        'harvest_readiness_sample_timeout',
      );
      if (clockNow(deps) >= deadline) throw new ProbeError('unavailable', 'harvest_readiness_sample_timeout');
    } catch (error) {
      if ((error instanceof ProbeError && error.reason === 'harvest_readiness_sample_timeout')
        || (error instanceof Error && error.message === 'cdp_evaluate_timeout')) {
        throw new ProbeError('surface_unknown', 'harvest_readiness_timeout');
      }
      throw new ProbeError('unavailable', 'target_read_unavailable', boundedDetail(error));
    }
    const actualIdentity = normalizedConversationIdentity(value);
    if (actualIdentity !== undefined && actualIdentity !== requestedIdentity) {
      throw new ProbeError('surface_unknown', 'conversation_identity_mismatch');
    }
    try {
      const snapshot = validateHarvestSnapshot(value, target);
      if (snapshot.page_url === requestedIdentity) {
        const key = harvestReadinessKey(snapshot, marker);
        if (key !== undefined && key === previousKey) return snapshot;
        previousKey = key;
      } else {
        previousKey = undefined;
      }
    } catch (error) {
      if (!(error instanceof ProbeError) || error.status !== 'surface_unknown') throw error;
      previousKey = undefined;
    }
    if (clockNow(deps) >= deadline) break;
    await delay(deps, Math.min(ACQUISITION_READINESS_INTERVAL_MS, Math.max(0, deadline - clockNow(deps))));
  }
  throw new ProbeError('surface_unknown', 'harvest_readiness_timeout');
}

interface ProbeCreatedRecoveryTarget {
  targetId?: string;
  target?: CompatibleTarget;
  requestedUrl?: string;
}

/** Exact pinned target and unique visible marker outrank a stale URL locator. */
async function resolveHarvestTarget(
  args: ParsedHarvestArgs,
  marker: string,
  conversationUrl: string | null,
  deps: ProbeDependencies,
  createdRecovery: ProbeCreatedRecoveryTarget,
  pinnedOriginal?: { readonly id: string; readonly created: boolean; readonly cdp_sha256: string; readonly initial_route: string },
): Promise<{ target: CompatibleTarget; snapshot: HarvestSnapshot }> {
  const rawTargets = await listTargetCensus(args.cdp, deps);
  const targets = toCompatibleTargets(rawTargets);
  const expectedCdp = createHash('sha256').update(args.cdp, 'utf8').digest('hex');
  if (pinnedOriginal && pinnedOriginal.cdp_sha256 !== expectedCdp) {
    throw new ProbeError('surface_unknown', 'pinned_original_cdp_changed');
  }
  const pinnedId = pinnedOriginal?.id;

  const pinnedRouteAllowed = (url: string): boolean => {
    if (!pinnedOriginal) return false;
    try {
      const expected = new URL(pinnedOriginal.initial_route);
      const actual = new URL(url);
      if (expected.origin !== actual.origin || actual.search || actual.hash
        || actual.username || actual.password) return false;
      if (actual.pathname === expected.pathname) return true;
      // The fresh Page is initially pinned at /g/<project>/project (or
      // /draft). Its /c/local-chatgpt:<id> route is the same project's Page,
      // not a new identity. The unique marker must still be proved separately.
      const projectRoot = /^\/g\/g-p-[^/]+(?:\/(?:project|draft))?$/iu.test(expected.pathname)
        ? expected.pathname.replace(/\/(?:project|draft)$/iu, '')
        : null;
      if (projectRoot && /^\/c\/[^/]+$/iu.test(actual.pathname.slice(projectRoot.length))) {
        return true;
      }
      return conversationUrl !== null
        && normalizeConversationUrl(url) === normalizeConversationUrl(conversationUrl);
    } catch { return false; }
  };

  const boundIdentity = conversationUrl === null ? null : normalizeConversationUrl(conversationUrl);
  if (pinnedId) {
    const original = targets.find((target) => target.target_id === pinnedId);
    if (original?.web_socket_debugger_url) {
      const snapshot = await readHarvestSnapshot(original, deps);
      if (!pinnedRouteAllowed(snapshot.page_url)) {
        throw new ProbeError('surface_unknown', 'pinned_original_route_changed');
      }
      // A pinned ID proves the original tab, not that its current contents
      // still belong to the durable conversation after the user navigates it.
      if (boundIdentity !== null && snapshot.page_url !== boundIdentity) {
        throw new ProbeError('surface_unknown', 'conversation_identity_mismatch');
      }
      if (ownedHarvestWindow(snapshot, marker)) return { target: original, snapshot };
      // A reachable original Page with no unique owned marker cannot transfer
      // its live invocation identity to a sibling merely sharing that marker.
      // Read-only sidebar recovery is available only when the original target
      // is genuinely unavailable, not when its current transcript is unproven.
      throw new ProbeError('not_found', 'pinned_original_marker_not_found');
    }
  }

  const matched: Array<{ target: CompatibleTarget; snapshot: HarvestSnapshot }> = [];
  // A sibling's copied marker cannot override a durable bound conversation.
  // With no bound URL, an invocation whose original Page is pinned to a project
  // may only recover a same-project conversation, never a foreign project/root.
  // A large sibling census cannot multiply per-target timeouts without bound.
  // This is a read-only recovery budget; it never grants fallback Send.
  const siblingDeadline = clockNow(deps) + LIVENESS_TOTAL_TIMEOUT_MS;
  for (const target of targets) {
    if (target.target_id === pinnedId || !target.web_socket_debugger_url) continue;
    if (boundIdentity !== null && target.normalized_url !== boundIdentity) continue;
    if (boundIdentity === null && pinnedOriginal
      && (!pinnedRouteAllowed(target.normalized_url) || !isConversationUrl(target.normalized_url))) continue;
    const remaining = siblingDeadline - clockNow(deps);
    if (remaining <= 0) throw new ProbeError('surface_unknown', 'harvest_sibling_census_timeout');
    let snapshot: HarvestSnapshot;
    try { snapshot = await readHarvestSnapshot(target, deps, Math.min(CDP_REQUEST_TIMEOUT_MS, remaining)); }
    catch {
      if (clockNow(deps) >= siblingDeadline) {
        throw new ProbeError('surface_unknown', 'harvest_sibling_census_timeout');
      }
      continue;
    }
    // Census URL is only a selection hint. Navigation between the CDP
    // census and the DOM read invalidates this candidate even if an old
    // marker remains visible in the new conversation.
    if (snapshot.page_url !== target.normalized_url) {
      if (conversationUrl !== null
        && target.normalized_url === normalizeConversationUrl(conversationUrl)) {
        throw new ProbeError('surface_unknown', 'conversation_identity_mismatch');
      }
      continue;
    }
    if (ownedHarvestWindow(snapshot, marker)) matched.push({ target, snapshot });
  }
  if (matched.length > 1) throw new ProbeError('ambiguous', 'owned_turn_marker_ambiguous');
  if (matched.length === 1) return matched[0]!;

  if (conversationUrl) {
    const normalized = normalizeConversationUrl(conversationUrl);
    const matches = targets.filter((target) => target.normalized_url === normalized);
    if (matches.length > 1) throw new ProbeError('ambiguous', 'owned_turn_url_ambiguous');
    if (matches.length === 1) {
      const target = matches[0]!;
      const snapshot = await harvestWithReadiness(target, normalized, marker, deps);
      if (snapshot.page_url !== normalized) {
        throw new ProbeError('surface_unknown', 'conversation_identity_mismatch');
      }
      return { target, snapshot };
    }
    if (!deps.createPage) throw new ProbeError('unavailable', 'page_create_unavailable');
    const preExistingTargetIds = new Set(rawTargets.flatMap((target) => typeof target.id === 'string' ? [target.id] : []));
    let created: CdpTarget | readonly CdpTarget[];
    try {
      created = await withTimeout(
        deps.createPage(args.cdp, normalized), CDP_REQUEST_TIMEOUT_MS,
        deps, 'harvest_page_create_timeout',
      );
    } catch (error) {
      throw new ProbeError('unavailable', 'page_create_failed', boundedDetail(error));
    }
    // A positive, validated *single* creation result is the sole new-target
    // ownership witness. A malformed/ambiguous array, missing debugger URL or
    // pre-existing ID is never close authority, even if a later census finds
    // an attractive Page at the requested URL.
    const target = validateCreatedTarget(created, normalized, preExistingTargetIds);
    createdRecovery.targetId = target.target_id;
    createdRecovery.requestedUrl = normalized;
    createdRecovery.target = target;
    return { target, snapshot: await harvestWithReadiness(target, normalized, marker, deps) };
  }
  throw new ProbeError('not_found', 'owned_turn_unbound_not_found');
}

// Probe-created recovery targets are not transferred to the manager or the
// original driver. Retire ONLY positively newly allocated target IDs; a failed
// cleanup must remain visible even when harvest itself succeeded.
const PROBE_RECOVERY_CLOSE_BUDGET_MS = 15_000;
const PROBE_RECOVERY_GUARD_EXPRESSION = `(() => {
  const visible = (node) => node.getBoundingClientRect().height > 0;
  const users = Array.from(document.querySelectorAll(${JSON.stringify(USER_MESSAGE_SELECTOR)}))
    .filter(visible);
  const stop = Array.from(document.querySelectorAll(${JSON.stringify(STOP_BUTTON_SELECTOR)})).some(visible);
  const streaming = Array.from(document.querySelectorAll(${JSON.stringify(ASSISTANT_TURN_IN_PROGRESS_SELECTOR)})).some(visible);
  const composer = document.querySelector(${JSON.stringify(COMPOSER_SELECTOR)});
  // Absence of a mounted body is unknown, not a proved empty tab.
  const emptyBody = document.body !== null
    && (document.body.innerText || '').trim() === ''
    && (document.body.textContent || '').trim() === '';
  const errorText = Array.from(document.querySelectorAll('[role="alert"]'))
    .filter(visible).map(node => (node.textContent || '').trim());
  return { page_url: location.href, user_count: users.length,
    user_texts: users.length <= 100 ? users.map(node => node.innerText) : [],
    stop, streaming,
    composer_text: composer && composer.textContent === composer.innerText ? composer.textContent : null,
    empty_body: emptyBody,
    fetch_failure: errorText.some(text => text.includes('Failed to fetch')
      || text.includes('Could not load this ChatGPT conversation')) };
})()`;

async function retireProbeCreatedRecoveryTarget(
  args: ParsedHarvestArgs,
  deps: ProbeDependencies,
  marker: string,
  lease: ProbeCreatedRecoveryTarget,
): Promise<'confirmed' | 'cleanup_unconfirmed' | 'not_created'> {
  if (!lease.targetId) return 'not_created';
  if (!lease.requestedUrl || !deps.closePage) return 'cleanup_unconfirmed';
  const deadline = clockNow(deps) + PROBE_RECOVERY_CLOSE_BUDGET_MS;
  const remaining = (): number => Math.min(CDP_REQUEST_TIMEOUT_MS, Math.max(1, deadline - clockNow(deps)));
  const currentTarget = async (): Promise<CompatibleTarget | null> => {
    const census = await withTimeout(
      deps.listTargets(args.cdp), remaining(), deps, 'cleanup_census_timeout',
    );
    // Check raw identities before the compatibility filter: even a duplicate
    // foreign-route/non-Page record must invalidate destructive authority.
    const matching = census.filter((target) => target.id === lease.targetId);
    // Never retire Chrome's last Page, even if this target was created here.
    if (matching.length !== 1 || !census.some((target) =>
      target.type === 'page' && target.id !== lease.targetId)) return null;
    const target = matching[0]!;
    // A positively created recovery Page can remain at a truly empty
    // about:blank after navigation fails. Normal compatible URL filtering
    // deliberately excludes this route, so recognize only this exact target.
    if (target.type === 'page' && target.url === 'about:blank'
      && typeof target.id === 'string' && TARGET_ID_RE.test(target.id)
      && isDebuggerWebSocketUrl(target.webSocketDebuggerUrl)) {
      return { target_id: target.id, normalized_url: 'about:blank',
        title: safeTitle(target.title), web_socket_debugger_url: target.webSocketDebuggerUrl };
    }
    return toCompatibleTargets(matching)[0] ?? null;
  };
  const safe = async (): Promise<boolean> => {
    if (clockNow(deps) >= deadline) return false;
    let target: CompatibleTarget | null;
    try { target = await currentTarget(); } catch { return false; }
    if (!target?.web_socket_debugger_url) return false;
    const expectedRoute = target.normalized_url;
    if (expectedRoute !== lease.requestedUrl && expectedRoute !== 'about:blank') return false;
    try {
      const value = await withTimeout(
        deps.evaluate(target, PROBE_RECOVERY_GUARD_EXPRESSION, remaining()),
        remaining(), deps, 'cleanup_guard_timeout',
      );
      if (!isRecord(value)
        || value.stop !== false || value.streaming !== false
        || value.user_count !== (Array.isArray(value.user_texts) ? value.user_texts.length : -1)
        || typeof value.user_count !== 'number' || value.user_count < 0 || value.user_count > 100
        || value.page_url !== expectedRoute) return false;
      // A blank target is closable only while its body is provably empty,
      // editor absent and user/generation absent. Never treat arbitrary
      // about:blank content or an unreadable ChatGPT editor as idle.
      if (expectedRoute === 'about:blank') {
        if (value.user_count !== 0 || value.composer_text !== null
          || value.empty_body !== true || value.fetch_failure !== false) return false;
      } else if (value.composer_text !== '') {
        // An attributable error-only Page can have no mounted editor. Its
        // precise error witness and no-user proof distinguish it from an
        // unreadable editor or a foreign typed draft.
        if (!(value.composer_text === null && value.user_count === 0
          && value.fetch_failure === true)) return false;
      }
      if (value.user_count > 0) {
        const users = value.user_texts as unknown[];
        const owned = users.filter((text) => typeof text === 'string' && ownedPromptMatches(text, marker));
        if (owned.length !== 1 || users.at(-1) !== owned[0]) return false;
        const count = recoveryMarkerCardinality(
          users.map((text) => ({ role: 'user' as const, text: String(text) })), marker,
        );
        if (count.matchingUserCarrierCount !== 1 || count.exactMarkerTokenCount !== 1) return false;
      }
      // A concurrent URL redirect or replacement invalidates the first DOM
      // sample. The next guard and census must reproduce this exact identity.
      return (await currentTarget())?.normalized_url === expectedRoute;
    } catch { return false; }
  };
  try {
    if (!await safe() || !await safe() || clockNow(deps) >= deadline) return 'cleanup_unconfirmed';
    const response = await withTimeout(
      deps.closePage(args.cdp, lease.targetId), remaining(), deps, 'cleanup_close_timeout',
    );
    // HTTP 200/404 only describes a request result; physical disappearance
    // is the confirmation witness and includes the late-close case.
    if (response !== 'closed' && response !== 'already_gone') return 'cleanup_unconfirmed';
    if (clockNow(deps) >= deadline) return 'cleanup_unconfirmed';
    const post = await withTimeout(deps.listTargets(args.cdp), remaining(), deps, 'cleanup_readback_timeout');
    return post.every((target) => target.id !== lease.targetId) ? 'confirmed' : 'cleanup_unconfirmed';
  } catch {
    return 'cleanup_unconfirmed';
  }
}

async function runHarvest(args: ParsedHarvestArgs, deps: ProbeDependencies): Promise<ProbeEnvelope> {
  const createdRecovery: ProbeCreatedRecoveryTarget = {};
  let result: ProbeEnvelope | undefined;
  let failure: unknown;
  let marker = '';
  try {
    const profileKey = configuredProfileKey(args.profile, args.cdp);
    marker = readStateLightTurnObservation(profileKey, args.invocationId).marker;
    result = await runHarvestCore(args, deps, createdRecovery);
  } catch (error) {
    failure = error;
  }
  const cleanup = await retireProbeCreatedRecoveryTarget(args, deps, marker, createdRecovery);
  if (failure) {
    if (cleanup === 'cleanup_unconfirmed') {
      const error = failure instanceof ProbeError ? failure
        : new ProbeError('unavailable', 'unexpected_failure', boundedDetail(failure));
      throw new ProbeError(error.status, error.reason, undefined, {
        ...(error.details ?? {}), cleanup_status: 'cleanup_unconfirmed',
        cleanup_target_id: createdRecovery.targetId,
      });
    }
    throw failure;
  }
  if (!result) throw new ProbeError('unavailable', 'harvest_result_unavailable');
  return {
    ...result,
    ...(createdRecovery.targetId
      ? { cleanup_status: cleanup, cleanup_target_id: createdRecovery.targetId } : {}),
  };
}

async function runHarvestCore(
  args: ParsedHarvestArgs, deps: ProbeDependencies, createdRecovery: ProbeCreatedRecoveryTarget,
): Promise<ProbeEnvelope> {
  const profileKey = configuredProfileKey(args.profile, args.cdp);
  let record;
  try {
    record = readStateLightTurnObservation(profileKey, args.invocationId);
  } catch (error) {
    throw new ProbeError('not_found', 'observation_not_found', boundedDetail(error));
  }
  if (record.phase === 'not_sent') {
    throw new ProbeError('not_found', 'owned_turn_not_sent', undefined, { observation_phase: record.phase });
  }
  if (record.primary && record.primary.target !== resolve(args.output)) {
    throw new ProbeError('unsafe_output', 'primary_binding_target_conflict', undefined, {
      bound_target: record.primary.target,
      requested_target: resolve(args.output),
    });
  }

  const resolved = await resolveHarvestTarget(
    args, record.marker, record.conversation_url, deps, createdRecovery, record.owned_target,
  );
  const window = ownedHarvestWindow(resolved.snapshot, record.marker);
  if (!window) throw new ProbeError('not_found', 'owned_turn_marker_not_found');
  if (record.send_count !== undefined && record.send_count !== 1) {
    throw new ProbeError('surface_unknown', 'harvest_count_conflicts_with_owned_marker');
  }
  if (record.send_count === undefined && record.phase !== 'prepared') {
    transitionStateLightTurnObservation({
      profileKey, invocationId: args.invocationId,
      phase: record.phase,
      reason: 'harvest_unique_original_marker_send_proven',
      sendCount: 1,
      sendWitness: record.send_witness === 'numeric_send_count' ? undefined : 'owned_marker',
    });
    record = readStateLightTurnObservation(profileKey, args.invocationId);
  }
  const classifier = classifyBrowserGptPageTurnStatus(
    resolved.snapshot.generation_in_progress,
    window.assistants.length,
  );

  const recoveredConversationUrl = isSupportedChatGptConversationUrl(resolved.snapshot.page_url)
    ? resolved.snapshot.page_url
    : undefined;
  if (record.phase === 'dispatching') {
    transitionStateLightTurnObservation({
      profileKey,
      invocationId: args.invocationId,
      phase: record.conversation_url !== null || recoveredConversationUrl !== undefined
        ? 'sent_unharvested'
        : 'sent_unbound',
      reason: record.conversation_url === null && recoveredConversationUrl !== undefined
        ? 'harvest_marker_locator_bound'
        : 'harvest_marker_send_recovered',
      sendWitness: record.send_witness === 'numeric_send_count' ? undefined : 'owned_marker',
      ...(record.conversation_url === null && recoveredConversationUrl !== undefined
        ? { conversationUrl: recoveredConversationUrl }
        : {}),
    });
    record = readStateLightTurnObservation(profileKey, args.invocationId);
  } else if (record.conversation_url === null && recoveredConversationUrl !== undefined) {
    transitionStateLightTurnObservation({
      profileKey,
      invocationId: args.invocationId,
      phase: 'sent_unharvested',
      reason: 'harvest_marker_locator_bound',
      sendWitness: record.send_witness === 'numeric_send_count' ? undefined : 'owned_marker',
      conversationUrl: recoveredConversationUrl,
    });
    record = readStateLightTurnObservation(profileKey, args.invocationId);
  }

  if (classifier === 'dead') {
    throw new ProbeError('not_found', 'owned_turn_dead', undefined, {
      classifier,
      observation_phase: record.phase,
      conversation_url: record.conversation_url,
    });
  }
  if (classifier === 'long_running' || classifier === 'unknown') {
    return {
      ...baseEnvelope('harvest', 'ok'),
      classifier,
      harvested: false,
      observation_phase: record.phase,
      conversation_url: record.conversation_url,
      target_id: resolved.target.target_id,
    };
  }

  const assistant = await confirmStableHarvestCompletion(
    resolved.target,
    record.marker,
    resolved.snapshot,
    window,
    deps,
  );
  const witnessBytes = Buffer.from(assistant.text, 'utf8');
  if (witnessBytes.byteLength !== assistant.byte_length || hashBytes(witnessBytes) !== assistant.sha256) {
    throw new ProbeError('stale_node', 'harvest_page_host_witness_mismatch');
  }
  // #2907: a prompt that carried the end line owes a reply that ends with it. A prompt sent before
  // the end line existed (no end line in the owned user row) is classified as before.
  const endLineExpected = promptCarriesEndLine(window.owned.text, record.marker);
  const replyEnd = endLineExpected ? classifyOwnedReplyEnd(assistant.text, record.marker) : undefined;
  const outputText = replyEnd ? replyEnd.text : assistant.text;
  const bytes = Buffer.from(outputText, 'utf8');

  const finalized = await finalizeStateLightPrimaryPublication({
    profileKey,
    invocationId: args.invocationId,
    target: args.output,
    bytes,
    ...(replyEnd ? { replyComplete: replyEnd.complete } : {}),
    publish: async () => {
      if (deps.publishPrimary) {
        try {
          return await deps.publishPrimary(args.output, args.invocationId, outputText);
        } catch (error) {
          return { state: 'error' as const, cause: boundedDetail(error) };
        }
      }
      try {
        await deps.publish(args.output, bytes);
        return {
          state: 'committed_ok' as const,
          output_bytes: bytes.byteLength,
          output_sha256: hashBytes(bytes),
        };
      } catch (error) {
        if (error instanceof ProbeError
          && (error.reason === 'destination_exists'
            || (error.reason === 'exclusive_create_refused' && /EEXIST/u.test(error.message)))) {
          return { state: 'conflict' as const, cause: 'output_exists' };
        }
        return { state: 'error' as const, cause: boundedDetail(error) };
      }
    },
  });
  if (finalized.state !== 'committed_ok') {
    throw new ProbeError(
      finalized.state === 'conflict' ? 'unsafe_output' : 'export_failed',
      finalized.cause ?? 'harvest_publication_failed',
      undefined,
      {
        expected_byte_length: finalized.expected_byte_length,
        expected_sha256: finalized.expected_sha256,
        ...(finalized.observed_byte_length !== undefined ? { observed_byte_length: finalized.observed_byte_length } : {}),
        ...(finalized.observed_sha256 !== undefined ? { observed_sha256: finalized.observed_sha256 } : {}),
        ...(finalized.retirement_cleanup_required ? { retirement_cleanup_required: true } : {}),
      },
    );
  }
  const harvested = readStateLightTurnObservation(profileKey, args.invocationId);
  return {
    ...baseEnvelope('harvest', 'ok'),
    classifier,
    harvested: true,
    observation_phase: harvested.phase,
    conversation_url: harvested.conversation_url,
    target_id: resolved.target.target_id,
    node: {
      role: assistant.role,
      ordinal: assistant.ordinal,
      document_ordinal: assistant.document_ordinal,
      message_id: assistant.message_id,
    },
    output: resolve(args.output),
    byte_length: bytes.byteLength,
    sha256: hashBytes(bytes),
    converged: finalized.converged === true,
    ...(replyEnd && !replyEnd.complete
      ? {
        reply_state: 'reply_incomplete',
        reply_complete: false,
        delivery: 'delivered-incomplete',
        next_action: replyIncompleteNextAction(record.marker),
      }
      : replyEnd ? { reply_complete: true } : {}),
    ...(finalized.retirement_cleanup_required ? { retirement_cleanup_required: true } : {}),
    workflow_authority: 'none',
  };
}

export async function runProbe(args: ParsedArgs, deps: ProbeDependencies = defaultDependencies): Promise<ProbeEnvelope> {
  if (args.operation === 'list') {
    const targets = await availableTargets(args.cdp, deps);
    const truncated = targets.length > MAX_TARGETS;
    return {
      ...baseEnvelope('list', 'ok'),
      targets: targets.slice(0, MAX_TARGETS).map(({ target_id, normalized_url, title }) => ({ target_id, normalized_url, title })),
      targets_truncated: truncated,
      observed_compatible_targets: targets.length,
    };
  }

  if (args.operation === 'liveness') return runLiveness(args, deps);
  if (args.operation === 'harvest') return runHarvest(args, deps);

  const identityObservation = args.operation === 'inspect'
    ? readIdentityBoundInspectObservation(args)
    : null;
  if (args.operation === 'inspect' && identityObservation && args.conversationUrl) {
    if (!identityObservation.conversationUrl) {
      throw new ProbeError('surface_unknown', 'conversation_identity_mismatch');
    }
    requireIdentityBoundConversation(identityObservation, args.conversationUrl);
  }
  if (args.operation === 'inspect' && args.conversationUrl && (args.openIfMissing || identityObservation)) {
    return inspectAcquiredUrl(args, deps, identityObservation);
  }

  const targets = await availableTargets(args.cdp, deps);
  const resolvedByUrl = args.operation === 'inspect' && !args.targetId;
  const target = args.operation === 'inspect'
    ? (args.targetId ? resolveTargetById(targets, args.targetId) : resolveTargetByUrl(targets, args.conversationUrl!))
    : resolveTargetById(targets, args.targetId);
  if (!target.web_socket_debugger_url) throw new ProbeError('unavailable', 'target_attach_unavailable');

  if (args.operation === 'inspect') {
    let value: unknown;
    try {
      value = await deps.evaluate(target, INSPECTION_EXPRESSION);
    } catch (error) {
      throw new ProbeError('unavailable', 'target_read_unavailable', boundedDetail(error));
    }
    const result = validateInspectionSnapshot(value, target, resolvedByUrl);
    requireIdentityBoundConversation(identityObservation, result.page_url);
    return {
      ...baseEnvelope('inspect', 'ok'),
      target_id: target.target_id,
      ...inspectRecoveryEnvelopeFields(value, identityObservation),
      snapshot: identityObservation ? identityBoundSnapshot(result) : result,
    };
  }

  const witness: ExportWitness = {
    role: args.role,
    ordinal: args.ordinal,
    ...(args.messageId ? { messageId: args.messageId } : {}),
    representation: args.representation,
    expectedByteLength: args.expectedByteLength,
    expectedSha256: args.expectedSha256,
  };
  let value: unknown;
  try {
    value = await deps.evaluate(target, buildExportExpression(witness));
  } catch (error) {
    throw new ProbeError('unavailable', 'target_read_unavailable', boundedDetail(error));
  }
  if (!isRecord(value) || typeof value.status !== 'string') {
    throw new ProbeError('surface_unknown', 'malformed_export_snapshot');
  }
  const allowedFailureStatuses = new Set(['not_found', 'ambiguous', 'stale_node', 'surface_unknown']);
  if (value.status !== 'ok') {
    if (!allowedFailureStatuses.has(value.status)) {
      throw new ProbeError('surface_unknown', 'malformed_export_snapshot');
    }
    const reason = isBoundedString(value.reason, MAX_TEXT_CODE_POINTS) ? value.reason : 'export_selection_failed';
    throw new ProbeError(value.status as Extract<ProbeStatus, 'not_found' | 'ambiguous' | 'stale_node' | 'surface_unknown'>, reason);
  }
  if (!isBoundedString(value.page_url, MAX_NORMALIZED_URL_CODE_POINTS)
    || value.role !== args.role
    || value.ordinal !== args.ordinal
    || !isNonNegativeSafeInteger(value.document_ordinal)
    || value.message_id !== (args.messageId ?? null)
    || value.representation !== args.representation
    || value.byte_length !== args.expectedByteLength
    || value.sha256 !== args.expectedSha256
    || typeof value.text !== 'string') {
    throw new ProbeError('stale_node', 'inspection_witness_mismatch');
  }
  const pageUrl = requireActualTargetIdentity(target, value.page_url, false);
  const bytes = Buffer.from(value.text, 'utf8');
  const hostSha256 = hashBytes(bytes);
  if (bytes.byteLength !== args.expectedByteLength || hostSha256 !== args.expectedSha256) {
    throw new ProbeError('stale_node', 'inspection_witness_mismatch');
  }
  try {
    await deps.publish(args.output, bytes);
  } catch (error) {
    if (error instanceof ProbeError) throw error;
    throw new ProbeError('export_failed', 'file_publication_failed', boundedDetail(error));
  }
  return {
    ...baseEnvelope('export', 'ok'),
    target_id: target.target_id,
    page_url: pageUrl,
    node: {
      role: args.role,
      ordinal: args.ordinal,
      document_ordinal: value.document_ordinal,
      message_id: args.messageId ?? null,
    },
    representation: args.representation,
    inspection_witness: {
      expected_byte_length: args.expectedByteLength,
      expected_sha256: args.expectedSha256,
    },
    output: args.output,
    byte_length: bytes.byteLength,
    sha256: hostSha256,
    sensitive_caller_owned_output: true,
  };
}

function statusExitCode(status: ProbeStatus): number {
  return ({
    ok: 0,
    not_found: 2,
    ambiguous: 3,
    stale_node: 4,
    unsafe_output: 5,
    surface_unknown: 6,
    unavailable: 7,
    export_failed: 8,
    input_invalid: 9,
    cleanup_failed: 10,
  } satisfies Record<ProbeStatus, number>)[status];
}

export async function main(argv = process.argv.slice(2), deps: ProbeDependencies = defaultDependencies): Promise<number> {
  let operation: ProbeOperation = argv[0] === 'list'
    || argv[0] === 'inspect'
    || argv[0] === 'export'
    || argv[0] === 'liveness'
    || argv[0] === 'harvest'
    ? argv[0]
    : 'list';
  try {
    const parsed = parseCliArgs(argv);
    operation = parsed.operation;
    const result = await runProbe(parsed, deps);
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return statusExitCode(result.status);
  } catch (error) {
    const probeError = error instanceof ProbeError
      ? error
      : new ProbeError('unavailable', 'unexpected_failure', boundedDetail(error));
    const result = {
      ...baseEnvelope(operation, probeError.status),
      reason: probeError.reason,
      detail: boundedDetail(probeError.message),
      ...(probeError.details ?? {}),
    };
    process.stdout.write(`${JSON.stringify(result)}\n`);
    return statusExitCode(probeError.status);
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(process.argv[1]).href : undefined;
if (invokedPath === import.meta.url) {
  process.exitCode = await main();
}
