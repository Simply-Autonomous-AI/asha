---
title: Transcripts
description: The channels' full-text transcripts under logs/transcripts — every message, model exchange and module call whole, redacted of every secret the harness holds, cut per field, rotated daily, kept 14 days, capped, and cleared by a reset or a per-user erase.
---

# Transcripts

The daemon writes everything that happens on a channel, in full, to a transcript under `logs/transcripts/`. That covers every message, every model call it brokers (what the model was asked, what it thought, what it answered) and every module or plugin call (its arguments and its result). A failed turn can be read back and fixed from there. `logs/daemon.jsonl` stays free of message text by design ([logs](index.md#logs)); the transcript is where the text is (`docs/plans/archive/inspectable-logs.md`).

<div class="facts"><span>verified 2026-11-05</span><span><span class="badge built">built</span> 2026-11-05</span><span>tests: <code>tests/unit/transcripts.test.ts</code>, <code>tests/unit/transcripts-thread.test.ts</code>, <code>tests/unit/cli-transcript.test.ts</code>, <code>tests/integration/daemon.test.ts</code></span><span>code: <a href="../../src/daemon/transcripts/index.ts"><code>src/daemon/transcripts/</code></a></span></div>

> [!SUMMARY]
> - One file per channel and UTC day, `logs/transcripts/<channel>/<YYYY-MM-DD>.jsonl`, one JSON object per line, `0600` in `0700` folders.
> - Every string is redacted of every secret the harness holds before it is written; a field over 256 KiB is cut with a marker naming its full length.
> - Kept 14 days; at most 128 MiB a file and 1 GiB in all, any line refused past a cap said by `log.transcript_capped`.
> - `--list-state` lists each channel's transcript; `--reset-state all` and `channel=` remove it; `user=` erases that user's lines.
> - An agent erases one user's one thread with `context.eraseThread(user, thread)`: every line of it, of the four types a conversation writes, goes from every day file of its channel, and nothing else does; the persisted agents' records of unsaved messages and what the applications remember of it go with them ([below](#thread)).
> - [`asha --transcript`](../cli/index.md#transcript) prints one turn by turn; `jq` reads the files as they are.

## The files {#files}

`TranscriptWriter` in [`src/daemon/transcripts/index.ts`](../../src/daemon/transcripts/index.ts) appends each line synchronously, in the daemon's one thread, to `logs/transcripts/<channel>/<UTC day>.jsonl`. The day is read once per write, so a system prompt and the exchange that references it always land in the same file. The writer makes each folder `0700`, or sets it so, before every write into it, and creates each file `0600`. An existing file is set to `0600` at its first write in a run. At that first write, a file whose last byte is not a line feed (a crash cut its last line) is first ended with one, so the next line starts on its own. The channels are the folders of `logs/transcripts/`: a file beside them, such as a Finder `.DS_Store`, is no channel, and the writer, the listing, a reset and an erase pass over it.

Every line begins `ts` (the write's time, ISO 8601 UTC), `run` (the daemon run's id, `daemon.started`'s `runId`) and `type`. The types:

| `type` | Written when | Its fields after `ts`, `run`, `type` |
|---|---|---|
| `message` | any message is posted on the channel: an input with its attachments, a consult's question, answer or gather, a status (a pass with its reason, a presence status), an output with its returned files | the message flattened, its own fields in the channel's order: `id`, `channel`, `user`, `at`, `conversation`, `from`, `to`, `kind`, `text`, then whichever of `call` (whole, a gather's `context`, `requests` and `answers` included), `topic`, `asks`, `files`, `thread` (the conversation's label, when its application gave one), `redelivered`, `approved`, `restarted`, `failure` it has; each attachment `{name, path, size, sha256}`; a presence status has `conversation: null` and no `user` |
| `agent_joined`, `agent_left` | an agent joins or leaves | `channel`, `agent`; a leave also `detail` |
| `conversation_ended` | the harness ends a conversation (a budget exceeded, …) | `channel`, `conversation`, `user`, `thread` (the conversation's, when it has one), `reason`, `detail` |
| `system_prompt` | the first time in a run that a file is to reference a (`user`, prompt) | `channel`, `user`, `sha256` (of the prompt's UTF-8), `text` |
| `model_exchange` | a brokered chat call ends, answered or failed | `channel`, `conversation`, `user`, `thread` (when the conversation has one), `handle`, `recipe`, `model`, `call` (the `asha.chat` span id), `request`, `response`, `tokens` `{prompt, completion, cached}` (null where the stream did not get that far), `ms` |
| `module_call` | a module's tool or a plugin's command call ends | `channel`, `conversation`, `user`, `thread` (when the conversation has one), `handle`, `call` (the `tool_start` id), `module`, `tool`, `kind` (`tool` or `command`), `consequential`, `arguments`, `outcome` (`ok`, the failure's reason, or `internal` for a throw), then `result` or `detail`, and `durationMs` |

A model exchange's `request` is `{messages, tools, maxTokens}`, plus `requireToolCall` and `images` (the `/channel` paths) when set. Each message is written as the agent sent it, except that a `system` message is written `{role: "system", prompt: <sha256>}`: its text is in the `system_prompt` line before it in the same file. `tools` lists the offered tools' names, in order. An ok `response` is `{ok: true, text, thinking, toolCalls, finishReason}`, and a failed one `{ok: false, reason, detail, text, thinking, toolArgs, finishReason}`, where `text`, `thinking` and `toolArgs` (`[{name, arguments}]`, each call's raw argument text) are what streamed before the failure. `finishReason` is llama-server's, or null. `thinking` joins, with a blank line between non-empty parts, the streamed `reasoning_content` and what the text itself thinks: text before a leading `</think>` that has no opening, each `<think>…</think>` block, and text after a `<think>` never closed. `text` is written unchanged. A request refused before any model is called (400) is not an exchange and writes no line.

```
jq -c 'select(.type=="model_exchange" and .response.ok==false)' ~/.simplyautonomous/harness/logs/transcripts/main/*.jsonl
jq -r 'select(.conversation=="<id>") | .type' ~/.simplyautonomous/harness/logs/transcripts/main/2026-11-05.jsonl
```

## Redaction, cuts and binary {#redaction}

Before a line is written, every occurrence of each secret in every string and key is replaced by `[redacted]`, and so is each secret's JSON-escaped form, which is how it appears inside a string that holds JSON text. The secrets are: the control credential; this run's model-server key, once made; every run token the supervisor issued in this run, to an online or an exited agent; and every module secret under `ASHA_HOME/secrets/`. Module secrets are read again whenever that folder's modification time (nanoseconds) changes, which every write to the store causes, the CLI's `--set-secret` included. Every non-empty value counts, however short. No line type carries an HTTP header, so `Authorization: Bearer …` appears only where a message quotes one, and the value there is one of these secrets. A line whose secrets cannot be read is not written (`log.transcript_write_failed`).

Redaction comes first. Next, in a `module_call`'s `arguments`, `result` and `detail` only, a binary string becomes `{"binary": {"bytes": <UTF-8 length>, "sha256": <hex>}}`. A string counts as binary if it starts `data:` and holds `;base64,`, or holds a control character other than tab, line feed, vertical tab, form feed or carriage return. Last, any other string over 262,144 UTF-8 bytes is cut at a whole character and given ` [transcript cut: <N> bytes in full]`, `<N>` being the redacted string's full length. A value nested more than 64 deep is written as `[transcript cut: nested deeper than 64]`. A file a module writes is named by the path its result gives, with its sha256 where the module gives one (`image_generation`'s `image_sha256`), and again by `sha256` when it is returned to the user.

## Bounds {#bounds}

| Bound | Value | Past it |
|---|---|---|
| Retention | 14 days | At the daemon's start and at each day's first write, every day file dated before today less 14 days is deleted, and a channel folder left empty is removed; a deletion that fails is `log.transcript_retention_failed` (`file`, `error`), and writing goes on |
| A field | 262,144 bytes | cut with its marker ([above](#redaction)) |
| A file | 128 MiB (134,217,728 bytes) | the line is not written |
| All transcripts | 1 GiB (1,073,741,824 bytes), measured when first needed and again after a reset or an erase | the line is not written |

No line is dropped silently. The first line refused for a (channel, day, scope) logs warn `log.transcript_capped` with `channel`, `date`, `scope` (`file` or `total`) and `capBytes`. At the day's roll, and when the daemon stops, a second warn `log.transcript_capped` gives `channel`, `date`, `scope` and `dropped` (the count). A single busy channel can fill the total and so refuse every channel's lines until the retention frees space. That is accepted, and the record says so. An append that fails is `log.transcript_write_failed` (`channel`, `file`, `error`). No failure record carries a user or any text.

## Reset and erase {#reset}

A transcript belongs to its channel, as its board and files do (`docs/plans/archive/inspectable-logs.md` R6).

| Command | What it clears |
|---|---|
| `--list-state` | nothing; lists `channel <c> transcript <bytes> <savedAt>` per channel with a day file (`savedAt` the newest file's time) |
| `--reset-state all` | `logs/transcripts/` whole |
| `--reset-state channel=<c>` | `logs/transcripts/<c>/` |
| `--reset-state channel=<c> name=<n> [team=<t>]` | no transcript |
| `--reset-state channel=<c> [name=<n> [team=<t>]] user=<u>` | from every file of `<c>`, every line whose `user` is `<u>` (messages, system prompts, model exchanges, module calls, ended conversations) and every line that does not parse; joins, leaves, presence statuses and other users' lines are kept |

A reset that names a channel with agents online on it is refused `online`, as for its board. The erase rewrites each file `0600` by create-and-rename. It streams `transcript_erased` (`channel`, `lines`, `bytes`) after the memory's events and before `erase_done`, and logs `state.transcript_erased` (`channel`, `lines`, `bytes`, no user). A rewrite that fails ends the stream with its `error` event. With no daemon, the CLI does the reset on the files under `daemon.lock`. Every writer and archive operation but the [erase of a thread](#thread) is synchronous, so none interleaves with another: a line posted while an erase runs is appended after its rename.

## Erasing one thread {#thread}

*Since 2026-12-16* (`docs/plans/chat.md` step 11, design 5.13; R14, R53 to R55). An application that keeps a person's data may label each conversation it starts with a `thread` ([`POST /v1/conversations`](index.md#apis), [the thread](channel.md#messages)); every line the conversation writes carries it, so one thread of one person can be erased and no other: `thread` is on all four line types (`message`, `model_exchange`, `module_call`, `conversation_ended`), taken from the conversation, and a line written before this step, or by a model or tool call outside any conversation, has none and is never matched.

`TranscriptArchive.eraseThread(channel, user, thread, open?)` removes from every day file of the channel exactly the lines that parse as JSON and whose `user` and `thread` are these, and the `system_prompt` lines of that user that no line left in the file refers to. Kept as they were, byte for byte: the same thread id of another user, any line with no `thread`, a line that is not JSON, a torn last line (it is not given a line feed), joins and leaves, and a line that holds the thread's id only inside a message's text. It answers a promise of `{lines, bytes}`. Each day file is read, filtered and replaced (create-and-rename, `0600`) in one turn of the event loop, so no line written to it meanwhile is lost, and the loop is given its turn (`setImmediate`) between files, the daemon being busy serving meanwhile; a file that is gone when it is read has nothing left to erase and is not a failure (ENOENT on the read alone; every other error is one); a file that cannot be read or replaced is left as it was, the others are done, and `ThreadEraseFailed` (the number of files, the number failed, the lines and bytes erased) is thrown after, each failure logged as `log.transcript_erase_failed` (`channel`, `file`, `error`, never the thread or the user). Measured on a full 128 MiB day file (134.2 million bytes): 0.20 to 0.27 s when its lines are 3 KB and 0.63 to 0.92 s when they are 300 bytes and each names the thread, which is the worst case (every line parsed); a line that does not hold the thread's id is not parsed for the match. A line is parsed to decide it and what it decided is all that is kept of it, never the parsed line: the peak resident memory of that erase, measured in a fresh process over the same file, fell from 876 to 599 MiB (300-byte lines) and from 735 to 484 MiB (3 KB lines), the process at 97 to 103 MiB before it.

An erased thread stays erased (R53). The writer keeps the ids of the conversations it erased (the `open` ones the channel holds of that user and thread, named before the first file is read, and every one found in a file) and writes no later line of theirs: a late answer, a model call, a tool call, the conversation's end. The newest 1,000 are kept; ids are never reused. A new message to the same thread is a new conversation, and is written; so is a conversation that begins while the erase runs, which the erase passes over in the files it has not yet reached. After each file is replaced — or its replace ended in an error, which may be after the swap — the writer forgets which system prompts it wrote to the channel's day file and its size, so the next model exchange writes its prompt again.

The agent asks with `context.eraseThread(user, thread)` (`POST /agent/v1/channel/erase-thread`, [the agent API](index.md#apis); `AgentSupervisor.eraseThread`; [what an application does with it](application-api.md#erasing)): allowed only while it holds a delivery in a conversation of that user, or an API call or stream for that user (`ApiCalls.usersOf`), and only for its own channel; otherwise 403 and nothing is read. It erases, all begun in the turn the request is accepted so that what began after it is not of it (R63), and answers once all are done (R61): the user's inputs of that thread from the record of unsaved messages (`pending.json`) of every persisted agent of the channel, online or not, and from what an online agent's launch was about to re-send ([unsaved messages](channel.md#persisted)); what the daemon keeps in memory of the thread — the application's prompts not sent that it shows its person for an hour (`HeldPrompts.forgetThread`, a prompt still held for its team to start is a send not yet made and stays) and the input of a re-sent conversation the channel keeps (`Channel.forgetThread`); and the transcripts, the conversations the channel holds of the thread named in that same turn. A message sent after the request was accepted, in the same thread, is a new conversation: its entry, its re-send after a restart and its lines in the transcripts stay. The pages' sends by their key (`Sends`) are not forgotten (R64): each holds the SHA-256 of a text and the message without it, no text, and forgetting one would let a page's repeat of its send post the erased message again. A record or a file that cannot be erased is told after the others are done, as `ThreadEraseIncomplete` for a record (with the files failed beside it, if any) or `ThreadEraseFailed` for files alone, both 500 `erase_failed`; repeating the erase finishes it. It logs `state.thread_erased` (`channel`, `lines`, `bytes`, `pending`, `prompts`, `resent`: counts), `state.pending_erase_failed` (`identity`, `error`) or `state.erase_thread_refused` (`channel`), never the thread or the user. It removes nothing the agent keeps itself: what an agent copied of the thread into its memory, its workspace, its notes or the blackboard, a file, a log or another thread is its own to remove (the SDK's text says so). What it leaves in the daemon, and why: a delivery of the thread already queued for an agent, or in an agent's hand, is delivered once as it was (a live delivery, kept nowhere after it); a prompt still held for its team to start; the model gateway's, the API calls' and streams' state, which hold no text; and the logs, which never hold one.

## Not covered {#limits}

- The agent's own log (`logs/agents/<container>.log`) and anything an agent does inside its container without a brokered call.
- The control API's own requests, and a request refused before its model call or module call.
- Encryption at rest: the files are `0600` under the home, like `daemon.json`.
