// Channel transcripts (docs/plans/archive/inspectable-logs.md): every channel event with its full text, every brokered model
// exchange with its request, thinking and answer, and every module and plugin call with its arguments and result, as
// one JSON line each in ASHA_HOME/logs/transcripts/<channel>/<YYYY-MM-DD>.jsonl — the format is
// docs/architecture/transcripts.md. Each line is redacted of every secret the harness holds (R4), each long string
// cut with a marker naming its full length (R3a), each file 0600 in a 0700 folder (R5); files rotate by UTC day and
// are pruned after 14 days, and a line past a cap is refused and logged, never dropped silently (R5). Not the logging
// facade: the facade's records never carry text (the log-privacy guard); this writer's own failures go through it (R8).
//
// One conversation, turn by turn:
//   jq -c 'select(.conversation=="<id>")' ~/.simplyautonomous/harness/logs/transcripts/<channel>/*.jsonl
//   asha --transcript channel=<channel> conversation=<id>

import { createHash } from 'node:crypto';
import {
  appendFileSync,
  chmodSync,
  closeSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readFileSync,
  readSync,
  rmdirSync,
  rmSync,
  statSync,
} from 'node:fs';
import { basename, join } from 'node:path';

import { present } from '../../shared/assert-present.js';
import { byCodeUnit } from '../../shared/order.js';
import type {
  ChannelMessage,
  ChatRequest,
  ConversationErrorReason,
  ToolCall,
  WatchEvent,
} from '../../shared/protocol.js';
import { jsonVisible } from '../../shared/visible.js';
import type { Logger } from '../log.js';
import { writePrivateFileSync } from '../private-file/index.js';

/** Files dated more than this many days before today are deleted (R5 (b)), so at most 15 a channel exist. */
const TRANSCRIPT_RETENTION_DAYS = 14;
/** The most UTF-8 bytes of one string in a line (R3a); a longer one is cut, with its marker. */
export const TRANSCRIPT_FIELD_CAP_BYTES = 262_144;
/** The most one channel's day's file may hold (R5 (c)). */
export const TRANSCRIPT_FILE_CAP_BYTES = 128 * 1024 * 1024;
/** The most all transcript files together may hold (R5 (c)). */
export const TRANSCRIPT_TOTAL_CAP_BYTES = 1024 * 1024 * 1024;
/** How deep a value is walked (R3a): anything deeper is written as {@link DEEP_MARKER}. */
const MAX_DEPTH = 64;
const DEEP_MARKER = `[transcript cut: nested deeper than ${String(MAX_DEPTH)}]`;
const REDACTED = '[redacted]';

const FILE_PATTERN = /^(\d{4}-\d{2}-\d{2})\.jsonl$/;

/** `logs/transcripts/` in a home's logs folder. */
export function transcriptsDir(logsDir: string): string {
  return join(logsDir, 'transcripts');
}

// ------------------------------------------------------------ what is recorded

/** A brokered chat call's answer as R2 records it. */
type ExchangeResponse =
  | {
      readonly ok: true;
      readonly text: string;
      readonly thinking: string;
      readonly toolCalls: readonly ToolCall[];
      readonly finishReason: string | null;
    }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly detail: string;
      /** The reply text, thinking and tool-call arguments streamed before the failure. */
      readonly text: string;
      readonly thinking: string;
      readonly toolArgs: readonly { readonly name: string; readonly arguments: string }[];
      readonly finishReason: string | null;
    };

/** One brokered chat call (R2): who made it, in which conversation, what was sent and what came back. */
export interface ModelExchange {
  readonly channel: string;
  readonly conversation: string;
  readonly user: string;
  readonly handle: string;
  readonly recipe: string;
  readonly model: string;
  /** The call's `asha.chat` span id. */
  readonly call: string;
  readonly request: ChatRequest;
  readonly response: ExchangeResponse;
  readonly tokens: {
    readonly prompt: number | null;
    readonly completion: number | null;
    readonly cached: number | null;
  };
  readonly ms: number;
}

/** One module tool call or plugin command (R3). */
export interface ModuleCallRecord {
  readonly channel: string;
  readonly conversation: string;
  readonly user: string;
  readonly handle: string;
  /** The call's `tool_start` id. */
  readonly call: string;
  readonly module: string;
  readonly tool: string;
  readonly kind: 'tool' | 'command';
  readonly consequential: boolean;
  readonly arguments: Readonly<Record<string, unknown>>;
  readonly outcome: string;
  /** An ok call's result, as the agent receives it. */
  readonly result?: unknown;
  /** A failed call's detail, or a throw's message. */
  readonly detail?: string;
  readonly durationMs: number;
}

/** Where the channel and the supervisor send what they record: the daemon's {@link TranscriptWriter}. */
export interface TranscriptSink {
  /** A channel event (R1): messages, joins and leaves are written; every other event is not. */
  channelEvent(channel: string, event: WatchEvent): void;
  /** The harness ended a conversation (R1 (c)): told only to its watchers, so not a channel event. */
  conversationEnded(ended: ConversationEnded): void;
  modelExchange(exchange: ModelExchange): void;
  moduleCall(call: ModuleCallRecord): void;
}

/** A conversation the harness ended (`Channel.end`): budget exceeded, a call that cannot finish, … (R1 (c)). */
export interface ConversationEnded {
  readonly channel: string;
  readonly conversation: string;
  readonly user: string;
  readonly reason: ConversationErrorReason;
  readonly detail: string;
}

// ------------------------------------------------------------ the files

/** The file system the transcripts use: synchronous, injected so tests can fail calls. */
export interface TranscriptFiles {
  /** Appends to the file, creating it 0600. */
  append(file: string, data: string): void;
  /** Bytes in the file; 0 when it does not exist. */
  size(file: string): number;
  /**
   * A file first written in this run, made ready (R5 (a), R1): an existing one set 0600 and, when a crash left its last
   * line half written, ended with a line feed so the next line starts on its own. Its size after; 0 when it does not exist.
   */
  prepare(file: string): number;
  /** When the file was last modified. */
  modified(file: string): Date;
  /** The names in the folder, sorted; [] when it does not exist. */
  list(dir: string): string[];
  /**
   * The names of the folders in the folder, sorted; [] when it does not exist. A file beside them (a Finder `.DS_Store`)
   * or a symbolic link is not one: the channels are the transcript folder's folders (the completion review's F1).
   */
  folders(dir: string): string[];
  read(file: string): string;
  /** The file's content replaced by create-and-rename, 0600 (R6 (c)). */
  replace(file: string, data: string): void;
  remove(file: string): void;
  /** Removes the folder and everything in it. */
  removeTree(dir: string): void;
  /** Removes the folder only if it is empty: true when it was removed. */
  removeIfEmpty(dir: string): boolean;
  /** Makes the folder 0700, or sets an existing one to 0700 (R5 (a)). */
  privateDir(dir: string): void;
}

const PRIVATE_FILE = 0o600;
const PRIVATE_DIR = 0o700;
const PERMISSIONS = 0o777;
const LINE_FEED = 0x0a;

const isMissing = (error: unknown): boolean => (error as NodeJS.ErrnoException).code === 'ENOENT';

export const nodeTranscriptFiles: TranscriptFiles = {
  append: (file, data) => {
    appendFileSync(file, data, { mode: PRIVATE_FILE });
  },
  size: (file) => {
    try {
      return statSync(file).size;
    } catch (error) {
      if (isMissing(error)) return 0;
      throw error;
    }
  },
  prepare: (file) => {
    let info;
    try {
      info = statSync(file);
    } catch (error) {
      if (isMissing(error)) return 0;
      throw error;
    }
    if ((info.mode & PERMISSIONS) !== PRIVATE_FILE) chmodSync(file, PRIVATE_FILE);
    if (info.size === 0) return 0;
    const last = Buffer.alloc(1);
    const fd = openSync(file, 'r');
    try {
      readSync(fd, last, 0, 1, info.size - 1);
    } finally {
      closeSync(fd);
    }
    if (last[0] === LINE_FEED) return info.size;
    appendFileSync(file, '\n');
    return info.size + 1;
  },
  modified: (file) => statSync(file).mtime,
  list: (dir) => {
    try {
      return readdirSync(dir).sort(byCodeUnit);
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
  },
  folders: (dir) => {
    try {
      return readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isDirectory())
        .map((entry) => entry.name)
        .sort(byCodeUnit);
    } catch (error) {
      if (isMissing(error)) return [];
      throw error;
    }
  },
  read: (file) => readFileSync(file, 'utf8'),
  replace: (file, data) => {
    writePrivateFileSync(file, data);
  },
  remove: (file) => {
    rmSync(file);
  },
  removeTree: (dir) => {
    rmSync(dir, { recursive: true, force: true });
  },
  removeIfEmpty: (dir) => {
    try {
      rmdirSync(dir);
      return true;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOTEMPTY') return false;
      throw error;
    }
  },
  privateDir: (dir) => {
    mkdirSync(dir, { recursive: true, mode: PRIVATE_DIR });
    // An existing folder keeps its mode on mkdir: set to 0700 here, never left wider.
    const info = lstatSync(dir);
    if (!info.isDirectory()) throw new Error(`${dir} is not a directory`);
    if ((info.mode & PERMISSIONS) !== PRIVATE_DIR) chmodSync(dir, PRIVATE_DIR);
  },
};

/** One channel's transcript files, as `--list-state` lists them (R6 (a)). */
export interface TranscriptChannel {
  readonly channel: string;
  readonly bytes: number;
  /** The newest file's modification time, ISO 8601. */
  readonly savedAt: string;
}

/** What R6 needs of the transcripts: listed, removed and erased. The daemon's writer, or a {@link TranscriptFolder} offline. */
export interface TranscriptArchive {
  /** Every channel with transcript files, by name. */
  channels(): readonly TranscriptChannel[];
  /** Removes one channel's folder, or every one (`all`): what was removed, by channel. */
  remove(selector: { readonly all: true } | { readonly channel: string }): readonly TranscriptChannel[];
  /** Removes `user`'s lines from every file of the channel (R6 (c)). */
  eraseUser(channel: string, user: string): { readonly lines: number; readonly bytes: number };
}

/** A user's lines: those whose `user` is theirs, and any line that does not parse, which cannot be shown not to be (R6 (c)). */
function usersLine(line: string, user: string): boolean {
  try {
    return (JSON.parse(line) as { user?: unknown }).user === user;
  } catch {
    // A torn line (a crash mid-append) is removed by an erase: nothing proves it is not the user's.
    return true;
  }
}

/** The transcript files of a home, read and changed in place: the CLI's, with no daemon (R6), and the writer's own. */
export class TranscriptFolder implements TranscriptArchive {
  constructor(
    private readonly props: {
      readonly dir: string;
      readonly files: TranscriptFiles;
    },
  ) {}

  /** The day files of a channel, oldest first, by name. */
  dayFiles(channel: string): string[] {
    return this.props.files.list(join(this.props.dir, channel)).filter((n) => FILE_PATTERN.test(n));
  }

  channelDir(channel: string): string {
    return join(this.props.dir, channel);
  }

  channels(): readonly TranscriptChannel[] {
    const found: TranscriptChannel[] = [];
    for (const channel of this.props.files.folders(this.props.dir)) {
      const days = this.dayFiles(channel);
      if (days.length === 0) continue;
      let bytes = 0;
      let newest = 0;
      for (const day of days) {
        const file = join(this.props.dir, channel, day);
        bytes += this.props.files.size(file);
        newest = Math.max(newest, this.props.files.modified(file).getTime());
      }
      found.push({ channel, bytes, savedAt: new Date(newest).toISOString() });
    }
    return found;
  }

  remove(selector: { readonly all: true } | { readonly channel: string }): readonly TranscriptChannel[] {
    const named = this.channels().filter((c) => 'all' in selector || c.channel === selector.channel);
    for (const c of named) this.props.files.removeTree(this.channelDir(c.channel));
    if ('all' in selector && named.length > 0) this.props.files.removeTree(this.props.dir);
    return named;
  }

  eraseUser(channel: string, user: string): { readonly lines: number; readonly bytes: number } {
    let lines = 0;
    let bytes = 0;
    for (const day of this.dayFiles(channel)) {
      const file = join(this.channelDir(channel), day);
      const text = this.props.files.read(file);
      const all = text.split('\n');
      if (all.at(-1) === '') all.pop();
      const kept = all.filter((line) => !usersLine(line, user));
      if (kept.length === all.length) continue;
      // Every kept line ends with its line feed, a torn last line's removal included.
      const data = kept.map((line) => `${line}\n`).join('');
      lines += all.length - kept.length;
      bytes += Buffer.byteLength(text, 'utf8') - Buffer.byteLength(data, 'utf8');
      this.props.files.replace(file, data);
    }
    return { lines, bytes };
  }
}

// ------------------------------------------------------------ a line made safe

/** A cut string: its longest prefix of whole characters within `cap` UTF-8 bytes, and the marker (R3a). */
export function cutString(text: string, cap: number): string {
  const bytes = Buffer.byteLength(text, 'utf8');
  if (bytes <= cap) return text;
  const buffer = Buffer.from(text, 'utf8');
  let end = cap;
  // Back off a continuation byte (10xxxxxx) to the start of its character, so no character is split.
  while (end > 0 && ((buffer[end] ?? 0) & 0xc0) === 0x80) end -= 1;
  return `${buffer.subarray(0, end).toString('utf8')} [transcript cut: ${String(bytes)} bytes in full]`;
}

/** A character a text never holds: C0 controls but tab, line feed, vertical tab, form feed and carriage return. */
// eslint-friendly: built from code points rather than a control character in a regex literal (no-control-regex).
const BINARY_CHARACTER = new RegExp(
  `[${String.fromCharCode(0)}-${String.fromCharCode(8)}${String.fromCharCode(0x0e)}-${String.fromCharCode(0x1f)}]`,
);

/** Whether a module call's string is binary (R3a): a base64 `data:` URI, or one holding a character no text holds. */
function isBinary(text: string): boolean {
  return (text.startsWith('data:') && text.includes(';base64,')) || BINARY_CHARACTER.test(text);
}

function binaryOf(text: string): { readonly binary: { readonly bytes: number; readonly sha256: string } } {
  return {
    binary: {
      bytes: Buffer.byteLength(text, 'utf8'),
      sha256: createHash('sha256').update(text, 'utf8').digest('hex'),
    },
  };
}

/** Escapes a value for a RegExp alternation. */
function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** What one walk does to each string: redacts it, makes a binary one its hash (in a module call's fields), cuts it. */
interface Scrub {
  readonly secrets: RegExp | undefined;
  readonly binary: boolean;
  readonly cap: number;
}

function scrubString(text: string, scrub: Scrub, asValue: boolean): unknown {
  const redacted = scrub.secrets === undefined ? text : text.replace(scrub.secrets, REDACTED);
  if (asValue && scrub.binary && isBinary(redacted)) return binaryOf(redacted);
  return asValue ? cutString(redacted, scrub.cap) : redacted;
}

/** A copy of `value` with every string scrubbed and every key redacted, at most {@link MAX_DEPTH} deep. */
function scrubValue(value: unknown, scrub: Scrub, depth: number): unknown {
  if (typeof value === 'string') return scrubString(value, scrub, true);
  if (typeof value !== 'object' || value === null) return value;
  if (depth >= MAX_DEPTH) return DEEP_MARKER;
  if (Array.isArray(value)) return value.map((v: unknown) => scrubValue(v, scrub, depth + 1));
  const out: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(value)) {
    if (v === undefined) continue;
    out[scrubString(key, scrub, false) as string] = scrubValue(v, scrub, depth + 1);
  }
  return out;
}

/** The fields of a module call whose binary strings are written by their hash (R3a). */
const BINARY_FIELDS = new Set(['arguments', 'result', 'detail']);

// ------------------------------------------------------------ the writer

export interface TranscriptWriterProps {
  /** `logs/transcripts/` in ASHA_HOME. */
  readonly dir: string;
  readonly files: TranscriptFiles;
  readonly clock: () => Date;
  readonly logger: Logger;
  /** The daemon's runId: every line's `run`. */
  readonly run: string;
  /** Every secret value the harness holds now (R4); a throw refuses the line (R8). */
  readonly secrets: () => readonly string[];
  /** TRANSCRIPT_FIELD_CAP_BYTES in production; tests lower it. */
  readonly fieldCapBytes: number;
  /** TRANSCRIPT_FILE_CAP_BYTES in production. */
  readonly fileCapBytes: number;
  /** TRANSCRIPT_TOTAL_CAP_BYTES in production. */
  readonly totalCapBytes: number;
}

/** One channel's file of the current day, as the writer knows it. */
interface ChannelDay {
  /** Its size once read. */
  size: number | undefined;
  /** The (user, sha256) system prompts written to it in this run (R2). */
  readonly prompts: Set<string>;
  /** Lines refused over each cap this day (R5 (c)). */
  readonly dropped: { file: number; total: number };
}

/**
 * Appends each line to its channel's file of the current UTC day; keeps the files within their caps by refusing whole
 * lines (logged); deletes files older than the retention at start and at each day's first write. Lists, removes and
 * erases them for saved state's commands (R6), forgetting what it knew of the files it changed.
 */
export class TranscriptWriter implements TranscriptSink, TranscriptArchive {
  private readonly folder: TranscriptFolder;
  /** The UTC date of the last write (or of start). */
  private date: string | undefined;
  private readonly days = new Map<string, ChannelDay>();
  /** Every transcript file's bytes together, once measured. */
  private total: number | undefined;
  private pattern: { readonly key: string; readonly regexp: RegExp | undefined } = { key: '', regexp: undefined };

  constructor(private readonly props: TranscriptWriterProps) {
    this.folder = new TranscriptFolder({ dir: props.dir, files: props.files });
  }

  /** At daemon startup: the folder 0700, retention for today, and the total measured. */
  start(): void {
    try {
      this.props.files.privateDir(this.props.dir);
    } catch (error) {
      this.props.logger.error('log.transcript_retention_failed', { file: this.props.dir, error });
    }
    this.rollTo(utcDate(this.props.clock()));
  }

  /** At a clean daemon stop: the day's drop counts, if any. */
  close(): void {
    this.reportDrops();
  }

  channelEvent(channel: string, event: WatchEvent): void {
    if (event.type === 'message') this.write(channel, () => [messageLine(event.message)]);
    else if (event.type === 'agent_joined')
      this.write(channel, () => [{ type: 'agent_joined', channel, agent: event.agent }]);
    else if (event.type === 'agent_left')
      this.write(channel, () => [{ type: 'agent_left', channel, agent: event.agent, detail: event.detail }]);
  }

  conversationEnded(ended: ConversationEnded): void {
    this.write(ended.channel, () => [
      {
        type: 'conversation_ended',
        channel: ended.channel,
        conversation: ended.conversation,
        user: ended.user,
        reason: ended.reason,
        detail: ended.detail,
      },
    ]);
  }

  modelExchange(exchange: ModelExchange): void {
    // The prompts are chosen against the day file the lines go to, and count as written only once their lines are: a
    // refused or failed write writes them again next time, so no reference is ever left without its prompt (R2).
    const fresh: string[] = [];
    this.write(
      exchange.channel,
      (day) => {
        const prompts: Record<string, unknown>[] = [];
        const messages = exchange.request.messages.map((m) => {
          if (m.role !== 'system') return m;
          const sha256 = createHash('sha256').update(m.content, 'utf8').digest('hex');
          const key = `${exchange.user}\u0000${sha256}`;
          if (!day.prompts.has(key) && !fresh.includes(key)) {
            fresh.push(key);
            prompts.push({
              type: 'system_prompt',
              channel: exchange.channel,
              user: exchange.user,
              sha256,
              text: m.content,
            });
          }
          return { role: 'system', prompt: sha256 };
        });
        return [...prompts, exchangeLine(exchange, messages)];
      },
      (day) => {
        for (const key of fresh) day.prompts.add(key);
      },
    );
  }

  moduleCall(call: ModuleCallRecord): void {
    this.write(call.channel, () => [
      {
        type: 'module_call',
        channel: call.channel,
        conversation: call.conversation,
        user: call.user,
        handle: call.handle,
        call: call.call,
        module: call.module,
        tool: call.tool,
        kind: call.kind,
        consequential: call.consequential,
        arguments: call.arguments,
        outcome: call.outcome,
        ...(call.result === undefined ? {} : { result: call.result }),
        ...(call.detail === undefined ? {} : { detail: call.detail }),
        durationMs: call.durationMs,
      },
    ]);
  }

  channels(): readonly TranscriptChannel[] {
    return this.folder.channels();
  }

  remove(selector: { readonly all: true } | { readonly channel: string }): readonly TranscriptChannel[] {
    const removed = this.folder.remove(selector);
    for (const c of removed) this.forget(c.channel);
    this.total = undefined;
    // The folder itself is made again before the next write (R5 (a)).
    if ('all' in selector) this.props.files.privateDir(this.props.dir);
    return removed;
  }

  eraseUser(channel: string, user: string): { readonly lines: number; readonly bytes: number } {
    const erased = this.folder.eraseUser(channel, user);
    // R6 (d): the prompts written to the files rewritten are forgotten, and the file's size read again.
    this.forget(channel);
    this.total = undefined;
    return erased;
  }

  /** What the writer knew of a channel's day file, forgotten once a reset or an erase changed it (R6 (d)); its drop counts kept. */
  private forget(channel: string): void {
    const day = this.days.get(channel);
    if (day === undefined) return;
    day.prompts.clear();
    day.size = undefined;
  }

  /**
   * Writes the lines `make` gives for the channel's day file, in order, as one append — the clock read once, so the
   * lines and the file they go to are of one day — then `written`. Refused whole over a cap (logged), or on a failure
   * (logged): never thrown to the caller (R8).
   */
  private write(
    channel: string,
    make: (day: ChannelDay) => readonly Record<string, unknown>[],
    written?: (day: ChannelDay) => void,
  ): void {
    const now = this.props.clock();
    this.rollTo(utcDate(now));
    const date = present(this.date, 'transcript writer date');
    const dir = this.folder.channelDir(channel);
    const file = join(dir, `${date}.jsonl`);
    const day = this.day(channel);
    try {
      const scrub = this.scrub();
      const ts = now.toISOString();
      const data = make(day)
        .map((line) => `${jsonVisible(JSON.stringify(this.safeLine(ts, line, scrub)))}\n`)
        .join('');
      const bytes = Buffer.byteLength(data, 'utf8');
      this.total ??= this.measure();
      if (this.total + bytes > this.props.totalCapBytes) {
        this.refuse(channel, day, 'total', this.props.totalCapBytes);
        return;
      }
      this.props.files.privateDir(this.props.dir);
      this.props.files.privateDir(dir);
      // The file's first write in this run (or since a reset or an erase changed it): made ready, its size read.
      day.size ??= this.prepared(file);
      if (day.size + bytes > this.props.fileCapBytes) {
        this.refuse(channel, day, 'file', this.props.fileCapBytes);
        return;
      }
      this.props.files.append(file, data);
      day.size += bytes;
      this.total += bytes;
      written?.(day);
    } catch (error) {
      // A partial append leaves the sizes unknown: read again next time.
      day.size = undefined;
      this.total = undefined;
      this.props.logger.error('log.transcript_write_failed', { channel, file, error });
    }
  }

  /** The file made ready (`TranscriptFiles.prepare`), the total kept: a line feed it added counts. */
  private prepared(file: string): number {
    const before = this.props.files.size(file);
    const after = this.props.files.prepare(file);
    this.total = present(this.total, 'the measured total') + (after - before);
    return after;
  }

  /** `ts`, `run` and `type` first, then the line's fields, every string scrubbed (R3a, R4). */
  private safeLine(ts: string, line: Record<string, unknown>, scrub: Scrub): Record<string, unknown> {
    const out: Record<string, unknown> = { ts, run: this.props.run, type: line['type'] };
    const moduleCall = line['type'] === 'module_call';
    for (const [key, value] of Object.entries(line)) {
      if (key === 'type' || value === undefined) continue;
      out[key] = scrubValue(value, { ...scrub, binary: moduleCall && BINARY_FIELDS.has(key) }, 0);
    }
    return out;
  }

  /**
   * The redaction of the secrets held now (R4): one alternation, longest first, rebuilt only when they change. Each
   * value also as JSON escapes it, for a string field that holds JSON text (an approved call's arguments).
   */
  private scrub(): Scrub {
    const held = this.props.secrets().filter((s) => s.length > 0);
    const escaped = held.map((s) => JSON.stringify(s).slice(1, -1));
    const values = [...new Set([...held, ...escaped])].sort((a, b) => b.length - a.length);
    const key = values.join('\u0000');
    if (key !== this.pattern.key)
      this.pattern = {
        key,
        regexp: values.length === 0 ? undefined : new RegExp(values.map(escapeRegExp).join('|'), 'g'),
      };
    return { secrets: this.pattern.regexp, binary: false, cap: this.props.fieldCapBytes };
  }

  private refuse(channel: string, day: ChannelDay, scope: 'file' | 'total', capBytes: number): void {
    if (day.dropped[scope] === 0)
      this.props.logger.warn('log.transcript_capped', { channel, date: this.date, scope, capBytes });
    day.dropped[scope] += 1;
  }

  private day(channel: string): ChannelDay {
    let day = this.days.get(channel);
    if (day === undefined) {
      day = { size: undefined, prompts: new Set(), dropped: { file: 0, total: 0 } };
      this.days.set(channel, day);
    }
    return day;
  }

  /** Every transcript file's bytes together (R5 (c)). */
  private measure(): number {
    return this.folder.channels().reduce((n, c) => n + c.bytes, 0);
  }

  private rollTo(date: string): void {
    if (date === this.date) return;
    this.reportDrops();
    this.date = date;
    this.days.clear();
    this.total = undefined;
    this.retain(date);
  }

  private reportDrops(): void {
    for (const [channel, day] of this.days)
      for (const scope of ['file', 'total'] as const)
        if (day.dropped[scope] > 0)
          this.props.logger.warn('log.transcript_capped', {
            channel,
            date: this.date,
            scope,
            dropped: day.dropped[scope],
          });
    for (const day of this.days.values()) {
      day.dropped.file = 0;
      day.dropped.total = 0;
    }
  }

  /** R5 (b): every day file dated before today less the retention deleted, and a channel folder left empty removed. */
  private retain(today: string): void {
    const oldest = new Date(`${today}T00:00:00.000Z`);
    oldest.setUTCDate(oldest.getUTCDate() - TRANSCRIPT_RETENTION_DAYS);
    const keepFrom = utcDate(oldest);
    let channels: string[];
    try {
      channels = this.props.files.folders(this.props.dir);
    } catch (error) {
      this.props.logger.error('log.transcript_retention_failed', { file: this.props.dir, error });
      return;
    }
    for (const channel of channels) this.retainChannel(channel, keepFrom);
  }

  private retainChannel(channel: string, keepFrom: string): void {
    const dir = this.folder.channelDir(channel);
    try {
      const days = this.folder.dayFiles(channel);
      const old = days.filter((name) => present(FILE_PATTERN.exec(name)?.[1], 'a day file date') < keepFrom);
      for (const name of old) {
        const file = join(dir, name);
        try {
          this.props.files.remove(file);
        } catch (error) {
          this.props.logger.error('log.transcript_retention_failed', { file, error });
        }
      }
      if (old.length > 0) this.props.files.removeIfEmpty(dir);
    } catch (error) {
      this.props.logger.error('log.transcript_retention_failed', { file: dir, error });
    }
  }
}

/** A channel message as R1 (a) writes it: every field it has, each attachment's `name` first. */
function messageLine(message: ChannelMessage): Record<string, unknown> {
  const { attachments, ...rest } = message as ChannelMessage & {
    readonly attachments?: readonly { readonly path: string; readonly size: number; readonly sha256: string }[];
  };
  return {
    type: 'message',
    ...rest,
    ...(attachments === undefined
      ? {}
      : {
          attachments: attachments.map((a) => ({
            name: basename(a.path),
            path: a.path,
            size: a.size,
            sha256: a.sha256,
          })),
        }),
  };
}

/** A model exchange's line (R2): the request with each system prompt by its sha256, the tools by name. */
function exchangeLine(exchange: ModelExchange, messages: readonly unknown[]): Record<string, unknown> {
  const { request } = exchange;
  return {
    type: 'model_exchange',
    channel: exchange.channel,
    conversation: exchange.conversation,
    user: exchange.user,
    handle: exchange.handle,
    recipe: exchange.recipe,
    model: exchange.model,
    call: exchange.call,
    request: {
      messages,
      tools: (request.tools ?? []).map((t) => t.function.name),
      maxTokens: request.maxTokens,
      ...(request.requireToolCall === undefined ? {} : { requireToolCall: request.requireToolCall }),
      ...(request.images === undefined ? {} : { images: request.images }),
    },
    response: exchange.response,
    tokens: exchange.tokens,
    ms: exchange.ms,
  };
}

function utcDate(at: Date): string {
  return at.toISOString().slice(0, 10);
}

/**
 * The thinking R2 records: every `thinking` delta joined in order, then what the reply's text thinks, each part
 * trimmed and the non-empty ones joined by a blank line; `""` when there is none. The text thinks inside each
 * `<think>…</think>`; before a first `</think>` that has no `<think>` before it (a chat template that opened the block
 * itself); and after a last `<think>` that is never closed (a reply cut while thinking). The text itself is unchanged.
 */
export function thinkingOf(deltas: string, text: string): string {
  const parts = [deltas];
  const close = text.indexOf('</think>');
  const open = text.indexOf('<think>');
  let rest = text;
  if (close !== -1 && (open === -1 || close < open)) {
    parts.push(text.slice(0, close));
    rest = text.slice(close + '</think>'.length);
  }
  // A block: "<think>" then the least text up to "</think>" — "<think>a</think>b" matches "<think>a</think>".
  for (const m of rest.matchAll(/<think>([\s\S]*?)<\/think>/g)) parts.push(present(m[1], 'a think block'));
  const last = rest.lastIndexOf('<think>');
  if (last !== -1 && !rest.slice(last).includes('</think>')) parts.push(rest.slice(last + '<think>'.length));
  return parts
    .map((p) => p.trim())
    .filter((p) => p !== '')
    .join('\n\n');
}
