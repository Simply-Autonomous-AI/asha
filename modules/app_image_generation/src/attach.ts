// The composer's upload (docs/plans/archive/applications.md, Version 1, "Uploads from the website", R79 and R83's last clause;
// A57), the same on both hosts: an attach button opening a visually hidden picker, the composer box as a drop target,
// the upload started at once through `host.attach` with its progress and a cancelling signal, and a card showing the
// person's own file, its size, a determinate bar and Cancel; then Remove, or on a refusal the reason, Try again and
// Remove. One image at a time. Each file is checked before a byte is sent: its first bytes (PNG, JPEG or WebP) and that
// it is not empty. An image has no largest size (the owner, 2026-12-07: "it should not have any such limit. Some phones
// take photos at up to 200 MBs."): both hosts state `attachMaxBytes` as Infinity, and the size is never a refusal here. A polite live region says what happened.
// One picture is sent with as many messages as the person likes, and is uploaded once where the server keeps it
// (`Attached.reusable`, contract 1.4; applications R82). A server older than that takes an upload with one message: the
// file is uploaded again only when the person next sends (`ready`), never before, so nothing waits for a copy that may
// not be wanted (2026-12-11: 20,000,000 bytes sent again after every edit held Generate for about 16 s). A server that
// says it keeps the upload no more has the kept file uploaded again (`again`).

import type { ApplicationHost, Attached, Done } from '../../../src/app-kit/contract.js';
import { button, el, show, sizeWords } from './dom.js';

/** What the picker accepts: the three image kinds the team edits. */
const ACCEPT = 'image/png,image/jpeg,image/webp';
/** The thumbnail's side in CSS px, and the most device pixels a CSS px it draws. */
const THUMB = 64;
const MAX_RATIO = 2;

/** The centred square of a `width` by `height` source that fills a square thumbnail: its left, top and side. */
function coverOf(width: number, height: number): readonly [number, number, number] {
  const side = Math.min(width, height);
  return [(width - side) / 2, (height - side) / 2, side];
}

/** A bitmap of the file, or null where the browser cannot decode it. */
async function bitmapOf(win: Window, file: Blob): Promise<ImageBitmap | null> {
  try {
    return await win.createImageBitmap(file);
  } catch {
    // A file this browser cannot decode is shown as a tile: expected, not a failure (the plan's thumbnail).
    return null;
  }
}

/** The bytes a file's kind is read from. */
const HEAD_BYTES = 12;
const PERCENT = 100;
/** The live region speaks at each quarter of an upload. */
const QUARTER = 25;

export const ATTACH_WORDS = {
  label: 'Attach an image',
  busy: 'One image at a time. Wait for this one or cancel it.',
  notImage: 'Only PNG, JPEG or WebP images can be attached.',
  empty: 'That file is empty.',
  attached: (name: string): string => `Image attached: ${name}`,
  uploading: (percent: number): string => `Uploading, ${String(percent)} percent`,
  failed: (reason: string): string => `Upload failed: ${reason}`,
  /** Under Generate: the picture had to be uploaded again to be sent, and was not, or another has taken its place. */
  notSent: 'Nothing was sent: that image is no longer attached.',
  /** On the card: how long a server that takes an upload again keeps one no message has named (applications R81). */
  kept: 'Kept 24 hours if not sent',
  removed: 'Image removed',
  rest: (name: string): string => `Only ${name} was taken; the other files were ignored.`,
  drop: 'Drop the image to attach',
} as const;

/** The signatures a file's first bytes must open with (PNG; JPEG; WebP's "RIFF" with "WEBP" at byte 8). */
const PNG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG = [0xff, 0xd8, 0xff];
const RIFF = [0x52, 0x49, 0x46, 0x46];
const WEBP = [0x57, 0x45, 0x42, 0x50];
const WEBP_AT = 8;

const opens = (bytes: Uint8Array, signature: readonly number[], at = 0): boolean =>
  signature.every((byte, n) => bytes[at + n] === byte);

/** Whether a file's first bytes are a PNG's, a JPEG's or a WebP's. */
export function isImageHead(bytes: Uint8Array): boolean {
  return opens(bytes, PNG) || opens(bytes, JPEG) || (opens(bytes, RIFF) && opens(bytes, WEBP, WEBP_AT));
}

/** Why a file may not be attached, or null: checked before a byte is sent. */
async function refusalOf(file: Blob): Promise<string | null> {
  if (file.size === 0) return ATTACH_WORDS.empty;
  const head = new Uint8Array(await file.slice(0, HEAD_BYTES).arrayBuffer());
  return isImageHead(head) ? null : ATTACH_WORDS.notImage;
}

type Upload =
  | { readonly kind: 'none' }
  | { readonly kind: 'checking' }
  | {
      readonly kind: 'uploading';
      readonly file: File;
      readonly abort: AbortController;
      readonly percent: number;
      readonly said: number;
    }
  | { readonly kind: 'done'; readonly file: File; readonly attached: Attached }
  | { readonly kind: 'failed'; readonly file: File; readonly reason: string };

export interface AttachOptions {
  readonly doc: Document;
  readonly host: Pick<ApplicationHost, 'attach'>;
  /** Whether the host states `files.attach` now. */
  readonly allowed: () => boolean;
  /** Called after every change of the upload's state. */
  readonly changed: () => void;
  /** Called when the person has picked or dropped a file that will be sent, before its upload starts. */
  readonly picked: () => void;
  /** Whether the card is shown while something is attached: the composer hides it while a new image is chosen. */
  readonly shown: () => boolean;
}

export interface AttachControl {
  /** The paperclip button and the hidden picker it opens, for the composer box. */
  readonly button: HTMLButtonElement;
  readonly input: HTMLInputElement;
  /** The card, above the textarea; empty while nothing is attached. */
  readonly card: HTMLElement;
  /** The polite live region. */
  readonly live: HTMLElement;
  /** Takes picked or dropped files: the first that may be attached, or says why none may. */
  readonly take: (files: readonly File[]) => Promise<void>;
  readonly uploading: () => boolean;
  /** The finished upload, or null. */
  readonly attached: () => Attached | null;
  readonly name: () => string;
  /** Removes what is attached, saying so when `say` is true. */
  readonly remove: (say: boolean) => void;
  /** A message named `attached` and was taken: without `reusable`, no other message may name it. */
  readonly sent: (attached: Attached) => void;
  /** `attached` to name in a message now: itself, or the same file uploaded again where a message has spent it. */
  readonly ready: (attached: Attached) => Promise<Attached | null>;
  /** The file of `attached` uploaded again, for a new id; null when it is attached no more or did not upload. */
  readonly again: (attached: Attached) => Promise<Attached | null>;
  /** Disables the button and the picker without `files.attach`, and shows or hides the card. */
  readonly refresh: () => void;
  /** Cancels an upload in flight. */
  readonly destroy: () => void;
}

export function createAttach(options: AttachOptions): AttachControl {
  const { doc, host } = options;
  let upload: Upload = { kind: 'none' };
  let alive = true;
  const live = (): boolean => alive;

  const attachButton = button(doc, 'attach-btn', '', () => {
    input.click();
  });
  attachButton.setAttribute('aria-label', ATTACH_WORDS.label);
  attachButton.setAttribute('title', ATTACH_WORDS.label);
  attachButton.append(el(doc, 'span', 'clip'));
  attachButton.firstElementChild?.setAttribute('aria-hidden', 'true');
  const input = el(doc, 'input', 'attach-input');
  input.setAttribute('type', 'file');
  input.setAttribute('accept', ACCEPT);
  input.setAttribute('tabindex', '-1');
  input.setAttribute('aria-hidden', 'true');
  input.addEventListener('change', () => {
    const picked = Array.from(input.files ?? []);
    // Cleared, so the same file can be picked again.
    input.value = '';
    void take(picked);
  });
  const card = el(doc, 'div', 'attach-card');
  const region = el(doc, 'p', 'attach-live');
  region.setAttribute('role', 'status');
  region.setAttribute('aria-live', 'polite');

  const say = (words: string): void => {
    region.textContent = words;
  };

  function set(next: Upload): void {
    upload = next;
    draw();
    options.changed();
  }

  /** Cancels an upload in flight, if one is. */
  function release(): void {
    if (upload.kind === 'uploading') upload.abort.abort();
  }

  async function take(files: readonly File[]): Promise<void> {
    if (!options.allowed() || files.length === 0) return;
    if (upload.kind === 'uploading' || upload.kind === 'checking') {
      say(ATTACH_WORDS.busy);
      return;
    }
    const before = upload;
    upload = { kind: 'checking' };
    const reasons = await Promise.all(files.map((f) => refusalOf(f)));
    if (!live()) return;
    const at = reasons.indexOf(null);
    const file = files[at];
    if (file === undefined) {
      upload = before;
      say(reasons[0] ?? ATTACH_WORDS.notImage);
      return;
    }
    upload = before;
    release();
    if (files.length > 1) say(ATTACH_WORDS.rest(file.name));
    options.picked();
    await send(file);
  }

  /** Uploads `file`: what it is attached as, or null when it was refused, cancelled or removed, which is said. */
  async function send(file: File): Promise<Attached | null> {
    if (!thumbs.has(file)) thumbnail(file);
    const abort = new AbortController();
    const mine: Upload = { kind: 'uploading', file, abort, percent: 0, said: 0 };
    set(mine);
    const progress = (sent: number, total: number): void => {
      if (upload.kind !== 'uploading' || upload.abort !== abort) return;
      const percent = Math.round((PERCENT * sent) / Math.max(1, total));
      const quarter = Math.floor(percent / QUARTER) * QUARTER;
      const said = quarter > upload.said ? quarter : upload.said;
      if (said !== upload.said) say(ATTACH_WORDS.uploading(said));
      upload = { ...upload, percent, said };
      drawBar(percent, file.name);
    };
    const got: Done<{ readonly attached: Attached }> = await host.attach(file, file.name, progress, abort.signal);
    if (!live() || upload.kind !== 'uploading' || upload.abort !== abort) return null;
    if (!got.ok) {
      say(ATTACH_WORDS.failed(got.detail));
      set({ kind: 'failed', file, reason: got.detail });
      return null;
    }
    say(ATTACH_WORDS.attached(file.name));
    set({ kind: 'done', file, attached: got.attached });
    return got.attached;
  }

  /** The thumbnail of each file sent, made once a file. */
  const thumbs = new Map<File, HTMLElement>();

  /**
   * The person's own file drawn on a 64 px canvas, cover-fit, with no address at all (the website's policy allows no
   * `blob:` image): from `createImageBitmap`, closed once drawn. Where that is missing or fails, or a canvas has no 2D
   * context, a neutral tile with the file's extension stands in, never an error.
   */
  function thumbnail(file: File): void {
    const canvas = el(doc, 'canvas', 'thumb');
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', `Preview of ${file.name}`);
    thumbs.set(file, canvas);
    void drawThumbnail(canvas, file);
  }

  async function drawThumbnail(canvas: HTMLCanvasElement, file: File): Promise<void> {
    const win = doc.defaultView;
    const ratio = Math.min(MAX_RATIO, win?.devicePixelRatio ?? 1);
    const ctx = canvas.getContext('2d');
    const bitmap = win !== null && 'createImageBitmap' in win && ctx !== null ? await bitmapOf(win, file) : null;
    if (bitmap === null || ctx === null) {
      tile(file);
      return;
    }
    canvas.width = THUMB * ratio;
    canvas.height = THUMB * ratio;
    const [sx, sy, side] = coverOf(bitmap.width, bitmap.height);
    ctx.drawImage(bitmap, sx, sy, side, side, 0, 0, THUMB * ratio, THUMB * ratio);
    bitmap.close();
  }

  /** The file's extension on a neutral tile, in the canvas's place. */
  function tile(file: File): void {
    const dot = file.name.lastIndexOf('.');
    const words = dot === -1 ? 'image' : file.name.slice(dot + 1).toUpperCase();
    const node = el(doc, 'span', 'thumb tile', words);
    node.setAttribute('role', 'img');
    node.setAttribute('aria-label', `Preview of ${file.name}`);
    thumbs.set(file, node);
    if (upload.kind !== 'none' && upload.kind !== 'checking' && upload.file === file) draw();
  }
  const bar = el(doc, 'div', 'attach-bar');
  bar.setAttribute('role', 'progressbar');
  bar.setAttribute('aria-valuemin', '0');
  bar.setAttribute('aria-valuemax', String(PERCENT));
  const fill = el(doc, 'span', 'attach-fill');
  bar.append(fill);

  function drawBar(percent: number, name: string): void {
    bar.setAttribute('aria-valuenow', String(percent));
    bar.setAttribute('aria-label', `Uploading ${name}`);
    fill.style.setProperty('--p', `${String(percent)}%`);
  }

  function remove(sayIt: boolean): void {
    if (upload.kind === 'none' || upload.kind === 'checking') return;
    release();
    if (sayIt) say(ATTACH_WORDS.removed);
    set({ kind: 'none' });
    attachButton.focus();
  }

  /** The uploads a message has named that no other may. */
  const spent = new Set<string>();

  async function again(attached: Attached): Promise<Attached | null> {
    if (upload.kind !== 'done' || upload.attached.upload !== attached.upload) return null;
    return send(upload.file);
  }

  /** Whether the card shows: something is attached and the composer shows it. */
  const visible = (): boolean => upload.kind !== 'none' && upload.kind !== 'checking' && options.shown();

  function draw(): void {
    card.classList.toggle('failed', upload.kind === 'failed');
    show(card, visible());
    if (upload.kind === 'none' || upload.kind === 'checking') {
      card.replaceChildren();
      return;
    }
    const { file } = upload;
    const name = el(doc, 'b', 'attach-name', file.name);
    name.setAttribute('title', file.name);
    const about = el(doc, 'div', 'attach-about');
    about.append(name, el(doc, 'small', '', sizeWords(file.size)));
    const parts: HTMLElement[] = [thumbs.get(file) ?? el(doc, 'span'), about];
    if (upload.kind === 'uploading') {
      drawBar(upload.percent, file.name);
      about.append(bar);
      parts.push(
        button(doc, 'attach-cancel', 'Cancel', () => {
          remove(true);
        }),
      );
    } else if (upload.kind === 'done') {
      if (upload.attached.reusable === true) about.append(el(doc, 'small', '', ATTACH_WORDS.kept));
      const x = button(doc, 'attach-remove', '×', () => {
        remove(true);
      });
      x.setAttribute('aria-label', `Remove ${file.name}`);
      parts.push(x);
    } else {
      about.append(el(doc, 'span', 'attach-error', ATTACH_WORDS.failed(upload.reason)));
      const again = upload;
      parts.push(
        button(doc, 'attach-cancel', 'Try again', () => {
          void send(again.file);
        }),
        button(doc, 'attach-cancel', 'Remove', () => {
          remove(true);
        }),
      );
    }
    card.replaceChildren(...parts);
  }

  function refresh(): void {
    show(card, visible());
    attachButton.disabled = !options.allowed();
    input.disabled = !options.allowed();
  }

  draw();
  refresh();
  return {
    button: attachButton,
    input,
    card,
    live: region,
    take,
    uploading: () => upload.kind === 'uploading' || upload.kind === 'checking',
    attached: () => (upload.kind === 'done' ? upload.attached : null),
    name: () => (upload.kind === 'none' || upload.kind === 'checking' ? '' : upload.file.name),
    remove,
    sent: (attached) => {
      if (attached.reusable !== true) spent.add(attached.upload);
    },
    ready: (attached) => (spent.has(attached.upload) ? again(attached) : Promise.resolve(attached)),
    again,
    refresh,
    destroy(): void {
      release();
      alive = false;
    },
  };
}
