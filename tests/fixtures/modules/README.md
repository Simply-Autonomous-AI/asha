# Fakes for the reference modules' contract suite

Built by hand on 2026-10-01 from the vendors' documented formats, **not recorded from a live call**: no live call has
been made (the Tavily key and the Bedrock credential are the owner's to enter, and the first live run is opt-in,
extension-modules R6 (b), R19). The first live run replaces each with a recording and notes it here (debt D49).

- `tavily-search.json`: a Tavily `POST /search` answer at `search_depth: basic` with `include_usage: true`, from
  https://docs.tavily.com/documentation/api-reference/endpoint/search (read 2026-10-01). Its second result carries
  an injected instruction (A10, A16).
- `tavily-extract.json`: a Tavily `POST /extract` answer at `extract_depth: basic` with `include_usage: true`, built by
  hand on 2026-12-16 from https://docs.tavily.com/documentation/api-reference/endpoint/extract and
  https://docs.tavily.com/documentation/api-credits (read 2026-12-16), **not recorded from a live call**. Its pages are
  listed in an order other than the one asked, as Tavily does not promise one; one page carries an injected instruction
  (A10, A16); one address is under `failed_results`; its `usage.credits` is 0, which the reference says it may be until 5
  pages have been read (D49).
- `bedrock-chat-stream.txt`, `bedrock-tool-stream.txt`: Bedrock Chat Completions streams (server-sent events, the
  OpenAI chunk format, usage in the last chunk with `stream_options.include_usage`), from
  https://docs.aws.amazon.com/bedrock/latest/userguide/inference-chat-completions.html (read 2026-10-01).

- `codepipeline.json`: CodePipeline's `RetryStageExecution` documented sample request and answer, and its documented
  `StageNotRetryableException` printed as the AWS CLI prints a service error (exit 255), from
  https://docs.aws.amazon.com/codepipeline/latest/APIReference/API_RetryStageExecution.html (read 2026-10-02); the
  sample's request headers, which hold an example access key id, are left out. Used by A25's integration test, whose
  fixture plugin answers from it (D49).

- `r38-base-calls.json`: the calls a daemon with no `modules/` makes for a start, a hello-world launch and one
  message (extension-modules A38 (a)), recorded on 2026-10-02 at the plan's base commit `9cd9ac9` (clean, in a
  detached worktree) by [`tests/helpers/unused-path.ts`](../../helpers/unused-path.ts) copied there (sha256
  `5f6cc81590b6b3a788e1b7c5063e85c5ac36d213505657480918d8a09a22e92a`), through a one-test file that wrote `recordUnusedPath()` as JSON. The same steps at
  `cb9a16a` plus this change recorded the same file byte for byte. *Amended 2026-10-03 by `docs/plans/archive/debt-paydown-2.md` R1:* `pruneImages` added after the start's `reclaim` — every daemon start now prunes asha's old image versions, modules used or not; nothing else in the file changed (its gate run at `8b1589c` differed by that one line). *Amended 2026-10-31: the launch chat request's `max_tokens` is 4,096 - `agent-calls` R20 as amended (the 3D-modeler team's whole-source answers truncated at 1,024); the recorded bytes are otherwise the base commit's.* *Amended 2026-11-05 by `docs/plans/archive/host-pack-auto-install.md` R15:* `ensureRunning` added before the launch's `ensureReady` — a launch's memory rule now ensures colima running before it reads the VM, modules used or not (the studio's boot read a stopped VM); nothing else in the file changed. *Amended 2026-11-18 by `docs/plans/archive/film-crew.md` decision 86:* the agent's stop is `drain 2230`, its grace raised with the model-call bound from 70 s; nothing else in the file changed. *Amended 2026-12-19 by the Chat date note's review fixes (`738c32693`): every agent container's start carries `TZ`, the host's time zone (`src/daemon/agents/time-zone.ts`); the record writes it `<host zone>` when it is the zone the daemon computes for this host, since the studio's and a Mac's differ, and any other value as it is; nothing else in the file changed.*
