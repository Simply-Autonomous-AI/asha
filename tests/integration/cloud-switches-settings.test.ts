// The `switches` frame's three added keys through the composition root (plan fleet-readings, R14 to R16, A15 and A16):
// `startCloud` makes the `hardware` and `usage` sources with `settingsSources` over the real `host-facts.json`,
// `channels.json` and `relay.json` of the home, and the relay sends them, with `unread`, only to an owner's page that
// named `settings`. The unit tests drive `settingsSources` over real files; this drives the whole daemon on the world of
// relay-world.ts (a real daemon, a stand-in cloud and Event API, tabs that do the website's handshake). No model, no
// Docker, no network but loopback. Every wait is for a frame, bounded, as the world's are: the switches are read again
// every 5 s while an owner's session is open, which is what a change at the machine waits for.

import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';

import { AGREEMENT_NUMBER } from '../../src/daemon/cloud/agreement-number.js';
import { present } from '../../src/shared/assert-present.js';
import { byCodeUnit } from '../../src/shared/order.js';
import {
  BUILD_AGENTS_BUDGET_MS,
  buildAgents,
  REMOVE_AGENTS_BUDGET_MS,
  type BuiltAgents,
} from '../helpers/agent-process-build.js';
import { RelayWorld, SHARED_CAL, type RelayTab } from '../helpers/relay-world.js';
import { imageOfTestApp } from '../helpers/test-apps.js';

const COUNTER = 'counter';
const CASE_MS = 120_000;
const CLOSE_MS = 60_000;
/** The agreement text in force under `channels.json`'s stored agreement (`AGREEMENT_NUMBER`). */
const TEXT_IN_FORCE = AGREEMENT_NUMBER;
/** `UNREAD_ORDER`'s bit for `hardware`: bit 9 (settings-state.ts), so 2 to the ninth. */
const HARDWARE_BIT = 512;
/** The eleven fields today's page is sent, and `k`. */
const TODAY = [
  'apps',
  'channels',
  'files',
  'inference',
  'k',
  'live',
  'manage',
  'reuse',
  's3put',
  'sharing',
  'telemetry',
  'thumbs',
];

let agents: BuiltAgents | undefined;
let world: RelayWorld | undefined;

beforeAll(async () => {
  agents = await buildAgents([imageOfTestApp(COUNTER)]);
}, BUILD_AGENTS_BUDGET_MS);

afterAll(async () => {
  await agents?.remove();
}, REMOVE_AGENTS_BUDGET_MS);

afterEach(async () => {
  const closing = world;
  world = undefined;
  await closing?.close();
}, CLOSE_MS);

/** A world with its daemon started and the relay's first read of the switches logged. */
async function started(): Promise<RelayWorld> {
  const made = await RelayWorld.started(present(agents, 'the built agents'), [COUNTER], { sharedWith: [] });
  world = made;
  return made;
}

/** The first `switches` frame the page is sent that `matches`, waited for. */
function switchesWhere(tab: RelayTab, what: string, matches: (frame: Record<string, unknown>) => boolean) {
  return tab.next(what, (frame) => frame['k'] === 'switches' && matches(frame));
}

describe('the switches frame through the composition root (R14 to R16; A15, A16)', () => {
  it(
    'sends an owner whose page named settings hardware, usage and unread, as the files and the telemetry switch hold them, and a page that did not today’s eleven',
    async () => {
      const w = await started();
      const plain = await w.tab('owner');
      // The first frame after `caps` is today's, whatever the page will name: nothing was named yet.
      const first = await switchesWhere(plain, 'the first switches frame', () => true);
      expect(Object.keys(first).sort(byCodeUnit)).toEqual(TODAY);
      expect(first['telemetry']).toBe(false);

      // A page that named settings: telemetry off and no notice agreed read as hardware false, usage 0, nothing unread.
      plain.send({ k: 'reads', sample: ['settings'] });
      const off = await switchesWhere(plain, 'a switches frame with the three keys', (frame) => 'usage' in frame);
      expect(Object.keys(off).sort(byCodeUnit)).toEqual([...TODAY, 'hardware', 'unread', 'usage'].sort(byCodeUnit));
      expect({ hardware: off['hardware'], usage: off['usage'], unread: off['unread'] }).toEqual({
        hardware: false,
        usage: 0,
        unread: 0,
      });

      // The notice agreed and telemetry on, at the machine: the next reading says hardware true and the text in force.
      await w.agreeHardware(true);
      await w.setTelemetry(true);
      const on = await switchesWhere(
        plain,
        'a switches frame with usage in force',
        (frame) => frame['usage'] === TEXT_IN_FORCE,
      );
      expect({
        hardware: on['hardware'],
        usage: on['usage'],
        unread: on['unread'],
        telemetry: on['telemetry'],
      }).toEqual({
        hardware: true,
        usage: TEXT_IN_FORCE,
        unread: 0,
        telemetry: true,
      });

      // A second owner's page that named nothing is sent today's eleven, though the machine now holds the three; an
      // operator's page that named settings is sent no switches frame at all (R15).
      const other = await w.tab('owner');
      const otherFirst = await switchesWhere(other, 'the other page’s first switches frame', () => true);
      expect(Object.keys(otherFirst).sort(byCodeUnit)).toEqual(TODAY);
      w.share(SHARED_CAL);
      const operator = await w.tab('operator');
      operator.send({ k: 'reads', sample: ['settings'] });

      // Telemetry off again: usage is 0 though the text is stored (R14 reads the switch first). Only frames after the
      // change count.
      const from = plain.mark();
      await w.setTelemetry(false);
      const withdrawn = await plain.next(
        'a switches frame with telemetry off and hardware still agreed',
        (frame) => frame['k'] === 'switches' && frame['telemetry'] === false && frame['usage'] === 0,
        from,
      );
      // The same reading reached the other owner's page, still without the three keys, and the operator's page was told
      // nothing: the frame after the change is on the owner's page, and the operator's frames hold no switches.
      const otherAfter = await other.next(
        'the other page’s switches frame after the change',
        (frame) => frame['k'] === 'switches' && frame['telemetry'] === false,
      );
      expect(Object.keys(otherAfter).sort(byCodeUnit)).toEqual(TODAY);
      expect(operator.frames().filter((frame) => frame['k'] === 'switches')).toEqual([]);
      expect({
        telemetry: withdrawn['telemetry'],
        usage: withdrawn['usage'],
        hardware: withdrawn['hardware'],
        unread: withdrawn['unread'],
      }).toEqual({ telemetry: false, usage: 0, hardware: true, unread: 0 });
    },
    CASE_MS,
  );

  it(
    'says hardware false and the bit of the source that could not be read where host-facts.json is damaged, and the other keys go on',
    async () => {
      const w = await started();
      await w.damageHostFacts();
      await w.setTelemetry(true);
      const tab = await w.tab('owner');
      tab.send({ k: 'reads', sample: ['settings'] });
      // Telemetry is on, so the usage text in force (channels.json's) shows beside the unread hardware source.
      const frame = await switchesWhere(
        tab,
        'a switches frame with the three keys and telemetry on',
        (each) => 'unread' in each && each['telemetry'] === true,
      );
      expect({ hardware: frame['hardware'], usage: frame['usage'], unread: frame['unread'] }).toEqual({
        hardware: false,
        usage: TEXT_IN_FORCE,
        unread: HARDWARE_BIT,
      });
      expect(frame['channels']).toBe('on');
      expect(w.logger.of('cloud.switches_unreadable').map((fields) => fields['switches'])).toEqual(['hardware']);
    },
    CASE_MS,
  );
});
