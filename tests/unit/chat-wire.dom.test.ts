// The Chat page's decoders of what its server sends (docs/plans/chat.md, Part 3), held to
// tests/fixtures/chat/wire.json, the one witness the image's shapes share: every key of it decodes to itself, a message
// has `parts` and no `text`, a part of a kind the page does not know is kept (as its kind and its text) and a message
// of a role it does not know is kept as `unknown`, an address is passed on as text for link() to judge, and nothing a
// server sends makes a decoder throw. It is a DOM test only because shapes.ts names the DOM's types for the views'
// contracts.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { el } from '../../modules/app_chat/src/dom.js';
import {
  readEvent,
  readList,
  readMessage,
  readPage,
  readSession,
  readUsage,
  textOf,
  type ComposerOn,
  type ComposerProps,
  type ListOn,
  type ListProps,
  type LiveReply,
  type Message,
  type MessageState,
  type Part,
  type Read,
  type Search,
  type Session,
  type Source,
  type ThreadKit,
  type ThreadProps,
  type View,
  type Waiting,
} from '../../modules/app_chat/src/shapes.js';
import { AppWindow } from '../fixtures/apps/app-dom.js';

type Fields = Record<string, unknown>;
const wire = JSON.parse(
  readFileSync(join(import.meta.dirname, '..', 'fixtures', 'chat', 'wire.json'), 'utf8'),
) as Fields;

const CHAT = 'c1-ab_9';
const AT = '2026-12-16T10:00:00.000Z';
/** The fixture's own figures: the assistant's `seq`, the usedAt of its chat in ms, and the usage it shows. */
const ASSISTANT_SEQ = 2;
const THIRD_SEQ = 3;
const USED_AT_MS = 1797415200000;
const USED = 120000;
const LIMIT = 7340032;
/** A number where a text belongs, a number that is not whole, and a number that is whole but not a count. */
const NUMBER = 7;
const FRACTION = 1.5;
/** The longest chat id the image serves, and one more. */
const LONGEST_ID = 64;
const TOO_LONG_ID = LONGEST_ID + 1;
/** Entries past what the image keeps in one message, and a text far past what it keeps in a title. */
const MANY_SOURCES = 9;
const MANY_SEARCHES = 6;
const MANY_READS = 4;
/** More parts than the image keeps in one message (16). */
const MANY_PARTS = 17;
const LONG_TEXT = 5000;
/** The failed read of the fixture, the address a page came under, and the size of a part a widget may be (32 KB). */
const FAILED_URLS = 2;
const CAME_FROM = 'https://nodejs.org/en/blog';
const WIDGET_BYTES = 32_768;

/** A member of the fixture, which this file owns. */
const part = (name: string): unknown => wire[name];
/** A copy of a member of the fixture, to break one field of. */
const copy = (name: string): Fields => JSON.parse(JSON.stringify(wire[name])) as Fields;
/** `base` with the fields of `change` written over it. */
const changed = (base: Fields, change: Fields): Fields => ({ ...base, ...change });
/** `value` as each of `values` reads it: the pair of the case and what came of it, so a failure names the case. */
const answers = <T>(values: readonly unknown[], read: (value: unknown) => T | undefined): [unknown, T | undefined][] =>
  values.map((value) => [value, read(value)]);
/** What `answers` is when every case is refused. */
const refused = (values: readonly unknown[]): [unknown, undefined][] => values.map((value) => [value, undefined]);

describe('the wire fixture', () => {
  it('holds exactly the keys this file decodes', () => {
    expect(Object.keys(wire)).toEqual([
      'session',
      'user',
      'assistant',
      'list',
      'page',
      'pageMore',
      'events',
      'unknownKind',
      'textOf',
      'busy',
      'failed',
      'answering',
      'stopped',
      'redirected',
      'listLast',
      'listEmpty',
      'pageEmpty',
    ]);
  });

  it('shapes decode every key of wire.json exactly', () => {
    expect(readSession(part('session'))).toStrictEqual(part('session'));
    expect(readMessage(part('user'))).toStrictEqual(part('user'));
    expect(readMessage(part('assistant'))).toStrictEqual(part('assistant'));
    expect(readList(part('list'))).toStrictEqual(part('list'));
    expect(readPage(part('page'))).toStrictEqual(part('page'));
    expect(readPage(part('pageMore'))).toStrictEqual(part('pageMore'));
    expect((part('events') as unknown[]).map(readEvent)).toStrictEqual(part('events'));
    expect(readUsage((part('list') as { usage: unknown }).usage)).toStrictEqual({ bytes: USED, limit: LIMIT });
  });

  it('shapes decode the values the easy keys leave out, each exactly: a busy chat, a failed, an answering and a stopped reply, a source and a read that came under another address, and the lists and the page that are empty or last', () => {
    expect(readSession(part('busy'))).toStrictEqual(part('busy'));
    ['failed', 'answering', 'stopped', 'redirected'].forEach((name) => {
      expect(readMessage(part(name))).toStrictEqual(part(name));
    });
    expect(readList(part('listLast'))).toStrictEqual(part('listLast'));
    expect(readList(part('listEmpty'))).toStrictEqual(part('listEmpty'));
    expect(readPage(part('pageEmpty'))).toStrictEqual(part('pageEmpty'));
  });

  it('each of those keys holds the value it is there for, so that a decoder that fixes it to its easy one fails: a flag that is true, a state that is not done, a count that is not zero', () => {
    const busy = readSession(part('busy'));
    const failed = readMessage(part('failed'));
    const redirected = readMessage(part('redirected'));
    expect([busy?.answering, busy?.olderLeftOut]).toEqual([true, true]);
    expect([
      failed?.state,
      failed?.interrupted,
      failed?.searches[0]?.ok,
      failed?.reads[0]?.ok,
      failed?.reads[0]?.failed,
    ]).toEqual(['failed', true, false, false, FAILED_URLS]);
    expect(failed?.sources.map((source) => [source.n, source.published])).toEqual([
      [1, '2026-12-15T09:30:00.000Z'],
      [THIRD_SEQ, undefined],
    ]);
    expect([readMessage(part('answering'))?.state, readMessage(part('answering'))?.parts]).toEqual(['answering', []]);
    expect(readMessage(part('stopped'))?.state).toBe('stopped');
    expect([redirected?.sources[0]?.cameFrom, redirected?.reads[0]?.cameFrom]).toEqual([CAME_FROM, CAME_FROM]);
    expect(
      (part('events') as { state?: string }[]).flatMap((event) => (event.state === undefined ? [] : [event.state])),
    ).toEqual(['done', 'answering', 'stopped', 'failed']);
    expect([
      readList(part('listLast'))?.next,
      readList(part('listEmpty'))?.sessions,
      readPage(part('pageEmpty'))?.messages,
    ]).toEqual([undefined, [], []]);
  });

  it('a message carries parts and no text: the old shape, a text and no parts, is refused', () => {
    expect(Object.keys(part('assistant') as Message)).not.toContain('text');
    const without = Object.entries(copy('assistant')).filter(([name]) => name !== 'parts');
    const old: Fields = { ...Object.fromEntries(without), text: 'Mostly the permission model [2].' };
    const parts = [
      { parts: 'Mostly the permission model [2].' },
      { parts: { kind: 'text', text: 'x' } },
      { parts: null },
    ].map((change) => changed(copy('assistant'), change));
    expect(answers([old, ...parts], readMessage)).toEqual(refused([old, ...parts]));
  });

  it('list.next is the usedAt in ms, a dot and the id', () => {
    const list = readList(part('list'));
    const last = list?.sessions.at(-1);
    expect(list?.next).toBe(`${String(Date.parse(last?.usedAt ?? ''))}.${last?.id ?? ''}`);
    expect(list?.next).toBe(`${String(USED_AT_MS)}.${CHAT}`);
  });

  it('readList and readPage decode list, page, pageMore', () => {
    const list = readList(part('list'));
    expect([list?.sessions.map((s) => s.id), list?.next, list?.usage]).toEqual([
      [CHAT],
      `${String(USED_AT_MS)}.${CHAT}`,
      { bytes: USED, limit: LIMIT },
    ]);
    const page = readPage(part('page'));
    expect([page?.messages.map((m) => [m.id, m.seq]), page !== undefined && 'next' in page]).toEqual([
      [
        ['m-02', ASSISTANT_SEQ],
        ['m-01', 1],
      ],
      false,
    ]);
    const more = readPage(part('pageMore'));
    expect([more?.messages.map((m) => m.seq), more?.next]).toEqual([[ASSISTANT_SEQ], ASSISTANT_SEQ]);
  });

  it('a part of an unknown kind is kept as its kind and its text and is no text part, and the rest decodes (unknownKind)', () => {
    const decoded = readMessage(part('unknownKind'));
    // A text part's call is kept (R191); a part of another kind holds none, so one there goes nowhere.
    expect(decoded?.parts).toStrictEqual([
      { kind: 'text', text: 'a', call: '00f067aa0ba902b7' },
      { kind: 'widget', text: 'A table' },
      { kind: 'text', text: 'b' },
    ]);
    expect(textOf(decoded?.parts ?? [])).toBe('a\n\nb');
    expect(decoded).toMatchObject({ id: 'm-03', seq: THIRD_SEQ, role: 'assistant', state: 'done' });
  });

  it('textOf matches the textOf cases, and leaves out a part that is not text', () => {
    const cases = part('textOf') as { parts: Part[]; text: string }[];
    expect(cases.map((each) => textOf(each.parts))).toEqual(cases.map((each) => each.text));
    expect(textOf([{ kind: 'widget', text: 'A table' }, { kind: 'text', text: 'x' }, { kind: 'text' }])).toBe('x');
  });
});

describe('what a decoder refuses', () => {
  it('a text part with no text, or a part with no kind, refuses the message', () => {
    const broken: unknown[] = [
      { kind: 'text' },
      { kind: 'text', text: NUMBER },
      { kind: 'text', text: null },
      { text: 'no kind' },
      { kind: NUMBER, text: 'x' },
      { kind: null },
      'text',
      null,
      [],
    ];
    const messages = broken.map((one) => changed(copy('assistant'), { parts: [{ kind: 'text', text: 'ok' }, one] }));
    expect(answers(messages, readMessage)).toEqual(refused(messages));
  });

  it('an unsorted source list, a repeated n or a fifth state is refused', () => {
    const source = (n: number): Fields => ({ n, title: `t${String(n)}`, url: 'https://a.example', excerpt: '' });
    const withSources = (...ns: number[]): Fields => changed(copy('assistant'), { sources: ns.map(source) });
    const three = [1, THIRD_SEQ, MANY_SOURCES];
    expect(readMessage(withSources(...three))?.sources.map((s) => s.n)).toEqual(three);
    const out = [
      withSources(ASSISTANT_SEQ, 1),
      withSources(1, 1),
      withSources(1, THIRD_SEQ, ASSISTANT_SEQ),
      withSources(0),
      withSources(-1),
      withSources(FRACTION),
    ];
    expect(answers(out, readMessage)).toEqual(refused(out));
    const states = ['answering', 'done', 'stopped', 'failed'];
    expect(states.map((state) => readMessage(changed(copy('assistant'), { state }))?.state)).toEqual(states);
    const fifth = ['paused', 'DONE', '', null, NUMBER, undefined].map((state) => changed(copy('assistant'), { state }));
    expect(answers(fifth, readMessage)).toEqual(refused(fifth));
    const event = { t: 'message', chat: CHAT, id: 'm-02', seq: ASSISTANT_SEQ, state: 'paused' };
    expect(readEvent(event)).toBeUndefined();
  });

  it('a role that is no string, a seq that is not a whole number above zero, a time that is none and an interrupted that is no boolean are refused', () => {
    const out = [
      { role: undefined },
      { role: null },
      { role: NUMBER },
      { role: ['user'] },
      { role: { user: true } },
      { seq: 0 },
      { seq: -1 },
      { seq: FRACTION },
      { seq: '2' },
      { at: 'yesterday' },
      { at: USED_AT_MS },
      { id: '' },
      { id: NUMBER },
      { interrupted: 'true' },
      { interrupted: 1 },
      { interrupted: null },
      { conversation: NUMBER },
      { sources: {} },
      { searches: [{ query: 'q' }] },
      { reads: [{ urls: ['https://a.example', NUMBER], at: AT, ok: true, chars: 1, failed: 0 }] },
    ].map((change) => changed(copy('assistant'), change));
    expect(answers(out, readMessage)).toEqual(refused(out));
  });

  it('a session, a usage and the two answers refuse a wrong type, a chat id that is not a chat’s and a limit of zero', () => {
    const sessions = [
      { id: 'a/b' },
      { id: '..' },
      { id: '' },
      { id: 'c'.repeat(TOO_LONG_ID) },
      { id: 'a b' },
      { title: NUMBER },
      { createdAt: 'x' },
      { usedAt: undefined },
      { messages: -1 },
      { messages: FRACTION },
      { answering: 'no' },
      { olderLeftOut: 0 },
    ].map((change) => changed(copy('session'), change));
    expect(answers(sessions, readSession)).toEqual(refused(sessions));
    const longest = 'c'.repeat(LONGEST_ID);
    expect(readSession(changed(copy('session'), { id: longest }))).toMatchObject({ id: longest });
    const usages = [
      { bytes: -1, limit: LIMIT },
      { bytes: FRACTION, limit: LIMIT },
      { bytes: 1, limit: 0 },
      { bytes: '1', limit: LIMIT },
      { bytes: 1 },
      {},
    ];
    expect(answers(usages, readUsage)).toEqual(refused(usages));
    expect(readUsage({ bytes: 0, limit: 1 })).toStrictEqual({ bytes: 0, limit: 1 });
    const lists = [
      changed(copy('list'), { next: '' }),
      changed(copy('list'), { next: NUMBER }),
      changed(copy('list'), { usage: undefined }),
      changed(copy('list'), { sessions: [{ id: 'a/b' }] }),
    ];
    expect(answers(lists, readList)).toEqual(refused(lists));
    const pages = [
      changed(copy('page'), { next: 0 }),
      changed(copy('page'), { next: '2' }),
      changed(copy('page'), { messages: undefined }),
    ];
    expect(answers(pages, readPage)).toEqual(refused(pages));
  });

  it('a time is the image’s form, 24 characters of ISO 8601 in UTC, and not what a browser’s Date.parse takes in its own way', () => {
    const accepted = ['2026-12-16T10:00:00.000Z', '1999-01-01T00:00:00.000Z'];
    const refusedTimes = [
      '1',
      '2026',
      '12/16/2026',
      'Dec 16 2026',
      '2026-12-16',
      '2026-12-16T10:00:00Z',
      '2026-12-16T10:00:00.000+00:00',
      '2026-12-16T10:00:00.000',
      '2026-12-16 10:00:00.000Z',
      '2026-13-16T10:00:00.000Z',
      '2026-12-16T25:00:00.000Z',
      ' 2026-12-16T10:00:00.000Z',
      '2026-12-16T10:00:00.000Z\n',
      '\u{ff12}026-12-16T10:00:00.000Z',
    ];
    const sessionAt = (at: unknown): Session | undefined => readSession(changed(copy('session'), { createdAt: at }));
    expect(accepted.map((at) => sessionAt(at)?.createdAt)).toEqual(accepted);
    expect(answers(refusedTimes, sessionAt)).toEqual(refused(refusedTimes));
    expect(answers(refusedTimes, (at) => readMessage(changed(copy('assistant'), { at })))).toEqual(
      refused(refusedTimes),
    );
    const search = (at: unknown): unknown =>
      readMessage(changed(copy('assistant'), { searches: [{ query: 'q', at, ok: true, results: 1, sites: 1 }] }));
    expect(answers(refusedTimes, search)).toEqual(refused(refusedTimes));
  });

  it('a count is a whole number from zero up, and minus zero is none, for it would be shown as -0', () => {
    const negativeZero = JSON.parse('-0') as number;
    expect(Object.is(negativeZero, -0)).toBe(true);
    const usages = [
      { bytes: negativeZero, limit: LIMIT },
      { bytes: 0, limit: negativeZero },
    ];
    expect(answers(usages, readUsage)).toEqual(refused(usages));
    expect(readUsage({ bytes: 0, limit: 1 })).toStrictEqual({ bytes: 0, limit: 1 });
    const sessions = [{ messages: negativeZero }].map((change) => changed(copy('session'), change));
    expect(answers(sessions, readSession)).toEqual(refused(sessions));
    const reads = changed(copy('assistant'), {
      reads: [{ urls: [], at: AT, ok: true, chars: negativeZero, failed: 0 }],
    });
    const searches = changed(copy('assistant'), {
      searches: [{ query: 'q', at: AT, ok: true, results: 0, sites: negativeZero }],
    });
    expect(answers([reads, searches], readMessage)).toEqual(refused([reads, searches]));
  });

  it('one member that cannot be read refuses the whole list or page, never a conversation with a gap in it', () => {
    const page = copy('page') as { messages: unknown[] };
    const list = copy('list') as { sessions: unknown[] };
    const pages = [{ id: 'm-00', seq: 0 }, undefined, 'm'].map((one) =>
      changed(page, { messages: [...page.messages, one] }),
    );
    const lists = [NUMBER, undefined, {}].map((one) => changed(list, { sessions: [...list.sessions, one] }));
    expect([answers(pages, readPage), answers(lists, readList)]).toEqual([refused(pages), refused(lists)]);
  });

  it('an unknown event t decodes to undefined, and so does a known one that is not whole', () => {
    const unknown = [
      { t: 'typing', chat: CHAT },
      { t: 'SESSION', session: part('session') },
      { t: '' },
      { t: NUMBER },
      { t: 'constructor' },
      { t: '__proto__' },
      { t: 'hasOwnProperty' },
      { t: 'toString' },
      {},
    ];
    expect(answers(unknown, readEvent)).toEqual(refused(unknown));
    const message = { t: 'message', chat: CHAT, id: 'm-02', seq: ASSISTANT_SEQ, state: 'done' };
    expect(readEvent(message)).toStrictEqual(message);
    const notWhole = [
      changed(message, { chat: 'a/b' }),
      changed(message, { chat: undefined }),
      changed(message, { id: '' }),
      changed(message, { seq: 0 }),
      changed(message, { state: 'paused' }),
      { t: 'deleted', id: '../x' },
      { t: 'deleted' },
      { t: 'usage', usage: { bytes: 1, limit: 0 } },
      { t: 'session', session: { id: CHAT } },
    ];
    expect(answers(notWhole, readEvent)).toEqual(refused(notWhole));
  });
});

describe('what a later server may send and the page keeps', () => {
  it('a message of a role the page does not know is kept as role unknown, with its parts and the rest, and never refuses the page', () => {
    const roles = ['system', 'tool', 'Assistant', 'USER', '', 'x'.repeat(LONG_TEXT)];
    const messages = roles.map((role) => changed(copy('assistant'), { role }));
    const decoded = messages.map((message) => readMessage(message));
    expect(decoded.map((one) => one?.role)).toEqual(roles.map(() => 'unknown'));
    expect(decoded.map((one) => textOf(one?.parts ?? []))).toEqual(roles.map(() => 'Mostly the permission model [2].'));
    expect(decoded.map((one) => [one?.id, one?.seq, one?.state])).toEqual(
      roles.map(() => ['m-02', ASSISTANT_SEQ, 'done']),
    );
    const page = readPage(
      changed(copy('page'), { messages: [...(copy('page') as { messages: unknown[] }).messages, messages[0]] }),
    );
    expect(page?.messages.map((one) => one.role)).toEqual(['assistant', 'user', 'unknown']);
    expect(['user', 'assistant'].map((role) => readMessage(changed(copy('assistant'), { role }))?.role)).toEqual([
      'user',
      'assistant',
    ]);
  });

  it('interrupted is a boolean, and only true is kept: false decodes as no field, and a chat holding one is opened', () => {
    const states = [true, false, undefined].map((interrupted) =>
      readMessage(changed(copy('assistant'), { interrupted })),
    );
    expect(states.map((one) => one !== undefined && 'interrupted' in one)).toEqual([true, false, false]);
    expect(states[0]?.interrupted).toBe(true);
    expect(states[1]).toStrictEqual(part('assistant'));
    const page = readPage(changed(copy('page'), { messages: [changed(copy('assistant'), { interrupted: false })] }));
    expect(page?.messages).toStrictEqual([part('assistant')]);
  });

  it('a part of a kind the page does not know is kept as its kind and its text, whatever else it holds, and never a text part', () => {
    const parts = [
      { kind: 'widget', text: 'A table', id: 'w1', data: { rows: [1, 2] } },
      { kind: 'widget' },
      { kind: 'widget', text: NUMBER },
      { kind: 'widget', text: null },
      { kind: 'widget', text: '' },
      { kind: '', text: 'no name' },
      { kind: 'k'.repeat(LONG_TEXT), text: 'long kind' },
      { kind: 'TEXT', text: 'case' },
      { kind: 'constructor', text: 'inherited name' },
    ];
    const decoded = readMessage(changed(copy('assistant'), { parts }));
    expect(decoded?.parts).toStrictEqual([
      { kind: 'widget', text: 'A table' },
      { kind: 'widget' },
      { kind: 'widget' },
      { kind: 'widget' },
      { kind: 'widget', text: '' },
      { kind: '', text: 'no name' },
      { kind: 'k'.repeat(LONG_TEXT), text: 'long kind' },
      { kind: 'TEXT', text: 'case' },
      { kind: 'constructor', text: 'inherited name' },
    ]);
    expect(textOf(decoded?.parts ?? [])).toBe('');
    const only = readMessage(changed(copy('assistant'), { parts: [parts[0]] }));
    expect(only?.parts).toHaveLength(1);
  });

  it('a part of an unknown kind that carries 32 KB, a widget’s size, comes through whole, as does one of 16 such parts: no limit is the page’s', () => {
    const body = '"quoted" \\ line\n\u{20ac}\u{1f600} '.repeat(WIDGET_BYTES).slice(0, WIDGET_BYTES);
    const kinds = ['widget', 'a2ui', 'x'];
    const parts = kinds.map((kind) => ({ kind, text: body, extra: body }));
    const decoded = readMessage(changed(copy('assistant'), { parts }));
    expect(decoded?.parts).toStrictEqual(kinds.map((kind) => ({ kind, text: body })));
    expect(decoded?.parts.map((one) => one.text?.length)).toEqual(kinds.map(() => WIDGET_BYTES));
    const many = Array.from({ length: MANY_PARTS }, () => ({ kind: 'widget', text: body }));
    expect(readMessage(changed(copy('assistant'), { parts: many }))?.parts).toStrictEqual(many);
    const wholePage = readPage(changed(copy('page'), { messages: [changed(copy('assistant'), { parts: many })] }));
    expect(wholePage?.messages[0]?.parts.map((one) => one.text)).toEqual(many.map(() => body));
  });

  it('cameFrom of a source and of a read is kept when it is a string, at any length, and dropped, with the source and the read kept, when it is anything else', () => {
    const redirected = copy('redirected') as Fields & { sources: Fields[]; reads: Fields[] };
    const withFrom = (cameFrom: unknown): Message | undefined =>
      readMessage(
        changed(copy('redirected'), {
          sources: redirected.sources.map((source) => ({ ...source, cameFrom })),
          reads: redirected.reads.map((read) => ({ ...read, cameFrom })),
        }),
      );
    const long = `https://a.example/${'p'.repeat(LONG_TEXT)}`;
    const kept = [CAME_FROM, long, ''].map(withFrom);
    expect(kept.map((one) => [one?.sources[0]?.cameFrom, one?.reads[0]?.cameFrom])).toEqual(
      [CAME_FROM, long, ''].map((from) => [from, from]),
    );
    const wrong = [NUMBER, null, true, ['https://a.example'], { href: 'https://a.example' }, undefined].map(withFrom);
    expect(wrong.map((one) => one?.sources.length)).toEqual(wrong.map(() => 1));
    expect(wrong.map((one) => one?.reads.length)).toEqual(wrong.map(() => 1));
    expect(
      wrong.map((one) => [
        one?.sources[0] !== undefined && 'cameFrom' in one.sources[0],
        one?.reads[0] !== undefined && 'cameFrom' in one.reads[0],
      ]),
    ).toEqual(wrong.map(() => [false, false]));
    expect(wrong[0]?.sources[0]).toMatchObject({ n: 1, url: 'https://nodejs.org/blog' });
  });
});

describe('what a decoder passes on and leaves out', () => {
  it('a field it does not know goes nowhere, in every object it reads', () => {
    const extra = { surprise: 1, nested: { deep: true } };
    const assistant = copy('assistant') as Fields & {
      parts: object[];
      sources: object[];
      searches: object[];
      reads: object[];
    };
    const more = <T extends object>(each: T): T & typeof extra => ({ ...each, ...extra });
    const noisy = {
      ...more(assistant),
      parts: assistant.parts.map(more),
      sources: assistant.sources.map(more),
      searches: assistant.searches.map(more),
      reads: assistant.reads.map(more),
    };
    expect(readMessage(noisy)).toStrictEqual(part('assistant'));
    expect(readSession(more(copy('session')))).toStrictEqual(part('session'));
    expect(readUsage(more({ bytes: 1, limit: ASSISTANT_SEQ }))).toStrictEqual({ bytes: 1, limit: ASSISTANT_SEQ });
    expect(readList(more(copy('list')))).toStrictEqual(part('list'));
    expect(readPage(more(copy('page')))).toStrictEqual(part('page'));
    expect(readEvent(more({ t: 'deleted', id: CHAT }))).toStrictEqual({ t: 'deleted', id: CHAT });
  });

  it('a field is read from the object itself, never from what it inherits', () => {
    const inheriting = [
      Object.create(part('session') as Session) as unknown,
      Object.create(part('assistant') as Message) as unknown,
      Object.create({ t: 'deleted', id: CHAT }) as unknown,
    ];
    expect([readSession, readMessage, readEvent].map((read, i) => read(inheriting[i]))).toEqual([
      undefined,
      undefined,
      undefined,
    ]);
  });

  it('a limit that is the image’s is not the page’s: a longer title and more entries than it keeps decode as they are', () => {
    const long = 'x'.repeat(LONG_TEXT);
    expect(readSession(changed(copy('session'), { title: long }))?.title).toBe(long);
    const entry = (n: number): Fields => ({ n, title: long, url: 'https://a.example/', excerpt: long });
    const assistant = part('assistant') as Message;
    const decoded = readMessage(
      changed(copy('assistant'), {
        sources: Array.from({ length: MANY_SOURCES }, (_, i) => entry(i + 1)),
        searches: Array.from({ length: MANY_SEARCHES }, () => assistant.searches[0]),
        reads: Array.from({ length: MANY_READS }, () => assistant.reads[0]),
      }),
    );
    expect([decoded?.sources.length, decoded?.searches.length, decoded?.reads.length]).toEqual([
      MANY_SOURCES,
      MANY_SEARCHES,
      MANY_READS,
    ]);
  });

  it('an address is passed on as the text it is, a backslash and all, for link() to judge', () => {
    const url = 'https://a.example/x?q=a\\b#c\\d';
    const urls = [url, 'javascript:alert(1)', 'not an address'];
    const decoded = readMessage(
      changed(copy('assistant'), {
        sources: [{ n: 1, title: 't', url, excerpt: 'e' }],
        reads: [{ urls, at: AT, ok: false, chars: 0, failed: urls.length }],
      }),
    );
    expect(decoded?.sources[0]?.url).toBe(url);
    expect(decoded?.reads[0]?.urls).toEqual(urls);
  });
});

describe('a decoder never throws', () => {
  const sparse: unknown[] = [];
  sparse[1] = 1;
  const junk: [string, unknown][] = [
    ['undefined', undefined],
    ['null', null],
    ['zero', 0],
    ['NaN', Number.NaN],
    ['a string', 'text'],
    ['the string of a message', JSON.stringify(wire['assistant'])],
    ['true', true],
    ['a bigint', BigInt(1)],
    ['a symbol', Symbol('s')],
    ['a function', () => 1],
    ['an empty array', []],
    ['an array of arrays', [[], [[]]]],
    ['a sparse array', sparse],
    ['an empty object', {}],
    ['an object with no prototype', Object.create(null) as unknown],
    ['an own __proto__', JSON.parse('{"__proto__":{"t":"deleted","id":"c1"},"id":"c1"}') as unknown],
    ['a date', new Date(0)],
    ['a map', new Map([['t', 'deleted']])],
  ];
  const decoders = [readSession, readMessage, readEvent, readUsage, readList, readPage];

  it.each(junk)('%s is undefined to every decoder', (_name, value) => {
    expect(decoders.map((read) => read(value))).toEqual(decoders.map(() => undefined));
  });

  it('a hole after a good member of a list of sessions, messages, sources or parts is refused, as a value is', () => {
    /** The list `of` the member, made one longer so that its last place is a hole, which `map` and `every` pass by. */
    const holed = (member: unknown): unknown[] => {
      const all = [member];
      all.length += 1;
      return all;
    };
    const assistant = copy('assistant') as Fields & { parts: unknown[]; sources: unknown[] };
    expect([
      readList(changed(copy('list'), { sessions: holed(part('session')) })),
      readPage(changed(copy('page'), { messages: holed(part('assistant')) })),
      readMessage(changed(copy('assistant'), { sources: holed(assistant.sources[0]) })),
      readMessage(changed(copy('assistant'), { parts: holed(assistant.parts[0]) })),
    ]).toEqual([undefined, undefined, undefined, undefined]);
  });
});

describe('the types the views hand one another', () => {
  const doc = new AppWindow().document.asDocument();
  const assistant = part('assistant') as Message;

  it('a thread is handed the team’s starting step and a waiting message, and its kit draws the step, or the block with none', () => {
    const state: MessageState = assistant.state;
    const source: Source | undefined = assistant.sources[0];
    const search: Search | undefined = assistant.searches[0];
    const read: Read | undefined = assistant.reads[0];
    const waiting = {
      key: 'm-0',
      text: 'Hello',
      state: 'not_sent',
      reason: 'timeout',
      detail: 'late',
    } satisfies Waiting;
    const live = { parts: ['one', 'two'], searching: 'Node 26', reading: 2, thinking: true } satisfies LiveReply;
    const thread = {
      messages: [assistant],
      live,
      waiting: [waiting],
      olderLeftOut: false,
      starting: { member: 'chat', phase: 'Loading the model' },
    } satisfies ThreadProps;
    const kit: ThreadKit = {
      search: (d, s) => el(d, 'div', 'c-search', s.query),
      read: (d, r) => el(d, 'div', 'c-read', r.urls.join(' ')),
      reading: (d, pages) => el(d, 'div', 'c-reading', String(pages)),
      sources: (d, items) => el(d, 'div', 'c-sources', items.map((item) => item.title).join(', ')),
      starting: (d, step) => el(d, 'div', 'c-starting', step?.phase ?? ''),
    };
    expect([state, source?.n, search?.query, read?.chars]).toEqual(['done', 2, 'Node 26 release notes', 6240]);
    expect(kit.starting(doc, thread.starting).textContent).toBe('Loading the model');
    expect(kit.starting(doc).textContent).toBe('');
    expect(kit.sources(doc, assistant.sources).textContent).toBe('Release notes');
  });

  it('the list and the composer take their props and their handlers, and a view is updated with new props', () => {
    const list = readList(part('list'));
    const props = {
      sessions: list?.sessions ?? [],
      openId: CHAT,
      collapsed: false,
      room: 'wide',
      drawerOpen: false,
      locked: 'starting',
    } satisfies ListProps;
    const opened: string[] = [];
    const on: ListOn = {
      open: (id) => opened.push(id),
      newChat: () => undefined,
      rename: () => Promise.resolve(true),
      remove: () => undefined,
      collapse: () => undefined,
      showChats: () => undefined,
      closeDrawer: () => undefined,
    };
    on.open(props.openId);
    const sent: string[] = [];
    const composer: ComposerOn = { send: (text) => sent.push(text), stop: () => undefined, retire: () => undefined };
    composer.send('Hello');
    const seen: ComposerProps[] = [];
    const view: View<ComposerProps> = { update: (next) => seen.push(next), destroy: () => undefined };
    view.update({ busy: true, putBack: { text: 'Hel', n: 1 }, locked: 'stopped', notice: 'Not running' });
    expect([opened, sent, seen.map((p) => [p.busy, p.putBack?.text, p.locked])]).toEqual([
      [CHAT],
      ['Hello'],
      [[true, 'Hel', 'stopped']],
    ]);
  });
});
