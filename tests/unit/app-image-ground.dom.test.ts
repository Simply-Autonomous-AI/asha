// The low-text round's ground (docs/plans/archive/low-text-round.md, package P0): the shared parts the Running, Results and
// New views draw with. The time pill and the sender's button with its words behind a press (R2 (a), R6; A6's sender
// half), Download as an icon and a file as a chip (R3, R7), Share as a button outside the viewer (R3), the picture
// opener's tooltip (R10) and the bar's name on the website (R13; A8's half). On the apps' fake DOM
// (tests/fixtures/apps/app-dom.ts): no jsdom.

import { describe, expect, it, vi } from 'vitest';

import type { Artifact } from '../../src/app-kit/activity.js';
import type { ApplicationHost, Capability, Done, FileRef, RunEvent } from '../../src/app-kit/contract.js';
import { CAPABILITIES } from '../../src/app-kit/contract.js';
import { mountImageGeneration } from '../../modules/app_image_generation/src/app.js';
import {
  fileChip,
  saidLine,
  saveIcon,
  sentMark,
  whenPill,
  type SentMark,
} from '../../modules/app_image_generation/src/dom.js';
import { DOWNLOAD, pageMarks, readerOffset, type Marks } from '../../modules/app_image_generation/src/marks.js';
import { createViewer, type Viewer } from '../../modules/app_image_generation/src/viewer.js';
import { recordingContext } from '../helpers/fake-canvas.js';
import { FakeEvent } from '../helpers/fake-dom.js';
import { AppElement, AppWindow, asFake, asHtml } from '../fixtures/apps/app-dom.js';
import { GENERATION, RUN_UP, USER, asHistory } from '../fixtures/apps/generation.js';

/**
 * The page as the hosts mount it but for its start on opening (R285), which these cases of its other behaviours leave out:
 * each begins from a team that is down and nothing under way. The start on opening has its own cases (app-image-page).
 */
const mount = mountImageGeneration({ startOnOpening: false });

/** A sha256 in hex is this long; the fixtures' are one letter repeated. */
const SHA_LENGTH = 64;
const sha = (letter: string): string => letter.repeat(SHA_LENGTH);
/** Sizes that read "5 KB" and "2 KB". */
const PNG_BYTES = 5120;
const JSON_BYTES = 2204;
const PNG: FileRef = { name: 'b1.png', size: PNG_BYTES, sha256: sha('a'), id: 'f-1' };
const JSON_FILE: FileRef = { name: 'b1.json', size: JSON_BYTES, sha256: sha('b'), id: 'f-2' };
/** A loaded picture's size, which the fake canvas writes into the file it makes ("1024x768"); and a small one's. */
const LOADED = { complete: true, naturalWidth: 1024, naturalHeight: 768 } as const;
const SMALL = { complete: true, naturalWidth: 8, naturalHeight: 8 } as const;
/** The artifact's place in the page's count of events. */
const SEQ = 8;
const IMAGE: Artifact = {
  key: 'm-8/b1.png',
  file: PNG,
  kind: 'image',
  by: 'director',
  conversation: 'm-1',
  at: '2026-12-03T21:00:00.000Z',
  final: true,
  seq: SEQ,
};

/** Lets every settled promise run its continuation. */
const TURNS = 10;
const settle = async (): Promise<void> => {
  await Array.from({ length: TURNS }).reduce<Promise<void>>(
    (before) => before.then(() => undefined),
    Promise.resolve(),
  );
};

const docOf = (win: AppWindow): Document => win.document.asDocument();
const attrs = (node: Element, names: readonly string[]): readonly (string | null)[] =>
  names.map((name) => node.getAttribute(name));
/** An element's children as tag, class and text. */
const parts = (node: Element): readonly (readonly [string, string, string])[] =>
  asFake(node).children.map((child) => [child.tagName, child.className, child.textContent]);
const key = (name: string): FakeEvent => new FakeEvent('keydown', { key: name });

describe('the time pill (low-text-round R2 (a))', () => {
  it('reads the time of day, holds the request’s time, and is named by the whole sender line', () => {
    const name = 'Sent by you, from this page · Dec 3, 3:00 PM';
    const pill = whenPill(docOf(new AppWindow()), '2026-12-03T21:00:00.000Z', '3:00 PM', name);
    expect([pill.tagName, pill.className, pill.textContent]).toEqual(['TIME', 'pill req-when', '3:00 PM']);
    expect(attrs(pill, ['datetime', 'role', 'aria-label', 'title'])).toEqual([
      '2026-12-03T21:00:00.000Z',
      'img',
      name,
      name,
    ]);
  });
});

describe('who sent it: an initial and an icon (low-text-round R6)', () => {
  const made = (who: Parameters<typeof sentMark>[1], initial: string, words: string): SentMark =>
    sentMark(docOf(new AppWindow()), who, initial, words);

  it('draws the four cases: the letter and a screen, the letter and a clock, a guest mark, another’s letter', () => {
    const cases = [
      made('here', 'S', 'Sent by you, from this page'),
      made('elsewhere', 'S', 'Sent as you, from another page or an earlier visit'),
      made('invited', '', 'Sent by an invited person'),
      made('other', 'U', 'Sent by user user-2'),
    ];
    expect(cases.map(({ button }) => [button.tagName, button.className, button.getAttribute('type')])).toEqual(
      Array.from({ length: cases.length }, () => ['BUTTON', 'sent', 'button']),
    );
    expect(cases.map(({ button }) => parts(button))).toEqual([
      [
        ['SPAN', 'av', 'S'],
        ['I', 'ico ico-screen', ''],
      ],
      [
        ['SPAN', 'av', 'S'],
        ['I', 'ico ico-clock', ''],
      ],
      [['SPAN', 'av guest', '']],
      [['SPAN', 'av', 'U']],
    ]);
    // Nothing inside is read out: the button's name is the sentence, in all four cases, and its tooltip the same.
    expect(
      cases.map(({ button }) => asFake(button).children.map((child) => child.getAttribute('aria-hidden'))),
    ).toEqual([['true', 'true'], ['true', 'true'], ['true'], ['true']]);
    expect(cases.map(({ button }) => attrs(button, ['aria-label', 'title', 'aria-expanded']))).toEqual([
      ['Sent by you, from this page', 'Sent by you, from this page', 'false'],
      [
        'Sent as you, from another page or an earlier visit',
        'Sent as you, from another page or an earlier visit',
        'false',
      ],
      ['Sent by an invited person', 'Sent by an invited person', 'false'],
      ['Sent by user user-2', 'Sent by user user-2', 'false'],
    ]);
  });

  it('pressed, shows the same words beside it; pressed again, or on Escape, hides them', () => {
    const { button, said } = made('elsewhere', 'S', 'Sent as you, from another page or an earlier visit');
    const state = (): readonly unknown[] => [said.hidden, said.textContent, button.getAttribute('aria-expanded')];
    expect([said.tagName, said.className, said.getAttribute('role')]).toEqual(['SPAN', 'pop sent-said', 'status']);
    expect(state()).toEqual([true, '', 'false']);
    button.click();
    expect(state()).toEqual([false, 'Sent as you, from another page or an earlier visit', 'true']);
    button.click();
    expect(state()).toEqual([true, '', 'false']);
    button.click();
    // Another key leaves them; Escape hides them, and Escape with nothing shown does nothing.
    asFake(button).dispatch(key('a'));
    expect(state()).toEqual([false, 'Sent as you, from another page or an earlier visit', 'true']);
    asFake(button).dispatch(key('Escape'));
    expect(state()).toEqual([true, '', 'false']);
    asFake(button).dispatch(key('Escape'));
    expect(state()).toEqual([true, '', 'false']);
  });
});

/** A host's save a test answers: every file asked for, and each answer given when the test says. */
function scriptedSave(): {
  readonly save: (file: FileRef) => Promise<Done<object>>;
  readonly asked: FileRef[];
  readonly answer: (done: Done<object>) => Promise<void>;
} {
  const asked: FileRef[] = [];
  const waiting: ((done: Done<object>) => void)[] = [];
  return {
    asked,
    save: (file) => {
      asked.push(file);
      return new Promise<Done<object>>((resolve) => {
        waiting.push(resolve);
      });
    },
    answer: async (done) => {
      waiting.shift()?.(done);
      await settle();
    },
  };
}

const REFUSED: Done<object> = { ok: false, reason: 'refused', detail: 'the disk is full' };

describe('Download as an icon (low-text-round R3)', () => {
  it('is an icon button named Download that saves the file, off while it saves', async () => {
    const doc = docOf(new AppWindow());
    const said = saidLine(doc);
    const host = scriptedSave();
    const control = saveIcon(doc, PNG, { save: host.save, live: () => true, said });
    expect([control.tagName, control.className, control.textContent]).toEqual(['BUTTON', 'icon-btn', '']);
    expect(attrs(control, ['type', 'aria-label', 'title'])).toEqual(['button', 'Download', 'Download']);
    expect(parts(control)).toEqual([['I', 'ico ico-save', '']]);
    expect([said.tagName, said.className, said.getAttribute('role'), said.hidden]).toEqual([
      'P',
      'notice dl-said',
      'status',
      true,
    ]);
    control.click();
    expect([host.asked, control.disabled]).toEqual([[PNG], true]);
    await host.answer({ ok: true });
    expect([control.disabled, said.hidden, said.textContent]).toEqual([false, true, '']);
  });

  it('says a failed save on its line, and takes the words away at the next press', async () => {
    const doc = docOf(new AppWindow());
    const said = saidLine(doc);
    const host = scriptedSave();
    const control = saveIcon(doc, PNG, { save: host.save, live: () => true, said });
    control.click();
    await host.answer(REFUSED);
    expect([control.disabled, said.hidden, said.textContent]).toEqual([false, false, 'Not saved: the disk is full']);
    control.click();
    expect([said.hidden, said.textContent]).toEqual([true, '']);
    await host.answer({ ok: true });
    expect([control.disabled, said.hidden]).toEqual([false, true]);
  });

  it('touches nothing once the page is unmounted', async () => {
    const doc = docOf(new AppWindow());
    const said = saidLine(doc);
    const host = scriptedSave();
    let alive = true;
    const control = saveIcon(doc, PNG, { save: host.save, live: () => alive, said });
    control.click();
    alive = false;
    await host.answer(REFUSED);
    expect([control.disabled, said.hidden, said.textContent]).toEqual([true, true, '']);
  });
});

describe('a file as a chip (low-text-round R7)', () => {
  it('reads an image’s name with its icon and a record as "recipe", each named by what it shows first (WCAG 2.5.3)', () => {
    const doc = docOf(new AppWindow());
    const host = scriptedSave();
    const chips = [PNG, JSON_FILE, { ...JSON_FILE, name: 'B2.JSON' }].map((file) =>
      fileChip(doc, file, { save: host.save, live: () => true, said: saidLine(doc) }),
    );
    expect(chips.map((chip) => [chip.tagName, chip.className, chip.getAttribute('type'), chip.textContent])).toEqual([
      ['BUTTON', 'chip file', 'button', 'b1.png'],
      ['BUTTON', 'chip file', 'button', 'recipe'],
      ['BUTTON', 'chip file', 'button', 'recipe'],
    ]);
    expect(chips.map((chip) => parts(chip))).toEqual([
      [['I', 'ico ico-image', '']],
      [['I', 'ico ico-json', '']],
      [['I', 'ico ico-json', '']],
    ]);
    expect(chips.map((chip) => asFake(chip).children[0]?.getAttribute('aria-hidden'))).toEqual([
      'true',
      'true',
      'true',
    ]);
    expect(chips.map((chip) => attrs(chip, ['aria-label', 'title', 'role']))).toEqual([
      ['b1.png, 5 KB, download', 'b1.png, 5 KB, download', null],
      ['recipe, b1.json, 2 KB, download', 'recipe, b1.json, 2 KB, download', null],
      ['recipe, B2.JSON, 2 KB, download', 'recipe, B2.JSON, 2 KB, download', null],
    ]);
  });

  it('told apart, a record reads its file’s stem after "recipe" and is named by what it shows first; a picture is as it was', () => {
    const doc = docOf(new AppWindow());
    const host = scriptedSave();
    const files = [PNG, JSON_FILE, { ...JSON_FILE, name: 'B2.JSON' }, { ...JSON_FILE, name: 'a.b.json' }];
    const chips = files.map((file) =>
      fileChip(doc, file, { save: host.save, live: () => true, said: saidLine(doc) }, true),
    );
    expect(chips.map((chip) => [chip.className, chip.textContent, ...attrs(chip, ['aria-label', 'title'])])).toEqual([
      ['chip file', 'b1.png', 'b1.png, 5 KB, download', 'b1.png, 5 KB, download'],
      ['chip file', 'recipe b1', 'recipe b1, b1.json, 2 KB, download', 'recipe b1, b1.json, 2 KB, download'],
      ['chip file', 'recipe B2', 'recipe B2, B2.JSON, 2 KB, download', 'recipe B2, B2.JSON, 2 KB, download'],
      ['chip file', 'recipe a.b', 'recipe a.b, a.b.json, 2 KB, download', 'recipe a.b, a.b.json, 2 KB, download'],
    ]);
    expect(chips.map((chip) => parts(chip))).toEqual([
      [['I', 'ico ico-image', '']],
      [['I', 'ico ico-json', '']],
      [['I', 'ico ico-json', '']],
      [['I', 'ico ico-json', '']],
    ]);
    // With no save it is a named picture, the same words without the download.
    const still = fileChip(doc, JSON_FILE, { save: null, live: () => true, said: saidLine(doc) }, true);
    expect([still.tagName, still.textContent, ...attrs(still, ['aria-label', 'title', 'role'])]).toEqual([
      'SPAN',
      'recipe b1',
      'recipe b1, b1.json, 2 KB',
      'recipe b1, b1.json, 2 KB',
      'img',
    ]);
  });

  it('pressed, saves its own file and turns green once saved; a failed save is said and leaves it as it was', async () => {
    const doc = docOf(new AppWindow());
    const said = saidLine(doc);
    const host = scriptedSave();
    const [png, json] = [PNG, JSON_FILE].map((file) =>
      fileChip(doc, file, { save: host.save, live: () => true, said }),
    );
    if (png === undefined || json === undefined) throw new Error('two chips were made');
    json.click();
    expect([host.asked, asFake(json).disabled, json.className]).toEqual([[JSON_FILE], true, 'chip file']);
    await host.answer({ ok: true });
    expect([asFake(json).disabled, json.className, said.hidden]).toEqual([false, 'chip file got', true]);
    png.click();
    await host.answer(REFUSED);
    expect([host.asked, png.className, said.hidden, said.textContent]).toEqual([
      [JSON_FILE, PNG],
      'chip file',
      false,
      'Not saved: the disk is full',
    ]);
    // Saved after all: green, the words gone; and the other chip is still green.
    png.click();
    await host.answer({ ok: true });
    expect([png.className, json.className, said.hidden, said.textContent]).toEqual([
      'chip file got',
      'chip file got',
      true,
      '',
    ]);
  });

  it('is a named picture, not a button, where the host has no save', () => {
    const doc = docOf(new AppWindow());
    const chip = fileChip(doc, JSON_FILE, { save: null, live: () => true, said: saidLine(doc) });
    expect([chip.tagName, chip.className, chip.textContent]).toEqual(['SPAN', 'chip file', 'recipe']);
    expect(attrs(chip, ['aria-label', 'title', 'role', 'type'])).toEqual([
      'recipe, b1.json, 2 KB',
      'recipe, b1.json, 2 KB',
      'img',
      null,
    ]);
    expect(parts(chip)).toEqual([['I', 'ico ico-json', '']]);
    // An image's: its name first, as it shows, and nothing said of a download it cannot do.
    const image = fileChip(doc, PNG, { save: null, live: () => true, said: saidLine(doc) });
    expect([image.tagName, image.textContent, image.getAttribute('aria-label')]).toEqual([
      'SPAN',
      'b1.png',
      'b1.png, 5 KB',
    ]);
  });
});

describe('a save the host rejects (short review L6)', () => {
  it('gives the control back and says why, as the icon, the chip and the text button', async () => {
    const doc = docOf(new AppWindow());
    const said = saidLine(doc);
    const save = (): Promise<Done<object>> => Promise.reject(new Error('the bridge went away'));
    const icon = saveIcon(doc, PNG, { save, live: () => true, said });
    icon.click();
    await settle();
    expect([icon.disabled, said.hidden, said.textContent]).toEqual([false, false, 'Not saved: the bridge went away']);
    const chip = fileChip(doc, JSON_FILE, { save, live: () => true, said });
    chip.click();
    await settle();
    expect([asFake(chip).disabled, chip.className, said.textContent]).toEqual([
      false,
      'chip file',
      'Not saved: the bridge went away',
    ]);
    const { marks } = marksOf({ save });
    const [text, line] = marks.download(PNG);
    if (text === undefined || line === undefined) throw new Error('a button and its line were made');
    text.click();
    await settle();
    expect([asFake(text).disabled, text.textContent, line.textContent]).toEqual([
      false,
      DOWNLOAD.label,
      'Not saved: the bridge went away',
    ]);
  });
});

/** A share a test watches: every call with its image, place and the words it is told to say. */
interface ShareCall {
  readonly image: Artifact;
  readonly frame: HTMLElement;
  readonly tell: (words: string) => void;
}

/**
 * The page's marks (marks.ts) on a fresh document, for USER: `sentHere` holds `m-1`, the reader is six hours west of
 * UTC (offset -360) unless `over` says otherwise, the host saves through `over.save` and states every capability.
 */
function marksOf(
  over: {
    readonly save?: NonNullable<ApplicationHost['save']>;
    readonly can?: (capability: Capability) => boolean;
    /** The reader's offset; null for none handed, so the marks read the browser's. */
    readonly offsetAt?: ((at: string) => number) | null;
  } = {},
): {
  readonly doc: Document;
  readonly marks: Marks;
  readonly shares: ShareCall[];
  readonly shareButton: HTMLButtonElement;
} {
  const doc = docOf(new AppWindow());
  const shares: ShareCall[] = [];
  const shareButton = doc.createElement('button');
  const offsetAt = over.offsetAt === undefined ? (): number => WEST_SIX_HOURS : over.offsetAt;
  const marks = pageMarks({
    doc,
    host: { user: USER, ...(over.save === undefined ? {} : { save: over.save }) },
    can: over.can ?? ((): boolean => true),
    live: () => true,
    sentHere: new Set(['m-1']),
    share: (image, frame, tell) => {
      shares.push({ image, frame, tell });
      return shareButton;
    },
    ...(offsetAt === null ? {} : { offsetAt }),
  });
  return { doc, marks, shares, shareButton };
}

/** A reader six hours west of UTC, as an offset east of it. */
const WEST_SIX_HOURS = -360;
const AT = '2026-12-03T21:00:00.000Z';

describe('the page’s marks (marks.ts; short review M2)', () => {
  it('keeps one said line a file, by its sha256 and name, hidden until there is something to say', () => {
    const { marks } = marksOf();
    const line = marks.said(PNG);
    expect([line.tagName, line.className, line.getAttribute('role'), line.hidden]).toEqual([
      'P',
      'notice dl-said',
      'status',
      true,
    ]);
    expect([marks.said(PNG) === line, marks.said({ ...PNG }) === line]).toEqual([true, true]);
    expect([marks.said(JSON_FILE) === line, marks.said({ ...PNG, name: 'b2.png' }) === line]).toEqual([false, false]);
  });

  it('downloads in three forms where the host saves and the page may view files', async () => {
    const host = scriptedSave();
    const { marks } = marksOf({ save: host.save });
    const kinds = (made: readonly HTMLElement[]): readonly (readonly [string, string, string])[] =>
      made.map((node) => [node.tagName, node.className, node.textContent]);
    const [text, line] = marks.download(PNG);
    expect(kinds(marks.download(PNG))).toEqual([
      ['BUTTON', 'btn quiet dl', 'Download'],
      ['P', 'notice dl-said', ''],
    ]);
    if (text === undefined || line === undefined) throw new Error('a button and its line were made');
    expect([text.getAttribute('aria-label'), line === marks.said(PNG)]).toEqual(['Download b1.png', false]);
    text.click();
    expect([host.asked, asFake(text).disabled, text.textContent]).toEqual([[PNG], true, DOWNLOAD.saving]);
    await host.answer(REFUSED);
    expect([asFake(text).disabled, text.textContent, line.hidden, line.textContent]).toEqual([
      false,
      'Download',
      false,
      'Not saved: the disk is full',
    ]);
    const icon = marks.download(PNG, 'icon');
    expect(kinds(icon)).toEqual([['BUTTON', 'icon-btn', '']]);
    icon[0]?.click();
    await host.answer(REFUSED);
    expect([host.asked, marks.said(PNG).textContent]).toEqual([[PNG, PNG], 'Not saved: the disk is full']);
    const chip = marks.download(JSON_FILE, 'chip');
    expect(kinds(chip)).toEqual([['BUTTON', 'chip file', 'recipe']]);
    // Told apart from another record of the same reply: its stem after the word.
    expect(kinds(marks.download(JSON_FILE, 'chip-stem'))).toEqual([['BUTTON', 'chip file', 'recipe b1']]);
    chip[0]?.click();
    await host.answer(REFUSED);
    expect([host.asked, marks.said(JSON_FILE).textContent]).toEqual([
      [PNG, PNG, JSON_FILE],
      'Not saved: the disk is full',
    ]);
  });

  it('downloads nothing but a named chip where the host has no save, or the page may not view files', () => {
    const host = scriptedSave();
    const noSave = marksOf().marks;
    const noView = marksOf({ save: host.save, can: (capability) => capability !== 'files.view' }).marks;
    for (const marks of [noSave, noView]) {
      const chip = marks.download(JSON_FILE, 'chip');
      expect([marks.download(PNG), marks.download(PNG, 'button'), marks.download(PNG, 'icon')]).toEqual([[], [], []]);
      expect(chip.map((node) => [node.tagName, node.getAttribute('role'), node.textContent])).toEqual([
        ['SPAN', 'img', 'recipe'],
      ]);
    }
    expect(host.asked).toEqual([]);
  });

  it('reads a request’s time in the reader’s zone, named by the sender line; none for an unreadable time', () => {
    const { marks } = marksOf();
    const here = marks.clock({ conversation: 'm-1', user: USER, at: AT });
    const elsewhere = marks.clock({ conversation: 'm-2', user: USER, at: AT });
    expect([here?.tagName, here?.className, here?.textContent, here?.getAttribute('datetime')]).toEqual([
      'TIME',
      'pill req-when',
      '3:00 PM',
      AT,
    ]);
    expect([here?.getAttribute('aria-label'), elsewhere?.getAttribute('aria-label')]).toEqual([
      'Sent by you, from this page · Dec 3, 3:00 PM',
      'Sent as you, from another page or an earlier visit · Dec 3, 3:00 PM',
    ]);
    expect(marks.sender({ conversation: 'm-2', user: 'user-2', at: AT })).toBe('Sent by user user-2 · Dec 3, 3:00 PM');
    expect(marks.clock({ conversation: 'm-1', user: USER, at: 'not a time' })).toBeNull();
    expect(marksOf({ offsetAt: () => 0 }).marks.clock({ conversation: 'm-1', user: USER, at: AT })?.textContent).toBe(
      '9:00 PM',
    );
  });

  it('reads the reader’s offset east of UTC from the browser’s, which it gives west, at the request’s own time', () => {
    const asked: number[] = [];
    const zone = vi.spyOn(Date.prototype, 'getTimezoneOffset').mockImplementation(function (this: Date) {
      asked.push(this.getTime());
      return 360;
    });
    try {
      expect(readerOffset(AT)).toBe(WEST_SIX_HOURS);
      // The marks read it so when no offset is handed them.
      const clock = marksOf({ offsetAt: null }).marks.clock({ conversation: 'm-1', user: USER, at: AT });
      expect(clock?.textContent).toBe('3:00 PM');
      expect(asked.every((time) => time === Date.parse(AT))).toBe(true);
      expect(asked.length).toBeGreaterThanOrEqual(2);
    } finally {
      zone.mockRestore();
    }
  });

  it('marks who sent a request: from this page with a screen, as the user elsewhere with a clock', () => {
    const { marks } = marksOf();
    const here = marks.who({ conversation: 'm-1', user: USER });
    const elsewhere = marks.who({ conversation: 'm-2', user: USER });
    const other = marks.who({ conversation: 'm-1', user: 'user-2' });
    expect([here, elsewhere, other].map(({ button }) => [button.getAttribute('aria-label'), parts(button)])).toEqual([
      [
        'Sent by you, from this page',
        [
          ['SPAN', 'av', 'U'],
          ['I', 'ico ico-screen', ''],
        ],
      ],
      [
        'Sent as you, from another page or an earlier visit',
        [
          ['SPAN', 'av', 'U'],
          ['I', 'ico ico-clock', ''],
        ],
      ],
      ['Sent by user user-2', [['SPAN', 'av', 'U']]],
    ]);
  });

  it('shares through the viewer, a failure said on the image’s file line and taken away at the next', () => {
    const { marks, shares, shareButton, doc } = marksOf();
    const frame = doc.createElement('div');
    expect(marks.share(IMAGE, frame)).toBe(shareButton);
    expect(shares.map((call) => [call.image, call.frame])).toEqual([[IMAGE, frame]]);
    const line = marks.said(PNG);
    shares[0]?.tell('Not shared: the share sheet could not open');
    expect([line.hidden, line.textContent]).toEqual([false, 'Not shared: the share sheet could not open']);
    shares[0]?.tell('');
    expect([line.hidden, line.textContent]).toEqual([true, '']);
  });
});

interface Rig {
  readonly win: AppWindow;
  readonly viewer: Viewer;
  readonly said: string[];
  readonly edited: Artifact[];
  /** A picture's frame as the page makes it: a `div.pic` holding the image the host shows. */
  readonly frame: (image?: boolean) => { readonly frame: HTMLElement; readonly picture: AppElement };
  readonly share: (frame: HTMLElement, image?: Artifact) => HTMLButtonElement;
}

function rig(alive: () => boolean = () => true): Rig {
  const win = new AppWindow();
  win.document.canvasContext = () => recordingContext().ctx;
  const root = win.document.createElement('div');
  win.document.body.append(root);
  const said: string[] = [];
  const edited: Artifact[] = [];
  const frame: Rig['frame'] = (image = true) => {
    const made = win.document.createElement('div');
    made.className = 'pic';
    const picture = win.document.createElement('img');
    if (image) made.append(picture);
    return { frame: asHtml(made), picture };
  };
  const viewer = createViewer({
    doc: docOf(win),
    root: asHtml(root),
    picture: () => frame().frame,
    save: null,
    edit: (image) => edited.push(image),
    live: alive,
  });
  return {
    win,
    viewer,
    said,
    edited,
    frame,
    share: (target, image = IMAGE) => viewer.share(image, target, (words) => said.push(words)),
  };
}

/** The picture loaded at 1024 by 768, its `load` event fired. */
async function load(picture: AppElement): Promise<void> {
  Object.assign(picture, LOADED);
  picture.dispatch(new FakeEvent('load'));
  await settle();
}

describe('Share outside the viewer (low-text-round R3)', () => {
  it('is hidden until the picture has loaded and the browser says it can share its file, then shares that file', async () => {
    const { win, share, frame, said } = rig();
    const asked: (readonly File[])[] = [];
    const shared: { readonly files?: readonly File[]; readonly title?: string }[] = [];
    win.navigator = {
      canShare: (data) => {
        asked.push(data.files ?? []);
        return true;
      },
      share: (data) => {
        shared.push(data);
        return Promise.resolve();
      },
    };
    const { frame: target, picture } = frame();
    const control = share(target);
    expect([control.tagName, control.className, control.hidden]).toEqual(['BUTTON', 'icon-btn', true]);
    expect(attrs(control, ['type', 'aria-label', 'title'])).toEqual(['button', 'Share', 'Share']);
    expect(parts(control)).toEqual([['I', 'ico ico-share', '']]);
    await settle();
    // Not loaded: no file was made, the browser was not asked, and a press does nothing.
    asFake(control).dispatch(new FakeEvent('click'));
    await settle();
    expect([control.hidden, asked, shared]).toEqual([true, [], []]);
    await load(picture);
    expect(control.hidden).toBe(false);
    expect(asked.map((files) => files.map((file) => [file.name, file.type]))).toEqual([[['b1.png', 'image/png']]]);
    control.click();
    await settle();
    expect(shared.map((each) => [each.title, each.files?.map((file) => [file.name, file.type])])).toEqual([
      ['b1.png', [['b1.png', 'image/png']]],
    ]);
    expect(await shared[0]?.files?.[0]?.text()).toBe('1024x768');
    // A share that went through takes any earlier words away, and says nothing.
    expect(said).toEqual(['']);
  });

  it('is kept for its image across redraws, and offered at once for a picture already loaded', async () => {
    const { win, share, frame } = rig();
    win.navigator = { canShare: () => true, share: () => Promise.resolve() };
    const first = frame();
    const control = share(first.frame);
    expect(share(frame().frame)).toBe(control);
    expect(control.hidden).toBe(true);
    await load(first.picture);
    expect([control.hidden, share(frame().frame) === control]).toEqual([false, true]);
    // Another image has its own button; its picture had loaded before it was asked for.
    const other = frame();
    Object.assign(other.picture, SMALL);
    const second = share(other.frame, {
      ...IMAGE,
      key: 'm-9/b2.png',
      file: { ...PNG, name: 'b2.png', sha256: sha('c') },
    });
    expect([second === control, second.hidden]).toEqual([false, true]);
    await settle();
    expect(second.hidden).toBe(false);
  });

  it('waits for the load of an image that has no picture yet, which a browser calls complete', async () => {
    const { win, share, frame } = rig();
    win.navigator = { canShare: () => true, share: () => Promise.resolve() };
    const { frame: target, picture } = frame();
    // An image the host has given no address yet: complete, and nothing in it.
    Object.assign(picture, { complete: true, naturalWidth: 0, naturalHeight: 0 });
    const control = share(target);
    await settle();
    expect(control.hidden).toBe(true);
    await load(picture);
    expect(control.hidden).toBe(false);
  });

  it('stays hidden where the browser cannot share the file, has no share, or the place holds no picture', async () => {
    const refuses = rig();
    let shares = 0;
    refuses.win.navigator = {
      canShare: () => false,
      share: () => {
        shares += 1;
        return Promise.resolve();
      },
    };
    const refused = refuses.frame();
    const hidden = refuses.share(refused.frame);
    await load(refused.picture);
    asFake(hidden).dispatch(new FakeEvent('click'));
    await settle();
    expect([hidden.hidden, shares, refuses.said]).toEqual([true, 0, []]);

    const none = rig();
    const plain = none.frame();
    const without = none.share(plain.frame);
    await load(plain.picture);
    expect(without.hidden).toBe(true);

    // The host may not show files: the place holds its words and no image.
    const blind = rig();
    blind.win.navigator = { canShare: () => true, share: () => Promise.resolve() };
    const empty = blind.share(blind.frame(false).frame);
    await settle();
    expect(empty.hidden).toBe(true);

    // The page was unmounted while the file was being made.
    let alive = true;
    const gone = rig(() => alive);
    gone.win.navigator = { canShare: () => true, share: () => Promise.resolve() };
    const late = gone.frame();
    const never = gone.share(late.frame);
    Object.assign(late.picture, SMALL);
    late.picture.dispatch(new FakeEvent('load'));
    alive = false;
    await settle();
    expect(never.hidden).toBe(true);
  });

  it('says a failed share in the caller’s place, and nothing when the person closed the share sheet', async () => {
    const { win, share, frame, said } = rig();
    const fail = Object.assign(new Error('the share sheet could not open'), { name: 'NotAllowedError' });
    const closed = Object.assign(new Error('closed'), { name: 'AbortError' });
    const answers: Error[] = [fail, closed];
    win.navigator = { canShare: () => true, share: () => Promise.reject(answers.shift() ?? fail) };
    const { frame: target, picture } = frame();
    const control = share(target);
    await load(picture);
    control.click();
    await settle();
    expect(said).toEqual(['', 'Not shared: the share sheet could not open']);
    control.click();
    await settle();
    expect(said).toEqual(['', 'Not shared: the share sheet could not open', '']);
  });
});

/** The least host the page mounts on: the run, a watch that replays `history`, and nothing else answered. */
function hostOf(place: ApplicationHost['place'], history: readonly RunEvent[]): ApplicationHost {
  const never = (): Promise<Done<never>> =>
    Promise.resolve({ ok: false, reason: 'refused', detail: 'not in this test' });
  return {
    contract: { major: 1, minor: 0 },
    capabilities: CAPABILITIES,
    place,
    attachMaxBytes: 1,
    user: USER,
    run: () => Promise.resolve({ ok: true, run: RUN_UP }),
    launch: never,
    agree: never,
    watch: (listener) => {
      history.forEach(listener);
      return () => undefined;
    },
    say: never,
    stop: never,
    attach: never,
    show: () => Promise.resolve('shown'),
  };
}

async function open(place: ApplicationHost['place'], history: readonly RunEvent[] = []): Promise<AppElement> {
  const win = new AppWindow();
  const root = win.document.createElement('div');
  win.document.body.append(root);
  mount(asHtml(root), hostOf(place, history));
  await settle();
  return root;
}

/** The text a sighted person reads in `node`: nothing hidden, and nothing kept for a screen reader alone. */
function shownText(node: AppElement): string {
  if (node.hidden || node.classList.contains('asha-sr')) return '';
  if (node.children.length === 0) return node.textContent;
  return node.children.map((child) => shownText(child as AppElement)).join('');
}

describe('the bar’s name (low-text-round R13)', () => {
  it('is shown on the server’s own page, and kept for a screen reader alone on the website', async () => {
    const [local, website] = [await open('local'), await open('website')];
    const name = (root: AppElement): readonly unknown[] =>
      root.byClass('brand-name').map((b) => [b.tagName, b.className, b.textContent]);
    expect(name(local)).toEqual([['B', 'brand-name', 'Image Generation']]);
    expect(name(website)).toEqual([['B', 'brand-name asha-sr', 'Image Generation']]);
    const bar = (root: AppElement): string => root.byTag('header').map(shownText).join('');
    expect([bar(local), bar(website)]).toEqual(['Image GenerationNewResultsStop', 'NewResultsStop']);
  });
});

describe('a picture’s opener (low-text-round R10)', () => {
  it('is named Open <name>, its tooltip the name and the size, on New (one picture, the past one)', async () => {
    const root = await open('local', asHistory(GENERATION));
    const openers = root.byClass('pic-zoom').map((b) => [b.getAttribute('aria-label'), b.getAttribute('title')]);
    expect(openers).toEqual([['Open b1.png', 'b1.png, 1.4 MB']]);
  });
});
