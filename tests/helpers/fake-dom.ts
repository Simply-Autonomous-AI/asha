// A minimal DOM for unit tests of the portal's and the applications' browser modules (src/portal/, src/app-kit/,
// modules/app_*), which the coverage run cannot measure in Chromium: elements with attributes, children and text, text
// nodes, a document that makes them, the scroll metrics a test sets by hand and the inline styles a module writes
// (there is no layout and no stylesheet). Only what the modules use: a method this lacks fails as a TypeError, so a
// module that grows a new DOM use grows this with it.
//
// The fake must not be kinder than a browser: a test that passes here and fails in a page is worse than no test. So
// each feature follows the builder's reading of the DOM standard, checked by tests/unit/chat-fake-dom*.dom.test.ts
// and, for what only a browser settles, by tests/integration/chat-fake-dom-browser.test.ts, which runs one list of
// scenarios in Chromium and in Firefox and on this fake and compares what each wrote down (on the studio alone). Where
// the two browsers differ, `FakeDocument.engine` says which this plays. Where this takes less than the standard it
// throws an error that says so instead of answering wrongly:
//   - an event has a `target` (the node it was dispatched at), a `currentTarget`, a capture phase, a target phase and,
//     when it bubbles, a bubble phase through the ancestors, the document and the window; `stopPropagation`,
//     `once`, `passive` and a listener added or removed while the event runs act as in the DOM; whether an event type
//     bubbles and can be cancelled is the browser's own for that type (FakeEvent), as is `isTrusted` (true for what the
//     fake makes for a user, false for what a page or `click()` makes), `keyCode` and `code`, and a wheel or touch
//     listener on the window, document, html or body being passive unless it says not. `timeStamp` is the fake's own
//     rule, not the browser's: the window's `performance.now()` at the event's first dispatch (kept for the next ones,
//     or the test's, given at its making), for what a user, a script and the page itself make alike. A browser stamps
//     an event as it is made, or as the system took the input (so before the page's handlers can run), and each event
//     of a gesture at its own time; here they are stamped as they are dispatched, so those of one `pointerClick` share
//     the clock's value unless a handler moves it. The clock is `FakeWindow.now`, a field the test sets: `runFrames(t)`
//     hands `t` to the frames and does not set it. tests/integration/chat-fake-dom-browser.test.ts holds that a user's
//     and a script's events carry a time on `performance.now()`'s clock, no later than a handler that reads it. One thing is harsher on purpose:
//     a listener that throws is rethrown from `dispatchEvent` once the other listeners ran, where a browser reports
//     the error and goes on, so a page that dispatches inside a `try` fails here and not there;
//   - `closest`, `matches`, `querySelector` and `querySelectorAll` read CSS selectors (type, `.class`, `#id`, every
//     attribute operator, `:not`, `:is`, `:where`, `:disabled`, `:enabled`, `:checked`, `:first-child`, `:last-child`,
//     `:only-child`, `:empty`, `:focus`, `:focus-within`, `:root`, `:scope`, and the four combinators), matched against
//     the whole tree, so `el.querySelector('.a .b')` may use an ancestor of `el`. A selector it does not know is an
//     error that names it; a malformed one is the SyntaxError a browser throws;
//   - `focus()` does nothing on what a browser cannot focus (not in the page, `hidden`, closed dialog, `inert` or
//     behind a modal dialog, a disabled control, an element with no tabindex that is not a control or link), moves focus
//     with `blur`, `focusout`, `focus` and `focusin`, and an element that stops being focusable stops being the
//     `activeElement` for good, also if it comes back: the focus fixup rule. One taken out of the page loses focus at
//     once (Chromium fires blur and focusout at it, Firefox none); one hidden, made inert or disabled keeps it until the
//     window's next frame (`runFrames`), when blur and focusout fire and the body has it. A modal dialog with nothing in
//     it to focus takes focus itself. `pointerClick()` moves focus as the document's `engine` does;
//     `FakeDocument.tabOrder()` and `press('Tab')` follow the sequential focus order and leave the page at its ends
//     rather than wrap (Chromium; headless Firefox stays on the end element);
//   - what a browser does a task or a frame later is done at `runFrames` (the document's `renderingStep`): a dialog's
//     `close` event, the `scroll` events of the positions a script set, the focus fixup; a text field a person edited
//     fires `change` when focus leaves it or Enter is pressed in it;
//   - an IME's composition is `FakeDocument.compose()`, in the event order of the document's `engine`; a key during one is
//     keyCode 229 with `isComposing`. The order of the key that confirms a composition is not measured in any engine
//     (neither browser here has an input method to drive): it is UI Events' for Chromium and Firefox, and the order
//     WebKit ships for `webkit`, held from its bug reports;
//   - Escape closes a modal dialog by HTML's close watchers, as measured in Chromium and Firefox alike: the dialog's
//     `cancel` is cancelable only if a user activation came since the last `cancel` a page prevented, so a page cannot
//     hold a dialog open against Escape by preventing `cancel` alone (the second Escape with no click or key between
//     closes it; so does a third at the latest, whatever came between). A user activation is a click (`pointerClick`),
//     a key other than Escape (`press`), or `FakeDocument.activate()` for what those do not do; a test that shows a
//     dialog and presses Escape with none of these before gets a `cancel` that cannot be prevented, as a browser's does
//     for a page nobody has touched. The first Escape of the page's own busy dialog is therefore the one a test can
//     prevent, and its second is not one it may count on;
//   - a submit that no listener prevents is an error (the page would reload), and so is a form with a constraint a
//     browser checks and this does not (required, pattern, min and max, the types email, url and number);
//   - `dataset` turns `data-a-b` into `aB`; `classList`, the attributes (a name is lower-cased on an HTML element,
//     kept on an SVG one), `className` of an SVG element and the reflected properties are the DOM's.
// What is not modelled, and a test must not rely on (a call that would need it throws): any layout (a test gives each
// box with `rect`, and each scroll metric), any style a stylesheet gives (a test says `displayNone` or
// `visibilityHidden` where one would, and a test of a page that hides with the `hidden` attribute must also check that
// the page's stylesheet keeps `[hidden]` hidden: an author `display` rule beats it in a browser unless the CSS says
// `[hidden] { display: none !important }`), a label's forwarding of its click, a summary's toggling, a radio group,
// constraint validation, a parser of markup, smooth scrolling, a composition that focus leaves, and a live
// HTMLCollection (`children` and the lists are snapshots that throw when iterated after the tree changed), a scroll
// event for a position that layout (a changed size) clamped, and the focus, composition and passive-listener habits of
// WebKit, which cannot be run for the browser test and are held from its documents (the test's header gives them).
// `FakeDocument.activeElement` is the body when nothing has focus, as in a browser. Five things the old fake allowed
// that a browser does not stay on, named in `FakeDocument.legacy` (`activeElementNull`, `scrollUnclamped`,
// `clickBehindModal`, `noScrollEvents`, `closeEventAtOnce`), because page tests written against it rely on them (or, the
// last two, could not notice them); a new test makes its window with
// `strictWindow()` (tests/fixtures/apps/app-dom.ts), which calls `document.strict()`, which freezes the flags off so a
// test cannot turn one back on, and builds no window or document with `new AppWindow(`, `new AppDocument(`,
// `new FakeWindow(` or `new FakeDocument(` (a guard in tests/unit/chat-fake-dom-strict.dom.test.ts fails the Chat page's
// tests and helpers that do). Keys that move a caret or delete forward (the arrows, Home, End, Delete, the page keys)
// and Ctrl or Meta chords in a text field throw when no handler prevented them, as the fake does not do them: set
// `selectionStart` and `selectionEnd` and use `insertText`. `FAKE_ELEMENT_KINDS` answers the
// views' `instanceof HTMLInputElement` and its kin, by tag, once a test puts them on the global object; FakeWindow is a
// page's window, its frames, timers and session storage run by the test.

const HTML_NS = 'http://www.w3.org/1999/xhtml';
/** The keys that move a caret or delete forward in a text field, which the fake DOM does not do. */
const CARET_KEYS: ReadonlySet<string> = new Set([
  'ArrowLeft',
  'ArrowRight',
  'ArrowUp',
  'ArrowDown',
  'Home',
  'End',
  'Delete',
  'PageUp',
  'PageDown',
]);
const SVG_NS = 'http://www.w3.org/2000/svg';

/** A DOMException of this name, as the browser's own errors are. */
function domError(name: string, message: string): DOMException {
  return new DOMException(message, name);
}

/** A text node. */
export class FakeText {
  readonly nodeType = 3;
  readonly nodeName = '#text';
  parentNode: FakeElement | null = null;

  constructor(public data: string) {}

  get textContent(): string {
    return this.data;
  }

  set textContent(text: string) {
    this.data = text;
  }

  /** A text node's node value is its data, both ways. */
  get nodeValue(): string {
    return this.data;
  }

  set nodeValue(text: string) {
    this.data = text;
  }

  /** Adds to the end of the data, as CharacterData's `appendData` does. */
  appendData(text: string): void {
    this.data += text;
  }

  get parentElement(): FakeElement | null {
    return this.parentNode;
  }

  get isConnected(): boolean {
    return this.parentNode?.isConnected ?? false;
  }

  get nextSibling(): FakeNode | null {
    return siblingOf(this, 1);
  }

  get previousSibling(): FakeNode | null {
    return siblingOf(this, -1);
  }

  /** Takes this text out of its parent, as the DOM's `remove` does. */
  remove(): void {
    detach(this);
  }
}

type FakeNode = FakeElement | FakeText;

// ---------------------------------------------------------------------------------------------------------------------
// Events

/**
 * The events a browser makes that bubble, and those a page can cancel with `preventDefault`, by type: an event made
 * here with `new FakeEvent(type)` is what the browser's own event of that type is (a custom or unknown type is `new
 * Event`'s: it neither bubbles nor can be cancelled, unless the init says so).
 */
const BUBBLING_EVENTS = new Set([
  'click',
  'dblclick',
  'auxclick',
  'mousedown',
  'mouseup',
  'mousemove',
  'mouseover',
  'mouseout',
  'contextmenu',
  'pointerdown',
  'pointerup',
  'pointermove',
  'pointerover',
  'pointerout',
  'pointercancel',
  'gotpointercapture',
  'lostpointercapture',
  'keydown',
  'keyup',
  'keypress',
  'input',
  'beforeinput',
  'compositionstart',
  'compositionupdate',
  'compositionend',
  'change',
  'submit',
  'reset',
  'focusin',
  'focusout',
  'wheel',
  'touchstart',
  'touchmove',
  'touchend',
  'touchcancel',
  'dragstart',
  'drag',
  'dragenter',
  'dragover',
  'dragleave',
  'drop',
  'dragend',
  'copy',
  'cut',
  'paste',
  'select',
  'visibilitychange',
  'transitionend',
  'animationend',
  'animationstart',
]);
const CANCELABLE_EVENTS = new Set([
  'click',
  'dblclick',
  'auxclick',
  'mousedown',
  'mouseup',
  'mousemove',
  'mouseover',
  'mouseout',
  'contextmenu',
  'pointerdown',
  'pointerup',
  'pointermove',
  'pointerover',
  'pointerout',
  'keydown',
  'keyup',
  'keypress',
  'beforeinput',
  'submit',
  'reset',
  'wheel',
  'touchstart',
  'touchmove',
  'touchend',
  'dragstart',
  'drag',
  'dragenter',
  'dragover',
  'dragleave',
  'drop',
  'copy',
  'cut',
  'paste',
  'cancel',
  'invalid',
  'beforeunload',
]);

/** The keyCode a browser gives a key, by its `key` value; the letters and digits are worked out from the character. */
const KEY_CODES: Readonly<Record<string, number>> = {
  Backspace: 8,
  Tab: 9,
  Enter: 13,
  Shift: 16,
  Control: 17,
  Alt: 18,
  Escape: 27,
  ' ': 32,
  PageUp: 33,
  PageDown: 34,
  End: 35,
  Home: 36,
  ArrowLeft: 37,
  ArrowUp: 38,
  ArrowRight: 39,
  ArrowDown: 40,
  Delete: 46,
  Meta: 91,
  ContextMenu: 93,
  F10: 121,
  ';': 186,
  '=': 187,
  ',': 188,
  '-': 189,
  '.': 190,
  '/': 191,
  '`': 192,
  '[': 219,
  '\\': 220,
  ']': 221,
  "'": 222,
};
/** The `code` a browser gives a key whose name is not the character's. */
const KEY_NAMES: Readonly<Record<string, string>> = {
  ' ': 'Space',
  ';': 'Semicolon',
  '=': 'Equal',
  ',': 'Comma',
  '-': 'Minus',
  '.': 'Period',
  '/': 'Slash',
  '`': 'Backquote',
  '[': 'BracketLeft',
  '\\': 'Backslash',
  ']': 'BracketRight',
  "'": 'Quote',
  Control: 'ControlLeft',
  Shift: 'ShiftLeft',
  Alt: 'AltLeft',
  Meta: 'MetaLeft',
};
const KEY_EVENTS = new Set(['keydown', 'keyup', 'keypress']);
/** The keyCode of IME-handled keys, in every engine: the key is the IME's, not the page's. */
const IME_KEY_CODE = 229;
const ASCII_LETTER = /^[a-z]$/i;
const ASCII_DIGIT = /^\d$/;

/** The legacy `keyCode` of a key, 0 for one the table does not know (a browser gives a layout's own number). */
function keyCodeOf(key: string): number {
  if (ASCII_LETTER.test(key)) return key.toUpperCase().charCodeAt(0);
  if (ASCII_DIGIT.test(key)) return key.charCodeAt(0);
  return KEY_CODES[key] ?? 0;
}

/** The physical key's `code` for a key, as a US keyboard has it; '' for one the table does not know. */
function keyCodeNameOf(key: string): string {
  if (ASCII_LETTER.test(key)) return `Key${key.toUpperCase()}`;
  if (ASCII_DIGIT.test(key)) return `Digit${key}`;
  if (KEY_NAMES[key] !== undefined) return KEY_NAMES[key];
  return KEY_CODES[key] === undefined ? '' : key;
}

/** What a test gives an event beyond its type; every field is the DOM's own. */
export interface FakeEventInit {
  readonly key?: string;
  /** The physical key, as a US keyboard has it (`KeyA`, `Enter`); worked out from `key` when not given. */
  readonly code?: string;
  /** The legacy key number (13 for Enter, 229 for a key an IME took); worked out from `key` when not given. */
  readonly keyCode?: number;
  /** Whether the user agent made the event (true) or a script did (false, the default). */
  readonly trusted?: boolean;
  readonly shiftKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly altKey?: boolean;
  readonly isComposing?: boolean;
  readonly repeat?: boolean;
  readonly detail?: number;
  readonly bubbles?: boolean;
  readonly cancelable?: boolean;
  readonly clientX?: number;
  readonly clientY?: number;
  /** 0 the main button, 1 the middle, 2 the secondary. */
  readonly button?: number;
  /** The other element of a focus change, the one focus came from or goes to. */
  readonly relatedTarget?: FakeTarget | null;
  /** The button a form was submitted with. */
  readonly submitter?: FakeElement | null;
  readonly data?: string | null;
  readonly inputType?: string;
  /** The time the event carries, as `performance.now()` answers it; left out, the clock's at its first dispatch. */
  readonly timeStamp?: number;
}

/** An event a test dispatches: the fields the modules read, and whether a handler prevented its default. */
export class FakeEvent {
  /** The node the event was dispatched at; kept after the dispatch, as in the DOM. */
  target: FakeTarget | null = null;
  /** The node whose listener is running; null outside a dispatch. */
  currentTarget: FakeTarget | null = null;
  /** 0 outside a dispatch, 1 capturing, 2 at the target, 3 bubbling. */
  eventPhase = 0;
  defaultPrevented = false;
  readonly isTrusted: boolean;
  readonly bubbles: boolean;
  readonly cancelable: boolean;
  readonly key: string;
  readonly code: string;
  readonly keyCode: number;
  /** The legacy alias of `keyCode` for a key event. */
  readonly which: number;
  readonly shiftKey: boolean;
  readonly ctrlKey: boolean;
  readonly metaKey: boolean;
  readonly altKey: boolean;
  readonly isComposing: boolean;
  readonly repeat: boolean;
  /** A click's count: 1 for a single click, 2 for a double click's second, 0 for a keyboard's. */
  readonly detail: number;
  readonly clientX: number;
  readonly clientY: number;
  readonly button: number;
  readonly relatedTarget: FakeTarget | null;
  readonly submitter: FakeElement | null;
  readonly data: string | null;
  readonly inputType: string;
  /** When the event was made, as `performance.now()` answers it: the window's clock at its first dispatch, 0 before, unless given. */
  timeStamp: number;
  private stamped: boolean;
  /** The dispatch's own bookkeeping (dispatchFake's), not a test's. */
  readonly dispatchState = {
    dispatching: false,
    dispatched: false,
    stopped: false,
    stoppedNow: false,
    passive: false,
    path: [] as FakeTarget[],
  };

  constructor(
    readonly type: string,
    init: FakeEventInit = {},
  ) {
    this.bubbles = init.bubbles ?? BUBBLING_EVENTS.has(type);
    this.cancelable = init.cancelable ?? CANCELABLE_EVENTS.has(type);
    this.isTrusted = init.trusted ?? false;
    this.key = init.key ?? '';
    const keyed = KEY_EVENTS.has(type);
    this.code = init.code ?? (keyed ? keyCodeNameOf(this.key) : '');
    this.keyCode = init.keyCode ?? (keyed ? keyCodeOf(this.key) : 0);
    this.which = this.keyCode;
    this.shiftKey = init.shiftKey ?? false;
    this.ctrlKey = init.ctrlKey ?? false;
    this.metaKey = init.metaKey ?? false;
    this.altKey = init.altKey ?? false;
    this.isComposing = init.isComposing ?? false;
    this.repeat = init.repeat ?? false;
    this.detail = init.detail ?? 0;
    this.clientX = init.clientX ?? 0;
    this.clientY = init.clientY ?? 0;
    this.button = init.button ?? 0;
    this.relatedTarget = init.relatedTarget ?? null;
    this.submitter = init.submitter ?? null;
    this.data = init.data ?? null;
    this.inputType = init.inputType ?? '';
    this.timeStamp = init.timeStamp ?? 0;
    this.stamped = init.timeStamp !== undefined;
  }

  /** Gives the event the time `now` the first time it is dispatched; an event stamped already, or given a time, keeps it. */
  stampOnce(now: number): void {
    if (this.stamped) return;
    this.timeStamp = now;
    this.stamped = true;
  }

  /** Cancels the default action, but only of a cancelable event and not from a passive listener, as the DOM does. */
  preventDefault(): void {
    if (this.cancelable && !this.dispatchState.passive) this.defaultPrevented = true;
  }

  /**
   * Stops the event reaching the nodes after the one whose listener is running; the node's other listeners still run.
   */
  stopPropagation(): void {
    this.dispatchState.stopped = true;
  }

  /** Stops the event at once: not even the running node's later listeners see it. */
  stopImmediatePropagation(): void {
    this.dispatchState.stopped = true;
    this.dispatchState.stoppedNow = true;
  }

  /** The nodes the event is going through, the target first; empty outside a dispatch. */
  composedPath(): FakeTarget[] {
    return [...this.dispatchState.path];
  }
}

type FakeListener = (event: FakeEvent) => void;
type FakeListenerLike = FakeListener | { handleEvent(event: FakeEvent): void };

/** The options of addEventListener the fake models; `signal` is not, and is refused. */
export interface FakeListenerOptions {
  readonly capture?: boolean;
  readonly once?: boolean;
  readonly passive?: boolean;
  readonly signal?: AbortSignal;
}

interface ListenerEntry {
  readonly type: string;
  readonly handler: FakeListenerLike;
  readonly capture: boolean;
  readonly once: boolean;
  /** What the listener asked for; undefined when it did not say, which a browser decides by the node and the type. */
  readonly passive: boolean | undefined;
  removed: boolean;
}

function readOptions(options?: boolean | FakeListenerOptions): {
  capture: boolean;
  once: boolean;
  passive: boolean | undefined;
} {
  if (typeof options === 'boolean') return { capture: options, once: false, passive: undefined };
  if (options?.signal !== undefined) throw new Error('addEventListener: the fake DOM does not model the signal option');
  return { capture: options?.capture ?? false, once: options?.once ?? false, passive: options?.passive };
}

/**
 * The events a browser makes passive by default for a listener on the window, document, html or body, by engine.
 * Chromium and Firefox measured: all four are passive for wheel in both, and for touchstart and touchmove in Chromium
 * only (Firefox's touch listeners are not passive anywhere). WebKit's, not measured, is played as Chromium's (Safari
 * made them passive in 11.1).
 */
const PASSIVE_AT_THE_ROOT: Readonly<Record<FakeEngine, ReadonlySet<string>>> = {
  chromium: new Set(['wheel', 'mousewheel', 'touchstart', 'touchmove']),
  firefox: new Set(['wheel', 'mousewheel']),
  webkit: new Set(['wheel', 'mousewheel', 'touchstart', 'touchmove']),
};

/** The engine a node's document plays. */
function engineOf(node: FakeTarget): FakeEngine {
  if (node instanceof FakeElement) return node.ownerDocument.engine;
  if (node instanceof FakeDocument) return node.engine;
  return (node as { readonly document?: FakeDocument }).document?.engine ?? 'chromium';
}

/**
 * Whether a listener is passive: as it asked, else, for a scrolling event on the window, the document, the html or the
 * body, as a browser makes it (so that scrolling is never held up by a page: its `preventDefault` does nothing).
 */
function isPassive(node: FakeTarget, entry: ListenerEntry, type: string): boolean {
  if (entry.passive !== undefined) return entry.passive;
  if (!PASSIVE_AT_THE_ROOT[engineOf(node)].has(type)) return false;
  return !(node instanceof FakeElement) || node.tagName === 'BODY' || node.tagName === 'HTML';
}

/** The listeners of one target: a handler is added once for its type and capture flag, as the DOM does. */
export class ListenerRegistry {
  private entries: ListenerEntry[] = [];

  add(type: string, handler: FakeListenerLike, options?: boolean | FakeListenerOptions): void {
    const { capture, once, passive } = readOptions(options);
    if (this.entries.some((e) => e.type === type && e.handler === handler && e.capture === capture)) return;
    this.entries.push({ type, handler, capture, once, passive, removed: false });
  }

  remove(type: string, handler: FakeListenerLike, options?: boolean | FakeListenerOptions): void {
    const { capture } = readOptions(options);
    this.entries
      .filter((e) => e.type === type && e.handler === handler && e.capture === capture)
      .forEach((e) => {
        this.drop(e);
      });
  }

  /** How many listeners of `type` are registered now. */
  count(type: string): number {
    return this.entries.filter((e) => e.type === type).length;
  }

  /** A copy of the listeners of `type`, for a dispatch to walk while listeners come and go. */
  list(type: string): ListenerEntry[] {
    return this.entries.filter((e) => e.type === type);
  }

  drop(entry: ListenerEntry): void {
    entry.removed = true;
    this.entries = this.entries.filter((e) => e !== entry);
  }
}

/** Anything an event goes through: an element, a document, a window. */
export interface FakeTarget {
  readonly registry: ListenerRegistry;
  /** The next node on an event's path: an element's parent, the root's document, the document's window. */
  eventParent(): FakeTarget | null;
  addEventListener(type: string, handler: FakeListenerLike, options?: boolean | FakeListenerOptions): void;
  removeEventListener(type: string, handler: FakeListenerLike, options?: boolean | FakeListenerOptions): void;
  dispatchEvent(event: FakeEvent): boolean;
  /** How many listeners of `type` are registered now. */
  listening(type: string): number;
}

/** Whether `inner` is `outer` or below it on the event path. */
function isOnPathBelow(inner: FakeTarget, outer: FakeTarget): boolean {
  for (let node: FakeTarget | null = inner; node !== null; node = node.eventParent()) if (node === outer) return true;
  return false;
}

/** Runs the listeners of one node for one phase; returns the errors the listeners threw. */
function invoke(node: FakeTarget, event: FakeEvent, phase: 1 | 2 | 3, capture: boolean, errors: unknown[]): void {
  const state = event.dispatchState;
  if (state.stopped) return;
  event.currentTarget = node;
  event.eventPhase = phase;
  for (const entry of node.registry.list(event.type)) {
    if (entry.removed || entry.capture !== capture) continue;
    if (entry.once) node.registry.drop(entry);
    state.passive = isPassive(node, entry, event.type);
    try {
      if (typeof entry.handler === 'function') entry.handler.call(node, event);
      else entry.handler.handleEvent(event);
    } catch (error) {
      errors.push(error);
    }
    state.passive = false;
    if (state.stoppedNow) break;
  }
}

/**
 * The DOM's dispatch: the event's target is `target` (an event a test already gave a `target` inside `target` keeps it,
 * as the old fake allowed), its path runs from the target up through the ancestors, the document and the window; the
 * capture listeners run from the outside in, the target's capture then its bubble listeners, then the bubble listeners
 * outwards if the event bubbles. A listener that throws does not stop the others; the first error is thrown when the
 * dispatch is over (more than one: an AggregateError). Returns whether no listener prevented the default.
 */
export function dispatchFake(target: FakeTarget, event: FakeEvent): boolean {
  const state = event.dispatchState;
  if (state.dispatching) throw domError('InvalidStateError', `the ${event.type} event is already being dispatched`);
  settleTarget(target, event);
  const path: FakeTarget[] = [];
  for (let node: FakeTarget | null = target; node !== null; node = node.eventParent()) path.push(node);
  state.dispatching = true;
  state.path = path;
  event.stampOnce(clockOf(path));
  const errors: unknown[] = [];
  for (let i = path.length - 1; i >= 0; i -= 1) invoke(path[i] as FakeTarget, event, i === 0 ? 2 : 1, true, errors);
  for (let i = 0; i < path.length && (i === 0 || event.bubbles); i += 1) {
    invoke(path[i] as FakeTarget, event, i === 0 ? 2 : 3, false, errors);
  }
  event.eventPhase = 0;
  event.currentTarget = null;
  state.dispatching = false;
  state.dispatched = true;
  state.stopped = false;
  state.stoppedNow = false;
  state.path = [];
  if (errors.length === 1) throw errors[0];
  if (errors.length > 1) throw new AggregateError(errors, `${String(errors.length)} listeners threw`);
  return !event.defaultPrevented;
}

/** What `performance.now()` answers in the page a dispatch happens in: its window's, found from the target, 0 where there is none. */
function clockOf(path: readonly FakeTarget[]): number {
  for (const node of path) {
    // A window has the clock, an element reaches it by its document; a document is followed on its path by its window.
    const holder = node as Partial<{ performance: { now(): number }; ownerDocument: { clock(): number } | null }>;
    if (holder.performance !== undefined) return holder.performance.now();
    if (holder.ownerDocument !== undefined && holder.ownerDocument !== null) return holder.ownerDocument.clock();
  }
  return 0;
}

/** Gives the event its target: `target`, unless a test set one inside it on an event not yet dispatched. */
function settleTarget(target: FakeTarget, event: FakeEvent): void {
  const preset = event.target;
  if (event.dispatchState.dispatched || preset === null || preset === target) {
    event.target = target;
    return;
  }
  if (!isOnPathBelow(preset, target)) {
    throw new Error(`dispatch: the event's target must be inside the node it is dispatched at (${event.type})`);
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// Selectors

interface AttrTest {
  readonly name: string;
  readonly op: string;
  readonly value: string;
  readonly insensitive: boolean;
  readonly sensitive: boolean;
}

type Pseudo =
  { readonly kind: 'not' | 'is'; readonly list: Complex[] } | { readonly kind: 'name'; readonly name: string };

interface Compound {
  tag: string | null;
  readonly ids: string[];
  readonly classes: string[];
  readonly attrs: AttrTest[];
  readonly pseudos: Pseudo[];
}

interface Step {
  readonly compound: Compound;
  /** How this step's element relates to the previous (left) step's: null for the first. */
  readonly combinator: ' ' | '>' | '+' | '~' | null;
}

type Complex = Step[];

const SIMPLE_PSEUDOS = new Set([
  'disabled',
  'enabled',
  'checked',
  'first-child',
  'last-child',
  'only-child',
  'empty',
  'focus',
  'focus-within',
  'root',
  'scope',
]);
const ATTRIBUTE_OPERATORS = ['~=', '|=', '^=', '$=', '*=', '='];
/** The attributes whose values HTML matches without regard to case in a selector. */
const CASE_BLIND_ATTRIBUTES = new Set([
  'accept',
  'accept-charset',
  'align',
  'alink',
  'axis',
  'bgcolor',
  'charset',
  'checked',
  'clear',
  'codetype',
  'color',
  'compact',
  'declare',
  'defer',
  'dir',
  'direction',
  'disabled',
  'enctype',
  'face',
  'frame',
  'hreflang',
  'http-equiv',
  'lang',
  'language',
  'link',
  'media',
  'method',
  'multiple',
  'nohref',
  'noresize',
  'noshade',
  'nowrap',
  'readonly',
  'rel',
  'rev',
  'rules',
  'scope',
  'scrolling',
  'selected',
  'shape',
  'target',
  'text',
  'type',
  'valign',
  'valuetype',
  'vlink',
]);

const isLetter = (ch: string): boolean => (ch >= 'a' && ch <= 'z') || (ch >= 'A' && ch <= 'Z');
const isDigit = (ch: string): boolean => ch >= '0' && ch <= '9';
const isHex = (ch: string): boolean => isDigit(ch) || (ch >= 'a' && ch <= 'f') || (ch >= 'A' && ch <= 'F');
const isNameStart = (ch: string): boolean => isLetter(ch) || ch === '_' || ch.charCodeAt(0) >= 0x80;

/** Reads a selector list; every refusal names the selector, whole. */
class SelectorParser {
  private pos = 0;

  constructor(private readonly src: string) {}

  parse(): Complex[] {
    const list = this.list();
    if (this.pos < this.src.length) this.fail();
    return list;
  }

  private fail(): never {
    throw domError('SyntaxError', `"${this.src}" is not a valid selector`);
  }

  private unsupported(what: string): never {
    throw new Error(`the fake DOM does not support the selector "${this.src}": ${what}`);
  }

  private peek(offset = 0): string {
    return this.src.charAt(this.pos + offset);
  }

  /** Skips white space; whether there was any. */
  private skipSpace(): boolean {
    const start = this.pos;
    while (' \t\n\r\f'.includes(this.peek()) && this.pos < this.src.length) this.pos += 1;
    return this.pos > start;
  }

  private list(): Complex[] {
    const out: Complex[] = [this.complex()];
    while (this.peek() === ',') {
      this.pos += 1;
      out.push(this.complex());
    }
    return out;
  }

  private complex(): Complex {
    this.skipSpace();
    const steps: Step[] = [{ compound: this.compound(), combinator: null }];
    for (;;) {
      const spaced = this.skipSpace();
      const ch = this.peek();
      if (ch === '' || ch === ',' || ch === ')') return steps;
      let combinator: ' ' | '>' | '+' | '~' = ' ';
      if (ch === '>' || ch === '+' || ch === '~') {
        combinator = ch;
        this.pos += 1;
        this.skipSpace();
      } else if (!spaced) this.fail();
      steps.push({ compound: this.compound(), combinator });
    }
  }

  private compound(): Compound {
    const compound: Compound = { tag: null, ids: [], classes: [], attrs: [], pseudos: [] };
    if (this.peek() === '*') {
      this.pos += 1;
      compound.tag = '*';
      this.noNamespace();
    } else if (this.identStartsAt(this.pos)) {
      compound.tag = this.ident();
      this.noNamespace();
    }
    let any = compound.tag !== null;
    for (;;) {
      const ch = this.peek();
      if (ch === '#') {
        this.pos += 1;
        compound.ids.push(this.ident());
      } else if (ch === '.') {
        this.pos += 1;
        compound.classes.push(this.ident());
      } else if (ch === '[') compound.attrs.push(this.attribute());
      else if (ch === ':') compound.pseudos.push(this.pseudo());
      else break;
      any = true;
    }
    if (!any) this.fail();
    return compound;
  }

  private noNamespace(): void {
    if (this.peek() === '|' && this.peek(1) !== '=') this.unsupported('a namespace prefix');
  }

  private identStartsAt(pos: number): boolean {
    const ch = this.src.charAt(pos);
    if (ch === '\\') return pos + 1 < this.src.length;
    if (ch === '-') {
      const next = this.src.charAt(pos + 1);
      return next === '-' || isNameStart(next) || (next === '\\' && pos + 2 < this.src.length);
    }
    return ch !== '' && isNameStart(ch);
  }

  private ident(): string {
    if (!this.identStartsAt(this.pos)) this.fail();
    let out = '';
    while (this.pos < this.src.length) {
      const ch = this.peek();
      if (ch === '\\') out += this.escape();
      else if (isLetter(ch) || isDigit(ch) || ch === '_' || ch === '-' || ch.charCodeAt(0) >= 0x80) {
        out += ch;
        this.pos += 1;
      } else break;
    }
    return out;
  }

  /** A backslash escape: up to six hex digits (and the white space after), or the next character as it is. */
  private escape(): string {
    this.pos += 1;
    if (this.pos >= this.src.length) this.fail();
    let hex = '';
    while (hex.length < 6 && isHex(this.peek())) {
      hex += this.peek();
      this.pos += 1;
    }
    if (hex === '') {
      const ch = this.peek();
      this.pos += 1;
      return ch;
    }
    if (' \t\n\r\f'.includes(this.peek()) && this.pos < this.src.length) this.pos += 1;
    return String.fromCodePoint(Number.parseInt(hex, 16));
  }

  private quoted(): string {
    const quote = this.peek();
    this.pos += 1;
    let out = '';
    while (this.peek() !== quote) {
      if (this.pos >= this.src.length) this.fail();
      if (this.peek() === '\\') out += this.escape();
      else {
        out += this.peek();
        this.pos += 1;
      }
    }
    this.pos += 1;
    return out;
  }

  private attribute(): AttrTest {
    this.pos += 1;
    this.skipSpace();
    const name = this.ident();
    if (this.peek() === '|' && this.peek(1) !== '=') this.unsupported('a namespace prefix on an attribute');
    this.skipSpace();
    if (this.peek() === ']') {
      this.pos += 1;
      return { name, op: '', value: '', insensitive: false, sensitive: false };
    }
    const op = ATTRIBUTE_OPERATORS.find((candidate) => this.src.startsWith(candidate, this.pos));
    if (op === undefined) this.fail();
    this.pos += op.length;
    this.skipSpace();
    const value = this.peek() === '"' || this.peek() === "'" ? this.quoted() : this.ident();
    this.skipSpace();
    const flag = this.peek().toLowerCase();
    if (flag === 'i' || flag === 's') {
      this.pos += 1;
      this.skipSpace();
    }
    if (this.peek() !== ']') this.fail();
    this.pos += 1;
    return { name, op, value, insensitive: flag === 'i', sensitive: flag === 's' };
  }

  private pseudo(): Pseudo {
    this.pos += 1;
    if (this.peek() === ':') this.unsupported('a pseudo-element');
    const name = this.ident().toLowerCase();
    if (this.peek() === '(') {
      if (name !== 'not' && name !== 'is' && name !== 'where') this.unsupported(`the pseudo-class :${name}()`);
      this.pos += 1;
      const list = this.list();
      if (this.peek() !== ')') this.fail();
      this.pos += 1;
      return { kind: name === 'not' ? 'not' : 'is', list };
    }
    if (!SIMPLE_PSEUDOS.has(name)) this.unsupported(`the pseudo-class :${name}`);
    return { kind: 'name', name };
  }
}

const parsed = new Map<string, Complex[]>();

function parseSelector(source: string): Complex[] {
  const known = parsed.get(source);
  if (known !== undefined) return known;
  const list = new SelectorParser(source).parse();
  parsed.set(source, list);
  return list;
}

function attributeMatches(element: FakeElement, test: AttrTest): boolean {
  const have = element.getAttribute(test.name);
  if (have === null) return false;
  if (test.op === '') return true;
  const blind =
    test.insensitive ||
    (!test.sensitive && element.namespaceURI === HTML_NS && CASE_BLIND_ATTRIBUTES.has(test.name.toLowerCase()));
  const a = blind ? have.toLowerCase() : have;
  const b = blind ? test.value.toLowerCase() : test.value;
  switch (test.op) {
    case '=':
      return a === b;
    case '~=':
      return b !== '' && !/\s/.test(b) && a.split(/\s+/).includes(b);
    case '|=':
      return a === b || a.startsWith(`${b}-`);
    case '^=':
      return b !== '' && a.startsWith(b);
    case '$=':
      return b !== '' && a.endsWith(b);
    default:
      return b !== '' && a.includes(b);
  }
}

function pseudoMatches(element: FakeElement, pseudo: Pseudo, scope: FakeElement | null): boolean {
  if (pseudo.kind !== 'name') {
    const any = pseudo.list.some((c) => matchesComplex(element, c, scope));
    return pseudo.kind === 'not' ? !any : any;
  }
  const parent = element.parentElement;
  const active = element.ownerDocument.focusedElement();
  switch (pseudo.name) {
    case 'disabled':
      return element.isFormControl() && element.isDisabledControl();
    case 'enabled':
      return element.isFormControl() && !element.isDisabledControl();
    case 'checked':
      return element.tagName === 'INPUT' && ['checkbox', 'radio'].includes(element.type) && element.checked;
    case 'first-child':
      return parent === null || parent.elementChildren()[0] === element;
    case 'last-child':
      return parent === null || parent.elementChildren().at(-1) === element;
    case 'only-child':
      return parent === null || parent.elementChildren().length === 1;
    case 'empty':
      return element.childNodes.every((c) => c instanceof FakeText && c.data === '');
    case 'focus':
      return active === element;
    case 'focus-within':
      return active !== null && element.contains(active);
    case 'root':
      return element === element.ownerDocument.documentElement;
    default:
      return scope === null ? element === element.ownerDocument.documentElement : element === scope;
  }
}

function compoundMatches(element: FakeElement, c: Compound, scope: FakeElement | null): boolean {
  if (c.tag !== null && c.tag !== '*') {
    const want = element.namespaceURI === HTML_NS ? c.tag.toLowerCase() : c.tag;
    if (element.localName !== want) return false;
  }
  if (c.ids.some((id) => element.id !== id)) return false;
  if (c.classes.length > 0) {
    const have = element.classList;
    if (!c.classes.every((name) => have.contains(name))) return false;
  }
  return c.attrs.every((a) => attributeMatches(element, a)) && c.pseudos.every((p) => pseudoMatches(element, p, scope));
}

function stepMatches(element: FakeElement, steps: Complex, index: number, scope: FakeElement | null): boolean {
  const step = steps[index];
  if (step === undefined || !compoundMatches(element, step.compound, scope)) return false;
  if (index === 0) return true;
  switch (step.combinator) {
    case '>': {
      const parent = element.parentElement;
      return parent !== null && stepMatches(parent, steps, index - 1, scope);
    }
    case '+': {
      const prev = element.previousElementSibling;
      return prev !== null && stepMatches(prev, steps, index - 1, scope);
    }
    case '~': {
      for (let prev = element.previousElementSibling; prev !== null; prev = prev.previousElementSibling) {
        if (stepMatches(prev, steps, index - 1, scope)) return true;
      }
      return false;
    }
    default: {
      for (let up = element.parentElement; up !== null; up = up.parentElement) {
        if (stepMatches(up, steps, index - 1, scope)) return true;
      }
      return false;
    }
  }
}

function matchesComplex(element: FakeElement, complex: Complex, scope: FakeElement | null): boolean {
  return stepMatches(element, complex, complex.length - 1, scope);
}

function matchesList(element: FakeElement, list: Complex[], scope: FakeElement | null): boolean {
  return list.some((complex) => matchesComplex(element, complex, scope));
}

/** The elements below `root` (the whole document for a document) that match, in document order. */
function queryFrom(root: FakeElement | FakeDocument, selector: string, firstOnly: boolean): FakeElement[] {
  const list = parseSelector(selector);
  const scope = root instanceof FakeElement ? root : null;
  const pool =
    root instanceof FakeElement ? root.descendants() : [root.documentElement, ...root.documentElement.descendants()];
  const found: FakeElement[] = [];
  for (const element of pool) {
    if (!matchesList(element, list, scope)) continue;
    found.push(element);
    if (firstOnly) break;
  }
  return found;
}

// ---------------------------------------------------------------------------------------------------------------------
// Style, class list and dataset

/** The properties whose values are lengths: a browser ignores a bare number there, so the fake refuses it. */
const LENGTH_PROPERTIES = new Set([
  'width',
  'height',
  'min-width',
  'min-height',
  'max-width',
  'max-height',
  'top',
  'left',
  'right',
  'bottom',
]);
const LENGTH_KEYWORDS = new Set([
  'auto',
  'none',
  'inherit',
  'initial',
  'unset',
  'revert',
  'fit-content',
  'min-content',
  'max-content',
  'normal',
]);
const LENGTH_UNITS = new Set([
  'px',
  'em',
  'rem',
  '%',
  'vh',
  'vw',
  'vmin',
  'vmax',
  'ch',
  'ex',
  'cm',
  'mm',
  'in',
  'pt',
  'pc',
  'svh',
  'svw',
  'lvh',
  'lvw',
  'dvh',
  'dvw',
  'cqw',
  'cqh',
]);
// A number and its unit, or no unit: "12.5px" gives "px", "-.5rem" gives "rem", "50%" gives "%", "0" gives "". Not
// "px" (no number), not "1." (a dot with no digit after it).
const NUMBER_AND_UNIT = /^[+-]?(?:\d+(?:\.\d+)?|\.\d+)([a-z%]*)$/i;
// A CSS function call: "calc(100% - 8px)", "var(--w)", "min(10px, 2rem)". Not "calc".
const CSS_FUNCTION = /^[a-z-]+\(.*\)$/i;

/**
 * Whether a browser would take `text` for a length: a number with a unit (a bare zero too), a keyword or a function.
 */
function isLength(text: string): boolean {
  const unit = NUMBER_AND_UNIT.exec(text)?.[1];
  if (unit !== undefined) return unit === '' ? Number.parseFloat(text) === 0 : LENGTH_UNITS.has(unit.toLowerCase());
  return LENGTH_KEYWORDS.has(text.toLowerCase()) || CSS_FUNCTION.test(text);
}

/**
 * An element's inline style: setProperty, getPropertyValue and removeProperty for any property, the common ones as
 * properties too, and the heights written to it in order, as the message box grows this way (watch-view.ts). A value a
 * browser would ignore is an error here.
 */
class FakeStyle {
  readonly heights: string[] = [];
  private readonly values = new Map<string, { value: string; priority: string }>();

  get height(): string {
    return this.getPropertyValue('height');
  }

  set height(value: string) {
    this.setProperty('height', value);
  }

  get width(): string {
    return this.getPropertyValue('width');
  }

  set width(value: string) {
    this.setProperty('width', value);
  }

  get left(): string {
    return this.getPropertyValue('left');
  }

  set left(value: string) {
    this.setProperty('left', value);
  }

  get top(): string {
    return this.getPropertyValue('top');
  }

  set top(value: string) {
    this.setProperty('top', value);
  }

  get length(): number {
    return this.values.size;
  }

  get cssText(): string {
    return [...this.values]
      .map(([name, { value, priority }]) => `${name}: ${value}${priority === '' ? '' : ' !'.concat(priority)};`)
      .join(' ');
  }

  item(index: number): string {
    return [...this.values.keys()][index] ?? '';
  }

  /** Sets a property; '' removes it. A custom property keeps its case, any other is lower-cased, as in the DOM. */
  setProperty(name: string, value: string | number, priority = ''): void {
    const property = name.startsWith('--') ? name : name.toLowerCase();
    const text = String(value).trim();
    if (text !== '' && LENGTH_PROPERTIES.has(property) && !isLength(text)) {
      throw new Error(`style.setProperty: "${text}" is not a length for ${property}; a browser ignores it`);
    }
    if (property === 'height') this.heights.push(text);
    if (text === '') this.values.delete(property);
    else this.values.set(property, { value: text, priority });
  }

  getPropertyValue(name: string): string {
    return this.values.get(name.startsWith('--') ? name : name.toLowerCase())?.value ?? '';
  }

  /** Removes a property; answers the value it had. */
  removeProperty(name: string): string {
    const had = this.getPropertyValue(name);
    this.setProperty(name, '');
    return had;
  }
}

/** An element's class list: the class attribute read and written as the DOM's token list does. */
class FakeClassList {
  constructor(private readonly node: FakeElement) {}

  private tokens(): string[] {
    const text = this.node.getAttribute('class') ?? '';
    return [...new Set(text.split(/\s+/).filter((t) => t !== ''))];
  }

  private write(tokens: readonly string[]): void {
    if (tokens.length === 0 && !this.node.hasAttribute('class')) return;
    this.node.setAttribute('class', tokens.join(' '));
  }

  private check(token: string): void {
    if (token === '') throw domError('SyntaxError', 'the token is empty');
    if (/\s/.test(token)) throw domError('InvalidCharacterError', 'the token contains a space');
  }

  get length(): number {
    return this.tokens().length;
  }

  get value(): string {
    return this.node.getAttribute('class') ?? '';
  }

  item(index: number): string | null {
    return this.tokens()[index] ?? null;
  }

  contains(token: string): boolean {
    return this.tokens().includes(token);
  }

  add(...names: string[]): void {
    names.forEach((n) => {
      this.check(n);
    });
    this.write([...new Set([...this.tokens(), ...names])]);
  }

  remove(...names: string[]): void {
    names.forEach((n) => {
      this.check(n);
    });
    this.write(this.tokens().filter((t) => !names.includes(t)));
  }

  /** Adds the token when `force` is true or it is absent and `force` is not given; answers whether it is there now. */
  toggle(token: string, force?: boolean): boolean {
    this.check(token);
    const tokens = this.tokens();
    const has = tokens.includes(token);
    const want = force ?? !has;
    if (want && !has) this.write([...tokens, token]);
    if (!want && has) this.write(tokens.filter((t) => t !== token));
    return want;
  }

  replace(token: string, replacement: string): boolean {
    this.check(token);
    this.check(replacement);
    const tokens = this.tokens();
    if (!tokens.includes(token)) return false;
    this.write([...new Set(tokens.map((t) => (t === token ? replacement : t)))]);
    return true;
  }

  [Symbol.iterator](): Iterator<string> {
    return this.tokens()[Symbol.iterator]();
  }
}

/** `aB` for the attribute `data-a-b`: a hyphen and the letter after it become that letter in capitals. */
const dataAttribute = (name: string): string =>
  'data-'.concat(name.replace(/[A-Z]/g, (letter) => '-'.concat(letter.toLowerCase())));
const dataName = (attribute: string): string =>
  attribute.slice('data-'.length).replace(/-([a-z])/g, (_, letter: string) => letter.toUpperCase());
// A hyphen before a lower-case letter: a name the DOM refuses to turn into an attribute ("a-b"), and never reads back.
const HYPHEN_THEN_LETTER = /-[a-z]/;

/** The element's `dataset`: a live view of its `data-*` attributes, as the DOM's DOMStringMap is. */
function datasetOf(element: FakeElement): Record<string, string | undefined> {
  const names = (): string[] =>
    element
      .getAttributeNames()
      .filter((a) => a.startsWith('data-') && !/[A-Z]/.test(a))
      .map(dataName);
  return new Proxy<Record<string, string | undefined>>(
    {},
    {
      get: (_, prop) =>
        typeof prop === 'string' && !HYPHEN_THEN_LETTER.test(prop)
          ? (element.getAttribute(dataAttribute(prop)) ?? undefined)
          : undefined,
      set: (_, prop, value: unknown) => {
        if (typeof prop !== 'string') return false;
        if (HYPHEN_THEN_LETTER.test(prop)) throw domError('SyntaxError', `"${prop}" is not a valid dataset name`);
        element.setAttribute(dataAttribute(prop), String(value));
        return true;
      },
      deleteProperty: (_, prop) => {
        if (typeof prop === 'string' && !HYPHEN_THEN_LETTER.test(prop)) element.removeAttribute(dataAttribute(prop));
        return true;
      },
      has: (_, prop) => typeof prop === 'string' && names().includes(prop),
      ownKeys: () => names(),
      getOwnPropertyDescriptor: (_, prop) =>
        typeof prop === 'string' && names().includes(prop)
          ? {
              value: element.getAttribute(dataAttribute(prop)) ?? undefined,
              writable: true,
              enumerable: true,
              configurable: true,
            }
          : undefined,
    },
  );
}

// ---------------------------------------------------------------------------------------------------------------------
// Elements

/** The box a test gives an element: what a browser's DOMRect is made from. */
export interface RectInit {
  readonly width: number;
  readonly height: number;
  readonly x?: number;
  readonly y?: number;
  readonly left?: number;
  readonly top?: number;
}

/** A DOMRect's every field. */
export interface FakeRect {
  readonly x: number;
  readonly y: number;
  readonly width: number;
  readonly height: number;
  readonly top: number;
  readonly right: number;
  readonly bottom: number;
  readonly left: number;
}

/** The leniencies of the old fake that a browser does not have; see `FakeDocument.legacy`. */
export interface FakeLegacy {
  /** `activeElement` is null where a browser answers the body. */
  activeElementNull: boolean;
  /** `scrollTop` and `scrollLeft` take any number, not what the content allows, and a smooth scroll is ignored. */
  scrollUnclamped: boolean;
  /** `click()` reaches an element behind an open modal dialog. */
  clickBehindModal: boolean;
  /** A changed scroll position fires no `scroll` event. */
  noScrollEvents: boolean;
  /** A dialog's `close` event is fired by `close()` at once, not a task later. */
  closeEventAtOnce: boolean;
}

/** The three engines a page runs in; where they differ the fake plays the one `FakeDocument.engine` names. */
export type FakeEngine = 'chromium' | 'firefox' | 'webkit';

/**
 * A list a test reads that a browser would keep live. It is a snapshot here: iterating it after the tree changed throws,
 * because what a browser's list would have visited is not what this one holds. Everything else about it is an array's.
 * (A subclass and not an own `Symbol.iterator` on a plain array: that makes V8 take the slow path for every array
 * spread in the process.)
 */
class SnapshotList<T> extends Array<T> {
  static override get [Symbol.species](): ArrayConstructor {
    return Array;
  }

  // Private, so that a comparison of the list with an array (a test's `toEqual`) sees the items and nothing else.
  #frozen: T[] = [];
  #read: () => T[] = () => [];
  #what = '';

  /** Starts watching the tree through `read`, the way this list was made. */
  watch(read: () => T[], what: string): this {
    this.#frozen = Array.prototype.slice.call(this) as T[];
    this.#read = read;
    this.#what = what;
    return this;
  }

  override [Symbol.iterator](): ArrayIterator<T> {
    const frozen = this.#frozen;
    const read = this.#read;
    const what = this.#what;
    const walk = function* (): Generator<T> {
      for (const item of frozen) {
        const now = read();
        if (now.length !== frozen.length || now.some((n, i) => n !== frozen[i])) {
          throw new Error(
            `${what} is a snapshot, not a live list: the tree under it changed since it was read, so a browser's list would have followed the change; read it again`,
          );
        }
        yield item;
      }
    };
    return walk();
  }
}

/** A snapshot of what `read` answers now, which throws when iterated after the answer would be another. */
function snapshotList<T>(read: () => T[], what: string): T[] {
  return (SnapshotList.from(read()) as SnapshotList<T>).watch(read, what);
}

/** Where a default action of a click would have taken the page: a link followed. */
export interface FakeNavigation {
  readonly kind: 'link';
  readonly href: string;
  readonly target: string;
}

const TEXT_INPUT_TYPES = new Set(['text', 'search', 'url', 'tel', 'email', 'password']);
const KNOWN_INPUT_TYPES = new Set([
  ...TEXT_INPUT_TYPES,
  'hidden',
  'checkbox',
  'radio',
  'button',
  'submit',
  'reset',
  'image',
  'file',
  'number',
  'date',
  'time',
  'color',
  'range',
]);
const FORM_CONTROLS = new Set(['BUTTON', 'INPUT', 'SELECT', 'TEXTAREA', 'FIELDSET', 'OPTGROUP', 'OPTION']);

/** The sentences of the fake for a user's action a browser would not let a user make. */
function unreachable(what: string, why: string): Error {
  return new Error(`${what}: the element is ${why}, so a user could not reach it`);
}

/** An element. */
export class FakeElement implements FakeTarget {
  readonly tagName: string;
  readonly localName: string;
  readonly nodeType = 1;
  readonly childNodes: FakeNode[] = [];
  parentNode: FakeElement | null = null;
  /** A checkbox's state. */
  checked = false;
  /** A file input's picked files: null before any pick, as a browser without them gives. */
  files: readonly File[] | null = null;
  offsetWidth = 0;
  offsetHeight = 0;
  /** The box `getBoundingClientRect` answers, which a test gives. */
  rect: RectInit = { width: 0, height: 0 };
  /**
   * The content box, inside the padding and the border, when a test gives one that is not the whole of `rect`: what a
   * ResizeObserver reports as the element's size. Left out, the content is the whole box.
   */
  content: { readonly width: number; readonly height: number } | null = null;
  private displayNone_ = false;
  private visibilityHidden_ = false;
  /** Scroll and size metrics, which a test gives (nothing lays the page out), and the position kept within them. */
  private readonly metrics = { scrollHeight: 0, scrollWidth: 0, clientHeight: 0, clientWidth: 0 };
  private readonly position = { top: 0, left: 0 };
  /** The inline style any page code writes. */
  readonly style = new FakeStyle();
  /** Each scrollIntoView's options, in order, and the last focus's. */
  readonly scrolledIntoView: (ScrollIntoViewOptions | undefined)[] = [];
  focusedWith: FocusOptions | undefined;
  /** How many times a dialog was shown modal (showModal), as against opened by its attribute. */
  modalShows = 0;
  /** A dialog's return value, the one its last `close` was given. */
  returnValue = '';
  readonly registry = new ListenerRegistry();
  private readonly attributes = new Map<string, string>();
  private dataset_: Record<string, string | undefined> | undefined;
  private classList_: FakeClassList | undefined;
  /** An input's or textarea's typed value, and its selected range. */
  private typed = '';
  private selection = { start: 0, end: 0 };
  /** Whether a person has edited the text since the last `change` event, which fires when they leave the field. */
  private changePending = false;
  /** A select's chosen option; null when a value no option has was set; undefined when none was chosen. */
  private chosen: FakeElement | null | undefined;
  /** The element that had focus when this dialog was shown modal, which gets it back at close. */
  private focusBeforeModal: FakeElement | null = null;

  constructor(
    readonly ownerDocument: FakeDocument,
    tag: string,
    readonly namespaceURI: string = HTML_NS,
  ) {
    const html = namespaceURI === HTML_NS;
    this.localName = html ? tag.toLowerCase() : tag;
    this.tagName = html ? tag.toUpperCase() : tag;
  }

  // --- scrolling

  get scrollHeight(): number {
    return this.metrics.scrollHeight;
  }

  set scrollHeight(value: number) {
    this.metrics.scrollHeight = value;
    this.keepScrollInside();
  }

  get scrollWidth(): number {
    return this.metrics.scrollWidth;
  }

  set scrollWidth(value: number) {
    this.metrics.scrollWidth = value;
    this.keepScrollInside();
  }

  get clientHeight(): number {
    return this.metrics.clientHeight;
  }

  set clientHeight(value: number) {
    this.metrics.clientHeight = value;
    this.keepScrollInside();
  }

  get clientWidth(): number {
    return this.metrics.clientWidth;
  }

  set clientWidth(value: number) {
    this.metrics.clientWidth = value;
    this.keepScrollInside();
  }

  /**
   * The scroll position, which a browser holds between 0 and what the content leaves to scroll (scrollHeight less
   * clientHeight), also when the content later shrinks. Until the document is made `strict()` it takes any number.
   */
  get scrollTop(): number {
    return this.position.top;
  }

  set scrollTop(value: number) {
    const before = this.position.top;
    this.position.top = this.ownerDocument.legacy.scrollUnclamped ? value : this.clampScroll(value, 'top');
    if (this.position.top !== before) this.ownerDocument.queueScroll(this);
  }

  get scrollLeft(): number {
    return this.position.left;
  }

  set scrollLeft(value: number) {
    const before = this.position.left;
    this.position.left = this.ownerDocument.legacy.scrollUnclamped ? value : this.clampScroll(value, 'left');
    if (this.position.left !== before) this.ownerDocument.queueScroll(this);
  }

  private clampScroll(value: number, axis: 'top' | 'left'): number {
    const room = axis === 'top' ? this.scrollHeight - this.clientHeight : this.scrollWidth - this.clientWidth;
    const wanted = Number.isFinite(value) ? value : 0;
    return Math.min(Math.max(wanted, 0), Math.max(room, 0));
  }

  /** What a layout does when the content or the box changes size: the position stays within the new room. */
  private keepScrollInside(): void {
    if (this.ownerDocument.legacy.scrollUnclamped) return;
    this.position.top = this.clampScroll(this.position.top, 'top');
    this.position.left = this.clampScroll(this.position.left, 'left');
  }

  // --- the tree

  /**
   * The element children, in order. A browser's list is live; this is a snapshot, so iterating it after the tree under
   * it changed (a `for` loop that removes what it visits, say) throws instead of visiting what a browser would not.
   */
  get children(): FakeElement[] {
    return snapshotList(() => this.elementChildren(), 'children');
  }

  /** The element children as a plain array, for the fake's own use. */
  elementChildren(): FakeElement[] {
    return this.childNodes.filter((c) => c instanceof FakeElement);
  }

  get childElementCount(): number {
    return this.elementChildren().length;
  }

  get parentElement(): FakeElement | null {
    return this.parentNode;
  }

  get firstChild(): FakeNode | null {
    return this.childNodes[0] ?? null;
  }

  get lastChild(): FakeNode | null {
    return this.childNodes.at(-1) ?? null;
  }

  get firstElementChild(): FakeElement | null {
    return this.elementChildren()[0] ?? null;
  }

  get lastElementChild(): FakeElement | null {
    return this.elementChildren().at(-1) ?? null;
  }

  get nextSibling(): FakeNode | null {
    return siblingOf(this, 1);
  }

  get previousSibling(): FakeNode | null {
    return siblingOf(this, -1);
  }

  get nextElementSibling(): FakeElement | null {
    return elementSiblingOf(this, 1);
  }

  get previousElementSibling(): FakeElement | null {
    return elementSiblingOf(this, -1);
  }

  /** This element, then each ancestor, the topmost last. */
  chain(): FakeElement[] {
    const found: FakeElement[] = [this];
    for (let up = this.parentElement; up !== null; up = up.parentElement) found.push(up);
    return found;
  }

  /** Set by a test where the page's stylesheet would give `display: none`: the element is then not rendered. */
  get displayNone(): boolean {
    return this.displayNone_;
  }

  set displayNone(on: boolean) {
    this.displayNone_ = on;
  }

  /** Set by a test where the stylesheet would give `visibility: hidden`: the element, laid out, cannot take focus. */
  get visibilityHidden(): boolean {
    return this.visibilityHidden_;
  }

  set visibilityHidden(on: boolean) {
    this.visibilityHidden_ = on;
  }

  /** Whether this element is in its document: the top of its ancestors is the document's root element. */
  get isConnected(): boolean {
    return this.chain().at(-1) === this.ownerDocument.documentElement;
  }

  /** Whether `node` is this element or below it. */
  contains(node: FakeNode | null): boolean {
    for (let up: FakeNode | null = node; up !== null; up = up.parentNode) if (up === this) return true;
    return false;
  }

  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('');
  }

  /** Replaces the children by one text node, or by none for ''. */
  set textContent(text: string) {
    if (text === '') this.replaceChildren();
    else this.replaceChildren(text);
  }

  get innerHTML(): string {
    throw new Error('innerHTML: the fake DOM has no markup serializer; a page makes elements with createElement');
  }

  /** Only '' (which empties the element) is allowed: the fake has no markup parser. */
  set innerHTML(markup: string) {
    if (markup !== '') {
      throw new Error('innerHTML: the fake DOM has no markup parser; a page makes elements with createElement');
    }
    this.replaceChildren();
  }

  get outerHTML(): string {
    throw new Error('outerHTML: the fake DOM has no markup serializer');
  }

  insertAdjacentHTML(position: string, markup: string): void {
    throw new Error(`insertAdjacentHTML(${position}, ${markup}): the fake DOM has no markup parser`);
  }

  // --- attributes and what reflects them

  private attributeKey(name: string): string {
    return this.namespaceURI === HTML_NS ? name.toLowerCase() : name;
  }

  setAttribute(name: string, value: string | number | boolean): void {
    this.attributes.set(this.attributeKey(name), String(value));
  }

  getAttribute(name: string): string | null {
    return this.attributes.get(this.attributeKey(name)) ?? null;
  }

  hasAttribute(name: string): boolean {
    return this.attributes.has(this.attributeKey(name));
  }

  removeAttribute(name: string): void {
    this.attributes.delete(this.attributeKey(name));
  }

  /** Adds or removes a boolean attribute; answers whether it is there now. */
  toggleAttribute(name: string, force?: boolean): boolean {
    const there = this.hasAttribute(name);
    const want = force ?? !there;
    if (want && !there) this.setAttribute(name, '');
    if (!want && there) this.removeAttribute(name);
    return want;
  }

  getAttributeNames(): string[] {
    return [...this.attributes.keys()];
  }

  get id(): string {
    return this.getAttribute('id') ?? '';
  }

  set id(value: string) {
    this.setAttribute('id', value);
  }

  get title(): string {
    return this.getAttribute('title') ?? '';
  }

  set title(value: string) {
    this.setAttribute('title', value);
  }

  get name(): string {
    return this.getAttribute('name') ?? '';
  }

  set name(value: string) {
    this.setAttribute('name', value);
  }

  get placeholder(): string {
    return this.getAttribute('placeholder') ?? '';
  }

  set placeholder(value: string) {
    this.setAttribute('placeholder', value);
  }

  /** Reflected by the `hidden`, `disabled` and `inert` attributes, as the DOM reflects them. */
  get hidden(): boolean {
    return this.hasAttribute('hidden');
  }

  set hidden(on: boolean) {
    this.toggleAttribute('hidden', on);
  }

  get disabled(): boolean {
    return this.hasAttribute('disabled');
  }

  set disabled(on: boolean) {
    this.toggleAttribute('disabled', on);
  }

  get inert(): boolean {
    return this.hasAttribute('inert');
  }

  set inert(on: boolean) {
    this.toggleAttribute('inert', on);
  }

  /** A dialog's `open`. */
  get open(): boolean {
    return this.hasAttribute('open');
  }

  set open(on: boolean) {
    this.toggleAttribute('open', on);
  }

  /** The control's type: a button's is `submit` unless it says otherwise, an input's `text`; else the attribute. */
  get type(): string {
    const given = (this.getAttribute('type') ?? '').toLowerCase();
    if (this.tagName === 'BUTTON') return ['button', 'reset', 'submit'].includes(given) ? given : 'submit';
    if (this.tagName === 'INPUT') return KNOWN_INPUT_TYPES.has(given) ? given : 'text';
    return given;
  }

  set type(value: string) {
    this.setAttribute('type', value);
  }

  /** The `data-*` attributes, with `data-a-b` as `aB`. */
  get dataset(): Record<string, string | undefined> {
    this.dataset_ ??= datasetOf(this);
    return this.dataset_;
  }

  get className(): string {
    const value = this.getAttribute('class') ?? '';
    // On an SVG element it is an SVGAnimatedString, which is not a string and which a page cannot assign.
    return this.namespaceURI === SVG_NS
      ? (Object.freeze({ baseVal: value, animVal: value }) as unknown as string)
      : value;
  }

  /** Sets the `class` attribute, as the DOM's className does; on an SVG element it throws, as the DOM's does. */
  set className(names: string) {
    if (this.namespaceURI === SVG_NS) {
      throw new TypeError('Cannot set property className of an SVGElement, which has only a getter');
    }
    this.setAttribute('class', names);
  }

  get classList(): FakeClassList {
    this.classList_ ??= new FakeClassList(this);
    return this.classList_;
  }

  /** A select's options, in order. */
  get options(): FakeElement[] {
    return this.elementChildren().filter((c) => c.tagName === 'OPTION');
  }

  /**
   * An option's value (its attribute, else its text); a select's chosen option's (an option no longer among its
   * children is not chosen, and then its first enabled option is, as the DOM's selectedness reset gives it), or ''
   * after a value no option has was set; else what was typed or set.
   */
  get value(): string {
    if (this.tagName === 'OPTION') return this.getAttribute('value') ?? this.textContent;
    if (this.valueIsAttribute())
      return this.getAttribute('value') ?? (this.type === 'checkbox' || this.type === 'radio' ? 'on' : '');
    if (this.tagName !== 'SELECT') return this.typed;
    if (this.chosen === null) return '';
    const options = this.options;
    const chosen =
      this.chosen !== undefined && options.includes(this.chosen) ? this.chosen : options.find((o) => !o.disabled);
    return chosen?.value ?? '';
  }

  /** Whether `value` is the attribute itself: a button, and an input that is not a text field (the DOM's value modes). */
  private valueIsAttribute(): boolean {
    if (this.tagName === 'BUTTON') return true;
    return (
      this.tagName === 'INPUT' &&
      ['submit', 'button', 'reset', 'image', 'hidden', 'checkbox', 'radio'].includes(this.type)
    );
  }

  set value(text: string) {
    if (this.valueIsAttribute()) {
      this.setAttribute('value', text);
      return;
    }
    if (this.tagName === 'SELECT') {
      this.chosen = this.options.find((o) => o.value === text) ?? null;
      return;
    }
    this.typed = text;
    this.changePending = false;
    this.selection = { start: text.length, end: text.length };
    if (this.getAttribute('type') === 'file' && text === '') this.files = [];
  }

  // --- querying

  /** The nearest of this element and its ancestors that matches the selector, or null. */
  closest(selector: string): FakeElement | null {
    const list = parseSelector(selector);
    return this.chain().find((up) => matchesList(up, list, this)) ?? null;
  }

  matches(selector: string): boolean {
    return matchesList(this, parseSelector(selector), this);
  }

  querySelector(selector: string): FakeElement | null {
    return queryFrom(this, selector, true)[0] ?? null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    return queryFrom(this, selector, false);
  }

  /** Every descendant of this tag name (any for `*`), in document order; a snapshot, not a live list. */
  getElementsByTagName(name: string): FakeElement[] {
    return snapshotList(
      () =>
        this.descendants().filter(
          (d) => name === '*' || d.localName === (d.namespaceURI === HTML_NS ? name.toLowerCase() : name),
        ),
      'getElementsByTagName',
    );
  }

  /** Every descendant whose classes include all of the space-separated names, in document order. */
  getElementsByClassName(names: string): FakeElement[] {
    const wanted = names.split(/\s+/).filter((n) => n !== '');
    return snapshotList(
      () => this.descendants().filter((d) => wanted.length > 0 && wanted.every((n) => d.classList.contains(n))),
      'getElementsByClassName',
    );
  }

  /** Every descendant element, depth first, in document order. */
  descendants(): FakeElement[] {
    return this.elementChildren().flatMap((c) => [c, ...c.descendants()]);
  }

  // --- changing the tree

  append(...nodes: readonly (FakeNode | string)[]): void {
    for (const node of nodes) this.adopt(node, this.childNodes.length);
  }

  /** Inserts the nodes before the first child, in order, as the DOM's `prepend` does. */
  prepend(...nodes: readonly (FakeNode | string)[]): void {
    nodes.forEach((node, i) => {
      this.adopt(node, i);
    });
  }

  appendChild<T extends FakeNode>(node: T): T {
    this.append(node);
    return node;
  }

  insertBefore(node: FakeNode, reference: FakeNode | null): FakeNode {
    if (reference === null) {
      this.append(node);
      return node;
    }
    if (reference.parentNode !== this) throw new Error('insertBefore: the reference node is not a child of this node');
    detach(node);
    this.adopt(node, this.childNodes.indexOf(reference));
    return node;
  }

  removeChild<T extends FakeNode>(child: T): T {
    if (child.parentNode !== this) throw domError('NotFoundError', 'removeChild: the node is not a child of this node');
    detach(child);
    return child;
  }

  replaceChildren(...nodes: readonly (FakeNode | string)[]): void {
    this.childNodes.slice().forEach((child) => {
      this.ownerDocument.releaseFocus(child);
    });
    for (const child of this.childNodes.splice(0)) child.parentNode = null;
    this.append(...nodes);
  }

  /** Takes this element out of its parent, as the DOM's `remove` does. */
  remove(): void {
    detach(this);
  }

  /** Inserts the nodes before this one, in its parent; nothing when it has no parent. */
  before(...nodes: readonly (FakeNode | string)[]): void {
    const parent = this.parentNode;
    if (parent === null) return;
    for (const node of nodes) parent.insertBefore(typeof node === 'string' ? new FakeText(node) : node, this);
  }

  /** Inserts the nodes after this one, in its parent; nothing when it has no parent. */
  after(...nodes: readonly (FakeNode | string)[]): void {
    const parent = this.parentNode;
    if (parent === null) return;
    const next = this.nextSibling;
    for (const node of nodes) parent.insertBefore(typeof node === 'string' ? new FakeText(node) : node, next);
  }

  replaceWith(...nodes: readonly (FakeNode | string)[]): void {
    const parent = this.parentNode;
    if (parent === null) return;
    const next = this.nextSibling;
    detach(this);
    for (const node of nodes) parent.insertBefore(typeof node === 'string' ? new FakeText(node) : node, next);
  }

  private adopt(node: FakeNode | string, at: number): void {
    // An option inserted into a select with none chosen resets it to its first enabled option, as the DOM does.
    if (this.tagName === 'SELECT' && this.chosen === null) this.chosen = undefined;
    const child = typeof node === 'string' ? new FakeText(node) : node;
    if (child instanceof FakeElement && child.contains(this)) {
      throw domError('HierarchyRequestError', 'the node to insert is this node or one of its ancestors');
    }
    detach(child);
    this.childNodes.splice(Math.min(at, this.childNodes.length), 0, child);
    child.parentNode = this;
  }

  // --- rendering, focus and inertness

  /**
   * Whether the element is laid out: nothing above it (or it) is `hidden`, a closed dialog, or given `displayNone`.
   */
  isRendered(): boolean {
    return this.chain().every((up) => !(up.hidden || up.displayNone || (up.tagName === 'DIALOG' && !up.open)));
  }

  /** Whether the element or something above it has the `inert` attribute. */
  private inertByAttribute(): boolean {
    return this.chain().some((up) => up.inert);
  }

  /**
   * Whether the element is inert: by an attribute above it, or because a modal dialog that does not hold it is open.
   */
  isInert(): boolean {
    if (this.inertByAttribute()) return true;
    const modal = this.ownerDocument.topModal();
    return modal !== null && !modal.contains(this);
  }

  isFormControl(): boolean {
    return this.namespaceURI === HTML_NS && FORM_CONTROLS.has(this.tagName);
  }

  /** Whether this is a form control a `disabled` attribute on it, or on a fieldset above it, disables. */
  isDisabledControl(): boolean {
    if (!this.isFormControl()) return false;
    if (this.disabled) return true;
    for (let up = this.parentElement; up !== null; up = up.parentElement) {
      if (up.tagName !== 'FIELDSET' || !up.disabled) continue;
      const legend = up.elementChildren().find((c) => c.tagName === 'LEGEND');
      if (legend === undefined || !legend.contains(this)) return true;
    }
    return false;
  }

  /** The `tabindex` attribute as the HTML rules for parsing an integer read it, or null. */
  private tabIndexAttribute(): number | null {
    // Leading white space, a sign and digits; anything after the digits is ignored: "3" and "3x" are 3, "x" is none.
    const match = /^[\t\n\f\r ]*([+-]?\d+)/.exec(this.getAttribute('tabindex') ?? '');
    return match?.[1] === undefined ? null : Number.parseInt(match[1], 10);
  }

  private isNativelyFocusable(): boolean {
    if (this.namespaceURI !== HTML_NS) return false;
    switch (this.tagName) {
      case 'BUTTON':
      case 'SELECT':
      case 'TEXTAREA':
      case 'IFRAME':
        return true;
      case 'INPUT':
        return this.type !== 'hidden';
      case 'A':
      case 'AREA':
        return this.hasAttribute('href');
      case 'SUMMARY':
        return (
          this.parentElement?.tagName === 'DETAILS' &&
          this.parentElement.elementChildren().find((c) => c.tagName === 'SUMMARY') === this
        );
      default:
        return this.hasAttribute('contenteditable') && this.getAttribute('contenteditable') !== 'false';
    }
  }

  /**
   * The element's tabIndex: the attribute when it is a whole number, else 0 for what takes focus by itself, else -1.
   */
  get tabIndex(): number {
    return this.tabIndexAttribute() ?? (this.isNativelyFocusable() ? 0 : -1);
  }

  set tabIndex(value: number) {
    this.setAttribute('tabindex', String(value));
  }

  /**
   * Whether a browser would give this element focus: it is in the page, laid out, not `visibility: hidden`, not inert
   * (nor behind a modal dialog), not a disabled control, and it takes focus by itself or has a `tabindex`.
   */
  canFocus(): boolean {
    if (!this.isConnected || !this.isRendered() || this.isInert() || this.isDisabledControl()) return false;
    if (this.chain().some((up) => up.visibilityHidden)) return false;
    return this.tabIndexAttribute() !== null || this.isNativelyFocusable() || (this.tagName === 'DIALOG' && this.open);
  }

  /**
   * Whether Safari (engine `webkit`) leaves this element without focus when it is clicked with the mouse: a button, a
   * link, a summary, and an input that is not a text field (a checkbox, a radio button, a button of an input).
   */
  isFocusedByKeyboardOnly(): boolean {
    if (['BUTTON', 'A', 'SUMMARY'].includes(this.tagName)) return true;
    return this.tagName === 'INPUT' && !TEXT_INPUT_TYPES.has(this.type);
  }

  /**
   * Focuses this element if a browser would: the document's activeElement, with `blur` and `focusout` fired on the one
   * that had focus and `focus` and `focusin` on this; the options it was focused with kept for a test. An element that
   * cannot take focus leaves it where it was.
   */
  focus(options?: FocusOptions): void {
    if (!this.canFocus()) return;
    this.focusedWith = options;
    this.ownerDocument.moveFocus(this);
  }

  /** Gives up focus, if this has it. */
  blur(): void {
    if (this.ownerDocument.focusedElement() === this) this.ownerDocument.moveFocus(null);
  }

  /** Records that the page brought this element into view, and how (there is no layout to scroll). */
  scrollIntoView(options?: ScrollIntoViewOptions): void {
    this.scrolledIntoView.push(options);
  }

  /**
   * Sets the scroll position, from a left and a top or from `{left, top}`, through the same limits as `scrollTop`. A
   * smooth scroll is an error once the document is `strict()`: nothing here animates, so the position it would pass
   * through, and the scroll events on the way, are not modelled.
   */
  scrollTo(xOrOptions: number | { left?: number; top?: number; behavior?: string }, y?: number): void {
    if (
      typeof xOrOptions !== 'number' &&
      xOrOptions.behavior === 'smooth' &&
      !this.ownerDocument.legacy.scrollUnclamped
    ) {
      throw new Error(
        'scrollTo: the fake DOM does not model smooth scrolling; scroll with behavior "auto" or "instant"',
      );
    }
    if (typeof xOrOptions === 'number') {
      this.scrollLeft = xOrOptions;
      this.scrollTop = y ?? this.scrollTop;
      return;
    }
    this.scrollLeft = xOrOptions.left ?? this.scrollLeft;
    this.scrollTop = xOrOptions.top ?? this.scrollTop;
  }

  // --- boxes

  /**
   * Every field of a DOMRect, from the box a test gave in `rect` (all zero before). An element that is hidden or not in
   * the page has no box, as in a browser: all zero.
   */
  getBoundingClientRect(): FakeRect {
    const { width, height } = this.rect;
    const sane = (n: number): boolean => Number.isFinite(n) && n >= 0;
    if (!sane(width) || !sane(height)) {
      throw new Error(
        `getBoundingClientRect: the box has no size a browser could give (${String(width)} by ${String(height)})`,
      );
    }
    if (!this.isConnected || !this.isRendered()) {
      return { x: 0, y: 0, width: 0, height: 0, top: 0, left: 0, right: 0, bottom: 0 };
    }
    const left = this.rect.left ?? this.rect.x ?? 0;
    const top = this.rect.top ?? this.rect.y ?? 0;
    return { x: left, y: top, width, height, top, left, right: left + width, bottom: top + height };
  }

  /** The size of the content box, which a ResizeObserver reports: the box, less what `content` takes off; none when not shown. */
  contentSize(): { readonly width: number; readonly height: number } {
    const { width, height } = this.getBoundingClientRect();
    if (width === 0 && height === 0) return { width: 0, height: 0 };
    return this.content ?? { width, height };
  }

  /** The element a browser measures from: the body for a laid-out element, null for one that is not laid out. */
  get offsetParent(): FakeElement | null {
    const body = this.ownerDocument.body;
    if (this === body || this === this.ownerDocument.documentElement) return null;
    return this.isConnected && this.isRendered() ? body : null;
  }

  // --- text controls

  /** Whether this is a text field or area: what typing and a selection act on. */
  isTextEntry(): boolean {
    if (this.namespaceURI !== HTML_NS) return false;
    return this.tagName === 'TEXTAREA' || (this.tagName === 'INPUT' && TEXT_INPUT_TYPES.has(this.type));
  }

  get selectionStart(): number | null {
    return this.isTextEntry() ? Math.min(this.selection.start, this.typed.length) : null;
  }

  set selectionStart(position: number | null) {
    this.setSelectionRange(position ?? 0, this.selection.end);
  }

  get selectionEnd(): number | null {
    return this.isTextEntry() ? Math.min(this.selection.end, this.typed.length) : null;
  }

  set selectionEnd(position: number | null) {
    this.setSelectionRange(this.selection.start, position ?? 0);
  }

  setSelectionRange(start: number, end: number): void {
    if (this.tagName !== 'INPUT' && this.tagName !== 'TEXTAREA')
      throw new TypeError('setSelectionRange is not a function');
    this.selection = { start: Math.min(start, end), end };
  }

  /** Selects all the text of a text field or area; a TypeError on any other element, which has no `select`. */
  select(): void {
    if (this.tagName !== 'INPUT' && this.tagName !== 'TEXTAREA') throw new TypeError('select is not a function');
    if (this.isTextEntry()) this.selection = { start: 0, end: this.typed.length };
  }

  /**
   * Types `text` over the selection, the way a browser does: refused by `readonly` and `maxlength`, a cancelable
   * beforeinput, then input.
   */
  insertText(text: string, inputType = 'insertText'): void {
    if (!this.isTextEntry() || this.hasAttribute('readonly') || text === '') return;
    // A line break is not text: its beforeinput and input carry no data.
    const data = inputType === 'insertLineBreak' ? null : text;
    const max = Number.parseInt(this.getAttribute('maxlength') ?? '', 10);
    const { start, end } = { start: this.selectionStart ?? 0, end: this.selectionEnd ?? 0 };
    if (!Number.isNaN(max) && this.typed.length - (end - start) + text.length > max) return;
    const before = new FakeEvent('beforeinput', { data, inputType, trusted: true });
    this.dispatch(before);
    if (before.defaultPrevented) return;
    this.typed = this.typed.slice(0, start) + text + this.typed.slice(end);
    this.changePending = true;
    this.selection = { start: start + text.length, end: start + text.length };
    this.dispatch(new FakeEvent('input', { data, inputType, trusted: true }));
  }

  /** The `change` event a text field fires when a person leaves it (or presses Enter in it) after editing it. */
  fireChange(): void {
    if (!this.changePending) return;
    this.changePending = false;
    this.dispatch(new FakeEvent('change', { trusted: true }));
  }

  /** Puts `text` where the characters from `start` to `end` were and the caret after it, with no event: the IME's. */
  replaceText(start: number, end: number, text: string): void {
    this.typed = this.typed.slice(0, start) + text + this.typed.slice(end);
    this.changePending = true;
    this.selection = { start: start + text.length, end: start + text.length };
  }

  /** Deletes the selection, or the character before the caret, as Backspace does; nothing at the start of the text. */
  deleteBackward(): void {
    if (!this.isTextEntry() || this.hasAttribute('readonly')) return;
    const start = this.selectionStart ?? 0;
    const end = this.selectionEnd ?? 0;
    const from = start === end ? start - 1 : start;
    if (from < 0) return;
    const before = new FakeEvent('beforeinput', { data: null, inputType: 'deleteContentBackward', trusted: true });
    this.dispatch(before);
    if (before.defaultPrevented) return;
    this.typed = this.typed.slice(0, from) + this.typed.slice(end);
    this.changePending = true;
    this.selection = { start: from, end: from };
    this.dispatch(new FakeEvent('input', { inputType: 'deleteContentBackward', trusted: true }));
  }

  // --- events

  eventParent(): FakeTarget | null {
    if (this.parentNode !== null) return this.parentNode;
    return this === this.ownerDocument.documentElement ? this.ownerDocument : null;
  }

  /** Registers a handler for an event; a test fires it with `click()` or `dispatch()`. */
  addEventListener(type: string, handler: FakeListenerLike, options?: boolean | FakeListenerOptions): void {
    this.registry.add(type, handler, options);
  }

  removeEventListener(type: string, handler: FakeListenerLike, options?: boolean | FakeListenerOptions): void {
    this.registry.remove(type, handler, options);
  }

  /** How many listeners of `type` are registered now. */
  listening(type: string): number {
    return this.registry.count(type);
  }

  /** The DOM's dispatchEvent: answers false when a listener prevented the default. */
  dispatchEvent(event: FakeEvent): boolean {
    return dispatchFake(this, event);
  }

  /**
   * Runs the handlers of `event.type` through the event's path, with it, in the order the DOM does; returns the event.
   */
  dispatch(event: FakeEvent): FakeEvent {
    dispatchFake(this, event);
    return event;
  }

  /** Whether this is a disabled control or inside one (a disabled fieldset does not count: its legend stays live). */
  private clickBlockedByDisabled(): boolean {
    if (this.isDisabledControl()) return true;
    for (let up = this.parentElement; up !== null; up = up.parentElement) {
      if (up.tagName !== 'FIELDSET' && up.isDisabledControl()) return true;
    }
    return false;
  }

  /**
   * A user's click, which the DOM's `click()` does too: a bubbling click at this element, then what the click does by
   * default if no listener prevented it (a button submits its form, a checkbox toggles, a link is followed and recorded
   * in the document's `navigations`). A disabled control is not clickable, and an inert element is one a user cannot
   * reach: that throws.
   */
  click(): void {
    if (this.clickBlockedByDisabled()) return;
    const doc = this.ownerDocument;
    if (doc.legacy.clickBehindModal ? this.inertByAttribute() : this.isInert()) throw unreachable('click', 'inert');
    this.activate(new FakeEvent('click'));
  }

  /**
   * A click a key made: Enter on a button, a link or a submit button, Space on a button. It is the user agent's own
   * (trusted) and its `detail` is 0, which is how a page tells it from a mouse's.
   */
  keyboardClick(): void {
    if (this.clickBlockedByDisabled()) return;
    this.activate(new FakeEvent('click', { detail: 0, trusted: true }));
  }

  /**
   * A mouse click as a user makes it: pointerdown, mousedown, pointerup, mouseup and click at this element, then the
   * click's default. Throws for an element a user could not press: not in the page, hidden, or inert (a modal dialog
   * included). Between mousedown and mouseup focus moves as the document's `engine` moves it, unless a listener
   * prevented mousedown (`FakeDocument.focusFromMouse`). Every event is the user agent's own (trusted). Returns the click.
   */
  pointerClick(init: { readonly clientX?: number; readonly clientY?: number } = {}): FakeEvent {
    this.assertReachable('pointerClick');
    this.ownerDocument.activate();
    if (this.clickBlockedByDisabled()) return new FakeEvent('click');
    // A pointer event's detail is 0; a mouse event's is the click count.
    const fire = (type: string): FakeEvent =>
      this.dispatch(new FakeEvent(type, { ...init, detail: type.startsWith('mouse') ? 1 : 0, trusted: true }));
    fire('pointerdown');
    if (!fire('mousedown').defaultPrevented) this.ownerDocument.focusFromMouse(this);
    fire('pointerup');
    fire('mouseup');
    return this.activate(new FakeEvent('click', { ...init, detail: 1, trusted: true }));
  }

  /** A context-menu event at this element, as a secondary click makes it: bubbling, cancelable, button 2. */
  contextMenu(init: { readonly clientX?: number; readonly clientY?: number } = {}): FakeEvent {
    this.assertReachable('contextMenu');
    return this.dispatch(new FakeEvent('contextmenu', { ...init, button: 2, detail: 1, trusted: true }));
  }

  private assertReachable(what: string): void {
    if (!this.isConnected) throw unreachable(what, 'not in the page');
    if (!this.isRendered()) throw unreachable(what, 'hidden');
    if (this.isInert()) throw unreachable(what, 'inert');
  }

  /**
   * The nearest element, this one included, that a click acts on by itself, or null; throws for one the fake does not
   * do.
   */
  private activationTarget(): FakeElement | null {
    for (const up of this.chain()) {
      if (up.isActivatable()) {
        if (up.type === 'radio') throw new Error('click: the fake DOM does not group radio buttons');
        if (up.type === 'reset') throw new Error('click: the fake DOM does not reset forms');
        return up;
      }
      if (up.passesClickToControl()) {
        throw new Error(
          'click: the fake DOM does not model a label passing its click to its control; click the control',
        );
      }
      if (up.isFirstSummary()) {
        throw new Error('click: the fake DOM does not model a summary toggling its details; set open on the details');
      }
    }
    return null;
  }

  /** Whether this is a label that hands a click to a control: it names one with `for`, or has one inside. */
  private passesClickToControl(): boolean {
    if (this.tagName !== 'LABEL' || this.namespaceURI !== HTML_NS) return false;
    if (this.hasAttribute('for')) return true;
    return this.descendants().some(
      (d) =>
        ['BUTTON', 'METER', 'OUTPUT', 'PROGRESS', 'SELECT', 'TEXTAREA'].includes(d.tagName) ||
        (d.tagName === 'INPUT' && d.type !== 'hidden'),
    );
  }

  /** Whether this is the summary of a details element, which a click opens or closes. */
  private isFirstSummary(): boolean {
    const details = this.parentElement;
    return (
      this.tagName === 'SUMMARY' &&
      details?.tagName === 'DETAILS' &&
      details.elementChildren().find((c) => c.tagName === 'SUMMARY') === this
    );
  }

  /** Whether a click on this element, or below it, does something by itself: a link, a button, a checkbox. */
  private isActivatable(): boolean {
    if (this.namespaceURI !== HTML_NS) return false;
    if (this.tagName === 'A') return this.hasAttribute('href');
    if (this.tagName === 'BUTTON') return true;
    return this.tagName === 'INPUT' && ['checkbox', 'radio', 'submit', 'reset', 'button', 'image'].includes(this.type);
  }

  /** Dispatches a click and does what the click does by default; answers the click. */
  private activate(click: FakeEvent): FakeEvent {
    const target = this.activationTarget();
    const wasChecked = target?.checked ?? false;
    const isCheckbox = target?.tagName === 'INPUT' && target.type === 'checkbox';
    if (target !== null && isCheckbox) target.checked = !wasChecked;
    this.dispatch(click);
    if (target === null) return click;
    if (click.defaultPrevented) {
      if (isCheckbox) target.checked = wasChecked;
      return click;
    }
    if (isCheckbox) {
      target.dispatch(new FakeEvent('input', { trusted: true }));
      target.dispatch(new FakeEvent('change', { trusted: true }));
    } else if (target.tagName === 'A') {
      this.ownerDocument.navigations.push({
        kind: 'link',
        href: target.getAttribute('href') ?? '',
        target: target.getAttribute('target') ?? '_self',
      });
    } else if (target.type === 'submit' || target.type === 'image') {
      target.formOwner()?.submitFrom(target);
    }
    return click;
  }

  // --- forms

  /** The form this control belongs to: the one above it (the `form` attribute is not modelled), or null. */
  formOwner(): FakeElement | null {
    if (this.hasAttribute('form')) throw new Error('the fake DOM does not model the form attribute');
    for (let up = this.parentElement; up !== null; up = up.parentElement) if (up.tagName === 'FORM') return up;
    return null;
  }

  /** Whether this is a button that submits its form: what Enter in a field clicks. */
  isSubmitButton(): boolean {
    return (this.tagName === 'BUTTON' || this.tagName === 'INPUT') && ['submit', 'image'].includes(this.type);
  }

  /**
   * Fires `submit` at this form, from `submitter`; when no listener prevents it the form would leave the page, which is
   * an error (the page reloads and the test's page is gone), unless the form's method is `dialog`, which closes the
   * dialog it is in. A form a browser would refuse to submit, for a constraint the fake does not check, is an error too.
   */
  submitFrom(submitter: FakeElement | null): void {
    if (this.tagName !== 'FORM' || !this.isConnected) return;
    this.refuseUnmodelledConstraints(submitter);
    const submit = new FakeEvent('submit', { submitter, trusted: true });
    this.dispatch(submit);
    if (submit.defaultPrevented) return;
    if ((this.getAttribute('method') ?? '').toLowerCase() === 'dialog') {
      for (let up = this.parentElement; up !== null; up = up.parentElement) {
        if (up.tagName !== 'DIALOG') continue;
        up.close(submitter?.value);
        return;
      }
      return;
    }
    throw new Error('submit: the form would reload the page: call preventDefault in its submit handler');
  }

  /**
   * A browser checks a form's constraints before it fires `submit` and fires `invalid` on a control that fails. The fake
   * checks none, so a form with a control that could fail one is an error, never a silent pass: `required`, `pattern`,
   * `minlength`, `min`, `max` and the types `email`, `url` and `number` (a `maxlength` alone cannot fail a value a script
   * set). `novalidate` on the form and `formnovalidate` on the submitter turn the browser's check off, and this one.
   */
  private refuseUnmodelledConstraints(submitter: FakeElement | null): void {
    if (this.hasAttribute('novalidate') || submitter?.hasAttribute('formnovalidate') === true) return;
    const found = this.descendants().find((d) => d.constraint() !== null);
    if (found === undefined) return;
    throw new Error(
      `submit: the fake DOM does not model constraint validation, and the ${found.tagName.toLowerCase()} has ${found.constraint() ?? ''}, which a browser checks before it fires submit; put novalidate on the form if the page checks for itself`,
    );
  }

  /** What on this control a browser would check before a submit, or null: a disabled control is not checked. */
  private constraint(): string | null {
    if (!['INPUT', 'SELECT', 'TEXTAREA'].includes(this.tagName) || this.isDisabledControl() || this.type === 'hidden') {
      return null;
    }
    const attribute = ['required', 'pattern', 'minlength', 'min', 'max'].find((a) => this.hasAttribute(a));
    if (attribute !== undefined) return `the ${attribute} attribute`;
    return this.tagName === 'INPUT' && ['email', 'url', 'number'].includes(this.type) ? `the type ${this.type}` : null;
  }

  /** The DOM's requestSubmit: a submit event from this form, with the submitter if one is given. */
  requestSubmit(submitter?: FakeElement): void {
    if (this.tagName !== 'FORM') throw new TypeError('requestSubmit is not a function');
    if (submitter !== undefined) {
      if (!submitter.isSubmitButton()) throw new TypeError('requestSubmit: the submitter is not a submit button');
      if (submitter.formOwner() !== this)
        throw domError('NotFoundError', 'requestSubmit: the submitter is not owned by this form');
    }
    this.submitFrom(submitter ?? null);
  }

  // --- dialogs

  /**
   * A dialog shown modal: its `open` attribute set, the rest of the page inert, focus given to its first focusable
   * element, and the element that had focus kept for `close`. As the DOM does, a dialog already shown modal is left as it
   * is, one open another way (`open` set, or a non-modal `show()`) or not in a document's body cannot be shown so: an
   * InvalidStateError.
   */
  showModal(): void {
    if (this.tagName !== 'DIALOG') throw new TypeError('showModal: not a dialog');
    if (this.getAttribute('open') !== null) {
      if (this.ownerDocument.modalStack.includes(this)) return;
      throw domError('InvalidStateError', 'showModal: the dialog is already open, and not as a modal dialog');
    }
    if (!this.ownerDocument.body.descendants().includes(this)) {
      throw domError('InvalidStateError', 'showModal: the dialog is not in the page');
    }
    this.modalShows += 1;
    this.focusBeforeModal = this.ownerDocument.focusedElement();
    this.setAttribute('open', '');
    // Focus moves before the page behind goes inert, so the element that had it gets its blur, as in a browser. A dialog
    // with nothing in it that takes focus takes it itself (HTML's dialog focusing steps; both browsers measured).
    const inside = this.descendants().filter((d) => d.canFocus());
    (inside.find((d) => d.hasAttribute('autofocus')) ?? inside[0] ?? this).focus();
    this.ownerDocument.modalStack.push(this);
    this.ownerDocument.establishCloseWatcher(this);
  }

  /**
   * A dialog closed: `open` removed, the page behind it no longer inert, focus given back to the element that had it
   * when the dialog was shown (the one that held it inside the dialog gets its blur and focusout then), and its `close`
   * event fired a task later, as the DOM does: at the next rendering step or `runTasks` (at once until the document is
   * `strict()`).
   */
  close(returnValue?: string): void {
    if (this.getAttribute('open') === null) return;
    if (returnValue !== undefined) this.returnValue = returnValue;
    this.removeAttribute('open');
    const stack = this.ownerDocument.modalStack;
    const at = stack.indexOf(this);
    if (at >= 0) stack.splice(at, 1);
    this.ownerDocument.destroyCloseWatcher(this);
    const back = this.focusBeforeModal;
    this.focusBeforeModal = null;
    back?.focus();
    const doc = this.ownerDocument;
    const fire = (): void => {
      this.dispatch(new FakeEvent('close', { trusted: true }));
    };
    if (doc.legacy.closeEventAtOnce) fire();
    else doc.queueTask(fire);
  }
}

/** The node `delta` places along its parent's children, or null. */
function siblingOf(node: FakeNode, delta: 1 | -1): FakeNode | null {
  const parent = node.parentNode;
  if (parent === null) return null;
  return parent.childNodes[parent.childNodes.indexOf(node) + delta] ?? null;
}

/** The element `delta` places along its parent's element children, or null. */
function elementSiblingOf(element: FakeElement, delta: 1 | -1): FakeElement | null {
  const parent = element.parentNode;
  if (parent === null) return null;
  const siblings = parent.elementChildren();
  return siblings[siblings.indexOf(element) + delta] ?? null;
}

/** Takes `node` out of its parent, if it has one. */
function detach(node: FakeNode): void {
  const parent = node.parentNode;
  if (parent === null) return;
  parent.ownerDocument.releaseFocus(node);
  parent.childNodes.splice(parent.childNodes.indexOf(node), 1);
  node.parentNode = null;
}

/**
 * A canvas element: the context the document gave it, and its CSS size, the `rect` a test sets (there is no layout).
 */
export class FakeCanvasElement extends FakeElement {
  width = 0;
  height = 0;

  constructor(
    doc: FakeDocument,
    private readonly context: CanvasRenderingContext2D | null,
  ) {
    super(doc, 'canvas');
  }

  getContext(kind: string): CanvasRenderingContext2D | null {
    return kind === '2d' ? this.context : null;
  }
}

// ---------------------------------------------------------------------------------------------------------------------
// The document

/** The keys of a keyboard chord a test presses with a key. */
interface KeyModifiers {
  readonly shiftKey?: boolean;
  readonly ctrlKey?: boolean;
  readonly metaKey?: boolean;
  readonly altKey?: boolean;
}

/** The document: it makes elements and text nodes, finds an element by its id or a selector, and holds focus. */
export class FakeDocument implements FakeTarget {
  readonly documentElement: FakeElement = new FakeElement(this, 'html');
  readonly body: FakeElement = new FakeElement(this, 'body');
  /** The page's scrolling element: the root, unless a test says the browser has none. */
  scrollingElement: FakeElement | null = this.documentElement;
  /** The 2D context each canvas this document makes is given: none, unless a test gives one. */
  canvasContext: () => CanvasRenderingContext2D | null = () => null;
  /** The window this document is in, if a test made one: the last node on an event's path. */
  defaultView: FakeTarget | null = null;
  readonly registry = new ListenerRegistry();
  /**
   * What the old fake let a test do that a browser does not, kept on for the page tests that were written against it:
   * `activeElementNull` (app-image-page.dom.test.ts assigns null and reads it back), `scrollUnclamped` (chat-thread,
   * portal-dom and send-view set a `scrollTop` the content could not give) and `clickBehindModal` (app-image-page
   * clicks an element a modal dialog covers). `noScrollEvents` and `closeEventAtOnce` keep what the old fake did not
   * do (a `scroll` event after a script moved a position; a dialog's `close` event a task late) so that a test that
   * fires those by hand does not get them twice. A new test calls `strict()` (the Chat page's tests through
   * `strictWindow()`) and gets what a browser does: `strict()` replaces the flags with a frozen object of all false, so
   * a test cannot turn one back on (the assignment throws), and the document has no setter for the object.
   */
  get legacy(): FakeLegacy {
    return this.#legacy;
  }
  #legacy: FakeLegacy = {
    activeElementNull: true,
    scrollUnclamped: true,
    clickBehindModal: true,
    noScrollEvents: true,
    closeEventAtOnce: true,
  };
  /** The engine whose habits the fake plays where the engines differ (how a mouse click moves focus, a composition). */
  engine: FakeEngine = 'chromium';
  /** Each link followed by a click or a key that no listener prevented, in order. */
  readonly navigations: FakeNavigation[] = [];
  /** The dialogs shown modal and not yet closed, the newest last (a dialog taken out of the page stops counting). */
  readonly modalStack: FakeElement[] = [];
  /** HTML's close watcher manager, as far as a modal dialog needs it: the groups, how many are allowed, and why. */
  private closeGroups: FakeElement[][] = [];
  private closeAllowedGroups = 1;
  private closeNextAllowsNewGroup = true;
  /** Whether a user activation has come that no prevented `cancel` has used up. */
  private historyActivation = false;
  private focused: FakeElement | null = null;
  private readonly tasks: (() => void)[] = [];
  private readonly scrollQueue = new Set<FakeElement>();
  /** The composition an IME has open: its text field and the range of the text it put there. */
  private composition: { readonly target: FakeElement; readonly start: number; end: number } | null = null;

  constructor() {
    this.documentElement.append(this.body);
  }

  /**
   * The element with focus; the body when none has it, as a browser answers (null until the document is `strict()`).
   */
  get activeElement(): FakeElement | null {
    return this.focusedElement() ?? (this.legacy.activeElementNull ? null : this.body);
  }

  set activeElement(element: FakeElement | null) {
    this.focused = element;
  }

  /** The element that has focus, or null when none has it (which `activeElement` may answer as the body). */
  focusedElement(): FakeElement | null {
    return this.focused;
  }

  /**
   * An element, or the subtree it is the root of, is about to leave the page: focus inside it is lost at once. Chromium
   * fires blur and focusout at the element while it is still in the page; Firefox fires neither (measured in both,
   * tests/integration/chat-fake-dom-browser.test.ts; WebKit's is not measured, and is played as Firefox's). It stays
   * lost when the element comes back.
   */
  releaseFocus(node: FakeNode): void {
    const held = this.focused;
    if (held === null) return;
    if (!(node === held || (node instanceof FakeElement && node.contains(held)))) return;
    if (this.composition !== null && held === this.composition.target) {
      throw new Error('focus: the fake DOM does not model a composition that focus leaves; confirm it first');
    }
    this.focused = null;
    if (this.engine !== 'chromium' || !held.isConnected) return;
    held.dispatch(new FakeEvent('blur', { trusted: true }));
    held.dispatch(new FakeEvent('focusout', { trusted: true }));
  }

  /**
   * The browser's rendering step, which a window runs with each frame (`runFrames`): the focus fixup rule, the scroll
   * events of the positions scripts set since the last step, and the tasks queued (a dialog's `close` event). An
   * element that has focus and can no longer take it (hidden, made inert or disabled, behind a modal dialog) keeps it,
   * and is the document's active element, until this step; then blur and focusout fire at it, in both browsers
   * measured, and the body has focus. An element that came back before the step keeps its focus and sees no event.
   */
  renderingStep(): void {
    const held = this.focused;
    if (held !== null && !held.canFocus()) {
      this.focused = null;
      held.dispatch(new FakeEvent('blur', { trusted: true }));
      held.dispatch(new FakeEvent('focusout', { trusted: true }));
    }
    const scrolled = [...this.scrollQueue];
    this.scrollQueue.clear();
    scrolled.forEach((element) => {
      if (element.isConnected) element.dispatch(new FakeEvent('scroll', { trusted: true }));
    });
    this.runTasks();
  }

  /** Queues `task` to run at the next rendering step (or `runTasks`), as a browser's task queue does after the script. */
  queueTask(task: () => void): void {
    this.tasks.push(task);
  }

  /** Runs the queued tasks, and those they queue. */
  runTasks(): void {
    for (let task = this.tasks.shift(); task !== undefined; task = this.tasks.shift()) task();
  }

  /** An element whose scroll position a script changed: its `scroll` event is fired at the next rendering step. */
  queueScroll(element: FakeElement): void {
    if (!this.legacy.noScrollEvents) this.scrollQueue.add(element);
  }

  /** Turns off every leniency of the old fake (`legacy`), for good: from here the document does what a browser does. */
  strict(): void {
    const off = { ...this.#legacy };
    Object.keys(off).forEach((flag) => {
      off[flag as keyof FakeLegacy] = false;
    });
    this.#legacy = Object.freeze(off);
  }

  protected makeElement(tag: string, namespace: string): FakeElement {
    return new FakeElement(this, tag, namespace);
  }

  createElement(tag: string): FakeElement {
    return tag === 'canvas' ? new FakeCanvasElement(this, this.canvasContext()) : this.makeElement(tag, HTML_NS);
  }

  /** An element of the XHTML or the SVG namespace; any other is an error here. */
  createElementNS(namespace: string | null, qualifiedName: string): FakeElement {
    if (qualifiedName === '') throw domError('InvalidCharacterError', 'createElementNS: the name is empty');
    if (namespace === HTML_NS) return this.createElement(qualifiedName);
    if (namespace === SVG_NS) return this.makeElement(qualifiedName, SVG_NS);
    throw new Error(
      `createElementNS: the fake DOM makes elements of the HTML and SVG namespace only, not ${String(namespace)}`,
    );
  }

  /** The first element in the document with this id, or null. */
  getElementById(id: string): FakeElement | null {
    return this.documentElement.descendants().find((d) => d.getAttribute('id') === id) ?? null;
  }

  querySelector(selector: string): FakeElement | null {
    return queryFrom(this, selector, true)[0] ?? null;
  }

  querySelectorAll(selector: string): FakeElement[] {
    return queryFrom(this, selector, false);
  }

  contains(node: FakeNode | null): boolean {
    return this.documentElement.contains(node);
  }

  createTextNode(data: string): FakeText {
    return new FakeText(data);
  }

  // --- events

  /** What `performance.now()` answers in this document's window, 0 with none: the time an event is stamped with as it is dispatched. */
  clock(): number {
    const view = this.defaultView as { readonly performance?: { now(): number } } | null;
    return view?.performance?.now() ?? 0;
  }

  eventParent(): FakeTarget | null {
    return this.defaultView;
  }

  addEventListener(type: string, handler: FakeListenerLike, options?: boolean | FakeListenerOptions): void {
    this.registry.add(type, handler, options);
  }

  removeEventListener(type: string, handler: FakeListenerLike, options?: boolean | FakeListenerOptions): void {
    this.registry.remove(type, handler, options);
  }

  listening(type: string): number {
    return this.registry.count(type);
  }

  dispatchEvent(event: FakeEvent): boolean {
    return dispatchFake(this, event);
  }

  dispatch(event: FakeEvent): FakeEvent {
    dispatchFake(this, event);
    return event;
  }

  // --- focus

  /** The newest modal dialog that is still open and in the page, which the rest of the page is inert for. */
  topModal(): FakeElement | null {
    return this.modalStack.findLast((d) => d.isConnected && d.open) ?? null;
  }

  /**
   * Moves focus to `next` (null: out of the page), with the blur, focusout, focus and focusin events, in that order.
   */
  moveFocus(next: FakeElement | null): void {
    const old = this.focusedElement();
    if (old === next) return;
    if (this.composition !== null && old === this.composition.target) {
      throw new Error('focus: the fake DOM does not model a composition that focus leaves; confirm it first');
    }
    this.focused = null;
    if (old !== null) {
      old.fireChange();
      old.dispatch(new FakeEvent('blur', { relatedTarget: next, trusted: true }));
      old.dispatch(new FakeEvent('focusout', { relatedTarget: next, trusted: true }));
      // A listener that moved focus itself has had its way: the move this was asked for is over.
      if (this.focusRecorded()) return;
    }
    this.focused = next;
    if (next === null) return;
    next.dispatch(new FakeEvent('focus', { relatedTarget: old, trusted: true }));
    next.dispatch(new FakeEvent('focusin', { relatedTarget: old, trusted: true }));
  }

  /**
   * Where a mouse press on `target` leaves focus, once its mousedown was not prevented. Chromium and the Firefox the
   * browser tests pin focus the nearest element at or above the target that takes focus (measured: a pressed button is
   * focused in both). WebKit, which the fake plays as Safari, does the same except for a button, a link, a checkbox and
   * the like, which Safari does not focus (MDN; not measured here), and nor does stock Firefox on macOS, which engine
   * `webkit` stands for too. When nothing is to be focused the element that had focus loses it, in every engine.
   */
  focusFromMouse(target: FakeElement): void {
    const takesMouseFocus = (e: FakeElement): boolean =>
      e.canFocus() && (this.engine !== 'webkit' || !e.isFocusedByKeyboardOnly());
    const found = target.chain().find(takesMouseFocus);
    this.moveFocus(found ?? null);
  }

  /** Whether some element has been given focus (a listener that ran in the middle of a move may have done it). */
  private focusRecorded(): boolean {
    return this.focused !== null;
  }

  /**
   * The elements Tab visits, in order: positive tabindexes by number, then the rest in tree order, none inert or
   * hidden.
   */
  tabOrder(): FakeElement[] {
    const all = [this.documentElement, ...this.documentElement.descendants()].filter(
      (e) => e.canFocus() && e.tabIndex >= 0,
    );
    const positive = all.filter((e) => e.tabIndex > 0).sort((a, b) => a.tabIndex - b.tabIndex);
    return [...positive, ...all.filter((e) => e.tabIndex === 0)];
  }

  /**
   * Tab or Shift+Tab. Past the last (or first) element Chromium leaves the page, so the body is active; headless
   * Firefox, with no browser chrome to go to, keeps focus where it was (both measured).
   */
  private tab(direction: 1 | -1): void {
    const next = this.tabTarget(direction);
    if (next === null && this.engine === 'firefox' && this.focused !== null) return;
    this.moveFocus(next);
  }

  private tabTarget(direction: 1 | -1): FakeElement | null {
    const order = this.tabOrder();
    const active = this.focusedElement();
    if (active === null) return (direction === 1 ? order[0] : order.at(-1)) ?? null;
    const at = order.indexOf(active);
    if (at >= 0) return order[at + direction] ?? null;
    // An element Tab does not visit (tabindex -1) is a starting point: on to the next one after it in the tree.
    const tree = [this.documentElement, ...this.documentElement.descendants()];
    const here = tree.indexOf(active);
    const rest = order.filter((e) => e.tabIndex === 0);
    return (
      (direction === 1 ? rest.find((e) => tree.indexOf(e) > here) : rest.findLast((e) => tree.indexOf(e) < here)) ??
      null
    );
  }

  // --- keys

  /**
   * A key pressed and let go, as a user makes it: `keydown` at the focused element (the body if none has focus), then,
   * when no listener prevented it, what a browser does with the key (Tab moves focus along `tabOrder`, past the ends
   * out of the page; Enter clicks a button or link, makes a line in a textarea, submits a form from a text field;
   * Space clicks a button on key up; Escape asks the modal dialogs to close by `cancel` events, which are cancelable
   * only as `processCloseWatchers` says, and a key other than Escape is a user activation (`activate`); ContextMenu
   * and Shift+F10 fire `contextmenu`; Backspace and a single character edit the focused text field), then `keyup`.
   * Returns the keydown, whose `defaultPrevented` tells what the page took for itself. A key that moves a caret or
   * deletes forward, and a Ctrl or Meta chord, in a text field throw, unless the page prevented them; other keys do
   * nothing more.
   */
  press(key: string, modifiers: KeyModifiers = {}): FakeEvent {
    const origin = this.focusedElement() ?? this.body;
    if (this.composition !== null) return this.pressDuringComposition(origin, key, modifiers);
    if (key !== 'Escape') this.activate();
    const down = origin.dispatch(new FakeEvent('keydown', { key, ...modifiers, trusted: true }));
    const chord = modifiers.ctrlKey === true || modifiers.metaKey === true || modifiers.altKey === true;
    if (!down.defaultPrevented && !chord) this.keyDefault(key, modifiers.shiftKey === true, origin);
    else if (!down.defaultPrevented && modifiers.altKey !== true && this.focusedElement()?.isTextEntry() === true) {
      throw new Error(
        `press: ${modifiers.metaKey === true ? 'Meta' : 'Ctrl'} with '${key}' in a text field is a shortcut (select all, copy, paste, undo) that the fake DOM does not do: prevent it in the page's keydown handler, or drive the text with insertText`,
      );
    }
    const up = (this.focusedElement() ?? this.body).dispatch(
      new FakeEvent('keyup', { key, ...modifiers, trusted: true }),
    );
    if (key === ' ' && !down.defaultPrevented && !up.defaultPrevented && !chord && origin.isConnected) {
      if (
        origin.tagName === 'BUTTON' ||
        (origin.tagName === 'INPUT' && ['button', 'checkbox', 'submit', 'reset', 'image'].includes(origin.type))
      ) {
        origin.keyboardClick();
      }
    }
    return down;
  }

  private keyDefault(key: string, shift: boolean, origin: FakeElement): void {
    const active = this.focusedElement();
    if (key === 'Tab') this.tab(shift ? -1 : 1);
    else if (key === 'Enter') this.enterDefault(origin);
    else if (key === 'Escape') this.processCloseWatchers();
    else if (key === 'ContextMenu' || (key === 'F10' && shift))
      origin.contextMenu({
        clientX: origin.getBoundingClientRect().left,
        clientY: origin.getBoundingClientRect().bottom,
      });
    else if (key === 'Backspace') active?.deleteBackward();
    else if (CARET_KEYS.has(key) && active?.isTextEntry() === true) {
      throw new Error(
        `press('${key}'): the fake DOM moves no caret and deletes nothing forward: set selectionStart and selectionEnd, and drive the text with insertText`,
      );
    }
    // One character, counted in code points: an emoji is two UTF-16 code units and one key.
    else if (Array.from(key).length === 1) active?.insertText(key);
  }

  private enterDefault(origin: FakeElement): void {
    if (origin.tagName === 'TEXTAREA') origin.insertText('\n', 'insertLineBreak');
    else if (origin.tagName === 'BUTTON' || (origin.tagName === 'A' && origin.hasAttribute('href'))) {
      origin.keyboardClick();
    } else if (origin.tagName === 'INPUT' && origin.isSubmitButton()) origin.keyboardClick();
    else if (origin.isTextEntry()) {
      // A single-line field takes no line break, but a browser asks (a cancelable beforeinput), tells of an edit (change),
      // and only then submits the form: measured in both browsers.
      const lineBreak = new FakeEvent('beforeinput', { data: null, inputType: 'insertLineBreak', trusted: true });
      origin.dispatch(lineBreak);
      origin.fireChange();
      this.implicitSubmission(origin);
    }
  }

  /**
   * Enter in a field of a form: the form's first submit button is clicked, or, with none, the form is submitted if one
   * field could do it.
   */
  private implicitSubmission(field: FakeElement): void {
    const form = field.formOwner();
    if (form === null) return;
    const button = form.descendants().find((d) => d.isSubmitButton());
    if (button !== undefined) {
      if (!button.isDisabledControl()) button.keyboardClick();
      return;
    }
    const fields = form
      .descendants()
      .filter(
        (d) => d.tagName === 'INPUT' && (TEXT_INPUT_TYPES.has(d.type) || ['number', 'date', 'time'].includes(d.type)),
      );
    if (fields.length <= 1) form.submitFrom(null);
  }

  // --- close requests

  /**
   * A user activation, as a browser notes one when a person clicks, presses a key other than Escape, or a script runs
   * under one (what Playwright's `evaluate` is). `pointerClick` and `press` do it; a test says it for what they do not
   * (a touch, a drag, an input method's key), and a script's `click()` and an event a test dispatches do not. It
   * matters to one thing here: whether the `cancel` event of a dialog's Escape is cancelable, which HTML decides by its
   * close watchers (see `processCloseWatchers`).
   */
  activate(): void {
    if (this.closeNextAllowsNewGroup) this.closeAllowedGroups += 1;
    this.closeNextAllowsNewGroup = false;
    this.historyActivation = true;
  }

  /**
   * A modal dialog shown: its close watcher is made. It starts a group of its own if the groups are fewer than the
   * allowed number, which each first activation since the last watcher raised by one, and else joins the last group,
   * which one Escape then closes with it (HTML's text; no case a browser can be driven through here reaches a shared
   * group, since every script Playwright runs is a user activation, so only the unit tests hold that). Called by
   * `showModal`.
   */
  establishCloseWatcher(dialog: FakeElement): void {
    this.pruneCloseWatchers();
    if (this.closeGroups.length < this.closeAllowedGroups) this.closeGroups.push([dialog]);
    else this.closeGroups.at(-1)?.push(dialog);
    this.closeNextAllowsNewGroup = true;
  }

  /** A dialog closed: its close watcher is gone, and a group left empty with it. Called by `close`. */
  destroyCloseWatcher(dialog: FakeElement): void {
    this.closeGroups = this.closeGroups
      .map((group) => group.filter((one) => one !== dialog))
      .filter((g) => g.length > 0);
  }

  /** The watchers of dialogs that were taken out of the page, or opened another way since, are gone. */
  private pruneCloseWatchers(): void {
    this.closeGroups = this.closeGroups
      .map((group) => group.filter((dialog) => dialog.isConnected && dialog.open))
      .filter((group) => group.length > 0);
  }

  /**
   * An Escape nothing prevented, as HTML processes it (its close requests and close watchers; measured the same in
   * Chromium and Firefox, tests/integration/chat-fake-dom-browser.test.ts): the last group of dialogs is asked to close,
   * the newest first, by a `cancel` event, and a dialog closes unless a listener prevented it, which stops the rest.
   * The event is cancelable only when a user activation came since the last prevented one and the groups are fewer
   * than the allowed number, so a page cannot hold a modal dialog open against Escape by preventing `cancel` alone: the
   * second Escape with no click or key between closes it, and so does the third at the latest; a dialog shown with no
   * user activation at all (a script at load) gets a `cancel` that cannot be prevented. After the request the allowed
   * number goes down by one if it is above one.
   */
  private processCloseWatchers(): void {
    this.pruneCloseWatchers();
    const group = this.closeGroups.at(-1);
    if (group !== undefined) {
      for (const dialog of [...group].reverse()) {
        if (!this.requestClose(dialog)) break;
      }
    }
    if (this.closeAllowedGroups > 1) this.closeAllowedGroups -= 1;
  }

  /** One dialog asked to close by a key: false if its page prevented the `cancel`, which uses the activation up. */
  private requestClose(dialog: FakeElement): boolean {
    if (!this.closeGroups.some((group) => group.includes(dialog))) return true;
    const cancelable = this.closeGroups.length < this.closeAllowedGroups && this.historyActivation;
    const cancel = dialog.dispatch(new FakeEvent('cancel', { trusted: true, cancelable }));
    if (cancel.defaultPrevented) {
      this.historyActivation = false;
      return false;
    }
    dialog.close();
    return true;
  }

  // --- composition

  /** Whether an IME has a composition open in the focused text control. */
  get composing(): boolean {
    return this.composition !== null;
  }

  /**
   * An IME's composition, as a user typing Japanese or Chinese makes it: in the focused text field or area it starts a
   * composition (compositionstart, then for each call compositionupdate, beforeinput and an input, whose
   * `isComposing` is true, which is the order Chromium measured at 2026-12 has: not UI Events' own, which puts the
   * beforeinput first; Firefox's and WebKit's are not measured and are played the same) and replaces what the
   * composition holds with `text`. With `confirmWith` (a key, usually
   * `Enter`) the composition is then confirmed by that key, in the order of the document's `engine`: Chromium and
   * Firefox fire keydown (`isComposing` true, keyCode 229) and then compositionend; WebKit fires compositionend first and
   * then keydown (`isComposing` false, keyCode 229), which is how a page that tests `isComposing` alone sends its draft
   * there. The order of the confirming key is not measured in any engine (no input method to drive in either browser
   * here): it is UI Events' for Chromium and Firefox, and WebKit's shipping order (its bugs 165004, 311717 and 317127)
   * for `webkit`. The key's own default (a new line, a submit) is not done in any engine: the IME took the key. The key
   * is reported as `Enter`; Chromium on Windows says `Process`, which a page testing for `Enter` meets more gently.
   */
  compose(text: string, options: { readonly confirmWith?: string } = {}): void {
    const target = this.focusedElement();
    if (target === null || !target.isTextEntry()) {
      throw new Error('compose: the fake DOM needs a text field or area with focus to compose in');
    }
    if (target.hasAttribute('readonly')) throw new Error('compose: the text control is read-only');
    if (this.composition === null) {
      const start = target.selectionStart ?? 0;
      this.composition = { target, start, end: target.selectionEnd ?? start };
      target.dispatch(new FakeEvent('compositionstart', { data: '', trusted: true }));
    }
    const open = this.composition;
    target.dispatch(new FakeEvent('compositionupdate', { data: text, trusted: true }));
    target.dispatch(
      new FakeEvent('beforeinput', {
        data: text,
        inputType: 'insertCompositionText',
        isComposing: true,
        cancelable: false,
        trusted: true,
      }),
    );
    target.replaceText(open.start, open.end, text);
    open.end = open.start + text.length;
    target.dispatch(
      new FakeEvent('input', { data: text, inputType: 'insertCompositionText', isComposing: true, trusted: true }),
    );
    if (options.confirmWith !== undefined) this.confirmWithKey(target, options.confirmWith);
  }

  /** Ends the composition by itself, with compositionend and no key. */
  confirmComposition(): void {
    if (this.composition === null) throw new Error('confirmComposition: no composition is open');
    this.endComposition();
  }

  /**
   * The user picks `text` from the IME's candidates: the composition is replaced by it with one more update, and ends,
   * with no key (what Chromium's debugging protocol does, which the browser test measures it by).
   */
  commitComposition(text: string): void {
    if (this.composition === null) throw new Error('commitComposition: no composition is open');
    this.compose(text);
    this.endComposition();
  }

  private endComposition(): void {
    const open = this.composition;
    if (open === null) return;
    this.composition = null;
    const text = open.target.value.slice(open.start, open.end);
    // Chromium's compositionend event is not trusted (measured); the other engines' are not measured and are.
    open.target.dispatch(new FakeEvent('compositionend', { data: text, trusted: this.engine !== 'chromium' }));
  }

  private confirmWithKey(target: FakeElement, key: string): void {
    const down = (composing: boolean): FakeEvent =>
      target.dispatch(new FakeEvent('keydown', { key, isComposing: composing, keyCode: IME_KEY_CODE, trusted: true }));
    if (this.engine === 'webkit') {
      this.endComposition();
      down(false);
    } else {
      down(true);
      this.endComposition();
    }
    (this.focusedElement() ?? this.body).dispatch(new FakeEvent('keyup', { key, trusted: true }));
  }

  /** A key pressed while a composition is open is the IME's: keyCode 229, `isComposing`, and no default. */
  private pressDuringComposition(origin: FakeElement, key: string, modifiers: KeyModifiers): FakeEvent {
    const init = { key, ...modifiers, isComposing: true, keyCode: IME_KEY_CODE, trusted: true };
    const down = origin.dispatch(new FakeEvent('keydown', init));
    origin.dispatch(new FakeEvent('keyup', init));
    return down;
  }

  /** As the DOM's own type, for a module's constructor. */
  asDocument(): Document {
    return this as unknown as Document;
  }
}

/** A fake element as the DOM's own type, for a module's constructor. */
export const asElement = (node: FakeElement): HTMLElement => node as unknown as HTMLElement;

/**
 * The DOM's element classes the modules test with `instanceof` (dom.ts's byId), each answering by tag — HTMLElement for
 * any HTML element, SVGElement for any SVG one, Element for both — for a test to put on the global object
 * (`vi.stubGlobal`) while it runs.
 */
export const FAKE_ELEMENT_KINDS: Readonly<Record<string, unknown>> = Object.fromEntries(
  (
    [
      ['Element', undefined, undefined],
      ['HTMLElement', undefined, HTML_NS],
      ['SVGElement', undefined, SVG_NS],
      ['HTMLFormElement', ['FORM'], HTML_NS],
      ['HTMLInputElement', ['INPUT'], HTML_NS],
      ['HTMLSelectElement', ['SELECT'], HTML_NS],
      ['HTMLTextAreaElement', ['TEXTAREA'], HTML_NS],
      ['HTMLButtonElement', ['BUTTON'], HTML_NS],
      ['HTMLCanvasElement', ['CANVAS'], HTML_NS],
      ['HTMLAnchorElement', ['A'], HTML_NS],
      ['HTMLDialogElement', ['DIALOG'], HTML_NS],
      ['HTMLTableSectionElement', ['TBODY', 'THEAD', 'TFOOT'], HTML_NS],
    ] as const
  ).map(([name, tags, namespace]) => [
    name,
    {
      name,
      [Symbol.hasInstance]: (node: unknown): boolean =>
        node instanceof FakeElement &&
        (namespace === undefined || node.namespaceURI === namespace) &&
        (tags === undefined || (tags as readonly string[]).includes(node.tagName)),
    },
  ]),
);

/** A media query's answer: whether it matches, and its change listeners, which a test fires with `change()`. */
export class FakeMediaQuery {
  private readonly listeners: (() => void)[] = [];

  constructor(public matches: boolean) {}

  addEventListener(type: string, handler: () => void): void {
    if (type !== 'change') throw new Error(`a media query has no ${type} event here`);
    this.listeners.push(handler);
  }

  /** The query's answer changes to `matches`, and each listener runs. */
  change(matches: boolean): void {
    this.matches = matches;
    for (const handler of this.listeners) handler();
  }
}

/** Session storage over a Map; `refuse` makes its writes throw, as a full or turned-off storage does. */
class FakeStorage {
  readonly items = new Map<string, string>();
  refuse = false;

  getItem(key: string): string | null {
    return this.items.get(key) ?? null;
  }

  setItem(key: string, value: string): void {
    if (this.refuse) throw new Error('QuotaExceededError: the storage refused the write');
    this.items.set(key, value);
  }
}

/**
 * A page's window: its document, session storage, one media query's answer, its resize listeners, a clock the test
 * sets, and animation frames and timers that run only when the test runs them. Its document's events end here.
 */
export class FakeWindow implements FakeTarget {
  readonly document = new FakeDocument();
  readonly sessionStorage = new FakeStorage();
  readonly media = new FakeMediaQuery(false);
  /** Each query matchMedia was asked, in order. */
  readonly mediaQueries: string[] = [];
  devicePixelRatio = 1;
  /** performance.now's answer. */
  now = 0;
  readonly performance = { now: (): number => this.now };
  /**
   * crypto.getRandomValues' bytes, repeated as needed: a workflow run's channel is `<name>-abcd0123` (workflows R4).
   */
  randomBytes: readonly number[] = [0xab, 0xcd, 0x01, 0x23];
  readonly crypto = {
    getRandomValues: <T extends Uint8Array>(array: T): T => {
      array.forEach((_, i) => {
        array[i] = this.randomBytes[i % this.randomBytes.length] ?? 0;
      });
      return array;
    },
  };
  /** The frames requested and not yet run or cancelled, by id. */
  readonly frames = new Map<number, (now: number) => void>();
  /** The timers set and not yet run or cleared, by id, with their delay. */
  readonly timers = new Map<number, { readonly handler: () => void; readonly ms: number }>();
  readonly registry = new ListenerRegistry();
  private nextId = 1;

  constructor(private readonly tokens: Readonly<Record<string, string>> = {}) {
    this.document.defaultView = this;
  }

  matchMedia(query: string): FakeMediaQuery {
    this.mediaQueries.push(query);
    return this.media;
  }

  eventParent(): FakeTarget | null {
    return null;
  }

  addEventListener(type: string, handler: FakeListenerLike, options?: boolean | FakeListenerOptions): void {
    this.registry.add(type, handler, options);
  }

  removeEventListener(type: string, handler: FakeListenerLike, options?: boolean | FakeListenerOptions): void {
    this.registry.remove(type, handler, options);
  }

  listening(type: string): number {
    return this.registry.count(type);
  }

  dispatchEvent(event: FakeEvent): boolean {
    return dispatchFake(this, event);
  }

  /** Runs the window's handlers of `type`, each given `event` (a page error's fields, say), in the order added. */
  dispatch(type: string, event?: unknown): void {
    for (const entry of this.registry.list(type)) {
      if (typeof entry.handler === 'function') entry.handler.call(this, event as FakeEvent);
      else entry.handler.handleEvent(event as FakeEvent);
    }
  }

  requestAnimationFrame(callback: (now: number) => void): number {
    const id = this.nextId++;
    this.frames.set(id, callback);
    return id;
  }

  cancelAnimationFrame(id: number): void {
    this.frames.delete(id);
  }

  /** Runs the document's rendering step (focus fixup, scroll events, queued tasks), then every frame requested before this call, at `now`. */
  runFrames(now: number): void {
    this.document.renderingStep();
    const due = [...this.frames];
    this.frames.clear();
    for (const [, callback] of due) callback(now);
  }

  setTimeout(handler: () => void, ms: number): number {
    const id = this.nextId++;
    this.timers.set(id, { handler, ms });
    return id;
  }

  clearTimeout(id: number): void {
    this.timers.delete(id);
  }

  /** Runs every timer set before this call. */
  runTimers(): void {
    const due = [...this.timers];
    this.timers.clear();
    for (const [, timer] of due) timer.handler();
  }

  /** portal.css's custom properties, from the table the test gave; nothing else is styled here. */
  getComputedStyle(node: unknown): { getPropertyValue: (name: string) => string } {
    if (node !== this.document.documentElement) throw new Error('getComputedStyle: only the root is styled here');
    return { getPropertyValue: (name) => this.tokens[name] ?? '' };
  }

  /** As the DOM's own type, for a module's constructor. */
  asWindow(): Window {
    return this as unknown as Window;
  }
}
