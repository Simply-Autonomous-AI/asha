// TEST-ONLY IMAGE — never shipped: `images/suite-*` and `dist/images/suite-*` are left out of every release
// (tools/release/pack.mts, NOT_SHIPPED and the dist clean-up; guarded by tests/unit/release.test.ts).
//
// The agent suite's scripted agent for files (docs/plans/archive/agent-files.md A3, A6, A11, A12): no model call. Each message
// is one command, run with the SDK's own file tools and its reply_with_files, and answered with one reply:
//   write <path> <text…>   write_file, the result as JSON
//   read <path>            read_file, the result as JSON
//   attachments            the message's `attachments`, as JSON (R9)
//   return <path…>         reply_with_files naming the paths: "returned", or "refused file_refused" (R12)
//   fail <text…>           throws new Error(<text…>) from the handler: the agent fails, and exits 1 (debt-paydown R17, D25)
//   wait <n>               waits n seconds (an integer 1 to 30), then replies "waited <n>"; anything else is answered
//                          "refused wait <arg>" (debt-paydown R17: a turn in progress while the daemon stops, A13)
//   grow <path> <bytes>    grows /channel/<path> to exactly <bytes> by one MP4 `free` box (grow.ts): "grown <bytes>", or
//                          "refused <reason>" (the web plan cloud-connect-artifacts A12's 150 MB and 5 GiB videos)
//   size <unit> <count>    sizes the channel by its team's allowance, context.size({units: {<unit>: <count>}}):
//                          "sized <bytes> <fileBytes>", or "refused size <reason>" (A12's suite-files-a12 team)
//   note-write <kind> <key> <text…>
//                          writes a team note, context.notes.write (docs/plans/archive/team-notes.md R12, R19): "wrote <id>",
//                          or "refused <reason> <detail>"; "no notes" when the welcome named none (teams/suite-notes)
//   note-read <kind>       reads the team's notes of that kind, context.notes.read: their texts, newest first, as JSON;
//                          or "refused <reason> <detail>"; "no notes" when the welcome named none
//   anything else          "noted"
// It runs the real agent SDK in the real container: /channel is the harness's volume, checked at its start (R10).

import {
  AgentTelemetry,
  exitOnFailure,
  HarnessClient,
  createHarnessFetch,
  harnessHttpAgent,
  JsonLinesAgentLog,
  nodeAgentProcess,
  readAgentEnvironment,
  readImageManifest,
  REPLY_WITH_FILES_TIMEOUT_MS,
  serveAgent,
  TurnBudget,
  type DeliveryHandler,
} from '../../../src/agent-sdk/index.js';
import { AGENT_CHAT_TIMEOUT_MS, AGENT_DRAIN_MS } from '../../../src/shared/protocol.js';
import { growWithFreeBox } from './grow.js';

/** `grow <path> <bytes>`'s answer (grow.ts). */
async function grow(args: readonly string[]): Promise<string> {
  const grown = await growWithFreeBox('/channel', args[0] ?? '', Number(args[1]));
  return grown.ok ? `grown ${String(grown.bytes)}` : `refused ${grown.reason}`;
}

/** `size <unit> <count>`'s answer: the channel's bytes and largest file once sized, or why it was refused. */
async function size(context: Parameters<DeliveryHandler>[1], args: readonly string[]): Promise<string> {
  try {
    const sized = await context.size({ units: { [args[0] ?? '']: Number(args[1]) } });
    return `sized ${String(sized.bytes)} ${String(sized.fileBytes)}`;
  } catch (error: unknown) {
    return `refused size ${error instanceof Error ? error.message : String(error)}`;
  }
}

/** `note-write` and `note-read`'s answers (team-notes R19): through context.notes, the delivery's conversation. */
async function note(
  context: Parameters<DeliveryHandler>[1],
  command: string,
  args: readonly string[],
): Promise<string> {
  const notes = context.notes;
  if (notes === undefined) return 'no notes';
  if (command === 'note-write') {
    const written = await notes.write({ kind: args[0] ?? '', key: args[1] ?? '', text: args.slice(2).join(' ') });
    return written.ok ? `wrote ${written.value.note.id}` : `refused ${written.reason} ${written.detail}`;
  }
  const read = await notes.read({ kinds: [args[0] ?? ''] });
  return read.ok ? JSON.stringify(read.value.notes.map((n) => n.text)) : `refused ${read.reason} ${read.detail}`;
}

const handler: DeliveryHandler = async (delivery, context) => {
  const { message } = delivery;
  const conversation = message.conversation;
  const [command, ...rest] = message.text.trim().split(/\s+/);
  const reply = (text: string) => context.post({ conversation, kind: 'output', text });
  const tool = (name: string, args: Record<string, unknown>) =>
    context.tools.run({ id: name, name, arguments: args }, new TurnBudget());
  if (command === 'write') {
    await reply(await tool('write_file', { path: rest[0], content: rest.slice(1).join(' ') }));
    return;
  }
  if (command === 'read') {
    await reply(await tool('read_file', { path: rest[0] }));
    return;
  }
  if (command === 'attachments') {
    await reply(JSON.stringify(message.attachments ?? []));
    return;
  }
  if (command === 'return') {
    const result = await context.replyWithFiles({ conversation, text: 'returned', files: rest });
    if (!result.ok) await reply(`refused ${result.reason}`);
    return;
  }
  if (command === 'grow') {
    await reply(await grow(rest));
    return;
  }
  if (command === 'size') {
    await reply(await size(context, rest));
    return;
  }
  if (command === 'note-write' || command === 'note-read') {
    await reply(await note(context, command, rest));
    return;
  }
  if (command === 'fail') throw new Error(rest.join(' '));
  if (command === 'wait') {
    const arg = rest.join(' ');
    if (!/^([1-9]|[12]\d|30)$/.test(arg)) {
      await reply(`refused wait ${arg}`);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, Number(arg) * 1_000));
    await reply(`waited ${arg}`);
    return;
  }
  await reply('noted');
};

const environment = readAgentEnvironment(process.env);
const telemetry = AgentTelemetry.forHarness(environment, (line) => process.stdout.write(`${line}\n`));
const log = new JsonLinesAgentLog({ write: (line) => process.stdout.write(line), clock: () => new Date() });
const client = new HarnessClient({
  environment,
  chatTimeoutMs: AGENT_CHAT_TIMEOUT_MS,
  requestTimeoutMs: 10_000,
  // An output with files waits on the daemon's copies: 30 s, not 10 (docs/plans/archive/agent-files.md R12).
  filesRequestTimeoutMs: REPLY_WITH_FILES_TIMEOUT_MS,
  streamIdleTimeoutMs: 45_000,
  // node:http, not Node's fetch, whose own 300 s header and body bounds would cut a long module call (http-fetch.ts).
  fetch: createHarnessFetch(harnessHttpAgent(), log),
  telemetry,
});
await exitOnFailure(
  async () => {
    await serveAgent({
      client,
      telemetry,
      name: 'scribe',
      handler,
      process: nodeAgentProcess(process),
      imageTools: { manifest: await readImageManifest(new URL('../image.json', import.meta.url)), handlers: {} },
      workspace: '/workspace',
      // The channel's file space, mounted by the harness in every agent container (docs/plans/archive/agent-files.md R4, R10).
      channelSpace: '/channel',
      log,
      drainMs: AGENT_DRAIN_MS,
    });
  },
  nodeAgentProcess(process),
  // Captured in the agent's log, then exit 1 at once (exitOnFailure); serveAgent has flushed the spans.
  (error) => {
    console.error('failed', error);
  },
);
