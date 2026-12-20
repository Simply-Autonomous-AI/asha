// What reaches the model and the log from a module or a plugin (docs/plans/archive/extension-modules.md R10 (a), R33, R35;
// A10, A24, A30): src/daemon/modules/redact.ts and cut.ts.

import { describe, expect, it, vi } from 'vitest';

import {
  captureText,
  cutResult,
  MAX_CAPTURE_BYTES,
  MAX_REDACT_DEPTH,
  MAX_RESULT_JSON_BYTES,
  redact,
  redactValue,
  formsWhenChanged,
  secretForms,
} from '../../src/daemon/modules/index.js';
import { boundedLines } from '../../src/daemon/process/launcher.js';
import { resultBytes } from '../../src/agent-sdk/tools.js';
import { present } from '../../src/shared/assert-present.js';

const SECRET = 'fixture-secret-abcdefghijklmnop';

describe('redact (R33, R35)', () => {
  it('replaces every whole secret value, the longest first', () => {
    expect(redact(`a ${SECRET} b ${SECRET}`, [SECRET])).toBe('a [redacted] b [redacted]');
    expect(redact(`x ${SECRET}-longer y`, [SECRET, `${SECRET}-longer`])).toBe('x [redacted] y');
  });

  it('replaces a trailing fragment that is a prefix of a secret, of at least 4 characters, and no shorter one', () => {
    expect(redact(`cut at ${SECRET.slice(0, 10)}`, [SECRET])).toBe('cut at [redacted]');
    expect(redact(`cut at ${SECRET.slice(0, 4)}`, [SECRET])).toBe('cut at [redacted]');
    expect(redact(`cut at ${SECRET.slice(0, 3)}`, [SECRET])).toBe(`cut at ${SECRET.slice(0, 3)}`);
    // A prefix in the middle is text, not a cut.
    expect(redact(`${SECRET.slice(0, 10)} and more`, [SECRET])).toBe(`${SECRET.slice(0, 10)} and more`);
  });

  it('leaves text with no secret, and ignores an empty secret', () => {
    expect(redact('plain', [SECRET, ''])).toBe('plain');
  });
  it('replaces a leading fragment that is a suffix of a secret, of at least 4 characters: the second half of a split line (B-8)', () => {
    expect(redact(`${SECRET.slice(10)} end`, [SECRET])).toBe('[redacted] end');
    expect(redact(`${SECRET.slice(-4)} end`, [SECRET])).toBe('[redacted] end');
    expect(redact(`${SECRET.slice(-3)} end`, [SECRET])).toBe(`${SECRET.slice(-3)} end`);
  });

  it("redacts a fragment only at an edge it is told is the whole text's: a slice of a longer text is not cut at either", () => {
    const middle = `${SECRET.slice(0, 10)} and more`;
    expect(redact(`cut at ${SECRET.slice(0, 10)}`, [SECRET], { trailing: false })).toBe(
      `cut at ${SECRET.slice(0, 10)}`,
    );
    expect(redact(`${SECRET.slice(10)} end`, [SECRET], { leading: false })).toBe(`${SECRET.slice(10)} end`);
    // The other edge still is one.
    expect(redact(`${SECRET.slice(10)} end ${SECRET.slice(0, 10)}`, [SECRET], { leading: false })).toBe(
      `${SECRET.slice(10)} end [redacted]`,
    );
    expect(redact(`${SECRET.slice(10)} end ${SECRET.slice(0, 10)}`, [SECRET], { trailing: false })).toBe(
      `[redacted] end ${SECRET.slice(0, 10)}`,
    );
    // A whole secret is replaced whatever the edges say, and with no edges given both are edges.
    expect(redact(`a ${SECRET} ${middle}`, [SECRET], { leading: false, trailing: false })).toBe(
      `a [redacted] ${middle}`,
    );
    expect(redact(`${SECRET.slice(10)} end ${SECRET.slice(0, 10)}`, [SECRET], {})).toBe('[redacted] end [redacted]');
  });

  it('redactValue redacts every string at any depth, keys included, and leaves numbers, booleans and null (B-13)', () => {
    expect(redactValue({ a: [`x ${SECRET}`, 1, true, null], [SECRET]: { b: SECRET } }, [SECRET])).toEqual({
      a: ['x [redacted]', 1, true, null],
      '[redacted]': { b: '[redacted]' },
    });
    const value = { a: SECRET };
    expect(redactValue(value, [])).toBe(value);
  });

  it('redactValue answers a value nested past its bound with a typed failure, and every depth at or under it (the s2 review R1-SECURITY-003)', () => {
    // A hostile-but-legal ≤1 MiB answer line: the recursive form overflowed the stack here and escaped the module
    // host's stdout listener, taking the daemon down (R34 makes it the module's failure, never the daemon's).
    const build = (levels: number): unknown => {
      let v: unknown = 'leaf';
      for (let i = 0; i < levels; i += 1) v = { v };
      return v;
    };
    expect(() => redactValue(build(10_000), [SECRET])).toThrow(
      `a value nested deeper than ${String(MAX_REDACT_DEPTH)} levels`,
    );
    // Every level at or under the bound is walked and redacted as usual.
    expect(JSON.stringify(redactValue(build(MAX_REDACT_DEPTH - 1), [SECRET]))).toContain('leaf');
  });

  it("captureText redacts a secret cut at the capture's end before it adds the cut's marker (B-14)", () => {
    const kept = Buffer.from(`out ${SECRET.slice(0, 8)}`);
    expect(captureText(kept, kept.length + 100, [SECRET])).toBe(
      `out [redacted] [100 bytes past the ${String(MAX_CAPTURE_BYTES)}-byte capture]`,
    );
    expect(captureText(kept, kept.length, [SECRET])).toBe('out [redacted]');
  });
});

describe('secretForms: each form a secret takes in text that escaped it (chat part 2, T7, security review 2)', () => {
  // A quote, a backslash, a single quote, a tab, two lines and letters past ASCII.
  const SECRET_TEXT = `it's "hunter"2\\pass\there\nclé-über-長い`;

  it('gives the secret, its JSON forms with and without \\u escapes, its Python repr forms and each of its lines', () => {
    expect(secretForms([SECRET_TEXT])).toEqual([
      SECRET_TEXT,
      `it's \\"hunter\\"2\\\\pass\\there\\nclé-über-長い`,
      `it's \\"hunter\\"2\\\\pass\\there\\ncl\\u00e9-\\u00fcber-\\u9577\\u3044`,
      `it's "hunter"2\\\\pass\\there\\nclé-über-長い`,
      `it\\'s "hunter"2\\\\pass\\there\\nclé-über-長い`,
      `it's "hunter"2\\pass\there`,
      'clé-über-長い',
    ]);
    expect(secretForms(['plain-secret-1', ''])).toEqual(['plain-secret-1']);
  });

  it("gives a control character in Python's \\xNN form (security review 3, H6)", () => {
    expect(secretForms(['esc\u001bape-1'])).toContain('esc\\x1bape-1');
  });

  it('makes the forms again only when the secrets change, not at each ask', () => {
    let held: string[] = ['first-secret-1'];
    const forms = formsWhenChanged(() => [...held]);
    const first = forms();
    expect(forms()).toBe(first);
    held = ['first-secret-1', 'second"secret'];
    const second = forms();
    expect(second).not.toBe(first);
    expect(second).toEqual(secretForms(held));
    expect(forms()).toBe(second);
  });

  it('takes a secret out of a line however it was escaped: JSON, JSON in ASCII, a Python repr', () => {
    const forms = secretForms([SECRET_TEXT]);
    const json = JSON.stringify({ key: SECRET_TEXT });
    const ascii = json.replace(/[^ -~]/gu, (c) => `\\u${c.charCodeAt(0).toString(16).padStart(4, '0')}`);
    const python = `{'key': 'it\\'s "hunter"2\\\\pass\\there\\nclé-über-長い'}`;
    for (const line of [`INFO payload=${json}`, `INFO ${ascii}`, `INFO ${python}`])
      expect(redact(line, forms)).not.toMatch(/hunter|pass|cl.?\\?u?00e9|über|長い/u);
    expect(redact(`INFO payload=${json}`, forms)).toBe('INFO payload={"key":"[redacted]"}');
    expect(redact(`INFO ${python}`, forms)).toBe("INFO {'key': '[redacted]'}");
  });

  it('takes a secret of digits alone out of a value where it comes as a JSON number, its precision lost or not', () => {
    const digits = ['73519046', '12345678901234567890'];
    expect(
      redactValue(
        { count: 73519046, big: Number('12345678901234567890'), other: 73519047, text: 'n 73519046' },
        digits,
      ),
    ).toEqual({ count: '[redacted]', big: '[redacted]', other: 73519047, text: 'n [redacted]' });
    // A secret that is not digits alone leaves every number as it is.
    expect(redactValue({ n: 1234 }, ['1234a', '12.34'])).toEqual({ n: 1234 });
  });
});

describe("boundedLines (a module's stderr; review of 2026-10-02, B-15)", () => {
  it('gives each line whole, across chunks, and ends with what is left', () => {
    const lines: string[] = [];
    const b = boundedLines((l) => lines.push(l), 10);
    b.push('ab');
    b.push('c\r\nde\nf');
    b.end();
    expect(lines).toEqual(['abc', 'de', 'f']);
  });

  it('holds at most max characters of a line with no newline, giving the rest as a count', () => {
    const lines: string[] = [];
    const b = boundedLines((l) => lines.push(l), 10);
    for (let i = 0; i < 1_000; i += 1) b.push('x'.repeat(1_000));
    b.push('\nnext\n');
    expect(lines).toEqual([`${'x'.repeat(10)} [999990 characters past 10 dropped]`, 'next']);
  });
});

describe('cutResult (R10 (a), R33)', () => {
  it('leaves a result whose JSON fits unchanged', () => {
    const value = { ok: 'x'.repeat(100) };
    expect(cutResult(value)).toBe(value);
  });

  it("cuts an object's longest string to fit 8,192 bytes of JSON as the SDK counts it, with the marker", () => {
    const out = cutResult({ exit_code: 0, stdout: 'a'.repeat(40 * 1024), stderr: 'short' }) as {
      stdout: string;
      stderr: string;
      exit_code: number;
    };
    expect(resultBytes(out)).toBeLessThanOrEqual(MAX_RESULT_JSON_BYTES);
    expect(resultBytes(out)).toBeGreaterThan(MAX_RESULT_JSON_BYTES - 200);
    expect(out.stderr).toBe('short');
    expect(out.exit_code).toBe(0);
    const cutMatch = present(/ \[(\d+) bytes cut\]$/.exec(out.stdout), 'the cut marker in out.stdout');
    const cut = Number(present(cutMatch[1], 'the cut marker capture group'));
    expect(out.stdout.length - ` [${String(cut)} bytes cut]`.length + cut).toBe(40 * 1024);
  });

  it('counts JSON escapes: a string of quotes and control characters still fits', () => {
    const out = cutResult({ stdout: '"\u0001'.repeat(10_000) });
    expect(resultBytes(out)).toBeLessThanOrEqual(MAX_RESULT_JSON_BYTES);
  });

  it('answers a flat result of many short fields at once, cutting nothing and falling to {result_cut, partial} (the s2 review R1-DESIGN-001)', () => {
    // The old form re-selected the field it had just cut — its marker was still the longest string — so a
    // dictionary of short values was never shrunk: strings.length rounds, each three full stringifies of the whole
    // object, up to ~30 minutes of blocked daemon event loop on one 1 MiB answer. Now: one pass, each field cut at
    // most once, the fallback as soon as nothing is worth cutting.
    const out: Record<string, unknown> = {};
    for (let i = 0; i < 20_000; i += 1) out[`k${String(i)}`] = 'ok';
    let stringifyCalls = 0;
    const stringify = JSON.stringify;
    vi.spyOn(JSON, 'stringify').mockImplementation((value, replacer, space) => {
      stringifyCalls += 1;
      return stringify(value, replacer, space);
    });
    try {
      const cut = cutResult(out) as { result_cut: string; partial: string };
      expect(Object.keys(cut).sort((a, b) => a.localeCompare(b))).toEqual(['partial', 'result_cut']);
      expect(/^\d+ bytes cut$/.exec(cut.result_cut)).not.toBeNull();
      expect(resultBytes(cut)).toBeLessThanOrEqual(MAX_RESULT_JSON_BYTES);
      // One jsonBytes over the input, one per cut-worthy field at most, the final fits checks: O(fields), never
      // O(fields²) stringifies of the whole.
      expect(stringifyCalls).toBeLessThan(60);
    } finally {
      vi.mocked(JSON.stringify).mockRestore();
    }
    // The same shape with one big field among them: the big one is cut, the small ones left alone.
    const mixed: Record<string, unknown> = { big: 'x'.repeat(20_000) };
    for (let i = 0; i < 500; i += 1) mixed[`s${String(i)}`] = 'ok';
    const cutMixed = cutResult(mixed) as { big: string; s0: string };
    expect(resultBytes(cutMixed)).toBeLessThanOrEqual(MAX_RESULT_JSON_BYTES);
    expect(cutMixed.big.endsWith('bytes cut]')).toBe(true);
    expect(cutMixed.s0).toBe('ok');
  });

  it('never splits a character: multi-byte text is cut on a whole character', () => {
    const out = cutResult({ stdout: 'é🙂'.repeat(5_000) }) as { stdout: string };
    expect(resultBytes(out)).toBeLessThanOrEqual(MAX_RESULT_JSON_BYTES);
    expect(out.stdout.includes('�')).toBe(false);
    expect(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/.test(out.stdout)).toBe(false);
  });

  it('turns anything else too large into {result_cut, partial}', () => {
    const out = cutResult(Array.from({ length: 5_000 }, (_, i) => i)) as { result_cut: string; partial: string };
    expect(resultBytes(out)).toBeLessThanOrEqual(MAX_RESULT_JSON_BYTES);
    expect(out.partial.startsWith('[0,1,2,3')).toBe(true);
    expect(out.result_cut).toMatch(/^\d+ bytes cut$/);
  });
});
