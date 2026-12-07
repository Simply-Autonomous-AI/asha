// The fake DOM the kit's and the Image Generation page's DOM tests run on (tests/unit/app-kit-*.dom.test.ts,
// app-image-page.dom.test.ts): the portal's fake (tests/helpers/fake-dom.ts) grown by what a page that mounts and
// unmounts needs — listeners that can be removed (and counted, so a test proves unmount removed them), an element's
// measured size, a canvas with a recording context, and a window with a hash, animation frames run by the test, a
// reduced-motion answer, and size and visibility observers the test fires. As in the portal's fake, a DOM use the page
// grows that this lacks fails as a TypeError.

import { recordingContext, type DrawCall } from '../../helpers/fake-canvas.js';
import { FakeDocument, FakeElement, FakeEvent } from '../../helpers/fake-dom.js';

/** An event with a pointer's position, for a splitter's drag. */
export class FakePointerEvent extends FakeEvent {
  constructor(
    type: string,
    readonly clientX: number,
    readonly clientY: number,
    readonly pointerId = 1,
  ) {
    super(type);
  }
}

type Handler = (event: FakeEvent) => void;

/** Listeners by type, which can be added, removed, counted and run: what each fake below that is listened to holds. */
class Listeners<H extends (...args: never[]) => void> {
  private readonly byType = new Map<string, H[]>();

  add(type: string, handler: H): void {
    this.byType.set(type, [...this.of(type), handler]);
  }

  remove(type: string, handler: H): void {
    this.byType.set(
      type,
      this.of(type).filter((h) => h !== handler),
    );
  }

  of(type: string): readonly H[] {
    return this.byType.get(type) ?? [];
  }
}

/** An element whose listeners can be removed, with a size a test sets. */
export class AppElement extends FakeElement {
  rect = { width: 0, height: 0 };
  offsetWidth = 0;
  readonly captured: number[] = [];
  private readonly handlers = new Listeners<Handler>();

  override addEventListener(type: string, handler: Handler): void {
    this.handlers.add(type, handler);
  }

  removeEventListener(type: string, handler: Handler): void {
    this.handlers.remove(type, handler);
  }

  override dispatch(event: FakeEvent): FakeEvent {
    for (const handler of this.handlers.of(event.type)) handler(event);
    return event;
  }

  /** How many listeners of `type` are registered now. */
  listening(type: string): number {
    return this.handlers.of(type).length;
  }

  getBoundingClientRect(): { readonly width: number; readonly height: number } {
    return this.rect;
  }

  setPointerCapture(id: number): void {
    this.captured.push(id);
  }

  /** Whether this element is in the document, as the DOM's own property says. */
  get isConnected(): boolean {
    return this.ownerDocument.documentElement.descendants().includes(this);
  }

  /** Every descendant of this tag, in document order, as the DOM's own method gives them. */
  getElementsByTagName(tag: string): AppElement[] {
    return this.byTag(tag);
  }

  /** An image's loaded state and size, which a test sets: nothing loads a picture here. */
  complete = false;
  naturalWidth = 0;
  naturalHeight = 0;

  /** Every descendant whose class list holds `name`, in document order. */
  byClass(name: string): AppElement[] {
    return this.descendants().filter((d): d is AppElement => d instanceof AppElement && d.classList.contains(name));
  }

  /** Every descendant of this tag, in document order. */
  byTag(tag: string): AppElement[] {
    return this.descendants().filter(
      (d): d is AppElement => d instanceof AppElement && d.tagName === tag.toUpperCase(),
    );
  }
}

/** A canvas: its pixel size and the context its document gives it. */
export class AppCanvas extends AppElement {
  width = 0;
  height = 0;

  constructor(
    doc: AppDocument,
    private readonly context: CanvasRenderingContext2D | null,
  ) {
    super(doc, 'canvas');
  }

  getContext(kind: string): CanvasRenderingContext2D | null {
    return kind === '2d' ? this.context : null;
  }

  /** The canvas as a file of `type`: a blob of its size in words, so a test can tell what was drawn. */
  toBlob(done: (blob: Blob | null) => void, type: string): void {
    done(new Blob([`${String(this.width)}x${String(this.height)}`], { type }));
  }
}

/** A document that makes AppElements, with a window and a visibility state. */
export class AppDocument extends FakeDocument {
  defaultView: AppWindow | null = null;
  hidden = false;
  private readonly handlers = new Listeners<() => void>();

  override createElement(tag: string): AppElement {
    return tag === 'canvas' ? new AppCanvas(this, this.canvasContext()) : new AppElement(this, tag);
  }

  addEventListener(type: string, handler: () => void): void {
    this.handlers.add(type, handler);
  }

  removeEventListener(type: string, handler: () => void): void {
    this.handlers.remove(type, handler);
  }

  listening(type: string): number {
    return this.handlers.of(type).length;
  }

  /** The page's visibility changes. */
  setHidden(hidden: boolean): void {
    this.hidden = hidden;
    for (const handler of this.handlers.of('visibilitychange')) handler();
  }
}

/** A window: its document, hash, frames, reduced-motion answer, observers and listeners, all run by the test. */
export class AppWindow {
  readonly document = new AppDocument();
  readonly location = { hash: '' };
  devicePixelRatio = 1;
  /** The browser's share, which a test gives: none, as a desktop browser without it has. */
  navigator: {
    canShare?: (data: { readonly files?: readonly File[] }) => boolean;
    share?: (data: { readonly files?: readonly File[]; readonly title?: string }) => Promise<void>;
  } = {};
  reducedMotion = false;
  now = 0;
  readonly performance = { now: (): number => this.now };
  /** Frames requested and not yet run or cancelled, by id. */
  readonly frames = new Map<number, (now: number) => void>();
  /** Every frame ever requested. */
  requested = 0;
  readonly resizeCallbacks: (() => void)[] = [];
  readonly visibleCallbacks: ((entries: readonly { readonly isIntersecting: boolean }[]) => void)[] = [];
  disconnected = 0;
  private nextId = 1;
  private readonly handlers = new Listeners<() => void>();

  constructor() {
    this.document.defaultView = this;
  }

  matchMedia(query: string): { readonly matches: boolean } {
    return { matches: query === '(prefers-reduced-motion: reduce)' && this.reducedMotion };
  }

  requestAnimationFrame(callback: (now: number) => void): number {
    const id = this.nextId++;
    this.requested += 1;
    this.frames.set(id, callback);
    return id;
  }

  cancelAnimationFrame(id: number): void {
    this.frames.delete(id);
  }

  /** Runs every frame requested before this call, at `now`. */
  runFrames(now: number): void {
    const due = [...this.frames.values()];
    this.frames.clear();
    for (const callback of due) callback(now);
  }

  addEventListener(type: string, handler: () => void): void {
    this.handlers.add(type, handler);
  }

  removeEventListener(type: string, handler: () => void): void {
    this.handlers.remove(type, handler);
  }

  listening(type: string): number {
    return this.handlers.of(type).length;
  }

  /** The hash changes, as a click on a link to it or the back button does. */
  go(hash: string): void {
    this.location.hash = hash;
    for (const handler of this.handlers.of('hashchange')) handler();
  }

  /** The stage comes on or goes off screen. */
  intersect(isIntersecting: boolean): void {
    for (const callback of this.visibleCallbacks) callback([{ isIntersecting }]);
  }

  get ResizeObserver(): new (callback: () => void) => { observe: (node: unknown) => void; disconnect: () => void } {
    const record = (callback: () => void): void => {
      this.resizeCallbacks.push(callback);
    };
    const disconnect = (): void => {
      this.disconnected += 1;
    };
    return class {
      constructor(callback: () => void) {
        record(callback);
      }
      observe(): void {
        // The test fires the callback itself (resizeCallbacks).
      }
      disconnect(): void {
        disconnect();
      }
    };
  }

  get IntersectionObserver(): new (callback: (entries: readonly { readonly isIntersecting: boolean }[]) => void) => {
    observe: (node: unknown) => void;
    disconnect: () => void;
  } {
    const record = (callback: (entries: readonly { readonly isIntersecting: boolean }[]) => void): void => {
      this.visibleCallbacks.push(callback);
    };
    const disconnect = (): void => {
      this.disconnected += 1;
    };
    return class {
      constructor(callback: (entries: readonly { readonly isIntersecting: boolean }[]) => void) {
        record(callback);
      }
      observe(): void {
        // The test fires the callback itself (intersect).
      }
      disconnect(): void {
        disconnect();
      }
    };
  }

  /** As the DOM's own type, for browserEnv. */
  asWindow(): Window & typeof globalThis {
    return this as unknown as Window & typeof globalThis;
  }
}

/** A fake element as the DOM's own type. */
export const asHtml = (node: AppElement): HTMLElement => node as unknown as HTMLElement;
/** A DOM element back as the fake it is. */
export const asFake = (node: Element): AppElement => node as unknown as AppElement;

/**
 * The portal's recording context (tests/helpers/fake-canvas.ts) with gradients: `createLinearGradient` and
 * `createRadialGradient` record their call and return a gradient whose colour stops are recorded too, as
 * `['addColorStop', offset, colour]`.
 */
export function gradientContext(): { readonly ctx: CanvasRenderingContext2D; readonly calls: DrawCall[] } {
  const { ctx, calls } = recordingContext();
  const gradient = {
    addColorStop: (offset: number, colour: string): void => {
      calls.push(['addColorStop', offset, colour]);
    },
  };
  const wrapped = new Proxy(ctx, {
    get(target, name, receiver) {
      if (name === 'createLinearGradient' || name === 'createRadialGradient')
        return (...args: unknown[]) => {
          calls.push([name, ...args]);
          return gradient;
        };
      return Reflect.get(target, name, receiver) as unknown;
    },
    set(target, name, value) {
      return Reflect.set(target, name, value);
    },
  });
  return { ctx: wrapped, calls };
}
