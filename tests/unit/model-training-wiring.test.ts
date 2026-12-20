// The model-training director's deliveries wired to its turns (docs/plans/archive/model-training-team.md R4, R24, R25, R29,
// R33; Answered 47, 51 and 53): what a delivery is, what a user's message does, the turns' ports over a fake SDK
// context and real files in a temporary folder, the run's facts, and R33's routes over a fake fetch. No container,
// no daemon.

import { mkdir, mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import type { AgentContext } from '../../src/agent-sdk/index.js';
import type { Delivery } from '../../src/shared/protocol.js';
import { byCodeUnit } from '../../src/shared/order.js';
import { parseRunFacts, RUN_FACTS_PATH } from '../../images/model-training-director/src/facts.js';
import type { LedgerEvent } from '../../images/model-training-director/src/ledger.js';
import type { TurnInput, TurnPorts } from '../../images/model-training-director/src/turns.js';
import { arrivalOf, Director, runModelRoutes, turnPorts } from '../../images/model-training-director/src/wiring.js';
import { AT, DEFAULTS, PROFILE, T0 } from '../helpers/model-training-turns.js';

const SELF = 'director-1';

function delivery(over: Partial<Delivery['message']>): Delivery {
  return {
    deliveryId: 'd-1',
    traceparent: '00-0-0-01',
    message: {
      id: 'm-1',
      channel: 'c',
      from: 'user',
      to: SELF,
      kind: 'input',
      text: 'train it',
      at: AT,
      conversation: 'conv-1',
      user: 'u',
      ...over,
    },
  };
}

const gather = (outcome: string, text?: string): Delivery =>
  delivery({
    kind: 'internal',
    from: 'channel',
    text: '',
    call: {
      id: 'call-1',
      role: 'gather',
      context: { from: SELF, text: 'next step' },
      requests: [{ to: 'strategist-1', text: 'training iteration 3 strategist try 1\nPre-register iteration 3.' }],
      answers: [{ from: 'strategist-1', outcome, ...(text === undefined ? {} : { text }) }],
    },
  } as Partial<Delivery['message']>);

describe('model training director: a delivery reaches the turns (R4, R25, Answered 51)', () => {
  it('reads a gather as its consult tag and try, its own hand-off as next, and a user input as a message', () => {
    expect(arrivalOf(gather('answered', 'CHANGE recipe rank = 32'), SELF)).toEqual({
      kind: 'turn',
      input: {
        kind: 'gather',
        tag: 'training iteration 3 strategist try 1',
        tried: { kind: 'answer', text: 'CHANGE recipe rank = 32' },
      },
    });
    expect(arrivalOf(gather('timed_out'), SELF)).toEqual({
      kind: 'turn',
      input: { kind: 'gather', tag: 'training iteration 3 strategist try 1', tried: { kind: 'timeout' } },
    });
    expect(arrivalOf(delivery({ kind: 'internal', from: SELF, text: 'next step' }), SELF)).toEqual({
      kind: 'turn',
      input: { kind: 'next' },
    });
    expect(arrivalOf(delivery({ text: 'continue' }), SELF)).toEqual({ kind: 'message', text: 'continue' });
  });

  it('throws on a gather ended any way but answered or timed out, and on any other delivery', () => {
    expect(() => arrivalOf(gather('passed'), SELF)).toThrow(
      'model-training-director: a consult of strategist-1 ended passed, not an answer (R3)',
    );
    expect(() => arrivalOf(delivery({ kind: 'internal', from: 'analyst-1', text: 'next step' }), SELF)).toThrow(
      'model-training-director: a internal message from analyst-1 is no delivery the director takes',
    );
    expect(() => arrivalOf(delivery({ kind: 'internal', from: SELF, text: 'next' }), SELF)).toThrow(
      'is no delivery the director takes',
    );
  });
});

describe("model training director: a user's message (R4, R24, Answered 47)", () => {
  const LAUNCH: LedgerEvent = {
    event: 'launch',
    at: AT,
    spec: { sha256: 'a'.repeat(64) },
    stallIterations: 5,
    ceiling: null,
    budget: null,
  };

  function held(ledger: readonly LedgerEvent[]) {
    const events: LedgerEvent[] = [...ledger];
    const calls: string[] = [];
    const turns = {
      turn: (input: TurnInput) => {
        calls.push(`turn ${input.kind}`);
        return Promise.resolve();
      },
    };
    const ports = {
      events: () => Promise.resolve([...events]),
      append: (e: LedgerEvent) => {
        events.push(e);
        calls.push(`append ${e.event}`);
        return Promise.resolve();
      },
      say: (text: string) => {
        calls.push(`say ${text}`);
        return Promise.resolve();
      },
      clock: () => T0,
    } as unknown as TurnPorts;
    return { turns, ports, calls, events };
  }

  it("starts a run on the first message, resumes an unfinished one on the daemon's resume message, and continues a stopped one", async () => {
    const fresh = held([]);
    await new Director().deliver({ kind: 'message', text: 'train the checkout model' }, fresh.turns, fresh.ports);
    expect(fresh.calls).toEqual(['turn next']);
    const resumed = held([LAUNCH]);
    await new Director().deliver({ kind: 'message', text: 'continue' }, resumed.turns, resumed.ports);
    expect(resumed.calls).toEqual(['turn next']);
    const stopped = held([LAUNCH, { event: 'result', at: AT, result: 'stopped: memory', best: 0 }]);
    await new Director().deliver({ kind: 'message', text: ' continue\n' }, stopped.turns, stopped.ports);
    expect(stopped.calls).toEqual(['append continued', 'turn next']);
    expect(stopped.events.at(-1)).toEqual({ event: 'continued', at: AT, result: 'stopped: memory' });
  });

  it('answers continue while its units are in hand, after a result R24 does not continue, and any other message', async () => {
    const director = new Director();
    const run = held([LAUNCH]);
    await director.deliver({ kind: 'turn', input: { kind: 'next' } }, run.turns, run.ports);
    await director.deliver({ kind: 'message', text: 'continue' }, run.turns, run.ports);
    await director.deliver({ kind: 'message', text: 'go faster' }, run.turns, run.ports);
    expect(run.calls).toEqual(['turn next', 'say this run is under way', 'say this run has its task']);
    const ended = held([LAUNCH, { event: 'result', at: AT, result: 'release candidate', best: 2 }]);
    await director.deliver({ kind: 'message', text: 'continue' }, ended.turns, ended.ports);
    expect(ended.calls).toEqual(['say this run ended release candidate; launch the team again']);
  });
});

describe("model training director: the turns' ports over the SDK and the spaces (R17, R29, R33)", () => {
  let root = '';
  beforeEach(async () => {
    root = await mkdtemp(join(tmpdir(), 'mt-wiring-'));
  });
  afterEach(async () => {
    await rm(root, { recursive: true, force: true });
  });

  function contextOf(calls: string[], over: Partial<AgentContext> = {}): AgentContext {
    const record =
      <T>(name: string, answer: T) =>
      (...args: unknown[]) => {
        calls.push(`${name} ${JSON.stringify(args)}`);
        return Promise.resolve(answer);
      };
    return {
      handle: SELF,
      post: record('post', {}),
      continueWith: record('continueWith', {}),
      resume: record('resume', undefined),
      size: record('size', {}),
      roster: record('roster', [{ handle: 'strategist-1', recipe: 'strategist', description: '' }]),
      consult: record('consult', { ok: true, value: { call: 'call-1', messages: [] } }),
      replyWithFiles: record('replyWithFiles', { ok: true }),
      model: { chat: record('chat', {}) },
      jobs: {
        start: record('start', { ok: true, job: '0123456789abcdef' }),
        status: record('status', {}),
        wait: record('wait', {}),
        cancel: record('cancel', {}),
        collect: record('collect', { ok: true, paths: [join(root, 'channel/collected/spec.json')] }),
        discard: record('discard', { ok: true }),
      },
      ...over,
    } as unknown as AgentContext;
  }

  // R20's routes, passed through as given (the composition root's `client.datasets`).
  const DATASETS = {
    search: () => Promise.reject(new Error('unused')),
    stage: () => Promise.reject(new Error('unused')),
  };

  function portsWith(calls: string[], over: Partial<AgentContext> = {}): TurnPorts {
    return turnPorts({
      delivery: delivery({}),
      context: contextOf(calls, over),
      paths: { channel: join(root, 'channel'), spaces: join(root, 'spaces') },
      runModels: { post: () => Promise.reject(new Error('unused')), delete: () => Promise.reject(new Error('unused')) },
      datasets: DATASETS,
      clock: () => T0,
    });
  }

  it('reads no ledger as none, appends each event as its line, and writes files with their folders', async () => {
    const ports = portsWith([]);
    expect(ports.datasets).toBe(DATASETS);
    expect(await ports.events()).toEqual([]);
    const result: LedgerEvent = { event: 'result', at: AT, result: 'stopped: leak', best: 0 };
    await ports.append(result);
    await ports.append({ event: 'continued', at: AT, result: 'stopped: leak' });
    expect(await readFile(join(root, 'channel/ledger.jsonl'), 'utf8')).toBe(
      `${JSON.stringify(result)}\n{"event":"continued","at":"${AT}","result":"stopped: leak"}\n`,
    );
    expect(await ports.events()).toEqual([result, { event: 'continued', at: AT, result: 'stopped: leak' }]);
    expect(await ports.writeText('card/prose.md', 'prose')).toBe(join(root, 'channel/card/prose.md'));
    expect(await ports.readText('card/prose.md')).toBe('prose');
    expect(await ports.writeRecipe(3, DEFAULTS)).toBe(join(root, 'channel/recipes/iteration-3.json'));
    expect(JSON.parse(await readFile(join(root, 'channel/recipes/iteration-3.json'), 'utf8'))).toEqual(DEFAULTS);
    // A sweep's arm has its own recipe file (Answered 63).
    expect(await ports.writeRecipe(3, { ...DEFAULTS, seed: 2 }, 1)).toBe(
      join(root, 'channel/recipes/iteration-3-arm-1.json'),
    );
    expect(JSON.parse(await readFile(join(root, 'channel/recipes/iteration-3-arm-1.json'), 'utf8'))).toEqual({
      ...DEFAULTS,
      seed: 2,
    });
    await ports.measure.write('transcripts/1-a.0-1.jsonl', 'x\n');
    expect(await ports.measure.readText('transcripts/1-a.0-1.jsonl')).toBe('x\n');
    expect([...(await ports.measure.read('transcripts/1-a.0-1.jsonl'))]).toEqual([120, 10]);
    await ports.measure.remove('transcripts/1-a.0-1.jsonl');
    await expect(ports.measure.readText('transcripts/1-a.0-1.jsonl')).rejects.toThrow('ENOENT');
    await ports.writeSpace('eval', 'drafts/a.jsonl', 'y');
    expect(await readFile(join(root, 'spaces/eval/drafts/a.jsonl'), 'utf8')).toBe('y');
    // R36: the intake's proposal is read from the space intake; a file it never wrote is null, an answer out of its form.
    await ports.writeSpace('intake', 'proposal.json', '{"files":[]}');
    expect(await ports.readSpace('intake', 'proposal.json')).toBe('{"files":[]}');
    expect(await ports.readSpace('intake', 'missing.json')).toBeNull();
  });

  it("marks the channel's shared space before a consult and sweeps what is new after it, only for the same tag (R14 (2))", async () => {
    const ports = portsWith([]);
    await ports.writeText('ledger.jsonl', '');
    await ports.writeText('card/prose.md', 'prose');
    // Nothing is marked yet: no sweep, and nothing removed.
    expect(await ports.shared.sweep('training iteration 0 eval-writer try 1')).toBeNull();
    await ports.shared.mark('training iteration 0 eval-writer try 1');
    expect(JSON.parse(await readFile(join(root, 'spaces/measure/consult/shared.json'), 'utf8'))).toEqual({
      tag: 'training iteration 0 eval-writer try 1',
      entries: ['card/', 'card/prose.md', 'ledger.jsonl'],
    });
    await ports.writeText('notes/left.txt', 'a note');
    await ports.writeText('stray.txt', 'another');
    await mkdir(join(root, 'channel/empty/inner'), { recursive: true });
    // Another consult's tag sweeps nothing.
    expect(await ports.shared.sweep('training iteration 0 eval-writer try 2')).toBeNull();
    expect(await ports.readText('stray.txt')).toBe('another');
    // Each new file is named, and a new folder only when it held none: removed whole, its folders with it.
    expect(await ports.shared.sweep('training iteration 0 eval-writer try 1')).toEqual([
      'empty/inner/',
      'notes/left.txt',
      'stray.txt',
    ]);
    expect((await readdir(join(root, 'channel'), { recursive: true })).toSorted(byCodeUnit)).toEqual([
      'card',
      'card/prose.md',
      'ledger.jsonl',
    ]);
    // A second sweep of the same consult finds nothing new.
    expect(await ports.shared.sweep('training iteration 0 eval-writer try 1')).toEqual([]);
  });

  it('consults a member by its recipe on the roster, posts in the conversation and hands on with continueWith', async () => {
    const calls: string[] = [];
    const ports = portsWith(calls);
    expect(await ports.consult('strategist', 'training iteration 1 strategist try 1')).toEqual({ ok: true });
    await ports.say('launched');
    await ports.continueWith('next step');
    await ports.size({ iteration: 1 });
    await ports.resume(true);
    await ports.post('the card', ['/channel/card/README.md']);
    expect(calls).toEqual([
      'roster []',
      'consult [{"delivery":"d-1","requests":[{"to":"strategist-1","text":"training iteration 1 strategist try 1"}]}]',
      'post [{"conversation":"conv-1","kind":"output","text":"launched"}]',
      'continueWith ["next step"]',
      'size [{"units":{"iteration":1}}]',
      'resume [true]',
      'replyWithFiles [{"conversation":"conv-1","text":"the card","files":["/channel/card/README.md"]}]',
    ]);
    await expect(ports.consult('analyst', 'x')).rejects.toThrow(
      'model-training-director: no member analyst is on the channel',
    );
    const refused = portsWith([], {
      consult: () => Promise.resolve({ ok: false, reason: 'insufficient_resources' }),
      replyWithFiles: () => Promise.resolve({ ok: false, reason: 'returned_full' }),
    } as unknown as Partial<AgentContext>);
    expect(await refused.consult('strategist', 'x')).toEqual({ ok: false, reason: 'insufficient_resources' });
    await expect(refused.post('the card', [])).rejects.toThrow("the card's files were refused: returned_full");
  });

  it('starts a job as the scheduler answers it, and reads the specification from its inspect job’s collected files', async () => {
    const calls: string[] = [];
    const ports = portsWith(calls);
    expect(await ports.jobs.start({ module: 'model_training', command: 'inspect', arguments: {} })).toEqual({
      ok: true,
      job: '0123456789abcdef',
      state: 'starting',
    });
    await ports.writeText('collected/spec.json', '{"base":"b"}');
    expect(await ports.readSpec('0123456789abcdef')).toEqual({ base: 'b' });
    expect(await ports.specFile('0123456789abcdef', 'spec.json')).toBe('{"base":"b"}');
    await expect(ports.specFile('0123456789abcdef', 'evals/s.md')).rejects.toThrow(
      'the inspect job 0123456789abcdef collected no evals/s.md',
    );
  });

  it('reads a file inside a folder a collect answers: the specification’s copy, as the daemon collects a write path (Answered 83)', async () => {
    const calls: string[] = [];
    const copy = join(root, 'spaces', 'measure', 'spec');
    const ports = portsWith(calls, {
      jobs: {
        collect: () => Promise.resolve({ ok: true, paths: [join(root, 'channel', 'other.txt'), copy] }),
      },
    } as unknown as Partial<AgentContext>);
    await ports.writeText('other.txt', 'not it');
    await ports.measure.write('spec/spec.json', '{"base":"b"}');
    await ports.measure.write('spec/evals/s.md', 'support\n');
    expect(await ports.readSpec('0123456789abcdef')).toEqual({ base: 'b' });
    expect(await ports.specFile('0123456789abcdef', 'evals/s.md')).toBe('support\n');
    await expect(ports.specFile('0123456789abcdef', 'notes.md')).rejects.toThrow(
      'the inspect job 0123456789abcdef collected no notes.md',
    );
  });
});

describe("model training director: the run's facts (R9, R18, R25, Answered 55 and 79)", () => {
  /** The profile as `bases/<id>.json` gives it: a `name[ARGS]json` format names no `end`. */
  const toolCall = { start: PROFILE.toolCall.start, format: PROFILE.toolCall.format };
  const FACTS_FILE = {
    module: 'model_training',
    profile: { ...PROFILE, toolCall },
    profiles: [PROFILE.id],
    resumable: ['train', 'score'],
    defaults: DEFAULTS,
    servedPeakGiB: 10.5,
    baseLicence: 'apache-2.0',
    compatible: { 'apache-2.0': { accepts: ['apache-2.0'], attribution: {} } },
  };

  /** The recipe's document `run-facts.md` (Answered 79): prose, and the facts as its one `json` fenced block. */
  const fence = '`'.repeat(3);
  const doc = (json: string): string =>
    `# The run's facts\n\nRead by the director at its start.\n\n${fence}json\n${json}\n${fence}\n`;

  it('reads the facts from run-facts.md, the one json block of a recipe document, at /workspace/run-facts.md', () => {
    expect(RUN_FACTS_PATH).toBe('/workspace/run-facts.md');
    const facts = parseRunFacts(doc(JSON.stringify(FACTS_FILE)), 600_000);
    expect({ ...facts, resumable: null }).toEqual({
      ...FACTS_FILE,
      profile: PROFILE,
      resumable: null,
      chatTimeoutMs: 600_000,
    });
    expect([facts.resumable('train'), facts.resumable('score'), facts.resumable('fuse')]).toEqual([true, true, false]);
  });

  it("reads each of the pack's committed profiles as the run's facts give it (R9)", async () => {
    // Step 6 wrote each profile's chatTemplateSha256 and servedAs (probe P1, 2026-12-01): the director, given either,
    // starts on it; with one of the eight fields gone it fails at its start naming the field, as before they were set.
    const bases = join(import.meta.dirname, '..', '..', 'modules', 'model_training', 'bases');
    const files = await readdir(bases);
    expect(files).toEqual(['ministral-3-8b-instruct-2512-bf16.json', 'qwen3-0.6b-base.json']);
    for (const file of files) {
      const committed = JSON.parse(await readFile(join(bases, file), 'utf8')) as { id: string; servedAs: string };
      const facts = { ...FACTS_FILE, profile: committed, profiles: [committed.id] };
      expect(parseRunFacts(doc(JSON.stringify(facts)), 1).profile.servedAs).toBe(committed.servedAs);
      const unset = Object.fromEntries(Object.entries(committed).filter(([key]) => key !== 'chatTemplateSha256'));
      expect(() => parseRunFacts(doc(JSON.stringify({ ...facts, profile: unset })), 1)).toThrow(
        new Error('run-facts.md: profile.chatTemplateSha256 is required'),
      );
    }
  });

  it('refuses a fact out of its form, naming it', () => {
    const with_ = (over: Record<string, unknown>): string => doc(JSON.stringify({ ...FACTS_FILE, ...over }));
    const noModule = Object.fromEntries(Object.entries(FACTS_FILE).filter(([key]) => key !== 'module'));
    expect(() => parseRunFacts(doc(JSON.stringify(noModule)), 1)).toThrow('run-facts.md: module is missing');
    expect(() => parseRunFacts(with_({ extra: 1 }), 1)).toThrow('run-facts.md: extra is no fact');
    expect(() => parseRunFacts(with_({ profiles: ['other'] }), 1)).toThrow(
      `run-facts.md: profiles does not list the profile ${PROFILE.id}`,
    );
    expect(() => parseRunFacts(with_({ resumable: ['training'] }), 1)).toThrow(
      'run-facts.md: resumable names training, which is no block',
    );
    expect(() => parseRunFacts(with_({ servedPeakGiB: 0 }), 1)).toThrow(
      'run-facts.md: servedPeakGiB is not a number above 0',
    );
    expect(() => parseRunFacts(with_({ defaults: { ...DEFAULTS, weights: 'all' } }), 1)).toThrow(
      'run-facts.md: defaults.weights is not one of attention, mlp, attention+mlp',
    );
    expect(() =>
      parseRunFacts(with_({ defaults: { ...DEFAULTS, recipe: { ...DEFAULTS.recipe, rank: '16' } } }), 1),
    ).toThrow('run-facts.md: defaults.recipe.rank is not a number');
    expect(() =>
      parseRunFacts(with_({ defaults: { ...DEFAULTS, recipe: { ...DEFAULTS.recipe, temperature: 1 } } }), 1),
    ).toThrow('run-facts.md: defaults.recipe.temperature is no recipe field');
    expect(() => parseRunFacts(with_({ profile: { ...PROFILE, toolCall, tensors: -1 } }), 1)).toThrow(
      'run-facts.md: profile.tensors',
    );
    expect(() => parseRunFacts(doc(JSON.stringify(FACTS_FILE)), undefined)).toThrow(
      "run-facts.md: chatTimeoutMs is not in the director's welcome: its recipe names none",
    );
    expect(() => parseRunFacts(doc('{'), 1)).toThrow('run-facts.md: its json block is not JSON');
    expect(() => parseRunFacts(JSON.stringify(FACTS_FILE), 1)).toThrow('run-facts.md: holds 0 json blocks, not one');
    const twice = doc(JSON.stringify(FACTS_FILE)) + doc(JSON.stringify(FACTS_FILE));
    expect(() => parseRunFacts(twice, 1)).toThrow('run-facts.md: holds 2 json blocks, not one');
  });
});

describe("model training director: R33's routes over the harness's fetch", () => {
  it('posts and deletes with the agent token, each call bounded, and throws on a status the routes do not answer', async () => {
    const seen: string[] = [];
    const answers = [
      new Response('{"ok":true,"model":"job a/m.gguf","server":3}', { status: 200 }),
      new Response('{"ok":true}', { status: 200 }),
      new Response('nope', { status: 500 }),
    ];
    const routes = runModelRoutes({
      harnessUrl: 'http://localhost:7000',
      agentToken: 't0k',
      fetch: ((url: URL, init: RequestInit) => {
        const headers = init.headers as Record<string, string>;
        seen.push(
          `${String(init.method)} ${url.href} ${headers['authorization'] ?? ''} ${init.body as string} ${String(init.signal instanceof AbortSignal)}`,
        );
        return Promise.resolve(answers.shift() as Response);
      }) as typeof fetch,
      postTimeoutMs: 900_000,
      deleteTimeoutMs: 60_000,
    });
    const body = {
      job: 'a',
      path: 'm.gguf',
      sha256: 's',
      size: 1,
      base: 'q8_0',
      peakGiB: 10.5,
      chatTemplateSha256: 't',
    };
    expect(await routes.post(body)).toEqual({ ok: true, model: 'job a/m.gguf', server: 3 });
    expect(await routes.delete('job a/m.gguf')).toEqual({ ok: true });
    await expect(routes.delete('job a/m.gguf')).rejects.toThrow(
      'harness rejected DELETE /agent/v1/run-models: HTTP 500: nope',
    );
    expect(seen.slice(0, 2)).toEqual([
      `POST http://localhost:7000/agent/v1/run-models Bearer t0k ${JSON.stringify(body)} true`,
      'DELETE http://localhost:7000/agent/v1/run-models Bearer t0k {"model":"job a/m.gguf"} true',
    ]);
  });
});
