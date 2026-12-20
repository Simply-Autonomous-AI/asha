// The Chat page's row menu (docs/plans/chat.md, Part 3, T15; chat-v1.html `openMenu`, the `c-ctxmenu` markup and the arrow
// keys of the keydown handler): a small menu of two items, Rename and Delete chat, that sits in the console beside the row
// button it was opened from, and that the list opens by the row's button, by a right click and by the arrow keys. This file
// is the menu itself: its element, where it goes, and how the keys move in it. What a pick does, where the focus goes after
// it, and what closes the menu (Escape, a press elsewhere) is the list's, which knows the rows.

import { el, trapTab } from './dom.js';

/** What a pick asks the list to do with the row the menu was opened from. */
export type MenuAction = 'rename' | 'delete';

/** The sides of a box in pixels, as `getBoundingClientRect` gives them. */
export interface Box {
  readonly left: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly width: number;
  readonly height: number;
}

/** The space the menu keeps from the console's edges, and from its button, in pixels. */
const EDGE = 8;
const GAP = 4;
/** What the menu is called until it hangs from a button that has a name of its own. */
const NAME = 'Chat actions';

/**
 * Where the menu goes, in the console's own coordinates: under its button, four pixels down, the right edges level, and
 * kept eight pixels inside the console on every side (the mock's own sums).
 */
export function placeMenu(
  anchor: Box,
  host: Box,
  size: { readonly width: number; readonly height: number },
): { readonly left: number; readonly top: number } {
  const left = Math.max(EDGE, Math.min(anchor.right - host.left - size.width, host.width - size.width - EDGE));
  const top = Math.max(EDGE, Math.min(anchor.bottom - host.top + GAP, host.height - size.height - EDGE));
  return { left, top };
}

export interface Menu {
  readonly element: HTMLElement;
  isOpen(): boolean;
  /**
   * Shows the menu under `anchor`, named as `anchor` is (its `aria-label`, which says which chat it is for), and focuses
   * its first item, or its last when `at` says so (a menu button's Up arrow).
   */
  show(anchor: HTMLElement, at?: 'first' | 'last'): void;
  /** Puts an open menu under `anchor` again, as after the console changed size or the anchor was renamed. */
  place(anchor: HTMLElement): void;
  hide(): void;
  /** The menu's own keys, given each `keydown` while it is open: the arrows, Home and End, and a Tab that stays inside. */
  key(event: KeyboardEvent): void;
  /** Takes the menu out of the console. */
  destroy(): void;
}

const ITEMS: readonly { readonly choice: MenuAction; readonly text: string; readonly className: string }[] = [
  { choice: 'rename', text: 'Rename', className: 'c-ctxmenu__item' },
  { choice: 'delete', text: 'Delete chat', className: 'c-ctxmenu__item c-ctxmenu__item--danger' },
];

/** A menu in `host` (the console, which it is placed inside), hidden, calling `onPick` with the item that is chosen. */
export function createMenu(host: HTMLElement, onPick: (action: MenuAction) => void): Menu {
  const doc = host.ownerDocument;
  const element = el(doc, 'div', 'c-ctxmenu');
  element.setAttribute('role', 'menu');
  element.setAttribute('aria-label', NAME);
  element.hidden = true;
  const items = ITEMS.map(({ choice, text, className }) => {
    const item = el(doc, 'button', className, text);
    item.setAttribute('type', 'button');
    item.setAttribute('role', 'menuitem');
    item.addEventListener('click', () => {
      onPick(choice);
    });
    return item;
  });
  element.append(...items);
  host.append(element);

  const place = (anchor: HTMLElement): void => {
    element.setAttribute('aria-label', anchor.getAttribute('aria-label') ?? NAME);
    const { width, height } = element.getBoundingClientRect();
    const spot = placeMenu(anchor.getBoundingClientRect(), host.getBoundingClientRect(), { width, height });
    element.style.setProperty('left', `${String(spot.left)}px`);
    element.style.setProperty('top', `${String(spot.top)}px`);
  };

  /** Moves the focus to the item `step` places on, round the ends; from outside the menu, a forward step is to the first. */
  const move = (target: 'next' | 'previous' | 'first' | 'last'): void => {
    const at = items.findIndex((item) => item === doc.activeElement);
    const last = items.length - 1;
    const index = {
      first: 0,
      last,
      next: at < 0 ? 0 : (at + 1) % items.length,
      previous: at < 0 ? last : (at + last) % items.length,
    }[target];
    items[index]?.focus();
  };

  const TARGETS: Readonly<Record<string, 'next' | 'previous' | 'first' | 'last'>> = {
    ArrowDown: 'next',
    ArrowUp: 'previous',
    Home: 'first',
    End: 'last',
  };

  return {
    element,
    isOpen: () => !element.hidden,
    show: (anchor, at = 'first') => {
      element.hidden = false;
      place(anchor);
      (at === 'last' ? items.at(-1) : items[0])?.focus();
    },
    place,
    hide: () => {
      element.hidden = true;
    },
    key: (event) => {
      const target = Object.hasOwn(TARGETS, event.key) ? TARGETS[event.key] : undefined;
      if (target !== undefined && !event.ctrlKey && !event.altKey && !event.metaKey) {
        event.preventDefault();
        move(target);
      } else {
        trapTab(event, element);
      }
    },
    destroy: () => {
      element.remove();
    },
  };
}
