// A reply's named fields (docs/plans/archive/image-generation.md R34): the recipe's `answerSchema` read strictly, each refusal by
// its message; the reply tool it replaces, on a user's turn and a call's, every other tool as before; a reply's fields
// written as one `KEY: value` line each, in the order the model filled them, values on one line; arguments that are not
// all strings left for the ordinary correction; and the SDK's decide acting on the written text. Absent, reply takes
// `text`, byte for byte.

import { describe, expect, it } from 'vitest';

import {
  REPLY_TOOL,
  answerProblem,
  callAnswerTool,
  callTools,
  channelTools,
  decide,
  shapedReplyArguments,
} from '../../src/agent-sdk/channel.js';
import { DefinitionError, parseRecipe } from '../../src/daemon/definitions/index.js';
import { present } from '../../src/shared/assert-present.js';
import type { AnswerSchema, ChatRequest, ChatResponse, ConversationMessage } from '../../src/shared/protocol.js';

const SCHEMA: AnswerSchema = {
  type: 'object',
  anyOf: [
    {
      type: 'object',
      properties: { reason: { type: 'string' }, case: { type: 'string', enum: ['new'] } },
      required: ['reason', 'case'],
    },
  ],
};
const RECIPE = {
  id: 'analyst',
  image: 'default-image',
  description: 'd',
  prompt: 'p',
  model: 'm',
  startupTimeoutMs: 1,
  messageTimeoutMs: 1,
  chat: {},
  tools: [],
};
const VARIANT = 'answerSchema variant 1';

describe('the recipe’s answerSchema (R34)', () => {
  it('is carried as written, or absent', () => {
    expect(parseRecipe({ ...RECIPE, answerSchema: SCHEMA }, 'r.json').answerSchema).toEqual(SCHEMA);
    expect(parseRecipe(RECIPE, 'r.json')).not.toHaveProperty('answerSchema');
  });

  it.each([
    ['not an object', 'x', 'answerSchema must be {type: "object", anyOf: [at least one variant]}'],
    ['no anyOf', { type: 'object' }, 'answerSchema must be {type: "object", anyOf: [at least one variant]}'],
    [
      'an empty anyOf',
      { type: 'object', anyOf: [] },
      'answerSchema must be {type: "object", anyOf: [at least one variant]}',
    ],
    [
      'a variant that is no object',
      { type: 'object', anyOf: [1] },
      `${VARIANT} must be {type: "object", properties, required}`,
    ],
    [
      'a variant with no properties',
      { type: 'object', anyOf: [{ type: 'object', properties: {}, required: [] }] },
      `${VARIANT} has no properties`,
    ],
    [
      'a field that is no string',
      { type: 'object', anyOf: [{ type: 'object', properties: { n: { type: 'number' } }, required: [] }] },
      `${VARIANT}'s n is not a string`,
    ],
    [
      'a required name that is no property',
      { type: 'object', anyOf: [{ type: 'object', properties: { a: { type: 'string' } }, required: ['b'] }] },
      `${VARIANT}'s required must list its properties`,
    ],
  ])('refuses %s at load, naming it', (_what, answerSchema, why) => {
    const read = () => parseRecipe({ ...RECIPE, answerSchema }, 'r.json');
    expect(read).toThrow(DefinitionError);
    expect(read).toThrow(`r.json: ${why}`);
  });
});

describe('the reply tool (R34)', () => {
  it('takes the fields in place of text on a user’s turn, the description and every other tool as before', () => {
    const plain = channelTools('a-1', [], []);
    const shaped = channelTools('a-1', [], [], false, SCHEMA);
    expect(shaped[0]).toEqual({
      type: 'function',
      function: { name: 'reply', description: REPLY_TOOL.function.description, parameters: SCHEMA },
    });
    expect(shaped.slice(1)).toEqual(plain.slice(1));
    expect(plain[0]).toEqual(REPLY_TOOL);
  });

  it('takes the fields in place of text on a call’s turn, and is unchanged with none', () => {
    expect(callTools('d-1', [], true, SCHEMA)).toEqual([
      {
        type: 'function',
        function: { name: 'reply', description: callAnswerTool('d-1').function.description, parameters: SCHEMA },
      },
    ]);
    expect(callTools('d-1', [], true)).toEqual([callAnswerTool('d-1')]);
  });
});

describe('a reply’s fields written as its text (R34)', () => {
  it('writes one KEY: value line each, in the order filled, each value on one line', () => {
    expect(
      shapedReplyArguments({ reason: ' two\nlines  here ', case: 'edit-build', image: 'b8', change: 'none' }),
    ).toEqual({ text: 'REASON: two lines here\nCASE: edit-build\nIMAGE: b8\nCHANGE: none' });
  });

  it.each([
    ['a number', { case: 1 }],
    ['nothing', {}],
  ])('leaves %s as it is, with no text, for the ordinary correction', (_what, args) => {
    expect(shapedReplyArguments(args)).toEqual(args);
  });

  const message = {
    id: 'm1',
    channel: 'main',
    conversation: 'c1',
    from: 'alice',
    kind: 'input',
    text: 'a boat',
    at: 't',
  } as unknown as ConversationMessage;
  const decideWith = (replies: ChatResponse[], answerSchema?: AnswerSchema) => {
    const sent: ChatRequest[] = [];
    return {
      sent,
      calls: decide({
        model: {
          chat: (r: ChatRequest) => {
            sent.push(r);
            return Promise.resolve(present(replies.shift(), 'replies.shift()'));
          },
        },
        request: { messages: [{ role: 'user', content: 'x' }], maxTokens: 10, tools: channelTools('a-1', [], []) },
        message,
        roster: [],
        maxRounds: 3,
        maxCorrections: 2,
        ...(answerSchema === undefined ? {} : { answerSchema }),
      }),
    };
  };
  const reply = (args: Record<string, unknown>): ChatResponse => ({
    ok: true,
    text: '',
    toolCalls: [{ id: 'r1', name: 'reply', arguments: args }],
  });

  it('decide acts on the written text', async () => {
    const { calls } = decideWith([reply({ reason: 'A boat.', case: 'new' })], SCHEMA);
    expect(await calls).toEqual([{ id: 'r1', name: 'reply', arguments: { text: 'REASON: A boat.\nCASE: new' } }]);
  });

  const FORMS =
    'the reply fits none of the answer\'s forms; call reply again with the fields of exactly one, each a string, a listed value where values are listed: (1) reason, case = "new"';
  const correctionOf = (request: ChatRequest | undefined) =>
    present(request, 'the correcting request').messages.find((m) => m.role === 'tool');

  it('decide corrects fields that are not strings, naming the answer’s forms, and acts on the corrected reply', async () => {
    const { calls, sent } = decideWith([reply({ case: 1 }), reply({ reason: 'A boat.', case: 'new' })], SCHEMA);
    expect(await calls).toEqual([{ id: 'r1', name: 'reply', arguments: { text: 'REASON: A boat.\nCASE: new' } }]);
    expect(sent).toHaveLength(2);
    expect(correctionOf(sent[1])).toEqual({ role: 'tool', toolCallId: 'r1', content: FORMS });
  });

  // A server given the schema flattened (the catalogue's toolParameters "flat") can send what fits no variant.
  it.each([
    ['a required field missing', { case: 'new' }],
    ['a value outside its enum', { reason: 'A boat.', case: 'edit' }],
    ['a field no variant has', { reason: 'A boat.', case: 'new', keep: '3' }],
    ['an invented text field', { text: 'REASON: A boat.' }],
  ])('decide corrects %s before anything is posted', async (_what, args) => {
    const { calls, sent } = decideWith([reply(args), reply({ reason: 'A boat.', case: 'new' })], SCHEMA);
    expect(await calls).toEqual([{ id: 'r1', name: 'reply', arguments: { text: 'REASON: A boat.\nCASE: new' } }]);
    expect(correctionOf(sent[1])).toEqual({ role: 'tool', toolCallId: 'r1', content: FORMS });
  });

  it('fails loudly when the reply still fits no form after maxCorrections', async () => {
    const { calls, sent } = decideWith([reply({ case: 'x' }), reply({ case: 'y' }), reply({ case: 'z' })], SCHEMA);
    await expect(calls).rejects.toThrow(`still invalid after 2 corrections: ${FORMS}`);
    expect(sent).toHaveLength(3);
  });

  it('names every variant, each field’s allowed values and which are optional, and leaves a field’s length bounds to the prompt', () => {
    const verdicts: AnswerSchema = {
      type: 'object',
      anyOf: [
        {
          type: 'object',
          properties: {
            verdict: { type: 'string', enum: ['accept'] },
            keep: { type: 'string', minLength: 1, maxLength: 2 },
          },
          required: ['verdict'],
        },
        {
          type: 'object',
          properties: { verdict: { type: 'string', enum: ['truncate', 'cut'] }, keep: { type: 'string' } },
          required: ['verdict', 'keep'],
        },
      ],
    };
    const forms =
      'the reply fits none of the answer\'s forms; call reply again with the fields of exactly one, each a string, a listed value where values are listed: (1) verdict = "accept", keep (optional); (2) verdict = "truncate" | "cut", keep';
    expect(answerProblem({ verdict: 'accept' }, verdicts)).toBeNull();
    expect(answerProblem({ verdict: 'accept', keep: '10' }, verdicts)).toBeNull();
    expect(answerProblem({ verdict: 'cut', keep: '3' }, verdicts)).toBeNull();
    // A length bound is the prompt's: a model at temperature 0 repeats an over-long value, so it is not corrected.
    expect(answerProblem({ verdict: 'accept', keep: '' }, verdicts)).toBeNull();
    expect(answerProblem({ verdict: 'accept', keep: '100' }, verdicts)).toBeNull();
    expect(answerProblem({ verdict: 'reject' }, verdicts)).toBe(forms);
    expect(answerProblem({ verdict: 'truncate' }, verdicts)).toBe(forms);
  });

  it('leaves a reply’s text alone with no schema', async () => {
    const { calls } = decideWith([reply({ text: 'REASON: x' })]);
    expect(await calls).toEqual([{ id: 'r1', name: 'reply', arguments: { text: 'REASON: x' } }]);
  });
});
