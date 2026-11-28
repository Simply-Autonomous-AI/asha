// The agent's logging facade (src/agent-sdk/log.ts): one JSON line per record on stdout, with ts, level and
// event leading and winning, and an error's name, message and cause chain described.

import { describe, expect, it } from 'vitest';

import { JsonLinesAgentLog, type AgentLogFields } from '../../src/agent-sdk/log.js';

/** Collects the lines a log writes. */
function log(): { readonly log: JsonLinesAgentLog; readonly lines: string[]; readonly clock: { at: Date } } {
  const lines: string[] = [];
  const clock = { at: new Date('2026-10-20T10:00:00.000Z') };
  return { log: new JsonLinesAgentLog({ write: (l) => lines.push(l), clock: () => clock.at }), lines, clock };
}

describe('JsonLinesAgentLog', () => {
  it('writes one JSON line per record, ended by a newline: ts from the clock as it writes, level and event first, then its fields in their order', () => {
    const { log: l, lines, clock } = log();
    l.info('tool.called', { tool: 'hold', ms: 12 });
    clock.at = new Date('2026-10-20T10:00:01.250Z');
    l.info('tool.done', { ms: 3, tool: 'hold' });
    expect(lines).toEqual([
      '{"ts":"2026-10-20T10:00:00.000Z","level":"info","event":"tool.called","tool":"hold","ms":12}\n',
      '{"ts":"2026-10-20T10:00:01.250Z","level":"info","event":"tool.done","ms":3,"tool":"hold"}\n',
    ]);
  });

  it('warn and error name their level; a field that carries ts, level or event cannot hide the record from the query', () => {
    const { log: l, lines } = log();
    // Each arm collides with all three leading keys: the record's own ts, level and event lead the line and win, and
    // every other field is written, so the query's select(.event==…) still holds.
    l.warn('tool.failed', { tool: 'hold', ts: 'forged', level: 'info', event: 'tool.called' } satisfies AgentLogFields);
    l.error('tool.crashed', {
      tool: 'hold',
      ts: 'forged',
      level: 'info',
      event: 'tool.failed',
      error: new Error('the hold broke'),
    });
    expect(lines).toEqual([
      '{"ts":"2026-10-20T10:00:00.000Z","level":"warn","event":"tool.failed","tool":"hold"}\n',
      '{"ts":"2026-10-20T10:00:00.000Z","level":"error","event":"tool.crashed","tool":"hold","error":{"name":"Error","message":"the hold broke"}}\n',
    ]);
  });

  it('an error field is its name, message and cause chain; a non-Error is its string', () => {
    const { log: l, lines } = log();
    const cause = new Error('the root');
    const error = new Error('the wrapper', { cause });
    l.error('agent.failed', { error });
    expect(lines).toEqual([
      '{"ts":"2026-10-20T10:00:00.000Z","level":"error","event":"agent.failed","error":{"name":"Error","message":"the wrapper","cause":{"name":"Error","message":"the root"}}}\n',
    ]);

    const plain = log();
    plain.log.error('agent.failed', { error: 'plain text failure' });
    expect(plain.lines).toEqual([
      '{"ts":"2026-10-20T10:00:00.000Z","level":"error","event":"agent.failed","error":"plain text failure"}\n',
    ]);
  });

  it('a cause that is itself a string stays a string', () => {
    const { log: l, lines } = log();
    l.error('agent.failed', { error: new Error('wrapper', { cause: 'the reason' }) });
    expect(lines).toEqual([
      '{"ts":"2026-10-20T10:00:00.000Z","level":"error","event":"agent.failed","error":{"name":"Error","message":"wrapper","cause":"the reason"}}\n',
    ]);
  });

  // Node v22.13.1, read 2026-10-23: a connect to every address of a host fails with an AggregateError whose message is
  // '' and whose `errors` (no own enumerable property, so JSON.stringify writes nothing of them) say what failed.
  it("writes an AggregateError's inner errors after its cause, each with its own cause: an empty message says nothing alone", () => {
    const { log: l, lines } = log();
    const v6 = new Error('connect ECONNREFUSED ::1:9');
    const read = new TypeError('fetch failed', { cause: new Error('read ECONNRESET') });
    l.error('tool.crashed', { tool: 'fetch_page', error: new AggregateError([v6, read], '', { cause: 'both' }) });
    expect(lines).toEqual([
      '{"ts":"2026-10-20T10:00:00.000Z","level":"error","event":"tool.crashed","tool":"fetch_page","error":{"name":"AggregateError","message":"","cause":"both","errors":[{"name":"Error","message":"connect ECONNREFUSED ::1:9"},{"name":"TypeError","message":"fetch failed","cause":{"name":"Error","message":"read ECONNRESET"}}]}}\n',
    ]);
  });

  it('writes an error met again — a cause cycle, an AggregateError among its own errors, one error twice — whole once, and by name where it recurs', () => {
    const { log: l, lines } = log();
    const a = new Error('a');
    a.cause = new Error('b', { cause: a });
    const holdsItself = new AggregateError([], 'holds itself');
    (holdsItself.errors as unknown[]).push(holdsItself);
    const twice = new Error('twice');
    l.error('e1', { error: a });
    l.error('e2', { error: holdsItself });
    l.error('e3', { error: new AggregateError([twice, twice], 'the same failure twice') });
    expect(lines).toEqual([
      '{"ts":"2026-10-20T10:00:00.000Z","level":"error","event":"e1","error":{"name":"Error","message":"a","cause":{"name":"Error","message":"b","cause":"[written above: Error: a]"}}}\n',
      '{"ts":"2026-10-20T10:00:00.000Z","level":"error","event":"e2","error":{"name":"AggregateError","message":"holds itself","errors":["[written above: AggregateError: holds itself]"]}}\n',
      '{"ts":"2026-10-20T10:00:00.000Z","level":"error","event":"e3","error":{"name":"AggregateError","message":"the same failure twice","errors":[{"name":"Error","message":"twice"},"[written above: Error: twice]"]}}\n',
    ]);
  });

  // Every walk is bounded (PRINCIPLES §9): a cause read from a getter that makes a new error each time has no end, and
  // overflowed the stack, throwing from the log call and losing the record.
  it('writes a cause chain 16 errors deep, and names the 17th, so an endless chain ends', () => {
    const { log: l, lines } = log();
    function endless(n: number): Error {
      const error = new Error(`level ${String(n)}`);
      Object.defineProperty(error, 'cause', { get: () => endless(n + 1) });
      return error;
    }
    l.error('e', { error: endless(1) });
    expect(lines).toEqual([
      '{"ts":"2026-10-20T10:00:00.000Z","level":"error","event":"e","error":' +
        '{"name":"Error","message":"level 1","cause":' +
        '{"name":"Error","message":"level 2","cause":' +
        '{"name":"Error","message":"level 3","cause":' +
        '{"name":"Error","message":"level 4","cause":' +
        '{"name":"Error","message":"level 5","cause":' +
        '{"name":"Error","message":"level 6","cause":' +
        '{"name":"Error","message":"level 7","cause":' +
        '{"name":"Error","message":"level 8","cause":' +
        '{"name":"Error","message":"level 9","cause":' +
        '{"name":"Error","message":"level 10","cause":' +
        '{"name":"Error","message":"level 11","cause":' +
        '{"name":"Error","message":"level 12","cause":' +
        '{"name":"Error","message":"level 13","cause":' +
        '{"name":"Error","message":"level 14","cause":' +
        '{"name":"Error","message":"level 15","cause":' +
        '{"name":"Error","message":"level 16","cause":' +
        '"[deeper than 16 errors, not written: Error: level 17]"' +
        '}}}}}}}}}}}}}}}}}\n',
    ]);
  });

  // JSON.stringify writes only an Error's own enumerable properties — none, for most errors — so an Error anywhere but
  // error()'s own `error` was written `{}`.
  it("writes an Error whole in any field of any level: a warn's `error`, a field of another name, one in a list or an object", () => {
    const { log: l, lines } = log();
    const listed = new Error('in a list');
    l.warn('tool.failed', { tool: 'read_file', reason: 'io', error: new Error('EACCES: permission denied') });
    l.info('x.done', { failures: [listed, 'plain'], detail: { reason: new RangeError('in an object') } });
    l.error('x.failed', { error: 'boom', cleanup: new AggregateError([listed], 'one', { cause: new Error('root') }) });
    expect(lines).toEqual([
      '{"ts":"2026-10-20T10:00:00.000Z","level":"warn","event":"tool.failed","tool":"read_file","reason":"io","error":{"name":"Error","message":"EACCES: permission denied"}}\n',
      '{"ts":"2026-10-20T10:00:00.000Z","level":"info","event":"x.done","failures":[{"name":"Error","message":"in a list"},"plain"],"detail":{"reason":{"name":"RangeError","message":"in an object"}}}\n',
      '{"ts":"2026-10-20T10:00:00.000Z","level":"error","event":"x.failed","error":"boom","cleanup":{"name":"AggregateError","message":"one","cause":{"name":"Error","message":"root"},"errors":[{"name":"Error","message":"in a list"}]}}\n',
    ]);
  });

  // A value JSON cannot write — a circular object, a BigInt, a toJSON that throws — threw from JSON.stringify, out of
  // the log call, and the whole record was lost: now that field is written as its type, and the rest of the record whole.
  it('writes a field JSON cannot write as its type, and the rest of the record whole; a thrown object String cannot write, by its type', () => {
    const { log: l, lines } = log();
    const circular: { self?: unknown } = {};
    circular.self = circular;
    const refuses = {
      toJSON(): never {
        throw new Error('no JSON');
      },
    };
    l.warn('x.odd', { before: 1, circular, count: 10n, list: [1n], refuses, after: 'kept' });
    l.error('x.failed', { error: new Error('the failure'), count: 10n });
    l.error('x.thrown', { error: Object.create(null) as unknown, tool: 'hold' });
    expect(lines).toEqual([
      '{"ts":"2026-10-20T10:00:00.000Z","level":"warn","event":"x.odd","before":1,"circular":"[object Object]","count":"[object BigInt]","list":"[object Array]","refuses":"[object Object]","after":"kept"}\n',
      '{"ts":"2026-10-20T10:00:00.000Z","level":"error","event":"x.failed","error":{"name":"Error","message":"the failure"},"count":"[object BigInt]"}\n',
      '{"ts":"2026-10-20T10:00:00.000Z","level":"error","event":"x.thrown","error":"[object Object]","tool":"hold"}\n',
    ]);
  });
});
