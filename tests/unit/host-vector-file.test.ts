// The vectors file of the application host (chat step 12a, T12a; docs/plans/chat.md step 12, R40, R106, R122, R127):
// tests/fixtures/app-shell/host-event-vectors.json is well formed (its form, and for each case a line that says what it finds
// out and one that says where its lines come from), and every answer it marks as captured is what the daemon's own routes write
// now, run again over a real socket (tests/helpers/host-vector-captures.ts: the application API's route, the run, the launch, the
// channel's watch, a conversation's first events and a stop, each with its real daemon): a status, the mark `asha-failure: 1`, a
// content type and bytes for an answer, the lines for a stream, each its own as the file holds it. A case also answers each
// request it says was made by a server step of its own, or says that it is left open (a `waiting`), since a request nothing
// answers is one no host's call can finish on. Each check is shown to fail. The host held to the file is
// tests/unit/local-host-vectors.dom.test.ts.

import { describe, expect, it } from 'vitest';

import { present } from '../../src/shared/assert-present.js';
import { CAPTURES } from '../helpers/host-vector-captures.js';
import {
  bodyOf,
  captureDifference,
  formProblems,
  has,
  loadVectors,
  requestDifference,
  writtenEvents,
  type Answer,
  type Case,
  type Expects,
  type Obj,
  type Vectors,
} from '../helpers/host-vector-file.js';

const vectors = loadVectors();
const OK = 200;
const encoder = new TextEncoder();
const decoder = new TextDecoder();

const CAPTURE_NAMES = Object.keys(CAPTURES);

describe('the vectors file is well formed', () => {
  it('has no problem of form, and every case says what it finds out and where its lines come from', () => {
    expect(formProblems(vectors, CAPTURE_NAMES)).toEqual([]);
    expect(vectors.cases.length).toBeGreaterThan(0);
  });

  it('is refused for each way its form can be wrong (the check is shown to fail)', () => {
    const base = present(vectors.cases[0], 'a case');
    const broken = (change: Partial<Record<keyof Case, unknown>>): Vectors => ({
      ...vectors,
      cases: [{ ...base, ...change } as Case],
    });
    const problem = (file: Vectors): string => formProblems(file, CAPTURE_NAMES).join(' | ');
    const server = (answer: Obj): Vectors =>
      broken({ steps: [{ server: { expects: { method: 'GET', target: '/' }, ...answer } }] });
    expect(problem(broken({ finds: '' }))).toContain('no line that says what it finds out');
    expect(problem(broken({ source: undefined }))).toContain('no say of where its lines come from');
    expect(problem(broken({ id: 'Not Kebab' }))).toContain('not a kebab-case name');
    expect(problem(broken({ steps: [] }))).toContain('no steps');
    expect(problem(broken({ steps: [{ call: 'fly', as: 'x' }] }))).toContain('the call fly is not one of');
    expect(problem(broken({ steps: [{ call: 'run', as: 'x', colour: 'red' }] }))).toContain(
      'has the unknown key colour',
    );
    expect(problem(broken({ steps: [{ close: 'x', tick: 1 }] }))).toContain('names close and tick');
    expect(
      problem(
        broken({ steps: [{ server: { expects: { method: 'GET', target: '/', speed: 1 }, status: OK, text: '' } }] }),
      ),
    ).toContain('expects has the unknown key speed');
    expect(problem(server({ status: OK, text: '', events: [] }))).toContain('has text and events');
    expect(problem(server({ status: OK }))).toContain('has no body');
    expect(problem(server({ text: '' }))).toContain('a text answer has no status');
    expect(problem(server({ status: OK, events: [] }))).toContain(
      'only a text answer has a status, a failure or reads',
    );
    expect(problem(server({ events: [{ type: 'end', data: { type: 'error' } }] }))).toContain(
      'whose type is not its data line',
    );
    expect(problem(server({ events: [{ id: 'p1', type: 'end', data: { type: 'end' } }] }))).toContain(
      "the daemon's line cannot carry",
    );
    expect(problem(server({ status: OK, text: '' }))).toContain('neither capture nor madeUp');
    expect(problem(server({ status: OK, text: '', capture: 'run-down', madeUp: 'why' }))).toContain(
      'both capture and madeUp',
    );
    expect(problem(server({ status: OK, text: '', madeUp: '' }))).toContain('a madeUp that gives no reason');
    expect(problem(server({ status: OK, text: '', madeUp: 'why', sentDiffers: 'so' }))).toContain(
      'says its request differs from a capture it has none of',
    );
    expect(problem(server({ fail: 'tea', madeUp: 'why' }))).toContain('fail is one of');
    expect(problem(server({ status: OK, text: '', fail: 'network', madeUp: 'why' }))).toContain('text and fail');
    expect(problem(broken({ hosts: ['local'] }))).toContain('a case for one host does not say why');
    expect(problem(broken({ hosts: ['website'] }))).toContain('a case for one host does not say why');
    expect(problem(broken({ why: 'a reason' }))).toContain('a case for both hosts has a why');
    expect(problem(broken({ hosts: ['moon'], why: 'a reason' }))).toContain('hosts is absent (both)');
    expect(problem(broken({ hosts: ['local', 'website'], why: 'a reason' }))).toContain('hosts is absent (both)');
    expect(problem(broken({ steps: [{ write: 'x', events: [] }] }))).toContain('the write says neither capture');
    expect(problem(broken({ hosts: ['website'], why: 'a reason' }))).toContain('names no step of its own');
    expect(problem(broken({ hosts: ['website'], why: 'a reason', failsAt: 99 }))).toContain('names no step of its own');
    expect(problem(broken({ hosts: ['local'], why: 'a reason', failsAt: 0 }))).toContain('only a case for the website');
    expect(problem(broken({ failsAt: 0 }))).toContain('only a case for the website');
    expect(problem(server({ status: OK, text: '{"a":1}', reads: { a: 2 } }))).toContain(
      'reads is not what the text says',
    );
    expect(problem(server({ events: [], then: 'cut' }))).toContain('then is finish or hold');
    expect(problem(server({ status: OK, text: '', capture: 'nothing-of-the-kind' }))).toContain(
      'the capture nothing-of-the-kind',
    );
    expect(problem({ ...vectors, cases: [base, base] })).toContain('the id is used twice');
  });

  it('answers each request a case says was made by a step of it, or the case says that it is left open (the check is shown to fail)', () => {
    const problem = (file: Vectors): string => formProblems(file, CAPTURE_NAMES).join(' | ');
    const bodyCase = present(
      vectors.cases.find((each) => each.id === 'say-a-body-of-32768-bytes-is-sent-and-32769-is-refused-in-words'),
      'the case of the body bound',
    );
    const runRead = (step: Obj): boolean =>
      JSON.stringify((step['server'] as Obj | undefined)?.['expects']) ===
      JSON.stringify({ method: 'GET', target: `/v1/apps/run?app=${vectors.app}` });
    // The case as it was: the second say's read of the run, the third request, had no step that answered it.
    const reads = bodyCase.steps.flatMap((step, at) => (runRead(step) ? [at] : []));
    expect(reads).toHaveLength(2);
    const old: Case = { ...bodyCase, steps: bodyCase.steps.filter((_step, at) => at !== reads[1]) };
    const withOld = (change: Partial<Record<keyof Case, unknown>>): Vectors => ({
      ...vectors,
      cases: [{ ...old, ...change } as Case],
    });
    expect(problem({ ...vectors, cases: [bodyCase] })).toBe('');
    expect(problem(withOld({}))).toContain(
      `${bodyCase.id}: the request GET /v1/apps/run?app=${vectors.app} is one the case says was made, no server step answers it`,
    );
    // The same request listed twice and answered once is one that nothing answers; answered twice it is none.
    expect(problem(withOld({}))).toContain('(it expects waiting: 0)');
    // A case that says it is left open (a waiting that counts what nothing answers) is allowed it.
    const open = old.steps.map((step) =>
      (step['expect'] as Obj | undefined)?.['waiting'] === 0 ? { expect: { waiting: 1 } } : step,
    );
    expect(problem(withOld({ steps: open }))).toBe('');
    // And one that says it with too small a number is not.
    const two = old.steps.map((step) =>
      Array.isArray((step['expect'] as Obj | undefined)?.['requests'])
        ? { expect: { requests: [...((step['expect'] as Obj)['requests'] as string[]), 'GET /v1/apps/run?app=chat'] } }
        : step,
    );
    expect(problem(withOld({ steps: [...two.slice(0, -1), { expect: { waiting: 1 } }] }))).toContain(
      'no server step answers it',
    );
    // A request of a stream is answered by the step that has its position.
    const stream = (after: string): Obj => ({
      server: {
        expects: { method: 'GET', target: '/v1/apps/chat/api/changes', after },
        status: OK,
        text: '',
        madeUp: 'why',
      },
    });
    const asked = (...lines: string[]): Obj => ({ expect: { requests: lines } });
    const streams = (...steps: Obj[]): string => problem(withOld({ steps }));
    const feed = 'GET /v1/apps/chat/api/changes';
    expect(streams(asked(`${feed} after=a`), stream('b'))).toContain(`the request ${feed} after=a is one`);
    expect(streams(asked(`${feed} after=a`), stream('a'))).not.toContain('is one the case says was made');
    expect(streams(asked(feed), stream('a'))).toContain(`the request ${feed} is one`);
    // The last of the case's lists holds all the requests made so far, the ones an earlier list holds among them.
    expect(streams(asked(`${feed} after=a`), stream('a'), asked(`${feed} after=a`, `${feed} after=b`))).toContain(
      `the request ${feed} after=b is one`,
    );
  });

  it('is refused when its opening read is missing, is of another application, holds another user or no run', () => {
    const problem = (file: Vectors): string => formProblems(file, CAPTURE_NAMES).join(' | ');
    const opening = vectors.opening;
    const answering = (text: string, target = `/v1/apps/run?app=${vectors.app}`): Vectors => ({
      ...vectors,
      opening: { ...opening, expects: { method: 'GET', target }, text },
    });
    const run = (JSON.parse(opening['text'] as string) as Obj)['run'];
    expect(problem({ ...vectors, opening: undefined as unknown as Obj })).toContain('the file has no opening');
    expect(problem(answering(JSON.stringify({ run, user: vectors.user }), '/v1/apps/run?app=other'))).toContain(
      'the opening is not the read of the run of the file’s app',
    );
    expect(problem(answering(JSON.stringify({ run, user: 'bob' })))).toContain(
      'the opening’s answer does not hold the file’s user',
    );
    expect(problem(answering(JSON.stringify({ user: vectors.user })))).toContain('the opening’s answer holds no run');
    expect(problem(answering('not json'))).toContain('the opening’s answer does not hold the file’s user');
  });
});

describe('what the file holds is what the daemon writes', () => {
  /** Every answer, and every write to a held stream, of every case that names the capture it came from, with its case. */
  const named = vectors.cases.flatMap((each) =>
    each.steps.flatMap((step) => {
      const answer = (step['server'] ?? (has(step, 'write') ? step : undefined)) as (Answer & Obj) | undefined;
      return answer?.capture === undefined
        ? []
        : [
            {
              id: each.id,
              name: answer.capture,
              answer,
              expects: (step['server'] === undefined ? undefined : answer.expects) as Expects | undefined,
            },
          ];
    }),
  );

  it('uses each capture, and names no other', () => {
    const byName = (a: string, b: string): number => a.localeCompare(b);
    expect([...new Set(named.map((each) => each.name))].sort(byName)).toEqual([...CAPTURE_NAMES].sort(byName));
  });

  it.each(CAPTURE_NAMES)('%s: what the real daemon writes is what the file holds of it', async (name) => {
    const written = await present(CAPTURES[name], name)();
    const uses = named.filter((each) => each.name === name);
    expect(uses.length).toBeGreaterThan(0);
    uses.forEach((use) => {
      expect(captureDifference(use.answer, written), use.id).toEqual([]);
      // The request the file says the host makes is the one the capture was sent, or the step says why it is not.
      if (use.expects !== undefined)
        expect(requestDifference(use.expects, written.request, use.answer.sentDiffers), use.id).toEqual([]);
    });
  });

  it("is shown to fail: a request that is not the capture's, and a step that says it differs when it does not, are each refused", async () => {
    const use = present(
      named.find((each) => each.expects?.body !== undefined && each.answer.sentDiffers === undefined),
      'a captured step that sends a body',
    );
    const expects = present(use.expects, 'its request');
    const written = await present(CAPTURES[use.name], use.name)();
    expect(requestDifference(expects, written.request, undefined)).toEqual([]);
    expect(requestDifference({ ...expects, body: { other: 1 } }, written.request, undefined)).not.toEqual([]);
    expect(requestDifference({ ...expects, after: 'feed-1.1' }, written.request, undefined)).not.toEqual([]);
    expect(requestDifference(expects, written.request, 'a reason it was said to differ')).not.toEqual([]);
    // A reason excuses another body, query or position, never another method or another route.
    expect(requestDifference({ ...expects, body: { other: 1 } }, written.request, 'a reason')).toEqual([]);
    expect(requestDifference({ ...expects, target: `${expects.target}?x=1` }, written.request, 'a reason')).toEqual([]);
    expect(requestDifference({ ...expects, target: '/elsewhere' }, written.request, 'a reason')).not.toEqual([]);
    expect(requestDifference({ ...expects, method: 'DELETE' }, written.request, 'a reason')).not.toEqual([]);
  });

  it('is shown to fail: lines the capture has in another order are refused, and lines it leaves out are allowed', async () => {
    const stream = present(
      named.find((each) => each.answer.events !== undefined && each.answer.events.length > 2),
      'a captured stream of three lines or more',
    );
    const events = present(stream.answer.events, 'its lines');
    const written = await present(CAPTURES[stream.name], stream.name)();
    const first = present(events[0], 'a line');
    const second = present(events[1], 'a line');
    expect(captureDifference({ ...stream.answer, events: [second, first] }, written)).toContain(
      'the lines are not in the order the capture writes them',
    );
    expect(captureDifference({ ...stream.answer, events: [first, ...events.slice(2)] }, written)).toEqual([]);
  });

  it('is shown to fail: an answer whose text is changed by a space, and a frame the capture lacks, are each refused', async () => {
    const whole = present(
      named.find((each) => each.answer.events === undefined),
      'a captured answer',
    );
    const captured = await present(CAPTURES[whole.name], whole.name)();
    expect(captureDifference({ ...whole.answer, text: `${bodyOf(whole.answer)} ` }, captured)).not.toEqual([]);
    const stream = present(
      named.find((each) => each.answer.events !== undefined),
      'a captured stream',
    );
    const others = await present(CAPTURES[stream.name], stream.name)();
    const invented = {
      type: 'end',
      data: { type: 'end', failure: { code: 'made_up', message: 'm', retryable: false } },
    };
    expect(captureDifference({ ...stream.answer, events: [invented] }, others)).not.toEqual([]);
  });

  it('writes an event as the daemon writes every stream event', () => {
    expect(writtenEvents([{ type: 'end', data: { type: 'end' } }])).toBe('event: end\ndata: {"type":"end"}\n\n');
    expect(decoder.decode(encoder.encode(bodyOf({ raw: ': heartbeat\n\n' })))).toBe(': heartbeat\n\n');
  });
});
