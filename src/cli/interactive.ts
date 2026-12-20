// `asha --interactive`: a session on one channel. Each line the user types
// (or pipes) is one message, posted and followed exactly as `message=<line>`
// would be; `/quit`, `/watch on` and `/watch off` are the session's commands.
// Everything the session touches comes through the command context (the
// input, the interrupt, fetch, whether a path exists), so the loop is
// unit-testable.
//
// This module and commands.ts import each other: commands.ts dispatches here,
// and this module reuses its conversation and channel readers. Neither uses the
// other's bindings while it is being evaluated, only when a command runs.

import { lstat } from 'node:fs/promises';

import { present } from '../shared/assert-present.js';
import type { ConversationRequest, LaunchRungs, ReturnedFile, WatchEvent } from '../shared/protocol.js';
import {
  DeltaPrinter,
  EXIT,
  converse,
  followChannel,
  formatWatchEvent,
  type Ctx,
  type FoundDaemon,
} from './commands.js';
import { saveReturned } from './files.js';

/** What the user types or pipes. */
export interface CliInput {
  /**
   * One string per line, without its line ending. Contract: the iterator's `return()` ends a pending `next()` at
   * once (as done), so a session interrupted at the prompt leaves no read behind (readLines keeps it).
   */
  readonly lines: AsyncIterable<string>;
  /** Input is a terminal: the prompt is shown before each line is read. */
  readonly isTerminal: boolean;
}

/** The session `--interactive` starts: who speaks (typed; else the login name, applied by runCli), where, and to whom. */
export interface InteractiveSession {
  readonly user?: string;
  readonly channel: string;
  readonly recipe?: string;
  readonly to?: string;
  /** The rungs its recipe's launch takes (docs/plans/archive/model-ladder.md R9), sent with each line; absent for none. */
  readonly rungs?: LaunchRungs;
}

/** Shown on stderr before each line is read from a terminal. */
export const PROMPT = 'asha> ';

/** A line is a command when its first word is `/` and letters only — and not an existing path (checked apart). */
const COMMAND_WORD = /^\/[A-Za-z]+$/;

/**
 * Runs a session until `/quit` or the end of input (exit 0, or 1 if any message or command failed) or Ctrl-C
 * (exit 130, abandoning a message in flight). Lines are handled one at a time, in order; lines typed while a
 * message is worked on wait in the input until it settles.
 */
export async function interactive(ctx: Ctx, session: InteractiveSession & { readonly user: string }): Promise<number> {
  return new Session(ctx, session).run();
}

type Halt = 'interrupt';

/** Resolves 'interrupt' on Ctrl-C, or rejects if `faulted` does first (a defect, never an expected failure). */
function raceHalt(ctx: Ctx, faulted: Promise<never>): Promise<Halt> {
  return Promise.race([ctx.interrupt().then((): Halt => 'interrupt'), faulted]);
}

/**
 * `halt` and `fault`, paired: `fault` rejects the same promise `halt` races against, so the channel view can end
 * the session with a defect. Its own function, never inlined into the constructor (sonarjs/no-async-constructor):
 * a constructor never holds a Promise-constructing expression, not even one it does not await.
 */
function haltAndFault(ctx: Ctx): { readonly halt: Promise<Halt>; readonly fault: (error: unknown) => void } {
  let fault: (error: unknown) => void = () => undefined;
  const faulted = new Promise<never>((_, reject) => {
    fault = reject;
  });
  return { halt: raceHalt(ctx, faulted), fault };
}

class Session {
  private failed = false;
  /** The channel view (/watch on), while it is on. */
  private watching: { readonly controller: AbortController; readonly ended: Promise<void> } | undefined;
  /** Resolves on Ctrl-C; rejects if the channel view fails with a defect (never with an expected failure). */
  private readonly halt: Promise<Halt>;
  private fault: (error: unknown) => void = () => undefined;
  /** Replies to the user the channel view printed that no conversation has claimed yet, by text. */
  private readonly viewed: string[] = [];
  /** Called whenever the view prints a reply or ends. */
  private viewChanged: () => void = () => undefined;
  /**
   * Prints the models' output with --verbose (model-streaming R7): one for the session, shared by the channel view and
   * every message, so neither prints inside the other's open delta line.
   */
  private readonly printer: DeltaPrinter;

  /** The command context, every output of it ending an open delta line first. */
  private readonly ctx: Ctx;
  /** The input's lines, once run() has begun reading them: what a message's licence question is answered on. */
  private lines: AsyncIterator<string> | undefined;

  constructor(
    outer: Ctx,
    private readonly session: InteractiveSession & { readonly user: string },
  ) {
    this.printer = new DeltaPrinter(outer.progress);
    const ctx = this.printer.around(outer);
    this.ctx = ctx;
    const { halt, fault } = haltAndFault(ctx);
    this.halt = halt;
    this.fault = fault;
  }

  async run(): Promise<number> {
    const lines = this.ctx.input.lines[Symbol.asyncIterator]();
    this.lines = lines;
    try {
      for (;;) {
        const read = await this.readOneLine(lines);
        if (read === 'interrupt') return EXIT.interrupted;
        if (read === 'failed') return EXIT.failed;
        if (read === 'done') break;
        const handled = await this.handle(read.line);
        if (handled === 'interrupt') return EXIT.interrupted;
        if (handled === 'quit') break;
      }
      return this.failed ? EXIT.failed : EXIT.ok;
    } finally {
      await this.stopWatching();
      // Nothing after /quit is read; a finished or interrupted input is closed as well.
      await lines.return?.();
    }
  }

  /** run()'s one read: a line, 'done' at the end of input, 'failed' once an input failure is printed, or Ctrl-C. */
  private async readOneLine(
    lines: AsyncIterator<string>,
  ): Promise<Halt | 'done' | 'failed' | { readonly line: string }> {
    if (this.ctx.input.isTerminal) this.ctx.stderr(PROMPT);
    // The input failing (a terminal gone, EIO) is an expected external failure: reported, not a stack.
    const reading = lines.next().then(
      (result) => result,
      (error: unknown) => ({ failed: error }),
    );
    const read = await Promise.race([reading, this.halt]);
    if (read === 'interrupt') {
      // The input's contract: return() ends the pending read at once, so nothing is left reading.
      await lines.return?.();
      await reading;
      // The terminal shows `asha> ^C`; whatever follows starts on its own line.
      if (this.ctx.input.isTerminal) this.ctx.stderr('\n');
      return 'interrupt';
    }
    if ('failed' in read) {
      this.ctx.stderr(
        `✗ reading your input failed: ${read.failed instanceof Error ? read.failed.message : String(read.failed)}\n`,
      );
      return 'failed';
    }
    if (read.done === true) return 'done';
    return { line: read.value };
  }

  private async handle(line: string): Promise<'quit' | Halt | undefined> {
    if (line.trim() === '') return undefined;
    const words = line.trim().split(/\s+/);
    const first = present(words[0], 'the first word of a non-empty trimmed line');
    if (COMMAND_WORD.test(first) && !(await this.ctx.pathExists(first))) return this.command(first, words.slice(1));
    return this.send(line);
  }

  private async command(word: string, args: readonly string[]): Promise<'quit' | Halt | undefined> {
    if (word === '/quit' && args.length === 0) return 'quit';
    if (word === '/watch' && args.length === 1 && args[0] === 'on') {
      this.ctx.stderr('watching the channel\n');
      if (this.watching !== undefined) return undefined;
      // Wait until the daemon watches the channel for us: a message sent before would have its reply printed
      // nowhere, since the conversation does not print replies while the view is on.
      const opened = await Promise.race([this.startWatching(), this.halt]);
      return opened === 'interrupt' ? 'interrupt' : undefined;
    }
    if (word === '/watch' && args.length === 1 && args[0] === 'off') {
      await this.stopWatching();
      this.ctx.stderr('replies only\n');
      return undefined;
    }
    // A script with a mistyped command would otherwise end with 0, having done less than it asked.
    this.failed = true;
    this.ctx.stderr(`unknown command ${word}; type /quit to leave\n`);
    return undefined;
  }

  private async send(line: string): Promise<Halt | undefined> {
    const { user, channel, recipe, to, rungs } = this.session;
    const request: ConversationRequest = {
      user,
      channel,
      ...(recipe === undefined ? {} : { recipe }),
      ...(rungs === undefined ? {} : { rungs }),
      ...(to === undefined ? {} : { to }),
      message: line,
    };
    const controller = new AbortController();
    // With the channel view on, the view prints the replies; the conversation decides when the message settled, and
    // hands over its replies' texts, which the session waits to see printed by the view.
    const viewing = this.watching !== undefined;
    // Only this message's replies can satisfy its wait: one shown before it was sent (another conversation of the
    // same user, say from a second terminal) must not stand in for its own.
    this.viewed.length = 0;
    const replies: string[] = [];
    const ctx = {
      ...this.ctx,
      signal: controller.signal,
      ...(viewing ? { stdout: (text: string) => replies.push(text.replace(/\n$/, '')) } : {}),
    };
    // With the view on, the view prints the models' output, as it prints the replies (model-streaming R7), and a reply's
    // files are saved once the view has printed that reply (agent-files R12a). A path in the line attaches its file (R1).
    const deferred: { readonly files: readonly ReturnedFile[]; readonly daemon: FoundDaemon }[] = [];
    const sending = converse(ctx, request, {
      printer: this.printer,
      deltas: !viewing,
      attach: { kind: 'line', line },
      // A launch the line would make, refused for licences not agreed, is asked about on the session's own input
      // (licence-agreement R6); Ctrl-C ends the question as it ends the message.
      ask: (question) => this.askYes(question, controller.signal),
      ...(viewing
        ? {
            onFiles: (files: readonly ReturnedFile[], daemon: FoundDaemon) => {
              deferred.push({ files, daemon });
            },
          }
        : {}),
    });
    const outcome = await Promise.race([sending, this.halt]);
    if (outcome === 'interrupt') {
      // Hang up: the agents keep working, and their reply is lost.
      controller.abort();
      await sending;
      return 'interrupt';
    }
    if (outcome !== EXIT.ok) this.failed = true;
    if (!viewing) return undefined;
    const reported = await this.reportUnshown(replies);
    if (reported === 'interrupt') return 'interrupt';
    // The session is the CLI that sent the message: it saves the reply's files, after the view printed the reply.
    await this.saveDeferredFiles(channel, deferred);
    return undefined;
  }

  /**
   * A question asked on the session's input (licence-agreement R6): true for the exact line `yes`; false at the end of
   * input, on Ctrl-C (`signal`), or when the input fails, said as a read of a line is.
   */
  private async askYes(question: string, signal: AbortSignal): Promise<boolean> {
    this.ctx.stderr(question);
    try {
      return (await readLineUnlessAborted(present(this.lines, 'the lines run() reads'), signal)) === 'yes';
    } catch (error) {
      this.ctx.stderr(`✗ reading your input failed: ${error instanceof Error ? error.message : String(error)}\n`);
      return false;
    }
  }

  /** send()'s wait with the view on: prints anything it did not show, within streamIdleMs. */
  private async reportUnshown(replies: readonly string[]): Promise<Halt | undefined> {
    // The channel is another connection: its copy of a reply can arrive after the conversation settled, so wait
    // for it — at most streamIdleMs, since a healthy view's heartbeats say nothing about whether the reply will come.
    // A reply the view did not show (it was cut, or the bound passed) is printed from the conversation: never lost.
    const waited = await Promise.race([this.printedByView(replies), this.halt]);
    if (waited === 'interrupt') return 'interrupt';
    if (waited.unshown.length === 0) return undefined;
    if (waited.timedOut) {
      this.ctx.stderr(
        `⚠ the channel view did not show this reply within ${String(this.ctx.timing.streamIdleMs)} ms; printed from the conversation:\n`,
      );
    }
    for (const text of waited.unshown) this.ctx.stdout(`${text}\n`);
    return undefined;
  }

  /** send()'s file saving, once the view (if any) has printed the reply (agent-files R12a). */
  private async saveDeferredFiles(
    channel: string,
    deferred: readonly { readonly files: readonly ReturnedFile[]; readonly daemon: FoundDaemon }[],
  ): Promise<void> {
    for (const { files, daemon } of deferred)
      for (const file of files) if (!(await saveReturned(this.ctx, daemon, channel, file))) this.failed = true;
  }

  /**
   * Waits until the view has printed each of `texts` as a reply to the user, the view is off, or streamIdleMs has
   * passed; returns the texts it did not print, and whether the bound was what ended the wait.
   */
  private async printedByView(
    texts: readonly string[],
  ): Promise<{ readonly unshown: readonly string[]; readonly timedOut: boolean }> {
    const pending = [...texts];
    let timedOut = false;
    // Read through a closure, not the `timedOut` variable directly: TypeScript's control-flow analysis cannot see
    // that the timer callback below (invoked later) is what sets it, and would otherwise narrow a direct read in
    // this loop to the value `timedOut` held at declaration, `false`.
    const isTimedOut = (): boolean => timedOut;
    const timer = setTimeout(() => {
      timedOut = true;
      this.viewChanged();
    }, this.ctx.timing.streamIdleMs);
    try {
      for (;;) {
        for (let i = pending.length - 1; i >= 0; i -= 1) {
          const at = this.viewed.indexOf(present(pending[i], 'the pending reply at this index'));
          if (at < 0) continue;
          this.viewed.splice(at, 1);
          pending.splice(i, 1);
        }
        if (pending.length === 0 || this.watching === undefined || isTimedOut())
          return { unshown: pending, timedOut: isTimedOut() && this.watching !== undefined };
        await new Promise<void>((resolve) => {
          this.viewChanged = resolve;
        });
      }
    } finally {
      clearTimeout(timer);
    }
  }

  /** Turns the channel view on; resolves once the daemon watches the channel, or the stream has already ended. */
  private startWatching(): Promise<void> {
    const controller = new AbortController();
    const { user } = this.session;
    let watched!: () => void;
    const opened = new Promise<void>((resolve) => {
      watched = resolve;
    });
    // The view prints the models' output on stderr with --verbose, as --watch does (model-streaming R7).
    const { printer } = this;
    const out = printer.around(this.ctx);
    const view = (event: Exclude<WatchEvent, { type: 'error' }>): void => {
      if (event.type === 'watching') {
        watched();
        const agents = event.agents.length === 0 ? 'no agents yet' : `agents: ${event.agents.join(', ')}`;
        out.progress(`› watching channel "${event.channel}" (${agents})\n`);
        return;
      }
      if (event.type === 'model_delta') {
        printer.delta(event);
        return;
      }
      if (event.type === 'model_done') {
        printer.done(event);
        return;
      }
      const reply = event.type === 'message' && event.message.kind === 'output' && event.message.to === user;
      if (reply) out.stdout(`» reply from ${event.message.from}:\n`);
      const printed = formatWatchEvent(event);
      if (printed !== undefined) out.stdout(printed);
      if (reply) {
        this.viewed.push(event.message.text);
        this.viewChanged();
      }
    };
    const watching = {
      controller,
      ended: followChannel({ ...out, signal: controller.signal }, this.session.channel, view).then(
        (ended) => {
          printer.end();
          watched();
          if (this.watching !== watching) return;
          this.watching = undefined;
          this.viewChanged();
          // A cut stream was reported on stderr; the view is off, and the user may turn it on again.
          if (ended === 'failed') this.failed = true;
        },
        (error: unknown) => {
          watched();
          if (this.watching === watching) this.watching = undefined;
          this.viewChanged();
          this.fault(error);
        },
      ),
    };
    this.watching = watching;
    return opened;
  }

  private async stopWatching(): Promise<void> {
    const watching = this.watching;
    if (watching === undefined) return;
    this.watching = undefined;
    this.viewed.length = 0;
    this.viewChanged();
    watching.controller.abort();
    await watching.ended;
  }
}

/**
 * Whether `path` names an existing file or directory (a dragged-in `/Users/…` is a message, not a command): false when
 * lstat finds nothing there (ENOENT); any other failure throws. CliContext.pathExists in production (main.ts).
 */
export async function pathExists(path: string): Promise<boolean> {
  try {
    await lstat(path);
    return true;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return false;
    throw error;
  }
}

/**
 * The next line of `lines`, or undefined at the end of input or once `signal` aborts — the read then left pending, for
 * the input's `return()` to end (CliInput's contract). A question's answer (licence-agreement R6), read where Ctrl-C
 * must not wait for a line.
 */
async function readLineUnlessAborted(lines: AsyncIterator<string>, signal: AbortSignal): Promise<string | undefined> {
  if (signal.aborted) return undefined;
  let onAbort: () => void = () => undefined;
  const aborted = new Promise<undefined>((resolve) => {
    onAbort = () => {
      resolve(undefined);
    };
  });
  signal.addEventListener('abort', onAbort, { once: true });
  try {
    const read = await Promise.race([lines.next(), aborted]);
    return read === undefined || read.done === true ? undefined : read.value;
  } finally {
    signal.removeEventListener('abort', onAbort);
  }
}

/**
 * A command's question (`--approve`'s yes, `--reset-state`'s reset, a module's or a licence's yes, `--login`'s and
 * `--cloud`'s Enter): the next line of `input`, or undefined at the end of input or once `signal` aborts — the read
 * ended after it, whatever the answer (CliInput's `return()`). A read left open holds a terminal's stdin, so the
 * command would not exit after its answer until the end of input (licence-agreement R6, found 2026-11-04; the round-1
 * code review of 2026-11-05, R1-RELIABILITY-001 and -002); the input stays readable, so a command's next question
 * reads its own answer (the owner's `--cloud channels on`, 2026-12-01). Every such question reads through this, never
 * a bare `next()`.
 */
export async function readAnswer(input: CliInput, signal: AbortSignal): Promise<string | undefined> {
  const lines = input.lines[Symbol.asyncIterator]();
  try {
    return await readLineUnlessAborted(lines, signal);
  } finally {
    await lines.return?.();
  }
}

/** Lines held unread before the input is paused; it resumes once the session has read them down to half. */
const HELD_LINES = 64;

/**
 * The lines of a byte stream (stdin), decoded as UTF-8 across chunk boundaries, each without its `\n` or `\r\n`;
 * a last line without a line ending is a line too. Keeps CliInput's contract: `return()` ends a pending read. One
 * reader at a time: each iterator reads on from where the last one's `return()` left the stream, a line it received
 * but never handed out included, so two questions in a row each read their own answer.
 */
export function readLines(stream: NodeJS.ReadableStream): AsyncIterable<string> {
  const source = new LineSource(stream);
  return { [Symbol.asyncIterator]: () => source.reader() };
}

/** What a reader takes from its source: a line or the end, the input's failure, or nothing yet. */
type Taken =
  | { readonly kind: 'read'; readonly result: IteratorResult<string> }
  | { readonly kind: 'failed'; readonly error: Error }
  | { readonly kind: 'wait' };

/** What a stream's readers share: the lines received and not yet read, and how the input ended. */
class LineSource {
  private readonly decoder = new TextDecoder();
  private partial = '';
  private readonly held: string[] = [];
  private ended = false;
  private failure: Error | undefined;
  private current: LineIterator | undefined;

  constructor(private readonly stream: NodeJS.ReadableStream) {}

  /** A new reader, listening from now on; refused while another still reads, which would split the lines between them. */
  reader(): LineIterator {
    if (this.current !== undefined)
      throw new Error('standard input already has a reader; a second would split its lines between them');
    const reader = new LineIterator(this);
    this.current = reader;
    this.stream.on('data', this.onData);
    this.stream.on('end', this.onEnd);
    this.stream.on('error', this.onError);
    // A stream paused by the last reader's release stays paused when a data listener is added, so it is resumed here.
    if (!this.ended && this.held.length < HELD_LINES) this.stream.resume();
    return reader;
  }

  /** The next line held, else the end, else the failure, else nothing yet: wait for more. */
  take(): Taken {
    const line = this.held.shift();
    if (line !== undefined) {
      if (this.stream.isPaused() && !this.ended && this.held.length <= HELD_LINES / 2) this.stream.resume();
      return { kind: 'read', result: { done: false, value: line } };
    }
    if (this.failure !== undefined) return { kind: 'failed', error: this.failure };
    if (this.ended) return { kind: 'read', result: { done: true, value: undefined } };
    return { kind: 'wait' };
  }

  /**
   * `reader` is done: the stream is left with no listener of this source's, paused, so a terminal's stdin holds the
   * process no longer (the round-1 code review of 2026-11-05, R1-RELIABILITY-001 and -002) — never destroyed, so the
   * next reader still reads it. Lines already received stay held for that reader.
   */
  release(reader: LineIterator): void {
    if (this.current !== reader) return;
    this.current = undefined;
    this.stream.off('data', this.onData);
    this.stream.off('end', this.onEnd);
    this.stream.off('error', this.onError);
    this.stream.pause();
  }

  private readonly onData = (chunk: Buffer | string): void => {
    this.partial += typeof chunk === 'string' ? chunk : this.decoder.decode(chunk, { stream: true });
    let newline = this.partial.indexOf('\n');
    while (newline >= 0) {
      this.held.push(this.partial.slice(0, newline).replace(/\r$/, ''));
      this.partial = this.partial.slice(newline + 1);
      newline = this.partial.indexOf('\n');
    }
    if (this.held.length >= HELD_LINES) this.stream.pause();
    this.current?.wake();
  };

  private readonly onEnd = (): void => {
    this.partial += this.decoder.decode();
    if (this.partial !== '') this.held.push(this.partial.replace(/\r$/, ''));
    this.partial = '';
    this.ended = true;
    this.current?.wake();
  };

  private readonly onError = (error: Error): void => {
    this.failure = error;
    this.current?.wake();
  };
}

class LineIterator implements AsyncIterator<string> {
  private done = false;
  private waiting: { resolve: (result: IteratorResult<string>) => void; reject: (error: Error) => void } | undefined;

  constructor(private readonly source: LineSource) {}

  next(): Promise<IteratorResult<string>> {
    if (this.done) return Promise.resolve({ done: true, value: undefined });
    const taken = this.source.take();
    if (taken.kind === 'failed') return Promise.reject(taken.error);
    if (taken.kind === 'read') return Promise.resolve(taken.result);
    return new Promise((resolve, reject) => {
      this.waiting = { resolve, reject };
    });
  }

  /**
   * Ends this reading whatever came before — a line, the end of input, a failure: this reader reads nothing more, and
   * a pending read ends as done; the stream is released for the next reader (LineSource.release).
   */
  return(): Promise<IteratorResult<string>> {
    this.done = true;
    this.source.release(this);
    this.wake();
    return Promise.resolve({ done: true, value: undefined });
  }

  /** Hands a waiting read what the source now holds, or ends it once this reader is done. */
  wake(): void {
    const waiting = this.waiting;
    if (waiting === undefined) return;
    this.waiting = undefined;
    if (this.done) {
      waiting.resolve({ done: true, value: undefined });
      return;
    }
    const taken = this.source.take();
    if (taken.kind === 'failed') waiting.reject(taken.error);
    else if (taken.kind === 'wait') this.waiting = waiting;
    else waiting.resolve(taken.result);
  }
}
