// The portal's views as its user page shows them (docs/plans/archive/portal.md A8; docs/plans/archive/portal-scene-chat.md A12): each
// at 1280×800 and 390×844, written to evals/probes/<ASHA_SCREENSHOTS>/screenshots/<view>-<width>.png (docs/ holds no
// images but its diagrams), which the portal's user page links. Run by `ASHA_SCREENSHOTS=<probe folder> npm run
// portal:screenshots` — the folder is named, never defaulted, so a new set never overwrites an old record; looked at,
// then committed. The views open in their chats (portal-scene-chat R8, R10); the watch view is caught during a
// scripted consult, its helper's answer held, so the scene shows work bubbles and a card.

import { createHash } from 'node:crypto';
import { rm } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { deflateSync } from 'node:zlib';

import type { Browser, Page } from 'playwright-core';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { LICENCE_AGREEMENT_FILE } from '../../src/shared/paths.js';
import { Routes, type ChannelMessage, type StateListResponse, type WatchEvent } from '../../src/shared/protocol.js';
import { sseEvent } from '../../src/shared/sse.js';
import { launchBrowser } from '../helpers/browser.js';
import { portalHarness } from '../helpers/portal-harness.js';
import { choose, send } from '../helpers/portal-page.js';

const FOLDER = process.env['ASHA_SCREENSHOTS'];
if (FOLDER === undefined || !/^[a-z0-9][a-z0-9.-]*$/.test(FOLDER))
  throw new Error('set ASHA_SCREENSHOTS to the probe folder the screenshots go in, e.g. portal-scene-chat-2026-10-07');
const OUT = resolve(import.meta.dirname, '..', '..', 'evals', 'probes', FOLDER, 'screenshots');
const VIEWPORTS = [
  { width: 1280, height: 800 },
  { width: 390, height: 844 },
] as const;

const LISTED: StateListResponse = {
  assets: [
    {
      kind: 'agent',
      identity: 'lab/-/hewo',
      asset: 'memory',
      bytes: 2_048,
      savedAt: '2026-10-02T10:00:00.000Z',
      full: false,
      tainted: false,
    },
    {
      kind: 'channel',
      identity: 'lab',
      asset: 'board',
      bytes: 512,
      savedAt: '2026-10-02T10:01:00.000Z',
      full: false,
      tainted: false,
    },
  ],
  pending: [],
  totalBytes: 2_560,
};

let browser: Browser;
beforeAll(async () => {
  browser = await launchBrowser('chromium');
});
afterAll(async () => {
  await browser.close();
});

const shot = (page: Page, view: string, width: number) =>
  page.screenshot({ path: `${OUT}/${view}-${String(width)}.png`, fullPage: true });

describe('the portal, view by view', () => {
  for (const viewport of VIEWPORTS) {
    it(`at ${String(viewport.width)}×${String(viewport.height)}`, async () => {
      const h = await portalHarness();
      await h.crew();
      const p = await h.open(browser, 'alice', {
        viewport,
        commandLine: false,
        before: async (page) => {
          await page.route(`**${Routes.state}`, (route) =>
            route.fulfill({ status: 200, contentType: 'application/json', body: JSON.stringify(LISTED) }),
          );
        },
      });
      const { page } = p;
      try {
        // Send: a message and its reply as a chat; the recipe drop-down, the picker and its notice above.
        await send(page, { channel: 'lab', recipe: 'hello-world', text: 'Please say: Hello World.' });
        await page.locator('#send-log > article:last-child .chat-msg.from-agent').waitFor();
        await shot(page, 'send', viewport.width);
        // Launch: a team on lab, its handles one a line.
        await page.click('#tab-launch');
        await page.selectOption('#launch-kind', 'team');
        await choose(page, '#launch-name', '#launch-other', 'crew');
        await page.fill('#launch-channel', 'lab');
        await page.click('#view-launch button[type="submit"]');
        await page.locator('#launch-log article[data-state="done"]').waitFor();
        await page.selectOption('#launch-name', 'crew');
        await shot(page, 'launch', viewport.width);
        // Watch, with the scene, the chat and the telemetry: lead-1 consults helper-1, whose answer is held, so the
        // scene shows both work bubbles and lead-1's card collecting.
        await page.click('#tab-watch');
        await page.fill('#watch-channel', 'lab');
        await page.click('#watch-button');
        await page.locator('#telemetry-rows tr[data-handle="lead-1"]').waitFor();
        /** @returns a ModelAnswer, by design not always the same shape (a reply, or a consult). */
        h.answer = (incoming) => {
          if (incoming.includes('Check the plan.')) return 'hang';
          if (incoming.includes('Please plan the trip.'))
            return { consult: [{ to: 'helper-1', text: 'Check the plan.' }] };
          return 'Hello World!';
        };
        void h.cli(['user=bob', 'channel=lab', 'to=lead-1', 'message=Please plan the trip.']);
        await page.locator('#scene[data-bubbles*="collecting 0/1"]').waitFor({ state: 'attached', timeout: 20_000 });
        await page.waitForTimeout(400);
        await shot(page, 'watch', viewport.width);
        // Status, and the stop's question.
        await page.click('#tab-status');
        await page.locator('#status-output pre.replies', { hasText: 'running:' }).waitFor();
        await page.click('#stop-button');
        await shot(page, 'status', viewport.width);
        await page.click('#stop-no');
        // State: the listing, and a reset waiting for the typed word.
        await page.click('#tab-state');
        await page.locator('#state-output pre.replies', { hasText: 'total' }).waitFor();
        await page.fill('#reset-channel', 'lab');
        await page.click('#reset-form button[type="submit"]');
        await page.locator('#reset-confirm').waitFor();
        await shot(page, 'state', viewport.width);
        // Help.
        await page.click('#tab-help');
        await shot(page, 'help', viewport.width);
        // Stopped: the stop asked for, the daemon gone.
        await page.click('#tab-status');
        await page.click('#stop-button');
        await page.click('#stop-yes');
        await page.locator('#stop-state', { hasText: 'stopped serving' }).waitFor({ timeout: 20_000 });
        await shot(page, 'stopped', viewport.width);
      } finally {
        await p.context.close();
        await h.close();
      }
    });
  }
});

/** A 192×192 RGB PNG of a flat-shaded block in `rgb` on white, the look of a preparer's preview (3d-modeler R15). */
function previewPng(rgb: readonly [number, number, number], shade: number): Buffer {
  const size = 192;
  const rows = Buffer.alloc(size * (1 + size * 3), 255);
  for (let y = 0; y < size; y += 1) {
    const row = y * (1 + size * 3);
    rows[row] = 0;
    for (let x = 0; x < size; x += 1) {
      if (x < 40 || x >= 152 || y < 40 || y >= 152) continue;
      const lit = x < 96 ? 1 : shade;
      rows.set(
        rgb.map((c) => Math.round(c * lit)),
        row + 1 + x * 3,
      );
    }
  }
  const chunk = (type: string, data: Buffer): Buffer => {
    const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
    const out = Buffer.alloc(12 + data.length);
    out.writeUInt32BE(data.length, 0);
    body.copy(out, 4);
    out.writeUInt32BE(crc32(body), 8 + data.length);
    return out;
  };
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

/** CRC-32 of a PNG chunk (ISO 3309). */
function crc32(bytes: Buffer): number {
  let crc = 0xffffffff;
  for (const byte of bytes) {
    crc ^= byte;
    for (let bit = 0; bit < 8; bit += 1) crc = crc & 1 ? (crc >>> 1) ^ 0xedb88320 : crc >>> 1;
  }
  return (crc ^ 0xffffffff) >>> 0;
}

describe('the watch chat with a build’s returned previews (docs/plans/archive/nonneural-3d-modeler.md A16, R18)', () => {
  for (const viewport of VIEWPORTS) {
    it(`at ${String(viewport.width)}×${String(viewport.height)}`, async () => {
      const h = await portalHarness();
      const pngs = new Map<string, Buffer>();
      const files = [
        ...[0, 1, 2, 3].flatMap((i) =>
          [1, 0.7].map((shade, j) => {
            const name = `build1-${j === 0 ? 'geometry' : 'mesh-splat'}-preview-${String(i + 1)}.png`;
            const bytes = previewPng(j === 0 ? [32, 96, 192] : [200, 90, 40], shade);
            const id = (i * 2 + j + 1).toString(16).padStart(32, '0');
            pngs.set(id, bytes);
            return { id, name, size: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex') };
          }),
        ),
        { id: 'f'.repeat(32), name: 'build1-geometry-model.step', size: 20_480, sha256: '0'.repeat(64) },
        { id: 'e'.repeat(32), name: 'build1-geometry-model.3mf', size: 8_192, sha256: '1'.repeat(64) },
      ];
      const message = (over: Partial<ChannelMessage> & Pick<ChannelMessage, 'from' | 'kind'>): WatchEvent => ({
        type: 'message',
        message: {
          id: `m-${over.from}-${over.kind}`,
          channel: 'lab',
          conversation: 'c1',
          user: 'alice',
          to: null,
          text: 't',
          at: '2026-10-26T12:00:00.000Z',
          ...over,
        } as ChannelMessage,
      });
      const p = await h.open(browser, 'alice', {
        viewport,
        commandLine: false,
        before: async (page) => {
          await page.route('**/v1/channel?name=lab', (route) =>
            route.fulfill({
              status: 200,
              headers: { 'content-type': 'text/event-stream' },
              body: [
                { type: 'watching', channel: 'lab', agents: ['designer-1'] } satisfies WatchEvent,
                message({ from: 'alice', to: 'designer-1', kind: 'input', text: 'Build the bracket.' }),
                message({
                  from: 'designer-1',
                  to: 'alice',
                  kind: 'output',
                  text: 'ACCEPT: both candidates certified. Here are the files and the previews.',
                  files,
                }),
              ]
                .map((e) => sseEvent(e))
                .join(''),
            }),
          );
          await page.route(`**${Routes.channelFiles}/*`, (route) => {
            const bytes = pngs.get(route.request().url().split('/').pop() ?? '');
            return bytes === undefined
              ? route.fulfill({ status: 200, contentType: 'application/octet-stream', body: Buffer.alloc(1) })
              : route.fulfill({ status: 200, contentType: 'application/octet-stream', body: bytes });
          });
        },
      });
      try {
        await p.page.click('#tab-watch');
        await p.page.fill('#watch-channel', 'lab');
        await p.page.click('#watch-button');
        await p.page.locator('#watch-thread img.preview').nth(7).waitFor();
        // Decoded, not only attached: the shot shows the pictures.
        await expect
          .poll(
            () =>
              p.page
                .locator('#watch-thread img.preview')
                .evaluateAll((nodes) => (nodes as unknown as { naturalWidth: number }[]).map((n) => n.naturalWidth)),
            { timeout: 10_000 },
          )
          .toEqual(Array.from({ length: 8 }, () => 192));
        await shot(p.page, 'watch-previews', viewport.width);
      } finally {
        await p.context.close();
        await h.close();
      }
    });
  }
});

describe('the watch chat with agent colours and tool-call lines (docs/plans/archive/portal-agent-activity.md R2, R6)', () => {
  for (const viewport of VIEWPORTS) {
    it(`at ${String(viewport.width)}×${String(viewport.height)}`, async () => {
      const h = await portalHarness();
      let n = 0;
      const message = (over: Partial<ChannelMessage> & Pick<ChannelMessage, 'from' | 'kind'>): WatchEvent => {
        n += 1;
        return {
          type: 'message',
          message: {
            id: `m${String(n)}`,
            channel: 'lab',
            conversation: 'c0123456789a',
            user: 'alice',
            to: null,
            text: 't',
            at: `2026-11-05T10:0${String(n)}:00.000Z`,
            ...over,
          } as ChannelMessage,
        };
      };
      const ids = (handle: string, call: string, tool: string) => ({
        handle,
        conversation: 'c0123456789a',
        call,
        module: 'image_generation',
        tool,
      });
      const events: WatchEvent[] = [
        { type: 'watching', channel: 'lab', agents: ['director-1', 'writer-1', 'critic-1'] },
        message({ from: 'alice', to: 'director-1', kind: 'input', text: 'A red fox in the snow at dusk, square.' }),
        message({ from: 'director-1', to: 'writer-1', kind: 'internal', text: 'Write the caption and the picture.' }),
        message({ from: 'writer-1', to: 'director-1', kind: 'internal', text: 'Caption: "Dusk". Picture: a red fox…' }),
        {
          type: 'tool_start',
          ...ids('director-1', '00000000000000a1', 'generate'),
          summary: 'prompt "a red fox standing in fresh snow at dusk, soft light", aspect square',
          at: '2026-11-05T10:04:00.000Z',
        },
        {
          type: 'tool_done',
          ...ids('director-1', '00000000000000a1', 'generate'),
          at: '2026-11-05T10:06:53.000Z',
          durationMs: 173_000,
          outcome: 'ok',
        },
        message({ from: 'critic-1', to: 'director-1', kind: 'internal', text: 'The fox is too small: try again.' }),
        {
          type: 'tool_done',
          ...ids('critic-1', '00000000000000b2', 'judge'),
          at: '2026-11-05T10:07:10.000Z',
          durationMs: 12_400,
          outcome: 'timeout',
        },
        {
          type: 'tool_start',
          ...ids('director-1', '00000000000000c3', 'generate'),
          summary: 'prompt "a large red fox in fresh snow at dusk, close up", aspect square',
          at: '2026-11-05T10:08:00.000Z',
        },
      ];
      const p = await h.open(browser, 'alice', {
        viewport,
        commandLine: false,
        before: async (page) => {
          await page.route('**/v1/channel?name=lab', (route) =>
            route.fulfill({
              status: 200,
              headers: { 'content-type': 'text/event-stream' },
              body: events.map((e) => sseEvent(e)).join(''),
            }),
          );
        },
      });
      try {
        await p.page.click('#tab-watch');
        await p.page.fill('#watch-channel', 'lab');
        await p.page.click('#watch-button');
        // The live line has ticked past its first second: it counts up.
        await p.page.locator('#watch-thread .tool-call', { hasText: '0:02 elapsed' }).waitFor({ timeout: 10_000 });
        await shot(p.page, 'watch-agent-activity', viewport.width);
      } finally {
        await p.context.close();
        await h.close();
      }
    });
  }
});

describe('the watch message box with an uploaded image (docs/plans/archive/image-generation.md R20)', () => {
  for (const viewport of VIEWPORTS) {
    it(`at ${String(viewport.width)}×${String(viewport.height)}`, async () => {
      const h = await portalHarness();
      const p = await h.open(browser, 'alice', { viewport, commandLine: false });
      const { page } = p;
      try {
        expect((await h.cli(['user=bob', 'recipe=hello-world', 'channel=lab', 'message=hi'])).code).toBe(0);
        await page.click('#tab-watch');
        await page.fill('#watch-channel', 'lab');
        await page.click('#watch-button');
        await page.locator('#watch-state', { hasText: 'Watching channel lab.' }).waitFor();
        await page.setInputFiles('#compose-files', [
          { name: 'b1.png', mimeType: 'image/png', buffer: previewPng([32, 96, 192], 0.7) },
        ]);
        await page.fill('#compose-text', 'Make it night, keep everything else.');
        await page.press('#compose-text', 'Enter');
        const sent = page.locator('#watch-thread .chat-msg.from-user', { hasText: 'Make it night' });
        // Decoded, not only attached: the shot shows the picture, drawn from the page's own bytes.
        await expect
          .poll(
            () =>
              sent
                .locator('img.preview')
                .evaluateAll((nodes) => nodes.map((n) => (n as unknown as { naturalWidth: number }).naturalWidth)),
            {
              timeout: 10_000,
            },
          )
          .toEqual([192]);
        await page.locator('#watch-thread .chat-msg.kind-output').first().waitFor();
        // The next message's file, picked and not yet sent: the box shows it.
        await page.setInputFiles('#compose-files', [
          { name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('n') },
        ]);
        await shot(page, 'watch-upload', viewport.width);
      } finally {
        await p.context.close();
        await h.close();
      }
    });
  }
});

describe('the licence agreement’s dialog (docs/plans/archive/licence-agreement.md A5, R5)', () => {
  for (const viewport of VIEWPORTS) {
    it(`at ${String(viewport.width)}×${String(viewport.height)}`, async () => {
      const h = await portalHarness();
      // A home that has not agreed: its file gone, so the launch is refused and the page asks.
      await rm(join(h.paths.home, LICENCE_AGREEMENT_FILE));
      const p = await h.open(browser, 'alice', { viewport, commandLine: false });
      const { page } = p;
      try {
        await page.click('#tab-launch');
        await choose(page, '#launch-name', '#launch-other', 'hello-world');
        await page.fill('#launch-channel', 'lab');
        await page.click('#view-launch button[type="submit"]');
        await page.locator('dialog.licence-dialog[open]').waitFor();
        await shot(page, 'licence-dialog', viewport.width);
        await page.click('dialog.licence-dialog button[data-answer="agree"]');
        await page.locator('#launch-log article[data-state="done"]').waitFor();
        expect(await page.locator('dialog.licence-dialog').count()).toBe(0);
        await shot(page, 'licence-agreed', viewport.width);
      } finally {
        await p.context.close();
        await h.close();
      }
    });
  }
});
