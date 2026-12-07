// The application contract's registry (docs/plans/applications.md, Version 1, R61, A44): the capability and event-type
// lists of src/app-kit/contract.ts against the snapshot of contract 1.0 recorded here. While `major` is 1 no name may be
// removed or changed; while `minor` is 0 none may be added. The check is a function of its own, so the test also shows
// it failing on a fixture registry that removes a name with `major` still 1, and on one that adds a name with `minor`
// still 0.

import { describe, expect, it } from 'vitest';

import { CAPABILITIES, CONTRACT, EVENT_TYPES } from '../../src/app-kit/contract.js';

interface Registry {
  readonly contract: { readonly major: number; readonly minor: number };
  readonly capabilities: readonly string[];
  readonly events: readonly string[];
}

/**
 * Contract 1.3 (R61; Version 1.4, R114; R125; image-generation R45): the lists a bundle built against it may rely on.
 * 1.1 added the host's optional `save`, a method and not a list's name; 1.2 the event `model_start`; 1.3 the optional
 * `model` of `model_start` and `model_done`, a field and not a list's name.
 */
const RECORDED: Registry = {
  contract: { major: 1, minor: 3 },
  capabilities: ['channels.say', 'channels.watch', 'files.attach', 'files.view', 'licences.agree', 'run.launch'],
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
  it('equals its recorded snapshot of contract 1.3', () => {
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
      'event gaps added while minor is 3',
    ]);
  });

  it('fails a fixture registry that adds a name while minor is 3, and passes it once minor is raised', () => {
    const added: Registry = { ...RECORDED, capabilities: [...RECORDED.capabilities, 'run.stop'] };
    expect(registryProblems(RECORDED, added)).toEqual(['capability run.stop added while minor is 3']);
    expect(registryProblems(RECORDED, { ...added, contract: { major: 1, minor: 4 } })).toEqual([]);
  });

  it('passes any change once major is raised', () => {
    expect(registryProblems(RECORDED, { contract: { major: 2, minor: 0 }, capabilities: [], events: [] })).toEqual([]);
  });
});
