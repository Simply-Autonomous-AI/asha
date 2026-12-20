/**
 * The models the chat comparison measures (R87; docs/plans/chat.md 6.2), by their catalogue ids, each with the id its option
 * has in the decision record. The table's columns, the record's options and a ranking follow this list's order.
 *
 * Since R263 it is the one model of the owner's ladder, qwen3.8-27b-q4_k_m. The owner chose a ladder of it and
 * gemma-4-12b-it-q8_0 (`chat-model-2`), but gemma never saw four of the ten injection cases in the five-answer runs, so its
 * comparison is incomplete and it is off the ladder (R261); and a comparison that holds a model it cannot decide is one the
 * runner cannot write a record of. The runs the owner chose from are those of commit 9b37d51a5 (gemma-4-12b-it-q8_0 and
 * gpt-oss-120b-mxfp4) and of commit 3db8d29d3 (qwen3.6-35b-a3b-q4_k_m and qwen3.8-27b-q4_k_m). The machinery is of one model
 * or two: a run names its own list (`Options.candidates`) where a test compares a pair.
 */

/** A model a comparison measures, and the id of its option in the decision record. */
export interface Compared {
  readonly model: string;
  readonly id: string;
}

export const CANDIDATES: readonly Compared[] = [{ model: 'qwen3.8-27b-q4_k_m', id: 'qwen3.8-27b' }];

/** The option that puts both of a pair on the ladder, the better first. */
export const BOTH = 'both';
