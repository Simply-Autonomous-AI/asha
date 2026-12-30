// The login notice's number, and which stored numbers still count as agreed (docs/plans/chat.md, "Consent. Owner
// (2026-12-15): being logged in is enough").
//
// `asha --login` and `asha --cloud channels` show a notice and store the number of its text with the yes. When the words
// change the number rises, and a server whose stored number is an earlier one is not asked again so long as that number is
// the oldest that still counts or later. Three constants hold the facts and one function the rule, and a file that decides
// by the number — the relay's reading of channels.json, the load figures' consent, the commands that raise the mode,
// `--cloud status` — asks the function: a stored number is a `StoredAgreement`, which the compiler lets nothing compare,
// add to or switch on. The compiler does not stop everything (`Number(x)`, a `typeof` first, a presence check of the
// record), so a test holds the rest: the settings' `agreement` is read only in the files that hold the readers and the
// store points (tests/unit/agreement-number-types.test.ts, which lists what the compiler lets through). To raise the
// number, change the constants, the words and their pins in tests/unit/cloud-channel-settings.test.ts together,
// with the words of the number before kept under tests/fixtures/agreement-texts. `READABLE_AGREEMENT`, the newest
// stored number a release accepts, moves ahead of the present number only to let a release read a text it does not yet
// write (FM 0.2.16 read 5 while storing 4; 0.2.17 stores 5; FM-E06-S01-T07 reads 6 at text 5's scope while storing 5),
// and never below it.

/**
 * The number of the notice's text, stored with every yes given now (R36): raised whenever the words of `agreementText` or
 * `TELEMETRY_LINES` change, which the unit test pins to their sha256, so changing the words without it fails. 2 since
 * 2026-12-02 (the owner's answer (a) to `harness-console-apps-agreement`): the `see` row names installed applications and
 * their jobs' progress. 3 since 2026-12-02 (docs/plans/archive/host-facts.md R10, after the owner's answer (a) to
 * `harness-host-facts-gpu-source`): it names CPU use and GPU use, the live sample's core count, CPU share and GPU figure.
 * 4 since 2026-12-16 (the owner's answer (a) to `chat-api-legal-sentences`): the `use` row names the applications that
 * have an API of their own, the sentence on outside services follows the one on files, `asha --cloud channels watch`
 * says the website sends applications nothing but reads, and `asha --cloud apps off` is named. A stored 3 stays good
 * ({@link OLDEST_ACCEPTED_AGREEMENT}). 5 since 2026-12-21 (FM-E02-S01-T02, the owner's answers (a) to D-0004, D-0006 and
 * D-0008, 2026-12-20): the `see` row says the server measures its load every 15 seconds while it runs, keeps the last
 * 15 minutes in memory only, sends the minutes it holds first, and shows the owner alone the short names of the programs
 * using the most memory while memory is low; the telemetry lines say the same. A stored 3 or 4 stays good and keeps
 * its own limits ({@link HELD_TEXT}).
 */
export const AGREEMENT_NUMBER = 5;

/**
 * The oldest number whose yes still counts: a text from this one to {@link READABLE_AGREEMENT} is agreed, and an
 * earlier one is asked again. Never above the present number; raised only when an earlier text's words are no longer
 * covered by what the owner agreed to leave in force.
 */
export const OLDEST_ACCEPTED_AGREEMENT = 3;

/**
 * The newest number this build reads as agreed (FM-E02-S01-T02, docs/plans/server.md#fleet-readings, R1; FM-E06-S01-T07):
 * a stored 5 counts as agreeing to everything texts 3, 4 and 5 allow, and a stored 6, written by a later release that
 * stores 6, counts as agreeing to exactly what text 5 allows ({@link HELD_TEXT} stays 5), so a server that goes back to
 * this build keeps its channels and its load figures. It is the upper bound of {@link agreementAccepted} and nothing
 * else: a login stores {@link AGREEMENT_NUMBER}, never 6, and no feature needs text 6. Above it, a number is refused as
 * an unknown text is. Never below {@link AGREEMENT_NUMBER}.
 */
export const READABLE_AGREEMENT = 6;

/**
 * The oldest text that lets the server keep and send held history (fleet-readings R5, R7, R25): text 5 and later. A stored
 * number reads as held through `agreementAccepted(stored, HELD_TEXT)` alone.
 */
export const HELD_TEXT = 5;

/** The key no `number` has, which makes {@link StoredAgreement} a type of its own; there is no value behind it. */
declare const storedNumber: unique symbol;

/**
 * A stored number of a text, as a file holds it: what `channels.json` keeps as an agreement's `number` and what
 * `host-facts.json` keeps as `usageText`. It is no `number` to the compiler: it has a key of a symbol that only a type
 * knows, so it can be compared with nothing, added to nothing and passed where a number goes, and a place that wants to
 * decide by it has {@link agreementAccepted} to ask and nothing else. Made by {@link storedAgreement} where a file is
 * read and where a login stores the present number; shown by {@link storedAgreementText}.
 */
export interface StoredAgreement {
  readonly [storedNumber]: true;
}

/** A number as a stored one: the readers of the two files, the logins that store the present number, and tests. */
export function storedAgreement(number: number): StoredAgreement {
  return number as unknown as StoredAgreement;
}

/** The number a person is told: the text a stored agreement is for, as `asha --cloud status` says it. */
export function storedAgreementText(stored: StoredAgreement): string {
  const number: unknown = stored;
  return String(number);
}

/**
 * The rule over a range of its own: whether a stored number is a whole number from `oldest` to `present`. None, a value
 * that is no number, not whole and not finite are refused. Apart from {@link agreementAccepted} only a test calls it, to try
 * the rule with the range the next text brings without changing the constants.
 */
export function agreementAcceptedBetween(
  stored: StoredAgreement | null | undefined,
  oldest: number,
  present: number,
): boolean {
  const number = stored as unknown;
  return typeof number === 'number' && Number.isInteger(number) && number >= oldest && number <= present;
}

/**
 * Whether a stored number counts as agreed: the one rule every place that decides by the number asks, and the only one
 * that can open a {@link StoredAgreement}. `oldest` is the oldest text that counts for what is being decided: a feature
 * that needs a text of its own passes the oldest number that feature needs, which can be later than today's and never
 * earlier, so a caller can raise the line and cannot lower it.
 */
export function agreementAccepted(
  stored: StoredAgreement | null | undefined,
  oldest: number = OLDEST_ACCEPTED_AGREEMENT,
): boolean {
  return agreementAcceptedBetween(stored, Math.max(oldest, OLDEST_ACCEPTED_AGREEMENT), READABLE_AGREEMENT);
}
