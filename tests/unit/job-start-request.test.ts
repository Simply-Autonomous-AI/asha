// POST /agent/v1/jobs's body and grant (docs/plans/archive/resource-scheduler.md R16): the body's four fields, the grant
// checked by wire name as a module call checks it, the plugin runner's refusal answered as it gives it, and the start
// the job service is given.

import { describe, expect, it } from 'vitest';

import { jobStartNames, jobStartRequest, type JobStarter } from '../../src/daemon/jobs/start-request.js';
import type { GrantedTool } from '../../src/daemon/modules/launch.js';
import type { JobArguments, PluginCallRequest } from '../../src/daemon/modules/plugins.js';

const ENV = {
  pack: 'model_training',
  env: 'train',
  venv: '/v',
  bundle: '/v/P.app',
  entry: '/p/serve.py',
  bundleId: 'b',
  memoryGiB: 4,
  models: [],
};
const INSTALLED = { manifest: { id: 'model_training' }, dir: '/p' } as unknown as GrantedTool['installed'];
const DECLARATION = { name: 'train' } as unknown as GrantedTool['declaration'];
const GRANTED: GrantedTool = {
  wire: 'model_training__train',
  module: 'model_training',
  tool: 'train',
  installed: INSTALLED,
  classes: [],
  timeoutMs: 3_600_000,
  description: 'Trains.',
  parameters: { type: 'object', properties: {}, required: [] } as unknown as GrantedTool['parameters'],
  kind: 'command',
  declaration: DECLARATION,
};
const abandon = new AbortController().signal;
const tools = (): Promise<ReadonlyMap<string, string>> => Promise.resolve(new Map([['quantizer', '/e/q']]));
const STARTER: JobStarter = {
  channel: 'training',
  recipe: 'director',
  handle: 'director-1',
  granted: (wire) => (wire === 'model_training__train' ? GRANTED : undefined),
  roots: [],
  spaces: ['train'],
  engineTools: (wire) => (wire === 'model_training__train' ? tools : undefined),
  abandon,
};
const fill = () => Promise.resolve({});
const MADE: JobArguments = {
  ok: true,
  argumentsSha256: 'a'.repeat(64),
  argumentsJson: '{"base":"9f3c2a7b1d4e5f60"}',
  jobs: [{ name: 'base', id: '9f3c2a7b1d4e5f60', command: 'train' }],
  environment: ENV,
  jobEntry: '/p/python/train/job.py',
  job: { gpu: true, resumable: true, diskGiB: 100, floorGiB: 24, peakGiB: 330 },
  fill,
};

function plugins(answer: JobArguments = MADE) {
  const asked: PluginCallRequest[] = [];
  return {
    asked,
    jobArguments: (request: PluginCallRequest) => {
      asked.push(request);
      return Promise.resolve(answer);
    },
  };
}

const BODY = { module: 'model_training', command: 'train', arguments: { data: '/channel/d.jsonl' } };

describe('POST /agent/v1/jobs: the body and the grant (R16)', () => {
  it("a granted job command is prepared from the plugin runner's arguments and the grant's timeout", async () => {
    const p = plugins();
    expect(await jobStartRequest(STARTER, { ...BODY, resume: '9f3c2a7b1d4e5f60' }, p)).toEqual({
      status: 200,
      prepared: {
        start: {
          channel: 'training',
          startedBy: { recipe: 'director', handle: 'director-1' },
          environment: ENV,
          jobEntry: '/p/python/train/job.py',
          command: 'train',
          timeoutMs: 3_600_000,
          gpu: true,
          peakGiB: 330,
          floorGiB: 24,
          diskGiB: 100,
          resumable: true,
          argumentsSha256: 'a'.repeat(64),
          argumentsJson: '{"base":"9f3c2a7b1d4e5f60"}',
        },
        jobArguments: [{ name: 'base', id: '9f3c2a7b1d4e5f60', command: 'train' }],
        fill,
        resume: '9f3c2a7b1d4e5f60',
      },
    });
    expect(p.asked).toEqual([
      {
        agent: 'director-1',
        channel: 'training',
        plugin: INSTALLED,
        command: DECLARATION,
        engineTools: tools,
        arguments: BODY.arguments,
        roots: [],
        // The member's own spaces (model-training-team R29): a space path names one of these or is refused.
        spaces: ['train'],
        consequential: false,
        abandon,
      },
    ]);
  });

  it('a command the recipe does not grant is 403 module_forbidden, the runner not asked', async () => {
    const p = plugins();
    expect(await jobStartRequest(STARTER, { ...BODY, command: 'fuse' }, p)).toEqual({
      status: 403,
      body: { error: 'model_training/fuse is not a command recipe director grants', reason: 'module_forbidden' },
    });
    expect(p.asked).toEqual([]);
  });

  it('a wire name that collides names another command: a__b + c is not a + b__c, so 403, the runner not asked (R1-SECURITY-002)', async () => {
    const p = plugins();
    // The recipe grants pack `a__b`'s command `c`; the body asks pack `a`'s command `b__c`: one wire name, two commands.
    const collided: JobStarter = {
      ...STARTER,
      granted: (wire) => (wire === 'a__b__c' ? { ...GRANTED, wire, module: 'a__b', tool: 'c' } : undefined),
    };
    expect(await jobStartRequest(collided, { ...BODY, module: 'a', command: 'b__c' }, p)).toEqual({
      status: 403,
      body: { error: 'a/b__c is not a command recipe director grants', reason: 'module_forbidden' },
    });
    expect(p.asked).toEqual([]);
  });

  it("the runner's refusal is answered as it gives it", async () => {
    const refusal = { ok: false, reason: 'invalid_arguments', detail: 'train is not a job' } as const;
    expect(await jobStartRequest(STARTER, BODY, plugins(refusal))).toEqual({ status: 200, body: refusal });
  });

  it.each([
    [[], 'the body is not a JSON object {module, command, arguments, resume?}'],
    [{ ...BODY, extra: 1 }, 'unknown field(s): extra'],
    [{ ...BODY, module: 3 }, 'module and command are the names of a granted pack command'],
    [{ ...BODY, arguments: [] }, 'arguments is a JSON object'],
    [{ ...BODY, resume: 'NOT-AN-ID' }, 'resume is a job id: 16 lower-case hex characters'],
  ])('a body %j is 400 bad_request naming why', async (body, error) => {
    const p = plugins();
    expect(await jobStartRequest(STARTER, body, p)).toEqual({ status: 400, body: { error, reason: 'bad_request' } });
    expect(p.asked).toEqual([]);
  });
});

describe("start bound (R16): the names a start's bound quotes", () => {
  it.each([
    ['a body that names both', { module: 'model_training', command: 'train' }, 'model_training', 'train'],
    ['names cut at 64 characters', { module: 'm'.repeat(70), command: 'c'.repeat(65) }, 'm'.repeat(64), 'c'.repeat(64)],
    ['names that are not strings', { module: 7, command: null }, '?', '?'],
    ['a body that is not an object', 'x', '?', '?'],
    ['a body of null', null, '?', '?'],
  ])('%s', (_case, body, module, command) => {
    expect(jobStartNames(body)).toEqual({ module, command });
  });
});
