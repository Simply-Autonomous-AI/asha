// The run-command block of a pattern page (docs/plans/archive/orchestration-patterns.md A1; docs/plans/archive/patterns-phase-3.md R9,
// A5): how a command line splits, what the block parses to — a scenario of one command or of several, run in order,
// a later one naming `conversation=@previous` — and that every page as it stood at 66f3887 still parses to the
// commands it gave then (tests/unit/fixtures/run-blocks-66f3887.json, recorded with the parser of that commit).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  PREVIOUS_CONVERSATION,
  RunBlockInvalid,
  isControl,
  launchedTeam,
  messageOf,
  parseRunBlock,
  readRunBlock,
  scenarioCommand,
  scenarioCommands,
  splitCommand,
  withPrevious,
} from '../../evals/patterns/run-block.js';
import { present } from '../../src/shared/assert-present.js';
import { ROOT } from '../helpers/pattern-spec.js';

/** What `run` threw: the test then compares its class and whole message. */
function thrownBy(run: () => unknown): unknown {
  try {
    run();
  } catch (error) {
    return error;
  }
  throw new Error('expected a throw');
}

describe('the run-command block (orchestration-patterns A1)', () => {
  it('splits a command as a shell would: a double-quoted part whole, \\" a quote in it', () => {
    expect(splitCommand(`to=lead-1 user=alice message="Please translate 'thank you' into French."`)).toEqual([
      'to=lead-1',
      'user=alice',
      "message=Please translate 'thank you' into French.",
    ]);
    expect(splitCommand('message="say \\"hi\\""  channel=x')).toEqual(['message=say "hi"', 'channel=x']);
  });

  it.each([
    ['message=$HOME', '"$" outside double quotes in: message=$HOME'],
    ['a; rm -rf x', '";" outside double quotes in: a; rm -rf x'],
    ["it's", `"'" outside double quotes in: it's`],
    ['x | y', '"|" outside double quotes in: x | y'],
    ['message="open', 'an unclosed double quote in: message="open'],
    ['conversation=<id> message=yes', '"<" outside double quotes in: conversation=<id> message=yes'],
    ['conversation=$PREV message=yes', '"$" outside double quotes in: conversation=$PREV message=yes'],
  ])('refuses %j: what a shell would read otherwise, naming why', (line, message) => {
    const thrown = thrownBy(() => splitCommand(line));
    expect(Object.getPrototypeOf(thrown)).toBe(Error.prototype);
    expect((thrown as Error).message).toBe(message);
  });

  it('keeps conversation=@previous as one plain argument (R9): @ is nothing to a shell', () => {
    expect(splitCommand('user=alice conversation=@previous message="yes"')).toEqual([
      'user=alice',
      PREVIOUS_CONVERSATION,
      'message=yes',
    ]);
  });

  it('reads the launch, the team, the bound and each scenario in order', () => {
    const block = parseRunBlock(
      'p.md',
      '# P\n\n```asha-run\n./asha --launch team=duo\n# bound: 12000 ms\n# p01-a\n./asha to=a-1 user=alice message="Hi there."\n# p01-b\n./asha user=alice message="Bye."\n```\n',
    );
    expect({ ...block, scenarios: [...block.scenarios] }).toEqual({
      page: 'p.md',
      launch: ['--launch', 'team=duo'],
      team: 'duo',
      boundMs: 12000,
      scenarios: [
        ['p01-a', [['to=a-1', 'user=alice', 'message=Hi there.']]],
        ['p01-b', [['user=alice', 'message=Bye.']]],
      ],
    });
  });

  it('reads a scenario of two commands as both, in order, conversation=@previous kept for the suite to fill (R9)', () => {
    const block = parseRunBlock(
      'p.md',
      '```asha-run\n./asha --launch team=approval\n# bound: 45000 ms\n# p15-a\n./asha to=clerk-1 user=alice message="Post it."\n./asha user=alice conversation=@previous message="yes"\n# p15-b\n./asha to=clerk-1 user=alice message="Post it."\n./asha user=alice conversation=@previous message="no"\n```\n',
    );
    expect([...block.scenarios]).toEqual([
      [
        'p15-a',
        [
          ['to=clerk-1', 'user=alice', 'message=Post it.'],
          ['user=alice', PREVIOUS_CONVERSATION, 'message=yes'],
        ],
      ],
      [
        'p15-b',
        [
          ['to=clerk-1', 'user=alice', 'message=Post it.'],
          ['user=alice', PREVIOUS_CONVERSATION, 'message=no'],
        ],
      ],
    ]);
    expect([...scenarioCommands(block, 'p15-a')]).toEqual([
      ['to=clerk-1', 'user=alice', 'message=Post it.'],
      ['user=alice', PREVIOUS_CONVERSATION, 'message=yes'],
    ]);
    const several = thrownBy(() => scenarioCommand(block, 'p15-a'));
    const unknown = thrownBy(() => scenarioCommands(block, 'p15-z'));
    expect([
      Object.getPrototypeOf(several),
      (several as Error).message,
      Object.getPrototypeOf(unknown),
      (unknown as Error).message,
    ]).toEqual([
      RunBlockInvalid.prototype,
      'p.md: scenario p15-a has 2 commands; scenarioCommands gives them all',
      RunBlockInvalid.prototype,
      'p.md: has no scenario p15-z in its run-command block',
    ]);
    const one = parseRunBlock(
      'p.md',
      '```asha-run\n./asha --launch team=a\n# bound: 1 ms\n# p01-a\n./asha message=x\n```\n',
    );
    expect(scenarioCommand(one, 'p01-a')).toEqual(['message=x']);
  });

  it("fills conversation=@previous with the previous command's conversation, and leaves a command without it unchanged", () => {
    expect(withPrevious(['user=alice', PREVIOUS_CONVERSATION, 'message=yes'], '0123abcd')).toEqual([
      'user=alice',
      'conversation=0123abcd',
      'message=yes',
    ]);
    expect(withPrevious(['to=clerk-1', 'message=x'], undefined)).toEqual(['to=clerk-1', 'message=x']);
    const thrown = thrownBy(() => withPrevious(['user=alice', PREVIOUS_CONVERSATION, 'message=yes'], undefined));
    expect([Object.getPrototypeOf(thrown), (thrown as Error).message]).toEqual([
      Error.prototype,
      "user=alice conversation=@previous message=yes names conversation=@previous, and there is no previous command's conversation",
    ]);
  });

  it('gives a command’s message= text, and refuses a command with none, naming it', () => {
    const thrown = thrownBy(() => messageOf(['to=clerk-1', 'user=alice']));
    expect([
      messageOf(['to=clerk-1', 'message=Post it. message=no']),
      Object.getPrototypeOf(thrown),
      (thrown as Error).message,
    ]).toEqual(['Post it. message=no', Error.prototype, 'no message= in: to=clerk-1 user=alice']);
  });

  it.each([
    ['an empty block', '```asha-run\n```\n', 'its run-command block is empty'],
    [
      'a block with no second line',
      '```asha-run\n./asha --launch team=a\n```\n',
      'its second line must be "# bound: <ms> ms", at most 45000, not: (none)',
    ],
    [
      'two blocks',
      '```asha-run\n./asha --launch team=a\n# bound: 1 ms\n# p01-a\n./asha message=x\n```\n```asha-run\n./asha --launch team=b\n```\n',
      'holds 2 run-command blocks (```asha-run); a pattern page holds exactly one',
    ],
    [
      'no bound',
      '```asha-run\n./asha --launch team=a\n# p01-a\n./asha message=x\n```\n',
      'its second line must be "# bound: <ms> ms", at most 45000, not: # p01-a',
    ],
    [
      'a bound over the cap',
      '```asha-run\n./asha --launch team=a\n# bound: 45001 ms\n# p01-a\n./asha message=x\n```\n',
      'its second line must be "# bound: <ms> ms", at most 45000, not: # bound: 45001 ms',
    ],
    [
      'a launch of a recipe',
      '```asha-run\n./asha --launch recipe=a\n# bound: 1 ms\n# p01-a\n./asha message=x\n```\n',
      'its first line must be "./asha --launch team=<team>", not: ./asha --launch recipe=a',
    ],
    [
      'a scenario twice',
      '```asha-run\n./asha --launch team=a\n# bound: 1 ms\n# p01-a\n./asha message=x\n# p01-a\n./asha message=y\n```\n',
      'scenario p01-a appears twice',
    ],
    [
      'no scenario',
      '```asha-run\n./asha --launch team=a\n# bound: 1 ms\n```\n',
      'its run-command block names no scenario',
    ],
    [
      'a command that is not asha',
      '```asha-run\n./asha --launch team=a\n# bound: 1 ms\n# p01-a\nrm -rf /\n```\n',
      'a command line must start with "./asha ": rm -rf /',
    ],
    [
      'a command before any scenario',
      '```asha-run\n./asha --launch team=a\n# bound: 1 ms\n./asha message=x\n# p01-a\n./asha message=y\n```\n',
      'after the launch, each scenario is a "# pNN-x" line and then its commands; found: ./asha message=x',
    ],
    [
      'a scenario with no command',
      '```asha-run\n./asha --launch team=a\n# bound: 1 ms\n# p01-a\n# p01-b\n./asha message=y\n```\n',
      'scenario p01-a has no command',
    ],
    [
      'a last scenario with no command',
      '```asha-run\n./asha --launch team=a\n# bound: 1 ms\n# p01-a\n./asha message=y\n# p01-b\n```\n',
      'scenario p01-b has no command',
    ],
    [
      'a scenario whose first command names the previous conversation',
      '```asha-run\n./asha --launch team=a\n# bound: 1 ms\n# p01-a\n./asha user=alice conversation=@previous message=y\n```\n',
      "scenario p01-a's first command names conversation=@previous, and no command comes before it",
    ],
    [
      'a later command that is neither a message nor a control command',
      '```asha-run\n./asha --launch team=a\n# bound: 1 ms\n# p01-a\n./asha message=y\n./asha --watch\n```\n',
      'scenario p01-a\'s command must be a message, "./asha --stop" or "./asha --launch team=<team>", not: ./asha --watch',
    ],
    [
      'a --server in a scenario (patterns-phase-5 R8)',
      '```asha-run\n./asha --launch team=a\n# bound: 1 ms\n# p20-a\n./asha message=y\n./asha --server\n```\n',
      'scenario p20-a\'s command must be a message, "./asha --stop" or "./asha --launch team=<team>", not: ./asha --server',
    ],
    [
      'a --stop with an argument',
      '```asha-run\n./asha --launch team=a\n# bound: 1 ms\n# p20-a\n./asha message=y\n./asha --stop now\n```\n',
      'scenario p20-a\'s command must be a message, "./asha --stop" or "./asha --launch team=<team>", not: ./asha --stop now',
    ],
    [
      'a scenario launch of a recipe',
      '```asha-run\n./asha --launch team=a\n# bound: 1 ms\n# p20-a\n./asha --launch recipe=x\n```\n',
      'scenario p20-a\'s command must be a message, "./asha --stop" or "./asha --launch team=<team>", not: ./asha --launch recipe=x',
    ],
    [
      'a scenario launch with another argument',
      '```asha-run\n./asha --launch team=a\n# bound: 1 ms\n# p20-a\n./asha --launch team=a channel=b\n```\n',
      'scenario p20-a\'s command must be a message, "./asha --stop" or "./asha --launch team=<team>", not: ./asha --launch team=a channel=b',
    ],
    [
      'a later command a shell would read otherwise',
      '```asha-run\n./asha --launch team=a\n# bound: 1 ms\n# p01-a\n./asha message=y\n./asha conversation=$X message=y\n```\n',
      '"$" outside double quotes in: conversation=$X message=y',
    ],
  ])('refuses %s, naming the page', (_, markdown, message) => {
    const thrown = thrownBy(() => parseRunBlock('docs/patterns/p.md', markdown));
    expect(Object.getPrototypeOf(thrown)).toBe(RunBlockInvalid.prototype);
    expect((thrown as Error).message).toBe(`docs/patterns/p.md: ${message}`);
  });

  describe("a page's kind: a pattern page's pNN scenarios and 45,000 ms a request, a demo page's dNN scenarios and 54,000,000 ms a suite file (3d-modeler R21 as amended 2026-11-01; image-generation A27, R32; film-crew decision 86)", () => {
    const block = (bound: number, id: string): string =>
      `\`\`\`asha-run\n./asha --launch team=a\n# bound: ${String(bound)} ms\n# ${id}\n./asha message=x\n\`\`\`\n`;
    const refusal = (page: string, markdown: string): string => {
      try {
        parseRunBlock(page, markdown);
      } catch (error) {
        if (error instanceof RunBlockInvalid) return error.message;
        throw error;
      }
      throw new Error(`${page} parsed`);
    };
    const PATTERN = 'docs/patterns/p01-delegation.md';
    // A demo page at its kind's cap: D5's (D2's has its own since 2026-12-07).
    const DEMO = 'docs/patterns/d05-coding-team.md';

    it('takes each kind at its cap', () => {
      expect([
        parseRunBlock(PATTERN, block(45_000, 'p01-a')).boundMs,
        parseRunBlock(DEMO, block(54_000_000, 'd01-a')).boundMs,
      ]).toEqual([45_000, 54_000_000]);
    });

    it('refuses each past its cap, naming the cap', () => {
      expect(refusal(PATTERN, block(45_001, 'p01-a'))).toBe(
        `${PATTERN}: its second line must be "# bound: <ms> ms", at most 45000, not: # bound: 45001 ms`,
      );
      expect(refusal(DEMO, block(54_000_001, 'd01-a'))).toBe(
        `${DEMO}: its second line must be "# bound: <ms> ms", at most 54000000, not: # bound: 54000001 ms`,
      );
    });

    it("takes D3's page at the bound the owner raised for it alone, 392,680,000, and refuses the next millisecond naming it (video-generation R18, A12)", () => {
      const D3 = 'docs/patterns/d03-video-generation.md';
      // The bound's sum from the film crew's own bounds is tests/unit/run-block-tree.test.ts's: the crew is internal
      // (docs/plans/archive/oss-release.md R12, the owner's answer to oss-0-2-8-film-crew).
      expect(parseRunBlock(D3, block(392_680_000, 'd03-a')).boundMs).toBe(392_680_000);
      expect(refusal(D3, block(392_680_001, 'd03-a'))).toBe(
        `${D3}: its second line must be "# bound: <ms> ms", at most 392680000, not: # bound: 392680001 ms`,
      );
    });

    it("takes D2's page at its own bound, six builds of up to five corrections each, 147,270,000, and refuses the next millisecond naming it (image-generation R37 (g) as amended 2026-12-07, and R48 (j); image-team-decides R12)", () => {
      const D2 = 'docs/patterns/d02-image-generation.md';
      // A build: the analyst's 300,000, twelve writer turns at 300,000 — six, each perhaps asked again (image-team-decides
      // R12) — and six critic turns at 900,000 (R48 (j)), six artist commands at 1,800,000 and the 4,445,000 margin,
      // 24,545,000; six builds.
      expect(parseRunBlock(D2, block(147_270_000, 'd02-a')).boundMs).toBe(147_270_000);
      expect(refusal(D2, block(147_270_001, 'd02-a'))).toBe(
        `${D2}: its second line must be "# bound: <ms> ms", at most 147270000, not: # bound: 147270001 ms`,
      );
    });

    it("holds D4's page at its own bound, 35,700,000 until three studio runs are recorded, and refuses the next millisecond naming it (film-crew R54)", () => {
      const D4 = 'docs/patterns/d04-film-crew.md';
      // Where 35,700,000 comes from, the crew's studio file, is tests/unit/run-block-tree.test.ts's (R12).
      expect(parseRunBlock(D4, block(35_700_000, 'd04-a')).boundMs).toBe(35_700_000);
      expect(refusal(D4, block(35_700_001, 'd04-a'))).toBe(
        `${D4}: its second line must be "# bound: <ms> ms", at most 35700000, not: # bound: 35700001 ms`,
      );
    });

    it('keeps every other demo page at 54,000,000: another page, a near name, a D3 page under another slug and a D2 page under another', () => {
      for (const page of [
        DEMO,
        'docs/patterns/d03-video-generation-2.md',
        'docs/patterns/d03-video.md',
        'docs/patterns/d04-video-generation.md',
        'docs/patterns/d02-image-generation-2.md',
      ])
        expect(refusal(page, block(54_000_001, 'd03-a'))).toBe(
          `${page}: its second line must be "# bound: <ms> ms", at most 54000000, not: # bound: 54000001 ms`,
        );
    });

    it("refuses a scenario of the other kind: a demo's dNN on a pattern page, a pattern's pNN on a demo page", () => {
      expect(refusal(PATTERN, block(1, 'd01-a'))).toBe(
        `${PATTERN}: scenario d01-a is a demo page's id; a pattern page's scenarios are "# pNN-x"`,
      );
      expect(refusal(DEMO, block(1, 'p01-a'))).toBe(
        `${DEMO}: scenario p01-a is a pattern page's id; a demo page's scenarios are "# dNN-x"`,
      );
      // A page named neither pNN- nor dNN- is a pattern page, as the bound's cap reads it.
      expect(refusal('p.md', block(1, 'd20-a'))).toBe(
        `p.md: scenario d20-a is a demo page's id; a pattern page's scenarios are "# pNN-x"`,
      );
    });
  });

  it("reads a scenario's --stop and --launch team=<team>, first or later, as control commands (patterns-phase-5 R8)", () => {
    const block = parseRunBlock(
      'p.md',
      '```asha-run\n./asha --launch team=a\n# bound: 1 ms\n# p20-a\n./asha to=s-1 user=alice message="x y"\n./asha --stop\n./asha --launch team=a\n# p20-b\n./asha --stop\n./asha --launch team=b\n./asha to=t-1 user=alice message=z\n```\n',
    );
    expect([...block.scenarios]).toEqual([
      ['p20-a', [['to=s-1', 'user=alice', 'message=x y'], ['--stop'], ['--launch', 'team=a']]],
      ['p20-b', [['--stop'], ['--launch', 'team=b'], ['to=t-1', 'user=alice', 'message=z']]],
    ]);
    expect(
      present(block.scenarios.get('p20-b'), "block.scenarios.get('p20-b')").map((args) => [
        isControl(args),
        launchedTeam(args) ?? null,
      ]),
    ).toEqual([
      [true, null],
      [true, 'b'],
      [false, null],
    ]);
  });

  it('reads a page from the repo root it is given', () => {
    const block = readRunBlock('docs/patterns/p01-delegation.md', ROOT);
    // The page as given, never the path it was read from: every refusal names it.
    expect([block.page, block.team]).toEqual(['docs/patterns/p01-delegation.md', 'delegation']);
  });

  describe('every page as it stood at 66f3887 parses to the commands it gave then (R9)', () => {
    const recorded = JSON.parse(readFileSync(join(ROOT, 'tests/unit/fixtures/run-blocks-66f3887.json'), 'utf8')) as {
      readonly pages: Readonly<
        Record<
          string,
          {
            readonly block: string;
            readonly launch: string[];
            readonly team: string;
            readonly boundMs: number;
            readonly scenarios: [string, string[]][];
          }
        >
      >;
    };
    const pages = Object.keys(recorded.pages);

    it('holds the seventeen pages of phases 1 and 2', () => {
      expect(pages).toHaveLength(17);
    });

    it.each(pages)('%s', (page) => {
      const then = present(recorded.pages[page], `recorded.pages[${page}]`);
      const block = parseRunBlock(page, then.block);
      expect({
        launch: block.launch,
        team: block.team,
        boundMs: block.boundMs,
        scenarios: [...block.scenarios],
      }).toEqual({
        launch: then.launch,
        team: then.team,
        boundMs: then.boundMs,
        // One command per scenario then; the same one now, as the only command of its scenario.
        scenarios: then.scenarios.map(([id, args]) => [id, [args]]),
      });
    });
  });
});
