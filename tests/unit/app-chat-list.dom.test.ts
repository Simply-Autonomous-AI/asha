// The Chat page's list of chats (docs/plans/chat.md, Part 3, T15; chat-v1.html `rowHtml`, `renderList`, `openMenu` and
// the keydown handler): New chat, the groups Today and Earlier, a row's two buttons and its meta, the row menu by its
// button, by a right click and by the keys, the inline rename that asks the page to patch and shows the saved title,
// the collapse, the locked and starting forms, the agent card (and no line of space used: that notice is the composer's), a
// redraw of 500 chats and 200 shuffled redraws of nine, and the drawer of the narrow room with its Escape order, its Tab trap, the focus it takes when it opens
// under a stylesheet that hides it closed, and the document listeners it removes at unmount. The list is made with the room
// and the drawer beside it as the page's assembly makes them. Every window is a strictWindow() on the apps' fake DOM,
// and wherever focus is the point the case runs in Chromium's way and in WebKit's, where a pressed button takes no focus.

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { createChatsButton, createDrawer, LIST_ID } from '../../modules/app_chat/src/drawer.js';
import { el, focusables } from '../../modules/app_chat/src/dom.js';
import { createList } from '../../modules/app_chat/src/list.js';
import { watchRoom, type RoomWatch } from '../../modules/app_chat/src/room.js';
import type { ListOn, ListProps, Session, View } from '../../modules/app_chat/src/shapes.js';
import { FakeEvent, type FakeEngine } from '../helpers/fake-dom.js';
import { asFake, asHtml, strictWindow, type AppElement, type AppWindow } from '../fixtures/apps/app-dom.js';

const ENGINES: readonly FakeEngine[] = ['chromium', 'webkit'];

/** The clock of every case: a Wednesday afternoon, in the local time of the machine that runs the test. */
const NOW = new Date(2026, 11, 16, 15, 0, 0);

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['Date'] });
  vi.setSystemTime(NOW);
});
afterEach(() => {
  vi.useRealTimers();
});

const MINUTE = 60_000;
const ago = (ms: number): string => new Date(NOW.getTime() - ms).toISOString();
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;

function session(id: string, title: string, usedAt: string, messages: number, answering = false): Session {
  return { id, title, createdAt: usedAt, usedAt, messages, answering, olderLeftOut: false };
}

/** The mock's chats (chat-v1.html `CHATS`), in the order of its list, with the clock above. */
// The store counts the reply being written as a row (the person's message and the reply: 2); the list says 1 (fix round 3).
const WRITING = session('c0', 'Which houseplants cope best with a north-facing room?', ago(0), 2, true);
const BASIL = session('c1', 'Keeping basil alive indoors', ago(2 * MINUTE), 4);
const TRIP = session('c2', 'Weekend trip ideas', ago(HOUR), 6);
const TAXES = session('c3', 'Quarterly tax dates', ago(2 * DAY), 8);
const SOURDOUGH = session('c4', 'Sourdough starter troubleshooting', ago(5 * DAY), 12);
const LANDLORD = session('c5', 'Reminder email to a landlord', new Date(2026, 10, 28, 9, 30).toISOString(), 3);
const CHATS: readonly Session[] = [BASIL, TRIP, TAXES, SOURDOUGH, LANDLORD];

/** What a list asked of the page, in order, by name and arguments. */
type Ask = readonly [string, ...unknown[]];

interface Rig {
  readonly win: AppWindow;
  readonly doc: Document;
  readonly page: AppElement;
  readonly console: AppElement;
  readonly body: AppElement;
  readonly root: AppElement;
  readonly chat: AppElement;
  readonly opener: AppElement;
  readonly outside: AppElement;
  readonly asked: Ask[];
  readonly renames: { readonly id: string; readonly title: string; readonly settle: (ok: boolean) => void }[];
  readonly props: () => ListProps;
  /** The page changes what it gives the drawer and the list, the drawer first (the contract), in the room it is in. */
  readonly set: (changes: Partial<ListProps>) => void;
  readonly watch: RoomWatch;
  readonly destroy: () => void;
  readonly asFocus: () => AppElement | undefined;
  /** The element of a row, by the id of its chat. */
  readonly row: (id: string) => AppElement;
  readonly main: (id: string) => AppElement;
  readonly more: (id: string) => AppElement;
  readonly sessionsBody: () => AppElement;
  readonly menu: () => AppElement;
}

interface RigOptions {
  readonly engine?: FakeEngine;
  readonly props?: Partial<ListProps>;
  /** How the page answers a rename: by default it settles at once with `true` and puts the new title in the list. */
  readonly rename?: 'at once' | 'silent' | 'held' | 'fails' | 'rejects';
  readonly width?: number;
  /** The page updates the list before the drawer, an order the contract does not allow; by default the drawer is first. */
  readonly listFirst?: boolean;
}

function rig(options: RigOptions = {}): Rig {
  const win = strictWindow({ engine: options.engine ?? 'chromium' });
  const doc = win.document.asDocument();
  const outside = asFake(el(doc, 'button', 'site-link', 'Site menu'));
  const page = asFake(el(doc, 'div', 'asha-app'));
  const consoleEl = asFake(el(doc, 'div', 'c-console'));
  const body = asFake(el(doc, 'div', 'c-body'));
  const root = asFake(el(doc, 'aside'));
  const chat = asFake(el(doc, 'section', 'c-panel c-panel--chat'));
  const opener = asFake(createChatsButton(doc, () => undefined));
  chat.append(opener);
  body.append(root, chat);
  consoleEl.append(body);
  page.append(consoleEl);
  win.document.body.append(outside, page);
  consoleEl.rect = { left: 0, top: 0, width: options.width ?? 1300, height: 700 };
  const asked: Ask[] = [];
  const renames: Rig['renames'][number][] = [];

  let current: ListProps = {
    sessions: [...CHATS],
    openId: 'c1',
    collapsed: false,
    room: 'wide',
    drawerOpen: false,
    ...options.props,
  };
  /** The two views, made after the first `set` can be asked for: the page's own order of making them. */
  const views: { list?: View<ListProps>; drawer?: View<{ room: ListProps['room']; open: boolean }> } = {};
  /**
   * The stylesheet's rule for a closed drawer (app.css): in the narrow room the list is `visibility: hidden` until the
   * console holds `is-drawer-open`, and an element that is hidden takes no focus. The fake reads no stylesheet, so the
   * rule is written here and applied at each change of the room and of the class.
   */
  const sheet = (): void => {
    root.visibilityHidden = current.room === 'narrow' && !consoleEl.classList.contains('is-drawer-open');
  };
  const classes = consoleEl.classList;
  const toggleClass = classes.toggle.bind(classes);
  classes.toggle = (token: string, force?: boolean): boolean => {
    const result = toggleClass(token, force);
    sheet();
    return result;
  };
  const set = (changes: Partial<ListProps>): void => {
    current = { ...current, ...changes };
    sheet();
    const updateList = (): void => {
      views.list?.update(current);
    };
    const updateDrawer = (): void => {
      views.drawer?.update({ room: current.room, open: current.drawerOpen });
    };
    if (options.listFirst === true) {
      updateList();
      updateDrawer();
    } else {
      updateDrawer();
      updateList();
    }
  };

  const on: ListOn = {
    open: (id) => {
      asked.push(['open', id]);
      set({ openId: id });
    },
    newChat: () => {
      asked.push(['newChat']);
    },
    rename: (id, title) => {
      asked.push(['rename', id, title]);
      if (options.rename === 'fails') return Promise.resolve(false);
      if (options.rename === 'rejects') return Promise.reject(new Error('the network is down'));
      if (options.rename === 'silent') return Promise.resolve(true);
      const done = (ok: boolean): void => {
        if (ok) set({ sessions: current.sessions.map((s) => (s.id === id ? { ...s, title } : s)) });
      };
      if (options.rename === 'held') {
        return new Promise<boolean>((resolve) => {
          renames.push({
            id,
            title,
            settle: (ok) => {
              done(ok);
              resolve(ok);
            },
          });
        });
      }
      done(true);
      return Promise.resolve(true);
    },
    remove: (id) => {
      asked.push(['remove', id]);
    },
    collapse: (collapsed) => {
      asked.push(['collapse', collapsed]);
      set({ collapsed });
    },
    showChats: () => {
      asked.push(['showChats']);
    },
    closeDrawer: () => {
      asked.push(['closeDrawer']);
      set({ drawerOpen: false });
    },
  };
  opener.addEventListener('click', () => {
    set({ drawerOpen: true });
  });

  const watch = watchRoom(asHtml(consoleEl), (room) => {
    set({ room });
  });
  current = { ...current, room: options.props?.room ?? watch.room() };
  views.list = createList(asHtml(root), current, on);
  views.drawer = createDrawer(
    {
      page: asHtml(page),
      frame: asHtml(consoleEl),
      panel: asHtml(root),
      chat: asHtml(chat),
      opener: asHtml(opener),
    },
    { room: current.room, open: current.drawerOpen },
    () => {
      on.closeDrawer();
    },
  );
  sheet();

  const find = (id: string): AppElement => {
    const row = root.byClass('c-session').find((candidate) => candidate.getAttribute('data-id') === id);
    if (row === undefined) throw new Error(`no row for ${id}`);
    return row;
  };
  const part = (id: string, className: string): AppElement => {
    const found = find(id).byClass(className)[0];
    if (found === undefined) throw new Error(`no ${className} in the row of ${id}`);
    return found;
  };
  return {
    win,
    doc,
    page,
    console: consoleEl,
    body,
    root,
    chat,
    opener,
    outside,
    asked,
    renames,
    props: () => current,
    set,
    watch,
    destroy: () => {
      views.list?.destroy();
      views.drawer?.destroy();
      watch.destroy();
    },
    asFocus: () => (win.document.activeElement as AppElement | null) ?? undefined,
    row: find,
    main: (id) => part(id, 'c-session__main'),
    more: (id) => part(id, 'c-session__more'),
    sessionsBody: () => {
      const found = root.byClass('c-sessions')[0];
      if (found === undefined) throw new Error('no sessions body');
      return found;
    },
    menu: () => {
      const found = consoleEl.byClass('c-ctxmenu')[0];
      if (found === undefined) throw new Error('no menu');
      return found;
    },
  };
}

/** Lets the promises that are ready run: a rename settles in a microtask. */
const flush = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 0));

/** The editor of a row being renamed, or none. */
const editorOf = (row: AppElement): AppElement | undefined => row.byClass('c-rename')[0];
const inputOf = (row: AppElement): AppElement => {
  const input = row.byClass('c-rename__input')[0];
  if (input === undefined) throw new Error('no rename input');
  return input;
};
const buttonOf = (row: AppElement, text: string): AppElement => {
  const found = row.byTag('button').find((candidate) => candidate.textContent === text);
  if (found === undefined) throw new Error(`no ${text} button`);
  return found;
};

/** Whether the focus is on nothing: the page's body has it. */
const onBody = (r: Rig): boolean => r.win.document.activeElement === r.win.document.body;

/** Opens the rename of a chat by the keyboard alone: the button of its row, Enter for the menu, Enter for Rename. */
const startRename = (r: Rig, id: string): AppElement => {
  r.more(id).focus();
  r.win.document.press('Enter');
  r.win.document.press('Enter');
  return inputOf(r.row(id));
};

/** Puts the box a fake element is laid out in, for what is placed beside it. */
const lay = (node: AppElement, left: number, top: number, width: number, height: number): void => {
  node.rect = { left, top, width, height };
};

/** The visible text of an element's children, one entry each. */
const texts = (node: AppElement): string[] => node.children.map((child) => child.textContent);

describe('the list as the mock draws it', () => {
  it("is an element of its own in the console, named for a screen reader, with the chat list's id", () => {
    const { root, props } = rig();
    expect([root.className, root.getAttribute('id'), root.getAttribute('aria-label'), LIST_ID]).toEqual([
      'c-panel c-panel--sessions',
      'asha-chat-sessions',
      'Your chats',
      'asha-chat-sessions',
    ]);
    expect(props().sessions).toHaveLength(5);
  });

  it('has the head with its tick, its label and its two buttons, then the sessions, then the agent card', () => {
    const { root } = rig();
    expect(root.children.map((child) => child.className)).toEqual(['c-panel__head', 'c-sessions', 'c-agentpick']);
    const head = root.children[0];
    expect([head?.getAttribute('role'), head?.getAttribute('aria-level')]).toEqual(['heading', '2']);
    expect(head?.children.map((child) => [child.tagName, child.className, child.textContent])).toEqual([
      ['SPAN', 'tick', '▸'],
      ['SPAN', 'c-panel__head-label', 'Chats'],
      ['BUTTON', 'c-collapse-btn', ''],
      ['BUTTON', 'c-collapse-btn c-sessions-close', ''],
    ]);
    expect(head?.children[0]?.getAttribute('aria-hidden')).toBe('true');
  });

  it('draws the agent card: the glyph, the name and the role', () => {
    const { root } = rig();
    const card = root.children[2];
    expect(card?.children.map((child) => child.className)).toEqual(['c-agentpick__img', '']);
    const image = card?.children[0];
    expect([
      image?.getAttribute('aria-hidden'),
      image?.children[0]?.tagName,
      image?.children[0]?.getAttribute('width'),
    ]).toEqual(['true', 'svg', '20']);
    const words = card?.children[1];
    expect(words?.children.map((child) => [child.className, child.textContent])).toEqual([
      ['c-agentpick__name', 'Chat'],
      ['c-agentpick__role', 'Local assistant'],
    ]);
  });

  it('shows a chat once when the page gives its id twice, the first of them', () => {
    const r = rig({ props: { sessions: [BASIL, { ...BASIL, title: 'The same id again' }, TRIP] } });
    expect(
      r.root
        .byClass('c-session')
        .map((row) => [row.getAttribute('data-id'), row.byClass('c-session__title')[0]?.textContent]),
    ).toEqual([
      ['c1', 'Keeping basil alive indoors'],
      ['c2', 'Weekend trip ideas'],
    ]);
  });

  it('has New chat first, then Today and Earlier, each chat once, in the order it was given', () => {
    const { sessionsBody } = rig();
    expect(
      sessionsBody().children.map((child) => [
        child.tagName,
        child.className,
        child.getAttribute('data-id') ?? child.textContent,
      ]),
    ).toEqual([
      ['BUTTON', 'c-newchat', '＋ New chat'],
      ['H3', 'c-sessions__group', 'Today'],
      ['DIV', 'c-session is-active', 'c1'],
      ['DIV', 'c-session', 'c2'],
      ['H3', 'c-sessions__group', 'Earlier'],
      ['DIV', 'c-session', 'c3'],
      ['DIV', 'c-session', 'c4'],
      ['DIV', 'c-session', 'c5'],
    ]);
  });

  it('names New chat for a screen reader without its sign', () => {
    const { sessionsBody } = rig();
    const newChat = sessionsBody().children[0];
    expect([newChat?.getAttribute('type'), newChat?.getAttribute('aria-label'), newChat?.textContent]).toEqual([
      'button',
      'New chat',
      '＋ New chat',
    ]);
  });

  it('leaves out the heading of a group with no chat in it', () => {
    const { sessionsBody, set } = rig({ props: { sessions: [TAXES, SOURDOUGH] } });
    expect(
      sessionsBody()
        .byTag('h3')
        .map((heading) => heading.textContent),
    ).toEqual(['Earlier']);
    set({ sessions: [BASIL] });
    expect(
      sessionsBody()
        .byTag('h3')
        .map((heading) => heading.textContent),
    ).toEqual(['Today']);
    set({ sessions: [] });
    expect(sessionsBody().byTag('h3')).toEqual([]);
  });

  it('puts a chat used today in Today and one used before midnight in Earlier, by the local day', () => {
    const justBefore = session('m1', 'Last night', new Date(2026, 11, 15, 23, 59, 59).toISOString(), 2);
    const justAfter = session('m2', 'This morning', new Date(2026, 11, 16, 0, 0, 1).toISOString(), 2);
    const { sessionsBody } = rig({ props: { sessions: [justAfter, justBefore] } });
    expect(sessionsBody().children.map((child) => child.getAttribute('data-id') ?? child.textContent)).toEqual([
      '＋ New chat',
      'Today',
      'm2',
      'Earlier',
      'm1',
    ]);
  });

  it('puts a chat dated after the clock under Today, with the word now: past midnight, and days ahead', () => {
    vi.setSystemTime(new Date(2026, 11, 16, 23, 56));
    const pastMidnight = session('f1', 'Clock ahead', new Date(2026, 11, 17, 0, 6).toISOString(), 2);
    const sameDay = session('f2', 'Same day', new Date(2026, 11, 16, 23, 59).toISOString(), 2);
    const daysAhead = session('f3', 'Days ahead', new Date(2026, 11, 19, 12, 0).toISOString(), 2);
    const older = session('f4', 'Yesterday', new Date(2026, 11, 15, 23, 50).toISOString(), 2);
    const { sessionsBody, main } = rig({ props: { sessions: [pastMidnight, sameDay, daysAhead, older] } });
    expect(sessionsBody().children.map((child) => child.getAttribute('data-id') ?? child.textContent)).toEqual([
      '＋ New chat',
      'Today',
      'f1',
      'f2',
      'f3',
      'Earlier',
      'f4',
    ]);
    expect(['f1', 'f2', 'f3'].map((id) => main(id).byClass('c-session__meta')[0]?.children[0]?.textContent)).toEqual([
      'now',
      'now',
      'now',
    ]);
  });

  it('has a row of two buttons: the chat, with its title and its meta, and its menu', () => {
    const { row } = rig();
    const basil = row('c1');
    expect(basil.children.map((child) => [child.tagName, child.className])).toEqual([
      ['BUTTON', 'c-session__main'],
      ['BUTTON', 'c-session__more'],
    ]);
    const main = basil.children[0];
    expect(main?.children.map((child) => child.className)).toEqual(['c-session__top', 'c-session__meta']);
    expect(main?.children[0]?.children.map((child) => [child.className, child.textContent])).toEqual([
      ['c-session__title', 'Keeping basil alive indoors'],
    ]);
  });

  it('shows the time and the count of messages in the meta, as the mock words them', () => {
    const { main } = rig();
    const meta = (id: string): string[] => texts(main(id).byClass('c-session__meta')[0] as AppElement);
    expect([meta('c1'), meta('c2'), meta('c3'), meta('c4'), meta('c5')]).toEqual([
      ['2m ago', '·', '4 messages'],
      ['1h ago', '·', '6 messages'],
      ['2d ago', '·', '8 messages'],
      ['5d ago', '·', '12 messages'],
      ['11/28/2026', '·', '3 messages'],
    ]);
  });

  it('says now for the first minute, then minutes, hours and days, and the date from a week', () => {
    const at = (ms: number): AppElement => {
      const { main } = rig({ props: { sessions: [session('t', 'Timed', ago(ms), 2)] } });
      return main('t');
    };
    const when = (ms: number): string | undefined => at(ms).byClass('c-session__meta')[0]?.children[0]?.textContent;
    const times = [
      0,
      59_000,
      MINUTE,
      100_000,
      59 * MINUTE,
      HOUR,
      100 * MINUTE,
      23 * HOUR,
      DAY,
      40 * HOUR,
      6 * DAY,
      7 * DAY,
    ];
    expect(times.map(when)).toEqual([
      'now',
      'now',
      '1m ago',
      '1m ago',
      '59m ago',
      '1h ago',
      '1h ago',
      '23h ago',
      '1d ago',
      '1d ago',
      '6d ago',
      new Date(NOW.getTime() - 7 * DAY).toLocaleDateString('en-US'),
    ]);
  });

  it('says one message, not "1 messages", and none for a chat with none', () => {
    const { main } = rig({
      props: { sessions: [session('a', 'One', ago(MINUTE), 1), session('b', 'Zero', ago(MINUTE), 0)] },
    });
    const count = (id: string): string | undefined => main(id).byClass('c-session__meta')[0]?.children[2]?.textContent;
    expect([count('a'), count('b')]).toEqual(['1 message', '0 messages']);
  });

  it('shows Writing… with the dot instead of the time while a chat answers', () => {
    const { main } = rig({ props: { sessions: [WRITING, ...CHATS] } });
    const meta = main('c0').byClass('c-session__meta')[0];
    expect(meta?.children.map((child) => [child.className, child.textContent])).toEqual([
      ['c-session__status', 'Writing…'],
      ['', '·'],
      ['', '1 message'],
    ]);
    const status = meta?.children[0];
    expect(status?.children.map((child) => [child.className, child.getAttribute('aria-hidden')])).toEqual([
      ['c-dot c-dot--run', 'true'],
    ]);
    expect(main('c1').byClass('c-dot')).toEqual([]);
  });

  it('marks the dots between the time and the count as nothing for a screen reader', () => {
    const { main } = rig();
    expect(main('c1').byClass('c-session__meta')[0]?.children[1]?.getAttribute('aria-hidden')).toBe('true');
  });

  it('marks the open chat with is-active and aria-current, and no other', () => {
    const { row, main, set } = rig();
    const marks = (): unknown[] =>
      CHATS.map((chat) => [row(chat.id).classList.contains('is-active'), main(chat.id).getAttribute('aria-current')]);
    expect(marks()).toEqual([
      [true, 'true'],
      [false, null],
      [false, null],
      [false, null],
      [false, null],
    ]);
    set({ openId: 'c3' });
    expect(marks()).toEqual([
      [false, null],
      [false, null],
      [true, 'true'],
      [false, null],
      [false, null],
    ]);
    set({ openId: undefined });
    expect(marks()).toEqual([
      [false, null],
      [false, null],
      [false, null],
      [false, null],
      [false, null],
    ]);
  });

  it("names a chat's menu button for the chat, and says it opens a menu that is closed", () => {
    const { more } = rig();
    const button = more('c2');
    expect([
      button.getAttribute('type'),
      button.getAttribute('aria-label'),
      button.getAttribute('title'),
      button.getAttribute('aria-haspopup'),
      button.getAttribute('aria-expanded'),
      button.children[0]?.tagName,
    ]).toEqual(['button', 'Actions for Weekend trip ideas', 'Actions for Weekend trip ideas', 'menu', 'false', 'svg']);
  });

  it('lets the browser choose the direction of a title, so that an Arabic or Hebrew one is cut at its end', () => {
    const { main, more } = rig({ props: { sessions: [session('r', 'مرحبا بالعالم', ago(MINUTE), 2)] } });
    expect(main('r').byClass('c-session__title')[0]?.getAttribute('dir')).toBe('auto');
    const r = rig({ props: { sessions: [session('r', 'שלום עולם', ago(MINUTE), 2)] } });
    r.more('r').focus();
    r.win.document.press('Enter');
    r.win.document.press('Enter');
    expect(inputOf(r.row('r')).getAttribute('dir')).toBe('auto');
    expect(more('r').getAttribute('aria-label')).toBe('Actions for مرحبا بالعالم');
  });

  it('draws a title as text, never as markup, whatever it holds', () => {
    const title = '<img src=x onerror=alert(1)> & <b>bold</b> "quoted"';
    const { main, more } = rig({ props: { sessions: [session('x', title, ago(MINUTE), 2)] } });
    const heading = main('x').byClass('c-session__title')[0];
    expect([heading?.textContent, heading?.children.length, more('x').getAttribute('aria-label')]).toEqual([
      title,
      0,
      `Actions for ${title}`,
    ]);
  });
});

describe('the space used', () => {
  it("is not said anywhere in the list: the one notice is the composer's, and the list takes no figure of it", () => {
    const seen = (['wide', 'mid', 'narrow'] as const).map((room) => {
      const r = rig({ props: { room } });
      return [r.root.textContent.includes('MiB'), r.sessionsBody().children.at(-1)?.getAttribute('data-id')];
    });
    expect(seen).toEqual([
      [false, 'c5'],
      [false, 'c5'],
      [false, 'c5'],
    ]);
  });
});

describe('what a row counts while its chat is being written (fix round 3)', () => {
  const count = (messages: number, answering: boolean): string | undefined => {
    const { main } = rig({ props: { sessions: [session('a', 'Chat', ago(MINUTE), messages, answering)] } });
    return main('a').byClass('c-session__meta')[0]?.children[2]?.textContent;
  };

  it('counts only the messages that are finished: the store counts the reply being written, the list does not', () => {
    expect(count(2, true)).toBe('1 message');
    expect(count(6, true)).toBe('5 messages');
    expect(count(2, false)).toBe('2 messages');
  });

  it('never counts below none, whatever the row says', () => {
    expect(count(1, true)).toBe('0 messages');
    expect(count(0, true)).toBe('0 messages');
  });

  it('counts the reply when it is finished: the same row, no longer answering, says one more', () => {
    const { main, set } = rig({ props: { sessions: [session('a', 'Chat', ago(MINUTE), 2, true)] } });
    const says = (): string | undefined => main('a').byClass('c-session__meta')[0]?.children.at(-1)?.textContent;
    expect(says()).toBe('1 message');
    set({ sessions: [session('a', 'Chat', ago(MINUTE), 2, false)] });
    expect(says()).toBe('2 messages');
  });
});

describe('a list with no chats (R230 item 5)', () => {
  it('says "No chats yet." under New chat, in the list’s quiet words, and shows no group', () => {
    const { sessionsBody } = rig({ props: { sessions: [] } });
    expect(sessionsBody().children.map((child) => [child.tagName, child.className, child.textContent])).toEqual([
      ['BUTTON', 'c-newchat', '＋ New chat'],
      ['P', 'c-sessions__note', 'No chats yet.'],
    ]);
    expect(sessionsBody().byTag('h3')).toEqual([]);
  });

  it('says nothing of it while the chats are still being read, and says it once they were read and there are none', () => {
    const { sessionsBody, set } = rig({ props: { sessions: [], reading: true } });
    expect(sessionsBody().byClass('c-sessions__note')).toEqual([]);
    set({ reading: undefined });
    expect(
      sessionsBody()
        .byClass('c-sessions__note')
        .map((note) => note.textContent),
    ).toEqual(['No chats yet.']);
  });

  it('goes when a chat comes, and comes back when the last one is deleted', () => {
    const { sessionsBody, set } = rig({ props: { sessions: [] } });
    set({ sessions: [BASIL] });
    expect(sessionsBody().byClass('c-sessions__note')).toEqual([]);
    set({ sessions: [] });
    expect(
      sessionsBody()
        .byClass('c-sessions__note')
        .map((note) => note.textContent),
    ).toEqual(['No chats yet.']);
  });

  it('is not drawn in the locked forms, whose words are about the team', () => {
    const { sessionsBody } = rig({ props: { sessions: [], locked: 'stopped' } });
    expect(
      sessionsBody()
        .byClass('c-sessions__note')
        .map((note) => note.textContent),
    ).not.toContain('No chats yet.');
  });

  it('is one element that stays while the list is drawn again with no chats', () => {
    const r = rig({ props: { sessions: [] } });
    const note = r.sessionsBody().byClass('c-sessions__note')[0];
    r.set({});
    expect(r.sessionsBody().byClass('c-sessions__note')[0]).toBe(note);
  });
});

describe('the locked forms', () => {
  it('says the chats are inside Chat, which is not running, and offers Show my chats, with New chat still there', () => {
    const { sessionsBody } = rig({ props: { locked: 'stopped' } });
    expect(sessionsBody().children.map((child) => [child.tagName, child.className])).toEqual([
      ['BUTTON', 'c-newchat'],
      ['DIV', 'c-sessions__locked'],
    ]);
    const locked = sessionsBody().children[1];
    expect(
      locked?.children.map((child) => [
        child.tagName,
        child.className,
        child.textContent,
        child.getAttribute('disabled'),
      ]),
    ).toEqual([
      ['P', 'c-sessions__note', 'Your chats are saved inside Chat, which is not running.', null],
      ['BUTTON', 'c-sessions__retry', 'Show my chats', null],
      ['P', 'c-sessions__note', 'Showing them starts Chat. The first start can take a few minutes.', null],
    ]);
  });

  it('says Chat is starting while it starts, with a button that cannot be pressed and no second note', () => {
    const { sessionsBody } = rig({ props: { locked: 'starting' } });
    const locked = sessionsBody().children[1];
    expect(locked?.children.map((child) => [child.tagName, child.className, child.textContent])).toEqual([
      ['P', 'c-sessions__note', 'Chat is starting. Your chats appear here when it is ready.'],
      ['BUTTON', 'c-sessions__retry', 'Starting…'],
    ]);
    expect(locked?.children[1]?.hasAttribute('disabled')).toBe(true);
  });

  it('shows no chat and no group while it is locked', () => {
    const { root } = rig({ props: { locked: 'stopped' } });
    expect([root.byClass('c-session'), root.byClass('c-sessions__group'), root.byTag('h3')]).toEqual([[], [], []]);
  });

  it('keeps the very Show my chats button, and the focus on it, while the list is updated and nothing about the form changes', () => {
    const r = rig({ props: { locked: 'stopped' } });
    const show = r.sessionsBody().byClass('c-sessions__retry')[0];
    show?.focus();
    r.set({});
    expect([r.sessionsBody().byClass('c-sessions__retry')[0] === show, r.asFocus() === show]).toEqual([true, true]);
  });

  it('asks the page to show the chats when Show my chats is pressed', () => {
    const { sessionsBody, asked } = rig({ props: { locked: 'stopped' } });
    sessionsBody().byClass('c-sessions__retry')[0]?.click();
    expect(asked).toEqual([['showChats']]);
  });

  it('comes back to the chats when the lock is lifted, and goes back to the form when it is set again', () => {
    const { sessionsBody, set } = rig({ props: { locked: 'stopped' } });
    set({ locked: undefined });
    expect(sessionsBody().byClass('c-session')).toHaveLength(5);
    expect(sessionsBody().byClass('c-sessions__locked')).toEqual([]);
    set({ locked: 'starting' });
    expect(sessionsBody().byClass('c-session')).toEqual([]);
    expect(sessionsBody().byClass('c-sessions__retry')[0]?.textContent).toBe('Starting…');
  });
});

describe('the buttons of the head', () => {
  it('names the collapse button for what it does, and says whether the list is open', () => {
    const { root, set } = rig();
    const collapse = root.byClass('c-collapse-btn')[0] as AppElement;
    const words = (): unknown[] => [
      collapse.getAttribute('aria-label'),
      collapse.getAttribute('title'),
      collapse.getAttribute('aria-expanded'),
      collapse.getAttribute('type'),
    ];
    expect(words()).toEqual(['Collapse chat list', 'Collapse panel', 'true', 'button']);
    set({ collapsed: true });
    expect(words()).toEqual(['Expand chat list', 'Expand panel', 'false', 'button']);
  });

  it('asks the page to collapse when the list is open and to expand when it is collapsed', () => {
    const { root, asked } = rig();
    const collapse = root.byClass('c-collapse-btn')[0] as AppElement;
    collapse.click();
    collapse.click();
    expect(asked).toEqual([
      ['collapse', true],
      ['collapse', false],
    ]);
  });

  it('marks the body as collapsed, and nothing else, while the list is collapsed in a wide or a mid room', () => {
    const { body, root, console, set } = rig();
    set({ collapsed: true });
    expect([body.className, root.className, console.className]).toEqual([
      'c-body is-collapsed',
      'c-panel c-panel--sessions',
      'c-console',
    ]);
    set({ room: 'mid' });
    expect(body.classList.contains('is-collapsed')).toBe(true);
    set({ collapsed: false });
    expect(body.classList.contains('is-collapsed')).toBe(false);
  });

  it('a list collapsed then narrowed keeps no class that hides it, and is collapsed again when the room widens', () => {
    const { body, root, console, set } = rig();
    set({ collapsed: true });
    set({ room: 'narrow' });
    expect([
      body.classList.contains('is-collapsed'),
      root.className,
      console.classList.contains('is-collapsed'),
    ]).toEqual([false, 'c-panel c-panel--sessions', false]);
    set({ drawerOpen: true });
    expect([body.classList.contains('is-collapsed'), root.inert]).toEqual([false, false]);
    set({ drawerOpen: false, room: 'mid' });
    expect(body.classList.contains('is-collapsed')).toBe(true);
  });

  it('shows the collapse button in a wide and a mid room and the close button in a narrow one, hiding the other by the attribute', () => {
    const { root, set } = rig();
    const [collapse, close] = root.byClass('c-collapse-btn');
    const shown = (): boolean[] => [collapse?.hidden === false, close?.hidden === false];
    expect(shown()).toEqual([true, false]);
    set({ room: 'mid' });
    expect(shown()).toEqual([true, false]);
    set({ room: 'narrow' });
    expect(shown()).toEqual([false, true]);
    set({ room: 'wide' });
    expect(shown()).toEqual([true, false]);
  });

  it('names the close button, and asks the page to close the drawer when it is pressed', () => {
    const { root, asked, set } = rig({ props: { room: 'narrow', drawerOpen: true } });
    const close = root.byClass('c-sessions-close')[0] as AppElement;
    expect([close.getAttribute('aria-label'), close.getAttribute('type')]).toEqual(['Close chat list', 'button']);
    close.click();
    expect(asked).toEqual([['closeDrawer']]);
    set({ drawerOpen: false });
  });

  it('is a list whose Tab order in the drawer holds the close button, and in a wide room the collapse button, never both', () => {
    const { root, set } = rig({ props: { room: 'narrow', drawerOpen: true } });
    const names = (): (string | null)[] =>
      focusables(asHtml(root)).map((node) => node.getAttribute('aria-label') ?? node.textContent);
    expect(names().slice(0, 2)).toEqual(['Close chat list', 'New chat']);
    set({ room: 'wide', drawerOpen: false });
    expect(names().slice(0, 2)).toEqual(['Collapse chat list', 'New chat']);
  });

  it('names every button it draws, in every form', () => {
    const forms: Partial<ListProps>[] = [
      {},
      { locked: 'stopped' },
      { locked: 'starting' },
      { room: 'narrow', drawerOpen: true },
    ];
    const unnamed = forms.flatMap((props) => {
      const { root } = rig({ props: { sessions: [WRITING, ...CHATS], ...props } });
      return root
        .byTag('button')
        .filter((node) => (node.getAttribute('aria-label') ?? node.textContent).trim() === '')
        .map((node) => node.className);
    });
    expect(unnamed).toEqual([]);
  });
});

describe('what the list asks of the page', () => {
  it('asks to open a chat when its row is pressed, and to start a new one when New chat is', () => {
    const { main, sessionsBody, asked } = rig();
    main('c3').click();
    sessionsBody().byClass('c-newchat')[0]?.click();
    expect(asked).toEqual([['open', 'c3'], ['newChat']]);
  });

  it('keeps the drawer open for a chat in a wide room and closes it for a chat, or a new chat, in a narrow one', () => {
    const wide = rig();
    wide.main('c3').click();
    wide.sessionsBody().byClass('c-newchat')[0]?.click();
    expect(wide.asked).toEqual([['open', 'c3'], ['newChat']]);
    const narrow = rig({ props: { room: 'narrow', drawerOpen: true } });
    narrow.main('c3').click();
    narrow.set({ drawerOpen: true });
    narrow.sessionsBody().byClass('c-newchat')[0]?.click();
    expect(narrow.asked).toEqual([['open', 'c3'], ['closeDrawer'], ['newChat'], ['closeDrawer']]);
  });

  it('does everything by keyboard: Enter on a row opens it, Space presses New chat', () => {
    const { main, asked, win, sessionsBody } = rig();
    main('c4').focus();
    win.document.press('Enter');
    sessionsBody().byClass('c-newchat')[0]?.focus();
    win.document.press(' ');
    expect(asked).toEqual([['open', 'c4'], ['newChat']]);
  });
});

describe('the list updated in place', () => {
  it('keeps the element of a chat, and the focus on it, while its title, its count and its place change', () => {
    const { main, win, set, props } = rig();
    const before = main('c2');
    before.focus();
    const moved = [BASIL, { ...TRIP, title: 'Weekend trip ideas, revised', messages: 7 }, ...CHATS.slice(2)];
    set({ sessions: moved });
    expect([main('c2') === before, win.document.activeElement === before, before.textContent]).toEqual([
      true,
      true,
      'Weekend trip ideas, revised1h ago·7 messages',
    ]);
    set({ sessions: [moved[1] as Session, ...props().sessions.filter((s) => s.id !== 'c2')] });
    win.runFrames(0);
    expect([main('c2') === before, win.document.activeElement === before]).toEqual([true, true]);
  });

  it('adds a chat that arrives, drops one that is gone, and keeps the others', () => {
    const { row, root, set } = rig();
    const kept = row('c3');
    set({ sessions: [WRITING, ...CHATS.filter((chat) => chat.id !== 'c2')] });
    expect(root.byClass('c-session').map((node) => node.getAttribute('data-id'))).toEqual([
      'c0',
      'c1',
      'c3',
      'c4',
      'c5',
    ]);
    expect(row('c3')).toBe(kept);
  });

  it('shows a chat that is given twice once', () => {
    const { root } = rig({ props: { sessions: [BASIL, BASIL, TRIP] } });
    expect(root.byClass('c-session').map((node) => node.getAttribute('data-id'))).toEqual(['c1', 'c2']);
  });
});

describe('a redraw that reorders rows', () => {
  /** A fixed generator (mulberry32), so that a failure is the same failure at every run. */
  const generator = (seed: number): (() => number) => {
    let state = seed;
    return () => {
      state = (state + 0x6d2b79f5) | 0;
      let mixed = Math.imul(state ^ (state >>> 15), 1 | state);
      mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
      return ((mixed ^ (mixed >>> 14)) >>> 0) / 4294967296;
    };
  };

  it('draws the rows in the order and the groups the page gave, in 200 redraws of a random subset of nine chats in a random order', () => {
    const next = generator(20261216);
    const pool = Array.from({ length: 9 }, (_, i) => `q${String(i)}`);
    const r = rig({ props: { sessions: [] } });
    for (let round = 0; round < 200; round += 1) {
      const chosen = pool
        .map((id) => ({ id, key: next() }))
        .sort((a, b) => a.key - b.key)
        .slice(0, 1 + Math.floor(next() * pool.length))
        .map(({ id }) => session(id, `Chat ${id}`, ago(next() < 0.5 ? MINUTE : 2 * DAY), 2));
      r.set({ sessions: chosen });
      const today = chosen.filter((chat) => Date.parse(chat.usedAt) > NOW.getTime() - DAY / 2);
      const earlier = chosen.filter((chat) => !today.includes(chat));
      const expected = [
        '＋ New chat',
        ...(today.length > 0 ? ['Today', ...today.map((chat) => chat.id)] : []),
        ...(earlier.length > 0 ? ['Earlier', ...earlier.map((chat) => chat.id)] : []),
      ];
      const seen = r.sessionsBody().children.map((child) => child.getAttribute('data-id') ?? child.textContent);
      expect(seen, `round ${String(round)}`).toEqual(expected);
    }
  });
});

describe('a redraw of many chats', () => {
  const MANY = 500;
  const many = (): Session[] =>
    Array.from({ length: MANY }, (_, i) => session(`n${String(i)}`, `Chat ${String(i)}`, ago(i * MINUTE), 2));

  /** A list of 500 chats, with the reads of its children and the moves of its rows counted from the call on. */
  function counted(): {
    readonly r: Rig;
    readonly all: Session[];
    readonly count: (change: Partial<ListProps>) => { readonly reads: number; readonly moves: number };
  } {
    const all = many();
    const r = rig({ props: { sessions: all } });
    const parent = r.sessionsBody();
    let reads = 0;
    let moves = 0;
    const proxy = new Proxy(parent.childNodes, {
      get: (target, key, receiver) => {
        if (typeof key === 'string' && /^\d+$/u.test(key)) reads += 1;
        return Reflect.get(target, key, receiver) as unknown;
      },
    });
    Object.defineProperty(parent, 'childNodes', { value: proxy });
    const insertBefore = parent.insertBefore.bind(parent);
    parent.insertBefore = (node, reference) => {
      moves += 1;
      return insertBefore(node, reference);
    };
    return {
      r,
      all,
      count: (change) => {
        reads = 0;
        moves = 0;
        r.set(change);
        return { reads, moves };
      },
    };
  }

  it('reads the children of the list once for each child, and not once for each child of each child', () => {
    const { count, all } = counted();
    const same = count({ sessions: [...all] });
    expect(same.moves).toBe(0);
    expect(same.reads).toBeLessThanOrEqual(3 * (MANY + 3));
  });

  it('moves no row for a title, one for a chat that moves to the top, one for a chat that arrives', () => {
    const { count, all } = counted();
    const titled = count({
      sessions: all.map((chat, i) => (i === 250 ? { ...chat, title: 'Renamed elsewhere' } : chat)),
    });
    const bumpedList = [{ ...(all.at(-1) as Session), usedAt: ago(0) }, ...all.slice(0, -1)];
    const bumped = count({ sessions: bumpedList });
    const arrived = count({ sessions: [session('new', 'Arrived', ago(0), 1), ...bumpedList] });
    expect([titled.moves, bumped.moves, arrived.moves]).toEqual([0, 1, 1]);
  });
});

describe('unmount of the list', () => {
  it('leaves the element as it was given and the console without the menu', () => {
    const { root, console, body, destroy } = rig({ props: { collapsed: true } });
    destroy();
    expect([
      root.children.length,
      root.className,
      root.getAttribute('id'),
      root.getAttribute('aria-label'),
      root.inert,
    ]).toEqual([0, '', null, null, false]);
    expect([
      console.byClass('c-ctxmenu').length,
      console.byClass('c-drawer-backdrop').length,
      body.className,
      console.className,
    ]).toEqual([0, 0, 'c-body', 'c-console']);
  });

  it('leaves a list that was closed in the narrow room not inert, and takes its own listeners off', () => {
    const r = rig({ props: { room: 'narrow' } });
    const body = r.sessionsBody();
    expect([r.root.inert, r.root.listening('contextmenu'), body.listening('scroll')]).toEqual([true, 1, 1]);
    r.destroy();
    expect([r.root.inert, r.root.listening('contextmenu'), body.listening('scroll')]).toEqual([false, 0, 0]);
  });

  it('refuses a root that is not in a console with a body, and says what is missing', () => {
    const win = strictWindow();
    const doc = win.document.asDocument();
    const alone = asHtml(asFake(el(doc, 'aside')));
    const on: ListOn = {
      open: () => undefined,
      newChat: () => undefined,
      rename: () => Promise.resolve(true),
      remove: () => undefined,
      collapse: () => undefined,
      showChats: () => undefined,
      closeDrawer: () => undefined,
    };
    const props: ListProps = { sessions: [], collapsed: false, room: 'wide', drawerOpen: false };
    expect(() => createList(alone, props, on)).toThrow('createList: the list is not in a .c-console');
    const inConsole = asFake(el(doc, 'div', 'c-console'));
    const bare = asFake(el(doc, 'aside'));
    inConsole.append(bare);
    expect(() => createList(asHtml(bare), props, on)).toThrow('createList: the list is not in a .c-body');
  });
});

describe('the row menu', () => {
  it('opens under the button of its row by a press, focuses its first item and says it is expanded', () => {
    const r = rig();
    lay(r.more('c2'), 200, 100, 24, 24);
    lay(r.menu(), 0, 0, 160, 80);
    r.more('c2').pointerClick();
    const menu = r.menu();
    expect([menu.hidden, menu.style.left, menu.style.top, r.asFocus()]).toEqual([
      false,
      '64px',
      '128px',
      menu.children[0],
    ]);
    expect(CHATS.map((chat) => r.more(chat.id).getAttribute('aria-expanded'))).toEqual([
      'false',
      'true',
      'false',
      'false',
      'false',
    ]);
  });

  it.each(ENGINES)(
    'opens and closes by keyboard alone: Enter on the button, Escape, and the focus is back on the button (%s)',
    (engine) => {
      const r = rig({ engine });
      r.more('c3').focus();
      r.win.document.press('Enter');
      expect([r.menu().hidden, r.asFocus() === r.menu().children[0]]).toEqual([false, true]);
      r.win.document.press('Escape');
      expect([r.menu().hidden, r.asFocus() === r.more('c3'), r.more('c3').getAttribute('aria-expanded')]).toEqual([
        true,
        true,
        'false',
      ]);
    },
  );

  it('opens with the Down arrow on its button too, as a menu button does, and the key goes no further', () => {
    const r = rig();
    r.more('c3').focus();
    const down = r.win.document.press('ArrowDown');
    expect([down.defaultPrevented, r.menu().hidden, r.asFocus() === r.menu().children[0]]).toEqual([true, false, true]);
  });

  it('closes by a second press of the same button, which keeps the focus', () => {
    const r = rig();
    r.more('c3').pointerClick();
    expect(r.menu().hidden).toBe(false);
    r.more('c3').pointerClick();
    expect([r.menu().hidden, r.asFocus() === r.more('c3'), r.more('c3').getAttribute('aria-expanded')]).toEqual([
      true,
      true,
      'false',
    ]);
  });

  it("opens for a right click on a row, and the page's own menu replaces the browser's", () => {
    const r = rig();
    const click = r.main('c4').contextMenu();
    expect([click.defaultPrevented, r.menu().hidden, r.more('c4').getAttribute('aria-expanded')]).toEqual([
      true,
      false,
      'true',
    ]);
  });

  it('opens for the menu key and for Shift+F10 on a focused row, on that row', () => {
    const r = rig();
    r.main('c2').focus();
    r.win.document.press('ContextMenu');
    expect(r.more('c2').getAttribute('aria-expanded')).toBe('true');
    r.win.document.press('Escape');
    r.main('c5').focus();
    r.win.document.press('F10', { shiftKey: true });
    expect([r.more('c5').getAttribute('aria-expanded'), r.more('c2').getAttribute('aria-expanded')]).toEqual([
      'true',
      'false',
    ]);
  });

  it("leaves the browser's own menu for a right click outside the rows and inside a rename", () => {
    const r = rig();
    const outsideRows = r.sessionsBody().byClass('c-newchat')[0]?.contextMenu();
    expect([outsideRows?.defaultPrevented, r.menu().hidden]).toEqual([false, true]);
    r.more('c2').focus();
    r.win.document.press('Enter');
    r.win.document.press('Enter');
    const inside = inputOf(r.row('c2')).contextMenu();
    expect([inside.defaultPrevented, r.menu().hidden]).toEqual([false, true]);
  });

  it('is open for one row at a time: a right click on another row moves it', () => {
    const r = rig();
    r.more('c2').pointerClick();
    r.main('c4').contextMenu();
    expect(CHATS.map((chat) => r.more(chat.id).getAttribute('aria-expanded'))).toEqual([
      'false',
      'false',
      'false',
      'true',
      'false',
    ]);
  });

  it('opens with the Up arrow on its button at its last item, as a menu button does, and the key goes no further', () => {
    const r = rig();
    r.more('c3').focus();
    const up = r.win.document.press('ArrowUp');
    expect([up.defaultPrevented, r.menu().hidden, r.asFocus() === r.menu().children[1]]).toEqual([true, false, true]);
    r.win.document.press('Escape');
    const seen = [{ ctrlKey: true }, { altKey: true }, { metaKey: true }].map((modifiers) => {
      const event = r.win.document.press('ArrowUp', modifiers);
      return [event.defaultPrevented, r.menu().hidden];
    });
    expect(seen).toEqual([
      [false, true],
      [false, true],
      [false, true],
    ]);
  });

  it('is named for the chat it is open on, and takes the new name when the title changes under it', () => {
    const r = rig();
    expect(r.menu().getAttribute('aria-label')).toBe('Chat actions');
    r.more('c3').pointerClick();
    expect(r.menu().getAttribute('aria-label')).toBe('Actions for Quarterly tax dates');
    r.set({ sessions: CHATS.map((chat) => (chat.id === 'c3' ? { ...chat, title: 'Tax dates 2027' } : chat)) });
    expect(r.menu().getAttribute('aria-label')).toBe('Actions for Tax dates 2027');
    r.main('c4').contextMenu();
    expect(r.menu().getAttribute('aria-label')).toBe('Actions for Sourdough starter troubleshooting');
  });

  it('does not open for Down with Ctrl, Alt or Meta held, which belong to the browser and the system', () => {
    const r = rig();
    r.more('c3').focus();
    const seen = [{ ctrlKey: true }, { altKey: true }, { metaKey: true }].map((modifiers) => {
      const event = r.win.document.press('ArrowDown', modifiers);
      return [event.defaultPrevented, r.menu().hidden];
    });
    expect(seen).toEqual([
      [false, true],
      [false, true],
      [false, true],
    ]);
  });

  it('is closed by a collapse or a lock even when the focus was on nothing, and takes no focus', () => {
    const r = rig();
    r.more('c3').pointerClick();
    r.win.document.activeElement?.blur();
    r.set({ collapsed: true });
    expect([r.menu().hidden, onBody(r)]).toEqual([true, true]);
    r.set({ collapsed: false });
    r.more('c3').pointerClick();
    r.win.document.activeElement?.blur();
    r.set({ locked: 'stopped' });
    expect([r.menu().hidden, onBody(r)]).toEqual([true, true]);
  });

  it('does not take the focus when it closes for a scroll and the focus was on nothing', () => {
    const r = rig();
    r.more('c3').pointerClick();
    r.win.document.activeElement?.blur();
    r.sessionsBody().dispatch(new FakeEvent('scroll'));
    expect([r.menu().hidden, onBody(r)]).toEqual([true, true]);
  });

  it.each(ENGINES)('the arrow keys move in the menu and a pick returns focus to the row (%s)', (engine) => {
    const r = rig({ engine });
    r.more('c3').focus();
    r.win.document.press('Enter');
    const [rename, remove] = r.menu().children;
    const names = new Map([
      [rename, 'Rename'],
      [remove, 'Delete chat'],
    ]);
    const seen = ['ArrowDown', 'ArrowDown', 'ArrowUp', 'ArrowUp', 'End', 'Home'].map((key) => {
      r.win.document.press(key);
      return names.get(r.asFocus()) ?? 'elsewhere';
    });
    expect(seen).toEqual(['Delete chat', 'Rename', 'Delete chat', 'Rename', 'Delete chat', 'Rename']);
    r.win.document.press('ArrowUp');
    expect(r.asFocus()).toBe(remove);
    r.win.document.press('Enter');
    expect([
      r.asked,
      r.menu().hidden,
      r.asFocus() === r.more('c3'),
      r.more('c3').getAttribute('aria-expanded'),
    ]).toEqual([[['remove', 'c3']], true, true, 'false']);
    r.win.runFrames(0);
    expect(r.asFocus()).toBe(r.more('c3'));
  });

  it('keeps Tab inside the menu while it is open, round the two items', () => {
    const r = rig();
    r.more('c3').focus();
    r.win.document.press('Enter');
    const [rename, remove] = r.menu().children;
    r.win.document.press('Tab');
    expect(r.asFocus()).toBe(remove);
    r.win.document.press('Tab');
    expect(r.asFocus()).toBe(rename);
    r.win.document.press('Tab', { shiftKey: true });
    expect(r.asFocus()).toBe(remove);
  });

  it('closes for a press anywhere else, and the press still reaches what it was on', () => {
    const r = rig();
    r.more('c3').pointerClick();
    r.main('c1').pointerClick();
    expect([r.menu().hidden, r.asked]).toEqual([true, [['open', 'c1']]]);
    r.more('c3').pointerClick();
    r.outside.pointerClick();
    expect(r.menu().hidden).toBe(true);
  });

  it('closes when the focus goes anywhere but the menu and its own button, and leaves the focus there', () => {
    const r = rig();
    r.more('c3').pointerClick();
    r.outside.focus();
    expect([r.menu().hidden, r.asFocus() === r.outside, r.more('c3').getAttribute('aria-expanded')]).toEqual([
      true,
      true,
      'false',
    ]);
  });

  it('closes when the list under it scrolls, since the button it hangs from has moved, with the focus on the button', () => {
    const r = rig();
    r.more('c3').pointerClick();
    r.sessionsBody().dispatch(new FakeEvent('scroll'));
    expect([r.menu().hidden, r.asFocus() === r.more('c3')]).toEqual([true, true]);
  });

  it('follows the button when the console is resized, and listens to the window only while it is open', () => {
    const r = rig();
    lay(r.more('c2'), 200, 100, 24, 24);
    lay(r.menu(), 0, 0, 160, 80);
    expect(r.win.listening('resize')).toBe(0);
    r.more('c2').pointerClick();
    expect([r.win.listening('resize'), r.menu().style.left, r.menu().style.top]).toEqual([1, '64px', '128px']);
    lay(r.more('c2'), 300, 150, 24, 24);
    r.win.dispatch(new FakeEvent('resize'));
    expect([r.menu().style.left, r.menu().style.top]).toEqual(['164px', '178px']);
    r.win.document.press('Escape');
    expect(r.win.listening('resize')).toBe(0);
  });

  it('is closed by a change of room and by a collapse of the list, which hide what it hangs from', () => {
    const r = rig();
    r.more('c3').pointerClick();
    r.set({ room: 'mid' });
    expect(r.menu().hidden).toBe(true);
    r.more('c3').pointerClick();
    r.set({ collapsed: true });
    expect(r.menu().hidden).toBe(true);
  });
});

describe('the list changing under an open menu', () => {
  it('keeps the menu and the focus in it, and the button it hangs from, when its row is still there', () => {
    const r = rig();
    r.more('c3').pointerClick();
    const item = r.asFocus();
    r.set({ sessions: [{ ...TAXES, title: 'Quarterly tax dates 2027' }, ...CHATS.filter((chat) => chat.id !== 'c3')] });
    expect([
      r.menu().hidden,
      r.asFocus() === item,
      r.more('c3').getAttribute('aria-expanded'),
      r.more('c3').getAttribute('aria-label'),
    ]).toEqual([false, true, 'true', 'Actions for Quarterly tax dates 2027']);
  });

  it('puts the menu under its button again when the button has moved', () => {
    const r = rig();
    lay(r.more('c3'), 200, 100, 24, 24);
    lay(r.menu(), 0, 0, 160, 80);
    r.more('c3').pointerClick();
    lay(r.more('c3'), 200, 220, 24, 24);
    r.set({});
    expect([r.menu().style.left, r.menu().style.top]).toEqual(['64px', '248px']);
  });

  it('closes when its chat is gone, and the focus that was in it goes to the chat after, then the one before', () => {
    const r = rig();
    r.more('c3').pointerClick();
    r.set({ sessions: CHATS.filter((chat) => chat.id !== 'c3') });
    expect([r.menu().hidden, r.asFocus() === r.main('c4')]).toEqual([true, true]);
    r.win.runFrames(0);
    expect(r.asFocus()).toBe(r.main('c4'));
    r.more('c5').pointerClick();
    r.set({ sessions: CHATS.filter((chat) => chat.id !== 'c3' && chat.id !== 'c5') });
    expect([r.menu().hidden, r.asFocus() === r.main('c4')]).toEqual([true, true]);
  });

  it('closes when its chat is gone and leaves a focus that was never in the list where it is', () => {
    const r = rig();
    r.more('c3').pointerClick();
    r.outside.focus();
    r.set({ sessions: CHATS.filter((chat) => chat.id !== 'c3') });
    expect([r.menu().hidden, r.asFocus() === r.outside]).toEqual([true, true]);
  });

  it('closes when the team stops, whose chats are no longer shown, and the focus goes to the block that says why', () => {
    const r = rig();
    r.more('c3').pointerClick();
    r.set({ locked: 'stopped' });
    expect([r.menu().hidden, r.asFocus() === r.root.byClass('c-sessions__locked')[0]]).toEqual([true, true]);
  });
});

describe('the focus when the list changes', () => {
  it('goes to the next chat when the chat that had it is gone, to the one before for the last, and to New chat for the only one', () => {
    const r = rig();
    r.main('c2').focus();
    r.set({ sessions: CHATS.filter((chat) => chat.id !== 'c2') });
    expect(r.asFocus()).toBe(r.main('c3'));
    r.more('c5').focus();
    r.set({ sessions: [BASIL, TAXES, SOURDOUGH] });
    expect(r.asFocus()).toBe(r.main('c4'));
    r.main('c1').focus();
    r.set({ sessions: [BASIL] });
    r.main('c1').focus();
    r.set({ sessions: [] });
    expect(r.asFocus()).toBe(r.sessionsBody().byClass('c-newchat')[0]);
  });

  it('keeps the button it was on in a chat that is still there, in the place it moved to', () => {
    const r = rig();
    r.more('c4').focus();
    r.set({ sessions: [SOURDOUGH, BASIL, TRIP, TAXES, LANDLORD] });
    expect(r.asFocus()).toBe(r.more('c4'));
    r.win.runFrames(0);
    expect(r.asFocus()).toBe(r.more('c4'));
  });

  it('does not take the focus from where it is: on the site, or on nothing', () => {
    const r = rig();
    r.outside.focus();
    r.set({ sessions: CHATS.filter((chat) => chat.id !== 'c2') });
    expect(r.asFocus()).toBe(r.outside);
    r.outside.blur();
    r.set({ sessions: CHATS.filter((chat) => chat.id !== 'c2' && chat.id !== 'c3') });
    expect(r.asFocus()).toBe(r.win.document.body);
  });

  it('goes from Show my chats, which is pressed and turns to Starting…, to the form that says what is happening, and on to New chat', () => {
    const r = rig({ props: { locked: 'stopped' } });
    const show = r.sessionsBody().byClass('c-sessions__retry')[0] as AppElement;
    show.focus();
    r.set({ locked: 'starting' });
    const form = r.sessionsBody().byClass('c-sessions__locked')[0];
    r.win.runFrames(0);
    expect(r.asFocus()).toBe(form);
    r.set({ locked: undefined });
    expect(r.asFocus()).toBe(r.sessionsBody().byClass('c-newchat')[0]);
  });

  it('is on the collapse button when the list is collapsed over what had it', () => {
    const r = rig();
    r.main('c3').focus();
    r.set({ collapsed: true });
    expect(r.asFocus()).toBe(r.root.byClass('c-collapse-btn')[0]);
  });

  it('goes from the close button, which a wider room hides, to the collapse button', () => {
    const r = rig({ props: { room: 'narrow', drawerOpen: true } });
    expect(r.asFocus()).not.toBe(r.root.byClass('c-sessions-close')[0]);
    r.root.byClass('c-sessions-close')[0]?.focus();
    r.set({ room: 'wide', drawerOpen: false });
    expect(r.asFocus()).toBe(r.root.byClass('c-collapse-btn')[0]);
  });
});

describe('the focus of a rename when its row moves', () => {
  it('stays in the field when an update puts its row first, with what was typed in it', () => {
    const r = rig();
    const input = startRename(r, 'c5');
    input.value = 'Landlord, again';
    r.set({ sessions: [LANDLORD, BASIL, TRIP, TAXES, SOURDOUGH] });
    expect([inputOf(r.row('c5')) === input, input.value, r.asFocus() === input]).toEqual([
      true,
      'Landlord, again',
      true,
    ]);
    r.win.runFrames(0);
    expect(r.asFocus()).toBe(input);
    r.win.document.press('Enter');
    expect(r.asked).toEqual([['rename', 'c5', 'Landlord, again']]);
  });

  it.each(['Save', 'Cancel'])('stays on the %s button of a rename when an update moves its row', (name) => {
    const r = rig();
    startRename(r, 'c5');
    const pressed = buttonOf(r.row('c5'), name);
    pressed.focus();
    r.set({ sessions: [LANDLORD, BASIL, TRIP, TAXES, SOURDOUGH] });
    expect(r.asFocus()).toBe(pressed);
    r.win.runFrames(0);
    expect(r.asFocus()).toBe(pressed);
  });

  it('stays on the button of a row that moves down, past the rows it passes', () => {
    const r = rig();
    r.main('c1').focus();
    r.set({ sessions: [TRIP, TAXES, SOURDOUGH, LANDLORD, BASIL] });
    expect(r.asFocus()).toBe(r.main('c1'));
  });
});

describe('rename', () => {
  it('puts a form for the name in the row, as the mock draws it, with the focus in it and its text selected', () => {
    const r = rig();
    const input = startRename(r, 'c2');
    const editor = editorOf(r.row('c2'));
    expect(editor?.children.map((child) => [child.tagName, child.className])).toEqual([
      ['INPUT', 'c-rename__input'],
      ['DIV', 'c-rename__actions'],
    ]);
    expect([
      input.getAttribute('aria-label'),
      input.getAttribute('dir'),
      input.getAttribute('autocomplete'),
      input.getAttribute('spellcheck'),
      input.value,
      input.selectionStart,
      input.selectionEnd,
      r.asFocus() === input,
    ]).toEqual(['Chat name', 'auto', 'off', 'false', 'Weekend trip ideas', 0, 'Weekend trip ideas'.length, true]);
    const actions = editor?.children[1];
    expect(
      actions?.children.map((child) => [child.tagName, child.className, child.getAttribute('type'), child.textContent]),
    ).toEqual([
      ['BUTTON', 'c-btn c-btn--primary c-btn--small', 'button', 'Save'],
      ['BUTTON', 'c-btn c-btn--small', 'button', 'Cancel'],
    ]);
    expect(r.row('c2').children).toEqual([editor]);
  });

  it.each(ENGINES)(
    "rename sends a patch and shows the saved title, and the focus is back on the row's button (%s)",
    async (engine) => {
      const r = rig({ engine, rename: 'at once' });
      const input = startRename(r, 'c2');
      input.value = '  Weekend in the hills  ';
      r.win.document.press('Enter');
      expect(r.asked).toEqual([['rename', 'c2', 'Weekend in the hills']]);
      await flush();
      expect(editorOf(r.row('c2'))).toBeUndefined();
      expect(r.row('c2').byClass('c-session__title')[0]?.textContent).toBe('Weekend in the hills');
      expect([r.asFocus() === r.more('c2'), r.more('c2').getAttribute('aria-label')]).toEqual([
        true,
        'Actions for Weekend in the hills',
      ]);
      r.win.runFrames(0);
      expect(r.asFocus()).toBe(r.more('c2'));
    },
  );

  it("shows the title it saved even when the page has not given the list the new one yet, and takes the page's from then on", async () => {
    const r = rig({ rename: 'silent' });
    const input = startRename(r, 'c2');
    input.value = 'Hills';
    buttonOf(r.row('c2'), 'Save').click();
    await flush();
    expect(r.row('c2').byClass('c-session__title')[0]?.textContent).toBe('Hills');
    r.set({
      sessions: CHATS.map((chat) => (chat.id === 'c2' ? { ...chat, title: 'Hills, as the server has it' } : chat)),
    });
    expect(r.row('c2').byClass('c-session__title')[0]?.textContent).toBe('Hills, as the server has it');
  });

  it('is saved by the Save button as well, with a press', async () => {
    const r = rig();
    const input = startRename(r, 'c4');
    input.value = 'Starter';
    buttonOf(r.row('c4'), 'Save').pointerClick();
    await flush();
    expect([r.asked, r.main('c4').textContent.startsWith('Starter')]).toEqual([[['rename', 'c4', 'Starter']], true]);
  });

  it('sends nothing for a name that is not changed, and closes the form with the focus on the button', async () => {
    const r = rig();
    startRename(r, 'c2');
    r.win.document.press('Enter');
    await flush();
    expect([r.asked, editorOf(r.row('c2')), r.asFocus() === r.more('c2')]).toEqual([[], undefined, true]);
  });

  it('sends nothing for an empty name and says so, with the form kept and the focus in it', async () => {
    const r = rig();
    const input = startRename(r, 'c2');
    input.value = '   ';
    r.win.document.press('Enter');
    await flush();
    const note = editorOf(r.row('c2'))?.byClass('c-sessions__note')[0];
    expect([
      r.asked,
      note?.textContent,
      note?.getAttribute('role'),
      input.getAttribute('aria-invalid'),
      r.asFocus() === input,
    ]).toEqual([[], 'Type a name for the chat.', 'alert', 'true', true]);
  });

  it.each(['fails', 'rejects'] as const)(
    'keeps the form, the typed name and the focus when the page cannot save it (%s), and says so',
    async (how) => {
      const r = rig({ rename: how });
      const input = startRename(r, 'c2');
      input.value = 'Hills';
      buttonOf(r.row('c2'), 'Save').pointerClick();
      await flush();
      const note = editorOf(r.row('c2'))?.byClass('c-sessions__note')[0];
      expect([
        input.value,
        note?.textContent,
        note?.getAttribute('role'),
        input.getAttribute('aria-invalid'),
        r.asFocus() === input,
      ]).toEqual(['Hills', 'The name could not be saved. Try again.', 'alert', 'true', true]);
      expect(editorOf(r.row('c2'))?.getAttribute('aria-busy')).toBeNull();
      buttonOf(r.row('c2'), 'Save').click();
      expect([editorOf(r.row('c2'))?.byClass('c-sessions__note'), input.getAttribute('aria-invalid')]).toEqual([
        [],
        null,
      ]);
      expect(editorOf(r.row('c2'))?.getAttribute('aria-busy')).toBe('true');
      await flush();
      expect(r.asked).toEqual([
        ['rename', 'c2', 'Hills'],
        ['rename', 'c2', 'Hills'],
      ]);
      expect(editorOf(r.row('c2'))?.byClass('c-sessions__note')).toHaveLength(1);
    },
  );

  it('shows the time of the chat still, not now, once a rename is saved', async () => {
    const r = rig({ rename: 'silent' });
    const input = startRename(r, 'c1');
    input.value = 'Basil, outdoors';
    r.win.document.press('Enter');
    await flush();
    expect(r.main('c1').byClass('c-session__meta')[0]?.children[0]?.textContent).toBe('2m ago');
  });

  it('counts the limit of a name in characters as the image does, cuts what is typed past it, and sets no maxlength', () => {
    const r = rig();
    const input = startRename(r, 'c2');
    expect(input.getAttribute('maxlength')).toBeNull();
    input.value = 'a'.repeat(59);
    input.insertText('bcd');
    expect(input.value).toBe(`${'a'.repeat(59)}b`);
    input.value = '😀'.repeat(59);
    input.insertText('😀😀');
    expect([input.value === '😀'.repeat(60), input.value.length]).toEqual([true, 120]);
    input.value = 'a'.repeat(59);
    input.insertText('😀b');
    expect(input.value).toBe(`${'a'.repeat(59)}😀`);
  });

  it('keeps the caret where a person typed when it cuts, and a paste is cut as typing is', () => {
    const r = rig();
    const input = startRename(r, 'c2');
    input.value = 'x'.repeat(60);
    input.setSelectionRange(10, 10);
    input.insertText('ab');
    expect([input.value, input.selectionStart, input.selectionEnd]).toEqual([
      `${'x'.repeat(10)}ab${'x'.repeat(48)}`,
      12,
      12,
    ]);
    input.select();
    input.insertText('y'.repeat(80), 'insertFromPaste');
    expect([input.value, input.selectionStart]).toEqual(['y'.repeat(60), 60]);
  });

  it.each(ENGINES)(
    'does not cut in the middle of a composition, but when it ends, and its key does not save (%s)',
    async (engine) => {
      const r = rig({ engine });
      const input = startRename(r, 'c2');
      r.win.document.compose('あ'.repeat(70));
      expect(Array.from(input.value)).toHaveLength(70);
      r.win.document.confirmComposition();
      expect(input.value).toBe('あ'.repeat(60));
      input.select();
      r.win.document.compose('い'.repeat(65), { confirmWith: 'Enter' });
      await flush();
      expect([input.value, r.asked, editorOf(r.row('c2')) !== undefined]).toEqual(['い'.repeat(60), [], true]);
    },
  );

  it('sends a name of at most 60 characters even when the field was filled with no input event', async () => {
    const r = rig();
    const input = startRename(r, 'c2');
    input.value = ` ${'😀'.repeat(70)} `;
    r.win.document.press('Enter');
    await flush();
    expect(r.asked).toEqual([['rename', 'c2', '😀'.repeat(60)]]);
  });

  it('sends no blank at the end of a name that the cut leaves one at', async () => {
    const r = rig();
    const input = startRename(r, 'c2');
    input.value = `${'a'.repeat(59)} ${'b'.repeat(5)}`;
    r.win.document.press('Enter');
    await flush();
    expect(r.asked).toEqual([['rename', 'c2', 'a'.repeat(59)]]);
  });

  it('asks once for a name however many times Save is pressed while it is saving, and ignores Cancel and Escape then', async () => {
    const r = rig({ rename: 'held' });
    const input = startRename(r, 'c2');
    input.value = 'Hills';
    r.win.document.press('Enter');
    r.win.document.press('Enter');
    buttonOf(r.row('c2'), 'Save').click();
    buttonOf(r.row('c2'), 'Cancel').click();
    r.win.document.press('Escape');
    expect([r.asked, editorOf(r.row('c2'))?.getAttribute('aria-busy')]).toEqual([[['rename', 'c2', 'Hills']], 'true']);
    r.renames[0]?.settle(true);
    await flush();
    expect([editorOf(r.row('c2')), r.row('c2').byClass('c-session__title')[0]?.textContent]).toEqual([
      undefined,
      'Hills',
    ]);
  });

  it("is cancelled by Cancel and by Escape, which send nothing, keep the title and put the focus on the row's button", () => {
    const r = rig();
    const input = startRename(r, 'c2');
    input.value = 'Hills';
    buttonOf(r.row('c2'), 'Cancel').click();
    expect([
      r.asked,
      editorOf(r.row('c2')),
      r.row('c2').byClass('c-session__title')[0]?.textContent,
      r.asFocus() === r.more('c2'),
    ]).toEqual([[], undefined, 'Weekend trip ideas', true]);
    startRename(r, 'c3');
    r.win.document.press('Escape');
    expect([r.asked, editorOf(r.row('c3')), r.asFocus() === r.more('c3')]).toEqual([[], undefined, true]);
  });

  it.each(ENGINES)('does not take the Enter or the Escape of an input method for its own (%s)', async (engine) => {
    const r = rig({ engine });
    startRename(r, 'c2');
    r.win.document.compose('丘', { confirmWith: 'Enter' });
    expect(r.asked).toEqual([]);
    r.win.document.compose('陵');
    r.win.document.press('Escape');
    expect(editorOf(r.row('c2'))).toBeDefined();
    r.win.document.confirmComposition();
    r.win.document.press('Enter');
    await flush();
    expect(r.asked).toHaveLength(1);
    expect(r.asked[0]?.[0]).toBe('rename');
  });

  it.each(ENGINES)('does not take the Escape that ends a composition for a cancel either (%s)', (engine) => {
    const r = rig({ engine });
    startRename(r, 'c2');
    r.win.document.compose('丘', { confirmWith: 'Escape' });
    expect([editorOf(r.row('c2')) !== undefined, r.asked]).toEqual([true, []]);
    r.win.document.press('Escape');
    expect(editorOf(r.row('c2'))).toBeUndefined();
  });

  it('keeps what was typed, and the very input, when the list is updated meanwhile, a title changed by another tab included', () => {
    const r = rig();
    const input = startRename(r, 'c2');
    input.value = 'Hills';
    r.set({
      sessions: CHATS.map((chat) => (chat.id === 'c2' ? { ...chat, title: 'Changed elsewhere', messages: 9 } : chat)),
    });
    r.set({});
    expect([inputOf(r.row('c2')) === input, input.value, r.asFocus() === input]).toEqual([true, 'Hills', true]);
  });

  it('is dropped when its chat is deleted meanwhile, and the focus goes to the chat after', () => {
    const r = rig();
    startRename(r, 'c2');
    r.set({ sessions: CHATS.filter((chat) => chat.id !== 'c2') });
    expect([r.root.byClass('c-rename'), r.asFocus() === r.main('c3')]).toEqual([[], true]);
  });

  it('is dropped when the list is collapsed or locked over it, and the late answer of a save in flight is ignored', async () => {
    const r = rig({ rename: 'held' });
    const input = startRename(r, 'c2');
    input.value = 'Hills';
    r.win.document.press('Enter');
    r.set({ locked: 'stopped' });
    expect(r.root.byClass('c-rename')).toEqual([]);
    r.renames[0]?.settle(true);
    await flush();
    expect(r.root.byClass('c-rename')).toEqual([]);
  });

  it('does not let the late answer of a rename that was dropped end the one that came after it', async () => {
    const r = rig({ rename: 'held' });
    const input = startRename(r, 'c2');
    input.value = 'Hills';
    r.win.document.press('Enter');
    r.set({ collapsed: true });
    r.set({ collapsed: false });
    const second = startRename(r, 'c4');
    r.renames[0]?.settle(true);
    await flush();
    expect([editorOf(r.row('c4')) !== undefined, r.asFocus() === second]).toEqual([true, true]);
  });

  it('is dropped, with the row back to its buttons, when the list is collapsed over it and shown again', () => {
    const r = rig();
    startRename(r, 'c2');
    r.set({ collapsed: true });
    expect(editorOf(r.row('c2'))).toBeUndefined();
    r.set({ collapsed: false });
    expect(r.row('c2').children).toEqual([r.main('c2'), r.more('c2')]);
  });

  it('does not keep Escape for a rename whose chat is gone: the drawer still closes by it', () => {
    const r = rig({ props: { room: 'narrow', drawerOpen: true } });
    startRename(r, 'c2');
    r.set({ sessions: CHATS.filter((chat) => chat.id !== 'c2') });
    r.win.document.press('Escape');
    expect([r.props().drawerOpen, r.asked.filter(([name]) => name === 'closeDrawer')]).toEqual([
      false,
      [['closeDrawer']],
    ]);
  });

  it('is in one row at a time: starting another closes the first without sending anything', () => {
    const r = rig();
    startRename(r, 'c2');
    startRename(r, 'c4');
    expect([editorOf(r.row('c2')), editorOf(r.row('c4')) === undefined, r.asked]).toEqual([undefined, false, []]);
  });

  it('is the same on a small screen: the buttons are reachable and the name is typed in the drawer', () => {
    const r = rig({ props: { room: 'narrow', drawerOpen: true } });
    const input = startRename(r, 'c2');
    expect(focusables(asHtml(r.root)).includes(asHtml(input))).toBe(true);
  });
});

describe('the drawer of the narrow room', () => {
  it.each(ENGINES)('Esc closes menu, rename, drawer in that order (%s)', (engine) => {
    const r = rig({ engine, props: { room: 'narrow' } });
    r.opener.click();
    expect([r.props().drawerOpen, r.asFocus() === r.root.byClass('c-sessions-close')[0]]).toEqual([true, true]);
    r.more('c2').focus();
    r.win.document.press('Enter');
    r.win.document.press('Enter');
    expect(editorOf(r.row('c2'))).toBeDefined();
    r.more('c3').focus();
    r.win.document.press('Enter');
    expect(r.menu().hidden).toBe(false);

    r.win.document.press('Escape');
    expect([
      r.menu().hidden,
      editorOf(r.row('c2')) !== undefined,
      r.props().drawerOpen,
      r.asFocus() === r.more('c3'),
    ]).toEqual([true, true, true, true]);
    r.win.document.press('Escape');
    expect([r.menu().hidden, editorOf(r.row('c2')), r.props().drawerOpen, r.asFocus() === r.more('c2')]).toEqual([
      true,
      undefined,
      true,
      true,
    ]);
    r.win.document.press('Escape');
    expect([
      r.props().drawerOpen,
      r.asFocus() === r.opener,
      r.asked.filter(([name]) => name === 'closeDrawer'),
    ]).toEqual([false, true, [['closeDrawer']]]);
    r.win.runFrames(0);
    expect(r.asFocus()).toBe(r.opener);
  });

  it.each(ENGINES)(
    'takes the focus into a drawer the stylesheet hides until it is open, from the chats button (%s)',
    (engine) => {
      const r = rig({ engine, props: { room: 'narrow' } });
      const close = r.root.byClass('c-sessions-close')[0];
      expect(r.root.visibilityHidden).toBe(true);
      r.opener.focus();
      r.opener.click();
      expect([r.root.visibilityHidden, r.asFocus() === close]).toEqual([false, true]);
      r.win.runFrames(0);
      expect(r.asFocus()).toBe(close);
      r.win.document.press('Tab');
      expect(r.asFocus()).not.toBe(close);
      expect(r.root.contains(r.asFocus() ?? null)).toBe(true);
    },
  );

  it('takes no focus a task later, whatever the order the page updates the list and the drawer in: the order is the contract', async () => {
    const r = rig({ props: { room: 'narrow' } });
    r.opener.focus();
    r.opener.click();
    expect(r.asFocus()).toBe(r.root.byClass('c-sessions-close')[0]);
    r.main('c1').focus();
    await flush();
    expect(r.asFocus()).toBe(r.main('c1'));
    // The list updated first cannot take the focus: the closed panel is `visibility: hidden` until the drawer has put its mark
    // on. It does not wait for the drawer either; what the page focuses in the same task stays focused.
    const wrong = rig({ props: { room: 'narrow' }, listFirst: true });
    wrong.opener.focus();
    wrong.opener.click();
    wrong.main('c1').focus();
    await flush();
    wrong.win.runFrames(0);
    expect(wrong.asFocus()).toBe(wrong.main('c1'));
  });

  it("closes a drawer open in the page's state when the room widens, and a later narrowing does not open it", () => {
    const r = rig({ width: 800 });
    r.opener.click();
    expect([r.props().room, r.props().drawerOpen]).toEqual(['narrow', true]);
    r.console.rect = { left: 0, top: 0, width: 1300, height: 700 };
    r.win.runResizeObservers();
    expect([r.props().room, r.props().drawerOpen, r.asked.filter(([name]) => name === 'closeDrawer')]).toEqual([
      'wide',
      false,
      [['closeDrawer']],
    ]);
    r.main('c2').focus();
    r.console.rect = { left: 0, top: 0, width: 800, height: 700 };
    r.win.runResizeObservers();
    expect([
      r.props().room,
      r.props().drawerOpen,
      r.asFocus() === r.main('c2'),
      r.console.classList.contains('is-drawer-open'),
    ]).toEqual(['narrow', false, true, false]);
  });

  it('asks nothing when the room changes from mid to wide, or the drawer was not open', () => {
    const r = rig({ width: 1100 });
    r.console.rect = { left: 0, top: 0, width: 1300, height: 700 };
    r.win.runResizeObservers();
    const q = rig({ width: 800 });
    q.console.rect = { left: 0, top: 0, width: 1300, height: 700 };
    q.win.runResizeObservers();
    const w = rig();
    w.set({ drawerOpen: true });
    w.set({ sessions: [BASIL] });
    expect([r.asked, q.asked, w.asked]).toEqual([[], [], []]);
  });

  it('is not a drawer in a wide room, whatever the page still says: Tab leaves the list and Escape is left alone', () => {
    const r = rig({ props: { drawerOpen: true } });
    r.more('c5').focus();
    const tab = r.win.document.press('Tab');
    expect([tab.defaultPrevented, r.root.contains(r.asFocus() ?? null)]).toEqual([false, false]);
    r.main('c2').focus();
    const escape = r.win.document.press('Escape');
    expect([escape.defaultPrevented, r.asked]).toEqual([false, []]);
  });

  it.each(ENGINES)('Tab wraps in the drawer and focus returns to its button (%s)', (engine) => {
    const r = rig({ engine, props: { room: 'narrow' } });
    r.opener.click();
    const close = r.root.byClass('c-sessions-close')[0];
    expect(r.asFocus()).toBe(close);
    const order = focusables(asHtml(r.root)) as unknown as AppElement[];
    expect([order[0], order.length]).toEqual([close, 2 + CHATS.length * 2]);
    const visited = order.map(() => {
      r.win.document.press('Tab');
      return r.asFocus();
    });
    expect(visited).toEqual([...order.slice(1), order[0]]);
    r.win.document.press('Tab', { shiftKey: true });
    expect(r.asFocus()).toBe(order.at(-1));
    r.win.document.press('Tab');
    expect(r.asFocus()).toBe(close);
    r.win.document.press('Enter');
    expect([r.props().drawerOpen, r.asFocus() === r.opener, r.chat.inert, r.root.inert]).toEqual([
      false,
      true,
      false,
      true,
    ]);
    r.win.runFrames(0);
    expect(r.asFocus()).toBe(r.opener);
  });

  it('holds Tab in the list when the focus has been lost to the page, and pulls it back to the first button', () => {
    const r = rig({ props: { room: 'narrow' } });
    r.opener.click();
    r.win.document.activeElement?.blur();
    r.win.document.press('Tab');
    expect(r.asFocus()).toBe(r.root.byClass('c-sessions-close')[0]);
  });

  it('leaves an Escape alone when nothing of the list is open, in a narrow room as in a wide one', () => {
    const wide = rig();
    wide.main('c2').focus();
    const inWide = wide.win.document.press('Escape');
    const narrow = rig({ props: { room: 'narrow' } });
    narrow.outside.focus();
    const inNarrow = narrow.win.document.press('Escape');
    expect([inWide.defaultPrevented, inNarrow.defaultPrevented, wide.asked, narrow.asked]).toEqual([
      false,
      false,
      [],
      [],
    ]);
  });

  it('does not pull the focus to the close button again when the list is updated while the drawer is open', () => {
    const r = rig({ props: { room: 'narrow', drawerOpen: true } });
    const input = startRename(r, 'c2');
    r.set({});
    r.set({ sessions: CHATS.map((chat) => (chat.id === 'c3' ? { ...chat, messages: 99 } : chat)) });
    expect(r.asFocus()).toBe(input);
  });

  it('keeps the Tab of the list in the wide room: it leaves the list as it always did', () => {
    const r = rig();
    r.sessionsBody().byClass('c-newchat')[0]?.focus();
    const inside = r.win.document.press('Tab');
    expect([inside.defaultPrevented, r.asFocus() === r.main('c1')]).toEqual([false, true]);
    r.more('c5').focus();
    const past = r.win.document.press('Tab');
    expect([past.defaultPrevented, r.root.contains(r.asFocus() ?? null)]).toEqual([false, false]);
    r.root.byClass('c-collapse-btn')[0]?.focus();
    const before = r.win.document.press('Tab', { shiftKey: true });
    expect([before.defaultPrevented, r.root.contains(r.asFocus() ?? null)]).toEqual([false, false]);
  });

  it('a press outside closes the drawer, and one inside does not', () => {
    const r = rig({ props: { room: 'narrow' } });
    r.opener.click();
    r.root.byClass('c-agentpick')[0]?.pointerClick();
    r.main('c1').focus();
    expect(r.props().drawerOpen).toBe(true);
    r.outside.pointerClick();
    expect([r.props().drawerOpen, r.asked.filter(([name]) => name === 'closeDrawer')]).toEqual([
      false,
      [['closeDrawer']],
    ]);
    expect([r.console.classList.contains('is-drawer-open'), r.chat.inert]).toEqual([false, false]);
  });

  it('closes when the focus goes outside the page, and does not pull it back', () => {
    const r = rig({ props: { room: 'narrow' } });
    r.opener.click();
    r.outside.focus();
    expect([r.props().drawerOpen, r.asFocus() === r.outside]).toEqual([false, true]);
  });

  it('is closed by the scrim, the close button and a pick of a chat, each with the focus back on the chats button', () => {
    const r = rig({ props: { room: 'narrow' } });
    const ways = [
      (): void => {
        r.console.byClass('c-drawer-backdrop')[0]?.pointerClick();
      },
      (): void => {
        r.root.byClass('c-sessions-close')[0]?.click();
      },
      (): void => {
        r.main('c3').click();
      },
    ];
    const seen = ways.map((way) => {
      r.opener.click();
      way();
      r.win.runFrames(0);
      return [r.props().drawerOpen, r.asFocus() === r.opener];
    });
    expect(seen).toEqual([
      [false, true],
      [false, true],
      [false, true],
    ]);
  });

  it("leaves a list that is closed in the narrow room out of the tab order and the tree, and gives the wide room's back", () => {
    const r = rig({ props: { room: 'narrow' } });
    expect([r.root.inert, focusables(asHtml(r.root)).length]).toEqual([true, 0]);
    expect(r.win.document.tabOrder().some((node) => r.root.contains(node))).toBe(false);
    r.set({ room: 'wide' });
    expect([r.root.inert, r.win.document.tabOrder().some((node) => r.root.contains(node))]).toEqual([false, true]);
  });

  it('ignores an Escape or a Tab that belongs to something else: a dialog over the page, and a key someone took', () => {
    const r = rig({ props: { room: 'narrow' } });
    const dialogButton = asFake(el(r.doc, 'button', 'dialog-ok', 'OK'));
    r.page.append(dialogButton);
    r.opener.click();
    dialogButton.focus();
    expect(r.props().drawerOpen).toBe(true);
    const escape = r.win.document.press('Escape');
    const tab = r.win.document.press('Tab');
    expect([
      escape.defaultPrevented,
      tab.defaultPrevented,
      r.asked.filter(([name]) => name === 'closeDrawer'),
      r.props().drawerOpen,
    ]).toEqual([false, false, [], true]);
    r.main('c1').focus();
    r.win.document.addEventListener(
      'keydown',
      (event) => {
        event.preventDefault();
      },
      true,
    );
    r.win.document.press('Escape');
    expect(r.asked.filter(([name]) => name === 'closeDrawer')).toEqual([]);
  });
});

describe('the document listeners at unmount', () => {
  const heard = (r: Rig): number[] => [
    r.win.document.listening('keydown'),
    r.win.document.listening('pointerdown'),
    r.win.document.listening('focusin'),
    r.win.listening('resize'),
  ];

  it('unmount removes the document listeners, with a menu open and with the drawer open too', () => {
    const r = rig({ props: { room: 'narrow' } });
    expect(heard(r)).toEqual([1, 0, 0, 0]);
    r.opener.click();
    r.more('c2').pointerClick();
    expect(heard(r)).toEqual([1, 2, 2, 1]);
    r.destroy();
    expect(heard(r)).toEqual([0, 0, 0, 0]);
    r.win.document.press('Escape');
    expect(r.asked).toEqual([]);
  });

  it('holds the keydown of the document once, whatever is open, and takes the others off with the menu', () => {
    const r = rig();
    r.more('c2').pointerClick();
    expect(heard(r)).toEqual([1, 1, 1, 1]);
    r.win.document.press('Escape');
    expect(heard(r)).toEqual([1, 0, 0, 0]);
    r.destroy();
    expect(heard(r)).toEqual([0, 0, 0, 0]);
  });

  it('takes the menu out of the console, and a menu left open with it', () => {
    const r = rig();
    r.more('c2').pointerClick();
    r.destroy();
    expect([r.console.byClass('c-ctxmenu'), r.console.byClass('c-drawer-backdrop')]).toEqual([[], []]);
  });
});
