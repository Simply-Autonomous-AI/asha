// TEST-ONLY IMAGE — never shipped: `images/suite-*` and `dist/images/suite-*` are left out of every release
// (tools/release/pack.mts, NOT_SHIPPED and the dist clean-up; guarded by tests/unit/release.test.ts).
//
// A COPY of images/suite-app-counter/src/main.ts, with Notes' names: a fix to one does not reach the other, and sharing would
// need a file in src/agent-sdk/, which R59 forbids for this step.
//
// Notes, the second application the framework is proven with (docs/plans/chat.md, step 12): one scripted member, no model call.
// Its replies to a message come from its own code (src/notes.ts counts what it is told, so a test reads an exact
// answer) and its REST routes are src/api.ts's, served through the SDK's `serveApi`, which this passes to `serveAgent` as
// R24 says. Its persisted folder is `/workspace` in a container; a test that runs this file as a process of its own names
// another with SUITE_APP_WORKSPACE (src/notes.ts).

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
import { api } from './api.js';
import { notes, workspaceFolder } from './notes.js';

/** The SDK's bound on a request that is not a wait, a start or a collect (R32: `requestTimeoutMs`). */
const REQUEST_TIMEOUT_MS = 10_000;
/** How long the channel's stream may be silent: the other scripted images' figure. */
const STREAM_IDLE_TIMEOUT_MS = 45_000;

const handler: DeliveryHandler = async (delivery, context) => {
  const { conversation, text, user } = delivery.message;
  await context.post({ conversation, kind: 'output', text: await notes().heard(user, text) });
};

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
      name: 'notes',
      handler,
      process: nodeAgentProcess(process),
      imageTools: { manifest: await readImageManifest(new URL('../image.json', import.meta.url)), handlers: {} },
      workspace: workspaceFolder(process.env),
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
