// The Chat page's tool cards, its row of sources and the block it shows while the team starts (docs/plans/chat.md,
// Part 3): a search and a read as the mock draws them (running, done, found nothing, failed, each opening and closing on
// its head in both engines, and each head saying by its state what happened and no more than its record holds), the
// sources as pills that link to the saved address through the kit's link() alone and are its number and its host, never
// a page's own words, the addresses a read was asked for as text and never as links, and the starting block with the
// daemon's phase and a bar that counts nothing. On the apps' fake DOM (tests/fixtures/apps/app-dom.ts) in its strict window.

import { afterEach, describe, expect, it, vi } from 'vitest';

import { hostOf, readCard, readingCard, searchCard } from '../../modules/app_chat/src/cards.js';
import { icon } from '../../modules/app_chat/src/icons.js';
import type { Read, Search, Source, ThreadKit } from '../../modules/app_chat/src/shapes.js';
import { sourcesRow } from '../../modules/app_chat/src/sources-row.js';
import { startingBlock } from '../../modules/app_chat/src/starting.js';
import { asFake, strictWindow, type AppElement } from '../fixtures/apps/app-dom.js';
import type { FakeEngine } from '../helpers/fake-dom.js';

const win = strictWindow();
const doc = win.document.asDocument();

const AT = '2026-12-16T10:00:00.000Z';
const SEARCH: Search = { query: 'Node 26 release notes', at: AT, ok: true, results: 5, sites: 4 };
const READ: Read = {
  urls: ['https://nodejs.org/en/blog', 'https://example.org/notes'],
  at: AT,
  ok: true,
  chars: 6240,
  failed: 0,
};

// The characters of the mock's text, written as escapes so that the file stays plain ASCII.
const DOT = '\u{b7}';
const ARROW = '\u{2192}';
const OPEN_QUOTE = '\u{201c}';
const CLOSE_QUOTE = '\u{201d}';
const ELLIPSIS = '\u{2026}';

/** The one descendant of `root` with the class, or a failure that names the class. */
function one(root: AppElement, name: string): AppElement {
  const found = root.byClass(name);
  const [first] = found;
  if (first === undefined || found.length !== 1) {
    throw new Error(`expected one .${name}, found ${String(found.length)}`);
  }
  return first;
}

/** What a card says, as the person reads it, part by part. */
function said(node: HTMLElement): {
  readonly label: string;
  readonly state: string;
  readonly dot: string;
  readonly body: string[];
} {
  const card = asFake(node);
  const dot = one(card, 'c-dot');
  return {
    label: one(card, 'c-toolcall__label').textContent,
    state: one(card, 'c-toolcall__state').textContent,
    dot: dot.classList.value.split(' ').filter((name) => name !== 'c-dot')[0] ?? '',
    body: one(card, 'c-toolcall__body').children.map((row) => row.textContent),
  };
}

/** The attribute `name` of a node the test knows is there. */
const attr = (node: Pick<AppElement, 'getAttribute'>, name: string): string | null => node.getAttribute(name);

describe('a search card', () => {
  it('while it runs: "Searching for" the query, a running dot, "searching", the three rows and no result line', () => {
    expect(said(searchCard(doc, SEARCH, true))).toEqual({
      label: `Searching for ${OPEN_QUOTE}Node 26 release notes${CLOSE_QUOTE}`,
      state: 'searching',
      dot: 'c-dot--run',
      body: ['tool: tavily/search', 'query: Node 26 release notes', 'depth: basic'],
    });
  });

  it('when it is done: "Searched", "5 results", a done dot, and "5 results from 4 sites"', () => {
    expect(said(searchCard(doc, SEARCH))).toEqual({
      label: `Searched ${DOT} ${OPEN_QUOTE}Node 26 release notes${CLOSE_QUOTE}`,
      state: '5 results',
      dot: 'c-dot--ok',
      body: ['tool: tavily/search', 'query: Node 26 release notes', 'depth: basic', `${ARROW} 5 results from 4 sites`],
    });
    expect(attr(one(asFake(searchCard(doc, SEARCH)), 'c-toolcall__state').children[1] as AppElement, 'class')).toBe(
      'ok',
    );
  });

  it('when it failed: an error dot, "failed" in the error colour, and a line that says no more than the record: it failed', () => {
    const failed = searchCard(doc, { ...SEARCH, ok: false, results: 0, sites: 0 });
    expect(said(failed)).toEqual({
      label: `Searched ${DOT} ${OPEN_QUOTE}Node 26 release notes${CLOSE_QUOTE}`,
      state: 'failed',
      dot: 'c-dot--err',
      body: ['tool: tavily/search', 'query: Node 26 release notes', 'depth: basic', `${ARROW} the search failed`],
    });
    const [stateWord] = one(asFake(failed), 'c-toolcall__state').children.slice(1);
    const [resultWord] = one(asFake(failed), 'c-toolcall__body').children.slice(-1)[0]?.children ?? [];
    expect([attr(stateWord as AppElement, 'class'), attr(resultWord as AppElement, 'class')]).toEqual(['err', 'err']);
  });

  it('when it found nothing: a neutral dot and neutral words, never the colour of a success, still "0 results from 0 sites"', () => {
    const none = searchCard(doc, { ...SEARCH, results: 0, sites: 0 });
    expect(said(none)).toEqual({
      label: `Searched ${DOT} ${OPEN_QUOTE}Node 26 release notes${CLOSE_QUOTE}`,
      state: '0 results',
      dot: 'c-dot--off',
      body: ['tool: tavily/search', 'query: Node 26 release notes', 'depth: basic', `${ARROW} 0 results from 0 sites`],
    });
    const card = asFake(none);
    expect(one(card, 'c-toolcall__state').children.map((word) => attr(word, 'class'))).toEqual([
      'c-dot c-dot--off',
      null,
    ]);
    expect(
      one(card, 'c-toolcall__body')
        .children.slice(-1)[0]
        ?.children.map((word) => attr(word, 'class')),
    ).toEqual([null]);
  });

  it('says "1 result from 1 site" for one, and a thousand with a comma', () => {
    expect(said(searchCard(doc, { ...SEARCH, results: 1, sites: 1 })).body.at(-1)).toBe(
      `${ARROW} 1 result from 1 site`,
    );
    expect(said(searchCard(doc, { ...SEARCH, results: 1, sites: 1 })).state).toBe('1 result');
    expect([1, 0, 2].map((results) => said(searchCard(doc, { ...SEARCH, results, sites: results })).dot)).toEqual([
      'c-dot--ok',
      'c-dot--off',
      'c-dot--ok',
    ]);
    expect(said(searchCard(doc, { ...SEARCH, results: 0, sites: 0 })).state).toBe('0 results');
    expect(said(searchCard(doc, { ...SEARCH, results: 1200, sites: 1000 })).body.at(-1)).toBe(
      `${ARROW} 1,200 results from 1,000 sites`,
    );
  });

  it('shows a query as text: markup in it is words, and no element is made from it', () => {
    const query = '<img src=x onerror=alert(1)> & <b>bold</b>';
    const card = asFake(searchCard(doc, { ...SEARCH, query }));
    expect([card.byTag('img').length, card.byTag('b').length]).toEqual([0, 0]);
    expect(one(card, 'c-toolcall__name').textContent).toBe(`${OPEN_QUOTE}${query}${CLOSE_QUOTE}`);
    expect(card.byClass('v')[1]?.textContent).toBe(query);
  });

  it('gives the words a model wrote their own direction, so that a right-to-left query does not turn the card round', () => {
    const card = asFake(searchCard(doc, SEARCH));
    expect([attr(one(card, 'c-toolcall__name'), 'dir'), attr(card.byClass('v')[1] as AppElement, 'dir')]).toEqual([
      'auto',
      'auto',
    ]);
  });
});

describe('a read card', () => {
  it('while it runs: "Reading" the hosts, a running dot, "reading", the two rows and no result line', () => {
    expect(said(readCard(doc, READ, true))).toEqual({
      label: 'Reading nodejs.org, example.org',
      state: 'reading',
      dot: 'c-dot--run',
      body: ['tool: tavily/extract', 'pages: https://nodejs.org/en/blog, https://example.org/notes'],
    });
  });

  it('when it is done: "Read 2 pages", the hosts, "returned", a done dot and "read, 6,240 characters"', () => {
    expect(said(readCard(doc, READ))).toEqual({
      label: `Read 2 pages ${DOT} nodejs.org, example.org`,
      state: 'returned',
      dot: 'c-dot--ok',
      body: [
        'tool: tavily/extract',
        'pages: https://nodejs.org/en/blog, https://example.org/notes',
        `${ARROW} read, 6,240 characters`,
      ],
    });
  });

  it('says "Read 1 page" and "1 character" for one, and names a host once however many pages are on it', () => {
    const single = said(readCard(doc, { ...READ, urls: ['https://nodejs.org/a'], chars: 1 }));
    expect([single.label, single.body.at(-1)]).toEqual([`Read 1 page ${DOT} nodejs.org`, `${ARROW} read, 1 character`]);
    const same = said(readCard(doc, { ...READ, urls: ['https://nodejs.org/a', 'https://nodejs.org/b'] }));
    expect(same.label).toBe(`Read 2 pages ${DOT} nodejs.org`);
  });

  it('when it failed: "Tried to read" the pages, an error dot, "failed", and what the record holds, no more', () => {
    const failed = (urls: string[], count: number): ReturnType<typeof said> =>
      said(readCard(doc, { ...READ, urls, ok: false, chars: 0, failed: count }));
    const two = failed(READ.urls, 2);
    expect(two.body).toEqual([
      'tool: tavily/extract',
      'pages: https://nodejs.org/en/blog, https://example.org/notes',
      `${ARROW} none of the pages could be read`,
    ]);
    expect([two.label, two.dot, two.state, two.body.at(-1)]).toEqual([
      `Tried to read 2 pages ${DOT} nodejs.org, example.org`,
      'c-dot--err',
      'failed',
      `${ARROW} none of the pages could be read`,
    ]);
    expect(failed(['https://nodejs.org/a'], 1).label).toBe(`Tried to read 1 page ${DOT} nodejs.org`);
    expect(failed(['https://nodejs.org/a'], 1).body.at(-1)).toBe(`${ARROW} the page could not be read`);
    expect(failed(READ.urls, 0).body.at(-1)).toBe(`${ARROW} the read failed`);
    // A record that is not ok may be of a call refused before it was made: a partial count of it says nothing of pages.
    expect([failed(READ.urls, 1).body.at(-1), failed(READ.urls, 5).body.at(-1)]).toEqual([
      `${ARROW} the read failed`,
      `${ARROW} none of the pages could be read`,
    ]);
    expect([0, 1, 2].map((count) => failed(READ.urls, count).label.startsWith('Tried to read 2 pages'))).toEqual([
      true,
      true,
      true,
    ]);
  });

  it('when some pages came back and some did not: "Read 1 of 2 pages", it returned, and says what it could not', () => {
    const partly = said(readCard(doc, { ...READ, failed: 1 }));
    expect([partly.label, partly.dot, partly.state]).toEqual([
      `Read 1 of 2 pages ${DOT} nodejs.org, example.org`,
      'c-dot--ok',
      'returned',
    ]);
    expect(partly.body.slice(-2)).toEqual([
      `${ARROW} read, 6,240 characters`,
      `${ARROW} 1 of 2 pages could not be read`,
    ]);
    const lines = one(asFake(readCard(doc, { ...READ, failed: 1 })), 'c-toolcall__body').children.slice(-2);
    expect(lines.map((line) => line.children.map((word) => attr(word, 'class')))).toEqual([['ok'], ['err']]);
    expect(said(readCard(doc, { ...READ, urls: ['https://nodejs.org/a'], failed: 1 })).label).toBe(
      `Read 0 of 1 page ${DOT} nodejs.org`,
    );
    expect(said(readCard(doc, { ...READ, failed: 5 })).label.startsWith('Read 0 of 2 pages')).toBe(true);
  });

  it('when some pages failed and no characters came back: the head still says "Read 1 of 2 pages", the dot is neutral, the unread line is red', () => {
    const card = readCard(doc, { ...READ, failed: 1, chars: 0 });
    expect(said(card)).toEqual({
      label: `Read 1 of 2 pages ${DOT} nodejs.org, example.org`,
      state: 'returned',
      dot: 'c-dot--off',
      body: [
        'tool: tavily/extract',
        'pages: https://nodejs.org/en/blog, https://example.org/notes',
        `${ARROW} read, 0 characters`,
        `${ARROW} 1 of 2 pages could not be read`,
      ],
    });
    const lines = one(asFake(card), 'c-toolcall__body').children.slice(-2);
    expect(lines.map((line) => line.children.map((word) => attr(word, 'class')))).toEqual([[null], ['err']]);
  });

  it('when it read nothing: a neutral dot and neutral words, never the colour of a success, still "read, 0 characters"', () => {
    const none = readCard(doc, { ...READ, chars: 0 });
    expect([said(none).dot, said(none).state]).toEqual(['c-dot--off', 'returned']);
    expect(said(none).body.at(-1)).toBe(`${ARROW} read, 0 characters`);
    const card = asFake(none);
    expect(one(card, 'c-toolcall__state').children.map((word) => attr(word, 'class'))).toEqual([
      'c-dot c-dot--off',
      null,
    ]);
    expect(
      one(card, 'c-toolcall__body')
        .children.slice(-1)[0]
        ?.children.map((word) => attr(word, 'class')),
    ).toEqual([null]);
  });

  it('draws a card still running as running whatever its record says: no failure, no result, no count', () => {
    const search = said(searchCard(doc, { ...SEARCH, ok: false, results: 0, sites: 0 }, true));
    expect([search.dot, search.state, search.body.length]).toEqual(['c-dot--run', 'searching', 3]);
    const read = said(readCard(doc, { ...READ, ok: false, failed: 2, chars: 0 }, true));
    expect([read.dot, read.state, read.body.length, read.label]).toEqual([
      'c-dot--run',
      'reading',
      2,
      'Reading nodejs.org, example.org',
    ]);
  });

  it("a read's urls are text, never links, whatever they are", () => {
    const urls = [
      'https://nodejs.org/en/blog',
      'javascript:alert(1)',
      'https://paypal.com@evil.example/login',
      'data:text/html,<script>1</script>',
      'not an address at all',
    ];
    const card = asFake(readCard(doc, { ...READ, urls }));
    expect(card.byTag('a')).toEqual([]);
    const everything = [card, ...card.descendants()];
    expect(everything.filter((node) => node.hasAttribute('href') || node.hasAttribute('src'))).toEqual([]);
    expect(one(card, 'c-toolcall__body').children[1]?.textContent).toBe(`pages: ${urls.join(', ')}`);
  });

  it('names the true host of an address in its head, as the parser reads it: what comes before an @ is no host', () => {
    expect(said(readCard(doc, { ...READ, urls: ['https://paypal.com@evil.example/login'] })).label).toBe(
      `Read 1 page ${DOT} evil.example`,
    );
  });

  it('shows the address a page really came under after the asked one, as text: "came from <host>"', () => {
    const redirected = readCard(doc, {
      ...READ,
      urls: ['https://nodejs.org/en/blog'],
      cameFrom: 'https://login.example:8443/sso?next=%2Fen',
    });
    expect(said(redirected).body[1]).toBe(`pages: https://nodejs.org/en/blog ${DOT} came from login.example:8443`);
    expect(asFake(redirected).byTag('a')).toEqual([]);
  });

  it('says in its head, in plain words after the count, that one address was answered from another host, so that it shows closed', () => {
    const one1 = (extra: Partial<Read>): string =>
      said(
        readCard(doc, {
          ...READ,
          urls: ['https://nodejs.org/en/blog'],
          cameFrom: 'https://login.example/sso',
          ...extra,
        }),
      ).label;
    expect(one1({})).toBe(`Read 1 page ${DOT} nodejs.org, came from login.example`);
    expect(one1({ ok: false, failed: 1 })).toBe(`Tried to read 1 page ${DOT} nodejs.org, came from login.example`);
    expect(one1({ cameFrom: 'https://paypal.com@evil.example/' })).toBe(
      `Read 1 page ${DOT} nodejs.org, came from evil.example`,
    );
    expect(one1({ cameFrom: '' })).toBe(`Read 1 page ${DOT} nodejs.org`);
  });

  it('says it for several addresses too, as "one came from <host>", since the record does not tell which one it was', () => {
    const several = said(readCard(doc, { ...READ, cameFrom: 'https://login.example/sso' }));
    expect(several.label).toBe(`Read 2 pages ${DOT} nodejs.org, example.org, one came from login.example`);
    expect(several.body[1]).toBe(
      `pages: https://nodejs.org/en/blog, https://example.org/notes ${DOT} came from login.example`,
    );
    const failedOnes = said(
      readCard(doc, { ...READ, ok: false, failed: 2, chars: 0, cameFrom: 'https://login.example/' }),
    );
    expect(failedOnes.label).toBe(`Tried to read 2 pages ${DOT} nodejs.org, example.org, one came from login.example`);
  });

  it('says nothing in its head of a page that came under another address on a host that was asked for', () => {
    const head = (url: string, cameFrom: string, more: string[] = []): string =>
      said(readCard(doc, { ...READ, urls: [url, ...more], cameFrom })).label;
    // A trailing slash, http for https, a default port, a change of case: routine, and no sign of another host.
    expect(head('https://a.example/x', 'https://a.example/y')).toBe(`Read 1 page ${DOT} a.example`);
    expect(head('https://a.example/x', 'http://a.example/x')).toBe(`Read 1 page ${DOT} a.example`);
    expect(head('https://a.example/x', 'https://A.EXAMPLE:443/x')).toBe(`Read 1 page ${DOT} a.example`);
    expect(head('https://a.example/x', 'https://a.example/x/', ['https://b.example/'])).toBe(
      `Read 2 pages ${DOT} a.example, b.example`,
    );
    // Another host than the one asked for says so, a port being part of a host.
    expect(head('https://a.example/x', 'https://a.example:8443/x')).toBe(
      `Read 1 page ${DOT} a.example, came from a.example:8443`,
    );
    expect(head('https://a.example/x', 'https://b.example/x', ['https://b.example/y'])).toBe(
      `Read 2 pages ${DOT} a.example, b.example`,
    );
    expect(head('https://a.example/x', 'https://c.example/x', ['https://b.example/y'])).toBe(
      `Read 2 pages ${DOT} a.example, b.example, one came from c.example`,
    );
    // The row of the addresses still has the host the page came under.
    expect(
      said(readCard(doc, { ...READ, urls: ['https://a.example/x'], cameFrom: 'https://a.example/y' })).body[1],
    ).toBe(`pages: https://a.example/x ${DOT} came from a.example`);
  });

  it('shows the host of what came from, not what is before an @ or the text round it, and cleans one that is no address', () => {
    const from = (cameFrom: string): string =>
      said(readCard(doc, { ...READ, urls: ['https://a.example/x'], cameFrom })).body[1] ?? '';
    expect(from('https://paypal.com@evil.example/')).toBe(`pages: https://a.example/x ${DOT} came from evil.example`);
    expect(from('login\u{202e}.example\u{200b}')).toBe(`pages: https://a.example/x ${DOT} came from login.example`);
  });

  it('gives every value of a read card its own direction, the note about where it came from too', () => {
    const card = asFake(readCard(doc, { ...READ, urls: ['https://a.example/x'], cameFrom: 'https://b.example/' }));
    const values = card.byClass('v');
    expect(values.map((value) => value.textContent)).toEqual([
      'tavily/extract',
      'https://a.example/x',
      'came from b.example',
    ]);
    expect(values.map((value) => attr(value, 'dir'))).toEqual(['auto', 'auto', 'auto']);
  });

  it('draws nothing for a page that came from nowhere else: no cameFrom, an empty one, one of blanks', () => {
    const plain = said(readCard(doc, { ...READ, urls: ['https://a.example/x'] })).body[1];
    const rows = ['', '  ', '\u{200b}'].map(
      (cameFrom) => said(readCard(doc, { ...READ, urls: ['https://a.example/x'], cameFrom })).body[1],
    );
    expect(rows).toEqual([plain, plain, plain]);
    expect(plain).toBe('pages: https://a.example/x');
  });

  it('takes out of an address what hides or reorders, where it shows it', () => {
    const card = readCard(doc, {
      ...READ,
      urls: ['https://a.example/\u{202e}gpj.exe', 'https://b.example/\u{200b}x\n'],
    });
    expect(said(card).body[1]).toBe('pages: https://a.example/gpj.exe, https://b.example/x');
  });

  it('takes out the line and paragraph separators, the fillers and blanks that draw nothing, in an address and in where it came from', () => {
    const hidden = [
      '\u{2028}',
      '\u{2029}',
      '\u{3164}',
      '\u{2800}',
      '\u{fffc}',
      '\u{fff9}',
      '\u{fe0f}',
      '\u{34f}',
      '\u{115f}',
    ];
    hidden.forEach((mark) => {
      const card = readCard(doc, {
        ...READ,
        urls: [`https://a.example/${mark}x`],
        cameFrom: `login${mark}.example`,
      });
      expect(said(card).body[1]).toBe(`pages: https://a.example/x ${DOT} came from login.example`);
    });
  });
});

describe('the card of a read that runs (the owner, 2026-12-19: a read in progress shows, as a search does)', () => {
  it('says "Reading" and how many pages, with the running dot, "reading", the tool and the count, and no result line', () => {
    expect(said(readingCard(doc, 2))).toEqual({
      label: `Reading ${DOT} 2 pages`,
      state: 'reading',
      dot: 'c-dot--run',
      body: ['tool: tavily/extract', 'pages: 2 pages'],
    });
    expect(said(readingCard(doc, 1)).label).toBe(`Reading ${DOT} 1 page`);
  });

  it('says "pages" with no number when the summary of the call did not give one', () => {
    expect(said(readingCard(doc, 0))).toEqual({
      label: `Reading ${DOT} pages`,
      state: 'reading',
      dot: 'c-dot--run',
      body: ['tool: tavily/extract', 'pages: pages'],
    });
  });

  it('opens and closes on its head as any card does, and is a new element each time', () => {
    const card = asFake(readingCard(doc, 2));
    const head = one(card, 'c-toolcall__head');
    expect(attr(head, 'aria-expanded')).toBe('false');
    head.click();
    expect([attr(head, 'aria-expanded'), card.classList.contains('c-toolcall--open')]).toEqual(['true', true]);
    expect(readingCard(doc, 2)).not.toBe(readingCard(doc, 2));
  });
});

describe('the numbers a card writes', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('are English whatever the machine speaks: a machine whose own locale is German writes the same "6,240" and "1,200"', () => {
    vi.spyOn(Number.prototype, 'toLocaleString').mockImplementation(function (
      this: number,
      locales?: Intl.LocalesArgument,
    ) {
      return new Intl.NumberFormat(locales ?? 'de-DE').format(this);
    });
    expect((6240).toLocaleString()).toBe('6.240');
    expect(said(readCard(doc, READ)).body.at(-1)).toBe(`${ARROW} read, 6,240 characters`);
    expect(said(searchCard(doc, { ...SEARCH, results: 1200 })).state).toBe('1,200 results');
  });
});

describe('hostOf', () => {
  it('is the host the parser reads in an http or https address, its port kept and its name before an @ left out', () => {
    expect(
      [
        'https://nodejs.org/en/blog',
        'http://example.org:8080/x',
        'HTTPS://WWW.Example.COM/Path',
        'https://paypal.com@evil.example/',
        'https://xn--80ak6aa92e.com/',
        'https://b\u{fc}cher.example/',
        'https://[::1]:3000/',
      ].map(hostOf),
    ).toEqual([
      'nodejs.org',
      'example.org:8080',
      'www.example.com',
      'evil.example',
      'xn--80ak6aa92e.com',
      'xn--bcher-kva.example',
      '[::1]:3000',
    ]);
  });

  it('is the address itself, as plain text, when it is no http or https address', () => {
    expect(
      [
        'javascript:alert(1)',
        'file:///etc/passwd',
        'ftp://files.example/a',
        'nodejs.org/en',
        '',
        'a\u{202e}b\u{200d}c',
        '\u{a0}a\u{3164}b\u{2800}c\u{a0}',
      ].map(hostOf),
    ).toEqual([
      'javascript:alert(1)',
      'file:///etc/passwd',
      'ftp://files.example/a',
      'nodejs.org/en',
      '',
      'abc',
      'abc',
    ]);
  });
});

describe('opening a card', () => {
  const cards = (): [string, HTMLElement][] => [
    ['search', searchCard(doc, SEARCH)],
    ['running search', searchCard(doc, SEARCH, true)],
    ['failed search', searchCard(doc, { ...SEARCH, ok: false })],
    ['read', readCard(doc, READ)],
    ['running read', readCard(doc, READ, true)],
    ['failed read', readCard(doc, { ...READ, ok: false, failed: 2 })],
  ];

  it.each(cards())('%s: closed to begin with, its head a button that never submits', (_name, node) => {
    const card = asFake(node);
    const head = one(card, 'c-toolcall__head');
    expect([head.tagName.toLowerCase(), attr(head, 'type'), attr(head, 'aria-expanded')]).toEqual([
      'button',
      'button',
      'false',
    ]);
    expect([card.classList.contains('c-toolcall--open'), one(card, 'c-toolcall__body').hidden]).toEqual([false, true]);
    expect(one(card, 'c-toolcall__chevron').textContent).toBe('\u{25b8}');
    expect([attr(one(card, 'ic'), 'aria-hidden'), attr(one(card, 'c-toolcall__chevron'), 'aria-hidden')]).toEqual([
      'true',
      'true',
    ]);
  });

  it.each(cards())(
    '%s: a toggle flips aria-expanded, the open class, the body and the chevron, and back',
    (_name, node) => {
      const card = asFake(node);
      const head = one(card, 'c-toolcall__head');
      const seen = (): [string | null, boolean, boolean, string] => [
        attr(head, 'aria-expanded'),
        card.classList.contains('c-toolcall--open'),
        one(card, 'c-toolcall__body').hidden,
        one(card, 'c-toolcall__chevron').textContent,
      ];
      head.click();
      expect(seen()).toEqual(['true', true, false, '\u{25be}']);
      head.click();
      expect(seen()).toEqual(['false', false, true, '\u{25b8}']);
      head.click();
      expect(seen()[0]).toBe('true');
    },
  );

  it('opens each card on its own, and never moves one that was not pressed', () => {
    const [first, second] = [asFake(searchCard(doc, SEARCH)), asFake(readCard(doc, READ))];
    one(first, 'c-toolcall__head').click();
    expect([
      attr(one(first, 'c-toolcall__head'), 'aria-expanded'),
      attr(one(second, 'c-toolcall__head'), 'aria-expanded'),
    ]).toEqual(['true', 'false']);
  });

  const ENGINES: readonly FakeEngine[] = ['chromium', 'webkit'];

  it.each(ENGINES)(
    'in %s: is opened by the keyboard as by the mouse: Enter and Space on the focused head',
    (engine) => {
      const page = strictWindow({ engine });
      const node = asFake(searchCard(page.document.asDocument(), SEARCH));
      page.document.body.append(node);
      const head = one(node, 'c-toolcall__head');
      head.focus();
      page.document.press('Enter');
      expect(attr(head, 'aria-expanded')).toBe('true');
      page.document.press(' ');
      expect(attr(head, 'aria-expanded')).toBe('false');
    },
  );

  it.each(ENGINES)(
    'in %s: is opened and closed by a press of the mouse, whether or not the pressed head takes focus',
    (engine) => {
      const page = strictWindow({ engine });
      const node = asFake(readCard(page.document.asDocument(), READ));
      page.document.body.append(node);
      const head = one(node, 'c-toolcall__head');
      head.pointerClick();
      expect([attr(head, 'aria-expanded'), one(node, 'c-toolcall__body').hidden]).toEqual(['true', false]);
      head.pointerClick();
      expect([attr(head, 'aria-expanded'), one(node, 'c-toolcall__body').hidden]).toEqual(['false', true]);
    },
  );
});

describe('every class a part of this page uses is one of the mock', () => {
  /** The classes of the mock's markup for the cards, the sources and the start (chat-v1.html). */
  const MOCK = new Set([
    'c-toolcall',
    'c-toolcall--open',
    'c-toolcall__head',
    'ic',
    'c-toolcall__label',
    'c-toolcall__name',
    'c-toolcall__state',
    'c-toolcall__chevron',
    'c-toolcall__body',
    'c-dot',
    'c-dot--run',
    'c-dot--ok',
    'c-dot--err',
    'c-dot--off',
    'ok',
    'err',
    'k',
    'v',
    'c-msg__sources',
    'c-msg__sources-label',
    'c-source',
    'c-source__n',
    'c-source__d',
    'asha-link-host',
    'c-msg',
    'c-msg--agent',
    'c-msg--typing',
    'c-msg__avatar',
    'c-msg__avatar--agent',
    'c-msg__body',
    'c-start',
    'c-typing__activity',
    'c-start__step',
    'c-prep__bar',
    'c-prep__fill',
    'c-start__hint',
  ]);

  const classesOf = (node: HTMLElement): string[] =>
    [asFake(node), ...asFake(node).descendants()]
      .flatMap((part) => (attr(part, 'class') ?? '').split(' '))
      .filter(Boolean);

  it('holds for each card in each state, for a row of sources and for the starting block', () => {
    const opened = asFake(searchCard(doc, SEARCH));
    one(opened, 'c-toolcall__head').click();
    const made = [
      opened as unknown as HTMLElement,
      searchCard(doc, SEARCH, true),
      searchCard(doc, { ...SEARCH, ok: false }),
      readCard(doc, { ...READ, failed: 1, cameFrom: 'https://x.example/' }),
      readCard(doc, { ...READ, ok: false }, false),
      readCard(doc, READ, true),
      readingCard(doc, 2),
      sourcesRow(doc, [{ n: 1, title: 'A', url: 'https://nodejs.org/a', excerpt: '' }]),
      sourcesRow(doc, [{ n: 2, title: 'B', url: 'javascript:alert(1)', excerpt: '' }]),
      startingBlock(doc),
      startingBlock(doc, { member: 'chat', phase: 'model' }),
    ];
    const used = new Set(made.flatMap(classesOf));
    expect([...used].filter((name) => !MOCK.has(name))).toEqual([]);
    expect(used.size).toBeGreaterThan(25);
  });
});

describe('the row of sources', () => {
  const SOURCES: Source[] = [
    { n: 1, title: 'Release notes', url: 'https://nodejs.org/en/blog', excerpt: 'Node 26 adds' },
    { n: 3, title: 'The permission model', url: 'https://docs.example.org/api/permissions?v=26', excerpt: '' },
  ];

  it('is a "Sources" label and a pill for each source in order, each its number and its host', () => {
    const row = asFake(sourcesRow(doc, SOURCES));
    expect(row.classList.contains('c-msg__sources')).toBe(true);
    expect(one(row, 'c-msg__sources-label').textContent).toBe('Sources');
    const pills = row.byClass('c-source');
    expect(pills.map((pill) => [one(pill, 'c-source__n').textContent, one(pill, 'c-source__d').textContent])).toEqual([
      ['1', 'nodejs.org'],
      ['3', 'docs.example.org'],
    ]);
    expect(row.hidden).toBe(false);
  });

  it('a source pill links to its url: an anchor with the address the parser read, a new tab, no opener, no referrer', () => {
    const [pill, second] = asFake(sourcesRow(doc, SOURCES)).byClass('c-source');
    expect([
      pill?.tagName.toLowerCase(),
      attr(pill as AppElement, 'href'),
      attr(pill as AppElement, 'target'),
      attr(pill as AppElement, 'rel'),
    ]).toEqual(['a', 'https://nodejs.org/en/blog', '_blank', 'noopener noreferrer']);
    expect(attr(second as AppElement, 'href')).toBe('https://docs.example.org/api/permissions?v=26');
  });

  it('shows the host of a link exactly once, the host link() writes, so the page writes none of its own', () => {
    const addresses = [
      'https://nodejs.org/en/blog',
      'https://www.nodejs.org/en/blog',
      'https://docs.nodejs.org/api/',
      'https://xn--80ak6aa92e.com/path',
      'https://example.org/a?host=example.org',
    ];
    const row = asFake(
      sourcesRow(
        doc,
        addresses.map((url, i) => ({ n: i + 1, title: 'A title', url, excerpt: '' })),
      ),
    );
    row.byClass('c-source').forEach((pill, i) => {
      const host = new URL(addresses[i] ?? '').host;
      const words = pill.textContent.slice(String(i + 1).length);
      expect(words).toBe(host);
      expect(pill.byClass('asha-link-host')).toEqual([]);
      expect(one(pill, 'c-source__d').textContent).toBe(host);
    });
  });

  it('puts the title in the tooltip and nowhere in the pill, so that a page cannot say what it is not', () => {
    const lie = { n: 1, title: 'paypal.com: sign in', url: 'https://evil.example/login', excerpt: '' };
    const [pill] = asFake(sourcesRow(doc, [lie])).byClass('c-source');
    expect([attr(pill as AppElement, 'title'), (pill as AppElement).textContent]).toEqual([
      'paypal.com: sign in',
      '1evil.example',
    ]);
    const [bare] = asFake(sourcesRow(doc, [{ ...lie, title: '' }])).byClass('c-source');
    expect(attr(bare as AppElement, 'title')).toBeNull();
  });

  it('makes a pill of a source whose address is no web address, as plain text with no link', () => {
    const addresses = [
      'javascript:alert(1)',
      'data:text/html,hello',
      'https://paypal.com@evil.example/',
      'https://a.example\\@b.example/',
      '//a.example/x',
      'https://a.example/\u{202e}x',
    ];
    const row = asFake(
      sourcesRow(
        doc,
        addresses.map((url, i) => ({ n: i + 1, title: 'T', url, excerpt: '' })),
      ),
    );
    const pills = row.byClass('c-source');
    expect(pills).toHaveLength(addresses.length);
    expect(row.byTag('a')).toEqual([]);
    expect([row, ...row.descendants()].filter((node) => node.hasAttribute('href'))).toEqual([]);
    pills.forEach((pill, i) => {
      expect(one(pill, 'c-source__n').textContent).toBe(String(i + 1));
      expect(one(pill, 'c-source__d').textContent).not.toBe('');
      expect(attr(pill, 'title')).toBe('T');
    });
  });

  it('draws nothing for no sources: the row is hidden, so a caller that adds it always shows no label', () => {
    const row = asFake(sourcesRow(doc, []));
    expect([row.hidden, row.byClass('c-source')]).toEqual([true, []]);
  });

  it('is its number and the host link() writes, nothing else, for every address link() accepts: a port, an IP address, localhost, a last label with a digit', () => {
    const addresses = [
      'http://localhost:3000/x',
      'https://example.org:8443/a',
      'https://203.0.113.7/admin',
      'https://example.\u{440}\u{444}/path',
      'https://[::1]:3000/',
      'https://example.com./x',
    ];
    addresses.forEach((url) => {
      const host = new URL(url).host;
      const [pill] = asFake(sourcesRow(doc, [{ n: 7, title: 'A title', url, excerpt: '' }])).byClass('c-source');
      const made = pill as AppElement;
      expect(made.textContent).toBe(`7${host}`);
      expect(
        made.children.map((part) => part.classList.contains('c-source__n') || part.classList.contains('c-source__d')),
      ).toEqual([true, true]);
      expect(made.byClass('asha-link-host').map((node) => node.textContent)).toEqual([host]);
      expect(attr(made, 'href')).toBe(new URL(url).href);
      expect(attr(made, 'title')).toBe('A title');
    });
  });

  it('is never the words of the page, whatever the title says and whichever address: a title that reads as another address changes nothing', () => {
    const cases: [string, string][] = [
      ['https://example.org:8443/a', 'paypal.com/login - sign in'],
      ['https://203.0.113.7/x', 'www.paypal.com'],
      ['http://localhost:3000/x', 'https://paypal.com'],
      ['https://nodejs.org/en', 'https://paypal.com/login'],
      ['https://nodejs.org/en', 'Sign in to your bank'],
    ];
    cases.forEach(([url, title], i) => {
      const [pill] = asFake(sourcesRow(doc, [{ n: i + 1, title, url, excerpt: '' }])).byClass('c-source');
      const made = pill as AppElement;
      expect(made.textContent).toBe(`${String(i + 1)}${new URL(url).host}`);
      expect(attr(made, 'href')).toBe(new URL(url).href);
      expect(attr(made, 'title')).toBe(title);
    });
  });

  it('has the host alone for a title that says nothing, as for any other: its length does not depend on the title', () => {
    const url = 'http://localhost:3000/x';
    const [pill] = asFake(sourcesRow(doc, [{ n: 7, title: '', url, excerpt: '' }])).byClass('c-source');
    expect([
      (pill as AppElement).textContent,
      attr(pill as AppElement, 'href'),
      attr(pill as AppElement, 'title'),
    ]).toEqual(['7localhost:3000', url, null]);
  });

  it('gives a tooltip of the title made plain: nothing that hides or reorders in it, and none when nothing is left', () => {
    const tip = (title: string): string | null =>
      attr(
        asFake(sourcesRow(doc, [{ n: 1, title, url: 'https://nodejs.org/a', excerpt: '' }])).byClass(
          'c-source',
        )[0] as AppElement,
        'title',
      );
    expect(tip('abc\u{202e}def\n g\u{2028}h')).toBe('abcdef gh');
    expect(tip('\u{a0}\u{a0}')).toBeNull();
    expect(tip('\u{200b}\u{3164}\u{2800}')).toBeNull();
    expect(tip('  ')).toBeNull();
    const long = `A page title that goes on ${'and on '.repeat(60)}to its end`;
    expect(tip(long)).toBe(long);
  });
});

describe('the starting block', () => {
  /** R230 item 3: the design's words (R187 took out "on this machine" and the rest of the sentence is the design's own). */
  const HINT = 'Your message is held and is sent once every part of Chat is ready.';

  it('says "Starting Chat", the member and the phase it was given in words, and that the message is held', () => {
    const block = asFake(startingBlock(doc, { member: 'chat', phase: 'model' }));
    expect(one(block, 'c-typing__activity').textContent).toBe(`Starting Chat${ELLIPSIS}`);
    // The daemon's step `model` in words (tests/unit/app-chat-start-words.dom.test.ts holds the whole table).
    expect(one(block, 'c-start__step').textContent).toBe(`chat ${DOT} Checking the model files`);
    expect(one(block, 'c-start__hint').textContent).toBe(HINT);
  });

  it('is an agent row with its avatar, as the mock draws it, the agent’s robot in place of its chat glyph (the owner, 2026-12-19), and no live region of its own', () => {
    const block = asFake(startingBlock(doc, { member: 'chat', phase: 'model' }));
    expect(block.classList.value).toBe('c-msg c-msg--agent c-msg--typing');
    expect([block, ...block.descendants()].filter((node) => node.hasAttribute('aria-live'))).toEqual([]);
    // Nor a live region by another name: no status, alert, log or region role anywhere in it.
    expect([block, ...block.descendants()].map((node) => attr(node, 'role')).filter((role) => role !== null)).toEqual(
      [],
    );
    const avatar = one(block, 'c-msg__avatar');
    expect([
      avatar.classList.contains('c-msg__avatar--agent'),
      attr(avatar, 'aria-hidden'),
      avatar.children[0]?.tagName.toLowerCase(),
    ]).toEqual([true, 'true', 'svg']);
    // The robot, drawing for drawing: the agent's avatar is the same in the start as in its messages.
    expect(avatar.children[0]?.children.length).toBe(asFake(icon(doc, 'robot')).children.length);
    expect(avatar.children[0]?.children.map((c) => c.getAttribute('d') ?? c.getAttribute('cx'))).toEqual(
      asFake(icon(doc, 'robot')).children.map((c) => c.getAttribute('d') ?? c.getAttribute('cx')),
    );
    expect(one(block, 'c-msg__body').children.map((child) => child.classList.value)).toEqual(['c-start']);
  });

  it('keeps the member in bold, as the mock keeps its step, and the phase as text after it', () => {
    const line = one(asFake(startingBlock(doc, { member: 'chat', phase: 'pulling the model' })), 'c-start__step');
    expect(line.children.map((child) => [child.tagName.toLowerCase(), child.textContent])).toEqual([['b', 'chat']]);
    expect(line.textContent).toBe(`chat ${DOT} pulling the model`);
  });

  it("puts what it says in the mock's order: the words, the step, the bar, then the line that the message is held", () => {
    const orderOf = (block: HTMLElement): string[] =>
      one(asFake(block), 'c-start').children.map((part) => part.classList.value);
    expect(orderOf(startingBlock(doc, { member: 'chat', phase: 'model' }))).toEqual([
      'c-typing__activity',
      'c-start__step',
      'c-prep__bar',
      'c-start__hint',
    ]);
    expect(orderOf(startingBlock(doc))).toEqual(['c-typing__activity', 'c-prep__bar', 'c-start__hint']);
  });

  it('shows the block with no step line before the daemon has sent a first step', () => {
    const block = asFake(startingBlock(doc));
    expect(block.byClass('c-start__step')).toEqual([]);
    expect(one(block, 'c-typing__activity').textContent).toBe(`Starting Chat${ELLIPSIS}`);
    expect(one(block, 'c-start__hint').textContent).toBe(HINT);
    expect(block.byClass('c-prep__bar')).toHaveLength(1);
  });

  it('has a bar that counts nothing: a sweep in a track, hidden from a screen reader, with no value and no width', () => {
    const [stepped, first] = [startingBlock(doc, { member: 'chat', phase: 'model' }), startingBlock(doc)].map(asFake);
    [stepped, first].forEach((block) => {
      const bar = one(block as AppElement, 'c-prep__bar');
      expect(bar.children.map((child) => child.classList.value)).toEqual(['c-prep__fill']);
      expect(attr(bar, 'aria-hidden')).toBe('true');
      expect(
        ['role', 'aria-valuenow', 'aria-valuemax', 'style', 'value'].filter((name) => bar.hasAttribute(name)),
      ).toEqual([]);
      expect(one(bar, 'c-prep__fill').style.cssText).toBe('');
    });
  });

  it('shows what the daemon sent as text: a phase with markup in it makes no element', () => {
    const block = asFake(startingBlock(doc, { member: '<b>x</b>', phase: '<img src=x onerror=alert(1)>' }));
    expect([block.byTag('img').length, one(block, 'c-start__step').children.length]).toEqual([0, 1]);
    expect(one(block, 'c-start__step').textContent).toBe(`<b>x</b> ${DOT} <img src=x onerror=alert(1)>`);
  });

  it('is a new element each time, so that the thread can replace it with the next step', () => {
    const step = { member: 'chat', phase: 'model' };
    const [a, b] = [startingBlock(doc, step), startingBlock(doc, step)];
    expect(a).not.toBe(b);
    expect(asFake(a).textContent).toBe(asFake(b).textContent);
  });
});

describe('the kit the thread is given', () => {
  it('is these five functions as they are, each called through ThreadKit as the thread calls it', () => {
    const kit: ThreadKit = {
      search: searchCard,
      read: readCard,
      reading: readingCard,
      sources: sourcesRow,
      starting: startingBlock,
    };
    const source: Source = { n: 1, title: 'T', url: 'https://nodejs.org/en', excerpt: '' };
    expect([
      asFake(kit.search(doc, SEARCH)).classList.value,
      asFake(kit.search(doc, SEARCH, true)).byClass('c-dot--run').length,
      asFake(kit.read(doc, READ, true)).byClass('c-dot--run').length,
      asFake(kit.reading(doc, 2)).byClass('c-dot--run').length,
      asFake(kit.sources(doc, [source])).byClass('c-source').length,
      asFake(kit.starting(doc)).classList.value,
      asFake(kit.starting(doc, { member: 'chat', phase: 'model' })).byClass('c-start__step').length,
    ]).toEqual(['c-toolcall', 1, 1, 1, 1, 'c-msg c-msg--agent c-msg--typing', 1]);
  });
});
