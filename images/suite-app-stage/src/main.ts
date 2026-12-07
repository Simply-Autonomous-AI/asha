// TEST-ONLY IMAGE — never shipped: `images/suite-*` and `dist/images/suite-*` are left out of every release
// (tools/release/pack.mts, NOT_SHIPPED and the dist clean-up; guarded by tests/unit/release.test.ts).
//
// The stage stub's scripted member, stage (the web repository's plan stage-e2e.md, R12): no model call. Each message is
// one turn of stage.ts, through the real agent SDK's `context.jobs` (resource-scheduler R32), `context.post` and
// `context.replyWithFiles`, its files written straight into /channel, the harness's volume, in the real container.

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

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
  type DeliveryHandler,
} from '../../../src/agent-sdk/index.js';
import { AGENT_CHAT_TIMEOUT_MS, AGENT_DRAIN_MS } from '../../../src/shared/protocol.js';
import { packOf, stageTurn } from './stage.js';

/** The SDK's bound on a request that is not a wait, a start or a collect (R32: `requestTimeoutMs`). */
const REQUEST_TIMEOUT_MS = 10_000;
/** How long the channel's stream may be silent: the other scripted images' figure. */
const STREAM_IDLE_TIMEOUT_MS = 45_000;
const CHANNEL_ROOT = '/channel';

const handler: DeliveryHandler = async (delivery, context) => {
  const { conversation, attachments } = delivery.message;
  await stageTurn(
    {
      pack: packOf(context.modules),
      jobs: context.jobs,
      writeFile: (name, bytes) => writeFile(join(CHANNEL_ROOT, name), bytes),
      reply: async (text) => {
        await context.post({ conversation, kind: 'output', text });
      },
      replyWithFiles: (text, files) => context.replyWithFiles({ conversation, text, files }),
    },
    attachments ?? [],
  );
};

const environment = readAgentEnvironment(process.env);
const telemetry = AgentTelemetry.forHarness(environment, (line) => process.stdout.write(`${line}\n`));
const client = new HarnessClient({
  environment,
  chatTimeoutMs: AGENT_CHAT_TIMEOUT_MS,
  requestTimeoutMs: REQUEST_TIMEOUT_MS,
  filesRequestTimeoutMs: REPLY_WITH_FILES_TIMEOUT_MS,
  streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
  // node:http, not Node's fetch, whose own 300 s header and body bounds would cut a long wait (http-fetch.ts).
  fetch: createHarnessFetch(harnessHttpAgent()),
  telemetry,
});
await exitOnFailure(
  async () => {
    await serveAgent({
      client,
      telemetry,
      name: 'stage',
      handler,
      process: nodeAgentProcess(process),
      imageTools: { manifest: await readImageManifest(new URL('../image.json', import.meta.url)), handlers: {} },
      workspace: '/workspace',
      channelSpace: CHANNEL_ROOT,
      log: new JsonLinesAgentLog({ write: (line) => process.stdout.write(line), clock: () => new Date() }),
      drainMs: AGENT_DRAIN_MS,
    });
  },
  nodeAgentProcess(process),
  (error) => {
    console.error('failed', error);
  },
);
