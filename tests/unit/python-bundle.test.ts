// The host environment's App-Sandbox bundle (docs/plans/archive/nonneural-3d-modeler.md R7, B7; A7): the entitlements rendered from a
// lock and paths equal a committed fixture byte for byte, every path absolute, real and ending in "/", a relative or
// missing one refused; the Info.plist's fields; the exact sign and verify commands and their bounds; a verification
// that fails, or entitlements that differ, failing the start's prerequisite.

import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import {
  SIGN_TIMEOUT_MS,
  VERIFY_TIMEOUT_MS,
  bundleIdFor,
  bundleKeyFor,
  homebrewPrefixOf,
  hostBundleOf,
  kegOfVenv,
  realDir,
  renderEntitlements,
  renderInfoPlist,
  sandboxSocketPath,
  verifyBundle,
  writeAndSignBundle,
} from '../../src/daemon/python/bundle.js';
import type { CommandResult, RunOptions } from '../../src/daemon/process/index.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { FakeRunner, ok } from '../helpers/fakes.js';

const PATHS = {
  readOnly: [
    '/models/python-0123456789abcdef/',
    '/opt/homebrew/opt/python@3.14/',
    '/asha-home/modules/pack_test/python/mesh/',
  ],
  readWrite: ['/asha-home/python-work/mesh/'],
};

/** The options every command of a verification runs with: its bound alone. */
const VERIFY_OPTIONS = { timeoutMs: VERIFY_TIMEOUT_MS };

/**
 * A FakeRunner whose plutil reads the file it is given, as the real one does: its answer is a JSON rendering of that
 * file's content, so two sides compare equal only when their files hold the same text, whatever the calls' order. Each
 * file converted is recorded with its content, read at the call, before the verification removes it. Given `failure`,
 * every plutil call answers it instead.
 */
class PlutilRunner extends FakeRunner {
  readonly converted: { readonly file: string; readonly content: string }[] = [];

  constructor(private readonly failure?: CommandResult) {
    super();
  }

  override async run(command: string, args: readonly string[], options: RunOptions): Promise<CommandResult> {
    if (command !== '/usr/bin/plutil') return super.run(command, args, options);
    this.calls.push({ command, args, options });
    const file = present(args.at(-1), "plutil's file");
    const content = await readFile(file, 'utf8');
    this.converted.push({ file, content });
    return this.failure ?? ok(JSON.stringify({ content }));
  }
}

describe('the host bundle (R7, B7; A7)', () => {
  const dirs: string[] = [];
  afterEach(async () => {
    for (const dir of dirs.splice(0)) await rm(dir, { recursive: true, force: true });
  });

  it("the bundle id is ai.simplyautonomous.asha.python.<the home's key>, short enough for its socket's path (R10)", () => {
    expect(bundleIdFor('6f86e1882dc8')).toBe('ai.simplyautonomous.asha.python.6f86e1882dc8');
    expect(() => bundleIdFor('XYZ')).toThrow('the bundle key "XYZ" is not 12 hex');
    // macOS allows an AF_UNIX path 104 bytes: the socket in the id's container, under a 20-character user's home,
    // stays within it (an id holding the lock's hex too reached 106 for a five-letter user's home and failed to bind).
    expect(sandboxSocketPath(bundleIdFor('6f86e1882dc8'), '/Users/twelve-chars-x').length).toBeLessThanOrEqual(104);
  });

  it("the home's key is 12 hex of the sha256 of the real home, the pack and the environment, each NUL-terminated (R10)", () => {
    expect(bundleKeyFor('/homes/a', 'pack_t', 'o1')).toBe('6f86e1882dc8');
    // Another home, another environment, another pack: each its own key, so its own bundle and container.
    expect(bundleKeyFor('/homes/b', 'pack_t', 'o1')).toBe('b519143fc50f');
    expect(bundleKeyFor('/homes/a', 'pack_t', 'o2')).toBe('30637d04920f');
    expect(bundleKeyFor('/homes/a', 'pack_u', 'o1')).toBe('2030986c8a79');
  });

  it("a home's bundle is <venv>/Python-<key>.app, its key from the home's real path, so a symlinked spelling is the same bundle (R10)", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'asha-bundle-home-')));
    dirs.push(root);
    const home = join(root, 'home');
    await mkdir(home);
    await symlink(home, join(root, 'alias'));
    const key = bundleKeyFor(home, 'pack_t', 'o1');
    const venv = '/models/python-0123456789ab';
    const expected = {
      bundle: join(venv, `Python-${key}.app`),
      bundleId: `ai.simplyautonomous.asha.python.${key}`,
    };
    expect(await hostBundleOf(venv, home, 'pack_t', 'o1')).toEqual(expected);
    expect(await hostBundleOf(venv, join(root, 'alias'), 'pack_t', 'o1')).toEqual(expected);
  });

  it('the entitlements rendered from a lock and paths equal the committed fixture byte for byte', async () => {
    const rendered = await renderEntitlements(PATHS, () => Promise.resolve(true));
    expect(rendered).toBe(await readFile(join(import.meta.dirname, 'fixtures/python-entitlements.plist'), 'utf8'));
  });

  it('a relative, missing or non-folder-ending path is refused, naming it', async () => {
    await expect(renderEntitlements({ ...PATHS, readOnly: ['models/python-0123456789abcdef/'] })).rejects.toThrow(
      'an entitlement path must be absolute: a read-only path "models/python-0123456789abcdef/"',
    );
    await expect(
      renderEntitlements({ ...PATHS, readOnly: ['/models/python-fedcba987654fedc/'] }, () => Promise.resolve(false)),
    ).rejects.toThrow('an entitlement path does not exist: a read-only path "/models/python-fedcba987654fedc/"');
    await expect(
      renderEntitlements({ ...PATHS, readWrite: ['/asha-home/python-work/mesh'] }, () => Promise.resolve(true)),
    ).rejects.toThrow('an entitlement path must end in "/": a read-write path "/asha-home/python-work/mesh"');
  });

  it('the entitlements are deduplicated and in code-unit order', async () => {
    const rendered = await renderEntitlements({ readOnly: ['/b/', '/a/', '/b/'], readWrite: [] }, () =>
      Promise.resolve(true),
    );
    expect(rendered).toBe(
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<plist version="1.0">',
        '<dict>',
        '\t<key>com.apple.security.app-sandbox</key>',
        '\t<true/>',
        '\t<key>com.apple.security.temporary-exception.files.absolute-path.read-only</key>',
        '\t<array>',
        '\t\t<string>/a/</string>',
        '\t\t<string>/b/</string>',
        '\t</array>',
        '\t<key>com.apple.security.temporary-exception.files.absolute-path.read-write</key>',
        '\t<array/>',
        '</dict>',
        '</plist>',
        '',
      ].join('\n'),
    );
  });

  // docs/plans/archive/model-builds.md R26, the owner's answer (d) to `model-builds-engine-sandbox-path`: an engine tool's path,
  // computed at the install before the engine is built, is admitted whether it exists or not — the probe
  // evals/probes/model-builds-2026-11-26/sandbox-path/ showed the sandbox honours such an exception once the file is made.
  it('engine tools: the tool paths are admitted read-only whether they exist or not, never asked of present, sorted among the read-only paths', async () => {
    const asked: string[] = [];
    const rendered = await renderEntitlements(
      {
        readOnly: ['/opt/homebrew/'],
        readWrite: ['/asha-home/python-work/pack_t/h/'],
        engineTools: [
          '/asha-home/engines/pack_t.tools-1.0.0-b1b770d90d94/convert/',
          '/asha-home/engines/llama-cpp-1.0.0-b1b770d90d94/bin/llama-quantize',
          '/asha-home/engines/pack_t.tools-1.0.0-b1b770d90d94/convert/',
        ],
      },
      (path) => {
        asked.push(path);
        return Promise.resolve(true);
      },
    );
    expect(asked.toSorted(byCodeUnit)).toEqual(['/asha-home/python-work/pack_t/h/', '/opt/homebrew/']);
    expect(rendered).toBe(
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<plist version="1.0">',
        '<dict>',
        '\t<key>com.apple.security.app-sandbox</key>',
        '\t<true/>',
        '\t<key>com.apple.security.temporary-exception.files.absolute-path.read-only</key>',
        '\t<array>',
        '\t\t<string>/asha-home/engines/llama-cpp-1.0.0-b1b770d90d94/bin/llama-quantize</string>',
        '\t\t<string>/asha-home/engines/pack_t.tools-1.0.0-b1b770d90d94/convert/</string>',
        '\t\t<string>/opt/homebrew/</string>',
        '\t</array>',
        '\t<key>com.apple.security.temporary-exception.files.absolute-path.read-write</key>',
        '\t<array>',
        '\t\t<string>/asha-home/python-work/pack_t/h/</string>',
        '\t</array>',
        '</dict>',
        '</plist>',
        '',
      ].join('\n'),
    );
  });

  it("engine tools: a path that is not an engine's bin/llama-quantize or convert/ is refused, naming it", async () => {
    const outcomes = await Promise.all(
      [
        'engines/x-b1b770d90d94/bin/llama-quantize',
        '/asha-home/engines/x-b1b770d90d94/bin/llama-server',
        '/asha-home/engines/x-b1b770d90d94/convert',
        '/asha-home/engines/x-b1b770d90d94/',
        '/asha-home/engines/x/y/bin/llama-quantize',
        '/asha-home/engines/../bin/llama-quantize',
        '/asha-home/bin/llama-quantize',
      ].map((path) =>
        renderEntitlements({ readOnly: [], readWrite: [], engineTools: [path] }, () => Promise.resolve(true)).then(
          () => 'rendered',
          (error: unknown) => (error as Error).message,
        ),
      ),
    );
    expect(outcomes).toEqual([
      'an engine tool path must be absolute: "engines/x-b1b770d90d94/bin/llama-quantize"',
      ...[
        '/asha-home/engines/x-b1b770d90d94/bin/llama-server',
        '/asha-home/engines/x-b1b770d90d94/convert',
        '/asha-home/engines/x-b1b770d90d94/',
        '/asha-home/engines/x/y/bin/llama-quantize',
        '/asha-home/engines/../bin/llama-quantize',
        '/asha-home/bin/llama-quantize',
      ].map(
        (path) =>
          `an engine tool path must be <home>/engines/<engine folder>/bin/llama-quantize or <home>/engines/<engine folder>/convert/ (model-builds R26): ${JSON.stringify(path)}`,
      ),
    ]);
  });

  it("the Info.plist's fields are the bundle id, Python, APPL and the lock's 12 hex", () => {
    expect(renderInfoPlist('ai.simplyautonomous.asha.python.0123456789ab', '0123456789ab')).toBe(
      [
        '<?xml version="1.0" encoding="UTF-8"?>',
        '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
        '<plist version="1.0">',
        '<dict>',
        '\t<key>CFBundleIdentifier</key>',
        '\t<string>ai.simplyautonomous.asha.python.0123456789ab</string>',
        '\t<key>CFBundleExecutable</key>',
        '\t<string>Python</string>',
        '\t<key>CFBundlePackageType</key>',
        '\t<string>APPL</string>',
        '\t<key>CFBundleName</key>',
        '\t<string>Python</string>',
        '\t<key>CFBundleVersion</key>',
        '\t<string>0123456789ab</string>',
        '</dict>',
        '</plist>',
        '',
      ].join('\n'),
    );
  });

  it('the sign copies the framework interpreter, writes Info.plist and the entitlements file, and runs codesign within 30,000 ms', async () => {
    const venv = join(await mkdtemp(join(tmpdir(), 'asha-bundle-')), 'venv');
    dirs.push(venv);
    await mkdir(venv, { recursive: true });
    const framework = join(venv, 'framework-python');
    await writeFile(framework, 'python');
    const runner = new FakeRunner().on('/usr/bin/codesign -s - -f --entitlements', ok(''));
    const bundle = join(venv, 'Python-6f86e1882dc8.app');
    await writeAndSignBundle(runner, {
      bundle,
      frameworkPython: framework,
      bundleId: 'ai.simplyautonomous.asha.python.0123456789ab',
      version: '0123456789ab',
      entitlements: 'ENTITLEMENTS',
    });
    expect(await readFile(join(bundle, 'Python'), 'utf8')).toBe('python');
    expect(await readFile(join(bundle, 'Info.plist'), 'utf8')).toBe(
      renderInfoPlist('ai.simplyautonomous.asha.python.0123456789ab', '0123456789ab'),
    );
    expect(await readFile(`${bundle}.entitlements`, 'utf8')).toBe('ENTITLEMENTS');
    expect(runner.calls).toEqual([
      {
        command: '/usr/bin/codesign',
        args: ['-s', '-', '-f', '--entitlements', `${bundle}.entitlements`, bundle],
        options: { timeoutMs: SIGN_TIMEOUT_MS },
      },
    ]);
  });

  it("the sign hands the stop's signal to codesign, so a daemon's stop kills it (host-pack-auto-install R8)", async () => {
    const venv = join(await mkdtemp(join(tmpdir(), 'asha-bundle-')), 'venv');
    dirs.push(venv);
    await mkdir(venv, { recursive: true });
    await writeFile(join(venv, 'python'), 'python');
    const runner = new FakeRunner().on('/usr/bin/codesign -s - -f --entitlements', ok(''));
    const bundle = join(venv, 'Python-6f86e1882dc8.app');
    const stop = new AbortController();
    await writeAndSignBundle(runner, {
      bundle,
      frameworkPython: join(venv, 'python'),
      bundleId: 'ai.simplyautonomous.asha.python.0123456789ab',
      version: '0123456789ab',
      entitlements: 'E',
      signal: stop.signal,
    });
    expect(runner.calls).toEqual([
      {
        command: '/usr/bin/codesign',
        args: ['-s', '-', '-f', '--entitlements', `${bundle}.entitlements`, bundle],
        options: { timeoutMs: SIGN_TIMEOUT_MS, signal: stop.signal },
      },
    ]);
    expect(runner.calls[0]?.options.signal).toBe(stop.signal);
  });

  it('a failing sign fails, naming the bundle', async () => {
    const venv = join(await mkdtemp(join(tmpdir(), 'asha-bundle-')), 'venv');
    dirs.push(venv);
    await mkdir(venv, { recursive: true });
    await writeFile(join(venv, 'python'), 'python');
    const runner = new FakeRunner().on('/usr/bin/codesign -s - -f --entitlements', {
      code: 1,
      stdout: '',
      stderr: 'signature invalid',
    });
    await expect(
      writeAndSignBundle(runner, {
        bundle: join(venv, 'Python-6f86e1882dc8.app'),
        frameworkPython: join(venv, 'python'),
        bundleId: 'ai.simplyautonomous.asha.python.0123456789ab',
        version: '0123456789ab',
        entitlements: 'E',
      }),
    ).rejects.toThrow(`codesign ${join(venv, 'Python-6f86e1882dc8.app')} exited 1:\nsignature invalid`);
  });

  it('the verification runs codesign --verify --strict, -d --entitlements :-, and compares both sides normalized by plutil, each within 10,000 ms', async () => {
    const bundle = '/models/python-0123456789ab/Python-6f86e1882dc8.app';
    // codesign prints the rendered entitlements back: each side, normalized, reads the same.
    const runner = new PlutilRunner()
      .on('/usr/bin/codesign --verify --strict', ok(''))
      .on('/usr/bin/codesign -d --entitlements :-', ok('RENDERED'));
    await verifyBundle(runner, bundle, 'RENDERED');
    const [printed, rendered] = runner.converted.map((c) => c.file);
    expect(runner.converted.map((c) => [basename(c.file), c.content])).toEqual([
      ['printed.plist', 'RENDERED'],
      ['rendered.plist', 'RENDERED'],
    ]);
    expect(runner.calls).toEqual([
      { command: '/usr/bin/codesign', args: ['--verify', '--strict', bundle], options: VERIFY_OPTIONS },
      { command: '/usr/bin/codesign', args: ['-d', '--entitlements', ':-', bundle], options: VERIFY_OPTIONS },
      { command: '/usr/bin/plutil', args: ['-convert', 'json', '-o', '-', printed], options: VERIFY_OPTIONS },
      { command: '/usr/bin/plutil', args: ['-convert', 'json', '-o', '-', rendered], options: VERIFY_OPTIONS },
    ]);
  });

  it('a verification that fails throws naming the bundle, running nothing after it', async () => {
    const bundle = '/models/python-0123456789ab/Python-6f86e1882dc8.app';
    const failed = new PlutilRunner().on('/usr/bin/codesign --verify --strict', {
      code: 1,
      stdout: '',
      stderr: 'invalid',
    });
    await expect(verifyBundle(failed, bundle, 'E')).rejects.toEqual(
      new Error(`the bundle ${bundle} does not verify: codesign exited 1`),
    );
    expect(failed.calls).toEqual([
      { command: '/usr/bin/codesign', args: ['--verify', '--strict', bundle], options: VERIFY_OPTIONS },
    ]);
  });

  it('entitlements that do not print throw naming the bundle, converting nothing', async () => {
    const bundle = '/models/python-0123456789ab/Python-6f86e1882dc8.app';
    const unprinted = new PlutilRunner()
      .on('/usr/bin/codesign --verify --strict', ok(''))
      .on('/usr/bin/codesign -d --entitlements :-', { code: 2, stdout: '', stderr: 'no entitlements' });
    await expect(verifyBundle(unprinted, bundle, 'E')).rejects.toEqual(
      new Error(`the bundle ${bundle}'s entitlements do not read: codesign exited 2`),
    );
    expect(unprinted.calls).toEqual([
      { command: '/usr/bin/codesign', args: ['--verify', '--strict', bundle], options: VERIFY_OPTIONS },
      { command: '/usr/bin/codesign', args: ['-d', '--entitlements', ':-', bundle], options: VERIFY_OPTIONS },
    ]);
  });

  it('entitlements that differ from the rendered ones once normalized throw naming the bundle', async () => {
    const bundle = '/models/python-0123456789ab/Python-6f86e1882dc8.app';
    // codesign prints what was signed, which is not what is rendered now.
    const differing = new PlutilRunner()
      .on('/usr/bin/codesign --verify --strict', ok(''))
      .on('/usr/bin/codesign -d --entitlements :-', ok('SIGNED'));
    await expect(verifyBundle(differing, bundle, 'RENDERED')).rejects.toEqual(
      new Error(`the bundle ${bundle}'s entitlements are not the rendered ones: it must be re-signed at install`),
    );
    expect(differing.converted.map((c) => [basename(c.file), c.content])).toEqual([
      ['printed.plist', 'SIGNED'],
      ['rendered.plist', 'RENDERED'],
    ]);
    const [printed, rendered] = differing.converted.map((c) => c.file);
    expect(differing.calls).toEqual([
      { command: '/usr/bin/codesign', args: ['--verify', '--strict', bundle], options: VERIFY_OPTIONS },
      { command: '/usr/bin/codesign', args: ['-d', '--entitlements', ':-', bundle], options: VERIFY_OPTIONS },
      { command: '/usr/bin/plutil', args: ['-convert', 'json', '-o', '-', printed], options: VERIFY_OPTIONS },
      { command: '/usr/bin/plutil', args: ['-convert', 'json', '-o', '-', rendered], options: VERIFY_OPTIONS },
    ]);
  });

  it("entitlements that do not read as a plist throw naming the bundle and plutil's error, converting no more", async () => {
    const bundle = '/models/python-0123456789ab/Python-6f86e1882dc8.app';
    const unparseable = new PlutilRunner({ code: 1, stdout: '', stderr: 'bad' })
      .on('/usr/bin/codesign --verify --strict', ok(''))
      .on('/usr/bin/codesign -d --entitlements :-', ok('PRINTED'));
    await expect(verifyBundle(unparseable, bundle, 'E')).rejects.toEqual(
      new Error(`the bundle ${bundle}'s entitlements do not read as a plist: bad`),
    );
    expect(unparseable.converted.map((c) => [basename(c.file), c.content])).toEqual([['printed.plist', 'PRINTED']]);
    expect(unparseable.calls).toEqual([
      { command: '/usr/bin/codesign', args: ['--verify', '--strict', bundle], options: VERIFY_OPTIONS },
      { command: '/usr/bin/codesign', args: ['-d', '--entitlements', ':-', bundle], options: VERIFY_OPTIONS },
      {
        command: '/usr/bin/plutil',
        args: ['-convert', 'json', '-o', '-', unparseable.converted[0]?.file],
        options: VERIFY_OPTIONS,
      },
    ]);
  });

  it("the socket lives in the bundle id's sandbox container", () => {
    expect(sandboxSocketPath('ai.simplyautonomous.asha.python.0123456789ab', '/Users/u')).toBe(
      '/Users/u/Library/Containers/ai.simplyautonomous.asha.python.0123456789ab/Data/python.sock',
    );
  });
  it("a venv's keg is the real parent of its pyvenv.cfg's home; a config naming no home is refused, naming it", async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'asha-keg-')));
    dirs.push(root);
    const keg = join(root, 'Cellar', 'python@3.14', '3.14.0');
    await mkdir(join(keg, 'bin'), { recursive: true });
    // The venv names the keg through a link, as Homebrew's opt spelling does: the keg is its real path.
    await symlink(keg, join(root, 'opt-python'));
    const venv = join(root, 'venv');
    await mkdir(venv);
    await writeFile(
      join(venv, 'pyvenv.cfg'),
      `home = ${join(root, 'opt-python', 'bin')}\ninclude-system-site-packages = false\n`,
    );
    expect(await kegOfVenv(venv)).toBe(keg);
    await writeFile(join(venv, 'pyvenv.cfg'), 'include-system-site-packages = false\n');
    await expect(kegOfVenv(venv)).rejects.toEqual(
      new Error(`${join(venv, 'pyvenv.cfg')} names no home: the keg cannot be found`),
    );
    await writeFile(join(venv, 'pyvenv.cfg'), 'home =  \n');
    await expect(kegOfVenv(venv)).rejects.toEqual(
      new Error(`${join(venv, 'pyvenv.cfg')} names no home: the keg cannot be found`),
    );
  });

  it("a keg's Homebrew prefix is what precedes /Cellar/; a path with no Cellar is refused, naming it", () => {
    expect(homebrewPrefixOf('/opt/homebrew/Cellar/python@3.14/3.14.0')).toBe('/opt/homebrew');
    expect(() => homebrewPrefixOf('/opt/homebrew/opt/python@3.14')).toThrow(
      new Error('/opt/homebrew/opt/python@3.14 is not a Homebrew Cellar keg, so no prefix can be derived'),
    );
    expect(() => homebrewPrefixOf('/Cellar/python@3.14/3.14.0')).toThrow(
      new Error('/Cellar/python@3.14/3.14.0 is not a Homebrew Cellar keg, so no prefix can be derived'),
    );
  });

  it('a real dir is the real path through any link, ending in exactly one "/"', async () => {
    const root = await realpath(await mkdtemp(join(tmpdir(), 'asha-real-')));
    dirs.push(root);
    await mkdir(join(root, 'target'));
    await symlink(join(root, 'target'), join(root, 'link'));
    expect(await realDir(join(root, 'link'))).toBe(`${join(root, 'target')}/`);
    expect(await realDir(`${join(root, 'link')}/`)).toBe(`${join(root, 'target')}/`);
    expect(await realDir('/')).toBe('/');
  });
});
