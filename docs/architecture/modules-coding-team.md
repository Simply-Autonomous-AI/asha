---
title: Module · coding_team
description: The coding team's pack — a scripted director and six model members on the coding ladder, one shared workspace, R33's allowance, the three package registries for its install, and its members' briefs and review workflows; installed at every daemon start, launchable once a rung of its ladder has passed its eval.
---

# coding_team

The coding team's pack (`docs/plans/coding-team.md`, step 10). Its six model members' `memberTask` and `messageTimeoutMs` are coding-agent's M1 `folderTask` figures (the plan's R27), which `tests/unit/coding-team-pack.test.ts` "recipes" reads against coding-agent's figures table. Its manifest is `module.json`, so the daemon installs it at every start like any tree pack; it was held as `module.pending.json` until its ladder, `ladders/coding.json`, was in the tree (the plan's Answered 45), and `tests/unit/tree-packs-load.test.ts` refuses any tree pack whose team does not load. A launch chooses a rung of the `coding` ladder, so the team runs once a rung has passed the eval `evals/coding-team/` (the plan's R30).

> [!SUMMARY]
> - **`team.json`**: entry `director`; one workspace at `/repo`, read-write for the director, tester and coder and read-only for the analyst and the three reviewers; the allowance `{"base": {"posts": 108, …}, "units": {"run": {"posts": 0, …}}}` (R33), no `posts` key.
> - **Seven recipes**, each naming the `coding` ladder and no model, none `chatTimeoutMs` (R27): `director.json`, the scripted image `coding-team-director` with `messageTimeoutMs` 28,800,000; and six on the member image `coding-team-member`, each with the four file tools and its document with `fullText` false, and no `maxTokens`, so a launch gives each its rung's output figure (the plan's Answered 57, model-ladder R28).
> - **Documents**: the analyst's, tester's and coder's briefs (`briefs/`, the plan's Answered 44) and the code review, unit-tests review and skeptic workflows (`workflows/`, R18).
> - **`checks/demo-repo/`**: the fake project (R28), its ignore file kept as `gitignore`, since a pack's file list refuses a dot name; the fixture's helper writes it as `.gitignore` (Answered 43).
> - **Hosts** (in `module.json`): the three package registries, `registry.npmjs.org`, `pypi.org` and `files.pythonhosted.org` (R35), which only the install's fetch container reaches, through the egress proxy (R36, R37).

Its cost is `local` — every model is served on the host, every command runs in asha's VM — so it states no approval, because none is needed.
