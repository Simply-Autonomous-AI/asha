// The Results view, Mock B v4's `#result` scoped to images (docs/plans/applications.md, Version 1, "The page", R72):
// the newest reply's image, shown by the host, and its files; how it was made; and the past images. The past-images
// grid is shared with the New view. Version 1.4 (R110 to R113): the final picture, its last; the pictures drawn along
// the way as a strip, each read only when it comes into view and each with its Download.
// Since image-generation R43 (the owner, 2026-12-06): a picture pressed opens full screen (viewer.ts); a request for
// another sends the request again with what it asks for added (reply.ts, `askAgain`), never its own label alone; "How
// it was made" is the numbered steps that occurred, each a closed disclosure; and a request at work is said by a pill.
// Since the low-text round (docs/plans/low-text-round.md R3 to R10; the owner, 2026-12-06: "The A mocks are the best
// for showing model names as pills"): one row of actions under the picture (Download, Edit and Share as icons, then
// Faster, Better and Models); the models as a sheet of pills behind Models, each with the time the reply's own line
// gives; how the request was read as a tag on the picture; who sent it as a button and a time pill; the files as
// chips; the rung and its seconds as pills; and the headings kept for a screen reader's outline alone. A reply's card
// is made once and updated in place, so a redraw moves no focus and closes nothing a person opened. A reply whose rung
// line names no listed rung is shown as its lines, as before.

import type { ActivityModel, Artifact, Request } from '../../../src/app-kit/activity.js';
import { STAGES, madeSteps, newestResult, pastImages, type MadeStep } from './board.js';
import { NO_SAY, button, dot, el, iconButton, isRecord, show, sizeWords, statePill, type PageContext } from './dom.js';
import { madeWords, readKind, sheetOf, type SheetModel } from './models.js';
import { ASK_PART, askAgain, fromUpload, replyParts, type Made, type ReplyParts } from './reply.js';
import { titleOf } from './sender.js';

/** The words of the result's card. Those a control is named by are never shown: they are its name and its tooltip. */
const RESULT_WORDS = {
  whole: 'The whole reply',
  along: 'Along the way',
  made: 'How it was made',
  past: 'Past images',
  input: 'Input',
  output: 'Output',
  /** A step whose answer this page does not hold, of a request that is over. */
  noOutput: 'No output reached this page.',
  /** The empty grid, to a screen reader: a sighted person sees its ghost tiles. */
  none: 'No images yet.',
  nothing: 'Nothing made yet.',
  picture: 'Picture',
  edit: 'Edit',
  models: 'Models',
  files: 'Files',
} as const;

/** How many ghost tiles the empty grid draws (R10). */
const GHOSTS = 3;

/** An icon beside words, or in a mark with a name: the stylesheet's drawing alone, never read out. */
function icon(doc: Document, name: string): HTMLElement {
  const node = el(doc, 'i', `ico ico-${name}`);
  node.setAttribute('aria-hidden', 'true');
  return node;
}

/** Names an element: what a screen reader says, and the same words as its tooltip. */
function named(node: HTMLElement, name: string): void {
  node.setAttribute('aria-label', name);
  node.setAttribute('title', name);
}

/** A file's name and size, as a picture with no caption is named. */
const fileWords = (image: Artifact): string => `${image.file.name}, ${sizeWords(image.file.size)}`;

/**
 * The grid of past images (R10): each its picture alone, pressed to open it full screen (R43 (e)), its name and size
 * the opener's tooltip; and a pencil at the tile's top right where `onEdit` is given. With none, three ghost tiles a
 * screen reader does not meet, and the words for it alone. Results leaves out the image it shows above (the
 * walkthrough of 2026-12-06), so the host still shows each file once until it is opened.
 */
export function pastGrid(
  ctx: PageContext,
  slot: string,
  images: readonly Artifact[],
  onEdit: ((image: Artifact) => void) | null,
): readonly HTMLElement[] {
  const { doc } = ctx;
  if (images.length === 0) {
    const ghosts = Array.from({ length: GHOSTS }, () => {
      const ghost = el(doc, 'div', 'ph ghost');
      ghost.setAttribute('aria-hidden', 'true');
      return ghost;
    });
    return [...ghosts, el(doc, 'p', 'asha-sr', RESULT_WORDS.none)];
  }
  return images.map((image) => {
    const figure = el(doc, 'figure', 'ph hist');
    figure.append(ctx.zoom(slot, image, ctx.picture(slot, image.file)));
    if (onEdit !== null) {
      const pencil = iconButton(doc, 'edit', `${RESULT_WORDS.edit} ${image.file.name}`, () => {
        onEdit(image);
      });
      pencil.classList.toggle('hist-edit', true);
      figure.append(pencil);
    }
    return figure;
  });
}

/** The member who draws, as the board's Draw stage names it. */
const ARTIST = STAGES.find((stage) => stage.id === 'draw')?.member ?? '';
// Runs of white space, which part an answer's words: accepts " " and "\n\t"; rejects "a".
// Tester: https://regex101.com/?regex=%5Cs%2B&testString=drew%20b1%20generate%3Dz-image&flags=g
const SPACES = /\s+/;

/** The two requests every reply offers beside its models: its word, its icon, what it adds, and its name in full. */
const ASKS = [
  { label: 'Faster', icon: 'bolt', part: ASK_PART.faster, detail: 'The same request, quicker, on a faster model' },
  {
    label: 'Better',
    icon: 'gem',
    part: ASK_PART.higher,
    detail: 'The same request, at higher quality, on a better model',
  },
] as const;

/** What the Results view is handed: send a request, as Start sends one, then show #run. */
export interface ResultActions {
  readonly retry: (text: string) => void;
  /** Whether a start is under way. */
  readonly busy: () => boolean;
  /** Whether this page sent the conversation's request with an upload attached. */
  readonly uploaded: (conversation: string) => boolean;
}

const VERDICT_WORDS = {
  accept: { label: 'Accepted', said: 'The critic accepted it' },
  revise: { label: 'Revised', said: 'The critic asked for a change' },
} as const;

/** The critic's verdict as a badge, its SEEN sentence in its name. */
function verdictBadge(doc: Document, parts: ReplyParts): readonly HTMLElement[] {
  if (parts.verdict === null) return [];
  const words = VERDICT_WORDS[parts.verdict];
  const said = parts.seen === null || parts.seen === '' ? `${words.said}.` : `${words.said}: ${parts.seen}`;
  const badge = el(doc, 'span', `res-verdict ${parts.verdict}`);
  badge.setAttribute('role', 'img');
  named(badge, said);
  const mark = el(doc, 'i', 'mark');
  mark.setAttribute('aria-hidden', 'true');
  badge.append(mark, el(doc, 'span', '', words.label));
  return [badge];
}

/** R8: the rung as a pill with its maker's dot, and its seconds beside a clock; both named by the whole sentence. */
function madePills(doc: Document, made: Made): { readonly model: HTMLElement; readonly clock: HTMLElement } {
  const said = madeWords(made);
  const model = el(doc, 'span', 'pill model', made.model);
  const clock = el(doc, 'span', 'pill clock');
  clock.append(icon(doc, 'clock'), `${String(made.seconds)} s`);
  for (const pill of [model, clock]) {
    pill.setAttribute('role', 'img');
    named(pill, said);
  }
  return { model, clock };
}

/** R5: how the request was read, as a tag for the picture: an icon and one word, named by the whole line. */
function readTag(doc: Document, readAs: string | null): readonly HTMLElement[] {
  const kind = readKind(readAs);
  if (readAs === null || kind === null) return [];
  const tag = el(doc, 'span', 'tag');
  tag.setAttribute('data-read', kind);
  tag.setAttribute('role', 'img');
  named(tag, readAs);
  tag.append(icon(doc, kind), kind);
  return [tag];
}

/** R4 (b): a model's meter, a clock, its time in words and a bar; none for a rung whose line gave no time. */
function meter(doc: Document, model: SheetModel): readonly HTMLElement[] {
  if (model.words === null || model.width === null) return [];
  const node = el(doc, 'span', 'mt');
  const bar = el(doc, 'span', 'mbar');
  bar.style.setProperty('--w', String(model.width));
  node.append(icon(doc, 'clock'), model.words, bar);
  return [node];
}

export interface ResultView {
  readonly element: HTMLElement;
  readonly update: (model: ActivityModel) => void;
}

/** What `newestResult` gives: a request with a reply, its final picture and the pictures before it. */
type Newest = NonNullable<ReturnType<typeof newestResult>>;

/** One reply's card (R3): its parts, made once, and what a later model changes in them. */
interface Card {
  /** The reply and what was read from it: a card is made again only when this changes. */
  readonly key: string;
  readonly nodes: readonly HTMLElement[];
  readonly update: (model: ActivityModel) => void;
}

/** The view, drawn again from each model while it is shown. */
export function createResult(ctx: PageContext, actions: ResultActions): ResultView {
  const { doc } = ctx;
  /** The reply whose whole text is open, and the reply whose model sheet is: each stays so through a redraw. */
  let opened = '';
  let sheetFor = '';
  /** The card shown, and the reply the headline's sender and time are of. */
  let card: Card | null = null;
  let sentFor: string | null = null;
  /** The steps of "How it was made" that are open, each `<reply>/<n>`, so a redraw keeps them open. */
  const openSteps = new Set<string>();
  const element = el(doc, 'section', 'view');
  element.setAttribute('data-view', 'result');
  const headline = el(doc, 'div', 'headline');
  const title = el(doc, 'h1', '', 'Results');
  // The request's prompt, whole and as written, under its title (R46); it describes the title to a screen reader.
  const line = el(doc, 'pre', 'req-text');
  line.setAttribute('id', 'result-prompt');
  // Laid out by the prompt's own first strong character, so a right-to-left prompt reads as written.
  line.setAttribute('dir', 'auto');
  headline.append(title, line);
  // The newest request when it stopped with no reply: its words and one word of state (R43 (a)).
  const last = el(doc, 'p', 'res-last');
  last.setAttribute('role', 'status');
  const lastText = el(doc, 'span', 'req-text');
  last.append(lastText, statePill(doc, 'stopped'));
  show(last, false);
  const two = el(doc, 'div', 'two');
  const result = el(doc, 'div', 'sheet res');
  const made = el(doc, 'div', 'sheet');
  const madeList = el(doc, 'ol', 'made');
  // R9: the headings are the outline's, for a screen reader; none is shown.
  made.append(el(doc, 'h2', 'asha-sr', RESULT_WORDS.made), madeList);
  two.append(result, made);
  const pastHead = el(doc, 'div', 'headline');
  pastHead.append(el(doc, 'h2', 'asha-sr', RESULT_WORDS.past));
  const grid = el(doc, 'div', 'hist-grid');
  element.append(last, headline, two, pastHead, grid);

  /** Whether a request is at work, here or anywhere: the requests for another wait for it. */
  const working = (model: ActivityModel): boolean =>
    actions.busy() || model.requests.some((r) => r.state === 'working' || r.state === 'waiting');

  /**
   * R6, R2 (a): who sent the request, as a button with its words behind a press, and when, as a pill: made once a
   * reply and kept, so the words a person opened stay open; none with nothing made.
   */
  function sender(request: Request | null): void {
    const key = request?.reply?.id ?? null;
    if (key === sentFor) return;
    sentFor = key;
    if (request === null) {
      headline.replaceChildren(title, line);
      return;
    }
    const who = ctx.who(request);
    const when = ctx.clock(request);
    headline.replaceChildren(title, who.button, who.said, ...(when === null ? [] : [when]), line);
  }

  /** R3: Faster or Better, a button with an icon and a word, named by what it does. */
  function askButton(ask: (typeof ASKS)[number], request: Request): HTMLButtonElement {
    const control = button(doc, 'btn ask', '', () => {
      actions.retry(askAgain(request.text, ask.part));
    });
    named(control, ask.detail);
    control.append(icon(doc, ask.icon), ask.label);
    return control;
  }

  /**
   * R4 (b): a model's pill. The rung that made the picture is marked and is no button; every other sends the request
   * again with that rung named (R43 (f)) and is named by what it shows, its id and its time, then its line's words: the
   * name said begins with the words read (WCAG 2.5.3, found by axe in a browser, low-text-round A10), which a space
   * between the id and the time keeps two words. A rung that does not fit this machine is marked so, and still sends.
   */
  function modelPill(model: SheetModel, request: Request): HTMLElement {
    const send = (): void => {
      actions.retry(askAgain(request.text, ASK_PART.model(model.id)));
    };
    const pill = model.current ? el(doc, 'span', 'mc cur') : button(doc, 'mc', '', send);
    if (model.current) {
      // A span with no role is said by no screen reader, nor is its `aria-current`: as a picture it is said by its name,
      // how it made the picture (short review 2026-12-06, P2 L5).
      pill.setAttribute('role', 'img');
      pill.setAttribute('aria-current', 'true');
      named(pill, model.detail);
    } else named(pill, `${[model.id, ...(model.words === null ? [] : [model.words])].join(' ')}: ${model.detail}`);
    if (!model.fits) pill.setAttribute('data-fit', 'no');
    pill.append(model.id, ...meter(doc, model).flatMap((each) => [' ', each]));
    return pill;
  }

  /**
   * R4: Models and its sheet. Models pressed shows the sheet; pressed again, or Escape on it or inside the sheet (focus
   * then returns to Models), hides it. It opens open for the reply a person opened it on.
   */
  function modelSheet(
    models: readonly SheetModel[],
    request: Request,
  ): { readonly toggle: HTMLButtonElement; readonly sheet: HTMLElement } {
    const key = request.reply?.id ?? '';
    const sheet = el(doc, 'div', 'pop models');
    sheet.setAttribute('id', 'asha-models');
    sheet.setAttribute('role', 'group');
    named(sheet, RESULT_WORDS.models);
    sheet.append(...models.map((model) => modelPill(model, request)));
    let showing = false;
    const open = (shown: boolean): void => {
      showing = shown;
      if (shown) sheetFor = key;
      else if (sheetFor === key) sheetFor = '';
      toggle.setAttribute('aria-expanded', String(shown));
      show(sheet, shown);
    };
    const toggle = iconButton(doc, 'grid', RESULT_WORDS.models, () => {
      open(!showing);
    });
    toggle.setAttribute('aria-controls', 'asha-models');
    toggle.addEventListener('keydown', (event: KeyboardEvent) => {
      if (event.key === 'Escape' && showing) open(false);
    });
    sheet.addEventListener('keydown', (event: KeyboardEvent) => {
      if (event.key !== 'Escape') return;
      open(false);
      toggle.focus();
    });
    open(sheetFor === key);
    return { toggle, sheet };
  }

  /** The whole reply behind a disclosure, closed until opened, as given. */
  function whole(request: Request, text: string): readonly HTMLElement[] {
    const key = request.reply?.id ?? '';
    const toggle = el(doc, 'button', 'res-more');
    toggle.setAttribute('type', 'button');
    toggle.setAttribute('aria-controls', 'asha-reply-whole');
    const glyph = el(doc, 'span', 'res-glyph', 'ⓘ');
    glyph.setAttribute('aria-hidden', 'true');
    toggle.append(glyph, el(doc, 'span', '', RESULT_WORDS.whole));
    const panel = el(doc, 'div', 'res-whole', text);
    panel.setAttribute('id', 'asha-reply-whole');
    const draw = (): void => {
      toggle.setAttribute('aria-expanded', String(opened === key));
      show(panel, opened === key);
    };
    toggle.addEventListener('click', () => {
      opened = opened === key ? '' : key;
      draw();
    });
    draw();
    return [toggle, panel];
  }

  /**
   * R110, R111, R9: the pictures drawn before the final one, in order, small, each read once it comes into view; none
   * shows a name or size, which are its name; each has its Download as an icon, and the line its failed save is said on.
   */
  function strip(along: readonly Artifact[]): readonly HTMLElement[] {
    if (along.length === 0) return [];
    const row = el(doc, 'div', 'res-strip');
    row.setAttribute('role', 'list');
    row.setAttribute('aria-label', RESULT_WORDS.along);
    row.append(
      ...along.map((each) => {
        const figure = el(doc, 'figure', 'res-along');
        figure.setAttribute('role', 'listitem');
        named(figure, fileWords(each));
        figure.append(ctx.picture('along', each.file, true), ...ctx.download(each.file, 'icon'), ctx.said(each.file));
        return figure;
      }),
    );
    return [el(doc, 'h2', 'asha-sr', RESULT_WORDS.along), row];
  }

  /**
   * R7: a chip a file of the reply, in a named group. A file whose failed save has no line elsewhere on the card (a
   * record's) has its line here, after the chips; `placed` are the lines the card already holds. Where the reply has
   * more than one record, each reads its file's stem after `recipe`, so they are told apart without a pointer.
   */
  function fileChips(request: Request, placed: ReadonlySet<HTMLElement>): HTMLElement {
    const files = request.reply?.files ?? [];
    const group = el(doc, 'div', 'res-files');
    group.setAttribute('role', 'group');
    named(group, RESULT_WORDS.files);
    const lines = [...new Set(files.map((file) => ctx.said(file)))].filter((said) => !placed.has(said));
    const form = files.filter((file) => isRecord(file)).length > 1 ? 'chip-stem' : 'chip';
    group.append(...files.flatMap((file) => ctx.download(file, form)), ...lines);
    return group;
  }

  /** R3: the picture's own three, Download (where the host saves), Edit and Share, as icon buttons. */
  function pictureActs(image: Artifact | null): readonly HTMLElement[] {
    if (image === null) return [];
    const edit = iconButton(doc, 'edit', RESULT_WORDS.edit, () => {
      ctx.edit(image);
    });
    return [...ctx.download(image.file, 'icon'), edit, ctx.share(image, ctx.picture('result', image.file))];
  }

  /** The picture in its wrapper, pressed to open it full screen, with the tag of how the request was read (R5). */
  function pictureOf(image: Artifact | null, readAs: string | null): readonly HTMLElement[] {
    if (image === null) return [];
    const wrap = ctx.zoom('result', image, ctx.picture('result', image.file));
    wrap.append(...readTag(doc, readAs));
    return [wrap];
  }

  /** The row of actions (R3), `role="group"`; null when it would hold nothing. */
  function actsRow(controls: readonly HTMLElement[]): readonly HTMLElement[] {
    if (controls.length === 0) return [];
    const acts = el(doc, 'div', 'res-acts');
    acts.setAttribute('role', 'group');
    named(acts, RESULT_WORDS.picture);
    acts.append(...controls);
    return [acts];
  }

  /** A reply whose rung line names no listed rung: its lines as given, the picture's own actions and the chips. */
  function plainCard(key: string, newest: Newest): Card {
    const { request, image, along } = newest;
    const lines = el(doc, 'div', 'res-say');
    lines.append(...(request.reply?.text ?? '').split('\n').map((words) => el(doc, 'p', '', words)));
    const said = image === null ? [] : [ctx.said(image.file)];
    const before = strip(along);
    const placed = new Set([...said, ...along.map((each) => ctx.said(each.file))]);
    return {
      key,
      nodes: [
        ...pictureOf(image, null),
        ...actsRow(pictureActs(image)),
        ...said,
        lines,
        fileChips(request, placed),
        ...before,
      ],
      update: () => undefined,
    };
  }

  /**
   * R3: a reply's card, its children in the requirement's order: the picture with its tag; the row of actions; the
   * line a failed save or share is said on; the pills; the model sheet; the reply's other lines; the file chips; the
   * pictures along the way; and the whole reply. Faster, Better and Models are absent for a result whose source was
   * an upload (a request for another sends words, and the picture would not go: R44 (e), CR-M2), and off where the
   * page may not send, which is said, and while a request is at work, which a pill in the row says.
   */
  function replyCard(
    key: string,
    newest: Newest,
    parts: ReplyParts & { readonly made: Made },
    tools: ActivityModel['run']['tools'],
  ): Card {
    const { request, image, along } = newest;
    const canSay = ctx.can('channels.say');
    const models = sheetOf(parts, tools);
    const again = !fromUpload(parts) && !actions.uploaded(request.conversation);
    const asks = again ? ASKS.map((ask) => askButton(ask, request)) : [];
    const sheet = again && models.length > 0 ? modelSheet(models, request) : null;
    const own = pictureActs(image);
    const others = [...asks, ...(sheet === null ? [] : [sheet.toggle])];
    const rule = own.length > 0 && others.length > 0 ? [el(doc, 'span', 'sep')] : [];
    const acts = actsRow([...own, ...rule, ...others]);
    const pills = madePills(doc, parts.made);
    const row = el(doc, 'div', 'res-row');
    row.append(pills.model, pills.clock, ...verdictBadge(doc, parts));
    const said = image === null ? [] : [ctx.said(image.file)];
    const before = strip(along);
    const placed = new Set([...said, ...along.map((each) => ctx.said(each.file))]);
    const running = statePill(doc, 'running');
    running.setAttribute('role', 'status');
    /** Every control that sends a request: off together. */
    const senders = [...others, ...(sheet?.sheet.getElementsByTagName('button') ?? [])];
    return {
      key,
      nodes: [
        ...pictureOf(image, parts.readAs),
        ...acts,
        ...said,
        row,
        ...(sheet === null ? [] : [sheet.sheet]),
        ...(again && !canSay ? [el(doc, 'p', 'notice', NO_SAY)] : []),
        ...parts.rest.map((words) => el(doc, 'p', 'notice', words)),
        fileChips(request, placed),
        ...before,
        ...whole(request, request.reply?.text ?? ''),
      ],
      update(model: ActivityModel): void {
        const busy = working(model);
        for (const control of senders) control.disabled = !canSay || busy;
        // The pill is in the row only while a request the page could send is at work.
        const pill = again && canSay && busy;
        if (pill && running.parentNode === null) acts[0]?.append(running);
        else if (!pill) running.remove();
        // The rung's dot is its maker's colour, once the roster holds the artist.
        const colour = model.agents.find((agent) => agent.member === ARTIST)?.colour;
        if (colour !== undefined) pills.model.style.setProperty('--c', colour);
      },
    };
  }

  /** The card of `newest`: the one kept while its reply and what is read from it are the same, else a new one. */
  function cardOf(model: ActivityModel, newest: Newest): Card {
    const parts = replyParts(newest.request.reply?.text ?? '', model.run.tools);
    const { made: rung } = parts;
    const key = [
      newest.request.reply?.id ?? '',
      newest.image?.key ?? '',
      rung?.model ?? '',
      ...sheetOf(parts, model.run.tools).map((each) => each.id),
    ].join('\n');
    if (card?.key === key) return card;
    return rung === null ? plainCard(key, newest) : replyCard(key, newest, { ...parts, made: rung }, model.run.tools);
  }

  /** A labelled block of a step: its key, then its text as given. */
  function block(key: string, text: string): readonly HTMLElement[] {
    return [el(doc, 'p', 'made-k', key), el(doc, 'div', 'made-text', text)];
  }

  /** The pictures of the reply a member's answer names by their stem: `drew b1 …` names b1.png. */
  function drawn(step: MadeStep, images: readonly Artifact[]): readonly Artifact[] {
    if (step.member !== ARTIST || step.output === null) return [];
    const words = new Set(step.output.split(SPACES));
    return images.filter((image) => words.has(image.file.name.slice(0, image.file.name.lastIndexOf('.'))));
  }

  /**
   * R43 (h): one numbered step, a disclosure closed until opened: its number, its member's dot and name and its
   * stage; in it what the member was sent, and what it answered, with the models it ran on and, for the artist, the
   * picture it drew, small and read only once seen.
   */
  function madeStep(
    step: MadeStep,
    n: number,
    request: Request,
    images: readonly Artifact[],
    rung: Made | null,
  ): HTMLElement {
    const key = `${request.reply?.id ?? ''}/${String(n)}`;
    const item = el(doc, 'li', 'made-step');
    const details = el(doc, 'details');
    if (openSteps.has(key)) details.setAttribute('open', '');
    details.addEventListener('toggle', () => {
      if (details.getAttribute('open') !== null) openSteps.add(key);
      else openSteps.delete(key);
    });
    const summary = el(doc, 'summary');
    summary.append(
      el(doc, 'span', 'made-n', String(n)),
      dot(doc, step.colour),
      el(doc, 'b', '', step.member),
      el(doc, 'small', '', step.title),
    );
    const output = el(doc, 'div', 'made-io');
    output.append(...block(RESULT_WORDS.output, step.output ?? RESULT_WORDS.noOutput));
    if (step.models.length > 0) {
      const models = el(doc, 'p', 'made-models');
      models.append(...step.models.map((id) => el(doc, 'span', 'made-model', id)));
      // R8: the rung's steps, on the artist's step whose call the server named that rung for, and on no other.
      if (rung !== null && step.member === ARTIST && step.models.includes(rung.model))
        models.append(el(doc, 'span', 'made-model', `${String(rung.steps)} steps`));
      output.append(models);
    }
    output.append(...drawn(step, images).map((image) => ctx.picture(`made-${String(n)}`, image.file, true)));
    const input = el(doc, 'div', 'made-io');
    input.append(...block(RESULT_WORDS.input, step.input));
    details.append(summary, input, output);
    item.append(details);
    return item;
  }

  return {
    element,
    update(model: ActivityModel): void {
      const latest = model.requests.at(-1);
      const stopped = latest !== undefined && latest.state === 'failed' && latest.reply === null;
      lastText.textContent = stopped ? latest.text : '';
      show(last, stopped);
      const newest = newestResult(model);
      if (newest === null) {
        title.textContent = 'Results';
        title.removeAttribute('aria-describedby');
        show(line, false);
        sender(null);
        card = null;
        result.replaceChildren(el(doc, 'p', 'notice', RESULT_WORDS.nothing));
        madeList.replaceChildren();
        show(made, false);
        // Past images and its grid are as made, shown: a done request never goes, so nothing made follows no hidden
        // state (short review L3).
        grid.replaceChildren(...pastGrid(ctx, 'past', pastImages(model), null));
        return;
      }
      const { request, image, along } = newest;
      // A prompt of no words has no title: the picture's name heads it, or the reply's (short review 2026-12-06 L1),
      // and no empty prompt is shown or describes it.
      const named = titleOf(request.text);
      title.textContent = named === '' ? (image?.file.name ?? 'The reply') : named;
      if (named === '') title.removeAttribute('aria-describedby');
      else title.setAttribute('aria-describedby', 'result-prompt');
      line.textContent = request.text;
      show(line, named !== '');
      sender(request);
      // The card's parts are put in the page only when the card is another: a redraw of the same reply moves nothing,
      // so a focused control keeps the focus (R3).
      const next = cardOf(model, newest);
      if (next !== card) result.replaceChildren(...next.nodes);
      card = next;
      card.update(model);
      const { made: rung } = replyParts(request.reply?.text ?? '', model.run.tools);
      const images = image === null ? along : [...along, image];
      show(made, true);
      madeList.replaceChildren(
        ...madeSteps(model, request).map((step, n) => madeStep(step, n + 1, request, images, rung)),
      );
      // The earlier pictures alone: the one shown above is not listed again, and with no other there is no list.
      const earlier = pastImages(model).filter((past) => past.key !== image?.key);
      show(pastHead, earlier.length > 0);
      show(grid, earlier.length > 0);
      grid.replaceChildren(...(earlier.length === 0 ? [] : pastGrid(ctx, 'past', earlier, null)));
    },
  };
}
