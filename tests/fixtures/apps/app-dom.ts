// The fake DOM the kit's, the Image Generation page's and the Chat page's DOM tests run on
// (tests/unit/app-kit-*.dom.test.ts, app-image-page.dom.test.ts, chat-fake-dom.dom.test.ts): the portal's fake
// (tests/helpers/fake-dom.ts) grown by what a page that mounts and unmounts needs — listeners that can be removed (and
// counted, so a test proves unmount removed them) on elements, the document and the window, which receive the event
// with its target, an element's measured size, a canvas with a recording context, and a window with a hash, animation
// frames run by the test, a reduced-motion answer, and size and visibility observers the test fires. As in the portal's
// fake, a DOM use the page grows that this lacks fails as a TypeError, and a standard behaviour it takes less of is an
// error that says so.

import { recordingContext, type DrawCall } from '../../helpers/fake-canvas.js';
import {
  FakeDocument,
  FakeElement,
  FakeEvent,
  ListenerRegistry,
  dispatchFake,
  type FakeEngine,
  type FakeRect,
  type FakeTarget,
} from '../../helpers/fake-dom.js';

/** An event with a pointer's position, for a splitter's drag. */
export class FakePointerEvent extends FakeEvent {
  constructor(
    type: string,
    clientX: number,
    clientY: number,
    readonly pointerId = 1,
  ) {
    super(type, { clientX, clientY });
  }
}

type Listener = Parameters<FakeTarget['addEventListener']>[1];
type ListenerOptions = Parameters<FakeTarget['addEventListener']>[2];

/**
 * An element: everything the portal's fake has (listeners that can be removed and counted, boxes a test sets, focus,
 * the selectors), and what the pages of the applications read: pointer capture, an image's loaded state, and lookups by
 * class and tag.
 */
export class AppElement extends FakeElement {
  readonly captured: number[] = [];

  setPointerCapture(id: number): void {
    this.captured.push(id);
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
    return this.getElementsByTagName(tag).filter((d): d is AppElement => d instanceof AppElement);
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
  override defaultView: AppWindow | null = null;
  hidden = false;

  protected override makeElement(tag: string, namespace: string): AppElement {
    return new AppElement(this, tag, namespace);
  }

  override createElement(tag: string): AppElement {
    return tag === 'canvas' ? new AppCanvas(this, this.canvasContext()) : new AppElement(this, tag);
  }

  /** What a page reads to know whether it is on screen: `hidden` when the test said the page is. */
  get visibilityState(): 'hidden' | 'visible' {
    return this.hidden ? 'hidden' : 'visible';
  }

  /** The page's visibility changes. */
  setHidden(hidden: boolean): void {
    this.hidden = hidden;
    this.dispatchEvent(new FakeEvent('visibilitychange'));
  }
}

/** What a ResizeObserver hands its callback for one element: its content box and its border box. */
interface FakeResizeEntry {
  readonly target: FakeElement;
  readonly contentRect: FakeRect;
  readonly contentBoxSize: readonly { readonly inlineSize: number; readonly blockSize: number }[];
  readonly borderBoxSize: readonly { readonly inlineSize: number; readonly blockSize: number }[];
}

type ResizeCallback = (entries: FakeResizeEntry[], observer: FakeResizeObserver) => void;

/**
 * A ResizeObserver as the DOM's: `observe` starts a watch whose last reported size is 0 by 0, so an element is reported
 * when its size is first not that and each time it changes; nothing is reported until the test runs the window's
 * observers (`runResizeObservers`, the browser's rendering step), and then one callback holds the entries of every
 * element that changed. The border box is the box the test gave the element in `rect`; the content box is the `content`
 * it gave, else the same. (The window's `resizeCallbacks` still
 * hold a function for each observer that forces its callback, as before.)
 */
export class FakeResizeObserver {
  private readonly watched = new Map<FakeElement, { width: number; height: number }>();

  constructor(
    private readonly win: AppWindow,
    private readonly callback: ResizeCallback,
  ) {
    if (typeof (callback as unknown) !== 'function') {
      throw new TypeError('ResizeObserver: the callback is not a function');
    }
    win.observers.add(this);
    win.resizeCallbacks.push(() => {
      this.callback(
        [...this.watched.keys()].map((target) => this.entryOf(target)),
        this,
      );
    });
  }

  observe(target: unknown, options?: { readonly box?: string }): void {
    if (!(target instanceof FakeElement)) throw new TypeError('ResizeObserver.observe: the target is not an Element');
    if (options?.box !== undefined && options.box !== 'content-box') {
      throw new Error(`ResizeObserver.observe: the fake DOM models the content box only, not ${options.box}`);
    }
    // Observing an element again starts over, so it is reported again at its present size.
    this.watched.delete(target);
    this.watched.set(target, { width: 0, height: 0 });
  }

  unobserve(target: unknown): void {
    if (target instanceof FakeElement) this.watched.delete(target);
  }

  disconnect(): void {
    this.watched.clear();
    this.win.observers.delete(this);
    this.win.disconnected += 1;
  }

  private entryOf(target: FakeElement): FakeResizeEntry {
    const border = target.getBoundingClientRect();
    const { width, height } = target.contentSize();
    const contentRect = { x: 0, y: 0, width, height, top: 0, left: 0, right: width, bottom: height };
    return {
      target,
      contentRect,
      contentBoxSize: [{ inlineSize: width, blockSize: height }],
      borderBoxSize: [{ inlineSize: border.width, blockSize: border.height }],
    };
  }

  /** The browser's rendering step for this observer: the callback, with the elements whose size changed. */
  deliver(): void {
    const changed = [...this.watched].filter(([target, last]) => {
      const { width, height } = target.contentSize();
      return width !== last.width || height !== last.height;
    });
    if (changed.length === 0) return;
    const entries = changed.map(([target, last]) => {
      const entry = this.entryOf(target);
      last.width = entry.contentRect.width;
      last.height = entry.contentRect.height;
      return entry;
    });
    this.callback(entries, this);
  }
}

/** A window: its document, hash, frames, reduced-motion answer, observers and listeners, all run by the test. */
export class AppWindow implements FakeTarget {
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
  /** The listeners of this window; the events its document's elements send up end here. */
  readonly registry = new ListenerRegistry();
  /** The resize observers made here and not disconnected. */
  readonly observers = new Set<FakeResizeObserver>();
  /** The window's ResizeObserver: one class, whose instances the test fires with `runResizeObservers`. */
  readonly ResizeObserver: new (callback: ResizeCallback) => FakeResizeObserver;
  private nextId = 1;

  constructor() {
    this.document.defaultView = this;
    this.ResizeObserver = resizeObserverOf(this);
  }

  eventParent(): FakeTarget | null {
    return null;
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

  /**
   * Runs the document's rendering step (the focus fixup, scroll events and queued tasks: `FakeDocument.renderingStep`),
   * then every frame requested before this call, at `now`.
   */
  runFrames(now: number): void {
    this.document.renderingStep();
    const due = [...this.frames.values()];
    this.frames.clear();
    for (const callback of due) callback(now);
  }

  addEventListener(type: string, handler: Listener, options?: ListenerOptions): void {
    this.registry.add(type, handler, options);
  }

  removeEventListener(type: string, handler: Listener, options?: ListenerOptions): void {
    this.registry.remove(type, handler, options);
  }

  listening(type: string): number {
    return this.registry.count(type);
  }

  dispatchEvent(event: FakeEvent): boolean {
    return dispatchFake(this, event);
  }

  /** Runs the window's handlers of `event.type` with it; returns the event. */
  dispatch(event: FakeEvent): FakeEvent {
    dispatchFake(this, event);
    return event;
  }

  /** The hash changes, as a click on a link to it or the back button does. */
  go(hash: string): void {
    this.location.hash = hash;
    this.dispatchEvent(new FakeEvent('hashchange'));
  }

  /**
   * The browser's rendering step for size observers: each reports the elements whose size changed since it last did.
   */
  runResizeObservers(): void {
    for (const observer of [...this.observers]) observer.deliver();
  }

  /** The stage comes on or goes off screen. */
  intersect(isIntersecting: boolean): void {
    for (const callback of this.visibleCallbacks) callback([{ isIntersecting }]);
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

/**
 * A window whose document does what a browser does (`FakeDocument.strict()`), playing `engine` where the engines differ
 * (Chromium unless said). It is the one way into a window for the Chat page's tests (tests/unit/app-chat-*.dom.test.ts),
 * which a guard in chat-fake-dom.dom.test.ts holds to; the older page tests build `new AppWindow()` and keep what the
 * old fake allowed.
 */
export function strictWindow(options: { readonly engine?: FakeEngine } = {}): AppWindow {
  const win = new AppWindow();
  win.document.strict();
  win.document.engine = options.engine ?? 'chromium';
  return win;
}

/**
 * The ResizeObserver class of one window: the observers it makes are the window's, and `runResizeObservers` reaches
 * them.
 */
function resizeObserverOf(win: AppWindow): new (callback: ResizeCallback) => FakeResizeObserver {
  return class extends FakeResizeObserver {
    constructor(callback: ResizeCallback) {
      super(win, callback);
    }
  };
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
