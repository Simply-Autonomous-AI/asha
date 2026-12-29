---
title: The application API
description: How an image serves a REST API to its application's page — what it writes, what the daemon checks, who may call, the limits, streams, saving, erasing, a prompt that starts the team, what a page gets from its host, and how Counter proves it.
---

# The application API

An application is a page; its team is a set of agents in containers. An application whose manifest names an `api` lets the page call a REST API that **one agent of the team serves**, described by an OpenAPI document that the agent writes itself. No container opens a port: the call travels down the stream the agent already holds open to the daemon. This page is the whole of it, for someone who is about to build another application on it and has read nothing else. Chat is the second application built on it, after the test-only Counter and Notes proved it ([Chat](#chat)).

<div class="facts"><span>verified 2026-12-16 against the source</span><span><span class="badge built">built</span> 2026-12-16, <code>docs/plans/chat.md</code> Part 1, steps 2 to 12</span><span>code: <a href="../../src/agent-sdk/api.ts"><code>src/agent-sdk/api.ts</code></a>, <a href="../../src/daemon/apps/api-route.ts"><code>src/daemon/apps/api-route.ts</code></a>, <a href="../../src/daemon/apps/api-calls.ts"><code>api-calls.ts</code></a>, <a href="../../src/daemon/apps/api-streams.ts"><code>api-streams.ts</code></a>, <a href="../../src/shared/api-document.ts"><code>src/shared/api-document.ts</code></a>, <a href="../../src/app-kit/contract.ts"><code>src/app-kit/contract.ts</code></a>, <a href="../../tools/apps/api-check.mts"><code>tools/apps/api-check.mts</code></a></span><span>tests: <a href="../../tests/integration/apps-api.test.ts"><code>apps-api.test.ts</code></a>, <a href="../../tests/integration/apps-api-browser.test.ts"><code>apps-api-browser.test.ts</code></a>, <a href="../../tests/unit/agent-sdk-api.test.ts"><code>agent-sdk-api.test.ts</code></a>, <a href="../../tests/unit/api-document.test.ts"><code>api-document.test.ts</code></a>, <a href="../../tests/unit/api-check.test.ts"><code>api-check.test.ts</code></a>, <a href="../../tests/unit/application-names-guard.test.ts"><code>application-names-guard.test.ts</code></a></span></div>

> [!SUMMARY]
> - To offer an API, an image exports `api = serveApi({ title, version, routes })` from `src/api.ts`, passes the same `api` to `serveAgent` in `src/main.ts`, and commits the document `npm run api:check -- --write` makes; what else an application is made of is in [the table of its files](#files).
> - The harness authenticates every request before any route runs. The handler is told who is calling (`request.user`) by the daemon alone; no query, body or page can state it.
> - Every limit has one number, in [the table](#limits): 32,768 bytes in, 65,536 out, 15,000 ms a call, 8 calls at once for a page and 32 for an application.
> - A handler that changes data calls `context.saveState()` before it answers; a page that repeats a call that changes something reads the state again first.
> - **Chat is the second application with an API**, and the first that ships: its image `images/chat` serves eight operations, its team pack is [`chat`](modules-chat.md) and its page [`app_chat`](modules-app-chat.md) ([Chat](#chat)).
> - Counter, a test-only application, is the pattern: copy it, change the routes, and the daemon, the SDK and the page contract need no change (the four hand-kept lists of [the last section](#second) do).

## The path of a call {#path}

```
page ── host.api.request('GET', '/counters') ──┐
                                               │ local page: HTTP to the daemon, an application key on every request
                                               │ website (Part 2): sealed frames over the relay, or HTTP direct
                                               ▼
daemon   authenticate → which application → is it running → is this in its document → limits
                                               │ the agent's existing stream: an `api_call` event
                                               ▼
container   SDK checks the input → the route's handler → SDK checks the output
                                               │ POST /agent/v1/api/<id>   (an answer)
                                               │ POST /agent/v1/api/<id>/events   (a stream's batches)
                                               ▼
daemon → page
```

The route is `/v1/apps/<slug>/api/<path>`, methods `GET`, `POST`, `PATCH` and `DELETE`. The relay's calls for the website (Part 2) go to the same route with the relay's own credential and `asha-user`; the container is not told which it is serving. A call is answered from the agent's own handler, beside the deliveries of chat messages: it does not wait behind a message being answered.

## The files of an application {#files}

A **test-only** application, as Counter is, has its page and team under `tests/fixtures/apps/<name>/` and its image under `images/suite-app-<name>/`; it is in no release, and `testApps()` in `tests/helpers/test-apps.ts` finds it by the `module.json` in its folder. A **shipped** application has `modules/app_<name>/` (manifest and page), a team pack `modules/<team>/` (a module of kind `TeamPack`: `module.json`, `team.json` and the recipes) and `images/<name>/`. The table gives Counter's paths and, in brackets, a shipped application's where they differ.

| Path | What it holds | Read by |
|---|---|---|
| `tests/fixtures/apps/counter/module.json` [`modules/app_<name>/module.json`] | The manifest ([its keys](modules.md#application)). Two keys give a page `host.api`: `application.api` `{ "member": "counter", "major": 1 }` and `application.contract` `{ "major": 1, "minMinor": 5 }`. `application.teams` names the team. `files` is `{}` here; a shipped application's lists the hashes of its files | the daemon at its start; the bundler; the names guard |
| `tests/fixtures/apps/counter/team/team.json` [`modules/<team>/team.json`] | The team: `id` (the one `teams` names), `entry` and `members` of `{ name, recipe }` ([a team](recipes.md#team)). The member `api.member` names is listed once | the launch |
| `tests/fixtures/apps/counter/team/counter.json` [`modules/<team>/<member>.json`] | The member's recipe, a file named after `api.member`: its `id`, `image`, `prompt` and timeouts, `tools: []`, and `persist: ["workspace"]` when the API writes ([a recipe](recipes.md#recipe)) | the launch; `imageOfTestApp`, for the image |
| `images/suite-app-counter/image.json` | The image's tools ([an image](recipes.md#image)); `"scripted": true` for an image that makes no model call, which a recipe that names no model needs; `"eraseUser": true` for the [erase mode](#erasing) | the daemon at launch; the agent at its start |
| `images/suite-app-counter/Dockerfile` | How the image is built: copy Counter's and change the name in its last line | the image build; `putTestApp` |
| `images/suite-app-counter/src/main.ts` | The agent: `serveAgent` with the same `api` | the container |
| `images/suite-app-counter/src/api.ts` | `export const api = serveApi(...)` ([a route](#route)) | `main.ts`; `npm run api:check` |
| `images/suite-app-counter/src/counter.ts` | What the application keeps: a JSON file of the persisted `/workspace`, written beside its place and renamed into it ([saving](#saving)) | `api.ts`, `main.ts` |
| `images/suite-app-counter/openapi.json` | The committed copy of the document | `api:check`; nothing at run time |
| `images/<name>/openapi.released.json` | The document of the last release; Counter has none | `api:check`; the release |
| `tests/fixtures/apps/counter/src/app.ts` [`modules/app_<name>/src/app.ts`] | The page ([the page](#page)) | `tests/helpers/test-apps.ts`, which transpiles it [`tools/apps/bundle.mts`] |
| `tests/fixtures/apps/counter/static/app.css` [`modules/app_<name>/static/`] | The page's stylesheet | the same |

### The commands {#commands}

Node 24 (`.nvmrc`; `nvm use`), from the repository root.

| Command | What it does |
|---|---|
| `npm run api:check -- --write` | writes each image's `openapi.json` from its `src/api.ts`; commit it with the code |
| `npm run api:check` | the gate's sixth step: fails when a committed document is not the one the code builds, and when it breaks `openapi.released.json` without a higher major in `info.version`: an operation removed or its `operationId` changed, an input field removed or newly required, an output field removed, a tighter limit or a removed enum value on an input, a looser limit or an added enum value on an output, a body or a stream added or gone (all of them: `breakingChanges` in [`src/shared/api-document.ts`](../../src/shared/api-document.ts)) |
| `npm run api:check -- --record` | run, and what it writes committed, before a release's tag. It takes no image name: it records every image with an API that [the held-back list](#release) does not hold back, Counter's and Notes' too, though no release carries them, and writes nothing while any image has a problem |
| `npx vitest run --config vitest.config.mts <file>` | a unit test, a DOM test of a page included |
| `npx vitest run --config vitest.integration.config.mts <file>` | an integration test: a real daemon, a fake container runtime, the image as a child `node` process, no Docker and no model; a file of a few cases takes about half a minute |
| `npm run typecheck` | five projects: the harness, the portal, the shipped pages (`tsconfig.apps.json`), the test-only pages (`tsconfig.apps-fixtures.json`), and the DOM tests and fixture pages (`tsconfig.dom-tests.json`) |
| `npm run build` | compiles the shipped pages and bundles them into `dist/apps/`; a test-only page is never bundled |
| `npm run build:fixture-app -- <folder>` | bundles one test-only application, a folder of `tests/fixtures/apps/`, into `dist-fixtures/apps/<slug>/` (`ui/` and `bundle.json`), the folder the website's importer reads for the staging site ([a test-only bundle](#fixture-bundle)). It clears `dist-fixtures/build/` (the compiled pages) and compiles; the bundler clears `dist-fixtures/apps/` only once the name is known to be a test-only application's, so a mistyped name leaves the earlier bundle as it was. It never touches `dist/`; `npm run build` never touches `dist-fixtures/` |
| `npm run lint`, `npm run format:check` | the gate's first steps |
| `npm run docs` | renders `docs/` after a change to a document |
| `npm run check` | the whole gate ([Quality controls](../quality/index.md#gate)) |

### A route {#route}

Counter's `src/api.ts`, cut to one read, one whole write and one whole stream. Every block of this page that begins with a path is that file's own text, and `// …` marks what is left out; `tests/unit/application-api-quotes.test.ts` fails when a block is not in its file.

```ts
// images/suite-app-counter/src/api.ts
import {
  ApiError,
  EventFeed,
  serveApi,
  type ApiAnswer,
  type ApiRoute,
  type ApiStreamRoute,
} from '../../../src/agent-sdk/api.js';
import type { AgentContext } from '../../../src/agent-sdk/index.js';
import { present } from '../../../src/shared/assert-present.js';
import { MAX_COUNT, MAX_COUNTERS, counters, type Counter } from './counter.js';

const BAD_REQUEST = 400;
const OK = 200;
// …
const ID_MAX = 64;
const NAME_MAX = 40;
const ID = { type: 'string', minLength: 1, maxLength: ID_MAX };
const NAME = { type: 'string', minLength: 1, maxLength: NAME_MAX };
// …
const COUNTER = {
  type: 'object',
  properties: { id: ID, name: NAME, count: { type: 'integer', minimum: 0, maximum: MAX_COUNT } },
  required: ['id', 'name', 'count'],
};
const BY_ID = { type: 'object', properties: { id: ID }, required: ['id'] };
// …
const CHANGE = {
  type: 'object',
  properties: {
    kind: { type: 'string', enum: ['created', 'changed', 'deleted'] },
    id: ID,
    name: NAME,
    count: { type: 'integer', minimum: 0, maximum: MAX_COUNT },
  },
  required: ['kind', 'id'],
};
// …
const changes = new EventFeed();

function counterOf(counter: Counter): ApiAnswer {
  return { status: OK, body: counter };
}
// …
async function saved(context: AgentContext, user: string, event: Readonly<Record<string, unknown>>): Promise<void> {
  await context.saveState();
  changes.publish(user, event);
}

const routes: readonly (ApiRoute | ApiStreamRoute)[] = [
  // …
  {
    id: 'createCounter',
    method: 'POST',
    path: '/counters',
    summary: 'Makes a counter at zero.',
    input: { type: 'object', properties: { name: NAME }, required: ['name'] },
    output: COUNTER,
    handle: async (request, context) => {
      const body = request.body as { readonly name: string };
      const counter = await counters().create(request.user, body.name);
      await saved(context, request.user, { kind: 'created', id: counter.id, name: counter.name, count: counter.count });
      return counterOf(counter);
    },
  },
  {
    id: 'getCounter',
    method: 'GET',
    path: '/counters/{id}',
    summary: 'Reads a counter.',
    params: BY_ID,
    output: COUNTER,
    handle: async (request) =>
      counterOf(await counters().get(request.user, present(request.params['id'], "the path's id"))),
  },
  // …
  {
    id: 'watchChanges',
    path: '/changes',
    summary: "Streams the person's counter changes as they are made.",
    event: CHANGE,
    feed: changes,
  },
];

export const api = serveApi({ title: 'Counter', version: '1.0.0', routes });
```

`src/main.ts` imports that `api` and passes it to `serveAgent` as `api,` among its options. A route is:

- **`id`**, **`method`**, **`path`** and **`summary`**: the operation's `operationId`, its method (`GET`, `POST`, `PATCH` or `DELETE`), its path (`/counters/{id}`: a whole-segment `{name}` is a path parameter) and one sentence for the document.
- **`params`**, **`query`**, **`input`**, **`output`**: shapes of [the subset](#subset). A path parameter that `params` leaves out is a string; `query` marks the required ones with `required`, as an object shape does. `input` is the body of a `POST` or `PATCH`: the daemon refuses a body on a route with none, and an empty body on a route with an `input`.
- **`handle(request, context)`**: answers one call with `{ status: 200, body }` whose body is the `output` shape, or throws. The SDK checks the input before the handler runs and the output before it leaves; an object **rejects unknown fields**, in an input and in an output.
- **`request`** is `{ user, params, query, body, signal }`. `user` is the person the daemon authenticated, **never** read from the query or the body ([who may call](#callers)); `params` and `query` are text on the wire: the document's types are checked against the text, and a handler reads each as the string it was sent (Counter's `limit` is read with `Number`); `signal` aborts when the daemon cancels the call, when its 15,000 ms are up and when the agent stops. A handler that waits (Notes' `/notes-wait`) ends when `signal` aborts.
- **A failure** is thrown as `new ApiError(code, message, status, retryable = false)`: `code` lower-case letters, digits and `_`, beginning with a letter, at most 40; `status` 400 to 599; the message not empty, and shown to the page as it is. Any other error a handler throws, and an answer whose body its `output` shape refuses, is answered by the SDK with status 500, the code `api_failed`, `retryable: false` and a message that holds an id and no detail. The daemon passes that on as the application's own answer (it has no `asha-failure` header), so `host.api.request` gives the page a success `{ status: 500, body }`, not a refusal. The error is logged in the agent's log under that id (`api.call_failed`, with the kind of error and its first stack frames, never its message). An answer's status must be 200.
- **A stream** is an `ApiStreamRoute` (`id`, `path`, `summary`, `event`, `feed`): a `GET` of `text/event-stream`, its events read from an `EventFeed` ([streams](#streams)). It has no `method`, takes no `query` (a query the page sends is `bad_request`), and its path parameters are strings.

Every query an application makes must be limited to `request.user`: two people's data are two people's, and the integration test has two people who never see each other's data.

Four rules about what a handler and its file may do:

- **A route runs beside the deliveries, in none.** `context.model.chat`, `context.model.streamChat`, `context.model.embed` and `context.post` with a `conversation` belong to a delivery being handled and throw `NoDeliveryContext` in a route, so the page is answered `api_failed`. A route reads and writes through the agent's own state and lets a delivery do the model's work.
- **A `GET` operation changes nothing.** The website's watch-only setting lets a `GET` through and refuses every other method as `input_off`, so a `GET` that changed something would be allowed where a change is refused.
- **`src/api.ts` has no side effect on import, and loads under `node --experimental-strip-types`.** `npm run api:check` loads it and every file it imports so: no `enum`, no constructor parameter property, types imported with `import type`, and `serveApi`, `ApiError` and `EventFeed` imported from `src/agent-sdk/api.js`, never from `src/agent-sdk/index.js`, which cannot be loaded so (`isSharedUser` comes from `src/shared/shared-user.js` there). A file that breaks this fails the check naming `src/api.ts`, not the file that holds the fault.
- **An image names no application, route or title in shared code, and no shared code names the image's.** The names guard (`tests/unit/application-names-guard.test.ts`) takes each application's module id, channel `app-<slug>`, route, title and slug from its manifest, and each path and operation id from its committed `openapi.json`, and fails when a file of `src/` or `tools/` holds one outside a comment.

An image's `main.ts` must serve the same `api` its `src/api.ts` exports: the check loads `src/api.ts` and a daemon asks the running agent. Counter's and Notes' integration cases hold it by reading the document the daemon serves from the running process against the committed `openapi.json`; no test serves from Chat's `main.ts`; one runs it in its erase mode only.

## The document {#document}

### Discovery {#discovery}

The running agent describes its own API. When it joins, the daemon asks it once, with the reserved operation `openapi`, and checks the answer; the document is kept until the agent leaves. The daemon serves its **checked copy**, never the agent's bytes, at `GET /v1/apps/<slug>/api/openapi.json`, authenticated like any call (`not_running` while the team is stopped), and a page reads it with `host.api.describe()`. A page hides a feature whose operation is absent: the website's page and the image on a person's machine are updated at different times. The copy committed beside the image is used by the checks at build time and by nothing at run time. `/openapi.json` and the operation id `openapi` are the daemon's own: a document that holds the path `/openapi.json` with any method, or a `GET` of one parameter segment such as `/{x}`, is invalid, so a spelling that only decodes to it, `/openapi%2Ejson`, is `unknown_operation` and never reaches the agent.

### The subset {#subset}

The document is OpenAPI `3.2.0`, the version that can describe the events inside a stream, in a small closed subset ([`src/shared/api-document.ts`](../../src/shared/api-document.ts) parses it for the daemon and the SDK alike). It is built from the routes; it is not written by hand.

- `{ openapi: "3.2.0", info: { title, version: "major.minor.patch" }, paths }`: the title at most 80 characters, each part of the version at most 9 digits.
- A path begins with `/`, has at most 8 segments and at most 200 characters; a segment is a literal of letters, digits and `. _ ~ -` (never `.` or `..`, at most 64 characters) or a whole-segment `{name}`. Methods `get`, `post`, `patch` and `delete`.
- An operation: `operationId` (a name of at most 64 letters, digits, `_` and `-`, beginning with a letter or `_`, unique), `summary` (at most 200 characters), `parameters` (at most 16, each `in` `path` or `query`, its shape a string, integer, number, boolean or enum), `requestBody` (`POST` and `PATCH` only, `application/json`, an object), and `responses` with one `200`: `application/json` with an object, or on a `GET` `text/event-stream` whose `itemSchema` is the stream's event.
- Shapes: `object` (`properties`, `required`), `array` (`items`, `minItems`, `maxItems`), `string` (`minLength`, `maxLength`, or `enum` of at most 64 strings of at most 200 characters), `integer` and `number` (`minimum`, `maximum`), `boolean`; a nullable shape is `type: ["string", "null"]`. Lengths and counts (`minLength`, `maxLength`, `minItems`, `maxItems`) are whole numbers from 0 to 65,536; `minimum` and `maximum` of an integer or number are any safe integer or finite number, negative or above 65,536 included, the maximum not below the minimum. An object shape must hold `properties` (`{}` for none), and every property name, like every parameter name, is a name of at most 64 letters, digits, `_` and `-`, beginning with a letter or `_` (`createdAt` and `created_at`; not `created.at`, `1st` or `a b`). A string shape holds `enum` or length limits, not both. At most 64 properties an object and 8 levels of shape.
- **No `$ref`, no `components`, no other key**: each is refused naming its place (a JSON pointer) and the rule, never the value.
- At most 65,536 bytes, 64 operations, and nested no deeper than 32 containers.

Pages ignore fields they do not know in an output, so that fields can be added.

## What is checked at launch {#launch}

Starting the application's team fails, before any page sees the API, when (the answer of `/v1/apps/run` is `{ error, reason }`, not the failure form of [failures](#failures)):

| Refusal | When | What it says |
|---|---|---|
| `api_member_missing` (409, from every route that reads or starts the application's run) | the member `api.member` is not on the team, or the team lists it more than once | `the application <slug> names api member <member>, which is not a member of its team`, or `…, which its team lists <n> times; exactly one agent must serve it` |
| `api_invalid` | the agent's answer to the request for its document is missing, not status 200, over 65,536 bytes, nested deeper than 32 levels, or not in the subset; or it did not answer within 15,000 ms | `the application <slug>: its API document is invalid: <pointer>: <rule>` (or the other cause, in the same form) |
| `api_version` | the major of the document's `info.version` is not the manifest's `api.major` | `the application <slug>: its manifest names API major <m> and its agent serves major <n>` |

The refusal is logged once (`api.document_refused`, with the application and the agent's handle), and the launch tells its caller. Exactly one agent serves an application: of two handles of the member on the application's channel, online or suspended for the daemon's restart, the lower number serves. An agent that opens its stream while a lower handle is still a member is refused (its stream ends after the welcome, `api.attach_refused` is logged), so a newcomer cannot take the API in the gap of a restart; a stop followed by a launch under the next number is never refused, and the daemon's own restart rejoins the handle it had.

**The first calls.** An agent's first two posts, its answer to the request for the document and its `status`, arrive in either order, so a team that reads as up may have no document for a moment. A call or a stream that finds the document still being asked for **waits for it once**, until it is checked or refused, the agent leaves, the daemon stops, or the request's own 15,000 ms are up, and is then answered as it would have been. The wait counts among the page's 8 calls and the application's 32, so a flood of waits is `busy` at once, and a page that hangs up frees its place. A call to a team that is not running, or whose document was refused, is answered at once. A page's `up` keeps its meaning (the team's members are online), and the kit retries nothing.

## A call {#call}

The daemon checks, in this order, so that each caller is told only what it may know:

1. **The caller and the slug.** An application key of another application is `forbidden` and learns nothing of what exists.
2. **The user.** Only the relay's own credential may state a user, in the header `asha-user`, and it must: without it the call is `bad_request`, never the Mac account's; from any other caller the header is `forbidden`.
3. **The application**: `unknown_app`; `no_api` for one with no API.
4. **The size the request declares:** a `content-length` over 32,768 is `too_large` and its body is never read.
5. **The running team and its document:** `not_running` (with the wait of [launch](#launch)).
6. **The operation:** none for the method and path is `unknown_operation`; then the query: a name given twice is `bad_request`.
7. **The body and the parameters:** the body is read until a chunk takes it past 32,768 bytes (`too_large`) and must arrive within 15,000 ms of the request's start (`timeout`); then the parameters and the body against the document, `bad_request` naming a place and never a value. A route with no `input` refuses any body, and one with an `input` refuses an empty body.
8. **The agent**, found again just before the call is counted: one that a restart replaced while the body was read is no longer the application's, and the call is `not_running`, to be tried again.
9. **The limits:** `busy` ([the table](#limits)).

The call is then sent to the agent as `api_call` (id, operation, user, params, query, body, `deadlineMs`), the id 128 random bits and never used twice. The answer is the status and JSON body the agent posts to `/agent/v1/api/<id>`: nothing it sends becomes a response header; its answer is at most 65,536 bytes (more is `too_large`) and no container of it is nested deeper than 32 levels (more is `api_failed`); its status is a whole number from 200 to 599 that is not a redirect; an id is answered once, by the agent it was sent to.

The page's hang-up and its key's end are listened for from the route's first line, the read of the body included, so nothing is sent to the agent for a call whose page or key is gone before its body is in (a key that ended is 401, a page that hung up is logged 499).

**A call ends in one way:** answered; the 15,000 ms (`timeout`, and the agent is sent `api_cancel`); the page's hang-up (`api_cancel`); the agent's leaving (`agent_left`, at once, not after 15 s); the page's key ending (401 `unauthenticated`, and `api_cancel`); or the daemon's stop (`not_running`, 503). After any, nothing of the call is held. The agent's handler is cancelled in the container when the page hangs up or the 15,000 ms pass: its `signal` aborts, and what it returns later is ignored.

**One `api.call` line** is logged for each: the application (`<slug>` for a name that is none), the operation, the status, the time and the sizes of the request and the answer, and never a path or query value, a body, a key or a user. A page that hung up is logged 499.

### Failures {#failures}

Every failure has one form, `{ code, message, retryable, retryAfterMs? }`, and a failure the daemon answers itself carries the header **`asha-failure: 1`**, which no answer of an agent can carry, so a page tells the key's end (a marked 401) from a 401 of the application's own. The daemon's codes:

| Code | Status | `retryable` | When |
|---|---|---|---|
| `unauthenticated` | 401, with `www-authenticate: Bearer` | no | no key, a wrong key, an ended key |
| `forbidden` | 403 | no | a key of another application or a route a key may not use |
| `unknown_app` | 404 | no | no such application |
| `no_api` | 404 | no | the application has no API |
| `unknown_operation` | 404 | no | no operation for this method and path |
| `bad_request` | 400 | no | a parameter or body the document refuses; a path the page cannot form |
| `too_large` | 413 | no | a request or an answer over its limit |
| `not_running` | 409 (503 while the daemon stops) | yes while the agent is away and its team still runs, or its document is being asked for again; no for a team that is not running and for the daemon's stop | the team is not up |
| `busy` | 429, with `retry-after` in whole seconds where known | yes | a limit of [the table](#limits) |
| `timeout` | 504 | yes | 15,000 ms |
| `agent_left` | 503 | yes | the agent left before it answered |
| `api_failed` | 502 | no | the agent's answer to a call or a stream was unusable (no JSON, a status that is not a whole number from 200 to 599 or is a redirect, a body nested deeper than 32 levels, a batch of events in no known form); the id is in the message. The SDK's own `api_failed`, for a handler that threw or an answer that did not fit its shape, is the application's answer: status 500, no `asha-failure` |
| `agent_stopping` | 503 | yes | the agent is being stopped: its own answer to a call, unmarked |
| `switch_off`, `input_off` | declared | | the website's switch is off; the machine's channels are watch only. Part 2 gives them and the local route never does |

An application adds its own codes in its document and its handlers. Eight codes are the daemon's alone (`unauthenticated`, `forbidden`, `unknown_app`, `not_running`, `no_api`, `agent_left`, `switch_off`, `input_off`): an agent that ends a stream with one is given `api_failed` in its place, logged once as `api.stream_refused` with the application, the agent's handle and the code (an application's own answer to a call passes unchanged, whatever its code). A `retryAfterMs` above 60,000 in a stream's failure is handed on as 60,000, and the page's host holds to it again for any failure it reads; an application's own answer to a call reaches the page unchanged.

**`agent_left` does not say the change was not made.** It says the agent left before its answer came: the change may have been made, or may not. A page reads the state again before it repeats a call that changes something, and a prompt is repeated under its own key only.

## Limits {#limits}

One number each, the same on the local page and through the relay.

| What | Limit |
|---|---|
| A request's body | 32,768 bytes; the page's host refuses a longer one in words before it sends |
| The time for a body to arrive | 15,000 ms from the request's start |
| An answer's body | 65,536 bytes; a container's nesting at most 32 levels |
| The time of a call | 15,000 ms; also the time an agent has to give its document. The page's own wait for the daemon's answer is 18,000 ms, so that the daemon's `timeout` comes first |
| Calls at once | 8 for a page, 32 for an application, then `busy` with `retry-after` |
| Streams at once | 2 for a page, 64 for an application, counted apart from calls, then `busy` with no `retry-after` |
| One stream event | 16,384 bytes |
| What a slow page may leave waiting on a stream | 256 events or 1,048,576 bytes |
| After a stream's last frame | 5,000 ms for its page's connection to take what is left |
| A stream's position | 1 to 128 printable ASCII characters |
| A wait between tries | at most 60,000 ms, whatever the container asks |
| The document | 65,536 bytes, 64 operations ([the subset](#subset)) |
| An `EventFeed` | 256 events and 1,048,576 bytes a user; a user's log with no reader is dropped 900,000 ms after it was last used, found at the next use, at most once a minute |
| A `thread` or a `key` | 1 to 64 of `A-Z a-z 0-9 _ -` |
| The memory of posted keys | 1,000 a channel, the oldest posted forgotten first |
| Prompts held | 5 a person over every application; of those not sent, the newest 20 for 3,600,000 ms; a prompt waits 900,000 ms |
| An opening code, an application key | 60,000 ms once; 43,200,000 ms; at most 32 codes and 100 keys held, a new one ending the oldest |
| `saveState` | a checkpoint at once, or at the end of 2,000 ms after the last began; the SDK waits at most 130,000 ms |
| `eraseThread` | at most 60,000 ms |

## Who may call {#callers}

**The harness authenticates every request, before any route reads it.** Nothing in an address, a query, a body or a page's own code answers *is this caller genuine* or *who is it*. A request that no rule admits is refused.

| Caller | How it is authenticated | Who the user is |
|---|---|---|
| A local page | an **application key** in `Authorization: Bearer` on every request, streams included | fixed by the daemon when it made the key |
| The command line and the portal | the main key, readable only by the Mac account that runs the harness | that Mac account |
| The relay | its own credential, made at each daemon start and held in memory, and the user in the header `asha-user` | the user it states; with none the call is `bad_request`, never the Mac account |
| An agent | its own agent key, and an answer only to a call it was given | none |
| The website's own sessions | the sealed session, checked when it opens; or, direct to the machine, an application key tied to the website's origin, the application, the user and that session | the owner's sessions: the Mac account; a shared person's: an id the machine makes from their signed-in account |

An **application key** is made from a one-time opening code and reaches only its own application: its state, starting and stopping its team, its licences, its channel's messages and its API (`APP_KEY_ROUTES` in [`src/daemon/apps/key-routes.ts`](../../src/daemon/apps/key-routes.ts)); any other route is 403 `forbidden`. How the code and the key are made, held and ended is in [the credentials](index.md#token). For an application with an API a key sees only its own user's messages, model events, tool events and history.

**What a caller's identity is inside the image.** It is `request.user`, a string the daemon passes with every call, from the key and never from the request. For an application with an API the user is the Mac account running the harness (`loginNameToUserId` of the login name), locally and for the owner on the website, so both show the same data; a typed `user=` is refused at `asha --app` and on the application's channel. A **shared person**, someone the owner invited to the server, is the id the machine derives from their account: `c` and 31 lower-case hex characters. An image tells the two apart with `isSharedUser(user)`, which `src/agent-sdk/index.ts` exports from the harness's own rule (`src/shared/shared-user.ts`; a file that `api:check` loads imports it from there), so no image copies the pattern. A shared person sees their own chats and never the owner's.

**What a person on the website is shown**. Whatever the daemon sends under a session key is built field by field from a list of fields, secrets taken out, and none of the daemon's own words leave it: a phase's `detail` is empty and the `detail` of an `error`, of a `not_sent` and of a held prompt is a fixed sentence by reason. The page's calls go as `api_req` frames and its live text as the stream of its channel inside them; the frames are built and their limits are in [the cloud relay](cloud-relay.md#api), and the calls carried over them are Part 2's.

An application key proves access to the Mac account, not which person is at the keyboard: people who share one Mac account share its data.

## Streams {#streams}

A `GET` operation that answers `text/event-stream` is a stream.

- **The agent numbers its events.** An `EventFeed` keeps each user's newest 256 events (and at most 1,048,576 bytes); `feed.publish(user, event)` keeps one and throws, to the handler that called it, for an event that is not JSON or holds more than 16,384 bytes, and for no user. The position of an event, `at`, is `<feed id>.<count>`, opaque to the page; the feed id is made when the process starts. A stream opened without a position goes on from now.
- **The page resumes** by sending the last position it handled in the header `last-event-id` (`after` in the host's call). When the feed cannot resume from it, because it restarted, the position is older than the feed keeps, or it is another feed's or user's, the stream's first line is `reset`, and the page reads the current state again with ordinary calls.
- **What the page reads:** the daemon answers 200 `text/event-stream` (`cache-control: no-store`) as soon as the agent is sent its call, with a `: heartbeat` comment while nothing else is written (none while the page's socket needs a drain: a page that stopped reading is given nothing more to hold), then a frame `{type: "event", at, event}` for each event, `{type: "reset", at}` for a `reset`, and one last `{type: "end", failure?}`, with the failure when it did not end well. A stream has no time limit of its own: no timer of 15,000 ms, and the socket's idle timeout is taken off. The daemon keeps no event: it only bounds what waits for a slow page. A position in the page's `last-event-id` that is not 1 to 128 printable ASCII characters is `bad_request`.
- **A stream ends in one way:** the agent's end (no failure); the agent's own answer to its id instead of a stream (the failure it gives, or `api_failed`); the page's hang-up (`api_cancel`, nothing written); its key's end (a last frame with `unauthenticated`); the agent leaving or another taking the application (`agent_left`); the daemon's stop (`not_running`); a slow page (`busy`, retryable: it connects again with its last position); or a bad batch. After any, no id, timer, heartbeat, listener or count is left; a stream keeps its place in the counts of 2 and 64 until its page's connection has taken what was left, or 5,000 ms have passed. A stream's end never cancels work in the container. `api.stream_open` is logged when it opens and `api.stream_end` when it ends (the application and the operation; the time, the counts of events and bytes written and how it ended; warn for a slow page, `too_large` and `api_failed`), and never an event, a position, a user or a query value.
- **The agent posts** a stream's events in batches to `POST /agent/v1/api/<id>/events` (at most 64 events and 49,152 bytes a batch; the daemon reads at most 65,536 bytes of one), then a batch that ends it: short requests, because Node cuts off a request body that takes longer than five minutes.

`host.api.stream` keeps a stream for the page: after a dropped connection, an end with no failure or a retryable failure it connects again with the last position `onEvent` returned from, waiting 2,000 ms, or `retryAfterMs` when that is more (at most 60,000 ms). A failure that is not `retryable` ends it, whoever gives it: `not_running` of a team that is not running is one, and the page reads it as the end of the stream, not a fault to retry; `agent_left`, `busy` and `timeout` are retryable and the host connects again. Counter's page opens its feed when `up` turns true, once for each start, and reads the end of it:

```ts
// tests/fixtures/apps/counter/src/app.ts
  const openFeed = (): (() => void) =>
    api === undefined
      ? () => undefined
      : api.stream(
          '/changes',
          {},
          (event: ApiStreamEvent) => {
            if (closed) return;
            if (!('reset' in event)) state.changes = [...state.changes, changeText(event.event)];
            render();
            void refresh();
          },
          (failure) => {
            if (closed) return;
            // The end of the feed is final. `not_running` is the team having stopped: the run says what is true now.
            stopFeed = undefined;
            if (failure.code === 'not_running') {
              setUp(false);
              void readRun();
            } else show(`${failure.code}: ${failure.message}`);
          },
        );
```

## Saving {#saving}

A call's handler may change what the agent keeps in its persisted folders (`/workspace`, `/memory`). The daemon saves them as a checkpoint after each acknowledged message; an API call has no message, so a handler that changes data **calls `context.saveState()` before it answers**, and a success then means the change is on disk. Counter's every write ends with `await saved(context, request.user, event)` ([above](#route)): `await context.saveState()`, then the change is published to the stream.

- **What it waits for.** `saveState` resolves once a checkpoint that began after the call is promoted, never one that began before it. With no checkpoint of its own begun in the last 2,000 ms it starts one at once; calls that come while one runs, or within those 2,000 ms of its beginning, share the next. So one save is as fast as one rename, and a burst makes two checkpoints ([how the daemon does it](channel.md#persisted)). A save the daemon cannot make throws `StateSaveError` (`retryable` says whether asking again can work); an agent that persists nothing throws `HarnessRequestError`; the SDK waits at most 130,000 ms.
- **What must hold.** The harness does not pause the agent: a checkpoint copies the folders while it runs. So what is in them is whole at every moment, a file written beside its place and renamed into it, a database copied with its own backup, never a half-written one, and the change is on disk (written, closed, renamed) before `saveState` is called.
- **A slow save** can outlast the call's 15,000 ms: the page gets `timeout`, which is retryable, so a handler must give the same result when it is repeated.
- **Chat's store, a folder many people share** (`images/chat/src/store.ts`, `docs/plans/chat.md` R165). Chat keeps one database file a person in its persisted `/workspace`, a file of at most 7,340,032 bytes for the owner and 524,288 for a person the server is shared with, and at most 7,340,032 bytes and 250 people in the folder, so that the owner is never shut out by the people they invite: (a) for anyone but the owner, a new chat or message answers `folder_full` (507, not retryable) once the folder's sum is over its bound less 1,048,576 bytes, and they hold at most 249 of the 250 places; (b) a person's deleted chat ids are kept to the newest 500, so an older one may be used again; (c) a checkpoint that copies a file while a larger one is renamed over it could save it cut short. That is accepted, because the store asks for a save after every flush, so the next checkpoint repairs it.

## Erasing a person's data {#erasing}

Two generic operations make a deletion complete.

- **One thread.** `context.eraseThread(user, thread)` erases one user's one thread from everywhere the daemon keeps it: the lines of the channel's [transcripts](transcripts.md#thread) (all four types a conversation writes, from every day file, and no other line), the conversations of it that are open now, the record of unsaved messages of every persisted agent of the channel, and the prompts of it that were not sent. A new message to the same thread is a new conversation and is written. It answers once all are done, within 60,000 ms, and it is allowed only while the agent holds a call or a delivery of that user, on the agent's own channel: any other is 403 and nothing is read. `thread` is a label of 1 to 64 of `A-Z a-z 0-9 _ -`. A record that cannot be erased throws one error (500) after the others are done; asking again erases the rest. Not touched: the memory of posted keys (a hash of the text and no more: forgetting it would let a page's repeat post the erased message again) and the files attached to the thread's messages.
- **What the agent copied is its own to remove:** into its memory, its workspace, its notes, a file, a log, or a message of another thread. Counter's `DELETE /threads/{thread}` route is the example: it checks the label, calls `context.eraseThread(request.user, thread)` and answers.
- **One user.** An image whose `image.json` says `"eraseUser": true` implements the mode `erase-user --channel <c> --user <u>`, for `asha --reset-state … user=<id>`: the daemon runs the image once with no network, no `ASHA_URL` and no token, on a copy of the saved folder; the mode removes that person's files and prints one line, `{"erased":{"files":<n>,"bytes":<n>}}`; it exits 0, 2 for arguments it does not take, and 1 for any other failure. It is bounded by 60,000 ms and 4 KiB of output, and the daemon accepts the result only when the saved folder is the old one with files removed and none added or changed. So an application keeps each person's data in files of its own, and its mode deletes them without opening any other file. The contract is told once, in [Agent memory](memory.md#persisted), and implemented in `images/memory/src/main.ts`, the pattern, and, failing on purpose for a test, in `images/suite-erase-fails/src/main.ts`; Counter and Notes have none. This tree's daemon saves and checks `/memory` alone: an image that keeps a person's data in `/workspace` has the mode, and the daemon's use of it for `/workspace` is not built here.

## Starting the team by a prompt {#prompt}

Giving a prompt starts the team if it is not running. It is a feature of every application and names none: a page sends `host.say(text, attached, { thread?, key, start: true, onStart? })`, and the daemon holds the prompt, starts the team through the same start `POST /v1/apps/run` uses, and posts the prompt once every member is online, whether or not the page stays.

| When a prompt is sent | What happens |
|---|---|
| The team is running | delivered at once |
| The team is stopped | the daemon accepts and holds the prompt, starts the team, and posts it when every member is online |
| The team is already starting, from any tab or person | the prompt joins that start; prompts are delivered in the order they arrived |
| Only some of the team is running | not sent (`partly_up`); the page offers Stop, then Start |
| The team cannot start | not sent, with the reason; the text goes back in the box |

- **Only a person's act starts a team.** Opening or reloading the page, `run`, `watch`, `describe`, `request` and `stream` start nothing; an API call to a stopped team is `not_running`.
- **The key makes a repeat harmless.** A repeat of a prompt's key, with `start` or without, sends nothing and starts nothing: its stream is given the events of the start so far and ends with the first's outcome, `posted` or the same `not_sent`. The same key with another text, `thread` or `to` is 409 `key_reused`.
- **Not sent.** The reasons are `licences`, `module_off`, `no_memory`, `partly_up`, `stopped`, `timeout`, `too_many` and `failed`, and `switch_off`, which the website's route gives and the local one never does. A reloaded page finds the person's own prompts in `host.run().prompts`, held or not sent, with `attached: true` for one that had an attachment so that the page asks for the file again.
- **How the daemon holds, posts and forgets them**, and what a stop does to them, is in [held prompts](index.md#held-prompts). The numbers are in [the limits](#limits).

## The page {#page}

A page is one ES module whose entry (`application.entry`, `app.js`) exports `mount(root, host)` and returns the function that unmounts it. Counter's `tests/fixtures/apps/counter/src/app.ts` is the pattern: it imports only types, which are erased, so the file stands alone as a bundle's entry, and its header says what a page of this kind does.

- **Where.** A test-only page is `tests/fixtures/apps/<name>/src/app.ts` and `static/app.css`; `tests/helpers/test-apps.ts` transpiles it to the entry and copies the stylesheet, so the application is `ready` in a test daemon with nothing built. A shipped page is `modules/app_<name>/src/*.ts` and `static/*`; `npm run build` compiles it with `tsconfig.apps.json` (the browser's types alone, so a Node global fails the check) and `tools/apps/bundle.mts` bundles it into `dist/apps/<slug>/`: only `.js`, `.css` and `.svg`, at most 2 MB, the kit's imports rewritten to its copy in the bundle.
- **Typed.** `npm run typecheck`: a shipped page by `tsconfig.apps.json`, a test-only page's compiled form by `tsconfig.apps-fixtures.json` (its own project, which `tsconfig.apps.json` never lists), a fixture page's DOM test by `tsconfig.dom-tests.json`.
- **Tested.** By a DOM test, `tests/unit/suite-app-counter-page.dom.test.ts`: the page mounted on the fake DOM of `tests/fixtures/apps/app-dom.ts`, with a host that answers from a script; it runs with `npm test`. And by a browser test in Chromium and Firefox, `tests/integration/apps-api-browser.test.ts`, which is never started on a Mac: it runs on the studio ([Testing](../testing/index.md)).

## What a page gets from its host {#host}

A page is a bundle of JavaScript, CSS and SVG, at most 2 MB, with no `fetch` and no network of its own. It is mounted with one object, `host`, whose type is `ApplicationHost` in [`src/app-kit/contract.ts`](../../src/app-kit/contract.ts) (a file that imports nothing and is copied byte for byte to the website); the daemon's shell (`src/app-shell/`) and the website's host implement the one interface. The contract is **1.7** (`major` 1, `minor` 7); a change that adds a capability, an event type or an optional field raises `minor`, and one that removes or changes one raises `major`. A page names the contract it needs in its manifest, `{ major, minMinor }`, and the shell refuses to mount one whose major differs from the host's or whose `minMinor` is above the server's.

| `minor` | Added |
|---|---|
| 1.1 | the host's optional `save` (a returned file saved to the person's computer) |
| 1.2 | the event `model_start` |
| 1.3 | the optional `model` of `model_start` and `model_done` |
| 1.4 | the optional `reusable` of an upload, and the refusal `upload-gone` |
| 1.5 | the capability **`api.call`** and with it `host.api` (`describe`, `request`, `stream`); the optional `failure` of a refusal; the optional `text` of `model_delta` where its `part` is `text`; the optional `options` of `say` (`thread`, `key`, `start`, `onStart`) and `notSent` of its refusal; the optional `thread` of a message and of the events of a conversation's calls; the optional `prompts` of the run |
| 1.6 | the capability **`modules.setup`** and with it `host.modules` (`state`, `save`, `test`): the capabilities of the application's team, as the server describes them (an optional module's `capability`): any person's state, and the owner's settings and test of one; a new provider needs no page or contract change (*since 2026-12-19*, `docs/plans/chat.md`, "Capabilities") |
| 1.7 | the optional **`timeZone`** of `say`'s options (*since 2026-12-20*, `docs/plans/chat-vera.md` R3): the person's IANA zone as the browser resolves it ("America/Chicago"), at most 64 characters, used for a note of the time and never stored or logged. A page gives it only to a host that states 1.7 or later, reading it at each send; the local host adds it to the body of `POST /v1/conversations` only when the server it talks to states 1.7 (its `contract.minor` is the lesser of the page's and the server's), and leaves out one that is longer or is no string. The daemon checks it and never refuses for it: see [the person's zone](channel.md#time-zone). No locale is sent. The website's host adds it only when the server's `app_res` states 1.7 or later (the website repository's own change) |

A bundle written for 1.4 works unchanged. **`host.api` is present only when the server states `api.call`, and only for an application with an API**; a page of any other application has none, and a server that does not state the capability gives none. A page reads `host.contract` and `host.capabilities`, and hides what its host lacks.

- **`host.api.describe()`** gives the checked document; an answer of any other status than 200 that carries no mark is no document the server writes, and it is the refusal `failed` with the failure `api_failed`, never an exception. **`host.api.request(method, path, { query?, body?, signal? })`** makes one call: the path begins with `/`, each of its segments is already percent-encoded by the page (`encodeURIComponent`: a space, a non-ASCII letter or a `/` inside a segment is refused), and it holds no `..`, empty segment, scheme, `?` or `#` (a query goes in `query` alone), and a body of more than 32,768 bytes of JSON is refused before anything is sent. The application's own answer, whatever its status, is a success `{ status, body }` (a 401 or 403 of its own is the application's to read and asks for no new key); a failure the daemon wrote itself, marked with `asha-failure: 1`, is the refusal, with its `failure` beside the words (`timeout` as `timeout`, `api_failed` and `agent_left` as `failed`, the rest `refused`), and a marked 401 alone is the key's end, which asks to be opened again. A method outside the four, a path that is no text, a path that leaves the API and an address of more than 8,192 bytes are refused in the page, as is a body over the limit (`too_large`); a `signal` that aborts is a refusal. None of them is an exception. **`host.api.stream(path, { query?, after?, signal? }, onEvent, onEnd?)`** returns the function that closes it ([streams](#streams)); `onEnd(failure)` is called once when it stops for good, and closing it or aborting `signal` stops it with no timer, request or listener left and no `onEnd`.
- **`host.say(text, attached?, { thread?, key?, start?, onStart?, timeZone? })`** sends one message to the team's entry. `thread` is a label of the application's choosing, given back on the conversation's messages and events and with no meaning to the server; `key` makes a repeat harmless (a repeat of a posted message is answered with it, one still being sent joins it, a send that failed is forgotten so the same key may be tried again, and the same key with other text is refused); `timeZone` (1.7) is the person's zone for the note of when the message was sent, passed on unread; `start: true` is [starting the team by a prompt](#prompt). A `say` without `start` first reads the run to find the entry; when that read fails in any way (a refusal, a status of failure, a busy relay, an answer that is no JSON, a lost connection) its own request is never made, and the refusal says in words that the message was not sent ("the message was not sent: " and the reason) and carries the failure `not_sent`, retryable, which the page reads as a send that did not go and never as an answer that was lost; a key that ended stays the failure `unauthenticated`. A failure of the send's own request is told as it was. `model_delta` carries its `text` when its `part` is `text`.
- **`host.run()`** is the run as it is now: `up`, the roster, the agents online and the person's `prompts`. `host.user` is the person's user id.

**What a page does about a team that stops or starts.** A page reads `host.run()` when it opens, on each event of the channel that can change it (`agent_joined`, `agent_left`, a start's end, a live message), when its tab is seen again, and after a prompt is answered. It opens each of its streams when `up` turns true, once for each start, and closes them when it turns false: a stream's `not_running` is its end, not a fault, because a retry would either start a team nobody asked for or ask for ever. A page shows every refusal and every error and keeps it until the person's next action succeeds, and, after an `agent_left`, reads the state again before it repeats a call that changes something. Counter's page (`tests/fixtures/apps/counter/src/app.ts`) does each of these once and plainly: it is the pattern an application's page is written from.

## Counter, and how it is tested {#counter}

Counter is a test-only application of one scripted member (no model call): create, read, change and delete a counter, list a person's counters, a stream of their changes, and `DELETE /threads/{thread}`, which calls `context.eraseThread` so a test reaches it through the real daemon. Notes is a second, with entirely different routes, state and feed; it runs beside Counter in one daemon with no file of `src/` or `tools/` naming either, which the names guard holds. Neither is in a release ([releasing](#release)).

| Layer | What it proves |
|---|---|
| `api-document.test.ts`, `agent-sdk-api.test.ts`, `api-check.test.ts` | the subset and each of its refusals; the SDK's checks of input and output, its cancels and its stream; the check of a committed document, on fixture folders |
| `apps-api-route.test.ts`, `apps-api-calls.test.ts`, `apps-api-streams.test.ts`, `apps-api-stream-route.test.ts` | the daemon's route, its registry of calls and its streams, with controlled promises and no daemon process |
| `suite-app-counter.test.ts`, `suite-app-notes.test.ts` | each application's own store |
| [`tests/integration/apps-api.test.ts`](../../tests/integration/apps-api.test.ts) | both applications over a real daemon with the real SDK in a child `node` process (the container runtime, the model server and the model store are fakes): every operation and refusal, a restart that keeps what was saved, a container killed in the middle of a call or of a checkpoint, a stream that resumes and one whose container restarted, a prompt that starts the stopped team, a stop during a start, the same key twice, two people who never see each other's data, an erased thread through the composed daemon, both applications at once, a wait that ends when its caller goes and one that ends when the 15,000 ms are up |
| [`tests/integration/apps-api-browser.test.ts`](../../tests/integration/apps-api-browser.test.ts) | Counter's page in Chromium and Firefox at 1280x800 and 390x844, over a real daemon: a prompt typed in the page starts the team and its answer is read from the page, a call, a stream, a reload; no sideways scroll, no address that is not the daemon's, no unprovoked answer of 400 or more, no console error |
| `suite-app-counter-page.dom.test.ts` | the page on a host that answers from a script |
| `application-names-guard.test.ts` | no application's slug, title, route or operation id in `src/` or `tools/` |

The tests are described, with their counts, in [Testing](../testing/index.md).

## Releasing an application {#release}

A release (`npm run release`; [Deployments](../deployments/index.md#release)) carries a shipped application and its image, and leaves out what `tools/release/preconditions.mts` lists (`images/suite-*`, `teams/suite-*`, `recipes/suite-*`, `modules/suite_*`) and what `tools/release/held-back.mts` holds back, which is nothing since Chat's release task (`docs/plans/chat.md` T28) took Chat's entries out. A test-only application is therefore in no release, whatever its tests, and the release refuses a tarball that holds one's bundle, module or team ([a test-only bundle](#fixture-bundle)). For a shipped application with an API the release also asks that its `openapi.released.json` is committed and equals its `openapi.json` at HEAD (`tools/release/api-records.mts`), which is why `npm run api:check -- --record` is run and its files committed before the tag. `--record` writes for a test-only image too: leave out the `openapi.released.json` it makes under `images/suite-*`.

## A test-only application's bundle {#fixture-bundle}

The staging website needs Counter's page so that browser tests can drive it, and no release, public list or live website may hold it. The bundle is therefore made only on request, into a folder no release can contain:

1. `npm run build:fixture-app -- counter` (the folder's name; its bundle is `dist-fixtures/apps/suite-counter/`, for the slug `suite-counter`) removes `dist-fixtures/build/`, compiles the kit and the folder's page with `tsconfig.apps-fixtures.json` into it, and runs `tools/apps/bundle.mts --fixture counter`, which clears `dist-fixtures/apps/` and writes `dist-fixtures/apps/<slug>/ui/` and `bundle.json` (the same form as a shipped application's, with `api: true` after `stage` when the manifest has an `api`) and prints `fixture <slug> <version>: bundle <id> in dist-fixtures/apps/<slug>`. The folder name must be a folder of `tests/fixtures/apps/` that holds a `module.json`; anything else is refused, naming those there are, before a file is written or the folder of an earlier bundle is cleared. The npm script is the route: `bundle.mts --fixture <folder>` run by hand bundles whatever the compile in `dist-fixtures/build/` holds, which may be older than the page's source. The bundle id is the hash of `ui/` ([the bundle](modules.md#application)), so the same source gives the same id from any folder it is built in.
2. The kit import of a page is rewritten to `./kit/` as a shipped page's is; its prefix is the one of the page's own place (`../../../../../src/app-kit/` for a folder of `tests/fixtures/apps/`, `../../../src/app-kit/` for `modules/app_*`), and each place refuses the other's.
3. `dist-fixtures/` is ignored by git and by the linter, is in no entry of a release, and is named by no Dockerfile. The release's check of the finished tarball (`tarballProblem`) refuses any entry of `dist-fixtures/`, any page of `tests/fixtures/apps/` compiled under `dist/apps-build/`, and, for each test-only application in the tree, its `dist/apps/<slug>/`, its `modules/<id>/`, its `teams/<team>/` and its page compiled under `dist/tests/fixtures/apps/<folder>/`, each as a folder at the release's top (a link or a file of the folder's name counts) and not as words deeper in a path. The list of test-only applications is a required argument of `tarballProblem`; a caller with none passes `[]`. The check is by name, so a shipped application may not take a slug, module id or team of a test-only one, which `tests/unit/apps-fixture-bundle.test.ts` holds. `npm run build` and `npm run build:fixture-app` can be run in either order: the first clears `dist/`, the second `dist-fixtures/build/` and `dist-fixtures/apps/`, and neither writes in the other's.
4. A test-only application's **slug begins `suite-`** (`suite-counter`, `suite-notes`), as its module id (`app_suite_*`), its team (`suite_*`) and its image (`suite-app-*`) do, though its folder is `counter` and `notes` (R248). The website keys what the production site leaves out by slug (`only: 'beta'`), so a shipped application that took `counter` or `notes` would either publish a test page or be hidden; with the prefix no shipped application can (`tests/unit/apps-fixture-bundle.test.ts` holds that a test application's slug begins `suite-` and no application of `modules/` does). A test finds the slug in the manifest (`slugOfTestApp`), not in the folder's name.
5. `tools/stage-e2e/place-test-app.mts <a stage build's copy of the tree> <folder>` (internal: the public export leaves it out, as it does `place-stub.mts`) places the application on a stage build: its module under `modules/<id>/`, its team under `teams/<team>/`, its image and the image's compiled code, and its bundle under `dist/apps/<slug>/`, from the checkout the script runs from, so the stage daemon states the bundle id the website holds. A stage build is a clone of the checkout and holds the image already: an image folder the copy holds that is the checkout's own is left as it is, one that differs is refused. It refuses, before writing anything and in this order: this checkout, by real paths in the case the folder is stored in (`realpathSync.native`, as `place-stub.mts` compares), so a link to it, the checkout given by a link and its path in capitals on a volume that does not tell the cases apart are the same folder; any tree that is not a stage build, which is one that holds the placed stub's own record (a `package.json` beside `modules/`, a `modules/image_generation` whose manifest names that id and holds the hash of the stub's recipe `stage.json`, and no `modules/suite_app_stage`), not a folder that has a file of that name; a folder that is no test-only application; a checkout without the bundle, the image or its compiled code; a bundle that is not the one its `bundle.json` describes (a page changed or removed by hand, one the record does not list, another application's record, an id that is not the hash of the files: each says to build it again); a destination the copy holds already (a link counts, even one that leads nowhere), so a placement never mixes with an earlier one; a destination inside the checkout once links are followed; and one outside the copy (a link in the copy that leads to another tree). It then builds every folder beside the copy's own, under `.placing-test-app`, and renames them into place; a rename that fails removes what was placed and the folders made for it. The script is never run against a tree of this repository, its own checkout included: its tests give it folders of their own.

## Chat, the second application {#chat}

Chat (`docs/plans/chat.md`, Part 3) is built on this page's framework with no change to it: the image [`images/chat`](../../images/chat/image.json) exports its `api` from `src/api.ts` and serves eight operations, `listSessions`, `createSession`, `getSession`, `renameSession`, `deleteSession`, `listMessages`, `stopReply` and the stream `watchChats` at `/updates` (R157), each scoped to `request.user`; its document is `images/chat/openapi.json`, recorded as the one a release holds it to in `openapi.released.json`. Its team is the pack [`chat`](modules-chat.md), one member whose recipe names this API's member, and its page is the application [`app_chat`](modules-app-chat.md), which calls the API only through `host.api` and sends a person's words only through `host.say`. It keeps each person's chats in its persisted `/workspace` and saves after every change ([saving](#saving)), and erases a person or one chat with the two generic operations ([erasing](#erasing)). Its scripted twin for the website's stage suite is [`suite_app_chat`](modules-suite-app-chat.md). Since its release task (T28) emptied the list of what is held back, a release and the public export carry it.

## Writing another application {#second}

1. **The files** of [the table](#files): a test-only application is a folder `tests/fixtures/apps/<name>/` and an image `images/suite-app-<name>/`, copied from Counter's and renamed; `application.api` `{ member, major: 1 }` and `contract.minMinor` 5 are in the manifest, and the member's recipe is `team/<member>.json`.
2. **The image.** Write `images/suite-app-<name>/src/api.ts` (routes, shapes, `ApiError`s; every query limited to `request.user`; every write ending in `await context.saveState()`) and pass its `api` to `serveAgent` in `src/main.ts`. Counter's `images/suite-app-counter/src/main.ts` is the template for the rest of that file (the client and its bounds, `serveAgent`'s options, the stop, the log); its `handler` is Counter's scripted reply, and a real image writes its own. The persisted folder is `/workspace`, unless a test that runs the image as a child process names another in `SUITE_APP_WORKSPACE` (`images/suite-app-counter/src/counter.ts`). Give the member's recipe `"persist": ["workspace"]` if it writes.
3. **The document:** `npm run api:check -- --write`, and commit `openapi.json` with the code.
4. **The page** after Counter's ([the page](#page)): one state and one `render()`, `host.api` for every call, `say(…, { start: true })` for the first prompt, and the run read as [above](#host).
5. **The tests of the API, with two people at once.** `AppsWorld` (`tests/helpers/apps-world.ts`) puts the application in a real daemon: `AppsWorld.make(agents, [app])` with `agents` from `buildAgents([imageOfTestApp(app)])` (`tests/helpers/agent-process-build.ts`, `tests/helpers/test-apps.ts`), then `world.start()`; `world.keyOf(app)` is the Mac's person and `world.keyOf(app, user)` another, stated through the relay's credential; `world.call(app, key, method, path, { query?, body? })`, `world.stream(app, key, path, after?)`, `world.say`, `world.run`, `world.stopTeam`, `world.restart()` and `world.timers.fire(ms)` are what a page does, and `world.runtime.signal(container, 'SIGKILL')` kills a member's process. `tests/integration/apps-api.test.ts` is the pattern. Its generic cases are written once for every `Kit` of `KITS` (a kit needs the application's scripted `reply` and an `erase` route): add a kit there, or copy that file's set-up (`beforeAll`, `afterEach`) into a file of your own. The application's own store is tested by `tests/unit/suite-app-<name>.test.ts`, as Counter's is, and its page by a DOM test and a browser case ([the page](#page)).
6. **Hand-kept lists.** Four name today's test-only applications and fail when a third exists: the two lists of `tests/unit/test-apps.test.ts` (the applications and their images), the images of `tests/unit/definitions.test.ts` and the Dockerfiles of `tests/unit/dependencies.test.ts`. Add the new application to each. The names guard needs no change.
7. **Before a release** ([releasing](#release)): a test-only application needs nothing, and the records `--record` writes for `images/suite-*` are not committed. A shipped one is recorded with `npm run api:check -- --record`.
