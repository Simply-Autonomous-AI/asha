// Container entry point of the coding team's member image (docs/plans/archive/coding-team.md R12, R34). Wiring only: the loop
// shim on 127.0.0.1:SHIM_PORT for opencode, the check that /channel and /workspace are not writable by others
// (coding-agent R9), and serveAgent, whose handler answers each consult with one opencode session (answerConsult in
// src/agent-sdk/member-task.ts: the member its handle names, its recipe document, memberTask's bounds from the welcome).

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
import { folderTaskHarness, nodeFolderTaskDeps } from '../../../src/agent-sdk/folder-harness.js';
import { refuseWritableByOthers } from '../../../src/agent-sdk/folder-task.js';
import { LoopShim, SHIM_PORT } from '../../../src/agent-sdk/loop-shim.js';
import { answerConsult } from '../../../src/agent-sdk/member-task.js';
import { AGENT_CHAT_TIMEOUT_MS, AGENT_DRAIN_MS } from '../../../src/shared/protocol.js';

const environment = readAgentEnvironment(process.env);
const telemetry = AgentTelemetry.forHarness(environment, (line) => process.stdout.write(`${line}\n`));
const log = new JsonLinesAgentLog({ write: (line) => process.stdout.write(line), clock: () => new Date() });
const harnessFetch = createHarnessFetch(harnessHttpAgent(), log);
const client = new HarnessClient({
  environment,
  // The shared bound: the SDK's own client makes no model call here; opencode's calls go through the shim (R34).
  chatTimeoutMs: AGENT_CHAT_TIMEOUT_MS,
  requestTimeoutMs: 10_000,
  filesRequestTimeoutMs: REPLY_WITH_FILES_TIMEOUT_MS,
  streamIdleTimeoutMs: 45_000,
  fetch: harnessFetch,
  telemetry,
});

const shim = new LoopShim({
  harnessUrl: environment.harnessUrl,
  agentToken: environment.agentToken,
  fetch: harnessFetch,
  log,
  port: SHIM_PORT,
});
const deps = nodeFolderTaskDeps({
  // The model list alone: a member never copies in or out (R11).
  harness: folderTaskHarness({ environment, fetch: harnessFetch, requestTimeoutMs: 10_000 }),
  shim,
  log,
});
// R12, R34: each consult is one session, its bounds from the welcome's memberTask.
const handler: DeliveryHandler = (delivery, context) =>
  answerConsult(delivery, context, { ...deps, workspace: '/workspace' });
const reportFailure = (error: unknown): void => {
  console.error('failed', error);
};
await exitOnFailure(
  async () => {
    await refuseWritableByOthers(['/channel', '/workspace']);
    await shim.listen();
  },
  nodeAgentProcess(process),
  reportFailure,
);
await exitOnFailure(
  async () => {
    await serveAgent({
      client,
      telemetry,
      name: 'coding-team-member',
      handler,
      process: nodeAgentProcess(process),
      imageTools: { manifest: await readImageManifest(new URL('../image.json', import.meta.url)), handlers: {} },
      workspace: '/workspace',
      channelSpace: '/channel',
      log,
      drainMs: AGENT_DRAIN_MS,
    });
    await shim.close();
  },
  nodeAgentProcess(process),
  reportFailure,
);
