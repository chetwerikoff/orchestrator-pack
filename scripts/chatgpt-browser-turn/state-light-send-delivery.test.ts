// @vitest-ci-lane light
// @vitest-pre-topology-seconds 1
import { runProcessSync } from '../kernel/subprocess.ts';
import { EventEmitter } from 'node:events';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import {
  WORKER_ASSIGNMENT_SCHEMA, WORKER_ASSIGNMENT_STORE_SCHEMA, resolveWorkerAssignmentStorePath, workerAssignmentKey,
} from '../lib/worker-assignment-store.ts';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  browserQueue: [] as any[],
  cleanupOutcome: 'confirmed' as const,
  releaseBrowser: vi.fn(async () => undefined),
  verifyProfile: vi.fn(async () => ({ state: 'verified' })),
}));
// Unit fixtures exercise Send/recovery through a single invocation-visible
// target. Protocol-level Chrome filtering is tested in own-target-attach.test.ts.
vi.mock('./own-target-attach.ts', async (importOriginal) => {
  const actual = await importOriginal<typeof import('./own-target-attach.ts')>();
  return {
    ...actual,
    attachOwnTarget: vi.fn(actual.__testAttachOwnTargetFixture),
    countUninspectedRecoveryTargets: vi.fn(async () => 0),
  };
});

vi.mock('./browser-session.ts', () => ({
  ...createBrowserSessionModuleMock(mocks),
  // This suite previously never exercised affirmative created-Page closure;
  // model the incumbent bounded close as well as the browser session helpers.
  abandonLatePageHandle: vi.fn(async (page: { close: () => Promise<void> }) => {
    if (mocks.cleanupOutcome !== 'confirmed') return 'unconfirmed';
    await page.close();
    return 'confirmed';
  }),
}));
vi.mock('./coordination.ts', () => createCoordinationModuleMock());
vi.mock('./input.ts', () => ({ readStableInput: vi.fn(() => stableTurnInput('PROMPT')) }));
vi.mock('./ui-adapter.ts', async (original) => buildUiAdapterTestMock(
  await original<typeof import('./ui-adapter.ts')>(), mocks,
));

import { buildUiAdapterTestMock, collectionLocator, createBrowserSessionModuleMock, createCoordinationModuleMock, enqueueBrowserForTurn, runStateLightTurnWithStdoutCapture, scalarLocator, stableTurnInput } from './state-light-turn.test-fixtures.ts';
import { messageLocator, proseMirrorEditorSurface, readyTurnObservationFrames, renderedAssistantText, TEST_OWNED_END_LINE } from './state-light-turn.test-fixtures.ts';
import {
  COMPOSER_SELECTOR, SEND_BUTTON_SELECTOR, MESSAGE_NODE_SELECTOR,
  MESSAGE_AUTHOR_ROLE_ATTR, USER_MESSAGE_STYLE, RENDERED_CONVERSATION_TURN_SECTION_SELECTOR,
  USER_MESSAGE_SELECTOR, ASSISTANT_MESSAGE_SELECTOR, ASSISTANT_TURN_ANCESTOR_XPATH,
  RENDERED_STOP_BUTTON_SELECTOR, ASSISTANT_TURN_ACTION_SELECTOR, CONNECTION_RECOVERY_STATUS_SELECTOR,
} from './product-page-selectors.ts';
import { publishWitnessedStateLight429, readStateLightAccountCooldown, __testComposerMutation, __testSendDelivery, atomicSnapshotSignature, classifyPageObservation, keyedHarvestCandidate, readPageObservation, revalidateKeyedHarvest, runStateLightTurn, type AtomicTranscriptSnapshot } from './state-light-turn-base.ts';
import {
  acquireObservationMutation, admitStateLightTurnObservation, bindStateLightOwnedTarget,
  readStateLightTurnObservation, releaseObservationMutation, transitionStateLightTurnObservation,
} from './state-light-turn-observation.ts';
import { runStateLightCancellation } from './state-light-cancellation.ts';
import {
  __setStateLightPrAuthorHooksForTest, findOtherPrAuthorHolder, isExactLivePrAuthorLauncher,
  prAuthorHeadEffect, prAuthorHeadMismatch, prelaunchPrAuthorOccupant, PR_AUTHOR_CANONICAL_ENTRY,
  PR_AUTHOR_CANONICAL_LAUNCHER, PR_AUTHOR_HEAD_POLL_FLOOR_MS, scanPrAuthorCandidates, observePreSendPagePredicate,
  __testPreSendLastTurnCompleted,
  type PrAuthorBinding, type PrAuthorHeadObservation, type PrAuthorProcessReader,
} from './state-light-turn-base.ts';
import { CONVERSATION_LOAD_ERROR_HEADING_SELECTOR, heldPage429Diagnostic, observeHeldPageConversation429 } from './ui-adapter-base.ts';
import { runPostSendRecovery, takeRecoveryCensus, type PostSendRecoveryAdapter, type PostSendRecoveryState } from './state-light-turn-recovery.ts';
import * as recoveryModule from './state-light-turn-recovery.ts';
import { configuredProfileKey, profileDirs } from './storage-common.ts';
import { deriveDelivery, readTerminalEnvelope, runLaunch, runWait } from '../flow-manager-long-running-child.ts';
import { originalInvocationHarvestArgv } from './state-light-turn-base.ts';
import { authoritativePreSend } from '../pack-review-no-review-reconcile.ts';
import { classifyExecuteIssueManagerRecord } from '../lib/execute-issue-manager-boundary.ts';

const MARKER = `OPKTURNV1${'ab'.repeat(16)}`;
const MARKED_PROMPT = `${MARKER}\n\nPROMPT`;


function recoveryFixture(options: {
  readonly originalIncomplete?: boolean;
  readonly successorIncomplete?: boolean;
  readonly includeOriginalMarker?: boolean;
  readonly successorMarker?: boolean;
  readonly foreign?: boolean;
} = {}) {
  const url = 'https://chatgpt.com/c/25962596-2596-4596-8596-259625962596';
  const original = { name: 'owned-original' };
  const foreign = { name: 'foreign' };
  const successor = { name: 'owned-successor' };
  const pages: unknown[] = [original, ...(options.foreign ? [foreign] : [])];
  let now = 100;
  const reads = new Map<unknown, number>();
  const createSuccessor = vi.fn(async () => { pages.push(successor); return successor; });
  const adapter: PostSendRecoveryAdapter = {
    enumeratePages: async () => pages,
    pageUrl: (page) => page === foreign ? 'https://chatgpt.com/c/other' : url,
    normalizeConversationUrl: (value) => value.endsWith('/') ? value.slice(0, -1) : value,
    isSupportedConversationUrl: (value) => value.startsWith('https://chatgpt.com/c/'),
    readAuthoritativeMessages: async (page) => {
      reads.set(page, (reads.get(page) ?? 0) + 1);
      if (page === foreign) return { messages: [], incomplete: true };
      if (page === original) return {
        messages: options.includeOriginalMarker ? [{ role: 'user' as const, text: MARKER }] : [],
        incomplete: options.originalIncomplete ?? false,
      };
      return {
        messages: options.successorMarker ? [{ role: 'user' as const, text: MARKER }] : [],
        incomplete: options.successorIncomplete ?? false,
      };
    },
    browserDefinitelyDisconnected: () => false,
    pageDefinitelyLost: () => false,
    reconnect: async () => ({}),
    createSuccessor,
    sleep: async (milliseconds) => { now += milliseconds; },
    now: () => now,
  };
  const state: PostSendRecoveryState = {
    lossEpoch: 0, successorCreated: false, immutableConversationUrl: url,
  };
  return { url, original, foreign, successor, pages, reads, createSuccessor, adapter, state, setNow: (value: number) => { now = value; } };
}

describe('Issue #2596 known-conversation post-send recovery', () => {
  it('ignores foreign unreadable conversations and recovers the owned marker', async () => {
    const fixture = recoveryFixture({ foreign: true, includeOriginalMarker: true });
    const result = await runPostSendRecovery({
      browser: {}, currentPage: fixture.original, marker: MARKER, hardDeadlineMs: 500, pollMs: 1,
      state: fixture.state, adapter: fixture.adapter,
    });
    expect(result).toMatchObject({ kind: 'recovered', page: fixture.original, conversationUrl: fixture.url });
    expect(fixture.reads.get(fixture.foreign)).toBeUndefined();
    expect(fixture.createSuccessor).not.toHaveBeenCalled();
  });

  it('uses one complete successor as the authoritative same-conversation view', async () => {
    const fixture = recoveryFixture({
      originalIncomplete: true, includeOriginalMarker: true, successorMarker: true, foreign: true,
    });
    const result = await runPostSendRecovery({
      browser: {}, currentPage: fixture.original, marker: MARKER, hardDeadlineMs: 500, pollMs: 1,
      state: fixture.state, adapter: fixture.adapter,
    });
    expect(result).toMatchObject({ kind: 'recovered', page: fixture.successor, cleanupOwned: true });
    expect(fixture.createSuccessor).toHaveBeenCalledTimes(1);
    expect(fixture.createSuccessor).toHaveBeenCalledWith(expect.anything(), fixture.url);
    expect(fixture.reads.get(fixture.foreign)).toBeUndefined();
  });

  it.each(['transient-original', 'hydrating-successor'] as const)('keeps polling marker-unproven successor observations (%s)', async (scenario) => {
    const fixture = recoveryFixture({ originalIncomplete: true, includeOriginalMarker: true });
    const scripted = new Map<unknown, number>();
    const adapter = { ...fixture.adapter, readAuthoritativeMessages: vi.fn(async (page: unknown) => {
      const count = (scripted.get(page) ?? 0) + 1;
      scripted.set(page, count);
      if (page === fixture.original) return { messages: [{ role: 'user' as const, text: MARKER }], incomplete: true };
      if (scenario === 'hydrating-successor' && count === 1) return { messages: [], incomplete: false };
      return { messages: [{ role: 'user' as const, text: MARKER }], incomplete: false };
    }) };
    const result = await runPostSendRecovery({
      browser: {}, marker: MARKER, hardDeadlineMs: 500, pollMs: 1, state: fixture.state, adapter,
    });
    expect(result).toMatchObject({ kind: 'recovered', page: fixture.successor, cleanupOwned: true });
    expect(adapter.readAuthoritativeMessages).toHaveBeenCalledTimes(scenario === 'hydrating-successor' ? 3 : 2);
    expect(fixture.createSuccessor).toHaveBeenCalledTimes(1);
  });

  it('reserves deadline observation time for the successor and identifies its exact URL failures', async () => {
    const fixture = recoveryFixture({ originalIncomplete: true });
    let clock = 0;
    const adapter = { ...fixture.adapter,
      now: () => clock,
      readAuthoritativeMessages: vi.fn(async (page: unknown) => {
        clock += page === fixture.original ? 5_000 : 900;
        return page === fixture.original
          ? { messages: [{ role: 'user' as const, text: MARKER }], incomplete: true }
          : { messages: [{ role: 'user' as const, text: MARKER }], incomplete: false };
      }),
      createSuccessor: vi.fn(async () => { clock += 100; fixture.pages.push(fixture.successor); return fixture.successor; }),
    };
    const result = await runPostSendRecovery({
      browser: {}, marker: MARKER, hardDeadlineMs: 6_000, pollMs: 1, state: fixture.state, adapter,
    });
    expect(result).toMatchObject({ kind: 'recovered', page: fixture.successor });
    expect(clock).toBe(6_000);
    expect(adapter.readAuthoritativeMessages).toHaveBeenCalledTimes(2);
  });

  it.each(['wrong-url', 'unreadable-url'] as const)('classifies the exact owned successor %s without reading it', async (mode) => {
    const fixture = recoveryFixture({ originalIncomplete: true });
    const adapter = { ...fixture.adapter,
      pageUrl: (page: unknown) => {
        if (page === fixture.successor && mode === 'wrong-url') return 'https://chatgpt.com/c/foreign';
        if (page === fixture.successor && mode === 'unreadable-url') throw new Error('private');
        return fixture.adapter.pageUrl(page);
      },
    };
    const result = await runPostSendRecovery({
      browser: {}, marker: MARKER, hardDeadlineMs: 500, pollMs: 1, state: fixture.state, adapter,
    });
    expect(result).toMatchObject({ kind: 'failure', cause: mode === 'wrong-url'
      ? 'owned_conversation_identity_mismatch' : 'owned_conversation_recovery_census_failed' });
    if (mode === 'unreadable-url') expect(result).toMatchObject({ diagnostic: { reason: 'page_url_unreadable' } });
    expect(fixture.reads.get(fixture.successor)).toBeUndefined();
  });

  it('fails closed with a bounded URL-hash diagnostic when successor observations stay incomplete', async () => {
    const fixture = recoveryFixture({ originalIncomplete: true, successorIncomplete: true });
    fixture.setNow(498);
    const result = await runPostSendRecovery({
      browser: {}, currentPage: fixture.original, marker: MARKER, hardDeadlineMs: 500, pollMs: 1,
      state: fixture.state, adapter: fixture.adapter,
    });
    expect(result).toMatchObject({
      kind: 'failure', cause: 'owned_conversation_recovery_census_failed',
      diagnostic: {
        conversationUrlSha256: createHash('sha256').update(fixture.url).digest('hex'),
        reason: 'read_incomplete',
      },
    });
    expect(JSON.stringify(result)).not.toContain(fixture.url);
    expect(fixture.createSuccessor).toHaveBeenCalledTimes(1);
  });

  it.each(['incomplete', 'threw', 'unreadable-url'] as const)('never reads a foreign %s page', async (mode) => {
    const fixture = recoveryFixture({ foreign: true, includeOriginalMarker: true });
    const read = vi.fn(fixture.adapter.readAuthoritativeMessages);
    const adapter = { ...fixture.adapter, readAuthoritativeMessages: read,
      pageUrl: (page: unknown) => {
        if (page === fixture.foreign && mode === 'unreadable-url') throw new Error('unreadable');
        return fixture.adapter.pageUrl(page);
      },
    };
    read.mockImplementation(async (page) => {
      if (page === fixture.foreign && mode === 'threw') throw new Error('foreign read must not occur');
      return await fixture.adapter.readAuthoritativeMessages(page);
    });
    const result = await runPostSendRecovery({
      browser: {}, marker: MARKER, hardDeadlineMs: 500, pollMs: 1, state: fixture.state, adapter,
    });
    expect(result).toMatchObject({ kind: 'recovered', page: fixture.original, cleanupOwned: false });
    expect(read.mock.calls.map(([page]) => page)).toEqual([fixture.original]);
  });

  it('recovers an absent original through the same URL before the existing deadline', async () => {
    const fixture = recoveryFixture({ successorMarker: true });
    fixture.pages.splice(0);
    fixture.setNow(499);
    const result = await runPostSendRecovery({
      browser: {}, marker: MARKER, hardDeadlineMs: 500, pollMs: 1, state: fixture.state, adapter: fixture.adapter,
    });
    expect(result).toMatchObject({ kind: 'recovered', page: fixture.successor, stopAuthorityPage: fixture.successor });
    expect(fixture.state.cleanupAuthorityPage).toBe(fixture.successor);
    expect(fixture.createSuccessor).toHaveBeenCalledTimes(1);
    expect(fixture.reads.get(fixture.successor)).toBe(1);
  });

  it.each(['original', 'successor'] as const)('rejects duplicate tokens in an incomplete %s snapshot', async (duplicatePage) => {
    const fixture = recoveryFixture({ originalIncomplete: true, successorIncomplete: true, successorMarker: true });
    const adapter = { ...fixture.adapter, readAuthoritativeMessages: async (page: unknown) => {
      if (page === fixture[duplicatePage]) return {
        messages: [{ role: 'user' as const, text: MARKER + MARKER }], incomplete: true,
      };
      return await fixture.adapter.readAuthoritativeMessages(page);
    } };
    const result = await runPostSendRecovery({
      browser: {}, marker: MARKER, hardDeadlineMs: 500, pollMs: 1, state: fixture.state, adapter,
    });
    expect(result).toMatchObject({ kind: 'failure', cause: 'owned_prompt_marker_ambiguous', action: 'retain_owned_page_no_resend' });
    expect(fixture.createSuccessor).toHaveBeenCalledTimes(duplicatePage === 'original' ? 0 : 1);
  });

  it.each([true, false])('rejects conflicting complete owned observations (second marker: %s)', async (secondMarker) => {
    const fixture = recoveryFixture({ includeOriginalMarker: true, successorMarker: secondMarker });
    fixture.pages.push(fixture.successor);
    const result = await runPostSendRecovery({
      browser: {}, marker: MARKER, hardDeadlineMs: 500, pollMs: 1, state: fixture.state, adapter: fixture.adapter,
    });
    expect(result).toMatchObject({ kind: 'failure', cause: 'owned_prompt_marker_ambiguous', action: 'retain_owned_page_no_resend' });
    expect(fixture.createSuccessor).not.toHaveBeenCalled();
  });

  it('preserves the unbound and local-fetch-failure whole-census behavior', async () => {
    const fixture = recoveryFixture({ includeOriginalMarker: true, foreign: true });
    fixture.state.immutableConversationUrl = undefined;
    const census = await takeRecoveryCensus({}, MARKER, fixture.adapter);
    expect(census.complete).toBe(false);
    expect(fixture.reads.get(fixture.foreign)).toBe(1);
    const result = await runPostSendRecovery({
      browser: {}, marker: MARKER, hardDeadlineMs: 500, pollMs: 100, state: fixture.state, adapter: fixture.adapter,
    });
    expect(result).toMatchObject({ kind: 'failure', cause: 'owned_conversation_recovery_census_failed', action: 'retain_owned_page_no_resend' });
    expect(result).not.toHaveProperty('diagnostic');
    expect(fixture.createSuccessor).not.toHaveBeenCalled();
  });

  it.each(['read_threw', 'enumeration_failed'] as const)('reports a normalized target hash for %s', async (reason) => {
    const fixture = recoveryFixture();
    fixture.state.immutableConversationUrl = fixture.url + '/';
    fixture.setNow(500);
    const adapter = { ...fixture.adapter,
      ...(reason === 'read_threw'
        ? { readAuthoritativeMessages: async () => { throw new Error('private page content'); } }
        : { enumeratePages: async () => { throw new Error('private URL'); } }),
    };
    const result = await runPostSendRecovery({
      browser: {}, marker: MARKER, hardDeadlineMs: 500, pollMs: 1, state: fixture.state, adapter,
    });
    expect(result).toMatchObject({ kind: 'failure', cause: 'owned_conversation_recovery_census_failed',
      diagnostic: { conversationUrlSha256: createHash('sha256').update(fixture.url).digest('hex'), reason },
    });
    expect(JSON.stringify(result)).not.toContain('private');
    expect(JSON.stringify(result)).not.toContain(fixture.url);
    expect(fixture.createSuccessor).not.toHaveBeenCalled();
  });

  it('never creates a successor at the deadline or resends an unresolved successor', async () => {
    const fixture = recoveryFixture({ originalIncomplete: true });
    fixture.setNow(500);
    const expired = await runPostSendRecovery({
      browser: {}, marker: MARKER, hardDeadlineMs: 500, pollMs: 1, state: fixture.state, adapter: fixture.adapter,
    });
    expect(expired).toMatchObject({ kind: 'failure', cause: 'owned_conversation_recovery_census_failed' });
    expect(fixture.createSuccessor).not.toHaveBeenCalled();
    const live = recoveryFixture({ originalIncomplete: true });
    const unresolved = await runPostSendRecovery({
      browser: {}, marker: MARKER, hardDeadlineMs: 500, pollMs: 100, state: live.state, adapter: live.adapter,
    });
    expect(unresolved).toMatchObject({ kind: 'failure', action: 'retain_owned_page_no_resend' });
    expect(live.createSuccessor).toHaveBeenCalledTimes(1);
    expect(deriveDelivery({
      state: 'observation_uncertain', resolved_send_count: 1, send_attempted: true,
      cause: unresolved.kind === 'failure' ? unresolved.cause : '',
    } as NonNullable<Parameters<typeof deriveDelivery>[0]>, false)).toBe('POSSIBLY_DELIVERED');
  });
});

describe('Issue #2596 production recovery caller boundaries', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'recovery-caller-'));
    vi.stubEnv('CHATGPT_BROWSER_TURN_STATE_DIR', root);
    vi.stubEnv('ORCA_TERMINAL_HANDLE', undefined);
  });
  afterEach(() => {
    vi.restoreAllMocks(); vi.unstubAllEnvs(); mocks.browserQueue.length = 0;
    rmSync(root, { recursive: true, force: true });
  });

  it.each(['local-empty', 'local-incomplete', 'local-unproven', 'known-successor'] as const)(
    'production caller preserves Send, locator and cleanup boundaries: %s', async (mode) => {
      const project = 'https://chatgpt.com/g/g-p-11111111111111111111111111111111-test/project';
      const url = 'https://chatgpt.com/g/g-p-11111111111111111111111111111111-test/c/11111111-1111-4111-8111-111111111111';
      const localUrl = 'https://chatgpt.com/c/local-chatgpt%3A11111111-1111-4111-8111-111111111111';
      const known = mode === 'known-successor';
      let clock = 10_000;
      let sent = false;
      let draft = '';
      const send = vi.fn(async () => { sent = true; });
      const retry = vi.fn(async () => undefined);
      const finalMessages = readyTurnObservationFrames('PROMPT', 'RECOVERED-REPLY').at(-1)!;
      const composer = scalarLocator({ count: async () => 1, fill: async (value: string) => { draft = value; },
        innerText: async () => sent ? '' : draft, textContent: async () => sent ? '' : draft, press: send });
      const makePage = (kind: 'original' | 'foreign' | 'successor'): any => ({
        __fakeBrowserGptPage: true,
        url: vi.fn(() => kind === 'foreign' ? 'https://chatgpt.com/c/22222222-2222-4222-8222-222222222222'
          : kind === 'successor' || known ? url : sent ? localUrl : project),
        isClosed: vi.fn(() => kind === 'original' && known && sent),
        goto: vi.fn(async () => undefined), close: vi.fn(async () => undefined),
        waitForTimeout: vi.fn(async (ms: number) => { clock += ms; }),
        getByText: vi.fn((text: string) => scalarLocator({ count: async () => sent && mode !== 'local-unproven' && text === 'Failed to fetch' ? 1 : 0 })),
        getByRole: vi.fn(() => scalarLocator({ count: async () => sent ? 1 : 0, click: retry })),
        locator: vi.fn((selector: string) => {
          if (kind === 'foreign') return scalarLocator({ count: async () => { throw new Error('foreign unreadable'); } });
          if (selector === COMPOSER_SELECTOR) return composer;
          if (selector === SEND_BUTTON_SELECTOR) return scalarLocator({ count: async () => 1, click: kind === 'original' ? send : retry });
          if (kind === 'original' && known && sent && selector === USER_MESSAGE_SELECTOR)
            return scalarLocator({ count: async () => { throw new Error('owned read lost'); } });
          const messages = kind === 'successor' ? finalMessages
            : sent ? known ? finalMessages.slice(0, 1) : [] : known ? [{ role: 'user' as const, text: 'history' }, { role: 'assistant' as const, text: 'history answer' }] : [];
          if (selector === MESSAGE_NODE_SELECTOR) {
            if (known && kind === 'original' && !sent) {
              return Object.assign(collectionLocator(messages), {
                evaluateAll: vi.fn(async () => ({
                  // #2772 AC7: the reopened chat's last turn is a completed answer.
                  rows: [{
                    role: 'user', text: 'history', key: 'historical-user-2596', domIndex: 0,
                    complete: true, completionReady: false, continuationVisible: false,
                  }, {
                    role: 'assistant', text: 'history answer', key: 'historical-assistant-2596', domIndex: 1,
                    complete: true, completionReady: true, continuationVisible: false,
                  }],
                  pageTurnEvidence: {
                    generationInProgress: false, observedAssistantNodes: 1,
                    continueGeneratingVisible: false,
                  },
                })),
              });
            }
            return collectionLocator(messages);
          }
          if (selector === USER_MESSAGE_SELECTOR) return collectionLocator(messages.filter((message) => message.role === 'user'));
          if (selector === ASSISTANT_MESSAGE_SELECTOR) return collectionLocator(messages.filter((message) => message.role === 'assistant'));
          if (selector === ASSISTANT_TURN_ANCESTOR_XPATH || selector.startsWith('xpath=ancestor-or-self::section'))
            return kind === 'successor' ? messageLocator(finalMessages.at(-1)!) : scalarLocator();
          return scalarLocator();
        }),
      });
      const original = makePage('original');
      const foreign = makePage('foreign');
      const successor = makePage('successor');
      const harness = enqueueBrowserForTurn(mocks, original);
      const pages = [original, ...(['local-empty', 'local-unproven'].includes(mode) ? [] : [foreign])];
      Object.assign(harness.context, { pages: vi.fn(() => pages) });
      harness.context.newPage.mockImplementation(async () => { pages.push(successor); return successor; });
      if (!known) harness.context.newPage.mockImplementation(async () => original);
      const actualRecover = recoveryModule.runPostSendRecovery;
      const selection = vi.spyOn(recoveryModule, 'runPostSendRecovery').mockImplementation(async (input) => {
        expect(await input.adapter.enumeratePages(input.browser)).toEqual([original]);
        return await actualRecover(input);
      });
      const clockSpy = vi.spyOn(Date, 'now').mockImplementation(() => clock);
      const invocationId = randomUUID();
      const output = join(root, invocationId + '.txt');
      const originalArgv = [
        '--profile', join(root, 'profile'), '--cdp', 'http://127.0.0.1:9222', '--input', join(root, 'input'),
        '--output', output, '--invocation-id', invocationId, '--timeout-ms', '90000', '--poll-ms', '1',
        ...(known ? ['--chat-url', url] : ['--new-chat', '--project-url', project, '--bound-issue', 'acme/widgets#42']),
      ];
      const { result } = await runStateLightTurnWithStdoutCapture(runStateLightTurn, originalArgv);
      expect(send).toHaveBeenCalledTimes(1);
      expect(retry).not.toHaveBeenCalled();
      expect(original.close).not.toHaveBeenCalled();
      expect(foreign.close).not.toHaveBeenCalled();
      expect(foreign.goto).not.toHaveBeenCalled();
      if (known) {
        expect(selection).toHaveBeenCalledTimes(1);
        expect(foreign.locator).not.toHaveBeenCalled();
        expect(result).toMatchObject({ state: 'ok', conversation_id: url, send_count: 1 });
        // The read-only successor provided the original reply, but it is
        // not the invocation's CDP-pinned, originally created close target.
        expect(successor.close).not.toHaveBeenCalled();
        expect(readFileSync(output, 'utf8')).toBe('RECOVERED-REPLY');
      } else {
        expect(selection).not.toHaveBeenCalled();
        expect(result).toMatchObject({ state: 'observation_uncertain', send_count: 1, send_attempted: true,
          cause: mode === 'local-empty' ? 'fresh_send_fetch_failed'
            : mode === 'local-unproven' ? 'fresh_conversation_owner_unproven' : 'owned_conversation_recovery_census_failed' });
        expect(result.conversation_id).toBeUndefined();
        expect(readStateLightTurnObservation(configuredProfileKey(join(root, 'profile'), 'http://127.0.0.1:9222'), invocationId).conversation_url).toBeNull();
        expect(successor.close).not.toHaveBeenCalled();
        expect(existsSync(output)).toBe(false);
        if (mode === 'local-incomplete') expect(foreign.locator).toHaveBeenCalled();
        clockSpy.mockRestore();
        const envelopePath = join(root, `${invocationId}-terminal.json`);
        await runLaunch({
          runIdentity: `run-${invocationId}`, attemptIdentity: invocationId, cwd: root,
          handoffReceiptPath: join(root, `${invocationId}-handoff.json`), terminalEnvelopePath: envelopePath,
          terminalEnvelopeRoot: root, browserOutputPath: output,
          childCommand: process.execPath, childArgs: ['-e', `process.stdout.write(${JSON.stringify(JSON.stringify(result) + '\n')})`, '--', ...originalArgv],
        });
        const envelope = readTerminalEnvelope(envelopePath)!;
        expect(envelope).toMatchObject({ lifecycle_outcome: 'incident', delivery: 'POSSIBLY_DELIVERED', send_count: 1,
          turn_result_state: result.state, turn_result_cause: result.cause, next_action: result.next_action, recovery_available: false });
        expect(envelope).not.toHaveProperty('conversation_locator');
        for (const emitted of [result, envelope]) {
          expect(emitted.next_action).toContain('fresh-execution-invocation: existing stage owner prepares one fresh new-chat turn for acme/widgets#42 (issue) from the live GitHub baseline');
          expect(emitted.next_action).toContain('adopt already-published work');
          expect(emitted.next_action).toContain('do not replay old input');
          expect(emitted.next_action).not.toMatch(/20 minutes|Task\+Dispatch\/send admission|--predecessor|--input/u);
        }
        expect(classifyExecuteIssueManagerRecord(result, {
          repository: 'acme/widgets', issueNumber: 42, sourceRevision: 'r02', phase: 'implementation',
          productionArgv: ['npm', 'run', '--silent', 'flow-manager-browser-gpt-long-run', '--', ...originalArgv],
          profile: join(root, 'profile'), cdp: 'http://127.0.0.1:9222', invocationId,
        })).toMatchObject({ exitCode: 3, result: { ok: false, nextAction: {
          kind: 'fresh-execution-invocation', chat: 'new', baseline: 'github-reconciled', resend_allowed: false,
        } } });
      }
    },
  );
});
type Transport = 'click' | 'enter';
type DeliveryEffect = 'none' | 'owned_user_node' | 'composer_cleared' | 'both';

function createHarness(transport: Transport, effect: DeliveryEffect, actionThrows = false) {
  let composerText = MARKED_PROMPT;
  const userTexts = ['historical user'];
  const applyDeliveryEffect = vi.fn(async () => {
    if (effect === 'owned_user_node' || effect === 'both') {
      userTexts.push(MARKED_PROMPT);
    }
    if (effect === 'composer_cleared' || effect === 'both') {
      composerText = '';
    }
    if (actionThrows) throw Object.assign(new Error('locator.click: Timeout 5000ms exceeded after dispatch'), { name: 'TimeoutError' });
  });

  const composer = {
    innerText: vi.fn(async () => composerText),
    press: vi.fn(async (key: string) => {
      expect(key).toBe('Enter');
      await applyDeliveryEffect();
    }),
  };
  const sendButton = {
    click: vi.fn(async () => {
      await applyDeliveryEffect();
    }),
  };
  const userNodes = {
    count: vi.fn(async () => userTexts.length),
    nth: vi.fn((index: number) => ({
      innerText: vi.fn(async () => userTexts[index] ?? ''),
      getAttribute: vi.fn(async (name: string) => name === MESSAGE_AUTHOR_ROLE_ATTR ? USER_MESSAGE_STYLE : null),
    })),
  };
  const page = {
    __fakeBrowserGptPage: true,
    locator: vi.fn(() => userNodes),
    waitForTimeout: vi.fn(async (milliseconds: number) => {
      if (milliseconds > 0) await new Promise<void>((resolve) => setTimeout(resolve, milliseconds));
    }),
  };

  return {
    page,
    composer,
    sendButton,
    transport,
    getComposerText: () => composerText,
  };
}

async function dispatch(harness: ReturnType<typeof createHarness>) {
  return await __testSendDelivery.dispatchStateLightSendAndObserveDelivery({
    page: harness.page,
    composer: harness.composer,
    sendButton: harness.sendButton,
    hasSendButton: harness.transport === 'click',
    marker: MARKER,
    baselineUserNodeCount: 1,
    sendWaitMs: 1_000,
    invocationDeadlineMs: Date.now() + 1_000,
    deliveryProofWaitMs: 10,
  });
}

describe('Issue #2541 attempted Send stays possibly delivered under local-ID fetch loss', () => {
  it.each(['fresh_send_fetch_failed', 'owned_conversation_recovery_census_failed', 'owned_prompt_marker_ambiguous'])(
    'never projects a witnessed Send as not-sent after %s', (cause) => {
      const result = {
        state: 'observation_uncertain',
        cause,
        resolved_send_count: 1,
        send_attempted: true,
        conversation_id: undefined,
        witness: undefined,
      } as unknown as NonNullable<Parameters<typeof deriveDelivery>[0]>;
      expect(deriveDelivery(result, false)).toBe('POSSIBLY_DELIVERED');
    },
  );
});

describe('state-light send delivery accounting', () => {
  it.each<Transport>(['click', 'enter'])(
    '%s attempts exactly once when delivery is unwitnessed',
    async (transport) => {
      const harness = createHarness(transport, 'none');

      expect(await dispatch(harness)).toEqual({ sendCount: 0, witness: 'unproven' });
      expect(harness.getComposerText()).toBe(MARKED_PROMPT);

      if (transport === 'click') {
        expect(harness.sendButton.click).toHaveBeenCalledTimes(1);
        expect(harness.composer.press).not.toHaveBeenCalled();
      } else {
        expect(harness.composer.press).toHaveBeenCalledTimes(1);
        expect(harness.sendButton.click).not.toHaveBeenCalled();
      }
    },
  );

  it.each<Transport>(['click', 'enter'])('%s observes an owned node after a transport TimeoutError', async (transport) => {
    const harness = createHarness(transport, 'owned_user_node', true);
    expect(await dispatch(harness)).toMatchObject({ sendCount: 1, witness: 'owned_user_node', actionError: expect.stringContaining('Timeout 5000ms') });
    expect(harness.sendButton.click.mock.calls.length + harness.composer.press.mock.calls.length).toBe(1);
  });

  it.each<Transport>(['click', 'enter'])('%s observes uncertainty after a transport TimeoutError without manufacturing a count', async (transport) => {
    const harness = createHarness(transport, 'none', true);
    expect(await dispatch(harness)).toMatchObject({ sendCount: 0, witness: 'unproven', actionError: expect.stringContaining('Timeout 5000ms') });
    expect(harness.sendButton.click.mock.calls.length + harness.composer.press.mock.calls.length).toBe(1);
  });

  it('counts a newly appearing owned live-user node exactly once even when the composer still contains the prompt', async () => {
    const harness = createHarness('click', 'owned_user_node');

    expect(await dispatch(harness)).toEqual({ sendCount: 1, witness: 'owned_user_node' });
    expect(harness.getComposerText()).toBe(MARKED_PROMPT);
    expect(harness.sendButton.click).toHaveBeenCalledTimes(1);
  });

  it('counts cleared composer text exactly once even when no owned user node appears', async () => {
    const harness = createHarness('enter', 'composer_cleared');

    expect(await dispatch(harness)).toEqual({ sendCount: 1, witness: 'composer_cleared' });
    expect(harness.getComposerText()).toBe('');
    expect(harness.composer.press).toHaveBeenCalledTimes(1);
  });

  it('still counts exactly one delivery when both allowed witnesses appear', async () => {
    const harness = createHarness('click', 'both');

    expect((await dispatch(harness)).sendCount).toBe(1);
    expect(harness.sendButton.click).toHaveBeenCalledTimes(1);
  });
});

describe('Issue #2487 fresh-send readiness, positive non-dispatch evidence and Stop', () => {
  it.each([2_000, 27_000, 31_000, 58_000])(
    'observes an enabled button at %i ms without waiting for the end of a 30s window',
    async (enabledAt) => {
      let clock = 50_000;
      const startedAt = clock;
      const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
      try {
        const page = {
          locator: vi.fn(() => ({ count: async () => 0 })),
          waitForTimeout: vi.fn(async (ms: number) => { clock += ms; }),
          __fakeBrowserGptPage: true,
        };
        const button = {
          count: vi.fn(async () => 1),
          isVisible: vi.fn(async () => true),
          isEnabled: vi.fn(async () => clock - startedAt >= enabledAt),
        };
        expect(await __testSendDelivery.waitForFreshSendButton(
          page, button, () => {}, startedAt,
        )).toBe('enabled');
        expect(clock - startedAt).toBeGreaterThanOrEqual(enabledAt);
        expect(clock - startedAt).toBeLessThan(enabledAt + 500);
      } finally {
        now.mockRestore();
      }
    },
  );

  it('exhausts exactly 60 seconds when Send never becomes actionable', async () => {
    let clock = 10_000;
    const now = vi.spyOn(Date, 'now').mockImplementation(() => clock);
    try {
      const page = {
        locator: vi.fn(() => ({ count: async () => 0 })),
        waitForTimeout: vi.fn(async (ms: number) => { clock += ms; }),
        __fakeBrowserGptPage: true,
      };
      const button = {
        count: vi.fn(async () => 1),
        isVisible: vi.fn(async () => true),
        isEnabled: vi.fn(async () => false),
      };
      expect(await __testSendDelivery.waitForFreshSendButton(page, button, () => {}, 10_000))
        .toBe('never_enabled');
      expect(clock).toBe(70_000);
    } finally {
      now.mockRestore();
    }
  });

  it('requires actual positive Playwright pre-actionability proof, not timeout naming', () => {
    const callLog = 'TimeoutError: locator.click: Timeout 5000ms exceeded\nCall log:\n - waiting for element to be visible, enabled and stable\n - element is not enabled';
    expect(__testSendDelivery.affirmativePreActionabilityTimeout(callLog)).toBe(true);
    expect(__testSendDelivery.affirmativePreActionabilityTimeout(
      'TimeoutError: locator.click: Timeout 5000ms exceeded',
    )).toBe(false);
    expect(__testSendDelivery.affirmativePreActionabilityTimeout(
      callLog + '\n - performing click action',
    )).toBe(false);
    expect(__testSendDelivery.affirmativePreActionabilityTimeout(
      callLog + '\n - click action done',
    )).toBe(false);
    expect(__testSendDelivery.affirmativePreActionabilityTimeout(
      callLog + '\n - scrolling into view',
    )).toBe(false);
    expect(__testSendDelivery.affirmativePreActionabilityTimeout(
      callLog + '\n - unknown later actionability progress',
    )).toBe(false);
    expect(__testSendDelivery.affirmativePreActionabilityTimeout(
      callLog.replace('element is not enabled', 'waiting for enabled element'),
    )).toBe(false);
    expect(__testSendDelivery.affirmativePreActionabilityTimeout(
      callLog.replace('TimeoutError', 'Error'),
    )).toBe(false);
  });

  it('accepts an attributable Stop discovered during delivery-proof polling after the first probe', async () => {
    const harness = createHarness('click', 'none');
    const previousLocator = harness.page.locator;
    let stopReads = 0;
    harness.page.locator = vi.fn((selector: string) => {
      if (selector.includes('stop-button') || selector.includes('Stop')) {
        return { count: vi.fn(async () => ++stopReads >= 3 ? 1 : 0), isVisible: vi.fn(async () => true) };
      }
      return previousLocator(selector);
    });
    const result = await __testSendDelivery.dispatchStateLightSendAndObserveDelivery({
      page: harness.page,
      composer: harness.composer,
      sendButton: harness.sendButton,
      hasSendButton: true,
      marker: MARKER,
      baselineUserNodeCount: 1,
      sendWaitMs: 1_000,
      invocationDeadlineMs: Date.now() + 1_000,
      deliveryProofWaitMs: 150,
      allowOwnedStopWitness: true,
    });
    expect(result).toMatchObject({ sendCount: 1, witness: 'owned_stop' });
    expect(stopReads).toBeGreaterThanOrEqual(3);
    expect(harness.sendButton.click).toHaveBeenCalledTimes(1);
  });

  it('treats newly attributable Stop after an owned click as delivered without numeric user nodes', async () => {
    const harness = createHarness('click', 'none');
    let stopped = false;
    const initialClick = harness.sendButton.click;
    harness.sendButton.click = vi.fn(async () => {
      await initialClick();
      stopped = true;
    });
    harness.page.locator = vi.fn((selector: string) => {
      if (selector.includes('stop-button') || selector.includes('Stop')) {
        return { count: vi.fn(async () => stopped ? 1 : 0), isVisible: vi.fn(async () => stopped) };
      }
      return { count: vi.fn(async () => 0) };
    });
    expect(await __testSendDelivery.dispatchStateLightSendAndObserveDelivery({
      page: harness.page,
      composer: harness.composer,
      sendButton: harness.sendButton,
      hasSendButton: true,
      marker: MARKER,
      baselineUserNodeCount: 1,
      sendWaitMs: 1_000,
      invocationDeadlineMs: Date.now() + 1_000,
      deliveryProofWaitMs: 10,
      allowOwnedStopWitness: true,
    })).toMatchObject({ sendCount: 1, witness: 'owned_stop' });
    expect(harness.sendButton.click).toHaveBeenCalledTimes(1);
  });
});

describe('production attempted-send result and durable envelope', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'attempted-send-'));
    vi.stubEnv('CHATGPT_BROWSER_TURN_STATE_DIR', root);
  });
  afterEach(() => {
    rmSync(root, { recursive: true, force: true });
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    mocks.browserQueue.length = 0;
  });

  it.each([
    ['positive-disabled', 2],
    ['generic-timeout', 1],
    ['possibly-clicked', 1],
    ['enter', 0],
    ['empty-baseline', 0],
    ['empty-after-click', 1],
    ['vanished-user', 1],
    ['reordered', 1],
    ['role-changed', 1],
    ['text-changed', 1],
    ['key-changed', 1],
    ['unreadable', 1],
    ['foreign-user', 1],
    ['active-generation', 1],
    ['unknown-generation', 1],
    ['stop-visible', 1],
    ['wrong-url', 1],
    ['changed-composer', 1],
    ['expired', 1],
  ] as const)('Issue #2495: %s allows exactly %i Send-button clicks', async (scenario, expectedClicks) => {
    const invocationId = randomUUID();
    const profile = join(root, 'profile');
    const cdp = 'http://127.0.0.1:9222';
    const chatUrl = 'https://chatgpt.com/c/24952495-2495-4495-8495-249524952495';
    let now = 50_000;
    let currentUrl = chatUrl;
    let composerText = '';
    let stop = false;
    let generation: boolean | 'unknown' = false;
    const messages: Array<{ role: string; text: string; key: string; complete?: boolean }> =
      scenario === 'empty-baseline' ? [] : [
        { role: 'user', text: 'historical user', key: 'user-key-2495' },
        { role: 'assistant', text: 'historical reply', key: 'assistant-key-2495' },
      ];
    const timeoutLog = 'locator.click: Timeout 5000ms exceeded\nCall log:\n - waiting for element to be visible, enabled and stable\n - element is not enabled';
    const firstAction = vi.fn(async () => {
      if (firstAction.mock.calls.length === 1) {
        switch (scenario) {
          case 'empty-after-click': messages.splice(0); break;
          case 'vanished-user': messages.splice(0, 1); break;
          case 'reordered': messages.reverse(); break;
          case 'role-changed': messages[0]!.role = 'assistant'; break;
          case 'text-changed': messages[0]!.text = 'changed'; break;
          case 'key-changed': messages[0]!.key = 'different-key-2495'; break;
          case 'unreadable': messages[0]!.complete = false; break;
          case 'foreign-user': messages.push({ role: 'user', text: 'foreign turn', key: 'foreign-key-2495' }); break;
          case 'active-generation': generation = true; break;
          case 'unknown-generation': generation = 'unknown'; break;
          case 'stop-visible': stop = true; break;
          case 'wrong-url': currentUrl = 'https://chatgpt.com/c/foreign'; break;
          case 'changed-composer': composerText = 'foreign draft'; break;
          case 'expired': now += 180_000; break;
        }
      }
      if (scenario === 'possibly-clicked') throw Object.assign(
        new Error(timeoutLog + '\n - performing click action'), { name: 'TimeoutError' },
      );
      if (scenario === 'generic-timeout') throw Object.assign(
        new Error('locator.click: Timeout 5000ms exceeded'), { name: 'TimeoutError' },
      );
      if (scenario !== 'enter') throw Object.assign(new Error(timeoutLog), { name: 'TimeoutError' });
    });
    const composer = scalarLocator({
      count: async () => 1,
      fill: async (value: string) => { composerText = value; },
      innerText: async () => composerText,
      // Readiness remains the incumbent presence-only probe; once the first
      // action was attempted the retry reader sees a coherent unique editor.
      evaluate: async (
        callback: (element: unknown, arg?: unknown) => unknown,
        arg?: unknown,
        options?: { timeout?: number },
      ) => {
        if (options?.timeout !== undefined || firstAction.mock.calls.length === 0) return true;
        const element: any = {
          isConnected: true, isContentEditable: true,
          classList: { contains: () => false }, getAttribute: () => null,
          getClientRects: () => [{}],
          getBoundingClientRect: () => ({ width: 280, height: 30 }),
          get textContent() { return composerText; },
          get innerText() { return composerText; },
        };
        element.ownerDocument = {
          querySelectorAll: (selector: string) => selector === COMPOSER_SELECTOR ? [element] : [],
          defaultView: { getComputedStyle: () => ({ display: 'block', visibility: 'visible' }) },
        };
        return callback(element, arg);
      },
      press: firstAction,
    });
    const click = vi.fn(async () => { await firstAction(); });
    const messageNodes = {
      ...collectionLocator(messages as any[]),
      evaluateAll: vi.fn(async () => ({
        rows: messages.map((message, domIndex) => ({
          role: message.role, text: renderedAssistantText(message), key: message.key, domIndex,
          complete: message.complete !== false, completionReady: message.role === 'assistant',
          continuationVisible: false,
        })),
        pageTurnEvidence: { generationInProgress: generation, observedAssistantNodes: 1, continueGeneratingVisible: false },
      })),
    };
    const page = {
      __fakeBrowserGptPage: true,
      url: () => currentUrl,
      isClosed: () => false,
      goto: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      waitForTimeout: vi.fn(async (ms: number) => { now += ms; }),
      locator: vi.fn((selector: string) => {
        if (selector === COMPOSER_SELECTOR) return composer;
        if (selector === SEND_BUTTON_SELECTOR) return scalarLocator({
          count: async () => scenario === 'enter' ? 0 : 1, click,
        });
        if (selector === MESSAGE_NODE_SELECTOR) return messageNodes;
        if (selector.includes('stop-button') || selector.includes('Stop')) {
          return scalarLocator({ count: async () => stop ? 1 : 0, isVisible: async () => stop });
        }
        return scalarLocator();
      }),
    };
    // Select an already-owned existing-chat tab; creation/navigation is not recovery.
    const browserFixture = enqueueBrowserForTurn(mocks, page);
    Object.assign(browserFixture.context, { pages: () => [page] });
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const { result } = await runStateLightTurnWithStdoutCapture(runStateLightTurn, [
        '--profile', profile, '--cdp', cdp, '--input', join(root, 'synthetic-input'),
        '--output', join(root, invocationId + '.txt'), '--chat-url', chatUrl,
        '--invocation-id', invocationId, '--timeout-ms', '180000',
      ]);
      expect(click).toHaveBeenCalledTimes(expectedClicks);
      expect(firstAction).toHaveBeenCalledTimes(scenario === 'enter' ? 1 : expectedClicks);
      expect(result.send_count).toBe(0);
      if (scenario === 'empty-baseline') {
        expect(result).toMatchObject({
          state: 'ui_contract_mismatch',
          cause: 'owned_conversation_render_mismatch',
          send_count: 0,
        });
        expect(result.send_attempted).not.toBe(true);
      } else {
        expect(result.send_attempted).toBe(true);
      }
      expect(page.close).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    ['ready', 0, 1],
    ['late-hydration', 0, 1],
    ['reopen-ready', 1, 1],
    ['still-absent', 1, 0],
    ['redirected', 1, 0],
    ['busy', 0, 0],
    ['near-expiry', 0, 0],
    ['empty-history', 0, 0],
    ['unknown-generation', 0, 0],
    ['active-generation', 0, 0],
    ['assistant-only-history', 0, 0],
    ['blank-user-history', 0, 0],
  ] as const)('Issue #2495 composer: %s navigates %i times and sends %i times', async (
    scenario, expectedNavigations, expectedSends,
  ) => {
    const invocationId = randomUUID();
    const profile = join(root, 'profile');
    const cdp = 'http://127.0.0.1:9222';
    const chatUrl = 'https://chatgpt.com/c/24952495-2495-4495-8495-249524952495';
    let now = 50_000;
    const startedAt = now;
    let currentUrl = chatUrl;
    let composerText = '';
    let navigations = 0;
    const ready = () => scenario === 'ready'
      || (scenario === 'late-hydration' && now - startedAt >= 20_000)
      || (scenario === 'reopen-ready' && navigations === 1);
    const composer = scalarLocator({
      count: async () => ready() ? 1 : 0,
      fill: async (value: string) => { composerText = value; },
      innerText: async () => composerText,
    });
    const send = vi.fn(async () => {
      throw Object.assign(new Error('locator.click: Timeout 5000ms exceeded after dispatch'), { name: 'TimeoutError' });
    });
    const nodes = {
      ...collectionLocator([{ role: 'user', text: 'historical user' }]),
      evaluateAll: vi.fn(async () => {
        const empty = scenario === 'empty-history';
        const assistantOnly = scenario === 'assistant-only-history';
        return {
          rows: empty ? [] : [{
            role: assistantOnly ? 'assistant' : 'user',
            text: scenario === 'blank-user-history' ? '' : 'historical user',
            key: 'historical-user-key-2495', domIndex: 0,
            complete: true, completionReady: false, continuationVisible: false,
          }, ...(assistantOnly ? [] : [{
            // #2772 AC7: a completed historical answer ends the reopened chat.
            role: 'assistant', text: 'historical answer', key: 'historical-assistant-key-2495', domIndex: 1,
            complete: true, completionReady: true, continuationVisible: false,
          }])],
          ...(empty ? {} : { pageTurnEvidence: {
            generationInProgress: scenario === 'unknown-generation'
              ? 'unknown' : scenario === 'active-generation',
            observedAssistantNodes: assistantOnly ? 1 : 0,
            continueGeneratingVisible: false,
          } }),
        };
      }),
    };
    const goto = vi.fn(async (url: string) => {
      navigations++;
      currentUrl = scenario === 'redirected' ? 'https://chatgpt.com/c/foreign' : url;
    });
    const page = {
      __fakeBrowserGptPage: true,
      url: () => currentUrl,
      isClosed: () => false,
      goto,
      close: vi.fn(async () => undefined),
      waitForTimeout: vi.fn(async (ms: number) => { now += ms; }),
      locator: vi.fn((selector: string) => {
        if (selector === COMPOSER_SELECTOR) return composer;
        if (selector === SEND_BUTTON_SELECTOR) return scalarLocator({ count: async () => 1, click: send });
        if (selector === MESSAGE_NODE_SELECTOR) return nodes;
        if (selector.includes('stop-button') || selector.includes('Stop')) {
          return scalarLocator({
            count: async () => scenario === 'busy' && now - startedAt >= 30_000 ? 1 : 0,
            isVisible: async () => true,
          });
        }
        return scalarLocator();
      }),
    };
    // Select an already-owned existing-chat tab; creation/navigation is not recovery.
    const browserFixture = enqueueBrowserForTurn(mocks, page);
    Object.assign(browserFixture.context, { pages: () => [page] });
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      if (scenario === 'empty-history' || scenario === 'unknown-generation') {
        const census = await readPageObservation(page, undefined, undefined, true, now + 5_000);
        expect(census.snapshot?.complete).toBe(true);
        if (scenario === 'empty-history') {
          expect(census.snapshot?.carriers).toHaveLength(0);
          expect(census.pageTurnEvidence).toBeUndefined();
        } else {
          expect(census.pageTurnEvidence?.generationInProgress).toBe('unknown');
        }
      }
      const { result } = await runStateLightTurnWithStdoutCapture(runStateLightTurn, [
        '--profile', profile, '--cdp', cdp, '--input', join(root, 'synthetic-input'),
        '--output', join(root, invocationId + '.txt'), '--chat-url', chatUrl,
        '--invocation-id', invocationId, '--timeout-ms', scenario === 'near-expiry' ? '10000' : '180000',
      ]);
      expect(goto).toHaveBeenCalledTimes(expectedNavigations);
      if (expectedNavigations === 1) expect(goto).toHaveBeenCalledWith(
        chatUrl, expect.objectContaining({ waitUntil: 'commit' }),
      );
      expect(send).toHaveBeenCalledTimes(expectedSends);
      expect(result.send_count).toBe(0);
      expect(result.send_attempted === true).toBe(expectedSends > 0);
      expect(page.close).not.toHaveBeenCalled();
    } finally {
      clock.mockRestore();
    }
  });

  it.each([
    { selectors: ['--predecessor-invocation-id', 'missing'], cause: 'input_invalid:exact_predecessor_selector_required' },
    { selectors: ['--predecessor-attempt-identity', 'missing'], cause: 'input_invalid:exact_predecessor_selector_required' },
  ])('emits owner-conditional GitHub recovery for the actual driver selector refusal $selectors', async ({ selectors, cause }) => {
    const { result } = await runStateLightTurnWithStdoutCapture(runStateLightTurn, [
      '--profile', join(root, 'profile'), '--cdp', 'http://127.0.0.1:9222',
      '--input', join(root, 'synthetic-input'), '--output', join(root, randomUUID() + '.txt'),
      '--new-chat', '--project-url', 'https://chatgpt.com/g/g-p-fixture/project',
      '--invocation-id', randomUUID(), '--bound-issue', 'acme/widgets#42', ...selectors,
    ]);
    expect(result).toMatchObject({ state: 'input_invalid', cause, send_count: 0 });
    expect(result.next_action).toContain('scripts/gh issue view 42 --repo acme/widgets --json state,title,body,closedAt');
    expect(result.next_action).toContain('nothing was sent by this invocation');
    expect(result.next_action).toContain('Only if owner confirms relevant effect');
    expect(result.next_action).toContain('original reported Send time with at least 20 minutes elapsed');
    expect(result.next_action).toContain('neither --predecessor-invocation-id nor --predecessor-attempt-identity');
    expect(mocks.browserQueue).toHaveLength(0);
  });

  it.each((['click', 'enter'] as const).flatMap((transport) =>
    (['witness_then_throw', 'throw_no_witness', 'return_no_witness', 'pre_dispatch'] as const)
      .flatMap((scenario) => (scenario === 'witness_then_throw' ? [false, true] : [false])
        .map((generating) => ({ transport, scenario, generating }))),
  ))('preserves $transport dispatch authority: $scenario (generating=$generating)', async ({ transport, scenario, generating }) => {
      const invocationId = randomUUID();
      const profile = join(root, 'profile');
      const cdp = 'http://127.0.0.1:9222';
      const chatUrl = 'https://chatgpt.com/c/25412541-2541-4541-8541-254125412541';
      let now = 10_000;
      let text = '';
      let attempts = 0;
      // #2772 AC7: the reopened chat's last pre-send turn is a completed answer.
      const users: Array<{ role: 'user' | 'assistant'; text: string }> = [
        { role: 'user', text: 'historical user' }, { role: 'assistant', text: 'historical answer' },
      ];
      const send = vi.fn(async () => {
        attempts++;
        if (scenario === 'witness_then_throw') users.push({ role: 'user', text });
        if (scenario.includes('throw')) throw Object.assign(new Error('locator.click: Timeout 5000ms exceeded after dispatch'), { name: 'TimeoutError' });
      });
      const stopClick = vi.fn(async () => undefined);
      const composer = scalarLocator({
        count: vi.fn(async () => 1),
        fill: vi.fn(async (value: string) => { text = value; }),
        innerText: vi.fn(async () => text),
        press: send,
      });
      const page = {
        __fakeBrowserGptPage: true,
        url: () => chatUrl,
        isClosed: () => false,
        goto: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
        waitForTimeout: vi.fn(async (ms: number) => { now += ms; }),
        locator: vi.fn((selector: string) => {
          if (selector === COMPOSER_SELECTOR) return composer;
          if (selector === SEND_BUTTON_SELECTOR) return scalarLocator({ count: async () => transport === 'click' ? 1 : 0, click: send });
          if (selector === RENDERED_STOP_BUTTON_SELECTOR) return scalarLocator({
            count: async () => generating && attempts > 0 ? 1 : 0,
            isVisible: async () => generating && attempts > 0,
            click: stopClick,
          });
          if (selector === MESSAGE_NODE_SELECTOR) {
            if (scenario !== 'pre_dispatch') {
              return Object.assign(collectionLocator(users), {
                evaluateAll: vi.fn(async () => ({
                  rows: users.map((message, domIndex) => ({
                    role: message.role, text: renderedAssistantText(message), key: `historical-user-2541-${domIndex}`,
                    domIndex, complete: true, completionReady: message.role === 'assistant', continuationVisible: false,
                  })),
                  pageTurnEvidence: {
                    generationInProgress: generating && attempts > 0, observedAssistantNodes: 0,
                    continueGeneratingVisible: false,
                  },
                })),
              });
            }
            return collectionLocator(users);
          }
          return scalarLocator();
        }),
      };
      enqueueBrowserForTurn(mocks, page);
      if (scenario === 'pre_dispatch') mocks.verifyProfile.mockImplementationOnce(async () => ({ state: 'mismatch', cause: 'profile_mismatch' }));
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      const originalArgv = [
        '--profile', profile, '--cdp', cdp, '--input', join(root, 'synthetic-input'),
        '--output', join(root, `${invocationId}.txt`), '--chat-url', chatUrl,
        '--invocation-id', invocationId, '--timeout-ms', '1000',
        ...(scenario === 'witness_then_throw' ? ['--bound-issue', 'acme/widgets#42'] : []),
      ];
      const { result } = await runStateLightTurnWithStdoutCapture(runStateLightTurn, originalArgv);
      clock.mockRestore();
      const observation = readStateLightTurnObservation(configuredProfileKey(profile, cdp), invocationId);
      const witnessed = scenario === 'witness_then_throw';
      const preDispatch = scenario === 'pre_dispatch';
      expect(attempts).toBe(preDispatch ? 0 : 1);
      expect(result.send_count).toBe(witnessed ? 1 : 0);
      expect(observation.phase).toBe(preDispatch ? 'not_sent' : witnessed ? 'sent_unharvested' : 'dispatching');
      if (!preDispatch) {
        // This fixture selects a pre-existing exact-chat Page; a numeric
        // Send witness authenticates delivery, not destructive ownership.
        // Neither the witnessed nor attempted/unproven path may close it.
        expect(page.close).not.toHaveBeenCalled();
        expect(result.cleanup).not.toBe('confirmed');
        if (!witnessed) {
          expect(result.send_attempted).toBe(true);
          expect(observation.send_count).toBeUndefined();
          expect(observation.send_witness).toBe('none');
        }
      }
      if (generating) {
        // Stop becomes visible only after the unique owned marker lands.
        // Require the actual retirement refusal, not a synthetic envelope.
        expect(result).toMatchObject({
          state: 'observation_uncertain', cause: 'post_send_absolute_deadline_elapsed',
          send_count: 1, cleanup: 'unconfirmed',
        });
        expect(result.incidents).toContain('stop_visible');
        expect(result.incidents).toContain('owned_tab_cleanup_unconfirmed');
        expect(stopClick).not.toHaveBeenCalled();
      }
      if (scenario === 'throw_no_witness') {
        // The click/Enter exception is a diagnostic, not proof that no Send happened.
        // The original-deadline outcome remains possibly delivered after no witness.
        expect(result).toMatchObject({
          state: 'observation_uncertain', cause: 'post_send_absolute_deadline_elapsed',
          send_attempted: true, send_count: 0,
        });
        expect(result.incidents).toContain('send_transport_error');
        expect(result.incidents).not.toContain('helper_failure_before_send');
        expect(result.conversation_id).toBe(chatUrl);
        expect(result.next_action).toBe('npm run --silent browser-gpt-page-probe -- harvest --cdp ' + cdp
          + ' --profile ' + profile + ' --invocation-id ' + invocationId + ' --output ' + join(root, `${invocationId}.txt`));
      }

      // Consume the real finalized production result through the unchanged
      // child settlement producer and the launcher's actual JSON parser.
      const envelopePath = join(root, `${invocationId}-terminal.json`);
      const receiptPath = join(root, `${invocationId}-handoff.json`);
      await runLaunch({
        runIdentity: `run-${invocationId}`, attemptIdentity: invocationId, cwd: root,
        handoffReceiptPath: receiptPath, terminalEnvelopePath: envelopePath,
        terminalEnvelopeRoot: root,
        browserOutputPath: join(root, `${invocationId}.txt`),
        conversationLocator: chatUrl,
        childCommand: process.execPath, childArgs: ['-e', `process.stdout.write(${JSON.stringify(JSON.stringify(result) + '\n')})`,
          '--', ...originalArgv],
      });
      if (witnessed) {
        // The exception does not undo the unique original-Page user marker.
        // Landed proves observed user-message delivery, NOT a completed reply.
        expect(result.owned_marker_confirmed === true || result.send_witness === 'owned_marker').toBe(true);
      }
      expect(readTerminalEnvelope(envelopePath)).toMatchObject({
        delivery: preDispatch ? 'not-sent' : witnessed ? 'landed' : 'POSSIBLY_DELIVERED',
        send_count: witnessed ? 1 : 0, observed_invocation_id: invocationId,
        ...(preDispatch ? {} : { recovery_available: true, conversation_locator: chatUrl }),
      });
      if (result.state === 'observation_uncertain' && result.cause === 'post_send_absolute_deadline_elapsed') {
        const terminal = readTerminalEnvelope(envelopePath)!;
        expect(terminal.next_action).toBe(result.next_action);
        expect(terminal).toMatchObject({ lifecycle_outcome: witnessed ? 'recoverable' : 'incident',
          recovery_available: true, conversation_locator: chatUrl });
        if (witnessed) {
          expect(terminal).not.toHaveProperty('incident');
          expect(result.incidents).not.toContain('post_send_observation_error');
          const lines: string[] = [];
          const stdout = vi.spyOn(process.stdout, 'write').mockImplementation(((chunk: unknown) => {
            lines.push(String(chunk)); return true;
          }) as typeof process.stdout.write);
          try {
            await runWait({ runIdentity: `run-${invocationId}`, attemptIdentity: invocationId,
              handoffReceiptPath: receiptPath, terminalEnvelopePath: envelopePath,
              terminalEnvelopeRoot: root, deadlineMs: 100 });
          } finally { stdout.mockRestore(); }
          const waited = JSON.parse(lines.at(-1)!);
          expect(waited).toMatchObject({ terminal: true, no_success_authority: true,
            no_retry_authority: true, envelope: terminal });
          const bound = { repository: 'acme/widgets', issueNumber: 42, sourceRevision: 'r02',
            phase: 'implementation' as const, profile, cdp, invocationId,
            productionArgv: ['npm', 'run', '--silent', 'flow-manager-browser-gpt-long-run', '--',
              '--run-identity', `run-${invocationId}`, '--attempt-identity', invocationId,
              '--handoff-receipt', receiptPath, '--terminal-envelope', envelopePath, ...originalArgv] };
          const argv = originalInvocationHarvestArgv(cdp, profile, invocationId, join(root, `${invocationId}.txt`));
          expect(classifyExecuteIssueManagerRecord(waited.envelope, bound)).toMatchObject({
            exitCode: 3, result: { ok: false, nextAction: { kind: 'execute-harvest-owned-turn', argv } },
          });
          expect(classifyExecuteIssueManagerRecord({ ...waited.envelope, observed_invocation_id: 'foreign' }, bound))
            .toMatchObject({ exitCode: 5, result: { ok: false, cause: 'producer_contract_defect' } });
        }
        expect(existsSync(join(root, `${invocationId}.txt`))).toBe(false);
      }
      for (const terminalResult of [result, readTerminalEnvelope(envelopePath)!]) {
        expect(authoritativePreSend({
          slotId: 'source-01', ordinal: 1, lifecycle: 'terminal', invocationId,
          launchProfileKey: configuredProfileKey(profile, cdp), launchCdpUrl: cdp, terminalResult,
        }, observation)).toBe(preDispatch);
      }
  });

  it.each(['unanswered_turn', 'recovery_alert', 'overlap_generation'] as const)(
    'a ready existing-chat composer never Sends or clicks Stop before the completion/Continue/Stop predicate: %s (#2772 K5)',
    async (scenario) => {
      const invocationId = randomUUID();
      const profile = join(root, 'profile');
      const cdp = 'http://127.0.0.1:9222';
      const chatUrl = 'https://chatgpt.com/c/27722772-2772-4772-8772-277227722772';
      let now = 10_000;
      let text = '';
      const rows: Array<{ role: 'user' | 'assistant'; text: string }> = [
        { role: 'user', text: 'historical user' }, { role: 'assistant', text: 'historical answer' },
      ];
      // The newest carrier is an unanswered user turn: not a completed answer.
      if (scenario === 'unanswered_turn') rows.push({ role: 'user', text: 'unanswered user turn' });
      const stopVisible = scenario !== 'unanswered_turn';
      const send = vi.fn(async () => undefined);
      const stopClick = vi.fn(async () => undefined);
      const composer = scalarLocator({
        count: vi.fn(async () => 1),
        fill: vi.fn(async (value: string) => { text = value; }),
        innerText: vi.fn(async () => text),
        press: send,
      });
      const stop = {
        count: vi.fn(async () => (stopVisible ? 1 : 0)),
        isVisible: vi.fn(async () => stopVisible),
        click: stopClick,
      };
      const page = {
        __fakeBrowserGptPage: true,
        url: () => chatUrl,
        isClosed: () => false,
        goto: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
        waitForTimeout: vi.fn(async (ms: number) => { now += ms; }),
        locator: vi.fn((selector: string) => {
          if (selector === COMPOSER_SELECTOR) return composer;
          if (selector === SEND_BUTTON_SELECTOR) return scalarLocator({ count: async () => 1, click: send });
          if (selector === RENDERED_STOP_BUTTON_SELECTOR) return { ...stop, first: () => stop, last: () => stop };
          if (selector === CONNECTION_RECOVERY_STATUS_SELECTOR) {
            return scalarLocator({ count: async () => (scenario === 'recovery_alert' ? 1 : 0) });
          }
          if (selector === MESSAGE_NODE_SELECTOR) {
            return Object.assign(collectionLocator(rows), {
              evaluateAll: vi.fn(async () => ({
                rows: rows.map((message, domIndex) => ({
                  role: message.role, text: renderedAssistantText(message), key: `historical-2772-k5-${domIndex}`,
                  domIndex, complete: true, completionReady: message.role === 'assistant', continuationVisible: false,
                })),
                pageTurnEvidence: {
                  generationInProgress: scenario === 'overlap_generation',
                  observedAssistantNodes: 0, continueGeneratingVisible: false,
                },
              })),
            });
          }
          return scalarLocator();
        }),
      };
      enqueueBrowserForTurn(mocks, page);
      const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
      let result: Awaited<ReturnType<typeof runStateLightTurnWithStdoutCapture>>['result'];
      try {
        ({ result } = await runStateLightTurnWithStdoutCapture(runStateLightTurn, [
          '--profile', profile, '--cdp', cdp, '--input', join(root, 'synthetic-input'),
          '--output', join(root, `${invocationId}.txt`), '--chat-url', chatUrl,
          '--invocation-id', invocationId, '--timeout-ms', '120000',
        ]));
      } finally {
        clock.mockRestore();
      }
      expect(send).not.toHaveBeenCalled();
      expect(stopClick).not.toHaveBeenCalled();
      expect(result.send_count).toBe(0);
      expect(result.send_attempted === true).toBe(false);
      expect(page.close).not.toHaveBeenCalled();
      const observation = readStateLightTurnObservation(configuredProfileKey(profile, cdp), invocationId);
      expect(observation.phase).toBe('not_sent');
      if (scenario !== 'unanswered_turn') {
        expect(result).toMatchObject({ state: 'conversation_busy', cause: 'another_turn_active' });
        expect(result.incidents).toContain('current_page_busy_predicate');
      }
    },
  );
});


describe('Issue #2536: unique current reply and strict keyed cardinality', () => {
  type Row = { role: 'user' | 'assistant'; text: string; key: string };
  const history: Row[] = Array.from({ length: 8 }, (_, i): Row[] => [
    { role: 'user', text: `history user ${i}`, key: `data-message-id:history-user-${i}-2536` },
    { role: 'assistant', text: `history reply ${i}`, key: `data-message-id:history-assistant-${i}-2536` },
  ]).flat();
  const ownKey = 'data-message-id:owned-user-u-2536';
  const assistantX = { role: 'assistant' as const, text: 'finished reply X', key: 'data-message-id:assistant-x-2536' };
  const assistantY = { role: 'assistant' as const, text: 'finished reply Y', key: 'data-message-id:assistant-y-2536' };
  const snapshot = (rows: Row[]): AtomicTranscriptSnapshot => ({
    complete: true,
    carriers: rows.map(({ role, text, key }, domIndex) => ({
      role, text, key, domIndex, completionReady: role === 'assistant',
      fingerprint: createHash('sha256').update(`${role}\u0000${text}`).digest('hex'),
    })),
  });

  it('keeps a single exact-marker finished reply deliverable after user carrier A-to-B churn', () => {
    const original = [...history, { role: 'user' as const, text: MARKED_PROMPT, key: 'data-message-id:owner-a-2536' }, assistantX];
    const rekeyed = [...history, { role: 'user' as const, text: MARKED_PROMPT, key: 'data-message-id:owner-b-2536' }, assistantX];
    expect(classifyPageObservation(original, history.length, MARKER, false))
      .toEqual({ state: 'ready', reply: assistantX.text });
    expect(classifyPageObservation(rekeyed, history.length, MARKER, false))
      .toEqual({ state: 'ready', reply: assistantX.text });
    expect(classifyPageObservation([...history, { role: 'user', text: MARKED_PROMPT, key: ownKey }, { ...assistantX, text: 'SHORT' }], history.length, MARKER, false))
      .toEqual({ state: 'ready', reply: 'SHORT' });
  });

  it('#2873: returns the last finished assistant after the owned marker, never a streaming one', () => {
    const rows = [...history, { role: 'user' as const, text: MARKED_PROMPT, key: ownKey }, assistantX, assistantY];
    expect(classifyPageObservation(rows, history.length, MARKER, false))
      .toEqual({ state: 'ready', reply: assistantY.text });
    expect(classifyPageObservation(rows, history.length, MARKER, true).state).not.toBe('ready');
    expect(classifyPageObservation([...rows, { role: 'user', text: 'foreign turn', key: 'data-message-id:foreign-2536' }], history.length, MARKER, false))
      .toEqual({ state: 'ready', reply: assistantY.text });
  });

  it('refuses complete-markerless keyed X/Y even when the last carrier would revalidate', async () => {
    const baseline = snapshot(history);
    const markerless: Row[] = [...history, { role: 'user', text: 'same owned carrier without rendered marker', key: ownKey }, assistantX, assistantY];
    const complete = snapshot(markerless);
    expect(keyedHarvestCandidate(complete, baseline, ownKey).state).not.toBe('ready');

    const page = { locator: () => ({
      evaluateAll: async (callback: (elements: any[], args: any) => unknown, args: any) => callback(markerless.map((row) => ({
        getBoundingClientRect: () => ({ height: 20 }),
        getAttribute: (attr: string) => attr === 'data-message-id' ? row.key.slice('data-message-id:'.length) : null,
        querySelectorAll: () => [],
        querySelector: (selector: string) => selector === `[${MESSAGE_AUTHOR_ROLE_ATTR}]`
          ? { getAttribute: () => row.role === 'user' ? 'user-message' : 'assistant-message' }
          : null,
        closest: () => ({ querySelector: (selector: string) => selector === args.inProgressSelector ? null : {} }),
        innerText: row.text,
      })), args),
    }) };
    expect(await revalidateKeyedHarvest(page, baseline, ownKey, {
      reply: assistantY.text, assistantKey: assistantY.key, snapshotSignature: atomicSnapshotSignature(complete),
    })).toEqual({ state: 'continuity-unproven' });

    const single = keyedHarvestCandidate(snapshot(markerless.slice(0, -1)), baseline, ownKey);
    expect(single).toEqual({ state: 'ready', reply: assistantX.text, assistantKey: assistantX.key });
    expect(keyedHarvestCandidate({ complete: false, carriers: complete.carriers }, baseline, ownKey).state)
      .toBe('continuity-unproven');
    expect(keyedHarvestCandidate(complete, { complete: false, carriers: baseline.carriers }, ownKey).state)
      .toBe('continuity-unproven');
  });
});


describe('Issue #2536 ordinary end-to-end: one owned Send in a long reused conversation', () => {
  it.each([false, true])('delivers current A-to-B reply without X/Y ambiguity (competing: %s)', async (competing) => {
    const root = mkdtempSync(join(tmpdir(), 'opk-2536-ordinary-'));
    const invocation = randomUUID();
    const target = 'https://chatgpt.com/c/11111111-1111-1111-1111-111111111111';
    const profile = join(root, 'profile');
    const output = join(root, 'reply.txt');
    let now = 20_000;
    let composerText = '';
    let deliveredText = '';
    let sends = 0;
    let postSendReads = 0;
    const rows = Array.from({ length: 8 }, (_, i): Array<{ role: 'user' | 'assistant'; text: string; key: string }> => [
      { role: 'user', text: `older user ${i}`, key: `data-message-id:older-user-${i}-2536` },
      { role: 'assistant', text: `older assistant ${i}`, key: `data-message-id:older-assistant-${i}-2536` },
    ]).flat();
    type Row = typeof rows[number];
    let currentRows: Row[] = rows;
    const composer = scalarLocator({
      count: async () => 1,
      fill: async (text: string) => { composerText = text; },
      innerText: async () => composerText,
    });
    const send = vi.fn(async () => {
      sends += 1;
      deliveredText = composerText;
      composerText = '';
    });
    const sendButton = scalarLocator({ count: async () => 1, click: send });
    const messageNodes = {
      count: async () => currentRows.length,
      nth: (index: number) => collectionLocator(currentRows).nth(index),
      evaluateAll: async () => {
        if (sends) postSendReads++;
        const reply = postSendReads <= 1 ? 'LONG with superseded text' : 'SHORT';
        const userKey = postSendReads <= 1
          ? 'data-message-id:current-user-a-2536' : 'data-message-id:current-user-b-2536';
        currentRows = sends
          ? [
            ...rows,
            { role: 'user', text: deliveredText, key: userKey },
            { role: 'assistant', text: `${reply}\n\n${TEST_OWNED_END_LINE}`, key: 'data-message-id:current-assistant-x-2536' },
            ...(competing ? [{ role: 'assistant' as const, text: `OTHER\n\n${TEST_OWNED_END_LINE}`, key: 'data-message-id:current-assistant-y-2536' }] : []),
          ]
          : rows;
        return {
          rows: currentRows.map((row, domIndex) => ({
            ...row, domIndex, complete: true, completionReady: true, continuationVisible: false,
          })),
          pageTurnEvidence: {
            generationInProgress: false,
            observedAssistantNodes: currentRows.filter((row) => row.role === 'assistant').length,
            continueGeneratingVisible: false,
          },
        };
      },
    };
    const page = {
      __fakeBrowserGptPage: true,
      url: () => target,
      isClosed: () => false,
      goto: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      waitForTimeout: async (ms: number) => { now += ms; },
      getByRole: () => scalarLocator(),
      getByText: () => scalarLocator(),
      locator: (selector: string) => {
        if (selector === COMPOSER_SELECTOR) return composer;
        if (selector === SEND_BUTTON_SELECTOR) return sendButton;
        if (selector === MESSAGE_NODE_SELECTOR) return messageNodes;
        return scalarLocator();
      },
    };
    const browserFixture = enqueueBrowserForTurn(mocks, page);
    Object.assign(browserFixture.context, { pages: () => [page] });
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.stubEnv('CHATGPT_BROWSER_TURN_STATE_DIR', root);
    try {
      const { result } = await runStateLightTurnWithStdoutCapture(runStateLightTurn, [
        '--profile', profile, '--cdp', 'http://127.0.0.1:9222',
        '--input', join(root, 'synthetic-prompt.txt'),
        '--output', output, '--chat-url', target,
        '--invocation-id', invocation, '--timeout-ms', '180000',
      ]);
      expect(send).toHaveBeenCalledTimes(1);
      expect(sends).toBe(1);
      expect(result.send_count, JSON.stringify(result)).toBe(1);
      expect(postSendReads).toBeGreaterThanOrEqual(3);
      if (competing) {
        // #2873: a second finished assistant entry after the owned marker is
        // not a veto; the last finished entry is the turn's reply.
        expect(result.state, JSON.stringify(result)).toBe('ok');
        expect(readFileSync(output, 'utf8')).toBe('OTHER');
      } else {
        expect(result.state, JSON.stringify(result)).toBe('ok');
        expect(readFileSync(output, 'utf8')).toBe('SHORT');
        expect(result.output).toMatchObject({ byte_length: 5 });
      }
    } finally {
      clock.mockRestore();
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      mocks.browserQueue.length = 0;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('Issue #2873: a completed marked reply survives later proof gaps and the absolute deadline', () => {
  type Scenario = 'completed_then_unreadable' | 'streaming_until_deadline' | 'marker_missing' | 'empty_reply'
    | 'redirect_after_latch' | 'final_read_streaming' | 'final_read_changed' | 'final_read_throws'
    | 'final_read_markerless_streaming' | 'final_read_markerless_changed' | 'final_read_history_only'
    | 'redirect_during_publication' | 'cut_reply_latched' | 'cut_reply_final';
  const CUT_REPLY = 'def main():\n    if ready:\n        retur';
  // Reads 1-3 latch the finished reply after two stable reads; read 4 is the
  // pre-publication final reread.
  const FINAL_READ = 4;
  async function runScenario(scenario: Scenario) {
    const root = mkdtempSync(join(tmpdir(), 'opk-2873-'));
    const invocation = randomUUID();
    const target = 'https://chatgpt.com/c/11111111-1111-1111-1111-111111111111';
    const foreign = 'https://chatgpt.com/c/22222222-2222-2222-2222-222222222222';
    const output = join(root, 'reply.txt');
    let now = 20_000;
    // --timeout-ms 60000 from the fixed clock start: the absolute post-send deadline.
    const turnDeadline = now + 60_000;
    let composerText = '';
    let deliveredText = '';
    let sends = 0;
    let postSendReads = 0;
    let finalReadThrew = false;
    const history = [
      { role: 'user' as const, text: 'older user', key: 'data-message-id:older-user-2873' },
      { role: 'assistant' as const, text: 'older assistant', key: 'data-message-id:older-assistant-2873' },
    ];
    type Row = { role: 'user' | 'assistant'; text: string; key: string };
    let currentRows: Row[] = history;
    const composer = scalarLocator({
      count: async () => 1,
      fill: async (text: string) => { composerText = text; },
      innerText: async () => composerText,
    });
    const send = vi.fn(async () => { sends += 1; deliveredText = composerText; composerText = ''; });
    const sendButton = scalarLocator({ count: async () => 1, click: send });
    const messageNodes = {
      count: async () => currentRows.length,
      nth: (index: number) => collectionLocator(currentRows).nth(index),
      evaluateAll: async () => {
        if (sends) postSendReads++;
        const streaming = (scenario === 'streaming_until_deadline' && sends > 0)
          || ((scenario === 'final_read_streaming' || scenario === 'final_read_markerless_streaming')
            && postSendReads === FINAL_READ);
        // A complete final reread that no longer shows the owned marker.
        const markerGone = (scenario === 'final_read_markerless_streaming' || scenario === 'final_read_markerless_changed')
          && postSendReads === FINAL_READ;
        // Reads 1-3 show the finished reply (two stable reads); from the final
        // pre-publication read on, every read is an incomplete (unreadable)
        // transcript: the old route ended transcript_continuity_unproven.
        const unreadable = scenario === 'completed_then_unreadable' || scenario === 'redirect_after_latch' || scenario === 'cut_reply_latched'
          || scenario === 'redirect_during_publication'
          || finalReadThrew
          ? postSendReads >= FINAL_READ
          : scenario !== 'streaming_until_deadline' && scenario !== 'marker_missing'
            && scenario !== 'empty_reply' && postSendReads > FINAL_READ;
        const userText = scenario === 'marker_missing' || markerGone ? 'a prompt without the owned marker' : deliveredText;
        const cutReply = scenario === 'cut_reply_latched' || scenario === 'cut_reply_final';
        const reply = scenario === 'empty_reply' ? '' : streaming ? `partial ${postSendReads}`
          : cutReply ? CUT_REPLY
          : (scenario === 'final_read_changed' || scenario === 'final_read_markerless_changed') && postSendReads >= FINAL_READ
            ? 'OTHER-2873' : 'DONE-2873';
        // A complete final reread that renders only the pre-Send history.
        const historyOnly = scenario === 'final_read_history_only' && postSendReads === FINAL_READ;
        currentRows = sends && !historyOnly
          ? [
            ...history,
            { role: 'user', text: userText, key: 'data-message-id:current-user-2873' },
            { role: 'assistant', text: reply && !streaming && !cutReply ? `${reply}\n\n${TEST_OWNED_END_LINE}` : reply, key: `data-message-id:current-assistant-${postSendReads}-2873` },
          ]
          : history;
        return {
          rows: currentRows.map((row, domIndex) => ({
            ...row, domIndex, complete: !unreadable, completionReady: !streaming, continuationVisible: false,
          })),
          pageTurnEvidence: {
            generationInProgress: streaming,
            observedAssistantNodes: currentRows.filter((row) => row.role === 'assistant').length,
            continueGeneratingVisible: false,
          },
        };
      },
    };
    const page = {
      __fakeBrowserGptPage: true,
      // redirect_during_publication: the guard verified the target; the Page
      // moves once the reply bytes are on disk.
      url: () => ((scenario === 'redirect_after_latch' && now >= turnDeadline)
        || (scenario === 'redirect_during_publication' && existsSync(output)) ? foreign : target),
      isClosed: () => false,
      goto: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      waitForTimeout: async (ms: number) => { now += ms; },
      getByRole: () => scalarLocator(),
      getByText: () => scalarLocator(),
      locator: (selector: string) => {
        if (selector === COMPOSER_SELECTOR) return composer;
        if (selector === SEND_BUTTON_SELECTOR) return sendButton;
        if (selector === MESSAGE_NODE_SELECTOR) {
          // The pre-publication final reread fails once on a live Page.
          if (scenario === 'final_read_throws' && postSendReads === FINAL_READ - 1 && !finalReadThrew) {
            finalReadThrew = true;
            throw new Error('synthetic transient DOM read failure');
          }
          return messageNodes;
        }
        return scalarLocator();
      },
    };
    const browserFixture = enqueueBrowserForTurn(mocks, page);
    Object.assign(browserFixture.context, { pages: () => [page] });
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.stubEnv('CHATGPT_BROWSER_TURN_STATE_DIR', root);
    try {
      const { result } = await runStateLightTurnWithStdoutCapture(runStateLightTurn, [
        '--profile', join(root, 'profile'), '--cdp', 'http://127.0.0.1:9222',
        '--input', join(root, 'synthetic-prompt.txt'),
        '--output', output, '--chat-url', target,
        '--invocation-id', invocation, '--timeout-ms', '60000',
      ]);
      return {
        result, sends, postSendReads, finalReadThrew,
        published: existsSync(output) ? readFileSync(output, 'utf8') : undefined,
      };
    } finally {
      clock.mockRestore();
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      mocks.browserQueue.length = 0;
      rmSync(root, { recursive: true, force: true });
    }
  }

  it('publishes the completed reply at the deadline instead of a continuity uncertainty', async () => {
    const run = await runScenario('completed_then_unreadable');
    expect(run.result, JSON.stringify(run.result)).toMatchObject({ state: 'ok', send_count: 1 });
    expect(run.result.cause).not.toMatch(/unproven|deadline_elapsed/u);
    expect(run.published).toBe('DONE-2873');
    expect(run.result.output).toMatchObject({ byte_length: Buffer.byteLength('DONE-2873') });
    expect(run.sends).toBe(1);
    // The finished reply was never re-read cleanly: it settled only at the finite deadline.
    expect(run.postSendReads).toBeGreaterThan(10);
  });

  // source-02 final_reread_exception_discards_completed_reply
  it('keeps the latched reply when the final reread throws on a live Page', async () => {
    const run = await runScenario('final_read_throws');
    expect(run.result, JSON.stringify(run.result)).toMatchObject({ state: 'ok', send_count: 1 });
    expect(run.published).toBe('DONE-2873');
    expect(run.sends).toBe(1);
    expect(run.finalReadThrew).toBe(true);
  });

  // cap delta issue2873:markerless-history-falsely-invalidates-completed-latch
  it('keeps the latched reply when a complete reread shows only the pre-Send history', async () => {
    const run = await runScenario('final_read_history_only');
    expect(run.result, JSON.stringify(run.result)).toMatchObject({ state: 'ok', send_count: 1 });
    expect(run.published).toBe('DONE-2873');
    expect(run.sends).toBe(1);
  });

  // #2907 AC2/AC3: a reply that reached the page without the end line is reply_incomplete on both publication routes.
  it.each(['cut_reply_latched', 'cut_reply_final'] as const)(
    '#2907: %s is reply_incomplete, keeps the partial text, is delivered-incomplete and names the same-chat continuation',
    async (scenario) => {
      const run = await runScenario(scenario);
      expect(run.result, JSON.stringify(run.result)).toMatchObject({
        state: 'reply_incomplete', cause: 'reply_end_line_missing', send_count: 1,
        output: { byte_length: Buffer.byteLength(CUT_REPLY) },
      });
      expect(run.published).toBe(CUT_REPLY);
      expect(run.sends).toBe(1);
      expect(String(run.result.next_action)).toMatch(/ONE continuation turn in the same chat/u);
      expect(String(run.result.next_action)).not.toContain('OPKTURNEND');
      expect(deriveDelivery({ ...run.result, resolved_send_count: run.result.send_count } as any, false))
        .toBe('delivered-incomplete');
    },
  );

  // cap delta issue2873:latch-publication-url-tocou
  it('publishes only the conversation the guard verified when the Page moves during publication', async () => {
    const run = await runScenario('redirect_during_publication');
    expect(run.result, JSON.stringify(run.result)).toMatchObject({
      state: 'ok', send_count: 1, conversation_id: 'https://chatgpt.com/c/11111111-1111-1111-1111-111111111111',
    });
    expect(run.published).toBe('DONE-2873');
    expect(run.sends).toBe(1);
  });

  // source-02 completion_deadline_bypasses_owner_identity (redirect_after_latch)
  // and final_read_change_leaves_stale_reply_latched (final_read_streaming, final_read_changed)
  // review 6017476688 markerless_complete_reread_cannot_invalidate_stale_latch
  // (final_read_markerless_streaming, final_read_markerless_changed)
  it.each(['redirect_after_latch', 'final_read_streaming', 'final_read_changed',
    'final_read_markerless_streaming', 'final_read_markerless_changed'] as const)(
    'never publishes a latched reply the Page no longer owns or a complete reread disproved: %s',
    async (scenario) => {
      const run = await runScenario(scenario);
      expect(run.result.state, JSON.stringify(run.result)).not.toBe('ok');
      expect(run.published).toBeUndefined();
      expect(run.result.output).toBeUndefined();
      expect(run.sends).toBe(1);
    },
  );

  it.each(['streaming_until_deadline', 'marker_missing', 'empty_reply'] as const)(
    'keeps an honest bounded non-success with no reply bytes: %s',
    async (scenario) => {
      const run = await runScenario(scenario);
      expect(run.result.state, JSON.stringify(run.result)).not.toBe('ok');
      expect(run.published).toBeUndefined();
      expect(run.result.output).toBeUndefined();
      expect(run.sends).toBe(1);
    },
  );
});


describe('Issue #2636: delayed Send delivery on the original exact owned conversation', () => {
  it.each(['D29', 'D44', 'D45'])('preserves the captured %s unproved-attempt envelope without inventing a 429', () => {
    const captured = {
      state: 'send_failed', cause: 'send_delivery_unproven',
      resolved_send_count: 0, send_count: 0, send_attempted: true,
    } as unknown as NonNullable<Parameters<typeof deriveDelivery>[0]>;
    const observation = { phase: 'dispatching', send_witness: 'none', conversation_url: null };
    expect(observation).toMatchObject({ phase: 'dispatching', send_witness: 'none', conversation_url: null });
    expect(deriveDelivery(captured, false)).toBe('POSSIBLY_DELIVERED');
  });

  it.each(['late-marker', 'own-post', 'no-evidence', 'lost-successor', 'lost-near-deadline'] as const)(
    'keeps one attempted Send after a stale five-second DOM and composer window (%s)',
    async (scenario) => {
      const root = mkdtempSync(join(tmpdir(), 'opk-2636-send-delivery-'));
      const invocationId = randomUUID();
      const profile = join(root, 'profile');
      const target = 'https://chatgpt.com/c/26362636-2636-4636-8636-263626362636';
      const output = join(root, 'reply.txt');
      const reply = 'D46 OWNED FINISHED ANSWER';
      let clock = 30_000;
      let sendAt = -1;
      const invocationCutoffMs = clock + 180_000;
      const lossAtMs = invocationCutoffMs - 100;
      let lostNearDeadline = false;
      const advanceClock = (ms: number) => {
        if (scenario === 'lost-near-deadline' && sendAt >= 0 && !lostNearDeadline
          && clock < lossAtMs && clock + ms >= lossAtMs) {
          clock = lossAtMs;
          lostNearDeadline = true;
        } else {
          clock += ms;
        }
      };
      let composerText = '';
      const prior = [
        { role: 'user' as const, text: 'previous prompt', key: 'data-message-id:d46-prior-user' },
        { role: 'assistant' as const, text: 'previous reply', key: 'data-message-id:d46-prior-reply' },
      ];
      const ownRows = () => sendAt >= 0 && clock - sendAt >= 36_000
        && scenario !== 'no-evidence' && scenario !== 'lost-successor'
        && scenario !== 'lost-near-deadline'
        ? [
          ...prior,
          { role: 'user' as const, text: composerText, key: 'data-message-id:d46-current-user' },
          { role: 'assistant' as const, text: `${reply}\n\n${TEST_OWNED_END_LINE}`, key: 'data-message-id:d46-current-assistant' },
        ]
        : prior;
      const events = new EventEmitter();
      let neutralGetEventsEmitted = false;
      const emitNeutralGets = () => {
        if (neutralGetEventsEmitted || events.listenerCount('response') === 0 || sendAt >= 0) return;
        neutralGetEventsEmitted = true;
        const endpoints = [
          ['https://chatgpt.com/backend-api/conversations?offset=0&limit=20', 429],
          ['https://chatgpt.com/backend-api/conversations/26362636-2636-4636-8636-263626362636?num_turns=20', 200],
        ] as const;
        for (const [url, status] of endpoints) {
          const request = { method: () => 'GET', url: () => url };
          events.emit('request', request);
          events.emit('response', { request: () => request, status: () => status });
        }
      };
      const composer = scalarLocator({
        count: vi.fn(async () => 1),
        fill: vi.fn(async (text: string) => { composerText = text; }),
        innerText: vi.fn(async () => composerText), // deliberately NOT cleared on Send
        textContent: vi.fn(async () => composerText),
      });
      const click = vi.fn(async () => {
        sendAt = clock;
        if (scenario === 'own-post') {
          const request = {
            method: () => 'POST',
            url: () => 'https://chatgpt.com/backend-api/f/conversation',
            postData: () => JSON.stringify({ messages: [
              { author: { role: 'user' }, content: { content_type: 'text', parts: [composerText] } },
            ] }),
          };
          events.emit('request', request);
          events.emit('request', request); // repeated observation cannot add a second Send
          events.emit('response', { request: () => request, status: () => 200 });
        }
      });
      const nodes = {
        count: vi.fn(async () => ownRows().length),
        nth: (index: number) => collectionLocator(ownRows()).nth(index),
        evaluateAll: vi.fn(async () => {
          const rows = ownRows();
          return {
            rows: rows.map((row, domIndex) => ({
              ...row, domIndex, complete: true, completionReady: true, continuationVisible: false,
            })),
            pageTurnEvidence: {
              generationInProgress: false,
              observedAssistantNodes: rows.filter((row) => row.role === 'assistant').length,
              continueGeneratingVisible: false,
            },
          };
        }),
      };
      const successorRows = () => scenario === 'lost-near-deadline' ? prior : [
        ...prior,
        { role: 'user' as const, text: composerText, key: 'data-message-id:d46-successor-user' },
        { role: 'assistant' as const, text: `${reply}\n\n${TEST_OWNED_END_LINE}`, key: 'data-message-id:d46-successor-assistant' },
      ];
      const successorNodes = {
        count: vi.fn(async () => successorRows().length),
        nth: (index: number) => collectionLocator(successorRows()).nth(index),
        evaluateAll: vi.fn(async () => {
          const rows = successorRows();
          return {
            rows: rows.map((row, domIndex) => ({
              ...row, domIndex, complete: true, completionReady: true, continuationVisible: false,
            })),
            pageTurnEvidence: {
              generationInProgress: false, observedAssistantNodes: 1, continueGeneratingVisible: false,
            },
          };
        }),
      };
      // Both losses occur after the original unproven five-second proof probe.
      const lostOriginal = () => sendAt >= 0 && (
        (scenario === 'lost-successor' && clock - sendAt >= 9_000)
        || (scenario === 'lost-near-deadline' && lostNearDeadline)
      );
      const successor = Object.assign(new EventEmitter(), {
        __fakeBrowserGptPage: true,
        url: () => target,
        isClosed: () => false,
        goto: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
        waitForTimeout: vi.fn(async (ms: number) => { advanceClock(ms); }),
        getByRole: () => scalarLocator(),
        getByText: () => scalarLocator(),
        locator: (selector: string) => {
          if (selector === COMPOSER_SELECTOR) return composer;
          if (selector === MESSAGE_NODE_SELECTOR) return successorNodes;
          if (selector === USER_MESSAGE_SELECTOR) return collectionLocator(
            successorRows().filter((row) => row.role === 'user'));
          if (selector === ASSISTANT_MESSAGE_SELECTOR) return collectionLocator(
            successorRows().filter((row) => row.role === 'assistant'));
          return scalarLocator();
        },
      });
      const page = Object.assign(events, {
        __fakeBrowserGptPage: true,
        url: () => target,
        isClosed: () => lostOriginal(),
        goto: vi.fn(async () => undefined),
        close: vi.fn(async () => undefined),
        waitForTimeout: vi.fn(async (ms: number) => { advanceClock(ms); }),
        getByRole: () => scalarLocator(),
        getByText: () => scalarLocator(),
        locator: (selector: string) => {
          emitNeutralGets(); // Sidebar GET 429 + owned exact GET 200 are not Send evidence.
          if (selector === COMPOSER_SELECTOR) return composer;
          if (selector === SEND_BUTTON_SELECTOR) return scalarLocator({ count: async () => 1, click });
          if (selector === MESSAGE_NODE_SELECTOR) return nodes;
          if (selector === USER_MESSAGE_SELECTOR) return collectionLocator(
            ownRows().filter((row) => row.role === 'user'));
          return scalarLocator();
        },
      });
      const browserFixture = enqueueBrowserForTurn(mocks, page);
      Object.assign(browserFixture.context, { pages: () => lostOriginal() ? [successor] : [page] });
      const recoveryCall = scenario === 'lost-successor' || scenario === 'lost-near-deadline'
        ? vi.spyOn(recoveryModule, 'runPostSendRecovery') : undefined;
      const date = vi.spyOn(Date, 'now').mockImplementation(() => clock);
      vi.stubEnv('CHATGPT_BROWSER_TURN_STATE_DIR', root);
      try {
        const { result } = await runStateLightTurnWithStdoutCapture(runStateLightTurn, [
          '--profile', profile, '--cdp', 'http://127.0.0.1:9222',
          '--input', join(root, 'synthetic-prompt.txt'),
          '--output', output, '--chat-url', target,
          '--invocation-id', invocationId, '--timeout-ms', '180000',
        ]);
        expect(click).toHaveBeenCalledTimes(1);
        expect(neutralGetEventsEmitted).toBe(true);
        expect(readStateLightAccountCooldown(configuredProfileKey(profile, 'http://127.0.0.1:9222'), clock).active)
          .toBe(false);
        expect(sendAt).toBeGreaterThan(0);
        const observation = readStateLightTurnObservation(configuredProfileKey(profile, 'http://127.0.0.1:9222'), invocationId);
        if (scenario === 'no-evidence' || scenario === 'lost-near-deadline') {
          expect(result).toMatchObject({
            state: 'observation_uncertain', send_count: 0,
            send_attempted: true,
            cause: scenario === 'lost-near-deadline'
              ? 'owned_conversation_recovery_census_failed' : 'post_send_absolute_deadline_elapsed',
          });
          // This is an existing, explicitly selected exact chat. Its URL may
          // remain recorded without constituting a Send or reply witness.
          expect(observation).toMatchObject({
            phase: 'dispatching', send_witness: 'none', conversation_url: target,
          });
          expect(observation.send_count).toBeUndefined();
          if (scenario === 'lost-near-deadline') {
            expect(lostNearDeadline).toBe(true);
            expect(recoveryCall).toHaveBeenCalledTimes(1);
            expect(recoveryCall?.mock.calls[0]?.[0]?.hardDeadlineMs).toBe(invocationCutoffMs);
            expect(clock).toBeGreaterThanOrEqual(lossAtMs);
            expect(clock).toBeLessThanOrEqual(invocationCutoffMs);
          } else {
            expect(clock).toBeGreaterThanOrEqual(invocationCutoffMs);
          }
          expect(deriveDelivery({ ...result, resolved_send_count: result.send_count } as any, false))
            .toBe('POSSIBLY_DELIVERED');
          expect(existsSync(output)).toBe(false);
        } else {
          expect(clock - sendAt).toBeGreaterThanOrEqual(scenario === 'lost-successor' ? 9_000 : 36_000);
          if (scenario === 'lost-successor') {
            expect(recoveryCall).toHaveBeenCalledTimes(1);
            expect(successorNodes.evaluateAll).toHaveBeenCalled();
            expect(observation.send_witness).toBe('owned_marker');
          }
          expect(result.state, JSON.stringify(result)).toBe('ok');
          expect(result.send_count).toBe(1);
          expect(observation).toMatchObject({ phase: 'harvested', conversation_url: target, send_count: 1 });
          expect(readFileSync(output, 'utf8')).toBe(reply);
        }
      } finally {
        date.mockRestore();
        vi.unstubAllEnvs();
        vi.restoreAllMocks();
        mocks.browserQueue.length = 0;
        rmSync(root, { recursive: true, force: true });
      }
    },
  );
});

describe('Issue #2560: 60-second owned existing-chat composer recovery', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'existing-composer-2560-'));
    vi.stubEnv('CHATGPT_BROWSER_TURN_STATE_DIR', root);
    mocks.verifyProfile.mockResolvedValue({ state: 'verified' });
  });
  afterEach(() => {
    mocks.browserQueue.length = 0;
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });

  type Scenario =
    | 'restored' | 'restored-long' | 'delayed-stop' | 'ready' | 'late-hydration'
    | 'finished-setup' | 'composer-still-absent' | 'redirect' | 'network' | 'navigation-throw'
    | 'lost-page' | 'late-redirect' | 'late-close' | 'expired-goto' | 'expired-readiness'
    | 'post-empty' | 'post-userless'
    | 'post-incomplete' | 'post-unreadable' | 'post-unknown'
    | 'post-delayed-452' | 'post-generation-late' | 'post-fetch-429'
    | 'post-active' | 'post-stop' | 'initial-active'
    | 'initial-unknown' | 'initial-empty' | 'initial-incomplete'
    | 'initial-stop' | 'initial-wrong-url' | 'short-budget'
    | 'slow-fill' | 'partial-fill' | 'expired-fill' | 'failed-fill'
    | 'joined-marker-fill' | 'joined-marker-before-send'
    | 'changed-marker-fill' | 'changed-marker-before-send' | 'rendered-blank-lines';

  async function fullTurn(scenario: Scenario, prompt = 'PROMPT') {
    const { readStableInput } = await import('./input.ts');
    vi.mocked(readStableInput).mockReturnValueOnce(stableTurnInput(prompt));
    const chatUrl = 'https://chatgpt.com/c/25602560-2560-4560-8560-256025602560';
    const invocationId = randomUUID();
    const profile = join(root, 'profile');
    const cdp = 'http://127.0.0.1:9222';
    let now = 100_000;
    const startedAt = now;
    let lastGotoAt: number | undefined;
    let sentAt: number | undefined;
    let sentText = '';
    let composerText = '';
    let url = chatUrl;
    let closed = false;
    let stop = false;
    let reopened = false;
    let resumedStopObserved = false;
    let afterReopenReads = 0;
    let readsAtSend: number | undefined;
    const events = new EventEmitter();
    let postReopenComposerProbes = 0;
    let composerTextReads = 0;
    // The held 429 counts once ChatGPT shows its full-page load failure (#2723).
    let loadFailed = false;
    const usableComposer = () => !loadFailed && (['ready', 'slow-fill', 'partial-fill', 'expired-fill', 'failed-fill',
      'changed-marker-fill', 'changed-marker-before-send', 'rendered-blank-lines',
      'joined-marker-fill', 'joined-marker-before-send'].includes(scenario)
      || (scenario === 'late-hydration' && now - startedAt >= 20_000)
      || (reopened && !['composer-still-absent', 'late-redirect', 'late-close'].includes(scenario)));
    const fill = vi.fn(async (value: string, { timeout }: { timeout: number }) => {
      if (scenario === 'failed-fill') throw new Error('fill failed');
      const costMs = ['slow-fill', 'partial-fill', 'changed-marker-fill', 'changed-marker-before-send']
        .includes(scenario) ? 6_000 : 0;
      if (timeout < costMs) {
        now += timeout;
        throw new Error('TimeoutError: fill timed out before full insertion');
      }
      composerText = scenario === 'partial-fill' ? value.slice(0, -1)
        : scenario === 'joined-marker-fill' ? value.replace(/\n\n\s*/u, '')
          : scenario === 'changed-marker-fill' ? value.replace('OPKTURNV1', 'OTHER-TURN') : value;
      now += costMs;
      if (scenario === 'expired-fill') now = startedAt + 60_000;
    });
    const composer = scalarLocator({
      count: vi.fn(async () => {
        if (reopened) postReopenComposerProbes++;
        return usableComposer() ? 1 : 0;
      }),
      click: vi.fn(async () => {
        if (!usableComposer()) throw new Error('no composer in the rendered page');
      }),
      fill,
      innerText: vi.fn(async () => {
        if (++composerTextReads > 1 && scenario === 'changed-marker-before-send') {
          composerText = composerText.replace('OPKTURNV1', 'OTHER-TURN');
        }
        if (composerTextReads > 1 && scenario === 'joined-marker-before-send') {
          composerText = composerText.replace(/\n\n\s*/u, '');
        }
        return scenario === 'rendered-blank-lines' && composerText
          ? proseMirrorEditorSurface(composerText + '\n').innerText : composerText;
      }),
    });
    const send = vi.fn(async () => {
      sentAt = now;
      readsAtSend = afterReopenReads;
      sentText = composerText;
      composerText = ''; // Synthetic owned composer-cleared delivery witness.
    });
    const goto = vi.fn(async (target: string, options: { waitUntil: string }) => {
      expect(options.waitUntil).toBe('commit');
      reopened = true;
      lastGotoAt = now;
      if (scenario === 'post-delayed-452') {
        // The recorded chat's fetch was HTTP 200 with 452 messages; rendering
        // latency below is synthetic because no captured page timing exists.
        const request = { method: () => 'GET',
          url: () => 'https://chatgpt.com/backend-api/conversations/25602560-2560-4560-8560-256025602560?num_turns=452' };
        events.emit('request', request);
        events.emit('response', { request: () => request, status: () => 200 });
      }
      if (scenario === 'redirect') url = 'https://chatgpt.com/c/foreign';
      else if (scenario === 'network') throw new Error('net::ERR_NETWORK_CHANGED');
      else if (scenario === 'navigation-throw') throw new Error('unexpected navigation failure');
      else if (scenario === 'lost-page') closed = true;
      else if (scenario === 'expired-goto') now += 40_000;
      else if (scenario === 'expired-readiness') now = startedAt + 60_000 - 30_000 - 3_000;
      else url = target;
    });
    const rows = () => {
      const ownedReply = sentAt === undefined ? [] : [
        { role: 'user' as const, text: sentText, key: 'data-message-id:turn-user-2639',
          domIndex: 452, complete: true, completionReady: false, continuationVisible: false },
        { role: 'assistant' as const, text: 'FINAL', key: 'data-message-id:turn-answer-2639',
          domIndex: 453, complete: true, completionReady: true, continuationVisible: false },
      ];
      if (reopened && scenario === 'post-fetch-429') return [];
      if (reopened && scenario === 'post-delayed-452') {
        if (afterReopenReads <= 3 && sentAt === undefined) return [];
        const history = Array.from({ length: 452 }, (_, index) => ({
          role: index % 2 === 0 ? 'user' as const : 'assistant' as const,
          text: 'historical message ' + index,
          key: 'data-message-id:history-2639-' + index,
          domIndex: index, complete: true, completionReady: index === 451, continuationVisible: false,
        }));
        return [...history, ...ownedReply];
      }
      const isInitial = !reopened;
      const empty = (isInitial && scenario === 'initial-empty')
        || (!isInitial && scenario === 'post-empty');
      const userless = !isInitial && scenario === 'post-userless';
      const incomplete = (isInitial && scenario === 'initial-incomplete')
        || (!isInitial && (scenario === 'post-incomplete' || scenario === 'post-unreadable'));
      if (empty) return [];
      return [{
        role: userless ? 'assistant' : 'user',
        text: 'historical user',
        key: 'data-message-id:history-user-2560',
        domIndex: 0,
        complete: !incomplete,
        completionReady: false,
        continuationVisible: false,
      }, ...(!userless ? [{
        // #2772 AC7: pre-send idle needs a completed newest assistant. Only 'finished-setup' also
        // renders the last-turn finished actions that waive the 30s resume watch (other locator).
        role: 'assistant', text: 'finished historical assistant',
        key: 'data-message-id:history-assistant-2560',
        domIndex: 1, complete: true, completionReady: true,
        continuationVisible: false,
      }] : []), ...(reopened && scenario === 'post-generation-late' ? ownedReply : [])];
    };
    const nodes = {
      ...collectionLocator([{ role: 'user', text: 'historical user' }]),
      count: vi.fn(async () => loadFailed ? 0 : 1),
      evaluateAll: vi.fn(async () => {
        if (reopened) afterReopenReads++;
        if (reopened && scenario === 'post-fetch-429' && afterReopenReads === 2) {
          const request = { method: () => 'GET',
            url: () => 'https://chatgpt.com/backend-api/conversations/25602560-2560-4560-8560-256025602560?num_turns=20' };
          events.emit('request', request);
          events.emit('response', { request: () => request, status: () => 429 });
          loadFailed = true;
        }
        const generationInProgress: boolean | 'unknown' =
          (!reopened && scenario === 'initial-unknown')
          || (reopened && scenario === 'post-unknown')
          || (reopened && scenario === 'post-delayed-452' && afterReopenReads <= 5)
          || (reopened && scenario === 'post-generation-late' && afterReopenReads <= 3)
            ? 'unknown'
            : (!reopened && scenario === 'initial-active')
              || (reopened && scenario === 'post-active')
              || stop;
        const currentRows = rows();
        return {
          rows: currentRows,
          ...(currentRows.length > 0 ? {
            pageTurnEvidence: {
              generationInProgress,
              observedAssistantNodes: currentRows.filter((row) => row.role === 'assistant').length,
              continueGeneratingVisible: false,
            },
          } : {}),
        };
      }),
    };
    const stopLocator = scalarLocator({
      count: vi.fn(async () => {
        if (reopened && scenario === 'delayed-stop' && stop) resumedStopObserved = true;
        return stop ? 1 : 0;
      }),
      isVisible: vi.fn(async () => stop),
    });
    const page = Object.assign(events, {
      __fakeBrowserGptPage: true,
      url: () => url,
      isClosed: () => closed,
      goto,
      close: vi.fn(async () => undefined),
      waitForTimeout: vi.fn(async (ms: number) => {
        now += ms;
        if (!reopened && scenario === 'initial-stop' && now - startedAt >= 10_000) stop = true;
        if (!reopened && scenario === 'initial-wrong-url' && now - startedAt >= 10_000) {
          url = 'https://chatgpt.com/c/foreign';
        }
        if (scenario === 'delayed-stop' && lastGotoAt !== undefined
          && now - lastGotoAt >= 12_000) stop = true;
        if (scenario === 'post-stop' && reopened) stop = true;
        if (reopened && lastGotoAt !== undefined && now - lastGotoAt >= 500) {
          if (scenario === 'late-redirect') url = 'https://chatgpt.com/c/foreign';
          if (scenario === 'late-close') closed = true;
        }
      }),
      locator: vi.fn((selector: string) => {
        if (selector === COMPOSER_SELECTOR) return composer;
        if (selector === SEND_BUTTON_SELECTOR) return scalarLocator({ count: async () => 1, click: send });
        if (selector === MESSAGE_NODE_SELECTOR) return nodes;
        if (selector === CONVERSATION_LOAD_ERROR_HEADING_SELECTOR && loadFailed) return scalarLocator({
          count: async () => 1, innerText: async () => 'Could not load this ChatGPT conversation',
        });
        if (selector === RENDERED_CONVERSATION_TURN_SECTION_SELECTOR) return scalarLocator({
          last: () => scalarLocator({ turnActionButtons: scenario === 'finished-setup' }),
        });
        if (selector.includes('stop-button') || selector.includes('Stop')) return stopLocator;
        return scalarLocator();
      }),
    });
    const browserFixture = enqueueBrowserForTurn(mocks, page);
    Object.assign(browserFixture.context, { pages: () => [page] });
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    if (scenario === 'finished-setup') {
      mocks.verifyProfile.mockImplementationOnce(async () => {
        now += 2_500; // Setup consumes more than the former 2s eligibility margin.
        return { state: 'verified' };
      });
    }
    try {
      const { result } = await runStateLightTurnWithStdoutCapture(runStateLightTurn, [
        '--profile', profile, '--cdp', cdp,
        '--input', join(root, 'synthetic-prompt.txt'),
        '--output', join(root, invocationId + '.txt'),
        '--chat-url', chatUrl, '--invocation-id', invocationId,
        '--timeout-ms', scenario === 'short-budget' ? '10000'
          : ['restored-long', 'post-delayed-452', 'post-generation-late'].includes(scenario) ? '90000' : '60000',
      ]);
      return {
        result, send, fill, goto, startedAt, lastGotoAt, sentAt, sentText,
        finalUrl: url, afterReopenReads, readsAtSend, elapsedMs: now - startedAt,
        resumedStopObserved, postReopenComposerProbes,
        observer: readStateLightTurnObservation(configuredProfileKey(profile, cdp), invocationId),
      };
    } finally {
      clock.mockRestore();
    }
  }

  it.each(['short', 'single-100KB-line'] as const)(
    'dispatches exactly once after a verified slow %s fill (#2669)', async (shape) => {
      const prompt = shape === 'short' ? 'PROMPT'
        : '  Synthetic task instruction 0'.padEnd(100 * 1024, 'x');
      const run = await fullTurn('slow-fill', prompt);
      expect(run.fill).toHaveBeenCalledTimes(1);
      expect(run.send).toHaveBeenCalledTimes(1);
      expect(run.sentAt! - run.startedAt).toBeGreaterThanOrEqual(6_000);
      expect(run.sentAt! - run.startedAt).toBeLessThan(60_000);
      expect(run.sentText).toMatch(/^OPKTURNV1[0-9a-f]{32}\n\n/u);
      expect(run.sentText.slice(run.sentText.indexOf('\n\n') + 2)).toBe(
        `${prompt}\n\nEnd your reply with a last line that contains exactly OPKTURNEND${'11'.repeat(16)} and nothing else.`,
      );
      expect(run.result.send_count).toBe(1);
      expect(run.goto).not.toHaveBeenCalled();
    },
  );

  it('sends a normalized blank-paragraph draft once on an existing owned chat (#2671)', async () => {
    const run = await fullTurn('rendered-blank-lines', 'First instruction.\n\nSecond instruction.\n\nReply with both checks.');
    expect(run.result.send_count).toBe(1);
    expect(run.send).toHaveBeenCalledTimes(1);
    expect(run.fill).toHaveBeenCalledTimes(1);
  });

  it.each((['partial-fill', 'expired-fill', 'failed-fill',
    'changed-marker-fill', 'changed-marker-before-send',
    'joined-marker-fill', 'joined-marker-before-send'] as const).flatMap((scenario) =>
      (['short', 'single-100KB-line'] as const).map((shape) => ({ scenario, shape })),
    ))(
    'never dispatches $shape $scenario despite a present composer (#2669)', async ({ scenario, shape }) => {
      const prompt = shape === 'short' ? 'PROMPT'
        : '  Synthetic task instruction 0'.padEnd(100 * 1024, 'x');
      const run = await fullTurn(scenario, prompt);
      expect(run.fill).toHaveBeenCalledTimes(1);
      expect(run.send).not.toHaveBeenCalled();
      expect(run.result.send_count).toBe(0);
      expect(run.result.send_attempted).not.toBe(true);
      expect(run.result.cause).toBe(['expired-fill', 'failed-fill'].includes(scenario)
        ? 'composer_mutation_budget_exhausted' : 'composer_payload_mismatch');
    },
  );

  it('reopens exactly once and sends once when the entire real 30s watch fits the invocation budget', async () => {
    const run = await fullTurn('restored-long');
    expect(run.goto).toHaveBeenCalledTimes(1);
    expect(run.goto).toHaveBeenCalledWith(
      'https://chatgpt.com/c/25602560-2560-4560-8560-256025602560',
      expect.objectContaining({ waitUntil: 'commit' }),
    );
    expect(run.afterReopenReads).toBeGreaterThanOrEqual(2);
    expect(run.sentAt, JSON.stringify({
      result: run.result, fillCount: run.fill.mock.calls.length,
      sentAt: run.sentAt, lastGotoAt: run.lastGotoAt,
    })).toBeDefined();
    expect(run.lastGotoAt).toBeDefined();
    expect(run.sentAt! - run.lastGotoAt!).toBeGreaterThanOrEqual(30_000);
    expect(run.sentAt! - run.startedAt).toBeLessThan(90_000);
    expect(run.sentText).toMatch(/^OPKTURNV1[0-9a-f]{32}\n\nPROMPT\n\nEnd your reply with a last line that contains exactly OPKTURNEND[0-9a-f]{32} and nothing else\.$/u);
    expect(run.send).toHaveBeenCalledTimes(1);
    expect(run.fill).toHaveBeenCalledTimes(1);
    expect(run.result.send_count).toBe(1);
    expect(run.result.send_attempted).toBe(true);
    expect(run.observer.phase).toBe('sent_unharvested');
    expect(run.finalUrl).toBe('https://chatgpt.com/c/25602560-2560-4560-8560-256025602560');
  });

  it('waits for modeled late DOM render of the recorded 452-message chat, then sends exactly once (#2639)', async () => {
    // No captured browser page/timing is available. The first three reopened
    // observations are userless; the next two have users but unknown generation.
    // The old single-snapshot guard would fail this test before the Send.
    const run = await fullTurn('post-delayed-452');
    expect(run.goto).toHaveBeenCalledTimes(1);
    expect(run.readsAtSend).toBeGreaterThanOrEqual(6);
    expect(run.send).toHaveBeenCalledTimes(1);
    expect(run.result.send_count).toBe(1);
    expect(run.result.cause).not.toBe('owned_conversation_render_mismatch');
  });

  it('waits for a visible user carrier with unknown then idle generation before sending (#2639)', async () => {
    const run = await fullTurn('post-generation-late');
    expect(run.readsAtSend).toBeGreaterThanOrEqual(4);
    expect(run.send).toHaveBeenCalledTimes(1);
    expect(run.result.send_count).toBe(1);
  });

  it('exhausts the existing invocation deadline for a never-rendered user carrier without sending (#2639)', async () => {
    const run = await fullTurn('post-empty');
    expect(run.afterReopenReads).toBeGreaterThan(1);
    expect(run.elapsedMs).toBeGreaterThanOrEqual(60_000);
    expect(run.result).toMatchObject({
      state: 'ui_contract_mismatch', cause: 'owned_conversation_render_mismatch', send_count: 0,
    });
    expect(run.send).not.toHaveBeenCalled();
    expect(run.fill).not.toHaveBeenCalled();
  });

  it('preserves exact same-page conversation fetch HTTP 429 during the render wait (#2639)', async () => {
    const run = await fullTurn('post-fetch-429');
    expect(run.afterReopenReads).toBeGreaterThanOrEqual(2);
    expect(run.result).toMatchObject({
      state: 'rate_limit', cause: 'conversation_fetch_http_429', send_count: 0,
      product_wall_diagnostic: { wall_kind: 'conversation_fetch_http_429', http_status: 429,
        status_source: 'owned_page_response' },
    });
    expect(run.fill).not.toHaveBeenCalled();
    expect(run.send).not.toHaveBeenCalled();
  });

  it('reopens after >2s setup when a positively finished historical turn permits early resume exit', async () => {
    const run = await fullTurn('finished-setup');
    expect(run.goto).toHaveBeenCalledTimes(1);
    expect(run.lastGotoAt! - run.startedAt).toBeGreaterThanOrEqual(22_500);
    expect(run.sentAt! - run.startedAt).toBeLessThan(60_000);
    expect(run.sentAt! - run.lastGotoAt!).toBeLessThan(30_000);
    expect(run.fill).toHaveBeenCalledTimes(1);
    expect(run.send).toHaveBeenCalledTimes(1);
    expect(run.result).toMatchObject({ send_count: 1, send_attempted: true });
  });

  it('keeps the 60s deadline when the unshortened helper cannot fit its real resume watch plus Send', async () => {
    const run = await fullTurn('restored');
    expect(run.goto).toHaveBeenCalledTimes(1);
    expect(run.afterReopenReads).toBeGreaterThan(0);
    expect(run.result).toMatchObject({
      state: 'driver_error', cause: 'composer_mutation_budget_exhausted', send_count: 0,
    });
    expect(run.result.send_attempted).not.toBe(true);
    expect(run.send).not.toHaveBeenCalled();
    expect(run.fill).not.toHaveBeenCalled();
  });

  it('does not bypass the resume watch when Stop appears after an initially idle post-goto snapshot', async () => {
    const run = await fullTurn('delayed-stop');
    expect(run.goto).toHaveBeenCalledTimes(1);
    expect(run.afterReopenReads).toBeGreaterThan(0);
    expect(run.resumedStopObserved).toBe(true);
    expect(run.result).toMatchObject({
      state: 'conversation_busy', cause: 'another_turn_active', send_count: 0,
    });
    expect(run.result.send_attempted).not.toBe(true);
    expect(run.fill).not.toHaveBeenCalled();
    expect(run.send).not.toHaveBeenCalled();
    expect(run.lastGotoAt! - run.startedAt).toBeLessThan(30_000);
    // #2772 AC7: current busy evidence is journaled as a named predicate with read-first, no-Send advice.
    expect(run.result.next_action).toMatch(/^current Page busy \(stop_visible\); nothing was sent by this invocation\. read-only first/u);
    expect(JSON.stringify(run.result)).toContain('current_page_busy_predicate');
  });

  it.each([
    ['composer-still-absent', 'send_failed', 'composer_unavailable'],
    ['redirect', 'ui_contract_mismatch', 'conversation_unavailable'],
    ['network', 'ui_contract_mismatch', 'network_changed'],
    ['navigation-throw', 'driver_error', 'unexpected navigation failure'],
    ['lost-page', 'driver_error', 'Target closed'],
    ['late-redirect', 'ui_contract_mismatch', 'conversation_unavailable'],
    ['late-close', 'driver_error', 'Target closed'],
    ['expired-goto', 'driver_error', 'composer_mutation_budget_exhausted'],
    ['expired-readiness', 'driver_error', 'composer_mutation_budget_exhausted'],
    ['post-empty', 'ui_contract_mismatch', 'owned_conversation_render_mismatch'],
    ['post-userless', 'ui_contract_mismatch', 'owned_conversation_render_mismatch'],
    ['post-incomplete', 'ui_contract_mismatch', 'owned_conversation_render_mismatch'],
    ['post-unreadable', 'ui_contract_mismatch', 'owned_conversation_render_mismatch'],
    ['post-unknown', 'ui_contract_mismatch', 'owned_conversation_render_mismatch'],
    ['post-active', 'conversation_busy', 'another_turn_active'],
    ['post-stop', 'conversation_busy', 'another_turn_active'],
  ] as const)('%s keeps distinct existing failure authority after a single reopen', async (scenario, state, cause) => {
    const run = await fullTurn(scenario);
    expect(run.goto).toHaveBeenCalledTimes(1);
    expect(run.result).toMatchObject({ state, cause, send_count: 0 });
    if (cause === 'conversation_unavailable') {
      expect(run.result.next_action).toMatch(/read-only first/u);
      expect(run.result.next_action).not.toMatch(/fresh chat/iu);
      expect(run.result).not.toHaveProperty('recovery_available');
    }
    if (state === 'conversation_busy') {
      // #2772 AC7: the busy predicate is named; historic harvest never overrules it.
      expect(run.result.next_action).toMatch(/^current Page busy \((?:stop_visible|generation_in_progress|continue_generating_visible|unreadable|contradictory)\); nothing was sent/u);
      expect(run.result.next_action).not.toMatch(/fresh chat/iu);
    }
    if (scenario === 'expired-readiness') {
      // No time remains for even one post-goto composer DOM probe.
      expect(run.postReopenComposerProbes).toBe(0);
    }
    expect(run.result.send_attempted).not.toBe(true);
    expect(run.fill).not.toHaveBeenCalled();
    expect(run.send).not.toHaveBeenCalled();
  });

  it.each([
    ['ready', 0],
    ['late-hydration', 0],
    ['initial-active', 0],
    ['initial-unknown', 0],
    ['initial-empty', 0],
    ['initial-incomplete', 0],
    ['initial-stop', 0],
    ['initial-wrong-url', 0],
    ['short-budget', 0],
  ] as const)('%s cannot cause an unnecessary or unauthorized reopen', async (scenario, gotoCount) => {
    const run = await fullTurn(scenario);
    expect(run.goto).toHaveBeenCalledTimes(gotoCount);
    if (scenario !== 'ready' && scenario !== 'late-hydration') {
      expect(run.fill).not.toHaveBeenCalled();
      expect(run.send).not.toHaveBeenCalled();
      expect(run.result.send_count).toBe(0);
    }
  });
});


describe('conversation fetch HTTP 429 — shared bounded cross-process cooldown (#2617/#2678)', () => {
  let root: string;
  let profileKey: string;
  let now: number;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'opk-2617-account-cooldown-'));
    vi.stubEnv('CHATGPT_BROWSER_TURN_STATE_DIR', root);
    profileKey = configuredProfileKey(join(root, 'configured-profile'), 'http://127.0.0.1:9222');
    now = Date.now();
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    rmSync(root, { recursive: true, force: true });
  });
  const filename = 'state-light-account-cooldown.v1.json';
  const pathFor = (key: string) => join(profileDirs(key).locks, filename);
  const readFromOtherNodeProcess = (key: string, at: number) => {
    const moduleUrl = new URL('./state-light-turn-base.ts', import.meta.url).href;
    const program = `import { readStateLightAccountCooldown } from ${JSON.stringify(moduleUrl)};
process.stdout.write(JSON.stringify(readStateLightAccountCooldown(${JSON.stringify(key)}, ${at})));`;
    const child = runProcessSync({
      command: process.execPath,
      args: ['--experimental-strip-types', '--input-type=module', '--eval', program],
      env: { CHATGPT_BROWSER_TURN_STATE_DIR: root },
      inheritParentEnv: true,
      encoding: 'utf8',
      timeoutMs: 15_000,
    });
    expect(child.ok, child.stderr || child.error).toBe(true);
    return JSON.parse(child.stdout);
  };

  it('starts at 60 seconds, preserves one profile record and shares it across Node processes', () => {
    const first = publishWitnessedStateLight429(profileKey, now);
    expect(first).toEqual({ active: true, until: now + 60_000 });
    expect(JSON.parse(readFileSync(pathFor(profileKey), 'utf8'))).toEqual({
      cooldown_until_ms: now + 60_000,
      last_witness_at_ms: now,
      backoff_step: 1,
    });
    expect(readStateLightAccountCooldown(profileKey, now + 59_999)).toMatchObject({
      active: true, until: now + 60_000,
    });
    expect(readFromOtherNodeProcess(profileKey, now + 1)).toMatchObject({
      active: true, until: now + 60_000,
    });
    expect(readStateLightAccountCooldown(profileKey, now + 60_000).active).toBe(false);
  });

  it('never shortens an active legacy deadline on a separately witnessed 429', () => {
    writeFileSync(pathFor(profileKey), JSON.stringify({ cooldown_until_ms: now + 300_000 }));
    expect(readStateLightAccountCooldown(profileKey, now)).toMatchObject({
      active: true, until: now + 300_000,
    });
    expect(publishWitnessedStateLight429(profileKey, now)).toMatchObject({
      until: now + 300_000,
    });
    expect(readFromOtherNodeProcess(profileKey, now + 1_000)).toMatchObject({
      active: true, until: now + 300_000,
    });
    expect(JSON.parse(readFileSync(pathFor(profileKey), 'utf8'))).toMatchObject({
      cooldown_until_ms: now + 300_000, last_witness_at_ms: now, backoff_step: 1,
    });
  });

  it('steps through only new 429 witnesses and resets after 30 minutes without a witness', () => {
    const ticks = [0, 60_001, 180_002, 420_003] as const;
    const ends = [60_000, 180_001, 420_002, 720_003] as const;
    for (let i = 0; i < ticks.length; i++) {
      expect(publishWitnessedStateLight429(profileKey, ticks[i]!))
        .toMatchObject({ active: true, until: ends[i]! });
      expect(readStateLightAccountCooldown(profileKey, ticks[i]!)).toMatchObject({
        active: true, until: ends[i]!, backoffStep: i + 1,
      });
    }
    expect(readStateLightAccountCooldown(profileKey, 720_003)).toMatchObject({
      active: false, diagnostic: 'account_cooldown_expired', backoffStep: 4,
    });
    expect(publishWitnessedStateLight429(profileKey, 720_004)).toMatchObject({
      until: 1_020_004,
    });
    expect(publishWitnessedStateLight429(profileKey, 720_004 + 1_800_001)).toMatchObject({
      until: 720_004 + 1_800_001 + 60_000,
    });
  });

  it('rejects a +24-hour future deadline and replaces it with a new 60-second witness', () => {
    const path = pathFor(profileKey);
    writeFileSync(path, JSON.stringify({ cooldown_until_ms: now + 86_400_000 }));
    expect(readStateLightAccountCooldown(profileKey, now)).toMatchObject({
      active: false, diagnostic: 'account_cooldown_far_future',
    });
    expect(publishWitnessedStateLight429(profileKey, now)).toEqual({
      active: true, until: now + 60_000,
    });
    expect(readFromOtherNodeProcess(profileKey, now + 100)).toMatchObject({
      active: true, until: now + 60_000,
    });
  });

  it.each([
    [null, 'account_cooldown_wrong_shape'],
    [{ cooldown_until_ms: 'tomorrow' }, 'account_cooldown_invalid_deadline'],
    [{ cooldown_until_ms: 0 }, 'account_cooldown_expired'],
    [{ cooldown_until_ms: 50, wrong: true }, 'account_cooldown_wrong_shape'],
  ] as const)('fails open invalid single-record data %j: %s', (record, diagnostic) => {
    const path = pathFor(profileKey);
    writeFileSync(path, JSON.stringify(record));
    expect(readStateLightAccountCooldown(profileKey, now)).toMatchObject({
      active: false, diagnostic,
    });
  });

  it('fails open malformed JSON and a contended writer integrity guard', () => {
    const path = pathFor(profileKey);
    writeFileSync(path, '{invalid');
    expect(readStateLightAccountCooldown(profileKey, now)).toMatchObject({
      active: false, diagnostic: 'account_cooldown_malformed',
    });
    const guard = join(profileDirs(profileKey).locks, 'state-light-account-cooldown.v1.guard');
    writeFileSync(guard, 'occupied');
    expect(publishWitnessedStateLight429(profileKey, now)).toMatchObject({
      active: false, diagnostic: 'account_cooldown_write_unavailable',
    });
    expect(readFileSync(path, 'utf8')).toBe('{invalid');
  });

  it('keeps exact configured profile keys separate despite a shared root', () => {
    const other = configuredProfileKey(join(root, 'other-profile'), 'http://127.0.0.1:9222');
    publishWitnessedStateLight429(profileKey, now);
    expect(readStateLightAccountCooldown(other, now).active).toBe(false);
    expect(readFromOtherNodeProcess(other, now).active).toBe(false);
  });
});


describe('conversation fetch HTTP 429 — physical Send and recovery gates (#2617)', () => {
  let root: string;
  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'opk-2617-send-'));
    vi.stubEnv('CHATGPT_BROWSER_TURN_STATE_DIR', root);
    mocks.verifyProfile.mockResolvedValue({ state: 'verified' });
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    mocks.browserQueue.length = 0;
    rmSync(root, { recursive: true, force: true });
  });

  it('blocks physical Send and composer fill on a witnessed pre-insertion conversation fetch HTTP 429', async () => {
    const url = 'https://chatgpt.com/c/26172617-2617-4617-8617-261726172617';
    const request = { method: () => 'GET',
      url: () => 'https://chatgpt.com/backend-api/conversations/26172617-2617-4617-8617-261726172617' };
    const events = new EventEmitter();
    const fill = vi.fn(async () => undefined);
    const click = vi.fn(async () => undefined);
    const composer = scalarLocator({
      count: async () => 1,
      evaluate: async () => ({ visible: true, enabled: true, contentEditable: true }),
      fill, innerText: async () => '',
    });
    let injected = false;
    const page = Object.assign(events, {
      __fakeBrowserGptPage: true,
      url: () => url, isClosed: () => false,
      goto: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      waitForTimeout: vi.fn(async () => undefined),
      locator: vi.fn((selector: string) => {
        if (selector === COMPOSER_SELECTOR) {
          if (!injected && events.listenerCount('response') > 0) {
            injected = true;
            events.emit('request', request);
            events.emit('response', { request: () => request, status: () => 429 });
          }
          return composer;
        }
        if (selector === SEND_BUTTON_SELECTOR) return scalarLocator({ count: async () => 1, click });
        return scalarLocator();
      }),
    });
    const context = enqueueBrowserForTurn(mocks, page).context;
    Object.assign(context, { pages: () => [page] });
    const profile = join(root, 'profile');
    const invocationId = randomUUID();
    const { result } = await runStateLightTurnWithStdoutCapture(runStateLightTurn, [
      '--profile', profile, '--cdp', 'http://127.0.0.1:9222',
      '--input', join(root, 'input'), '--output', join(root, 'output'),
      '--chat-url', url, '--invocation-id', invocationId, '--timeout-ms', '60000',
    ]);
    expect(injected).toBe(true);
    expect(fill).not.toHaveBeenCalled();
    expect(click).not.toHaveBeenCalled();
    expect(result).toMatchObject({
      state: 'rate_limit', cause: 'conversation_fetch_http_429',
      send_count: 0,
      product_wall_diagnostic: {
        wall_kind: 'conversation_fetch_http_429',
        http_status: 429,
        status_source: 'owned_page_response',
        matched_text: 'none', matched_selector: 'none',
      },
    });
    expect(result.send_attempted).not.toBe(true);
    expect(readStateLightAccountCooldown(configuredProfileKey(profile, 'http://127.0.0.1:9222')).active).toBe(true);
    expect(page.goto).not.toHaveBeenCalled();
  });

  it('stops successor navigation when an owned conversation fetch HTTP 429 arises during census', async () => {
    const fixture = recoveryFixture({ originalIncomplete: true });
    let observed429 = false;
    const adapter = {
      ...fixture.adapter,
      readAuthoritativeMessages: vi.fn(async () => {
        observed429 = true;
        return { messages: [], incomplete: true };
      }),
      accountActionBlocker: vi.fn(() => observed429 ? 'conversation_fetch_http_429' : undefined),
    };
    const result = await runPostSendRecovery({
      browser: {}, currentPage: fixture.original, marker: MARKER,
      hardDeadlineMs: 500, pollMs: 1, state: fixture.state, adapter,
    });
    expect(result).toMatchObject({
      kind: 'failure', state: 'observation_uncertain',
      cause: 'conversation_fetch_http_429', action: 'retain_owned_page_no_resend',
    });
    expect(fixture.createSuccessor).not.toHaveBeenCalled();
  });

  it('lets positive exact owned marker recovery complete even when a 429 cooldown is already active', async () => {
    const fixture = recoveryFixture({ includeOriginalMarker: true });
    const adapter = { ...fixture.adapter, accountActionBlocker: () => 'account_cooldown_active' };
    const result = await runPostSendRecovery({
      browser: {}, currentPage: fixture.original, marker: MARKER,
      hardDeadlineMs: 500, pollMs: 1, state: fixture.state, adapter,
    });
    expect(result).toMatchObject({ kind: 'recovered', page: fixture.original, conversationUrl: fixture.url });
    expect(fixture.createSuccessor).not.toHaveBeenCalled();
  });
});


describe('conversation fetch HTTP 429 — fresh preparation and same-Page ownership (#2617 review)', () => {
  let root: string;
  const cdp = 'http://127.0.0.1:9222';
  const projectRoot = 'https://chatgpt.com/g/g-p-26172617261726172617261726172617-test';
  const projectUrl = projectRoot + '/project';
  const conversationUuid = '26172617-2617-4617-8617-261726172617';
  const conversationUrl = projectRoot + '/c/' + conversationUuid;
  // A query-less GET is the owned load fetch; query polls need the load heading (#2723).
  const exactRequestUrl = 'https://chatgpt.com/backend-api/conversations/' + conversationUuid;
  const listRequestUrl = 'https://chatgpt.com/backend-api/conversations?limit=20';

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'opk-2617-fresh-review-'));
    vi.stubEnv('CHATGPT_BROWSER_TURN_STATE_DIR', root);
    mocks.verifyProfile.mockResolvedValue({ state: 'verified' });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    mocks.browserQueue.length = 0;
    rmSync(root, { recursive: true, force: true });
  });

  function freshPage(
    profile: string,
    invocationId: string,
    options: { redirectOnOpen?: boolean; account429OnOpen?: boolean; exact429AfterOwnedSend?: boolean;
      send429?: 'own' | 'slash' | 'markerless' | 'mismatch' | 'plain' | 'duplicate' | 'unreadable' | 'pre-dispatch'; uncertainSend?: boolean;
      existing?: boolean; listFirst?: boolean } = {},
  ) {
    let currentUrl = options.existing ? conversationUrl : 'about:blank';
    let draft = '';
    let sentText = '';
    let sent = false;
    let opened = false;
    let exact429Emitted = false;
    let initialFetchEmitted = false;
    let activeMessages = readyTurnObservationFrames('PROMPT', 'REPLY')[0]!;
    let observationIndex = 0;
    const frames = readyTurnObservationFrames('PROMPT', 'REPLY');
    const history = [{ role: 'user' as const, text: 'Prior user' },
      { role: 'assistant' as const, text: 'Prior reply', finalActionInTurnContainer: true }];
    const events = new EventEmitter();
    const emit429 = (requestUrl: string): void => {
      const request = { method: () => 'GET', url: () => requestUrl };
      events.emit('request', request);
      events.emit('response', { request: () => request, status: () => 429 });
    };
    const emitSend429 = (payload: string): void => {
      const text = options.send429 === 'markerless' ? 'PROMPT'
        : options.send429 === 'mismatch' ? MARKED_PROMPT : payload;
      const request = { method: () => 'POST',
        url: () => 'https://chatgpt.com/backend-api/' + (options.send429 === 'plain' ? 'conversation' : 'f/conversation')
          + (options.send429 === 'slash' ? '/' : ''),
        postData: () => options.send429 === 'unreadable' ? '{not-json' : JSON.stringify({
          messages: [{ author: { role: 'user' }, content: { content_type: 'text',
            parts: options.send429 === 'duplicate' ? [text, text] : [text] } }],
        }),
      };
      events.emit('request', request);
      events.emit('response', { request: () => request, status: () => 429 });
    };
    const composer = scalarLocator({
      count: vi.fn(async () => 1),
      evaluate: vi.fn(async () => ({ visible: true, enabled: true, contentEditable: true })),
      click: vi.fn(async () => undefined),
      fill: vi.fn(async (value: string) => {
        draft = value;
        if (options.send429 === 'pre-dispatch') emitSend429(value);
      }),
      innerText: vi.fn(async () => sent ? '' : draft),
      textContent: vi.fn(async () => sent ? '' : draft),
    });
    const send = scalarLocator({
      count: vi.fn(async () => 1),
      click: vi.fn(async () => {
        if (options.send429 && options.send429 !== 'pre-dispatch') emitSend429(draft);
        if (options.uncertainSend) throw new Error('Connection interrupted');
        sent = true;
        sentText = draft;
        draft = '';
        currentUrl = conversationUrl;
      }),
    });
    const page = Object.assign(events, {
      __fakeBrowserGptPage: true,
      url: vi.fn(() => currentUrl),
      isClosed: vi.fn(() => false),
      goto: vi.fn(async (target: string) => {
        currentUrl = !opened && options.redirectOnOpen ? conversationUrl : target;
        if (!opened && options.account429OnOpen) emit429(listRequestUrl);
        opened = true;
      }),
      waitForTimeout: vi.fn(async (milliseconds: number) => { clock.now += milliseconds; }),
      close: vi.fn(async () => undefined),
      getByText: vi.fn(() => scalarLocator()),
      getByRole: vi.fn(() => scalarLocator()),
      locator: vi.fn((selector: string) => {
        if (options.existing && !initialFetchEmitted && events.listenerCount('response') > 0) {
          initialFetchEmitted = true;
          if (options.listFirst) emit429(listRequestUrl);
          const request = { method: () => 'GET', url: () => exactRequestUrl };
          events.emit('request', request);
          events.emit('response', { request: () => request, status: () => 200 });
          if (!options.listFirst) emit429(listRequestUrl);
        }
        if (selector === COMPOSER_SELECTOR) return composer;
        if (selector === SEND_BUTTON_SELECTOR) return send;
        if (selector === RENDERED_CONVERSATION_TURN_SECTION_SELECTOR) return scalarLocator({
          last: () => scalarLocator({ turnActionButtons: options.existing && !sent }),
        });
        if (selector === USER_MESSAGE_SELECTOR) return collectionLocator(
          [...(options.existing ? [history[0]!] : []), ...(sent ? [{ role: 'user' as const, text: sentText }] : [])],
        );
        if (selector === MESSAGE_NODE_SELECTOR) {
          // Ownership becomes positive only after the fresh Send's claimed URL
          // has been persisted. Emit a *new* GET on the same Page after that.
          if (options.exact429AfterOwnedSend && sent && !exact429Emitted
            && readStateLightTurnObservation(configuredProfileKey(profile, cdp), invocationId).phase === 'sent_unharvested') {
            exact429Emitted = true;
            emit429(exactRequestUrl);
          }
          if (!sent) {
            activeMessages = options.existing ? history : [];
            const nodes = collectionLocator(activeMessages);
            if (options.existing) Object.assign(nodes, { evaluateAll: async () => ({
              rows: activeMessages.map((message, domIndex) => ({ ...message, text: renderedAssistantText(message), domIndex,
                key: `data-message-id:history-${domIndex}`, complete: true,
                completionReady: message.role === 'assistant', continuationVisible: false })),
              pageTurnEvidence: { generationInProgress: false, observedAssistantNodes: 1, continueGeneratingVisible: false },
            }) });
            return nodes;
          }
          activeMessages = [...(options.existing ? history : []), ...frames[Math.min(observationIndex++, frames.length - 1)]!];
          const nodes = collectionLocator(activeMessages, observationIndex < 3);
          if (options.existing) Object.assign(nodes, { evaluateAll: async () => ({
            rows: activeMessages.map((message, domIndex) => ({ ...message, text: renderedAssistantText(message), domIndex,
              key: `data-message-id:history-${domIndex}`, complete: true,
              completionReady: Boolean(message.finalActionInTurnContainer), continuationVisible: false })),
            pageTurnEvidence: { generationInProgress: observationIndex < 3, observedAssistantNodes: 2, continueGeneratingVisible: false },
          }) });
          return nodes;
        }
        if (selector === ASSISTANT_TURN_ANCESTOR_XPATH || selector.startsWith('xpath=ancestor-or-self::section')) {
          const last = activeMessages.at(-1);
          return last?.finalActionInTurnContainer ? messageLocator(last) : scalarLocator();
        }
        if (selector === ASSISTANT_MESSAGE_SELECTOR) return collectionLocator(
          activeMessages.filter((message) => message.role === 'assistant'), sent && observationIndex < 3,
        );
        return scalarLocator();
      }),
    });
    return { page, composer, send, getExact429Emitted: () => exact429Emitted };
  }

  const clock = { now: 100_000 };
  async function runFresh(profile: string, invocationId: string, page: any, existing = false) {
    enqueueBrowserForTurn(mocks, page);
    return runStateLightTurnWithStdoutCapture(runStateLightTurn, [
      '--profile', profile, '--cdp', cdp, '--input', join(root, 'input'),
      '--output', join(root, 'output'), ...(existing ? ['--chat-url', conversationUrl] : ['--new-chat', '--project-url', projectUrl]),
      '--invocation-id', invocationId, '--timeout-ms', '90000', '--poll-ms', '1',
    ]);
  }

  it('refuses two distinct active-cooldown invocations before any CDP target or Page allocation', async () => {
    clock.now = 100_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    const profile = join(root, 'profile');
    const key = configuredProfileKey(profile, cdp);
    const path = join(profileDirs(key).locks, 'state-light-account-cooldown.v1.json');
    publishWitnessedStateLight429(key, clock.now);
    const exactExpiry = JSON.parse(readFileSync(path, 'utf8')).cooldown_until_ms as number;
    expect(exactExpiry).toBe(160_000);

    const ownAttach = await import('./own-target-attach.ts');
    const ui = await import('./ui-adapter.ts');
    const targetTransport = await import('./own-target-cdp-proxy.ts');
    const attach = vi.mocked(ownAttach.attachOwnTarget);
    const loadChrome = vi.mocked(ui.loadChromium);
    const allocate = vi.spyOn(targetTransport, 'createOwnCdpTarget');
    attach.mockClear();
    loadChrome.mockClear();
    // No preallocated fixture Page is enqueued for either invocation:
    // any CDP transport attempt would be an unexpected missing fixture.
    expect(mocks.browserQueue).toHaveLength(0);
    for (const [index, invocationId] of [randomUUID(), randomUUID()].entries()) {
      clock.now += index + 1;
      const { result } = await runStateLightTurnWithStdoutCapture(runStateLightTurn, [
        '--profile', profile, '--cdp', cdp, '--input', join(root, 'input'),
        '--output', join(root, 'refusal-' + index), '--new-chat', '--project-url', projectUrl,
        '--invocation-id', invocationId, '--timeout-ms', '90000',
      ]);
      expect(result).toMatchObject({
        state: 'rate_limit', cause: 'account_cooldown_active', send_count: 0,
      });
      expect(result.send_attempted).not.toBe(true);
      expect(JSON.parse(readFileSync(path, 'utf8')).cooldown_until_ms).toBe(exactExpiry);
    }
    expect(attach).not.toHaveBeenCalled();
    expect(loadChrome).not.toHaveBeenCalled();
    expect(allocate).not.toHaveBeenCalled();
    expect(mocks.browserQueue).toHaveLength(0);
    expect(JSON.parse(readFileSync(path, 'utf8')).cooldown_until_ms).toBe(exactExpiry);
  });

  it('honors a valid earlier shared cooldown before a second fresh navigation', async () => {
    clock.now = 100_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    const profile = join(root, 'profile');
    const invocationId = randomUUID();
    const fixture = freshPage(profile, invocationId, { redirectOnOpen: true });
    publishWitnessedStateLight429(configuredProfileKey(profile, cdp), clock.now);
    const { result } = await runFresh(profile, invocationId, fixture.page);
    expect(fixture.page.goto).not.toHaveBeenCalled();
    expect(fixture.send.click).not.toHaveBeenCalled();
    expect(result).toMatchObject({ state: 'rate_limit', cause: 'account_cooldown_active', send_count: 0 });
  });

  it('allows a usable blank fresh surface despite its sidebar-list 429', async () => {
    clock.now = 100_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    const profile = join(root, 'profile');
    const invocationId = randomUUID();
    const fixture = freshPage(profile, invocationId, { account429OnOpen: true });
    const { result } = await runFresh(profile, invocationId, fixture.page);
    expect(fixture.send.click).toHaveBeenCalledTimes(1);
    expect(result.send_count).toBe(1);
    expect(result.product_wall_diagnostic?.http_status).toBeUndefined();
    expect(readStateLightAccountCooldown(configuredProfileKey(profile, cdp), clock.now).active).toBe(false);
  });

  it('retains an independent unavailable blank-surface failure alongside sidebar 429', async () => {
    clock.now = 100_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    const profile = join(root, 'profile');
    const invocationId = randomUUID();
    const fixture = freshPage(profile, invocationId, { account429OnOpen: true });
    fixture.page.goto.mockImplementation(async () => {
      const request = { method: () => 'GET', url: () => listRequestUrl };
      fixture.page.emit('request', request);
      fixture.page.emit('response', { request: () => request, status: () => 429 });
      throw new Error('navigation failed');
    });
    const { result } = await runFresh(profile, invocationId, fixture.page);
    expect(fixture.send.click).not.toHaveBeenCalled();
    expect(result.cause).toBe('navigation failed');
    expect(result.product_wall_diagnostic?.http_status).toBeUndefined();
    expect(readStateLightAccountCooldown(configuredProfileKey(profile, cdp), clock.now).active).toBe(false);
  });

  it('retains a local blank-surface redirect failure alongside sidebar 429', async () => {
    clock.now = 100_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    const profile = join(root, 'profile');
    const invocationId = randomUUID();
    const fixture = freshPage(profile, invocationId, { redirectOnOpen: true, account429OnOpen: true });
    const { result } = await runFresh(profile, invocationId, fixture.page);
    expect(fixture.send.click).not.toHaveBeenCalled();
    expect(result).toMatchObject({ state: 'ui_contract_mismatch', cause: 'fresh_conversation_surface_unavailable', send_count: 0 });
    expect(readStateLightAccountCooldown(configuredProfileKey(profile, cdp), clock.now).active).toBe(false);
  });

  it.each([true, false])('allows existing-chat Send with exact GET 200 and list 429 (list first: %s)', async (listFirst) => {
    clock.now = 100_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    const profile = join(root, 'profile');
    const invocationId = randomUUID();
    const fixture = freshPage(profile, invocationId, { existing: true, listFirst });
    const { result } = await runFresh(profile, invocationId, fixture.page, true);
    expect(fixture.send.click, JSON.stringify(result)).toHaveBeenCalledTimes(1);
    expect(result.send_count).toBe(1);
    expect(result.state, JSON.stringify(result)).toBe('ok');
    const key = configuredProfileKey(profile, cdp);
    expect(readStateLightAccountCooldown(key, clock.now).active).toBe(false);
    expect(existsSync(join(profileDirs(key).locks, 'state-light-account-cooldown.v1.json'))).toBe(false);
  });

  it.each(['own', 'slash', 'markerless', 'mismatch', 'plain', 'duplicate', 'unreadable', 'pre-dispatch'] as const)(
    'binds only the real onDispatch own Send POST 429 (%s), never resending', async (send429) => {
      clock.now = 100_000;
      vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
      const profile = join(root, 'profile');
      const invocationId = randomUUID();
      const fixture = freshPage(profile, invocationId, { send429 });
      const { result } = await runFresh(profile, invocationId, fixture.page);
      expect(fixture.send.click).toHaveBeenCalledTimes(1);
      expect(result.send_count).toBe(1);
      const eligible = send429 === 'own' || send429 === 'slash';
      const key = configuredProfileKey(profile, cdp);
      expect(readStateLightAccountCooldown(key, clock.now).active).toBe(eligible);
      if (eligible) {
        expect(JSON.parse(readFileSync(join(profileDirs(key).locks, 'state-light-account-cooldown.v1.json'), 'utf8')))
          .toEqual({ cooldown_until_ms: 160_000, last_witness_at_ms: 100_000, backoff_step: 1 });
        expect(result.product_wall_diagnostic).toMatchObject({ wall_kind: 'rate_limit', http_status: 429 });
      }
    },
  );

  it.each(['own', 'markerless'] as const)('retains possible delivery after uncertain %s POST 429 without a second Send', async (send429) => {
    clock.now = 100_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    const profile = join(root, 'profile');
    const invocationId = randomUUID();
    const fixture = freshPage(profile, invocationId, { send429, uncertainSend: true });
    const { result } = await runFresh(profile, invocationId, fixture.page);
    expect(fixture.send.click).toHaveBeenCalledTimes(1);
    const observation = readStateLightTurnObservation(configuredProfileKey(profile, cdp), invocationId);
    if (send429 === 'own') {
      // A witnessed own POST proves one physical Send even when the action throws
      // and no conversation URL/reply is available. HTTP 429 still does not prove delivery.
      expect(result.send_count).toBe(1);
      expect(observation).toMatchObject({
        phase: 'sent_unbound', send_count: 1, send_witness: 'numeric_send_count',
      });
    } else {
      expect(result).toMatchObject({ send_attempted: true, send_count: 0 });
      expect(observation).toMatchObject({ phase: 'dispatching', send_witness: 'none' });
    }
    expect(deriveDelivery({ ...result, resolved_send_count: result.send_count } as any, false))
      .toBe('POSSIBLY_DELIVERED');
    const key = configuredProfileKey(profile, cdp);
    if (send429 === 'own') {
      // The POST 429 is witnessed at the Send boundary, but this deliberately
      // uncertain turn may continue read-only observation past its 60s hold.
      // Expiration must not erase or silently renew the original witness.
      const record = JSON.parse(readFileSync(
        join(profileDirs(key).locks, 'state-light-account-cooldown.v1.json'), 'utf8',
      ));
      expect(record).toEqual({
        cooldown_until_ms: 160_000, last_witness_at_ms: 100_000, backoff_step: 1,
      });
      expect(readStateLightAccountCooldown(key, 100_000).active).toBe(true);
      expect(readStateLightAccountCooldown(key, clock.now).active).toBe(clock.now < 160_000);
    } else {
      expect(readStateLightAccountCooldown(key, clock.now).active).toBe(false);
      expect(existsSync(join(profileDirs(key).locks, 'state-light-account-cooldown.v1.json'))).toBe(false);
    }
  });

  it.each([false, true])('three source pages cannot create/refresh a hold or block a fourth unit (seeded: %s)', async (seeded) => {
    clock.now = 100_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    const profile = join(root, 'profile');
    const key = configuredProfileKey(profile, cdp);
    const path = join(profileDirs(key).locks, 'state-light-account-cooldown.v1.json');
    if (seeded) publishWitnessedStateLight429(key, clock.now);
    const before = seeded ? readFileSync(path, 'utf8') : undefined;
    clock.now += 1_000;
    for (let source = 0; source < 3; source++) {
      const events = new EventEmitter();
      const witness = observeHeldPageConversation429(events, conversationUrl, () => publishWitnessedStateLight429(key, clock.now));
      const request = { method: () => 'GET', url: () => listRequestUrl };
      events.emit('request', request);
      events.emit('response', { request: () => request, status: () => 429 });
      expect(witness.current()).toBeUndefined();
      expect(readStateLightAccountCooldown(key, clock.now).active).toBe(seeded);
      witness.dispose();
      if (!seeded) {
        const invocationId = randomUUID();
        const fixture = freshPage(profile, invocationId, { account429OnOpen: true });
        const { result } = await runFresh(profile, invocationId, fixture.page);
        expect(result.send_count).toBe(1);
      }
    }
    const moduleUrl = new URL('./state-light-turn-base.ts', import.meta.url).href;
    const child = runProcessSync({
      command: process.execPath, args: ['--experimental-strip-types', '--input-type=module', '--eval',
        `import { readStateLightAccountCooldown } from ${JSON.stringify(moduleUrl)};
process.stdout.write(JSON.stringify(readStateLightAccountCooldown(${JSON.stringify(key)}, ${clock.now})));`],
      env: { CHATGPT_BROWSER_TURN_STATE_DIR: root }, inheritParentEnv: true, encoding: 'utf8', timeoutMs: 15_000,
    });
    expect(child.ok, child.stderr || child.error).toBe(true);
    expect(JSON.parse(child.stdout).active).toBe(seeded);
    if (seeded) {
      expect(readFileSync(path, 'utf8')).toBe(before);
      clock.now = 400_000;
      expect(readStateLightAccountCooldown(key, clock.now).active).toBe(false);
    } else expect(existsSync(path)).toBe(false);
    const invocationId = randomUUID();
    const fourth = freshPage(profile, invocationId, { existing: true });
    const { result } = await runFresh(profile, invocationId, fourth.page, true);
    expect(result.send_count).toBe(1);
  });

  it.each(['ready', 'fallback'] as const)(
    'stops a separately awaited composer fill when click witnesses 429 (%s)', async (branch) => {
      const events = new EventEmitter();
      const request = { method: () => 'GET', url: () => exactRequestUrl };
      const fill = vi.fn(async () => undefined);
      const click = vi.fn(async () => {
        events.emit('request', request);
        events.emit('response', { request: () => request, status: () => 429 });
      });
      const composer = scalarLocator({
        count: vi.fn(async () => 1), click, fill,
        evaluate: vi.fn(async () => ({
          visible: branch === 'ready', enabled: true, contentEditable: true,
        })),
      });
      const page = Object.assign(events, { locator: () => composer });
      const witness = observeHeldPageConversation429(page, conversationUrl);
      try {
        const preflight = () => {
          const wall = heldPage429Diagnostic(page);
          if (wall) throw new Error(wall.wall_kind);
        };
        await expect(__testComposerMutation.mutateComposerOrCause(
          page, 'PROMPT', Date.now() + 30_000, undefined, preflight,
        )).rejects.toThrow('conversation_fetch_http_429');
        expect(click).toHaveBeenCalledTimes(1);
        expect(fill).not.toHaveBeenCalled();
      } finally {
        witness.dispose();
      }
    },
  );

  it('binds a same-Page post-Send exact-chat GET 429 only after owned /c/ identity is proven', async () => {
    clock.now = 100_000;
    vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    const profile = join(root, 'profile');
    const invocationId = randomUUID();
    const fixture = freshPage(profile, invocationId, { exact429AfterOwnedSend: true });
    const { result } = await runFresh(profile, invocationId, fixture.page);
    expect(fixture.getExact429Emitted()).toBe(true);
    expect(fixture.send.click).toHaveBeenCalledTimes(1);
    expect(result.send_count).toBe(1);
    expect(result.product_wall_diagnostic).toMatchObject({
      wall_kind: 'conversation_fetch_http_429',
      http_status: 429, status_source: 'owned_page_response',
    });
    expect(readStateLightAccountCooldown(configuredProfileKey(profile, cdp), clock.now).active).toBe(true);
  });
});


// Derived generic ProseMirror subtree; no live DOM capture is claimed.
function inertInlineProseMirrorSurface(text: string): any {
  const editor: any = proseMirrorEditorSurface(text);
  const paragraph = editor.childNodes[0];
  const textLeaf = paragraph?.childNodes[0];
  if (textLeaf?.nodeType !== 3) throw new Error('expected_text_leaf');
  paragraph.childNodes.splice(0, 1, {
    nodeType: 1, tagName: 'SPAN', childNodes: [textLeaf],
    getAttribute: (name: string) => name === 'inert' ? '' : null,
    hasAttribute: (name: string) => name === 'inert',
    get textContent() { return textLeaf.nodeValue; },
  });
  editor.getClientRects = () => [{}];
  editor.getBoundingClientRect = () => ({ width: 280, height: 30 });
  return editor;
}

describe('Issue #2651 lossless composer and one-operation owned-draft clearing', () => {
  function editorFixture(initial: string, editable = true) {
    let content = initial;
    const element: any = {
      isConnected: true, isContentEditable: editable,
      classList: { contains: () => false },
      getAttribute: () => null,
      getClientRects: () => [{}],
      getBoundingClientRect: () => ({ width: 280, height: 30 }),
      get textContent() { return content; },
      set textContent(value: string) { content = value; },
      get innerText() { return content; },
    };
    element.ownerDocument = {
      defaultView: { getComputedStyle: () => ({ display: 'block', visibility: 'visible' }) },
      querySelectorAll: (selector: string) => selector === COMPOSER_SELECTOR ? [element] : [],
    };
    const evaluate = vi.fn(async (callback: (element: unknown, payload?: string) => unknown, payload?: string) =>
      callback(element, payload));
    const page = { locator: () => ({ evaluate }) };
    return { page, evaluate, element, current: () => content, mutate: (value: string) => { content = value; } };
  }

  function visibleProseMirror(text: string) {
    const element: any = proseMirrorEditorSurface(text);
    element.getClientRects = () => [{}];
    element.getBoundingClientRect = () => ({ width: 280, height: 30 });
    return element;
  }

  it('compares every code point and clears only that exact content inside one browser operation', async () => {
    const payload = MARKED_PROMPT + ' \n\n line 2 \t';
    const editor = editorFixture(payload);
    expect(await __testSendDelivery.readLosslessOwnedComposer(
      editor.page.locator(), Date.now() + 2000,
    )).toBe(payload);
    expect(await __testSendDelivery.conditionalClearOwnedComposerDraft(
      editor.page, payload, Date.now() + 2000,
    )).toBe(true);
    expect(editor.current()).toBe('');
    expect(editor.evaluate).toHaveBeenCalledTimes(3);
  });

  it.each(['foreign-draft', 'changed-whitespace', 'non-editable'] as const)(
    'never clears %s when invocation ownership is not exact', async (mode) => {
      const payload = MARKED_PROMPT + '   ';
      const editor = editorFixture(mode === 'foreign-draft' ? 'foreign text'
        : mode === 'changed-whitespace' ? MARKED_PROMPT + '  ' : payload,
      mode !== 'non-editable');
      const before = editor.current();
      expect(await __testSendDelivery.conditionalClearOwnedComposerDraft(
        editor.page, payload, Date.now() + 2000,
      )).toBe(false);
      expect(editor.current()).toBe(before);
    },
  );

  it('requires two agreeing lossless DOM representations, not normalized visual text', async () => {
    const editor = editorFixture(MARKED_PROMPT);
    const inconsistent = { locator: () => ({
      evaluate: async (callback: (element: unknown) => unknown) =>
        callback({ textContent: MARKED_PROMPT, innerText: MARKED_PROMPT.replace('\n\n', '\n') }),
    }) };
    expect(await __testSendDelivery.readLosslessOwnedComposer(
      inconsistent.locator(), Date.now() + 2000,
    )).toBeUndefined();
    editor.mutate(MARKED_PROMPT.replace('\n\n', ' '));
    expect(await __testSendDelivery.readLosslessOwnedComposer(
      editor.page.locator(), Date.now() + 2000,
    )).not.toBe(MARKED_PROMPT);
  });

  // Derived structural replay of the reported empty-p/trailingBreak shape.
  // No authenticated exact-invocation CDP capture is asserted by this fixture.
  it('reconstructs a unique empty ProseMirror p as empty despite innerText newline (#2694)', async () => {
    const element: any = visibleProseMirror('');
    element.childNodes[0].getAttribute = (name: string) => name === 'data-empty-paragraph' ? '' : null;
    element.ownerDocument.querySelectorAll = (selector: string) =>
      selector === COMPOSER_SELECTOR ? [element] : [];
    const composer = { evaluate: async (callback: (element: unknown, arg?: unknown) => unknown, arg?: unknown) =>
      callback(element, arg) };
    expect(element.textContent).toBe('');
    expect(element.innerText).toBe('\n');
    expect(await __testSendDelivery.readLosslessOwnedComposer(composer, Date.now() + 2000)).toBe('');
  });

  it('preserves every interior blank paragraph, space and tab with misleading empty attributes (#2694)', async () => {
    const exact = MARKED_PROMPT + '\n \t\n\nlast';
    const element: any = visibleProseMirror(exact);
    element.childNodes[3].getAttribute = (name: string) => name === 'data-empty-paragraph' ? '' : null;
    element.ownerDocument.querySelectorAll = (selector: string) =>
      selector === COMPOSER_SELECTOR ? [element] : [];
    const composer = { evaluate: async (callback: (element: unknown, arg?: unknown) => unknown, arg?: unknown) =>
      callback(element, arg) };
    expect(await __testSendDelivery.readLosslessOwnedComposer(
      composer, Date.now() + 2000, false, exact.length,
    )).toBe(exact);
    expect(await __testSendDelivery.readLosslessOwnedComposer(
      composer, Date.now() + 2000, false, exact.length - 1,
    )).toBeUndefined();
  });

  it('refuses nested inert ProseMirror bytes for retry, retirement and atomic clear (#2694)', async () => {
    const original = MARKED_PROMPT;
    const editor = inertInlineProseMirrorSurface(original);
    editor.ownerDocument.querySelectorAll = (selector: string) =>
      selector === COMPOSER_SELECTOR ? [editor] : [];
    const composer = {
      count: async () => 1,
      evaluate: async (callback: (element: unknown, argument?: unknown) => unknown, argument?: unknown) =>
        callback(editor, argument),
    };
    const page = { locator: () => composer };
    const deadline = Date.now() + 5_000;
    // Raw DOM textContent joins paragraphs without their structural newlines.
    const beforeDomText = editor.textContent;
    expect(beforeDomText).toBe(original.replace(/\n/gu, ''));
    expect(await __testSendDelivery.readLosslessOwnedComposer(
      composer, deadline, false, original.length,
    )).toBeUndefined();
    expect(await __testSendDelivery.readRetirementComposer(
      page, original, deadline,
    )).toBe('composer_unknown');
    expect(await __testSendDelivery.conditionalClearOwnedComposerDraft(
      page, original, deadline,
    )).toBe(false);
    expect(editor.textContent).toBe(beforeDomText);
  });

  // Captured 2026-10-24T00:56:54Z from the pinned original Page (target
  // 53FA1BE4, LeoPoker conversation 6adc007a, invocation
  // issue402-fix-remaining-20261024-042fb419-ae01-4dfd-93c8-c8a6da734513), 16s
  // after its composer_unknown cleanup refusal. Both editors matched
  // COMPOSER_SELECTOR; the second sat in a Workspace-* subtree under
  // display:none (box 0x0) with this sanitized outerHTML:
  //   <div contenteditable="true" role="textbox" class="ProseMirror">
  //     <p data-empty-paragraph="true" data-placeholder="Ask ChatGPT" class="placeholder">
  //       <br class="ProseMirror-trailingBreak"></p></div>
  it.each([
    { peer: 'captured unrendered empty', rects: 0, child: 'trailing-break', expected: 'empty' },
    { peer: 'unrendered draft', rects: 0, child: 'text', expected: 'composer_unknown' },
    { peer: 'unrendered image', rects: 0, child: 'image', expected: 'composer_unknown' },
    { peer: 'unrendered double break', rects: 0, child: 'double-break', expected: 'composer_unknown' },
    { peer: 'rendered empty', rects: 1, child: 'trailing-break', expected: 'composer_unknown' },
  ] as const)('retirement reads past a $peer peer editor as $expected (#2694 follow-up)', async ({ rects, child, expected }) => {
    const node = (tagName: string, childNodes: any[], attributes: Record<string, string> = {}): any => ({
      nodeType: 1, tagName, childNodes,
      classList: { contains: (name: string) => (attributes.class ?? '').split(' ').includes(name) },
      getAttribute: (name: string) => attributes[name] ?? null,
      get textContent(): string {
        return childNodes.map((item) => item.nodeType === 3 ? item.nodeValue : item.textContent).join('');
      },
    });
    const editorAttributes = { contenteditable: 'true', role: 'textbox', class: 'ProseMirror' };
    const element: any = visibleProseMirror('');
    element.getAttribute = (name: string) => (editorAttributes as Record<string, string>)[name] ?? null;
    const trailingBreak = () => node('BR', [], { class: 'ProseMirror-trailingBreak' });
    const peer = node('DIV', [node('P', child === 'text' ? [{ nodeType: 3, nodeValue: 'hidden draft' }]
      : child === 'image' ? [node('IMG', [], { src: 'data:,' })]
        : child === 'double-break' ? [trailingBreak(), trailingBreak()] : [trailingBreak()],
    { 'data-empty-paragraph': 'true', 'data-placeholder': 'Ask ChatGPT', class: 'placeholder' })], editorAttributes);
    peer.getClientRects = () => Array.from({ length: rects }, () => ({}));
    // The attribute part of COMPOSER_SELECTOR, evaluated per node instead of
    // returning both editors unconditionally.
    const matchesComposer = (candidate: any) => candidate.getAttribute('id') === 'prompt-textarea'
      || (candidate.getAttribute('contenteditable') === 'true' && candidate.getAttribute('role') === 'textbox'
        && !candidate.classList.contains('cm-content'));
    expect(COMPOSER_SELECTOR).toContain('[contenteditable="true"][role="textbox"]');
    const matched = [peer, element].filter(matchesComposer);
    expect(matched).toHaveLength(2);
    element.ownerDocument.querySelectorAll = (selector: string) => selector === COMPOSER_SELECTOR ? matched : [];
    const nth = (index: number) => ({
      evaluate: async (callback: (element: unknown, arg?: unknown) => unknown, arg?: unknown) =>
        callback(matched[index], arg),
    });
    const page = { locator: () => ({ count: async () => matched.length, nth }) };
    expect(await __testSendDelivery.readRetirementComposer(page, undefined, Date.now() + 2000)).toBe(expected);
  });

  it.each(['unknown-child', 'hidden', 'duplicate-editor', 'mixed-root'] as const)(
    'refuses structurally unproven owned ProseMirror subtree: %s (#2694)', async (kind) => {
      const element: any = visibleProseMirror(MARKED_PROMPT);
      if (kind === 'unknown-child') element.childNodes[0].childNodes.push({
        nodeType: 1, tagName: 'SCRIPT', childNodes: [], getAttribute: () => null,
      });
      if (kind === 'hidden') {
        const original = element.childNodes[0].getAttribute;
        element.childNodes[0].getAttribute = (name: string) =>
          name === 'aria-hidden' ? 'true' : original(name);
      }
      if (kind === 'mixed-root') element.childNodes.push({ nodeType: 3, nodeValue: 'foreign' });
      element.ownerDocument.querySelectorAll = (selector: string) =>
        selector === COMPOSER_SELECTOR ? kind === 'duplicate-editor' ? [element, {}] : [element] : [];
      const composer = { evaluate: async (callback: (element: unknown, arg?: unknown) => unknown, arg?: unknown) =>
        callback(element, arg) };
      expect(await __testSendDelivery.readLosslessOwnedComposer(
        composer, Date.now() + 2000, false, MARKED_PROMPT.length + 100,
      )).toBeUndefined();
    },
  );

  it.each(['aria-hidden', 'inert', 'display-none', 'hidden-attribute', 'zero-rect', 'zero-width', 'zero-height'] as const)(
    'refuses exact owned draft under %s ancestor or unusable editor box (#2694)',
    async (kind) => {
      const owned = MARKED_PROMPT;
      const structured = visibleProseMirror(owned);
      const fallback = editorFixture(owned);
      const ancestors = (element: any) => {
        const ancestor: any = {
          parentElement: null,
          getAttribute: (name: string) => kind === 'aria-hidden' && name === 'aria-hidden' ? 'true'
            : kind === 'hidden-attribute' && name === 'hidden' ? '' : null,
          hasAttribute: (name: string) => kind === 'inert' && name === 'inert',
        };
        element.parentElement = ancestor;
        element.getClientRects = () => kind === 'zero-rect' ? [] : [{}];
        element.getBoundingClientRect = () => ({
          width: kind === 'zero-width' ? 0 : 280, height: kind === 'zero-height' ? 0 : 30,
        });
        element.ownerDocument.defaultView.getComputedStyle = (node: any) => ({
          display: node === ancestor && kind === 'display-none' ? 'none' : 'block',
          visibility: 'visible',
        });
      };
      ancestors(structured);
      ancestors(fallback.element);
      structured.ownerDocument.querySelectorAll = (selector: string) =>
        selector === COMPOSER_SELECTOR ? [structured] : [];
      const composer = {
        evaluate: async (cb: (element: unknown, args?: unknown) => unknown, args?: unknown) =>
          cb(structured, args),
      };
      expect(await __testSendDelivery.readLosslessOwnedComposer(
        composer, Date.now() + 2_000, false, owned.length,
      )).toBeUndefined();
      expect(await __testSendDelivery.readLosslessOwnedComposer(
        fallback.page.locator(), Date.now() + 2_000, false, owned.length,
      )).toBeUndefined();
      expect(await __testSendDelivery.conditionalClearOwnedComposerDraft(
        fallback.page, owned, Date.now() + 2_000,
      )).toBe(false);
      expect(fallback.current()).toBe(owned);
    },
  );

  it('never performs a server check without an exact held owned URL and complete baseline', async () => {
    const get = vi.fn();
    const page = {
      url: () => 'https://chatgpt.com/c/00000000-0000-4000-8000-000000000000',
      evaluate: get,
    };
    const result = await __testSendDelivery.observeExistingServerCheckedRecovery({
      page, browser: {}, composer: {},
      targetChatUrl: 'https://chatgpt.com/c/11111111-1111-4111-8111-111111111111',
      markedPayload: MARKED_PROMPT, marker: MARKER,
      heldWitness: undefined,
      deadlineMs: Date.now() + 36000,
    });
    expect(result).toBe('unproven');
    expect(get).not.toHaveBeenCalled();
  });
});


describe('Issue #2651 integrated held-Page server-checked recovery and delivery promotion', () => {
  const cdp = 'http://127.0.0.1:9222';
  const uuid = '26512651-2651-4651-8651-265126512651';
  const chatUrl = 'https://chatgpt.com/c/' + uuid;
  type Case = 'negative' | 'positive' | 'incomplete' | 'paginated' | 'get429'
    | 'changed-composer' | 'hidden-parent' | 'inert-inline' | 'pre-actionability-budget' | 'late-positive'
    | 'overslept-poll' | 'reused-page' | 'late-assistant' | 'post-guard-whitespace'
    | 'post-guard-space' | 'post-guard-tab' | 'post-guard-blank' | 'post-guard-boundary'
    | 'affirmative-finalized' | 'affirmative-late-stop' | 'affirmative-late-draft';
  let root: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'opk-2651-connected-'));
    vi.stubEnv('CHATGPT_BROWSER_TURN_STATE_DIR', root);
    mocks.verifyProfile.mockResolvedValue({ state: 'verified' });
  });
  afterEach(() => {
    vi.restoreAllMocks();
    vi.unstubAllEnvs();
    mocks.browserQueue.length = 0;
    rmSync(root, { recursive: true, force: true });
  });

  async function connectedTurn(kind: Case, corruption?: {
    content: 'joined-marker' | 'marker-content' | 'middle-content' | 'truncated-tail'
      | 'extra-space' | 'inserted-tab' | 'blank-paragraph' | 'line-boundary';
    when: 'after-click' | 'after-proof-read';
  }) {
    if (corruption) {
      const { readStableInput } = await import('./input.ts');
      vi.mocked(readStableInput).mockReturnValueOnce(stableTurnInput('keep separate words\n  indented line'));
    }
    const profile = join(root, 'profile');
    const invocationId = randomUUID();
    let now = 100_000;
    let draft = '';
    let clickCount = 0;
    let retryTailReads = 0;
    let injectedRetryCorruption = false;
    const corruptDraft = () => {
      draft = corruption?.content === 'joined-marker' ? draft.replace('\n\n', '')
        : corruption?.content === 'marker-content' ? draft.replace('OPKTURNV1', 'OTHER-TURN')
          : corruption?.content === 'middle-content' ? draft.replace('indented', 'different')
            : corruption?.content === 'extra-space' ? draft.replace('separate words', 'separate  words')
              : corruption?.content === 'inserted-tab' ? draft.replace('separate words', 'separate\twords')
                : corruption?.content === 'blank-paragraph' ? draft.replace('\n  indented', '\n\n  indented')
                  : corruption?.content === 'line-boundary' ? draft.replace('words\n', 'words \n')
                    : draft.slice(0, -1);
      injectedRetryCorruption = true;
    };
    let firstClickAt = -1;
    let explicitGetAt = -1;
    let injectedNaturalPositive = false;
    let oversleptPoll = false;
    let sawRecoveryLosslessRead = false;
    let sawTransientGenerationDuringStall = false;
    let appendedLateAssistant = false;
    let injectedWhitespaceMutation = false;
    let observedReusedNegativeGet = false;
    let injectedLateActivity = false;
    let stopVisible = false;
    let closed = false;
    const pageEvents = new EventEmitter();
    const calls: Array<{ url: string; header?: string }> = [];
    const prior = [
      { role: 'user' as const, text: 'historical user question', finalActionInTurnContainer: false },
      { role: 'assistant' as const, text: 'historical answer', finalActionInTurnContainer: true },
    ];
    const historic = Object.assign(collectionLocator(prior), {
      evaluateAll: vi.fn(async () => ({
        rows: prior.map((message, index) => ({
          role: message.role, text: renderedAssistantText(message), domIndex: index,
          key: 'data-message-id:2651-historical-' + index, complete: true,
          completionReady: message.role === 'assistant', continuationVisible: false,
        })),
        pageTurnEvidence: {
          generationInProgress: false,
          observedAssistantNodes: prior.filter((item) => item.role === 'assistant').length,
          continueGeneratingVisible: false,
        },
      })),
    });
    const composer = scalarLocator({
      count: vi.fn(async () => 1),
      click: vi.fn(async () => undefined),
      fill: vi.fn(async (value: string) => { draft = value; }),
      innerText: vi.fn(async () => {
        // The final normalized guard runs after the successful GET, after the
        // preceding lossless read. Mutation here must veto a second click.
        if (kind.startsWith('post-guard-') && calls.length === 1
          && clickCount === 1 && !injectedWhitespaceMutation) {
          injectedWhitespaceMutation = true;
          const rewrittenBoundary = kind === 'post-guard-whitespace' ? '\n'
            : kind === 'post-guard-space' ? '\n\n '
              : kind === 'post-guard-tab' ? '\n\n\t'
                : kind === 'post-guard-blank' ? '\n\n\n' : ' \n';
          draft = draft.replace('\n\n', rewrittenBoundary);
        }
        const visible = draft;
        if (corruption?.when === 'after-proof-read' && clickCount === 1
          && now >= firstClickAt + 5_000 && ++retryTailReads === 2 && !injectedRetryCorruption) {
          corruptDraft();
        }
        return visible;
      }),
      textContent: vi.fn(async () => draft),
      evaluate: vi.fn(async (callback: (element: unknown, arg?: unknown) => unknown, args?: unknown, options?: { timeout?: number }) => {
        if (options?.timeout !== undefined) return true; // Older readiness adapter.
        const element: any = {
          get textContent() { return draft; },
          set textContent(value: string) { draft = value; },
          get innerText() { return draft; },
          isConnected: true, isContentEditable: true,
          getAttribute: () => null,
          classList: { contains: () => false },
          getClientRects: () => [{}],
          getBoundingClientRect: () => ({ width: 280, height: 30 }),
          parentElement: clickCount === 1 && kind === 'hidden-parent'
            ? { parentElement: null, getAttribute: (name: string) => name === 'aria-hidden' ? 'true' : null,
              hasAttribute: () => false }
            : null,
        };
        element.ownerDocument = {
          defaultView: {
            location: { get href() { return chatUrl; } },
            getComputedStyle: () => ({ display: 'block', visibility: 'visible' }),
          },
          querySelectorAll: (selector: string) => selector === COMPOSER_SELECTOR ? [element] : [],
        };
        // After the first attempted action, an inert inline wrapper must not
        // become exact retry authority despite unchanged marked literal bytes.
        const activeEditor = clickCount === 1 && kind === 'inert-inline'
          ? inertInlineProseMirrorSurface(draft) : element;
        if (activeEditor !== element) {
          activeEditor.ownerDocument = element.ownerDocument;
          activeEditor.ownerDocument.querySelectorAll = (selector: string) =>
            selector === COMPOSER_SELECTOR ? [activeEditor] : [];
        }
        const value = callback(activeEditor, args);
        if (clickCount === 1 && kind === 'overslept-poll'
          && (args === undefined || args === COMPOSER_SELECTOR
            || (typeof args === 'object' && args !== null && 'maxChars' in args))) {
          sawRecoveryLosslessRead = true;
        }
        return value;
      }),
    });
    const history = (text: string) => ({
      // Missing completeness evidence is distinct from an explicitly
      // paginated history; neither permits a marker-negative re-click.
      has_more: kind === 'paginated' ? true : kind === 'incomplete' ? undefined : false,
      current_node: 'user-one',
      mapping: {
        root: { parent: null, message: null },
        'user-one': { parent: 'root', message: {
          author: { role: 'user' }, content: { content_type: 'text', parts: [text] },
        } },
      },
    });
    const emitGet = (url: string, header: string | undefined, text: string, status: number) => {
      const request = {
        method: () => 'GET', url: () => url,
        headers: () => header ? { 'x-opk-recovery-invocation': header } : {},
      };
      pageEvents.emit('request', request);
      pageEvents.emit('response', {
        request: () => request, status: () => status,
        finished: async () => null, json: async () => history(text),
      });
    };
    const sendButton = scalarLocator({
      count: vi.fn(async () => 1),
      click: vi.fn(async () => {
        clickCount++;
        if (firstClickAt < 0) firstClickAt = now;
        if (clickCount === 1 && corruption?.when === 'after-click') corruptDraft();
        if (kind === 'reused-page' && !observedReusedNegativeGet) {
          // Even a complete matching-UUID marker-negative GET from passive
          // Page traffic cannot turn a created:false target into retry authority.
          observedReusedNegativeGet = true;
          emitGet('https://chatgpt.com/backend-api/conversations/' + uuid,
            undefined, 'old user text', 200);
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        }
        // A late external Stop or draft after the second disabled-click attempt
        // must retain the possibly-sent original, never certify not_sent.
        if ((kind === 'affirmative-late-stop' || kind === 'affirmative-late-draft')
          && clickCount === 2 && !injectedLateActivity) {
          injectedLateActivity = true;
          if (kind === 'affirmative-late-stop') stopVisible = true;
          else draft = 'FOREIGN SHARED DRAFT AFTER CLEAR';
        }
        if ((kind === 'pre-actionability-budget' && clickCount === 1)
          || kind === 'affirmative-finalized'
          || kind === 'affirmative-late-stop' || kind === 'affirmative-late-draft') {
          const error = Object.assign(new Error([
            'locator.click: Timeout 5000ms exceeded', 'Call log:',
            '  - waiting for element to be visible, enabled and stable',
            '  - element is not enabled',
          ].join('\n')), { name: 'TimeoutError' });
          throw error;
        }
        throw new Error('synthetic ambiguous Send action');
      }),
    });
    const evaluate = vi.fn(async (callback: (details: unknown) => Promise<void>, details?: { uuid?: string; marker?: string }) => {
      if (!details?.uuid) return undefined; // Pre-Send alert marking.
      const priorFetch = globalThis.fetch;
      const fetchOnHeldPage = vi.fn(async (resource: unknown, options?: { headers?: Record<string, string> }) => {
        const url = new URL(String(resource), 'https://chatgpt.com').toString();
        calls.push({ url, header: options?.headers?.['x-opk-recovery-invocation'] });
        explicitGetAt = now;
        emitGet(url, options?.headers?.['x-opk-recovery-invocation'],
          kind === 'positive' ? details.marker! : 'old user text', kind === 'get429' ? 429 : 200);
        return { arrayBuffer: async () => new ArrayBuffer(0) };
      });
      // Execute the real Page-origin callback against an in-memory same-Page
      // transport. The existing held witness receives its request/response events.
      (globalThis as any).fetch = fetchOnHeldPage;
      try { await callback(details); }
      finally { globalThis.fetch = priorFetch; }
      await Promise.resolve();
      await Promise.resolve();
      await Promise.resolve();
      return undefined;
    });
    const page = Object.assign(pageEvents, {
      __fakeBrowserGptPage: true,
      url: vi.fn(() => chatUrl), isClosed: vi.fn(() => closed),
      goto: vi.fn(async () => undefined), close: vi.fn(async () => { closed = true; }),
      waitForTimeout: vi.fn(async (ms: number) => {
        if (kind === 'overslept-poll' && sawRecoveryLosslessRead && !oversleptPoll) {
          // The event loop misses generation and its completion while asleep.
          // A quiet final DOM/negative GET must not turn this into an idle settle.
          oversleptPoll = true;
          sawTransientGenerationDuringStall = true;
          now += ms + 30_500;
        } else now += ms;
        if (kind === 'late-assistant' && clickCount === 1 && !appendedLateAssistant
          && now >= firstClickAt + 10_000) {
          appendedLateAssistant = true;
          prior.push({ role: 'assistant', text: 'new completed answer during settle', finalActionInTurnContainer: true });
        }
        if (kind === 'changed-composer' && clickCount === 1 && now >= firstClickAt + 10_000) {
          draft += ' ';
        }
        if (kind === 'late-positive' && clickCount === 2 && !injectedNaturalPositive) {
          injectedNaturalPositive = true;
          const marker = /^OPKTURNV1[0-9a-f]{32}/u.exec(draft)?.[0];
          if (marker) emitGet('https://chatgpt.com/backend-api/conversations/' + uuid, undefined, marker, 200);
          await Promise.resolve();
          await Promise.resolve();
          await Promise.resolve();
        }
      }),
      evaluate, getByText: vi.fn(() => scalarLocator()), getByRole: vi.fn(() => scalarLocator()),
      locator: vi.fn((selector: string) => {
        if (selector === COMPOSER_SELECTOR) return composer;
        if (selector === SEND_BUTTON_SELECTOR) return sendButton;
        if (selector === RENDERED_STOP_BUTTON_SELECTOR) return scalarLocator({
          count: vi.fn(async () => stopVisible ? 1 : 0),
          isVisible: vi.fn(async () => stopVisible),
        });
        if (selector === MESSAGE_NODE_SELECTOR) return historic;
        if (selector === USER_MESSAGE_SELECTOR) return collectionLocator([prior[0]!]);
        if (selector === ASSISTANT_MESSAGE_SELECTOR) return collectionLocator([prior[1]!]);
        if (selector === ASSISTANT_TURN_ANCESTOR_XPATH || selector.startsWith('xpath=ancestor-or-self::section')) {
          return messageLocator(prior[1]!);
        }
        if (selector === RENDERED_CONVERSATION_TURN_SECTION_SELECTOR) return scalarLocator({
          last: () => scalarLocator({ turnActionButtons: true }),
        });
        return scalarLocator();
      }),
    });
    const harness = enqueueBrowserForTurn(mocks, page);
    // Default to an invocation-created target; a URL-matched existing target
    // is a separate created:false negative-control case, not retry authority.
    if (kind === 'reused-page') Object.assign(harness.context, { pages: () => [page] });
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    try {
      const outcome = await runStateLightTurnWithStdoutCapture(runStateLightTurn, [
        '--profile', profile, '--cdp', cdp, '--input', join(root, 'prompt'),
        '--output', join(root, 'reply'), '--chat-url', chatUrl,
        '--invocation-id', invocationId, '--timeout-ms', '120000', '--poll-ms', '1',
      ]);
      return {
        ...outcome, click: sendButton.click, evaluate, calls, firstClickAt,
        explicitGetAt, getClock: () => now, getDraft: () => draft,
        injectedNaturalPositive, oversleptPoll, sawTransientGenerationDuringStall,
        appendedLateAssistant, injectedWhitespaceMutation, injectedLateActivity,
        isStopVisible: () => stopVisible,
        injectedRetryCorruption,
        observedReusedNegativeGet,
        close: page.close,
        observation: readStateLightTurnObservation(configuredProfileKey(profile, cdp), invocationId),
      };
    } finally {
      clock.mockRestore();
    }
  }

  it.each([
    ['negative', 2, 1], ['positive', 1, 1], ['incomplete', 1, 1],
    ['paginated', 1, 1], ['get429', 1, 1], ['changed-composer', 1, 0],
    ['hidden-parent', 1, 0], ['inert-inline', 1, 0],
    ['pre-actionability-budget', 2, 0], ['late-positive', 2, 1],
    ['overslept-poll', 1, 0], ['reused-page', 1, 0],
    ['late-assistant', 1, 0], ['post-guard-whitespace', 1, 1],
    ['post-guard-space', 1, 1], ['post-guard-tab', 1, 1],
    ['post-guard-blank', 1, 1], ['post-guard-boundary', 1, 1],
  ] as const)('guards full held-Page GET and one shared repeat: %s', async (kind, clicks, explicitGets) => {
    const t = await connectedTurn(kind);
    expect(t.click).toHaveBeenCalledTimes(clicks);
    expect(t.calls).toHaveLength(explicitGets);
    if (explicitGets === 1) {
      expect(t.calls[0]).toEqual({
        url: 'https://chatgpt.com/backend-api/conversations/' + uuid,
        header: expect.stringMatching(/^OPKTURNV1[0-9a-f]{32}$/u),
      });
      expect(t.explicitGetAt - t.firstClickAt).toBeGreaterThanOrEqual(30_000);
      expect(t.evaluate).toHaveBeenCalledWith(expect.any(Function), {
        uuid, marker: expect.stringMatching(/^OPKTURNV1[0-9a-f]{32}$/u),
      });
    }
    // Even two ambiguous actions never grant a third Send or terminal not_sent.
    expect(t.click).not.toHaveBeenCalledTimes(3);
    expect(t.observation.phase).not.toBe('not_sent');
    if (kind === 'negative') {
      expect(t.result).toMatchObject({ send_count: 0, send_attempted: true, state: 'observation_uncertain' });
      expect(deriveDelivery({ ...t.result, resolved_send_count: t.result.send_count } as any, false))
        .toBe('POSSIBLY_DELIVERED');
    }
    if (kind === 'positive' || kind === 'late-positive') {
      expect(t.result.send_count).toBe(1);
      expect(t.observation).toMatchObject({ phase: 'sent_unharvested', send_count: 1 });
    }
    if (kind === 'late-positive') expect(t.injectedNaturalPositive).toBe(true);
    if (kind === 'overslept-poll') {
      expect(t.oversleptPoll).toBe(true);
      expect(t.sawTransientGenerationDuringStall).toBe(true);
    }
    if (kind === 'late-assistant') expect(t.appendedLateAssistant).toBe(true);
    if (kind === 'reused-page') expect(t.observedReusedNegativeGet).toBe(true);
    if (kind.startsWith('post-guard-')) expect(t.injectedWhitespaceMutation).toBe(true);
    if (kind === 'inert-inline' || kind === 'reused-page' || kind === 'late-assistant'
      || kind === 'overslept-poll' || kind.startsWith('post-guard-')) {
      expect(t.close).not.toHaveBeenCalled();
      expect(t.observation.phase).not.toBe('not_sent');
    }
  });

  it.each((['joined-marker', 'marker-content', 'middle-content', 'truncated-tail'] as const).flatMap((content) =>
    (['after-click', 'after-proof-read'] as const).map((when) => ({ content, when })),
  ))('vetoes an existing-chat retry with $content corruption $when (#2669)', async (corruption) => {
    const t = await connectedTurn('pre-actionability-budget', corruption);
    expect(t.injectedRetryCorruption).toBe(true);
    expect(t.click).toHaveBeenCalledTimes(1);
    expect(t.result.send_count).toBe(0);
    expect(t.calls).toHaveLength(0);
    expect(t.close).not.toHaveBeenCalled();
  });

  it.each((['extra-space', 'inserted-tab', 'blank-paragraph', 'line-boundary'] as const)
    .map((content) => ({ content, when: 'after-click' as const })))(
    'rejects $content after positive first-click non-dispatch despite intact marker and normalized draft (#2694)',
    async (corruption) => {
      const t = await connectedTurn('pre-actionability-budget', corruption);
      expect(t.injectedRetryCorruption).toBe(true);
      expect(t.click).toHaveBeenCalledTimes(1);
      expect(t.result.send_count).toBe(0);
      expect(t.calls).toHaveLength(0);
      expect(t.close).not.toHaveBeenCalled();
    },
  );

  it('does not treat affirmative disabled-click timeouts as never-attempted not_sent (#2685 r04)', async () => {
    const t = await connectedTurn('affirmative-finalized');
    expect(t.click).toHaveBeenCalledTimes(2);
    expect(t.calls).toHaveLength(0);
    // A timed-out attempted click is not the prepared -> not_sent row, even
    // when Playwright logged only disabled/pre-actionability operations.
    expect(t.close).not.toHaveBeenCalled();
    expect(t.getDraft()).toMatch(/^OPKTURNV1[0-9a-f]{32}\n\n/u);
    expect(t.result).toMatchObject({
      state: 'observation_uncertain', send_count: 0, send_attempted: true,
    });
    expect(t.observation.phase).toBe('dispatching');
  });

  it.each(['affirmative-late-stop', 'affirmative-late-draft'] as const)(
    'preserves a created Page when %s arrives after the second attempted action', async (kind) => {
      const t = await connectedTurn(kind);
      expect(t.injectedLateActivity).toBe(true);
      expect(t.click).toHaveBeenCalledTimes(2);
      expect(t.close).not.toHaveBeenCalled();
      expect(t.observation.phase).not.toBe('not_sent');
      expect(t.result.send_attempted).toBe(true);
      if (kind === 'affirmative-late-stop') expect(t.isStopVisible()).toBe(true);
      else expect(t.getDraft()).toBe('FOREIGN SHARED DRAFT AFTER CLEAR');
    },
  );
});

describe('composer selector scope (#2694 follow-up)', () => {
  // Tiny generic matcher for the selector's own grammar: comma groups of
  // `#id` or `[attr="v"]` compounds with `:not(.cls)` / `:not([attr] *)` clauses.
  type FakeEl = { id?: string; attrs: Record<string, string>; parent?: FakeEl };
  const hasAttr = (el: FakeEl, token: string) => {
    const m = /^\[([\w-]+)(?:="([^"]*)")?\]$/u.exec(token)!;
    return m[1]! in el.attrs && (m[2] === undefined || el.attrs[m[1]!] === m[2]);
  };
  const matches = (el: FakeEl, selector: string): boolean => selector.split(/,\s*/u).some((group) => {
    const nots = [...group.matchAll(/:not\(([^()]*(?:\([^()]*\))?[^()]*)\)/gu)].map((m) => m[1]!);
    const base = group.replace(/:not\(([^()]*(?:\([^()]*\))?[^()]*)\)/gu, '').trim();
    const idMatch = /^#([\w-]+)$/u.exec(base);
    const positive = idMatch ? el.id === idMatch[1] : (base.match(/\[[^\]]+\]/gu) ?? []).every((t) => hasAttr(el, t));
    if (!positive) return false;
    return nots.every((clause) => {
      if (clause.startsWith('.')) return !(el.attrs.class ?? '').split(/\s+/u).includes(clause.slice(1));
      const ancestorToken = clause.replace(/\s*\*$/u, '');
      for (let a = el.parent; a; a = a.parent) if (hasAttr(a, ancestorToken)) return false;
      return true;
    });
  });

  it('matches the real composer but not a CodeMirror code editor inside a message', () => {
    const unit: FakeEl = { attrs: { 'data-chatgpt-search-unit-key': 'fallback-turn-0:2:assistant' } };
    const block: FakeEl = { attrs: { 'data-code-block': 'true' }, parent: unit };
    const cm: FakeEl = {
      attrs: { contenteditable: 'true', role: 'textbox', class: 'cm-content', 'aria-label': 'Edit code' },
      parent: block,
    };
    const composer: FakeEl = {
      attrs: { contenteditable: 'true', role: 'textbox', class: 'ProseMirror', 'aria-label': 'Ask ChatGPT' },
    };
    const promptTextarea: FakeEl = { id: 'prompt-textarea', attrs: {} };
    expect(matches(cm, COMPOSER_SELECTOR)).toBe(false);
    expect(matches({ ...cm, attrs: { ...cm.attrs, class: '' } }, COMPOSER_SELECTOR)).toBe(false);
    expect(matches(composer, COMPOSER_SELECTOR)).toBe(true);
    expect(matches(promptTextarea, COMPOSER_SELECTOR)).toBe(true);
  });
});

// Issue #2718: PR-author SENDING claim, final same-PR scan and author effect.
// A fake /proc reader stands in for Linux process identity; locators, receipts,
// terminal envelopes and observation records are the real on-disk shapes.
function prAuthorRaceFixture() {
  const root = mkdtempSync(join(tmpdir(), 'opk-2718-'));
  const terminalRoot = join(root, 'term');
  vi.stubEnv('CHATGPT_BROWSER_TURN_STATE_DIR', join(root, 'state'));
  vi.stubEnv('OPK_FM_LONG_CHILD_TEST_GATE', 'fixture-root-v1');
  vi.stubEnv('OPK_FM_LONG_CHILD_TEST_TERMINAL_ROOT', terminalRoot);
  mkdirSync(join(terminalRoot, 'browser-gpt-receipts'), { recursive: true, mode: 0o700 });
  const profile = join(root, 'profile');
  const cdp = 'http://127.0.0.1:9222';
  const profileKey = configuredProfileKey(profile, cdp);
  const binding: PrAuthorBinding = { repo: 'acme/widgets', pr: 7 };
  const procs = new Map<number, { argv: string[]; startMs: number }>();
  const reader: PrAuthorProcessReader = {
    cmdline: (pid) => procs.get(pid)?.argv,
    startTimeMs: (pid) => procs.get(pid)?.startMs,
  };
  let nextPid = 40_000;
  let physicalSends = 0;
  const worktree = join(root, 'worktree');
  mkdirSync(worktree);
  const turnArgv = (id: string, bound: PrAuthorBinding | undefined, turnProfile: string, timeoutMs: number) => [
    PR_AUTHOR_CANONICAL_ENTRY, 'turn', '--invocation-id', id, '--profile', turnProfile, '--cdp', cdp,
    '--timeout-ms', String(timeoutMs), ...(bound ? ['--repo', bound.repo, '--pr', String(bound.pr)] : []),
  ];
  const launch = (id: string, options: {
    startedAt?: number; processStartMs?: number; binding?: PrAuthorBinding | null; admit?: boolean;
    profile?: string; childCwd?: string; timeoutMs?: number;
  } = {}) => {
    const launcherPid = nextPid++;
    const startedAt = options.startedAt ?? Date.now();
    const bound = options.binding === null ? undefined : options.binding ?? binding;
    const turnProfile = options.profile ?? profile;
    const turnProfileKey = configuredProfileKey(turnProfile, cdp);
    const timeoutMs = options.timeoutMs ?? 600_000;
    procs.set(launcherPid, {
      argv: ['node', '--experimental-strip-types', PR_AUTHOR_CANONICAL_LAUNCHER, 'launch',
        '--invocation-id', id, '--profile', turnProfile, '--cdp', cdp,
        '--child-command', 'node', '--', '--experimental-strip-types', ...turnArgv(id, bound, turnProfile, timeoutMs)],
      startMs: options.processStartMs ?? startedAt - 250,
    });
    const receipt = join(terminalRoot, id + '.receipt.json');
    const envelope = join(terminalRoot, id + '.terminal.json');
    const identity = { run_identity: 'run-' + id, attempt_identity: 'attempt-' + id };
    writeFileSync(receipt, JSON.stringify({
      schema: 'flow-manager-long-running-child-handoff/v1', ...identity,
      launcher_started_at: new Date(startedAt).toISOString(),
      handoff_committed_at: new Date(startedAt).toISOString(),
      completion_mode: 'browser-turn-result-v1', invocation_id: id, launcher_pid: launcherPid,
      ...(options.childCwd ? { child_cwd: options.childCwd } : {}),
    }));
    writeFileSync(join(terminalRoot, 'browser-gpt-receipts',
      createHash('sha256').update(id, 'utf8').digest('hex') + '.json'), JSON.stringify({
      schema: 'flow-manager-long-running-child-locator/v1', invocation_id: id, ...identity,
      handoff_receipt_path: receipt, terminal_envelope_path: envelope,
    }));
    if (options.admit !== false) {
      admitStateLightTurnObservation({ profileKey: turnProfileKey, invocationId: id, marker: 'OPKTURNV1' + id });
    }
    return {
      id,
      launcherPid,
      profileKey: turnProfileKey,
      startedAt,
      terminate: () => writeFileSync(envelope, JSON.stringify({
        schema: 'flow-manager-long-running-child-terminal/v1', ...identity,
      })),
      killLauncher: () => { procs.delete(launcherPid); },
      /** The surviving detached child is this test process (bind records owner_pid). */
      survivingChild: (startMs = Date.now()) => {
        procs.set(process.pid, {
          argv: ['node', '--experimental-strip-types', ...turnArgv(id, bound, turnProfile, timeoutMs)], startMs,
        });
        bindStateLightOwnedTarget({
          profileKey: turnProfileKey, invocationId: id, targetId: 'target-' + id, created: true, cdp,
          initialRoute: 'https://chatgpt.com/',
        });
      },
    };
  };
  // The PRE-SEND order of the production gate: persist SENDING, then final scan.
  const claim = (id: string, key = profileKey) => transitionStateLightTurnObservation({
    profileKey: key, invocationId: id, phase: 'sending', reason: 'pr_author_send_claim:acme/widgets#7',
  });
  const finalScan = (id: string, nowMs?: number, key = profileKey) => findOtherPrAuthorHolder({
    binding, profileKey: key, ownInvocationId: id, worktree, reader, ...(nowMs !== undefined ? { nowMs } : {}),
  });
  const physicalSend = (id: string, key = profileKey) => {
    physicalSends += 1;
    transitionStateLightTurnObservation({ profileKey: key, invocationId: id, phase: 'dispatching', reason: 'dispatch_boundary_entered' });
    transitionStateLightTurnObservation({
      profileKey: key, invocationId: id, phase: 'sent_unharvested', reason: 'owned_marker_observed',
      sendCount: 1, sendWitness: 'numeric_send_count',
    });
  };
  const refuse = (id: string, key = profileKey) => transitionStateLightTurnObservation({
    profileKey: key, invocationId: id, phase: 'not_sent', reason: 'terminal_pre_send',
    sendCount: 0, sendWitness: 'numeric_send_count',
  });
  return {
    root, profile, cdp, profileKey, binding, procs, reader, worktree, launch, claim, finalScan, physicalSend, refuse,
    sends: () => physicalSends,
    cleanup: () => { rmSync(root, { recursive: true, force: true }); },
  };
}

describe('Issue #2718 PR-author SENDING claim and final same-PR scan', () => {
  let fixture: ReturnType<typeof prAuthorRaceFixture>;
  beforeEach(() => { fixture = prAuthorRaceFixture(); });
  afterEach(() => {
    fixture.cleanup();
    vi.unstubAllEnvs();
  });

  it('identifies only the exact live launcher by canonical argv, invocation, pair and normalized starttime', () => {
    const a = fixture.launch('inv-a', { startedAt: 1_000_000_000 });
    const exact = { pid: a.launcherPid, invocationId: 'inv-a', launcherStartedAt: new Date(1_000_000_000).toISOString(), binding: fixture.binding, reader: fixture.reader };
    expect(isExactLivePrAuthorLauncher(exact)).toBe(true);
    expect(isExactLivePrAuthorLauncher({ ...exact, binding: { repo: 'acme/widgets', pr: 8 } })).toBe(false);
    expect(isExactLivePrAuthorLauncher({ ...exact, binding: { repo: 'other/widgets', pr: 7 } })).toBe(false);
    expect(isExactLivePrAuthorLauncher({ ...exact, invocationId: 'inv-other' })).toBe(false);
    // PID reuse: a process started long before (or after) the receipt is not this launcher.
    fixture.procs.get(a.launcherPid)!.startMs = 1_000_000_000 - 600_000;
    expect(isExactLivePrAuthorLauncher(exact)).toBe(false);
    fixture.procs.get(a.launcherPid)!.startMs = 1_000_000_000 + 30_000;
    expect(isExactLivePrAuthorLauncher(exact)).toBe(false);
    a.killLauncher();
    expect(isExactLivePrAuthorLauncher(exact)).toBe(false);
  });

  it('ignores unbound, other-PR and other-repository launchers and terminal invocations', () => {
    fixture.launch('inv-unbound', { binding: null });
    fixture.launch('inv-other-pr', { binding: { repo: 'acme/widgets', pr: 8 } });
    fixture.launch('inv-other-repo', { binding: { repo: 'other/widgets', pr: 7 } });
    const done = fixture.launch('inv-done');
    // Other bindings record their own claim reason; an unbound turn never claims.
    fixture.physicalSend('inv-unbound');
    for (const [id, reason] of [['inv-other-pr', 'acme/widgets#8'], ['inv-other-repo', 'other/widgets#7']] as const) {
      transitionStateLightTurnObservation({
        profileKey: fixture.profileKey, invocationId: id, phase: 'sending', reason: 'pr_author_send_claim:' + reason,
      });
    }
    fixture.claim('inv-done');
    done.terminate();
    fixture.launch('inv-a');
    fixture.claim('inv-a');
    expect(scanPrAuthorCandidates({ binding: fixture.binding, profileKey: fixture.profileKey, reader: fixture.reader })
      .map((candidate) => candidate.invocationId)).toEqual(['inv-a']);
    expect(fixture.finalScan('inv-a')).toBeUndefined();
  });

  it('F3: both exact launchers live with no terminal through both final scans => both refuse, zero SEND', () => {
    fixture.launch('inv-a');
    fixture.launch('inv-b');
    fixture.claim('inv-a');
    fixture.claim('inv-b');
    expect(fixture.finalScan('inv-a')).toMatchObject({ holding: true, invocationId: 'inv-b', phase: 'sending' });
    fixture.refuse('inv-a');
    // A refused but stays live without its terminal envelope: its claim still holds.
    expect(fixture.finalScan('inv-b')).toMatchObject({ holding: true, invocationId: 'inv-a', phase: 'not_sent' });
    fixture.refuse('inv-b');
    expect(fixture.sends()).toBe(0);
  });

  it('A terminal before B final scan => B may SEND exactly once', () => {
    const a = fixture.launch('inv-a');
    fixture.launch('inv-b');
    fixture.claim('inv-a');
    fixture.claim('inv-b');
    expect(fixture.finalScan('inv-a')?.invocationId).toBe('inv-b');
    fixture.refuse('inv-a');
    a.terminate();
    expect(fixture.finalScan('inv-b')).toBeUndefined();
    fixture.physicalSend('inv-b');
    expect(fixture.sends()).toBe(1);
  });

  it('Z/A: Z passes its scan and pauses; A claims later and refuses naming Z; Z sends once', () => {
    fixture.launch('inv-z');
    fixture.launch('inv-a');
    fixture.claim('inv-z');
    // A is live but only prepared: not a claim.
    expect(fixture.finalScan('inv-z')).toBeUndefined();
    fixture.claim('inv-a');
    expect(fixture.finalScan('inv-a')).toMatchObject({ invocationId: 'inv-z', phase: 'sending' });
    fixture.refuse('inv-a');
    fixture.physicalSend('inv-z');
    expect(fixture.sends()).toBe(1);
  });

  it('B-already-sent and coherent two-visible: a live sender retains its claim until its terminal', () => {
    const b = fixture.launch('inv-b');
    fixture.launch('inv-a');
    fixture.claim('inv-b');
    expect(fixture.finalScan('inv-b')).toBeUndefined();
    fixture.physicalSend('inv-b');
    fixture.claim('inv-a');
    expect(fixture.finalScan('inv-a')).toMatchObject({ invocationId: 'inv-b', phase: 'sent_unharvested' });
    fixture.refuse('inv-a');
    b.terminate();
    expect(fixture.sends()).toBe(1);
  });

  it('earlier-start A with late publication refuses on later-start B that already claimed and sent', () => {
    const now = Date.now();
    fixture.launch('inv-b', { startedAt: now });
    fixture.claim('inv-b');
    expect(fixture.finalScan('inv-b')).toBeUndefined();
    fixture.physicalSend('inv-b');
    fixture.launch('inv-a', { startedAt: now - 20_000 });
    fixture.claim('inv-a');
    expect(fixture.finalScan('inv-a')).toMatchObject({ invocationId: 'inv-b' });
    expect(fixture.sends()).toBe(1);
  });

  it('a missing or unreadable observation of an exact live candidate refuses', () => {
    fixture.launch('inv-b', { admit: false });
    fixture.launch('inv-a');
    fixture.claim('inv-a');
    expect(fixture.finalScan('inv-a')).toMatchObject({ invocationId: 'inv-b', phase: 'observation_unreadable' });
  });

  it('orphan SIGKILL: dead launcher with surviving child holds before deadline; orphan sends once', () => {
    const a = fixture.launch('inv-a');
    fixture.launch('inv-b');
    a.survivingChild();
    fixture.claim('inv-a');
    expect(fixture.finalScan('inv-a')).toBeUndefined();
    a.killLauncher();
    fixture.claim('inv-b');
    expect(fixture.finalScan('inv-b')).toMatchObject({ holding: true, invocationId: 'inv-a', phase: 'sending' });
    fixture.refuse('inv-b');
    fixture.physicalSend('inv-a');
    expect(fixture.sends()).toBe(1);
  });

  it('dead PID SENDING holds until the immutable launcher start plus the largest admissible timeout', () => {
    const b = fixture.launch('inv-b', { startedAt: Date.now() - 60_000 });
    fixture.launch('inv-a');
    fixture.claim('inv-b');
    b.killLauncher();
    fixture.claim('inv-a');
    expect(fixture.finalScan('inv-a')).toMatchObject({ invocationId: 'inv-b', phase: 'sending' });
    // Released from the original launcher start, not from the later SENDING transition.
    const release = b.startedAt + 1_800_000 + 30_000;
    expect(fixture.finalScan('inv-a', release - 1)).toMatchObject({ invocationId: 'inv-b' });
    expect(fixture.finalScan('inv-a', release)).toBeUndefined();
    // A SENDING claim recorded for a different PR is not attributable here.
    const c = fixture.launch('inv-c', { childCwd: fixture.worktree });
    transitionStateLightTurnObservation({
      profileKey: fixture.profileKey, invocationId: 'inv-c', phase: 'sending', reason: 'pr_author_send_claim:acme/widgets#8',
    });
    c.killLauncher();
    expect(fixture.finalScan('inv-a', release)).toBeUndefined();
  });

  it('cross-profile orphan: SIGKILLed launcher with a surviving child in another profile still holds; one SEND', () => {
    const otherProfile = join(fixture.root, 'profile-other');
    const a = fixture.launch('inv-a', { profile: otherProfile });
    fixture.launch('inv-b');
    a.survivingChild();
    fixture.claim('inv-a', a.profileKey);
    expect(fixture.finalScan('inv-a', undefined, a.profileKey)).toBeUndefined();
    a.killLauncher();
    fixture.claim('inv-b');
    expect(fixture.finalScan('inv-b')).toMatchObject({ holding: true, invocationId: 'inv-a', phase: 'sending' });
    fixture.refuse('inv-b');
    fixture.physicalSend('inv-a', a.profileKey);
    expect(fixture.sends()).toBe(1);
  });

  it('delayed-startup orphan: a live bound child holds past any start-derived bound until it exits', () => {
    const start = Date.now() - 5_000;
    const a = fixture.launch('inv-a', { timeoutMs: 60_000, startedAt: start, childCwd: fixture.worktree });
    fixture.launch('inv-b');
    // The child started late: its real deadline is unknowable from /proc start + timeout.
    a.survivingChild(start);
    fixture.claim('inv-a');
    a.killLauncher();
    fixture.claim('inv-b');
    expect(fixture.finalScan('inv-b', start + 60_000 + 45_000)).toMatchObject({ invocationId: 'inv-a', phase: 'sending' });
    fixture.refuse('inv-b');
    fixture.physicalSend('inv-a');
    // Once the child is gone too, the claim falls back to the immutable launcher-start bound.
    fixture.procs.delete(process.pid);
    expect(fixture.finalScan('inv-b', a.startedAt + 1_800_000 + 30_000 - 1)).toMatchObject({ invocationId: 'inv-a' });
    expect(fixture.finalScan('inv-b', a.startedAt + 1_800_000 + 30_000)).toBeUndefined();
    expect(fixture.sends()).toBe(1);
  });

  it('already-sent author with both processes dead and no terminal holds before its deadline across profiles', () => {
    const otherProfile = join(fixture.root, 'profile-other');
    const a = fixture.launch('inv-a', { profile: otherProfile, childCwd: fixture.worktree });
    fixture.launch('inv-b');
    fixture.claim('inv-a', a.profileKey);
    expect(fixture.finalScan('inv-a', undefined, a.profileKey)).toBeUndefined();
    fixture.physicalSend('inv-a', a.profileKey);
    a.killLauncher();
    fixture.claim('inv-b');
    // The SENDING reason was overwritten by later phases; the receipt's worktree attributes it.
    expect(fixture.finalScan('inv-b')).toMatchObject({ invocationId: 'inv-a', phase: 'sent_unharvested' });
    fixture.refuse('inv-b');
    expect(fixture.finalScan('inv-b', a.startedAt + 1_800_000 + 30_000)).toBeUndefined();
    expect(fixture.sends()).toBe(1);
  });

  it('a dead post-dispatch turn of another worktree is not attributable to this PR', () => {
    const elsewhere = join(fixture.root, 'elsewhere');
    mkdirSync(elsewhere);
    const a = fixture.launch('inv-a', { childCwd: elsewhere, binding: null });
    fixture.launch('inv-b');
    fixture.physicalSend('inv-a');
    a.killLauncher();
    fixture.claim('inv-b');
    expect(fixture.finalScan('inv-b')).toBeUndefined();
  });

  it('prelaunch zero-tab fast path reports any live same-PR launcher', () => {
    expect(prelaunchPrAuthorOccupant({ binding: fixture.binding, profileKey: fixture.profileKey, reader: fixture.reader })).toBeUndefined();
    fixture.launch('inv-b');
    expect(prelaunchPrAuthorOccupant({ binding: fixture.binding, profileKey: fixture.profileKey, reader: fixture.reader })).toBe('inv-b');
  });
});

describe('Issue #2718 PR head admission and in-flight author effect', () => {
  const send: PrAuthorHeadObservation = {
    state: 'open', sha: 'a'.repeat(40), headRepo: 'acme/widgets', headRef: 'feature', baseRepo: 'acme/widgets',
  };
  const binding: PrAuthorBinding = { repo: 'acme/widgets', pr: 7 };

  it('admits only an OPEN PR whose head repository/ref is the worktree branch', () => {
    expect(prAuthorHeadMismatch(send, binding, 'feature')).toBeUndefined();
    expect(prAuthorHeadMismatch(undefined, binding, 'feature')).toBe('pr_author_pr_unreadable');
    expect(prAuthorHeadMismatch({ ...send, state: 'closed' }, binding, 'feature')).toBe('pr_author_pr_not_open');
    expect(prAuthorHeadMismatch({ ...send, baseRepo: 'other/widgets' }, binding, 'feature')).toBe('pr_author_pr_repository_mismatch');
    expect(prAuthorHeadMismatch({ ...send, headRepo: 'fork/widgets' }, binding, 'feature')).toBe('pr_author_head_repository_mismatch');
    expect(prAuthorHeadMismatch(send, binding, 'other-branch')).toBe('pr_author_head_ref_mismatch');
    expect(prAuthorHeadMismatch(send, binding, undefined)).toBe('pr_author_head_ref_mismatch');
  });

  it('qualifies only same OPEN PR, repo and ref head movement; failures are no effect', () => {
    expect(prAuthorHeadEffect(send, { ...send, sha: 'b'.repeat(40) })).toBe(true);
    expect(prAuthorHeadEffect(send, send)).toBe(false);
    expect(prAuthorHeadEffect(send, undefined)).toBe(false);
    expect(prAuthorHeadEffect(send, { ...send, sha: 'b'.repeat(40), state: 'closed' })).toBe(false);
    expect(prAuthorHeadEffect(send, { ...send, sha: 'b'.repeat(40), headRef: 'retargeted' })).toBe(false);
    expect(prAuthorHeadEffect(send, { ...send, sha: 'b'.repeat(40), headRepo: 'fork/widgets' })).toBe(false);
    expect(prAuthorHeadEffect(send, { ...send, sha: 'b'.repeat(40), baseRepo: 'other/widgets' })).toBe(false);
    // Same-repository base-branch retarget is excluded too.
    const based = { ...send, baseRef: 'main' };
    expect(prAuthorHeadEffect(based, { ...based, sha: 'b'.repeat(40) })).toBe(true);
    expect(prAuthorHeadEffect(based, { ...based, sha: 'b'.repeat(40), baseRef: 'release' })).toBe(false);
    expect(PR_AUTHOR_HEAD_POLL_FLOOR_MS).toBeGreaterThan(0);
  });
});

describe('Issue #2718 PR-author PRE-SEND gate in the production turn', () => {
  let fixture: ReturnType<typeof prAuthorRaceFixture>;
  beforeEach(() => { fixture = prAuthorRaceFixture(); });
  afterEach(() => {
    __setStateLightPrAuthorHooksForTest(undefined);
    fixture.cleanup();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    mocks.browserQueue.length = 0;
  });

  async function runBoundTurn(invocationId: string, readHead = async () => ({
    state: 'open', sha: 'c'.repeat(40), headRepo: 'acme/widgets', headRef: 'feature', baseRepo: 'acme/widgets',
  } as PrAuthorHeadObservation | undefined), deliverOnEnter = false) {
    const chatUrl = 'https://chatgpt.com/c/27182718-2718-4718-8718-271827182718';
    let now = Date.now();
    let composerText = '';
    const messages = [
      { role: 'user', text: 'historical user', key: 'user-key-2718' },
      { role: 'assistant', text: 'historical reply', key: 'assistant-key-2718' },
    ];
    const press = vi.fn(async () => {
      if (!deliverOnEnter) return;
      messages.push({ role: 'user', text: composerText, key: 'user-key-2718-own' });
      composerText = '';
    });
    const click = vi.fn(async () => undefined);
    const fill = vi.fn(async (value: string) => { composerText = value; });
    const composer = scalarLocator({
      count: async () => 1,
      fill,
      innerText: async () => composerText,
      evaluate: async (
        callback: (element: unknown, arg?: unknown) => unknown, arg?: unknown, options?: { timeout?: number },
      ) => {
        if (options?.timeout !== undefined) return true;
        const element: any = {
          isConnected: true, isContentEditable: true,
          classList: { contains: () => false }, getAttribute: () => null,
          getClientRects: () => [{}],
          getBoundingClientRect: () => ({ width: 280, height: 30 }),
          get textContent() { return composerText; },
          get innerText() { return composerText; },
        };
        element.ownerDocument = {
          querySelectorAll: (selector: string) => selector === COMPOSER_SELECTOR ? [element] : [],
          defaultView: { getComputedStyle: () => ({ display: 'block', visibility: 'visible' }) },
        };
        return callback(element, arg);
      },
      press,
    });
    const messageNodes = {
      ...collectionLocator(messages as any[]),
      evaluateAll: vi.fn(async () => ({
        rows: messages.map((message, domIndex) => ({
          role: message.role, text: renderedAssistantText(message), key: message.key, domIndex,
          complete: true, completionReady: message.role === 'assistant', continuationVisible: false,
        })),
        pageTurnEvidence: { generationInProgress: false, observedAssistantNodes: 1, continueGeneratingVisible: false },
      })),
    };
    const page = {
      __fakeBrowserGptPage: true,
      url: () => chatUrl,
      isClosed: () => false,
      goto: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      waitForTimeout: vi.fn(async (ms: number) => { now += ms; }),
      locator: vi.fn((selector: string) => {
        if (selector === COMPOSER_SELECTOR) return composer;
        if (selector === SEND_BUTTON_SELECTOR) return scalarLocator({ count: async () => 0, click });
        if (selector === MESSAGE_NODE_SELECTOR) return messageNodes;
        return scalarLocator();
      }),
    };
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const browserFixture = enqueueBrowserForTurn(mocks, page);
    Object.assign(browserFixture.context, { pages: () => [page] });
    __setStateLightPrAuthorHooksForTest({ readHead, readBranch: async () => 'feature', reader: fixture.reader });
    const { result } = await runStateLightTurnWithStdoutCapture(runStateLightTurn, [
      '--profile', fixture.profile, '--cdp', fixture.cdp, '--input', join(fixture.root, 'synthetic-input'),
      '--output', join(fixture.root, invocationId + '.txt'), '--chat-url', chatUrl,
      '--invocation-id', invocationId, '--timeout-ms', '180000', '--repo', 'acme/widgets', '--pr', '7',
    ]);
    return { result, press, click, fill, page };
  }

  it('never classifies an author effect whose head poll returns after the absolute deadline', async () => {
    fixture.launch('inv-late', { admit: false });
    const head = (sha: string): PrAuthorHeadObservation => ({
      state: 'open', sha, headRepo: 'acme/widgets', headRef: 'feature', baseRepo: 'acme/widgets', baseRef: 'main',
    });
    let reads = 0;
    const readHead = vi.fn(async () => {
      reads += 1;
      if (reads <= 2) return head('c'.repeat(40));
      // The slow post-SEND poll resolves only after the absolute deadline.
      const late = Date.now() + 10_000_000;
      vi.spyOn(Date, 'now').mockImplementation(() => late);
      return head('d'.repeat(40));
    });
    const { result, press } = await runBoundTurn('inv-late', readHead, true);
    expect(press).toHaveBeenCalledTimes(1);
    expect(result.cause).not.toBe('author_effect_pr_head_changed');
    expect(result.state).not.toBe('ok');
  });

  it('reports ok/author_effect_pr_head_changed without output when the bound PR head moves after SEND', async () => {
    fixture.launch('inv-effect', { admit: false });
    const head = (sha: string): PrAuthorHeadObservation => ({
      state: 'open', sha, headRepo: 'acme/widgets', headRef: 'feature', baseRepo: 'acme/widgets',
    });
    let reads = 0;
    // Gate and dispatch read S; the first post-SEND poll fails (no effect); later polls see T.
    const readHead = vi.fn(async () => {
      reads += 1;
      if (reads <= 2) return head('c'.repeat(40));
      if (reads === 3) return undefined;
      return head('d'.repeat(40));
    });
    const { result, press, page } = await runBoundTurn('inv-effect', readHead, true);
    expect(press).toHaveBeenCalledTimes(1);
    expect(result).toMatchObject({
      state: 'ok', cause: 'author_effect_pr_head_changed', send_attempted: true, send_count: 1,
    });
    expect(result.next_action).toContain('Inspect the PR');
    expect(result).not.toHaveProperty('output');
    expect(existsSync(join(fixture.root, 'inv-effect.txt'))).toBe(false);
    expect(page.close).not.toHaveBeenCalled();
    expect(reads).toBeGreaterThanOrEqual(4);
  });

  it('records the GitHub effect baseline from the final pre-SEND head refresh, not the earlier gate read', async () => {
    fixture.launch('inv-baseline', { admit: false });
    const receiptPath = join(fixture.root, 'term', 'inv-baseline.receipt.json');
    vi.stubEnv('OPK_FM_LONG_CHILD_HANDOFF_RECEIPT', receiptPath);
    const head = (sha: string): PrAuthorHeadObservation => ({
      state: 'open', sha, headRepo: 'acme/widgets', headRef: 'feature', baseRepo: 'acme/widgets',
    });
    let reads = 0;
    // The gate read sees A; the final dispatch-boundary refresh sees B; later polls keep B.
    const readHead = vi.fn(async () => { reads += 1; return head(reads === 1 ? 'a'.repeat(40) : 'b'.repeat(40)); });
    const { press, result } = await runBoundTurn('inv-baseline', readHead, true);
    expect(result.send_count).toBe(1);
    expect(press).toHaveBeenCalledTimes(1);
    const receipt = JSON.parse(readFileSync(receiptPath, 'utf8')) as { github_effect_baseline?: { head_sha?: string } };
    expect(receipt.github_effect_baseline).toMatchObject({ head_sha: 'b'.repeat(40) });
  });

  it('refuses conversation_busy/pr_author_occupied naming the holder, with zero composer mutation or SEND', async () => {
    fixture.launch('inv-holder');
    fixture.claim('inv-holder');
    fixture.launch('inv-self', { admit: false });
    const { result, press, click, fill } = await runBoundTurn('inv-self');
    expect(result).toMatchObject({
      state: 'conversation_busy', cause: 'pr_author_occupied', send_count: 0, send_attempted: false,
      send_slot_holder_invocation_id: 'inv-holder', next_action: 'retry only after that turn ends',
    });
    expect(click).not.toHaveBeenCalled();
    expect(press).not.toHaveBeenCalled();
    expect(fill).not.toHaveBeenCalled();
    expect(readStateLightTurnObservation(fixture.profileKey, 'inv-self').phase).toBe('not_sent');
  });

  it('refuses pr_author_self_record_not_visible when its own locator/receipt is absent', async () => {
    const { result, click, press } = await runBoundTurn('inv-invisible');
    expect(result).toMatchObject({ cause: 'pr_author_self_record_not_visible', send_count: 0, send_attempted: false });
    expect(click).not.toHaveBeenCalled();
    expect(press).not.toHaveBeenCalled();
  });

  it('refuses before dispatch when the fresh PRE-SEND REST read is unreadable', async () => {
    fixture.launch('inv-rest', { admit: false });
    const { result, click, press } = await runBoundTurn('inv-rest', async () => undefined);
    expect(result).toMatchObject({ cause: 'pr_author_pr_unreadable', send_count: 0, send_attempted: false });
    expect(click).not.toHaveBeenCalled();
    expect(press).not.toHaveBeenCalled();
  });

  it('rejects a partial --repo/--pr pair as input_invalid before any browser work', async () => {
    const { result } = await runStateLightTurnWithStdoutCapture(runStateLightTurn, [
      '--profile', fixture.profile, '--cdp', fixture.cdp, '--input', join(fixture.root, 'synthetic-input'),
      '--output', join(fixture.root, 'partial.txt'), '--chat-url', 'https://chatgpt.com/c/27182718-2718-4718-8718-271827182718',
      '--invocation-id', 'inv-partial', '--repo', 'acme/widgets',
    ]);
    expect(result).toMatchObject({ state: 'input_invalid', cause: 'pr_author_binding_pair_partial', send_count: 0 });
  });
});

describe('Issue #2750 AC7 prepared-phase exact-owner cancellation race', () => {
  const OWNER = { task: 'task-2750', dispatch: 'dispatch-2750', handle: 'term-owner-2750' };
  let root: string;
  let ownerEnv: NodeJS.ProcessEnv;
  /** The selected assignment store currently binds `taskId` to `dispatchId`. */
  function bindAssignment(taskId: string, dispatchId: string): void {
    const file = resolveWorkerAssignmentStorePath('orchestrator-pack', ownerEnv);
    mkdirSync(dirname(file), { recursive: true });
    writeFileSync(file, JSON.stringify({
      schema: WORKER_ASSIGNMENT_STORE_SCHEMA, revision: 1,
      assignments: { [workerAssignmentKey(taskId, dispatchId)]: {
        schema: WORKER_ASSIGNMENT_SCHEMA, projectId: 'orchestrator-pack', repository: 'acme/widgets', issueNumber: 2750,
        taskId, assignmentId: 'assignment-2750', generation: 1, kind: 'local', provider: 'orca',
        bindingKey: dispatchId, role: 'worker', createdAtUtc: '2026-11-02T00:00:00.000Z',
      } },
    }) + '\n');
  }
  const nativeDispatch = (overrides: { status?: string; observation?: string; handle?: string } = {}) => ({
    dispatch: { id: OWNER.dispatch, taskId: OWNER.task, status: overrides.status ?? 'dispatched' },
    observation: { status: overrides.observation ?? 'live', exactWorker: true },
    terminal: { handle: overrides.handle ?? OWNER.handle },
  });
  let ownerDeps: { env: NodeJS.ProcessEnv; dispatchWitness: (id: string) => Promise<Record<string, unknown> | undefined>; invokingTerminalHandle?: string };
  let profile: string;
  const cdp = 'http://127.0.0.1:9222';
  let profileKey: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'opk-2750-ac7-'));
    profile = join(root, 'profile');
    profileKey = configuredProfileKey(profile, cdp);
    vi.stubEnv('CHATGPT_BROWSER_TURN_STATE_DIR', join(root, 'state'));
    vi.stubEnv('OPK_FM_LONG_CHILD_TEST_GATE', 'fixture-root-v1');
    vi.stubEnv('OPK_FM_LONG_CHILD_TEST_TERMINAL_ROOT', join(root, 'term'));
    mkdirSync(join(root, 'term', 'browser-gpt-receipts'), { recursive: true, mode: 0o700 });
    ownerEnv = { HOME: root, OPK_BASE_DIR: join(root, 'opk-base'), OPK_PROJECT_ID: 'orchestrator-pack' };
    bindAssignment(OWNER.task, OWNER.dispatch);
    ownerDeps = { env: ownerEnv, dispatchWitness: async () => nativeDispatch(), invokingTerminalHandle: OWNER.handle };
  });
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
    mocks.browserQueue.length = 0;
    rmSync(root, { recursive: true, force: true });
  });

  /** Original launcher locator + owner-bound handoff receipt + admitted (prepared) record. */
  function seed(id: string, options: { locator?: boolean; admit?: boolean } = {}) {
    if (options.locator !== false) {
      const identity = { run_identity: 'run-' + id, attempt_identity: 'attempt-' + id };
      const receipt = join(root, 'term', id + '.receipt.json');
      writeFileSync(receipt, JSON.stringify({
        schema: 'flow-manager-long-running-child-handoff/v1', ...identity,
        launcher_started_at: new Date().toISOString(), handoff_committed_at: new Date().toISOString(),
        completion_mode: 'browser-turn-result-v1', invocation_id: id, launcher_pid: process.pid,
        child_cwd: root, owner_task_id: OWNER.task, owner_dispatch_id: OWNER.dispatch,
      }), { mode: 0o600 });
      writeFileSync(join(root, 'term', 'browser-gpt-receipts',
        createHash('sha256').update(id, 'utf8').digest('hex') + '.json'), JSON.stringify({
        schema: 'flow-manager-long-running-child-locator/v1', invocation_id: id, ...identity,
        handoff_receipt_path: receipt, terminal_envelope_path: join(root, 'term', id + '.terminal.json'),
      }), { mode: 0o600 });
    }
    if (options.admit !== false) {
      admitStateLightTurnObservation({ profileKey, invocationId: id, marker: MARKER });
    }
  }
  const preparedArgv = (id: string, overrides: Record<string, string> = {}) => {
    const flags: Record<string, string> = {
      '--invocation-id': id, '--run-identity': 'run-' + id, '--attempt-identity': 'attempt-' + id,
      '--owner-task-id': OWNER.task, '--owner-dispatch-id': OWNER.dispatch,
      '--profile': profile, '--cdp': cdp, ...overrides,
    };
    return ['--prepared-only', ...Object.entries(flags).flat()];
  };
  async function cancel(argv: string[]) {
    // Swap (not spy) stdout so a nested call inside a captured turn leaves the outer capture intact.
    const previous = process.stdout.write;
    const writes: string[] = [];
    process.stdout.write = ((chunk: unknown) => { writes.push(String(chunk)); return true; }) as typeof process.stdout.write;
    try {
      const code = await runStateLightCancellation(argv, { preparedOwner: ownerDeps });
      return { code, out: JSON.parse(writes.at(-1) ?? '{}') as Record<string, unknown> };
    } finally {
      process.stdout.write = previous;
    }
  }
  const phase = (id: string) => readStateLightTurnObservation(profileKey, id);

  it('cancel winner commits prepared -> not_sent and the producer dispatch boundary then throws before any click', async () => {
    seed('inv-win');
    const { code, out } = await cancel(preparedArgv('inv-win'));
    expect(code).toBe(0);
    expect(out).toMatchObject({
      state: 'cancelled_before_dispatch', cause: 'cancelled_before_dispatch', send_count: 0,
      invocation_id: 'inv-win', owner_task_id: OWNER.task, owner_dispatch_id: OWNER.dispatch,
    });
    expect(phase('inv-win')).toMatchObject({
      phase: 'not_sent', send_count: 0, transition_reason: 'cancelled_before_dispatch',
    });
    const harness = createHarness('click', 'owned_user_node');
    await expect(__testSendDelivery.dispatchStateLightSendAndObserveDelivery({
      page: harness.page, composer: harness.composer, sendButton: harness.sendButton, hasSendButton: true,
      marker: MARKER, baselineUserNodeCount: 1, sendWaitMs: 1_000, invocationDeadlineMs: Date.now() + 1_000,
      deliveryProofWaitMs: 10, preSendAlertsAlreadyMarked: true,
      onDispatch: () => {
        transitionStateLightTurnObservation({
          profileKey, invocationId: 'inv-win', phase: 'dispatching', reason: 'dispatch_boundary_entered',
        });
      },
    })).rejects.toThrow('observation_phase_transition_invalid');
    expect(harness.sendButton.click).not.toHaveBeenCalled();
    expect(harness.composer.press).not.toHaveBeenCalled();
    expect(phase('inv-win').phase).toBe('not_sent');
  });

  it('a repeated cancel is idempotent success with zero Send', async () => {
    seed('inv-repeat');
    expect((await cancel(preparedArgv('inv-repeat'))).code).toBe(0);
    const before = phase('inv-repeat');
    const { code, out } = await cancel(preparedArgv('inv-repeat'));
    expect(code).toBe(0);
    expect(out).toMatchObject({ state: 'cancelled_before_dispatch', cause: 'already_cancelled', send_count: 0 });
    expect(phase('inv-repeat')).toEqual(before);
  });

  it.each(['sending', 'dispatching'] as const)('producer won first (%s) => non-success, record untouched', async (won) => {
    seed('inv-lost');
    transitionStateLightTurnObservation({ profileKey, invocationId: 'inv-lost', phase: won, reason: 'producer_claim' });
    const { code, out } = await cancel(preparedArgv('inv-lost'));
    expect(code).toBe(13);
    expect(out).toMatchObject({ state: 'driver_error', cause: 'cancel_not_prepared' });
    expect(String(out.next_action)).toContain('do not resend');
    expect(phase('inv-lost')).toMatchObject({ phase: won, transition_reason: 'producer_claim' });
  });

  it('a not_sent record that was not cancelled by the owner is not a cancel winner', async () => {
    seed('inv-other-terminal');
    transitionStateLightTurnObservation({
      profileKey, invocationId: 'inv-other-terminal', phase: 'not_sent', reason: 'terminal_pre_send',
      sendCount: 0, sendWitness: 'numeric_send_count',
    });
    const { code, out } = await cancel(preparedArgv('inv-other-terminal'));
    expect(code).toBe(13);
    expect(out).toMatchObject({ cause: 'cancel_not_prepared' });
  });

  it('refuses a held mutation lease as observation_mutation_busy without changing the record', async () => {
    seed('inv-busy');
    const lease = acquireObservationMutation(profileKey, 'inv-busy');
    try {
      const { code, out } = await cancel(preparedArgv('inv-busy'));
      expect(code).toBe(13);
      expect(out).toMatchObject({ cause: 'observation_mutation_busy' });
      expect(phase('inv-busy').phase).toBe('prepared');
    } finally {
      releaseObservationMutation(lease);
    }
  });

  it.each([
    ['wrong owner task', { '--owner-task-id': 'task-foreign' }],
    ['wrong owner dispatch', { '--owner-dispatch-id': 'dispatch-foreign' }],
    ['wrong run identity', { '--run-identity': 'run-foreign' }],
    ['wrong attempt identity', { '--attempt-identity': 'attempt-foreign' }],
    ['unknown invocation id', { '--invocation-id': 'inv-nobody' }],
  ])('foreign selector (%s) is non-success and leaves the prepared record untouched', async (_name, override) => {
    seed('inv-foreign');
    const { code, out } = await cancel(preparedArgv('inv-foreign', override));
    expect(code).toBe(13);
    expect(out).toMatchObject({ state: 'driver_error', cause: 'cancel_locator_unverified' });
    expect(phase('inv-foreign').phase).toBe('prepared');
  });

  it.each([
    ['Dispatch replaced in the selected store', () => { bindAssignment(OWNER.task, 'dispatch-replacement'); }, 'task_dispatch_replaced'],
    ['stale store row: native Dispatch exited', () => { ownerDeps.dispatchWitness = async () => nativeDispatch({ observation: 'exited' }); }, 'native_dispatch_not_live'],
    ['stale store row: native Dispatch settled', () => { ownerDeps.dispatchWitness = async () => nativeDispatch({ status: 'completed' }); }, 'native_dispatch_not_live'],
    ['native Dispatch unreadable', () => { ownerDeps.dispatchWitness = async () => undefined; }, 'native_dispatch_unreadable'],
    ['copied archived pair from a foreign terminal', () => { ownerDeps.invokingTerminalHandle = 'term-foreign'; }, 'invoking_terminal_not_dispatch_worker'],
  ])('a matching archived receipt without current owner authority (%s) cannot cancel', async (_name, arrange, evidence) => {
    seed('inv-stale-owner');
    arrange();
    const { code, out } = await cancel(preparedArgv('inv-stale-owner'));
    expect(code).toBe(13);
    expect(out).toMatchObject({ state: 'driver_error', cause: 'cancel_owner_not_current', owner_evidence: evidence });
    expect(String(out.next_action)).toContain('do not resend');
    expect(phase('inv-stale-owner').phase).toBe('prepared');
  });

  it('a different profile/CDP derives a foreign profile key and cannot cancel', async () => {
    seed('inv-profile');
    const { code, out } = await cancel(preparedArgv('inv-profile', { '--profile': join(root, 'other-profile') }));
    expect(code).toBe(13);
    expect(out).toMatchObject({ cause: 'cancel_observation_unverified' });
    expect(phase('inv-profile').phase).toBe('prepared');
  });

  it('missing locator or missing observation is non-success', async () => {
    seed('inv-no-locator', { locator: false });
    const noLocator = await cancel(preparedArgv('inv-no-locator'));
    expect(noLocator.code).toBe(13);
    expect(noLocator.out).toMatchObject({ cause: 'cancel_locator_unverified' });
    expect(phase('inv-no-locator').phase).toBe('prepared');
    seed('inv-no-record', { admit: false });
    const noRecord = await cancel(preparedArgv('inv-no-record'));
    expect(noRecord.code).toBe(13);
    expect(noRecord.out).toMatchObject({ cause: 'cancel_observation_unverified' });
  });

  it.each([
    ['receipt-file combined', ['--receipt-file', '/nonexistent']],
    ['unknown flag', ['--bogus', 'x']],
    ['duplicate flag', ['--cdp', 'http://127.0.0.1:9333']],
  ])('rejects malformed prepared-only argv (%s) with cancel_arguments_invalid', async (_name, extra) => {
    seed('inv-argv');
    const { code, out } = await cancel([...preparedArgv('inv-argv'), ...extra]);
    expect(code).toBe(13);
    expect(out).toMatchObject({ cause: 'cancel_arguments_invalid' });
    expect(String(out.next_action)).toContain('--prepared-only');
    expect(phase('inv-argv').phase).toBe('prepared');
    const missing = preparedArgv('inv-argv').filter((_, index, all) => all[index] !== '--owner-dispatch-id' && all[index - 1] !== '--owner-dispatch-id');
    expect((await cancel(missing)).out).toMatchObject({ cause: 'cancel_arguments_invalid' });
    expect(phase('inv-argv').phase).toBe('prepared');
  });

  it('receipt mode is unchanged: a prepared record is still refused with no cancel authority', async () => {
    seed('inv-receipt');
    const receiptPath = join(root, 'cancel-receipt.json');
    writeFileSync(receiptPath, JSON.stringify({
      schema: 'browser-turn-cancellation-receipt/v1', invocation_id: 'inv-receipt',
      configured_profile_key: profileKey, conversation_url: 'https://chatgpt.com/c/11111111-1111-1111-1111-111111111111',
      marker: MARKER, send_count: 1,
    }));
    const { code, out } = await cancel(['--receipt-file', receiptPath, '--cdp', cdp]);
    expect(code).toBe(13);
    expect(out).toMatchObject({
      state: 'driver_error', cause: 'cancellation_durable_identity_or_phase_mismatch', send_count: 1,
    });
    expect(phase('inv-receipt').phase).toBe('prepared');
  });

  it('end to end: a cancel landing between prepare and dispatch yields cancelled_before_dispatch with zero physical Send', async () => {
    const id = 'inv-e2e-cancel';
    seed(id, { admit: false }); // the turn admits its own prepared record and marker
    const target = 'https://chatgpt.com/c/11111111-1111-1111-1111-111111111111';
    let now = 20_000;
    let composerText = '';
    const rows = [
      { role: 'user', text: 'older user', key: 'data-message-id:older-user-2750' },
      { role: 'assistant', text: 'older assistant', key: 'data-message-id:older-assistant-2750' },
    ];
    const composer = scalarLocator({
      count: async () => 1,
      fill: async (text: string) => {
        composerText = text;
        // The exact owner's cancel wins while the producer is still pre-dispatch.
        if (phase(id).phase === 'prepared') {
          expect((await cancel(preparedArgv(id))).code).toBe(0);
        }
      },
      innerText: async () => composerText,
    });
    const send = vi.fn(async () => undefined);
    const messageNodes = {
      count: async () => rows.length,
      nth: (index: number) => collectionLocator(rows).nth(index),
      evaluateAll: async () => ({
        rows: rows.map((row, domIndex) => ({
          ...row, domIndex, complete: true, completionReady: true, continuationVisible: false,
        })),
        pageTurnEvidence: { generationInProgress: false, observedAssistantNodes: 1, continueGeneratingVisible: false },
      }),
    };
    const page = {
      __fakeBrowserGptPage: true, url: () => target, isClosed: () => false,
      goto: vi.fn(async () => undefined), close: vi.fn(async () => undefined),
      waitForTimeout: async (ms: number) => { now += ms; },
      getByRole: () => scalarLocator(), getByText: () => scalarLocator(),
      locator: (selector: string) => {
        if (selector === COMPOSER_SELECTOR) return composer;
        if (selector === SEND_BUTTON_SELECTOR) return scalarLocator({ count: async () => 1, click: send });
        if (selector === MESSAGE_NODE_SELECTOR) return messageNodes;
        return scalarLocator();
      },
    };
    const browserFixture = enqueueBrowserForTurn(mocks, page);
    Object.assign(browserFixture.context, { pages: () => [page] });
    vi.spyOn(Date, 'now').mockImplementation(() => now);
    const { result } = await runStateLightTurnWithStdoutCapture(runStateLightTurn, [
      '--profile', profile, '--cdp', cdp, '--input', join(root, 'synthetic-prompt.txt'),
      '--output', join(root, 'reply.txt'), '--chat-url', target,
      '--invocation-id', id, '--timeout-ms', '180000',
    ]);
    expect(send, JSON.stringify(result)).not.toHaveBeenCalled();
    expect(result).toMatchObject({ cause: 'cancelled_before_dispatch', send_count: 0 });
    expect(result.send_attempted).not.toBe(true);
    expect(String(result.next_action)).toContain('fresh invocation id');
    expect(phase(id)).toMatchObject({ phase: 'not_sent', transition_reason: 'cancelled_before_dispatch' });
  });
});

describe('Issue #2750 AC22 finished long CodeMirror-virtualized reply and AC9 attachment-free harvest', () => {
  const TARGET = 'https://chatgpt.com/c/11111111-1111-4111-8111-111111111111';
  const REDIRECT = 'https://chatgpt.com/c/22222222-2222-4222-8222-222222222222';
  const CDP = 'http://127.0.0.1:9222';
  const FENCE = String.fromCharCode(96).repeat(3);
  const REPLY_LENGTH = 24_012;
  const HEAD = 'Long synthetic analysis follows.';
  const TAIL = 'LONG-REPLY-DONE';

  /** A document whose assembled reply is exactly REPLY_LENGTH characters. */
  function buildLongDoc() {
    const fixed = HEAD.length + 2 + (FENCE.length + 'python'.length + 1) + 1 + FENCE.length + 2 + TAIL.length;
    const target = REPLY_LENGTH - fixed;
    const lines: string[] = [];
    let length = 0;
    for (let index = 0; length < target - 60; index += 1) {
      const line = `value_${String(index).padStart(4, '0')} = compute(${index})`;
      lines.push(line);
      length += line.length + (lines.length > 1 ? 1 : 0);
    }
    lines.push('z'.repeat(target - length - 1));
    return lines.join('\n');
  }
  const LONG_DOC = buildLongDoc();
  const assembleReply = (doc: string) => [HEAD, FENCE + 'python\n' + doc + '\n' + FENCE, TAIL].join('\n\n');

  // Minimal rendered-DOM element: just the primitives the in-page serializer
  // reads (tags, classes, attributes, ancestry, computed display).
  type SelectorToken = { readonly tag?: string; readonly cls?: string; readonly attr?: string; readonly value?: string };
  const parseToken = (token: string): SelectorToken => {
    if (token.startsWith('.')) return { cls: token.slice(1) };
    const attr = /^\[([\w-]+)(?:="([^"]*)")?\]$/u.exec(token);
    if (attr) return { attr: attr[1]!, ...(attr[2] !== undefined ? { value: attr[2] } : {}) };
    return /^[a-z][a-z0-9-]*$/iu.test(token) ? { tag: token.toUpperCase() } : { tag: '\u0000' };
  };
  const tokenMatches = (el: any, t: SelectorToken): boolean =>
    (t.tag === undefined || el.tagName === t.tag)
    && (t.cls === undefined || String(el.attributes.class ?? '').split(/\s+/u).includes(t.cls))
    && (t.attr === undefined || (t.attr in el.attributes && (t.value === undefined || el.attributes[t.attr] === t.value)));
  const descendantMatches = (el: any, chain: readonly SelectorToken[]): boolean => {
    if (!tokenMatches(el, chain[chain.length - 1]!)) return false;
    let cursor = el.parentElement;
    for (const token of chain.slice(0, -1).reverse()) {
      while (cursor && !tokenMatches(cursor, token)) cursor = cursor.parentElement;
      if (!cursor) return false;
      cursor = cursor.parentElement;
    }
    return true;
  };
  function richNode(
    tagName: string, innerText = '', attrs: Record<string, string> = {}, shown = true, displayContents = false,
  ): any {
    const el: any = {
      nodeType: 1, tagName, innerText, textContent: innerText, attributes: attrs, shown, displayContents,
      children: [] as any[], childNodes: [] as any[], parentElement: null,
    };
    const styleOf = (target: any) => ({
      visibility: 'visible',
      display: target.displayContents ? 'contents' : target.shown ? (target.computedDisplay ?? 'block') : 'none',
    });
    const all = (): any[] => el.children.flatMap((child: any) => [child, ...child.querySelectorAll('*')]);
    Object.assign(el, {
      ownerDocument: { defaultView: { getComputedStyle: styleOf } },
      getClientRects: () => (shown ? [{}] : []),
      getBoundingClientRect: () => ({ height: shown ? 1 : 0 }),
      getAttribute: (name: string) => attrs[name] ?? null,
      hasAttribute: (name: string) => name in attrs,
      append: (child: any) => { child.parentElement = el; el.children.push(child); el.childNodes.push(child); return el; },
      appendText: (text: string) => { el.childNodes.push({ nodeType: 3, textContent: text, parentElement: el }); return el; },
      querySelectorAll: (selector: string): any[] => {
        if (selector === '*') return all();
        const groups = selector.split(/,\s*/u).map((group) => group.trim().split(/\s+/u).map(parseToken));
        return all().filter((candidate) => groups.some((chain) => descendantMatches(candidate, chain)));
      },
      querySelector: (selector: string): any => el.querySelectorAll(selector)[0] ?? null,
    });
    return el;
  }

  /**
   * Live ChatGPT assistant scaffold: markdown root, DilRenderer content root, a
   * labelled code-block action bar and a CodeMirror editor whose body is
   * virtualized (a window of `.cm-line` rows between `.cm-gap` spacers).
   */
  function buildVirtualizedAssistant(options: { cmDoc?: () => string; turnFinished: () => boolean }) {
    const outer = richNode('DIV', '');
    const append = (parent: any, tag: string, literal = '', attrs: Record<string, string> = {}, shown = true): any => {
      const node = richNode(tag, literal, attrs, shown);
      parent.append(node);
      return node;
    };
    const rendered = LONG_DOC.split('\n').slice(500, 520);
    append(outer, 'H4', 'ChatGPT said:', { class: 'sr-only' });
    // Live wrapper chain down to the DilRenderer content root, outermost first.
    const chain: Array<Record<string, string>> = [
      {}, { class: 'group flex min-w-0 flex-col' },
      { class: 'MarkdownRoot-rZKhxa', 'data-markdown-text-style': 'assistant-message' },
      { 'data-markdown-copy': 'contents' }, {},
    ];
    const inset = chain.reduce((parent: any, attrs) => append(parent, 'DIV', '', attrs), outer);
    append(inset, 'DIV', '', { hidden: '' }, false);
    const renderer = append(append(inset, 'DIV', '', { class: 'PortalBoundary-TFj9W2' }), 'DIV', '', {
      class: 'DilRenderer-tB76Jj',
    });
    renderer.computedDisplay = 'flex';
    const prose = (text: string) => {
      const paragraph = append(renderer, 'P', text, { class: 'TextBase-hXhSqg' });
      text.split(/(?<= )/u).forEach((word) => append(paragraph, 'SPAN', word));
    };
    prose(HEAD);
    const wrapper = append(append(renderer, 'DIV'), 'DIV', '', { class: 'CodeBlock-zu1QM3' });
    const root = append(wrapper, 'DIV', '', { 'data-code-block': 'true', 'data-markdown-copy': 'code-block' });
    const bar = append(root, 'DIV', 'PythonRun', {
      'data-markdown-copy': 'exclude', contenteditable: 'false', class: 'ActionBar-KWWAct',
    });
    append(bar, 'SVG');
    append(bar, 'DIV', 'Python').appendText('Python');
    const controls = append(append(bar, 'DIV'), 'DIV', '', {
      'data-code-block-controls': 'true', role: 'presentation',
    });
    const tooltip = richNode('SPAN', '', { 'data-state': 'closed', class: 'contents' }, false, true);
    controls.append(tooltip);
    append(tooltip, 'BUTTON', '', { 'aria-label': 'Enable word wrap' });
    append(controls, 'BUTTON', '', { 'aria-label': 'Copy code' });
    append(controls, 'BUTTON', 'Run', { 'aria-label': 'Run code' });
    const relative = append(root, 'DIV', '', { class: 'relative' });
    const scroller = append(append(append(relative, 'DIV'), 'DIV', '', { class: 'cm-editor' }), 'DIV', '', {
      class: 'cm-scroller',
    });
    const cmContent = append(scroller, 'DIV', rendered.join('\n'), {
      contenteditable: 'true', role: 'textbox', 'aria-label': 'Edit code',
      'data-language': 'python', class: 'cm-content',
    });
    append(cmContent, 'DIV', '', { class: 'cm-gap' });
    for (const line of rendered) append(cmContent, 'DIV', line, { class: 'cm-line' });
    append(cmContent, 'DIV', '', { class: 'cm-gap' });
    append(relative, 'BUTTON', '', { 'aria-hidden': 'true', 'aria-label': 'Scroll to bottom' });
    prose(TAIL);
    prose(TEST_OWNED_END_LINE);
    outer.innerText = HEAD + '\n\nPython\nRun\n' + rendered.join('\n') + '\n\n' + TAIL + '\n\n' + TEST_OWNED_END_LINE;
    outer.textContent = outer.innerText;
    if (options.cmDoc) {
      // CodeMirror 6: the editor view hangs off the content element; a read-only
      // document read, never a scroll or a click.
      cmContent.cmView = { view: { contentDOM: cmContent, state: { doc: { toString: options.cmDoc } } } };
    }
    const baseQuery = outer.querySelector.bind(outer);
    Object.assign(outer, {
      getAttribute: (name: string) => name === MESSAGE_AUTHOR_ROLE_ATTR
        ? 'assistant-message' : name === 'data-message-id' ? 'own-assistant-2750-long' : null,
      querySelector: (selector: string) => selector === `[${MESSAGE_AUTHOR_ROLE_ATTR}]`
        ? { getAttribute: () => 'assistant-message' } : baseQuery(selector),
      // A finished turn carries the action bar; a streaming turn does not.
      closest: () => ({ querySelector: (selector: string) =>
        selector === ASSISTANT_TURN_ACTION_SELECTOR && options.turnFinished() ? {} : null }),
    });
    const doc = outer.ownerDocument;
    const propagate = (node: any) => { node.ownerDocument = doc; for (const child of node.children) propagate(child); };
    propagate(outer);
    return outer;
  }

  const plainRow = (role: 'user' | 'assistant', key: string, text: () => string, finished = false) => ({
    getAttribute: (name: string) => {
      if (name === MESSAGE_AUTHOR_ROLE_ATTR) return role === 'user' ? 'user-message' : 'assistant-message';
      return name === 'data-message-id' ? key : null;
    },
    closest: () => ({ querySelector: (selector: string) =>
      finished && selector === ASSISTANT_TURN_ACTION_SELECTOR ? {} : null }),
    querySelector: (selector: string) => selector === `[${MESSAGE_AUTHOR_ROLE_ATTR}]`
      ? { getAttribute: () => role === 'user' ? 'user-message' : 'assistant-message' } : null,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ height: 1 }),
    get innerText() { return text(); },
  });

  type Scenario = 'finished' | 'streaming' | 'growing' | 'incomplete' | 'foreign' | 'redirected';

  async function runLongReplyTurn(scenario: Scenario, timeoutMs: number, pollMs: number) {
    const root = mkdtempSync(join(tmpdir(), 'opk-2750-ac22-'));
    const invocation = randomUUID();
    const profile = join(root, 'profile');
    const output = join(root, 'reply.txt');
    const start = 20_000;
    let now = start;
    let composerText = '';
    let deliveredText = '';
    let sends = 0;
    let postSendReads = 0;
    let sleeps = 0;
    let sleepsAfterSend = 0;
    let sentAt = start;
    const documentReads = { count: 0 };
    const currentDoc = (): string => scenario === 'growing'
      ? LONG_DOC + '\n# still growing ' + documentReads.count : LONG_DOC;
    const owned = scenario === 'foreign'
      ? () => deliveredText.replace(/OPKTURNV1[0-9a-f]+/u, 'OPKTURNV1' + '77'.repeat(16)) : () => deliveredText;
    const history = [
      plainRow('user', 'data-message-id:older-user-2750', () => 'older user'),
      // #2772 AC7: the reopened chat ends on a completed historical answer.
      plainRow('assistant', 'data-message-id:older-assistant-2750', () => 'older assistant', true),
    ];
    const ownUser = plainRow('user', 'data-message-id:own-user-2750', owned);
    const assistant = buildVirtualizedAssistant({
      turnFinished: () => scenario !== 'streaming',
      cmDoc: scenario === 'incomplete' ? undefined : () => { documentReads.count += 1; return currentDoc(); },
    });
    const composer = scalarLocator({
      count: async () => 1,
      fill: async (text: string) => { composerText = text; },
      innerText: async () => composerText,
    });
    const send = vi.fn(async () => {
      sends += 1;
      sentAt = now;
      deliveredText = composerText;
      composerText = '';
    });
    const sendButton = scalarLocator({ count: async () => 1, click: send });
    const plainRows = () => sends
      ? [
        { role: 'user' as const, text: 'older user' }, { role: 'assistant' as const, text: 'older assistant' },
        { role: 'user' as const, text: deliveredText }, { role: 'assistant' as const, text: `${assembleReply(LONG_DOC)}\n\n${TEST_OWNED_END_LINE}` },
      ]
      : [{ role: 'user' as const, text: 'older user' }, { role: 'assistant' as const, text: 'older assistant' }];
    const messageNodes = {
      count: async () => plainRows().length,
      nth: (index: number) => collectionLocator(plainRows()).nth(index),
      evaluateAll: async (callback: (elements: any[], args: any) => unknown, args: any) => {
        if (sends) postSendReads += 1;
        const elements = sends ? [...history, ownUser, assistant] : history;
        const priorDocument = (globalThis as { document?: unknown }).document;
        (globalThis as { document?: unknown }).document = {
          querySelectorAll: (selector: string) => scenario === 'streaming' && sends && selector.includes('stop-button')
            ? [{ getBoundingClientRect: () => ({ height: 1 }) }] : [],
        };
        try { return callback(elements, args); }
        finally {
          if (priorDocument === undefined) delete (globalThis as { document?: unknown }).document;
          else (globalThis as { document?: unknown }).document = priorDocument;
        }
      },
    };
    const page = {
      __fakeBrowserGptPage: true,
      url: () => scenario === 'redirected' && sends ? REDIRECT : TARGET,
      isClosed: () => false,
      goto: vi.fn(async () => undefined),
      close: vi.fn(async () => undefined),
      waitForTimeout: async (ms: number) => { sleeps += 1; if (sends) sleepsAfterSend += 1; now += ms; },
      getByRole: () => scalarLocator(),
      getByText: () => scalarLocator(),
      locator: (selector: string) => {
        if (selector === COMPOSER_SELECTOR) return composer;
        if (selector === SEND_BUTTON_SELECTOR) return sendButton;
        if (selector === MESSAGE_NODE_SELECTOR) return messageNodes;
        if (scenario === 'streaming' && sends && selector === RENDERED_STOP_BUTTON_SELECTOR) {
          return scalarLocator({ count: async () => 1 });
        }
        return scalarLocator();
      },
    };
    const browserFixture = enqueueBrowserForTurn(mocks, page);
    Object.assign(browserFixture.context, { pages: () => [page] });
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.stubEnv('CHATGPT_BROWSER_TURN_STATE_DIR', root);
    try {
      const { result } = await runStateLightTurnWithStdoutCapture(runStateLightTurn, [
        '--profile', profile, '--cdp', CDP,
        '--input', join(root, 'synthetic-prompt.txt'),
        '--output', output, '--chat-url', TARGET,
        '--invocation-id', invocation, '--timeout-ms', String(timeoutMs), '--poll-ms', String(pollMs),
      ]);
      const record = readStateLightTurnObservation(configuredProfileKey(profile, CDP), invocation);
      const published = existsSync(output) ? readFileSync(output, 'utf8') : undefined;
      return {
        result, record, published, output, sends, postSendReads, sleeps, sleepsAfterSend,
        elapsedAfterSendMs: now - sentAt, documentReads: documentReads.count, page,
      };
    } finally {
      clock.mockRestore();
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      mocks.browserQueue.length = 0;
      rmSync(root, { recursive: true, force: true });
    }
  }

  it('the long-reply fixture is exactly 24,012 characters and virtualized (gap rows, partial rendered lines)', () => {
    expect(assembleReply(LONG_DOC)).toHaveLength(REPLY_LENGTH);
    expect(LONG_DOC.split('\n').length).toBeGreaterThan(520);
  });

  it('harvests a finished 24,012-character CodeMirror-virtualized reply within the poll interval, not at the deadline', async () => {
    const timeoutMs = 1_500_000;
    const pollMs = 250;
    const run = await runLongReplyTurn('finished', timeoutMs, pollMs);
    expect(run.result, JSON.stringify(run.result)).toMatchObject({ state: 'ok', send_count: 1 });
    expect(run.sends).toBe(1);
    expect(run.published).toBe(assembleReply(LONG_DOC));
    expect(run.published).toHaveLength(REPLY_LENGTH);
    expect(run.record).toMatchObject({ phase: 'harvested', send_count: 1 });
    expect(run.record.primary).toBeDefined();
    // The editor document, not the virtualized DOM rows, certified the body.
    expect(run.documentReads).toBeGreaterThanOrEqual(2);
    // Timing: the fake clock advances only by the loop's own sleeps, so elapsed
    // time is the number of poll waits times the poll interval (one bounded read
    // costs zero fake time). A few stable finished reads, nowhere near the deadline.
    // Timing, measured on the fake clock that page.waitForTimeout advances (a
    // bounded page read itself costs zero fake time). Everything before Send is
    // admission/hydration; from Send onward the finished reply must settle on
    // the first stable finished reads: at most two poll waits, each capped at
    // 1 s by the loop (Math.min(--poll-ms, 1_000) tier), i.e. seconds, not the
    // 1_500 s deadline.
    expect(run.postSendReads).toBeGreaterThanOrEqual(2);
    expect(run.postSendReads).toBeLessThanOrEqual(6);
    expect(run.sleepsAfterSend).toBeLessThanOrEqual(3);
    expect(run.elapsedAfterSendMs).toBeLessThanOrEqual(3 * 1_000);
    expect(run.elapsedAfterSendMs).toBeLessThan(timeoutMs / 100);
  });

  describe.each([
    ['still streaming (generationInProgress)', 'streaming' as const],
    ['long but growing between reads', 'growing' as const],
    ['incomplete transcript (virtualized row without the editor document)', 'incomplete' as const],
    ['foreign assistant (owned marker mismatch)', 'foreign' as const],
  ])('never harvests before the deadline: %s', (_name, scenario) => {
    it('ends without a published reply and without a harvested record', async () => {
      const timeoutMs = 120_000;
      const run = await runLongReplyTurn(scenario, timeoutMs, 250);
      expect(run.result.state, JSON.stringify(run.result)).not.toBe('ok');
      expect(run.published).toBeUndefined();
      expect(run.record.phase).not.toBe('harvested');
      expect(run.record.primary).toBeUndefined();
      // It did poll until the (fake) absolute deadline instead of settling early.
      expect(run.postSendReads).toBeGreaterThan(6);
      expect(run.elapsedAfterSendMs).toBeGreaterThanOrEqual(timeoutMs / 4);
    });
  });

  it('a conversation redirected after Send is conversation_unavailable and never harvests', async () => {
    const run = await runLongReplyTurn('redirected', 120_000, 250);
    expect(run.result.state).not.toBe('ok');
    expect(run.result, JSON.stringify(run.result)).toMatchObject({ cause: 'conversation_unavailable' });
    expect(run.published).toBeUndefined();
    expect(run.record.phase).not.toBe('harvested');
    expect(run.page.close).not.toHaveBeenCalled();
  });

  it('AC9: an attributable page reply harvests with no attachment path anywhere', async () => {
    const root = mkdtempSync(join(tmpdir(), 'opk-2750-ac9-'));
    const invocation = randomUUID();
    const profile = join(root, 'profile');
    const output = join(root, 'reply.txt');
    const reply = 'ATTRIBUTABLE PAGE REPLY WITHOUT ANY ATTACHMENT';
    let now = 20_000;
    let composerText = '';
    let deliveredText = '';
    let sends = 0;
    const rows = [
      { role: 'user' as const, text: 'older user', key: 'data-message-id:older-user-2750-ac9' },
      { role: 'assistant' as const, text: 'older assistant', key: 'data-message-id:older-assistant-2750-ac9' },
    ];
    const composer = scalarLocator({
      count: async () => 1,
      fill: async (text: string) => { composerText = text; },
      innerText: async () => composerText,
    });
    const send = vi.fn(async () => { sends += 1; deliveredText = composerText; composerText = ''; });
    const currentRows = () => sends ? [
      ...rows,
      { role: 'user' as const, text: deliveredText, key: 'data-message-id:own-user-2750-ac9' },
      { role: 'assistant' as const, text: `${reply}\n\n${TEST_OWNED_END_LINE}`, key: 'data-message-id:own-assistant-2750-ac9' },
    ] : rows;
    const messageNodes = {
      count: async () => currentRows().length,
      nth: (index: number) => collectionLocator(currentRows()).nth(index),
      evaluateAll: async () => ({
        rows: currentRows().map((row, domIndex) => ({
          ...row, domIndex, complete: true, completionReady: true, continuationVisible: false,
        })),
        pageTurnEvidence: {
          generationInProgress: false,
          observedAssistantNodes: currentRows().filter((row) => row.role === 'assistant').length,
          continueGeneratingVisible: false,
        },
      }),
    };
    const page = {
      __fakeBrowserGptPage: true, url: () => TARGET, isClosed: () => false,
      goto: vi.fn(async () => undefined), close: vi.fn(async () => undefined),
      waitForTimeout: async (ms: number) => { now += ms; },
      getByRole: () => scalarLocator(), getByText: () => scalarLocator(),
      locator: (selector: string) => {
        if (selector === COMPOSER_SELECTOR) return composer;
        if (selector === SEND_BUTTON_SELECTOR) return scalarLocator({ count: async () => 1, click: send });
        if (selector === MESSAGE_NODE_SELECTOR) return messageNodes;
        return scalarLocator();
      },
    };
    const browserFixture = enqueueBrowserForTurn(mocks, page);
    Object.assign(browserFixture.context, { pages: () => [page] });
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    vi.stubEnv('CHATGPT_BROWSER_TURN_STATE_DIR', join(root, 'state'));
    const argv = [
      '--profile', profile, '--cdp', CDP, '--input', join(root, 'synthetic-prompt.txt'),
      '--output', output, '--chat-url', TARGET, '--invocation-id', invocation, '--timeout-ms', '180000',
    ];
    try {
      const { result } = await runStateLightTurnWithStdoutCapture(runStateLightTurn, argv);
      expect(result, JSON.stringify(result)).toMatchObject({ state: 'ok', send_count: 1 });
      expect(readFileSync(output, 'utf8')).toBe(reply);
      const record = readStateLightTurnObservation(configuredProfileKey(profile, CDP), invocation);
      expect(record).toMatchObject({ phase: 'harvested', send_count: 1 });
      expect(record.primary?.target).toBe(output);
      // No attachment-bearing argument and no attachment-bearing field anywhere.
      expect(argv.filter((arg) => /attach/iu.test(arg))).toEqual([]);
      const serialized = JSON.stringify({ result, record });
      expect(serialized).not.toMatch(/attachment/iu);
      // Every absolute filesystem path the result and record mention is the
      // requested --output, or lives in this test's own isolated state/profile.
      const absolutePaths: string[] = [];
      const collect = (value: unknown): void => {
        if (typeof value === 'string') { if (value.startsWith('/')) absolutePaths.push(value); }
        else if (Array.isArray(value)) value.forEach(collect);
        else if (value && typeof value === 'object') Object.values(value).forEach(collect);
      };
      collect(result);
      collect(record);
      expect(absolutePaths.length).toBeGreaterThan(0);
      for (const path of absolutePaths) expect(path.startsWith(root), path).toBe(true);
    } finally {
      clock.mockRestore();
      vi.unstubAllEnvs();
      vi.restoreAllMocks();
      mocks.browserQueue.length = 0;
      rmSync(root, { recursive: true, force: true });
    }
  });
});

describe('Issue #2772 AC7/AC11: shared side-effect-free pre-SEND page observation', () => {
  function readOnlyPage(stop: { count: () => Promise<number>; isVisible?: () => Promise<boolean> }) {
    const mutations = { click: vi.fn(), fill: vi.fn(), type: vi.fn(), press: vi.fn(), goto: vi.fn(), close: vi.fn() };
    const page = {
      ...mutations,
      locator: vi.fn(() => ({ ...stop, click: mutations.click, fill: mutations.fill })),
      evaluate: vi.fn(async () => { throw new Error('no transcript in this fixture'); }),
      url: () => 'https://chatgpt.com/c/11111111-1111-4111-8111-111111111111',
      isClosed: () => false,
    };
    return { page, mutations };
  }

  it.each([
    ['visible Stop', { count: async () => 1, isVisible: async () => true }, 'stop_visible'],
    ['unreadable Stop count', { count: async () => { throw new Error('detached'); } }, 'unreadable'],
    ['Stop present without a visibility reader', { count: async () => 1 }, 'unreadable'],
  ] as const)('%s is a named busy predicate with zero page mutation', async (_name, stop, predicate) => {
    const { page, mutations } = readOnlyPage(stop);
    const result = await observePreSendPagePredicate(page, Date.now() + 5_000);
    expect(result).toEqual({ verdict: 'busy', predicate });
    for (const mutation of Object.values(mutations)) expect(mutation).not.toHaveBeenCalled();
  });

  describe('idle requires a completed newest assistant answering an earlier user turn', () => {
    const carrier = (role: 'user' | 'assistant', domIndex: number, extra: Record<string, unknown> = {}) => ({
      role, domIndex, text: role + ' text ' + domIndex, fingerprint: 'f' + domIndex, key: 'k' + domIndex, ...extra,
    });
    const observation = (carriers: unknown[], extra: Record<string, unknown> = {}) => ({
      messages: [], ownedWindowCompletionReady: false, transcriptIncomplete: false,
      snapshot: { complete: true, carriers }, pageTurnEvidence: { generationInProgress: false }, ...extra,
    }) as any;
    it.each([
      ['completed last assistant', [carrier('user', 0), carrier('assistant', 1, { completionReady: true })], {}, true],
      ['DOM order, not array order, decides the newest', [carrier('assistant', 1, { completionReady: true }), carrier('user', 0)], {}, true],
      ['trailing unanswered user turn', [carrier('user', 0), carrier('assistant', 1, { completionReady: true }), carrier('user', 2)], {}, false],
      ['user only', [carrier('user', 0)], {}, false],
      ['unfinished last assistant', [carrier('user', 0), carrier('assistant', 1, { completionReady: false })], {}, false],
      ['completion unknown', [carrier('user', 0), carrier('assistant', 1)], {}, false],
      ['Continue on last assistant', [carrier('user', 0), carrier('assistant', 1, { completionReady: true, continuationVisible: true })], {}, false],
      ['empty last assistant', [carrier('user', 0), carrier('assistant', 1, { completionReady: true, text: '  ' })], {}, false],
      ['assistant with no earlier user', [carrier('assistant', 0, { completionReady: true })], {}, false],
      ['incomplete transcript', [carrier('user', 0), carrier('assistant', 1, { completionReady: true })], { transcriptIncomplete: true }, false],
      ['generation unknown', [carrier('user', 0), carrier('assistant', 1, { completionReady: true })], { pageTurnEvidence: {} }, false],
    ] as const)('%s', (_name, carriers, extra, idle) => {
      expect(__testPreSendLastTurnCompleted(observation([...carriers], extra))).toBe(idle);
    });
  });

  it('an expired deadline is unreadable busy, never idle', async () => {
    const { page } = readOnlyPage({ count: async () => 0 });
    expect(await observePreSendPagePredicate(page, Date.now() - 1)).toEqual({ verdict: 'busy', predicate: 'unreadable' });
  });
});

describe('Issue #2854 ordinary fresh last-safe dispatch cutoff', () => {
  const READ_RESERVE_MS = 4 * 5_000;
  const DISPATCH_OBSERVATION_MS = 30_000;
  const TERMINAL_PROBE_MS = 5_000;

  it('keeps every post-Send reserve, even inside the incumbent first 60 s window', () => {
    const start = 100_000;
    // Short budget: the safe cutoff falls inside the first window instead of being floored at 60 s.
    expect(__testSendDelivery.freshLastSafeDispatchMs(start, start + 90_000))
      .toBe(start + 90_000 - DISPATCH_OBSERVATION_MS - READ_RESERVE_MS - TERMINAL_PROBE_MS);
    // Long budget: dispatch stays before freshUnboundReturnByMs minus observation, reads and terminal probe.
    const unbound = start + 300_000;
    expect(__testSendDelivery.freshLastSafeDispatchMs(start, unbound))
      .toBe(unbound - DISPATCH_OBSERVATION_MS - READ_RESERVE_MS - TERMINAL_PROBE_MS);
    // Very long budget: the existing bounded readiness total still caps the wait.
    expect(__testSendDelivery.freshLastSafeDispatchMs(start, start + 3_600_000))
      .toBe(start + 600_000 - TERMINAL_PROBE_MS);
    // The 300 s session first-payload owner cutoff is not an input of the ordinary bound.
    expect(__testSendDelivery.freshLastSafeDispatchMs.length).toBe(2);
  });

  const lateReadinessPage = (clock: { now: number }, stopAt = Number.POSITIVE_INFINITY) => ({
    __fakeBrowserGptPage: true,
    waitForTimeout: vi.fn(async (ms: number) => { clock.now += ms; }),
    locator: vi.fn(() => ({
      count: async () => (clock.now >= stopAt ? 1 : 0),
      isVisible: async () => clock.now >= stopAt,
    })),
  });

  it.each([
    ['before the cutoff', 120_000, 'enabled'],
    ['exactly at the cutoff', 200_000, 'never_enabled'],
    ['never', Number.POSITIVE_INFINITY, 'never_enabled'],
  ] as const)('a healthy owned Send enabled %s returns %s', async (_label, enabledAfterMs, expected) => {
    const clock = { now: 0 };
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    try {
      const button = {
        count: vi.fn(async () => 1),
        isVisible: vi.fn(async () => true),
        isEnabled: vi.fn(async () => clock.now >= enabledAfterMs),
      };
      const assertOwner = vi.fn();
      clock.now = 60_000;
      const outcome = await __testSendDelivery.waitForExtendedFreshSendButton(
        lateReadinessPage(clock), button, assertOwner, 200_000,
      );
      expect(outcome).toBe(expected);
      if (expected === 'enabled') expect(clock.now).toBeLessThan(200_000);
      expect(assertOwner).toHaveBeenCalled();
    } finally {
      spy.mockRestore();
    }
  });

  it('a Stop that appears during the late window is busy, never a Send license', async () => {
    const clock = { now: 60_000 };
    const spy = vi.spyOn(Date, 'now').mockImplementation(() => clock.now);
    try {
      const button = { count: vi.fn(async () => 1), isVisible: vi.fn(async () => true), isEnabled: vi.fn(async () => false) };
      expect(await __testSendDelivery.waitForExtendedFreshSendButton(
        lateReadinessPage(clock, 90_000), button, () => {}, 200_000,
      )).toBe('busy');
      expect(clock.now).toBeLessThan(200_000);
    } finally {
      spy.mockRestore();
    }
  });
});
