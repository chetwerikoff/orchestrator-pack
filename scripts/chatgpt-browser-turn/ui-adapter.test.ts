import { describe, expect, it, vi } from 'vitest';
import { __testFreshSend, __testComposerMutation } from './state-light-turn-base.ts';
import {
  ACCOUNT_LOAD_ERROR_HEADING_SELECTOR,
  CONVERSATION_LOAD_ERROR_HEADING_SELECTOR,
  classifyProductWall,
  classifyConversationProductWall,
  isConversationLengthLimitBanner,
  observeHeldPageConversation429,
  heldPage429Diagnostic,
  probeConversationLoadError,
  probeAccountLoadError,
  createFreshIdentityRetention,
  enterExecutionRecoveryProductWallScope,
  observeFreshConversationUrl,
  productStatusText,
  promoteFreshCanonicalIdentity,
  projectConversationUrlMatchesProject,
} from './ui-adapter.ts';
import { generateOwnedPromptMarker, wrapOwnedPromptPayload } from './owned-prompt-marker.ts';
import {
  ASSISTANT_MESSAGE_SELECTOR,
  COMPOSER_SELECTOR,
  CONVERSATION_TURN_SECTION_SELECTOR,
  MESSAGE_AUTHOR_ROLE_ATTR,
  MESSAGE_NODE_SELECTOR,
  REGENERATE_THREAD_ERROR_BUTTON_SELECTOR,
  PRODUCT_STATUS_PROBE_SELECTORS,
} from './product-page-selectors.ts';

const TIMEOUT_TEXT = 'Message delivery timed out. Please try again.';

function recoveryPage(options: { generationActive: boolean; laterUser?: boolean; statusReadDelayMs?: number }) {
  const marker = generateOwnedPromptMarker(() => new Uint8Array(16).fill(0x11));
  const turns = ['conversation-turn-1', 'conversation-turn-2'];
  const section = (key: string) => ({ getAttribute: (name: string) => name === 'data-turn-key' ? key : null });
  const userTurn = section(turns[0]!);
  const assistantTurn = section(turns[1]!);
  const retry = { innerText: 'Retry' };
  const roleMarker = (style: string) => ({
    getAttribute: (name: string) => name === MESSAGE_AUTHOR_ROLE_ATTR ? style : null,
  });
  const user = {
    getAttribute: () => null,
    innerText: wrapOwnedPromptPayload(marker, 'PROMPT'),
    closest: () => userTurn,
    querySelector: (selector: string) => selector === `[${MESSAGE_AUTHOR_ROLE_ATTR}]` ? roleMarker('user-message') : null,
  };
  const assistant = {
    getAttribute: () => null,
    innerText: `${TIMEOUT_TEXT}\nRetry`,
    closest: () => assistantTurn,
    querySelectorAll: (selector: string) => selector === 'p' ? [{ innerText: TIMEOUT_TEXT }] : [],
    querySelector: (selector: string) => selector === `[${MESSAGE_AUTHOR_ROLE_ATTR}]`
      ? roleMarker('assistant-message')
      : selector === REGENERATE_THREAD_ERROR_BUTTON_SELECTOR ? retry : null,
  };
  const elements = options.laterUser ? [user, assistant, {
    getAttribute: () => null,
    innerText: 'a newer user turn',
    closest: () => section('conversation-turn-3'),
    querySelector: (selector: string) => selector === `[${MESSAGE_AUTHOR_ROLE_ATTR}]` ? roleMarker('user-message') : null,
  }] : [user, assistant];
  let reads = 0;
  const page = {
    waitForTimeout: async () => undefined,
    locator: (selector: string) => {
      if (selector === COMPOSER_SELECTOR) return { count: async () => 1 };
      if (selector === MESSAGE_NODE_SELECTOR) return {
        evaluateAll: (callback: (nodes: Element[], args: unknown) => unknown, args: unknown) => {
          reads++;
          for (const element of elements) Object.assign(element, { getBoundingClientRect: () => ({ height: 1 }) });
          const prior = (globalThis as { document?: unknown }).document;
          (globalThis as { document?: unknown }).document = {
            querySelectorAll: (query: string) => {
              if (query === CONVERSATION_TURN_SECTION_SELECTOR) return options.laterUser
                ? [...turns.map(section), section('conversation-turn-3')]
                : turns.map(section);
              if (query === ASSISTANT_MESSAGE_SELECTOR) return [assistant];
              return [];
            },
            querySelector: (query: string) => options.generationActive && query.includes('stop-button')
              ? {}
              : options.generationActive && query.includes('aria-busy') ? {} : null,
          };
          try {
            return callback(elements as unknown as Element[], args);
          } finally {
            if (prior === undefined) delete (globalThis as { document?: unknown }).document;
            else (globalThis as { document?: unknown }).document = prior;
          }
        },
      };
      if (selector === PRODUCT_STATUS_PROBE_SELECTORS[0] && options.statusReadDelayMs) return {
        count: async () => 1,
        nth: () => ({
          innerText: async () => {
            await new Promise((resolve) => setTimeout(resolve, options.statusReadDelayMs));
            return TIMEOUT_TEXT;
          },
        }),
      };
      return { count: async () => 0, nth: () => ({ innerText: async () => '' }) };
    },
  };
  return { page, getReads: () => reads };
}

describe('owned-turn product recovery confirmation', () => {
  it('confirms the exact timeout banner in two reads even when the generation selector is stale', async () => {
    const fake = recoveryPage({ generationActive: true, statusReadDelayMs: 600 });
    const leaveScope = enterExecutionRecoveryProductWallScope();
    try {
      const surface = await productStatusText(fake.page, 2_000);
      expect(fake.getReads()).toBe(2);
      expect(classifyProductWall(surface)).toEqual({
        state: 'recovery_required',
        cause: 'message_delivery_timed_out',
      });
    } finally {
      leaveScope();
    }
  });

  it('keeps the newer-user-turn ownership gate when the same banner and Retry remain visible', async () => {
    const fake = recoveryPage({ generationActive: true, laterUser: true });
    const leaveScope = enterExecutionRecoveryProductWallScope();
    try {
      const surface = await productStatusText(fake.page, 2_000);
      expect(fake.getReads()).toBe(1);
      expect(classifyProductWall(surface)).toEqual({ wall_kind: 'none', matched_text: 'none', matched_selector: 'none' });
    } finally {
      leaveScope();
    }
  });
});


describe('Issue #2538 full-page account load error', () => {
  it.each([
    "We couldn't load your account",
    'We couldn’t   load your account',
    "We couldn't\nload your account.",
  ])('recognizes the exact owned product heading %j before sign-in copy', async (heading) => {
    const page = {
      locator: (selector: string) => ({
        count: async () => selector === ACCOUNT_LOAD_ERROR_HEADING_SELECTOR ? 1
          : selector === '[role="alert"]' ? 1 : 0,
        nth: () => ({ innerText: async () => selector === '[role="alert"]'
          ? 'Try reloading, or sign out and sign in again' : heading }),
      }),
    };
    const direct = await probeAccountLoadError(page, 1000);
    expect(direct).toMatchObject({ wall_kind: 'account_load_error', matched_selector: ACCOUNT_LOAD_ERROR_HEADING_SELECTOR });
    const surface = await productStatusText(page, 1000);
    expect(classifyProductWall(surface)).toMatchObject({
      wall_kind: 'account_load_error',
      matched_text: heading,
    });
  });

  it('never turns an assistant quotation or ordinary sign-in wall into an account error', async () => {
    const quote = "We couldn't load your account";
    expect(classifyProductWall({ composer: true, text: quote, parts: [
      { selector: '[data-message-author-role="assistant"]', text: quote },
    ] })).toMatchObject({ wall_kind: 'none' });
    expect(classifyProductWall({ composer: false, text: 'Sign in to continue',
      parts: [{ selector: '[role="alert"]', text: 'Sign in to continue' }],
    })).toMatchObject({ wall_kind: 'login' });
    const quotedPage = {
      locator: (selector: string) => ({
        count: async () => Number(selector === COMPOSER_SELECTOR || selector === ACCOUNT_LOAD_ERROR_HEADING_SELECTOR),
        nth: () => ({ innerText: async () => quote }),
      }),
    };
    expect(await probeAccountLoadError(quotedPage, 1000)).toBeNull();
  });
});

describe('Issue #2489 product-status advisory classification', () => {
  const none = { wall_kind: 'none', matched_text: 'none', matched_selector: 'none' };
  for (const record of [
    { label: 'generic error toast', text: 'Something went wrong. Please try again later.', expected: 'none' },
    { label: 'usage-remaining warning', text: 'You have 20% usage remaining', expected: 'none' },
    { label: 'unrelated reached phrase', text: "You've reached a milestone", expected: 'none' },
    { label: 'explicit exhausted quota', text: "You've reached your usage limit", expected: 'quota' },
    { label: 'rate limiting', text: 'Too many requests', expected: 'rate_limit' },
    { label: 'human challenge', text: 'Verify you are human', expected: 'challenge' },
    { label: 'login prompt', text: 'Sign in to continue', expected: 'login' },
  ] as const) {
    for (const composer of [true, false]) {
      it(record.label + ' with composer=' + composer + ' never becomes a terminal state', () => {
        const classified = classifyProductWall({ text: record.text, composer });
        expect(classified).toEqual(record.label === 'generic error toast'
          ? { wall_kind: 'none', matched_text: record.text, matched_selector: 'none' }
          : record.expected === 'none'
            ? none
            : { wall_kind: record.expected, matched_text: record.text, matched_selector: 'none' });
        expect(classified).not.toHaveProperty('state');
      });
    }
  }

  for (const { kind, text, selector, composer } of [
    { kind: 'challenge', text: 'Verify you are human', selector: '[role="dialog"]', composer: true },
    { kind: 'quota', text: "You've reached your usage limit", selector: '[data-testid*="limit"]', composer: false },
    { kind: 'rate_limit', text: 'Too many requests', selector: '[data-testid*="error"]', composer: true },
    { kind: 'login', text: 'Sign in to continue', selector: '[data-testid*="login"]', composer: false },
  ] as const) {
    it('retains the exact matched ' + kind + ' node and selector', async () => {
      const page = {
        locator: (requested: string) => ({
          count: async () => requested === COMPOSER_SELECTOR ? Number(composer) : Number(requested === selector),
          nth: () => ({ innerText: async () => text }),
        }),
      };
      const surface = await productStatusText(page);
      expect(surface).toEqual({ text, composer, parts: [{ selector, text }] });
      expect(classifyProductWall(surface)).toEqual({
        wall_kind: kind, matched_text: text, matched_selector: selector,
      });
    });
  }

  it('retains the exact generic retry alert node without a terminal state', async () => {
    const text = 'Something went wrong. Please try again later.';
    const selector = '[role="alert"]';
    const page = {
      locator: (requested: string) => ({
        count: async () => requested === COMPOSER_SELECTOR ? 1 : Number(requested === selector),
        nth: () => ({ innerText: async () => text }),
      }),
    };
    const surface = await productStatusText(page);
    expect(surface).toEqual({ text, composer: true, parts: [{ selector, text }] });
    const diagnostic = classifyProductWall(surface);
    expect(diagnostic).toEqual({ wall_kind: 'none', matched_text: text, matched_selector: selector });
    expect(diagnostic).not.toHaveProperty('state');
    expect(diagnostic).not.toHaveProperty('cause');
    expect(classifyProductWall({ ...surface, text: text + 'X'.repeat(600), parts: [{ selector, text: text + 'X'.repeat(600) }] }).matched_text)
      .toBe((text + 'X'.repeat(600)).slice(0, 500));
  });

  it('bounds the exact matched node to 500 characters while preserving its source', async () => {
    const text = `Too many requests XXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXXX`;
    const selector = '[role="alert"]';
    const page = {
      locator: (requested: string) => ({
        count: async () => Number(requested === selector || requested === COMPOSER_SELECTOR),
        nth: () => ({ innerText: async () => text }),
      }),
    };
    const surface = await productStatusText(page);
    expect(classifyProductWall(surface)).toEqual({
      wall_kind: 'rate_limit',
      matched_text: text.slice(0, 500),
      matched_selector: selector,
    });
  });

  it('keeps challenge preference across separate product-owned selectors', () => {
    expect(classifyProductWall({
      text: "You've reached your usage limit\nVerify you are human",
      composer: false,
      parts: [
        { selector: '[role="alert"]', text: "You've reached your usage limit" },
        { selector: '[role="dialog"]', text: 'Verify you are human' },
      ],
    })).toEqual({
      wall_kind: 'challenge',
      matched_text: 'Verify you are human',
      matched_selector: '[role="dialog"]',
    });
  });
});

describe('fresh project conversation identity', () => {
  const projectUrl = 'https://chatgpt.com/g/g-p-6a1920e1c1608191bef6089396d947b4-orchestrator-pack/project';
  const conversationUuid = '6ab8cb78-4e14-83ec-92ff-3e7b67611185';
  const conversationUrl = 'https://chatgpt.com/g/g-p-6a1920e1c1608191bef6089396d947b4-orchestrator-pack/c/6ab8cb78-4e14-83ec-92ff-3e7b67611185';

  it('retains only same-project observed conversation URLs', () => {
    const retention = createFreshIdentityRetention();

    observeFreshConversationUrl(retention, conversationUrl, projectUrl);
    observeFreshConversationUrl(
      retention,
      'https://chatgpt.com/g/g-p-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-other/c/6ab8cb78-4e14-83ec-92ff-3e7b67611185',
      projectUrl,
    );

    expect(retention.observedConversationUrls).toEqual([conversationUrl]);
  });

  it('builds the canonical conversation URL from the project identity root, not /project', () => {
    const userMessageId = 'user-message-2174';
    const retention = createFreshIdentityRetention();
    const network = {
      messages: [{ id: userMessageId, role: 'user', conversationId: conversationUuid }],
      serviceSubmittedUserIds: new Set([userMessageId]),
    };

    const canonical = promoteFreshCanonicalIdentity(
      retention,
      {
        cdp: 'http://127.0.0.1:9222',
        profile: 'test-profile',
        projectUrl,
        newChat: true,
        timeoutMs: 30_000,
      },
      network as any,
      userMessageId,
    );

    expect(canonical).toBe(conversationUrl);
  });
  it('accepts stable-id slug/unslugged canonical aliases, but not a foreign id or root /c', () => {
    const stableProject = 'https://chatgpt.com/g/g-p-6a1920e1c1608191bef6089396d947b4';
    const sameId = `${stableProject}/c/${conversationUuid}`;
    const foreignId = 'https://chatgpt.com/g/g-p-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa/c/' + conversationUuid;
    expect(projectConversationUrlMatchesProject(conversationUrl, stableProject)).toBe(true);
    expect(projectConversationUrlMatchesProject(sameId, projectUrl)).toBe(true);
    expect(projectConversationUrlMatchesProject(foreignId, projectUrl)).toBe(false);
    expect(projectConversationUrlMatchesProject('https://chatgpt.com/c/' + conversationUuid, projectUrl)).toBe(false);
    expect(projectConversationUrlMatchesProject(sameId.replace('6ab8cb78-', 'xxxxxxxx-'), projectUrl)).toBe(false);
    expect(projectConversationUrlMatchesProject(sameId.replace('chatgpt.com', 'example.com'), projectUrl)).toBe(false);
    expect(projectConversationUrlMatchesProject(sameId.replace('chatgpt.com', 'chatgpt.com:8443'), projectUrl)).toBe(false);
  });

  it('rejects an unrelated nested route on the selected stable project', () => {
    const project = 'https://chatgpt.com/g/g-p-6a1920e1c1608191bef6089396d947b4';
    expect(projectConversationUrlMatchesProject(project + '/other-route/c/' + conversationUuid, projectUrl)).toBe(false);
    expect(projectConversationUrlMatchesProject(project + '/c/' + conversationUuid + '/other-route', projectUrl)).toBe(false);
  });

});


describe('Issue #2541 invocation-owned fresh composer without a profile lock', () => {
  it('does not expose a profile-wide pre-Send lock', () => {
    expect(__testFreshSend).not.toHaveProperty('acquireFreshSendLock');
  });

  it('ignores editor whitespace around a backticked https URL but rejects changed content', () => {
    const payload = 'Reply OK for `https://example.com/2497`';
    expect(__testFreshSend.renderedPayloadMatches('Reply OK for ` https://example.com/2497 `', payload)).toBe(true);
    expect(__testFreshSend.renderedPayloadMatches('Reply OK for ` https://example.com/2498 `', payload)).toBe(false);
    expect(__testFreshSend.renderedPayloadMatches(undefined, payload)).toBe(false);
  });

  it('replaces a stale draft and clears a failed payload without foregrounding (#2497 d)', async () => {
    const actions: string[] = [];
    let text = 'leftover OPKTURN draft';
    const composer = {
      count: async () => 1,
      isVisible: async () => true,
      isEnabled: async () => true,
      isEditable: async () => true,
      click: async () => {},
      innerText: async () => { actions.push('read'); return text; },
      fill: async (value: string) => { actions.push('fill'); text = value; },
    };
    const page = {
      bringToFront: async () => { actions.push('front'); },
      locator: () => composer,
    };
    expect(await __testComposerMutation.mutateComposerOrCause(page, 'new draft', Date.now() + 2_000)).toBeNull();
    expect(text).toBe('new draft');
    expect(actions).toContain('fill');
    await __testFreshSend.clearFreshComposerDraft(page);
    expect(text).toBe('');
    expect(actions).not.toContain('front');
  });

  it('ignores draft-clear failures', async () => {
    await expect(__testFreshSend.clearFreshComposerDraft({
      bringToFront: async () => {},
      locator: () => ({ fill: async () => { throw new Error('closed'); } }),
    })).resolves.toBeUndefined();
  });
});


const CONVERSATION_2617 = 'https://chatgpt.com/c/26172617-2617-4617-8617-261726172617';
const FETCH_2617 = 'https://chatgpt.com/backend-api/conversations/26172617-2617-4617-8617-261726172617?num_turns=20';
const EXACT_FETCH_2617 = 'https://chatgpt.com/backend-api/conversations/26172617-2617-4617-8617-261726172617';
const POLL_2723 = EXACT_FETCH_2617 + '?num_turns=10&include_has_versions=true';

function held429PageFixture() {
  const listeners = new Map<string, Set<(arg: any) => void>>();
  let heading = '';
  let composer = false;
  let messages = false;
  const page = {
    on: (type: string, cb: (arg: any) => void) => {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type)!.add(cb);
    },
    off: (type: string, cb: (arg: any) => void) => listeners.get(type)?.delete(cb),
    emit: (type: string, arg: any) => {
      for (const listener of listeners.get(type) ?? []) listener(arg);
    },
    locator: (selector: string) => ({
      count: async () => selector === COMPOSER_SELECTOR ? Number(composer)
        : selector === MESSAGE_NODE_SELECTOR ? Number(messages)
          : selector === CONVERSATION_LOAD_ERROR_HEADING_SELECTOR ? Number(Boolean(heading)) : 0,
      nth: () => ({ innerText: async () => heading }),
    }),
  };
  const request = (url: string, method = 'GET', body?: string, headers: Record<string, string> = {}) => ({
    url: () => url, method: () => method, postData: () => body, headers: () => headers,
  });
  const dispatch = (req: ReturnType<typeof request>, status: number) => {
    page.emit('request', req);
    page.emit('response', { request: () => req, status: () => status });
  };
  return {
    page, request, dispatch,
    setHeading: (value: string) => { heading = value; },
    setComposer: (value: boolean) => { composer = value; },
    setMessages: (value: boolean) => { messages = value; },
  };
}

describe('conversation fetch HTTP 429 — exact held-page source and generic full-page wall (#2617)', () => {
  // Architect decision #2723 reverses the former no-heading case: a query-GET
  // 429 is the wall only once the full-page load failure is visible.
  it('retains numeric target status/source with the load heading and first 429 -> 200 stickiness', async () => {
    const fixture = held429PageFixture();
    const first = vi.fn();
    const witness = observeHeldPageConversation429(fixture.page, CONVERSATION_2617, first);
    const target = fixture.request(FETCH_2617);
    fixture.dispatch(target, 429);
    fixture.dispatch(fixture.request(FETCH_2617), 200);
    expect(first).not.toHaveBeenCalled();
    fixture.setHeading('Could not load this ChatGPT conversation');
    const classified = classifyConversationProductWall(await productStatusText(fixture.page, 500));
    expect(classified).toEqual({
      wall_kind: 'conversation_fetch_http_429', http_status: 429, status_source: 'owned_page_response',
      matched_text: 'Could not load this ChatGPT conversation',
      matched_selector: CONVERSATION_LOAD_ERROR_HEADING_SELECTOR,
    });
    expect(first).toHaveBeenCalledTimes(1);
    expect(heldPage429Diagnostic(fixture.page)).toEqual({
      ...classified, matched_text: 'none', matched_selector: 'none',
    });
    witness.dispose();
    expect(heldPage429Diagnostic(fixture.page)).toBeUndefined();
  });

  it('ignores a client num_turns poll 429 on a loaded page (#2723)', async () => {
    const fixture = held429PageFixture();
    fixture.setComposer(true);
    fixture.setMessages(true);
    const first = vi.fn();
    const witness = observeHeldPageConversation429(fixture.page, CONVERSATION_2617, first);
    fixture.dispatch(fixture.request(POLL_2723), 429);
    expect(classifyConversationProductWall(await productStatusText(fixture.page, 500)))
      .toMatchObject({ wall_kind: 'none' });
    expect(witness.current()).toBeUndefined();
    expect(heldPage429Diagnostic(fixture.page)).toBeUndefined();
    expect(first).not.toHaveBeenCalled();
    fixture.dispatch(fixture.request(EXACT_FETCH_2617), 429);
    expect(witness.current()).toMatchObject({ wall_kind: 'conversation_fetch_http_429', http_status: 429 });
    expect(first).toHaveBeenCalledTimes(1);
    witness.dispose();
  });

  it('drops an unconfirmed poll 429 at navigation (#2723)', async () => {
    const fixture = held429PageFixture();
    const witness = observeHeldPageConversation429(fixture.page, CONVERSATION_2617);
    fixture.dispatch(fixture.request(POLL_2723), 429);
    witness.beforeNavigation();
    fixture.setHeading('Could not load this ChatGPT conversation');
    await productStatusText(fixture.page, 500);
    expect(witness.current()).toBeUndefined();
    witness.dispose();
  });

  it('accepts a late active-epoch 429 after target 200, without inferring status from /conversation/init 200', () => {
    const fixture = held429PageFixture();
    const witness = observeHeldPageConversation429(fixture.page, CONVERSATION_2617);
    fixture.dispatch(fixture.request(FETCH_2617), 200);
    fixture.dispatch(fixture.request('https://chatgpt.com/backend-api/conversation/init'), 200);
    expect(witness.current()).toBeUndefined();
    fixture.dispatch(fixture.request(EXACT_FETCH_2617), 429);
    expect(witness.current()).toMatchObject({ wall_kind: 'conversation_fetch_http_429', http_status: 429 });
    witness.dispose();
  });

  it('ignores uninstrumented pre-attachment, previous epoch and foreign Page/URL/method responses', () => {
    const fixture = held429PageFixture();
    const oldPage = held429PageFixture();
    const oldRequest = oldPage.request(FETCH_2617);
    oldPage.dispatch(oldRequest, 429); // No witness attached yet: never replayed.
    const witness = observeHeldPageConversation429(fixture.page, CONVERSATION_2617);
    const stale = fixture.request(FETCH_2617);
    fixture.page.emit('request', stale);
    witness.beforeNavigation();
    fixture.page.emit('response', { request: () => stale, status: () => 429 });
    fixture.page.emit('response', { request: () => fixture.request(FETCH_2617), status: () => 429 });
    fixture.dispatch(fixture.request(FETCH_2617, 'POST'), 429);
    fixture.dispatch(fixture.request('https://chatgpt.com/backend-api/conversations/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'), 429);
    fixture.dispatch(fixture.request(FETCH_2617.replace('chatgpt.com', 'example.com')), 429);
    fixture.dispatch(fixture.request('https://chatgpt.com/backend-api/conversation/init'), 429);
    expect(witness.current()).toBeUndefined();
    const oldWitness = observeHeldPageConversation429(oldPage.page,
      'https://chatgpt.com/c/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    oldPage.dispatch(oldPage.request(FETCH_2617), 429);
    expect(oldWitness.current()).toBeUndefined();
    expect(witness.current()).toBeUndefined();
    witness.dispose();
    oldWitness.dispose();
  });

  it.each([true, false])('ignores sidebar-list 429 with exact GET 200 in either order (list first: %s)', (listFirst) => {
    const fixture = held429PageFixture();
    const witness = observeHeldPageConversation429(fixture.page, CONVERSATION_2617);
    const list = () => fixture.dispatch(fixture.request('https://chatgpt.com/backend-api/conversations?offset=0&limit=50'), 429);
    if (listFirst) list();
    fixture.dispatch(fixture.request(FETCH_2617), 200);
    if (!listFirst) list();
    expect(witness.current()).toBeUndefined();
    expect(classifyConversationProductWall({
      composer: true, text: 'Recents: Unable to load history', parts: [
        { selector: '[data-testid="sidebar"]', text: 'Recents: Unable to load history' },
      ],
    })).toMatchObject({ wall_kind: 'none' });
    fixture.dispatch(fixture.request(EXACT_FETCH_2617), 429);
    expect(witness.current()).toMatchObject({ wall_kind: 'conversation_fetch_http_429', http_status: 429 });
    witness.dispose();
  });

  const marker = `OPKTURNV1${'ab'.repeat(16)}`;
  const submission = (text: string) => JSON.stringify({ messages: [
    { author: { role: 'user' }, content: { content_type: 'text', parts: [text] } },
  ] });
  it.each(['', '/'])('accepts only a dispatched own marker-attributed Send response (%s)', (slash) => {
    const fixture = held429PageFixture();
    const first = vi.fn();
    const witness = observeHeldPageConversation429(fixture.page, CONVERSATION_2617, first);
    witness.markDispatch(marker);
    const request = fixture.request(`https://chatgpt.com/backend-api/f/conversation${slash}`, 'POST', submission(`${marker}\n\nPROMPT`));
    fixture.page.emit('request', request);
    fixture.page.emit('response', { request: () => ({ ...request }), status: () => 429 });
    expect(witness.current()).toBeUndefined();
    fixture.page.emit('response', { request: () => request, status: () => 429 });
    expect(witness.current()).toEqual({ wall_kind: 'rate_limit', http_status: 429, status_source: 'owned_page_response' });
    expect(first).toHaveBeenCalledTimes(1);
    witness.dispose();
  });

  it.each(['', '/'])('counts an actual marked POST once without requiring a reply or status (%s)', (slash) => {
    const fixture = held429PageFixture();
    const witness = observeHeldPageConversation429(fixture.page, CONVERSATION_2617);
    witness.markDispatch(marker, `${marker}\n\nPROMPT`);
    const request = fixture.request(
      `https://chatgpt.com/backend-api/f/conversation${slash}`,
      'POST', submission(`${marker}\n\nPROMPT`),
    );
    expect(witness.ownSubmissionIssued()).toBe(false);
    // A response without the original request event is not issuance.
    fixture.page.emit('response', { request: () => request, status: () => 200 });
    expect(witness.ownSubmissionIssued()).toBe(false);
    fixture.page.emit('request', request);
    expect(witness.ownSubmissionIssued()).toBe(true);
    expect(witness.current()).toBeUndefined(); // Own POST alone never proves acceptance or an answer.
    fixture.page.emit('request', request);
    fixture.page.emit('response', { request: () => request, status: () => 200 });
    expect(witness.ownSubmissionIssued()).toBe(true); // One latched request, no per-event count.
    witness.beforeNavigation();
    expect(witness.ownSubmissionIssued()).toBe(false); // Stale epoch has no count authority.
    witness.dispose();
  });

  it('rejects a second marker token for D46 issuance but preserves D45 own-POST 429', () => {
    const fixture = held429PageFixture();
    const first = vi.fn();
    const witness = observeHeldPageConversation429(fixture.page, CONVERSATION_2617, first);
    // Keep the request identical to the invocation's actual filled text:
    // only the count-only duplicate-token predicate may reject issuance.
    const duplicatedText = `${marker}\n\nPROMPT \n${marker}`;
    witness.markDispatch(marker, duplicatedText);
    const request = fixture.request('https://chatgpt.com/backend-api/f/conversation', 'POST',
      submission(duplicatedText));
    fixture.page.emit('request', request);
    fixture.page.emit('request', request);
    expect(witness.ownSubmissionIssued()).toBe(false);
    fixture.page.emit('response', { request: () => request, status: () => 429 });
    expect(witness.current()).toEqual({
      wall_kind: 'rate_limit', http_status: 429, status_source: 'owned_page_response',
    });
    expect(witness.ownSubmissionIssued()).toBe(false);
    expect(first).toHaveBeenCalledTimes(1);
    witness.dispose();
  });

  it('does not count a same-marker POST whose user content differs from the filled invocation payload', () => {
    const fixture = held429PageFixture();
    const witness = observeHeldPageConversation429(fixture.page, CONVERSATION_2617);
    witness.markDispatch(marker, `${marker}\n\nPROMPT`);
    const request = fixture.request('https://chatgpt.com/backend-api/f/conversation', 'POST',
      submission(`${marker}\n\nDIFFERENT USER TEXT`));
    fixture.page.emit('request', request);
    fixture.page.emit('response', { request: () => request, status: () => 200 });
    expect(witness.ownSubmissionIssued()).toBe(false);
    expect(witness.current()).toBeUndefined();
    witness.dispose();
  });

  it.each(['markerless', 'mismatch', 'quoted', 'metadata', 'duplicate', 'duplicate-parts', 'multiple-parts', 'unreadable', 'absent',
    'pre-dispatch', 'stale-epoch', 'foreign-page', 'wrong-origin', 'wrong-method', 'plain-route'])(
    'rejects ambiguous or unrelated Send 429: %s', (mode) => {
      const fixture = held429PageFixture();
      const foreign = held429PageFixture();
      const witness = observeHeldPageConversation429(fixture.page, CONVERSATION_2617);
      let body: string | undefined = submission(`${marker}\n\nPROMPT`);
      if (mode === 'markerless') body = submission('PROMPT');
      if (mode === 'mismatch') body = submission(`OPKTURNV1${'cd'.repeat(16)}\n\nPROMPT`);
      if (mode === 'quoted') body = submission(`quoted ${marker}`);
      if (mode === 'metadata') body = JSON.stringify({ metadata: marker, messages: JSON.parse(submission('PROMPT')).messages });
      if (mode === 'duplicate') body = JSON.stringify({ messages: [...JSON.parse(body).messages, ...JSON.parse(body).messages] });
      if (mode === 'duplicate-parts' || mode === 'multiple-parts') {
        const parsed = JSON.parse(body);
        parsed.messages[0].content.parts.push(mode === 'duplicate-parts' ? `${marker}\n\nPROMPT` : 'another text');
        body = JSON.stringify(parsed);
      }
      if (mode === 'unreadable') body = '{';
      if (mode === 'absent') body = undefined;
      if (mode !== 'pre-dispatch') witness.markDispatch(marker, `${marker}\n\nPROMPT`);
      const request = fixture.request(
        mode === 'wrong-origin' ? 'https://example.com/backend-api/f/conversation'
          : mode === 'plain-route' ? 'https://chatgpt.com/backend-api/conversation' : 'https://chatgpt.com/backend-api/f/conversation',
        mode === 'wrong-method' ? 'GET' : 'POST', body,
      );
      (mode === 'foreign-page' ? foreign : fixture).page.emit('request', request);
      if (mode === 'pre-dispatch') witness.markDispatch(marker, `${marker}\n\nPROMPT`);
      if (mode === 'stale-epoch') { witness.beforeNavigation(); witness.markDispatch(marker, `${marker}\n\nPROMPT`); }
      fixture.page.emit('response', { request: () => request, status: () => 429 });
      expect(witness.current()).toBeUndefined();
      expect(witness.ownSubmissionIssued()).toBe(false);
      witness.dispose();
    },
  );

  it.each(["Could not load this ChatGPT conversation", "We couldn't load this conversation", "We couldn’t   load this conversation."])(
    'recognizes standalone conversation-load heading %s with unknown status and selector', async (heading) => {
      const fixture = held429PageFixture();
      fixture.setHeading(heading);
      expect(await probeConversationLoadError(fixture.page, 400)).toMatchObject({
        wall_kind: 'conversation_load_error', matched_selector: CONVERSATION_LOAD_ERROR_HEADING_SELECTOR,
      });
      expect(classifyConversationProductWall(await productStatusText(fixture.page, 400))).toMatchObject({
        wall_kind: 'conversation_load_error', matched_text: heading,
      });
    },
  );

  it('rejects an assistant quotation, composed thread or sidebar-only failure as full-page conversation error', async () => {
    const fixture = held429PageFixture();
    fixture.setHeading('Could not load this ChatGPT conversation');
    fixture.setMessages(true);
    expect(await probeConversationLoadError(fixture.page, 400)).toBeNull();
    fixture.setMessages(false);
    fixture.setComposer(true);
    expect(await probeConversationLoadError(fixture.page, 400)).toBeNull();
    expect(classifyConversationProductWall({ composer: true, text: 'Recents: Unable to load history',
      parts: [{ selector: '[data-testid="sidebar"]', text: 'Recents: Unable to load history' }] })).toMatchObject({
      wall_kind: 'none',
    });
    expect(classifyConversationProductWall({ composer: true, text: 'Could not load this ChatGPT conversation',
      parts: [{ selector: '[data-message-author-role="assistant"]', text: 'Could not load this ChatGPT conversation' }] }))
      .toMatchObject({ wall_kind: 'none' });
  });

  it('retains both captured status and the visible owned heading when 429 precedes the banner', async () => {
    const fixture = held429PageFixture();
    const witness = observeHeldPageConversation429(fixture.page, CONVERSATION_2617);
    fixture.dispatch(fixture.request(FETCH_2617), 429);
    fixture.setHeading('Could not load this ChatGPT conversation');
    expect(classifyConversationProductWall(await productStatusText(fixture.page, 400))).toMatchObject({
      wall_kind: 'conversation_fetch_http_429', matched_text: 'Could not load this ChatGPT conversation',
      http_status: 429, status_source: 'owned_page_response',
    });
    witness.dispose();
  });
});


describe('Issue #2651 exact-owned complete GET evidence on incumbent held Page', () => {
  const marker = 'OPKTURNV1' + 'af'.repeat(16);
  const exactUrl = FETCH_2617.split('?')[0]!;
  const history = (message: string, hasMore: boolean | undefined = false) => ({
    has_more: hasMore,
    current_node: 'user-one',
    mapping: {
      root: { parent: null, message: null },
      'user-one': { parent: 'root', message: {
        author: { role: 'user' }, content: { parts: [message] },
      } },
    },
  });
  async function emitFinished(
    fixture: ReturnType<typeof held429PageFixture>,
    request: ReturnType<ReturnType<typeof held429PageFixture>['request']>,
    body: unknown,
    status = 200,
    finished: () => Promise<unknown> = async () => null,
  ) {
    fixture.page.emit('request', request);
    fixture.page.emit('response', {
      request: () => request, status: () => status,
      finished, json: async () => body,
    });
    await vi.waitFor(() => {
      // Flush callback microtasks without sleeping for a real network request.
      expect(finished).toBeDefined();
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
  }

  it('keeps only invocation-local minimal completed exact-GET marker-negative metadata', async () => {
    const fixture = held429PageFixture();
    const witness = observeHeldPageConversation429(fixture.page, CONVERSATION_2617);
    witness.markDispatch(marker, marker + '\n\nPrompt');
    expect(witness.latestSuccessfulGet()).toBeUndefined();
    const get = fixture.request(exactUrl, 'GET', undefined, { 'x-opk-recovery-invocation': marker });
    await emitFinished(fixture, get, history('unrelated older turn'));
    expect(witness.ownedGetRequestSequence()).toBe(1);
    expect(witness.latestSuccessfulGet()).toEqual({
      requestSequence: 1, epoch: 0, uuid: '26172617-2617-4617-8617-261726172617',
      complete: true, markerPresent: false, explicitRecoveryProbe: true,
    });
    expect(JSON.stringify(witness.latestSuccessfulGet())).not.toContain('unrelated older turn');
    await emitFinished(fixture, fixture.request(exactUrl), history('later ' + marker));
    expect(witness.latestSuccessfulGet()).toMatchObject({ markerPresent: true, explicitRecoveryProbe: false, requestSequence: 2 });
    witness.beforeNavigation();
    expect(witness.latestSuccessfulGet()).toBeUndefined();
    witness.dispose();
  });

  it.each([
    ['paginated', history('other prompt', true), exactUrl],
    ['absent completeness', { ...history('other prompt'), has_more: undefined }, exactUrl],
    ['limited request', history('other prompt'), FETCH_2617],
    ['malformed', { has_more: false, current_node: 'x', mapping: {} }, exactUrl],
    ['partial parent', { ...history('other prompt'), mapping: {
      'user-one': { parent: 'not-returned', message: {
        author: { role: 'user' }, content: { parts: ['other prompt'] },
      } },
    } }, exactUrl],
  ])('refuses %s history as negative recovery proof', async (_caseName, responseBody, url) => {
    const fixture = held429PageFixture();
    const witness = observeHeldPageConversation429(fixture.page, CONVERSATION_2617);
    witness.markDispatch(marker, marker + '\n\nPrompt');
    const get = fixture.request(url, 'GET', undefined, { 'x-opk-recovery-invocation': marker });
    await emitFinished(fixture, get, responseBody);
    expect(witness.latestSuccessfulGet()).toBeUndefined();
    witness.dispose();
  });

  it('does not publish unfinished, failed, stale-epoch or foreign response as completed GET', async () => {
    const fixture = held429PageFixture();
    const witness = observeHeldPageConversation429(fixture.page, CONVERSATION_2617);
    witness.markDispatch(marker, marker + '\n\nPrompt');
    const pending = fixture.request(exactUrl, 'GET', undefined, { 'x-opk-recovery-invocation': marker });
    let finish!: (value: unknown) => void;
    fixture.page.emit('request', pending);
    fixture.page.emit('response', {
      request: () => pending, status: () => 200,
      finished: () => new Promise((resolve) => { finish = resolve; }),
      json: async () => history('other prompt'),
    });
    expect(witness.latestSuccessfulGet()).toBeUndefined();
    witness.beforeNavigation();
    finish(null);
    await Promise.resolve();
    await Promise.resolve();
    expect(witness.latestSuccessfulGet()).toBeUndefined();
    witness.markDispatch(marker, marker + '\n\nPrompt');
    const error = fixture.request(exactUrl, 'GET', undefined, { 'x-opk-recovery-invocation': marker });
    await emitFinished(fixture, error, history('other prompt'), 200, async () => new Error('network lost'));
    expect(witness.latestSuccessfulGet()).toBeUndefined();
    const wrong = fixture.request('https://chatgpt.com/backend-api/conversations/aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    await emitFinished(fixture, wrong, history('other prompt'));
    expect(witness.latestSuccessfulGet()).toBeUndefined();
    const own429 = fixture.request(exactUrl);
    await emitFinished(fixture, own429, history('other prompt'), 429);
    expect(witness.current()).toMatchObject({ wall_kind: 'conversation_fetch_http_429', http_status: 429 });
    expect(witness.latestSuccessfulGet()).toBeUndefined();
    witness.dispose();
  });

  it('keeps a completed marker-positive GET sticky after out-of-order finishes and later negatives', async () => {
    const fixture = held429PageFixture();
    const witness = observeHeldPageConversation429(fixture.page, CONVERSATION_2617);
    witness.markDispatch(marker, marker + '\n\nPrompt');
    const older = fixture.request(exactUrl);
    let finishPositive!: (value: unknown) => void;
    fixture.page.emit('request', older);
    fixture.page.emit('response', {
      request: () => older, status: () => 200,
      finished: () => new Promise((resolve) => { finishPositive = resolve; }),
      json: async () => history('server-visible ' + marker),
    });
    await emitFinished(fixture, fixture.request(exactUrl), history('unrelated'));
    expect(witness.latestSuccessfulGet()).toMatchObject({ requestSequence: 2, markerPresent: false });
    expect(witness.serverMarkerPresent()).toBe(false);
    finishPositive(null);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(witness.latestSuccessfulGet()).toMatchObject({ requestSequence: 2, markerPresent: false });
    expect(witness.serverMarkerPresent()).toBe(true);
    await emitFinished(fixture, fixture.request(exactUrl), history('still unrelated'));
    expect(witness.latestSuccessfulGet()).toMatchObject({ requestSequence: 3, markerPresent: false });
    expect(witness.serverMarkerPresent()).toBe(true);
    witness.markDispatch(marker, marker + '\n\nPrompt');
    expect(witness.serverMarkerPresent()).toBe(true);
    witness.beforeNavigation();
    expect(witness.serverMarkerPresent()).toBe(false);
    witness.markDispatch(marker, marker + '\n\nPrompt');
    await emitFinished(fixture, fixture.request(exactUrl), history(marker));
    expect(witness.serverMarkerPresent()).toBe(true);
    const other = 'OPKTURNV1' + 'cd'.repeat(16);
    witness.markDispatch(other, other + '\n\nPrompt');
    expect(witness.serverMarkerPresent()).toBe(false);
    witness.dispose();
  });

  it.each([
    'missing-role', 'renamed-human-role', 'unknown-role', 'unfamiliar-user-content',
    'malformed-user-parts', 'missing-user-content',
  ] as const)('rejects server-message carrier %s as incomplete history', async (mode) => {
    const fixture = held429PageFixture();
    const witness = observeHeldPageConversation429(fixture.page, CONVERSATION_2617);
    witness.markDispatch(marker, marker + '\n\nPrompt');
    const body: any = history('server marker ' + marker);
    const message = body.mapping['user-one'].message;
    if (mode === 'missing-role') delete message.author.role;
    if (mode === 'renamed-human-role') message.author.role = 'human';
    if (mode === 'unknown-role') message.author = { role: 'unknown_future_role' };
    if (mode === 'unfamiliar-user-content') message.content.content_type = 'opaque_image';
    if (mode === 'malformed-user-parts') message.content.parts = [{ text: marker }];
    if (mode === 'missing-user-content') delete message.content;
    await emitFinished(fixture, fixture.request(exactUrl), body);
    expect(witness.latestSuccessfulGet()).toBeUndefined();
    expect(witness.serverMarkerPresent()).toBe(false);
    witness.dispose();
  });

});

// Issue #2921: alert text captured read-only from chat 6b103bb8 (tab F409D53F); the composer stays rendered.
const CAPTURED_LENGTH_ALERT_TEXT = "You've reached the maximum length for this conversation, but you can keep talking by starting a new chat.\nStart new chat";

describe('Issue #2921 conversation-length page', () => {
  const surface = (text: string, selector = '[role="alert"]', composer = true) =>
    ({ composer, text, parts: [{ selector, text }] });

  it('classifies the captured banner as conversation_length_limit with the composer present', () => {
    const leaveScope = enterExecutionRecoveryProductWallScope();
    try {
      expect(classifyProductWall(surface(CAPTURED_LENGTH_ALERT_TEXT))).toEqual({
        state: 'recovery_required', cause: 'conversation_length_limit',
      });
      expect(classifyProductWall(surface(CAPTURED_LENGTH_ALERT_TEXT, '[role="alert"]', false))).toEqual({
        state: 'recovery_required', cause: 'conversation_length_limit',
      });
      expect(classifyProductWall(surface(CAPTURED_LENGTH_ALERT_TEXT.replace("You've", 'You have')))).toEqual({
        state: 'recovery_required', cause: 'conversation_length_limit',
      });
      expect(classifyProductWall(surface(CAPTURED_LENGTH_ALERT_TEXT.replace("'", '\u2019')))).toEqual({
        state: 'recovery_required', cause: 'conversation_length_limit',
      });
    } finally {
      leaveScope();
    }
  });

  it('keys on the alert node and its Start new chat button, never on quoted text elsewhere', () => {
    const leaveScope = enterExecutionRecoveryProductWallScope();
    try {
      const none = { wall_kind: 'none', matched_text: 'none', matched_selector: 'none' };
      expect(classifyProductWall(surface(CAPTURED_LENGTH_ALERT_TEXT, '[role="dialog"]'))).toEqual(none);
      expect(classifyProductWall(surface("You've reached the maximum length for this conversation."))).toEqual(none);
      expect(classifyProductWall(surface('Start new chat'))).toEqual(none);
    } finally {
      leaveScope();
    }
    expect(isConversationLengthLimitBanner(CAPTURED_LENGTH_ALERT_TEXT)).toBe(true);
    expect(isConversationLengthLimitBanner('Network error\nRetry')).toBe(false);
  });

  it('is not an execution product-error cause, so no same-chat continuation applies', () => {
    const leaveScope = enterExecutionRecoveryProductWallScope();
    try {
      const wall = classifyProductWall(surface(CAPTURED_LENGTH_ALERT_TEXT));
      expect(wall).toMatchObject({ cause: 'conversation_length_limit' });
      expect(['message_delivery_timed_out', 'product_network_error', 'message_stream_error',
        'stream_recovery_polling_timed_out', 'product_error_banner']).not.toContain((wall as { cause: string }).cause);
    } finally {
      leaveScope();
    }
  });
});
