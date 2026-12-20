// What the director does with one try of a consult (docs/plans/archive/model-training-team.md R3, R13, R36; the build notes'
// answer forms: "the director asks once more when they are not"): an answer read by its member's forms, a refusal for
// memory, or a consult past its bound. The turns that send the consult and receive its answer as a later delivery
// call this on each try; it decides, from the try alone, whether to use the answer, ask once more or end the run.

/** One try of a consult, as the turn that made it saw it. */
export type ConsultTry =
  | { readonly kind: 'answer'; readonly text: string }
  | { readonly kind: 'refused'; readonly reason: string }
  | { readonly kind: 'timeout' }
  /**
   * An answer after which the channel's shared space held files the director did not put there, which it removed
   * (R14 (2)): the consult is malformed, whatever the answer says.
   */
  | { readonly kind: 'left'; readonly files: readonly string[] };

/** A member's answer read by its forms: the value the director uses, or the fault that makes it malformed. */
export type FormRead<T> = { readonly ok: true; readonly value: T } | { readonly ok: false; readonly fault: string };

/** What follows one try: use the value; ask once more, saying why; or end the run with one of R3's lines. */
export type ConsultStep<T> =
  | { readonly next: 'use'; readonly value: T }
  | { readonly next: 'ask-again'; readonly why: string }
  | { readonly next: 'end'; readonly result: string; readonly detail: string };

/** "a", "a and b", "a, b and c". */
function listed(names: readonly string[]): string {
  return names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names.at(-1) ?? ''}`;
}

/** Why an answer that left `files` in the channel's shared space is refused (R14 (2)). */
const leftFault = (files: readonly string[]): string =>
  `it left ${listed(files)} in the channel's shared space, which the director removed`;

/**
 * The step after try `attempt` (1 or 2) of a consult of `member` (R3): a refusal for memory ends the run `stopped:
 * insufficient resources` at once (R6); an answer that does not read by its forms, or a try past its bound, is asked
 * once more, and a second ends the run `stopped: consult <member> (malformed)` or `(timeout)`; an answer that left files
 * in the channel's shared space is malformed (R14 (2)). Any other refusal is
 * not a run's result but a harness defect, and throws naming it (PRINCIPLES §9).
 */
export function consultStep<T>(
  member: string,
  attempt: 1 | 2,
  tried: ConsultTry,
  read: (text: string) => FormRead<T>,
): ConsultStep<T> {
  if (tried.kind === 'refused') {
    if (tried.reason === 'insufficient_resources')
      return { next: 'end', result: 'stopped: insufficient resources', detail: `consult ${member}: ${tried.reason}` };
    throw new Error(`consult ${member} was refused ${tried.reason}: not a run's result (R3)`);
  }
  if (tried.kind === 'timeout')
    return attempt === 1
      ? { next: 'ask-again', why: 'the consult passed its bound' }
      : { next: 'end', result: `stopped: consult ${member} (timeout)`, detail: 'the consult passed its bound twice' };
  const answer = tried.kind === 'left' ? { ok: false as const, fault: leftFault(tried.files) } : read(tried.text);
  if (answer.ok) return { next: 'use', value: answer.value };
  return attempt === 1
    ? { next: 'ask-again', why: answer.fault }
    : { next: 'end', result: `stopped: consult ${member} (malformed)`, detail: answer.fault };
}
