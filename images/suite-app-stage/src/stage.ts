// TEST-ONLY IMAGE — never shipped: `images/suite-*` and `dist/images/suite-*` are left out of every release
// (tools/release/pack.mts, NOT_SHIPPED and the dist clean-up; guarded by tests/unit/release.test.ts).
//
// The stage stub's turn (the web repository's plan stage-e2e.md, R12), with what it touches injected so the unit tests
// and the relay's integration test drive it: no model call. On a message carrying a PNG or JPEG (S13, the person's edit
// of an image they uploaded) it first
//   0. starts its pack's `edit` job on that picture, as the real team's artist edits one (`image` the attached path,
//      `instruction` the message's text, `out` /channel/edit-<the picture's first 16 hex>), waits for it to end, checks
//      the job read the very file the channel named (its result's sha256), collects `edited.png` into that folder,
//      checks it is the job's (its sha256), puts it at the channel's root as edit-<16 hex>.png (a returned file lies at
//      the root or in an upload's folder) and replies with it, `Read as: an edit of your upload <name>.` and a line
//      naming the input and the output, so the website's Result view shows it as the request's picture;
//   or, on words alone that begin "Draw" (S8, the person's first request), replies with image-<the words' first 16 hex
//      of sha256>.png, a 64 by 48 picture in the colour of that sha256, `Read as: a new image.` and a line naming it: the
//      page takes a request's first reply for its result, so this one carries the picture;
// then, on every message, it
//   1. writes stage.txt and stage.png into the channel (S6, and the picture the website reads back over the session);
//   2. posts five outputs in order, `stage 1 of 5` to `stage 5 of 5`, the first naming every file the message carried
//      (S5's stream in order; S9's upload, by its path and sha256). A model-free member makes no model call, so the
//      daemon sends no `ch_delta` for it: its stream is these five messages;
//   3. replies with the two files;
//   4. starts its pack's `ok` and `fail` jobs, waits for each to end, and replies `jobs ok <state>, fail <state>` (S10).
// Any refusal is replied as `refused <step> <reason>: <detail>` and ends the turn. The edit's own: `refused edit <step>
// <reason>: <detail>` for a refused start, wait or collect, `refused edit files <reason>` for a refused reply, `refused
// edit wait still <state> after 5 waits of 60000 ms` for a job that did not end (cancelled first), `edit <state>:
// <reason>` for one that ended other than succeeded, and `refused edit the job read …` or `refused edit the collected
// edited.png is …` where a sha256 is not the one it must be.

import { createHash } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';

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
/** The edit's command, its picture's name in the folder its `out` names, and how many of the sha256's hex name that folder. */
export const EDIT_COMMAND = 'edit';
export const EDITED_FILE = 'edited.png';
const EDIT_FOLDER_HEX = 16;
/** The edit's waits: each the SDK's bound or under; a 200,000,000-byte picture's copy into the job takes the longest. */
export const EDIT_WAITS = 5;
/**
 * An attached file the edit takes: a PNG or JPEG by its name.
 * Matches "/channel/upload-0123456789abcdef/stage.png" and "a.JPG"; does not match "in.txt" or "x.png.txt".
 * https://regex101.com/?flavor=javascript&regex=%5C.(png%7Cjpe%3Fg)%24&flags=i&testString=%2Fchannel%2Fupload-0123456789abcdef%2Fstage.png%0Aa.JPG%0Ain.txt%0Ax.png.txt
 */
const PICTURE = /\.(png|jpe?g)$/i;
/** The channel's root inside the member's container. */
const CHANNEL_ROOT = '/channel';
/**
 * Words that ask for a picture.
 * Matches "Draw a red kite" and "draw it"; does not match "Drawn already" or "stage run: hello".
 * https://regex101.com/?flavor=javascript&regex=%5Edraw%20&flags=i&testString=Draw%20a%20red%20kite%0Adraw%20it%0ADrawn%20already%0Astage%20run%3A%20hello
 */
const ASKS_TO_DRAW = /^draw /i;
/** The drawn picture: its size in pixels, and how many of the words' sha256's hex name it and colour it. */
const DRAWN_WIDTH = 64;
const DRAWN_HEIGHT = 48;
const DRAWN_NAME_HEX = 16;
const RGB_HEX = 6;
/** A granted module tool's name, `<pack>__<command>`, as the welcome lists it. */
const TOOL_SEPARATOR = '__';

/** One file a user's message carried, as the channel gives it. */
interface Attached {
  readonly path: string;
  readonly sha256: string;
}

/** The message a turn answers: the person's words and the files it carried. */
export interface StageMessage {
  readonly text: string;
  readonly attachments: readonly Attached[];
}

/** What a turn touches. */
export interface StageTurn {
  /** The pack the jobs belong to: `image_generation` where the stage build placed it, else `suite_app_stage`. */
  readonly pack: string;
  readonly jobs: Pick<AgentJobs, 'start' | 'wait' | 'collect' | 'cancel'>;
  /** Writes one file whole into /channel, by its name there. */
  readonly writeFile: (name: string, bytes: Buffer) => Promise<void>;
  /** Reads one file whole from /channel, by its /channel path. */
  readonly readFile: (path: string) => Promise<Buffer>;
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

/** What the edit job's `out/result.json` says of one picture (job.py, `edit`). */
interface Pictured {
  readonly format: string;
  readonly width: number;
  readonly height: number;
  readonly sha256: string;
}

/** One side of the edit's result, `input` or `output`, read whole; throws naming the field that is not as job.py writes it. */
function pictured(result: Readonly<Record<string, unknown>> | null, side: 'input' | 'output'): Pictured {
  const value = result?.[side];
  if (typeof value !== 'object' || value === null) throw new Error(`the edit's result has no ${side}`);
  const record = value as Readonly<Record<string, unknown>>;
  const { width, height, sha256 } = record;
  const format = side === 'output' ? 'png' : record['format'];
  if (
    typeof format !== 'string' ||
    typeof width !== 'number' ||
    typeof height !== 'number' ||
    typeof sha256 !== 'string'
  )
    throw new Error(`the edit's result's ${side} is not {format, width, height, sha256}: ${JSON.stringify(value)}`);
  return { format, width, height, sha256 };
}

/** The last path segment of a channel path. */
const nameOf = (path: string): string => path.slice(path.lastIndexOf('/') + 1);

/** A job waited for until it ends, at most {@link EDIT_WAITS} waits; the last view, or the refusal. */
async function waitToEnd(jobs: StageTurn['jobs'], job: string): Promise<Awaited<ReturnType<AgentJobs['wait']>>> {
  let view = await jobs.wait(job, JOB_WAIT_MS);
  for (
    let waits = 1;
    waits < EDIT_WAITS && 'id' in view && (view.state === 'starting' || view.state === 'running');
    waits += 1
  )
    view = await jobs.wait(job, JOB_WAIT_MS);
  return view;
}

/**
 * The edit of `picture` (S13): the job started on it, waited for, its result checked against the channel's sha256, its
 * picture collected and replied with. False when any step was refused or the job did not succeed, having said why.
 */
async function editTurn(turn: StageTurn, picture: Attached, instruction: string): Promise<boolean> {
  const stem = `edit-${picture.sha256.slice(0, EDIT_FOLDER_HEX)}`;
  const out = `${CHANNEL_ROOT}/${stem}`;
  const started = await turn.jobs.start({
    module: turn.pack,
    command: EDIT_COMMAND,
    arguments: { image: picture.path, instruction, out },
  });
  if (!started.ok) {
    await turn.reply(`refused edit start ${started.reason}: ${started.detail}`);
    return false;
  }
  const ended = await waitToEnd(turn.jobs, started.job);
  if (!('id' in ended)) {
    await turn.reply(`refused edit wait ${ended.reason}: ${ended.detail}`);
    return false;
  }
  if (ended.state === 'starting' || ended.state === 'running') {
    // Not ended within its waits: stopped, so nothing runs on behind the turn, and said as a refused wait.
    const cancelled = await turn.jobs.cancel(started.job);
    const after =
      'id' in cancelled ? `cancelled, ${cancelled.state}` : `not cancelled, ${cancelled.reason}: ${cancelled.detail}`;
    await turn.reply(
      `refused edit wait still ${ended.state} after ${String(EDIT_WAITS)} waits of ${String(JOB_WAIT_MS)} ms; ${after}`,
    );
    return false;
  }
  if (ended.state !== 'succeeded') {
    await turn.reply(`edit ${ended.state}: ${ended.failure?.reason ?? 'no reason given'}`);
    return false;
  }
  const input = pictured(ended.result, 'input');
  const output = pictured(ended.result, 'output');
  if (input.sha256 !== picture.sha256) {
    await turn.reply(`refused edit the job read ${input.sha256}, not the channel's ${picture.sha256}`);
    return false;
  }
  const collected = await turn.jobs.collect(started.job);
  if (!collected.ok) {
    await turn.reply(`refused edit collect ${collected.reason}: ${collected.detail}`);
    return false;
  }
  const edited = await turn.readFile(`${out}/${EDITED_FILE}`);
  const editedSha256 = createHash('sha256').update(edited).digest('hex');
  if (editedSha256 !== output.sha256) {
    await turn.reply(`refused edit the collected ${EDITED_FILE} is ${editedSha256}, not the job's ${output.sha256}`);
    return false;
  }
  const returnedName = `${stem}.png`;
  await turn.writeFile(returnedName, edited);
  const returned = await turn.replyWithFiles(
    [
      `Read as: an edit of your upload ${nameOf(picture.path)}.`,
      `edited ${picture.path} ${input.sha256} ${input.format} ${String(input.width)}x${String(input.height)} into ${returnedName} ${String(output.width)}x${String(output.height)} ${output.sha256}`,
    ].join('\n'),
    [`${CHANNEL_ROOT}/${returnedName}`],
  );
  if (!returned.ok) {
    await turn.reply(`refused edit files ${returned.reason}`);
    return false;
  }
  return true;
}

/** One PNG chunk: its data's length, its type, its data, and the CRC of the two. */
function pngChunk(type: string, data: Buffer): Buffer {
  const typed = Buffer.concat([Buffer.from(type, 'latin1'), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(typed));
  return Buffer.concat([length, typed, crc]);
}

/** A picture of one colour: 8-bit RGB, each row filtered None. */
function solidPng(width: number, height: number, rgb: Buffer): Buffer {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(width, 0);
  header.writeUInt32BE(height, 4);
  // Bit depth 8 and colour type 2 (RGB); compression, filter and interlace 0.
  header.set([8, 2], 8);
  const row = Buffer.concat([Buffer.alloc(1), ...Array.from({ length: width }, () => rgb)]);
  const rows = Buffer.concat(Array.from({ length: height }, () => row));
  return Buffer.concat([
    Buffer.from('89504e470d0a1a0a', 'hex'),
    pngChunk('IHDR', header),
    pngChunk('IDAT', deflateSync(rows)),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/** The picture the words ask for (S8), replied with; false when the reply was refused, having said why. */
async function drawTurn(turn: StageTurn, words: string): Promise<boolean> {
  const seed = createHash('sha256').update(words).digest('hex');
  const name = `image-${seed.slice(0, DRAWN_NAME_HEX)}.png`;
  const png = solidPng(DRAWN_WIDTH, DRAWN_HEIGHT, Buffer.from(seed.slice(0, RGB_HEX), 'hex'));
  await turn.writeFile(name, png);
  const size = `${String(DRAWN_WIDTH)}x${String(DRAWN_HEIGHT)}`;
  const returned = await turn.replyWithFiles(
    `Read as: a new image.\ndrew ${name} ${size} ${createHash('sha256').update(png).digest('hex')}`,
    [`${CHANNEL_ROOT}/${name}`],
  );
  if (!returned.ok) await turn.reply(`refused draw files ${returned.reason}`);
  return returned.ok;
}

/** One message's turn: the edit first where it carries a picture, or the drawing words alone ask for, then the stage's files, stream and jobs. */
export async function stageTurn(turn: StageTurn, message: StageMessage): Promise<void> {
  const attached = message.attachments;
  const picture = attached.find((each) => PICTURE.test(each.path));
  if (picture !== undefined && !(await editTurn(turn, picture, message.text))) return;
  if (attached.length === 0 && ASKS_TO_DRAW.test(message.text) && !(await drawTurn(turn, message.text))) return;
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
