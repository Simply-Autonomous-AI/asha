// The Running view (docs/plans/archive/applications.md, Version 1, "The page", R71; docs/plans/archive/low-text-round.md R1, R2, the
// owner's pick of 2026-12-06, "Timeline only"): the headline with the newest request's title, its state as a pill, its
// progress as a bar of one segment a step (image-generation R43 (a), (g): no state sentence, no count in words), the
// time it was sent as a pill and, once a request is done, "See the result"; the timeline, the one progress picture, a
// lane a member and a bar a step that began, each bar a button that opens the drawer; the drawer, with that step's
// messages in full and its outputs; and the activity list, the stage's words, for a screen reader alone. Every bar is
// drawn from a message the server sent and placed by the count of its events: nothing here runs on a timer.

import { PERSON, type ActivityModel, type Artifact, type Link } from '../../../src/app-kit/activity.js';
import { createActivityList } from '../../../src/app-kit/list.js';
import { MIN_WIDTH, splitter } from '../../../src/app-kit/split.js';
import { boardOf, progressLabel, progressOf, STAGES, stepLinks, type StageId } from './board.js';
import { button, dot, el, progressBar, setPill, show, sizeWords, statePill, type PageContext } from './dom.js';
import { stepLanes, type StepLane } from './lanes.js';
import { titleOf } from './sender.js';

/** The drawer's left column: its width, in px, where it starts and how far its splitter moves it. */
const DRAWER_PX = 560;
const DRAWER_MAX_PX = 1200;
const DRAWER = { width: DRAWER_PX, min: MIN_WIDTH, max: DRAWER_MAX_PX } as const;

/** The view's heading while nothing has been asked. */
const HEADING = 'Running';
/** The timeline's name, for a screen reader alone (R1 (i)). */
const TIMELINE = 'Who worked when';

export interface RunView {
  readonly element: HTMLElement;
  readonly update: (model: ActivityModel) => void;
}

/** The step the drawer is open on: its request, its stage, and the bar that opened it, by its key (R1 (g)). */
interface Open {
  readonly request: string;
  readonly stage: StageId;
  readonly key: string;
}

/** A lane kept through every redraw: its row and the track its bars lie in. */
interface Row {
  readonly row: HTMLElement;
  readonly track: HTMLElement;
}

/** The time pill now in the headline: the request it is of and the words that name it, so it is made once a request. */
interface When {
  readonly of: string;
  readonly pill: HTMLElement | null;
}

/**
 * Makes `parent`'s children `wanted`, in order, touching no child already in its place: a node put in again would
 * lose the keyboard's focus and start its animation again (R1 (h)).
 */
function keep(parent: HTMLElement, wanted: readonly HTMLElement[]): void {
  [...parent.children]
    .filter((child) => !wanted.some((node) => node === child))
    .forEach((child) => {
      child.remove();
    });
  wanted.forEach((node, n) => {
    const at = parent.children[n] ?? null;
    if (at !== node) parent.insertBefore(node, at);
  });
}

/** The view, drawn again from each model; the drawer stays open on its bar until closed. */
export function createRun(ctx: PageContext): RunView {
  const { doc } = ctx;
  let open: Open | null = null;
  let last: ActivityModel | null = null;

  const element = el(doc, 'section', 'view');
  element.setAttribute('data-view', 'run');
  const headline = el(doc, 'div', 'headline');
  const title = el(doc, 'h1', '', HEADING);
  // The newest request's prompt, whole and as written, under its title (R46); it describes the title to a screen reader.
  const words = el(doc, 'pre', 'req-text');
  words.setAttribute('id', 'run-prompt');
  // Laid out by the prompt's own first strong character, so a right-to-left prompt reads as written.
  words.setAttribute('dir', 'auto');
  show(words, false);
  // The newest request's state in one word, said to a screen reader at each change; and its steps, drawn.
  const state = statePill(doc, 'waiting');
  state.setAttribute('role', 'status');
  const progress = progressBar(doc);
  // There only once there is a result to see (R2 (c)): hidden, never a button that is off.
  const see = button(doc, 'btn', 'See the result', () => {
    ctx.go('result');
  });
  show(see, false);
  headline.append(title, state, progress.element, see, words);
  let when: When = { of: '', pill: null };

  const drawer = el(doc, 'div', 'drawer sheet');
  drawer.setAttribute('role', 'region');
  drawer.setAttribute('aria-label', 'The step’s messages and outputs');
  const drawerHead = el(doc, 'div', 'drawer-head');
  const drawerTitle = el(doc, 'h2');
  const close = button(doc, 'btn quiet', 'Close', shut);
  drawerHead.append(drawerTitle, close);
  const drawerBody = el(doc, 'div', 'drawer-body');
  const said = el(doc, 'div', 'drawer-said');
  const outputs = el(doc, 'div', 'drawer-out');
  const drawerSplit = splitter(doc, {
    orientation: 'vertical',
    label: 'Resize the messages',
    value: DRAWER.width,
    min: DRAWER.min,
    max: DRAWER.max,
    onChange: (value) => {
      said.style.setProperty('flex-basis', `${String(value)}px`);
    },
  });
  said.style.setProperty('flex-basis', `${String(DRAWER.width)}px`);
  drawerBody.append(said, drawerSplit.element, outputs);
  drawer.append(drawerHead, drawerBody);
  show(drawer, false);
  // Escape anywhere in the drawer closes it, as every panel a new control opens does (R15).
  drawer.addEventListener('keydown', (event: KeyboardEvent) => {
    if (event.key === 'Escape') shut();
  });

  // The timeline: named by its heading, which a screen reader alone is given (R1 (i)). It fits its sheet at every
  // width, so it is no stop of the Tab key: its bars are.
  const lanesSheet = el(doc, 'div', 'sheet timeline');
  const lanesTitle = el(doc, 'h2', 'asha-sr', TIMELINE);
  lanesTitle.setAttribute('id', 'asha-lanes-title');
  const lanes = el(doc, 'div', 'lanes');
  lanes.setAttribute('role', 'region');
  lanes.setAttribute('aria-labelledby', 'asha-lanes-title');
  lanesSheet.append(lanesTitle, lanes);
  show(lanesSheet, false);
  /** The request the timeline shows, each member's lane, and each step's bar by its key. */
  let shown = '';
  const rows = new Map<string, Row>();
  const bars = new Map<string, HTMLButtonElement>();
  const list = createActivityList(doc);
  // The kit's list says each member's state in words, a command's step count among them: it is the stage's text for a
  // screen reader (its R67), and here for one alone, the stage and the timeline being what a sighted person reads.
  const listSheet = el(doc, 'div', 'sheet asha-sr');
  listSheet.append(el(doc, 'h2', '', 'The team now'), list.element);
  element.append(headline, lanesSheet, drawer, listSheet);

  /** A member's lane: its colour dot and its name, then the track. */
  function rowOf(lane: StepLane): Row {
    const row = el(doc, 'div', 'lane');
    const name = el(doc, 'span', 'lane-name');
    name.append(dot(doc, lane.colour), el(doc, 'b', '', lane.member));
    const track = el(doc, 'div', 'lane-track');
    row.append(name, track);
    return { row, track };
  }

  /** A step's bar: a button holding its stage's icon, which opens the drawer on that step and, pressed again, closes it. */
  function barOf(request: string, stage: StageId, key: string): HTMLButtonElement {
    const bar = button(doc, 'step-bar', '', () => {
      open = open?.request === request && open.key === key ? null : { request, stage, key };
      redraw();
    });
    bar.addEventListener('keydown', (event: KeyboardEvent) => {
      if (event.key === 'Escape' && open?.request === request && open.key === key) shut();
    });
    const icon = el(doc, 'i', `step-ico step-${stage}`);
    icon.setAttribute('aria-hidden', 'true');
    bar.append(icon);
    return bar;
  }

  /**
   * The timeline of the newest request (R1): each lane and bar still shown is updated where it is, a new one is put
   * after those there, and one no longer in the model is taken away.
   */
  function drawLanes(model: ActivityModel): void {
    const request = model.requests.at(-1)?.conversation ?? '';
    const now = stepLanes(model);
    // Another request's steps: none of the bars is this one's (the entry's own is keyed `reply` for every request).
    if (request !== shown) bars.clear();
    shown = request;
    const keys = new Set(now.flatMap((lane) => lane.bars.map((bar) => bar.key)));
    [...bars.keys()].filter((key) => !keys.has(key)).forEach((key) => bars.delete(key));
    // The drawer is opened by a bar: with its bar gone, it closes.
    if (open !== null && (open.request !== request || !keys.has(open.key))) open = null;
    const pressed = open?.key;
    show(lanesSheet, now.length > 0);
    keep(
      lanes,
      now.map((lane) => {
        const kept = rows.get(lane.member) ?? rowOf(lane);
        rows.set(lane.member, kept);
        keep(
          kept.track,
          lane.bars.map((step) => {
            const bar = bars.get(step.key) ?? barOf(request, step.stage, step.key);
            bars.set(step.key, bar);
            bar.setAttribute('data-state', step.state);
            bar.setAttribute('aria-label', step.name);
            bar.setAttribute('title', step.name);
            bar.setAttribute('aria-pressed', String(step.key === pressed));
            bar.style.setProperty('--c', lane.colour);
            bar.style.setProperty('--l', step.left);
            bar.style.setProperty('--w', step.width);
            // An empty value takes the property away: a bar no longer drawing has no fill.
            bar.style.setProperty('--p', step.progress ?? '');
            return bar;
          }),
        );
        return kept.row;
      }),
    );
  }

  /** The newest request's time, a pill before the button (R2 (a)): made once a request, and again if its name changes. */
  function drawWhen(newest: ActivityModel['requests'][number] | undefined): void {
    const of = newest === undefined ? '' : `${newest.conversation} ${ctx.sender(newest)}`;
    if (of === when.of) return;
    when.pill?.remove();
    const pill = newest === undefined ? null : ctx.clock(newest);
    if (pill !== null) headline.insertBefore(pill, see);
    when = { of, pill };
  }

  function message(link: Link): HTMLElement {
    const item = el(doc, 'div', 'msg');
    const who = el(
      doc,
      'b',
      '',
      `${link.from === PERSON ? 'You' : link.from} to ${link.to === PERSON ? 'you' : link.to}`,
    );
    item.append(who, ...link.text.split('\n').map((text) => el(doc, 'p', '', text)));
    return item;
  }

  function output(artifact: Artifact): HTMLElement {
    const item = el(doc, 'figure', 'out');
    const caption = el(
      doc,
      'figcaption',
      '',
      `${artifact.file.name}, ${sizeWords(artifact.file.size)}, by ${artifact.by}`,
    );
    // R111: read from the host only once the drawer shows it.
    if (artifact.final && artifact.kind === 'image') item.append(ctx.picture('drawer', artifact.file, true));
    item.append(caption);
    return item;
  }

  function drawDrawer(model: ActivityModel): void {
    show(drawer, open !== null);
    if (open === null) return;
    const { request, stage } = open;
    const of = STAGES.find((s) => s.id === stage);
    const asked = model.requests.find((r) => r.conversation === request);
    // The step, then the request's title; the step alone for a prompt of no words (short review 2026-12-06 L1).
    const named = titleOf(asked?.text ?? '');
    drawerTitle.textContent = named === '' ? (of?.title ?? '') : `${of?.title ?? ''}: ${named}`;
    const links = stepLinks(model, request, stage);
    const calls =
      stage === 'draw'
        ? model.calls.filter((c) => c.conversation === request && (c.tool === 'generate' || c.tool === 'edit'))
        : [];
    said.replaceChildren(
      ...links.map(message),
      ...calls.map((c) => el(doc, 'p', 'msg', `${c.agent} ran ${c.summary}${c.end === null ? ', running' : ''}.`)),
    );
    if (said.childNodes.length === 0) said.append(el(doc, 'p', 'notice', 'Nothing said in this step yet.'));
    const ids = new Set(links.map((l) => l.id));
    const made = model.artifacts.filter((a) => ids.has(a.key.slice(0, a.key.indexOf('/'))));
    outputs.replaceChildren(
      el(doc, 'h3', '', 'Outputs'),
      ...(made.length === 0 ? [el(doc, 'p', 'notice', 'No files from this step.')] : made.map(output)),
    );
  }

  /**
   * Closes the drawer and gives the keyboard back to the bar that opened it, as the Models sheet and the shield do
   * (R15): Close and Escape alike. With the drawer closed it does nothing, so no focus moves.
   */
  function shut(): void {
    if (open === null) return;
    const opener = bars.get(open.key);
    open = null;
    redraw();
    opener?.focus();
  }

  function redraw(): void {
    if (last !== null) update(last);
  }

  return { element, update };

  function update(model: ActivityModel): void {
    last = model;
    const newest = model.requests.at(-1);
    // A prompt of no words has no title: the view keeps its own heading, and no empty prompt is shown (review L1).
    const named = newest === undefined ? '' : titleOf(newest.text);
    title.textContent = named === '' ? HEADING : named;
    words.textContent = newest?.text ?? '';
    show(words, named !== '');
    if (named === '') title.removeAttribute('aria-describedby');
    else title.setAttribute('aria-describedby', 'run-prompt');
    const where = progressOf(boardOf(model));
    show(state, where.state !== 'none');
    show(progress.element, where.state !== 'none');
    if (where.state !== 'none') setPill(state, where.state);
    progress.update(where, progressLabel(where));
    drawWhen(newest);
    show(
      see,
      model.requests.some((r) => r.state === 'done'),
    );
    drawLanes(model);
    drawDrawer(model);
    list.update(model);
  }
}
