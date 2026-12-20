// The coding team's result lines (docs/plans/archive/coding-team.md R17): the one line a run ends with, written by the
// director from its own record, and read by the daemon at the copy-out, which treats as accepted only a line that is
// exactly one of R17's three `accepted:` forms, with whole numbers where they have <N>, <M> and <L> (R5). A result that
// is not accepted is never fast-forwarded (R7). Wired into nothing yet: the director's protocol and the copy-out's team
// additions are step 7's.

/** A profiled command, by its profile key (R15). */
type ProfiledCommand = 'test' | 'lint' | 'typecheck' | 'coverage';

/** Each reason another requirement words, in its words (R8, R15, R16, R33, R36; R27's `time budget reached` withdrawn with the director's deadline, the owner's record `coding-team-production-bounds` (b)). */
type WordedReason =
  | 'workspace over 16 GiB'
  | 'no test procedure found'
  | 'the new tests pass before the change'
  | 'the post budget could not be raised'
  | 'consult budget reached'
  | 'install failed'
  | 'install wrote outside ignored paths'
  | 'installed files over 1 GiB';

/** How a run ended: one case for each row of R17's table. */
export type RunResult =
  | { readonly kind: 'converged'; readonly lows: number }
  | { readonly kind: 'capped'; readonly mediums: number; readonly lows: number }
  | { readonly kind: 'command-failed'; readonly command: ProfiledCommand; readonly exit: number }
  | { readonly kind: 'highs-open'; readonly highs: number }
  | { readonly kind: 'incomplete'; readonly round: number }
  | { readonly kind: 'blocked'; readonly member: string; readonly reason: string }
  | { readonly kind: 'coder-sessions' }
  | { readonly kind: 'failed-twice'; readonly member: string }
  | { readonly kind: 'reason'; readonly reason: WordedReason };

/** The most characters of a member's BLOCKED reason a line keeps (R17). */
const BLOCKED_REASON_MAX = 200;

/** The first `count` characters of `text`, a character being one grapheme, so none is split. */
function firstCharacters(text: string, count: number): string {
  const segments = new Intl.Segmenter('en', { granularity: 'grapheme' }).segment(text);
  return Array.from(segments, (s) => s.segment)
    .slice(0, count)
    .join('');
}

/** R17's line for `result`, exactly. */
export function resultLine(result: RunResult): string {
  switch (result.kind) {
    case 'converged':
      return result.lows === 0 ? 'accepted: converged' : `accepted: converged with ${String(result.lows)} lows listed`;
    case 'capped':
      return `accepted: capped at round 3 with ${String(result.mediums)} mediums and ${String(result.lows)} lows listed`;
    case 'command-failed':
      return `not accepted: ${result.command} failed at the end (exit ${String(result.exit)})`;
    case 'highs-open':
      return `not accepted: ${String(result.highs)} highs open at round 3`;
    case 'incomplete':
      return `not accepted: round ${String(result.round)} incomplete`;
    case 'blocked':
      return `not accepted: blocked: ${result.member}: ${firstCharacters(result.reason, BLOCKED_REASON_MAX)}`;
    case 'coder-sessions':
      return 'not accepted: the coder did not make the tests pass in 5 sessions';
    case 'failed-twice':
      return `not accepted: ${result.member} failed twice`;
    case 'reason':
      return `not accepted: ${result.reason}`;
  }
}

/** The reply's line when the daemon refuses the copy-out, in place of the director's (R17, R5). */
export function copyOutRefusedLine(reason: string): string {
  return `not accepted: copy-out refused: ${reason}`;
}

/** A whole number from 0, with no sign, point or leading zero. */
const WHOLE = '(0|[1-9][0-9]*)';
/** R17's three accepted forms, each matched whole: "accepted: converged with 3 lows listed", not "accepted: maybe". */
const ACCEPTED = new RegExp(
  `^accepted: (converged|converged with ${WHOLE} lows listed|capped at round 3 with ${WHOLE} mediums and ${WHOLE} lows listed)$`,
);

/** Whether a copy-out request's `result` is accepted (R5): exactly one of R17's three `accepted:` forms. */
export function isAcceptedResult(result: unknown): boolean {
  return typeof result === 'string' && ACCEPTED.test(result);
}
