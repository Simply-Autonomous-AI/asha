// The Chat page's room (docs/plans/chat.md, Part 3, T15): how much width the page has, read from the element it is in and
// never from the window, because the same page runs in the whole window of the local page and in what is left beside the
// website's menu. The mock's two cuts, 1200 and 960 pixels (chat-v1.html `setRoom`): the element gets `is-room-mid` while
// it is 1200 pixels wide or less and `is-room-narrow` while it is 960 or less (so a narrow room has both), and the
// stylesheet does the rest. A page that is not laid out (a hidden tab measures 0) changes nothing, so it does not flip to
// narrow and back, closing a drawer on the way.

import type { ListProps } from './shapes.js';

/** How wide the page's room is: the width classes of the stylesheet, and `ListProps.room`. */
export type Room = ListProps['room'];

/** The widest room that is `mid`, in pixels: the mock's `ROOM_MID`. */
export const ROOM_MID = 1200;
/** The widest room that is `narrow`, in pixels: the mock's `ROOM_NARROW`. */
export const ROOM_NARROW = 960;

/** The room a width is: narrow up to 960 pixels, mid up to 1200, wide beyond. */
export const roomOf = (width: number): Room => {
  if (width <= ROOM_NARROW) return 'narrow';
  return width <= ROOM_MID ? 'mid' : 'wide';
};

/**
 * Whether the drawer is shown: only in the narrow room, and only while the page says it is open. The one rule the list
 * (its Tab, its Escape, its focus) and the drawer (its marks, its listeners) both ask, so that they cannot differ.
 */
export const drawerShown = (room: Room, open: boolean): boolean => room === 'narrow' && open;

export interface RoomWatch {
  /** The room as last measured: `wide` until the element has been laid out. */
  room(): Room;
  /** Stops observing and takes the two classes off the element. */
  destroy(): void;
}

/**
 * Marks `element` with its room's classes from its own width now and whenever its size changes (a `ResizeObserver` on the
 * element), and calls `onChange` with the room each time the room changes. The first measure is silent: read `room()` for
 * it, since the callback would run before this function has returned.
 */
export function watchRoom(element: HTMLElement, onChange: (room: Room) => void): RoomWatch {
  const view = element.ownerDocument.defaultView;
  if (view === null) throw new Error('watchRoom: the element belongs to a document with no window');
  let current: Room = 'wide';

  const measure = (announce: boolean): void => {
    const width = element.getBoundingClientRect().width;
    if (width === 0) return;
    const next = roomOf(width);
    element.classList.toggle('is-room-mid', next !== 'wide');
    element.classList.toggle('is-room-narrow', next === 'narrow');
    if (next === current) return;
    current = next;
    if (announce) onChange(next);
  };

  measure(false);
  const observer = new view.ResizeObserver(() => {
    measure(true);
  });
  observer.observe(element);

  return {
    room: () => current,
    destroy: () => {
      observer.disconnect();
      element.classList.remove('is-room-mid', 'is-room-narrow');
    },
  };
}
