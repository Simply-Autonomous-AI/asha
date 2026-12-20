// The watch view's chat thread (docs/plans/archive/portal-scene-chat.md R8): the channel as a messaging app shows it — each
// message a bubble or a note by its row of the plan's rendering table (a user's on the right, an agent's on the left,
// its greeting as it comes online too — and the harness's statuses for an agent, red when it is down (demo-scene-refresh
// R7, R14, R16) — a call's question and answer labelled, a gather, an agent's status in a
// conversation and the harness's words as notes), an agent joining or leaving a note, and `<handle> is writing…`
// while its lamp is amber. A WatchObserver, fed by observeWatchEvent as the scene is. Every text reaches the page as
// text (portal R13).

import {
  DOCUMENT_PREVIEW_MAX_BYTES,
  isPreviewableAudio,
  isPreviewableDocument,
  isPreviewableMedia,
  isPreviewableVideo,
  MAX_INLINE_PREVIEWS,
  previewMediaType,
  type PreviewMediaType,
} from '../shared/files.js';
import {
  clockTime,
  elapsedClock,
  fileLine,
  FIRST_RUN_WORDS,
  leftWords,
  stepWords,
  toolCallWords,
  toolOutcomeWords,
  wholeSeconds,
  type WatchObserver,
} from '../shared/lines.js';
import {
  HARNESS_HANDLE,
  type CallMark,
  type Attachment,
  type CallRefusalReason,
  type ChannelMessage,
  type ConversationMessage,
  type ReturnedFile,
  type ToolDoneEvent,
  type ToolProgressEvent,
  type ToolStartEvent,
} from '../shared/protocol.js';
import type { AgentColours } from './agent-colour.js';
import { el } from './dom.js';
import { outcomeWords } from './scene-sim.js';

/** How far the user may scroll up from the newest entry before the thread stops following it, in CSS px (R8). */
export const FOLLOW_WITHIN_PX = 40;

/** How many of the newest messages keep their inline images (and the object URLs behind them) live (3d-modeler R18). */
export const MAX_PREVIEW_MESSAGES = 10;

/** How often a live tool line's elapsed time is rewritten, in ms (docs/plans/archive/portal-agent-activity.md R6). */
export const TOOL_TICK_MS = 1_000;

/**
 * The thread's clock (portal-agent-activity R6), injected so a test moves it: `now` a monotonic time in ms (the page's
 * `performance.now`), `after` runs `tick` once, `ms` from now, and returns what cancels it.
 */
export interface ThreadClock {
  readonly now: () => number;
  readonly after: (ms: number, tick: () => void) => () => void;
}

/** A fraction as a CSS percentage. */
const PERCENT = 100;

/**
 * A tool call in flight (R6): its line, its words, when the page heard it begin, on the thread's clock, a laddered
 * call's estimate in seconds, and its latest progress (docs/plans/archive/image-generation.md R25) — the step, the total, the
 * time left it gave, in ms, and when the page heard it.
 */
interface LiveTool {
  readonly line: HTMLElement;
  /** The pill holding the line's changing counts — elapsed, step, time left — gone with the line at the call's end. */
  readonly pill: HTMLElement;
  readonly words: string;
  readonly since: number;
  readonly estimateSeconds: number | undefined;
  /** A laddered call whose rung has no time on this host yet (R26). */
  readonly firstRunHere: boolean;
  progress?: {
    readonly step: number;
    readonly total: number;
    readonly leftMs: number | undefined;
    readonly heard: number;
  };
}

/**
 * How the thread gets a returned file's bytes (3d-modeler R18), injected so the thread holds no client and a test holds
 * no browser. `load` resolves an image's verified bytes, and `save` hands a file to the browser as a download; each says
 * and reports its own failure (undefined, false) and does not reject. `load`'s signal is aborted when the thread no
 * longer shows the message — cleared for a new watch, or trimmed — and a load it aborts says and reports nothing.
 * `createUrl` makes an object URL of the bytes typed `type`, so the new tab a preview's link opens draws the image
 * and a video's player plays it (docs/plans/archive/portal-agent-activity.md R1; video-generation R20).
 */
export interface ThreadFiles {
  readonly load: (file: ReturnedFile, signal: AbortSignal) => Promise<Blob | undefined>;
  readonly createUrl: (blob: Blob, type: PreviewMediaType) => string;
  readonly revokeUrl: (url: string) => void;
  readonly save: (file: ReturnedFile) => Promise<boolean>;
}

/** One message's inline previews: the object URLs made for them, and the elements showing them (an image's link, R1,
 * a video's box, its player and its link, video-generation R20, or a document's text, film-crew R26). */
interface PreviewEntry {
  readonly article: HTMLElement;
  /** The returned files it previews, kept so a bubble the thread dropped can show them again (film-crew R26). */
  readonly returned: readonly ReturnedFile[];
  readonly urls: string[];
  readonly images: HTMLElement[];
  /** Aborted once the thread has cleared or trimmed this message: a load in flight makes no URL and reports nothing. */
  readonly dropped: AbortController;
}

/** A file this page sent, by its name, drawn in its input bubble from the page's own bytes (image-generation R20). */
interface HeldImage {
  readonly name: string;
  readonly file: Blob;
}

/** Whether the thread shows a file inline (R18; film-crew R26): an image, a video, or a document drawn as text. */
function isPreviewable(name: string): boolean {
  return isPreviewableMedia(name) || isPreviewableDocument(name);
}

/** An attachment's file name: the last part of its `/channel/upload-<16 hex>/<name>` path (agent-files R9). */
function attachmentName(attachment: Attachment): string {
  return attachment.path.slice(attachment.path.lastIndexOf('/') + 1);
}

/** An attachment of a user's input as its bubble lists it (image-generation R20): `<name> (<size> bytes)`. */
function attachmentWords(attachment: Attachment): string {
  return `${attachmentName(attachment)} (${String(attachment.size)} bytes)`;
}

/** What an agent's `consult refused: <reason>` status means, in words (R8; the owner's question of 2026-10-07). */
const CONSULT_REFUSED: Partial<Readonly<Record<CallRefusalReason, string>>> = {
  not_holding_delivery: 'it was not handling a message when it asked',
  nested_call: 'a call here may not open another call',
  unknown_handle: 'it asked an agent that is not on the channel',
  self_addressed: 'it asked itself',
  duplicate_addressee: 'it asked the same agent twice',
  too_many_addressees: 'it asked more than ten agents at once',
  empty_text: 'one of its questions had no text',
  call_open: 'it already has a call open in this conversation',
  post_budget:
    'this conversation has used up its posts budget (32 agent posts unless the message set Posts budget; each agent asked takes 2)',
  pending_full: "an agent's record of unsaved messages is full",
  conversation_ended: 'the harness has already ended this conversation',
  ask_open: 'a question to the user is already waiting',
  consult_cap: 'it has asked that agent as many times as its recipe allows in this conversation',
};

/** The words for a `consult refused: <reason>` status, or undefined for any other status (or a reason with no words). */
export function consultRefusedWords(from: string, text: string): string | undefined {
  const reason = /^consult refused: (\S+)$/.exec(text)?.[1];
  if (reason === undefined) return undefined;
  // The table's own keys only: an agent's `constructor` or `toString` names no reason (the code review's round 2).
  const words = Object.hasOwn(CONSULT_REFUSED, reason) ? CONSULT_REFUSED[reason as CallRefusalReason] : undefined;
  return words === undefined ? undefined : `${from} could not ask: ${words} (consult refused: ${reason})`;
}

/** A call bubble's label for its role: 'asks' for a question, 'answers' for an answer, none for a gather or no call. */
function callLabel(role: CallMark['role'] | undefined): string | undefined {
  if (role === 'question') return 'asks';
  if (role === 'answer') return 'answers';
  return undefined;
}

/**
 * The Watch view's chat (docs/portal/index.md#chat): each event of the watch stream as a bubble or a note, in order,
 * with who is writing; the scene beside it is scene-sim.ts's.
 */
export class ChatThread implements WatchObserver {
  private readonly writingLines: HTMLElement;
  /** The tool calls in flight, one line each, after the thread's entries and before the writing lines (R6). */
  private readonly toolLines: HTMLElement;
  private readonly liveTools = new Map<string, LiveTool>();
  /** Cancels the next tick, while one is due. */
  private cancelTick: (() => void) | undefined;
  /** The messages whose images are live, oldest first, at most MAX_PREVIEW_MESSAGES. */
  private previewEntries: PreviewEntry[] = [];
  /** The loads in flight. */
  private readonly loading = new Set<Promise<void>>();
  /** The files this page uploaded, by the /channel path the daemon gave each, until the bubble attaching it shows it (R20). */
  private readonly sentFiles = new Map<string, File>();
  /** The watched channel, from the watch stream's `watching`: a tool event names its agent but not its channel. */
  private channel: string | undefined;

  constructor(
    private readonly doc: Document,
    /** The scrolling element the thread fills. */
    readonly root: HTMLElement,
    /** Ticks the live tool lines (R6). */
    private readonly clock: ThreadClock,
    /** The page's agents' colours, shared with the scene and the Send view (portal-agent-activity R2). */
    private readonly colours: AgentColours,
    /** Fetches and saves returned files (3d-modeler R18); without it, a file shows as its line alone. */
    private readonly files?: ThreadFiles,
  ) {
    // Not announced: they change with every lamp and every second, and the thread's live region would repeat them (R8).
    this.toolLines = el(doc, 'div', { class: 'tool-lines', 'aria-live': 'off' });
    this.writingLines = el(doc, 'div', { class: 'writing-lines', 'aria-live': 'off' });
    root.append(this.toolLines, this.writingLines);
  }

  /** Empties the thread for a new watch: its tool lines too, their ticking stopped. */
  clear(): void {
    for (const entry of this.previewEntries) this.dropPreviews(entry);
    this.previewEntries = [];
    this.sentFiles.clear();
    this.stopTicking();
    this.liveTools.clear();
    this.root.replaceChildren(this.toolLines, this.writingLines);
    this.toolLines.replaceChildren();
    this.writingLines.replaceChildren();
  }

  /** Settles when every inline image started so far has been shown or has failed to load (for a test, and a recording). */
  async previewsSettled(): Promise<void> {
    await Promise.all(this.loading);
  }

  /**
   * image-generation R20: `file`, which this page uploaded, by its sha256, as its message's attachment names it. The input bubble that attaches
   * it draws it, when it is a PNG or JPEG, from these bytes — no route fetches them back; a new watch forgets it.
   */
  sent(sha256: string, file: File): void {
    this.sentFiles.set(sha256, file);
  }

  /** A watch opened on `channel`: the channel each tool line's colour is looked up on. */
  watching(channel: string): void {
    this.channel = channel;
  }

  /** A tool event's agent's colour on the watched channel; one before the watch opened is a bug, said loudly. */
  private toolColour(handle: string): string {
    if (this.channel === undefined) throw new Error(`a tool event of ${handle} came before the watch opened`);
    return String(this.colours.of(this.channel, handle));
  }

  joined(agent: string): void {
    this.note(`${agent} joined`);
  }

  left(agent: string): void {
    this.note(`${agent} left`);
  }

  delta(): void {}

  done(): void {}

  error(): void {}

  /** R6: a tool call begun, as a live line in its agent's colour, its elapsed time ticking. */
  toolStarted(start: ToolStartEvent): void {
    const words = toolCallWords(start);
    const live: LiveTool = {
      ...this.liveLine(start.call, start.handle, words),
      words,
      since: this.clock.now(),
      estimateSeconds: start.estimateSeconds,
      firstRunHere: start.firstRunHere === true,
    };
    this.showLive(start.call, live);
  }

  /**
   * image-generation R25: a tool call's progress, its line saying the step and the time left, which counts down on the
   * page's clock until the next. A call that began before this watch opened gets its line here, without the summary,
   * its elapsed time the event's.
   */
  toolProgress(update: ToolProgressEvent): void {
    const now = this.clock.now();
    const progress = {
      step: update.step,
      total: update.total,
      leftMs: update.leftMs,
      heard: now,
    };
    const live = this.liveTools.get(update.call);
    if (live !== undefined) {
      live.progress = progress;
      this.showElapsed(live);
      return;
    }
    const words = `${update.handle} → ${update.tool}`;
    this.showLive(update.call, {
      ...this.liveLine(update.call, update.handle, words),
      words,
      since: now - update.elapsedMs,
      estimateSeconds: undefined,
      firstRunHere: false,
      progress,
    });
  }

  /**
   * A live line in its agent's colour: the call's words, then its counts in a pill (the owner, 2026-11-15: "put those
   * constantly changing counts/timers, in a pill, that disappears once the generate call is completed"), with a ` · `
   * between them that only a reader of the text sees, so the line reads as one sentence when copied or spoken.
   */
  private liveLine(call: string, handle: string, words: string): { line: HTMLElement; pill: HTMLElement } {
    const pill = el(this.doc, 'span', { class: 'tool-pill' });
    const line = el(
      this.doc,
      'p',
      { class: 'tool-call', 'data-call': call, 'data-colour': this.toolColour(handle) },
      words,
      el(this.doc, 'span', { class: 'tool-sep' }, ' · '),
      pill,
    );
    return { line, pill };
  }

  /** A new live line: kept, written, appended and ticking. */
  private showLive(call: string, live: LiveTool): void {
    this.liveTools.set(call, live);
    this.showElapsed(live);
    this.follow(() => {
      this.toolLines.append(live.line);
    });
    this.tickSoon();
  }

  /** R6: a tool call ended: its live line goes, and a note says how it ended (a failure note when it failed). */
  toolDone(end: ToolDoneEvent): void {
    const live = this.liveTools.get(end.call);
    this.liveTools.delete(end.call);
    live?.line.remove();
    if (this.liveTools.size === 0) this.stopTicking();
    // A call that began before this watch opened has no line: its note names the tool without the arguments.
    const words = live?.words ?? `${end.handle} → ${end.tool}`;
    this.note(`${words} · ${toolOutcomeWords(end)}`, [], end.outcome === 'ok' ? 'tool' : 'failure');
  }

  /**
   * A live line's words (R6, R25): the elapsed time; then, once a step is heard, `step <i> of <n> · about <s> s left`,
   * the time left that step's event gave less the time since (`step <i> of <n>` alone when it gave none); before any
   * step, a laddered call's estimate less the elapsed time, `about <s> s left`, never below 0 — or, its rung's first
   * run on this host, `first run here, no estimate yet` (R26).
   */
  private showElapsed(live: LiveTool): void {
    const elapsed = this.clock.now() - live.since;
    live.pill.textContent = `${elapsedClock(elapsed)} elapsed${this.leftOf(live, elapsed)}`;
    // The steps done, as the pill's fill: a whole percent, set once a step is heard.
    const { progress } = live;
    // Set as a property, never a style attribute: the portal's CSP (`style-src 'self'`) blocks a style attribute
    // (a754745c's short review, R1-DESIGN-001).
    if (progress !== undefined)
      live.pill.style.setProperty('--done', `${String(Math.round((progress.step / progress.total) * PERCENT))}%`);
  }

  /**
   * A live line's ` · step <i> of <n> · about <s> s left`, ` · about <s> s left`, the first-run words or nothing
   * (R25, R26), as showElapsed says.
   */
  private leftOf(live: LiveTool, elapsed: number): string {
    const { progress } = live;
    if (progress !== undefined) {
      const left =
        progress.leftMs === undefined ? undefined : wholeSeconds(progress.leftMs - (this.clock.now() - progress.heard));
      return ` · ${stepWords(progress.step, progress.total, left)}`;
    }
    if (live.estimateSeconds !== undefined) return ` · ${leftWords(live.estimateSeconds - wholeSeconds(elapsed))}`;
    return live.firstRunHere ? ` · ${FIRST_RUN_WORDS}` : '';
  }

  /** Rewrites every live line TOOL_TICK_MS from now, and again after, while any is live. */
  private tickSoon(): void {
    if (this.cancelTick !== undefined) return;
    this.cancelTick = this.clock.after(TOOL_TICK_MS, () => {
      this.cancelTick = undefined;
      for (const live of this.liveTools.values()) this.showElapsed(live);
      if (this.liveTools.size > 0) this.tickSoon();
    });
  }

  private stopTicking(): void {
    this.cancelTick?.();
    this.cancelTick = undefined;
  }

  message(message: ChannelMessage): void {
    const fromHarness = message.from === HARNESS_HANDLE;
    if (message.kind === 'status') {
      this.statusMessage(message, fromHarness);
      return;
    }
    if (fromHarness) {
      this.harnessMessage(message);
      return;
    }
    const classes = [
      'chat-msg',
      message.kind === 'input' ? 'from-user' : 'from-agent',
      ...(message.kind === 'input' ? [] : [`kind-${message.kind}`]),
    ];
    const role = message.call?.role;
    if (role === 'question') classes.push('call-question');
    if (role === 'answer') classes.push('call-answer');
    this.bubble(message, classes);
  }

  /** Rows M1–M3: an agent's or the harness's status (a presence, or a status within a conversation, M2). */
  private statusMessage(message: ChannelMessage, fromHarness: boolean): void {
    const refused = fromHarness ? undefined : consultRefusedWords(message.from, message.text);
    if (refused !== undefined) {
      this.note(refused, [], 'warning');
      return;
    }
    // Row M1: an agent's status outside any conversation — its `Hi` as it comes online — is a bubble, as its messages
    // are (the owner, 2026-10-08); a status in a conversation (M2) and the harness's (M3) stay notes.
    if (!fromHarness && message.conversation === null) {
      // A status the harness marks `failure` — the agent down: its failure status (R7), the supervisor's restart lines
      // while it is (R16) — is the same bubble, marked (demo-scene-refresh).
      const offline = message.failure === true ? ['agent-offline'] : [];
      this.bubble(message, ['chat-msg', 'from-agent', 'kind-status', ...offline]);
      return;
    }
    this.note(`${message.from}: ${message.text}`);
  }

  /** Rows M8, M9 and M11: the harness's own words, a gather's collected answers among them. */
  private harnessMessage(message: ConversationMessage): void {
    const call = message.call;
    if (message.kind === 'internal' && call?.role === 'gather') {
      // Row M8: collected <a>/<n> answers, then each addressee's outcome.
      this.note(
        `collected ${String(call.answers.length)}/${String(call.requests.length)} answers`,
        call.answers.map((a) => `${a.from}: ${outcomeWords(a)}`),
        'gather',
      );
      return;
    }
    // Rows M9 and M11.
    this.note(
      message.kind === 'internal' && message.to !== null
        ? `asha → ${message.to}: ${message.text}`
        : `asha: ${message.text}`,
    );
  }

  /**
   * A message's bubble: its sender, its addressee, a call's label, its time, its text, its files' lines (R8) and a
   * user's attachments' lines (image-generation R20).
   */
  private bubble(message: ChannelMessage, classes: readonly string[]): void {
    // A presence status (M1) carries no call, topic or files.
    const said = message.conversation === null ? undefined : message;
    const label = callLabel(said?.call?.role);
    const to = said?.topic !== undefined ? `topic ${said.topic}` : (message.to ?? 'everyone');
    const header = el(
      this.doc,
      'header',
      {},
      el(this.doc, 'span', { class: 'who' }, `${message.from} → ${to}`),
      ...(label === undefined ? [] : [el(this.doc, 'span', { class: 'chat-label' }, label)]),
      el(this.doc, 'time', { datetime: message.at }, clockTime(message.at)),
    );
    const returned = said?.files ?? [];
    const files = returned.map((f) => this.fileEntry(f));
    const attached = said?.attachments ?? [];
    const attachments = attached.map((a) => el(this.doc, 'p', { class: 'file-line attachment' }, attachmentWords(a)));
    // An agent's bubble carries its member's colour (portal-agent-activity R2); a user's does not.
    const colour: Readonly<Record<string, string>> = classes.includes('from-agent')
      ? { 'data-colour': String(this.colours.of(message.channel, message.from)) }
      : {};
    const article = el(
      this.doc,
      'article',
      { class: classes.join(' '), 'data-from': message.from, ...colour },
      header,
      el(this.doc, 'p', { class: 'text' }, message.text),
      ...files,
      ...attachments,
    );
    this.append(article);
    this.showPreviews(article, returned, this.heldImages(attached));
  }

  /** The attachments this page sent and still holds, each taken from the held files once its bubble shows it (R20). */
  private heldImages(attached: readonly Attachment[]): HeldImage[] {
    return attached.flatMap((a) => {
      const file = this.sentFiles.get(a.sha256);
      this.sentFiles.delete(a.sha256);
      return file === undefined ? [] : [{ name: attachmentName(a), file }];
    });
  }

  /** A returned file's line, and, when the thread can fetch files, its Download button and what the save did (R18). */
  private fileEntry(file: ReturnedFile): HTMLElement {
    const line = el(this.doc, 'p', { class: 'file-line' }, fileLine(file).replace(/\n$/, ''));
    const source = this.files;
    if (source === undefined) return line;
    const status = el(this.doc, 'span', { class: 'muted' });
    const button = el(this.doc, 'button', { type: 'button', class: 'download' }, `Download ${file.name}`);
    button.addEventListener('click', () => {
      void (async () => {
        button.disabled = true;
        status.textContent = ' downloading…';
        try {
          const saved = await source.save(file);
          status.textContent = saved ? ` saved through the browser (${String(file.size)} bytes, sha256 checked)` : '';
        } finally {
          button.disabled = false;
        }
      })();
    });
    line.append(' ', button, status);
    return line;
  }

  /**
   * R18: the first MAX_INLINE_PREVIEWS previewable files of a bubble, drawn as they arrive, in order; the lines stay.
   * A user's attachments this page holds (image-generation R20) are drawn at once from its own bytes, as many.
   * A video plays where an image is drawn (video-generation R20), a `.wav` plays in an audio player and a `.md` is
   * drawn as its text (docs/plans/archive/film-crew.md R26): the same rule, the same count, the same cap.
   */
  private showPreviews(article: HTMLElement, returned: readonly ReturnedFile[], held: readonly HeldImage[]): void {
    const loader = this.files;
    const images = returned.filter((f) => isPreviewable(f.name)).slice(0, MAX_INLINE_PREVIEWS);
    const local = held.filter((h) => isPreviewableMedia(h.name)).slice(0, MAX_INLINE_PREVIEWS);
    if (loader === undefined || images.length + local.length === 0) return;
    const entry = this.liveEntry(loader, article, images);
    local.forEach((h) => {
      this.addPreview(loader, entry, h.name, h.file);
    });
    this.startLoading(loader, entry);
  }

  /**
   * A bubble's previews made live: the newest of the MAX_PREVIEW_MESSAGES the thread keeps. The oldest past that is
   * dropped, and keeps a `Show` button when it has returned files to fetch again (film-crew R26), so every artifact of
   * a long production can be seen again with no more than MAX_PREVIEW_MESSAGES bubbles' previews live.
   */
  private liveEntry(loader: ThreadFiles, article: HTMLElement, returned: readonly ReturnedFile[]): PreviewEntry {
    const entry: PreviewEntry = { article, returned, urls: [], images: [], dropped: new AbortController() };
    this.previewEntries.push(entry);
    const trimmed = this.previewEntries.splice(0, this.previewEntries.length - MAX_PREVIEW_MESSAGES);
    for (const old of trimmed) {
      this.dropPreviews(old);
      if (old.returned.length > 0) this.offerShow(loader, old);
    }
    return entry;
  }

  /** Fetches and draws `entry`'s returned files, in order, tracked until it settles. */
  private startLoading(loader: ThreadFiles, entry: PreviewEntry): void {
    if (entry.returned.length === 0) return;
    const load = this.loadPreviews(loader, entry.returned, entry).finally(() => {
      this.loading.delete(load);
    });
    this.loading.add(load);
  }

  /**
   * The `Show` button of a bubble whose previews the thread dropped (film-crew R26): a click takes the button away and
   * fetches and draws the bubble's previews again, as the newest of the live ones — which drops the oldest.
   */
  private offerShow(loader: ThreadFiles, old: PreviewEntry): void {
    const count = String(old.returned.length);
    const button = el(
      this.doc,
      'button',
      { type: 'button', class: 'show-previews', title: `Show this message's ${count} previews again` },
      'Show',
    );
    button.addEventListener('click', () => {
      button.remove();
      this.startLoading(loader, this.liveEntry(loader, old.article, old.returned));
    });
    old.article.append(button);
  }

  /**
   * One image, video or sound in `entry`'s bubble, from `blob`: an image as a link that opens it in a new tab
   * (portal-agent-activity R1), a video as a player with its own controls and a poster-sized frame, and under it a link
   * that opens the same object URL in a new window (video-generation R20, amended 2026-11-15: a click on the player
   * stays its play and pause), a sound as `<audio controls preload="metadata">` titled with its name (film-crew R26).
   * Each object URL is revoked with the message. A returned file's Download button stays either way.
   */
  private addPreview(loader: ThreadFiles, entry: PreviewEntry, name: string, blob: Blob): void {
    const url = loader.createUrl(blob, previewMediaType(name));
    entry.urls.push(url);
    if (isPreviewableAudio(name)) {
      this.place(
        entry,
        el(this.doc, 'audio', { class: 'preview audio', src: url, controls: '', preload: 'metadata', title: name }),
      );
      return;
    }
    // A click opens the full image in a new tab (portal-agent-activity R1); a video's controls are its own, and its
    // link under it opens it in a new window.
    const preview = isPreviewableVideo(name)
      ? el(
          this.doc,
          'span',
          { class: 'preview-video' },
          el(this.doc, 'video', { class: 'preview video', src: url, controls: '', preload: 'metadata' }),
          el(
            this.doc,
            'a',
            {
              class: 'preview-open',
              href: url,
              target: '_blank',
              rel: 'noopener',
              title: `Open ${name} in a new window`,
            },
            'Open in new window',
          ),
        )
      : el(
          this.doc,
          'a',
          { class: 'preview-link', href: url, target: '_blank', rel: 'noopener' },
          el(this.doc, 'img', { class: 'preview', alt: name, src: url }),
        );
    this.place(entry, preview);
  }

  /**
   * A returned document in `entry`'s bubble (docs/plans/archive/film-crew.md R26): its first DOCUMENT_PREVIEW_MAX_BYTES bytes as
   * the text of a `<pre>` inside `<details><summary>name</summary>` — one text node, never HTML, so a tag in it is
   * shown, not made — and, for a longer file, how many bytes are not shown. No object URL is made for it.
   */
  private async addDocument(entry: PreviewEntry, name: string, blob: Blob): Promise<void> {
    const text = await blob.slice(0, DOCUMENT_PREVIEW_MAX_BYTES).text();
    if (entry.dropped.signal.aborted) return;
    const left = blob.size - DOCUMENT_PREVIEW_MAX_BYTES;
    this.place(
      entry,
      el(
        this.doc,
        'details',
        { class: 'preview-document' },
        el(this.doc, 'summary', {}, name),
        el(this.doc, 'pre', {}, text),
        ...(left > 0
          ? [
              el(
                this.doc,
                'p',
                { class: 'muted' },
                `${String(left)} more bytes are not shown: Download ${name} has the whole file.`,
              ),
            ]
          : []),
      ),
    );
  }

  /** Puts one preview at the end of `entry`'s bubble, and keeps it as the entry's, to be taken out with it. */
  private place(entry: PreviewEntry, preview: HTMLElement): void {
    entry.images.push(preview);
    this.follow(() => {
      entry.article.append(preview);
    });
  }

  private async loadPreviews(loader: ThreadFiles, images: readonly ReturnedFile[], entry: PreviewEntry): Promise<void> {
    const { signal } = entry.dropped;
    // The thread was cleared, or the message trimmed: no image of it is loaded, and none on its way is shown.
    const dropped = (): boolean => signal.aborted;
    for (const file of images) {
      if (dropped()) return;
      const blob = await loader.load(file, signal);
      if (blob === undefined || dropped()) continue;
      if (isPreviewableDocument(file.name)) await this.addDocument(entry, file.name, blob);
      else this.addPreview(loader, entry, file.name, blob);
    }
  }

  /** Takes a message's previews out and revokes their object URLs, its file lines staying (R18). */
  private dropPreviews(entry: PreviewEntry): void {
    entry.dropped.abort();
    for (const image of entry.images) image.remove();
    for (const url of entry.urls) this.files?.revokeUrl(url);
    entry.images.length = 0;
    entry.urls.length = 0;
  }

  /**
   * A centred note (R8, R15, R17) — a failure, a warning, a gather or a tool call's end (portal-agent-activity R6) when
   * `kind` says so — with its lines under it when given.
   */
  note(text: string, lines: readonly string[] = [], kind?: 'failure' | 'warning' | 'gather' | 'tool'): void {
    this.append(
      el(
        this.doc,
        'div',
        { class: kind === undefined ? 'note' : `note ${kind}` },
        el(this.doc, 'p', {}, text),
        ...lines.map((line) => el(this.doc, 'p', { class: 'note-line' }, line)),
      ),
    );
  }

  /** The agents whose lamp is amber now, one `is writing…` line each, always last in the thread (R8), after the tool lines. */
  setWriting(handles: readonly string[]): void {
    const shown = [...this.writingLines.children].map((c) => c.getAttribute('data-handle'));
    if (shown.join(' ') === handles.join(' ')) return;
    this.follow(() => {
      this.writingLines.replaceChildren(
        ...handles.map((h) => el(this.doc, 'p', { class: 'writing', 'data-handle': h }, `${h} is writing…`)),
      );
    });
  }

  private append(node: HTMLElement): void {
    this.follow(() => this.root.insertBefore(node, this.toolLines));
  }

  /** Makes a change, then scrolls to the newest entry unless the user had scrolled up more than FOLLOW_WITHIN_PX. */
  private follow(change: () => void): void {
    const root = this.root;
    const atEnd = root.scrollHeight - root.scrollTop - root.clientHeight <= FOLLOW_WITHIN_PX;
    change();
    if (atEnd) root.scrollTop = root.scrollHeight;
  }
}
