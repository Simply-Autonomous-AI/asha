// The licence agreement (docs/plans/licence-agreement.md R1, R2, R4; A1): a fingerprint from the pinned licence file
// or the card's revision; a tree with no catalogue knowing nothing; an entry not of R1's shape refused before anything
// is written; a recipe naming decisions using the decision model and its base; and the request refused naming its
// field. The cases over a tree that holds the repository's image_generation pack — the known items, the one writer,
// the lists a launch asks and the yes — are in the internal licence-agreement-tree.test.ts, as the published tree
// does not hold the pack (docs/plans/oss-release.md R12).

import { mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { DECIDER_ID } from '../../src/daemon/decider/layout.js';
import type { Recipe } from '../../src/daemon/definitions/index.js';
import {
  LicencesRequestInvalid,
  ShapeRefused,
  everyKnownItem,
  knownItems,
  modelFingerprint,
  parseLicencesRequest,
  writeLicenceAgreement,
} from '../../src/daemon/licences/index.js';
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

describe('the known items and their fingerprints (R1, R2; A1)', () => {
  it('modelFingerprint reads the pinned licence file, or the revision for a card', () => {
    const alpha = chatEntry('alpha', { named: 'LICENSE', sha: ALPHA_LICENSE });
    expect(modelFingerprint(parseEntry(alpha))).toBe(ALPHA_LICENSE);
    expect(modelFingerprint(parseEntry(chatEntry('beta', { named: 'LICENSE.md', sha: BETA_LICENSE })))).toBe(
      BETA_LICENSE,
    );
    expect(modelFingerprint(parseEntry(chatEntry('c', { named: 'README.md', revision: rev('d') })))).toBe(rev('d'));
  });

  it('a tree with no catalogue/ and no modules/ knows nothing', async () => {
    const root = await temp('asha-empty-');
    expect(everyKnownItem(await knownItems(root, new Map()))).toEqual({ licences: [], notices: [] });
  });
});

describe('the one writer (R1; A1)', () => {
  it("an entry not of R1's shape is refused before anything is written", async () => {
    const file = join(await temp('asha-home-'), 'licence-agreement.json');
    const bad = { ...entryOf({ licences: [], notices: [] }), how: 'yes' } as unknown as AgreementEntry;
    await expect(writeLicenceAgreement(file, bad)).rejects.toStrictEqual(
      new ShapeRefused('the entry.how', 'must be one of portal, terminal, flag'),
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
      'the body.how must be one of portal, terminal, flag',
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
