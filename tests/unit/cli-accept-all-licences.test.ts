// `asha --accept-all-licenses` by itself (the owner's report of 2026-12-19, policy R282): the flag the usage names used to
// be answered with the usage when it was the whole command line. Now it agrees, launching nothing and reaching no daemon,
// to every model licence and pack notice the home has not agreed to, prints them, and saves the yes as a launch's is:
// the same file, the same writer, `how` flag (docs/plans/archive/licence-agreement.md R4, R6). The flag's use with a
// message or a launching command is in cli.test.ts.

import { createHash } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { acceptAllLicencesCommand } from '../../src/cli/accept-licences.js';
import { EXIT, USAGE, runCli, type CliContext, type Ctx } from '../../src/cli/commands.js';
import { LicenceAgreements } from '../../src/daemon/licences/index.js';
import { installCommand, treeModuleIds } from '../../src/daemon/modules/install-command.js';
import { loadInstalledModules } from '../../src/daemon/modules/installed.js';
import { THUMBNAILER_NOTICE } from '../../src/daemon/licences/thumbnailer.js';
import { LICENCE_AGREEMENT_FILE } from '../../src/shared/paths.js';
import type { LicenceAgreementFile } from '../../src/shared/protocol.js';
import { RecordingLogger } from '../helpers/fakes.js';
import {
  ALPHA_LICENSE,
  BETA_LICENSE,
  chatEntry,
  recipe,
  removeTemps,
  temp,
  writeCatalogue,
} from '../helpers/licence-fixtures.js';

afterEach(removeTemps);

const AT = Date.parse('2026-12-19T15:00:00.000Z');
const ALPHA_SOURCE = (revision: string) => `https://huggingface.co/Org/alpha/blob/${revision}/LICENSE`;

/** A home and a tree whose catalogue holds alpha (apache-2.0), and a CLI context that reaches no daemon. */
async function world(withBeta = false) {
  const home = await temp('asha-accept-home-');
  const root = await temp('asha-accept-root-');
  await mkdir(join(root, 'catalogue'));
  const alpha = chatEntry('alpha', { named: 'LICENSE', sha: ALPHA_LICENSE });
  await writeCatalogue(root, 'alpha', alpha);
  if (withBeta)
    await writeCatalogue(root, 'beta', chatEntry('beta', { licence: 'mit', named: 'LICENSE.md', sha: BETA_LICENSE }));
  const out: string[] = [];
  const err: string[] = [];
  const logger = new RecordingLogger();
  const refuse = (what: string) => () => {
    throw new Error(`${what} reached by a command that launches nothing`);
  };
  const ctx = {
    env: { ASHA_HOME: home },
    root,
    version: '0.2.15',
    now: () => AT,
    createLogger: () => logger,
    stdout: (t: string) => out.push(t),
    stderr: (t: string) => err.push(t),
    terminal: { stdout: false, stderr: false },
    fetch: refuse('the network'),
    startDaemon: refuse('a daemon start'),
    spawnServer: refuse('a server spawn'),
  } as unknown as CliContext;
  const file = join(home, LICENCE_AGREEMENT_FILE);
  const stored = async (): Promise<LicenceAgreementFile> =>
    JSON.parse(await readFile(file, 'utf8')) as LicenceAgreementFile;
  const gate = new LicenceAgreements({ file, root, installed: new Map(), clock: () => new Date(AT), logger });
  return { ctx, out, err, file, stored, gate, root, logger, home };
}

const CLOSING =
  'asha asks again only for a licence or notice it adds or changes later, once, at the first launch that uses it.';

describe('asha --accept-all-licenses by itself', () => {
  it('agrees to everything the home knows, prints it on stdout, and answers with no usage', async () => {
    const w = await world();
    expect(await runCli(['--accept-all-licenses'], w.ctx)).toBe(EXIT.ok);
    // Nothing on stderr, and no `licences.agreed` info line for the CLI's logger to echo as JSON over the summary.
    expect(w.err).toEqual([]);
    expect(w.logger.entries).toEqual([]);
    expect(w.out.join('')).toBe(
      '✓ agreed (--accept-all-licenses) to these model licences and pack notices:\n' +
        `  apache-2.0\n    alpha: ${ALPHA_SOURCE('a'.repeat(40))}\n` +
        `  the thumbnail container's notice:\n    ${THUMBNAILER_NOTICE.text.replaceAll('\n', '\n    ')}\n` +
        `Saved in ${w.file}, as a launch's yes is. ${CLOSING}\n`,
    );
    expect(w.out.join('')).not.toContain('usage:');
    expect(w.out.join('')).not.toContain(USAGE);
  });

  it("saves the yes as a launch's is: one entry, how flag, the harness version, every known item", async () => {
    const w = await world();
    await runCli(['--accept-all-licenses'], w.ctx);
    expect(await w.stored()).toEqual({
      agreements: [
        {
          agreedAt: '2026-12-19T15:00:00.000Z',
          how: 'flag',
          harnessVersion: '0.2.15',
          licences: [
            {
              id: 'apache-2.0',
              models: [{ id: 'alpha', source: ALPHA_SOURCE('a'.repeat(40)), fingerprint: ALPHA_LICENSE }],
            },
          ],
          notices: [THUMBNAILER_NOTICE],
        },
      ],
    });
  });

  it('a launch is then no longer refused: the daemon’s own check finds nothing outstanding', async () => {
    const w = await world();
    expect(
      await w.gate.check('alpha-recipe', { recipes: [recipe('alpha-recipe', 'alpha')], team: null }),
    ).toBeDefined();
    await runCli(['--accept-all-licenses'], w.ctx);
    expect(
      await w.gate.check('alpha-recipe', { recipes: [recipe('alpha-recipe', 'alpha')], team: null }),
    ).toBeUndefined();
    expect(await w.gate.check('file storage', { recipes: [], team: null, thumbnailer: true })).toBeUndefined();
  });

  it('with nothing outstanding says so, exits 0, and writes nothing', async () => {
    const w = await world();
    await runCli(['--accept-all-licenses'], w.ctx);
    const kept = await readFile(w.file, 'utf8');
    w.out.length = 0;
    expect(await runCli(['--accept-all-licenses'], w.ctx)).toBe(EXIT.ok);
    expect(w.out).toEqual([
      `✓ nothing to agree to: every model licence and pack notice this home knows is already agreed (${w.file}).\n`,
    ]);
    expect(w.err).toEqual([]);
    expect(await readFile(w.file, 'utf8')).toBe(kept);
  });

  it('in a home that has agreed, agrees only to what was added since, keeping the earlier yes byte for byte', async () => {
    const w = await world();
    await runCli(['--accept-all-licenses'], w.ctx);
    const first = await readFile(w.file, 'utf8');
    // A model added to the tree later, under another licence.
    await writeCatalogue(w.root, 'beta', chatEntry('beta', { licence: 'mit', named: 'LICENSE.md', sha: BETA_LICENSE }));
    w.out.length = 0;
    expect(await runCli(['--accept-all-licenses'], w.ctx)).toBe(EXIT.ok);
    expect(w.out.join('')).toBe(
      '✓ agreed (--accept-all-licenses) to these model licences and pack notices:\n' +
        `  mit\n    beta: https://huggingface.co/Org/beta/blob/${'a'.repeat(40)}/LICENSE.md\n` +
        `Saved in ${w.file}, as a launch's yes is. ${CLOSING}\n`,
    );
    const stored = await w.stored();
    expect(stored.agreements).toHaveLength(2);
    expect(stored.agreements[1]?.how).toBe('flag');
    expect(stored.agreements[1]?.licences.map((l) => l.id)).toEqual(['mit']);
    // The file is `{"agreements":[`, one entry a line, `]}`: the first entry's line is still there, as it was.
    expect((await readFile(w.file, 'utf8')).split('\n')[1]).toBe(`${first.split('\n')[1] ?? ''},`);
  });

  it('is the same with --verbose, before or after it', async () => {
    for (const argv of [
      ['--verbose', '--accept-all-licenses'],
      ['--accept-all-licenses', '--verbose'],
    ]) {
      const w = await world();
      expect([await runCli(argv, w.ctx), (await w.stored()).agreements.length]).toEqual([EXIT.ok, 1]);
    }
  });

  it('a home file that does not parse is a ✗ line on stderr, exit 1, and the file is left as it was', async () => {
    const w = await world();
    await writeFile(w.file, '{"agreements": 7}');
    expect(await runCli(['--accept-all-licenses'], w.ctx)).toBe(EXIT.failed);
    expect(w.out).toEqual([]);
    expect(w.err.join('')).toMatch(/^✗ .*licence-agreement\.json is not a valid licence agreement: .*\n$/);
    expect(await readFile(w.file, 'utf8')).toBe('{"agreements": 7}');
  });

  it('with anything else on the line it is still the flag of that command, not a command of its own', async () => {
    const w = await world();
    // An unrecognised word is the message parser's, answered with the usage as before; nothing is agreed.
    expect(await runCli(['--accept-all-licenses', 'bogus=1'], w.ctx)).toBe(EXIT.usage);
    await expect(readFile(w.file, 'utf8')).rejects.toThrow('ENOENT');
  });
});

/** A TeamPack's module.json with a notice: the least a manifest holds. */
const packManifest = (id: string, notice: string): string =>
  JSON.stringify({
    id,
    kind: 'TeamPack',
    version: '0.1.0',
    licence: { id: 'Apache-2.0', url: 'https://example.com/license', read: '2026-12-19' },
    hosts: [],
    secrets: [],
    cost: { model: 'local' },
    python: [],
    commands: [],
    files: { 'team.json': 'a'.repeat(64) },
    notice,
  });

describe('packs installed in the home count, as the daemon counts them (review I-3)', () => {
  /** The daemon's own gate over the packs the home has installed, as its boot loads them. */
  async function daemonGate(w: Awaited<ReturnType<typeof world>>): Promise<LicenceAgreements> {
    const treeIds = await treeModuleIds(w.root);
    const installed = await loadInstalledModules(
      join(w.home, 'modules'),
      w.logger,
      (id) => installCommand(id, treeIds),
      treeIds,
    );
    return new LicenceAgreements({
      file: w.file,
      root: w.root,
      installed,
      clock: () => new Date(AT),
      logger: w.logger,
    });
  }

  it("an installed pack's notice and its own catalogue's models are agreed, and its team's launch is then not refused", async () => {
    const w = await world();
    const dir = join(w.home, 'modules', 'pack_n');
    await mkdir(join(dir, 'catalogue'), { recursive: true });
    await writeFile(join(dir, 'module.json'), packManifest('pack_n', 'Pack N screens nothing.'));
    await writeFile(
      join(dir, 'catalogue', 'inner.json'),
      JSON.stringify(chatEntry('inner', { licence: 'mit', named: 'LICENSE.md', sha: BETA_LICENSE })),
    );
    expect(
      await (await daemonGate(w)).check('pack_n', { recipes: [recipe('r', 'inner')], team: 'pack_n' }),
    ).toBeDefined();
    expect(await runCli(['--accept-all-licenses'], w.ctx)).toBe(EXIT.ok);
    const [entry] = (await w.stored()).agreements;
    expect(entry?.notices.map((n) => n.pack)).toEqual(['pack_n', 'thumbnailer']);
    expect(entry?.licences.map((l) => [l.id, l.models.map((m) => m.id)])).toEqual([
      ['apache-2.0', ['alpha']],
      ['mit', ['inner']],
    ]);
    expect(w.out.join('')).toContain("  the pack_n pack's notice:\n    Pack N screens nothing.\n");
    expect(
      await (await daemonGate(w)).check('pack_n', { recipes: [recipe('r', 'inner')], team: 'pack_n' }),
    ).toBeUndefined();
  });

  it("an installed copy of a tree's pack shadows it: its notice, not the tree's, is the one agreed", async () => {
    const w = await world();
    const tree = join(w.root, 'modules', 'pack_s');
    const installed = join(w.home, 'modules', 'pack_s');
    await mkdir(tree, { recursive: true });
    await mkdir(installed, { recursive: true });
    await writeFile(join(tree, 'module.json'), packManifest('pack_s', 'The tree says A.'));
    await writeFile(join(installed, 'module.json'), packManifest('pack_s', 'The installed copy says B.'));
    expect(await runCli(['--accept-all-licenses'], w.ctx)).toBe(EXIT.ok);
    const notice = (await w.stored()).agreements[0]?.notices.find((n) => n.pack === 'pack_s');
    expect(notice).toEqual({
      pack: 'pack_s',
      text: 'The installed copy says B.',
      fingerprint: createHash('sha256').update('The installed copy says B.').digest('hex'),
    });
    expect(await (await daemonGate(w)).check('pack_s', { recipes: [], team: 'pack_s' })).toBeUndefined();
  });
});

describe('the lock on the agreement file (review I-4)', () => {
  it('another process writing the file, for the whole wait, is one ✗ line, exit 1, and nothing written', async () => {
    const w = await world();
    // A live process that started before this file did, holding the lock: the test runner's parent.
    await writeFile(`${w.file}.lock`, String(process.ppid));
    const lock = {
      pid: process.pid,
      isAlive: () => true,
      waitMs: 60,
      now: () => Date.now(),
      sleep: (ms: number) => new Promise<void>((r) => setTimeout(r, ms)),
    };
    const code = await acceptAllLicencesCommand(w.ctx as unknown as Ctx, lock);
    expect(code).toBe(EXIT.failed);
    expect(w.out).toEqual([]);
    expect(w.err).toHaveLength(1);
    expect(w.err[0]).toMatch(
      /^✗ .*licence-agreement\.json\.lock is held by live process \d+, which is writing the licence agreement; waited \d+ ms for it: nothing was written, run it again\n$/,
    );
    await expect(readFile(w.file, 'utf8')).rejects.toThrow('ENOENT');
  });

  it('a lock left by a process that died is cleared, and the yes is made', async () => {
    const w = await world();
    await writeFile(`${w.file}.lock`, '999999');
    expect(await runCli(['--accept-all-licenses'], w.ctx)).toBe(EXIT.ok);
    expect((await w.stored()).agreements).toHaveLength(1);
    await expect(readFile(`${w.file}.lock`, 'utf8')).rejects.toThrow('ENOENT');
  });
});

describe('the usage names the command', () => {
  it('lists asha --accept-all-licenses as a command of its own, and the flag points to it', () => {
    const entry = USAGE.indexOf('  asha --accept-all-licenses\n');
    const help = USAGE.indexOf('  asha --help      this text');
    expect([entry > 0, help > entry]).toEqual([true, true]);
    expect(USAGE).toContain('(by itself it is the command above)');
  });
});
