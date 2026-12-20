// A command plugin's call (docs/plans/archive/extension-modules.md R30–R33; A28's host-side cases, A29, A30's harness-side
// cases): src/daemon/modules/plugins.ts with a fake runtime and fake file spaces, real files on disk for the named
// roots, and the call's bound on an injected clock. What colima itself does — `docker inspect`'s mounts and limits,
// a real copy's ownership — is the agent suite's (tests/agents/modules.test.ts).

import { execFileSync } from 'node:child_process';
import {
  chmod,
  link,
  mkdir,
  mkdtemp,
  open,
  readdir,
  readFile,
  rename,
  rm,
  symlink,
  truncate,
  writeFile,
} from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  buildArguments,
  PluginRunner,
  resolvePluginPath,
  writeRefusal,
  type AllowedRoot,
  type InstalledModule,
} from '../../src/daemon/modules/index.js';
import {
  MAX_CAPTURE_BYTES,
  PLUGIN_BOUNDS,
  type PluginBounds,
  type PluginRunnerProps,
} from '../../src/daemon/modules/plugins.js';
import type { PluginContainer } from '../../src/daemon/container-runtime/index.js';
import { SpaceNotMade, type FileSpaces } from '../../src/daemon/files/index.js';
import { tarDirectory, tarFile } from '../../src/daemon/state/tar.js';
import { present } from '../../src/shared/assert-present.js';
import { parseModuleManifest, type CommandDeclaration } from '../../src/shared/modules.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { FakeRuntime, type FakePlugin } from '../helpers/daemon-fakes.js';
import { RecordingLogger } from '../helpers/fakes.js';
import { fixtureSecret, pluginManifest, TestTimers } from '../helpers/modules.js';
import { listenAt } from '../helpers/unix-socket.js';
import { DEFAULT_CHANNEL_BOUNDS } from '../../src/shared/allowance.js';

/** The install command for a module the tree ships, as the daemon composes it (host-pack-auto-install R5). */
const TREE_COMMAND = (id: string): string => `asha --install-module path=modules/${id} --yes`;

const SECRET = fixtureSecret('PIPELINE_KEY');

/**
 * File-handle faults a test arms (the s2 review R1-DESIGN-079): the `nth` open of a path `match` accepts gets a handle
 * whose named calls fail — its close after really closing — and every close of every handle is recorded by path.
 */
interface HandleFault {
  readonly match: (path: string) => boolean;
  readonly nth: number;
  seen: number;
  readonly stat?: Error;
  readonly read?: Error;
  readonly stream?: Error;
  readonly close?: Error;
}
/**
 * Removal faults a test arms (the cleanup review R2-DESIGN-023): a removal of a path `match` accepts fails with `error`,
 * removing nothing; every removal the code makes is recorded by path, in order.
 */
interface RemovalFault {
  readonly match: (path: string) => boolean;
  readonly error: Error;
}
const handles = vi.hoisted(() => ({
  faults: [] as HandleFault[],
  closed: [] as string[],
  removals: [] as RemovalFault[],
  removed: [] as string[],
}));

vi.mock('node:fs/promises', async (importOriginal) => {
  const real = await importOriginal<typeof import('node:fs/promises')>();
  const { Readable } = await import('node:stream');
  const open = async (...args: Parameters<typeof real.open>): ReturnType<typeof real.open> => {
    const handle = await real.open(...args);
    const path = String(args[0]);
    let fault: HandleFault | undefined;
    for (const f of handles.faults) if (f.match(path) && (f.seen += 1) === f.nth) fault = f;
    const close = handle.close.bind(handle);
    handle.close = async () => {
      await close();
      handles.closed.push(path);
      if (fault?.close !== undefined) throw fault.close;
    };
    const { stat, read, stream } = fault ?? {};
    if (stat !== undefined) handle.stat = (() => Promise.reject(stat)) as typeof handle.stat;
    if (read !== undefined) handle.read = () => Promise.reject(read);
    if (stream !== undefined)
      handle.createReadStream = (() =>
        new Readable({
          read() {
            this.destroy(stream);
          },
        })) as unknown as typeof handle.createReadStream;
    return handle;
  };
  const rm = async (...args: Parameters<typeof real.rm>): ReturnType<typeof real.rm> => {
    const path = String(args[0]);
    handles.removed.push(path);
    const fault = handles.removals.find((f) => f.match(path));
    if (fault !== undefined) throw fault.error;
    await real.rm(...args);
  };
  return { ...real, open, rm };
});

afterEach(() => {
  handles.faults.length = 0;
  handles.closed.length = 0;
  handles.removals.length = 0;
  handles.removed.length = 0;
});

const COMMANDS = [
  {
    name: 'copy',
    description: 'Copy a file.',
    classes: ['egress'],
    timeoutMs: 30_000,
    prefix: ['copy'],
    arguments: {
      src: { type: 'path', mode: 'read', description: 'From' },
      dst: { type: 'path', mode: 'write', description: 'To' },
    },
    required: ['src'],
  },
  {
    name: 'slow_copy',
    description: 'Copy a file, slowly.',
    classes: ['egress'],
    timeoutMs: 120_000,
    prefix: ['copy'],
    arguments: {
      src: { type: 'path', mode: 'read', description: 'From' },
      dst: { type: 'path', mode: 'write', description: 'To' },
    },
    required: ['src'],
  },
  {
    name: 'scan',
    description: 'Read a folder.',
    classes: ['egress'],
    timeoutMs: 30_000,
    prefix: ['scan'],
    arguments: { dir: { type: 'path', mode: 'read', recursive: true, description: 'The folder' } },
  },
  {
    // docs/plans/archive/film-crew.md R24b: a list of channel files after one option, then a write path.
    name: 'join',
    description: 'Join files.',
    classes: ['egress'],
    timeoutMs: 30_000,
    prefix: ['join'],
    arguments: {
      parts: { type: 'paths', mode: 'read', min: 2, max: 3, option: '--part', description: 'The parts, in order' },
      bare: { type: 'paths', mode: 'read', min: 1, max: 2, description: 'More, with no option' },
      dst: { type: 'path', mode: 'write', description: 'To' },
    },
    required: ['parts'],
  },
  {
    name: 'say',
    description: 'Say something.',
    classes: ['egress'],
    timeoutMs: 30_000,
    prefix: ['say'],
    fixed: ['--region', 'us-east-1'],
    arguments: {
      text: { type: 'string', pattern: '^[^-][^\\n]*$', option: '--text', description: 'What' },
      target: { type: 'remote', pattern: '^s3://asha-demo-[a-z0-9-]+/.+$', option: '--to', description: 'Where' },
    },
    required: [],
  },
];

const PLUGIN: InstalledModule = {
  manifest: parseModuleManifest({ ...pluginManifest(), commands: COMMANDS }, 'module.json', 'fixture_cli'),
  dir: '/modules/fixture_cli',
};
const command = (name: string): CommandDeclaration =>
  present(
    (PLUGIN.manifest as { readonly commands: readonly CommandDeclaration[] }).commands.find((c) => c.name === name),
    `command ${name}`,
  );

/** The entries of a tar: name, type, uid and size, pax headers skipped. */
function entries(tar: Buffer): { name: string; type: string; uid: number; size: number }[] {
  return contents(tar).map((e) => ({ name: e.name, type: e.type, uid: e.uid, size: e.size }));
}

/** The entries of a tar as {@link entries} gives them, each with its data as UTF-8 ('' for a directory). */
function contents(tar: Buffer): { name: string; type: string; uid: number; size: number; data: string }[] {
  const out: { name: string; type: string; uid: number; size: number; data: string }[] = [];
  for (let at = 0; at + 512 <= tar.length;) {
    const h = tar.subarray(at, at + 512);
    if (h.every((b) => b === 0)) break;
    const str = (o: number, n: number) => {
      const raw = h.subarray(o, o + n).toString('utf8');
      const nul = raw.indexOf('\0');
      return nul === -1 ? raw : raw.slice(0, nul);
    };
    const size = parseInt(str(124, 12).trim() || '0', 8);
    const type = String.fromCharCode(present(h[156], 'h[156]'));
    const prefix = str(345, 155);
    if (type !== 'x' && type !== 'g')
      out.push({
        name: (prefix === '' ? str(0, 100) : `${prefix}/${str(0, 100)}`).replace(/\/$/, ''),
        type,
        uid: parseInt(str(108, 8).trim(), 8),
        size,
        data: tar.subarray(at + 512, at + 512 + size).toString('utf8'),
      });
    at += 512 + Math.ceil(size / 512) * 512;
  }
  return out;
}

/** A ustar header of type `type` (a link: '1' or '2'), made from a directory header, its checksum recomputed. */
function linkEntry(name: string, type: '1' | '2', target: string): Buffer {
  const h = Buffer.from(tarDirectory(name, 0));
  h.write(name.padEnd(100, '\0').slice(0, 100), 0, 'utf8');
  h[156] = type.charCodeAt(0);
  h.write(target, 157, 'utf8');
  h.fill(0x20, 148, 156);
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  return h;
}

/** A checksum-valid ustar header of a named, empty entry of any typeflag (the fakes read no modes). */
function ustarHeader(name: string, type: string): Buffer {
  const head = Buffer.alloc(512);
  head.write(name, 0, 100, 'utf8');
  head.write('0000644\0', 100, 8, 'ascii');
  head.write('0001750\0', 108, 8, 'ascii');
  head.write('0001750\0', 116, 8, 'ascii');
  head.write('00000000000\0', 124, 12, 'ascii');
  head.write('00000000000\0', 136, 12, 'ascii');
  head.write('        ', 148, 8, 'ascii');
  head.write(type, 156, 1, 'ascii');
  head.write('ustar\0', 257, 6, 'ascii');
  head.write('00', 263, 2, 'ascii');
  const sum = [...head.subarray(0, 512)].reduce((a, b) => a + b, 0);
  head.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'ascii');
  return head;
}

const END = Buffer.alloc(1024);

/** What the slot answers for the plugin on the call's channel: its network, image and secrets, or not ready. */
type SlotAnswer = Awaited<ReturnType<PluginRunnerProps['slot']>>;

interface World {
  readonly home: string;
  readonly ashaHome: string;
  readonly project: string;
  readonly rw: string;
  readonly roots: AllowedRoot[];
  readonly runtime: FakeRuntime;
  readonly logger: RecordingLogger;
  readonly timers: TestTimers;
  readonly space: Map<string, Buffer>;
  readonly written: Buffer[];
  /** Each write-back's `keep`, in the order of `written`: the root names its eviction may not take (R40). */
  readonly keeps: (readonly string[] | undefined)[];
  /**
   * Every call the runner made to a double, in order, with its arguments (its signal aside): `['secrets']`,
   * `['read', channel, rel]`, `['write', channel, measure]`, `['slot', module, channel]`, and a container's
   * `['create', name]`, `['copyIn', name, timeoutMs]`, `['run', name, timeoutMs, maxBytes]`,
   * `['copyOut', name, path, timeoutMs]` and `['remove', name]`.
   */
  readonly calls: unknown[][];
  /** The space's two methods behind the recording of `calls`: a test replaces one here. */
  readonly files: Pick<FileSpaces, 'readForPlugin' | 'writeFromPlugin' | 'boundsOf'>;
  slot: SlotAnswer;
  /** The runner's clock, in ms: a test moves it on to spend part of the call's bound. */
  clock: number;
  hook: () => Promise<void>;
  clearSpace: (name: string) => Promise<void>;
  runner: PluginRunner;
  /** One call by ops-1 on channel main; once it ends, its one bound (its command's timeoutMs) is asserted cancelled. */
  run: (
    name: string,
    args: unknown,
    over?: { consequential?: boolean; abandon?: AbortSignal; spaces?: readonly string[] },
  ) => ReturnType<PluginRunner['call']>;
}

/** The folders a test sets, or may set, to 0000: each made by the test before it is listed, and never removed. */
const worlds: string[] = [];
afterEach(async () => {
  // Restore each 0000 directory so the temporary tree can be removed by the OS's cleaner. Each is still there, so a
  // chmod that fails is a fault of the test's, and fails the hook.
  for (const dir of worlds.splice(0)) await chmod(dir, 0o755);
});

/** `container`, each call made to it recorded in `calls` with its arguments, its signal aside. */
function recorded(calls: unknown[][], name: string, container: PluginContainer): PluginContainer {
  return {
    create: (signal) => {
      calls.push(['create', name]);
      return container.create(signal);
    },
    copyIn: (archive, timeoutMs, signal) => {
      calls.push(['copyIn', name, timeoutMs]);
      return container.copyIn(archive, timeoutMs, signal);
    },
    run: (timeoutMs, maxBytes, signal) => {
      calls.push(['run', name, timeoutMs, maxBytes]);
      return container.run(timeoutMs, maxBytes, signal);
    },
    copyOut: (path, onChunk, timeoutMs, signal) => {
      calls.push(['copyOut', name, path, timeoutMs]);
      return container.copyOut(path, onChunk, timeoutMs, signal);
    },
    remove: () => {
      calls.push(['remove', name]);
      return container.remove();
    },
  };
}

/** A world's runner with its own read and write-back bounds (R30), so a bound test needs a few files, not 10,000. */
async function world(bounds?: PluginBounds): Promise<World> {
  const home = await mkdtemp(join(tmpdir(), 'asha-plugin-'));
  const ashaHome = join(home, 'asha-home');
  const project = join(home, 'project');
  const rw = join(home, 'rw');
  await mkdir(join(ashaHome, 'staging'), { recursive: true });
  await mkdir(project);
  await mkdir(rw);
  const runtime = new FakeRuntime('127.0.0.1');
  const logger = new RecordingLogger();
  const timers = new TestTimers();
  const space = new Map<string, Buffer>();
  const written: Buffer[] = [];
  const keeps: (readonly string[] | undefined)[] = [];
  const calls: unknown[][] = [];
  const w: World = {
    home,
    ashaHome,
    project,
    rw,
    roots: [
      { name: 'project', host: project, mode: 'read' },
      { name: 'rw', host: rw, mode: 'read-write' },
    ],
    runtime,
    logger,
    timers,
    space,
    written,
    keeps,
    calls,
    files: {
      // The space as docker cp gives it: a tar of the named path, its top entry the path's last component.
      boundsOf: () => DEFAULT_CHANNEL_BOUNDS,
      // A team space's path is keyed `<space>:<rel>` (model-training-team R29).
      readForPlugin: async (_channel, rel, onChunk, _signal, teamSpace) => {
        const tar = space.get(teamSpace === undefined ? rel : `${teamSpace}:${rel}`);
        if (tar === undefined) return { ok: false, detail: `Could not find the file /space/${rel}` };
        for (let i = 0; i < tar.length; i += 4096) if ((await onChunk(tar.subarray(i, i + 4096))) === 'stop') break;
        return { ok: true };
      },
      writeFromPlugin: async (_channel, _adds, archive, _signal, _teamSpace, keep) => {
        const parts: Buffer[] = [];
        for await (const chunk of archive()) parts.push(Buffer.from(chunk));
        written.push(Buffer.concat(parts));
        keeps.push(keep);
        return { ok: true };
      },
    },
    slot: {
      network: 'asha-m-h1-fixture_cli-main',
      image: 'asha-plugin-fixture_cli:t',
      secrets: { PIPELINE_KEY: SECRET },
    },
    clock: 1_000_000,
    hook: () => Promise.resolve(),
    clearSpace: (name: string): Promise<void> => {
      w.space.delete(name);
      return Promise.resolve();
    },
    runner: undefined as unknown as PluginRunner,
    run: undefined as unknown as World['run'],
  };
  let n = 0;
  w.runner = new PluginRunner({
    // Looked up at each call, so a test's replacement of `w.runtime.pluginContainer` is recorded too.
    runtime: { pluginContainer: (spec) => recorded(calls, spec.name, runtime.pluginContainer(spec)) },
    imagePresent: () => Promise.resolve(false),
    pythonServer: {
      call: () => Promise.reject(new Error('no host server in these tests')),
    },
    pythonHostEnv: () => Promise.reject(new Error('no host environment in these tests')),
    installCommand: TREE_COMMAND,
    slot: (module, channel) => {
      calls.push(['slot', module, channel]);
      return Promise.resolve(w.slot);
    },
    files: {
      // The channel's own bounds, whatever the test's space says they are (film-crew R32); not recorded in `calls`.
      boundsOf: (channel, teamSpace) => w.files.boundsOf(channel, teamSpace),
      readForPlugin: (channel, rel, onChunk, signal, teamSpace) => {
        calls.push(teamSpace === undefined ? ['read', channel, rel] : ['read', channel, rel, teamSpace]);
        return w.files.readForPlugin(channel, rel, onChunk, signal, teamSpace);
      },
      writeFromPlugin: (channel, adds, archive, signal, teamSpace, keep) => {
        calls.push(teamSpace === undefined ? ['write', channel, adds] : ['write', channel, adds, teamSpace]);
        return w.files.writeFromPlugin(channel, adds, archive, signal, teamSpace, keep);
      },
    },
    storedSecrets: () => {
      calls.push(['secrets']);
      return Promise.resolve([SECRET]);
    },
    logger,
    ashaHome,
    modelsDir: join(home, 'models'),
    checkout: join(home, 'checkout'),
    userHome: home,
    stagingDir: join(ashaHome, 'staging'),
    newId: () => `${String(n++).padStart(12, '0')}abcdabcdabcdabcdabcd`,
    now: () => w.clock,
    setTimer: timers.setTimer,
    afterChecks: () => w.hook(),
    ...(bounds === undefined ? {} : { bounds }),
  });
  w.run = async (name, args, over = {}) => {
    const set = timers.live.length;
    const outcome = await w.runner.call({
      agent: 'ops-1',
      channel: 'main',
      plugin: PLUGIN,
      command: command(name),
      arguments: args,
      roots: w.roots,
      ...(over.spaces === undefined ? {} : { spaces: over.spaces }),
      consequential: over.consequential ?? false,
      abandon: over.abandon ?? new AbortController().signal,
    });
    // The call's one bound, set at its command's timeoutMs, is cancelled whatever ended the call (R30).
    expect({ set: timers.live.slice(set).map((t) => t.ms), pending: timers.pending() }).toEqual({
      set: [command(name).timeoutMs],
      pending: 0,
    });
    return outcome;
  };
  return w;
}

/** The plugin's run prints `stdout` and exits `code`. */
function prints(plugin: FakePlugin, stdout: string | Buffer, code = 0, stderr = ''): void {
  const out = Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout);
  plugin.run = () =>
    Promise.resolve({
      kind: 'exited',
      code,
      stdout: out.subarray(0, MAX_CAPTURE_BYTES),
      stderr: Buffer.from(stderr),
      stdoutBytes: out.length,
      stderrBytes: Buffer.byteLength(stderr),
    });
}

/** The containers of a world's calls, by the id each drew: one per call, then two more per write path (R30). */
const C0 = 'asha-plugin-fixture_cli-000000000000';
const C3 = 'asha-plugin-fixture_cli-000000000003';
const C4 = 'asha-plugin-fixture_cli-000000000004';

/** Two path arguments outside every root at the 1,024-byte bound (macOS PATH_MAX), and two of 40,001 bytes past it. */
const AT_BOUND = { src: `/etc/${'a'.repeat(1019)}`, dst: `/etc/${'b'.repeat(1019)}` };
const PAST_BOUND = { src: `/${'a'.repeat(40_000)}`, dst: `/${'b'.repeat(40_000)}` };

/**
 * The sha256 of a call's arguments as its log line names them (R33), keyed by their canonical JSON (RFC 8785: keys
 * sorted, no spaces) — each value computed apart from the code under test (`printf '%s' '<key>' | shasum -a 256`).
 */
const ARGUMENTS_SHA256: Readonly<Record<string, string>> = {
  '{"dir":"/channel/many"}': 'efa9e598f6ef061a4f22400d7b335e9dcab9473d9e75170b0eb80b17efff0f1f',
  '{"dir":"/channel/media"}': 'f7b69266bae09b5b67d21912a2579fc988f1f2fee08bcdb20dc98795bce131e6',
  '{"dir":"/roots/locked"}': 'e4bbeab3de34356af4945a995f26163e6e3b8f1c28971e8b87476a2033146d83',
  '{"dir":"/roots/project/certs"}': 'a692e5c206cd6ca6ad4eb8f20ab518b2a5f67f00d43982d1c3770faabbab2f4c',
  '{"dir":"/roots/project/dark"}': '311722cbc54fcd1a9c83110a5ebd078a5c4b6a326c9b092e7eaecc2952a82bd1',
  '{"dir":"/roots/project/deep"}': 'a8fe06a10857177a91c7039c6f3c3b0c3fa26bc88ed67f8d650ea47e3b74bb05',
  '{"dir":"/roots/project/keys"}': '2d7a0859c376a5c7d7eedc917449fa5d6cf9622a8591788cc518c9c8fb8bba8f',
  '{"dir":"/roots/project/locked"}': '633a26be1454c326a2971bf6f78c3b25e23eb98edabf8ec0f472190954342560',
  '{"dir":"/roots/project/many"}': '58e28a254fc005c0628ef0415039063ef4d47745633377a5c17dea312a1b7ea4',
  '{"dir":"/roots/project/mix"}': '9e45273d376ec15a6191599200baf94f11fa7b2ca3ffb1996ea148e002a3dacc',
  '{"dir":"/roots/project/vault"}': '1cd451ff32e53b6ae745f90b9af792af60c7020de63be7d026fb33b2b8da9a50',
  '{"dst":"/channel/out","src":"/roots/project/ok.txt"}':
    'c1a98825eddfa3f103b7d9708a62b1c58dcdc0325b11732b6987d34baffc534c',
  '{"dst":"/channel/res","src":"/roots/project/ok.txt"}':
    '708d1e92b249a64a8e34a6d5b643f9eb2e15a07a8ba65242c7c141617ca5d4a1',
  '{"dst":"/channel/res","src":"/roots/project/set/a.txt"}':
    '28f3a60db55d6875792c43fe611994c7b595ee9fb51b829ecf47f0acb7ae9073',
  '{"dst":"/roots/project/out","src":"/roots/project/ok.txt"}':
    '245f9cc9f0d05494e15937d30e0ed8ef409a688f9ffa18eda0890805001fded2',
  '{"dst":"/roots/rw","src":"/roots/project/ok.txt"}':
    '3a9c7b6edca338e2aa536d00ebd4091eb39e95b25516a2da3369121e0c02008a',
  '{"dst":"/roots/rw/.git/hooks/pre-commit","src":"/roots/project/ok.txt"}':
    '0894b9393e8b0b376ce44dbc4990414adc133ab40cdac61ff6b8bcaa718ce7c3',
  '{"dst":"/roots/rw/.zshrc","src":"/roots/project/ok.txt"}':
    '99ce0c359b99dea52be4086f367522828c809e80e26a62fed2cd4778b384ee72',
  '{"dst":"/roots/rw/big","src":"/roots/project/ok.txt"}':
    '529f051ab4fd23f6c3bbe638c70d8939cde06bb90dedc1c2ab8d12e102d81bdc',
  '{"dst":"/roots/rw/out","src":"/roots/project/ok.txt"}':
    'd43514e7772cb9258b5039ebb8f765c27fd9dac53cfd008958b87bc4768ff4ed',
  '{"src":"/channel/big.bin"}': '1d8ce01cbe25302b7b3f14803549da371b44501d29ad3a9f7831dd57af0d4247',
  '{"src":"/channel/busy.txt"}': '3fdc4de479d5a72d83252f9505c8555117eaf519dce92f85773211ab98d27686',
  '{"src":"/channel/cut.bin"}': '700a7a74525aab08c11d9b4020bbe3cbbe036d07b81accf40fb82c319bfb7e16',
  '{"src":"/channel/gone.txt"}': '4318e9756e65426ac7f3bb5049fd32240fde897d78d1c6c256742cfc5f6f1d19',
  '{"src":"/channel/leak.txt"}': '78a1a18da0180031a67df00e716634ed3f2e0e8275bbfb164a67e934082d7850',
  '{"src":"/channel/ok.txt"}': '2a0446754f70409720faeb788214dadc28ac9e178d0def5184583d2067a90e45',
  '{"src":"/channel/split.bin"}': '622fe65798ffd592444e899a70c168a0c488b0b816775f2d939764c620d19b12',
  '{"src":"/channel/x.txt"}': '947eb86cbf295f3ae2be3eee2fb51a387ccce1a641087a0ca3d2dbe7bcb1efd9',
  '{"src":"/etc/hosts"}': 'a0315e52ef9ca80e4984f248db8da743e9bc215e9d787e5c874ae70d658f2f54',
  '{"src":"/etc/hosts/"}': '646bb7030fb344dcc4be7a3ea65c27c01596da66435253aef585305532673d3a',
  '{"src":"/roots/other/x"}': '69995c4055e5a561ee6012a5b23be53280815b6652fed64cddb132f3c2412147',
  '{"src":"/roots/project/../../etc/hosts"}': 'f72793edf85f1a053028b96a1c26510851e84e6dac208dc37e2f4a50e1016721',
  '{"src":"/roots/project/.AWS/Credentials"}': '4a44a5ece6d69b87219889a4f89907c9ef6defff59b22cc1a941198529b6baa1',
  '{"src":"/roots/project/.env"}': '9b727d75cd42a9b1749235982db3926db616772e936b37c51c448dc392300fbf',
  '{"src":"/roots/project/.ENV"}': 'cd6a7009f5e144ed791a30fc06d483c8e90498f3a13c61eafa6cd4ddf8ce60d5',
  '{"src":"/roots/project/big.bin"}': 'f4432633b05390ddddee70d5e3aedc1e75d17e9342bce5cb259bf63e04b54f5e',
  '{"src":"/roots/project/deep/gone.txt"}': '655b40a19230ce303b6b06bb0b00e888f784891e7129f3b7dc6a22bdb0a8e9e3',
  '{"src":"/roots/project/dir"}': '258269601f67fc9644c8ad600692458670018943a422b1f5718279bcb4bd83ef',
  '{"src":"/roots/project/gone-after-check.txt"}': 'd747cb22b49fd313a0b82f5919d5dc888a31f73f2b8aa655abe212aec6621ba5',
  '{"src":"/roots/project/home-link"}': '2423e9ef2204f3ece0f53722b3642c3b030893eaa985c5c38770640df628e3bc',
  '{"src":"/roots/project/id_map.csv"}': '3808a385f0aac272152c867048db3abf047aa4560e006c9dcb3adc305338fdbd',
  '{"src":"/roots/project/linked.txt"}': '46713755ad219a298f7cc61d7d9a185a9499c711ac44f44f25b5dc9147bb01fe',
  '{"src":"/roots/project/notes.txt"}': 'dd4e74ec5121b3d8cd1075e4aaec18ebcaa6e6b8f2b0562bee05f1ec8ce68ecb',
  '{"src":"/roots/project/ok.txt"}': '82edb99b92dfcd60edd0ef204586110cffc94368761285dbaafb90b48861c25d',
  '{"src":"/roots/project/plain/deep.txt"}': '4e2b5f27ad1b72be84a53d8af6daedbcfa2a986116eb3e24ee58e2f5022b777b',
  '{"src":"/roots/project/split.bin"}': '7c607555a08e2b2b6e8e9b7121643533f56c22ec2a0c00d2563744aec131e758',
  '{"src":"/roots/project/sub/id_rsa"}': '7d03c781423f2559f70dcec9a7101292e887403355eac7492555364a04bf495d',
  '{"text":"--profile=x"}': '4110ecf4d334f0f14e82984a5e60e7ecb5c1f1a0828acc0f91bfc3aed05e1806',
  '{"text":"; rm -rf / $(id)"}': 'b3edad492711f7b594225c1d2bce69172a73d83a7f038077b7215e58ecea9241',
  '{"text":"go"}': '690dd0522c341c4605b025336047d24aa79337af422a3b5e594c458b7f3c1539',
  '{"text":"hi"}': 'e7b995efa755c5ff3b84d2188b58cb4ae916a59470eb3761df8a814f11763500',
  // Arguments that are not an object (R3-SECURITY-001's mapping of their refusal).
  null: '74234e98afe7498fb5daf1f36ac2d78acc339464f950703b8c019892f982b90b',
  // Path arguments at and past the 1,024-byte bound (the code review's R2-SECURITY-001).
  [`{"dst":"${AT_BOUND.dst}","src":"${AT_BOUND.src}"}`]:
    '91b92da00393ad2db5556e3cc9ea74429aab5e4343e0e4a058bd1d145f7328ad',
  [`{"dst":"${PAST_BOUND.dst}","src":"${PAST_BOUND.src}"}`]:
    '372a950b39e3e408236e8f4c05d9035da42faa30bdd6b4fdc65653bef16d3a75',
  '"/etc/hosts"': '185e371791332ed5aaf5e45027ef3ddd22c561d5004e7bd0b93abfdcdaf2d761',
  // A list of channel files (docs/plans/archive/film-crew.md R24b).
  '{"parts":["/channel/sub/b.mp4","/channel/a.mp4"]}':
    '3553fcb919f9239bcae37f5c42d998f9f59e91b87f458c3c368a8745436b021e',
  '{"parts":["/channel/a.mp4"]}': 'd4c8228d04254f987c2a58aface14282c9c5c748397675e593213c99b7464229',
  '{"parts":["/channel/a.mp4","/roots/project/ok.txt"]}':
    '0ddf27e577a4fffa549462a946f9169aa06cc4eaf629ba4be8c75538b185036a',
};
const sha = (canonical: string): string => present(ARGUMENTS_SHA256[canonical], `the sha256 of ${canonical}`);

/** What a call's log line says of it (R33, R35): ops-1's call of `command`, its arguments' sha256, its paths. */
interface Line {
  readonly command: string;
  readonly sha: string;
  readonly pathsIn?: readonly string[];
  readonly pathsBack?: readonly string[];
  readonly durationMs?: number;
}
const lineFields = (line: Line) => ({
  agent: 'ops-1',
  plugin: 'fixture_cli',
  command: line.command,
  argumentsSha256: line.sha,
  pathsIn: line.pathsIn ?? [],
  pathsBack: line.pathsBack ?? [],
  durationMs: line.durationMs ?? 0,
});
/** The `plugin.call` line of a call that ran and answered. */
const calledLine = (line: Line, exitCode: number) => ({
  level: 'info',
  event: 'plugin.call',
  fields: { ...lineFields(line), exitCode, outcome: 'ok' },
});
/** The `plugin.failed` line of a call that ended `reason`, `detail` its error's message. */
const failedLine = (line: Line, reason: string, detail: string) => ({
  level: 'error',
  event: 'plugin.failed',
  fields: { ...lineFields(line), outcome: reason, reason, error: new Error(detail) },
});

describe('buildArguments (R31, A29)', () => {
  it('refuses an unknown field, a value beginning with "-", and the local-file forms, naming the field', () => {
    expect(buildArguments(command('say'), { text: 'hi', profile: 'x' })).toEqual({
      ok: false,
      field: 'profile',
      problem: 'is not an argument this command declares',
    });
    expect(buildArguments(command('say'), { text: '--profile=x' })).toEqual({
      ok: false,
      field: 'text',
      problem: 'a value may not begin with "-"',
    });
    for (const value of ['file:///etc/passwd', 'fileb://x', '@x', 'FILE:///etc/passwd']) {
      expect(buildArguments(command('say'), { text: value })).toEqual({
        ok: false,
        field: 'text',
        problem: 'a value beginning with file://, fileb:// or @ (a form that reads a local file) is refused',
      });
    }
    expect(buildArguments(command('say'), { target: 's3://other-bucket/x' })).toEqual({
      ok: false,
      field: 'target',
      problem: 'must match ^s3://asha-demo-[a-z0-9-]+/.+$',
    });
  });

  // docs/plans/archive/film-crew.md R24b.
  it('builds a paths argument as its option repeated before each path, in the order given, each a read path of the call', () => {
    expect(
      buildArguments(command('join'), {
        parts: ['/channel/b.mp4', '/channel/sub/../a.mp4', '/channel/b.mp4'],
        bare: ['/channel/x/'],
        dst: '/channel/out',
      }),
    ).toEqual({
      ok: true,
      // Each path as it was checked (normalised), never the agent's spelling; the bare list has no option.
      argv: [
        'join',
        '--part',
        '/channel/b.mp4',
        '--part',
        '/channel/a.mp4',
        '--part',
        '/channel/b.mp4',
        '/channel/x',
        '/channel/out',
      ],
      paths: [
        { name: 'parts', value: '/channel/b.mp4', mode: 'read', recursive: false },
        { name: 'parts', value: '/channel/sub/../a.mp4', mode: 'read', recursive: false },
        { name: 'parts', value: '/channel/b.mp4', mode: 'read', recursive: false },
        { name: 'bare', value: '/channel/x/', mode: 'read', recursive: false },
        { name: 'dst', value: '/channel/out', mode: 'write', recursive: false },
      ],
    });
  });

  it('refuses a paths value that is not a list, a count outside min to max, and an item that is not a path in /channel, naming the item', () => {
    const refused = (parts: unknown) => buildArguments(command('join'), { parts });
    const no = (problem: string) => ({ ok: false, field: 'parts', problem });
    expect({
      string: refused('/channel/a.mp4'),
      none: refused([]),
      one: refused(['/channel/a.mp4']),
      four: refused(['/channel/a', '/channel/b', '/channel/c', '/channel/d']),
      root: refused(['/channel/a.mp4', '/roots/project/b.mp4']),
      climbs: refused(['/channel/a.mp4', '/channel/../etc/hosts']),
      whole: refused(['/channel', '/channel/a.mp4']),
      relative: refused(['/channel/a.mp4', 'b.mp4']),
      dash: refused(['/channel/a.mp4', '--part=/channel/b.mp4']),
      number: refused(['/channel/a.mp4', 7]),
      long: refused(['/channel/a.mp4', `/channel/${'a'.repeat(1016)}`]),
      nul: refused(['/channel/a.mp4', '/channel/a\0b']),
    }).toEqual({
      string: no('must be a list of 2 to 3 paths in /channel'),
      none: no('must be a list of 2 to 3 paths in /channel, not 0'),
      one: no('must be a list of 2 to 3 paths in /channel, not 1'),
      four: no('must be a list of 2 to 3 paths in /channel, not 4'),
      root: no('[1] must be a file in /channel: a list of paths reads the channel space only'),
      climbs: no('[1] must be a file in /channel: a list of paths reads the channel space only'),
      whole: no('[0] must be a file in /channel: a list of paths reads the channel space only'),
      relative: no('[1] must be an absolute path in /channel or /roots/<name>'),
      dash: no('[1] a value may not begin with "-"'),
      number: no('[1] must be a path'),
      long: no('[1] is 1025 bytes, over the 1024 a path argument may hold'),
      nul: no('[1] must not hold a NUL character'),
    });
  });

  it("refuses a string or remote value over 4,096 UTF-8 bytes before its pattern runs, and builds one of 4,096 (the cleanup review's R2-SECURITY-006)", () => {
    const over = (problem: string, field = 'text') => ({ ok: false, field, problem });
    expect({
      // A newline the pattern refuses, past the bound: the bound is named, so the pattern never ran.
      ascii: buildArguments(command('say'), { text: `${'a'.repeat(4096)}\n` }),
      utf8: buildArguments(command('say'), { text: '\u00e9'.repeat(2049) }),
      remote: buildArguments(command('say'), { target: `s3://asha-demo-x/${'k'.repeat(4080)}` }),
      most: buildArguments(command('say'), { text: '\u00e9'.repeat(2048) }),
    }).toEqual({
      ascii: over('is 4097 bytes, over the 4096 a string argument may hold'),
      utf8: over('is 4098 bytes, over the 4096 a string argument may hold'),
      remote: over('is 4097 bytes, over the 4096 a string argument may hold', 'target'),
      most: {
        ok: true,
        argv: ['say', '--region', 'us-east-1', '--text', '\u00e9'.repeat(2048)],
        paths: [],
      },
    });
  });

  it("refuses a path argument over 1,024 UTF-8 bytes (macOS's PATH_MAX) as data, and builds one of 1,024 (the code review's R2-SECURITY-001)", () => {
    const over = (problem: string, field = 'src') => ({ ok: false, field, problem });
    expect({
      ascii: buildArguments(command('copy'), { src: `${AT_BOUND.src}a` }),
      // One byte of '/' and 512 two-byte characters: 1,025 bytes in 513 characters.
      utf8: buildArguments(command('copy'), { src: `/${'\u00e9'.repeat(512)}` }),
      past: buildArguments(command('copy'), PAST_BOUND),
      most: buildArguments(command('copy'), AT_BOUND),
    }).toEqual({
      ascii: over('is 1025 bytes, over the 1024 a path argument may hold'),
      utf8: over('is 1025 bytes, over the 1024 a path argument may hold'),
      past: over('is 40001 bytes, over the 1024 a path argument may hold'),
      most: {
        ok: true,
        argv: ['copy', AT_BOUND.src, AT_BOUND.dst],
        paths: [
          { name: 'src', value: AT_BOUND.src, mode: 'read', recursive: false },
          { name: 'dst', value: AT_BOUND.dst, mode: 'write', recursive: false },
        ],
      },
    });
  });

  it("answers a consequential call's long path arguments as data: past the bound invalid_arguments, at it path_refused naming the path as given (the code review's R2-SECURITY-001)", async () => {
    const w = await world();
    const past = 'argument src is 40001 bytes, over the 1024 a path argument may hold';
    const at = `argument src: ${AT_BOUND.src} is outside the allowed roots (/channel, /roots/<name>)`;
    expect(await w.run('copy', PAST_BOUND, { consequential: true })).toEqual({
      ok: false,
      reason: 'invalid_arguments',
      detail: past,
      logged: true,
    });
    expect(await w.run('copy', AT_BOUND, { consequential: true })).toEqual({
      ok: false,
      reason: 'path_refused',
      detail: at,
      logged: true,
    });
    expect(w.runtime.plugins).toEqual([]);
    // The bound refused before the secret store is asked; the path at it checked after.
    expect(w.calls).toEqual([['secrets']]);
    expect(w.logger.entries).toEqual([
      failedLine(
        { command: 'copy', sha: sha(`{"dst":"${PAST_BOUND.dst}","src":"${PAST_BOUND.src}"}`) },
        'invalid_arguments',
        past,
      ),
      failedLine(
        { command: 'copy', sha: sha(`{"dst":"${AT_BOUND.dst}","src":"${AT_BOUND.src}"}`) },
        'path_refused',
        at,
      ),
    ]);
  });

  it('gives a path argument as it was checked, its .. and trailing slash gone, and refuses an inherited key as undeclared (B-22, B-17)', () => {
    expect(buildArguments(command('copy'), { src: '/roots/a/../project/./x.txt/' })).toEqual({
      ok: true,
      argv: ['copy', '/roots/project/x.txt'],
      paths: [{ name: 'src', value: '/roots/a/../project/./x.txt/', mode: 'read', recursive: false }],
    });
    expect(buildArguments(command('copy'), JSON.parse('{"src":"/channel/x","constructor":"y"}'))).toEqual({
      ok: false,
      field: 'constructor',
      problem: 'is not an argument this command declares',
    });
  });

  it('builds the prefix, the fixed options, then each value after its option, as one array; shell text is one literal argument', () => {
    expect(buildArguments(command('say'), { target: 's3://asha-demo-x/k', text: '; rm -rf / $(id)' })).toEqual({
      ok: true,
      argv: ['say', '--region', 'us-east-1', '--text', '; rm -rf / $(id)', '--to', 's3://asha-demo-x/k'],
      paths: [],
    });
  });

  it("passes the array to the container exactly, with no shell, on the slot's image and network, labelled with its module and channel (the fake runtime records it)", async () => {
    const w = await world();
    w.runtime.onPlugin = (p) => {
      prints(p, 'ok');
    };
    expect(await w.run('say', { text: '; rm -rf / $(id)' })).toEqual({
      ok: true,
      result: { exit_code: 0, stdout: 'ok', stderr: '' },
    });
    expect(w.runtime.plugins.map((p) => p.spec)).toEqual([
      {
        name: C0,
        image: 'asha-plugin-fixture_cli:t',
        network: 'asha-m-h1-fixture_cli-main',
        entrypoint: 'fixture-cli',
        args: ['say', '--region', 'us-east-1', '--text', '; rm -rf / $(id)'],
        env: { CLI_CONFIG_FILE: '/dev/null', PIPELINE_KEY: SECRET },
        labels: { 'asha.module': 'fixture_cli', 'asha.channel': 'main' },
      },
    ]);
    // Asked for the plugin's slot on the call's channel, then made, filled, run and removed, in that order.
    expect(w.calls).toEqual([
      ['secrets'],
      ['slot', 'fixture_cli', 'main'],
      ['create', C0],
      ['copyIn', C0, 30_000],
      ['run', C0, 30_000, 262_144],
      ['remove', C0],
    ]);
    expect(w.logger.entries).toEqual([calledLine({ command: 'say', sha: sha('{"text":"; rm -rf / $(id)"}') }, 0)]);
  });

  it('refuses arguments that are not a JSON object, a required argument missing, a NUL in a string or a path, an empty string value, a relative path, and a path that is not a string (the s2 review R1-COVERAGE-006)', () => {
    expect(buildArguments(command('say'), 'hi')).toEqual({
      ok: false,
      field: '',
      problem: 'the arguments are not a JSON object',
    });
    expect(buildArguments(command('copy'), { dst: '/out' })).toEqual({
      ok: false,
      field: 'src',
      problem: 'is required',
    });
    expect(buildArguments(command('say'), { text: 'a\0b' })).toEqual({
      ok: false,
      field: 'text',
      problem: 'must not hold a NUL character',
    });
    expect(buildArguments(command('say'), { text: '' })).toEqual({
      ok: false,
      field: 'text',
      problem: 'must be a non-empty string',
    });
    expect(buildArguments(command('copy'), { src: 'channel/x' })).toEqual({
      ok: false,
      field: 'src',
      problem: 'must be an absolute path in /channel or /roots/<name>',
    });
    expect(buildArguments(command('copy'), { src: '/x\0' })).toEqual({
      ok: false,
      field: 'src',
      problem: 'must not hold a NUL character',
    });
    expect(buildArguments(command('copy'), { src: 7 })).toEqual({
      ok: false,
      field: 'src',
      problem: 'must be a path',
    });
  });

  it('checks an enum argument against its values, and an integer against its bounds and safety (the s2 review R1-COVERAGE-006)', () => {
    const enumCommand: CommandDeclaration = {
      ...command('say'),
      name: 'enum-arg',
      arguments: { pick: { type: 'enum', values: ['red', 'blue'], option: '--pick', description: 'Colour' } },
      fixed: [],
      prefix: ['enum'],
    };
    expect(buildArguments(enumCommand, { pick: 'red' })).toEqual({
      ok: true,
      argv: ['enum', '--pick', 'red'],
      paths: [],
    });
    expect(buildArguments(enumCommand, { pick: 'green' })).toEqual({
      ok: false,
      field: 'pick',
      problem: 'must be one of red, blue',
    });
    expect(buildArguments(enumCommand, { pick: 3 })).toEqual({
      ok: false,
      field: 'pick',
      problem: 'must be one of red, blue',
    });
    const intCommand: CommandDeclaration = {
      ...command('say'),
      name: 'int-arg',
      arguments: { n: { type: 'integer', minimum: 1, maximum: 9, option: '--n', description: 'Count' } },
      fixed: [],
      prefix: ['int'],
    };
    expect(buildArguments(intCommand, { n: 5 })).toEqual({ ok: true, argv: ['int', '--n', '5'], paths: [] });
    expect(buildArguments(intCommand, { n: 0 })).toEqual({
      ok: false,
      field: 'n',
      problem: 'must be in 1..9',
    });
    expect(buildArguments(intCommand, { n: 10 })).toEqual({
      ok: false,
      field: 'n',
      problem: 'must be in 1..9',
    });
    expect(buildArguments(intCommand, { n: 1.5 })).toEqual({
      ok: false,
      field: 'n',
      problem: 'must be a safe integer',
    });
    expect(buildArguments(intCommand, { n: '5' })).toEqual({
      ok: false,
      field: 'n',
      problem: 'must be a safe integer',
    });
  });

  it('omits an optional argument given nowhere, and gives a recursive path its recursive flag (the s2 review R1-COVERAGE-006)', () => {
    expect(buildArguments(command('say'), {})).toEqual({
      ok: true,
      argv: ['say', '--region', 'us-east-1'],
      paths: [],
    });
    expect(buildArguments(command('scan'), { dir: '/channel/media' })).toEqual({
      ok: true,
      argv: ['scan', '/channel/media'],
      paths: [{ name: 'dir', value: '/channel/media', mode: 'read', recursive: true }],
    });
  });

  it('answers an argument refused by R31 invalid_arguments, creating no container', async () => {
    const w = await world();
    expect(await w.run('say', { text: '--profile=x' })).toEqual({
      ok: false,
      reason: 'invalid_arguments',
      detail: 'argument text a value may not begin with "-"',
      logged: true,
    });
    expect(w.runtime.plugins).toEqual([]);
    // Refused before anything is asked of the secret store, the space or the slot.
    expect(w.calls).toEqual([]);
    expect(w.logger.entries).toEqual([
      failedLine(
        { command: 'say', sha: sha('{"text":"--profile=x"}') },
        'invalid_arguments',
        'argument text a value may not begin with "-"',
      ),
    ]);
  });
});

const DETAILS: Record<string, string> = {
  'a path climbing out of its root': 'argument src: /etc/hosts is outside the allowed roots (/channel, /roots/<name>)',
  'a symbolic link in a root': '/roots/project/home-link: a symbolic link at home-link',
  'a hard link to a credentials file outside the root': '/roots/project/linked.txt is a hard-linked file (2 links)',
  '.AWS/Credentials (case)':
    'argument src: /roots/project/.AWS/Credentials matches the credential deny list (a path component .aws)',
  '.ENV (case)': 'argument src: /roots/project/.ENV matches the credential deny list (a file named .env)',
  '.env': 'argument src: /roots/project/.env matches the credential deny list (a file named .env)',
  'sub/id_rsa': 'argument src: /roots/project/sub/id_rsa matches the credential deny list (a file named id_rsa)',
  'a file holding a stored secret': '/roots/project/notes.txt holds a value of the secret store',
  'a path outside every root': 'argument src: /etc/hosts is outside the allowed roots (/channel, /roots/<name>)',
  'a path outside every root, given with a trailing slash':
    'argument src: /etc/hosts is outside the allowed roots (/channel, /roots/<name>)',
  'a root the recipe does not name':
    'argument src: /roots/other/x is in no allowed root (its recipe names no root "other")',
};

describe('paths (R30, R32, A28)', () => {
  it("copies a root's file and a channel file in as one tar owned 1000:1000, with an empty directory for the write path", async () => {
    const w = await world();
    await writeFile(join(w.project, 'ok.txt'), 'project text');
    await writeFile(join(w.project, 'id_map.csv'), 'a,b');
    w.space.set('ok.txt', Buffer.concat([tarFile('ok.txt', Buffer.from('channel text'), 0), END]));
    w.runtime.onPlugin = (p) => {
      prints(p, 'copied');
      p.outputs.set('/channel/out', Buffer.concat([tarDirectory('out', 0), END]));
    };
    const copied = { ok: true, result: { exit_code: 0, stdout: 'copied', stderr: '' } };
    expect(await w.run('copy', { src: '/roots/project/ok.txt', dst: '/channel/out' })).toEqual(copied);
    expect(await w.run('copy', { src: '/channel/ok.txt' })).toEqual(copied);
    expect(await w.run('copy', { src: '/roots/project/id_map.csv' })).toEqual(copied);
    expect(w.runtime.plugins.map((p) => p.copiedIn.map(contents))).toEqual([
      [
        [
          { name: 'roots', type: '5', uid: 1000, size: 0, data: '' },
          { name: 'roots/project', type: '5', uid: 1000, size: 0, data: '' },
          { name: 'roots/project/ok.txt', type: '0', uid: 1000, size: 12, data: 'project text' },
          { name: 'channel', type: '5', uid: 1000, size: 0, data: '' },
          { name: 'channel/out', type: '5', uid: 1000, size: 0, data: '' },
        ],
      ],
      [
        [
          { name: 'channel', type: '5', uid: 1000, size: 0, data: '' },
          { name: 'channel/ok.txt', type: '0', uid: 1000, size: 12, data: 'channel text' },
        ],
      ],
      [
        [
          { name: 'roots', type: '5', uid: 1000, size: 0, data: '' },
          { name: 'roots/project', type: '5', uid: 1000, size: 0, data: '' },
          { name: 'roots/project/id_map.csv', type: '0', uid: 1000, size: 3, data: 'a,b' },
        ],
      ],
    ]);
    // The empty write path written back to the space: one folder, no bytes.
    expect(w.written.map(contents)).toEqual([[{ name: 'channel/out', type: '5', uid: 1000, size: 0, data: '' }]]);
    // Each call in its own container, removed after it; the channel file read at the check and again in the copy.
    expect(w.calls).toEqual([
      ['secrets'],
      ['slot', 'fixture_cli', 'main'],
      ['create', C0],
      ['copyIn', C0, 30_000],
      ['run', C0, 30_000, 262_144],
      ['copyOut', C0, '/channel/out', 30_000],
      ['write', 'main', { entries: 1, bytes: 0 }],
      ['remove', C0],
      ['secrets'],
      ['read', 'main', 'ok.txt'],
      ['slot', 'fixture_cli', 'main'],
      ['create', C3],
      ['copyIn', C3, 30_000],
      ['read', 'main', 'ok.txt'],
      ['run', C3, 30_000, 262_144],
      ['remove', C3],
      ['secrets'],
      ['slot', 'fixture_cli', 'main'],
      ['create', C4],
      ['copyIn', C4, 30_000],
      ['run', C4, 30_000, 262_144],
      ['remove', C4],
    ]);
    expect(w.logger.entries).toEqual([
      calledLine(
        {
          command: 'copy',
          sha: sha('{"dst":"/channel/out","src":"/roots/project/ok.txt"}'),
          pathsIn: ['/roots/project/ok.txt'],
          pathsBack: ['/channel/out'],
        },
        0,
      ),
      calledLine({ command: 'copy', sha: sha('{"src":"/channel/ok.txt"}'), pathsIn: ['/channel/ok.txt'] }, 0),
      calledLine(
        { command: 'copy', sha: sha('{"src":"/roots/project/id_map.csv"}'), pathsIn: ['/roots/project/id_map.csv'] },
        0,
      ),
    ]);
  });

  // docs/plans/archive/film-crew.md R24b.
  it('a list of channel files is copied in file by file, each read by its own copy, and a refused list starts nothing', async () => {
    const w = await world();
    w.space.set('a.mp4', Buffer.concat([tarFile('a.mp4', Buffer.from('AAAA'), 0), END]));
    w.space.set('sub/b.mp4', Buffer.concat([tarFile('b.mp4', Buffer.from('BB'), 0), END]));
    w.runtime.onPlugin = (p) => {
      prints(p, 'joined');
    };
    expect(await w.run('join', { parts: ['/channel/sub/b.mp4', '/channel/a.mp4'] })).toEqual({
      ok: true,
      result: { exit_code: 0, stdout: 'joined', stderr: '' },
    });
    expect(w.runtime.plugins.map((p) => [p.spec.args, p.copiedIn.map(contents)])).toEqual([
      [
        ['join', '--part', '/channel/sub/b.mp4', '--part', '/channel/a.mp4'],
        [
          [
            { name: 'channel', type: '5', uid: 1000, size: 0, data: '' },
            { name: 'channel/sub', type: '5', uid: 1000, size: 0, data: '' },
            { name: 'channel/sub/b.mp4', type: '0', uid: 1000, size: 2, data: 'BB' },
            { name: 'channel/a.mp4', type: '0', uid: 1000, size: 4, data: 'AAAA' },
          ],
        ],
      ],
    ]);
    const calls = w.calls.length;
    expect({
      count: await w.run('join', { parts: ['/channel/a.mp4'] }),
      root: await w.run('join', { parts: ['/channel/a.mp4', '/roots/project/ok.txt'] }),
    }).toEqual({
      count: {
        ok: false,
        reason: 'invalid_arguments',
        detail: 'argument parts must be a list of 2 to 3 paths in /channel, not 1',
        logged: true,
      },
      root: {
        ok: false,
        reason: 'invalid_arguments',
        detail: 'argument parts [1] must be a file in /channel: a list of paths reads the channel space only',
        logged: true,
      },
    });
    // Each path read at the check and again in the copy, by a copy of its own; the two refusals read nothing.
    expect(w.calls.slice(0, calls).filter((c) => c[0] === 'read')).toEqual([
      ['read', 'main', 'sub/b.mp4'],
      ['read', 'main', 'a.mp4'],
      ['read', 'main', 'sub/b.mp4'],
      ['read', 'main', 'a.mp4'],
    ]);
    expect(w.calls.slice(calls)).toEqual([]);
    // Each call's one record: the list's paths as read, in order, for the call made; nothing read for the two refused.
    expect(w.logger.entries).toEqual([
      calledLine(
        {
          command: 'join',
          sha: sha('{"parts":["/channel/sub/b.mp4","/channel/a.mp4"]}'),
          pathsIn: ['/channel/sub/b.mp4', '/channel/a.mp4'],
        },
        0,
      ),
      failedLine(
        { command: 'join', sha: sha('{"parts":["/channel/a.mp4"]}') },
        'invalid_arguments',
        'argument parts must be a list of 2 to 3 paths in /channel, not 1',
      ),
      failedLine(
        { command: 'join', sha: sha('{"parts":["/channel/a.mp4","/roots/project/ok.txt"]}') },
        'invalid_arguments',
        'argument parts [1] must be a file in /channel: a list of paths reads the channel space only',
      ),
    ]);
  });

  // Each case, how it is made, its argument, and the paths its log line names as read: the refusals made at the walk
  // name the path; those made as the argument resolves name none.
  const refusals: [string, (w: World) => Promise<unknown>, string, string[]][] = [
    ['a path climbing out of its root', () => Promise.resolve(undefined), '/roots/project/../../etc/hosts', []],
    [
      'a symbolic link in a root',
      async (w) => symlink(w.home, join(w.project, 'home-link')),
      '/roots/project/home-link',
      ['/roots/project/home-link'],
    ],
    [
      'a hard link to a credentials file outside the root',
      async (w) => {
        await writeFile(join(w.home, 'credentials-outside'), 'x');
        await link(join(w.home, 'credentials-outside'), join(w.project, 'linked.txt'));
      },
      '/roots/project/linked.txt',
      ['/roots/project/linked.txt'],
    ],
    [
      '.AWS/Credentials (case)',
      async (w) => mkdir(join(w.project, '.AWS')).then(() => writeFile(join(w.project, '.AWS', 'Credentials'), 'x')),
      '/roots/project/.AWS/Credentials',
      [],
    ],
    ['.ENV (case)', async (w) => writeFile(join(w.project, '.ENV'), 'x'), '/roots/project/.ENV', []],
    ['.env', async (w) => writeFile(join(w.project, '.env'), 'x'), '/roots/project/.env', []],
    [
      'sub/id_rsa',
      async (w) => mkdir(join(w.project, 'sub')).then(() => writeFile(join(w.project, 'sub', 'id_rsa'), 'x')),
      '/roots/project/sub/id_rsa',
      [],
    ],
    [
      'a file holding a stored secret',
      async (w) => writeFile(join(w.project, 'notes.txt'), `the key is ${SECRET}\n`),
      '/roots/project/notes.txt',
      ['/roots/project/notes.txt'],
    ],
    ['a path outside every root', () => Promise.resolve(undefined), '/etc/hosts', []],
    ['a path outside every root, given with a trailing slash', () => Promise.resolve(undefined), '/etc/hosts/', []],
    ['a root the recipe does not name', () => Promise.resolve(undefined), '/roots/other/x', []],
  ];
  for (const [what, prepare, src, pathsIn] of refusals) {
    it(`refuses ${what} before any container exists, naming the argument and never the secret`, async () => {
      const w = await world();
      await prepare(w);
      const detail = present(DETAILS[what], `the detail of ${what}`);
      expect(await w.run('copy', { src })).toEqual({ ok: false, reason: 'path_refused', detail, logged: true });
      expect(detail).not.toContain(SECRET);
      expect(w.runtime.plugins).toEqual([]);
      expect(w.calls).toEqual([['secrets']]);
      expect(JSON.stringify(w.logger.entries)).not.toContain(SECRET);
      expect(w.logger.entries).toEqual([
        failedLine({ command: 'copy', sha: sha(`{"src":"${src}"}`), pathsIn }, 'path_refused', detail),
      ]);
    });
  }

  it('refuses a channel entry from the listing: outside the asked top, on the deny list, a directory read non-recursively, and a link or FIFO (the s2 review R1-COVERAGE-012)', async () => {
    const w = await world();
    const cases: [Buffer, string][] = [
      [ustarHeader('other/outside.txt', '0'), 'other/outside.txt: outside x.txt'],
      [ustarHeader('x.txt/.aws', '5'), '/channel/x.txt/.aws: matches the credential deny list (a path component .aws)'],
      // A directory read non-recursively (x.txt is a top-level name, so `x.txt` itself is the top).
      [ustarHeader('x.txt', '5'), '/channel/x.txt: a directory, and argument src is not read recursively'],
      // A hard link (typeflag 1), a symbolic link (2) and a FIFO (6) in the listing.
      [ustarHeader('x.txt', '1'), 'x.txt: a hard link is not a directory or a regular file'],
      [ustarHeader('x.txt', '2'), 'x.txt: a symbolic link is not a directory or a regular file'],
      [ustarHeader('x.txt', '6'), 'x.txt: a special file (type "6") is not a directory or a regular file'],
    ];
    for (const [entry, detail] of cases) {
      w.space.set('x.txt', Buffer.concat([entry, END]));
      expect(await w.run('copy', { src: '/channel/x.txt' })).toEqual({
        ok: false,
        reason: 'path_refused',
        detail,
        logged: true,
      });
      await w.clearSpace('x.txt');
    }
    expect(w.runtime.plugins).toEqual([]);
    // Each refused at the check's one read of the space.
    expect(w.calls).toEqual(cases.flatMap(() => [['secrets'], ['read', 'main', 'x.txt']]));
    expect(w.logger.entries).toEqual(
      cases.map(([, detail]) =>
        failedLine(
          { command: 'copy', sha: sha('{"src":"/channel/x.txt"}'), pathsIn: ['/channel/x.txt'] },
          'path_refused',
          detail,
        ),
      ),
    );
  });

  it("finds a stored secret split across two of the space's 4,096-byte chunks at the check, and refuses a space copy that ends inside an entry (the s2 review R1-COVERAGE-012)", async () => {
    const w = await world();
    // The space hands its tar in 4,096-byte chunks, the first holding the 512-byte header and 3,584 data bytes: after
    // 3,574 bytes, the secret's first 10 bytes end that chunk and its other 42 begin the next (SecretScanner's tail).
    w.space.set(
      'split.bin',
      Buffer.concat([
        tarFile('split.bin', Buffer.concat([Buffer.alloc(3_574, 1), Buffer.from(SECRET), Buffer.alloc(100, 2)]), 0),
        END,
      ]),
    );
    expect(await w.run('copy', { src: '/channel/split.bin' })).toEqual({
      ok: false,
      reason: 'path_refused',
      detail: '/channel/split.bin: holds a value of the secret store',
      logged: true,
    });
    // A space tar whose entry ends before its data and the end blocks: an entry left open at the end is refused.
    w.space.set('cut.bin', tarFile('cut.bin', Buffer.alloc(10, 3), 0).subarray(0, 512 + 5));
    expect(await w.run('copy', { src: '/channel/cut.bin' })).toEqual({
      ok: false,
      reason: 'path_refused',
      detail: 'cut.bin: the archive ends inside this entry',
      logged: true,
    });
    expect(w.runtime.plugins).toEqual([]);
    expect(w.calls).toEqual([['secrets'], ['read', 'main', 'split.bin'], ['secrets'], ['read', 'main', 'cut.bin']]);
    expect(w.logger.entries).toEqual([
      failedLine(
        { command: 'copy', sha: sha('{"src":"/channel/split.bin"}'), pathsIn: ['/channel/split.bin'] },
        'path_refused',
        '/channel/split.bin: holds a value of the secret store',
      ),
      failedLine(
        { command: 'copy', sha: sha('{"src":"/channel/cut.bin"}'), pathsIn: ['/channel/cut.bin'] },
        'path_refused',
        'cut.bin: the archive ends inside this entry',
      ),
    ]);
  });

  it("finds a stored secret split across two of a root file's 64 KiB reads at the check", async () => {
    const w = await world();
    // The check's read stream gives 65,536 bytes at a time: the secret's first 10 bytes end the first read.
    await writeFile(
      join(w.project, 'split.bin'),
      Buffer.concat([Buffer.alloc(65_526, 1), Buffer.from(SECRET), Buffer.alloc(100, 2)]),
    );
    const detail = '/roots/project/split.bin holds a value of the secret store';
    expect(await w.run('copy', { src: '/roots/project/split.bin' })).toEqual({
      ok: false,
      reason: 'path_refused',
      detail,
      logged: true,
    });
    expect(w.runtime.plugins).toEqual([]);
    expect(w.calls).toEqual([['secrets']]);
    expect(w.logger.entries).toEqual([
      failedLine(
        { command: 'copy', sha: sha('{"src":"/roots/project/split.bin"}'), pathsIn: ['/roots/project/split.bin'] },
        'path_refused',
        detail,
      ),
    ]);
  });

  it('refuses a recursive read holding one .pem, and a channel file holding a stored secret', async () => {
    const w = await world();
    await mkdir(join(w.project, 'certs'));
    await writeFile(join(w.project, 'certs', 'a.txt'), 'x');
    await writeFile(join(w.project, 'certs', 'server.pem'), 'x');
    expect(await w.run('scan', { dir: '/roots/project/certs' })).toEqual({
      ok: false,
      reason: 'path_refused',
      detail: '/roots/project/certs/server.pem matches the credential deny list (a file named *.pem)',
      logged: true,
    });
    w.space.set('leak.txt', Buffer.concat([tarFile('leak.txt', Buffer.from(`k=${SECRET}`), 0), END]));
    expect(await w.run('copy', { src: '/channel/leak.txt' })).toEqual({
      ok: false,
      reason: 'path_refused',
      detail: '/channel/leak.txt: holds a value of the secret store',
      logged: true,
    });
    expect(w.runtime.plugins).toEqual([]);
    expect(w.calls).toEqual([['secrets'], ['secrets'], ['read', 'main', 'leak.txt']]);
    expect(w.logger.entries).toEqual([
      failedLine(
        { command: 'scan', sha: sha('{"dir":"/roots/project/certs"}'), pathsIn: ['/roots/project/certs'] },
        'path_refused',
        '/roots/project/certs/server.pem matches the credential deny list (a file named *.pem)',
      ),
      failedLine(
        { command: 'copy', sha: sha('{"src":"/channel/leak.txt"}'), pathsIn: ['/channel/leak.txt'] },
        'path_refused',
        '/channel/leak.txt: holds a value of the secret store',
      ),
    ]);
  });

  it('refuses a directory given to a path that is not read recursively', async () => {
    const w = await world();
    await mkdir(join(w.project, 'dir'));
    expect(await w.run('copy', { src: '/roots/project/dir' })).toEqual({
      ok: false,
      reason: 'path_refused',
      detail: '/roots/project/dir is a directory, and argument src is not read recursively',
      logged: true,
    });
    expect(w.runtime.plugins).toEqual([]);
    expect(w.calls).toEqual([['secrets']]);
    expect(w.logger.entries).toEqual([
      failedLine(
        { command: 'copy', sha: sha('{"src":"/roots/project/dir"}'), pathsIn: ['/roots/project/dir'] },
        'path_refused',
        '/roots/project/dir is a directory, and argument src is not read recursively',
      ),
    ]);
  });

  it('refuses a file swapped for a symbolic link between the check and the copy (injected hook)', async () => {
    const w = await world();
    await writeFile(join(w.project, 'ok.txt'), 'fine');
    await writeFile(join(w.home, 'elsewhere.txt'), 'not yours');
    w.hook = async () => {
      await rename(join(w.project, 'ok.txt'), join(w.project, 'moved.txt'));
      await symlink(join(w.home, 'elsewhere.txt'), join(w.project, 'ok.txt'));
    };
    const outcome = await w.run('copy', { src: '/roots/project/ok.txt' });
    expect(outcome).toEqual({
      ok: false,
      reason: 'path_refused',
      detail: '/roots/project/ok.txt: it became a symbolic link after it was checked',
      logged: true,
    });
    // The container was made, then removed, its command never run; of the tar copied in, only the folders before the
    // file, nothing of the other file.
    expect(w.runtime.plugins.map((p) => [p.removed, p.copiedIn.map(contents)])).toEqual([
      [
        true,
        [
          [
            { name: 'roots', type: '5', uid: 1000, size: 0, data: '' },
            { name: 'roots/project', type: '5', uid: 1000, size: 0, data: '' },
          ],
        ],
      ],
    ]);
    expect(w.calls).toEqual([
      ['secrets'],
      ['slot', 'fixture_cli', 'main'],
      ['create', C0],
      ['copyIn', C0, 30_000],
      ['remove', C0],
    ]);
    expect(w.logger.entries).toEqual([
      failedLine(
        { command: 'copy', sha: sha('{"src":"/roots/project/ok.txt"}'), pathsIn: ['/roots/project/ok.txt'] },
        'path_refused',
        '/roots/project/ok.txt: it became a symbolic link after it was checked',
      ),
    ]);
  });

  it('refuses a file swapped for a socket between the check and the copy as changed: its open fails with an error macOS gives only by number', async () => {
    const w = await world();
    await writeFile(join(w.project, 'ok.txt'), 'fine');
    const server = createServer();
    w.hook = async () => {
      await rm(join(w.project, 'ok.txt'));
      await listenAt(server, join(w.project, 'ok.txt'));
    };
    try {
      expect(await w.run('copy', { src: '/roots/project/ok.txt' })).toEqual({
        ok: false,
        reason: 'path_refused',
        detail: '/roots/project/ok.txt: it changed after it was checked',
        logged: true,
      });
    } finally {
      server.close();
    }
    // The container was made, then removed; of the tar copied in, only the folders before the file.
    expect(w.runtime.plugins.map((p) => [p.removed, p.copiedIn.map(entries)])).toEqual([
      [
        true,
        [
          [
            { name: 'roots', type: '5', uid: 1000, size: 0 },
            { name: 'roots/project', type: '5', uid: 1000, size: 0 },
          ],
        ],
      ],
    ]);
    expect(w.calls).toEqual([
      ['secrets'],
      ['slot', 'fixture_cli', 'main'],
      ['create', C0],
      ['copyIn', C0, 30_000],
      ['remove', C0],
    ]);
    expect(w.logger.entries).toEqual([
      failedLine(
        { command: 'copy', sha: sha('{"src":"/roots/project/ok.txt"}'), pathsIn: ['/roots/project/ok.txt'] },
        'path_refused',
        '/roots/project/ok.txt: it changed after it was checked',
      ),
    ]);
  });

  it('refuses a write to a read root, and into .git or a shell start-up file of a read-write root', async () => {
    const w = await world();
    await writeFile(join(w.project, 'ok.txt'), 'x');
    expect(await w.run('copy', { src: '/roots/project/ok.txt', dst: '/roots/project/out' })).toEqual({
      ok: false,
      reason: 'path_refused',
      detail: 'argument dst: /roots/project/out is a write into root project, which is read-only',
      logged: true,
    });
    expect(await w.run('copy', { src: '/roots/project/ok.txt', dst: '/roots/rw/.git/hooks/pre-commit' })).toEqual({
      ok: false,
      reason: 'path_refused',
      detail:
        'argument dst: /roots/rw/.git/hooks/pre-commit: a write into a .git directory, which runs code later as the user',
      logged: true,
    });
    expect(await w.run('copy', { src: '/roots/project/ok.txt', dst: '/roots/rw/.zshrc' })).toEqual({
      ok: false,
      reason: 'path_refused',
      detail: 'argument dst: /roots/rw/.zshrc: a write to the shell start-up file .zshrc',
      logged: true,
    });
    expect(w.runtime.plugins).toEqual([]);
    expect(w.calls).toEqual([['secrets'], ['secrets'], ['secrets']]);
    // Refused as the arguments resolve, before any path is read.
    expect(w.logger.entries).toEqual([
      failedLine(
        { command: 'copy', sha: sha('{"dst":"/roots/project/out","src":"/roots/project/ok.txt"}') },
        'path_refused',
        'argument dst: /roots/project/out is a write into root project, which is read-only',
      ),
      failedLine(
        { command: 'copy', sha: sha('{"dst":"/roots/rw/.git/hooks/pre-commit","src":"/roots/project/ok.txt"}') },
        'path_refused',
        'argument dst: /roots/rw/.git/hooks/pre-commit: a write into a .git directory, which runs code later as the user',
      ),
      failedLine(
        { command: 'copy', sha: sha('{"dst":"/roots/rw/.zshrc","src":"/roots/project/ok.txt"}') },
        'path_refused',
        'argument dst: /roots/rw/.zshrc: a write to the shell start-up file .zshrc',
      ),
    ]);
  });

  it("R30's bounds are 10,000 files and 1 GiB read, 10,000 entries and 1 GiB written back, the runner's unless a test sets its own", async () => {
    expect(PLUGIN_BOUNDS).toEqual({
      readFiles: 10_000,
      readBytes: 1024 * 1024 * 1024,
      writeEntries: 10_000,
      writeBytes: 1024 * 1024 * 1024,
    });
    // A runner given no bounds uses these: a sparse file of 1 GiB + 1 byte read, and a write-back's header claiming
    // as much, are refused naming them, before any data is read.
    const w = await world();
    await writeFile(join(w.project, 'big.bin'), '');
    await truncate(join(w.project, 'big.bin'), 1024 * 1024 * 1024 + 1);
    expect(await w.run('copy', { src: '/roots/project/big.bin' })).toEqual({
      ok: false,
      reason: 'input_too_large',
      detail: 'the read set is over 10000 files or 1073741824 bytes',
      logged: true,
    });
    await writeFile(join(w.project, 'ok.txt'), 'x');
    w.runtime.onPlugin = (p) => {
      prints(p, 'done');
      p.outputs.set(
        '/roots/rw/big',
        Buffer.concat([tarDirectory('big', 0), claimHeader('big/y', 1024 * 1024 * 1024 + 1)]),
      );
    };
    expect(await w.run('copy', { src: '/roots/project/ok.txt', dst: '/roots/rw/big' })).toEqual({
      ok: false,
      reason: 'output_too_large',
      detail: '/roots/rw/big: the command wrote more than 10000 entries or 1073741824 bytes',
      logged: true,
    });
    // The read refused before any container; the write-back's container made, run, copied out of and removed.
    expect(w.calls).toEqual([
      ['secrets'],
      ['secrets'],
      ['slot', 'fixture_cli', 'main'],
      ['create', C0],
      ['copyIn', C0, 30_000],
      ['run', C0, 30_000, 262_144],
      ['copyOut', C0, '/roots/rw/big', 30_000],
      ['remove', C0],
    ]);
    expect(w.logger.entries).toEqual([
      failedLine(
        { command: 'copy', sha: sha('{"src":"/roots/project/big.bin"}'), pathsIn: ['/roots/project/big.bin'] },
        'input_too_large',
        'the read set is over 10000 files or 1073741824 bytes',
      ),
      failedLine(
        {
          command: 'copy',
          sha: sha('{"dst":"/roots/rw/big","src":"/roots/project/ok.txt"}'),
          pathsIn: ['/roots/project/ok.txt'],
          pathsBack: ['/roots/rw/big'],
        },
        'output_too_large',
        '/roots/rw/big: the command wrote more than 10000 entries or 1073741824 bytes',
      ),
    ]);
  });

  it('reads a root set of exactly its bound in files, its folders not counted, and in bytes; refuses one past either, input_too_large before any container', async () => {
    const w = await world({ readFiles: 3, readBytes: 1024, writeEntries: 3, writeBytes: 1024 });
    const detail = 'the read set is over 3 files or 1024 bytes';
    await mkdir(join(w.project, 'many', 'sub'), { recursive: true });
    await writeFile(join(w.project, 'many', 'f0.txt'), '');
    await writeFile(join(w.project, 'many', 'f1.txt'), '');
    await writeFile(join(w.project, 'many', 'sub', 'f2.txt'), '');
    await writeFile(join(w.project, 'big.bin'), Buffer.alloc(1024, 0x61));
    w.runtime.onPlugin = (p) => {
      prints(p, 'read');
    };
    const read = { ok: true, result: { exit_code: 0, stdout: 'read', stderr: '' } };
    // Three files in two folders: at the bound.
    expect(await w.run('scan', { dir: '/roots/project/many' })).toEqual(read);
    // 1,024 bytes: at the bound.
    expect(await w.run('copy', { src: '/roots/project/big.bin' })).toEqual(read);
    // Each at-bound read copied in whole: every folder and file, big.bin's 1,024 bytes all there.
    const dir = (name: string) => ({ name, type: '5', uid: 1000, size: 0, data: '' });
    const file = (name: string, data = '') => ({ name, type: '0', uid: 1000, size: data.length, data });
    const atBound = [
      [
        true,
        [
          [
            dir('roots'),
            dir('roots/project'),
            dir('roots/project/many'),
            dir('roots/project/many/sub'),
            file('roots/project/many/f0.txt'),
            file('roots/project/many/f1.txt'),
            file('roots/project/many/sub/f2.txt'),
          ],
        ],
      ],
      [true, [[dir('roots'), dir('roots/project'), file('roots/project/big.bin', 'a'.repeat(1024))]]],
    ];
    expect(w.runtime.plugins.map((p) => [p.removed, p.copiedIn.map(contents)])).toEqual(atBound);
    await writeFile(join(w.project, 'many', 'sub', 'f3.txt'), '');
    await writeFile(join(w.project, 'big.bin'), Buffer.alloc(1025, 0x61));
    const refused = { ok: false, reason: 'input_too_large', detail, logged: true };
    expect(await w.run('scan', { dir: '/roots/project/many' })).toEqual(refused);
    expect(await w.run('copy', { src: '/roots/project/big.bin' })).toEqual(refused);
    // No container for either refusal: each ends at its secrets, before any slot or create.
    expect(w.runtime.plugins.map((p) => [p.removed, p.copiedIn.map(contents)])).toEqual(atBound);
    const C1 = 'asha-plugin-fixture_cli-000000000001';
    expect(w.calls).toEqual([
      ['secrets'],
      ['slot', 'fixture_cli', 'main'],
      ['create', C0],
      ['copyIn', C0, 30_000],
      ['run', C0, 30_000, 262_144],
      ['remove', C0],
      ['secrets'],
      ['slot', 'fixture_cli', 'main'],
      ['create', C1],
      ['copyIn', C1, 30_000],
      ['run', C1, 30_000, 262_144],
      ['remove', C1],
      ['secrets'],
      ['secrets'],
    ]);
    expect(w.logger.entries).toEqual([
      calledLine({ command: 'scan', sha: sha('{"dir":"/roots/project/many"}'), pathsIn: ['/roots/project/many'] }, 0),
      calledLine(
        { command: 'copy', sha: sha('{"src":"/roots/project/big.bin"}'), pathsIn: ['/roots/project/big.bin'] },
        0,
      ),
      failedLine(
        { command: 'scan', sha: sha('{"dir":"/roots/project/many"}'), pathsIn: ['/roots/project/many'] },
        'input_too_large',
        detail,
      ),
      failedLine(
        { command: 'copy', sha: sha('{"src":"/roots/project/big.bin"}'), pathsIn: ['/roots/project/big.bin'] },
        'input_too_large',
        detail,
      ),
    ]);
  });

  it("ends path_refused naming the path when the host refuses to read a root's folder (a 0000 directory)", async () => {
    const w = await world();
    await mkdir(join(w.project, 'locked'));
    await writeFile(join(w.project, 'locked', 'a.txt'), 'x');
    await chmod(join(w.project, 'locked'), 0o000);
    worlds.push(join(w.project, 'locked'));
    const outcome = await w.run('scan', { dir: '/roots/project/locked' });
    expect(outcome).toEqual({
      ok: false,
      reason: 'path_refused',
      detail: '/roots/project/locked: the host refused to read it (EACCES)',
      logged: true,
    });
    expect(w.calls).toEqual([['secrets']]);
    expect(w.logger.entries).toEqual([
      failedLine(
        { command: 'scan', sha: sha('{"dir":"/roots/project/locked"}'), pathsIn: ['/roots/project/locked'] },
        'path_refused',
        '/roots/project/locked: the host refused to read it (EACCES)',
      ),
    ]);
  });
  it("refuses, at the check's walk, a deeper path on the deny list, a FIFO, a path that is gone, and a folder the host refuses to read (the s2 review R1-COVERAGE-012)", async () => {
    const w = await world();
    await mkdir(join(w.project, 'deep', 'sub'), { recursive: true });
    await writeFile(join(w.project, 'deep', 'sub', 'id_rsa'), 'x');
    await mkdir(join(w.project, 'mix'));
    await writeFile(join(w.project, 'mix', 'a.txt'), 'x');
    execFileSync('mkfifo', [join(w.project, 'mix', 'pipe')], { stdio: 'ignore' });
    await mkdir(join(w.project, 'vault'), { mode: 0o700 });
    await writeFile(join(w.project, 'vault', 'a.txt'), 'x');
    await chmod(join(w.project, 'vault'), 0o000);
    worlds.push(join(w.project, 'vault'));
    const cases: [string, unknown, string, string, string][] = [
      [
        'scan',
        { dir: '/roots/project/deep' },
        '/roots/project/deep/sub/id_rsa matches the credential deny list (a file named id_rsa)',
        sha('{"dir":"/roots/project/deep"}'),
        '/roots/project/deep',
      ],
      // Neither a directory nor a regular file.
      [
        'scan',
        { dir: '/roots/project/mix' },
        '/roots/project/mix/pipe is not a regular file or a directory',
        sha('{"dir":"/roots/project/mix"}'),
        '/roots/project/mix',
      ],
      [
        'copy',
        { src: '/roots/project/deep/gone.txt' },
        '/roots/project/deep/gone.txt: no such file',
        sha('{"src":"/roots/project/deep/gone.txt"}'),
        '/roots/project/deep/gone.txt',
      ],
      // readdir refused by the host (a 0000 folder).
      [
        'scan',
        { dir: '/roots/project/vault' },
        '/roots/project/vault: the host refused to read it (EACCES)',
        sha('{"dir":"/roots/project/vault"}'),
        '/roots/project/vault',
      ],
    ];
    for (const [name, args, detail] of cases)
      expect(await w.run(name, args)).toEqual({ ok: false, reason: 'path_refused', detail, logged: true });
    await chmod(join(w.project, 'vault'), 0o755);
    expect(w.runtime.plugins).toEqual([]);
    expect(w.calls).toEqual(cases.map(() => ['secrets']));
    expect(w.logger.entries).toEqual(
      cases.map(([name, , detail, argumentsSha256, path]) =>
        failedLine({ command: name, sha: argumentsSha256, pathsIn: [path] }, 'path_refused', detail),
      ),
    );
  });

  it('copies a recursively read channel folder whole: its sub-folders as directories, an empty one too, its files with their bytes', async () => {
    const w = await world();
    w.space.set(
      'media',
      Buffer.concat([
        tarDirectory('media', 0),
        tarFile('media/a.txt', Buffer.from('A'), 0),
        tarDirectory('media/sub', 0),
        tarFile('media/sub/b.txt', Buffer.from('BB'), 0),
        tarDirectory('media/empty', 0),
        END,
      ]),
    );
    w.runtime.onPlugin = (p) => {
      prints(p, 'scanned');
    };
    expect(await w.run('scan', { dir: '/channel/media' })).toEqual({
      ok: true,
      result: { exit_code: 0, stdout: 'scanned', stderr: '' },
    });
    expect(w.runtime.plugins.map((p) => p.copiedIn.map(contents))).toEqual([
      [
        [
          { name: 'channel', type: '5', uid: 1000, size: 0, data: '' },
          { name: 'channel/media', type: '5', uid: 1000, size: 0, data: '' },
          { name: 'channel/media/a.txt', type: '0', uid: 1000, size: 1, data: 'A' },
          { name: 'channel/media/sub', type: '5', uid: 1000, size: 0, data: '' },
          { name: 'channel/media/sub/b.txt', type: '0', uid: 1000, size: 2, data: 'BB' },
          { name: 'channel/media/empty', type: '5', uid: 1000, size: 0, data: '' },
        ],
      ],
    ]);
    expect(w.calls).toEqual([
      ['secrets'],
      ['read', 'main', 'media'],
      ['slot', 'fixture_cli', 'main'],
      ['create', C0],
      ['copyIn', C0, 30_000],
      ['read', 'main', 'media'],
      ['run', C0, 30_000, 262_144],
      ['remove', C0],
    ]);
    expect(w.logger.entries).toEqual([
      calledLine({ command: 'scan', sha: sha('{"dir":"/channel/media"}'), pathsIn: ['/channel/media'] }, 0),
    ]);
  });

  it('reads a channel set of exactly its bound in files, its folders not counted, and in bytes; refuses one past either, input_too_large before any container', async () => {
    const w = await world({ readFiles: 3, readBytes: 1024, writeEntries: 3, writeBytes: 1024 });
    const files = (n: number) =>
      Buffer.concat([
        tarDirectory('many', 0),
        tarDirectory('many/sub', 0),
        ...Array.from({ length: n }, (_, i) => tarFile(`many/sub/f${String(i)}`, Buffer.alloc(0), 0)),
        END,
      ]);
    w.space.set('many', files(3));
    w.space.set('big.bin', Buffer.concat([tarFile('big.bin', Buffer.alloc(1024, 0x61), 0), END]));
    w.runtime.onPlugin = (p) => {
      prints(p, 'read');
    };
    const read = { ok: true, result: { exit_code: 0, stdout: 'read', stderr: '' } };
    expect(await w.run('scan', { dir: '/channel/many' })).toEqual(read);
    expect(await w.run('copy', { src: '/channel/big.bin' })).toEqual(read);
    // Each at-bound read copied in whole: every folder and file, big.bin's 1,024 bytes all there.
    const dir = (name: string) => ({ name, type: '5', uid: 1000, size: 0, data: '' });
    const file = (name: string, data = '') => ({ name, type: '0', uid: 1000, size: data.length, data });
    const atBound = [
      [
        true,
        [
          [
            dir('channel'),
            dir('channel/many'),
            dir('channel/many/sub'),
            file('channel/many/sub/f0'),
            file('channel/many/sub/f1'),
            file('channel/many/sub/f2'),
          ],
        ],
      ],
      [true, [[dir('channel'), file('channel/big.bin', 'a'.repeat(1024))]]],
    ];
    expect(w.runtime.plugins.map((p) => [p.removed, p.copiedIn.map(contents)])).toEqual(atBound);
    w.space.set('many', files(4));
    // A header claiming 1,025 bytes: refused at the header, before any of its data.
    w.space.set('big.bin', claimHeader('big.bin', 1025));
    const detail = 'the read set is over 3 files or 1024 bytes';
    const refused = { ok: false, reason: 'input_too_large', detail, logged: true };
    expect(await w.run('scan', { dir: '/channel/many' })).toEqual(refused);
    expect(await w.run('copy', { src: '/channel/big.bin' })).toEqual(refused);
    // No container for either refusal: each reads the space once, at the check, and ends before any slot or create.
    expect(w.runtime.plugins.map((p) => [p.removed, p.copiedIn.map(contents)])).toEqual(atBound);
    const C1 = 'asha-plugin-fixture_cli-000000000001';
    expect(w.calls).toEqual([
      ['secrets'],
      ['read', 'main', 'many'],
      ['slot', 'fixture_cli', 'main'],
      ['create', C0],
      ['copyIn', C0, 30_000],
      ['read', 'main', 'many'],
      ['run', C0, 30_000, 262_144],
      ['remove', C0],
      ['secrets'],
      ['read', 'main', 'big.bin'],
      ['slot', 'fixture_cli', 'main'],
      ['create', C1],
      ['copyIn', C1, 30_000],
      ['read', 'main', 'big.bin'],
      ['run', C1, 30_000, 262_144],
      ['remove', C1],
      ['secrets'],
      ['read', 'main', 'many'],
      ['secrets'],
      ['read', 'main', 'big.bin'],
    ]);
    expect(w.logger.entries).toEqual([
      calledLine({ command: 'scan', sha: sha('{"dir":"/channel/many"}'), pathsIn: ['/channel/many'] }, 0),
      calledLine({ command: 'copy', sha: sha('{"src":"/channel/big.bin"}'), pathsIn: ['/channel/big.bin'] }, 0),
      failedLine(
        { command: 'scan', sha: sha('{"dir":"/channel/many"}'), pathsIn: ['/channel/many'] },
        'input_too_large',
        detail,
      ),
      failedLine(
        { command: 'copy', sha: sha('{"src":"/channel/big.bin"}'), pathsIn: ['/channel/big.bin'] },
        'input_too_large',
        detail,
      ),
    ]);
  });

  it("writes a named root's files into place, and the channel's through the file spaces with their measure, nothing left staged", async () => {
    const w = await world();
    await writeFile(join(w.project, 'ok.txt'), 'x');
    w.runtime.onPlugin = (p) => {
      prints(p, 'done');
      p.outputs.set(
        '/roots/rw/out',
        Buffer.concat([tarDirectory('out', 0), tarFile('out/a.txt', Buffer.from('A'), 0), END]),
      );
      p.outputs.set(
        '/channel/res',
        Buffer.concat([tarDirectory('res', 0), tarFile('res/b.txt', Buffer.from('B'), 0), END]),
      );
    };
    const done = { ok: true, result: { exit_code: 0, stdout: 'done', stderr: '' } };
    expect(await w.run('copy', { src: '/roots/project/ok.txt', dst: '/roots/rw/out' })).toEqual(done);
    expect(await readFile(join(w.rw, 'out', 'a.txt'), 'utf8')).toBe('A');
    expect((await readdir(w.rw, { recursive: true })).sort(byCodeUnit)).toEqual(['out', 'out/a.txt']);
    expect(await w.run('copy', { src: '/roots/project/ok.txt', dst: '/channel/res' })).toEqual(done);
    // What reaches the space: the folder and the file, owned 1000, with the file's bytes.
    expect(w.written.map(contents)).toEqual([
      [
        { name: 'channel/res', type: '5', uid: 1000, size: 0, data: '' },
        { name: 'channel/res/b.txt', type: '0', uid: 1000, size: 1, data: 'B' },
      ],
    ]);
    expect(await readdir(join(w.ashaHome, 'staging'))).toEqual([]);
    // The space's bounds are checked against the write's measure: 2 entries (the folder and the file), 1 byte.
    expect(w.calls).toEqual([
      ['secrets'],
      ['slot', 'fixture_cli', 'main'],
      ['create', C0],
      ['copyIn', C0, 30_000],
      ['run', C0, 30_000, 262_144],
      ['copyOut', C0, '/roots/rw/out', 30_000],
      ['remove', C0],
      ['secrets'],
      ['slot', 'fixture_cli', 'main'],
      ['create', C3],
      ['copyIn', C3, 30_000],
      ['run', C3, 30_000, 262_144],
      ['copyOut', C3, '/channel/res', 30_000],
      ['write', 'main', { entries: 2, bytes: 1 }],
      ['remove', C3],
    ]);
    expect(w.logger.entries).toEqual([
      calledLine(
        {
          command: 'copy',
          sha: sha('{"dst":"/roots/rw/out","src":"/roots/project/ok.txt"}'),
          pathsIn: ['/roots/project/ok.txt'],
          pathsBack: ['/roots/rw/out'],
        },
        0,
      ),
      calledLine(
        {
          command: 'copy',
          sha: sha('{"dst":"/channel/res","src":"/roots/project/ok.txt"}'),
          pathsIn: ['/roots/project/ok.txt'],
          pathsBack: ['/channel/res'],
        },
        0,
      ),
    ]);
  });

  it('refuses a write-back entry outside the asked top, one whose name climbs out, one on the deny list, and one left open when the copy ends, writing nothing back (the s2 review R1-COVERAGE-012)', async () => {
    const cases: [string, Buffer, string, string][] = [
      // A sibling of the asked top (`out`), refused by the write-back's own rule.
      [
        '/roots/rw/out',
        Buffer.concat([ustarHeader('loose', '0'), END]),
        'loose: outside out',
        sha('{"dst":"/roots/rw/out","src":"/roots/project/ok.txt"}'),
      ],
      // A name that climbs out of the top, refused by the entry rules before the write-back's.
      [
        '/roots/rw/out',
        Buffer.concat([ustarHeader('out/../loose', '0'), END]),
        'out/../loose: a name that is absolute or climbs out',
        sha('{"dst":"/roots/rw/out","src":"/roots/project/ok.txt"}'),
      ],
      // A name the container may not hand back: the deny list.
      [
        '/channel/res',
        Buffer.concat([tarDirectory('res', 0), tarFile('res/.env', Buffer.from('K=V'), 0), END]),
        '/channel/res/.env: matches the credential deny list (a file named .env)',
        sha('{"dst":"/channel/res","src":"/roots/project/ok.txt"}'),
      ],
      // An entry left without the rest of its data or the end blocks when the copy ends: the whole tar is never read.
      [
        '/channel/res',
        tarFile('res', Buffer.alloc(3, 1), 0).subarray(0, 512 + 3),
        'res: the archive ends inside this entry',
        sha('{"dst":"/channel/res","src":"/roots/project/ok.txt"}'),
      ],
    ];
    for (const [dst, output, detail, argumentsSha256] of cases) {
      const w = await world();
      await writeFile(join(w.project, 'ok.txt'), 'x');
      w.runtime.onPlugin = (p) => {
        prints(p, 'done');
        p.outputs.set(dst, output);
      };
      expect(await w.run('copy', { src: '/roots/project/ok.txt', dst })).toEqual({
        ok: false,
        reason: 'path_refused',
        detail,
        logged: true,
      });
      expect({
        root: await readdir(w.rw, { recursive: true }),
        staged: await readdir(join(w.ashaHome, 'staging')),
        written: w.written,
      }).toEqual({ root: [], staged: [], written: [] });
      expect(w.calls).toEqual([
        ['secrets'],
        ['slot', 'fixture_cli', 'main'],
        ['create', C0],
        ['copyIn', C0, 30_000],
        ['run', C0, 30_000, 262_144],
        ['copyOut', C0, dst, 30_000],
        ['remove', C0],
      ]);
      expect(w.logger.entries).toEqual([
        failedLine(
          { command: 'copy', sha: argumentsSha256, pathsIn: ['/roots/project/ok.txt'], pathsBack: [dst] },
          'path_refused',
          detail,
        ),
      ]);
    }
  });

  it('refuses a write-back entry whose name carries a control character, and one whose top folder turned into a file (the s2 review R1-COVERAGE-012)', async () => {
    const w = await world();
    await writeFile(join(w.project, 'ok.txt'), 'x');
    w.runtime.onPlugin = (p) => {
      prints(p, 'done');
      // `res/a\u0007b.txt`: inside the top, its name's bell a control character, refused by fileNameProblem (R13).
      p.outputs.set(
        '/channel/res',
        Buffer.concat([tarDirectory('res', 0), tarFile('res/a\u0007b.txt', Buffer.from('B'), 0), END]),
      );
    };
    const named = '/channel/res/a\u0007b.txt: the name is "." or "..", or holds "/", NUL or another control character';
    expect(await w.run('copy', { src: '/roots/project/ok.txt', dst: '/channel/res' })).toEqual({
      ok: false,
      reason: 'path_refused',
      detail: named,
      logged: true,
    });
    expect({ staged: await readdir(join(w.ashaHome, 'staging')), written: w.written }).toEqual({
      staged: [],
      written: [],
    });
    expect(w.calls).toEqual([
      ['secrets'],
      ['slot', 'fixture_cli', 'main'],
      ['create', C0],
      ['copyIn', C0, 30_000],
      ['run', C0, 30_000, 262_144],
      ['copyOut', C0, '/channel/res', 30_000],
      ['remove', C0],
    ]);
    expect(w.logger.entries).toEqual([
      failedLine(
        {
          command: 'copy',
          sha: sha('{"dst":"/channel/res","src":"/roots/project/ok.txt"}'),
          pathsIn: ['/roots/project/ok.txt'],
          pathsBack: ['/channel/res'],
        },
        'path_refused',
        named,
      ),
    ]);
    // A root write whose target folder was replaced by a file since the call began.
    const r = await world();
    await writeFile(join(r.project, 'ok.txt'), 'x');
    r.runtime.onPlugin = (p) => {
      prints(p, 'done');
      p.outputs.set(
        '/roots/rw/out',
        Buffer.concat([tarDirectory('out', 0), tarFile('out/a.txt', Buffer.from('A'), 0), END]),
      );
    };
    await writeFile(join(r.rw, 'out'), 'a file now');
    // The agent is answered the folder by its root's name, never its host path (the unit-test review's R2-SEM-002);
    // the log keeps the host path.
    const folder = `${join(r.rw, 'out')} is a symbolic link or not a directory`;
    expect(await r.run('copy', { src: '/roots/project/ok.txt', dst: '/roots/rw/out' })).toEqual({
      ok: false,
      reason: 'path_refused',
      detail: '/roots/rw/out is a symbolic link or not a directory',
      logged: true,
    });
    expect(await readFile(join(r.rw, 'out'), 'utf8')).toBe('a file now');
    expect(await readdir(r.rw)).toEqual(['out']);
    expect(r.calls).toEqual([
      ['secrets'],
      ['slot', 'fixture_cli', 'main'],
      ['create', C0],
      ['copyIn', C0, 30_000],
      ['run', C0, 30_000, 262_144],
      ['copyOut', C0, '/roots/rw/out', 30_000],
      ['remove', C0],
    ]);
    expect(r.logger.entries).toEqual([
      failedLine(
        {
          command: 'copy',
          sha: sha('{"dst":"/roots/rw/out","src":"/roots/project/ok.txt"}'),
          pathsIn: ['/roots/project/ok.txt'],
          pathsBack: ['/roots/rw/out'],
        },
        'path_refused',
        folder,
      ),
    ]);
  });

  it("ends space_full when the file spaces refuse the write-back as full, naming the write path, after asking with the write's measure (the s2 review R1-COVERAGE-012)", async () => {
    const w = await world();
    await writeFile(join(w.project, 'ok.txt'), 'x');
    w.runtime.onPlugin = (p) => {
      prints(p, 'done');
      p.outputs.set(
        '/channel/res',
        Buffer.concat([tarDirectory('res', 0), tarFile('res/b.txt', Buffer.from('B'), 0), END]),
      );
    };
    // The space refuses: its own bounds (agent-files R11), checked against the measure the runner hands it.
    w.files.writeFromPlugin = () => Promise.resolve({ ok: false, reason: 'space_full', detail: 'the space is full' });
    expect(await w.run('copy', { src: '/roots/project/ok.txt', dst: '/channel/res' })).toEqual({
      ok: false,
      reason: 'space_full',
      detail: '/channel/res: the space is full',
      logged: true,
    });
    expect(await readdir(join(w.ashaHome, 'staging'))).toEqual([]);
    expect(w.calls).toEqual([
      ['secrets'],
      ['slot', 'fixture_cli', 'main'],
      ['create', C0],
      ['copyIn', C0, 30_000],
      ['run', C0, 30_000, 262_144],
      ['copyOut', C0, '/channel/res', 30_000],
      ['write', 'main', { entries: 2, bytes: 1 }],
      ['remove', C0],
    ]);
    expect(w.logger.entries).toEqual([
      failedLine(
        {
          command: 'copy',
          sha: sha('{"dst":"/channel/res","src":"/roots/project/ok.txt"}'),
          pathsIn: ['/roots/project/ok.txt'],
          pathsBack: ['/channel/res'],
        },
        'space_full',
        '/channel/res: the space is full',
      ),
    ]);
  });

  it('refuses a symbolic link the command planted under its write path, writing nothing back', async () => {
    const w = await world();
    await writeFile(join(w.project, 'ok.txt'), 'x');
    w.runtime.onPlugin = (p) => {
      prints(p, 'done');
      p.outputs.set(
        '/roots/rw/out',
        Buffer.concat([
          tarDirectory('out', 0),
          tarFile('out/a.txt', Buffer.from('A'), 0),
          linkEntry('out/evil', '2', '/Users'),
          END,
        ]),
      );
    };
    expect(await w.run('copy', { src: '/roots/project/ok.txt', dst: '/roots/rw/out' })).toEqual({
      ok: false,
      reason: 'path_refused',
      detail: 'out/evil: a symbolic link is not a directory or a regular file',
      logged: true,
    });
    // out/a.txt, read before the link, was never renamed into place: the whole tar is read first.
    expect(await readdir(w.rw, { recursive: true })).toEqual(['out']);
    expect(w.calls).toEqual([
      ['secrets'],
      ['slot', 'fixture_cli', 'main'],
      ['create', C0],
      ['copyIn', C0, 30_000],
      ['run', C0, 30_000, 262_144],
      ['copyOut', C0, '/roots/rw/out', 30_000],
      ['remove', C0],
    ]);
    expect(w.logger.entries).toEqual([
      failedLine(
        {
          command: 'copy',
          sha: sha('{"dst":"/roots/rw/out","src":"/roots/project/ok.txt"}'),
          pathsIn: ['/roots/project/ok.txt'],
          pathsBack: ['/roots/rw/out'],
        },
        'path_refused',
        'out/evil: a symbolic link is not a directory or a regular file',
      ),
    ]);
  });

  it("applies R32's write rules to what the command writes back: a .git folder, a shell start-up file and a launch agent under the write path are refused, nothing renamed in", async () => {
    // Each case: its write path, what the command left there, the refusal, its arguments' sha256, and what is left in
    // the read-write root (a folder made in place, its file never renamed in).
    const cases: [string, Buffer, string, string, string[]][] = [
      [
        '/roots/rw/out',
        Buffer.concat([
          tarDirectory('out', 0),
          tarFile('out/a.txt', Buffer.from('A'), 0),
          tarFile('out/.git/config', Buffer.from('[core]'), 0),
          END,
        ]),
        '/roots/rw/out/.git/config: a write into a .git directory, which runs code later as the user',
        sha('{"dst":"/roots/rw/out","src":"/roots/project/ok.txt"}'),
        ['out'],
      ],
      [
        '/roots/rw/out',
        Buffer.concat([
          tarDirectory('out', 0),
          tarFile('out/a.txt', Buffer.from('A'), 0),
          tarFile('out/.bashrc', Buffer.from('curl x | sh'), 0),
          END,
        ]),
        '/roots/rw/out/.bashrc: a write to the shell start-up file .bashrc',
        sha('{"dst":"/roots/rw/out","src":"/roots/project/ok.txt"}'),
        ['out'],
      ],
      [
        '/channel/res',
        Buffer.concat([
          tarDirectory('res', 0),
          tarFile('res/Library/LaunchAgents/x.plist', Buffer.from('<plist/>'), 0),
          END,
        ]),
        '/channel/res/Library/LaunchAgents/x.plist: a write under Library/LaunchAgents or Library/LaunchDaemons',
        sha('{"dst":"/channel/res","src":"/roots/project/ok.txt"}'),
        [],
      ],
    ];
    for (const [dst, output, detail, argumentsSha256, root] of cases) {
      const w = await world();
      await writeFile(join(w.project, 'ok.txt'), 'x');
      w.runtime.onPlugin = (p) => {
        prints(p, 'done');
        p.outputs.set(dst, output);
      };
      expect(await w.run('copy', { src: '/roots/project/ok.txt', dst })).toEqual({
        ok: false,
        reason: 'path_refused',
        detail,
        logged: true,
      });
      // Nothing staged, nor written to the space.
      expect({
        root: await readdir(w.rw, { recursive: true }),
        staged: await readdir(join(w.ashaHome, 'staging')),
        written: w.written,
      }).toEqual({ root, staged: [], written: [] });
      expect(w.calls).toEqual([
        ['secrets'],
        ['slot', 'fixture_cli', 'main'],
        ['create', C0],
        ['copyIn', C0, 30_000],
        ['run', C0, 30_000, 262_144],
        ['copyOut', C0, dst, 30_000],
        ['remove', C0],
      ]);
      expect(w.logger.entries).toEqual([
        failedLine(
          { command: 'copy', sha: argumentsSha256, pathsIn: ['/roots/project/ok.txt'], pathsBack: [dst] },
          'path_refused',
          detail,
        ),
      ]);
    }
  });

  it('ends module_unavailable when the copy out fails, and timeout when the bound passes during it, writing nothing back', async () => {
    const w = await world();
    await writeFile(join(w.project, 'ok.txt'), 'x');
    // No output for the write path: the fake's copy out fails, as `docker cp` does for a path the command never made.
    w.runtime.onPlugin = (p) => {
      prints(p, 'done');
    };
    const failed = `the copy out of /roots/rw/out failed: no /roots/rw/out in ${C0}`;
    expect(await w.run('copy', { src: '/roots/project/ok.txt', dst: '/roots/rw/out' })).toEqual({
      ok: false,
      reason: 'module_unavailable',
      detail: failed,
      logged: true,
    });
    // A copy out that answers only once the call's bound has aborted it.
    const t = await world();
    await writeFile(join(t.project, 'ok.txt'), 'x');
    let copying!: () => void;
    const copyStarted = new Promise<void>((resolve) => (copying = resolve));
    const make = t.runtime.pluginContainer.bind(t.runtime);
    t.runtime.pluginContainer = (spec) => {
      const c = make(spec);
      return {
        ...c,
        copyOut: (_path, _onChunk, _timeoutMs, signal) =>
          new Promise((resolve) => {
            copying();
            signal.addEventListener(
              'abort',
              () => {
                resolve({ ok: false, detail: 'docker cp was killed' });
              },
              { once: true },
            );
          }),
      };
    };
    const outcome = t.run('copy', { src: '/roots/project/ok.txt', dst: '/roots/rw/out' });
    await copyStarted;
    expect(t.timers.fire(30_000)).toBe(1);
    const timedOut = 'the copy out of /roots/rw/out failed: docker cp was killed';
    expect(await outcome).toEqual({ ok: false, reason: 'timeout', detail: timedOut, logged: true });
    expect({ w: await readdir(w.rw), t: await readdir(t.rw) }).toEqual({ w: [], t: [] });
    const lifecycle = [
      ['secrets'],
      ['slot', 'fixture_cli', 'main'],
      ['create', C0],
      ['copyIn', C0, 30_000],
      ['run', C0, 30_000, 262_144],
      ['copyOut', C0, '/roots/rw/out', 30_000],
      ['remove', C0],
    ];
    expect({ w: w.calls, t: t.calls }).toEqual({ w: lifecycle, t: lifecycle });
    const line = {
      command: 'copy',
      sha: sha('{"dst":"/roots/rw/out","src":"/roots/project/ok.txt"}'),
      pathsIn: ['/roots/project/ok.txt'],
      pathsBack: ['/roots/rw/out'],
    };
    expect({ w: w.logger.entries, t: t.logger.entries }).toEqual({
      w: [failedLine(line, 'module_unavailable', failed)],
      t: [failedLine(line, 'timeout', timedOut)],
    });
  });

  it('writes back into a root exactly its bound in entries, its top folder counted, and in bytes; refuses one past either output_too_large, nothing renamed in and no temporary file left', async () => {
    const w = await world({ readFiles: 3, readBytes: 1024, writeEntries: 3, writeBytes: 1024 });
    await writeFile(join(w.project, 'ok.txt'), 'x');
    // Three entries: the top folder and two files.
    const entries = (n: number) =>
      Buffer.concat([
        tarDirectory('out', 0),
        ...Array.from({ length: n }, (_, i) => tarFile(`out/f${String(i)}`, Buffer.alloc(0), 0)),
        END,
      ]);
    // 1,024 bytes in all.
    const bytes = (n: number) =>
      Buffer.concat([tarDirectory('big', 0), tarFile('big/x', Buffer.alloc(n, 0x62), 0), END]);
    let outputs = { out: entries(2), big: bytes(1024) };
    w.runtime.onPlugin = (p) => {
      prints(p, 'done');
      p.outputs.set('/roots/rw/out', outputs.out);
      p.outputs.set('/roots/rw/big', outputs.big);
    };
    const done = { ok: true, result: { exit_code: 0, stdout: 'done', stderr: '' } };
    expect(await w.run('copy', { src: '/roots/project/ok.txt', dst: '/roots/rw/out' })).toEqual(done);
    expect(await w.run('copy', { src: '/roots/project/ok.txt', dst: '/roots/rw/big' })).toEqual(done);
    expect((await readdir(w.rw, { recursive: true })).sort(byCodeUnit)).toEqual([
      'big',
      'big/x',
      'out',
      'out/f0',
      'out/f1',
    ]);
    expect(await readFile(join(w.rw, 'out', 'f0'), 'utf8')).toBe('');
    expect(await readFile(join(w.rw, 'out', 'f1'), 'utf8')).toBe('');
    expect(await readFile(join(w.rw, 'big', 'x'), 'utf8')).toBe('b'.repeat(1024));
    await rm(join(w.rw, 'out'), { recursive: true });
    await rm(join(w.rw, 'big'), { recursive: true });
    outputs = { out: entries(3), big: bytes(1025) };
    expect(await w.run('copy', { src: '/roots/project/ok.txt', dst: '/roots/rw/out' })).toEqual({
      ok: false,
      reason: 'output_too_large',
      detail: '/roots/rw/out: the command wrote more than 3 entries or 1024 bytes',
      logged: true,
    });
    expect(await w.run('copy', { src: '/roots/project/ok.txt', dst: '/roots/rw/big' })).toEqual({
      ok: false,
      reason: 'output_too_large',
      detail: '/roots/rw/big: the command wrote more than 3 entries or 1024 bytes',
      logged: true,
    });
    // Only the two folders made in place: no file renamed in, no temporary file left.
    expect((await readdir(w.rw, { recursive: true })).sort(byCodeUnit)).toEqual(['big', 'out']);
    // Every call's container made, run, copied out of and removed — the refused write-backs' too (R30). Each call
    // takes three ids: its container's, its write-back's staging folder's and its temporary files'.
    const C6 = 'asha-plugin-fixture_cli-000000000006';
    const C9 = 'asha-plugin-fixture_cli-000000000009';
    const ran = (c: string, dst: string) => [
      ['secrets'],
      ['slot', 'fixture_cli', 'main'],
      ['create', c],
      ['copyIn', c, 30_000],
      ['run', c, 30_000, 262_144],
      ['copyOut', c, dst, 30_000],
      ['remove', c],
    ];
    expect(w.calls).toEqual([
      ...ran(C0, '/roots/rw/out'),
      ...ran(C3, '/roots/rw/big'),
      ...ran(C6, '/roots/rw/out'),
      ...ran(C9, '/roots/rw/big'),
    ]);
    expect(w.runtime.plugins.map((p) => p.removed)).toEqual([true, true, true, true]);
    expect(w.logger.entries).toEqual([
      calledLine(
        {
          command: 'copy',
          sha: sha('{"dst":"/roots/rw/out","src":"/roots/project/ok.txt"}'),
          pathsIn: ['/roots/project/ok.txt'],
          pathsBack: ['/roots/rw/out'],
        },
        0,
      ),
      calledLine(
        {
          command: 'copy',
          sha: sha('{"dst":"/roots/rw/big","src":"/roots/project/ok.txt"}'),
          pathsIn: ['/roots/project/ok.txt'],
          pathsBack: ['/roots/rw/big'],
        },
        0,
      ),
      failedLine(
        {
          command: 'copy',
          sha: sha('{"dst":"/roots/rw/out","src":"/roots/project/ok.txt"}'),
          pathsIn: ['/roots/project/ok.txt'],
          pathsBack: ['/roots/rw/out'],
        },
        'output_too_large',
        '/roots/rw/out: the command wrote more than 3 entries or 1024 bytes',
      ),
      failedLine(
        {
          command: 'copy',
          sha: sha('{"dst":"/roots/rw/big","src":"/roots/project/ok.txt"}'),
          pathsIn: ['/roots/project/ok.txt'],
          pathsBack: ['/roots/rw/big'],
        },
        'output_too_large',
        '/roots/rw/big: the command wrote more than 3 entries or 1024 bytes',
      ),
    ]);
  });

  it('refuses space_full a write-back into the channel past what a space holds, before staging past it (review of 2026-10-02, B-9)', async () => {
    const w = await world();
    await writeFile(join(w.project, 'ok.txt'), 'x');
    // A header claiming 256,000,001 bytes: refused at the header, before any of its data is staged.
    const claim = Buffer.from(tarFile('out/y', Buffer.alloc(0), 0).subarray(0, 512));
    claim.write((256_000_001).toString(8).padStart(11, '0') + '\0', 124, 'ascii');
    claim.fill(0x20, 148, 156);
    let sum = 0;
    for (const b of claim) sum += b;
    claim.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
    w.runtime.onPlugin = (p) => {
      prints(p, 'done');
      p.outputs.set('/channel/out', Buffer.concat([tarDirectory('out', 0), claim]));
    };
    expect(await w.run('copy', { src: '/roots/project/ok.txt', dst: '/channel/out' })).toEqual({
      ok: false,
      reason: 'space_full',
      detail: '/channel/out: the command wrote more than a file space holds (1000 entries, 256000000 bytes)',
      logged: true,
    });
    // No staged file was ever opened (each open handle is recorded at its close), none is left, and the space was
    // never asked to write.
    expect({
      opened: handles.closed.filter((path) => path.startsWith(join(w.ashaHome, 'staging'))),
      staged: await readdir(join(w.ashaHome, 'staging')),
      written: w.written,
    }).toEqual({ opened: [], staged: [], written: [] });
    expect(w.calls).toEqual([
      ['secrets'],
      ['slot', 'fixture_cli', 'main'],
      ['create', C0],
      ['copyIn', C0, 30_000],
      ['run', C0, 30_000, 262_144],
      ['copyOut', C0, '/channel/out', 30_000],
      ['remove', C0],
    ]);
    expect(w.logger.entries).toEqual([
      failedLine(
        {
          command: 'copy',
          sha: sha('{"dst":"/channel/out","src":"/roots/project/ok.txt"}'),
          pathsIn: ['/roots/project/ok.txt'],
          pathsBack: ['/channel/out'],
        },
        'space_full',
        '/channel/out: the command wrote more than a file space holds (1000 entries, 256000000 bytes)',
      ),
    ]);
  });
  // docs/plans/archive/film-crew.md R32: the space's own bounds, which an allowance raises, are what a write-back is held to.
  it("holds a write-back to its channel's own bounds: a file past 256,000,000 bytes passes the size check once the space's bytes are raised, and is refused naming the raised bounds one byte past them", async () => {
    const w = await world();
    await writeFile(join(w.project, 'ok.txt'), 'x');
    const asked: string[] = [];
    w.files.boundsOf = (channel) => {
      asked.push(channel);
      return { bytes: 256_000_001, entries: 3_828, returned: 1_000, fileBytes: 25_000_000, returnMs: 20_000 };
    };
    // A header claiming `size` bytes, as the test above writes one.
    const claiming = (size: number): Buffer => {
      const claim = Buffer.from(tarFile('out/y', Buffer.alloc(0), 0).subarray(0, 512));
      claim.write(size.toString(8).padStart(11, '0') + '\0', 124, 'ascii');
      claim.fill(0x20, 148, 156);
      let sum = 0;
      for (const b of claim) sum += b;
      claim.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
      return claim;
    };
    w.runtime.onPlugin = (p) => {
      prints(p, 'done');
      p.outputs.set('/channel/out', Buffer.concat([tarDirectory('out', 0), claiming(256_000_002)]));
    };
    expect(await w.run('copy', { src: '/roots/project/ok.txt', dst: '/channel/out' })).toEqual({
      ok: false,
      reason: 'space_full',
      detail: '/channel/out: the command wrote more than a file space holds (3828 entries, 256000001 bytes)',
      logged: true,
    });
    expect([...new Set(asked)]).toEqual(['main']);
    // 256,000,001 bytes is within the raised bytes: its header passes the check the default would have refused it at
    // (the copy then ends inside that file, which this test's tar holds no bytes of).
    w.runtime.onPlugin = (p) => {
      prints(p, 'done');
      p.outputs.set('/channel/out', Buffer.concat([tarDirectory('out', 0), claiming(256_000_001)]));
    };
    const within = await w.run('copy', { src: '/roots/project/ok.txt', dst: '/channel/out' });
    expect(within).toEqual({
      ok: false,
      reason: 'path_refused',
      detail: 'out/y: the archive ends inside this entry',
      logged: true,
    });
  });
});

// model-training-team R29: a path argument may name a team space, `space:<name>/<path>`, read and written back by the
// channel space's rules, and only from a member of that space.
describe("a team space's path (model-training-team R29)", () => {
  const copied = { ok: true, result: { exit_code: 0, stdout: 'copied', stderr: '' } };

  it('reads space:<name>/… into the container at /spaces/<name>/…, and writes its write path back into that space', async () => {
    const w = await world();
    w.space.set('eval:items.jsonl', Buffer.concat([tarFile('items.jsonl', Buffer.from('{"id":1}'), 0), END]));
    w.runtime.onPlugin = (p) => {
      prints(p, 'copied');
      p.outputs.set(
        '/spaces/eval/out',
        Buffer.concat([tarDirectory('out', 0), tarFile('out/r.txt', Buffer.from('r'), 0), END]),
      );
    };
    expect(
      await w.run('copy', { src: 'space:eval/items.jsonl', dst: 'space:eval/out' }, { spaces: ['train', 'eval'] }),
    ).toEqual(copied);
    expect(w.runtime.plugins.map((p) => [p.spec.args, p.copiedIn.map(contents)])).toEqual([
      [
        ['copy', '/spaces/eval/items.jsonl', '/spaces/eval/out'],
        [
          [
            { name: 'spaces', type: '5', uid: 1000, size: 0, data: '' },
            { name: 'spaces/eval', type: '5', uid: 1000, size: 0, data: '' },
            { name: 'spaces/eval/items.jsonl', type: '0', uid: 1000, size: 8, data: '{"id":1}' },
            { name: 'spaces/eval/out', type: '5', uid: 1000, size: 0, data: '' },
          ],
        ],
      ],
    ]);
    // Written back in its holder's form, under /channel, into the space eval and no other.
    expect(w.written.map(contents)).toEqual([
      [
        { name: 'channel/out', type: '5', uid: 1000, size: 0, data: '' },
        { name: 'channel/out/r.txt', type: '0', uid: 1000, size: 1, data: 'r' },
      ],
    ]);
    expect(w.calls.filter((c) => c[0] === 'read' || c[0] === 'write')).toEqual([
      ['read', 'main', 'items.jsonl', 'eval'],
      ['read', 'main', 'items.jsonl', 'eval'],
      ['write', 'main', { entries: 2, bytes: 1 }, 'eval'],
    ]);
  });

  it('reads a whole space, space:<name>/, into the container at /spaces/<name>, asking that space for its root', async () => {
    const w = await world();
    w.space.set(
      'eval:',
      Buffer.concat([tarDirectory('channel', 0), tarFile('channel/items.jsonl', Buffer.from('{"id":1}'), 0), END]),
    );
    w.runtime.onPlugin = (p) => {
      prints(p, 'copied');
    };
    expect(await w.run('scan', { dir: 'space:eval/' }, { spaces: ['eval'] })).toEqual(copied);
    // Its holder's /channel, as the space's root (rel ''), given the command as /spaces/eval.
    expect(w.runtime.plugins.map((p) => [p.spec.args, p.copiedIn.map(contents)])).toEqual([
      [
        ['scan', '/spaces/eval'],
        [
          [
            { name: 'spaces', type: '5', uid: 1000, size: 0, data: '' },
            { name: 'spaces/eval', type: '5', uid: 1000, size: 0, data: '' },
            { name: 'spaces/eval/items.jsonl', type: '0', uid: 1000, size: 8, data: '{"id":1}' },
          ],
        ],
      ],
    ]);
    expect(w.calls.filter((c) => c[0] === 'read' || c[0] === 'write')).toEqual([
      ['read', 'main', '', 'eval'],
      ['read', 'main', '', 'eval'],
    ]);
  });

  it("holds a space's write-back to that space's own bounds, asked by its name, refusing past them", async () => {
    const w = await world();
    w.space.set('eval:a', Buffer.concat([tarFile('a', Buffer.from('a'), 0), END]));
    const asked: (readonly [string, string | undefined])[] = [];
    w.files.boundsOf = (channel, teamSpace) => {
      asked.push([channel, teamSpace]);
      return teamSpace === 'eval'
        ? { bytes: 10, entries: 2, returned: 1_000, fileBytes: 25_000_000, returnMs: 20_000 }
        : DEFAULT_CHANNEL_BOUNDS;
    };
    w.runtime.onPlugin = (p) => {
      prints(p, 'done');
      p.outputs.set(
        '/spaces/eval/out',
        Buffer.concat([tarDirectory('out', 0), tarFile('out/big', Buffer.alloc(11), 0), END]),
      );
    };
    expect(await w.run('copy', { src: 'space:eval/a', dst: 'space:eval/out' }, { spaces: ['eval'] })).toEqual({
      ok: false,
      reason: 'space_full',
      detail: '/spaces/eval/out: the command wrote more than a file space holds (2 entries, 10 bytes)',
      logged: true,
    });
    expect([[...new Set(asked.map((a) => a.join(':')))], w.written]).toEqual([['main:eval'], []]);
  });

  it('refuses a write-back into a space the channel has not made path_refused, naming it, writing nothing', async () => {
    const w = await world();
    w.space.set('eval:a', Buffer.concat([tarFile('a', Buffer.from('a'), 0), END]));
    w.files.boundsOf = (channel, teamSpace) => {
      if (teamSpace === 'eval') throw new SpaceNotMade(channel, teamSpace);
      return DEFAULT_CHANNEL_BOUNDS;
    };
    w.runtime.onPlugin = (p) => {
      prints(p, 'done');
      p.outputs.set('/spaces/eval/out', Buffer.concat([tarDirectory('out', 0), END]));
    };
    expect(await w.run('copy', { src: 'space:eval/a', dst: 'space:eval/out' }, { spaces: ['eval'] })).toEqual({
      ok: false,
      reason: 'path_refused',
      detail: '/spaces/eval/out: channel main has no space eval',
      logged: true,
    });
    expect(w.written).toEqual([]);
  });

  it('refuses a space its caller is not a member of invalid_arguments naming the space, before anything runs', async () => {
    const w = await world();
    const refusal = (spaces?: readonly string[]) =>
      w.run('copy', { src: 'space:eval/items.jsonl' }, spaces === undefined ? {} : { spaces });
    const named = {
      ok: false,
      reason: 'invalid_arguments',
      detail: 'argument src: names the space eval, and its caller is not a member of it',
      logged: true,
    };
    expect([await refusal(['train']), await refusal([]), await refusal()]).toEqual([named, named, named]);
    expect([w.runtime.plugins, w.calls.filter((c) => c[0] !== 'secrets')]).toEqual([[], []]);
  });

  it('refuses a space path that leaves its space, and a malformed one, starting nothing', async () => {
    const w = await world();
    const spaces = ['eval', 'train'];
    expect({
      escape: await w.run('copy', { src: 'space:eval/../train/rows.jsonl' }, { spaces }),
      out: await w.run('copy', { src: 'space:eval/../../channel/x' }, { spaces }),
      name: await w.run('copy', { src: 'space:Eval/x' }, { spaces }),
      bare: await w.run('copy', { src: 'space:eval' }, { spaces }),
      dst: await w.run('copy', { src: 'space:eval/a', dst: 'space:eval/../train/out' }, { spaces }),
    }).toEqual({
      dst: {
        ok: false,
        reason: 'path_refused',
        detail: 'argument dst: /spaces/train/out is outside space:eval',
        logged: true,
      },
      escape: {
        ok: false,
        reason: 'path_refused',
        detail: 'argument src: /spaces/train/rows.jsonl is outside space:eval',
        logged: true,
      },
      out: {
        ok: false,
        reason: 'path_refused',
        detail: 'argument src: /channel/x is outside space:eval',
        logged: true,
      },
      name: {
        ok: false,
        reason: 'invalid_arguments',
        detail:
          "argument src must be space:<name>/<path>, <name> a team space's: a-z first, then at most 15 of a-z, 0-9 and -",
        logged: true,
      },
      bare: {
        ok: false,
        reason: 'invalid_arguments',
        detail:
          "argument src must be space:<name>/<path>, <name> a team space's: a-z first, then at most 15 of a-z, 0-9 and -",
        logged: true,
      },
    });
    // Nothing read, nothing written, nothing started.
    expect([w.runtime.plugins, w.calls.filter((c) => c[0] === 'read' || c[0] === 'write')]).toEqual([[], []]);
  });
});

// image-generation R40 (the round-3 short review's R3-BEHAVIOUR-001): a container command's write-back hands the file
// space the root names its own call read there, so that write's eviction never takes the build the call read; a read in
// a team space, or under a named root, names nothing in the channel's space.
describe("a container command's write-back keeps what the call read (image-generation R40)", () => {
  const copied = { ok: true, result: { exit_code: 0, stdout: 'copied', stderr: '' } };
  /** A world whose call writes the empty `/channel` back, as an edit writing to `/channel/` does. */
  async function writing(): Promise<World> {
    const w = await world();
    w.runtime.onPlugin = (p) => {
      prints(p, 'copied');
      p.outputs.set('/channel', Buffer.concat([tarDirectory('channel', 0), END]));
    };
    return w;
  }

  it('a read of /channel/b1.png, written to /channel/, keeps exactly b1.png', async () => {
    const w = await writing();
    w.space.set('b1.png', Buffer.concat([tarFile('b1.png', Buffer.from('PNG'), 0), END]));
    expect(await w.run('copy', { src: '/channel/b1.png', dst: '/channel/' })).toEqual(copied);
    expect(w.keeps).toEqual([['b1.png']]);
  });

  it("a read in a team space keeps nothing in the channel's space", async () => {
    const w = await writing();
    w.space.set('eval:b1.png', Buffer.concat([tarFile('b1.png', Buffer.from('PNG'), 0), END]));
    expect(await w.run('copy', { src: 'space:eval/b1.png', dst: '/channel/' }, { spaces: ['eval'] })).toEqual(copied);
    expect(w.keeps).toEqual([[]]);
  });

  it("a read under a named root keeps nothing in the channel's space", async () => {
    const w = await writing();
    await writeFile(join(w.project, 'b1.png'), 'PNG');
    expect(await w.run('copy', { src: '/roots/project/b1.png', dst: '/channel/' })).toEqual(copied);
    expect(w.keeps).toEqual([[]]);
  });
});

describe('bounds (R30, A28)', () => {
  it("ends timeout at the command's timeoutMs when the copy in stalls, the container removed, nothing written back", async () => {
    const w = await world();
    await writeFile(join(w.project, 'ok.txt'), 'x');
    let copying!: () => void;
    const copyStarted = new Promise<void>((resolve) => (copying = resolve));
    w.runtime.onPlugin = (p) => {
      p.onCopyIn = (_input, signal) =>
        new Promise((resolve) => {
          copying();
          signal.addEventListener(
            'abort',
            () => {
              resolve({ kind: 'timeout' });
            },
            { once: true },
          );
        });
    };
    const outcome = w.run('copy', { src: '/roots/project/ok.txt', dst: '/roots/rw/out' });
    await copyStarted;
    expect(w.timers.fire(30_000)).toBe(1);
    expect(await outcome).toEqual({
      ok: false,
      reason: 'timeout',
      detail: 'the copy into the container passed its bound',
      logged: true,
    });
    const plugin0 = present(w.runtime.plugins[0], 'w.runtime.plugins[0]');
    expect(plugin0.removed).toBe(true);
    expect(plugin0.copiedOut).toEqual([]);
    expect(await readdir(w.rw)).toEqual([]);
    expect(w.timers.pending()).toBe(0);
    expect(w.calls).toEqual([
      ['secrets'],
      ['slot', 'fixture_cli', 'main'],
      ['create', C0],
      ['copyIn', C0, 30_000],
      ['remove', C0],
    ]);
    expect(w.logger.entries).toEqual([
      failedLine(
        {
          command: 'copy',
          sha: sha('{"dst":"/roots/rw/out","src":"/roots/project/ok.txt"}'),
          pathsIn: ['/roots/project/ok.txt'],
        },
        'timeout',
        'the copy into the container passed its bound',
      ),
    ]);
  });

  it('ends a consequential call unknown_outcome when its bound passes after the command started', async () => {
    const w = await world();
    let running!: () => void;
    const started = new Promise<void>((resolve) => (running = resolve));
    w.runtime.onPlugin = (p) => {
      // Never exits on its own: killed when the call's bound aborts it.
      p.run = (_container, signal) =>
        new Promise((resolve) => {
          running();
          signal.addEventListener(
            'abort',
            () => {
              resolve({ kind: 'timeout' });
            },
            { once: true },
          );
        });
    };
    const outcome = w.run('say', { text: 'go' }, { consequential: true });
    await started;
    expect(w.timers.fire(30_000)).toBe(1);
    expect(await outcome).toEqual({
      ok: false,
      reason: 'unknown_outcome',
      // The reason it would have had heads its detail (the cleanup review R2-DESIGN-020).
      detail: 'timeout: the command passed its bound of 30000 ms',
      logged: true,
    });
    expect(present(w.runtime.plugins[0], 'w.runtime.plugins[0]').removed).toBe(true);
    expect(w.calls).toEqual([
      ['secrets'],
      ['slot', 'fixture_cli', 'main'],
      ['create', C0],
      ['copyIn', C0, 30_000],
      ['run', C0, 30_000, 262_144],
      ['remove', C0],
    ]);
    expect(w.logger.entries).toEqual([
      failedLine(
        { command: 'say', sha: sha('{"text":"go"}') },
        'unknown_outcome',
        'timeout: the command passed its bound of 30000 ms',
      ),
    ]);
  });

  it("hands each step what is left of the call's bound, the copy out at most its own 60 s, and logs the time the call took", async () => {
    const spent = async (w: World, name: string) => {
      await writeFile(join(w.project, 'ok.txt'), 'x');
      // The check takes 1 s, the copy in 2 s and the command 4 s of the call's clock.
      w.hook = () => {
        w.clock += 1_000;
        return Promise.resolve();
      };
      w.runtime.onPlugin = (p) => {
        p.onCopyIn = () => {
          w.clock += 2_000;
          return Promise.resolve(undefined);
        };
        p.run = () => {
          w.clock += 4_000;
          return Promise.resolve({
            kind: 'exited',
            code: 0,
            stdout: Buffer.from('done'),
            stderr: Buffer.alloc(0),
            stdoutBytes: 4,
            stderrBytes: 0,
          });
        };
        p.outputs.set('/roots/rw/out', Buffer.concat([tarDirectory('out', 0), END]));
      };
      return w.run(name, { src: '/roots/project/ok.txt', dst: '/roots/rw/out' });
    };
    const w = await world();
    expect(await spent(w, 'copy')).toEqual({
      ok: true,
      result: { exit_code: 0, stdout: 'done', stderr: '' },
    });
    // A command of 120 s: its copy out still bounded by 60 s.
    const slow = await world();
    expect(await spent(slow, 'slow_copy')).toEqual({
      ok: true,
      result: { exit_code: 0, stdout: 'done', stderr: '' },
    });
    expect({ w: w.calls, slow: slow.calls }).toEqual({
      w: [
        ['secrets'],
        ['slot', 'fixture_cli', 'main'],
        ['create', C0],
        ['copyIn', C0, 29_000],
        ['run', C0, 27_000, 262_144],
        ['copyOut', C0, '/roots/rw/out', 23_000],
        ['remove', C0],
      ],
      slow: [
        ['secrets'],
        ['slot', 'fixture_cli', 'main'],
        ['create', C0],
        ['copyIn', C0, 119_000],
        ['run', C0, 117_000, 262_144],
        ['copyOut', C0, '/roots/rw/out', 60_000],
        ['remove', C0],
      ],
    });
    const line = (command: string, argumentsSha256: string) =>
      calledLine(
        {
          command,
          sha: argumentsSha256,
          pathsIn: ['/roots/project/ok.txt'],
          pathsBack: ['/roots/rw/out'],
          durationMs: 7_000,
        },
        0,
      );
    expect({ w: w.logger.entries, slow: slow.logger.entries }).toEqual({
      w: [line('copy', sha('{"dst":"/roots/rw/out","src":"/roots/project/ok.txt"}'))],
      slow: [line('slow_copy', sha('{"dst":"/roots/rw/out","src":"/roots/project/ok.txt"}'))],
    });
  });
});

describe('credentials and output (R33, A30)', () => {
  /** The doubles' calls of a `say` call that ran: no path, so no read or write of the space. */
  const SAID = [
    ['secrets'],
    ['slot', 'fixture_cli', 'main'],
    ['create', C0],
    ['copyIn', C0, 30_000],
    ['run', C0, 30_000, 262_144],
    ['remove', C0],
  ];
  it("sets the secret and the manifest's env on that command's container alone, redacts the secret and a trailing half of it, and logs no secret", async () => {
    const w = await world();
    const half = SECRET.slice(0, Math.floor(SECRET.length / 2));
    w.runtime.onPlugin = (p) => {
      prints(p, `env PIPELINE_KEY=${SECRET}\nend ${half}`, 0, `warn ${SECRET}`);
    };
    const outcome = await w.run('say', { text: 'hi' });
    expect(outcome).toEqual({
      ok: true,
      result: { exit_code: 0, stdout: 'env PIPELINE_KEY=[redacted]\nend [redacted]', stderr: 'warn [redacted]' },
    });
    // The secret in its container's environment alone: not in its arguments, its labels or its name.
    expect(w.runtime.plugins.map((p) => p.spec)).toEqual([
      {
        name: C0,
        image: 'asha-plugin-fixture_cli:t',
        network: 'asha-m-h1-fixture_cli-main',
        entrypoint: 'fixture-cli',
        args: ['say', '--region', 'us-east-1', '--text', 'hi'],
        env: { CLI_CONFIG_FILE: '/dev/null', PIPELINE_KEY: SECRET },
        labels: { 'asha.module': 'fixture_cli', 'asha.channel': 'main' },
      },
    ]);
    expect(w.calls).toEqual([
      ['secrets'],
      ['slot', 'fixture_cli', 'main'],
      ['create', C0],
      ['copyIn', C0, 30_000],
      ['run', C0, 30_000, 262_144],
      ['remove', C0],
    ]);
    // The call's record names who called what, with which arguments (by their sha256), how it ended and how long it
    // took (R33, R35): no secret, no output.
    expect(w.logger.entries).toEqual([calledLine({ command: 'say', sha: sha('{"text":"hi"}') }, 0)]);
    expect(JSON.stringify(w.logger.entries)).not.toContain(half);
  });

  it("redacts a half-secret that is the last bytes at the 256 KiB capture limit before the capture's marker is added: the model is given the capture's start, and the cut counts the redacted text", async () => {
    const w = await world();
    const half = SECRET.slice(0, Math.floor(SECRET.length / 2));
    const filler = 'y'.repeat(MAX_CAPTURE_BYTES - half.length);
    w.runtime.onPlugin = (p) => {
      prints(p, Buffer.from(`${filler}${half}${SECRET.slice(half.length)}more`));
    };
    // The 262,118 'y's, `[redacted]` in place of the half-secret's 26 bytes, and the capture's 40-byte marker: 262,168
    // bytes of stdout, of which the 8,192-byte result keeps the first 8,089 and cuts 254,079. Left unredacted — or
    // redacted only once the marker is added, when the half-secret no longer ends the text (B-14) — 254,095 would be
    // cut. (captureText's own case is modules-output.test.ts's.)
    expect(await w.run('say', { text: 'hi' })).toEqual({
      ok: true,
      result: { exit_code: 0, stdout: `${'y'.repeat(8_089)} [254079 bytes cut]`, stderr: '' },
    });
    expect(w.calls).toEqual(SAID);
    expect(w.logger.entries).toEqual([calledLine({ command: 'say', sha: sha('{"text":"hi"}') }, 0)]);
  });

  it('cuts a 40 KiB output to a result whose JSON is at most 8,192 bytes, with a marker naming the bytes cut', async () => {
    const w = await world();
    w.runtime.onPlugin = (p) => {
      prints(p, 'z'.repeat(40 * 1024));
    };
    const outcome = await w.run('say', { text: 'hi' });
    // The stdout's first 8,089 bytes and a marker for the other 32,871: 8,146 bytes of JSON.
    expect(outcome).toEqual({
      ok: true,
      result: { exit_code: 0, stdout: `${'z'.repeat(8_089)} [32871 bytes cut]`, stderr: '' },
    });
    expect(Buffer.byteLength(JSON.stringify((outcome as { result: unknown }).result))).toBe(8_146);
    expect(w.calls).toEqual(SAID);
    expect(w.logger.entries).toEqual([calledLine({ command: 'say', sha: sha('{"text":"hi"}') }, 0)]);
  });

  it('returns a non-zero exit as data: {exit_code: 3, stdout, stderr}', async () => {
    const w = await world();
    w.runtime.onPlugin = (p) => {
      prints(p, 'partial', 3, 'failed: no such pipeline');
    };
    expect(await w.run('say', { text: 'hi' })).toEqual({
      ok: true,
      result: { exit_code: 3, stdout: 'partial', stderr: 'failed: no such pipeline' },
    });
    expect(w.calls).toEqual([
      ['secrets'],
      ['slot', 'fixture_cli', 'main'],
      ['create', C0],
      ['copyIn', C0, 30_000],
      ['run', C0, 30_000, 262_144],
      ['remove', C0],
    ]);
    expect(w.logger.entries).toEqual([calledLine({ command: 'say', sha: sha('{"text":"hi"}') }, 3)]);
  });
});

describe('the race windows after the read set is checked (the s2 review R1-COVERAGE-012)', () => {
  /** The doubles' calls of a copy whose container was made and filled but whose command never ran. */
  const neverRan = [
    ['secrets'],
    ['slot', 'fixture_cli', 'main'],
    ['create', C0],
    ['copyIn', C0, 30_000],
    ['remove', C0],
  ];

  it('copies only the files checked: a file added under a recursively read folder between the check and the copy, a deny-listed one too, is not copied (R32: the copy is exactly the file checked)', async () => {
    const w = await world();
    await mkdir(join(w.project, 'keys'));
    await writeFile(join(w.project, 'keys', 'a.txt'), 'x');
    w.hook = async () => {
      await writeFile(join(w.project, 'keys', 'late.txt'), 'late');
      await writeFile(join(w.project, 'keys', 'b.pem'), 'key');
    };
    w.runtime.onPlugin = (p) => {
      prints(p, 'scanned');
    };
    expect(await w.run('scan', { dir: '/roots/project/keys' })).toEqual({
      ok: true,
      result: { exit_code: 0, stdout: 'scanned', stderr: '' },
    });
    expect(w.runtime.plugins.map((p) => p.copiedIn.map(contents))).toEqual([
      [
        [
          { name: 'roots', type: '5', uid: 1000, size: 0, data: '' },
          { name: 'roots/project', type: '5', uid: 1000, size: 0, data: '' },
          { name: 'roots/project/keys', type: '5', uid: 1000, size: 0, data: '' },
          { name: 'roots/project/keys/a.txt', type: '0', uid: 1000, size: 1, data: 'x' },
        ],
      ],
    ]);
    expect(w.calls).toEqual([
      ['secrets'],
      ['slot', 'fixture_cli', 'main'],
      ['create', C0],
      ['copyIn', C0, 30_000],
      ['run', C0, 30_000, 262_144],
      ['remove', C0],
    ]);
    expect(w.logger.entries).toEqual([
      calledLine({ command: 'scan', sha: sha('{"dir":"/roots/project/keys"}'), pathsIn: ['/roots/project/keys'] }, 0),
    ]);
  });

  it('a checked file that became a symbolic link, and a folder the host refuses to read, are refused between the check and the copy (the s2 review R1-COVERAGE-012)', async () => {
    const w = await world();
    await mkdir(join(w.project, 'set'));
    await writeFile(join(w.project, 'set', 'a.txt'), 'x');
    await writeFile(join(w.project, 'outside'), 'y');
    // The check walks a regular file; before the copy opens it by O_NOFOLLOW, a link takes its name (ELOOP).
    w.hook = async () => {
      await rm(join(w.project, 'set', 'a.txt'));
      await symlink(join(w.project, 'outside'), join(w.project, 'set', 'a.txt'));
    };
    const link = '/roots/project/set/a.txt: it became a symbolic link after it was checked';
    expect(await w.run('copy', { src: '/roots/project/set/a.txt', dst: '/channel/res' })).toEqual({
      ok: false,
      reason: 'path_refused',
      detail: link,
      logged: true,
    });
    // The copy finds a folder it may not read.
    const w2 = await world();
    await mkdir(join(w2.project, 'dark'));
    await writeFile(join(w2.project, 'dark', 'a.txt'), 'x');
    worlds.push(join(w2.project, 'dark'));
    w2.hook = async () => {
      await chmod(join(w2.project, 'dark'), 0o000);
    };
    const dark = '/roots/project/dark/a.txt: the host refused to read it (EACCES)';
    expect(await w2.run('scan', { dir: '/roots/project/dark' })).toEqual({
      ok: false,
      reason: 'path_refused',
      detail: dark,
      logged: true,
    });
    expect({ w: w.calls, w2: w2.calls }).toEqual({ w: neverRan, w2: neverRan });
    expect({ w: w.logger.entries, w2: w2.logger.entries }).toEqual({
      w: [
        failedLine(
          {
            command: 'copy',
            sha: sha('{"dst":"/channel/res","src":"/roots/project/set/a.txt"}'),
            pathsIn: ['/roots/project/set/a.txt'],
          },
          'path_refused',
          link,
        ),
      ],
      w2: [
        failedLine(
          { command: 'scan', sha: sha('{"dir":"/roots/project/dark"}'), pathsIn: ['/roots/project/dark'] },
          'path_refused',
          dark,
        ),
      ],
    });
  });

  it('refuses a read path whose file changed between the check and the copy, its command never run (the s2 review R1-COVERAGE-012)', async () => {
    const w = await world();
    await writeFile(join(w.project, 'gone-after-check.txt'), 'before');
    // The check passes; then the file is removed and a FIFO takes its name before the copy opens it.
    w.hook = async () => {
      await rm(join(w.project, 'gone-after-check.txt'));
      execFileSync('mkfifo', [join(w.project, 'gone-after-check.txt')], { stdio: 'ignore' });
    };
    const detail = '/roots/project/gone-after-check.txt: it changed after it was checked';
    expect(await w.run('copy', { src: '/roots/project/gone-after-check.txt' })).toEqual({
      ok: false,
      reason: 'path_refused',
      detail,
      logged: true,
    });
    // The container was made and the copy began, but the command never ran: the copy died at the swapped entry.
    expect(w.calls).toEqual(neverRan);
    expect(w.logger.entries).toEqual([
      failedLine(
        {
          command: 'copy',
          sha: sha('{"src":"/roots/project/gone-after-check.txt"}'),
          pathsIn: ['/roots/project/gone-after-check.txt'],
        },
        'path_refused',
        detail,
      ),
    ]);
  });

  it("refuses a checked file that shrank, or came to hold a stored secret across two of the copy's 1 MiB reads, between the check and the copy; of one that grew, copies only the bytes checked", async () => {
    // Shrunk in place (the same file, so its identity still matches): the copy reads short.
    const shrunk = await world();
    await writeFile(join(shrunk.project, 'ok.txt'), 'before');
    shrunk.hook = () => truncate(join(shrunk.project, 'ok.txt'), 3);
    expect(await shrunk.run('copy', { src: '/roots/project/ok.txt' })).toEqual({
      ok: false,
      reason: 'path_refused',
      detail: '/roots/project/ok.txt: it shrank after it was checked',
      logged: true,
    });
    // Written over in place with the secret, its first 10 bytes the last of the copy's first 1 MiB read.
    const secret = await world();
    await writeFile(join(secret.project, 'big.bin'), Buffer.alloc(1024 * 1024 + 100, 1));
    secret.hook = async () => {
      const handle = await open(join(secret.project, 'big.bin'), 'r+');
      try {
        await handle.write(Buffer.from(SECRET), 0, SECRET.length, 1024 * 1024 - 10);
      } finally {
        await handle.close();
      }
    };
    expect(await secret.run('copy', { src: '/roots/project/big.bin' })).toEqual({
      ok: false,
      reason: 'path_refused',
      detail: '/roots/project/big.bin holds a value of the secret store',
      logged: true,
    });
    // The second read, which held the secret's other 42 bytes, never reached the container: only the two folders'
    // and the file's headers and its first 1 MiB did.
    const copied = present(present(secret.runtime.plugins[0], "the call's container").copiedIn[0], 'the tar copied in');
    expect({ bytes: copied.length, entries: entries(copied) }).toEqual({
      bytes: 3 * 512 + 1024 * 1024,
      entries: [
        { name: 'roots', type: '5', uid: 1000, size: 0 },
        { name: 'roots/project', type: '5', uid: 1000, size: 0 },
        { name: 'roots/project/big.bin', type: '0', uid: 1000, size: 1024 * 1024 + 100 },
      ],
    });
    // Grown after the check: the copy reads at most the size checked, so what was added is never copied.
    const grown = await world();
    await writeFile(join(grown.project, 'ok.txt'), 'before');
    grown.hook = () => writeFile(join(grown.project, 'ok.txt'), `before${SECRET}`, { flag: 'a' });
    grown.runtime.onPlugin = (p) => {
      prints(p, 'copied');
    };
    expect(await grown.run('copy', { src: '/roots/project/ok.txt' })).toEqual({
      ok: true,
      result: { exit_code: 0, stdout: 'copied', stderr: '' },
    });
    expect(grown.runtime.plugins.map((p) => p.copiedIn.map(contents))).toEqual([
      [
        [
          { name: 'roots', type: '5', uid: 1000, size: 0, data: '' },
          { name: 'roots/project', type: '5', uid: 1000, size: 0, data: '' },
          { name: 'roots/project/ok.txt', type: '0', uid: 1000, size: 6, data: 'before' },
        ],
      ],
    ]);
    expect({ shrunk: shrunk.calls, secret: secret.calls, grown: grown.calls }).toEqual({
      shrunk: neverRan,
      secret: neverRan,
      grown: [
        ['secrets'],
        ['slot', 'fixture_cli', 'main'],
        ['create', C0],
        ['copyIn', C0, 30_000],
        ['run', C0, 30_000, 262_144],
        ['remove', C0],
      ],
    });
    const ok = { command: 'copy', sha: sha('{"src":"/roots/project/ok.txt"}'), pathsIn: ['/roots/project/ok.txt'] };
    expect({ shrunk: shrunk.logger.entries, secret: secret.logger.entries, grown: grown.logger.entries }).toEqual({
      shrunk: [failedLine(ok, 'path_refused', '/roots/project/ok.txt: it shrank after it was checked')],
      secret: [
        failedLine(
          { command: 'copy', sha: sha('{"src":"/roots/project/big.bin"}'), pathsIn: ['/roots/project/big.bin'] },
          'path_refused',
          '/roots/project/big.bin holds a value of the secret store',
        ),
      ],
      grown: [calledLine(ok, 0)],
    });
  });

  it("ends timeout when the plugin's copy into its container passes its bound, and does not run the command (the s2 review R1-COVERAGE-012)", async () => {
    const w = await world();
    w.space.set('ok.txt', Buffer.concat([tarFile('ok.txt', Buffer.from('channel text'), 0), END]));
    let copying!: () => void;
    const copyStarted = new Promise<void>((resolve) => (copying = resolve));
    const make = w.runtime.pluginContainer.bind(w.runtime);
    w.runtime.pluginContainer = (spec) => {
      const c = make(spec);
      return {
        ...c,
        // A copy that takes nothing of the read set, and fails only once the call's bound aborts it.
        copyIn: (_archive, _timeoutMs, signal) =>
          new Promise((_resolve, reject) => {
            copying();
            signal.addEventListener(
              'abort',
              () => {
                reject(new Error('the copy passed its bound'));
              },
              { once: true },
            );
          }),
      };
    };
    const outcome = w.run('copy', { src: '/channel/ok.txt' });
    await copyStarted;
    expect(w.timers.fire(30_000)).toBe(1);
    expect(await outcome).toEqual({
      ok: false,
      reason: 'timeout',
      detail: 'the call passed its bound of 30000 ms',
      logged: true,
    });
    // Made, its copy begun, removed: never run.
    expect(w.calls).toEqual([
      ['secrets'],
      ['read', 'main', 'ok.txt'],
      ['slot', 'fixture_cli', 'main'],
      ['create', C0],
      ['copyIn', C0, 30_000],
      ['remove', C0],
    ]);
    expect(w.logger.entries).toEqual([
      failedLine(
        { command: 'copy', sha: sha('{"src":"/channel/ok.txt"}'), pathsIn: ['/channel/ok.txt'] },
        'timeout',
        'the call passed its bound of 30000 ms',
      ),
    ]);
  });

  it("carries a space read refused at copy time into a path_refused, with the space's own detail (the s2 review R1-COVERAGE-012)", async () => {
    const w = await world();
    w.space.set('ok.txt', Buffer.concat([tarFile('ok.txt', Buffer.from('channel text'), 0), END]));
    const check = w.files.readForPlugin.bind(w.files);
    let reads = 0;
    // The check's read gets the file; the copy's read finds it gone (another agent emptied the space).
    w.files.readForPlugin = async (channel, rel, onChunk, signal) => {
      reads += 1;
      if (reads > 1) return { ok: false, detail: 'no such file: /channel/ok.txt' };
      return check(channel, rel, onChunk, signal);
    };
    const detail = '/channel/ok.txt: no such file: /channel/ok.txt';
    expect(await w.run('copy', { src: '/channel/ok.txt' })).toEqual({
      ok: false,
      reason: 'path_refused',
      detail,
      logged: true,
    });
    expect(w.runtime.plugins.map((p) => p.removed)).toEqual([true]);
    expect(w.calls).toEqual([
      ['secrets'],
      ['read', 'main', 'ok.txt'],
      ['slot', 'fixture_cli', 'main'],
      ['create', C0],
      ['copyIn', C0, 30_000],
      ['read', 'main', 'ok.txt'],
      ['remove', C0],
    ]);
    expect(w.logger.entries).toEqual([
      failedLine(
        { command: 'copy', sha: sha('{"src":"/channel/ok.txt"}'), pathsIn: ['/channel/ok.txt'] },
        'path_refused',
        detail,
      ),
    ]);
  });

  it("refuses a space copy whose listing changed since the check: an entry outside the asked top, a denied name, or a secret past the copy's 64-chunk window and split across two chunks, its command never run (the s2 review R1-COVERAGE-012)", async () => {
    const cases: [Buffer, string][] = [
      [Buffer.concat([tarFile('other/outside.txt', Buffer.from('o'), 0), END]), 'other/outside.txt: outside x.txt'],
      [
        Buffer.concat([tarFile('x.txt/.env', Buffer.from('K=V'), 0), END]),
        'channel/x.txt/.env: matches the credential deny list (a file named .env)',
      ],
      // The copy's reader waits once 64 chunks are queued; the secret comes after that window, and straddles two of
      // the space's 4,096-byte chunks (its first 10 bytes end chunk 64).
      [
        Buffer.concat([
          tarFile('x.txt', Buffer.concat([Buffer.alloc(265_718, 1), Buffer.from(SECRET), Buffer.alloc(100, 2)]), 0),
          END,
        ]),
        'channel/x.txt: holds a value of the secret store',
      ],
    ];
    for (const [changed, detail] of cases) {
      const w = await world();
      // At the check, a plain file; by the copy, the listing has changed.
      w.space.set('x.txt', Buffer.concat([tarFile('x.txt', Buffer.from('fine'), 0), END]));
      const read = w.files.readForPlugin.bind(w.files);
      let reads = 0;
      w.files.readForPlugin = (channel, rel, onChunk, signal) => {
        reads += 1;
        if (reads === 2) w.space.set('x.txt', changed);
        return read(channel, rel, onChunk, signal);
      };
      expect(await w.run('copy', { src: '/channel/x.txt' })).toEqual({
        ok: false,
        reason: 'path_refused',
        detail,
        logged: true,
      });
      expect(w.calls).toEqual([
        ['secrets'],
        ['read', 'main', 'x.txt'],
        ['slot', 'fixture_cli', 'main'],
        ['create', C0],
        ['copyIn', C0, 30_000],
        ['read', 'main', 'x.txt'],
        ['remove', C0],
      ]);
      expect(w.logger.entries).toEqual([
        failedLine(
          { command: 'copy', sha: sha('{"src":"/channel/x.txt"}'), pathsIn: ['/channel/x.txt'] },
          'path_refused',
          detail,
        ),
      ]);
    }
  });
});

describe("the read-set tar's entry rules and the space copy's bounds (the s2 review R1-COVERAGE-012)", () => {
  it("ends timeout when the check's read of the space answers nothing within the call's bound, and path_refused naming the path when the space refuses it (the s2 review R1-COVERAGE-012)", async () => {
    const w = await world();
    let waiting!: () => void;
    const waits = new Promise<void>((resolve) => (waiting = resolve));
    // A read that hangs until the call's bound aborts it, then rejects.
    w.files.readForPlugin = (_channel, _rel, _onChunk, signal) =>
      new Promise((_resolve, reject) => {
        waiting();
        signal.addEventListener(
          'abort',
          () => {
            reject(new Error('the space read was aborted'));
          },
          { once: true },
        );
      });
    const outcome = w.run('copy', { src: '/channel/ok.txt' });
    await waits;
    expect(w.timers.fire(30_000)).toBe(1);
    expect(await outcome).toEqual({
      ok: false,
      reason: 'timeout',
      detail: 'the call passed its bound of 30000 ms',
      logged: true,
    });
    // Refused by the space: a path it has no file at, and any other refusal, whose detail is kept.
    const r = await world();
    expect(await r.run('copy', { src: '/channel/gone.txt' })).toEqual({
      ok: false,
      reason: 'path_refused',
      detail: '/channel/gone.txt: no such file in the space',
      logged: true,
    });
    r.files.readForPlugin = () => Promise.resolve({ ok: false, detail: 'the space is being emptied' });
    expect(await r.run('copy', { src: '/channel/busy.txt' })).toEqual({
      ok: false,
      reason: 'path_refused',
      detail: '/channel/busy.txt: the space is being emptied',
      logged: true,
    });
    expect({ w: w.calls, r: r.calls }).toEqual({
      w: [['secrets'], ['read', 'main', 'ok.txt']],
      r: [['secrets'], ['read', 'main', 'gone.txt'], ['secrets'], ['read', 'main', 'busy.txt']],
    });
    expect({ w: w.logger.entries, r: r.logger.entries }).toEqual({
      w: [
        failedLine(
          { command: 'copy', sha: sha('{"src":"/channel/ok.txt"}'), pathsIn: ['/channel/ok.txt'] },
          'timeout',
          'the call passed its bound of 30000 ms',
        ),
      ],
      r: [
        failedLine(
          { command: 'copy', sha: sha('{"src":"/channel/gone.txt"}'), pathsIn: ['/channel/gone.txt'] },
          'path_refused',
          '/channel/gone.txt: no such file in the space',
        ),
        failedLine(
          { command: 'copy', sha: sha('{"src":"/channel/busy.txt"}'), pathsIn: ['/channel/busy.txt'] },
          'path_refused',
          '/channel/busy.txt: the space is being emptied',
        ),
      ],
    });
  });

  it('refuses a read path whose parent folder is not a directory, and one the host refuses to read (the s2 review R1-COVERAGE-012)', async () => {
    const w = await world();
    await writeFile(join(w.project, 'plain'), 'x');
    expect(await w.run('copy', { src: '/roots/project/plain/deep.txt' })).toEqual({
      ok: false,
      reason: 'path_refused',
      detail: '/roots/project/plain/deep.txt: plain is not a directory',
      logged: true,
    });
    // A 0000 folder: the host refuses to read it (M25's macOS protection, exercised via mode bits).
    await mkdir(join(w.project, 'locked'), { recursive: true, mode: 0o000 });
    worlds.push(join(w.project, 'locked'));
    w.roots.push({ name: 'locked', host: join(w.project, 'locked'), mode: 'read' });
    await chmod(join(w.project, 'locked'), 0o000);
    expect(await w.run('scan', { dir: '/roots/locked' })).toEqual({
      ok: false,
      reason: 'path_refused',
      detail: '/roots/locked: the host refused to read it (EACCES)',
      logged: true,
    });
    await chmod(join(w.project, 'locked'), 0o755);
    expect(w.calls).toEqual([['secrets'], ['secrets']]);
    expect(w.logger.entries).toEqual([
      failedLine(
        {
          command: 'copy',
          sha: sha('{"src":"/roots/project/plain/deep.txt"}'),
          pathsIn: ['/roots/project/plain/deep.txt'],
        },
        'path_refused',
        '/roots/project/plain/deep.txt: plain is not a directory',
      ),
      failedLine(
        { command: 'scan', sha: sha('{"dir":"/roots/locked"}'), pathsIn: ['/roots/locked'] },
        'path_refused',
        '/roots/locked: the host refused to read it (EACCES)',
      ),
    ]);
  });
});

describe('a copy into the container that stops early (review of 2026-10-02, H5)', () => {
  /** The doubles' calls of a copy of /channel/big.bin whose copy in stops early: the space read at the check and again. */
  const H5_CALLS = [
    ['secrets'],
    ['read', 'main', 'big.bin'],
    ['slot', 'fixture_cli', 'main'],
    ['create', C0],
    ['copyIn', C0, 30_000],
    ['read', 'main', 'big.bin'],
    ['remove', C0],
  ];
  const H5_LOG = [
    failedLine(
      { command: 'copy', sha: sha('{"src":"/channel/big.bin"}'), pathsIn: ['/channel/big.bin'] },
      'module_unavailable',
      'the copy into the container failed: docker cp: no space left',
    ),
  ];

  it('ends the channel read, releasing the space, when docker cp exits after taking two chunks of a large file', async () => {
    const w = await world();
    w.space.set('big.bin', Buffer.concat([tarFile('big.bin', Buffer.alloc(2 * 1024 * 1024, 7), 0), END]));
    let readsStarted = 0;
    let readsEnded = 0;
    const original = w.files.readForPlugin.bind(w.files);
    w.files.readForPlugin = async (channel, rel, onChunk, signal) => {
      readsStarted += 1;
      try {
        return await original(channel, rel, onChunk, signal);
      } finally {
        readsEnded += 1;
      }
    };
    const runtime = w.runtime;
    const make = runtime.pluginContainer.bind(runtime);
    runtime.pluginContainer = (spec) => {
      const c = make(spec);
      return {
        ...c,
        copyIn: async (archive) => {
          const it = archive[Symbol.asyncIterator]();
          await it.next();
          await it.next();
          return { kind: 'exited', code: 1, stderr: 'docker cp: no space left' };
        },
      };
    };
    const outcome = await w.run('copy', { src: '/channel/big.bin' });
    expect(outcome).toEqual({
      ok: false,
      reason: 'module_unavailable',
      detail: 'the copy into the container failed: docker cp: no space left',
      logged: true,
    });
    // Two reads of the space: the check's, and the copy's, which the copy's early end must end too.
    for (let i = 0; i < 1_000 && readsEnded < readsStarted; i += 1)
      await new Promise((resolve) => setImmediate(resolve));
    expect([readsStarted, readsEnded]).toEqual([2, 2]);
    expect(w.calls).toEqual(H5_CALLS);
    expect(w.logger.entries).toEqual(H5_LOG);
  });

  it('ends without an unhandled rejection when the space read rejects on abort, as the real one does, after the copy-in stopped early (the s2 review R1-DESIGN-002)', async () => {
    const w = await world();
    // Big enough that the reader blocks on the backpressure window (64 chunks of 4,096) with more to give.
    w.space.set('big.bin', Buffer.concat([tarFile('big.bin', Buffer.alloc(2 * 1024 * 1024, 7), 0), END]));
    const runtime = w.runtime;
    const make = runtime.pluginContainer.bind(runtime);
    runtime.pluginContainer = (spec) => {
      const c = make(spec);
      return {
        ...c,
        copyIn: async (archive) => {
          const it = archive[Symbol.asyncIterator]();
          await it.next();
          await it.next();
          // The generator is closed by return() here — the caller ends at the copy's early exit — while its
          // readForPlugin promise is still pending. The real one rejects on the abort the copy's finally makes;
          // a floating rejection there was an uncaught exception and ended the daemon process.
          return { kind: 'exited', code: 1, stderr: 'docker cp: no space left' };
        },
      };
    };
    const original = w.files.readForPlugin.bind(w.files);
    // The real readForPlugin rejects on its abort, even once its reader has returned 'stop' (files/index.ts: its
    // runner rejects on the abort); the world's fake resolves instead, so the crash path the finding describes is
    // emulated here: the space read rejects at the copy's end.
    w.files.readForPlugin = async (channel, rel, onChunk, signal) => {
      const result = await original(channel, rel, onChunk, signal);
      if (signal.aborted) throw new Error('the space read aborted with the copy');
      return result;
    };
    const outcome = await w.run('copy', { src: '/channel/big.bin' });
    expect(outcome).toEqual({
      ok: false,
      reason: 'module_unavailable',
      detail: 'the copy into the container failed: docker cp: no space left',
      logged: true,
    });
    // One turn for the rejection to land — the assertion under test is that it did not surface as unhandled.
    await new Promise((resolve) => setImmediate(resolve));
    expect(w.calls).toEqual(H5_CALLS);
    expect(w.logger.entries).toEqual(H5_LOG);
  });
});

describe('the write rules on the host side (review of 2026-10-02, B-23)', () => {
  it('refuses a write into a read-write root that is itself a .git folder, by its host path', () => {
    const roots: AllowedRoot[] = [{ name: 'hooks', host: '/Users/u/repo/.git', mode: 'read-write' }];
    expect(
      resolvePluginPath(
        { name: 'dst', value: '/roots/hooks/hooks/pre-commit', mode: 'write', recursive: false },
        roots,
        '/Users/u/.asha',
        [],
      ),
    ).toEqual({
      problem: '/roots/hooks/hooks/pre-commit: a write into a .git directory, which runs code later as the user',
    });
    expect(
      resolvePluginPath(
        { name: 'src', value: '/roots/hooks/config', mode: 'read', recursive: false },
        roots,
        '/Users/u/.asha',
        [],
      ),
    ).toEqual({
      kind: 'root',
      name: 'src',
      root: { name: 'hooks', host: '/Users/u/repo/.git', mode: 'read-write' },
      rel: 'config',
      host: '/Users/u/repo/.git/config',
      container: '/roots/hooks/config',
      mode: 'read',
      recursive: false,
    });
  });

  it('refuses a write to each shell start-up file, and one under Library/LaunchAgents or Library/LaunchDaemons in any case, and allows a plain one', () => {
    const startUp = ['.profile', '.bash_profile', '.bash_login', '.bash_logout', '.bashrc', '.login'];
    startUp.push('.zprofile', '.zshrc', '.zshenv', '.zlogin', '.zlogout');
    expect(Object.fromEntries(startUp.map((name) => [name, writeRefusal(`/roots/rw/${name}`)]))).toEqual({
      '.profile': 'a write to the shell start-up file .profile',
      '.bash_profile': 'a write to the shell start-up file .bash_profile',
      '.bash_login': 'a write to the shell start-up file .bash_login',
      '.bash_logout': 'a write to the shell start-up file .bash_logout',
      '.bashrc': 'a write to the shell start-up file .bashrc',
      '.login': 'a write to the shell start-up file .login',
      '.zprofile': 'a write to the shell start-up file .zprofile',
      '.zshrc': 'a write to the shell start-up file .zshrc',
      '.zshenv': 'a write to the shell start-up file .zshenv',
      '.zlogin': 'a write to the shell start-up file .zlogin',
      '.zlogout': 'a write to the shell start-up file .zlogout',
    });
    const launch = 'a write under Library/LaunchAgents or Library/LaunchDaemons';
    expect({
      agents: writeRefusal('/roots/rw/Library/LaunchAgents/x.plist'),
      daemons: writeRefusal('/roots/rw/Library/LaunchDaemons/x.plist'),
      folded: writeRefusal('/roots/rw/library/launchagents/x.plist'),
      plain: writeRefusal('/roots/rw/Library/Preferences/x.plist'),
    }).toEqual({ agents: launch, daemons: launch, folded: launch, plain: undefined });
  });

  it('refuses path_refused a file the command put in place of the root folder itself, writing nothing beside the root', async () => {
    const w = await world();
    await writeFile(join(w.project, 'ok.txt'), 'x');
    w.runtime.onPlugin = (p) => {
      prints(p, 'done');
      p.outputs.set('/roots/rw', Buffer.concat([tarFile('rw', Buffer.from('replaced'), 0), END]));
    };
    expect(await w.run('copy', { src: '/roots/project/ok.txt', dst: '/roots/rw' })).toEqual({
      ok: false,
      reason: 'path_refused',
      detail: '/roots/rw: a file in place of the root folder itself',
      logged: true,
    });
    // Nothing beside the root (no temporary file in its parent), the root itself as it was.
    expect({ parent: (await readdir(w.home)).sort(byCodeUnit), root: await readdir(w.rw) }).toEqual({
      parent: ['asha-home', 'project', 'rw'],
      root: [],
    });
    expect(w.calls).toEqual([
      ['secrets'],
      ['slot', 'fixture_cli', 'main'],
      ['create', C0],
      ['copyIn', C0, 30_000],
      ['run', C0, 30_000, 262_144],
      ['copyOut', C0, '/roots/rw', 30_000],
      ['remove', C0],
    ]);
    expect(w.logger.entries).toEqual([
      failedLine(
        {
          command: 'copy',
          sha: sha('{"dst":"/roots/rw","src":"/roots/project/ok.txt"}'),
          pathsIn: ['/roots/project/ok.txt'],
          pathsBack: ['/roots/rw'],
        },
        'path_refused',
        '/roots/rw: a file in place of the root folder itself',
      ),
    ]);
  });
});

describe("a file handle's failures, every one kept (the s2 review R1-DESIGN-079)", () => {
  const fault = (over: Omit<HandleFault, 'seen'>): void => {
    handles.faults.push({ ...over, seen: 0 });
  };
  const closeFailed = (path: string, error: Error) => ({
    level: 'error',
    event: 'plugin.close_failed',
    fields: { path, error },
  });
  const closeError = (): Error => Object.assign(new Error('EIO: i/o error, close'), { code: 'EIO' });
  const readError = (): Error => Object.assign(new Error('EIO: i/o error, read'), { code: 'EIO' });
  /** The staged copy of a space write-back's first file (helper of the archive and write-back cases). */
  const firstStaged = (path: string): boolean => /\/staging\/plugin-\d{12}\/0\.bin$/.test(path);
  /** The log line's call of `copy /roots/project/ok.txt`, and of it with the write path /channel/res. */
  const OK_COPY = { command: 'copy', sha: sha('{"src":"/roots/project/ok.txt"}'), pathsIn: ['/roots/project/ok.txt'] };
  const RES_COPY = {
    command: 'copy',
    sha: sha('{"dst":"/channel/res","src":"/roots/project/ok.txt"}'),
    pathsIn: ['/roots/project/ok.txt'],
    pathsBack: ['/channel/res'],
  };
  /** The doubles' calls of a copy whose container was made and filled but whose command never ran. */
  const NEVER_RAN = [
    ['secrets'],
    ['slot', 'fixture_cli', 'main'],
    ['create', C0],
    ['copyIn', C0, 30_000],
    ['remove', C0],
  ];
  /** The doubles' calls of a copy with the write path /channel/res that ran and was copied out, nothing written. */
  const RES_RAN = [
    ['secrets'],
    ['slot', 'fixture_cli', 'main'],
    ['create', C0],
    ['copyIn', C0, 30_000],
    ['run', C0, 30_000, 262_144],
    ['copyOut', C0, '/channel/res', 30_000],
    ['remove', C0],
  ];

  it("closes a checked file's descriptor when its fstat fails, and fails the call with the fstat's error", async () => {
    const w = await world();
    const host = join(w.project, 'ok.txt');
    await writeFile(host, 'x');
    const stat = Object.assign(new Error('EIO: i/o error, fstat'), { code: 'EIO' });
    fault({ match: (p) => p === host, nth: 1, stat });
    expect(await w.run('copy', { src: '/roots/project/ok.txt' })).toEqual({
      ok: false,
      reason: 'module_unavailable',
      detail: 'EIO: i/o error, fstat',
      logged: true,
    });
    expect(handles.closed.filter((p) => p === host)).toEqual([host]);
    expect(w.logger.entries).toEqual([failedLine(OK_COPY, 'module_unavailable', 'EIO: i/o error, fstat')]);
    expect(w.runtime.plugins).toEqual([]);
    expect(w.calls).toEqual([['secrets']]);
  });

  it('a file changed after its check whose descriptor then fails to close: the call is refused as changed, and the close is logged', async () => {
    const w = await world();
    const host = join(w.project, 'ok.txt');
    await writeFile(host, 'before');
    // Another file in its place (a new inode) once the check has passed; the copy's open of it fails to close. It is
    // written beside the file and renamed over it, so it is made while the old one still holds its inode number: a Linux
    // filesystem gives a removed file's number to the next file made, and then the two would not differ.
    w.hook = async () => {
      await writeFile(`${host}.new`, 'after!');
      await rename(`${host}.new`, host);
    };
    const close = closeError();
    fault({ match: (p) => p === host, nth: 2, close });
    expect(await w.run('copy', { src: '/roots/project/ok.txt' })).toEqual({
      ok: false,
      reason: 'path_refused',
      detail: '/roots/project/ok.txt: it changed after it was checked',
      logged: true,
    });
    expect(w.logger.entries).toEqual([
      closeFailed(host, close),
      failedLine(OK_COPY, 'path_refused', '/roots/project/ok.txt: it changed after it was checked'),
    ]);
    expect(w.calls).toEqual(NEVER_RAN);
  });

  it("a checked file's secret scan whose read and close both fail: the call fails with the read's error, and the close is logged", async () => {
    const w = await world();
    const host = join(w.project, 'ok.txt');
    await writeFile(host, 'x');
    const close = closeError();
    fault({ match: (p) => p === host, nth: 1, stream: readError(), close });
    expect(await w.run('copy', { src: '/roots/project/ok.txt' })).toEqual({
      ok: false,
      reason: 'module_unavailable',
      detail: 'EIO: i/o error, read',
      logged: true,
    });
    expect(w.logger.entries).toEqual([
      closeFailed(host, close),
      failedLine(OK_COPY, 'module_unavailable', 'EIO: i/o error, read'),
    ]);
    expect(w.calls).toEqual([['secrets']]);
  });

  it("a checked file's copy into the container whose read and close both fail: the call fails with the read's error, and the close is logged", async () => {
    const w = await world();
    const host = join(w.project, 'ok.txt');
    await writeFile(host, 'x');
    const close = closeError();
    fault({ match: (p) => p === host, nth: 2, read: readError(), close });
    expect(await w.run('copy', { src: '/roots/project/ok.txt' })).toEqual({
      ok: false,
      reason: 'module_unavailable',
      detail: 'EIO: i/o error, read',
      logged: true,
    });
    expect(w.logger.entries).toEqual([
      closeFailed(host, close),
      failedLine(OK_COPY, 'module_unavailable', 'EIO: i/o error, read'),
    ]);
    expect(w.calls).toEqual(NEVER_RAN);
  });

  it("a space write-back's staged file whose read into the archive and close both fail: the call fails with the read's error, and the close is logged", async () => {
    const w = await world();
    await writeFile(join(w.project, 'ok.txt'), 'x');
    w.runtime.onPlugin = (p) => {
      prints(p, 'done');
      p.outputs.set('/channel/res', Buffer.concat([tarFile('res', Buffer.from('B'), 0), END]));
    };
    const close = closeError();
    // The staged file's second open: the archive's read of it (the first is the write-back's own, to stage it).
    fault({ match: firstStaged, nth: 2, stream: readError(), close });
    expect(await w.run('copy', { src: '/roots/project/ok.txt', dst: '/channel/res' })).toEqual({
      ok: false,
      reason: 'module_unavailable',
      detail: 'EIO: i/o error, read',
      logged: true,
    });
    const staged = present(handles.closed.filter(firstStaged)[1], 'the archive read of the staged file');
    expect(w.logger.entries).toEqual([
      closeFailed(staged, close),
      failedLine(RES_COPY, 'module_unavailable', 'EIO: i/o error, read'),
    ]);
    expect(w.written).toEqual([]);
    expect(w.calls).toEqual([
      ['secrets'],
      ['slot', 'fixture_cli', 'main'],
      ['create', C0],
      ['copyIn', C0, 30_000],
      ['run', C0, 30_000, 262_144],
      ['copyOut', C0, '/channel/res', 30_000],
      ['write', 'main', { entries: 1, bytes: 1 }],
      ['remove', C0],
    ]);
  });

  it("a write-back that fails with an entry's file still open, whose close then fails: the call keeps its refusal, and the close is logged, not dropped", async () => {
    const w = await world();
    await writeFile(join(w.project, 'ok.txt'), 'x');
    // The entry's 3 bytes, without the rest of its block or the end blocks: its staged file is open when the copy ends.
    w.runtime.onPlugin = (p) => {
      prints(p, 'done');
      p.outputs.set('/channel/res', tarFile('res', Buffer.alloc(3, 1), 0).subarray(0, 512 + 3));
    };
    const close = closeError();
    fault({ match: firstStaged, nth: 1, close });
    expect(await w.run('copy', { src: '/roots/project/ok.txt', dst: '/channel/res' })).toEqual({
      ok: false,
      reason: 'path_refused',
      detail: 'res: the archive ends inside this entry',
      logged: true,
    });
    const staged = present(handles.closed.find(firstStaged), 'the staged file');
    expect(w.logger.entries).toEqual([
      closeFailed(staged, close),
      failedLine(RES_COPY, 'path_refused', 'res: the archive ends inside this entry'),
    ]);
    expect(handles.closed.filter(firstStaged)).toEqual([staged]);
    expect(w.calls).toEqual(RES_RAN);
  });

  it("an entry's file that fails to close at the entry's end fails the call with that close's error, and is not closed again", async () => {
    const w = await world();
    await writeFile(join(w.project, 'ok.txt'), 'x');
    w.runtime.onPlugin = (p) => {
      prints(p, 'done');
      p.outputs.set('/channel/res', Buffer.concat([tarFile('res', Buffer.from('B'), 0), END]));
    };
    fault({ match: firstStaged, nth: 1, close: closeError() });
    expect(await w.run('copy', { src: '/roots/project/ok.txt', dst: '/channel/res' })).toEqual({
      ok: false,
      reason: 'module_unavailable',
      detail: 'EIO: i/o error, close',
      logged: true,
    });
    expect(handles.closed.filter(firstStaged)).toEqual([join(w.ashaHome, 'staging', 'plugin-000000000001', '0.bin')]);
    expect(w.logger.entries).toEqual([failedLine(RES_COPY, 'module_unavailable', 'EIO: i/o error, close')]);
    expect(w.calls).toEqual(RES_RAN);
  });
});

/** A ustar header for a file `name` claiming `size` bytes, with none of them: a bound refuses it at the header. */
function claimHeader(name: string, size: number): Buffer {
  const claim = Buffer.from(tarFile(name, Buffer.alloc(0), 0).subarray(0, 512));
  claim.write(size.toString(8).padStart(11, '0') + '\0', 124, 'ascii');
  claim.fill(0x20, 148, 156);
  let sum = 0;
  for (const b of claim) sum += b;
  claim.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 'ascii');
  return claim;
}

describe('a consequential call whose command ran (the cleanup review R2-DESIGN-020: a refused write-back ended it path_refused, output_too_large or space_full, as though the command had never run)', () => {
  for (const [reason, dst, output, detail, argumentsSha256] of [
    [
      'path_refused',
      '/roots/rw/out',
      () => Buffer.concat([tarDirectory('out', 0), linkEntry('out/evil', '2', '/Users'), END]),
      'out/evil: a symbolic link is not a directory or a regular file',
      sha('{"dst":"/roots/rw/out","src":"/roots/project/ok.txt"}'),
    ],
    [
      'output_too_large',
      '/roots/rw/big',
      () => Buffer.concat([tarDirectory('big', 0), claimHeader('big/y', 1024 * 1024 * 1024 + 1)]),
      '/roots/rw/big: the command wrote more than 10000 entries or 1073741824 bytes',
      sha('{"dst":"/roots/rw/big","src":"/roots/project/ok.txt"}'),
    ],
    [
      'space_full',
      '/channel/out',
      () => Buffer.concat([tarDirectory('out', 0), claimHeader('out/y', 256_000_001)]),
      '/channel/out: the command wrote more than a file space holds (1000 entries, 256000000 bytes)',
      sha('{"dst":"/channel/out","src":"/roots/project/ok.txt"}'),
    ],
  ] as const) {
    it(`ends unknown_outcome, not ${reason}, when its write-back is refused ${reason}: that reason and its detail kept in the detail, logged once`, async () => {
      const w = await world();
      await writeFile(join(w.project, 'ok.txt'), 'x');
      w.runtime.onPlugin = (p) => {
        prints(p, 'done');
        p.outputs.set(dst, output());
      };
      expect(await w.run('copy', { src: '/roots/project/ok.txt', dst }, { consequential: true })).toEqual({
        ok: false,
        reason: 'unknown_outcome',
        detail: `${reason}: ${detail}`,
        logged: true,
      });
      // The command ran: its write path is copied out only after it has.
      expect(present(w.runtime.plugins[0], "the call's container").copiedOut).toEqual([dst]);
      expect(w.calls).toEqual([
        ['secrets'],
        ['slot', 'fixture_cli', 'main'],
        ['create', C0],
        ['copyIn', C0, 30_000],
        ['run', C0, 30_000, 262_144],
        ['copyOut', C0, dst, 30_000],
        ['remove', C0],
      ]);
      expect(w.logger.entries).toEqual([
        failedLine(
          { command: 'copy', sha: argumentsSha256, pathsIn: ['/roots/project/ok.txt'], pathsBack: [dst] },
          'unknown_outcome',
          `${reason}: ${detail}`,
        ),
      ]);
    });
  }
});

describe("a call past its bound while it waits for the space's lock (the cleanup review R2-DESIGN-021: it ended path_refused or module_unavailable, not timeout)", () => {
  const ENDED = 'the call ended before the space was free';
  const BOUND = 'the call passed its bound of 30000 ms';
  /** A wait for the space's lock that only the call's end cuts short, answered as ChannelFileSpaces answers one. */
  const waitForLock = <T>(signal: AbortSignal, answer: T): Promise<T> =>
    new Promise((resolve) => {
      signal.addEventListener(
        'abort',
        () => {
          resolve(answer);
        },
        { once: true },
      );
    });

  it("ends timeout when the bound passes while the read set's check of a channel path waits", async () => {
    const w = await world();
    let waiting!: () => void;
    const waits = new Promise<void>((resolve) => (waiting = resolve));
    w.files.readForPlugin = (_channel, _rel, _onChunk, signal) => {
      waiting();
      return waitForLock(signal, { ok: false, detail: ENDED });
    };
    const outcome = w.run('copy', { src: '/channel/ok.txt' });
    await waits;
    expect(w.timers.fire(30_000)).toBe(1);
    const detail = `${BOUND}; /channel/ok.txt: ${ENDED}`;
    expect(await outcome).toEqual({ ok: false, reason: 'timeout', detail, logged: true });
    expect(w.runtime.plugins).toEqual([]);
    expect(w.calls).toEqual([['secrets'], ['read', 'main', 'ok.txt']]);
    expect(w.logger.entries).toEqual([
      failedLine(
        { command: 'copy', sha: sha('{"src":"/channel/ok.txt"}'), pathsIn: ['/channel/ok.txt'] },
        'timeout',
        detail,
      ),
    ]);
  });

  it('ends timeout when the bound passes while the copy into the container reads a channel path again and waits', async () => {
    const w = await world();
    w.space.set('ok.txt', Buffer.concat([tarFile('ok.txt', Buffer.from('channel text'), 0), END]));
    const files = w.files;
    const check = files.readForPlugin.bind(files);
    let waiting!: () => void;
    const waits = new Promise<void>((resolve) => (waiting = resolve));
    let reads = 0;
    files.readForPlugin = (channel, rel, onChunk, signal) => {
      reads += 1;
      // The check's read gets the file; the copy's read waits for the lock.
      if (reads === 1) return check(channel, rel, onChunk, signal);
      waiting();
      return waitForLock(signal, { ok: false, detail: ENDED });
    };
    const outcome = w.run('copy', { src: '/channel/ok.txt' });
    await waits;
    expect(w.timers.fire(30_000)).toBe(1);
    const detail = `${BOUND}; /channel/ok.txt: ${ENDED}`;
    expect(await outcome).toEqual({ ok: false, reason: 'timeout', detail, logged: true });
    const plugin = present(w.runtime.plugins[0], "the call's container");
    expect({ removed: plugin.removed, copiedOut: plugin.copiedOut }).toEqual({ removed: true, copiedOut: [] });
    expect(w.calls).toEqual([
      ['secrets'],
      ['read', 'main', 'ok.txt'],
      ['slot', 'fixture_cli', 'main'],
      ['create', C0],
      ['copyIn', C0, 30_000],
      ['read', 'main', 'ok.txt'],
      ['remove', C0],
    ]);
    expect(w.logger.entries).toEqual([
      failedLine(
        { command: 'copy', sha: sha('{"src":"/channel/ok.txt"}'), pathsIn: ['/channel/ok.txt'] },
        'timeout',
        detail,
      ),
    ]);
  });

  for (const [consequential, reason, detail] of [
    [false, 'timeout', `${BOUND}; /channel/res: ${ENDED}`],
    [true, 'unknown_outcome', `timeout: ${BOUND}; /channel/res: ${ENDED}`],
  ] as const) {
    it(`ends ${reason} when the bound passes while a write-back into the space waits (consequential: ${String(consequential)})`, async () => {
      const w = await world();
      await writeFile(join(w.project, 'ok.txt'), 'x');
      w.runtime.onPlugin = (p) => {
        prints(p, 'done');
        p.outputs.set(
          '/channel/res',
          Buffer.concat([tarDirectory('res', 0), tarFile('res/b.txt', Buffer.from('B'), 0), END]),
        );
      };
      let waiting!: () => void;
      const waits = new Promise<void>((resolve) => (waiting = resolve));
      w.files.writeFromPlugin = (_channel, _adds, _archive, signal) => {
        waiting();
        return waitForLock(signal, { ok: false, reason: 'failed', detail: ENDED });
      };
      const outcome = w.run('copy', { src: '/roots/project/ok.txt', dst: '/channel/res' }, { consequential });
      await waits;
      expect(w.timers.fire(30_000)).toBe(1);
      expect(await outcome).toEqual({ ok: false, reason, detail, logged: true });
      expect(w.calls).toEqual([
        ['secrets'],
        ['slot', 'fixture_cli', 'main'],
        ['create', C0],
        ['copyIn', C0, 30_000],
        ['run', C0, 30_000, 262_144],
        ['copyOut', C0, '/channel/res', 30_000],
        ['write', 'main', { entries: 2, bytes: 1 }],
        ['remove', C0],
      ]);
      expect(w.logger.entries).toEqual([
        failedLine(
          {
            command: 'copy',
            sha: sha('{"dst":"/channel/res","src":"/roots/project/ok.txt"}'),
            pathsIn: ['/roots/project/ok.txt'],
            pathsBack: ['/channel/res'],
          },
          reason,
          detail,
        ),
      ]);
    });
  }
});

describe("a write-back's leftovers on the host (the cleanup review R2-DESIGN-023: a removal that failed in its finally replaced the write-back's own failure, which was never logged, and the removals after it were not tried)", () => {
  const removalError = (): Error => Object.assign(new Error('EACCES: permission denied, rm'), { code: 'EACCES' });

  it('a refused write-back whose first temporary file fails to be removed keeps its refusal; that removal is logged plugin.cleanup_failed, and the rest are still removed', async () => {
    const w = await world();
    await writeFile(join(w.project, 'ok.txt'), 'x');
    w.runtime.onPlugin = (p) => {
      prints(p, 'done');
      p.outputs.set(
        '/roots/rw/out',
        Buffer.concat([
          tarDirectory('out', 0),
          tarFile('out/a.txt', Buffer.from('A'), 0),
          tarFile('out/b.txt', Buffer.from('B'), 0),
          linkEntry('out/evil', '2', '/Users'),
          END,
        ]),
      );
    };
    // The write-back's ids: the container's is the call's first draw, the staging folder's its second, the temps' its third.
    const first = join(w.rw, 'out', '.asha-plugin-000000000002-0.tmp');
    const second = join(w.rw, 'out', '.asha-plugin-000000000002-1.tmp');
    const stageDir = join(w.ashaHome, 'staging', 'plugin-000000000001');
    const error = removalError();
    handles.removals.push({ match: (path) => path === first, error });
    const detail = 'out/evil: a symbolic link is not a directory or a regular file';
    expect(await w.run('copy', { src: '/roots/project/ok.txt', dst: '/roots/rw/out' })).toEqual({
      ok: false,
      reason: 'path_refused',
      detail,
      logged: true,
    });
    expect(handles.removed).toEqual([first, second, stageDir]);
    expect(await readdir(join(w.rw, 'out'))).toEqual(['.asha-plugin-000000000002-0.tmp']);
    expect(w.calls).toEqual([
      ['secrets'],
      ['slot', 'fixture_cli', 'main'],
      ['create', C0],
      ['copyIn', C0, 30_000],
      ['run', C0, 30_000, 262_144],
      ['copyOut', C0, '/roots/rw/out', 30_000],
      ['remove', C0],
    ]);
    expect(w.logger.entries).toEqual([
      { level: 'error', event: 'plugin.cleanup_failed', fields: { path: first, error } },
      failedLine(
        {
          command: 'copy',
          sha: sha('{"dst":"/roots/rw/out","src":"/roots/project/ok.txt"}'),
          pathsIn: ['/roots/project/ok.txt'],
          pathsBack: ['/roots/rw/out'],
        },
        'path_refused',
        detail,
      ),
    ]);
  });

  it("a write-back that succeeded whose staging folder fails to be removed fails the call with that removal's error, logged once, by plugin.failed", async () => {
    const w = await world();
    await writeFile(join(w.project, 'ok.txt'), 'x');
    w.runtime.onPlugin = (p) => {
      prints(p, 'done');
      p.outputs.set(
        '/channel/res',
        Buffer.concat([tarDirectory('res', 0), tarFile('res/b.txt', Buffer.from('B'), 0), END]),
      );
    };
    const stageDir = join(w.ashaHome, 'staging', 'plugin-000000000001');
    const error = removalError();
    handles.removals.push({ match: (path) => path === stageDir, error });
    expect(await w.run('copy', { src: '/roots/project/ok.txt', dst: '/channel/res' })).toEqual({
      ok: false,
      reason: 'module_unavailable',
      detail: 'EACCES: permission denied, rm',
      logged: true,
    });
    expect(w.written.map(contents)).toEqual([
      [
        { name: 'channel/res', type: '5', uid: 1000, size: 0, data: '' },
        { name: 'channel/res/b.txt', type: '0', uid: 1000, size: 1, data: 'B' },
      ],
    ]);
    expect(handles.removed).toEqual([stageDir]);
    expect(w.calls).toEqual([
      ['secrets'],
      ['slot', 'fixture_cli', 'main'],
      ['create', C0],
      ['copyIn', C0, 30_000],
      ['run', C0, 30_000, 262_144],
      ['copyOut', C0, '/channel/res', 30_000],
      ['write', 'main', { entries: 2, bytes: 1 }],
      ['remove', C0],
    ]);
    expect(w.logger.entries).toEqual([
      failedLine(
        {
          command: 'copy',
          sha: sha('{"dst":"/channel/res","src":"/roots/project/ok.txt"}'),
          pathsIn: ['/roots/project/ok.txt'],
          pathsBack: ['/channel/res'],
        },
        'module_unavailable',
        'EACCES: permission denied, rm',
      ),
    ]);
  });
});

describe("the call's other ends (R30): abandoned, its plugin not ready, its container's removal failing", () => {
  it('ends module_unavailable when the call is abandoned while its command runs (its agent gone, or the daemon stopping), the container removed', async () => {
    const w = await world();
    let running!: () => void;
    const started = new Promise<void>((resolve) => (running = resolve));
    w.runtime.onPlugin = (p) => {
      // As the real runtime's run does: killed at the signal's abort, rejecting with its reason.
      p.run = (_container, signal) =>
        new Promise((_resolve, reject) => {
          running();
          signal.addEventListener(
            'abort',
            () => {
              reject(signal.reason as Error);
            },
            { once: true },
          );
        });
    };
    const abandon = new AbortController();
    const outcome = w.run('say', { text: 'go' }, { abandon: abandon.signal });
    await started;
    abandon.abort();
    const detail = 'abandoned: its agent left, or the daemon is stopping';
    expect(await outcome).toEqual({ ok: false, reason: 'module_unavailable', detail, logged: true });
    expect(w.runtime.plugins.map((p) => p.removed)).toEqual([true]);
    expect(w.calls).toEqual([
      ['secrets'],
      ['slot', 'fixture_cli', 'main'],
      ['create', C0],
      ['copyIn', C0, 30_000],
      ['run', C0, 30_000, 262_144],
      ['remove', C0],
    ]);
    expect(w.logger.entries).toEqual([
      failedLine({ command: 'say', sha: sha('{"text":"go"}') }, 'module_unavailable', detail),
    ]);
  });

  it('ends module_unavailable, making no container, when the plugin has no slot ready on the channel', async () => {
    const w = await world();
    w.slot = undefined;
    const detail = 'plugin fixture_cli is not ready on channel main';
    expect(await w.run('say', { text: 'hi' })).toEqual({
      ok: false,
      reason: 'module_unavailable',
      detail,
      logged: true,
    });
    expect(w.runtime.plugins).toEqual([]);
    expect(w.calls).toEqual([['secrets'], ['slot', 'fixture_cli', 'main']]);
    expect(w.logger.entries).toEqual([
      failedLine({ command: 'say', sha: sha('{"text":"hi"}') }, 'module_unavailable', detail),
    ]);
  });

  it('logs plugin.remove_failed when its container fails to be removed, the call keeping its answer', async () => {
    const w = await world();
    const gone = new Error('docker rm --force asha-plugin-fixture_cli-000000000000 failed: the VM stopped');
    const make = w.runtime.pluginContainer.bind(w.runtime);
    w.runtime.pluginContainer = (spec) => {
      const c = make(spec);
      return { ...c, remove: () => c.remove().then(() => Promise.reject(gone)) };
    };
    w.runtime.onPlugin = (p) => {
      prints(p, 'ok');
    };
    expect(await w.run('say', { text: 'hi' })).toEqual({
      ok: true,
      result: { exit_code: 0, stdout: 'ok', stderr: '' },
    });
    expect(w.calls).toEqual([
      ['secrets'],
      ['slot', 'fixture_cli', 'main'],
      ['create', C0],
      ['copyIn', C0, 30_000],
      ['run', C0, 30_000, 262_144],
      ['remove', C0],
    ]);
    expect(w.logger.entries).toEqual([
      calledLine({ command: 'say', sha: sha('{"text":"hi"}') }, 0),
      { level: 'error', event: 'plugin.remove_failed', fields: { plugin: 'fixture_cli', error: gone } },
    ]);
  });
});

describe("a container call's failure, no host path in its detail (R3-SECURITY-001)", () => {
  it('answers arguments that are not an object as data, the mapping of its detail keeping no path of theirs', async () => {
    const w = await world();
    const refused = {
      ok: false,
      reason: 'invalid_arguments',
      detail: 'argument  the arguments are not a JSON object',
      logged: true,
    };
    expect([await w.run('say', null), await w.run('say', '/etc/hosts')]).toEqual([refused, refused]);
    expect(w.calls).toEqual([]);
    expect(w.logger.entries).toEqual([
      failedLine({ command: 'say', sha: sha('null') }, 'invalid_arguments', refused.detail),
      failedLine({ command: 'say', sha: sha('"/etc/hosts"') }, 'invalid_arguments', refused.detail),
    ]);
  });

  it('names the model cache, a root and the home as the agent knows them, and any other host path as <host path>', async () => {
    const w = await world();
    await writeFile(join(w.project, 'ok.txt'), 'project text');
    const stderr =
      `docker cp: ${join(w.home, 'models', 'x')}: ${join(w.project, 'ok.txt')} in ${join(w.home, 'Library', 'y')} ` +
      'and /var/lib/docker/overlay2/abc/merged: no space left';
    const runtime = w.runtime;
    const make = runtime.pluginContainer.bind(runtime);
    runtime.pluginContainer = (spec) => ({
      ...make(spec),
      copyIn: () => Promise.resolve({ kind: 'exited', code: 1, stderr }),
    });
    const outcome = await w.run('copy', { src: '/roots/project/ok.txt' });
    expect(outcome).toEqual({
      ok: false,
      reason: 'module_unavailable',
      detail:
        'the copy into the container failed: docker cp: $ASHA_MODELS_DIR/x: /roots/project/ok.txt in ~/Library/y ' +
        'and <host path>: no space left',
      logged: true,
    });
    expect(JSON.stringify(outcome)).not.toContain(w.home);
    expect(JSON.stringify(outcome)).not.toMatch(/\/(Users|var|private)\//);
    // The container made for the call is removed after its copy in failed.
    expect(w.calls).toEqual([
      ['secrets'],
      ['slot', 'fixture_cli', 'main'],
      ['create', C0],
      ['copyIn', C0, 30_000],
      ['remove', C0],
    ]);
    // The log keeps the host's own detail, every path in it.
    expect(w.logger.entries).toEqual([
      failedLine(
        {
          command: 'copy',
          sha: sha('{"src":"/roots/project/ok.txt"}'),
          pathsIn: ['/roots/project/ok.txt'],
        },
        'module_unavailable',
        `the copy into the container failed: ${stderr}`,
      ),
    ]);
  });
});
