// Chat's agent as one call (docs/plans/chat.md; part 3 tasks, T5a, T18; R172): `runChat({ workspace })` serves the REST
// routes of api.ts and answers each message with the answering loop (answer.ts), over the one store and map of live replies
// that it opens on the persisted folder it is given. main.ts calls it with `/workspace`, the image's folder; a test's child
// calls it with a folder of its own, so that no variable of the environment is read for it. Run as
// `erase-user --channel <c> --user <u>`, it is instead the harness's one-shot per-person erase the image's `eraseUser`
// promises (T5b, erase.ts) over the same folder: no channel, no model, no environment, and no store opened.

import { randomUUID } from 'node:crypto';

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
  type AgentLog,
} from '../../../src/agent-sdk/index.js';
import { AGENT_CHAT_TIMEOUT_MS, AGENT_DRAIN_MS } from '../../../src/shared/protocol.js';
import { answerHandler, serverTimeZone, type AnswerDeps } from './answer.js';
import { api } from './api.js';
import { runEraseMode } from './erase.js';
import { publish, usageTeller } from './feed.js';
import { openWorld } from './world.js';

/** What Chat's agent is run over: the persisted folder its people's files are in. */
export interface ChatOptions {
  readonly workspace: string;
}

/** Where the mode word stands in `process.argv`: after node and the script. */
const MODE_ARGUMENT = 2;
/** The SDK's bound on a request that is not a wait, a start or a collect (R32: `requestTimeoutMs`). */
const REQUEST_TIMEOUT_MS = 10_000;
/** How long the channel's stream may be silent: the other images' figure. */
const STREAM_IDLE_TIMEOUT_MS = 45_000;

/**
 * What the answering loop of the process is given: the store and live replies opened over `workspace` (the process's one
 * opening, world.ts), the feed's guarded `publish` and its one usage teller, the clock, a new random id for each row, and the agent's log.
 */
export function chatDeps(workspace: string, log: AgentLog): AnswerDeps {
  const { store, live } = openWorld(workspace);
  return {
    store,
    live,
    publish: (user, event) => {
      publish(user, event);
    },
    // The routes' teller too (R211): a person's usage is told once, whoever wrote.
    usage: usageTeller,
    now: () => new Date(),
    // The container's zone, which the daemon sets to the host's (TZ): read once, at the start.
    timeZone: serverTimeZone(),
    // A wait that never holds the process up and never rejects: an abort ends it at once.
    wait: (ms, signal) =>
      new Promise<void>((resolve) => {
        if (signal.aborted) {
          resolve();
          return;
        }
        const timer = setTimeout(done, ms);
        timer.unref();
        signal.addEventListener('abort', done, { once: true });
        function done(): void {
          clearTimeout(timer);
          signal.removeEventListener('abort', done);
          resolve();
        }
      }),
    newId: () => randomUUID(),
    log,
  };
}

/** Chat's agent over `options.workspace`, or its erase mode when the process was started as `erase-user …`. */
export async function runChat(options: ChatOptions): Promise<void> {
  if (process.argv[MODE_ARGUMENT] === 'erase-user') {
    // The harness reads exactly one line on stdout; the exit code says how it went.
    process.exitCode = await runEraseMode(process.argv.slice(MODE_ARGUMENT), {
      root: options.workspace,
      stdout: (text) => process.stdout.write(text),
      stderr: (text) => process.stderr.write(text),
    });
    return;
  }
  await runAgent(options.workspace);
}

async function runAgent(workspace: string): Promise<void> {
  const environment = readAgentEnvironment(process.env);
  const telemetry = AgentTelemetry.forHarness(environment, (line) => process.stdout.write(`${line}\n`));
  const log = new JsonLinesAgentLog({ write: (line) => process.stdout.write(line), clock: () => new Date() });
  const client = new HarnessClient({
    environment,
    chatTimeoutMs: AGENT_CHAT_TIMEOUT_MS,
    requestTimeoutMs: REQUEST_TIMEOUT_MS,
    filesRequestTimeoutMs: REPLY_WITH_FILES_TIMEOUT_MS,
    streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
    // node:http, not Node's fetch, whose own 300 s header and body bounds would cut a long wait (http-fetch.ts).
    fetch: createHarnessFetch(harnessHttpAgent(), log),
    telemetry,
  });
  await exitOnFailure(
    async () => {
      await serveAgent({
        client,
        telemetry,
        name: 'chat',
        handler: answerHandler(chatDeps(workspace, log)),
        process: nodeAgentProcess(process),
        imageTools: { manifest: await readImageManifest(new URL('../image.json', import.meta.url)), handlers: {} },
        workspace,
        channelSpace: null,
        log,
        drainMs: AGENT_DRAIN_MS,
        api,
      });
    },
    nodeAgentProcess(process),
    (error) => {
      console.error('failed', error);
    },
  );
}
