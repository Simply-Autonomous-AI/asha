// The thumbnail container's notice as the file-storage commands read and write it (docs/plans/archive/licence-agreement.md R11,
// A11): the daemon's own check run over the home's agreement file in the CLI's process, the yes appended through the same
// writer, and an agreement file that does not parse an error and never a yes. The commands that ask it are in
// cloud-channels-cli.test.ts.

import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { agreeToThumbnailer, thumbnailerLicence } from '../../src/cli/thumbnailer-licence.js';
import type { Ctx } from '../../src/cli/commands.js';
import { LicenceAgreementInvalid, LicenceAgreementLocked } from '../../src/daemon/licences/index.js';
import { EXIT } from '../../src/shared/lines.js';
import { THUMBNAILER_NOTICE } from '../../src/daemon/licences/thumbnailer.js';
import { LICENCE_AGREEMENT_FILE, harnessPaths } from '../../src/shared/paths.js';
import { RecordingLogger } from '../helpers/fakes.js';

const AT = Date.parse('2026-11-29T15:00:00.000Z');
const OFFER = {
  licences: [],
  notices: [THUMBNAILER_NOTICE],
  digest: 'f0a8b471be7a1023e81bf22d7b9f04522516dd9fee7f2c6a387f00811385357d',
};

const dirs: string[] = [];
afterEach(async () => {
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

/** A home and an empty tree, and the licence the commands are given over them. */
async function world() {
  const home = await mkdtemp(join(tmpdir(), 'asha-thumb-licence-home-'));
  const root = await mkdtemp(join(tmpdir(), 'asha-thumb-licence-root-'));
  dirs.push(home, root);
  const paths = harnessPaths({ ASHA_HOME: home });
  const logger = new RecordingLogger();
  const ctx = { root, now: () => AT, version: '0.2.9', createLogger: () => logger } as unknown as Ctx;
  return { licence: thumbnailerLicence(ctx, paths), file: join(home, LICENCE_AGREEMENT_FILE), logger };
}

describe("the thumbnail container's notice over the home's agreement file (R11; A11)", () => {
  it('is outstanding in a home with no agreement, with every known item and their digest, logged once', async () => {
    const w = await world();
    expect(await w.licence.outstanding()).toEqual(OFFER);
    expect(w.logger.entries.map((e) => [e.level, e.event, e.fields])).toEqual([
      ['info', 'agent.licences_not_agreed', { target: 'file storage' }],
    ]);
  });

  it('the yes is appended with how and the harness version, and the notice is then agreed', async () => {
    const w = await world();
    await expect(w.licence.agree(OFFER, 'terminal')).resolves.toBe(true);
    expect(JSON.parse(await readFile(w.file, 'utf8'))).toEqual({
      agreements: [
        {
          agreedAt: '2026-11-29T15:00:00.000Z',
          how: 'terminal',
          harnessVersion: '0.2.9',
          licences: [],
          notices: [THUMBNAILER_NOTICE],
        },
      ],
    });
    expect(await w.licence.outstanding()).toBeUndefined();
  });

  it('a second yes to the same lists is stale: false, and the file is kept as it is', async () => {
    const w = await world();
    await w.licence.agree(OFFER, 'flag');
    const once = await readFile(w.file, 'utf8');
    await expect(w.licence.agree(OFFER, 'flag')).resolves.toBe(false);
    expect(await readFile(w.file, 'utf8')).toBe(once);
  });

  it('an agreement file that does not parse is LicenceAgreementInvalid, never a yes', async () => {
    const w = await world();
    await writeFile(w.file, '{"agreements": 7}');
    await expect(w.licence.outstanding()).rejects.toThrow(LicenceAgreementInvalid);
  });
});

describe("the agreement file's lock held by another process for the whole wait (review I-4)", () => {
  it('is one ✗ line and exit 1, nothing agreed, never a stack', async () => {
    const said: string[] = [];
    const ctx = { acceptAllLicenses: true, stderr: (text: string) => said.push(text) } as unknown as Ctx;
    const licence = {
      outstanding: () => Promise.resolve(OFFER),
      agree: () =>
        Promise.reject(new LicenceAgreementLocked('/path/to/asha-home/licence-agreement.json.lock', 4242, 10_000)),
    };
    expect(await agreeToThumbnailer(ctx, licence, () => Promise.resolve(true))).toBe(EXIT.failed);
    expect(said.at(-1)).toBe(
      '✗ /path/to/asha-home/licence-agreement.json.lock is held by live process 4242, which is writing the licence agreement; waited 10000 ms for it: nothing was written, run it again\n',
    );
  });
});
