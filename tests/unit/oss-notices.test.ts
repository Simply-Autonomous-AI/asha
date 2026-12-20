// A pack with a notice ships only with the licence agreement that shows it (tools/oss/notices.mts;
// docs/plans/archive/licence-agreement.md R2, R9; docs/plans/archive/text-to-image.md R11, the owner's answer
// text-to-image-content-policy-2 (c)): the check names every shipped pack with a notice as shown by the agreement, reads
// only manifests one folder under modules/, refuses one that is not a JSON object, one whose notice the agreement's own
// parser refuses, and a tree that carries such a pack without the agreement, and lets a read that throws propagate
// unchanged. What it holds of the internal tree is tests/unit/oss-notices-tree.test.ts's, an internal test.

import { describe, expect, it, vi } from 'vitest';

import { LICENCE_AGREEMENT, noticeCheck } from '../../tools/oss/notices.mjs';

/** A sha256 in hex, as a manifest's `files` pins one. */
const SHA = 'a'.repeat(64);

/** A TeamPack manifest the module parser accepts — the fewest fields it requires — with `extra` merged in. */
function pack(id: string, extra: Record<string, unknown> = {}): string {
  return JSON.stringify({
    id,
    kind: 'TeamPack',
    version: '0.1.0',
    files: { 'team.json': SHA },
    licence: { id: 'Apache-2.0', url: 'https://www.apache.org/licenses/LICENSE-2.0', read: '2026-12-07' },
    hosts: [],
    secrets: [],
    cost: { model: 'local' },
    python: [],
    commands: [],
    ...extra,
  });
}

describe('noticeCheck', () => {
  it('names each shipped pack whose manifest holds a notice, in order, as shown by the agreement, and passes one without', () => {
    // c before a, so a sorted list of names would not pass for the order given.
    const texts: Record<string, string> = {
      'modules/c/module.json': pack('c', { notice: 'c makes what it is asked; nothing screens it.' }),
      'modules/b/module.json': pack('b'),
      'modules/a/module.json': pack('a', { notice: 'x' }),
      'modules/a/deep/module.json': '{"notice":"not a pack manifest"}',
      'src/module.json': '{"notice":"not under modules/"}',
    };
    /** A fresh read for each call, its paths recorded: only the pack manifests given are read, each once, in order. */
    const reader = () => vi.fn((path: string): string => texts[path] ?? '');
    const all = reader();
    expect([noticeCheck([...Object.keys(texts), LICENCE_AGREEMENT], all), all.mock.calls]).toEqual([
      { ok: true, shown: ['c', 'a'] },
      [['modules/c/module.json'], ['modules/b/module.json'], ['modules/a/module.json']],
    ]);
    const without = reader();
    expect([noticeCheck(['modules/b/module.json', 'src/module.json'], without), without.mock.calls]).toEqual([
      { ok: true, shown: [] },
      [['modules/b/module.json']],
    ]);
    const none = reader();
    expect([noticeCheck([], none), none.mock.calls]).toEqual([{ ok: true, shown: [] }, []]);
  });

  it('refuses a tree that ships a pack with a notice but not the licence agreement that shows it', () => {
    const read = (path: string): string => (path === 'modules/a/module.json' ? pack('a', { notice: 'x' }) : pack('b'));
    expect(noticeCheck(['modules/a/module.json', 'modules/b/module.json'], read)).toEqual({
      ok: false,
      refusal:
        'the pack(s) a carry a notice the licence agreement must show at the first launch that uses them ' +
        `(docs/plans/archive/licence-agreement.md R2), and the tree shipped leaves out ${LICENCE_AGREEMENT}: ship it, or leave each pack out`,
    });
    // Without a notice, the agreement's absence is no refusal: nothing needs it shown.
    expect(noticeCheck(['modules/b/module.json'], read)).toEqual({ ok: true, shown: [] });
  });

  /** One character over the parser's 2,000 (licence-agreement R9). */
  const OVER_NOTICE_MAX = 2001;
  /** A notice that is not a string. */
  const NOT_A_STRING = 7;

  /** A ToolModule the parser accepts but for its `notice`: only a TeamPack may carry one (licence-agreement R9). */
  const TOOL = JSON.stringify({
    id: 'a',
    kind: 'ToolModule',
    version: '0.1.0',
    entry: 'index.js',
    files: { 'index.js': SHA },
    licence: { id: 'Apache-2.0', url: 'https://www.apache.org/licenses/LICENSE-2.0', read: '2026-12-07' },
    hosts: [],
    secrets: [],
    cost: { model: 'local' },
    tools: [],
    notice: 'x',
  });

  it.each([
    ['empty', pack('a', { notice: '' }), 'module a: notice: must be a non-empty string'],
    [
      'of 2,001 characters',
      pack('a', { notice: 'y'.repeat(OVER_NOTICE_MAX) }),
      'module a: notice: is 2001 characters, over 2000',
    ],
    ['not a string', pack('a', { notice: NOT_A_STRING }), 'module a: notice: must be a non-empty string'],
    [
      'with a direction-changing character',
      pack('a', { notice: 'left\u202Eright' }),
      'module a: notice: holds an invisible or direction-changing character (\\u202e)',
    ],
    [
      'in a manifest whose id is invalid',
      pack('B!', { notice: 'x' }),
      'module a: id: "B!" does not match /^[a-z][a-z0-9_]{0,31}$/',
    ],
    [
      'in a manifest whose id is not its folder’s name',
      pack('b', { notice: 'x' }),
      'module a: id: "b" does not match its directory\'s name "a"',
    ],
    ['in a module that is no TeamPack', TOOL, 'module a: notice: unknown field'],
  ])(
    'refuses a notice %s, which the agreement could not show: the module parser refuses it, naming it',
    (_, text, why) => {
      expect(noticeCheck(['modules/a/module.json', LICENCE_AGREEMENT], () => text)).toEqual({
        ok: false,
        refusal: `modules/a/module.json: its notice cannot be shown by the licence agreement: ${why}`,
      });
    },
  );

  it('refuses a manifest it cannot read as a JSON object, naming it', () => {
    expect(noticeCheck(['modules/a/module.json'], () => '{')).toEqual({
      ok: false,
      refusal: 'modules/a/module.json cannot be read: it is not JSON',
    });
    expect(noticeCheck(['modules/a/module.json'], () => '[1]')).toEqual({
      ok: false,
      refusal: 'modules/a/module.json cannot be read: it is not a JSON object',
    });
    expect(noticeCheck(['modules/a/module.json'], () => 'null')).toEqual({
      ok: false,
      refusal: 'modules/a/module.json cannot be read: it is not a JSON object',
    });
  });

  it('lets a read that throws propagate unchanged, its message naming the path, reading no manifest after it', () => {
    // As the export's and the release's readers throw when `git show` fails: never reported as a manifest not JSON.
    const failure = new Error('git show HEAD:modules/b/module.json exited 128:\nfatal: bad object', {
      cause: new Error('exit 128'),
    });
    const read = vi.fn((path: string): string => {
      if (path === 'modules/b/module.json') throw failure;
      return pack('a');
    });
    let thrown: unknown;
    try {
      noticeCheck(['modules/a/module.json', 'modules/b/module.json', 'modules/c/module.json'], read);
    } catch (error) {
      thrown = error;
    }
    expect([thrown, read.mock.calls]).toEqual([failure, [['modules/a/module.json'], ['modules/b/module.json']]]);
    expect(thrown).toBe(failure);
  });
});
