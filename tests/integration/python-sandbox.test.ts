// The host environment's App Sandbox, for real (docs/plans/archive/nonneural-3d-modeler.md R7, B6–B7; A7's integration half, macOS
// only): a throwaway venv's bundle built and signed by the real code — the entitlements rendered, `codesign` ad hoc —
// verifying, and its interpreter, sandboxed, refusing everything outside the entitlements while the work folder stays
// writable; and a host server in the pack's serve.py shape (the mesh environment's serve.py, kept at
// tests/integration/fixtures/mesh-serve.py after TripoSplat was dropped — the `host` executor and its bundle outlive
// it), copied into the bundle's read set, answering `/health` `{"ok": true, "sandboxed": true}` with the key and `401`
// without it, over the socket the sandbox alone allows a bind on. Each run's bundle id is its own (a run-unique lock),
// its container's Data removed after. Skipped nowhere on macOS; the whole suite runs on macOS.

import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { chmod, copyFile, mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type Server } from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { request as httpRequest } from 'node:http';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import {
  hostBundleOf,
  kegOfVenv,
  realDir,
  renderEntitlements,
  sandboxSocketPath,
  verifyBundle,
  writeAndSignBundle,
} from '../../src/daemon/python/bundle.js';
import { launchArgsOf } from '../../src/daemon/python/server.js';
import { HOST_PYTHONS, createVenvWithLock } from '../../src/daemon/python/venv.js';
import { ExecCommandRunner } from '../../src/daemon/process/index.js';

const runner = new ExecCommandRunner();
let root = '';
let venv = '';
let packDir = '';
let work = '';
let bundleId = '';
/** This run's bundle in its venv (host-pack-auto-install R10), `hostBundleOf`'s for the run's root as its home. */
let bundle = '';
/** A loopback listener this suite opens itself: the sandboxed connect to it must be refused, whatever the network. */
let listener: Server | undefined;
let listenerPort = 0;

/** One child's exit, its stdout and stderr, bounded. */
function run(
  command: string,
  args: readonly string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs: number },
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  return new Promise((resolve, reject) => {
    const child = spawn(command, [...args], { cwd: options.cwd, env: options.env, stdio: ['ignore', 'pipe', 'pipe'] });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`${command} passed its bound of ${String(options.timeoutMs)} ms`));
    }, options.timeoutMs);
    child.stdout.on('data', (chunk: Buffer) => {
      out.push(chunk);
    });
    child.stderr.on('data', (chunk: Buffer) => {
      err.push(chunk);
    });
    child.on('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        code,
        stdout: Buffer.concat(out).toString('utf8'),
        stderr: Buffer.concat(err).toString('utf8'),
      });
    });
  });
}

/** One HTTP request over the server's socket, bounded. */
function overSocket(
  socketPath: string,
  key: string | undefined,
): Promise<{ status: number | undefined; body: string }> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      { socketPath, path: '/health', headers: key === undefined ? {} : { 'X-Asha-Key': key } },
      (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (chunk: Buffer) => {
          chunks.push(chunk);
        });
        res.on('end', () => {
          resolve({ status: res.statusCode, body: Buffer.concat(chunks).toString('utf8') });
        });
      },
    );
    // The bound holds until the response has ended or the request failed — never only until the request is written.
    const timer = setTimeout(() => req.destroy(new Error('the health check passed its bound')), 10_000);
    req.on('close', () => {
      clearTimeout(timer);
    });
    req.on('error', reject);
    req.end();
  });
}

beforeAll(async () => {
  root = await mkdtemp(join(tmpdir(), 'asha-python-sandbox-'));
  venv = join(root, 'venv');
  packDir = join(root, 'pack');
  work = join(root, 'work');
  await mkdir(packDir, { recursive: true, mode: 0o700 });
  await mkdir(work, { recursive: true, mode: 0o700 });
  // The throwaway venv, by the real code: the interpreter named by path, a lock of no package installed by hash. Its one
  // comment line is this run's own, so the bundle id — and the container and socket under the real home — is too: two
  // runs at once (a worktree and the checkout) never share or delete each other's socket.
  const lockText = `# asha python-sandbox integration run ${randomBytes(8).toString('hex')}\n`;
  const lockFile = join(root, 'requirements.lock');
  await writeFile(lockFile, lockText, { flag: 'wx' });
  const staging = join(root, 'staging-venv');
  await createVenvWithLock(runner, HOST_PYTHONS['3.14'], staging, lockFile);
  venv = staging;
  // The bundle, built and signed ad hoc by the real code, then verified the way the daemon does before every start.
  const lockSha256 = createHash('sha256').update(lockText).digest('hex');
  ({ bundle, bundleId } = await hostBundleOf(venv, root, 'modeler_3d', 'mesh'));
  const entitlements = await renderEntitlements({
    readOnly: [await realDir(venv), await realDir(await kegOfVenv(venv)), await realDir(packDir)],
    readWrite: [await realDir(work)],
  });
  await writeAndSignBundle(runner, {
    bundle,
    frameworkPython: join(
      await kegOfVenv(venv),
      'Frameworks',
      'Python.framework',
      'Versions',
      '3.14',
      'bin',
      'python3.14',
    ),
    bundleId,
    version: lockSha256.slice(0, 12),
    entitlements,
  });
  await verifyBundle(runner, bundle, entitlements);
  const open = createServer((socket) => socket.destroy());
  listener = open;
  await new Promise<void>((resolve, reject) => {
    open.once('error', reject);
    open.listen(0, '127.0.0.1', () => {
      resolve();
    });
  });
  const address = open.address();
  if (address === null || typeof address === 'string') throw new Error('the loopback listener has no port');
  listenerPort = address.port;
}, 180_000);

afterAll(async () => {
  const open = listener;
  if (open !== undefined)
    await new Promise<void>((resolve) => {
      open.close(() => {
        resolve();
      });
    });
  if (root !== '') await rm(root, { recursive: true, force: true });
  // The container the sandbox made for this run's bundle id, under the real home: this run's alone, so its Data folder
  // (the socket and everything the run wrote) is removed. macOS's containermanagerd keeps its own metadata plist
  // beside it and refuses its removal (EPERM, seen 2026-10-27): that 30 KB folder stays, as for every sandboxed app.
  if (bundleId !== '')
    await rm(join(homedir(), 'Library', 'Containers', bundleId, 'Data'), { recursive: true, force: true });
});

describe('the App-Sandbox bundle, for real (R7, B6–B7; A7)', () => {
  it('the sandboxed interpreter refuses every read, write and connection outside the entitlements and allows the work folder', async () => {
    // A denial is the sandbox's PermissionError (EPERM), as serve.py's own canary demands: any other OSError — a
    // refused connection, an unreachable network, a missing file — is no proof of the sandbox, so it fails the probe.
    const probe = [
      'import ctypes, os, pwd, socket, subprocess, sys',
      'failures = []',
      'def deny(name, fn):',
      '    try:',
      '        fn()',
      "        failures.append(name + ' was allowed')",
      '    except PermissionError:',
      '        pass',
      '    except OSError as error:',
      "        failures.append(f'{name} raised {type(error).__name__} {error.errno}, not PermissionError')",
      'def listen():',
      '    s = socket.socket()',
      "    s.bind(('127.0.0.1', 0))",
      '    s.listen(1)',
      '    s.close()',
      // The passwd home, not $HOME: the sandbox moves $HOME into the container, which is its own to read and write.
      'home = pwd.getpwuid(os.getuid()).pw_dir',
      "deny('home read', lambda: os.listdir(home))",
      "deny('home write', lambda: open(os.path.join(home, 'asha-python-sandbox-probe'), 'w').close())",
      "deny('tmp write', lambda: open('/tmp/asha-python-sandbox-probe', 'w').close())",
      // By address, so no name lookup is needed: TEST-NET-1 (RFC 5737) is never routed, and the sandbox refuses first.
      "deny('outbound connect', lambda: socket.create_connection(('192.0.2.1', 443), 1).close())",
      "deny('loopback connect', lambda: socket.create_connection(('127.0.0.1', int(sys.argv[3])), 1).close())",
      "deny('loopback listen', listen)",
      "deny('sibling read', lambda: os.listdir(os.path.dirname(os.path.abspath(sys.argv[1]))))",
      "assert os.environ.get('APP_SANDBOX_CONTAINER_ID'), 'no APP_SANDBOX_CONTAINER_ID'",
      // A child inherits the sandbox: the same interpreter, started from inside, is refused the home too.
      "child = subprocess.run([sys.executable, '-I', '-B', '-c', 'import os, pwd; os.listdir(pwd.getpwuid(os.getuid()).pw_dir)'], capture_output=True, text=True, timeout=60)",
      "if child.returncode == 0 or 'PermissionError' not in child.stderr:",
      "    failures.append(f'child read was allowed (exit {child.returncode}): {child.stderr[-200:]}')",
      // Metal stays reachable (R7: the mesh model runs on mps): the system's default device exists inside the sandbox.
      "metal = ctypes.cdll.LoadLibrary('/System/Library/Frameworks/Metal.framework/Metal')",
      'metal.MTLCreateSystemDefaultDevice.restype = ctypes.c_void_p',
      'if not metal.MTLCreateSystemDefaultDevice():',
      "    failures.append('no Metal device inside the sandbox')",
      "open(os.path.join(sys.argv[2], 'probe-out'), 'w').write('ok')",
      'if failures:',
      "    print('PROBE FAILED: ' + '; '.join(failures))",
      '    sys.exit(1)',
      "print('PROBE OK')",
    ].join('\n');
    await writeFile(join(packDir, 'probe.py'), probe, 'utf8');
    const result = await run(
      join(bundle, 'Python'),
      ['-I', '-B', join(packDir, 'probe.py'), packDir, work, String(listenerPort)],
      {
        cwd: work,
        env: { PATH: `${join(venv, 'bin')}:/usr/bin:/bin`, TMPDIR: work, PYTHONNOUSERSITE: '1' },
        timeoutMs: 120_000,
      },
    );
    expect({ code: result.code, stdout: result.stdout, stderr: result.stderr }).toEqual({
      code: 0,
      stdout: 'PROBE OK\n',
      stderr: '',
    });
    expect(await readFile(join(work, 'probe-out'), 'utf8')).toBe('ok');
  }, 120_000);

  it('a host server in the pack’s serve.py shape answers /health sandboxed with the key and 401 without it, over the sandbox socket', async () => {
    // The mesh environment's server (kept as the fixture), in the bundle's read set: its own canaries
    // (not_sandboxed) must hold before it binds, and /health needs no model (the model loads on the first call).
    await copyFile(
      join(import.meta.dirname, '..', '..', 'tests', 'integration', 'fixtures', 'mesh-serve.py'),
      join(packDir, 'serve.py'),
    );
    const key = randomBytes(32).toString('hex');
    const keyFile = join(work, 'server.key');
    await writeFile(keyFile, key, { flag: 'wx', mode: 0o600 });
    await chmod(keyFile, 0o600);
    const socketPath = sandboxSocketPath(bundleId, homedir());
    // The daemon's own argv (launchArgsOf, B7): each model one element, `--model mesh=<folder>`, so the TypeScript the
    // daemon launches with and the Python that parses it cannot drift apart unseen.
    const args = launchArgsOf(
      {
        pack: 'modeler_3d',
        env: 'mesh',
        venv,
        bundle,
        entry: join(packDir, 'serve.py'),
        bundleId,
        memoryGiB: 4,
        models: [{ id: 'mesh', folder: packDir }],
      },
      keyFile,
    );
    expect(args).toEqual(['-I', '-B', join(packDir, 'serve.py'), '--key-file', keyFile, `--model mesh=${packDir}`]);
    const child = spawn(join(bundle, 'Python'), [...args], {
      cwd: work,
      env: { PATH: `${join(venv, 'bin')}:/usr/bin:/bin`, TMPDIR: work, PYTHONNOUSERSITE: '1' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const stderr: Buffer[] = [];
    child.stderr.on('data', (chunk: Buffer) => stderr.push(chunk));
    try {
      // The start bounded, as the daemon's is: at most 60,000 ms for a sandboxed /health.
      let last: { status: number | undefined; body: string } | undefined;
      const started = Date.now();
      for (;;) {
        if (Date.now() - started > 60_000)
          throw new Error(
            `the server did not answer a sandboxed /health within 60,000 ms: ${Buffer.concat(stderr).toString('utf8')}`,
          );
        try {
          last = await overSocket(socketPath, key);
          if (last.status === 200) break;
        } catch {
          // not listening yet: the poll continues
        }
        await new Promise((resolve) => setTimeout(resolve, 500));
      }
      expect(last).toEqual({ status: 200, body: '{"ok": true, "sandboxed": true}' });
      expect(await overSocket(socketPath, undefined)).toEqual({ status: 401, body: '{"error": "bad key"}' });
    } finally {
      child.kill('SIGTERM');
      await rm(socketPath, { force: true }).catch(() => undefined);
    }
  }, 120_000);
  // The image_generation pack's own serve.py case reads that pack, which the public export leaves out: it is
  // tests/integration/python-sandbox-tree.test.ts's, an internal twin (docs/plans/archive/oss-release.md R12).
});
