// Installing and removing the decision model (docs/plans/archive/decider-tool.md R15, R15b): the summary and the `yes`
// question before anything runs, every part staged and promoted by one rename under the model cache's lock, a race's
// promotion kept, a failing step leaving the promoted parts in place, and a removal that renames-then-deletes and
// names what it freed.

import { afterEach, describe, expect, it } from 'vitest';

import {
  DECIDER_MEMORY,
  DECIDER_PACKAGES_SIZE,
  PYTHON_LEFT_LINE,
  checkpointConfig,
  installDecider,
  installSummary,
  lockedPackages,
  nodeDeciderFs,
  removeFolders,
  removableFolders,
  type DeciderHost,
  type DeciderOutput,
  type InstallProps,
  type RemoveProps,
} from '../../src/daemon/decider/install.js';
import { DeciderFailed } from '../../src/daemon/decider/contract.js';
import type { CatalogueFile } from '../../src/daemon/definitions/index.js';
import { DECIDER_PYTHON, type DeciderLayout } from '../../src/daemon/decider/layout.js';
import type { CachedModel } from '../../src/daemon/model-store/index.js';
import { join } from 'node:path';

import { chmod, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';

import { CommandNotFound, type CommandResult, type CommandRunner } from '../../src/daemon/process/index.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { RecordingLogger } from '../helpers/fakes.js';

// ---------------------------------------------------------------- the fakes

/** A scripted runner: every command answered from a queue of results, commands recorded. */
function scriptedRunner(script: Map<string, CommandResult | Error>): {
  runner: CommandRunner;
  commands: [string, string[]][];
} {
  const commands: [string, string[]][] = [];
  return {
    commands,
    runner: {
      run: (command: string, args: readonly string[]) => {
        commands.push([command, [...args]]);
        // The venv and pip commands carry the staging folder: matched on their first words.
        let key = `${command} ${args.join(' ')}`;
        if (args[0] === '-m' && args[1] === 'venv') key = '<venv>';
        if (args[0] === 'install' && command === 'brew') key = 'brew --version';
        if (args[0] === 'install') key = '<pip>';
        // After brew install python@3.14 has run, the interpreter works: the probes then see Python 3.14.
        if (key === `${DECIDER_PYTHON} --version` && commands.some(([c, a]) => c === 'brew' && a[0] === 'install'))
          return Promise.resolve({ code: 0, stdout: 'Python 3.14.4', stderr: '' });
        const answer = script.get(key);
        if (answer === undefined) return Promise.reject(new Error(`not scripted: ${command} ${args.join(' ')}`));
        if (answer instanceof Error) return Promise.reject(answer);
        return Promise.resolve(answer);
      },
    } as unknown as CommandRunner,
  };
}

/** A recording fs: folders and files in a map, calls listed. Gone is what the map says. */
function fakeFs(options: { failRemoveFor?: ReadonlySet<string>; failRenameFor?: ReadonlySet<string> } = {}) {
  const folders = new Set<string>();
  const files = new Map<string, string>();
  const links = new Map<string, string>();
  const calls: string[] = [];
  return {
    folders,
    files,
    links,
    calls,
    fs: {
      present: (path: string) => {
        calls.push(`present ${path}`);
        return Promise.resolve(folders.has(path) || files.has(path) || links.has(path));
      },
      makeDir: (path: string) => {
        calls.push(`makeDir ${path}`);
        if (folders.has(path)) return Promise.reject(new Error(`EEXIST: ${path}`));
        folders.add(path);
        return Promise.resolve();
      },
      rename: (from: string, to: string) => {
        calls.push(`rename ${from} -> ${to}`);
        if (options.failRenameFor?.has(from)) return Promise.reject(new Error(`rename refused: ${from}`));
        if (folders.has(from)) {
          folders.delete(from);
          folders.add(to);
        } else if (files.has(from)) {
          const text = files.get(from);
          if (text !== undefined) files.set(to, text);
          else return Promise.reject(new Error(`ENOENT: ${from}`));
          files.delete(from);
        } else return Promise.reject(new Error(`ENOENT: ${from}`));
        return Promise.resolve();
      },
      remove: (path: string) => {
        calls.push(`remove ${path}`);
        if (options.failRemoveFor?.has(path)) return Promise.reject(new Error(`remove refused: ${path}`));
        folders.delete(path);
        for (const f of [...files.keys()]) if (f.startsWith(`${path}/`)) files.delete(f);
        return Promise.resolve();
      },
      readText: (path: string) => {
        calls.push(`readText ${path}`);
        const text = files.get(path);
        if (text === undefined) return Promise.reject(new Error(`ENOENT: ${path}`));
        return Promise.resolve(text);
      },
      writeText: (path: string, text: string) => {
        calls.push(`writeText ${path}`);
        if (files.has(path)) return Promise.reject(new Error(`EEXIST: ${path}`));
        files.set(path, text);
        return Promise.resolve();
      },
      link: (target: string, path: string) => {
        calls.push(`link ${target} -> ${path}`);
        links.set(path, target);
        return Promise.resolve();
      },
      list: (dir: string) => {
        calls.push(`list ${dir}`);
        const names = new Set<string>();
        for (const f of [...folders, ...files.keys(), ...links.keys()])
          if (f.startsWith(`${dir}/`)) names.add(f.slice(dir.length + 1).split('/')[0] ?? '');
        return Promise.resolve([...names]);
      },
      bytes: (path: string) => {
        calls.push(`bytes ${path}`);
        let total = 0;
        if (folders.has(path)) {
          for (const [f, text] of files) if (f.startsWith(`${path}/`)) total += text.length;
        } else {
          const text = files.get(path);
          if (text !== undefined) total += text.length;
        }
        return Promise.resolve(total);
      },
    },
  };
}

const LOCK_TEXT = [
  '# a comment',
  'torch==2.1.0 \\',
  '  --hash=sha256:abc',
  'strands-decider==1.2.3',
  'not a pin',
  'x==1.0 \\',
].join('\n');

/** Everything around an install over a fake world, with the layout's parts absent (helper of every test). */
function world(
  options: {
    readonly pythonVersion?: CommandResult | Error | null;
    readonly venvResult?: CommandResult;
    readonly pipResult?: CommandResult;
    readonly brewResult?: CommandResult;
    readonly confirm?: () => Promise<boolean>;
    /** Answers the version probe from the second on: the interpreter leaves PATH between probe and step. */
    readonly pythonLeavesAfterProbe?: boolean;
  } = {},
): {
  props: InstallProps;
  host: DeciderHost;
  logger: RecordingLogger;
  out: DeciderOutput;
  commands: [string, string[]][];
  stdout: string[];
  stderr: string[];
  progress: string[];
  fs: ReturnType<typeof fakeFs>['fs'];
  folders: Set<string>;
  files: Map<string, string>;
  calls: string[];
  lockCount: () => number;
} {
  const logger = new RecordingLogger();
  const stdout: string[] = [];
  const stderr: string[] = [];
  const progress: string[] = [];
  const out: DeciderOutput = {
    stdout: (t) => stdout.push(t),
    stderr: (t) => stderr.push(t),
    progress: (t) => progress.push(t),
  };
  const layout = installLayout();
  const scripted = scriptedRunner(
    new Map<string, CommandResult | Error>([
      [
        `${DECIDER_PYTHON} --version`,
        options.pythonVersion === undefined
          ? { code: 0, stdout: 'Python 3.14.1', stderr: '' }
          : (options.pythonVersion ?? new CommandNotFound(DECIDER_PYTHON)),
      ],
      ...(options.venvResult
        ? [['<venv>', options.venvResult] as const]
        : [['<venv>', { code: 0, stdout: 'ok', stderr: '' }] as const]),
      ['<pip>', options.pipResult ?? { code: 0, stdout: 'ok', stderr: '' }],
      ['brew --version', options.brewResult ?? { code: 0, stdout: 'Homebrew 4.x', stderr: '' }],
      ['brew install python@3.14', { code: 0, stdout: 'poured', stderr: '' }],
    ]),
  );
  // The interpreter answered the probe once and left PATH before the step's own probe.
  let probes = 0;
  const runner: CommandRunner =
    options.pythonLeavesAfterProbe === true
      ? ({
          run: (command: string, args: readonly string[]) => {
            if (command === DECIDER_PYTHON && args[0] === '--version') {
              probes += 1;
              if (probes === 1) return Promise.resolve({ code: 0, stdout: 'Python 3.13.1', stderr: '' });
              return Promise.reject(new CommandNotFound(DECIDER_PYTHON));
            }
            return scripted.runner.run(command, args, { timeoutMs: 1_000 });
          },
        } as unknown as CommandRunner)
      : scripted.runner;
  const commands = scripted.commands;
  const { fs, folders, files, calls } = fakeFs();
  files.set(layout.lockFile, LOCK_TEXT);
  // The adapter's cached hobson_config.json, as the model store cached it (the checkpoint rewrites its base_model).
  files.set(
    join(layout.adapterDir, 'hobson_config.json'),
    '{"arch": "hobson", "base_model": "/hf/base", "layers": 12}',
  );
  folders.add(layout.adapterDir);
  folders.add(layout.baseDir);
  const lockCalls: number[] = []; // count by push(), read by .length (the property would snapshot the number)
  const host: DeciderHost = {
    runner,
    store: {
      ensure: (): Promise<CachedModel> =>
        Promise.resolve({ dir: layout.adapterDir, weightsPath: 'w', status: 'downloaded' }),
    },
    lock: () => {
      lockCalls.push(0);
      return Promise.resolve(() => Promise.resolve());
    },
    fs,
    randomHex: () => 'cafe1234f00d',
  };
  return {
    props: { layout, host, logger, out, confirm: options.confirm ?? (() => Promise.resolve(true)) },
    host,
    logger,
    out,
    commands,
    stdout,
    stderr,
    progress,
    fs,
    folders,
    files,
    calls,
    lockCount: () => lockCalls.length,
  };
}

function installLayout(): DeciderLayout {
  const clock = 'a'.repeat(40);
  return {
    modelsDir: '/models',
    adapter: {
      id: 'strands-decider-2b-hobson-v19',
      kind: 'decider',
      repo: 'example/adapter',
      revision: clock,
      weights: 'adapter.safetensors',
      files: [
        { path: 'adapter.safetensors', size: 42, sha256: 'b'.repeat(64) },
        { path: 'hobson_config.json', size: 7, sha256: 'e'.repeat(64) },
      ],
      base: 'base',
      license: { id: 'apache-2.0', source: 'LICENSE', verified: 'read at the revision' },
    },
    base: {
      id: 'base',
      kind: 'decider-base',
      repo: 'example/base',
      revision: clock,
      weights: 'base.safetensors',
      files: [{ path: 'base.safetensors', size: 1000, sha256: 'd'.repeat(64) }],
      license: { id: 'apache-2.0', source: 'LICENSE', verified: 'read at the revision' },
    },
    adapterDir: '/models/sha256-adapter',
    baseDir: '/models/sha256-base',
    lockFile: '/models/requirements.lock',
    lockSha256: 'e'.repeat(64),
    venvDir: '/models/python-abc',
    python: '/models/python-abc/bin/python',
    checkpointDir: '/models/decider-checkpoint-abc',
    launcher: '/repo/decider/launch.py',
  };
}

/** The order paths sort in (the repo's own rule). */
const byPath = (a: string, b: string): number => byCodeUnit(a, b);

// ---------------------------------------------------------------- lockedPackages, installSummary, checkpointConfig

describe("the install's helpers (R15)", () => {
  it('lockedPackages reads each pinned line, continuing across its own backslash continuations', () => {
    expect(lockedPackages(LOCK_TEXT)).toEqual(['torch==2.1.0', 'strands-decider==1.2.3', 'x==1.0']);
  });

  it('installSummary names every part, the python probe and the memory', () => {
    const layout = installLayout();
    const text = installSummary(layout, 'present', 3);
    expect(text).toContain(`Python 3.14: Homebrew's python@3.14, present at ${DECIDER_PYTHON}`);
    expect(text).toContain(`the 3 pinned in ${layout.lockFile}, ${DECIDER_PACKAGES_SIZE}, into ${layout.venvDir}`);
    expect(text).toContain('strands-decider-2b-hobson-v19: example/adapter at ' + 'a'.repeat(40));
    expect(text).toContain('base: example/base at ' + 'a'.repeat(40));
    expect(text).toContain(`memory: the decision model holds ${DECIDER_MEMORY}`);
    const missing = installSummary(layout, 'missing', 0);
    expect(missing).toContain('to be installed with brew install python@3.14');
  });

  it('checkpointConfig swaps base_model for the cached base folder, keeping the key order, or refuses', () => {
    const cached = '{"arch": "hobson", "base_model": "/hf/mirror", "layers": 12}';
    const out = checkpointConfig(cached, '/models/sha256-base');
    const parsed = JSON.parse(out) as Record<string, unknown>;
    expect(parsed['base_model']).toBe('/models/sha256-base');
    expect(Object.keys(parsed)).toEqual(['arch', 'base_model', 'layers']);
    expect(out.endsWith('\n')).toBe(true);
    expect(() => checkpointConfig('{"arch": "x"}', '/models/sha256-base')).toThrow(DeciderFailed);
  });
});

// ---------------------------------------------------------------- the install (R15)

/**
 * The temporary folders the nodeDeciderFs tests create, removed after. Each is a mkdtemp folder, 0700 already; the one
 * folder a test sets to 0000 is inside one, and empty while it is 0000, so the removal needs no chmod of either.
 */
const dirs: string[] = [];
afterEach(async () => {
  for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
});

describe("the edge cases the install's steps meet (R15)", () => {
  it('list of an absent folder is []', async () => {
    await expect(nodeDeciderFs.list('/models/nope-at-all')).resolves.toEqual([]);
  });

  it('the python step refuses an interpreter that is not Python 3.14, naming what it reported', async () => {
    const w = world({ pythonVersion: { code: 0, stdout: 'Python 3.13.1', stderr: '' } });
    const code = await installDecider(w.props);
    expect(code).toBe(1);
    const entry = present(w.logger.entries[0], 'the install_failed entry');
    expect(entry.fields['step']).toBe('python');
    expect((entry.fields['error'] as Error).message).toContain('"Python 3.13.1"');
  });

  it('the python step refuses an interpreter that stops answering between the probe and the step', async () => {
    const w = world({ pythonVersion: { code: 0, stdout: 'Python 3.13.1', stderr: '' }, pythonLeavesAfterProbe: true });
    expect(await installDecider(w.props)).toBe(1);
    const entry = present(w.logger.entries[0], 'the install_failed entry');
    expect((entry.fields['error'] as Error).message).toContain('reports nothing (it does not run)');
  });

  it('a promotion that fails for a reason other than the race fails the install', async () => {
    const w = world();
    const layout = w.props.layout;
    const plain = w.fs.rename.bind(w.fs);
    w.fs.rename = (from: string, to: string) => {
      if (to === layout.venvDir) return Promise.reject(new Error('disk full'));
      return plain(from, to);
    };
    expect(await installDecider(w.props)).toBe(1);
    const entry = present(w.logger.entries[0], 'the install_failed entry');
    expect((entry.fields['error'] as Error).message).toContain('disk full');
  });

  it('a checkpoint whose adapter files sit in a subfolder makes that subfolder before linking (R3)', async () => {
    const w = world();
    const layout = w.props.layout;
    // Give the adapter a file in a subfolder; its link's parent must be made in the staging folder.
    const nested = { path: join('sub', 'adapter.safetensors'), size: 42, sha256: 'b'.repeat(64) };
    w.files.set(join(layout.adapterDir, 'sub', 'adapter.safetensors'), 'weights');
    w.folders.add(join(layout.adapterDir, 'sub'));
    (w.props.layout.adapter as unknown as { files: CatalogueFile[] }).files = [...w.props.layout.adapter.files, nested];
    const code = await installDecider(w.props);
    expect(w.stderr.join('')).toBe('');
    expect(code).toBe(0);
    // The staging folder is where the subfolder is made (the link lands at <staging>/sub/adapter.safetensors).
    expect(w.calls.map((c) => c.replace(/\.staging-decider-[0-9a-f]+/, '.staging-decider-X'))).toContain(
      `makeDir ${join(layout.modelsDir, '.staging-decider-X', 'sub')}`,
    );
  });
});

describe('nodeDeciderFs (R15)', () => {
  it('acts on the real filesystem: present, makeDir (must not exist yet), writeText (must not exist yet), list (ordered, [] when absent)', async () => {
    const root = await mkdtemp(join(tmpdir(), 'asha-installfs-'));
    dirs.push(root);
    const dir = join(root, 'a-part');
    expect(await nodeDeciderFs.present(dir)).toBe(false);
    expect(await nodeDeciderFs.list(dir)).toEqual([]);
    await nodeDeciderFs.makeDir(dir);
    expect(await nodeDeciderFs.present(dir)).toBe(true);
    await expect(nodeDeciderFs.makeDir(dir)).rejects.toThrow(/EEXIST/);
    const file = join(dir, 'f.txt');
    await nodeDeciderFs.writeText(file, 'one\n');
    await expect(nodeDeciderFs.writeText(file, 'two\n')).rejects.toThrow(/EEXIST/);
    expect(await nodeDeciderFs.readText(file)).toBe('one\n');
    await nodeDeciderFs.writeText(join(dir, 'z.txt'), 'z\n');
    // list sorts by code unit.
    expect(await nodeDeciderFs.list(dir)).toEqual(['f.txt', 'z.txt']);
    // rename moves, link points, remove is gone-is-fine.
    await nodeDeciderFs.rename(file, join(dir, 'g.txt'));
    expect(await nodeDeciderFs.present(file)).toBe(false);
    await nodeDeciderFs.link(join(dir, 'g.txt'), join(dir, 'l.txt'));
    expect(await nodeDeciderFs.present(join(dir, 'l.txt'))).toBe(true);
    await nodeDeciderFs.remove(dir);
    await nodeDeciderFs.remove(dir);
    expect(await nodeDeciderFs.present(dir)).toBe(false);
  });

  it('present names an unreadable path as the error it is, and list counts bytes of files and folders', async () => {
    const root = await mkdtemp(join(tmpdir(), 'asha-installfs2-'));
    dirs.push(root);
    const dir = join(root, 'locked');
    await nodeDeciderFs.makeDir(dir);
    await chmod(dir, 0o000);
    await expect(nodeDeciderFs.present(join(dir, 'python'))).rejects.toThrow(/EACCES|permission denied/);
    await chmod(dir, 0o700);
    await nodeDeciderFs.writeText(join(dir, 'two.txt'), '12345');
    expect(await nodeDeciderFs.bytes(join(dir, 'two.txt'))).toBe(5);
    // The folder's own entry counts too (macOS's 64-byte directory record plus the file's bytes).
    expect(await nodeDeciderFs.bytes(dir)).toBeGreaterThan(5);
    // A missing path's size is an error: the removal would otherwise print a silent 0.
    await expect(nodeDeciderFs.bytes(join(dir, 'nope'))).rejects.toThrow(/ENOENT/);
  });
});

describe('the install (R15)', () => {
  it('prints the summary, asks, then installs python, weights, packages and a checkpoint, each staged and renamed', async () => {
    let asked = 0;
    const w = world({
      pythonVersion: null,
      confirm: () => {
        asked += 1;
        return Promise.resolve(true);
      },
    });
    const code = await installDecider(w.props);
    expect(w.stderr.join('')).toBe('');
    expect(code).toBe(0);
    expect(asked).toBe(1);
    expect(w.progress.join('')).toContain('› python: installed');
    expect(w.progress.join('')).toContain('› weights strands-decider-2b-hobson-v19: downloaded');
    expect(w.progress.join('')).toContain('› packages: installed');
    expect(w.progress.join('')).toContain('› checkpoint: written');
    expect(w.stdout.at(-1)).toBe('installed the decision model\n');
    // The model cache's lock is taken around each promotion that ran (venv and checkpoint here).
    expect(w.lockCount()).toBe(2);
    // Only ensureHostTool's own progress (brew installing python3.14) is logged, by the host-tools module.
    expect(w.logger.events('error')).toEqual([]);
    expect(w.logger.events('warn')).toEqual([]);
  });

  it('refused: answers 1 after the summary and nothing else', async () => {
    const w = world({ confirm: () => Promise.resolve(false) });
    expect(await installDecider(w.props)).toBe(1);
    expect(w.stdout.at(-1)).toContain('asha --install-decider installs');
    expect(w.progress).toEqual([]);
    // Only the probe ran: nothing installs before the answer.
    expect(w.commands).toEqual([[DECIDER_PYTHON, ['--version']]]);
  });

  it('python present and every part cached: already installed', async () => {
    const w = world();
    // The command script answers --version; make weights count as cached, venv and checkpoint present.
    w.folders.add(w.props.layout.venvDir);
    w.folders.add(w.props.layout.checkpointDir);
    w.props.host.store.ensure = (): Promise<CachedModel> =>
      Promise.resolve({ dir: w.props.layout.adapterDir, weightsPath: 'w', status: 'cached' });
    const code = await installDecider(w.props);
    expect(code).toBe(0);
    expect(w.stdout.at(-1)).toBe('the decision model is already installed\n');
    expect(w.progress.join('')).toContain('› packages: present');
    expect(w.progress.join('')).toContain('› checkpoint: present');
  });

  it('a step failure fails the install naming the step, leaves earlier promoted parts, exit 1', async () => {
    const w = world({
      pipResult: { code: 1, stdout: 'lines and lines 1\n2\n', stderr: 'pip: bad\n' },
    });
    // Let the venv/pip runs be scripted by matching the exact arg vector the code names.
    const code = await installDecider(w.props);
    expect(code).toBe(1);
    expect(w.logger.events('error')).toEqual(['decider.install_failed']);
    const entry = present(w.logger.entries[0], 'the install_failed entry');
    expect(entry.fields['step']).toBe('packages');
    expect((entry.fields['error'] as Error).message).toContain('exited 1');
    expect(w.stderr.join('')).toContain('✗ ');
    expect(w.stderr.join('')).toContain('exited 1');
    // The venv's staging folder was removed with the failure; the model store's own folders are the store's business.
    expect([...w.folders].every((f) => !f.includes('.staging-decider-'))).toBe(true);
    expect(w.lockCount()).toBe(0);
  });

  it("a promotion race keeps the other install's promoted folder and discards ours", async () => {
    const w = world();
    // Another install promotes the venv after ours staged it but before ours takes the lock (its rename is
    // refused as the target now exists).
    const layout = w.props.layout;
    const plain = w.fs.rename.bind(w.fs);
    w.fs.rename = (from: string, to: string) => {
      if (to === layout.venvDir && !w.folders.has(to)) {
        // The other install wins the race: its folder appears at the target before ours renames.
        w.folders.add(to);
        return Promise.reject(new Error('the other install promoted it first'));
      }
      return plain(from, to);
    };
    const code = await installDecider(w.props);
    expect(w.stderr.join('')).toBe('');
    expect(code).toBe(0);
    // The other install's folder at the target stays.
    expect(w.folders.has(layout.venvDir)).toBe(true);
    expect(w.logger.events('error')).toEqual([]);
  });

  it("removableFolders names the four patterns and the two entries' folders, with bytes", async () => {
    const w = world();
    const layout = w.props.layout;
    w.folders.add(layout.venvDir);
    w.folders.add('/models/python-999999999999');
    w.folders.add('/models/decider-checkpoint-abc123def456');
    w.folders.add('/models/.staging-decider-abc123def456');
    w.folders.add('/models/.removing-decider-abc123def456');
    w.folders.add('/models/sha256-adapter');
    w.folders.add('/models/sha256-base');
    w.folders.add('/models/not-a-part');
    w.files.set('/models/decider-checkpoint-abc123def456/hobson_config.json', '123456');
    const folders = await removableFolders(layout, w.fs);
    // In the cache's own order, which follows the names (byCodeUnit).
    expect(folders.map((f) => f.path).toSorted(byPath)).toEqual([
      '/models/.removing-decider-abc123def456',
      '/models/.staging-decider-abc123def456',
      '/models/decider-checkpoint-abc123def456',
      '/models/python-999999999999',
      '/models/sha256-adapter',
      '/models/sha256-base',
    ]);
    expect(folders.map((f) => f.path)).toEqual([
      '/models/sha256-adapter',
      '/models/sha256-base',
      '/models/python-999999999999',
      '/models/decider-checkpoint-abc123def456',
      '/models/.staging-decider-abc123def456',
      '/models/.removing-decider-abc123def456',
    ]);
    expect(folders.find((f) => f.path === '/models/decider-checkpoint-abc123def456')?.bytes).toBe(6);
  });

  it('the removal renames each folder to its doomed then deletes it, and answers what it freed', async () => {
    const w = world();
    const layout = w.props.layout;
    for (const path of [layout.adapterDir, '/models/python-abc123def456', '/models/decider-checkpoint-abc123def456'])
      w.folders.add(path);
    const props: RemoveProps = {
      layout,
      host: w.host,
      logger: w.logger,
      out: w.out,
      folders: await removableFolders(layout, w.fs),
    };
    // Nothing is left: every listed folder was renamed to its doomed name and deleted.
    expect(await removeFolders(props)).toBe(0);
    expect([...w.folders]).toEqual([]);
    expect(w.stdout.join('')).toContain(`removed ${layout.adapterDir}`);
    expect(w.stdout.join('')).toContain('freed 58 bytes\n');
    expect(w.stdout.join('')).toContain(PYTHON_LEFT_LINE);
    expect(w.logger.events('info')).toEqual(['decider.removed']);
    // The removal holds the model cache's lock the whole way.
    expect(w.lockCount()).toBe(1);
  });

  it('a removal failure fails naming what is left, under the lock, exit 1', async () => {
    const w = world();
    // The renames work; the delete of a doomed folder refuses from the second one on (the first succeeds).
    const layout = w.props.layout;
    let doomedDeletes = 0;
    const failing: DeciderHost = {
      ...w.host,
      fs: {
        ...w.fs,
        remove: (path: string) => {
          if (path.startsWith('/models/.removing-decider-cafe')) {
            doomedDeletes += 1;
            if (doomedDeletes === 2) return Promise.reject(new Error('rm refused'));
          }
          return w.fs.remove(path);
        },
      },
    };
    const props: RemoveProps = {
      layout,
      host: failing,
      logger: w.logger,
      out: w.out,
      folders: [
        { path: layout.adapterDir, bytes: 10 },
        { path: layout.venvDir, bytes: 20 },
      ],
    };
    w.folders.add(layout.adapterDir);
    w.folders.add(layout.venvDir);
    expect(await removeFolders(props)).toBe(1);
    expect(w.logger.events('error')).toEqual(['decider.remove_failed']);
    const entry = present(w.logger.entries[0], 'the remove_failed entry');
    expect(entry.fields['folders']).toBe(1);
    expect(entry.fields['bytes']).toBe(10);
    expect(w.stderr.join('')).toContain('✗ rm refused');
    expect(w.stderr.join('')).toContain(`left: /models/.removing-decider-cafe1234f00d`);
  });
});
