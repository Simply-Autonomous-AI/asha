// The module side of the framing (docs/plans/archive/extension-modules.md R34): src/module-runtime/runtime.ts `handleLine`,
// the code inside every ToolModule's and ModelProvider's container, and `runModule`, the process around it (R5, R37),
// against a real module folder and streams.

import { mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';

import { describe, expect, it, vi } from 'vitest';

import { handleLine, runModule, type ModuleEntry, type ServeModuleProps } from '../../src/module-runtime/runtime.js';

function serve(kind: ServeModuleProps['kind'], entry: ModuleEntry, secrets: Record<string, string> = {}) {
  const written: string[] = [];
  const logs: Record<string, unknown>[] = [];
  const props: ServeModuleProps = {
    kind,
    entry,
    secrets,
    write: (l) => written.push(l),
    log: (r) => logs.push({ ...r }),
  };
  return {
    written,
    logs,
    line: (text: string) => handleLine(props, text),
    parsed: () => written.map((l) => JSON.parse(l) as unknown),
  };
}

describe('handleLine (R34)', () => {
  it("calls a ToolModule's call(tool, args, context) with its secrets and the idempotency key, and answers one line with the id", async () => {
    const seen: unknown[] = [];
    const s = serve(
      'ToolModule',
      {
        call: (tool, args, context) => (
          seen.push([tool, args, context.secrets, context.idempotencyKey]),
          Promise.resolve({ ok: true, result: { n: 1 }, usage: { units: 2 } })
        ),
      },
      { KEY: 'v' },
    );
    await s.line(JSON.stringify({ id: 'a', tool: 'lookup', arguments: { word: 'x' }, idempotencyKey: 'k1' }));
    expect(seen).toEqual([['lookup', { word: 'x' }, { KEY: 'v' }, 'k1']]);
    expect(s.written).toEqual(['{"id":"a","ok":true,"result":{"n":1},"usage":{"units":2}}\n']);
    expect(s.logs).toEqual([]);
  });

  it('passes {} for absent arguments and no idempotency key when none was sent', async () => {
    const seen: unknown[] = [];
    const s = serve('ToolModule', {
      call: (_t, args, context) => (
        seen.push([args, 'idempotencyKey' in context]),
        Promise.resolve({ ok: false, reason: 'not_found', detail: 'no' })
      ),
    });
    await s.line(JSON.stringify({ id: 'b', tool: 't' }));
    expect(seen).toEqual([[{}, false]]);
    expect(s.parsed()).toEqual([{ id: 'b', ok: false, reason: 'not_found', detail: 'no' }]);
  });

  it("routes a provider's chat, embed and lifecycle, its deltas lines before the response", async () => {
    const s = serve('ModelProvider', {
      chat: (_a, c) => (
        c.onDelta({ part: 'text', text: 'h' }),
        c.onDelta({ part: 'text', text: 'i' }),
        Promise.resolve({ ok: true, result: { text: 'hi', toolCalls: [] } })
      ),
      embed: () => Promise.resolve({ ok: true, result: { vectors: [] } }),
      lifecycle: () => Promise.resolve({ ok: true, result: { status: 'ACTIVE' } }),
    });
    await s.line(JSON.stringify({ id: 'c', tool: 'chat', arguments: {} }));
    await s.line(JSON.stringify({ id: 'e', tool: 'embed', arguments: {} }));
    await s.line(JSON.stringify({ id: 'l', tool: 'lifecycle', arguments: {} }));
    expect(s.parsed()).toEqual([
      { id: 'c', delta: { part: 'text', text: 'h' } },
      { id: 'c', delta: { part: 'text', text: 'i' } },
      { id: 'c', ok: true, result: { text: 'hi', toolCalls: [] } },
      { id: 'e', ok: true, result: { vectors: [] } },
      { id: 'l', ok: true, result: { status: 'ACTIVE' } },
    ]);
  });

  it("answers a handler the module lacks with its kind's reason: unknown_tool for a tool, unavailable for a provider", async () => {
    const tool = serve('ToolModule', {});
    await tool.line(JSON.stringify({ id: 'x', tool: 'lookup' }));
    expect(tool.parsed()).toEqual([
      { id: 'x', ok: false, reason: 'unknown_tool', detail: 'this module has no handler for lookup' },
    ]);
    const provider = serve('ModelProvider', { chat: () => Promise.resolve({ ok: true, result: {} }) });
    await provider.line(JSON.stringify({ id: 'y', tool: 'embed' }));
    await provider.line(JSON.stringify({ id: 'z', tool: 'call' }));
    expect(provider.parsed()).toEqual([
      { id: 'y', ok: false, reason: 'unavailable', detail: 'this module has no handler for embed' },
      { id: 'z', ok: false, reason: 'unavailable', detail: 'this module has no handler for call' },
    ]);
  });

  it("answers a throwing handler with its kind's failure and logs the error, never sending its message back", async () => {
    const tool = serve('ToolModule', {
      call: () => Promise.reject(new Error('boom: secret-ish detail')),
    });
    await tool.line(JSON.stringify({ id: 'x', tool: 't' }));
    expect(tool.parsed()).toEqual([
      { id: 'x', ok: false, reason: 'module_unavailable', detail: 'the module failed; see the daemon log' },
    ]);
    expect(tool.logs).toEqual([{ event: 'module.handler_failed', tool: 't', detail: 'boom: secret-ish detail' }]);
    const provider = serve('ModelProvider', {
      chat: () => Promise.reject(new Error('nope')),
    });
    await provider.line(JSON.stringify({ id: 'y', tool: 'chat' }));
    expect(provider.parsed()).toEqual([
      { id: 'y', ok: false, reason: 'unavailable', detail: 'the module failed; see the daemon log' },
    ]);
  });

  it('answers a handler that returns neither shape as a failure, logged', async () => {
    const s = serve('ToolModule', { call: () => Promise.resolve('just text') });
    await s.line(JSON.stringify({ id: 'x', tool: 't' }));
    expect(s.parsed()).toEqual([
      { id: 'x', ok: false, reason: 'module_unavailable', detail: 'the module failed; see the daemon log' },
    ]);
    expect(s.logs).toEqual([
      {
        event: 'module.handler_failed',
        tool: 't',
        detail: 'the handler answered neither {ok: true, …} nor {ok: false, reason}',
      },
    ]);
  });

  it('logs a line that is not JSON, or has no string id and tool, and answers nothing', async () => {
    const s = serve('ToolModule', { call: () => Promise.resolve({ ok: true, result: 1 }) });
    await s.line('{not json');
    await s.line(JSON.stringify({ id: 1, tool: 't' }));
    await s.line(JSON.stringify({ id: 'a' }));
    expect(s.written).toEqual([]);
    expect(s.logs.map((l) => l['event'])).toEqual([
      'module.request_invalid',
      'module.request_invalid',
      'module.request_invalid',
    ]);
    expect(s.logs[1]).toEqual({ event: 'module.request_invalid', detail: 'a request has a string id and tool' });
  });
});

describe('runModule (R5, R7, R34, R37)', () => {
  /** A module folder with this manifest and entry file. */
  async function moduleFolder(manifest: unknown, entry = ''): Promise<string> {
    const dir = await mkdtemp(join(tmpdir(), 'asha-module-'));
    await writeFile(join(dir, 'module.json'), JSON.stringify(manifest));
    await writeFile(join(dir, 'index.mjs'), entry);
    return dir;
  }
  /** `dir`'s module run on streams: every line it wrote, how the process exited, and a line sent to it. */
  async function running(dir: string, env: Record<string, string> = {}, write?: () => void) {
    const stdin = new PassThrough();
    const stdout: unknown[] = [];
    const stderr: unknown[] = [];
    const exit = vi.fn<(code: number) => void>();
    await runModule(
      {
        env,
        stdin,
        stdout: { write: write ?? ((text: string) => stdout.push(JSON.parse(text))) },
        stderr: { write: (text: string) => stderr.push(JSON.parse(text)) },
        exit,
      },
      dir,
    );
    return { stdin, stdout, stderr, exit };
  }
  const SECRET_ECHO = `export const call = async (tool, args, context) => ({ ok: true, result: { tool, args, secrets: context.secrets } });`;
  const answered = (r: { stdout: unknown[] }, count: number) =>
    vi.waitFor(
      () => {
        expect(r.stdout).toHaveLength(count);
      },
      { timeout: 2_000, interval: 1 },
    );

  it("imports a ToolModule's entry, gives it only the secrets its manifest declares, and answers its calls", async () => {
    const dir = await moduleFolder({ kind: 'ToolModule', entry: 'index.mjs', secrets: ['KEY'] }, SECRET_ECHO);
    const r = await running(dir, { KEY: 'v', OTHER: 'never given' });
    r.stdin.write(`${JSON.stringify({ id: 'a', tool: 't', arguments: { x: 1 } })}\n`);
    await answered(r, 1);
    expect(r.stdout).toEqual([{ id: 'a', ok: true, result: { tool: 't', args: { x: 1 }, secrets: { KEY: 'v' } } }]);
    expect(r.stderr).toEqual([]);
    expect(r.exit.mock.calls).toEqual([]);
  });

  it("serves a ModelProvider's chat as a provider, never its call", async () => {
    const dir = await moduleFolder(
      { kind: 'ModelProvider', entry: 'index.mjs', secrets: [] },
      `export const chat = async () => ({ ok: true, result: { text: 'hi', toolCalls: [] }, usage: { promptTokens: 1, completionTokens: 2 } });`,
    );
    const r = await running(dir);
    r.stdin.write(`${JSON.stringify({ id: 'a', tool: 'chat', arguments: {} })}\n`);
    await answered(r, 1);
    expect(r.stdout).toEqual([
      {
        id: 'a',
        ok: true,
        result: { text: 'hi', toolCalls: [] },
        usage: { promptTokens: 1, completionTokens: 2 },
      },
    ]);
  });

  it('serves a line split across writes, and a CRLF line, as one request each', async () => {
    const dir = await moduleFolder({ kind: 'ToolModule', entry: 'index.mjs', secrets: [] }, SECRET_ECHO);
    const r = await running(dir);
    r.stdin.write('{"id":"a",');
    r.stdin.write('"tool":"t"}\r\n');
    await answered(r, 1);
    expect(r.stdout).toEqual([{ id: 'a', ok: true, result: { tool: 't', args: {}, secrets: {} } }]);
    expect(r.stderr).toEqual([]);
  });

  it('refuses a manifest of another kind, reading no secret and importing no entry', async () => {
    const dir = await moduleFolder(
      { kind: 'CommandPlugin', entry: 'index.mjs', secrets: ['MISSING'] },
      `throw new Error('imported');`,
    );
    await expect(running(dir)).rejects.toThrow(
      new Error('the module base runs a ToolModule or a ModelProvider, not CommandPlugin'),
    );
  });

  it("refuses a declared secret not in the container's environment, importing no entry", async () => {
    const dir = await moduleFolder(
      { kind: 'ToolModule', entry: 'index.mjs', secrets: ['KEY'] },
      `throw new Error('imported');`,
    );
    await expect(running(dir)).rejects.toThrow(new Error("the secret KEY is not in this container's environment"));
  });

  it('rejects with the read error for a folder with no manifest, and the parse error for a manifest not JSON', async () => {
    const empty = await mkdtemp(join(tmpdir(), 'asha-module-'));
    const missing = await running(empty).catch((e: unknown) => e);
    expect((missing as NodeJS.ErrnoException).code).toBe('ENOENT');
    await writeFile(join(empty, 'module.json'), '{nope');
    await expect(running(empty)).rejects.toThrow(SyntaxError);
  });

  it.each([
    ['an Error, with its message', new Error('EPIPE'), 'EPIPE'],
    ['anything else, as its text', 'stdout gone', 'stdout gone'],
  ])('stdout refusing the answer is logged and exits 1: %s', async (_, thrown, detail) => {
    const dir = await moduleFolder({ kind: 'ToolModule', entry: 'index.mjs', secrets: [] }, SECRET_ECHO);
    const r = await running(dir, {}, () => {
      throw thrown as Error;
    });
    r.stdin.write(`${JSON.stringify({ id: 'a', tool: 't' })}\n`);
    await vi.waitFor(
      () => {
        expect(r.exit.mock.calls).toEqual([[1]]);
      },
      { timeout: 2_000, interval: 1 },
    );
    expect(r.stderr).toEqual([
      { event: 'module.handler_failed', tool: 't', detail },
      { event: 'module.runtime_failed', detail },
    ]);
  });

  it('an answer JSON cannot hold is answered as a failure and logged, and the process stays up', async () => {
    const dir = await moduleFolder(
      { kind: 'ToolModule', entry: 'index.mjs', secrets: [] },
      `export const call = async () => ({ ok: true, result: 1n });`,
    );
    const r = await running(dir);
    r.stdin.write(`${JSON.stringify({ id: 'a', tool: 't' })}\n`);
    await answered(r, 1);
    expect(r.stdout).toEqual([
      { id: 'a', ok: false, reason: 'module_unavailable', detail: 'the module failed; see the daemon log' },
    ]);
    expect(r.stderr).toEqual([
      { event: 'module.handler_failed', tool: 't', detail: expect.stringContaining('BigInt') as string },
    ]);
    expect(r.exit.mock.calls).toEqual([]);
  });

  it("stdin's end ends the process with 0", async () => {
    const dir = await moduleFolder({ kind: 'ToolModule', entry: 'index.mjs', secrets: [] }, SECRET_ECHO);
    const r = await running(dir);
    r.stdin.end();
    await vi.waitFor(
      () => {
        expect(r.exit.mock.calls).toEqual([[0]]);
      },
      { timeout: 2_000, interval: 1 },
    );
    expect(r.stdout).toEqual([]);
  });
});
