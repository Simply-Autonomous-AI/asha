// A minimal DOM for unit tests of the portal's browser modules (src/portal/), which the coverage run cannot measure in
// Chromium: elements with attributes, children and text, text nodes, a document that makes them, the scroll metrics
// a test sets by hand and the inline heights a module writes (there is no layout). Only what the modules use: a
// method this lacks fails as a TypeError, so a module that grows a new DOM use grows this with it. A node moved into
// a parent leaves its old one,
// and inserting before a node that is not a child throws, as the DOM does. `disabled` and `hidden` reflect their
// attributes; a select's value is its chosen option's, else its first enabled option's, as the DOM's selectedness
// gives it; a file input's value '' empties its files. The views' `instanceof HTMLInputElement` and its kin are
// answered by FAKE_ELEMENT_KINDS, by tag, once a test puts them on the global object; FakeWindow is a page's window,
// its frames, timers and session storage run by the test.

/** A text node. */
export class FakeText {
  parentNode: FakeElement | null = null;

  constructor(readonly data: string) {}

  get textContent(): string {
    return this.data;
  }
}

type FakeNode = FakeElement | FakeText;

/** An event a test dispatches: the fields the modules read, and whether a handler prevented its default. */
export class FakeEvent {
  defaultPrevented = false;
  readonly key: string;
  readonly shiftKey: boolean;
  readonly isComposing: boolean;
  /** A click's count: 1 for a single click, 2 for a double click's second, 0 for a keyboard's. */
  readonly detail: number;

  constructor(
    readonly type: string,
    init: {
      readonly key?: string;
      readonly shiftKey?: boolean;
      readonly isComposing?: boolean;
      readonly detail?: number;
    } = {},
  ) {
    this.key = init.key ?? '';
    this.shiftKey = init.shiftKey ?? false;
    this.isComposing = init.isComposing ?? false;
    this.detail = init.detail ?? 1;
  }

  preventDefault(): void {
    this.defaultPrevented = true;
  }
}

type Listener = (event: FakeEvent) => void;

/** An element's inline style: every height written to it, in order, as the message box grows this way (watch-view.ts). */
class FakeStyle {
  readonly heights: string[] = [];

  get height(): string {
    return this.heights.at(-1) ?? '';
  }

  set height(value: string) {
    this.heights.push(value);
  }

  /** Custom properties set by setProperty (a CSP of `style-src 'self'` blocks a style attribute, never this). */
  private readonly properties = new Map<string, string>();

  setProperty(name: string, value: string): void {
    this.properties.set(name, value);
  }

  getPropertyValue(name: string): string {
    return this.properties.get(name) ?? '';
  }
}

/** An element. */
export class FakeElement {
  readonly tagName: string;
  readonly childNodes: FakeNode[] = [];
  parentNode: FakeElement | null = null;
  /** Reflected by the `hidden` and `disabled` attributes, as the DOM reflects them. */
  hidden = false;
  disabled = false;
  /** A checkbox's state. */
  checked = false;
  /** A file input's picked files: null before any pick, as a browser without them gives. */
  files: readonly File[] | null = null;
  title = '';
  /** Scroll metrics, set by a test: nothing lays the page out. */
  scrollTop = 0;
  scrollHeight = 0;
  clientHeight = 0;
  /** The inline style any page code writes. */
  readonly style = new FakeStyle();
  /** Each scrollIntoView's options, in order, and the last focus's. */
  readonly scrolledIntoView: (ScrollIntoViewOptions | undefined)[] = [];
  focusedWith: FocusOptions | undefined;
  /** How many times a dialog was shown modal (showModal), as against opened by its attribute. */
  modalShows = 0;
  private readonly attributes = new Map<string, string>();
  private readonly listeners = new Map<string, Listener[]>();
  /** An input's or textarea's typed value. */
  private typed = '';
  /** A select's chosen option; null when a value no option has was set; undefined when none was chosen. */
  private chosen: FakeElement | null | undefined;

  constructor(
    readonly ownerDocument: FakeDocument,
    tag: string,
  ) {
    this.tagName = tag.toUpperCase();
  }

  /** The element children, in order. */
  get children(): FakeElement[] {
    return this.childNodes.filter((c) => c instanceof FakeElement);
  }

  get textContent(): string {
    return this.childNodes.map((c) => c.textContent).join('');
  }

  set textContent(text: string) {
    this.replaceChildren(text);
  }

  get className(): string {
    return this.getAttribute('class') ?? '';
  }

  /** Sets the `class` attribute, as the DOM's className does (the launch view names its blocks so). */
  set className(names: string) {
    this.setAttribute('class', names);
  }

  /** The class list's queries, its add and its toggle, as the modules use them. */
  get classList(): {
    contains: (name: string) => boolean;
    add: (name: string) => void;
    toggle: (name: string, force: boolean) => boolean;
  } {
    const names = (): string[] => this.className.split(/\s+/).filter((n) => n !== '');
    return {
      contains: (name) => names().includes(name),
      add: (name) => {
        if (!names().includes(name)) this.setAttribute('class', [...names(), name].join(' '));
      },
      toggle: (name, force) => {
        const rest = names().filter((n) => n !== name);
        this.setAttribute('class', (force ? [...rest, name] : rest).join(' '));
        return force;
      },
    };
  }

  /** A select's options, in order. */
  get options(): FakeElement[] {
    return this.children.filter((c) => c.tagName === 'OPTION');
  }

  /**
   * An option's value (its attribute, else its text); a select's chosen option's (an option no longer among its
   * children is not chosen, and then its first enabled option is, as the DOM's selectedness reset gives it), or ''
   * after a value no option has was set; else what was typed or set.
   */
  get value(): string {
    if (this.tagName === 'OPTION') return this.getAttribute('value') ?? this.textContent;
    if (this.tagName !== 'SELECT') return this.typed;
    if (this.chosen === null) return '';
    const options = this.options;
    const chosen =
      this.chosen !== undefined && options.includes(this.chosen) ? this.chosen : options.find((o) => !o.disabled);
    return chosen?.value ?? '';
  }

  set value(text: string) {
    if (this.tagName === 'SELECT') {
      this.chosen = this.options.find((o) => o.value === text) ?? null;
      return;
    }
    this.typed = text;
    if (this.getAttribute('type') === 'file' && text === '') this.files = [];
  }

  get firstElementChild(): FakeElement | null {
    return this.children[0] ?? null;
  }

  get lastElementChild(): FakeElement | null {
    return this.children.at(-1) ?? null;
  }

  /** The nearest of this element and its ancestors that is hidden: the one selector, `[hidden]`, the modules ask. */
  closest(selector: string): FakeElement | null {
    if (selector !== '[hidden]') throw new Error(`closest: only [hidden] is supported, not ${selector}`);
    if (this.hidden) return this;
    return this.parentNode?.closest(selector) ?? null;
  }

  /** Focuses this element: the document's activeElement, the options it was focused with kept for a test. */
  focus(options?: FocusOptions): void {
    this.ownerDocument.activeElement = this;
    this.focusedWith = options;
  }

  /** Records that the page brought this element into view, and how (there is no layout to scroll). */
  scrollIntoView(options?: ScrollIntoViewOptions): void {
    this.scrolledIntoView.push(options);
  }

  setAttribute(name: string, value: string): void {
    if (name === 'hidden' || name === 'disabled') this[name] = true;
    else this.attributes.set(name, value);
  }

  getAttribute(name: string): string | null {
    if (name === 'hidden' || name === 'disabled') return this[name] ? '' : null;
    return this.attributes.get(name) ?? null;
  }

  removeAttribute(name: string): void {
    if (name === 'hidden' || name === 'disabled') this[name] = false;
    else this.attributes.delete(name);
  }

  /** Registers a handler for an event; a test fires it with `click()` or `dispatch()`. */
  addEventListener(type: string, handler: Listener): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), handler]);
  }

  /** Runs the handlers of `event.type` with it, in the order they were added; returns the event. */
  dispatch(event: FakeEvent): FakeEvent {
    for (const handler of this.listeners.get(event.type) ?? []) handler(event);
    return event;
  }

  /** Runs the click handlers, as a user's click does (a disabled element is not clickable). */
  click(): void {
    if (this.disabled) return;
    this.dispatch(new FakeEvent('click'));
  }

  /**
   * A dialog shown modal: its `open` attribute set. As the DOM does, a dialog already open, or not in a document's body,
   * cannot be shown so (it throws).
   */
  showModal(): void {
    if (this.tagName !== 'DIALOG') throw new TypeError('showModal: not a dialog');
    if (this.getAttribute('open') !== null) throw new Error('showModal: the dialog is already open');
    if (!this.ownerDocument.body.descendants().includes(this))
      throw new Error('showModal: the dialog is not in the page');
    this.modalShows += 1;
    this.setAttribute('open', '');
  }

  /** A dialog closed: `open` removed and its `close` event fired (the DOM fires it a task later; here, at once). */
  close(): void {
    if (this.getAttribute('open') === null) return;
    this.removeAttribute('open');
    this.dispatch(new FakeEvent('close'));
  }

  /** Takes this element out of its parent, as the DOM's `remove` does. */
  remove(): void {
    detach(this);
  }

  append(...nodes: readonly (FakeNode | string)[]): void {
    for (const node of nodes) this.adopt(node, this.childNodes.length);
  }

  /** Inserts the nodes before the first child, in order, as the DOM's `prepend` does. */
  prepend(...nodes: readonly (FakeNode | string)[]): void {
    nodes.forEach((node, i) => {
      this.adopt(node, i);
    });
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

  replaceChildren(...nodes: readonly (FakeNode | string)[]): void {
    for (const child of this.childNodes.splice(0)) child.parentNode = null;
    this.append(...nodes);
  }

  /** Every descendant element, depth first, in document order. */
  descendants(): FakeElement[] {
    return this.children.flatMap((c) => [c, ...c.descendants()]);
  }

  private adopt(node: FakeNode | string, at: number): void {
    // An option inserted into a select with none chosen resets it to its first enabled option, as the DOM does.
    if (this.tagName === 'SELECT' && this.chosen === null) this.chosen = undefined;
    const child = typeof node === 'string' ? new FakeText(node) : node;
    detach(child);
    this.childNodes.splice(Math.min(at, this.childNodes.length), 0, child);
    child.parentNode = this;
  }
}

/** Takes `node` out of its parent, if it has one. */
function detach(node: FakeNode): void {
  const parent = node.parentNode;
  if (parent === null) return;
  parent.childNodes.splice(parent.childNodes.indexOf(node), 1);
  node.parentNode = null;
}

/** A canvas element: the context the document gave it, and its CSS size (there is no layout). */
export class FakeCanvasElement extends FakeElement {
  width = 0;
  height = 0;
  rect = { width: 0, height: 0 };

  constructor(
    doc: FakeDocument,
    private readonly context: CanvasRenderingContext2D | null,
  ) {
    super(doc, 'canvas');
  }

  getContext(kind: string): CanvasRenderingContext2D | null {
    return kind === '2d' ? this.context : null;
  }

  getBoundingClientRect(): { readonly width: number; readonly height: number } {
    return this.rect;
  }
}

/** The document: it makes elements and text nodes, and finds an element by its id. */
export class FakeDocument {
  readonly documentElement: FakeElement = new FakeElement(this, 'html');
  readonly body: FakeElement = new FakeElement(this, 'body');
  /** The page's scrolling element: the root, unless a test says the browser has none. */
  scrollingElement: FakeElement | null = this.documentElement;
  activeElement: FakeElement | null = null;
  /** The 2D context each canvas this document makes is given: none, unless a test gives one. */
  canvasContext: () => CanvasRenderingContext2D | null = () => null;

  constructor() {
    this.documentElement.append(this.body);
  }

  createElement(tag: string): FakeElement {
    return tag === 'canvas' ? new FakeCanvasElement(this, this.canvasContext()) : new FakeElement(this, tag);
  }

  /** The first element in the document with this id, or null. */
  getElementById(id: string): FakeElement | null {
    return this.documentElement.descendants().find((d) => d.getAttribute('id') === id) ?? null;
  }

  createTextNode(data: string): FakeText {
    return new FakeText(data);
  }

  /** As the DOM's own type, for a module's constructor. */
  asDocument(): Document {
    return this as unknown as Document;
  }
}

/** A fake element as the DOM's own type, for a module's constructor. */
export const asElement = (node: FakeElement): HTMLElement => node as unknown as HTMLElement;

/**
 * The DOM's element classes the modules test with `instanceof` (dom.ts's byId), each answering by tag — HTMLElement
 * for any element — for a test to put on the global object (`vi.stubGlobal`) while it runs.
 */
export const FAKE_ELEMENT_KINDS: Readonly<Record<string, unknown>> = Object.fromEntries(
  (
    [
      ['HTMLElement', undefined],
      ['HTMLFormElement', ['FORM']],
      ['HTMLInputElement', ['INPUT']],
      ['HTMLSelectElement', ['SELECT']],
      ['HTMLTextAreaElement', ['TEXTAREA']],
      ['HTMLButtonElement', ['BUTTON']],
      ['HTMLCanvasElement', ['CANVAS']],
      ['HTMLTableSectionElement', ['TBODY', 'THEAD', 'TFOOT']],
    ] as const
  ).map(([name, tags]) => [
    name,
    {
      name,
      [Symbol.hasInstance]: (node: unknown): boolean =>
        node instanceof FakeElement && (tags === undefined || (tags as readonly string[]).includes(node.tagName)),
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
 * sets, and animation frames and timers that run only when the test runs them.
 */
export class FakeWindow {
  readonly document = new FakeDocument();
  readonly sessionStorage = new FakeStorage();
  readonly media = new FakeMediaQuery(false);
  /** Each query matchMedia was asked, in order. */
  readonly mediaQueries: string[] = [];
  devicePixelRatio = 1;
  /** performance.now's answer. */
  now = 0;
  readonly performance = { now: (): number => this.now };
  /** crypto.getRandomValues' bytes, repeated as needed: a workflow run's channel is `<name>-abcd0123` (workflows R4). */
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
  private nextId = 1;
  private readonly listeners = new Map<string, ((event: unknown) => void)[]>();

  constructor(private readonly tokens: Readonly<Record<string, string>> = {}) {}

  matchMedia(query: string): FakeMediaQuery {
    this.mediaQueries.push(query);
    return this.media;
  }

  addEventListener(type: string, handler: (event: unknown) => void): void {
    this.listeners.set(type, [...(this.listeners.get(type) ?? []), handler]);
  }

  /** Runs the window's handlers of `type`, each given `event` (a page error's fields, say), in the order added. */
  dispatch(type: string, event?: unknown): void {
    for (const handler of this.listeners.get(type) ?? []) handler(event);
  }

  requestAnimationFrame(callback: (now: number) => void): number {
    const id = this.nextId++;
    this.frames.set(id, callback);
    return id;
  }

  cancelAnimationFrame(id: number): void {
    this.frames.delete(id);
  }

  /** Runs every frame requested before this call, at `now`. */
  runFrames(now: number): void {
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
