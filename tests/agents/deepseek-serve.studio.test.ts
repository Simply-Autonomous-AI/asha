// The DeepSeek entry served by asha on the studio (docs/plans/archive/model-builds.md R18–R20, step 9; A21, and A19's grep).
//
// The plan named `tests/studio/deepseek-serve.studio.test.ts`; it is here, a file outside that folder, by the
// owner's answer (b) to `resource-scheduler-sandbox-test-location` (2026-11-27, `f76a1cbd`), "A new file outside that
// folder, run on the studio the same way": `vitest.studio.config.mts` includes `tests/agents/**/*.studio.test.ts`, and
// `vitest.agents.config.mts`, the gate's agent step, excludes them. Run, after step 9 commits the entry, on the studio
// only, with the fetch step's home, by `lock.sh test` of evals/probes/model-builds-2026-11-27/, which runs:
//   ASHA_HOME=<that home> npx vitest run --config vitest.studio.config.mts tests/agents/deepseek-serve.studio.test.ts
//
// By asha's own parts, composed as the daemon composes them (the probe's Answered 16 (3)): the model store, the engine
// store, LlamaCppServer given its engines and the scheduler's admission, the gateway's chatCompletion. It first
// requires R20's memory, and stops with the one line `insufficient resources: needs <n> GiB, <m> GiB free` when it is
// not free; it waits for nothing and makes no room. It downloads nothing and builds nothing: the model must be cached
// and the engine built in that home already (the probe's fetch step). Every byte of the model is under ASHA_HOME (R18).

import { execFileSync } from 'node:child_process';
import { mkdirSync } from 'node:fs';
import { availableParallelism, homedir, tmpdir, totalmem } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

import { standaloneResources } from '../../src/daemon/compose.js';
import { Definitions, type ChatModelEntry, type Engine } from '../../src/daemon/definitions/index.js';
import { LocalEngineStore } from '../../src/daemon/engine-store/index.js';
import { JsonLinesLogger } from '../../src/daemon/log.js';
import { CHAT_IDLE_BOUND_MS, CHAT_QUEUE_BOUND_MS, chatCompletion } from '../../src/daemon/model-gateway/index.js';
import { LlamaCppServer, realOrphanSweep, type ModelEndpoint } from '../../src/daemon/model-server/index.js';
import { HuggingFaceModelStore, isModelCached, volumeFreeBytes } from '../../src/daemon/model-store/index.js';
import { writePrivateFile } from '../../src/daemon/private-file/index.js';
import { ExecCommandRunner } from '../../src/daemon/process/index.js';
import { SpawnProcessLauncher } from '../../src/daemon/process/launcher.js';
import { isAlive } from '../../src/daemon/process/pid-lock.js';
import type { ChatMessage, ToolDefinition } from '../../src/shared/protocol.js';
import { memoryVerdict, parseRss } from '../../tools/studio/memory-free.mjs';
// The probe's own figures and step 9's check, read as their copies (tests/fixtures/README.md; oss-release R12).
import { wiredKiBOf, wiredPeakKiB } from '../fixtures/probes/model-builds-2026-11-27/figures.mjs';
import { peakWithin } from '../fixtures/probes/model-builds-2026-11-27/step9.mjs';

const ROOT = resolve(import.meta.dirname, '..', '..');
const ENTRY_ID = 'deepseek-v4.1-flash-1017-ud-q4_k_xl';
const ROUNDS = 20;
const SLOTS = 4;
/** R14's sampling: the machine's wired memory (and the server's resident size beside it) every 5 s from its launch through the rounds. */
const SAMPLE_MS = 5_000;
const PS_TIMEOUT_MS = 30_000;
const ROUND_MAX_TOKENS = 1_024;
const TOOL_MAX_TOKENS = 512;
/** The whole test's bound: the serve step's, lock.sh's 21,600 s. */
const TEST_BOUND_MS = 21_600_000;
const KIB_PER_GIB = 1_048_576;
/** The store's stall bound and the server's own ready bound, as the daemon composes them (compose.ts). */
const STALL_TIMEOUT_MS = 60_000;
const READY_TIMEOUT_MS = 120_000;

const home = process.env['ASHA_HOME'];

/** The llama-server of this home's key file: its resident size in KiB, or null when none is up. */
function serverRssKiB(keyFile: string): number | null {
  const listing = execFileSync('/bin/ps', ['-axww', '-o', 'rss=,command='], {
    encoding: 'utf8',
    timeout: PS_TIMEOUT_MS,
  });
  for (const row of listing.split('\n')) {
    // A ps row "  1048576 /x/bin/llama-server --api-key-file /h/model-server.key": its size, a space, its command.
    const line = row.trim();
    const space = line.indexOf(' ');
    const kib = line.slice(0, space);
    const command = line.slice(space + 1);
    // A whole number of KiB: matches "1048576", not "RSS" or "1.5". The command's first word is the server's, not
    // asha-watch's /bin/dash wrapper, whose argv holds the server's whole command line (the plan's Answered 25).
    if (
      space > 0 &&
      /^\d+$/.test(kib) &&
      (command.split(' ')[0] ?? '').endsWith('/bin/llama-server') &&
      command.includes(` --api-key-file ${keyFile}`)
    )
      return Number(kib);
  }
  return null;
}

describe('the DeepSeek entry, served by asha on the studio (model-builds R18–R20, A21)', () => {
  it(
    'with R20 memory free, the engine found and the model cached: 20 rounds on each of 4 slots answered, 20 forced tool calls structured, the peak within 5 % of residentPeakGiB',
    async () => {
      if (home === undefined || !isAbsolute(home))
        throw new Error(`ASHA_HOME must be set and absolute, not ${String(home)}`);
      const definitions = new Definitions(ROOT);
      const entry: ChatModelEntry = await definitions.chatModel(ENTRY_ID);
      if (entry.engine === undefined) throw new Error(`${ENTRY_ID} names no engine`);
      // R20, first: memory less every resident size, against the entry's peak. No wait, no room made.
      const reading = {
        memBytes: totalmem(),
        rssKiB: parseRss(execFileSync('/bin/ps', ['-axo', 'rss='], { encoding: 'utf8', timeout: PS_TIMEOUT_MS })),
      };
      const verdict = memoryVerdict(reading, entry.serve.residentPeakGiB);
      if (!verdict.ok) throw new Error(verdict.line);

      const modelsDir = join(home, 'models');
      const logsDir = join(home, 'logs');
      mkdirSync(logsDir, { recursive: true });
      const keyFile = join(home, 'model-server.key');
      // The model cached and the engine built already: this test downloads and builds nothing.
      expect(await isModelCached(modelsDir, entry)).toBe(true);
      const logger = new JsonLinesLogger({
        file: join(logsDir, 'deepseek-serve.studio.jsonl'),
        echo: () => undefined,
        clock: () => new Date(),
      });
      const runner = new ExecCommandRunner();
      const engines = await definitions.engines();
      const find = (id: string): Promise<Engine> => {
        const engine = engines.get(id);
        return engine === undefined ? Promise.reject(new Error(`no engine ${id}`)) : Promise.resolve(engine);
      };
      const engineStore = new LocalEngineStore({
        enginesDir: join(home, 'engines'),
        logsDir,
        runner,
        logger,
        pid: process.pid,
        isAlive,
        uid: process.getuid?.() ?? -1,
        platform: process.platform,
        arch: process.arch,
        parallelism: availableParallelism(),
        now: () => Date.now(),
      });
      const engine = await find(entry.engine);
      expect((await engineStore.ensure(engine)).status).toBe('found');
      const store = new HuggingFaceModelStore({
        modelsDir,
        baseUrl: 'https://huggingface.co',
        fetch: globalThis.fetch,
        logger,
        stallTimeoutMs: STALL_TIMEOUT_MS,
        pid: process.pid,
        isAlive,
        freeBytes: volumeFreeBytes,
        now: () => Date.now(),
        rateFile: join(home, 'model-fetch-rate.json'),
      });
      const cached = await store.ensure(entry);
      expect(cached.status).toBe('cached');

      const server = new LlamaCppServer({
        runner,
        launcher: new SpawnProcessLauncher(),
        logger,
        fetch: globalThis.fetch,
        logDir: logsDir,
        readyTimeoutMs: READY_TIMEOUT_MS,
        keyFile,
        writeKeyFile: writePrivateFile,
        orphans: realOrphanSweep,
        now: () => Date.now(),
        engines: {
          store: engineStore,
          find,
          launcher: new SpawnProcessLauncher({ inheritEnv: false }),
          env: { HOME: homedir(), TMPDIR: tmpdir() },
          dir: join(home, 'engines'),
        },
      });
      const resources = standaloneResources(runner, logger, home, {
        model: { evict: (model) => server.unloadNow(model) },
        environment: { evict: () => Promise.resolve(false) },
      });
      server.admitWith({ admit: (request) => resources.scheduler.admit(request), startedAtOf: resources.startedAtOf });
      // R14 as amended 2026-11-28 (the plan's Answered 25, correcting Answered 23): the peak is the wired memory the
      // server adds, vm_stat's largest wired-down reading through the run less the reading before the start; the RSS is
      // kept beside it only.
      const wired = (): number =>
        wiredKiBOf(execFileSync('/usr/bin/vm_stat', { encoding: 'utf8', timeout: PS_TIMEOUT_MS }));
      const beforeKiB = wired();
      const samples: number[] = [];
      const rssSamples: number[] = [];
      const sampler = setInterval(() => {
        samples.push(wired());
        const kib = serverRssKiB(keyFile);
        if (kib !== null) rssSamples.push(kib);
      }, SAMPLE_MS);
      const bounds = {
        firstChunkBoundMs: entry.serve.firstChunkBoundMs ?? CHAT_QUEUE_BOUND_MS,
        idleBoundMs: entry.serve.idleBoundMs ?? CHAT_IDLE_BOUND_MS,
      };
      try {
        const lease = await server.lease(entry, cached);
        const endpoint: ModelEndpoint = lease.endpoint;
        const call = (request: Parameters<typeof chatCompletion>[0]['request']) =>
          chatCompletion({
            fetch: globalThis.fetch,
            endpoint,
            chatDefaults: entry.chat,
            toolCallStart: entry.toolCallStart,
            request,
            hasMmproj: false,
            hasAudio: false,
            ...bounds,
          });
        // R14's twenty rounds on each of four slots, each answered with text.
        const answered = await Promise.all(
          Array.from({ length: SLOTS }, async (_, slot) => {
            const messages: ChatMessage[] = [];
            let n = 0;
            for (let round = 1; round <= ROUNDS; round += 1) {
              messages.push({
                role: 'user',
                content: `Slot ${String(slot + 1)}, round ${String(round)}: name one sea bird and one ship's rig, in one sentence.`,
              });
              const result = await call({ messages, maxTokens: ROUND_MAX_TOKENS });
              if (!result.response.ok)
                throw new Error(
                  `slot ${String(slot + 1)} round ${String(round)}: ${result.response.reason}: ${result.response.detail}`,
                );
              if (result.response.text.length > 0) n += 1;
              messages.push({ role: 'assistant', content: result.response.text });
            }
            return n;
          }),
        );
        expect(answered).toEqual([ROUNDS, ROUNDS, ROUNDS, ROUNDS]);
        // Twenty forced tool calls, each returned as a structured call of the tool.
        const recordAnswer: ToolDefinition = {
          type: 'function',
          function: {
            name: 'record_answer',
            description: 'Records the answer.',
            parameters: { type: 'object', properties: { answer: { type: 'string' } }, required: ['answer'] },
          },
        };
        const named: string[] = [];
        for (let round = 0; round < ROUNDS; round += 1) {
          const result = await call({
            messages: [{ role: 'user', content: 'What is 17 + 25? Give the answer by calling record_answer.' }],
            tools: [recordAnswer],
            requireToolCall: true,
            maxTokens: TOOL_MAX_TOKENS,
          });
          named.push(
            result.response.ok ? (result.response.toolCalls[0]?.name ?? '(no call)') : `(${result.response.reason})`,
          );
        }
        expect(named).toEqual(Array.from({ length: ROUNDS }, () => 'record_answer'));
        lease.release();
      } finally {
        clearInterval(sampler);
        await server.stopAll();
        await resources.scheduler.stop();
      }
      // R14's figure, by its rule: the wired memory the server added, in GiB, rounded up to one decimal.
      expect(samples.length).toBeGreaterThan(0);
      const peakGiB = Math.ceil((wiredPeakKiB(beforeKiB, samples) / KIB_PER_GIB) * 10) / 10;
      console.log(
        `R14: peak ${String(peakGiB)} GiB wired; largest server RSS ${String(Math.max(0, ...rssSamples))} KiB`,
      );
      expect({ peakGiB, within: peakWithin(peakGiB, entry.serve.residentPeakGiB) }).toEqual({ peakGiB, within: true });
    },
    TEST_BOUND_MS,
  );
});
