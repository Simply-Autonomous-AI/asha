// The portal's list of applications, the part of it that needs no page (docs/plans/chat.md R36, step 17, A17): the
// address an application is opened at holds the opening code in its fragment and nothing else, and no slug that could
// take it out of `/apps/`; a code is old before the daemon's 60 s end it, and that age is held equal to the daemon's;
// each state an application can be in has its words, and each state of its team; `isSlug` is held to the daemon's
// APP_SLUG_PATTERN (every short string, and the length bound) and `isOpeningCode` to the codes the daemon makes; the
// runs are read in batches, in order, and a failure ends them; and no application is named in the portal's own code.
// The page itself, over a fake DOM, is tests/unit/portal-applications.dom.test.ts's.

import { randomBytes } from 'node:crypto';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { AppKeys, OPENING_CODE_MS } from '../../src/daemon/apps/keys.js';
import {
  CODE_FRESH_MS,
  CODE_LIFE_MS,
  appAddress,
  codeIsFresh,
  inBatches,
  isSlug,
  notReadyLine,
  teamState,
} from '../../src/portal/apps-model.js';
import { APP_SLUG_PATTERN } from '../../src/shared/modules.js';
import { isOpeningCode } from '../../src/shared/opening-code.js';
import type { AppRunState } from '../../src/shared/protocol.js';

const ROOT = resolve(import.meta.dirname, '..', '..');
const ORIGIN = 'http://127.0.0.1:52311';
/** The bytes of an opening code, which is their 64 hex characters. */
const CODE_BYTES = 32;
const CODE = 'ab'.repeat(CODE_BYTES);
/** What a new tab needs of a code's life to load and trade it. */
const TRADE_MARGIN_MS = 10_000;
/** The longest a slug may be (docs/plans/archive/applications.md R54), and one character too many. */
const SLUG_MAX = 28;
/** A page's clock when it asked for a code, in milliseconds. */
const ASKED_AT = 1_000;
/** Ages of a code, in milliseconds. */
const JUST_FRESH = 49_999;
const JUST_OLD = 50_000;
const OLD = 50_001;
const NEARLY_DEAD = 59_999;
const DEAD = 60_000;
const HOURS_OLD = 3_600_000;
/** How many codes the daemon is asked for, to see that each is one the portal accepts. */
const CODES_MADE = 20;
/** What the clock reads when it has gone back one millisecond before the code was asked for. */
const BACK = 4_999;
const THEN = 5_000;

describe('what is a slug and what is an opening code (R36)', () => {
  it.each(['notes', 'image-1', 'a', `n${'o'.repeat(SLUG_MAX - 1)}`])('%j is a slug', (slug) => {
    expect(isSlug(slug)).toBe(true);
  });

  it.each(['', 'Notes', '1a', '-a', 'a_b', 'a b', 'a/b', '..', `n${'o'.repeat(SLUG_MAX)}`, 'é'])(
    '%j is not a slug',
    (slug) => {
      expect(isSlug(slug)).toBe(false);
    },
  );

  it('64 lower-case hex characters are an opening code', () => {
    expect(isOpeningCode(CODE)).toBe(true);
  });

  it.each([
    ['one character short', CODE.slice(1)],
    ['one character long', `${CODE}a`],
    ['in capitals', CODE.toUpperCase()],
    ['not hex', `g${CODE.slice(1)}`],
    ['empty', ''],
    ['a number', 7],
    ['absent', undefined],
  ])('a code %s is not one', (_label, code) => {
    expect(isOpeningCode(code)).toBe(false);
  });
});

/** Every string of at most `length` characters over `alphabet`, the empty one included. */
function stringsOver(alphabet: readonly string[], length: number): string[] {
  if (length === 0) return [''];
  const shorter = stringsOver(alphabet, length - 1);
  return [
    ...shorter,
    ...shorter.filter((each) => each.length === length - 1).flatMap((each) => alphabet.map((c) => each + c)),
  ];
}

/** The characters a slug is made of and a few it is not: letters of both cases, digits, a dash, an underscore, a space, a slash, a dot. */
const SLUG_ALPHABET = ['a', 'z', 'A', '0', '9', '-', '_', ' ', '/', '.'];
/** How long the strings are that are tried against the slug pattern: every one of at most three characters. */
const SLUG_TRIED = 3;

describe('the slug and the code the portal checks are the daemon’s (R36; review M5)', () => {
  it('isSlug accepts exactly what the daemon’s APP_SLUG_PATTERN accepts: every short string, and the length boundary', () => {
    const tried = [
      ...stringsOver(SLUG_ALPHABET, SLUG_TRIED),
      ...[SLUG_MAX - 1, SLUG_MAX, SLUG_MAX + 1].map((length) => 'a'.repeat(length)),
      'a-b\n',
      'notes\n',
      'é',
    ];
    const disagree = tried.filter((each) => isSlug(each) !== APP_SLUG_PATTERN.test(each));
    expect(disagree).toEqual([]);
    // The sweep has both kinds in it, so that agreeing is not agreeing on nothing.
    expect([tried.some((each) => isSlug(each)), tried.some((each) => !isSlug(each))]).toEqual([true, true]);
  });

  it('isOpeningCode accepts the codes the daemon makes', () => {
    const keys = new AppKeys({
      now: () => ASKED_AT,
      random: (bytes) => randomBytes(bytes),
      setTimer: () => () => undefined,
      onError: (error) => {
        throw error;
      },
    });
    const made = Array.from({ length: CODES_MADE }, () => keys.openingCode('notes', 'ann'));
    expect(made.map((code) => isOpeningCode(code))).toEqual(made.map(() => true));
  });
});

describe('the address an application is opened at (R36)', () => {
  it('is its page, /apps/<slug>/, with the opening code in the fragment as o', () => {
    expect(appAddress(ORIGIN, 'notes', CODE)).toBe(`${ORIGIN}/apps/notes/#o=${CODE}`);
  });

  it('holds the code and nothing else: no query, no other field, nothing of the portal’s', () => {
    const url = new URL(appAddress(ORIGIN, 'notes', CODE));
    expect([url.search, [...new URLSearchParams(url.hash.slice(1)).entries()], url.username, url.password]).toEqual([
      '',
      [['o', CODE]],
      '',
      '',
    ]);
  });

  it.each(['..', '.', 'a/b', '../v1/health', 'Notes', '', '1notes', `n${'o'.repeat(SLUG_MAX)}`, 'a b', 'a?b', 'a#b'])(
    'refuses the slug %j, which is no slug the daemon serves, so no address leaves /apps/<slug>/',
    (slug) => {
      expect(() => appAddress(ORIGIN, slug, CODE)).toThrow(`no application has the slug ${JSON.stringify(slug)}`);
    },
  );

  it('takes the longest slug the daemon allows', () => {
    const slug = `a${'0'.repeat(SLUG_MAX - 1)}`;
    expect(slug).toHaveLength(SLUG_MAX);
    expect(new URL(appAddress(ORIGIN, slug, CODE)).pathname).toBe(`/apps/${slug}/`);
  });
});

describe('how old a code may be before the page asks for another (R3, R36)', () => {
  it('lives as long as the daemon’s, which this module cannot import: the two are held equal here', () => {
    expect(CODE_LIFE_MS).toBe(OPENING_CODE_MS);
  });

  it('is fresh for 10 s less than that, which a new tab needs to load and trade it', () => {
    expect(CODE_FRESH_MS).toBe(CODE_LIFE_MS - TRADE_MARGIN_MS);
    expect([0, 1, JUST_FRESH].map((age) => codeIsFresh(ASKED_AT, ASKED_AT + age))).toEqual([true, true, true]);
    expect([JUST_OLD, OLD, NEARLY_DEAD, DEAD, HOURS_OLD].map((age) => codeIsFresh(ASKED_AT, ASKED_AT + age))).toEqual([
      false,
      false,
      false,
      false,
      false,
    ]);
  });

  it('is never fresh when the clock went back since it was asked', () => {
    expect(codeIsFresh(THEN, BACK)).toBe(false);
  });
});

describe('why an application cannot be opened, in plain words (R36)', () => {
  it('files changed', () => {
    expect(notReadyLine('files changed')).toBe('its files have changed since it was built, so asha does not serve it');
  });

  it('a team not installed names the team', () => {
    expect(notReadyLine('team notes_team not installed')).toBe('its team, notes_team, is not installed');
  });

  it('a state it has no words for is a defect, thrown and so shown, not worded as if it were known', () => {
    expect(() => notReadyLine('on fire' as 'files changed')).toThrow(
      'the daemon listed an application in a state this page has no words for: on fire',
    );
  });
});

/** An application's run, as `GET /v1/apps/run` gives it: its roster, and the members of it online. */
function run(online: readonly string[], up: boolean): AppRunState {
  return {
    app: 'notes',
    team: 'notes_team',
    channel: 'app-notes',
    up,
    roster: ['director', 'writer'].map((member) => ({ member, entry: member === 'director', model: 'm' })),
    tools: [],
    agents: online.map((member) => ({ handle: `${member}-1`, member })),
  };
}

describe('whether an application’s team is running (R36)', () => {
  it.each([
    ['every member online', run(['director', 'writer'], true), 'running'],
    ['no member online', run([], false), 'not running'],
    ['some of its members online', run(['writer'], false), 'partly running'],
  ] as const)('%s: %s', (_label, state, expected) => {
    expect(teamState(state)).toBe(expected);
  });
});

/** An application as a module declares it: its slug and its title. */
interface Named {
  readonly slug: string;
  readonly title: string;
}

/** Every application the tree's modules declare: a directory under modules/ with no module.json is a pack, not a module. */
function applications(): Named[] {
  const modules = join(ROOT, 'modules');
  return readdirSync(modules, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(modules, entry.name, 'module.json')))
    .flatMap((entry) => {
      const manifest = JSON.parse(readFileSync(join(modules, entry.name, 'module.json'), 'utf8')) as {
        readonly kind: string;
        readonly application?: Named;
      };
      return manifest.kind === 'Application' && manifest.application !== undefined ? [manifest.application] : [];
    });
}

/** The files of the list's own code, which name no application. */
const LIST_FILES = ['src/portal/apps-model.ts', 'src/portal/apps-view.ts'] as const;

/**
 * Each place a file names one of `named`: its slug between quotes or slashes, its title as a whole word. Matches
 * `'notes-app'`, `/apps/notes-app/` and `Opens Notes App`; rejects `the notes-apps list` and `Notes Applications`.
 */
function namings(
  files: readonly { readonly path: string; readonly text: string }[],
  named: readonly Named[],
): string[] {
  return files.flatMap(({ path, text }) =>
    named.flatMap(({ slug, title }) => {
      const found: string[] = [];
      // Matches a slug between two of a quote, a back quote and a slash: "'notes-app'", "/notes-app/"; rejects "notes-apps".
      // https://regex101.com/?regex=%5B%27%22%60%2F%5Dnotes-app%5B%27%22%60%2F%5D&testString=%27notes-app%27%0Anotes-apps
      const quoted = new RegExp(`['"\`/]${slug}['"\`/]`, 'i');
      // Matches a title as a word: "Opens Notes App in a tab"; rejects "Notes Applications".
      // https://regex101.com/?regex=%5CbNotes%20App%5Cb&testString=Opens%20Notes%20App%20in%20a%20tab%0ANotes%20Applications
      const worded = new RegExp(`\\b${title}\\b`);
      if (quoted.test(text)) found.push(`${path}: the slug ${slug}`);
      if (worded.test(text)) found.push(`${path}: the title ${title}`);
      return found;
    }),
  );
}

describe('no application is named in the portal’s code (R36)', () => {
  const named = applications();

  it('finds the applications the tree declares, so the check below has something to look for', () => {
    expect(named.length).toBeGreaterThan(0);
  });

  it('the list’s modules and the page’s Applications view name none of them', () => {
    const page = readFileSync(join(ROOT, 'portal', 'index.html'), 'utf8');
    const view = page.slice(page.indexOf('<section id="view-apps"'), page.indexOf('<section id="view-status"'));
    expect(view).toContain('id="apps-list"');
    const files = [
      ...LIST_FILES.map((path) => ({ path, text: readFileSync(join(ROOT, path), 'utf8') })),
      { path: 'portal/index.html (the Applications view)', text: view },
    ];
    expect(namings(files, named)).toEqual([]);
  });

  it.each([
    ['a slug in quotes', "const open = 'notes-app';", 'the slug notes-app'],
    ['a slug in a path', 'const page = `/apps/notes-app/`;', 'the slug notes-app'],
    ['a title as a word', '// Opens Notes App in a tab', 'the title Notes App'],
  ])('names a file with %s', (_label, text, found) => {
    expect(namings([{ path: 'src/portal/x.ts', text }], [{ slug: 'notes-app', title: 'Notes App' }])).toEqual([
      `src/portal/x.ts: ${found}`,
    ]);
  });

  it('leaves alone a word that merely contains a slug or a title', () => {
    expect(
      namings(
        [{ path: 'src/portal/x.ts', text: '// the notes-apps list; Notes Applications' }],
        [{ slug: 'notes-app', title: 'Notes App' }],
      ),
    ).toEqual([]);
  });
});

describe('reading a list a few at a time (R36; review M7)', () => {
  /** A read of `n` that takes a turn, keeping how many were out at once. */
  function reads() {
    const state = { out: 0, peak: 0, started: [] as number[] };
    const read = async (n: number): Promise<number> => {
      state.out += 1;
      state.peak = Math.max(state.peak, state.out);
      state.started.push(n);
      await new Promise((resolveTurn) => setImmediate(resolveTurn));
      state.out -= 1;
      return n * n;
    };
    return { state, read };
  }
  const SIZE = 3;
  const TEN = Array.from({ length: 10 }, (_, i) => i);

  it('has no more than the bound out at once, and answers in the order of the list', async () => {
    const { state, read } = reads();
    const answers = await inBatches(TEN, SIZE, read);
    expect([answers, state.peak]).toEqual([TEN.map((n) => n * n), SIZE]);
  });

  it('asks for nothing of an empty list, and for all of a short one at once', async () => {
    const { state, read } = reads();
    expect(await inBatches([], SIZE, read)).toEqual([]);
    expect(await inBatches([1, 2], SIZE, read)).toEqual([1, 4]);
    expect(state.peak).toBe(2);
  });

  it('tests `stop` before each batch, and asks for no more once it says so, giving what it had (step 17 review, Minor 3)', async () => {
    const { state, read } = reads();
    const asked: number[] = [];
    const stop = (): boolean => {
      asked.push(state.started.length);
      return state.started.length >= SIZE;
    };
    expect(await inBatches(TEN, SIZE, read, stop)).toEqual([0, 1, 4]);
    // Asked before each of the four batches: when nothing had been read, and then, three having been, each time yes.
    expect([asked, state.started]).toEqual([
      [0, SIZE, SIZE, SIZE],
      [0, 1, 2],
    ]);
    // A `stop` that never says so reads them all, as no `stop` does.
    const all = reads();
    expect(await inBatches(TEN, SIZE, all.read, () => false)).toEqual(TEN.map((n) => n * n));
  });

  it('starts no later batch once one has failed, and says what failed', async () => {
    const { state } = reads();
    const failing = async (n: number): Promise<number> => {
      state.started.push(n);
      await new Promise((resolveTurn) => setImmediate(resolveTurn));
      if (n === 1) throw new Error('read 1 failed');
      return n;
    };
    await expect(inBatches(TEN, SIZE, failing)).rejects.toThrow('read 1 failed');
    // The batch that failed had its three; the rest of the list was never asked.
    expect(state.started).toEqual([0, 1, 2]);
  });
});
