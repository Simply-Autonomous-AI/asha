// The portal's page wiring (src/portal/app.ts; docs/plans/archive/portal.md R6, R8, R13; portal-agent-activity R2;
// portal-scene-chat R14, R17), imported afresh by each test over a fake page (tests/helpers/fake-dom.ts) on the global
// window and document, its session, client, failure display and views replaced by doubles that record what the page
// gives them: a page with no credential says so and locks its views; one with a credential makes one client with the
// page's leaving, one colour allocator shared by both chats, and each view (the Applications view given the page's
// user, chat step 17); the tabs show one view at a time, each
// reading its lists again when shown; the daemon's health line, or its failure shown; the page's own errors and
// unhandled rejections shown and reported; and a page that cannot even be wired says why at its top.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { Session } from '../../src/portal/session.js';
import { Routes } from '../../src/shared/protocol.js';
import { FAKE_ELEMENT_KINDS, FakeElement, FakeWindow } from '../helpers/fake-dom.js';
import { until } from '../helpers/until.js';

/** What the doubles record, and what the test sets them to do. */
const doubles = vi.hoisted(() => {
  /** Each view's double the page made, in order. */
  const made: View[] = [];
  /** A view's double: its constructor's arguments, and its refresh and shown. */
  class View {
    readonly refresh = vi.fn(() => Promise.resolve());
    readonly shown = vi.fn(() => Promise.resolve());
    constructor(
      readonly kind: string,
      readonly args: readonly unknown[],
    ) {
      made.push(this);
    }
  }
  const session: { value: Session | undefined } = { value: undefined };
  /** Thrown by the send view's constructor, when set: the page failing as it is wired. */
  const sendThrows: { value: Error | undefined } = { value: undefined };
  return {
    View,
    made,
    session,
    sendThrows,
    clients: [] as { props: unknown; json: ReturnType<typeof vi.fn> }[],
    /** What the client's json answers: the health's body, or a rejection. */
    health: { value: Promise.resolve({ status: 200, body: {} }) },
    showFailure: vi.fn((_client: unknown, error: unknown, write: (line: string) => void) => {
      write(`✗ shown: ${error instanceof Error ? error.message : String(error)}\n`);
      return Promise.resolve('failed');
    }),
  };
});

vi.mock('../../src/portal/session.js', () => ({ takeSession: () => doubles.session.value }));
vi.mock('../../src/portal/view.js', () => ({ showFailure: doubles.showFailure }));
vi.mock('../../src/portal/client.js', async (importOriginal) => {
  const original = await importOriginal<typeof import('../../src/portal/client.js')>();
  return {
    ...original,
    DaemonClient: class {
      readonly json = vi.fn(() => doubles.health.value);
      constructor(readonly props: unknown) {
        doubles.clients.push(this);
      }
    },
  };
});
vi.mock('../../src/portal/send-view.js', () => ({
  SendView: class extends doubles.View {
    constructor(...args: unknown[]) {
      super('send', args);
      if (doubles.sendThrows.value !== undefined) throw doubles.sendThrows.value;
    }
  },
}));
vi.mock('../../src/portal/watch-view.js', () => ({
  WatchView: class extends doubles.View {
    constructor(...args: unknown[]) {
      super('watch', args);
    }
  },
}));
vi.mock('../../src/portal/launch-view.js', () => ({
  LaunchView: class extends doubles.View {
    constructor(...args: unknown[]) {
      super('launch', args);
    }
  },
}));
vi.mock('../../src/portal/apps-view.js', () => ({
  AppsView: class extends doubles.View {
    constructor(...args: unknown[]) {
      super('apps', args);
    }
  },
}));
vi.mock('../../src/portal/status-view.js', () => ({
  StatusView: class extends doubles.View {
    constructor(...args: unknown[]) {
      super('status', args);
    }
  },
}));
vi.mock('../../src/portal/state-view.js', () => ({
  StateView: class extends doubles.View {
    constructor(...args: unknown[]) {
      super('state', args);
    }
  },
}));

const VIEWS = ['send', 'watch', 'launch', 'apps', 'status', 'state', 'help'] as const;
const SESSION: Session = { credential: 'ab'.repeat(32), user: 'ann' };
const HEALTH = { pid: 42, version: '1.2.3', startedAt: '2026-11-05T10:00:00.000Z' };

/** The page's markup, as index.html gives it, on a fake window; `without` leaves one id out. */
function page(without?: string) {
  const win = new FakeWindow();
  const doc = win.document;
  const make = (tag: string, id: string): FakeElement => {
    const node = doc.createElement(tag);
    if (id !== without) node.setAttribute('id', id);
    doc.body.append(node);
    return node;
  };
  const banner = make('p', 'page-error');
  banner.hidden = true;
  const daemonLine = make('p', 'daemon-line');
  const views = make('main', 'views');
  const tabs = Object.fromEntries(VIEWS.map((v) => [v, make('button', `tab-${v}`)]));
  const panels = Object.fromEntries(VIEWS.map((v) => [v, make('section', `view-${v}`)]));
  vi.stubGlobal('window', win.asWindow());
  vi.stubGlobal('document', doc.asDocument());
  return {
    win,
    doc,
    banner,
    daemonLine,
    views,
    tab: (v: (typeof VIEWS)[number]) => tabs[v] as FakeElement,
    /** Each view's [hidden, its tab's aria-selected]. */
    shown: () => VIEWS.map((v) => [v, panels[v]?.hidden, tabs[v]?.getAttribute('aria-selected')]),
  };
}

/** The page's script, run afresh against the page on the global window. */
async function load(): Promise<void> {
  vi.resetModules();
  await import('../../src/portal/app.js');
}

/** A view's double by its kind. */
function view(kind: string): InstanceType<typeof doubles.View> {
  const found = doubles.made.find((v) => v.kind === kind);
  if (found === undefined) throw new Error(`no ${kind} view was made`);
  return found;
}

/** Each view shown alone: `which` shown and selected, every other hidden and not. */
const only = (which: string): unknown[] => VIEWS.map((v) => [v, v !== which, String(v === which)]);

beforeEach(() => {
  for (const [name, kind] of Object.entries(FAKE_ELEMENT_KINDS)) vi.stubGlobal(name, kind);
  doubles.made.length = 0;
  doubles.clients.length = 0;
  doubles.session.value = SESSION;
  doubles.sendThrows.value = undefined;
  doubles.health.value = Promise.resolve({ status: 200, body: HEALTH });
  doubles.showFailure.mockClear();
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('a page with no credential (R13)', () => {
  it('says so, shows the banner, locks the views, and makes no client or view', async () => {
    doubles.session.value = undefined;
    const p = page();
    const before = p.doc.body.children.length;
    await load();
    // A turn of the event loop: a wiring that went on past the lock would have failed by now, and said so at the top.
    await new Promise((resolve) => setImmediate(resolve));
    expect([
      p.doc.body.children.length - before,
      p.daemonLine.textContent,
      p.banner.textContent,
      p.banner.hidden,
      p.views.classList.contains('locked'),
      doubles.clients.length,
      doubles.made.length,
    ]).toEqual([
      0,
      'This page holds no credential.',
      '✗ this page has no credential for the daemon: run asha --portal, which opens a page that has one',
      false,
      true,
      0,
      0,
    ]);
  });

  it('its tabs still switch the view shown', async () => {
    doubles.session.value = undefined;
    const p = page();
    await load();
    p.tab('help').click();
    expect(p.shown()).toEqual(only('help'));
  });
});

describe('a page with a credential: the client, the views, the tabs (R8)', () => {
  it('one client with the credential and the page’s leaving; each view given what it needs; one colour allocator for both chats', async () => {
    const p = page();
    await load();
    // The modules the page's script imported, afresh with it.
    const { AgentColours } = await import('../../src/portal/agent-colour.js');
    const { PageLeaving } = await import('../../src/portal/client.js');
    const client = doubles.clients[0];
    const [send, watch, launch, apps, status, state] = ['send', 'watch', 'launch', 'apps', 'status', 'state'].map(view);
    expect([
      doubles.clients.length,
      (client?.props as { credential: string }).credential,
      (client?.props as { leaving: unknown }).leaving instanceof PageLeaving,
      send?.args.slice(0, 3),
      send?.args[3] instanceof AgentColours,
      send?.args[3] === watch?.args[3],
      watch?.args.slice(0, 3),
      launch?.args,
      apps?.args,
      status?.args,
      state?.args,
    ]).toEqual([
      1,
      SESSION.credential,
      true,
      [p.win, client, 'ann'],
      true,
      true,
      [p.win, client, 'ann'],
      [p.doc, client],
      [p.win, client, 'ann'],
      [p.win, client],
      [p.doc, client],
    ]);
  });

  it('the send view is shown first and read once; the daemon’s line from GET /v1/health', async () => {
    const p = page();
    await load();
    await until(() => {
      expect(p.daemonLine.textContent).toBe('daemon pid 42, version 1.2.3, started 2026-11-05T10:00:00.000Z');
    });
    expect([
      p.shown(),
      view('send').refresh.mock.calls.length,
      doubles.clients[0]?.json.mock.calls,
      p.banner.hidden,
    ]).toEqual([only('send'), 1, [['GET', Routes.health]], true]);
  });

  it.each([
    ['watch', 'shown'],
    ['launch', 'refresh'],
    ['apps', 'refresh'],
    ['status', 'refresh'],
    ['state', 'refresh'],
  ] as const)('the %s tab shows its view alone and calls its %s', async (kind, method) => {
    const p = page();
    await load();
    p.tab(kind).click();
    expect([p.shown(), view(kind)[method].mock.calls.length]).toEqual([only(kind), 1]);
  });

  it('the send tab shows it again and reads it again; the help tab shows help alone and reads nothing', async () => {
    const p = page();
    await load();
    p.tab('help').click();
    const help = p.shown();
    p.tab('send').click();
    expect([help, p.shown(), view('send').refresh.mock.calls.length]).toEqual([only('help'), only('send'), 2]);
  });
});

describe('failures (R6)', () => {
  it('a daemon that does not answer: said on the daemon line, and the failure shown in the banner', async () => {
    const error = new Error('no daemon');
    doubles.health.value = Promise.reject(error);
    const p = page();
    await load();
    await until(() => {
      expect(p.daemonLine.textContent).toBe('The daemon did not answer.');
    });
    expect([p.banner.hidden, p.banner.textContent, doubles.showFailure.mock.calls.map((c) => c.slice(0, 2))]).toEqual([
      false,
      '✗ shown: no daemon\n',
      [[doubles.clients[0], error]],
    ]);
  });

  it('the page’s own error: its error shown; one with no error object: a new Error of its message', async () => {
    const p = page();
    await load();
    const thrown = new RangeError('page bug');
    p.win.dispatch('error', { error: thrown, message: 'ignored' });
    p.win.dispatch('error', { error: null, message: 'Script error.' });
    const errors = doubles.showFailure.mock.calls.map((c) => c[1]);
    expect([
      errors[0],
      errors[1] instanceof Error && errors[1].constructor === Error,
      (errors[1] as Error).message,
      p.banner.hidden,
      p.banner.textContent,
    ]).toEqual([thrown, true, 'Script error.', false, '✗ shown: page bug\n✗ shown: Script error.\n']);
  });

  it('an unhandled rejection: its reason shown, whatever it is', async () => {
    const p = page();
    await load();
    p.win.dispatch('unhandledrejection', { reason: 'a string' });
    expect([doubles.showFailure.mock.calls.map((c) => c[1]), p.banner.textContent]).toEqual([
      ['a string'],
      '✗ shown: a string\n',
    ]);
  });

  it('a page whose own markup is missing a part: said in a banner at the top of the page, by the error’s name', async () => {
    const p = page('page-error');
    await load();
    await until(() => {
      expect(p.doc.body.children[0]?.className).toBe('banner');
    });
    expect([p.doc.body.children[0]?.tagName, p.doc.body.children[0]?.textContent]).toEqual([
      'P',
      '✗ the portal page failed to start: Error: the page has no HTMLElement #page-error',
    ]);
  });

  it('wiring that throws something not an instance of Error: said as its text', async () => {
    // An error of another realm (a frame's, say) is not an instance of this page's Error, so it is said by its text.
    doubles.sendThrows.value = { name: 'Error', message: 'm', toString: () => 'not an error' } as Error;
    const p = page();
    await load();
    await until(() => {
      expect(p.doc.body.children[0]?.textContent).toBe('✗ the portal page failed to start: not an error');
    });
  });
});
