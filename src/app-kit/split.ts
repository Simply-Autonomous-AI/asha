// A splitter between two panels (docs/plans/archive/applications.md, Version 1, R68; the umbrella's R44, the owner: "the user
// should be able to resize each column"): a focusable separator with `role="separator"`, its orientation and its value,
// moved by the arrow keys 16 px at a time, to its least by Home and its most by End, and by the pointer. A panel is never
// made narrower than 160 px or lower than 96 px. The size lasts for the page's life and is kept in no browser storage.

/** The arrow keys' step, in px. */
export const SPLIT_STEP = 16;
/** The least width of a panel beside a vertical separator, and the least height beside a horizontal one. */
export const MIN_WIDTH = 160;
export const MIN_HEIGHT = 96;

export interface SplitterOptions {
  /** `vertical` between two columns (it moves left and right); `horizontal` between two rows. */
  readonly orientation: 'vertical' | 'horizontal';
  /** What it resizes, for a screen reader. */
  readonly label: string;
  readonly value: number;
  readonly min: number;
  readonly max: number;
  /**
   * True when the panel it sizes comes after it (to its right, or below): the pointer and the arrow keys then move the
   * value the other way, so the separator still follows the pointer and the key's direction.
   */
  readonly reversed?: boolean;
  /** Called with each new value. */
  readonly onChange: (value: number) => void;
}

export interface Splitter {
  readonly element: HTMLElement;
  readonly value: () => number;
  readonly set: (value: number) => void;
}

/** The separator; its panel's size is the page's to apply in `onChange`. */
export function splitter(doc: Document, options: SplitterOptions): Splitter {
  const least = options.orientation === 'vertical' ? MIN_WIDTH : MIN_HEIGHT;
  const min = Math.max(least, options.min);
  const max = Math.max(min, options.max);
  const element = doc.createElement('div');
  element.className = `asha-split ${options.orientation}`;
  element.setAttribute('role', 'separator');
  element.setAttribute('tabindex', '0');
  element.setAttribute('aria-orientation', options.orientation);
  element.setAttribute('aria-label', options.label);
  element.setAttribute('aria-valuemin', String(min));
  element.setAttribute('aria-valuemax', String(max));
  let value = min;
  const set = (next: number): void => {
    const clamped = Math.round(Math.min(max, Math.max(min, next)));
    const changed = clamped !== value;
    value = clamped;
    element.setAttribute('aria-valuenow', String(value));
    if (changed) options.onChange(value);
  };
  value = Math.round(Math.min(max, Math.max(min, options.value)));
  element.setAttribute('aria-valuenow', String(value));

  const forward = options.orientation === 'vertical' ? 'ArrowRight' : 'ArrowDown';
  const back = options.orientation === 'vertical' ? 'ArrowLeft' : 'ArrowUp';
  const sign = options.reversed === true ? -1 : 1;
  const moves: Readonly<Record<string, () => number>> = {
    [forward]: () => value + sign * SPLIT_STEP,
    [back]: () => value - sign * SPLIT_STEP,
    Home: () => min,
    End: () => max,
  };
  element.addEventListener('keydown', (event: KeyboardEvent) => {
    const move = moves[event.key];
    if (move === undefined) return;
    event.preventDefault();
    set(move());
  });

  let drag: { readonly from: number; readonly start: number } | null = null;
  const at = (event: PointerEvent): number => (options.orientation === 'vertical' ? event.clientX : event.clientY);
  element.addEventListener('pointerdown', (event: PointerEvent) => {
    drag = { from: at(event), start: value };
    element.setPointerCapture(event.pointerId);
    event.preventDefault();
  });
  element.addEventListener('pointermove', (event: PointerEvent) => {
    if (drag !== null) set(drag.start + sign * (at(event) - drag.from));
  });
  const end = (): void => {
    drag = null;
  };
  element.addEventListener('pointerup', end);
  element.addEventListener('pointercancel', end);
  return { element, value: () => value, set };
}
