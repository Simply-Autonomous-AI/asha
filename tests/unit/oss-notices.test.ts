// A pack with a notice is neither exported nor released before the licence agreement is built (tools/oss/notices.mts;
// docs/plans/archive/text-to-image.md step 4, R11; the code review of text-to-image step 4's R1-DESIGN-009): the refusal names
// every such pack, reads only manifests one folder under modules/, refuses one that is not a JSON object, and lets a
// read that throws propagate unchanged. What it holds of the internal tree, whose two such packs the export leaves out,
// is tests/unit/oss-notices-tree.test.ts's, an internal test (the packs are not in the published tree).

import { describe, expect, it, vi } from 'vitest';

import { unagreedNoticeRefusal } from '../../tools/oss/notices.mjs';

const WAIT =
  'carry a notice the first-run licence agreement must show, which is not built (docs/plans/licence-agreement.md R8): leave each out of the tree shipped, or build the agreement first';

describe('unagreedNoticeRefusal', () => {
  it('names each pack whose manifest holds a notice, in order, and passes one without', () => {
    // c before a, so a sorted list of names would not pass for the order given.
    const texts: Record<string, string> = {
      'modules/c/module.json': '{"id":"c","notice":""}',
      'modules/b/module.json': '{"id":"b"}',
      'modules/a/module.json': '{"id":"a","notice":"x"}',
      'modules/a/deep/module.json': '{"notice":"not a pack manifest"}',
      'src/module.json': '{"notice":"not under modules/"}',
    };
    /** A fresh read for each call, its paths recorded: only the pack manifests given are read, each once, in order. */
    const reader = () => vi.fn((path: string): string => texts[path] ?? '');
    const all = reader();
    expect([unagreedNoticeRefusal(Object.keys(texts), all), all.mock.calls]).toEqual([
      `the pack(s) c, a ${WAIT}`,
      [['modules/c/module.json'], ['modules/b/module.json'], ['modules/a/module.json']],
    ]);
    const without = reader();
    expect([unagreedNoticeRefusal(['modules/b/module.json', 'src/module.json'], without), without.mock.calls]).toEqual([
      undefined,
      [['modules/b/module.json']],
    ]);
    const none = reader();
    expect([unagreedNoticeRefusal([], none), none.mock.calls]).toEqual([undefined, []]);
  });

  it('refuses a manifest it cannot read as a JSON object, naming it', () => {
    expect(unagreedNoticeRefusal(['modules/a/module.json'], () => '{')).toBe(
      'modules/a/module.json cannot be read: it is not JSON',
    );
    expect(unagreedNoticeRefusal(['modules/a/module.json'], () => '[1]')).toBe(
      'modules/a/module.json cannot be read: it is not a JSON object',
    );
    expect(unagreedNoticeRefusal(['modules/a/module.json'], () => 'null')).toBe(
      'modules/a/module.json cannot be read: it is not a JSON object',
    );
  });

  it('lets a read that throws propagate unchanged, its message naming the path, reading no manifest after it', () => {
    // As the export's and the release's readers throw when `git show` fails: never reported as a manifest not JSON.
    const failure = new Error('git show HEAD:modules/b/module.json exited 128:\nfatal: bad object', {
      cause: new Error('exit 128'),
    });
    const read = vi.fn((path: string): string => {
      if (path === 'modules/b/module.json') throw failure;
      return '{"id":"a"}';
    });
    let thrown: unknown;
    try {
      unagreedNoticeRefusal(['modules/a/module.json', 'modules/b/module.json', 'modules/c/module.json'], read);
    } catch (error) {
      thrown = error;
    }
    expect([thrown, read.mock.calls]).toEqual([failure, [['modules/a/module.json'], ['modules/b/module.json']]]);
    expect(thrown).toBe(failure);
  });
});
