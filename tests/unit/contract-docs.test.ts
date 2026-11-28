// The published contract's closed sets as the architecture pages list them (the cleanup code review's R1-DOCS-003):
// each page that lists one of protocol.ts's closed sets lists exactly its members, so a member added in code and not
// on the page fails here, naming it.

import { readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { present } from '../../src/shared/assert-present.js';
import { MODEL_FAILURE_REASONS, TRACE_REASONS, UPLOAD_REFUSALS } from '../../src/shared/protocol.js';

const ARCHITECTURE = resolve(import.meta.dirname, '..', '..', 'docs', 'architecture');

const page = (name: string): string => readFileSync(join(ARCHITECTURE, name), 'utf8');

/** Each `code` span of `text`, in order. */
const codes = (text: string): string[] => [...text.matchAll(/`([^`]+)`/g)].map((m) => present(m[1], 'a code span'));

/** The `reason` values the trace record's paragraph (index.md#traces) lists after `TRACE_REASONS`, in order. */
function recordReasons(text: string): string[] {
  const record = present(/^\*\*The record\*\* .*$/m.exec(text)?.[0], 'the trace record paragraph');
  const list = /`reason` \(`null`, or one of `TRACE_REASONS` in \[`protocol\.ts`\]\([^)]+\): ([^—]+) —/.exec(record);
  return codes(present(list?.[1], "the record's list of reasons"));
}

/** The first cell of each row of the failure table that follows "Expected failures come back as" (models.md). */
function failureTableReasons(text: string): string[] {
  const at = text.indexOf('Expected failures come back as');
  if (at === -1) throw new Error('models.md has no "Expected failures come back as" paragraph');
  const lines = text.slice(at).split('\n');
  const first = lines.findIndex((l) => l.startsWith('|'));
  const table = lines.slice(
    first,
    lines.findIndex((l, i) => i > first && !l.startsWith('|')),
  );
  // The header row and its separator, then one row a reason.
  return table.slice(2).map((row) => present(/^\| `([a-z_]+)` \|/.exec(row)?.[1], `a reason cell in ${row}`));
}

/** Each refusal the upload route's row (index.md#apis) lists, by its status: `<status> <code>, <code>; …`. */
function uploadRefusals(text: string): Record<string, number> {
  const row = present(/^\| `POST \/v1\/channel\/files\?.*$/m.exec(text)?.[0], 'the upload route row');
  const list = present(/ (400 `bad_manifest`[^.]*)\. Answered within/.exec(row)?.[1], "the row's refusals by status");
  const out: Record<string, number> = {};
  for (const group of list.split('; ')) {
    const m = present(/^(\d{3}) (.*)$/.exec(group), `a status and its refusals in ${group}`);
    for (const reason of codes(present(m[2], 'the refusals'))) out[reason] = Number(m[1]);
  }
  return out;
}

describe('the architecture pages list the contract closed sets exactly', () => {
  it("the trace record's reason on the Architecture page is null or one of TRACE_REASONS, every member in its order", () => {
    expect(recordReasons(page('index.md'))).toEqual([...TRACE_REASONS]);
  });

  it("the Models page's failure table has one row for each of MODEL_FAILURE_REASONS, in its order", () => {
    expect(failureTableReasons(page('models.md'))).toEqual([...MODEL_FAILURE_REASONS]);
  });

  it("the upload route's row on the Architecture page names every one of UPLOAD_REFUSALS, each under its status", () => {
    expect(uploadRefusals(page('index.md'))).toEqual(UPLOAD_REFUSALS);
  });
});
