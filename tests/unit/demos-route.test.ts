// The pattern demos the watch view can run (docs/plans/archive/portal-scene-chat.md R16, A19): listDemos over the repo's own
// docs/patterns/ — every page, its team and bound as the agent suite's parser reads them, P20 not runnable (it stops
// the daemon), the product-team demo D1 runnable on its own channel (docs/plans/archive/nonneural-3d-modeler.md R21, A20) — and the
// words-to-request mapping compared, for every message command of every page, with the CLI's own parser given the
// same words; then fixture roots: a malformed block, an unmapped word, no docs/patterns/ at all, the fresh channel
// past one in use, a dNN page beside a pNN one, and the failures listDemos passes on rather than swallows.

import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { demoSuites, readManifest } from '../../evals/patterns/manifest.js';
import { parseMessageArgs } from '../../src/cli/commands.js';
import { INJECTED_FAULTS, listDemos } from '../../src/daemon/demos/index.js';
import { present } from '../../src/shared/assert-present.js';
import { demoRequest } from '../../src/shared/demo-request.js';
import { byCodeUnit } from '../../src/shared/order.js';
import type { Demo, DemoProblem } from '../../src/shared/protocol.js';
import { isControl, parseRunBlock } from '../../src/shared/run-block.js';

// Every parseRunBlock call is recorded; one a test arms throws that error instead of parsing (the fail-loud test below).
const parse = vi.hoisted(() => ({ armed: undefined as Error | undefined, calls: [] as [string, string][] }));
vi.mock('../../src/shared/run-block.js', async (importOriginal) => {
  const real = await importOriginal<typeof import('../../src/shared/run-block.js')>();
  return {
    ...real,
    parseRunBlock: (page: string, markdown: string) => {
      parse.calls.push([page, markdown]);
      const error = parse.armed;
      parse.armed = undefined;
      if (error !== undefined) throw error;
      return real.parseRunBlock(page, markdown);
    },
  };
});

// Each test starts with no parse recorded and none armed.
beforeEach(() => {
  parse.calls.length = 0;
  parse.armed = undefined;
});

/** The daemon's channel query (Channels.existing): `used` names exist; every name probed is recorded. */
const channels = (used: readonly string[] = []) => vi.fn((name: string) => used.includes(name));

const REPO = join(import.meta.dirname, '..', '..');
const isDemo = (d: Demo | DemoProblem): d is Demo => !('problem' in d);
/** A pattern page (`pNN-`) or a product-team demo page (`dNN-`, 3d-modeler R21). */
const DEMO_PAGE = /^[pd]\d{2}-.+\.md$/;

describe('listDemos over the repo (portal-scene-chat R16, A19)', () => {
  it("lists every page in order with its team and bound as the suite's parser reads them; P20 is not runnable, naming --stop", async () => {
    const names = (await readdir(join(REPO, 'docs', 'patterns'))).filter((n) => DEMO_PAGE.test(n)).sort(byCodeUnit);
    // The catalogue's pages first, then the product-team demos' (3d-modeler R21): the drop-down's order.
    const pages = [...names.filter((n) => n.startsWith('p')), ...names.filter((n) => n.startsWith('d'))];
    const channelExists = channels();
    const answer = await listDemos({ root: REPO, channelExists });
    // Each page parsed once, in page order, with its own path and text; each probed for its first channel, <prefix>-1.
    expect(parse.calls).toEqual(
      await Promise.all(
        pages.map(async (n) => [`docs/patterns/${n}`, await readFile(join(REPO, 'docs', 'patterns', n), 'utf8')]),
      ),
    );
    expect(channelExists.mock.calls).toEqual(pages.map((n) => [`${n.slice(0, 3)}-1`]));
    expect(answer.shipped).toBe(true);
    expect(answer.demos.map((d) => d.page)).toEqual(pages.map((n) => `docs/patterns/${n}`));
    expect(answer.demos.length).toBeGreaterThanOrEqual(26);
    for (const demo of answer.demos) {
      expect(isDemo(demo), demo.page).toBe(true);
      if (!isDemo(demo)) continue;
      const block = parseRunBlock(demo.page, await readFile(join(REPO, demo.page), 'utf8'));
      expect([demo.team, demo.boundMs]).toEqual([block.team, block.boundMs]);
      expect(demo.channel).toBe(`${demo.page.slice('docs/patterns/'.length, 'docs/patterns/'.length + 3)}-1`);
    }
    // Each page's `# ` heading with its `P<n> · ` (`D<n> · `) dropped, as the committed pages write them, in the
    // drop-down's order: the catalogue's pages, then the product-team demo's.
    expect(answer.demos.filter(isDemo).map((d) => [d.pattern, d.title])).toEqual([
      ['P1', 'Delegation (hand-off)'],
      ['P2', 'Router (triage)'],
      ['P3', 'Sequential pipeline'],
      ['P4', 'Fan-out / fan-in (scatter-gather)'],
      ['P5', 'Orchestrator–workers'],
      ['P6', 'Plan-and-execute with simulated failure, re-plan, task and progress ledgers'],
      ['P7', 'Hierarchical teams'],
      ['P8', 'Generator–critic loop'],
      ['P9', 'Debate with a judge'],
      ['P10', 'Voting / ensemble'],
      ['P11', 'Blackboard'],
      ['P12', 'Group chat, self-selection'],
      ['P13', 'Contract net (bidding)'],
      ['P14', 'Watchdog and reassignment'],
      ['P15', 'Human approval gate'],
      ['P16', 'Guardrail / policy check'],
      ['P17', 'Budgets and circuit breaker'],
      ['P18', 'Agent as tool (call and return)'],
      ['P19', 'Dynamic spawning of workers'],
      ['P20', 'Checkpoint and resume'],
      ['P21', 'Publish / subscribe (topic routing)'],
      ['P22', 'Escalation to a human (the summary)'],
      ['P23', 'Iterative consensus debate'],
      ['P24', 'Managed group chat'],
      ['P25', 'Supervisor restart'],
      ['D2', 'The Image Generation team'],
      ['D3', 'The Video Generation team'],
      ['D4', 'The film crew'],
      ['D5', 'The coding team'],
    ]);
    // The product-team demo (3d-modeler R21, A20): D2, on a channel d02-…, never p02-…, its block's five scenarios
    // runnable — its launch, not the list, refuses a machine too small (text-to-image R9); d02-c, which attaches a file,
    // is the page's prose and the studio suite's, not the block's (image-generation A27); d02-f, after d02-a, runs
    // b1's job again on another model (image-generation R32).
    const d2 = answer.demos.filter(isDemo).find((d) => d.pattern === 'D2');
    expect(d2 === undefined ? undefined : { ...d2, scenarios: d2.scenarios.map((s) => s.id) }).toEqual({
      pattern: 'D2',
      title: 'The Image Generation team',
      page: 'docs/patterns/d02-image-generation.md',
      team: 'image_generation',
      boundMs: 147_270_000,
      channel: 'd02-1',
      runnable: true,
      scenarios: ['d02-a', 'd02-f', 'd02-b', 'd02-d', 'd02-e'],
    });
    // D2's steps whole, as docs/patterns/d02-image-generation.md's run block writes them, on the fresh channel d02-1.
    const step = (message: string) => ({ user: 'alice', channel: 'd02-1', to: 'director-1', message });
    expect(d2?.scenarios).toEqual([
      { id: 'd02-a', steps: [step('draw a blue ceramic mug on a wooden table')] },
      { id: 'd02-f', steps: [step('try it with another model')] },
      { id: 'd02-b', steps: [step('make the glaze red')] },
      { id: 'd02-d', steps: [step('draw the first mug again, but on a marble table')] },
      { id: 'd02-e', steps: [step('redo the red glaze edit, but make it green instead')] },
    ]);
    // D3 (video-generation R18): its three scenarios runnable from the list, its bound the owner's raise for its page
    // alone; d03-u, which attaches a file, is the page's prose and the studio suite's. Each addressed to the crew's
    // producer since film-crew step 6 (R31), the first R31's prompt.
    const d3 = answer.demos.filter(isDemo).find((d) => d.pattern === 'D3');
    const d3Step = (message: string) => ({ user: 'alice', channel: 'd03-1', to: 'producer-1', message });
    expect(d3).toEqual({
      pattern: 'D3',
      title: 'The Video Generation team',
      page: 'docs/patterns/d03-video-generation.md',
      team: 'video_generation',
      boundMs: 392_680_000,
      channel: 'd03-1',
      runnable: true,
      scenarios: [
        { id: 'd03-a', steps: [d3Step('a steam train crossing a stone viaduct in autumn hills, cinematic')] },
        { id: 'd03-b', steps: [d3Step('keep b1 going for twenty seconds')] },
        { id: 'd03-c', steps: [d3Step('redo b2 but at night')] },
      ],
    });
    // D4 (film-crew R54): its three messages runnable from the list, its bound its page's own cap, the same team.
    const d4 = answer.demos.filter(isDemo).find((d) => d.pattern === 'D4');
    const d4Step = (message: string) => ({ user: 'alice', channel: 'd04-1', to: 'producer-1', message });
    expect(d4).toEqual({
      pattern: 'D4',
      title: 'The film crew',
      page: 'docs/patterns/d04-film-crew.md',
      team: 'video_generation',
      boundMs: 35_700_000,
      channel: 'd04-1',
      runnable: true,
      scenarios: [
        {
          id: 'd04-a',
          steps: [
            d4Step(
              'Make a 20-second film: a potter shapes a bowl on her wheel in a sunlit workshop, then her apprentice, seated beside her, hands her a cup of tea and they laugh together.',
            ),
          ],
        },
        { id: 'd04-b', steps: [d4Step('revise s2t1: the camera pushes slowly in on the two of them')] },
        { id: 'd04-c', steps: [d4Step('a clip of a red kite flying over a green hill in the wind')] },
      ],
    });
    // D5 (coding-team R31): its one task listed as the page gives it, its bound the eval's 8 h, 28,800,000 ms, and the
    // CLI's 120,000 beyond it. Listed runnable: its launch, not the list, refuses a home with no folder set.
    const d5 = answer.demos.filter(isDemo).find((d) => d.pattern === 'D5');
    expect(d5).toEqual({
      pattern: 'D5',
      title: 'The coding team',
      page: 'docs/patterns/d05-coding-team.md',
      team: 'coding_team',
      boundMs: 28_920_000,
      channel: 'd05-1',
      runnable: true,
      scenarios: [
        {
          id: 'd05-a',
          steps: [
            { user: 'alice', channel: 'd05-1', to: 'director-1', message: 'Make sum([]) return 0 instead of NaN.' },
          ],
        },
      ],
    });
    const notRunnable = answer.demos.filter(isDemo).flatMap((d) => (d.runnable ? [] : [[d.pattern, d.reason]]));
    expect(notRunnable).toEqual([
      ['P20', 'scenario p20-a runs "./asha --stop", which this page cannot (portal-restart)'],
      [
        'P25',
        "its scenarios need a fault the agent suite injects (worker-1's container paused, then killed), which this page cannot",
      ],
    ]);
    expect(answer.demos.filter(isDemo).find((d) => d.pattern === 'P20')?.scenarios).toEqual([]);
  });

  it('INJECTED_FAULTS names exactly the demos whose agent-suite file pauses or kills a container (PRINCIPLES §21)', async () => {
    const suites = (await readdir(join(REPO, 'tests', 'agents')))
      // A studio file (`*.studio.test.ts`, D5's) is never the agent step's: vitest.agents.config.mts leaves it out.
      .filter((n) => /^[pd]\d{2}-.+\.test\.ts$/.test(n) && !n.endsWith('.studio.test.ts'))
      .sort(byCodeUnit);
    // Exactly the manifest's 25 demos' suites (D2's suite is the studio's image-generation file, not a dNN- one; the D1
    // suite went with the decision queue's edit, nonneural-3d-modeler-removal step 7).
    expect(suites).toEqual(
      readManifest(REPO)
        .flatMap((d) => demoSuites(d).map((s) => basename(s)))
        .sort(byCodeUnit),
    );
    expect(suites).toHaveLength(25);
    const faulted: string[] = [];
    for (const name of suites) {
      const text = await readFile(join(REPO, 'tests', 'agents', name), 'utf8');
      if (/docker\(\[\s*'(pause|kill|unpause)'/.test(text) || /\['(pause|kill)',/.test(text))
        faulted.push(`${name.slice(0, 1).toUpperCase()}${String(Number(name.slice(1, 3)))}`);
    }
    expect(faulted).toEqual(Object.keys(INJECTED_FAULTS).sort(byCodeUnit));
  });

  it("maps every message command of every page to the body the CLI's parser gives the same words, channel= appended", async () => {
    let compared = 0;
    for (const name of (await readdir(join(REPO, 'docs', 'patterns'))).filter((n) => DEMO_PAGE.test(n))) {
      const block = parseRunBlock(name, await readFile(join(REPO, 'docs', 'patterns', name), 'utf8'));
      for (const commands of block.scenarios.values()) {
        for (const args of commands) {
          if (isControl(args)) continue;
          const cli = parseMessageArgs([...args, 'channel=p99-1']);
          expect(typeof cli, `${name}: ${args.join(' ')}`).toBe('object');
          if (typeof cli === 'string') continue;
          expect(cli.files).toEqual([]);
          // Compared before the page replaces @previous: the CLI's parser passes the literal through too.
          expect(demoRequest(args, 'p99-1'), `${name}: ${args.join(' ')}`).toEqual(cli.request);
          compared += 1;
        }
      }
    }
    // Every message command of the 25 pattern pages (45) and the 5 of D2's block (text-to-image R9; image-generation
    // A27: d02-c, which attaches a file, is not in it; R32 added d02-f); D1's 2 left with its page
    // (nonneural-3d-modeler-removal R5); the 3 of D3's (video-generation R18: d03-u, which attaches a file, is not
    // in it); the 3 of D4's (film-crew R54); and D5's 1 (coding-team R31). An empty loop would compare none.
    expect(compared).toBe(57);
  });
});

describe('demoRequest (R16)', () => {
  it('maps the words the CLI maps, and names the first word it does not', () => {
    expect(demoRequest(['to=lead-1', 'user=alice', 'message=hi'], 'c')).toEqual({
      user: 'alice',
      channel: 'c',
      to: 'lead-1',
      message: 'hi',
    });
    expect(demoRequest(['user=alice', 'conversation=@previous', 'message=yes'], 'c')).toEqual({
      user: 'alice',
      channel: 'c',
      conversation: '@previous',
      message: 'yes',
    });
    expect(demoRequest(['to=ping-1', 'posts=8', 'user=alice', 'message=go'], 'c')).toEqual({
      user: 'alice',
      channel: 'c',
      to: 'ping-1',
      message: 'go',
      budget: { posts: 8 },
    });
    expect(demoRequest(['file=notes.txt', 'message=hi'], 'c')).toEqual({ unmapped: 'file=' });
    expect(demoRequest(['recipe=x', 'message=hi'], 'c')).toEqual({ unmapped: 'recipe=' });
    expect(demoRequest(['to=a-1', 'to=b-1', 'message=hi'], 'c')).toEqual({ unmapped: 'to=' });
    expect(demoRequest(['to=a-1', 'topic=t', 'message=hi'], 'c')).toEqual({ unmapped: 'topic=' });
    expect(demoRequest(['posts=0', 'message=hi'], 'c')).toEqual({ unmapped: 'posts=' });
    expect(demoRequest(['to=a-1'], 'c')).toEqual({ unmapped: 'message= (missing)' });
    expect(demoRequest(['conversation=@previous', 'to=a-1', 'message=hi'], 'c')).toEqual({
      unmapped: 'to= beside conversation=',
    });
    // A bare word is named as itself; a topic that is no channel name, and a bad tokens=, by their words (R16).
    expect(demoRequest(['hello', 'message=hi'], 'c')).toEqual({ unmapped: 'hello' });
    expect(demoRequest(['topic=Not A Name', 'message=hi'], 'c')).toEqual({ unmapped: 'topic=' });
    expect(demoRequest(['tokens=0', 'message=hi'], 'c')).toEqual({ unmapped: 'tokens=' });
    // Beside a good posts=, the bad tokens= is the word named, not posts=.
    expect(demoRequest(['posts=8', 'tokens=0', 'message=hi'], 'c')).toEqual({ unmapped: 'tokens=' });
    expect(demoRequest(['posts=0', 'tokens=500', 'message=hi'], 'c')).toEqual({ unmapped: 'posts=' });
    // With no user=, neither a request nor an answer names one.
    expect(demoRequest(['topic=news', 'tokens=500', 'message=hi'], 'c')).toEqual({
      channel: 'c',
      topic: 'news',
      message: 'hi',
      budget: { tokens: 500 },
    });
    expect(demoRequest(['conversation=@previous', 'message=yes'], 'c')).toEqual({
      channel: 'c',
      conversation: '@previous',
      message: 'yes',
    });
  });
});

const made: string[] = [];
afterEach(async () => {
  for (const dir of made.splice(0)) await rm(dir, { recursive: true, force: true });
});

async function root(pages: Record<string, string>): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), 'asha-demos-'));
  made.push(dir);
  await mkdir(join(dir, 'docs', 'patterns'), { recursive: true });
  for (const [name, text] of Object.entries(pages)) await writeFile(join(dir, 'docs', 'patterns', name), text);
  return dir;
}

/** Each named page's path and text, in the order listDemos reads them. */
const parsedIn = (pages: Readonly<Record<string, string>>, order: readonly string[]): [string, string][] =>
  order.map((name) => [`docs/patterns/${name}`, present(pages[name], `the fixture's ${name}`)]);

const page = (heading: string, block: string): string =>
  `---\ntitle: T\n---\n\n# ${heading}\n\n\`\`\`asha-run\n${block}\n\`\`\`\n`;

describe('listDemos over fixture roots (R16, A19)', () => {
  it('a malformed block is listed with its problem; a page using file= is not runnable, naming it', async () => {
    const pages = {
      'p01-good.md': page(
        'P1 · Good',
        './asha --launch team=crew\n# bound: 20000 ms\n# p01-a\n./asha to=lead-1 user=alice message="hi"\n# p01-b\n./asha to=lead-1 user=alice message="again"\n./asha user=alice conversation=@previous message="yes"',
      ),
      'p02-bad.md': page('P2 · Bad', './asha to=lead-1 message="no launch first"'),
      'p03-files.md': page(
        'P3 · Files',
        './asha --launch team=crew\n# bound: 20000 ms\n# p03-a\n./asha to=lead-1 user=alice file=notes.txt message="read it"',
      ),
    };
    const dir = await root(pages);
    const channelExists = channels();
    const answer = await listDemos({ root: dir, channelExists });
    expect(parse.calls).toEqual(parsedIn(pages, ['p01-good.md', 'p02-bad.md', 'p03-files.md']));
    // The malformed page gets no channel; the page that cannot run still has one.
    expect(channelExists.mock.calls).toEqual([['p01-1'], ['p03-1']]);
    expect(answer).toEqual({
      shipped: true,
      demos: [
        {
          pattern: 'P1',
          title: 'Good',
          page: 'docs/patterns/p01-good.md',
          team: 'crew',
          boundMs: 20_000,
          channel: 'p01-1',
          runnable: true,
          scenarios: [
            { id: 'p01-a', steps: [{ user: 'alice', channel: 'p01-1', to: 'lead-1', message: 'hi' }] },
            {
              id: 'p01-b',
              steps: [
                { user: 'alice', channel: 'p01-1', to: 'lead-1', message: 'again' },
                { user: 'alice', channel: 'p01-1', conversation: '@previous', message: 'yes' },
              ],
            },
          ],
        },
        {
          pattern: 'P2',
          page: 'docs/patterns/p02-bad.md',
          problem:
            'its first line must be "./asha --launch team=<team>", not: ./asha to=lead-1 message="no launch first"',
        },
        {
          pattern: 'P3',
          title: 'Files',
          page: 'docs/patterns/p03-files.md',
          team: 'crew',
          boundMs: 20_000,
          channel: 'p03-1',
          runnable: false,
          reason: 'scenario p03-a uses file=, which this page does not send',
          scenarios: [],
        },
      ],
    });
  });

  it('the channel is the first pNN-<k> the daemon has not used', async () => {
    const pages = {
      'p05-x.md': page(
        'P5 · X',
        './asha --launch team=crew\n# bound: 20000 ms\n# p05-a\n./asha to=lead-1 user=alice message="hi"',
      ),
    };
    const dir = await root(pages);
    const channelExists = channels(['p05-1', 'p05-2']);
    const answer = await listDemos({ root: dir, channelExists });
    expect(channelExists.mock.calls).toEqual([['p05-1'], ['p05-2'], ['p05-3']]);
    expect(parse.calls).toEqual(parsedIn(pages, ['p05-x.md']));
    // The demo and each of its steps on the fresh channel.
    expect(answer).toEqual({
      shipped: true,
      demos: [
        {
          pattern: 'P5',
          title: 'X',
          page: 'docs/patterns/p05-x.md',
          team: 'crew',
          boundMs: 20_000,
          channel: 'p05-3',
          runnable: true,
          scenarios: [{ id: 'p05-a', steps: [{ user: 'alice', channel: 'p05-3', to: 'lead-1', message: 'hi' }] }],
        },
      ],
    });
  });

  it("a heading without its own `<pattern> · ` is the title whole, another pattern's prefix included (R16)", async () => {
    const block = (nn: string) =>
      `./asha --launch team=crew\n# bound: 20000 ms\n# ${nn}-a\n./asha to=lead-1 user=alice message="hi"`;
    const pages = { 'p04-x.md': page('Plain title', block('p04')), 'p05-y.md': page('P4 · Y', block('p05')) };
    const dir = await root(pages);
    const channelExists = channels();
    const demo = (nn: string, slug: string, title: string) => ({
      pattern: `P${String(Number(nn))}`,
      title,
      page: `docs/patterns/p${nn}-${slug}.md`,
      team: 'crew',
      boundMs: 20_000,
      channel: `p${nn}-1`,
      runnable: true,
      scenarios: [{ id: `p${nn}-a`, steps: [{ user: 'alice', channel: `p${nn}-1`, to: 'lead-1', message: 'hi' }] }],
    });
    expect(await listDemos({ root: dir, channelExists })).toEqual({
      shipped: true,
      demos: [demo('04', 'x', 'Plain title'), demo('05', 'y', 'P4 · Y')],
    });
    expect(parse.calls).toEqual(parsedIn(pages, ['p04-x.md', 'p05-y.md']));
    expect(channelExists.mock.calls).toEqual([['p04-1'], ['p05-1']]);
  });

  it('a dNN page is a product-team demo D<n> on its own dNN-<k> channel, listed after the pattern pages (3d-modeler R21)', async () => {
    const pages = {
      'd02-y.md': page(
        'D2 · Y',
        './asha --launch team=crew_y\n# bound: 600000 ms\n# d02-a\n./asha to=lead-1 user=alice message="hi"',
      ),
      'p01-x.md': page(
        'P1 · X',
        './asha --launch team=crew\n# bound: 20000 ms\n# p01-a\n./asha to=lead-1 user=alice message="hi"',
      ),
      'p02-bad.md': page('P2 · Bad', './asha to=lead-1 message="no launch first"'),
      'd01-x.md': page(
        'D1 · X demo',
        './asha --launch team=crew_x\n# bound: 600000 ms\n# d01-a\n./asha to=lead-1 user=alice message="hi"\n# d01-b\n./asha to=lead-1 user=alice message="again"',
      ),
      'd03-bad.md': page(
        'D3 · Bad',
        './asha --launch team=crew\n# bound: 54000001 ms\n# d03-a\n./asha to=a-1 message="x"',
      ),
    };
    const dir = await root(pages);
    // p01-1 and d01-1 are in use: each page takes the first free channel of its own prefix, never the other's.
    const channelExists = channels(['p01-1', 'd01-1']);
    const answer = await listDemos({ root: dir, channelExists });
    expect(parse.calls).toEqual(parsedIn(pages, ['p01-x.md', 'p02-bad.md', 'd01-x.md', 'd02-y.md', 'd03-bad.md']));
    // Only its own prefix probed for each page, in page order; none for the two that do not parse.
    expect(channelExists.mock.calls).toEqual([['p01-1'], ['p01-2'], ['d01-1'], ['d01-2'], ['d02-1']]);
    expect(answer).toEqual({
      shipped: true,
      demos: [
        {
          pattern: 'P1',
          title: 'X',
          page: 'docs/patterns/p01-x.md',
          team: 'crew',
          boundMs: 20_000,
          channel: 'p01-2',
          runnable: true,
          scenarios: [{ id: 'p01-a', steps: [{ user: 'alice', channel: 'p01-2', to: 'lead-1', message: 'hi' }] }],
        },
        {
          pattern: 'P2',
          page: 'docs/patterns/p02-bad.md',
          problem:
            'its first line must be "./asha --launch team=<team>", not: ./asha to=lead-1 message="no launch first"',
        },
        {
          pattern: 'D1',
          title: 'X demo',
          page: 'docs/patterns/d01-x.md',
          team: 'crew_x',
          boundMs: 600_000,
          channel: 'd01-2',
          runnable: true,
          scenarios: [
            { id: 'd01-a', steps: [{ user: 'alice', channel: 'd01-2', to: 'lead-1', message: 'hi' }] },
            { id: 'd01-b', steps: [{ user: 'alice', channel: 'd01-2', to: 'lead-1', message: 'again' }] },
          ],
        },
        {
          pattern: 'D2',
          title: 'Y',
          page: 'docs/patterns/d02-y.md',
          team: 'crew_y',
          boundMs: 600_000,
          channel: 'd02-1',
          runnable: true,
          scenarios: [{ id: 'd02-a', steps: [{ user: 'alice', channel: 'd02-1', to: 'lead-1', message: 'hi' }] }],
        },
        {
          pattern: 'D3',
          page: 'docs/patterns/d03-bad.md',
          problem: 'its second line must be "# bound: <ms> ms", at most 54000000, not: # bound: 54000001 ms',
        },
      ],
    });
  });

  it('a root with no docs/patterns/ answers {shipped: false, demos: []}', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-demos-none-'));
    made.push(dir);
    const channelExists = channels();
    expect(await listDemos({ root: dir, channelExists })).toEqual({ shipped: false, demos: [] });
    expect(channelExists).not.toHaveBeenCalled();
    expect(parse.calls).toEqual([]);
  });

  it("a docs/patterns/ that is a file rejects with readdir's ENOTDIR, never {shipped: false} (PRINCIPLES §9, §11)", async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-demos-file-'));
    made.push(dir);
    await mkdir(join(dir, 'docs'));
    await writeFile(join(dir, 'docs', 'patterns'), 'not a folder');
    const channelExists = channels();
    const error: unknown = await listDemos({ root: dir, channelExists }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(channelExists).not.toHaveBeenCalled();
    expect(parse.calls).toEqual([]);
    expect(error).toBeInstanceOf(Error);
    const { code, syscall, path } = error as NodeJS.ErrnoException;
    expect({ code, syscall, path }).toEqual({
      code: 'ENOTDIR',
      syscall: 'scandir',
      path: join(dir, 'docs', 'patterns'),
    });
  });

  it("a page that cannot be read rejects with the read's error (EISDIR), not a problem entry", async () => {
    const dir = await root({});
    await mkdir(join(dir, 'docs', 'patterns', 'p01-x.md'));
    const channelExists = channels();
    const error: unknown = await listDemos({ root: dir, channelExists }).then(
      () => undefined,
      (e: unknown) => e,
    );
    expect(channelExists).not.toHaveBeenCalled();
    expect(parse.calls).toEqual([]);
    expect(error).toBeInstanceOf(Error);
    const { code, syscall } = error as NodeJS.ErrnoException;
    expect({ code, syscall }).toEqual({ code: 'EISDIR', syscall: 'read' });
  });

  it('a parse error other than RunBlockInvalid rejects with that very error, not a problem entry', async () => {
    const text = page(
      'P1 · X',
      './asha --launch team=crew\n# bound: 20000 ms\n# p01-a\n./asha to=lead-1 user=alice message="hi"',
    );
    const dir = await root({ 'p01-x.md': text });
    const failure = new RangeError('not a RunBlockInvalid');
    parse.armed = failure;
    const channelExists = channels();
    await expect(listDemos({ root: dir, channelExists })).rejects.toBe(failure);
    expect(parse.calls).toEqual([['docs/patterns/p01-x.md', text]]);
    expect(channelExists).not.toHaveBeenCalled();
  });

  it('a page with no "# " heading is listed with its problem', async () => {
    const pages = {
      'p07-x.md':
        '```asha-run\n./asha --launch team=crew\n# bound: 20000 ms\n# p07-a\n./asha to=lead-1 user=alice message="hi"\n```\n',
    };
    const dir = await root(pages);
    const channelExists = channels();
    expect(await listDemos({ root: dir, channelExists })).toEqual({
      shipped: true,
      demos: [{ pattern: 'P7', page: 'docs/patterns/p07-x.md', problem: 'it has no "# " heading' }],
    });
    expect(parse.calls).toEqual(parsedIn(pages, ['p07-x.md']));
    // Its channel is chosen before its heading is read.
    expect(channelExists.mock.calls).toEqual([['p07-1']]);
  });
});
