// The Chat page's drawer (docs/plans/chat.md, Part 3, T15; chat-v1.html `setDrawer`): in the narrow room the chat list is a
// drawer that slides over the conversation, opened by the chats button in the conversation's header and closed by the
// close button, the scrim, Escape (the list's keys, list.ts), a press or the focus going outside the page (R85: one drawer
// is open at a time on the website, by focus alone, with no call between the website and the page), or a pick of a chat.
// This file is the drawer's mechanics, which the list does not know: the marks on the console and the conversation, the
// chats button and its state, the scrim, the document listeners that watch for the outside, and the focus given back to
// the chats button when the drawer closes. What goes inside, and the focus that goes into it, is the list's (list.ts).
//
// The page holds whether the drawer is open (T19), gives it here and to the list, and sets that state to false when
// `onClose` is called; this file never closes itself.

import { button, iconButton } from './dom.js';
import { drawerShown, type Room } from './room.js';
import type { View } from './shapes.js';

/** The id the list gives its element, which the chats button's `aria-controls` names. */
export const LIST_ID = 'asha-chat-sessions';

/**
 * The chats button of the conversation's header, one glyph in both places the page runs (R88: the mock's local one, the
 * three lines). It is named for a screen reader and says it controls the list and is closed; the drawer keeps that state.
 * It is shown only in the narrow room, by the stylesheet (`.c-chats-btn`).
 */
export function createChatsButton(doc: Document, onOpen: () => void): HTMLButtonElement {
  const node = iconButton(doc, 'chats', 'Open chat list', onOpen, 'c-iconbtn c-chats-btn');
  node.setAttribute('aria-controls', LIST_ID);
  node.setAttribute('aria-expanded', 'false');
  return node;
}

/** The elements a drawer is made of, all of them the page's: the list is never found by a selector. */
export interface DrawerParts {
  /** The whole page: a press or focus outside it closes the drawer. */
  readonly page: HTMLElement;
  /** The page's console (`.c-console`), which holds the list and the conversation, and gets the scrim and `is-drawer-open`. */
  readonly frame: HTMLElement;
  /** The list's element. */
  readonly panel: HTMLElement;
  /** The conversation's element, which is inert while the drawer is open. */
  readonly chat: HTMLElement;
  /** The chats button, which gets the focus back. */
  readonly opener: HTMLElement;
}

export interface DrawerProps {
  room: Room;
  /** What the page asks: the drawer is open only in the narrow room, whatever this says in another. */
  open: boolean;
}

/** Whether the focus is somewhere the drawer's closing may move it: lost, or inside the page. */
const focusIsHere = (doc: Document, page: HTMLElement): boolean => {
  const active = doc.activeElement;
  return active === null || active === doc.body || page.contains(active);
};

/** A drawer over `parts`, as `props` say, that calls `onClose` when a press or the focus goes outside the page or the scrim is pressed. */
export function createDrawer(parts: DrawerParts, props: DrawerProps, onClose: () => void): View<DrawerProps> {
  const doc = parts.page.ownerDocument;
  const scrim = button(doc, 'c-drawer-backdrop', '', onClose);
  scrim.setAttribute('aria-label', 'Close chat list');
  scrim.setAttribute('tabindex', '-1');
  parts.frame.append(scrim);

  const outside = (event: Event): void => {
    const target = event.target as Node | null;
    if (target === null || !parts.page.contains(target)) onClose();
  };
  let listening = false;
  const listen = (on: boolean): void => {
    if (on === listening) return;
    listening = on;
    const change = on ? doc.addEventListener.bind(doc) : doc.removeEventListener.bind(doc);
    change('pointerdown', outside);
    change('focusin', outside);
  };

  let open = false;
  const apply = (next: DrawerProps): void => {
    const wanted = drawerShown(next.room, next.open);
    parts.chat.inert = wanted;
    parts.frame.classList.toggle('is-drawer-open', wanted);
    parts.opener.setAttribute('aria-expanded', String(wanted));
    listen(wanted);
    // Closing in the narrow room: the chats button has the focus again, unless the person has taken it elsewhere on the site.
    if (open && !wanted && next.room === 'narrow' && focusIsHere(doc, parts.page)) parts.opener.focus();
    open = wanted;
  };
  apply(props);

  return {
    update: apply,
    destroy: () => {
      listen(false);
      scrim.remove();
      parts.chat.inert = false;
      parts.frame.classList.remove('is-drawer-open');
      parts.opener.setAttribute('aria-expanded', 'false');
    },
  };
}
