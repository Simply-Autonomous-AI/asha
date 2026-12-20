// What a test of the model-training director's turns holds (docs/plans/archive/model-training-team.md R4, R16, R18, R25): a
// scheduler answering each job at once from a script, and the turns' ports over a ledger in memory, recording every
// call. No container, no daemon, no model. (tests/unit/model-training-director.test.ts holds its own copy of these;
// folding it onto this one is debt D167 records.)

import { createHash } from 'node:crypto';

import type { JobClient, JobRefusal, JobView, StartAnswer } from '../../images/model-training-director/src/director.js';
import type { LedgerEvent } from '../../images/model-training-director/src/ledger.js';
import type { RunFacts, TurnPorts } from '../../images/model-training-director/src/turns.js';

export const T0 = Date.parse('2026-11-26T10:00:00.000Z');
export const HOUR = 3_600_000;
export const AT = '2026-11-26T10:00:00.000Z';
/** The ports' clock, two hours after T0, as the ledger's `at` gives it. */
export const NOW = new Date(T0 + 2 * HOUR).toISOString();
export const BASE = 'ministral-3-8b-instruct-2512-bf16';
export const sha = (c: string): string => c.repeat(64);
/** The `n`th job id of a test: `n` in hex, padded to 16. */
export const id = (n: number): string => n.toString(16).padStart(16, '0');

export const DEFAULTS = {
  recipe: {
    learningRate: 0.0001,
    rank: 16,
    alpha: 32,
    dropout: 0,
    epochs: 1,
    stopAfter: 600,
    maxSeqTokens: 4096,
    gradAccum: 1,
  },
  weights: 'attention' as const,
};

export const PROFILE = {
  id: BASE,
  chatTemplateSha256: sha('9'),
  toolCall: { start: '[TOOL_CALLS]', format: 'name[ARGS]json' as const, end: null },
  stop: ['</s>'],
  loraTargets: { attention: ['q_proj'], mlp: ['up_proj'] },
  tensors: 531,
  quantisations: ['q8_0'] as [string],
  servedAs: 'q8_0',
};

export const FACTS: RunFacts = {
  module: 'model_training',
  profile: PROFILE,
  profiles: [BASE],
  resumable: (block) => block === 'train',
  defaults: DEFAULTS,
  chatTimeoutMs: 600_000,
  servedPeakGiB: 10.5,
  baseLicence: 'apache-2.0',
  compatible: {
    'apache-2.0': { accepts: ['apache-2.0', 'mit', 'cc-by-4.0'], attribution: { 'cc-by-4.0': 'Data: CC BY 4.0.' } },
  },
};

/** A block result's common fields (Answered 46). */
export const common = (block: string, given: Readonly<Record<string, string>>) => ({
  block,
  version: '1',
  given,
  peakGiB: 4,
});

/** A measuring result's numbers by position (R7, Answered 69): `items` items, each passed, of assertion 1, 40 tokens and 900 ms. */
export const scorePositions = (items: number) => ({
  passed: Array.from({ length: items }, () => 1),
  assertion: Array.from({ length: items }, () => 1),
  tokens: Array.from({ length: items }, () => 40),
  ms: Array.from({ length: items }, () => 900),
});

/** `defects`' numbers by position (R7, Answered 69): `items` items, none counted in a defect. */
export const defectPositions = (items: number) => ({ defect: Array.from({ length: items }, () => 0) });

export function view(jobId: string, command: string, state: JobView['state'], at: number): JobView {
  return {
    id: jobId,
    module: 'model_training',
    command,
    state,
    attempt: 1,
    progress: null,
    startedAt: new Date(at).toISOString(),
    endedAt: null,
    result: null,
    failure: null,
    outputs: null,
    discarded: false,
  };
}

/** A job that ended `succeeded` an hour after T0. */
export const succeeded = (jobId: string, command: string, over: Partial<JobView> = {}): JobView => ({
  ...view(jobId, command, 'succeeded', T0),
  endedAt: new Date(T0 + HOUR).toISOString(),
  ...over,
});

/** A job of the scripted scheduler: its terminal state, result and sealed outputs, once started. */
export interface Scripted {
  readonly state?: JobView['state'];
  readonly result?: Readonly<Record<string, unknown>>;
  readonly outputs?: JobView['outputs'];
  readonly reason?: string;
}

/** Jobs answered at once, in the order started, from `script`, ids `c0…01` on; `known` are earlier deliveries' jobs. */
export class ScriptedJobs implements JobClient {
  readonly calls: string[] = [];
  readonly views = new Map<string, JobView>();
  /** What `collect` answers for a job, by id. */
  readonly collected = new Map<string, readonly string[]>();
  private started = 0;
  constructor(
    private readonly script: readonly (Scripted | JobRefusal)[],
    known: readonly JobView[] = [],
  ) {
    known.forEach((v) => this.views.set(v.id, v));
  }
  start(body: Parameters<JobClient['start']>[0]): Promise<StartAnswer> {
    const resume = body.resume === undefined ? '' : ` resume ${body.resume}`;
    this.calls.push(`start ${body.command} ${JSON.stringify(body.arguments)}${resume}`);
    const plan = this.script[this.started];
    this.started += 1;
    if (plan === undefined) throw new Error('ScriptedJobs: no job scripted');
    if ('ok' in plan) return Promise.resolve(plan);
    const jobId = `c0${String(this.started).padStart(14, '0')}`;
    const state = plan.state ?? 'succeeded';
    this.views.set(jobId, {
      ...view(jobId, body.command, state, T0),
      endedAt: new Date(T0 + HOUR).toISOString(),
      result: state === 'succeeded' ? (plan.result ?? null) : null,
      failure:
        state === 'succeeded' ? null : { exitCode: 1, signal: null, stderrTail: '', reason: plan.reason ?? state },
      outputs: plan.outputs ?? null,
    });
    return Promise.resolve({ ok: true, job: jobId, state: 'starting' });
  }
  status(jobId: string): Promise<JobView | JobRefusal> {
    this.calls.push(`status ${jobId}`);
    return Promise.resolve(this.views.get(jobId) ?? { ok: false, reason: 'job_unknown', detail: `no job ${jobId}` });
  }
  wait(jobId: string): Promise<JobView | JobRefusal> {
    this.calls.push(`wait ${jobId}`);
    return Promise.resolve(this.views.get(jobId) ?? { ok: false, reason: 'job_unknown', detail: `no job ${jobId}` });
  }
  cancel(): Promise<JobView | JobRefusal> {
    throw new Error('ScriptedJobs: cancel');
  }
  collect(jobId: string): Promise<{ readonly ok: true; readonly paths: readonly string[] } | JobRefusal> {
    this.calls.push(`collect ${jobId}`);
    const paths = this.collected.get(jobId);
    return Promise.resolve(
      paths === undefined ? { ok: false, reason: 'job_unknown', detail: `no job ${jobId}` } : { ok: true, paths },
    );
  }
  discard(jobId: string): Promise<{ readonly ok: true } | JobRefusal> {
    this.calls.push(`discard ${jobId}`);
    return Promise.resolve({ ok: true });
  }
}

/** What R33's routes, the gateway and the spaces answer: each POST's server in turn (the last repeated). */
export interface Served {
  readonly servers: readonly (number | JobRefusal)[];
  readonly removed: { readonly ok: true } | JobRefusal;
  /** The space `measure`'s files, by name. */
  readonly space: readonly (readonly [string, string])[];
  /** The channel space's files, by name. */
  readonly channel?: readonly (readonly [string, string])[];
  /** The space `intake`'s files, by name (R36). */
  readonly intake?: readonly (readonly [string, string])[];
  /** What `specFile` reads of a job's collected outputs, by `<job> <path>`. */
  readonly collected?: readonly (readonly [string, string])[];
}

const SERVED: Served = { servers: [3], removed: { ok: true }, space: [] };

/** The ports a test holds: the ledger in memory, and every call the turns make. */
export function portsOf(props: {
  readonly jobs: JobClient;
  readonly ledger: readonly LedgerEvent[];
  readonly spec: unknown;
  readonly served?: Served;
  readonly consulted?: (member: string) => { ok: true } | { ok: false; reason: string };
  /** R20's routes; a test that reaches them gives them, any other's throw. */
  readonly datasets?: TurnPorts['datasets'];
}) {
  const served = props.served ?? SERVED;
  const events: LedgerEvent[] = [...props.ledger];
  const calls: string[] = [];
  const space = new Map<string, string>(served.space);
  const channel = new Map<string, string>(served.channel ?? []);
  const intake = new Map<string, string>(served.intake ?? []);
  const collected = new Map<string, string>(served.collected ?? []);
  let posts = 0;
  const ports: TurnPorts = {
    jobs: props.jobs,
    clock: () => T0 + 2 * HOUR,
    events: () => Promise.resolve([...events]),
    append: (e) => {
      events.push(e);
      return Promise.resolve();
    },
    writeText: (name, text) => {
      calls.push(`writeText ${name} ${text}`);
      channel.set(name, text);
      return Promise.resolve(`/channel/${name}`);
    },
    readText: (name) => {
      calls.push(`readText ${name}`);
      const text = channel.get(name);
      return text === undefined ? Promise.reject(new Error(`no file ${name}`)) : Promise.resolve(text);
    },
    report: (html) => {
      calls.push(`report ${String(html.length > 0)}`);
      return Promise.resolve();
    },
    writeRecipe: (i, trained) => {
      calls.push(`recipe ${String(i)} ${JSON.stringify(trained)}`);
      return Promise.resolve(`/channel/recipes/iteration-${String(i)}.json`);
    },
    consult: (member, text) => {
      calls.push(`consult ${member}\n${text}`);
      return Promise.resolve(props.consulted?.(member) ?? { ok: true });
    },
    continueWith: (text) => {
      calls.push(`continueWith ${text}`);
      return Promise.resolve();
    },
    resume: (on) => {
      calls.push(`resume ${String(on)}`);
      return Promise.resolve();
    },
    say: (text) => {
      calls.push(`say ${text}`);
      return Promise.resolve();
    },
    post: (text, files) => {
      calls.push(`post ${text} ${JSON.stringify(files)}`);
      return Promise.resolve();
    },
    size: (units) => {
      calls.push(`size ${JSON.stringify(units)}`);
      return Promise.resolve();
    },
    readSpec: (job) => {
      calls.push(`readSpec ${job}`);
      return Promise.resolve(props.spec);
    },
    specFile: (job, path) => {
      calls.push(`specFile ${job} ${path}`);
      const text = collected.get(`${job} ${path}`);
      return text === undefined
        ? Promise.reject(new Error(`specFile ${job} ${path}: no such file`))
        : Promise.resolve(text);
    },
    writeSpace: (name, file, text) => {
      calls.push(`writeSpace ${name} ${file} ${text}`);
      if (name === 'intake') intake.set(file, text);
      return Promise.resolve();
    },
    readSpace: (name, file) => {
      calls.push(`readSpace ${name} ${file}`);
      return Promise.resolve(intake.get(file) ?? null);
    },
    // R14 (2): nothing is left in the channel's shared space in these tests.
    shared: { mark: () => Promise.resolve(), sweep: () => Promise.resolve(null) },
    datasets: props.datasets ?? {
      search: (query) => Promise.reject(new Error(`search ${query}: no dataset routes in this test`)),
      stage: (request) => Promise.reject(new Error(`stage ${request.repo}: no dataset routes in this test`)),
    },
    runModels: {
      post: (body) => {
        calls.push(`serve ${body.job}`);
        const server = served.servers[Math.min(posts, served.servers.length - 1)] as number | JobRefusal;
        posts += 1;
        if (typeof server !== 'number') return Promise.resolve(server);
        return Promise.resolve({ ok: true as const, model: `job ${body.job}/${body.path}`, server });
      },
      delete: (model) => {
        calls.push(`remove ${model}`);
        return Promise.resolve(served.removed);
      },
    },
    gateway: {
      chat: (request) => {
        calls.push(`chat ${request.model ?? 'none'}`);
        return Promise.resolve({
          ok: true,
          text: 'reply',
          toolCalls: [],
          measurement: { finishReason: 'stop', promptTokens: 10, completionTokens: 2, server: 3 },
        });
      },
    },
    measure: {
      read: (name) => Promise.resolve(new TextEncoder().encode(space.get(name) ?? '')),
      readText: (name) => Promise.resolve(space.get(name) ?? ''),
      write: (name, text) => {
        calls.push(`write ${name}`);
        space.set(name, text);
        return Promise.resolve();
      },
      remove: (name) => {
        calls.push(`delete ${name}`);
        space.delete(name);
        return Promise.resolve();
      },
    },
  };
  return { ports, events, calls, space, channel, intake };
}

/** A frozen set's copy of `items` items for the space `measure`, and its sha256. */
export function setCopy(prefix: string, items: number): { readonly text: string; readonly sha256: string } {
  const text = Array.from({ length: items }, (_, i) =>
    JSON.stringify({
      id: `${prefix}-${String(i + 1)}`,
      system: 'sys',
      tools: [],
      messages: [{ role: 'user', content: `q${String(i + 1)}` }],
    }),
  )
    .map((line) => `${line}\n`)
    .join('');
  return { text, sha256: createHash('sha256').update(text).digest('hex') };
}
