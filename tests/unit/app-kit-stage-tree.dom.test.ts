// The canvas's data-lines over the Image Generation team's own roster, read from modules/image_generation/team.json
// (docs/plans/archive/applications.md, Version 1, R37 (i), A36), on the apps' fake DOM: the half of
// tests/unit/app-kit-stage.dom.test.ts that only this tree holds. Shipped with the image_generation pack from 0.2.11
// (docs/plans/archive/oss-release.md R2, R12; until then an internal twin, its subject the pack the export left out).

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it, vi } from 'vitest';

import { initialModel, reduceAll, type ActivityModel } from '../../src/app-kit/activity.js';
import type { RunEvent, RunState } from '../../src/app-kit/contract.js';
import { createStage } from '../../src/app-kit/stage.js';
import { asHtml } from '../fixtures/apps/app-dom.js';
import { CHAT, CONVERSATION, RUN_UP, USER } from '../fixtures/apps/generation.js';
import { canvasOf, rig } from '../fixtures/apps/stage-rig.js';

describe('the canvas’s data-lines over the Image Generation team: the lines it draws, as text a browser test reads (R37 (i), 2026-12-06)', () => {
  // The Image Generation team's own roster, in team.json's order, as the website's page of the app runs it.
  const team = JSON.parse(
    readFileSync(join(import.meta.dirname, '..', '..', 'modules', 'image_generation', 'team.json'), 'utf8'),
  ) as { readonly entry: string; readonly members: readonly { readonly name: string }[] };
  const members = team.members.map((m) => m.name);
  const five: RunState = {
    ...RUN_UP,
    roster: members.map((member) => ({ member, entry: member === team.entry, model: CHAT })),
    agents: members.map((member) => ({ handle: `${member}-1`, member })),
  };
  const say = (id: string, from: string, to: string, text: string): RunEvent => ({
    type: 'message',
    id,
    from,
    to,
    kind: 'internal',
    text,
    at: '2026-12-06T15:00:00.000Z',
    conversation: CONVERSATION,
    user: USER,
    asks: false,
    files: [],
    history: false,
  });
  const CONSULT = [
    say('a-0001', 'director-1', 'artist-1', 'generate name=b1 pipeline=hidream-i1-fast'),
    say('a-0002', 'artist-1', 'director-1', 'drew b1'),
  ];
  const ANALYST = say('a-0003', 'director-1', 'analyst-1', 'look b1');
  const fiveAt = (events: readonly RunEvent[]): ActivityModel => reduceAll(initialModel(five, USER), events);
  /** The canvas's data-lines writes, counted from when the spy is set. */
  const linesWrites = (spy: { readonly mock: { readonly calls: readonly (readonly unknown[])[] } }): number =>
    spy.mock.calls.filter((call) => call[0] === 'data-lines').length;

  it('is the empty string with no line, then exactly the artist and director once the director consults it', () => {
    const { host, env } = rig({ reduced: true });
    const stage = createStage(asHtml(host), env);
    const canvas = canvasOf(host);
    expect([members, canvas.getAttribute('data-lines'), canvas.getAttribute('aria-hidden')]).toEqual([
      ['director', 'artist', 'analyst', 'writer', 'critic'],
      '',
      'true',
    ]);
    stage.update(fiveAt([]));
    expect(canvas.getAttribute('data-lines')).toBe('');
    stage.update(fiveAt(CONSULT));
    expect(canvas.getAttribute('data-lines')).toBe('artist|director:2');
    stage.destroy();
  });

  it('follows a second change: the analyst’s line joins, sorted', () => {
    const { host, env } = rig({ reduced: true });
    const stage = createStage(asHtml(host), env);
    stage.update(fiveAt(CONSULT));
    stage.update(fiveAt([...CONSULT, ANALYST]));
    expect(canvasOf(host).getAttribute('data-lines')).toBe('analyst|director:1 artist|director:2');
    stage.destroy();
  });

  it('is written only when it changes: never a frame, a resize or a model with the same lines', () => {
    const { win, host, env } = rig();
    const stage = createStage(asHtml(host), env);
    const canvas = canvasOf(host);
    const spy = vi.spyOn(canvas, 'setAttribute');
    stage.update(fiveAt(CONSULT));
    expect(linesWrites(spy)).toBe(1);
    win.runFrames(16);
    win.runFrames(32);
    win.runFrames(48);
    stage.update(fiveAt(CONSULT));
    host.rect = { width: 960, height: 470 };
    win.resizeCallbacks.forEach((callback) => {
      callback();
    });
    win.runFrames(64);
    expect([linesWrites(spy), canvas.getAttribute('data-lines')]).toEqual([1, 'artist|director:2']);
    stage.update(fiveAt([...CONSULT, ANALYST]));
    expect(linesWrites(spy)).toBe(2);
    stage.destroy();
  });

  it('leaves reduced motion as it was: one still frame for the model change, and no other', () => {
    const { win, host, env } = rig({ reduced: true });
    const stage = createStage(asHtml(host), env);
    stage.update(fiveAt(CONSULT));
    win.runFrames(16);
    win.runFrames(32);
    expect([win.requested, canvasOf(host).getAttribute('data-lines')]).toEqual([1, 'artist|director:2']);
    stage.destroy();
  });
});
