// The Video Generation studio files' preflight (tests/studio/video-preflight.ts; docs/plans/archive/video-generation.md R22):
// its decision, a plain function — any llama-server up that is neither the permanent tenant on port 28181 nor a Pico
// eval server (by its model argument) refuses, however little it holds resident; else the launch's budget less what the permitted servers hold,
// against the video environment's memoryGiB, exactly at its edge — with the message naming each server by pid, size,
// port and weights, and the owner's action; what a foreign server's command line yields (its port, its weights' file
// name and whether it is permitted), never the command itself, which holds another machine's home paths; its read of
// one `ps` line; its record of the host through a fake read, never the host itself; and the whole preflight with its
// machine, colima and team reads injected, over a pack of the shipped tree's shape written here — over the
// video_generation pack itself, and the need read from its manifest, the internal
// tests/unit/video-preflight-tree.test.ts's, since the published tree holds no video_generation pack (oss-release R12).

import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  foreignServerOf,
  hostMemory,
  llamaServersOf,
  preflightProblem,
  videoPack,
  videoPreflight,
  type HostRead,
} from '../studio/video-preflight.js';

/** Appendix B's studio budget (512 GiB less the system's 4, colima's 96 and the chat model's 19) and the video
 * environment's memoryGiB (199 since P1's runs 12 and 13), which the internal tests/unit/video-preflight-tree.test.ts
 * holds to the video_generation pack's manifest (the published tree holds no such pack; oss-release R12). */
const BUDGET_GIB = 393;
const NEED_GIB = 199;
const TENANT = { pid: 36675, residentGiB: 0.01, port: null, weights: 'deepseek.gguf', permitted: false };
const PERMANENT = { pid: 77, residentGiB: 9.25, port: 28181, weights: 'p.gguf', permitted: true };
const PICO = { pid: 88, residentGiB: 25.6, port: null, weights: 'm.gguf', permitted: true };
const ACTION =
  'The likely holder is the studio’s DeepSeek tenant: ask the owner to stop it before a video run (docs/plans/archive/video-generation.md R22). This run stops, signals and reconfigures nothing.';

describe('the video studio preflight (video-generation R22)', () => {
  it('passes with exactly the need left beside the permitted servers, and with none; refuses a hundredth short', () => {
    expect([
      preflightProblem({ budgetGiB: BUDGET_GIB, needGiB: NEED_GIB, foreign: [] }),
      preflightProblem({ budgetGiB: BUDGET_GIB, needGiB: NEED_GIB, foreign: [{ ...PERMANENT, residentGiB: 194 }] }),
      preflightProblem({ budgetGiB: BUDGET_GIB, needGiB: NEED_GIB, foreign: [{ ...PERMANENT, residentGiB: 194.01 }] }),
    ]).toEqual([
      undefined,
      undefined,
      [
        "The video pack needs 199 GiB and 198.99 GiB is left: the launch's budget of 393 GiB less 194.01 GiB held by llama-servers this run did not start:",
        '  pid 77, 194.01 GiB, port 28181, weights p.gguf',
        ACTION,
      ].join('\n'),
    ]);
  });

  it('sums every permitted server’s resident size, not the first’s: 9.25 and 25.6 leave a hundredth short (0e6aed8b’s short review, R1-ASR-001)', () => {
    expect([
      preflightProblem({ budgetGiB: 233.85, needGiB: NEED_GIB, foreign: [PERMANENT, PICO] }),
      preflightProblem({ budgetGiB: 233.84, needGiB: NEED_GIB, foreign: [PERMANENT, PICO] }),
    ]).toEqual([
      undefined,
      [
        "The video pack needs 199 GiB and 198.99 GiB is left: the launch's budget of 233.84 GiB less 34.85 GiB held by llama-servers this run did not start:",
        '  pid 77, 9.25 GiB, port 28181, weights p.gguf',
        '  pid 88, 25.6 GiB, no --port, weights m.gguf',
        ACTION,
      ].join('\n'),
    ]);
  });

  it('reads a command line into its port, its weights’ file name and whether it is permitted: the tenant on port 28181 with any arguments after it, a Pico server only by its model argument', () => {
    const of = (c: string) => [c, foreignServerOf(`/opt/llama/llama-server ${c}`)];
    expect(
      [
        '--port 28181 -c 4096',
        '-m /m/pico-v3/x.gguf',
        '--model /m/pico-v12/x.gguf',
        '-m /m/pico/x.gguf',
        '--log-file /l/pico-v3/x -m d.gguf',
        '-m d.gguf --port 281810',
        '-hf org/m --port=28181',
      ].map(of),
    ).toEqual([
      ['--port 28181 -c 4096', { port: 28181, weights: null, permitted: true }],
      ['-m /m/pico-v3/x.gguf', { port: null, weights: 'x.gguf', permitted: true }],
      ['--model /m/pico-v12/x.gguf', { port: null, weights: 'x.gguf', permitted: true }],
      ['-m /m/pico/x.gguf', { port: null, weights: 'x.gguf', permitted: false }],
      ['--log-file /l/pico-v3/x -m d.gguf', { port: null, weights: 'd.gguf', permitted: false }],
      ['-m d.gguf --port 281810', { port: 281810, weights: 'd.gguf', permitted: false }],
      // The `=` form is neither read nor permitted, as P1's guard.sh reads none.
      ['-hf org/m --port=28181', { port: null, weights: null, permitted: false }],
    ]);
  });

  it('refuses exactly the servers not permitted, whatever their port or weights', () => {
    const refused = (permitted: boolean): boolean =>
      preflightProblem({ budgetGiB: BUDGET_GIB, needGiB: NEED_GIB, foreign: [{ ...PERMANENT, permitted }] }) !==
      undefined;
    expect([refused(true), refused(false)]).toEqual([false, true]);
  });

  it('refuses any other server whatever its resident size — an mmap’d tenant at 0.01 GiB — naming only it', () => {
    expect([
      preflightProblem({ budgetGiB: BUDGET_GIB, needGiB: NEED_GIB, foreign: [PERMANENT, PICO] }),
      preflightProblem({ budgetGiB: BUDGET_GIB, needGiB: NEED_GIB, foreign: [TENANT, PERMANENT, PICO] }),
      preflightProblem({
        budgetGiB: BUDGET_GIB,
        needGiB: NEED_GIB,
        foreign: [{ ...TENANT, port: 281810, weights: 'd.gguf' }],
      }),
    ]).toEqual([
      undefined,
      [
        'A llama-server this run did not start is up, neither the permanent tenant on port 28181 nor a Pico eval server; its resident size is no measure of what it holds (an mmap’d model’s pages leave rss while it runs):',
        '  pid 36675, 0.01 GiB, no --port, weights deepseek.gguf',
        ACTION,
      ].join('\n'),
      [
        'A llama-server this run did not start is up, neither the permanent tenant on port 28181 nor a Pico eval server; its resident size is no measure of what it holds (an mmap’d model’s pages leave rss while it runs):',
        '  pid 36675, 0.01 GiB, port 281810, weights d.gguf',
        ACTION,
      ].join('\n'),
    ]);
  });

  it('reads each llama-server’s pid, resident KiB and command from one ps line, skipping every other line', () => {
    expect(
      llamaServersOf(
        '  123  4567 /opt/bin/llama-server -m a.gguf\n9 0 llama-server\n 5 6 /bin/llama-server-wrapper x\npid rss args\n42 /bin/llama-server\n\n',
      ),
    ).toEqual([
      { pid: 123, rssKiB: 4567, command: '/opt/bin/llama-server -m a.gguf' },
      { pid: 9, rssKiB: 0, command: 'llama-server' },
    ]);
  });

  it('records vm_stat and the servers not naming the home, in GiB to two decimals, by port and weights, never their command lines, from the reads it makes', () => {
    const calls: [string, readonly string[]][] = [];
    const read: HostRead = (command, args) => {
      calls.push([command, args]);
      return command === 'vm_stat'
        ? 'Pages free: 1.\n'
        : [
            ' 10 1048576 /opt/llama-server -m /var/asha-run/m.gguf',
            ' 11 220200960 /opt/llama-server -m deepseek.gguf --api-key sk-secret',
            ' 13 1024 /Users/me/vendor/bin/llama-server -m /Users/me/.other/models/m@1/model-q8_0.gguf --port 28181 --api-key-file /Users/me/k',
            ' 12 5 /usr/bin/python3 x',
          ].join('\n');
    };
    const memory = hostMemory('/var/asha-run', read);
    expect({ ...memory, at: typeof memory.at, calls }).toEqual({
      at: 'string',
      vmStat: 'Pages free: 1.\n',
      foreign: [
        { pid: 11, residentGiB: 210, port: null, weights: 'deepseek.gguf', permitted: false },
        { pid: 13, residentGiB: 0, port: 28181, weights: 'model-q8_0.gguf', permitted: true },
      ],
      calls: [
        ['vm_stat', []],
        ['ps', ['-Ao', 'pid=,rss=,args=']],
      ],
    });
    // The record holds no path from a command line, nor a key.
    expect(JSON.stringify(memory)).not.toMatch(/\/Users\/|\.other|sk-secret|\/opt\//);
  });

  it('rounds a resident size to two decimals: 1,500,000 KiB is 1.43 GiB, 5,000 KiB 0', () => {
    const read: HostRead = (command) =>
      command === 'vm_stat' ? '' : ' 21 1500000 /opt/llama-server -m a.gguf\n 22 5000 /opt/llama-server -m b.gguf';
    expect(hostMemory('/var/asha-run', read).foreign.map((s) => [s.pid, s.residentGiB])).toEqual([
      [21, 1.43],
      [22, 0],
    ]);
  });

  // The preflight over a pack of the shipped tree's own shape: the published tree holds no video_generation pack
  // (oss-release R12), so the shipped half reads a copy of suite_jobs' manifest with its serving host environment
  // `ladder` renamed `video` and given the need's memoryGiB, its one command left out, and the internal tests/unit/video-preflight-tree.test.ts
  // reads the pack itself.
  describe('videoPack and videoPreflight over a pack written here (oss-release R12)', () => {
    const G = 1024 ** 3;
    const withPack = async (run: (dir: string) => Promise<void>): Promise<void> => {
      const dir = mkdtempSync(join(tmpdir(), 'video-pack-'));
      try {
        const source = join(import.meta.dirname, '..', '..', 'modules', 'suite_jobs', 'module.json');
        const manifest = JSON.parse(readFileSync(source, 'utf8')) as {
          python: { id: string; memoryGiB?: number }[];
          commands: { env?: string }[];
        };
        for (const env of manifest.python)
          if (env.id === 'ladder') Object.assign(env, { id: 'video', memoryGiB: NEED_GIB });
        // Its rung command goes: a ladder's floor would hold the memoryGiB to its least rung (image-generation R3).
        manifest.commands = manifest.commands.filter((c) => c.env !== 'ladder');
        writeFileSync(join(dir, 'module.json'), JSON.stringify(manifest));
        await run(dir);
      } finally {
        rmSync(dir, { recursive: true, force: true });
      }
    };
    const reads = (dir: string, ps: string, colima: number) => ({
      hostRead: ((command) => (command === 'vm_stat' ? 'Pages free: 7.\n' : ps)) satisfies HostRead,
      totalmem: () => 512 * G,
      colimaGiB: () => Promise.resolve(colima),
      teamResidents: (at: string) => {
        expect(at).toBe(dir);
        return Promise.resolve([{ name: 'qwen3-vl-8b-instruct-q4_k_m', peakGiB: 19 }]);
      },
      packDir: dir,
    });

    it("reads the video environment's memoryGiB, and returns the memory before when the pack fits beside the permitted servers", async () => {
      await withPack(async (dir) => {
        expect(videoPack(dir).needGiB).toBe(NEED_GIB);
        const before = await videoPreflight(
          '/var/asha-run',
          reads(dir, ' 77 9699328 /opt/llama-server -m p.gguf --port 28181', 96),
        );
        expect({ ...before, at: typeof before.at }).toEqual({
          at: 'string',
          vmStat: 'Pages free: 7.\n',
          foreign: [PERMANENT],
        });
      });
    });

    it("throws the budget's message when colima leaves too little: 512 less 4, 300 and 19 is 189 GiB, ten short", async () => {
      await withPack(async (dir) => {
        await expect(videoPreflight('/var/asha-run', reads(dir, '', 300))).rejects.toThrow(
          [
            "The video pack needs 199 GiB and 189 GiB is left: the launch's budget of 189 GiB less 0 GiB held by llama-servers this run did not start:",
            ACTION,
          ].join('\n'),
        );
      });
    });
  });
});
