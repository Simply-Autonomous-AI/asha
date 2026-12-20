// The pattern pages (docs/plans/archive/orchestration-patterns.md R3, A1, A13;
// docs/plans/archive/patterns-phase-1.md R6, A5): every docs/patterns/pNN-<slug>.md
// holds exactly one run-command block — the team's launch, the bound, and each
// scenario's message, every one sent as the demos' user — whose team exists; its
// agent-suite file reads its commands from the page and holds no copy of them;
// and it has the sections a pattern page must have, with its diagram and its
// links. That its scenarios and their inputs are the plan's is checked by
// pattern-pages-plan.test.ts, which stays with the plans in the internal
// repository (docs/plans/archive/oss-release.md R2, R12).

import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { isControl, launchedTeam, messageOf, parseRunBlock, type RunBlock } from '../../evals/patterns/run-block.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { ROOT } from '../helpers/pattern-spec.js';

const SECTIONS = ['use', 'flow', 'run', 'transcript', 'team', 'limits', 'report'];

/** What the checks read of the repo: a file by its path from the root, and whether one exists. */
interface PageFiles {
  exists(file: string): boolean;
  read(file: string): string;
}

/** The files with a fault applied: a file's text replaced, or the file removed. */
interface FaultedFiles extends PageFiles {
  write(file: string, text: string): void;
  remove(file: string): void;
}

/** The repo's own files under `root`. */
function repoFiles(root: string): PageFiles {
  return {
    exists: (file) => existsSync(join(root, file)),
    read: (file) => readFileSync(join(root, file), 'utf8'),
  };
}

/** Every problem with one pattern page, each naming the page. */
export /** Messages shorter than this are matched as string literals only (p15's answers, "yes" and "no"). */
const SHORT_MESSAGE = 12;

/** Every team the block names — its launch's, and any a scenario relaunches (patterns-phase-5 R8). */
function namedTeams(block: RunBlock): string[] {
  return [
    ...new Set([block.team, ...[...block.scenarios.values()].flat().flatMap((args) => launchedTeam(args) ?? [])]),
  ];
}

/** Every named team exists. */
function checkTeamsExist(files: PageFiles, teams: readonly string[], say: (what: string) => void): void {
  for (const team of teams)
    if (!files.exists(`teams/${team}/team.json`))
      say(`its run-command block names team=${team}, and teams/${team}/team.json does not exist`);
}

/** A short message ("yes", "no") is a copy only as a string literal of its own: as a substring it is in any prose. */
function suiteCopiesMessage(suite: string, message: string): boolean {
  return message.length >= SHORT_MESSAGE
    ? suite.includes(message)
    : ['"', "'", '`'].some((q) => suite.includes(`${q}${message}${q}`));
}

/** The suite reads its commands from this page, and holds no copy of them. */
function checkSuite(
  files: PageFiles,
  page: string,
  suiteFile: string,
  block: RunBlock,
  teams: readonly string[],
  say: (what: string) => void,
): void {
  if (!files.exists(suiteFile)) {
    say(`its agent-suite file ${suiteFile} does not exist`);
    return;
  }
  const suite = files.read(suiteFile);
  if (!suite.includes(`readRunBlock('${page}'`))
    say(`${suiteFile} does not read its commands from the page (readRunBlock('${page}', …))`);
  for (const [id, commands] of block.scenarios)
    if (commands.some((args) => !isControl(args) && suiteCopiesMessage(suite, messageOf(args))))
      say(`${suiteFile} holds its own copy of ${id}'s message`);
  for (const team of teams)
    if (suite.includes(`team=${team}`)) say(`${suiteFile} holds its own copy of the launch of team=${team}`);
}

/** Every command of a scenario sends as the demos' user (orchestration-patterns #demos conventions). */
function checkUser(id: string, commands: readonly (readonly string[])[], say: (what: string) => void): void {
  commands.forEach((args, k) => {
    if (!isControl(args) && !args.includes('user=alice'))
      say(`${id}'s command ${String(k + 1)} does not send as user=alice ([demos] conventions)`);
  });
}

/** Its sections, diagram and links. */
function checkSectionsDiagramLinks(
  files: PageFiles,
  markdown: string,
  block: RunBlock,
  suiteFile: string,
  prefix: string,
  say: (what: string) => void,
): void {
  for (const id of SECTIONS) if (!new RegExp(`^## .* \\{#${id}\\}$`, 'm').test(markdown)) say(`no section {#${id}}`);
  const flow = /\{#flow\}\n([\s\S]*?)\n## /.exec(markdown)?.[1] ?? '';
  const svg = /!\[[^\]]*\]\(([^)]+\.svg)\)/.exec(flow)?.[1];
  if (svg === undefined) say('no SVG diagram in {#flow}');
  else if (!files.exists(`docs/patterns/${svg}`)) say(`its diagram ${svg} does not exist`);
  for (const link of [
    `../../teams/${block.team}/team.json`,
    `../../${suiteFile}`,
    `../testing/agent-tests.html#pattern-${prefix}`,
  ]) {
    if (!markdown.includes(`](${link})`) && !markdown.includes(`href="${link}"`)) say(`no link to ${link}`);
  }
}

/** A built pattern shows a real transcript. */
function checkTranscriptBuilt(files: PageFiles, prefix: string, markdown: string, say: (what: string) => void): void {
  const catalogue = files.read('docs/patterns/index.md');
  const row = catalogue.split('\n').find((l) => l.startsWith(`| P${String(Number(prefix.slice(1)))} |`)) ?? '';
  const transcript = /\{#transcript\}\n([\s\S]*?)\n## /.exec(markdown)?.[1] ?? '';
  if (/\bbuilt\b/.test(row.split('|').at(-2) ?? '') && transcript.includes('TODO:'))
    say('the catalogue marks it built, and its transcript is still a TODO');
}

function pageProblems(files: PageFiles, slug: string): string[] {
  const page = `docs/patterns/${slug}.md`;
  const problems: string[] = [];
  const say = (what: string) => problems.push(`${page}: ${what}`);
  const markdown = files.read(page);
  let block: RunBlock;
  try {
    block = parseRunBlock(page, markdown);
  } catch (error) {
    return [(error as Error).message];
  }
  const teams = namedTeams(block);
  checkTeamsExist(files, teams, say);
  const suiteFile = `tests/agents/${slug}.test.ts`;
  checkSuite(files, page, suiteFile, block, teams, say);
  const prefix = slug.slice(0, 3);
  for (const [id, commands] of block.scenarios) checkUser(id, commands, say);
  checkSectionsDiagramLinks(files, markdown, block, suiteFile, prefix, say);
  checkTranscriptBuilt(files, prefix, markdown, say);
  return problems;
}

const pages = readdirSync(join(ROOT, 'docs', 'patterns'))
  .filter((f) => /^p\d{2}-[a-z0-9-]+\.md$/.test(f))
  .map((f) => f.slice(0, -3))
  .sort(byCodeUnit);

describe('the pattern pages (orchestration-patterns A1, A13; patterns-phase-1 A5; patterns-phase-2 A5)', () => {
  it('finds the pages of phases 1 and 2, of phase 3 as each is written, of phase 4 (patterns-phase-4 A5) and of phase 5 (patterns-phase-5 A5)', () => {
    expect(pages).toEqual([
      'p01-delegation',
      'p02-router',
      'p03-pipeline',
      'p04-fan-out',
      'p05-orchestrator-workers',
      'p06-plan-execute',
      'p07-hierarchy',
      'p08-critic-loop',
      'p09-debate',
      'p10-voting',
      'p11-blackboard',
      'p12-self-selection',
      'p13-contract-net',
      'p14-watchdog',
      'p15-approval',
      'p16-guardrail',
      'p17-budget',
      'p18-agent-tool',
      'p19-spawning',
      'p20-resume',
      'p21-topics',
      'p22-escalation',
      'p23-consensus',
      'p24-group-chat',
      'p25-restart',
    ]);
  });

  it.each(pages)(
    'docs/patterns/%s.md: one run-command block, its team, its suite reading it, its users, its sections and links',
    (slug) => {
      expect(pageProblems(repoFiles(ROOT), slug)).toEqual([]);
    },
  );

  describe('each check fails naming the page', () => {
    /**
     * The repo's files with one fault applied in memory: an edited file reads as its new text, a removed one is gone,
     * and nothing is written (the cases once copied docs/patterns, teams and tests/agents, 791 files, to a
     * temporary folder to edit one of the five files a check reads: 0.2 s alone, 1 to 3.5 s a case under the whole
     * suite's load, once 7 s, past vitest's 5 s bound; debt D83's F1, R2-LAT-025).
     */
    function faulted(): FaultedFiles {
      const base = repoFiles(ROOT);
      const changes = new Map<string, string | null>();
      return {
        exists: (file) => {
          const change = changes.get(file);
          return change === undefined ? base.exists(file) : change !== null;
        },
        read: (file) => {
          const change = changes.get(file);
          if (change === undefined) return base.read(file);
          if (change === null) throw new Error(`${file}: removed by the case`);
          return change;
        },
        write: (file, text) => {
          changes.set(file, text);
        },
        remove: (file) => {
          changes.set(file, null);
        },
      };
    }

    const edit = (files: FaultedFiles, file: string, from: string | RegExp, to: string) => {
      const text = files.read(file);
      const next = text.replace(from, to);
      expect(next, `${file}: nothing to edit`).not.toBe(text);
      files.write(file, next);
    };
    const PAGE = 'docs/patterns/p01-delegation.md';
    const P01_SUITE = 'tests/agents/p01-delegation.test.ts';
    /** What a problem of p01-delegation's page says, as pageProblems names it. */
    const p01 = (what: string): string => `${PAGE}: ${what}`;
    /** One edit of `file` in the faulted files, as a fault row's change. */
    const editing =
      (file: string, from: string | RegExp, to: string) =>
      (files: FaultedFiles): void => {
        edit(files, file, from, to);
      };

    it("reads every file from the repo, and keeps an edit or a removal to its own view: the repo is never written (debt D83's F1)", () => {
      const files = faulted();
      const page = readFileSync(join(ROOT, PAGE), 'utf8');
      const catalogue = readFileSync(join(ROOT, 'docs/patterns/index.md'), 'utf8');
      expect(files.read(PAGE)).toBe(page);
      expect(files.read('docs/patterns/index.md')).toBe(catalogue);
      expect(files.exists(P01_SUITE)).toBe(true);
      edit(files, PAGE, '{#limits}', '{#caveats}');
      files.remove(P01_SUITE);
      expect(files.read(PAGE)).toBe(page.replace('{#limits}', '{#caveats}'));
      expect(files.exists(P01_SUITE)).toBe(false);
      expect(() => files.read(P01_SUITE)).toThrow(`${P01_SUITE}: removed by the case`);
      expect(readFileSync(join(ROOT, PAGE), 'utf8')).toBe(page);
      expect(existsSync(join(ROOT, P01_SUITE))).toBe(true);
    });

    it('finds every page clean with no fault applied, as it does on the repo itself', () => {
      expect(pages.map((slug) => pageProblems(faulted(), slug))).toEqual(pages.map(() => []));
    });

    // Each row: the fault, the page checked, the change to the faulted files, and every problem pageProblems then finds, in its
    // order (the cleanup review's R2-ASR-059, R2-SEM-120).
    it.each([
      [
        'the block removed',
        'p01-delegation',
        editing(PAGE, /```asha-run[\s\S]*?```\n/, ''),
        [p01('holds 0 run-command blocks (```asha-run); a pattern page holds exactly one')],
      ],
      [
        'a team that does not exist',
        'p01-delegation',
        editing(PAGE, 'team=delegation', 'team=nobody'),
        [
          p01('its run-command block names team=nobody, and teams/nobody/team.json does not exist'),
          p01('no link to ../../teams/nobody/team.json'),
        ],
      ],
      [
        'the suite holding its own copy of the message',
        'p01-delegation',
        editing(
          P01_SUITE,
          'const block = readRunBlock(',
          "const copy = 'Please ask greeter-1 to say Hello World.';\nconst block = readRunBlock(",
        ),
        [p01(`${P01_SUITE} holds its own copy of p01-a's message`)],
      ],
      [
        'the suite holding its own copy of a short message, as a literal',
        'p15-approval',
        editing(
          'tests/agents/p15-approval.test.ts',
          'const block = readRunBlock(',
          "const copy = 'yes';\nconst block = readRunBlock(",
        ),
        ["docs/patterns/p15-approval.md: tests/agents/p15-approval.test.ts holds its own copy of p15-a's message"],
      ],
      [
        'the suite not reading the page',
        'p01-delegation',
        editing(P01_SUITE, `readRunBlock('${PAGE}'`, "readRunBlock('docs/patterns/p02-router.md'"),
        [p01(`${P01_SUITE} does not read its commands from the page (readRunBlock('${PAGE}', …))`)],
      ],
      [
        'the suite file removed',
        'p01-delegation',
        (files: FaultedFiles): void => {
          files.remove(P01_SUITE);
        },
        [p01(`its agent-suite file ${P01_SUITE} does not exist`)],
      ],
      [
        'a later command not sent as alice',
        'p01-delegation',
        editing(PAGE, /(\n# p01-a\n.*\n)```/, '$1./asha user=bob conversation=@previous message="Hi."\n```'),
        [p01("p01-a's command 2 does not send as user=alice ([demos] conventions)")],
      ],
      [
        'a scenario relaunching a team that does not exist (patterns-phase-5 R8)',
        'p01-delegation',
        editing(PAGE, /(\n# p01-a\n.*\n)```/, '$1./asha --stop\n./asha --launch team=nobody\n```'),
        [p01('its run-command block names team=nobody, and teams/nobody/team.json does not exist')],
      ],
      [
        "the suite holding its own copy of a scenario's relaunch",
        'p01-delegation',
        editing(
          P01_SUITE,
          'const block = readRunBlock(',
          "const copy = 'team=delegation';\nconst block = readRunBlock(",
        ),
        [p01(`${P01_SUITE} holds its own copy of the launch of team=delegation`)],
      ],
      ['a section removed', 'p01-delegation', editing(PAGE, '{#limits}', '{#caveats}'), [p01('no section {#limits}')]],
      [
        'the diagram removed',
        'p01-delegation',
        editing(PAGE, /!\[[^\]]*\]\(p01-delegation\.svg\)/, 'No diagram.'),
        [p01('no SVG diagram in {#flow}')],
      ],
      [
        'the diagram naming a file that does not exist',
        'p01-delegation',
        editing(PAGE, '(p01-delegation.svg)', '(p01-missing.svg)'),
        [p01('its diagram p01-missing.svg does not exist')],
      ],
      [
        "the team's link removed, from the facts and the team section",
        'p01-delegation',
        editing(PAGE, /\.\.\/\.\.\/teams\/delegation\/team\.json/g, '../../teams/delegation/'),
        [p01('no link to ../../teams/delegation/team.json')],
      ],
      [
        "the suite's link removed",
        'p01-delegation',
        editing(PAGE, /\.\.\/\.\.\/tests\/agents\/p01-delegation\.test\.ts/g, '../../tests/agents/'),
        [p01(`no link to ../../${P01_SUITE}`)],
      ],
      [
        'the report link removed',
        'p01-delegation',
        editing(PAGE, '(../testing/agent-tests.html#pattern-p01)', '(../testing/agent-tests.html)'),
        [p01('no link to ../testing/agent-tests.html#pattern-p01')],
      ],
    ])('%s', (_, slug, change, problems) => {
      const files = faulted();
      change(files);
      expect(pageProblems(files, slug)).toEqual(problems);
    });

    it("a scenario's --stop and --launch team=<team> are held to no message rule: no user=alice, no copy (patterns-phase-5 R8)", () => {
      const files = faulted();
      edit(files, PAGE, /(\n# p01-a\n.*\n)```/, '$1./asha --stop\n./asha --launch team=delegation\n```');
      expect(pageProblems(files, 'p01-delegation')).toEqual([]);
    });

    it('a pattern the catalogue marks built, whose transcript is still a TODO', () => {
      const files = faulted();
      edit(
        files,
        'docs/patterns/p01-delegation.md',
        /(\{#transcript\}\n)[\s\S]*?(\n## )/,
        '$1\nTODO: the transcript.\n$2',
      );
      expect(pageProblems(files, 'p01-delegation')).toEqual([
        'docs/patterns/p01-delegation.md: the catalogue marks it built, and its transcript is still a TODO',
      ]);
    });

    it('a pattern the catalogue does not mark built may keep a TODO transcript until its first recorded run (patterns-phase-1 R6)', () => {
      const files = faulted();
      edit(
        files,
        'docs/patterns/p01-delegation.md',
        /(\{#transcript\}\n)[\s\S]*?(\n## )/,
        '$1\nTODO: the transcript.\n$2',
      );
      edit(
        files,
        'docs/patterns/index.md',
        /^(\| P1 \|.*\| )<span class="badge built">built<\/span> at `f64eadf` \|$/m,
        '$1planned |',
      );
      expect(pageProblems(files, 'p01-delegation')).toEqual([]);
    });
  });
});
