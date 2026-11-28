---
title: Transcripts
description: The channels' full-text transcripts under logs/transcripts — every message, model exchange and module call whole, redacted of every secret the harness holds, cut per field, rotated daily, kept 14 days, capped, and cleared by a reset or a per-user erase.
---

# Transcripts

The daemon writes everything that happens on a channel, in full, to a transcript under `logs/transcripts/`. That covers every message, every model call it brokers (what the model was asked, what it thought, what it answered) and every module or plugin call (its arguments and its result). A failed turn can be read back and fixed from there. `logs/daemon.jsonl` stays free of message text by design ([logs](index.md#logs)); the transcript is where the text is (`docs/plans/archive/inspectable-logs.md`).

<div class="facts"><span>verified 2026-11-05</span><span><span class="badge built">built</span> 2026-11-05</span><span>tests: <code>tests/unit/transcripts.test.ts</code>, <code>tests/unit/cli-transcript.test.ts</code>, <code>tests/integration/daemon.test.ts</code></span><span>code: <a href="../../src/daemon/transcripts/index.ts"><code>src/daemon/transcripts/</code></a></span></div>

> [!SUMMARY]
> - One file per channel and UTC day, `logs/transcripts/<channel>/<YYYY-MM-DD>.jsonl`, one JSON object per line, `0600` in `0700` folders.
> - Every string is redacted of every secret the harness holds before it is written; a field over 256 KiB is cut with a marker naming its full length.
> - Kept 14 days; at most 128 MiB a file and 1 GiB in all, any line refused past a cap said by `log.transcript_capped`.
> - `--list-state` lists each channel's transcript; `--reset-state all` and `channel=` remove it; `user=` erases that user's lines.
> - [`asha --transcript`](../cli/index.md#transcript) prints one turn by turn; `jq` reads the files as they are.

## The files {#files}

`TranscriptWriter` in [`src/daemon/transcripts/index.ts`](../../src/daemon/transcripts/index.ts) appends each line synchronously, in the daemon's one thread, to `logs/transcripts/<channel>/<UTC day>.jsonl`. The day is read once per write, so a system prompt and the exchange that references it always land in the same file. The writer makes each folder `0700`, or sets it so, before every write into it, and creates each file `0600`. An existing file is set to `0600` at its first write in a run. At that first write, a file whose last byte is not a line feed (a crash cut its last line) is first ended with one, so the next line starts on its own. The channels are the folders of `logs/transcripts/`: a file beside them, such as a Finder `.DS_Store`, is no channel, and the writer, the listing, a reset and an erase pass over it.

Every line begins `ts` (the write's time, ISO 8601 UTC), `run` (the daemon run's id, `daemon.started`'s `runId`) and `type`. The types:

| `type` | Written when | Its fields after `ts`, `run`, `type` |
|---|---|---|
| `message` | any message is posted on the channel: an input with its attachments, a consult's question, answer or gather, a status (a pass with its reason, a presence status), an output with its returned files | the message flattened, its own fields in the channel's order: `id`, `channel`, `user`, `at`, `conversation`, `from`, `to`, `kind`, `text`, then whichever of `call` (whole, a gather's `context`, `requests` and `answers` included), `topic`, `asks`, `files`, `redelivered`, `approved`, `restarted`, `failure` it has; each attachment `{name, path, size, sha256}`; a presence status has `conversation: null` and no `user` |
| `agent_joined`, `agent_left` | an agent joins or leaves | `channel`, `agent`; a leave also `detail` |
| `conversation_ended` | the harness ends a conversation (a budget exceeded, …) | `channel`, `conversation`, `user`, `reason`, `detail` |
| `system_prompt` | the first time in a run that a file is to reference a (`user`, prompt) | `channel`, `user`, `sha256` (of the prompt's UTF-8), `text` |
| `model_exchange` | a brokered chat call ends, answered or failed | `channel`, `conversation`, `user`, `handle`, `recipe`, `model`, `call` (the `asha.chat` span id), `request`, `response`, `tokens` `{prompt, completion, cached}` (null where the stream did not get that far), `ms` |
| `module_call` | a module's tool or a plugin's command call ends | `channel`, `conversation`, `user`, `handle`, `call` (the `tool_start` id), `module`, `tool`, `kind` (`tool` or `command`), `consequential`, `arguments`, `outcome` (`ok`, the failure's reason, or `internal` for a throw), then `result` or `detail`, and `durationMs` |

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

A reset that names a channel with agents online on it is refused `online`, as for its board. The erase rewrites each file `0600` by create-and-rename. It streams `transcript_erased` (`channel`, `lines`, `bytes`) after the memory's events and before `erase_done`, and logs `state.transcript_erased` (`channel`, `lines`, `bytes`, no user). A rewrite that fails ends the stream with its `error` event. With no daemon, the CLI does the reset on the files under `daemon.lock`. Every writer and archive operation is synchronous, so none interleaves with another: a line posted while an erase runs is appended after its rename.

## Not covered {#limits}

- The agent's own log (`logs/agents/<container>.log`) and anything an agent does inside its container without a brokered call.
- The control API's own requests, and a request refused before its model call or module call.
- Encryption at rest: the files are `0600` under the home, like `daemon.json`.
