// A message's default addressee (src/shared/recipient.ts; docs/plans/archive/team-default-recipient.md R3–R6, A4): worked out
// from the channel's online agents alone, the same for the CLI and the portal.

import { describe, expect, it } from 'vitest';

import { defaultRecipient, EVERYONE, type RecipientCandidate } from '../../src/shared/recipient.js';

/** A member of `team`, whose entry is `teamEntry`; it is that entry when its handle less `-<n>` is. */
const member = (handle: string, team: string, teamEntry: string): RecipientCandidate => ({
  handle,
  team,
  teamEntry,
  entry: handle.replace(/-\d+$/, '') === teamEntry,
});
/** An agent launched alone. */
const alone = (handle: string): RecipientCandidate => ({ handle, team: null, teamEntry: null, entry: false });

describe('defaultRecipient (team-default-recipient R3–R6)', () => {
  it('names everyone with no agent online, and with only agents launched alone (R4)', () => {
    expect([defaultRecipient([]), defaultRecipient([alone('hewo-1'), alone('hewo-2')])]).toEqual([
      { kind: 'everyone' },
      { kind: 'everyone' },
    ]);
  });

  it("names the one team's entry member, wherever it is in the list (R3)", () => {
    expect(
      defaultRecipient([
        member('prompt-analyst-1', 'video_generation', 'generator'),
        member('generator-1', 'video_generation', 'generator'),
        member('visual-critic-1', 'video_generation', 'generator'),
      ]),
    ).toEqual({ kind: 'agent', handle: 'generator-1', team: 'video_generation' });
  });

  it('names everyone for the one team whose entry is everyone (R4)', () => {
    expect(
      defaultRecipient([member('greeter-1', 'self-select', EVERYONE), member('translator-1', 'self-select', EVERYONE)]),
    ).toEqual({ kind: 'everyone' });
  });

  it("is absent when the one team's entry member is not online, naming the team and the entry (R6)", () => {
    expect(defaultRecipient([member('helper-1', 'delegation', 'lead')])).toEqual({
      kind: 'absent',
      team: 'delegation',
      entry: 'lead',
    });
  });

  it("is ambiguous for two teams, naming each team's entry handle (or everyone) and each agent alone, sorted (R5)", () => {
    expect(
      defaultRecipient([
        member('generator-1', 'video_generation', 'generator'),
        member('writer-1', 'video_generation', 'generator'),
        member('director-1', 'image_generation', 'director'),
        member('greeter-1', 'self-select', EVERYONE),
        alone('hewo-1'),
      ]),
    ).toEqual({ kind: 'ambiguous', choices: ['director-1', EVERYONE, 'generator-1', 'hewo-1'] });
  });

  it('is ambiguous for one team beside an agent launched alone (R5)', () => {
    expect(defaultRecipient([member('lead-1', 'delegation', 'lead'), alone('hewo-1')])).toEqual({
      kind: 'ambiguous',
      choices: ['hewo-1', 'lead-1'],
    });
  });

  it('is ambiguous for one team launched twice on the channel, naming both entries (R5)', () => {
    expect(defaultRecipient([member('lead-2', 'delegation', 'lead'), member('lead-1', 'delegation', 'lead')])).toEqual({
      kind: 'ambiguous',
      choices: ['lead-1', 'lead-2'],
    });
  });

  it("throws on a team member that carries no team's entry: a daemon defect, never a guess", () => {
    expect(() => defaultRecipient([{ handle: 'lead-1', team: 'delegation', teamEntry: null, entry: false }])).toThrow(
      "team delegation's agents carry no entry: a daemon defect",
    );
  });
});
