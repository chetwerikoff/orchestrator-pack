import { describe, expect, it } from 'vitest';
import {
  classifyOwnedReplyEnd,
  ownedPromptEndLine,
  promptCarriesEndLine,
  replyIncompleteNextAction,
  wrapOwnedPromptPayload,
} from './owned-prompt-marker.ts';

const MARKER = `OPKTURNV1${'ab'.repeat(16)}`;
const END = `OPKTURNEND${'ab'.repeat(16)}`;

describe('#2907 owned prompt end line', () => {
  it('derives the end line from the same hex as the start marker', () => {
    expect(ownedPromptEndLine(MARKER)).toBe(END);
    expect(() => ownedPromptEndLine('OPKTURNV1zz')).toThrow('owned_prompt_marker_invalid');
  });

  it('AC1: keeps the start marker head and the payload, and appends the end-line instruction', () => {
    const wrapped = wrapOwnedPromptPayload(MARKER, 'PAYLOAD');
    expect(wrapped.startsWith(`${MARKER}\n\nPAYLOAD\n\n`)).toBe(true);
    expect(wrapped.endsWith(`last line that contains exactly ${END} and nothing else.`)).toBe(true);
    expect(promptCarriesEndLine(wrapped, MARKER)).toBe(true);
  });

  it('a prompt sent before the end line existed does not carry it', () => {
    expect(promptCarriesEndLine(`${MARKER}\n\nold prompt`, MARKER)).toBe(false);
  });

  it('AC2: a reply whose last non-empty line is the end line is complete and loses that line', () => {
    expect(classifyOwnedReplyEnd(`answer\n\n${END}`, MARKER)).toEqual({ complete: true, text: 'answer' });
    expect(classifyOwnedReplyEnd(`answer\n${END}\n\n  \n`, MARKER)).toEqual({ complete: true, text: 'answer' });
    expect(classifyOwnedReplyEnd(`  ${END}  `, MARKER)).toEqual({ complete: true, text: '' });
  });

  it('AC2: a reply cut short is incomplete and keeps its partial text unchanged', () => {
    const partial = '```python\ndef f():\n    retur';
    expect(classifyOwnedReplyEnd(partial, MARKER)).toEqual({ complete: false, text: partial });
    expect(classifyOwnedReplyEnd('', MARKER)).toEqual({ complete: false, text: '' });
  });

  it('AC4: a quoted end line mid-reply does not complete it, and quoting plus ending with it does', () => {
    const middleOnly = `say ${END} at the end\nmore text`;
    expect(classifyOwnedReplyEnd(middleOnly, MARKER)).toEqual({ complete: false, text: middleOnly });
    expect(classifyOwnedReplyEnd(`${END}\nmore text`, MARKER).complete).toBe(false);
    expect(classifyOwnedReplyEnd(`say ${END} at the end\n${END}`, MARKER))
      .toEqual({ complete: true, text: `say ${END} at the end` });
  });

  it('a line that only starts with the end line is not the end line', () => {
    expect(classifyOwnedReplyEnd(`text\n${END}x`, MARKER).complete).toBe(false);
    expect(classifyOwnedReplyEnd(`text\nx${END}`, MARKER).complete).toBe(false);
  });

  it('AC3: the next action names one same-chat continuation and forbids a fresh chat or resend', () => {
    const action = replyIncompleteNextAction();
    expect(action).toMatch(/ONE continuation turn in the same chat/u);
    expect(action).toMatch(/continue from its last complete line/u);
    expect(action).not.toContain('OPKTURNEND');
    expect(action).toMatch(/Do not open a fresh chat and do not resend the original prompt/u);
  });

  it('the continuation is judged only against its own end line: the advice names none, the new wrapper supplies it', () => {
    const MARKER_B = `OPKTURNV1${'cd'.repeat(16)}`;
    const END_B = `OPKTURNEND${'cd'.repeat(16)}`;
    const action = replyIncompleteNextAction();
    const continuation = wrapOwnedPromptPayload(MARKER_B, 'continue from your last complete line');
    expect(continuation).toContain(END_B);
    expect(continuation).not.toContain(END);
    expect(action).not.toContain(END);
    // A continuation ending with its own end line is complete and published without it; the old end line is not accepted.
    expect(classifyOwnedReplyEnd(`rest of the code\n${END_B}`, MARKER_B)).toEqual({ complete: true, text: 'rest of the code' });
    expect(classifyOwnedReplyEnd(`rest of the code\n${END}`, MARKER_B).complete).toBe(false);
  });
});
