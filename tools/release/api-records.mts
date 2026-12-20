// The release's check of the API documents (docs/plans/chat.md R27): an image with an API is released only with its
// document recorded, as the one a later release holds it to (`api:check` fails a document that breaks the recorded one
// without a higher major, tools/apps/api-check.mts). `npm run api:check -- --record` copies an image's `openapi.json` to
// `images/<name>/openapi.released.json`; it is run, and what it writes committed, before the tag, because a release
// cannot write to the tagged tree. This is the release's half: it refuses an image whose record is not committed, or is
// not its `openapi.json` at HEAD, and an image whose `src/api.ts` has gone while a document stays, which is no image
// without an API but one whose API was deleted by accident. The test-only images (`images/suite-*`) are left out of the
// listing by the pathspec, as every release path leaves them out (R28). A plain function over the tracked paths and
// what HEAD holds, as the other checks are, so that preconditions.mts injects the git reads and its tests run it with
// none.

import { canonicalJson } from '../../src/shared/jcs.js';
import { byCodeUnit } from '../../src/shared/order.js';

/** What lists, in one `git ls-files`, every file the check looks at: each image's code, its document and its record. */
export const API_RECORD_PATHSPECS: readonly string[] = [
  ':(glob)images/*/src/api.ts',
  ':(glob)images/*/openapi.json',
  ':(glob)images/*/openapi.released.json',
];

/** The command that records the documents. */
const RECORD_COMMAND = 'npm run api:check -- --record';

/** A file that makes an image one with an API: its code, its document or its record, directly in the image's folder. */
const API_FILE = /^images\/([^/]+)\/(?:src\/api\.ts|openapi\.json|openapi\.released\.json)$/;

/** Why an image's API is not as a release needs it; `record` when recording is what puts it right. */
interface Problem {
  readonly text: string;
  readonly record: boolean;
}

/** The document in `text` as data, or why it is none: a file's own name goes before the reason. */
function dataOf(file: string, text: string): { readonly data: string } | { readonly problem: string } {
  try {
    return { data: canonicalJson(JSON.parse(text)) };
  } catch {
    return { problem: `${file} is not JSON` };
  }
}

/** Why one image's API is not as a release needs it, or undefined. `read` gives a tracked file's text at HEAD. */
function problemOf(name: string, tracked: ReadonlySet<string>, read: (path: string) => string): Problem | undefined {
  const source = `images/${name}/src/api.ts`;
  const document = `images/${name}/openapi.json`;
  const record = `images/${name}/openapi.released.json`;
  const not = (text: string): Problem => ({ text, record: true });
  if (!tracked.has(source)) {
    const kept = [document, record].filter((file) => tracked.has(file));
    const many = kept.length > 1;
    return {
      text: `${source} is not committed, though ${kept.join(' and ')} ${many ? 'are' : 'is'}: restore src/api.ts, or, to remove the API on purpose, delete ${many ? 'them' : 'it'} and commit the deletion`,
      record: false,
    };
  }
  if (!tracked.has(document)) return not(`${document} is not committed`);
  if (!tracked.has(record)) return not(`${record} is not committed`);
  const current = dataOf(document, read(document));
  if ('problem' in current) return not(current.problem);
  const recorded = dataOf(record, read(record));
  if ('problem' in recorded) return not(recorded.problem);
  return current.data === recorded.data ? undefined : not(`${record} is not ${document}`);
}

/**
 * Why the release must not go ahead, or undefined: for each image with a tracked `src/api.ts`, `openapi.json` or
 * `openapi.released.json`, in name order, its `src/api.ts` is tracked, and its `openapi.json` and `openapi.released.json`
 * are tracked and the same document (as data, so key order and white space never differ). The refusal names every
 * image that fails and what to do, and the command that records them when recording is the remedy. With no image with
 * an API or a document it is undefined, and `read` was never called.
 */
export function apiRecordsRefusal(tracked: readonly string[], read: (path: string) => string): string | undefined {
  const set = new Set(tracked);
  const names = [...new Set(tracked.flatMap((path) => API_FILE.exec(path)?.[1] ?? []))].sort(byCodeUnit);
  const refused = names.flatMap((name) => {
    const problem = problemOf(name, set, read);
    return problem === undefined ? [] : [{ name, ...problem }];
  });
  if (refused.length === 0) return undefined;
  return [
    "an image's API document is not as a release needs it (docs/plans/chat.md R27):",
    ...refused.map((each) => `  images/${each.name}: ${each.text}`),
    ...(refused.some((each) => each.record)
      ? [`run \`${RECORD_COMMAND}\`, commit what it writes, then tag that commit (docs/deployments/index.md#release)`]
      : []),
  ].join('\n');
}
