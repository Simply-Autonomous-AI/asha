// A picture full screen (image-generation R43 (e); the owner, 2026-12-06: "Clicking on a past image doesn't seem to do
// anything. It should make it go full screen with options to Save to device (download), Edit (to kick off a new job
// with that image as the source), or Share - each of those options should be an icon button."). The browser's own
// modal `dialog`: it is drawn over the whole window whatever contains the page, keeps the keyboard inside it, and
// closes on Escape, giving focus back to the picture pressed (and, when a redraw has replaced that button, to the one
// now in its place). Save is the host's `save`, as Download is; Edit hands the picture to the composer as its source;
// Share is the browser's own share sheet with the picture as a file, and is shown only where the browser says it can
// share that file — nothing else is done in its place.
//
// Since the low-text round (docs/plans/archive/low-text-round.md R3, R10) Share is also a button a view draws beside a picture
// (`share`): the same file, made the same way from the image that view shows, under the same rule; and a picture's
// opener is named `Open <name>` with the name and size as its tooltip.

import type { Artifact } from '../../../src/app-kit/activity.js';
import type { Done, FileRef } from '../../../src/app-kit/contract.js';
import { button, el, iconButton, show, sizeWords } from './dom.js';

/** The viewer's words: each button's name, which is also its tooltip, and what a failure is said after. */
const VIEWER_WORDS = {
  open: (name: string): string => `Open ${name}`,
  save: 'Save to device',
  edit: 'Edit',
  share: 'Share',
  close: 'Close',
  notSaved: 'Not saved:',
  notShared: 'Not shared:',
} as const;

export interface ViewerOptions {
  readonly doc: Document;
  /** Where the dialog is put while it is open: the page's own element, so the page's rules style it. */
  readonly root: HTMLElement;
  readonly picture: (slot: string, file: FileRef) => HTMLElement;
  /** The host's save, or null where there is none: then no Save button. */
  readonly save: ((file: FileRef) => Promise<Done<object>>) | null;
  /** Edit: the picture becomes the composer's source. */
  readonly edit: (image: Artifact) => void;
  /** False once the page is unmounted. */
  readonly live: () => boolean;
}

export interface Viewer {
  /** `content` with a button over it that opens `image`; `slot` is where on the page it is. */
  readonly pressable: (slot: string, image: Artifact, content: HTMLElement) => HTMLElement;
  /**
   * Share for `image`, to draw outside the viewer (low-text-round R3): an icon button, one an image and the same one
   * at every call, hidden until the PNG file has been made from the loaded image inside `frame` (a picture's place,
   * as `picture` gives it) and the browser says it can share that file. `say` is given a failure's words (`Not
   * shared: …`), and '' when a share begins, wherever the caller says such things.
   */
  readonly share: (image: Artifact, frame: HTMLElement, say: (words: string) => void) => HTMLButtonElement;
  /** Closes the viewer if it is open, and takes it out of the page. */
  readonly destroy: () => void;
}

/** What the browser's share needs, as this page asks it. */
type Sharing = Pick<Navigator, 'canShare' | 'share'>;

/** The picture's own name with `.png`, which is what the canvas writes. */
function pngName(name: string): string {
  const at = name.lastIndexOf('.');
  return `${at === -1 ? name : name.slice(0, at)}.png`;
}

/**
 * The shown picture as a PNG file, or null: the bundle holds no address and reads no bytes (R73), so the file is drawn
 * from the image the host showed. Null while that image has not loaded, where there is no 2D canvas, and where the
 * browser will not let a page read the picture back (an image from another origin): then there is nothing to share.
 */
async function pngOf(doc: Document, image: HTMLImageElement, name: string): Promise<File | null> {
  if (!image.complete || image.naturalWidth === 0) return null;
  const canvas = el(doc, 'canvas');
  canvas.width = image.naturalWidth;
  canvas.height = image.naturalHeight;
  const ctx = canvas.getContext('2d');
  if (ctx === null) return null;
  try {
    ctx.drawImage(image, 0, 0);
    const blob = await new Promise<Blob | null>((resolve) => {
      canvas.toBlob(resolve, 'image/png');
    });
    return blob === null ? null : new File([blob], pngName(name), { type: 'image/png' });
  } catch {
    // The browser refused to read the picture back: expected for an image of another origin, and no share is offered.
    return null;
  }
}

export function createViewer(options: ViewerOptions): Viewer {
  const { doc, root } = options;
  /** The browser's share, read when it is used: a browser without it has neither method. */
  const sharing = (): Partial<Sharing> | undefined => doc.defaultView?.navigator;
  /** The newest button made for each place and picture, so focus has somewhere to return after a redraw. */
  const openers = new Map<string, HTMLElement>();
  /** The share file made for each picture, by its sha256. */
  const files = new Map<string, File>();
  /** The Share button made for each image a view asked one for, by the image's key. */
  const shares = new Map<string, HTMLButtonElement>();
  let shown: { readonly image: Artifact; readonly opener: HTMLElement; readonly key: string } | null = null;

  const dialog = el(doc, 'dialog', 'viewer');
  const name = el(doc, 'b', 'viewer-name');
  const said = el(doc, 'p', 'viewer-said');
  said.setAttribute('role', 'status');
  const stage = el(doc, 'div', 'viewer-pic');
  const save = iconButton(doc, 'save', VIEWER_WORDS.save, () => {
    void saveIt();
  });
  const edit = iconButton(doc, 'edit', VIEWER_WORDS.edit, () => {
    const image = shown?.image;
    close();
    if (image !== undefined) options.edit(image);
  });
  const share = iconButton(doc, 'share', VIEWER_WORDS.share, () => {
    void shareIt();
  });
  const shut = iconButton(doc, 'close', VIEWER_WORDS.close, close);
  const tools = el(doc, 'div', 'viewer-tools');
  tools.setAttribute('role', 'toolbar');
  tools.setAttribute('aria-label', 'Picture');
  tools.append(save, edit, share, shut);
  const top = el(doc, 'div', 'viewer-top');
  top.append(name, tools);
  dialog.append(top, stage, said);
  show(save, options.save !== null);

  const say = (words: string): void => {
    said.textContent = words;
    show(said, words !== '');
  };

  async function saveIt(): Promise<void> {
    const image = shown?.image;
    if (image === undefined || options.save === null) return;
    save.disabled = true;
    say('');
    const done = await options.save(image.file);
    if (!options.live()) return;
    save.disabled = false;
    if (!done.ok) say(`${VIEWER_WORDS.notSaved} ${done.detail}`);
  }

  /** Whether the browser says it can share `file`: it has a share, and its canShare answers true for that file. */
  const canShare = (file: File): boolean => {
    const browser = sharing();
    return browser?.share !== undefined && browser.canShare?.({ files: [file] }) === true;
  };

  /** Hands `file` to the browser's share sheet; a failure's words go to `tell`, a closed sheet says nothing. */
  async function send(file: File, tell: (words: string) => void): Promise<void> {
    const browser = sharing();
    if (browser?.share === undefined) return;
    tell('');
    try {
      await browser.share({ files: [file], title: file.name });
    } catch (error) {
      // The person closed the share sheet: nothing failed.
      if (error instanceof Error && error.name === 'AbortError') return;
      if (options.live()) tell(`${VIEWER_WORDS.notShared} ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  async function shareIt(): Promise<void> {
    const file = shown === null ? undefined : files.get(shown.image.file.sha256);
    // Not shown, Share does nothing: no browser said it can share this file.
    if (share.hidden || file === undefined) return;
    await send(file, say);
  }

  /** The share file of `image`, made once from its loaded `picture`; null where none can be made, or the page is gone. */
  async function fileOf(image: Artifact, picture: HTMLImageElement): Promise<File | null> {
    const made = files.get(image.file.sha256) ?? (await pngOf(doc, picture, image.file.name));
    if (made === null || !options.live()) return null;
    files.set(image.file.sha256, made);
    return made;
  }

  /** Share is shown once the picture's file is made and the browser says it can share that file. */
  async function offerShare(image: Artifact, picture: HTMLImageElement): Promise<void> {
    const made = await fileOf(image, picture);
    if (made === null || shown?.image.key !== image.key) return;
    show(share, canShare(made));
  }

  /**
   * Runs `then` once `picture` has loaded: now when it holds a picture, else at its `load`. An image the host has given
   * no address yet is `complete` to a browser with nothing in it, so its size is read too.
   */
  function whenLoaded(picture: HTMLImageElement, then: () => void): void {
    if (picture.complete && picture.naturalWidth > 0) then();
    else picture.addEventListener('load', then, { once: true });
  }

  /** A view's Share for `image`: shown once the file is made from `picture` and the browser can share it. */
  function shareButton(image: Artifact, frame: HTMLElement, tell: (words: string) => void): HTMLButtonElement {
    const control = iconButton(doc, 'share', VIEWER_WORDS.share, () => {
      const file = files.get(image.file.sha256);
      // Not shown, Share does nothing: no browser said it can share this file.
      if (control.hidden || file === undefined) return;
      void send(file, tell);
    });
    show(control, false);
    // No image in the place (the page may not view files): there is nothing to share, and the button stays hidden.
    const picture = frame.getElementsByTagName('img')[0];
    if (picture !== undefined)
      whenLoaded(picture, () => {
        void fileOf(image, picture).then((made) => {
          if (made !== null) show(control, canShare(made));
        });
      });
    return control;
  }

  function open(slot: string, image: Artifact, opener: HTMLElement): void {
    if (shown !== null) return;
    shown = { image, opener, key: `${slot}\n${image.key}` };
    dialog.setAttribute('aria-label', image.file.name);
    name.textContent = image.file.name;
    say('');
    show(share, false);
    const frame = options.picture('viewer', image.file);
    stage.replaceChildren(frame);
    root.append(dialog);
    dialog.showModal();
    (options.save === null ? edit : save).focus();
    const picture = frame.getElementsByTagName('img')[0];
    if (picture === undefined) return;
    whenLoaded(picture, () => {
      void offerShare(image, picture);
    });
  }

  function close(): void {
    if (shown === null) return;
    const { opener, key } = shown;
    shown = null;
    dialog.close();
    dialog.remove();
    // The button pressed, or the one a redraw has since put in its place.
    (opener.isConnected ? opener : openers.get(key))?.focus();
  }

  // Escape is the dialog's own `cancel`; the key is read too, so a browser that sends none still closes it.
  dialog.addEventListener('cancel', close);
  dialog.addEventListener('keydown', (event: KeyboardEvent) => {
    if (event.key === 'Escape') close();
  });
  // A press on the dark around the picture closes it, as it does a lightbox.
  stage.addEventListener('click', (event: MouseEvent) => {
    if (event.target === stage) close();
  });

  return {
    pressable(slot: string, image: Artifact, content: HTMLElement): HTMLElement {
      const wrap = el(doc, 'div', 'pic-open');
      const opener = button(doc, 'pic-zoom', '', () => {
        open(slot, image, opener);
      });
      opener.setAttribute('aria-label', VIEWER_WORDS.open(image.file.name));
      // The tooltip is the picture's name and size, which no caption under it says any more (low-text-round R10).
      opener.setAttribute('title', `${image.file.name}, ${sizeWords(image.file.size)}`);
      openers.set(`${slot}\n${image.key}`, opener);
      wrap.append(content, opener);
      return wrap;
    },
    share(image: Artifact, frame: HTMLElement, tell: (words: string) => void): HTMLButtonElement {
      const kept = shares.get(image.key) ?? shareButton(image, frame, tell);
      shares.set(image.key, kept);
      return kept;
    },
    destroy(): void {
      close();
      openers.clear();
      shares.clear();
    },
  };
}
