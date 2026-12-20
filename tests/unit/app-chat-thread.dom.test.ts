// The Chat page's messages (docs/plans/chat.md, Part 3, mock chat-v1.html): createThread draws the log of one chat from
// its props: the greeting of an empty chat, the quiet note above a long one, a bubble for each message with its search
// and read cards before it and its sources row inside it (all three made by the kit the page is given), the reply being
// written with its cursor and its running search, the prompts waiting to be sent, and the starting step last. A re-read of
// the messages gives new objects of the same data: the card a person opened, the sources row and a link that has the
// focus stay, a running reply that gains a card keeps the cards that stood, and the reply being written keeps its element
// and every block that is finished, with its cursor at the end of its last line. Each bubble is a group named "You" or
// "Chat", and the log is busy for a frame when a chat is swapped. A reply that is being written draws no link, only the
// words of each, and the saved reply draws them; the swap from one to the other moves nothing else. A reply is read as a safe subset of markdown into
// elements (markdown.ts, tested in app-chat-markdown.dom.test.ts); the person's own words are drawn as written. What is
// drawn is held to the mock's class names. On the apps' strict fake DOM (tests/fixtures/apps/app-dom.ts); the fake's
// scroll numbers are the test's own, so that the log follows its end is a browser case, not one of these.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { el } from '../../modules/app_chat/src/dom.js';
import { icon } from '../../modules/app_chat/src/icons.js';
import {
  readMessage,
  type LiveReply,
  type Message,
  type Read,
  type Search,
  type Source,
  type ThreadKit,
  type ThreadProps,
  type Waiting,
} from '../../modules/app_chat/src/shapes.js';
import { createThread } from '../../modules/app_chat/src/thread.js';
import type { LaunchStep } from '../../src/app-kit/contract.js';
import { CITATION_FORMS, LINK_FORMS } from '../fixtures/chat/link-forms.js';
import { FakeElement, FakeText } from '../helpers/fake-dom.js';
import { asFake, strictWindow, type AppElement } from '../fixtures/apps/app-dom.js';

const wire = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', 'fixtures', 'chat', 'wire.json'), 'utf8'),
) as Record<string, unknown>;

const message = (key: string): Message => {
  const read = readMessage(wire[key]);
  if (read === undefined) throw new Error(`wire.json has no message under ${key}`);
  return read;
};

const AT = '2026-12-16T10:00:00.000Z';
const GREETING =
  'Hi \u{2014} I\u{2019}m Chat. I can talk things through, search the web and read pages, and I show you which sources I used. What would you like to know?';
const OLDER = 'Earlier messages in this chat are no longer sent to the model. They stay saved here.';

const say = (role: Message['role'], text: string, fields: Partial<Message> = {}): Message => ({
  id: `m-${role}-${text.slice(0, 8)}`,
  seq: 1,
  role,
  parts: [{ kind: 'text', text }],
  state: 'done',
  at: AT,
  sources: [],
  searches: [],
  reads: [],
  ...fields,
});

const source = (n: number, url: string, title = `Title ${String(n)}`): Source => ({ n, title, url, excerpt: '' });

interface Calls {
  readonly search: { readonly search: Search; readonly running: boolean | undefined }[];
  readonly read: { readonly read: Read; readonly running: boolean | undefined }[];
  readonly reading: number[];
  readonly sources: Source[][];
  readonly starting: (LaunchStep | undefined)[];
}

/**
 * A card as the real ones are made (src: the kit's cards): a head that is a button, which opens and closes the card. The
 * state of being open lives in the element alone, so a card drawn again is shut.
 */
function card(d: Document, text: string): HTMLElement {
  const node = el(d, 'div', 'c-toolcall');
  const head = el(d, 'button', 'c-toolcall__head', text);
  head.setAttribute('aria-expanded', 'false');
  head.addEventListener('click', () => {
    const open = head.getAttribute('aria-expanded') !== 'true';
    head.setAttribute('aria-expanded', open ? 'true' : 'false');
    if (open) node.classList.add('c-toolcall--open');
    else node.classList.remove('c-toolcall--open');
  });
  node.append(head);
  return node;
}

/** The kit's five functions as the test needs them: each makes one element of its class and writes down how it was asked. */
function stubKit(): { readonly kit: ThreadKit; readonly calls: Calls } {
  const calls: Calls = { search: [], read: [], reading: [], sources: [], starting: [] };
  const kit: ThreadKit = {
    search: (d, search, running) => {
      calls.search.push({ search, running });
      return card(d, `search ${search.query} ${running === true ? 'running' : 'done'}`);
    },
    read: (d, read, running) => {
      calls.read.push({ read, running });
      return card(d, `read ${read.urls.join(' ')} ${running === true ? 'running' : 'done'}`);
    },
    reading: (d, pages) => {
      calls.reading.push(pages);
      return card(d, `read ${String(pages)} pages running`);
    },
    sources: (d, items) => {
      calls.sources.push(items);
      return el(d, 'div', 'c-msg__sources', items.map((s) => String(s.n)).join(' '));
    },
    starting: (d, step) => {
      calls.starting.push(step);
      return el(d, 'div', 'c-msg c-msg--agent c-msg--typing', `starting ${step?.phase ?? ''}`);
    },
  };
  return { kit, calls };
}

const EMPTY: ThreadProps = { messages: [], waiting: [], olderLeftOut: false };

/** A thread on its own window, its root in the page, and the kit's record of what it was asked. */
function mount(props: ThreadProps = EMPTY) {
  const win = strictWindow();
  const doc = win.document.asDocument();
  const root = doc.createElement('div');
  doc.body.append(root);
  const { kit, calls } = stubKit();
  const view = createThread(root, props, kit);
  const log = asFake(root);
  return { win, doc, view, log, calls, kit };
}

/** What each child of the log is, in order: its kind and, for a bubble or a card, its text. */
function kinds(log: AppElement): string[] {
  return log.children.map((child) => {
    const c = child.classList;
    if (c.contains('c-notice--quiet')) return 'older-note';
    if (c.contains('c-msg--typing')) return 'starting';
    if (c.contains('c-toolcall')) return child.textContent;
    if (c.contains('c-notice')) return `notice ${child.textContent}`;
    if (c.contains('c-msg--user')) return c.contains('c-msg--waiting') ? 'waiting' : 'user';
    if (c.contains('c-msg--agent')) return 'agent';
    return `other ${child.className}`;
  });
}

const bubble = (log: AppElement, index: number): AppElement => {
  const found = log.children.filter((c) => c.classList.contains('c-msg'))[index];
  if (found === undefined) throw new Error(`the log has no bubble number ${String(index)}`);
  return found as AppElement;
};
const md = (node: AppElement): AppElement => {
  const found = node.byClass('c-msg__md')[0];
  if (found === undefined) throw new Error('the bubble has no c-msg__md');
  return found;
};
const outline = (nodes: readonly AppElement[]): string[] => nodes.map((n) => n.tagName.toLowerCase());
const blocks = (node: AppElement): string[] => outline(md(node).children as AppElement[]);

/** The icon of a bubble's avatar, by its drawing: `user`, `robot`, or what else the avatar holds, as text. */
function avatarOf(node: AppElement): string {
  const avatar = node.byClass('c-msg__avatar')[0];
  if (avatar === undefined) throw new Error('the bubble has no avatar');
  const drawing = serial(avatar.children[0]);
  const d = strictWindow().document.asDocument();
  const known = (['user', 'robot', 'chat'] as const).find((name) => serial(asFake(icon(d, name))) === drawing);
  return known ?? `not an icon: ${avatar.textContent}`;
}

/** The thinking mark of a bubble: its words, or undefined when it has none. */
function thinkingOf(node: AppElement): string | undefined {
  const marks = node.byClass('c-thinking');
  expect(marks.length).toBeLessThanOrEqual(1);
  return marks[0]?.byClass('c-thinking__words')[0]?.textContent;
}

const reply = (text: string, sources: Source[] = []): ThreadProps => ({
  ...EMPTY,
  messages: [say('assistant', text, { sources })],
});

/** A node as text: its tag, every attribute, and what is in it; the same tree is the same text. */
function serial(node: unknown): string {
  if (node instanceof FakeText) return node.data;
  if (!(node instanceof FakeElement)) throw new Error('serial: a node that is neither element nor text');
  const tag = node.tagName.toLowerCase();
  const attributes = node
    .getAttributeNames()
    .sort((a, b) => a.localeCompare(b))
    .map((name) => ` ${name}="${node.getAttribute(name) ?? ''}"`)
    .join('');
  return `<${tag}${attributes}>${node.childNodes.map(serial).join('')}</${tag}>`;
}

/** Every element of `now` is the element of `before` at its place, and there are as many. */
function expectSame(now: readonly unknown[], before: readonly unknown[]): void {
  expect(now).toHaveLength(before.length);
  now.forEach((node, i) => {
    expect(node).toBe(before[i]);
  });
}

describe('the log', () => {
  it('is a log that says it is the conversation, drawn into the element it is given, with the mock’s class', () => {
    const { log } = mount();
    expect([
      log.getAttribute('role'),
      log.getAttribute('aria-live'),
      log.getAttribute('aria-label'),
      log.classList.contains('c-thread'),
    ]).toEqual(['log', 'polite', 'Conversation', true]);
  });

  it('draws the greeting of the mock in an empty chat, as an agent bubble with the robot (the owner, 2026-12-19), and nothing else', () => {
    const { log } = mount();
    expect(kinds(log)).toEqual(['agent']);
    const first = bubble(log, 0);
    expect(first.textContent).toBe(GREETING);
    expect(first.byClass('c-msg__avatar--agent')).toHaveLength(1);
    expect(first.byClass('c-msg__avatar')[0]?.getAttribute('aria-hidden')).toBe('true');
    expect(first.byClass('c-msg__avatar')[0]?.byTag('svg')).toHaveLength(1);
    expect(avatarOf(first)).toBe('robot');
    expect(blocks(first)).toEqual(['p']);
  });

  it('draws the greeting before a prompt that is waiting, and not once there is a message or a reply with words being written', () => {
    const waiting: Waiting = { key: 'k1', text: 'first', state: 'held' };
    expect(kinds(mount({ ...EMPTY, waiting: [waiting] }).log)).toEqual(['agent', 'waiting']);
    expect(kinds(mount({ ...EMPTY, messages: [say('user', 'hi')] }).log)).toEqual(['user']);
    expect(mount({ ...EMPTY, live: { parts: ['Hello'] } }).log.textContent).not.toContain('Hi');
    expect(mount({ ...EMPTY, live: { parts: [], searching: 'q' } }).log.textContent).not.toContain('Hi');
  });

  it('R230 item 1: a reply that has written nothing and searches for nothing is not drawn: the greeting stays, and the waiting prompt follows it', () => {
    const waiting: Waiting = { key: 'k1', text: 'first', state: 'held' };
    const empty = mount({ ...EMPTY, live: { parts: [] } });
    expect(kinds(empty.log)).toEqual(['agent']);
    expect(empty.log.textContent).toBe(GREETING);
    const sent = mount({ ...EMPTY, live: { parts: [] }, waiting: [waiting] });
    expect(kinds(sent.log)).toEqual(['agent', 'waiting']);
    expect(sent.log.byClass('c-cursor')).toEqual([]);
    expect(sent.log.children[0]?.textContent).toBe(GREETING);
  });

  it('R230 item 1: the greeting stays through a first start: the greeting, the waiting message with its chip, then the starting block', () => {
    const waiting: Waiting = { key: 'k1', text: 'first', state: 'held' };
    const { log } = mount({
      ...EMPTY,
      live: { parts: [] },
      waiting: [waiting],
      starting: { member: 'chat', phase: 'Loading the model' },
    });
    expect(kinds(log)).toEqual(['agent', 'waiting', 'starting']);
    expect(log.byClass('c-msg__chip').map((c) => c.textContent)).toEqual(['Waiting for Chat to start']);
    expect(log.byClass('c-cursor')).toEqual([]);
  });

  it('R229 item 6, finding 8: a start that has reported no step is drawn too, by the kit with no step, under the waiting message', () => {
    const waiting: Waiting = { key: 'k1', text: 'first', state: 'held' };
    const { log, calls } = mount({ ...EMPTY, waiting: [waiting], starting: true });
    expect(kinds(log)).toEqual(['agent', 'waiting', 'starting']);
    expect(calls.starting).toEqual([undefined]);
    expect(log.byClass('c-msg__chip').map((c) => c.textContent)).toEqual(['Waiting for Chat to start']);
  });

  it('a start that has no step and then has one is drawn again, and the one that has the same step is not', () => {
    const waiting: Waiting = { key: 'k1', text: 'first', state: 'held' };
    const { view, calls } = mount({ ...EMPTY, waiting: [waiting], starting: true });
    view.update({ ...EMPTY, waiting: [waiting], starting: true });
    view.update({ ...EMPTY, waiting: [waiting], starting: { member: 'chat', phase: 'Loading' } });
    view.update({ ...EMPTY, waiting: [waiting], starting: { member: 'chat', phase: 'Loading' } });
    expect(calls.starting).toEqual([undefined, { member: 'chat', phase: 'Loading' }]);
  });

  it('R229 finding 9: the greeting is not drawn while the messages of the chat are being read', () => {
    expect(kinds(mount({ ...EMPTY, reading: true }).log)).toEqual([]);
    expect(kinds(mount({ ...EMPTY, reading: true, waiting: [{ key: 'k', text: 'w', state: 'held' }] }).log)).toEqual([
      'waiting',
    ]);
    const { log, view } = mount({ ...EMPTY, reading: true });
    view.update({ ...EMPTY, messages: [say('user', 'hi')] });
    expect(kinds(log)).toEqual(['user']);
    view.update(EMPTY);
    expect(kinds(log)).toEqual(['agent']);
  });

  it('puts the quiet note of the mock at the top of a long chat, in words, and not in a short one', () => {
    const long = mount({ ...EMPTY, olderLeftOut: true, messages: [say('user', 'a'), say('assistant', 'b')] });
    expect(kinds(long.log)).toEqual(['older-note', 'user', 'agent']);
    const note = long.log.children[0];
    expect([note?.textContent, note?.getAttribute('role')]).toEqual([OLDER, 'note']);
    expect(kinds(mount({ ...EMPTY, messages: [say('user', 'a')] }).log)).toEqual(['user']);
  });

  it('draws the person’s message as the mock does, with the person’s icon in place of the word YOU (the owner, 2026-12-19): the text as written, no marks read', () => {
    const { log } = mount({ ...EMPTY, messages: [say('user', '**not bold** <b>x</b>\nsecond line\n\nnew paragraph')] });
    const user = bubble(log, 0);
    expect(user.classList.contains('c-msg--user')).toBe(true);
    // No word in the avatar: the icon alone, and the bubble's name says who wrote it.
    expect(user.byClass('c-msg__avatar--user')[0]?.textContent).toBe('');
    expect(avatarOf(user)).toBe('user');
    expect(user.getAttribute('aria-label')).toBe('You');
    expect(blocks(user)).toEqual(['p', 'p']);
    expect(md(user).children[0]?.textContent).toBe('**not bold** <b>x</b>second line');
    expect(md(user).children[0]?.children.map((c) => c.tagName)).toEqual(['BR']);
    expect(user.byTag('strong')).toEqual([]);
  });

  it('draws a reply as the mock does: an agent bubble, its glyph, the body, and the reply read as markdown', () => {
    const { log } = mount(reply('A **bold** word.'));
    const agent = bubble(log, 0);
    expect(agent.classList.contains('c-msg--agent')).toBe(true);
    expect(agent.byClass('c-msg__body')).toHaveLength(1);
    expect(md(agent).children[0]?.children.map((c) => c.tagName)).toEqual(['STRONG']);
  });

  it('keeps no state of its own: two threads on one page show what each is given', () => {
    const win = strictWindow();
    const doc = win.document.asDocument();
    const [one, two] = [doc.createElement('div'), doc.createElement('div')];
    doc.body.append(one, two);
    const kit = stubKit().kit;
    const first = createThread(one, reply('mine [2]', [source(2, 'https://a.example/')]), kit);
    createThread(two, reply('yours'), kit);
    first.update({ ...EMPTY, messages: [say('user', 'changed')] });
    expect([asFake(one), asFake(two)].map((log) => log.byClass('c-msg__md').map((md) => md.textContent))).toEqual([
      ['changed'],
      ['yours'],
    ]);
  });
});

describe('markdown in a reply', () => {
  it('draws a script tag in a reply as text', () => {
    const text = '<script>alert(1)</script> and <img src=x onerror=alert(1)>';
    const { log } = mount(reply(text));
    expect(md(bubble(log, 0)).textContent).toBe(text);
    expect(log.descendants().map((n) => n.tagName.toLowerCase())).not.toContain('script');
    expect(log.byTag('img')).toEqual([]);
  });

  it('draws a javascript: link as text, not a link', () => {
    const { log } = mount(reply('[click me](javascript:alert(1)) and [more](JAVASCRIPT:alert(2))'));
    expect(log.byTag('a')).toEqual([]);
    expect(md(bubble(log, 0)).textContent).toBe('click me and more');
    expect(log.descendants().flatMap((n) => n.getAttributeNames())).not.toContain('href');
  });

  it('draws a bare address as plain text, not a link', () => {
    const { log } = mount(reply('See https://nodejs.org/en or http://a.example/x and www.b.example.'));
    expect(log.byTag('a')).toEqual([]);
    expect(md(bubble(log, 0)).textContent).toBe('See https://nodejs.org/en or http://a.example/x and www.b.example.');
  });

  it('does not request an image in a reply: no img, no source of any kind', () => {
    const { log } = mount(reply('![pixel](https://tracker.example/p.png?u=1) ![](https://tracker.example/q.png)'));
    expect(log.byTag('img')).toEqual([]);
    expect(log.descendants().flatMap((n) => n.getAttributeNames())).not.toContain('src');
    expect(log.byTag('a')).toEqual([]);
    expect(md(bubble(log, 0)).textContent).toBe('pixel image');
  });

  it('links [4] to the source numbered 4 when only 2 and 4 are saved, and draws [3] as text', () => {
    const sources = [source(2, 'https://nodejs.org/en/blog'), source(4, 'https://example.com/changelog')];
    const { log } = mount(reply('One [2], two [3], three [4].', sources));
    const links = log.byTag('a').filter((a) => a.classList.contains('c-cite'));
    expect(links.map((a) => [a.getAttribute('href'), a.textContent])).toEqual([
      ['https://nodejs.org/en/blog', '[2]'],
      ['https://example.com/changelog', '[4]'],
    ]);
    expect(md(bubble(log, 0)).textContent).toBe('One [2], two [3], three [4].');
  });

  it('draws a citation as the mock does: class c-cite, new tab, no opener and no referrer, the host in its title only', () => {
    const { log } = mount(reply('Yes [2].', [source(2, 'https://nodejs.org/en/blog')]));
    const [cite] = log.byClass('c-cite');
    expect([
      cite?.tagName,
      cite?.getAttribute('target'),
      cite?.getAttribute('rel'),
      cite?.getAttribute('title'),
      cite?.byClass('asha-link-host').length,
    ]).toEqual(['A', '_blank', 'noopener noreferrer', 'nodejs.org', 0]);
  });

  it('shows one host for each link of a reply, and none beside it of its own', () => {
    const { log } = mount(
      reply('[a](https://one.example/x) and [b](https://two.example/) and [c](https://one.example/y)', []),
    );
    const links = log.byTag('a');
    expect(links.map((a) => a.byClass('asha-link-host').map((h) => h.textContent))).toEqual([
      ['one.example'],
      ['two.example'],
      ['one.example'],
    ]);
    expect(md(bubble(log, 0)).textContent.match(/one\.example/gu) ?? []).toHaveLength(2);
  });

  it('draws three text parts as three blocks in order', () => {
    const three: Message = say('assistant', 'unused', {
      parts: [
        { kind: 'text', text: 'First part.' },
        { kind: 'text', text: 'Second part.' },
        { kind: 'text', text: 'Third part.' },
      ],
    });
    const { log } = mount({ ...EMPTY, messages: [three] });
    expect(blocks(bubble(log, 0))).toEqual(['p', 'p', 'p']);
    expect(md(bubble(log, 0)).children.map((c) => c.textContent)).toEqual([
      'First part.',
      'Second part.',
      'Third part.',
    ]);
  });

  it('draws a part of another kind as its text, plainly, and one with no text as a sentence that asks for a newer page', () => {
    const odd = say('assistant', 'x', {
      parts: [
        { kind: 'text', text: 'a' },
        { kind: 'widget', text: '**A table** [x](https://a.example)' },
        { kind: 'chart' },
        { kind: 'text', text: 'b' },
      ],
    });
    const { log } = mount({ ...EMPTY, messages: [odd] });
    expect(md(bubble(log, 0)).children.map((c) => c.textContent)).toEqual([
      'a',
      '**A table** [x](https://a.example)',
      'This part needs a newer version of the page.',
      'b',
    ]);
    expect(log.byTag('a')).toEqual([]);
  });

  it('draws a message of a role it does not know plainly, as an agent bubble, with its words as written', () => {
    const odd = say('unknown', '**x** [y](https://a.example) [2]', { sources: [source(2, 'https://a.example/')] });
    const { log } = mount({ ...EMPTY, messages: [odd] });
    expect(kinds(log)).toEqual(['agent']);
    expect(md(bubble(log, 0)).textContent).toBe('**x** [y](https://a.example) [2]');
    expect(log.byTag('a')).toEqual([]);
  });

  it.each([
    ['a paragraph', 'one\n\ntwo', ['p', 'p']],
    ['an unordered list', '- a\n- b', ['ul']],
    ['an ordered list', '1. a\n2. b', ['ol']],
    ['a fenced block', '```\ncode\n```', ['pre']],
    ['a heading', '# Heading', ['h3']],
    ['a table', '| a | b |\n|---|---|', ['div']],
    ['a quote', '> quoted', ['blockquote']],
    ['a rule', '---', ['hr']],
  ])('draws %s', (_what, text, tags) => {
    expect(blocks(bubble(mount(reply(text)).log, 0))).toEqual(tags);
  });

  it('draws a heading and a table as such, under the page’s own two levels, and a wide table in a wrapper of its own', () => {
    const { log } = mount(reply('## Heading\n\n| a | b |\n|---|---|\n| 1 | 2 |'));
    expect(md(bubble(log, 0)).children.map((c) => c.tagName)).toEqual(['H4', 'DIV']);
    expect(log.byTag('table')).toHaveLength(1);
    const wrapper = log.byClass('c-md-table-wrap')[0];
    expect([
      wrapper?.getAttribute('role'),
      wrapper?.getAttribute('aria-label'),
      wrapper?.getAttribute('tabindex'),
    ]).toEqual(['group', 'Table', '0']);
    expect([...log.byTag('h1'), ...log.byTag('h2')]).toEqual([]);
  });

  it('draws the heading, the quote and the table of a person’s own message as the text they are', () => {
    const { log } = mount({ ...EMPTY, messages: [say('user', '# not a heading\n\n> not a quote\n\n| a |\n|---|')] });
    expect(blocks(bubble(log, 0))).toEqual(['p', 'p', 'p']);
    expect(log.byTag('table')).toEqual([]);
  });

  it('draws bold, italic and inline code as strong, em and code', () => {
    const { log } = mount(reply('**b** *i* `c`'));
    expect(md(bubble(log, 0)).children[0]?.children.map((c) => [c.tagName, c.textContent])).toEqual([
      ['STRONG', 'b'],
      ['EM', 'i'],
      ['CODE', 'c'],
    ]);
  });

  it('draws a fenced block as a pre with a code inside it, under the reply’s block, as the stylesheet expects', () => {
    const { log } = mount(reply('```ts\nconst a = 1;\n```'));
    const pre = md(bubble(log, 0)).children[0];
    expect([pre?.tagName, pre?.children.map((c) => c.tagName), pre?.textContent]).toEqual([
      'PRE',
      ['CODE'],
      'const a = 1;',
    ]);
  });

  it('draws a list with the mock’s classes and a link by the kit', () => {
    const { log } = mount(reply('- a [x](https://nodejs.org/)\n- b'));
    const list = md(bubble(log, 0)).children[0] as AppElement | undefined;
    expect([list?.tagName, list?.className, list?.children.length]).toEqual(['UL', 'c-md-ul', 2]);
    expect(list?.byTag('a').map((a) => a.getAttribute('href'))).toEqual(['https://nodejs.org/']);
  });
});

describe('the cards and the sources', () => {
  it('asks the kit for each search and each read, in order, before the reply they belong to', () => {
    const { log, calls } = mount({ ...EMPTY, messages: [message('assistant')] });
    expect(kinds(log)).toEqual(['search Node 26 release notes done', 'read https://nodejs.org/en/blog done', 'agent']);
    expect(calls.search.map((c) => [c.search.query, c.running])).toEqual([['Node 26 release notes', undefined]]);
    expect(calls.read.map((c) => [c.read.urls, c.running])).toEqual([[['https://nodejs.org/en/blog'], undefined]]);
  });

  it('asks the kit for the sources row of the reply, inside the bubble after its text, with every saved source', () => {
    const { log, calls } = mount({ ...EMPTY, messages: [message('failed')] });
    expect(calls.sources.map((items) => items.map((s) => s.n))).toEqual([[1, 3]]);
    const body = bubble(log, 0).byClass('c-msg__body')[0];
    expect(body?.children.map((c) => c.className)).toEqual(['c-msg__md', 'c-msg__sources', '']);
  });

  it('asks for no sources row when a reply has no sources, and for none of a person’s message', () => {
    const { calls } = mount({ ...EMPTY, messages: [say('user', 'q'), say('assistant', 'a')] });
    expect(calls.sources).toEqual([]);
  });

  it('draws a failed search and a failed read through the kit as they were saved', () => {
    const { calls } = mount({ ...EMPTY, messages: [message('failed')] });
    expect(calls.search.map((c) => c.search.ok)).toEqual([false]);
    expect(calls.read.map((c) => c.read.failed)).toEqual([2]);
  });

  it('draws the cards of a message in the order the message has them: searches, then reads', () => {
    const many = say('assistant', 'x', {
      searches: [
        { query: 'one', at: AT, ok: true, results: 1, sites: 1 },
        { query: 'two', at: AT, ok: true, results: 1, sites: 1 },
      ],
      reads: [{ urls: ['https://a.example/'], at: AT, ok: true, chars: 1, failed: 0 }],
    });
    expect(kinds(mount({ ...EMPTY, messages: [many] }).log)).toEqual([
      'search one done',
      'search two done',
      'read https://a.example/ done',
      'agent',
    ]);
  });
});

describe('a message that did not end well', () => {
  const chipOf = (key: string): string[] =>
    mount({ ...EMPTY, messages: [message(key)] })
      .log.byClass('c-msg__chip--end')
      .map((c) => c.textContent);

  it('ends a stopped reply with the chip of the mock, “Stopped”', () => {
    expect(chipOf('stopped')).toEqual(['Stopped']);
  });

  it('ends a reply that was interrupted with “Interrupted”, one chip and not two, though its state is failed', () => {
    expect(message('failed').state).toBe('failed');
    expect(chipOf('failed')).toEqual(['Interrupted']);
  });

  it('ends a failed reply that was not interrupted with “Failed”', () => {
    const failed = say('assistant', 'part of a reply', { state: 'failed' });
    expect(
      mount({ ...EMPTY, messages: [failed] })
        .log.byClass('c-msg__chip--end')
        .map((c) => c.textContent),
    ).toEqual(['Failed']);
  });

  it('puts the chip in the bubble, in the mock’s own wrapper, after the sources', () => {
    const { log } = mount({ ...EMPTY, messages: [message('failed')] });
    const chip = log.byClass('c-msg__chip--end')[0];
    expect([chip?.tagName, chip?.classList.contains('c-msg__chip'), chip?.parentElement?.tagName]).toEqual([
      'SPAN',
      true,
      'DIV',
    ]);
    expect(chip?.parentElement?.parentElement?.classList.contains('c-msg__body')).toBe(true);
  });

  it('draws no chip for a reply that is done', () => {
    expect(chipOf('assistant')).toEqual([]);
  });

  it('keeps the words of a failed reply, drawn as markdown like any other', () => {
    const { log } = mount({ ...EMPTY, messages: [message('failed')] });
    expect(md(bubble(log, 0)).textContent).toBe('I could not finish [1] or [3].');
  });
});

describe('the reply being written', () => {
  const live = (...parts: string[]): LiveReply => ({ parts });

  it('draws what has come so far as an agent bubble with the cursor of the mock at the end of its last line', () => {
    const { log } = mount({ ...EMPTY, messages: [say('user', 'q')], live: live('Several plants cope **well**') });
    expect(kinds(log)).toEqual(['user', 'agent']);
    const written = bubble(log, 1);
    expect(md(written).textContent).toBe('Several plants cope well');
    expect(blocks(written)).toEqual(['p']);
    const cursor = log.byClass('c-cursor')[0];
    expect([cursor?.tagName, cursor?.className, cursor?.parentElement?.tagName]).toEqual(['SPAN', 'c-cursor', 'P']);
    expect(cursor?.parentElement?.lastChild).toBe(cursor);
  });

  it('draws each part of the reply as its own block, text kept from before a tool call, the cursor in the last', () => {
    const { log } = mount({ ...EMPTY, live: live('I will search.', '', 'Here is what I found:\n\n- one\n- two') });
    expect(blocks(bubble(log, 0))).toEqual(['p', 'p', 'ul']);
    const cursor = log.byClass('c-cursor')[0];
    expect([cursor?.parentElement?.tagName, cursor?.parentElement?.textContent]).toEqual(['LI', 'two']);
  });

  it('draws the thinking mark, and no cursor, for a reply that has not written a word (the owner, 2026-12-19)', () => {
    const { log } = mount({ ...EMPTY, messages: [say('user', 'q')], live: live() });
    const written = bubble(log, 1);
    expect(blocks(written)).toEqual(['div']);
    expect(thinkingOf(written)).toBe('Thinking…');
    expect(log.byClass('c-cursor')).toEqual([]);
    expect(avatarOf(written)).toBe('robot');
  });

  it('draws the thinking mark as three hidden dots and the words a reader reads, in no paragraph, so it is not taken for the words', () => {
    const { log } = mount({ ...EMPTY, messages: [say('user', 'q')], live: live() });
    const mark = log.byClass('c-thinking')[0];
    expect(mark?.tagName).toBe('DIV');
    const dots = mark?.byClass('c-thinking__dots')[0];
    expect([dots?.getAttribute('aria-hidden'), dots?.children.map((c) => c.tagName)]).toEqual([
      'true',
      ['I', 'I', 'I'],
    ]);
    expect(mark?.byClass('c-thinking__words')[0]?.getAttribute('aria-hidden')).toBeNull();
    expect(log.byTag('p')).toHaveLength(1);
  });

  it('ends the words with the thinking mark, in place of the cursor, while the model is at work again before its next words', () => {
    const { log, view } = mount({ ...EMPTY, messages: [say('user', 'q')], live: live('I will look.') });
    expect(log.byClass('c-cursor')).toHaveLength(1);
    view.update({ ...EMPTY, messages: [say('user', 'q')], live: { parts: ['I will look.'], thinking: true } });
    const written = bubble(log, 1);
    expect(blocks(written)).toEqual(['p', 'div']);
    expect(thinkingOf(written)).toBe('Thinking…');
    expect(log.byClass('c-cursor')).toEqual([]);
    // The words come: the mark goes, and the cursor ends them again, in their last block.
    view.update({ ...EMPTY, messages: [say('user', 'q')], live: live('I will look.', 'Found it.') });
    expect(blocks(written)).toEqual(['p', 'p']);
    expect(thinkingOf(written)).toBeUndefined();
    expect(log.byClass('c-cursor')[0]?.parentElement?.textContent).toBe('Found it.');
  });

  it('names the tool that runs in the mark: a search, a read of pages by their number, or pages when the number is not known', () => {
    const of = (doing: Partial<LiveReply>): string | undefined =>
      thinkingOf(bubble(mount({ ...EMPTY, messages: [say('user', 'q')], live: { parts: [], ...doing } }).log, 1));
    expect(of({ searching: 'plants' })).toBe('Searching the web…');
    expect(of({ reading: 2 })).toBe('Reading 2 pages…');
    expect(of({ reading: 1 })).toBe('Reading 1 page…');
    expect(of({ reading: 0 })).toBe('Reading pages…');
    expect(of({ parts: ['Words.'], searching: 'plants' })).toBe('Searching the web…');
  });

  it('keeps the element of the mark while it stands, and puts words that come under it before it', () => {
    const { log, view } = mount({ ...EMPTY, messages: [say('user', 'q')], live: live() });
    const mark = log.byClass('c-thinking')[0];
    view.update({ ...EMPTY, messages: [say('user', 'q')], live: { parts: [], searching: 'x' } });
    expect(log.byClass('c-thinking')[0]).toBe(mark);
    // A page read in the middle of a search gives words: they go before the mark, which stays the last child.
    view.update({ ...EMPTY, messages: [say('user', 'q')], live: { parts: ['Saved words.'], searching: 'x' } });
    expect(log.byClass('c-thinking')[0]).toBe(mark);
    expect(blocks(bubble(log, 1))).toEqual(['p', 'div']);
    expect(thinkingOf(bubble(log, 1))).toBe('Searching the web…');
  });

  it('draws a running read card after the reply, by the kit, with the number of its pages', () => {
    const { log, calls } = mount({ ...EMPTY, messages: [say('user', 'q')], live: { parts: ['x'], reading: 3 } });
    expect(kinds(log)).toEqual(['user', 'agent', 'read 3 pages running']);
    expect(calls.reading).toEqual([3]);
  });

  it('draws a reply that reads before its first words, answering a prompt that is still waiting: it has begun', () => {
    const waiting: Waiting = { key: 'k1', text: 'the question', state: 'held' };
    const { log } = mount({ ...EMPTY, live: { parts: [], reading: 2 }, waiting: [waiting] });
    expect(kinds(log)).toEqual(['waiting', 'agent', 'read 2 pages running']);
  });

  it('draws a running search card after the reply, by the kit, with what is being searched for', () => {
    const { log, calls } = mount({ ...EMPTY, live: { parts: ['x'], searching: 'low light plants' } });
    expect(kinds(log)).toEqual(['agent', 'search low light plants running']);
    expect(calls.search.map((c) => [c.search.query, c.running])).toEqual([['low light plants', true]]);
  });

  it('draws a running search with no reply yet below the person’s message', () => {
    const { log } = mount({ ...EMPTY, messages: [say('user', 'q')], live: { parts: [], searching: 'q' } });
    expect(kinds(log)).toEqual(['user', 'agent', 'search q running']);
  });

  it('R230 item 2: draws a citation in a reply being written with the look of a citation and no link, as no source is saved yet', () => {
    const { log } = mount({ ...EMPTY, live: live('It is so [1] and [2].') });
    expect(log.byTag('a')).toEqual([]);
    expect(md(bubble(log, 0)).textContent).toContain('It is so [1] and [2].');
    const cites = log.byClass('c-cite');
    expect(cites.map((c) => [c.tagName, c.textContent, c.getAttribute('href')])).toEqual([
      ['SPAN', '[1]', null],
      ['SPAN', '[2]', null],
    ]);
  });

  it('draws the saved reply’s citation of a source as a link, and of a number with no source as plain text', () => {
    const saved = reply('Known [2] and unknown [9].', [source(2, 'https://nodejs.org/en/blog')]);
    const { log } = mount(saved);
    expect(log.byTag('a').map((a) => a.textContent)).toEqual(['[2]']);
    expect(log.byClass('c-cite').map((c) => c.tagName)).toEqual(['A']);
    expect(md(bubble(log, 0)).textContent).toBe('Known [2] and unknown [9].');
  });

  it('R230 item 1: a reply being written whose message is still waiting stands after that message, not before it', () => {
    const waiting: Waiting = { key: 'k1', text: 'the question', state: 'held' };
    const { log, view } = mount({ ...EMPTY, live: live('The answer so far'), waiting: [waiting] });
    expect(kinds(log)).toEqual(['waiting', 'agent']);
    // Its reply is below it, so it does not wait for "the reply above": it is not saved yet.
    expect(log.byClass('c-msg__chip').map((c) => c.textContent)).toEqual(['Waiting to be sent']);
    // The same when the saved messages before it are an answered pair: the reply is the waiting message's, not theirs.
    const before = [say('user', 'q1'), say('assistant', 'a1')];
    view.update({ ...EMPTY, messages: before, live: live('The answer so far'), waiting: [waiting] });
    expect(kinds(log)).toEqual(['user', 'agent', 'waiting', 'agent']);
    expect(md(bubble(log, 3)).textContent).toBe('The answer so far');
  });

  it('R230 item 1: with a second prompt waiting, the reply is after the first and before the second', () => {
    const first: Waiting = { key: 'k1', text: 'one', state: 'held' };
    const second: Waiting = { key: 'k2', text: 'two', state: 'held' };
    const { log } = mount({ ...EMPTY, live: live('So far'), waiting: [first, second] });
    expect(kinds(log)).toEqual(['waiting', 'agent', 'waiting']);
    expect(md(bubble(log, 0)).textContent).toBe('one');
    expect(md(bubble(log, 2)).textContent).toBe('two');
  });

  it('R230 item 1: a prompt that was not sent is not the one the reply answers: the reply stands after the held one', () => {
    const lost: Waiting = { key: 'k0', text: 'lost', state: 'not_sent', reason: 'no_memory' };
    const held: Waiting = { key: 'k1', text: 'one', state: 'held' };
    const { log } = mount({ ...EMPTY, live: live('So far'), waiting: [lost, held] });
    const order = kinds(log);
    expect(order.at(-1)).toBe('agent');
    expect(order.indexOf('waiting')).toBeGreaterThanOrEqual(0);
    const texts = log.children.map((c) => c.textContent);
    expect(texts.findIndex((t) => t.includes('lost'))).toBeLessThan(texts.findIndex((t) => t.includes('one')));
    expect(texts.findIndex((t) => t.includes('one'))).toBeLessThan(texts.findIndex((t) => t.includes('So far')));
  });

  it('R230 item 1: a reply with words whose message is saved stands after it and before the prompt that waits behind', () => {
    const next: Waiting = { key: 'k2', text: 'the next question', state: 'held' };
    const { log } = mount({ ...EMPTY, messages: [say('user', 'q')], live: live('So far'), waiting: [next] });
    expect(kinds(log)).toEqual(['user', 'agent', 'waiting']);
  });

  it('R230 item 1: a reply that has written nothing, to a saved message of the person’s, is its thinking mark (the reply has begun)', () => {
    const { log } = mount({ ...EMPTY, messages: [say('user', 'q')], live: live() });
    expect(kinds(log)).toEqual(['user', 'agent']);
    expect(log.byClass('c-thinking')).toHaveLength(1);
    expect(log.byClass('c-cursor')).toEqual([]);
  });

  it('draws one bubble, not two, for a reply that is saved as answering and is also being written', () => {
    const answering = message('answering');
    const { log } = mount({ ...EMPTY, messages: [say('user', 'q'), answering], live: live('So far') });
    expect(kinds(log)).toEqual(['user', 'agent']);
    expect(md(bubble(log, 1)).textContent).toBe('So far');
  });

  it('draws the cards saved with an answering reply before its bubble, and the bubble with the live text', () => {
    const answering = { ...message('answering'), searches: message('assistant').searches };
    const { log } = mount({ ...EMPTY, messages: [answering], live: live('So far') });
    expect(kinds(log)).toEqual(['search Node 26 release notes done', 'agent']);
  });

  it('draws a reply saved as answering with no live text as a bubble with its cursor, so that the page shows it is being written', () => {
    const { log } = mount({ ...EMPTY, messages: [message('answering')] });
    expect(blocks(bubble(log, 0))).toEqual(['span']);
    expect(log.byClass('c-msg__chip--end')).toEqual([]);
    const half = mount({ ...EMPTY, messages: [say('assistant', 'Half of it', { state: 'answering' })] });
    expect(blocks(bubble(half.log, 0))).toEqual(['p']);
    expect(half.log.byClass('c-cursor')[0]?.parentElement?.tagName).toBe('P');
  });

  it('draws the saved message in place of the live one with no second bubble, when it is saved', () => {
    const { log, view } = mount({ ...EMPTY, messages: [say('user', 'q')], live: live('Writing') });
    expect(kinds(log)).toEqual(['user', 'agent']);
    view.update({ ...EMPTY, messages: [say('user', 'q'), say('assistant', 'Writing it all')] });
    expect(kinds(log)).toEqual(['user', 'agent']);
    expect(log.byClass('c-cursor')).toEqual([]);
    expect(md(bubble(log, 1)).textContent).toBe('Writing it all');
  });

  it('shows the sources row and the chip of a reply only when it is no longer being written', () => {
    const cited = [source(1, 'https://nodejs.org/en/blog')];
    const writing = say('assistant', 'Half of it [1]', { id: 'w', state: 'answering', sources: cited });
    const { log, view, calls } = mount({ ...EMPTY, messages: [writing] });
    expect([calls.sources, log.byClass('c-msg__sources'), log.byClass('c-msg__chip--end')]).toEqual([[], [], []]);
    view.update({ ...EMPTY, messages: [writing], live: { parts: ['Half of it'] } });
    expect([calls.sources, log.byClass('c-msg__sources')]).toEqual([[], []]);
    view.update({ ...EMPTY, messages: [{ ...writing, state: 'done' }] });
    expect(calls.sources).toEqual([cited]);
    expect(log.byClass('c-msg__sources')).toHaveLength(1);
  });

  it('tells a screen reader that the log is busy while a reply is written, so that it reads the whole reply once', () => {
    const { log, view, win } = mount({ ...EMPTY, live: live('a') });
    expect(log.getAttribute('aria-busy')).toBe('true');
    view.update(EMPTY);
    win.runFrames(16);
    expect(log.getAttribute('aria-busy')).toBe('false');
    view.update({ ...EMPTY, messages: [message('answering')] });
    expect(log.getAttribute('aria-busy')).toBe('true');
  });
});

describe('the reply being written keeps its element and its finished blocks', () => {
  const live = (...parts: string[]): LiveReply => ({ parts });
  const user = say('user', 'q');
  const props = (...parts: string[]): ThreadProps => ({ ...EMPTY, messages: [user], live: live(...parts) });

  it('keeps the bubble of the reply, its avatar, its body and its text, however long the reply grows', () => {
    const { log, view } = mount(props('a'));
    const writing = bubble(log, 1);
    const [avatar, body, text] = [writing.byClass('c-msg__avatar')[0], writing.byClass('c-msg__body')[0], md(writing)];
    for (const parts of [['a b'], ['a b c', 'x'], ['a b c', 'x y\n\n- one']]) view.update(props(...parts));
    expect(bubble(log, 1)).toBe(writing);
    expect(writing.byClass('c-msg__avatar')[0]).toBe(avatar);
    expect(writing.byClass('c-msg__body')[0]).toBe(body);
    expect(md(writing)).toBe(text);
    expect(text.textContent).toBe('a b cx yone');
  });

  it('keeps the blocks that are finished and draws only the block that grew', () => {
    const first = 'First [one](https://nodejs.org/en) here.';
    const { log, view } = mount(props(`${first}\n\nSecond two\n\n- x\n- y`));
    const [p1, p2, list] = md(bubble(log, 1)).children;
    view.update(props(`${first}\n\nSecond two\n\n- x\n- yes`));
    const now = md(bubble(log, 1)).children;
    expect(now).toHaveLength(3);
    expect(now[0]).toBe(p1);
    expect(now[1]).toBe(p2);
    expect(now[2]).not.toBe(list);
    expect(now[2]?.textContent).toBe('xyes');
  });

  it('keeps the first block of an unchanged part and draws the part after it, across the parts of a reply', () => {
    const { log, view } = mount(props('One.\n\nTwo', 'Three'));
    const [one, two, three] = md(bubble(log, 1)).children;
    view.update(props('One.\n\nTwo', 'Three more'));
    const now = md(bubble(log, 1)).children;
    expect([now[0], now[1]]).toEqual([one, two]);
    expect(now[0]).toBe(one);
    expect(now[1]).toBe(two);
    expect(now[2]).not.toBe(three);
    expect(now[2]?.textContent).toBe('Three more');
    view.update(props('One.\n\nTwo', 'Three more', 'Four'));
    expect(
      md(bubble(log, 1))
        .children.slice(0, 3)
        .map((c) => c.textContent),
    ).toEqual(['One.', 'Two', 'Three more']);
    expect(md(bubble(log, 1)).children[0]).toBe(one);
  });

  it('keeps a focus on what can have it in a finished block (a table, whose wrapper a keyboard reaches) while the reply grows', () => {
    const table = '| a | b |\n|---|---|\n| 1 | 2 |';
    const { log, view, win } = mount(props(`See [the docs](https://nodejs.org/en).\n\n${table}\n\nNext`));
    const wrapper = log.byClass('c-md-table-wrap')[0];
    wrapper?.focus();
    expect(win.document.activeElement).toBe(wrapper);
    view.update(props(`See [the docs](https://nodejs.org/en).\n\n${table}\n\nNext more`));
    view.update(props(`See [the docs](https://nodejs.org/en).\n\n${table}\n\nNext more\n\nAnd more`));
    expect(win.document.activeElement).toBe(wrapper);
    expect(log.byClass('c-md-table-wrap')[0]).toBe(wrapper);
    expect(log.byTag('a')).toEqual([]);
  });

  it('draws again from the block where the text differs when text that was written before changes', () => {
    const { log, view } = mount(props('aaa\n\nbbb\n\nccc'));
    const [a, b, c] = md(bubble(log, 1)).children;
    view.update(props('aaa\n\nBBB\n\nccc'));
    const now = md(bubble(log, 1)).children;
    expect(now[0]).toBe(a);
    expect(now.map((n) => n.textContent)).toEqual(['aaa', 'BBB', 'ccc']);
    expect(now[1]).not.toBe(b);
    expect(now[2]).not.toBe(c);
    view.update(props('zzz'));
    expect(md(bubble(log, 1)).children.map((n) => n.textContent)).toEqual(['zzz']);
  });

  it('shows at every length of a mixed reply what the whole text shows, though it keeps what it drew', () => {
    const text = [
      '# Title',
      'Some **bold *and italic* text** with `code`, [a link](https://nodejs.org/en) and [2].',
      '- one\n  - nested **two**\n- three',
      '1. a\n2. b',
      '> quoted *words*',
      '---',
      '| name | n |\n|---|---|\n| a | 1 |\n| **b** | 2 |',
      '```\ncode line\n\nmore code\n```',
      'The end.',
    ].join('\n\n');
    const { log, view } = mount(props(''));
    const PIECE = 3;
    for (let end = 0; end <= text.length; end += PIECE) {
      view.update(props(text.slice(0, end)));
      const whole = mount(props(text.slice(0, end)));
      expect(serial(md(bubble(log, 1)))).toBe(serial(md(bubble(whole.log, 1))));
    }
    view.update(props(text));
    expect(serial(md(bubble(log, 1)))).toBe(serial(md(bubble(mount(props(text)).log, 1))));
  });

  it('shows what the whole shows when the same text comes in pieces of one word, and of one character', () => {
    const text =
      'A **bold** start.\n\n- one\n- two\n\n| a | b |\n|---|---|\n| 1 | 2 |\n\n> end [1](https://a.example/)';
    const prefixes = (units: string[], glue: string): string[] => units.map((_, i) => units.slice(0, i + 1).join(glue));
    for (const cuts of [prefixes(text.split(' '), ' '), prefixes(Array.from(text), '')]) {
      const { log, view } = mount(props(''));
      for (const cut of cuts) view.update(props(cut));
      expect(cuts.at(-1)).toBe(text);
      expect(serial(md(bubble(log, 1)))).toBe(serial(md(bubble(mount(props(text)).log, 1))));
    }
  });

  it('keeps the one element of the reply when its saved row arrives, is read again, and while words go on arriving', () => {
    const { log, view } = mount(props('a'));
    const writing = bubble(log, 1);
    const row = say('assistant', '', { id: 'r1', state: 'answering' });
    view.update({ ...EMPTY, messages: [user, row], live: live('a b') });
    expect(kinds(log)).toEqual(['user', 'agent']);
    expect(bubble(log, 1)).toBe(writing);
    view.update({ ...EMPTY, messages: [structuredClone(user), structuredClone(row)], live: live('a b c') });
    expect(bubble(log, 1)).toBe(writing);
    expect(md(writing).textContent).toBe('a b c');
    expect(log.children).toHaveLength(2);
  });

  it('gives the saved message its own element at the end, one new bubble in the place of the reply', () => {
    const { log, view } = mount(props('Writing it'));
    const writing = bubble(log, 1);
    view.update({ ...EMPTY, messages: [user, say('assistant', 'Writing it all', { id: 'done' })] });
    expect(kinds(log)).toEqual(['user', 'agent']);
    expect(bubble(log, 1)).not.toBe(writing);
    expect(md(bubble(log, 1)).textContent).toBe('Writing it all');
  });

  it('gives a reply that begins after another its own element', () => {
    const { log, view } = mount(props('first'));
    const one = bubble(log, 1);
    view.update({ ...EMPTY, messages: [user] });
    view.update(props('second'));
    expect(bubble(log, 1)).not.toBe(one);
    expect(md(bubble(log, 1)).textContent).toBe('second');
  });
});

describe('the reply being written draws no link, and the saved reply draws them as it did (R223)', () => {
  // A model can write a link to an address nobody offered, and what is being written has not been checked: the words of a
  // link stand as text and a citation as the look of one on a span with no link (R230). The reply that is saved has had its
  // links checked and draws them.
  const SOURCES_OF_REPLY = [source(2, 'https://nodejs.org/en/blog'), source(4, 'https://example.com/changelog')];
  const FORMS = [...LINK_FORMS, ...CITATION_FORMS];
  const user = say('user', 'q');
  const row = (state: Message['state'], text: string): Message =>
    say('assistant', text, { id: 'r1', state, sources: SOURCES_OF_REPLY });
  const writing = (text: string): ThreadProps => ({ ...EMPTY, messages: [user], live: { parts: [text] } });
  const heldWriting = (text: string): ThreadProps => ({
    ...EMPTY,
    messages: [user, row('answering', text)],
    live: { parts: [text] },
  });
  const saved = (text: string): ThreadProps => ({ ...EMPTY, messages: [user, row('done', text)] });
  /** Anything that makes a link, in any part of one: an anchor, an address, a host beside one, a citation's class on a link. */
  const linksIn = (log: AppElement): string[] =>
    [log, ...log.descendants()].flatMap((node) => {
      const item = node as AppElement;
      return [
        ...(item.tagName === 'A' ? ['an anchor'] : []),
        ...item.getAttributeNames().filter((name) => ['href', 'target', 'rel', 'title'].includes(name)),
        ...(item.classList.contains('asha-link-host') ? ['asha-link-host'] : []),
        // The look of a citation (R230) is on a plain span while the reply is written; on anything else it is a link's.
        ...(item.classList.contains('c-cite') && item.tagName !== 'SPAN' ? ['c-cite'] : []),
      ];
    });
  /** The words of a bubble's text, with the host a link writes beside its words left out. */
  const wordsOf = (node: AppElement): string => node.childNodes.map((child) => wordsOfNode(child)).join('');
  const wordsOfNode = (child: unknown): string => {
    if (child instanceof FakeText) return child.data;
    if (!(child instanceof FakeElement) || child.classList.contains('asha-link-host')) return '';
    return wordsOf(child as AppElement);
  };

  it.each(FORMS)(
    'draws %s as its words in the reply being written, and as a link in the saved one',
    (_name, text, words, count) => {
      for (const props of [writing(text), heldWriting(text), { ...EMPTY, messages: [user, row('answering', text)] }]) {
        const { log } = mount(props);
        expect(linksIn(log)).toEqual([]);
        expect(md(bubble(log, 1)).textContent).toBe(words);
      }
      const { log } = mount(saved(text));
      expect(log.byTag('a')).toHaveLength(count);
    },
  );

  it('draws no link at any length of a reply that holds every form, one character at a time', () => {
    const text = FORMS.map(([, one]) => one).join('\n\n');
    const { log, view } = mount(heldWriting(''));
    let linked = 0;
    for (let end = 0; end <= text.length; end += 1) {
      view.update(heldWriting(text.slice(0, end)));
      expect(linksIn(log)).toEqual([]);
      if (mount(saved(text.slice(0, end))).log.byTag('a').length > 0) linked += 1;
    }
    expect(linked).toBeGreaterThan(text.length / 2);
  });

  it('draws the saved reply’s links at the moment it is saved, and at no moment before', () => {
    const text = 'Docs: [the guide](https://a.example/x) and [2] and [b](https://b.example/). **Done.**';
    const { log, view } = mount(heldWriting('Docs: [the guide](https://a.example/x) and [2]'));
    const links: number[] = [];
    const steps: ThreadProps[] = [
      heldWriting('Docs: [the guide](https://a.example/x) and [2] and [b](https://b.example/). **Done.**'),
      { ...EMPTY, messages: [user, row('answering', text)] },
      saved(text),
    ];
    links.push(linksIn(log).length);
    for (const step of steps) {
      view.update(step);
      links.push(linksIn(log).length);
    }
    expect(links[0]).toBe(0);
    expect(links.slice(0, -1)).toEqual([0, 0, 0]);
    expect(links.at(-1)).toBeGreaterThan(0);
    expect(log.byTag('a')).toHaveLength(3);
    expect(log.byClass('c-cite')).toHaveLength(1);
  });

  it('moves nothing else at the moment it is saved: the same words, the same places and the same cards, open and focused', () => {
    const text = 'Docs: [the guide](https://a.example/x) and [2] and [b](https://b.example/). **Done.** `x`';
    const card = { query: 'node', at: AT, ok: true, results: 1, sites: 1 };
    const withCard = (state: Message['state']): Message => ({ ...row(state, text), searches: [card] });
    const { log, view, win } = mount({ ...EMPTY, messages: [user, withCard('answering')], live: { parts: [text] } });
    const [head] = log.byClass('c-toolcall__head');
    head?.click();
    head?.focus();
    const before = { children: log.children.slice(), live: wordsOf(md(bubble(log, 1))), count: log.children.length };
    expect(kinds(log)).toEqual(['user', 'search node done', 'agent']);
    view.update({ ...EMPTY, messages: [user, withCard('done')] });
    expect(kinds(log)).toEqual(['user', 'search node done', 'agent']);
    expect(log.children).toHaveLength(before.count);
    expect(log.children[0]).toBe(before.children[0]);
    expect(log.children[1]).toBe(before.children[1]);
    expect(win.document.activeElement).toBe(head);
    expect(head?.getAttribute('aria-expanded')).toBe('true');
    // The words are the same but for the space a link puts before its host (the host itself is left out).
    expect(wordsOf(md(bubble(log, 1))).replaceAll(' ', '')).toBe(before.live.replaceAll(' ', ''));
    expect(log.byClass('c-cursor')).toEqual([]);
    expect(log.byTag('a')).toHaveLength(3);
  });

  it('keeps the blocks of a reply as it is written as it was: a block that has links is kept as any other', () => {
    const { log, view } = mount(heldWriting('See [the guide](https://a.example/x) [2].\n\nSecond'));
    const [first, second] = md(bubble(log, 1)).children;
    view.update(heldWriting('See [the guide](https://a.example/x) [2].\n\nSecond more'));
    const now = md(bubble(log, 1)).children;
    expect(now[0]).toBe(first);
    expect(now[1]).not.toBe(second);
    expect(linksIn(log)).toEqual([]);
  });
});

describe('the cursor of a reply that is being written', () => {
  const live = (...parts: string[]): LiveReply => ({ parts });
  const cursorIn = (text: string | string[], messages: Message[] = []): AppElement => {
    const { log } = mount({ ...EMPTY, messages, live: live(...(typeof text === 'string' ? [text] : text)) });
    const found = log.byClass('c-cursor');
    expect(found).toHaveLength(1);
    const cursor = found[0];
    if (cursor === undefined) throw new Error('no cursor');
    return cursor;
  };
  const home = (cursor: AppElement): string => {
    const parent = cursor.parentElement;
    return `${parent?.tagName.toLowerCase() ?? 'none'}: ${parent?.textContent ?? ''}`;
  };

  it.each([
    ['a paragraph', 'First.\n\nSecond line', 'p: Second line'],
    ['a paragraph of several lines', 'one\ntwo', 'p: onetwo'],
    ['the last item of a list', 'Here:\n\n- one\n- two', 'li: two'],
    ['the last item of a numbered list', '1. a\n2. b', 'li: b'],
    ['the last item of a list nested in another', '- one\n  - two\n  - three', 'li: three'],
    ['the words of an item that has a paragraph after them', '- one\n\n  more of one', 'p: more of one'],
    ['an item that ends in a fenced block', '- item\n\n  ```\n  code', 'code: code'],
    ['a heading', '## Title', 'h4: Title'],
    ['a quote', '> quoted words', 'blockquote: quoted words'],
    ['the last line of a fenced block', '```\nline one\nline two', 'code: line one\nline two'],
    ['the last cell of a table', '| a | b |\n|---|---|\n| 1 | 2', 'td: 2'],
    ['the header cell of a table with no row yet', '| a | b |\n|---|---|', 'th: b'],
    ['a reply that ends in bold text', 'Plants **cope well', 'p: Plants **cope well'],
  ])('is at the end of the last line when the reply ends in %s', (_name, text, expected) => {
    expect(home(cursorIn(text))).toBe(expected);
  });

  it('is the last thing in the last block, so that the block is the last child and the bubble ends flush with it', () => {
    const { log } = mount({ ...EMPTY, live: live('Words so far') });
    const written = md(bubble(log, 0));
    expect(written.children.map((c) => c.tagName)).toEqual(['P']);
    expect(written.lastElementChild?.tagName).toBe('P');
  });

  it('is in the last block when the last part is empty, and when a part is all blank', () => {
    expect(home(cursorIn(['I will search.', '']))).toBe('p: I will search.');
    expect(home(cursorIn(['I will search.', ' \n\n ']))).toBe('p: I will search.');
  });

  it('stands alone, in the text of the reply, only after a rule; before the first word the thinking mark stands alone there', () => {
    // R230 item 1: a reply with no part yet has no bubble of its own unless the person's message it answers is the last one.
    const cursor = cursorIn(['x\n\n---'], [say('user', 'q')]);
    expect(cursor.parentElement?.className).toBe('c-msg__md');
    expect(cursor.parentElement?.lastChild).toBe(cursor);
    // Blank text is no word (the owner, 2026-12-19): the mark, alone in the text, and no cursor.
    for (const text of [[], [''], ['  \n\n  ']]) {
      const { log } = mount({ ...EMPTY, messages: [say('user', 'q')], live: live(...text) });
      expect(log.byClass('c-cursor')).toEqual([]);
      const mark = log.byClass('c-thinking')[0];
      expect(mark?.parentElement?.className).toBe('c-msg__md');
      expect(mark?.parentElement?.children).toEqual([mark]);
    }
  });

  it('leaves the block it was in when a new block begins, and goes to the new one', () => {
    const { log, view } = mount({ ...EMPTY, live: live('One') });
    const cursor = log.byClass('c-cursor')[0];
    const first = md(bubble(log, 0)).children[0] as AppElement | undefined;
    view.update({ ...EMPTY, live: live('One\n\nTwo') });
    expect(log.byClass('c-cursor')).toHaveLength(1);
    expect(log.byClass('c-cursor')[0]).toBe(cursor);
    expect(first?.textContent).toBe('One');
    expect(first?.byClass('c-cursor')).toEqual([]);
    expect(cursor?.parentElement?.textContent).toBe('Two');
  });

  it('is the one cursor of the reply at every length of it, none of them in a block that is not its last', () => {
    const text =
      '# T\n\nWords [a](https://a.example/) **b**\n\n- x\n  - y\n\n> q\n\n```\nc\n```\n\n| a |\n|---|\n| 1 |';
    const { log, view } = mount({ ...EMPTY, live: live('') });
    // Before the first character there is no word: the thinking mark stands there, and no cursor (the owner, 2026-12-19).
    expect([log.byClass('c-cursor').length, log.byClass('c-thinking').length]).toEqual([0, 1]);
    for (let end = 1; end <= text.length; end += 1) {
      view.update({ ...EMPTY, live: live(text.slice(0, end)) });
      expect(log.byClass('c-thinking'), `cut at ${String(end)}`).toEqual([]);
      const found = log.byClass('c-cursor');
      expect(found, `cut at ${String(end)}`).toHaveLength(1);
      const last = md(bubble(log, 0)).children.at(-1) as AppElement | undefined;
      const inLast = last === undefined ? true : last === found[0] || last.byClass('c-cursor').length === 1;
      expect(inLast, `cut at ${String(end)}`).toBe(true);
    }
  });
});

describe('what a screen reader is told of the messages', () => {
  it('names each bubble a group, by who wrote it: "You" for the person, "Chat" for the reply and the greeting', () => {
    const { log } = mount({
      ...EMPTY,
      messages: [say('user', 'q'), say('assistant', 'a'), say('unknown', 'u', { id: 'x' })],
      live: { parts: ['w'] },
      waiting: [{ key: 'k', text: 'later', state: 'held' }],
    });
    const named = log.byClass('c-msg').map((b) => [b.getAttribute('role'), b.getAttribute('aria-label')]);
    // R230 item 1: the reply being written stands after the waiting message it answers (it was before it).
    expect(named).toEqual([
      ['group', 'You'],
      ['group', 'Chat'],
      ['group', 'Chat'],
      ['group', 'You'],
      ['group', 'Chat'],
    ]);
    const hello = mount();
    expect(hello.log.byClass('c-msg').map((b) => b.getAttribute('aria-label'))).toEqual(['Chat']);
  });

  it('names the cursor, which is no more hidden from a reader: an image that says Chat is writing', () => {
    const { log } = mount({ ...EMPTY, live: { parts: ['w'] } });
    const cursor = log.byClass('c-cursor')[0];
    expect([
      cursor?.getAttribute('role'),
      cursor?.getAttribute('aria-label'),
      cursor?.hasAttribute('aria-hidden'),
    ]).toEqual(['img', 'Chat is writing', false]);
  });

  it('keeps both avatars hidden from a reader, the person’s icon and the agent’s robot: the bubble is named "You" or "Chat" once', () => {
    const { log } = mount({ ...EMPTY, messages: [say('user', 'q'), say('assistant', 'a')] });
    const avatars = log.byClass('c-msg__avatar');
    expect(avatars).toHaveLength(2);
    expect(avatars.map((a) => a.getAttribute('aria-hidden'))).toEqual(['true', 'true']);
    expect(log.byClass('c-msg').map((b) => [b.getAttribute('aria-label'), avatarOf(b)])).toEqual([
      ['You', 'user'],
      ['Chat', 'robot'],
    ]);
    // Nothing a reader reads says YOU: the word is gone from the avatar, and the svg inside is hidden.
    expect(log.textContent).not.toContain('YOU');
    expect(log.byTag('svg').map((svg) => svg.getAttribute('aria-hidden'))).toEqual(['true', 'true']);
  });

  describe('while a chat is swapped for another', () => {
    const chat = (id: string): ThreadProps => ({
      ...EMPTY,
      messages: [say('user', 'q', { id: `u-${id}` }), say('assistant', 'a', { id: `a-${id}` })],
    });

    it('marks the log busy when a draw replaces the head of it, and clears it at the next frame', () => {
      const { log, view, win } = mount(chat('one'));
      expect(log.getAttribute('aria-busy')).toBe('false');
      view.update(chat('two'));
      expect(log.getAttribute('aria-busy')).toBe('true');
      win.runFrames(16);
      expect(log.getAttribute('aria-busy')).toBe('false');
    });

    it('does not mark it busy for a draw that keeps the head: a message after it, a prompt, a reply', () => {
      const { log, view, win } = mount(chat('one'));
      const next = chat('one');
      view.update({ ...next, messages: [...next.messages, say('user', 'more', { id: 'u2' })] });
      expect(log.getAttribute('aria-busy')).toBe('false');
      view.update({ ...next, waiting: [{ key: 'w', text: 'x', state: 'held' }], live: { parts: ['w'] } });
      win.runFrames(16);
      expect(log.getAttribute('aria-busy')).toBe('true');
      view.update({ ...next, live: { parts: ['w more'] } });
      win.runFrames(32);
      expect(log.getAttribute('aria-busy')).toBe('true');
      view.update(next);
      expect(log.getAttribute('aria-busy')).toBe('false');
    });

    it('marks it busy when older messages are put before the others, and clears it at the next frame', () => {
      const newer = chat('one');
      const { log, view, win } = mount(newer);
      view.update({ ...newer, olderLeftOut: true, messages: [say('user', 'old', { id: 'old' }), ...newer.messages] });
      expect(log.getAttribute('aria-busy')).toBe('true');
      win.runFrames(16);
      expect(log.getAttribute('aria-busy')).toBe('false');
    });

    it('keeps it busy through the frame while a reply is being written, as it was before the swap', () => {
      const { log, view, win } = mount({ ...chat('one'), live: { parts: ['w'] } });
      view.update({ ...chat('two'), live: { parts: ['w'] } });
      win.runFrames(16);
      expect(log.getAttribute('aria-busy')).toBe('true');
    });

    it('asks for one frame for any number of draws before it, and none once the thread is destroyed', () => {
      const { log, view, win } = mount(chat('one'));
      view.update(chat('two'));
      view.update(chat('three'));
      win.runFrames(16);
      expect(log.getAttribute('aria-busy')).toBe('false');
      view.update(chat('four'));
      view.destroy();
      expect(() => {
        win.runFrames(32);
      }).not.toThrow();
    });
  });
});

describe('a re-read of the messages gives new objects of the same data', () => {
  const searched = (id: string, extra: Partial<Message> = {}): Message =>
    say('assistant', 'Yes [2].', {
      id,
      sources: [source(2, 'https://nodejs.org/en/blog')],
      searches: [{ query: 'node 26', at: AT, ok: true, results: 3, sites: 2 }],
      reads: [{ urls: ['https://nodejs.org/en/blog'], at: AT, ok: true, chars: 900, failed: 0 }],
      ...extra,
    });
  const heads = (log: AppElement): AppElement[] => log.byClass('c-toolcall__head');

  it('keeps every piece of the log: the note, the cards, the bubbles, the prompts and the step', () => {
    const full: ThreadProps = {
      messages: [say('user', 'q'), searched('a1')],
      waiting: [
        { key: 'h', text: 'held', state: 'held' },
        { key: 'n', text: 'not sent', state: 'not_sent', reason: 'failed', detail: 'no' },
      ],
      olderLeftOut: true,
      starting: { member: 'chat', phase: 'Loading the model' },
    };
    const { log, view, calls } = mount(full);
    const before = log.children.slice();
    const asked = [calls.search.length, calls.read.length, calls.sources.length, calls.starting.length];
    view.update(structuredClone(full));
    expectSame(log.children, before);
    expect([calls.search.length, calls.read.length, calls.sources.length, calls.starting.length]).toEqual(asked);
  });

  it('keeps a card the person opened open, and focused, and the link that has the focus in a bubble', () => {
    const messages = [say('user', 'q'), searched('a1')];
    const { log, view, win, calls } = mount({ ...EMPTY, messages });
    const [search, read] = heads(log);
    search?.click();
    read?.click();
    read?.focus();
    const before = log.children.slice();
    view.update({ ...EMPTY, messages: structuredClone(messages) });
    expectSame(log.children, before);
    expect([search?.getAttribute('aria-expanded'), read?.getAttribute('aria-expanded')]).toEqual(['true', 'true']);
    expect(win.document.activeElement).toBe(read);
    expect(calls.search).toHaveLength(1);
    const cite = log.byClass('c-cite')[0];
    cite?.focus();
    view.update({ ...EMPTY, messages: structuredClone(messages) });
    expect(win.document.activeElement).toBe(cite);
    expect(calls.sources).toHaveLength(1);
  });

  it('keeps the open card and the reply while words arrive and the saved row of the reply is read again', () => {
    const user = say('user', 'q');
    const row = (): Message =>
      searched('r1', { state: 'answering', sources: [], reads: [], parts: [{ kind: 'text', text: '' }] });
    const { log, view, win } = mount({ ...EMPTY, messages: [user, row()], live: { parts: ['So'] } });
    const [head] = heads(log);
    head?.click();
    head?.focus();
    const writing = bubble(log, 1);
    for (const words of ['So far', 'So far it']) {
      view.update({ ...EMPTY, messages: [structuredClone(user), row()], live: { parts: [words] } });
      expect(heads(log)[0]).toBe(head);
      expect(head?.getAttribute('aria-expanded')).toBe('true');
      expect(win.document.activeElement).toBe(head);
      expect(bubble(log, 1)).toBe(writing);
    }
    expect(md(writing).textContent).toBe('So far it');
    expect(kinds(log)).toEqual(['user', 'search node 26 done', 'agent']);
  });

  it('keeps the cards that stood and their open state when a running reply’s cards grow by one', () => {
    const user = say('user', 'q');
    const search = (query: string) => ({ query, at: AT, ok: true, results: 1, sites: 1 });
    const row = (searches: Search[], reads: Read[] = []): Message =>
      say('assistant', '', { id: 'r1', state: 'answering', searches, reads });
    const read: Read = { urls: ['https://nodejs.org/en/blog'], at: AT, ok: true, chars: 10, failed: 0 };
    const { log, view, win } = mount({ ...EMPTY, messages: [user, row([search('one')])], live: { parts: [] } });
    const [first] = heads(log);
    first?.click();
    first?.focus();
    const card = log.children[1];
    view.update({ ...EMPTY, messages: [user, row([search('one'), search('two')])], live: { parts: ['a'] } });
    expect(kinds(log)).toEqual(['user', 'search one done', 'search two done', 'agent']);
    const second = log.children[2];
    expect(log.children[1]).toBe(card);
    view.update({ ...EMPTY, messages: [user, row([search('one'), search('two')], [read])], live: { parts: ['a b'] } });
    expect(kinds(log)).toEqual([
      'user',
      'search one done',
      'search two done',
      `read ${read.urls.join(' ')} done`,
      'agent',
    ]);
    expect(log.children[1]).toBe(card);
    expect(log.children[2]).toBe(second);
    expect(first?.getAttribute('aria-expanded')).toBe('true');
    expect(win.document.activeElement).toBe(first);
    expect(log.byClass('c-toolcall--open')).toHaveLength(1);
  });

  it('draws a card again when what it was made from changed, and only that card', () => {
    const user = say('user', 'q');
    const one = searched('a1');
    const { log, view, calls } = mount({ ...EMPTY, messages: [user, one] });
    const [search, read] = [log.children[1], log.children[2]];
    const changed = { ...structuredClone(one), searches: one.searches.map((s) => ({ ...s, results: 9 })) };
    view.update({ ...EMPTY, messages: [user, changed] });
    expect(log.children[1]).not.toBe(search);
    expect(log.children[2]).toBe(read);
    expect(calls.search.map((c) => c.search.results)).toEqual([3, 9]);
    expect(calls.read).toHaveLength(1);
  });

  it('draws a read card again when what it was made from changed, and only that card', () => {
    const user = say('user', 'q');
    const one = searched('a1');
    const { log, view, calls } = mount({ ...EMPTY, messages: [user, one] });
    const [search, read] = [log.children[1], log.children[2]];
    const changed = { ...structuredClone(one), reads: one.reads.map((r) => ({ ...r, chars: 1200, failed: 1 })) };
    view.update({ ...EMPTY, messages: [user, changed] });
    expect(log.children[1]).toBe(search);
    expect(log.children[2]).not.toBe(read);
    expect(calls.read.map((c) => [c.read.chars, c.read.failed])).toEqual([
      [900, 0],
      [1200, 1],
    ]);
    expect(calls.search).toHaveLength(1);
  });

  it('draws the bubble again when its words, its sources or its end changed', () => {
    const one = searched('a1');
    const { log, view, calls } = mount({ ...EMPTY, messages: [one] });
    const bubbleBefore = bubble(log, 0);
    view.update({ ...EMPTY, messages: [{ ...structuredClone(one), state: 'stopped' }] });
    expect(bubble(log, 0)).not.toBe(bubbleBefore);
    expect(log.byClass('c-msg__chip--end')).toHaveLength(1);
    expect(calls.sources).toHaveLength(2);
    view.update({ ...EMPTY, messages: [{ ...structuredClone(one), state: 'stopped', sources: [] }] });
    expect(calls.sources).toHaveLength(2);
    expect(log.byClass('c-msg__sources')).toEqual([]);
    expect(md(bubble(log, 0)).textContent).toBe('Yes [2].');
  });
});

describe('what the thread draws for a message of another role', () => {
  it('asks the kit for no card of a message that is not the agent’s, though it carries searches and reads', () => {
    const cards = {
      searches: [{ query: 'q', at: AT, ok: true, results: 1, sites: 1 }],
      reads: [{ urls: ['https://nodejs.org/en/blog'], at: AT, ok: true, chars: 1, failed: 0 }],
    };
    const { log, calls } = mount({
      ...EMPTY,
      messages: [say('user', 'q', { id: 'u', ...cards }), say('unknown', 'x', { id: 'x', ...cards })],
    });
    expect([calls.search, calls.read, calls.sources]).toEqual([[], [], []]);
    expect(log.byClass('c-toolcall')).toEqual([]);
    expect(kinds(log)).toEqual(['user', 'agent']);
  });

  it('writes the text of the person’s own message and of a waiting prompt with the direction its words set', () => {
    const { log } = mount({
      ...EMPTY,
      messages: [say('user', '\u{5e9}\u{5dc}\u{5d5}\u{5dd}')],
      waiting: [{ key: 'w', text: '\u{5e9}\u{5dc}\u{5d5}\u{5dd}', state: 'held' }],
    });
    const paragraphs = log.byTag('p');
    expect(paragraphs).toHaveLength(2);
    expect(paragraphs.map((p) => p.getAttribute('dir'))).toEqual(['auto', 'auto']);
  });
});

describe('prompts waiting to be sent', () => {
  const held = (text = 'a question'): Waiting => ({ key: 'k1', text, state: 'held' });

  it('draws a waiting prompt as the mock does: a user bubble that is waiting, with the chip of what it waits for', () => {
    const live: LiveReply = { parts: ['writing'] };
    const { log } = mount({
      ...EMPTY,
      messages: [say('user', 'q')],
      live,
      waiting: [held('And which is safe for cats?')],
    });
    expect(kinds(log)).toEqual(['user', 'agent', 'waiting']);
    const waiting = bubble(log, 2);
    expect(waiting.byClass('c-msg__chip').map((c) => c.textContent)).toEqual(['Waiting for the reply above']);
    expect(md(waiting).textContent).toBe('And which is safe for cats?');
    expect(avatarOf(waiting)).toBe('user');
  });

  it('puts the chip first in the body, before the text, as the mock does', () => {
    const { log } = mount({ ...EMPTY, waiting: [held()] });
    expect(
      bubble(log, 1)
        .byClass('c-msg__body')[0]
        ?.children.map((c) => c.className),
    ).toEqual(['c-msg__chip', 'c-msg__md']);
  });

  it('says it waits for Chat to start while the team is starting, whatever else is going on', () => {
    const { log } = mount({ ...EMPTY, waiting: [held()], starting: { member: 'chat', phase: 'Loading the model' } });
    expect(log.byClass('c-msg__chip').map((c) => c.textContent)).toEqual(['Waiting for Chat to start']);
  });

  it('says it waits for the reply above when a saved reply is still being written, with no live text yet', () => {
    const { log } = mount({ ...EMPTY, messages: [say('user', 'q'), message('answering')], waiting: [held()] });
    expect(log.byClass('c-msg__chip').map((c) => c.textContent)).toEqual(['Waiting for the reply above']);
  });

  it('says only that it waits to be sent when nothing is being written and nothing is starting', () => {
    const { log } = mount({ ...EMPTY, waiting: [held()] });
    expect(log.byClass('c-msg__chip').map((c) => c.textContent)).toEqual(['Waiting to be sent']);
  });

  it('draws the text of a waiting prompt as the person wrote it: no marks, no link, html as text', () => {
    const { log } = mount({ ...EMPTY, waiting: [held('**x** [y](https://a.example) <script>1</script>')] });
    expect(log.byTag('a')).toEqual([]);
    expect(log.byTag('strong')).toEqual([]);
    expect(log.byTag('script')).toEqual([]);
    expect(md(bubble(log, 1)).textContent).toBe('**x** [y](https://a.example) <script>1</script>');
  });

  it('draws a prompt that was not sent as a waiting bubble with a chip and the error notice of the mock, with its words', () => {
    const notSent: Waiting = {
      key: 'k2',
      text: 'a question',
      state: 'not_sent',
      reason: 'module_off',
      detail: 'Tavily is not set up.',
    };
    const { log } = mount({ ...EMPTY, messages: [say('user', 'q'), say('assistant', 'a')], waiting: [notSent] });
    expect(kinds(log).slice(0, 3)).toEqual(['user', 'agent', 'waiting']);
    expect(
      bubble(log, 2)
        .byClass('c-msg__chip')
        .map((c) => c.textContent),
    ).toEqual(['Not sent']);
    const notice = log.byClass('c-notice--error')[0];
    expect([notice?.getAttribute('role'), notice?.classList.contains('c-notice')]).toEqual(['alert', true]);
    expect(notice?.textContent).toContain('Tavily is not set up.');
    expect(notice?.byClass('c-notice__title').map((t) => t.textContent)).toEqual(['Not sent.']);
    expect(notice?.byClass('c-notice__meta').map((t) => t.textContent)).toEqual(['module_off']);
  });

  it('draws the words of a refusal as the notice, when the prompt was answered with one', () => {
    const refused: Waiting = { key: 'k3', text: 'q', state: 'not_sent', refusal: 'I cannot do that here.' };
    const { log } = mount({ ...EMPTY, waiting: [refused] });
    expect(log.byClass('c-notice--error')[0]?.textContent).toContain('I cannot do that here.');
  });

  it('says that a prompt was not sent even when the server gave no reason and no words', () => {
    const bare: Waiting = { key: 'k4', text: 'q', state: 'not_sent' };
    const { log } = mount({ ...EMPTY, waiting: [bare] });
    expect(log.byClass('c-notice--error')[0]?.textContent).toBe('Not sent.');
  });

  it('draws each waiting prompt once, in order, by its key', () => {
    const { log } = mount({
      ...EMPTY,
      waiting: [
        { key: 'a', text: 'first', state: 'held' },
        { key: 'b', text: 'second', state: 'held' },
      ],
    });
    expect(log.byClass('c-msg--waiting').map((w) => md(w).textContent)).toEqual(['first', 'second']);
  });
});

describe('the starting step', () => {
  const step: LaunchStep = { member: 'chat', phase: 'Loading the model' };

  it('shows a starting step under the waiting bubble, as the last child of the log, made by the kit', () => {
    const { log, calls } = mount({ ...EMPTY, waiting: [{ key: 'k', text: 'q', state: 'held' }], starting: step });
    expect(kinds(log)).toEqual(['agent', 'waiting', 'starting']);
    expect(calls.starting).toEqual([step]);
  });

  it('draws no starting block when there is no step, and the kit is not asked for one', () => {
    const { log, calls } = mount({ ...EMPTY, waiting: [{ key: 'k', text: 'q', state: 'held' }] });
    expect(kinds(log)).toEqual(['agent', 'waiting']);
    expect(calls.starting).toEqual([]);
  });

  it('keeps the starting block last when a reply is written and prompts wait', () => {
    const { log } = mount({
      ...EMPTY,
      messages: [say('user', 'q')],
      live: { parts: ['x'], searching: 's' },
      waiting: [{ key: 'k', text: 'q2', state: 'held' }],
      starting: step,
    });
    expect(kinds(log)).toEqual(['user', 'agent', 'search s running', 'waiting', 'starting']);
  });

  it('takes the starting block away when the step is gone, and asks the kit again for a new step', () => {
    const { log, view, calls } = mount({ ...EMPTY, starting: step });
    expect(kinds(log)).toEqual(['agent', 'starting']);
    view.update(EMPTY);
    expect(kinds(log)).toEqual(['agent']);
    view.update({ ...EMPTY, starting: { member: 'chat', phase: 'Starting the agent' } });
    expect(calls.starting.map((s) => s?.phase)).toEqual(['Loading the model', 'Starting the agent']);
  });

  it('asks the kit again, with the new step, when the phase of the step changed and the member did not', () => {
    const { log, view, calls } = mount({ ...EMPTY, starting: step });
    const first = log.children.at(-1);
    const next: LaunchStep = { member: 'chat', phase: 'Starting the agent' };
    view.update({ ...EMPTY, starting: next });
    expect(calls.starting).toEqual([step, next]);
    expect(log.children.at(-1)).not.toBe(first);
    expect(log.children.at(-1)?.textContent).toBe('starting Starting the agent');
  });

  it('does not ask the kit again for a step that has not changed, so that its bar does not start over', () => {
    const { log, view, calls } = mount({ ...EMPTY, starting: step });
    const first = log.children.at(-1);
    view.update({ ...EMPTY, starting: { ...step } });
    expect(calls.starting).toHaveLength(1);
    expect(log.children.at(-1)).toBe(first);
  });
});

describe('updating the log', () => {
  it('keeps the element of a message that did not change, so that a focused link and an open card stay', () => {
    const sources = [source(2, 'https://nodejs.org/en/blog')];
    const old = say('assistant', 'Yes [2].', { sources });
    const { log, view, win } = mount({ ...EMPTY, messages: [old] });
    const cite = log.byClass('c-cite')[0];
    cite?.focus();
    expect(win.document.activeElement).toBe(cite);
    const before = log.children.slice();
    view.update({
      ...EMPTY,
      messages: [old, say('user', 'next')],
      waiting: [{ key: 'w', text: 'later', state: 'held' }],
    });
    expect(log.children.slice(0, 1)).toEqual(before);
    expect(log.children[0]).toBe(before[0]);
    expect(win.document.activeElement).toBe(cite);
  });

  it('asks the kit once for the cards of a message that did not change, however often the thread is drawn again', () => {
    const saved = message('assistant');
    const { view, calls } = mount({ ...EMPTY, messages: [saved] });
    for (const live of [undefined, { parts: ['a'] }, { parts: ['ab'] }])
      view.update({ ...EMPTY, messages: [saved], live });
    expect(calls.search).toHaveLength(1);
    expect(calls.read).toHaveLength(1);
    expect(calls.sources).toHaveLength(1);
  });

  it('draws a reply again as it grows, in the one element that holds it, and keeps the others', () => {
    const user = say('user', 'q');
    const { log, view } = mount({ ...EMPTY, messages: [user], live: { parts: ['a'] } });
    const [first, writing] = log.children;
    view.update({ ...EMPTY, messages: [user], live: { parts: ['a b'] } });
    expect(log.children[0]).toBe(first);
    expect(log.children[1]).toBe(writing);
    expect(md(log.children[1] as AppElement).textContent).toBe('a b');
    expect(log.children).toHaveLength(2);
  });

  it('keeps the card of a running search while the reply grows', () => {
    const { log, view } = mount({ ...EMPTY, live: { parts: ['a'], searching: 'q' } });
    const card = log.children.at(-1);
    view.update({ ...EMPTY, live: { parts: ['a b'], searching: 'q' } });
    expect(log.children.at(-1)).toBe(card);
    view.update({ ...EMPTY, live: { parts: ['a b'], searching: 'another' } });
    expect(log.children.at(-1)?.textContent).toBe('search another running');
  });

  it('puts older messages first when they are read, without drawing the others again', () => {
    const newer = say('assistant', 'newer', { id: 'n1', seq: 3 });
    const { log, view } = mount({ ...EMPTY, messages: [newer] });
    const before = log.children[0];
    view.update({ ...EMPTY, olderLeftOut: true, messages: [say('user', 'older', { id: 'o1', seq: 2 }), newer] });
    expect(kinds(log)).toEqual(['older-note', 'user', 'agent']);
    expect(log.children[2]).toBe(before);
  });

  it('takes away what is no longer there: a message, a waiting prompt, the note', () => {
    const { log, view } = mount({
      ...EMPTY,
      olderLeftOut: true,
      messages: [say('user', 'q'), say('assistant', 'a')],
      waiting: [{ key: 'w', text: 'later', state: 'held' }],
    });
    expect(kinds(log)).toEqual(['older-note', 'user', 'agent', 'waiting']);
    view.update({ ...EMPTY, messages: [say('user', 'q')] });
    expect(kinds(log)).toEqual(['user']);
    expect(log.children).toHaveLength(1);
  });

  it('draws a message whose object changed again, with its new text', () => {
    const { log, view } = mount({ ...EMPTY, messages: [say('assistant', 'one', { id: 'same' })] });
    view.update({ ...EMPTY, messages: [say('assistant', 'two', { id: 'same' })] });
    expect(md(bubble(log, 0)).textContent).toBe('two');
    expect(log.children).toHaveLength(1);
  });

  it('draws every message of a list that repeats an id, once each', () => {
    const twin = say('assistant', 'twin', { id: 'dup' });
    const { log } = mount({ ...EMPTY, messages: [twin, say('assistant', 'twin', { id: 'dup' })] });
    expect(kinds(log)).toEqual(['agent', 'agent']);
    expect(new Set(log.children).size).toBe(2);
  });

  it('keeps the elements of messages that repeat an id when it is drawn again, each its own', () => {
    const [one, two] = [say('assistant', 'one', { id: 'dup' }), say('assistant', 'two', { id: 'dup' })];
    const { log, view, calls } = mount({ ...EMPTY, messages: [one, two] });
    const before = log.children.slice();
    view.update({ ...EMPTY, messages: [one, two] });
    expect(log.children).toHaveLength(2);
    expect(log.children[0]).toBe(before[0]);
    expect(log.children[1]).toBe(before[1]);
    expect(log.children.map((c) => md(c as AppElement).textContent)).toEqual(['one', 'two']);
    expect(calls.sources).toEqual([]);
  });

  it('empties the log when it is destroyed, and refuses an update after that', () => {
    const { log, view } = mount(reply('hi'));
    view.destroy();
    expect(log.children).toEqual([]);
    expect(() => {
      view.update(EMPTY);
    }).toThrow(/destroyed/u);
    view.destroy();
    expect(log.children).toEqual([]);
  });
});

describe('what the log holds the stylesheet to', () => {
  it('uses no class the mock does not have, and every one it has', () => {
    const MOCK = new Set([
      'c-thread',
      'c-msg',
      'c-msg--agent',
      'c-msg--user',
      'c-msg--waiting',
      'c-msg__avatar',
      'c-msg__avatar--agent',
      'c-msg__avatar--user',
      'c-msg__body',
      'c-msg__md',
      'c-msg__chip',
      'c-msg__chip--end',
      'c-md-ul',
      'c-md-ol',
      'c-cite',
      'c-cursor',
      // The page's own, not the mock's (the owner, 2026-12-19): the thinking mark.
      'c-thinking',
      'c-thinking__dots',
      'c-thinking__words',
      'c-notice',
      'c-notice--quiet',
      'c-notice--error',
      'c-notice__title',
      'c-notice__meta',
      'asha-link-host',
      // what the stub kit makes
      'c-toolcall',
      'c-toolcall--open',
      'c-toolcall__head',
      'c-msg--typing',
      'c-msg__sources',
    ]);
    const { log } = mount({
      ...EMPTY,
      olderLeftOut: true,
      messages: [say('user', 'q'), message('assistant'), message('failed'), message('answering')],
      live: { parts: ['**x** [l](https://a.example/) `c`\n\n- a\n\n1. b\n\n```\nz\n```'], searching: 's' },
      waiting: [
        { key: 'a', text: 'w', state: 'held' },
        { key: 'b', text: 'n', state: 'not_sent', reason: 'failed', detail: 'no' },
      ],
      starting: { member: 'm', phase: 'p' },
    });
    const used = new Set(
      [log, ...log.descendants()].flatMap((node) => node.classList.value.split(' ').filter((c) => c !== '')),
    );
    expect([...used].filter((c) => !MOCK.has(c))).toEqual([]);
  });
});

describe('what the thread draws from the saved messages of the wire fixture', () => {
  it('draws each message of the fixture without an error, and every address on it only as a link by the kit', () => {
    const keys = ['assistant', 'failed', 'answering', 'stopped', 'redirected', 'unknownKind'];
    const messages = keys.map(message);
    const { log } = mount({ ...EMPTY, messages });
    expect(log.byTag('a').every((a) => /^https:\/\//u.test(a.getAttribute('href') ?? ''))).toBe(true);
    expect(log.byTag('a').every((a) => a.getAttribute('rel') === 'noopener noreferrer')).toBe(true);
  });

  it('draws the saved message with sources 1 and 3 so that [1] and [3] are links and [2] would not be', () => {
    const { log } = mount({ ...EMPTY, messages: [message('failed')] });
    expect(log.byClass('c-cite').map((a) => [a.textContent, a.getAttribute('href')])).toEqual([
      ['[1]', 'https://nodejs.org/api/permissions.html'],
      ['[3]', 'https://example.com/changelog'],
    ]);
  });

  it('draws the message that has a part of a kind it does not know, with the text of that part and no error', () => {
    const { log } = mount({ ...EMPTY, messages: [message('unknownKind')] });
    expect(md(bubble(log, 0)).children.map((c) => c.textContent)).toEqual(['a', 'A table', 'b']);
  });
});
