// The New view, Mock B v4's `#home` scoped to images (docs/plans/archive/applications.md, Version 1, "The page", R70): the
// composer — the kind, New image or Edit an image; for an edit, a past image picked from the grid (always) or an image
// attached (only with `files.attach`, through attach.ts: the box [attach] [prompt] [Start], a drop target); Start — and
// the past images, each pressed to open it full screen. How the page works is a sentence of "The plan" (image-generation
// R43 (b); the owner, 2026-12-06: "The "How it works" details should just be included in "The plan..." expandable
// part"), where R38 (d) had a disclosure of its own above the box. The composer is the page's right column (`side`, the owner, 2026-12-04: "The describe the image
// prompt UX should be on the right side not the left."), which app.ts places beside the stage and this view; "The
// plan", the five stages, is `createPlan`'s disclosure, closed until it is opened, in the composer right above the
// field and so on the New view alone (image-generation R44 (d); the owner, 2026-12-06: "should only show up on the New
// tab. It should be where "How it works" is now."), where R86 had it at the top of the page.
// Since image-generation R44 (the owner, 2026-12-06): the image chosen to edit is shown above the field with a control
// that clears it, a past image as the host shows it and an upload as attach.ts's card; in edit mode a row of quick
// edits (presets.ts) under the box, each pressed sending its whole fixed prompt as an edit of the chosen image at once;
// and the button reads Generate, whichever the kind. An upload, like a past image, is kept while a new image is chosen
// and shown again on going back to editing: its card is hidden meanwhile, and Generate sends the words alone (review
// CR-L5 of 5d0635aa3). An upload stays attached after a message has named it, for another edit of the same picture;
// whether it must be uploaded again first is attach.ts's, which app.ts asks as it sends.
// The request is the person's own words, sent as typed; an edit of a past image is the team's documented form,
// `In <name>, <instruction>` (the plan's "The page").
// Since the low-text round (docs/plans/archive/low-text-round.md R9, R11, R12; the owner, 2026-12-06): the box is [prompt]
// [attach] [shield] [Generate], the small print shown only in the panel the shield opens; the plan's summary reads
// "The plan" and a dot a stage in its member's colour; and "Past images" is a heading for the outline alone.

import type { ActivityModel, Artifact } from '../../../src/app-kit/activity.js';
import type { ApplicationHost, Attached } from '../../../src/app-kit/contract.js';
import { createAttach, ATTACH_WORDS, type AttachControl } from './attach.js';
import { pastImages, STAGES } from './board.js';
import { NO_SAY, button, commandWithCopy, el, iconButton, show, stepHead, type PageContext } from './dom.js';
import { EDIT_PRESETS } from './presets.js';
import { pastGrid } from './result.js';

/** What Start sends: the text, and the upload to attach. */
export interface StartRequest {
  readonly text: string;
  readonly attached?: Attached;
}

export interface HomeActions {
  readonly start: (request: StartRequest) => void;
  /** The host's `attach` and its limit, which the composer's upload calls at once, and where the page is. */
  readonly host: Pick<ApplicationHost, 'attach' | 'attachMaxBytes' | 'place'>;
  /** The team's state pill, which the page keeps up to date: it stands at the end of the composer's first row. */
  readonly state: HTMLElement;
  /** The person attached an image or typed in the field: their choice of the New view (R265). */
  readonly composed: () => void;
}

export interface HomeView {
  readonly element: HTMLElement;
  /** The composer's sheet: the page's right column while this view is shown (R85). */
  readonly side: HTMLElement;
  readonly update: (model: ActivityModel | null) => void;
  /** Says something under Start: a refusal, a licence, what is missing. Empty clears it. */
  readonly notice: (...nodes: readonly (Node | string)[]) => void;
  /** Start is disabled while a start is under way. */
  readonly busy: (busy: boolean) => void;
  /** Makes a past image the composer's source, as its Edit button in the grid does, and puts focus in the box. */
  readonly edit: (image: Artifact) => void;
  /** Puts focus in the composer's field. */
  readonly focus: () => void;
  /** The attached upload, as app.ts sends it: ready to be named, named and taken, or gone and uploaded again. */
  readonly upload: Pick<AttachControl, 'ready' | 'sent' | 'again'>;
  /** Cancels an upload in flight and revokes its thumbnail's address. */
  readonly destroy: () => void;
}

type Source =
  { readonly kind: 'none' } | { readonly kind: 'past'; readonly image: Artifact } | { readonly kind: 'upload' };

/** The id of the panel the shield opens: one page of an application a document, so the id is its own. */
const RESPONSIBILITY_ID = 'asha-resp';

/** The composer's width at the page's right, in px: where it starts and how far its splitter moves it. */
export const COMPOSER = { width: 400, min: 160, max: 960 } as const;

const PLAN_WORDS = {
  title: 'The plan',
  /** The count, for a screen reader: a sighted person reads it as the dots (low-text-round R12). */
  count: `, ${String(STAGES.length)} steps`,
  /** How the page works: what R38 (d)'s hint said, here since R43 (b). */
  how: 'Describe the image, then press Generate.',
  about: 'What the team does, in order. The critic may ask for one change.',
} as const;

/** "The plan", and what colours its dots. */
interface Plan {
  readonly element: HTMLElement;
  /**
   * Gives each stage's dots, the summary's and its step's, its member's colour, and the entry's step its member's
   * name, once the roster is read; a stage with no member there keeps no colour.
   */
  readonly colour: (model: ActivityModel | null) => void;
}

/** The entry's name in the plan until the roster names it: the team's entry is its director. */
const ENTRY_NAME = 'director';

/** A stage's member on the roster, the entry for the entry's own stage; undefined where it has none. */
function stageAgent(
  model: ActivityModel | null,
  member: (typeof STAGES)[number]['member'],
): ActivityModel['agents'][number] | undefined {
  return model?.agents.find((a) => (member === 'entry' ? a.entry : a.member === member && !a.entry));
}

/**
 * "The plan" (R86; in the composer since R44 (d)): a disclosure, closed until the person opens it, its summary the title, and
 * in it how the page works (R43 (b)) and the five stages in order, each numbered and in its member's colour as a step
 * of the Results view's "How it was made" is (`stepHead`, the one drawing of both; the owner, 2026-12-07): its number
 * in a badge, its member's dot and name, and what the member does. The browser's own `details`, so the keyboard opens it and a screen reader says
 * whether it is open; its state lasts for the page's life and is kept in no browser storage (R73). The summary's count
 * is a dot a stage (low-text-round R12), never read out: a screen reader is told the count in words.
 */
function createPlan(doc: Document): Plan {
  const plan = el(doc, 'details', 'plan');
  const summary = el(doc, 'summary');
  const title = el(doc, 'span', 'plan-title', PLAN_WORDS.title);
  const dots = el(doc, 'span', 'plan-dots');
  dots.setAttribute('aria-hidden', 'true');
  const stageDots = STAGES.map(() => el(doc, 'i'));
  dots.append(...stageDots);
  summary.append(title, dots, el(doc, 'span', 'asha-sr', PLAN_WORDS.count));
  // The steps: a list in the stages' order, named by the title. Each is the head of a step of "How it was made",
  // with no disclosure, since nothing has been done yet to show.
  const steps = el(doc, 'ol', 'made plan-steps');
  title.setAttribute('id', 'asha-plan-title');
  steps.setAttribute('aria-labelledby', 'asha-plan-title');
  const heads = STAGES.map((stage, n) => {
    const member = stage.member === 'entry' ? ENTRY_NAME : stage.member;
    const [badge, mark, name, words] = stepHead(doc, n + 1, { colour: '', member, words: stage.step });
    const head = el(doc, 'div', 'made-head');
    head.append(badge, mark, name, words);
    const item = el(doc, 'li', 'made-step');
    item.append(head);
    steps.append(item);
    return { stage, mark, name };
  });
  plan.append(summary, el(doc, 'p', 'notice', PLAN_WORDS.how), el(doc, 'p', 'notice', PLAN_WORDS.about), steps);
  return {
    element: plan,
    colour(model: ActivityModel | null): void {
      heads.forEach(({ stage, mark, name }, n) => {
        const agent = stageAgent(model, stage.member);
        if (agent === undefined) return;
        // Until the roster names the member a dot has no colour of its own, and the stylesheet draws the outline's.
        stageDots[n]?.style.setProperty('--c', agent.colour);
        mark.style.setProperty('--c', agent.colour);
        // The entry's step reads the entry's own name, as its step of "How it was made" does.
        if (stage.member === 'entry') name.textContent = agent.member;
      });
    },
  };
}

export const SENTENCES = {
  noUpload:
    'Uploading is not available here: this server does not take files from this page. Edit a past image instead.',
  noSay: NO_SAY,
  empty: 'Describe the image first.',
  noSource: 'Pick a past image below, or attach one, first.',
  /** What the composer says in edit mode while no image is chosen. */
  pick: 'Pick a past image below to edit it, or attach one.',
  /** The one name of the button that sends, new or editing (R44 (c)). */
  go: 'Generate',
  /** The quick edits' group, for a screen reader. */
  quick: 'Quick edits',
  /** The small print: shown only in the panel the shield opens (low-text-round R11). */
  team: 'The team screens nothing it makes. You are responsible for what you ask for.',
  /** The shield's name and tooltip. */
  shield: 'Your responsibility',
  /**
   * The team is down and this page may not start it (R70), on the website and on the server's own page: why Start is
   * off and what turns it on. That the team is down is the bar's pill's to say (R43 (a)), not a sentence's.
   */
  offWebsite:
    'Starting the team from the website is off. On the server run: asha --cloud apps on, or asha --cloud all on for every Cloud Connect feature (or start it there: asha --app image-generation).',
  offLocal: 'This page may not start the team. Open it on the server, whose page may: asha --app image-generation.',
} as const;

/** The command that lets the website start this server's application teams (`offWebsite`'s first). */
const APPS_ON_COMMAND = 'asha --cloud apps on';

/** Why the team cannot be started from this page, by where the page is. */
export function noLaunchWords(place: ApplicationHost['place']): string {
  return place === 'website' ? SENTENCES.offWebsite : SENTENCES.offLocal;
}

/**
 * A quick edit's prompt as the instruction of the team's form for a past image, `In <name>, <instruction>`: its first
 * letter in lower case, since it no longer opens the message.
 */
function asInstruction(prompt: string): string {
  return `${prompt.charAt(0).toLowerCase()}${prompt.slice(1)}`;
}

/** The view, its composer kept for the page's life so what the person types survives every redraw. */
export function createHome(ctx: PageContext, actions: HomeActions): HomeView {
  const { doc } = ctx;
  let kind: 'new' | 'edit' = 'new';
  let source: Source = { kind: 'none' };
  let images: readonly Artifact[] = [];
  /** Whether the team is up, once the server has said; null until then. */
  let up: boolean | null = null;
  let imagesKey = '';
  /** The past image whose card is drawn above the field, by its key; '' while none is. */
  let pickedKey = '';

  const element = el(doc, 'section', 'view');
  element.setAttribute('data-view', 'home');
  // The view's one h1, for a screen reader's outline alone.
  const heading = el(doc, 'h1', 'asha-sr', 'New image');

  // The composer.
  const composer = el(doc, 'div', 'cmp');
  const kinds = el(doc, 'div', 'seg cmp-kinds');
  kinds.setAttribute('role', 'group');
  kinds.setAttribute('aria-label', 'What to make');
  const newKind = button(doc, '', 'New image', () => {
    setKind('new');
  });
  const editKind = button(doc, '', 'Edit an image', () => {
    setKind('edit');
  });
  kinds.append(newKind, editKind);
  // The composer's first row: the kind at its start and the team's state at its end (the owner, 2026-12-07).
  const top = el(doc, 'div', 'cmp-top');
  top.append(kinds, actions.state);

  // What is being edited, above the field: a past image's card here, an upload's in attach.ts's; with neither, a line.
  const sourceLine = el(doc, 'p', 'cmp-source', SENTENCES.pick);
  const pickedCard = el(doc, 'div', 'cmp-picked');
  const plan = createPlan(doc);

  // The box: [prompt] [attach] [shield] [Generate]; the whole box takes a dropped image.
  const attach = createAttach({
    doc,
    host: actions.host,
    allowed: () => ctx.can('files.attach'),
    changed: () => {
      if (attach.uploading() || attach.attached() !== null) source = { kind: 'upload' };
      else if (source.kind === 'upload') source = { kind: 'none' };
      draw();
    },
    // A file the person attaches makes the request an edit of it; one uploaded again as it is sent leaves the kind.
    picked: () => {
      kind = 'edit';
      actions.composed();
    },
    shown: () => kind === 'edit',
  });
  const promptWords = el(doc, 'span', 'cmp-words', 'Describe the image');
  const prompt = el(doc, 'textarea');
  prompt.setAttribute('rows', '3');
  prompt.setAttribute('aria-label', 'Describe the image');
  prompt.addEventListener('input', () => {
    actions.composed();
  });
  const startButton = button(doc, 'btn go', SENTENCES.go, () => {
    start(prompt.value.trim(), false);
  });
  // The quick edits: a pill each, its whole prompt its tooltip and so its description to a screen reader.
  const pills = el(doc, 'div', 'cmp-pills');
  pills.setAttribute('role', 'group');
  pills.setAttribute('aria-label', SENTENCES.quick);
  const pillButtons = EDIT_PRESETS.map((preset) => {
    const pill = button(doc, `edit-pill tone-${preset.tone}`, preset.label, () => {
      start(preset.prompt, true);
    });
    pill.setAttribute('title', preset.prompt);
    return pill;
  });
  pills.append(...pillButtons);
  const box = el(doc, 'div', 'cmp-box');
  const dropHint = el(doc, 'p', 'cmp-drop-hint', ATTACH_WORDS.drop);
  show(dropHint, false);
  // The small print (low-text-round R11): on the page only while its panel is open, which the shield opens and closes.
  // Escape closes it from the shield, where focus stays; the panel holds nothing that takes focus.
  const responsibility = el(doc, 'div', 'pop cmp-resp');
  responsibility.setAttribute('id', RESPONSIBILITY_ID);
  responsibility.setAttribute('role', 'note');
  let responsibilityOpen = false;
  const openResponsibility = (opened: boolean): void => {
    responsibilityOpen = opened;
    responsibility.textContent = opened ? SENTENCES.team : '';
    show(responsibility, opened);
    shield.setAttribute('aria-expanded', String(opened));
  };
  const shield = iconButton(doc, 'shield', SENTENCES.shield, () => {
    openResponsibility(!responsibilityOpen);
  });
  shield.classList.add('shield');
  shield.setAttribute('aria-controls', RESPONSIBILITY_ID);
  shield.addEventListener('keydown', (event: KeyboardEvent) => {
    if (event.key === 'Escape' && responsibilityOpen) openResponsibility(false);
  });
  openResponsibility(false);
  box.append(prompt, attach.button, attach.input, shield, startButton, dropHint);
  const uploadNote = el(doc, 'p', 'notice', SENTENCES.noUpload);
  // Why Start is off, where the team is down and this page may not start it: said as soon as the page knows it.
  const teamLine = el(doc, 'p', 'cmp-team');
  teamLine.setAttribute('role', 'status');
  // On the website, the command that turns the switch on, with Copy (R282).
  const teamCommand = commandWithCopy(doc, APPS_ON_COMMAND);
  const notices = el(doc, 'div', 'cmp-notice');
  notices.setAttribute('role', 'status');
  notices.setAttribute('aria-live', 'polite');
  composer.append(
    top,
    plan.element,
    sourceLine,
    pickedCard,
    attach.card,
    promptWords,
    box,
    responsibility,
    pills,
    uploadNote,
    attach.live,
    teamLine,
    teamCommand,
    notices,
  );

  // The composer's sheet: the page's right column, which app.ts places.
  // A named group, not an aside: the page is mounted inside its host's main, where a landmark of its own would nest.
  const side = el(doc, 'div', 'side sheet');
  side.setAttribute('role', 'group');
  side.setAttribute('aria-label', 'The request');
  side.append(composer);

  const pastHead = el(doc, 'div', 'headline');
  // For a screen reader's outline alone (low-text-round R9): the grid under it says what it is.
  pastHead.append(el(doc, 'h2', 'asha-sr', 'Past images'));
  const grid = el(doc, 'div', 'hist-grid');
  element.append(heading, pastHead, grid);

  // A drop on the box: its border takes the accent and it says so while an image is over it.
  const dragging = (on: boolean): void => {
    box.classList.toggle('drag', on);
    show(dropHint, on);
  };
  box.addEventListener('dragover', (event: DragEvent) => {
    if (!ctx.can('files.attach')) return;
    event.preventDefault();
    dragging(true);
  });
  box.addEventListener('dragleave', () => {
    dragging(false);
  });
  box.addEventListener('drop', (event: DragEvent) => {
    event.preventDefault();
    dragging(false);
    void attach.take(Array.from(event.dataTransfer?.files ?? []));
  });

  function setKind(next: 'new' | 'edit'): void {
    kind = next;
    draw();
  }

  function notice(...nodes: readonly (Node | string)[]): void {
    notices.replaceChildren(...nodes);
  }

  function pickPast(image: Artifact): void {
    attach.remove(false);
    kind = 'edit';
    source = { kind: 'past', image };
    draw();
    prompt.focus();
  }

  /** The chosen past image's card: its picture as the host shows it, its name, and the control that clears it. */
  function drawPicked(): void {
    const chosen = kind === 'edit' && source.kind === 'past' ? source.image : null;
    show(pickedCard, chosen !== null);
    // Drawn again only when what is chosen changes, so a redraw never takes the keyboard off its control.
    if ((chosen?.key ?? '') === pickedKey) return;
    pickedKey = chosen?.key ?? '';
    if (chosen === null) {
      pickedCard.replaceChildren();
      return;
    }
    const { file } = chosen;
    const name = el(doc, 'b', 'attach-name', file.name);
    name.setAttribute('title', file.name);
    const about = el(doc, 'div', 'attach-about');
    about.append(name);
    const clear = button(doc, 'attach-remove', '×', () => {
      source = { kind: 'none' };
      draw();
      editKind.focus();
    });
    clear.setAttribute('aria-label', `Remove ${file.name}`);
    pickedCard.replaceChildren(ctx.picture('source', file), about, clear);
  }

  /**
   * Sends `words`: what the person typed, or a quick edit's prompt (`preset`), which is always an edit of the chosen
   * image and leaves the box as it is.
   */
  function start(words: string, preset: boolean): void {
    if (words === '') {
      notice(SENTENCES.empty);
      return;
    }
    if (kind === 'new' && !preset) {
      actions.start({ text: words });
      return;
    }
    if (source.kind === 'past')
      actions.start({ text: `In ${source.image.file.name}, ${preset ? asInstruction(words) : words}` });
    else if (source.kind === 'upload') startWith(words, attach.attached());
    else notice(SENTENCES.noSource);
  }

  /** Start with the attached image: only once its upload is done (Start is disabled until then). */
  function startWith(words: string, attached: Attached | null): void {
    if (attached === null) notice(ATTACH_WORDS.busy);
    else actions.start({ text: words, attached });
  }

  /** The composer's parts for the kind, the source and the host's capabilities. */
  function draw(): void {
    newKind.setAttribute('aria-pressed', String(kind === 'new'));
    editKind.setAttribute('aria-pressed', String(kind === 'edit'));
    show(sourceLine, kind === 'edit' && source.kind === 'none');
    drawPicked();
    show(pills, kind === 'edit');
    promptWords.textContent = kind === 'new' ? 'Describe the image' : 'Say what to change';
    prompt.setAttribute('aria-label', promptWords.textContent);
    attach.refresh();
    show(uploadNote, !ctx.can('files.attach'));
    const canSay = ctx.can('channels.say');
    if (!canSay) notice(SENTENCES.noSay);
    // A team that is down: Start starts it first where the page may, which needs no words (the pill says it is
    // down), and is disabled, with the way to turn it on, where it may not.
    const blocked = up === false && !ctx.can('run.launch');
    const busy = startButton.getAttribute('aria-busy') === 'true';
    const teamWords = blocked ? noLaunchWords(actions.host.place) : '';
    teamLine.textContent = teamWords;
    teamLine.classList.toggle('off', blocked);
    show(teamLine, teamWords !== '');
    show(teamCommand, blocked && actions.host.place === 'website');
    startButton.disabled = !canSay || blocked || busy || attach.uploading();
    for (const pill of pillButtons) pill.disabled = startButton.disabled;
  }

  draw();
  return {
    element,
    side,
    update(model: ActivityModel | null): void {
      plan.colour(model);
      const nowUp = model === null ? null : model.run.up;
      if (nowUp !== up) {
        up = nowUp;
        draw();
      }
      const next = model === null ? [] : pastImages(model);
      const key = next.map((a) => a.key).join(' ');
      if (key !== imagesKey || grid.childNodes.length === 0) {
        images = next;
        imagesKey = key;
        grid.replaceChildren(...pastGrid(ctx, 'past', images, pickPast));
      }
    },
    notice,
    busy(busy: boolean): void {
      startButton.setAttribute('aria-busy', String(busy));
      draw();
    },
    edit: pickPast,
    focus: () => {
      prompt.focus();
    },
    upload: attach,
    destroy: attach.destroy,
  };
}
