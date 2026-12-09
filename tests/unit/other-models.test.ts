// The model servers on this machine that this daemon does not own (the web plan cloud-connect-wake-telemetry R28 as
// amended 2026-12-07; the owner, 2026-12-07, on a card reading GPU 100% beside "No models loaded"). The process table
// below is the studio's of that evening, cut down: this daemon (500) with its own llama-server under a shell wrapper,
// a second asha daemon (600) running an eval's llama-server and image pipeline, the owner's own llama-server, Ollama,
// an MLX server, and processes that only mention a server in their arguments.

import { describe, expect, it } from 'vitest';

import {
  MAX_OTHERS,
  MAX_PROCESSES,
  OtherModels,
  PS,
  PS_ARGS,
  SCAN_EVERY_MS,
  SCAN_TIMEOUT_MS,
  othersListOk,
  readProcessTable,
  serverKind,
  type OtherModel,
} from '../../src/daemon/cloud/other-models.js';
import type { CatalogueEntry } from '../../src/daemon/definitions/index.js';
import { CommandTimedOut, type CommandResult, type CommandRunner } from '../../src/daemon/process/index.js';
import { RecordingLogger } from '../helpers/fakes.js';

/** The catalogue's qwen3-vl-8b-instruct-q4_k_m, cut to what naming reads: its tree digest is the studio's folder. */
const QWEN: CatalogueEntry = {
  id: 'qwen3-vl-8b-instruct-q4_k_m',
  kind: 'chat',
  repo: 'Qwen/Qwen3-VL-8B-Instruct-GGUF',
  files: [
    {
      path: 'Qwen3VL-8B-Instruct-Q4_K_M.gguf',
      size: 5_027_784_096,
      sha256: '3b9ad8f63a0dfbfb3ba7c4fc96a1bd4bb7a8a0d4b6d0b0b14a1ad0d0b5c8c8a2',
    },
  ],
} as unknown as CatalogueEntry;

/** A hosted entry of the same id shape: never a llama-server's model, so never a name for one. */
const HOSTED: CatalogueEntry = {
  id: 'hidream-i1-fast',
  kind: 'hosted',
  repo: 'HiDream-ai/HiDream-I1-Fast',
  files: QWEN.files,
} as unknown as CatalogueEntry;

/** QWEN's tree digest, from its one file by `shasum -a 256` of "<path>\0<sha256>\n". */
const QWEN_DIR = 'sha256-f538078029bd2c2fc34b465f84b367ade03d4a32baa510163d89ed29428fa7be';
const STORE = '/Users/u/.simplyautonomous/harness/models';
const WRAPPER = '/bin/dash -c leader=$(ps -o pgid= -p $$) exec "$@" sh';

const STUDIO = [
  // This daemon and its own server, under its shell wrapper: in `loaded` already.
  '  500     1  336320 node /Users/u/asha/harness/dist/src/cli/main.js --server',
  `  501   500    1616 ${WRAPPER} /opt/homebrew/bin/llama-server --model ${STORE}/${QWEN_DIR}/x.gguf --alias ${QWEN.id}`,
  `  502   501 9000000 /opt/homebrew/bin/llama-server --model ${STORE}/${QWEN_DIR}/x.gguf --alias ${QWEN.id}`,
  // A second asha daemon's eval: its llama-server, by the catalogue's entry, and its image pipeline.
  '  600     1  244096 /usr/local/bin/node /Users/u/asha-work/run/harness/dist/src/cli/main.js --server',
  `  601   600    1616 ${WRAPPER} llama-server --model ${STORE}/${QWEN_DIR}/Qwen3VL-8B-Instruct-Q4_K_M.gguf`,
  `  602   601 21973264 llama-server --model ${STORE}/${QWEN_DIR}/Qwen3VL-8B-Instruct-Q4_K_M.gguf --alias ${QWEN.id} --port 0`,
  `  603   600    1584 ${WRAPPER} /opt/homebrew/bin/Python -I -B /tmp/run/modules/image_generation/python/images/serve.py`,
  `  604   603 8476336 /opt/homebrew/Cellar/python@3.14/3.14.0/bin/Python -I -B /tmp/run/modules/image_generation/python/images/serve.py --model hidream-i1-fast=${STORE}/sha256-aa`,
  // The owner's own server: no alias the catalogue knows, a file of its own.
  '  700     1 419430400 /opt/llama/bin/llama-server -m /Volumes/m/DeepSeek-V4.1-Flash-UD-Q4_K_XL-00001-of-00009.gguf --port 11436',
  // Ollama: its app and its server hold no model; its runner holds one.
  '  800     1   39584 /Applications/Ollama.app/Contents/MacOS/Ollama hidden',
  '  801     1   30832 /Applications/Ollama.app/Contents/Resources/ollama serve',
  '  802   801 2097152 /Applications/Ollama.app/Contents/Resources/ollama runner --model /Users/u/.ollama/models/blobs/sha256-ab --port 50000',
  // Only mentions: a search, an editor, a shell's history.
  '  900   899    1000 grep llama-server',
  '  901   899    1000 vim /tmp/modules/image_generation/python/images/serve.py',
  '  902     1    1000 zsh -c ollama runner',
].join('\n');

/** A clock whose timers run only when a test moves it. */
class Clock {
  at = 1_000;
  private timers: { at: number; run: () => void; cancelled: boolean }[] = [];
  readonly elapsed = (): number => this.at;
  readonly schedule = (run: () => void, ms: number): (() => void) => {
    const timer = { at: this.at + ms, run, cancelled: false };
    this.timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  };
  advance(ms: number): void {
    this.at += ms;
    const due = this.timers.filter((timer) => !timer.cancelled && timer.at <= this.at);
    this.timers = this.timers.filter((timer) => !due.includes(timer));
    due.forEach((timer) => {
      timer.run();
    });
  }
  pending(): number {
    return this.timers.filter((timer) => !timer.cancelled).length;
  }
}

type Run = (command: string, args: readonly string[]) => Promise<CommandResult>;

/** A runner whose `run` is `run`, recording each call. */
function runner(run: Run): { runner: CommandRunner; calls: [string, readonly string[], number][] } {
  const calls: [string, readonly string[], number][] = [];
  return {
    calls,
    runner: {
      run: (command, args, options) => {
        calls.push([command, args, options.timeoutMs]);
        return run(command, args);
      },
      stream: () => Promise.reject(new Error('the scan never streams')),
    },
  };
}

const ok =
  (stdout: string): Run =>
  () =>
    Promise.resolve({ code: 0, stdout, stderr: '' });

function world(
  run: Run,
  options: {
    readonly platform?: NodeJS.Platform;
    readonly entry?: (id: string) => Promise<CatalogueEntry | undefined>;
    readonly packs?: readonly string[];
  } = {},
) {
  const clock = new Clock();
  const logger = new RecordingLogger();
  const fake = runner(run);
  /** Every id the catalogue was asked for, in order. */
  const looked: string[] = [];
  const entry = options.entry ?? ((id: string) => Promise.resolve([QWEN, HOSTED].find((each) => each.id === id)));
  const others = new OtherModels({
    runner: fake.runner,
    platform: options.platform ?? 'darwin',
    ownPid: 500,
    entry: (id) => {
      looked.push(id);
      return entry(id);
    },
    packs: () => options.packs ?? ['image_generation', 'pack_a', 'pack_b'],
    clock,
    logger,
  });
  const logged = (): unknown[] => logger.entries.map((each) => [each.level, each.event, each.fields['reason']]);
  /** The logged error of entry `at`: its name, message and its cause's message, or undefined for none. */
  const loggedError = (at: number): unknown => {
    const error = logger.entries[at]?.fields['error'];
    if (!(error instanceof Error)) return error;
    return [error.name, error.message, error.cause instanceof Error ? error.cause.message : error.cause];
  };
  return { clock, logger, others, calls: fake.calls, logged, looked, loggedError };
}

describe('the other model servers on the machine (R28 as amended 2026-12-07)', () => {
  it("names the studio's: another daemon's chat model and pipeline, the owner's server and Ollama's runner", async () => {
    const { others, calls, logged } = world(ok(STUDIO));
    const expected: OtherModel[] = [
      { name: null, program: 'llama-server', gib: 400 },
      { name: 'Qwen3-VL-8B-Instruct', program: 'llama-server', gib: 21 },
      { name: 'image_generation', program: 'asha', gib: 8.1 },
      { name: null, program: 'ollama', gib: 2 },
    ];
    expect(await others.read()).toEqual(expected);
    expect(othersListOk(expected)).toBe(true);
    expect(calls).toEqual([['/bin/ps', ['-axww', '-o', 'pid=,ppid=,rss=,args='], 2_000]]);
    expect([PS, PS_ARGS, SCAN_TIMEOUT_MS, SCAN_EVERY_MS, MAX_OTHERS, MAX_PROCESSES]).toEqual([
      '/bin/ps',
      ['-axww', '-o', 'pid=,ppid=,rss=,args='],
      2_000,
      10_000,
      4,
      8_192,
    ]);
    expect(logged()).toEqual([]);
  });

  it('leaves out every process below this daemon, at any depth, and keeps one whose daemon is gone', async () => {
    const table = [
      '  500     1 1 node main.js --server',
      '  510   500 1 /bin/sh -c x',
      '  511   510 1 /bin/sh -c y',
      `  512   511 1048576 llama-server --model ${STORE}/${QWEN_DIR}/x.gguf --alias ${QWEN.id}`,
      // The orphan of a daemon that exited: launchd's child now, so another program's.
      `  513     1 1048576 llama-server --model ${STORE}/${QWEN_DIR}/x.gguf --alias ${QWEN.id}`,
    ].join('\n');
    const { others } = world(ok(table));
    expect(await others.read()).toEqual([{ name: 'Qwen3-VL-8B-Instruct', program: 'llama-server', gib: 1 }]);
  });

  it('follows a cycle of parents no further than its bound, and reads the server as another program', async () => {
    const table = ['  20  21 1048576 ollama runner --model m', '  21  20 1 /bin/sh'].join('\n');
    const { others } = world(ok(table));
    expect(await others.read()).toEqual([{ name: null, program: 'ollama', gib: 1 }]);
  });

  it("names a llama-server by its alias's entry only where its model is in that entry's folder", async () => {
    const table = [
      // The alias of the catalogue, a model of another folder: not named by it.
      `  10 1 1048576 llama-server --model ${STORE}/sha256-0000/x.gguf --alias ${QWEN.id}`,
      // A hosted entry's id: no llama-server serves one.
      `  11 1 2097152 llama-server --model ${STORE}/${QWEN_DIR}/x.gguf --alias hidream-i1-fast`,
      // An alias that is no id, and --alias= written whole with the folder: named.
      `  12 1 3145728 llama-server --model=${STORE}/${QWEN_DIR}/x.gguf --alias=${QWEN.id}`,
      `  13 1 4194304 llama-server -m ${STORE}/${QWEN_DIR}/x.gguf -a Qwen/Model`,
      // An alias that would climb out of the catalogue's folder: never looked up.
      `  14 1 1048576 llama-server -m ${STORE}/${QWEN_DIR}/x.gguf -a ../../x`,
    ].join('\n');
    const { others, looked } = world(ok(table));
    expect(await others.read()).toEqual([
      { name: null, program: 'llama-server', gib: 4 },
      { name: 'Qwen3-VL-8B-Instruct', program: 'llama-server', gib: 3 },
      { name: null, program: 'llama-server', gib: 2 },
      { name: null, program: 'llama-server', gib: 1 },
    ]);
    // Only the aliases that are ids are looked up: never `Qwen/Model` or `../../x`.
    expect(looked).toEqual([QWEN.id, 'hidream-i1-fast', QWEN.id]);
  });

  it('sends the four with the most memory, then by program and name', async () => {
    const table = [
      '  1 0 1048576 ollama runner',
      '  2 0 1048576 mlx_lm.server --model a',
      '  3 0 1048576 /usr/bin/python3 -m mlx_vlm.server --model b',
      '  4 0 5242880 /usr/bin/python3 /x/modules/pack_b/python/env/serve.py',
      '  5 0 5242880 /usr/bin/python3 /x/modules/pack_a/python/env/serve.py',
    ].join('\n');
    const { others } = world(ok(table));
    expect(await others.read()).toEqual([
      { name: 'pack_a', program: 'asha', gib: 5 },
      { name: 'pack_b', program: 'asha', gib: 5 },
      { name: null, program: 'mlx', gib: 1 },
      { name: null, program: 'mlx', gib: 1 },
    ]);
  });

  it("names a pipeline by its pack only where the pack is this harness's own, never a folder of another program's", async () => {
    const table = [
      '  4 0 5242880 /usr/bin/python3 /x/modules/image_generation/python/env/serve.py',
      '  5 0 4194304 /usr/bin/python3 /Users/someone/modules/acme-private/python/env/serve.py',
    ].join('\n');
    const { others } = world(ok(table), { packs: ['image_generation'] });
    expect(await others.read()).toEqual([
      { name: 'image_generation', program: 'asha', gib: 5 },
      { name: null, program: 'asha', gib: 4 },
    ]);
  });

  it('scans at most once every 10 s, one scan for reads at once', async () => {
    const { others, calls, clock } = world(ok(STUDIO));
    const [first, second] = await Promise.all([others.read(), others.read()]);
    expect(second).toBe(first);
    clock.advance(SCAN_EVERY_MS - 1);
    await others.read();
    expect(calls).toHaveLength(1);
    clock.advance(1);
    await others.read();
    expect(calls).toHaveLength(2);
  });
});

describe('a scan that fails is no entry, and never a failed sample', () => {
  it.each([
    [
      'a non-zero exit',
      (): Promise<CommandResult> => Promise.resolve({ code: 1, stdout: STUDIO, stderr: 'x' }),
      'exit',
    ],
    ['a throw', (): Promise<CommandResult> => Promise.reject(new Error('spawn ps ENOENT')), 'exit'],
    [
      "the runner's own bound",
      (): Promise<CommandResult> => Promise.reject(new CommandTimedOut(PS, PS_ARGS, SCAN_TIMEOUT_MS)),
      'timeout',
    ],
  ])('reads none on %s, logged once an hour', async (name, run, reason) => {
    const { others, clock, logged, loggedError } = world(run);
    expect(await others.read()).toEqual([]);
    clock.advance(SCAN_EVERY_MS);
    expect(await others.read()).toEqual([]);
    expect(logged()).toEqual([['error', 'cloud.others_unread', reason]]);
    const causes: Record<string, unknown> = {
      'a non-zero exit': undefined,
      'a throw': 'spawn ps ENOENT',
      "the runner's own bound": new CommandTimedOut(PS, PS_ARGS, SCAN_TIMEOUT_MS).message,
    };
    expect(loggedError(0)).toEqual(['ScanFailed', `the process table could not be read: ${reason}`, causes[name]]);
    clock.advance(3_600_000);
    await others.read();
    expect(logged()).toEqual([
      ['error', 'cloud.others_unread', reason],
      ['error', 'cloud.others_unread', reason],
    ]);
  });

  it('reads none when the scan outlasts its 2 s, and the late answer changes nothing', async () => {
    let answer: ((result: CommandResult) => void) | undefined;
    const { others, clock, logged, loggedError } = world(
      () =>
        new Promise((resolve) => {
          answer = resolve;
        }),
    );
    const read = others.read();
    clock.advance(SCAN_TIMEOUT_MS - 1);
    clock.advance(1);
    expect(await read).toEqual([]);
    expect(logged()).toEqual([['error', 'cloud.others_unread', 'timeout']]);
    expect(loggedError(0)).toEqual(['ScanFailed', 'the process table could not be read: timeout', undefined]);
    answer?.({ code: 0, stdout: STUDIO, stderr: '' });
    expect(await others.read()).toEqual([]);
    expect(clock.pending()).toBe(0);
  });

  it('cancels its bound when the scan ends first', async () => {
    const { others, clock } = world(ok(STUDIO));
    await others.read();
    expect(clock.pending()).toBe(0);
  });

  it('reads none on any platform but macOS, warned once, and runs nothing', async () => {
    const { others, calls, logged, clock } = world(ok(STUDIO), { platform: 'linux' });
    expect(await others.read()).toEqual([]);
    clock.advance(SCAN_EVERY_MS);
    await others.read();
    expect(calls).toEqual([]);
    expect(logged()).toEqual([['warn', 'cloud.others_unread', 'platform']]);
  });

  it('names nothing from a catalogue that fails, logged, and still sends the server', async () => {
    const { others, logged, loggedError } = world(ok(STUDIO), {
      entry: () => Promise.reject(new Error('EACCES catalogue')),
    });
    expect(await others.read()).toEqual([
      { name: null, program: 'llama-server', gib: 400 },
      { name: null, program: 'llama-server', gib: 21 },
      { name: 'image_generation', program: 'asha', gib: 8.1 },
      { name: null, program: 'ollama', gib: 2 },
    ]);
    expect(logged()).toEqual([['error', 'cloud.others_unread', 'catalogue']]);
    expect(loggedError(0)).toEqual(['Error', 'EACCES catalogue', undefined]);
  });

  it('skips a line it cannot read, warned, and reads the rest', async () => {
    const { others, logged } = world(ok(`PID PPID RSS ARGS\n  7 1 1048576 ollama runner\n`));
    expect(await others.read()).toEqual([{ name: null, program: 'ollama', gib: 1 }]);
    expect(logged()).toEqual([['warn', 'cloud.others_unread', 'malformed']]);
  });

  it(`reads no more than ${String(MAX_PROCESSES)} processes, warned`, async () => {
    const filler = Array.from({ length: MAX_PROCESSES }, (_, at) => `  ${String(at + 2)} 1 1 /bin/sh`);
    const { others, logged } = world(ok([...filler, '  9999 1 1048576 ollama runner'].join('\n')));
    expect(await others.read()).toEqual([]);
    expect(logged()).toEqual([['warn', 'cloud.others_unread', 'too_many']]);
  });
});

describe("a command line's server, by its program's own name", () => {
  it.each([
    ['/opt/homebrew/bin/llama-server -m /a/b.gguf -a x', { program: 'llama-server', alias: 'x', model: '/a/b.gguf' }],
    ['llama-server --port 1', { program: 'llama-server', alias: undefined, model: undefined }],
    ['/x/ollama runner --model m', { program: 'ollama' }],
    ['/x/bin/mlx_lm.server --model a', { program: 'mlx' }],
    ['python3.12 -m mlx_lm.generate', { program: 'mlx' }],
    ['/x/Python -I /t/modules/image_generation/python/images/serve.py', { program: 'asha', pack: 'image_generation' }],
  ])('reads %s', (args, kind) => {
    expect(serverKind(args)).toEqual(kind);
  });

  it.each([
    '/bin/dash -c x llama-server --model /a/b.gguf',
    'ollama serve',
    '/Applications/Ollama.app/Contents/MacOS/Ollama hidden',
    'node /x/modules/a/python/b/serve.py',
    'python3 /x/serve.py',
    'python3 -m mlx.server',
    'grep mlx_lm.server',
    '',
  ])('reads %j as no server', (args) => {
    expect(serverKind(args)).toBeUndefined();
  });

  it('reads the table: three numbers and the command line, at most its bound', () => {
    expect(readProcessTable('  1   0  2 a b\nbad\n\n  3 1 4 c')).toEqual({
      rows: [
        { pid: 1, ppid: 0, rssKiB: 2, args: 'a b' },
        { pid: 3, ppid: 1, rssKiB: 4, args: 'c' },
      ],
      malformed: 1,
      truncated: false,
    });
  });
});

describe("the sample's others, of their form", () => {
  it.each([
    [[], true],
    [[{ name: 'Qwen3-VL-8B-Instruct', program: 'llama-server', gib: 21 }], true],
    [[{ name: null, program: 'asha', gib: 4096 }], true],
    [[{ name: null, program: 'comfyui', gib: 1 }], false],
    [[{ name: 'a/b', program: 'ollama', gib: 1 }], false],
    [[{ name: '', program: 'ollama', gib: 1 }], false],
    [[{ name: null, program: 'ollama', gib: 4097 }], false],
    [[{ name: null, program: 'ollama', gib: Number.NaN }], false],
    [[{ name: null, program: 'ollama', gib: 1, pid: 2 }], false],
    [[{ name: null, program: 'ollama' }], false],
    [Array.from({ length: 5 }, () => ({ name: null, program: 'ollama', gib: 1 })), false],
    [{ name: null, program: 'ollama', gib: 1 }, false],
  ])('takes %j: %s', (value, taken) => {
    expect(othersListOk(value)).toBe(taken);
  });
});
