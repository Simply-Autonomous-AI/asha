// TEST-ONLY IMAGE — never shipped: `images/suite-*` and `dist/images/suite-*` are left out of every release
// (tools/release/pack.mts, NOT_SHIPPED and the dist clean-up; guarded by tests/unit/release.test.ts).
//
// The stage stub's turn (the web repository's plan stage-e2e.md, R12), with what it touches injected so the unit tests
// and the relay's integration test drive it: no model call. On every message it
//   1. writes stage.txt and stage.png into the channel (S6, and the picture the website reads back over the session);
//   2. posts five outputs in order, `stage 1 of 5` to `stage 5 of 5`, the first naming every file the message carried
//      (S5's stream in order; S9's upload, by its path and sha256). A model-free member makes no model call, so the
//      daemon sends no `ch_delta` for it: its stream is these five messages;
//   3. replies with the two files;
//   4. starts its pack's `ok` and `fail` jobs, waits for each to end, and replies `jobs ok <state>, fail <state>` (S10).
// Any refusal is replied as `refused <step> <reason>: <detail>` and ends the turn.

import type { AgentJobs } from '../../../src/agent-sdk/jobs.js';

/** The two files the stub writes, by their names in /channel. */
export const STAGE_TEXT_FILE = 'stage.txt';
export const STAGE_PICTURE_FILE = 'stage.png';
/** stage.txt's text. */
export const STAGE_TEXT = 'The stage stub wrote this file.\n';
/** stage.png: a 1 by 1 PNG, one opaque pixel, written as these bytes. */
export const STAGE_PICTURE = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
  'base64',
);
/** How many outputs the stub's stream is. */
const STREAMED_OUTPUTS = 5;
/** Each job's wait: three steps of a second each finish well inside it; the SDK bounds it at 75,000 ms. */
export const JOB_WAIT_MS = 60_000;
/** The commands the stub starts, in order: the one that succeeds, then the one that fails. */
const STAGE_COMMANDS = ['ok', 'fail'] as const;
/** The channel's root inside the member's container. */
const CHANNEL_ROOT = '/channel';
/** A granted module tool's name, `<pack>__<command>`, as the welcome lists it. */
const TOOL_SEPARATOR = '__';

/** One file a user's message carried, as the channel gives it. */
interface Attached {
  readonly path: string;
  readonly sha256: string;
}

/** What a turn touches. */
export interface StageTurn {
  /** The pack the jobs belong to: `image_generation` where the stage build placed it, else `suite_app_stage`. */
  readonly pack: string;
  readonly jobs: Pick<AgentJobs, 'start' | 'wait'>;
  /** Writes one file whole into /channel, by its name there. */
  readonly writeFile: (name: string, bytes: Buffer) => Promise<void>;
  /** One output to the message's conversation. */
  readonly reply: (text: string) => Promise<void>;
  /** One output carrying files, each by its /channel path (`reply_with_files`). */
  readonly replyWithFiles: (
    text: string,
    files: readonly string[],
  ) => Promise<{ readonly ok: true } | { readonly ok: false; readonly reason: string }>;
}

/**
 * The pack whose `ok` command the member was granted, read from its granted module tools (`<pack>__ok`), so the same
 * image serves the pack under its own id and under the name the stage build gives it. Throws, naming the tools, when
 * none is `<pack>__ok`.
 */
export function packOf(modules: readonly { readonly name: string }[]): string {
  const suffix = `${TOOL_SEPARATOR}${STAGE_COMMANDS[0]}`;
  const found = modules.find((each) => each.name.endsWith(suffix));
  if (found === undefined)
    throw new Error(`no granted tool ends ${suffix}: ${modules.map((each) => each.name).join(', ') || 'none'}`);
  return found.name.slice(0, -suffix.length);
}

/** The first output's words: its place in the stream and, when the message carried files, each one's path and sha256. */
function streamed(index: number, attached: readonly Attached[]): string {
  const place = `stage ${String(index)} of ${String(STREAMED_OUTPUTS)}`;
  if (index !== 1 || attached.length === 0) return place;
  const named = attached.map((each) => [each.path, each.sha256].join(' ')).join(', ');
  return `${place}; attached ${named}`;
}

/** One message's turn. */
export async function stageTurn(turn: StageTurn, attached: readonly Attached[]): Promise<void> {
  await turn.writeFile(STAGE_TEXT_FILE, Buffer.from(STAGE_TEXT, 'utf8'));
  await turn.writeFile(STAGE_PICTURE_FILE, STAGE_PICTURE);
  for (let index = 1; index <= STREAMED_OUTPUTS; index += 1) await turn.reply(streamed(index, attached));
  const returned = await turn.replyWithFiles('stage files', [
    `${CHANNEL_ROOT}/${STAGE_TEXT_FILE}`,
    `${CHANNEL_ROOT}/${STAGE_PICTURE_FILE}`,
  ]);
  if (!returned.ok) {
    await turn.reply(`refused files ${returned.reason}`);
    return;
  }
  const started: { readonly command: string; readonly job: string }[] = [];
  for (const command of STAGE_COMMANDS) {
    const answer = await turn.jobs.start({ module: turn.pack, command, arguments: {} });
    if (!answer.ok) {
      await turn.reply(`refused start ${answer.reason}: ${answer.detail}`);
      return;
    }
    started.push({ command, job: answer.job });
  }
  const ends: string[] = [];
  for (const { command, job } of started) {
    const ended = await turn.jobs.wait(job, JOB_WAIT_MS);
    if (!('id' in ended)) {
      await turn.reply(`refused wait ${ended.reason}: ${ended.detail}`);
      return;
    }
    ends.push(`${command} ${ended.state}`);
  }
  await turn.reply(`jobs ${ends.join(', ')}`);
}
