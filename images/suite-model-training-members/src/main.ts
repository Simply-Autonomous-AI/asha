// TEST-ONLY IMAGE — never shipped: `images/suite-*` and `dist/images/suite-*` are left out of every release
// (tools/release/pack.mts, NOT_SHIPPED and the dist clean-up; guarded by tests/unit/release.test.ts).
//
// The model training twin's members (docs/plans/archive/model-training-team.md Answered 32 and 53): wiring only. Each delivery
// goes to serveConsult (src/answers.ts) with the container's own file system for the table, the entry's files and its
// probes, and the call's answer route; no model call.

import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname } from 'node:path';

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
import { serveConsult } from './answers.js';

/** The SDK's bound on one request: the other scripted images' figure. */
const REQUEST_TIMEOUT_MS = 10_000;
/** How long the channel's stream may be silent: the other scripted images' figure. */
const STREAM_IDLE_TIMEOUT_MS = 45_000;

const handler: DeliveryHandler = async (delivery, context) => {
  const { message } = delivery;
  await serveConsult(
    { question: message.call?.role === 'question', text: message.text },
    { handle: context.handle, channel: context.channel },
    {
      readText: (path) => readFile(path, 'utf8'),
      writeText: async (path, text) => {
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, text, 'utf8');
      },
      answer: async (text) => (await context.answerCall({ delivery: delivery.deliveryId, text })).ok,
      post: async (text) => {
        await context.post({ conversation: message.conversation, kind: 'output', text });
      },
      log: (event, fields) => {
        context.log.info(event, { conversation: message.conversation, delivery: delivery.deliveryId, ...fields });
      },
    },
  );
};

const environment = readAgentEnvironment(process.env);
const telemetry = AgentTelemetry.forHarness(environment, (line) => process.stdout.write(`${line}\n`));
const log = new JsonLinesAgentLog({ write: (line) => process.stdout.write(line), clock: () => new Date() });
const client = new HarnessClient({
  environment,
  // The shared bound; this image makes no model call (Answered 32).
  chatTimeoutMs: AGENT_CHAT_TIMEOUT_MS,
  requestTimeoutMs: REQUEST_TIMEOUT_MS,
  filesRequestTimeoutMs: REPLY_WITH_FILES_TIMEOUT_MS,
  streamIdleTimeoutMs: STREAM_IDLE_TIMEOUT_MS,
  fetch: createHarnessFetch(harnessHttpAgent(), log),
  telemetry,
});
await exitOnFailure(
  async () => {
    await serveAgent({
      client,
      telemetry,
      name: 'suite-model-training-members',
      handler,
      process: nodeAgentProcess(process),
      imageTools: { manifest: await readImageManifest(new URL('../image.json', import.meta.url)), handlers: {} },
      workspace: '/workspace',
      channelSpace: '/channel',
      log,
      drainMs: AGENT_DRAIN_MS,
    });
  },
  nodeAgentProcess(process),
  (error) => {
    console.error('failed', error);
  },
);
