// A pattern page's run-command block (docs/plans/archive/orchestration-patterns.md R3, A1), parsed — moved here from
// evals/patterns/run-block.ts by docs/plans/archive/portal-scene-chat.md R16, so the daemon's demo route reads a page with the
// agent suite's own parser; it imports only ./assert-present.js, itself dependency-free. The block is the one fenced
// block marked `asha-run` in docs/patterns/pNN-<slug>.md,
// holding the commands a reader types to run the demo — the team's launch,
// the pattern's bound on a request (patterns-phase-1 R4), then each scenario's
// commands under a `# <scenario id>` line: one message, or several run in
// order, a later one naming `conversation=@previous`, which the suite replaces
// with the conversation id of the scenario's previous command
// (docs/plans/archive/patterns-phase-3.md R9). A scenario may also stop the daemon,
// `./asha --stop`, or launch a team, `./asha --launch team=<team>` — a
// relaunch after a stop (docs/plans/archive/patterns-phase-5.md R8). The pattern's agent-suite file runs
// exactly these commands, read from the page, never a copy of them; the page's
// reader and the suite therefore run the same thing.
//
//   ```asha-run
//   ./asha --launch team=delegation
//   # bound: 45000 ms
//   # p01-a
//   ./asha to=lead-1 user=alice message="Please ask greeter-1 to say Hello World."
//   ```

import { present } from './assert-present.js';

/** The fence's info string that marks a run-command block. */
const RUN_BLOCK_INFO = 'asha-run';

/** A page's kind, by its file name: a product-team demo's `dNN-<slug>.md` (docs/plans/archive/nonneural-3d-modeler.md R21), else a pattern page. */
type PageKind = 'pattern' | 'demo';

/**
 * Each kind's scenario ids and cap on its `# bound` line: a pattern page's bound is on one request, at most 45,000 ms
 * (orchestration-patterns R8); a demo page's is on one whole suite file, at most 54,000,000 ms — its scenarios are
 * whole builds of several rounds, not one request (3d-modeler R21; amended 2026-11-01, the demo's real builds:
 * two described objects, each a few minutes of model time, do not fit the scripted era's 600,000; amended
 * 2026-11-03 by text-to-image step 6: D2's two builds, each up to its director's 3,305,000 ms — a first generate
 * of about ten minutes and an edit of about eighteen on the studio — do not fit 900,000; amended 2026-11-04, the
 * owner's raised generate bound: each build up to its director's 4,205,000 ms, two of them 8,410,000, so the cap
 * was 9,000,000; amended 2026-11-05 by image-generation step 14: D2's five builds, one per case of the analyst's
 * (A27), each up to its director's 4,625,000 ms, are 23,125,000, so the cap was 24,000,000; amended 2026-11-05 by
 * image-generation R32: the owner's "try it with another model" step after d02-a makes six builds, 27,750,000, so the
 * cap was 28,000,000; amended 2026-11-18 by film-crew decision 86, the model-call bound raised to 2,220,000: the
 * director's margin is a turn's two model calls and the SDK's (extension-modules R34), 4,445,000 for 125,000, so each
 * build is up to 8,945,000 and six are 53,670,000, and the cap is 54,000,000; D2's own since 2026-12-07, below).
 */
const KINDS: Readonly<Record<PageKind, { readonly letter: 'p' | 'd'; readonly maxBoundMs: number }>> = {
  pattern: { letter: 'p', maxBoundMs: 45_000 },
  demo: { letter: 'd', maxBoundMs: 54_000_000 },
};

/**
 * A demo page with a cap of its own, by its file name, in place of its kind's. D3's, raised above the kind's: its four clips
 * (its block's three and the upload its studio file sends after them, docs/plans/archive/video-generation.md R18), each up to
 * 98,170,000 ms — the producer's consult of the script-supervisor, 2,280,000, the cinematographer's message bound of
 * 95,765,000 (a shot's at the formats' maxima, docs/plans/archive/film-crew.md R48) and the producer's 125,000 margin — are
 * 392,680,000,
 * above the 54,000,000 cap every other demo page keeps (the owner, 2026-11-08, record
 * video-generation-d03-third-scenario: "Raise the bound for this page only"; its option b: "The page's bound is the
 * measured figure" — so it follows the team's bound: the generator's 50,660,000 until P1's runs 12 and 13 on
 * 2026-11-15, 56,900,000 until the motion check, R33, the same day, 61,700,000 until the writer's two corrections,
 * R35, on 2026-11-16, 64,100,000 until film-crew step 7 moved the page to the crew, 2026-11-17, 148,600,000 until
 * the continuity reviewer's subject check on every take, film-crew R11c, 2026-11-18, 151,000,000 until the
 * model-call bound was raised the same day, film-crew decision 86, each consult then 2,280,000 for 300,000, and
 * 301,480,000 until the subject check counted each frame in a consult of its own, film-crew decision 107, 2026-11-19).
 */
const PAGE_MAX_BOUND_MS: Readonly<Record<string, number>> = {
  // D2's (docs/plans/archive/image-generation.md R37 (g) as amended 2026-12-07, the owner's answer to
  // image-team-correction-loop: "let's make it 5"): six builds, each up to 24,545,000 — the analyst's 300,000,
  // twelve writer turns at 300,000 (six, the first and one per correction, each perhaps asked again: docs/plans/
  // image-team-decides.md R12) and six critic turns at 900,000 (the first and one per correction; the critic's since R48
  // (j) put it on the 27B, 2026-12-08), six artist commands at 1,800,000 and the 4,445,000 margin — above the
  // 54,000,000 cap every other demo page keeps (136,470,000 until
  // 2026-12-11, a writer asked once; 114,870,000 until 2026-12-08, the critic's turn then 300,000).
  'd02-image-generation.md': 147_270_000,
  'd03-video-generation.md': 392_680_000,
  // D4's (docs/plans/archive/film-crew.md R54): 1.5 times the longest of three recorded studio runs, rounded up to the minute,
  // the test refusing the next millisecond. Until three runs are recorded (debt D206), R48's studio-test timeout —
  // twice the expected time — of each of its three messages: a 20-second film's 14,326,000, a revision's shot, merge,
  // reel and part, 2,077,000, and a clip's shot, 1,431,000 (Appendix A's nominal figures; tests/studio/film-demo.ts
  // placeholderBound), twice their sum rounded up to the minute (35,040,000 until film-crew decision 109).
  'd04-film-crew.md': 35_700_000,
};

/** The most a page's `# bound` may say: its own cap, else its kind's. */
function maxBoundOf(page: string, kind: PageKind): number {
  return PAGE_MAX_BOUND_MS[page.split('/').at(-1) ?? ''] ?? KINDS[kind].maxBoundMs;
}

function pageKind(page: string): PageKind {
  return /^d\d{2}-[a-z0-9-]+\.md$/.test(page.split('/').at(-1) ?? '') ? 'demo' : 'pattern';
}

/** Whether a scenario's command is a control command — `--stop` or `--launch team=<team>` — rather than a message (patterns-phase-5 R8). */
export function isControl(args: readonly string[]): boolean {
  return args[0] === '--stop' || args[0] === '--launch';
}

/** The team a scenario's `--launch team=<team>` names, or undefined for any other command. */
export function launchedTeam(args: readonly string[]): string | undefined {
  return args.length === 2 && args[0] === '--launch'
    ? /^team=([a-z0-9][a-z0-9._-]*)$/.exec(present(args[1], 'args[1]'))?.[1]
    : undefined;
}

/** The argument a later command of a scenario names its conversation by; the suite puts the previous command's conversation id in its place (R9). */
export const PREVIOUS_CONVERSATION = 'conversation=@previous';

export interface RunBlock {
  /** The page, relative to the repo root. */
  readonly page: string;
  /** `./asha --launch team=<team>`'s arguments, without `./asha`. */
  readonly launch: readonly string[];
  /** The team the launch names. */
  readonly team: string;
  /** The pattern's bound on a request, in ms: its `# bound: <ms> ms` line (patterns-phase-1 R4). */
  readonly boundMs: number;
  /** Each scenario's commands' arguments, without `./asha`, in order: one or more per scenario, scenarios in the page's order (R9). */
  readonly scenarios: ReadonlyMap<string, readonly (readonly string[])[]>;
}

/** The page's block is missing, doubled or malformed; names the page and why. */
export class RunBlockInvalid extends Error {
  constructor(
    readonly page: string,
    readonly problem: string,
  ) {
    super(`${page}: ${problem}`);
    this.name = 'RunBlockInvalid';
  }
}

/**
 * One character of `splitCommand`'s input while inside a quoted part: `\"` becomes `"` and consumes the next
 * character too (`extra`); a bare `"` closes the quoted part; anything else is kept as is. Extracted out of
 * `splitCommand`, whose cognitive complexity this nested if/else-if was the largest part of
 * (sonarjs/cognitive-complexity).
 */
function advanceQuoted(line: string, i: number, current: string): { current: string; quoted: boolean; extra: number } {
  const c = present(line[i], 'line[i]');
  if (c === '\\' && line[i + 1] === '"') return { current: current + '"', quoted: true, extra: 1 };
  if (c === '"') return { current, quoted: false, extra: 0 };
  return { current: current + c, quoted: true, extra: 0 };
}

/**
 * Splits one command line into arguments as a POSIX shell would for these simple commands: words separated by
 * spaces, a double-quoted part kept whole (`message="a b"` is one argument, `message=a b`), `\"` a quote inside it.
 * Anything a shell would treat specially outside quotes (`$`, a backtick, `'`, `\`, `;`, `|`, `&`, `<`, `>`) is refused.
 */
export function splitCommand(line: string): string[] {
  const args: string[] = [];
  let current = '';
  let started = false;
  let quoted = false;
  for (let i = 0; i < line.length; i += 1) {
    if (quoted) {
      const next = advanceQuoted(line, i, current);
      current = next.current;
      quoted = next.quoted;
      i += next.extra;
      continue;
    }
    const c = present(line[i], 'line[i]');
    if (c === '"') {
      quoted = true;
      started = true;
    } else if (c === ' ') {
      if (started) args.push(current);
      current = '';
      started = false;
    } else if (/[$`'\\;|&<>]/.test(c)) {
      throw new Error(`"${c}" outside double quotes in: ${line}`);
    } else {
      current += c;
      started = true;
    }
  }
  if (quoted) throw new Error(`an unclosed double quote in: ${line}`);
  if (started) args.push(current);
  return args;
}

/** One current scenario, built up while `parseScenarios` walks the lines after the launch and the bound. */
interface CurrentScenario {
  readonly id: string;
  readonly commands: string[][];
}

/**
 * One line of a scenario's body (not a `# pNN-x` line): its command, added to `current` — or a failure naming the
 * page and the scenario. Extracted out of `parseRunBlock`'s loop, the largest part of its cognitive complexity
 * (sonarjs/cognitive-complexity).
 */
function addScenarioCommand(
  page: string,
  current: CurrentScenario | undefined,
  line: string,
  command: (l: string) => string[],
): CurrentScenario {
  if (current === undefined)
    throw new RunBlockInvalid(
      page,
      `after the launch, each scenario is a "# pNN-x" line and then its commands; found: ${line}`,
    );
  const args = command(line);
  // A scenario's command is a message, or one of two control commands, exactly in their forms (patterns-phase-5 R8).
  if (args[0]?.startsWith('--')) {
    const control = (args.length === 1 && args[0] === '--stop') || launchedTeam(args) !== undefined;
    if (!control)
      throw new RunBlockInvalid(
        page,
        `scenario ${current.id}'s command must be a message, "./asha --stop" or "./asha --launch team=<team>", not: ${line}`,
      );
  }
  // A scenario's first command starts its conversation: there is no previous one to name (R9).
  if (current.commands.length === 0 && args.includes(PREVIOUS_CONVERSATION))
    throw new RunBlockInvalid(
      page,
      `scenario ${current.id}'s first command names ${PREVIOUS_CONVERSATION}, and no command comes before it`,
    );
  current.commands.push(args);
  return current;
}

/**
 * A `# pNN-x` scenario line's id (`# dNN-x` on a demo page), or undefined for any other line. An id of the other
 * kind is refused: the demo route and the selector read a scenario's kind from its page.
 */
function scenarioId(page: string, kind: PageKind, line: string): string | undefined {
  const id = /^# ([pd]\d{2}-[a-z])$/.exec(line)?.[1];
  const { letter } = KINDS[kind];
  if (id !== undefined && !id.startsWith(letter))
    throw new RunBlockInvalid(
      page,
      `scenario ${id} is a ${kind === 'pattern' ? 'demo' : 'pattern'} page's id; a ${kind} page's scenarios are "# ${letter}NN-x"`,
    );
  return id;
}

/** The lines after the launch and the bound (R9): each scenario's commands, by its id (scenarioId), in the page's order. */
function parseScenarios(
  page: string,
  kind: PageKind,
  rest: readonly string[],
  command: (line: string) => string[],
): Map<string, string[][]> {
  const scenarios = new Map<string, string[][]>();
  let current: CurrentScenario | undefined;
  for (const line of rest) {
    const id = scenarioId(page, kind, line);
    if (id !== undefined) {
      if (current !== undefined && current.commands.length === 0)
        throw new RunBlockInvalid(page, `scenario ${current.id} has no command`);
      if (scenarios.has(id)) throw new RunBlockInvalid(page, `scenario ${id} appears twice`);
      current = { id, commands: [] };
      scenarios.set(id, current.commands);
      continue;
    }
    current = addScenarioCommand(page, current, line, command);
  }
  if (current !== undefined && current.commands.length === 0)
    throw new RunBlockInvalid(page, `scenario ${current.id} has no command`);
  if (scenarios.size === 0) throw new RunBlockInvalid(page, 'its run-command block names no scenario');
  return scenarios;
}

export function parseRunBlock(page: string, markdown: string): RunBlock {
  const blocks = [...markdown.matchAll(/^```asha-run\n([\s\S]*?)^```$/gm)];
  if (blocks.length !== 1)
    throw new RunBlockInvalid(
      page,
      `holds ${String(blocks.length)} run-command blocks (\`\`\`${RUN_BLOCK_INFO}); a pattern page holds exactly one`,
    );
  const block = present(blocks[0], 'the run-command block match');
  const body = present(block[1], "the run-command block's captured body");
  const lines = body.split('\n').filter((l) => l.trim() !== '');
  const command = (line: string): string[] => {
    if (!line.startsWith('./asha '))
      throw new RunBlockInvalid(page, `a command line must start with "./asha ": ${line}`);
    try {
      return splitCommand(line.slice('./asha '.length));
    } catch (error) {
      throw new RunBlockInvalid(page, (error as Error).message);
    }
  };
  const [first, bound, ...rest] = lines;
  if (first === undefined) throw new RunBlockInvalid(page, 'its run-command block is empty');
  const launch = command(first);
  const team = launchedTeam(launch);
  if (team === undefined)
    throw new RunBlockInvalid(page, `its first line must be "./asha --launch team=<team>", not: ${first}`);
  const boundMs = Number(/^# bound: ([1-9]\d*) ms$/.exec(bound ?? '')?.[1] ?? Number.NaN);
  const kind = pageKind(page);
  const maxBoundMs = maxBoundOf(page, kind);
  if (!Number.isInteger(boundMs) || boundMs > maxBoundMs)
    throw new RunBlockInvalid(
      page,
      `its second line must be "# bound: <ms> ms", at most ${String(maxBoundMs)}, not: ${bound ?? '(none)'}`,
    );
  const scenarios = parseScenarios(page, kind, rest, command);
  return { page, launch, team, boundMs, scenarios };
}

/** A one-command scenario's command, or a failure naming the page and the scenario (none, or several commands: scenarioCommands). */
export function scenarioCommand(block: RunBlock, id: string): readonly string[] {
  const commands = scenarioCommands(block, id);
  if (commands.length !== 1)
    throw new RunBlockInvalid(
      block.page,
      `scenario ${id} has ${String(commands.length)} commands; scenarioCommands gives them all`,
    );
  return present(commands[0], 'commands[0]');
}

/** Every command of a scenario, in order, or a failure naming the page and the scenario. */
export function scenarioCommands(block: RunBlock, id: string): readonly (readonly string[])[] {
  const commands = block.scenarios.get(id);
  if (commands === undefined) throw new RunBlockInvalid(block.page, `has no scenario ${id} in its run-command block`);
  return commands;
}

/** A command with `conversation=@previous` given the previous command's conversation id (R9); a command without it, unchanged. */
export function withPrevious(args: readonly string[], conversation: string | undefined): string[] {
  if (!args.includes(PREVIOUS_CONVERSATION)) return [...args];
  if (conversation === undefined)
    throw new Error(
      `${args.join(' ')} names ${PREVIOUS_CONVERSATION}, and there is no previous command's conversation`,
    );
  return args.map((a) => (a === PREVIOUS_CONVERSATION ? `conversation=${conversation}` : a));
}

/** The `message=` text of a scenario's command: the user's input. */
export function messageOf(args: readonly string[]): string {
  const message = args.find((a) => a.startsWith('message='));
  if (message === undefined) throw new Error(`no message= in: ${args.join(' ')}`);
  return message.slice('message='.length);
}
