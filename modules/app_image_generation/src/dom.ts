// The page's element helpers (docs/plans/archive/applications.md, Version 1, "The page", R73): every element made with
// createElement, every text set as text, and never markup, an address or a style attribute — both pages' policies are
// `script-src 'self'; style-src 'self'` with no inline, and the apps guard (tests/unit/apps-guard.test.ts) fails a
// source that does otherwise. Attributes are set at each call site, by literal name.

import type { Artifact, Request } from '../../../src/app-kit/activity.js';
import type { Capability, Done, FileRef } from '../../../src/app-kit/contract.js';
import type { Progress } from './board.js';
import type { Who } from './sender.js';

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
 * A command to run on the server, and Copy, which puts it on the clipboard, or says to select it where the page's clipboard
 * is refused (R282: a fix the page cannot make itself is the exact command, with Copy).
 */
export function commandWithCopy(doc: Document, command: string): HTMLElement {
  const line = el(doc, 'div', 'command');
  const copy = button(doc, 'btn', 'Copy', () => {
    const clipboard = doc.defaultView?.navigator.clipboard;
    if (clipboard === undefined) {
      copy.textContent = 'Select it to copy';
      return;
    }
    void clipboard.writeText(command).then(
      () => {
        copy.textContent = 'Copied';
      },
      () => {
        copy.textContent = 'Select it to copy';
      },
    );
  });
  line.append(el(doc, 'pre', '', command), copy);
  return line;
}

/** Shows or hides an element. */
export function show(node: HTMLElement, shown: boolean): void {
  node.hidden = !shown;
}

/** An icon inside a control with words of its own, or a mark with a name: the drawing alone, never read out. */
function drawing(doc: Document, name: string): HTMLElement {
  const node = el(doc, 'i', `ico ico-${name}`);
  node.setAttribute('aria-hidden', 'true');
  return node;
}

/** Names an element: what a screen reader says, and the same words as its tooltip. */
function named(node: HTMLElement, name: string): void {
  node.setAttribute('aria-label', name);
  node.setAttribute('title', name);
}

/**
 * A button that shows an icon alone (image-generation R43 (e)): `icon` names the drawing the stylesheet makes of
 * borders (`.ico-<icon>`), and `name` is both what a screen reader says and the tooltip.
 */
export function iconButton(doc: Document, icon: string, name: string, onClick: () => void): HTMLButtonElement {
  const node = button(doc, 'icon-btn', '', onClick);
  named(node, name);
  node.append(drawing(doc, icon));
  return node;
}

/**
 * The time pill (low-text-round R2 (a)): `time.pill.req-when` reading the time of day (`words`, sender.ts's
 * `clockWords`), its `datetime` the request's own `at`, named by the whole sender line (`name`). A `time` has no name
 * to a screen reader without a role, so it is an `img`.
 */
export function whenPill(doc: Document, at: string, words: string, name: string): HTMLElement {
  const pill = el(doc, 'time', 'pill req-when', words);
  pill.setAttribute('datetime', at);
  pill.setAttribute('role', 'img');
  named(pill, name);
  return pill;
}

/** Who sent a request, as a mark (low-text-round R6): the button, and the words it shows beside it when pressed. */
export interface SentMark {
  readonly button: HTMLButtonElement;
  /** `span.pop.sent-said`, a status, hidden until the button is pressed: the caller puts it beside the button. */
  readonly said: HTMLElement;
}

/** The icon each sender's button holds beside the avatar: none for a person who is not the page's own user. */
const SENT_ICON: Readonly<Record<Who, string | null>> = {
  here: 'screen',
  elsewhere: 'clock',
  invited: null,
  other: null,
};

/**
 * The sender's button (low-text-round R6): `button.sent` holding `span.av` — `initial`, or the guest mark and no
 * letter for an invited person — and for the page's own user one icon, a screen from this page and a clock from
 * elsewhere. Its name and tooltip are `words` in all four cases; pressed, it shows them in `said`, so a finger reaches
 * what a pointer's hover does, and hides them when pressed again or on Escape.
 */
export function sentMark(doc: Document, who: Who, initial: string, words: string): SentMark {
  const said = el(doc, 'span', 'pop sent-said');
  said.setAttribute('role', 'status');
  const control = el(doc, 'button', 'sent');
  control.setAttribute('type', 'button');
  named(control, words);
  let opened = false;
  const open = (shown: boolean): void => {
    opened = shown;
    said.textContent = shown ? words : '';
    show(said, shown);
    control.setAttribute('aria-expanded', String(shown));
  };
  control.addEventListener('click', () => {
    open(!opened);
  });
  const avatar = el(doc, 'span', who === 'invited' ? 'av guest' : 'av', initial);
  avatar.setAttribute('aria-hidden', 'true');
  control.append(avatar);
  const mark = SENT_ICON[who];
  if (mark !== null) control.append(drawing(doc, mark));
  control.addEventListener('keydown', (event: KeyboardEvent) => {
    if (event.key === 'Escape' && opened) open(false);
  });
  open(false);
  return { button: control, said };
}

/** The forms a file's Download takes: the text button under a picture, an icon button, or the file's chip. */
type DownloadForm = 'button' | 'icon' | 'chip' | 'chip-stem';

/** What a save control needs of the page. */
export interface Saving {
  /** The host's save; null where it has none or the page may not view files. */
  readonly save: ((file: FileRef) => Promise<Done<object>>) | null;
  /** False once the page is unmounted. */
  readonly live: () => boolean;
  /** The line a failed save is said on (`saidLine`). */
  readonly said: HTMLElement;
}

/** The same, where the host has a save. */
type SavingNow = Saving & { readonly save: NonNullable<Saving['save']> };

const SAVE_WORDS = { download: 'Download', notSaved: 'Not saved:', recipe: 'recipe', saves: 'download' } as const;

/** The line a failed save or share is said on: a status, hidden until there is something to say. */
export function saidLine(doc: Document): HTMLElement {
  const said = el(doc, 'p', 'notice dl-said');
  said.setAttribute('role', 'status');
  show(said, false);
  return said;
}

/** Says `words` on a said line, or takes its words away and hides it. */
export function say(said: HTMLElement, words: string): void {
  said.textContent = words;
  show(said, words !== '');
}

/**
 * The host's save of `file`, a rejection as a failure (short review L6): a save the host's bridge broke is said on the
 * file's line like one it refused, and the control is given back, rather than left off for good.
 */
export async function saveOrSaid(save: NonNullable<Saving['save']>, file: FileRef): Promise<Done<object>> {
  try {
    return await save(file);
  } catch (error: unknown) {
    return { ok: false, reason: 'failed', detail: error instanceof Error ? error.message : String(error) };
  }
}

/** Saves `file` from `control`, off while the host saves; `saved` runs once it has, a failure is said on the line. */
async function saveFrom(
  control: HTMLButtonElement,
  file: FileRef,
  saving: SavingNow,
  saved: () => void,
): Promise<void> {
  control.disabled = true;
  say(saving.said, '');
  const done = await saveOrSaid(saving.save, file);
  if (!saving.live()) return;
  control.disabled = false;
  if (done.ok) saved();
  else say(saving.said, `${SAVE_WORDS.notSaved} ${done.detail}`);
}

/** Download as an icon button (low-text-round R3): 44 px, named `Download`, no text; it saves `file`. */
export function saveIcon(doc: Document, file: FileRef, saving: SavingNow): HTMLButtonElement {
  const control = iconButton(doc, 'save', SAVE_WORDS.download, () => {
    void saveFrom(control, file, saving, () => undefined);
  });
  return control;
}

const CHIP = 'chip file';

/** A chip that saves its file, and is marked `.got` once the host has saved it. */
function saveChip(doc: Document, file: FileRef, saving: SavingNow): HTMLButtonElement {
  const control = button(doc, CHIP, '', () => {
    void saveFrom(control, file, saving, () => {
      control.classList.toggle('got', true);
    });
  });
  return control;
}

/** Whether a file is a picture's record: its name ends `.json`, in either case. */
export const isRecord = (file: FileRef): boolean => file.name.toLowerCase().endsWith('.json');

/** What a record's chip reads: `recipe`, and its file's name without the `.json` after it where records are told apart. */
const recordWords = (file: FileRef, apart: boolean): string =>
  apart ? `${SAVE_WORDS.recipe} ${file.name.slice(0, -'.json'.length)}` : SAVE_WORDS.recipe;

/**
 * A file as a chip (low-text-round R7): `.chip.file`, an image's reading its name beside the image icon and a `.json`
 * record's reading `recipe` beside the record icon. Its name begins with the word it shows (WCAG 2.5.3, Label in Name;
 * short review M1): `<name>, <size>` for an image and `recipe, <name>, <size>` for a record, then `, download` where it
 * is a button. Where the host has a save it is a button that saves that file and gains `.got` once saved; where it has
 * none it is a `span`, a named picture.
 *
 * `apart` (the walkthrough of 2026-12-07: two records of one reply both read `recipe`): a record then reads its
 * file's stem after the word, `recipe b1` for `b1.json`, and is named `recipe b1, b1.json, <size>`.
 */
export function fileChip(doc: Document, file: FileRef, saving: Saving, apart = false): HTMLElement {
  const record = isRecord(file);
  const { save } = saving;
  const chip = save === null ? el(doc, 'span', CHIP) : saveChip(doc, file, { ...saving, save });
  if (save === null) chip.setAttribute('role', 'img');
  const shown = record ? recordWords(file, apart) : file.name;
  const name = [...(record ? [shown] : []), file.name, sizeWords(file.size)].join(', ');
  named(chip, save === null ? name : `${name}, ${SAVE_WORDS.saves}`);
  chip.append(drawing(doc, record ? 'json' : 'image'), shown);
  return chip;
}

/** A state a pill says in one word (R43 (a)): its mark turns while `running`, is a check at `done`. */
export type PillState = 'waiting' | 'running' | 'done' | 'stopped' | 'skipped';

/** Sets a state pill's state and its one word; the stylesheet draws its mark from `data-state`. */
export function setPill(node: HTMLElement, state: PillState, word: string = state): void {
  node.setAttribute('data-state', state);
  node.textContent = word;
}

/** A state pill: one word and a mark, animated only while running (and never under reduced motion). */
export function statePill(doc: Document, state: PillState, word: string = state): HTMLElement {
  const node = el(doc, 'span', 'job');
  setPill(node, state, word);
  return node;
}

const PERCENT = 100;

/** A progress bar of one segment a step (R43 (g)), kept and updated in place so its animation is not restarted. */
export interface ProgressBar {
  readonly element: HTMLElement;
  /** Draws `progress`, named `label` for a screen reader; the name is never shown. */
  readonly update: (progress: Progress, label: string) => void;
}

export function progressBar(doc: Document): ProgressBar {
  const element = el(doc, 'div', 'prog');
  element.setAttribute('role', 'progressbar');
  element.setAttribute('aria-valuemin', '0');
  const segments: HTMLElement[] = [];
  return {
    element,
    update(progress: Progress, label: string): void {
      element.setAttribute('aria-valuemax', String(progress.total));
      element.setAttribute('aria-valuenow', String(progress.done));
      element.setAttribute('aria-label', label);
      element.setAttribute('data-state', progress.state);
      progress.segments.forEach((segment, n) => {
        const made = segments[n] ?? el(doc, 'i', 'seg-step');
        if (segments[n] === undefined) {
          made.setAttribute('aria-hidden', 'true');
          segments.push(made);
          element.append(made);
        }
        made.setAttribute('data-state', segment.state);
        made.setAttribute('title', segment.stage.title);
        made.style.setProperty('--p', `${String(Math.round(PERCENT * segment.part))}%`);
      });
    },
  };
}

/** A coloured dot for a member, its colour a custom property the stylesheet reads. */
export function dot(doc: Document, colour: string): HTMLElement {
  const node = el(doc, 'i', 'agent-dot');
  node.style.setProperty('--c', colour);
  node.setAttribute('aria-hidden', 'true');
  return node;
}

/** What a numbered step's head shows after its number: its member's colour and name, and the step's words. */
export interface StepHead {
  /** The member's colour on the roster; '' until the roster names the member. */
  readonly colour: string;
  readonly member: string;
  readonly words: string;
}

/**
 * A numbered step's head (image-generation R43 (h)): its number in a badge, its member's dot and name, and its words.
 * The one drawing of a step, for the Results view's "How it was made" and for "The plan" on the New view (the owner,
 * 2026-12-07: the plan's steps "numbered and coloured like the steps in" How it was made), so the two cannot drift.
 * The parts in order, for a `summary` or a line to hold: `[badge, dot, name, words]`.
 */
export function stepHead(
  doc: Document,
  n: number,
  step: StepHead,
): readonly [HTMLElement, HTMLElement, HTMLElement, HTMLElement] {
  return [
    el(doc, 'span', 'made-n', String(n)),
    dot(doc, step.colour),
    el(doc, 'b', '', step.member),
    el(doc, 'small', '', step.words),
  ];
}

/** A file's size in words: bytes, KB or MB, as a person reads it. */
export function sizeWords(bytes: number): string {
  const kilo = 1024;
  if (bytes < kilo) return `${String(bytes)} B`;
  if (bytes < kilo * kilo) return `${String(Math.round(bytes / kilo))} KB`;
  return `${(bytes / (kilo * kilo)).toFixed(1)} MB`;
}

/**
 * A region that scrolls, made reachable by keyboard (axe's scrollable-region-focusable): focusable, a region, named by
 * its heading, which takes `id` (one page of an application a document, so the ids are its own).
 */
export function scrollRegion(region: HTMLElement, heading: HTMLElement, id: string): void {
  heading.setAttribute('id', id);
  region.setAttribute('tabindex', '0');
  region.setAttribute('role', 'region');
  region.setAttribute('aria-labelledby', id);
}

/** Why a request cannot be sent: the host does not state `channels.say` (R70). */
export const NO_SAY = 'This page may watch this server’s team but not send to it.';

/** The page's three views (the mock's `#home`, `#run` and `#result`). */
export type View = 'home' | 'run' | 'result';

/** What every view is handed by the page (app.ts). */
export interface PageContext {
  readonly doc: Document;
  /** Whether the host states a capability now. */
  readonly can: (capability: Capability) => boolean;
  /**
   * A returned file's picture, shown by the host (`files.view`): the bundle never holds an address. One element a slot
   * and file, made once, so drawing a view again shows no picture twice.
   */
  readonly picture: (slot: string, file: FileRef, lazy?: boolean) => HTMLElement;
  /**
   * A Download button for a returned file, and the line that says why a save failed (Version 1.4, R112): none where the
   * host has no `save` (contract 1.0) or may not view files. `lazy` pictures (R111) are asked of the host only once
   * their place comes into view.
   *
   * By `form` (low-text-round R3, R7): `'button'`, the default, is that text button and its own line, `[button, line]`
   * or `[]`; `'icon'` is the icon button named `Download` alone, `[button]` or `[]`; `'chip'` is the file's chip, always
   * `[chip]`, a button where the host saves and a `span` where it does not, and `'chip-stem'` the same chip with a
   * record told apart by its file's stem (`fileChip`'s `apart`). The icon's and the chip's failures are
   * said on `said(file)`. Each call makes a new control: a view that must keep one across redraws keeps it.
   */
  readonly download: (file: FileRef, form?: DownloadForm) => readonly HTMLElement[];
  /**
   * The line a failed save or share of `file` is said on (`Not saved: …`, `Not shared: …`): one element a file, made
   * once, hidden while it has nothing to say. `download`'s icon and chip and `share` say there; the view places it.
   */
  readonly said: (file: FileRef) => HTMLElement;
  /**
   * `content`, a picture's place, with a button over it that opens `image` full screen (viewer.ts, R43 (e)); `slot`
   * names where on the page it is, so focus can return there once the viewer closes.
   */
  readonly zoom: (slot: string, image: Artifact, content: HTMLElement) => HTMLElement;
  readonly go: (view: View) => void;
  /** Who sent a request, and when, in words (sender.ts, R89). */
  readonly sender: (request: Pick<Request, 'conversation' | 'user' | 'at'>) => string;
  /**
   * A request's time pill (low-text-round R2 (a)): `time.pill.req-when` reading the time of day in the reader's zone,
   * named by `sender`'s line; null for a time that cannot be read, and then no pill is drawn. A new element each call.
   */
  readonly clock: (request: Pick<Request, 'conversation' | 'user' | 'at'>) => HTMLElement | null;
  /** Who sent a request, as the button and the words it shows when pressed (low-text-round R6). New each call. */
  readonly who: (request: Pick<Request, 'conversation' | 'user'>) => SentMark;
  /** Edit, as the viewer's: the picture becomes the composer's source, on the New view. */
  readonly edit: (image: Artifact) => void;
  /**
   * Share for `image` outside the viewer (low-text-round R3): an icon button named `Share`, one an image and the same
   * one at every call, hidden until the PNG file has been made from the loaded image inside `picture` (what `picture`
   * above returned for that file) and the browser says it can share that file. A failure is said on `said(image.file)`.
   */
  readonly share: (image: Artifact, picture: HTMLElement) => HTMLButtonElement;
}
