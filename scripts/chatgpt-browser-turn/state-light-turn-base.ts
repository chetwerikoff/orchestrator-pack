import { createHash, randomUUID } from 'node:crypto';
import {
  appendFileSync,
  closeSync,
  constants as fsConstants,
  existsSync,
  fsyncSync,
  linkSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
  writeSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runProcess } from '../kernel/subprocess.ts';
import {
  abandonLatePageHandle,
  boundedResourceCleanup,
  releaseCdpBrowser,
  RESOURCE_CLEANUP_BOUND_MS,
  type ResourceCleanupOutcome,
} from './browser-session.ts';
import { destinationIdentity } from './coordination.ts';
import {
  attachOwnTarget,
  authorizeGuardedHistoricalTargetClose,
  countUninspectedRecoveryTargets,
  getOwnTargetInfo,
} from './own-target-attach.ts';
import { closeOwnCdpTarget, listCdpPageTargets } from './own-target-cdp-proxy.ts';
import { isPreSendContentionCause, preSendPausedRetryDelayMs } from './pre-send-paused-retry.ts';
import {
  turnExitCode,
  type ComposerMutationDiagnosticV1,
  type FailureScope,
  type PreSendComposerFailureCause,
  type TurnResultV1,
  type TurnState,
} from './contracts.ts';
import { readStableInput } from './input.ts';
import {
  extractOwnedPromptMarkerToken,
  isOwnedPromptMarker,
  ownedPromptEndLine,
  generateOwnedPromptMarker,
  ownedPromptMarkerMatches,
  classifyOwnedReplyEnd,
  replyIncompleteNextAction,
  wrapOwnedPromptPayload,
} from './owned-prompt-marker.ts';
import {
  conversationUuidFromUrl,
  ownedConversationIdentityMatches,
  prepareStateLightFreshConversation,
  isBlankProjectSurfaceUrl,
  projectSurfaceUrlsEquivalent,
  projectConversationPrefix,
  recordStateLightAdvisoryWall,
  releaseStateLightFreshConversationClaim,
  StateLightNavigationCounter,
  STATE_LIGHT_FRESH_RECOVERY_ATTEMPTS,
  STATE_LIGHT_MAX_TIMEOUT_MS,
  StateLightSendSlotTimeoutError,
  STATE_LIGHT_NAVIGATION_TIMEOUT_MS,
  tryClaimStateLightFreshConversation,
  navigateToProjectConversationIfNeeded,
  readProjectConversationUrl,
  verifyStateLightFreshClaimOwnerFence,
  waitForConversationUrlAfterSend,
} from './state-light-fresh-conversation.ts';
import {
  absoluteProfilePathError, atomicJson, boundTargetReadFirstNextAction, configuredProfileKey, githubFirstOwnerRecoveryNextAction, profileDirs, profileStoreRoot,
  PROFILE_ABSOLUTE_NEXT_STEP, PROFILE_ABSOLUTE_REQUIRED_CODE, type BoundGithubTarget,
} from './storage-common.ts';
import {
  admitStateLightTurnObservation,
  bindStateLightOwnedTarget,
  finalizeStateLightPrimaryPublication,
  packCreatedTerminalTarget,
  readVerifiedStateLightHarvestedPrimary,
  observationRecordPath,
  readStateLightTurnObservation,
  transitionStateLightTurnObservation,
  type StateLightTurnObservationRecord,
} from './state-light-turn-observation.ts';
import {
  ASSISTANT_MESSAGE_STYLE,
  ASSISTANT_TURN_ACTION_SELECTOR,
  ASSISTANT_TURN_IN_PROGRESS_SELECTOR,
  classifyProductWall,
  classifyConversationProductWall,
  CONVERSATION_LENGTH_LIMIT_CAUSE,
  heldPage429Diagnostic,
  observeHeldPageConversation429,
  type HeldPage429Witness,
  COMPOSER_SELECTOR,
  CONVERSATION_TURN_SECTION_SELECTOR,
  loadChromium,
  markPreSendAlerts,
  MESSAGE_AUTHOR_ROLE_ATTR,
  MESSAGE_UNIT_KEY_ATTR,
  unrenderedOwnerAlertCause,
  alertHeading,
  resolveMessageRoleStyle,
  MESSAGE_NODE_SELECTOR,
  normalizeConversationUrl,
  probeAccountLoadError,
  productStatusText,
  probeConversationLoadError,
  projectConversationUrlMatchesProject,
  CONTINUE_GENERATING_BUTTON_NAME,
  locateContinueGeneratingControl,
  ASSISTANT_TURN_ANCESTOR_XPATH,
  readAssistantNodeCompletionReady,
  readAssistantTurnCompletionReady,
  SEND_BUTTON_SELECTOR,
  RENDERED_CONVERSATION_TURN_SECTION_SELECTOR,
  RENDERED_STOP_BUTTON_SELECTOR,
  STOP_BUTTON_SELECTOR,
  CONNECTION_RECOVERY_STATUS_SELECTOR,
  stripUiCollapseAffixes,
  UNMARKED_ALERT_SELECTOR,
  USER_MESSAGE_STYLE,
  verifyProfile,
  BrowserOperationTimeoutError,
  createTurnOperationBudget,
  type BrowserConfig,
  type ProductWallDiagnostic,
  type TurnOperationBudget,
} from './ui-adapter.ts';
import {
  recoveryMarkerCardinality,
  runPostSendRecovery,
  takeRecoveryCensus,
  type PostSendRecoveryAdapter,
  type PostSendRecoveryResult,
  type PostSendRecoveryFailure,
  type PostSendRecoveryState,
  type RecoveryObserverEvent,
} from './state-light-turn-recovery.ts';
import {
  buildBrowserTurnCancellationReceipt,
  isSupportedChatGptConversationUrl,
  readRecoveryAuthoritativeUserMessages,
  stopOwnedGeneration,
  type StopOwnedGenerationOutcome,
} from './state-light-cancellation.ts';
import {
  resolveBrowserTurnLivenessTiming,
  startTurnScopedHeartbeatScheduler,
  type BrowserTurnLivenessPhase,
  type ObservationHeartbeatV1,
  type TurnScopedHeartbeatScheduler,
} from './liveness-contract.ts';

// #2617: the sole shared-Chrome cross-invocation admission value is an
// actionable, finite epoch-ms cooldown (no turn slots or failure hold).
const ACCOUNT_COOLDOWN_FILE = 'state-light-account-cooldown.v1.json';
const ACCOUNT_COOLDOWN_GUARD = 'state-light-account-cooldown.v1.guard';
const ACCOUNT_COOLDOWN_MS = 300_000;
const ACCOUNT_COOLDOWN_ACTIONABLE_MS = ACCOUNT_COOLDOWN_MS + 1_000;
const ACCOUNT_COOLDOWN_QUIET_RESET_MS = 30 * 60_000;
const ACCOUNT_COOLDOWN_STEPS_MS = [60_000, 120_000, 240_000, ACCOUNT_COOLDOWN_MS] as const;

/** A redirect neither disproves an earlier Send nor authorizes a replacement: read the bound target first. */
function conversationUnavailableNextAction(target: BoundGithubTarget | undefined): string {
  return 'conversation unavailable: the bound conversation redirected (no recovery of the bound conversation; any earlier '
    + 'Send remains possibly delivered, no resend authority). ' + boundTargetReadFirstNextAction(target);
}

const NEW_CHAT_WITH_BASELINE_STEP = 'Next step: open one new chat in the project (new chat with the project url) and send the task there '
  + 'with the GitHub-reconciled baseline (read the live Issue, PR and branch head from GitHub first). '
  + 'Never press Start new chat, Retry or Try again in the old chat, and never resend into it.';

/** The chat cannot take another turn: the only legal next step is one new chat. */
function conversationLengthLimitNextAction(sendCount: number, sendAttempted = false): string {
  const delivery = sendCount >= 1
    ? 'the prompt was sent (send_count ' + sendCount + ')'
    : sendAttempted
      ? 'a Send was attempted and delivery is POSSIBLY_DELIVERED (send_count 0, no positive witness yet)'
      : 'nothing was sent (send_count 0)';
  return 'conversation_length_limit: ' + delivery + '; this chat reached its maximum length and can take no further turn. '
    + NEW_CHAT_WITH_BASELINE_STEP;
}

export const REPLY_DOM_UNSUPPORTED_CAUSE = 'reply_dom_unsupported';
/** How long a finished-but-unreadable reply may persist before the turn ends (hard cap 2 minutes). */
export const REPLY_DOM_UNSUPPORTED_GRACE_MS = 30_000;

/** The reply is finished in the chat but its DOM is not readable: the reader is the operator's eyes, not a resend. */
function replyDomUnsupportedNextAction(conversationUrl: string | undefined): string {
  return 'reply_dom_unsupported: the prompt landed and the reply is finished (the owned end line is visible, no generation runs) '
    + 'but its page structure cannot be read. Next step: read the reply from this chat'
    + (conversationUrl ? ' (' + conversationUrl + ')' : '')
    + '; do not resend, press Retry or open a new chat for this turn.';
}

/** A landed turn whose page shows no reply and no generation: the chat is dead, not waiting. */
function deadTurnNextAction(): string {
  return 'dead_turn_page_evidence: the prompt landed and the page shows no reply and no generation. '
    + NEW_CHAT_WITH_BASELINE_STEP;
}

function freshLocalPossiblyDeliveredNextAction(target: BoundGithubTarget | undefined): string {
  return 'Delivery is POSSIBLY_DELIVERED; use page-probe only as a diagnostic, never as proof of completion or no Send. '
    + boundTargetReadFirstNextAction(target);
}

// A local-chatgpt id is never a durable conversation locator. Match both the
// current project identity and exact route; the root /c/local-chatgpt route
// and a foreign project's tab cannot authorize the local-only behavior.
function matchingFreshProjectLocalUrl(observedUrl: string, projectUrl: string): boolean {
  try {
    const url = new URL(observedUrl);
    const route = /^\/g\/(g-p-[^/]+)\/c\/local-chatgpt(?::|%3A)[a-z0-9-]+$/iu.exec(url.pathname);
    return url.origin === 'https://chatgpt.com'
      && !url.username && !url.password && !url.search && !url.hash
      && Boolean(route && projectSurfaceUrlsEquivalent(
        url.origin + '/g/' + route[1] + '/project', projectUrl,
      ));
  } catch {
    return false;
  }
}

export interface StateLightAccountCooldown {
  readonly active: boolean;
  readonly until?: number;
  readonly diagnostic?: string;
  readonly lastWitnessAt?: number;
  readonly backoffStep?: number;
}

export function readStateLightAccountCooldown(
  profileKey: string, nowMs = Date.now(),
): StateLightAccountCooldown {
  try {
    const path = join(profileDirs(profileKey).locks, ACCOUNT_COOLDOWN_FILE);
    let raw: string;
    try {
      raw = readFileSync(path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { active: false };
      return { active: false, diagnostic: 'account_cooldown_unreadable' };
    }
    let record: unknown;
    try { record = JSON.parse(raw); }
    catch { return { active: false, diagnostic: 'account_cooldown_malformed' }; }
    if (!record || typeof record !== 'object' || Array.isArray(record)) {
      return { active: false, diagnostic: 'account_cooldown_wrong_shape' };
    }
    const keys = Object.keys(record);
    const legacy = keys.length === 1 && keys[0] === 'cooldown_until_ms';
    const extended = keys.length === 3
      && keys.every((key) => ['cooldown_until_ms', 'last_witness_at_ms', 'backoff_step'].includes(key));
    if (!legacy && !extended) return { active: false, diagnostic: 'account_cooldown_wrong_shape' };
    const until = (record as { cooldown_until_ms?: unknown }).cooldown_until_ms;
    if (typeof until !== 'number' || !Number.isSafeInteger(until) || until < 0) {
      return { active: false, diagnostic: 'account_cooldown_invalid_deadline' };
    }
    const lastWitnessAt = extended ? (record as { last_witness_at_ms?: unknown }).last_witness_at_ms : undefined;
    const backoffStep = extended ? (record as { backoff_step?: unknown }).backoff_step : undefined;
    if (extended && (typeof lastWitnessAt !== 'number'
      || !Number.isSafeInteger(lastWitnessAt) || lastWitnessAt < 0
      || typeof backoffStep !== 'number' || !Number.isSafeInteger(backoffStep)
      || backoffStep < 1 || backoffStep > 4)) {
      return { active: false, diagnostic: 'account_cooldown_invalid_witness' };
    }
    const witness = extended ? { lastWitnessAt: lastWitnessAt as number, backoffStep: backoffStep as number } : {};
    if (until <= nowMs) return { ...witness, active: false, diagnostic: 'account_cooldown_expired' };
    if (until > nowMs + ACCOUNT_COOLDOWN_ACTIONABLE_MS) {
      return { active: false, diagnostic: 'account_cooldown_far_future' };
    }
    return { ...witness, active: true, until };
  } catch {
    // An inaccessible shared store never becomes a physical Send admission failure.
    return { active: false, diagnostic: 'account_cooldown_store_unavailable' };
  }
}

export function publishWitnessedStateLight429(
  profileKey: string, nowMs = Date.now(),
): StateLightAccountCooldown {
  let guardFd: number | undefined;
  let guardPath: string | undefined;
  try {
    const locks = profileDirs(profileKey).locks;
    guardPath = join(locks, ACCOUNT_COOLDOWN_GUARD);
    // Short writer-integrity guard only: no persistent owner, lease, wait or slot.
    guardFd = openSync(guardPath, 'wx', 0o600);
    const previous = readStateLightAccountCooldown(profileKey, nowMs);
    const continuous = previous.lastWitnessAt !== undefined
      && previous.lastWitnessAt <= nowMs
      && nowMs - previous.lastWitnessAt <= ACCOUNT_COOLDOWN_QUIET_RESET_MS;
    const step = continuous ? Math.min(4, (previous.backoffStep ?? 0) + 1) : 1;
    const until = Math.max(nowMs + ACCOUNT_COOLDOWN_STEPS_MS[step - 1]!, previous.active ? previous.until! : 0);
    atomicJson(join(locks, ACCOUNT_COOLDOWN_FILE), {
      cooldown_until_ms: until, last_witness_at_ms: nowMs, backoff_step: step,
    });
    return { active: true, until };
  } catch {
    return { active: false, diagnostic: 'account_cooldown_write_unavailable' };
  } finally {
    if (guardFd !== undefined) {
      try { closeSync(guardFd); } catch { /* the unavailability remains fail-open */ }
      try { if (guardPath) unlinkSync(guardPath); } catch { /* diagnostic only */ }
    }
  }
}

export { stopOwnedGeneration };
export type { StopOwnedGenerationOutcome };

const DEFAULT_TIMEOUT_MS = 1_800_000;
/** Local CDP DOM reads after dispatch; not send/navigation pacing. */
export const POST_SEND_OBSERVATION_POLL_MS = 15_000;
// After the tab closes, a 15s ordinary poll and up to a 5s read can precede
// detection. Reserve the existing 15s CDP release and 7s terminal/overshoot
// headroom inside AC2's 60s child-only bound: 15 + 5 + 18 + 15 + 7 = 60.
// Do not shorten healthy/open-page observation or manufacture a loss timestamp.
const CONFIRMED_OWNED_PAGE_LOSS_RECOVERY_MS = 18_000;
const DEFAULT_POLL_MS = POST_SEND_OBSERVATION_POLL_MS;
const INITIAL_POLL_MS = 500;
// Consecutive finished-answer reads without a rendered owned user message
// before the helper reloads its owned conversation once (Issue #2197).
const MARKERLESS_RELOAD_SETTLE_READS = 3;
const DISPATCH_OBSERVATION_MS = 30_000;
const STABILITY_READ_DELAY_MS = 1_000;
const COMPLETION_CONFIRM_POLL_MS = 1_000;
const DIAGNOSTIC_HEAD_CHARS = 300;
export const MAX_LOCAL_READ_WAIT_MS = 5_000;
const EXISTING_GENERATION_RESUME_WINDOW_MS = 30_000;
const EXISTING_GENERATION_WAIT_ROUND_MS = 10 * 60_000;
const EXISTING_GENERATION_WAIT_ROUNDS = 2;
const EXISTING_GENERATION_READ_INTERVAL_MS = 1_000;
const EXISTING_GENERATION_IDLE_READS = 2;
/** How long after the send a recovery banner waits for this turn's Stop to appear. */
const RECOVERY_BANNER_STOP_GRACE_MS = 60_000;
export const COMPOSER_READINESS_WAIT_MS = 12_000;
/** Minimum insertion allowance for a one-line payload. */
export const COMPOSER_INSERTION_WAIT_MS = 3_000;
/** Conservative 2.18x margin over the measured ProseMirror cost of roughly 55 ms per line. */
export const COMPOSER_INSERTION_MS_PER_LINE = 120;

export function deriveComposerInsertionBudgetMs(text: string): number {
  const structuralLineCount = text.split(/\r\n|\r|\n/).length;
  return Math.max(COMPOSER_INSERTION_WAIT_MS, structuralLineCount * COMPOSER_INSERTION_MS_PER_LINE);
}

const BLOCKING_PAGE_OVERLAY_SELECTOR = '[role="dialog"][aria-modal="true"], [data-testid*="modal-overlay"]';
/** Per-node transcript reads use shorter budgets so one hung node cannot block the poll. */
const MESSAGE_NODE_READ_TIMEOUT_MS = 800;
const MESSAGE_NODE_READ_RETRY_TIMEOUT_MS = 400;
const MESSAGE_NODE_READ_ATTEMPTS = 2;
/** Shared Stop controls plus the existing non-button generation signals. */
const BROWSER_GPT_PAGE_TURN_GENERATION_SELECTOR = `${STOP_BUTTON_SELECTOR}, [aria-busy="true"], [data-is-streaming="true"], [data-testid*="tool"][data-state="running"], [data-testid*="tool"][data-state="loading"]`;
const CONTINUE_GENERATING_SELECTOR = 'button[aria-label*="Continue generating" i], button[data-testid*="continue-generating"], button[data-testid*="continue_generating"]';
/** Post-send wall probes must not block transcript reads or the confirm loop. */
const POST_SEND_PRODUCT_WALL_PROBE_MS = 2_000;
const BROWSER_TURN_PROJECT_BINDING_SCHEMA = 'orchestrator-pack/project-state-binding/v1';

function browserTurnRecurrencePath(env: Readonly<NodeJS.ProcessEnv> = process.env): string {
  const home = String(env.HOME ?? '').trim() || homedir();
  const root = join(home, '.local', 'state', 'chatgpt-browser-turn');
  const projectId = String(env.OPK_PROJECT_ID ?? '').trim();
  return projectId
    ? join(root, projectId, 'browser-turn-recurrence.jsonl')
    : join(root, 'browser-turn-recurrence.jsonl');
}

function readBrowserTurnProjectIdentity(
  env: Readonly<NodeJS.ProcessEnv>,
  recurrencePath: string,
): { projectId: string; repository: string } | null {
  const projectId = String(env.OPK_PROJECT_ID ?? '').trim();
  if (!projectId) return null;
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/u.test(projectId)) {
    throw new Error('browser_turn_project_id_invalid');
  }

  const home = String(env.HOME ?? '').trim() || homedir();
  const configHome = String(env.XDG_CONFIG_HOME ?? '').trim() || join(home, '.config');
  const cardPath = join(configHome, 'orchestrator-pack', 'projects', `${projectId}.json`);
  let card: unknown;
  try {
    card = JSON.parse(readFileSync(cardPath, 'utf8')) as unknown;
  } catch {
    throw new Error('browser_turn_project_card_unobservable');
  }
  if (!card || typeof card !== 'object' || Array.isArray(card)) {
    throw new Error('browser_turn_project_card_invalid');
  }
  const record = card as Record<string, unknown>;
  const cardProjectId = typeof record.projectId === 'string' ? record.projectId.trim() : '';
  const repository = typeof record.repository === 'string' ? record.repository.trim().toLowerCase() : '';
  if (cardProjectId !== projectId || !/^[^/\s]+\/[^/\s]+$/u.test(repository)) {
    throw new Error('browser_turn_project_card_invalid');
  }

  const namespaceRoot = dirname(recurrencePath);
  const bindingPath = join(namespaceRoot, 'project-binding.json');
  const expected = {
    schema: BROWSER_TURN_PROJECT_BINDING_SCHEMA,
    projectId,
    repository,
  };
  const readBinding = (): typeof expected | null => {
    if (!existsSync(bindingPath)) return null;
    let value: unknown;
    try {
      value = JSON.parse(readFileSync(bindingPath, 'utf8')) as unknown;
    } catch {
      throw new Error('project_state_binding_unreadable');
    }
    if (!value || typeof value !== 'object' || Array.isArray(value)) {
      throw new Error('project_state_binding_invalid');
    }
    const binding = value as Record<string, unknown>;
    if (
      binding.schema !== expected.schema
      || binding.projectId !== expected.projectId
      || String(binding.repository ?? '').trim().toLowerCase() !== expected.repository
    ) {
      throw new Error('project_state_binding_mismatch');
    }
    return expected;
  };

  const observed = readBinding();
  if (observed) return observed;
  mkdirSync(namespaceRoot, { recursive: true });
  if (readdirSync(namespaceRoot).some((name) => name !== 'project-binding.json')) {
    throw new Error('project_state_binding_missing_for_nonempty_namespace');
  }

  const temporary = join(namespaceRoot, `.project-binding.json.${process.pid}.${randomUUID()}.tmp`);
  const fd = openSync(temporary, 'wx', 0o600);
  try {
    writeFileSync(fd, `${JSON.stringify(expected, null, 2)}\n`);
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
  try {
    linkSync(temporary, bindingPath);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  } finally {
    unlinkSync(temporary);
  }
  const dirFd = openSync(namespaceRoot, 'r');
  try { fsyncSync(dirFd); } finally { closeSync(dirFd); }
  const persisted = readBinding();
  if (!persisted) throw new Error('project_state_binding_missing');
  return persisted;
}

export const BROWSER_TURN_RECURRENCE_PATH = browserTurnRecurrencePath();

export interface ParsedTurnArgs {
  readonly options: Map<string, string | true>;
}

interface PageMessage {
  readonly role: 'user' | 'assistant';
  readonly text: string;
  /** Canonical observable carrier key; never synthesized from position or text. */
  readonly key?: string;
  readonly fingerprint?: string;
}

export interface AtomicTranscriptCarrier extends PageMessage {
  readonly domIndex: number;
  readonly fingerprint: string;
  readonly completionReady?: boolean;
  readonly continuationVisible?: boolean;
}

export interface AtomicTranscriptSnapshot {
  readonly complete: boolean;
  readonly carriers: readonly AtomicTranscriptCarrier[];
}

export interface BrowserGptPageTurnEvidence {
  readonly generationInProgress: boolean | 'unknown';
  readonly observedAssistantNodes: number;
  readonly continueGeneratingVisible?: boolean;
}
export interface PageObservationDecision {
  readonly state: 'waiting' | 'ready' | 'uncertain';
  readonly reply?: string;
  readonly cause?: string;
  readonly observedUserHeads?: readonly string[];
}

interface ObservationUncertaintyDiagnostics {
  readonly cause: string;
  readonly send_count: number;
  readonly owned_prompt_seen: boolean;
  readonly observed_user_heads?: readonly string[];
}

export interface ObservationExhaustedDiagnostics {
  readonly observation_state: string;
  readonly stable_reads: number;
  readonly last_assistant_head: string;
  readonly poll_count: number;
  readonly soft_deadline_elapsed: boolean;
}

export type ObservationHeartbeat = ObservationHeartbeatV1;

export interface PageObservationResult {
  readonly messages: PageMessage[];
  readonly ownedWindowCompletionReady: boolean;
  readonly transcriptIncomplete: boolean;
  /** An assistant row the serializer could not read still shows the owned end line. */
  readonly unreadableOwnedEnd?: boolean;
  readonly snapshot?: AtomicTranscriptSnapshot;
  readonly pageTurnEvidence?: BrowserGptPageTurnEvidence;
}

export type BrowserGptPageTurnStatus = 'dead' | 'long_running' | 'completed' | 'unknown';

/**
 * Issue #1386's amended discriminator consumes the producer's tri-state
 * generation observation plus an assistant count scoped by the consumer to
 * the current owned user carrier. Unknown generation evidence never authorizes
 * a dead-turn conclusion.
 */
export function classifyBrowserGptPageTurnStatus(
  generationInProgress: boolean | 'unknown',
  observedAssistantNodes: number,
): BrowserGptPageTurnStatus {
  if (generationInProgress === true) return 'long_running';
  if (generationInProgress !== false) return 'unknown';
  if (observedAssistantNodes === 0) return 'dead';
  if (Number.isSafeInteger(observedAssistantNodes) && observedAssistantNodes > 0) return 'completed';
  return 'unknown';
}

export type PageLiveness = 'live' | 'lost' | 'unknown';


interface BrowserIncident {
  readonly eventClass: string;
  readonly symptom: string;
  readonly action?: string;
  readonly uncertaintyDiagnostics?: ObservationUncertaintyDiagnostics;
  readonly composerMutationDiagnostic?: ComposerMutationDiagnosticV1;
  readonly retirementDetail?: string;
}

export interface CompactTurnResult extends TurnResultV1 {
  readonly attach_attempts?: number;
  readonly send_count: number;
  readonly poll_count: number;
  readonly goto_count: number;
  readonly new_chat_click_count: number;
  readonly navigation_count: number;
  readonly cleanup: ResourceCleanupOutcome;
  readonly incidents: readonly string[];
  readonly journal_write_failed?: boolean;
  readonly retirement_cleanup_required?: boolean;
}

export interface TurnRunOutcome {
  readonly result: Omit<CompactTurnResult, 'cleanup'>;
  readonly page?: any;
  readonly browser?: any;
  /** Process-local publication fact; not part of turn-result/v1. */
  readonly publicationState?: StateLightPublicationResult['state'];
  readonly cleanupAction?: PageCleanupAction;
  /** Positive original Page and exact URL for a no-dispatch existing-chat fetch-429 close. */
  readonly ownedPreSendFetch429Page?: any;
  readonly ownedPreSendFetch429Url?: string;
  /** Process-local authority for the two still-owned counted fresh/local terminals. */
  readonly retainOwnedFreshLocalPage?: boolean;
  /** Exact owned page observation; never cancellation authority by itself. */
  readonly stopAuthorityPage?: any;
  readonly ownedConversationUrl?: string;
  readonly profileKey?: string;
  readonly ownershipForfeited?: boolean;
  /** Private, process-local cleanup value; never emitted as turn-result. */
  readonly ownedTypedPayload?: string;
  /** Process-local handle of the originally CDP-created Page, not a recovery successor. */
  readonly originalCreatedPage?: any;
  /** Exact attach-created target retirement after failed Playwright bootstrap. */
  readonly createdAttachFailureCleanup?: 'confirmed' | 'unconfirmed';
  /** Affirmative newly allocated ID, retained even if observation binding fails. */
  readonly createdAttachFailureTargetId?: string;
  /** Exact new-chat project surface of a proven created tab; never emitted. */
  readonly ownedFreshProjectUrl?: string;
  /** Process-only positive-recovery cleanup, never a terminal locator. */
  readonly ownedDeadLocalPage?: any;
  readonly ownedDeadLocalUrl?: string;
  readonly ownedDeadLocalConversationUrl?: string;
  readonly ownedDeadLocalTimeoutMs?: number;
  /** #2780: last instant an author-effect Page may settle before its guarded close. */
  readonly authorEffectSettleUntilMs?: number;
}

interface FreshComposerCleanupContext {
  page?: any;
  /** Original invocation-created handle must not silently become the recovery successor. */
  originalCreatedPage?: any;
  markedPayload?: string;
  projectUrl?: string;
  sendAttempted?: boolean;
  predecessorCleanupStatus?: 'confirmed' | 'cleanup_unconfirmed';
  predecessorTargetId?: string;
  /** The original, provably created local-ID failure Page, never the recovered Page. */
  ownedDeadLocalPage?: any;
  ownedDeadLocalUrl?: string;
  ownedDeadLocalConversationUrl?: string;
  ownedDeadLocalTimeoutMs?: number;
}

export interface StateLightPublicationResult {
  readonly state: 'committed_ok' | 'conflict' | 'error';
  readonly cause?: string;
  readonly output_bytes?: number;
  readonly output_sha256?: string;
}

interface StateLightPublicationHooks {
  readonly beforeFinalLink?: () => void;
  readonly afterFinalLink?: () => void;
}

export type PageCleanupAction = 'close' | 'preserve' | 'skip';

const cleanupAuthorityUnprovenPages = new WeakSet<object>();
// A selected pre-existing tab lands in the unproven set at selection. Pages
// revoked for a later cause (429/load wall, unbound loss, unowned recovery)
// also land here, so a terminal pack predecessor's adopted tab regains close
// authority only while it was never revoked.
const cleanupAuthorityRevokedPages = new WeakSet<object>();

function revokeCleanupAuthority(page: object): void {
  cleanupAuthorityUnprovenPages.add(page);
  cleanupAuthorityRevokedPages.add(page);
}

function pageCleanupAuthority(page: object, adoptedPackTarget: boolean): boolean {
  return !cleanupAuthorityUnprovenPages.has(page)
    || (adoptedPackTarget && !cleanupAuthorityRevokedPages.has(page));
}

export interface StateLightRecoveryHooks {
  readonly observer?: (event: RecoveryObserverEvent) => void;
  readonly faultActuator?: (input: {
    readonly page: unknown;
    readonly browser: unknown;
    readonly sendCount: number;
    readonly conversationUrlSha256: string;
    readonly markerSha256: string;
    readonly matchingUserCarrierCount: number;
    readonly exactMarkerTokenCount: number;
  }) => Promise<void> | void;
  readonly sleep?: (milliseconds: number) => Promise<void>;
}

export function decidePageCleanupAction(input: {
  readonly sendCount: number;
  readonly publicationState?: StateLightPublicationResult['state'];
  readonly pagePresent: boolean;
  readonly pageLost: boolean;
}): PageCleanupAction {
  if (!input.pagePresent || input.pageLost) return 'skip';
  if (input.sendCount >= 1 && input.publicationState !== 'committed_ok') return 'preserve';
  return 'close';
}

function parseTurnArgs(argv: readonly string[]): ParsedTurnArgs {
  const options = new Map<string, string | true>();
  let cursor = 0;
  while (cursor < argv.length) {
    const raw = argv[cursor++];
    if (!raw?.startsWith('--') || raw === '--') throw new Error('argument_invalid');
    const key = raw.slice(2);
    if (options.has(key)) throw new Error('argument_duplicate');
    if (key === 'new-chat') {
      options.set(key, true);
      continue;
    }
    const value = argv[cursor++];
    if (!value || value.startsWith('--')) throw new Error('argument_value_missing');
    options.set(key, value);
  }
  return { options };
}

function stringOption(args: ParsedTurnArgs, key: string): string | undefined {
  const value = args.options.get(key);
  return typeof value === 'string' ? value : undefined;
}

function requireOption(args: ParsedTurnArgs, key: string): string {
  const value = stringOption(args, key);
  if (value === undefined || value.length === 0) throw new Error(`argument_required:${key}`);
  return value;
}

function hasFlag(args: ParsedTurnArgs, key: string): boolean {
  return args.options.get(key) === true;
}

function rejectUnknownOptions(args: ParsedTurnArgs, allowed: readonly string[]): void {
  const accepted = new Set(allowed);
  const unknown = [...args.options.keys()].find((key) => !accepted.has(key));
  if (unknown) throw new Error(`argument_unknown:${unknown}`);
}

function parseInteger(value: string, minimum = 0): number {
  if (!/^\d+$/.test(value)) throw new Error('argument_integer_invalid');
  const parsed = Number(value);
  if (!Number.isSafeInteger(parsed) || parsed < minimum) throw new Error('argument_integer_invalid');
  return parsed;
}

function emit(value: unknown): void {
  process.stdout.write(`${JSON.stringify(value)}\n`);
}

const UNICODE_WHITESPACE_PATTERN = /\p{White_Space}+/gu;

function collapseUnicodeWhitespace(value: string): string {
  return value.replace(UNICODE_WHITESPACE_PATTERN, ' ').trim();
}

function normalizeVisibleText(value: string): string {
  return value.replace(/\r\n?/g, '\n').replace(/[\t ]+/g, ' ').trim();
}

function transcriptFingerprint(role: PageMessage['role'], text: string): string {
  return createHash('sha256').update(`${role}\u0000${normalizeVisibleText(text)}`, 'utf8').digest('hex');
}

function validCarrierKey(value: unknown): value is string {
  return typeof value === 'string' && value.length >= 8;
}

async function boundedBrowserRead<T>(
  operation: Promise<T>,
  timeoutMs: number,
  timeoutCause: string,
): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const timeout = new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(timeoutCause)), timeoutMs);
    });
    return await Promise.race([operation, timeout]);
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

export function atomicSnapshotSignature(snapshot: AtomicTranscriptSnapshot): string {
  return snapshot.carriers
    .map((carrier) => `${carrier.role}\u0000${carrier.fingerprint}\u0000${carrier.key ?? ''}`)
    .join('\u0001');
}

export function snapshotOwnedCarrier(
  snapshot: AtomicTranscriptSnapshot,
  marker: string,
): AtomicTranscriptCarrier | undefined {
  if (!snapshot.complete) return undefined;
  const matches = snapshot.carriers.filter((carrier) => (
    carrier.role === 'user' && ownedPromptMatches(carrier.text, marker)
  ));
  if (matches.length !== 1) return undefined;
  const owned = matches[0];
  if (!owned?.key) return undefined;
  const keyMatches = snapshot.carriers.filter((carrier) => carrier.key === owned.key);
  if (keyMatches.length !== 1 || keyMatches[0] !== owned || keyMatches[0].role !== 'user') return undefined;
  return owned;
}

/** Count assistants only in the current owned turn, never in page history. */
export function countAssistantNodesAfterOwnedCarrier(
  snapshot: AtomicTranscriptSnapshot,
  ownedUserKey: string,
): number | undefined {
  if (!snapshot.complete || !validCarrierKey(ownedUserKey)) return undefined;
  const ownedMatches = snapshot.carriers
    .map((carrier, index) => ({ carrier, index }))
    .filter(({ carrier }) => carrier.role === 'user' && carrier.key === ownedUserKey);
  if (ownedMatches.length !== 1) return undefined;
  const afterOwned = snapshot.carriers.slice(ownedMatches[0]!.index + 1);
  const nextUserOffset = afterOwned.findIndex((carrier) => carrier.role === 'user');
  const ownedTurn = nextUserOffset >= 0 ? afterOwned.slice(0, nextUserOffset) : afterOwned;
  return ownedTurn.filter((carrier) => carrier.role === 'assistant').length;
}

export function keyedHarvestCandidate(
  snapshot: AtomicTranscriptSnapshot,
  baseline: AtomicTranscriptSnapshot | undefined,
  ownedUserKey: string,
): { state: 'ready'; reply: string; assistantKey: string } | { state: 'waiting' | 'foreign-user' | 'continuity-unproven' } {
  if (!snapshot.complete || !baseline?.complete) return { state: 'continuity-unproven' };
  const historical = snapshot.carriers.slice(0, baseline.carriers.length);
  if (historical.length !== baseline.carriers.length) return { state: 'continuity-unproven' };
  for (let index = 0; index < baseline.carriers.length; index++) {
    const before = baseline.carriers[index]!;
    const after = historical[index]!;
    if (before.role !== after.role || before.fingerprint !== after.fingerprint) {
      return { state: 'continuity-unproven' };
    }
    if (before.key && before.key !== after.key) return { state: 'continuity-unproven' };
  }
  const ownedIndex = snapshot.carriers.findIndex((carrier) => (
    carrier.role === 'user' && carrier.key === ownedUserKey
  ));
  if (ownedIndex < baseline.carriers.length) return { state: 'continuity-unproven' };
  const suffix = snapshot.carriers.slice(ownedIndex);
  const laterUserOffset = suffix.slice(1).findIndex((carrier) => carrier.role === 'user');
  const ownedWindow = laterUserOffset >= 0
    ? suffix.slice(0, laterUserOffset + 1)
    : suffix;
  if (ownedWindow.some((carrier) => !carrier.key)) return { state: 'continuity-unproven' };
  const keyedCarriers = snapshot.carriers.filter((carrier) => carrier.key);
  const keyedValues = keyedCarriers.map((carrier) => carrier.key!);
  if (new Set(keyedValues).size !== keyedValues.length) return { state: 'continuity-unproven' };
  const assistants = ownedWindow.slice(1).filter((carrier) => carrier.role === 'assistant');
  if (assistants.length === 0) {
    return laterUserOffset >= 0 ? { state: 'foreign-user' } : { state: 'waiting' };
  }
  // Keyed recovery proves one owned assistant, never merely the last candidate.
  if (assistants.length !== 1) return { state: 'continuity-unproven' };
  const assistant = assistants[0]!;
  const reply = assistant.text;
  if (!assistant.key || !normalizeVisibleText(reply)) return { state: 'continuity-unproven' };
  return { state: 'ready', reply, assistantKey: assistant.key };
}

export async function revalidateKeyedHarvest(
  page: any,
  baseline: AtomicTranscriptSnapshot | undefined,
  ownedUserKey: string,
  expected: {
    readonly reply: string;
    readonly assistantKey: string;
    readonly snapshotSignature: string;
  },
): Promise<{ state: 'ready'; reply: string } | { state: 'continuity-unproven' }> {
  if (!page || !baseline?.complete) return { state: 'continuity-unproven' };
  try {
    const nodes = page.locator(MESSAGE_NODE_SELECTOR);
    if (typeof nodes?.evaluateAll !== 'function') return { state: 'continuity-unproven' };
    const observed = await boundedBrowserRead(
      nodes.evaluateAll((allElements: Element[], args: {
        roleAttribute: string;
        userMessageStyle: string;
        unitKeyAttribute: string;
        assistantMessageStyle: string;
        assistantKey: string;
        turnSelector: string;
        inProgressSelector: string;
        actionSelector: string;
        continuationSelector: string;
      }) => {
        const elements = allElements.filter((element) => element.getBoundingClientRect().height > 0);
        const valid = (value: string | null): value is string => Boolean(value && value.length >= 8);
        const canonicalKey = (element: Element): string | undefined => {
          for (const attribute of ['data-chatgpt-selection-message-id', 'data-message-id', 'data-turn-id', 'data-chatgpt-search-message-ids']) {
            const direct = element.getAttribute(attribute);
            if (valid(direct)) return `${attribute}:${direct}`;
            const descendant = Array.from(element.querySelectorAll(`[${attribute}]`))
              .find((candidate) => valid(candidate.getAttribute(attribute)));
            const value = descendant?.getAttribute(attribute) ?? null;
            if (valid(value)) return `${attribute}:${value}`;
          }
          return undefined;
        };
        // Canonical notation for visible DOM only, not reconstructed Markdown.
        const serializeAssistant = (message: Element, selected: boolean): { text: string; complete: boolean } => {
          // A live unit also holds a screen-reader heading ("ChatGPT said:"):
          // read the text of its one assistant markdown root when present.
          const wholeRow = () => {
            const roots = message.querySelectorAll(`[${args.roleAttribute}="${args.assistantMessageStyle}"]`);
            return { text: ((roots.length === 1 ? roots[0] : message) as HTMLElement).innerText, complete: true };
          };
          const unsupported = () => selected ? { text: '', complete: false } : wholeRow();
          const virtualizedCode = new Map<Element, string>();
          const codeBodySelector = 'pre, .cm-content';
          // A runnable code block renders as CodeMirror, with no PRE.
          const isCodeMirror = (node: Element): boolean => node.tagName === 'DIV'
            && node.getAttribute('role') === 'textbox'
            && /(?:^|\s)cm-content(?:\s|$)/u.test(node.getAttribute('class') ?? '');
          if (message.querySelectorAll(codeBodySelector).length === 0) return wholeRow();
          const view = message.ownerDocument?.defaultView;
          if (!view || typeof view.getComputedStyle !== 'function') return unsupported();
          const visible = (node: Element): boolean => {
            for (let current: Element | null = node; current; current = current.parentElement) {
              if (current.tagName === 'BUTTON' || current.getAttribute('role') === 'button'
                || current.getAttribute('aria-hidden') === 'true' || current.hasAttribute('inert')
                || /(?:^|\s)sr-only(?:\s|$)/u.test(current.getAttribute('class') ?? '')) return false;
              const style = view.getComputedStyle(current);
              if (!style || style.display === 'none' || style.visibility === 'hidden'
                || style.visibility === 'collapse' || typeof current.getClientRects !== 'function'
                || (style.display !== 'contents' && current.getClientRects().length === 0)) return false;
              if (current === message) return true;
            }
            return false;
          };
          const semantic: Element[] = [];
          const scan = (node: Element): void => {
            for (const child of Array.from(node.children)) {
              if ((/^(?:P|PRE|UL|OL|LI|BLOCKQUOTE|TABLE|H[1-6])$/u.test(child.tagName) || isCodeMirror(child))
                && visible(child)) semantic.push(child);
              scan(child);
            }
          };
          scan(message);
          const allCodeBlocks = Array.from(message.querySelectorAll(codeBodySelector));
          if (allCodeBlocks.length === 0 || allCodeBlocks.some((pre) => !visible(pre))
            || semantic.length === 0) return unsupported();
          const within = (child: Element, candidate: Element): boolean => {
            for (let current: Element | null = child; current; current = current.parentElement) {
              if (current === candidate) return true;
              if (current === message) return false;
            }
            return false;
          };
          // Resolve the smallest ancestor of every visible semantic content block.
          // Neither .markdown nor a CSS-module hash grants content-root authority.
          let root: Element | null = semantic[0]?.parentElement ?? null;
          while (root && root !== message && !semantic.every((block) => within(block, root!))) {
            root = root.parentElement;
          }
          // A single code shell needs its parent's header/PRE boundary, but
          // an existing content root with direct prose/PRE siblings must stay put.
          if (root && root !== message && root.tagName === 'DIV'
            && root.parentElement && root.parentElement !== message
            && Array.from(root.children).some((child) => child.tagName === 'PRE')
            && !Array.from(root.children).some((child) => /^(?:P|UL|OL|LI|BLOCKQUOTE|TABLE|H[1-6])$/u.test(child.tagName))) {
            root = root.parentElement;
          }
          // A code-only reply resolves inside one live code block root: lift
          // to its parent so the block's action bar stays inside the root.
          for (let current: Element | null = root; current && current !== message; current = current.parentElement) {
            if (current.getAttribute('data-code-block') === 'true') { root = current.parentElement; break; }
          }
          // If an unrelated status paragraph widens the common ancestor,
          // prefer one contained subtree with direct prose and every code block.
          while (root && root !== message) {
            const candidates = Array.from(root.children).filter((child) =>
              Array.from(child.children).some((item) => item.tagName === 'PRE')
              && Array.from(child.children).some((item) => /^(?:P|UL|OL|LI|BLOCKQUOTE|TABLE|H[1-6])$/u.test(item.tagName))
              && allCodeBlocks.every((pre) => within(pre, child)));
            if (candidates.length !== 1) break;
            root = candidates[0]!;
          }
          if (!root || root === message || allCodeBlocks.some((pre) => !within(pre, root!))) {
            return unsupported();
          }
          const rootChildren = Array.from(root!.children);
          const directPreIndex = rootChildren.findIndex((child) => child.tagName === 'PRE');
          if (root!.tagName === 'BLOCKQUOTE' || (directPreIndex > 0
            && rootChildren.slice(0, directPreIndex).some((child) => child.tagName === 'P')
            && !rootChildren.slice(directPreIndex + 1).some((child) => /^(?:P|UL|OL|LI|BLOCKQUOTE|TABLE|H[1-6])$/u.test(child.tagName)))) {
            // P + PRE with no subsequent semantic block could be an interleaved
            // code shell rather than separate reply prose: refuse ambiguity.
            return unsupported();
          }
          const outsideText = (node: Element): boolean => {
            if (node.tagName === 'BUTTON' || node.getAttribute('role') === 'button'
              || node.getAttribute('aria-hidden') === 'true' || node.hasAttribute('inert')
              || !visible(node)) return false;
            // Visible non-text media outside the inferred answer root cannot be
            // discarded as an empty text leaf: its reply boundary is unproven.
            if (/^(?:IMG|SVG|CANVAS|VIDEO|AUDIO|PICTURE|OBJECT|EMBED|IFRAME|MATH|HR)$/iu.test(node.tagName)) return true;
            const nodes = Array.from(node.childNodes);
            if (nodes.length === 0) return Boolean((node as HTMLElement).innerText?.trim());
            return nodes.some((item) => item.nodeType === 3
              ? Boolean(item.textContent?.trim())
              : item.nodeType === 1 && outsideText(item as Element));
          };
          // Refuse a plausible-looking partial reply when visible prose is outside
          // the derived content container, across either selected-message read site.
          for (let current: Element = root; current !== message;) {
            const parent = current.parentElement;
            if (!parent || Array.from(parent.childNodes).some((sibling) =>
              sibling !== current && (sibling.nodeType === 3
                ? Boolean(sibling.textContent?.trim())
                : sibling.nodeType === 1 && outsideText(sibling as Element)),
            )) return unsupported();
            current = parent;
          }
          if (!visible(root)) return unsupported();
          // The captured code surface embeds a non-answer action bar, including
          // display:contents around a button. Ignore ONLY control/SVG-only markup
          // outside the PRE within the same uniquely selected code wrapper.
          const isPureCodeActionBar = (node: Element): boolean => {
            if (node.getAttribute('contenteditable') !== 'false') return false;
            const ownedByCodeWrapper = Array.from(root!.children).some((child) => {
              const pres = [
                ...(child.tagName === 'PRE' || isCodeMirror(child) ? [child] : []),
                ...Array.from(child.querySelectorAll(codeBodySelector)),
              ];
              return pres.length === 1 && within(node, child) && !within(node, pres[0]!);
            });
            if (!ownedByCodeWrapper) return false;
            let sawButton = false;
            const controlsOnly = (element: Element): boolean => {
              if (element.tagName === 'BUTTON' || element.getAttribute('role') === 'button') {
                sawButton = true;
                return true;
              }
              if (/^SVG$/iu.test(element.tagName)) return true;
              if (element.tagName !== 'DIV' && element.tagName !== 'SPAN') return false;
              return Array.from(element.childNodes).every((item) =>
                item.nodeType === 3 ? !item.textContent?.trim()
                  : item.nodeType === 1 && controlsOnly(item as Element));
            };
            return controlsOnly(node) && sawButton;
          };
          // Live ChatGPT marks each code block root and its excluded action bar
          // (language label, display:contents tooltip wrappers, controls).
          const isCodeBlockActionBar = (node: Element): boolean =>
            node.getAttribute('contenteditable') === 'false'
            && node.getAttribute('data-markdown-copy') === 'exclude'
            && node.parentElement?.getAttribute('data-code-block') === 'true';
          const contentsDescendant = (node: Element): boolean => Array.from(node.children).some((child) =>
            !isPureCodeActionBar(child) && !isCodeBlockActionBar(child)
                // Live ChatGPT renders bold text as STRONG with display:contents: an inline
                // text wrapper adds no block of its own, so innerText stays the whole answer.
                && ((view.getComputedStyle(child)?.display === 'contents'
                  && !/^(?:STRONG|EM|B|I|U|S|DEL|INS|MARK|SMALL|SUB|SUP|SPAN|A|CODE|KBD|ABBR|CITE|Q)$/u.test(child.tagName))
                  || contentsDescendant(child)));
          if (view.getComputedStyle(root!)?.display === 'contents' || contentsDescendant(root!)) return unsupported();
          // root.children omits direct Text nodes; do not certify a lossy rich reply.
          if (Array.from(root.childNodes).some((node) => node.nodeType === 3 && Boolean(node.textContent?.trim()))) {
            return unsupported();
          }
          const blocks: string[] = [];
          for (const child of Array.from(root.children)) {
            const pres = [
              ...(child.tagName === 'PRE' || isCodeMirror(child) ? [child] : []),
              ...Array.from(child.querySelectorAll(codeBodySelector)),
            ];
            if (!visible(child)) {
              // A display:contents wrapper has no rectangle but may render prose children.
              if (pres.length > 0 || view.getComputedStyle(child)?.display === 'contents') return unsupported();
              continue;
            }
            if (pres.length === 0) {
              // Live ChatGPT renders a markdown rule as an empty divider DIV and
              // wraps each table in a DIV beside a decorative aria-hidden sibling.
              const component = child.tagName === 'DIV' ? child.getAttribute('data-d-component') : null;
              if (component === 'divider') {
                if ((child as HTMLElement).innerText?.trim() || child.textContent?.trim() || child.children.length !== 0) {
                  return unsupported();
                }
                blocks.push('---');
                continue;
              }
              let prose: Element = child;
              if (component === 'table') {
                const tables = child.querySelectorAll('table');
                if (tables.length !== 1 || !visible(tables[0]!)
                  || (child as HTMLElement).innerText?.trim() !== (tables[0] as HTMLElement).innerText?.trim()) {
                  return unsupported();
                }
                prose = tables[0]!;
              } else if (component === 'badge') {
                // A status pill is a text-only DIV; any nested or hidden text fails.
                if (child.children.length !== 0
                  || (child as HTMLElement).innerText?.trim() !== child.textContent?.trim()) return unsupported();
              } else if (!/^(?:P|UL|OL|LI|BLOCKQUOTE|TABLE|H[1-6])$/u.test(child.tagName)) return unsupported();
              // Whole innerText preserves browser whitespace for prose,
              // headings, tables and lists. Ambiguous nested controls fail.
              if (prose.querySelector('button, [role="button"], [aria-hidden="true"], [inert]')) return unsupported();
              const block = (prose as HTMLElement).innerText;
              if (block) blocks.push(block);
              continue;
            }
            if (pres.length !== 1 || /^(?:P|UL|OL|LI|BLOCKQUOTE|TABLE|H[1-6])$/u.test(child.tagName)) {
              return unsupported();
            }
            const pre = pres[0]!;
            let codeBlockRoot: Element | null = null;
            for (let current: Element | null = pre; current; current = current.parentElement) {
              if (current.getAttribute('data-code-block') === 'true') { codeBlockRoot = current; break; }
              if (current === child) break;
            }
            let codeEl: Element;
            let language: string | undefined;
            if (codeBlockRoot) {
              // Code root is the structural boundary: code text from its one
              // body, language from the single label in its excluded action bar.
              const bars = Array.from(codeBlockRoot.children).filter(isCodeBlockActionBar);
              if (bars.length !== 1 || !visible(pre)) return unsupported();
              if (isCodeMirror(pre)) {
                // CodeMirror virtualizes long documents: off-screen lines are
                // .cm-gap placeholders, so a finished long reply would never
                // serialize from the DOM (defect-log 1456). Read the editor's own
                // document text read-only; every rendered .cm-line must appear in
                // it, in order, or the block stays uncertifiable.
                const lineRows = Array.from(pre.children);
                const isLine = (line: Element): boolean => line.tagName === 'DIV'
                  && /(?:^|\s)cm-line(?:\s|$)/u.test(line.getAttribute('class') ?? '');
                const isGap = (line: Element): boolean => line.tagName === 'DIV'
                  && /(?:^|\s)cm-gap(?:\s|$)/u.test(line.getAttribute('class') ?? '')
                  && !line.textContent?.trim() && line.children.length === 0;
                if (lineRows.some((line) => !isLine(line) && !isGap(line))) return unsupported();
                codeEl = pre;
                if (lineRows.some(isGap)) {
                  const contentView = (pre as unknown as { cmView?: { rootView?: { view?: unknown }; view?: unknown } }).cmView;
                  const editor = (contentView?.rootView?.view ?? contentView?.view) as
                    { state?: { doc?: { toString?: () => unknown } }; contentDOM?: unknown } | undefined;
                  const docText = editor?.contentDOM === pre ? editor.state?.doc?.toString?.() : undefined;
                  if (typeof docText !== 'string' || !docText) return unsupported();
                  const docLines = docText.split('\n');
                  let cursor = 0;
                  for (const line of lineRows.filter(isLine)) {
                    const rendered = line.textContent ?? '';
                    while (cursor < docLines.length && docLines[cursor] !== rendered) cursor += 1;
                    if (cursor >= docLines.length) return unsupported();
                    cursor += 1;
                  }
                  virtualizedCode.set(pre, docText);
                }
              } else {
                const directCodes = Array.from(pre.children).filter((node) => node.tagName === 'CODE');
                if (directCodes.length !== 1 || pre.querySelectorAll('code').length !== 1
                  || !visible(directCodes[0]!)) return unsupported();
                codeEl = directCodes[0]!;
              }
              if (codeEl.querySelector('button, [role="button"], [aria-hidden="true"], [inert]')) return unsupported();
              const barLabels: string[] = [];
              let invalidBar = false;
              const visitBar = (node: Element): void => {
                for (const item of Array.from(node.childNodes)) {
                  if (item.nodeType === 3) {
                    const label = item.textContent?.trim();
                    if (label) barLabels.push(label);
                  } else if (item.nodeType === 1) {
                    const element = item as Element;
                    if (element.tagName === 'BUTTON' || element.getAttribute('role') === 'button'
                      || /^SVG$/iu.test(element.tagName)) continue;
                    if (element.tagName !== 'DIV' && element.tagName !== 'SPAN') invalidBar = true;
                    else visitBar(element);
                  }
                }
              };
              visitBar(bars[0]!);
              if (invalidBar || barLabels.length > 1
                || barLabels.some((label) => !/^[A-Za-z][A-Za-z0-9_+#.-]{0,31}$/u.test(label))) return unsupported();
              language = barLabels[0]?.toLowerCase();
            } else {
              if (isCodeMirror(pre)) return unsupported();
              const directCodes = Array.from(pre.children).filter((node) => node.tagName === 'CODE');
              if (!visible(pre) || directCodes.length !== 1 || pre.querySelectorAll('code').length !== 1) {
                return unsupported();
              }
              const code = directCodes[0]!;
                codeEl = code;
              if (!visible(code)) return unsupported();
              // code.innerText includes some aria-hidden/inert/control descendant text.
              if (code.querySelector('button, [role="button"], [aria-hidden="true"], [inert]')) return unsupported();
              // Language comes exclusively from unique visible non-control
              // text outside CODE in this one header-and-pre wrapper.
              const headerSiblings = pre.parentElement === child
                ? Array.from(child.children).filter((candidate) => candidate !== pre
                  && candidate.tagName !== 'BUTTON' && candidate.getAttribute('role') !== 'button'
                  && visible(candidate))
                : [];
              const header = headerSiblings.length === 1
                && Array.from(child.children).indexOf(headerSiblings[0]!) < Array.from(child.children).indexOf(pre)
                && (headerSiblings[0]!.tagName === 'HEADER'
                  || (headerSiblings[0]!.tagName === 'DIV'
                    && (/(?:^|\s)header(?:\s|$)/u.test(headerSiblings[0]!.getAttribute('class') ?? '')
                      || Boolean(headerSiblings[0]!.querySelector('button, [role="button"]')))))
                ? headerSiblings[0]! : null;
              const labels: string[] = [];
              let invalidLabel = false;
              let sawPre = false;
              const visitLabel = (node: Element): void => {
                if (node === code) return;
                // Prose is not a language label: allow only inline header labels
                // outside PRE, or visible language text within this same PRE.
                if (node !== child && node !== pre && !/^(?:SPAN|LABEL|DIV|HEADER)$/u.test(node.tagName)) {
                  invalidLabel = true;
                  return;
                }
                if (node === pre) sawPre = true;
                const children = Array.from(node.childNodes);
                if (children.length === 0 && node !== child) {
                  const leaf = (node as HTMLElement).innerText?.trim();
                  if (leaf) {
                    if (node === pre || node.parentElement === pre || (header !== null
                      && (node === header || node.parentElement === header))) labels.push(leaf);
                    else invalidLabel = true;
                  }
                  return;
                }
                for (const item of children) {
                  if (item.nodeType === 3) {
                    const label = item.textContent?.trim();
                    if (label) {
                      if (node === pre || node.parentElement === pre || (header !== null
                        && (node === header || node.parentElement === header))) labels.push(label);
                      else invalidLabel = true;
                    }
                  } else if (item.nodeType === 1) {
                    const element = item as Element;
                    if (element === code || isPureCodeActionBar(element) || element.tagName === 'BUTTON'
                      || element.getAttribute('role') === 'button'
                      || element.getAttribute('aria-hidden') === 'true'
                      || element.hasAttribute('inert') || !visible(element)) continue;
                    if (node === child && child !== pre && sawPre && element !== pre) {
                      invalidLabel = true;
                      continue;
                    }
                    visitLabel(element);
                  }
                }
              };
              visitLabel(child);
              if (invalidLabel) return unsupported();
              if (labels.length > 1 || labels.some((label) => !/^[A-Za-z][A-Za-z0-9_+#.-]{0,31}$/u.test(label))) {
                return unsupported();
              }

              language = labels[0];
            }
            // The code block widget carries its exact text in data-chatgpt-copy-code on a
              // wrapper of the code body; highlighted-span innerText is the fallback.
              let copiedCode = '';
              for (let current: Element | null = pre; current; current = current.parentElement) {
                const attribute = current.getAttribute('data-chatgpt-copy-code');
                if (attribute) { copiedCode = attribute; break; }
                if (current === child) break;
              }
              const codeText = virtualizedCode.get(codeEl) ?? (copiedCode || (codeEl as HTMLElement).innerText);
            if (typeof codeText !== 'string') return unsupported();
            const backtickRuns = codeText.match(/\x60+/gu) ?? [];
            const fence = String.fromCharCode(96).repeat(Math.max(3, ...backtickRuns.map((run) => run.length + 1)));
            blocks.push(fence + (language ?? '') + '\n' + codeText
              + (codeText.endsWith('\n') ? '' : '\n') + fence);
          }
          return blocks.length > 0 ? { text: blocks.join('\n\n'), complete: true } : unsupported();
        };
        const rows: Array<{ role: string; text: string; key?: string; domIndex: number; complete: boolean }> = [];
        for (let domIndex = 0; domIndex < elements.length; domIndex++) {
          const element = elements[domIndex]!;
          try {
            const rawStyle = element.querySelector(`[${args.roleAttribute}]`)?.getAttribute(args.roleAttribute);
            const style = rawStyle === args.userMessageStyle || rawStyle === args.assistantMessageStyle
              ? rawStyle
              : (element.getAttribute?.(args.unitKeyAttribute) ?? '').endsWith(':user') ? args.userMessageStyle : undefined;
            const role = style === args.userMessageStyle ? 'user' : style === args.assistantMessageStyle ? 'assistant' : '';
            let text = (element as HTMLElement).innerText;
            let rowComplete = true;
            if (role === 'assistant') {
              const serialized = serializeAssistant(element, canonicalKey(element) === args.assistantKey);
              text = serialized.text;
              rowComplete = serialized.complete;
            }
            rows.push({
              role,
              text,
              key: canonicalKey(element),
              domIndex,
              complete: rowComplete,
            });
          } catch {
            rows.push({ role: '', text: '', domIndex, complete: false });
          }
        }
        const matches = rows.filter((row) => row.key === args.assistantKey);
        if (matches.length !== 1) return { rows, assistantFinal: false };
        const row = matches[0]!;
        const element = elements[row.domIndex]!;
        const turn = element.closest(args.turnSelector) ?? element;
        const assistantFinal = !turn.querySelector(args.inProgressSelector)
          && Boolean(turn.querySelector(args.actionSelector));
        const lateContinue = typeof document !== 'undefined'
          && Array.from(document.querySelectorAll(args.continuationSelector)).some((control) => {
            const rect = control.getBoundingClientRect();
            const style = control.ownerDocument?.defaultView?.getComputedStyle(control);
            return rect.height > 0 && (!style || (style.display !== 'none' && style.visibility !== 'hidden'))
              && !control.hasAttribute('disabled') && control.getAttribute('aria-disabled') !== 'true';
          });
        return { rows, assistantFinal: assistantFinal && !lateContinue };
      }, {
        roleAttribute: MESSAGE_AUTHOR_ROLE_ATTR,
        userMessageStyle: USER_MESSAGE_STYLE,
        unitKeyAttribute: MESSAGE_UNIT_KEY_ATTR,
        assistantMessageStyle: ASSISTANT_MESSAGE_STYLE,
        assistantKey: expected.assistantKey,
        turnSelector: CONVERSATION_TURN_SECTION_SELECTOR,
        inProgressSelector: ASSISTANT_TURN_IN_PROGRESS_SELECTOR,
        actionSelector: ASSISTANT_TURN_ACTION_SELECTOR,
        continuationSelector: CONTINUE_GENERATING_SELECTOR,
      }),
      MAX_LOCAL_READ_WAIT_MS,
      'keyed_harvest_revalidation_timeout',
    ) as {
      rows: Array<{ role: string; text: string; key?: string; domIndex: number; complete: boolean }>;
      assistantFinal: boolean;
    };
    if (!observed.assistantFinal) return { state: 'continuity-unproven' };
    const carriers: AtomicTranscriptCarrier[] = [];
    for (const row of observed.rows) {
      if (!row.complete || (row.role !== 'user' && row.role !== 'assistant') || typeof row.text !== 'string') {
        return { state: 'continuity-unproven' };
      }
      const role = row.role as PageMessage['role'];
      carriers.push({
        role,
        text: row.text,
        ...(validCarrierKey(row.key) ? { key: row.key } : {}),
        fingerprint: transcriptFingerprint(role, row.text),
        domIndex: row.domIndex,
      });
    }
    const revalidatedSnapshot = { complete: true, carriers } as const;
    const candidate = keyedHarvestCandidate(revalidatedSnapshot, baseline, ownedUserKey);
    if (
      atomicSnapshotSignature(revalidatedSnapshot) !== expected.snapshotSignature
      || candidate.state !== 'ready'
      || candidate.assistantKey !== expected.assistantKey
      || candidate.reply !== expected.reply
    ) {
      return { state: 'continuity-unproven' };
    }
    return { state: 'ready', reply: candidate.reply };
  } catch {
    return { state: 'continuity-unproven' };
  }
}

export async function probePageLiveness(page: any, browser: any): Promise<PageLiveness> {
  if (!page) return 'lost';
  try {
    if (typeof page.isClosed !== 'function') return 'unknown';
    const closed = page.isClosed();
    if (typeof closed !== 'boolean') return 'unknown';
    if (closed) return 'lost';
    if (!browser) return 'lost';
    if (typeof browser.isConnected !== 'function') return 'unknown';
    const connected = browser.isConnected();
    if (typeof connected !== 'boolean') return 'unknown';
    if (!connected) return 'lost';
    const nodes = page.locator(MESSAGE_NODE_SELECTOR);
    const readable = await boundedBrowserRead(
      Promise.resolve(nodes.count()).then((value) => (
        Number.isSafeInteger(Number(value)) && Number(value) >= 0
      )),
      MAX_LOCAL_READ_WAIT_MS,
      'page_liveness_probe_timeout',
    );
    return readable ? 'live' : 'unknown';
  } catch {
    return 'unknown';
  }
}

function normalizeEchoComparisonText(value: string): string {
  return collapseUnicodeWhitespace(value.replace(/\u200b/g, ''));
}

function normalizeMarkdownEchoText(value: string): string {
  return collapseUnicodeWhitespace(
    value
      .replace(/\u200b/g, '')
      .replace(/`+/g, '')
      .replace(/^#{1,6}\s*/gm, '')
      .replace(/^\s*[-*+]\s+/gm, '')
      .replace(/\*\*([^*]+)\*\*/g, '$1')
      .replace(/\*([^*]+)\*/g, '$1'),
  );
}

function boundedDiagnosticHead(value: string, maxChars = DIAGNOSTIC_HEAD_CHARS): string {
  const normalized = normalizeEchoComparisonText(value);
  if (normalized.length <= maxChars) return normalized;
  return `${normalized.slice(0, maxChars)}…`;
}

export function ownedPromptMatches(visibleText: string, expectedMarker: string): boolean {
  return ownedPromptMarkerMatches(visibleText, expectedMarker);
}

function normalizeReplyForStability(text: string): string {
  // Stability and publication use the same original observation; normalization is
  // reserved for explicit comparison-only callers.
  return text;
}

export function hasOwnedUserMessage(messages: readonly PageMessage[], expectedMarker: string): boolean {
  return messages.some((message) => message.role === 'user' && ownedPromptMatches(message.text, expectedMarker));
}

export function replyStabilityFingerprint(text: string): string {
  return normalizeReplyForStability(text);
}

export function replyStabilityMatches(currentReply: string, previousReply: string): boolean {
  if (!previousReply) return false;
  const current = replyStabilityFingerprint(currentReply);
  const previous = replyStabilityFingerprint(previousReply);
  return current.length > 0 && current === previous;
}

function selectedOwnedReplyText(input: {
  readonly messages: readonly PageMessage[];
  readonly snapshot: AtomicTranscriptSnapshot;
  readonly baselineSnapshot?: AtomicTranscriptSnapshot;
  readonly baselineCount: number;
  readonly marker: string;
  readonly ownedCarrierKey?: string;
}): string {
  if (hasOwnedUserMessage(input.messages, input.marker)) {
    const selected = resolveOwnedReplyWindow(input.messages, input.baselineCount, input.marker);
    return selected.lastOwnedAssistantMessageIndex === null
      ? ''
      : input.messages[selected.lastOwnedAssistantMessageIndex]?.text ?? '';
  }
  if (input.ownedCarrierKey) {
    const candidate = keyedHarvestCandidate(
      input.snapshot,
      input.baselineSnapshot,
      input.ownedCarrierKey,
    );
    if (candidate.state !== 'ready') return '';
    const assistant = input.snapshot.carriers.filter((carrier) => (
      carrier.role === 'assistant' && carrier.key === candidate.assistantKey
    ));
    return assistant.length === 1 ? assistant[0]!.text : '';
  }
  const users = input.messages.filter((message) => message.role === 'user');
  const assistants = input.messages.filter((message) => message.role === 'assistant');
  return users.length === 0 && assistants.length === 1 ? assistants[0]!.text : '';
}

function selectedOwnedReplyIdentity(input: {
  readonly messages: readonly PageMessage[];
  readonly snapshot: AtomicTranscriptSnapshot;
  readonly baselineSnapshot?: AtomicTranscriptSnapshot;
  readonly baselineCount: number;
  readonly marker: string;
  readonly ownedCarrierKey?: string;
}): string {
  if (hasOwnedUserMessage(input.messages, input.marker)) {
    const selected = resolveOwnedReplyWindow(input.messages, input.baselineCount, input.marker);
    const selectedIndex = selected.lastOwnedAssistantMessageIndex;
    if (selectedIndex === null) return '';
    const carrier = input.snapshot.carriers[selectedIndex];
    if (!carrier || carrier.role !== 'assistant') return '';
    if (!carrier.key) return 'unkeyed';
    const occurrences = input.snapshot.carriers.filter((candidate) => candidate.role === 'assistant' && candidate.key === carrier.key).length;
    return occurrences === 1 ? `key:${carrier.key}` : 'ambiguous';
  }
  if (input.ownedCarrierKey) {
    const candidate = keyedHarvestCandidate(input.snapshot, input.baselineSnapshot, input.ownedCarrierKey);
    if (candidate.state !== 'ready') return '';
    const matches = input.snapshot.carriers.filter((carrier) => carrier.role === 'assistant' && carrier.key === candidate.assistantKey);
    return matches.length === 1 ? `key:${candidate.assistantKey}` : 'ambiguous';
  }
  const assistants = input.snapshot.carriers.filter((carrier) => carrier.role === 'assistant');
  return assistants.length === 1 ? (assistants[0]!.key ? `key:${assistants[0]!.key}` : 'unkeyed') : '';
}

function selectedOwnedReplyCarrier(input: {
  readonly messages: readonly PageMessage[];
  readonly snapshot: AtomicTranscriptSnapshot;
  readonly baselineSnapshot?: AtomicTranscriptSnapshot;
  readonly baselineCount: number;
  readonly marker: string;
  readonly ownedCarrierKey?: string;
}): AtomicTranscriptCarrier | undefined {
  if (hasOwnedUserMessage(input.messages, input.marker)) {
    const index = resolveOwnedReplyWindow(input.messages, input.baselineCount, input.marker).lastOwnedAssistantMessageIndex;
    return index === null ? undefined : input.snapshot.carriers[index];
  }
  if (input.ownedCarrierKey) {
    const candidate = keyedHarvestCandidate(input.snapshot, input.baselineSnapshot, input.ownedCarrierKey);
    if (candidate.state !== 'ready') return undefined;
    const matches = input.snapshot.carriers.filter((carrier) => carrier.role === 'assistant' && carrier.key === candidate.assistantKey);
    return matches.length === 1 ? matches[0] : undefined;
  }
  const assistants = input.snapshot.carriers.filter((carrier) => carrier.role === 'assistant');
  return input.messages.every((message) => message.role !== 'user') && assistants.length === 1 ? assistants[0] : undefined;
}

function lastAssistantVisibleText(
  messages: readonly PageMessage[],
  baselineCount: number,
): string {
  const novel = messages.slice(Math.max(0, baselineCount));
  const assistants = novel.filter((message) => message.role === 'assistant');
  return normalizeVisibleText(assistants.at(-1)?.text ?? '');
}

function classifyObservationLoopState(
  decision: PageObservationDecision,
  stableReads: number,
): string {
  if (decision.state === 'uncertain') return 'uncertain';
  if (decision.state === 'ready') return stableReads >= 2 ? 'ready_stable' : 'ready_unstable';
  return decision.state;
}

export function buildObservationExhaustedDiagnostics(
  decision: PageObservationDecision,
  stableReads: number,
  pollCount: number,
  messages: readonly PageMessage[],
  baselineCount: number,
  softDeadlineElapsed: boolean,
): ObservationExhaustedDiagnostics {
  return {
    observation_state: classifyObservationLoopState(decision, stableReads),
    stable_reads: stableReads,
    last_assistant_head: boundedDiagnosticHead(lastAssistantVisibleText(messages, baselineCount)),
    poll_count: pollCount,
    soft_deadline_elapsed: softDeadlineElapsed,
  };
}

function replyContentHashHead(text: string): string {
  if (!text) return '';
  return createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 16);
}

export function buildObservationHeartbeat(
  decision: PageObservationDecision,
  stableReads: number,
  pollCount: number,
  completionReadySeen: boolean,
  lastReply: string,
  phase: BrowserTurnLivenessPhase = 'post_send_observation',
): ObservationHeartbeat {
  return {
    schema: 'observation-heartbeat/v1',
    phase,
    poll_count: pollCount,
    observation_state: classifyObservationLoopState(decision, stableReads),
    stable_reads: stableReads,
    completion_ready: completionReadySeen,
    last_reply_length: lastReply.length,
    last_reply_sha256_head: replyContentHashHead(lastReply),
  };
}

function maybeReturnObservationUncertain(
  now: number,
  hardExhaustionDeadline: number,
  sendCount: number,
  uncertainCause: string,
  ownedPromptEverSeen: boolean,
  observedUserHeads: readonly string[] | undefined,
  page: any,
  browser: any,
  invocationId: string,
  profileKey: string,
  sendCountForDiagnostics: number,
  pollCount: number,
  navigation: StateLightNavigationCounter,
  incidents: BrowserIncident[],
  journalWriteFailed: boolean,
  incident: (eventClass: string, symptom: string, action?: string) => void,
): TurnRunOutcome | null {
  if (sendCount < 1 || now < hardExhaustionDeadline) return null;
  if (ownedPromptEverSeen && uncertainCause.length === 0) return null;
  const diagnostics: ObservationUncertaintyDiagnostics = {
    cause: uncertainCause || 'owned_prompt_not_observed',
    send_count: sendCountForDiagnostics,
    owned_prompt_seen: ownedPromptEverSeen,
    ...(observedUserHeads && observedUserHeads.length > 0 ? { observed_user_heads: observedUserHeads } : {}),
  };
  const symptom = diagnostics.cause;
  const terminalState: TurnState = symptom === 'foreign_user_after_owned_send'
    || symptom === 'owned_prompt_not_observed'
    ? 'no_reply'
    : 'observation_uncertain';
  const ok = recordIncident(
    incidents,
    {
      eventClass: symptom === 'foreign_user_after_owned_send'
        || symptom === 'owned_prompt_not_observed'
        ? 'observation_exhausted'
        : 'post_send_observation_error',
      symptom,
      action: 'retain_owned_page_no_resend',
      uncertaintyDiagnostics: diagnostics,
    },
    invocationId,
    navigation.snapshot(),
  );
  if (!ok) journalWriteFailed = true;
  return {
    page,
    browser,
    result: compactResult(
      terminalState,
      'invocation',
      symptom,
      invocationId,
      profileKey,
      sendCount,
      pollCount,
      navigation,
      incidents,
      {
        ...(pageConversationUrl(page) ? { conversation_id: pageConversationUrl(page) } : {}),
        observation_uncertainty_diagnostics: diagnostics,
      },
      journalWriteFailed,
    ),
  };
}

function maybeReturnObservationExhausted(
  now: number,
  softDeadline: number,
  hardExhaustionDeadline: number,
  sendCount: number,
  decision: PageObservationDecision,
  stableReads: number,
  pollCount: number,
  messages: readonly PageMessage[],
  baselineCount: number,
  page: any,
  browser: any,
  invocationId: string,
  profileKey: string,
  navigation: StateLightNavigationCounter,
  incidents: BrowserIncident[],
  journalWriteFailed: boolean,
  incident: (eventClass: string, symptom: string, action?: string) => void,
  expectedMarker: string,
  ownedPromptEverSeen: boolean,
  ownedCarrierKey?: string,
): TurnRunOutcome | null {
  if (sendCount < 1) return null;
  const softDeadlineElapsed = now >= softDeadline;
  const diagnostics = buildObservationExhaustedDiagnostics(
    decision,
    stableReads,
    pollCount,
    messages,
    baselineCount,
    softDeadlineElapsed,
  );
  if (now >= hardExhaustionDeadline) {
    const markerCurrentlyVisible = expectedMarker.length > 0
      && messages.some((message) => message.role === 'user' && ownedPromptMatches(message.text, expectedMarker));
    const postBaselineUsers = messages
      .slice(Math.min(baselineCount, messages.length))
      .filter((message) => message.role === 'user').length;
    if (!markerCurrentlyVisible && !ownedCarrierKey) {
      const cause = ownedPromptEverSeen || postBaselineUsers === 1
        ? 'owned_carrier_unproven'
        : postBaselineUsers > 1
          ? 'owned_reply_boundary_unproven'
          : 'owned_prompt_not_observed';
      const state: TurnState = cause === 'owned_prompt_not_observed'
        ? 'no_reply'
        : 'observation_uncertain';
      incident(
        cause === 'owned_prompt_not_observed' ? 'observation_exhausted' : 'post_send_observation_error',
        cause,
        'retain_owned_page_no_resend',
      );
      return {
        page,
        browser,
        cleanupAction: 'preserve',
        result: compactResult(
          state,
          'invocation',
          cause,
          invocationId,
          profileKey,
          sendCount,
          pollCount,
          navigation,
          incidents,
          {
            ...(pageConversationUrl(page) ? { conversation_id: pageConversationUrl(page) } : {}),
            observation_exhausted_diagnostics: diagnostics,
          },
          journalWriteFailed,
        ),
      };
    }
    incident('observation_exhausted', 'observation_exhausted_no_resend', 'retain_owned_page_no_resend');
    return {
      page,
      browser,
      cleanupAction: 'preserve',
      result: compactResult(
        'no_reply',
        'invocation',
        'observation_exhausted_no_resend',
        invocationId,
        profileKey,
        sendCount,
        pollCount,
        navigation,
        incidents,
        {
          ...(pageConversationUrl(page) ? { conversation_id: pageConversationUrl(page) } : {}),
          observation_exhausted_diagnostics: diagnostics,
        },
        journalWriteFailed,
      ),
    };
  }
  return null;
}

function returnOwnerFenceLostAfterSend(
  page: any,
  browser: any,
  invocationId: string,
  profileKey: string,
  sendCount: number,
  pollCount: number,
  navigation: StateLightNavigationCounter,
  incidents: BrowserIncident[],
  journalWriteFailed: boolean,
  incident: (eventClass: string, symptom: string, action?: string) => void,
): TurnRunOutcome {
  incident('ownership_fence_lost', 'state_light_owner_fence_lost_after_send', 'retain_owned_page_no_resend');
  return {
    page,
    browser,
    ownershipForfeited: true,
    result: compactResult(
      'driver_error',
      'invocation',
      'state_light_owner_fence_lost_after_send',
      invocationId,
      profileKey,
      sendCount,
      pollCount,
      navigation,
      incidents,
      { ...(pageConversationUrl(page) ? { conversation_id: pageConversationUrl(page) } : {}) },
      journalWriteFailed,
    ),
  };
}

function freshClaimOwnerFenceValid(
  profileKey: string,
  conversationUrl: string | undefined,
  invocationId: string,
  acceptedTimeoutMs: number,
): boolean {
  if (!conversationUrl) return true;
  return verifyStateLightFreshClaimOwnerFence(
    profileKey,
    conversationUrl,
    invocationId,
    acceptedTimeoutMs,
  ) === 'valid';
}

function errnoCode(error: unknown): string | undefined {
  return error instanceof Error && 'code' in error
    ? String((error as NodeJS.ErrnoException).code ?? '') || undefined
    : undefined;
}

function bestEffortUnlink(path: string): void {
  try {
    unlinkSync(path);
  } catch {
    // A temp cleanup miss is not completion authority once the final path is safe.
  }
}

export function publishStateLightReply(
  outputPath: string,
  invocationId: string,
  reply: string,
  hooks: StateLightPublicationHooks = {},
): StateLightPublicationResult {
  const finalPath = resolve(outputPath);
  const parent = dirname(finalPath);
  // Invocation ids are exact caller identity data and may contain path-sensitive
  // bytes. Staging uniqueness is intentionally identity-inert.
  void invocationId;
  const tempPath = join(parent, `.${basename(finalPath)}.${randomUUID()}.tmp`);
  let fd = -1;

  try {
    fd = openSync(tempPath, 'wx', 0o600);
    writeFileSync(fd, reply, 'utf8');
    fsyncSync(fd);
    closeSync(fd);
    fd = -1;

    // Atomic hard-link creation is the no-clobber commit boundary: it fails when
    // the caller-selected final path already exists and needs no legacy durable
    // publication record, witness, or recovery state.
    hooks.beforeFinalLink?.();
    linkSync(tempPath, finalPath);
    hooks.afterFinalLink?.();

    const outputBytes = Buffer.byteLength(reply, 'utf8');
    const outputSha256 = createHash('sha256').update(reply, 'utf8').digest('hex');
    bestEffortUnlink(tempPath);
    return {
      state: 'committed_ok',
      output_bytes: outputBytes,
      output_sha256: outputSha256,
    };
  } catch (error) {
    if (fd >= 0) {
      try { closeSync(fd); } catch { /* best effort */ }
    }
    bestEffortUnlink(tempPath);
    if (errnoCode(error) === 'EEXIST') {
      return { state: 'conflict', cause: 'output_exists' };
    }
    const detail = errnoCode(error) ?? (error instanceof Error ? error.message : String(error));
    return { state: 'error', cause: `output_write_failed:${detail}` };
  }
}

export const __testPublishStateLightReply = publishStateLightReply;

export function resolveOwnedReplyWindow(
  messages: readonly PageMessage[],
  baselineCount: number,
  expectedMarker: string,
): {
  readonly replyWindow: readonly PageMessage[];
  readonly uncertainCause?: string;
  readonly observedUserHeads?: readonly string[];
  readonly lastOwnedAssistantMessageIndex: number | null;
} {
  void baselineCount;
  const users = messages
    .map((message, index) => ({ message, index }))
    .filter(({ message }) => message.role === 'user');

  if (users.length === 0) {
    return { replyWindow: [], lastOwnedAssistantMessageIndex: null };
  }

  const ownedUsers = users.filter(({ message }) => ownedPromptMatches(message.text, expectedMarker));
  if (ownedUsers.length === 0) {
    return { replyWindow: [], lastOwnedAssistantMessageIndex: null };
  }
  const cardinality = recoveryMarkerCardinality(messages, expectedMarker);
  if (
    cardinality.matchingUserCarrierCount !== 1
    || cardinality.exactMarkerTokenCount !== 1
  ) {
    return { replyWindow: [], uncertainCause: 'owned_prompt_marker_ambiguous', lastOwnedAssistantMessageIndex: null };
  }

  const lastOwned = ownedUsers[0]!;
  const afterOwned = messages.slice(lastOwned.index + 1);

  let replyWindow = afterOwned;
  let uncertainCause: string | undefined;
  let observedUserHeads: string[] | undefined;

  const firstForeignUser = afterOwned.find(
    (message) => message.role === 'user' && !ownedPromptMatches(message.text, expectedMarker),
  );
  if (firstForeignUser) {
    const foreignIndex = afterOwned.indexOf(firstForeignUser);
    replyWindow = afterOwned.slice(0, foreignIndex);
    uncertainCause = 'foreign_user_after_owned_send';
    observedUserHeads = [boundedDiagnosticHead(firstForeignUser.text)];
  }

  let lastOwnedAssistantMessageIndex: number | null = null;
  for (let index = replyWindow.length - 1; index >= 0; index--) {
    if (replyWindow[index]!.role === 'assistant') {
      lastOwnedAssistantMessageIndex = lastOwned.index + 1 + index;
      break;
    }
  }

  return {
    replyWindow,
    ...(uncertainCause ? { uncertainCause } : {}),
    ...(observedUserHeads ? { observedUserHeads } : {}),
    lastOwnedAssistantMessageIndex,
  };
}

/**
 * #2873: post-send causes that only say a proof or the clock ran out. None of
 * them negates a completed reply already observed after the owned marker.
 * The one list; the flow-manager projection imports it.
 */
/** #2873: the conversation the latched-reply ownership guard verified. */
interface ObservedCompletionOwnership {
  readonly conversationId: string | undefined;
}

export const POST_SEND_PROOF_VETO_CAUSES: ReadonlySet<string> = new Set([
  'fresh_conversation_owner_unproven',
  'transcript_continuity_unproven',
  'owned_reply_boundary_unproven',
  'owned_carrier_unproven',
  'owned_prompt_not_observed',
  'observation_exhausted_no_resend',
  'post_send_absolute_deadline_elapsed',
]);

// #2942: only the named observation-settlement paths select a new operation.
export function isObservationRecoveryCause(cause: string | undefined): boolean {
  return cause !== undefined && [
    'fresh_conversation_owner_unproven',
    'fresh_send_fetch_failed',
    'owned_conversation_recovery_census_failed',
    'owned_carrier_unproven',
    'transcript_continuity_unproven',
    'post_send_absolute_deadline_elapsed',
  ].includes(cause);
}

export function originalInvocationHarvestArgv(
  cdp: string, profile: string, invocationId: string, output: string,
): string[] {
  return ['npm', 'run', '--silent', 'browser-gpt-page-probe', '--', 'harvest',
    '--cdp', cdp, '--profile', profile, '--invocation-id', invocationId, '--output', output];
}

/** Render only the locally constructed argv, never producer-supplied shell syntax. */
export function renderObservationHarvest(argv: readonly string[]): string {
  return argv.map((part) => /^[A-Za-z0-9_./:@=-]+$/u.test(part)
    ? part : "'" + part.replaceAll("'", "'\\''") + "'").join(' ');
}

export function freshObservationRecoveryAction(target: BoundGithubTarget | undefined): string {
  return target
    ? 'fresh-execution-invocation: existing stage owner prepares one fresh new-chat turn for '
      + target.repo + '#' + target.number + ' (' + target.kind + ') from the live GitHub baseline; '
      + 'adopt already-published work, preserve competing-author exclusions and the original Page; do not replay old input.'
    : 'Return the decisive payload to its existing caller; no owned recoverable conversation or live GitHub target is available.';
}

export function isPostSendProofVeto(state: string, cause: string | undefined): boolean {
  return (state === 'observation_uncertain' || state === 'no_reply')
    && cause !== undefined
    && POST_SEND_PROOF_VETO_CAUSES.has(cause);
}

export function classifyPageObservation(
  messages: readonly PageMessage[],
  baselineCount: number,
  expectedMarker: string,
  inProgress: boolean,
): PageObservationDecision {
  const users = messages.filter((message) => message.role === 'user');
  if (users.length === 0) return { state: 'waiting' };
  if (!hasOwnedUserMessage(messages, expectedMarker)) return { state: 'waiting' };

  const { replyWindow, uncertainCause, observedUserHeads } = resolveOwnedReplyWindow(
    messages,
    baselineCount,
    expectedMarker,
  );
  // #2873: several assistant entries after the owned marker (re-rendered or
  // split turns) do not negate a finished reply; the last one is the answer.
  const assistants = replyWindow.filter((message) => message.role === 'assistant');

  if (uncertainCause) {
    if (inProgress || assistants.length === 0) {
      return {
        state: 'uncertain',
        cause: uncertainCause,
        ...(observedUserHeads ? { observedUserHeads } : {}),
      };
    }
    const finalReply = assistants.at(-1)?.text ?? '';
    if (normalizeVisibleText(finalReply)) return { state: 'ready', reply: finalReply };
    return {
      state: 'uncertain',
      cause: uncertainCause,
      ...(observedUserHeads ? { observedUserHeads } : {}),
    };
  }

  if (!inProgress && assistants.length > 0) {
    const finalReply = assistants.at(-1)?.text ?? '';
    if (normalizeVisibleText(finalReply)) return { state: 'ready', reply: finalReply };
  }

  return { state: 'waiting' };
}

function definitelyMalformedChatTarget(raw: string): boolean {
  try {
    const parsed = new URL(raw);
    if ((parsed.origin !== 'https://chatgpt.com' && parsed.origin !== 'https://chat.openai.com')
      || parsed.username || parsed.password) return true;
    // A plausible identifier can be absent or temporarily unhydrated; that is
    // not evidence that the conversation does not exist.
    return conversationUuidFromUrl(raw) === undefined
      || !/^\/(?:c\/[^/]+|g\/g-p-[^/]+\/c\/[^/]+)\/?$/iu.test(parsed.pathname);
  } catch {
    return true;
  }
}

function browserConfig(args: ParsedTurnArgs): BrowserConfig & { pollMs: number } {
  const cdp = requireOption(args, 'cdp');
  const profile = requireOption(args, 'profile');
  const newChat = hasFlag(args, 'new-chat');
  const chatUrl = stringOption(args, 'chat-url');
  const projectUrl = stringOption(args, 'project-url');
  if (newChat === Boolean(chatUrl)) throw new Error('argument_mode_invalid');
  if (newChat && !projectUrl) throw new Error('argument_required:project-url');
  const timeoutMs = stringOption(args, 'timeout-ms')
    ? parseInteger(requireOption(args, 'timeout-ms'), 1)
    : DEFAULT_TIMEOUT_MS;
  const pollMs = stringOption(args, 'poll-ms')
    ? parseInteger(requireOption(args, 'poll-ms'), 1)
    : DEFAULT_POLL_MS;
  return {
    cdp,
    profile,
    newChat,
    timeoutMs,
    pollMs,
    ...(chatUrl ? { chatUrl } : {}),
    ...(projectUrl ? { projectUrl } : {}),
  };
}

export function compactResult(
  state: TurnState,
  scope: FailureScope,
  cause: string,
  invocationId: string,
  profileKey: string,
  sendCount: number,
  pollCount: number,
  navigation: StateLightNavigationCounter,
  incidents: readonly BrowserIncident[],
  extra: Partial<TurnResultV1> = {},
  journalWriteFailed = false,
): Omit<CompactTurnResult, 'cleanup'> {
  return {
    schema: 'turn-result/v1',
    state,
    scope,
    cause,
    invocation_id: invocationId,
    configured_profile_key: profileKey,
    send_count: sendCount,
    poll_count: pollCount,
    goto_count: navigation.snapshotGoto(),
    new_chat_click_count: navigation.snapshotNewChatClick(),
    navigation_count: navigation.snapshot(),
    incidents: incidents.map((incident) => incident.eventClass),
    ...(journalWriteFailed ? { journal_write_failed: true } : {}),
    ...extra,
  };
}

export function compactInputInvalidRefusal(
  cause: string,
  invocationId: string,
  profileKey: string,
): CompactTurnResult {
  const navigation = new StateLightNavigationCounter();
  const incidents: BrowserIncident[] = [{
    eventClass: 'input_invalid',
    symptom: cause.startsWith('input_invalid:') ? cause.slice('input_invalid:'.length) : cause,
    action: 'return_local_error',
  }];
  const journalWriteFailed = !appendIncident(incidents[0]!, invocationId);
  return {
    ...compactResult(
      'input_invalid',
      'invocation',
      cause,
      invocationId,
      profileKey,
      0,
      0,
      navigation,
      incidents,
      {},
      journalWriteFailed,
    ),
    cleanup: 'skipped',
  };
}

function appendIncident(
  incident: BrowserIncident,
  invocationId: string,
  env: NodeJS.ProcessEnv = process.env,
  navigationCount?: number,
): boolean {
  try {
    const recurrencePath = browserTurnRecurrencePath(env);
    const target = readBrowserTurnProjectIdentity(env, recurrencePath);
    if (!target) mkdirSync(dirname(recurrencePath), { recursive: true });
    const pr = String(env.PACK_REVIEW_PR_NUMBER ?? '').trim();
    const agent = String(env.OPK_AGENT ?? env.PACK_FLOW_MANAGER ?? process.title ?? 'node').trim();
    appendFileSync(recurrencePath, `${JSON.stringify({
      timestamp: new Date().toISOString(),
      ...(target ? { projectId: target.projectId, repository: target.repository } : {}),
      ...(pr ? { pr } : {}),
      surface: 'browser-gpt-helper',
      event_class: incident.eventClass,
      observed_symptom: incident.symptom,
      ...(incident.action ? { action: incident.action } : {}),
      ...(incident.composerMutationDiagnostic ? {
        composer_mutation_diagnostic: incident.composerMutationDiagnostic,
      } : {}),
      ...(incident.uncertaintyDiagnostics ? {
        observation_uncertainty: incident.uncertaintyDiagnostics,
      } : {}),
      ...(incident.retirementDetail ? { retirement_detail: incident.retirementDetail } : {}),
      invocation: invocationId,
      agent_runtime: agent,
    })}\n`, 'utf8');
    return true;
  } catch {
    return false;
  }
}

function recordIncident(
  incidents: BrowserIncident[],
  incident: BrowserIncident,
  invocationId: string,
  navigationCount?: number,
): boolean {
  incidents.push(incident);
  return appendIncident(incident, invocationId, process.env, navigationCount);
}

async function sleep(page: any, ms: number): Promise<void> {
  if (ms <= 0) return;
  if ((page as { __fakeBrowserGptPage?: boolean }).__fakeBrowserGptPage && typeof page.waitForTimeout === 'function') {
    await page.waitForTimeout(ms);
    return;
  }
  await new Promise<void>((resolve) => setTimeout(resolve, ms));
}

export function isPostSendTargetCrash(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return message.includes('Target crashed');
}

/**
 * After a load ChatGPT may take ~20 s or more to resume a still-running reply or to
 * start stream-recovery polling, and then shows Stop until that ends. Watch the
 * resume window; when Stop appears, wait up to two 10-minute rounds for it to go
 * away, and continue as soon as it does instead of finishing the round. The
 * window is skipped when there is nothing to resume: a product-error alert is
 * already shown, or the last turn carries the finished-reply actions.
 */
async function waitForExistingGeneration(
  page: any,
  deadlineMs: number,
): Promise<'idle' | 'settled' | 'busy'> {
  const startedAt = Date.now();
  const resumeWindowMs = await existingTurnHasNothingToResume(page, deadlineMs)
    ? 0
    : EXISTING_GENERATION_RESUME_WINDOW_MS;
  const waitUntil = Math.min(startedAt + EXISTING_GENERATION_WAIT_ROUND_MS * EXISTING_GENERATION_WAIT_ROUNDS, deadlineMs);
  let sawStop = false;
  let idleReads = 0;
  for (let read = 0; ; read += 1) {
    if (read > 0) {
      if (waitUntil - Date.now() <= EXISTING_GENERATION_READ_INTERVAL_MS + MAX_LOCAL_READ_WAIT_MS * 2) {
        return sawStop && idleReads === 0 ? 'busy' : sawStop ? 'settled' : 'idle';
      }
      await sleep(page, EXISTING_GENERATION_READ_INTERVAL_MS);
    }
    if (Date.now() >= deadlineMs) return sawStop && idleReads === 0 ? 'busy' : sawStop ? 'settled' : 'idle';
    if (await locatorCount(page.locator(RENDERED_STOP_BUTTON_SELECTOR), deadlineMs) > 0) {
      sawStop = true;
      idleReads = 0;
      // Observational only (#2772 K5): a visible Stop with a recovery alert is a busy Page that this
      // invocation does not own; never click its Stop, return busy without Send.
      if (await locatorCount(page.locator(CONNECTION_RECOVERY_STATUS_SELECTOR), deadlineMs) > 0) return 'busy';
      continue;
    }
    idleReads += 1;
    if (sawStop && idleReads >= EXISTING_GENERATION_IDLE_READS) return 'settled';
    if (!sawStop && Date.now() - startedAt >= resumeWindowMs) return 'idle';
  }
}

async function existingTurnHasNothingToResume(page: any, deadlineMs: number): Promise<boolean> {
  try {
    if (await locatorCount(page.locator('main [role="alert"]'), deadlineMs) > 0) return true;
    const lastTurn = page.locator(RENDERED_CONVERSATION_TURN_SECTION_SELECTOR).last();
    return await locatorCount(lastTurn.locator(ASSISTANT_TURN_ACTION_SELECTOR), deadlineMs) > 0;
  } catch {
    return false;
  }
}

/**
 * #2854: the wrapper timeout of `locatorCount` races the underlying Playwright/CDP read, which can
 * stay pending. The error keeps that same read's handle so recovery can require its positive
 * settlement; the message stays the incumbent `browser_operation_timeout:locator_count` cause.
 */
export class PendingLocatorCountTimeoutError extends Error {
  #settled = false;
  readonly settlement: Promise<void>;

  constructor(read: Promise<unknown>) {
    super('browser_operation_timeout:locator_count');
    this.settlement = read.then(() => { this.#settled = true; }, () => { this.#settled = true; });
  }

  get settled(): boolean {
    return this.#settled;
  }
}

/** Bounded wait for the same timed-out read to settle; a still-pending read is never quiescent. */
async function pendingLocatorReadSettledBefore(page: any, error: unknown, deadlineMs: number): Promise<boolean> {
  if (!(error instanceof PendingLocatorCountTimeoutError)) return false;
  const waitUntilMs = Math.min(deadlineMs, Date.now() + MAX_LOCAL_READ_WAIT_MS);
  while (!error.settled && Date.now() < waitUntilMs) {
    await Promise.race([error.settlement, sleep(page, Math.min(250, waitUntilMs - Date.now()))]);
  }
  return error.settled && Date.now() < deadlineMs;
}

export type PreSendC4ReloadRefusal =
  | 'cause_not_reloadable' | 'dispatch_possible' | 'locator_read_pending' | 'remedial_navigation_used'
  | 'page_lost' | 'page_not_owned' | 'destination_mismatch' | 'busy_or_unknown' | 'budget_exhausted';

/**
 * #2854: the only pre-Send C4 failure that may earn one same-Page reload is a thrown
 * `locator_count` timeout whose same underlying read has positively settled, with no dispatch
 * boundary entered, the shared remedial-navigation allowance unused, the exact owned Page and
 * conversation intact, an affirmatively idle Page (no Stop, generation or Continue; completed last
 * turn) and time left before the last safe reload.
 * Returned terminals (`baseline_transcript_incomplete`, deadline-emitted
 * `owned_conversation_render_mismatch`) and `Target closed` never earn it.
 */
export function preSendC4ReloadDecision(input: {
  readonly error: unknown;
  readonly readSettled: boolean;
  readonly dispatchBoundaryEntered: boolean;
  readonly remedialNavigationUsed: boolean;
  readonly pageLost: boolean;
  readonly pageIsOriginalOwned: boolean;
  readonly identityMatched: boolean;
  readonly pageIdle: boolean;
  readonly nowMs: number;
  readonly lastSafeReloadMs: number;
}): { readonly reload: true } | { readonly reload: false; readonly refusal: PreSendC4ReloadRefusal } {
  const refuse = (refusal: PreSendC4ReloadRefusal) => ({ reload: false as const, refusal });
  if (!(input.error instanceof PendingLocatorCountTimeoutError)) return refuse('cause_not_reloadable');
  if (input.dispatchBoundaryEntered) return refuse('dispatch_possible');
  if (!input.readSettled) return refuse('locator_read_pending');
  if (input.remedialNavigationUsed) return refuse('remedial_navigation_used');
  if (input.pageLost) return refuse('page_lost');
  if (!input.pageIsOriginalOwned) return refuse('page_not_owned');
  if (!input.identityMatched) return refuse('destination_mismatch');
  if (!input.pageIdle) return refuse('busy_or_unknown');
  if (input.nowMs >= input.lastSafeReloadMs) return refuse('budget_exhausted');
  return { reload: true };
}

async function locatorCount(
  locator: any,
  deadlineMs = Date.now() + MAX_LOCAL_READ_WAIT_MS,
  preserveNetworkChange = false,
  useInvocationDeadline = false,
): Promise<number> {
  const waitMs = useInvocationDeadline ? deadlineMs - Date.now()
    : Math.min(MAX_LOCAL_READ_WAIT_MS, deadlineMs - Date.now());
  if (waitMs <= 0) throw new BrowserOperationTimeoutError('locator_count');
  const timeoutCause = 'browser_operation_timeout:locator_count';
  let read: Promise<unknown> | undefined;
  try {
    read = Promise.resolve(locator.count());
    return Number(await boundedBrowserRead(read, waitMs, timeoutCause));
  } catch (error) {
    if (isPostSendTargetCrash(error)) throw error;
    if (error instanceof Error && error.message === timeoutCause) {
      throw read ? new PendingLocatorCountTimeoutError(read) : error;
    }
    if (preserveNetworkChange && error instanceof Error && /ERR_NETWORK_CHANGED/iu.test(error.message)) throw error;
    return 0;
  }
}

async function locatorText(locator: any, timeoutMs = MAX_LOCAL_READ_WAIT_MS): Promise<string> {
  // innerText is the complete rendered message boundary; textContent is not an
  // ownership input because it can include screen-reader-only prefixes.
  try {
    return String(await locator.innerText({ timeout: timeoutMs }) ?? '');
  } catch (error) {
    if (isPostSendTargetCrash(error)) throw error;
    return '';
  }
}

async function readLocatorAttribute(
  locator: any,
  attribute: string,
  timeouts: readonly number[],
): Promise<string | null> {
  for (const timeoutMs of timeouts) {
    try {
      return String(await locator.getAttribute(attribute, { timeout: timeoutMs }) ?? '');
    } catch (error) {
      if (isPostSendTargetCrash(error)) throw error;
      // Retry with the next shorter budget.
    }
  }
  return null;
}

async function readMessageNodeText(locator: any): Promise<{ text: string; readFailed: boolean }> {
  const timeouts = [
    MESSAGE_NODE_READ_TIMEOUT_MS,
    MESSAGE_NODE_READ_RETRY_TIMEOUT_MS,
  ].slice(0, MESSAGE_NODE_READ_ATTEMPTS);
  for (const timeoutMs of timeouts) {
    const text = await locatorText(locator, timeoutMs);
    if (text) return { text, readFailed: false };
  }
  return { text: '', readFailed: true };
}

async function readPageMessages(
  page: any,
  deadlineMs = Date.now() + MAX_LOCAL_READ_WAIT_MS,
): Promise<PageMessage[]> {
  return (await readPageObservation(page, undefined, undefined, false, deadlineMs)).messages;
}

export async function readPageObservation(
  page: any,
  expectedMarker?: string,
  baselineCount?: number,
  strictTranscriptCount = false,
  deadlineMs = Date.now() + MAX_LOCAL_READ_WAIT_MS,
  historicalBaseline = false,
): Promise<PageObservationResult> {
  const nodes = page.locator(MESSAGE_NODE_SELECTOR);
  const incomplete = (): PageObservationResult => ({
    messages: [],
    ownedWindowCompletionReady: false,
    transcriptIncomplete: true,
    snapshot: { complete: false, carriers: [] },
  });

  let carriers: AtomicTranscriptCarrier[] = [];
  let transcriptIncomplete = false;
  let unreadableOwnedEnd = false;
  let pageTurnEvidence: BrowserGptPageTurnEvidence | undefined;
  const evaluateAll = nodes?.evaluateAll;
  if (typeof evaluateAll === 'function') {
    try {
      // At the hard boundary, consume only an already-settled snapshot. A zero-ms
      // race preserves the deadline while still letting an immediately available
      // DOM snapshot carry the final ownership/completion evidence.
      const snapshotWaitMs = Math.min(
        MAX_LOCAL_READ_WAIT_MS,
        Math.max(0, deadlineMs - Date.now()),
      );
      const observed = await boundedBrowserRead(
        evaluateAll.call(nodes, (allElements: Element[], args: {
          roleAttribute: string;
          userMessageStyle: string;
          unitKeyAttribute: string;
          assistantMessageStyle: string;
          ownedMarker?: string;
          ownedEndLine?: string;
          historicalBaseline: boolean;
          generationSelector: string;
          continuationSelector: string;
          turnSelector: string;
          inProgressSelector: string;
          actionSelector: string;
        }) => {
          const elements = allElements.filter((element) => element.getBoundingClientRect().height > 0);
          const valid = (value: string | null): value is string => Boolean(value && value.length >= 8);
          const canonicalKey = (element: Element): string | undefined => {
            for (const attribute of ['data-chatgpt-selection-message-id', 'data-message-id', 'data-turn-id', 'data-chatgpt-search-message-ids']) {
              const direct = element.getAttribute(attribute);
              if (valid(direct)) return `${attribute}:${direct}`;
              const descendants = Array.from(element.querySelectorAll(`[${attribute}]`));
              const descendant = descendants.find((candidate) => valid(candidate.getAttribute(attribute)));
              const value = descendant?.getAttribute(attribute) ?? null;
              if (valid(value)) return `${attribute}:${value}`;
            }
            return undefined;
          };
          // Canonical notation for visible DOM only, not reconstructed Markdown.
          const serializeAssistant = (message: Element, selected: boolean): { text: string; complete: boolean } => {
            // A live unit also holds a screen-reader heading ("ChatGPT said:"):
            // read the text of its one assistant markdown root when present.
            const wholeRow = () => {
              const roots = message.querySelectorAll(`[${args.roleAttribute}="${args.assistantMessageStyle}"]`);
              return { text: ((roots.length === 1 ? roots[0] : message) as HTMLElement).innerText, complete: true };
            };
            const unsupported = () => selected ? { text: '', complete: false } : wholeRow();
            const virtualizedCode = new Map<Element, string>();
            const codeBodySelector = 'pre, .cm-content';
            // A runnable code block renders as CodeMirror, with no PRE.
            const isCodeMirror = (node: Element): boolean => node.tagName === 'DIV'
              && node.getAttribute('role') === 'textbox'
              && /(?:^|\s)cm-content(?:\s|$)/u.test(node.getAttribute('class') ?? '');
            if (message.querySelectorAll(codeBodySelector).length === 0) return wholeRow();
            const view = message.ownerDocument?.defaultView;
            if (!view || typeof view.getComputedStyle !== 'function') return unsupported();
            const visible = (node: Element): boolean => {
              for (let current: Element | null = node; current; current = current.parentElement) {
                if (current.tagName === 'BUTTON' || current.getAttribute('role') === 'button'
                  || current.getAttribute('aria-hidden') === 'true' || current.hasAttribute('inert')
                  || /(?:^|\s)sr-only(?:\s|$)/u.test(current.getAttribute('class') ?? '')) return false;
                const style = view.getComputedStyle(current);
                if (!style || style.display === 'none' || style.visibility === 'hidden'
                  || style.visibility === 'collapse' || typeof current.getClientRects !== 'function'
                  || (style.display !== 'contents' && current.getClientRects().length === 0)) return false;
                if (current === message) return true;
              }
              return false;
            };
            const semantic: Element[] = [];
            const scan = (node: Element): void => {
              for (const child of Array.from(node.children)) {
                if ((/^(?:P|PRE|UL|OL|LI|BLOCKQUOTE|TABLE|H[1-6])$/u.test(child.tagName) || isCodeMirror(child))
                  && visible(child)) semantic.push(child);
                scan(child);
              }
            };
            scan(message);
            const allCodeBlocks = Array.from(message.querySelectorAll(codeBodySelector));
            if (allCodeBlocks.length === 0 || allCodeBlocks.some((pre) => !visible(pre))
              || semantic.length === 0) return unsupported();
            const within = (child: Element, candidate: Element): boolean => {
              for (let current: Element | null = child; current; current = current.parentElement) {
                if (current === candidate) return true;
                if (current === message) return false;
              }
              return false;
            };
            // Resolve the smallest ancestor of every visible semantic content block.
            // Neither .markdown nor a CSS-module hash grants content-root authority.
            let root: Element | null = semantic[0]?.parentElement ?? null;
            while (root && root !== message && !semantic.every((block) => within(block, root!))) {
              root = root.parentElement;
            }
            // A single code shell needs its parent's header/PRE boundary, but
            // an existing content root with direct prose/PRE siblings must stay put.
            if (root && root !== message && root.tagName === 'DIV'
              && root.parentElement && root.parentElement !== message
              && Array.from(root.children).some((child) => child.tagName === 'PRE')
              && !Array.from(root.children).some((child) => /^(?:P|UL|OL|LI|BLOCKQUOTE|TABLE|H[1-6])$/u.test(child.tagName))) {
              root = root.parentElement;
            }
            // A code-only reply resolves inside one live code block root: lift
            // to its parent so the block's action bar stays inside the root.
            for (let current: Element | null = root; current && current !== message; current = current.parentElement) {
              if (current.getAttribute('data-code-block') === 'true') { root = current.parentElement; break; }
            }
            // If an unrelated status paragraph widens the common ancestor,
            // prefer one contained subtree with direct prose and every code block.
            while (root && root !== message) {
              const candidates = Array.from(root.children).filter((child) =>
                Array.from(child.children).some((item) => item.tagName === 'PRE')
                && Array.from(child.children).some((item) => /^(?:P|UL|OL|LI|BLOCKQUOTE|TABLE|H[1-6])$/u.test(item.tagName))
                && allCodeBlocks.every((pre) => within(pre, child)));
              if (candidates.length !== 1) break;
              root = candidates[0]!;
            }
            if (!root || root === message || allCodeBlocks.some((pre) => !within(pre, root!))) {
              return unsupported();
            }
            const rootChildren = Array.from(root!.children);
            const directPreIndex = rootChildren.findIndex((child) => child.tagName === 'PRE');
            if (root!.tagName === 'BLOCKQUOTE' || (directPreIndex > 0
              && rootChildren.slice(0, directPreIndex).some((child) => child.tagName === 'P')
              && !rootChildren.slice(directPreIndex + 1).some((child) => /^(?:P|UL|OL|LI|BLOCKQUOTE|TABLE|H[1-6])$/u.test(child.tagName)))) {
              // P + PRE with no subsequent semantic block could be an interleaved
              // code shell rather than separate reply prose: refuse ambiguity.
              return unsupported();
            }
            const outsideText = (node: Element): boolean => {
              if (node.tagName === 'BUTTON' || node.getAttribute('role') === 'button'
                || node.getAttribute('aria-hidden') === 'true' || node.hasAttribute('inert')
                || !visible(node)) return false;
              // Visible non-text media outside the inferred answer root cannot be
              // discarded as an empty text leaf: its reply boundary is unproven.
              if (/^(?:IMG|SVG|CANVAS|VIDEO|AUDIO|PICTURE|OBJECT|EMBED|IFRAME|MATH|HR)$/iu.test(node.tagName)) return true;
              const nodes = Array.from(node.childNodes);
              if (nodes.length === 0) return Boolean((node as HTMLElement).innerText?.trim());
              return nodes.some((item) => item.nodeType === 3
                ? Boolean(item.textContent?.trim())
                : item.nodeType === 1 && outsideText(item as Element));
            };
            // Refuse a plausible-looking partial reply when visible prose is outside
            // the derived content container, across either selected-message read site.
            for (let current: Element = root; current !== message;) {
              const parent = current.parentElement;
              if (!parent || Array.from(parent.childNodes).some((sibling) =>
                sibling !== current && (sibling.nodeType === 3
                  ? Boolean(sibling.textContent?.trim())
                  : sibling.nodeType === 1 && outsideText(sibling as Element)),
              )) return unsupported();
              current = parent;
            }
            if (!visible(root)) return unsupported();
            // The captured code surface embeds a non-answer action bar, including
            // display:contents around a button. Ignore ONLY control/SVG-only markup
            // outside the PRE within the same uniquely selected code wrapper.
            const isPureCodeActionBar = (node: Element): boolean => {
              if (node.getAttribute('contenteditable') !== 'false') return false;
              const ownedByCodeWrapper = Array.from(root!.children).some((child) => {
                const pres = [
                  ...(child.tagName === 'PRE' || isCodeMirror(child) ? [child] : []),
                  ...Array.from(child.querySelectorAll(codeBodySelector)),
                ];
                return pres.length === 1 && within(node, child) && !within(node, pres[0]!);
              });
              if (!ownedByCodeWrapper) return false;
              let sawButton = false;
              const controlsOnly = (element: Element): boolean => {
                if (element.tagName === 'BUTTON' || element.getAttribute('role') === 'button') {
                  sawButton = true;
                  return true;
                }
                if (/^SVG$/iu.test(element.tagName)) return true;
                if (element.tagName !== 'DIV' && element.tagName !== 'SPAN') return false;
                return Array.from(element.childNodes).every((item) =>
                  item.nodeType === 3 ? !item.textContent?.trim()
                    : item.nodeType === 1 && controlsOnly(item as Element));
              };
              return controlsOnly(node) && sawButton;
            };
            // Live ChatGPT marks each code block root and its excluded action bar
            // (language label, display:contents tooltip wrappers, controls).
            const isCodeBlockActionBar = (node: Element): boolean =>
              node.getAttribute('contenteditable') === 'false'
              && node.getAttribute('data-markdown-copy') === 'exclude'
              && node.parentElement?.getAttribute('data-code-block') === 'true';
            const contentsDescendant = (node: Element): boolean => Array.from(node.children).some((child) =>
              !isPureCodeActionBar(child) && !isCodeBlockActionBar(child)
                // Live ChatGPT renders bold text as STRONG with display:contents: an inline
                // text wrapper adds no block of its own, so innerText stays the whole answer.
                && ((view.getComputedStyle(child)?.display === 'contents'
                  && !/^(?:STRONG|EM|B|I|U|S|DEL|INS|MARK|SMALL|SUB|SUP|SPAN|A|CODE|KBD|ABBR|CITE|Q)$/u.test(child.tagName))
                  || contentsDescendant(child)));
            if (view.getComputedStyle(root!)?.display === 'contents' || contentsDescendant(root!)) return unsupported();
            // root.children omits direct Text nodes; do not certify a lossy rich reply.
            if (Array.from(root.childNodes).some((node) => node.nodeType === 3 && Boolean(node.textContent?.trim()))) {
              return unsupported();
            }
            const blocks: string[] = [];
            for (const child of Array.from(root.children)) {
              const pres = [
                ...(child.tagName === 'PRE' || isCodeMirror(child) ? [child] : []),
                ...Array.from(child.querySelectorAll(codeBodySelector)),
              ];
              if (!visible(child)) {
                // A display:contents wrapper has no rectangle but may render prose children.
                if (pres.length > 0 || view.getComputedStyle(child)?.display === 'contents') return unsupported();
                continue;
              }
              if (pres.length === 0) {
                // Live ChatGPT renders a markdown rule as an empty divider DIV and
                // wraps each table in a DIV beside a decorative aria-hidden sibling.
                const component = child.tagName === 'DIV' ? child.getAttribute('data-d-component') : null;
                if (component === 'divider') {
                  if ((child as HTMLElement).innerText?.trim() || child.textContent?.trim() || child.children.length !== 0) {
                    return unsupported();
                  }
                  blocks.push('---');
                  continue;
                }
                let prose: Element = child;
                if (component === 'table') {
                  const tables = child.querySelectorAll('table');
                  if (tables.length !== 1 || !visible(tables[0]!)
                    || (child as HTMLElement).innerText?.trim() !== (tables[0] as HTMLElement).innerText?.trim()) {
                    return unsupported();
                  }
                  prose = tables[0]!;
                } else if (component === 'badge') {
                  // A status pill is a text-only DIV; any nested or hidden text fails.
                  if (child.children.length !== 0
                    || (child as HTMLElement).innerText?.trim() !== child.textContent?.trim()) return unsupported();
                } else if (!/^(?:P|UL|OL|LI|BLOCKQUOTE|TABLE|H[1-6])$/u.test(child.tagName)) return unsupported();
                // Whole innerText preserves browser whitespace for prose,
                // headings, tables and lists. Ambiguous nested controls fail.
                if (prose.querySelector('button, [role="button"], [aria-hidden="true"], [inert]')) return unsupported();
                const block = (prose as HTMLElement).innerText;
                if (block) blocks.push(block);
                continue;
              }
              if (pres.length !== 1 || /^(?:P|UL|OL|LI|BLOCKQUOTE|TABLE|H[1-6])$/u.test(child.tagName)) {
                return unsupported();
              }
              const pre = pres[0]!;
              let codeBlockRoot: Element | null = null;
              for (let current: Element | null = pre; current; current = current.parentElement) {
                if (current.getAttribute('data-code-block') === 'true') { codeBlockRoot = current; break; }
                if (current === child) break;
              }
              let codeEl: Element;
              let language: string | undefined;
              if (codeBlockRoot) {
                // Code root is the structural boundary: code text from its one
                // body, language from the single label in its excluded action bar.
                const bars = Array.from(codeBlockRoot.children).filter(isCodeBlockActionBar);
                if (bars.length !== 1 || !visible(pre)) return unsupported();
                if (isCodeMirror(pre)) {
                  // CodeMirror virtualizes long documents: off-screen lines are
                  // .cm-gap placeholders, so a finished long reply would never
                  // serialize from the DOM (defect-log 1456). Read the editor's own
                  // document text read-only; every rendered .cm-line must appear in
                  // it, in order, or the block stays uncertifiable.
                  const lineRows = Array.from(pre.children);
                  const isLine = (line: Element): boolean => line.tagName === 'DIV'
                    && /(?:^|\s)cm-line(?:\s|$)/u.test(line.getAttribute('class') ?? '');
                  const isGap = (line: Element): boolean => line.tagName === 'DIV'
                    && /(?:^|\s)cm-gap(?:\s|$)/u.test(line.getAttribute('class') ?? '')
                    && !line.textContent?.trim() && line.children.length === 0;
                  if (lineRows.some((line) => !isLine(line) && !isGap(line))) return unsupported();
                  codeEl = pre;
                  if (lineRows.some(isGap)) {
                    const contentView = (pre as unknown as { cmView?: { rootView?: { view?: unknown }; view?: unknown } }).cmView;
                    const editor = (contentView?.rootView?.view ?? contentView?.view) as
                      { state?: { doc?: { toString?: () => unknown } }; contentDOM?: unknown } | undefined;
                    const docText = editor?.contentDOM === pre ? editor.state?.doc?.toString?.() : undefined;
                    if (typeof docText !== 'string' || !docText) return unsupported();
                    const docLines = docText.split('\n');
                    let cursor = 0;
                    for (const line of lineRows.filter(isLine)) {
                      const rendered = line.textContent ?? '';
                      while (cursor < docLines.length && docLines[cursor] !== rendered) cursor += 1;
                      if (cursor >= docLines.length) return unsupported();
                      cursor += 1;
                    }
                    virtualizedCode.set(pre, docText);
                  }
                } else {
                  const directCodes = Array.from(pre.children).filter((node) => node.tagName === 'CODE');
                  if (directCodes.length !== 1 || pre.querySelectorAll('code').length !== 1
                    || !visible(directCodes[0]!)) return unsupported();
                  codeEl = directCodes[0]!;
                }
                if (codeEl.querySelector('button, [role="button"], [aria-hidden="true"], [inert]')) return unsupported();
                const barLabels: string[] = [];
                let invalidBar = false;
                const visitBar = (node: Element): void => {
                  for (const item of Array.from(node.childNodes)) {
                    if (item.nodeType === 3) {
                      const label = item.textContent?.trim();
                      if (label) barLabels.push(label);
                    } else if (item.nodeType === 1) {
                      const element = item as Element;
                      if (element.tagName === 'BUTTON' || element.getAttribute('role') === 'button'
                        || /^SVG$/iu.test(element.tagName)) continue;
                      if (element.tagName !== 'DIV' && element.tagName !== 'SPAN') invalidBar = true;
                      else visitBar(element);
                    }
                  }
                };
                visitBar(bars[0]!);
                if (invalidBar || barLabels.length > 1
                  || barLabels.some((label) => !/^[A-Za-z][A-Za-z0-9_+#.-]{0,31}$/u.test(label))) return unsupported();
                language = barLabels[0]?.toLowerCase();
              } else {
                if (isCodeMirror(pre)) return unsupported();
                const directCodes = Array.from(pre.children).filter((node) => node.tagName === 'CODE');
                if (!visible(pre) || directCodes.length !== 1 || pre.querySelectorAll('code').length !== 1) {
                  return unsupported();
                }
                const code = directCodes[0]!;
                  codeEl = code;
                if (!visible(code)) return unsupported();
                // code.innerText includes some aria-hidden/inert/control descendant text.
                if (code.querySelector('button, [role="button"], [aria-hidden="true"], [inert]')) return unsupported();
                // Language comes exclusively from unique visible non-control
                // text outside CODE in this one header-and-pre wrapper.
                const headerSiblings = pre.parentElement === child
                  ? Array.from(child.children).filter((candidate) => candidate !== pre
                    && candidate.tagName !== 'BUTTON' && candidate.getAttribute('role') !== 'button'
                    && visible(candidate))
                  : [];
                const header = headerSiblings.length === 1
                  && Array.from(child.children).indexOf(headerSiblings[0]!) < Array.from(child.children).indexOf(pre)
                  && (headerSiblings[0]!.tagName === 'HEADER'
                    || (headerSiblings[0]!.tagName === 'DIV'
                      && (/(?:^|\s)header(?:\s|$)/u.test(headerSiblings[0]!.getAttribute('class') ?? '')
                        || Boolean(headerSiblings[0]!.querySelector('button, [role="button"]')))))
                  ? headerSiblings[0]! : null;
                const labels: string[] = [];
                let invalidLabel = false;
                let sawPre = false;
                const visitLabel = (node: Element): void => {
                  if (node === code) return;
                  // Prose is not a language label: allow only inline header labels
                  // outside PRE, or visible language text within this same PRE.
                  if (node !== child && node !== pre && !/^(?:SPAN|LABEL|DIV|HEADER)$/u.test(node.tagName)) {
                    invalidLabel = true;
                    return;
                  }
                  if (node === pre) sawPre = true;
                  const children = Array.from(node.childNodes);
                  if (children.length === 0 && node !== child) {
                    const leaf = (node as HTMLElement).innerText?.trim();
                    if (leaf) {
                      if (node === pre || node.parentElement === pre || (header !== null
                        && (node === header || node.parentElement === header))) labels.push(leaf);
                      else invalidLabel = true;
                    }
                    return;
                  }
                  for (const item of children) {
                    if (item.nodeType === 3) {
                      const label = item.textContent?.trim();
                      if (label) {
                        if (node === pre || node.parentElement === pre || (header !== null
                          && (node === header || node.parentElement === header))) labels.push(label);
                        else invalidLabel = true;
                      }
                    } else if (item.nodeType === 1) {
                      const element = item as Element;
                      if (element === code || isPureCodeActionBar(element) || element.tagName === 'BUTTON'
                        || element.getAttribute('role') === 'button'
                        || element.getAttribute('aria-hidden') === 'true'
                        || element.hasAttribute('inert') || !visible(element)) continue;
                      if (node === child && child !== pre && sawPre && element !== pre) {
                        invalidLabel = true;
                        continue;
                      }
                      visitLabel(element);
                    }
                  }
                };
                visitLabel(child);
                if (invalidLabel) return unsupported();
                if (labels.length > 1 || labels.some((label) => !/^[A-Za-z][A-Za-z0-9_+#.-]{0,31}$/u.test(label))) {
                  return unsupported();
                }

                language = labels[0];
              }
              // The code block widget carries its exact text in data-chatgpt-copy-code on a
              // wrapper of the code body; highlighted-span innerText is the fallback.
              let copiedCode = '';
              for (let current: Element | null = pre; current; current = current.parentElement) {
                const attribute = current.getAttribute('data-chatgpt-copy-code');
                if (attribute) { copiedCode = attribute; break; }
                if (current === child) break;
              }
              const codeText = virtualizedCode.get(codeEl) ?? (copiedCode || (codeEl as HTMLElement).innerText);
              if (typeof codeText !== 'string') return unsupported();
              const backtickRuns = codeText.match(/\x60+/gu) ?? [];
              const fence = String.fromCharCode(96).repeat(Math.max(3, ...backtickRuns.map((run) => run.length + 1)));
              blocks.push(fence + (language ?? '') + '\n' + codeText
                + (codeText.endsWith('\n') ? '' : '\n') + fence);
            }
            return blocks.length > 0 ? { text: blocks.join('\n\n'), complete: true } : unsupported();
          };
          // A final historical assistant is not the current response while
          // taking a pre-Send baseline. After Send the marker, not the last
          // page-wide assistant, bounds the owned turn against later users.
          const isUser = (node: Element): boolean =>
            node.querySelector(`[${args.roleAttribute}]`)?.getAttribute(args.roleAttribute) === args.userMessageStyle
            || (node.getAttribute(args.unitKeyAttribute) ?? '').endsWith(':user');
          const ownedUserIndices = args.ownedMarker
            ? elements.flatMap((node, index) => {
              if (!isUser(node)) return [];
              const rendered = (node as HTMLElement).innerText;
              const head = typeof rendered === 'string'
                ? rendered.match(/^[\p{White_Space}\uFEFF\u200B]*([^\p{White_Space}\uFEFF\u200B]+)/u)?.[1]
                : undefined;
              return head === args.ownedMarker ? [index] : [];
            })
            : [];
          const ownedUserIndex = ownedUserIndices.length === 1 ? ownedUserIndices[0]! : -1;
          const nextUserIndex = ownedUserIndex < 0 ? -1
            : elements.findIndex((node, index) => index > ownedUserIndex && isUser(node));
          const rows: Array<{ role: string; text: string; key?: string; domIndex: number; complete: boolean; completionReady: boolean; continuationVisible: boolean; unreadableOwnedEnd?: boolean }> = [];
          let observedAssistantNodes = 0;
          let observedMessageNodes = 0;
          for (let domIndex = 0; domIndex < elements.length; domIndex++) {
            const element = elements[domIndex]!;
            try {
              const rawStyle = element.querySelector(`[${args.roleAttribute}]`)?.getAttribute(args.roleAttribute);
              const style = rawStyle === args.userMessageStyle || rawStyle === args.assistantMessageStyle
                ? rawStyle
                : (element.getAttribute?.(args.unitKeyAttribute) ?? '').endsWith(':user') ? args.userMessageStyle : undefined;
              const role = style === args.userMessageStyle ? 'user' : style === args.assistantMessageStyle ? 'assistant' : '';
              if (role === 'user' || role === 'assistant') {
                observedMessageNodes += 1;
                if (role === 'assistant') observedAssistantNodes += 1;
              }
              let text = (element as HTMLElement).innerText;
              let rowComplete = true;
              let unreadableOwnedEnd = false;
              if (role === 'assistant') {
                const hasLaterAssistant = elements.slice(domIndex + 1).some((later) =>
                  later.querySelector(`[${args.roleAttribute}]`)?.getAttribute(args.roleAttribute)
                    === args.assistantMessageStyle);
                const selected = !args.historicalBaseline && (ownedUserIndex >= 0
                  ? domIndex > ownedUserIndex && (nextUserIndex < 0 || domIndex < nextUserIndex)
                  : !hasLaterAssistant);
                const serialized = serializeAssistant(element, selected);
                text = serialized.text;
                rowComplete = serialized.complete;
                // An unreadable reply that still shows the pack-owned end line is finished
                // (the owned prompt landed): the host ends it instead of polling on.
                if (!rowComplete && args.ownedEndLine) {
                  const rendered = (element as HTMLElement).innerText;
                  unreadableOwnedEnd = typeof rendered === 'string'
                    && rendered.split(/\r?\n/u).some((line) => line.trim() === args.ownedEndLine);
                }
              }
              let completionReady = false;
              let continuationVisible = false;
              try {
                const turn = element.closest(args.turnSelector) ?? element;
                const visibleContinueButton = typeof turn.querySelectorAll === 'function'
                  && Array.from(turn.querySelectorAll('button')).some((button) => {
                    const name = (button.getAttribute('aria-label') || button.innerText || button.textContent || '').trim();
                    const style = typeof window === 'undefined'
                      ? { display: 'block', visibility: 'visible' }
                      : window.getComputedStyle(button);
                  const rect = button.getBoundingClientRect();
                  return /continue\s+generating/i.test(name)
                    && rect.height > 0
                    && style.display !== 'none'
                    && style.visibility !== 'hidden'
                    && !button.hasAttribute('disabled')
                    && button.getAttribute('aria-disabled') !== 'true';
                  });
                continuationVisible = Boolean(turn.querySelector(args.continuationSelector)) || visibleContinueButton;
                completionReady = !continuationVisible
                  && !turn.querySelector(args.inProgressSelector)
                  && Boolean(turn.querySelector(args.actionSelector));
              } catch {
                completionReady = false;
              }
              rows.push({
                role, text, key: canonicalKey(element), domIndex, complete: rowComplete, completionReady, continuationVisible,
                ...(unreadableOwnedEnd ? { unreadableOwnedEnd } : {}),
              });
            } catch {
              rows.push({ role: '', text: '', domIndex, complete: false, completionReady: false, continuationVisible: false });
            }
          }
          let generationInProgress: boolean | 'unknown' = 'unknown';
          try {
            generationInProgress = Array.from(document.querySelectorAll(args.generationSelector))
              .some((node) => node.getBoundingClientRect().height > 0);
          } catch {
            generationInProgress = 'unknown';
          }
          let continueGeneratingVisible = false;
          try {
            continueGeneratingVisible = Array.from(document.querySelectorAll(args.continuationSelector))
              .some((node) => node.getBoundingClientRect().height > 0);
          } catch {
            generationInProgress = 'unknown';
          }
          return {
            rows,
            pageTurnEvidence: observedMessageNodes > 0
              ? { generationInProgress, observedAssistantNodes, continueGeneratingVisible }
              : undefined,
          };
        }, {
          roleAttribute: MESSAGE_AUTHOR_ROLE_ATTR,
          userMessageStyle: USER_MESSAGE_STYLE,
          unitKeyAttribute: MESSAGE_UNIT_KEY_ATTR,
          assistantMessageStyle: ASSISTANT_MESSAGE_STYLE,
          ownedMarker: expectedMarker,
          ...(expectedMarker && isOwnedPromptMarker(expectedMarker) ? { ownedEndLine: ownedPromptEndLine(expectedMarker) } : {}),
          historicalBaseline,
          generationSelector: BROWSER_GPT_PAGE_TURN_GENERATION_SELECTOR,
          continuationSelector: CONTINUE_GENERATING_SELECTOR,
          turnSelector: CONVERSATION_TURN_SECTION_SELECTOR,
          inProgressSelector: ASSISTANT_TURN_IN_PROGRESS_SELECTOR,
          actionSelector: ASSISTANT_TURN_ACTION_SELECTOR,
        }),
        snapshotWaitMs,
        'atomic_transcript_snapshot_timeout',
      ) as {
        rows: Array<{ role: string; text: string; key?: string; domIndex: number; complete: boolean; completionReady: boolean; continuationVisible: boolean; unreadableOwnedEnd?: boolean }>;
        pageTurnEvidence?: BrowserGptPageTurnEvidence;
      };
      pageTurnEvidence = observed.pageTurnEvidence;
      for (const row of observed.rows) {
        if (!row.complete || (row.role !== 'user' && row.role !== 'assistant') || typeof row.text !== 'string') {
          transcriptIncomplete = true;
          if (row.role === 'assistant' && row.unreadableOwnedEnd === true) unreadableOwnedEnd = true;
          continue;
        }
        const role = row.role as PageMessage['role'];
        const text = row.text;
        carriers.push({
          role,
          text,
          ...(validCarrierKey(row.key) ? { key: row.key } : {}),
          fingerprint: transcriptFingerprint(role, text),
          domIndex: row.domIndex,
          completionReady: row.completionReady,
          continuationVisible: row.continuationVisible,
        });
      }
      if (observed.rows.length !== carriers.length) transcriptIncomplete = true;
    } catch (error) {
      if (isPostSendTargetCrash(error)) throw error;
      if (strictTranscriptCount) return incomplete();
      transcriptIncomplete = true;
    }
  } else {
    // Compatibility for deterministic legacy fixtures. Production Playwright
    // locators always take the single in-page fixed-set branch above.
    let count: number;
    try {
      const countWaitMs = Math.min(
        MAX_LOCAL_READ_WAIT_MS,
        Math.max(0, deadlineMs - Date.now()),
      );
      count = Number(await boundedBrowserRead(
        Promise.resolve(nodes.count()),
        countWaitMs,
        'legacy_transcript_count_timeout',
      ));
      if (!Number.isSafeInteger(count) || count < 0) return incomplete();
    } catch (error) {
      if (isPostSendTargetCrash(error)) throw error;
      return incomplete();
    }
    const roleTimeouts = [MESSAGE_NODE_READ_TIMEOUT_MS, MESSAGE_NODE_READ_RETRY_TIMEOUT_MS]
      .slice(0, MESSAGE_NODE_READ_ATTEMPTS);
    for (let domIndex = 0; domIndex < count; domIndex++) {
      const node = nodes.nth(domIndex);
      let roleStyle = await readLocatorAttribute(node, MESSAGE_AUTHOR_ROLE_ATTR, roleTimeouts);
      if (!roleStyle && typeof node.locator === 'function') {
        roleStyle = await readLocatorAttribute(
          node.locator(`[${MESSAGE_AUTHOR_ROLE_ATTR}]`).first(),
          MESSAGE_AUTHOR_ROLE_ATTR,
          roleTimeouts,
        );
      }
      if (roleStyle !== USER_MESSAGE_STYLE && roleStyle !== ASSISTANT_MESSAGE_STYLE) {
        roleStyle = resolveMessageRoleStyle(
          roleStyle,
          await readLocatorAttribute(node, MESSAGE_UNIT_KEY_ATTR, roleTimeouts),
        ) ?? null;
      }
      const role = roleStyle === USER_MESSAGE_STYLE ? 'user' : roleStyle === ASSISTANT_MESSAGE_STYLE ? 'assistant' : undefined;
      if (role !== 'user' && role !== 'assistant') {
        transcriptIncomplete = true;
        continue;
      }
      const { text, readFailed } = await readMessageNodeText(node);
      if (readFailed) transcriptIncomplete = true;
      // Legacy fixtures without evaluateAll remain role/text-only. Stable keys
      // are never synthesized outside the production atomic callback.
      carriers.push({
        role,
        text,
        fingerprint: transcriptFingerprint(role, text),
        domIndex,
      });
    }
  }

  const messages: PageMessage[] = carriers.map(({ role, text }) => ({ role, text }));
  let ownedWindowCompletionReady = false;
  if (expectedMarker !== undefined && baselineCount !== undefined) {
    const { lastOwnedAssistantMessageIndex } = resolveOwnedReplyWindow(messages, baselineCount, expectedMarker);
    const ownedAssistant = lastOwnedAssistantMessageIndex === null
      ? undefined
      : carriers[lastOwnedAssistantMessageIndex];
    if (ownedAssistant) {
      const atomicCompletion = ownedAssistant.completionReady;
      ownedWindowCompletionReady = atomicCompletion === undefined
        ? await readAssistantNodeCompletionReady(
          nodes.nth(ownedAssistant.domIndex),
          MESSAGE_NODE_READ_TIMEOUT_MS,
        )
        : atomicCompletion;
    } else {
      const assistantCarriers = carriers.filter((carrier) => carrier.role === 'assistant');
      const soleAssistant = assistantCarriers.length === 1 ? assistantCarriers[0] : undefined;
      if (soleAssistant && soleAssistant.completionReady !== undefined) {
        ownedWindowCompletionReady = soleAssistant.completionReady;
      } else {
        // Legacy/recovery observation only; markerless publication still requires
        // the caller's existing independent ownership claim.
        ownedWindowCompletionReady = await readAssistantTurnCompletionReady(page, MESSAGE_NODE_READ_TIMEOUT_MS);
      }
    }
  }
  const complete = !transcriptIncomplete;
  return {
    messages,
    ownedWindowCompletionReady,
    transcriptIncomplete,
    ...(unreadableOwnedEnd ? { unreadableOwnedEnd } : {}),
    snapshot: { complete, carriers },
    ...(pageTurnEvidence ? { pageTurnEvidence } : {}),
  };
}

export type SendLandingEvidence = 'landed' | 'not_landed' | 'ambiguous';

export async function classifySendLandingEvidence(
  page: any,
  promptText: string,
  conversationUrl?: string,
  deadlineMs = Date.now() + MAX_LOCAL_READ_WAIT_MS,
): Promise<SendLandingEvidence> {
  const normalizedPrompt = normalizeVisibleText(promptText);
  if (conversationUrl && conversationUuidFromUrl(conversationUrl)) return 'landed';
  const pageUrl = pageConversationUrl(page);
  if (pageUrl && conversationUuidFromUrl(pageUrl)) return 'landed';
  const messages = await readPageMessages(page, deadlineMs);
  if (messages.some((message) => message.role === 'user' && renderedPayloadMatches(normalizeVisibleText(message.text), normalizedPrompt))) {
    return 'landed';
  }
  let remainingMs = deadlineMs - Date.now();
  if (remainingMs <= 0) return 'ambiguous';
  const composer = page.locator(COMPOSER_SELECTOR);
  if (await locatorCount(composer, deadlineMs) > 0) {
    remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) return 'ambiguous';
    const composerText = collapseUnicodeWhitespace(
      await locatorText(composer, Math.min(MAX_LOCAL_READ_WAIT_MS, remainingMs)),
    );
    if (renderedPayloadMatches(composerText, promptText)) return 'not_landed';
  }
  return 'ambiguous';
}

function recordProductWallAdvisory(
  profileKey: string,
  diagnostic: ProductWallDiagnostic<true>,
  invocationId: string,
): void {
  if (diagnostic.wall_kind === 'none'
    || diagnostic.wall_kind === 'conversation_fetch_http_429'
    || diagnostic.wall_kind === 'conversation_load_error'
    || diagnostic.http_status === 429) return;
  recordStateLightAdvisoryWall(
    profileKey, diagnostic.wall_kind, `${diagnostic.wall_kind}_detected`,
    invocationId, undefined, undefined, {
      wall_kind: diagnostic.wall_kind, matched_text: diagnostic.matched_text,
      matched_selector: diagnostic.matched_selector,
    },
  );
}

type StateLightObservedWall = ReturnType<typeof classifyProductWall> | ProductWallDiagnostic<true>;

function classifyStateLightProductWall(
  surface: Awaited<ReturnType<typeof productStatusText>>,
): StateLightObservedWall {
  const legacy = classifyProductWall(surface);
  const conversation = classifyConversationProductWall(surface);
  if (conversation.http_status === 429) return conversation;
  if (legacy.state === 'recovery_required') return legacy;
  return conversation.wall_kind === 'none' ? legacy : conversation;
}

async function readPostSendObservation(
  page: any,
  expectedMarker: string,
  baselineCount: number,
  deadlineMs: number,
  observeProductWall?: (diagnostic: StateLightObservedWall) => void,
): Promise<{
  readonly messages: PageMessage[];
  readonly wall: StateLightObservedWall;
  readonly pageTurnEvidence?: BrowserGptPageTurnEvidence;
  readonly ownedWindowCompletionReady: boolean;
  readonly transcriptIncomplete: boolean;
  readonly unreadableOwnedEnd?: boolean;
  readonly snapshot: AtomicTranscriptSnapshot;
}> {
  const {
    messages,
    ownedWindowCompletionReady,
    transcriptIncomplete,
    unreadableOwnedEnd,
    snapshot,
    pageTurnEvidence,
  } = await readPageObservation(
    page,
    expectedMarker,
    baselineCount,
    false,
    deadlineMs,
  );
  let wall: StateLightObservedWall = { wall_kind: 'none', matched_text: 'none', matched_selector: 'none' };
  try {
    const wallProbeMs = Math.min(POST_SEND_PRODUCT_WALL_PROBE_MS, deadlineMs - Date.now());
    if (wallProbeMs > 0) {
      wall = classifyStateLightProductWall(await productStatusText(page, wallProbeMs));
      observeProductWall?.(wall);
    }
  } catch (error) {
    if (isPostSendTargetCrash(error)) throw error;
    // Product-status probes must not block or invalidate transcript reads.
  }
  return {
    messages,
    wall,
    ...(pageTurnEvidence ? { pageTurnEvidence } : {}),
    ownedWindowCompletionReady,
    transcriptIncomplete,
    ...(unreadableOwnedEnd ? { unreadableOwnedEnd } : {}),
    snapshot: snapshot!,
  };
}

async function maybeContinueGeneration(page: any, deadlineMs: number, assistantDomIndex: number, allowClick: boolean): Promise<boolean> {
  try {
    const assistant = page.locator(MESSAGE_NODE_SELECTOR).nth(assistantDomIndex);
    const turn = assistant.locator(ASSISTANT_TURN_ANCESTOR_XPATH).first();
    const continuation = locateContinueGeneratingControl(turn);
    if (await locatorCount(continuation, deadlineMs) !== 1 || !allowClick) return false;
    const button = continuation.first();
    if (typeof button.isVisible === 'function' && !await button.isVisible()) return false;
    if (typeof button.isEnabled === 'function' && !await button.isEnabled()) return false;
    const remainingMs = deadlineMs - Date.now();
    if (remainingMs <= 0) return false;
    await button.click({ timeout: Math.min(MAX_LOCAL_READ_WAIT_MS, remainingMs) });
    return true;
  } catch (error) {
    if (isPostSendTargetCrash(error)) throw error;
    try {
      // Preserve crash classification for adapters that cannot scope this read; never use this page-wide probe to click.
      await locatorCount(page.getByRole('button', { name: CONTINUE_GENERATING_BUTTON_NAME }), deadlineMs);
    } catch (probeError) {
      if (isPostSendTargetCrash(probeError)) throw probeError;
    }
    return false;
  }
}

async function readComposerReadiness(
  page: any,
  deadline: number,
  observe?: (state: 'absent' | 'disabled' | 'hidden' | 'not_editable' | 'ready' | 'unknown') => void,
  observeFailure?: (cause: 'network_changed' | 'browser_operation_timeout:locator_count') => void,
): Promise<boolean> {
  try {
    const composer = page.locator(COMPOSER_SELECTOR);
    let remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return false;
    if (await locatorCount(composer, deadline, true, true) <= 0) {
      observe?.('absent');
      return false;
    }
    if (Date.now() >= deadline) {
      observe?.('unknown');
      return false;
    }

    remainingMs = deadline - Date.now();
    if (remainingMs <= 0) return false;
    const readiness = typeof composer.evaluate === 'function'
      ? await boundedBrowserRead(Promise.resolve(composer.evaluate(
        (element: any) => {
          const style = window.getComputedStyle(element);
          const rect = element.getBoundingClientRect();
          return {
            visible: style.display !== 'none'
              && style.visibility !== 'hidden'
              && rect.width > 0
              && rect.height > 0,
            enabled: !element.matches(':disabled')
              && element.getAttribute('aria-disabled') !== 'true',
            contentEditable: Boolean(
              element.isContentEditable || element.contentEditable === 'true',
            ),
          };
        },
        undefined,
        { timeout: remainingMs },
      )), remainingMs, 'composer_readiness_timeout')
      : undefined;
    if (Date.now() >= deadline) return false;

    // Legacy page fixtures expose presence only. Real DOM-backed locators return
    // the object above; test fixtures with deterministic controls do the same.
    if (!readiness || typeof readiness !== 'object') {
      observe?.('unknown');
      return Date.now() < deadline;
    }
    const observed = readiness as { visible?: unknown; enabled?: unknown; contentEditable?: unknown };
    observe?.(!observed.visible ? 'hidden'
      : !observed.enabled ? 'disabled'
        : !observed.contentEditable ? 'not_editable'
          : 'ready');
    return Boolean(
      observed.visible
      && observed.enabled
      && observed.contentEditable
      && Date.now() < deadline,
    );
  } catch (error) {
    if (isPostSendTargetCrash(error)) throw error;
    const message = error instanceof Error ? error.message : '';
    if (/ERR_NETWORK_CHANGED/iu.test(message)) observeFailure?.('network_changed');
    else if (message === 'browser_operation_timeout:locator_count') {
      observeFailure?.('browser_operation_timeout:locator_count');
    }
    observe?.('unknown');
    return false;
  }
}

type StateLightSendDeliveryWitness = 'owned_user_node' | 'composer_cleared' | 'owned_stop' | 'own_submission_issued' | 'owned_server_user_marker' | 'unproven';

async function readComposerTextForSendDelivery(
  composer: any,
  deadlineMs: number,
): Promise<string | undefined> {
  const text = await readComposerTextWithinDeadline(
    composer, Math.min(deadlineMs, Date.now() + MAX_LOCAL_READ_WAIT_MS),
  );
  return text === undefined ? undefined : collapseUnicodeWhitespace(text);
}

// Read complete visible text within the invocation deadline. Pre-Send matching
// uses the incumbent rendered-payload normalization as well as exact readers.
async function readComposerTextWithinDeadline(
  composer: any,
  deadlineMs: number,
): Promise<string | undefined> {
  const waitMs = deadlineMs - Date.now();
  if (waitMs <= 0) return undefined;
  try {
    return String(await boundedBrowserRead(
      Promise.resolve(composer.innerText({ timeout: waitMs })),
      waitMs,
      'send_delivery_composer_read_timeout',
    ));
  } catch (error) {
    if (isPostSendTargetCrash(error)) throw error;
    return undefined;
  }
}

async function composerPayloadMatchesBeforeSend(
  composer: any,
  expected: string,
  deadlineMs: number,
): Promise<boolean> {
  const visible = await readComposerTextWithinDeadline(composer, deadlineMs);
  // ProseMirror empty paragraphs/trailing breaks change presentation whitespace.
  // Keep the pre-#2670 semantic match; exact DOM readers are additional paths.
  const expectedMarker = extractOwnedPromptMarkerToken(expected);
  const normalizedMatches = visible !== undefined
    // Use the same token authority as post-Send correlation before normalizing.
    && (!isOwnedPromptMarker(expectedMarker) || ownedPromptMarkerMatches(visible, expectedMarker))
    && renderedPayloadMatches(collapseUnicodeWhitespace(visible), expected);
  const matches = normalizedMatches || visible === expected
    || await readLosslessOwnedComposer(composer, deadlineMs, true) === expected
    || await readStructuredComposerText(composer, expected.length, deadlineMs) === expected;
  return matches && Date.now() < deadlineMs;
}

function composerPayloadFailureCause(deadlineMs: number): PreSendComposerFailureCause {
  return Date.now() >= deadlineMs
    ? 'composer_mutation_budget_exhausted' : 'composer_payload_mismatch';
}

async function readStructuredComposerText(
  composer: any, expectedLength: number, deadlineMs: number,
  requireUniqueEditor: boolean | 'rendered' = false,
): Promise<string | undefined> {
  const waitMs = deadlineMs - Date.now();
  if (waitMs <= 0 || typeof composer?.evaluate !== 'function') return undefined;
  try {
    const text = await boundedBrowserRead(
      Promise.resolve(composer.evaluate((element: HTMLElement, args: {
        maxChars: number; unique: boolean; renderedOnly: boolean; selector: string;
      }) => {
        // A complete ProseMirror paragraph tree is the only supported exact
        // structural representation. Presentation innerText is not literal text.
        if (!element.isConnected || !element.isContentEditable
          || !element.classList?.contains('ProseMirror')) return undefined;
        const doc = element.ownerDocument;
        const view = doc?.defaultView;
        if (!view) return undefined;
        if (args.unique) {
          if (typeof doc.querySelectorAll !== 'function') return undefined;
          const editors = [...doc.querySelectorAll(args.selector)];
          // ChatGPT keeps another conversation workspace mounted under
          // display:none. Its editor is not a peer only when unrendered and
          // structurally one empty p holding at most a trailing break.
          const emptyUnrendered = (other: Element): boolean => {
            const p = other.childNodes[0] as HTMLElement | undefined;
            return other.getClientRects().length === 0 && other.classList?.contains('ProseMirror')
              && other.childNodes.length === 1 && p?.nodeType === 1 && p.tagName === 'P'
              && p.childNodes.length <= 1 && [...p.childNodes].every((node) => node.nodeType === 1 && (node as HTMLElement).tagName === 'BR'
                && (node as HTMLElement).classList.contains('ProseMirror-trailingBreak')
                && node.childNodes.length === 0);
          };
          const peers = editors.filter((other) => other !== element
            && !(args.renderedOnly && emptyUnrendered(other)));
          if (!editors.includes(element) || peers.length !== 0) return undefined;
        }
        const parts: string[] = [];
        const maxNodes = Math.min(20_000, args.maxChars * 2 + 256);
        let nodes = 0;
        let chars = 0;
        const append = (value: string): boolean => {
          chars += value.length;
          if (chars > args.maxChars) return false;
          parts.push(value);
          return true;
        };
        const readable = (node: HTMLElement): boolean => {
          if (node.getAttribute('hidden') !== null || node.getAttribute('aria-hidden') === 'true'
            || node.getAttribute('contenteditable') === 'false'
            || node.hasAttribute?.('inert') || node.getAttribute('inert') !== null) return false;
          const style = view.getComputedStyle(node);
          return Boolean(style) && style.display !== 'none'
            && style.visibility !== 'hidden' && style.visibility !== 'collapse';
        };
        if (args.unique) {
          for (let ancestor: HTMLElement | null = element; ancestor; ancestor = ancestor.parentElement) {
            if (!readable(ancestor) || ancestor.hasAttribute?.('inert')) return undefined;
          }
          const box = element.getBoundingClientRect?.();
          if (!box || !(box.width > 0 && box.height > 0)
            || !element.getClientRects?.().length) return undefined;
        }
        const walk = (node: Node, depth: number, trailingBreak: boolean): boolean => {
          if (++nodes > maxNodes || depth > 32) return false;
          if (node.nodeType === 3) return append(node.nodeValue ?? '');
          if (node.nodeType !== 1) return false;
          const child = node as HTMLElement;
          if (!readable(child)) return false;
          if (child.tagName === 'BR') {
            if (child.childNodes.length !== 0) return false;
            return child.classList.contains('ProseMirror-trailingBreak')
              ? trailingBreak : append('\n');
          }
          if (!(child.tagName === 'P' && depth === 1)
            && !['A', 'SPAN', 'CODE', 'STRONG', 'EM', 'B', 'I', 'S', 'U'].includes(child.tagName)) return false;
          for (let i = 0; i < child.childNodes.length; i++) {
            if (!walk(child.childNodes[i]!, depth + 1,
              child.tagName === 'P' && i === child.childNodes.length - 1)) return false;
          }
          return true;
        };
        if (!readable(element) || element.childNodes.length < 1
          || element.childNodes.length > maxNodes) return undefined;
        for (let i = 0; i < element.childNodes.length; i++) {
          const child = element.childNodes[i]!;
          // A sole empty p is an empty draft; interior empty p siblings
          // always contribute a newline, including data-empty-paragraph ones.
          if (child.nodeType !== 1 || (child as HTMLElement).tagName !== 'P'
            || (i > 0 && !append('\n')) || !walk(child, 1, false)) return undefined;
        }
        return parts.join('');
      }, {
        maxChars: expectedLength, unique: requireUniqueEditor !== false,
        renderedOnly: requireUniqueEditor === 'rendered', selector: COMPOSER_SELECTOR,
      })),
      waitMs, 'send_composer_structure_timeout',
    );
    return typeof text === 'string' ? text : undefined;
  } catch (error) {
    if (isPostSendTargetCrash(error)) throw error;
    return undefined;
  }
}

async function observeStateLightSendDelivery(
  page: any,
  composer: any,
  marker: string,
  baselineUserNodeCount: number,
  invocationDeadlineMs: number,
  deliveryProofWaitMs = MAX_LOCAL_READ_WAIT_MS,
  browser?: any,
  allowOwnedStopWitness = false,
): Promise<StateLightSendDeliveryWitness> {
  const proofDeadlineMs = Math.min(
    invocationDeadlineMs,
    Date.now() + Math.max(0, deliveryProofWaitMs),
  );
  while (true) {
    if (browserOrPageDefinitelyLost(page, browser)) return 'unproven';
    const attemptDeadlineMs = Math.min(
      invocationDeadlineMs,
      Math.max(Date.now() + 1, proofDeadlineMs),
    );
    if (allowOwnedStopWitness && await readFreshStopVisible(page, attemptDeadlineMs) === true) return 'owned_stop';
    const observation = await readPageObservation(
      page,
      undefined,
      undefined,
      true,
      attemptDeadlineMs,
    );
    if (!observation.transcriptIncomplete && observation.snapshot?.complete) {
      const currentUserMessages = observation.messages.filter((message) => message.role === 'user');
      if (
        currentUserMessages.length > baselineUserNodeCount
        && currentUserMessages.slice(baselineUserNodeCount).some((message) => ownedPromptMatches(message.text, marker))
      ) {
        return 'owned_user_node';
      }
    }
    const composerText = await readComposerTextForSendDelivery(composer, attemptDeadlineMs);
    if (composerText !== undefined && normalizeVisibleText(composerText).length === 0) {
      return 'composer_cleared';
    }
    if (allowOwnedStopWitness && await readFreshStopVisible(
      page, Math.min(invocationDeadlineMs, Math.max(Date.now() + 1, proofDeadlineMs)),
    ) === true) return 'owned_stop';
    const remainingMs = proofDeadlineMs - Date.now();
    if (remainingMs <= 0) return 'unproven';
    await sleep(page, Math.min(INITIAL_POLL_MS, remainingMs));
  }
}

async function dispatchStateLightSendAndObserveDelivery(input: {
  readonly page: any;
  readonly browser?: any;
  readonly composer: any;
  readonly sendButton: any;
  readonly hasSendButton: boolean;
  readonly marker: string;
  readonly baselineUserNodeCount: number;
  readonly sendWaitMs: number;
  readonly invocationDeadlineMs: number;
  readonly deliveryProofWaitMs?: number;
  readonly preSendAlertsAlreadyMarked?: boolean;
  readonly allowOwnedStopWitness?: boolean;
  readonly ownSubmissionIssued?: () => boolean;
  readonly onDispatch?: () => void;
  readonly onActionError?: (diagnostic: string) => void;
}): Promise<{ sendCount: 0 | 1; witness: StateLightSendDeliveryWitness; actionError?: string; preDispatchTimeoutProven?: boolean }> {
  if (!input.preSendAlertsAlreadyMarked) {
    await markPreSendAlerts(input.page, Math.min(MAX_LOCAL_READ_WAIT_MS, input.sendWaitMs));
  }
  input.onDispatch?.();
  let actionError: string | undefined;
  try {
    if (input.hasSendButton) {
      await input.sendButton.click({ timeout: Math.min(MAX_LOCAL_READ_WAIT_MS, input.sendWaitMs) });
    } else {
      await input.composer.press('Enter', { timeout: Math.min(MAX_LOCAL_READ_WAIT_MS, input.sendWaitMs) });
    }
  } catch (error) {
    // Action completion is not delivery evidence. Observe once, under the
    // existing deadline, even when Playwright throws after dispatch.
    actionError = error instanceof Error ? `${error.name}: ${error.message}` : String(error);
    input.onActionError?.(actionError);
  }

  // A newly appearing Stop on this previously idle, owner-checked page is
  // delivery/ongoing generation even when the transcript is still catching up.
  const observedOwnedStop = input.allowOwnedStopWitness
    && await readFreshStopVisible(input.page, Math.min(input.invocationDeadlineMs, Date.now() + MAX_LOCAL_READ_WAIT_MS)) === true;
  const witness = observedOwnedStop
    ? 'owned_stop' as const
    : await observeStateLightSendDelivery(
      input.page,
      input.composer,
      input.marker,
      input.baselineUserNodeCount,
      input.invocationDeadlineMs,
      input.deliveryProofWaitMs,
      input.browser,
      input.allowOwnedStopWitness === true,
    );
  // The request observer is on the same held Page and was marked before the
  // action. An issued own POST proves one physical request, not a landed reply.
  const resolvedWitness = witness === 'unproven' && input.ownSubmissionIssued?.()
    ? 'own_submission_issued' as const : witness;
  return {
    sendCount: resolvedWitness === 'unproven' ? 0 : 1,
    witness: resolvedWitness,
    ...(actionError ? { actionError, preDispatchTimeoutProven: affirmativePreActionabilityTimeout(actionError) } : {}),
  };
}

const FRESH_SEND_WINDOW_MS = 15_000;
const FRESH_SEND_RESERVE_MS = 4 * FRESH_SEND_WINDOW_MS;
const FRESH_SEND_PREPARE_RESERVE_MS = 3 * MAX_LOCAL_READ_WAIT_MS;

const FRESH_SEND_EXTENDED_TOTAL_MS = 600_000;
/** #2854 terminal reserve kept before the last safe dispatch time. */
const FRESH_SEND_TERMINAL_PROBE_MS = 5_000;
const FRESH_SEND_EXTENDED_POLL_MS = 2_000;

/**
 * #2854: the ordinary `--new-chat` entrypoint's latest safe dispatch time. It keeps the post-Send
 * observation, Page/CDP cleanup and terminal reserves inside `freshUnboundReturnByMs` and also bounds
 * the incumbent first readiness window. Session first payloads keep their own
 * exclusive send-slot owner cutoff; this bound never grants an ordinary turn that allowance.
 */
function freshLastSafeDispatchMs(readinessStartedAtMs: number, freshUnboundReturnByMs: number): number {
  return Math.min(
    readinessStartedAtMs + FRESH_SEND_EXTENDED_TOTAL_MS,
    freshUnboundReturnByMs - DISPATCH_OBSERVATION_MS - 4 * MAX_LOCAL_READ_WAIT_MS,
  ) - FRESH_SEND_TERMINAL_PROBE_MS;
}

async function waitForExtendedFreshSendButton(
  page: any,
  sendButton: any,
  assertOwnerAndPage: () => void,
  cutoffMs: number,
): Promise<'enabled' | 'never_enabled' | 'busy'> {
  while (Date.now() < cutoffMs) {
    assertOwnerAndPage();
    if (await readFreshStopVisible(page, cutoffMs) !== false) return 'busy';
    const waitMs = Math.min(MAX_LOCAL_READ_WAIT_MS, cutoffMs - Date.now());
    if (waitMs <= 0) break;
    try {
      const count = await boundedBrowserRead(
        Promise.resolve(sendButton.count()), waitMs, 'fresh_extended_send_count_timeout',
      );
      if (count === 1 && typeof sendButton.isVisible === 'function'
        && typeof sendButton.isEnabled === 'function') {
        const actionable = await boundedBrowserRead(
          Promise.all([sendButton.isVisible(), sendButton.isEnabled()]),
          Math.min(MAX_LOCAL_READ_WAIT_MS, Math.max(1, cutoffMs - Date.now())),
          'fresh_extended_send_actionability_timeout',
        );
        if (actionable[0] === true && actionable[1] === true && Date.now() < cutoffMs) {
          assertOwnerAndPage();
          return 'enabled';
        }
      }
    } catch {
      // Unknown actionability never grants a physical Send.
      return 'busy';
    }
    if (Date.now() < cutoffMs) {
      await sleep(page, Math.min(FRESH_SEND_EXTENDED_POLL_MS, cutoffMs - Date.now()));
    }
  }
  return 'never_enabled';
}


/** A Stop already present before our click is foreign/busy, not this turn's delivery. */
async function readFreshStopVisible(page: any, deadlineMs: number): Promise<boolean | null> {
  try {
    const waitMs = Math.min(MAX_LOCAL_READ_WAIT_MS, deadlineMs - Date.now());
    if (waitMs <= 0) return null;
    const control = page.locator(RENDERED_STOP_BUTTON_SELECTOR);
    const count = await boundedBrowserRead(
      Promise.resolve(control.count()), waitMs, 'fresh_stop_read_timeout',
    );
    if (!Number.isSafeInteger(count) || count < 0) return null;
    if (count === 0) return false;
    if (typeof control.isVisible !== 'function') return null;
    return Boolean(await boundedBrowserRead(
      Promise.resolve(control.isVisible()), waitMs, 'fresh_stop_visibility_timeout',
    ));
  } catch {
    return null;
  }
}

/** #2772 AC7: the named current-Page busy predicate journaled on a no-Send busy return. */
export type CurrentPageBusyPredicate =
  | 'stop_visible' | 'generation_in_progress' | 'continue_generating_visible' | 'unreadable' | 'contradictory';

export type PreSendPageObservation =
  | { readonly verdict: 'busy'; readonly predicate: CurrentPageBusyPredicate }
  | { readonly verdict: 'idle' }
  | { readonly verdict: 'pending' };

/**
 * #2772 AC7/AC11: the side-effect-free bounded pre-SEND observation shared by the real driver and
 * the authorized read-only CDP check. It only reads Stop, generation, Continue and last-turn
 * completion with a consistent Stop recheck; it never clicks, types, navigates, Stops, closes or
 * Sends, and it returns before any dispatch. `between` runs between reads (driver cancellation).
 */
export async function observePreSendPagePredicate(
  page: any, deadlineMs: number, between: () => void = () => undefined,
): Promise<PreSendPageObservation> {
  const busy = (predicate: CurrentPageBusyPredicate): PreSendPageObservation => ({ verdict: 'busy', predicate });
  const stopRead = await readFreshStopVisible(page, deadlineMs);
  if (stopRead !== false) return busy(stopRead === true ? 'stop_visible' : 'unreadable');
  const observed = await readPageObservation(page, undefined, undefined, true, deadlineMs);
  between();
  if (observed.pageTurnEvidence?.generationInProgress === true) return busy('generation_in_progress');
  if (observed.pageTurnEvidence?.continueGeneratingVisible === true) return busy('continue_generating_visible');
  if (!lastTurnCompleted(observed)) return { verdict: 'pending' };
  // A Stop reappearing after an idle read conflicts with it: busy, never idle.
  const finalStop = await readFreshStopVisible(page, deadlineMs);
  if (finalStop !== false) return busy(finalStop === true ? 'contradictory' : 'unreadable');
  // Concordant recheck: the same completed last turn, still not generating.
  const again = await readPageObservation(page, undefined, undefined, true, deadlineMs);
  between();
  if (again.pageTurnEvidence?.generationInProgress === true) return busy('contradictory');
  if (again.pageTurnEvidence?.continueGeneratingVisible === true) return busy('contradictory');
  if (!lastTurnCompleted(again)
    || atomicSnapshotSignature(again.snapshot!) !== atomicSnapshotSignature(observed.snapshot!)) {
    return { verdict: 'pending' };
  }
  return { verdict: 'idle' };
}

/**
 * Idle requires the newest carrier to be a non-empty assistant reply with affirmative completion and
 * no Continue control, answering an earlier non-empty user turn: a trailing unanswered user turn or
 * an unfinished assistant is never idle, whatever Stop/generation show.
 */
function lastTurnCompleted(observed: PageObservationResult): boolean {
  const snapshot = observed.snapshot;
  if (observed.transcriptIncomplete || snapshot?.complete !== true
    || observed.pageTurnEvidence?.generationInProgress !== false) return false;
  const ordered = [...snapshot.carriers].sort((left, right) => left.domIndex - right.domIndex);
  const last = ordered.at(-1);
  if (!last || last.role !== 'assistant' || last.completionReady !== true || last.continuationVisible === true
    || normalizeVisibleText(last.text).length === 0) return false;
  return ordered.slice(0, -1).some((carrier) =>
    carrier.role === 'user' && normalizeVisibleText(carrier.text).length > 0);
}

/** Fail closed when the existing Continue generating control is visible or unreadable.
 * This is an observational guard, never an instruction to click the control. */
/** #2907: the primary holds the reply without the pack-owned end line; a page reply that ends with it compares equal. */
function publishedReplyText(pageText: string, marker: string): string {
  const end = classifyOwnedReplyEnd(pageText, marker);
  return end.complete ? end.text : pageText;
}

/** Compare only a fresh complete attributed own reply with the exact committed
 * bytes. It detects a completed foreign replacement even when Stop is gone;
 * identical-text historical interaction has no current observable witness. */
async function currentHarvestedAssistantMatchesCommitted(
  page: any, marker: string, target: string, deadlineMs: number,
): Promise<boolean> {
  try {
    const observed = await readPageObservation(page, marker, undefined, true, deadlineMs);
    if (observed.transcriptIncomplete || observed.snapshot?.complete !== true) return false;
    const window = resolveOwnedReplyWindow(observed.messages, 0, marker);
    const assistants = window.replyWindow.filter((row) => row.role === 'assistant');
    return !window.uncertainCause && assistants.length === 1
      && publishedReplyText(assistants[0]!.text, marker) === readFileSync(target, 'utf8');
  } catch {
    return false;
  }
}

/** Issue #2721: a created fresh page ChatGPT left without any user row holds
 * only the committed reply when its one complete assistant row has its bytes. */
async function currentUnrenderedOwnAssistantMatchesCommitted(
  page: any, marker: string, target: string, deadlineMs: number,
): Promise<boolean> {
  try {
    const observed = await readPageObservation(page, marker, undefined, true, deadlineMs);
    if (observed.transcriptIncomplete || observed.snapshot?.complete !== true) return false;
    const assistants = observed.messages.filter((row) => row.role === 'assistant');
    return observed.messages.every((row) => row.role !== 'user') && assistants.length === 1
      && publishedReplyText(assistants[0]!.text, marker) === readFileSync(target, 'utf8');
  } catch {
    return false;
  }
}

async function readFreshContinuationVisible(page: any, deadlineMs: number): Promise<boolean | null> {
  try {
    const waitMs = Math.min(MAX_LOCAL_READ_WAIT_MS, deadlineMs - Date.now());
    if (waitMs <= 0) return null;
    // A text-only accessible button has no aria-label/testid selector. Read
    // both known surfaces; neither may authorize a click or a destructive act.
    const surfaces = [
      page.locator(CONTINUE_GENERATING_SELECTOR),
      ...(typeof page.getByRole === 'function'
        ? [page.getByRole('button', { name: CONTINUE_GENERATING_BUTTON_NAME })] : []),
    ];
    for (const controls of surfaces) {
      const count = await boundedBrowserRead(
        Promise.resolve(controls.count()), waitMs, 'fresh_continuation_read_timeout',
      );
      if (!Number.isSafeInteger(count) || count < 0 || count > 32) return null;
      for (let i = 0; i < count; i++) {
        const control = count === 1 ? controls
          : typeof controls.nth === 'function' ? controls.nth(i) : null;
        if (!control || typeof control.isVisible !== 'function') return null;
        if (await boundedBrowserRead(
          Promise.resolve(control.isVisible()), waitMs, 'fresh_continuation_visibility_timeout',
        )) return true;
      }
    }
    return false;
  } catch { return null; }
}

async function waitForFreshSendButton(
  page: any,
  sendButton: any,
  assertOwnerAndPage: () => void,
  startedAt = Date.now(),
  cutoffMs = Number.POSITIVE_INFINITY,
): Promise<'enabled' | 'never_enabled' | 'busy'> {
  // All four windows have their full 15s unless the safe dispatch cutoff ends them first; polls do
  // not sleep to a window boundary when a button becomes enabled.
  for (let windowIndex = 1; windowIndex <= 4; windowIndex++) {
    const windowEnd = Math.min(startedAt + windowIndex * FRESH_SEND_WINDOW_MS, cutoffMs);
    while (Date.now() < windowEnd) {
      assertOwnerAndPage();
      const stop = await readFreshStopVisible(page, windowEnd);
      if (stop !== false) return 'busy';
      const remainingMs = windowEnd - Date.now();
      if (remainingMs <= 0) break;
      try {
        const count = await boundedBrowserRead(
          Promise.resolve(sendButton.count()),
          Math.min(MAX_LOCAL_READ_WAIT_MS, remainingMs),
          'fresh_send_button_count_timeout',
        );
        if (count === 1 && typeof sendButton.isVisible === 'function'
          && typeof sendButton.isEnabled === 'function') {
          const actionable = await boundedBrowserRead(
            Promise.all([sendButton.isVisible(), sendButton.isEnabled()]),
            Math.min(MAX_LOCAL_READ_WAIT_MS, Math.max(1, windowEnd - Date.now())),
            'fresh_send_button_actionability_timeout',
          );
          if (actionable[0] === true && actionable[1] === true && Date.now() < cutoffMs) {
            assertOwnerAndPage();
            return 'enabled';
          }
        }
      } catch {
        // An unreadable actionability state is not affirmative permission to click.
        return 'busy';
      }
      const waitMs = Math.min(250, Math.max(0, windowEnd - Date.now()));
      if (waitMs > 0) await sleep(page, waitMs);
    }
  }
  return 'never_enabled';
}

/**
 * Playwright's timeout name alone cannot prove no click. A positive actionability
 * log saying the target was disabled is required; any recorded click action
 * invalidates that proof. Missing/truncated logs fail closed.
 */
function affirmativePreActionabilityTimeout(actionError: string | undefined): boolean {
  if (!actionError || !/^TimeoutError:\s*locator\.click:\s*Timeout\b/iu.test(actionError)
    || !/Call log:/u.test(actionError)) return false;
  const log = actionError.slice(actionError.indexOf('Call log:') + 'Call log:'.length);
  const lines = log.split(/\r?\n/u).map((line) => line.trim()).filter(Boolean);
  // Every recorded step must remain pre-dispatch, and the *last* step must
  // affirmatively be disabled. Unknown/partial action logs cannot permit resend.
  if (lines.length < 2 || !lines.some((line) => /waiting for element to be visible, enabled and stable/iu.test(line))
    || !/^- element is not enabled$/iu.test(lines.at(-1) ?? '')) return false;
  if (/performing click action|click action done|click done|scrolling into view|done scrolling|element is visible, enabled and stable|pointer(?:down|up)|mouse(?:down|up)|waiting for scheduled navigations|dispatch(?:ed|ing)/iu.test(log)) return false;
  return lines.every((line) => /^- (?:waiting for locator\b.*|locator resolved to\b.*|attempting click action|waiting for element to be visible, enabled and stable|element is not enabled|retrying click action(?:, attempt #\d+)?|waiting \d+ms)$/iu.test(line));
}

async function freshRetryDomGuards(input: {
  page: any;
  browser: any;
  composer: any;
  markerPayload: string;
  baselineUserNodeCount: number;
  deadlineMs: number;
}): Promise<boolean> {
  if (browserOrPageDefinitelyLost(input.page, input.browser)) return false;
  try {
    if (await readFreshStopVisible(input.page, input.deadlineMs) !== false) return false;
    if (await readLosslessOwnedComposer(input.composer, input.deadlineMs, false,
      input.markerPayload.length) !== input.markerPayload) return false;
    if (!await composerPayloadMatchesBeforeSend(
      input.composer, input.markerPayload, input.deadlineMs,
    )) return false;
    const observed = await readPageObservation(
      input.page, undefined, undefined, true, input.deadlineMs,
    );
    return !observed.transcriptIncomplete && observed.snapshot?.complete === true
      && observed.messages.filter((message) => message.role === 'user').length === input.baselineUserNodeCount
      && await readFreshStopVisible(input.page, input.deadlineMs) === false
      && await readLosslessOwnedComposer(input.composer, input.deadlineMs, false,
        input.markerPayload.length) === input.markerPayload;
  } catch {
    return false;
  }
}

// A disabled-before-click action log is necessary but not sufficient to retry
// an existing-chat Send: the retained visible history must still be comparable.
// This is an ephemeral DOM continuity check, never backend non-delivery proof.
// Unlike editor-normalizing readers, both DOM views must independently
// reproduce every code point of the invocation payload. ProseMirror/other
// editors whose DOM cannot expose the exact newlines must fail closed.
async function readLosslessOwnedComposer(
  composer: any,
  deadlineMs: number,
  useInvocationDeadline = false,
  maxChars = 262_144,
): Promise<string | undefined> {
  const waitMs = useInvocationDeadline ? deadlineMs - Date.now()
    : Math.min(MAX_LOCAL_READ_WAIT_MS, deadlineMs - Date.now());
  if (waitMs <= 0 || typeof composer?.evaluate !== 'function') return undefined;
  // Both structural and fallback reads share one bounded budget, never two
  // separate five-second windows and never the whole remaining invocation.
  const readDeadlineMs = Date.now() + waitMs;
  try {
    // Use the same paragraph interpretation as retirement and atomic clear,
    // but demand an entire unique, visible editor for retry authority.
    const structural = await readStructuredComposerText(composer, maxChars, readDeadlineMs, true);
    if (structural !== undefined) return structural;
    const remainingMs = readDeadlineMs - Date.now();
    if (remainingMs <= 0) return undefined;
    const result = await boundedBrowserRead(
      Promise.resolve(composer.evaluate((element: HTMLElement, selector: string) => {
        if (!element.isConnected || !element.isContentEditable
          || element.classList?.contains('ProseMirror')) return undefined;
        const doc = element.ownerDocument;
        const view = doc?.defaultView;
        if (!view || typeof doc.querySelectorAll !== 'function') return undefined;
        const editors = doc.querySelectorAll(selector);
        if (editors.length !== 1 || editors[0] !== element) return undefined;
        for (let ancestor: HTMLElement | null = element; ancestor; ancestor = ancestor.parentElement) {
          if (ancestor.getAttribute?.('hidden') != null || ancestor.getAttribute?.('aria-hidden') === 'true'
            || ancestor.hasAttribute?.('inert') || ancestor.getAttribute?.('contenteditable') === 'false') return undefined;
          const ancestorStyle = view.getComputedStyle(ancestor);
          if (!ancestorStyle || ancestorStyle.display === 'none' || ancestorStyle.visibility === 'hidden'
            || ancestorStyle.visibility === 'collapse') return undefined;
        }
        const box = element.getBoundingClientRect?.();
        if (!box || !(box.width > 0 && box.height > 0) || !element.getClientRects?.().length) return undefined;
        if (element.getAttribute('hidden') !== null || element.getAttribute('aria-hidden') === 'true') return undefined;
        const style = view.getComputedStyle(element);
        if (!style || style.display === 'none' || style.visibility === 'hidden'
          || style.visibility === 'collapse') return undefined;
        return { content: element.textContent, visible: element.innerText };
      }, COMPOSER_SELECTOR)),
      remainingMs, 'recovery_lossless_composer_timeout',
    ) as { content?: unknown; visible?: unknown } | undefined;
    return typeof result?.content === 'string' && result.content.length <= maxChars
      && result.content === result.visible ? result.content : undefined;
  } catch {
    return undefined;
  }
}

async function existingRetryDomGuards(input: {
  page: any;
  browser: any;
  composer: any;
  targetChatUrl: string;
  markedPayload: string;
  marker: string;
  baselineSnapshot?: AtomicTranscriptSnapshot;
  deadlineMs: number;
}): Promise<boolean> {
  const baseline = input.baselineSnapshot;
  if (!baseline?.complete || baseline.carriers.length === 0
    || !baseline.carriers.some((carrier) =>
      carrier.role === 'user' && normalizeVisibleText(carrier.text).length > 0)
    || baseline.carriers.some((carrier) =>
      !carrier.fingerprint || normalizeVisibleText(carrier.text).length === 0)) return false;
  const samePage = (): boolean => !browserOrPageDefinitelyLost(input.page, input.browser)
    && normalizeConversationUrl(String(input.page.url())) === input.targetChatUrl
    && readOwnedConversationIdentity(input.page, input.targetChatUrl).matched
    && Date.now() < input.deadlineMs;
  if (!samePage()) return false;
  try {
    if (await readLosslessOwnedComposer(input.composer, input.deadlineMs, false,
      input.markedPayload.length) !== input.markedPayload) return false;
    if (!await composerPayloadMatchesBeforeSend(
      input.composer, input.markedPayload, input.deadlineMs,
    )) return false;
    if (await readFreshStopVisible(input.page, input.deadlineMs) !== false) return false;
    const observed = await readPageObservation(
      input.page, undefined, undefined, true, input.deadlineMs,
    );
    if (observed.transcriptIncomplete || observed.snapshot?.complete !== true
      || observed.pageTurnEvidence?.generationInProgress !== false
      || observed.pageTurnEvidence?.continueGeneratingVisible === true) return false;
    const current = observed.snapshot.carriers;
    if (current.length < baseline.carriers.length || current.some((carrier) =>
      !carrier.fingerprint || normalizeVisibleText(carrier.text).length === 0
      || carrier.text.includes(input.marker))) return false;
    for (let i = 0; i < baseline.carriers.length; i++) {
      const before = baseline.carriers[i]!;
      const after = current[i]!;
      if (before.role !== after.role || before.fingerprint !== after.fingerprint
        || before.key !== after.key) return false;
    }
    // Any new turn carrier, including a completed assistant reply with no Stop,
    // contradicts the immutable pre-Send baseline during negative recovery.
    if (current.length !== baseline.carriers.length) return false;
    // The final Stop/liveness/URL check follows the transcript read so a late
    // generation or redirect cannot turn a stale census into a second click.
    return await readFreshStopVisible(input.page, input.deadlineMs) === false && samePage()
      && await readLosslessOwnedComposer(input.composer, input.deadlineMs, false,
        input.markedPayload.length) === input.markedPayload && samePage();
  } catch {
    return false;
  }
}

const SERVER_CHECKED_SEND_SETTLE_MS = 30_000;
// A skipped poll cannot certify a continuous idle interval; fail closed under
// event-loop stalls or slow DOM reads without extending the settle/deadline.
const SERVER_CHECKED_MAX_SAMPLE_GAP_MS = INITIAL_POLL_MS * 3;

/** Only an existing exactly owned held Page may spend the one recovery click.
 * This uses the D45 observer for both the explicit request and the completed
 * response; no transport or listener is added and all failed reads stay unknown.
 */
async function observeExistingServerCheckedRecovery(input: {
  page: any;
  browser: any;
  composer: any;
  targetChatUrl: string;
  markedPayload: string;
  marker: string;
  baselineSnapshot?: AtomicTranscriptSnapshot;
  heldWitness?: HeldPage429Witness;
  deadlineMs: number;
}): Promise<'server_marker_present' | 'marker_absent_complete' | 'unproven'> {
  const witness = input.heldWitness;
  const expectedUuid = conversationUuidFromUrl(input.targetChatUrl);
  if (!witness || !expectedUuid || !input.baselineSnapshot?.complete) return 'unproven';
  const identity = () => !browserOrPageDefinitelyLost(input.page, input.browser)
    && getOwnTargetInfo(input.browser)?.created === true
    && !cleanupAuthorityUnprovenPages.has(input.page)
    && normalizeConversationUrl(String(input.page.url())) === input.targetChatUrl
    && readOwnedConversationIdentity(input.page, input.targetChatUrl).matched
    && Date.now() < input.deadlineMs;
  const positive = () => witness.ownSubmissionIssued() || witness.serverMarkerPresent() === true;
  if (!identity() || positive()) {
    return witness.serverMarkerPresent() ? 'server_marker_present' : 'unproven';
  }
  // Reserve a bounded same-Page GET and possible action in the original budget.
  const settleStart = Date.now();
  const settleUntil = settleStart + SERVER_CHECKED_SEND_SETTLE_MS;
  if (settleUntil + 3 * MAX_LOCAL_READ_WAIT_MS >= input.deadlineMs) return 'unproven';
  let lastSampleAt = settleStart;
  while (Date.now() < settleUntil) {
    if (!identity() || positive()
      || await readLosslessOwnedComposer(input.composer, input.deadlineMs) !== input.markedPayload
      || !await existingRetryDomGuards({
        page: input.page, browser: input.browser, composer: input.composer,
        targetChatUrl: input.targetChatUrl, markedPayload: input.markedPayload,
        marker: input.marker, baselineSnapshot: input.baselineSnapshot,
        deadlineMs: input.deadlineMs,
      })) return witness.serverMarkerPresent() ? 'server_marker_present' : 'unproven';
    // A slow read or stalled event loop could hide a transient Stop/generation.
    // Every sample must follow its predecessor within the bounded poll gap.
    const sampledAt = Date.now();
    if (sampledAt - lastSampleAt > SERVER_CHECKED_MAX_SAMPLE_GAP_MS) return 'unproven';
    lastSampleAt = sampledAt;
    if (!identity()) return 'unproven';
    const waitMs = Math.min(INITIAL_POLL_MS, settleUntil - Date.now());
    if (waitMs > 0) await sleep(input.page, waitMs);
    if (Date.now() - lastSampleAt > SERVER_CHECKED_MAX_SAMPLE_GAP_MS) return 'unproven';
  }
  if (Date.now() - lastSampleAt > SERVER_CHECKED_MAX_SAMPLE_GAP_MS
    || !identity() || positive() || Date.now() >= input.deadlineMs - 2 * MAX_LOCAL_READ_WAIT_MS
    || await readLosslessOwnedComposer(input.composer, input.deadlineMs) !== input.markedPayload
    || !await existingRetryDomGuards({
      page: input.page, browser: input.browser, composer: input.composer,
      targetChatUrl: input.targetChatUrl, markedPayload: input.markedPayload,
      marker: input.marker, baselineSnapshot: input.baselineSnapshot, deadlineMs: input.deadlineMs,
    })) return witness.serverMarkerPresent() ? 'server_marker_present' : 'unproven';
  const beforeSequence = witness.ownedGetRequestSequence();
  const getDeadline = Math.min(input.deadlineMs - MAX_LOCAL_READ_WAIT_MS,
    Date.now() + MAX_LOCAL_READ_WAIT_MS);
  try {
    const waitMs = getDeadline - Date.now();
    if (waitMs <= 0) return 'unproven';
    // The browser performs precisely one explicit same-origin GET from the
    // held Page. A returned status/body alone is NEVER authority for recovery.
    await boundedBrowserRead(
      Promise.resolve(input.page.evaluate(async (details: { uuid: string; marker: string }) => {
        const response = await fetch('/backend-api/conversations/' + details.uuid, {
          credentials: 'same-origin',
          headers: { 'x-opk-recovery-invocation': details.marker },
        });
        await response.arrayBuffer();
      }, { uuid: expectedUuid, marker: input.marker })),
      waitMs, 'recovery_owned_conversation_get_timeout',
    );
  } catch { return 'unproven'; }
  if (!identity() || positive() || witness.ownedGetRequestSequence() !== beforeSequence + 1) {
    return witness.serverMarkerPresent() ? 'server_marker_present' : 'unproven';
  }
  const expectedSequence = beforeSequence + 1;
  // The existing response callback finishes its body asynchronously. Wait
  // within the remaining original deadline; never initiate another GET.
  const resultDeadline = Math.min(input.deadlineMs - MAX_LOCAL_READ_WAIT_MS, Date.now() + MAX_LOCAL_READ_WAIT_MS);
  while (identity() && Date.now() < resultDeadline) {
    const summary = witness.latestSuccessfulGet();
    if (summary?.requestSequence === expectedSequence && summary.uuid === expectedUuid && summary.complete) {
      if (summary.markerPresent) return 'server_marker_present';
      return summary.explicitRecoveryProbe && !positive()
        ? 'marker_absent_complete' : 'unproven';
    }
    await sleep(input.page, Math.min(INITIAL_POLL_MS, resultDeadline - Date.now()));
  }
  return 'unproven';
}

async function waitForComposer(
  page: any,
  invocationDeadlineMs: number,
  useWholePreSendDeadline = false,
  observeProductWall?: (diagnostic: ReturnType<typeof classifyProductWall>) => void,
  detectAccountLoadError = false,
  observeComposer?: (state: 'absent' | 'disabled' | 'hidden' | 'not_editable' | 'ready' | 'unknown') => void,
  observeConversationWall?: (diagnostic: ProductWallDiagnostic<true>) => void,
): Promise<{ state: 'ready' } | { state: TurnState; cause: string }> {
  // Preserve the legacy two-argument helper contract used by in-process tests.
  // Committed pre-send navigations explicitly opt into the whole invocation deadline.
  const readinessDeadline = useWholePreSendDeadline
    ? invocationDeadlineMs
    : Math.min(Date.now() + COMPOSER_READINESS_WAIT_MS, invocationDeadlineMs);
  let observedFailure: 'network_changed' | 'browser_operation_timeout:locator_count' | undefined;
  while (true) {
    let remainingMs = readinessDeadline - Date.now();
    if (remainingMs <= 0) break;
    try {
      const surface = await productStatusText(page, Math.min(MAX_LOCAL_READ_WAIT_MS, remainingMs));
      const wall = classifyStateLightProductWall(surface);
      observeProductWall?.(classifyProductWall(surface));
      if ('wall_kind' in wall && (wall.wall_kind === 'conversation_load_error'
        || wall.wall_kind === 'conversation_fetch_http_429')) observeConversationWall?.(wall);
      const held429 = heldPage429Diagnostic(page);
      if (held429) {
        observeConversationWall?.(held429);
        return { state: 'rate_limit', cause: held429.wall_kind };
      }
      if (detectAccountLoadError && 'wall_kind' in wall && wall.wall_kind === 'account_load_error') {
        return { state: 'ui_contract_mismatch', cause: 'account_load_error' };
      }
      if ('wall_kind' in wall && wall.wall_kind === 'conversation_load_error') {
        return { state: 'recovery_required', cause: 'conversation_load_error' };
      }
      if (wall.state === 'recovery_required') return { state: 'recovery_required', cause: wall.cause };
    } catch {
      // Status-probe failures cannot veto the composer; the probe is advisory.
    }
    if (Date.now() >= readinessDeadline) break;
    if (await readComposerReadiness(page, readinessDeadline, observeComposer, (cause) => {
      // Preserve only witnessed transport failures; a slow/disabled composer is
      // not a network error. A later ready composer supersedes these probes.
      if (cause === 'network_changed' || observedFailure !== 'network_changed') observedFailure = cause;
    })) {
      const late429 = heldPage429Diagnostic(page);
      if (late429) {
        observeConversationWall?.(late429);
        return { state: 'rate_limit', cause: late429.wall_kind };
      }
      return { state: 'ready' };
    }
    remainingMs = readinessDeadline - Date.now();
    if (remainingMs <= 0) break;
    await sleep(page, Math.min(INITIAL_POLL_MS, remainingMs));
  }
  return { state: 'ui_contract_mismatch', cause: observedFailure ?? 'composer_unavailable' };
}

function isPlaywrightTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) return false;
  return error.name === 'TimeoutError' || /timeout/i.test(error.message);
}

async function hasBlockingPageOverlay(page: any, deadlineMs: number): Promise<boolean> {
  return (await locatorCount(page.locator(BLOCKING_PAGE_OVERLAY_SELECTOR), deadlineMs)) > 0;
}

function remainingComposerMutationMs(
  insertionDeadlineMs: number,
  invocationDeadlineMs: number,
): number {
  const now = Date.now();
  return Math.min(insertionDeadlineMs - now, invocationDeadlineMs - now);
}

async function mutateComposerOrCause(
  page: any,
  text: string,
  invocationDeadlineMs: number,
  insertionContext?: {
    insertionDeadlineMs?: number;
    diagnostic?: ComposerMutationDiagnosticV1;
  },
  beforeAction?: () => void,
): Promise<PreSendComposerFailureCause | null> {
  const composer = page.locator(COMPOSER_SELECTOR);
  const insertionStart = Date.now();
  const insertionBudgetMs = deriveComposerInsertionBudgetMs(text);
  // The line estimate is diagnostic only. Both fill() timeouts, including a
  // single large line, use the remaining finite invocation deadline below.
  const insertionDeadlineMs = invocationDeadlineMs;
  if (insertionContext) insertionContext.insertionDeadlineMs = insertionDeadlineMs;
  const exhausted = (branch: ComposerMutationDiagnosticV1['branch']): PreSendComposerFailureCause => {
    if (insertionContext) {
      const now = Date.now();
      insertionContext.diagnostic = {
        branch,
        insertionBudgetMs,
        textLength: text.length,
        elapsedMs: Math.max(0, now - insertionStart),
        remainingInvocationMs: Math.max(0, invocationDeadlineMs - now),
      };
    }
    return 'composer_mutation_budget_exhausted';
  };
  if (!(await readComposerReadiness(page, insertionDeadlineMs))) {
    // A late readiness read must not open another browser operation after
    // the insertion/invocation budget has expired.
    if (remainingComposerMutationMs(insertionDeadlineMs, invocationDeadlineMs) <= 0) {
      return exhausted('readiness_before_click');
    }
    // Distinguish proven absence from a present-but-unready node only when
    // classifying failure, not as a veto on the ordinary click/fill attempt.
    let composerAbsent = false;
    try {
      composerAbsent = await locatorCount(composer, invocationDeadlineMs, false, true) === 0;
    } catch {
      return exhausted('readiness_before_click');
    }
    try {
      let actionBudgetMs = remainingComposerMutationMs(insertionDeadlineMs, invocationDeadlineMs);
      if (actionBudgetMs <= 0) return exhausted('budget_before_click');
      beforeAction?.();
      await composer.click({ timeout: actionBudgetMs });
      actionBudgetMs = remainingComposerMutationMs(insertionDeadlineMs, invocationDeadlineMs);
      if (actionBudgetMs <= 0) return exhausted('budget_before_fill');
      beforeAction?.();
      await composer.fill(text, { timeout: actionBudgetMs });
      // Verify the complete draft even when readiness recovered during fill.
      if (await readComposerReadiness(page, invocationDeadlineMs)) {
        return await composerPayloadMatchesBeforeSend(composer, text, invocationDeadlineMs)
          ? null : composerPayloadFailureCause(invocationDeadlineMs);
      }
    } catch (error) {
      if (error instanceof Error && (error.message === 'conversation_fetch_http_429'
        || (error.message === 'rate_limit' && heldPage429Diagnostic(page)?.http_status === 429)
        || error.message === 'account_cooldown_active')) throw error;
      // The mutation was attempted; classify from the pre-attempt presence proof.
    }
    return composerAbsent ? 'composer_unavailable' : exhausted('readiness_before_click');
  }

  try {
    let actionBudgetMs = remainingComposerMutationMs(insertionDeadlineMs, invocationDeadlineMs);
    if (actionBudgetMs <= 0) return exhausted('budget_before_click');
    beforeAction?.();
    await composer.click({ timeout: actionBudgetMs });
    if (Date.now() >= insertionDeadlineMs) return exhausted('after_click');

    actionBudgetMs = remainingComposerMutationMs(insertionDeadlineMs, invocationDeadlineMs);
    if (actionBudgetMs <= 0) return exhausted('budget_before_fill');
    if (!(await readComposerReadiness(page, insertionDeadlineMs))) {
      return exhausted('readiness_before_fill');
    }
    actionBudgetMs = remainingComposerMutationMs(insertionDeadlineMs, invocationDeadlineMs);
    if (actionBudgetMs <= 0) return exhausted('budget_before_fill2');
    beforeAction?.();
    await composer.fill(text, { timeout: actionBudgetMs });
    if (Date.now() >= invocationDeadlineMs) return 'composer_mutation_budget_exhausted';
    return await composerPayloadMatchesBeforeSend(composer, text, invocationDeadlineMs)
      ? null : composerPayloadFailureCause(invocationDeadlineMs);
  } catch (error) {
    if (error instanceof Error && (error.message === 'conversation_fetch_http_429'
      || (error.message === 'rate_limit' && heldPage429Diagnostic(page)?.http_status === 429)
      || error.message === 'account_cooldown_active')) throw error;
    if (
      isPlaywrightTimeoutError(error)
      && Date.now() < invocationDeadlineMs
      && await hasBlockingPageOverlay(page, invocationDeadlineMs)
    ) {
      return 'blocking_page_overlay';
    }
    return 'composer_mutation_budget_exhausted';
  }
}

async function createDedicatedTurnPage(
  browser: any,
  operationBudget: TurnOperationBudget,
): Promise<any> {
  const contexts = browser.contexts();
  if (contexts.length !== 1) throw new Error('ui_contract_mismatch:context_count');
  const waitMs = operationBudget.clampOperationWaitMs();
  if (waitMs <= 0) throw new BrowserOperationTimeoutError('new_page');
  const pagePromise = contexts[0].newPage();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      pagePromise,
      new Promise<any>((_, reject) => {
        timer = setTimeout(() => reject(new BrowserOperationTimeoutError('new_page')), waitMs);
      }),
    ]);
  } catch (error) {
    pagePromise
      .then((latePage: any) => abandonLatePageHandle(latePage, RESOURCE_CLEANUP_BOUND_MS))
      .catch(() => {});
    throw error;
  } finally {
    if (timer) clearTimeout(timer);
  }
}

/**
 * Reloading a conversation whose last reply ended on a recovery banner makes
 * ChatGPT show Stop for ~10 minutes without generating, so an existing-chat
 * turn continues in a tab already open on that conversation.
 */
type ConversationPageLookup = {
  readonly page?: any;
  readonly contextUsable: boolean;
};

async function findOpenConversationPage(
  browser: any, config: BrowserConfig,
): Promise<ConversationPageLookup> {
  if (config.newChat || !config.chatUrl) return { contextUsable: false };
  const target = normalizeConversationUrl(config.chatUrl);
  const contexts = browser.contexts();
  const contextUsable = contexts.length === 1 && typeof contexts[0]?.newPage === 'function';
  if (contexts.length !== 1 || typeof contexts[0].pages !== 'function') return { contextUsable };
  const candidates = (contexts[0].pages() as any[]).filter((candidate) => {
    try { return !candidate.isClosed?.() && ownedConversationIdentityMatches(String(candidate.url()), target); }
    catch { return false; }
  });
  if (candidates.length > 1) throw new Error('ui_contract_mismatch:ambiguous_conversation_targets');
  // The filtered CDP connection already pins one target ID. Existing Stop,
  // marker and exact-conversation checks still gate Send on that Page.
  return { page: candidates[0], contextUsable };
}

async function selectConversationPage(
  browser: any,
  chromium: { connectOverCDP: (endpoint: string, options?: { timeout?: number }) => Promise<any> },
  config: BrowserConfig,
  operationBudget: TurnOperationBudget,
  deadlineMs = Date.now() + operationBudget.clampOperationWaitMs(),
): Promise<{ browser: any; page: any | undefined }> {
  const binding = getOwnTargetInfo(browser);
  if (!binding) throw new Error('ui_contract_mismatch:own_target_attachment_required');
  const contexts = browser.contexts();
  if (binding.created) {
    // Fresh/zero-match fallback target was allocated by this invocation before
    // Playwright bootstrap, never adopted from a pre-existing matching URL.
    if (contexts.length !== 1 || contexts[0].pages().length !== 1) {
      throw new Error('ui_contract_mismatch:own_page_unavailable');
    }
    return { browser, page: contexts[0].pages()[0] };
  }
  let lookup = await findOpenConversationPage(browser, config);
  if (lookup.page) {
    if (typeof lookup.page === 'object') cleanupAuthorityUnprovenPages.add(lookup.page);
    return { browser, page: lookup.page };
  }
  if (lookup.contextUsable) throw new Error('ui_contract_mismatch:own_target_identity_changed');

  // A broken context may reconnect only to the same pinned ID, never another
  // exact-URL tab; the full invocation budget still controls the reconnect.
  await releaseCdpBrowser(browser, Math.min(RESOURCE_CLEANUP_BOUND_MS, operationBudget.clampOperationWaitMs()));
  const attached = await attachOwnTarget(chromium, {
    mode: 'own-target',
    cdp: config.cdp,
    deadlineMs,
    cleanupBudgetMs: RESOURCE_CLEANUP_BOUND_MS,
    chatUrl: config.chatUrl,
    newChat: false,
    pinnedTargetId: binding.targetId,
  });
  lookup = await findOpenConversationPage(attached.browser, config);
  if (!lookup.page) {
    await releaseCdpBrowser(attached.browser, RESOURCE_CLEANUP_BOUND_MS);
    throw new Error('ui_contract_mismatch:own_target_identity_changed');
  }
  if (typeof lookup.page === 'object') cleanupAuthorityUnprovenPages.add(lookup.page);
  return { browser: attached.browser, page: lookup.page };
}

async function navigateOwnedTurnPage(
  page: any,
  config: BrowserConfig,
  navigation: StateLightNavigationCounter,
  invocationDeadlineMs: number,
  beforeGoto?: () => void,
): Promise<void> {
  const target = config.newChat
    ? projectConversationPrefix(config.projectUrl ?? '')
    : normalizeConversationUrl(config.chatUrl ?? '');
  if (!target) throw new Error('ui_contract_mismatch:target_required');
  const remainingMs = invocationDeadlineMs - Date.now();
  if (remainingMs <= 0) throw new BrowserOperationTimeoutError('navigation');
  beforeGoto?.();
  navigation.recordGoto();
  await page.goto(target, {
    waitUntil: 'commit',
    timeout: Math.min(STATE_LIGHT_NAVIGATION_TIMEOUT_MS, remainingMs),
  });
  if (!config.newChat && !ownedConversationIdentityMatches(page.url(), target)) {
    throw new Error('ui_contract_mismatch:conversation_redirect');
  }
}

export type OwnedConversationIdentity = {
  matched: boolean;
  /** Normalized bound conversation URL; the only locator a redirect result may expose. */
  targetUrl?: string;
  targetUuid?: string;
  pageUuid?: string;
  pageUrl?: string;
};

export function readOwnedConversationIdentity(page: any, targetChatUrl: string): OwnedConversationIdentity {
  const targetUuid = conversationUuidFromUrl(targetChatUrl);
  let targetUrl: string | undefined;
  try { targetUrl = normalizeConversationUrl(targetChatUrl); } catch { /* target stays unnamed */ }
  let pageUrl: string | undefined;
  try {
    pageUrl = normalizeConversationUrl(String(page.url()));
  } catch {
    return { matched: false, ...(targetUrl ? { targetUrl } : {}), targetUuid, pageUuid: undefined, pageUrl };
  }
  const pageUuid = conversationUuidFromUrl(pageUrl);
  return {
    matched: ownedConversationIdentityMatches(pageUrl, targetChatUrl),
    ...(targetUrl ? { targetUrl } : {}),
    targetUuid,
    pageUuid,
    pageUrl,
  };
}

/** AC12 only: UUID equality never grants destructive close after a route change. */
function ownedPreSendFetch429ExactRoute(page: any, expectedUrl: string): boolean {
  try {
    return normalizeConversationUrl(String(page.url())) === normalizeConversationUrl(expectedUrl);
  } catch {
    return false;
  }
}

function returnOwnedConversationIdentityMismatch(
  identity: OwnedConversationIdentity,
  page: any,
  browser: any,
  invocationId: string,
  profileKey: string,
  sendCount: number,
  pollCount: number,
  navigation: StateLightNavigationCounter,
  incidents: BrowserIncident[],
  journalWriteFailed: boolean,
  incident: (eventClass: string, symptom: string, action?: string) => void,
  afterSend: boolean,
  boundTarget?: BoundGithubTarget,
): TurnRunOutcome {
  // AC4: a readable page URL that is not the bound conversation is a positive redirect,
  // reported as conversation_unavailable. The foreign URL is never exposed as the locator
  // and its transcript is never read; an unreadable URL keeps the generic mismatch cause.
  const redirected = identity.pageUrl !== undefined;
  incident(
    'conversation_identity_mismatch',
    'owned_conversation_identity_mismatch',
    afterSend ? 'retain_owned_page_no_resend' : 'return_local_error',
  );
  return {
    page,
    browser,
    // A mismatched identity is observed foreign UI, not authority to close the held Page.
    ownershipForfeited: true,
    cleanupAction: 'preserve',
    result: compactResult(
      'ui_contract_mismatch',
      'invocation',
      redirected ? 'conversation_unavailable' : 'owned_conversation_identity_mismatch',
      invocationId,
      profileKey,
      sendCount,
      pollCount,
      navigation,
      incidents,
      redirected
        ? {
          ...(identity.targetUrl ? { conversation_id: identity.targetUrl } : {}),
          next_action: conversationUnavailableNextAction(boundTarget),
        }
        : {
          ...(identity.pageUrl ? { conversation_id: identity.pageUrl } : {}),
        },
      journalWriteFailed,
    ),
  };
}

function hasPostSendTranscript(messages: readonly PageMessage[], baselineCount: number): boolean {
  return messages.length > baselineCount;
}

function returnOwnedConversationRenderMismatch(
  page: any,
  browser: any,
  invocationId: string,
  profileKey: string,
  sendCount: number,
  pollCount: number,
  navigation: StateLightNavigationCounter,
  incidents: BrowserIncident[],
  journalWriteFailed: boolean,
  incident: (eventClass: string, symptom: string, action?: string) => void,
): TurnRunOutcome {
  incident(
    'conversation_render_mismatch',
    'owned_conversation_render_mismatch',
    'retain_owned_page_no_resend',
  );
  return {
    page,
    browser,
    result: compactResult(
      'ui_contract_mismatch',
      'invocation',
      'owned_conversation_render_mismatch',
      invocationId,
      profileKey,
      sendCount,
      pollCount,
      navigation,
      incidents,
      {
        ...(pageConversationUrl(page) ? { conversation_id: pageConversationUrl(page) } : {}),
      },
      journalWriteFailed,
    ),
  };
}

function pageConversationUrl(page: any): string | undefined {
  try {
    const url = normalizeConversationUrl(String(page.url()));
    return isSupportedChatGptConversationUrl(url) ? url : undefined;
  } catch {
    return undefined;
  }
}

function browserOrPageDefinitelyLost(page: any, browser: any): boolean {
  if (!page) return true;
  try {
    if (typeof page.isClosed === 'function' && page.isClosed() === true) return true;
  } catch {
    // Probe failure is not proof of loss.
  }
  try {
    if (browser && typeof browser.isConnected === 'function' && browser.isConnected() === false) return true;
  } catch {
    // Probe failure is not proof of loss.
  }
  return false;
}

/**
 * Positive, read-only fetch-loss evidence on the invocation-created Page.
 * Both root and project local-ID routes are supported; a project route must
 * match the configured project before either recovery or destructive cleanup.
 */
async function ownedLocalFetchFailureVisibleOnPage(
  targetPage: any,
  projectUrl: string,
  deadlineMs: number,
  expectedUrl?: string,
): Promise<boolean> {
  try {
    if (deadlineMs <= Date.now()) return false;
    const observedUrl = String(targetPage.url());
    if (expectedUrl !== undefined && observedUrl !== expectedUrl) return false;
    const local = new URL(observedUrl);
    const project = new URL(projectUrl);
    const localRoute = /^\/(?:g\/(g-p-[^/]+)\/)?c\/local-chatgpt(?::|%3a)[a-z0-9-]+$/iu.exec(local.pathname);
    if (!localRoute || local.origin !== project.origin || local.username || local.password
      || (localRoute[1] && !projectSurfaceUrlsEquivalent(
        `${local.origin}/g/${localRoute[1]}`, projectUrl,
      ))) return false;
    // Read only this Page, within one absolute deadline. Never click Retry.
    if (await locatorCount(targetPage.getByText('Failed to fetch', { exact: true }), deadlineMs) <= 0
      || await locatorCount(targetPage.getByRole('button', { name: 'Retry', exact: true }), deadlineMs) <= 0) return false;
    return Date.now() < deadlineMs && String(targetPage.url()) === observedUrl;
  } catch {
    return false;
  }
}

function renderedPayloadMatches(actual: string | undefined, expected: string): boolean {
  return actual !== undefined && actual.replace(/\s+/gu, '') === expected.replace(/\s+/gu, '');
}

/** Compare and clear in one browser-side task, never a stale read followed
 * by a separate fill. An unknown ProseMirror representation is not authority
 * to destroy a shared or foreign draft. */
async function conditionalClearOwnedComposerDraft(
  page: any, exactPayload: string, deadlineMs: number, expectedPageUrl?: string,
): Promise<boolean> {
  const waitMs = Math.min(MAX_LOCAL_READ_WAIT_MS, deadlineMs - Date.now());
  if (!exactPayload || waitMs <= 0) return false;
  const composer = page?.locator?.(COMPOSER_SELECTOR);
  if (typeof composer?.evaluate !== 'function') return false;
  // This process-local literal is never reconstructed from the durable marker.
  // Route and exact DOM contents are rechecked IN the modifying evaluation.
  const guard: { payload: string; pageUrl?: string; selector: string } = {
    payload: exactPayload, ...(expectedPageUrl ? { pageUrl: expectedPageUrl } : {}),
    selector: COMPOSER_SELECTOR,
  };
  try {
    return await boundedBrowserRead(
      Promise.resolve(composer.evaluate((element: HTMLElement, guarded: typeof guard) => {
        if (!element.isConnected || !element.isContentEditable) return false;
        const doc = element.ownerDocument;
        // The real DOM always provides a Document. An intentionally minimal
        // pure-unit element may omit it; without a route claim its raw exact
        // double-view clear is safe to test and never used to authorize Page.close.
        if (!doc) {
          if (guarded.pageUrl || element.textContent !== guarded.payload
            || element.innerText !== guarded.payload) return false;
          element.textContent = '';
          return element.textContent === '' && element.innerText === '';
        }
        if (guarded.pageUrl && doc.defaultView?.location?.href !== guarded.pageUrl) return false;
        // Unique editor is checked INSIDE the single modifying evaluation;
        // a separate Playwright count before it would be a stale owner read.
        if (typeof doc.querySelectorAll !== 'function') return false;
        const editors = doc.querySelectorAll(guarded.selector);
        if (editors.length !== 1 || editors[0] !== element) return false;
        const view = doc.defaultView;
        if (!view) return false;
        const visible = (el: HTMLElement): boolean => {
          for (let ancestor: HTMLElement | null = el; ancestor; ancestor = ancestor.parentElement) {
            if (ancestor.getAttribute?.('hidden') != null || ancestor.getAttribute?.('aria-hidden') === 'true'
              || ancestor.hasAttribute?.('inert') || ancestor.getAttribute?.('contenteditable') === 'false') return false;
            const style = view.getComputedStyle(ancestor);
            if (!style || style.display === 'none' || style.visibility === 'hidden'
              || style.visibility === 'collapse') return false;
          }
          return true;
        };
        if (!visible(element)) return false;
        const box = element.getBoundingClientRect?.();
        if (!box || !(box.width > 0 && box.height > 0) || !element.getClientRects?.().length) return false;
        let literal: string | undefined;
        if (element.classList?.contains('ProseMirror')) {
          const parts: string[] = [];
          let nodes = 0;
          let length = 0;
          const append = (value: string): boolean => {
            length += value.length;
            if (length > guarded.payload.length) return false;
            parts.push(value);
            return true;
          };
          const visit = (node: Node, depth: number, trailing: boolean): boolean => {
            if (++nodes > 20_000 || depth > 32) return false;
            if (node.nodeType === 3) return append(node.nodeValue ?? '');
            if (node.nodeType !== 1) return false;
            const child = node as HTMLElement;
            if (!visible(child)) return false;
            if (child.tagName === 'BR') {
              if (child.childNodes.length !== 0) return false;
              return child.classList.contains('ProseMirror-trailingBreak') ? trailing : append('\n');
            }
            if (!(child.tagName === 'P' && depth === 1)
              && !['A', 'SPAN', 'CODE', 'STRONG', 'EM', 'B', 'I', 'S', 'U'].includes(child.tagName)) return false;
            for (let i = 0; i < child.childNodes.length; i++) {
              if (!visit(child.childNodes[i]!, depth + 1,
                child.tagName === 'P' && i === child.childNodes.length - 1)) return false;
            }
            return true;
          };
          if (element.childNodes.length === 0 || element.childNodes.length > 20_000) return false;
          for (let i = 0; i < element.childNodes.length; i++) {
            const child = element.childNodes[i]!;
            if (child.nodeType !== 1 || (child as HTMLElement).tagName !== 'P'
              || (i > 0 && !append('\n')) || !visit(child, 1, false)) return false;
          }
          literal = parts.join('');
        } else {
          literal = element.textContent === element.innerText
            ? element.textContent ?? undefined : undefined;
        }
        if (literal !== guarded.payload) return false;
        element.textContent = '';
        return element.textContent === '' && element.innerText === '';
      }, guard)),
      waitMs, 'conditional_owned_composer_clear_timeout',
    ) === true;
  } catch {
    return false;
  }
}

async function clearFreshComposerDraft(page: any): Promise<void> {
  try {
    await boundedBrowserRead(page.locator(COMPOSER_SELECTOR).fill('', { timeout: MAX_LOCAL_READ_WAIT_MS }),
      MAX_LOCAL_READ_WAIT_MS, 'fresh_composer_clear_timeout');
  } catch { /* Best-effort cleanup must not hide the pre-send failure. */ }
}

export const __testFreshSend = { renderedPayloadMatches, clearFreshComposerDraft };

async function runTurn(
  args: ParsedTurnArgs,
  recoveryHooks: StateLightRecoveryHooks = {},
  entryLivenessHeartbeat = false,
  heartbeatSchedulerReady?: (scheduler: TurnScopedHeartbeatScheduler) => void,
  freshCleanup?: FreshComposerCleanupContext,
): Promise<TurnRunOutcome> {
  let diagnostic: ProductWallDiagnostic<true> = { wall_kind: 'none', matched_text: 'none', matched_selector: 'none' };
  freshCleanup ??= {};
  try {
    const outcome = await runTurnCore(args, recoveryHooks, entryLivenessHeartbeat, heartbeatSchedulerReady, (value) => {
      if (value.wall_kind === 'account_load_error') diagnostic = value;
      else if (value.http_status === 429) {
        if (diagnostic.wall_kind !== 'account_load_error') diagnostic = value;
      } else if (diagnostic.http_status !== 429 && diagnostic.wall_kind !== 'account_load_error'
        && (value.wall_kind !== 'none' || value.matched_text !== 'none')) diagnostic = value;
    }, freshCleanup);
    // A historical 429 is cooldown evidence, not a verdict on the original
    // positively created target's *current* close ownership. Recovered,
    // selected-existing and unproven Pages still fail closed.
    const knownCreatedOriginal = Boolean(outcome.page
      && outcome.page === freshCleanup.originalCreatedPage
      && getOwnTargetInfo(outcome.browser)?.created === true);
    const ownNotSentFetch429 = outcome.ownedPreSendFetch429Page === outcome.page
      && outcome.result.state === 'rate_limit'
      && outcome.result.cause === 'conversation_fetch_http_429'
      && outcome.result.send_count === 0 && outcome.result.send_attempted !== true;
    if (outcome.page && typeof outcome.page === 'object' && !ownNotSentFetch429
      && !knownCreatedOriginal
      && (diagnostic.http_status === 429 || diagnostic.wall_kind === 'conversation_load_error'
        || outcome.result.cause === 'account_cooldown_active')) {
      revokeCleanupAuthority(outcome.page);
    }
    return {
      ...outcome,
      result: {
        ...outcome.result,
        product_wall_diagnostic: diagnostic,
        ...(freshCleanup.predecessorCleanupStatus
          ? { predecessor_cleanup_status: freshCleanup.predecessorCleanupStatus,
            ...(freshCleanup.predecessorTargetId ? { predecessor_target_id: freshCleanup.predecessorTargetId } : {}) }
          : {}),
      },
    };
  } finally {
    try {
      if (freshCleanup.page && !freshCleanup.sendAttempted
        && diagnostic.http_status !== 429
        && isBlankProjectSurfaceUrl(String(freshCleanup.page.url()), freshCleanup.projectUrl ?? '')) {
        if (!cleanupAuthorityUnprovenPages.has(freshCleanup.page)
          && typeof freshCleanup.markedPayload === 'string'
          && freshCleanup.markedPayload.length > 0
          && await readFreshStopVisible(freshCleanup.page, Date.now() + MAX_LOCAL_READ_WAIT_MS) === false
          && isBlankProjectSurfaceUrl(String(freshCleanup.page.url()), freshCleanup.projectUrl ?? '')) {
          await conditionalClearOwnedComposerDraft(
            freshCleanup.page, freshCleanup.markedPayload, Date.now() + MAX_LOCAL_READ_WAIT_MS,
            String(freshCleanup.page.url()),
          );
        }
      }
    } catch {
      // A lost page must not hide the original pre-send result.
    }
  }
}

async function runTurnCore(
  args: ParsedTurnArgs,
  recoveryHooks: StateLightRecoveryHooks,
  entryLivenessHeartbeat: boolean,
  heartbeatSchedulerReady: ((scheduler: TurnScopedHeartbeatScheduler) => void) | undefined,
  onProductWallDiagnostic: (diagnostic: ProductWallDiagnostic<true>) => void,
  freshCleanup?: FreshComposerCleanupContext,
): Promise<TurnRunOutcome> {
  rejectUnknownOptions(args, [
    'profile',
    'cdp',
    'input',
    'output',
    'chat-url',
    'new-chat',
    'project-url',
    'timeout-ms',
    'poll-ms',
    'invocation-id',
    'predecessor-invocation-id',
    'predecessor-attempt-identity',
    'bound-issue',
    'repo',
    'pr',
  ]);
  const invocationId = stringOption(args, 'invocation-id') ?? '';
  const previousInvocation = stringOption(args, 'predecessor-invocation-id');
  const previousAttempt = stringOption(args, 'predecessor-attempt-identity');
  const boundIssueOption = stringOption(args, 'bound-issue');
  let githubBaselineRecorded = false;
  let profileKey = 'profile-unresolved';
  let browser: any;
  let page: any;
  let sendCount = 0;
  let refusedCooldownUntil: number | undefined;
  let attachAttempts = 0;
  let createdAttachFailureCleanup: 'confirmed' | 'unconfirmed' | undefined;
  let createdAttachFailureTargetId: string | undefined;
  let pollCount = 0;
  const navigation = new StateLightNavigationCounter();
  let journalWriteFailed = false;
  const incidents: BrowserIncident[] = [];
  let afterSend = false;
  let sendAttempted = false;
  let ownedStopDeliveryObserved = false;
  let deliveryProofPendingRecovery = false;
  let ownershipForfeited = false;
  let invocationCreatedExistingChatPage: any;
  let invocationCreatedExistingChatUrl: string | undefined;
  let cancellationReceiptEmitted = false;
  let heartbeatScheduler: TurnScopedHeartbeatScheduler | undefined;
  let heartbeatPhase: BrowserTurnLivenessPhase = 'admitted_pre_send';
  let heartbeatDecision: PageObservationDecision = { state: 'waiting' };
  let heartbeatStableReads = 0;
  let heartbeatCompletionReady = false;
  let heartbeatLastReply = '';
  let prAuthorBinding: PrAuthorBinding | undefined;
  /** Fresh REST head captured immediately before this invocation's dispatch (in memory only). */
  let prAuthorSendHead: PrAuthorHeadObservation | undefined;
  let prAuthorClaimPassed = false;
  let prAuthorNextHeadPollAt = 0;
  /** The trusted original-bound GitHub target from this launch's exact selectors, or none. */
  const boundGithubTarget = (): BoundGithubTarget | undefined => {
    if (prAuthorBinding) return { kind: 'pr', repo: prAuthorBinding.repo, number: prAuthorBinding.pr };
    try {
      const issue = parseBoundIssueSelector(boundIssueOption);
      return issue ? { kind: 'issue', repo: issue.repo, number: issue.issue } : undefined;
    } catch {
      return undefined;
    }
  };

  const setHeartbeatPhase = (phase: BrowserTurnLivenessPhase, pulse = true): void => {
    heartbeatPhase = phase;
    if (pulse) heartbeatScheduler?.pulse();
  };

  const incident = (
    eventClass: string,
    symptom: string,
    action?: string,
    composerMutationDiagnostic?: ComposerMutationDiagnosticV1,
  ): void => {
    const ok = recordIncident(
      incidents,
      {
        eventClass,
        symptom,
        ...(action ? { action } : {}),
        ...(composerMutationDiagnostic ? { composerMutationDiagnostic } : {}),
      },
      invocationId,
      navigation.snapshot(),
    );
    if (!ok) journalWriteFailed = true;
  };

  let preSendComposerState = 'not_probed';
  let observedProductErrorText = '';
  let held429Witness: HeldPage429Witness | undefined;
  let held429Page: any;
  let ownSubmissionEverIssued = false;
  signalSubmissionWitness = () => ownSubmissionEverIssued
    || (held429Witness ? held429Witness.ownSubmissionIssued() : undefined);
  const preSendPageRoute = (): string => {
    try {
      const url = new URL(String(page.url()));
      // No private chat/project IDs, query, fragment or authentication in logs.
      const path = url.pathname.includes('/c/') ? '/g/<project>/c/<conversation>'
        : url.pathname.includes('/g/') ? '/g/<project>' : '/';
      return url.origin + path;
    } catch { return 'unavailable'; }
  };
  const preSendDiagnostic = (cause: string): void => {
    incident('pre_send_surface_diagnostic',
      `${cause};composer=${preSendComposerState};url=${preSendPageRoute()};product_error=${observedProductErrorText.slice(0, 160)}`,
      'return_local_error');
  };
  const observeProductWall = (wall: StateLightObservedWall): void => {
    const witnessed = heldPage429Diagnostic(page);
    const isAccountHeading = 'wall_kind' in wall && wall.wall_kind === 'account_load_error';
    const hasConversationHeading = 'wall_kind' in wall
      && (wall.wall_kind === 'conversation_load_error'
        || wall.wall_kind === 'conversation_fetch_http_429')
      && wall.matched_text !== 'none';
    const value = witnessed && !isAccountHeading
      ? { ...witnessed,
        matched_text: hasConversationHeading ? wall.matched_text : witnessed.matched_text,
        matched_selector: hasConversationHeading ? wall.matched_selector : witnessed.matched_selector }
      : wall;
    if (!('wall_kind' in value) || (value.matched_text === 'none' && value.wall_kind === 'none')) return;
    if (value.matched_text !== 'none') {
      observedProductErrorText = value.matched_text.replace(/\s+/gu, ' ').slice(0, 160);
    }
    onProductWallDiagnostic(value);
    if (value.wall_kind !== 'none') {
      try { recordProductWallAdvisory(profileKey, value, invocationId); } catch { /* advisory I/O is fail-open */ }
    }
  };
  const attachHeld429 = (heldPage: any, ownedChatUrl?: string): void => {
    ownSubmissionEverIssued ||= held429Witness?.ownSubmissionIssued() === true;
    held429Witness?.dispose();
    held429Page = heldPage;
    held429Witness = observeHeldPageConversation429(heldPage, ownedChatUrl, (observed) => {
      const published = publishWitnessedStateLight429(profileKey);
      if (published.diagnostic) {
        incident('shared_account_cooldown_diagnostic', published.diagnostic, 'fail_open');
      }
      onProductWallDiagnostic({ ...observed, matched_text: 'none', matched_selector: 'none' });
    });
  };
  const beforeBrowserAction = (): void => {
    const owned429 = heldPage429Diagnostic(page);
    if (owned429) {
      onProductWallDiagnostic(owned429);
      throw new Error(owned429.wall_kind);
    }
    const cooldown = readStateLightAccountCooldown(profileKey);
    if (cooldown.diagnostic) {
      incident('shared_account_cooldown_diagnostic', cooldown.diagnostic, 'fail_open');
    }
    if (cooldown.active) throw new Error('account_cooldown_active');
  };
  // Fresh preparation owns its internal goto. Intercept its existing counter hook
  // immediately before that goto without modifying the excluded helper module.
  const ownedPreSendFetch429CleanupFields = (
    state: TurnState, cause: string,
  ): Pick<TurnRunOutcome, 'ownedPreSendFetch429Page' | 'ownedPreSendFetch429Url'> => (
    state === 'rate_limit' && cause === 'conversation_fetch_http_429'
    && held429Witness?.current()?.wall_kind === 'conversation_fetch_http_429'
    && held429Witness.current()?.http_status === 429
    && !afterSend && !sendAttempted && sendCount === 0
    && !ownershipForfeited && page === invocationCreatedExistingChatPage
    && Boolean(invocationCreatedExistingChatUrl)
    && !cleanupAuthorityUnprovenPages.has(page)
    && !browserOrPageDefinitelyLost(page, browser)
    && ownedPreSendFetch429ExactRoute(page, invocationCreatedExistingChatUrl!)
      ? { ownedPreSendFetch429Page: page, ownedPreSendFetch429Url: invocationCreatedExistingChatUrl }
      : {}
  );
  // #2854: one invocation-local pre-Send remedial reload/goto allowance shared by the incumbent
  // remedies, fresh-preparation gotos and the C4 reload. Initial intended opening and passive
  // hydration cost nothing.
  const remedialNavigation = { incumbent: false, c4: false, initialGotoCount: 0 };
  const remedialNavigationUsed = (): boolean => remedialNavigation.incumbent || remedialNavigation.c4
    || navigation.snapshotGoto() > remedialNavigation.initialGotoCount;
  const guardedFreshPreparationNavigation = new Proxy(navigation, {
    get(target, property, receiver) {
      if (property === 'recordGoto') return () => {
        if (!sendAttempted && sendCount === 0 && remedialNavigationUsed()) {
          throw new Error('fresh_conversation_surface_unavailable:remedial_navigation_used');
        }
        beforeBrowserAction();
        target.recordGoto();
        held429Witness?.beforeNavigation();
      };
      return Reflect.get(target, property, receiver);
    },
  });

  try {
    if (!invocationId) throw new Error('input_invalid:invocation_id_required');
    if ([previousInvocation, previousAttempt].some((value) => Boolean(value))
      && (!previousInvocation || !previousAttempt || previousInvocation === invocationId)) {
      throw new Error('input_invalid:exact_predecessor_selector_required');
    }
    const baseConfig = browserConfig(args);
    // Fixable pre-SEND refusal before any profile key, legacy key, observation or state allocation.
    const profileError = absoluteProfilePathError(baseConfig.profile);
    if (profileError) {
      incident('input_invalid', PROFILE_ABSOLUTE_REQUIRED_CODE, 'return_local_error');
      return {
        result: compactResult(
          'input_invalid', 'invocation', `${PROFILE_ABSOLUTE_REQUIRED_CODE}:${profileError}`,
          invocationId, 'profile-unresolved', 0, pollCount, navigation, incidents,
          { next_action: PROFILE_ABSOLUTE_NEXT_STEP }, journalWriteFailed,
        ),
      };
    }
    if (baseConfig.timeoutMs > STATE_LIGHT_MAX_TIMEOUT_MS) {
      incident('input_invalid', 'timeout_ms_exceeds_maximum', 'return_local_error');
      return {
        result: compactResult(
          'input_invalid',
          'invocation',
          'timeout_ms_exceeds_maximum',
          invocationId,
          configuredProfileKey(baseConfig.profile, baseConfig.cdp),
          0,
          pollCount,
          navigation,
          incidents,
          {},
          journalWriteFailed,
        ),
      };
    }
    profileKey = configuredProfileKey(baseConfig.profile, baseConfig.cdp);
    const prAuthorPair = parsePrAuthorBindingPair(stringOption(args, 'repo'), stringOption(args, 'pr'));
    if (prAuthorPair.error) {
      incident('input_invalid', prAuthorPair.error, 'return_local_error');
      return {
        result: compactResult(
          'input_invalid', 'invocation', prAuthorPair.error,
          invocationId, profileKey, 0, pollCount, navigation, incidents,
          { next_action: 'Pass both --repo <owner/repo> and --pr <number> for a PR author, or neither for Issue-author and reviewer turns.' },
          journalWriteFailed,
        ),
      };
    }
    prAuthorBinding = prAuthorPair.binding;
    if (!baseConfig.newChat && baseConfig.chatUrl
      && definitelyMalformedChatTarget(baseConfig.chatUrl)) {
      incident('invocation_blocker', 'chat_not_found', 'return_local_error');
      return {
        result: compactResult(
          'ui_contract_mismatch', 'invocation', 'chat_not_found',
          invocationId, profileKey, 0, pollCount, navigation, incidents, {},
          journalWriteFailed,
        ),
      };
    }
    const snapshot = readStableInput(requireOption(args, 'input'));
    const destination = destinationIdentity(requireOption(args, 'output'));
    const config = baseConfig;
    const marker = generateOwnedPromptMarker();
    admitStateLightTurnObservation({ profileKey, invocationId, marker });
    const invocationStartedAt = Date.now();
    const invocationDeadlineMs = invocationStartedAt + config.timeoutMs;
    // One absolute fresh-Send budget, shared by early URL landing, post-send
    // observation, bounded Page/CDP cleanup and terminal emission.
    const freshUnboundReturnByMs = invocationDeadlineMs
      - RESOURCE_CLEANUP_BOUND_MS - 15_000 - 2_000;
    const invocationBudget = createTurnOperationBudget(config.timeoutMs, invocationStartedAt);
    if (entryLivenessHeartbeat) {
      const livenessTiming = resolveBrowserTurnLivenessTiming();
      heartbeatScheduler = startTurnScopedHeartbeatScheduler({
        timing: livenessTiming,
        emit: () => emit(buildObservationHeartbeat(
          heartbeatDecision,
          heartbeatStableReads,
          pollCount,
          heartbeatCompletionReady,
          heartbeatLastReply,
          heartbeatPhase,
        )),
      });
      heartbeatSchedulerReady?.(heartbeatScheduler);
    }
    if (!config.newChat && config.chatUrl) {
      transitionStateLightTurnObservation({
        profileKey,
        invocationId,
        phase: 'prepared',
        reason: 'existing_conversation_bound_before_send',
        conversationUrl: normalizeConversationUrl(config.chatUrl),
      });
    }

    const profileWaitMs = invocationBudget.clampOperationWaitMs();
    if (profileWaitMs <= 0) throw new BrowserOperationTimeoutError('profile_verification');
    const profile = await boundedBrowserRead(
      verifyProfile(config, invocationBudget),
      profileWaitMs,
      'browser_operation_timeout:profile_verification',
    );
    if (profile.state !== 'verified') {
      const state: TurnState = profile.state === 'unavailable' ? 'chrome_not_running' : 'profile_mismatch';
      incident('invocation_blocker', profile.cause, 'return_local_error');
      return {
        result: compactResult(
          state,
          'invocation',
          profile.cause,
          invocationId,
          profileKey,
          sendCount,
          pollCount, navigation, incidents,
          {},
          journalWriteFailed,
        ),
      };
    }

    if (previousInvocation && previousAttempt) {
      const previous = await retireExplicitPredecessor({
        previousInvocationId: previousInvocation,
        previousAttemptIdentity: previousAttempt,
        profileKey, cdp: config.cdp,
        deadlineMs: Math.min(invocationDeadlineMs, Date.now() + 20_000),
      });
      if (freshCleanup) {
        // A surviving idle last Page or selected existing Page is explicitly
        // nonblocking, but its cleanup has NOT been confirmed by a close.
        freshCleanup.predecessorCleanupStatus = previous.status === 'nonblocking_open'
          ? 'cleanup_unconfirmed' : previous.status;
        freshCleanup.predecessorTargetId = previous.targetId;
      }
      if (previous.status !== 'confirmed' && previous.status !== 'nonblocking_open') {
        // Partition by cause, not status: only a post-identity page-state/retirement refusal leaves the
        // old Page open (uncertain, never retired/settled) while separately admitted fresh work proceeds.
        if (!predecessorCleanupCauseNonblocking(previous.cause)) {
          throw new Error(`predecessor_handoff_unproven:${previous.cause ?? 'predecessor_proof_unclassified'}`);
        }
        incident('predecessor_cleanup_unconfirmed', previous.cause!, 'retain_old_page_no_stop_no_close');
      }
    }

    // Refuse a new Send against the shared account cooldown before attachOwnTarget:
    // target allocation (including CDP creation) happens before page selection.
    // Refusal is read-only and cannot extend the existing cooldown deadline.
    const admissionCooldown = readStateLightAccountCooldown(profileKey);
    if (admissionCooldown.diagnostic) {
      incident('shared_account_cooldown_diagnostic', admissionCooldown.diagnostic, 'fail_open');
    }
    if (admissionCooldown.active) {
      refusedCooldownUntil = admissionCooldown.until;
      throw new Error('account_cooldown_active');
    }

    // Distinct invocation-owned Pages do not share a profile-wide composer lock.
    // Exact destination claims and the selected Page's own Stop/marker guards
    // continue to prohibit attaching to another invocation.
    const chromium = loadChromium();
    const connectWaitMs = invocationBudget.clampOperationWaitMs();
    if (connectWaitMs <= 0) throw new BrowserOperationTimeoutError('connect_over_cdp');
    let initiallyAttached: Awaited<ReturnType<typeof attachOwnTarget>>;
    try {
      initiallyAttached = await attachOwnTarget(chromium, {
        mode: 'own-target',
        cdp: config.cdp,
        deadlineMs: invocationDeadlineMs,
        cleanupBudgetMs: RESOURCE_CLEANUP_BOUND_MS,
        ...(config.chatUrl ? { chatUrl: config.chatUrl } : {}),
        newChat: config.newChat,
      });
    } catch (error) {
      // CDP may have created an exact new Page before the proxy or Playwright
      // connection failed. A positive creation ID is carried by that error;
      // no raw-ID close or foreign Page attach is permitted.
      const createdTargetId = (error as { createdTargetId?: unknown } | null)?.createdTargetId;
      if (typeof createdTargetId === 'string' && createdTargetId.length > 0) {
        createdAttachFailureTargetId = createdTargetId;
        createdAttachFailureCleanup = 'unconfirmed';
        try {
          bindStateLightOwnedTarget({
            profileKey, invocationId, targetId: createdTargetId,
            created: true, cdp: config.cdp,
            initialRoute: config.newChat
              ? projectConversationPrefix(config.projectUrl ?? '')
              : normalizeConversationUrl(config.chatUrl ?? ''),
          });
          const retirement = await retireDetachedOriginalTarget({
            profileKey, invocationId, cdp: config.cdp,
            deadlineMs: Date.now() + 20_000,
          });
          if (retirement.targetId === createdTargetId && retirement.status === 'confirmed') {
            createdAttachFailureCleanup = 'confirmed';
          }
        } catch {
          // Never fabricate a confirmed close after a failed independent attach.
        }
      }
      throw error;
    }
    attachAttempts = initiallyAttached.attachAttempts;
    if (initiallyAttached.created && freshCleanup) {
      freshCleanup.originalCreatedPage = initiallyAttached.page;
    }
    browser = initiallyAttached.browser;
    const selection = await selectConversationPage(browser, chromium, config, invocationBudget, invocationDeadlineMs);
    browser = selection.browser;
    page = selection.page;
    const pinOriginalTargetBeforeNavigation = (): void => {
      const info = getOwnTargetInfo(browser);
      if (page && info) {
        bindStateLightOwnedTarget({
          profileKey, invocationId,
          targetId: info.targetId,
          created: info.created,
          cdp: config.cdp,
          initialRoute: config.newChat
            ? projectConversationPrefix(config.projectUrl ?? '')
            : normalizeConversationUrl(config.chatUrl ?? ''),
        });
      }
    };
    pinOriginalTargetBeforeNavigation();
    // Created is attachOwnTarget's affirmative target provenance, not a URL
    // match or a cleanupAction hint. Capture only the original existing-chat Page.
    if (!config.newChat && config.chatUrl && page
      && getOwnTargetInfo(browser)?.created === true
      && !cleanupAuthorityUnprovenPages.has(page)) {
      invocationCreatedExistingChatPage = page;
      invocationCreatedExistingChatUrl = normalizeConversationUrl(config.chatUrl);
    }
    if (page) attachHeld429(page, !config.newChat ? config.chatUrl : undefined);
    if (page && typeof page === 'object' && !getOwnTargetInfo(browser)?.created) {
      // An existing URL-selected tab never grants cleanup or Stop authority.
      cleanupAuthorityUnprovenPages.add(page);
    }
    if (!page || getOwnTargetInfo(browser)?.created) {
      if (!page) {
        page = await createDedicatedTurnPage(browser, invocationBudget);
        pinOriginalTargetBeforeNavigation();
        // Explicit newPage resolution also proves creation, even when the
        // original attach target did not carry a created Page.
        if (!config.newChat && config.chatUrl && !cleanupAuthorityUnprovenPages.has(page)) {
          invocationCreatedExistingChatPage = page;
          invocationCreatedExistingChatUrl = normalizeConversationUrl(config.chatUrl);
        }
      }
      attachHeld429(page, !config.newChat ? config.chatUrl : undefined);
      if (config.newChat && freshCleanup) {
        freshCleanup.page = page;
        freshCleanup.projectUrl = config.projectUrl;
      }
      try {
        // First owned-page load is not a shared cooldown admission gate.
        await navigateOwnedTurnPage(page, config, navigation, invocationDeadlineMs, () => { if (heldPage429Diagnostic(page)) beforeBrowserAction(); held429Witness?.beforeNavigation(); });
      } catch (error) {
        // One total pre-Send reopen: an initial failed committed navigation
        // consumes the first opening; retry only on the same created Page.
        if (!config.newChat || navigation.snapshotGoto() !== 1
          || Date.now() + COMPOSER_READINESS_WAIT_MS + FRESH_SEND_RESERVE_MS >= invocationDeadlineMs
          || /ERR_NETWORK_CHANGED/u.test(error instanceof Error ? error.message : String(error)) === false
            && !(error instanceof Error && /timeout|net::ERR_|navigation|fetch/iu.test(error.message))) {
          throw error;
        }
        remedialNavigation.incumbent = true;
        await navigateOwnedTurnPage(page, config, navigation, invocationDeadlineMs, () => { beforeBrowserAction(); held429Witness?.beforeNavigation(); });
      }
    }
    remedialNavigation.initialGotoCount = navigation.snapshotGoto();

    let baselineCount = 0;
    let baselineUserNodeCount = 0;
    let baselineSnapshot: AtomicTranscriptSnapshot | undefined;
    let ownedConversationUrl: string | undefined;
    // One invocation-local recovery cap, independent of terminal close authority.
    const originalHeldPage = page;
    const createdFreshPage = config.newChat && getOwnTargetInfo(browser)?.created === true
      && !cleanupAuthorityUnprovenPages.has(page);
    const originalExactChat = !config.newChat && config.chatUrl
      && readOwnedConversationIdentity(page, normalizeConversationUrl(config.chatUrl)).matched
      ? normalizeConversationUrl(config.chatUrl) : undefined;
    let accountReloadAttempted = false;
    let zeroWitnessAccountRecovery = false;
    let markerDerivedSend = false;
    let freshPreSendFetchAlertAbsent = false;

    const accountErrorTerminal = (): TurnRunOutcome => {
      incident('invocation_blocker', 'account_load_error', 'retain_page_no_resend');
      return {
        page, browser, cleanupAction: 'preserve',
        result: compactResult(
          'recovery_required', 'invocation', 'account_load_error',
          invocationId, profileKey, sendCount, pollCount, navigation, incidents,
          { ...(sendAttempted ? { send_attempted: true } : {}) }, journalWriteFailed,
        ),
      };
    };
    const accountErrorOwnershipMismatch = (): TurnRunOutcome => {
      incident('invocation_blocker', 'account_error_page_ownership_unproven', 'preserve_unproven_page');
      return {
        page, browser,
        ...(ownershipForfeited ? { ownershipForfeited: true } : {}),
        cleanupAction: 'preserve',
        result: compactResult(
          'ui_contract_mismatch', 'invocation', 'account_error_page_ownership_unproven',
          invocationId, profileKey, sendCount, pollCount, navigation, incidents,
          { ...(sendAttempted ? { send_attempted: true } : {}) }, journalWriteFailed,
        ),
      };
    };
    const checkAccountLoadError = async (): Promise<TurnRunOutcome | 'recovered' | null> => {
      if (browserOrPageDefinitelyLost(page, browser)) return null;
      let error: ProductWallDiagnostic | null = null;
      try { error = await probeAccountLoadError(page, 600); } catch { /* no positive heading evidence */ }
      if (!error) return null;
      observeProductWall(error);
      // URL changes are not owner evidence. A verified selected existing chat
      // retains reload (never close) authority only on the same held Page.
      if (page !== originalHeldPage || ownershipForfeited
        || (config.newChat ? !createdFreshPage : !originalExactChat)) {
        return accountErrorOwnershipMismatch();
      }
      let observedUrl = '';
      try { observedUrl = String(page.url()); } catch { /* no URL authority */ }
      if (config.newChat && config.projectUrl
        && conversationUuidFromUrl(observedUrl)
        && !projectConversationUrlMatchesProject(observedUrl, config.projectUrl)) {
        ownershipForfeited = true;
        return accountErrorOwnershipMismatch();
      }
      if (originalExactChat && conversationUuidFromUrl(observedUrl)
        && !ownedConversationIdentityMatches(observedUrl, originalExactChat)) {
        return accountErrorOwnershipMismatch();
      }
      if (config.newChat && ownedConversationUrl
        && !freshClaimOwnerFenceValid(profileKey, ownedConversationUrl, invocationId, config.timeoutMs)) {
        ownershipForfeited = true;
        return accountErrorOwnershipMismatch();
      }
      if (accountReloadAttempted) return accountErrorTerminal();
      const preSendRemedy = !sendAttempted && sendCount === 0;
      if (preSendRemedy && remedialNavigationUsed()) return accountErrorTerminal();
      // Reserve Page/CDP cleanup and terminal projection before liveness expiry.
      const returnByMs = config.newChat && (sendAttempted || sendCount > 0)
        && !ownedConversationUrl ? freshUnboundReturnByMs
        : invocationDeadlineMs - RESOURCE_CLEANUP_BOUND_MS - 2_000;
      const availableMs = returnByMs - Date.now();
      if (availableMs <= 1_000) return accountErrorTerminal();
      beforeBrowserAction(); // Shared cooldown and first witnessed 429 forbid a new reload.
      accountReloadAttempted = true; // Failure consumes the only allowance.
      if (preSendRemedy) remedialNavigation.incumbent = true;
      held429Witness?.beforeNavigation();
      try {
        await boundedBrowserRead(
          page.reload({ waitUntil: 'domcontentloaded', timeout: Math.min(25_000, availableMs - 500) }),
          Math.min(25_000, availableMs - 500),
          'account_load_error_reload_timeout',
        );
      } catch {
        return accountErrorTerminal();
      }
      if (browserOrPageDefinitelyLost(page, browser)) return accountErrorTerminal();
      try {
        if (await probeAccountLoadError(page, 600)) return accountErrorTerminal();
      } catch { /* ordinary binding checks still apply */ }
      if (originalExactChat && !readOwnedConversationIdentity(page, originalExactChat).matched) {
        return accountErrorOwnershipMismatch();
      }
      if (config.newChat && sendAttempted) {
        let currentUrl = '';
        try { currentUrl = String(page.url()); } catch { /* fail closed below */ }
        const currentConversationId = conversationUuidFromUrl(currentUrl);
        if (currentConversationId
          && (!projectConversationUrlMatchesProject(currentUrl, config.projectUrl ?? '')
            || (ownedConversationUrl
              && !ownedConversationIdentityMatches(currentUrl, ownedConversationUrl)))) {
          ownershipForfeited = true;
          return accountErrorOwnershipMismatch();
        }
        if (ownedConversationUrl
          && !freshClaimOwnerFenceValid(profileKey, ownedConversationUrl, invocationId, config.timeoutMs)) {
          ownershipForfeited = true;
          return accountErrorOwnershipMismatch();
        }
      }
      if (config.newChat && !sendAttempted) {
        // A pre-dispatch reload grants no authority to send on an already
        // populated/foreign conversation; the composer is checked downstream.
        let currentUrl = '';
        try { currentUrl = String(page.url()); } catch { /* fail closed */ }
        if (!isBlankProjectSurfaceUrl(currentUrl, config.projectUrl ?? '')) {
          ownershipForfeited = true;
          return accountErrorOwnershipMismatch();
        }
        try {
          const census = await boundedBrowserRead(
            readRecoveryAuthoritativeUserMessages(page), MAX_LOCAL_READ_WAIT_MS,
            'account_error_pre_send_marker_check_timeout',
          );
          if (census.incomplete
            || recoveryMarkerCardinality(census.messages, marker).exactMarkerTokenCount !== 0) {
            return accountErrorOwnershipMismatch();
          }
        } catch { return accountErrorOwnershipMismatch(); }
      }
      return 'recovered';
    };

    const waitForComposerWithAccountRecovery = async (deadlineMs: number): Promise<
      TurnRunOutcome | { state: 'ready' } | { state: TurnState; cause: string }
    > => {
      let readiness = await waitForComposer(
        page, deadlineMs, true, observeProductWall, true,
        (state) => { preSendComposerState = state; },
        observeProductWall,
      );
      while (readiness.state === 'ui_contract_mismatch' && readiness.cause === 'account_load_error') {
        const recovery = await checkAccountLoadError();
        if (recovery && recovery !== 'recovered') return recovery;
        readiness = await waitForComposer(
          page, deadlineMs, true, observeProductWall, true,
          (state) => { preSendComposerState = state; },
          observeProductWall,
        );
      }
      return readiness;
    };

    const returnComposerMutationFailure = (
      cause: PreSendComposerFailureCause,
      diagnostic?: ComposerMutationDiagnosticV1,
    ): TurnRunOutcome => {
      incident('invocation_blocker', cause, 'return_local_error', diagnostic);
      preSendDiagnostic(cause);
      return {
        page,
        browser,
        result: compactResult(
          cause === 'composer_unavailable' ? 'send_failed' : 'driver_error',
          'invocation',
          cause,
          invocationId,
          profileKey,
          sendCount,
          pollCount, navigation, incidents,
          { ...(diagnostic ? { composer_mutation_diagnostic: diagnostic } : {}) },
          journalWriteFailed,
        ),
      };
    };

    const captureBaseline = async (): Promise<TurnRunOutcome | null> => {
      const baseline = await readPageObservation(
        page,
        undefined,
        undefined,
        true,
        invocationDeadlineMs,
        true, // Every pre-Send assistant is historical, including the final one.
      );
      if (baseline.transcriptIncomplete || !baseline.snapshot?.complete) {
        incident('pre_send_observation_error', 'baseline_transcript_incomplete', 'return_local_error');
        return {
          page,
          browser,
          result: compactResult(
            'ui_contract_mismatch',
            'invocation',
            'baseline_transcript_incomplete',
            invocationId,
            profileKey,
            sendCount,
            pollCount,
            navigation,
            incidents,
            {},
            journalWriteFailed,
          ),
        };
      }
      baselineSnapshot = baseline.snapshot!;
      baselineCount = baseline.messages.length;
      baselineUserNodeCount = baseline.messages.filter((message) => message.role === 'user').length;
      return null;
    };

    const markedPayload = wrapOwnedPromptPayload(marker, snapshot.text);
    const assertFreshOwner = (): void => {
      // Preserve a positively witnessed first wall before diagnosing a redirected fresh URL.
      beforeBrowserAction();
      if (Date.now() >= invocationDeadlineMs) {
        throw new Error('state_light_new_chat_owner_pre_dispatch_deadline_exhausted');
      }
      let observedUrl = '';
      try { observedUrl = String(page.url()); } catch { /* fail closed */ }
      if (!isBlankProjectSurfaceUrl(observedUrl, config.projectUrl ?? '')) {
        ownershipForfeited = true;
        throw new Error('ui_contract_mismatch:fresh_conversation_surface_unavailable');
      }
    };
    const requireFreshSendReserve = (additionalPreSendMs: number): void => {
      assertFreshOwner();
      if (Date.now() + additionalPreSendMs + FRESH_SEND_RESERVE_MS > invocationDeadlineMs) {
        throw new Error('state_light_new_chat_send_budget_unavailable');
      }
    };
    // Reserve bounded composer insertion time after the readiness wait.
    const composerReadinessDeadline = (): number => Math.max(
      Date.now(),
      invocationDeadlineMs - deriveComposerInsertionBudgetMs(markedPayload),
    );

    // A URL is only a candidate. A complete conversation-local census and
    // exactly one owned user carrier/marker token are required before *any*
    // fresh claim, URL transition or receipt on the early and recovery paths.
    const freshProjectMarkerProven = async (
      candidatePage: any,
      conversationUrl: string,
      observationDeadlineMs: number,
    ): Promise<boolean> => {
      if (!config.newChat || !config.projectUrl
        || !projectConversationUrlMatchesProject(conversationUrl, config.projectUrl)) return false;
      try {
        const observedPageUrl = String(candidatePage.url());
        if (!projectConversationUrlMatchesProject(observedPageUrl, config.projectUrl)
          || conversationUuidFromUrl(observedPageUrl) !== conversationUuidFromUrl(conversationUrl)) return false;
        const remainingMs = observationDeadlineMs - Date.now();
        if (remainingMs <= 0) return false;
        const census = await boundedBrowserRead(
          readRecoveryAuthoritativeUserMessages(candidatePage),
          Math.min(MAX_LOCAL_READ_WAIT_MS, remainingMs),
          'fresh_conversation_marker_census_timeout',
        );
        if (census.incomplete) return false;
        const count = recoveryMarkerCardinality(census.messages, marker);
        return count.matchingUserCarrierCount === 1 && count.exactMarkerTokenCount === 1;
      } catch {
        return false;
      }
    };

    const emitCancellationReceipt = (conversationUrl: string): void => {
      if (cancellationReceiptEmitted || sendCount !== 1) return;
      const receipt = buildBrowserTurnCancellationReceipt({
        invocationId,
        profileKey,
        conversationUrl,
        marker,
        sendCount,
      });
      if (!receipt) return;
      emit(receipt);
      cancellationReceiptEmitted = true;
    };


    // A committed same-chat reopen needs fresh DOM/owner proof, including at
    // the dispatch boundary. The incumbent generation watcher stays unchanged.
    let reopenedExistingComposer = false;
    /** Current busy evidence; the predicate that fired is journaled (never raw DOM/prompt text). */
    type BusyPredicate = CurrentPageBusyPredicate;
    const returnExistingBusy = (predicate: BusyPredicate): TurnRunOutcome => {
      incident('invocation_blocker', 'another_turn_active', 'return_local_error');
      incident('current_page_busy_predicate', predicate, 'no_send_no_stop_no_close');
      return {
        page, browser,
        result: compactResult(
          'conversation_busy', 'conversation', 'another_turn_active',
          invocationId, profileKey, sendCount, pollCount, navigation, incidents,
          {
            conversation_id: normalizeConversationUrl(config.chatUrl ?? ''),
            next_action: `current Page busy (${predicate}); nothing was sent by this invocation. ${boundTargetReadFirstNextAction(boundGithubTarget())}`,
          },
          journalWriteFailed,
        ),
      };
    };
    const verifyReopenedExistingPage = async (): Promise<TurnRunOutcome | null> => {
      const target = normalizeConversationUrl(config.chatUrl ?? '');
      while (true) {
        if (browserOrPageDefinitelyLost(page, browser)) throw new Error('Target closed');
        const identity = readOwnedConversationIdentity(page, target);
        if (!identity.matched) return returnOwnedConversationIdentityMismatch(
          identity, page, browser, invocationId, profileKey, sendCount,
          pollCount, navigation, incidents, journalWriteFailed, incident, false, boundGithubTarget(),
        );
        // A slow transcript is not a wrong transcript. Observe the same owned
        // page until the existing invocation deadline, without granting Send
        // while its user history or generation state is still unproven.
        beforeBrowserAction();
        if (Date.now() >= invocationDeadlineMs) {
          return returnOwnedConversationRenderMismatch(
            page, browser, invocationId, profileKey, sendCount, pollCount,
            navigation, incidents, journalWriteFailed, incident,
          );
        }
        // A conversation-length page can leave the composer rendered but the
        // page never idle; name it instead of waiting for the deadline.
        try {
          const lengthSurface = await productStatusText(
            page, Math.max(1, Math.min(MAX_LOCAL_READ_WAIT_MS, invocationDeadlineMs - Date.now())),
          );
          const lengthWall = classifyProductWall(lengthSurface);
          if (lengthWall.state === 'recovery_required' && lengthWall.cause === CONVERSATION_LENGTH_LIMIT_CAUSE) {
            incident('invocation_blocker', CONVERSATION_LENGTH_LIMIT_CAUSE, 'return_local_error');
            return {
              page, browser,
              result: compactResult(
                'recovery_required', 'invocation', CONVERSATION_LENGTH_LIMIT_CAUSE, invocationId,
                profileKey, sendCount, pollCount, navigation, incidents,
                {
                  next_action: conversationLengthLimitNextAction(sendCount),
                  ...(pageConversationUrl(page) ? { conversation_id: pageConversationUrl(page) } : {}),
                },
                journalWriteFailed,
              ),
            };
          }
        } catch (error) {
          if (browserOrPageDefinitelyLost(page, browser)) throw new Error('Target closed');
          // A failed status read never vetoes the existing readiness predicate.
        }
        const preSend = await observePreSendPagePredicate(page, invocationDeadlineMs, beforeBrowserAction);
        if (preSend.verdict === 'busy') return returnExistingBusy(preSend.predicate);
        if (preSend.verdict === 'idle') {
          if (browserOrPageDefinitelyLost(page, browser)) throw new Error('Target closed');
          const finalIdentity = readOwnedConversationIdentity(page, target);
          return finalIdentity.matched ? null : returnOwnedConversationIdentityMismatch(
            finalIdentity, page, browser, invocationId, profileKey, sendCount,
            pollCount, navigation, incidents, journalWriteFailed, incident, false, boundGithubTarget(),
          );
        }
        // #2723: a held query-GET 429 becomes the wall once the load failure shows.
        const probeMs = Math.min(MAX_LOCAL_READ_WAIT_MS, invocationDeadlineMs - Date.now());
        if (probeMs > 0) await probeConversationLoadError(page, probeMs);
        beforeBrowserAction();
        const remainingMs = invocationDeadlineMs - Date.now();
        if (remainingMs > 0) await sleep(page, Math.min(INITIAL_POLL_MS, remainingMs));
      }
    };

    const prAuthorRefusal = (
      state: TurnState, cause: string, extra: Partial<TurnResultV1>,
    ): TurnRunOutcome => {
      incident('invocation_blocker', cause, 'return_local_error_zero_send');
      return {
        page, browser,
        result: compactResult(
          state, 'invocation', cause, invocationId, profileKey, sendCount, pollCount,
          navigation, incidents, { send_attempted: false, ...extra }, journalWriteFailed,
        ),
      };
    };
    // Fresh authenticated REST OPEN/repo/head-ref/worktree-branch check; the SEND
    // SHA is (re)captured here immediately before dispatch, never by the adapter.
    const capturePrAuthorSendHead = async (): Promise<TurnRunOutcome | null> => {
      if (!prAuthorBinding) return null;
      const binding = prAuthorBinding;
      const head = await (prAuthorTurnHooks.readHead ?? readPrAuthorHeadViaPackGh)(binding).catch(() => undefined);
      const branch = await (prAuthorTurnHooks.readBranch ?? readWorktreeBranch)(process.cwd()).catch(() => undefined);
      const mismatch = prAuthorHeadMismatch(head, binding, branch);
      if (mismatch) {
        return prAuthorRefusal(mismatch === 'pr_author_pr_unreadable' ? 'send_failed' : 'input_invalid', mismatch, {
          next_action: 'Nothing was sent. Verify the bound PR is OPEN, its head repository is the bound repository and '
            + 'its head ref equals this worktree branch, then relaunch with a fresh invocation ID.',
        });
      }
      prAuthorSendHead = head;
      return null;
    };
    // Optional additive pre-physical-SEND GitHub snapshot on the original receipt. A failed or
    // unavailable read leaves effect_unverified; it never gates dispatch.
    const recordGithubEffectBaseline = async (): Promise<void> => {
      if (githubBaselineRecorded) return;
      githubBaselineRecorded = true;
      const receiptPath = process.env.OPK_FM_LONG_CHILD_HANDOFF_RECEIPT;
      if (!receiptPath) return;
      try {
        if (prAuthorBinding && prAuthorSendHead) {
          writeGithubEffectBaselineToReceipt({
            receiptPath, invocationId,
            target: {
              repo: prAuthorBinding.repo, kind: 'pr', number: prAuthorBinding.pr, headSha: prAuthorSendHead.sha,
              state: prAuthorSendHead.state.toUpperCase(), headRepository: prAuthorSendHead.headRepo,
              headRef: prAuthorSendHead.headRef, baseRepository: prAuthorSendHead.baseRepo,
              ...(prAuthorSendHead.baseRef !== undefined ? { baseRef: prAuthorSendHead.baseRef } : {}),
            },
          });
          return;
        }
        const bound = parseBoundIssueSelector(boundIssueOption);
        if (!bound) return;
        const budgetMs = Math.max(0, Math.min(15_000, invocationDeadlineMs - Date.now() - MAX_LOCAL_READ_WAIT_MS));
        if (budgetMs <= 0) return;
        // The structured Issue tuple (OPEN state + body digest); a digest-only hook leaves the state
        // unrecorded, which later classifies effect_unverified rather than progress.
        const readTuple: IssueTupleReader = prAuthorTurnHooks.readIssueTuple
          ?? (prAuthorTurnHooks.readIssueBodySha256
            ? async (repo, issue) => {
              const digest = await prAuthorTurnHooks.readIssueBodySha256!(repo, issue);
              return digest ? { state: undefined, bodySha256: digest } : undefined;
            }
            : readIssueTupleViaPackGh);
        const tuple = await Promise.race([
          readTuple(bound.repo, bound.issue).catch(() => undefined),
          new Promise<undefined>((done) => setTimeout(() => done(undefined), budgetMs)),
        ]);
        if (!tuple?.bodySha256) return;
        writeGithubEffectBaselineToReceipt({
          receiptPath, invocationId,
          target: {
            repo: bound.repo, kind: 'issue', number: bound.issue, bodySha256: tuple.bodySha256,
            ...(tuple.state ? { state: tuple.state } : {}),
          },
        });
      } catch {
        // effect_unverified: the baseline is optional evidence, never an admission gate.
      }
    };
    // Decisive PRE-SEND (#2718): own locator visible -> persist the claim phase
    // through the existing observation writer -> one final same-repo+PR scan.
    const prAuthorPreSendGate = async (): Promise<TurnRunOutcome | null> => {
      if (!prAuthorBinding || prAuthorClaimPassed) return null;
      const binding = prAuthorBinding;
      const reader = prAuthorTurnHooks.reader;
      const headFailure = await capturePrAuthorSendHead();
      if (headFailure) return headFailure;
      const own = scanPrAuthorCandidates({ binding, profileKey, ...(reader ? { reader } : {}) })
        .some((candidate) => candidate.invocationId === invocationId && candidate.launcherLive);
      if (!own) {
        return prAuthorRefusal('driver_error', 'pr_author_self_record_not_visible', {
          next_action: 'Nothing was sent. This invocation\'s own launcher locator/receipt is not visible in the same-PR '
            + 'run-record scan; relaunch through flow-manager-browser-gpt-long-run with --repo/--pr and a fresh invocation ID.',
        });
      }
      try {
        transitionStateLightTurnObservation({
          profileKey, invocationId, phase: 'sending', reason: prAuthorClaimReason(binding),
        });
      } catch {
        return prAuthorRefusal('driver_error', 'pr_author_send_claim_not_persisted', {
          next_action: 'Nothing was sent. The SENDING claim could not be persisted; relaunch with a fresh invocation ID.',
        });
      }
      await prAuthorTurnHooks.beforeFinalScan?.(invocationId);
      const holder = findOtherPrAuthorHolder({
        binding, profileKey, ownInvocationId: invocationId, worktree: process.cwd(), ...(reader ? { reader } : {}),
      });
      await prAuthorTurnHooks.afterFinalScan?.(invocationId);
      if (holder) {
        return prAuthorRefusal('conversation_busy', 'pr_author_occupied', {
          next_action: PR_AUTHOR_OCCUPIED_NEXT_ACTION,
          send_slot_holder_invocation_id: holder.invocationId,
          send_slot_holder_phase: holder.phase,
        });
      }
      prAuthorClaimPassed = true;
      return null;
    };

    const sendOwnedFreshPrompt = async (): Promise<TurnRunOutcome | null> => {
      setHeartbeatPhase('composer_dispatch');
      if (freshCleanup) freshCleanup.markedPayload = markedPayload;
      // Preparation, stale-draft cleanup, baseline and insertion must not
      // consume either of the two readiness windows.
      requireFreshSendReserve(deriveComposerInsertionBudgetMs(markedPayload) + FRESH_SEND_PREPARE_RESERVE_MS);
      if (cleanupAuthorityUnprovenPages.has(page)) {
        incident('invocation_blocker', 'fresh_composer_ownership_unproven', 'preserve_reselected_page');
        return {
          page, browser, cleanupAction: 'preserve',
          result: compactResult(
            'ui_contract_mismatch', 'invocation', 'fresh_composer_ownership_unproven',
            invocationId, profileKey, sendCount, pollCount, navigation, incidents, {}, journalWriteFailed,
          ),
        };
      }
      const stopBeforeDraft = await readFreshStopVisible(page, invocationDeadlineMs);
      if (stopBeforeDraft !== false) {
        incident('invocation_blocker', 'fresh_conversation_busy_before_send', 'preserve_page');
        return {
          page, browser, cleanupAction: 'preserve',
          result: compactResult(
            'conversation_busy', 'invocation', 'fresh_conversation_busy_before_send',
            invocationId, profileKey, sendCount, pollCount, navigation, incidents, {}, journalWriteFailed,
          ),
        };
      }
      assertFreshOwner();
      requireFreshSendReserve(deriveComposerInsertionBudgetMs(markedPayload) + FRESH_SEND_PREPARE_RESERVE_MS);
      if (freshCleanup) {
        freshCleanup.page = page;
        freshCleanup.markedPayload = markedPayload;
      }
      const insertionContext: { insertionDeadlineMs?: number; diagnostic?: ComposerMutationDiagnosticV1 } = {};
      beforeBrowserAction();
      const mutationFailure = await mutateComposerOrCause(page, markedPayload, invocationDeadlineMs, insertionContext, beforeBrowserAction);
      assertFreshOwner();
      if (mutationFailure) {
        if (held429Witness?.current()) beforeBrowserAction();
        return returnComposerMutationFailure(mutationFailure, insertionContext.diagnostic);
      }
      requireFreshSendReserve(FRESH_SEND_PREPARE_RESERVE_MS);
      if (!await readComposerReadiness(page, invocationDeadlineMs)) {
        return returnComposerMutationFailure('composer_mutation_budget_exhausted');
      }
      const composer = page.locator(COMPOSER_SELECTOR);
      if (!await composerPayloadMatchesBeforeSend(composer, markedPayload, invocationDeadlineMs)) {
        return returnComposerMutationFailure(composerPayloadFailureCause(invocationDeadlineMs));
      }
      const sendButton = page.locator(SEND_BUTTON_SELECTOR);
      // A pre-existing recovery alert is not evidence from this Send. Read
      // the incumbent unmarked-alert surface before markPreSendAlerts tags old
      // alerts; an unreadable baseline cannot authorize an early diagnostic.
      // Do not consume the separate Failed-to-fetch locator's post-Send read.
      try {
        const alertDeadline = Math.min(invocationDeadlineMs, Date.now() + MAX_LOCAL_READ_WAIT_MS);
        freshPreSendFetchAlertAbsent =
          await locatorCount(page.locator(UNMARKED_ALERT_SELECTOR), alertDeadline) === 0
          && await locatorCount(page.getByRole('button', { name: 'Retry', exact: true }), alertDeadline) === 0;
      } catch { freshPreSendFetchAlertAbsent = false; }
      await markPreSendAlerts(page, Math.min(MAX_LOCAL_READ_WAIT_MS, invocationDeadlineMs - Date.now()));
      requireFreshSendReserve(0);
      if (await readFreshStopVisible(page, invocationDeadlineMs) !== false) {
        incident('invocation_blocker', 'fresh_conversation_busy_before_send', 'preserve_page');
        return {
          page, browser, cleanupAction: 'preserve',
          result: compactResult(
            'conversation_busy', 'invocation', 'fresh_conversation_busy_before_send',
            invocationId, profileKey, sendCount, pollCount, navigation, incidents, {}, journalWriteFailed,
          ),
        };
      }
      // The last Stop probe is awaited: reserve both full windows after it.
      requireFreshSendReserve(0);
      const readinessStartedAtMs = Date.now();
      const readinessDeadlineMs = readinessStartedAtMs + FRESH_SEND_RESERVE_MS;
      const lastSafeDispatchMs = freshLastSafeDispatchMs(readinessStartedAtMs, freshUnboundReturnByMs);
      let preDispatchCutoffMs = Math.min(readinessDeadlineMs, lastSafeDispatchMs);
      let readiness = await waitForFreshSendButton(
        page, sendButton, assertFreshOwner, readinessStartedAtMs, preDispatchCutoffMs,
      );
      assertFreshOwner();
      // #2854: a healthy owned composer may still hydrate after the first
      // readiness window, but only before its last safe dispatch time. #2888:
      // other tabs are never read; a Send that never enables ends this attempt.
      if (readiness === 'never_enabled' && Date.now() < lastSafeDispatchMs) {
        preDispatchCutoffMs = lastSafeDispatchMs;
        readiness = await waitForExtendedFreshSendButton(
          page, sendButton, assertFreshOwner, preDispatchCutoffMs,
        );
        assertFreshOwner();
      }
      if (readiness === 'busy') {
        incident('invocation_blocker', 'fresh_send_actionability_unknown_or_busy', 'retain_page');
        return {
          page, browser, cleanupAction: 'preserve',
          result: compactResult(
            'ui_contract_mismatch', 'invocation', 'fresh_send_actionability_unknown_or_busy',
            invocationId, profileKey, sendCount, pollCount, navigation, incidents, {}, journalWriteFailed,
          ),
        };
      }
      if (readiness === 'never_enabled' || Date.now() >= preDispatchCutoffMs) {
        incident('invocation_blocker', 'fresh_send_button_never_enabled', 'cleanup_own_unsent_payload');
        return {
          page, browser,
          result: compactResult(
            'send_failed', 'invocation', 'fresh_send_button_never_enabled',
            invocationId, profileKey, sendCount, pollCount, navigation, incidents, {}, journalWriteFailed,
          ),
        };
      }
      const beforeClick = (): void => {
        beforeBrowserAction();
        assertFreshOwner();
        if (Date.now() >= invocationDeadlineMs) throw new Error('state_light_new_chat_send_budget_unavailable');
        if (Date.now() >= preDispatchCutoffMs) throw new Error('fresh_send_readiness_deadline_exhausted');
        transitionStateLightTurnObservation({
          profileKey, invocationId, phase: 'dispatching', reason: 'dispatch_boundary_entered',
        });
        sendAttempted = true;
        afterSend = true; // Dispatch was attempted even without positive delivery proof.
        held429Witness?.markDispatch(marker, markedPayload);
        if (freshCleanup) freshCleanup.sendAttempted = true;
      };
      // The composer can change during Send readiness polling. Do not send a
      // different draft as though it were the invocation's marked payload.
      const finalPayloadMatches = await composerPayloadMatchesBeforeSend(
        composer, markedPayload, Math.min(invocationDeadlineMs, preDispatchCutoffMs),
      );
      if (!finalPayloadMatches) {
        return returnComposerMutationFailure(composerPayloadFailureCause(
          Math.min(invocationDeadlineMs, preDispatchCutoffMs),
        ));
      }
      assertFreshOwner();
      const sendAction = async () => await dispatchStateLightSendAndObserveDelivery({
        page, browser, composer, sendButton, hasSendButton: true, marker,
        baselineUserNodeCount, sendWaitMs: Math.max(1, Math.min(MAX_LOCAL_READ_WAIT_MS, preDispatchCutoffMs - Date.now())),
        invocationDeadlineMs, preSendAlertsAlreadyMarked: true, allowOwnedStopWitness: true,
        onDispatch: beforeClick,
        ownSubmissionIssued: () => held429Witness?.ownSubmissionIssued() === true,
        onActionError: (diagnostic) => incident('send_transport_error', diagnostic, 'observe_delivery_no_blind_resend'),
      });
      let delivery: Awaited<ReturnType<typeof dispatchStateLightSendAndObserveDelivery>>;
      // Recapture S only while no Send was attempted; later retries keep the first SEND SHA.
      const freshSendHeadFailure = sendCount === 0 && !sendAttempted ? await capturePrAuthorSendHead() : null;
      if (freshSendHeadFailure) return freshSendHeadFailure;
      // Baseline = the final refreshed pre-SEND head (or Issue digest), at the actual dispatch boundary.
      await recordGithubEffectBaseline();
      assertFreshOwner();
      delivery = await sendAction();
      if (delivery.sendCount === 0
        && delivery.witness === 'unproven'
        && delivery.preDispatchTimeoutProven === true
        && Date.now() < preDispatchCutoffMs
        && await freshRetryDomGuards({
          page, browser, composer, markerPayload: markedPayload, baselineUserNodeCount,
          deadlineMs: Math.min(invocationDeadlineMs, preDispatchCutoffMs, Date.now() + MAX_LOCAL_READ_WAIT_MS * 2),
        })) {
        // Positive Playwright actionability proof and all independent current
        // DOM/owner checks are required; no third attempt after this second call.
        if (await composerPayloadMatchesBeforeSend(
          composer, markedPayload, Math.min(invocationDeadlineMs, preDispatchCutoffMs),
        ) && await readLosslessOwnedComposer(composer, Math.min(invocationDeadlineMs, preDispatchCutoffMs),
          false, markedPayload.length) === markedPayload) {
          assertFreshOwner();
          if (Date.now() < preDispatchCutoffMs) {
            delivery = await sendAction();
          }
        }
      }
      if (delivery.sendCount === 0) {
        if (browserOrPageDefinitelyLost(page, browser)) {
          deliveryProofPendingRecovery = true;
          return null;
        }
        if (sendAttempted) {
          const recovery = await checkAccountLoadError();
          if (recovery && recovery !== 'recovered') return recovery;
          if (recovery === 'recovered') {
            zeroWitnessAccountRecovery = true;
            afterSend = true;
            return null;
          }
        }
        // The five-second DOM/composer probe is not negative Send evidence.
        // Continue observing the same Page and original invocation; never resend.
        incident('send_observation_deferred', 'send_delivery_unproven', 'continue_observing_after_send');
        setHeartbeatPhase('post_send_observation');
        return null;
      }
      sendCount += delivery.sendCount;
      if (delivery.witness === 'owned_stop') ownedStopDeliveryObserved = true;
      afterSend = true;
      setHeartbeatPhase('post_send_observation');
      transitionStateLightTurnObservation({
        profileKey, invocationId, phase: 'sent_unbound', reason: 'send_observed_fresh_chat',
        sendCount, sendWitness: 'numeric_send_count',
      });
      return null;
    };

    // #2854: one same-Page reload for an affirmatively zero-dispatch pre-Send C4 failure, then the
    // unchanged existing preparation and all Send gates rerun on the original invocation and marker.
    // Every refusal rethrows the original cause; a C4 click/Enter retry is never added.
    const runExistingPreSendWithC4Recovery = async (
      prepare: () => Promise<TurnRunOutcome | null>,
    ): Promise<TurnRunOutcome | null> => {
      try {
        return await prepare();
      } catch (error) {
        if (!(error instanceof PendingLocatorCountTimeoutError)) throw error;
        const chatUrlTarget = normalizeConversationUrl(config.chatUrl ?? '');
        const lastSafeReloadMs = invocationDeadlineMs - deriveComposerInsertionBudgetMs(markedPayload)
          - EXISTING_GENERATION_RESUME_WINDOW_MS - 2 * MAX_LOCAL_READ_WAIT_MS - RESOURCE_CLEANUP_BOUND_MS;
        const dispatchBoundaryEntered = (): boolean => sendAttempted || afterSend || sendCount > 0
          || held429Witness?.ownSubmissionIssued() === true;
        const pageIsOriginalOwned = (): boolean => page === originalHeldPage && !ownershipForfeited;
        const readSettled = !dispatchBoundaryEntered()
          && await pendingLocatorReadSettledBefore(page, error, lastSafeReloadMs);
        let pageIdle = false;
        if (readSettled && !remedialNavigationUsed() && pageIsOriginalOwned()
          && !browserOrPageDefinitelyLost(page, browser)
          && readOwnedConversationIdentity(page, chatUrlTarget).matched) {
          try {
            const observed = await observePreSendPagePredicate(page, lastSafeReloadMs, beforeBrowserAction);
            pageIdle = observed.verdict === 'idle';
          } catch {
            pageIdle = false;
          }
        }
        // Latch, ownership, identity and budget are re-read after the idle observation.
        const pageLost = browserOrPageDefinitelyLost(page, browser);
        const identityMatched = !pageLost && readOwnedConversationIdentity(page, chatUrlTarget).matched;
        const decision = preSendC4ReloadDecision({
          error, readSettled, dispatchBoundaryEntered: dispatchBoundaryEntered(),
          remedialNavigationUsed: remedialNavigationUsed(),
          pageLost, pageIsOriginalOwned: pageIsOriginalOwned(), identityMatched, pageIdle,
          nowMs: Date.now(), lastSafeReloadMs,
        });
        if (!decision.reload) {
          incident('pre_send_c4_recovery', decision.refusal, 'preserve_original_cause');
          throw error;
        }
        // #2888: locator_count is shared-browser contention. Pause inside this
        // turn with spread before the one reload, within the same C4 budget,
        // then repeat the owner, identity, idle and deadline checks.
        const pauseMs = preSendPausedRetryDelayMs();
        if (Date.now() + pauseMs >= lastSafeReloadMs) {
          incident('pre_send_c4_recovery', 'budget_exhausted', 'preserve_original_cause');
          throw error;
        }
        incident('pre_send_contention_paused_retry',
          `browser_operation_timeout:locator_count;delay_ms=${pauseMs}`, 'pause_then_reload_same_owned_page');
        await sleep(page, pauseMs);
        let pausedIdle = false;
        if (pageIsOriginalOwned() && !browserOrPageDefinitelyLost(page, browser)
          && readOwnedConversationIdentity(page, chatUrlTarget).matched) {
          try {
            const observed = await observePreSendPagePredicate(page, lastSafeReloadMs, beforeBrowserAction);
            pausedIdle = observed.verdict === 'idle';
          } catch {
            pausedIdle = false;
          }
        }
        const pausedLost = browserOrPageDefinitelyLost(page, browser);
        const recheck = preSendC4ReloadDecision({
          error, readSettled, dispatchBoundaryEntered: dispatchBoundaryEntered(),
          remedialNavigationUsed: remedialNavigationUsed(),
          pageLost: pausedLost, pageIsOriginalOwned: pageIsOriginalOwned(),
          identityMatched: !pausedLost && readOwnedConversationIdentity(page, chatUrlTarget).matched,
          pageIdle: pausedIdle, nowMs: Date.now(), lastSafeReloadMs,
        });
        if (!recheck.reload) {
          incident('pre_send_c4_recovery', recheck.refusal, 'preserve_original_cause');
          throw error;
        }
        remedialNavigation.c4 = true; // A failed attempt consumes the shared allowance.
        incident('pre_send_c4_recovery', 'locator_count_settled_zero_dispatch', 'reload_owned_page_once');
        beforeBrowserAction();
        held429Witness?.beforeNavigation();
        const reloadMs = Math.min(STATE_LIGHT_NAVIGATION_TIMEOUT_MS, lastSafeReloadMs - Date.now());
        if (reloadMs <= 0) throw error;
        try {
          await boundedBrowserRead(
            Promise.resolve(page.reload({ waitUntil: 'domcontentloaded', timeout: reloadMs })),
            reloadMs,
            'pre_send_c4_reload_timeout',
          );
        } catch {
          if (browserOrPageDefinitelyLost(page, browser)) throw new Error('Target closed');
          throw error;
        }
        if (browserOrPageDefinitelyLost(page, browser)) throw new Error('Target closed');
        const reloadedIdentity = readOwnedConversationIdentity(page, chatUrlTarget);
        if (!reloadedIdentity.matched) {
          return returnOwnedConversationIdentityMismatch(
            reloadedIdentity, page, browser, invocationId, profileKey, sendCount,
            pollCount, navigation, incidents, journalWriteFailed, incident, false, boundGithubTarget(),
          );
        }
        reopenedExistingComposer = false;
        preSendComposerState = 'not_probed';
        return await prepare();
      }
    };

    const sendOwnedPrompt = async (): Promise<TurnRunOutcome | null> => {
      const prAuthorGateFailure = await prAuthorPreSendGate();
      if (prAuthorGateFailure) return prAuthorGateFailure;
      if (config.newChat) return await sendOwnedFreshPrompt();
      setHeartbeatPhase('composer_dispatch');
      // Initial and reopened continuations share the incumbent complete-history guard.
      const preInsertHistoryFailure = await verifyReopenedExistingPage();
      if (preInsertHistoryFailure) return preInsertHistoryFailure;
      beforeBrowserAction();
      const insertionContext: { insertionDeadlineMs?: number; diagnostic?: ComposerMutationDiagnosticV1 } = {};
      const mutationFailure = await mutateComposerOrCause(
        page,
        markedPayload,
        invocationDeadlineMs,
        insertionContext,
        beforeBrowserAction,
      );
      if (mutationFailure) {
        if (held429Witness?.current()) beforeBrowserAction();
        return returnComposerMutationFailure(mutationFailure, insertionContext.diagnostic);
      }
      const insertionDeadlineMs = insertionContext.insertionDeadlineMs ?? invocationDeadlineMs;
      let remainingMs = remainingComposerMutationMs(insertionDeadlineMs, invocationDeadlineMs);
      if (remainingMs <= 0) return returnComposerMutationFailure('composer_mutation_budget_exhausted');
      if (!(await readComposerReadiness(page, insertionDeadlineMs))) {
        return returnComposerMutationFailure('composer_mutation_budget_exhausted');
      }
      remainingMs = remainingComposerMutationMs(insertionDeadlineMs, invocationDeadlineMs);
      if (remainingMs <= 0) return returnComposerMutationFailure('composer_mutation_budget_exhausted');
      const composer = page.locator(COMPOSER_SELECTOR);
      const sendButton = page.locator(SEND_BUTTON_SELECTOR);
      const hasSendButton = await locatorCount(
        sendButton,
        invocationDeadlineMs, false, true,
      ) > 0;
      remainingMs = remainingComposerMutationMs(insertionDeadlineMs, invocationDeadlineMs);
      if (remainingMs <= 0) return returnComposerMutationFailure('composer_mutation_budget_exhausted');
      if (!(await readComposerReadiness(page, insertionDeadlineMs))) {
        return returnComposerMutationFailure('composer_mutation_budget_exhausted');
      }
      let sendWaitMs = remainingComposerMutationMs(insertionDeadlineMs, invocationDeadlineMs);
      if (sendWaitMs <= 0) return returnComposerMutationFailure('composer_mutation_budget_exhausted');
      await markPreSendAlerts(page, Math.min(MAX_LOCAL_READ_WAIT_MS, sendWaitMs));
      sendWaitMs = remainingComposerMutationMs(insertionDeadlineMs, invocationDeadlineMs);
      if (sendWaitMs <= 0) return returnComposerMutationFailure('composer_mutation_budget_exhausted');
      {
        const beforeDispatchFailure = await verifyReopenedExistingPage();
        if (beforeDispatchFailure) return beforeDispatchFailure;
        sendWaitMs = remainingComposerMutationMs(insertionDeadlineMs, invocationDeadlineMs);
        if (sendWaitMs <= 0) return returnComposerMutationFailure('composer_mutation_budget_exhausted');
        if (!await composerPayloadMatchesBeforeSend(
          composer, markedPayload, invocationDeadlineMs,
        )) {
          return returnComposerMutationFailure(composerPayloadFailureCause(invocationDeadlineMs));
        }
        sendWaitMs = invocationDeadlineMs - Date.now();
        if (sendWaitMs <= 0) return returnComposerMutationFailure('composer_mutation_budget_exhausted');
      }
      // Reapply existing read-only destination predicates after composer mutation
      // and immediately before entering the actual dispatch boundary.
      if (!config.newChat) {
        const identity = readOwnedConversationIdentity(page, normalizeConversationUrl(config.chatUrl ?? ''));
        if (!identity.matched) {
          return returnOwnedConversationIdentityMismatch(
            identity, page, browser, invocationId, profileKey, sendCount,
            pollCount, navigation, incidents, journalWriteFailed, incident, false, boundGithubTarget(),
          );
        }
      } else {
        let currentUrl = '';
        try { currentUrl = String(page.url()); } catch { /* fail closed */ }
        if (!isBlankProjectSurfaceUrl(currentUrl, config.projectUrl ?? '')) {
          incident('invocation_blocker', 'fresh_conversation_surface_unavailable', 'return_local_error');
          return {
            page,
            browser,
            result: compactResult(
              'ui_contract_mismatch', 'invocation', 'fresh_conversation_surface_unavailable',
              invocationId, profileKey, sendCount, pollCount, navigation, incidents, {},
              journalWriteFailed,
            ),
          };
        }
      }
      let recoveryReclickArmed = false;
      const dispatchExisting = async (clickWaitMs: number) =>
        await dispatchStateLightSendAndObserveDelivery({
          page,
          browser,
          composer,
          sendButton,
          hasSendButton,
          marker,
          baselineUserNodeCount,
          sendWaitMs: clickWaitMs,
          invocationDeadlineMs,
          preSendAlertsAlreadyMarked: true,
          onDispatch: () => {
            beforeBrowserAction();
            // An own POST or completed server-marker witness may arrive after
            // the last DOM guard. Neither retry path may cross into a second
            // physical click once a positive for this invocation is known.
            if (sendAttempted && (held429Witness?.ownSubmissionIssued()
              || held429Witness?.serverMarkerPresent() === true)) {
              throw new Error('server_checked_reclick_guard_lost');
            }
            if (recoveryReclickArmed && (
              held429Witness?.ownSubmissionIssued()
              || held429Witness?.serverMarkerPresent() === true
              || !originalExactChat
              || page !== originalHeldPage
              || getOwnTargetInfo(browser)?.created !== true
              || cleanupAuthorityUnprovenPages.has(page)
              || browserOrPageDefinitelyLost(page, browser)
              || !readOwnedConversationIdentity(page, originalExactChat).matched
            )) throw new Error('server_checked_reclick_guard_lost');
            transitionStateLightTurnObservation({
              profileKey, invocationId, phase: 'dispatching', reason: 'dispatch_boundary_entered',
            });
            sendAttempted = true;
            afterSend = true; // Post-onDispatch exceptions must not become pre-Send failures.
            held429Witness?.markDispatch(marker, markedPayload);
          },
          ownSubmissionIssued: () => held429Witness?.ownSubmissionIssued() === true,
          onActionError: (diagnostic) => incident('send_transport_error', diagnostic, 'observe_delivery_no_resend'),
        });
      // Recapture S only while no Send was attempted; later retries keep the first SEND SHA.
      const existingSendHeadFailure = sendCount === 0 && !sendAttempted ? await capturePrAuthorSendHead() : null;
      if (existingSendHeadFailure) return existingSendHeadFailure;
      await recordGithubEffectBaseline();
      let delivery = await dispatchExisting(sendWaitMs);
      let repeated = false;
      if (hasSendButton && delivery.sendCount === 0 && delivery.witness === 'unproven'
        && delivery.preDispatchTimeoutProven === true
        && await existingRetryDomGuards({
          page, browser, composer, targetChatUrl: normalizeConversationUrl(config.chatUrl ?? ''),
          markedPayload, marker, baselineSnapshot, deadlineMs: invocationDeadlineMs,
        })) {
        // Only the first click's actual positive non-dispatch action result grants
        // this one optional repeat; an uncertain first action or Enter never does.
        if (await composerPayloadMatchesBeforeSend(composer, markedPayload, invocationDeadlineMs)
          && await readLosslessOwnedComposer(composer, invocationDeadlineMs, false,
            markedPayload.length) === markedPayload
          && originalExactChat && !browserOrPageDefinitelyLost(page, browser)
          && normalizeConversationUrl(String(page.url())) === originalExactChat
          && readOwnedConversationIdentity(page, originalExactChat).matched) {
          const repeatWaitMs = Math.min(MAX_LOCAL_READ_WAIT_MS, invocationDeadlineMs - Date.now());
          if (repeatWaitMs > 0) {
            repeated = true;
            delivery = await dispatchExisting(repeatWaitMs);
          }
        }
      }
      if (!repeated && hasSendButton && delivery.sendCount === 0
        && delivery.witness === 'unproven' && originalExactChat
        && page === originalHeldPage && getOwnTargetInfo(browser)?.created === true
        && !cleanupAuthorityUnprovenPages.has(page)) {
        const state = await observeExistingServerCheckedRecovery({
          page, browser, composer, targetChatUrl: originalExactChat,
          markedPayload, marker, baselineSnapshot,
          heldWitness: held429Witness, deadlineMs: invocationDeadlineMs,
        });
        if (state === 'server_marker_present') {
          delivery = { ...delivery, sendCount: 1, witness: 'owned_server_user_marker' };
        } else if (state === 'marker_absent_complete' && !held429Witness?.ownSubmissionIssued()
          && await readLosslessOwnedComposer(composer, invocationDeadlineMs) === markedPayload
          && await existingRetryDomGuards({
            page, browser, composer, targetChatUrl: originalExactChat,
            markedPayload, marker, baselineSnapshot, deadlineMs: invocationDeadlineMs,
          })
          // The guard above contains awaits. Recheck exact text after it so
          // a concurrent whitespace-only edit cannot authorize a re-click.
          && await readFreshStopVisible(page, invocationDeadlineMs) === false
          && await readLosslessOwnedComposer(composer, invocationDeadlineMs) === markedPayload
          && page === originalHeldPage && getOwnTargetInfo(browser)?.created === true
          && !cleanupAuthorityUnprovenPages.has(page)
          && !held429Witness?.ownSubmissionIssued()
          && !held429Witness?.serverMarkerPresent()
          && readOwnedConversationIdentity(page, originalExactChat).matched) {
          // A complete server-negative snapshot only permits the one guarded
          // physical re-click. It never certifies that the original did not Send.
          repeated = true;
          const remaining = Math.min(MAX_LOCAL_READ_WAIT_MS, invocationDeadlineMs - Date.now());
          if (remaining > 0) {
            recoveryReclickArmed = true;
            delivery = await dispatchExisting(remaining);
          }
        }
      }
      if (delivery.sendCount === 0) {
        if (browserOrPageDefinitelyLost(page, browser)) {
          deliveryProofPendingRecovery = true;
          if (!config.newChat) ownedConversationUrl = pageConversationUrl(page) ?? ownedConversationUrl;
          return null;
        }
        if (sendAttempted) {
          const recovery = await checkAccountLoadError();
          if (recovery && recovery !== 'recovered') return recovery;
          if (recovery === 'recovered') {
            zeroWitnessAccountRecovery = true;
            afterSend = true;
            return null;
          }
        }
        // No immediate positive witness is not permission to re-send or
        // terminalize an already attempted click/Enter.
        incident('send_observation_deferred', 'send_delivery_unproven', 'continue_observing_after_send');
        setHeartbeatPhase('post_send_observation');
        return null;
      }
      sendCount += delivery.sendCount;
      afterSend = true;
      setHeartbeatPhase('post_send_observation');
      if (!config.newChat && config.chatUrl) {
        const conversationUrl = normalizeConversationUrl(config.chatUrl);
        transitionStateLightTurnObservation({
          profileKey,
          invocationId,
          phase: 'sent_unharvested',
          reason: 'send_observed_existing_chat',
          sendCount,
          sendWitness: 'numeric_send_count',
          conversationUrl,
        });
        emitCancellationReceipt(conversationUrl);
      } else {
        transitionStateLightTurnObservation({
          profileKey,
          invocationId,
          phase: 'sent_unbound',
          reason: 'send_observed_fresh_chat',
          sendCount,
          sendWitness: 'numeric_send_count',
        });
      }
      return null;
    };

    // #2888: a pre-send contention failure (busy shared browser) is not a
    // verdict on this invocation's own tab. Pause inside this turn, then rerun
    // the fresh pre-send phase on the same owned Page. The existing invocation
    // deadline is the only budget; once Send was attempted nothing is retried.
    const withPausedPreSendRetry = async (
      attempt: () => Promise<TurnRunOutcome | undefined>,
    ): Promise<TurnRunOutcome | undefined> => {
      let previous: { outcome?: TurnRunOutcome; failure?: unknown; failed: boolean } | undefined;
      for (;;) {
        let outcome: TurnRunOutcome | undefined;
        let failure: unknown;
        let failed = false;
        try { outcome = await attempt(); } catch (error) { failure = error; failed = true; }
        const cause = failed
          ? (failure instanceof Error ? failure.message : String(failure))
          : outcome?.result.cause;
        // A retry that only ran out of the same invocation budget reports the
        // contention it retried, not a new budget cause.
        if (previous && !sendAttempted && !afterSend && sendCount === 0
          && PAUSED_RETRY_BUDGET_CAUSES.has(cause ?? '')) {
          if (previous.failed) throw previous.failure;
          return previous.outcome;
        }
        const delayMs = preSendPausedRetryDelayMs();
        const retry = (failed || outcome !== undefined) && isPreSendContentionCause(cause)
          && !sendAttempted && !afterSend && sendCount === 0 && !ownershipForfeited
          && (!outcome || (outcome.page === page && outcome.ownershipForfeited !== true
            && outcome.result.send_count === 0 && outcome.result.send_attempted !== true))
          && Boolean(page) && !browserOrPageDefinitelyLost(page, browser)
          && Date.now() + delayMs + COMPOSER_READINESS_WAIT_MS + FRESH_SEND_RESERVE_MS
            + FRESH_SEND_PREPARE_RESERVE_MS + deriveComposerInsertionBudgetMs(markedPayload)
            < invocationDeadlineMs;
        if (!retry) {
          if (failed) throw failure;
          return outcome;
        }
        previous = { outcome, failure, failed };
        incident('pre_send_contention_paused_retry', `${cause};delay_ms=${delayMs}`,
          'pause_then_retry_same_owned_page');
        await sleep(page, delayMs);
      }
    };
    if (config.newChat) {
      const freshOutcome = await withPausedPreSendRetry(async (): Promise<TurnRunOutcome | undefined> => {
        const entryAccountError = await checkAccountLoadError();
        if (entryAccountError && entryAccountError !== 'recovered') return entryAccountError;
        assertFreshOwner();
        const returnFreshPrepareFailure = (
          prepared: Awaited<ReturnType<typeof prepareStateLightFreshConversation>>,
        ): TurnRunOutcome | null => {
          if (prepared.state === 'ready') return null;
          // A swallowed internal navigation refusal must retain its named first-wall/cooldown cause.
          beforeBrowserAction();
          incident('invocation_blocker', prepared.cause, 'return_local_error');
          return {
            page,
            browser,
            result: compactResult(
              'ui_contract_mismatch',
              'invocation',
              prepared.cause,
              invocationId,
              profileKey,
              sendCount,
              pollCount, navigation, incidents,
              {},
              journalWriteFailed,
            ),
          };
        };

        const returnComposerBlocker = (
          composerState: { state: 'ready' } | { state: TurnState; cause: string },
        ): TurnRunOutcome | null => {
          if (composerState.state === 'ready' || composerState.cause === 'composer_unavailable') return null;
          incident('invocation_blocker', composerState.cause, 'return_local_error');
          return {
            page,
            browser,
            result: compactResult(
              composerState.state,
              'invocation',
              composerState.cause,
              invocationId,
              profileKey,
              sendCount,
              pollCount, navigation, incidents,
              {},
              journalWriteFailed,
            ),
          };
        };

        let initialPrepare = await prepareStateLightFreshConversation(
          page,
          config,
          profileKey,
          invocationId,
          guardedFreshPreparationNavigation,
          invocationDeadlineMs,
          Date.now,
          observeProductWall,
          2,
        );
        if (initialPrepare.state === 'recovery_required') {
          const recovery = await checkAccountLoadError();
          if (recovery && recovery !== 'recovered') return recovery;
          if (recovery === 'recovered') initialPrepare = await prepareStateLightFreshConversation(
            page, config, profileKey, invocationId, guardedFreshPreparationNavigation, invocationDeadlineMs,
            Date.now, observeProductWall, 2,
          );
          if (initialPrepare.state === 'recovery_required') return accountErrorTerminal();
        }
        const duringPrepareError = await checkAccountLoadError();
        if (duringPrepareError && duringPrepareError !== 'recovered') return duringPrepareError;
        assertFreshOwner();
        const initialPrepareFailure = returnFreshPrepareFailure(initialPrepare);
        if (initialPrepareFailure) return initialPrepareFailure;

        const initialComposer = await waitForComposerWithAccountRecovery(
          navigation.snapshotGoto() < 2
            ? Math.min(composerReadinessDeadline(), Date.now() + COMPOSER_READINESS_WAIT_MS)
            : composerReadinessDeadline(),
        );
        if ('result' in initialComposer) return initialComposer;
        let composerState = initialComposer;
        if (composerState.state !== 'ready' && composerState.cause === 'composer_unavailable'
          && createdFreshPage && navigation.snapshotGoto() < 2 && !remedialNavigationUsed()
          && !browserOrPageDefinitelyLost(page, browser)
          && Date.now() + COMPOSER_READINESS_WAIT_MS + FRESH_SEND_RESERVE_MS
            + deriveComposerInsertionBudgetMs(markedPayload) < invocationDeadlineMs) {
          // Reopen this invocation's blank Page once; the same navigation
          // counter also limits retries inside fresh preparation.
          const beforeReopen = await checkAccountLoadError();
          if (beforeReopen && beforeReopen !== 'recovered') return beforeReopen;
          if (beforeReopen !== 'recovered') {
            remedialNavigation.incumbent = true;
            await navigateOwnedTurnPage(page, config, navigation, invocationDeadlineMs, () => { beforeBrowserAction(); held429Witness?.beforeNavigation(); });
          }
          const reopened = await prepareStateLightFreshConversation(
            page, config, profileKey, invocationId, guardedFreshPreparationNavigation, invocationDeadlineMs,
            Date.now, observeProductWall, 2,
          );
          const prepareFailure = returnFreshPrepareFailure(reopened);
          if (prepareFailure) return prepareFailure;
          const afterReopen = await waitForComposerWithAccountRecovery(composerReadinessDeadline());
          if ('result' in afterReopen) return afterReopen;
          composerState = afterReopen;
        }
        assertFreshOwner();
        const initialComposerFailure = returnComposerBlocker(composerState);
        if (initialComposerFailure) return initialComposerFailure;

        let claimed = false;
        let sendAuthorized = true;
        let lastAttemptConversationUrl: string | undefined;
        for (let recovery = 0; recovery < STATE_LIGHT_FRESH_RECOVERY_ATTEMPTS && !claimed; recovery++) {
          if (recovery > 0) beforeBrowserAction();
          // A dispatched action with unknown delivery is never a pre-Send
          // collision license for another fresh Send.
          if (recovery > 0 && sendAttempted) {
            claimed = true;
            break;
          }
          if (recovery > 0) {
            const landingEvidence = await classifySendLandingEvidence(
              page,
              markedPayload,
              lastAttemptConversationUrl,
              invocationDeadlineMs,
            );
            if (landingEvidence === 'landed') {
              incident('fresh_conversation_collision', 'send_landed_no_resend', 'return_local_error');
              return {
                page,
                browser,
                result: compactResult(
                  'driver_error',
                  'invocation',
                  'fresh_conversation_collision_send_landed',
                  invocationId,
                  profileKey,
                  sendCount,
                  pollCount, navigation, incidents,
                  { ...(pageConversationUrl(page) ? { conversation_id: pageConversationUrl(page) } : {}) },
                  journalWriteFailed,
                ),
              };
            }
            if (landingEvidence === 'ambiguous') {
              incident('send_observation_error', 'fresh_conversation_send_state_ambiguous', 'return_local_error');
              return {
                page,
                browser,
                result: compactResult(
                  'driver_error',
                  'invocation',
                  'fresh_conversation_send_state_ambiguous',
                  invocationId,
                  profileKey,
                  sendCount,
                  pollCount, navigation, incidents,
                  { ...(pageConversationUrl(page) ? { conversation_id: pageConversationUrl(page) } : {}) },
                  journalWriteFailed,
                ),
              };
            }
            incident('fresh_conversation_collision', 'shared_fresh_conversation_surface', 'recover_on_isolated_surface');
            const beforeReprepare = await checkAccountLoadError();
            if (beforeReprepare && beforeReprepare !== 'recovered') return beforeReprepare;
            const prepared = await prepareStateLightFreshConversation(
              page,
              config,
              profileKey,
              invocationId,
              guardedFreshPreparationNavigation,
              invocationDeadlineMs,
              Date.now,
              observeProductWall,
              2,
            );
            if (prepared.state === 'recovery_required') {
              const accountFailure = await checkAccountLoadError();
              if (accountFailure && accountFailure !== 'recovered') return accountFailure;
              return accountErrorTerminal();
            }
            assertFreshOwner();
            const preparedFailure = returnFreshPrepareFailure(prepared);
            if (preparedFailure) return preparedFailure;
            const recoveredComposer = await waitForComposerWithAccountRecovery(composerReadinessDeadline());
            if ('result' in recoveredComposer) return recoveredComposer;
            composerState = recoveredComposer;
            assertFreshOwner();
            const composerFailure = returnComposerBlocker(composerState);
            if (composerFailure) return composerFailure;
            sendAuthorized = true;
          }

          if (sendAuthorized) {
            const baselineFailure = await captureBaseline();
            assertFreshOwner();
            if (baselineFailure) return baselineFailure;
            const sendFailure = await sendOwnedPrompt();
            if (sendFailure) return sendFailure;
            sendAuthorized = false;
            if (zeroWitnessAccountRecovery) {
              claimed = true;
              break; // send_attempted=true: never re-enter the fresh Send loop.
            }
          }

          if (sendAttempted && Date.now() >= freshUnboundReturnByMs) {
            incident('send_observation_deferred', 'fresh_conversation_url_wait_budget_exhausted', 'continue_observing_after_send');
            claimed = true;
            break;
          }
          const urlDeadline = Math.min(
            Date.now() + Math.min(30_000, config.timeoutMs),
            freshUnboundReturnByMs,
          );
          let conversationUrl: string | undefined;
          const beforeUrlWait = await checkAccountLoadError();
          if (beforeUrlWait && beforeUrlWait !== 'recovered') return beforeUrlWait;
          try {
            conversationUrl = await waitForConversationUrlAfterSend(
              page,
              config.projectUrl!,
              urlDeadline,
              sleep,
              INITIAL_POLL_MS,
            );
          } catch (error) {
            if (!browserOrPageDefinitelyLost(page, browser)) throw error;
            incident(
              'send_observation_deferred',
              'fresh_conversation_page_lost_after_send',
              'recover_same_conversation_no_resend',
            );
            claimed = true;
            break;
          }
          const afterUrlWait = await checkAccountLoadError();
          if (afterUrlWait && afterUrlWait !== 'recovered') return afterUrlWait;
          if (!conversationUrl && afterUrlWait === 'recovered') {
            claimed = true;
            break; // observe the original possibly delivered Send; do not retry.
          }
          if (!conversationUrl) {
            if (sendAttempted && Date.now() >= freshUnboundReturnByMs) {
              incident('send_observation_deferred', 'fresh_conversation_url_wait_budget_exhausted', 'continue_observing_after_send');
              claimed = true;
              break;
            }
            if (sendCount >= 1) {
              // A counted invocation-owned Send can leave the composer unchanged.
              // Its absent early URL is uncertainty, not proof of non-landing.
              incident(
                'send_observation_deferred',
                'fresh_conversation_url_not_observed',
                'continue_observing_after_send',
              );
              lastAttemptConversationUrl = pageConversationUrl(page) ?? lastAttemptConversationUrl;
              claimed = true;
              break;
            }
            if (sendAttempted) {
              incident('send_observation_deferred', 'fresh_conversation_url_not_observed', 'continue_observing_after_send');
              claimed = true;
              break;
            }
            incident('send_observation_error', 'fresh_conversation_url_not_observed', 'return_local_error');
            return {
              page,
              browser,
              result: compactResult(
                'send_failed',
                'invocation',
                'fresh_conversation_url_not_observed',
                invocationId,
                profileKey,
                sendCount,
                pollCount, navigation, incidents,
                { ...(pageConversationUrl(page) ? { conversation_id: pageConversationUrl(page) } : {}) },
                journalWriteFailed,
              ),
            };
          }
          lastAttemptConversationUrl = conversationUrl;
          if (!isSupportedChatGptConversationUrl(conversationUrl)) {
            incident('send_observation_error', 'fresh_conversation_url_unsupported', 'return_local_error');
            return {
              page,
              browser,
              result: compactResult(
                'driver_error',
                'invocation',
                'fresh_conversation_url_unsupported',
                invocationId,
                profileKey,
                sendCount,
                pollCount,
                navigation,
                incidents,
                { conversation_id: conversationUrl },
                journalWriteFailed,
              ),
            };
          }

          // The early URL alone cannot bind an invocation. The incumbent
          // post-send observer can bind later once the marker becomes visible.
          if (!(await freshProjectMarkerProven(page, conversationUrl, freshUnboundReturnByMs))) {
            incident('send_observation_deferred', 'fresh_conversation_marker_unproven', 'continue_observing_after_send');
            claimed = true;
            break;
          }
          if (sendAttempted && sendCount === 0 && Date.now() >= freshUnboundReturnByMs) {
            claimed = true;
            break; // A late census cannot extend this invocation's owner budget.
          }
          if (sendAttempted && sendCount === 0) {
            sendCount = 1;
            markerDerivedSend = true;
            zeroWitnessAccountRecovery = false;
            transitionStateLightTurnObservation({
              profileKey, invocationId, phase: 'sent_unbound',
              reason: 'fresh_owned_marker_observed', sendCount, sendWitness: 'owned_marker',
            });
          }
          // The bounded marker read may cross the unbound cutoff. A URL that
          // existed earlier cannot retrospectively authorize this first claim.
          if (Date.now() >= freshUnboundReturnByMs) {
            claimed = true;
            break;
          }
          const claim = tryClaimStateLightFreshConversation(
            profileKey,
            conversationUrl,
            invocationId,
            config.timeoutMs,
          );
          if (claim === 'contended') {
            const landingEvidence = await classifySendLandingEvidence(
              page,
              markedPayload,
              conversationUrl,
              invocationDeadlineMs,
            );
            if (landingEvidence === 'landed') {
              incident('fresh_conversation_collision', 'send_landed_no_resend', 'return_local_error');
              return {
                page,
                browser,
                result: compactResult(
                  'driver_error',
                  'invocation',
                  'fresh_conversation_collision_send_landed',
                  invocationId,
                  profileKey,
                  sendCount,
                  pollCount, navigation, incidents,
                  { ...(pageConversationUrl(page) ? { conversation_id: pageConversationUrl(page) } : {}) },
                  journalWriteFailed,
                ),
              };
            }
            if (landingEvidence === 'ambiguous') {
              incident('send_observation_error', 'fresh_conversation_send_state_ambiguous', 'return_local_error');
              return {
                page,
                browser,
                result: compactResult(
                  'driver_error',
                  'invocation',
                  'fresh_conversation_send_state_ambiguous',
                  invocationId,
                  profileKey,
                  sendCount,
                  pollCount, navigation, incidents,
                  { ...(pageConversationUrl(page) ? { conversation_id: pageConversationUrl(page) } : {}) },
                  journalWriteFailed,
                ),
              };
            }
            continue;
          }
          if (claim === 'claimed' || claim === 'owned') {
            if (!deliveryProofPendingRecovery) {
              transitionStateLightTurnObservation({
                profileKey,
                invocationId,
                phase: 'sent_unharvested',
                reason: 'fresh_conversation_url_bound',
                sendCount,
                sendWitness: markerDerivedSend ? 'owned_marker' : 'numeric_send_count',
                conversationUrl,
              });
            }
            claimed = true;
            ownedConversationUrl = conversationUrl;
            // The fresh Send positively owns this /c/<id> on the original Page too.
            // Keep an earlier account-list first wall instead of replacing it.
            if (!held429Witness?.current()) attachHeld429(page, conversationUrl);
            if (!deliveryProofPendingRecovery) emitCancellationReceipt(conversationUrl);
            break;
          }
        }

        if (!claimed) {
          const landingEvidence = await classifySendLandingEvidence(
            page,
            markedPayload,
            lastAttemptConversationUrl,
            invocationDeadlineMs,
          );
          if (landingEvidence === 'landed') {
            incident('fresh_conversation_collision', 'send_landed_no_resend', 'return_local_error');
            return {
              page,
              browser,
              result: compactResult(
                'driver_error',
                'invocation',
                'fresh_conversation_collision_send_landed',
                invocationId,
                profileKey,
                sendCount,
                pollCount, navigation, incidents,
                { ...(pageConversationUrl(page) ? { conversation_id: pageConversationUrl(page) } : {}) },
                journalWriteFailed,
              ),
            };
          }
          incident('fresh_conversation_recovery_exhausted', 'shared_fresh_conversation_surface', 'return_local_error');
          return {
            page,
            browser,
            result: compactResult(
              'driver_error',
              'invocation',
              'fresh_conversation_recovery_exhausted',
              invocationId,
              profileKey,
              sendCount,
              pollCount, navigation, incidents,
              { ...(pageConversationUrl(page) ? { conversation_id: pageConversationUrl(page) } : {}) },
              journalWriteFailed,
            ),
          };
        }
      });
      if (freshOutcome) return freshOutcome;
    } else {
      // #2854: the existing-chat pre-Send preparation reruns unchanged after one C4 reload.
      const runExistingPreSend = async (): Promise<TurnRunOutcome | null> => {
        const chatUrlTarget = normalizeConversationUrl(config.chatUrl ?? '');
        const beforeExistingIdentity = await checkAccountLoadError();
        if (beforeExistingIdentity && beforeExistingIdentity !== 'recovered') return beforeExistingIdentity;
        const preSendIdentity = readOwnedConversationIdentity(page, chatUrlTarget);
        if (!preSendIdentity.matched) {
          return returnOwnedConversationIdentityMismatch(
            preSendIdentity,
            page,
            browser,
            invocationId,
            profileKey,
            sendCount,
            pollCount,
            navigation,
            incidents,
            journalWriteFailed,
            incident,
            false,
            boundGithubTarget(),
          );
        }

        // Preserve late hydration without freezing reopen eligibility before it.
        // A short-budget turn keeps its original full readiness window unless
        // there is time to reserve a full watch or an actually finished turn.
        const insertionBudgetMs = deriveComposerInsertionBudgetMs(markedPayload);
        const postReopenReserveMs = EXISTING_GENERATION_RESUME_WINDOW_MS
          + insertionBudgetMs + MAX_LOCAL_READ_WAIT_MS;
        const remainingBeforeHydrationMs = invocationDeadlineMs - Date.now();
        const fullWatchHydrationRoom = remainingBeforeHydrationMs
          > postReopenReserveMs + 20_000;
        const canBoundInitialHydration = fullWatchHydrationRoom
          || (remainingBeforeHydrationMs > 20_000 + insertionBudgetMs + MAX_LOCAL_READ_WAIT_MS
            && await existingTurnHasNothingToResume(page, invocationDeadlineMs)
            && Date.now() + 20_000 + insertionBudgetMs + MAX_LOCAL_READ_WAIT_MS < invocationDeadlineMs);
        const initialHydrationWaitMs = Math.min(
          EXISTING_GENERATION_RESUME_WINDOW_MS,
          Math.max(20_000, remainingBeforeHydrationMs - postReopenReserveMs - INITIAL_POLL_MS),
        );
        const initialComposerDeadline = canBoundInitialHydration
          ? Math.min(composerReadinessDeadline(), Date.now() + initialHydrationWaitMs)
          : composerReadinessDeadline();
        const initialComposer = await waitForComposerWithAccountRecovery(initialComposerDeadline);
        if ('result' in initialComposer) return initialComposer;
        let composerState = initialComposer;
        // A present-tense idle snapshot cannot waive the incumbent 30s watcher.
        // Only the existing observed finished-action/alert branch may do so.
        const nothingToResumeBeforeReopen = composerState.state !== 'ready'
          && composerState.cause === 'composer_unavailable'
          && !browserOrPageDefinitelyLost(page, browser)
          && readOwnedConversationIdentity(page, chatUrlTarget).matched
          && await existingTurnHasNothingToResume(page, invocationDeadlineMs);
        const reopenReserveMs = insertionBudgetMs + MAX_LOCAL_READ_WAIT_MS
          + (nothingToResumeBeforeReopen ? 0 : EXISTING_GENERATION_RESUME_WINDOW_MS);
        if (composerState.state !== 'ready' && composerState.cause === 'composer_unavailable'
          && sendCount === 0 && !sendAttempted && !remedialNavigationUsed()
          && !browserOrPageDefinitelyLost(page, browser)
          && readOwnedConversationIdentity(page, chatUrlTarget).matched
          && Date.now() + reopenReserveMs < invocationDeadlineMs) {
          const stop = await readFreshStopVisible(page, invocationDeadlineMs);
          const observation = await readPageObservation(page, undefined, undefined, true, invocationDeadlineMs);
          if (stop === false && !observation.transcriptIncomplete
            && observation.snapshot?.complete === true
            && observation.pageTurnEvidence?.generationInProgress === false
            && observation.pageTurnEvidence?.continueGeneratingVisible !== true
            && observation.snapshot.carriers.some((carrier) =>
              carrier.role === 'user' && normalizeVisibleText(carrier.text).length > 0)
            && !browserOrPageDefinitelyLost(page, browser)
            && readOwnedConversationIdentity(page, chatUrlTarget).matched
            && Date.now() + reopenReserveMs < invocationDeadlineMs) {
            const reopenDeadlineMs = invocationDeadlineMs
              - (nothingToResumeBeforeReopen ? 0 : EXISTING_GENERATION_RESUME_WINDOW_MS)
              - insertionBudgetMs;
            remedialNavigation.incumbent = true;
            try {
              await navigateOwnedTurnPage(page, config, navigation, reopenDeadlineMs, () => { beforeBrowserAction(); held429Witness?.beforeNavigation(); });
            } catch (error) {
              if (browserOrPageDefinitelyLost(page, browser)) throw new Error('Target closed');
              const identity = readOwnedConversationIdentity(page, chatUrlTarget);
              if (!identity.matched) return returnOwnedConversationIdentityMismatch(
                identity, page, browser, invocationId, profileKey, sendCount,
                pollCount, navigation, incidents, journalWriteFailed, incident, false, boundGithubTarget(),
              );
              // Preserve the witnessed transport/timeout/operation cause.
              throw error;
            }
            if (browserOrPageDefinitelyLost(page, browser)) throw new Error('Target closed');
            const identity = readOwnedConversationIdentity(page, chatUrlTarget);
            if (!identity.matched) return returnOwnedConversationIdentityMismatch(
              identity, page, browser, invocationId, profileKey, sendCount,
              pollCount, navigation, incidents, journalWriteFailed, incident, false, boundGithubTarget(),
            );
            reopenedExistingComposer = true;
            // A composer reading from the old Page is not post-navigation evidence.
            preSendComposerState = 'not_probed';
            const reopenedComposer = await waitForComposerWithAccountRecovery(Math.min(
              composerReadinessDeadline(),
              reopenDeadlineMs,
            ));
            if ('result' in reopenedComposer) return reopenedComposer;
            composerState = reopenedComposer;
          }
        }
        if (composerState.state !== 'ready' && Date.now() >= invocationDeadlineMs) {
          return returnComposerMutationFailure('composer_mutation_budget_exhausted');
        }
        if (reopenedExistingComposer && composerState.state !== 'ready'
          && composerState.cause === 'composer_unavailable') {
          if (browserOrPageDefinitelyLost(page, browser)) throw new Error('Target closed');
          const identity = readOwnedConversationIdentity(page, chatUrlTarget);
          if (!identity.matched) return returnOwnedConversationIdentityMismatch(
            identity, page, browser, invocationId, profileKey, sendCount,
            pollCount, navigation, incidents, journalWriteFailed, incident, false, boundGithubTarget(),
          );
          if (Date.now() >= invocationDeadlineMs
            || !['absent', 'hidden', 'disabled', 'not_editable'].includes(preSendComposerState)) {
            // Exhausted renewed readiness without an affirmative post-goto
            // unavailable observation is a budget failure, not a missing editor.
            return returnComposerMutationFailure('composer_mutation_budget_exhausted');
          }
          return returnComposerMutationFailure('composer_unavailable');
        }
        // Preserve the pre-existing mutation fallback for initial readiness probes.
        // A very short timeout can make their reserved readiness window zero,
        // even though a physical composer remains actionable (#2495/#2538).
        if (composerState.state !== 'ready' && composerState.cause !== 'composer_unavailable') {
          incident('invocation_blocker', composerState.cause, 'return_local_error');
          return {
            page, browser,
            ...ownedPreSendFetch429CleanupFields(composerState.state, composerState.cause),
            result: compactResult(
              composerState.state, 'invocation', composerState.cause, invocationId,
              profileKey, sendCount, pollCount, navigation, incidents,
              composerState.cause === CONVERSATION_LENGTH_LIMIT_CAUSE
                ? {
                  next_action: conversationLengthLimitNextAction(sendCount),
                  ...(pageConversationUrl(page) ? { conversation_id: pageConversationUrl(page) } : {}),
                }
                : {},
              journalWriteFailed,
            ),
          };
        }
        if (reopenedExistingComposer) {
          const postReopenFailure = await verifyReopenedExistingPage();
          if (postReopenFailure) return postReopenFailure;
        }
        const baselineFailure = await captureBaseline();
        if (baselineFailure) return baselineFailure;
        // An idle return from a deadline-clamped watch is not safe settlement.
        const nothingToResume = reopenedExistingComposer
          && await existingTurnHasNothingToResume(page, invocationDeadlineMs);
        if (reopenedExistingComposer && !nothingToResume
          && Date.now() + EXISTING_GENERATION_RESUME_WINDOW_MS + insertionBudgetMs >= invocationDeadlineMs) {
          return returnComposerMutationFailure('composer_mutation_budget_exhausted');
        }
        const generationWatchStartedAt = Date.now();
        const existingGeneration = await waitForExistingGeneration(page, invocationDeadlineMs);
        if (existingGeneration === 'settled') {
          const settledBaselineFailure = await captureBaseline();
          if (settledBaselineFailure) return settledBaselineFailure;
        }
        if (existingGeneration === 'busy') return returnExistingBusy('stop_visible');
        if (reopenedExistingComposer && existingGeneration === 'idle' && !nothingToResume
          && Date.now() - generationWatchStartedAt < EXISTING_GENERATION_RESUME_WINDOW_MS) {
          return returnComposerMutationFailure('composer_mutation_budget_exhausted');
        }
        // Every existing-chat Send, reopened or ready, first passes the completion/Continue/Stop predicate (K5).
        if (reopenedExistingComposer || !config.newChat) {
          const afterWatchFailure = await verifyReopenedExistingPage();
          if (afterWatchFailure) return afterWatchFailure;
          if (reopenedExistingComposer && Date.now() + insertionBudgetMs >= invocationDeadlineMs) {
            return returnComposerMutationFailure('composer_mutation_budget_exhausted');
          }
        }
        const sendFailure = await sendOwnedPrompt();
        if (sendFailure) return sendFailure;
        return null;
      };
      const existingFailure = await runExistingPreSendWithC4Recovery(runExistingPreSend);
      if (existingFailure) return existingFailure;
    }

    const targetChatUrl = config.newChat
      ? undefined
      : normalizeConversationUrl(config.chatUrl ?? '');
    const ownedFreshLocalPostSendPage = (): boolean => {
      if (!config.newChat || !createdFreshPage || page !== originalHeldPage
        || ownershipForfeited || cleanupAuthorityUnprovenPages.has(page)
        || browserOrPageDefinitelyLost(page, browser) || sendCount < 1
        || targetChatUrl || ownedConversationUrl || !config.projectUrl) return false;
      try {
        return matchingFreshProjectLocalUrl(String(page.url()), config.projectUrl);
      } catch {
        return false;
      }
    };
    const beforePostDispatch = await checkAccountLoadError();
    if (beforePostDispatch && beforePostDispatch !== 'recovered') return beforePostDispatch;
    if (targetChatUrl && !browserOrPageDefinitelyLost(page, browser)) {
      const landingIdentity = readOwnedConversationIdentity(page, targetChatUrl);
      if (!landingIdentity.matched) {
        return returnOwnedConversationIdentityMismatch(
          landingIdentity,
          page,
          browser,
          invocationId,
          profileKey,
          sendCount,
          pollCount,
          navigation,
          incidents,
          journalWriteFailed,
          incident,
          sendCount >= 1,
          boundGithubTarget(),
        );
      }
    }

    if (config.newChat && ownedConversationUrl && !browserOrPageDefinitelyLost(page, browser)) {
      if (normalizeConversationUrl(String(page.url())) !== ownedConversationUrl) {
        beforeBrowserAction();
        attachHeld429(page, ownedConversationUrl);
        held429Witness?.beforeNavigation();
      }
      await navigateToProjectConversationIfNeeded(
        page,
        ownedConversationUrl,
        navigation,
      );
    }

    const startedAt = Date.now();
    // Do not restart the original invocation's post-Send observation clock.
    const hardAbsoluteDeadline = Math.min(invocationDeadlineMs, invocationStartedAt + STATE_LIGHT_MAX_TIMEOUT_MS);
    const softDeadline = Math.min(startedAt + config.timeoutMs, hardAbsoluteDeadline);
    let hardExhaustionDeadline = hardAbsoluteDeadline;
    const postSendSleep = async (ms: number): Promise<void> => {
      const remaining = hardExhaustionDeadline - Date.now();
      if (remaining > 0) await sleep(page, Math.min(ms, remaining));
    };
    const dispatchDeadline = startedAt + Math.min(DISPATCH_OBSERVATION_MS, config.timeoutMs);
    let lastReadyReply = '';
    let lastReadyObservedText = '';
    let bestReadyReply = '';
    let stableReads = 0;
    let lastReadyAssistantIdentity = '';
    let uncertainCause = '';
    let observedUserHeads: string[] | undefined;
    let ownedPromptEverSeen = false;
    let persistedOriginalMarkerProof = false;
    let ownedCarrierKey: string | undefined;
    let lastMarkerlessSnapshotSignature = '';
    let completionReadySeen = false;
    // First read of an unreadable reply that shows the owned end line (reply_dom_unsupported).
    let unreadableReplySince: number | undefined;
    // #2873: the latest finished, nonempty assistant reply observed after the
    // visible owned marker. A later read error, incomplete transcript, proof
    // gap or elapsed deadline does not erase it; new generation does.
    let observedCompletedReply = '';
    // The page conversation URL at the read that latched the reply (empty when
    // the Page had no durable conversation URL yet).
    let observedCompletionPageUrl = '';
    let deadEvidenceReads = 0;
    let markerlessFinishedReads = 0;
    let markerlessReloadUsed = false;
    let freshMarkerlessReply = '';
    let streamRecoveryBannerReads = 0;
    let streamRecoveryBannerCause: string | undefined;
    let streamRecoveryBannerRoute: 'local' | 'durable' | undefined;
    let streamRecoveryBannerFirstHeading: string | undefined;
    let streamRecoveryBannerLastIteration = -1;
    let bannerPollIteration = 0;
    // Roleless recovery banners outlive the turn that raised them; one ends this
    // turn only after its own Stop was seen or the Stop grace since the send ran out.
    let ownedGenerationSeen = false;
    let firstSentPollAt: number | undefined;
    let sendObservationDeferredLogged = false;
    const updateHeartbeatForPoll = (decision: PageObservationDecision): void => {
      heartbeatDecision = decision;
      heartbeatStableReads = stableReads;
      heartbeatCompletionReady = completionReadySeen;
      heartbeatLastReply = decision.state === 'ready' && decision.reply
        ? decision.reply
        : (bestReadyReply || lastReadyReply);
    };

    const recoveryState: PostSendRecoveryState = {
      lossEpoch: 0,
      successorCreated: false,
      cleanupAuthorityPage: page,
      stopAuthorityPage: page,
      ...(targetChatUrl ?? ownedConversationUrl
        ? { immutableConversationUrl: targetChatUrl ?? ownedConversationUrl }
        : {}),
    };
    let faultActuatorUsed = false;

    const recoveryFailureOutcome = (
      failure: PostSendRecoveryFailure,
    ): TurnRunOutcome => {
      incident(failure.eventClass, failure.cause, failure.action);
      return {
        browser: failure.browser,
        ...(failure.stopAuthorityPage ? {
          page: failure.stopAuthorityPage,
          stopAuthorityPage: failure.stopAuthorityPage,
        } : {}),
        cleanupAction: 'preserve',
        result: compactResult(
          // An unproved attempted Send remains possibly delivered at its original cutoff,
          // even when a lost-Page recovery census cannot complete.
          !config.newChat && sendAttempted && sendCount === 0
            && Date.now() >= invocationDeadlineMs
            ? 'observation_uncertain'
            : failure.state,
          'invocation',
          failure.cause,
          invocationId,
          profileKey,
          sendCount,
          pollCount,
          navigation,
          incidents,
          { ...(sendAttempted ? { send_attempted: true } : {}) },
          journalWriteFailed,
        ),
      };
    };

    const recoverCurrentObservation = async (localFetchFailure = false): Promise<TurnRunOutcome | null> => {
      // Reuse the existing read-only recovery adapter and preserve the lifecycle
      // graph's recoverCurrentObservation owner for its page/context census.
      // Positive page/browser loss retains its independent recovery cap.
      // The fresh unbound-only cutoff bounds recovery, not an owned reply.
      if (!localFetchFailure && recoveryState.lossEpoch === 0) {
        hardExhaustionDeadline = Math.min(
          hardExhaustionDeadline,
          Date.now() + CONFIRMED_OWNED_PAGE_LOSS_RECOVERY_MS,
        );
      }
      const recoveryDeadlineMs = config.newChat && !ownedConversationUrl && !ownedPromptEverSeen
        ? Math.min(hardExhaustionDeadline, freshUnboundReturnByMs)
        : !config.newChat && sendAttempted && sendCount === 0
          ? Math.min(hardExhaustionDeadline, invocationDeadlineMs)
          : hardExhaustionDeadline;
      const recoveryAdapter: PostSendRecoveryAdapter = {
      accountActionBlocker: () => {
        const observed = held429Witness?.current();
        if (observed) return observed.wall_kind === 'rate_limit' ? 'account_cooldown_active' : observed.wall_kind;
        const cooldown = readStateLightAccountCooldown(profileKey);
        if (cooldown.diagnostic) {
          incident('shared_account_cooldown_diagnostic', cooldown.diagnostic, 'fail_open');
        }
        return cooldown.active ? 'account_cooldown_active' : undefined;
      },
      uninspectedPotentialPages: async (activeBrowser, immutableUrl) => {
        const binding = getOwnTargetInfo(activeBrowser);
        if (!binding) throw new Error('recovery_target_binding_unavailable');
        return await countUninspectedRecoveryTargets(
          config.cdp, [binding.targetId, ...binding.successorTargetIds],
          immutableUrl, recoveryDeadlineMs,
        );
      },
      enumeratePages: async (activeBrowser) => {
        const contexts = (activeBrowser as any).contexts();
        if (!Array.isArray(contexts) || contexts.length !== 1) {
          throw new Error('recovery_context_count_unproven');
        }
        const pages = contexts[0].pages();
        if (!Array.isArray(pages)) throw new Error('recovery_page_enumeration_failed');
        const targetUrl = recoveryState.immutableConversationUrl;
        if (!targetUrl) {
          if (!(localFetchFailure && config.newChat && config.projectUrl)) return pages;
          // Only exclude a foreign project before transcript reads when its
          // canonical project identity is positively established. Unknown or
          // unreadable URLs remain in the census and fail closed.
          return pages.filter((candidate: any) => {
            try {
              const url = String(candidate.url());
              const parsed = new URL(url);
              const projectSegment = /^\/g\/(g-p-[^/]+)\/c\/[^/]+$/i.exec(parsed.pathname)?.[1];
              return !(projectSegment
                && projectConversationUrlMatchesProject(url, parsed.origin + '/g/' + projectSegment)
                && !projectConversationUrlMatchesProject(url, config.projectUrl!));
            } catch {
              return true;
            }
          });
        }
        return pages.filter((candidate: any) => {
          try {
            return normalizeConversationUrl(String(candidate.url())) === targetUrl;
          } catch {
            return false;
          }
        });
      },
      pageUrl: (candidate) => String((candidate as any).url()),
      normalizeConversationUrl,
      isSupportedConversationUrl: isSupportedChatGptConversationUrl,
      readAuthoritativeMessages: async (candidatePage) => {
        const remainingMs = recoveryDeadlineMs - Date.now();
        if (remainingMs <= 0) return { messages: [], incomplete: true };
        try {
          return await boundedBrowserRead(
            readRecoveryAuthoritativeUserMessages(candidatePage),
            Math.min(MAX_LOCAL_READ_WAIT_MS, remainingMs),
            'recovery_authoritative_read_timeout',
          );
        } catch {
          return { messages: [], incomplete: true };
        }
      },
      browserDefinitelyDisconnected: (candidateBrowser) => {
        try {
          return typeof (candidateBrowser as any)?.isConnected === 'function'
            && (candidateBrowser as any).isConnected() === false;
        } catch {
          return false;
        }
      },
      pageDefinitelyLost: (candidatePage) => {
        try {
          return typeof (candidatePage as any)?.isClosed === 'function'
            && (candidatePage as any).isClosed() === true;
        } catch {
          return false;
        }
      },
      reconnect: async () => {
        const previous = getOwnTargetInfo(browser);
        if (!previous) throw new Error('ui_contract_mismatch:recovery_target_unbound');
        if (recoveryDeadlineMs <= Date.now()) throw new Error('browser_operation_timeout:recovery_deadline');
        const observed = await attachOwnTarget(chromium, {
          mode: 'own-target',
          cdp: config.cdp,
          deadlineMs: recoveryDeadlineMs,
          cleanupBudgetMs: RESOURCE_CLEANUP_BOUND_MS,
          postSend: true,
          pinnedTargetId: previous.targetId,
          chatUrl: recoveryState.immutableConversationUrl,
          newChat: false,
        });
        return observed.browser;
      },
      createSuccessor: async (activeBrowser, immutableConversationUrl) => {
        beforeBrowserAction();
        const recoveryBudget = createTurnOperationBudget(
          Math.max(0, recoveryDeadlineMs - Date.now()),
        );
        const successor = await createDedicatedTurnPage(activeBrowser, recoveryBudget);
        attachHeld429(successor, immutableConversationUrl);
        beforeBrowserAction();
        held429Witness?.beforeNavigation();
        navigation.recordGoto();
        await successor.goto(immutableConversationUrl, {
          waitUntil: 'domcontentloaded',
          timeout: Math.min(STATE_LIGHT_NAVIGATION_TIMEOUT_MS, Math.max(1, recoveryDeadlineMs - Date.now())),
        });
        return successor;
      },
      sleep: async (milliseconds) => {
        // An unproved attempted existing-chat Send cannot poll past its original cutoff.
        const remainingMs = !config.newChat && sendAttempted && sendCount === 0
          ? recoveryDeadlineMs - Date.now()
          : milliseconds;
        if (remainingMs <= 0) return;
        const waitMs = Math.min(milliseconds, remainingMs);
        if (recoveryHooks.sleep) {
          await recoveryHooks.sleep(waitMs);
        } else {
          await postSendSleep(waitMs);
        }
      },
      now: () => Date.now(),
      };
      let recovered: PostSendRecoveryResult;
      if (localFetchFailure) {
        // This invocation's local-chatgpt: tab lost the initial Send fetch.
        // Server execution is unknown; use only existing browser census evidence.
        const census = await takeRecoveryCensus(browser, marker, recoveryAdapter);
        const committedAfterCensus = verifiedExternalPrimary();
        if (committedAfterCensus) return committedAfterCensus;
        const matches = census.pages.filter((candidate) => candidate.eligible);
        const unbound = (cause: string): TurnRunOutcome => {
          incident('post_send_observation_error', cause, 'retain_page_no_resend');
          revokeCleanupAuthority(page);
          return {
            page, browser, cleanupAction: 'preserve',
            result: compactResult(
              'observation_uncertain', 'invocation', cause,
              invocationId, profileKey, sendCount, pollCount, navigation, incidents,
              { send_attempted: true, next_action: isObservationRecoveryCause(cause)
                ? freshObservationRecoveryAction(boundGithubTarget())
                : githubFirstOwnerRecoveryNextAction(boundGithubTarget()) },
              journalWriteFailed,
            ),
          };
        };
        if (census.monotonicAmbiguity || matches.length > 1) {
          return unbound('owned_prompt_marker_ambiguous');
        }
        if (!census.complete) return unbound(recoveryAdapter.accountActionBlocker?.() ?? 'owned_conversation_recovery_census_failed');
        if (matches.length === 0) return unbound('fresh_send_fetch_failed');
        const match = matches[0]!;
        if (!config.projectUrl || !projectConversationUrlMatchesProject(match.normalizedUrl, config.projectUrl)) {
          return unbound('recovered_fresh_owner_marker_or_project_unproven');
        }
        recovered = {
          kind: 'recovered', browser, page: match.page,
          conversationUrl: match.normalizedUrl, cleanupOwned: false,
          lossEpoch: recoveryState.lossEpoch,
        };
      } else {
        recovered = await runPostSendRecovery({
        browser,
        currentPage: page,
        marker,
        hardDeadlineMs: recoveryDeadlineMs,
        pollMs: Math.min(config.pollMs, 1_000),
        state: recoveryState,
        observer: recoveryHooks.observer,
        adapter: recoveryAdapter,
      });
      }

      browser = recovered.browser;
      const committedAfterRecovery = verifiedExternalPrimary();
      if (committedAfterRecovery) return committedAfterRecovery;
      if (recovered.kind === 'failure') return recoveryFailureOutcome(recovered);
      if (deliveryProofPendingRecovery) {
        sendCount = 1;
        afterSend = true;
        deliveryProofPendingRecovery = false;
      } else if (!config.newChat && sendAttempted && sendCount === 0) {
        // A successful exact-chat recovery already requires one unique
        // invocation-owned marker. Count it before persisting the irreversible
        // sent_unharvested observation, not on the next DOM poll.
        sendCount = 1;
        afterSend = true;
        markerDerivedSend = true;
        zeroWitnessAccountRecovery = false;
      }
      if (config.newChat && !ownedConversationUrl) {
        const recoveredMarkerProven = await freshProjectMarkerProven(
          recovered.page, recovered.conversationUrl, recoveryDeadlineMs,
        );
        // A probe may commit while this final read is awaiting the Page.
        // Publication truth outranks either marker refusal or phase rollback.
        const committedAfterRecoveryMarkerRead = verifiedExternalPrimary();
        if (committedAfterRecoveryMarkerRead) return committedAfterRecoveryMarkerRead;
        if (!recoveredMarkerProven) {
          incident('post_send_observation_error', 'recovered_fresh_owner_marker_or_project_unproven', 'retain_page_no_resend');
          return {
            page: recovered.page,
            browser,
            cleanupAction: 'preserve',
            result: compactResult(
              'observation_uncertain', 'invocation',
              'recovered_fresh_owner_marker_or_project_unproven',
              invocationId, profileKey, sendCount, pollCount, navigation,
              incidents, {}, journalWriteFailed,
            ),
          };
        }
        let claim: ReturnType<typeof tryClaimStateLightFreshConversation>;
        try {
          claim = tryClaimStateLightFreshConversation(
            profileKey,
            recovered.conversationUrl,
            invocationId,
            config.timeoutMs,
          );
        } catch {
          claim = 'contended';
        }
        if (claim === 'contended') {
          ownershipForfeited = true;
          incident(
            'ownership_fence_lost',
            'state_light_recovered_conversation_claim_contended',
            'retain_owned_page_no_resend',
          );
          return {
            page: recovered.page,
            browser,
            ownershipForfeited: true,
            cleanupAction: 'preserve',
            result: compactResult(
              'driver_error',
              'invocation',
              'state_light_recovered_conversation_claim_contended',
              invocationId,
              profileKey,
              sendCount,
              pollCount,
              navigation,
              incidents,
              { conversation_id: recovered.conversationUrl },
              journalWriteFailed,
            ),
          };
        }
        ownedConversationUrl = recovered.conversationUrl;
        emitCancellationReceipt(recovered.conversationUrl);
      }
      if (config.newChat) emitCancellationReceipt(recovered.conversationUrl);
      const committedBeforeRecoveryBinding = transitionUnlessProbeCommitted({
        profileKey,
        invocationId,
        phase: 'sent_unharvested',
        reason: 'recovered_conversation_url_bound',
        sendCount,
        sendWitness: markerDerivedSend ? 'owned_marker' : 'numeric_send_count',
        conversationUrl: recovered.conversationUrl,
      });
      if (committedBeforeRecoveryBinding) return committedBeforeRecoveryBinding;

      if (localFetchFailure && createdFreshPage && page === originalHeldPage
        && recovered.page !== page && !cleanupAuthorityUnprovenPages.has(page)
        && freshCleanup && sendCount === 1 && sendAttempted
        && ownedConversationUrl === recovered.conversationUrl) {
        // Hold the created dead tab separately: reassigning `page` must not
        // discard its identity or make the recovered/sibling tab closable.
        freshCleanup.ownedDeadLocalPage = page;
        freshCleanup.ownedDeadLocalUrl = String(page.url());
        freshCleanup.ownedDeadLocalConversationUrl = recovered.conversationUrl;
        freshCleanup.ownedDeadLocalTimeoutMs = config.timeoutMs;
      }
      page = recovered.page;
      if (held429Page !== page || (config.newChat && !held429Witness?.current())) {
        attachHeld429(page, recovered.conversationUrl);
      }
      if (!recovered.cleanupOwned && page && typeof page === 'object') {
        revokeCleanupAuthority(page);
      }
      recoveryState.immutableConversationUrl = recovered.conversationUrl;
      // Issue #1283 owns recovered-page integration. Do not fabricate a new
      // pre-send baseline from a post-send successor; markerless harvest stays
      // disabled after recovery until that sibling path supplies its own proof.
      baselineSnapshot = undefined;
      baselineCount = 0;
      return null;
    };

    const ownedLocalFetchFailureVisible = async (): Promise<boolean> => {
      if (!config.newChat || !config.projectUrl || ownedConversationUrl || sendCount !== 1
        || browserOrPageDefinitelyLost(page, browser)) return false;
      return await ownedLocalFetchFailureVisibleOnPage(
        page, config.projectUrl,
        Math.min(freshUnboundReturnByMs, Date.now() + MAX_LOCAL_READ_WAIT_MS),
      );
    };

    // An independent read-only Page probe may have committed the original
    // invocation's complete primary while the driver saw an incomplete DOM.
    // Verify the actual committed output, not merely an observed path or phase.
    const verifiedExternalPrimary = (): TurnRunOutcome | null => {
      let verified: ReturnType<typeof readVerifiedStateLightHarvestedPrimary>;
      try {
        verified = readVerifiedStateLightHarvestedPrimary({
          profileKey, invocationId, marker, target: destination.finalPath,
        });
      } catch {
        return null;
      }
      if (!verified) return null;
      sendCount = 1;
      ownedPromptEverSeen = true;
      markerDerivedSend = verified.sendWitness === 'owned_marker';
      // #2907: the probe stored the reply's end-line classification with the bytes. A cut reply is
      // never reported ok; the output holds its partial text.
      const incomplete = verified.replyComplete === false;
      return {
        page, browser,
        publicationState: 'committed_ok',
        ...(ownedConversationUrl ? { profileKey, ownedConversationUrl } : {}),
        ...(ownershipForfeited ? { ownershipForfeited: true } : {}),
        result: compactResult(
          incomplete ? 'reply_incomplete' : 'ok',
          incomplete ? 'invocation' : 'none',
          incomplete ? 'reply_end_line_missing' : 'completed_page_probe_primary',
          invocationId, profileKey, 1, pollCount, navigation, incidents,
          {
            ...(sendAttempted ? { send_attempted: true } : {}),
            ...(pageConversationUrl(page) ? { conversation_id: pageConversationUrl(page) } : {}),
            output: { byte_length: verified.byteLength, sha256: verified.sha256 },
            ...(incomplete ? { next_action: replyIncompleteNextAction() } : {}),
          },
          journalWriteFailed,
        ),
      };
    };
    // A probe can commit while a driver read is awaited. Revalidate the exact
    // committed bytes before any competing phase mutation, and on only the
    // harvested-phase race. Unrelated observation errors must still surface.
    const transitionUnlessProbeCommitted = (
      input: Parameters<typeof transitionStateLightTurnObservation>[0],
    ): TurnRunOutcome | null => {
      const committed = verifiedExternalPrimary();
      if (committed) return committed;
      try {
        transitionStateLightTurnObservation(input);
      } catch (error) {
        if (error instanceof Error && error.message === 'observation_phase_transition_invalid') {
          const raced = verifiedExternalPrimary();
          if (raced) return raced;
        }
        throw error;
      }
      return null;
    };
    // The early unbound cutoff remains valid ONLY while the original owned
    // marker is unproven. A verified marker (including on a local-chatgpt URL)
    // continues through the original absolute deadline for a late full reply.
    const unprovenFreshCutoff = (): TurnRunOutcome | null => {
      if (!config.newChat || ownedConversationUrl || ownedPromptEverSeen
        || (!sendAttempted && sendCount < 1) || Date.now() < freshUnboundReturnByMs) return null;
      incident('post_send_observation_error', 'fresh_conversation_owner_unproven', 'terminal_cleanup_no_resend');
      return {
        page, browser,
        result: compactResult(
          'observation_uncertain', 'invocation', 'fresh_conversation_owner_unproven',
          invocationId, profileKey, sendCount, pollCount, navigation, incidents,
          { ...(sendAttempted ? { send_attempted: true } : {}),
            next_action: freshObservationRecoveryAction(boundGithubTarget()) },
          journalWriteFailed,
        ),
      };
    };
    // Each iteration rechecks a same-invocation committed primary before any
    // mutable Send-count/late-URL transition or new transcript acquisition.
    // #2718 AUTHOR EFFECT: the same bound OPEN PR/ref moved past the SEND SHA
    // while this invocation is in flight. Truthful `ok` without reply bytes;
    // no Stop. #2780: the original Page settles, bounded by this turn's own
    // deadline, then takes the guarded close or stays preserved.
    const prAuthorEffect = async (): Promise<TurnRunOutcome | null> => {
      if (!prAuthorBinding || !prAuthorSendHead || (!sendAttempted && sendCount === 0)) return null;
      if (Date.now() < prAuthorNextHeadPollAt) return null;
      prAuthorNextHeadPollAt = Date.now() + Math.max(config.pollMs, PR_AUTHOR_HEAD_POLL_FLOOR_MS);
      if (Date.now() >= hardExhaustionDeadline) return null;
      const live = await (prAuthorTurnHooks.readHead ?? readPrAuthorHeadViaPackGh)(prAuthorBinding)
        .catch(() => undefined);
      // An effect observed only after the absolute deadline is not in flight:
      // the incumbent deadline result stands.
      if (Date.now() >= hardExhaustionDeadline) return null;
      if (!prAuthorHeadEffect(prAuthorSendHead, live)) return null;
      // A genuine reply already published for this invocation stays the result.
      const committed = verifiedExternalPrimary();
      if (committed) return committed;
      incident('author_effect', 'author_effect_pr_head_changed', 'retain_page_no_stop_no_close');
      return {
        page, browser, cleanupAction: 'preserve',
        authorEffectSettleUntilMs: Math.min(hardExhaustionDeadline, Date.now() + AUTHOR_EFFECT_SETTLE_CAP_MS),
        result: compactResult(
          'ok', 'none', 'author_effect_pr_head_changed',
          invocationId, profileKey, sendCount, pollCount, navigation, incidents,
          {
            send_attempted: true,
            next_action: PR_AUTHOR_EFFECT_NEXT_ACTION,
            ...(pageConversationUrl(page) ? { conversation_id: pageConversationUrl(page) } : {}),
          },
          journalWriteFailed,
        ),
      };
    };
    // #2873: a completed reply already observed after the visible owned marker
    // is the turn's result. Publish it through the normal primary path instead
    // of returning a proof-only or deadline uncertainty. Real page loss, walls,
    // foreign users and send failures are not vetoes and keep their outcome.
    // `conversationId` is the URL the ownership guard verified before this
    // await; the Page URL is not re-read after publication.
    const publishObservedCompletion = async (
      observedReply: string,
      owned: ObservedCompletionOwnership,
    ): Promise<TurnRunOutcome> => {
      let reply = observedReply;
      const committed = verifiedExternalPrimary();
      if (committed) return committed;
      // #2907: every owned prompt asks for the end line; a reply without it was cut short.
      const replyEnd = classifyOwnedReplyEnd(reply, marker);
      reply = replyEnd.text;
      const publication = await finalizeStateLightPrimaryPublication({
        profileKey,
        invocationId,
        target: destination.finalPath,
        bytes: reply,
        replyComplete: replyEnd.complete,
        publish: () => publishStateLightReply(destination.finalPath, invocationId, reply),
      });
      if (publication.state !== 'committed_ok') {
        incident('output_publication_error', publication.cause ?? publication.state, 'return_local_error');
        return {
          page, browser,
          publicationState: publication.state,
          result: {
            ...compactResult(
              publication.state === 'conflict' ? 'output_conflict' : 'driver_error',
              'invocation', publication.cause ?? publication.state,
              invocationId, profileKey, sendCount, pollCount, navigation, incidents,
              { ...(owned.conversationId ? { conversation_id: owned.conversationId } : {}) },
              journalWriteFailed,
            ),
            ...(publication.retirement_cleanup_required ? { retirement_cleanup_required: true } : {}),
          },
        };
      }
      return {
        page, browser,
        publicationState: publication.state,
        ...(ownedConversationUrl ? { profileKey, ownedConversationUrl } : {}),
        ...(ownershipForfeited ? { ownershipForfeited: true } : {}),
        result: {
          ...compactResult(
            replyEnd.complete ? 'ok' : 'reply_incomplete', replyEnd.complete ? 'none' : 'invocation',
            replyEnd.complete ? 'completed_page_only' : 'reply_end_line_missing',
            invocationId, profileKey, sendCount, pollCount, navigation, incidents,
            {
              ...(replyEnd.complete ? {} : { next_action: replyIncompleteNextAction() }),
              ...(owned.conversationId ? { conversation_id: owned.conversationId } : {}),
              output: { byte_length: publication.output_bytes!, sha256: publication.output_sha256! },
            },
            journalWriteFailed,
          ),
          ...(publication.retirement_cleanup_required ? { retirement_cleanup_required: true } : {}),
        },
      };
    };
    // The latched reply is published only while the existing ownership checks
    // still hold for this Page: not lost or forfeited, the exact target
    // conversation for a continued chat, and the live fresh-claim fence (or the
    // held created Page in this project) for a new chat.
    // The guard returns the conversation URL it verified (none on an unclaimed
    // project surface), so publication never re-reads a URL that may have moved.
    const observedCompletionStillOwned = (): ObservedCompletionOwnership | null => {
      if (browserOrPageDefinitelyLost(page, browser) || ownershipForfeited) return null;
      if (targetChatUrl) {
        const identity = readOwnedConversationIdentity(page, targetChatUrl);
        return identity.matched ? { conversationId: identity.pageUrl ?? targetChatUrl } : null;
      }
      if (!config.newChat) return null;
      if (ownedConversationUrl) {
        if (!freshClaimOwnerFenceValid(profileKey, ownedConversationUrl, invocationId, config.timeoutMs)) return null;
        const identity = readOwnedConversationIdentity(page, ownedConversationUrl);
        return identity.matched ? { conversationId: identity.pageUrl ?? ownedConversationUrl } : null;
      }
      if (!createdFreshPage || page !== originalHeldPage || !config.projectUrl) return null;
      try {
        const url = String(page.url());
        if (matchingFreshProjectLocalUrl(url, config.projectUrl)
          || isBlankProjectSurfaceUrl(url, config.projectUrl)) return { conversationId: undefined };
        // An unclaimed fresh Page owns only the conversation it showed when the
        // marked reply was latched. A durable URL that first appears after the
        // latch is unchecked; only the fresh-claim branch above may accept it.
        const current = readProjectConversationUrl(page, config.projectUrl);
        return current && observedCompletionPageUrl && pageConversationUrl(page) === observedCompletionPageUrl
          ? { conversationId: observedCompletionPageUrl }
          : null;
      } catch {
        return null;
      }
    };
    // A complete read that shows renewed generation or a different last
    // assistant reply disproves the latched reply, with or without the owned
    // marker. An incomplete or failed read never does.
    const completeReadDisprovesLatch = (read: {
      readonly messages: readonly PageMessage[];
      readonly transcriptIncomplete: boolean;
      readonly ownedWindowCompletionReady: boolean;
      readonly pageTurnEvidence?: BrowserGptPageTurnEvidence;
    }): boolean => {
      if (!observedCompletedReply || read.transcriptIncomplete) return false;
      if (read.pageTurnEvidence?.generationInProgress === true) return true;
      if (hasOwnedUserMessage(read.messages, marker) && !read.ownedWindowCompletionReady) return true;
      // Only an assistant after the pre-Send baseline can be a changed reply; a
      // snapshot showing just the pre-Send history says nothing about it.
      const assistants = read.messages.slice(baselineCount).filter((message) => message.role === 'assistant');
      const last = assistants[assistants.length - 1];
      return Boolean(last && normalizeVisibleText(last.text)
        && normalizeVisibleText(last.text) !== normalizeVisibleText(observedCompletedReply));
    };
    const preferObservedCompletion = async (
      outcome: TurnRunOutcome | null,
    ): Promise<TurnRunOutcome | null> => {
      if (!outcome || !observedCompletedReply || sendCount < 1) return outcome;
      if (!isPostSendProofVeto(outcome.result.state, outcome.result.cause)) return outcome;
      const owned = observedCompletionStillOwned();
      if (!owned) return outcome;
      return publishObservedCompletion(observedCompletedReply, owned);
    };
    while (true) {
      const independentlyCommitted = verifiedExternalPrimary();
      if (independentlyCommitted) return independentlyCommitted;
      const authorEffect = await prAuthorEffect();
      if (authorEffect) return authorEffect;
      if (Date.now() >= hardExhaustionDeadline) {
        const owned = observedCompletedReply && sendCount >= 1 ? observedCompletionStillOwned() : null;
        if (owned) return publishObservedCompletion(observedCompletedReply, owned);
        const cause = uncertainCause || 'post_send_absolute_deadline_elapsed';
        const originalObservation = (() => {
          try { return readStateLightTurnObservation(profileKey, invocationId); }
          catch { return undefined; }
        })();
        const landed = sendCount === 1 && (originalObservation?.owned_marker_confirmed === true
          || originalObservation?.send_witness === 'owned_marker');
        // Retain the actual previously owned URL, never the merely observed project surface.
        const ownedLocator = (targetChatUrl || ownedConversationUrl)
          ? observedCompletionStillOwned()?.conversationId : undefined;
        const recoverableLocator = ownedLocator && originalObservation
          && isSupportedChatGptConversationUrl(ownedLocator)
          && (!originalObservation.conversation_url
            || ownedConversationIdentityMatches(originalObservation.conversation_url, ownedLocator))
          ? ownedLocator : undefined;
        const action = recoverableLocator
          ? renderObservationHarvest(originalInvocationHarvestArgv(
            config.cdp, config.profile, invocationId, resolve(requireOption(args, 'output')),
          ))
          : freshObservationRecoveryAction(boundGithubTarget());
        // Physical landing alone does not publish a reply. Only this deadline
        // observation incident is suppressed; earlier independent incidents remain.
        if (cause !== 'post_send_absolute_deadline_elapsed' || !landed) {
          incident('post_send_observation_error', cause, 'terminal_cleanup_no_resend');
        }
        return {
          page, browser,
          result: compactResult(
            sendCount === 0 && !sendAttempted ? 'no_reply' : 'observation_uncertain',
            'invocation', cause, invocationId, profileKey,
            sendCount, pollCount, navigation, incidents,
            { ...(sendAttempted ? { send_attempted: true } : {}),
              ...(sendCount > 0 || sendAttempted
                ? isObservationRecoveryCause(cause)
                  ? { ...(recoverableLocator ? { conversation_id: recoverableLocator } : {}), next_action: action }
                  : { next_action: githubFirstOwnerRecoveryNextAction(boundGithubTarget()) }
                : {}) },
            journalWriteFailed,
          ),
        };
      }
      bannerPollIteration += 1;
      // A late observed own request is still the original physical Send.
      const zeroCountCutoffMs = config.newChat && !ownedConversationUrl
        ? freshUnboundReturnByMs : invocationDeadlineMs;
      // A finished exact-owned server GET with this invocation's user marker
      // proves delivery even after an ambiguous second action. Its sticky
      // current-epoch witness outranks a later GET that lacks the marker.
      // Bind this only to the unchanged original held Page and owned URL.
      if (!config.newChat && sendAttempted && sendCount === 0
        && targetChatUrl && held429Page === page
        && readOwnedConversationIdentity(page, targetChatUrl).matched
        && held429Witness?.serverMarkerPresent() === true) {
        sendCount = 1;
        markerDerivedSend = true;
        ownedPromptEverSeen = true;
        const committed = transitionUnlessProbeCommitted({
          profileKey, invocationId, phase: 'sent_unharvested',
          reason: 'owned_server_user_marker', sendCount, sendWitness: 'owned_marker',
          conversationUrl: targetChatUrl,
        });
        if (committed) return committed;
        emitCancellationReceipt(targetChatUrl);
      }
      if (sendAttempted && sendCount === 0 && Date.now() < zeroCountCutoffMs
        && held429Witness?.ownSubmissionIssued()) {
        sendCount = 1;
        if (config.newChat) {
          const committed = transitionUnlessProbeCommitted({
            profileKey, invocationId, phase: 'sent_unbound',
            reason: 'own_submission_post_issued', sendCount, sendWitness: 'numeric_send_count',
          });
          if (committed) return committed;
        } else if (targetChatUrl) {
          const committed = transitionUnlessProbeCommitted({
            profileKey, invocationId, phase: 'sent_unharvested',
            reason: 'own_submission_post_issued', sendCount, sendWitness: 'numeric_send_count',
            conversationUrl: targetChatUrl,
          });
          if (committed) return committed;
          emitCancellationReceipt(targetChatUrl);
        }
      }
      if (config.newChat && sendAttempted && sendCount === 0 && !ownedConversationUrl
        && freshPreSendFetchAlertAbsent && createdFreshPage
        && page === originalHeldPage && !ownershipForfeited
        && !cleanupAuthorityUnprovenPages.has(page) && config.projectUrl
        && !held429Witness?.ownSubmissionIssued()
        // An alert marked before dispatch, or no live unmarked alert, cannot
        // establish a new F4 symptom. Missing alert provenance fails closed.
        && await (async () => {
          try {
            return await locatorCount(
              page.locator(UNMARKED_ALERT_SELECTOR),
              Math.min(freshUnboundReturnByMs, Date.now() + MAX_LOCAL_READ_WAIT_MS),
            ) > 0;
          } catch {
            // A missing/foreign/failed alert read cannot establish F4 freshness.
            return false;
          }
        })()
        && await ownedLocalFetchFailureVisibleOnPage(
          page, config.projectUrl,
          Math.min(freshUnboundReturnByMs, Date.now() + MAX_LOCAL_READ_WAIT_MS),
        )
        // A transient alert can disappear as an accepted send commits.
        // A second fresh read at the same exact Page/route is required.
        && !held429Witness?.ownSubmissionIssued()
        && await ownedLocalFetchFailureVisibleOnPage(
          page, config.projectUrl,
          Math.min(freshUnboundReturnByMs, Date.now() + MAX_LOCAL_READ_WAIT_MS),
        )
        && !held429Witness?.ownSubmissionIssued()) {
        // Do not terminate before the incumbent read-only census can find an
        // already-delivered unique owned marker on another existing Page.
        // Otherwise it returns the existing uncertain fresh_send_fetch_failed.
        const terminal = await recoverCurrentObservation(true);
        if (terminal) return terminal;
        continue;
      }
      // Never turn the fresh URL subwindow into a terminal Send verdict.
      // The still-live original Page may expose its unique owned marker and a
      // completed reply after freshUnboundReturnByMs. The whole post-Send loop
      // remains bounded by hardExhaustionDeadline (the original invocation
      // absolute maximum), while confirmed Page loss retains its separate
      // bounded, read-only recovery deadline below.
      if ((sendCount >= 1 || deliveryProofPendingRecovery || sendAttempted) && browserOrPageDefinitelyLost(page, browser)) {
        const terminal = await recoverCurrentObservation();
        if (terminal) return terminal;
        continue;
      }
      const liveAccountError = await checkAccountLoadError();
      if (liveAccountError && liveAccountError !== 'recovered') return liveAccountError;
      if (liveAccountError === 'recovered') continue;
      if (await ownedLocalFetchFailureVisible()) {
        const terminal = await recoverCurrentObservation(true);
        if (terminal) return terminal;
        continue;
      }
      pollCount++;
      if (config.newChat && sendCount >= 1 && ownedConversationUrl) {
        recoveryState.immutableConversationUrl = ownedConversationUrl;
        if (normalizeConversationUrl(String(page.url())) !== ownedConversationUrl) {
          beforeBrowserAction();
          attachHeld429(page, ownedConversationUrl);
          held429Witness?.beforeNavigation();
        }
        await navigateToProjectConversationIfNeeded(
          page,
          ownedConversationUrl,
          navigation,
        );
      }
      if (targetChatUrl) {
        const identity = readOwnedConversationIdentity(page, targetChatUrl);
        if (!identity.matched) {
          return returnOwnedConversationIdentityMismatch(
            identity,
            page,
            browser,
            invocationId,
            profileKey,
            sendCount,
            pollCount,
            navigation,
            incidents,
            journalWriteFailed,
            incident,
            true,
            boundGithubTarget(),
          );
        }
      }
      let observation: Awaited<ReturnType<typeof readPostSendObservation>>;
      try {
        observation = await readPostSendObservation(
          page,
          marker,
          baselineCount,
          hardExhaustionDeadline,
          observeProductWall,
        );
        const committedDuringRead = verifiedExternalPrimary();
        if (committedDuringRead) return committedDuringRead;
      } catch (error) {
        const committedDuringRead = verifiedExternalPrimary();
        if (committedDuringRead) return committedDuringRead;
        if (browserOrPageDefinitelyLost(page, browser)) {
          const terminal = await recoverCurrentObservation();
          if (terminal) return terminal;
          continue;
        }
        if (isPostSendTargetCrash(error)) {
          incident('post_send_target_loss', 'post_send_target_crashed', 'retain_owned_page_no_resend');
          return {
            page,
            browser,
            cleanupAction: 'preserve',
            result: compactResult(
              'driver_error',
              'invocation',
              'post_send_target_crashed',
              invocationId,
              profileKey,
              sendCount,
              pollCount,
              navigation,
              incidents,
              { ...(pageConversationUrl(page) ? { conversation_id: pageConversationUrl(page) } : {}) },
              journalWriteFailed,
            ),
          };
        }
        const symptom = error instanceof Error ? error.message : String(error);
        incident('post_send_observation_error', symptom, 'continue_polling_owned_page');
        streamRecoveryBannerReads = 0;
        streamRecoveryBannerCause = undefined;
        streamRecoveryBannerRoute = undefined;
        streamRecoveryBannerFirstHeading = undefined;
        stableReads = 0;
        lastReadyReply = '';
        lastReadyObservedText = '';
        bestReadyReply = '';
        completionReadySeen = false;
        lastReadyAssistantIdentity = '';
        uncertainCause = ownedCarrierKey
          ? 'transcript_continuity_unproven'
          : 'owned_carrier_unproven';
        const readErrorUncertain = maybeReturnObservationUncertain(
          Date.now(), hardExhaustionDeadline, sendCount, uncertainCause, ownedPromptEverSeen,
          observedUserHeads, page, browser, invocationId, profileKey, sendCount, pollCount,
          navigation, incidents, journalWriteFailed, incident,
        );
        if (readErrorUncertain) return (await preferObservedCompletion(readErrorUncertain))!;
        const readErrorExhausted = maybeReturnObservationExhausted(
          Date.now(),
          softDeadline,
          hardExhaustionDeadline,
          sendCount,
          { state: 'waiting' },
          stableReads,
          pollCount,
          [],
          baselineCount,
          page,
          browser,
          invocationId,
          profileKey,
          navigation,
          incidents,
          journalWriteFailed,
          incident,
          marker,
          ownedPromptEverSeen,
          ownedCarrierKey,
        );
        if (readErrorExhausted) return (await preferObservedCompletion(readErrorExhausted))!;
        updateHeartbeatForPoll({ state: 'waiting' });
        await postSendSleep(INITIAL_POLL_MS);
        continue;
      }

      const {
        messages,
        wall,
        pageTurnEvidence,
        ownedWindowCompletionReady,
        transcriptIncomplete,
        unreadableOwnedEnd,
        snapshot: transcriptSnapshot,
      } = observation;
      if (sendCount >= 1 && firstSentPollAt === undefined) firstSentPollAt = Date.now();
      if (!ownedGenerationSeen) {
        try {
          ownedGenerationSeen = await locatorCount(page.locator(RENDERED_STOP_BUTTON_SELECTOR), hardExhaustionDeadline) > 0;
        } catch (error) {
          if (browserOrPageDefinitelyLost(page, browser)) {
            const terminal = await recoverCurrentObservation();
            if (terminal) return terminal;
            continue;
          }
          if (isPostSendTargetCrash(error)) throw error;
        }
      }
      const recoveryBannerTrusted = ownedGenerationSeen
        || (firstSentPollAt !== undefined && Date.now() - firstSentPollAt >= RECOVERY_BANNER_STOP_GRACE_MS);
      if (
        config.newChat
        && ownedConversationUrl
        && !ownershipForfeited
        && !freshClaimOwnerFenceValid(profileKey, ownedConversationUrl, invocationId, config.timeoutMs)
      ) {
        ownershipForfeited = true;
        return returnOwnerFenceLostAfterSend(
          page,
          browser,
          invocationId,
          profileKey,
          sendCount,
          pollCount,
          navigation,
          incidents,
          journalWriteFailed,
          incident,
        );
      }
      if ('wall_kind' in wall && wall.wall_kind === 'conversation_load_error' && !held429Witness?.current()) {
        incident('post_send_observation_error', 'conversation_load_error', 'retain_owned_page_no_resend');
        return {
          page, browser, cleanupAction: 'preserve',
          result: compactResult(
            'observation_uncertain', 'invocation', 'conversation_load_error',
            invocationId, profileKey, sendCount, pollCount, navigation, incidents,
            { ...(sendAttempted ? { send_attempted: true } : {}) },
            journalWriteFailed,
          ),
        };
      }
      if (wall.state === 'recovery_required' && wall.cause !== CONVERSATION_LENGTH_LIMIT_CAUSE
        && !held429Witness?.current()
        // Only the unrendered-owner local alert is handled by the new adjacent
        // poll gate. A visible owned marker retains the pre-existing wall route.
        && (hasOwnedUserMessage(messages, marker) || !ownedFreshLocalPostSendPage()) && (
        recoveryBannerTrusted || (wall.cause !== 'stream_recovery_polling_timed_out' && wall.cause !== 'message_stream_error')
      )) {
        const cause = wall.cause;
        incident('invocation_blocker', cause, 'return_local_error');
        return {
          page,
          browser,
          result: compactResult(
            'recovery_required',
            'invocation',
            cause,
            invocationId,
            profileKey,
            sendCount,
            pollCount, navigation, incidents,
            { ...(pageConversationUrl(page) ? { conversation_id: pageConversationUrl(page) } : {}) },
            journalWriteFailed,
          ),
        };
      }

      // One builder for the maximum-length terminal, used by the complete and
      // the incomplete transcript paths. The banner stays under a finished
      // reply; only a turn without a completed owned reply and without
      // generation is cut off by it. A complete snapshot promotes the owned
      // marker send count before this runs; an incomplete one never does.
      const lengthWallResult = () => {
        if (!(wall.state === 'recovery_required' && wall.cause === CONVERSATION_LENGTH_LIMIT_CAUSE)
          || held429Witness?.current()
          || (ownedWindowCompletionReady
            && resolveOwnedReplyWindow(messages, baselineCount, marker).replyWindow.some((message) => message.role === 'assistant'))
          || pageTurnEvidence?.generationInProgress === true) return undefined;
        incident('invocation_blocker', CONVERSATION_LENGTH_LIMIT_CAUSE, 'retain_owned_page_no_resend');
        return {
          page,
          browser,
          cleanupAction: 'preserve' as const,
          result: compactResult(
            'recovery_required',
            'conversation',
            CONVERSATION_LENGTH_LIMIT_CAUSE,
            invocationId,
            profileKey,
            sendCount,
            pollCount, navigation, incidents,
            {
              next_action: conversationLengthLimitNextAction(sendCount, sendAttempted),
              ...(sendAttempted ? { send_attempted: true } : {}),
              ...(pageConversationUrl(page) ? { conversation_id: pageConversationUrl(page) } : {}),
            },
            journalWriteFailed,
          ),
        };
      };

      // A finished reply (owned end line visible, no generation) whose DOM the
      // serializer cannot read never becomes readable by polling: end the turn
      // once the condition has held for a short grace, with the chat to read.
      const unsupportedReplyResult = () => {
        if (!transcriptIncomplete || unreadableOwnedEnd !== true
          || pageTurnEvidence?.generationInProgress !== false
          || pageTurnEvidence.continueGeneratingVisible === true) {
          unreadableReplySince = undefined;
          return undefined;
        }
        const now = Date.now();
        unreadableReplySince ??= now;
        if (now - unreadableReplySince < REPLY_DOM_UNSUPPORTED_GRACE_MS) return undefined;
        incident('invocation_blocker', REPLY_DOM_UNSUPPORTED_CAUSE, 'retain_owned_page_no_resend');
        const conversationUrl = pageConversationUrl(page);
        return {
          page,
          browser,
          cleanupAction: 'preserve' as const,
          result: compactResult(
            'recovery_required',
            'invocation',
            REPLY_DOM_UNSUPPORTED_CAUSE,
            invocationId,
            profileKey,
            // The owned end line in an assistant reply proves the prompt landed.
            Math.max(sendCount, 1),
            pollCount, navigation, incidents,
            {
              next_action: replyDomUnsupportedNextAction(conversationUrl),
              ...(conversationUrl ? { conversation_id: conversationUrl } : {}),
            },
            journalWriteFailed,
          ),
        };
      };

      const unsupportedReply = unsupportedReplyResult();
      if (transcriptIncomplete) {
        const incompleteLengthWall = lengthWallResult();
        if (incompleteLengthWall) return incompleteLengthWall;
        if (unsupportedReply) return unsupportedReply;
        streamRecoveryBannerReads = 0;
        streamRecoveryBannerCause = undefined;
        streamRecoveryBannerRoute = undefined;
        streamRecoveryBannerFirstHeading = undefined;
        stableReads = 0;
        lastReadyReply = '';
        lastReadyObservedText = '';
        bestReadyReply = '';
        completionReadySeen = false;
        lastReadyAssistantIdentity = '';
        incident('post_send_observation_error', 'transcript_read_incomplete', 'continue_polling_owned_page');
        uncertainCause = ownedCarrierKey
          ? 'transcript_continuity_unproven'
          : 'owned_carrier_unproven';
        const incompleteUncertain = maybeReturnObservationUncertain(
          Date.now(), hardExhaustionDeadline, sendCount, uncertainCause, ownedPromptEverSeen,
          observedUserHeads, page, browser, invocationId, profileKey, sendCount, pollCount,
          navigation, incidents, journalWriteFailed, incident,
        );
        if (incompleteUncertain) return (await preferObservedCompletion(incompleteUncertain))!;
        const incompleteExhausted = maybeReturnObservationExhausted(
          Date.now(),
          softDeadline,
          hardExhaustionDeadline,
          sendCount,
          { state: 'waiting' },
          stableReads,
          pollCount,
          messages,
          baselineCount,
          page,
          browser,
          invocationId,
          profileKey,
          navigation,
          incidents,
          journalWriteFailed,
          incident,
          marker,
          ownedPromptEverSeen,
          ownedCarrierKey,
        );
        if (incompleteExhausted) return (await preferObservedCompletion(incompleteExhausted))!;
        const unproven = unprovenFreshCutoff();
        if (unproven) return (await preferObservedCompletion(unproven))!;
        updateHeartbeatForPoll({ state: 'waiting' });
        await postSendSleep(INITIAL_POLL_MS);
        continue;
      }

      const markerCardinality = recoveryMarkerCardinality(messages, marker);
      if (sendAttempted && sendCount === 0
        && markerCardinality.matchingUserCarrierCount === 1
        && markerCardinality.exactMarkerTokenCount === 1
        && (config.newChat
          ? Boolean(createdFreshPage && page === originalHeldPage
            && !ownershipForfeited && config.projectUrl
            && (matchingFreshProjectLocalUrl(String(page.url()), config.projectUrl)
              || isBlankProjectSurfaceUrl(String(page.url()), config.projectUrl)
              || Boolean(readProjectConversationUrl(page, config.projectUrl))))
          : Boolean(targetChatUrl && readOwnedConversationIdentity(page, targetChatUrl).matched))) {
        // The original exact Page's unique owned marker proves the attempted
        // Send even if DOM evidence first appears after the 30s subwindow.
        sendCount = 1;
        markerDerivedSend = true;
        ownedPromptEverSeen = true;
        zeroWitnessAccountRecovery = false;
        if (config.newChat) {
          const committed = transitionUnlessProbeCommitted({
            profileKey, invocationId, phase: 'sent_unbound',
            reason: 'fresh_owned_marker_observed', sendCount, sendWitness: 'owned_marker',
          });
          if (committed) return committed;
        }
      }
      if (
        ownedWindowCompletionReady
        && markerCardinality.matchingUserCarrierCount === 1
        && markerCardinality.exactMarkerTokenCount === 1
      ) {
        completionReadySeen = true;
      }
      const lengthWallTerminal = lengthWallResult();
      if (lengthWallTerminal) return lengthWallTerminal;
      // Issue #2721 revisits #2533 AC3/AC4 for one shape: ChatGPT can leave the
      // created tab without any user row after the reply finished (history 429
      // blocks hydration). The still-held page this invocation created and sent
      // on, now on an exact-project conversation with one finished assistant
      // reply and no user row, holds no other turn. Bind it under the same claim
      // fence; the #2202 markerless harvest below then publishes it.
      const unrenderedOwnFreshPage = config.newChat
        && Date.now() >= dispatchDeadline
        && Boolean(createdFreshPage && page === originalHeldPage && !ownershipForfeited)
        && markerCardinality.matchingUserCarrierCount === 0
        && markerCardinality.exactMarkerTokenCount === 0
        && messages.every((message) => message.role !== 'user')
        && messages.filter((message) => message.role === 'assistant').length === 1
        && transcriptSnapshot.carriers.length === 1
        && transcriptSnapshot.carriers[0]!.role === 'assistant'
        && (ownedWindowCompletionReady || transcriptSnapshot.carriers[0]!.completionReady === true);
      if (
        config.newChat
        && sendCount >= 1
        && !ownedConversationUrl
        && (unrenderedOwnFreshPage || (markerCardinality.matchingUserCarrierCount === 1
          && markerCardinality.exactMarkerTokenCount === 1))
      ) {
        const observedConversationUrl = readProjectConversationUrl(page, config.projectUrl ?? '');
        if (observedConversationUrl && isSupportedChatGptConversationUrl(observedConversationUrl)
          && Date.now() < hardExhaustionDeadline) {
          // A probe's committed result outranks any new URL claim/transition.
          const committedBeforeBinding = verifiedExternalPrimary();
          if (committedBeforeBinding) return committedBeforeBinding;
          // A marker on the original pinned Page can validate a later URL
          // even after the initial fresh URL subwindow. The first-claim fence
          // remains mandatory; no new Page, Retry or Send is authorized here.
          let claim: ReturnType<typeof tryClaimStateLightFreshConversation>;
          try {
            claim = tryClaimStateLightFreshConversation(
              profileKey,
              observedConversationUrl,
              invocationId,
              config.timeoutMs,
            );
          } catch {
            claim = 'contended';
          }
          if (claim === 'contended') {
            ownershipForfeited = true;
            incident(
              'ownership_fence_lost',
              'state_light_observed_conversation_claim_contended',
              'retain_owned_page_no_resend',
            );
            return {
              page,
              browser,
              ownershipForfeited: true,
              cleanupAction: 'preserve',
              result: compactResult(
                'driver_error',
                'invocation',
                'state_light_observed_conversation_claim_contended',
                invocationId,
                profileKey,
                sendCount,
                pollCount,
                navigation,
                incidents,
                // A markerless page never proves the contended URL is ours (#2721).
                unrenderedOwnFreshPage ? {} : { conversation_id: observedConversationUrl },
                journalWriteFailed,
              ),
            };
          }
          const committed = transitionUnlessProbeCommitted({
            profileKey,
            invocationId,
            phase: 'sent_unharvested',
            reason: unrenderedOwnFreshPage
              ? 'fresh_conversation_url_observed_unrendered_own_page'
              : 'fresh_conversation_url_observed_owned_marker',
            sendCount,
            sendWitness: markerDerivedSend ? 'owned_marker' : 'numeric_send_count',
            conversationUrl: observedConversationUrl,
          });
          if (committed) return committed;
          ownedConversationUrl = observedConversationUrl;
          if (!held429Witness?.current()) attachHeld429(page, observedConversationUrl);
          recoveryState.immutableConversationUrl = observedConversationUrl;
          emitCancellationReceipt(observedConversationUrl);
        }
      }
      const durableConversationUrl = targetChatUrl ?? ownedConversationUrl;
      if (durableConversationUrl && sendCount >= 1) {
        const durableRecord = readStateLightTurnObservation(profileKey, invocationId);
        if (durableRecord.phase === 'dispatching' || !durableRecord.conversation_url) {
          const committed = transitionUnlessProbeCommitted({
            profileKey,
            invocationId,
            phase: 'sent_unharvested',
            reason: 'conversation_url_observed',
            sendCount,
            sendWitness: markerDerivedSend ? 'owned_marker' : 'numeric_send_count',
            conversationUrl: durableConversationUrl,
          });
          if (committed) return committed;
        }
      }
      if (
        durableConversationUrl
        && markerCardinality.matchingUserCarrierCount === 1
        && markerCardinality.exactMarkerTokenCount === 1
      ) {
        emitCancellationReceipt(durableConversationUrl);
      }
      if (
        !faultActuatorUsed
        && recoveryHooks.faultActuator
        && durableConversationUrl
        && markerCardinality.matchingUserCarrierCount === 1
        && markerCardinality.exactMarkerTokenCount === 1
      ) {
        faultActuatorUsed = true;
        recoveryState.immutableConversationUrl = durableConversationUrl;
        const conversationUrlSha256 = createHash('sha256')
          .update(durableConversationUrl, 'utf8')
          .digest('hex');
        const markerSha256 = createHash('sha256').update(marker, 'utf8').digest('hex');
        recoveryHooks.observer?.({
          event: 'census',
          lossEpoch: recoveryState.lossEpoch,
          eligiblePageCount: 1,
          supportedPageCount: 1,
          censusComplete: true,
          conversationUrlSha256,
        });
        await recoveryHooks.faultActuator({
          page,
          browser,
          sendCount,
          conversationUrlSha256,
          markerSha256,
          matchingUserCarrierCount: markerCardinality.matchingUserCarrierCount,
          exactMarkerTokenCount: markerCardinality.exactMarkerTokenCount,
        });
        if (browserOrPageDefinitelyLost(page, browser)) {
          const terminal = await recoverCurrentObservation();
          if (terminal) return terminal;
          continue;
        }
      }

      const currentOwnedCarrier = snapshotOwnedCarrier(transcriptSnapshot, marker);
      if (currentOwnedCarrier?.key) {
        // #2873: a re-keyed carrier that still shows the owned marker is the
        // same owned prompt re-rendered; adopt the new key instead of a veto.
        if (ownedCarrierKey && ownedCarrierKey !== currentOwnedCarrier.key
          && !hasOwnedUserMessage(messages, marker)) {
          uncertainCause = 'transcript_continuity_unproven';
        } else {
          ownedCarrierKey = currentOwnedCarrier.key;
        }
      }

      const markerVisible = hasOwnedUserMessage(messages, marker);
      let forcedDecision: PageObservationDecision | undefined;
      if (!markerVisible && !ownedCarrierKey) {
        const postBaselineUsers = messages
          .slice(Math.min(baselineCount, messages.length))
          .filter((message) => message.role === 'user').length;
        uncertainCause = ownedPromptEverSeen || postBaselineUsers === 1
          ? 'owned_carrier_unproven'
          : postBaselineUsers > 1
            ? 'owned_reply_boundary_unproven'
            : '';
      } else if (!markerVisible && ownedCarrierKey) {
        const candidate = keyedHarvestCandidate(transcriptSnapshot, baselineSnapshot, ownedCarrierKey);
        const signature = atomicSnapshotSignature(transcriptSnapshot);
        if (candidate.state === 'continuity-unproven') {
          uncertainCause = 'transcript_continuity_unproven';
        } else if (candidate.state === 'foreign-user') {
          uncertainCause = 'foreign_user_after_owned_send';
          forcedDecision = { state: 'uncertain', cause: uncertainCause };
        } else {
          uncertainCause = '';
        }
        if (candidate.state === 'ready' && signature === lastMarkerlessSnapshotSignature) {
          const revalidated = await revalidateKeyedHarvest(
            page,
            baselineSnapshot,
            ownedCarrierKey,
            { ...candidate, snapshotSignature: signature },
          );
          if (revalidated.state !== 'ready') {
            uncertainCause = 'transcript_continuity_unproven';
          } else {
            // Revalidate the owned page before accepting markerless harvested bytes.
            // Page loss remains a no-resend transport incident.
            {
              const liveness = await probePageLiveness(page, browser);
              if (liveness === 'lost') {
                incident('helper_failure_after_send', 'page_or_browser_lost_after_send', 'skip_lost_page_no_resend');
                return {
                  page,
                  browser,
                  cleanupAction: 'skip',
                  result: compactResult('driver_error', 'invocation', 'page_or_browser_lost_after_send', invocationId, profileKey, sendCount, pollCount, navigation, incidents, {}, journalWriteFailed),
                };
              }
              if (liveness !== 'live') {
                incident('helper_failure_after_send', 'helper_error_after_send_page_retained', 'retain_owned_page_no_resend');
                return {
                  page,
                  browser,
                  cleanupAction: 'preserve',
                  result: compactResult('driver_error', 'invocation', 'helper_error_after_send_page_retained', invocationId, profileKey, sendCount, pollCount, navigation, incidents, {}, journalWriteFailed),
                };
              }
            }
            forcedDecision = { state: 'ready', reply: revalidated.reply };
            completionReadySeen = true;
            lastReadyReply = revalidated.reply;
            bestReadyReply = revalidated.reply;
            stableReads = 1;
          }
        }
        lastMarkerlessSnapshotSignature = signature;
      } else {
        lastMarkerlessSnapshotSignature = '';
      }

      // Keep the established durable Stop/grace behavior. A positively created,
      // still-held fresh project-local Page has no durable locator, so only two
      // adjacent complete idle observations on that exact Page may settle it.
      const localBanner = !markerVisible && ownedFreshLocalPostSendPage();
      // Pin the exact initial local route, not just its project/pattern: a
      // different local-chatgpt id on the same held Page breaks the streak.
      let localBannerUrl: string | undefined;
      try { if (localBanner) localBannerUrl = String(page.url()); } catch { /* Not eligible. */ }
      const sameLocalRoute = (): boolean => {
        if (!localBannerUrl || !ownedFreshLocalPostSendPage()) return false;
        try { return String(page.url()) === localBannerUrl; } catch { return false; }
      };
      const durableBanner = !markerVisible && Boolean(durableConversationUrl)
        && sendCount >= 1 && recoveryBannerTrusted
        && pageTurnEvidence?.generationInProgress !== true;
      if (localBanner || durableBanner) {
        const bannerRoute = localBanner ? 'local' : 'durable';
        // Zero rendered messages may leave pageTurnEvidence undefined. A
        // latched earlier Stop is not current negative generation evidence.
        const currentLocalIdle = !localBanner || (
          pageTurnEvidence?.generationInProgress !== true
          && await readFreshStopVisible(
            page, Math.min(freshUnboundReturnByMs, Date.now() + MAX_LOCAL_READ_WAIT_MS),
          ) === false
          && sameLocalRoute()
        );
        let bannerCause: string | undefined;
        let bannerText: string | undefined;
        if (currentLocalIdle) {
          try {
            const alertTexts = await boundedBrowserRead(
              page.locator(UNMARKED_ALERT_SELECTOR).allInnerTexts(),
              Math.min(MAX_LOCAL_READ_WAIT_MS, Math.max(1, hardExhaustionDeadline - Date.now())),
              'stream_recovery_banner_read_timeout',
            ) as string[];
            const texts = (Array.isArray(alertTexts) ? alertTexts : []).map(String);
            const causes = new Set(
              texts
                .map((text) => unrenderedOwnerAlertCause(text))
                .filter((cause): cause is NonNullable<typeof cause> => cause !== undefined),
            );
            // Multiple/conflicting local alerts cannot be an adjacent trustworthy
            // observation. Keep the incumbent durable multi-alert fallback.
            bannerCause = localBanner
              ? texts.length === 1 && causes.size === 1 ? [...causes][0] : undefined
              : causes.size === 1 ? [...causes][0] : causes.size > 1 ? 'product_error_banner' : undefined;
            bannerText = texts.map(alertHeading).find(Boolean)?.slice(0, 160);
          } catch (error) {
            if (isPostSendTargetCrash(error)) throw error;
            // Unreadable/failed polling is an interruption, not a streak member.
          }
        }
        // Alert extraction itself awaits the live DOM. The held local Page may
        // gain a durable route, a rendered marker/reply, or a new Stop during
        // that read; the pre-read idle proof must not settle a stale poll.
        if (localBanner && bannerCause) {
          let stillLocalIdle = false;
          try {
            if (sameLocalRoute()) {
              const currentTranscript = await readPageObservation(
                page, marker, baselineCount, false,
                Math.min(freshUnboundReturnByMs, Date.now() + MAX_LOCAL_READ_WAIT_MS),
              );
              stillLocalIdle = !currentTranscript.transcriptIncomplete
                && currentTranscript.messages.length === 0
                && currentTranscript.pageTurnEvidence?.generationInProgress !== true
                && sameLocalRoute()
                && await readFreshStopVisible(
                  page, Math.min(freshUnboundReturnByMs, Date.now() + MAX_LOCAL_READ_WAIT_MS),
                ) === false
                && sameLocalRoute();
            }
          } catch (error) {
            if (isPostSendTargetCrash(error)) throw error;
          }
          if (!stillLocalIdle) {
            bannerCause = undefined;
            bannerText = undefined;
          }
        }
        if (streamRecoveryBannerRoute !== bannerRoute) {
          streamRecoveryBannerReads = 0;
          streamRecoveryBannerCause = undefined;
          streamRecoveryBannerFirstHeading = undefined;
        }
        const adjacentLocalPoll = bannerPollIteration === streamRecoveryBannerLastIteration + 1;
        streamRecoveryBannerReads = bannerCause && bannerCause === streamRecoveryBannerCause
          && (!localBanner || adjacentLocalPoll)
          ? streamRecoveryBannerReads + 1
          : bannerCause ? 1 : 0;
        if (streamRecoveryBannerReads === 1) streamRecoveryBannerFirstHeading = bannerText;
        streamRecoveryBannerCause = bannerCause;
        streamRecoveryBannerRoute = bannerCause ? bannerRoute : undefined;
        streamRecoveryBannerLastIteration = bannerCause ? bannerPollIteration : -1;
        if (bannerCause && streamRecoveryBannerReads >= 2) {
          incident('invocation_blocker', bannerCause, 'retain_owned_page_no_resend');
          return {
            page,
            browser,
            cleanupAction: 'preserve',
            ...(localBanner ? { retainOwnedFreshLocalPage: true } : {}),
            result: compactResult(
              'recovery_required',
              localBanner ? 'invocation' : 'conversation',
              bannerCause,
              invocationId,
              profileKey,
              sendCount,
              pollCount,
              navigation,
              incidents,
              {
                ...(localBanner
                  ? { next_action: freshLocalPossiblyDeliveredNextAction(boundGithubTarget()) }
                  : { conversation_id: durableConversationUrl }),
                ...((localBanner ? streamRecoveryBannerFirstHeading : bannerText)
                  ? { product_banner_text: localBanner ? streamRecoveryBannerFirstHeading : bannerText } : {}),
              },
              journalWriteFailed,
            ),
          };
        }
      } else {
        streamRecoveryBannerReads = 0;
        streamRecoveryBannerCause = undefined;
        streamRecoveryBannerRoute = undefined;
        streamRecoveryBannerFirstHeading = undefined;
        streamRecoveryBannerLastIteration = -1;
      }

      // A fresh conversation this invocation created and still owns cannot hold
      // anyone else's turn. When ChatGPT renders no user message there, the
      // single finished assistant reply is ours without the marker; harvest it
      // after two identical finished reads instead of reloading.
      const freshTranscriptUsers = messages.filter((message) => message.role === 'user').length;
      const freshTranscriptAssistants = messages.filter((message) => message.role === 'assistant');
      if (
        !markerVisible
        && !forcedDecision
        && config.newChat
        && ownedConversationUrl
        && freshClaimOwnerFenceValid(profileKey, ownedConversationUrl, invocationId, config.timeoutMs)
        && !ownershipForfeited
        && sendCount >= 1
        && freshTranscriptUsers === 0
        && freshTranscriptAssistants.length === 1
        && (ownedWindowCompletionReady || transcriptSnapshot.carriers.length === 1 && transcriptSnapshot.carriers[0]!.role === 'assistant' && transcriptSnapshot.carriers[0]!.completionReady === true)
      ) {
        const reply = freshTranscriptAssistants[0]!.text;
        if (normalizeVisibleText(reply) && reply === freshMarkerlessReply) {
          forcedDecision = { state: 'ready', reply };
          uncertainCause = '';
          completionReadySeen = true;
          lastReadyReply = reply;
          bestReadyReply = reply;
          stableReads = 1;
        }
        freshMarkerlessReply = reply;
      } else {
        freshMarkerlessReply = '';
      }

      // Issue #2197: after a finished answer ChatGPT can leave the owned user
      // message unrendered, so neither the marker nor the keyed carrier is
      // visible; reopening the conversation renders it. Reload the owned
      // conversation once, never resend, and observe the reloaded page without
      // the pre-send baseline, as post-send recovery does.
      if (
        !markerVisible
        && !forcedDecision
        && (uncertainCause === 'owned_carrier_unproven' || uncertainCause === 'transcript_continuity_unproven')
        && !markerlessReloadUsed
        && durableConversationUrl
        && sendCount >= 1
        && (ownedPromptEverSeen || Date.now() >= dispatchDeadline)
        && (ownedWindowCompletionReady || transcriptSnapshot.carriers.filter((carrier) => carrier.role === 'assistant').length === 1 && transcriptSnapshot.carriers.every((carrier) => carrier.role !== 'user') && transcriptSnapshot.carriers.find((carrier) => carrier.role === 'assistant')?.completionReady === true)
      ) {
        markerlessFinishedReads += 1;
        if (markerlessFinishedReads >= MARKERLESS_RELOAD_SETTLE_READS) {
          beforeBrowserAction();
          markerlessReloadUsed = true;
          incident(
            'post_send_observation_error',
            'owned_marker_not_rendered',
            'reload_owned_conversation_no_resend',
          );
          try {
            held429Witness?.beforeNavigation();
            navigation.recordGoto();
            await page.goto(durableConversationUrl, {
              waitUntil: 'domcontentloaded',
              timeout: STATE_LIGHT_NAVIGATION_TIMEOUT_MS,
            });
          } catch (error) {
            if (isPostSendTargetCrash(error)) throw error;
          }
          baselineSnapshot = undefined;
          baselineCount = 0;
          lastMarkerlessSnapshotSignature = '';
          updateHeartbeatForPoll({ state: 'waiting' });
          await postSendSleep(INITIAL_POLL_MS);
          continue;
        }
      } else {
        markerlessFinishedReads = 0;
      }

      const ownedReplyWindow = resolveOwnedReplyWindow(messages, baselineCount, marker);
      const currentTurnAssistantNodes = currentOwnedCarrier?.key
        ? countAssistantNodesAfterOwnedCarrier(transcriptSnapshot, currentOwnedCarrier.key)
        : undefined;
      const pageTurnStatus = pageTurnEvidence && currentTurnAssistantNodes !== undefined
        ? classifyBrowserGptPageTurnStatus(
          pageTurnEvidence.generationInProgress,
          currentTurnAssistantNodes,
        )
        : 'unknown';
      const deadEvidenceEligible = Boolean(
        markerVisible
        && durableConversationUrl
        && !ownedReplyWindow.uncertainCause
        && markerCardinality.matchingUserCarrierCount === 1
        && markerCardinality.exactMarkerTokenCount === 1
        && Date.now() >= dispatchDeadline
      );
      if (deadEvidenceEligible && pageTurnStatus === 'dead') {
        deadEvidenceReads += 1;
        if (deadEvidenceReads >= 2) {
          incident('dead_turn_observed', 'dead_turn_page_evidence', 'retain_owned_page_no_resend');
          return {
            page,
            browser,
            cleanupAction: 'preserve',
            result: compactResult(
              'no_reply',
              'conversation',
              'dead_turn_page_evidence',
              invocationId,
              profileKey,
              sendCount,
              pollCount,
              navigation,
              incidents,
              { conversation_id: durableConversationUrl, next_action: deadTurnNextAction() },
              journalWriteFailed,
            ),
          };
        }
      } else {
        deadEvidenceReads = 0;
      }

      const inProgress = !ownedWindowCompletionReady;
      const decision = forcedDecision ?? classifyPageObservation(messages, baselineCount, marker, inProgress);
      // A new generation or a changed reply under the owned marker replaces the
      // completed reply; it is latched again only after two stable reads below.
      if (!forcedDecision && observedCompletedReply
        && ((markerVisible && (inProgress || (decision.state === 'ready' && decision.reply !== observedCompletedReply)))
          || completeReadDisprovesLatch({ messages, transcriptIncomplete, ownedWindowCompletionReady, pageTurnEvidence }))) {
        observedCompletedReply = '';
        observedCompletionPageUrl = '';
      }

      if (markerCardinality.matchingUserCarrierCount === 1
        && markerCardinality.exactMarkerTokenCount === 1
        && (config.newChat
          ? (createdFreshPage && page === originalHeldPage
            && !ownershipForfeited && Boolean(config.projectUrl)
            && (matchingFreshProjectLocalUrl(String(page.url()), config.projectUrl!)
              || isBlankProjectSurfaceUrl(String(page.url()), config.projectUrl!)))
          : Boolean(targetChatUrl && readOwnedConversationIdentity(page, targetChatUrl).matched))) {
        ownedPromptEverSeen = true;
        if (!persistedOriginalMarkerProof) {
          try {
            const beforeProof = readStateLightTurnObservation(profileKey, invocationId);
            if (beforeProof.phase === 'harvested') {
              const committed = verifiedExternalPrimary();
              if (committed) return committed;
            } else if (!beforeProof.owned_marker_confirmed) {
              transitionStateLightTurnObservation({
                profileKey, invocationId,
                phase: beforeProof.phase,
                reason: 'unique_original_page_first_token_marker',
                ownedMarkerConfirmed: true,
              });
            }
            persistedOriginalMarkerProof = true;
          } catch (error) {
            if (error instanceof Error && error.message === 'observation_phase_transition_invalid') {
              const racedCommit = verifiedExternalPrimary();
              if (racedCommit) return racedCommit;
            }
            throw error;
          }
        }
      }

      // Check only after this Page's complete marker census. Never use URL
      // absence alone to reject a uniquely marker-proven late local reply.
      const unproven = unprovenFreshCutoff();
      if (unproven) return (await preferObservedCompletion(unproven))!;

      if (decision.state === 'uncertain') {
        uncertainCause = decision.cause === 'owned_prompt_marker_ambiguous'
          ? 'owned_reply_boundary_unproven'
          : decision.cause ?? 'owned_reply_boundary_unproven';
        observedUserHeads = decision.observedUserHeads
          ? [...decision.observedUserHeads]
          : observedUserHeads;
        stableReads = 0;
        lastReadyReply = '';
        bestReadyReply = '';
        lastReadyObservedText = '';
        completionReadySeen = false;
        lastReadyAssistantIdentity = '';
        if (uncertainCause === 'foreign_user_after_owned_send') {
          incident('observation_exhausted', uncertainCause, 'retain_owned_page_no_resend');
          return {
            page,
            browser,
            cleanupAction: 'preserve',
            result: compactResult(
              'no_reply',
              'invocation',
              uncertainCause,
              invocationId,
              profileKey,
              sendCount,
              pollCount,
              navigation,
              incidents,
              { ...(pageConversationUrl(page) ? { conversation_id: pageConversationUrl(page) } : {}) },
              journalWriteFailed,
            ),
          };
        }
        const uncertainExhausted = maybeReturnObservationUncertain(
          Date.now(),
          hardExhaustionDeadline,
          sendCount,
          uncertainCause,
          ownedPromptEverSeen,
          observedUserHeads,
          page,
          browser,
          invocationId,
          profileKey,
          sendCount,
          pollCount,
          navigation,
          incidents,
          journalWriteFailed,
          incident,
        );
        if (uncertainExhausted) return (await preferObservedCompletion(uncertainExhausted))!;
        const uncertainWaitingExhausted = maybeReturnObservationExhausted(
          Date.now(),
          softDeadline,
          hardExhaustionDeadline,
          sendCount,
          decision,
          stableReads,
          pollCount,
          messages,
          baselineCount,
          page,
          browser,
          invocationId,
          profileKey,
          navigation,
          incidents,
          journalWriteFailed,
          incident,
          marker,
          ownedPromptEverSeen,
          ownedCarrierKey,
        );
        if (uncertainWaitingExhausted) return (await preferObservedCompletion(uncertainWaitingExhausted))!;
        updateHeartbeatForPoll(decision);
        await postSendSleep(INITIAL_POLL_MS);
        continue;
      }

      if (markerVisible || forcedDecision) uncertainCause = '';
      observedUserHeads = undefined;
      if (decision.state !== 'ready' && !forcedDecision) {
        const continuationCarrier = selectedOwnedReplyCarrier({
          messages,
          snapshot: transcriptSnapshot,
          baselineSnapshot,
          baselineCount,
          marker,
          ownedCarrierKey,
        });
        const hasOwnershipEvidence = (
          hasOwnedUserMessage(messages, marker)
          || Boolean(ownedCarrierKey)
          || Boolean(config.newChat && ownedConversationUrl && !ownershipForfeited
            && freshClaimOwnerFenceValid(profileKey, ownedConversationUrl, invocationId, config.timeoutMs))
        ) && (!config.newChat || Boolean(
          ownedConversationUrl
          && !ownershipForfeited
          && readProjectConversationUrl(page, config.projectUrl ?? '')
          && readOwnedConversationIdentity(page, ownedConversationUrl).matched
          && freshClaimOwnerFenceValid(profileKey, ownedConversationUrl, invocationId, config.timeoutMs)
        ));
        let continued = false;
        try {
          if (hasOwnershipEvidence && !continuationCarrier?.continuationVisible) {
            try {
              // Read only for target-loss classification; never use this page-wide result as owned-turn evidence or a click target.
              await locatorCount(page.getByRole('button', { name: CONTINUE_GENERATING_BUTTON_NAME }), hardExhaustionDeadline);
            } catch (error) {
              if (isPostSendTargetCrash(error)) throw error;
            }
          }
          if (continuationCarrier && hasOwnershipEvidence) {
            continued = await maybeContinueGeneration(
              page,
              hardExhaustionDeadline,
              continuationCarrier.domIndex,
              continuationCarrier.continuationVisible === true
                && !held429Witness?.current()
                && !readStateLightAccountCooldown(profileKey).active,
            );
          }
        } catch (error) {
          if (isPostSendTargetCrash(error)) {
            incident('post_send_target_loss', 'post_send_target_crashed', 'retain_owned_page_no_resend');
            return {
              page,
              browser,
              cleanupAction: 'preserve',
              result: compactResult(
                'driver_error',
                'invocation',
                'post_send_target_crashed',
                invocationId,
                profileKey,
                sendCount,
                pollCount,
                navigation,
                incidents,
                { ...(pageConversationUrl(page) ? { conversation_id: pageConversationUrl(page) } : {}) },
                journalWriteFailed,
              ),
            };
          }
          throw error;
        }
        if (continued) {
          observedCompletedReply = '';
          stableReads = 0;
          lastReadyReply = '';
          lastReadyObservedText = '';
          bestReadyReply = '';
          completionReadySeen = false;
          lastReadyAssistantIdentity = '';
          updateHeartbeatForPoll({ state: 'waiting' });
          await postSendSleep(INITIAL_POLL_MS);
          continue;
        }
      }

      if (decision.state === 'ready' && decision.reply) {
        const currentObservedText = selectedOwnedReplyText({
          messages,
          snapshot: transcriptSnapshot,
          baselineSnapshot,
          baselineCount,
          marker,
          ownedCarrierKey,
        });
        const currentAssistantIdentity = selectedOwnedReplyIdentity({
          messages,
          snapshot: transcriptSnapshot,
          baselineSnapshot,
          baselineCount,
          marker,
          ownedCarrierKey,
        });
        const currentKeyedCandidate = !markerVisible && ownedCarrierKey
          ? keyedHarvestCandidate(transcriptSnapshot, baselineSnapshot, ownedCarrierKey)
          : undefined;
        const currentKeyedAssistant = currentKeyedCandidate?.state === 'ready'
          ? transcriptSnapshot.carriers.filter((carrier) => carrier.role === 'assistant' && carrier.key === currentKeyedCandidate.assistantKey)
          : [];
        const currentCandidateReady = markerVisible
          ? ownedWindowCompletionReady
          : currentKeyedAssistant.length === 1 && currentKeyedAssistant[0]!.completionReady === true
            || Boolean(config.newChat && ownedConversationUrl && !ownershipForfeited
              && messages.every((message) => message.role !== 'user')
              && transcriptSnapshot.carriers.filter((carrier) => carrier.role === 'assistant').length === 1
              && transcriptSnapshot.carriers.find((carrier) => carrier.role === 'assistant')?.completionReady === true);
        // #2873: duplicate assistant keys under a visible owned marker are a re-render, not ambiguity.
        if (!currentObservedText || !currentAssistantIdentity || (currentAssistantIdentity === 'ambiguous' && !markerVisible) || !currentCandidateReady) {
          stableReads = 0;
          lastReadyReply = '';
          lastReadyObservedText = '';
          bestReadyReply = '';
          completionReadySeen = false;
          lastReadyAssistantIdentity = '';
          updateHeartbeatForPoll({ state: 'waiting' });
          await postSendSleep(INITIAL_POLL_MS);
          continue;
        }
        if (decision.reply.length > bestReadyReply.length) bestReadyReply = decision.reply;
        // #2873: under a visible owned marker a re-keyed assistant carrier with
        // the same text is the same reply re-rendered.
        if ((markerVisible || currentAssistantIdentity === lastReadyAssistantIdentity)
          && replyStabilityMatches(currentObservedText, lastReadyObservedText)) stableReads++;
        else {
          lastReadyReply = decision.reply;
          lastReadyObservedText = currentObservedText;
          lastReadyAssistantIdentity = currentAssistantIdentity;
          stableReads = 1;
        }
        if (stableReads >= 2 && markerVisible && !forcedDecision && ownedWindowCompletionReady
          && normalizeVisibleText(decision.reply)) {
          observedCompletedReply = decision.reply;
          observedCompletionPageUrl = pageConversationUrl(page) ?? '';
        }
        if (stableReads >= 2) {
          // #2873: the visible owned marker on this held Page is sufficient
          // ownership for its finished reply; no fresh-owner URL proof needed.
          if (config.newChat && !ownedConversationUrl && !markerVisible
            && !(createdFreshPage && page === originalHeldPage && ownedPromptEverSeen)) {
            // A ready assistant on a root/foreign/unproven fresh URL does not
            // authenticate the selected conversation. Keep observing within
            // the incumbent deadline; do not publish or close an unbound page.
            if (Date.now() >= hardExhaustionDeadline) {
              const owned = observedCompletedReply ? observedCompletionStillOwned() : null;
              if (owned) return publishObservedCompletion(observedCompletedReply, owned);
              incident('post_send_observation_error', 'fresh_conversation_owner_unproven', 'retain_page_no_resend');
              return {
                page,
                browser,
                cleanupAction: 'preserve',
                result: compactResult(
                  'observation_uncertain', 'invocation', 'fresh_conversation_owner_unproven',
                  invocationId, profileKey, sendCount, pollCount, navigation, incidents,
                  { ...(sendAttempted ? { send_attempted: true } : {}),
                    next_action: freshObservationRecoveryAction(boundGithubTarget()) },
                  journalWriteFailed,
                ),
              };
            }
            stableReads = 0;
            lastReadyReply = '';
            lastReadyObservedText = '';
            bestReadyReply = '';
            lastReadyAssistantIdentity = '';
            await postSendSleep(INITIAL_POLL_MS);
            continue;
          }
          if (
            config.newChat
            && ownedConversationUrl
            && !freshClaimOwnerFenceValid(profileKey, ownedConversationUrl, invocationId, config.timeoutMs)
          ) {
            ownershipForfeited = true;
            return returnOwnerFenceLostAfterSend(
              page,
              browser,
              invocationId,
              profileKey,
              sendCount,
              pollCount,
              navigation,
              incidents,
              journalWriteFailed,
              incident,
            );
          }
          const finalConversationTarget = targetChatUrl ?? ownedConversationUrl;
          if (finalConversationTarget) {
            const finalIdentity = readOwnedConversationIdentity(page, finalConversationTarget);
            if (!finalIdentity.matched) {
              return returnOwnedConversationIdentityMismatch(
                finalIdentity,
                page,
                browser,
                invocationId,
                profileKey,
                sendCount,
                pollCount,
                navigation,
                incidents,
                journalWriteFailed,
                incident,
                true,
                boundGithubTarget(),
              );
            }
          }
          // Never publish a historical longest candidate: only the current full reply
          // that passed exact full-content stability is admissible.
          const beforeFinalRead = await checkAccountLoadError();
          if (beforeFinalRead && beforeFinalRead !== 'recovered') return beforeFinalRead;
          if (beforeFinalRead === 'recovered') continue;
          const captureReply = decision.reply;
          const managerReply = captureReply;
          let finalObservation: Awaited<ReturnType<typeof readPostSendObservation>>;
          try {
            finalObservation = await readPostSendObservation(page, marker, baselineCount, hardExhaustionDeadline, observeProductWall);
          } catch (error) {
            if (browserOrPageDefinitelyLost(page, browser)) {
              const terminal = await recoverCurrentObservation();
              if (terminal) return terminal;
              continue;
            }
            // A failed reread on a live Page is not evidence against a reply
            // already latched; keep polling to the deadline instead of failing.
            // A real tab failure (target crash) keeps its existing route.
            if (observedCompletedReply && !isPostSendTargetCrash(error)) {
              await postSendSleep(INITIAL_POLL_MS);
              continue;
            }
            throw error;
          }
          const finalKeyedCandidate = ownedCarrierKey
            ? keyedHarvestCandidate(finalObservation.snapshot, baselineSnapshot, ownedCarrierKey)
            : undefined;
          const finalKeyedAssistant = finalKeyedCandidate?.state === 'ready'
            ? finalObservation.snapshot.carriers.filter((carrier) => carrier.role === 'assistant' && carrier.key === finalKeyedCandidate.assistantKey)
            : [];
          const finalFreshClaimReady = Boolean(config.newChat && ownedConversationUrl && !ownershipForfeited
            && freshClaimOwnerFenceValid(profileKey, ownedConversationUrl, invocationId, config.timeoutMs)
            && finalObservation.messages.every((message) => message.role !== 'user')
            && finalObservation.snapshot.carriers.filter((carrier) => carrier.role === 'assistant').length === 1
            && finalObservation.snapshot.carriers.find((carrier) => carrier.role === 'assistant')?.completionReady === true);
          const finalReady = !finalObservation.transcriptIncomplete
            && (hasOwnedUserMessage(finalObservation.messages, marker)
              ? finalObservation.ownedWindowCompletionReady
              : finalKeyedAssistant.length === 1 && finalKeyedAssistant[0]!.completionReady === true || finalFreshClaimReady);
          const finalAssistantMessages = finalObservation.messages.filter((message) => message.role === 'assistant');
          const finalUsers = finalObservation.messages.filter((message) => message.role === 'user');
          const finalMarkerlessReply = finalKeyedAssistant.length === 1
            ? finalKeyedAssistant[0]!.text
            : finalAssistantMessages.length === 1
              ? finalAssistantMessages[0]!.text
              : '';
          const finalMarkerlessEligible = finalReady
            && (ownedCarrierKey
              ? finalKeyedCandidate?.state === 'ready'
                && finalKeyedAssistant.length === 1
                && finalKeyedAssistant[0]!.text === managerReply
              : !hasOwnedUserMessage(finalObservation.messages, marker)
                && finalUsers.length === 0
                && finalMarkerlessReply === managerReply
                && Boolean(config.newChat && ownedConversationUrl && !ownershipForfeited
                  && freshClaimOwnerFenceValid(profileKey, ownedConversationUrl, invocationId, config.timeoutMs)));
          const classifiedFinal = finalReady
            ? classifyPageObservation(finalObservation.messages, baselineCount, marker, false)
            : { state: 'waiting' as const };
          const finalDecision = classifiedFinal.state === 'ready'
            ? classifiedFinal
            : finalMarkerlessEligible ? { state: 'ready' as const, reply: finalMarkerlessReply } : classifiedFinal;
          const finalObservedText = finalReady ? selectedOwnedReplyText({
            messages: finalObservation.messages,
            snapshot: finalObservation.snapshot,
            baselineSnapshot,
            baselineCount,
            marker,
            ownedCarrierKey,
          }) : '';
          const finalAssistantIdentity = finalReady ? selectedOwnedReplyIdentity({
            messages: finalObservation.messages,
            snapshot: finalObservation.snapshot,
            baselineSnapshot,
            baselineCount,
            marker,
            ownedCarrierKey,
          }) : '';
          if (finalDecision.state !== 'ready'
            || finalDecision.reply !== managerReply
            || !finalObservedText
            || finalObservedText !== currentObservedText
            || (finalAssistantIdentity !== currentAssistantIdentity
              && !(markerVisible && hasOwnedUserMessage(finalObservation.messages, marker)))) {
            // A complete reread under the owned marker that shows generation or
            // a different reply disproves the latched reply; an incomplete one
            // does not.
            if (completeReadDisprovesLatch(finalObservation)) {
              observedCompletedReply = '';
              observedCompletionPageUrl = '';
            }
            stableReads = 0;
            lastReadyReply = '';
            lastReadyObservedText = '';
            bestReadyReply = '';
            completionReadySeen = false;
            lastReadyAssistantIdentity = '';
            updateHeartbeatForPoll({ state: 'waiting' });
            await postSendSleep(INITIAL_POLL_MS);
            continue;
          }
          const replyEnd = classifyOwnedReplyEnd(managerReply, marker);
          const publishedReply = replyEnd.text;
          const publication = await finalizeStateLightPrimaryPublication({
            profileKey,
            invocationId,
            target: destination.finalPath,
            bytes: publishedReply,
            replyComplete: replyEnd.complete,
            publish: () => publishStateLightReply(
              destination.finalPath,
              invocationId,
              publishedReply,
            ),
          });
          if (publication.state !== 'committed_ok') {
            incident('output_publication_error', publication.cause ?? publication.state, 'return_local_error');
            const publicationState: TurnState = publication.state === 'conflict' ? 'output_conflict' : 'driver_error';
            return {
              page,
              browser,
              publicationState: publication.state,
              result: {
                ...compactResult(
                  publicationState,
                  'invocation',
                  publication.cause ?? publication.state,
                  invocationId,
                  profileKey,
                  sendCount,
                  pollCount, navigation, incidents,
                  { ...(pageConversationUrl(page) ? { conversation_id: pageConversationUrl(page) } : {}) },
                  journalWriteFailed,
                ),
                ...(publication.retirement_cleanup_required ? { retirement_cleanup_required: true } : {}),
              },
            };
          }
          return {
            page,
            browser,
            publicationState: publication.state,
            ...(ownedConversationUrl ? { profileKey, ownedConversationUrl } : {}),
            ...(ownershipForfeited ? { ownershipForfeited: true } : {}),
            result: {
              ...compactResult(
                replyEnd.complete ? 'ok' : 'reply_incomplete',
                replyEnd.complete ? 'none' : 'invocation',
                replyEnd.complete ? 'completed_page_only' : 'reply_end_line_missing',
                invocationId,
                profileKey,
                sendCount,
                pollCount, navigation, incidents,
                {
                  ...(replyEnd.complete ? {} : { next_action: replyIncompleteNextAction() }),
                  ...(pageConversationUrl(page) ? { conversation_id: pageConversationUrl(page) } : {}),
                  output: {
                    byte_length: publication.output_bytes!,
                    sha256: publication.output_sha256!,
                  },
                },
                journalWriteFailed,
              ),
              ...(publication.retirement_cleanup_required ? { retirement_cleanup_required: true } : {}),
            },
          };
        }
        const readyExhausted = maybeReturnObservationExhausted(
          Date.now(),
          softDeadline,
          hardExhaustionDeadline,
          sendCount,
          decision,
          stableReads,
          pollCount,
          messages,
          baselineCount,
          page,
          browser,
          invocationId,
          profileKey,
          navigation,
          incidents,
          journalWriteFailed,
          incident,
          marker,
          ownedPromptEverSeen,
          ownedCarrierKey,
        );
        if (readyExhausted) return (await preferObservedCompletion(readyExhausted))!;
        updateHeartbeatForPoll(decision);
        await postSendSleep(STABILITY_READ_DELAY_MS);
        continue;
      }

      stableReads = 0;
      lastReadyReply = '';
      lastReadyObservedText = '';
      bestReadyReply = '';
      completionReadySeen = false;
      lastReadyAssistantIdentity = '';
      // Absence at the intermediate landing clock is not negative evidence.
      // The existing freshUnboundReturnByMs guard owns unbound termination.

      if (Date.now() >= dispatchDeadline) {
        if (!hasOwnedUserMessage(messages, marker)) {
          if (sendCount >= 1 || sendAttempted || zeroWitnessAccountRecovery) {
            if (!sendObservationDeferredLogged) {
              incident(
                'send_observation_deferred',
                'owned_user_message_not_observed',
                'continue_observing_after_send',
              );
              sendObservationDeferredLogged = true;
            }
          } else {
            incident('send_observation_error', 'owned_user_message_not_observed', 'return_local_error');
            return {
              page,
              browser,
              result: compactResult(
                'send_failed',
                'invocation',
                'owned_user_message_not_observed',
                invocationId,
                profileKey,
                sendCount,
                pollCount, navigation, incidents,
                { ...(pageConversationUrl(page) ? { conversation_id: pageConversationUrl(page) } : {}) },
                journalWriteFailed,
              ),
            };
          }
        }
      }

      const ownedPromptUncertainty = maybeReturnObservationUncertain(
        Date.now(),
        hardExhaustionDeadline,
        sendCount,
        uncertainCause,
        ownedPromptEverSeen,
        observedUserHeads,
        page,
        browser,
        invocationId,
        profileKey,
        sendCount,
        pollCount,
        navigation,
        incidents,
        journalWriteFailed,
        incident,
      );
      if (ownedPromptUncertainty) return (await preferObservedCompletion(ownedPromptUncertainty))!;

      const waitingExhausted = maybeReturnObservationExhausted(
        Date.now(),
        softDeadline,
        hardExhaustionDeadline,
        sendCount,
        decision,
        stableReads,
        pollCount,
        messages,
        baselineCount,
        page,
        browser,
        invocationId,
        profileKey,
        navigation,
        incidents,
        journalWriteFailed,
        incident,
        marker,
        ownedPromptEverSeen,
        ownedCarrierKey,
      );
      if (waitingExhausted) return (await preferObservedCompletion(waitingExhausted))!;

      updateHeartbeatForPoll(decision);

      const elapsed = Date.now() - startedAt;
      const delay = completionReadySeen
        ? COMPLETION_CONFIRM_POLL_MS
        : elapsed < DISPATCH_OBSERVATION_MS
          ? INITIAL_POLL_MS
          : POST_SEND_OBSERVATION_POLL_MS;
      const beforeSoftDeadline = Date.now() < softDeadline;
      await postSendSleep(sendAttempted && sendCount === 0 && Date.now() < zeroCountCutoffMs
        ? Math.min(delay, Math.max(1, zeroCountCutoffMs - Date.now()))
        : config.newChat && !ownedConversationUrl && Date.now() < freshUnboundReturnByMs
          ? Math.min(delay, Math.max(1, freshUnboundReturnByMs - Date.now()))
        : recoveryState.lossEpoch > 0
          ? Math.min(delay, Math.max(1, hardExhaustionDeadline - Date.now()))
          : beforeSoftDeadline
            ? Math.min(delay, Math.max(1, softDeadline - Date.now()))
            : delay);
    }
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    const attemptsOnFailure = (error as { attachAttempts?: unknown } | null)?.attachAttempts;
    if (typeof attemptsOnFailure === 'number' && Number.isSafeInteger(attemptsOnFailure)) {
      attachAttempts += attemptsOnFailure;
    }
    const isInput = message.startsWith('input_invalid:');
    const isOutput = message.startsWith('output_conflict:');
    const isUi = message.startsWith('ui_contract_mismatch:');
    const isAccountCooldown = message === 'account_cooldown_active';
    const isNamed429 = message === 'conversation_fetch_http_429'
      || (message === 'rate_limit' && held429Witness?.current()?.http_status === 429);
    const isSharedBlocked = isNamed429 || isAccountCooldown;
    const state: TurnState = isInput
      ? 'input_invalid'
      : isOutput
        ? 'output_conflict'
        : isSharedBlocked
          ? (afterSend || sendAttempted ? 'observation_uncertain' : 'rate_limit')
          : isUi || (!afterSend && /ERR_NETWORK_CHANGED/iu.test(message))
            ? 'ui_contract_mismatch'
            : 'driver_error';
    const retirementCleanupRequired = message === 'observation_mutation_retirement_cleanup_required';
    const holderTimeout = error instanceof StateLightSendSlotTimeoutError ? error : undefined;
    const lostAfterSend = afterSend && browserOrPageDefinitelyLost(page, browser);
    const observedNetworkChange = !afterSend && /ERR_NETWORK_CHANGED/iu.test(message);
    // AC7: the dispatch-boundary transition lost to the exact owner's committed
    // prepared -> not_sent cancel; it threw before any click, so nothing was sent.
    const cancelledBeforeDispatch = message === 'observation_phase_transition_invalid'
      && !afterSend && !sendAttempted && sendCount === 0
      && (() => {
        try {
          const committed = readStateLightTurnObservation(profileKey, invocationId);
          return committed.phase === 'not_sent'
            && committed.transition_reason === 'cancelled_before_dispatch'
            && (committed.send_count ?? 0) === 0;
        } catch { return false; }
      })();
    const cause = cancelledBeforeDispatch ? 'cancelled_before_dispatch'
      : isSharedBlocked ? message : observedNetworkChange ? 'network_changed' : retirementCleanupRequired
      ? message
      : afterSend
        ? lostAfterSend
          ? 'page_or_browser_lost_after_send'
          : 'helper_error_after_send_page_retained'
        : message === 'ui_contract_mismatch:fresh_conversation_surface_unavailable'
          ? 'fresh_conversation_surface_unavailable'
          : message;
    if (!isInput && !isOutput) {
      if (!afterSend) preSendDiagnostic(cause);
      incident(
        retirementCleanupRequired
          ? 'observation_mutation_retirement_cleanup_required'
          : afterSend
            ? 'helper_failure_after_send'
            : 'helper_failure_before_send',
        cause,
        retirementCleanupRequired
          ? 'retry_cleanup_later_no_resend'
          : isSharedBlocked
            ? 'retain_owned_page_no_resend'
            : afterSend
              ? lostAfterSend
                ? 'skip_lost_page_no_resend'
                : 'retain_owned_page_no_resend'
              : 'return_local_error',
      );
    }
    const provenOpenedFetch429 = cause === 'conversation_fetch_http_429'
      && held429Witness?.current()?.wall_kind === 'conversation_fetch_http_429'
      && held429Witness.current()?.http_status === 429
      && state === 'rate_limit' && !afterSend && !sendAttempted && sendCount === 0
      && !ownershipForfeited && page === invocationCreatedExistingChatPage
      && Boolean(invocationCreatedExistingChatUrl)
      && !cleanupAuthorityUnprovenPages.has(page)
      && !browserOrPageDefinitelyLost(page, browser)
      && ownedPreSendFetch429ExactRoute(page, invocationCreatedExistingChatUrl!);
    return {
      ...(page ? { page } : {}),
      ...(browser ? { browser } : {}),
      ...(createdAttachFailureCleanup ? { createdAttachFailureCleanup } : {}),
      ...(createdAttachFailureTargetId ? { createdAttachFailureTargetId } : {}),
      ...(provenOpenedFetch429 ? {
        ownedPreSendFetch429Page: page,
        ownedPreSendFetch429Url: invocationCreatedExistingChatUrl,
      } : {}),
      ...(lostAfterSend ? { cleanupAction: 'skip' as const } : {}),
      ...(isSharedBlocked && !lostAfterSend ? { cleanupAction: 'preserve' as const } : {}),
      ...(ownershipForfeited ? { ownershipForfeited: true, cleanupAction: 'preserve' as const } : {}),
      result: {
        ...compactResult(
          state,
          'invocation',
          cause,
          invocationId,
          profileKey,
          sendCount,
          pollCount, navigation, incidents,
          {
            ...(sendAttempted ? { send_attempted: true } : {}),
            ...(isAccountCooldown && refusedCooldownUntil !== undefined
              ? { cooldown_until_ms: refusedCooldownUntil } : {}),
            ...(!sendAttempted ? { attach_attempts: attachAttempts } : {}),
            ...(cancelledBeforeDispatch ? {
              next_action: 'Cancelled before dispatch by the exact owner; nothing was sent. Start a fresh invocation id if still needed.',
            } : {}),
            ...(!afterSend && !sendAttempted && sendCount === 0 && (cause.startsWith('predecessor_handoff_unproven:')
              || cause === 'input_invalid:exact_predecessor_selector_required')
              ? { next_action: 'nothing was sent by this invocation. ' + githubFirstOwnerRecoveryNextAction(boundGithubTarget())
                + ' Reconcile the exact predecessor invocation read-only only as an optional supported diagnostic, never as a prerequisite or a repeat of refused proof.' } : {}),
            ...(page && pageConversationUrl(page) ? { conversation_id: pageConversationUrl(page) } : {}),
            ...(holderTimeout ? {
              send_slot_holder_invocation_id: holderTimeout.send_slot_holder_invocation_id,
              send_slot_holder_phase: holderTimeout.send_slot_holder_phase,
            } : {}),
          },
          journalWriteFailed,
        ),
        ...(retirementCleanupRequired ? { retirement_cleanup_required: true } : {}),
      },
    };
  } finally {
    held429Witness?.dispose();
  }
}

/**
 * Current destructive-boundary authority, not a historical ownership inference.
 * A same-ID/same-route marker with a visible Stop or in-progress assistant can
 * belong to an independent generation; no available current-generation witness
 * makes that active surface closable.
 */
/**
 * Optional exact predecessor handoff: the only accepted locator is the
 * caller-supplied indexed invocation+attempt; its original Run and owner come
 * from that predecessor's own durable locator and handoff, never the current
 * Task/Run. No profile-wide sweep, URL selection, newPage, Send, Stop, Retry
 * or harvest. The driver alone attaches and performs the destructive-boundary read.
 */
/**
 * Post-identity page-state/retirement causes that may stay nonblocking for separately admitted distinct
 * work. Every other cause (identity, terminal, Send/phase or created-target ownership proof, unclassified)
 * is a predecessor proof failure and refuses.
 */
export const PREDECESSOR_NONBLOCKING_CLEANUP_CAUSES: ReadonlySet<string> = new Set([
  'target_census_failed', 'stop_visible', 'generation_in_progress', 'continuation_control_visible', 'last_page_guard',
]);

export function predecessorCleanupCauseNonblocking(cause: string | undefined): boolean {
  return cause !== undefined && PREDECESSOR_NONBLOCKING_CLEANUP_CAUSES.has(cause);
}

async function retireExplicitPredecessor(input: {
  readonly previousInvocationId: string;
  readonly previousAttemptIdentity: string;
  readonly profileKey: string;
  readonly cdp: string;
  readonly deadlineMs: number;
}): Promise<{ status: 'confirmed' | 'nonblocking_open' | 'cleanup_unconfirmed'; targetId?: string; cause?: string }> {
  let original: ReturnType<typeof readStateLightTurnObservation>;
  let targetId: string | undefined;
  let terminalDelivery: string | undefined;
  let terminalSendCount: number | undefined;
  const refuse = (cause: string) => ({
    status: 'cleanup_unconfirmed' as const, ...(targetId ? { targetId } : {}), cause,
  });
  try {
    const { readPredecessorReceiptLocator, readTerminalEnvelope } =
      await import('../flow-manager-long-running-child.ts');
    const bound = readPredecessorReceiptLocator({
      invocationId: input.previousInvocationId,
      expectedAttemptIdentity: input.previousAttemptIdentity,
    });
    const terminal = readTerminalEnvelope(bound.locator.terminal_envelope_path, {
      runIdentity: bound.locator.run_identity, attemptIdentity: bound.locator.attempt_identity,
    });
    original = readStateLightTurnObservation(input.profileKey, input.previousInvocationId);
    targetId = original.owned_target?.id;
    const pin = original.owned_target;
    if (!pin || typeof pin.created !== 'boolean'
      || typeof terminal?.owned_target_created !== 'boolean') return refuse('predecessor_noncreation_unproven');
    if (!terminal || terminal.observed_invocation_id !== input.previousInvocationId
      || terminal.handoff_receipt_path !== bound.locator.handoff_receipt_path
      || original.invocation_id !== input.previousInvocationId
      || pin.cdp_sha256 !== createHash('sha256').update(input.cdp, 'utf8').digest('hex')
      || terminal.owned_target_id !== pin.id || terminal.owned_target_created !== pin.created
      || terminal.owned_prompt_marker !== original.marker) return refuse('predecessor_identity_unproven');
    if (pin.created === false) {
      // Positive selected-existing and never-dispatched: no close, no census,
      // no new Send authority. The original existing page remains untouched.
      if (original.phase === 'not_sent' && original.transition_reason === 'terminal_pre_send'
        && original.send_count === 0 && original.send_witness !== 'owned_marker'
        && original.owned_marker_confirmed !== true
        && terminal.delivery === 'not-sent' && terminal.send_count === 0) {
        return { status: 'nonblocking_open', targetId: pin.id, cause: 'noncreated_no_close' };
      }
      return refuse('predecessor_noncreation_unproven');
    }
    if (terminal.cleanup_status !== 'cleanup_unconfirmed') return refuse('predecessor_cleanup_unconfirmed');
    terminalDelivery = terminal.delivery;
    terminalSendCount = terminal.send_count;
  } catch {
    return refuse('predecessor_identity_unproven');
  }
  const pinId = original.owned_target!.id;
  // Send/phase proof failures are decided before any census call, error or already_gone, so a proof
  // failure can never be reported as (nonblocking) page-state cleanup (#2772 AC8).
  // A synthesized cleanup-only result carries no Send attempt witness.
  // Never use that default to override contrary terminal delivery evidence.
  if (original.phase === 'not_sent'
    && (terminalDelivery !== 'not-sent' || terminalSendCount !== 0)) {
    return refuse('not_sent_dispatch_unproven');
  }
  if (original.phase === 'harvested'
    && (terminalDelivery !== 'landed' || terminalSendCount !== 1)) {
    return refuse('harvested_terminal_unverified');
  }
  // Every other phase is proven before the census too (#2772 K2): a sent phase needs one recorded Send and a
  // terminal that never denies it; an in-flight or unknown phase is never page-state cleanup.
  if (original.phase === 'sent_unbound' || original.phase === 'sent_unharvested') {
    if (original.send_count !== 1
      || (terminalDelivery !== 'POSSIBLY_DELIVERED' && terminalDelivery !== 'landed')
      || (terminalSendCount !== undefined && terminalSendCount !== 1)) {
      return refuse('sent_dispatch_terminal_contradiction');
    }
  } else if (original.phase !== 'not_sent' && original.phase !== 'harvested') {
    return refuse('predecessor_phase_unclassified');
  }
  let census: Awaited<ReturnType<typeof listCdpPageTargets>>;
  try {
    // No sibling Page may become a cleanup target; census is exact ID only.
    census = await listCdpPageTargets(input.cdp,
      Math.min(MAX_LOCAL_READ_WAIT_MS, Math.max(1, input.deadlineMs - Date.now())));
  } catch {
    return refuse('target_census_failed');
  }
  const found = census.filter((target) => target.id === pinId);
  if (found.length === 0) return { status: 'confirmed', targetId: pinId, cause: 'already_gone' };
  if (found.length !== 1 || Date.now() >= input.deadlineMs) return refuse('target_census_failed');
  let browser: any;
  try {
    let page: any;
    try {
      const attached = await attachOwnTarget(loadChromium(), {
        mode: 'own-target', cdp: input.cdp, newChat: false,
        pinnedTargetId: pinId, deadlineMs: input.deadlineMs,
        cleanupBudgetMs: RESOURCE_CLEANUP_BOUND_MS,
      });
      browser = attached.browser;
      page = attached.page;
    } catch {
      return refuse('created_target_ownership_unproven');
    }
    if (!page || getOwnTargetInfo(browser)?.targetId !== pinId) return refuse('created_target_ownership_unproven');
    const result = compactResult(
      'observation_uncertain', 'invocation', 'predecessor_cleanup_only',
      input.previousInvocationId, input.profileKey, original.send_count ?? 0, 0,
      new StateLightNavigationCounter(), [],
    );
    const guarded = await guardedOriginalTargetRetirement({
      outcome: { page, browser, result }, cdp: input.cdp, verifiedPredecessor: true,
    });
    if (guarded.status === 'confirmed') return { status: 'confirmed', targetId: pinId, cause: 'confirmed' };
    // Settled/readable idle last-page predecessors are already nonblocking;
    // the protected last page stays OPEN (never falsely reported closed).
    if (guarded.cause === 'last_page_guard'
      && (original.phase === 'harvested' || original.phase === 'not_sent')) {
      const fresh = await verifySettledIdlePredecessorWithoutClose({
        page, browser, cdp: input.cdp, profileKey: input.profileKey,
        invocationId: input.previousInvocationId, targetId: pinId,
      });
      if (fresh) return { status: 'nonblocking_open', targetId: pinId, cause: 'settled_idle_last_page_preserved' };
    }
    return refuse(guarded.cause ?? 'predecessor_cleanup_unclassified');
  } catch {
    // An unexpected exception after attachment is unclassified: it refuses, never page-state.
    return refuse('predecessor_cleanup_unclassified');
  } finally {
    if (browser) await releaseCdpBrowser(browser, RESOURCE_CLEANUP_BOUND_MS);
  }
}

export type OriginalPageWitnessState = 'page_finished' | 'page_unverified' | 'conversation_unavailable';

export interface OriginalPageWitness {
  readonly state: OriginalPageWitnessState;
  readonly evidence: string;
  /** Length of the attributed finished assistant generation; never its text. */
  readonly reply_length?: number;
}

/**
 * Read-only reattachment to the exact original owned Page for an owner-run wait.
 * Caller --profile/--cdp must reproduce the original private profile key and CDP hash; the Page
 * must be the recorded target, on the bound conversation, carrying the original marker. Only two
 * stable finished reads of the attributed assistant generation count as `page_finished`.
 * No newPage, Send, Stop, Retry, close or harvest; nothing is persisted.
 */
export async function observeOriginalOwnedPageReadOnly(input: {
  readonly record: StateLightTurnObservationRecord;
  readonly profileKey: string;
  readonly cdp: string;
  readonly deadlineMs: number;
  readonly stableGapMs?: number;
}): Promise<OriginalPageWitness> {
  const unverified = (evidence: string): OriginalPageWitness => ({ state: 'page_unverified', evidence });
  const { record } = input;
  const pin = record.owned_target;
  if (record.profile_key !== input.profileKey) return unverified('profile_key_mismatch');
  if (!pin?.id || !record.marker || !record.conversation_url) return unverified('original_record_incomplete');
  if (pin.cdp_sha256 !== createHash('sha256').update(input.cdp, 'utf8').digest('hex')) return unverified('cdp_mismatch');
  const bound = normalizeConversationUrl(record.conversation_url);
  let browser: any;
  try {
    const remaining = (): number => Math.max(1, input.deadlineMs - Date.now());
    const census = await listCdpPageTargets(input.cdp, Math.min(MAX_LOCAL_READ_WAIT_MS, remaining()));
    if (!census.some((target) => target.id === pin.id)) return unverified('original_target_absent');
    const attached = await attachOwnTarget(loadChromium(), {
      mode: 'own-target', cdp: input.cdp, newChat: false, pinnedTargetId: pin.id,
      deadlineMs: input.deadlineMs, cleanupBudgetMs: RESOURCE_CLEANUP_BOUND_MS,
    });
    browser = attached.browser;
    const page = attached.page;
    if (!page || getOwnTargetInfo(browser)?.targetId !== pin.id) return unverified('original_target_unproven');
    let previous: string | undefined;
    for (let read = 0; read < 2; read += 1) {
      if (read > 0) await new Promise((done) => setTimeout(done, Math.min(input.stableGapMs ?? 1_000, remaining())));
      if (Date.now() >= input.deadlineMs) return unverified('deadline_before_stable_reads');
      const url = normalizeConversationUrl(String(page.url()));
      if (url !== bound) {
        return url && isSupportedChatGptConversationUrl(url)
          ? { state: 'conversation_unavailable', evidence: 'original_page_redirected' }
          : unverified('original_page_not_on_bound_conversation');
      }
      const observed = await readPageObservation(page, record.marker, 0, true,
        Math.min(input.deadlineMs, Date.now() + MAX_LOCAL_READ_WAIT_MS));
      if (observed.transcriptIncomplete || observed.snapshot?.complete !== true) return unverified('transcript_incomplete');
      if (observed.pageTurnEvidence?.generationInProgress !== false
        || observed.pageTurnEvidence?.continueGeneratingVisible === true) return unverified('generation_active_or_unknown');
      if (!observed.ownedWindowCompletionReady) return unverified('completion_not_ready');
      const window = resolveOwnedReplyWindow(observed.messages, 0, record.marker);
      const index = window.lastOwnedAssistantMessageIndex;
      const text = index === null ? undefined : observed.messages[index]?.text;
      if (window.uncertainCause || !text) return unverified(window.uncertainCause ?? 'owned_assistant_absent');
      if (previous !== undefined && previous !== text) return unverified('reply_still_changing');
      previous = text;
    }
    return { state: 'page_finished', evidence: 'stable_finished_owned_generation', reply_length: previous!.length };
  } catch {
    return unverified('original_page_unreachable');
  } finally {
    if (browser) await releaseCdpBrowser(browser, RESOURCE_CLEANUP_BOUND_MS);
  }
}

async function verifySettledIdlePredecessorWithoutClose(input: {
  readonly page: any; readonly browser: any; readonly cdp: string;
  readonly profileKey: string; readonly invocationId: string; readonly targetId: string;
}): Promise<boolean> {
  try {
    const record = readStateLightTurnObservation(input.profileKey, input.invocationId);
    if (record.owned_target?.id !== input.targetId || !record.owned_target.created) return false;
    const harvested = record.phase === 'harvested' && record.send_count === 1
      && record.primary && readVerifiedStateLightHarvestedPrimary({
        profileKey: input.profileKey, invocationId: input.invocationId,
        marker: record.marker, target: record.primary.target,
      });
    const unsent = record.phase === 'not_sent' && record.transition_reason === 'terminal_pre_send'
      && record.send_count === 0 && record.send_witness !== 'owned_marker'
      && record.owned_marker_confirmed !== true;
    if (!harvested && !unsent) return false;
    const url = String(input.page.url());
    if (harvested) {
      const expectedUrl = record.conversation_url;
      if (!expectedUrl || !isSupportedChatGptConversationUrl(expectedUrl)
        || normalizeConversationUrl(url) !== normalizeConversationUrl(expectedUrl)) return false;
    } else if (url !== 'about:blank'
      && !isBlankProjectSurfaceUrl(url, record.owned_target.initial_route)
      && !(isSupportedChatGptConversationUrl(url)
        && normalizeConversationUrl(url) === normalizeConversationUrl(record.owned_target.initial_route))) {
      return false;
    }
    for (let i = 0; i < 2; i++) {
      if (await readFreshStopVisible(input.page, Date.now() + MAX_LOCAL_READ_WAIT_MS) !== false
        || await readFreshContinuationVisible(input.page, Date.now() + MAX_LOCAL_READ_WAIT_MS) !== false
        || await locatorCount(input.page.locator(ASSISTANT_TURN_IN_PROGRESS_SELECTOR),
          Date.now() + MAX_LOCAL_READ_WAIT_MS) !== 0
        || await readRetirementComposer(input.page, undefined,
          Date.now() + MAX_LOCAL_READ_WAIT_MS) !== 'empty') return false;
      const users = await boundedBrowserRead(
        readRecoveryAuthoritativeUserMessages(input.page),
        MAX_LOCAL_READ_WAIT_MS, 'predecessor_last_page_users_timeout',
      );
      if (users.incomplete) return false;
      const marker = recoveryMarkerCardinality(users.messages, record.marker);
      if (unsent) {
        if (users.messages.length !== 0 || marker.exactMarkerTokenCount !== 0) return false;
      } else if (marker.matchingUserCarrierCount !== 1 || marker.exactMarkerTokenCount !== 1
        || !ownedPromptMatches(users.messages.at(-1)?.text ?? '', record.marker)
        || !await currentHarvestedAssistantMatchesCommitted(
          input.page, record.marker, record.primary!.target, Date.now() + MAX_LOCAL_READ_WAIT_MS,
        )) return false;
      const targets = await listCdpPageTargets(input.cdp, MAX_LOCAL_READ_WAIT_MS);
      if (targets.filter(t => t.id === input.targetId && t.type === 'page'
        && t.url === String(input.page.url())).length !== 1) return false;
    }
    return true;
  } catch { return false; }
}

/**
 * Reconnect read-only to this invocation's original created target after a
 * separate recovery Page was used. The original pinned ID is necessary but
 * never sufficient; the normal live destructive-boundary checks still decide.
 */
async function retireDetachedOriginalTarget(input: {
  readonly profileKey: string;
  readonly invocationId: string;
  readonly cdp: string;
  readonly deadlineMs: number;
  /** Re-run the unchanged guard on a settle refusal until deadlineMs. */
  readonly settleUntilDeadline?: true;
}): Promise<{ readonly status: 'confirmed' | 'cleanup_unconfirmed'; readonly targetId?: string; readonly cause?: string }> {
  let record: ReturnType<typeof readStateLightTurnObservation>;
  try {
    record = readStateLightTurnObservation(input.profileKey, input.invocationId);
  } catch { return { status: 'cleanup_unconfirmed', cause: 'observation_unreadable' }; }
  const pinned = record.owned_target;
  if (!pinned?.created || pinned.cdp_sha256 !== createHash('sha256').update(input.cdp, 'utf8').digest('hex')) {
    return { status: 'cleanup_unconfirmed', cause: 'pin_unproven', ...(pinned ? { targetId: pinned.id } : {}) };
  }
  const targetId = pinned.id;
  let attachedBrowser: any;
  try {
    const census = await listCdpPageTargets(input.cdp,
      Math.min(MAX_LOCAL_READ_WAIT_MS, Math.max(1, input.deadlineMs - Date.now())));
    const selected = census.filter((target) => target.id === targetId);
    if (selected.length === 0) return { status: 'confirmed', targetId, cause: 'target_absent' };
    if (selected.length !== 1 || Date.now() >= input.deadlineMs) {
      return { status: 'cleanup_unconfirmed', targetId, cause: 'target_census_ambiguous' };
    }
    const attached = await attachOwnTarget(loadChromium(), {
      mode: 'own-target', cdp: input.cdp, newChat: false,
      pinnedTargetId: targetId, deadlineMs: input.deadlineMs,
      cleanupBudgetMs: RESOURCE_CLEANUP_BOUND_MS,
    });
    attachedBrowser = attached.browser;
    const contexts = attachedBrowser.contexts();
    const page = contexts.length === 1 && contexts[0]?.pages().length === 1
      ? contexts[0].pages()[0] : undefined;
    if (!page || getOwnTargetInfo(attachedBrowser)?.targetId !== targetId) {
      return { status: 'cleanup_unconfirmed', targetId, cause: 'reattach_page_unproven' };
    }
    const result = compactResult('observation_uncertain', 'invocation',
      'original_target_retirement_only', input.invocationId, input.profileKey,
      record.send_count ?? 0, 0, new StateLightNavigationCounter(), []);
    const retire = () => guardedOriginalTargetRetirement({
      outcome: { page, browser: attachedBrowser, result },
      cdp: input.cdp, verifiedPredecessor: true,
    });
    let cleanup = await retire();
    // A page SIGTERMed before its composer rendered refuses composer_unknown;
    // every pass is the full guard, so a later pass only closes a proven page.
    while (input.settleUntilDeadline && cleanup.settling
      && Date.now() + SIGNAL_RETIREMENT_SETTLE_POLL_MS < input.deadlineMs) {
      await new Promise((settle) => setTimeout(settle, SIGNAL_RETIREMENT_SETTLE_POLL_MS));
      cleanup = await retire();
    }
    return { status: cleanup.status === 'confirmed' ? 'confirmed' : 'cleanup_unconfirmed', targetId, cause: cleanup.cause };
  } catch (error) {
    // Diagnostic only: a bounded token of the reattach/close failure.
    const detail = (error instanceof Error ? error.message : String(error)).replace(/[^A-Za-z0-9._:-]/gu, '_');
    return { status: 'cleanup_unconfirmed', targetId, cause: ('retirement_error:' + detail).slice(0, 128) };
  }
  finally { if (attachedBrowser) await releaseCdpBrowser(attachedBrowser, RESOURCE_CLEANUP_BOUND_MS); }
}

type GuardedRetirementResult = {
  readonly status: 'confirmed' | 'unconfirmed';
  readonly cause: string;
  /** Refused by a settled-row idle read that a later pass may clear. */
  readonly settling?: true;
  /** What kept the page busy, for the cleanup journal record. */
  readonly detail?: string;
};

const RETIREMENT_SETTLE_CAUSES: ReadonlySet<string> = new Set([
  'composer_unknown', 'generation_in_progress', 'stop_visible',
  'foreign_user_message', 'foreign_assistant_turn',
]);
const RETIREMENT_SETTLE_RETRIES = 12;
const RETIREMENT_SETTLE_DELAY_MS = 5_000;
// #2780: GPT often pushes before its author reply finishes; settle that Page
// for at most this long (and never past the turn deadline) before closing.
const AUTHOR_EFFECT_SETTLE_CAP_MS = 10 * 60_000;
const AUTHOR_EFFECT_SETTLE_RETRIES = Math.ceil(AUTHOR_EFFECT_SETTLE_CAP_MS / RETIREMENT_SETTLE_DELAY_MS);
const SIGNAL_RETIREMENT_SETTLE_POLL_MS = 250;

/** Diagnostic only: name up to three in-progress nodes; never a close input. */
async function describeInProgressNodes(page: any, waitMs: number): Promise<string> {
  try {
    const nodes = page.locator(ASSISTANT_TURN_IN_PROGRESS_SELECTOR);
    if (typeof nodes?.evaluateAll !== 'function') return 'in_progress_nodes_unread';
    const described = await boundedBrowserRead(
      Promise.resolve(nodes.evaluateAll((elements: Element[]) => elements.slice(0, 3).map((node) => [
        node.tagName.toLowerCase(),
        node.getAttribute('data-testid') ?? '',
        node.closest('[data-chatgpt-search-unit-key]') ? 'unit' : node.closest('nav, aside') ? 'nav' : 'page',
        node.getBoundingClientRect().height > 0 ? 'visible' : 'hidden',
      ].join(':')).join(','))),
      waitMs, 'retirement_in_progress_describe_timeout',
    );
    return typeof described === 'string' && described ? described.slice(0, 200) : 'in_progress_nodes_unread';
  } catch { return 'in_progress_nodes_unread'; }
}

// Retirement and retries share total ProseMirror paragraph reconstruction.
// Non-ProseMirror fallback is exact-only; unknown drafts never grant close.
async function readRetirementComposer(
  page: any, ownedLiteral: string | undefined, deadlineMs: number,
): Promise<'empty' | 'own' | 'foreign_draft' | 'composer_unknown' | 'frozen_ownership_unproven'> {
  const budget = () => Math.min(MAX_LOCAL_READ_WAIT_MS, Math.max(1, deadlineMs - Date.now()));
  try {
    const editors = page.locator(COMPOSER_SELECTOR);
    const count = await boundedBrowserRead(Promise.resolve(editors.count()), budget(), 'retirement_editor_count_timeout');
    let editor = editors;
    if (count > 1) {
      // A hidden conversation workspace adds an unrendered editor: select the
      // one rendered editor; the structured read proves every peer is empty.
      const rendered: number[] = [];
      for (let i = 0; i < count; i++) {
        if (await boundedBrowserRead(
          Promise.resolve(editors.nth(i).evaluate((el: HTMLElement) => el.getClientRects().length > 0)),
          budget(), 'retirement_editor_rendered_timeout',
        )) rendered.push(i);
      }
      if (rendered.length !== 1) return 'composer_unknown';
      editor = editors.nth(rendered[0]!);
    } else if (count !== 1) return 'composer_unknown';
    // Supported ProseMirror p/BR/trailingBreak is a document structure, not an
    // innerText presentation; keep intentional blank lines and every codepoint.
    let exact = await readStructuredComposerText(
      editor, Math.max(65_536, ownedLiteral?.length ?? 0), deadlineMs, 'rendered',
    );
    if (exact === undefined) {
      const rawViews = await boundedBrowserRead(
        Promise.resolve(editor.evaluate((el: HTMLElement, selector: string) => {
          const doc = el.ownerDocument;
          if (!el.isConnected || !el.isContentEditable || !doc?.defaultView
            || typeof doc.querySelectorAll !== 'function') return undefined;
          const editors = doc.querySelectorAll(selector);
          if (editors.length !== 1 || editors[0] !== el) return undefined;
          for (let ancestor: HTMLElement | null = el; ancestor; ancestor = ancestor.parentElement) {
            if (ancestor.getAttribute?.('hidden') != null || ancestor.getAttribute?.('aria-hidden') === 'true'
              || ancestor.hasAttribute?.('inert') || ancestor.getAttribute?.('contenteditable') === 'false') return undefined;
            const ancestorStyle = doc.defaultView.getComputedStyle(ancestor);
            if (!ancestorStyle || ancestorStyle.display === 'none' || ancestorStyle.visibility === 'hidden'
              || ancestorStyle.visibility === 'collapse') return undefined;
          }
          const box = el.getBoundingClientRect?.();
          if (!box || !(box.width > 0 && box.height > 0) || !el.getClientRects?.().length) return undefined;
          const style = doc.defaultView.getComputedStyle(el);
          if (style.display === 'none' || style.visibility === 'hidden' || style.visibility === 'collapse'
            || el.getAttribute?.('hidden') != null || el.getAttribute?.('aria-hidden') === 'true'
            || el.classList?.contains('ProseMirror')) return undefined;
          // Non-ProseMirror contenteditable is readable only when both raw DOM
          // views reproduce the same literal. Retain the paired observation
          // shape used by the incumbent lossless reader; the live callback
          // independently checks connection, visibility and supported markup.
          return { content: el.textContent, visible: el.innerText };
        }, COMPOSER_SELECTOR)),
        budget(), 'retirement_editor_fallback_timeout',
      ) as { content?: unknown; visible?: unknown } | undefined;
      exact = typeof rawViews?.content === 'string' && rawViews.content === rawViews.visible
        ? rawViews.content : undefined;
    }
    if (typeof exact !== 'string') return 'composer_unknown';
    if (exact === '') return 'empty';
    return ownedLiteral && exact === ownedLiteral ? 'own' : 'foreign_draft';
  } catch {
    // A timed-out/unreadable renderer is never a synthetic empty editor.
    return 'frozen_ownership_unproven';
  }
}

/**
 * Sole guarded Page.close owner. Historical ID/URL, elapsed effect window and
 * present CDP nonresponse never waive a live readable DOM or outcome settlement.
 * A reattached proxy is permitted only for a durable previously-created pin.
 */
async function guardedOriginalTargetRetirement(input: {
  readonly outcome: TurnRunOutcome;
  readonly cdp: string;
  readonly verifiedPredecessor?: true;
  /** Selected existing target proven pack-created by a terminal predecessor. */
  readonly adoptedPackTarget?: true;
}): Promise<GuardedRetirementResult> {
  const { outcome, cdp } = input;
  const refuse = (cause: string): GuardedRetirementResult => ({ status: 'unconfirmed', cause });
  let busyDetail: string | undefined;
  const targetInfo = getOwnTargetInfo(outcome.browser);
  if (!targetInfo?.targetId || !outcome.page || !cdp
    || (!targetInfo.created && input.verifiedPredecessor !== true && input.adoptedPackTarget !== true)
    || outcome.ownershipForfeited || !pageCleanupAuthority(outcome.page, input.adoptedPackTarget === true)) {
    return refuse('created_target_ownership_unproven');
  }
  let observation: ReturnType<typeof readStateLightTurnObservation>;
  try {
    observation = readStateLightTurnObservation(
      outcome.result.configured_profile_key, outcome.result.invocation_id,
    );
  } catch { return refuse('observation_identity_unproven'); }
  const pin = observation.owned_target;
  if (!pin || (!pin.created && input.adoptedPackTarget !== true) || pin.id !== targetInfo.targetId
    || pin.cdp_sha256 !== createHash('sha256').update(cdp, 'utf8').digest('hex')) {
    return refuse('created_target_ownership_unproven');
  }
  // A pinned existing conversation already holds earlier user turns; an
  // unsent row there proves only that its own marker never landed.
  const existingConversationRoute = isSupportedChatGptConversationUrl(pin.initial_route);
  // #2780: an author-effect Page has no harvested reply. Ownership rests on the
  // exact owned prompt as last user row and one unchanged conversation route.
  const authorEffect = outcome.result.state === 'ok'
    && outcome.result.cause === 'author_effect_pr_head_changed'
    && outcome.authorEffectSettleUntilMs !== undefined
    && pin.created && targetInfo.created
    && (observation.phase === 'sent_unbound' || observation.phase === 'sent_unharvested');
  let authorRoute: string | undefined;
  const deadline = Date.now() + 18_000;
  const budget = () => Math.min(MAX_LOCAL_READ_WAIT_MS, Math.max(1, deadline - Date.now()));
  const currentUrl = (): string | null => {
    try {
      return browserOrPageDefinitelyLost(outcome.page, outcome.browser) ? null : String(outcome.page.url());
    } catch { return null; }
  };
  const eligibleRoute = (): boolean => {
    const url = currentUrl();
    if (!url) return false;
    if (observation.phase === 'harvested') {
      // A project-prefix/local suffix is not a committed conversation locator.
      return Boolean(observation.conversation_url && isSupportedChatGptConversationUrl(url)
        && normalizeConversationUrl(url) === normalizeConversationUrl(observation.conversation_url));
    }
    if (authorEffect) {
      return Boolean(authorRoute && isSupportedChatGptConversationUrl(url)
        && normalizeConversationUrl(url) === authorRoute);
    }
    if (observation.phase !== 'not_sent') return false;
    if (url === 'about:blank') return true;
    if (isBlankProjectSurfaceUrl(url, pin.initial_route)) return true;
    return isSupportedChatGptConversationUrl(url)
      && normalizeConversationUrl(url) === normalizeConversationUrl(pin.initial_route);
  };

  // Outcome evidence precedes (and is independent of) idle/marker evidence.
  let row: 'not_sent' | 'harvested' | 'author_effect';
  if (observation.phase === 'not_sent'
    && observation.transition_reason === 'terminal_pre_send'
    && observation.send_count === 0 && observation.send_witness !== 'owned_marker'
    && observation.owned_marker_confirmed !== true
    && outcome.result.send_count === 0 && outcome.result.send_attempted !== true) {
    row = 'not_sent';
  } else if (observation.phase === 'harvested'
    && observation.send_count === 1 && observation.primary
    && observation.send_witness !== 'none'
    && (input.verifiedPredecessor === true || outcome.result.send_count === 1)) {
    try {
      const primary = readVerifiedStateLightHarvestedPrimary({
        profileKey: outcome.result.configured_profile_key,
        invocationId: outcome.result.invocation_id,
        marker: observation.marker, target: observation.primary.target,
      });
      if (!primary) return refuse('harvested_primary_unverified');
    } catch { return refuse('harvested_primary_unverified'); }
    row = 'harvested';
  } else if (authorEffect) {
    const url = currentUrl();
    if (!url || !isSupportedChatGptConversationUrl(url)) return refuse('route_changed');
    if (observation.conversation_url
      && normalizeConversationUrl(url) !== normalizeConversationUrl(observation.conversation_url)) {
      return refuse('route_changed');
    }
    authorRoute = normalizeConversationUrl(url);
    row = 'author_effect';
  } else if (observation.phase === 'sent_unbound'
    || observation.phase === 'sent_unharvested') {
    // A brief responsive interval with a foreign edit and then a freeze is
    // indistinguishable from continuous freeze by CDP; never physically close.
    const stop = await readFreshStopVisible(outcome.page, Date.now() + budget());
    if (stop === null) return refuse('frozen_ownership_unproven');
    if (stop) return refuse('stop_visible');
    // An available Stop control alone is not a readable editor witness. Even
    // an unsettled row needs a current composer read to report a frozen original
    // truthfully; no such read upgrades this row into close authority.
    const composer = await readRetirementComposer(outcome.page, undefined, deadline);
    if (composer === 'frozen_ownership_unproven'
      || composer === 'composer_unknown' || composer === 'foreign_draft') {
      return refuse(composer);
    }
    return refuse(observation.phase === 'sent_unbound'
      ? 'checkpoint_or_settlement_pending' : 'observation_route_only');
  } else {
    return refuse('not_sent_dispatch_unproven');
  }

  if (!eligibleRoute()) return refuse('route_changed');
  const census = async (): Promise<string | null> => {
    if (Date.now() >= deadline || !eligibleRoute()) return 'route_changed';
    try {
      const targets = await listCdpPageTargets(cdp, budget());
      const own = targets.filter((target) => target.id === pin.id && target.type === 'page');
      if (own.length !== 1) return 'target_census_failed';
      if (own[0]!.url !== currentUrl()) return 'route_changed';
      if (!targets.some((target) => target.type === 'page' && target.id !== pin.id)) return 'last_page_guard';
      return null;
    } catch { return 'target_census_failed'; }
  };
  const readableAndIdle = async (): Promise<string | null> => {
    if (!eligibleRoute()) return 'route_changed';
    const stop = await readFreshStopVisible(outcome.page, Date.now() + budget());
    if (stop === null) return 'frozen_ownership_unproven';
    if (stop) return 'stop_visible';
    const continuation = await readFreshContinuationVisible(outcome.page, Date.now() + budget());
    if (continuation === null) return 'frozen_ownership_unproven';
    if (continuation) {
      busyDetail = 'continuation_control_visible';
      return 'generation_in_progress';
    }
    let stream: number;
    try {
      // Live ChatGPT keeps an unrendered "responding" status mounted after the
      // reply completes. Count rendered nodes only, like the Stop read above.
      const inProgress = outcome.page.locator(ASSISTANT_TURN_IN_PROGRESS_SELECTOR);
      stream = await boundedBrowserRead(
        Promise.resolve(typeof inProgress.evaluateAll === 'function'
          ? inProgress.evaluateAll((nodes: Element[]) =>
            nodes.filter((node) => node.getClientRects().length > 0).length)
          : inProgress.count()),
        budget(), 'retirement_stream_count_timeout',
      );
    } catch { return 'frozen_ownership_unproven'; }
    if (!Number.isSafeInteger(stream) || stream < 0) return 'frozen_ownership_unproven';
    if (stream > 0) {
      busyDetail = await describeInProgressNodes(outcome.page, budget());
      return 'generation_in_progress';
    }
    let users: Awaited<ReturnType<typeof readRecoveryAuthoritativeUserMessages>>;
    try {
      users = await boundedBrowserRead(
        readRecoveryAuthoritativeUserMessages(outcome.page),
        budget(), 'retirement_users_timeout',
      );
    } catch { return 'frozen_ownership_unproven'; }
    if (users.incomplete) {
      busyDetail = 'users_incomplete';
      return 'foreign_user_message';
    }
    const cardinality = recoveryMarkerCardinality(users.messages, observation.marker);
    const lastOwn = users.messages.length !== 0
      && ownedPromptMatches(users.messages[users.messages.length - 1]!.text, observation.marker);
    // Diagnostic only: which user-row predicate refused, never a close input.
    const userDetail = (): string => `users=${users.messages.length}`
      + `:carriers=${cardinality.matchingUserCarrierCount}`
      + `:markers=${cardinality.exactMarkerTokenCount}:last_own=${lastOwn}`;
    if (row === 'not_sent') {
      if ((users.messages.length !== 0 && !existingConversationRoute)
        || cardinality.exactMarkerTokenCount !== 0) {
        busyDetail = userDetail();
        return 'foreign_user_message';
      }
    } else if (row === 'author_effect') {
      // No committed reply to compare: the exact owned prompt must be the last
      // user row, so no other writer has taken this conversation.
      if (cardinality.matchingUserCarrierCount !== 1 || cardinality.exactMarkerTokenCount !== 1
        || users.messages.length === 0 || !lastOwn) {
        busyDetail = userDetail();
        return 'foreign_user_message';
      }
    } else if (users.messages.length === 0 && pin.created && !existingConversationRoute) {
      // Issue #2721: ChatGPT never rendered the owned user row on this created
      // fresh page; its only content must be the committed reply.
      if (!observation.primary || !await currentUnrenderedOwnAssistantMatchesCommitted(
        outcome.page, observation.marker, observation.primary.target, Date.now() + budget(),
      )) return 'foreign_assistant_turn';
    } else {
      if (cardinality.matchingUserCarrierCount !== 1 || cardinality.exactMarkerTokenCount !== 1
        || users.messages.length === 0 || !lastOwn) {
        busyDetail = userDetail();
        return 'foreign_user_message';
      }
      // Last user marker and idle controls are insufficient after a completed
      // foreign regeneration. The current only assistant must still be the
      // independently committed own response, checked on every close pass.
      if (!observation.primary || !await currentHarvestedAssistantMatchesCommitted(
        outcome.page, observation.marker, observation.primary.target, Date.now() + budget(),
      )) return 'foreign_assistant_turn';
    }
    const beforeUrl = currentUrl();
    const draft = await readRetirementComposer(
      outcome.page, input.verifiedPredecessor ? undefined : outcome.ownedTypedPayload, deadline,
    );
    if (draft !== 'empty' && draft !== 'own') return draft;
    if (draft === 'own') {
      // A detached/reconnected owner never has the original literal. Only this
      // live invocation can clear its exact original bytes in one modifying DOM
      // evaluation with an unchanged route and unique editor.
      if (!outcome.ownedTypedPayload || !beforeUrl
        || !await conditionalClearOwnedComposerDraft(
          outcome.page, outcome.ownedTypedPayload, deadline, beforeUrl,
        )) return 'composer_unknown';
      if (await readRetirementComposer(outcome.page, undefined, deadline) !== 'empty') {
        return 'composer_unknown';
      }
    }
    if (!eligibleRoute() || currentUrl() !== beforeUrl) return 'route_changed';
    return null;
  };

  const refuseIdle = (cause: string): GuardedRetirementResult => ({
    ...refuse(cause),
    ...(RETIREMENT_SETTLE_CAUSES.has(cause) ? { settling: true as const } : {}),
    ...((cause === 'generation_in_progress' || cause === 'foreign_user_message') && busyDetail
      ? { detail: busyDetail } : {}),
  });
  // No real close may proceed on a missing other Page, an unreadable composer,
  // an unsettled turn, a visible Stop or an unknown CDP census.
  for (let i = 0; i < 2; i++) {
    const c = await census();
    if (c) return refuse(c);
    const idle = await readableAndIdle();
    if (idle) return refuseIdle(idle);
  }
  const last = await census();
  if (last) return refuse(last);
  // The last CDP census is an await: re-read current draft, Stop, stream and
  // exact route at the physical-close boundary, not only before the census.
  const finalIdle = await readableAndIdle();
  if (finalIdle) return refuseIdle(finalIdle);
  if (!eligibleRoute() || Date.now() >= deadline) return refuse('route_changed');
  // Another invocation may bind this existing tab while this pass settles;
  // re-prove at the physical-close boundary that every peer record is terminal.
  if (input.adoptedPackTarget && !packCreatedTerminalTarget({
    profileKey: outcome.result.configured_profile_key, targetId: pin.id,
    cdpSha256: pin.cdp_sha256, currentInvocationId: outcome.result.invocation_id,
  })) return refuse('adopted_target_peer_unsettled');
  if (!targetInfo.created && !authorizeGuardedHistoricalTargetClose(outcome.browser, pin.id)) {
    return refuse('created_target_ownership_unproven');
  }
  const closed = await boundedResourceCleanup(
    () => outcome.page.close(),
    Math.min(RESOURCE_CLEANUP_BOUND_MS, Math.max(1, deadline - Date.now())),
  );
  if (closed !== 'confirmed') return refuse('target_still_present');
  try {
    const after = await listCdpPageTargets(cdp, budget());
    return after.every((target) => target.id !== pin.id)
      ? { status: 'confirmed', cause: 'confirmed' } : refuse('target_still_present');
  } catch {
    return refuse('target_census_failed');
  }
}

/** #2888: causes that only mean a paused retry ran out of the invocation budget. */
const PAUSED_RETRY_BUDGET_CAUSES: ReadonlySet<string> = new Set([
  'state_light_new_chat_send_budget_unavailable',
  'state_light_new_chat_owner_pre_dispatch_deadline_exhausted',
  'fresh_send_readiness_deadline_exhausted',
  'fresh_send_readiness_budget_exhausted',
]);

/** #2888: guarded-retirement refusals that show foreign use or must keep the tab. */
const AFFIRMATIVE_FOREIGN_USE_CAUSES: ReadonlySet<string> = new Set([
  'foreign_draft', 'route_changed', 'stop_visible', 'generation_in_progress',
  'foreign_user_message', 'foreign_assistant_turn', 'continuation_control_visible',
  'last_page_guard',
]);

/** #2888: bound for the best-effort close of an own unsent tab at final exit. */
const OWN_UNSENT_TAB_CLOSE_BUDGET_MS = 5_000;

async function finalizeTurn(outcome: TurnRunOutcome, cdp = ''): Promise<CompactTurnResult> {
  let cleanup: ResourceCleanupOutcome = outcome.createdAttachFailureCleanup ?? 'skipped';
  let journalWriteFailed = outcome.result.journal_write_failed === true;
  let retirementCleanupRequired = outcome.result.retirement_cleanup_required === true;
  const incidents = [...outcome.result.incidents];
  const pageLost = browserOrPageDefinitelyLost(outcome.page, outcome.browser);
  let observedNotSent = false;

  // Only prepared (or the pre-dispatch PR-author sending claim) proves no
  // dispatch. A dispatching record is possible delivery even with a zero
  // observed count; preserve its recovery identity.
  if (
    outcome.result.send_count === 0
    && outcome.result.invocation_id.length > 0
    && outcome.result.configured_profile_key !== 'profile-unresolved'
  ) {
    try {
      const observation = readStateLightTurnObservation(
        outcome.result.configured_profile_key,
        outcome.result.invocation_id,
      );
      if ((observation.phase === 'prepared' || observation.phase === 'sending')
        && outcome.result.send_attempted !== true) {
        transitionStateLightTurnObservation({
          profileKey: outcome.result.configured_profile_key,
          invocationId: outcome.result.invocation_id,
          phase: 'not_sent',
          reason: 'terminal_pre_send',
          sendCount: 0,
          sendWitness: 'numeric_send_count',
        });
        observedNotSent = true;
      } else if (observation.phase === 'not_sent' && outcome.result.send_attempted !== true) {
        observedNotSent = true;
      }
      if (observation.phase === 'dispatching') {
        outcome = {
          ...outcome,
          cleanupAction: 'preserve',
          result: { ...outcome.result, send_attempted: true },
        };
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      if (message === 'observation_mutation_retirement_cleanup_required') {
        retirementCleanupRequired = true;
        const cleanupIncident: BrowserIncident = {
          eventClass: 'observation_mutation_retirement_cleanup_required',
          symptom: message,
          action: 'retry_cleanup_later_no_resend',
        };
        incidents.push(cleanupIncident.eventClass);
        if (!appendIncident(cleanupIncident, outcome.result.invocation_id)) journalWriteFailed = true;
      }
      // Missing/malformed observation is itself fail-closed; do not manufacture
      // not_sent or alter the transport result solely for cleanup bookkeeping.
    }
  }

  if (outcome.result.send_count >= 1 && outcome.result.state !== 'ok') {
    const stopIncident: BrowserIncident = {
      eventClass: 'owned_generation_stop_not_attempted_authority_absent',
      symptom: `${outcome.result.state}:${outcome.result.cause}`,
      action: 'preserve_live_generation_no_stop',
    };
    incidents.push(stopIncident.eventClass);
    if (!appendIncident(stopIncident, outcome.result.invocation_id)) journalWriteFailed = true;
  }

  const cleanupAuthorityProven = Boolean(
    outcome.page
    && typeof outcome.page === 'object'
    && !cleanupAuthorityUnprovenPages.has(outcome.page),
  );
  const ownedPreSendFetch429Close = Boolean(
    observedNotSent && cleanupAuthorityProven && !pageLost
    && outcome.ownershipForfeited !== true
    && outcome.ownedPreSendFetch429Page === outcome.page
    && outcome.ownedPreSendFetch429Url
    && outcome.result.state === 'rate_limit'
    && outcome.result.cause === 'conversation_fetch_http_429'
    && outcome.result.send_count === 0 && outcome.result.send_attempted !== true
    && ownedPreSendFetch429ExactRoute(outcome.page, outcome.ownedPreSendFetch429Url!),
  );
  // A created Page is eligible for a fresh safety assessment even after a
  // possible Send or an unbound local terminal. Neither Send count nor a
  // cleanupAction flag grants destructive authority on its own.
  const pinnedOriginal = getOwnTargetInfo(outcome.browser);
  // A same-chat follow-up selects the predecessor's open tab as created:false.
  // Only that exact target, created by a now-terminal pack invocation on this
  // endpoint, may enter the guarded close; operator tabs have no such record.
  const adoptedPackTarget = Boolean(
    pinnedOriginal?.targetId && pinnedOriginal.created === false && cdp
    && !outcome.createdAttachFailureCleanup && !outcome.originalCreatedPage
    && packCreatedTerminalTarget({
      profileKey: outcome.result.configured_profile_key,
      targetId: pinnedOriginal.targetId,
      cdpSha256: createHash('sha256').update(cdp, 'utf8').digest('hex'),
      currentInvocationId: outcome.result.invocation_id,
    }),
  );
  const adoptedCleanupAuthority = adoptedPackTarget && Boolean(outcome.page)
    && typeof outcome.page === 'object' && pageCleanupAuthority(outcome.page, true);
  const positivelyCreatedOriginal = Boolean(
    pinnedOriginal?.created || outcome.createdAttachFailureCleanup || outcome.originalCreatedPage
    || adoptedPackTarget,
  );
  // A recovery successor may share the original's URL but has a different
  // Page handle/target. Never close it using the first target's provenance.
  const outcomePageIsOriginal = !outcome.originalCreatedPage
    || outcome.page === outcome.originalCreatedPage;
  // An in-flight post-Send Target crashed response is not a current idle
  // Page witness, even when Playwright still reports isClosed() === false.
  // The held, failed Page cannot be closed under stale creation authority.
  // A positively lost target may still use the independent exact-ID reattach
  // path below, which rechecks current owner, route and generation evidence.
  let pageAction: PageCleanupAction = (cleanupAuthorityProven || adoptedCleanupAuthority) && !pageLost
    && outcome.result.cause !== 'post_send_target_crashed'
    // #2718: an author effect never Stops a possibly streaming original Page.
    // #2780: only its bounded settle window admits the guarded close below.
    && (outcome.result.cause !== 'author_effect_pr_head_changed'
      || outcome.authorEffectSettleUntilMs !== undefined)
    && outcome.ownershipForfeited !== true && positivelyCreatedOriginal
    && outcomePageIsOriginal ? 'close' : 'skip';
  let affirmativeForeignUse = false;
  if (pageAction === 'close' && outcome.result.send_count === 0
    && outcome.result.send_attempted !== true && outcome.ownedFreshProjectUrl) {
    const stillOwnedBlankSurface = (): boolean => {
      try {
        return cleanupAuthorityProven && !browserOrPageDefinitelyLost(outcome.page, outcome.browser)
          && isBlankProjectSurfaceUrl(String(outcome.page.url()), outcome.ownedFreshProjectUrl!);
      } catch { return false; }
    };
    // Do not trim, normalize, or clear at this provisional read: a different
    // writer may edit between awaits. The physical close guard must re-read
    // every predicate and perform exact-own compare+clear if needed.
    const selected = observedNotSent && stillOwnedBlankSurface();
    const stop = selected ? await readFreshStopVisible(
      outcome.page, Date.now() + MAX_LOCAL_READ_WAIT_MS,
    ) : null;
    const draft = selected && stop === false ? await readRetirementComposer(
      outcome.page, outcome.ownedTypedPayload, Date.now() + MAX_LOCAL_READ_WAIT_MS,
    ) : 'composer_unknown';
    const safe = selected && stop === false
      && (draft === 'empty' || draft === 'own') && stillOwnedBlankSurface();
    if (!safe) {
      pageAction = 'preserve';
      const refusal = stop === null || draft === 'frozen_ownership_unproven'
        ? 'frozen_ownership_unproven' : draft === 'foreign_draft'
          ? 'foreign_draft' : 'composer_unknown';
      incidents.push('owned_composer_cleanup_unavailable', refusal);
      // #2888: a foreign draft or a Stop seen before any own Send is a positive
      // sign of foreign use; the final-exit close must keep that tab.
      if (draft === 'foreign_draft' || stop === true) affirmativeForeignUse = true;
      if (!appendIncident({
        eventClass: 'owned_composer_cleanup_unavailable',
        symptom: refusal,
        action: 'preserve_page_without_modifying_foreign_text',
      }, outcome.result.invocation_id)) journalWriteFailed = true;
    }
  }
  if (pageAction === 'close' && outcome.ownedPreSendFetch429Page
    && (!ownedPreSendFetch429Close
      || !ownedPreSendFetch429ExactRoute(outcome.page, outcome.ownedPreSendFetch429Url!))) {
    pageAction = 'preserve';
  }
  if (pageAction === 'close') {
    // The guard runs within ~50ms of harvest, while the page still settles
    // (second composer, in-progress row, partial user list). Re-run the whole
    // guard on these settled-row refusals; each pass keeps every close predicate.
    const guard = () => guardedOriginalTargetRetirement({
      outcome, cdp, ...(adoptedPackTarget ? { adoptedPackTarget: true as const } : {}),
    });
    // #2780: a still-generating author-effect Page waits through its own
    // bounded window; every other settling refusal keeps the short budget.
    const settleUntil = outcome.authorEffectSettleUntilMs;
    let retirement = await guard();
    let quietPasses = 0;
    let busyPasses = 0;
    while (retirement.settling) {
      const busy = settleUntil !== undefined
        && (retirement.cause === 'stop_visible' || retirement.cause === 'generation_in_progress');
      if (busy ? ++busyPasses > AUTHOR_EFFECT_SETTLE_RETRIES || Date.now() >= settleUntil
        : ++quietPasses > RETIREMENT_SETTLE_RETRIES) break;
      await sleep(outcome.page, RETIREMENT_SETTLE_DELAY_MS);
      retirement = await guard();
    }
    cleanup = retirement.status === 'confirmed' ? 'confirmed' : 'unconfirmed';
    if (retirement.status !== 'confirmed' && AFFIRMATIVE_FOREIGN_USE_CAUSES.has(retirement.cause)) {
      affirmativeForeignUse = true;
    }
    if (retirement.status !== 'confirmed') {
      incidents.push(retirement.cause);
      if (!appendIncident({
        eventClass: 'owned_tab_cleanup_unconfirmed',
        symptom: retirement.cause,
        action: retirement.cause === 'frozen_ownership_unproven'
          ? 'preserve_exact_owner_gitHub_first_reconcile_inspect_on_next_real_wake_no_close_no_resend'
          : 'retain_original_reconcile_then_reinspect_without_resend',
        ...(retirement.detail ? { retirementDetail: retirement.detail } : {}),
      }, outcome.result.invocation_id)) journalWriteFailed = true;
    }
  }
  // Recovery or an attach reconnect can replace the Playwright Page while
  // the original CDP target remains. Use only its exact reattach/guard path.
  let detachedOriginalCleanupUnconfirmed = false;
  if (outcome.originalCreatedPage && !outcome.ownershipForfeited
    && outcome.result.cause !== 'author_effect_pr_head_changed'
    && (outcome.page !== outcome.originalCreatedPage || pageLost || !pinnedOriginal?.created)) {
    const detached = await retireDetachedOriginalTarget({
      profileKey: outcome.result.configured_profile_key,
      invocationId: outcome.result.invocation_id,
      cdp, deadlineMs: Date.now() + 20_000,
    });
    cleanup = detached.status === 'confirmed' ? 'confirmed' : 'unconfirmed';
    detachedOriginalCleanupUnconfirmed = detached.status !== 'confirmed';
    if (detachedOriginalCleanupUnconfirmed && outcome.result.state === 'observation_uncertain'
      && outcome.result.cause === 'post_send_absolute_deadline_elapsed') {
      incidents.push('detached_original_target_not_safely_retired');
    }
    // #2888: the exact-ID reattach guard saw foreign use (Stop, generation, a
    // different draft, foreign messages, route change): never raw-close it.
    if (detached.status !== 'confirmed' && AFFIRMATIVE_FOREIGN_USE_CAUSES.has(detached.cause ?? '')) {
      affirmativeForeignUse = true;
    }
  }
  // #2888: the turn finally ends without a Send. The tab this invocation
  // created is its own: close that exact ID best-effort, never a foreign tab.
  // Creation proves which ID was allocated, not that it is still owned now:
  // a positive foreign-use refusal keeps the tab, and a fresh browser-side
  // census of the exact ID decides at the close boundary. A close failure is
  // logged only; it never changes the turn's outcome.
  if (positivelyCreatedOriginal && cleanup !== 'confirmed' && cdp && observedNotSent
    && outcome.result.send_count === 0 && outcome.result.send_attempted !== true
    && outcome.ownershipForfeited !== true && !affirmativeForeignUse) {
    let ownTargetId: string | undefined;
    let ownInitialRoute: string | undefined;
    try {
      const owned = readStateLightTurnObservation(
        outcome.result.configured_profile_key, outcome.result.invocation_id,
      ).owned_target;
      if (owned?.created === true && owned.id) {
        ownTargetId = owned.id;
        ownInitialRoute = owned.initial_route;
      }
    } catch { /* fall back to the attach-failure creation witness */ }
    ownTargetId ??= outcome.createdAttachFailureTargetId;
    // Own route: blank, this invocation's blank project surface, or its exact
    // bound conversation. Any other readable URL is someone else's tab.
    const isOwnUnsentRoute = (url: string): boolean => {
      if (!url || url === 'about:blank') return true;
      try {
        if (outcome.ownedFreshProjectUrl && isBlankProjectSurfaceUrl(url, outcome.ownedFreshProjectUrl)) return true;
        return Boolean(ownInitialRoute) && normalizeConversationUrl(url) === ownInitialRoute;
      } catch { return false; }
    };
    // A readable Page URL off the own route is a positive refusal as well.
    const pageOnForeignRoute = ((): boolean => {
      if (!outcome.page || typeof outcome.page !== 'object' || pageLost) return false;
      try { return !isOwnUnsentRoute(String(outcome.page.url())); } catch { return false; }
    })();
    if (ownTargetId && !pageOnForeignRoute) {
      let closeFailure: string | undefined;
      try {
        const closed = await closeOwnCdpTarget(
          cdp, ownTargetId, OWN_UNSENT_TAB_CLOSE_BUDGET_MS, isOwnUnsentRoute,
        );
        if (closed === 'closed' || closed === 'absent') {
          cleanup = 'confirmed';
          detachedOriginalCleanupUnconfirmed = false;
        } else {
          closeFailure = closed === 'foreign_route' ? 'own_unsent_tab_on_foreign_route_kept'
            : closed === 'last_page' ? 'own_unsent_tab_last_page_kept' : 'own_unsent_tab_still_present';
        }
      } catch (error) {
        closeFailure = ('own_unsent_tab_close_error:'
          + (error instanceof Error ? error.message : String(error))).slice(0, 128);
      }
      if (closeFailure) incidents.push('own_unsent_tab_close_failed');
      if (closeFailure && !appendIncident({
        eventClass: 'own_unsent_tab_close_failed',
        symptom: closeFailure,
        action: 'log_only_outcome_unchanged',
      }, outcome.result.invocation_id)) journalWriteFailed = true;
    }
  }
  if (positivelyCreatedOriginal && cleanup !== 'confirmed') {
    // Never report a close from an old marker, an old Page reference or a
    // settled Playwright close promise without physical ID disappearance.
    if (cleanup === 'skipped') cleanup = 'unconfirmed';
    incidents.push('owned_tab_cleanup_unconfirmed');
    const cleanupIncident: BrowserIncident = {
      eventClass: 'owned_tab_cleanup_unconfirmed',
      symptom: 'exact_original_target_close_unconfirmed_or_refused',
      action: 'manual_exact_target_reconciliation_no_stop_no_resend',
    };
    if (!appendIncident(cleanupIncident, outcome.result.invocation_id)) journalWriteFailed = true;
  }

  // The originally created dead-local Page may now be on a disconnected
  // browser while a separate read-only recovery Page supplied the reply.
  // Re-pin its exact original CDP target rather than closing an old Page
  // reference or trusting a successful Playwright close promise.
  if (!outcome.originalCreatedPage
    && outcome.ownedDeadLocalPage && outcome.ownedDeadLocalUrl
    && outcome.ownedDeadLocalConversationUrl && outcome.ownedFreshProjectUrl
    && outcome.result.send_count === 1
    && !outcome.ownershipForfeited
    && outcome.result.conversation_id === outcome.ownedDeadLocalConversationUrl
    && outcome.page !== outcome.ownedDeadLocalPage
    && verifyStateLightFreshClaimOwnerFence(
      outcome.result.configured_profile_key,
      outcome.ownedDeadLocalConversationUrl,
      outcome.result.invocation_id,
      outcome.ownedDeadLocalTimeoutMs ?? STATE_LIGHT_MAX_TIMEOUT_MS,
    ) === 'valid') {
    const detached = await retireDetachedOriginalTarget({
      profileKey: outcome.result.configured_profile_key,
      invocationId: outcome.result.invocation_id,
      cdp, deadlineMs: Date.now() + 20_000,
    });
    cleanup = detached.status === 'confirmed' ? 'confirmed' : 'unconfirmed';
    if (detached.status !== 'confirmed') {
      detachedOriginalCleanupUnconfirmed = true;
      if (outcome.result.state === 'observation_uncertain'
        && outcome.result.cause === 'post_send_absolute_deadline_elapsed') {
        incidents.push('detached_original_target_not_safely_retired');
      }
      incidents.push('owned_tab_cleanup_unconfirmed');
      if (!appendIncident({
        eventClass: 'owned_tab_cleanup_unconfirmed',
        symptom: 'detached_original_target_not_safely_retired',
        action: 'manual_exact_target_reconciliation_no_stop_no_resend',
      }, outcome.result.invocation_id)) journalWriteFailed = true;
    }
  }

  if (outcome.profileKey && outcome.ownedConversationUrl && !outcome.ownershipForfeited) {
    releaseStateLightFreshConversationClaim(
      outcome.profileKey,
      outcome.ownedConversationUrl,
      outcome.result.invocation_id,
    );
  }
  const observedTarget = (() => {
    try {
      return readStateLightTurnObservation(
        outcome.result.configured_profile_key, outcome.result.invocation_id,
      );
    } catch { return undefined; }
  })();
  const cooldown = readStateLightAccountCooldown(outcome.result.configured_profile_key);
  await releaseCdpBrowser(outcome.browser);
  return {
    ...outcome.result,
    ...(observedTarget?.owned_target
      ? { owned_target_id: observedTarget.owned_target.id,
        owned_target_created: observedTarget.owned_target.created,
        owned_prompt_marker: observedTarget.marker }
      : outcome.createdAttachFailureTargetId
        ? { owned_target_id: outcome.createdAttachFailureTargetId,
          owned_target_created: true }
        : {}),
    ...(observedTarget?.owned_marker_confirmed ? { owned_marker_confirmed: true as const } : {}),
    ...(observedTarget ? { send_witness: observedTarget.send_witness } : {}),
    ...(outcome.result.cooldown_until_ms !== undefined
      ? { cooldown_until_ms: outcome.result.cooldown_until_ms }
      : cooldown.active && cooldown.until !== undefined ? { cooldown_until_ms: cooldown.until } : {}),
    ...((positivelyCreatedOriginal || detachedOriginalCleanupUnconfirmed) && cleanup !== 'confirmed'
      ? { cleanup_status: 'cleanup_unconfirmed' as const } : {}),
    cleanup,
    incidents,
    ...(retirementCleanupRequired ? { retirement_cleanup_required: true } : {}),
    ...(journalWriteFailed ? { journal_write_failed: true } : {}),
  };
}

export interface GuardedOwnedTabRetirementRequest {
  readonly profile: string;
  readonly cdp: string;
  readonly invocationId: string;
  readonly targetId: string;
  readonly runIdentity: string;
  readonly attemptIdentity: string;
  readonly ownerTaskId: string;
}
export interface GuardedOwnedTabRetirementReport {
  readonly status: 'confirmed' | 'already_gone' | 'cleanup_unconfirmed';
  readonly cause: string;
  readonly target_id?: string;
  readonly next_action: string;
}

/**
 * Only an ACTUAL existing owner recovery/checkpoint wake invokes this narrow
 * explicit operation after its identity-bound read/GitHub-first reconciliation.
 * Inspect and manager nextAction remain observation-only. No sweep, Send, Stop,
 * Retry, new Page, timer or alternate Page-close transport is exposed.
 */
export async function runGuardedOwnedTabRetirement(
  input: GuardedOwnedTabRetirementRequest,
): Promise<GuardedOwnedTabRetirementReport> {
  const next = 'Preserve the exact pinned owner; GitHub-first/effect reconciliation and later real owner-wake identity-bound inspect only. Never close a still-frozen/unreadable original, Stop, Retry or resend.';
  const refused = (cause: string, target_id?: string): GuardedOwnedTabRetirementReport => ({
    status: 'cleanup_unconfirmed', cause, ...(target_id ? { target_id } : {}), next_action: next,
  });
  const profileKey = configuredProfileKey(input.profile, input.cdp);
  let record: ReturnType<typeof readStateLightTurnObservation>;
  try {
    record = readStateLightTurnObservation(profileKey, input.invocationId);
  } catch { return refused('observation_identity_unproven'); }
  const pin = record.owned_target;
  if (!pin?.created || pin.id !== input.targetId
    || pin.cdp_sha256 !== createHash('sha256').update(input.cdp, 'utf8').digest('hex')) {
    return refused('created_target_ownership_unproven', pin?.id);
  }
  let terminal: import('../flow-manager-long-running-child.ts').TerminalEnvelope | null;
  try {
    const { readInvocationReceiptLocator, readTerminalEnvelope } =
      await import('../flow-manager-long-running-child.ts');
    const bound = readInvocationReceiptLocator({
      invocationId: input.invocationId, runIdentity: input.runIdentity,
      attemptIdentity: input.attemptIdentity, ownerTaskId: input.ownerTaskId,
    });
    terminal = readTerminalEnvelope(bound.locator.terminal_envelope_path, {
      runIdentity: input.runIdentity, attemptIdentity: input.attemptIdentity,
    });
    if (!terminal || terminal.observed_invocation_id !== input.invocationId
      || terminal.handoff_receipt_path !== bound.locator.handoff_receipt_path
      || bound.receipt.owner_task_id !== input.ownerTaskId
      || terminal.owned_target_id !== pin.id || terminal.owned_target_created !== true
      || terminal.owned_prompt_marker !== record.marker
      || terminal.cleanup_status !== 'cleanup_unconfirmed') return refused('terminal_identity_unproven', pin.id);
    if (record.phase === 'not_sent'
      && (record.send_count !== 0 || record.transition_reason !== 'terminal_pre_send'
        || terminal.delivery !== 'not-sent' || terminal.send_count !== 0)) {
      return refused('not_sent_dispatch_unproven', pin.id);
    }
    if (record.phase === 'harvested'
      && (terminal.delivery !== 'landed' || terminal.send_count !== 1)) {
      return refused('harvested_terminal_unverified', pin.id);
    }
  } catch { return refused('terminal_identity_unproven', pin.id); }

  let browser: any;
  try {
    // The census distinguishes positively absent original ID from an
    // unreadable/failed census; an absence is not reported as Page.close.
    const census = await listCdpPageTargets(input.cdp, MAX_LOCAL_READ_WAIT_MS);
    const found = census.filter((target) => target.id === pin.id && target.type === 'page');
    if (found.length === 0) return {
      status: 'already_gone', cause: 'exact_original_id_absent', target_id: pin.id,
      next_action: 'Continue existing owner recovery; original target ID is absent, no close was issued.',
    };
    if (found.length !== 1) return refused('target_census_failed', pin.id);
    // #2888: no foreign tab is read as a probe anchor. An unreadable original
    // fails the attach or the fresh DOM read below and is never closed.
    const deadlineMs = Date.now() + 20_000;
    const attached = await attachOwnTarget(loadChromium(), {
      mode: 'own-target', cdp: input.cdp, newChat: false,
      pinnedTargetId: pin.id, deadlineMs, cleanupBudgetMs: RESOURCE_CLEANUP_BOUND_MS,
    });
    browser = attached.browser;
    const page = attached.page;
    if (!page || getOwnTargetInfo(browser)?.targetId !== pin.id) {
      return refused('created_target_ownership_unproven', pin.id);
    }
    const result = compactResult(
      'observation_uncertain', 'invocation', 'deferred_original_retirement_only',
      input.invocationId, profileKey, record.send_count ?? 0, 0,
      new StateLightNavigationCounter(), [],
    );
    const retirement = await guardedOriginalTargetRetirement({
      outcome: { page, browser, result }, cdp: input.cdp, verifiedPredecessor: true,
    });
    return retirement.status === 'confirmed'
      ? { status: 'confirmed', cause: 'confirmed', target_id: pin.id,
        next_action: 'Original exact target ID is absent by fresh post-close census; continue owner recovery.' }
      : refused(retirement.cause, pin.id);
  } catch {
    // A renderer that cannot be attached/read is never physically closed.
    return refused('frozen_ownership_unproven', pin.id);
  } finally {
    if (browser) await releaseCdpBrowser(browser, RESOURCE_CLEANUP_BOUND_MS);
  }
}

export const __testFinalizeTurn = finalizeTurn;
export const __testPreSendLastTurnCompleted = lastTurnCompleted;
export const __testBrowserOrPageDefinitelyLost = browserOrPageDefinitelyLost;
export const __testWaitForExistingGeneration = waitForExistingGeneration;
export const __testNextActions = { conversationLengthLimitNextAction, deadTurnNextAction, replyDomUnsupportedNextAction };
export const __testConversationPageSelection = {
  selectConversationPage,
  // Only a test affordance: mark an already-supplied Page as pre-existing so
  // cleanup tests can assert the no-close boundary without importing it by CDP.
  markSelectedPageUnowned(page: object): void { cleanupAuthorityUnprovenPages.add(page); },
  revokePageCleanupAuthority(page: object): void { revokeCleanupAuthority(page); },
};

export const __testComposerMutation = {
  remainingComposerMutationMs,
  readComposerReadiness,
  mutateComposerOrCause,
  hasBlockingPageOverlay,
  waitForComposer,
};

export const __testSendDelivery = {
  dispatchStateLightSendAndObserveDelivery,
  affirmativePreActionabilityTimeout,
  waitForFreshSendButton,
  readLosslessOwnedComposer,
  composerPayloadMatchesBeforeSend,
  conditionalClearOwnedComposerDraft,
  readRetirementComposer,
  observeExistingServerCheckedRecovery,
  locatorCount,
  pendingLocatorReadSettledBefore,
  freshLastSafeDispatchMs,
  waitForExtendedFreshSendButton,
};

// Issue #2718 (B1): explicit PR-author binding. Both --repo and --pr absent keep
// the unbound Issue-author/reviewer route; both present designate a PR AUTHOR.
// Occupancy is derived from the existing invocation locators, handoff receipts,
// terminal envelopes and per-invocation observation records only; repo/PR come
// from the exact live launcher (or surviving state-light child) argv.

export interface PrAuthorBinding {
  /** Lower-cased `owner/name`. */
  readonly repo: string;
  readonly pr: number;
}

const PR_AUTHOR_REPOSITORY_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/u;
/** Positive lower bound for the post-SEND same-PR head poll; `--poll-ms` may only raise it. */
export const PR_AUTHOR_HEAD_POLL_FLOOR_MS = 5_000;
export const PR_AUTHOR_OCCUPIED_NEXT_ACTION = 'retry only after that turn ends';
export const PR_AUTHOR_EFFECT_NEXT_ACTION =
  'The bound PR head changed while this author turn was in flight (author effect); no assistant reply was '
  + 'harvested. Inspect the PR state (head commit, diff, CI) on GitHub; there is no --output file to read.';
// The pack root is fixed by this module location: scripts/chatgpt-browser-turn/.
const PR_AUTHOR_PACK_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../..');
export const PR_AUTHOR_CANONICAL_LAUNCHER = join(PR_AUTHOR_PACK_ROOT, 'scripts/flow-manager-long-running-child.ts');
export const PR_AUTHOR_CANONICAL_ENTRY = join(PR_AUTHOR_PACK_ROOT, 'scripts/chatgpt-browser-turn/state-light-entry.ts');
const PR_AUTHOR_PACK_GH = join(PR_AUTHOR_PACK_ROOT, 'scripts/gh');
// Schema parsing and the durable-root rule are mirrored locally (an equality test pins them to
// the launcher's `resolveDurableArtifactRoot`) so the launcher module stays outside this
// browser-driver import graph.
const PR_AUTHOR_LOCATOR_SCHEMA = 'flow-manager-long-running-child-locator/v1';
const PR_AUTHOR_HANDOFF_SCHEMA = 'flow-manager-long-running-child-handoff/v1';
const PR_AUTHOR_TERMINAL_SCHEMA = 'flow-manager-long-running-child-terminal/v1';

/**
 * Mirror of the launcher's single durable root: `$HOME/.local/state/orchestrator-pack`,
 * independent of XDG_STATE_HOME, honoring only its existing two-part fixture gate.
 * An unavailable or nonabsolute HOME throws exactly like the launcher resolver.
 */
export function prAuthorDurableArtifactRoot(env: NodeJS.ProcessEnv = process.env): string {
  const fixtureRoot = env.OPK_FM_LONG_CHILD_TEST_TERMINAL_ROOT;
  if (env.OPK_FM_LONG_CHILD_TEST_GATE === 'fixture-root-v1'
    && typeof fixtureRoot === 'string' && isAbsolute(fixtureRoot)) return resolve(fixtureRoot);
  const home = env.HOME;
  if (typeof home !== 'string' || !home.trim() || !isAbsolute(home)) throw new Error('durable_root_home_unavailable');
  return join(resolve(home), '.local', 'state', 'orchestrator-pack');
}

function prAuthorLocatorRoot(): string {
  return join(prAuthorDurableArtifactRoot(), 'browser-gpt-receipts');
}

function readPrAuthorJson(path: string): Record<string, unknown> | undefined {
  try {
    const value = JSON.parse(readFileSync(path, 'utf8')) as unknown;
    return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
  } catch { return undefined; }
}

/** Same run/attempt record of `schema`; undefined when absent, foreign or malformed. */
function readPrAuthorRunRecord(
  path: string, schema: string, identity: { runIdentity: string; attemptIdentity: string },
): Record<string, unknown> | undefined {
  const value = readPrAuthorJson(path);
  return value?.schema === schema && value.run_identity === identity.runIdentity
    && value.attempt_identity === identity.attemptIdentity ? value : undefined;
}

/** Atomic optional pair: neither, or both valid; exactly one is a refusal. */
export function parsePrAuthorBindingPair(
  repo: string | undefined,
  pr: string | undefined,
): { readonly binding?: PrAuthorBinding; readonly error?: string } {
  if (repo === undefined && pr === undefined) return {};
  if (repo === undefined || pr === undefined) return { error: 'pr_author_binding_pair_partial' };
  if (!PR_AUTHOR_REPOSITORY_RE.test(repo) || !/^[1-9][0-9]*$/u.test(pr) || !Number.isSafeInteger(Number(pr))) {
    return { error: 'pr_author_binding_invalid' };
  }
  return { binding: { repo: repo.toLowerCase(), pr: Number(pr) } };
}

export interface PrAuthorHeadObservation {
  readonly state: string;
  readonly sha: string;
  /** `head.repo.full_name`, lower-cased. */
  readonly headRepo: string;
  readonly headRef: string;
  /** `base.repo.full_name`, lower-cased. */
  readonly baseRepo: string;
  /** `base.ref`; a retarget to another base branch is never an author effect. */
  readonly baseRef?: string;
}

export interface PrAuthorProcessReader {
  /** NUL-split `/proc/<pid>/cmdline`; undefined when dead or unreadable. */
  readonly cmdline: (pid: number) => readonly string[] | undefined;
  /** Process start as epoch ms from `/proc/<pid>/stat` starttime and `/proc/stat` btime. */
  readonly startTimeMs: (pid: number) => number | undefined;
}

/** USER_HZ: the kernel's fixed /proc clock-tick unit (100 on every Linux ABI). */
const PROC_USER_HZ = 100;

export const linuxPrAuthorProcessReader: PrAuthorProcessReader = {
  cmdline: (pid) => {
    if (!Number.isSafeInteger(pid) || pid <= 1) return undefined;
    try {
      const raw = readFileSync(`/proc/${pid}/cmdline`, 'utf8');
      if (!raw) return undefined;
      const argv = raw.split('\0');
      if (argv[argv.length - 1] === '') argv.pop();
      return argv;
    } catch { return undefined; }
  },
  startTimeMs: (pid) => {
    if (!Number.isSafeInteger(pid) || pid <= 1) return undefined;
    try {
      const stat = readFileSync(`/proc/${pid}/stat`, 'utf8');
      // comm may contain spaces/parentheses: fields resume after the last ')'.
      const fields = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
      const ticks = Number(fields[19]);
      const btime = /^btime (\d+)$/mu.exec(readFileSync('/proc/stat', 'utf8'))?.[1];
      if (!Number.isSafeInteger(ticks) || ticks < 0 || !btime) return undefined;
      return Number(btime) * 1_000 + Math.floor((ticks * 1_000) / PROC_USER_HZ);
    } catch { return undefined; }
  },
};

function argvValues(argv: readonly string[], from: number, flag: string): string[] {
  const values: string[] = [];
  for (let i = from; i < argv.length; i++) {
    if (argv[i] === flag) values.push(argv[i + 1] ?? '');
  }
  return values;
}

/** Exactly one occurrence of `flag` after `from`, with exactly this value. */
function argvExactPair(argv: readonly string[], from: number, flag: string, value: string, fold = false): boolean {
  const values = argvValues(argv, from, flag);
  return values.length === 1 && (fold ? values[0]!.toLowerCase() === value : values[0] === value);
}

function entryTurnIndex(argv: readonly string[], from = 0): number {
  for (let i = from; i < argv.length; i++) {
    if (argv[i] === PR_AUTHOR_CANONICAL_ENTRY && argv[i + 1] === 'turn') return i;
  }
  return -1;
}

function argvBindsPr(argv: readonly string[], entry: number, invocationId: string, binding: PrAuthorBinding): boolean {
  return argvExactPair(argv, entry, '--invocation-id', invocationId)
    && argvExactPair(argv, entry, '--repo', binding.repo, true)
    && argvExactPair(argv, entry, '--pr', String(binding.pr));
}

/** Launcher process start may precede the receipt's wall clock by bootstrap time only. */
const LAUNCHER_START_SKEW_AFTER_MS = 2_000;
const LAUNCHER_START_BOOTSTRAP_MAX_MS = 120_000;

/**
 * ARCH17:40 exact live launcher: canonical launcher argv carrying this
 * invocation and the explicit same --repo/--pr pair, whose normalized /proc
 * starttime is consistent with the receipt `launcher_started_at`. A dead,
 * recycled, unreadable or mismatched PID is not this launcher.
 */
export function isExactLivePrAuthorLauncher(input: {
  readonly pid: number;
  readonly invocationId: string;
  readonly launcherStartedAt: string;
  readonly binding: PrAuthorBinding;
  readonly reader?: PrAuthorProcessReader;
}): boolean {
  const reader = input.reader ?? linuxPrAuthorProcessReader;
  const argv = reader.cmdline(input.pid);
  if (!argv) return false;
  const launcher = argv.findIndex((token) => token === PR_AUTHOR_CANONICAL_LAUNCHER);
  if (launcher < 0 || argv[launcher + 1] !== 'launch') return false;
  const entry = entryTurnIndex(argv, launcher);
  if (entry < 0) return false;
  if (!argvExactPair(argv.slice(0, entry), launcher, '--invocation-id', input.invocationId)) return false;
  if (!argvBindsPr(argv, entry, input.invocationId, input.binding)) return false;
  const startedAt = Date.parse(input.launcherStartedAt);
  const processStart = reader.startTimeMs(input.pid);
  return Number.isFinite(startedAt) && processStart !== undefined
    && processStart <= startedAt + LAUNCHER_START_SKEW_AFTER_MS
    && startedAt - processStart <= LAUNCHER_START_BOOTSTRAP_MAX_MS;
}

/** A surviving detached state-light child of the same invocation and bound pair. */
export function isLivePrAuthorChild(input: {
  readonly pid: number;
  readonly invocationId: string;
  readonly binding: PrAuthorBinding;
  readonly reader?: PrAuthorProcessReader;
}): boolean {
  const argv = (input.reader ?? linuxPrAuthorProcessReader).cmdline(input.pid);
  if (!argv) return false;
  const entry = entryTurnIndex(argv);
  return entry >= 0 && argvBindsPr(argv, entry, input.invocationId, input.binding);
}

function argvTimeoutMs(argv: readonly string[] | undefined): number {
  const entry = argv ? entryTurnIndex(argv) : -1;
  const values = entry >= 0 ? argvValues(argv!, entry, '--timeout-ms') : [];
  const parsed = values.length === 1 && /^[1-9][0-9]*$/u.test(values[0]!) ? Number(values[0]) : DEFAULT_TIMEOUT_MS;
  return Math.min(parsed, STATE_LIGHT_MAX_TIMEOUT_MS);
}

function argvProfileKey(argv: readonly string[] | undefined): string | undefined {
  const entry = argv ? entryTurnIndex(argv) : -1;
  if (entry < 0) return undefined;
  const profile = argvValues(argv!, entry, '--profile');
  const cdp = argvValues(argv!, entry, '--cdp');
  if (profile.length !== 1 || cdp.length !== 1) return undefined;
  try { return configuredProfileKey(profile[0]!, cdp[0]!); } catch { return undefined; }
}

export interface PrAuthorCandidate {
  readonly invocationId: string;
  readonly launcherPid: number;
  /** Exact live launcher of this bound invocation (ARCH17:40). */
  readonly launcherLive: boolean;
  /** Launcher not live, but the same invocation's bound state-light child survives. */
  readonly orphanChildLive: boolean;
  /**
   * Neither process is attributable, but the persisted record is: its SENDING
   * claim names this binding, or the receipt's child worktree is this PR's
   * worktree (git checks a branch out in one worktree only).
   */
  readonly claimOnly?: true;
  /** Profile whose observation record holds this invocation; undefined when none is found. */
  readonly profileKey?: string;
  /**
   * Absolute release time for a candidate without a live launcher: unbounded
   * while its bound child lives, else grounded in the immutable receipt
   * `launcher_started_at`, never in the mutable `transitioned_at`.
   */
  readonly deadlineMs: number;
}

interface LocatorShape {
  readonly schema?: unknown;
  readonly invocation_id?: unknown;
  readonly handoff_receipt_path?: unknown;
  readonly terminal_envelope_path?: unknown;
  readonly run_identity?: unknown;
  readonly attempt_identity?: unknown;
}

const PR_AUTHOR_CLAIM_REASON_PREFIX = 'pr_author_send_claim:';

/** The persisted SENDING transition reason; it names the binding the claim was made for. */
export function prAuthorClaimReason(binding: PrAuthorBinding): string {
  return `${PR_AUTHOR_CLAIM_REASON_PREFIX}${binding.repo}#${binding.pr}`;
}

/** Covers the launcher-start-to-`invocationStartedAt` gap of a dead invocation. */
const PR_AUTHOR_DEADLINE_GRACE_MS = 30_000;

/**
 * Reads one invocation's existing observation record by invocation ID. The
 * record lives under the candidate's own profile, which may differ from the
 * scanning author's: try the known keys, then every profile directory of the
 * existing state store that holds this invocation's record file.
 */
function resolvePrAuthorObservation(
  invocationId: string,
  preferred: readonly (string | undefined)[],
): { readonly profileKey: string; readonly record: StateLightTurnObservationRecord } | undefined {
  const tried = new Set<string>();
  const attempt = (profileKey: string | undefined) => {
    if (!profileKey || tried.has(profileKey)) return undefined;
    tried.add(profileKey);
    try {
      return { profileKey, record: readStateLightTurnObservation(profileKey, invocationId) };
    } catch { return undefined; }
  };
  for (const key of preferred) {
    const hit = attempt(key);
    if (hit) return hit;
  }
  const store = dirname(profileStoreRoot('probe'));
  const file = basename(observationRecordPath('probe', invocationId));
  let profiles: string[];
  try { profiles = readdirSync(store); } catch { return undefined; }
  for (const profileKey of profiles.sort()) {
    if (!existsSync(join(store, profileKey, 'observations', file))) continue;
    const hit = attempt(profileKey);
    if (hit) return hit;
  }
  return undefined;
}

function realpathOrUndefined(path: string | undefined): string | undefined {
  if (!path) return undefined;
  try { return realpathSync(path); } catch { return undefined; }
}

/**
 * Same-repo+PR candidates without a terminal envelope, discovered only through
 * the existing global invocation locators and their handoff receipts. Without
 * an exact live launcher, repo/PR come from a surviving bound state-light child
 * (observation `owner_pid`), from the still-SENDING claim's own recorded
 * binding, or, after later phases overwrote that reason, from the receipt's
 * child worktree being this PR's worktree; anything else is not attributable.
 */
export function scanPrAuthorCandidates(input: {
  readonly binding: PrAuthorBinding;
  /** The scanning author's profile: the first place an orphan's record is looked up. */
  readonly profileKey: string;
  /** The bound worktree (`--cwd`), whose branch is this PR's head ref. */
  readonly worktree?: string;
  readonly reader?: PrAuthorProcessReader;
}): PrAuthorCandidate[] {
  const reader = input.reader ?? linuxPrAuthorProcessReader;
  const root = prAuthorLocatorRoot();
  const worktree = realpathOrUndefined(input.worktree);
  const ownClaim = prAuthorClaimReason(input.binding);
  let names: string[];
  try { names = readdirSync(root); } catch { return []; }
  const candidates: PrAuthorCandidate[] = [];
  for (const name of names.sort()) {
    if (!/^[a-f0-9]{64}\.json$/u.test(name)) continue;
    const locator = readPrAuthorJson(join(root, name)) as LocatorShape | undefined;
    if (!locator || locator.schema !== PR_AUTHOR_LOCATOR_SCHEMA || typeof locator.invocation_id !== 'string'
      || typeof locator.handoff_receipt_path !== 'string' || typeof locator.terminal_envelope_path !== 'string'
      || typeof locator.run_identity !== 'string' || typeof locator.attempt_identity !== 'string') continue;
    const invocationId = locator.invocation_id;
    const identity = { runIdentity: locator.run_identity, attemptIdentity: locator.attempt_identity };
    const receipt = readPrAuthorRunRecord(locator.handoff_receipt_path, PR_AUTHOR_HANDOFF_SCHEMA, identity);
    const launcherPid = receipt?.launcher_pid;
    if (!receipt || receipt.invocation_id !== invocationId || typeof launcherPid !== 'number'
      || !Number.isSafeInteger(launcherPid) || launcherPid <= 1
      || typeof receipt.launcher_started_at !== 'string') continue;
    // A terminal envelope ends every claim of this invocation.
    if (readPrAuthorRunRecord(locator.terminal_envelope_path, PR_AUTHOR_TERMINAL_SCHEMA, identity)) continue;
    const launcherStartedAt = Date.parse(receipt.launcher_started_at);
    if (isExactLivePrAuthorLauncher({
      pid: launcherPid, invocationId, launcherStartedAt: receipt.launcher_started_at,
      binding: input.binding, reader,
    })) {
      const argvKey = argvProfileKey(reader.cmdline(launcherPid));
      const resolved = resolvePrAuthorObservation(invocationId, [argvKey, input.profileKey]);
      candidates.push({
        invocationId, launcherPid, launcherLive: true, orphanChildLive: false,
        ...(resolved ? { profileKey: resolved.profileKey } : argvKey ? { profileKey: argvKey } : {}),
        deadlineMs: Number.POSITIVE_INFINITY,
      });
      continue;
    }
    const resolved = resolvePrAuthorObservation(invocationId, [input.profileKey]);
    if (!resolved) continue; // nothing persisted: no claim was ever made
    const ownerPid = resolved.record.owner_pid;
    if (ownerPid !== undefined && isLivePrAuthorChild({ pid: ownerPid, invocationId, binding: input.binding, reader })) {
      // Its real deadline counts from an in-process start no record carries,
      // and only this live child can still SEND: hold while it lives.
      candidates.push({
        invocationId, launcherPid, launcherLive: false, orphanChildLive: true, profileKey: resolved.profileKey,
        deadlineMs: Number.POSITIVE_INFINITY,
      });
      continue;
    }
    const reason = resolved.record.transition_reason;
    const childCwd = typeof receipt.child_cwd === 'string' ? receipt.child_cwd : undefined;
    const attributable = reason === ownClaim
      || (!reason.startsWith(PR_AUTHOR_CLAIM_REASON_PREFIX) && worktree !== undefined && childCwd === worktree);
    // Both processes are gone, so the turn's own --timeout-ms is unknowable:
    // hold to the largest admissible turn timeout from the immutable launcher
    // start (a bounded, deliberately conservative overhold).
    if (attributable) {
      candidates.push({
        invocationId, launcherPid, launcherLive: false, orphanChildLive: false, claimOnly: true,
        profileKey: resolved.profileKey,
        deadlineMs: Number.isFinite(launcherStartedAt)
          ? launcherStartedAt + STATE_LIGHT_MAX_TIMEOUT_MS + PR_AUTHOR_DEADLINE_GRACE_MS
          : Number.POSITIVE_INFINITY,
      });
    }
  }
  return candidates;
}

export type PrAuthorHolding =
  | { readonly holding: false }
  | { readonly holding: true; readonly invocationId: string; readonly phase: string };

/** Phases at or after the pre-SEND claim (the claim phase itself and every post-claim phase). */
const PR_AUTHOR_CLAIMED_PHASES: ReadonlySet<string> = new Set([
  'sending', 'dispatching', 'sent_unbound', 'sent_unharvested', 'harvested',
]);

/**
 * Whether one candidate holds the same-PR SENDING claim (final scan). The
 * observation record is read by the candidate's invocation ID only.
 * - exact live launcher: missing/unreadable record HOLDS; `prepared` has not
 *   claimed; every later phase (including a refuser's `not_sent`) holds until
 *   its terminal envelope.
 * - launcher dead/mismatched (bound child alive, or a record attributable to
 *   this PR): a claimed phase HOLDS until the candidate's original deadline.
 */
export function prAuthorCandidateHolding(candidate: PrAuthorCandidate, nowMs = Date.now()): PrAuthorHolding {
  let phase: string;
  let record: StateLightTurnObservationRecord;
  try {
    if (!candidate.profileKey) throw new Error('observation_profile_unresolved');
    record = readStateLightTurnObservation(candidate.profileKey, candidate.invocationId);
    phase = record.phase;
  } catch {
    return candidate.launcherLive
      ? { holding: true, invocationId: candidate.invocationId, phase: 'observation_unreadable' }
      : { holding: false };
  }
  if (candidate.launcherLive) {
    return phase === 'prepared' ? { holding: false } : { holding: true, invocationId: candidate.invocationId, phase };
  }
  if (!(candidate.orphanChildLive || candidate.claimOnly) || !PR_AUTHOR_CLAIMED_PHASES.has(phase)) {
    return { holding: false };
  }
  // AC5: a dead producer's `harvested` claim with its committed primary verified can no
  // longer SEND and has no delivery ambiguity; release only that holding. Records and
  // receipts stay, and dispatching/sent_*/sending claims keep blocking. The next Send
  // re-proves page idleness through its own existing checks.
  if (phase === 'harvested' && candidate.claimOnly === true
    && !candidate.launcherLive && !candidate.orphanChildLive && record.primary) {
    try {
      if (readVerifiedStateLightHarvestedPrimary({
        profileKey: candidate.profileKey!, invocationId: candidate.invocationId,
        marker: record.marker, target: record.primary.target,
      })) return { holding: false };
    } catch { /* unverifiable primary keeps the claim held */ }
  }
  return nowMs < candidate.deadlineMs ? { holding: true, invocationId: candidate.invocationId, phase } : { holding: false };
}

/** First OTHER candidate holding the same-PR claim, if any. */
export function findOtherPrAuthorHolder(input: {
  readonly binding: PrAuthorBinding;
  readonly profileKey: string;
  readonly worktree?: string;
  readonly ownInvocationId: string;
  readonly reader?: PrAuthorProcessReader;
  readonly nowMs?: number;
}): Extract<PrAuthorHolding, { holding: true }> | undefined {
  for (const candidate of scanPrAuthorCandidates(input)) {
    if (candidate.invocationId === input.ownInvocationId) continue;
    const holding = prAuthorCandidateHolding(candidate, input.nowMs);
    if (holding.holding) return holding;
  }
  return undefined;
}

/**
 * Cheap zero-tab prelaunch fast path: any exact live same-PR launcher, or an
 * orphan still holding its claim, occupies the PR. Not the decisive check.
 */
export function prelaunchPrAuthorOccupant(input: {
  readonly binding: PrAuthorBinding;
  readonly profileKey: string;
  readonly worktree?: string;
  readonly reader?: PrAuthorProcessReader;
  readonly nowMs?: number;
}): string | undefined {
  for (const candidate of scanPrAuthorCandidates(input)) {
    if (candidate.launcherLive || prAuthorCandidateHolding(candidate, input.nowMs).holding) {
      return candidate.invocationId;
    }
  }
  return undefined;
}

export type PrAuthorHeadReader = (binding: PrAuthorBinding) => Promise<PrAuthorHeadObservation | undefined>;

/** Authenticated pack `scripts/gh` REST read; undefined when unreadable. */
export const readPrAuthorHeadViaPackGh: PrAuthorHeadReader = async (binding) => {
  const result = await runProcess({
    command: PR_AUTHOR_PACK_GH,
    args: ['api', `repos/${binding.repo}/pulls/${binding.pr}`],
    cwd: PR_AUTHOR_PACK_ROOT,
    inheritParentEnv: true,
    allowEmptyStdout: false,
    timeoutMs: 30_000,
  });
  if (!result.ok) return undefined;
  try {
    const body = JSON.parse(result.stdout) as {
      state?: unknown; head?: { sha?: unknown; ref?: unknown; repo?: { full_name?: unknown } | null };
      base?: { ref?: unknown; repo?: { full_name?: unknown } | null };
    };
    const sha = body.head?.sha;
    const headRef = body.head?.ref;
    const headRepo = body.head?.repo?.full_name;
    const baseRepo = body.base?.repo?.full_name;
    const baseRef = body.base?.ref;
    if (typeof body.state !== 'string' || typeof sha !== 'string' || !/^[0-9a-f]{40}$/u.test(sha)
      || typeof headRef !== 'string' || typeof headRepo !== 'string' || typeof baseRepo !== 'string'
      || typeof baseRef !== 'string') {
      return undefined;
    }
    return {
      state: body.state, sha, headRef,
      headRepo: headRepo.toLowerCase(), baseRepo: baseRepo.toLowerCase(), baseRef,
    };
  } catch { return undefined; }
};

export type IssueBodyDigestReader = (repo: string, issue: number) => Promise<string | undefined>;

/** Structured exact Issue tuple: upper-cased REST state (OPEN/CLOSED) and body SHA-256. */
export interface IssueTupleObservation { readonly state: string | undefined; readonly bodySha256: string }
export type IssueTupleReader = (repo: string, issue: number) => Promise<IssueTupleObservation | undefined>;

/** Authenticated pack `scripts/gh` REST read of the exact Issue state and body digest; undefined when unreadable. */
export const readIssueTupleViaPackGh: IssueTupleReader = async (repo, issue) => {
  const result = await runProcess({
    command: PR_AUTHOR_PACK_GH,
    args: ['api', `repos/${repo}/issues/${issue}`],
    cwd: PR_AUTHOR_PACK_ROOT,
    inheritParentEnv: true,
    allowEmptyStdout: false,
    timeoutMs: 30_000,
  });
  if (!result.ok) return undefined;
  try {
    const body = JSON.parse(result.stdout) as { number?: unknown; body?: unknown; pull_request?: unknown; state?: unknown };
    if (body.number !== issue || body.pull_request !== undefined || typeof body.state !== 'string') return undefined;
    if (body.body !== null && typeof body.body !== 'string') return undefined;
    return {
      state: body.state.toUpperCase(),
      bodySha256: createHash('sha256').update(typeof body.body === 'string' ? body.body : '', 'utf8').digest('hex'),
    };
  } catch { return undefined; }
};

/** Authenticated pack `scripts/gh` REST read of the exact Issue body; SHA-256, undefined when unreadable. */
export const readIssueBodySha256ViaPackGh: IssueBodyDigestReader = async (repo, issue) => {
  const result = await runProcess({
    command: PR_AUTHOR_PACK_GH,
    args: ['api', `repos/${repo}/issues/${issue}`],
    cwd: PR_AUTHOR_PACK_ROOT,
    inheritParentEnv: true,
    allowEmptyStdout: false,
    timeoutMs: 30_000,
  });
  if (!result.ok) return undefined;
  try {
    const body = JSON.parse(result.stdout) as { number?: unknown; body?: unknown; pull_request?: unknown };
    if (body.number !== issue || body.pull_request !== undefined) return undefined;
    if (body.body !== null && typeof body.body !== 'string') return undefined;
    return createHash('sha256').update(typeof body.body === 'string' ? body.body : '', 'utf8').digest('hex');
  } catch { return undefined; }
};

export interface BoundIssueSelector { readonly repo: string; readonly issue: number }

/** `--bound-issue owner/repo#number`, the upstream Task/Dispatch-bound managed Issue target. */
export function parseBoundIssueSelector(value: string | undefined): BoundIssueSelector | undefined {
  if (value === undefined) return undefined;
  const match = /^([A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+)#([1-9][0-9]{0,9})$/u.exec(value.trim());
  if (!match) throw new Error('input_invalid:bound_issue_selector_invalid');
  return { repo: match[1]!.toLowerCase(), issue: Number(match[2]) };
}

const GITHUB_EFFECT_BASELINE_SCHEMA_ID = 'opk-github-effect-baseline/v1';

/**
 * Atomically add the optional additive `github_effect_baseline` to this invocation's original
 * handoff receipt (path passed by its own launcher). Immutable identity fields are retained; a
 * failure only leaves the effect unverified, never an admission refusal.
 */
export function writeGithubEffectBaselineToReceipt(input: {
  readonly receiptPath: string | undefined;
  readonly invocationId: string;
  readonly target: { readonly repo: string; readonly kind: 'issue' | 'pr'; readonly number: number;
    readonly bodySha256?: string; readonly headSha?: string; readonly state?: string;
    readonly baseRepository?: string; readonly baseRef?: string;
    readonly headRepository?: string; readonly headRef?: string };
}): boolean {
  const receiptPath = input.receiptPath;
  if (!receiptPath || !isAbsolute(receiptPath)) return false;
  let stage: string | undefined;
  try {
    const current = JSON.parse(readFileSync(receiptPath, 'utf8')) as Record<string, unknown>;
    if (current.schema !== PR_AUTHOR_HANDOFF_SCHEMA || current.invocation_id !== input.invocationId
      || typeof current.run_identity !== 'string' || typeof current.attempt_identity !== 'string'
      || current.github_effect_baseline !== undefined) return false;
    const baseline = {
      schema: GITHUB_EFFECT_BASELINE_SCHEMA_ID,
      invocation_id: input.invocationId,
      run_identity: current.run_identity,
      attempt_identity: current.attempt_identity,
      repo: input.target.repo,
      kind: input.target.kind,
      number: input.target.number,
      ...(input.target.kind === 'issue' ? { body_sha256: input.target.bodySha256 } : { head_sha: input.target.headSha }),
      // Structured pre-SEND tuple (#2772): OPEN state plus exact base/head repository/ref.
      ...(input.target.state !== undefined ? { state: input.target.state } : {}),
      ...(input.target.kind === 'pr' ? {
        ...(input.target.baseRepository !== undefined ? { base_repository: input.target.baseRepository } : {}),
        ...(input.target.baseRef !== undefined ? { base_ref: input.target.baseRef } : {}),
        ...(input.target.headRepository !== undefined ? { head_repository: input.target.headRepository } : {}),
        ...(input.target.headRef !== undefined ? { head_ref: input.target.headRef } : {}),
      } : {}),
      captured_at: new Date().toISOString(),
    };
    stage = join(dirname(receiptPath), `.${basename(receiptPath)}.baseline-${process.pid}-${Date.now()}.tmp`);
    const handle = openSync(stage, fsConstants.O_CREAT | fsConstants.O_EXCL | fsConstants.O_WRONLY, 0o600);
    try {
      writeSync(handle, `${JSON.stringify({ ...current, github_effect_baseline: baseline })}\n`);
      fsyncSync(handle);
    } finally {
      closeSync(handle);
    }
    renameSync(stage, receiptPath);
    stage = undefined;
    return true;
  } catch {
    return false;
  } finally {
    if (stage) try { unlinkSync(stage); } catch { /* best effort */ }
  }
}

/** Current branch of a worktree (`git symbolic-ref`); undefined when detached/unreadable. */
export async function readWorktreeBranch(cwd: string): Promise<string | undefined> {
  const result = await runProcess({
    command: 'git', args: ['-C', cwd, 'symbolic-ref', '--quiet', '--short', 'HEAD'],
    cwd, inheritParentEnv: true, allowEmptyStdout: false, timeoutMs: 15_000,
  });
  const branch = result.ok ? result.stdout.trim() : '';
  return branch || undefined;
}

/** OPEN bound PR whose head repository/ref is exactly the selected worktree branch. */
export function prAuthorHeadMismatch(
  head: PrAuthorHeadObservation | undefined,
  binding: PrAuthorBinding,
  worktreeBranch: string | undefined,
): string | undefined {
  if (!head) return 'pr_author_pr_unreadable';
  if (head.state !== 'open') return 'pr_author_pr_not_open';
  if (head.baseRepo !== binding.repo) return 'pr_author_pr_repository_mismatch';
  if (head.headRepo !== binding.repo) return 'pr_author_head_repository_mismatch';
  if (!worktreeBranch || head.headRef !== worktreeBranch) return 'pr_author_head_ref_mismatch';
  return undefined;
}

/**
 * In-flight AUTHOR EFFECT: the still-OPEN bound PR, with unchanged head
 * repository and ref, has a live head SHA different from the SEND SHA. Any
 * unreadable, closed, retargeted or re-referenced observation is no effect.
 */
export function prAuthorHeadEffect(
  sendHead: PrAuthorHeadObservation,
  live: PrAuthorHeadObservation | undefined,
): boolean {
  return Boolean(live)
    && live!.state === 'open'
    && live!.baseRepo === sendHead.baseRepo
    && live!.baseRef === sendHead.baseRef
    && live!.headRepo === sendHead.headRepo
    && live!.headRef === sendHead.headRef
    && live!.sha !== sendHead.sha;
}

export interface PrAuthorTurnHooks {
  readHead?: PrAuthorHeadReader;
  readBranch?: (cwd: string) => Promise<string | undefined>;
  readIssueBodySha256?: IssueBodyDigestReader;
  readIssueTuple?: IssueTupleReader;
  reader?: PrAuthorProcessReader;
  /** Deterministic barrier hooks for the bounded race fixtures. */
  beforeFinalScan?: (invocationId: string) => Promise<void> | void;
  afterFinalScan?: (invocationId: string) => Promise<void> | void;
}

const prAuthorTurnHooks: PrAuthorTurnHooks = {};

export function __setStateLightPrAuthorHooksForTest(hooks: PrAuthorTurnHooks | undefined): void {
  for (const key of Object.keys(prAuthorTurnHooks) as (keyof PrAuthorTurnHooks)[]) delete prAuthorTurnHooks[key];
  if (hooks) Object.assign(prAuthorTurnHooks, hooks);
}

// #2718 AC5/6: OS SIGTERM finalizer. Only a proven pre-dispatch phase
// (prepared, unissued sending, not_sent) or harvested with its primary
// publication may retire the exact original target, once, through the
// existing guarded reattach path.
// Every other phase preserves the Page and reports cleanup_unconfirmed. A
// repeated SIGTERM never starts a second close; an ordinary finalizer already
// running keeps its own single guarded close and is awaited within the bound.

// The running invocation's existing own-submission issuance witness: true
// issued, false witnessed as not issued, undefined no witness (never evidence).
let signalSubmissionWitness: (() => boolean | undefined) | undefined;
export function __setStateLightSignalSubmissionWitnessForTest(witness: (() => boolean | undefined) | undefined): void {
  signalSubmissionWitness = witness;
}

interface StateLightSignalFinalizer {
  signalled: boolean;
  finalizing?: Promise<unknown>;
  emitted: boolean;
  exitCode?: number;
  /** Settles only by process exit; ordinary emission waits on it once signalled. */
  done?: Promise<never>;
}

function withinBound<T>(work: Promise<T>, deadlineMs: number): Promise<T | undefined> {
  let timer: NodeJS.Timeout | undefined;
  return Promise.race([
    work.catch(() => undefined),
    new Promise<undefined>((resolveBound) => {
      timer = setTimeout(() => resolveBound(undefined), Math.max(0, deadlineMs - Date.now()));
    }),
  ]).finally(() => { if (timer) clearTimeout(timer); });
}

async function finalizeOnSigterm(args: ParsedTurnArgs, finalizer: StateLightSignalFinalizer): Promise<never> {
  const deadlineMs = Date.now() + RESOURCE_CLEANUP_BOUND_MS;
  const invocationId = stringOption(args, 'invocation-id') ?? '';
  const cdp = stringOption(args, 'cdp') ?? '';
  if (finalizer.finalizing) {
    await withinBound(finalizer.finalizing, deadlineMs);
    if (finalizer.emitted) process.exit(finalizer.exitCode ?? 0);
  }
  let profileKey = 'profile-unresolved';
  let record: StateLightTurnObservationRecord | undefined;
  try {
    profileKey = configuredProfileKey(requireOption(args, 'profile'), cdp);
    record = readStateLightTurnObservation(profileKey, invocationId);
  } catch { record = undefined; }
  // prepared never dispatched; sending spans the physical send, so it is
  // pre-dispatch only with a zero send count and a witnessed unissued submission.
  const submissionIssued = signalSubmissionWitness?.();
  const unsentSending = record?.phase === 'sending' && (record.send_count ?? 0) === 0 && submissionIssued === false;
  const preDispatch = record?.phase === 'prepared' || unsentSending;
  let safe = !finalizer.finalizing && Boolean(record?.owned_target?.created)
    && (preDispatch || record?.phase === 'not_sent'
      || (record?.phase === 'harvested' && Boolean(record.primary)));
  if (safe && preDispatch) {
    // The ordinary finalizer's own pre-Send transition, so the unchanged guarded
    // retirement reads not_sent. not_sent is terminal: the still-running turn
    // can no longer enter dispatching, so no click follows this record.
    try {
      transitionStateLightTurnObservation({
        profileKey, invocationId, phase: 'not_sent',
        reason: 'terminal_pre_send', sendCount: 0, sendWitness: 'numeric_send_count',
      });
    } catch { safe = false; }
  }
  const retirement = safe
    ? await withinBound(retireDetachedOriginalTarget({
        profileKey, invocationId, cdp, deadlineMs, settleUntilDeadline: true,
      }), deadlineMs)
    : undefined;
  const confirmed = retirement?.status === 'confirmed';
  // Diagnostic only: whether the guarded retirement ran and why it ended.
  const cleanupCause = safe ? retirement?.cause ?? (retirement ? undefined : 'retirement_bound_elapsed') : undefined;
  // A missing or unreadable record is unknown delivery, never proof of no Send.
  const unsent = record !== undefined
    && (record.phase === 'prepared' || (record.phase === 'sending' && submissionIssued !== true)
      || record.phase === 'not_sent');
  if (!finalizer.emitted) {
    finalizer.emitted = true;
    emit({
      schema: 'turn-result/v1',
      state: 'driver_error',
      scope: 'invocation',
      cause: 'terminated_by_sigterm',
      invocation_id: invocationId,
      configured_profile_key: profileKey,
      send_count: record?.send_count ?? 0,
      ...(unsent ? {} : { send_attempted: true }),
      poll_count: 0, goto_count: 0, new_chat_click_count: 0, navigation_count: 0,
      ...(record?.owned_target ? {
        owned_target_id: record.owned_target.id,
        owned_target_created: record.owned_target.created,
        owned_prompt_marker: record.marker,
      } : {}),
      cleanup: confirmed ? 'confirmed' : record?.owned_target?.created ? 'unconfirmed' : 'skipped',
      ...(record?.owned_target?.created && !confirmed ? { cleanup_status: 'cleanup_unconfirmed' } : {}),
      ...(safe ? { cleanup_attempted: true } : {}),
      ...(cleanupCause ? { cleanup_cause: cleanupCause } : {}),
      // The envelope projects next_action unchanged; repeat the diagnostic there.
      next_action: (unsent
        ? 'Terminated before any Send; the original Page is retired or preserved as reported. A retry needs a fresh invocation ID.'
        : 'Terminated after a possible Send: never resend blindly. Reconcile GitHub effects and the preserved original Page first.')
        + (safe ? ' Cleanup diagnostic: attempted, cause ' + (cleanupCause ?? 'none') + '.' : ''),
      incidents: ['terminated_by_sigterm', ...(record?.owned_target?.created && !confirmed ? ['owned_tab_cleanup_unconfirmed'] : [])],
    });
  }
  // Same exit discipline as the executable: let the result line drain first.
  await withinBound(new Promise<void>((done) => { process.stdout.write('', () => done()); }), deadlineMs + 1_000);
  process.exit(turnExitCode('driver_error'));
}

function installStateLightSigtermFinalizer(args: ParsedTurnArgs): {
  readonly finalizer: StateLightSignalFinalizer;
  readonly dispose: () => void;
} {
  const finalizer: StateLightSignalFinalizer = { signalled: false, emitted: false };
  const onSigterm = (): void => {
    if (finalizer.signalled) return; // repeated SIGTERM: the first finalizer owns the single close
    finalizer.signalled = true;
    finalizer.done = finalizeOnSigterm(args, finalizer);
  };
  process.on('SIGTERM', onSigterm);
  return { finalizer, dispose: () => { process.off('SIGTERM', onSigterm); } };
}

export type StateLightTurnDependencies = {
  readonly runTurn?: (args: ParsedTurnArgs) => Promise<TurnRunOutcome>;
  readonly recoveryHooks?: StateLightRecoveryHooks;
  readonly entryLivenessHeartbeat?: boolean;
};

// The launcher promotes every turn-result conversation_id into a recoverable
// locator. For fresh chats, the page URL is only a candidate: admission needs
// this invocation's durable exact-project conversation binding and live claim.
// Apply this to every fresh return path, including thrown errors, without
// changing existing-chat result semantics or the launcher schema.
function admitFreshResultConversationId(
  args: ParsedTurnArgs,
  outcome: TurnRunOutcome,
): TurnRunOutcome {
  if (!hasFlag(args, 'new-chat')) return outcome;
  let ownedUrl: string | undefined;
  try {
    const profileKey = outcome.result.configured_profile_key;
    const invocationId = outcome.result.invocation_id;
    const projectUrl = stringOption(args, 'project-url') ?? '';
    const record = readStateLightTurnObservation(profileKey, invocationId);
    const candidate = record.conversation_url;
    const timeoutMs = stringOption(args, 'timeout-ms')
      ? Number(stringOption(args, 'timeout-ms'))
      : DEFAULT_TIMEOUT_MS;
    if (!outcome.ownershipForfeited
      && outcome.result.send_count === 1
      && record.send_count === 1
      && (record.phase === 'sent_unharvested' || record.phase === 'harvested')
      && candidate
      && projectConversationUrlMatchesProject(candidate, projectUrl)
      && verifyStateLightFreshClaimOwnerFence(profileKey, candidate, invocationId, timeoutMs) === 'valid') {
      ownedUrl = candidate;
    }
  } catch {
    // Missing, unreadable, expired or mismatched authority is never a locator.
  }
  return {
    ...outcome,
    result: { ...outcome.result, conversation_id: ownedUrl },
  };
}

/** Select one recovery operation after the existing fresh-result ownership admission.
 * No URL observed on an unbound Page can authorize a harvest. */
function projectObservationRecovery(args: ParsedTurnArgs, outcome: TurnRunOutcome): TurnRunOutcome {
  const result = outcome.result;
  if (result.state !== 'observation_uncertain' || !isObservationRecoveryCause(result.cause)) return outcome;
  let locator: string | undefined;
  const profile = stringOption(args, 'profile');
  const cdp = stringOption(args, 'cdp');
  const output = stringOption(args, 'output');
  const invocationId = result.invocation_id;
  if (profile && cdp && output && !outcome.ownershipForfeited) {
    try {
      const original = readStateLightTurnObservation(result.configured_profile_key, invocationId);
      const candidate = hasFlag(args, 'new-chat')
        ? result.conversation_id : stringOption(args, 'chat-url');
      // Fresh result URL has already passed the exact project and owner fence.
      // Existing chat uses its original selected URL, never a current foreign URL.
      if (candidate && isSupportedChatGptConversationUrl(candidate)
        && (original.phase === 'dispatching' || original.phase === 'sent_unharvested' || original.phase === 'sent_unbound')
        && (!original.conversation_url || ownedConversationIdentityMatches(candidate, original.conversation_url))
        && !browserOrPageDefinitelyLost(outcome.page, outcome.browser)
        && readOwnedConversationIdentity(outcome.page, candidate).matched) {
        locator = normalizeConversationUrl(candidate);
      }
    } catch { /* No original observation or recoverable route: no harvest. */ }
  }
  let target: BoundGithubTarget | undefined;
  try {
    const pair = parsePrAuthorBindingPair(stringOption(args, 'repo'), stringOption(args, 'pr'));
    const bound = parseBoundIssueSelector(stringOption(args, 'bound-issue'));
    if (pair.binding && !bound) target = { kind: 'pr', repo: pair.binding.repo, number: pair.binding.pr };
    else if (!pair.error && bound && !pair.binding) target = { kind: 'issue', repo: bound.repo, number: bound.issue };
  } catch { /* Never guess the stage target. */ }
  const { conversation_id: _unprovenLocator, ...withoutLocator } = result;
  return {
    ...outcome,
    result: {
      ...withoutLocator,
      ...(locator ? { conversation_id: locator } : {}),
      next_action: locator && profile && cdp && output
        ? renderObservationHarvest(originalInvocationHarvestArgv(cdp, profile, invocationId, resolve(output)))
        : freshObservationRecoveryAction(target),
    },
  };
}

export async function runStateLightTurn(
  argv: readonly string[],
  dependencies: StateLightTurnDependencies = {},
): Promise<number> {
  let args: ParsedTurnArgs;
  try {
    args = parseTurnArgs(argv);
  } catch {
    emit({
      schema: 'turn-result/v1',
      state: 'driver_error',
      scope: 'invocation',
      cause: 'argument_invalid',
      invocation_id: randomUUID(),
      configured_profile_key: 'profile-unresolved',
      send_count: 0,
      poll_count: 0,
      goto_count: 0,
      new_chat_click_count: 0,
      navigation_count: 0,
      cleanup: 'skipped',
      incidents: [],
    });
    return 22;
  }

  let heartbeatScheduler: TurnScopedHeartbeatScheduler | undefined;
  const freshCleanup: FreshComposerCleanupContext = {};
  const signal = installStateLightSigtermFinalizer(args);
  try {
  const outcome = dependencies.runTurn
    ? await dependencies.runTurn(args)
    : await runTurn(
        args,
        dependencies.recoveryHooks,
        dependencies.entryLivenessHeartbeat === true,
        (scheduler) => { heartbeatScheduler = scheduler; },
        freshCleanup,
      );
  // A signal finalizer that started before ordinary finalization owns the
  // terminal result; never race it with a second cleanup or emission.
  if (signal.finalizer.signalled && signal.finalizer.done) return await signal.finalizer.done;
  try {
    const augmented: TurnRunOutcome = {
      ...outcome,
      // A numeric Send witness after a same-chat one-goto recovery already
      // proves a Send was attempted. Populate the existing optional v1 field
      // without changing any dispatch/retry or post-Send decision authority.
      ...(!hasFlag(args, 'new-chat') && outcome.result.goto_count === 1
        && outcome.result.send_count === 1 ? {
          result: { ...outcome.result, send_attempted: true },
        } : {}),
      ...(freshCleanup.page && outcome.page === freshCleanup.page && freshCleanup.markedPayload
        ? { ownedTypedPayload: freshCleanup.markedPayload } : {}),
      ...(freshCleanup.page
        && (outcome.page === freshCleanup.page || freshCleanup.ownedDeadLocalPage)
        && freshCleanup.projectUrl
        ? { ownedFreshProjectUrl: freshCleanup.projectUrl } : {}),
    };
    const finalizing = finalizeTurn(projectObservationRecovery(args, admitFreshResultConversationId(args, {
      ...augmented,
      ...(freshCleanup.originalCreatedPage ? { originalCreatedPage: freshCleanup.originalCreatedPage } : {}),
      ...(freshCleanup.ownedDeadLocalPage ? {
        ownedDeadLocalPage: freshCleanup.ownedDeadLocalPage,
        ownedDeadLocalUrl: freshCleanup.ownedDeadLocalUrl,
        ownedDeadLocalConversationUrl: freshCleanup.ownedDeadLocalConversationUrl,
        ownedDeadLocalTimeoutMs: freshCleanup.ownedDeadLocalTimeoutMs,
      } : {}),
    })), stringOption(args, 'cdp') ?? '');
    signal.finalizer.finalizing = finalizing;
    const result = await finalizing;
    if (signal.finalizer.emitted) return await signal.finalizer.done!;
    // Keep liveness continuous through every pre-emission cleanup await, then
    // stop the scheduler at the terminal publication boundary so no heartbeat
    // can follow turn-result/v1 or keep the subprocess alive.
    heartbeatScheduler?.dispose();
    signal.finalizer.emitted = true;
    signal.finalizer.exitCode = turnExitCode(result.state);
    emit(result);
    return turnExitCode(result.state);
  } finally {
    heartbeatScheduler?.dispose();
  }
  } finally {
    signal.dispose();
  }
}
