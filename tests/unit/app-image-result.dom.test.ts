// The Results view after the low-text round (docs/plans/archive/low-text-round.md, package P2; R3 to R10; A4, A5's page half,
// A6's tag half, A7): one row of actions under the picture, the model sheet behind Models, the reading as a tag on the
// picture, who sent it as a button, files as chips, the rung and its time as pills, headings kept for the outline
// alone, and the past images' ghost tiles and pencil. The page is mounted on the apps' fake DOM
// (tests/fixtures/apps/app-dom.ts), which bubbles no event: a key is dispatched on the element that hears it.

import { describe, expect, it, vi } from 'vitest';

import type { ApplicationHost, Capability, Done, FileRef, RunEvent, RunState } from '../../src/app-kit/contract.js';
import { CAPABILITIES } from '../../src/app-kit/contract.js';
import { mountImageGeneration } from '../../modules/app_image_generation/src/app.js';
import { NO_SAY } from '../../modules/app_image_generation/src/dom.js';
import { recordingContext } from '../helpers/fake-canvas.js';
import { FakeEvent, type FakeElement } from '../helpers/fake-dom.js';
import { AppElement, AppWindow, asFake, asHtml } from '../fixtures/apps/app-dom.js';
import { ARTIST_GENERATION, ARTIST_RUN_UP } from '../fixtures/apps/generation-artist.js';
import {
  B1E_JSON,
  B1E_PNG,
  B1_JSON,
  B1_PNG,
  CONVERSATION,
  GENERATION,
  REPLY_TEXT,
  RUN_UP,
  UNTIL_MID_GENERATE,
  USER,
  asHistory,
} from '../fixtures/apps/generation.js';

/**
 * The page as the hosts mount it but for its start on opening (R285), which these cases of its other behaviours leave out:
 * each begins from a team that is down and nothing under way. The start on opening has its own cases (app-image-page).
 */
const mount = mountImageGeneration({ startOnOpening: false });

// A request's time is said as the reader's wall clock reads it (sender.ts): these cases read it in UTC.
process.env['TZ'] = 'UTC';

type Call = readonly [string, ...unknown[]];

interface Script {
  readonly capabilities?: readonly Capability[];
  readonly run?: RunState;
  /** What the watch replays at once: a history. */
  readonly history?: readonly RunEvent[];
  /** What the channel gives after a say. */
  readonly afterSay?: readonly RunEvent[];
  /** What `save` answers; `null` for a host with no `save`. Ok unless given. */
  readonly save?: Done<object> | null;
  /** The page's own user. */
  readonly user?: string;
}

interface Page {
  readonly win: AppWindow;
  readonly root: AppElement;
  readonly log: Call[];
  /** Every image the page handed to `show`, with its file. */
  readonly images: (readonly [HTMLImageElement, FileRef])[];
  readonly emit: (events: readonly RunEvent[]) => void;
}

/** Lets every settled promise run its continuation. */
const TURNS = 10;
const settle = async (): Promise<void> => {
  await Array.from({ length: TURNS }).reduce<Promise<void>>(
    (before) => before.then(() => undefined),
    Promise.resolve(),
  );
};

/** The page on a host that answers from a script and records `say`, `launch` and `save`, in order. */
async function open(script: Script = {}): Promise<Page> {
  const log: Call[] = [];
  const images: (readonly [HTMLImageElement, FileRef])[] = [];
  let listener: ((event: RunEvent) => void) | null = null;
  const emit = (events: readonly RunEvent[]): void => {
    events.forEach((event) => listener?.(event));
  };
  const never = (): Promise<Done<never>> =>
    Promise.resolve({ ok: false, reason: 'refused', detail: 'not in this test' });
  const run = script.run ?? RUN_UP;
  const host: ApplicationHost = {
    contract: { major: 1, minor: 0 },
    capabilities: script.capabilities ?? CAPABILITIES,
    place: 'local',
    attachMaxBytes: 1,
    user: script.user ?? USER,
    run: () => Promise.resolve({ ok: true, run }),
    launch: () => {
      log.push(['launch']);
      return Promise.resolve({ ok: true, run });
    },
    agree: never,
    watch: (heard) => {
      listener = heard;
      (script.history ?? []).forEach(heard);
      return () => {
        listener = null;
      };
    },
    say: (text) => {
      log.push(['say', text]);
      emit(script.afterSay ?? []);
      return Promise.resolve({ ok: true });
    },
    stop: never,
    attach: never,
    show: (image, file) => {
      images.push([image, file]);
      return Promise.resolve('shown');
    },
    ...(script.save === null
      ? {}
      : {
          save: (file: FileRef) => {
            log.push(['save', file]);
            return Promise.resolve(script.save ?? { ok: true });
          },
        }),
  };
  const win = new AppWindow();
  const root = win.document.createElement('div');
  win.document.body.append(root);
  mount(asHtml(root), host);
  await settle();
  return { win, root, log, images, emit };
}

/** Sizes that read "5 KB" and "2 KB". */
const PNG_BYTES = 5120;
const PNG: FileRef = { ...B1_PNG, size: PNG_BYTES };

const BENCH = (seconds: number): string => `not yet run here (${String(seconds)} s on the M3 Ultra studio benchmark)`;
/** The studio's reply of A5: made with hidream-i1-fast in 89 s, the seven others not yet run there. */
const STUDIO_SECONDS = { flux: 9, turbo: 25, zImage: 318, chroma: 322, qwen: 635, o1: 345, full: 478 };
const STUDIO_REPLY = [
  'Read as: a new picture.',
  'SEEN: a blue ceramic mug on a plain table, one handle.',
  'ACCEPT',
  'Made with hidream-i1-fast (16 steps) in 89 s; it holds about 75.2 GiB of memory.',
  'Also here, faster to better:',
  `- flux-2-klein-4b: 4 steps, about 15.1 GiB, ${BENCH(STUDIO_SECONDS.flux)} — available`,
  `- z-image-turbo: 8 steps, about 30.2 GiB, ${BENCH(STUDIO_SECONDS.turbo)} — available`,
  `- z-image: 50 steps, about 30.2 GiB — available`,
  `- chroma1-hd: 40 steps, about 26.9 GiB, ${BENCH(STUDIO_SECONDS.chroma)} — available`,
  `- qwen-image-2512: 50 steps, about 57.7 GiB, ${BENCH(STUDIO_SECONDS.qwen)} — needs 60.1 GiB, this machine has 48 GiB`,
  `- hidream-o1: 50 steps, about 28.6 GiB, ${BENCH(STUDIO_SECONDS.o1)} — available`,
  `- hidream-i1-full: 50 steps, about 33.4 GiB, ${BENCH(STUDIO_SECONDS.full)} — available`,
  'Say "higher quality" or "faster", or name one, to use another.',
].join('\n');
const MADE_WORDS = 'Made with hidream-i1-fast, 16 steps, 89 seconds, about 75.2 GiB of memory';

/** The fixture generation's history with its reply's message changed. */
const history = (change: (reply: Extract<RunEvent, { type: 'message' }>) => Partial<RunEvent>): readonly RunEvent[] =>
  asHistory(GENERATION).map((e) =>
    e.type === 'message' && e.id === 'm-0008' ? { ...e, ...change(e) } : e,
  ) as readonly RunEvent[];
/** The studio's reply, with b1.png (5 KB) and its record (2 KB). */
const STUDIO = history(() => ({ text: STUDIO_REPLY, files: [PNG, B1_JSON] }));
/** The same reply after the critic's one edit: the draft b1.png along the way, then b1e.png, each with its record. */
const EDITED = history(() => ({ text: STUDIO_REPLY, files: [B1_PNG, B1_JSON, B1E_PNG, B1E_JSON] }));
/** The studio's history, then a second request and its reply with a picture of its own, b1e.png. */
const TWO_RESULTS: readonly RunEvent[] = [
  ...STUDIO,
  ...STUDIO.flatMap((e) => {
    if (e.type !== 'message') return [];
    if (e.id === CONVERSATION) return [{ ...e, id: 'm-0101', conversation: 'm-0101', text: 'a red cup' }];
    if (e.id === 'm-0008') return [{ ...e, id: 'm-0108', conversation: 'm-0101', files: [B1E_PNG] }];
    return [];
  }),
];
/** An event that changes the model and nothing Results shows: a piece of a late call. */
const LATE: RunEvent = { type: 'model_delta', handle: 'critic-1', call: 'c-late', part: 'x' };

/** The page rejoined from a history, on Results. */
async function onResult(script: Script = {}): Promise<Page> {
  const page = await open({ history: STUDIO, ...script });
  page.win.document.canvasContext = () => recordingContext().ctx;
  page.win.go('#result');
  return page;
}

const view = (root: AppElement, name: string): AppElement => {
  const found = root.byTag('section').find((s) => s.getAttribute('data-view') === name);
  if (found === undefined) throw new Error(`no view ${name}`);
  return found;
};
const result = (root: AppElement): AppElement => view(root, 'result');
const one = (root: AppElement, name: string): AppElement => {
  const found = result(root).byClass(name);
  if (found.length !== 1) throw new Error(`${String(found.length)} of .${name}`);
  return found[0] as AppElement;
};
/** An element's children, as the fakes they are. */
const kids = (node: AppElement | undefined): readonly AppElement[] => (node?.children ?? []) as AppElement[];
const shape = (node: FakeElement): readonly string[] => [node.tagName, node.className];
const name = (node: FakeElement | undefined): readonly (string | null | undefined)[] => [
  node?.getAttribute('aria-label'),
  node?.getAttribute('title'),
];
/** A button of the row of actions by its name, or by its words. */
const act = (root: AppElement, label: string): AppElement => {
  const found = one(root, 'res-acts')
    .byTag('button')
    .find((b) => b.getAttribute('aria-label') === label || b.textContent === label);
  if (found === undefined) throw new Error(`no "${label}" in the row`);
  return found;
};
const says = (page: Page): readonly Call[] => page.log.filter((c) => c[0] === 'say');
const key = (named: string): FakeEvent => new FakeEvent('keydown', { key: named });
/** The text a sighted person reads in `node`: nothing hidden, and nothing kept for a screen reader alone. */
const shownText = (node: AppElement): string =>
  node.hidden || node.classList.contains('asha-sr')
    ? ''
    : node.childNodes.map((child) => (child instanceof AppElement ? shownText(child) : child.textContent)).join('');
/** The result's own picture, loaded at 1024 by 768, as a browser would have it once the host gave its address. */
const load = async (page: Page): Promise<void> => {
  // The New view drew the same file first, in its grid: the result's own picture is the last one asked for.
  const shown = page.images.findLast(([, file]) => file.sha256 === PNG.sha256);
  if (shown === undefined) throw new Error('the picture was not shown');
  const image = asFake(shown[0]);
  Object.assign(image, LOADED);
  image.dispatch(new FakeEvent('load'));
  await settle();
};
/** A loaded picture's size. */
const LOADED = { complete: true, naturalWidth: 1024, naturalHeight: 768 } as const;
const CAN_SHARE: AppWindow['navigator'] = { canShare: () => true, share: () => Promise.resolve() };
const NO_SAYING = CAPABILITIES.filter((c) => c !== 'channels.say');
/** The studio's history with a second request just asked: a request at work. */
const AT_WORK: readonly RunEvent[] = [
  ...STUDIO,
  ...asHistory(UNTIL_MID_GENERATE.slice(0, 1)).map((e) => ({ ...e, id: 'm-0100', conversation: 'm-0100' })),
];

describe('one row of actions (low-text-round R3)', () => {
  it('lays the card out in order: picture, actions, the said line, pills, sheet, notes, chips, along the way, the reply', async () => {
    const { root } = await onResult({
      history: history(() => ({
        text: `${STUDIO_REPLY}\nThe preview was drawn at half size.`,
        files: [B1_PNG, B1_JSON, B1E_PNG, B1E_JSON],
      })),
    });
    expect(one(root, 'res').children.map((c) => [...shape(c), c.hidden])).toEqual([
      ['DIV', 'pic-open', false],
      ['DIV', 'res-acts', false],
      ['P', 'notice dl-said', true],
      ['DIV', 'res-row', false],
      ['DIV', 'pop models', true],
      ['P', 'notice', false],
      ['DIV', 'res-files', false],
      ['H2', 'asha-sr', false],
      ['DIV', 'res-strip', false],
      ['BUTTON', 'res-more', false],
      ['DIV', 'res-whole', true],
    ]);
    expect(one(root, 'res').byClass('notice')[1]?.textContent).toBe('The preview was drawn at half size.');
  });

  it('holds Download, Edit and Share as icons, a rule, Faster, Better and Models, in that order', async () => {
    const page = await onResult();
    page.win.navigator = CAN_SHARE;
    await load(page);
    const row = one(page.root, 'res-acts');
    expect([row.getAttribute('role'), ...name(row)]).toEqual(['group', 'Picture', 'Picture']);
    expect(row.children.map((c) => [...shape(c), c.getAttribute('aria-label'), c.textContent, c.hidden])).toEqual([
      ['BUTTON', 'icon-btn', 'Download', '', false],
      ['BUTTON', 'icon-btn', 'Edit', '', false],
      ['BUTTON', 'icon-btn', 'Share', '', false],
      ['SPAN', 'sep', null, '', false],
      ['BUTTON', 'btn ask', 'The same request, quicker, on a faster model', 'Faster', false],
      ['BUTTON', 'btn ask', 'The same request, at higher quality, on a better model', 'Better', false],
      ['BUTTON', 'icon-btn', 'Models', '', false],
    ]);
    expect(row.children.map((c) => c.children.map((i) => [...shape(i), i.getAttribute('aria-hidden')]))).toEqual([
      [['I', 'ico ico-save', 'true']],
      [['I', 'ico ico-edit', 'true']],
      [['I', 'ico ico-share', 'true']],
      [],
      [['I', 'ico ico-bolt', 'true']],
      [['I', 'ico ico-gem', 'true']],
      [['I', 'ico ico-grid', 'true']],
    ]);
    // Each is a button of type button, and each name is its tooltip too.
    const buttons = row.byTag('button');
    expect(buttons.map((b) => b.getAttribute('type'))).toEqual(Array.from(buttons, () => 'button'));
    expect(buttons.map((b) => b.getAttribute('title'))).toEqual(buttons.map((b) => b.getAttribute('aria-label')));
    const models = act(page.root, 'Models');
    expect([models.getAttribute('aria-expanded'), models.getAttribute('aria-controls')]).toEqual([
      'false',
      'asha-models',
    ]);
    // The withdrawn row and its label are gone.
    expect(['res-try', 'res-try-label', 'res-ask', 'dl'].map((c) => result(page.root).byClass(c).length)).toEqual([
      0, 0, 0, 0,
    ]);
  });

  it('has no Download where the host has no save, and Share stays hidden until the picture loaded and can be shared', async () => {
    const old = await onResult({ save: null });
    old.win.navigator = CAN_SHARE;
    expect(
      one(old.root, 'res-acts')
        .byClass('icon-btn')
        .map((b) => [b.getAttribute('aria-label'), b.hidden]),
    ).toEqual([
      ['Edit', false],
      ['Share', true],
      ['Models', false],
    ]);
    const share = act(old.root, 'Share');
    await load(old);
    expect([act(old.root, 'Share') === share, share.hidden]).toEqual([true, false]);
    // A browser that says it cannot share the file: loaded, and still hidden.
    const refuses = await onResult();
    refuses.win.navigator = { canShare: () => false, share: () => Promise.resolve() };
    await load(refuses);
    expect(act(refuses.root, 'Share').hidden).toBe(true);
  });

  it('Share shares the picture’s own file, and says a failure on the line under the row', async () => {
    const page = await onResult();
    const shared: (readonly (readonly string[])[])[] = [];
    let fail = false;
    page.win.navigator = {
      canShare: () => true,
      share: (data) => {
        shared.push((data.files ?? []).map((f) => [f.name, f.type]));
        return fail ? Promise.reject(new Error('no room')) : Promise.resolve();
      },
    };
    await load(page);
    act(page.root, 'Share').click();
    await settle();
    expect(shared).toEqual([[['b1.png', 'image/png']]]);
    const said = one(page.root, 'res').children[2];
    if (said === undefined) throw new Error('no line under the row');
    expect([said.hidden, said.textContent]).toEqual([true, '']);
    fail = true;
    act(page.root, 'Share').click();
    await settle();
    expect([said.hidden, said.textContent, said.getAttribute('role')]).toEqual([
      false,
      'Not shared: no room',
      'status',
    ]);
  });

  it('Faster and Better send the request as written with their part added, once, and show Running', async () => {
    const faster = await onResult();
    act(faster.root, 'Faster').click();
    await settle();
    expect(says(faster)).toEqual([['say', 'a blue mug (a quick picture, on a faster model)']]);
    expect(faster.win.location.hash).toBe('#run');
    const better = await onResult();
    act(better.root, 'Better').click();
    await settle();
    expect(says(better)).toEqual([['say', 'a blue mug (a higher-quality picture, on a better model)']]);
    // On a result a pill made, the part is replaced, never added twice.
    const again = await onResult({
      history: STUDIO.map((e) =>
        e.type === 'message' && e.id === e.conversation ? { ...e, text: 'a blue mug (use the z-image model)' } : e,
      ),
    });
    act(again.root, 'Faster').click();
    await settle();
    expect(says(again)).toEqual([['say', 'a blue mug (a quick picture, on a faster model)']]);
  });

  it('turns Faster, Better and Models off where the page may not send, which it says, and while a request works, beside a running pill', async () => {
    const asks = (root: AppElement): readonly unknown[] =>
      ['Faster', 'Better', 'Models'].map((label) => act(root, label).disabled);
    const mute = await onResult({ capabilities: NO_SAYING });
    expect(asks(mute.root)).toEqual([true, true, true]);
    expect(
      one(mute.root, 'res')
        .children.filter((c) => c.className === 'notice')
        .map((n) => n.textContent),
    ).toEqual([NO_SAY]);
    act(mute.root, 'Faster').click();
    await settle();
    expect(mute.log).toEqual([]);
    expect(one(mute.root, 'res-acts').byClass('job')).toEqual([]);

    const working = await onResult({ history: AT_WORK });
    expect(asks(working.root)).toEqual([true, true, true]);
    expect(
      one(working.root, 'res-acts')
        .children.map((c) => [c.className, c.textContent, c.getAttribute('data-state'), c.getAttribute('role')])
        .at(-1),
    ).toEqual(['job', 'running', 'running', 'status']);
    // With nothing at work the three are on and the row holds no pill.
    const idle = await onResult();
    expect([asks(idle.root), one(idle.root, 'res-acts').byClass('job')]).toEqual([[false, false, false], []]);
    // A request begins while Results shows: the same buttons go off and the pill comes; the picture's own stay on.
    const faster = act(idle.root, 'Faster');
    idle.emit(AT_WORK.slice(-1));
    expect([act(idle.root, 'Faster') === faster, asks(idle.root)]).toEqual([true, [true, true, true]]);
    expect(one(idle.root, 'res-acts').byClass('job')).toHaveLength(1);
    expect([act(idle.root, 'Download').disabled, act(idle.root, 'Edit').disabled]).toEqual([false, false]);
    // The request is worked on and stops, its member gone: the pill leaves and the three are on again.
    idle.emit([
      { type: 'model_start', handle: 'analyst-1', call: 'c-stopped', model: 'qwen' },
      { type: 'agent_left', agent: 'analyst-1', detail: 'stopped' },
    ]);
    expect([act(idle.root, 'Faster') === faster, asks(idle.root)]).toEqual([true, [false, false, false]]);
    expect(one(idle.root, 'res-acts').byClass('job')).toEqual([]);
  });

  it('offers no Faster, Better or Models on a result whose picture came from an upload: the picture’s own three stay', async () => {
    const { root } = await onResult({
      history: history(() => ({
        text: STUDIO_REPLY.replace('Read as: a new picture.', 'Read as: an edit of your upload mug.png.'),
        files: [PNG, B1_JSON],
      })),
    });
    expect(one(root, 'res-acts').children.map((c) => [...shape(c), c.getAttribute('aria-label')])).toEqual([
      ['BUTTON', 'icon-btn', 'Download'],
      ['BUTTON', 'icon-btn', 'Edit'],
      ['BUTTON', 'icon-btn', 'Share'],
    ]);
    expect(result(root).byClass('models')).toEqual([]);
    // Its pills and its tag are still drawn.
    expect([one(root, 'model').textContent, one(root, 'tag').textContent]).toEqual(['hidream-i1-fast', 'edit']);
  });

  it('Edit makes the picture the composer’s source on New, as the viewer’s Edit does', async () => {
    const page = await onResult();
    act(page.root, 'Edit').click();
    expect(page.win.location.hash).toBe('#home');
    expect(page.root.byClass('cmp-picked')[0]?.byClass('attach-name')[0]?.textContent).toBe('b1.png');
    const field = page.root.byTag('textarea')[0];
    if (field === undefined) throw new Error('no field');
    field.value = 'make it red';
    page.root
      .byTag('button')
      .find((b) => b.textContent === 'Generate')
      ?.click();
    await settle();
    expect(says(page)).toEqual([['say', 'In b1.png, make it red']]);
  });

  it('Download saves the picture, and a save that fails is said on the line under the row', async () => {
    const page = await onResult({
      save: { ok: false, reason: 'refused', detail: 'The server no longer has this picture' },
    });
    const said = one(page.root, 'res').children[2];
    expect([said?.className, said?.hidden]).toEqual(['notice dl-said', true]);
    act(page.root, 'Download').click();
    await settle();
    expect(page.log).toEqual([['save', PNG]]);
    expect([said?.hidden, said?.textContent]).toEqual([false, 'Not saved: The server no longer has this picture']);
  });

  it('keeps the row, the sheet and the chips through a redraw: a focused Faster is the same button, still focused', async () => {
    const page = await onResult();
    const before = one(page.root, 'res').children;
    const faster = act(page.root, 'Faster');
    faster.focus();
    // The card put in again would lose the keyboard in a browser (the fake DOM blurs nothing): nothing is put in.
    const card = one(page.root, 'res');
    const placed = [vi.spyOn(card, 'replaceChildren'), vi.spyOn(card, 'append'), vi.spyOn(card, 'insertBefore')];
    page.emit([LATE]);
    await settle();
    expect(placed.map((spy) => spy.mock.calls.length)).toEqual([0, 0, 0]);
    expect(act(page.root, 'Faster')).toBe(faster);
    expect(page.win.document.activeElement).toBe(faster);
    const after = one(page.root, 'res').children;
    expect(after.map((node, n) => node === before[n])).toEqual(Array.from(before, () => true));
    // The row's own buttons and the chips are the same elements too.
    expect(one(page.root, 'res-acts').children[0]).toBe(before[1]?.children[0]);
  });

  it('draws a reply whose rung no tool lists as its lines, with the picture’s actions and the chips, and nothing read from it', async () => {
    const { root } = await onResult({
      history: history(() => ({
        text: 'Read as: a new picture.\nMade with flux-9 (4 steps) in 3 s.',
        files: [PNG, B1_JSON],
      })),
    });
    expect(one(root, 'res').children.map(shape)).toEqual([
      ['DIV', 'pic-open'],
      ['DIV', 'res-acts'],
      ['P', 'notice dl-said'],
      ['DIV', 'res-say'],
      ['DIV', 'res-files'],
    ]);
    expect(
      one(root, 'res-say')
        .byTag('p')
        .map((p) => p.textContent),
    ).toEqual(['Read as: a new picture.', 'Made with flux-9 (4 steps) in 3 s.']);
    expect(one(root, 'res-acts').children.map((c) => c.getAttribute('aria-label'))).toEqual([
      'Download',
      'Edit',
      'Share',
    ]);
    expect(
      one(root, 'res-files')
        .byClass('chip')
        .map((c) => c.textContent),
    ).toEqual(['b1.png', 'recipe']);
    expect(['tag', 'pill', 'ask', 'models', 'sep', 'res-more'].map((c) => one(root, 'res').byClass(c).length)).toEqual([
      0, 0, 0, 0, 0, 0,
    ]);
  });
});

describe('the model sheet (low-text-round R4)', () => {
  const sheet = (root: AppElement): AppElement => one(root, 'models');
  const state = (root: AppElement): readonly unknown[] => [
    sheet(root).hidden,
    act(root, 'Models').getAttribute('aria-expanded'),
  ];

  it('is a named group after the pills’ row, hidden until Models is pressed, and hidden again by a second press', async () => {
    const { root } = await onResult();
    expect([
      ...shape(sheet(root)),
      sheet(root).getAttribute('id'),
      sheet(root).getAttribute('role'),
      ...name(sheet(root)),
    ]).toEqual(['DIV', 'pop models', 'asha-models', 'group', 'Models', 'Models']);
    expect(state(root)).toEqual([true, 'false']);
    act(root, 'Models').click();
    expect(state(root)).toEqual([false, 'true']);
    act(root, 'Models').click();
    expect(state(root)).toEqual([true, 'false']);
  });

  it('holds a pill a model in the tool’s order: its id, a clock, its time in words and a bar of the reply’s own seconds', async () => {
    const { root } = await onResult();
    const pills = kids(sheet(root));
    expect(pills.map((p) => [...shape(p), p.childNodes[0]?.textContent])).toEqual([
      ['BUTTON', 'mc', 'flux-2-klein-4b'],
      ['BUTTON', 'mc', 'z-image-turbo'],
      ['SPAN', 'mc cur', 'hidream-i1-fast'],
      ['BUTTON', 'mc', 'z-image'],
      ['BUTTON', 'mc', 'chroma1-hd'],
      ['BUTTON', 'mc', 'qwen-image-2512'],
      ['BUTTON', 'mc', 'hidream-o1'],
      ['BUTTON', 'mc', 'hidream-i1-full'],
    ]);
    // z-image's line gives no time: its pill has no meter, and no bar is made up for it.
    expect(
      pills.map((p) => {
        const [meter] = p.byClass('mt');
        return meter === undefined
          ? null
          : [meter.textContent, meter.byClass('mbar')[0]?.style.getPropertyValue('--w'), meter.children.map(shape)];
      }),
    ).toEqual([
      [
        '9 s',
        '34',
        [
          ['I', 'ico ico-clock'],
          ['SPAN', 'mbar'],
        ],
      ],
      [
        '25 s',
        '50',
        [
          ['I', 'ico ico-clock'],
          ['SPAN', 'mbar'],
        ],
      ],
      [
        '1 min',
        '70',
        [
          ['I', 'ico ico-clock'],
          ['SPAN', 'mbar'],
        ],
      ],
      null,
      [
        '5 min',
        '89',
        [
          ['I', 'ico ico-clock'],
          ['SPAN', 'mbar'],
        ],
      ],
      [
        '11 min',
        '100',
        [
          ['I', 'ico ico-clock'],
          ['SPAN', 'mbar'],
        ],
      ],
      [
        '6 min',
        '91',
        [
          ['I', 'ico ico-clock'],
          ['SPAN', 'mbar'],
        ],
      ],
      [
        '8 min',
        '96',
        [
          ['I', 'ico ico-clock'],
          ['SPAN', 'mbar'],
        ],
      ],
    ]);
    expect(
      pills.map((p) => [p.getAttribute('aria-current'), p.getAttribute('type'), p.getAttribute('data-fit')]),
    ).toEqual([
      [null, 'button', null],
      [null, 'button', null],
      ['true', null, null],
      [null, 'button', null],
      [null, 'button', null],
      // It does not fit this machine: a dashed outline, and it still sends.
      [null, 'button', 'no'],
      [null, 'button', null],
      [null, 'button', null],
    ]);
    // The rung that made it is no button: a picture, so a screen reader says it, named by how it was made (P2 L5).
    expect([pills[2]?.getAttribute('role'), ...name(pills[2])]).toEqual(['img', MADE_WORDS, MADE_WORDS]);
    expect(pills.filter((p) => p.getAttribute('role') !== null)).toEqual([pills[2]]);
    // Each button is named by what it shows, its id and its time, then its line's words; the name is its tooltip.
    const full = `hidream-i1-full 8 min: 50 steps, about 33.4 GiB, ${BENCH(STUDIO_SECONDS.full)} — available`;
    expect(name(pills.at(-1))).toEqual([full, full]);
    expect(name(pills[3])).toEqual([
      'z-image: 50 steps, about 30.2 GiB — available',
      'z-image: 50 steps, about 30.2 GiB — available',
    ]);
  });

  it('a pill that is a button is named by what it shows, its id and its time, then its line’s words: the name a person reads is in the name said (WCAG 2.5.3)', async () => {
    const { root } = await onResult();
    const pills = kids(sheet(root));
    expect(
      [0, 1, 3].map((n) => [
        pills[n]?.textContent,
        pills[n]?.getAttribute('aria-label'),
        pills[n]?.childNodes.map((node) => node.textContent),
      ]),
    ).toEqual([
      [
        'flux-2-klein-4b 9 s',
        `flux-2-klein-4b 9 s: 4 steps, about 15.1 GiB, ${BENCH(STUDIO_SECONDS.flux)} — available`,
        ['flux-2-klein-4b', ' ', '9 s'],
      ],
      [
        'z-image-turbo 25 s',
        `z-image-turbo 25 s: 8 steps, about 30.2 GiB, ${BENCH(STUDIO_SECONDS.turbo)} — available`,
        ['z-image-turbo', ' ', '25 s'],
      ],
      // z-image's line gives no time: its pill shows its id alone and is named by it and its line.
      ['z-image', 'z-image: 50 steps, about 30.2 GiB — available', ['z-image']],
    ]);
  });

  it('a pill sends the request as written with its model named; no pill sends its own id', async () => {
    const sent: unknown[] = [];
    for (const n of [0, 5, 7]) {
      const page = await onResult();
      act(page.root, 'Models').click();
      sheet(page.root).children[n]?.click();
      await settle();
      sent.push(...says(page), page.win.location.hash);
    }
    expect(sent).toEqual([
      ['say', 'a blue mug (use the flux-2-klein-4b model)'],
      '#run',
      ['say', 'a blue mug (use the qwen-image-2512 model)'],
      '#run',
      ['say', 'a blue mug (use the hidream-i1-full model)'],
      '#run',
    ]);
  });

  it('Escape inside it hides it and gives focus back to Models; Escape on Models hides it too', async () => {
    const { root, win } = await onResult();
    act(root, 'Models').click();
    const last = sheet(root).children.at(-1);
    last?.focus();
    // Another key leaves it open.
    sheet(root).dispatch(key('a'));
    expect(state(root)).toEqual([false, 'true']);
    sheet(root).dispatch(key('Escape'));
    expect(state(root)).toEqual([true, 'false']);
    expect(win.document.activeElement).toBe(act(root, 'Models'));
    act(root, 'Models').click();
    act(root, 'Models').dispatch(key('Escape'));
    expect(state(root)).toEqual([true, 'false']);
  });

  it('stays open through a redraw, its pills the same elements; its buttons go off while a request works', async () => {
    const page = await onResult();
    act(page.root, 'Models').click();
    const pills = sheet(page.root).children;
    pills[0]?.focus();
    page.emit([LATE]);
    await settle();
    expect(state(page.root)).toEqual([false, 'true']);
    expect(sheet(page.root).children.map((p, n) => p === pills[n])).toEqual(Array.from(pills, () => true));
    expect(page.win.document.activeElement).toBe(pills[0]);
    expect(
      sheet(page.root)
        .byTag('button')
        .map((b) => b.disabled),
    ).toEqual(Array.from({ length: 7 }, () => false));
    page.emit(AT_WORK.slice(-1));
    expect(
      sheet(page.root)
        .byTag('button')
        .map((b) => b.disabled),
    ).toEqual(Array.from({ length: 7 }, () => true));
    const mute = await onResult({ capabilities: NO_SAYING });
    expect(
      sheet(mute.root)
        .byTag('button')
        .every((b) => b.disabled),
    ).toBe(true);
  });

  it('gives an edit’s reply the edit ladder, never the generate ladder’s', async () => {
    const { root } = await onResult({
      history: history(() => ({
        text: [
          'Read as: an edit of b1.png.',
          'Made with hidream-o1 (50 steps) in 797 s; it holds about 28.6 GiB of memory.',
          'Also here, faster to better:',
          '- omnigen-v1: 50 steps, about 25.2 GiB, about 41 s here (2 runs; 89 s on the M3 Ultra studio benchmark) — available',
          `- qwen-image-edit-2511: 50 steps, about 81.1 GiB, ${BENCH(STUDIO_SECONDS.qwen)} — available`,
        ].join('\n'),
        files: [PNG, B1_JSON],
      })),
    });
    expect(
      kids(sheet(root)).map((p) => [p.tagName, p.childNodes[0]?.textContent, p.byClass('mt')[0]?.textContent]),
    ).toEqual([
      // Run on this host: its own seconds, not the benchmark's 89.
      ['BUTTON', 'omnigen-v1', '41 s'],
      ['SPAN', 'hidream-o1', '13 min'],
      ['BUTTON', 'qwen-image-edit-2511', '11 min'],
    ]);
  });
});

describe('"Read as" is a tag on the picture (low-text-round R5)', () => {
  const tagOf = async (line: string): Promise<readonly unknown[]> => {
    const { root } = await onResult({
      history: history(() => ({ text: STUDIO_REPLY.replace('Read as: a new picture.', line), files: [PNG, B1_JSON] })),
    });
    return result(root)
      .byClass('tag')
      .map((tag) => [
        tag.textContent,
        tag.getAttribute('data-read'),
        tag.getAttribute('role'),
        ...name(tag),
        tag.children.map((i) => [...shape(i), i.getAttribute('aria-hidden')]),
      ]);
  };

  it('sits inside the picture’s wrapper, reads one word after an icon, and is named by the whole line', async () => {
    const { root } = await onResult();
    expect(one(root, 'res').children[0]?.children.map(shape)).toEqual([
      ['DIV', 'pic'],
      ['BUTTON', 'pic-zoom'],
      ['SPAN', 'tag'],
    ]);
    const line = 'Read as: a new picture.';
    expect(await tagOf(line)).toEqual([['new', 'new', 'img', line, line, [['I', 'ico ico-new', 'true']]]]);
    const edit = 'Read as: an edit of b2.png.';
    expect(await tagOf(edit)).toEqual([['edit', 'edit', 'img', edit, edit, [['I', 'ico ico-edit', 'true']]]]);
    const redo = 'Read as: b1 drawn again with a change: on a marble table.';
    expect(await tagOf(redo)).toEqual([['redo', 'redo', 'img', redo, redo, [['I', 'ico ico-redo', 'true']]]]);
    // A line of another form has no tag.
    expect(await tagOf('Read as: something else.')).toEqual([]);
  });

  it('shows the sentence nowhere but in the whole reply', async () => {
    const { root } = await onResult();
    expect(result(root).byClass('res-read')).toEqual([]);
    expect(shownText(one(root, 'res')).includes('Read as:')).toBe(false);
    one(root, 'res-more').click();
    expect([one(root, 'res-whole').hidden, one(root, 'res-whole').textContent]).toEqual([false, STUDIO_REPLY]);
    expect(shownText(one(root, 'res')).includes('Read as: a new picture.')).toBe(true);
  });
});

describe('who sent it, and when (low-text-round R6, R2 (a))', () => {
  const headline = (root: AppElement): readonly AppElement[] => kids(result(root).byClass('headline')[0]);

  it('heads the result with the title, the sender’s button, its words, the time pill, then the prompt', async () => {
    const { root } = await onResult();
    expect(headline(root).map((c) => [...shape(c), c.textContent, c.hidden])).toEqual([
      ['H1', '', 'a blue mug', false],
      ['BUTTON', 'sent', 'U', false],
      ['SPAN', 'pop sent-said', '', true],
      ['TIME', 'pill req-when', '3:00 PM', false],
      ['PRE', 'req-text', 'a blue mug', false],
    ]);
    expect(result(root).byClass('req-by')).toEqual([]);
    const words = 'Sent as you, from another page or an earlier visit';
    const [, sent, , when] = headline(root);
    expect(name(sent)).toEqual([words, words]);
    expect(sent?.children.map(shape)).toEqual([
      ['SPAN', 'av'],
      ['I', 'ico ico-clock'],
    ]);
    expect([when?.getAttribute('datetime'), when?.getAttribute('role'), ...name(when)]).toEqual([
      '2026-12-03T15:00:00.000Z',
      'img',
      `${words} · Dec 3, 3:00 PM`,
      `${words} · Dec 3, 3:00 PM`,
    ]);
    // No sentence of it is shown.
    expect(shownText(result(root)).includes('Sent')).toBe(false);
  });

  it('pressed, the button shows its words beside it, and they stay through a redraw; Escape hides them', async () => {
    const page = await onResult();
    const [, sent, said] = headline(page.root);
    sent?.click();
    sent?.focus();
    page.emit([LATE]);
    await settle();
    expect([headline(page.root)[1] === sent, headline(page.root)[2] === said]).toEqual([true, true]);
    expect([said?.hidden, said?.textContent]).toEqual([false, 'Sent as you, from another page or an earlier visit']);
    expect(page.win.document.activeElement).toBe(sent);
    sent?.dispatch(key('Escape'));
    expect([said?.hidden, sent?.getAttribute('aria-expanded')]).toEqual([true, 'false']);
  });

  it('marks a request this page sent with a screen, and another user’s with their letter alone', async () => {
    const here = await open({ afterSay: GENERATION });
    const field = here.root.byTag('textarea')[0];
    if (field === undefined) throw new Error('no field');
    field.value = 'a blue mug';
    here.root
      .byTag('button')
      .find((b) => b.textContent === 'Generate')
      ?.click();
    await settle();
    expect(here.win.location.hash).toBe('#result');
    const [, mine] = headline(here.root);
    expect([mine?.children.map(shape), ...name(mine)]).toEqual([
      [
        ['SPAN', 'av'],
        ['I', 'ico ico-screen'],
      ],
      'Sent by you, from this page',
      'Sent by you, from this page',
    ]);
    const other = await onResult({ user: 'sam' });
    const [, theirs] = headline(other.root);
    expect([theirs?.children.map(shape), theirs?.textContent, ...name(theirs)]).toEqual([
      [['SPAN', 'av']],
      'U',
      `Sent by user ${USER}`,
      `Sent by user ${USER}`,
    ]);
  });

  it('shows neither with nothing made, and a new result has its own button', async () => {
    const none = await open();
    none.win.go('#result');
    expect(headline(none.root).map((c) => [...shape(c), c.hidden])).toEqual([
      ['H1', '', false],
      ['PRE', 'req-text', true],
    ]);
    const page = await onResult();
    const [, first] = headline(page.root);
    page.emit(TWO_RESULTS.slice(STUDIO.length).map((e) => ({ ...e, history: false })));
    await settle();
    const now = headline(page.root);
    expect([now.map((c) => c.tagName), now[0]?.textContent, now[1] === first]).toEqual([
      ['H1', 'BUTTON', 'SPAN', 'TIME', 'PRE'],
      'a red cup',
      false,
    ]);
  });
});

describe('files are chips (low-text-round R7)', () => {
  const chips = (root: AppElement): readonly AppElement[] => one(root, 'res-files').byClass('chip');

  it('draws a chip a file in a named group: the picture’s name, and "recipe" for its record', async () => {
    const { root } = await onResult();
    const group = one(root, 'res-files');
    expect([group.tagName, group.getAttribute('role'), ...name(group)]).toEqual(['DIV', 'group', 'Files', 'Files']);
    expect(chips(root).map((c) => [...shape(c), c.textContent, c.children.map(shape)])).toEqual([
      ['BUTTON', 'chip file', 'b1.png', [['I', 'ico ico-image']]],
      ['BUTTON', 'chip file', 'recipe', [['I', 'ico ico-json']]],
    ]);
    // Each is named first by the word it shows (R7; WCAG 2.5.3, Label in Name), then says it is a download.
    expect(chips(root).map(name)).toEqual([
      ['b1.png, 5 KB, download', 'b1.png, 5 KB, download'],
      ['recipe, b1.json, 2 KB, download', 'recipe, b1.json, 2 KB, download'],
    ]);
    // The heading and its list are withdrawn.
    expect([
      result(root).byTag('ul').length,
      result(root)
        .byTag('h2')
        .map((h) => h.textContent),
    ]).toEqual([0, ['How it was made', 'Past images']]);
  });

  it('a chip pressed saves its own file and turns green, and stays green through a redraw', async () => {
    const page = await onResult();
    const [picture, record] = chips(page.root);
    record?.click();
    await settle();
    expect(page.log).toEqual([['save', B1_JSON]]);
    expect([picture?.className, record?.className]).toEqual(['chip file', 'chip file got']);
    picture?.click();
    await settle();
    expect(page.log).toEqual([
      ['save', B1_JSON],
      ['save', PNG],
    ]);
    page.emit([LATE]);
    await settle();
    expect(chips(page.root).map((c, n) => [c === [picture, record][n], c.className])).toEqual([
      [true, 'chip file got'],
      [true, 'chip file got'],
    ]);
  });

  it('says a record’s failed save on a line of its own in the group, and the picture’s on the line under the row', async () => {
    const page = await onResult({ save: { ok: false, reason: 'refused', detail: 'gone' } });
    const [picture, record] = chips(page.root);
    record?.click();
    await settle();
    const lines = (): readonly unknown[] =>
      result(page.root)
        .byClass('dl-said')
        .map((p) => [p.parentNode?.className, p.textContent, p.hidden]);
    expect(lines()).toEqual([
      ['sheet res', '', true],
      ['res-files', 'Not saved: gone', false],
    ]);
    picture?.click();
    await settle();
    expect(lines()).toEqual([
      ['sheet res', 'Not saved: gone', false],
      ['res-files', 'Not saved: gone', false],
    ]);
    expect([picture?.className, record?.className]).toEqual(['chip file', 'chip file']);
  });

  it('tells two records of one reply apart by their files’ stems; one record alone reads "recipe"', async () => {
    // The walkthrough of 2026-12-07, view 8: the draft and the critic's edit, each with its record.
    const { root } = await onResult({ history: EDITED });
    expect(chips(root).map((c) => [...shape(c), c.textContent, c.children.map(shape)])).toEqual([
      ['BUTTON', 'chip file', 'b1.png', [['I', 'ico ico-image']]],
      ['BUTTON', 'chip file', 'recipe b1', [['I', 'ico ico-json']]],
      ['BUTTON', 'chip file', 'b1e.png', [['I', 'ico ico-image']]],
      ['BUTTON', 'chip file', 'recipe b1e', [['I', 'ico ico-json']]],
    ]);
    // Each still named first by what it shows (R7; WCAG 2.5.3).
    expect(chips(root).map(name)).toEqual([
      ['b1.png, 1.4 MB, download', 'b1.png, 1.4 MB, download'],
      ['recipe b1, b1.json, 2 KB, download', 'recipe b1, b1.json, 2 KB, download'],
      ['b1e.png, 1.5 MB, download', 'b1e.png, 1.5 MB, download'],
      ['recipe b1e, b1e.json, 2 KB, download', 'recipe b1e, b1e.json, 2 KB, download'],
    ]);
    const plain = await onResult({
      history: history(() => ({ text: STUDIO_REPLY, files: [B1_PNG, B1E_PNG, B1_JSON] })),
    });
    expect(chips(plain.root).map((c) => c.textContent)).toEqual(['b1.png', 'b1e.png', 'recipe']);
    // A reply drawn as its lines (no listed rung) tells them apart the same way.
    const lines = await onResult({
      history: history(() => ({ text: 'Done.', files: [B1_PNG, B1_JSON, B1E_PNG, B1E_JSON] })),
    });
    expect(chips(lines.root).map((c) => c.textContent)).toEqual(['b1.png', 'recipe b1', 'b1e.png', 'recipe b1e']);
  });

  it('where the host has no save, each chip is a named picture, not a button', async () => {
    const { root } = await onResult({ save: null });
    expect(chips(root).map((c) => [...shape(c), c.getAttribute('role'), ...name(c)])).toEqual([
      ['SPAN', 'chip file', 'img', 'b1.png, 5 KB', 'b1.png, 5 KB'],
      ['SPAN', 'chip file', 'img', 'recipe, b1.json, 2 KB', 'recipe, b1.json, 2 KB'],
    ]);
  });
});

describe('model and time as pills (low-text-round R8)', () => {
  it('holds the rung with its maker’s dot, the seconds beside a clock, and the verdict, the pills named by the whole sentence', async () => {
    const { root } = await onResult();
    expect(
      one(root, 'res-row').children.map((c) => [...shape(c), c.textContent, c.getAttribute('role'), ...name(c)]),
    ).toEqual([
      ['SPAN', 'pill model', 'hidream-i1-fast', 'img', MADE_WORDS, MADE_WORDS],
      ['SPAN', 'pill clock', '89 s', 'img', MADE_WORDS, MADE_WORDS],
      [
        'SPAN',
        'res-verdict accept',
        'Accepted',
        'img',
        'The critic accepted it: a blue ceramic mug on a plain table, one handle.',
        'The critic accepted it: a blue ceramic mug on a plain table, one handle.',
      ],
    ]);
    expect(one(root, 'clock').children.map((i) => [...shape(i), i.getAttribute('aria-hidden')])).toEqual([
      ['I', 'ico ico-clock', 'true'],
    ]);
    expect([result(root).byClass('res-chip').length, shownText(result(root)).includes(' steps · ')]).toEqual([
      0,
      false,
    ]);
    // This roster has no artist, so the dot has no colour of its own; with one, it is the artist's.
    expect(one(root, 'model').style.getPropertyValue('--c')).toBe('');
    const team = await open({ run: ARTIST_RUN_UP, history: asHistory(ARTIST_GENERATION) });
    team.win.go('#result');
    const colour = one(team.root, 'model').style.getPropertyValue('--c');
    const artist = result(team.root)
      .byClass('made-step')
      .find((step) => step.byTag('b')[0]?.textContent === 'artist')
      ?.byClass('agent-dot')[0]
      ?.style.getPropertyValue('--c');
    expect([colour === '', colour === artist]).toEqual([false, true]);
  });

  it('says the steps in "How it was made", on the artist’s step whose call names the rung, and on no other', async () => {
    const models = (root: AppElement): readonly (readonly string[])[] =>
      result(root)
        .byClass('made-step')
        .map((step) => step.byClass('made-model').map((m) => m.textContent));
    const chat = ['qwen3-vl-8b-instruct-q4_k_m'];
    const live = await open({ run: ARTIST_RUN_UP, afterSay: ARTIST_GENERATION });
    const field = live.root.byTag('textarea')[0];
    if (field === undefined) throw new Error('no field');
    field.value = 'a blue mug';
    live.root
      .byTag('button')
      .find((b) => b.textContent === 'Generate')
      ?.click();
    await settle();
    expect(live.win.location.hash).toBe('#result');
    // Analyst, writer, the artist's generate, critic, the artist's finish, the director's reply.
    expect(models(live.root)).toEqual([chat, chat, ['hidream-i1-fast', '16 steps'], chat, [], []]);
    // A history holds no call: no step names the rung, and the steps are in the pills' name alone.
    const rejoined = await open({ run: ARTIST_RUN_UP, history: asHistory(ARTIST_GENERATION) });
    rejoined.win.go('#result');
    expect(models(rejoined.root)).toEqual([[], [], [], [], [], []]);
    expect(one(rejoined.root, 'model').getAttribute('aria-label')).toBe(
      'Made with hidream-i1-fast, 16 steps, 89 seconds, about 33.4 GiB of memory',
    );
    expect(REPLY_TEXT).toContain('(16 steps)');
  });
});

describe('headings for the outline only (low-text-round R9)', () => {
  it('keeps the three headings for a screen reader and shows none', async () => {
    const { root } = await onResult({
      history: [...TWO_RESULTS.slice(0, STUDIO.length - 1), ...EDITED.slice(-1), ...TWO_RESULTS.slice(STUDIO.length)],
    });
    expect(
      result(root)
        .byTag('h2')
        .map((h) => [h.textContent, h.className]),
    ).toEqual([
      ['How it was made', 'asha-sr'],
      ['Past images', 'asha-sr'],
    ]);
    const along = await onResult({ history: EDITED });
    expect(
      result(along.root)
        .byTag('h2')
        .map((h) => [h.textContent, h.className]),
    ).toEqual([
      ['Along the way', 'asha-sr'],
      ['How it was made', 'asha-sr'],
      ['Past images', 'asha-sr'],
    ]);
    const shown = shownText(result(along.root));
    expect(
      ['Along the way', 'How it was made', 'Past images', 'Files'].filter((words) => shown.includes(words)),
    ).toEqual([]);
  });

  it('a picture drawn along the way shows no name or size: both are its name, and its Download is an icon', async () => {
    const page = await onResult({ history: EDITED });
    const strip = one(page.root, 'res-strip');
    expect([strip.getAttribute('role'), strip.getAttribute('aria-label')]).toEqual(['list', 'Along the way']);
    expect(strip.children.map((f) => [...shape(f), f.getAttribute('role'), ...name(f), f.children.map(shape)])).toEqual(
      [
        [
          'FIGURE',
          'res-along',
          'listitem',
          'b1.png, 1.4 MB',
          'b1.png, 1.4 MB',
          [
            ['DIV', 'pic lazy'],
            ['BUTTON', 'icon-btn'],
            ['P', 'notice dl-said'],
          ],
        ],
      ],
    );
    expect(result(page.root).byTag('figcaption')).toEqual([]);
    const download = strip.byClass('icon-btn')[0];
    expect(name(download)).toEqual(['Download', 'Download']);
    download?.click();
    await settle();
    expect(page.log).toEqual([['save', B1_PNG]]);
    // The result's own picture is the last, b1e.png: its Download saves that one.
    act(page.root, 'Download').click();
    await settle();
    expect(page.log.at(-1)).toEqual(['save', B1E_PNG]);
  });
});

describe('past images: ghost tiles, a pencil, the name on hover (low-text-round R10)', () => {
  it('with no image draws three ghost tiles no screen reader meets, and says so to one alone', async () => {
    const { root, win } = await open();
    for (const [hash, viewName] of [
      ['#home', 'home'],
      ['#result', 'result'],
    ] as const) {
      win.go(hash);
      const [grid] = view(root, viewName).byClass('hist-grid');
      expect(grid?.children.map((c) => [...shape(c), c.getAttribute('aria-hidden'), c.textContent])).toEqual([
        ['DIV', 'ph ghost', 'true', ''],
        ['DIV', 'ph ghost', 'true', ''],
        ['DIV', 'ph ghost', 'true', ''],
        ['P', 'asha-sr', null, 'No images yet.'],
      ]);
      expect(shownText(grid as AppElement)).toBe('');
    }
    expect(root.textContent.includes('They appear here as the team makes them')).toBe(false);
    expect(shownText(result(root))).toBe('ResultsNothing made yet.');
  });

  it('draws an image as its picture alone, its name and size the opener’s tooltip; Results offers no Edit on a tile', async () => {
    const { root } = await onResult({ history: TWO_RESULTS });
    const tiles = result(root).byClass('hist');
    expect(tiles.map((t) => [...shape(t), t.children.map(shape)])).toEqual([
      ['FIGURE', 'ph hist', [['DIV', 'pic-open']]],
    ]);
    const opener = tiles[0]?.byClass('pic-zoom')[0];
    expect([opener?.getAttribute('aria-label'), opener?.getAttribute('title')]).toEqual([
      'Open b1.png',
      'b1.png, 5 KB',
    ]);
    expect(root.byTag('figcaption')).toEqual([]);
  });

  it('on New puts a pencil on each tile, named Edit and the picture’s name, which makes it the composer’s source', async () => {
    const page = await open({ history: TWO_RESULTS });
    const tiles = view(page.root, 'home').byClass('hist');
    expect(tiles.map((t) => t.children.map((c) => [...shape(c), c.getAttribute('aria-label'), c.textContent]))).toEqual(
      [
        [
          ['DIV', 'pic-open', null, ''],
          ['BUTTON', 'icon-btn hist-edit', 'Edit b1e.png', ''],
        ],
        [
          ['DIV', 'pic-open', null, ''],
          ['BUTTON', 'icon-btn hist-edit', 'Edit b1.png', ''],
        ],
      ],
    );
    const pencil = tiles[1]?.byClass('hist-edit')[0];
    expect([pencil?.getAttribute('title'), pencil?.children.map(shape)]).toEqual([
      'Edit b1.png',
      [['I', 'ico ico-edit']],
    ]);
    expect(shownText(view(page.root, 'home')).includes('Edit b1.png')).toBe(false);
    pencil?.click();
    expect(page.root.byClass('cmp-picked')[0]?.byClass('attach-name')[0]?.textContent).toBe('b1.png');
  });
});
