// The writing of an evaluation set (docs/plans/archive/model-training-team.md R28 (2) and (3), R31, R32; its build notes "The
// director", units 3 and 5, and the answer forms' `eval-writer` and `eval-reviewer`), read from the ledger: where one
// set the team writes stands — an update's working copy exported, the eval-writer's draft, the eval-reviewer's
// refusals, a second round when it refused any, and the validation that freezes it. Pure: `writingStep` names the
// step, the turns do it, one a delivery. The readings this file makes where the notes are silent are the plan's
// Answered 54, the lead's call under the owner's 2026-11-26 instruction: every file a member is given or writes is
// named by the director, in the space `eval`, so that no draft's file name is a member's (R14 (4)); each answer is
// recorded as a `consulted` event with its counts alone.

import type { ConsultedEvent, FrozenEvent, LedgerEvent } from './ledger.js';
import type { FormRead } from './consults.js';
import type { FileClass } from './intake.js';
import type { SetKind, Spec } from './spec.js';

/** The two members who write and review an evaluation set. */
export type EvalMember = 'eval-writer' | 'eval-reviewer';

/** A round of writing (R31: the writer may rewrite the refused items once, and they are reviewed once more). */
export type Round = 1 | 2;

type Mix = Spec['evals']['write'][number]['mix'];
type Slot = Spec['evals']['write'][number]['systemPrompt'];

/** A text the director puts in the space `eval` for the writer and the reviewer: its name there, and its source. */
interface PlacedText {
  readonly name: string;
  /** What the text is, in the ask. */
  readonly what: string;
  /**
   * The file of the job folder the specification names, the intake's when it is `"intake"`; or a text the director
   * holds, a gap's line (R32).
   */
  readonly from: Slot | { readonly text: string };
  /** The intake's place the text is when `from` is `"intake"` (R36, Answered 76): its class and slot. */
  readonly place?: { readonly class: FileClass; readonly slot: string };
}

/** One set the team writes: an update's version 1, a written set's version 1, or a set written for a gap (R32). */
export interface SetToWrite {
  readonly how: 'update' | 'write' | 'gap';
  readonly id: string;
  readonly kind: SetKind;
  /** The iteration it is written in: 0 in the preparation, the gap's iteration for a gap set. */
  readonly iteration: number;
  readonly items: number | null;
  readonly minItems: number | null;
  readonly mix: Mix | null;
  readonly maxChangedPct: number | null;
  /** An update's supplied folder, the working copy's source; null for a set written whole. */
  readonly supplied: Slot | null;
  readonly texts: readonly PlacedText[];
}

/** A written set's version: every set the team writes is version 1 (the notes' `checkout.1`, `gap-1.1`). */
export const WRITTEN_VERSION = 1;

/** The key of the set being written: `checkout.1`. */
export const writtenKey = (t: Pick<SetToWrite, 'id'>): string => `${t.id}.${String(WRITTEN_VERSION)}`;

/** The space `eval` as a member's container mounts it (R29). */
const EVAL_MOUNT = '/spaces/eval';

/** A name of the space `eval` as a member reads it: `drafts/checkout.1-1.jsonl` gives `/spaces/eval/drafts/…`. */
const inEval = (name: string): string => `${EVAL_MOUNT}/${name}`;

/** A name of the space `eval` as a job's `path` argument gives it (R29): `space:eval/drafts/…`. */
export const evalPath = (name: string): string => `space:eval/${name}`;

/** The draft of round `round`, which the director names and the writer writes. */
export const draftName = (t: Pick<SetToWrite, 'id'>, round: Round): string =>
  `drafts/${writtenKey(t)}-${String(round)}.jsonl`;

/** The refusals of round `round`, one line for each refused id and its reason, which the reviewer writes. */
export const refusalsName = (t: Pick<SetToWrite, 'id'>, round: Round): string =>
  `reviews/${writtenKey(t)}-${String(round)}.txt`;

/** The folder of an update's working copy of version 0, `export-evals`'s `out` (R31; a collect copies a write path only as a folder, R29). */
export const workingName = (t: Pick<SetToWrite, 'id'>): string => `updates/${t.id}/working`;
/** The working copy the eval-writer reads, `set.jsonl` in that folder (a frozen set's own name). */
const workingFile = (t: Pick<SetToWrite, 'id'>): string => `${workingName(t)}/set.jsonl`;

/** The step a set being written is at; null once it is frozen. */
export type WritingStep =
  | { readonly step: 'export' }
  | { readonly step: 'ask'; readonly member: EvalMember; readonly round: Round }
  | { readonly step: 'validate'; readonly round: Round };

const consultedOf = (
  events: readonly LedgerEvent[],
  t: SetToWrite,
  member: EvalMember,
  round: Round,
): ConsultedEvent | undefined =>
  events.find(
    (e): e is ConsultedEvent =>
      e.event === 'consulted' &&
      e.iteration === t.iteration &&
      e.of === writtenKey(t) &&
      e.member === member &&
      e.round === round,
  );

/** The writer's count of round `round`, which the reviewer's answer must cover. */
export function draftedItems(events: readonly LedgerEvent[], t: SetToWrite, round: Round): number {
  const drafted = consultedOf(events, t, 'eval-writer', round);
  if (drafted === undefined) throw new Error(`${writtenKey(t)} has no draft of round ${String(round)}`);
  return drafted.items;
}

/**
 * Where `t` stands (R4: the first step with no event): an update's `export-evals`; the writer's draft; the reviewer's
 * answer; when it refused any, the writer's rewrite and a second review; then `validate-evals` of the last draft with
 * the last refusals. Null once its `frozen` event is recorded.
 */
export function writingStep(events: readonly LedgerEvent[], t: SetToWrite): WritingStep | null {
  const key = writtenKey(t);
  if (events.some((e): e is FrozenEvent => e.event === 'frozen' && `${e.set}.${String(e.version)}` === key))
    return null;
  const exported = events.some(
    (e) => e.event === 'job' && e.iteration === t.iteration && e.block === 'export-evals' && e.of === key,
  );
  if (t.supplied !== null && !exported) return { step: 'export' };
  const first = roundStep(events, t, FIRST_ROUND);
  // A round-1 review that refused nothing leaves its draft to validate; one that refused any asks for the rewrite.
  if (first.step !== 'validate' || !refusedIn(events, t, FIRST_ROUND)) return first;
  return roundStep(events, t, LAST_ROUND);
}

const FIRST_ROUND: Round = 1;
const LAST_ROUND: Round = 2;

/** Whether the reviewer refused any item of round `round`. */
const refusedIn = (events: readonly LedgerEvent[], t: SetToWrite, round: Round): boolean =>
  (consultedOf(events, t, 'eval-reviewer', round)?.refused ?? 0) > 0;

/** Round `round`'s first step with no event: its draft, its review, else the validation of its draft. */
function roundStep(events: readonly LedgerEvent[], t: SetToWrite, round: Round): WritingStep {
  if (consultedOf(events, t, 'eval-writer', round) === undefined) return { step: 'ask', member: 'eval-writer', round };
  if (consultedOf(events, t, 'eval-reviewer', round) === undefined)
    return { step: 'ask', member: 'eval-reviewer', round };
  return { step: 'validate', round };
}

/**
 * A form's count, a whole number in decimals with no leading zero: matches "200" and "0", not "02", "-1" or "1.5".
 * Tester: https://regex101.com/?regex=%5E(0%7C%5B1-9%5D%5Cd*)%24&testString=200%0A0%0A02%0A-1%0A1.5
 */
const COUNT = /^(0|[1-9]\d*)$/;

/** A whole number from `min`, as a form's count: "200" gives 200; "02", "-1" and "1.5" give null. */
const countOf = (text: string, min: number): number | null => {
  if (!COUNT.test(text)) return null;
  const n = Number(text);
  return n >= min ? n : null;
};

/** The answer's last line, trimmed; prose above it is read for nothing. */
const lastLine = (text: string): string =>
  text
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => line !== '')
    .at(-1) ?? '';

/**
 * `ITEMS <n> <file of the space eval>`: "ITEMS 200 /spaces/eval/drafts/checkout.1-1.jsonl" gives "200" and the file.
 * Tester: https://regex101.com/?regex=%5EITEMS%20(%5CS%2B)%20(%5CS%2B)%24&testString=ITEMS%20200%20%2Fspaces%2Feval%2Fdrafts%2Fcheckout.1-1.jsonl
 */
const ITEMS = /^ITEMS (\S+) (\S+)$/;
/**
 * `ACCEPT <n> REFUSE <m> <file of the space eval>`: "ACCEPT 180 REFUSE 20 /spaces/eval/reviews/checkout.1-1.txt" gives
 * "180", "20" and the file. Tester:
 * https://regex101.com/?regex=%5EACCEPT%20(%5CS%2B)%20REFUSE%20(%5CS%2B)%20(%5CS%2B)%24&testString=ACCEPT%20180%20REFUSE%2020%20%2Fspaces%2Feval%2Freviews%2Fcheckout.1-1.txt
 */
const ACCEPT = /^ACCEPT (\S+) REFUSE (\S+) (\S+)$/;

/** What an eval member's answer gives the director: the counts a `consulted` event records. */
export interface EvalAnswer {
  readonly items: number;
  readonly refused: number | null;
}

/**
 * The eval-writer's answer to round `round` (the answer forms): `ITEMS <n> <file>`, `n` at least 1 and the file the
 * one the director named for that round's draft.
 */
export function parseWriter(text: string, t: SetToWrite, round: Round): FormRead<EvalAnswer> {
  const want = inEval(draftName(t, round));
  const parts = ITEMS.exec(lastLine(text));
  if (parts === null) return { ok: false, fault: `the answer does not end ITEMS <n> ${want}` };
  const [, n = '', file] = parts;
  const items = countOf(n, 1);
  if (items === null) return { ok: false, fault: `ITEMS ${n} is not a whole number of items from 1` };
  if (file !== want) return { ok: false, fault: `ITEMS names ${String(file)}, not the draft ${want}` };
  return { ok: true, value: { items, refused: null } };
}

/**
 * The eval-reviewer's answer to round `round`'s draft of `drafted` items: `ACCEPT <n> REFUSE <m> <file>`, `n` and `m`
 * covering every item of the draft, and the file the one the director named for that round's refusals.
 */
export function parseReviewer(text: string, t: SetToWrite, round: Round, drafted: number): FormRead<EvalAnswer> {
  const want = inEval(refusalsName(t, round));
  const parts = ACCEPT.exec(lastLine(text));
  if (parts === null) return { ok: false, fault: `the answer does not end ACCEPT <n> REFUSE <m> ${want}` };
  const [, a = '', r = '', file] = parts;
  const accepted = countOf(a, 0);
  const refused = countOf(r, 0);
  if (accepted === null || refused === null)
    return { ok: false, fault: `ACCEPT ${a} REFUSE ${r} are not whole numbers` };
  if (accepted + refused !== drafted)
    return {
      ok: false,
      fault: `ACCEPT ${a} REFUSE ${r} covers ${String(accepted + refused)} items, not the draft's ${String(drafted)}`,
    };
  if (file !== want) return { ok: false, fault: `ACCEPT names ${String(file)}, not the refusals file ${want}` };
  return { ok: true, value: { items: accepted, refused } };
}

const mixLine = (mix: Mix): string =>
  `the mix call ${String(mix.call)}, no-call ${String(mix['no-call'])}, answer ${String(mix.answer)}`;

/** What is asked of the eval-writer in round `round`, below its tag line and above any refusal's line. */
export function writerAsk(t: SetToWrite, round: Round): readonly string[] {
  const key = writtenKey(t);
  const draft = inEval(draftName(t, round));
  const texts = t.texts.map((x) => `${x.what} ${inEval(x.name)}`);
  const what =
    t.how === 'update'
      ? [
          `Update the set ${t.id} (${t.kind}) as ${key}, from its working copy ${inEval(workingFile(t))} by the instruction, changing, adding and removing at most ${String(t.maxChangedPct)}% of its items.`,
        ]
      : [
          `Write the set ${key}: ${String(t.items)} ${t.kind} items, at least ${String(t.minItems)}, ${mixLine(t.mix as Mix)}${t.how === 'gap' ? ', for the gap below' : ''}.`,
        ];
  const again =
    round === 1
      ? []
      : [
          `Rewrite the items the reviewer refused, each listed with its reason in ${inEval(refusalsName(t, 1))}, in the draft ${inEval(draftName(t, 1))}, and write the whole draft again.`,
        ];
  return [...what, ...texts, ...again, `Write the items to ${draft} and answer ITEMS <n> ${draft}.`];
}

/** What is asked of the eval-reviewer in round `round`, below its tag line and above any refusal's line. */
export function reviewerAsk(t: SetToWrite, round: Round, drafted: number): readonly string[] {
  const refusals = inEval(refusalsName(t, round));
  return [
    `Review the draft ${inEval(draftName(t, round))} of the set ${writtenKey(t)}, ${String(drafted)} items.`,
    ...t.texts.map((x) => `${x.what} ${inEval(x.name)}`),
    `Write one line for each item you refuse, its id and one reason of wrong-expectation, ambiguous, not-the-workflow, duplicate or unanswerable, to ${refusals}, and answer ACCEPT <n> REFUSE <m> ${refusals}.`,
  ];
}

/**
 * A target's three texts, placed as `targets/<id>/…` of the space `eval` (R31 (b)); each the intake's place of its
 * class in the slot `slot` when the specification left it to the intake (R36): the target's id, or `gap` for a gap's
 * files of its own.
 */
export function targetTexts(
  id: string,
  files: Pick<Spec['evals']['write'][number], 'systemPrompt' | 'toolSet' | 'workflow'>,
  slot: string = id,
): readonly PlacedText[] {
  return [
    {
      name: `targets/${id}/system-prompt.md`,
      what: 'system prompt',
      from: files.systemPrompt,
      place: { class: 'target-system-prompt', slot },
    },
    {
      name: `targets/${id}/tool-set.json`,
      what: 'tool set',
      from: files.toolSet,
      place: { class: 'target-tool-set', slot },
    },
    {
      name: `targets/${id}/workflow.md`,
      what: 'workflow',
      from: files.workflow,
      place: { class: 'target-workflow', slot },
    },
  ];
}

/**
 * The sets the preparation writes (R28 (2) then (3)), in the specification's order: each update as its set's version 1,
 * of the supplied set's kind, from a working copy and its instruction; each set to write as version 1, of kind
 * `behaviour`, from its target's three texts.
 */
export function preparationWrites(spec: Spec): readonly SetToWrite[] {
  const updates = spec.evals.update.map((u): SetToWrite => {
    const supplied = spec.evals.supplied.find((s) => s.id === u.set);
    if (supplied === undefined) throw new Error(`the update of ${u.set} names no supplied set`);
    return {
      how: 'update',
      id: u.set,
      kind: supplied.kind,
      iteration: 0,
      items: null,
      minItems: null,
      mix: null,
      maxChangedPct: u.maxChangedPct,
      supplied: supplied.folder,
      texts: [
        {
          name: `updates/${u.set}/instruction.md`,
          what: 'instruction',
          from: u.instruction,
          place: { class: 'update-instruction', slot: u.set },
        },
      ],
    };
  });
  const writes = spec.evals.write.map((w): SetToWrite => ({
    how: 'write',
    id: w.id,
    kind: 'behaviour',
    iteration: 0,
    items: w.items,
    minItems: w.minItems,
    mix: w.mix,
    maxChangedPct: null,
    supplied: null,
    texts: targetTexts(w.id, w),
  }));
  return [...updates, ...writes];
}
