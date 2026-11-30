import assert from 'node:assert/strict';
import { createHash, webcrypto } from 'node:crypto';
import { createServer } from 'node:net';
import { mkdtemp, mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runInNewContext } from 'node:vm';
import { test } from 'vitest';
import { runProcess } from './kernel/subprocess.ts';
import {
  buildExportExpression,
  ACQUISITION_READINESS_INTERVAL_MS,
  ACQUISITION_READINESS_TIMEOUT_MS,
  CDP_REQUEST_TIMEOUT_MS,
  classifyChatGptSurfaceUrl,
  HARVEST_EXPRESSION,
  INSPECTION_EXPRESSION,
  LIVENESS_EXPRESSION,
  LIVENESS_FAN_OUT,
  LIVENESS_TARGET_TIMEOUT_MS,
  LIVENESS_TOTAL_TIMEOUT_MS,
  MAX_NORMALIZED_URL_CODE_POINTS,
  MAX_TARGETS,
  normalizeConversationUrl,
  parseCliArgs,
  projectExecutionRecoveryCause,
  projectExecutionRecoveryInspect,
  publishExactBytes,
  runProbe,
  summarizeText,
  toCompatibleTargets,
  type CdpTarget,
  type ProbeDependencies,
  type PublishOperations,
} from './browser-gpt-page-probe.ts';
import { wrapOwnedPromptPayload } from './chatgpt-browser-turn/owned-prompt-marker.ts';
import { configuredProfileKey } from './chatgpt-browser-turn/storage-common.ts';
import {
  admitStateLightTurnObservation,
  bindStateLightOwnedTarget,
  observationRecordPath,
  readStateLightTurnObservation,
  transitionStateLightTurnObservation,
} from './chatgpt-browser-turn/state-light-turn-observation.ts';
import { publishStateLightReply } from './chatgpt-browser-turn/state-light-turn.ts';
import { classifyProductWall } from './chatgpt-browser-turn/ui-adapter.ts';
import type { TerminalEnvelope } from './flow-manager-long-running-child.ts';

let fixtureMessageId = 0;

class FakeNode {
  readonly innerText: string;
  readonly textContent: string;
  readonly attrs: Record<string, string>;
  readonly tagName: string;
  parent: FakeNode | null = null;
  readonly childNodes: FakeNode[] = [];

  constructor(
    role: string,
    innerText: string,
    textContent: string,
    attrs: Record<string, string> = {},
    tagName = 'DIV',
  ) {
    this.innerText = innerText;
    this.textContent = textContent;
    this.tagName = tagName.toUpperCase() === 'SECTION' && attrs['data-testid']?.startsWith('conversation-turn-')
      ? 'DIV'
      : tagName.toUpperCase();
    const messageId = attrs['data-chatgpt-selection-message-id'] ?? attrs['data-message-id'];
    this.attrs = {
      ...(role ? { 'data-message-author-role': role } : {}),
      ...(role ? { 'data-chatgpt-selection-message-id': messageId ?? `fixture-message-${++fixtureMessageId}` } : {}),
      ...(attrs['data-testid']?.startsWith('conversation-turn-')
        ? { 'data-turn-key': attrs['data-testid'] }
        : {}),
      ...attrs,
    };
    if (role) {
      this.appendChild(new FakeNode('', '', '', {
        'data-markdown-text-style': role === 'user' ? 'user-message' : `${role}-message`,
      }, 'SPAN'));
    }
  }

  appendChild(child: FakeNode): FakeNode {
    child.parent = this;
    this.childNodes.push(child);
    return child;
  }

  get children(): FakeNode[] {
    return this.childNodes;
  }

  getAttribute(name: string): string | null {
    return this.attrs[name] ?? null;
  }

  closest(selector: string): FakeNode | null {
    let current: FakeNode | null = this;
    while (current) {
      if (nodeMatchesSelector(current, selector)) return current;
      current = current.parent;
    }
    return this;
  }

  getBoundingClientRect(): { height: number } {
    return { height: 1 };
  }

  querySelector(selector: string): FakeNode | object | null {
    if (selector.includes('copy-turn-action-button')
      || selector.includes('good-response-turn-action-button')
      || selector.includes('bad-response-turn-action-button')) return {};
    return this.querySelectorAll(selector)[0] ?? null;
  }

  querySelectorAll(selector: string): FakeNode[] {
    const matched: FakeNode[] = [];
    const visit = (node: FakeNode) => {
      for (const child of node.childNodes) {
        if (nodeMatchesSelector(child, selector)) matched.push(child);
        visit(child);
      }
    };
    visit(this);
    return matched;
  }
}

function nodeMatchesSelector(node: FakeNode, selector: string): boolean {
  return selector.split(',').map((part) => part.trim()).filter(Boolean).some((part) => nodeMatchesOneSelector(node, part));
}

function nodeMatchesOneSelector(node: FakeNode, selector: string): boolean {
  let rest = selector;
  const tagMatch = rest.match(/^([A-Za-z][\w-]*)/u);
  if (tagMatch) {
    if (node.tagName !== tagMatch[1]!.toUpperCase()) return false;
    rest = rest.slice(tagMatch[1]!.length);
  }
  for (let start = rest.indexOf(':not('); start >= 0; start = rest.indexOf(':not(')) {
    let depth = 0;
    let end = start + 4;
    for (; end < rest.length; end++) {
      if (rest[end] === '(') depth += 1;
      else if (rest[end] === ')' && --depth === 0) break;
    }
    const inner = rest.slice(start + 5, end);
    if (!inner.endsWith(' *')) break;
    for (let ancestor = node.parent; ancestor; ancestor = ancestor.parent) {
      if (nodeMatchesOneSelector(ancestor, inner.slice(0, -2))) return false;
    }
    rest = rest.slice(0, start) + rest.slice(end + 1);
  }
  const hasMatch = rest.match(/:has\((\[[^)]+\])\)/u);
  if (hasMatch) {
    if (node.querySelectorAll(hasMatch[1]!).length === 0) return false;
    rest = rest.replace(hasMatch[0], '');
  }
  if (!rest) return true;
  const attrRe = /\[([\w-]+)(?:([*^$]?=)"([^"]*)")?\]/gu;
  let attrMatch: RegExpExecArray | null;
  let matchedAttr = false;
  while ((attrMatch = attrRe.exec(rest))) {
    matchedAttr = true;
    const [, name, operator, expected] = attrMatch;
    const actual = node.getAttribute(name!);
    if (operator === undefined) {
      if (actual === null) return false;
      continue;
    }
    if (actual === null) return false;
    if (operator === '=' && actual !== expected) return false;
    if (operator === '^=' && !actual.startsWith(expected ?? '')) return false;
    if (operator === '*=' && !actual.includes(expected ?? '')) return false;
    if (operator === '$=' && !actual.endsWith(expected ?? '')) return false;
  }
  return matchedAttr;
}

function collectMatching(roots: readonly FakeNode[], selector: string): FakeNode[] {
  const seen = new Set<FakeNode>();
  const matched: FakeNode[] = [];
  const visit = (node: FakeNode) => {
    if (nodeMatchesSelector(node, selector) && !seen.has(node)) {
      seen.add(node);
      matched.push(node);
    }
    for (const child of node.childNodes) visit(child);
  };
  for (const root of roots) visit(root);
  return matched;
}

async function evaluateExpression(
  expression: string,
  nodes: FakeNode[],
  generating = false,
  pageUrl = 'https://chatgpt.com/c/test',
  readyState: 'loading' | 'interactive' | 'complete' = 'complete',
  productSurfaces: FakeNode[] = [],
): Promise<any> {
  const document = {
    title: 'Fixture title',
    readyState,
    querySelectorAll(selector: string) {
      if (/stop-button/.test(selector)) return generating ? [{ getBoundingClientRect: () => ({ height: 1 }) }] : [];
      const roots = [...nodes, ...productSurfaces];
      if (selector === '[data-message-author-role]') {
        const matched = collectMatching(roots, selector);
        return matched.length > 0 ? matched : nodes;
      }
      const matched = collectMatching(roots, selector);
      if (matched.length > 0) return matched;
      if (selector.includes('role="alert"') || selector.includes('data-testid*="error"')) {
        return productSurfaces;
      }
      return [];
    },
    querySelector(selector: string) {
      assert.match(selector, /stop-button/);
      return generating ? {} : null;
    },
  };
  return await runInNewContext(expression, {
    document,
    location: { href: pageUrl },
    crypto: webcrypto,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    Array,
    Map,
    Math,
    JSON,
    atob,
  });
}

test('inspection reports a generating fresh turn with no message nodes instead of message_nodes_missing', async () => {
  const generatingRaw = await evaluateExpression(INSPECTION_EXPRESSION, [], true);
  assert.equal(generatingRaw.status, 'ok', JSON.stringify(generatingRaw));
  assert.equal(generatingRaw.generation_in_progress, true);
  assert.equal(generatingRaw.observed_message_nodes, 0);
  assert.equal(generatingRaw.last_assistant_sha256, null);

  const idleRaw = await evaluateExpression(INSPECTION_EXPRESSION, [], false);
  assert.equal(idleRaw.status, 'surface_unknown');
  assert.equal(idleRaw.reason, 'message_nodes_missing');
});

test('Issue #2171 classifies a marker-bearing assistant node by markdown role style', async () => {
  const marker = 'OPKTURNV1.fixture-owned-marker';
  const result = await evaluateExpression(INSPECTION_EXPRESSION, [
    new FakeNode('user', 'Question', 'Question', { 'data-message-id': 'u-2171' }),
    new FakeNode('assistant', `${marker} assistant reply`, `${marker} assistant reply`, { 'data-message-id': 'a-2171' }),
  ]);

  assert.equal(result.status, 'ok');
  assert.equal(result.nodes.length, 2);
  assert.equal(result.nodes[0].role, 'user');
  assert.equal(result.nodes[1].role, 'assistant');
  assert.equal(result.nodes[1].attributes['data-markdown-text-style'], 'assistant-message');
  assert.match(result.nodes[1].innerText.head, /OPKTURNV1\.fixture-owned-marker/u);
});

function deps(overrides: Partial<ProbeDependencies> = {}): ProbeDependencies {
  return {
    listTargets: async () => [{
      id: 'target-1',
      type: 'page',
      url: 'https://chatgpt.com/c/test?temporary=1#bottom',
      title: 'Fixture title',
      webSocketDebuggerUrl: 'ws://127.0.0.1/devtools/page/target-1',
    }],
    evaluate: async (_target, expression) => await evaluateExpression(expression, [
      new FakeNode('user', 'Question', 'Question', { 'data-message-id': 'u-1' }),
      new FakeNode('assistant', 'Visible answer', 'hidden-prefix Visible answer', { 'data-message-id': 'a-1', 'data-testid': 'conversation-turn-2' }),
    ]),
    publish: async () => {},
    ...overrides,
  };
}

function sha256(value: string): string {
  return createHash('sha256').update(Buffer.from(value, 'utf8')).digest('hex');
}

test('normalizes only the address and preserves exact conversation identity', () => {
  assert.equal(
    normalizeConversationUrl('https://CHATGPT.com/c/abc/?temporary-chat=true#bottom'),
    'https://chatgpt.com/c/abc',
  );
});

test('classifies conversation, listing, and non-chat ChatGPT surfaces without inspection', () => {
  assert.equal(classifyChatGptSurfaceUrl('https://chatgpt.com/c/abc'), 'conversation');
  assert.equal(classifyChatGptSurfaceUrl('https://chatgpt.com/g/project/c/abc'), 'conversation');
  assert.equal(classifyChatGptSurfaceUrl('https://chatgpt.com/'), 'listing');
  assert.equal(classifyChatGptSurfaceUrl('https://chatgpt.com/g/project'), 'listing');
  assert.equal(classifyChatGptSurfaceUrl('https://chatgpt.com/gpts'), 'listing');
  assert.equal(classifyChatGptSurfaceUrl('https://chatgpt.com/settings'), 'non_chat');
  assert.equal(classifyChatGptSurfaceUrl('https://example.com/c/abc'), 'non_chat');
});

test('closed CLI rejects arbitrary selectors, JavaScript, watch mode, and ambiguous page selection', () => {
  assert.throws(() => parseCliArgs(['watch', '--cdp', 'http://127.0.0.1:9222']), /unknown_operation/);
  assert.throws(() => parseCliArgs(['list', '--cdp', 'not-a-url']), /invalid_cdp_url/);
  assert.throws(() => parseCliArgs(['inspect', '--cdp', 'http://127.0.0.1:9222', '--selector', 'body']), /unknown_option/);
  assert.throws(() => parseCliArgs(['inspect', '--cdp', 'http://127.0.0.1:9222', '--target-id', 'x', '--url', 'https://chatgpt.com/c/x']), /exactly_one_page_selector_required/);
  assert.throws(() => parseCliArgs(['export', '--cdp', 'http://127.0.0.1:9222', '--target-id', 'x', '--role', 'assistant', '--ordinal', '0', '--representation', 'innerText', '--expected-byte-length', '1', '--expected-sha256', 'a'.repeat(64), '--output', '/tmp/x', '--javascript', 'alert(1)']), /unknown_option/);
  assert.deepEqual(
    parseCliArgs(['inspect', '--cdp', 'http://127.0.0.1:9222', '--url', 'https://chatgpt.com/c/x', '--open-if-missing', 'true']),
    { operation: 'inspect', cdp: 'http://127.0.0.1:9222', conversationUrl: 'https://chatgpt.com/c/x', openIfMissing: true },
  );
  assert.throws(() => parseCliArgs(['inspect', '--cdp', 'http://127.0.0.1:9222', '--url', 'https://chatgpt.com/c/x', '--open-if-missing', 'false']), /open_if_missing_must_be_true/);
  assert.throws(() => parseCliArgs(['inspect', '--cdp', 'http://127.0.0.1:9222', '--target-id', 'x', '--open-if-missing', 'true']), /open_if_missing_requires_url/);
  assert.deepEqual(
    parseCliArgs(['inspect', '--cdp', 'http://127.0.0.1:9222', '--target-id', 'x', '--profile', '/tmp/profile', '--invocation-id', 'inv-1']),
    { operation: 'inspect', cdp: 'http://127.0.0.1:9222', targetId: 'x', profile: '/tmp/profile', invocationId: 'inv-1' },
  );
  assert.throws(
    () => parseCliArgs(['inspect', '--cdp', 'http://127.0.0.1:9222', '--target-id', 'x', '--profile', '/tmp/profile']),
    /identity_pair_required/,
  );
  assert.throws(
    () => parseCliArgs(['inspect', '--cdp', 'http://127.0.0.1:9222', '--target-id', 'x', '--invocation-id', 'inv-1']),
    /identity_pair_required/,
  );
  assert.deepEqual(
    parseCliArgs(['inspect', '--cdp', 'http://127.0.0.1:9222', '--url', 'https://chatgpt.com/c/x', '--profile', '/tmp/profile', '--invocation-id', 'inv-1', '--open-if-missing', 'true']),
    { operation: 'inspect', cdp: 'http://127.0.0.1:9222', conversationUrl: 'https://chatgpt.com/c/x', openIfMissing: true, profile: '/tmp/profile', invocationId: 'inv-1' },
  );
  assert.deepEqual(parseCliArgs(['liveness', '--cdp', 'http://127.0.0.1:9222']), { operation: 'liveness', cdp: 'http://127.0.0.1:9222' });
  assert.deepEqual(
    parseCliArgs(['harvest', '--cdp', 'http://127.0.0.1:9222', '--profile', '/tmp/profile', '--invocation-id', 'inv-1', '--output', '/tmp/out']),
    { operation: 'harvest', cdp: 'http://127.0.0.1:9222', profile: '/tmp/profile', invocationId: 'inv-1', output: '/tmp/out' },
  );
  assert.throws(
    () => parseCliArgs(['harvest', '--cdp', 'http://127.0.0.1:9222', '--profile', '/tmp/profile', '--invocation-id', 'inv-1', '--output', '/tmp/out', '--url', 'https://chatgpt.com/c/x']),
    /unknown_option/,
  );
});

test('target listing is bounded, passive, and excludes unrelated pages', async () => {
  let evaluateCalls = 0;
  const targets: CdpTarget[] = Array.from({ length: MAX_TARGETS + 7 }, (_, index) => ({
    id: `t-${index}`,
    type: 'page',
    url: `https://chatgpt.com/c/${index}`,
    title: `Title ${index}`,
    webSocketDebuggerUrl: `ws://example/${index}`,
  }));
  targets.push({ id: 'other', type: 'page', url: 'https://example.com/private', title: 'Private' });
  const result = await runProbe({ operation: 'list', cdp: 'http://127.0.0.1:9222' }, deps({
    listTargets: async () => targets,
    evaluate: async () => { evaluateCalls++; throw new Error('must not attach'); },
  }));
  assert.equal(result.status, 'ok');
  assert.equal((result.targets as unknown[]).length, MAX_TARGETS);
  assert.equal(result.targets_truncated, true);
  assert.equal(result.observed_compatible_targets, MAX_TARGETS + 7);
  assert.equal(evaluateCalls, 0);
  assert.ok(!(JSON.stringify(result).includes('example.com/private')));
});

test('target listing rejects oversized target identity and normalized URL metadata', async () => {
  const result = await runProbe({ operation: 'list', cdp: 'http://127.0.0.1:9222' }, deps({
    listTargets: async () => [
      { id: 'x'.repeat(257), type: 'page', url: 'https://chatgpt.com/c/oversized-id', title: 'bad-id' },
      { id: 'valid-id', type: 'page', url: `https://chatgpt.com/c/${'x'.repeat(MAX_NORMALIZED_URL_CODE_POINTS)}`, title: 'bad-url' },
      { id: 'valid', type: 'page', url: 'https://chatgpt.com/c/valid', title: 'valid' },
    ],
  }));
  assert.deepEqual(result.targets, [{ target_id: 'valid', normalized_url: 'https://chatgpt.com/c/valid', title: 'valid' }]);
  assert.equal(result.observed_compatible_targets, 1);
});

test('URL targeting fails closed on zero and duplicate exact normalized matches', async () => {
  await assert.rejects(
    runProbe({ operation: 'inspect', cdp: 'http://127.0.0.1:9222', conversationUrl: 'https://chatgpt.com/c/missing' }, deps()),
    (error: any) => error.status === 'not_found',
  );
  await assert.rejects(
    runProbe({ operation: 'inspect', cdp: 'http://127.0.0.1:9222', conversationUrl: 'https://chatgpt.com/c/test' }, deps({
      listTargets: async () => [
        { id: 'a', type: 'page', url: 'https://chatgpt.com/c/test', webSocketDebuggerUrl: 'ws://a' },
        { id: 'b', type: 'page', url: 'https://chatgpt.com/c/test?x=1', webSocketDebuggerUrl: 'ws://b' },
      ],
    })),
    (error: any) => error.status === 'ambiguous',
  );
  let createCalls = 0;
  let closeCalls = 0;
  let evaluateCalls = 0;
  await assert.rejects(
    runProbe({ operation: 'inspect', cdp: 'http://127.0.0.1:9222', conversationUrl: 'https://chatgpt.com/c/test', openIfMissing: true }, deps({
      listTargets: async () => [
        { id: 'a', type: 'page', url: 'https://chatgpt.com/c/test', webSocketDebuggerUrl: 'ws://a' },
        { id: 'b', type: 'page', url: 'https://chatgpt.com/c/test?x=1', webSocketDebuggerUrl: 'ws://b' },
      ],
      createPage: async () => { createCalls += 1; throw new Error('must_not_create'); },
      closePage: async () => { closeCalls += 1; return 'closed'; },
      evaluate: async () => { evaluateCalls += 1; throw new Error('must_not_evaluate'); },
    })),
    (error: any) => error.status === 'ambiguous',
  );
  assert.deepEqual({ createCalls, closeCalls, evaluateCalls }, { createCalls: 0, closeCalls: 0, evaluateCalls: 0 });
});

test('inspection counts live user search units that carry no selection id or markdown style', async () => {
  const user = new FakeNode('', 'Question', 'Question', {
    'data-chatgpt-search-unit-key': 'fallback-turn-0:0:user',
    'data-chatgpt-search-message-ids': 'u-live-1',
  });
  user.appendChild(new FakeNode('', '', '', { 'data-user-message-bubble': 'true' }));
  const nodes = [
    user,
    new FakeNode('assistant', 'Answer', 'Answer', { 'data-message-id': 'a-live-1' }),
  ];
  const raw = await evaluateExpression(INSPECTION_EXPRESSION, nodes, false);
  assert.equal(raw.status, 'ok');
  assert.equal(raw.observed_user_nodes, 1);
  assert.equal(raw.observed_assistant_nodes, 1);
  assert.equal(raw.nodes[0].role, 'user');
  assert.equal(raw.nodes[0].attributes['data-markdown-text-style'], 'user-message');
  assert.equal(raw.nodes[1].role, 'assistant');
});

test('inspection keeps innerText and textContent distinct and emits bounded witnesses', async () => {
  const nodes = [
    new FakeNode('user', 'Question', 'Question', { 'data-message-id': 'u-1' }),
    new FakeNode('assistant', 'Visible answer', 'hidden-prefix Visible answer', {
      'data-message-id': 'a-1',
      'data-testid': 'conversation-turn-2',
      'data-ignored-secret': 'must-not-appear',
    }),
  ];
  const raw = await evaluateExpression(INSPECTION_EXPRESSION, nodes, false);
  assert.equal(raw.status, 'ok');
  assert.equal(raw.generation_in_progress, false);
  assert.equal(raw.observed_user_nodes, 1);
  assert.equal(raw.observed_assistant_nodes, 1);
  assert.notEqual(raw.nodes[1].innerText.byte_length, raw.nodes[1].textContent.byte_length);
  assert.notEqual(raw.nodes[1].innerText.sha256, raw.nodes[1].textContent.sha256);
  assert.equal(raw.nodes[1].message_id, 'a-1');
  assert.equal(raw.nodes[1].attributes['data-chatgpt-selection-message-id'], 'a-1');
  assert.equal(raw.nodes[1].attributes['data-ignored-secret'], undefined);
  assert.equal(raw.last_assistant_sha256, sha256('Visible answer'));
});

function productionRecoveryFixture(options: {
  marker: string;
  literal: string;
  ownedTurn?: string;
  assistantTurn?: string;
  extraParagraph?: string;
  extraNonParagraph?: { tag: string; text: string };
  prefixTurnCount?: number;
  retryInAssistant?: boolean;
  secondAssistant?: boolean;
  laterUser?: boolean;
  staleEarlierBanner?: boolean;
  retryOnlyInOtherTurn?: boolean;
  extraTurnBetween?: boolean;
}): { nodes: FakeNode[]; productSurfaces: FakeNode[] } {
  const ownedTurn = options.ownedTurn ?? 'conversation-turn-1';
  const assistantTurn = options.assistantTurn ?? 'conversation-turn-2';
  const retryInAssistant = options.retryInAssistant !== false;
  const userText = `${options.marker}\n\nTASK`;
  const ownedSection = new FakeNode('', userText, userText, { 'data-testid': ownedTurn }, 'SECTION');
  const user = new FakeNode('user', userText, userText, { 'data-message-id': 'u-owned' });
  ownedSection.appendChild(user);

  const extraVisible = options.extraParagraph ?? options.extraNonParagraph?.text;
  const retryLabel = options.retryInAssistant !== false ? 'Retry' : '';
  const assistantInner = [options.literal, extraVisible, retryLabel].filter(Boolean).join('\n\n');
  const assistantSection = new FakeNode('', assistantInner, assistantInner, { 'data-testid': assistantTurn }, 'SECTION');
  const assistant = new FakeNode('assistant', assistantInner, assistantInner, { 'data-message-id': 'a-banner' });
  const banner = new FakeNode('', options.literal, options.literal, {}, 'P');
  banner.appendChild(new FakeNode('', '', '', {}, 'SPAN'));
  assistant.appendChild(banner);
  if (options.extraParagraph) {
    assistant.appendChild(new FakeNode('', options.extraParagraph, options.extraParagraph, {}, 'P'));
  }
  if (options.extraNonParagraph) {
    assistant.appendChild(new FakeNode(
      '',
      options.extraNonParagraph.text,
      options.extraNonParagraph.text,
      {},
      options.extraNonParagraph.tag,
    ));
  }
  if (retryInAssistant) {
    assistant.appendChild(new FakeNode('', 'Retry', 'Retry', { 'data-testid': 'regenerate-thread-error-button' }, 'BUTTON'));
  }
  assistantSection.appendChild(assistant);

  const nodes: FakeNode[] = [];
  if (options.staleEarlierBanner) {
    nodes.push(assistantSection);
    nodes.push(ownedSection);
  } else {
    for (let index = 0; index < (options.prefixTurnCount ?? 0); index += 1) {
      nodes.push(new FakeNode('', '', '', { 'data-testid': `conversation-turn-pre-${index + 1}` }, 'SECTION'));
    }
    nodes.push(ownedSection);
    if (options.extraTurnBetween) {
      nodes.push(new FakeNode('', '', '', { 'data-testid': 'conversation-turn-1b' }, 'SECTION'));
    }
    nodes.push(assistantSection);
    if (options.secondAssistant) {
      const extra = new FakeNode('', 'later reply', 'later reply', { 'data-testid': 'conversation-turn-3' }, 'SECTION');
      extra.appendChild(new FakeNode('assistant', 'later reply', 'later reply'));
      nodes.push(extra);
    }
    if (options.laterUser) {
      const later = new FakeNode('', 'later foreign prompt', 'later foreign prompt', { 'data-testid': 'conversation-turn-3' }, 'SECTION');
      later.appendChild(new FakeNode('user', 'later foreign prompt', 'later foreign prompt'));
      nodes.push(later);
    }
  }
  const productSurfaces: FakeNode[] = [
    new FakeNode('', '', '', { role: 'alert', class: 'sr-only' }),
  ];
  if (options.retryOnlyInOtherTurn) {
    const other = new FakeNode('', 'Retry', 'Retry', { 'data-testid': 'conversation-turn-9' }, 'SECTION');
    other.appendChild(new FakeNode('', 'Retry', 'Retry', { 'data-testid': 'regenerate-thread-error-button' }, 'BUTTON'));
    productSurfaces.push(other);
  }
  return { nodes, productSurfaces };
}

test('inspect projects only exact current-owned execute-Issue product errors without browser mutation', async () => {
  const marker = `OPKTURNV1${'ab'.repeat(16)}`;
  const timeoutText = 'Message delivery timed out. Please try again.';
  const networkText = 'A network error occurred. Please check your connection and try again. If this issue persists please contact us through our help center at help.openai.com.';
  const streamText = 'Error in message stream';

  for (const [text, expectedCause] of [
    [timeoutText, 'message_delivery_timed_out'],
    [networkText, 'product_network_error'],
    [streamText, 'message_stream_error'],
    [`${streamText}…`, 'message_stream_error'],
    [`${streamText}...`, 'message_stream_error'],
  ] as const) {
    const fixture = productionRecoveryFixture({ marker, literal: text });
    const raw = await evaluateExpression(
      INSPECTION_EXPRESSION,
      fixture.nodes,
      false,
      'https://chatgpt.com/c/test',
      'complete',
      fixture.productSurfaces,
    );
    assert.equal(projectExecutionRecoveryCause(raw), expectedCause);
    const inspect = projectExecutionRecoveryInspect(raw);
    assert.deepEqual(inspect, {
      cause: expectedCause,
      owned_user_turn_key: 'conversation-turn-1',
      candidate_assistant_turn_key: 'conversation-turn-2',
      retry_control_present: true,
      generation_in_progress: false,
    });
    assert.equal(JSON.stringify(inspect).includes(text), false);

    let createCalls = 0;
    let closeCalls = 0;
    const result = await runProbe(
      { operation: 'inspect', cdp: 'http://127.0.0.1:9222', targetId: 'target-1' },
      deps({
        evaluate: async () => raw,
        createPage: async () => { createCalls += 1; throw new Error('must_not_create'); },
        closePage: async () => { closeCalls += 1; return 'closed'; },
      }),
    );
    assert.equal(result.execution_recovery_cause, expectedCause);
    assert.deepEqual(result.execution_recovery_inspect, inspect);
    assert.equal(result.diagnostic_only, true);
    assert.equal(result.workflow_authority, 'none');
    assert.deepEqual({ createCalls, closeCalls }, { createCalls: 0, closeCalls: 0 });
  }

  assert.deepEqual(classifyProductWall({
    text: 'transport fallback',
    composer: true,
    execution_recovery_cause_stable: 'message_stream_error',
  }), { state: 'recovery_required', cause: 'message_stream_error' });
});

test('Issue #2220 recognizes a roleless stream-recovery timeout as a stopped owned conversation', async () => {
  const marker = 'OPKTURNV1d02791195ba341bc1d556b737505e7d7';
  const streamRecoveryText = 'ChatGPT stream recovery polling timed out';
  const markerText = `${marker}\n\nTASK`;
  const ownedTurn = new FakeNode('', markerText, markerText, {
    'data-testid': 'conversation-turn-1',
  }, 'SECTION');
  const banner = new FakeNode('', streamRecoveryText, streamRecoveryText, {
    role: 'alert',
  });

  const raw = await evaluateExpression(
    INSPECTION_EXPRESSION,
    [ownedTurn],
    false,
    'https://chatgpt.com/c/test',
    'complete',
    [banner],
  );

  assert.equal(raw.status, 'ok');
  assert.equal(raw.observed_user_nodes, 0);
  assert.equal(raw.observed_assistant_nodes, 0);
  assert.equal(raw.observed_message_nodes, 0);
  assert.equal(raw.generation_in_progress, false);
  assert.equal(raw.execution_recovery_evidence.marker_candidates.length, 1);

  assert.deepEqual(projectExecutionRecoveryInspect(raw, marker), {
    cause: 'stream_recovery_polling_timed_out',
    owned_user_turn_key: 'conversation-turn-1',
    candidate_assistant_turn_key: null,
    retry_control_present: false,
    generation_in_progress: false,
  });
  assert.equal(projectExecutionRecoveryCause(raw), 'stream_recovery_polling_timed_out');

  const nearMiss = await evaluateExpression(
    INSPECTION_EXPRESSION,
    [ownedTurn],
    false,
    'https://chatgpt.com/c/test',
    'complete',
    [new FakeNode('', `${streamRecoveryText}.`, `${streamRecoveryText}.`, { role: 'alert' })],
  );
  assert.equal(nearMiss.status, 'surface_unknown');

  const generating = await evaluateExpression(
    INSPECTION_EXPRESSION,
    [ownedTurn],
    true,
    'https://chatgpt.com/c/test',
    'complete',
    [banner],
  );
  assert.equal(generating.generation_in_progress, true);
  assert.equal(projectExecutionRecoveryInspect(generating, marker)?.reason, 'generation_active');

  assert.deepEqual(classifyProductWall({
    text: streamRecoveryText,
    composer: true,
    execution_recovery_cause_stable: 'stream_recovery_polling_timed_out',
  }), {
    state: 'recovery_required',
    cause: 'stream_recovery_polling_timed_out',
  });
});

test('Issue #2235 recognizes a roleless "Error in message stream" alert as a stopped owned conversation', async () => {
  const marker = `OPKTURNV1${'ef'.repeat(16)}`;
  const streamText = 'Error in message stream';
  const userText = `${marker}\n\nTASK`;
  const alertWithRetry = new FakeNode('', `${streamText}\nRetry`, `${streamText}Retry`, { role: 'alert' }, 'ASIDE');
  alertWithRetry.appendChild(new FakeNode('', 'Retry', 'Retry', {}, 'BUTTON'));
  const alertOnly = new FakeNode('', streamText, streamText, { role: 'alert' }, 'ASIDE');

  for (const alert of [alertWithRetry, alertOnly]) {
    const ownedSection = new FakeNode('', userText, userText, { 'data-testid': 'conversation-turn-1' }, 'SECTION');
    ownedSection.appendChild(new FakeNode('user', userText, userText, { 'data-message-id': 'u-owned' }));
    const withUser = await evaluateExpression(
      INSPECTION_EXPRESSION,
      [ownedSection],
      false,
      'https://chatgpt.com/c/test',
      'complete',
      [alert],
    );
    assert.equal(withUser.status, 'ok');
    assert.equal(withUser.observed_user_nodes, 1);
    assert.equal(withUser.observed_assistant_nodes, 0);
    assert.deepEqual(projectExecutionRecoveryInspect(withUser, marker), {
      cause: 'message_stream_error',
      owned_user_turn_key: 'conversation-turn-1',
      candidate_assistant_turn_key: null,
      retry_control_present: false,
      generation_in_progress: false,
    });
    assert.equal(projectExecutionRecoveryCause(withUser), 'message_stream_error');

    const markerOnlyTurn = new FakeNode('', userText, userText, { 'data-testid': 'conversation-turn-1' }, 'SECTION');
    const roleless = await evaluateExpression(
      INSPECTION_EXPRESSION,
      [markerOnlyTurn],
      false,
      'https://chatgpt.com/c/test',
      'complete',
      [alert],
    );
    assert.equal(roleless.status, 'ok');
    assert.equal(roleless.observed_message_nodes, 0);
    assert.equal(projectExecutionRecoveryInspect(roleless, marker)?.cause, 'message_stream_error');

    const generating = await evaluateExpression(
      INSPECTION_EXPRESSION,
      [ownedSection],
      true,
      'https://chatgpt.com/c/test',
      'complete',
      [alert],
    );
    assert.equal(projectExecutionRecoveryInspect(generating, marker)?.reason, 'generation_active');
  }

  const nearMiss = new FakeNode('', `${streamText}.`, `${streamText}.`, { role: 'alert' }, 'ASIDE');
  const ownedSection = new FakeNode('', userText, userText, { 'data-testid': 'conversation-turn-1' }, 'SECTION');
  ownedSection.appendChild(new FakeNode('user', userText, userText, { 'data-message-id': 'u-owned' }));
  const nearMissRaw = await evaluateExpression(
    INSPECTION_EXPRESSION,
    [ownedSection],
    false,
    'https://chatgpt.com/c/test',
    'complete',
    [nearMiss],
  );
  assert.equal(projectExecutionRecoveryInspect(nearMissRaw, marker)?.cause, null);

  const later = new FakeNode('', 'later foreign prompt', 'later foreign prompt', { 'data-testid': 'conversation-turn-2' }, 'SECTION');
  later.appendChild(new FakeNode('user', 'later foreign prompt', 'later foreign prompt'));
  const laterRaw = await evaluateExpression(
    INSPECTION_EXPRESSION,
    [ownedSection, later],
    false,
    'https://chatgpt.com/c/test',
    'complete',
    [alertOnly],
  );
  assert.equal(projectExecutionRecoveryInspect(laterRaw, marker)?.reason, 'later_user_turn');
});

test('execute-Issue recovery projection fails closed for near matches, stale turns, replies, generation, and ambiguity', async () => {
  const marker = `OPKTURNV1${'cd'.repeat(16)}`;
  const timeoutText = 'Message delivery timed out. Please try again.';
  const cases: Array<{
    name: string;
    reason: string;
    nodes?: FakeNode[];
    productSurfaces?: FakeNode[];
    generating?: boolean;
    fixture?: Parameters<typeof productionRecoveryFixture>[0];
  }> = [
    {
      name: 'near-miss literal',
      reason: 'literal_not_found',
      fixture: { marker, literal: `prefix ${timeoutText} suffix` },
    },
    {
      name: 'near-miss message stream literal',
      reason: 'literal_not_found',
      fixture: { marker, literal: 'An error occurred in the message stream' },
    },
    {
      name: 'generic network failure',
      reason: 'literal_not_found',
      fixture: { marker, literal: 'A network error occurred. Please try again.' },
    },
    {
      name: 'stale earlier-turn banner',
      reason: 'literal_not_found',
      fixture: { marker, literal: timeoutText, ownedTurn: 'conversation-turn-2', assistantTurn: 'conversation-turn-1', staleEarlierBanner: true },
    },
    {
      name: 'later foreign user prompt',
      reason: 'later_user_turn',
      fixture: { marker, literal: timeoutText, laterUser: true },
    },
    {
      name: 'active generation',
      reason: 'generation_active',
      fixture: { marker, literal: timeoutText },
      generating: true,
    },
    {
      name: 'Retry control in a different turn only',
      reason: 'retry_control_missing',
      fixture: { marker, literal: timeoutText, retryInAssistant: false, retryOnlyInOtherTurn: true },
    },
    {
      name: 'mixed banner carrier with other reply text',
      reason: 'mixed_carrier',
      fixture: { marker, literal: timeoutText, extraParagraph: 'DONE' },
    },
    {
      name: 'mixed banner carrier with non-paragraph reply text',
      reason: 'mixed_carrier',
      fixture: { marker, literal: timeoutText, extraNonParagraph: { tag: 'PRE', text: 'partial reply block' } },
    },
    {
      name: 'two assistant carriers after the owned prompt',
      reason: 'extra_assistant_carrier',
      fixture: { marker, literal: timeoutText, secondAssistant: true },
    },
    {
      name: 'assistant carrier is not the structural successor',
      reason: 'turn_not_successor',
      fixture: { marker, literal: timeoutText, extraTurnBetween: true },
    },
  ];

  for (const fixture of cases) {
    const tree = fixture.fixture
      ? productionRecoveryFixture(fixture.fixture)
      : { nodes: fixture.nodes ?? [], productSurfaces: fixture.productSurfaces ?? [] };
    const raw = await evaluateExpression(
      INSPECTION_EXPRESSION,
      tree.nodes,
      fixture.generating ?? false,
      'https://chatgpt.com/c/test',
      'complete',
      tree.productSurfaces,
    );
    assert.equal(projectExecutionRecoveryCause(raw), null, fixture.name);
    assert.equal(projectExecutionRecoveryInspect(raw)?.reason, fixture.reason, fixture.name);
  }

  const duplicateOwned = new FakeNode('', `${marker}\n\nTASK repeats ${marker}`, `${marker}\n\nTASK repeats ${marker}`, { 'data-testid': 'conversation-turn-1' }, 'SECTION');
  duplicateOwned.appendChild(new FakeNode('user', `${marker}\n\nTASK repeats ${marker}`, `${marker}\n\nTASK repeats ${marker}`));
  const duplicateAssistant = new FakeNode('', `${timeoutText}\n\nRetry`, `${timeoutText}\n\nRetry`, { 'data-testid': 'conversation-turn-2' }, 'SECTION');
  const duplicateCarrier = new FakeNode('assistant', `${timeoutText}\n\nRetry`, `${timeoutText}\n\nRetry`);
  duplicateCarrier.appendChild(new FakeNode('', timeoutText, timeoutText, {}, 'P'));
  duplicateCarrier.appendChild(new FakeNode('', 'Retry', 'Retry', { 'data-testid': 'regenerate-thread-error-button' }, 'BUTTON'));
  duplicateAssistant.appendChild(duplicateCarrier);
  const duplicateRaw = await evaluateExpression(
    INSPECTION_EXPRESSION,
    [duplicateOwned, duplicateAssistant],
    false,
    'https://chatgpt.com/c/test',
    'complete',
    [new FakeNode('', '', '', { role: 'alert' })],
  );
  assert.equal(projectExecutionRecoveryCause(duplicateRaw), null);
  assert.equal(projectExecutionRecoveryInspect(duplicateRaw)?.reason, 'ambiguous_marker');

  const longUser = `${marker}\n\n${'x'.repeat(8_300)}`;
  const longOwned = new FakeNode('', longUser, longUser, { 'data-testid': 'conversation-turn-1' }, 'SECTION');
  longOwned.appendChild(new FakeNode('user', longUser, longUser));
  const longAssistant = new FakeNode('', `${timeoutText}\n\nRetry`, `${timeoutText}\n\nRetry`, { 'data-testid': 'conversation-turn-2' }, 'SECTION');
  const longCarrier = new FakeNode('assistant', `${timeoutText}\n\nRetry`, `${timeoutText}\n\nRetry`);
  longCarrier.appendChild(new FakeNode('', timeoutText, timeoutText, {}, 'P'));
  longCarrier.appendChild(new FakeNode('', 'Retry', 'Retry', { 'data-testid': 'regenerate-thread-error-button' }, 'BUTTON'));
  longAssistant.appendChild(longCarrier);
  const longRaw = await evaluateExpression(
    INSPECTION_EXPRESSION,
    [longOwned, longAssistant],
    false,
    'https://chatgpt.com/c/test',
    'complete',
    [new FakeNode('', '', '', { role: 'alert' })],
  );
  assert.equal(longRaw.execution_recovery_evidence.transcript_complete, true);
  assert.equal(projectExecutionRecoveryCause(longRaw), 'message_delivery_timed_out');
  assert.equal(projectExecutionRecoveryInspect(longRaw)?.cause, 'message_delivery_timed_out');

  const longHistory = productionRecoveryFixture({
    marker,
    literal: timeoutText,
    prefixTurnCount: 21,
  });
  const longHistoryRaw = await evaluateExpression(
    INSPECTION_EXPRESSION,
    longHistory.nodes,
    false,
    'https://chatgpt.com/c/test',
    'complete',
    longHistory.productSurfaces,
  );
  assert.equal(longHistoryRaw.execution_recovery_evidence.conversation_turn_keys.length > 20, true);
  assert.equal(projectExecutionRecoveryCause(longHistoryRaw), 'message_delivery_timed_out');
  assert.equal(projectExecutionRecoveryInspect(longHistoryRaw)?.cause, 'message_delivery_timed_out');

  // Documented negative: the retired invented fixture (literal on a status node
  // inside the owned user turn, no assistant carrier) must not classify.
  const inventedUser = new FakeNode('user', `${marker}\n\nTASK`, `${marker}\n\nTASK`, { 'data-testid': 'conversation-turn-1' });
  const inventedStatus = new FakeNode('status', timeoutText, timeoutText, { 'data-testid': 'conversation-turn-1' });
  const inventedRaw = await evaluateExpression(
    INSPECTION_EXPRESSION,
    [inventedUser],
    false,
    'https://chatgpt.com/c/test',
    'complete',
    [inventedStatus],
  );
  assert.equal(projectExecutionRecoveryCause(inventedRaw), null);
  assert.equal(projectExecutionRecoveryInspect(inventedRaw)?.reason, 'literal_not_found');
});

async function withIdentityBoundInspectObservation<T>(
  phase: 'prepared' | 'dispatching' | 'not_sent' | 'sent_unharvested',
  conversationUrl: string | null,
  callback: (input: {
    profile: string;
    cdp: string;
    invocationId: string;
    marker: string;
    profileKey: string;
  }) => Promise<T>,
): Promise<T> {
  const previous = process.env.CHATGPT_BROWSER_TURN_STATE_DIR;
  const stateDir = await mkdtemp(join(tmpdir(), 'probe-inspect-state-'));
  process.env.CHATGPT_BROWSER_TURN_STATE_DIR = stateDir;
  const cdp = 'http://127.0.0.1:9222';
  const profile = join(stateDir, 'profile');
  const invocationId = '20500000-0000-4050-8050-000000000001';
  const marker = `OPKTURNV1${'50'.repeat(16)}`;
  const profileKey = configuredProfileKey(profile, cdp);
  try {
    admitStateLightTurnObservation({ profileKey, invocationId, marker });
    if (phase === 'dispatching' || phase === 'sent_unharvested') {
      transitionStateLightTurnObservation({
        profileKey,
        invocationId,
        phase: 'dispatching',
        reason: 'test_dispatch_boundary',
      });
    }
    if (phase === 'not_sent') {
      transitionStateLightTurnObservation({
        profileKey,
        invocationId,
        phase: 'not_sent',
        reason: 'test_zero_send',
        sendCount: 0,
        sendWitness: 'numeric_send_count',
      });
    }
    if (phase === 'sent_unharvested') {
      transitionStateLightTurnObservation({
        profileKey,
        invocationId,
        phase: 'sent_unharvested',
        reason: 'test_sent',
        sendCount: 1,
        sendWitness: 'numeric_send_count',
        ...(conversationUrl ? { conversationUrl } : {}),
      });
    }
    return await callback({ profile, cdp, invocationId, marker, profileKey });
  } finally {
    if (previous === undefined) delete process.env.CHATGPT_BROWSER_TURN_STATE_DIR;
    else process.env.CHATGPT_BROWSER_TURN_STATE_DIR = previous;
    await rm(stateDir, { recursive: true, force: true });
  }
}

test('Issue #2592 completed terminal locator reopens only a probe-owned tab and projects its final raw own-marker error', async () => {
  const locator = 'https://chatgpt.com/c/test';
  await withIdentityBoundInspectObservation('sent_unharvested', locator, async ({ profile, cdp, invocationId, marker, profileKey }) => {
    const terminal: TerminalEnvelope = {
      schema: 'flow-manager-long-running-child-terminal/v1',
      run_identity: 'run-2592',
      attempt_identity: 'attempt-2592',
      completion_mode: 'browser-turn-result-v1',
      handoff_receipt_path: '/tmp/issue-2592-handoff.json',
      launcher_started_at: '2026-10-14T00:00:00Z',
      handoff_committed_at: '2026-10-14T00:00:01Z',
      terminal_at: '2026-10-14T00:00:02Z',
      lifecycle_outcome: 'incident',
      delivery: 'POSSIBLY_DELIVERED',
      observed_invocation_id: invocationId,
      recovery_available: true,
      conversation_locator: locator,
    };
    assert.equal(terminal.recovery_available, true);
    assert.equal(terminal.observed_invocation_id, invocationId);
    const fixture = productionRecoveryFixture({ marker, literal: 'Message delivery timed out. Please try again.' });
    const raw = await evaluateExpression(INSPECTION_EXPRESSION, fixture.nodes, false, locator, 'complete', fixture.productSurfaces);
    (raw as any).title = marker + ' PRIVATE TITLE';
    assert.equal(projectExecutionRecoveryInspect(raw, marker)?.cause, 'message_delivery_timed_out');
    let fakeNow = 0;
    const createdUrls: string[] = [];
    const closedIds: string[] = [];
    let evaluations = 0;
    const result = await runProbe({
      operation: 'inspect', cdp, conversationUrl: terminal.conversation_locator!, profile, invocationId,
    }, deps({
      listTargets: async () => [],
      createPage: async (_cdp, url) => {
        createdUrls.push(url);
        return {
          id: 'probe-owned-2592', type: 'page', url: 'about:blank', title: 'Loading',
          webSocketDebuggerUrl: 'ws://example/probe-owned-2592',
        };
      },
      now: () => fakeNow,
      sleep: async (delay) => { fakeNow += delay; },
      evaluate: async (target, expression) => {
        assert.equal(target.target_id, 'probe-owned-2592');
        assert.equal(expression, INSPECTION_EXPRESSION);
        evaluations += 1;
        return raw;
      },
      closePage: async (_cdp, id) => { closedIds.push(id); return 'closed'; },
    }));
    assert.deepEqual(createdUrls, [locator]);
    assert.deepEqual(closedIds, ['probe-owned-2592']);
    assert.equal(evaluations, 2); // Existing readiness's two matching observations; no extra DOM read.
    assert.equal(result.status, 'ok');
    assert.equal(result.acquisition, 'created');
    assert.equal(result.target_id, 'probe-owned-2592');
    assert.equal(result.owned_target_id, 'probe-owned-2592');
    assert.equal(result.cleanup, 'closed');
    assert.equal(result.identity_bound, true);
    assert.equal(result.observation_phase, 'sent_unharvested');
    assert.equal(result.execution_recovery_cause, 'message_delivery_timed_out');
    assert.equal((result.execution_recovery_inspect as any).owned_user_turn_key, 'conversation-turn-1');
    assert.equal((result.execution_recovery_inspect as any).candidate_assistant_turn_key, 'conversation-turn-2');
    assert.equal((result.snapshot as any).text_witnesses_redacted, true);
    assert.equal((result.snapshot as any).nodes, undefined);
    assert.equal(JSON.stringify(result).includes(marker), false);
    assert.equal(JSON.stringify(result).includes('PRIVATE TITLE'), false);
    assert.equal(JSON.stringify(result).includes('Message delivery timed out.'), false);
    assert.equal(result.diagnostic_only, true);
    assert.equal(result.workflow_authority, 'none');
    assert.equal(readStateLightTurnObservation(profileKey, invocationId).phase, 'sent_unharvested');
  });
});

test('Issue #2592 never acquires or reads on a null, absent, stale, or mismatched durable bound URL', async () => {
  const locator = 'https://chatgpt.com/c/test';
  await withIdentityBoundInspectObservation('sent_unharvested', null, async ({ profile, cdp, invocationId, profileKey }) => {
    assert.equal(readStateLightTurnObservation(profileKey, invocationId).conversation_url, null);
    const calls: string[] = [];
    await assert.rejects(runProbe({
      operation: 'inspect', cdp, profile, invocationId, conversationUrl: 'https://chatgpt.com/c/foreign',
    }, deps({
      listTargets: async () => { calls.push('list'); return []; },
      createPage: async () => { calls.push('create'); throw new Error('unexpected_create'); },
      evaluate: async () => { calls.push('evaluate'); throw new Error('unexpected_evaluate'); },
      closePage: async () => { calls.push('close'); return 'closed'; },
    })), (error: any) => error.status !== 'ok' && error.reason === 'conversation_identity_mismatch');
    assert.deepEqual(calls, []);
  });
  await withIdentityBoundInspectObservation('sent_unharvested', locator, async ({ profile, cdp, invocationId }) => {
    const calls: string[] = [];
    const noEffects = deps({
      listTargets: async () => { calls.push('list'); return []; },
      createPage: async () => { calls.push('create'); throw new Error('unexpected_create'); },
      evaluate: async () => { calls.push('evaluate'); throw new Error('unexpected_evaluate'); },
      closePage: async () => { calls.push('close'); return 'closed'; },
    });
    for (const override of [
      { profile, invocationId, conversationUrl: 'https://chatgpt.com/c/foreign' },
      { profile: profile + '-wrong', invocationId, conversationUrl: locator },
      { profile, invocationId: invocationId + '-stale', conversationUrl: locator },
    ]) {
      await assert.rejects(runProbe({ operation: 'inspect', cdp, ...override }, noEffects));
    }
    assert.deepEqual(calls, []);
    const ambiguousTargets: CdpTarget[] = ['foreign-one', 'foreign-two'].map((id) => ({
      id, type: 'page', url: locator, title: id, webSocketDebuggerUrl: 'ws://example/' + id,
    }));
    await assert.rejects(runProbe({
      operation: 'inspect', cdp, profile, invocationId, conversationUrl: locator,
    }, deps({
      listTargets: async () => ambiguousTargets,
      createPage: noEffects.createPage,
      evaluate: noEffects.evaluate,
      closePage: noEffects.closePage,
    })), (error: any) => error.status === 'ambiguous' && error.reason === 'target_url_ambiguous');
    await assert.rejects(runProbe({
      operation: 'inspect', cdp, profile, invocationId, targetId: 'absent-id',
    }, deps({ listTargets: async () => [], createPage: noEffects.createPage, closePage: noEffects.closePage })),
    (error: any) => error.status === 'not_found');
    assert.deepEqual(calls, []);
  });
});

test('Issue #2592 reused bound tab keeps foreign ownership and acquires no replacement', async () => {
  const locator = 'https://chatgpt.com/c/test';
  await withIdentityBoundInspectObservation('sent_unharvested', locator, async ({ profile, cdp, invocationId, marker }) => {
    const fixture = productionRecoveryFixture({ marker, literal: 'Message delivery timed out. Please try again.' });
    const raw = await evaluateExpression(INSPECTION_EXPRESSION, fixture.nodes, false, locator, 'complete', fixture.productSurfaces);
    let createCalls = 0;
    let closeCalls = 0;
    const result = await runProbe({
      operation: 'inspect', cdp, profile, invocationId, conversationUrl: locator, openIfMissing: true,
    }, deps({
      listTargets: async () => [{ id: 'foreign-open-tab', type: 'page', url: locator, title: 'Already open', webSocketDebuggerUrl: 'ws://example/foreign-open-tab' }],
      createPage: async () => { createCalls += 1; throw new Error('unexpected_create'); },
      closePage: async () => { closeCalls += 1; return 'closed'; },
      evaluate: async () => raw,
    }));
    assert.equal(result.acquisition, 'reused');
    assert.equal(result.target_id, 'foreign-open-tab');
    assert.equal(result.identity_bound, true);
    assert.equal(result.observation_phase, 'sent_unharvested');
    assert.equal(result.execution_recovery_cause, 'message_delivery_timed_out');
    assert.equal((result.snapshot as any).text_witnesses_redacted, true);
    assert.equal((result.snapshot as any).nodes, undefined);
    assert.equal(result.diagnostic_only, true);
    assert.equal(result.workflow_authority, 'none');
    assert.deepEqual({ createCalls, closeCalls }, { createCalls: 0, closeCalls: 0 });
    const foreignMarker = 'OPKTURNV1' + '61'.repeat(16);
    const foreign = productionRecoveryFixture({ marker: foreignMarker, literal: 'Message delivery timed out. Please try again.' });
    const foreignRaw = await evaluateExpression(INSPECTION_EXPRESSION, foreign.nodes, false, locator, 'complete', foreign.productSurfaces);
    let fakeNow = 0;
    const ownedClose: string[] = [];
    const rejectedForeign = await runProbe({
      operation: 'inspect', cdp, profile, invocationId, conversationUrl: locator,
    }, deps({
      listTargets: async () => [],
      createPage: async () => ({
        id: 'new-foreign-content', type: 'page', url: locator, title: 'Probe tab', webSocketDebuggerUrl: 'ws://example/new-foreign-content',
      }),
      now: () => fakeNow,
      sleep: async (delay) => { fakeNow += delay; },
      evaluate: async () => foreignRaw,
      closePage: async (_cdp, id) => { ownedClose.push(id); return 'closed'; },
    }));
    assert.equal(rejectedForeign.status, 'ok'); // Diagnostic snapshot, not a recovery-cause grant.
    assert.equal(rejectedForeign.execution_recovery_cause, null);
    assert.equal((rejectedForeign.execution_recovery_inspect as any).reason, 'no_owned_prompt');
    assert.deepEqual(ownedClose, ['new-foreign-content']);
    assert.equal(rejectedForeign.workflow_authority, 'none');
  });
});

test('Issue #2685 r03: frozen original never becomes an inspect close target after 20 minutes', async () => {
  const locator = 'https://chatgpt.com/c/test';
  await withIdentityBoundInspectObservation('sent_unharvested', locator, async ({ profile, cdp, invocationId }) => {
    const originalId = 'frozen-original-2685';
    const closeIds: string[] = [];
    const createdIds: string[] = [];
    const original: CdpTarget = {
      id: originalId, type: 'page', url: locator,
      title: 'Frozen original', webSocketDebuggerUrl: 'ws://example/frozen-original-2685',
    };
    await assert.rejects(runProbe({
      operation: 'inspect', cdp, profile, invocationId, targetId: originalId,
    }, deps({
      // The clock is deliberately past the 20-minute incident horizon. The
      // probe has no physical-close authority for an acquired existing ID.
      now: () => 1_210_000,
      listTargets: async () => [original, {
        id: 'healthy-foreign-2685', type: 'page', url: 'https://chatgpt.com/c/foreign',
        title: 'Healthy foreign', webSocketDebuggerUrl: 'ws://example/healthy-foreign',
      }],
      createPage: async () => { createdIds.push('unexpected'); throw new Error('unexpected_create'); },
      evaluate: async () => { throw new Error('renderer_still_frozen'); },
      closePage: async (_cdp, id) => { closeIds.push(id); return 'closed'; },
    })), (error: any) => error.status !== 'ok');
    assert.deepEqual(createdIds, []);
    assert.deepEqual(closeIds, []);
  });
});

test('Issue #2592 acquired bound inspect preserves read failure and failed owned cleanup statuses', async () => {
  await withIdentityBoundInspectObservation('sent_unharvested', 'https://chatgpt.com/c/test', async ({ profile, cdp, invocationId }) => {
    const args = { operation: 'inspect' as const, cdp, profile, invocationId, conversationUrl: 'https://chatgpt.com/c/test' };
    const createPage = async (): Promise<CdpTarget> => ({
      id: 'failure-owned-tab', type: 'page', url: args.conversationUrl, title: 'Created', webSocketDebuggerUrl: 'ws://example/failure-owned-tab',
    });
    const closeIds: string[] = [];
    await assert.rejects(runProbe(args, deps({
      listTargets: async () => [], createPage,
      evaluate: async () => { throw new Error('injected_read_failure'); },
      closePage: async (_cdp, id) => { closeIds.push(id); return 'closed'; },
    })), (error: any) => error.status === 'unavailable' && error.reason === 'target_read_unavailable'
      && error.details?.cleanup === 'closed');
    assert.deepEqual(closeIds, ['failure-owned-tab']);

    const fixture = productionRecoveryFixture({
      marker: 'OPKTURNV1' + '62'.repeat(16),
      literal: 'Message delivery timed out. Please try again.',
    });
    const raw = await evaluateExpression(INSPECTION_EXPRESSION, fixture.nodes, false, args.conversationUrl, 'complete', fixture.productSurfaces);
    let fakeNow = 0;
    await assert.rejects(runProbe(args, deps({
      listTargets: async () => [], createPage,
      now: () => fakeNow,
      sleep: async (delay) => { fakeNow += delay; },
      evaluate: async () => raw,
      closePage: async (_cdp, id) => { closeIds.push(id); throw new Error('injected_close_failure'); },
    })), (error: any) => error.status === 'cleanup_failed' && error.reason === 'cleanup_failed'
      && error.details?.cleanup === 'cleanup_failed' && error.details?.owned_target_id === 'failure-owned-tab');
    assert.deepEqual(closeIds, ['failure-owned-tab', 'failure-owned-tab']);
  });
});

test('identity-bound inspect ignores foreign historical markers and redacts prompt witnesses', async () => {
  await withIdentityBoundInspectObservation(
    'sent_unharvested',
    'https://chatgpt.com/c/test',
    async ({ profile, cdp, invocationId, marker }) => {
      const foreignMarker = `OPKTURNV1${'51'.repeat(16)}`;
      const timeoutText = 'Message delivery timed out. Please try again.';
      const fixture = productionRecoveryFixture({ marker, literal: timeoutText });
      const foreignText = `${foreignMarker}\n\nOLD TASK`;
      const foreignSection = new FakeNode(
        '',
        foreignText,
        foreignText,
        { 'data-testid': 'conversation-turn-0' },
        'SECTION',
      );
      foreignSection.appendChild(new FakeNode('user', foreignText, foreignText, { 'data-message-id': 'u-foreign' }));
      fixture.nodes.unshift(foreignSection);
      const raw = await evaluateExpression(
        INSPECTION_EXPRESSION,
        fixture.nodes,
        false,
        'https://chatgpt.com/c/test',
        'complete',
        fixture.productSurfaces,
      );
      const titleContent = `${marker}\n${foreignMarker}\nPRIVATE PROMPT WITNESS`;
      (raw as any).title = titleContent;

      assert.equal(projectExecutionRecoveryInspect(raw)?.reason, 'ambiguous_marker');
      assert.equal(projectExecutionRecoveryInspect(raw, marker)?.cause, 'message_delivery_timed_out');

      const result = await runProbe({
        operation: 'inspect',
        cdp,
        targetId: 'target-1',
        profile,
        invocationId,
      }, deps({ evaluate: async () => raw }));

      assert.equal(result.execution_recovery_cause, 'message_delivery_timed_out');
      assert.equal((result.execution_recovery_inspect as any)?.cause, 'message_delivery_timed_out');
      assert.equal(result.identity_bound, true);
      assert.equal(result.observation_phase, 'sent_unharvested');
      assert.equal(result.diagnostic_only, true);
      assert.equal(result.workflow_authority, 'none');
      assert.equal((result.snapshot as any).text_witnesses_redacted, true);
      assert.equal(JSON.stringify(result).includes(titleContent), false);
      assert.equal(JSON.stringify(result).includes('PRIVATE PROMPT WITNESS'), false);
      assert.equal(JSON.stringify(result).includes(marker), false);
      assert.equal(JSON.stringify(result).includes(foreignMarker), false);
    },
  );
});

test('identity-bound inspect applies durable phase eligibility before marker projection', async () => {
  const timeoutText = 'Message delivery timed out. Please try again.';
  for (const phase of ['prepared', 'not_sent', 'dispatching'] as const) {
    await withIdentityBoundInspectObservation(phase, null, async ({ profile, cdp, invocationId, marker }) => {
      const fixture = productionRecoveryFixture({ marker, literal: timeoutText });
      const raw = await evaluateExpression(
        INSPECTION_EXPRESSION,
        fixture.nodes,
        false,
        'https://chatgpt.com/c/test',
        'complete',
        fixture.productSurfaces,
      );
      const result = await runProbe({
        operation: 'inspect',
        cdp,
        targetId: 'target-1',
        profile,
        invocationId,
      }, deps({ evaluate: async () => raw }));

      assert.equal(result.observation_phase, phase);
      assert.equal(result.identity_bound, true);
      if (phase === 'dispatching') {
        assert.equal(result.execution_recovery_cause, 'message_delivery_timed_out');
        assert.equal((result.execution_recovery_inspect as any)?.cause, 'message_delivery_timed_out');
      } else {
        assert.equal(result.execution_recovery_cause, null);
        assert.equal(result.execution_recovery_inspect, null);
      }
      assert.equal(result.diagnostic_only, true);
      assert.equal(result.workflow_authority, 'none');
    });
  }
});

test('identity-bound inspect fails closed on stale identity, malformed record, and durable URL mismatch', async () => {
  await withIdentityBoundInspectObservation(
    'sent_unharvested',
    'https://chatgpt.com/c/test',
    async ({ profile, cdp, invocationId, marker, profileKey }) => {
      let listCalls = 0;
      const noFallbackDeps = deps({
        listTargets: async () => { listCalls += 1; return []; },
      });
      await assert.rejects(
        runProbe({
          operation: 'inspect',
          cdp,
          targetId: 'target-1',
          profile: `${profile}-wrong`,
          invocationId,
        }, noFallbackDeps),
        (error: any) => error.status === 'not_found' && error.reason === 'observation_not_found',
      );
      await assert.rejects(
        runProbe({
          operation: 'inspect',
          cdp,
          targetId: 'target-1',
          profile,
          invocationId: `${invocationId}-stale`,
        }, noFallbackDeps),
        (error: any) => error.status === 'not_found' && error.reason === 'observation_not_found',
      );
      assert.equal(listCalls, 0);

      const fixture = productionRecoveryFixture({
        marker,
        literal: 'Message delivery timed out. Please try again.',
      });
      const mismatchedRaw = await evaluateExpression(
        INSPECTION_EXPRESSION,
        fixture.nodes,
        false,
        'https://chatgpt.com/c/foreign',
        'complete',
        fixture.productSurfaces,
      );
      await assert.rejects(
        runProbe({
          operation: 'inspect',
          cdp,
          targetId: 'target-1',
          profile,
          invocationId,
        }, deps({ evaluate: async () => mismatchedRaw })),
        (error: any) => error.status === 'surface_unknown' && error.reason === 'conversation_identity_mismatch',
      );

      await writeFile(observationRecordPath(profileKey, invocationId), '{malformed\n', 'utf8');
      let malformedFallbackCalls = 0;
      await assert.rejects(
        runProbe({
          operation: 'inspect',
          cdp,
          targetId: 'target-1',
          profile,
          invocationId,
        }, deps({
          listTargets: async () => { malformedFallbackCalls += 1; return []; },
        })),
        (error: any) => error.status === 'not_found' && error.reason === 'observation_not_found',
      );
      assert.equal(malformedFallbackCalls, 0);
    },
  );
});

test('identity-bound inspect enforces expected-marker cardinality without substituting foreign markers', async () => {
  await withIdentityBoundInspectObservation('dispatching', null, async ({ profile, cdp, invocationId, marker }) => {
    const timeoutText = 'Message delivery timed out. Please try again.';
    const fixture = productionRecoveryFixture({ marker, literal: timeoutText });
    const assistantSection = fixture.nodes[1]!;

    const duplicateText = `${marker}\n\nTASK repeats ${marker}`;
    const duplicateOwned = new FakeNode(
      '',
      duplicateText,
      duplicateText,
      { 'data-testid': 'conversation-turn-1' },
      'SECTION',
    );
    duplicateOwned.appendChild(new FakeNode('user', duplicateText, duplicateText, { 'data-message-id': 'u-duplicate' }));
    const duplicateRaw = await evaluateExpression(
      INSPECTION_EXPRESSION,
      [duplicateOwned, assistantSection],
      false,
      'https://chatgpt.com/c/test',
      'complete',
      fixture.productSurfaces,
    );
    const duplicateResult = await runProbe({
      operation: 'inspect',
      cdp,
      targetId: 'target-1',
      profile,
      invocationId,
    }, deps({ evaluate: async () => duplicateRaw }));
    assert.equal(duplicateResult.execution_recovery_cause, null);
    assert.equal((duplicateResult.execution_recovery_inspect as any)?.reason, 'ambiguous_marker');

    const foreignMarker = `OPKTURNV1${'52'.repeat(16)}`;
    const foreignText = `${foreignMarker}\n\nFOREIGN`;
    const foreignOwned = new FakeNode(
      '',
      foreignText,
      foreignText,
      { 'data-testid': 'conversation-turn-1' },
      'SECTION',
    );
    foreignOwned.appendChild(new FakeNode('user', foreignText, foreignText, { 'data-message-id': 'u-foreign-only' }));
    const absentRaw = await evaluateExpression(
      INSPECTION_EXPRESSION,
      [foreignOwned, assistantSection],
      false,
      'https://chatgpt.com/c/test',
      'complete',
      fixture.productSurfaces,
    );
    const absentResult = await runProbe({
      operation: 'inspect',
      cdp,
      targetId: 'target-1',
      profile,
      invocationId,
    }, deps({ evaluate: async () => absentRaw }));
    assert.equal(absentResult.execution_recovery_cause, null);
    assert.equal((absentResult.execution_recovery_inspect as any)?.reason, 'no_owned_prompt');
  });
});

test('ordered 5m -> 27m active -> 44m timeout observations retain one invocation and zero duplicate sends', async () => {
  await withIdentityBoundInspectObservation(
    'sent_unharvested',
    'https://chatgpt.com/c/test',
    async ({ profile, cdp, invocationId, marker, profileKey }) => {
      const timeoutText = 'Message delivery timed out. Please try again.';
      const fixture = productionRecoveryFixture({ marker, literal: timeoutText });
      const activeRaw = await evaluateExpression(
        INSPECTION_EXPRESSION,
        fixture.nodes,
        true,
        'https://chatgpt.com/c/test',
        'complete',
        fixture.productSurfaces,
      );
      const timeoutRaw = await evaluateExpression(
        INSPECTION_EXPRESSION,
        fixture.nodes,
        false,
        'https://chatgpt.com/c/test',
        'complete',
        fixture.productSurfaces,
      );
      let observation = activeRaw;
      const probeArgs = {
        operation: 'inspect' as const,
        cdp,
        targetId: 'target-1',
        profile,
        invocationId,
      };
      const probeDeps = deps({ evaluate: async () => observation });

      const at27 = await runProbe(probeArgs, probeDeps);
      assert.equal(at27.execution_recovery_cause, null);
      assert.equal((at27.execution_recovery_inspect as any)?.reason, 'generation_active');

      observation = timeoutRaw;
      const at44 = await runProbe(probeArgs, probeDeps);
      assert.equal(at44.execution_recovery_cause, 'message_delivery_timed_out');

      const timeline = [
        { elapsed_ms: 300_000, event: 'observer_slice_expired', invocationId },
        { elapsed_ms: 1_620_000, event: 'identity_bound_generation_active', invocationId },
        { elapsed_ms: 2_640_000, event: 'identity_bound_timeout_observed', invocationId },
      ];
      assert.deepEqual(timeline.map((row) => row.invocationId), [invocationId, invocationId, invocationId]);
      const record = readStateLightTurnObservation(profileKey, invocationId);
      assert.equal(record.send_count, 1);
      assert.equal(record.phase, 'sent_unharvested');
      assert.equal(at27.diagnostic_only, true);
      assert.equal(at44.diagnostic_only, true);
      assert.equal(at27.workflow_authority, 'none');
      assert.equal(at44.workflow_authority, 'none');
    },
  );
});

test('missing message structure stays surface_unknown rather than fabricating zero counts', async () => {
  const raw = await evaluateExpression(INSPECTION_EXPRESSION, []);
  assert.equal(raw.status, 'surface_unknown');
  assert.equal(raw.reason, 'message_nodes_missing');
});

test('host rejects malformed successful inspection snapshots instead of fabricating defaults', async () => {
  await assert.rejects(
    runProbe(
      { operation: 'inspect', cdp: 'http://127.0.0.1:9222', targetId: 'target-1' },
      deps({ evaluate: async () => ({ status: 'ok', page_url: 'https://chatgpt.com/c/test', title: 'partial', nodes: [] }) }),
    ),
    (error: any) => error.status === 'surface_unknown' && error.reason === 'malformed_snapshot',
  );
});

test('host rejects over-broad or inconsistent inspection node evidence', async () => {
  const raw = await evaluateExpression(INSPECTION_EXPRESSION, [new FakeNode('assistant', 'Answer', 'Answer', { 'data-message-id': 'a-1' })]);
  raw.nodes[0].attributes['data-testid'] = 'x'.repeat(161);
  await assert.rejects(
    runProbe(
      { operation: 'inspect', cdp: 'http://127.0.0.1:9222', targetId: 'target-1' },
      deps({ evaluate: async () => raw }),
    ),
    (error: any) => error.status === 'surface_unknown' && error.reason === 'malformed_snapshot',
  );
});

test('host rejects cross-field inconsistent inspection summary evidence', async () => {
  const mutations: Array<(raw: any) => void> = [
    (raw) => { raw.nodes[0].innerText.byte_length = 0; },
    (raw) => { raw.nodes[0].innerText.sha256 = '0'.repeat(64); },
    (raw) => { raw.nodes[0].attributes['data-message-author-role'] = 'user'; },
    (raw) => { raw.nodes[0].attributes['data-message-id'] = 'other'; },
    (raw) => { raw.last_assistant_text_byte_length = 0; },
    (raw) => { raw.last_assistant_sha256 = '0'.repeat(64); },
  ];
  for (const mutate of mutations) {
    const raw = await evaluateExpression(
      INSPECTION_EXPRESSION,
      [new FakeNode('assistant', 'Answer', 'Answer', { 'data-message-id': 'a-1' })],
    );
    mutate(raw);
    await assert.rejects(
      runProbe(
        { operation: 'inspect', cdp: 'http://127.0.0.1:9222', targetId: 'target-1' },
        deps({ evaluate: async () => raw }),
      ),
      (error: any) => error.status === 'surface_unknown' && error.reason === 'malformed_snapshot',
    );
  }
});

test('host accepts ignored unsupported roles before, between, and after observed messages', async () => {
  const layouts = [
    {
      nodes: [
        new FakeNode('tool', 'Tool', 'Tool'),
        new FakeNode('user', 'Question', 'Question', { 'data-message-id': 'u-1' }),
        new FakeNode('assistant', 'Answer', 'Answer', { 'data-message-id': 'a-1' }),
      ],
      documentOrdinals: [1, 2],
    },
    {
      nodes: [
        new FakeNode('user', 'Question', 'Question', { 'data-message-id': 'u-1' }),
        new FakeNode('tool', 'Tool', 'Tool'),
        new FakeNode('assistant', 'Answer', 'Answer', { 'data-message-id': 'a-1' }),
      ],
      documentOrdinals: [0, 2],
    },
    {
      nodes: [
        new FakeNode('user', 'Question', 'Question', { 'data-message-id': 'u-1' }),
        new FakeNode('assistant', 'Answer', 'Answer', { 'data-message-id': 'a-1' }),
        new FakeNode('tool', 'Tool', 'Tool'),
      ],
      documentOrdinals: [0, 1],
    },
  ];

  for (const { nodes, documentOrdinals } of layouts) {
    const result = await runProbe(
      { operation: 'inspect', cdp: 'http://127.0.0.1:9222', targetId: 'target-1' },
      deps({ evaluate: async (_target, expression) => await evaluateExpression(expression, nodes) }),
    );
    assert.equal(result.status, 'ok');
    const snapshot = result.snapshot as any;
    assert.equal(snapshot.observed_user_nodes, 1);
    assert.equal(snapshot.observed_assistant_nodes, 1);
    assert.equal(snapshot.observed_message_nodes, 2);
    assert.deepEqual(Array.from(snapshot.nodes, (node: any) => node.document_ordinal), documentOrdinals);
  }
});

test('host accepts internally consistent long bounded summary evidence', async () => {
  const value = `${'😀'.repeat(170)}tail`;
  const result = await runProbe(
    { operation: 'inspect', cdp: 'http://127.0.0.1:9222', targetId: 'target-1' },
    deps({
      evaluate: async (_target, expression) => await evaluateExpression(
        expression,
        [new FakeNode('assistant', value, value, { 'data-message-id': 'a-1' })],
      ),
    }),
  );
  assert.equal(result.status, 'ok');
  const snapshot = result.snapshot as any;
  assert.equal(snapshot.nodes[0].innerText.code_point_length, 174);
  assert.equal(Array.from(snapshot.nodes[0].innerText.head).length, 160);
  assert.equal(Array.from(snapshot.nodes[0].innerText.tail).length, 160);
});

test('duplicate message IDs are not promoted to exact identities', async () => {
  const raw = await evaluateExpression(INSPECTION_EXPRESSION, [
    new FakeNode('assistant', 'one', 'one', { 'data-message-id': 'dup' }),
    new FakeNode('assistant', 'two', 'two', { 'data-message-id': 'dup' }),
  ]);
  assert.equal(raw.nodes[0].message_id, null);
  assert.equal(raw.nodes[0].message_id_unique, false);
  assert.equal(raw.nodes[1].message_id, null);
});

test('export revalidates exact representation bytes and refuses stale or under-specified witnesses', async () => {
  const nodes = [new FakeNode('assistant', 'Visible', 'hidden Visible', { 'data-message-id': 'a-1' })];
  const exact = await evaluateExpression(buildExportExpression({
    role: 'assistant',
    ordinal: 0,
    messageId: 'a-1',
    representation: 'textContent',
    expectedByteLength: Buffer.byteLength('hidden Visible'),
    expectedSha256: sha256('hidden Visible'),
  }), nodes);
  assert.equal(exact.status, 'ok');
  assert.equal(exact.text, 'hidden Visible');

  const stale = await evaluateExpression(buildExportExpression({
    role: 'assistant',
    ordinal: 0,
    messageId: 'a-1',
    representation: 'textContent',
    expectedByteLength: Buffer.byteLength('changed'),
    expectedSha256: sha256('changed'),
  }), nodes);
  assert.equal(stale.status, 'stale_node');
  assert.equal(stale.reason, 'representation_witness_mismatch');

  const missingId = await evaluateExpression(buildExportExpression({
    role: 'assistant',
    ordinal: 0,
    representation: 'innerText',
    expectedByteLength: Buffer.byteLength('Visible'),
    expectedSha256: sha256('Visible'),
  }), nodes);
  assert.equal(missingId.status, 'stale_node');
  assert.equal(missingId.reason, 'message_id_required');
});

test('host re-binds exported bytes and identity to the caller inspection witness before publication', async () => {
  const expected = 'hidden-prefix Visible answer';
  const different = 'self-consistent but different';
  let publishCalls = 0;
  await assert.rejects(
    runProbe({
      operation: 'export',
      cdp: 'http://127.0.0.1:9222',
      targetId: 'target-1',
      role: 'assistant',
      ordinal: 0,
      messageId: 'a-1',
      representation: 'textContent',
      expectedByteLength: Buffer.byteLength(expected),
      expectedSha256: sha256(expected),
      output: '/unused/output.txt',
    }, deps({
      evaluate: async () => ({
        status: 'ok',
        page_url: 'https://chatgpt.com/c/test',
        role: 'assistant',
        ordinal: 0,
        document_ordinal: 1,
        message_id: 'a-1',
        representation: 'textContent',
        byte_length: Buffer.byteLength(different),
        sha256: sha256(different),
        text: different,
      }),
      publish: async () => { publishCalls++; },
    })),
    (error: any) => error.status === 'stale_node' && error.reason === 'inspection_witness_mismatch',
  );
  assert.equal(publishCalls, 0);
});

test('successful export writes only one exact selected representation', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'probe-export-'));
  const destination = join(directory, 'node.txt');
  const value = 'hidden-prefix Visible answer';
  const result = await runProbe({
    operation: 'export',
    cdp: 'http://127.0.0.1:9222',
    targetId: 'target-1',
    role: 'assistant',
    ordinal: 0,
    messageId: 'a-1',
    representation: 'textContent',
    expectedByteLength: Buffer.byteLength(value),
    expectedSha256: sha256(value),
    output: destination,
  }, deps({ publish: publishExactBytes }));
  assert.equal(result.status, 'ok');
  assert.equal(await readFile(destination, 'utf8'), value);
  assert.equal(result.sha256, sha256(value));
  assert.equal(result.byte_length, Buffer.byteLength(value));
  if (process.platform !== 'win32') assert.equal((await stat(destination)).mode & 0o777, 0o600);
});

test('existing, symlinked, directory, and special output targets are refused without modification', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'probe-unsafe-'));
  const existing = join(directory, 'existing.txt');
  await writeFile(existing, 'original');
  await assert.rejects(publishExactBytes(existing, Buffer.from('replacement')), (error: any) => error.status === 'unsafe_output');
  assert.equal(await readFile(existing, 'utf8'), 'original');

  const targetFile = join(directory, 'target.txt');
  await writeFile(targetFile, 'target');
  const link = join(directory, 'link.txt');
  await symlink(targetFile, link);
  await assert.rejects(publishExactBytes(link, Buffer.from('replacement')), (error: any) => error.status === 'unsafe_output');
  assert.equal(await readFile(targetFile, 'utf8'), 'target');

  const outputDirectory = join(directory, 'output-dir');
  await mkdir(outputDirectory);
  await assert.rejects(publishExactBytes(outputDirectory, Buffer.from('replacement')), (error: any) => error.status === 'unsafe_output');

  if (process.platform === 'win32') return;
  const socketPath = join(directory, 'socket');
  const server = createServer();
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(socketPath, resolve);
  });
  try {
    await assert.rejects(
      publishExactBytes(socketPath, Buffer.from('replacement')),
      (error: any) => error.status === 'unsafe_output',
    );
  } finally {
    await new Promise<void>((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
  }
});

test('a post-create write failure removes the incomplete artifact', async () => {
  const calls: string[] = [];
  const fakeHandle = {
    stat: async () => ({ isFile: () => true }),
    write: async () => { throw new Error('injected_write_failure'); },
    sync: async () => {},
    close: async () => { calls.push('close'); },
  };
  const ops = {
    lstat: async (path: any) => {
      if (String(path).endsWith('/parent')) return { isDirectory: () => true };
      const error = new Error('missing') as NodeJS.ErrnoException;
      error.code = 'ENOENT';
      throw error;
    },
    open: async () => fakeHandle,
    unlink: async () => { calls.push('unlink'); },
  } as unknown as PublishOperations;
  await assert.rejects(
    publishExactBytes('/parent/output.txt', Buffer.from('bytes'), ops),
    (error: any) => error.status === 'export_failed',
  );
  assert.deepEqual(calls, ['close', 'unlink']);
});

test('the fixed passive browser expressions contain no mutation or arbitrary-evaluation surface', () => {
  for (const expression of [INSPECTION_EXPRESSION, LIVENESS_EXPRESSION, buildExportExpression({
    role: 'assistant', ordinal: 0, representation: 'innerText', expectedByteLength: 0, expectedSha256: '0'.repeat(64),
  })]) {
    for (const forbidden of ['.click(', '.focus(', '.scroll', '.remove(', '.append(', '.submit(', 'location.href =', 'window.open(', 'Runtime.evaluate']) {
      assert.equal(expression.includes(forbidden), false, forbidden);
    }
  }
});

test('summaries bound heads and tails by Unicode code points', () => {
  const value = `${'😀'.repeat(170)}middle${'x'.repeat(170)}`;
  const summary = summarizeText(value);
  assert.equal(Array.from(summary.head).length, 160);
  assert.equal(Array.from(summary.tail).length, 160);
  assert.equal(summary.sha256, sha256(value));
});

test('compatible target conversion never exposes websocket URLs in list-facing metadata by itself', () => {
  const converted = toCompatibleTargets([
    { id: 'one', type: 'page', url: 'https://chatgpt.com/c/one', title: 'One', webSocketDebuggerUrl: 'ws://secret' },
    { id: 'two', type: 'page', url: 'https://example.com', title: 'Other', webSocketDebuggerUrl: 'ws://other' },
  ]);
  assert.equal(converted.length, 1);
  assert.equal(converted[0]?.target_id, 'one');
});

test('inspect preserves exact aggregate counts while bounding node summaries', async () => {
  const nodes: FakeNode[] = [];
  for (let index = 0; index < MAX_TARGETS + 75; index++) {
    const role = index % 2 === 0 ? 'user' : 'assistant';
    nodes.push(new FakeNode(role, `${role}-${index}`, `${role}-${index}`, { 'data-message-id': `m-${index}` }));
  }
  const result = await runProbe(
    { operation: 'inspect', cdp: 'http://127.0.0.1:9222', targetId: 'target-1' },
    deps({ evaluate: async (_target, expression) => await evaluateExpression(expression, nodes) }),
  );
  assert.equal(result.status, 'ok');
  const snapshot = result.snapshot as any;
  assert.equal(snapshot.observed_message_nodes, nodes.length);
  assert.equal(snapshot.observed_user_nodes + snapshot.observed_assistant_nodes, nodes.length);
  assert.equal(snapshot.nodes.length, 100);
  assert.equal(snapshot.nodes_truncated, true);
  assert.equal(snapshot.nodes[0].document_ordinal, nodes.length - 100);
});

test('URL-bound inspection fails when the page navigates, while target-ID inspection remains bound to the exact target', async () => {
  const movedUrl = 'https://chatgpt.com/c/moved';
  const evaluate = async (_target: any, expression: string) => await evaluateExpression(expression, [
    new FakeNode('user', 'Question', 'Question'),
    new FakeNode('assistant', 'Answer', 'Answer'),
  ], false, movedUrl);

  await assert.rejects(
    runProbe({ operation: 'inspect', cdp: 'http://127.0.0.1:9222', conversationUrl: 'https://chatgpt.com/c/test' }, deps({ evaluate })),
    (error: any) => error.status === 'not_found' && error.reason === 'target_url_changed',
  );

  const result = await runProbe(
    { operation: 'inspect', cdp: 'http://127.0.0.1:9222', targetId: 'target-1' },
    deps({ evaluate }),
  );
  assert.equal(result.status, 'ok');
  assert.equal((result.snapshot as any).page_url, movedUrl);
});

test('legacy inspection preserves readable loading snapshots outside acquired readiness', async () => {
  const loadingNodes = [
    new FakeNode('user', 'Question', 'Question', { 'data-message-id': 'u-loading' }),
    new FakeNode('assistant', 'Answer', 'Answer', { 'data-message-id': 'a-loading' }),
  ];
  const evaluate = async (_target: any, expression: string) => await evaluateExpression(
    expression,
    loadingNodes,
    false,
    'https://chatgpt.com/c/test',
    'loading',
  );

  const byId = await runProbe(
    { operation: 'inspect', cdp: 'http://127.0.0.1:9222', targetId: 'target-1' },
    deps({ evaluate }),
  );
  assert.equal(byId.status, 'ok');
  assert.equal((byId.snapshot as any).ready_state, 'loading');

  const byUrl = await runProbe(
    { operation: 'inspect', cdp: 'http://127.0.0.1:9222', conversationUrl: 'https://chatgpt.com/c/test' },
    deps({ evaluate }),
  );
  assert.equal(byUrl.status, 'ok');
  assert.equal((byUrl.snapshot as any).ready_state, 'loading');
});

test('generation observation degrades to unknown when the fixed marker query cannot be interpreted', async () => {
  const document = {
    title: 'Fixture title',
    querySelectorAll: (selector: string) => {
      if (/stop-button/.test(selector)) throw new Error('changed surface');
      return [new FakeNode('assistant', 'Answer', 'Answer')];
    },
    querySelector : () => { throw new Error('changed surface'); },
  };
  const value = await runInNewContext(INSPECTION_EXPRESSION, {
    document,
    location: { href: 'https://chatgpt.com/c/test' },
    crypto: webcrypto,
    TextEncoder,
    TextDecoder,
    Uint8Array,
    Array,
    Map,
    Math,
    JSON,
    atob,
  });
  assert.equal(value.status, 'ok');
  assert.equal(value.generation_in_progress, 'unknown');
});

test('contract proof: owner isolation and deadline-isolated liveness', async () => {
  const requested = 'https://chat.openai.com/c/proof';
  const ownedId = 'created-proof';
  const closeCalls: string[] = [];
  let sample = 0;
  let fakeNow = 0;
  const createdTarget: CdpTarget = {
    id: ownedId,
    type: 'page',
    url: requested,
    title: 'Created proof',
    webSocketDebuggerUrl: `ws://example/${ownedId}`,
  };
  const acquired = await runProbe({
    operation: 'inspect',
    cdp: 'http://127.0.0.1:9222',
    conversationUrl: requested,
    openIfMissing: true,
  }, deps({
    listTargets: async () => [],
    createPage: async () => createdTarget,
    closePage: async (_cdp, targetId) => { closeCalls.push(targetId); return 'closed'; },
    now: () => fakeNow,
    sleep: async (delay) => { fakeNow += delay; },
    evaluate: async (_target, expression) => {
      assert.equal(expression, INSPECTION_EXPRESSION);
      sample += 1;
      return sample === 1
        ? await evaluateExpression(INSPECTION_EXPRESSION, [], false, requested)
        : await evaluateExpression(INSPECTION_EXPRESSION, [
          new FakeNode('user', 'Question', 'Question', { 'data-message-id': 'u-proof' }),
          new FakeNode('assistant', 'Answer', 'Answer', { 'data-message-id': 'a-proof' }),
        ], false, requested);
    },
  }));
  assert.equal(acquired.status, 'ok');
  assert.equal(acquired.acquisition, 'created');
  assert.equal(acquired.owned_target_id, ownedId);
  assert.equal(acquired.execution_recovery_cause, null);
  assert.deepEqual(closeCalls, [ownedId]);

  const reusedCloseCalls: string[] = [];
  const reused = await runProbe({
    operation: 'inspect',
    cdp: 'http://127.0.0.1:9222',
    conversationUrl: 'https://chatgpt.com/c/reused',
    openIfMissing: true,
  }, deps({
    listTargets: async () => [{
      id: 'reused', type: 'page', url: 'https://chatgpt.com/c/reused', title: 'Reused',
      webSocketDebuggerUrl: 'ws://example/reused',
    }],
    closePage: async (_cdp, targetId) => { reusedCloseCalls.push(targetId); return 'closed'; },
    evaluate: async (_target, expression) => await evaluateExpression(expression, [
      new FakeNode('user', 'Question', 'Question', { 'data-message-id': 'u-reused' }),
      new FakeNode('assistant', 'Answer', 'Answer', { 'data-message-id': 'a-reused' }),
    ], false, 'https://chatgpt.com/c/reused'),
  }));
  assert.equal(reused.acquisition, 'reused');
  assert.equal(reused.execution_recovery_cause, null);
  assert.deepEqual(reusedCloseCalls, []);

  const starts: string[] = [];
  const settled: string[] = [];
  const evaluateCalls: string[] = [];
  let mutations = 0;
  const ledger = {
    census: [] as string[],
    started: [] as string[],
    settled: [] as Array<{ target_id: string; liveness: 'responsive' | 'unresponsive' }>,
  };
  let pendingHungTarget: string | undefined;
  const livenessTargets: CdpTarget[] = Array.from({ length: LIVENESS_FAN_OUT }, (_, index) => ({
    id: `live-${index}`,
    type: 'page',
    url: `https://chatgpt.com/c/live-${index}`,
    title: `Live ${index}`,
    webSocketDebuggerUrl: `ws://example/live-${index}`,
  }));
  ledger.census = livenessTargets.map((target) => target.id!);
  const fakeTimers = new Set<{ cancelled: boolean }>();
  const liveness = await runProbe({ operation: 'liveness', cdp: 'http://127.0.0.1:9222' }, deps({
    listTargets: async () => livenessTargets,
    now: () => fakeNow,
    setTimeout: (callback, delay) => {
      const timer = { cancelled: false };
      fakeTimers.add(timer);
      if (delay === LIVENESS_TARGET_TIMEOUT_MS && pendingHungTarget) {
        const hungTarget = pendingHungTarget;
        pendingHungTarget = undefined;
        fakeNow += delay;
        queueMicrotask(() => {
          if (timer.cancelled) return;
          ledger.settled.push({ target_id: hungTarget, liveness: 'unresponsive' });
          callback();
        });
      }
      return timer as unknown as ReturnType<typeof setTimeout>;
    },
    clearTimeout: (handle) => {
      (handle as unknown as { cancelled: boolean }).cancelled = true;
    },
    evaluate: async (target, expression) => {
      assert.equal(expression, LIVENESS_EXPRESSION);
      starts.push(target.target_id);
      evaluateCalls.push(target.target_id);
      ledger.started.push(target.target_id);
      if (target.target_id === 'live-0') {
        pendingHungTarget = target.target_id;
        return await new Promise<never>(() => {});
      }
      settled.push(target.target_id);
      ledger.settled.push({ target_id: target.target_id, liveness: 'responsive' });
      return { status: 'ok', ready_state: 'complete' };
    },
    createPage: async () => { mutations += 1; return createdTarget; },
    closePage: async () => { mutations += 1; return 'closed'; },
  }));
  assert.equal(liveness.status, 'ok');
  assert.equal(CDP_REQUEST_TIMEOUT_MS + LIVENESS_TARGET_TIMEOUT_MS < LIVENESS_TOTAL_TIMEOUT_MS, true);
  assert.equal((liveness.targets as unknown[]).length, ledger.census.slice(0, LIVENESS_FAN_OUT).length);
  assert.deepEqual(starts, ledger.census.slice(0, LIVENESS_FAN_OUT));
  assert.deepEqual(liveness.unresponsive_target_ids, ledger.settled.filter((row) => row.liveness === 'unresponsive').map((row) => row.target_id));
  assert.equal((liveness.targets as any[]).every((row) => row.liveness !== 'not_started'), true);
  assert.equal(mutations, 0);
  assert.equal(settled.length, LIVENESS_FAN_OUT - 1);
  const observedRows = liveness.targets as Array<{ target_id: string; liveness: string }>;
  const ledgerSettledIds = ledger.settled.map((row) => row.target_id);
  assert.deepEqual([...ledgerSettledIds].sort(), [...observedRows.map((row) => row.target_id)].sort());
  assert.deepEqual(
    observedRows.map((row) => [row.target_id, row.liveness]).sort(),
    ledger.settled.map((row) => [row.target_id, row.liveness]).sort(),
  );
  assert.equal(liveness.observed_compatible_targets, ledger.census.length);
  assert.equal(evaluateCalls.length, ledger.started.length);
  const proof = {
    schema: 'browser-gpt-page-probe-contract-proof/v1',
    result: 'owner-isolation-and-liveness-deadline-isolation',
    created_target_id: ownedId,
    close_calls: closeCalls,
    reused_close_calls: reusedCloseCalls,
    admitted_target_ids: ledger.census.slice(0, LIVENESS_FAN_OUT),
    started_target_ids: ledger.started,
    settled_target_ids: ledgerSettledIds,
    admitted_target_count: ledger.census.slice(0, LIVENESS_FAN_OUT).length,
    settled_target_count: ledger.settled.length,
    unresponsive_target_ids: ledger.settled.filter((row) => row.liveness === 'unresponsive').map((row) => row.target_id),
    retry_count: 0,
    diagnostic_only: true,
    workflow_authority: 'none',
  };
  process.stdout.write(`${JSON.stringify(proof)}\n`);
});

test('identity-bound acquisition accepts a URL-form redirect with the same conversation ID', async () => {
  const requested = 'https://chat.openai.com/c/same-id';
  await withIdentityBoundInspectObservation('sent_unharvested', requested, async ({ profile, cdp, invocationId }) => {
    const closeCalls: string[] = [];
    const result = await runProbe({
      operation: 'inspect', cdp, profile, invocationId, conversationUrl: requested,
    }, deps({
      listTargets: async () => [],
      createPage: async () => ({
        id: 'owned-same-id', type: 'page', url: requested, title: 'Owned',
        webSocketDebuggerUrl: 'ws://example/owned-same-id',
      }),
      closePage: async (_cdp, targetId) => { closeCalls.push(targetId); return 'closed'; },
      evaluate: async (_target, expression) => evaluateExpression(expression, [
        new FakeNode('user', 'Question', 'Question', { 'data-message-id': 'u-same-id' }),
        new FakeNode('assistant', 'Answer', 'Answer', { 'data-message-id': 'a-same-id' }),
      ], false, 'https://chatgpt.com/g/g-p-demo/c/same-id/', 'complete'),
    }));
    assert.equal(result.status, 'ok');
    assert.equal(result.identity_bound, true);
    assert.equal(result.cleanup, 'closed');
    assert.deepEqual(closeCalls, ['owned-same-id']);
  });
});

test('identity-bound acquisition rejects a different conversation ID with observed URL detail', async () => {
  const requested = 'https://chatgpt.com/c/requested-id';
  await withIdentityBoundInspectObservation('sent_unharvested', requested, async ({ profile, cdp, invocationId }) => {
    const closeCalls: string[] = [];
    await assert.rejects(
      runProbe({ operation: 'inspect', cdp, profile, invocationId, conversationUrl: requested }, deps({
        listTargets: async () => [],
        createPage: async () => ({
          id: 'owned-different-id', type: 'page', url: requested, title: 'Owned',
          webSocketDebuggerUrl: 'ws://example/owned-different-id',
        }),
        closePage: async (_cdp, targetId) => { closeCalls.push(targetId); return 'closed'; },
        evaluate: async (_target, expression) => evaluateExpression(expression, [
          new FakeNode('user', 'Question', 'Question', { 'data-message-id': 'u-different-id' }),
        ], false, 'https://chatgpt.com/c/different-id'),
      })),
      (error: any) => error.status === 'surface_unknown'
        && error.reason === 'conversation_identity_mismatch'
        && error.details?.requested_page_url === requested
        && error.details?.observed_page_url === 'https://chatgpt.com/c/different-id'
        && error.details?.cleanup === 'closed',
    );
    assert.deepEqual(closeCalls, ['owned-different-id']);
  });
});

test('acquisition rejects malformed creation and exposes timeout and cleanup failures', async () => {
  const createdTarget: CdpTarget = {
    id: 'owned', type: 'page', url: 'https://chatgpt.com/c/fixture', title: 'Owned',
    webSocketDebuggerUrl: 'ws://example/owned',
  };
  let malformedCloseCalls = 0;
  await assert.rejects(
    runProbe({ operation: 'inspect', cdp: 'http://127.0.0.1:9222', conversationUrl: 'https://chatgpt.com/c/malformed', openIfMissing: true }, deps({
      listTargets: async () => [],
      createPage: async () => [createdTarget, createdTarget],
      closePage: async () => { malformedCloseCalls += 1; return 'closed'; },
    })),
    (error: any) => error.status === 'unavailable' && error.reason === 'create_result_ambiguous',
  );
  assert.equal(malformedCloseCalls, 0);

  let timedOutCreateCalls = 0;
  let timedOutCloseCalls = 0;
  let timedOutEvaluateCalls = 0;
  let creatingTimedOut = false;
  await assert.rejects(
    runProbe({ operation: 'inspect', cdp: 'http://127.0.0.1:9222', conversationUrl: 'https://chatgpt.com/c/timed-out', openIfMissing: true }, deps({
      listTargets: async () => [],
      createPage: async () => { creatingTimedOut = true; timedOutCreateCalls += 1; return await new Promise<never>(() => {}); },
      closePage: async () => { timedOutCloseCalls += 1; return 'closed'; },
      evaluate: async () => { timedOutEvaluateCalls += 1; return {}; },
      setTimeout: (callback, delay) => {
        if (creatingTimedOut && delay === CDP_REQUEST_TIMEOUT_MS) queueMicrotask(callback);
        return 0 as unknown as ReturnType<typeof setTimeout>;
      },
      clearTimeout: () => {},
    })),
    (error: any) => error.status === 'unavailable' && error.reason === 'page_create_timeout',
  );
  assert.deepEqual(
    { timedOutCreateCalls, timedOutCloseCalls, timedOutEvaluateCalls },
    { timedOutCreateCalls: 1, timedOutCloseCalls: 0, timedOutEvaluateCalls: 0 },
  );

  let samples = 0;
  await assert.rejects(
    runProbe({ operation: 'inspect', cdp: 'http://127.0.0.1:9222', conversationUrl: 'https://chatgpt.com/c/cleanup', openIfMissing: true }, deps({
      listTargets: async () => [],
      createPage: async () => ({ ...createdTarget, id: 'owned-cleanup', url: 'https://chatgpt.com/c/cleanup' }),
      closePage: async () => { throw new Error('refused'); },
      now: () => samples * 250,
      sleep: async () => { samples += 1; },
      evaluate: async (_target, expression) => evaluateExpression(expression, [
        new FakeNode('user', 'Question', 'Question', { 'data-message-id': 'u-cleanup' }),
      ], false, 'https://chatgpt.com/c/cleanup'),
    })),
    (error: any) => error.status === 'cleanup_failed' && error.details?.cleanup === 'cleanup_failed',
  );
});

test('acquired readiness accepts a slowly loading completed chat without extending its budget', async () => {
  const requested = 'https://chatgpt.com/c/interactive-complete';
  const createdTarget: CdpTarget = {
    id: 'owned-interactive-complete',
    type: 'page',
    url: 'about:blank',
    title: 'Loading',
    webSocketDebuggerUrl: 'ws://example/owned-interactive-complete',
  };
  const readyStates: Array<'loading' | 'interactive' | 'complete'> = [
    'loading', 'loading', 'interactive', 'complete',
  ];
  let evaluateCalls = 0;
  let elapsedMs = 0;
  const closeCalls: string[] = [];

  const result = await runProbe({
    operation: 'inspect',
    cdp: 'http://127.0.0.1:9222',
    conversationUrl: requested,
    openIfMissing: true,
  }, deps({
    listTargets: async () => [],
    createPage: async () => createdTarget,
    closePage: async (_cdp, targetId) => {
      closeCalls.push(targetId);
      return 'closed';
    },
    now: () => elapsedMs,
    sleep: async (delay) => { elapsedMs += delay; },
    evaluate: async (_target, expression) => {
      const readyState = readyStates[Math.min(evaluateCalls++, readyStates.length - 1)]!;
      return evaluateExpression(expression, [
        new FakeNode('user', 'Question', 'Question', { 'data-message-id': 'u-transition' }),
        new FakeNode('assistant', 'Answer', 'Answer', { 'data-message-id': 'a-transition' }),
      ], false, requested, readyState);
    },
  }));

  assert.equal(result.status, 'ok');
  assert.equal(evaluateCalls, 4);
  assert.equal(elapsedMs, 3 * ACQUISITION_READINESS_INTERVAL_MS);
  assert.equal((result.snapshot as any).ready_state, 'complete');
  assert.equal(result.execution_recovery_cause, null);
  assert.deepEqual(closeCalls, [createdTarget.id]);
});

test('created ownership survives transient URLs and rejects contradictory target IDs', async () => {
  const requested = 'https://chatgpt.com/c/transient';
  const closeCalls: string[] = [];
  const acquired = await runProbe({
    operation: 'inspect', cdp: 'http://127.0.0.1:9222', conversationUrl: requested, openIfMissing: true,
  }, deps({
    listTargets: async () => [],
    createPage: async () => ({
      id: 'created-transient', type: 'page', url: 'about:blank', title: 'Loading',
      webSocketDebuggerUrl: 'ws://example/created-transient',
    }),
    closePage: async (_cdp, targetId) => { closeCalls.push(targetId); return 'closed'; },
    evaluate: async (_target, expression) => evaluateExpression(expression, [
      new FakeNode('user', 'Question', 'Question', { 'data-message-id': 'u-transient' }),
      new FakeNode('assistant', 'Answer', 'Answer', { 'data-message-id': 'a-transient' }),
    ], false, requested),
  }));
  assert.equal(acquired.status, 'ok');
  assert.equal(acquired.execution_recovery_cause, null);
  assert.deepEqual(closeCalls, ['created-transient']);

  const contradictoryCloseCalls: string[] = [];
  await assert.rejects(
    runProbe({
      operation: 'inspect', cdp: 'http://127.0.0.1:9222', conversationUrl: 'https://chatgpt.com/c/contradictory', openIfMissing: true,
    }, deps({
      listTargets: async () => [{ id: 'foreign', type: 'page', url: 'about:blank', title: 'Foreign' }],
      createPage: async () => ({
        id: 'foreign', type: 'page', url: 'https://chatgpt.com/c/contradictory', title: 'Foreign',
        webSocketDebuggerUrl: 'ws://example/foreign',
      }),
      closePage: async (_cdp, targetId) => { contradictoryCloseCalls.push(targetId); return 'closed'; },
    })),
    (error: any) => error.status === 'unavailable' && error.reason === 'create_result_contradictory',
  );
  assert.deepEqual(contradictoryCloseCalls, []);
});

test('acquisition rejects collisions with pre-existing non-page target IDs without cleanup', async () => {
  const closeCalls: string[] = [];
  await assert.rejects(
    runProbe({
      operation: 'inspect',
      cdp: 'http://127.0.0.1:9222',
      conversationUrl: 'https://chatgpt.com/c/non-page-collision',
      openIfMissing: true,
    }, deps({
      listTargets: async () => [{
        id: 'foreign-worker',
        type: 'service_worker',
        url: 'https://chatgpt.com/c/non-page-collision',
      }],
      createPage: async () => ({
        id: 'foreign-worker',
        type: 'page',
        url: 'https://chatgpt.com/c/non-page-collision',
        title: 'Contradictory',
        webSocketDebuggerUrl: 'ws://example/foreign-worker',
      }),
      closePage: async (_cdp, targetId) => {
        closeCalls.push(targetId);
        return 'closed';
      },
    })),
    (error: any) => error.status === 'unavailable' && error.reason === 'create_result_contradictory',
  );
  assert.deepEqual(closeCalls, []);
});

test('acquisition reports already_gone after successful inspection and exact owner cleanup', async () => {
  const ownedId = 'owned-already-gone';
  const closeCalls: string[] = [];
  const result = await runProbe({
    operation: 'inspect',
    cdp: 'http://127.0.0.1:9222',
    conversationUrl: 'https://chatgpt.com/c/already-gone',
    openIfMissing: true,
  }, deps({
    listTargets: async () => [],
    createPage: async () => ({
      id: ownedId,
      type: 'page',
      url: 'about:blank',
      title: 'Loading',
      webSocketDebuggerUrl: `ws://example/${ownedId}`,
    }),
    closePage: async (_cdp, targetId) => {
      closeCalls.push(targetId);
      return 'already_gone';
    },
    evaluate: async (_target, expression) => await evaluateExpression(expression, [
      new FakeNode('user', 'Question', 'Question', { 'data-message-id': 'u-already-gone' }),
      new FakeNode('assistant', 'Answer', 'Answer', { 'data-message-id': 'a-already-gone' }),
    ], false, 'https://chatgpt.com/c/already-gone'),
  }));

  assert.equal(result.status, 'ok');
  assert.equal(result.cleanup, 'already_gone');
  assert.equal(result.owned_target_id, ownedId);
  assert.equal(result.execution_recovery_cause, null);
  assert.deepEqual(closeCalls, [ownedId]);
});

test('readiness rejects loading documents at the bounded deadline', async () => {
  let sample = 0;
  let createCalls = 0;
  let closeCalls: string[] = [];
  let evaluateCalls = 0;
  await assert.rejects(
    runProbe({
      operation: 'inspect', cdp: 'http://127.0.0.1:9222', conversationUrl: 'https://chatgpt.com/c/loading', openIfMissing: true,
    }, deps({
      listTargets: async () => [],
      createPage: async () => {
        createCalls += 1;
        return { id: 'loading', type: 'page', url: 'about:blank', title: 'Loading', webSocketDebuggerUrl: 'ws://example/loading' };
      },
      closePage: async (_cdp, targetId) => { closeCalls.push(targetId); return 'closed'; },
      now: () => sample * 250,
      sleep: async () => { sample += 1; },
      evaluate: async (_target, expression) => {
        evaluateCalls += 1;
        return evaluateExpression(expression, [
        new FakeNode('user', 'Question', 'Question'),
        new FakeNode('assistant', 'Answer', 'Answer'),
        ], false, 'https://chatgpt.com/c/loading', 'loading');
      },
    })),
    (error: any) => error.status === 'surface_unknown'
      && error.reason === 'readiness_timeout'
      && error.details?.last_rejection_reason === 'document_loading'
      && error.details?.ready_state === 'loading',
  );
  assert.equal(createCalls, 1);
  assert.deepEqual(closeCalls, ['loading']);
  assert.equal(evaluateCalls, Math.ceil(ACQUISITION_READINESS_TIMEOUT_MS / ACQUISITION_READINESS_INTERVAL_MS));
});

test('readiness timeout exposes the last sample rejection and ready state', async () => {
  let now = 0;
  const requested = 'https://chatgpt.com/c/diagnostic-timeout';
  await assert.rejects(
    runProbe({
      operation: 'inspect', cdp: 'http://127.0.0.1:9222', conversationUrl: requested, openIfMissing: true,
    }, deps({
      listTargets: async () => [],
      createPage: async () => ({
        id: 'diagnostic-timeout', type: 'page', url: 'about:blank', title: 'Timeout',
        webSocketDebuggerUrl: 'ws://example/diagnostic-timeout',
      }),
      closePage: async () => 'closed',
      now: () => now,
      sleep: async (delay) => { now += delay; },
      evaluate: async () => ({
        status: 'surface_unknown', reason: 'message_nodes_missing', page_url: requested, ready_state: 'interactive',
      }),
    })),
    (error: any) => error.status === 'surface_unknown'
      && error.reason === 'readiness_timeout'
      && error.details?.last_rejection_reason === 'message_nodes_missing'
      && error.details?.ready_state === 'interactive'
      && error.details?.cleanup === 'closed',
  );
});

test('production-shaped liveness evaluation timeout is unresponsive', async () => {
  const result = await runProbe({ operation: 'liveness', cdp: 'http://127.0.0.1:9222' }, deps({
    listTargets: async () => [{
      id: 'hung', type: 'page', url: 'https://chatgpt.com/c/hung', title: 'Hung',
      webSocketDebuggerUrl: 'ws://example/hung',
    }],
    evaluate: async () => { throw new Error('cdp_evaluate_timeout'); },
  }));
  assert.equal(result.status, 'ok');
  assert.deepEqual(result.unresponsive_target_ids, ['hung']);
  assert.equal((result.targets as any[])[0].reason, 'liveness_target_timeout');
});

test('liveness reports unavailable targets and truncation without mutation', async () => {
  let evaluateCalls = 0;
  let createCalls = 0;
  let closeCalls = 0;
  const census: CdpTarget[] = [
    { id: 'without-ws', type: 'page', url: 'https://chatgpt.com/c/without-ws', title: 'No WS' },
    ...Array.from({ length: MAX_TARGETS + 1 }, (_, index) => ({
      id: `with-ws-${index}`,
      type: 'page' as const,
      url: `https://chatgpt.com/c/with-ws-${index}`,
      title: `With WS ${index}`,
      webSocketDebuggerUrl: `ws://example/with-ws-${index}`,
    })),
  ];
  const result = await runProbe({ operation: 'liveness', cdp: 'http://127.0.0.1:9222' }, deps({
    listTargets: async () => census,
    createPage: async () => { createCalls += 1; throw new Error('must_not_create'); },
    closePage: async () => { closeCalls += 1; return 'closed'; },
    evaluate: async (_target, expression) => {
      evaluateCalls += 1;
      assert.equal(expression, LIVENESS_EXPRESSION);
      return { status: 'ok', ready_state: 'interactive' };
    },
  }));
  assert.equal(result.status, 'ok');
  assert.equal((result.targets as any[]).length, MAX_TARGETS);
  assert.deepEqual((result.targets as any[]).map((row) => row.liveness), [
    'unavailable', ...Array(MAX_TARGETS - 1).fill('responsive'),
  ]);
  assert.equal((result.targets as any[])[0].reason, 'target_websocket_unavailable');
  assert.equal(result.targets_truncated, true);
  assert.equal(result.observed_compatible_targets, MAX_TARGETS + 2);
  assert.equal(evaluateCalls, MAX_TARGETS - 1);
  assert.equal(createCalls, 0);
  assert.equal(closeCalls, 0);
});

async function withHarvestObservation<T>(
  phase: 'dispatching' | 'sent_unharvested' | 'sent_unbound',
  callback: (input: { profile: string; cdp: string; invocationId: string; marker: string; output: string }) => Promise<T>,
): Promise<T> {
  const previous = process.env.CHATGPT_BROWSER_TURN_STATE_DIR;
  const stateDir = await mkdtemp(join(tmpdir(), 'probe-harvest-state-'));
  process.env.CHATGPT_BROWSER_TURN_STATE_DIR = stateDir;
  const cdp = 'http://127.0.0.1:9222';
  const profile = join(stateDir, 'profile');
  const invocationId = '11111111-1111-4111-8111-111111111111';
  const marker = `OPKTURNV1${'33'.repeat(16)}`;
  const output = join(stateDir, 'harvest.txt');
  const profileKey = configuredProfileKey(profile, cdp);
  try {
    admitStateLightTurnObservation({ profileKey, invocationId, marker });
    transitionStateLightTurnObservation({
      profileKey,
      invocationId,
      phase: 'dispatching',
      reason: 'test_dispatch_boundary',
    });
    if (phase !== 'dispatching') {
      transitionStateLightTurnObservation({
        profileKey,
        invocationId,
        phase,
        reason: 'test_send',
        sendCount: 1,
        sendWitness: 'numeric_send_count',
        ...(phase === 'sent_unharvested' ? { conversationUrl: 'https://chatgpt.com/c/test' } : {}),
      });
    }
    return await callback({ profile, cdp, invocationId, marker, output });
  } finally {
    if (previous === undefined) delete process.env.CHATGPT_BROWSER_TURN_STATE_DIR;
    else process.env.CHATGPT_BROWSER_TURN_STATE_DIR = previous;
    await rm(stateDir, { recursive: true, force: true });
  }
}

test('harvest publishes a completed exact owned turn and remains workflow-authority none', async () => {
  await withHarvestObservation('sent_unharvested', async ({ profile, cdp, invocationId, marker, output }) => {
    let published = '';
    const result = await runProbe({ operation: 'harvest', cdp, profile, invocationId, output }, deps({
      listTargets: async () => [{
        id: 'harvest-completed', type: 'page', url: 'https://chatgpt.com/c/test', title: 'Completed',
        webSocketDebuggerUrl: 'ws://example/harvest-completed',
      }],
      evaluate: async (_target, expression) => {
        assert.equal(expression, HARVEST_EXPRESSION);
        return evaluateExpression(expression, [
          new FakeNode('user', `${marker}\n\nprompt`, `${marker}\n\nprompt`, { 'data-message-id': 'u-harvest' }),
          new FakeNode('assistant', 'FINAL', 'FINAL', { 'data-message-id': 'a-harvest' }),
        ], false, 'https://chatgpt.com/c/test');
      },
      publish: async (_destination, bytes) => { published = Buffer.from(bytes).toString('utf8'); },
    }));
    assert.equal(result.status, 'ok');
    assert.equal(result.diagnostic_only, false);
    assert.equal(result.workflow_authority, 'none');
    assert.equal(result.classifier, 'completed');
    assert.equal(result.harvested, true);
    assert.equal(published, 'FINAL');
    const record = readStateLightTurnObservation(configuredProfileKey(profile, cdp), invocationId);
    assert.equal(record.phase, 'harvested');
    assert.equal(record.primary?.sha256, sha256('FINAL'));
  });
});

async function harvestWithEndLinePrompt(
  assistantText: string,
  promptFor: (marker: string) => string,
): Promise<{ result: Awaited<ReturnType<typeof runProbe>>; published: string; phase: string; storedComplete: boolean | undefined }> {
  return withHarvestObservation('sent_unharvested', async ({ profile, cdp, invocationId, marker, output }) => {
    let published = '';
    const prompt = promptFor(marker);
    const result = await runProbe({ operation: 'harvest', cdp, profile, invocationId, output }, deps({
      listTargets: async () => [{
        id: 'harvest-end-line', type: 'page', url: 'https://chatgpt.com/c/test', title: 'End line',
        webSocketDebuggerUrl: 'ws://example/harvest-end-line',
      }],
      evaluate: async (_target, expression) => evaluateExpression(expression, [
        new FakeNode('user', prompt, prompt, { 'data-message-id': 'u-end-line' }),
        new FakeNode('assistant', assistantText, assistantText, { 'data-message-id': 'a-end-line' }),
      ], false, 'https://chatgpt.com/c/test'),
      publish: async (_destination, bytes) => { published = Buffer.from(bytes).toString('utf8'); },
    }));
    const record = readStateLightTurnObservation(configuredProfileKey(profile, cdp), invocationId);
    return { result, published, phase: record.phase, storedComplete: record.primary?.reply_complete };
  });
}

test('#2907 harvest: a reply ending with the end line is complete and published without it', async () => {
  const end = `OPKTURNEND${'33'.repeat(16)}`;
  const { result, published, phase, storedComplete } = await harvestWithEndLinePrompt(
    `line one\n\n${end}`, (marker) => wrapOwnedPromptPayload(marker, 'prompt'),
  );
  assert.equal(result.status, 'ok');
  assert.equal(result.harvested, true);
  assert.equal(result.reply_complete, true);
  assert.equal(result.reply_state, undefined);
  assert.equal(published, 'line one');
  assert.equal(phase, 'harvested');
  assert.equal(storedComplete, true);
});

test('#2907 harvest: a reply cut mid code block is reply_incomplete with one same-chat continuation step', async () => {
  const partial = '```python\ndef main():\n    retur';
  const { result, published, storedComplete } = await harvestWithEndLinePrompt(
    partial, (marker) => wrapOwnedPromptPayload(marker, 'prompt'),
  );
  // The cut classification is stored with the bytes, so a later reader never recovers it from the stripped file.
  assert.equal(storedComplete, false);
  assert.equal(result.status, 'ok');
  assert.equal(result.harvested, true);
  assert.equal(result.reply_complete, false);
  assert.equal(result.reply_state, 'reply_incomplete');
  assert.equal(result.delivery, 'delivered-incomplete');
  assert.match(String(result.next_action), /ONE continuation turn in the same chat/u);
  assert.doesNotMatch(String(result.next_action), /OPKTURNEND/u);
  assert.equal(published, partial);
});

test('#2907 harvest: an end line only quoted mid-reply is incomplete; quoted and repeated last is complete', async () => {
  const end = `OPKTURNEND${'33'.repeat(16)}`;
  const middle = await harvestWithEndLinePrompt(
    `say ${end} at the end\nmore`, (marker) => wrapOwnedPromptPayload(marker, 'prompt'),
  );
  assert.equal(middle.result.reply_state, 'reply_incomplete');
  const both = await harvestWithEndLinePrompt(
    `say ${end} at the end\n${end}`, (marker) => wrapOwnedPromptPayload(marker, 'prompt'),
  );
  assert.equal(both.result.reply_complete, true);
  assert.equal(both.published, `say ${end} at the end`);
});

test('#2907 harvest: a prompt sent before the end line existed is classified as before', async () => {
  const { result, published, storedComplete } = await harvestWithEndLinePrompt(
    'cut without any end line', (marker) => `${marker}\n\nold prompt`,
  );
  assert.equal(storedComplete, undefined);
  assert.equal(result.harvested, true);
  assert.equal(result.reply_state, undefined);
  assert.equal(result.reply_complete, undefined);
  assert.equal(result.delivery, undefined);
  assert.equal(published, 'cut without any end line');
});

test('harvest recovers a sent_unbound observation from exactly one owned marker candidate', async () => {
  await withHarvestObservation('sent_unbound', async ({ profile, cdp, invocationId, marker, output }) => {
    const conversationUrl = 'https://chatgpt.com/c/44444444-4444-4444-8444-444444444444';
    let published = '';
    const result = await runProbe({ operation: 'harvest', cdp, profile, invocationId, output }, deps({
      listTargets: async () => [{
        id: 'unbound-owned', type: 'page', url: conversationUrl, title: 'Owned unbound',
        webSocketDebuggerUrl: 'ws://example/unbound-owned',
      }],
      sleep: async () => {},
      evaluate: async (_target, expression) => {
        assert.equal(expression, HARVEST_EXPRESSION);
        return evaluateExpression(expression, [
          new FakeNode('user', `${marker}\n\nprompt`, `${marker}\n\nprompt`, { 'data-message-id': 'u-unbound-owned' }),
          new FakeNode('assistant', 'UNBOUND FINAL', 'UNBOUND FINAL', { 'data-message-id': 'a-unbound-owned' }),
        ], false, conversationUrl);
      },
      publish: async (_destination, bytes) => { published = Buffer.from(bytes).toString('utf8'); },
    }));

    assert.equal(result.status, 'ok');
    assert.equal(result.harvested, true);
    assert.equal(published, 'UNBOUND FINAL');
    const record = readStateLightTurnObservation(configuredProfileKey(profile, cdp), invocationId);
    assert.equal(record.phase, 'harvested');
    assert.equal(record.conversation_url, conversationUrl);
    assert.equal(record.send_count, 1);
    assert.equal(record.send_witness, 'numeric_send_count');
  });
});

test('harvest promotes dispatching by exact owned marker with one proven Send', async () => {
  await withHarvestObservation('dispatching', async ({ profile, cdp, invocationId, marker, output }) => {
    const conversationUrl = 'https://chatgpt.com/c/55555555-5555-4555-8555-555555555555';
    let published = '';
    const result = await runProbe({ operation: 'harvest', cdp, profile, invocationId, output }, deps({
      listTargets: async () => [{
        id: 'dispatch-owned', type: 'page', url: conversationUrl, title: 'Owned dispatch',
        webSocketDebuggerUrl: 'ws://example/dispatch-owned',
      }],
      sleep: async () => {},
      evaluate: async (_target, expression) => {
        assert.equal(expression, HARVEST_EXPRESSION);
        return evaluateExpression(expression, [
          new FakeNode('user', `${marker}\n\nprompt`, `${marker}\n\nprompt`, { 'data-message-id': 'u-dispatch-owned' }),
          new FakeNode('assistant', 'DISPATCH FINAL', 'DISPATCH FINAL', { 'data-message-id': 'a-dispatch-owned' }),
        ], false, conversationUrl);
      },
      publish: async (_destination, bytes) => { published = Buffer.from(bytes).toString('utf8'); },
    }));

    assert.equal(result.status, 'ok');
    assert.equal(result.harvested, true);
    assert.equal(published, 'DISPATCH FINAL');
    const record = readStateLightTurnObservation(configuredProfileKey(profile, cdp), invocationId);
    assert.equal(record.phase, 'harvested');
    assert.equal(record.conversation_url, conversationUrl);
    assert.equal(record.send_witness, 'owned_marker');
    // r06: a unique leading marker on the pinned Page is physical Send proof.
    assert.equal(record.send_count, 1);
  });
});

test('pinned /project Page harvests its own local-chatgpt successor before any UUID URL', async () => {
  await withHarvestObservation('sent_unbound', async ({ profile, cdp, invocationId, marker, output }) => {
    const projectRoot = 'https://chatgpt.com/g/g-p-1234567890abcdef0123456789abcdef-project';
    const localUrl = projectRoot + '/c/local-chatgpt:owned-turn';
    const targetId = 'pinned-original-local';
    bindStateLightOwnedTarget({
      profileKey: configuredProfileKey(profile, cdp), invocationId,
      targetId, created: true, cdp, initialRoute: projectRoot + '/project',
    });
    let published = '';
    const result = await runProbe({ operation: 'harvest', cdp, profile, invocationId, output }, deps({
      listTargets: async () => [{
        id: targetId, type: 'page', url: localUrl, title: 'Original pinned Page',
        webSocketDebuggerUrl: 'ws://example/pinned-original-local',
      }],
      sleep: async () => {},
      evaluate: async (target, expression) => {
        assert.equal(target.target_id, targetId);
        assert.equal(expression, HARVEST_EXPRESSION);
        return evaluateExpression(expression, [
          new FakeNode('user', `${marker}\n\nprompt`, `${marker}\n\nprompt`, { 'data-message-id': 'u-pinned-local' }),
          new FakeNode('assistant', 'LOCAL REPLY', 'LOCAL REPLY', { 'data-message-id': 'a-pinned-local' }),
        ], false, localUrl);
      },
      publish: async (_destination, bytes) => { published = Buffer.from(bytes).toString('utf8'); },
    }));
    assert.equal(result.status, 'ok');
    assert.equal(result.harvested, true);
    assert.equal(published, 'LOCAL REPLY');
    const record = readStateLightTurnObservation(configuredProfileKey(profile, cdp), invocationId);
    assert.equal(record.phase, 'harvested');
    assert.equal(record.conversation_url, null);
  });
});

test('pinned original refuses a marker copied onto a different project route', async () => {
  await withHarvestObservation('sent_unbound', async ({ profile, cdp, invocationId, marker, output }) => {
    const projectRoot = 'https://chatgpt.com/g/g-p-1234567890abcdef0123456789abcdef-project';
    const foreignUrl = 'https://chatgpt.com/g/g-p-fedcba0987654321fedcba0987654321-other/c/local-chatgpt:copied';
    bindStateLightOwnedTarget({
      profileKey: configuredProfileKey(profile, cdp), invocationId,
      targetId: 'pinned-foreign-route', created: true, cdp, initialRoute: projectRoot + '/project',
    });
    let publications = 0;
    await assert.rejects(
      runProbe({ operation: 'harvest', cdp, profile, invocationId, output }, deps({
        listTargets: async () => [{
          id: 'pinned-foreign-route', type: 'page', url: foreignUrl,
          webSocketDebuggerUrl: 'ws://example/pinned-foreign-route',
        }],
        evaluate: async (_target, expression) => evaluateExpression(expression, [
          new FakeNode('user', `${marker}\n\nprompt`, `${marker}\n\nprompt`),
          new FakeNode('assistant', 'FOREIGN', 'FOREIGN'),
        ], false, foreignUrl),
        publish: async () => { publications += 1; },
      })),
      (error: any) => error.status === 'surface_unknown' && error.reason === 'pinned_original_route_changed',
    );
    assert.equal(publications, 0);
  });
});

test('durably bound pinned target rejects a copied marker after same-project navigation', async () => {
  await withHarvestObservation('sent_unharvested', async ({ profile, cdp, invocationId, marker, output }) => {
    const projectRoot = 'https://chatgpt.com/g/g-p-1234567890abcdef0123456789abcdef-project';
    const navigatedUrl = projectRoot + '/c/local-chatgpt:unrelated';
    bindStateLightOwnedTarget({
      profileKey: configuredProfileKey(profile, cdp), invocationId,
      targetId: 'bound-pinned-id', created: true, cdp, initialRoute: projectRoot + '/project',
    });
    let publications = 0;
    await assert.rejects(
      runProbe({ operation: 'harvest', cdp, profile, invocationId, output }, deps({
        listTargets: async () => [{
          id: 'bound-pinned-id', type: 'page', url: navigatedUrl,
          webSocketDebuggerUrl: 'ws://example/bound-pinned-id',
        }],
        evaluate: async (_target, expression) => evaluateExpression(expression, [
          new FakeNode('user', `${marker}\n\nprompt`, `${marker}\n\nprompt`),
          new FakeNode('assistant', 'WRONG CONVERSATION', 'WRONG CONVERSATION'),
        ], false, navigatedUrl),
        publish: async () => { publications++; },
      })),
      (error: any) => error.status === 'surface_unknown' && error.reason === 'conversation_identity_mismatch',
    );
    assert.equal(publications, 0);
  });
});

test('a copied marker in a foreign sibling cannot override the bound conversation', async () => {
  await withHarvestObservation('sent_unharvested', async ({ profile, cdp, invocationId, marker, output }) => {
    let evaluations = 0;
    let publications = 0;
    const foreignUrl = 'https://chatgpt.com/c/foreign-sibling';
    await assert.rejects(
      runProbe({ operation: 'harvest', cdp, profile, invocationId, output }, deps({
        listTargets: async () => [{
          id: 'copied-marker-sibling', type: 'page', url: foreignUrl,
          webSocketDebuggerUrl: 'ws://example/copied-marker-sibling',
        }],
        evaluate: async (_target, expression) => {
          evaluations += 1;
          return evaluateExpression(expression, [
            new FakeNode('user', `${marker}\n\nprompt`, `${marker}\n\nprompt`),
            new FakeNode('assistant', 'IMPERSONATED', 'IMPERSONATED'),
          ], false, foreignUrl);
        },
        publish: async () => { publications += 1; },
      })),
      (error: any) => error.status === 'unavailable' && error.reason === 'page_create_unavailable',
    );
    assert.equal(evaluations, 0);
    assert.equal(publications, 0);
  });
});

test('sent_unbound harvest fails closed when the marker census finds zero candidates', async () => {
  await withHarvestObservation('sent_unbound', async ({ profile, cdp, invocationId, output }) => {
    await assert.rejects(
      runProbe({ operation: 'harvest', cdp, profile, invocationId, output }, deps({
        listTargets: async () => [],
      })),
      (error: any) => error.status === 'not_found' && error.reason === 'owned_turn_unbound_not_found',
    );
    assert.equal(
      readStateLightTurnObservation(configuredProfileKey(profile, cdp), invocationId).phase,
      'sent_unbound',
    );
  });
});

test('sent_unbound harvest fails closed when the exact marker appears on multiple candidates', async () => {
  await withHarvestObservation('sent_unbound', async ({ profile, cdp, invocationId, marker, output }) => {
    const firstUrl = 'https://chatgpt.com/c/unbound-first';
    const secondUrl = 'https://chatgpt.com/c/unbound-second';
    await assert.rejects(
      runProbe({ operation: 'harvest', cdp, profile, invocationId, output }, deps({
        listTargets: async () => [
          { id: 'unbound-first', type: 'page', url: firstUrl, title: 'First', webSocketDebuggerUrl: 'ws://example/unbound-first' },
          { id: 'unbound-second', type: 'page', url: secondUrl, title: 'Second', webSocketDebuggerUrl: 'ws://example/unbound-second' },
        ],
        evaluate: async (target, expression) => {
          assert.equal(expression, HARVEST_EXPRESSION);
          const pageUrl = target.target_id === 'unbound-first' ? firstUrl : secondUrl;
          return evaluateExpression(expression, [
            new FakeNode('user', `${marker}\n\nprompt`, `${marker}\n\nprompt`, { 'data-message-id': `u-${target.target_id}` }),
            new FakeNode('assistant', 'FINAL', 'FINAL', { 'data-message-id': `a-${target.target_id}` }),
          ], false, pageUrl);
        },
      })),
      (error: any) => error.status === 'ambiguous' && error.reason === 'owned_turn_marker_ambiguous',
    );
    assert.equal(
      readStateLightTurnObservation(configuredProfileKey(profile, cdp), invocationId).phase,
      'sent_unbound',
    );
  });
});

test('sent_unbound harvest skips unattachable and unreadable targets before settling one owned marker', async () => {
  await withHarvestObservation('sent_unbound', async ({ profile, cdp, invocationId, marker, output }) => {
    const ownedUrl = 'https://chatgpt.com/c/66666666-6666-4666-8666-666666666666';
    let evaluateCalls = 0;
    let published = '';
    const result = await runProbe({ operation: 'harvest', cdp, profile, invocationId, output }, deps({
      listTargets: async () => [
        { id: 'unbound-no-websocket', type: 'page', url: 'https://chatgpt.com/c/unbound-no-websocket', title: 'No websocket' },
        {
          id: 'unbound-unreadable',
          type: 'page',
          url: 'https://chatgpt.com/c/unbound-unreadable',
          title: 'Unreadable',
          webSocketDebuggerUrl: 'ws://example/unbound-unreadable',
        },
        {
          id: 'unbound-owned-sibling',
          type: 'page',
          url: ownedUrl,
          title: 'Owned sibling',
          webSocketDebuggerUrl: 'ws://example/unbound-owned-sibling',
        },
      ],
      evaluate: async (target, expression) => {
        evaluateCalls += 1;
        assert.equal(expression, HARVEST_EXPRESSION);
        if (target.target_id === 'unbound-unreadable') throw new Error('injected_unreadable_target');
        return evaluateExpression(expression, [
          new FakeNode('user', `${marker}\n\nprompt`, `${marker}\n\nprompt`, { 'data-message-id': 'u-unbound-owned-sibling' }),
          new FakeNode('assistant', 'UNBOUND SIBLING FINAL', 'UNBOUND SIBLING FINAL', { 'data-message-id': 'a-unbound-owned-sibling' }),
        ], false, ownedUrl);
      },
      publish: async (_destination, bytes) => { published = Buffer.from(bytes).toString('utf8'); },
    }));
    assert.equal(result.status, 'ok');
    assert.equal(result.harvested, true);
    assert.equal(published, 'UNBOUND SIBLING FINAL');
    assert.equal(evaluateCalls, 3);
    const record = readStateLightTurnObservation(configuredProfileKey(profile, cdp), invocationId);
    assert.equal(record.phase, 'harvested');
    assert.equal(record.conversation_url, ownedUrl);
    assert.equal(record.send_count, 1);
    assert.equal(record.send_witness, 'numeric_send_count');
  });
});

test('harvest rejects duplicate marker occurrences in one owned user carrier', async () => {
  await withHarvestObservation('sent_unharvested', async ({ profile, cdp, invocationId, marker, output }) => {
    let publishCalls = 0;
    await assert.rejects(
      runProbe({ operation: 'harvest', cdp, profile, invocationId, output }, deps({
        listTargets: async () => [{
          id: 'harvest-duplicate-marker', type: 'page', url: 'https://chatgpt.com/c/test', title: 'Duplicate marker',
          webSocketDebuggerUrl: 'ws://example/harvest-duplicate-marker',
        }],
        evaluate: async (_target, expression) => {
          assert.equal(expression, HARVEST_EXPRESSION);
          return evaluateExpression(expression, [
            new FakeNode('user', `${marker}\n\nprompt ${marker}`, `${marker}\n\nprompt ${marker}`, { 'data-message-id': 'u-duplicate-marker' }),
            new FakeNode('assistant', 'FINAL', 'FINAL', { 'data-message-id': 'a-duplicate-marker' }),
          ], false, 'https://chatgpt.com/c/test');
        },
        publish: async () => { publishCalls += 1; },
      })),
      (error: any) => error.status === 'ambiguous' && error.reason === 'owned_turn_marker_ambiguous',
    );
    assert.equal(publishCalls, 0);
    assert.equal(readStateLightTurnObservation(configuredProfileKey(profile, cdp), invocationId).phase, 'sent_unharvested');
  });
});

test('harvest rejects a bound target that navigates before the snapshot', async () => {
  await withHarvestObservation('sent_unharvested', async ({ profile, cdp, invocationId, marker, output }) => {
    let publishCalls = 0;
    await assert.rejects(
      runProbe({ operation: 'harvest', cdp, profile, invocationId, output }, deps({
        listTargets: async () => [{
          id: 'harvest-navigated', type: 'page', url: 'https://chatgpt.com/c/test', title: 'Bound before navigation',
          webSocketDebuggerUrl: 'ws://example/harvest-navigated',
        }],
        evaluate: async (_target, expression) => {
          assert.equal(expression, HARVEST_EXPRESSION);
          return evaluateExpression(expression, [
            new FakeNode('user', `${marker}\n\nprompt`, `${marker}\n\nprompt`, { 'data-message-id': 'u-navigated' }),
            new FakeNode('assistant', 'FOREIGN', 'FOREIGN', { 'data-message-id': 'a-navigated' }),
          ], false, 'https://chatgpt.com/c/foreign');
        },
        publish: async () => { publishCalls += 1; },
      })),
      (error: any) => error.status === 'surface_unknown' && error.reason === 'conversation_identity_mismatch',
    );
    assert.equal(publishCalls, 0);
    assert.equal(readStateLightTurnObservation(configuredProfileKey(profile, cdp), invocationId).phase, 'sent_unharvested');
  });
});

test('harvest safely retires its own created recovery target after a stable original reply', async () => {
  await withHarvestObservation('sent_unharvested', async ({ profile, cdp, invocationId, marker, output }) => {
    let fakeNow = 0;
    let evaluateCalls = 0;
    let createCalls = 0;
    let closeCalls = 0;
    let created = false;
    let retired = false;
    let published = '';
    const recoveryUrl = 'https://chatgpt.com/c/test';
    const target = {
      id: 'harvest-created', type: 'page', url: recoveryUrl,
      title: 'Recovery', webSocketDebuggerUrl: 'ws://example/harvest-created',
    };
    const result = await runProbe({ operation: 'harvest', cdp, profile, invocationId, output }, deps({
      listTargets: async () => [
        { id: 'foreign-remaining-page', type: 'page', url: 'about:blank' },
        ...(created && !retired ? [target] : []),
      ],
      createPage: async () => {
        createCalls += 1;
        created = true;
        return { ...target, url: 'about:blank' };
      },
      closePage: async (_cdp, targetId) => {
        assert.equal(targetId, target.id);
        closeCalls += 1;
        retired = true;
        return 'closed';
      },
      now: () => fakeNow,
      sleep: async (delay) => { fakeNow += delay; },
      evaluate: async (_target, expression) => {
        if (expression !== HARVEST_EXPRESSION) {
          assert.equal(_target.target_id, target.id);
          return {
            page_url: recoveryUrl, user_count: 1, user_texts: [`${marker}\n\nprompt`],
            stop: false, streaming: false, composer_text: '',
            fetch_failure: false,
          };
        }
        evaluateCalls += 1;
        if (evaluateCalls === 1) return evaluateExpression(expression, [], false, 'https://chatgpt.com/');
        return evaluateExpression(expression, [
          new FakeNode('user', `${marker}\n\nprompt`, `${marker}\n\nprompt`, { 'data-message-id': 'u-created' }),
          new FakeNode('assistant', 'FINAL', 'FINAL', { 'data-message-id': 'a-created' }),
        ], false, recoveryUrl);
      },
      publish: async (_destination, bytes) => { published = Buffer.from(bytes).toString('utf8'); },
    }));
    assert.equal(result.status, 'ok');
    assert.equal(result.harvested, true);
    assert.equal(result.cleanup_status, 'confirmed');
    assert.equal(result.cleanup_target_id, target.id);
    assert.equal(published, 'FINAL');
    assert.deepEqual({ createCalls, evaluateCalls, closeCalls }, { createCalls: 1, evaluateCalls: 4, closeCalls: 1 });
    assert.equal(retired, true);
  });
});

test('harvest retires an exact newly created empty about:blank after failed navigation', async () => {
  await withHarvestObservation('sent_unharvested', async ({ profile, cdp, invocationId, output }) => {
    const target = {
      id: 'created-blank-failure', type: 'page', url: 'about:blank',
      title: 'Navigation failed', webSocketDebuggerUrl: 'ws://example/created-blank-failure',
    };
    let created = false;
    let closed = false;
    let closeCalls = 0;
    await assert.rejects(
      runProbe({ operation: 'harvest', cdp, profile, invocationId, output }, deps({
        listTargets: async () => [
          { id: 'foreign-remaining-page', type: 'page', url: 'about:blank' },
          ...(created && !closed ? [target] : []),
        ],
        createPage: async () => {
          created = true;
          return target;
        },
        closePage: async (_cdp, id) => {
          assert.equal(id, target.id);
          closeCalls += 1;
          closed = true;
          return 'closed';
        },
        evaluate: async (_target, expression) => {
          if (expression === HARVEST_EXPRESSION) throw new Error('readiness_dom_failed');
          return {
            page_url: 'about:blank', user_count: 0, user_texts: [],
            stop: false, streaming: false, composer_text: null,
            empty_body: true, fetch_failure: false,
          };
        },
      })),
      (error: any) => error.status === 'unavailable' && error.reason === 'target_read_unavailable',
    );
    assert.equal(created, true);
    assert.equal(closeCalls, 1);
    assert.equal(closed, true);
  });
});

test('harvest retires its exact created no-editor error Page after failed readiness', async () => {
  await withHarvestObservation('sent_unharvested', async ({ profile, cdp, invocationId, output }) => {
    const recoveryUrl = 'https://chatgpt.com/c/test';
    const target = {
      id: 'created-no-editor-error', type: 'page', url: recoveryUrl,
      webSocketDebuggerUrl: 'ws://example/created-no-editor-error',
    };
    let created = false;
    let closed = false;
    await assert.rejects(
      runProbe({ operation: 'harvest', cdp, profile, invocationId, output }, deps({
        listTargets: async () => [
          { id: 'foreign-remaining-page', type: 'page', url: 'about:blank' },
          ...(created && !closed ? [target] : []),
        ],
        createPage: async () => {
          created = true;
          return { ...target, url: 'about:blank' };
        },
        closePage: async (_cdp, id) => {
          assert.equal(id, target.id);
          closed = true;
          return 'closed';
        },
        evaluate: async (_target, expression) => {
          if (expression === HARVEST_EXPRESSION) throw new Error('readiness_dom_failed');
          return {
            page_url: recoveryUrl, user_count: 0, user_texts: [],
            stop: false, streaming: false, composer_text: null,
            empty_body: false, fetch_failure: true,
          };
        },
      })),
      (error: any) => error.status === 'unavailable' && error.reason === 'target_read_unavailable',
    );
    assert.equal(created, true);
    assert.equal(closed, true);
  });
});

test('harvest leaves a newly created recovery target with active unproven Stop generation', async () => {
  await withHarvestObservation('sent_unharvested', async ({ profile, cdp, invocationId, marker, output }) => {
    const target = {
      id: 'created-stop-active', type: 'page', url: 'https://chatgpt.com/c/test',
      title: 'Stop active', webSocketDebuggerUrl: 'ws://example/created-stop-active',
    };
    let created = false;
    let closeCalls = 0;
    const result = await runProbe({ operation: 'harvest', cdp, profile, invocationId, output }, deps({
      listTargets: async () => created ? [target] : [],
      createPage: async () => {
        created = true;
        return { ...target, url: 'about:blank' };
      },
      closePage: async () => { closeCalls += 1; return 'closed'; },
      evaluate: async (_target, expression) => expression === HARVEST_EXPRESSION
        ? evaluateExpression(expression, [
          new FakeNode('user', `${marker}\n\nprompt`, `${marker}\n\nprompt`, { 'data-message-id': 'u-created-stop' }),
          new FakeNode('assistant', 'FINAL', 'FINAL', { 'data-message-id': 'a-created-stop' }),
        ], false, target.url)
        : { page_url: target.url, user_count: 1,
          user_texts: [`${marker}\n\nprompt`], stop: true,
          streaming: true, composer_text: '', fetch_failure: false },
      publish: async () => undefined,
    }));
    assert.equal(result.status, 'ok');
    assert.equal(result.harvested, true);
    assert.equal(result.cleanup_status, 'cleanup_unconfirmed');
    assert.equal(result.cleanup_target_id, target.id);
    assert.equal(closeCalls, 0);
  });
});

test.each(['foreign unsent draft', 'unreadable draft'] as const)(
  'harvest does not close a marker-owned recovery target with %s', async (draftKind) => {
    await withHarvestObservation('sent_unharvested', async ({ profile, cdp, invocationId, marker, output }) => {
      const target = {
        id: 'probe-foreign-draft', type: 'page', url: 'https://chatgpt.com/c/test',
        title: 'Shared original marker', webSocketDebuggerUrl: 'ws://example/probe-foreign-draft',
      };
      let created = false;
      let closeCalls = 0;
      const result = await runProbe({ operation: 'harvest', cdp, profile, invocationId, output }, deps({
        listTargets: async () => created ? [target] : [],
        createPage: async () => {
          created = true;
          return { ...target, url: 'about:blank' };
        },
        closePage: async () => { closeCalls += 1; return 'closed'; },
        evaluate: async (_target, expression) => expression === HARVEST_EXPRESSION
          ? evaluateExpression(expression, [
            new FakeNode('user', `${marker}\n\nprompt`, `${marker}\n\nprompt`,
              { 'data-message-id': 'u-foreign-draft' }),
            new FakeNode('assistant', 'ORIGINAL FINAL', 'ORIGINAL FINAL',
              { 'data-message-id': 'a-foreign-draft' }),
          ], false, target.url)
          : {
            page_url: target.url, user_count: 1, user_texts: [`${marker}\n\nprompt`],
            stop: false, streaming: false,
            composer_text: draftKind === 'foreign unsent draft' ? 'FOREIGN TYPED DRAFT' : null,
            fetch_failure: false,
          },
        publish: async () => undefined,
      }));
      assert.equal(result.status, 'ok');
      assert.equal(result.harvested, true);
      assert.equal(result.cleanup_status, 'cleanup_unconfirmed');
      assert.equal(result.cleanup_target_id, target.id);
      assert.equal(created, true);
      assert.equal(closeCalls, 0);
    });
  },
);

test.each(['https://chatgpt.com/c/foreign', 'https://example.invalid/c/foreign'])(
  'harvest refuses to close duplicate CDP ID with a %s route', async (duplicateUrl) => {
  await withHarvestObservation('sent_unharvested', async ({ profile, cdp, invocationId, marker, output }) => {
    const target = {
      id: 'ambiguous-current-cdp-id', type: 'page', url: 'https://chatgpt.com/c/test',
      title: 'Original', webSocketDebuggerUrl: 'ws://example/ambiguous-current-cdp-id',
    };
    let created = false;
    let closeCalls = 0;
    const result = await runProbe({ operation: 'harvest', cdp, profile, invocationId, output }, deps({
      listTargets: async () => created
        ? [target, { ...target, url: duplicateUrl, title: 'Duplicate target identity' }]
        : [],
      createPage: async () => {
        created = true;
        return { ...target, url: 'about:blank' };
      },
      closePage: async () => { closeCalls += 1; return 'closed'; },
      evaluate: async (_target, expression) => expression === HARVEST_EXPRESSION
        ? evaluateExpression(expression, [
          new FakeNode('user', `${marker}\n\nprompt`, `${marker}\n\nprompt`,
            { 'data-message-id': 'u-duplicate-cdp-id' }),
          new FakeNode('assistant', 'ORIGINAL FINAL', 'ORIGINAL FINAL',
            { 'data-message-id': 'a-duplicate-cdp-id' }),
        ], false, target.url)
        : {
          page_url: target.url, user_count: 1, user_texts: [`${marker}\n\nprompt`],
          stop: false, streaming: false, composer_text: '', fetch_failure: false,
        },
      publish: async () => undefined,
    }));
    assert.equal(result.status, 'ok');
    assert.equal(result.harvested, true);
    assert.equal(result.cleanup_status, 'cleanup_unconfirmed');
    assert.equal(result.cleanup_target_id, target.id);
    assert.equal(created, true);
    assert.equal(closeCalls, 0);
  });
},
);

test('harvest refuses to retire a Page from an ambiguous create result array', async () => {
  await withHarvestObservation('sent_unharvested', async ({ profile, cdp, invocationId, output }) => {
    const target = {
      id: 'new-array-result', type: 'page', url: 'https://chatgpt.com/c/test',
      title: 'Incomplete create', webSocketDebuggerUrl: 'ws://example/new-array-result',
    };
    let created = false;
    let retired = false;
    let closeCalls = 0;
    await assert.rejects(
      runProbe({ operation: 'harvest', cdp, profile, invocationId, output }, deps({
        listTargets: async () => created && !retired ? [target] : [],
        createPage: async () => {
          created = true;
          return [{ ...target, url: 'about:blank' }];
        },
        closePage: async (_cdp, id) => {
          assert.equal(id, target.id);
          closeCalls += 1;
          retired = true;
          return 'closed';
        },
        evaluate: async (_target, expression) => {
          assert.notEqual(expression, HARVEST_EXPRESSION);
          return {
            page_url: target.url, user_count: 0, user_texts: [], stop: false,
            streaming: false, composer_text: '', fetch_failure: true,
          };
        },
      })),
      (error: any) => error.status === 'unavailable' && error.reason === 'create_result_ambiguous',
    );
    assert.equal(created, true);
    // An array result supplies no positive single-target creation identity.
    // A later target census cannot grant destructive ownership retroactively.
    assert.equal(closeCalls, 0);
    assert.equal(retired, false);
  });
});

test('harvest keeps a bounded sibling census and never allocates a replacement on timeout', async () => {
  await withHarvestObservation('sent_unbound', async ({ profile, cdp, invocationId, output }) => {
    let now = 0;
    let reads = 0;
    let creates = 0;
    await assert.rejects(
      runProbe({ operation: 'harvest', cdp, profile, invocationId, output }, deps({
        listTargets: async () => ['sibling-a', 'sibling-b', 'sibling-c'].map((id) => ({
          id, type: 'page', url: 'https://chatgpt.com/c/' + id,
          title: id, webSocketDebuggerUrl: 'ws://example/' + id,
        })),
        now: () => now,
        evaluate: async () => {
          reads += 1;
          now += 6_000;
          throw new Error('injected_census_unreadable');
        },
        createPage: async () => {
          creates += 1;
          throw new Error('must_not_allocate_after_census_deadline');
        },
      })),
      (error: any) => error.status === 'surface_unknown'
        && error.reason === 'harvest_sibling_census_timeout',
    );
    assert.equal(reads, 3);
    assert.equal(creates, 0);
  });
});

test('harvest atomic publication leaves no canonical partial and retries the same binding', async () => {
  await withHarvestObservation('sent_unharvested', async ({ profile, cdp, invocationId, marker, output }) => {
    const common = {
      listTargets: async () => [{
        id: 'harvest-atomic', type: 'page', url: 'https://chatgpt.com/c/test', title: 'Atomic',
        webSocketDebuggerUrl: 'ws://example/harvest-atomic',
      }],
      evaluate: async (_target: any, expression: string) => {
        assert.equal(expression, HARVEST_EXPRESSION);
        return evaluateExpression(expression, [
          new FakeNode('user', `${marker}\n\nprompt`, `${marker}\n\nprompt`, { 'data-message-id': 'u-atomic' }),
          new FakeNode('assistant', 'FINAL', 'FINAL', { 'data-message-id': 'a-atomic' }),
        ], false, 'https://chatgpt.com/c/test');
      },
      publish: async () => { throw new Error('legacy_publish_must_not_run'); },
    } satisfies Partial<ProbeDependencies>;

    await assert.rejects(
      runProbe({ operation: 'harvest', cdp, profile, invocationId, output }, deps({
        ...common,
        publishPrimary: (destination, ownerInvocationId, reply) => publishStateLightReply(
          destination,
          ownerInvocationId,
          reply,
          { beforeFinalLink: () => { throw new Error('injected_before_final_link'); } },
        ),
      })),
      (error: any) => error.status === 'export_failed',
    );
    await assert.rejects(readFile(output, 'utf8'), (error: any) => error.code === 'ENOENT');
    assert.equal(
      readStateLightTurnObservation(configuredProfileKey(profile, cdp), invocationId).phase,
      'sent_unharvested',
    );

    const retry = await runProbe({ operation: 'harvest', cdp, profile, invocationId, output }, deps({
      ...common,
      publishPrimary: (destination, ownerInvocationId, reply) => publishStateLightReply(
        destination,
        ownerInvocationId,
        reply,
      ),
    }));
    assert.equal(retry.status, 'ok');
    assert.equal(retry.harvested, true);
    assert.equal(await readFile(output, 'utf8'), 'FINAL');
    assert.equal(
      readStateLightTurnObservation(configuredProfileKey(profile, cdp), invocationId).phase,
      'harvested',
    );
  });
});

test('harvest treats long-running as nonterminal and publishes nothing', async () => {
  await withHarvestObservation('sent_unharvested', async ({ profile, cdp, invocationId, marker, output }) => {
    let publishCalls = 0;
    const result = await runProbe({ operation: 'harvest', cdp, profile, invocationId, output }, deps({
      listTargets: async () => [{
        id: 'harvest-running', type: 'page', url: 'https://chatgpt.com/c/test', title: 'Running',
        webSocketDebuggerUrl: 'ws://example/harvest-running',
      }],
      evaluate: async (_target, expression) => evaluateExpression(expression, [
        new FakeNode('user', `${marker}\n\nprompt`, `${marker}\n\nprompt`, { 'data-message-id': 'u-running' }),
        new FakeNode('assistant', 'partial', 'partial', { 'data-message-id': 'a-running' }),
      ], true, 'https://chatgpt.com/c/test'),
      publish: async () => { publishCalls += 1; },
    }));
    assert.equal(result.status, 'ok');
    assert.equal(result.diagnostic_only, false);
    assert.equal(result.workflow_authority, 'none');
    assert.equal(result.classifier, 'long_running');
    assert.equal(result.harvested, false);
    assert.equal(publishCalls, 0);
    assert.equal(readStateLightTurnObservation(configuredProfileKey(profile, cdp), invocationId).phase, 'sent_unharvested');
  });
});

test('harvest classifies a dead exact owned turn without publication', async () => {
  await withHarvestObservation('sent_unharvested', async ({ profile, cdp, invocationId, marker, output }) => {
    let publishCalls = 0;
    await assert.rejects(
      runProbe({ operation: 'harvest', cdp, profile, invocationId, output }, deps({
        listTargets: async () => [{
          id: 'harvest-dead', type: 'page', url: 'https://chatgpt.com/c/test', title: 'Dead',
          webSocketDebuggerUrl: 'ws://example/harvest-dead',
        }],
        evaluate: async (_target, expression) => evaluateExpression(expression, [
          new FakeNode('user', `${marker}\n\nprompt`, `${marker}\n\nprompt`, { 'data-message-id': 'u-dead' }),
        ], false, 'https://chatgpt.com/c/test'),
        publish: async () => { publishCalls += 1; },
      })),
      (error: any) => error.status === 'not_found' && error.reason === 'owned_turn_dead',
    );
    assert.equal(publishCalls, 0);
    assert.equal(readStateLightTurnObservation(configuredProfileKey(profile, cdp), invocationId).phase, 'sent_unharvested');
  });
});

test('the canonical npm entrypoint emits exactly one JSON result line', async () => {
  const repoRoot = fileURLToPath(new URL('../', import.meta.url));
  const result = await runProcess({
    command: process.platform === 'win32' ? 'npm.cmd' : 'npm',
    args: ['run', '--silent', 'browser-gpt-page-probe', '--', 'bogus'],
    cwd: repoRoot,
    inheritParentEnv: true,
    timeoutMs: 30_000,
    allowEmptyStdout: true,
  });
  assert.equal(result.exitCode, 9, result.stderr);
  const lines = result.stdout.trimEnd().split(/\r?\n/u);
  assert.equal(lines.length, 1, result.stdout);
  assert.equal(JSON.parse(lines[0]!).status, 'input_invalid');
});

test('the probe keeps browser-control and polling authority closed while harvest is the explicit state-write exception', async () => {
  const source = await readFile(new URL('./browser-gpt-page-probe.ts', import.meta.url), 'utf8');
  for (const forbidden of [
    '.click(', '.focus(', '.scroll(', '.goto(', '.reload(', '.close({', 'newPage(',
    'browser-turn-recurrence', 'setInterval(', 'while (true)',
    'Runtime.callFunctionOn', 'Page.navigate', 'Input.dispatch', 'Target.closeTarget',
  ]) {
    assert.equal(source.includes(forbidden), false, forbidden);
  }
  assert.equal(source.includes("diagnostic_only: operation !== 'harvest'"), true);
  assert.equal(source.includes("workflow_authority: 'none'"), true);
});

test('state-light public output preserves invocation scope without durable locator (#2641 AC7)', async () => {
  const { runStateLightTurn } = await import('./chatgpt-browser-turn/state-light-turn.ts');
  const durableUrl = 'https://chatgpt.com/g/g-p-11111111111111111111111111111111-test/c/11111111-1111-4111-8111-111111111111';
  const localUrl = 'https://chatgpt.com/g/g-p-11111111111111111111111111111111-test/c/local-chatgpt%3A11111111-1111-4111-8111-111111111111';

  for (const cause of [
    'message_delivery_timed_out',
    'product_network_error',
    'stream_recovery_polling_timed_out',
    'product_error_banner',
  ] as const) {
    for (const [kind, conversationId, expectedScope] of [
      ['unbound', undefined, 'invocation'],
      ['local-only', localUrl, 'invocation'],
      ['durable', durableUrl, 'conversation'],
    ] as const) {
      const writes: string[] = [];
      const originalWrite = process.stdout.write;
      process.stdout.write = ((chunk: string | Uint8Array) => {
        writes.push(typeof chunk === 'string' ? chunk : Buffer.from(chunk).toString('utf8'));
        return true;
      }) as typeof process.stdout.write;
      try {
        const exitCode = await runStateLightTurn(['--profile', 'fixture'], {
          runTurn: async () => ({
            result: {
              schema: 'turn-result/v1',
              state: 'recovery_required',
              scope: 'invocation',
              cause,
              invocation_id: '19371937-1937-4937-8937-193719371937',
              configured_profile_key: 'profile-1937-fixture',
              send_count: 1,
              poll_count: 0,
              goto_count: 0,
              new_chat_click_count: 0,
              navigation_count: 0,
              incidents: [],
              ...(conversationId ? { conversation_id: conversationId } : {}),
            },
          }),
        });
        assert.notEqual(exitCode, 0);
        const emitted = writes
          .flatMap((chunk) => chunk.split(/\r?\n/u))
          .map((line) => line.trim())
          .filter(Boolean)
          .map((line) => JSON.parse(line))
          .find((row) => row.schema === 'turn-result/v1');
        assert.deepEqual(
          { state: emitted?.state, scope: emitted?.scope, cause: emitted?.cause },
          { state: 'recovery_required', scope: expectedScope, cause },
          kind,
        );
        if (!conversationId) assert.equal(emitted?.conversation_id, undefined);
        if (kind === 'durable') assert.equal(emitted?.conversation_id, durableUrl);
      } finally {
        process.stdout.write = originalWrite;
      }
    }
  }
});

test('Issue #2489 quota and generic status are nonterminal diagnostics with any composer state', () => {
  const none = { wall_kind: 'none', matched_text: 'none', matched_selector: 'none' };
  for (const composer of [true, false]) {
    const retryText = 'Something went wrong. Please try again later.';
    assert.deepEqual(classifyProductWall({
      text: retryText, composer,
    }), { wall_kind: 'none', matched_text: retryText, matched_selector: 'none' });
    assert.deepEqual(classifyProductWall({
      text: 'You have 20% usage remaining', composer,
    }), none);
    assert.deepEqual(classifyProductWall({
      text: "You've reached your usage limit", composer,
    }), {
      wall_kind: 'quota',
      matched_text: "You've reached your usage limit",
      matched_selector: 'none',
    });
  }
});
