// A production sizes its allowance (docs/plans/archive/film-crew.md R32; A7): `size` from a member of the team that declares
// one, the figures at each of the daemon's sites — the conversation's posts budget, the space's bytes, entries,
// returned files and largest file — a `bounds` event to every member, `channel.allowance` in the log, and
// `space_ready`'s bounds; what is refused, and that nothing is refused for free disk. `space()` for the lead's check
// before a unit. The supervisor and the file spaces run against a fake Docker and the real state store, on a fixed clock.

import { writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import { AgentRequestInvalid, TeamLaunchFailed } from '../../src/daemon/agents/index.js';
import { present } from '../../src/shared/assert-present.js';
import type { ConversationMessage } from '../../src/shared/protocol.js';
import { FILM_ALLOWANCE, ONE_MINUTE_FIGURES, ONE_MINUTE_UNITS } from '../helpers/allowance.js';
import { FIXTURE_RECIPE, type FakeEntry } from '../helpers/daemon-fakes.js';
import { harness, persistenceRoot, until, type Harness } from '../helpers/persistence.js';

const NOW = '2026-11-16T12:00:00.000Z';
const clock = () => new Date(NOW);
const VOLUME = 'asha-abcd1234-0123abcd-main';
const DEFAULT_BOUNDS = { bytes: 256_000_000, entries: 1_000, fileBytes: 25_000_000, returnMs: 20_000 };
const member = (id: string) =>
  JSON.stringify({ ...FIXTURE_RECIPE, id, messageTimeoutMs: 120_000, tools: ['reply_with_files'] });

/** `crew`, whose team.json declares the film allowance; `plain`, of the harness's own root, declares none. */
const TEAMS = {
  'teams/crew/team.json': JSON.stringify({
    id: 'crew',
    description: 'Makes films.',
    persist: ['files'],
    entry: 'producer',
    allowance: FILM_ALLOWANCE,
    members: [
      { name: 'producer', recipe: 'producer.json' },
      { name: 'editor', recipe: 'editor.json' },
    ],
  }),
  'teams/crew/producer.json': member('producer'),
  'teams/crew/editor.json': member('editor'),
  // An evicting team whose allowance sizes posts alone, as the image team's builds (release 0.2.11's gate, 2026-12-08).
  'teams/painters/team.json': JSON.stringify({
    id: 'painters',
    description: 'Paints pictures.',
    persist: ['files'],
    entry: 'director',
    evict: 'oldest',
    allowance: {
      base: { posts: 0, bytes: 0, entries: 0, returned: 0 },
      units: { build: { posts: 53, bytes: 0, entries: 0, returned: 0 } },
    },
    members: [{ name: 'director', recipe: 'director.json' }],
  }),
  'teams/painters/director.json': member('director'),
};

const file = (bytes: number): FakeEntry => ({
  type: 'file',
  content: Buffer.alloc(bytes, 1),
  owner: '1000:1000',
  mode: 0o644,
});

let h: Harness;
afterEach(async () => {
  await h.supervisor.stopAll('the test is over');
});

/** The crew online on `main`, and a user's message the producer holds: its conversation, and each member's token. */
async function production(): Promise<{ conversation: string; producer: string; editor: string }> {
  h = await harness({ root: await persistenceRoot(TEAMS), clock });
  await h.supervisor.launchTeam('crew', h.main, h.teamSink);
  const message = h.input('Make a 1-minute film.', 'ivy', 'producer-1');
  await until(() => {
    expect(h.inbox.get(h.container(0))).toHaveLength(1);
  });
  return {
    conversation: message.conversation,
    producer: present(h.tokens.get(h.container(0)), "the producer's token"),
    editor: present(h.tokens.get(h.container(1)), "the editor's token"),
  };
}

const allowanceRecords = () => h.logger.entries.filter((e) => e.event === 'channel.allowance');

/** The crew's launch failed at its editor, which exited before it connected: the error whole, its first member rolled back. */
function failedEditor(): unknown[] {
  const name = present(h.runtime.starts[1], "the editor's start").name;
  const log = join(h.home, 'logs', 'agents', `${name}.log`);
  return [
    true,
    'crew',
    'editor',
    [],
    `team crew: member "editor" did not start: agent ${name} did not come online: container exited with code 1 before coming online; its log: ${log}`,
  ];
}

describe('AgentSupervisor.size (film-crew R32; A7)', { timeout: 30_000 }, () => {
  it("with the 1-minute film's counts sets exactly Appendix A's figures at the daemon's sites, tells every member, and logs every figure with the disk's free bytes", async () => {
    const { conversation, producer } = await production();
    expect(h.main.budgetOfConversation(conversation)).toEqual({ posts: 32, tokens: null });
    expect(await h.supervisor.size(producer, { conversation, units: ONE_MINUTE_UNITS })).toEqual({
      ...ONE_MINUTE_FIGURES,
      // 486 returned is under the 1,000 every channel keeps.
      returned: 1_000,
      // The 20 s and the copy of a 25,000,000-byte file at half of 240,000,000 bytes a second.
      returnMs: 20_209,
    });
    // The conversation's posts budget, lifted past the 32 its input may name.
    expect(h.main.budgetOfConversation(conversation)).toEqual({ posts: 1_750, tokens: null });
    // The space's own bounds: an upload's and a write-back's measure, the returned files, the largest file.
    expect(h.files.boundsOf('main')).toEqual({
      bytes: 3_523_400_000,
      entries: 3_828,
      returned: 1_000,
      fileBytes: 25_000_000,
      returnMs: 20_209,
    });
    // Every member's container, on its agent stream.
    const told = { bytes: 3_523_400_000, entries: 3_828, fileBytes: 25_000_000, returnMs: 20_209 };
    expect([h.boundsHeard.get(h.container(0)), h.boundsHeard.get(h.container(1))]).toEqual([[told], [told]]);
    expect([h.supervisor.boundsFor(producer)]).toEqual([told]);
    expect(allowanceRecords()).toEqual([
      {
        level: 'info',
        event: 'channel.allowance',
        fields: {
          channel: 'main',
          team: 'crew',
          handle: 'producer-1',
          conversation,
          units: ONE_MINUTE_UNITS,
          posts: 1_750,
          bytes: 3_523_400_000,
          entries: 3_828,
          returned: 1_000,
          fileBytes: 25_000_000,
          returnMs: 20_209,
          free: 100_000_000_000,
          volumeBytes: 200_000_000_000,
        },
      },
    ]);
    // The CLI and the portal, by space_ready's bounds.
    expect((await h.supervisor.prepareSpace(h.main, undefined, h.sink)).bounds).toEqual(told);
  });

  it('counts what is used and held now: the posts made so far in the conversation, and what the listing of the space finds', async () => {
    const { conversation, producer } = await production();
    for (let i = 0; i < 5; i += 1)
      h.supervisor.post(producer, { kind: 'internal', text: 'working', conversation }, 'a'.repeat(16));
    const entries = present(h.runtime.volumes.get(VOLUME), 'the main volume').entries;
    entries.set('sheets', { type: 'dir', owner: '1000:1000' });
    entries.set('sheets/c1.png', file(3_300_000));
    entries.set('bible-v1.json', file(1_200));
    expect(await h.supervisor.size(producer, { conversation, units: { shot: 2, merge: 1 } })).toEqual({
      // 5 used + the base's 6 + 2 × 39 + 9; 3,301,200 held + 1,000,000 + 2 × 132,500,000 + 22,000,000; 3 + 10 + 290 + 8.
      posts: 98,
      bytes: 291_301_200,
      entries: 1_000,
      returned: 1_000,
      fileBytes: 25_000_000,
      returnMs: 20_209,
    });
    expect(h.files.boundsOf('main').entries).toBe(1_000);
  });

  it('a second call with more units raises the figures, one with fewer leaves all four, and each tells every member again', async () => {
    const { conversation, producer } = await production();
    await h.supervisor.size(producer, { conversation, units: ONE_MINUTE_UNITS });
    const more = await h.supervisor.size(producer, {
      conversation,
      units: { ...ONE_MINUTE_UNITS, shot: 23, partReel: 4 },
    });
    expect(more).toEqual({
      posts: 1_789,
      bytes: 3_655_900_000,
      entries: 3_973,
      returned: 1_000,
      fileBytes: 80_000_000,
      // A part of four reels: 80,000,000 bytes at half the copy rate is 667 ms more than the 20 s.
      returnMs: 20_667,
    });
    expect(await h.supervisor.size(producer, { conversation, units: { shot: 1 } })).toEqual(more);
    expect(h.main.budgetOfConversation(conversation)).toEqual({ posts: 1_789, tokens: null });
    const raised = { bytes: 3_655_900_000, entries: 3_973, fileBytes: 80_000_000, returnMs: 20_667 };
    expect(h.boundsHeard.get(h.container(1))).toEqual([
      { bytes: 3_523_400_000, entries: 3_828, fileBytes: 25_000_000, returnMs: 20_209 },
      raised,
      raised,
    ]);
    expect(allowanceRecords().map((e) => e.fields['units'])).toEqual([
      ONE_MINUTE_UNITS,
      { ...ONE_MINUTE_UNITS, shot: 23, partReel: 4 },
      { shot: 1 },
    ]);
  });

  it('a size for one shot after a space filled to its figure admits that shot: 132,500,000 bytes and 145 entries beside the base', async () => {
    const { conversation, producer } = await production();
    // The space as its listing finds it: filled to 256,000,000 bytes in 1,000 entries, the default bounds.
    h.runtime.onListSpace = () =>
      Promise.resolve({
        kind: 'exited',
        code: 0,
        overflow: false,
        stderr: '',
        stdout: [
          ...Array.from({ length: 1_000 }, (_, i) => `file 256000 1 f${String(i).padStart(4, '0')}`),
          'vanished 0',
          'unnamed 0 0',
          'free 5000000000 200000000000',
          'end',
        ]
          .map((line) => `${line}\0`)
          .join(''),
      });
    const sized = await h.supervisor.size(producer, { conversation, units: { shot: 1 } });
    expect(sized).toEqual({
      posts: 45,
      bytes: 256_000_000 + 1_000_000 + 132_500_000,
      entries: 1_000 + 10 + 145,
      returned: 1_000,
      fileBytes: 25_000_000,
      returnMs: 20_209,
    });
    expect(allowanceRecords().map((e) => [e.fields['free'], e.fields['volumeBytes']])).toEqual([
      [5_000_000_000, 200_000_000_000],
    ]);
  });

  it('is never refused for free disk: with nothing free the figures are raised all the same, and the record says 0 free', async () => {
    const { conversation, producer } = await production();
    h.runtime.diskFreeBytes = 0;
    expect((await h.supervisor.size(producer, { conversation, units: ONE_MINUTE_UNITS })).bytes).toBe(3_523_400_000);
    expect(allowanceRecords().map((e) => e.fields['free'])).toEqual([0]);
  });

  it.each([
    [
      'an unknown unit',
      { shot: 1, scene: 2 },
      'units.scene names no unit of the allowance (its units: board, characterSheet, distinct, locationSheet, merge, part, partReel, reel, script, shot, variant)',
    ],
    ['a negative count', { shot: -1 }, 'units.shot must be a whole number from 0 to 1000000000000, not -1'],
    ['a fractional count', { merge: 1.5 }, 'units.merge must be a whole number from 0 to 1000000000000, not 1.5'],
  ])('refuses %s naming the figure, and changes nothing', async (_what, units, problem) => {
    const { conversation, producer } = await production();
    await expect(h.supervisor.size(producer, { conversation, units })).rejects.toStrictEqual(
      new AgentRequestInvalid(problem),
    );
    expect(h.main.budgetOfConversation(conversation)).toEqual({ posts: 32, tokens: null });
    expect(h.files.boundsOf('main')).toEqual({ ...DEFAULT_BOUNDS, returned: 1_000 });
    expect([h.boundsHeard.get(h.container(0)), allowanceRecords()]).toEqual([[], []]);
  });

  it('refuses a member in a conversation it holds no delivery in, and a conversation the channel does not hold', async () => {
    const { conversation, editor } = await production();
    await expect(h.supervisor.size(editor, { conversation, units: { shot: 1 } })).rejects.toStrictEqual(
      new AgentRequestInvalid(`editor-1 holds no delivery in conversation ${conversation}`),
    );
    await expect(h.supervisor.size(editor, { conversation: 'nope', units: { shot: 1 } })).rejects.toStrictEqual(
      new AgentRequestInvalid('editor-1 holds no delivery in conversation nope'),
    );
    expect(allowanceRecords()).toEqual([]);
  });

  it('refuses an agent of a team that declares no allowance: its channel has none', async () => {
    h = await harness({ root: await persistenceRoot(TEAMS), clock });
    await h.supervisor.launchTeam('plain', h.main, h.teamSink);
    const message = h.input('Hello.', 'ivy', 'pat-1');
    await until(() => {
      expect(h.inbox.get(h.container(0))).toHaveLength(1);
    });
    const pat = present(h.tokens.get(h.container(0)), "pat's token");
    await expect(
      h.supervisor.size(pat, { conversation: message.conversation, units: { shot: 1 } }),
    ).rejects.toStrictEqual(
      new AgentRequestInvalid(
        "pat-1's team declares no allowance for channel main: only a member of a team whose team.json has one sizes it",
      ),
    );
    expect(h.files.boundsOf('main')).toEqual({ ...DEFAULT_BOUNDS, returned: 1_000 });
  });

  // The short unit-test review of 80e54c15, R1-SEM-001: the team check itself, on the crew's own channel.
  it("refuses an agent launched alone beside the crew, naming whose allowance sizes the channel: only the crew's members size it, and nothing is raised", async () => {
    const { conversation } = await production();
    const alone = await h.supervisor.launchNew('greeter', h.main, h.sink);
    const message = h.input('Hello.', 'ivy', alone.handle);
    const container = h.container(2);
    await until(() => {
      expect(h.inbox.get(container)).toHaveLength(1);
    });
    const token = present(h.tokens.get(container), "the lone agent's token");
    await expect(
      h.supervisor.size(token, { conversation: message.conversation, units: ONE_MINUTE_UNITS }),
    ).rejects.toStrictEqual(
      new AgentRequestInvalid(
        `channel main is sized by the allowance of team crew: only its members size it, and ${alone.handle} is not one`,
      ),
    );
    expect([
      h.main.budgetOfConversation(message.conversation),
      h.main.budgetOfConversation(conversation),
      h.files.boundsOf('main'),
      [0, 1, 2].map((i) => h.boundsHeard.get(h.container(i))),
      allowanceRecords(),
    ]).toEqual([
      { posts: 32, tokens: null },
      { posts: 32, tokens: null },
      { ...DEFAULT_BOUNDS, returned: 1_000 },
      [[], [], []],
      [],
    ]);
  });

  // The short code reviews of 80e54c15, R1-RELIABILITY-002 and R1-DESIGN-003: each count is accepted, their product is not.
  it('refuses units that would size a figure past what a channel is sized to, naming the figure, and raises nothing: no bounds an agent would refuse are ever sent', async () => {
    const { conversation, producer } = await production();
    const bytes = FILM_ALLOWANCE.base.bytes + 10_000 * present(FILM_ALLOWANCE.units['shot'], 'the shot unit').bytes;
    expect(bytes).toBeGreaterThan(1_000_000_000_000);
    await expect(h.supervisor.size(producer, { conversation, units: { shot: 10_000 } })).rejects.toStrictEqual(
      new AgentRequestInvalid(
        `units would size the channel's bytes to ${String(bytes)}, past the most a channel is sized to, 1000000000000`,
      ),
    );
    expect([
      h.main.budgetOfConversation(conversation),
      h.files.boundsOf('main'),
      h.boundsHeard.get(h.container(0)),
      h.boundsHeard.get(h.container(1)),
      allowanceRecords(),
    ]).toEqual([{ posts: 32, tokens: null }, { ...DEFAULT_BOUNDS, returned: 1_000 }, [], [], []]);
    // The same call with counts a channel holds is accepted afterwards: the refusal left nothing behind.
    expect((await h.supervisor.size(producer, { conversation, units: ONE_MINUTE_UNITS })).bytes).toBe(3_523_400_000);
  });

  it('a team launch that fails takes its allowance back: the team launched again, its team.json changed meanwhile, is sized from the allowance it now declares', async () => {
    const root = await persistenceRoot(TEAMS);
    h = await harness({ root, clock });
    const [allow, disallow] = [vi.spyOn(h.files, 'allow'), vi.spyOn(h.files, 'disallow')];
    // The crew's second member exits before it connects: the launch fails and its first member is rolled back.
    let starts = 0;
    const connect = h.runtime.onStart;
    h.runtime.onStart = (spec) => {
      starts += 1;
      if (starts === 2) {
        queueMicrotask(() => {
          h.runtime.exit(spec.name, 1);
        });
        return;
      }
      connect(spec);
    };
    const failed = (await h.supervisor
      .launchTeam('crew', h.main, h.teamSink)
      .catch((e: unknown) => e)) as TeamLaunchFailed;
    expect([
      failed instanceof TeamLaunchFailed,
      failed.team,
      failed.member,
      failed.stillOnline,
      failed.message,
    ]).toEqual(failedEditor());
    // Its one claim given back, the space is under no allowance.
    expect([allow.mock.calls, disallow.mock.calls]).toEqual([[['main']], [['main']]]);
    h.runtime.onStart = connect;
    // The same team, a shot now 40 posts.
    const changed = {
      ...FILM_ALLOWANCE,
      units: { ...FILM_ALLOWANCE.units, shot: { ...FILM_ALLOWANCE.units['shot'], posts: 40 } },
    };
    await writeFile(
      join(root, 'teams', 'crew', 'team.json'),
      JSON.stringify({ ...JSON.parse(TEAMS['teams/crew/team.json']), allowance: changed }),
    );
    await h.supervisor.launchTeam('crew', h.main, h.teamSink);
    const message = h.input('Make a film.', 'ivy', 'producer-2');
    const producer = present(h.runtime.starts.at(-2), "the relaunched producer's start").name;
    await until(() => {
      expect(h.inbox.get(producer)).toHaveLength(1);
    });
    const sized = await h.supervisor.size(present(h.tokens.get(producer), "the producer's token"), {
      conversation: message.conversation,
      units: { shot: 1 },
    });
    // The base's 6 and the changed shot's 40: 45 would be the failed launch's allowance, kept.
    expect(sized.posts).toBe(46);
  });

  // The short code review of 80e54c15, R1-DESIGN-001: a failed launch gave back the channel's allowance and resumed
  // member whoever relied on them, so a second launch that came online whole beside it could neither size nor resume.
  it('a launch that fails while a second launch of the team is online gives back its own claim alone: the second’s members still size the channel and keep its resume record, and the space stays under the allowance', async () => {
    const resuming = {
      ...TEAMS,
      'teams/crew/team.json': JSON.stringify({
        ...JSON.parse(TEAMS['teams/crew/team.json']),
        resume: { member: 'producer', text: 'continue' },
      }),
    };
    h = await harness({ root: await persistenceRoot(resuming), clock });
    const allow = vi.spyOn(h.files, 'allow');
    const disallow = vi.spyOn(h.files, 'disallow');
    // The first launch's second member never connects, and exits only once the second launch is online whole.
    let starts = 0;
    let stuck: string | undefined;
    const connect = h.runtime.onStart;
    h.runtime.onStart = (spec) => {
      starts += 1;
      if (starts === 2) stuck = spec.name;
      else connect(spec);
    };
    const first = h.supervisor.launchTeam('crew', h.main, h.teamSink).catch((e: unknown) => e);
    await until(() => {
      expect(stuck).toBeDefined();
    });
    const second = await h.supervisor.launchTeam('crew', h.main, h.teamSink);
    // The first launch's editor never came onto the channel, so the second's is the first of that name.
    expect(second.map((a) => a.handle)).toEqual(['producer-2', 'editor-1']);
    h.runtime.exit(present(stuck, 'the stuck member'), 1);
    const failed = (await first) as TeamLaunchFailed;
    expect([failed instanceof TeamLaunchFailed, failed.team, failed.member]).toEqual([true, 'crew', 'editor']);
    // Claimed once for the channel, by the first launch; never given back, since the second still holds its claim.
    expect([allow.mock.calls, disallow.mock.calls]).toEqual([[['main']], []]);
    const producer = h.container(2);
    const message = h.input('Make a film.', 'ivy', 'producer-2');
    await until(() => {
      expect(h.inbox.get(producer)).toHaveLength(1);
    });
    const token = present(h.tokens.get(producer), "the second producer's token");
    expect((await h.supervisor.size(token, { conversation: message.conversation, units: { shot: 1 } })).posts).toBe(45);
    await h.supervisor.resume(token, { conversation: message.conversation, resume: true });
    expect(await h.state.readResume('main')).toEqual({
      resume: true,
      user: 'ivy',
      conversation: message.conversation,
      message: message.conversation,
      at: NOW,
    });
  });

  // The short unit-test review of 76c3c420, R1-SEM-001: the resumed member's claim, given back and forgotten as the
  // allowance's is — shown by another team, which resumes another member, coming onto the channel afterwards.
  it("a failed launch gives back the member it named to resume, and a channel's stop forgets it: another team launched onto the channel afterwards keeps its own resume record", async () => {
    const two = {
      ...TEAMS,
      'teams/crew/team.json': JSON.stringify({
        ...JSON.parse(TEAMS['teams/crew/team.json']),
        resume: { member: 'producer', text: 'continue' },
      }),
      'teams/unit/team.json': JSON.stringify({
        id: 'unit',
        description: 'Another team that resumes its own entry member.',
        persist: ['files'],
        entry: 'lead',
        resume: { member: 'lead', text: 'go on' },
        members: [{ name: 'lead', recipe: 'lead.json' }],
      }),
      'teams/unit/lead.json': member('lead'),
    };
    /** `unit` launched onto main, its lead given a message and keeping its record: what the store then holds. */
    const unitResumes = async (handle: string) => {
      await h.supervisor.launchTeam('unit', h.main, h.teamSink);
      const lead = present(h.runtime.starts.at(-1), "the unit lead's start").name;
      const message = h.input('Go.', 'ivy', handle);
      await until(() => {
        expect(h.inbox.get(lead)).toHaveLength(1);
      });
      await h.supervisor.resume(present(h.tokens.get(lead), "the lead's token"), {
        conversation: message.conversation,
        resume: true,
      });
      h.ack(lead, present(h.inbox.get(lead)?.[0], "the lead's delivery"));
      return [await h.state.readResume('main'), message.conversation] as const;
    };
    const kept = (conversation: string) => ({
      resume: true,
      user: 'ivy',
      conversation,
      message: conversation,
      at: NOW,
    });

    // The crew's launch fails at its second member.
    h = await harness({ root: await persistenceRoot(two), clock });
    let starts = 0;
    const connect = h.runtime.onStart;
    h.runtime.onStart = (spec) => {
      starts += 1;
      if (starts === 2)
        queueMicrotask(() => {
          h.runtime.exit(spec.name, 1);
        });
      else connect(spec);
    };
    const failed = (await h.supervisor
      .launchTeam('crew', h.main, h.teamSink)
      .catch((e: unknown) => e)) as TeamLaunchFailed;
    expect([failed instanceof TeamLaunchFailed, failed.member]).toEqual([true, 'editor']);
    h.runtime.onStart = connect;
    const [afterFailure, first] = await unitResumes('lead-1');
    expect(afterFailure).toEqual(kept(first));
    await h.supervisor.stopAll('the first half is over');

    // The crew online whole, then its channel stopped and its saved state reset.
    h = await harness({ root: await persistenceRoot(two), clock });
    await h.supervisor.launchTeam('crew', h.main, h.teamSink);
    expect(await h.supervisor.stopChannel('main', 'cli', () => undefined)).toEqual(['producer-1', 'editor-1']);
    await h.state.reset({ channel: 'main' });
    const [afterStop, second] = await unitResumes('lead-1');
    expect(afterStop).toEqual(kept(second));
  });

  // The short unit-test review of 80e54c15, R1-SEM-004: what R32's own space_full post tells the user to do.
  it("a channel's stop forgets its allowance with its space, and the crew launched onto it again puts the new space under its allowance: sized again from the team's figures", async () => {
    const { conversation, producer } = await production();
    const allow = vi.spyOn(h.files, 'allow');
    await h.supervisor.size(producer, { conversation, units: ONE_MINUTE_UNITS });
    h.ack(h.container(0), present(h.inbox.get(h.container(0))?.[0], "the producer's delivery"));
    expect(await h.supervisor.stopChannel('main', 'cli', () => undefined)).toEqual(['producer-1', 'editor-1']);
    expect(h.files.exists('main')).toBe(false);
    await h.supervisor.launchTeam('crew', h.main, h.teamSink);
    // The new space is under the allowance: claimed again, where a claim the stop left behind would have said it was.
    expect(allow.mock.calls).toEqual([['main']]);
    const relaunched = h.container(2);
    const message = h.input('continue', 'ivy', 'producer-2');
    await until(() => {
      expect(h.inbox.get(relaunched)).toHaveLength(1);
    });
    // The raised bounds came back with the saved files (R34); a size from the relaunched producer answers from the
    // team's allowance: nothing held, the base and one shot against the 1,750 posts a new conversation does not have.
    expect(h.files.boundsOf('main')).toEqual({
      bytes: 3_523_400_000,
      entries: 3_828,
      returned: 1_000,
      fileBytes: 25_000_000,
      returnMs: 20_209,
    });
    const sized = await h.supervisor.size(present(h.tokens.get(relaunched), "the relaunched producer's token"), {
      conversation: message.conversation,
      units: { shot: 1 },
    });
    expect([sized.posts, sized.bytes]).toEqual([45, 3_523_400_000]);
  });
});

// docs/plans/archive/film-crew.md R32a: a team that declares an allowance keeps every returned file of its channel.
describe('returned files under an allowance (film-crew R32a)', { timeout: 30_000 }, () => {
  const SPAN = 'a'.repeat(16);

  it("the crew's channel drops no returned file: its 1,001st reply with a file is refused returned_full and nothing is posted, until a size call raises the figure", async () => {
    const { conversation, producer } = await production();
    present(h.runtime.volumes.get(VOLUME), 'the main volume').entries.set('out.txt', file(7));
    await h.supervisor.size(producer, { conversation, units: ONE_MINUTE_UNITS });
    const reply = { conversation, text: 'Here.', files: ['/channel/out.txt'] };
    const first = await h.supervisor.postWithFiles(producer, reply, SPAN);
    if (!first.ok) throw new Error(first.rule);
    for (let i = 1; i < 1_000; i += 1) expect((await h.supervisor.postWithFiles(producer, reply, SPAN)).ok).toBe(true);
    const posted = h.main.postsUsed(conversation);
    expect(await h.supervisor.postWithFiles(producer, reply, SPAN)).toEqual({
      ok: false,
      file: '/channel/out.txt',
      rule: 'channel main keeps 1000 returned files of the 1000 its allowance gives, and none is dropped: 1 more would pass it',
      reason: 'returned_full',
    });
    expect([h.main.postsUsed(conversation), h.files.recordsHeld('main')]).toEqual([posted, 1_000]);
    // A size call counts what is held: 1,000 kept, the base's 2 and a shot's 12.
    expect((await h.supervisor.size(producer, { conversation, units: { shot: 1 } })).returned).toBe(1_014);
    expect((await h.supervisor.postWithFiles(producer, reply, SPAN)).ok).toBe(true);
    // The first file of the production still downloads by its id.
    const message = first.message as ConversationMessage;
    const id = present(present(message.files, "the first reply's files")[0], 'its file').id;
    const bytes: Buffer[] = [];
    expect(
      await h.files.download(id, {
        begin: () => undefined,
        write: (chunk) => {
          bytes.push(chunk);
          return Promise.resolve();
        },
      }),
    ).toEqual({ ok: true });
    expect(Buffer.concat(bytes)).toEqual(Buffer.alloc(7, 1));
  }, 30_000);

  it('a team that declares no allowance keeps its newest 1,000, as before: the 1,001st returned file drops the first', async () => {
    h = await harness({ root: await persistenceRoot(TEAMS), clock });
    await h.supervisor.launchTeam('solo', h.main, h.teamSink);
    present(h.runtime.volumes.get(VOLUME), 'the main volume').entries.set('out.txt', file(7));
    const returned = () =>
      h.files.returnFiles({
        channel: 'main',
        conversation: 'c1',
        user: 'ivy',
        handle: 'kim-1',
        paths: ['/channel/out.txt'],
      });
    for (let i = 0; i < 1_001; i += 1) expect((await returned()).ok).toBe(true);
    expect(h.files.recordsHeld('main')).toBe(1_000);
  }, 30_000);
});

describe('an allowance of posts alone (the image team, release 0.2.11)', { timeout: 30_000 }, () => {
  it('sizes the conversation to its 53 posts and leaves the space as it was: its bounds unchanged, the 1,001st returned file dropping the first', async () => {
    h = await harness({ root: await persistenceRoot(TEAMS), clock });
    await h.supervisor.launchTeam('painters', h.main, h.teamSink);
    const message = h.input('Draw a mug.', 'ivy', 'director-1');
    await until(() => {
      expect(h.inbox.get(h.container(0))).toHaveLength(1);
    });
    const director = present(h.tokens.get(h.container(0)), "the director's token");
    expect(h.files.boundsOf('main')).toEqual({ ...DEFAULT_BOUNDS, returned: 1_000 });
    const sized = await h.supervisor.size(director, { conversation: message.conversation, units: { build: 1 } });
    expect([sized.posts, h.main.budgetOfConversation(message.conversation)]).toEqual([53, { posts: 53, tokens: null }]);
    // The space's figures as they were; only the return bound is the one every size call derives from the largest file,
    // the 20 s and a 25,000,000-byte copy at half of 240,000,000 bytes a second.
    expect(h.files.boundsOf('main')).toEqual({ ...DEFAULT_BOUNDS, returned: 1_000, returnMs: 20_209 });
    present(h.runtime.volumes.get(VOLUME), 'the main volume').entries.set('out.txt', file(7));
    const returned = () =>
      h.files.returnFiles({
        channel: 'main',
        conversation: message.conversation,
        user: 'ivy',
        handle: 'director-1',
        paths: ['/channel/out.txt'],
      });
    for (let i = 0; i < 1_001; i += 1) expect((await returned()).ok).toBe(true);
    expect(h.files.recordsHeld('main')).toBe(1_000);
  }, 30_000);
});

describe('AgentSupervisor.space (film-crew R32, R32b)', { timeout: 30_000 }, () => {
  it("answers what the listing of the caller's channel space finds, and colima's disk as that listing read it", async () => {
    const { editor } = await production();
    const entries = present(h.runtime.volumes.get(VOLUME), 'the main volume').entries;
    entries.set('reels', { type: 'dir', owner: '1000:1000' });
    entries.set('reels/r1.mp4', file(20_000));
    entries.set('link', { type: 'link', target: 'reels/r1.mp4' });
    h.runtime.diskFreeBytes = 31_457_476_608;
    h.runtime.diskBytes = 210_778_099_712;
    h.runtime.calls.length = 0;
    expect(await h.supervisor.space(editor)).toEqual({
      bytes: 20_000,
      entries: 3,
      free: 31_457_476_608,
      volumeBytes: 210_778_099_712,
    });
    // One page of the listing, and never a copy of /channel.
    expect(h.runtime.calls).toEqual([`listSpace ${VOLUME} "" 10000`]);
  });

  it('refuses a token that is no running agent', async () => {
    await production();
    await expect(h.supervisor.space('nope')).rejects.toStrictEqual(
      new AgentRequestInvalid('token is not a running agent'),
    );
  });
});
