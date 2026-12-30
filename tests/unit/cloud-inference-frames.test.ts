// Cloud Connect 6's inference frame kinds (the web plan cloud-connect-inference.md, "What an inference session carries";
// R36, R37, R46; A12): the registry entries, each purpose's rate sums, the sealed sizes, and each kind's exact form.

import { describe, expect, it } from 'vitest';

import {
  INFERENCE_KINDS,
  inferenceFrameBytes,
  readInferenceFrame,
  writeInferenceFrame,
  type InferenceItem,
} from '../../src/daemon/cloud/inference-frames.js';
import {
  FRAME_KINDS,
  INFERENCE_SESSION_KINDS,
  kindIn,
  readTabFrame,
  registryProblems,
  writeHostFrame,
  type FrameKind,
} from '../../src/daemon/cloud/relay-frames.js';

const plain = (value: unknown): Buffer => Buffer.from(JSON.stringify(value), 'utf8');
const ID = '0123456789abcdef';

describe('the inference kinds (R37)', () => {
  it('are registered exactly as the plan tables them', () => {
    expect(
      INFERENCE_KINDS.map((each) => [
        each.kind,
        each.direction,
        each.burst,
        each.everySeconds,
        each.maxBytes,
        each.whenFull,
        each.roles,
      ]),
    ).toEqual([
      ['inf_req', 'tab>host', 2, 1, 135_168, 'close', ['owner']],
      ['inf_part', 'tab>host', 10, 0.125, 135_168, 'close', ['owner']],
      ['inf_cancel', 'tab>host', 2, 1, 256, 'drop-oldest', ['owner']],
      ['inf_state', 'host>tab', 2, 60, 4_096, 'drop-oldest', null],
      ['inf_out', 'host>tab', 4, 0.25, 16_384, 'close', null],
    ]);
  });

  it("an inference session's set is the base kinds and the five, and the console's set is unchanged (R36)", () => {
    expect(INFERENCE_SESSION_KINDS.map((each) => each.kind)).toEqual([
      'open',
      'heartbeat',
      'bye',
      'heartbeat_ack',
      'inf_req',
      'inf_part',
      'inf_cancel',
      'inf_state',
      'inf_out',
    ]);
    expect(FRAME_KINDS.map((each) => each.kind)).toEqual([
      'open',
      'heartbeat',
      'bye',
      'caps',
      'heartbeat_ack',
      'telemetry',
      'ch_action',
      'ch_ack',
      'ch_reply',
      'ch_list',
      'ch_event',
      'ch_delta',
      'api_req',
      'api_cancel',
      'api_res',
      'api_end',
      'file_req',
      'file_info',
      'host_bye',
      'apps',
      'app_job',
      'app_req',
      'app_res',
      'up_s3',
      'switches',
      'reads',
      'trace',
      'again',
      'recent',
    ]);
  });

  it('each purpose holds the registry rules on its own (R36)', () => {
    expect(registryProblems(INFERENCE_SESSION_KINDS)).toEqual([]);
    expect(registryProblems(FRAME_KINDS)).toEqual([]);
  });

  it('inf_out at 12.5 a second breaks the inference sum, so the rule is live for the set (R36)', () => {
    const flooded: FrameKind[] = INFERENCE_SESSION_KINDS.map((each) =>
      each.kind === 'inf_out' ? { ...each, everySeconds: 0.08 } : each,
    );
    const problems = registryProblems(flooded);
    expect(problems).toHaveLength(1);
    expect(problems[0]).toMatch(/^the host>tab kinds add up to 12\.56\d* frames a second, over 12$/);
  });

  it("the sums are the plan's: 10.08 from the connector, 4.07 from the host", () => {
    const sum = (direction: FrameKind['direction']): number =>
      INFERENCE_SESSION_KINDS.filter((each) => each.direction === direction).reduce(
        (total, each) => total + 1 / each.everySeconds,
        0,
      );
    expect(sum('tab>host').toFixed(2)).toBe('10.08');
    expect(sum('host>tab').toFixed(2)).toBe('4.07');
  });

  it('each kind is found in its own purpose and not in the other (R36)', () => {
    expect(kindIn('inf_req', 'inference')?.kind).toBe('inf_req');
    expect(kindIn('inf_req', 'console')).toBeUndefined();
    expect(kindIn('ch_action', 'inference')).toBeUndefined();
    expect(kindIn('heartbeat', 'inference')?.kind).toBe('heartbeat');
    expect(kindIn('caps', 'inference')).toBeUndefined();
  });
});

describe('reading the tab side under a purpose (R36)', () => {
  it("refuses an open that names a purpose: the purpose is the ring's, signed by the mint (R34)", () => {
    for (const purpose of ['inference', 'console'])
      expect(readTabFrame(plain({ k: 'open', token: 't', purpose }), 'inference')).toEqual({
        ok: false,
        why: 'malformed',
      });
    expect(readTabFrame(plain({ k: 'open', token: 't' }), 'inference')).toMatchObject({ ok: true });
  });

  it('an inference kind is unknown in a console session, and a console kind in an inference session', () => {
    const request = { k: 'inf_cancel', id: ID };
    expect(readTabFrame(plain(request), 'console')).toEqual({ ok: false, why: 'unknown-kind' });
    expect(readTabFrame(plain(request), 'inference')).toMatchObject({
      ok: true,
      frame: { kind: 'inf_cancel', id: ID },
    });
    expect(readTabFrame(plain({ k: 'ch_ack' }), 'inference')).toEqual({ ok: false, why: 'unknown-kind' });
    expect(readTabFrame(plain({ k: 'heartbeat', token: 't' }), 'inference')).toMatchObject({ ok: true });
  });

  it("a frame over its kind's size is too large", () => {
    const data = 'A'.repeat(135_200);
    expect(readTabFrame(plain({ k: 'inf_part', id: ID, n: 1, data }), 'inference')).toEqual({
      ok: false,
      why: 'too-large',
    });
  });
});

describe("each kind's exact form (R37)", () => {
  const data = Buffer.from('{"model":"m"}').toString('base64');
  const valid: readonly Record<string, unknown>[] = [
    { k: 'inf_req', id: ID, op: 'chat', parts: 1, data },
    { k: 'inf_req', id: ID, op: 'models', parts: 1, data: '' },
    { k: 'inf_req', id: ID, op: 'chat', parts: 11, data },
    { k: 'inf_part', id: ID, n: 1, data },
    { k: 'inf_part', id: ID, n: 10, data },
    { k: 'inf_cancel', id: ID },
  ];
  const invalid: readonly Record<string, unknown>[] = [
    { k: 'inf_req', id: ID, op: 'chat', parts: 1, data, extra: 1 },
    { k: 'inf_req', id: ID, op: 'chat', parts: 1 },
    { k: 'inf_req', id: ID.slice(1), op: 'chat', parts: 1, data },
    { k: 'inf_req', id: ID.toUpperCase(), op: 'chat', parts: 1, data },
    { k: 'inf_req', id: ID, op: 'embed', parts: 1, data },
    { k: 'inf_req', id: ID, op: 'chat', parts: 0, data },
    { k: 'inf_req', id: ID, op: 'chat', parts: 12, data },
    { k: 'inf_req', id: ID, op: 'chat', parts: 1.5, data },
    { k: 'inf_req', id: ID, op: 'chat', parts: 1, data: 'not base64!' },
    { k: 'inf_req', id: ID, op: 'chat', parts: 1, data: 'QQ' },
    { k: 'inf_part', id: ID, n: 0, data },
    { k: 'inf_part', id: ID, n: 11, data },
    { k: 'inf_part', id: ID, data },
    { k: 'inf_cancel', id: ID, why: 'x' },
    { k: 'inf_cancel' },
  ];

  it.each(valid)('accepts %j', (value) => {
    expect(readTabFrame(plain(value), 'inference')).toMatchObject({ ok: true, frame: { kind: value['k'] } });
  });

  it.each(invalid)('refuses %j as malformed', (value) => {
    expect(readTabFrame(plain(value), 'inference')).toEqual({ ok: false, why: 'malformed' });
  });

  it('reads the fields through readInferenceFrame', () => {
    expect(readInferenceFrame('inf_req', { k: 'inf_req', id: ID, op: 'chat', parts: 2, data })).toEqual({
      kind: 'inf_req',
      id: ID,
      op: 'chat',
      parts: 2,
      data,
    });
    expect(readInferenceFrame('inf_part', { k: 'inf_part', id: ID, n: 3, data })).toEqual({
      kind: 'inf_part',
      id: ID,
      n: 3,
      data,
    });
  });
});

describe("the host's frames (R37, R46)", () => {
  const ITEM: InferenceItem = { id: ID, n: 0, head: { status: 200, stream: true }, text: 'data: {}\n\n' };
  const out = (
    items: readonly InferenceItem[],
  ): { readonly kind: 'inf_out'; readonly items: readonly InferenceItem[] } => ({
    kind: 'inf_out',
    items,
  });

  it('writes inf_state and inf_out of their exact form, items of several requests in one frame', () => {
    expect(JSON.parse(writeHostFrame({ kind: 'inf_state', on: true, models: ['m-1'], max: 2 }).toString())).toEqual({
      k: 'inf_state',
      on: true,
      models: ['m-1'],
      max: 2,
    });
    const usage = { prompt_tokens: 10, completion_tokens: 5, duration_ms: 900 };
    const other = 'fedcba9876543210';
    const items: InferenceItem[] = [
      ITEM,
      { id: other, n: 0, head: { status: 429, stream: false, retryAfter: 5, noRetry: true }, text: '{}', end: {} },
      { id: ID, n: 1 },
      { id: ID, n: 2, text: 'data: [DONE]\n\n', end: { usage } },
    ];
    expect(JSON.parse(writeHostFrame(out(items)).toString())).toEqual({ k: 'inf_out', items });
  });

  it('refuses an empty frame, a seventeenth item, a status out of range, a bad id and bad usage, as defects', () => {
    const bad: readonly InferenceItem[][] = [
      [],
      Array.from({ length: 17 }, (_, n) => ({ id: ID, n })),
      [{ ...ITEM, head: { status: 99, stream: false } }],
      [{ ...ITEM, head: { status: 200, stream: false, retryAfter: -1 } }],
      [{ ...ITEM, id: 'x' }],
      [{ ...ITEM, n: -1 }],
      [{ id: ID, n: 0, end: { usage: { prompt_tokens: 1.5, completion_tokens: 0, duration_ms: 0 } } }],
    ];
    for (const items of bad)
      expect(() => writeInferenceFrame(out(items))).toThrow('an inf_out frame is not of its form');
    expect(writeInferenceFrame(out(Array.from({ length: 16 }, (_, n) => ({ id: ID, n }))))).toMatchObject({
      k: 'inf_out',
    });
  });

  /** An item whose text makes the frame's JSON exactly `bytes` long, from `unit` (its JSON bytes each) and filler. */
  function sized(bytes: number, unit: string, unitBytes: number): InferenceItem {
    const base = inferenceFrameBytes({ k: 'inf_out', items: [{ id: ID, n: 0, text: '' }] });
    const units = Math.floor((bytes - base) / unitBytes);
    return { id: ID, n: 0, text: unit.repeat(units) + 'x'.repeat(bytes - base - units * unitBytes) };
  }

  it.each([
    ['escaped quotes', '"', 2],
    ['three-byte characters', '\u20ac', 3],
  ])(
    'measures inf_out in bytes of its JSON, not characters: %s past 16,384 bytes are a defect (R46)',
    (_name, unit, unitBytes) => {
      const over = sized(16_385, unit, unitBytes);
      expect(over.text?.length).toBeLessThan(16_000);
      expect(inferenceFrameBytes({ k: 'inf_out', items: [over] })).toBe(16_385);
      expect(() => writeInferenceFrame(out([over]))).toThrow('an inf_out frame is over 16384 bytes');
      const at = sized(16_384, unit, unitBytes);
      expect(inferenceFrameBytes(writeInferenceFrame(out([at])))).toBe(16_384);
    },
  );
});
