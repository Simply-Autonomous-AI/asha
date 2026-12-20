// The Chat page's list of chats (docs/plans/chat.md, Part 3, T15; chat-v1.html `rowHtml` and `renderList`, with the head,
// the agent card and the row menu around them): New chat, the groups Today and Earlier, a row of two buttons whose meta
// is the time and the count or "Writing…", "No chats yet." when the chats were read and there are none, the locked and
// starting forms with "Show my chats", the collapse button and, in the narrow room where the list is a drawer, the close
// button.
//
// `createList(root, props, on)` fills `root`, an element the page puts in the console's body (`aside.c-panel--sessions`
// of the mock): it gives it the classes, the id and the name the mock gives the list, and everything it adds beside it
// (the menu, in the console) it takes away at `destroy`. The list is a view of its props: whether it is collapsed, which
// room it is in, whether its drawer is open and whether the team is running are the page's to say (T19), and each of
// them is asked for through `on` (`collapse`, `closeDrawer`, `showChats`), never kept here.
//
// A row is made once for a chat and kept while the chat is in the list, so that what the person is doing in it (the focus
// on its button, a name being typed) is not lost when a title, a count or the order changes.
//
// Every action works by the keyboard alone, and the focus goes where a person expects it: a menu that closes gives it back
// to the button of its row, a rename that ends gives it to that button, a chat that is deleted or a form that changes
// under the focus gives it to the next chat (or New chat), and in the narrow room, where the list is a drawer, it goes to
// the close button when the drawer opens, with Tab kept inside, and Escape closing the menu, then a rename, then the
// drawer. The keys and presses outside the list's own elements are read on the document (the menu is in the console, and a
// key can start on the body once the focused button has gone), and every listener on the document or the window is
// taken off at `destroy`; the menu's own (a press or the focus elsewhere, a resize) are on only while it is open.

import { button, el, iconButton, show, trapTab } from './dom.js';
import { LIST_ID } from './drawer.js';
import { icon } from './icons.js';
import { createMenu, type MenuAction } from './menu.js';
import { drawerShown } from './room.js';
import type { ListOn, ListProps, Session, View } from './shapes.js';

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
const DAY = 24 * HOUR;
const WEEK = 7 * DAY;
/**
 * The most characters of a chat's title, as the image counts them: code points, not the units of a string (`MAX_TITLE_CHARS`
 * of images/chat/src/types.ts), so sixty emoji are a legal title. The image trims a title it is given and cuts it to this.
 */
const MAX_TITLE_CHARS = 60;
/** The `keyCode` of a key an input method took. */
const IME_KEY = 229;

/** A key event as the old DOM has it: `keyCode` is marked deprecated in the typings, and still the only word of it below. */
interface LegacyKeyEvent {
  readonly keyCode: number;
}

/**
 * Whether the key the event reports was the input method's: it is in a composition (`isComposing`), or, in WebKit, the
 * composition has just ended by that very key (`compositionend` comes first, then a `keydown` with `isComposing` false
 * and the `keyCode` 229). Enter or Escape of that kind confirms or cancels the composition and nothing else.
 */
const takenByInputMethod = (event: KeyboardEvent): boolean =>
  event.isComposing || (event as unknown as LegacyKeyEvent).keyCode === IME_KEY;
/** The size the mock draws the agent card's glyph at. */
const CARD_ICON = 20;

/**
 * How long ago a chat was used, in the mock's words: "now" for the first minute, then minutes, hours and days, and from a
 * week the date as a United States reader writes it (the mock's `11/28/2026`).
 * Accepts `2026-12-16T14:58:00.000Z` at 15:00 as "2m ago"; a time ahead of the clock is "now".
 */
function whenText(usedAt: string, now: number): string {
  const ago = now - Date.parse(usedAt);
  if (ago < MINUTE) return 'now';
  if (ago < HOUR) return `${String(Math.floor(ago / MINUTE))}m ago`;
  if (ago < DAY) return `${String(Math.floor(ago / HOUR))}h ago`;
  if (ago < WEEK) return `${String(Math.floor(ago / DAY))}d ago`;
  return new Date(usedAt).toLocaleDateString('en-US');
}

/** `text` cut to the most characters a title may have, never inside a surrogate pair. */
const cutTitle = (text: string): string => {
  const characters = Array.from(text);
  return characters.length <= MAX_TITLE_CHARS ? text : characters.slice(0, MAX_TITLE_CHARS).join('');
};

const countText = (messages: number): string => `${String(messages)} ${messages === 1 ? 'message' : 'messages'}`;

/**
 * The messages a row says a chat has: the finished ones. The store counts every row of the chat, the reply being written as
 * one (its state is `answering`, and a chat has one at a time), which is no message yet; it is counted when it is finished.
 */
const finishedCount = (session: Session): number =>
  session.answering ? Math.max(0, session.messages - 1) : session.messages;

/** A chat's row, made once and painted from each new `Session`. */
interface RowView {
  readonly row: HTMLElement;
  readonly main: HTMLButtonElement;
  readonly title: HTMLElement;
  readonly meta: HTMLElement;
  readonly more: HTMLButtonElement;
  /** What the meta shows, so that it is drawn again only when it changes. */
  metaKey: string;
}

/**
 * Makes `parent` hold `wanted` and nothing else, in that order, moving only what is out of place: a node that is already
 * where it belongs is left alone, so the focus on it is kept (a browser takes focus from a node that is moved). The
 * children are read once; `current` follows them as nodes are moved, so a redraw of a long list costs one pass over it.
 */
function syncChildren(parent: HTMLElement, wanted: readonly Node[]): void {
  const keep = new Set<Node>(wanted);
  const children = Array.from(parent.childNodes);
  children.forEach((child) => {
    if (!keep.has(child)) parent.removeChild(child);
  });
  const current = children.filter((child) => keep.has(child));
  wanted.forEach((node, at) => {
    const there: Node | undefined = current[at];
    if (there === node) return;
    parent.insertBefore(node, there ?? null);
    const was = current.indexOf(node as ChildNode);
    if (was >= 0) current.splice(was, 1);
    current.splice(at, 0, node as ChildNode);
  });
}

/** Where the focus was in the list before it changed, so that it can be put back, or given to the next best place. */
type Place =
  | {
      readonly kind: 'row';
      readonly id: string;
      readonly part: 'main' | 'more';
      readonly after: readonly string[];
      readonly before: readonly string[];
    }
  | { readonly kind: 'new' }
  | { readonly kind: 'form' }
  | { readonly kind: 'head' };

/** A name being typed in a row. */
interface Rename {
  readonly id: string;
  readonly editor: HTMLElement;
  readonly input: HTMLInputElement;
  /** A save has been asked for and not answered. */
  saving: boolean;
  /** The sentence that says what is wrong, while one is shown. */
  note: HTMLElement | undefined;
}

/** What is wrong with a name that cannot be saved, in words. */
const NO_NAME = 'Type a name for the chat.';
const NOT_SAVED = 'The name could not be saved. Try again.';

/** Whether a focus may rest on `node`: it is in the page, not disabled, and in nothing hidden or inert. */
const usable = (node: Element): boolean =>
  node.isConnected && !node.matches(':disabled') && node.closest('[hidden], [inert]') === null;

export function createList(root: HTMLElement, initial: ListProps, on: ListOn): View<ListProps> {
  const doc = root.ownerDocument;
  const win = doc.defaultView;
  if (win === null) throw new Error('createList: the list belongs to a document with no window');
  const consoleElement = root.closest<HTMLElement>('.c-console');
  if (consoleElement === null) throw new Error('createList: the list is not in a .c-console');
  const bodyElement = root.closest<HTMLElement>('.c-body');
  if (bodyElement === null) throw new Error('createList: the list is not in a .c-body');

  let props = initial;
  const rows = new Map<string, RowView>();
  /** The titles a rename has saved, shown until the page's next update, which is the truth. */
  const saved = new Map<string, string>();
  /** The chat whose menu is open. */
  let menuFor: string | null = null;
  let renaming: Rename | null = null;

  const drawerIsShown = (): boolean => drawerShown(props.room, props.drawerOpen);

  // The head: the tick, the label, and the two buttons of which a room shows one.
  const collapseButton = iconButton(
    doc,
    'chevron-left',
    'Collapse chat list',
    () => {
      on.collapse(!props.collapsed);
    },
    'c-collapse-btn',
  );
  const closeButton = iconButton(
    doc,
    'close',
    'Close chat list',
    () => {
      on.closeDrawer();
    },
    'c-collapse-btn c-sessions-close',
  );
  const head = el(doc, 'div', 'c-panel__head');
  head.setAttribute('role', 'heading');
  head.setAttribute('aria-level', '2');
  const tick = el(doc, 'span', 'tick', '▸');
  tick.setAttribute('aria-hidden', 'true');
  head.append(tick, el(doc, 'span', 'c-panel__head-label', 'Chats'), collapseButton, closeButton);

  // The body: New chat, then what the props say.
  const sessionsBody = el(doc, 'div', 'c-sessions');
  const newChat = button(doc, 'c-newchat', '＋ New chat', () => {
    on.newChat();
    if (props.room === 'narrow') on.closeDrawer();
  });
  newChat.setAttribute('aria-label', 'New chat');
  const todayHeading = el(doc, 'h3', 'c-sessions__group', 'Today');
  const earlierHeading = el(doc, 'h3', 'c-sessions__group', 'Earlier');
  /** What a list with no chat says, in the quiet words the list's other notes are in (R230). */
  const emptyNote = el(doc, 'p', 'c-sessions__note', 'No chats yet.');
  const lockedBlock = el(doc, 'div', 'c-sessions__locked');
  lockedBlock.setAttribute('tabindex', '-1');
  let lockedForm: ListProps['locked'];

  // The agent card.
  const card = el(doc, 'div', 'c-agentpick');
  const cardImage = el(doc, 'div', 'c-agentpick__img');
  cardImage.setAttribute('aria-hidden', 'true');
  cardImage.append(icon(doc, 'chat', CARD_ICON));
  const cardWords = el(doc, 'div');
  cardWords.append(el(doc, 'div', 'c-agentpick__name', 'Chat'), el(doc, 'div', 'c-agentpick__role', 'Local assistant'));
  card.append(cardImage, cardWords);

  root.classList.add('c-panel', 'c-panel--sessions');
  root.setAttribute('id', LIST_ID);
  root.setAttribute('aria-label', 'Your chats');
  root.append(head, sessionsBody, card);

  const separator = (): HTMLElement => {
    const dot = el(doc, 'span', '', '·');
    dot.setAttribute('aria-hidden', 'true');
    return dot;
  };

  // ---- the menu

  const rowOf = (target: EventTarget | null): string | undefined =>
    [...rows].find(([, view]) => view.row.contains(target as Node | null))?.[0];

  /** The menu's own listeners, which are on only while it is open. */
  const awayFromMenu = (event: Event): void => {
    const target = event.target as Node | null;
    const anchor = menuFor === null ? undefined : rows.get(menuFor)?.more;
    if (target !== null && (menu.element.contains(target) || anchor?.contains(target) === true)) return;
    closeMenu(false);
  };
  const placeMenu = (): void => {
    const anchor = menuFor === null ? undefined : rows.get(menuFor)?.more;
    if (anchor !== undefined) menu.place(anchor);
  };
  let menuListening = false;
  const listenForMenu = (listening: boolean): void => {
    if (listening === menuListening) return;
    menuListening = listening;
    const change = listening ? 'addEventListener' : 'removeEventListener';
    doc[change]('pointerdown', awayFromMenu);
    doc[change]('focusin', awayFromMenu);
    win[change]('resize', placeMenu);
  };

  const menu = createMenu(consoleElement, (action: MenuAction) => {
    pick(action);
  });

  /** Closes the menu; `restore` puts the focus on the button of its row, where a person who closed it expects it. */
  function closeMenu(restore: boolean): void {
    if (menuFor === null) return;
    const view = rows.get(menuFor);
    menuFor = null;
    listenForMenu(false);
    view?.more.setAttribute('aria-expanded', 'false');
    if (restore) view?.more.focus();
    menu.hide();
  }

  function openMenu(id: string, at: 'first' | 'last' = 'first'): void {
    const view = rows.get(id);
    if (view === undefined) return;
    if (menuFor !== null && menuFor !== id) closeMenu(false);
    menuFor = id;
    view.more.setAttribute('aria-expanded', 'true');
    listenForMenu(true);
    menu.show(view.more, at);
  }

  /** What a pick does: the menu closes with the focus on the row's button; a rename goes on from there, a delete is the page's to ask about. */
  function pick(action: MenuAction): void {
    const id = menuFor;
    if (id === null) return;
    closeMenu(true);
    if (action === 'rename') startRename(id);
    else on.remove(id);
  }

  // ---- the rename

  const paintTitle = (id: string): void => {
    const view = rows.get(id);
    const session = props.sessions.find((candidate) => candidate.id === id);
    if (view !== undefined && session !== undefined) paintRow(view, session, Date.now());
  };

  /** Ends the rename: the row has its two buttons again; `restore` puts the focus on its menu button. */
  function endRename(restore: boolean): void {
    const current = renaming;
    if (current === null) return;
    renaming = null;
    const view = rows.get(current.id);
    if (view === undefined) return;
    view.row.replaceChildren(view.main, view.more);
    paintTitle(current.id);
    if (restore) view.more.focus();
  }

  const complain = (current: Rename, words: string): void => {
    const note = current.note ?? el(doc, 'p', 'c-sessions__note');
    note.setAttribute('role', 'alert');
    note.textContent = words;
    current.note = note;
    current.editor.append(note);
    current.input.setAttribute('aria-invalid', 'true');
    current.input.focus();
  };

  const settleRename = (current: Rename, saved_: boolean, title: string): void => {
    if (renaming !== current) return;
    current.saving = false;
    current.editor.removeAttribute('aria-busy');
    if (!saved_) {
      complain(current, NOT_SAVED);
      return;
    }
    saved.set(current.id, title);
    endRename(true);
  };

  const saveRename = (): void => {
    const current = renaming;
    if (current === null || current.saving) return;
    current.note?.remove();
    current.note = undefined;
    current.input.removeAttribute('aria-invalid');
    const title = cutTitle(current.input.value.trim()).trim();
    if (title === '') {
      complain(current, NO_NAME);
      return;
    }
    if (title === rows.get(current.id)?.title.textContent) {
      endRename(true);
      return;
    }
    current.saving = true;
    current.editor.setAttribute('aria-busy', 'true');
    on.rename(current.id, title).then(
      (ok) => {
        settleRename(current, ok, title);
      },
      () => {
        settleRename(current, false, title);
      },
    );
  };

  function startRename(id: string): void {
    const view = rows.get(id);
    if (view === undefined) return;
    endRename(false);
    const input = el(doc, 'input', 'c-rename__input');
    input.setAttribute('aria-label', 'Chat name');
    input.setAttribute('dir', 'auto');
    input.setAttribute('autocomplete', 'off');
    input.setAttribute('spellcheck', 'false');
    input.value = view.title.textContent;
    // The limit is the image's, in characters and not in the units of a string, so `maxlength` cannot say it: what is typed
    // past it is cut, with the caret kept, never inside a surrogate pair and never in the middle of a composition (the
    // input method's text is cut when the composition ends).
    const cutField = (): void => {
      const cut = cutTitle(input.value);
      if (cut === input.value) return;
      const caret = Math.min(input.selectionStart ?? cut.length, cut.length);
      input.value = cut;
      input.setSelectionRange(caret, caret);
    };
    input.addEventListener('input', (event) => {
      if (!event.isComposing) cutField();
    });
    input.addEventListener('compositionend', cutField);
    input.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' || takenByInputMethod(event)) return;
      event.preventDefault();
      saveRename();
    });
    const actions = el(doc, 'div', 'c-rename__actions');
    actions.append(
      button(doc, 'c-btn c-btn--primary c-btn--small', 'Save', saveRename),
      button(doc, 'c-btn c-btn--small', 'Cancel', () => {
        if (renaming?.saving === false) endRename(true);
      }),
    );
    const editor = el(doc, 'div', 'c-rename');
    editor.append(input, actions);
    renaming = { id, editor, input, saving: false, note: undefined };
    view.row.replaceChildren(editor);
    input.focus();
    input.select();
  }

  // ---- the rows

  /** A chat's row, with the buttons that act on its chat. */
  const makeRow = (id: string): RowView => {
    const row = el(doc, 'div', 'c-session');
    row.setAttribute('data-id', id);
    const title = el(doc, 'span', 'c-session__title');
    // A title is the person's words in any script: its direction is its own, so that a long one is cut at its end.
    title.setAttribute('dir', 'auto');
    const meta = el(doc, 'span', 'c-session__meta');
    const top = el(doc, 'span', 'c-session__top');
    top.append(title);
    const main = button(doc, 'c-session__main', '', () => {
      on.open(id);
      if (props.room === 'narrow') on.closeDrawer();
    });
    main.append(top, meta);
    const more = iconButton(
      doc,
      'more',
      'Actions',
      () => {
        if (menuFor === id) closeMenu(true);
        else openMenu(id);
      },
      'c-session__more',
    );
    more.setAttribute('aria-haspopup', 'menu');
    more.setAttribute('aria-expanded', 'false');
    more.addEventListener('keydown', (event) => {
      if ((event.key !== 'ArrowDown' && event.key !== 'ArrowUp') || event.ctrlKey || event.altKey || event.metaKey)
        return;
      event.preventDefault();
      openMenu(id, event.key === 'ArrowUp' ? 'last' : 'first');
    });
    row.append(main, more);
    return { row, main, title, meta, more, metaKey: '' };
  };

  const paintMeta = (view: RowView, session: Session, now: number): void => {
    const when = session.answering ? 'writing' : whenText(session.usedAt, now);
    const key = `${when}|${String(session.messages)}`;
    if (key === view.metaKey) return;
    view.metaKey = key;
    const count = el(doc, 'span', '', countText(finishedCount(session)));
    if (session.answering) {
      const status = el(doc, 'span', 'c-session__status');
      const dot = el(doc, 'span', 'c-dot c-dot--run');
      dot.setAttribute('aria-hidden', 'true');
      status.append(dot, 'Writing…');
      view.meta.replaceChildren(status, separator(), count);
    } else {
      view.meta.replaceChildren(el(doc, 'span', '', when), separator(), count);
    }
  };

  function paintRow(view: RowView, session: Session, now: number): void {
    const open = props.openId === session.id;
    const title = saved.get(session.id) ?? session.title;
    view.row.classList.toggle('is-active', open);
    if (open) view.main.setAttribute('aria-current', 'true');
    else view.main.removeAttribute('aria-current');
    if (view.title.textContent !== title) view.title.textContent = title;
    const label = `Actions for ${title}`;
    if (view.more.getAttribute('aria-label') !== label) {
      view.more.setAttribute('aria-label', label);
      view.more.setAttribute('title', label);
    }
    paintMeta(view, session, now);
  }

  /** What the list says when the team is not running, or is starting. */
  const paintLocked = (form: NonNullable<ListProps['locked']>): void => {
    if (form === lockedForm) return;
    lockedForm = form;
    const note = (text: string): HTMLElement => el(doc, 'p', 'c-sessions__note', text);
    const starting = form === 'starting';
    const retry = button(doc, 'c-sessions__retry', starting ? 'Starting…' : 'Show my chats', () => {
      on.showChats();
    });
    if (starting) retry.disabled = true;
    lockedBlock.replaceChildren(
      note(
        starting
          ? 'Chat is starting. Your chats appear here when it is ready.'
          : 'Your chats are saved inside Chat, which is not running.',
      ),
      retry,
      ...(starting ? [] : [note('Showing them starts Chat. The first start can take a few minutes.')]),
    );
  };

  /** Used on this local day, or after the clock (a server's clock ahead of the page's: shown as "now", so under Today). */
  const isToday = (usedAt: string, now: number): boolean => {
    const used = Date.parse(usedAt);
    return used > now || new Date(used).toDateString() === new Date(now).toDateString();
  };

  const paintBody = (): void => {
    const wanted: Node[] = [newChat];
    const present = new Set<string>();
    if (props.locked === undefined) {
      lockedForm = undefined;
      const now = Date.now();
      const today: HTMLElement[] = [];
      const earlier: HTMLElement[] = [];
      props.sessions.forEach((session) => {
        // A server never sends two chats of one id; the first is the one shown.
        if (present.has(session.id)) return;
        present.add(session.id);
        const view = rows.get(session.id) ?? makeRow(session.id);
        rows.set(session.id, view);
        paintRow(view, session, now);
        (isToday(session.usedAt, now) ? today : earlier).push(view.row);
      });
      if (today.length > 0) wanted.push(todayHeading, ...today);
      if (earlier.length > 0) wanted.push(earlierHeading, ...earlier);
      if (present.size === 0 && props.reading !== true) wanted.push(emptyNote);
    } else {
      paintLocked(props.locked);
      wanted.push(lockedBlock);
    }
    rows.forEach((view, id) => {
      if (present.has(id)) return;
      view.row.remove();
      rows.delete(id);
    });
    syncChildren(sessionsBody, wanted);
  };

  const paintHead = (): void => {
    const narrow = props.room === 'narrow';
    show(collapseButton, !narrow);
    show(closeButton, narrow);
    const collapsed = props.collapsed;
    collapseButton.setAttribute('aria-label', collapsed ? 'Expand chat list' : 'Collapse chat list');
    collapseButton.setAttribute('title', collapsed ? 'Expand panel' : 'Collapse panel');
    collapseButton.setAttribute('aria-expanded', String(!collapsed));
    // The stylesheet hides a collapsed list; in the narrow room the list is a drawer and collapsing means nothing.
    bodyElement.classList.toggle('is-collapsed', collapsed && !narrow);
    root.inert = narrow && !props.drawerOpen;
  };

  // ---- the focus

  /** The ids of the chats shown, in order. */
  const shownIds = (): string[] =>
    Array.from(sessionsBody.children).flatMap((child) =>
      child.classList.contains('c-session') ? [child.getAttribute('data-id') ?? ''] : [],
    );

  const rowPlace = (id: string, part: 'main' | 'more'): Place => {
    const ids = shownIds();
    const at = ids.indexOf(id);
    return { kind: 'row', id, part, after: ids.slice(at + 1), before: ids.slice(0, Math.max(at, 0)).reverse() };
  };

  /** Where the focus is in the list or its menu, now, or nowhere: a focus that is elsewhere is not the list's to move. */
  const placeOfFocus = (): Place | null => {
    const active = doc.activeElement;
    if (active === null) return null;
    if (menu.element.contains(active)) return menuFor === null ? null : rowPlace(menuFor, 'more');
    if (!root.contains(active)) return null;
    if (active === newChat) return { kind: 'new' };
    if (lockedBlock.contains(active)) return { kind: 'form' };
    if (active === collapseButton || active === closeButton) return { kind: 'head' };
    const id = rowOf(active);
    if (id === undefined) return null;
    return rowPlace(id, rows.get(id)?.main.contains(active) === true ? 'main' : 'more');
  };

  /** Where the focus goes from `place`, which has changed under it: the same button if it is there, else the next chat, else the one before, else New chat. */
  const heirOf = (place: Place): HTMLElement => {
    if (props.collapsed && props.room !== 'narrow') return collapseButton;
    if (place.kind === 'new') return newChat;
    // The close button is the drawer's, which `apply` focuses when the drawer opens; a room that hides it leaves the collapse button.
    if (place.kind === 'head') return collapseButton;
    if (place.kind === 'form') return props.locked === undefined ? newChat : lockedBlock;
    const own = rows.get(place.id);
    if (own !== undefined) return place.part === 'main' ? own.main : own.more;
    const neighbour = [...place.after, ...place.before].find((id) => rows.has(id));
    const next = neighbour === undefined ? undefined : rows.get(neighbour)?.main;
    if (next !== undefined) return next;
    return props.locked === undefined ? newChat : lockedBlock;
  };

  const restoreFocus = (place: Place | null, focused: Element | null): void => {
    if (place === null) return;
    // A collapsed list is hidden by the stylesheet, which the focus is taken from only a frame later: move it at once.
    if (props.collapsed && props.room !== 'narrow' && place.kind !== 'head') {
      collapseButton.focus();
      return;
    }
    const active = doc.activeElement;
    if (active !== null && menu.isOpen() && menu.element.contains(active)) return;
    if (active !== null && root.contains(active) && usable(active)) return;
    // A browser takes the focus from a node it moves (a row put in another place): what had it, when it is still in the
    // list and can take it, gets it back, a rename's field and its buttons included, before any other heir is looked for.
    if (focused !== null && root.contains(focused) && usable(focused)) {
      (focused as HTMLElement).focus();
      return;
    }
    heirOf(place).focus();
  };

  /** What an update does to the menu and the rename: they end if what they hang from is gone or hidden, and follow it if not. */
  const settleOverlays = (before: ListProps): void => {
    const hidden = (props.collapsed && props.room !== 'narrow') || props.locked !== undefined;
    if (menuFor !== null) {
      if (!rows.has(menuFor) || hidden || before.room !== props.room) closeMenu(false);
      else placeMenu();
    }
    if (renaming !== null && (!rows.has(renaming.id) || hidden)) endRename(false);
  };

  const apply = (next: ListProps): void => {
    const before = props;
    const place = placeOfFocus();
    const focused = doc.activeElement;
    const wasShown = drawerIsShown();
    props = next;
    saved.clear();
    paintHead();
    paintBody();
    settleOverlays(before);
    restoreFocus(place, focused);
    // The drawer that has just opened gets the focus on its close button, at once. The stylesheet keeps a closed drawer
    // `visibility: hidden` until the drawer's own mark is on the console, and a hidden element takes no focus: so the page must
    // update the drawer before the list (the wiring contract). The list does not wait for the mark and does not retry a task
    // later: a focus given late would take the focus from wherever the page had put it since.
    if (drawerIsShown() && !wasShown) closeButton.focus();
    // The drawer is the narrow room's. A page that still says it is open when the room widens would open it again, with
    // the focus taken, at the next narrowing: the list says so while it is settled, as the mock closes it at the same change.
    if (before.room === 'narrow' && next.room !== 'narrow' && next.drawerOpen) on.closeDrawer();
  };

  // ---- the keys of the document

  /** Whether a key that starts at `target` is the list's: in the list or its menu, or on the page with no focus. */
  const isOurs = (target: EventTarget | null): boolean => {
    const node = target as Node | null;
    return (
      node !== null &&
      (root.contains(node) || menu.element.contains(node) || node === doc.body || node === doc.documentElement)
    );
  };

  /** Escape closes what is open, innermost first: the menu, then a rename, then the drawer; true if it closed any. */
  const escape = (): boolean => {
    if (menuFor !== null) {
      closeMenu(true);
      return true;
    }
    if (renaming !== null) {
      if (!renaming.saving) endRename(true);
      return true;
    }
    if (drawerIsShown()) {
      on.closeDrawer();
      return true;
    }
    return false;
  };

  const onKeydown = (event: KeyboardEvent): void => {
    if (event.defaultPrevented || !isOurs(event.target)) return;
    if (event.key === 'Escape') {
      if (takenByInputMethod(event)) return;
      if (escape()) event.preventDefault();
      return;
    }
    if (menuFor !== null) menu.key(event);
    else if (drawerIsShown()) trapTab(event, root);
  };

  const onContextMenu = (event: MouseEvent): void => {
    const id = rowOf(event.target);
    if (id === undefined || renaming?.id === id) return;
    event.preventDefault();
    openMenu(id);
  };

  const onScroll = (): void => {
    if (menuFor !== null) closeMenu(menu.element.contains(doc.activeElement));
  };

  doc.addEventListener('keydown', onKeydown);
  root.addEventListener('contextmenu', onContextMenu);
  sessionsBody.addEventListener('scroll', onScroll);
  paintHead();
  paintBody();

  return {
    update: apply,
    destroy: () => {
      closeMenu(false);
      renaming = null;
      doc.removeEventListener('keydown', onKeydown);
      root.removeEventListener('contextmenu', onContextMenu);
      sessionsBody.removeEventListener('scroll', onScroll);
      menu.destroy();
      root.replaceChildren();
      root.classList.remove('c-panel', 'c-panel--sessions');
      root.removeAttribute('id');
      root.removeAttribute('aria-label');
      root.inert = false;
      bodyElement.classList.remove('is-collapsed');
      rows.clear();
    },
  };
}
