// The prompts the daemon holds for a team's start (docs/plans/chat.md step 10; R45 to R50; design 5.16): a person who sends
// a prompt to an application whose team is stopped has the team started, and the prompt delivered once every member is
// online, whether or not their page stays. The daemon accepts and holds the prompt; this class is its memory, and nothing
// else is: it starts nothing itself (`start` is the injected start of the team, `AppRuns.start`), reads no roster and
// opens no channel (`post` is the injected post of the prompt as a conversation), so every way a prompt can leave is
// testable with controlled promises and no daemon (tests/unit/apps-held.test.ts).
//
// A prompt is held from the moment its send holds its key, before the first await of its request (R56): `accept` is
// synchronous, so a stop, a repeat or the daemon's own stop finds it there, whatever the request is still checking. A repeat
// of its key follows it (`follow`): it is given the events of the start so far and the later ones, and ends as the prompt
// does; it never sends again by itself.
//
// A held prompt leaves exactly once: posted, or told not sent with one of the reasons of `NotSent` (R48). However it
// leaves, its timer is cancelled, its place among a person's five is free, and nothing of it is left but the one record a
// prompt not sent is meant to leave, shown to its person alone until its key is sent again or an hour has passed (R47). Memory
// only: a daemon that stops forgets all of it, and the same is true of what is typed. No text, key, thread or person is
// written to a log: the application, how many are held and the reason are (R47).
//
// The prompts held for one application are posted in the order they arrived, each in the same turn as the one before once
// the run says every member is online (R50), and a prompt that has an attachment waits for its file to be given to the team
// first, the ones after it behind it.

import type { AppPrompt, AppRunEvent, AppRunState, NotSent } from '../../shared/protocol.js';
import type { Logger } from '../log.js';
import type { Schedule } from '../refusal-log/index.js';

/** R47: the most prompts one person has held at once, over every application; the sixth is `too_many`. */
const HELD_PER_PERSON = 5;
/** R47: the most prompts not sent one person is shown, the newest. */
const NOT_SENT_KEPT = 20;
/** R47: how long a prompt not sent is shown, in milliseconds: an hour. */
const NOT_SENT_FOR_MS = 3_600_000;
/** R48: how long a prompt waits for the team, in milliseconds: fifteen minutes from its own arrival. */
const HELD_FOR_MS = 900_000;

/** The prompt of a person to an application's team (R45): what the daemon holds until the team is up. */
export interface HeldPrompt {
  readonly user: string;
  readonly text: string;
  readonly thread?: string;
  /** The send's key (R42): always given, since the daemon's memory of what was sent is keyed by it. */
  readonly key: string;
  /** The id of the person's upload that goes with the prompt, given to the team once it is up (R47). */
  readonly attachments?: string;
  /**
   * True for a prompt sent under a website session's key (docs/plans/chat.md, Part 2, T9): one the website's input
   * turned off takes back ({@link HeldPrompts.inputOff}). A local page's is never marked.
   */
  readonly web?: true;
  /**
   * Called in the turn the prompt is told not sent, however that comes about (a stop, a failure, its fifteen minutes, a
   * refusal of its request): what its request holds for it, such as its key's hold, is let go with it, so no repeat finds
   * a key that is held for a prompt that is gone (R56). Never throws into the class: a failure of it is logged.
   */
  readonly onNotSent?: () => void;
}

/** Why a prompt that is up cannot be posted, when the reason is one of those a person is told (R48): the class gives it as it is. */
export class NotPostable extends Error {
  constructor(
    readonly reason: NotSent,
    detail: string,
  ) {
    super(detail);
    this.name = 'NotPostable';
  }
}

/** How a prompt left: posted as this conversation, or not sent, and why. */
export type PromptOutcome =
  | { readonly sent: true; readonly conversation: string }
  | { readonly sent: false; readonly reason: NotSent; readonly detail: string };

/** A prompt the class accepted, as the request that sent it holds it (R56). */
export interface Accepted {
  /** How the prompt left: settled once, whoever asks. */
  readonly outcome: Promise<PromptOutcome>;
  /**
   * The start of the team, begun or joined, its events given to `progress` as they come (those so far first). Does
   * nothing for a prompt that has left already, a stop having come first, nor for one refused at the door.
   */
  start(progress: (event: AppRunEvent) => void): void;
  /**
   * The request that sent the prompt was refused after it was accepted (an unknown application, an upload gone): the
   * prompt leaves `failed` with these words, which a repeat that follows it is given too, and it is not remembered as one
   * not sent, since its person was answered with the refusal.
   */
  refuse(detail: string): void;
  /**
   * The request that sent the prompt is over, however it ended. A prompt turned away at the door is followed, by a repeat that
   * comes while its request is still being answered, to the refusal it was told; that stops here. Nothing for a held prompt.
   */
  over(): void;
}

/** A repeat of a held prompt's key, as it follows the prompt (R56). */
export interface Following {
  readonly outcome: Promise<PromptOutcome>;
  /**
   * Gives `listener` every event of the prompt's start so far and every later one, until the returned function is called
   * or the prompt leaves; nothing of the listener is kept after either.
   */
  listen(listener: (event: AppRunEvent) => void): () => void;
}

/** What the class needs of the daemon, each injected (PRINCIPLES §10). */
/** What a website prompt taken back because the website's input went is told (T9; R183, R195, R237). */
export const INPUT_OFF_DETAIL = "the website's input was turned off on this server";

export interface HeldPromptsDeps<P extends HeldPrompt> {
  /**
   * The start of the application's team, `AppRuns.start`: every event of it given to `write` as it comes, joining a start
   * already in flight. Resolves once the start has ended and rejects only for a defect.
   */
  readonly start: (slug: string, write: (event: AppRunEvent) => void) => Promise<void>;
  /**
   * Gives the prompt's attachment to the team, now that it is up; resolves with what takes it back if the prompt is
   * then not posted. Asked only for a prompt that has an attachment. Rejects when the file cannot be given, its message
   * the detail of the prompt's `failed`.
   */
  readonly bring: (slug: string, prompt: P) => Promise<() => void>;
  /**
   * Posts the prompt as a conversation of the team's entry, as it is online now (`run` is the team as the start found it
   * up, which a member may have left since); returns the conversation's id. Throws when it cannot: a {@link NotPostable}
   * says which reason a person is told, any other error is a `failed` with its words.
   */
  readonly post: (slug: string, prompt: P, run: AppRunState) => string;
  readonly now: () => number;
  readonly schedule: Schedule;
  readonly logger: Logger;
  /**
   * Whether the website's input is on now (T9 fix round 1; R183, R237): a website session's prompt that comes while it
   * is not is taken back at once, as {@link HeldPrompts.inputOff} takes back the ones held before. Absent, it is on.
   */
  readonly webInput?: () => boolean;
}

/** One prompt held: where it is in its way out, and the one place it leaves by. */
class Held<P extends HeldPrompt> {
  /** The order of arrival over every application: also the order a person is shown their prompts in. */
  readonly outcome = Promise.withResolvers<PromptOutcome>();
  /**
   * What the start's events reach the prompt by. The start keeps its closure until it ends, which may be long after the
   * prompt left, so the closure holds this and not the prompt: it is emptied as the prompt leaves.
   */
  readonly ref: { current: Held<P> | undefined } = { current: this };
  /** The run that said every member is online, until the prompt has been posted. */
  run: AppRunState | undefined;
  /** The events of the start so far, for a repeat that follows the prompt; emptied as the prompt leaves. */
  seen: AppRunEvent[] = [];
  /** Whoever is told the start's events as they come: the request that sent the prompt, and each repeat that follows it. */
  readonly listeners = new Set<(event: AppRunEvent) => void>();
  /** Whether its start was begun or joined: once. */
  begun = false;
  private waitingForTeam = true;
  private givingFile = false;
  private cancelTimer: () => void = () => undefined;
  private gone = false;

  constructor(
    readonly slug: string,
    readonly prompt: P,
    readonly seq: number,
  ) {}

  /** Whether the prompt has left, and nothing is done for it any more. */
  get left(): boolean {
    return this.gone;
  }

  /** Whether the start has not yet said every member is online. */
  get starting(): boolean {
    return this.waitingForTeam;
  }

  /** Whether the prompt is up next to be posted: the team is up and its file, if it has one, is not being given. */
  get ready(): boolean {
    return !this.waitingForTeam && !this.givingFile;
  }

  timeout(cancel: () => void): void {
    this.cancelTimer = cancel;
  }

  up(run: AppRunState): void {
    this.waitingForTeam = false;
    this.run = run;
  }

  bringing(): void {
    this.givingFile = true;
  }

  /** The prompt leaves, once: its timer, its start's hold on it and its outcome. Whether it was this call that left it. */
  leave(outcome: PromptOutcome): boolean {
    if (this.gone) return false;
    this.gone = true;
    this.cancelTimer();
    this.ref.current = undefined;
    this.seen = [];
    this.listeners.clear();
    this.outcome.resolve(outcome);
    return true;
  }
}

/** A prompt told not sent, as it is remembered for its person (R47). */
interface Remembered {
  readonly slug: string;
  readonly user: string;
  readonly key: string;
  readonly thread: string | undefined;
  readonly text: string;
  readonly seq: number;
  /** Whether it had an attachment: the page has to attach the file again (R57). */
  readonly attached: boolean;
  readonly reason: NotSent;
  readonly detail: string;
  /** When it was told, in the clock's milliseconds. */
  readonly at: number;
}

/** What each reason of a launch that cannot go on is, as the person is told it (R48); any other reason is `failed`. */
const REASONS: ReadonlyMap<string, NotSent> = new Map<string, NotSent>([
  ['licences_not_agreed', 'licences'],
  ['module_refused', 'module_off'],
  ['module_unavailable', 'module_off'],
  ['insufficient_resources', 'no_memory'],
  ['partly_up', 'partly_up'],
  ['stopped', 'stopped'],
]);

/** A user's key on an application, the one string the prompts turned away are kept by: the NUL cannot be in any of them. */
const turnedAwayScope = (slug: string, user: string, key: string): string => `${slug}\u0000${user}\u0000${key}`;

/** What a thrown value says: its message, or the value as text. */
function wordsOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Calls `step`, writing a failure of it to the log (an event's page that cannot take it must not stop the others). */
function guarded(logger: Logger, event: string, app: string, step: () => void): void {
  try {
    step();
  } catch (error) {
    logger.error(event, { app, error });
  }
}

export class HeldPrompts<P extends HeldPrompt = HeldPrompt> {
  /** Every prompt held, in the order they arrived, which a Map keeps. */
  private readonly entries = new Map<number, Held<P>>();
  /** The prompts turned away at the door whose requests are still being answered, each as a repeat of its key follows it. */
  private readonly turnedAwayNow = new Map<string, Following>();
  /** Each person's prompts not sent, oldest first. */
  private readonly remembered = new Map<string, Remembered[]>();
  /** The applications whose held prompts are being posted now: a second drain would race the first. */
  private readonly draining = new Set<string>();
  private arrivals = 0;
  private closed = false;

  constructor(private readonly deps: HeldPromptsDeps<P>) {}

  /**
   * Holds the prompt for the start of `slug`'s team, from this call on and with no await before it (R56): a stop, a repeat
   * of its key or the daemon's stop finds it from here, whatever its request is still checking. Its outcome is posted once
   * every member is online, or not sent. A prompt turned away at the door (a sixth, or the daemon stopping) is never held,
   * so never remembered, and its outcome is already there; a repeat of its key that comes before its request is over
   * follows it to the same refusal.
   */
  accept(slug: string, prompt: P): Accepted {
    this.forgetOld();
    if (this.closed) return this.turnedAway(slug, prompt, this.refused(slug, 'stopped', 'the daemon is stopping'));
    if (this.heldBy(prompt.user).length >= HELD_PER_PERSON) {
      const detail = `${String(HELD_PER_PERSON)} of your prompts are already waiting for a team to start: wait for one to be sent`;
      return this.turnedAway(slug, prompt, this.refused(slug, 'too_many', detail));
    }
    // A key sent again is a new try: what was said of its last one is gone as soon as it is sent (R47).
    this.forgetKey(slug, prompt.user, prompt.key);
    const entry = this.hold(slug, prompt);
    // A website prompt let in before its input went, and taken here after (R237): never held past the switch.
    if (prompt.web === true && this.deps.webInput?.() === false) this.leave(entry, 'switch_off', INPUT_OFF_DETAIL);
    return {
      outcome: entry.outcome.promise,
      start: (progress) => {
        this.begin(entry, progress);
      },
      refuse: (detail) => {
        this.leave(entry, 'failed', detail, false);
      },
      over: () => undefined,
    };
  }

  private turnedAway(slug: string, prompt: P, outcome: PromptOutcome): Accepted {
    const scope = turnedAwayScope(slug, prompt.user, prompt.key);
    this.turnedAwayNow.set(scope, { outcome: Promise.resolve(outcome), listen: () => () => undefined });
    return {
      outcome: Promise.resolve(outcome),
      start: () => undefined,
      refuse: () => undefined,
      over: () => {
        this.turnedAwayNow.delete(scope);
      },
    };
  }

  /**
   * The prompt held for `user`'s `key` on `slug`, for a repeat of that key to follow (R56), or, while its request is still
   * open, the prompt of that key turned away at the door, which the repeat is told the refusal of; undefined when neither is
   * there: it was posted, told not sent, or never was.
   */
  follow(slug: string, user: string, key: string): Following | undefined {
    const entry = [...this.entries.values()].find(
      (each) => each.slug === slug && each.prompt.user === user && each.prompt.key === key,
    );
    if (entry === undefined) return this.turnedAwayNow.get(turnedAwayScope(slug, user, key));
    return {
      outcome: entry.outcome.promise,
      listen: (listener) => this.listen(entry, listener),
    };
  }

  /** What was remembered of `user`'s `key` on `slug` is forgotten: the key is being sent again, with or without a start (R47). */
  forget(slug: string, user: string, key: string): void {
    this.forgetKey(slug, user, key);
  }

  /**
   * `user`'s thread was erased (chat step 11, R61): what is remembered of their prompts of it on `slug` that were not sent —
   * their text and key, shown to them for an hour — is forgotten, the count of those. A prompt still held for the team to
   * start is a send not yet made, and is left.
   */
  forgetThread(slug: string, user: string, thread: string): number {
    const before = this.remembered.get(user)?.length ?? 0;
    this.keep(user, (each) => !(each.slug === slug && each.thread === thread));
    return before - (this.remembered.get(user)?.length ?? 0);
  }

  /**
   * The start of `slug`'s team was cancelled (R49): every prompt held for it is not sent, `stopped`. Whether it cancelled
   * any, so that the stop of a channel whose agents are not there yet can say it stopped something.
   */
  stopped(slug: string): boolean {
    const held = [...this.entries.values()].filter((each) => each.slug === slug);
    held.forEach((each) => {
      this.leave(each, 'stopped', 'the team was stopped before the prompt could be sent');
    });
    return held.length > 0;
  }

  /**
   * The prompts of `user` for `slug`, the one who sent them alone: those held, and those not sent still shown, in the
   * order they were sent.
   */
  of(slug: string, user: string): AppPrompt[] {
    this.forgetOld();
    const held = this.heldBy(user)
      .filter((each) => each.slug === slug)
      .map((each) => ({ seq: each.seq, shown: shownHeld(each.prompt) }));
    const told = (this.remembered.get(user) ?? [])
      .filter((each) => each.slug === slug)
      .map((each) => ({ seq: each.seq, shown: shownNotSent(each) }));
    return [...held, ...told].sort((a, b) => a.seq - b.seq).map((each) => each.shown);
  }

  /**
   * `user`'s access ended (R50): their held prompts are lost, told `stopped`, and what was remembered of those not sent is
   * forgotten. Wired where access ends (step 14).
   */
  drop(user: string): void {
    this.heldBy(user).forEach((each) => {
      this.leave(each, 'stopped', 'your access to the application ended', false);
    });
    this.remembered.delete(user);
  }

  /**
   * The website's input was turned off (T9, R183, R195): its access to the applications is `watch` or `off`. Every prompt
   * held that a website session sent is told `switch_off` and remembered as not sent, so a page that reloads says so;
   * a local page's prompts stay held.
   */
  inputOff(): void {
    [...this.entries.values()]
      .filter((each) => each.prompt.web === true)
      .forEach((each) => {
        this.leave(each, 'switch_off', INPUT_OFF_DETAIL);
      });
  }

  /** The daemon is stopping (R49): every prompt held is told `stopped`, nothing is remembered and no prompt is taken after. */
  stop(): void {
    this.closed = true;
    [...this.entries.values()].forEach((each) => {
      this.leave(each, 'stopped', 'the daemon is stopping', false);
    });
    this.remembered.clear();
  }

  // ----------------------------------------------------------------------------------------------------- arrival

  /** The prompts `user` has held now, over every application, in the order they arrived. */
  private heldBy(user: string): Held<P>[] {
    return [...this.entries.values()].filter((each) => each.prompt.user === user);
  }

  /** A prompt refused at the door: never held, so never remembered. */
  private refused(slug: string, reason: NotSent, detail: string): PromptOutcome {
    this.deps.logger.warn('apps.prompt_not_sent', { app: slug, reason, held: this.heldFor(slug) });
    return { sent: false, reason, detail };
  }

  private heldFor(slug: string): number {
    return [...this.entries.values()].filter((each) => each.slug === slug).length;
  }

  /** Registers the prompt as held, with its fifteen minutes. */
  private hold(slug: string, prompt: P): Held<P> {
    this.arrivals += 1;
    const entry = new Held(slug, prompt, this.arrivals);
    // What can throw, the log and the timer, comes before the entry is registered: a throw leaves nothing held, no entry,
    // no place among the five, no timer.
    this.deps.logger.info('apps.prompt_held', { app: slug, held: this.heldFor(slug) + 1 });
    entry.timeout(
      this.deps.schedule(() => {
        this.leave(
          entry,
          'timeout',
          'the team was not up within 15 minutes: the prompt was not sent, and the team goes on starting',
        );
      }, HELD_FOR_MS),
    );
    this.entries.set(entry.seq, entry);
    return entry;
  }

  /** Starts, or joins, the start the prompt waits for: its events decide its outcome. Once, and not for a prompt that left. */
  private begin(entry: Held<P>, progress: (event: AppRunEvent) => void): void {
    if (entry.left || entry.begun) return;
    entry.begun = true;
    this.listen(entry, progress);
    const { ref } = entry;
    const write = (event: AppRunEvent): void => {
      const waiting = ref.current;
      if (waiting === undefined) return;
      waiting.seen.push(event);
      [...waiting.listeners].forEach((each) => {
        guarded(this.deps.logger, 'apps.prompt_progress_failed', waiting.slug, () => {
          each(event);
        });
      });
      this.decide(waiting, event);
    };
    void this.followStart(entry, write);
  }

  /** `listener` is given the events of the prompt's start so far, and the later ones until it is let go or the prompt leaves. */
  private listen(entry: Held<P>, listener: (event: AppRunEvent) => void): () => void {
    if (entry.left) return () => undefined;
    entry.seen.forEach((event) => {
      guarded(this.deps.logger, 'apps.prompt_progress_failed', entry.slug, () => {
        listener(event);
      });
    });
    entry.listeners.add(listener);
    return () => {
      entry.listeners.delete(listener);
    };
  }

  /**
   * The start the prompt joins, to its end: whatever stops it short of the team being online, a rejection or a throw
   * before it returns or an end that says nothing, is a failure of the prompt, which was not told one by an event.
   */
  private async followStart(entry: Held<P>, write: (event: AppRunEvent) => void): Promise<void> {
    try {
      await this.deps.start(entry.slug, write);
    } catch (error) {
      if (entry.starting) this.startFailed(entry, error);
      return;
    }
    if (entry.starting)
      this.startFailed(entry, new Error('the start of the team ended before every member was online'));
  }

  private startFailed(entry: Held<P>, error: unknown): void {
    if (entry.left) return;
    this.deps.logger.error('apps.prompt_start_failed', { app: entry.slug, error });
    this.leave(entry, 'failed', wordsOf(error));
  }

  /** What an event of the start means for the prompt waiting on it (R48). */
  private decide(entry: Held<P>, event: AppRunEvent): void {
    if (event.type === 'error') {
      this.leave(entry, REASONS.get(event.reason) ?? 'failed', event.detail);
    } else if (event.type === 'run' && event.run.up) {
      entry.up(event.run);
      void this.drain(entry.slug);
    } else if (event.type === 'run') {
      const online = `${String(event.run.agents.length)} of ${String(event.run.roster.length)} members are online on ${event.run.channel}`;
      this.leave(entry, 'partly_up', `${online}: stop the team, then start it`);
    }
  }

  // --------------------------------------------------------------------------------------------------- delivery

  /**
   * Posts what is ready for `slug` in the order it arrived: each in the turn of the one before when it has no file to
   * wait for (R50), and a prompt that arrives as the others are posted after them. One at a time: a second call while one
   * runs returns, and the one running finds what the second would. The place the drain ends is the turn that finds
   * nothing ready (`postReady`), so a prompt that becomes ready is either found by the drain or finds it gone, never in
   * between.
   */
  private async drain(slug: string): Promise<void> {
    if (this.draining.has(slug)) return;
    this.draining.add(slug);
    try {
      const waiting = this.postReady(slug);
      if (waiting !== undefined) await waiting;
    } catch (error) {
      // Only a defect of the class itself gets here: the drain is let go so that the next prompt is not left waiting.
      this.draining.delete(slug);
      throw error;
    }
  }

  /**
   * The next prompt ready for `slug` posted, and the next after it; a promise only once a file has to be waited for.
   * When none is ready the drain is over, in this same turn.
   */
  private postReady(slug: string): Promise<void> | undefined {
    const next = [...this.entries.values()].find((each) => each.slug === slug && each.ready && each.run !== undefined);
    if (next === undefined) {
      this.draining.delete(slug);
      return undefined;
    }
    const waiting = this.deliver(next);
    return waiting === undefined ? this.postReady(slug) : this.continueAfter(waiting, slug);
  }

  private async continueAfter(waiting: Promise<void>, slug: string): Promise<void> {
    await waiting;
    const more = this.postReady(slug);
    if (more !== undefined) await more;
  }

  /** Posts the prompt, or starts giving its file first; the promise only when it has to wait for the file. */
  private deliver(entry: Held<P>): Promise<void> | undefined {
    const { run } = entry;
    if (run === undefined) return undefined;
    if (entry.prompt.attachments === undefined) {
      this.post(entry, run, undefined);
      return undefined;
    }
    entry.bringing();
    return this.whileHeld(entry, this.bringThenPost(entry, run));
  }

  /**
   * `copying` awaited only as long as the prompt is held: a copy that never ends must not keep the prompts behind it from
   * being posted when its own prompt was told not sent (its fifteen minutes, a stop). The copy's own end finds the prompt
   * gone and gives the file back.
   */
  private async whileHeld(entry: Held<P>, copying: Promise<void>): Promise<void> {
    await Promise.race([copying, entry.outcome.promise]);
  }

  private async bringThenPost(entry: Held<P>, run: AppRunState): Promise<void> {
    let takeBack: () => void;
    try {
      takeBack = await this.deps.bring(entry.slug, entry.prompt);
    } catch (error) {
      this.deps.logger.error('apps.prompt_attachment_failed', { app: entry.slug, error });
      this.leave(entry, 'failed', wordsOf(error));
      return;
    }
    // The prompt left while its file was being given (a stop, its fifteen minutes, the daemon's end): the file goes back.
    if (entry.left) this.giveBack(entry.slug, takeBack);
    else this.post(entry, run, takeBack);
  }

  private post(entry: Held<P>, run: AppRunState, takeBack: (() => void) | undefined): void {
    let conversation: string;
    try {
      conversation = this.deps.post(entry.slug, entry.prompt, run);
    } catch (error) {
      this.deps.logger.error('apps.prompt_post_failed', { app: entry.slug, error });
      if (takeBack !== undefined) this.giveBack(entry.slug, takeBack);
      this.leave(entry, error instanceof NotPostable ? error.reason : 'failed', wordsOf(error));
      return;
    }
    this.settle(entry, { sent: true, conversation });
    this.deps.logger.info('apps.prompt_posted', { app: entry.slug, held: this.heldFor(entry.slug) });
  }

  private giveBack(slug: string, takeBack: () => void): void {
    guarded(this.deps.logger, 'apps.prompt_give_back_failed', slug, takeBack);
  }

  // ------------------------------------------------------------------------------------------------ leaving

  /** The prompt is not sent: told so, remembered for its person unless `remember` says it was lost with them. */
  private leave(entry: Held<P>, reason: NotSent, detail: string, remember = true): void {
    if (!this.settle(entry, { sent: false, reason, detail })) return;
    if (remember && !this.closed) this.remember(entry, reason, detail);
    this.deps.logger.warn('apps.prompt_not_sent', { app: entry.slug, reason, held: this.heldFor(entry.slug) });
    // After its place is free and its record made, in the turn it left: its request lets go of what it holds for it.
    const { onNotSent } = entry.prompt;
    if (onNotSent !== undefined)
      guarded(this.deps.logger, 'apps.prompt_not_sent_hook_failed', entry.slug, () => {
        onNotSent();
      });
  }

  /** The one place a prompt leaves: its timer, its place and its entry go, and its person is told. Once. */
  private settle(entry: Held<P>, outcome: PromptOutcome): boolean {
    if (!entry.leave(outcome)) return false;
    this.entries.delete(entry.seq);
    return true;
  }

  // ------------------------------------------------------------------------------------------ what is remembered

  private remember(entry: Held<P>, reason: NotSent, detail: string): void {
    const { user, text, thread, key } = entry.prompt;
    const mine = this.remembered.get(user) ?? [];
    const attached = entry.prompt.attachments !== undefined;
    mine.push({
      slug: entry.slug,
      user,
      key,
      thread,
      text,
      seq: entry.seq,
      attached,
      reason,
      detail,
      at: this.deps.now(),
    });
    this.remembered.set(user, mine.slice(-NOT_SENT_KEPT));
  }

  /** `key` of `user` on `slug` is being sent again: what was remembered of its last try goes. */
  private forgetKey(slug: string, user: string, key: string): void {
    this.keep(user, (each) => !(each.slug === slug && each.key === key));
  }

  /** Forgets what has been remembered an hour. */
  private forgetOld(): void {
    const now = this.deps.now();
    [...this.remembered.keys()].forEach((user) => {
      this.keep(user, (each) => now - each.at < NOT_SENT_FOR_MS);
    });
  }

  /** Keeps of `user`'s remembered prompts those `wanted` says, and nothing of a person who has none left. */
  private keep(user: string, wanted: (each: Remembered) => boolean): void {
    const kept = (this.remembered.get(user) ?? []).filter(wanted);
    if (kept.length === 0) this.remembered.delete(user);
    else this.remembered.set(user, kept);
  }
}

/** A prompt held, as its person is shown it. */
function shownHeld(prompt: HeldPrompt): AppPrompt {
  return {
    key: prompt.key,
    ...(prompt.thread === undefined ? {} : { thread: prompt.thread }),
    text: prompt.text,
    ...(prompt.attachments === undefined ? {} : { attached: true as const }),
    state: 'held',
  };
}

/** A prompt not sent, as its person is shown it. */
function shownNotSent(each: Remembered): AppPrompt {
  return {
    key: each.key,
    ...(each.thread === undefined ? {} : { thread: each.thread }),
    text: each.text,
    ...(each.attached ? { attached: true as const } : {}),
    state: 'not_sent',
    reason: each.reason,
    detail: each.detail,
  };
}
