// The Image Generation team's scripted director and artist (docs/plans/archive/text-to-image.md R7; image-generation R37,
// each delivery dispatched by the agent's recipe id): the build protocol is
// [`protocol.ts`](protocol.ts), imported here so the unit tests can drive it; this file is only the SDK wiring (the
// client, the log, the serve). Every judgment stays a model's — the writer's caption, the image model's picture, the
// critic's look and verdict — and the script holds only the sequence.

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
} from '../../../src/agent-sdk/index.js';
import { AGENT_CHAT_TIMEOUT_MS, AGENT_DRAIN_MS } from '../../../src/shared/protocol.js';
import { handler } from './protocol.js';

const environment = readAgentEnvironment(process.env);
const telemetry = AgentTelemetry.forHarness(environment, (line) => process.stdout.write(`${line}\n`));
const log = new JsonLinesAgentLog({ write: (line) => process.stdout.write(`${line}\n`), clock: () => new Date() });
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
      name: 'image-generation-director',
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
