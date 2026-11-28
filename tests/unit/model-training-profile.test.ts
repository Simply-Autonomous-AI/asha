// A base's profile (docs/plans/model-training-team.md R9; A12's parser half): the eight fields, each refusal naming its
// field, the catalogue check of `id` and `servedAs`, and a base with no profile refused naming the profiles there are.
// The half that parses each file of `bases/` waits for step 6, which sets each profile's template sha256 and its
// `servedAs` entry.

import { describe, expect, it } from 'vitest';

import {
  parseProfile,
  profileEntriesProblem,
  profileOf,
  type EntryFacts,
  type Profile,
} from '../../images/model-training-director/src/profile.js';

const SHA = 'a'.repeat(64);

function notesProfile(): Record<string, unknown> {
  return {
    id: 'ministral-3-8b-instruct-2512-bf16',
    chatTemplateSha256: SHA,
    toolCall: { start: '[TOOL_CALLS]', format: 'name[ARGS]json' },
    stop: ['</s>'],
    loraTargets: { attention: ['self_attn.q_proj'], mlp: ['mlp.up_proj'] },
    tensors: 531,
    quantisations: ['Q8_0'],
    servedAs: 'ministral-3-8b-instruct-2512-q8_0',
  };
}

function parsed(value: unknown): Profile {
  const result = parseProfile(value);
  if (!result.ok) throw new Error(`refused: ${result.field}: ${result.message}`);
  return result.profile;
}

function refusal(change: (p: Record<string, unknown>) => void): unknown {
  const p = notesProfile();
  change(p);
  const result = parseProfile(p);
  return result.ok ? 'accepted' : { field: result.field, message: result.message };
}

describe('model training: a base profile (A12)', () => {
  it("parses the build notes' profile", () => {
    expect(parsed(notesProfile())).toEqual({
      id: 'ministral-3-8b-instruct-2512-bf16',
      chatTemplateSha256: SHA,
      toolCall: { start: '[TOOL_CALLS]', format: 'name[ARGS]json', end: null },
      stop: ['</s>'],
      loraTargets: { attention: ['self_attn.q_proj'], mlp: ['mlp.up_proj'] },
      tensors: 531,
      quantisations: ['Q8_0'],
      servedAs: 'ministral-3-8b-instruct-2512-q8_0',
    });
  });

  it.each(['id', 'chatTemplateSha256', 'toolCall', 'stop', 'loraTargets', 'tensors', 'quantisations', 'servedAs'])(
    'refuses a profile missing %s, naming it',
    (field) => {
      expect(
        refusal((p) => {
          Reflect.deleteProperty(p, field);
        }),
      ).toEqual({ field, message: 'is required' });
    },
  );

  it('refuses two quantisations, and a tool-call format the scorer has not', () => {
    expect(
      refusal((p) => {
        p.quantisations = ['Q8_0', 'Q4_K_M'];
      }),
    ).toEqual({ field: 'quantisations', message: "must name exactly one, the servedAs file's own" });
    expect(
      refusal((p) => {
        p.toolCall = { start: '<tool_call>', format: 'xml' };
      }),
    ).toEqual({
      field: 'toolCall.format',
      message: "must be one of the scorer's formats, name[ARGS]json or tagged-json",
    });
  });

  it.each([
    ['a list', ['profile'], 'profile', 'must be an object'],
    ['null', null, 'profile', 'must be an object'],
  ])('refuses a profile that is %s', (_why, value, field, message) => {
    expect(parseProfile(value)).toEqual({ ok: false, field, message });
  });

  it.each([
    ['a key it has not', { colour: 'red' }, 'colour', 'is not a key of it'],
    ['a toolCall that is a string', { toolCall: '[TOOL_CALLS]' }, 'toolCall', 'must be an object'],
    [
      'a toolCall key it has not',
      { toolCall: { start: 'x', format: 'name[ARGS]json', at: 0 } },
      'toolCall.at',
      'is not a key of it',
    ],
    ['an empty stop list', { stop: [] }, 'stop', 'must be a non-empty list'],
    ['a stop that is no string', { stop: ['</s>', 7] }, 'stop[1]', 'must be a non-empty string'],
    [
      'a template sha256 in upper case',
      { chatTemplateSha256: 'A'.repeat(64) },
      'chatTemplateSha256',
      'must be a sha256 in lower-case hex',
    ],
    [
      'an end for the name[ARGS]json format',
      { toolCall: { start: 'x', format: 'name[ARGS]json', end: 'y' } },
      'toolCall.end',
      "is the tagged-json format's alone",
    ],
    ['0 tensors', { tensors: 0 }, 'tensors', 'must be a whole number from 1'],
    ['a fraction of a tensor', { tensors: 530.5 }, 'tensors', 'must be a whole number from 1'],
    ['tensors as text', { tensors: '531' }, 'tensors', 'must be a whole number from 1'],
    [
      'an empty mlp list',
      { loraTargets: { attention: ['q'], mlp: [] } },
      'loraTargets.mlp',
      'must be a non-empty list',
    ],
  ])('refuses %s, naming the field', (_why, change, field, message) => {
    expect(refusal((p) => Object.assign(p, change))).toEqual({ field, message });
  });

  it('lets an error that is no refusal through, unchanged', () => {
    const broken = new Proxy(notesProfile(), {
      get(target, key) {
        if (key === 'tensors') throw new TypeError('the file could not be read');
        return Reflect.get(target, key) as unknown;
      },
    });
    expect(() => parseProfile(broken)).toThrow(new TypeError('the file could not be read'));
  });

  it('takes the tagged-json format with its end, and refuses it without one', () => {
    expect(
      parsed({ ...notesProfile(), toolCall: { start: '<tool_call>', format: 'tagged-json', end: '</tool_call>' } })
        .toolCall,
    ).toEqual({ start: '<tool_call>', format: 'tagged-json', end: '</tool_call>' });
    expect(
      refusal((p) => {
        p.toolCall = { start: '<tool_call>', format: 'tagged-json' };
      }),
    ).toEqual({ field: 'toolCall.end', message: 'must be a non-empty string' });
  });

  const pack = new Map<string, EntryFacts>([
    ['ministral-3-8b-instruct-2512-bf16', { kind: 'hosted', serveEnv: 'train', residentPeakGiB: null }],
    ['other-hosted', { kind: 'hosted', serveEnv: 'serve', residentPeakGiB: null }],
  ]);
  const chats = new Map<string, EntryFacts>([
    ['ministral-3-8b-instruct-2512-q8_0', { kind: 'chat', serveEnv: null, residentPeakGiB: 17.9 }],
    ['unmeasured-q8_0', { kind: 'chat', serveEnv: null, residentPeakGiB: null }],
  ]);

  it('names a hosted entry of the pack with serve.env train, and a chat entry with a recorded peak', () => {
    const profile = parsed(notesProfile());
    expect(profileEntriesProblem(profile, pack, chats)).toBeNull();
    expect(profileEntriesProblem({ ...profile, id: 'other-hosted' }, pack, chats)).toEqual({
      field: 'id',
      message: 'other-hosted is no hosted entry of the pack with serve.env train',
    });
    expect(profileEntriesProblem({ ...profile, servedAs: 'unmeasured-q8_0' }, pack, chats)).toEqual({
      field: 'servedAs',
      message: 'unmeasured-q8_0 is no chat entry with a recorded peak',
    });
    expect(profileEntriesProblem({ ...profile, servedAs: 'absent' }, pack, chats)).toEqual({
      field: 'servedAs',
      message: 'absent is no chat entry with a recorded peak',
    });
  });

  it('refuses a base with no profile, listing the two there are', () => {
    const one = parsed(notesProfile());
    const two = parsed({ ...notesProfile(), id: 'qwen3.5-2b-base' });
    expect(profileOf('qwen3.5-2b-base', [one, two])).toEqual({ ok: true, profile: two });
    expect(profileOf('llama-4', [one, two])).toEqual({
      ok: false,
      message: 'base llama-4 has no profile; the profiles are ministral-3-8b-instruct-2512-bf16, qwen3.5-2b-base',
    });
  });
});
