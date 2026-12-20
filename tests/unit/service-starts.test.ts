// The bound on a crash loop under launchd (docs/plans/archive/persistent-macos.md R12; A6, A12): the server's own count of its
// starts on a fixed clock, and the launcher's, the real `asha` script run by the real bash over a stub build and a stub
// node, for the starts in which Node never runs.

import { spawnSync } from 'node:child_process';
import { chmod, copyFile, mkdir, mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { ServiceStarts } from '../../src/daemon/service-starts.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { harnessPaths } from '../../src/shared/paths.js';
import { RecordingLogger } from '../helpers/fakes.js';

const REPO = join(import.meta.dirname, '..', '..');
let dir: string;
let home: string;
beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'asha-service-starts-'));
  home = join(dir, 'home');
  await mkdir(home);
});
afterEach(() => rm(dir, { recursive: true, force: true }));

const homeFiles = async () => (await readdir(home)).sort(byCodeUnit);

describe('ServiceStarts', () => {
  /** 2026-12-11T09:00:00Z, in ms. */
  const NOW = 1_796_979_600_000;
  const logger = () => new RecordingLogger();
  /** The starts file the launcher wrote, one line each, so many seconds before NOW; the last is this start's. */
  const wrote = (...secondsAgo: number[]) =>
    writeFile(join(home, 'service-starts'), secondsAgo.map((s) => `${String(NOW / 1000 - s)}\n`).join(''));
  const starts = (log = logger()) =>
    new ServiceStarts({ paths: harnessPaths({ ASHA_HOME: home }), logger: log, now: () => NOW });

  it('the sixth start within 300 s is refused: logged at error with all six, the count put aside', async () => {
    await wrote(299, 240, 180, 120, 60, 0);
    const log = logger();
    expect(await starts(log).begin()).toBe('gave_up');
    expect(log.entries).toEqual([
      {
        level: 'error',
        event: 'daemon.restart_intensity_exceeded',
        fields: {
          error: new Error('the server started 6 times in 300 s and did not stay up; it is not started again'),
          starts: [
            '2026-12-11T08:55:01.000Z',
            '2026-12-11T08:56:00.000Z',
            '2026-12-11T08:57:00.000Z',
            '2026-12-11T08:58:00.000Z',
            '2026-12-11T08:59:00.000Z',
            '2026-12-11T09:00:00.000Z',
          ],
        },
      },
    ]);
    expect(await homeFiles()).toEqual(['service-gave-up']);
  });

  it.each([
    ['five starts', [240, 180, 120, 60, 0]],
    ['six, the first 300 s old', [300, 240, 180, 120, 60, 0]],
  ])('%s: goes on, keeping only the starts within 300 s', async (_, ago) => {
    await wrote(...ago);
    const log = logger();
    expect(await starts(log).begin()).toBe('go');
    expect(await readFile(join(home, 'service-starts'), 'utf8')).toBe(
      [240, 180, 120, 60, 0].map((s) => `${String(NOW / 1000 - s)}\n`).join(''),
    );
    expect(log.entries).toEqual([]);
  });

  it('a time ahead of the clock, or a line that is no time, is no start', async () => {
    await writeFile(
      join(home, 'service-starts'),
      `x\n\n${String(NOW / 1000 + 60)}\n${'1\n'.repeat(5)}${String(NOW / 1000)}\n`,
    );
    expect(await starts().begin()).toBe('go');
    expect(await readFile(join(home, 'service-starts'), 'utf8')).toBe(`${String(NOW / 1000)}\n`);
  });

  it('with no file (a job whose launcher counts nothing) goes on and writes none', async () => {
    expect(await starts().begin()).toBe('go');
    expect(await homeFiles()).toEqual([]);
  });

  it('a file it cannot read fails the start', async () => {
    await mkdir(join(home, 'service-starts'));
    await expect(starts().begin()).rejects.toThrow('EISDIR');
  });

  it('a server that came up has not given up; a stop that was asked for ends the count', async () => {
    await wrote(10, 0);
    await writeFile(join(home, 'service-gave-up'), '');
    await starts().up();
    expect(await homeFiles()).toEqual(['service-starts']);
    await starts().asked();
    expect(await homeFiles()).toEqual([]);
    // Both again, with nothing there.
    await starts().up();
    await starts().asked();
    expect(await homeFiles()).toEqual([]);
  });
});

// Neither may end the server, nor make a stop that was asked for exit as a failure, which launchd would undo.
it.each(['up', 'asked'] as const)(
  'ServiceStarts.%s: a file that cannot be removed is logged, and no failure',
  async (what) => {
    const name = what === 'up' ? 'service-gave-up' : 'service-starts';
    await mkdir(join(home, name));
    const logger = new RecordingLogger();
    await new ServiceStarts({ paths: harnessPaths({ ASHA_HOME: home }), logger, now: () => 0 })[what]();
    expect(logger.entries).toEqual([
      {
        level: 'error',
        event: 'service.starts_not_cleared',
        fields: { file: join(home, name), error: expect.objectContaining({ code: 'ERR_FS_EISDIR' }) as unknown },
      },
    ]);
  },
);

describe('the launcher under launchd (the asha script)', () => {
  let root: string;
  let bin: string;
  beforeEach(async () => {
    root = join(dir, 'root');
    bin = join(dir, 'bin');
    await mkdir(join(root, 'dist', 'src', 'cli'), { recursive: true });
    await mkdir(bin);
    await copyFile(join(REPO, 'asha'), join(root, 'asha'));
    await chmod(join(root, 'asha'), 0o755);
    await writeFile(join(root, 'dist', 'src', 'cli', 'main.js'), '');
  });
  /** A `node` that is version `version` to the launcher's `node --version`, and otherwise prints its arguments on both streams and exits 3. */
  const stubNode = async (version = 'v24.0.0') => {
    await writeFile(
      join(bin, 'node'),
      `#!/bin/sh\nif [ "$1" = "--version" ]; then echo ${version}; exit 0; fi\necho "out $*"\necho "err" >&2\nexit 3\n`,
    );
    await chmod(join(bin, 'node'), 0o755);
  };
  const run = (args: readonly string[], env: Record<string, string>) => {
    const done = spawnSync(join(root, 'asha'), args, {
      env: { PATH: `${bin}:/usr/bin:/bin`, ...env },
      encoding: 'utf8',
      timeout: 10_000,
    });
    return [done.status, done.stdout, done.stderr];
  };
  const underLaunchd = (args: readonly string[] = ['--server']) =>
    run(args, { ASHA_HOME: home, ASHA_SUPERVISOR: 'launchd:test' });
  const serverLog = () => readFile(join(home, 'logs', 'server.log'), 'utf8');
  const main = () => join(root, 'dist', 'src', 'cli', 'main.js');

  it('appends everything to server.log and records the start', async () => {
    await stubNode();
    await mkdir(join(home, 'logs'));
    await writeFile(join(home, 'logs', 'server.log'), 'before\n');
    const from = Math.floor(Date.now() / 1000);
    expect(underLaunchd()).toEqual([3, '', '']);
    const to = Math.floor(Date.now() / 1000);
    expect(await serverLog()).toBe(`before\nout ${main()} --server\nerr\n`);
    const recorded = await readFile(join(home, 'service-starts'), 'utf8');
    expect(recorded).toMatch(/^\d{10}\n$/);
    expect(Number(recorded)).toBeGreaterThanOrEqual(from);
    expect(Number(recorded)).toBeLessThanOrEqual(to);
  });

  it('stops a loop in which the server never runs: six starts fail, the seventh says so and exits 0', async () => {
    await stubNode();
    await rm(main());
    const notBuilt = `asha: not built — run \`npm install && npm run build\` in ${root} first\n`;
    for (let start = 1; start <= 6; start += 1) expect(underLaunchd()).toEqual([1, '', '']);
    expect(await serverLog()).toBe(notBuilt.repeat(6));
    expect(await homeFiles()).toEqual(['logs', 'service-starts']);

    expect(underLaunchd()).toEqual([0, '', '']);
    expect(await serverLog()).toBe(
      `${notBuilt.repeat(6)}asha: 6 starts in a row failed before the server ran; not starting it again. Once the cause above is fixed: asha --start\n`,
    );
    expect(await homeFiles()).toEqual(['logs', 'service-gave-up']);
    // The next boot counts from one again.
    expect(underLaunchd()).toEqual([1, '', '']);
    expect((await readFile(join(home, 'service-starts'), 'utf8')).split('\n')).toHaveLength(2);
  });

  it('a Node of another major is a start in which the server never ran: said in the log, counted, exit 1 (leftover 74)', async () => {
    await stubNode('v22.13.1');
    const said =
      'asha: Node.js 22.13.1 found, ^24.0.0 needed (engines in package.json) — get it with: brew install node@24 && export PATH="$(brew --prefix node@24)/bin:$PATH"\n';
    expect(underLaunchd()).toEqual([1, '', '']);
    expect(await serverLog()).toBe(said);
    expect((await readFile(join(home, 'service-starts'), 'utf8')).split('\n')).toHaveLength(2);
  });

  it('with its home gone exits 0 and makes nothing', async () => {
    await rm(home, { recursive: true });
    expect(underLaunchd()).toEqual([0, '', '']);
    await expect(readdir(home)).rejects.toThrow('ENOENT');
  });

  it.each([
    ['itself', {}, (): string => join(root, 'asha')],
    [
      'what a wrapper gave it, the link an upgrade keeps',
      { ASHA_PROGRAM: '/brew/bin/asha' },
      (): string => '/brew/bin/asha',
    ],
  ])('tells asha the path that starts it: %s', async (_, env: Record<string, string>, program) => {
    await writeFile(
      join(bin, 'node'),
      '#!/bin/sh\nif [ "$1" = "--version" ]; then echo v24.0.0; exit 0; fi\necho "$ASHA_PROGRAM"\n',
    );
    await chmod(join(bin, 'node'), 0o755);
    expect(run(['--help'], env)).toEqual([0, `${program()}\n`, '']);
  });

  it.each([
    ['--server without launchd', ['--server'], {}],
    ['another command under launchd’s variable', ['--status'], { ASHA_SUPERVISOR: 'launchd:test' }],
  ])('%s: runs as ever, its output its own, nothing written', async (_, args, env) => {
    await stubNode();
    expect(run(args, { ASHA_HOME: home, ...env })).toEqual([3, `out ${main()} ${args.join(' ')}\n`, 'err\n']);
    expect(await homeFiles()).toEqual([]);
  });
});
