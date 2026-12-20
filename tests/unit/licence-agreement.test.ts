// The licence agreement (docs/plans/archive/licence-agreement.md R1, R2, R4; A1): a fingerprint from the pinned licence file
// or the card's revision; a tree with no catalogue knowing nothing; an entry not of R1's shape refused before anything
// is written; a recipe naming decisions using the decision model and its base; and the request refused naming its
// field. The cases over a tree that holds the repository's image_generation pack — the known items, the one writer,
// the lists a launch asks and the yes — are in the internal licence-agreement-tree.test.ts, as the published tree
// does not hold the pack (docs/plans/archive/oss-release.md R12).

import { createHash } from 'node:crypto';
import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { DECIDER_ID } from '../../src/daemon/decider/layout.js';
import { DefinitionError, type Recipe } from '../../src/daemon/definitions/index.js';
import { TURN_OVERHEAD_MS } from '../../src/daemon/modules/index.js';
import {
  LicencesNotAgreed,
  LicencesRequestInvalid,
  ShapeRefused,
  everyKnownItem,
  knownItems,
  modelFingerprint,
  parseLicencesRequest,
  thumbnailerAgreed,
  writeLicenceAgreement,
} from '../../src/daemon/licences/index.js';
import { THUMBNAILER_NOTICE, THUMBNAILER_NOTICE_TEXT } from '../../src/daemon/licences/thumbnailer.js';
import { parseModuleManifest, type TeamPackManifest } from '../../src/shared/modules.js';
import type { AgreementEntry } from '../../src/shared/protocol.js';
import {
  ALPHA_LICENSE,
  BETA_LICENSE,
  DETAIL_TAIL,
  absent,
  agreements,
  chatEntry,
  entryOf,
  parseEntry,
  recipe,
  refused,
  removeTemps,
  rev,
  temp,
  writeCatalogue,
} from '../helpers/licence-fixtures.js';

afterEach(removeTemps);

/** A sha256 of one digit repeated; and the declaring pack's command bound. */
const hash = (digit: string): string => digit.repeat(64);
const QUANTISE_TIMEOUT_MS = 60_000;

describe('the known items and their fingerprints (R1, R2; A1)', () => {
  it('modelFingerprint reads the pinned licence file, or the revision for a card', () => {
    const alpha = chatEntry('alpha', { named: 'LICENSE', sha: ALPHA_LICENSE });
    expect(modelFingerprint(parseEntry(alpha))).toBe(ALPHA_LICENSE);
    expect(modelFingerprint(parseEntry(chatEntry('beta', { named: 'LICENSE.md', sha: BETA_LICENSE })))).toBe(
      BETA_LICENSE,
    );
    expect(modelFingerprint(parseEntry(chatEntry('c', { named: 'README.md', revision: rev('d') })))).toBe(rev('d'));
  });

  it("a tree with no catalogue/ and no modules/ knows the thumbnail container's notice alone (R11)", async () => {
    const root = await temp('asha-empty-');
    expect(everyKnownItem(await knownItems(root, new Map()))).toEqual({ licences: [], notices: [THUMBNAILER_NOTICE] });
  });
});

describe("the thumbnail container's notice (R11; A11)", () => {
  const sha = (text: string): string => createHash('sha256').update(text).digest('hex');
  const using = { recipes: [], team: null, thumbnailer: true } as const;
  const OLDER = '0'.repeat(64);

  it('names the three licences with their sources as THIRD_PARTY_LICENSES.md gives them, fingerprinted by its text', () => {
    expect(THUMBNAILER_NOTICE).toEqual({
      pack: 'thumbnailer',
      text: THUMBNAILER_NOTICE_TEXT,
      fingerprint: sha(THUMBNAILER_NOTICE_TEXT),
    });
    for (const named of [
      'GNU Lesser General Public License version 3',
      'https://raw.githubusercontent.com/libvips/libvips/v8.18.7/LICENSE',
      'Mozilla Public License 1.1',
      'https://gitlab.freedesktop.org/cairo/cairo/-/raw/1.18.6/COPYING',
      'Alliance for Open Media Patent License 1.0',
      'https://aomedia.googlesource.com/aom/+/refs/tags/v3.15.1/PATENTS',
    ])
      expect(THUMBNAILER_NOTICE_TEXT).toContain(named);
  });

  it('is a known item with its sha256, beside the models and packs of the tree', async () => {
    const root = await temp('asha-known-');
    const known = await knownItems(root, new Map());
    expect([...known.notices.entries()]).toEqual([['thumbnailer', THUMBNAILER_NOTICE]]);
  });

  it("is refused naming it, with R3's shape, where the home has no agreement: everything known is asked", async () => {
    const root = await temp('asha-ask-');
    const { gate, logger } = await agreements(root);
    const refusal = await gate.check('artifacts', using);
    if (!(refusal instanceof LicencesNotAgreed)) throw new Error('no refusal for the artifacts switch');
    expect(refusal.agreement.notices).toEqual([THUMBNAILER_NOTICE]);
    expect(refusal.message).toBe(`licences not agreed: the thumbnail container's notice${DETAIL_TAIL}`);
    expect(logger.entries.map((e) => [e.level, e.event, e.fields])).toEqual([
      ['info', 'agent.licences_not_agreed', { target: 'artifacts' }],
    ]);
  });

  it('is refused where the agreement holds an older fingerprint of it, and asks it alone', async () => {
    const root = await temp('asha-older-');
    const { gate, file } = await agreements(root);
    await writeLicenceAgreement(
      file,
      entryOf({ licences: [], notices: [{ ...THUMBNAILER_NOTICE, fingerprint: OLDER }] }),
    );
    const refusal = await gate.check('artifacts', using);
    if (!(refusal instanceof LicencesNotAgreed)) throw new Error('no refusal for the artifacts switch');
    expect(refusal.agreement.notices).toEqual([THUMBNAILER_NOTICE]);
    expect(refusal.agreement.licences).toEqual([]);
    expect(await thumbnailerAgreed(file)).toBe(false);
  });

  it('is accepted after the yes to it, which is appended and keeps every earlier entry', async () => {
    const root = await temp('asha-yes-');
    const { gate, file } = await agreements(root);
    const earlier = entryOf({ licences: [], notices: [] });
    await writeLicenceAgreement(file, earlier);
    const refusal = await gate.check('artifacts', using);
    if (!(refusal instanceof LicencesNotAgreed)) throw new Error('no refusal for the artifacts switch');
    const outcome = await gate.agree({ how: 'terminal', agreement: refusal.agreement }, '0.2.9');
    expect(outcome).toEqual({
      ok: true,
      file: {
        agreements: [
          earlier,
          {
            agreedAt: earlier.agreedAt,
            how: 'terminal',
            harnessVersion: '0.2.9',
            licences: [],
            notices: [THUMBNAILER_NOTICE],
          },
        ],
      },
    });
    expect(await gate.check('artifacts', using)).toBeUndefined();
    expect(await thumbnailerAgreed(file)).toBe(true);
  });

  it('is asked of no launch that does not switch file storage on: an agreement made before it still launches', async () => {
    const root = await temp('asha-launch-');
    const { gate, file } = await agreements(root);
    await writeLicenceAgreement(file, entryOf({ licences: [], notices: [] }));
    expect(await gate.check('anything', { recipes: [], team: null })).toBeUndefined();
    expect(await thumbnailerAgreed(file)).toBe(false);
  });

  it('is no agreement when the home has no agreement file', async () => {
    const root = await temp('asha-none-');
    const { file } = await agreements(root);
    expect(await thumbnailerAgreed(file)).toBe(false);
  });

  it("is the harness's own: a pack called thumbnailer is refused, never given the notice or its place", async () => {
    const root = await temp('asha-clash-');
    const manifest = { id: 'thumbnailer', kind: 'TeamPack', notice: 'A pack notice.' } as unknown as TeamPackManifest;
    await expect(knownItems(root, new Map([['thumbnailer', { manifest, dir: root }]]))).rejects.toThrow(
      "the pack thumbnailer cannot be named as the harness names the thumbnail container's notice: rename the pack",
    );
  });
});

describe('the one writer (R1; A1)', () => {
  it("an entry not of R1's shape is refused before anything is written", async () => {
    const file = join(await temp('asha-home-'), 'licence-agreement.json');
    const bad = { ...entryOf({ licences: [], notices: [] }), how: 'yes' } as unknown as AgreementEntry;
    await expect(writeLicenceAgreement(file, bad)).rejects.toStrictEqual(
      new ShapeRefused('the entry.how', 'must be one of portal, terminal, flag, website'),
    );
    await expect(readFile(file)).rejects.toStrictEqual(absent(file));
  });
});

describe('what a launch is asked (R2, R3; A1)', () => {
  it('a recipe naming decisions uses the decision model and its base', async () => {
    const root = await temp('asha-decider-');
    await mkdir(join(root, 'catalogue'));
    const base = { ...chatEntry('base-model', { named: 'README.md' }), kind: 'decider-base' } as Record<
      string,
      unknown
    >;
    delete base['serve'];
    delete base['chat'];
    delete base['toolCallStart'];
    const adapter = {
      ...base,
      kind: 'decider',
      id: DECIDER_ID,
      repo: 'Org/adapter',
      base: 'base-model',
      license: {
        id: 'apache-2.0',
        source: `https://huggingface.co/Org/adapter/blob/${rev('a')}/README.md`,
        verified: '2026-11-04',
      },
    };
    await writeCatalogue(root, 'base-model', base);
    await writeCatalogue(root, DECIDER_ID, adapter);
    await writeCatalogue(root, 'alpha', chatEntry('alpha', { named: 'LICENSE', sha: ALPHA_LICENSE }));
    const { gate, file } = await agreements(root);
    await writeLicenceAgreement(
      file,
      entryOf({
        licences: [
          {
            id: 'apache-2.0',
            models: [
              {
                id: 'alpha',
                source: `https://huggingface.co/Org/alpha/blob/${rev('a')}/LICENSE`,
                fingerprint: ALPHA_LICENSE,
              },
            ],
          },
        ],
        notices: [],
      }),
    );
    const decides = { ...recipe('decides', 'alpha'), decisions: {} } as Recipe;
    const refusal = await refused(gate, 'decides', [decides]);
    expect(refusal.message).toBe(`licences not agreed: apache-2.0 (base-model, ${DECIDER_ID})${DETAIL_TAIL}`);
    // An embedding model is used too; one the catalogue does not have is no item.
    expect(
      await gate.check('e', { recipes: [recipe('e', 'alpha', { embeddingModel: 'nowhere' })], team: null }),
    ).toBeUndefined();
  });
});

describe("a host job environment's declared models at launch (model-training-team Answered 93)", () => {
  /** An installed pack whose host job environment `twin` declares `models`, its one command quantise a job. */
  function jobPack(dir: string, models: readonly string[] | undefined) {
    const files = ['team.json', 'python/twin/requirements.lock', 'python/twin/licences.json', 'python/twin/blocks.py'];
    const manifest = parseModuleManifest(
      {
        id: 'pack_t',
        kind: 'TeamPack',
        version: '0.1.0',
        licence: { id: 'Apache-2.0', url: 'https://example.com/license', read: '2026-11-29' },
        hosts: [],
        secrets: [],
        cost: { model: 'local' },
        python: [
          {
            id: 'twin',
            mode: 'host',
            python: '3.14',
            lock: 'python/twin/requirements.lock',
            licences: 'python/twin/licences.json',
            job: { entry: 'python/twin/blocks.py' },
            ...(models === undefined ? {} : { models }),
          },
        ],
        commands: [
          {
            name: 'quantise',
            env: 'twin',
            description: 'Quantises.',
            classes: [],
            timeoutMs: QUANTISE_TIMEOUT_MS,
            prefix: [],
            fixed: [],
            job: { gpu: false, resumable: false, diskGiB: 1, floorGiB: 1, peakGiB: 1 },
            arguments: {},
          },
        ],
        files: Object.fromEntries(files.map((path) => [path, hash('c')])),
      },
      'module.json',
    );
    return new Map([['pack_t', { manifest, dir }]]);
  }

  it("a grant of the environment's command uses each model it declares: one not agreed is refused naming it", async () => {
    const root = await temp('asha-declared-');
    await mkdir(join(root, 'catalogue'));
    await writeCatalogue(root, 'alpha', chatEntry('alpha', { named: 'LICENSE', sha: ALPHA_LICENSE }));
    await writeCatalogue(root, 'beta', chatEntry('beta', { named: 'LICENSE.md', sha: BETA_LICENSE }));
    const pack = await temp('asha-declared-pack-');
    const alphaOnly = entryOf({
      licences: [
        {
          id: 'apache-2.0',
          models: [
            {
              id: 'alpha',
              source: `https://huggingface.co/Org/alpha/blob/${rev('a')}/LICENSE`,
              fingerprint: ALPHA_LICENSE,
            },
          ],
        },
      ],
      notices: [],
    });
    const granting = recipe('r', 'alpha', {
      modules: ['pack_t/quantise'],
      messageTimeoutMs: QUANTISE_TIMEOUT_MS + TURN_OVERHEAD_MS,
    });
    const declaring = await agreements(root, jobPack(pack, ['beta']));
    await writeLicenceAgreement(declaring.file, alphaOnly);
    const refusal = await refused(declaring.gate, 'r', [granting]);
    expect(refusal.message).toBe(`licences not agreed: apache-2.0 (beta)${DETAIL_TAIL}`);
    expect(refusal.agreement.licences.map((l) => [l.id, l.models.map((m) => m.id)])).toEqual([
      ['apache-2.0', ['beta']],
    ]);
    // A launch that grants no command of the environment does not use them; one of a pack declaring none, neither.
    expect(await declaring.gate.check('r', { recipes: [recipe('r', 'alpha')], team: null })).toBeUndefined();
    const bare = await agreements(root, jobPack(pack, undefined));
    await writeLicenceAgreement(bare.file, alphaOnly);
    expect(await bare.gate.check('r', { recipes: [granting], team: null })).toBeUndefined();
  });

  it('a declared entry that does not load — not pinned by its revision — refuses the launch with its own error', async () => {
    const root = await temp('asha-declared-');
    await mkdir(join(root, 'catalogue'));
    await writeCatalogue(root, 'alpha', chatEntry('alpha', { named: 'LICENSE', sha: ALPHA_LICENSE }));
    const unpinned = Object.fromEntries(
      Object.entries(chatEntry('beta', { named: 'LICENSE.md', sha: BETA_LICENSE })).filter(
        ([key]) => key !== 'revision',
      ),
    );
    await writeCatalogue(root, 'beta', unpinned);
    const { gate } = await agreements(root, jobPack(await temp('asha-declared-pack-'), ['beta']));
    const granting = recipe('r', 'alpha', {
      modules: ['pack_t/quantise'],
      messageTimeoutMs: QUANTISE_TIMEOUT_MS + TURN_OVERHEAD_MS,
    });
    await expect(gate.check('r', { recipes: [granting], team: null })).rejects.toStrictEqual(
      new DefinitionError(join(root, 'catalogue', 'beta.json'), 'missing field revision'),
    );
  });
});

describe('the request (R4)', () => {
  it.each([
    ['not an object', 'yes', 'the body must be an object'],
    [
      'another key',
      { how: 'flag', agreement: {}, more: 1 },
      'the body must have exactly the keys agreement, how, not agreement, how, more',
    ],
    [
      'how of its own',
      { how: 'yes', agreement: { licences: [], notices: [], digest: 'd' } },
      'the body.how must be one of portal, terminal, flag, website',
    ],
    [
      'no digest',
      { how: 'flag', agreement: { licences: [], notices: [] } },
      'agreement must have exactly the keys digest, licences, notices, not licences, notices',
    ],
    [
      'an empty digest',
      { how: 'flag', agreement: { licences: [], notices: [], digest: '' } },
      'agreement.digest must be a non-empty string',
    ],
    // R1-SECURITY-001's class: a key the request names is echoed escaped, never as the control character itself.
    [
      'a key holding an escape character',
      { how: 'flag', agreement: {}, '\u001b[2J': 1 },
      'the body must have exactly the keys agreement, how, not \\u001b[2J, agreement, how',
    ],
  ])('%s is refused naming the field', (_label, body, detail) => {
    expect(() => parseLicencesRequest(body)).toThrow(new LicencesRequestInvalid(detail));
  });
});
