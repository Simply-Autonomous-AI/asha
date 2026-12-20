// What `node --test` said of one named test, read from either reporter: the TAP that Node 22 prints to a pipe and the
// spec reporter that Node 24 prints there (docs/plans/archive/node-24-upgrade.md R9). The coding team's agent suite read TAP only,
// and went red in the whole gate at 6a7f76998 on its Node 24 member image although the test had passed (PRINCIPLES §21).
import { describe, expect, it } from 'vitest';

import { testVerdicts } from '../helpers/node-test-verdicts.js';

const NAME = 'the ignored paths hold what the install left';

describe('testVerdicts reads one test in both reporters (node-24-upgrade R9)', () => {
  it.each([
    // Recorded: CT-1 at 1b69ae949, Node 22 (evals/probes/coding-team-2026-11-27/studio/records/a29-ct1-1b69ae94).
    ['Node 22 TAP, passed', `TAP version 13\nok 1 - ${NAME}\n  ---\n  duration_ms: 0.4\n  ...\n# pass 5`, ['ok']],
    ['Node 22 TAP, indented', `    ok 1 - ${NAME}`, ['ok']],
    ['Node 22 TAP, failed', `not ok 1 - ${NAME}\n  ---`, ['not ok']],
    // Recorded: the whole gate at 6a7f76998 on the studio, the member on Node 24.22.3.
    ['Node 24 spec, passed', `✔ ${NAME} (0.433753ms)\n✔ sum adds a list of numbers (0.497503ms)\nℹ tests 5`, ['ok']],
    ['Node 24 spec, failed', `✖ ${NAME} (0.797047ms)`, ['not ok']],
  ] as const)('%s', (_, output, expected) => {
    expect(testVerdicts(output, NAME)).toEqual(expected);
  });

  it('finds no verdict for another test, a name that only ends the same, or a line that only mentions it', () => {
    expect(testVerdicts('ok 2 - sum adds a list of numbers\n✔ sum adds a list of numbers (0.4ms)', NAME)).toEqual([]);
    expect(testVerdicts(`ok 3 - not ${NAME}\n✔ not ${NAME} (1ms)`, NAME)).toEqual([]);
    expect(testVerdicts(`# Subtest: ${NAME}\nthe test ${NAME} ran`, NAME)).toEqual([]);
  });
});
