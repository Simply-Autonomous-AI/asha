// TEST-ONLY IMAGE — never shipped: `images/suite-*` and `dist/images/suite-*` are left out of every release
// (tools/release/pack.mts, NOT_SHIPPED and the dist clean-up; guarded by tests/unit/release.test.ts).
//
// The jobs suite's scripted member, runner (docs/plans/archive/resource-scheduler.md A21): no model call. Each message is one
// turn of runner.ts, through the real agent SDK's `context.jobs` (R32), `context.resume` (film-crew R29a),
// `context.continueWith` (R3a: its recipe names `selfDelivery: true`), its granted module tools `suite_jobs__where` and `suite_jobs__rung` and its file tools for the channel's ledger and the
// collected file, in the real container: /channel is the harness's volume.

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
import { fileTools } from './files.js';
import { runnerTurn } from './runner.js';

/** The SDK's bound on a request that is not a wait, a start or a collect (R32: `requestTimeoutMs`). */
const REQUEST_TIMEOUT_MS = 10_000;
/** How long the channel's stream may be silent: the other scripted images' figure. */
const STREAM_IDLE_TIMEOUT_MS = 45_000;

const handler: DeliveryHandler = async (delivery, context) => {
  const { conversation } = delivery.message;
  const run = (name: string, args: Readonly<Record<string, unknown>>) =>
    context.tools.run({ id: name, name, arguments: args }, new TurnBudget());
  const files = fileTools(run);
  await runnerTurn(
    {
      jobs: context.jobs,
      resume: (on) => context.resume(on),
      continueWith: async (text) => {
        await context.continueWith(text);
      },
      reply: async (text) => {
        await context.post({ conversation, kind: 'output', text });
      },
      ...files,
      // A granted module tool (step 6's `where` and `rung`), run as a model member's call would be.
      callTool: run,
    },
    delivery.message.text,
  );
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
      name: 'runner',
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
