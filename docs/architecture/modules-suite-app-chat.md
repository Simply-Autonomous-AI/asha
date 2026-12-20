---
title: Module · suite_app_chat
description: The stage suite's scripted twin of Chat, test-only and never shipped — Chat's own answering loop, store and API on a scripted model and a scripted search, so that a browser test of the deployed website proves the whole path with real code, the same answers each time and no model or search cost; its words, its scripted tools, what is real and what is not, its placement over the chat pack, and the commands that build and start it, which are the studio's.
---

# suite_app_chat

The test-only team pack and image of Chat's stage flows (`docs/plans/chat.md`, part 3 tasks, T20; R78): the team the stage suite launches through the Chat application in place of the real one. Its image, `images/suite-app-chat`, runs **Chat's own answering loop, store and routes** and replaces only the two things in them that cost something, the language model and the web search, by a script that gives the same answer every time. Like every `modules/suite_*` folder and `images/suite-*` image it is in no release; a test holds that ([`suite-app-chat.test.ts`](../../tests/unit/suite-app-chat.test.ts)).

<div class="facts"><span>verified 2026-12-16 against the source</span><span><span class="badge built">built</span> 2026-12-16 (<code>docs/plans/chat.md</code>, Part 3, task T20)</span><span>code: <code>images/suite-app-chat/</code>, <code>modules/suite_app_chat/</code>, <code>tools/stage-e2e/place-twin.mts</code></span><span>tests: <code>suite-app-chat.test.ts</code>, <code>suite-app-chat-tree.test.ts</code>, <code>suite-app-chat-built.test.ts</code>, <code>place-twin.test.ts</code></span></div>

> [!SUMMARY]
> - **What is real.** The loop (`answer`, [`images/chat/src/answer.ts`](../../images/chat/src/answer.ts)) with its store, its live replies, its budgets and its checks of citations and links; the API (`api`, `images/chat/src/api.ts`) served through the SDK's `serveApi`; the harness client and its bounds; the erase mode. The twin imports them from the Chat image, which its `image.json` `includes`: the build stages `images/chat`'s compiled code beside the twin's own.
> - **What a browser case on the staging site can hold.** The script is inside the agent, so the daemon sees no model call and no tool call, and emits none of the `model_start`, `model_delta`, `model_done`, `tool_start` and `tool_done` events from which the page draws a reply as it is written and its "searching" state. A browser case against the twin therefore holds the finished reply, its cards and its sources, and not the live words; those are proved on the real server with a scripted model behind the daemon (T21, T23) and by the shared host cases.
> - **What is scripted.** The model (`context.streamChat`) and the tools' search and read (`context.tools`), in [`script.ts`](../../images/suite-app-chat/src/script.ts): pure, with no clock and no chance. The same prompt gets the same words each time; the ids and times of the saved rows are Chat's own, real ones.
> - **Which words.** By the last user message's words, whole and in any case, the first that holds wins: `fail`, then `search`, then `slow`; any other prompt, empty or unknown, gets the plain answer `a b c` ([the script](#script)). The note the real loop puts after the person's words, when they were sent ([Chat's pack](modules-chat.md#sent-note)), holds none of the three words alone, so the person's words alone decide (*since 2026-12-19*).
> - **Cost.** None: its recipe names no model, no ladder and no module, and the placement refuses a twin whose recipe does. Nothing here reads an environment variable that could make it call a model.
> - **Never mistaken for the real thing.** A `TeamPack` with no application, in a folder that is no application's; in no release and no list of applications a person sees; the public export carries it as it carries the stage's stub ([never mistaken](#never)). It is not Chat's application: the page, `app_chat`, is the real one, and only its team is replaced, in the stage build's own copy of the tree.
> - **Placed** by `tools/stage-e2e/place-twin.mts` over `modules/chat` in a copy of the tree, as the stage build's stub is over `modules/image_generation` ([placement](#placement)).
> - **Built and started by the studio, not by tests.** No test here builds an image or starts a container ([the studio's commands](#studio)).

## The script {#script}

The model is told every request the loop makes; the script looks at the **last user message** of it (the earlier ones are history) and at whether the request ends in a tool result (the loop's second round of a search).

| The prompt holds the word | First round | Tool | Last round |
|---|---|---|---|
| `fail` (any case, whole word) | no words, one call: `tavily__search`, query `scripted search that fails` | refused `{"error":"module_unavailable"}`: a failed search card, `ok: false` | `The search failed, so nothing from the web can be cited.` |
| else `search` | no words, one call: `tavily__search`, query `scripted search` | two results (below) | `Alpha comes first [1] and beta comes second [2].`, told in two pieces |
| else `slow` | `a` at once, then a wait of 60,000 ms that a stop ends | — | ` b` and ` c` after the wait, the reply `a b c`; stopped in the wait, the reply is `a` and its state `stopped` |
| none of these (including an unknown prompt) | `a b c`, told in three pieces: `a`, ` b`, ` c` | — | — |

A word is a whole word: `research`, `searching`, `failure` and `slowly` hold none. The two scripted results, the loop numbers `[1]` and `[2]` as it numbers any: **Scripted source one**, `https://one.example/scripted-one`, excerpt `Alpha comes first.`, and **Scripted source two**, `https://two.example/scripted-two`, excerpt `Beta comes second.`. A search card reads `scripted search`, two results from two sites. A request the script cannot place (no user message, a tool result for a prompt that makes no call, a refusal where two pages were expected and the reverse) throws, so the loop ends the reply failed with its own words: a mismatch is a defect, never a quiet answer.

The scripted tools answer in the forms of the Tavily module's `search` and `extract` and by their wire names, each result within the 8 KiB one result may be: `tavily__search` takes `query` (and an optional `max_results`) and answers `{query, results: [{title, url, content}]}`; `tavily__extract` takes 1 to 5 `urls` and answers `{pages: [{url, text}], failed: [{url, reason}]}`, reading the two scripted pages and failing any other address, each address as it was asked. Bad arguments are `{"error":"invalid_arguments"}`, another tool `{"error":"unknown_tool"}`. Their definitions are the module's own parameters, which a test reads from `modules/tavily/module.json`.

**What the script keeps.** The last `64` requests the model was sent, as they were sent (copies), and, for each request, one log line in the agent's log: `twin.request` with `request` (its number in the process), `conversation` (the id of the conversation the delivery's message started), `chat` (the application's id of the chat it is in, or null for a message with none), `messages`, `roles` (`system,user,assistant,user`) and `tools` (whether tools were offered), and no word of any message and no person. The stage suite reads from the agent's log file on the stage machine (there is no route for it) that a second prompt was sent the first: the lines of one `chat` show the second's request with four messages, `system,user,assistant,user`, and the lines of two chats are told apart by it.

## What the twin gives the loop {#loop}

`ioOf` (the loop's own, for a real model) refuses a model whose window is not at least `maxTokens` plus 90,112 tokens. The scripted member has no model, so the SDK gives its context no window; the twin gives the loop one of its own, `TWIN_CONTEXT_SIZE` (98,304 tokens since 2026-12-18, 114,688 before), which is the `serve.contextSize` of the model Chat's own recipe runs (the one rung of its ladder, `qwen3.8-27b-q4_k_m`, R263), because the loop sizes the history it sends by it and which turns of a long chat are left out is then the real one; a test reads the recipe's from where the daemon takes it (the catalogue entry of the model the team `chat`'s recipe names, or of the rungs of the ladder it names, which must share one window), so that a change of Chat's model moves it, and a recipe that names no catalogue model fails there loudly. It refuses a recipe whose `maxTokens` it could not hold, as `ioOf` does. The rest of the loop's means, `post`, `erase`, the prompt and `maxTokens`, are the context's. The loop's own `now` and `newId`, its store and its live replies are Chat's (`chatDeps`): a fixed clock would break the order of the chat list.

`runTwin` (`twin.ts`) is, in its serving, a copy of Chat's `runAgent`, which is private to it, with the script's handler: a test holds the two texts equal but for the handler's line, and the three constants equal, so that the twin cannot drift from Chat's client, bounds, name and routes. It is a copy and not a seam in Chat's `run.ts` because `images/chat/` is the answering loop's, whose files the twin changes none of: a `serve(handler)` there would be a change to the loop made from here. Each delivery's script is told whose it is (`sourceOf`: the message's conversation and chat), for the log line. Run as `erase-user --channel <c> --user <u>` it is Chat's own erase mode, called through `runChat`.

## The pack and its placement {#placement}

`modules/suite_app_chat/` is a team of one member, `chat`, whose recipe (`chat.json`, id `chat`) runs the image `suite-app-chat` and has Chat's own start bound, temperature, empty `tools`, persisted `workspace` and `maxTokens`; it holds no key but the ones the placement lists (below), and its `tools` and `modules` are empty. Its `messageTimeoutMs` is 300,000: above its longest turn, the slow reply's one minute. No file of the pack names the real application.

`tools/stage-e2e/place-twin.mts` (internal: the public export leaves it out) is run on a stage build's copy of the tree, from the checkout's own script. It refuses, in this order and before it writes anything: a tree that is the checkout it runs from, by native real paths, so that a link, a slash, a `..` and, on a volume that does not tell the cases apart (APFS, a Mac's default), another case are the same tree (`place-stub.mts` compares the same way, through the same function; the copy's own script refuses itself); a tree in which the stage stub is not placed (`place-stub.mts` has not run in it, or `modules/suite_app_stage` is still there), which is no stage build's copy, so that no whole tree, another checkout included, is placed in; a copy with no twin or no `modules/chat`; a `modules` folder, a pack folder or a file of the twin that is a link, which a write would go through; and a twin that could cost. It builds the new pack beside the old (`modules/.placing-chat`), sets the old pack aside by a rename (`.replaced-chat`, in the copy's root), renames the new pack into its place, and only then removes the twin's folder and the old pack. The good copy is kept until the old pack is out of the way: a rename that fails puts the old pack back and says so (`could not set the real pack aside … is as it was`, `could not move the twin into place … the real pack is back … whole`, and, if even that cannot be done, where both copies are); a removal that fails after the twin is in place says where the remains are. The pack it writes has the team's id `chat`, the manifest's id `chat`, no `app`, and `files` hashed again over the rewritten bytes. The Chat application's manifest, which names the team `chat` and its member `chat`, is untouched; a test loads the placed copy as the daemon loads a team and finds that team and member.

What a twin may hold is a list, not a list of what it may not, and the placement reads all three of its files. The folder holds `chat.json`, `module.json` and `team.json` and nothing else. The recipe holds only `id`, `image`, `description`, `prompt`, `startupTimeoutMs`, `messageTimeoutMs`, `chat`, `tools`, `modules`, `persist` and `maxTokens`, with `tools` and `modules` only empty, `image` only `suite-app-chat` and `chat` only a `temperature`. The team holds only `id`, `description`, `entry` and `members`, and its members are the one, `chat`, on `chat.json`, entered at `chat`. The manifest's `hosts`, `secrets`, `commands` and `python` are empty. Any other is refused, naming it and the list, so that no edit of the twin can make a stage run spend. The committed recipe holds exactly the recipe's keys.

```
node --experimental-strip-types --disable-warning=ExperimentalWarning --import ./tools/demos/register.mjs \
  tools/stage-e2e/place-twin.mts <copy of the tree>
```

Run from the checkout's root, with the checkout's own script, after `place-stub.mts` has run in the copy.

It says `placed suite_app_chat as chat: 2 files`, and the stage build's own copy is then what a daemon launches.

## What the stage suite drives {#flows}

| Case | Prompt | What the twin guarantees |
|---|---|---|
| 1, a prompt to a stopped team | one with no word of the script | the finished answer `a b c`, exactly (the live words are not the twin's: see above) |
| 2, a search with numbered citations | one with `search` | `Alpha comes first [1] and beta comes second [2].`; a search card of two results, two sources, each linking to the address the search gave (not the live "searching" state) |
| 3, a second prompt | any prompt after the first, in the same chat | the model was sent the first prompt and its answer: the `twin.request` line of that chat's second request is `messages: 4`, `roles: system,user,assistant,user` |
| the failed search | one with `fail` | a failed search card, and `The search failed, so nothing from the web can be cited.` |
| 7, the same by the relay and the direct path | the same prompt by each | the same words, sources and cards; their ids and times differ |
| a stop | one with `slow` | `a` first, then nothing until the stop (reply `stopped`, text `a`) or a minute (`a b c`); the agent answers one delivery at a time, as Chat's does, so a held reply holds the next prompt, and a case that starts one ends it with a stop |

## Commands for the studio {#studio}

Nothing in this change builds an image or starts a container, and no test does. These do, and are the studio's:

1. `npm run build`, in the stage build's copy of the tree: compiles `dist/images/suite-app-chat`, `dist/images/chat`, `dist/src/shared` and `dist/src/agent-sdk`, and the agent packages (a clean install of the lockfile, which reaches the network). The first launch fails naming a missing folder if it was not run.
2. The `place-stub.mts` command, then the `place-twin.mts` command above, on that copy, after the build and before the daemon starts from it.
3. The daemon, started from that copy: the first launch of the Chat application's team stages the image's context (the twin's compiled folder, Chat's, the SDK's and the shared code, with the manifest and Dockerfile) and the daemon itself runs `docker build --network=none … --tag <repository>:<digest> <staged context>` (pulling the base `node:24-alpine`, pinned in the Dockerfile) and then starts the agent container (`src/daemon/container-runtime/index.ts`). This is what the stage suite does for the stub (`npm run e2e:stage`), and the one thing no test of this repository has run for the twin: the staging by `includes` and the container's start are unproved until it has.

## Never mistaken for the real thing {#never}

Each is held by a test in `suite-app-chat.test.ts`: the twin is in no release (a release's test-only globs, `images/suite-*` and `modules/suite_*`, leave out its image and pack, and its placer and tests are in no folder a release archives; a finished tarball that held any is refused) and no list of applications (a `TeamPack` with no `application`, in a folder that does not begin `app_`; the daemon's own loader lists the same applications with the twin in its tree as without). The public export carries it as it carries the stage's stub: its image, pack and tests, all but its placer (`tools/stage-e2e/` is internal), the placer's test, `suite-app-chat-tree.test.ts` and its helper (ruling R218). And `suite-app-chat-tree.test.ts` holds that an image's imports of another image's files are named in its `includes`, and that an included image includes none.

## Tests {#tests}

- [`suite-app-chat.test.ts`](../../tests/unit/suite-app-chat.test.ts): the script's words and tools; the twin's window; the turns through the real loop over the real store (a plain prompt, a search, a failed search, a second prompt, an unknown prompt, two people at once, a slow reply stopped by `Live.stop` and one let run); that the script reads no clock and draws no chance (shown on planted sources); the image's manifest, Dockerfile and entry; the pack; the holds above.
- [`suite-app-chat-built.test.ts`](../../tests/unit/suite-app-chat-built.test.ts): the twin compiled as the build compiles it and run by plain `node`.
- `suite-app-chat-tree.test.ts` and `place-twin.test.ts`, internal tests the public export leaves out: the placement, in copies of the real packs.
