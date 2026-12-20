---
title: Extending asha
description: How to extend asha — add a recipe, an agent image built on the agent SDK, a pinned model, a module, or an adapter behind an existing contract such as ContainerRuntime or ModelServer, with the steps, the files to touch and the tests to add.
---

# Extending asha

Five ways to extend the harness, smallest first: a recipe, an agent image, a model, a module, and an adapter behind an existing contract.

<div class="facts"><span>verified 2026-09-27</span><span>gate: <code>npm run check</code></span><span>specifications: <a href="recipes.md">Recipes and configuration</a> · <a href="models.md">Models</a></span></div>

> [!SUMMARY]
> - A new agent from existing parts is one JSON file, a recipe; new behaviour is an image; a new model is a catalogue entry; a tool or hosted model from outside is a module; a new platform is an adapter.
> - Every change carries tests, docs in the same commit, one review, and a green `npm run check`.
> - An image uses only the agent SDK (with the OpenTelemetry packages it sends spans with) and Node's standard library; `default-image` is the reference.
> - An adapter is wired only in `productionDependencies`; if a consumer must change, the contract leaks.

## What every change carries {#every-change}

![Each row is one kind of extension, smallest first; every row ends at the same gate.](extending-flow.svg)

- **Tests** for every change to logic; a new guard is proven to fail (PRINCIPLES §3).
- **Docs in the same commit** (PRINCIPLES §15, AGENTS.md §4), new pages listed in [`docs/index.html`](../index.md); **the short code review** in `sdlc/`, its long loop deferred to the system owner (AGENTS.md §5).
- **A green gate:** `npm run check` (lint → format check → typecheck → secret scan → unit → integration → build → demo selection → agents → the film crew team → eval → routing).

> [!WARNING] Simplicity first (PRINCIPLES §7)
> A second model backend or container runtime is a new moving part: justify it in writing first (AGENTS.md §2). A paid API needs a written estimate and the owner's approval.

## Add a recipe {#recipe}

1. Write `recipes/<name>.json` with every required field ([spec](recipes.md#recipe)); `id` equals `<name>` and matches `/^[a-z0-9][a-z0-9._-]*$/`.
2. Write the `description` for other agents: `list_agents` shows it when they choose whom to delegate to ([`delegate-by-role`](models.md#choice)).
3. Write its `prompt`: the agent's role, which goes into its instructions as `Your role: <prompt>` on every turn. The image carries none: the same image with another prompt is another agent.
4. Optionally, name Markdown `documents` in the recipe's folder — a numbered workflow, guidance — each `{"path", "fullText"}` ([documents](recipes.md#documents)). A full-text document is in the system prompt on every turn (all of them together at most 8 KiB); the rest the agent reads with its file tools. A recipe with documents selects the four file tools.
5. If a test asserts its output exactly, set `"chat": { "temperature": 0 }` (AGENTS.md §3).
6. Select its tools in `tools`: any of the six common tools that attach nothing, `look_at` to show its model `/channel` images (a model with a projector), `listen_to` to let it hear up to four `/channel` WAV files of at most 60 s each (a model whose entry names `serve.audio`, `docs/plans/archive/film-crew.md` R35), its image's own, `reply_with_files` for an agent that returns files to the user and `ask_user` for one that asks the user and waits for the answer ([agent tools](channel.md#tools), [returning files](channel.md#files), [asking the user](channel.md#asking)); `[]` for none. At most 11 with any granted module tools; a name no source declares, or an image tool of class `command` or `network`, fails the launch before anything starts.
7. Try it: `./asha recipe=<name> message="…"`.

> [!TIP] No restart needed
> The daemon reads recipes at every launch; an agent already online keeps its old recipe until stopped ([loading](recipes.md#loading)).

| Touch | Test |
|---|---|
| `recipes/<name>.json` | A `Definitions` case in [`tests/unit/definitions.test.ts`](../../tests/unit/definitions.test.ts) asserting every field, like "loads the checked-in memory recipe, whose embedding model is the pinned Qwen3-Embedding-0.6B"; an agent-suite scenario in `tests/agents/`. |

## Add a team {#team}

A team is several agents launched together on one channel, each under its own name — the unit of a multi-agent demo ([team spec](recipes.md#team)).

1. Create `teams/<team>/` and, in it, one recipe per kind of member (as [above](#recipe); two members may share a recipe) and every document those recipes name. Nothing a member needs may live outside the folder: a document that links out fails the launch.
2. Write `teams/<team>/team.json`: `{"id": "<team>", "description": "…", "members": [{"name": "lead", "recipe": "lead.json"}, …]}` — 1 to 20 members, in launch order. Each `name` is the member's handle base, so `lead` is `lead-1` on a fresh channel and other members address it by that; it matches `/^[a-z][a-z0-9-]{0,31}$/`, is not `user` or `asha`, and does not end in `-<digits>`. A team whose work outgrows a channel's fixed bounds — 32 posts a conversation, 256,000,000 bytes and 1,000 entries of files, 1,000 returned files, 25,000,000 bytes a file — declares an `allowance` here, by unit of work, and a scripted member sizes the channel from it as the work goes ([teams](recipes.md#team); [an allowance](channel.md#allowance)). A team whose work must go on after a daemon restart persists `"files"` and names its entry member in `resume`: that member says when it is working (`context.resume(true)`) and when it is done, and a relaunch that restores the files sends it the team's `resume.text` ([a resume record](channel.md#resume)).
3. Try it: `./asha --launch team=<team>` prints every member's handle; `./asha to=lead-1 message="…"` then talks to one of them.

| Touch | Test |
|---|---|
| `teams/<team>/` | Every committed team loads (`tests/unit/teams.test.ts`, "every committed team folder …"); an agent-suite scenario that launches it with `--launch team=<team>`, like [`tests/agents/teams.test.ts`](../../tests/agents/teams.test.ts). |

## Add an agent image {#image}

An image is a Dockerfile, a tool manifest `image.json` and TypeScript under `images/<name>/`, importing only the agent SDK ([`src/agent-sdk`](../../src/agent-sdk/index.ts), [described here](channel.md#sdk)) and the shared contracts ([`src/shared`](../../src/shared/protocol.ts)), and the compiled code of any image its `image.json` `includes` ([the manifest](recipes.md#image)). `readAgentEnvironment(process.env)` finds the harness; `AgentTelemetry.forHarness` sends the agent's spans to it; `HarnessClient` returns model failures as `{ok: false, reason}`; `serveAgent` checks `/workspace`, the channel's file space `/channel` (each a writable directory, else the agent fails before it joins: `WorkspaceUnavailable`, `ChannelSpaceUnavailable`) and the image's tools, joins as `name` (numbered `name-1`, …), builds the tools its recipe selects (`context.tools`), calls `handler(delivery, context)` per delivery inside its span, and flushes the spans before each ack ([spans](channel.md#spans)). The handler passes `context.tools` to `decide`, which runs the tool rounds ([agent tools](channel.md#tools)).

> [!NOTE] No npm in an image
> Besides the compiled code and `image.json`, only the runtime files of the harness's own pinned `dependencies` are staged into the build context, copied from the build's clean install of the lockfile, `dist/agent-packages/` (never the checkout's `node_modules/`); no `npm install` runs at a launch and the image build has no network ([image spec](recipes.md#image)). A new npm package for an image is a new dependency: it needs the owner's approval and passes the [dependency guard](index.md#otel-licences).

<p class="pre-label">images/default-image/src/main.ts — wiring only</p>

```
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
import { NAME, handleHelloWorld } from './agent.js';
import { HOLD, holdHandler } from './hold.js';

const environment = readAgentEnvironment(process.env);
// Spans to the harness; an export failure is one JSON line on stdout, in the agent's log.
const telemetry = AgentTelemetry.forHarness(environment, (line) => process.stdout.write(`${line}\n`));
// One log for the SDK — its fetch's timeouts among it — and the image's own tool, which announces itself in it
// (hold.started).
const log = new JsonLinesAgentLog({ write: (line) => process.stdout.write(line), clock: () => new Date() });
const client = new HarnessClient({
  environment,
  // The shared bound, 2,220 s: three times the 27B's normal write at the slowest rates observed on the studio (the
  // owner, 2026-11-18, film-crew decision 86: "Just add 2x-3x buffer on top of whatever is observed, for agent
  // timeouts."). It was 60 s from 2026-11-17 (record chat-margin-default-image) and 180 s for the geometry modeler
  // before that; the margin check holds every call to 75 % of it.
  chatTimeoutMs: AGENT_CHAT_TIMEOUT_MS,
  requestTimeoutMs: 10_000,
  // An output with files waits on the daemon's copies: 30 s, not 10 (docs/plans/archive/agent-files.md R12).
  filesRequestTimeoutMs: REPLY_WITH_FILES_TIMEOUT_MS,
  streamIdleTimeoutMs: 45_000,
  // node:http, not Node's fetch, whose own 300 s header and body bounds would cut a long module call (http-fetch.ts).
  fetch: createHarnessFetch(harnessHttpAgent(), log),
  telemetry,
});

console.log(`joining the channel as ${NAME}`);
await exitOnFailure(
  async () => {
    await serveAgent({
      client,
      telemetry,
      name: NAME,
      handler: handleHelloWorld,
      process: nodeAgentProcess(process),
      // image.json is staged beside the compiled code. Its one tool, hold, is offered only to a recipe that selects it
      // (docs/plans/archive/patterns-phase-2.md R7).
      imageTools: {
        manifest: await readImageManifest(new URL('../image.json', import.meta.url)),
        handlers: { [HOLD]: holdHandler(log) },
      },
      workspace: '/workspace',
      // The channel's file space, mounted by the harness in every agent container (docs/plans/archive/agent-files.md R4, R10).
      channelSpace: '/channel',
      log,
      // On SIGTERM, the bound on finishing started work; shorter than the harness's stop grace.
      drainMs: AGENT_DRAIN_MS,
      onJoined: ({ handle, channel }) => {
        console.log(`joined channel "${channel}" as ${handle}`);
      },
    });
    console.log('the harness closed the channel; exiting');
  },
  nodeAgentProcess(process),
  // Captured in the agent's log, then exit 1 at once (exitOnFailure); serveAgent has flushed the spans.
  (error) => {
    console.error('failed', error);
  },
);
```

*Corrected 2026-11-03 by the code review of text-to-image step 4 (R2-DOCS-008): this copy had drifted from the file, showing Node's own fetch, which cuts a module call at 300 s, and the 60 s bound; an image passes `harnessFetch` (since the code review of `74477a00`, R1-DESIGN-002, the fetch `createHarnessFetch(harnessHttpAgent())` makes), and `tests/unit/docs.test.ts` now holds every block labelled "wiring only" to its file. Since 2026-12-18 the fetch is given the agent's log too, `createHarnessFetch(harnessHttpAgent(), log)`, so a request its bound ends is logged `harness.request_timeout` ([logs](index.md#logs)).*

A main runs `serveAgent` through `exitOnFailure` ([`src/agent-sdk/index.ts`](../../src/agent-sdk/index.ts)): a failure is reported, then the process exits 1 at once. Setting only `process.exitCode` left a failed agent running — its channel stream and timers keep Node's loop alive — connected and silent until the harness's delivery bound killed it (agent-persistence's agent suite, 2026-09-29). A unit test ([`tests/unit/agent-exit.test.ts`](../../tests/unit/agent-exit.test.ts)) checks that every image's main does this.

<p class="pre-label">images/default-image/src/agent.ts — the handler, with the persona its recipe gives it</p>

```
/** The base name this agent joins the channel under; the channel numbers it (hewo-1, hewo-2, …). */
export const NAME = 'hewo';

/**
 * Bound on generated tokens per model call. 1,024 since agent calls (docs/plans/archive/agent-calls.md R20): a nine-request
 * consult took 180–196 tokens and nine parallel send_message calls 271, against the former 256 (probe P2). A bound,
 * not a target: at temperature 0 it changes no output that completed within the old bound.
 */
export const MAX_TOKENS = 1_024;

/** Bound on list_agents rounds in one turn. */
export const MAX_ROUNDS = 3;

/** Bound on invalid replies or messages sent back to the model to fix, per message. */
export const MAX_CORRECTIONS = 2;

/**
 * The model request for one message, with the persona its recipe gives it: the prompt as its role and the tools it
 * selects. The routing eval runs exactly this, with the persona read from recipes/hello-world.json.
 */
export function helloWorldTurn(message: ConversationMessage, handle: string, others: readonly string[], persona: AgentPersona): ChatRequest {
  // hello-world recalls nothing: its per-agent block is the identity line and the message.
  return channelTurn({ handle, others, persona, message, maxTokens: MAX_TOKENS, memory: '' });
}

export const handleHelloWorld: DeliveryHandler = async (delivery, context) => {
  const { message } = delivery;
  const roster = await context.roster();
  const others = roster.map((a) => a.handle);
  const calls = await decide({
    model: context.model,
    request: helloWorldTurn(message, context.handle, others, { role: context.prompt, guidance: context.guidance, tools: context.tools.definitions }),
    message,
    roster,
    maxRounds: MAX_ROUNDS,
    maxCorrections: MAX_CORRECTIONS,
    tools: context.tools,
  });
  // The pass printed as the conversation says it, through the SDK's own text: a reason that is not a string is a
  // bare `pass`, never `pass: [object Object]` (lint-format R11).
  for (const call of calls.filter((c) => c.name === PASS)) console.log(passStatus(passReason(call)));
  await act(calls, others, delivery, context);
};
```

**Implementing a tool of the image's own.** Declare it in `images/<name>/image.json` — `{"tools": [{"name", "description", "parameters", "class": "files", "timeoutMs"}]}`, `parameters` in the JSON Schema subset `src/shared/tools.ts` checks (`type: "object"`, `properties` of `string`, `integer`, `number`, `boolean` or `array`, optional `required`, `minimum`, `maximum` (never below `minimum`), `enum`, and on an `array` `items`, `minItems` and `maxItems`), `timeoutMs` at most 60,000 ([the manifest](recipes.md#image)) — and pass one handler per declared tool in `serveAgent`'s `imageTools.handlers`: `(args, signal) => Promise<{ok: true, value} | {ok: false, reason}>`, where `reason` is one of [the closed set](channel.md#tools), `value` serializes to at most 8 KiB, and `signal` aborts at the bound. Arguments are checked before the handler runs; a throw fails the turn and is logged as `tool.crashed`. A declared tool with no handler, or a handler with no declaration, fails the agent's start. A tool that runs a command or sends a request is never an image tool: it is a [module](#module). A recipe then selects it by name in `tools`. `hello-world`'s one tool, `hold` ([`hold.ts`](../../images/default-image/src/hold.ts), [agent tools](channel.md#tools)), is the example: its handler is built in `main.ts` with the agent's log and passed as `handlers: { [HOLD]: holdHandler(log) }`.

**`/workspace`.** Every image creates `/workspace` owned by `node` (the Dockerfiles' `RUN … mkdir -p /workspace && chown node:node /workspace`), where the file tools act; `serveAgent` refuses to start without it (`WorkspaceUnavailable`).

The larger example, `images/memory`, adds [memory](memory.md#cycle) around `decide` and `act`.

### Steps {#image-steps}

1. Create `images/<name>/src/main.ts` (wiring) and `images/<name>/src/agent.ts` with your `NAME` (a base name matching `/^[a-z][a-z0-9-]{0,31}$/`, not `user`) and handler. The handler builds its persona from `context.prompt`, `context.guidance` and `context.tools.definitions`: the role is the recipe's, never the image's (`tests/unit/image-prompts.test.ts` fails on an image module exporting one). Keep the handler's work inside the recipe's `messageTimeoutMs`, or the harness stops the agent; work it starts and does not await (as the memory agent's write) goes to `context.background`, so a stop waits for it ([stopping](channel.md#stop)); pass `drainMs: AGENT_DRAIN_MS` to `serveAgent`; a recipe that selects tools needs a bound at which 11 model calls fit ([the tool loop](channel.md#tools)).
2. Create `images/<name>/image.json`: `{"tools": []}`, or the tools the image implements (above).
3. Copy [`images/default-image/Dockerfile`](../../images/default-image/Dockerfile), changing only the `ENTRYPOINT` path to `/app/images/<name>/src/main.js`; keep the base image pinned by digest, and keep the `/workspace` line.
4. Add a recipe whose `image` is `<name>` and whose `tools` selects what it needs ([above](#recipe)).
5. `npm run build`: `tsconfig.build.json` already includes `images/*/src/**/*.ts`. The daemon builds the image on first use as `asha-image-<name>:<digest hex>`, and builds a new tag when the staged files' digest (`asha.source`) changes.
6. `./asha recipe=<recipe> message="…"`; the container's output is in `<home>/logs/agents/<container>.log`.

| Touch | Test |
|---|---|
| `images/<name>/Dockerfile`, `src/main.ts`, `src/agent.ts` | Handler unit tests with a fake `ModelClient` and a recording `post`, asserting the exact posts and model requests (`serveAgent with the hello-world handler` in [`tests/unit/agent-sdk.test.ts`](../../tests/unit/agent-sdk.test.ts); [`tests/unit/memory/agent.test.ts`](../../tests/unit/memory/agent.test.ts)). |
| `recipes/<recipe>.json`, a docs page | The `Definitions` case above; `tests/agents/<name>.test.ts` with `agentSuite` from [`tests/agents/support.ts`](../../tests/agents/support.ts), through `./asha`, rendered by `npm run report` into the [agent test report](../testing/agent-tests.md). |

**An image that runs its own agent loop** (`docs/plans/archive/coding-agent.md` R6, R7): it declares the tools that loop offers its model in `image.json`'s `loopTools`, and its SDK process serves the loop a model API, the loop shim ([`src/agent-sdk/loop-shim.ts`](../../src/agent-sdk/loop-shim.ts)), on `127.0.0.1:41800` in the container: `POST /v1/chat/completions`, forwarded unchanged to the harness's chat route with the run's token, within the task's call limit and bounded by silence alone: no byte within the welcome's `firstChunkBoundMs` before the answer's head, or within its `idleBoundMs` after any byte, each plus `LOOP_SILENCE_MARGIN_MS` (5,000 ms), the same two figures opencode's own `headerTimeout` and `chunkTimeout` are given; a call that keeps sending is never cut. Anything that runs in that container can make the agent's model calls through the shim, within those limits; that is accepted. No model server's address is in the container.

## Add a model {#model}

The procedure, with the API calls and the routing-eval run, is [Models — adding a model](models.md#adding). It enforces AGENTS.md §3:

| Rule | Detail |
|---|---|
| **Pinned by Hugging Face commit sha and a sha256 per file** | A name or a branch (`main`) is never a pin. |
| **Licence verified for the exact repo and revision** | Not the family's (PRINCIPLES §12): its id, URL at that revision, and date read. |
| **No licence file?** | The card's `README.md` at that revision is pinned in `files` and `license.source` (the owner, 2026-09-26). |
| **Commercially permissive licences, or one the owner lists** | The owner's requirement; the list is today the DINOv3 License and, since 2026-11-05, the Llama 3.1 Community License. Each user agrees to every model's licence before use (at their first launch that uses it, `docs/plans/archive/licence-agreement.md`). |
| **GGUF or safetensors only** | The schema rejects `.bin`, `.pt`, `.pth`, `.pkl`, `.ckpt`. |

The entry's fields: [catalogue spec](recipes.md#catalogue). The first `npm run check` using it downloads and verifies it.

| Touch | Test |
|---|---|
| `catalogue/<id>.json`, [`docs/architecture/models.html`](models.md#pinned) | A `Definitions` case loading it through `chatModel` or `embeddingModel`. |
| the recipe that uses it | The agent suite with that recipe: the real download, digest check and `llama-server` launch. If the eval asserts exact output, update the expectation, never loosen it. |

## Write a module {#module}

A module adds a tool an agent calls, or a hosted model a recipe names, without touching `src/` and without a build: a directory with a manifest, installed with `asha --install-module`. What the harness does with it — the sandbox, the egress proxy, approvals, the meter — is on [Modules](modules.md). This walkthrough builds from the reference [`tavily`](modules-tavily.md) module; [`bedrock`](modules-bedrock.md) is the model provider's version of the same steps.

1. **Write the code** as one plain ES module, `index.mjs`, with no dependency — `fetch` is enough, and the module base sends it through the egress proxy. A tool module exports `call(tool, args, context)`; a provider exports `chat(args, context)` and optionally `embed` and `lifecycle`. Take the key from `context.secrets.<NAME>`, bound every request (`AbortSignal.timeout`, inside the tool's `timeoutMs`), and answer `{ok: true, result, usage?}` or `{ok: false, reason, detail}` with a reason from the closed set — never throw for a vendor's failure. [`modules/tavily/index.mjs`](../../modules/tavily/index.mjs) shows the shape in its `send` and `search`, about 70 lines; the rest of the file is `extract`'s address check and its sharing of the result's room.

```js
export async function call(tool, args, context) {
  if (tool !== 'search') return { ok: false, reason: 'unknown_tool', detail: `no tool ${tool}` };
  const response = await fetch('https://api.example.com/search', {
    method: 'POST',
    headers: { 'content-type': 'application/json', authorization: `Bearer ${context.secrets.EXAMPLE_KEY}` },
    body: JSON.stringify({ query: args.query }),
    signal: AbortSignal.timeout(25_000),
  }).catch((error) => error);
  if (response instanceof Error) return { ok: false, reason: 'module_unavailable', detail: response.message };
  if (!response.ok) return { ok: false, reason: 'module_unavailable', detail: `HTTP ${response.status}` };
  return { ok: true, result: await response.json(), usage: { units: 1 } };
}
```

2. **Write `module.json`**, the closed manifest ([fields](modules.md#manifest)): `id` (lower case, digits, `_`), `kind`, `version`, `entry`, the sha256 of each file (`shasum -a 256 index.mjs package-lock.json`), the licence with its URL and the date you read it, every host, every secret, each tool with a description the model reads, its classes and its `timeoutMs`, and the cost model. A tool that returns text from outside is `untrusted-input`; every tool of a module with a host is `egress`; one that changes something outside the machine is `consequential`, and is never called without the user's approval. A paid service needs a written estimate on the module's page and the owner's approval in `cost.approved` before any live call (PRINCIPLES §7). Add a `package-lock.json` listing no package.

3. **Test it against a fake, never the vendor.** The [contract suite](../../tests/helpers/module-contract.ts) (`runContract`) runs your entry through the real module runtime with `fetch` replaced by a fake built from the vendor's documented answer, and checks the framing (a delta only from a provider's `chat`), the reason set the host accepts from your kind, the hosts and that each secret goes only into the `Authorization` header to a listed host, whatever shape your request takes. Assert the exact request and result of every path, as [`tests/unit/tavily-module-calls.test.ts`](../../tests/unit/tavily-module-calls.test.ts) and [`tests/unit/reference-module-calls.test.ts`](../../tests/unit/reference-module-calls.test.ts) do, and prove each guard fails ([`reference-modules.test.ts`](../../tests/unit/reference-modules.test.ts) recomputes the sha256 values).

4. **Install it and grant it.**

```
asha --stop
asha --install-module path=modules/<id>
printf '%s' "$KEY" | asha --set-secret module=<id> name=<NAME>
asha --enable-module id=<id> conversation=0.10 day=1 month=10    # a metered module only
```

These are the commands the CLI's own tests run against a temporary home ([`tests/unit/cli-modules.test.ts`](../../tests/unit/cli-modules.test.ts)); installing a tool module also builds its image in colima. Then in a recipe, `"modules": ["<id>/<tool>"]` with a `messageTimeoutMs` of at least the tool's `timeoutMs` + 125,000 ([recipe spec](recipes.md#recipe)).

5. **Write its page** in `docs/architecture/`: what it does, its manifest, what leaves the machine, its estimate and the approval line `**Approved:** by <who>, <date>, cap $<cap> a month` (the docs guard compares it with the manifest), its vendor-side limit, and a threat model — its secrets, its egress, injection through its output, its consequential actions and what an agent could do with it. Its review covers the same.

| Touch | Test |
|---|---|
| `modules/<id>/index.mjs`, `module.json`, `package-lock.json` | The contract suite and exact unit tests against a fake; `reference-modules.test.ts`' manifest and sha256 checks |
| `docs/architecture/modules-<id>.md` | The docs guard: the approval line, and a provider's price read within 90 days |
| a live check, once approved | `ASHA_LIVE_MODULE=<id> npm run live:modules`, outside the gate, recording what the vendor did ([Deployments](../deployments/index.md#live-modules)) |

A command plugin is the same steps with a Dockerfile in place of the JavaScript and the program's release archive pinned by sha256 and supplied by the user at install; [`aws_cli`](modules-aws-cli.md) is the reference.

## Add an adapter behind an existing contract {#adapter}

Implementations are chosen only in `productionDependencies` in [`src/daemon/compose.ts`](../../src/daemon/compose.ts), the composition root (PRINCIPLES §10); tests call `startDaemon` with fakes.

| Contract | Methods | Today | Fake |
|---|---|---|---|
| `ContainerRuntime` — [`container-runtime/index.ts`](../../src/daemon/container-runtime/index.ts) | `hostAddress`; `ensureReady()` → `'ready' \| 'started' \| 'installed'`; `ensureImage(spec)` → `{tag, status: 'current' \| 'built'}` (one tag per source digest, `imageTag`; build only a missing tag, never replace one); `start(spec)` → `{exited}` (env passed by name); `stop(name, mode)` (`drain`: SIGTERM, SIGKILL after `AGENT_STOP_GRACE_MS`; `kill`: at once) | `ColimaRuntime` (colima + docker CLI, Homebrew install) | `FakeRuntime` |
| `ModelServer` — [`model-server/index.ts`](../../src/daemon/model-server/index.ts) | `ensureServing(entry, cached)` → `ModelEndpoint {baseUrl, model}`, an OpenAI-compatible server on loopback answering to the catalogue id; `stopAll()` | `LlamaCppServer` (`llama-server`, Metal) | `FakeModelServer` |
| `ModelStore` — [`model-store/index.ts`](../../src/daemon/model-store/index.ts) | `ensure(entry)` → `CachedModel {dir, weightsPath, status}`, every file verified | `HuggingFaceModelStore` | `FakeStore` |

Fakes are in [`tests/helpers/daemon-fakes.ts`](../../tests/helpers/daemon-fakes.ts); the process-level fakes (`FakeRunner`, `FakeLauncher`, `FakeFetch`, `RecordingLogger`) in [`tests/helpers/fakes.ts`](../../tests/helpers/fakes.ts).

<p class="pre-label">src/daemon/compose.ts — productionDependencies, an excerpt (… marks what is left out; the file is the source)</p>

```
export function productionDependencies(paths: HarnessPaths, logger: Logger): DaemonDependencies {
  const runner = new ExecCommandRunner();
  const launcher = new SpawnProcessLauncher();
  …
  return {
    runtime: new ColimaRuntime({ runner, launcher, …, logger, profile: 'default', … }),
    modelServer: new LlamaCppServer({ runner, launcher, logger, …, readyTimeoutMs: 120_000, … }),
    store: new HuggingFaceModelStore({ modelsDir: paths.modelsDir, baseUrl: 'https://huggingface.co', …, stallTimeoutMs: 60_000, … }),
    fetch: globalThis.fetch,
    …
  };
}
```

Besides the three contracts above, `DaemonDependencies` holds the rest of what the daemon touches outside itself — the state filesystem, the git-tree check, the VM's resources and the machine's memory, the command runner the boot's pack runtime uses and the host servers' launcher — each a field a test fills with a double ([`tests/helpers/daemon-fakes.ts`](../../tests/helpers/daemon-fakes.ts): `REAL_STATE`, `FAKE_VM`, `FAKE_PROCESSES`). *(Until 2026-11-03 this listing was given whole and had drifted from the code: the code review's R5-DOCS-001.)*

### Steps {#adapter-steps}

1. **Justify it in writing** (PRINCIPLES §7, AGENTS.md §2): the closest thing that exists, why it cannot be extended, and what the adapter costs.
2. **Implement the contract** in its module folder: a `readonly` props interface, every call bounded, every failure a typed error with its cause (PRINCIPLES §10, §11); export it from `index.ts`.
3. **Wire it** in `productionDependencies`.
4. **Map any new error class** to a wire reason in `classify` ([`src/daemon/agents/index.ts`](../../src/daemon/agents/index.ts)); an unmapped error becomes `internal`.

> [!WARNING] If a consumer must change, the contract is leaking
> No consumer — `AgentSupervisor`, the gateway, the server — should change when an adapter is added.

| Touch | Test |
|---|---|
| the adapter | Unit tests with `FakeRunner` / `FakeLauncher` / `FakeFetch` asserting exact commands, arguments, env, failures and bounds, like [`tests/unit/model-server.test.ts`](../../tests/unit/model-server.test.ts) and [`tests/unit/container-runtime.test.ts`](../../tests/unit/container-runtime.test.ts). |
| `src/daemon/compose.ts`, [Architecture](index.md), this page | The agent suite and eval, on the adapter's platform (PRINCIPLES §14). |

A second container runtime and a CUDA build of llama.cpp for a PC are <span class="badge planned">planned: pc-cuda</span>; the pc-cuda plan (`docs/plans/archive/pc-cuda.md`) has the design.
