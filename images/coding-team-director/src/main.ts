// The coding team's scripted director (docs/plans/archive/coding-team.md R13–R17; the lead's call, Answered 38): the SDK
// wiring. The task is the run's one delivery, held from the copy-in to the copy-out (protocol.ts's runDirector, through
// ports.ts); a gather of one of its consults arrives beside it and settles that consult (whileBusy); any other delivery,
// while the run goes on or after it, is answered SECOND_TASK, since a launch runs one task (task.ts).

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
import { folderTaskHarness, nodeTaskSpawn, workspaceInstall } from '../../../src/agent-sdk/folder-harness.js';
import { processesOf, TASK_UID } from '../../../src/agent-sdk/folder-task.js';
import { AGENT_CHAT_TIMEOUT_MS, AGENT_DRAIN_MS } from '../../../src/shared/protocol.js';
import type { Member } from './answers.js';
import { DIRECTOR_RECORDS, type CommandDeps } from './commands.js';
import { Consults } from './consults.js';
import { DIRECTOR_PATHS } from './git.js';
import { directorPorts, nodeRun } from './ports.js';
import { runDirector } from './protocol.js';
import { oneTask } from './task.js';

/** The members the director consults, each by its recipe id, which the roster names (R12). */
const MEMBERS: readonly Member[] = ['analyst', 'tester', 'coder', 'code-reviewer', 'test-reviewer', 'skeptic'];

const environment = readAgentEnvironment(process.env);
const telemetry = AgentTelemetry.forHarness(environment, (line) => process.stdout.write(`${line}\n`));
const log = new JsonLinesAgentLog({ write: (line) => process.stdout.write(`${line}\n`), clock: () => new Date() });
const harnessFetch = createHarnessFetch(harnessHttpAgent(), log);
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
const harness = folderTaskHarness({ environment, fetch: harnessFetch, requestTimeoutMs: 10_000 });
const install = workspaceInstall({ environment, fetch: harnessFetch, requestTimeoutMs: 10_000 });
const deps: CommandDeps = {
  spawn: nodeTaskSpawn,
  processesLeft: () => processesOf(TASK_UID),
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  now: () => Date.now(),
  timer: (ms, fire) => {
    const timer = setTimeout(fire, ms);
    return () => {
      clearTimeout(timer);
    };
  },
  log,
  run: nodeRun,
  director: DIRECTOR_PATHS,
  records: DIRECTOR_RECORDS,
};

/** The run's consults once it has begun. */
let consults: Consults | undefined;

/** One task a launch: the first delivery runs the director; any other is answered SECOND_TASK (task.ts). */
const task = oneTask({
  run: async (delivery, context) => {
    const roster = await context.roster();
    const handles = new Map(
      roster.flatMap((a) => (MEMBERS.some((m) => m === a.recipe) ? [[a.recipe, a.handle] as const] : [])),
    );
    consults = new Consults({ consult: context.consult, delivery: delivery.deliveryId, handles });
    await runDirector(delivery.message.text, directorPorts({ delivery, context, harness, consults, install, deps }));
  },
  gathered: (delivery) => consults?.gathered(delivery) === true,
});

await exitOnFailure(
  async () => {
    await serveAgent({
      client,
      telemetry,
      name: 'coding-team-director',
      handler: task.handler,
      // A gather of the consult in flight settles it; anything else is a second task (Answered 38).
      whileBusy: task.whileBusy,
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
