// The Chat page's room, its row menu and its drawer, the parts of the list's side that are not the list (docs/plans/
// chat.md, Part 3, T15): the room's two classes from the width of the element and nothing else (a hidden page measures
// nothing and changes nothing), the menu's place, its element and its arrow keys, the drawer's marks on the console and
// its chats button, the focus it gives back to that button, and the document listeners it holds only while it is open
// and removes at unmount. Every window is a strictWindow() on the apps' fake DOM, and the focus cases run in Chromium's
// way and in WebKit's, where a pressed button takes no focus.

import { describe, expect, it } from 'vitest';

import {
  createChatsButton,
  createDrawer,
  LIST_ID,
  type DrawerParts,
  type DrawerProps,
} from '../../modules/app_chat/src/drawer.js';
import { createMenu, placeMenu, type MenuAction } from '../../modules/app_chat/src/menu.js';
import { drawerShown, ROOM_MID, ROOM_NARROW, roomOf, watchRoom, type Room } from '../../modules/app_chat/src/room.js';
import { el } from '../../modules/app_chat/src/dom.js';
import type { FakeEngine } from '../helpers/fake-dom.js';
import { asFake, asHtml, strictWindow, type AppElement, type AppWindow } from '../fixtures/apps/app-dom.js';

const ENGINES: readonly FakeEngine[] = ['chromium', 'webkit'];

/** A console in a page in a site, laid out at `width`, with the parts a drawer is made of. */
interface Page {
  readonly win: AppWindow;
  readonly doc: Document;
  readonly site: AppElement;
  readonly outside: AppElement;
  readonly page: AppElement;
  readonly console: AppElement;
  readonly panel: AppElement;
  readonly closeButton: AppElement;
  readonly inside: AppElement;
  readonly chat: AppElement;
  readonly opener: AppElement;
  readonly parts: DrawerParts;
}

function makePage(engine: FakeEngine = 'chromium', width = 800): Page {
  const win = strictWindow({ engine });
  const doc = win.document.asDocument();
  const outside = asFake(el(doc, 'button', 'site-link', 'Site menu'));
  const page = asFake(el(doc, 'div', 'asha-app'));
  const console = asFake(el(doc, 'div', 'c-console'));
  const panel = asFake(el(doc, 'aside', 'c-panel c-panel--sessions'));
  const closeButton = asFake(el(doc, 'button', 'c-sessions-close', 'Close'));
  const inside = asFake(el(doc, 'button', 'c-newchat', 'New chat'));
  const chat = asFake(el(doc, 'section', 'c-panel--chat'));
  const opener = asFake(createChatsButton(doc, () => undefined));
  const site = asFake(el(doc, 'div', 'site'));
  panel.append(closeButton, inside);
  chat.append(opener);
  console.append(panel, chat);
  page.append(console);
  site.append(outside, page);
  win.document.body.append(site);
  console.rect = { width, height: 600 };
  return {
    win,
    doc,
    site,
    outside,
    page,
    console,
    panel,
    closeButton,
    inside,
    chat,
    opener,
    parts: {
      page: asHtml(page),
      frame: asHtml(console),
      panel: asHtml(panel),
      chat: asHtml(chat),
      opener: asHtml(opener),
    },
  };
}

describe('roomOf', () => {
  it('is wide above 1200 pixels, mid from 1200 down to 961 and narrow from 960 down, as the mock cuts it', () => {
    expect([ROOM_MID, ROOM_NARROW]).toEqual([1200, 960]);
    expect([1201, 1200, 961, 960, 959, 390].map(roomOf)).toEqual(['wide', 'mid', 'mid', 'narrow', 'narrow', 'narrow']);
  });
});

describe('drawerShown', () => {
  it('is true only for a narrow room whose drawer the page has opened: the one rule the list and the drawer share', () => {
    const rooms: Room[] = ['wide', 'mid', 'narrow'];
    expect(rooms.flatMap((room) => [true, false].map((open) => [room, open, drawerShown(room, open)]))).toEqual([
      ['wide', true, false],
      ['wide', false, false],
      ['mid', true, false],
      ['mid', false, false],
      ['narrow', true, true],
      ['narrow', false, false],
    ]);
  });
});

describe('watchRoom', () => {
  it('refuses an element whose document has no window, and says so', () => {
    const { win, parts } = makePage('chromium', 1000);
    win.document.defaultView = null;
    expect(() => watchRoom(parts.frame, () => undefined)).toThrow(
      'watchRoom: the element belongs to a document with no window',
    );
  });

  it('marks its element at once from its own width, and says nothing of that first measure', () => {
    const { console, parts } = makePage('chromium', 1000);
    const heard: Room[] = [];
    const watch = watchRoom(parts.frame, (room) => heard.push(room));
    expect([watch.room(), console.className, heard]).toEqual(['mid', 'c-console is-room-mid', []]);
  });

  it('marks a wide room with neither class, and a narrow room with both, as the mock does', () => {
    const wide = makePage('chromium', 1300);
    watchRoom(wide.parts.frame, () => undefined);
    const narrow = makePage('chromium', 390);
    watchRoom(narrow.parts.frame, () => undefined);
    expect([wide.console.className, narrow.console.className]).toEqual([
      'c-console',
      'c-console is-room-mid is-room-narrow',
    ]);
  });

  it('follows the element when the observer reports a new width, and tells the page once for each change of room', () => {
    const { win, console, parts } = makePage('chromium', 1300);
    const heard: Room[] = [];
    const watch = watchRoom(parts.frame, (room) => heard.push(room));
    win.runResizeObservers();
    console.rect = { width: 1250, height: 600 };
    win.runResizeObservers();
    console.rect = { width: 900, height: 600 };
    win.runResizeObservers();
    console.rect = { width: 880, height: 600 };
    win.runResizeObservers();
    console.rect = { width: 1100, height: 600 };
    win.runResizeObservers();
    console.rect = { width: 1300, height: 600 };
    win.runResizeObservers();
    expect([heard, watch.room(), console.className]).toEqual([['narrow', 'mid', 'wide'], 'wide', 'c-console']);
  });

  it('reads the width of the element it is given, never the window: two consoles in one window have two rooms', () => {
    const a = makePage('chromium', 1300);
    const b = makePage('chromium', 500);
    const first = watchRoom(a.parts.frame, () => undefined);
    const second = watchRoom(b.parts.frame, () => undefined);
    expect([first.room(), second.room()]).toEqual(['wide', 'narrow']);
  });

  it('changes nothing while the page is not laid out, and measures it again when it is', () => {
    const { win, console, parts } = makePage('chromium', 700);
    const heard: Room[] = [];
    const watch = watchRoom(parts.frame, (room) => heard.push(room));
    console.rect = { width: 0, height: 0 };
    win.runResizeObservers();
    expect([watch.room(), console.className, heard]).toEqual(['narrow', 'c-console is-room-mid is-room-narrow', []]);
    console.rect = { width: 1400, height: 600 };
    win.runResizeObservers();
    expect([watch.room(), console.className, heard]).toEqual(['wide', 'c-console', ['wide']]);
  });

  it('says wide, with no class, for a console that has never been laid out', () => {
    const { console, parts } = makePage('chromium', 0);
    const watch = watchRoom(parts.frame, () => undefined);
    expect([watch.room(), console.className]).toEqual(['wide', 'c-console']);
  });

  it('stops at destroy: the observer is disconnected, the two classes are taken off, a later resize tells no one', () => {
    const { win, console, parts } = makePage('chromium', 700);
    const heard: Room[] = [];
    const watch = watchRoom(parts.frame, (room) => heard.push(room));
    expect(win.observers.size).toBe(1);
    watch.destroy();
    console.rect = { width: 1400, height: 600 };
    win.runResizeObservers();
    expect([win.observers.size, win.disconnected, console.className, heard]).toEqual([0, 1, 'c-console', []]);
  });
});

describe('placeMenu', () => {
  const host = { left: 100, top: 50, right: 1100, bottom: 650, width: 1000, height: 600 };
  const menu = { width: 160, height: 80 };
  const anchor = (right: number, bottom: number): Parameters<typeof placeMenu>[0] => ({
    left: right - 24,
    top: bottom - 24,
    right,
    bottom,
    width: 24,
    height: 24,
  });

  it("puts the menu under its button with the right edges level, four pixels down, in the console's own coordinates", () => {
    expect(placeMenu(anchor(400, 200), host, menu)).toEqual({ left: 400 - 100 - 160, top: 200 - 50 + 4 });
  });

  it('keeps it eight pixels inside the console on the left and at the top', () => {
    expect(placeMenu(anchor(120, 200), host, menu)).toEqual({ left: 8, top: 200 - 50 + 4 });
    expect(placeMenu(anchor(400, 20), host, menu)).toEqual({ left: 400 - 100 - 160, top: 8 });
    expect(placeMenu(anchor(110, -300), host, menu)).toEqual({ left: 8, top: 8 });
  });

  it('keeps it eight pixels inside the console on the right and at the bottom', () => {
    expect(placeMenu(anchor(1500, 640), host, menu)).toEqual({ left: 1000 - 160 - 8, top: 600 - 80 - 8 });
  });
});

describe('createMenu', () => {
  function menuIn(page: Page): { readonly picks: MenuAction[]; readonly menu: ReturnType<typeof createMenu> } {
    const picks: MenuAction[] = [];
    const menu = createMenu(page.parts.frame, (action) => picks.push(action));
    return { picks, menu };
  }

  it('is a hidden menu in the console, named for a screen reader, with Rename and Delete chat as its items', () => {
    const page = makePage();
    const { menu } = menuIn(page);
    const root = asFake(menu.element);
    expect([
      root.parentElement,
      root.className,
      root.getAttribute('role'),
      root.getAttribute('aria-label'),
      root.hidden,
    ]).toEqual([page.console, 'c-ctxmenu', 'menu', 'Chat actions', true]);
    expect(
      root.children.map((item) => [
        item.tagName,
        item.className,
        item.getAttribute('role'),
        item.getAttribute('type'),
        item.textContent,
      ]),
    ).toEqual([
      ['BUTTON', 'c-ctxmenu__item', 'menuitem', 'button', 'Rename'],
      ['BUTTON', 'c-ctxmenu__item c-ctxmenu__item--danger', 'menuitem', 'button', 'Delete chat'],
    ]);
    expect(menu.isOpen()).toBe(false);
  });

  it('opens under the button it is given and focuses its first item, and hides again', () => {
    const page = makePage();
    const { menu } = menuIn(page);
    const button = asFake(el(page.doc, 'button', 'c-session__more', 'more'));
    page.panel.append(button);
    button.rect = { left: 300, top: 200, width: 24, height: 24 };
    page.console.rect = { left: 0, top: 0, width: 800, height: 600 };
    asFake(menu.element).rect = { width: 160, height: 80 };
    menu.show(asHtml(button));
    const root = asFake(menu.element);
    expect([menu.isOpen(), root.hidden, root.style.left, root.style.top, page.win.document.activeElement]).toEqual([
      true,
      false,
      `${String(324 - 160)}px`,
      `${String(224 + 4)}px`,
      root.children[0],
    ]);
    menu.hide();
    expect([menu.isOpen(), root.hidden]).toEqual([false, true]);
  });

  it('opens on its last item when it is asked to, and is named as the button it hangs from is, renamed with it', () => {
    const page = makePage();
    const { menu } = menuIn(page);
    const button = asFake(el(page.doc, 'button', 'c-session__more', 'more'));
    button.setAttribute('aria-label', 'Actions for Quarterly tax dates');
    page.panel.append(button);
    expect(menu.element.getAttribute('aria-label')).toBe('Chat actions');
    menu.show(asHtml(button), 'last');
    const [, remove] = asFake(menu.element).children;
    expect(page.win.document.activeElement).toBe(remove);
    expect(menu.element.getAttribute('aria-label')).toBe('Actions for Quarterly tax dates');
    button.setAttribute('aria-label', 'Actions for Tax dates 2027');
    menu.place(asHtml(button));
    expect(menu.element.getAttribute('aria-label')).toBe('Actions for Tax dates 2027');
    menu.hide();
    const bare = asFake(el(page.doc, 'button', 'c-session__more', 'more'));
    page.panel.append(bare);
    menu.show(asHtml(bare));
    expect(page.win.document.activeElement).toBe(asFake(menu.element).children[0]);
    expect(menu.element.getAttribute('aria-label')).toBe('Chat actions');
  });

  it.each(ENGINES)('moves with the arrow keys, round the ends, and with Home and End (%s)', (engine) => {
    const page = makePage(engine);
    const { menu } = menuIn(page);
    page.doc.addEventListener('keydown', (event) => {
      menu.key(event);
    });
    const button = asFake(el(page.doc, 'button', 'c-session__more', 'more'));
    page.panel.append(button);
    menu.show(asHtml(button));
    const [rename, remove] = asFake(menu.element).children;
    const at = (): unknown => page.win.document.activeElement;
    const keys = ['ArrowDown', 'ArrowDown', 'ArrowUp', 'ArrowUp', 'End', 'Home'];
    const seen = keys.map((key) => {
      const event = page.win.document.press(key);
      return [key, at(), event.defaultPrevented];
    });
    expect(seen).toEqual([
      ['ArrowDown', remove, true],
      ['ArrowDown', rename, true],
      ['ArrowUp', remove, true],
      ['ArrowUp', rename, true],
      ['End', remove, true],
      ['Home', rename, true],
    ]);
  });

  it.each([{ ctrlKey: true }, { altKey: true }, { metaKey: true }])(
    'leaves an arrow key with a modifier held to the browser (%o)',
    (modifiers) => {
      const page = makePage();
      const { menu } = menuIn(page);
      page.doc.addEventListener('keydown', (event) => {
        menu.key(event);
      });
      const button = asFake(el(page.doc, 'button', 'c-session__more', 'more'));
      page.panel.append(button);
      menu.show(asHtml(button));
      const [rename] = asFake(menu.element).children;
      const event = page.win.document.press('ArrowDown', modifiers);
      expect([event.defaultPrevented, page.win.document.activeElement]).toEqual([false, rename]);
    },
  );

  it('starts at the first item for a Down key and at the last for an Up key when focus is on neither', () => {
    const page = makePage();
    const { menu } = menuIn(page);
    page.doc.addEventListener('keydown', (event) => {
      menu.key(event);
    });
    const button = asFake(el(page.doc, 'button', 'c-session__more', 'more'));
    page.panel.append(button);
    menu.show(asHtml(button));
    const [rename, remove] = asFake(menu.element).children;
    button.focus();
    page.win.document.press('ArrowUp');
    expect(page.win.document.activeElement).toBe(remove);
    button.focus();
    page.win.document.press('ArrowDown');
    expect(page.win.document.activeElement).toBe(rename);
  });

  it('keeps Tab inside, from the last item to the first and from the first back to the last', () => {
    const page = makePage();
    const { menu } = menuIn(page);
    page.doc.addEventListener('keydown', (event) => {
      menu.key(event);
    });
    const button = asFake(el(page.doc, 'button', 'c-session__more', 'more'));
    page.panel.append(button);
    menu.show(asHtml(button));
    const [rename, remove] = asFake(menu.element).children;
    page.win.document.press('Tab');
    expect(page.win.document.activeElement).toBe(remove);
    page.win.document.press('Tab');
    expect(page.win.document.activeElement).toBe(rename);
    page.win.document.press('Tab', { shiftKey: true });
    expect(page.win.document.activeElement).toBe(remove);
  });

  it('leaves every other key alone', () => {
    const page = makePage();
    const { menu } = menuIn(page);
    page.doc.addEventListener('keydown', (event) => {
      menu.key(event);
    });
    const button = asFake(el(page.doc, 'button', 'c-session__more', 'more'));
    page.panel.append(button);
    menu.show(asHtml(button));
    const first = page.win.document.activeElement;
    const kept = ['a', 'Escape', 'Enter', 'ArrowLeft', 'PageDown'].map(
      (key) => page.win.document.press(key).defaultPrevented,
    );
    expect([kept, page.win.document.activeElement === first]).toEqual([[false, false, false, false, false], true]);
  });

  it('reports a pick by name, whether it was a click or Enter, and picks nothing else', () => {
    const page = makePage();
    const { menu, picks } = menuIn(page);
    const button = asFake(el(page.doc, 'button', 'c-session__more', 'more'));
    page.panel.append(button);
    menu.show(asHtml(button));
    const [rename, remove] = asFake(menu.element).children;
    page.win.document.press('Enter');
    remove?.pointerClick();
    expect([picks, rename?.textContent]).toEqual([['rename', 'delete'], 'Rename']);
  });

  it('is taken out of the console at destroy', () => {
    const page = makePage();
    const { menu } = menuIn(page);
    menu.destroy();
    expect([asFake(menu.element).isConnected, page.console.children.includes(asFake(menu.element))]).toEqual([
      false,
      false,
    ]);
  });
});

describe('createChatsButton', () => {
  it("is one button with the mock's local glyph, named for a screen reader, that controls the list and says it is closed", () => {
    const win = strictWindow();
    const doc = win.document.asDocument();
    let pressed = 0;
    const button = asFake(
      createChatsButton(doc, () => {
        pressed += 1;
      }),
    );
    expect([
      button.tagName,
      button.className,
      button.getAttribute('type'),
      button.getAttribute('aria-label'),
      button.getAttribute('title'),
      button.getAttribute('aria-controls'),
      button.getAttribute('aria-expanded'),
      LIST_ID,
    ]).toEqual([
      'BUTTON',
      'c-iconbtn c-chats-btn',
      'button',
      'Open chat list',
      'Open chat list',
      LIST_ID,
      'false',
      'asha-chat-sessions',
    ]);
    const glyphs = button.children;
    expect([
      glyphs.length,
      glyphs[0]?.tagName,
      glyphs[0]?.getAttribute('width'),
      glyphs[0]?.children[0]?.getAttribute('d'),
    ]).toEqual([1, 'svg', '20', 'M4 6h16M4 12h16M4 18h10']);
    win.document.body.append(button);
    button.click();
    expect(pressed).toBe(1);
  });
});

describe('createDrawer', () => {
  /** A drawer that the page closes when asked, as the page does: it takes its listeners off, and says so once. */
  function drawerOn(
    page: Page,
    props: DrawerProps = { room: 'narrow', open: false },
  ): { readonly closed: number[]; readonly drawer: ReturnType<typeof createDrawer> } {
    const closed: number[] = [];
    const drawer = createDrawer(page.parts, props, () => {
      closed.push(closed.length + 1);
      drawer.update({ room: 'narrow', open: false });
    });
    return { closed, drawer };
  }

  it('marks the console, the conversation and the chats button when it opens in the narrow room, and clears them when it closes', () => {
    const page = makePage();
    const { drawer } = drawerOn(page);
    const marks = (): unknown[] => [
      page.console.classList.contains('is-drawer-open'),
      page.chat.inert,
      page.opener.getAttribute('aria-expanded'),
    ];
    expect(marks()).toEqual([false, false, 'false']);
    drawer.update({ room: 'narrow', open: true });
    expect(marks()).toEqual([true, true, 'true']);
    drawer.update({ room: 'narrow', open: false });
    expect(marks()).toEqual([false, false, 'false']);
  });

  it('is never open in a mid or wide room, whatever the page asks', () => {
    const page = makePage();
    const { drawer, closed } = drawerOn(page, { room: 'wide', open: true });
    expect([
      page.console.classList.contains('is-drawer-open'),
      page.chat.inert,
      page.opener.getAttribute('aria-expanded'),
    ]).toEqual([false, false, 'false']);
    drawer.update({ room: 'mid', open: true });
    expect([
      page.console.classList.contains('is-drawer-open'),
      page.win.document.listening('pointerdown'),
      closed,
    ]).toEqual([false, 0, []]);
  });

  it('puts a backdrop button in the console, named and out of the tab order, that asks to close', () => {
    const page = makePage();
    const { closed } = drawerOn(page, { room: 'narrow', open: true });
    const backdrop = page.console.byClass('c-drawer-backdrop')[0];
    expect([
      backdrop?.tagName,
      backdrop?.getAttribute('type'),
      backdrop?.getAttribute('aria-label'),
      backdrop?.getAttribute('tabindex'),
      backdrop === undefined ? 'no backdrop' : page.win.document.tabOrder().includes(backdrop),
    ]).toEqual(['BUTTON', 'button', 'Close chat list', '-1', false]);
    backdrop?.click();
    expect(closed).toEqual([1]);
  });

  it.each(ENGINES)(
    'gives the focus back to the chats button when it closes in the narrow room, whether or not a pressed button took it (%s)',
    (engine) => {
      const page = makePage(engine);
      const { drawer } = drawerOn(page);
      drawer.update({ room: 'narrow', open: true });
      page.inside.focus();
      expect(page.win.document.activeElement).toBe(page.inside);
      drawer.update({ room: 'narrow', open: false });
      expect(page.win.document.activeElement).toBe(page.opener);
      page.win.runFrames(0);
      expect(page.win.document.activeElement).toBe(page.opener);
    },
  );

  it('gives it back when the focus had been lost to the page, and when it was in the conversation behind the drawer', () => {
    const page = makePage();
    const { drawer } = drawerOn(page);
    drawer.update({ room: 'narrow', open: true });
    page.win.document.activeElement?.blur();
    drawer.update({ room: 'narrow', open: false });
    expect(page.win.document.activeElement).toBe(page.opener);
  });

  it('leaves the focus where it is when the focus is outside the page, as it is after a press on the site', () => {
    const page = makePage();
    const { drawer } = drawerOn(page);
    drawer.update({ room: 'narrow', open: true });
    page.outside.focus();
    drawer.update({ room: 'narrow', open: false });
    expect(page.win.document.activeElement).toBe(page.outside);
  });

  it('leaves the focus alone when the room widens under an open drawer: the list is docked and keeps what it had', () => {
    const page = makePage();
    const { drawer } = drawerOn(page);
    drawer.update({ room: 'narrow', open: true });
    page.inside.focus();
    drawer.update({ room: 'mid', open: true });
    expect([
      page.win.document.activeElement,
      page.console.classList.contains('is-drawer-open'),
      page.chat.inert,
    ]).toEqual([page.inside, false, false]);
  });

  it.each(ENGINES)(
    'asks to close for a press outside the page, and leaves the focus where the press put it (%s)',
    (engine) => {
      const page = makePage(engine);
      const { closed } = drawerOn(page, { room: 'narrow', open: true });
      page.inside.pointerClick();
      page.chat.append(asFake(el(page.doc, 'p')));
      expect(closed).toEqual([]);
      page.outside.pointerClick();
      expect([closed, page.console.classList.contains('is-drawer-open')]).toEqual([[1], false]);
      // WebKit's pressed button takes no focus, and a press on what takes none leaves the page with no focus at all.
      expect(page.win.document.activeElement).toBe(engine === 'webkit' ? page.win.document.body : page.outside);
    },
  );

  it('asks to close when the focus goes outside the page, and leaves it there; focus inside the page asks nothing', () => {
    const page = makePage();
    const { closed } = drawerOn(page, { room: 'narrow', open: true });
    page.inside.focus();
    page.closeButton.focus();
    page.opener.focus();
    expect(closed).toEqual([]);
    page.outside.focus();
    expect([closed, page.win.document.activeElement]).toEqual([[1], page.outside]);
  });

  it('listens to the document only while it is open, and a drawer that is closed never closes anything', () => {
    const page = makePage();
    const { drawer, closed } = drawerOn(page);
    const heard = (): number[] => [page.win.document.listening('pointerdown'), page.win.document.listening('focusin')];
    expect(heard()).toEqual([0, 0]);
    page.outside.pointerClick();
    expect(closed).toEqual([]);
    drawer.update({ room: 'narrow', open: true });
    expect(heard()).toEqual([1, 1]);
    drawer.update({ room: 'narrow', open: false });
    expect(heard()).toEqual([0, 0]);
  });

  it('removes its listeners, its backdrop and every mark at destroy, also while it is open', () => {
    const page = makePage();
    const { drawer, closed } = drawerOn(page, { room: 'narrow', open: true });
    drawer.destroy();
    page.outside.pointerClick();
    expect([
      page.win.document.listening('pointerdown'),
      page.win.document.listening('focusin'),
      page.console.byClass('c-drawer-backdrop').length,
      page.console.classList.contains('is-drawer-open'),
      page.chat.inert,
      page.opener.getAttribute('aria-expanded'),
      closed,
    ]).toEqual([0, 0, 0, false, false, 'false', []]);
  });
});
