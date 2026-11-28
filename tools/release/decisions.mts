// The release's check of the owner decision queue (docs/project/workflows.md#decisions, rules 3 and 4, and its
// Definition of done): a release is cut only when no record of decisions/queue.json is answered and not yet applied.
// v0.2.7 shipped decider/ on 2026-10-18 while record `decider-release` was answered and not applied; this is that
// escape's earliest check (PRINCIPLES §21). Apart from pack.mts, which cuts a release when it is imported, so that the
// decision is a plain function its tests call directly (tests/unit/release.test.ts).

/** Where the queue lives, from the repository's root. The public export leaves decisions/ out (tools/oss/manifest.json). */
export const DECISION_QUEUE = 'decisions/queue.json';

/**
 * Why the release must wait, or undefined when it need not: every record of the queue whose `status` is `answered`,
 * by id, in the file's order. `text` is the queue file's content, or undefined when the repository holds no queue —
 * the public export holds none, so it has no decision to apply. The queue is read as far as this check needs it,
 * `{"schemaVersion": 1, "decisions": [{"id": "…", "status": "…"}, …]}`, and anything else refuses, naming what is
 * wrong: a check that cannot read the queue never passes.
 */
export function unappliedDecisionsRefusal(text: string | undefined): string | undefined {
  if (text === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return `${DECISION_QUEUE} cannot be read: it is not JSON`;
  }
  const queue = parsed as { readonly schemaVersion?: unknown; readonly decisions?: unknown } | null;
  if (
    typeof queue !== 'object' ||
    queue === null ||
    Array.isArray(queue) ||
    queue.schemaVersion !== 1 ||
    !Array.isArray(queue.decisions)
  )
    return `${DECISION_QUEUE} cannot be read: it is not {"schemaVersion": 1, "decisions": [...]}`;
  const answered: string[] = [];
  for (const [index, record] of (queue.decisions as readonly unknown[]).entries()) {
    const { id, status } = (typeof record === 'object' && record !== null ? record : {}) as {
      readonly id?: unknown;
      readonly status?: unknown;
    };
    if (typeof id !== 'string' || id === '')
      return `${DECISION_QUEUE} cannot be read: its record ${String(index)} has no id`;
    if (status === 'answered') answered.push(id);
  }
  if (answered.length === 0) return undefined;
  return `${DECISION_QUEUE} holds owner decisions answered and not applied: ${answered.join(', ')}. Apply each to its plan or page and mark it applied first (docs/project/workflows.md#decisions)`;
}
