// Cloud Connect 6's opencode probe (the web plan cloud-connect-inference.md, R55; A28): the chat bodies opencode sends,
// at the version the coding team's images pin, recorded against a local recorder with no model, each read by the
// route's own subset, so a connector's coding tool is never refused for a parameter it sends. The bodies were scrubbed
// after recording (2026-11-30): the recording machine's own skills, which opencode lists in its system prompt, were cut
// to opencode's one built-in skill, the working folder named `/workspace/probe`, and a home-folder example in the bash
// tool's text named `/path/to/`; the keys, types, messages and tools the parser reads are as recorded.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { parseOpenAiChat } from '../../src/daemon/model-gateway/openai.js';
import { byCodeUnit } from '../../src/shared/order.js';

const ROOT = join(import.meta.dirname, '..', '..');
const BOUNDS = { model: 'probe-model', maxTokens: 8_192, thinking: false };

interface Recorded {
  readonly opencode: string;
  readonly recorded: string;
  readonly tarballSha256: string;
  readonly requests: readonly { readonly path: string; readonly body: Readonly<Record<string, unknown>> }[];
}

const fixture = JSON.parse(
  readFileSync(join(ROOT, 'tests', 'fixtures', 'cloud', 'opencode-requests.json'), 'utf8'),
) as Recorded;

/** The opencode version the coding team's member image vendors. */
function pinnedOpencode(): string {
  const image = JSON.parse(readFileSync(join(ROOT, 'images', 'coding-team-member', 'image.json'), 'utf8')) as {
    readonly vendor: readonly { readonly name: string; readonly version: string }[];
  };
  const found = image.vendor.find((each) => each.name === 'opencode-linux-arm64-musl');
  if (found === undefined) throw new Error('the member image vendors no opencode');
  return found.version;
}

describe("opencode's recorded requests (R55, A28)", () => {
  it('were recorded at the version the coding team pins, and name their date and tarball', () => {
    expect(fixture.opencode).toBe(pinnedOpencode());
    expect(fixture.recorded).toBe('2026-11-30T23:13:08Z');
    expect(fixture.tarballSha256).toBe('79e4e8fc2b461d9ed2141a41b128b82120b590ff50276878a6ae3ab26c2fa12b');
  });

  it('are six chat bodies, three a run: the title, the turn with tools, and the turn with the tool result', () => {
    expect(fixture.requests.map((each) => each.path)).toEqual(Array(6).fill('/v1/chat/completions'));
    expect(fixture.requests.map((each) => Array.isArray(each.body['tools']))).toEqual([
      false,
      true,
      true,
      false,
      true,
      true,
    ]);
    const keys = new Set(fixture.requests.flatMap((each) => Object.keys(each.body)));
    expect([...keys].sort(byCodeUnit)).toEqual([
      'max_tokens',
      'messages',
      'model',
      'stream',
      'stream_options',
      'tool_choice',
      'tools',
    ]);
  });

  it.each(fixture.requests.map((each, n) => [n, each.body] as const))(
    'body %i passes the route subset, streamed',
    (_n, body) => {
      expect(parseOpenAiChat(body, BOUNDS)).toMatchObject({ stream: true });
    },
  );
});
