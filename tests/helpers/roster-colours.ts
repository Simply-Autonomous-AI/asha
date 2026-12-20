// The colour clashes of teams' rosters, as tests/unit/agent-colour.test.ts and its internal twin, tests/unit/
// agent-colour-tree.test.ts, both read them (docs/plans/archive/portal-agent-activity.md R2; docs/plans/archive/oss-release.md R12).

import { AgentColours } from '../../src/portal/agent-colour.js';

/** Each team of `teams` whose members, seeded as a watch seeds its roster, do not all get their own colour, named. */
export function rosterClashes(
  teams: readonly { readonly file: string; readonly members: readonly string[] }[],
): string[] {
  return teams.flatMap(({ file, members }) => {
    const colours = new AgentColours();
    colours.seed(
      file,
      members.map((m) => `${m}-1`),
    );
    const indexes = members.map((m) => colours.of(file, `${m}-1`));
    return new Set(indexes).size === members.length ? [] : [`${file}: ${members.join(', ')} → ${indexes.join(', ')}`];
  });
}
