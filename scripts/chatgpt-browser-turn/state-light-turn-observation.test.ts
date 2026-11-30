import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { configuredProfileKey } from './storage-common.ts';
import {
  admitStateLightTurnObservation,
  finalizeStateLightPrimaryPublication,
  readStateLightTurnObservation,
  readVerifiedStateLightHarvestedPrimary,
  transitionStateLightTurnObservation,
} from './state-light-turn-observation.ts';
import { publishStateLightReply } from './state-light-turn-base.ts';

const MARKER = `OPKTURNV1${'44'.repeat(16)}`;

describe('#2907 primary binding stores reply completeness with the bytes', () => {
  let root = '';
  let previous: string | undefined;
  let counter = 0;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'opk-2907-observation-'));
    previous = process.env.CHATGPT_BROWSER_TURN_STATE_DIR;
    process.env.CHATGPT_BROWSER_TURN_STATE_DIR = join(root, 'state');
  });
  afterEach(() => {
    if (previous === undefined) delete process.env.CHATGPT_BROWSER_TURN_STATE_DIR;
    else process.env.CHATGPT_BROWSER_TURN_STATE_DIR = previous;
    rmSync(root, { recursive: true, force: true });
  });

  function sentInvocation(): { profileKey: string; invocationId: string; target: string } {
    counter += 1;
    const profileKey = configuredProfileKey(join(root, 'profile'), 'http://127.0.0.1:9222');
    const invocationId = `22222222-2222-4222-8222-${String(counter).padStart(12, '0')}`;
    admitStateLightTurnObservation({ profileKey, invocationId, marker: MARKER });
    transitionStateLightTurnObservation({ profileKey, invocationId, phase: 'dispatching', reason: 'test_dispatch' });
    transitionStateLightTurnObservation({
      profileKey, invocationId, phase: 'sent_unharvested', reason: 'test_send',
      sendCount: 1, sendWitness: 'numeric_send_count', conversationUrl: 'https://chatgpt.com/c/test',
    });
    return { profileKey, invocationId, target: join(root, `reply-${counter}.txt`) };
  }

  async function finalize(
    input: { profileKey: string; invocationId: string; target: string },
    reply: string,
    replyComplete?: boolean,
  ) {
    return finalizeStateLightPrimaryPublication({
      profileKey: input.profileKey,
      invocationId: input.invocationId,
      target: input.target,
      bytes: reply,
      ...(replyComplete === undefined ? {} : { replyComplete }),
      publish: () => publishStateLightReply(input.target, input.invocationId, reply),
    });
  }

  it.each([[true], [false]])('persists reply_complete=%s in the binding and returns it from the verified read', async (complete) => {
    const inv = sentInvocation();
    expect((await finalize(inv, 'bytes', complete)).state).toBe('committed_ok');
    const record = readStateLightTurnObservation(inv.profileKey, inv.invocationId);
    expect(record.phase).toBe('harvested');
    expect(record.primary?.reply_complete).toBe(complete);
    expect(readVerifiedStateLightHarvestedPrimary({ ...inv, marker: MARKER })).toMatchObject({ replyComplete: complete });
  });

  it('keeps a binding without a classification legacy: replyComplete is absent', async () => {
    const inv = sentInvocation();
    await finalize(inv, 'bytes');
    const verified = readVerifiedStateLightHarvestedPrimary({ ...inv, marker: MARKER });
    expect(verified).not.toBeNull();
    expect(verified).not.toHaveProperty('replyComplete');
    expect(readStateLightTurnObservation(inv.profileKey, inv.invocationId).primary).not.toHaveProperty('reply_complete');
  });

  it('refuses a second publisher of identical bytes that disagrees on completeness', async () => {
    const inv = sentInvocation();
    await finalize(inv, 'same bytes', false);
    await expect(finalize(inv, 'same bytes', true)).rejects.toThrow('observation_primary_binding_conflict');
    expect(readStateLightTurnObservation(inv.profileKey, inv.invocationId).primary?.reply_complete).toBe(false);
  });

  it('converges when a second publisher agrees on completeness or does not state it', async () => {
    const inv = sentInvocation();
    await finalize(inv, 'same bytes', false);
    expect((await finalize(inv, 'same bytes', false)).state).toBe('committed_ok');
    expect((await finalize(inv, 'same bytes')).state).toBe('committed_ok');
  });
});
