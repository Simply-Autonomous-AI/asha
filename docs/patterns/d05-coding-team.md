---
title: Coding Team Demo
description: D5 · The coding team on a git repository — you set the team's folder, launch it on the coding ladder's rung, and send one task; the director copies the repository into asha's VM, the analyst profiles it, the tester writes a failing test, the coder makes it pass, two reviewers and the skeptic review the change in up to three rounds, and the result fast-forwards your branch. Its team, how to run it, its message flow and its tests.
---

# D5 · The coding team

**This page demos a product team, not a catalogue pattern**: [the coding team](../architecture/modules-coding-team.md) of [`modules/coding_team/`](../../modules/coding_team/team.json) — a scripted director and six model members, the analyst, tester, coder, code reviewer, test reviewer and skeptic — changing a real git repository in asha's own VM, on the model the `coding` ladder chooses for the machine. Nothing is staged: the profile is the analyst's, the test the tester's, the change the coder's, every finding a reviewer's and every verdict the skeptic's; the director's commands of record decide what passes.

<div class="facts"><span>written 2026-11-27</span><span>status: <span class="badge progress">in progress</span> — the page and its studio file; not yet runnable: the pack is installed (`modules/coding_team/module.json`), but no rung of `ladders/coding.json` has passed the team's eval; for the first version the ladder is DeepSeek V4.1 Flash alone, `deepseek-v4.1-flash-1017-ud-q4_k_xl`, which needs a 512 GiB machine (`docs/plans/coding-team.md` R31, step 12, Answered 62; `docs/plans/model-ladder.md` Answered 37)</span><span>studio only: <code>npm run eval:studio -- d05</code></span><span>team: <a href="../../modules/coding_team/team.json"><code>modules/coding_team/</code></a></span><span>tests: <a href="../../tests/agents/d05-coding-team.studio.test.ts"><code>tests/agents/d05-coding-team.studio.test.ts</code></a> (this page, on the studio)</span><span>plan: <code>docs/plans/coding-team.md</code> (R28, R30, R31; A31)</span></div>

> [!SUMMARY]
> - Set-up: `./asha --set-folder team=coding_team path=…` names the repository the team may change; a launch with no folder set is refused, naming `--set-folder`.
> - Scenario: `d05-a` — "Make sum([]) return 0 instead of NaN.", on the demo repository `tally` (the pack's `checks/demo-repo/`, made a fresh repository with one commit).
> - Members: `director-1` runs the protocol as code and makes no model call; `analyst-1`, `tester-1`, `coder-1`, `code-reviewer-1`, `test-reviewer-1` and `skeptic-1` each answer one consult at a time in one headless opencode session.
> - Model: every member on the `coding` ladder's rung that fits the machine and has passed the team's eval, [`evals/coding-team/`](../../evals/coding-team/eval.json); the launch says which on its `› model_ladder:` line. With no rung passed it chooses none.
> - The result comes back as a bundle and fast-forwards your branch only when every check passes; otherwise it is kept beside the run's record, and your repository is left as it was.

## How the messages flow {#flow}

You send the task to the director. The director copies your repository in as a bundle — never mounting your folder — and asks one member at a time:

1. **The profile** (the analyst): the repository's commands of record — its test command, `node --test` here, and its coverage command — its source and test folders, and its rule files, `AGENTS.md` among them, checked by the director against its schema.
2. **The test** (the tester): a test for the task inside the test folders, which the director runs and keeps only if it fails on the base.
3. **The change** (the coder): the code changed until the test command passes, never a test; the director commits it.
4. **The review** (the code reviewer, the test reviewer and the skeptic): each review answers its six gates for every file the run changed, the skeptic confirms or refutes each finding, and the coder and tester fix what is confirmed, in up to three rounds.
5. **The result** (the director): the commits as a bundle; the daemon checks it and fast-forwards your branch, or keeps it with the reason.

The reply's first line is the result — `accepted: converged`, `accepted: …` with what is listed, or `not accepted: …` with why — then the commits, what was done with them (`Fast-forwarded the branch from … to … (2 commits).`), the findings listed, and the run's report under `ASHA_HOME/coding-team-runs/`.

TODO: the recorded run, its video and its sidecar, once the first studio run of this page is reviewed (`docs/plans/coding-team.md` R31; the ladder first, `ladders/coding.json`).

## Run it {#run}

On a machine whose launch the `coding` ladder admits, set the team's folder to your repository, then launch the team and send it the task: exactly the commands below, which the demo's studio file reads from this page and runs, the set-up's `path=` given the fresh demo repository it makes.

```
./asha --set-folder team=coding_team path=/path/to/your/repository
```

The launch prints the ladder's choice on stderr before anything else, a line such as `› model_ladder: coding: <model> (rung 1 of 1, … GiB of … GiB)`. The `# bound` line is the most the studio file's one task may take: the director's own bound, 28,800,000 ms (8 h), and the 120,000 ms the CLI waits beyond it, 28,920,000 ms.

```asha-run
./asha --launch team=coding_team
# bound: 28920000 ms
# d05-a
./asha to=director-1 user=alice message="Make sum([]) return 0 instead of NaN."
```

The task's command returns when the director replies. `./asha --unset-folder team=coding_team` removes the folder setting afterwards.

## Its tests {#tests}

- **On the studio:** `tests/agents/d05-coding-team.studio.test.ts` runs this page's commands exactly, through `./asha` on the real daemon (`npm run eval:studio -- d05`): it makes a fresh demo repository, runs the set-up with its path, the launch and the task; it asserts the launch's `› model_ladder:` line names a rung of the ladder that has passed, the reply's first line is `accepted: …`, and the branch was fast-forwarded to the tip the reply names. It refuses to start, naming why, until `ladders/coding.json` and the pack's `module.json` exist and a rung has passed.
- **The eval:** `tests/agents/coding-team-eval.studio.test.ts` runs the team's five tasks three times each on a rung, and qualifies it at 15 of 15 (`docs/plans/coding-team.md` R30).
- **Unit:** the eval's scoring and the runners' refusals in `tests/unit/coding-team-eval.test.ts`; the page in the portal's demo list in `demos-route.test.ts`.
