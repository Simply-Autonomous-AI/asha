// What `node --test` said of one named test, from its output in either reporter it prints to a pipe: TAP on Node 22
// (`ok <n> - <name>`, `not ok <n> - <name>`) and the spec reporter on Node 24 (`✔ <name> (<ms>ms)`, `✖ <name> (<ms>ms)`)
// (docs/plans/archive/node-24-upgrade.md R9; tests/unit/node-test-verdicts.test.ts).

/** A test's verdict as one reporter line gives it. */
export type Verdict = 'ok' | 'not ok';

const TAP_PREFIXES: readonly (readonly [string, Verdict])[] = [
  ['not ok ', 'not ok'],
  ['ok ', 'ok'],
];
const SPEC_MARKS: readonly (readonly [string, Verdict])[] = [
  ['✔ ', 'ok'],
  ['✖ ', 'not ok'],
];
/**
 * A TAP test number: matches "1" and "12"; rejects "", "1a" and " 1". Tester:
 * https://regex101.com/?regex=%5E%5Cd%2B%24&testString=12
 */
const TEST_NUMBER = /^\d+$/;

/** The verdict a TAP line gives `name`, or null when the line is not `[not ]ok <n> - <name>`. */
function tapVerdict(line: string, name: string): Verdict | null {
  const found = TAP_PREFIXES.find(([prefix]) => line.startsWith(prefix));
  if (found === undefined) return null;
  const rest = line.slice(found[0].length);
  const dash = rest.indexOf(' - ');
  const number = rest.slice(0, dash);
  const numbered = dash > 0 && TEST_NUMBER.test(number);
  return numbered && rest.slice(dash + ' - '.length) === name ? found[1] : null;
}

/** The verdict a spec-reporter line gives `name`, or null when the line is not `✔|✖ <name>[ (<ms>ms)]`. */
function specVerdict(line: string, name: string): Verdict | null {
  const found = SPEC_MARKS.find(([mark]) => line === `${mark}${name}` || line.startsWith(`${mark}${name} (`));
  return found === undefined ? null : found[1];
}

/** Every verdict `output` gives the test `name`, in order, from TAP or spec lines; none when it names no such test. */
export function testVerdicts(output: string, name: string): Verdict[] {
  return output
    .split('\n')
    .map((line) => line.trimStart())
    .flatMap((line) => {
      const verdict = tapVerdict(line, name) ?? specVerdict(line, name);
      return verdict === null ? [] : [verdict];
    });
}
