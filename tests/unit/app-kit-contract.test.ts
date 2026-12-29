// The application contract's registry (docs/plans/archive/applications.md, Version 1, R61, A44): the capability and event-type
// lists of src/app-kit/contract.ts against the snapshot of contract 1.7 recorded here (1.7, docs/plans/chat-vera.md R3, added `say`'s optional `timeZone`, no name of a list; 1.6, docs/plans/chat.md "Capabilities",
// added the capability `modules.setup`; 1.5, step 9, `api.call`). While `major` is 1 no name may be removed or changed; while `minor` is the recorded one none
// may be added. The check is a function of its own, so the test also shows
// it failing on a fixture registry that removes a name with `major` still 1, and on one that adds a name with `minor`
// still 0.

import { describe, expect, it } from 'vitest';

import {
  CAPABILITIES,
  CONTRACT,
  EVENT_TYPES,
  SEND_LABEL,
  TIME_ZONE_MAX_CHARS,
  TIME_ZONE_MINOR,
} from '../../src/app-kit/contract.js';

interface Registry {
  readonly contract: { readonly major: number; readonly minor: number };
  readonly capabilities: readonly string[];
  readonly events: readonly string[];
}

/**
 * Contract 1.7 (R61; Version 1.4, R114; R125; image-generation R45; chat step 9): the lists a bundle built against it
 * may rely on. 1.1 added the host's optional `save`, a method and not a list's name; 1.2 the event `model_start`; 1.3
 * the optional `model` of `model_start` and `model_done`, a field and not a list's name; 1.4 an upload's optional
 * `reusable` and the refusal `upload-gone` (R82), neither a list's name; 1.5 the capability `api.call` and with it the
 * host's optional `api`, and the optional `text` of `model_delta`; 1.6 the capability `modules.setup` and with it the
 * host's optional `modules` (docs/plans/chat.md, "Capabilities"); 1.7 the optional `timeZone` of `say`'s options, a field and
 * not a list's name (docs/plans/chat-vera.md R3).
 */
const RECORDED: Registry = {
  contract: { major: 1, minor: 7 },
  capabilities: [
    'api.call',
    'channels.say',
    'channels.watch',
    'files.attach',
    'files.view',
    'licences.agree',
    'modules.setup',
    'run.launch',
  ],
  events: [
    'agent_joined',
    'agent_left',
    'error',
    'gap',
    'message',
    'model_delta',
    'model_done',
    'model_start',
    'tool_done',
    'tool_progress',
    'tool_start',
  ],
};

/** What a registry breaks against the recorded one: a name gone with the same major, a name added with the same minor. */
function registryProblems(recorded: Registry, current: Registry): readonly string[] {
  if (current.contract.major !== recorded.contract.major) return [];
  const lists = [
    ['capability', recorded.capabilities, current.capabilities],
    ['event', recorded.events, current.events],
  ] as const;
  return lists.flatMap(([what, before, now]) => [
    ...before
      .filter((name) => !now.includes(name))
      .map((name) => `${what} ${name} removed while major is ${String(current.contract.major)}`),
    ...(current.contract.minor === recorded.contract.minor
      ? now
          .filter((name) => !before.includes(name))
          .map((name) => `${what} ${name} added while minor is ${String(current.contract.minor)}`)
      : []),
  ]);
}

const CURRENT: Registry = { contract: CONTRACT, capabilities: CAPABILITIES, events: EVENT_TYPES };

describe('the contract registry (R61, A44)', () => {
  it('equals its recorded snapshot of contract 1.7', () => {
    expect(CURRENT).toEqual(RECORDED);
    expect(registryProblems(RECORDED, CURRENT)).toEqual([]);
  });

  it('lists each capability once, sorted by code unit', () => {
    const byCodeUnit = (a: string, b: string): number => (a < b ? -1 : Number(a > b));
    expect([...CAPABILITIES]).toEqual([...new Set(CAPABILITIES)].sort(byCodeUnit));
    expect([...EVENT_TYPES]).toEqual([...new Set(EVENT_TYPES)].sort(byCodeUnit));
  });

  it('fails a fixture registry that removes a name while major is 1', () => {
    const removed: Registry = { ...RECORDED, capabilities: RECORDED.capabilities.filter((c) => c !== 'files.view') };
    expect(registryProblems(RECORDED, removed)).toEqual(['capability files.view removed while major is 1']);
  });

  it('fails a fixture registry that renames an event while major is 1', () => {
    const renamed: Registry = { ...RECORDED, events: RECORDED.events.map((e) => (e === 'gap' ? 'gaps' : e)) };
    expect(registryProblems(RECORDED, renamed)).toEqual([
      'event gap removed while major is 1',
      'event gaps added while minor is 7',
    ]);
  });

  it('fails a fixture registry that adds a name while minor is 7, and passes it once minor is raised', () => {
    const added: Registry = { ...RECORDED, capabilities: [...RECORDED.capabilities, 'run.stop'] };
    expect(registryProblems(RECORDED, added)).toEqual(['capability run.stop added while minor is 7']);
    expect(registryProblems(RECORDED, { ...added, contract: { major: 1, minor: 8 } })).toEqual([]);
  });

  it('passes any change once major is raised', () => {
    expect(registryProblems(RECORDED, { contract: { major: 2, minor: 0 }, capabilities: [], events: [] })).toEqual([]);
  });
});

// chat step 9 (R42): the rule a send's `thread` and `key` are each held to, in the contract for the page and for the website
// that copies it; the daemon's own copy, in the shared protocol, is held equal to it by tests/unit/app-shell-local-host.dom.test.ts.
describe("a send's thread and key (chat step 9, R42)", () => {
  it.each(['a', 'week-42', 'send_7', 'A-Z_a-z-0-9', '0', '-', '_', 'x'.repeat(64)])('takes %j', (label) => {
    expect(SEND_LABEL.test(label)).toBe(true);
  });

  it.each(['', 'a b', 'a/b', 'a.b', 'é', 'a\nb', 'x'.repeat(65), ' a', 'a ', 'a\n'])('refuses %j', (label) => {
    expect(SEND_LABEL.test(label)).toBe(false);
  });

  it('is anchored at both ends and carries no flag that would loosen it', () => {
    expect([SEND_LABEL.source, SEND_LABEL.flags]).toEqual(['^[A-Za-z0-9_-]{1,64}$', '']);
  });
});

// chat-vera R3: the minor that added `say`'s `timeZone` and its bound are one pair of constants, which the page and the local
// host both read, so neither can drift from the contract.
describe('the contract that has say’s timeZone (1.7)', () => {
  it('is the contract’s own minor 7 and a name of at most 64 characters, and the kit is not behind it', () => {
    expect([TIME_ZONE_MINOR, TIME_ZONE_MAX_CHARS]).toEqual([7, 64]);
    expect(CONTRACT.minor).toBeGreaterThanOrEqual(TIME_ZONE_MINOR);
  });
});
