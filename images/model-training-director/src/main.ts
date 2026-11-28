// The model training team's scripted director (docs/plans/model-training-team.md R4, R12, R25): this file is only the
// SDK wiring (the client, the log, the serve). Each delivery is read by `wiring.ts` — a hand-off, a gather, or a user's
// message — and reaches the turns (`turns.ts`), built for it over its ports and the run's facts (`facts.ts`, read from
// the recipe's `run-facts.md` with its `chatTimeoutMs`; Answered 55 and 79).

import { readFile } from 'node:fs/promises';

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
import { parseRunFacts, RUN_FACTS_PATH } from './facts.js';
import { Turns } from './turns.js';
import { arrivalOf, Director, runModelRoutes, turnPorts } from './wiring.js';

/**
 * R33's POST answers once the run model's server is ready: the daemon's own ready bound is 120,000 ms unless the base's
 * entry names a longer one (src/daemon/compose.ts, model-server readyTimeoutMs), so 900,000 ms holds either with room.
 */
const RUN_MODEL_POST_TIMEOUT_MS = 900_000;
/** R33's DELETE answers once the server's stop is seen: its 10,000 ms grace and 5,000 ms kill, four times over. */
const RUN_MODEL_DELETE_TIMEOUT_MS = 60_000;

const environment = readAgentEnvironment(process.env);
const telemetry = AgentTelemetry.forHarness(environment, (line) => process.stdout.write(`${line}\n`));
const harnessFetch = createHarnessFetch(harnessHttpAgent());
const client = new HarnessClient({
  environment,
  chatTimeoutMs: AGENT_CHAT_TIMEOUT_MS,
  requestTimeoutMs: 10_000,
  // An output with files waits on the daemon's copies: 30 s, not 10 (docs/plans/archive/agent-files.md R12).
  filesRequestTimeoutMs: REPLY_WITH_FILES_TIMEOUT_MS,
  streamIdleTimeoutMs: 45_000,
  // node:http, not Node's fetch, whose own 300 s header and body bounds would cut a long module call (http-fetch.ts).
  fetch: harnessFetch,
  telemetry,
});
const runModels = runModelRoutes({
  harnessUrl: environment.harnessUrl,
  agentToken: environment.agentToken,
  fetch: harnessFetch,
  postTimeoutMs: RUN_MODEL_POST_TIMEOUT_MS,
  deleteTimeoutMs: RUN_MODEL_DELETE_TIMEOUT_MS,
});
const director = new Director();

const handler: DeliveryHandler = async (delivery, context) => {
  const facts = parseRunFacts(await readFile(RUN_FACTS_PATH, 'utf8'), context.chatTimeoutMs);
  const ports = turnPorts({
    delivery,
    context,
    paths: { channel: '/channel', spaces: '/spaces' },
    runModels,
    datasets: client.datasets,
    clock: () => Date.now(),
  });
  await director.deliver(arrivalOf(delivery, context.handle), new Turns(ports, facts), ports);
};

await exitOnFailure(
  async () => {
    await serveAgent({
      client,
      telemetry,
      name: 'model-training-director',
      handler,
      process: nodeAgentProcess(process),
      imageTools: { manifest: await readImageManifest(new URL('../image.json', import.meta.url)), handlers: {} },
      workspace: '/workspace',
      // The channel's file space, mounted by the harness in every agent container (docs/plans/archive/agent-files.md R4, R10).
      channelSpace: '/channel',
      log: new JsonLinesAgentLog({ write: (line) => process.stdout.write(`${line}\n`), clock: () => new Date() }),
      drainMs: AGENT_DRAIN_MS,
    });
  },
  nodeAgentProcess(process),
  // Captured in the agent's log, then exit 1 at once (exitOnFailure); serveAgent has flushed the spans.
  (error) => {
    console.error('failed', error);
  },
);
