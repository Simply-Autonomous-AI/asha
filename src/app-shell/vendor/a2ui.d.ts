// Hand-written declarations of ./a2ui.js, the A2UI renderer the website builds once and this repository keeps as a byte
// copy (the widget design's section 8; rulings R154 and R185). They declare exactly the ten names the bundle exports
// (a2ui.build.json, `exports`), each only as far as the host uses it (section 6): an element class taken from the
// catalog's `components`, a catalog with the host's own `openUrl`, a message processor, the surface element, and the
// three drawing helpers. The packages' own types are not imported (this repository takes no dependency on them), and
// none is `any`. Each shape was read from the installed packages' own declaration files (@a2ui/lit 0.17.1,
// @a2ui/web_core 0.18.0, lit 3.3.3) and is a subset of it. On 2026-12-16 this file was compiled against those packages:
// the package's own `html`, `repeat`, `sanitizeMediaUrl`, `OpenUrlApi`, `BASIC_FUNCTIONS`, `nothing`, an `A2uiSurface`
// and a `MessageProcessor` fit what is declared here, and so do the members listed for an element, a component and a
// function. Two things are narrower than the packages say, on purpose: an element class, which the packages type only
// as `CustomElementConstructor` though what they build is a Lit element (`LitElement`, `A2uiLitElement`; Lit hides
// `updated` and `render` as protected, which only the language enforces), and a function's or component's schema, which
// is the package's own (Zod) and passes through the host untouched. A member the host needs later is added here after
// reading the same files; tests/unit/a2ui-vendor.test.ts holds the names to the bundle's and the record's, and the file
// to the compiler.

/** What `html` makes: a template, drawn by the element's own update. */
export interface TemplateResult {
  readonly strings: TemplateStringsArray;
  readonly values: readonly unknown[];
}

/** lit's `html` tag. */
export declare const html: (strings: TemplateStringsArray, ...values: readonly unknown[]) => TemplateResult;

/** lit's `nothing`: a value that draws nothing. */
export declare const nothing: symbol;

/** lit's `repeat` directive: the drawing of a list, by a key when one is given. */
export interface RepeatFunction {
  <T>(items: Iterable<T>, template: (item: T, index: number) => unknown): unknown;
  <T>(
    items: Iterable<T>,
    key: (item: T, index: number) => unknown,
    template: (item: T, index: number) => unknown,
  ): unknown;
}
export declare const repeat: RepeatFunction;

/** An address for a picture or a medium: the trimmed text when its scheme is allowed, otherwise undefined. */
export declare function sanitizeMediaUrl(urlInput: unknown): string | undefined;

/** A surface's data, by JSON pointer. */
export interface DataModel {
  get(path: string): unknown;
  set(path: string, value: unknown): this;
}

/** What a function is run with. */
export interface DataContext {
  readonly path: string;
  readonly dataModel: DataModel;
  readonly isUserActivated: boolean;
}

/** A function's contract. The schema is the package's own (Zod); the host does not read it. */
export interface FunctionApi {
  readonly name: string;
  readonly returnType: string;
  readonly schema: unknown;
  readonly allowedCallers?: 'rendererOnly' | 'agentOnly' | 'rendererOrAgent';
  readonly requiresUserActivation?: boolean;
  readonly description?: string;
}

/** A function the renderer can run: its contract and what it does. */
export interface FunctionImplementation extends FunctionApi {
  execute(args: Readonly<Record<string, unknown>>, context: DataContext, abortSignal?: AbortSignal): unknown;
}

/** The contract of the `openUrl` function, which the package opens at once and the host replaces. */
export declare const OpenUrlApi: FunctionApi & { readonly name: 'openUrl'; readonly returnType: 'void' };

/** The functions of the basic catalog, `openUrl` among them. */
export declare const BASIC_FUNCTIONS: readonly FunctionImplementation[];

/**
 * A function made from a contract and what it does. `args` are the values the message gave, resolved; the result is
 * what the function stands for in the surface.
 */
export declare function createFunctionImplementation(
  api: FunctionApi,
  execute: (args: Readonly<Record<string, unknown>>, context: DataContext, abortSignal?: AbortSignal) => unknown,
): FunctionImplementation;

/** An element of a component: a Lit element that binds itself to the node the surface gave it. */
export interface ComponentElement extends HTMLElement {
  readonly renderRoot: HTMLElement | DocumentFragment;
  readonly updateComplete: Promise<boolean>;
  /** The component's properties as the message gave them, resolved; undefined until it is bound to a node. */
  readonly controller: { readonly props: Readonly<Record<string, unknown>> | undefined };
  requestUpdate(): void;
  /** Runs after each update. */
  updated(changed: ReadonlyMap<PropertyKey, unknown>): void;
  /** What the element draws. */
  render(): unknown;
}

/** The class of a component's element, which the host subclasses and registers under a tag of its own. */
export interface ComponentElementClass {
  new (): ComponentElement;
}

/** A component of a catalog: its name and schema, and the element that draws it under its tag. */
export interface ComponentImplementation {
  readonly name: string;
  readonly schema: unknown;
  readonly tagName: string;
  readonly element: ComponentElementClass;
}

/** What a copy of a catalog takes in place of its own: the whole list of components or of functions. */
export interface CatalogCopy<C extends ComponentImplementation, F extends FunctionImplementation> {
  readonly components?: readonly C[];
  readonly functions?: readonly F[];
}

/** A catalog of components and functions. */
export interface Catalog<
  C extends ComponentImplementation = ComponentImplementation,
  F extends FunctionImplementation = FunctionImplementation,
> {
  readonly id: string;
  readonly components: ReadonlyMap<string, C>;
  readonly functions: ReadonlyMap<string, F>;
  copyWith(options: CatalogCopy<C, F>): Catalog<C, F>;
}

/** The basic catalog: its eighteen components and fourteen functions. */
export declare const basicCatalog: Catalog;

/** What a button hands over when it is pressed. */
export interface ActionPayload {
  readonly name: string;
  readonly surfaceId: string;
  readonly sourceComponentId: string;
  readonly timestamp: string;
  readonly context: Readonly<Record<string, unknown>>;
  readonly userMessage?: string;
}

export type ActionHandler = (action: ActionPayload) => void | Promise<void>;

/** The end of a listening. */
export interface Subscription {
  unsubscribe(): void;
}

/** One surface, as the processor holds it. */
export interface SurfaceModel {
  readonly id: string;
  readonly dataModel: DataModel;
  readonly sendDataModel: boolean;
}

/** Takes the agent's messages, keeps a model of each surface and hands a press to the action handler. */
export declare class MessageProcessor {
  constructor(catalogs: Catalog[], actionHandler?: ActionHandler);
  /** Applies a message, a list of messages or a wrapper of them; throws, naming the field, when one is wrong. */
  processMessages(messages: object): void;
  getSurface(id: string): SurfaceModel | undefined;
  /** The data of the surfaces that send it, by surface, or undefined when none does. */
  getRendererDataModel(version?: string): Record<string, unknown> | undefined;
  onSurfaceCreated(handler: (surface: SurfaceModel) => void): Subscription;
  onSurfaceDeleted(handler: (id: string) => void): Subscription;
  dispose(): void;
}

/** The element that draws a surface (the tag `a2ui-surface`), in its own children and not in a shadow root. */
export declare class A2uiSurface extends HTMLElement {
  surface: SurfaceModel | undefined;
  readonly updateComplete: Promise<boolean>;
}
