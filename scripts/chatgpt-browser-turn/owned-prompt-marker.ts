import { randomBytes } from 'node:crypto';

const MARKER_PREFIX = 'OPKTURNV1';
const MARKER_HEX_LENGTH = 32;
const MARKER_PATTERN = new RegExp(`^${MARKER_PREFIX}[0-9a-f]{${MARKER_HEX_LENGTH}}$`);
const END_LINE_PREFIX = 'OPKTURNEND';

type RandomSource = (size: number) => Uint8Array;

let latestGeneratedOwnedPromptMarker: string | undefined;

function isConsumablePrefixScalar(scalar: string): boolean {
  return /^\p{White_Space}$/u.test(scalar) || scalar === '\uFEFF' || scalar === '\u200B';
}

/**
 * Generate one invocation-local marker from one cryptographically strong source call.
 */
export function generateOwnedPromptMarker(source: RandomSource = randomBytes): string {
  const bytes = source(16);
  if (bytes.length !== 16) throw new Error('owned_prompt_marker_source_invalid');
  const marker = `${MARKER_PREFIX}${Buffer.from(bytes).toString('hex')}`;
  if (!MARKER_PATTERN.test(marker)) throw new Error('owned_prompt_marker_invalid');
  latestGeneratedOwnedPromptMarker = marker;
  return marker;
}

/**
 * Process-local exact marker for the active state-light dispatch path. Ordinary
 * state-light entrypoints execute one turn per process; session mode refreshes
 * this value before each sequential payload.
 */
export function currentOwnedPromptMarker(): string | undefined {
  return latestGeneratedOwnedPromptMarker;
}

export function wrapOwnedPromptPayload(marker: string, originalPayload: string): string {
  if (!MARKER_PATTERN.test(marker)) throw new Error('owned_prompt_marker_invalid');
  return `${marker}\n\n${originalPayload}\n\n${ownedPromptEndInstruction(marker)}`;
}

/** The pack-owned last line a complete reply ends with: same hex as the start marker. */
export function ownedPromptEndLine(marker: string): string {
  if (!MARKER_PATTERN.test(marker)) throw new Error('owned_prompt_marker_invalid');
  return `${END_LINE_PREFIX}${marker.slice(MARKER_PREFIX.length)}`;
}

function ownedPromptEndInstruction(marker: string): string {
  return `End your reply with a last line that contains exactly ${ownedPromptEndLine(marker)} and nothing else.`;
}

/** True when the prompt text carries the end-line instruction (false for prompts sent before it existed). */
export function promptCarriesEndLine(promptText: string, marker: string): boolean {
  return promptText.includes(ownedPromptEndLine(marker));
}

export type OwnedReplyEnd =
  | { readonly complete: true; readonly text: string }
  | { readonly complete: false; readonly text: string };

/**
 * A reply is complete only when its last non-empty line is exactly the end line.
 * The end line is removed from the returned text; an incomplete reply keeps its text.
 */
export function classifyOwnedReplyEnd(reply: string, marker: string): OwnedReplyEnd {
  const endLine = ownedPromptEndLine(marker);
  const lines = reply.split('\n');
  let last = lines.length - 1;
  while (last >= 0 && lines[last]!.trim() === '') last -= 1;
  if (last < 0 || lines[last]!.trim() !== endLine) return { complete: false, text: reply };
  let keep = last;
  while (keep > 0 && lines[keep - 1]!.trim() === '') keep -= 1;
  return { complete: true, text: lines.slice(0, keep).join('\n') };
}

/**
 * Next step for an incomplete reply: one same-chat continuation turn, never a fresh chat or resend.
 * The continuation is a new owned turn whose wrapper appends its own end line, so this text names none.
 */
export function replyIncompleteNextAction(): string {
  return 'reply_incomplete: the reply reached the page without its end line. Send ONE continuation turn in the same chat '
    + '(--chat-url <conversation_locator>) asking GPT to continue from its last complete line; '
    + 'the continuation turn adds its own end-line instruction, so name no end line in the request. '
    + 'Do not open a fresh chat and do not resend the original prompt.';
}

/**
 * Extract only the first token after the closed consumable-prefix scan.
 */
export function extractOwnedPromptMarkerToken(rawInnerText: string): string {
  const scalars = [...rawInnerText];
  let index = 0;
  while (index < scalars.length && isConsumablePrefixScalar(scalars[index]!)) index += 1;
  const start = index;
  while (index < scalars.length && !isConsumablePrefixScalar(scalars[index]!)) index += 1;
  return scalars.slice(start, index).join('');
}

export function ownedPromptMarkerMatches(rawInnerText: string, expectedMarker: string): boolean {
  return extractOwnedPromptMarkerToken(rawInnerText) === expectedMarker;
}

export function isOwnedPromptMarker(value: string): boolean {
  return MARKER_PATTERN.test(value);
}
