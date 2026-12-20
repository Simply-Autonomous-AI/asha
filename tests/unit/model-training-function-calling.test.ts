// The `function-calling` measure's checker (modules/model_training/python/train/scorer/ast_checker.py, ported from the
// benchmark BFCL's AST checker, and scorer/function_calling.py; docs/plans/archive/model-training-team.md R16, R30, Answered
// 88): its verdicts on the benchmark's own items equal the original checker's, recorded once by
// tests/unit/fixtures/model-training-bfcl-cases.py, and its provenance is the same in the file's header, the pack's
// NOTICE and THIRD_PARTY_LICENSES.md. Run by the host's Python 3.14 (tests/helpers/model-training-scorer.ts). Its licence's
// copy, checked against the image_generation pack's, is in the internal twin, model-training-function-calling-tree.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { line, MINISTRAL, MINISTRAL_STOP, scorer, TRAIN_DIR } from '../helpers/model-training-scorer.js';

const REPO = join(import.meta.dirname, '..', '..');
const COMMIT = 'f7cf7359b7ac615a0b294831c5ba2bc95ee4a000';
const ORIGINAL_SHA256 = '2aae7a68461a8f76c0be3894c8901b66b56967a1989d3ab066051e3fb97f1538';
const CASES_FILE = join(import.meta.dirname, 'fixtures', 'model-training-bfcl-cases.jsonl');

interface Case {
  readonly case: string;
  readonly item: Readonly<Record<string, unknown>> & { readonly id: string };
  readonly text: string;
  readonly valid: boolean;
  readonly errorType: string | null;
}
const CASES = readFileSync(CASES_FILE, 'utf8')
  .split('\n')
  .filter((l) => l !== '')
  .map((l) => JSON.parse(l) as Case);
/** The recorded cases: 6 items of each of four categories, three replies each. */
const CASE_COUNT = 72;
const PASSING = 26;
/** 26 of 72, in points to two places. */
const ACCURACY = 36.11;

interface Scored {
  readonly numbers: { readonly accuracy: number };
  readonly items: readonly { readonly position: number; readonly passed: boolean; readonly errorType: string | null }[];
}

describe('function-calling: the port’s verdicts are the benchmark’s own checker’s (Answered 88)', () => {
  it('gives each of the 72 recorded cases of the benchmark’s data the original’s verdict and error type', async () => {
    expect(CASES).toHaveLength(CASE_COUNT);
    expect(CASES.filter((c) => c.valid)).toHaveLength(PASSING);
    const ran = await scorer<Scored>('function_calling', 'score', [
      CASES.map((c) => c.item),
      CASES.map((c) => line(c.item.id, c.text)),
      MINISTRAL,
      MINISTRAL_STOP,
    ]);
    if (!ran.ok) throw new Error(ran.error);
    expect(ran.value.items.map((i, n) => [CASES[n]?.case, i.passed, i.errorType])).toEqual(
      CASES.map((c) => [c.case, c.valid, c.errorType]),
    );
    expect(ran.value.numbers).toEqual({ accuracy: ACCURACY });
  });

  it('fails a reply at the token cap that the checker would pass', async () => {
    const gold = CASES.find((c) => c.case === 'simple_python_0:gold') as Case;
    const ran = await scorer('function_calling', 'check', [
      gold.item,
      line(gold.item.id, gold.text, 'length'),
      MINISTRAL,
      [],
    ]);
    expect(ran).toEqual({ ok: true, value: { passed: false, errorType: 'at-cap' } });
  });

  it('fails a reply the checker raises a TypeError on (an array parameter whose items the tool leaves null), naming it', async () => {
    const tool = {
      name: 'plan_route',
      description: 'Plan a route through stops.',
      parameters: { type: 'dict', properties: { stops: { type: 'array', items: null } }, required: [] },
    };
    const item = {
      id: 'route-0',
      messages: [{ role: 'user', content: 'Plan a route through Austin.' }],
      tools: [tool],
      expect: { type: 'calls', calls: [{ tool: 'plan_route', arguments: { stops: [[{ city: ['Austin'] }]] } }] },
    };
    const ran = await scorer('function_calling', 'check', [
      item,
      line(item.id, '[TOOL_CALLS]plan_route[ARGS]{"stops": 1}'),
      MINISTRAL,
      [],
    ]);
    expect(ran).toEqual({ ok: true, value: { passed: false, errorType: 'checker-raised:TypeError' } });
  });

  it('refuses a set of no items, and a reply of another item', async () => {
    const gold = CASES[0] as Case;
    expect(await scorer('function_calling', 'score', [[], [], MINISTRAL, []])).toEqual({
      ok: false,
      error: 'ValueError: the set holds no item, so accuracy has no denominator',
    });
    expect(await scorer('function_calling', 'score', [[gold.item], [line('other', gold.text)], MINISTRAL, []])).toEqual(
      {
        ok: false,
        error: 'ValueError: reply 1 is not of item 1',
      },
    );
  });
});

describe('function-calling: the checker’s provenance, one commit and one sha256 wherever it is named', () => {
  const read = (path: string): string => readFileSync(join(REPO, path), 'utf8');
  // Each run of white space as one space, so a name a line break splits still reads whole: "a\n  b" is "a b".
  // https://regex101.com/?regex=%5Cs%2B&testString=a%0A%20%20b
  const flat = (text: string): string => text.replaceAll(/\s+/g, ' ');

  it('names the original’s commit and sha256 in its header, the pack’s NOTICE and THIRD_PARTY_LICENSES.md', () => {
    const header = readFileSync(join(TRAIN_DIR, 'scorer', 'ast_checker.py'), 'utf8');
    expect(
      header.startsWith(
        '# Copyright the Gorilla authors (https://github.com/ShishirPatil/gorilla). Licensed under the Apache License, Version 2.0',
      ),
    ).toBe(true);
    const named = [header, read('modules/model_training/NOTICE'), read('THIRD_PARTY_LICENSES.md')].map(flat);
    expect(named.map((text) => [text.includes(COMMIT), text.includes(ORIGINAL_SHA256)])).toEqual([
      [true, true],
      [true, true],
      [true, true],
    ]);
    expect(read('tests/unit/fixtures/model-training-bfcl-cases.py')).toContain(COMMIT);
  });
});
