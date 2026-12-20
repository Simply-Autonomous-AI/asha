// The portal's Applications view (src/portal/apps-view.ts; docs/plans/chat.md R36, step 17, A17), against a fake page
// (tests/helpers/fake-dom.ts) and a scripted client (tests/helpers/fake-daemon-client.ts): the list `GET /v1/apps`
// gives, each application's title, its one line and whether its team runs (`GET /v1/apps/run`), read again each time the
// view is shown or the person comes back to the tab, and never a stale list, an empty one said so, the daemon stopped
// said so in the page's own line; one not ready says why and cannot be opened; text from a manifest only as text.
// Choosing one asks `POST /v1/apps/open` then, not when the list is drawn, and opens its page in a new tab with no
// opener (`noopener`, so the browser gives the tab no copy of this tab's storage, where the portal's key is) at an
// address holding the code alone; after it the page leaves no code and no link, only a button for a tab that did not
// open, which asks for a fresh code and shows a link that goes when it is followed and after 50 s; one application
// whose state cannot be read keeps its row; and the address is one the application's page trades, taking this page's
// key out of its tab.

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { takeAppSession } from '../../src/app-shell/app-session.js';
import { slugOf } from '../../src/app-shell/shell.js';
import { AppsView } from '../../src/portal/apps-view.js';
import { PortalFailure, type DaemonClient } from '../../src/portal/client.js';
import { READ_AT_ONCE } from '../../src/portal/apps-model.js';
import { STOPPING_LINE, UNAUTHORIZED_LINE, UNREACHABLE_LINE } from '../../src/portal/messages.js';
import type { AppRunResponse, AppRunState, AppsResponse, AppSummary } from '../../src/shared/protocol.js';
import { FakeDaemonClient } from '../helpers/fake-daemon-client.js';
import { FAKE_ELEMENT_KINDS, FakeElement, FakeEvent, FakeWindow } from '../helpers/fake-dom.js';
import { until } from '../helpers/until.js';

const ROOT = resolve(import.meta.dirname, '..', '..');
const ORIGIN = 'http://127.0.0.1:52311';
/** The bytes of a secret, which is their 64 hex characters. */
const BYTES = 32;
/** The portal's own credential: what no address, and no tab an application is opened in, may hold. */
const MAIN = 'c3'.repeat(BYTES);
/** Opening codes, one for each time one is asked, and the key a code is traded for. */
const CODE_1 = 'a1'.repeat(BYTES);
const CODE_2 = 'b2'.repeat(BYTES);
const CODE_3 = 'd4'.repeat(BYTES);
const KEY = 'e5'.repeat(BYTES);
/** A page's clock, in milliseconds, when it first asked for a code; and how long after that it is. */
const START = 1_000_000;
const FRESH_AGE = 49_000;
const OLD_AGE = 50_000;
const OK = 200;
const CONFLICT = 409;
/** The contract's minor, as `GET /v1/apps` gives it; and the two members of the team a run is of, all of them online. */
const CONTRACT_MINOR = 5;
const MEMBERS = ['director', 'writer'];
const ALL_ONLINE = MEMBERS.length;
const TWICE = 2;

const NOTES = application('notes', 'Notes', 'Keep notes with a team of agents.');
const SKETCH = application('sketch', 'Sketchpad', 'Draw a picture from words.', {
  api: { member: 'artist', major: 1 },
});

/** An application as `GET /v1/apps` lists it, ready unless `over` says otherwise. */
function application(slug: string, title: string, summary: string, over: Partial<AppSummary> = {}): AppSummary {
  return {
    slug,
    title,
    summary,
    version: '0.1.0',
    bundle: 'f6'.repeat(BYTES),
    contract: { major: 1, minMinor: 0 },
    teams: [`${slug}_team`],
    state: 'ready',
    ...over,
  };
}

/** What `GET /v1/apps` answers: these applications. */
function listing(...apps: AppSummary[]): AppsResponse {
  return { contract: { major: 1, minor: CONTRACT_MINOR }, capabilities: [], version: '0.2.9', build: 'b', apps };
}

/** What the client gives of `GET /v1/apps/run`: the run and its history, or the daemon's refusal. */
type RunAnswer = Awaited<ReturnType<DaemonClient['getRun']>>;

/** What `GET /v1/apps/run` answers for an application whose team has `online` of its two members online. */
function ran(slug: string, online: number): RunAnswer {
  const members = MEMBERS;
  const run: AppRunState = {
    app: slug,
    team: `${slug}_team`,
    channel: `app-${slug}`,
    up: online === members.length,
    roster: members.map((member) => ({ member, entry: member === 'director', model: 'm' })),
    tools: [],
    agents: members.slice(0, online).map((member) => ({ handle: `${member}-1`, member })),
  };
  const body: AppRunResponse = { run, history: [] };
  return { status: OK, body };
}

/** The daemon's refusal of a run: a status, and the body it gives. */
function refusal(status: number, error: string, reason: string): RunAnswer {
  return { status, body: { error, reason } };
}

beforeEach(() => {
  Object.entries(FAKE_ELEMENT_KINDS).forEach(([name, kind]) => {
    vi.stubGlobal(name, kind);
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

/** The view's page, as index.html gives it, on a fake window whose `open` is a mock; the view over it. */
function page() {
  const win = new FakeWindow();
  const open = vi.fn<(address: string, target: string, features: string) => null>(() => null);
  // The page's address is given as the worst case: the credential still in it, which an address built from it would carry.
  Object.assign(win, { location: { origin: ORIGIN, href: `${ORIGIN}/#c=${MAIN}`, hash: `#c=${MAIN}` }, open });
  const doc = win.document;
  // The fake document has no visibility: the tab's, which the test changes and tells the page of as a browser does.
  const tab = {
    state: 'visible' as 'visible' | 'hidden',
    handlers: [] as (() => void)[],
    /** The person leaves the tab or comes back to it: the state changes, and the page is told. */
    change(state: 'visible' | 'hidden'): void {
      this.state = state;
      this.handlers.forEach((handler) => {
        handler();
      });
    },
  };
  Object.defineProperty(doc, 'visibilityState', { get: () => tab.state });
  Object.assign(doc, {
    addEventListener: (type: string, handler: () => void): void => {
      if (type === 'visibilitychange') tab.handlers.push(handler);
    },
  });
  const make = (tag: string, id: string, parent: FakeElement = doc.body): FakeElement => {
    const node = doc.createElement(tag);
    node.setAttribute('id', id);
    parent.append(node);
    return node;
  };
  const panel = make('section', 'view-apps');
  const refresh = make('button', 'apps-refresh', panel);
  const status = make('div', 'apps-status', panel);
  const list = make('ul', 'apps-list', panel);
  // The portal's own session, in this tab's storage: nothing the view does may touch it.
  win.sessionStorage.setItem('asha.credential', MAIN);
  win.sessionStorage.setItem('asha.user', 'olga');
  const client = new FakeDaemonClient();
  const clock = { now: START };
  const view = new AppsView(win.asWindow(), client.asClient(), 'olga', () => clock.now);
  return { win, doc, tab, open, panel, refresh, status, list, client, clock, view };
}

type Page = ReturnType<typeof page>;

/** The first descendant of `node` with this class. */
function part(node: FakeElement, className: string): FakeElement | undefined {
  return node.descendants().find((each) => each.className.split(' ').includes(className));
}

/** What each entry of the list shows, by its parts. */
function shown(list: FakeElement): unknown[] {
  return list.children.map((entry) => ({
    app: entry.getAttribute('data-app'),
    title: part(entry, 'app-title')?.textContent,
    summary: part(entry, 'app-summary')?.textContent,
    team: part(entry, 'app-team')?.textContent,
    problem: part(entry, 'app-problem')?.textContent,
    open: part(entry, 'app-open')?.getAttribute('aria-label'),
    note: part(entry, 'app-note')?.textContent,
  }));
}

/** The application list the page holds, drawn: `getApps` and each run answered. */
async function drawn(p: Page, apps: AppSummary[], runs: Record<string, RunAnswer>): Promise<void> {
  p.client.getApps.mockResolvedValue(listing(...apps));
  p.client.getRun.mockImplementation((slug) => Promise.resolve(runs[slug] ?? ran(slug, 0)));
  await p.view.refresh();
}

/** The entry's button, or its link. */
function control(p: Page, slug: string, kind: 'app-open' | 'app-again' | 'app-link'): FakeElement {
  const entry = p.list.children.find((each) => each.getAttribute('data-app') === slug);
  const found = entry === undefined ? undefined : part(entry, kind);
  if (found === undefined) throw new Error(`the list has no ${kind} for ${slug}`);
  return found;
}

describe('the list of applications (R36)', () => {
  it('shows each application with its title, its one line and whether its team runs, and a button named for it', async () => {
    const p = page();
    await drawn(p, [NOTES, SKETCH], { notes: ran('notes', ALL_ONLINE), sketch: ran('sketch', 0) });
    expect(shown(p.list)).toEqual([
      {
        app: 'notes',
        title: 'Notes',
        summary: 'Keep notes with a team of agents.',
        team: 'Team running.',
        problem: undefined,
        open: 'Open Notes in a new tab',
        note: undefined,
      },
      {
        app: 'sketch',
        title: 'Sketchpad',
        summary: 'Draw a picture from words.',
        team: 'Team not running.',
        problem: undefined,
        open: 'Open Sketchpad in a new tab',
        note: undefined,
      },
    ]);
    expect(p.client.getRun.mock.calls).toEqual([['notes'], ['sketch']]);
    expect(p.status.textContent).toBe('');
  });

  it('asks for no code and opens no tab while it draws the list: a code is for the person’s choice', async () => {
    const p = page();
    await drawn(p, [NOTES, SKETCH], {});
    expect([p.client.openApp.mock.calls, p.open.mock.calls]).toEqual([[], []]);
  });

  it('says a team with only some of its members online is partly running', async () => {
    const p = page();
    await drawn(p, [NOTES], { notes: ran('notes', 1) });
    expect(part(p.list, 'app-team')?.textContent).toBe('Team partly running.');
  });

  it('says why an application that is not ready cannot be opened, in plain words, and gives it no button', async () => {
    const p = page();
    const changed = application('changed', 'Changed', 'Its files moved.', { state: 'files changed' });
    const missing = application('missing', 'Missing', 'Its team is gone.', {
      state: 'team missing_team not installed',
    });
    await drawn(p, [changed, missing, NOTES], { notes: ran('notes', ALL_ONLINE) });
    expect(shown(p.list)).toEqual([
      {
        app: 'changed',
        title: 'Changed',
        summary: 'Its files moved.',
        team: undefined,
        problem: 'Cannot be opened: its files have changed since it was built, so asha does not serve it.',
        open: undefined,
        note: undefined,
      },
      {
        app: 'missing',
        title: 'Missing',
        summary: 'Its team is gone.',
        team: undefined,
        problem: 'Cannot be opened: its team, missing_team, is not installed.',
        open: undefined,
        note: undefined,
      },
      expect.objectContaining({ app: 'notes', team: 'Team running.', open: 'Open Notes in a new tab' }),
    ]);
    // Their runs are not asked: the daemon refuses a run of an application that is not ready.
    expect(p.client.getRun.mock.calls).toEqual([['notes']]);
  });

  it('says the daemon’s own words for a ready application whose run it refuses, and gives it no button', async () => {
    const p = page();
    const words = 'the application sketch names api member artist, which is not a member of its team';
    await drawn(p, [SKETCH], { sketch: refusal(CONFLICT, words, 'api_member_missing') });
    expect(shown(p.list)).toEqual([
      expect.objectContaining({
        app: 'sketch',
        team: undefined,
        problem: `Cannot be opened: ${words}.`,
        open: undefined,
      }),
    ]);
  });

  it('says so when none is installed, and draws no list', async () => {
    const p = page();
    await drawn(p, [], {});
    expect([p.status.textContent, p.list.children.length]).toEqual(['No applications are installed.', 0]);
  });

  it('shows text from a manifest as text, never as markup', async () => {
    const p = page();
    const hostile = application('evil', '<img src=x onerror=alert(1)>', '<b>bold</b> & "quoted"');
    await drawn(p, [hostile], {});
    const [entry] = p.list.children;
    expect([
      part(entry as FakeElement, 'app-title')?.textContent,
      part(entry as FakeElement, 'app-summary')?.textContent,
      (entry as FakeElement).descendants().map((each) => each.tagName),
    ]).toEqual(['<img src=x onerror=alert(1)>', '<b>bold</b> & "quoted"', ['H3', 'P', 'P', 'BUTTON']]);
  });

  it('is true again each time it is read: the new answer replaces the old list', async () => {
    const p = page();
    await drawn(p, [NOTES, SKETCH], { notes: ran('notes', 0) });
    await drawn(p, [NOTES], { notes: ran('notes', ALL_ONLINE) });
    expect(shown(p.list)).toEqual([expect.objectContaining({ app: 'notes', team: 'Team running.' })]);
  });

  it('never lets a late answer replace a newer one', async () => {
    const p = page();
    const late = Promise.withResolvers<AppsResponse>();
    p.client.getApps.mockReturnValueOnce(late.promise);
    p.client.getApps.mockResolvedValueOnce(listing(SKETCH));
    p.client.getRun.mockImplementation((slug) => Promise.resolve(ran(slug, 0)));
    const first = p.view.refresh();
    await p.view.refresh();
    late.resolve(listing(NOTES));
    await first;
    expect(shown(p.list)).toEqual([expect.objectContaining({ app: 'sketch' })]);
  });

  it('keeps the person’s place on the button they were on when it is read again', async () => {
    const p = page();
    await drawn(p, [NOTES, SKETCH], {});
    control(p, 'sketch', 'app-open').focus();
    await p.view.refresh();
    expect(p.doc.activeElement).toBe(control(p, 'sketch', 'app-open'));
  });
});

describe('when the list is read again (R36)', () => {
  it('on Refresh', async () => {
    const p = page();
    await drawn(p, [NOTES], {});
    p.client.getApps.mockClear();
    p.refresh.click();
    await until(() => {
      expect(p.client.getApps).toHaveBeenCalledTimes(1);
    });
  });

  it('when the person comes back to the tab while the view is shown', async () => {
    const p = page();
    await drawn(p, [NOTES], {});
    p.client.getApps.mockClear();
    p.tab.change('visible');
    await until(() => {
      expect(p.client.getApps).toHaveBeenCalledTimes(1);
    });
  });

  it('not while the tab goes to the back, and not while another view is shown', async () => {
    const p = page();
    await drawn(p, [NOTES], {});
    p.client.getApps.mockClear();
    p.tab.change('hidden');
    p.panel.hidden = true;
    p.tab.change('visible');
    await new Promise((resolveTurn) => setImmediate(resolveTurn));
    expect(p.client.getApps).not.toHaveBeenCalled();
  });
});

describe('the daemon stopped (R36)', () => {
  it('a stopping daemon is said in the page’s own line, in place of a list that is no longer true, and reported to no one', async () => {
    const p = page();
    await drawn(p, [NOTES, SKETCH], {});
    p.client.getApps.mockRejectedValueOnce(new PortalFailure('stopping', STOPPING_LINE));
    await p.view.refresh();
    expect([p.status.textContent, p.list.children.length, p.client.report.mock.calls]).toEqual([STOPPING_LINE, 0, []]);
  });

  it('a daemon gone is said as every view says it, the failure line then the unreachable one', async () => {
    const p = page();
    await drawn(p, [NOTES], {});
    const line = '✗ request_failed: /v1/apps could not be sent (TypeError)\n';
    p.client.getApps.mockRejectedValueOnce(new PortalFailure('report', line, 'request_failed', '/v1/apps TypeError'));
    p.client.report.mockResolvedValueOnce('unreachable');
    await p.view.refresh();
    expect([p.status.textContent, p.list.children.length]).toEqual([`${line}${UNREACHABLE_LINE}`, 0]);
    expect(p.client.report.mock.calls).toEqual([['request_failed', '/v1/apps TypeError']]);
  });

  it('is drawn again once the daemon answers', async () => {
    const p = page();
    p.client.getApps.mockRejectedValueOnce(new PortalFailure('stopping', STOPPING_LINE));
    await p.view.refresh();
    await drawn(p, [NOTES], {});
    expect([p.status.textContent, p.list.children.length]).toEqual(['', 1]);
  });
});

describe('choosing an application (R36; A17)', () => {
  it('asks for a code when chosen, then opens that application’s page in a new tab with the code alone', async () => {
    const p = page();
    await drawn(p, [NOTES, SKETCH], {});
    p.client.openApp.mockResolvedValueOnce({ code: CODE_1 });
    control(p, 'notes', 'app-open').click();
    await until(() => {
      expect(p.open).toHaveBeenCalledTimes(1);
    });
    expect([p.client.openApp.mock.calls, p.open.mock.calls]).toEqual([
      [['notes', 'olga']],
      [[`${ORIGIN}/apps/notes/#o=${CODE_1}`, '_blank', 'noopener,noreferrer']],
    ]);
  });

  it('opens it with no opener, which the browser gives no copy of this tab’s storage: the one rule it relies on', async () => {
    const p = page();
    await drawn(p, [NOTES], {});
    p.client.openApp.mockResolvedValueOnce({ code: CODE_1 });
    control(p, 'notes', 'app-open').click();
    await until(() => {
      expect(p.open).toHaveBeenCalledTimes(1);
    });
    const [, target, features] = p.open.mock.calls[0] ?? [];
    expect([target, features?.split(',').toSorted()]).toEqual(['_blank', ['noopener', 'noreferrer']]);
  });

  it('gives each application a code of its own, and for an application with an API names no user', async () => {
    const p = page();
    await drawn(p, [NOTES, SKETCH], {});
    p.client.openApp.mockResolvedValueOnce({ code: CODE_1 }).mockResolvedValueOnce({ code: CODE_2 });
    control(p, 'notes', 'app-open').click();
    await until(() => {
      expect(p.open).toHaveBeenCalledTimes(1);
    });
    control(p, 'sketch', 'app-open').click();
    await until(() => {
      expect(p.open).toHaveBeenCalledTimes(TWICE);
    });
    expect([p.client.openApp.mock.calls, p.open.mock.calls.map((call) => call[0])]).toEqual([
      [
        ['notes', 'olga'],
        ['sketch', undefined],
      ],
      [`${ORIGIN}/apps/notes/#o=${CODE_1}`, `${ORIGIN}/apps/sketch/#o=${CODE_2}`],
    ]);
  });

  it('holds no key of this page in the address and takes nothing from this tab’s storage', async () => {
    const p = page();
    await drawn(p, [NOTES], {});
    p.client.openApp.mockResolvedValueOnce({ code: CODE_1 });
    control(p, 'notes', 'app-open').click();
    await until(() => {
      expect(p.open).toHaveBeenCalledTimes(1);
    });
    const [address] = p.open.mock.calls[0] ?? [];
    expect([address?.includes(MAIN), [...p.win.sessionStorage.items]]).toEqual([
      false,
      [
        ['asha.credential', MAIN],
        ['asha.user', 'olga'],
      ],
    ]);
  });

  it('opens an address the application’s page trades, and that tab, whatever it was given of this one’s storage, holds no key of the portal', async () => {
    const p = page();
    await drawn(p, [NOTES], {});
    p.client.openApp.mockResolvedValueOnce({ code: CODE_1 });
    control(p, 'notes', 'app-open').click();
    await until(() => {
      expect(p.open).toHaveBeenCalledTimes(1);
    });
    const url = new URL(p.open.mock.calls[0]?.[0] ?? '');
    // The new tab, as a browser that copied this tab's storage into it would leave it: the portal's key is there.
    const stored = new Map([
      ['asha.credential', MAIN],
      ['asha.user', 'olga'],
    ]);
    const replaced: string[] = [];
    const tab = {
      location: { hash: url.hash, pathname: url.pathname, search: url.search },
      history: {
        replaceState: (_data: unknown, _unused: string, address: string) => {
          replaced.push(address);
        },
      },
      sessionStorage: {
        get length(): number {
          return stored.size;
        },
        key: (index: number): string | null => [...stored.keys()][index] ?? null,
        getItem: (key: string): string | null => stored.get(key) ?? null,
        setItem: (key: string, value: string): void => {
          stored.set(key, value);
        },
        removeItem: (key: string): void => {
          stored.delete(key);
        },
      },
      addEventListener: () => undefined,
    };
    const requests: { path: string; bearer: string | null }[] = [];
    vi.stubGlobal('fetch', (path: string, init: RequestInit = {}) => {
      requests.push({ path, bearer: new Headers(init.headers).get('authorization') });
      return Promise.resolve(
        new Response(JSON.stringify({ key: KEY, app: 'notes', user: 'olga', expiresAt: '2026-12-17T00:00:00.000Z' }), {
          status: OK,
        }),
      );
    });
    expect(slugOf(url.pathname)).toBe('notes');
    const session = await takeAppSession(tab as unknown as Window, 'notes');
    expect([
      session,
      requests,
      replaced,
      [...stored.keys()],
      [...stored.values()].some((value) => value.includes(MAIN)),
    ]).toEqual([
      { key: KEY, user: 'olga' },
      [{ path: '/v1/apps/key', bearer: `Bearer ${CODE_1}` }],
      [url.pathname],
      ['asha.app.notes'],
      false,
    ]);
  });

  it('says it is asking, then only that it opened the tab', async () => {
    const p = page();
    await drawn(p, [NOTES], {});
    const code = Promise.withResolvers<{ code: string }>();
    p.client.openApp.mockReturnValueOnce(code.promise);
    control(p, 'notes', 'app-open').click();
    expect(p.status.textContent).toBe('Asking the daemon to open Notes…');
    code.resolve({ code: CODE_1 });
    await until(() => {
      expect(p.status.textContent).toBe('Asked your browser to open Notes in a new tab.');
    });
  });

  it('ignores a second choice while the first is still asking', async () => {
    const p = page();
    await drawn(p, [NOTES], {});
    const code = Promise.withResolvers<{ code: string }>();
    p.client.openApp.mockReturnValueOnce(code.promise);
    const button = control(p, 'notes', 'app-open');
    button.click();
    control(p, 'notes', 'app-open').click();
    code.resolve({ code: CODE_1 });
    await until(() => {
      expect(p.open).toHaveBeenCalledTimes(1);
    });
    expect(p.client.openApp).toHaveBeenCalledTimes(1);
  });

  it('shows a failure to get a code where it happened, reports it as every view does, and opens nothing', async () => {
    const p = page();
    await drawn(p, [NOTES], {});
    const line = '✗ bad_status: /v1/apps/open answered HTTP 404\n';
    p.client.openApp.mockRejectedValueOnce(new PortalFailure('report', line, 'bad_status', '/v1/apps/open 404'));
    control(p, 'notes', 'app-open').click();
    await until(() => {
      expect(p.status.textContent).toBe(line);
    });
    expect([p.open.mock.calls, p.client.report.mock.calls, part(p.list, 'app-note')]).toEqual([
      [],
      [['bad_status', '/v1/apps/open 404']],
      undefined,
    ]);
  });
});

describe('after the tab was asked for (R36; review I1, M1, M4, M9)', () => {
  /** Chooses Notes with `code`, and waits until its tab was asked for: the page cannot know whether the browser opened it. */
  async function chosen(p: Page, code: string): Promise<void> {
    p.client.openApp.mockResolvedValueOnce({ code });
    const before = p.open.mock.calls.length;
    control(p, 'notes', 'app-open').click();
    await until(() => {
      expect(p.open.mock.calls).toHaveLength(before + 1);
    });
  }

  /** Chooses "Didn't open?" under Notes, answered with `code`, and waits for the link it gives. */
  async function askedAgain(p: Page, code: string): Promise<void> {
    p.client.openApp.mockResolvedValueOnce({ code });
    control(p, 'notes', 'app-again').click();
    await until(() => {
      expect(part(p.list, 'app-link')).toBeDefined();
    });
  }

  /** Every word and every attribute the list holds that could hold a code or an address, in one string. */
  function held(p: Page): string {
    const attributes = ['href', 'src', 'title', 'aria-label', 'data-focus', 'data-app', 'class', 'id', 'value'];
    return [p.list, ...p.list.descendants()]
      .flatMap((node) => [node.textContent, ...attributes.map((name) => node.getAttribute(name) ?? '')])
      .join('\n');
  }

  /** What the view keeps of each choice, as text: a code kept in its map would be in it. */
  function kept(p: Page): string {
    return JSON.stringify([...(Reflect.get(p.view, 'openings') as Map<string, unknown>)]);
  }

  /** The delays of the timers the page set and has not run. */
  function delays(p: Page): number[] {
    return [...p.win.timers.values()].map((timer) => timer.ms);
  }

  it('says only that it opened the tab, and leaves a small button: no link, no code, no address anywhere', async () => {
    const p = page();
    await drawn(p, [NOTES], {});
    await chosen(p, CODE_1);
    expect(p.status.textContent).toBe('Asked your browser to open Notes in a new tab.');
    expect([
      part(p.list, 'app-note')?.textContent,
      control(p, 'notes', 'app-again').getAttribute('aria-label'),
      part(p.list, 'app-link'),
      p.list.descendants().some((node) => node.getAttribute('href') !== null),
      held(p).includes(CODE_1),
      p.status.textContent.includes(CODE_1),
      kept(p).includes(CODE_1),
      kept(p).includes('#o='),
    ]).toEqual(["Didn't open?", "Didn't open? Get a link to open Notes", undefined, false, false, false, false, false]);
  });

  it('draws no “Didn’t open?” under an application that is no longer ready when the page is read again, and keeps nothing of its choice (step 17 review, Minor 6)', async () => {
    const p = page();
    await drawn(p, [NOTES], {});
    await chosen(p, CODE_1);
    await askedAgain(p, CODE_2);
    expect(delays(p)).toEqual([OLD_AGE]);
    await drawn(p, [{ ...NOTES, state: 'files changed' }], {});
    expect([
      part(p.list, 'app-again'),
      part(p.list, 'app-link'),
      part(p.list, 'app-open'),
      part(p.list, 'app-problem')?.textContent,
      kept(p),
      delays(p),
    ]).toEqual([
      undefined,
      undefined,
      undefined,
      'Cannot be opened: its files have changed since it was built, so asha does not serve it.',
      '[]',
      [],
    ]);
    // And one whose tab was asked for and is then not ready, with no link of its own.
    await drawn(p, [NOTES], {});
    await chosen(p, CODE_3);
    await drawn(p, [{ ...NOTES, state: 'team missing_team not installed' }], {});
    expect([part(p.list, 'app-again'), kept(p)]).toEqual([undefined, '[]']);
  });

  it('keeps no code of a tab it asked for after the page is read again either', async () => {
    const p = page();
    await drawn(p, [NOTES], {});
    await chosen(p, CODE_1);
    await p.view.refresh();
    expect([held(p).includes(CODE_1), kept(p).includes(CODE_1), part(p.list, 'app-again') === undefined]).toEqual([
      false,
      false,
      false,
    ]);
  });

  it('“Didn’t open?” asks for a fresh code and opens no tab: it gives a real link, in a new tab with no opener', async () => {
    const p = page();
    await drawn(p, [NOTES], {});
    await chosen(p, CODE_1);
    await askedAgain(p, CODE_2);
    const link = control(p, 'notes', 'app-link');
    expect([
      link.tagName,
      link.textContent,
      link.getAttribute('href'),
      link.getAttribute('target'),
      link.getAttribute('rel'),
      p.client.openApp.mock.calls,
      p.open.mock.calls.length,
      p.status.textContent,
      held(p).includes(CODE_1),
    ]).toEqual([
      'A',
      'Open Notes',
      `${ORIGIN}/apps/notes/#o=${CODE_2}`,
      '_blank',
      'noopener noreferrer',
      [
        ['notes', 'olga'],
        ['notes', 'olga'],
      ],
      1,
      'Choose the link under Notes. It works once.',
      false,
    ]);
  });

  it('says it is asking while “Didn’t open?” is answered, and ignores a second choice then', async () => {
    const p = page();
    await drawn(p, [NOTES], {});
    await chosen(p, CODE_1);
    const code = Promise.withResolvers<{ code: string }>();
    p.client.openApp.mockReturnValueOnce(code.promise);
    control(p, 'notes', 'app-again').click();
    control(p, 'notes', 'app-again').click();
    expect([p.status.textContent, p.client.openApp.mock.calls.length]).toEqual([
      'Asking the daemon for a link to Notes…',
      2,
    ]);
    code.resolve({ code: CODE_2 });
    await until(() => {
      expect(part(p.list, 'app-link')).toBeDefined();
    });
    expect(p.client.openApp).toHaveBeenCalledTimes(2);
  });

  it('shows a failure to get the code for a link where it happened, reports it, and keeps the button', async () => {
    const p = page();
    await drawn(p, [NOTES], {});
    await chosen(p, CODE_1);
    const line = '✗ bad_status: /v1/apps/open answered HTTP 409\n';
    p.client.openApp.mockRejectedValueOnce(new PortalFailure('report', line, 'bad_status', '/v1/apps/open 409'));
    control(p, 'notes', 'app-again').click();
    await until(() => {
      expect(p.status.textContent).toBe(line);
    });
    expect([part(p.list, 'app-link'), part(p.list, 'app-again') === undefined, p.client.report.mock.calls]).toEqual([
      undefined,
      false,
      [['bad_status', '/v1/apps/open 409']],
    ]);
  });

  it('the link goes when it is followed: the browser follows it itself, with no new request, and nothing is left', async () => {
    const p = page();
    await drawn(p, [NOTES], {});
    await chosen(p, CODE_1);
    await askedAgain(p, CODE_2);
    p.clock.now = START + FRESH_AGE;
    const click = control(p, 'notes', 'app-link').dispatch(new FakeEvent('click'));
    // A click on a link is never a blocked tab: the browser opens it, and the page opens nothing of its own.
    expect([click.defaultPrevented, p.client.openApp.mock.calls.length, p.open.mock.calls.length]).toEqual([
      false,
      2,
      1,
    ]);
    expect([p.status.textContent, kept(p).includes(CODE_2)]).toEqual([
      'Asked your browser to open Notes in a new tab.',
      false,
    ]);
    // The page draws again a task later, so that the browser follows the link before it is taken out of the page.
    expect(delays(p)).toEqual([0]);
    p.win.runTimers();
    expect([part(p.list, 'app-link'), part(p.list, 'app-again'), held(p).includes(CODE_2), delays(p)]).toEqual([
      undefined,
      undefined,
      false,
      [],
    ]);
  });

  it('a second click on a link that was followed asks for another code and does not follow the spent one', async () => {
    const p = page();
    await drawn(p, [NOTES], {});
    await chosen(p, CODE_1);
    await askedAgain(p, CODE_2);
    const link = control(p, 'notes', 'app-link');
    link.dispatch(new FakeEvent('click'));
    p.client.openApp.mockResolvedValueOnce({ code: CODE_3 });
    const second = link.dispatch(new FakeEvent('click'));
    expect(second.defaultPrevented).toBe(true);
    await until(() => {
      expect(part(p.list, 'app-link')?.getAttribute('href')).toBe(`${ORIGIN}/apps/notes/#o=${CODE_3}`);
    });
    expect(p.open.mock.calls).toHaveLength(1);
  });

  it('a middle click on a fresh link follows it as a click does: the browser opens the tab itself, and the link goes with its spent code (step 17 review, Minor 1)', async () => {
    const p = page();
    await drawn(p, [NOTES], {});
    await chosen(p, CODE_1);
    await askedAgain(p, CODE_2);
    p.clock.now = START + FRESH_AGE;
    const middle = control(p, 'notes', 'app-link').dispatch(new FakeEvent('auxclick', { button: 1 }));
    expect([middle.defaultPrevented, p.client.openApp.mock.calls.length, p.open.mock.calls.length]).toEqual([
      false,
      2,
      1,
    ]);
    expect([p.status.textContent, kept(p).includes(CODE_2), delays(p)]).toEqual([
      'Asked your browser to open Notes in a new tab.',
      false,
      [0],
    ]);
    p.win.runTimers();
    expect([part(p.list, 'app-link'), held(p).includes(CODE_2), delays(p)]).toEqual([undefined, false, []]);
  });

  it('a middle click on a link older than 50 seconds is not followed either: a new code is asked for and shown', async () => {
    const p = page();
    await drawn(p, [NOTES], {});
    await chosen(p, CODE_1);
    await askedAgain(p, CODE_2);
    p.clock.now = START + OLD_AGE;
    p.client.openApp.mockResolvedValueOnce({ code: CODE_3 });
    const middle = control(p, 'notes', 'app-link').dispatch(new FakeEvent('auxclick', { button: 1 }));
    expect(middle.defaultPrevented).toBe(true);
    await until(() => {
      expect(part(p.list, 'app-link')?.getAttribute('href')).toBe(`${ORIGIN}/apps/notes/#o=${CODE_3}`);
    });
    expect([p.open.mock.calls.length, held(p).includes(CODE_2)]).toEqual([1, false]);
  });

  it('answers no other button than the middle one: a secondary button’s auxclick leaves the link, and the code in it, as it was', async () => {
    const p = page();
    await drawn(p, [NOTES], {});
    await chosen(p, CODE_1);
    await askedAgain(p, CODE_2);
    const secondary = control(p, 'notes', 'app-link').dispatch(new FakeEvent('auxclick', { button: 2 }));
    expect([
      secondary.defaultPrevented,
      p.client.openApp.mock.calls.length,
      part(p.list, 'app-link')?.getAttribute('href'),
      delays(p),
    ]).toEqual([false, 2, `${ORIGIN}/apps/notes/#o=${CODE_2}`, [OLD_AGE]]);
  });

  it('the link goes after 50 seconds if it was not followed, and the button is back for another', async () => {
    const p = page();
    await drawn(p, [NOTES], {});
    await chosen(p, CODE_1);
    await askedAgain(p, CODE_2);
    expect(delays(p)).toEqual([OLD_AGE]);
    p.win.runTimers();
    expect([
      part(p.list, 'app-link'),
      part(p.list, 'app-again')?.textContent,
      held(p).includes(CODE_2),
      kept(p).includes(CODE_2),
      delays(p),
    ]).toEqual([undefined, "Didn't open?", false, false, []]);
  });

  it('a link older than 50 seconds by the page’s clock, though its timer did not run, is not followed: a new code is asked for', async () => {
    const p = page();
    await drawn(p, [NOTES], {});
    await chosen(p, CODE_1);
    await askedAgain(p, CODE_2);
    // The Mac slept: the timer has not run, and the clock has moved on.
    p.clock.now = START + OLD_AGE;
    p.client.openApp.mockResolvedValueOnce({ code: CODE_3 });
    const click = control(p, 'notes', 'app-link').dispatch(new FakeEvent('click'));
    expect(click.defaultPrevented).toBe(true);
    await until(() => {
      expect(part(p.list, 'app-link')?.getAttribute('href')).toBe(`${ORIGIN}/apps/notes/#o=${CODE_3}`);
    });
    expect([p.open.mock.calls.length, held(p).includes(CODE_2)]).toEqual([1, false]);
  });

  it('counts a link’s age from the request: a code whose answer came 50 seconds after it was asked for is not shown', async () => {
    const p = page();
    await drawn(p, [NOTES], {});
    await chosen(p, CODE_1);
    const slow = Promise.withResolvers<{ code: string }>();
    p.client.openApp.mockReturnValueOnce(slow.promise);
    control(p, 'notes', 'app-again').click();
    // The request is old when the answer comes, though the answer is new.
    p.clock.now = START + OLD_AGE;
    slow.resolve({ code: CODE_2 });
    await until(() => {
      expect(p.status.textContent).toBe("The code for Notes came too late to use: choose Didn't open? again.");
    });
    expect([
      part(p.list, 'app-link'),
      held(p).includes(CODE_2),
      part(p.list, 'app-again') === undefined,
      delays(p),
    ]).toEqual([undefined, false, false, []]);
  });

  it('sets the link’s timer for what is left of its 50 seconds, not for all of them, when its answer came 20 seconds after the request (step 17 review, Minor 2)', async () => {
    const p = page();
    await drawn(p, [NOTES], {});
    await chosen(p, CODE_1);
    const slow = Promise.withResolvers<{ code: string }>();
    p.client.openApp.mockReturnValueOnce(slow.promise);
    control(p, 'notes', 'app-again').click();
    p.clock.now = START + 20_000;
    slow.resolve({ code: CODE_2 });
    await until(() => {
      expect(part(p.list, 'app-link')).toBeDefined();
    });
    expect(delays(p)).toEqual([30_000]);
  });

  it('counts a tab’s age from the request too: a code whose answer came 50 seconds after it was asked for opens nothing', async () => {
    const p = page();
    await drawn(p, [NOTES], {});
    const slow = Promise.withResolvers<{ code: string }>();
    p.client.openApp.mockReturnValueOnce(slow.promise);
    control(p, 'notes', 'app-open').click();
    p.clock.now = START + OLD_AGE;
    slow.resolve({ code: CODE_1 });
    await until(() => {
      expect(p.status.textContent).toBe('The code for Notes came too late to use: choose Open again.');
    });
    expect([p.open.mock.calls.length, part(p.list, 'app-note'), kept(p).includes(CODE_1)]).toEqual([
      0,
      undefined,
      false,
    ]);
  });

  it('moves focus to the link when it takes the button’s place, and to the Open button when it goes', async () => {
    const p = page();
    await drawn(p, [NOTES], {});
    await chosen(p, CODE_1);
    control(p, 'notes', 'app-again').focus();
    await askedAgain(p, CODE_2);
    expect(p.doc.activeElement).toBe(control(p, 'notes', 'app-link'));
    control(p, 'notes', 'app-link').dispatch(new FakeEvent('click'));
    p.win.runTimers();
    expect(p.doc.activeElement).toBe(control(p, 'notes', 'app-open'));
  });

  it('leaves focus where the person put it when the link comes, if they went elsewhere while it was asked for', async () => {
    const p = page();
    await drawn(p, [NOTES, SKETCH], {});
    await chosen(p, CODE_1);
    control(p, 'notes', 'app-again').focus();
    const slow = Promise.withResolvers<{ code: string }>();
    p.client.openApp.mockReturnValueOnce(slow.promise);
    control(p, 'notes', 'app-again').click();
    control(p, 'sketch', 'app-open').focus();
    slow.resolve({ code: CODE_2 });
    await until(() => {
      expect(part(p.list, 'app-link')).toBeDefined();
    });
    expect(p.doc.activeElement).toBe(control(p, 'sketch', 'app-open'));
  });

  it('reading the list again drops a link whose code is old, and keeps one that is fresh', async () => {
    const p = page();
    await drawn(p, [NOTES], {});
    await chosen(p, CODE_1);
    await askedAgain(p, CODE_2);
    p.clock.now = START + FRESH_AGE;
    await p.view.refresh();
    const fresh = part(p.list, 'app-link')?.getAttribute('href');
    p.clock.now = START + OLD_AGE;
    await p.view.refresh();
    expect([
      fresh,
      part(p.list, 'app-link'),
      part(p.list, 'app-again')?.textContent,
      held(p).includes(CODE_2),
      delays(p),
    ]).toEqual([`${ORIGIN}/apps/notes/#o=${CODE_2}`, undefined, "Didn't open?", false, []]);
  });

  it('is not left behind for an application that is no longer listed, nor its timer', async () => {
    const p = page();
    await drawn(p, [NOTES, SKETCH], {});
    await chosen(p, CODE_1);
    await askedAgain(p, CODE_2);
    await drawn(p, [SKETCH], {});
    expect([p.list.children.length, part(p.list, 'app-link'), kept(p), delays(p)]).toEqual([1, undefined, '[]', []]);
  });

  it('keeps a choice that is still asking when the list is read again, so a second choice is still ignored', async () => {
    const p = page();
    await drawn(p, [NOTES], {});
    const slow = Promise.withResolvers<{ code: string }>();
    p.client.openApp.mockReturnValueOnce(slow.promise);
    control(p, 'notes', 'app-open').click();
    await p.view.refresh();
    control(p, 'notes', 'app-open').click();
    slow.resolve({ code: CODE_1 });
    await until(() => {
      expect(p.open).toHaveBeenCalledTimes(1);
    });
    expect(p.client.openApp).toHaveBeenCalledTimes(1);
  });
});

describe('one application whose state cannot be read (R36; review I2)', () => {
  const line = '✗ bad_status: /v1/apps/run answered HTTP 500\n';
  const broken = (): PortalFailure => new PortalFailure('report', line, 'bad_status', '/v1/apps/run 500');
  const OTHER = application('other', 'Other', 'One more.');

  /** Lists `apps`; each run answers, but those of `failing`, which fail as `failure` says. */
  async function read(p: Page, apps: AppSummary[], failing: string[], failure: () => Error = broken): Promise<void> {
    p.client.getApps.mockResolvedValue(listing(...apps));
    p.client.getRun.mockImplementation((slug) =>
      failing.includes(slug) ? Promise.reject(failure()) : Promise.resolve(ran(slug, ALL_ONLINE)),
    );
    await p.view.refresh();
  }

  it('keeps its row and its Open button, says its state is not known, and says and reports the failure once', async () => {
    const p = page();
    await read(p, [NOTES, SKETCH, OTHER], ['sketch']);
    expect(shown(p.list)).toEqual([
      expect.objectContaining({ app: 'notes', team: 'Team running.', open: 'Open Notes in a new tab' }),
      expect.objectContaining({
        app: 'sketch',
        team: 'Team state not known.',
        problem: undefined,
        open: 'Open Sketchpad in a new tab',
      }),
      expect.objectContaining({ app: 'other', team: 'Team running.', open: 'Open Other in a new tab' }),
    ]);
    expect(p.status.textContent).toBe(`Could not read the team state of 1 of 3 applications:\n${line}`);
    expect(p.client.report.mock.calls).toEqual([['bad_status', '/v1/apps/run 500']]);
  });

  it('counts, of the applications whose runs it asked for, the ones that failed: one that is not ready is not among them (step 17 review, Minor 5)', async () => {
    const p = page();
    const missing = application('missing', 'Missing', 'Its team is gone.', {
      state: 'team missing_team not installed',
    });
    await read(p, [NOTES, missing, SKETCH], ['sketch']);
    expect(p.status.textContent).toBe(`Could not read the team state of 1 of 2 applications:\n${line}`);
    // None of them ready is none asked for, and none failed: nothing to say.
    await read(p, [missing], []);
    expect(p.status.textContent).toBe('');
  });

  it('opens it all the same: opening needs no run', async () => {
    const p = page();
    await read(p, [SKETCH], ['sketch']);
    p.client.openApp.mockResolvedValueOnce({ code: CODE_1 });
    control(p, 'sketch', 'app-open').click();
    await until(() => {
      expect(p.open).toHaveBeenCalledTimes(1);
    });
    expect(p.open.mock.calls[0]?.[0]).toBe(`${ORIGIN}/apps/sketch/#o=${CODE_1}`);
  });

  it('says and reports the first failure once when several fail, and counts them', async () => {
    const p = page();
    await read(p, [NOTES, SKETCH, OTHER], ['notes', 'other']);
    expect([
      shown(p.list).map((entry) => (entry as { team: string }).team),
      p.status.textContent,
      p.client.report.mock.calls,
    ]).toEqual([
      ['Team state not known.', 'Team running.', 'Team state not known.'],
      `Could not read the team state of 2 of 3 applications:\n${line}`,
      [['bad_status', '/v1/apps/run 500']],
    ]);
  });

  it('reports a failure that is not the daemon’s refusal as every view does, by the error’s name alone', async () => {
    const p = page();
    await read(p, [NOTES], ['notes'], () => new TypeError('secret detail'));
    expect(p.status.textContent).toBe(
      'Could not read the team state of 1 of 1 application:\n✗ exception: TypeError: secret detail\n',
    );
    expect(p.client.report.mock.calls).toEqual([['exception', expect.stringContaining('TypeError')]]);
    expect(JSON.stringify(p.client.report.mock.calls)).not.toContain('secret detail');
  });

  it.each([
    ['a 401', () => new PortalFailure('unauthorized', UNAUTHORIZED_LINE), UNAUTHORIZED_LINE],
    ['a daemon that is stopping', () => new PortalFailure('stopping', STOPPING_LINE), STOPPING_LINE],
  ])(
    '%s on one run fails the whole list, as for every route: said in the page’s own line, reported to no one',
    async (_label, failure, said) => {
      const p = page();
      await read(p, [NOTES, SKETCH, OTHER], ['sketch'], failure);
      expect([p.list.children.length, p.status.textContent, p.client.report.mock.calls]).toEqual([0, said, []]);
    },
  );

  it('a 401 on the list itself fails it the same way, and is said as the page says it', async () => {
    const p = page();
    await drawn(p, [NOTES], {});
    p.client.getApps.mockRejectedValueOnce(new PortalFailure('unauthorized', UNAUTHORIZED_LINE));
    await p.view.refresh();
    expect([p.list.children.length, p.status.textContent, p.client.report.mock.calls]).toEqual([
      0,
      UNAUTHORIZED_LINE,
      [],
    ]);
  });
});

describe('a reading in progress and readings that overlap (R36; review I3, M7, M8, M10)', () => {
  it('asks for the runs a few at a time, not all at once, and draws the list in its own order', async () => {
    const p = page();
    const apps = Array.from({ length: READ_AT_ONCE * 2 + 1 }, (_, i) =>
      application(`app${String(i)}`, `App ${String(i)}`, 's'),
    );
    let out = 0;
    let peak = 0;
    p.client.getApps.mockResolvedValue(listing(...apps));
    p.client.getRun.mockImplementation(async (slug) => {
      out += 1;
      peak = Math.max(peak, out);
      await new Promise((resolveTurn) => setImmediate(resolveTurn));
      out -= 1;
      return ran(slug, 0);
    });
    await p.view.refresh();
    expect([peak, p.list.children.map((entry) => entry.getAttribute('data-app'))]).toEqual([
      READ_AT_ONCE,
      apps.map((app) => app.slug),
    ]);
  });

  it('asks no later batch of runs for a reading a newer one has taken the place of, so Refresh pressed while readings are slow does not stack them (step 17 review, Minor 3)', async () => {
    const p = page();
    const apps = Array.from({ length: READ_AT_ONCE + 1 }, (_, i) =>
      application(`app${String(i)}`, `App ${String(i)}`, 's'),
    );
    const slugs = apps.map((app) => app.slug);
    const held: { readonly slug: string; readonly answer: (run: RunAnswer) => void }[] = [];
    const answerFrom = (first: number, last: number): void => {
      held.slice(first, last).forEach((each) => {
        each.answer(ran(each.slug, 0));
      });
    };
    p.client.getApps.mockResolvedValue(listing(...apps));
    p.client.getRun.mockImplementation(
      (slug) =>
        new Promise<RunAnswer>((resolve) => {
          held.push({ slug, answer: resolve });
        }),
    );
    // The first reading has its first batch out; a second begins, and has its own; then the first's batch is answered.
    const first = p.view.refresh();
    await until(() => {
      expect(held).toHaveLength(READ_AT_ONCE);
    });
    const second = p.view.refresh();
    await until(() => {
      expect(held).toHaveLength(READ_AT_ONCE * TWICE);
    });
    answerFrom(0, READ_AT_ONCE);
    // The first is no longer the reading: after some turns it has asked for none of the batches it had left.
    await new Promise((resolveTurn) => setImmediate(resolveTurn));
    await new Promise((resolveTurn) => setImmediate(resolveTurn));
    expect(held).toHaveLength(READ_AT_ONCE * TWICE);
    await first;
    answerFrom(READ_AT_ONCE, READ_AT_ONCE * TWICE);
    await until(() => {
      expect(held).toHaveLength(READ_AT_ONCE * TWICE + 1);
    });
    answerFrom(READ_AT_ONCE * TWICE, READ_AT_ONCE * TWICE + 1);
    await second;
    const firstBatch = slugs.slice(0, READ_AT_ONCE);
    expect([held.map((each) => each.slug), p.list.children.length]).toEqual([
      [...firstBatch, ...firstBatch, slugs[READ_AT_ONCE]],
      apps.length,
    ]);
  });

  it('never lets an older reading that fails replace a newer list, and reports its failure all the same', async () => {
    const p = page();
    const early = Promise.withResolvers<AppsResponse>();
    p.client.getApps.mockReturnValueOnce(early.promise);
    p.client.getApps.mockResolvedValueOnce(listing(SKETCH));
    p.client.getRun.mockImplementation((slug) => Promise.resolve(ran(slug, 0)));
    const first = p.view.refresh();
    await p.view.refresh();
    early.reject(
      new PortalFailure('report', '✗ bad_status: /v1/apps answered HTTP 500\n', 'bad_status', '/v1/apps 500'),
    );
    await first;
    expect([shown(p.list), p.status.textContent, p.client.report.mock.calls]).toEqual([
      [expect.objectContaining({ app: 'sketch' })],
      '',
      [['bad_status', '/v1/apps 500']],
    ]);
  });

  it('writes no line of a failure after a newer reading has said its own', async () => {
    const p = page();
    p.client.getApps.mockRejectedValueOnce(
      new PortalFailure('report', '✗ bad_status: /v1/apps answered HTTP 500\n', 'bad_status', '/v1/apps 500'),
    );
    const slow = Promise.withResolvers<'unreachable'>();
    p.client.report.mockReturnValueOnce(slow.promise);
    const first = p.view.refresh();
    await until(() => {
      expect(p.client.report).toHaveBeenCalledTimes(1);
    });
    await drawn(p, [NOTES], {});
    slow.resolve('unreachable');
    await first;
    expect([p.status.textContent, p.list.children.length]).toEqual(['', 1]);
  });

  it('says it is reading, and marks the list and its status busy, while a reading is out; both end with it', async () => {
    const p = page();
    await drawn(p, [NOTES], {});
    const late = Promise.withResolvers<AppsResponse>();
    p.client.getApps.mockReturnValueOnce(late.promise);
    const reading = p.view.refresh();
    expect([p.status.textContent, p.status.getAttribute('aria-busy'), p.list.getAttribute('aria-busy')]).toEqual([
      'Reading the applications…',
      'true',
      'true',
    ]);
    late.resolve(listing(NOTES));
    await reading;
    expect([p.status.textContent, p.status.getAttribute('aria-busy'), p.list.getAttribute('aria-busy')]).toEqual([
      '',
      null,
      null,
    ]);
  });

  it('is not busy once a reading has failed, and says why', async () => {
    const p = page();
    p.client.getApps.mockRejectedValueOnce(new PortalFailure('stopping', STOPPING_LINE));
    await p.view.refresh();
    expect([p.status.textContent, p.status.getAttribute('aria-busy'), p.list.getAttribute('aria-busy')]).toEqual([
      STOPPING_LINE,
      null,
      null,
    ]);
  });

  it('stays busy while a newer reading is out, when an older one ends', async () => {
    const p = page();
    const early = Promise.withResolvers<AppsResponse>();
    const late = Promise.withResolvers<AppsResponse>();
    p.client.getApps.mockReturnValueOnce(early.promise).mockReturnValueOnce(late.promise);
    p.client.getRun.mockImplementation((slug) => Promise.resolve(ran(slug, 0)));
    const first = p.view.refresh();
    const second = p.view.refresh();
    early.resolve(listing(NOTES));
    await first;
    expect(p.status.getAttribute('aria-busy')).toBe('true');
    late.resolve(listing(SKETCH));
    await second;
    expect(p.status.getAttribute('aria-busy')).toBeNull();
  });
});

describe('the page’s markup (R36)', () => {
  const html = readFileSync(join(ROOT, 'portal', 'index.html'), 'utf8');

  it('has the view as a tab and a panel the way the others are, so a keyboard and a screen reader reach it', () => {
    expect(html).toContain(
      '<button id="tab-apps" role="tab" type="button" aria-selected="false">Applications</button>',
    );
    expect(html).toContain('<section id="view-apps" class="view" role="tabpanel" aria-labelledby="tab-apps" hidden>');
  });

  it('announces what it says in a polite live region, and names its list and its button', () => {
    expect(html).toContain('<div id="apps-status" aria-live="polite"></div>');
    // `role="list"`: Safari drops a list's role when its markers are styled away, and `ul.apps` has none.
    expect(html).toContain('<ul id="apps-list" class="apps" role="list" aria-labelledby="apps-heading"></ul>');
    expect(html).toContain('<h2 id="apps-heading">Applications</h2>');
    expect(html).toContain('<button id="apps-refresh" type="button">Refresh</button>');
  });

  it('never hides the live region while it is empty: one that is not rendered may lose the first thing it says', () => {
    const css = readFileSync(join(ROOT, 'portal', 'portal.css'), 'utf8');
    const rules = css.split('}').filter((rule) => rule.includes('#apps-status'));
    expect(rules.length).toBeGreaterThan(0);
    expect(rules.filter((rule) => rule.includes('display') && rule.includes('none'))).toEqual([]);
  });

  it('is in the Help table, as the command it stands for', () => {
    expect(html).toContain('<tr><td>Applications: Open</td><td><code>asha --app &lt;application&gt;</code>');
  });
});
