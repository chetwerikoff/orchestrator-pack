import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import type { InputSnapshot } from './input.ts';
import { STATE_LIGHT_NAVIGATION_TIMEOUT_MS, STATE_LIGHT_OWNER_PRE_DISPATCH_MS } from './state-light-fresh-conversation.ts';
import { classifyPageObservation } from './state-light-turn-base.ts';
import { ownedPromptEndLine } from './owned-prompt-marker.ts';
import {
  COMPOSER_SELECTOR,
  MESSAGE_AUTHOR_ROLE_ATTR,
  MESSAGE_NODE_SELECTOR,
  SEND_BUTTON_SELECTOR,
} from './ui-adapter.ts';
import {
  runStateLightSession,
  SessionStdoutWriter,
  type SessionPayloadRecord,
  type SessionResultV1,
  type SessionWritable,
  type StateLightSessionDependencies,
} from './state-light-session.ts';

class CaptureStream implements SessionWritable {
  readonly lines: unknown[] = [];
  destroyed = false;
  writable = true;
  writableEnded = false;
  writableNeedDrain = false;

  constructor(
    private readonly failWhen: (value: any) => boolean = () => false,
    private readonly afterWrite: (value: any) => void = () => undefined,
  ) {}

  write(chunk: string): boolean {
    const value = JSON.parse(chunk);
    this.lines.push(value);
    this.afterWrite(value);
    return !this.failWhen(value);
  }

  destroy(): void {
    this.destroyed = true;
    this.writable = false;
  }
}

interface Harness {
  readonly argv: string[];
  readonly stream: CaptureStream;
  readonly dependencies: Partial<StateLightSessionDependencies>;
  readonly metrics: { sends: number; pages: number; gotos: number; closes: number; releases: number };
  readonly messages: Array<{ role: 'user' | 'assistant'; text: string }>;
  readonly gotoTimeouts: Array<number | undefined>;
  readonly gotoWaitUntil: Array<string | undefined>;
  nowMs: number;
  composerText: string;
}

function digest(text: string) {
  return { byte_length: Buffer.byteLength(text), sha256: expect.any(String) };
}

function makeHarness(
  payloads: readonly string[] = ['same', 'same', 'line 1\nline 2'],
  options: {
    readonly stream?: CaptureStream;
    readonly timeoutMs?: number;
    readonly cleanup?: 'confirmed' | 'unconfirmed';
    readonly profileState?: 'verified' | 'unavailable' | 'mismatch';
    readonly atomicRows?: () => readonly { role: 'user' | 'assistant'; text: string; key?: string }[];
    readonly pageUrl?: () => string;
    readonly failGoto?: boolean;
  } = {},
): Harness {
  const metrics = { sends: 0, pages: 0, gotos: 0, closes: 0, releases: 0 };
  const gotoTimeouts: Array<number | undefined> = [];
  const gotoWaitUntil: Array<string | undefined> = [];
  const optionsFailGoto = options.failGoto === true;
  const messages: Array<{ role: 'user' | 'assistant'; text: string }> = [];
  const snapshots = new Map<string, InputSnapshot>();
  payloads.forEach((text, index) => {
    snapshots.set(`/in/${index + 1}.txt`, {
      text,
      bytes: Buffer.from(text),
      byteLength: Buffer.byteLength(text),
      dev: 1n,
      ino: BigInt(index + 1),
    });
  });

  let nowMs = 10_000;
  let composerText = '';
  const stream = options.stream ?? new CaptureStream();
  const markers = payloads.map((_, index) => `OPKTURNV1${String(index + 1).padStart(32, '0')}`);
  let markerIndex = 0;
  const page = {
    __fakeBrowserGptPage: true,
    isClosed: () => false,
    url: () => options.pageUrl?.() ?? 'https://chatgpt.com/c/11111111-1111-1111-1111-111111111111',
    goto: async (_target: string, options?: { timeout?: number; waitUntil?: string }) => {
      metrics.gotos += 1;
      gotoTimeouts.push(options?.timeout);
      gotoWaitUntil.push(options?.waitUntil);
      if (options?.waitUntil !== 'commit' || options.timeout === undefined || options.timeout <= 0) {
        throw new Error('invalid_pre_send_navigation_options');
      }
      if (options?.timeout > STATE_LIGHT_NAVIGATION_TIMEOUT_MS) throw new Error('navigation_budget_exceeded');
      if (optionsFailGoto) throw new Error('page.goto: Timeout waiting for commit');
    },
    close: async () => { metrics.closes += 1; },
    waitForTimeout: async (ms: number) => { nowMs += ms; },
    locator: (selector: string) => {
      if (selector === COMPOSER_SELECTOR) {
        return {
          count: async () => 1,
          evaluate: async () => composerText,
          innerText: async () => composerText,
          press: async (key: string) => {
            expect(key).toBe('Enter');
            metrics.sends += 1;
            messages.push({ role: 'user', text: composerText });
            messages.push({ role: 'assistant', text: withEndLine(composerText, `reply-${metrics.sends}`) });
          },
        };
      }
      if (selector === SEND_BUTTON_SELECTOR) return {
        count: async () => 1,
        click: async () => {
          metrics.sends += 1;
          messages.push({ role: 'user', text: composerText });
          messages.push({ role: 'assistant', text: withEndLine(composerText, `reply-${metrics.sends}`) });
        },
      };
      if (selector === MESSAGE_NODE_SELECTOR && options.atomicRows) {
        return {
          count: async () => options.atomicRows!().length,
          evaluateAll: async (callback: (elements: any[], args: any) => unknown, args: any) => {
            const elements = options.atomicRows!().map((row) => ({
              getBoundingClientRect: () => ({ height: 20 }),
              getAttribute: (attribute: string) => {
                if (attribute === 'data-chatgpt-selection-message-id' && row.key?.startsWith('data-chatgpt-selection-message-id:')) return row.key.slice('data-chatgpt-selection-message-id:'.length);
                if (attribute === 'data-message-id' && row.key?.startsWith('data-message-id:')) return row.key.slice('data-message-id:'.length);
                if (attribute === 'data-turn-id' && row.key?.startsWith('data-turn-id:')) return row.key.slice('data-turn-id:'.length);
                return null;
              },
              innerText: row.text,
              querySelector: (selector: string) => selector === `[${MESSAGE_AUTHOR_ROLE_ATTR}]`
                ? { getAttribute: () => row.role === 'user' ? 'user-message' : 'assistant-message' }
                : null,
              querySelectorAll: () => [],
              closest: () => ({
                querySelector: (query: string) => query === args.inProgressSelector ? null : {},
              }),
            }));
            return callback(elements, args);
          },
        };
      }
      return { count: async () => 0 };
    },
  };
  const browser = {
    isConnected: () => true,
    contexts: () => [{
      newPage: async () => {
        metrics.pages += 1;
        return page;
      },
    }],
  };

  const argv = [
    '--profile', 'profile-a',
    '--cdp', 'http://127.0.0.1:9222',
    '--chat-url', 'https://chatgpt.com/c/11111111-1111-1111-1111-111111111111',
    '--timeout-ms', String(options.timeoutMs ?? 60_000),
    '--poll-ms', '1',
  ];
  payloads.forEach((_, index) => {
    argv.push('--input', `/in/${index + 1}.txt`, '--output', `/out/${index + 1}.txt`);
  });

  const dependencies: Partial<StateLightSessionDependencies> = {
    now: () => nowMs,
    uuid: () => 'session-invocation',
    readInput: (path) => {
      const snapshot = snapshots.get(path);
      if (!snapshot) throw new Error('input_invalid:unreadable');
      return snapshot;
    },
    resolveDestination: (path) => ({ finalPath: path, identity: path.toLowerCase() }),
    profileKey: () => 'profile-key',
    verifyProfile: async () => ({
      state: options.profileState ?? 'verified',
      cause: options.profileState === 'unavailable' ? 'chrome_not_running' : 'verified',
      evidence: 'test',
    }),
    prepareFresh: async () => ({ state: 'ready' }),
    loadChromium: () => ({ connectOverCDP: async () => browser }),
    attachOwnTarget: async () => ({
      browser,
      page: await browser.contexts()[0]!.newPage(),
      targetId: 'session-harness-created-target',
      created: true,
      attachAttempts: 1,
    }),
    marker: () => markers[markerIndex++]!,
    wrapPayload: (marker, text) => `${marker}\n\n${text}`,
    waitForComposer: async () => ({ state: 'ready' }),
    mutateComposer: async (_page, text, deadline, context) => {
      composerText = text;
      if (context) context.insertionDeadlineMs = deadline;
      return null;
    },
    readComposerReady: async () => true,
    readObservation: async () => ({
      messages: [...messages],
      ownedWindowCompletionReady: metrics.sends > 0,
      transcriptIncomplete: false,
    }),
    classifyObservation: (observed, _baseline, marker) => {
      const userIndex = observed.findIndex((message: { role: string; text: string }) => message.role === 'user' && message.text.startsWith(marker));
      const assistant = userIndex >= 0
        ? observed.slice(userIndex + 1).find((message: { role: string; text: string }) => message.role === 'assistant')
        : undefined;
      return assistant ? { state: 'ready', reply: assistant.text } : { state: 'waiting' };
    },
    replyStable: (left, right) => left.length > 0 && left === right,
    publishReply: (_path, _invocation, reply) => ({ state: 'committed_ok', output: {
      byte_length: Buffer.byteLength(reply),
      sha256: `hash-${reply}`,
    } }),
    cleanup: async (fn) => {
      await fn();
      return options.cleanup ?? 'confirmed';
    },
    releaseBrowser: async () => { metrics.releases += 1; },
    stdout: stream,
    sleep: async (_page, ms) => { nowMs += ms; },
  };

  return {
    argv,
    stream,
    dependencies,
    metrics,
    messages,
    gotoTimeouts,
    gotoWaitUntil,
    get nowMs() { return nowMs; },
    set nowMs(value: number) { nowMs = value; },
    get composerText() { return composerText; },
    set composerText(value: string) { composerText = value; },
  };
}

function records(stream: CaptureStream): SessionPayloadRecord[] {
  return stream.lines.filter((value): value is SessionPayloadRecord => (value as any).schema === 'session-payload/v1');
}

function aggregate(stream: CaptureStream): SessionResultV1 | undefined {
  return stream.lines.find((value): value is SessionResultV1 => (value as any).schema === 'session-result/v1');
}

/** #2907: a finished reply to an owned prompt ends with the end line the prompt asked for. */
function withEndLine(ownedText: string, reply: string): string {
  const marker = /OPKTURNV1[0-9a-f]{32}/u.exec(ownedText)?.[0];
  return marker ? `${reply}\n\n${ownedPromptEndLine(marker)}` : reply;
}

describe('state-light explicit session mode', () => {
  it('mutates after an absent-composer readiness result and reports zero-send with diagnostic', async () => {
    const harness = makeHarness(['one']);
    const evidence = {
      wall_kind: 'quota' as const,
      matched_text: "You've reached your usage limit",
      matched_selector: '[role="alert"]',
    };
    let mutationAttempts = 0;
    const deps: Partial<StateLightSessionDependencies> = {
      ...harness.dependencies,
      waitForComposer: async (_page, _deadline, _whole, observe) => {
        observe?.(evidence);
        return { state: 'ui_contract_mismatch', cause: 'composer_unavailable' };
      },
      mutateComposer: async () => {
        mutationAttempts++;
        return 'composer_unavailable';
      },
    };
    await runStateLightSession(harness.argv, deps);
    expect(mutationAttempts).toBe(1);
    expect(harness.metrics.sends).toBe(0);
    expect(aggregate(harness.stream)).toMatchObject({
      state: 'send_failed', total_send_count: 0, product_wall_diagnostic: evidence,
    });
  });

  it('keeps pre-send quota text advisory across the session send and terminal envelope', async () => {
    const harness = makeHarness(['one']);
    const evidence = {
      wall_kind: 'quota' as const,
      matched_text: "You've reached your usage limit",
      matched_selector: '[role="alert"]',
    };
    const dependencies: Partial<StateLightSessionDependencies> = {
      ...harness.dependencies,
      waitForComposer: async (_page, _deadline, _useWhole, observe) => {
        observe?.(evidence);
        return { state: 'ready' };
      },
    };

    const exit = await runStateLightSession(harness.argv, dependencies);
    expect(exit).toBe(0);
    expect(harness.metrics.sends).toBe(1);
    expect(aggregate(harness.stream)).toMatchObject({
      state: 'ok', total_send_count: 1, product_wall_diagnostic: evidence,
    });
  });

  it('keeps an ordinary generic retry toast as nonterminal session evidence', async () => {
    const harness = makeHarness(['one']);
    const evidence = {
      wall_kind: 'none' as const,
      matched_text: 'Something went wrong. Please try again later.',
      matched_selector: '[role="alert"]',
    };
    const dependencies: Partial<StateLightSessionDependencies> = {
      ...harness.dependencies,
      waitForComposer: async (_page, _deadline, _useWhole, observe) => {
        observe?.(evidence);
        return { state: 'ready' };
      },
    };
    const exit = await runStateLightSession(harness.argv, dependencies);
    expect(exit).toBe(0);
    expect(harness.metrics.sends).toBe(1);
    expect(aggregate(harness.stream)).toMatchObject({
      state: 'ok', total_send_count: 1, product_wall_diagnostic: evidence,
    });
  });

  it('uses one owned tab and one initial navigation for three ordered payloads', async () => {
    const harness = makeHarness();
    const exit = await runStateLightSession(harness.argv, harness.dependencies);

    expect(exit).toBe(0);
    expect(harness.metrics).toEqual({ sends: 3, pages: 1, gotos: 1, closes: 1, releases: 1 });
    expect(STATE_LIGHT_NAVIGATION_TIMEOUT_MS).toBeGreaterThanOrEqual(60_000);
    expect(harness.gotoTimeouts).toEqual([60_000]);
    expect(harness.gotoWaitUntil).toEqual(['commit']);
    const payloadRecords = records(harness.stream);
    expect(payloadRecords.map((record) => [record.ordinal, record.phase])).toEqual([
      [1, 'dispatch-latched'], [1, 'delivery-bound'], [1, 'terminal'],
      [2, 'dispatch-latched'], [2, 'delivery-bound'], [2, 'terminal'],
      [3, 'dispatch-latched'], [3, 'delivery-bound'], [3, 'terminal'],
    ]);
    expect(payloadRecords.filter((record) => record.phase === 'terminal').map((record) => record.state)).toEqual(['ok', 'ok', 'ok']);
    expect(new Set(payloadRecords.filter((record) => record.phase === 'dispatch-latched').map((record) => record.expected_marker)).size).toBe(3);

    const result = aggregate(harness.stream)!;
    expect(result).toMatchObject({
      schema: 'session-result/v1',
      payload_count: 3,
      attempted_payload_count: 3,
      total_send_count: 3,
      terminal_stop_ordinal: null,
      decisive_payload_ordinal: null,
      state: 'ok',
      scope: 'none',
      cause: 'completed_page_only',
      exit_code: 0,
      cleanup: 'confirmed',
      owned_tab_count: 1,
      goto_count: 1,
      new_chat_click_count: 0,
      navigation_count: 1,
    });
    expect(result.product_wall_diagnostic).toEqual({ wall_kind: 'none', matched_text: 'none', matched_selector: 'none' });
    expect(result.payloads.map((item) => item.input)).toEqual([
      digest('same'), digest('same'), digest('line 1\nline 2'),
    ]);
  });

  it('emits only unchanged compact turn-result shape for preflight refusal', async () => {
    const harness = makeHarness(['one']);
    const argv = [...harness.argv];
    argv.splice(argv.indexOf('--output'), 2);
    const exit = await runStateLightSession(argv, harness.dependencies);

    expect(exit).toBe(10);
    expect(harness.metrics).toEqual({ sends: 0, pages: 0, gotos: 0, closes: 0, releases: 0 });
    expect(harness.stream.lines).toHaveLength(1);
    expect(harness.stream.lines[0]).toEqual({
      schema: 'turn-result/v1',
      state: 'input_invalid',
      scope: 'invocation',
      cause: 'input_invalid:payload_pair_count_mismatch',
      invocation_id: 'session-invocation',
      configured_profile_key: 'profile-key',
      send_count: 0,
      poll_count: 0,
      goto_count: 0,
      new_chat_click_count: 0,
      navigation_count: 0,
      cleanup: 'skipped',
      incidents: [],
    });
  });

  it('clamps the committed existing-chat goto to time remaining after profile verification', async () => {
    const harness = makeHarness(['one'], { timeoutMs: 1_000 });
    const dependencies: Partial<StateLightSessionDependencies> = {
      ...harness.dependencies,
      verifyProfile: async () => {
        harness.nowMs += 400;
        return { state: 'verified', cause: 'verified', evidence: 'test' };
      },
    };
    await runStateLightSession(harness.argv, dependencies);
    expect(harness.gotoWaitUntil).toEqual(['commit']);
    expect(harness.gotoTimeouts).toEqual([600]);
  });

  it('dispatches an existing-chat payload after a 20-second composer mount without waiting for DCL', async () => {
    const harness = makeHarness(['one']);
    let composerDeadline: number | undefined;
    const dependencies: Partial<StateLightSessionDependencies> = {
      ...harness.dependencies,
      waitForComposer: async (_page, deadline) => {
        composerDeadline = deadline;
        harness.nowMs += 20_000;
        return { state: 'ready' };
      },
    };
    const startedAt = harness.nowMs;
    await runStateLightSession(harness.argv, dependencies);
    expect(composerDeadline).toBe(startedAt + 60_000);
    expect(harness.gotoWaitUntil).toEqual(['commit']);
    expect(harness.metrics.sends).toBe(1);
    expect(records(harness.stream).filter((record) => record.phase === 'dispatch-latched')).toHaveLength(1);
  });

  it('dispatches the first fresh-project payload after committed navigation and late hydration', async () => {
    const projectUrl = 'https://chatgpt.com/g/g-p-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-project/project';
    const conversationUrl = 'https://chatgpt.com/g/g-p-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-project/c/11111111-1111-1111-1111-111111111111';
    let harness: Harness;
    harness = makeHarness(['one'], { pageUrl: () => harness?.metrics.sends ? conversationUrl : projectUrl });
    harness.argv.splice(harness.argv.indexOf('--chat-url'), 2, '--new-chat', '--project-url', projectUrl);
    let prepareDeadline: number | undefined;
    const dependencies: Partial<StateLightSessionDependencies> = {
      ...harness.dependencies,
      prepareFresh: async (_page, _config, _key, _inv, _nav, deadline) => {
        prepareDeadline = deadline;
        return { state: 'ready' };
      },
      waitForComposer: async () => {
        harness.nowMs += 20_000;
        return { state: 'ready' };
      },
    };
    const startedAt = harness.nowMs;
    await runStateLightSession(harness.argv, dependencies);
    expect(prepareDeadline).toBe(startedAt + 60_000);
    expect(harness.gotoWaitUntil).toEqual(['commit']);
    expect(harness.gotoTimeouts).toEqual([60_000]);
    expect(harness.metrics.sends).toBe(1);
    expect(records(harness.stream).filter((record) => record.phase === 'dispatch-latched')).toHaveLength(1);
  });

  it('fails the first fresh-project payload before latch after a late foreign redirect', async () => {
    const projectUrl = 'https://chatgpt.com/g/g-p-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-project/project';
    const foreignUrl = 'https://chatgpt.com/g/g-p-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb-foreign/c/22222222-2222-2222-2222-222222222222';
    let foreign = false;
    const harness = makeHarness(['one'], { pageUrl: () => foreign ? foreignUrl : projectUrl });
    harness.argv.splice(harness.argv.indexOf('--chat-url'), 2, '--new-chat', '--project-url', projectUrl);
    const baseRead = harness.dependencies.readObservation!;
    const dependencies: Partial<StateLightSessionDependencies> = {
      ...harness.dependencies,
      readObservation: async (...args) => {
        const value = await baseRead(...args);
        foreign = true;
        return value;
      },
    };
    await runStateLightSession(harness.argv, dependencies);
    expect(foreign).toBe(true);
    expect(harness.metrics.sends).toBe(0);
    expect(records(harness.stream).some((item) => item.phase === 'dispatch-latched')).toBe(false);
    expect(aggregate(harness.stream)).toMatchObject({
      state: 'ui_contract_mismatch',
      cause: 'fresh_conversation_surface_unavailable',
      total_send_count: 0,
    });
  });

  it('fails an existing-chat payload before latch on a late foreign-chat redirect', async () => {
    const chatUrl = 'https://chatgpt.com/c/11111111-1111-1111-1111-111111111111';
    const foreignUrl = 'https://chatgpt.com/c/22222222-2222-2222-2222-222222222222';
    let foreign = false;
    const harness = makeHarness(['one'], { pageUrl: () => foreign ? foreignUrl : chatUrl });
    const baseRead = harness.dependencies.readObservation!;
    const dependencies: Partial<StateLightSessionDependencies> = {
      ...harness.dependencies,
      readObservation: async (...args) => {
        const value = await baseRead(...args);
        foreign = true;
        return value;
      },
    };
    await runStateLightSession(harness.argv, dependencies);
    expect(harness.metrics.sends).toBe(0);
    expect(records(harness.stream).some((item) => item.phase === 'dispatch-latched')).toBe(false);
    expect(aggregate(harness.stream)).toMatchObject({
      state: 'ui_contract_mismatch',
      cause: 'conversation_identity_changed',
      total_send_count: 0,
    });
  });

  it('passes the absolute session deadline through fresh setup and refuses expired preparation', async () => {
    const projectUrl = 'https://chatgpt.com/g/g-p-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa-project/project';
    const harness = makeHarness(['one'], { pageUrl: () => projectUrl, timeoutMs: 1_000 });
    harness.argv.splice(harness.argv.indexOf('--chat-url'), 2, '--new-chat', '--project-url', projectUrl);
    let observedDeadline: number | undefined;
    let observedNow: (() => number) | undefined;
    let composerCalled = false;
    const startedAt = harness.nowMs;
    const dependencies: Partial<StateLightSessionDependencies> = {
      ...harness.dependencies,
      prepareFresh: async (_page, _config, _key, _inv, _nav, deadline, now) => {
        observedDeadline = deadline;
        observedNow = now;
        harness.nowMs += 1_000;
        return { state: 'ready' };
      },
      waitForComposer: async () => {
        composerCalled = true;
        return { state: 'ready' };
      },
    };
    await runStateLightSession(harness.argv, dependencies);
    expect(observedDeadline).toBe(startedAt + 1_000);
    expect(observedNow?.()).toBe(startedAt + 1_000);
    expect(composerCalled).toBe(false);
    expect(harness.metrics.sends).toBe(0);
    expect(records(harness.stream).some((item) => item.phase === 'dispatch-latched')).toBe(false);
    expect(aggregate(harness.stream)).toMatchObject({
      state: 'stream_timeout',
      cause: 'whole_session_deadline_exhausted',
      total_send_count: 0,
    });
  });

  it('preserves a no-commit failure as zero dispatch without latch', async () => {
    const harness = makeHarness(['one'], { failGoto: true });
    await runStateLightSession(harness.argv, harness.dependencies);
    expect(harness.gotoWaitUntil).toEqual(['commit']);
    expect(harness.metrics.sends).toBe(0);
    expect(records(harness.stream).some((item) => item.phase === 'dispatch-latched')).toBe(false);
    expect(aggregate(harness.stream)).toMatchObject({ total_send_count: 0 });
  });

  it('materializes ordinal 1 as active when profile setup fails', async () => {
    const harness = makeHarness(['one', 'two', 'three'], { profileState: 'unavailable' });
    const exit = await runStateLightSession(harness.argv, harness.dependencies);

    expect(exit).toBe(12);
    expect(records(harness.stream)).toEqual([
      expect.objectContaining({ ordinal: 1, phase: 'terminal', delivery_state: 'not_sent', send_count: 0, state: 'chrome_not_running' }),
      expect.objectContaining({ ordinal: 2, phase: 'terminal', delivery_state: 'not_attempted', send_count: 0 }),
      expect.objectContaining({ ordinal: 3, phase: 'terminal', delivery_state: 'not_attempted', send_count: 0 }),
    ]);
    expect(aggregate(harness.stream)).toMatchObject({
      terminal_stop_ordinal: 1,
      decisive_payload_ordinal: 1,
      attempted_payload_count: 1,
      total_send_count: 0,
      owned_tab_count: 0,
      cleanup: 'skipped',
    });
  });

  it('makes pre-activation continuity failure decisive on ordinal k without copying marker count', async () => {
    const messages: Array<{ role: 'user' | 'assistant'; text: string }> = [];
    const stream = new CaptureStream(
      () => false,
      (value) => {
        if (value.schema === 'session-payload/v1' && value.ordinal === 1 && value.phase === 'terminal') {
          messages.push({ role: 'user', text: 'FOREIGN' });
        }
      },
    );
    const harness = makeHarness(['one', 'two', 'three'], { stream });
    const dependencies: Partial<StateLightSessionDependencies> = {
      ...harness.dependencies,
      readObservation: async () => ({
        messages: [...harness.messages, ...messages],
        ownedWindowCompletionReady: harness.metrics.sends > 0,
        transcriptIncomplete: false,
      }),
    };

    const exit = await runStateLightSession(harness.argv, dependencies);
    expect(exit).toBe(11);
    const terminal = records(stream).filter((record) => record.phase === 'terminal');
    expect(terminal[1]).toMatchObject({
      ordinal: 2,
      delivery_state: 'not_attempted',
      send_count: 0,
      state: 'observation_uncertain',
      cause: 'predecessor_continuity_unproven',
    });
    expect(terminal[1]).not.toHaveProperty('marker_match_count');
    expect(terminal[2]).toMatchObject({ ordinal: 3, delivery_state: 'not_attempted', send_count: 0 });
    expect(aggregate(stream)).toMatchObject({
      terminal_stop_ordinal: 2,
      decisive_payload_ordinal: 2,
      attempted_payload_count: 1,
      cleanup: 'skipped',
      owned_tab_count: 1,
    });
    expect(harness.metrics.closes).toBe(0);
  });

  it('keeps an incomplete one-marker observation uncertain until the hard deadline', async () => {
    const harness = makeHarness(['one'], { timeoutMs: 30 });
    const dependencies: Partial<StateLightSessionDependencies> = {
      ...harness.dependencies,
      readObservation: async () => {
        if (harness.metrics.sends === 0) {
          return {
            messages: [],
            ownedWindowCompletionReady: false,
            transcriptIncomplete: false,
            snapshot: { complete: true, carriers: [] },
          };
        }
        const markerText = harness.messages.find((message) => message.role === 'user')?.text ?? '';
        return {
          messages: [{ role: 'user' as const, text: markerText }],
          ownedWindowCompletionReady: false,
          transcriptIncomplete: true,
          snapshot: {
            complete: false,
            carriers: [{
              role: 'user' as const,
              text: markerText,
              fingerprint: 'partial-marker',
              domIndex: 0,
            }],
          },
        };
      },
    };

    const exit = await runStateLightSession(harness.argv, dependencies);

    expect(exit).toBe(11);
    expect(harness.metrics.sends).toBe(1);
    expect(harness.metrics.closes).toBe(0);
    const terminal = aggregate(harness.stream);
    expect(terminal).toMatchObject({
      state: 'observation_uncertain',
      cause: 'owned_carrier_unproven',
      total_send_count: 1,
      decisive_payload_ordinal: 1,
      next_action: 'Return the decisive payload to its existing caller; no owned recoverable conversation or live GitHub target is available.',
      payloads: [expect.objectContaining({ ordinal: 1, delivery_state: 'delivery_unknown',
        next_action: 'Return the decisive payload to its existing caller; no owned recoverable conversation or live GitHub target is available.' })],
    });
    expect(terminal).not.toHaveProperty('conversation_id');
    expect(terminal.next_action).not.toMatch(/--new-chat|--chat-url|--invocation-id/u);
  });

  it('does not continue when a visible predecessor marker keeps a changed carrier key', async () => {
    const predecessorKey = 'data-message-id:predecessor-key-12345678';
    const changedKey = 'data-message-id:changed-key-12345678';
    let predecessorSettled = false;
    const stream = new CaptureStream(
      () => false,
      (value) => {
        if (value.schema === 'session-payload/v1' && value.ordinal === 1 && value.phase === 'terminal') {
          predecessorSettled = true;
        }
      },
    );
    const harness = makeHarness(['one', 'two'], { stream });
    const dependencies: Partial<StateLightSessionDependencies> = {
      ...harness.dependencies,
      readObservation: async () => {
        if (harness.metrics.sends === 0) {
          return {
            messages: [],
            ownedWindowCompletionReady: false,
            transcriptIncomplete: false,
            snapshot: { complete: true, carriers: [] },
          };
        }
        const markerText = harness.messages.find((message) => message.role === 'user')?.text ?? '';
        const key = predecessorSettled ? changedKey : predecessorKey;
        const messages = [
          { role: 'user' as const, text: markerText },
          { role: 'assistant' as const, text: withEndLine(markerText, 'reply-1') },
        ];
        return {
          messages,
          ownedWindowCompletionReady: true,
          transcriptIncomplete: false,
          snapshot: {
            complete: true,
            carriers: [
              { role: 'user' as const, text: markerText, key, fingerprint: 'user-1', domIndex: 0 },
              { role: 'assistant' as const, text: withEndLine(markerText, 'reply-1'), key: 'data-message-id:assistant-key-12345678', fingerprint: 'reply-1', domIndex: 1 },
            ],
          },
        };
      },
    };

    const exit = await runStateLightSession(harness.argv, dependencies);

    expect(exit).toBe(11);
    expect(harness.metrics.sends).toBe(1);
    expect(records(stream).find((record) => record.ordinal === 2 && record.phase === 'terminal')).toMatchObject({
      state: 'observation_uncertain',
      cause: 'predecessor_continuity_unproven',
      send_count: 0,
      delivery_state: 'not_attempted',
    });
  });

  it('does not continue when a markerless predecessor key is duplicated across user and assistant', async () => {
    const predecessorKey = 'data-message-id:predecessor-key-12345678';
    let predecessorSettled = false;
    const stream = new CaptureStream(
      () => false,
      (value) => {
        if (value.schema === 'session-payload/v1' && value.ordinal === 1 && value.phase === 'terminal') {
          predecessorSettled = true;
        }
      },
    );
    const harness = makeHarness(['one', 'two'], { stream });
    const dependencies: Partial<StateLightSessionDependencies> = {
      ...harness.dependencies,
      readObservation: async () => {
        if (harness.metrics.sends === 0) {
          return {
            messages: [],
            ownedWindowCompletionReady: false,
            transcriptIncomplete: false,
            snapshot: { complete: true, carriers: [] },
          };
        }
        const markerText = harness.messages.find((message) => message.role === 'user')?.text ?? '';
        const markerVisible = !predecessorSettled;
        const messages = markerVisible
          ? [
            { role: 'user' as const, text: markerText },
            { role: 'assistant' as const, text: withEndLine(markerText, 'reply-1') },
          ]
          : [
            { role: 'user' as const, text: 'markerless predecessor' },
            { role: 'assistant' as const, text: withEndLine(markerText, 'reply-1') },
          ];
        return {
          messages,
          ownedWindowCompletionReady: markerVisible,
          transcriptIncomplete: false,
          snapshot: {
            complete: true,
            carriers: [
              { role: 'user' as const, text: messages[0]!.text, key: predecessorKey, fingerprint: 'user-1', domIndex: 0 },
              { role: 'assistant' as const, text: withEndLine(markerText, 'reply-1'), key: markerVisible ? 'data-message-id:assistant-key-12345678' : predecessorKey, fingerprint: 'reply-1', domIndex: 1 },
            ],
          },
        };
      },
    };

    const exit = await runStateLightSession(harness.argv, dependencies);

    expect(exit).toBe(11);
    expect(harness.metrics.sends).toBe(1);
    expect(records(stream).find((record) => record.ordinal === 2 && record.phase === 'terminal')).toMatchObject({
      state: 'observation_uncertain',
      cause: 'predecessor_continuity_unproven',
      send_count: 0,
      delivery_state: 'not_attempted',
    });
  });

  it('does not continue from a keyless predecessor after its marker disappears', async () => {
    let hideMarker = false;
    const stream = new CaptureStream(
      () => false,
      (value) => {
        if (value.schema === 'session-payload/v1' && value.ordinal === 1 && value.phase === 'terminal') {
          hideMarker = true;
        }
      },
    );
    const harness = makeHarness(['one', 'two'], { stream });
    const dependencies: Partial<StateLightSessionDependencies> = {
      ...harness.dependencies,
      readObservation: async () => ({
        messages: hideMarker
          ? harness.messages.map((message) => (
            message.role === 'user'
              ? { role: 'user' as const, text: 'keyless predecessor' }
              : message
          ))
          : [...harness.messages],
        ownedWindowCompletionReady: harness.metrics.sends > 0,
        transcriptIncomplete: false,
      }),
    };

    const exit = await runStateLightSession(harness.argv, dependencies);

    expect(exit).toBe(11);
    expect(harness.metrics.sends).toBe(1);
    const terminal = records(stream).filter((record) => record.phase === 'terminal');
    expect(terminal.find((record) => record.ordinal === 2 && record.state)).toMatchObject({
      ordinal: 2,
      delivery_state: 'not_attempted',
      send_count: 0,
      state: 'observation_uncertain',
      cause: 'predecessor_continuity_unproven',
    });
  });

  it('rejects a duplicate bridge key that disappears before harvest', async () => {
    const bridgeKey = 'data-message-id:bridge-key-12345678';
    const assistantKey = 'data-message-id:assistant-key-12345678';
    const foreignUser = 'foreign user';
    const foreignReply = 'foreign reply';
    const fingerprint = (role: string, text: string): string => createHash('sha256')
      .update(`${role}\u0000${text.replace(/\r\n?/g, '\n').replace(/[\t ]+/g, ' ').trim()}`)
      .digest('hex');
    let hideMarker = false;
    let publishedReply: string | undefined;
    const stream = new CaptureStream(
      () => false,
      (value) => {
        if (value.schema === 'session-payload/v1' && value.ordinal === 1 && value.phase === 'delivery-bound') {
          hideMarker = true;
        }
      },
    );
    const harness = makeHarness(['one'], {
      stream,
      atomicRows: () => [
        { role: 'user', text: foreignUser, key: bridgeKey },
        { role: 'assistant', text: foreignReply, key: assistantKey },
      ],
    });
    const dependencies: Partial<StateLightSessionDependencies> = {
      ...harness.dependencies,
      readObservation: async () => {
        const marker = harness.messages.find((message) => message.role === 'user')?.text.split('\n', 1)[0] ?? '';
        const markerUser = { role: 'user' as const, text: `${marker}\n\none`, key: bridgeKey };
        const markerSnapshot = {
          complete: true,
          carriers: [
            { ...markerUser, fingerprint: fingerprint(markerUser.role, markerUser.text), domIndex: 0 },
            { role: 'user' as const, text: foreignUser, key: bridgeKey, fingerprint: fingerprint('user', foreignUser), domIndex: 1 },
            { role: 'assistant' as const, text: foreignReply, key: assistantKey, fingerprint: fingerprint('assistant', foreignReply), domIndex: 2 },
          ],
        };
        const foreignSnapshot = {
          complete: true,
          carriers: [
            { role: 'user' as const, text: foreignUser, key: bridgeKey, fingerprint: fingerprint('user', foreignUser), domIndex: 0 },
            { role: 'assistant' as const, text: foreignReply, key: assistantKey, fingerprint: fingerprint('assistant', foreignReply), domIndex: 1 },
          ],
        };
        return hideMarker
          ? { messages: [{ role: 'user' as const, text: foreignUser }, { role: 'assistant' as const, text: foreignReply }], ownedWindowCompletionReady: false, transcriptIncomplete: false, snapshot: foreignSnapshot }
          : { messages: [markerUser, { role: 'assistant' as const, text: foreignReply }], ownedWindowCompletionReady: false, transcriptIncomplete: false, snapshot: markerSnapshot };
      },
      classifyObservation: () => ({ state: 'waiting' as const }),
      publishReply: (_path, _invocation, reply) => {
        publishedReply = reply;
        return { state: 'committed_ok' as const, output: { byte_length: Buffer.byteLength(reply), sha256: `hash-${reply}` } };
      },
    };

    const exit = await runStateLightSession(harness.argv, dependencies);

    expect(exit).toBe(11);
    expect(harness.metrics.sends).toBe(1);
    expect(publishedReply).toBeUndefined();
    expect(aggregate(stream)).toMatchObject({ state: 'observation_uncertain', cause: 'owned_carrier_unproven' });
  });

  it('revalidates conversation identity after final readiness and before publication', async () => {
    const targetUrl = 'https://chatgpt.com/c/11111111-1111-1111-1111-111111111111';
    const foreignUrl = 'https://chatgpt.com/c/22222222-2222-2222-2222-222222222222';
    let foreign = false;
    let publishedReply: string | undefined;
    const harness = makeHarness(['one'], { pageUrl: () => foreign ? foreignUrl : targetUrl });
    const dependencies: Partial<StateLightSessionDependencies> = {
      ...harness.dependencies,
      replyStable: (left, right) => {
        const stable = left.length > 0 && left === right;
        if (stable) foreign = true;
        return stable;
      },
      publishReply: (_path, _invocation, reply) => {
        publishedReply = reply;
        return { state: 'committed_ok', output: { byte_length: Buffer.byteLength(reply), sha256: `hash-${reply}` } };
      },
    };

    const exit = await runStateLightSession(harness.argv, dependencies);

    expect(exit).toBe(10);
    expect(harness.metrics.sends).toBe(1);
    expect(publishedReply).toBeUndefined();
    expect(aggregate(harness.stream)).toMatchObject({
      state: 'ui_contract_mismatch',
      cause: 'conversation_identity_changed',
      cleanup: 'skipped',
      owned_tab_count: 1,
    });
    expect(harness.metrics.closes).toBe(0);
    expect(harness.metrics.releases).toBe(1);
  });

  it('does not dispatch when the dispatch-latched stdout barrier fails', async () => {
    const stream = new CaptureStream((value) => value.phase === 'dispatch-latched');
    const harness = makeHarness(['one', 'two'], { stream });
    const exit = await runStateLightSession(harness.argv, harness.dependencies);

    expect(exit).toBe(13);
    expect(harness.metrics.sends).toBe(0);
    expect(stream.destroyed).toBe(true);
    expect(aggregate(stream)).toBeUndefined();
    expect(records(stream)).toEqual([
      expect.objectContaining({ ordinal: 1, phase: 'dispatch-latched', send_count: 1, delivery_state: 'delivery_unknown' }),
    ]);
  });

  it('preserves conservative delivery_unknown when delivery-bound stdout fails', async () => {
    const stream = new CaptureStream((value) => value.phase === 'delivery-bound');
    const harness = makeHarness(['one', 'two'], { stream });
    const exit = await runStateLightSession(harness.argv, harness.dependencies);

    expect(exit).toBe(13);
    expect(harness.metrics.sends).toBe(1);
    expect(aggregate(stream)).toBeUndefined();
    expect(records(stream).map((record) => record.phase)).toEqual(['dispatch-latched', 'delivery-bound']);
  });

  it('keeps the primary tuple clean when cleanup is unconfirmed', async () => {
    const harness = makeHarness(['one'], { cleanup: 'unconfirmed' });
    const exit = await runStateLightSession(harness.argv, harness.dependencies);
    expect(exit).toBe(0);
    expect(aggregate(harness.stream)).toMatchObject({
      state: 'ok', scope: 'none', cause: 'completed_page_only', cleanup: 'unconfirmed', exit_code: 0,
    });
  });

  it('preserves output-conflict state and exit semantics during preflight', async () => {
    const harness = makeHarness(['one']);
    const dependencies: Partial<StateLightSessionDependencies> = {
      ...harness.dependencies,
      resolveDestination: () => { throw new Error('output_conflict:output_exists'); },
    };

    const exit = await runStateLightSession(harness.argv, dependencies);

    expect(exit).toBe(10);
    expect(harness.metrics.pages).toBe(0);
    expect(harness.stream.lines[0]).toMatchObject({
      schema: 'turn-result/v1',
      state: 'output_conflict',
      scope: 'invocation',
      cause: 'output_conflict:output_exists',
      send_count: 0,
      cleanup: 'skipped',
    });
  });

  it('emits session-result and cleans up when the active baseline observation throws', async () => {
    const harness = makeHarness(['one', 'two']);
    const dependencies: Partial<StateLightSessionDependencies> = {
      ...harness.dependencies,
      readObservation: async () => { throw new Error('page_gone'); },
    };

    const exit = await runStateLightSession(harness.argv, dependencies);

    expect(exit).toBe(13);
    expect(harness.metrics).toMatchObject({ sends: 0, pages: 1, gotos: 1, closes: 1, releases: 1 });
    expect(records(harness.stream)).toEqual([
      expect.objectContaining({ ordinal: 1, phase: 'terminal', send_count: 0, state: 'driver_error', cause: 'baseline_observation_failed:page_gone' }),
      expect.objectContaining({ ordinal: 2, phase: 'terminal', delivery_state: 'not_attempted', send_count: 0 }),
    ]);
    expect(aggregate(harness.stream)).toMatchObject({
      state: 'driver_error',
      cause: 'baseline_observation_failed:page_gone',
      cleanup: 'confirmed',
      terminal_stop_ordinal: 1,
    });
  });

  it('passes the remaining session deadline to profile verification', async () => {
    const harness = makeHarness(['one'], { timeoutMs: 1_000 });
    const start = harness.nowMs;
    let observedBudget: { endsAtMs: number; clampOperationWaitMs: (now?: number) => number } | undefined;
    const dependencies: Partial<StateLightSessionDependencies> = {
      ...harness.dependencies,
      verifyProfile: async (_config, budget) => {
        observedBudget = budget;
        return { state: 'verified', cause: 'verified', evidence: 'test' };
      },
    };

    await runStateLightSession(harness.argv, dependencies);

    expect(observedBudget).toBeDefined();
    expect(observedBudget!.endsAtMs).toBe(start + 1_000);
    expect(observedBudget!.clampOperationWaitMs(start)).toBe(1_000);
  });

  it('settles immediately when an observation returns after the session deadline', async () => {
    const harness = makeHarness(['one'], { timeoutMs: 10 });
    const dependencies: Partial<StateLightSessionDependencies> = {
      ...harness.dependencies,
      readObservation: async () => {
        harness.nowMs += 11;
        return {
          messages: [...harness.messages],
          ownedWindowCompletionReady: false,
          transcriptIncomplete: false,
        };
      },
    };

    const exit = await runStateLightSession(harness.argv, dependencies);

    expect(exit).toBe(11);
    expect(harness.metrics.sends).toBe(0);
    expect(aggregate(harness.stream)).toMatchObject({ state: 'stream_timeout', cause: 'whole_session_deadline_exhausted' });
  });

  it('rejects duplicate output identities and the 33-payload ceiling before browser setup', async () => {
    const duplicate = makeHarness(['one', 'two']);
    duplicate.argv.splice(duplicate.argv.lastIndexOf('/out/2.txt'), 1, '/out/1.txt');
    await runStateLightSession(duplicate.argv, duplicate.dependencies);
    expect((duplicate.stream.lines[0] as any).cause).toBe('input_invalid:duplicate_output_destination');
    expect(duplicate.metrics.pages).toBe(0);

    const tooMany = makeHarness(Array.from({ length: 33 }, (_, index) => String(index)));
    await runStateLightSession(tooMany.argv, tooMany.dependencies);
    expect((tooMany.stream.lines[0] as any).cause).toBe('input_invalid:payload_count_out_of_range');
    expect(tooMany.metrics.pages).toBe(0);
  });
});

describe('SessionStdoutWriter', () => {
  it('uses immediate-write-only semantics at deadline equality', async () => {
    const values: string[] = [];
    const stream: SessionWritable = {
      writable: true,
      write: (chunk) => { values.push(chunk); return true; },
    };
    const writer = new SessionStdoutWriter(stream, 100, () => 100);
    await expect(writer.write({ record: 1 })).resolves.toBe(true);
    expect(values).toHaveLength(1);
  });

  it('aborts immediately at/after expiry when write reports backpressure', async () => {
    let destroyed = false;
    const stream: SessionWritable = {
      writable: true,
      write: () => false,
      destroy: () => { destroyed = true; },
    };
    const writer = new SessionStdoutWriter(stream, 100, () => 100);
    await expect(writer.write({ record: 1 })).resolves.toBe(false);
    expect(destroyed).toBe(true);
  });
});


// Existing session execution harness, using full atomic transcripts in a long reused chat.
type HarvestRow2536 = { role: 'user' | 'assistant'; text: string; key: string };
function harvestHistory2536(): HarvestRow2536[] {
  return Array.from({ length: 8 }, (_, i): HarvestRow2536[] => [
    { role: 'user', text: `historical user ${i}`, key: `data-message-id:historical-user-${i}-2536` },
    { role: 'assistant', text: `historical assistant ${i}`, key: `data-message-id:historical-assistant-${i}-2536` },
  ]).flat();
}
function harvestObservation2536(rows: readonly HarvestRow2536[], finished: boolean) {
  return {
    messages: rows.map(({ role, text }) => ({ role, text })),
    ownedWindowCompletionReady: finished,
    transcriptIncomplete: false,
    snapshot: {
      complete: true,
      carriers: rows.map(({ role, text, key }, domIndex) => ({
        role, text, key, domIndex, completionReady: finished && role === 'assistant',
        fingerprint: createHash('sha256').update(`${role}\u0000${text.replace(/\r\n?/g, '\n').replace(/[\t ]+/g, ' ').trim()}`).digest('hex'),
      })),
    },
  };
}

describe('Issue #2536: current session harvest in a long reused chat', () => {
  it('publishes only P3 SHORT after owned marker A-to-B with one finished reply and one Send', async () => {
    const history = harvestHistory2536();
    const harness = makeHarness(['one'], { timeoutMs: 200 });
    const published: string[] = [];
    let observations = 0;
    const dependencies: Partial<StateLightSessionDependencies> = {
      ...harness.dependencies,
      classifyObservation: classifyPageObservation,
      readObservation: async () => {
        if (harness.metrics.sends === 0) return harvestObservation2536(history, false);
        observations++;
        const ownedText = harness.messages.find((row) => row.role === 'user')!.text;
        const key = observations === 1
          ? 'data-message-id:current-user-a-2536'
          : 'data-message-id:current-user-b-2536';
        const reply = observations === 1 ? 'LONG reply has older surplus text' : 'SHORT';
        return harvestObservation2536([
          ...history,
          { role: 'user', text: ownedText, key },
          { role: 'assistant', text: withEndLine(ownedText, reply), key: 'data-message-id:current-assistant-x-2536' },
        ], true);
      },
      publishReply: (_path, _invocation, reply) => {
        published.push(reply);
        return { state: 'committed_ok', output: { byte_length: Buffer.byteLength(reply), sha256: `hash-${reply}` } };
      },
    };
    expect(await runStateLightSession(harness.argv, dependencies)).toBe(0);
    expect(observations).toBeGreaterThanOrEqual(3);
    expect(harness.metrics.sends).toBe(1);
    expect(published).toEqual(['SHORT']);
    expect(aggregate(harness.stream)).toMatchObject({ state: 'ok', total_send_count: 1 });
    expect(records(harness.stream).find((row) => row.phase === 'terminal')).toMatchObject({
      delivery_state: 'delivered', send_count: 1, state: 'ok',
    });
  });

  it('#2873: publishes the last finished assistant of X/Y in the marked current window', async () => {
    const history = harvestHistory2536();
    const harness = makeHarness(['one'], { timeoutMs: 60 });
    const published: string[] = [];
    const dependencies: Partial<StateLightSessionDependencies> = {
      ...harness.dependencies,
      classifyObservation: classifyPageObservation,
      readObservation: async () => harness.metrics.sends === 0
        ? harvestObservation2536(history, false)
        : harvestObservation2536([
          ...history,
          { role: 'user', text: harness.messages[0]!.text, key: 'data-message-id:current-user-a-2536' },
          { role: 'assistant', text: 'finished X', key: 'data-message-id:current-assistant-x-2536' },
          { role: 'assistant', text: withEndLine(harness.messages[0]!.text, 'finished Y'), key: 'data-message-id:current-assistant-y-2536' },
        ], true),
      publishReply: (_path, _invocation, reply) => {
        published.push(reply);
        return { state: 'committed_ok', output: { byte_length: Buffer.byteLength(reply), sha256: `hash-${reply}` } };
      },
    };
    await runStateLightSession(harness.argv, dependencies);
    expect(harness.metrics.sends).toBe(1);
    expect(published).toEqual(['finished Y']);
    expect(aggregate(harness.stream)).toMatchObject({ state: 'ok', total_send_count: 1 });
  });

  it.each([
    { name: 'a reply with the end line is published without it and the sequence continues', endLine: true },
    { name: 'a reply cut without the end line is published as partial, ends reply_incomplete and stops the sequence', endLine: false },
  ])('#2907: session $name', async ({ endLine }) => {
    const history = harvestHistory2536();
    const harness = makeHarness(['one', 'two'], { timeoutMs: 60 });
    const published: string[] = [];
    const dependencies: Partial<StateLightSessionDependencies> = {
      ...harness.dependencies,
      classifyObservation: classifyPageObservation,
      readObservation: async () => harness.metrics.sends === 0
        ? harvestObservation2536(history, false)
        : harvestObservation2536([
          ...history,
          { role: 'user', text: harness.messages[harness.messages.length - 2]!.text, key: `data-message-id:current-user-${harness.metrics.sends}-2907` },
          {
            role: 'assistant',
            text: endLine ? withEndLine(harness.messages[harness.messages.length - 2]!.text, 'whole reply') : 'def f():\n    retur',
            key: `data-message-id:current-assistant-${harness.metrics.sends}-2907`,
          },
        ], true),
      publishReply: (_path, _invocation, reply) => {
        published.push(reply);
        return { state: 'committed_ok', output: { byte_length: Buffer.byteLength(reply), sha256: `hash-${reply}` } };
      },
    };
    await runStateLightSession(harness.argv, dependencies);
    expect(published[0]).toBe(endLine ? 'whole reply' : 'def f():\n    retur');
    expect(published[0]).not.toContain('OPKTURNEND');
    if (!endLine) {
      expect(harness.metrics.sends).toBe(1);
      expect(published).toHaveLength(1);
      const result = aggregate(harness.stream) as Record<string, any>;
      expect(result).toMatchObject({ state: 'reply_incomplete', total_send_count: 1 });
      // The one continuation step is exposed on the decisive aggregate and the payload of this nonce.
      const marker = result.payloads[0].expected_marker as string;
      expect(marker).toMatch(/^OPKTURNV1[0-9a-f]{32}$/u);
      expect(result.next_action).toMatch(/ONE continuation turn in the same chat/u);
      // The continuation turn adds its own end line; the advice names none (a second terminator would conflict).
      expect(result.next_action).not.toContain('OPKTURNEND');
      expect(result.payloads[0].next_action).toBe(result.next_action);
      // Never resend; the remaining payload stays unattempted.
      expect(result.payloads[1]).toMatchObject({ send_count: 0, delivery_state: 'not_attempted' });
      expect(result.payloads[1]).not.toHaveProperty('next_action');
    } else {
      expect(aggregate(harness.stream)).not.toHaveProperty('next_action');
    }
  });

  it.each([false, true])('preserves strict markerless U bridge (competing X/Y: %s)', async (competing) => {
    const history = harvestHistory2536();
    const ownKey = 'data-message-id:current-owned-u-2536';
    const assistantX: HarvestRow2536 = { role: 'assistant', text: 'finished X', key: 'data-message-id:current-assistant-x-2536' };
    const assistantY: HarvestRow2536 = { role: 'assistant', text: 'finished Y', key: 'data-message-id:current-assistant-y-2536' };
    let hideMarker = false;
    let currentRows: HarvestRow2536[] = history;
    const published: string[] = [];
    const stream = new CaptureStream(() => false, (value) => {
      if (value.schema === 'session-payload/v1' && value.phase === 'delivery-bound') hideMarker = true;
    });
    const harness = makeHarness(['one'], {
      stream, timeoutMs: 90, atomicRows: () => currentRows,
    });
    const dependencies: Partial<StateLightSessionDependencies> = {
      ...harness.dependencies,
      classifyObservation: classifyPageObservation,
      readObservation: async () => {
        if (harness.metrics.sends === 0) {
          currentRows = history;
          return harvestObservation2536(currentRows, false);
        }
        currentRows = [
          ...history,
          { role: 'user', text: hideMarker ? 'owned user re-render without marker' : harness.messages[0]!.text, key: ownKey },
          { ...assistantX, text: withEndLine(harness.messages[0]!.text, assistantX.text) },
          ...(competing ? [{ ...assistantY, text: withEndLine(harness.messages[0]!.text, assistantY.text) }] : []),
        ];
        // Do not finish in the first marker-visible observation; exercise the
        // keyed bridge after delivery-bound and repeated markerless snapshots.
        return harvestObservation2536(currentRows, hideMarker);
      },
      publishReply: (_path, _invocation, reply) => {
        published.push(reply);
        return { state: 'committed_ok', output: { byte_length: Buffer.byteLength(reply), sha256: `hash-${reply}` } };
      },
    };
    await runStateLightSession(harness.argv, dependencies);
    expect(harness.metrics.sends).toBe(1);
    expect(published).toEqual(competing ? [] : ['finished X']);
    expect(aggregate(stream)).toMatchObject({
      state: competing ? 'observation_uncertain' : 'ok', total_send_count: 1,
    });
  });
});

describe('Issue #2854 session first-payload owner cutoff stays separate', () => {
  it('keeps the exclusive 300 s session owner cutoff out of the ordinary fresh entrypoint', () => {
    expect(STATE_LIGHT_OWNER_PRE_DISPATCH_MS).toBe(300_000);
    const ordinary = readFileSync(new URL('./state-light-turn-base.ts', import.meta.url), 'utf8');
    expect(ordinary).not.toContain('STATE_LIGHT_OWNER_PRE_DISPATCH_MS');
    expect(ordinary).not.toContain('acquireStateLightNewChatSendSlot');
    const session = readFileSync(new URL('./state-light-session.ts', import.meta.url), 'utf8');
    expect(session).toContain('acquireStateLightNewChatSendSlot');
    expect(session).not.toContain('freshLastSafeDispatchMs');
    expect(session).not.toContain('preSendC4ReloadDecision');
  });
});
