// The Chat page's helpers the views share (docs/plans/chat.md, Part 3), as Image Generation's (modules/app_image_
// generation/src/dom.ts) for the four of them: every element made with createElement, every text set as text, and never
// markup, an address or a style attribute — both pages' policies are `script-src 'self'; style-src 'self'` with no
// inline, and the apps guard (tests/unit/apps-guard.test.ts) fails a source that does otherwise. An icon is made by
// icons.ts; an attribute is set at each call site, by literal name. Beside the elements, the two things more than one
// view needs and none should write for itself: a Tab trap for a drawer, a menu or a dialog (`focusables`, `trapTab`),
// and the byte count of a text against the image's limits (`utf8Bytes`, `jsonTextBytes`, `MAX_TEXT_BYTES`,
// `MAX_TEXT_JSON_BYTES`), which counts what a browser page has (TextEncoder), not what Node has (Buffer).

import { icon, type IconName } from './icons.js';

/** An element of `tag` with a class and its text. */
export function el<K extends keyof HTMLElementTagNameMap>(
  doc: Document,
  tag: K,
  className = '',
  text = '',
): HTMLElementTagNameMap[K] {
  const node = doc.createElement(tag);
  if (className !== '') node.className = className;
  if (text !== '') node.textContent = text;
  return node;
}

/** A button of type `button` that runs `onClick`. */
export function button(doc: Document, className: string, text: string, onClick: () => void): HTMLButtonElement {
  const node = el(doc, 'button', className, text);
  node.setAttribute('type', 'button');
  node.addEventListener('click', onClick);
  return node;
}

/**
 * A button that shows an icon alone: `name` is the drawing (icons.ts), `label` both what a screen reader says and the
 * tooltip, `className` the mock's class for the place, `c-iconbtn` unless the place has its own. An empty label throws:
 * a button with no name is a mistake in the page.
 */
export function iconButton(
  doc: Document,
  name: IconName,
  label: string,
  onClick: () => void,
  className = 'c-iconbtn',
): HTMLButtonElement {
  if (label.trim() === '') throw new Error(`iconButton: the ${JSON.stringify(name)} button has no name`);
  const node = button(doc, className, '', onClick);
  node.setAttribute('aria-label', label);
  node.setAttribute('title', label);
  node.append(icon(doc, name));
  return node;
}

/**
 * Shows or hides an element by its `hidden` attribute. That hides only where the stylesheet says so: the rule
 * `.asha-app [hidden] { display: none !important; }` is in modules/app_chat/static/app.css, and an element with a
 * `display` rule of its own stays on the page without it (tests/unit/app-chat-dom.dom.test.ts holds the rule there).
 */
export function show(node: HTMLElement, shown: boolean): void {
  node.hidden = !shown;
}

/** What Tab can visit, as a selector: the controls and links of a page, and anything given a `tabindex`. */
const TABBABLE = 'a[href], button, input:not([type="hidden"]), select, textarea, summary, [tabindex]';

/**
 * The elements inside `root` that Tab visits, in document order: those a control or a link is, or a `tabindex` of 0 or
 * more gives, but not one that is disabled, or inside a `hidden` or `inert` element. An element a style sheet hides is not
 * known here: the page hides by `hidden` (`show`).
 */
export function focusables(root: HTMLElement): HTMLElement[] {
  return Array.from(root.querySelectorAll<HTMLElement>(TABBABLE)).filter(
    (node) => node.tabIndex >= 0 && !node.matches(':disabled') && node.closest('[hidden], [inert]') === null,
  );
}

/**
 * Keeps Tab inside `root`, called with each `keydown` of a modal's own: Tab past its last element goes to its first,
 * and Shift+Tab before its first goes to its last, the event's default prevented; focus on `root` itself, on something
 * Tab does not visit, or outside it also goes to the end the key points at. A `root` with nothing to visit takes the key
 * and keeps focus where it is. Any other key is left alone, and so is a Tab with Ctrl, Alt or Meta held, which the
 * browser or the system keeps for itself. A key that starts on the body, once the focused button has been removed, never
 * reaches a handler on `root`: attach it to the document while the modal is open.
 */
export function trapTab(event: KeyboardEvent, root: HTMLElement): void {
  if (event.key !== 'Tab' || event.ctrlKey || event.altKey || event.metaKey) return;
  const tabbable = focusables(root);
  const first = tabbable[0];
  const last = tabbable.at(-1);
  if (first === undefined || last === undefined) {
    event.preventDefault();
    return;
  }
  const active = root.ownerDocument.activeElement;
  const at = active === null ? -1 : tabbable.indexOf(active as HTMLElement);
  if (event.shiftKey && at <= 0) {
    event.preventDefault();
    last.focus();
  } else if (!event.shiftKey && (at < 0 || at === tabbable.length - 1)) {
    event.preventDefault();
    first.focus();
  }
}

/** The most bytes a person's text may hold in UTF-8: the image's `MAX_TEXT_BYTES`, past which it refuses the text. */
export const MAX_TEXT_BYTES = 32_768;
/**
 * The most bytes of a person's text written as JSON inside its quotes: the image's `MAX_TEXT_JSON_BYTES`, past which the
 * page could not read the message back (a quote, a newline or a control character takes two bytes or six).
 */
export const MAX_TEXT_JSON_BYTES = 40_000;

/** The bytes of `text` in UTF-8, as the image counts them. */
export const utf8Bytes = (text: string): number => new TextEncoder().encode(text).length;

const QUOTES = '""'.length;

/** The bytes of `text` written as a JSON string, inside its quotes: what `MAX_TEXT_JSON_BYTES` is held to. */
export const jsonTextBytes = (text: string): number => utf8Bytes(JSON.stringify(text)) - QUOTES;
