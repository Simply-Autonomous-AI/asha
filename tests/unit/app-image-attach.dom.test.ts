// The composer's upload on a scripted host (docs/plans/applications.md, Version 1, "Uploads from the website", R79 and
// R83's last clause; A57): the page mounted on the apps' fake DOM, its host's `attach` held open by the test so the
// progress, the result and a cancel arrive when the test says, and every call recorded with its arguments.

import { afterEach, describe, expect, it, vi } from 'vitest';

import type { ApplicationHost, Attached, Done } from '../../src/app-kit/contract.js';
import { CAPABILITIES } from '../../src/app-kit/contract.js';
import { mount } from '../../modules/app_image_generation/src/app.js';
import { ATTACH_WORDS, isImageHead } from '../../modules/app_image_generation/src/attach.js';
import { recordingContext } from '../helpers/fake-canvas.js';
import { FakeEvent } from '../helpers/fake-dom.js';
import { AppWindow, asHtml, type AppElement } from '../fixtures/apps/app-dom.js';
import { RUN_UP, USER } from '../fixtures/apps/generation.js';

const PNG_HEAD = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const JPEG_HEAD = [0xff, 0xd8, 0xff, 0xe0];
const WEBP_HEAD = [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x57, 0x45, 0x42, 0x50];
const GIF_HEAD = [0x47, 0x49, 0x46, 0x38, 0x39, 0x61];

/** A file of `size` bytes opening with `head`. */
function fileOf(name: string, size: number, head: readonly number[] = PNG_HEAD): File {
  const bytes = new Uint8Array(size);
  bytes.set(head.slice(0, size));
  return new File([bytes], name, { type: 'image/png' });
}

/** One call of `attach`, held open until the test settles it. */
interface Held {
  readonly file: Blob;
  readonly name: string;
  readonly progress: ((sent: number, total: number) => void) | undefined;
  readonly signal: AbortSignal | undefined;
  readonly settle: (done: Done<{ readonly attached: Attached }>) => void;
}

interface Page {
  readonly win: AppWindow;
  readonly root: AppElement;
  readonly held: Held[];
  readonly says: (readonly unknown[])[];
  readonly unmount: () => void;
}

/** Lets the page's promises run, the Blob reads among them. */
const ROUNDS = 5;
const flush = async (): Promise<void> => {
  await Array.from({ length: ROUNDS }).reduce<Promise<void>>(
    (before) => before.then(() => new Promise<void>((resolve) => setImmediate(resolve))),
    Promise.resolve(),
  );
};

async function open(
  options: { readonly maxBytes?: number; readonly attach?: boolean; readonly prepare?: (win: AppWindow) => void } = {},
): Promise<Page> {
  const win = new AppWindow();
  options.prepare?.(win);
  const root = win.document.createElement('div');
  win.document.body.append(root);
  const held: Held[] = [];
  const says: (readonly unknown[])[] = [];
  const host: ApplicationHost = {
    contract: { major: 1, minor: 0 },
    capabilities: options.attach === false ? CAPABILITIES.filter((c) => c !== 'files.attach') : CAPABILITIES,
    place: 'website',
    user: USER,
    attachMaxBytes: options.maxBytes ?? 25_000_000,
    run: () => Promise.resolve({ ok: true, run: RUN_UP }),
    launch: () => Promise.resolve({ ok: true, run: RUN_UP }),
    agree: () => Promise.resolve({ ok: true }),
    watch: () => () => undefined,
    say: (text, attached) => {
      says.push(attached === undefined ? [text] : [text, attached]);
      return Promise.resolve({ ok: true });
    },
    stop: () => Promise.resolve({ ok: true }),
    attach: (file, name, progress, signal) =>
      new Promise((resolve) => {
        held.push({ file, name, progress, signal, settle: resolve });
      }),
    show: () => Promise.resolve('shown'),
  };
  const unmount = mount(asHtml(root), host);
  await flush();
  return { win, root, held, says, unmount };
}

const one = (root: AppElement, name: string): AppElement => {
  const found = root.byClass(name)[0];
  if (found === undefined) throw new Error(`no .${name}`);
  return found;
};
const buttonNamed = (root: AppElement, text: string): AppElement => {
  const found = root.byTag('button').find((b) => b.textContent === text);
  if (found === undefined) throw new Error(`no button "${text}"`);
  return found;
};
const live = (root: AppElement): string => one(root, 'attach-live').textContent;
const start = (root: AppElement): AppElement => buttonNamed(root, 'Generate');

async function pick(page: Page, files: readonly File[]): Promise<void> {
  const input = one(page.root, 'attach-input');
  input.files = files;
  input.dispatch(new FakeEvent('change'));
  await flush();
}

async function drop(page: Page, files: readonly File[]): Promise<void> {
  one(page.root, 'cmp-box').dispatch(Object.assign(new FakeEvent('drop'), { dataTransfer: { files } }));
  await flush();
}

const pages: Page[] = [];
async function page(options: Parameters<typeof open>[0] = {}): Promise<Page> {
  const opened = await open(options);
  pages.push(opened);
  return opened;
}
afterEach(() => {
  pages.splice(0).forEach((p) => {
    p.unmount();
  });
  vi.restoreAllMocks();
});

describe('the composer’s upload (A57)', () => {
  it('a picked 2,000,000-byte PNG calls attach once at the pick, with its name, progress and signal', async () => {
    const p = await page();
    const file = fileOf('mug.png', 2_000_000);
    await pick(p, [file]);
    expect(p.held.map((h) => [h.file, h.name, typeof h.progress, h.signal?.aborted])).toEqual([
      [file, 'mug.png', 'function', false],
    ]);
    expect(p.says).toEqual([]);
    expect(one(p.root, 'attach-input').value).toBe('');
    const card = one(p.root, 'attach-card');
    expect([card.hidden, one(card, 'attach-name').textContent, one(card, 'attach-name').getAttribute('title')]).toEqual(
      [false, 'mug.png', 'mug.png'],
    );
    expect(card.byTag('small')[0]?.textContent).toBe('1.9 MB');
  });

  it('with progress(500000, 2000000) the bar reads 25 and the live region says "Uploading, 25 percent"', async () => {
    const p = await page();
    await pick(p, [fileOf('mug.png', 2_000_000)]);
    p.held[0]?.progress?.(500_000, 2_000_000);
    const bar = one(p.root, 'attach-bar');
    expect([
      bar.getAttribute('role'),
      bar.getAttribute('aria-valuemin'),
      bar.getAttribute('aria-valuemax'),
      bar.getAttribute('aria-valuenow'),
      bar.getAttribute('aria-label'),
    ]).toEqual(['progressbar', '0', '100', '25', 'Uploading mug.png']);
    expect(one(p.root, 'attach-fill').style.getPropertyValue('--p')).toBe('25%');
    expect(live(p.root)).toBe('Uploading, 25 percent');
  });

  it('speaks at each quarter only', async () => {
    const p = await page();
    await pick(p, [fileOf('mug.png', 1000)]);
    const heard = [100, 300, 490, 510, 740, 760, 990, 1000].map((sent) => {
      p.held[0]?.progress?.(sent, 1000);
      return live(p.root);
    });
    expect(heard).toEqual([
      '',
      'Uploading, 25 percent',
      'Uploading, 25 percent',
      'Uploading, 50 percent',
      'Uploading, 50 percent',
      'Uploading, 75 percent',
      'Uploading, 75 percent',
      'Uploading, 100 percent',
    ]);
  });

  it('Start is disabled until attach resolves, then say carries the attached upload', async () => {
    const p = await page();
    await pick(p, [fileOf('mug.png', 2_000_000)]);
    expect(start(p.root).disabled).toBe(true);
    p.held[0]?.settle({ ok: true, attached: { upload: 'up-7', name: 'mug.png' } });
    await flush();
    expect([start(p.root).disabled, live(p.root)]).toEqual([false, 'Image attached: mug.png']);
    expect(p.root.byClass('attach-bar')).toEqual([]);
    expect(buttonNamed(p.root, '×').getAttribute('aria-label')).toBe('Remove mug.png');
    const prompt = p.root.byTag('textarea')[0];
    if (prompt === undefined) throw new Error('no prompt');
    prompt.value = 'make it red';
    start(p.root).click();
    await flush();
    expect(p.says).toEqual([['make it red', { upload: 'up-7', name: 'mug.png' }]]);
  });

  it('Cancel aborts the signal and removes the card', async () => {
    const p = await page();
    await pick(p, [fileOf('mug.png', 2_000_000)]);
    buttonNamed(p.root, 'Cancel').click();
    expect(p.held[0]?.signal?.aborted).toBe(true);
    expect([one(p.root, 'attach-card').hidden, one(p.root, 'attach-card').childNodes.length]).toEqual([true, 0]);
    expect(live(p.root)).toBe('Image removed');
    expect(p.win.document.activeElement).toBe(one(p.root, 'attach-btn'));
    p.held[0]?.settle({ ok: true, attached: { upload: 'late', name: 'mug.png' } });
    await flush();
    expect(one(p.root, 'attach-card').hidden).toBe(true);
  });

  it('a refusal shows its reason with Try again, which calls attach again, and Remove', async () => {
    const p = await page();
    const file = fileOf('mug.png', 2_000_000);
    await pick(p, [file]);
    p.held[0]?.settle({ ok: false, reason: 'refused', detail: 'the server is busy' });
    await flush();
    const card = one(p.root, 'attach-card');
    expect([card.classList.contains('failed'), one(card, 'attach-error').textContent, live(p.root)]).toEqual([
      true,
      'Upload failed: the server is busy',
      'Upload failed: the server is busy',
    ]);
    buttonNamed(p.root, 'Try again').click();
    await flush();
    expect(p.held.map((h) => [h.file, h.name])).toEqual([
      [file, 'mug.png'],
      [file, 'mug.png'],
    ]);
    p.held[1]?.settle({ ok: false, reason: 'timeout', detail: 'no answer in 30 seconds' });
    await flush();
    buttonNamed(p.root, 'Remove').click();
    expect([card.hidden, live(p.root)]).toEqual([true, 'Image removed']);
  });

  it('refuses a file opening GIF8 before a byte is sent', async () => {
    const p = await page();
    await pick(p, [fileOf('cat.png', 2000, GIF_HEAD)]);
    expect([p.held.length, live(p.root)]).toEqual([0, 'Only PNG, JPEG or WebP images can be attached.']);
  });

  it('takes an image of any size, here and on the website, whatever attachMaxBytes a host states (2026-12-07): a 200,000,001-byte photo goes up', async () => {
    const local = await page();
    await pick(local, [fileOf('phone.png', 200_000_001)]);
    expect([local.held.map((h) => [h.name, h.file.size]), live(local.root)]).toEqual([
      [['phone.png', 200_000_001]],
      '',
    ]);
    // An older host's own figure is never a refusal here: the host's upload says its own words if it refuses.
    const web = await page({ maxBytes: 8_388_608 });
    await pick(web, [fileOf('phone.png', 8_388_609)]);
    expect(web.held.map((h) => [h.name, h.file.size])).toEqual([['phone.png', 8_388_609]]);
    expect(Object.keys(ATTACH_WORDS)).not.toContain('large');
  });

  it('refuses an empty file with "That file is empty."', async () => {
    const p = await page();
    await pick(p, [fileOf('none.png', 0)]);
    expect([p.held.length, live(p.root)]).toEqual([0, 'That file is empty.']);
  });

  it('a drop of two files attaches the first image and says the rest were ignored', async () => {
    const p = await page();
    await drop(p, [fileOf('a.png', 100), fileOf('b.png', 100)]);
    expect([p.held.map((h) => h.name), live(p.root)]).toEqual([
      ['a.png'],
      'Only a.png was taken; the other files were ignored.',
    ]);
    const q = await page();
    await drop(q, [fileOf('a.gif', 100, GIF_HEAD), fileOf('b.jpg', 100, JPEG_HEAD)]);
    expect(q.held.map((h) => h.name)).toEqual(['b.jpg']);
  });

  it('marks the box while an image is dragged over it', async () => {
    const p = await page();
    const box = one(p.root, 'cmp-box');
    box.dispatch(new FakeEvent('dragover'));
    expect([box.classList.contains('drag'), one(p.root, 'cmp-drop-hint').hidden]).toEqual([true, false]);
    expect(one(p.root, 'cmp-drop-hint').textContent).toBe('Drop the image to attach');
    box.dispatch(new FakeEvent('dragleave'));
    expect([box.classList.contains('drag'), one(p.root, 'cmp-drop-hint').hidden]).toEqual([false, true]);
  });

  it('refuses a pick during an upload with its sentence; a pick once attached replaces it', async () => {
    const p = await page();
    await pick(p, [fileOf('a.png', 100)]);
    await pick(p, [fileOf('b.png', 100)]);
    expect([p.held.map((h) => h.name), live(p.root)]).toEqual([
      ['a.png'],
      'One image at a time. Wait for this one or cancel it.',
    ]);
    p.held[0]?.settle({ ok: true, attached: { upload: 'up-1', name: 'a.png' } });
    await flush();
    await pick(p, [fileOf('c.png', 100)]);
    expect([p.held.map((h) => h.name), one(p.root, 'attach-name').textContent]).toEqual([['a.png', 'c.png'], 'c.png']);
  });

  it('draws the person’s own file on a 64 px canvas, cover-fit from a 200 by 100 bitmap, at twice the pixels, then closes it', async () => {
    const { ctx, calls } = recordingContext();
    const closed: string[] = [];
    const bitmap = { width: 200, height: 100, close: () => closed.push('closed') };
    const made: Blob[] = [];
    const p = await page({
      prepare: (win) => {
        win.devicePixelRatio = 3;
        win.document.canvasContext = () => ctx;
        Object.assign(win, {
          createImageBitmap: (file: Blob) => {
            made.push(file);
            return Promise.resolve(bitmap);
          },
        });
      },
    });
    const file = fileOf('mug.png', 100);
    await pick(p, [file]);
    const thumb = one(p.root, 'thumb');
    expect([thumb.tagName, thumb.getAttribute('role'), thumb.getAttribute('aria-label')]).toEqual([
      'CANVAS',
      'img',
      'Preview of mug.png',
    ]);
    expect(made).toEqual([file]);
    expect(calls.filter((c) => c[0] === 'drawImage')).toEqual([['drawImage', bitmap, 50, 0, 100, 100, 0, 0, 128, 128]]);
    expect([(thumb as unknown as { width: number }).width, (thumb as unknown as { height: number }).height]).toEqual([
      128, 128,
    ]);
    expect(closed).toEqual(['closed']);
    expect(p.root.descendants().filter((d) => d.tagName === 'IMG')).toEqual([]);
  });

  it('shows a tile with the extension when createImageBitmap rejects, and when it is missing', async () => {
    const { ctx } = recordingContext();
    const rejected = await page({
      prepare: (win) => {
        win.document.canvasContext = () => ctx;
        Object.assign(win, { createImageBitmap: () => Promise.reject(new Error('cannot decode')) });
      },
    });
    await pick(rejected, [fileOf('mug.webp', 100, WEBP_HEAD)]);
    const tile = one(rejected.root, 'thumb');
    expect([tile.tagName, tile.classList.contains('tile'), tile.textContent, tile.getAttribute('aria-label')]).toEqual([
      'SPAN',
      true,
      'WEBP',
      'Preview of mug.webp',
    ]);
    const missing = await page();
    await pick(missing, [fileOf('mug.jpg', 100, JPEG_HEAD)]);
    expect([one(missing.root, 'thumb').tagName, one(missing.root, 'thumb').textContent]).toEqual(['SPAN', 'JPG']);
    expect(live(missing.root)).toBe('');
  });

  it('a quick edit pressed sends its whole prompt with the attached upload, as the typed edit does (image-generation R44 (b))', async () => {
    const p = await page();
    await pick(p, [fileOf('mug.png', 2_000_000)]);
    const pill = (): AppElement => {
      const found = p.root.byClass('edit-pill').find((b) => b.textContent === 'Watercolor');
      if (found === undefined) throw new Error('no pill');
      return found;
    };
    // The upload is the chosen image, shown above the field; a pill waits for it as the button does.
    const shown = (p.root.byClass('cmp')[0]?.children ?? []).filter((c) => !c.hidden).map((c) => c.className);
    expect(shown.slice(0, 6)).toEqual(['cmp-top', 'plan', 'attach-card', 'cmp-words', 'cmp-box', 'cmp-pills']);
    expect(pill().disabled).toBe(true);
    p.held[0]?.settle({ ok: true, attached: { upload: 'up-7', name: 'mug.png' } });
    await flush();
    expect([pill().disabled, buttonNamed(p.root, 'Generate').disabled]).toEqual([false, false]);
    pill().click();
    await flush();
    expect(p.says).toEqual([
      [
        'Transform this image into a highly detailed watercolor painting with soft flowing brushstrokes, delicate washes of colour, subtle blending of pigments, visible paper texture and gentle gradients. Keep the subject and the composition as they are.',
        { upload: 'up-7', name: 'mug.png' },
      ],
    ]);
  });

  it('without files.attach takes no file at all', async () => {
    const p = await page({ attach: false });
    await drop(p, [fileOf('a.png', 100)]);
    expect([p.held.length, one(p.root, 'attach-btn').disabled]).toEqual([0, true]);
  });

  it('reads the kind from the first bytes: PNG, JPEG and WebP, nothing else', () => {
    expect(
      [PNG_HEAD, JPEG_HEAD, WEBP_HEAD, GIF_HEAD, [0x52, 0x49, 0x46, 0x46, 0, 0, 0, 0, 0x41, 0x56, 0x49, 0x20]].map(
        (h) => isImageHead(new Uint8Array(h)),
      ),
    ).toEqual([true, true, true, false, false]);
  });
});
