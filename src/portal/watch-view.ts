// The watch view (docs/plans/archive/portal.md R5, R9, R10; docs/plans/archive/portal-scene-chat.md R5a, R7–R9, R15, R17): every event
// of `GET /v1/channel` for a named channel, as a chat thread (or, in the command-line view, each line as `--watch`
// prints it, and in the details area as `--watch --verbose` prints it); the channel drawn as a scene of robots beside
// it, one height with it; the teams and recipes on the channel above both; each online agent's telemetry, asked for
// every 1,000 ms while the watch is open; a message box under the thread, its files picked or dropped on it uploaded
// as the Send view uploads them (docs/plans/archive/image-generation.md R20); Run demo, which runs a pattern demo's
// page on a fresh channel while it is watched; and Stop demo, which stops that demo's agents once it has run, then
// the model servers no agent still needs (docs/plans/archive/portal-demo-stop.md R5, R6).

import {
  ChannelStopPrinter,
  DeltaPrinter,
  EXIT,
  WATCH_CLOSED,
  WatchPrinter,
  errorReasonOf,
  noAgentOnChannelLine,
  observeWatchEvent,
  type Out,
} from '../shared/lines.js';
import {
  NAME_PATTERN,
  Routes,
  type ChannelStopEvent,
  type ConversationRequest,
  type Demo,
  type DemoProblem,
  type DemoScenario,
  type DemosResponse,
  type ReturnedFile,
  type TelemetryResponse,
  type WatchEvent,
} from '../shared/protocol.js';
import { present } from '../shared/assert-present.js';
import { isPreviewableImage, isPreviewableVideo, previewMediaType } from '../shared/files.js';
import { byCodeUnit } from '../shared/order.js';
import { defaultRecipient } from '../shared/recipient.js';
import {
  isWorkflow,
  workflowChannel,
  workflowInstallingLine,
  workflowStaysLine,
  type Workflow,
  type WorkflowProblem,
  type WorkflowsResponse,
} from '../shared/workflow.js';
import { attachFiles } from './attach-files.js';
import type { AgentColours } from './agent-colour.js';
import { ChatThread, type ThreadClock, type ThreadFiles } from './chat-thread.js';
import type { DaemonClient, DownloadAnswer } from './client.js';
import { converse } from './converse.js';
import { appendText, byId, clear, el, show } from './dom.js';
import { launchAgents } from './launch-view.js';
import { SceneRenderer } from './scene-draw.js';
import { SceneSim } from './scene-sim.js';
import { Lines, persistedCheckbox, report, saveReturnedFile, showFailure } from './view.js';

/** The select option for one listed demo (R16, R17): disabled with its reason when it cannot be chosen. */
function demoOption(doc: Document, d: Demo | DemoProblem): HTMLOptionElement {
  if ('problem' in d)
    return el(doc, 'option', { value: d.pattern, disabled: '' }, `${d.pattern} — cannot run: ${d.problem}`);
  if (d.runnable) return el(doc, 'option', { value: d.pattern }, `${d.pattern} · ${d.title}`);
  return el(doc, 'option', { value: d.pattern, disabled: '' }, `${d.pattern} · ${d.title} — ${d.reason}`);
}

/**
 * The select option for one listed workflow (docs/plans/archive/workflows.md R4): a problem shown, not selectable; one whose
 * team's host pack is being installed shown with that note, and selectable, as the CLI runs it: its launch waits for
 * the install (host-pack-auto-install R6, R3).
 */
function workflowOption(doc: Document, w: Workflow | WorkflowProblem): HTMLOptionElement {
  if (!isWorkflow(w)) return el(doc, 'option', { value: w.name, disabled: '' }, `${w.name}: ${w.problem}`);
  const note = w.installing === undefined ? '' : ` — ${w.installing}`;
  return el(doc, 'option', { value: w.name }, `${w.title} (${w.name})${note}`);
}

/** How often the open watch asks for telemetry (R10). */
const TELEMETRY_EVERY_MS = 1_000;

/** Where a step names its previous step's conversation (portal-scene-chat R16, R17). */
const PREVIOUS = '@previous';

/** The line the message box and Run demo show when the page holds no user ID (R15, R17). */
const NO_USER = 'This page has no user ID: type one in the send view (asha --portal user=<id> opens a page with one).';
/** The note when files are picked and the message box is empty: a message needs its words, as an edit's instruction. */
const FILES_NEED_TEXT = 'Type a message to send with the file, such as what to change in an image: the file is kept.';

export class WatchView {
  private watching: AbortController | undefined;
  private readonly lines: Lines;
  private readonly thread: ChatThread;
  private readonly state: HTMLElement;
  private readonly button: HTMLButtonElement;
  private readonly canvas: HTMLCanvasElement;
  private readonly table: HTMLTableSectionElement;
  private readonly teams: HTMLElement;
  private readonly reduced: MediaQueryList;
  private readonly composeForm: HTMLFormElement;
  private readonly composeTo: HTMLSelectElement;
  private readonly composeText: HTMLTextAreaElement;
  private readonly composeFiles: HTMLInputElement;
  /** The files picked or dropped on the box, shown before Send: an image's thumbnail, each one's name and size. */
  private readonly composePicked: HTMLElement;
  /** The object URLs of the thumbnails shown in {@link composePicked}, revoked when it changes. */
  private pickedUrls: string[] = [];
  private readonly demoSelect: HTMLSelectElement;
  private readonly demoRun: HTMLButtonElement;
  private readonly demoStop: HTMLButtonElement;
  private readonly workflowSelect: HTMLSelectElement;
  private readonly workflowRun: HTMLButtonElement;
  /** The channel the last Run demo launched its team on, until Stop demo has stopped it (portal-demo-stop R5). */
  private demoChannel: string | undefined;
  /** The channel the open watch, or the one being opened, is on. */
  private watchedChannel: string | undefined;
  private demoStopping = false;
  private sim: SceneSim | undefined;
  private renderer: SceneRenderer | undefined;
  private frame: number | undefined;
  private last: number | undefined;
  private channel = '';
  private telemetryAnswer: TelemetryResponse | undefined;
  /**
   * The user picked a To this watch (docs/plans/archive/team-default-recipient.md R7): from then on the box keeps their choice,
   * and the team's entry is no longer filled in.
   */
  private toChosen = false;
  private demoRunning = false;
  /**
   * A workflow run's returned files, each fetched once before its channel's stop removes them (workflows R4; the code
   * review of text-to-image step 4, R1-DESIGN-002), by file id: the thread's preview and Download read from here
   * first. Emptied when the next workflow runs.
   */
  private readonly kept = new Map<string, DownloadAnswer>();
  /** The open watch's run, settled when it ends. */
  private watchRun: Promise<void> | undefined;
  /** Settles true once the open watch's stream said `watching`, false if the watch ended first. */
  private watchOpened: Promise<boolean> = Promise.resolve(false);

  constructor(
    private readonly win: Window,
    private readonly client: DaemonClient,
    private readonly user: string | undefined,
    /** The page's agents' colours, shared with the Send view (portal-agent-activity R2). */
    private readonly colours: AgentColours,
  ) {
    const doc = win.document;
    this.state = byId(doc, 'watch-state', HTMLElement);
    this.button = byId(doc, 'watch-button', HTMLButtonElement);
    this.canvas = byId(doc, 'scene', HTMLCanvasElement);
    this.table = byId(doc, 'telemetry-rows', HTMLTableSectionElement);
    this.teams = byId(doc, 'watch-teams', HTMLElement);
    this.thread = new ChatThread(
      doc,
      byId(doc, 'watch-thread', HTMLElement),
      this.threadClock(),
      colours,
      this.threadFiles(),
    );
    this.lines = new Lines(doc, 'lines watch-lines');
    const output = byId(doc, 'watch-output', HTMLElement);
    output.append(this.lines.root);
    this.reduced = win.matchMedia('(prefers-reduced-motion: reduce)');
    const details = byId(doc, 'watch-details', HTMLInputElement);
    details.addEventListener('change', () => this.lines.root.classList.toggle('verbose', details.checked));
    // R9: the command-line view replaces the thread; Show details applies to it alone (R8).
    persistedCheckbox(win, byId(doc, 'watch-cli', HTMLInputElement), 'asha.portal.watch-cli', (cli) => {
      show(output, cli);
      show(this.thread.root, !cli);
      details.disabled = !cli;
    });
    byId(doc, 'watch-form', HTMLFormElement).addEventListener('submit', (e) => {
      e.preventDefault();
      if (this.watching !== undefined) this.stop();
      else this.begin(byId(doc, 'watch-channel', HTMLInputElement).value.trim() || 'main');
    });
    this.composeForm = byId(doc, 'compose-form', HTMLFormElement);
    this.composeTo = byId(doc, 'compose-to', HTMLSelectElement);
    this.composeText = byId(doc, 'compose-text', HTMLTextAreaElement);
    this.composeFiles = byId(doc, 'compose-files', HTMLInputElement);
    this.composePicked = byId(doc, 'compose-picked', HTMLElement);
    // The paperclip inside the field opens the picker the same way clicking its (hidden) input does (the owner,
    // 2026-11-06): the visible control is the icon, as a chat app's composer has it.
    byId(doc, 'compose-attach', HTMLButtonElement).addEventListener('click', () => {
      this.composeFiles.click();
    });
    this.composeFiles.addEventListener('change', () => {
      this.showPicked([...(this.composeFiles.files ?? [])]);
    });
    byId(doc, 'compose-as', HTMLElement).textContent = user === undefined ? NO_USER : `as ${user}`;
    this.composeTo.addEventListener('change', () => {
      this.toChosen = true;
    });
    this.composeForm.addEventListener('submit', (e) => {
      e.preventDefault();
      void this.post();
    });
    // R15: Return sends, unless an input method is composing; Shift+Return is a new line.
    this.composeText.addEventListener('keydown', (e) => {
      if (e.key !== 'Enter' || e.shiftKey || e.isComposing) return;
      e.preventDefault();
      void this.post();
    });
    // The field is one line and grows with its text, as a chat app's composer does (the owner,
    // 2026-11-06): the text and its icons line up on one line, and the icons stay at the bottom once it grows.
    this.composeText.addEventListener('input', () => {
      this.growCompose();
    });
    // image-generation R20: files dropped on the box are its files, as if picked; a drag of anything else (text into
    // the message) is left to the browser.
    this.composeForm.addEventListener('dragover', (e) => {
      if (e.dataTransfer?.types.includes('Files') === true) e.preventDefault();
    });
    this.composeForm.addEventListener('drop', (e) => {
      const dropped = e.dataTransfer?.files;
      if (dropped === undefined || dropped.length === 0) return;
      e.preventDefault();
      this.composeFiles.files = dropped;
      this.showPicked([...dropped]);
    });
    this.demoSelect = byId(doc, 'demo-select', HTMLSelectElement);
    this.demoRun = byId(doc, 'demo-run', HTMLButtonElement);
    this.demoStop = byId(doc, 'demo-stop', HTMLButtonElement);
    this.demoStop.addEventListener('click', () => void this.stopDemo());
    this.demoSelect.addEventListener('change', () => {
      this.enableDemo();
    });
    byId(doc, 'demo-form', HTMLFormElement).addEventListener('submit', (e) => {
      e.preventDefault();
      void this.runDemo(this.demoSelect.value);
    });
    this.workflowSelect = byId(doc, 'workflow-select', HTMLSelectElement);
    this.workflowRun = byId(doc, 'workflow-run', HTMLButtonElement);
    this.workflowSelect.addEventListener('change', () => {
      this.enableDemo();
    });
    byId(doc, 'workflow-form', HTMLFormElement).addEventListener('submit', (e) => {
      e.preventDefault();
      void this.runWorkflow(this.workflowSelect.value);
    });
    win.addEventListener('resize', () => {
      this.fit();
      // A line wraps at another width: the field is sized again to its text (R15's box).
      this.growCompose();
    });
    this.reduced.addEventListener('change', () => {
      this.animate();
    });
  }

  /** Whether a watch is open. */
  open(): boolean {
    return this.watching !== undefined;
  }

  /**
   * Each time the Watch tab is shown (app.ts): the scene sized to its box again, since a resize while the view was
   * hidden is skipped, then the demos read again (R17), and the workflows (docs/plans/archive/workflows.md R4).
   */
  async shown(): Promise<void> {
    this.fit();
    // The field was texted in while hidden, or the window resized then: its text wraps at another width now.
    this.growCompose();
    await this.refreshDemos();
    await this.refreshWorkflows();
  }

  /**
   * Sizes the scene to its canvas's box and lays it out again, drawing it when still. Nothing before a watch, nor while
   * the canvas has no box: the view is hidden, and a 0×0 size would collapse every robot until the next resize.
   */
  private fit(): void {
    if (this.sim === undefined || this.renderer === undefined) return;
    const box = this.canvas.getBoundingClientRect();
    if (box.width === 0 || box.height === 0) return;
    const size = this.renderer.size(this.win.devicePixelRatio);
    this.sim.layout(size.width, size.height);
    if (this.frame === undefined) this.renderer.draw(false);
  }

  /** R17: the demos read again, each time the view is shown. */
  async refreshDemos(): Promise<void> {
    try {
      this.fillDemos(await this.readDemos());
    } catch (error) {
      this.demoSelect.replaceChildren(el(this.win.document, 'option', { value: '' }, 'the demos could not be read'));
      this.enableDemo();
      await showFailure(this.client, error, (line) => {
        this.thread.note(line.replace(/\n$/, ''), [], 'failure');
      });
    }
  }

  /** docs/plans/archive/workflows.md R4: the workflows read again, each time the view is shown. */
  async refreshWorkflows(): Promise<void> {
    try {
      await this.listWorkflows();
    } catch (error) {
      await showFailure(this.client, error, (line) => {
        this.thread.note(line.replace(/\n$/, ''), [], 'failure');
      });
    }
  }

  /**
   * R4's listing, read and shown in the drop-down: each read, when the view is shown and when Run workflow is pressed.
   * A read that fails leaves `the workflows could not be read` as the one option, so Run workflow is disabled, and
   * throws for its caller to show and report; never the last listing left on offer (the unit-test review's R2-SEM-011).
   */
  private async listWorkflows(): Promise<WorkflowsResponse> {
    try {
      const answer = (await this.client.json<WorkflowsResponse>('GET', Routes.workflows)).body;
      this.fillWorkflows(answer);
      return answer;
    } catch (error) {
      const failed = el(this.win.document, 'option', { value: '' }, 'the workflows could not be read');
      this.workflowSelect.replaceChildren(failed);
      this.enableDemo();
      throw error;
    }
  }

  private fillWorkflows(answer: WorkflowsResponse): void {
    const doc = this.win.document;
    const kept = this.workflowSelect.value;
    const head = answer.shipped
      ? el(doc, 'option', { value: '' }, 'choose a workflow')
      : el(doc, 'option', { value: '' }, 'the workflows come with a checkout of asha (workflows/)');
    this.workflowSelect.replaceChildren(head, ...answer.workflows.map((w) => workflowOption(doc, w)));
    if ([...this.workflowSelect.options].some((o) => o.value === kept && !o.disabled)) this.workflowSelect.value = kept;
    this.enableDemo();
  }

  private async readDemos(): Promise<DemosResponse> {
    return (await this.client.json<DemosResponse>('GET', Routes.demos)).body;
  }

  private fillDemos(answer: DemosResponse): void {
    const doc = this.win.document;
    const kept = this.demoSelect.value;
    const options = answer.demos.map((d) => demoOption(doc, d));
    const head = answer.shipped
      ? el(doc, 'option', { value: '' }, 'choose a pattern demo')
      : el(doc, 'option', { value: '' }, 'the pattern demos come with a checkout of asha (docs/patterns/)');
    this.demoSelect.replaceChildren(head, ...options);
    if ([...this.demoSelect.options].some((o) => o.value === kept && !o.disabled)) this.demoSelect.value = kept;
    this.enableDemo();
  }

  /** Run demo's and Run workflow's state: either disabled while a demo or a workflow runs, or a stop does (R4). */
  private enableDemo(): void {
    const busy = this.demoRunning || this.demoStopping || this.user === undefined;
    this.demoRun.disabled = busy || this.demoSelect.value === '';
    this.demoRun.title = this.user === undefined ? NO_USER : '';
    this.workflowRun.disabled = busy || this.workflowSelect.value === '';
    this.workflowRun.title = this.user === undefined ? NO_USER : '';
    // R5: shown once a demo has run, while its channel is the one watched and has an agent online; hidden while a demo runs.
    show(
      this.demoStop,
      !this.demoRunning &&
        this.demoChannel !== undefined &&
        this.watchedChannel === this.demoChannel &&
        (this.sim?.online().length ?? 0) > 0,
    );
    this.demoStop.disabled = this.demoStopping;
  }

  private stop(): void {
    // The box posts to the watched channel: gone at once, never left posting to a watch that is ending (R15).
    show(this.composeForm, false);
    this.watching?.abort();
  }

  /** Opens a watch of `channel`, its run kept so a demo can wait for it to open or end. */
  private begin(channel: string): void {
    this.watchedChannel = channel;
    this.enableDemo();
    // Assigned synchronously below, inside the Promise's executor, which runs before `new Promise` returns.
    let opened!: (value: boolean) => void;
    this.watchOpened = new Promise<boolean>((resolve) => {
      opened = resolve;
    });
    this.watchRun = this.start(channel, opened).finally(() => {
      opened(false);
    });
  }

  private async start(channel: string, opened: (value: boolean) => void): Promise<void> {
    const out = this.lines.out();
    if (!NAME_PATTERN.test(channel)) {
      out.stderr(`✗ ${JSON.stringify(channel)} is not a channel name (${String(NAME_PATTERN)})\n`);
      this.thread.note(`✗ ${JSON.stringify(channel)} is not a channel name (${String(NAME_PATTERN)})`, [], 'failure');
      return;
    }
    const controller = new AbortController();
    this.watching = controller;
    this.channel = channel;
    byId(this.win.document, 'watch-channel', HTMLInputElement).value = channel;
    this.button.textContent = 'Stop watching';
    this.state.textContent = `Watching channel ${channel}.`;
    clear(this.lines.replies);
    clear(this.lines.errors);
    clear(this.lines.details);
    clear(this.table);
    clear(this.teams);
    this.thread.clear();
    this.telemetryAnswer = undefined;
    this.toChosen = false;
    show(this.composeForm, true);
    // A draft kept from the last watch is still in the box: it is sized to its text now that it has a box again.
    this.growCompose();
    // A new scene for each watch: what it draws comes only from this watch's events. The previous scene's frame loop
    // ends here: left pending, its frame kept animate() from starting the new scene's, which was then never drawn.
    if (this.frame !== undefined) this.win.cancelAnimationFrame(this.frame);
    this.frame = undefined;
    this.renderer = undefined;
    // A canvas of the scene's own to measure text with, for each robot's personal space (portal-scene-chat R5c): the
    // scene's canvas changes its font while it draws.
    const ruler = this.win.document.createElement('canvas').getContext('2d');
    if (ruler === null) throw new Error("the browser gave no 2D context to measure the scene's text with");
    const measure = (text: string, font: string): number => {
      ruler.font = font;
      return ruler.measureText(text).width;
    };
    const sim = new SceneSim({ width: 1, height: 1, rng: Math.random, now: () => this.win.performance.now(), measure });
    this.sim = sim;
    this.fillTo();
    const renderer = new SceneRenderer(this.canvas, sim, this.win, (handle) => this.colours.of(channel, handle));
    this.renderer = renderer;
    const size = renderer.size(this.win.devicePixelRatio);
    sim.layout(size.width, size.height);
    this.animate();
    const deltas = new DeltaPrinter(out.progress);
    const printed = deltas.around(out);
    const printer = new WatchPrinter(printed, deltas, '; Stop watching to end it');
    let errorReason: string | undefined;
    const telemetry = this.pollTelemetry(channel, controller.signal, sim);
    try {
      const outcome = await this.client.stream(
        `${Routes.channel}?name=${encodeURIComponent(channel)}`,
        { method: 'GET' },
        (raw) => {
          const event = raw as WatchEvent;
          errorReason = errorReasonOf(event);
          this.canvas.setAttribute('data-event-at', String(this.win.performance.now()));
          // Each agent's colour (portal-agent-activity R2): the roster's members first, in the order AgentColours.seed
          // gives them, then each joining one in turn — so the scene and the thread, drawn below, agree.
          if (event.type === 'watching') this.colours.seed(channel, event.agents);
          if (event.type === 'agent_joined') this.colours.seed(channel, [event.agent]);
          // A still scene (reduced motion) shows only the latest event's speech and arcs, with every work bubble and card.
          if (this.frame === undefined) sim.settle();
          observeWatchEvent(event, sim);
          observeWatchEvent(event, this.thread);
          this.thread.setWriting(sim.writing());
          if (event.type === 'watching') opened(true);
          if (event.type === 'watching' || event.type === 'agent_joined' || event.type === 'agent_left') {
            this.fillTo();
            this.enableDemo();
          }
          if (this.frame === undefined) renderer.draw(false);
          return printer.handle(event) === 'failed';
        },
        controller.signal,
      );
      deltas.end();
      if (outcome === 'done' && errorReason !== undefined) {
        await report(this.client, 'stream_error', `${Routes.channel} ${errorReason}`, out.stderr);
      } else if (outcome === 'ended') {
        out.stderr(WATCH_CLOSED);
        this.thread.note(WATCH_CLOSED.replace(/\n$/, ''), [], 'failure');
        const cut = this.client.cut(Routes.channel);
        await report(this.client, present(cut.reason, 'cut.reason'), present(cut.detail, 'cut.detail'), out.stderr);
      }
      this.state.textContent =
        outcome === 'aborted'
          ? `Stopped watching channel ${channel}.`
          : `The watch of channel ${channel} ended; see the chat or its command-line view.`;
    } catch (error) {
      deltas.end();
      const shown = await showFailure(this.client, error, (line) => {
        out.stderr(line);
        this.thread.note(line.replace(/\n$/, ''), [], 'failure');
      });
      this.state.textContent =
        shown === 'stopping'
          ? 'The daemon is stopping.'
          : `The watch of channel ${channel} failed; see the chat or its command-line view.`;
    } finally {
      controller.abort();
      await telemetry;
      if (this.watching === controller) {
        this.watching = undefined;
        show(this.composeForm, false);
      }
      this.button.textContent = 'Watch';
    }
  }

  /**
   * R15's To choice: everyone, then each agent online in the watch's join order. Until the user picks one, it is the
   * entry member of the one team online, from the latest telemetry answer (team-default-recipient R7), else everyone.
   */
  private fillTo(): void {
    const doc = this.win.document;
    const kept = this.composeTo.value;
    const agents = this.sim?.online() ?? [];
    // Rebuilt only when the agents changed: each telemetry answer calls this too, and a rebuild under an open list
    // would close it or move its highlighted option while the user picks (the short code review's R1-DESIGN-001).
    const values = [...this.composeTo.options].map((o) => o.value);
    if (values.join('\n') !== ['', ...agents].join('\n'))
      this.composeTo.replaceChildren(
        el(doc, 'option', { value: '' }, 'everyone'),
        ...agents.map((a) => el(doc, 'option', { value: a }, a)),
      );
    const wanted = this.toChosen ? kept : this.entryHandle();
    const value = agents.includes(wanted) ? wanted : '';
    if (this.composeTo.value !== value) this.composeTo.value = value;
  }

  /** The handle of the one team online's entry member, by the latest telemetry answer; '' (everyone) when none (R7). */
  private entryHandle(): string {
    const answer = this.telemetryAnswer;
    if (answer === undefined) return '';
    const recipient = defaultRecipient(answer.agents);
    return recipient.kind === 'agent' ? recipient.handle : '';
  }

  /**
   * The thread's returned files (3d-modeler R18): an image's bytes through the authenticated download, size and sha256
   * checked, shown from an object URL, and every file's Download button, saved as the Send view saves. A download that fails leaves the file line, is said in the thread and in the
   * command-line view, and is reported as a failed download is anywhere in the portal.
   */
  /** The thread's clock (portal-agent-activity R6): the page's own, and its timers. */
  private threadClock(): ThreadClock {
    return {
      now: () => this.win.performance.now(),
      after: (ms, tick) => {
        const id = this.win.setTimeout(tick, ms);
        return () => {
          this.win.clearTimeout(id);
        };
      },
    };
  }

  private threadFiles(): ThreadFiles {
    const say = (text: string): void => {
      this.lines.out().stderr(text);
      this.thread.note(text.trimEnd(), [], 'failure');
    };
    return {
      load: async (file, signal) => {
        try {
          const got = await this.fileBytes(file);
          // The thread no longer shows the message (a new watch, or trimmed): its failure is not this watch's to say.
          if (signal.aborted) return undefined;
          if (got.ok) return got.blob;
          say(`✗ preview ${file.name}: ${got.rule}\n`);
          if (got.report !== undefined) await report(this.client, got.report.reason, got.report.detail, say);
        } catch (error) {
          if (!signal.aborted) await showFailure(this.client, error, say);
        }
        return undefined;
      },
      createUrl: (blob, type) => URL.createObjectURL(new Blob([blob], { type })),
      revokeUrl: (url) => {
        URL.revokeObjectURL(url);
      },
      save: (file) => saveReturnedFile(this.win.document, this.client, file, say, (f) => this.fileBytes(f)),
    };
  }

  /** A returned file's bytes: the ones a workflow run kept before its stop, else fetched from the daemon now. */
  private fileBytes(file: ReturnedFile): Promise<DownloadAnswer> {
    const kept = this.kept.get(file.id);
    return kept === undefined ? this.client.download(file) : Promise.resolve(kept);
  }

  /**
   * Fetches each of a run's returned files once, before its channel's stop removes them (R1-DESIGN-002): a refusal is
   * kept as the answer the thread then gives, as a fetch after the stop would have; a failure is said in the thread
   * and the file is not kept.
   */
  private async keepFiles(files: readonly ReturnedFile[]): Promise<void> {
    for (const file of files) {
      if (this.kept.has(file.id)) continue;
      try {
        this.kept.set(file.id, await this.client.download(file));
      } catch (error) {
        await showFailure(this.client, error, (line) => {
          this.thread.note(line.replace(/\n$/, ''), [], 'failure');
        });
      }
    }
  }

  /** The thread's notes for a conversation's ✗ and ⚠ lines (R15, R17); its other lines are not shown there. */
  private notes(): Out {
    const note = (text: string): void => {
      for (const line of text.split('\n'))
        if (line.startsWith('✗') || line.startsWith('⚠'))
          this.thread.note(line, [], line.startsWith('✗') ? 'failure' : 'warning');
    };
    return { stdout: () => undefined, stderr: note, progress: () => undefined };
  }

  /**
   * The files the box will send, shown as soon as they are picked or dropped (the owner, 2026-11-05: an upload showed
   * nothing until its message was sent): each one's `name (size bytes)`, a PNG's or JPEG's thumbnail drawn from the
   * page's own bytes, a picked MP4's or WebM's own player (video-generation R20), and Clear, which drops them all.
   * Empty: hidden. The previous previews' URLs are revoked.
   */
  private showPicked(files: readonly File[]): void {
    const doc = this.win.document;
    for (const url of this.pickedUrls) URL.revokeObjectURL(url);
    this.pickedUrls = [];
    const items = files.map((file) => {
      const line = `${file.name} (${String(file.size)} bytes)`;
      if (!isPreviewableImage(file.name) && !isPreviewableVideo(file.name))
        return el(doc, 'span', { class: 'picked' }, line);
      const url = URL.createObjectURL(new Blob([file], { type: previewMediaType(file.name) }));
      this.pickedUrls.push(url);
      const preview = isPreviewableVideo(file.name)
        ? el(doc, 'video', { class: 'picked video', src: url, controls: '', preload: 'metadata' })
        : el(doc, 'img', { src: url, alt: file.name });
      return el(doc, 'span', { class: 'picked' }, preview, line);
    });
    const clearButton = el(doc, 'button', { type: 'button' }, 'Clear');
    clearButton.addEventListener('click', () => {
      this.composeFiles.value = '';
      this.showPicked([]);
    });
    this.composePicked.replaceChildren(...items, ...(files.length === 0 ? [] : [clearButton]));
    this.composePicked.hidden = files.length === 0;
  }

  /**
   * Sizes the message box's text field to its text, up to the stylesheet's maximum (R15's box; the owner, 2026-11-06:
   * one line that grows, as a chat app's composer). The height is reset to `auto` first, or the
   * field would keep the tallest height it ever had. A hidden box has no box to measure — its `scrollHeight` is 0 —
   * so it is sized when it is shown again, never while it is hidden.
   */
  private growCompose(): void {
    if (this.composeForm.hidden) return;
    this.composeText.style.height = 'auto';
    this.composeText.style.height = `${String(this.composeText.scrollHeight)}px`;
  }

  /**
   * R15: the message box's text posted to the watched channel, as the session's user, with the files picked or dropped
   * on it uploaded first as the Send view uploads them (image-generation R20); each one the daemon takes is handed to
   * the thread, so the message's bubble draws an image from the page's own bytes.
   */
  private async post(): Promise<void> {
    const text = this.composeText.value;
    if (this.watching === undefined) return;
    if (text.trim() === '') {
      // A message is its text (the daemon refuses an empty one): files picked with none are kept, and the box says
      // why nothing was sent, where the Send button said nothing before (the owner, 2026-11-05).
      if ((this.composeFiles.files?.length ?? 0) > 0) this.thread.note(FILES_NEED_TEXT, [], 'failure');
      return;
    }
    if (this.user === undefined) {
      this.thread.note(NO_USER, [], 'failure');
      return;
    }
    const to = this.composeTo.value;
    const request: ConversationRequest = {
      user: this.user,
      channel: this.channel,
      ...(to === '' ? {} : { to }),
      message: text,
    };
    const files = [...(this.composeFiles.files ?? [])];
    this.composeText.value = '';
    this.growCompose();
    this.composeFiles.value = '';
    this.showPicked([]);
    const sent = (file: File, sha256: string): void => {
      this.thread.sent(sha256, file);
    };
    const conversed = await converse({
      client: this.client,
      doc: this.win.document,
      request,
      out: this.notes(),
      ...(files.length === 0
        ? {}
        : { attach: (out: Out) => attachFiles({ client: this.client, request, files, out, sent }) }),
    });
    // Its conversation settled: whatever work in it is still drawn ends (R4).
    if (conversed.conversation !== undefined) this.sim?.concluded(conversed.conversation);
  }

  /**
   * One scenario's steps, sent in order as `user`, `@previous` replaced by the previous step's conversation; its
   * notes in the thread. Returns `'stopping'` once the daemon is stopping (its caller ends the demo on that alone),
   * else `'done'`.
   */
  private async runScenario(
    user: string,
    pattern: string,
    scenario: DemoScenario,
    bound: string,
  ): Promise<'stopping' | 'done'> {
    this.thread.note(scenario.id);
    const began = this.win.performance.now();
    let previous: string | undefined;
    const codes: string[] = [];
    let unsettled: string | undefined;
    for (const step of scenario.steps) {
      if (step.conversation === PREVIOUS && previous === undefined) {
        unsettled = 'its previous step began no conversation to answer';
        break;
      }
      const request: ConversationRequest = {
        ...step,
        user,
        ...(step.conversation === PREVIOUS ? { conversation: present(previous, 'previous') } : {}),
      };
      const conversed = await converse({ client: this.client, doc: this.win.document, request, out: this.notes() });
      if (conversed.conversation !== undefined) this.sim?.concluded(conversed.conversation);
      previous = conversed.conversation;
      if (conversed.state === 'stopping') {
        this.thread.note(`✗ demo ${pattern}: the daemon is stopping`, [], 'failure');
        return 'stopping';
      }
      if (conversed.code === undefined) {
        unsettled = 'a step did not settle (its line above says why)';
        break;
      }
      codes.push(String(conversed.code));
    }
    const seconds = ((this.win.performance.now() - began) / 1_000).toFixed(1);
    const outcome = unsettled === undefined ? `exit ${codes.join(', ')}` : `stopped: ${unsettled}`;
    this.thread.note(
      `${scenario.id}: ${outcome} in ${seconds} s (bound ${bound} s)`,
      [],
      unsettled === undefined ? undefined : 'failure',
    );
    return 'done';
  }

  /**
   * R17: the chosen demo, read again for a fresh channel; that channel watched; the team launched there; each scenario's
   * steps sent in order as the session's user, `@previous` replaced by the previous step's conversation; its notes in
   * the thread; stopped at the first failure.
   */
  private async runDemo(pattern: string): Promise<void> {
    if (this.demoRunning || this.user === undefined || pattern === '') return;
    const user = this.user;
    this.demoRunning = true;
    this.enableDemo();
    try {
      const answer = await this.readDemos();
      this.fillDemos(answer);
      const demo = answer.demos.find((d): d is Demo => d.pattern === pattern && !('problem' in d));
      if (demo === undefined || !demo.runnable) {
        const reasonSuffix = demo === undefined ? '' : `: ${demo.reason}`;
        this.thread.note(`✗ ${pattern} cannot run from this page${reasonSuffix}`, [], 'failure');
        return;
      }
      if (this.watching !== undefined) {
        this.stop();
        await this.watchRun;
      }
      this.begin(demo.channel);
      // The watch is open before the launch, so the robots are seen joining; a watch that failed to open says why.
      if (!(await this.watchOpened)) return;
      this.thread.note(`demo ${demo.pattern} on channel ${demo.channel}`);
      const launched = await launchAgents(
        this.client,
        this.win.document,
        'team',
        demo.team,
        demo.channel,
        this.notes(),
      );
      // Cancel (licence-agreement R5): the demo not started, as the agreement's line said; nothing more called.
      if (launched === 'declined') return;
      if (launched !== 'done') {
        this.thread.note(`✗ demo ${demo.pattern}: the launch of team ${demo.team} failed`, [], 'failure');
        return;
      }
      // From here the team is on the channel, whatever its scenarios do: Stop demo ends it (R5).
      this.demoChannel = demo.channel;
      const bound = (demo.boundMs / 1_000).toFixed(0);
      // Every scenario runs, as the agent suite runs each: a scenario's outcome is its steps' exit codes as the CLI
      // gives them (several demos pass with an exit 1); only a launch failing, the page failing or the daemon stopping
      // ends the demo.
      for (const scenario of demo.scenarios) {
        const result = await this.runScenario(user, demo.pattern, scenario, bound);
        if (result === 'stopping') return;
      }
      this.thread.note(`its agents stay online on channel ${demo.channel}; Stop demo ends them`);
    } catch (error) {
      await showFailure(this.client, error, (line) => {
        this.thread.note(line.replace(/\n$/, ''), [], 'failure');
      });
    } finally {
      this.demoRunning = false;
      this.enableDemo();
    }
  }

  /**
   * docs/plans/archive/workflows.md R4: the chosen workflow, read again, run as `asha --run-workflow` runs it, on a channel of
   * the run's own (`<name>-<8 hex>`): that channel watched; the team launched there; the prompt sent to its member as
   * the session's user, the reply and its files in the thread as any reply's are; then the channel stopped, its lines
   * in the thread — unless the workflow says "stay" or the team asked a question, when Stop demo ends the team. A
   * failed launch stops what it left.
   */
  private async runWorkflow(name: string): Promise<void> {
    if (this.demoRunning || this.user === undefined || name === '') return;
    const user = this.user;
    this.demoRunning = true;
    this.enableDemo();
    let stopChannel: string | undefined;
    try {
      stopChannel = await this.workflowSteps(name, user);
    } catch (error) {
      await showFailure(this.client, error, (line) => {
        this.thread.note(line.replace(/\n$/, ''), [], 'failure');
      });
    } finally {
      this.demoRunning = false;
      this.enableDemo();
    }
    // Stop demo's own stop, on the run's channel (demoChannel), its lines in the thread.
    if (stopChannel !== undefined) await this.stopDemo();
  }

  /** runWorkflow's steps: the channel to stop after them, or undefined when the team is to stay or nothing launched. */
  private async workflowSteps(name: string, user: string): Promise<string | undefined> {
    const answer = await this.listWorkflows();
    const workflow = answer.workflows.find((w): w is Workflow => w.name === name && isWorkflow(w));
    if (workflow === undefined) {
      this.thread.note(`✗ workflow ${name} is not listed, or cannot run`, [], 'failure');
      return undefined;
    }
    const channel = workflowChannel(name, this.win.crypto.getRandomValues(new Uint8Array(4)));
    if (this.watching !== undefined) {
      this.stop();
      await this.watchRun;
    }
    // The new watch clears the thread that offered the last run's copies; a run refused above keeps both.
    this.kept.clear();
    this.begin(channel);
    if (!(await this.watchOpened)) return undefined;
    this.thread.note(`workflow ${name}: team ${workflow.team} on channel ${channel}`);
    if (workflow.installing !== undefined) this.thread.note(workflowInstallingLine(name, workflow.installing));
    const earlier = this.demoChannel;
    this.demoChannel = channel;
    const launched = await launchAgents(this.client, this.win.document, 'team', workflow.team, channel, this.notes());
    if (launched === 'declined') {
      // Cancel (licence-agreement R5): nothing launched, so nothing to stop, and Stop demo keeps the channel it had.
      this.demoChannel = earlier;
      return undefined;
    }
    if (launched !== 'done') {
      // A rollback can leave members online: the stop ends what the launch left.
      this.thread.note(`✗ workflow ${name}: the launch of team ${workflow.team} failed`, [], 'failure');
      return channel;
    }
    const seen = { asked: false };
    const returned: ReturnedFile[] = [];
    const conversed = await converse({
      client: this.client,
      doc: this.win.document,
      request: { channel, to: workflow.to, user, message: workflow.prompt },
      out: this.notes(),
      onEvent: (event) => {
        if (event.type !== 'message') return;
        if (event.message.asks === true) seen.asked = true;
        returned.push(...(event.message.files ?? []));
      },
    });
    if (conversed.conversation !== undefined) this.sim?.concluded(conversed.conversation);
    if (conversed.state === 'stopping') {
      this.thread.note(`✗ workflow ${name}: the daemon is stopping`, [], 'failure');
      return undefined;
    }
    const outcome = conversed.code === undefined ? 'did not settle' : `exit ${String(conversed.code)}`;
    this.thread.note(`workflow ${name}: ${outcome}`, [], conversed.code === EXIT.ok ? undefined : 'failure');
    if (workflow.end === 'stay' || seen.asked) {
      this.thread.note(workflowStaysLine(channel, seen.asked).replace(/\n$/, ''));
      return undefined;
    }
    // The stop removes the channel's files, which the thread's Download and previews fetch only when asked.
    await this.keepFiles(returned);
    return channel;
  }

  /**
   * Stop demo (docs/plans/archive/portal-demo-stop.md R5, R6): `POST /v1/channel/stop` for the last demo's channel, its lines
   * — what `asha --stop channel=` prints, by the same printer — in the thread and the command-line view; the watch
   * stays open, so the agents leave the scene as they stop. A failure is a failure note, reported to the daemon.
   */
  private async stopDemo(): Promise<void> {
    const channel = this.demoChannel;
    if (channel === undefined || this.demoStopping || this.demoRunning) return;
    this.demoStopping = true;
    this.enableDemo();
    const lines = this.lines.out();
    const noted = (text: string, kind?: 'failure'): void => {
      for (const line of text.split('\n')) if (line !== '') this.thread.note(line, [], kind);
    };
    const out: Out = {
      stdout: (text) => {
        lines.stdout(text);
        noted(text);
      },
      stderr: (text) => {
        lines.stderr(text);
        noted(text, 'failure');
      },
      progress: (text) => {
        lines.progress(text);
      },
    };
    const printer = new ChannelStopPrinter(out, channel);
    let code: number | undefined;
    let errorReason: string | undefined;
    try {
      const outcome = await this.client.stream(
        Routes.channelStop,
        { method: 'POST', body: { channel, source: 'portal' } },
        (raw) => {
          errorReason ??= errorReasonOf(raw);
          code = printer.handle(raw as ChannelStopEvent);
          return code !== undefined;
        },
        undefined,
        [404],
      );
      if (typeof outcome === 'object') {
        // Nothing left on the channel to stop (R1's 404): said, as the CLI says it, but as a plain note: nothing failed.
        lines.stderr(noAgentOnChannelLine(channel));
        noted(noAgentOnChannelLine(channel));
        code = EXIT.ok;
      } else if (outcome === 'ended') {
        code = printer.ended();
        const cut = this.client.cut(Routes.channelStop);
        await report(this.client, present(cut.reason, 'cut.reason'), present(cut.detail, 'cut.detail'), out.stderr);
      }
      if (errorReason !== undefined)
        await report(this.client, 'stream_error', `${Routes.channelStop} ${errorReason}`, out.stderr);
    } catch (error) {
      await showFailure(this.client, error, out.stderr);
    } finally {
      if (code === EXIT.ok) this.demoChannel = undefined;
      this.demoStopping = false;
      this.enableDemo();
    }
  }

  /** Starts or stops the scene's animation: a still frame with reduced motion, else one frame per display refresh. */
  private animate(): void {
    const renderer = this.renderer;
    const sim = this.sim;
    if (renderer === undefined || sim === undefined) return;
    if (this.reduced.matches) {
      if (this.frame !== undefined) this.win.cancelAnimationFrame(this.frame);
      this.frame = undefined;
      renderer.draw(false);
      return;
    }
    if (this.frame !== undefined) return;
    this.last = undefined;
    const tick = (now: number): void => {
      const dt = this.last === undefined ? 0 : Math.min(50, now - this.last);
      this.last = now;
      sim.step(dt);
      renderer.draw(true);
      this.frame = this.win.requestAnimationFrame(tick);
    };
    this.frame = this.win.requestAnimationFrame(tick);
  }

  /** R10: the channel's telemetry every TELEMETRY_EVERY_MS while the watch is open; a failure is shown and ends the polling. */
  private async pollTelemetry(channel: string, signal: AbortSignal, sim: SceneSim): Promise<void> {
    const out = this.lines.out();
    // Read through a call, never `signal.aborted` directly: a `readonly` property reads as statically unchanging
    // across an `await` to the type checker, though the signal can abort while one is in flight (the real case here).
    const aborted = (): boolean => signal.aborted;
    while (!aborted()) {
      try {
        const answer = await this.client.json<TelemetryResponse>(
          'GET',
          `${Routes.telemetry}?channel=${encodeURIComponent(channel)}`,
        );
        if (aborted()) return;
        // A still scene is redrawn for a telemetry answer only when it changed a lamp (R9).
        if (sim.telemetry(answer.body)) {
          this.thread.setWriting(sim.writing());
          if (this.frame === undefined) this.renderer?.draw(false);
        }
        this.telemetryAnswer = answer.body;
        this.showTelemetry(answer.body);
        this.showTeams();
        this.fillTo();
      } catch (error) {
        if (aborted()) return;
        await showFailure(this.client, error, (line) => {
          out.stderr(line);
          this.thread.note(line.replace(/\n$/, ''), [], 'failure');
        });
        appendText(this.lines.errors, '✗ telemetry is no longer updated for this watch\n');
        this.thread.note('✗ telemetry is no longer updated for this watch', [], 'failure');
        return;
      }
      // The wait's abort listener goes when its timer fires, so a long watch holds one, never one per ask.
      await new Promise<void>((resolve) => {
        const onAbort = (): void => {
          this.win.clearTimeout(timer);
          resolve();
        };
        const timer = this.win.setTimeout(() => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        }, TELEMETRY_EVERY_MS);
        signal.addEventListener('abort', onAbort, { once: true });
      });
    }
  }

  /**
   * R7: one line per team with an agent online, then one per agent launched alone, from the latest telemetry answer —
   * in the watch's join order, an agent the answer names before its join event placed after the others by handle.
   */
  private showTeams(): void {
    const answer = this.telemetryAnswer;
    if (answer === undefined) return;
    const order = this.sim?.online() ?? [];
    const rank = (handle: string): number => {
      const at = order.indexOf(handle);
      return at < 0 ? order.length : at;
    };
    const agents = [...answer.agents].sort((a, b) => rank(a.handle) - rank(b.handle) || byCodeUnit(a.handle, b.handle));
    const groups: { key: string; kind: 'team' | 'recipe'; id: string; handles: string[] }[] = [];
    for (const agent of agents) {
      const key = agent.team === null ? `recipe:${agent.handle}` : `team:${agent.team}`;
      const group = groups.find((g) => g.key === key);
      if (group !== undefined) group.handles.push(agent.handle);
      else
        groups.push({
          key,
          kind: agent.team === null ? 'recipe' : 'team',
          id: agent.team ?? agent.recipe,
          handles: [agent.handle],
        });
    }
    const doc = this.win.document;
    this.teams.replaceChildren(
      ...groups.map((g) =>
        el(
          doc,
          'p',
          { 'data-kind': g.kind, 'data-id': g.id },
          el(doc, 'span', { class: 'kind' }, `${g.kind} `),
          `${g.id}: ${g.handles.join(', ')}`,
        ),
      ),
    );
  }

  private showTelemetry(answer: TelemetryResponse): void {
    const doc = this.win.document;
    const rows = answer.agents.map((a) =>
      el(
        doc,
        'tr',
        { 'data-handle': a.handle },
        el(doc, 'td', { class: 'mono', 'data-label': 'Agent' }, a.handle),
        el(doc, 'td', { 'data-label': 'Recipe' }, a.recipe),
        el(doc, 'td', { 'data-label': 'Team' }, a.team ?? '—'),
        el(doc, 'td', { class: 'mono', 'data-label': 'Model' }, a.model),
        el(doc, 'td', { class: 'num', 'data-label': 'Deliveries' }, String(a.deliveries)),
        el(doc, 'td', { class: 'num', 'data-label': 'Model calls' }, String(a.modelCalls)),
        el(
          doc,
          'td',
          { class: 'num', 'data-label': 'Last call' },
          a.lastModelCallMs === null ? '—' : `${String(a.lastModelCallMs)} ms`,
        ),
        el(doc, 'td', { class: 'num', 'data-label': 'In flight' }, String(a.modelCallsInFlight)),
        el(
          doc,
          'td',
          { 'data-label': 'Last error' },
          a.lastError === null ? '—' : `${a.lastError.span} ${a.lastError.reason} at ${a.lastError.at.slice(11, 19)}Z`,
        ),
      ),
    );
    if (rows.length === 0)
      rows.push(
        el(
          doc,
          'tr',
          {},
          el(doc, 'td', { colspan: '9', class: 'muted' }, `No agent is online on channel ${answer.channel}.`),
        ),
      );
    this.table.replaceChildren(...rows);
  }
}
