// `asha --transcript channel=<c> [conversation=<id>] [since=<YYYY-MM-DD>]` (docs/plans/archive/inspectable-logs.md R7): a
// channel's transcript printed turn by turn, from its files alone — no daemon is asked or started. The format the
// files hold is docs/architecture/transcripts.md; `jq` reads them as well.

import { join } from 'node:path';

import { NAME_PATTERN } from '../shared/protocol.js';
import { harnessPaths } from '../shared/paths.js';
import { EXIT, USAGE, type Ctx } from './commands.js';
import { TranscriptFolder, nodeTranscriptFiles, transcriptsDir } from '../daemon/transcripts/index.js';

/** The arguments of `--transcript`. */
interface TranscriptArgs {
  readonly channel: string;
  readonly conversation: string | undefined;
  readonly since: string | undefined;
}

/** A UTC day as `since=` takes it, and as the files are named: `2026-11-05`, not `2026-11-5` or `11/05/2026`. */
const DAY = /^\d{4}-\d{2}-\d{2}$/;

/** parseTranscriptArgs' error, typed as its result (see messageArgsProblem in commands.ts on why every return must go through one). */
function argsProblem(message: string): TranscriptArgs | string {
  return message;
}

/** Parses `--transcript`'s arguments; the problem as the `✗` line's text when malformed. */
function parseTranscriptArgs(argv: readonly string[]): TranscriptArgs | string {
  const values = new Map<string, string>();
  for (const arg of argv) {
    const eq = arg.indexOf('=');
    const key = eq > 0 ? arg.slice(0, eq) : '';
    if (!['channel', 'conversation', 'since'].includes(key)) return argsProblem(`unrecognized argument: ${arg}`);
    if (values.has(key)) return argsProblem(`${key}= given twice`);
    values.set(key, arg.slice(eq + 1));
  }
  const channel = values.get('channel');
  if (channel === undefined) return argsProblem('--transcript needs channel=<channel>');
  if (!NAME_PATTERN.test(channel))
    return argsProblem(`"${channel}" is not a valid channel name (${String(NAME_PATTERN)})`);
  const since = values.get('since');
  if (since !== undefined && (!DAY.test(since) || Number.isNaN(Date.parse(`${since}T00:00:00Z`))))
    return argsProblem(`since= is a UTC day, YYYY-MM-DD, not ${since}`);
  const conversation = values.get('conversation');
  if (conversation === '') return argsProblem('conversation= needs an id');
  return argsOk({ channel, conversation, since });
}

/** parseTranscriptArgs' success, typed the same way as argsProblem. */
function argsOk(args: TranscriptArgs): TranscriptArgs | string {
  return args;
}

/** One transcript line, as read: only the fields the printer reads are named. */
type Line = Readonly<Record<string, unknown>>;

/**
 * `JSON.stringify`, typed to admit the `undefined` it returns at runtime for `undefined` (see the same in
 * src/daemon/modules/cut.ts).
 */
const stringify = JSON.stringify as (value: unknown) => string | undefined;

const str = (value: unknown): string => (typeof value === 'string' ? value : (stringify(value) ?? 'null'));

/** A text's later lines indented two spaces, under its first. */
const indented = (text: string): string => text.split('\n').join('\n  ');

/** A token count, or `?` where the stream did not get that far. */
const count = (value: unknown): string => (typeof value === 'number' ? String(value) : '?');

function messageEntry(line: Line): string[] {
  const call = line['call'] as { readonly id: string; readonly role: string } | undefined;
  const conversation = line['conversation'] === null ? '-' : str(line['conversation']);
  const to = line['to'] === null ? 'everyone' : str(line['to']);
  const role = call === undefined ? '' : ` ${call.role} ${call.id}`;
  const out = [
    `${str(line['ts'])} ${conversation} ${str(line['from'])} → ${to} ${str(line['kind'])}${role}: ${indented(str(line['text']))}`,
  ];
  for (const a of (line['attachments'] ?? []) as readonly { readonly name: string; readonly path: string }[])
    out.push(`  attached ${a.name} ${a.path}`);
  for (const f of (line['files'] ?? []) as readonly { readonly name: string; readonly size: number }[])
    out.push(`  returned ${f.name} (${String(f.size)} bytes)`);
  return out;
}

function exchangeEntry(line: Line): string[] {
  const response = line['response'] as Readonly<Record<string, unknown>>;
  const tokens = line['tokens'] as Readonly<Record<string, unknown>>;
  const ok = response['ok'] === true;
  const finish = response['finishReason'] === null ? '-' : str(response['finishReason']);
  const end = ok ? finish : str(response['reason']);
  const out = [
    `${str(line['ts'])} ${str(line['conversation'])} model ${str(line['handle'])} ${str(line['recipe'])} ${str(line['model'])} ${count(tokens['prompt'])}+${count(tokens['completion'])} tokens ${end}`,
  ];
  if (response['thinking'] !== '') out.push(`  thinking: ${indented(str(response['thinking']))}`);
  if (response['text'] !== '') out.push(`  text: ${indented(str(response['text']))}`);
  for (const call of (response['toolCalls'] ?? []) as readonly { readonly name: string; readonly arguments: unknown }[])
    out.push(`  tool ${call.name} ${JSON.stringify(call.arguments)}`);
  // A failed call's tool calls are what was streamed before it ended, their arguments raw text, perhaps cut short: the
  // clue to a truncated call (R7, amended 2026-11-15 by the unit-test review's R1-SEM-001).
  for (const call of (response['toolArgs'] ?? []) as readonly { readonly name: string; readonly arguments: string }[])
    out.push(`  tool ${call.name} ${indented(call.arguments)}`);
  if (!ok) out.push(`  detail: ${indented(str(response['detail']))}`);
  return out;
}

function moduleEntry(line: Line): string[] {
  return [
    `${str(line['ts'])} ${str(line['conversation'])} module ${str(line['handle'])} ${str(line['module'])}/${str(line['tool'])} ${str(line['outcome'])} ${String(line['durationMs'])} ms`,
    `  arguments: ${JSON.stringify(line['arguments'])}`,
    'result' in line ? `  result: ${JSON.stringify(line['result'])}` : `  detail: ${indented(str(line['detail']))}`,
  ];
}

/** One line's printed entry (R7); none for a system prompt, which an exchange names by its sha256. */
function transcriptEntry(line: Line): string[] {
  switch (line['type']) {
    case 'message':
      return messageEntry(line);
    case 'model_exchange':
      return exchangeEntry(line);
    case 'module_call':
      return moduleEntry(line);
    case 'agent_joined':
      return [`${str(line['ts'])} - ${str(line['agent'])} joined`];
    case 'agent_left':
      return [`${str(line['ts'])} - ${str(line['agent'])} left: ${str(line['detail'])}`];
    default:
      return [];
  }
}

/** The lines `args` selects from the channel's files, oldest first. */
function selected(ctx: Ctx, folder: TranscriptFolder, args: TranscriptArgs): readonly Line[] {
  const days = folder.dayFiles(args.channel).filter((d) => args.since === undefined || d.slice(0, 10) >= args.since);
  const lines: Line[] = [];
  for (const [d, day] of days.entries()) {
    const file = join(folder.channelDir(args.channel), day);
    const read = fileLines(ctx, file, d === days.length - 1);
    lines.push(...read.filter((l) => args.conversation === undefined || l['conversation'] === args.conversation));
  }
  return lines;
}

/** A line parsed, or undefined when it is not JSON or not a JSON object (a bare `null` or number is no transcript line). */
function parsedLine(text: string): Line | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === 'object' && value !== null && !Array.isArray(value) ? (value as Line) : undefined;
  } catch {
    return undefined;
  }
}

/**
 * One file's lines, parsed. A line that does not parse is skipped, named on stderr: a crash leaves its last line half
 * written, which the next start ends with a line feed (R5 (a)), so one bad line must not hide a channel's history (the
 * completion review's F2). The daemon may be appending to the newest file, so its last line is said to be still written.
 */
function fileLines(ctx: Ctx, file: string, newest: boolean): readonly Line[] {
  const raw = nodeTranscriptFiles.read(file).split('\n');
  if (raw.at(-1) === '') raw.pop();
  const lines: Line[] = [];
  for (const [i, text] of raw.entries()) {
    const line = parsedLine(text);
    if (line !== undefined) lines.push(line);
    else if (newest && i === raw.length - 1) ctx.stderr(`⚠ ${file}: its last line is still being written\n`);
    else ctx.stderr(`⚠ ${file}:${String(i + 1)}: not a transcript line, skipped\n`);
  }
  return lines;
}

/** `asha --transcript …` (R7). */
export function transcriptCommand(ctx: Ctx, argv: readonly string[]): Promise<number> {
  const args = parseTranscriptArgs(argv);
  if (typeof args === 'string') {
    ctx.stderr(`✗ ${args}\n\n${USAGE}`);
    return Promise.resolve(EXIT.usage);
  }
  const dir = transcriptsDir(harnessPaths(ctx.env).logsDir);
  const folder = new TranscriptFolder({ dir, files: nodeTranscriptFiles });
  if (folder.dayFiles(args.channel).length === 0) {
    ctx.stderr(`✗ no transcript of channel ${args.channel} in ${dir}\n`);
    return Promise.resolve(EXIT.failed);
  }
  const printed = selected(ctx, folder, args).flatMap(transcriptEntry);
  if (printed.length === 0) {
    const narrowed = [
      ...(args.conversation === undefined ? [] : [` conversation=${args.conversation}`]),
      ...(args.since === undefined ? [] : [` since=${args.since}`]),
    ].join('');
    ctx.stderr(`✗ no transcript lines of channel ${args.channel}${narrowed}\n`);
    return Promise.resolve(EXIT.failed);
  }
  for (const entry of printed) ctx.stdout(`${entry}\n`);
  return Promise.resolve(EXIT.ok);
}
