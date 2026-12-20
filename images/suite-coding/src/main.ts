// Container entry point of the suite-coding image (docs/plans/archive/coding-agent.md R6, R9, R14, R21). Wiring only: the loop shim
// on 127.0.0.1:SHIM_PORT for the image's own agent loop, the check that /channel and /workspace are not writable by
// others, and serveAgent, whose handler runs each delivery's task (runFolderTask, the build notes' nine steps) through
// the repository routes and the model list, and whose whileBusy answers a delivery that comes during a task busy.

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
import { folderTaskBounds, folderTaskHarness, nodeFolderTaskDeps } from '../../../src/agent-sdk/folder-harness.js';
import { busyText, refuseWritableByOthers, runFolderTask } from '../../../src/agent-sdk/folder-task.js';
import { LoopShim, SHIM_PORT } from '../../../src/agent-sdk/loop-shim.js';
import { AGENT_CHAT_TIMEOUT_MS, AGENT_DRAIN_MS } from '../../../src/shared/protocol.js';
import { runOpencodeStandIn } from './opencode-stand-in.js';

// R18: opencode's program path, /opt/opencode/bin/opencode, is a script that runs this file with this flag first
// (the Dockerfile); then it is the stand-in, as uid 1001, and nothing of the agent below runs.
if (process.argv[2] === '--opencode-stand-in') process.exit(await runOpencodeStandIn(process.argv.slice(3)));

const NAME = 'suite-coding';
const environment = readAgentEnvironment(process.env);
const telemetry = AgentTelemetry.forHarness(environment, (line) => process.stdout.write(`${line}\n`));
const log = new JsonLinesAgentLog({ write: (line) => process.stdout.write(line), clock: () => new Date() });
const harnessFetch = createHarnessFetch(harnessHttpAgent(), log);
const client = new HarnessClient({
  environment,
  // The shared bound; a recipe's own chatTimeoutMs, carried by its welcome, takes its place (R4).
  chatTimeoutMs: AGENT_CHAT_TIMEOUT_MS,
  requestTimeoutMs: 10_000,
  filesRequestTimeoutMs: REPLY_WITH_FILES_TIMEOUT_MS,
  streamIdleTimeoutMs: 45_000,
  fetch: harnessFetch,
  telemetry,
});

console.log(`joining the channel as ${NAME}`);
const shim = new LoopShim({
  harnessUrl: environment.harnessUrl,
  agentToken: environment.agentToken,
  fetch: harnessFetch,
  log,
  port: SHIM_PORT,
});
const deps = nodeFolderTaskDeps({
  harness: folderTaskHarness({ environment, fetch: harnessFetch, requestTimeoutMs: 10_000 }),
  shim,
  log,
});
// R14: each delivery is one task, its bounds from the welcome.
const handler: DeliveryHandler = (delivery, context) =>
  runFolderTask(delivery, context, folderTaskBounds(context), deps);
const reportFailure = (error: unknown): void => {
  console.error('failed', error);
};
// R9: no other user may write these, checked before anything joins; then the shim for the image's own loop.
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
      name: NAME,
      handler,
      // R21: a delivery that comes while a task runs is answered at once, naming the task's delivery, and acked.
      whileBusy: async (delivery, inHand, context) => {
        await context.post({ conversation: delivery.message.conversation, kind: 'output', text: busyText(inHand) });
      },
      process: nodeAgentProcess(process),
      imageTools: { manifest: await readImageManifest(new URL('../image.json', import.meta.url)), handlers: {} },
      workspace: '/workspace',
      channelSpace: '/channel',
      log,
      drainMs: AGENT_DRAIN_MS,
      onJoined: ({ handle, channel }) => {
        console.log(`joined channel "${channel}" as ${handle}`);
      },
    });
    await shim.close();
    console.log('the harness closed the channel; exiting');
  },
  nodeAgentProcess(process),
  reportFailure,
);
