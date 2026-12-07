// `JsonLinesLogger`: its folder, one JSON line per call, escapes, and every error in a record written whole — an Error
// in any field, an AggregateError's inner errors, a cycle or a shared error once and by name where it recurs, a chain
// bounded at 16 — a field JSON cannot write as its type, and the stderr line, with `unwritten`, of a record its file
// cannot take

import { mkdtemp, readFile, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';

import { beforeEach, describe, expect, it } from 'vitest';

import { JsonLinesLogger } from '../../src/daemon/log.js';
import { present } from '../../src/shared/assert-present.js';

/** An error's stack as a written line holds it, a JSON string: the one part of a line no test can spell out. */
function stackJson(error: Error): string {
  return JSON.stringify(present(error.stack, `the stack of ${error.message}`));
}

const T0 = new Date('2026-09-26T12:00:00.000Z');
const T1 = new Date('2026-09-26T12:00:01.500Z');

describe('JsonLinesLogger', () => {
  let file: string;
  let echoed: string[];
  let times: Date[];
  let logger: JsonLinesLogger;

  beforeEach(async () => {
    file = join(await mkdtemp(join(tmpdir(), 'asha-log-')), 'daemon.jsonl');
    echoed = [];
    times = [T0, T1, T1, T1];
    logger = new JsonLinesLogger({
      file,
      echo: (line) => echoed.push(line),
      clock: () => present(times.shift(), 'times'),
    });
  });

  async function fileLines(): Promise<string[]> {
    return (await readFile(file, 'utf8')).split('\n');
  }

  it("makes its own folder on the first write into a home that has none (logs/ inside an existing home): `asha --install-module` into a new home crashed ENOENT (extension-modules' launch suite, 2026-10-02)", async () => {
    const home = await mkdtemp(join(tmpdir(), 'asha-log-home-'));
    const inLogs = join(home, 'logs', 'daemon.jsonl');
    const fresh = new JsonLinesLogger({ file: inLogs, echo: (line) => echoed.push(line), clock: () => T0 });
    fresh.info('module.installed', { module: 'x' });
    fresh.info('daemon.started', {});
    // The first record, written once its folder was made, is in the file and echoed once, as the second is.
    expect(await readFile(inLogs, 'utf8')).toBe(
      '{"ts":"2026-09-26T12:00:00.000Z","level":"info","event":"module.installed","module":"x"}\n' +
        '{"ts":"2026-09-26T12:00:00.000Z","level":"info","event":"daemon.started"}\n',
    );
    expect(echoed).toEqual([
      '{"ts":"2026-09-26T12:00:00.000Z","level":"info","event":"module.installed","module":"x"}',
      '{"ts":"2026-09-26T12:00:00.000Z","level":"info","event":"daemon.started"}',
    ]);
  });

  it('never makes the home itself: with no home, making its logs/ fails ENOENT, thrown to the caller, and the record is echoed with `unwritten`, why (a home is made 0700 by ensureHome, never by a log line)', async () => {
    const none = await mkdtemp(join(tmpdir(), 'asha-log-none-'));
    const missing = join(none, 'no-home', 'logs', 'daemon.jsonl');
    const homeless = new JsonLinesLogger({ file: missing, echo: (line) => echoed.push(line), clock: () => T0 });
    let thrown: unknown;
    try {
      homeless.info('daemon.started', { port: 5000 });
    } catch (error) {
      thrown = error;
    }

    const logs = dirname(missing);
    expect(thrown).toEqual(
      Object.assign(new Error(`ENOENT: no such file or directory, mkdir '${logs}'`), {
        errno: -2,
        code: 'ENOENT',
        syscall: 'mkdir',
        path: logs,
      }),
    );
    const home = join(none, 'no-home');
    await expect(stat(home)).rejects.toThrow(
      Object.assign(new Error(`ENOENT: no such file or directory, stat '${home}'`), {
        errno: -2,
        code: 'ENOENT',
        syscall: 'stat',
        path: home,
      }),
    );
    expect(echoed).toEqual([
      `{"ts":"2026-09-26T12:00:00.000Z","level":"info","event":"daemon.started","port":5000,"unwritten":{"name":"Error","message":"ENOENT: no such file or directory, mkdir '${logs}'","stack":${stackJson(thrown as Error)}}}`,
    ]);
  });

  it('appends one JSON line per call, with ts from the clock, level, event and fields, and echoes each', async () => {
    logger.info('daemon.started', { port: 5000, home: '/h' });
    logger.warn('lock.stale_cleared', { holder: 7 });

    // Key order is part of the record: ts, level, event first.
    const written = [
      '{"ts":"2026-09-26T12:00:00.000Z","level":"info","event":"daemon.started","port":5000,"home":"/h"}',
      '{"ts":"2026-09-26T12:00:01.500Z","level":"warn","event":"lock.stale_cleared","holder":7}',
    ];
    expect(await fileLines()).toEqual([...written, '']);
    expect(echoed).toEqual(written);
  });

  // A field may hold what a module wrote (its stderr, its own failure's detail), and the line is echoed to the
  // terminal: JSON escapes U+0000–U+001F itself, and every other invisible character — a C1 control (U+009B is CSI to a
  // terminal reading C1 controls), a direction override, a tag character — is written as its JSON escape too, so the
  // line parses to the very record logged (the modules-install fix's leftovers: a security fix).
  it('writes and echoes every invisible or control character of a field as its JSON escape, the line parsing to the same record', async () => {
    const line = 'x\u001b[2J\u009b31m\u202eevil\u{e0041}\u00a0\u007f';
    logger.info('module.stderr', { module: 'm', line });
    const written = present((await fileLines())[0], 'the line written');
    expect(written).toBe(
      '{"ts":"2026-09-26T12:00:00.000Z","level":"info","event":"module.stderr","module":"m","line":"x\\u001b[2J\\u009b31m\\u202eevil\\udb40\\udc41\\u00a0\\u007f"}',
    );
    expect(echoed).toEqual([written]);
    expect(JSON.parse(written)).toEqual({
      ts: '2026-09-26T12:00:00.000Z',
      level: 'info',
      event: 'module.stderr',
      module: 'm',
      line,
    });
  });

  it('echoes exactly the line it wrote, once per call', async () => {
    logger.info('a');
    logger.warn('b', { x: 1 });
    logger.error('c', { error: 'boom' });

    const lines = await fileLines();
    expect(echoed).toEqual(lines.slice(0, 3));
    expect(echoed).toHaveLength(3);
    expect(JSON.parse(present(echoed[0], 'echoed[0]'))).toEqual({
      ts: '2026-09-26T12:00:00.000Z',
      level: 'info',
      event: 'a',
    });
  });

  it('serializes an Error with name, message, stack and its whole cause chain', () => {
    const inner = new TypeError('socket hang up', { cause: 'ECONNRESET' });
    const outer = new Error('download failed', { cause: inner });
    outer.name = 'ModelFetchFailed';

    logger.error('model.fetch_failed', { model: 'm', error: outer });

    expect(echoed).toEqual([
      `{"ts":"2026-09-26T12:00:00.000Z","level":"error","event":"model.fetch_failed","model":"m","error":{"name":"ModelFetchFailed","message":"download failed","stack":${stackJson(outer)},"cause":{"name":"TypeError","message":"socket hang up","stack":${stackJson(inner)},"cause":"ECONNRESET"}}}`,
    ]);
    expect(typeof outer.stack).toBe('string');
    expect(typeof inner.stack).toBe('string');
  });

  // An AggregateError's inner errors are its failures: the model store's download (a write and a read that both failed)
  // and the decider's orphan sweep throw one, and so does Node's own connect to a host with several addresses. Its
  // `errors`, like `cause`, is no own enumerable property, so JSON.stringify writes it as nothing.
  it("writes an AggregateError's inner errors after its cause, each whole: an inner error's own cause too", () => {
    const socket = new Error('read ECONNRESET');
    const read = new TypeError('fetch failed', { cause: socket });
    const write = new Error("ENOSPC: no space left on device, write '/h/models/.staging-1/m.gguf'");
    const both = new AggregateError([write, read], "the staged file's write and the download both failed", {
      cause: 'the second of two',
    });
    const outer = new Error('download failed', { cause: both });
    outer.name = 'ModelFetchFailed';
    for (const error of [socket, read, write, both, outer]) delete (error as { stack?: string }).stack;

    logger.error('model.fetch_failed', { model: 'm', error: outer });

    expect(echoed).toEqual([
      '{"ts":"2026-09-26T12:00:00.000Z","level":"error","event":"model.fetch_failed","model":"m","error":{"name":"ModelFetchFailed","message":"download failed","cause":{"name":"AggregateError","message":"the staged file\'s write and the download both failed","cause":"the second of two","errors":[{"name":"Error","message":"ENOSPC: no space left on device, write \'/h/models/.staging-1/m.gguf\'"},{"name":"TypeError","message":"fetch failed","cause":{"name":"Error","message":"read ECONNRESET"}}]}}}',
    ]);
  });

  it("keeps each inner error's stack, as it keeps the outer one's", () => {
    const first = new Error('a.json: the dead lock could not be removed');
    const second = new RangeError('b.json: pid out of range');
    const sweep = new AggregateError([first, second], 'the orphan sweep failed on 2 in-use files');

    logger.error('decider.sweep_failed', { error: sweep });

    expect(echoed).toEqual([
      `{"ts":"2026-09-26T12:00:00.000Z","level":"error","event":"decider.sweep_failed","error":{"name":"AggregateError","message":"the orphan sweep failed on 2 in-use files","stack":${stackJson(sweep)},"errors":[{"name":"Error","message":"a.json: the dead lock could not be removed","stack":${stackJson(first)}},{"name":"RangeError","message":"b.json: pid out of range","stack":${stackJson(second)}}]}}`,
    ]);
    expect([typeof sweep.stack, typeof first.stack, typeof second.stack]).toEqual(['string', 'string', 'string']);
  });

  // Node v22.13.1, read 2026-10-23: `net.connect(9, 'localhost')` fails with an AggregateError whose message is '' and
  // whose errors are `connect ECONNREFUSED ::1:9` and `connect ECONNREFUSED 127.0.0.1:9` (one per address tried).
  it('writes an AggregateError with an empty message, as Node throws for a connect to every address of a host: its errors say what failed', () => {
    const v6 = new Error('connect ECONNREFUSED ::1:9');
    const v4 = new Error('connect ECONNREFUSED 127.0.0.1:9');
    const refused = new AggregateError([v6, v4], '');
    for (const error of [v6, v4, refused]) delete (error as { stack?: string }).stack;

    logger.error('model.server_unreachable', { port: 9, error: refused });

    expect(echoed).toEqual([
      '{"ts":"2026-09-26T12:00:00.000Z","level":"error","event":"model.server_unreachable","port":9,"error":{"name":"AggregateError","message":"","errors":[{"name":"Error","message":"connect ECONNREFUSED ::1:9"},{"name":"Error","message":"connect ECONNREFUSED 127.0.0.1:9"}]}}',
    ]);
  });

  it('writes an error met again — a cause cycle, an AggregateError among its own errors, one error twice — whole once, and by name where it recurs', () => {
    const a = new Error('a');
    const b = new Error('b', { cause: a });
    a.cause = b;
    const holdsItself = new AggregateError([a], 'holds itself');
    (holdsItself.errors as unknown[]).push(holdsItself);
    const twice = new Error('twice');
    const pair = new AggregateError([twice, twice], 'the same failure twice');
    for (const error of [a, b, holdsItself, twice, pair]) delete (error as { stack?: string }).stack;

    logger.error('e1', { error: a });
    logger.error('e2', { error: holdsItself });
    logger.error('e3', { error: pair });

    expect(echoed).toEqual([
      '{"ts":"2026-09-26T12:00:00.000Z","level":"error","event":"e1","error":{"name":"Error","message":"a","cause":{"name":"Error","message":"b","cause":"[written above: Error: a]"}}}',
      '{"ts":"2026-09-26T12:00:01.500Z","level":"error","event":"e2","error":{"name":"AggregateError","message":"holds itself","errors":[{"name":"Error","message":"a","cause":{"name":"Error","message":"b","cause":"[written above: Error: a]"}},"[written above: AggregateError: holds itself]"]}}',
      '{"ts":"2026-09-26T12:00:01.500Z","level":"error","event":"e3","error":{"name":"AggregateError","message":"the same failure twice","errors":[{"name":"Error","message":"twice"},"[written above: Error: twice]"]}}',
    ]);
  });

  // Every walk is bounded (PRINCIPLES §9): a cause read from a getter that makes a new error each time is a chain with
  // no end, which overflowed the stack and threw from the log call, losing the record.
  it('writes a cause chain 16 errors deep, and names the 17th, so an endless chain ends', () => {
    function endless(n: number): Error {
      const error = new Error(`level ${String(n)}`);
      delete (error as { stack?: string }).stack;
      Object.defineProperty(error, 'cause', { get: () => endless(n + 1) });
      return error;
    }

    logger.error('e', { error: endless(1) });

    expect(echoed).toEqual([
      '{"ts":"2026-09-26T12:00:00.000Z","level":"error","event":"e","error":' +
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
        '}}}}}}}}}}}}}}}}}',
    ]);
  });

  it("bounds an AggregateError's inner errors by the same depth: the 17th error down is named, not written", () => {
    let nested = new AggregateError([new Error('the bottom')], 'level 17');
    for (let n = 16; n >= 1; n--) nested = new AggregateError([nested], `level ${String(n)}`);
    const walk: Error[] = [];
    for (let at: unknown = nested; at instanceof AggregateError; at = (at.errors as unknown[])[0]) walk.push(at);
    for (const error of walk) delete (error as { stack?: string }).stack;
    expect(walk).toHaveLength(17);

    logger.error('e', { error: nested });

    expect(echoed).toEqual([
      '{"ts":"2026-09-26T12:00:00.000Z","level":"error","event":"e","error":' +
        '{"name":"AggregateError","message":"level 1","errors":[' +
        '{"name":"AggregateError","message":"level 2","errors":[' +
        '{"name":"AggregateError","message":"level 3","errors":[' +
        '{"name":"AggregateError","message":"level 4","errors":[' +
        '{"name":"AggregateError","message":"level 5","errors":[' +
        '{"name":"AggregateError","message":"level 6","errors":[' +
        '{"name":"AggregateError","message":"level 7","errors":[' +
        '{"name":"AggregateError","message":"level 8","errors":[' +
        '{"name":"AggregateError","message":"level 9","errors":[' +
        '{"name":"AggregateError","message":"level 10","errors":[' +
        '{"name":"AggregateError","message":"level 11","errors":[' +
        '{"name":"AggregateError","message":"level 12","errors":[' +
        '{"name":"AggregateError","message":"level 13","errors":[' +
        '{"name":"AggregateError","message":"level 14","errors":[' +
        '{"name":"AggregateError","message":"level 15","errors":[' +
        '{"name":"AggregateError","message":"level 16","errors":[' +
        '"[deeper than 16 errors, not written: AggregateError: level 17]"' +
        ']}]}]}]}]}]}]}]}]}]}]}]}]}]}]}]}}',
    ]);
  });

  // JSON.stringify writes only an Error's own enumerable properties — none, for most errors — so an Error in a field
  // not named `error`, or in any field of info or warn, was written `{}` (the logging facade's review, 2026-10-23).
  it("writes an Error whole in any field of any level: a warn's `error`, a field of another name, one in a list or an object", async () => {
    const unreadable = new Error("EACCES: permission denied, open '/h/logs/agents/a.log'");
    const listed = new Error('in a list');
    const deep = new Error('in an object');
    const cleanup = new Error('rm staging: EBUSY');
    const reason = new RangeError('bound exceeded', { cause: new AggregateError([listed], 'one') });
    for (const error of [unreadable, listed, deep, cleanup, reason, reason.cause as Error])
      delete (error as { stack?: string }).stack;

    logger.warn('agent.log_read_failed', { logFile: '/h/logs/agents/a.log', error: unreadable });
    logger.info('x.done', { failures: [listed, 'plain'], detail: { reason: deep } });
    logger.error('x.failed', { error: 'boom', cleanup, reason });

    const written = [
      '{"ts":"2026-09-26T12:00:00.000Z","level":"warn","event":"agent.log_read_failed","logFile":"/h/logs/agents/a.log","error":{"name":"Error","message":"EACCES: permission denied, open \'/h/logs/agents/a.log\'"}}',
      '{"ts":"2026-09-26T12:00:01.500Z","level":"info","event":"x.done","failures":[{"name":"Error","message":"in a list"},"plain"],"detail":{"reason":{"name":"Error","message":"in an object"}}}',
      '{"ts":"2026-09-26T12:00:01.500Z","level":"error","event":"x.failed","error":"boom","cleanup":{"name":"Error","message":"rm staging: EBUSY"},"reason":{"name":"RangeError","message":"bound exceeded","cause":{"name":"AggregateError","message":"one","errors":[{"name":"Error","message":"in a list"}]}}}',
    ];
    expect(echoed).toEqual(written);
    expect(await fileLines()).toEqual([...written, '']);
  });

  it('omits stack and cause keys an Error does not have', () => {
    const error = new Error('bare');
    delete (error as { stack?: string }).stack;

    logger.error('e', { error });

    expect(echoed).toEqual([
      '{"ts":"2026-09-26T12:00:00.000Z","level":"error","event":"e","error":{"name":"Error","message":"bare"}}',
    ]);
  });

  it('never lets a field overwrite ts, level or event', () => {
    logger.error('real.failure', { level: 'info', event: 'fake', ts: 'then', error: 'x' });
    expect(echoed).toEqual(['{"ts":"2026-09-26T12:00:00.000Z","level":"error","event":"real.failure","error":"x"}']);
  });

  it('serializes a thrown plain object as JSON, and a circular one by its type', () => {
    const circular: { self?: unknown } = {};
    circular.self = circular;
    logger.error('e1', { error: { code: 'EPIPE', errno: -32 } });
    logger.error('e2', { error: circular });
    expect(echoed).toEqual([
      '{"ts":"2026-09-26T12:00:00.000Z","level":"error","event":"e1","error":"{\\"code\\":\\"EPIPE\\",\\"errno\\":-32}"}',
      '{"ts":"2026-09-26T12:00:01.500Z","level":"error","event":"e2","error":"[object Object]"}',
    ]);
  });

  it('writes an Error inside a thrown plain object, or inside a plain-object cause, whole, in the same walk: met again, by name', () => {
    const inner = new Error('inner');
    const a = new Error('a');
    a.cause = { inner: a };
    const held = new Error('held by the circular object');
    const circular: { self?: unknown; held: Error } = { held };
    circular.self = circular;
    const meets = new AggregateError([circular, held], 'the circular one, then what it held');
    const once = new Error('once');
    const again = new AggregateError([{ failed: once }, once], 'held by an object, then itself');
    for (const error of [inner, a, held, meets, once, again]) delete (error as { stack?: string }).stack;

    logger.error('e1', { error: { code: 'EPIPE', cause: inner } });
    logger.error('e2', { error: a });
    logger.error('e3', { error: meets });
    logger.error('e4', { error: again });

    expect(echoed).toEqual([
      '{"ts":"2026-09-26T12:00:00.000Z","level":"error","event":"e1","error":"{\\"code\\":\\"EPIPE\\",\\"cause\\":{\\"name\\":\\"Error\\",\\"message\\":\\"inner\\"}}"}',
      '{"ts":"2026-09-26T12:00:01.500Z","level":"error","event":"e2","error":{"name":"Error","message":"a","cause":"{\\"inner\\":\\"[written above: Error: a]\\"}"}}',
      // The circular object is written by its type; the error it held was not written, so it is written whole after.
      '{"ts":"2026-09-26T12:00:01.500Z","level":"error","event":"e3","error":{"name":"AggregateError","message":"the circular one, then what it held","errors":["[object Object]",{"name":"Error","message":"held by the circular object"}]}}',
      '{"ts":"2026-09-26T12:00:01.500Z","level":"error","event":"e4","error":{"name":"AggregateError","message":"held by an object, then itself","errors":["{\\"failed\\":{\\"name\\":\\"Error\\",\\"message\\":\\"once\\"}}","[written above: Error: once]"]}}',
    ]);
  });

  // A value JSON cannot write — a circular object, a BigInt, a toJSON that throws — threw from JSON.stringify, out of
  // the log call, and the whole record was lost: now that field is written as its type, as an unwritable `error` is, and
  // the rest of the record whole, in the file and on stderr alike.
  // Each field is written on its own (so one JSON cannot write loses only itself), and the line is what JSON.stringify
  // makes of the record: a field it leaves out of an object is left out, a key is escaped. A field named `__proto__`
  // (a module's record is parsed JSON, and relogged field by field: modules/host.ts) is written as any other: copied
  // into the record with Object.assign, it set the record's prototype instead and was lost.
  it('leaves out a field JSON leaves out of an object, escapes a key, and writes a field named __proto__ as any other', () => {
    const parsed = JSON.parse('{"__proto__":{"host":"example.com"},"port":443}') as Record<string, unknown>;
    logger.info('x.fields', { gone: undefined, fn: () => 1, sym: Symbol('s'), 'say "hi"': 1, ...parsed });
    expect(echoed).toEqual([
      '{"ts":"2026-09-26T12:00:00.000Z","level":"info","event":"x.fields","say \\"hi\\"":1,"__proto__":{"host":"example.com"},"port":443}',
    ]);
  });

  it('writes a field JSON cannot write as its type, and the rest of the record whole, at every level and on stderr', async () => {
    const circular: { self?: unknown } = {};
    circular.self = circular;
    const refuses = {
      toJSON(): never {
        throw new Error('no JSON');
      },
    };
    const failure = new Error('the failure');
    delete (failure as { stack?: string }).stack;

    logger.info('x.counted', { count: 10n, circular, port: 5000 });
    logger.warn('x.odd', { before: 1, circular, count: 10n, list: [1n], refuses, after: 'kept' });
    logger.error('x.failed', { error: failure, count: 10n });

    const written = [
      '{"ts":"2026-09-26T12:00:00.000Z","level":"info","event":"x.counted","count":"[object BigInt]","circular":"[object Object]","port":5000}',
      '{"ts":"2026-09-26T12:00:01.500Z","level":"warn","event":"x.odd","before":1,"circular":"[object Object]","count":"[object BigInt]","list":"[object Array]","refuses":"[object Object]","after":"kept"}',
      '{"ts":"2026-09-26T12:00:01.500Z","level":"error","event":"x.failed","error":{"name":"Error","message":"the failure"},"count":"[object BigInt]"}',
    ];
    expect(await fileLines()).toEqual([...written, '']);
    expect(echoed).toEqual(written);
  });

  it('turns a non-Error error into its string form', () => {
    logger.error('e1', { error: 42 });
    logger.error('e2', { error: 'plain text' });
    logger.error('e3', { error: null });
    const e4 = new Error('x', { cause: 7 });
    logger.error('e4', { error: e4 });

    expect(echoed).toEqual([
      '{"ts":"2026-09-26T12:00:00.000Z","level":"error","event":"e1","error":"42"}',
      '{"ts":"2026-09-26T12:00:01.500Z","level":"error","event":"e2","error":"plain text"}',
      '{"ts":"2026-09-26T12:00:01.500Z","level":"error","event":"e3","error":"null"}',
      `{"ts":"2026-09-26T12:00:01.500Z","level":"error","event":"e4","error":{"name":"Error","message":"x","stack":${stackJson(e4)},"cause":"7"}}`,
    ]);
  });

  // A record its file cannot take is often the very failure being reported (R2-DESIGN-018: it was echoed nowhere, and
  // lost from both): stderr, where a daemon the CLI started writes logs/server.log, still has it, and why.
  it('a write that fails other than ENOENT (here EISDIR: its file is a folder) throws to its caller, and echoes the record all the same, with `unwritten`, why its file could not take it', async () => {
    const folder = await mkdtemp(join(tmpdir(), 'asha-log-folder-'));
    const blocked = new JsonLinesLogger({ file: folder, echo: (line) => echoed.push(line), clock: () => T0 });
    const defect = new Error('the supervisor lost lead-1');
    const cleanup = new Error('the reply was already sent');
    for (const error of [defect, cleanup]) delete (error as { stack?: string }).stack;
    const circular: { self?: unknown } = {};
    circular.self = circular;

    let thrown: unknown;
    try {
      blocked.error('http.handler_failed', {
        method: 'POST',
        url: '/v1/channel/stop',
        level: 'info',
        error: defect,
        cleanup,
        circular,
      });
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toEqual(
      Object.assign(new Error(`EISDIR: illegal operation on a directory, open '${folder}'`), {
        errno: -21,
        code: 'EISDIR',
        syscall: 'open',
        path: folder,
      }),
    );
    // The failure's own stack, as the daemon's records write every error's.
    expect(echoed).toEqual([
      `{"ts":"2026-09-26T12:00:00.000Z","level":"error","event":"http.handler_failed","method":"POST","url":"/v1/channel/stop","error":{"name":"Error","message":"the supervisor lost lead-1"},"cleanup":{"name":"Error","message":"the reply was already sent"},"circular":"[object Object]","unwritten":{"name":"Error","message":"EISDIR: illegal operation on a directory, open '${folder}'","stack":${stackJson(thrown as Error)}}}`,
    ]);
  });
});
