// The stage and the activity list (docs/plans/archive/applications.md, Version 1, R67, A49), on the apps' fake DOM
// (tests/fixtures/apps/app-dom.ts) with a recording 2D context (tests/helpers/fake-canvas.ts): under reduced motion one
// animation frame a model change and no particle in what it draws; no frame while off screen or while the page is
// hidden; the canvas aria-hidden; the pixel ratio capped at 2; the black ground; label pills placed; destroy stopping
// every frame and observer; and the list's four rows, each member's state in words and its model. The canvas's
// data-lines over the Image Generation team's own roster are in its internal twin, app-kit-stage-tree.dom.test.ts.

import { describe, expect, it } from 'vitest';

import { PERSON, initialModel, reduceAll, type ActivityModel } from '../../src/app-kit/activity.js';
import { createActivityList, stateWords } from '../../src/app-kit/list.js';
import { layoutStage } from '../../src/app-kit/layout.js';
import { modelNode, sceneOf } from '../../src/app-kit/scene.js';
import { BURST_MS, createStage, framePlan, linesAttribute, paint, type Pulse } from '../../src/app-kit/stage.js';
import { AppWindow, asHtml, gradientContext, type AppElement } from '../fixtures/apps/app-dom.js';
import { CHAT, GENERATION, RUN_UP, UNTIL_MID_GENERATE, USER } from '../fixtures/apps/generation.js';
import { canvasOf, rig } from '../fixtures/apps/stage-rig.js';

const model = (events = UNTIL_MID_GENERATE): ActivityModel => reduceAll(initialModel(RUN_UP, USER), events);

describe('the stage on a narrow host (the lead, 2026-12-04)', () => {
  it('cuts each model label to its slot, keeps its name as the title, and grows the host to the height asked', () => {
    const { win, host, env } = rig();
    host.rect = { width: 390, height: 200 };
    const stage = createStage(asHtml(host), env);
    stage.update(model());
    const models = host.byClass('sc-model');
    expect(models.map((p) => [p.getAttribute('title'), p.style.getPropertyValue('max-width')])).toEqual([
      [CHAT, '175px'],
      ['hidream-i1-fast', '175px'],
    ]);
    expect(host.style.getPropertyValue('min-height')).toBe('218px');
    host.rect = { width: 1280, height: 470 };
    win.resizeCallbacks.forEach((callback) => {
      callback();
    });
    // In the observer's report the labels are freed at once; the host's own height waits for the next frame.
    expect([host.style.getPropertyValue('min-height'), models[0]?.style.getPropertyValue('max-width')]).toEqual([
      '218px',
      '',
    ]);
    win.runFrames(16);
    expect(host.style.getPropertyValue('min-height')).toBe('');
    stage.destroy();
  });

  // WebKit says a host that changes its own size inside its size report as a page error ("ResizeObserver loop
  // completed with undelivered notifications"; the VM, 2026-12-07, a phone's width changed under a narrow stage).
  it('never changes the host’s height inside the size observer’s report: it grows in the next frame', () => {
    const { win, host, env } = rig();
    host.rect = { width: 390, height: 200 };
    const stage = createStage(asHtml(host), env);
    stage.update(model());
    win.runFrames(16);
    host.style.setProperty('min-height', '');
    const before = win.requested;
    host.rect = { width: 320, height: 200 };
    win.resizeCallbacks.forEach((callback) => {
      callback();
    });
    expect([host.style.getPropertyValue('min-height'), win.requested - before]).toEqual(['', 1]);
    win.runFrames(32);
    expect(host.style.getPropertyValue('min-height')).toBe('218px');
    stage.destroy();
  });

  it('drops a height that waits when a newer one is set outside a report, and on destroy', () => {
    const { win, host, env } = rig({ reduced: true });
    host.rect = { width: 390, height: 200 };
    const stage = createStage(asHtml(host), env);
    stage.update(model());
    win.runFrames(16);
    host.rect = { width: 1280, height: 470 };
    win.resizeCallbacks.forEach((callback) => {
      callback();
    });
    // Two frames wait: the wide stage's drawing and the height's removal.
    expect([host.style.getPropertyValue('min-height'), win.frames.size]).toEqual(['218px', 2]);
    host.rect = { width: 390, height: 200 };
    stage.update(model());
    expect([host.style.getPropertyValue('min-height'), win.frames.size]).toEqual(['218px', 1]);
    win.runFrames(32);
    expect(host.style.getPropertyValue('min-height')).toBe('218px');
    host.rect = { width: 1280, height: 470 };
    win.resizeCallbacks.forEach((callback) => {
      callback();
    });
    expect(win.frames.size).toBe(2);
    stage.destroy();
    expect(win.frames.size).toBe(0);
    win.runFrames(48);
    expect(host.style.getPropertyValue('min-height')).toBe('218px');
  });
});

describe('the stage asks for a frame only when something is to draw (R67; WebKit, the lead, 2026-12-04)', () => {
  const fireResize = (win: AppWindow): void => {
    win.resizeCallbacks.forEach((callback) => {
      callback();
    });
  };

  it('under reduced motion, the observers’ first reports after the first still frame ask for none', () => {
    const { win, host, env } = rig({ reduced: true });
    const stage = createStage(asHtml(host), env);
    stage.update(model());
    win.runFrames(16);
    expect(win.requested).toBe(1);
    fireResize(win);
    win.intersect(true);
    win.document.setHidden(false);
    expect([win.requested, win.frames.size]).toEqual([1, 0]);
    stage.destroy();
  });

  it('measures before it draws: a host laid out after the stage was made gets one frame, at its size', () => {
    const { win, host, env } = rig({ reduced: true });
    host.rect = { width: 0, height: 0 };
    const stage = createStage(asHtml(host), env);
    host.rect = { width: 960, height: 470 };
    stage.update(model());
    win.runFrames(16);
    fireResize(win);
    win.runFrames(32);
    expect([win.requested, canvasOf(host).width, canvasOf(host).height]).toEqual([1, 960, 470]);
    stage.destroy();
  });

  it('draws nothing while the host measures 0 × 0, then exactly one frame at its first real size', () => {
    const { win, host, env } = rig({ reduced: true });
    host.rect = { width: 0, height: 0 };
    const stage = createStage(asHtml(host), env);
    stage.update(model());
    fireResize(win);
    expect([win.requested, win.frames.size]).toEqual([0, 0]);
    host.rect = { width: 960, height: 470 };
    fireResize(win);
    win.runFrames(16);
    fireResize(win);
    expect([win.requested, canvasOf(host).width]).toEqual([1, 960]);
    stage.destroy();
  });

  it('a real change of size, or of pixel ratio, asks for exactly one frame', () => {
    const { win, host, env } = rig({ reduced: true });
    const stage = createStage(asHtml(host), env);
    stage.update(model());
    win.runFrames(16);
    host.rect = { width: 960, height: 470 };
    fireResize(win);
    fireResize(win);
    expect(win.requested).toBe(2);
    win.runFrames(32);
    fireResize(win);
    expect(win.requested).toBe(2);
    win.devicePixelRatio = 2;
    fireResize(win);
    win.runFrames(48);
    expect([win.requested, canvasOf(host).width]).toEqual([3, 1920]);
    stage.destroy();
  });

  it('from off screen to on screen asks for exactly one, with motion and with a model drawn while off screen', () => {
    const moving = rig();
    const stage = createStage(asHtml(moving.host), moving.env);
    stage.update(model());
    moving.win.runFrames(16);
    moving.win.intersect(false);
    moving.win.runFrames(32);
    const before = moving.win.requested;
    moving.win.intersect(true);
    moving.win.intersect(true);
    expect(moving.win.requested - before).toBe(1);
    stage.destroy();

    const still = rig({ reduced: true });
    const calm = createStage(asHtml(still.host), still.env);
    calm.update(model());
    still.win.runFrames(16);
    still.win.intersect(false);
    calm.update(model(GENERATION));
    expect(still.win.requested).toBe(1);
    still.win.intersect(true);
    still.win.intersect(true);
    still.win.runFrames(32);
    expect([still.win.requested, still.win.frames.size]).toEqual([2, 0]);
    still.win.intersect(false);
    still.win.intersect(true);
    expect(still.win.requested).toBe(2);
    calm.destroy();
  });
});

describe('the stage (R67, A49)', () => {
  it('under reduced motion: one frame a model change, none after it is drawn, and no particle drawn', () => {
    const { win, host, calls, env } = rig({ reduced: true });
    const stage = createStage(asHtml(host), env);
    expect(win.requested).toBe(0);
    stage.update(model());
    expect(win.requested).toBe(1);
    win.runFrames(16);
    expect([win.requested, win.frames.size]).toEqual([1, 0]);
    expect(calls.filter((c) => c[0] === 'clearRect')).toEqual([['clearRect', 0, 0, 1280, 470]]);
    expect(calls.some((c) => c[0] === 'fillRect')).toBe(false);
    stage.update(model(GENERATION));
    expect(win.requested).toBe(2);
    win.runFrames(32);
    expect(win.requested).toBe(2);
  });

  it('with motion: frames run on, and stop when the stage goes off screen and when the page is hidden', () => {
    const { win, host, env } = rig();
    const stage = createStage(asHtml(host), env);
    stage.update(model());
    win.runFrames(16);
    win.runFrames(32);
    expect([win.requested, win.frames.size]).toEqual([3, 1]);
    win.intersect(false);
    win.runFrames(48);
    expect([win.requested, win.frames.size]).toEqual([3, 0]);
    stage.update(model(GENERATION));
    expect(win.requested).toBe(3);
    win.intersect(true);
    expect(win.requested).toBe(4);
    win.document.setHidden(true);
    win.runFrames(64);
    stage.update(model());
    expect([win.requested, win.frames.size]).toEqual([4, 0]);
    win.document.setHidden(false);
    expect(win.requested).toBe(5);
  });

  it('requests no frame while hidden under reduced motion either', () => {
    const { win, host, env } = rig({ reduced: true });
    win.document.hidden = true;
    const stage = createStage(asHtml(host), env);
    stage.update(model());
    expect(win.requested).toBe(0);
  });

  it('draws nothing and asks for no frame with no 2D context', () => {
    const { win, host, env } = rig({ context: false });
    createStage(asHtml(host), env).update(model());
    expect(win.requested).toBe(0);
  });

  it('makes its canvas and its labels aria-hidden, draws no key, and caps the pixel ratio at 2', () => {
    const { host, calls, env } = rig({ ratio: 3 });
    createStage(asHtml(host), env);
    const canvas = canvasOf(host);
    expect([canvas.getAttribute('aria-hidden'), canvas.width, canvas.height]).toEqual(['true', 2560, 940]);
    expect(host.children.map((c) => [c.tagName, c.className, c.getAttribute('aria-hidden')])).toEqual([
      ['CANVAS', '', 'true'],
      ['DIV', 'sc-labels', 'true'],
    ]);
    expect(calls.find((c) => c[0] === 'setTransform')).toEqual(['setTransform', 2, 0, 0, 2, 0, 0]);
    expect(host.className).toBe('sc');
  });

  it('draws no words but the agent and model name pills: no key, no row name (the owner, 2026-12-05)', () => {
    const { win, host, calls, env } = rig();
    const stage = createStage(asHtml(host), env);
    stage.update(model(GENERATION));
    win.runFrames(16);
    // The DOM: the canvas and the pills' layer, every word in it a pill's.
    expect(host.byClass('sc-key')).toEqual([]);
    expect(host.children.map((c) => c.className)).toEqual(['', 'sc-labels']);
    const pills = host.byClass('sc-pill');
    expect(pills).toHaveLength(7);
    expect(host.textContent).toBe(pills.map((p) => p.textContent).join(''));
    // The canvas, on a wide stage where the mock named the models' row: no words at all, with files made (R38 (c)).
    expect(calls.filter((c) => c[0] === 'fillText')).toEqual([]);
    stage.destroy();
  });

  it('places a label pill under each node, the person, the four members and each model', () => {
    const { win, host, env } = rig();
    const stage = createStage(asHtml(host), env);
    stage.update(model());
    win.runFrames(16);
    const pills = host.byClass('sc-pill');
    expect(pills.map((p) => [p.textContent, p.className, p.style.getPropertyValue('--c'), p.hidden])).toEqual([
      ['You', 'sc-pill sc-you', '#ffc53d', false],
      ['director', 'sc-pill on', '#4c8dff', false],
      ['analyst', 'sc-pill', '#22d3ee', false],
      ['writer', 'sc-pill', '#a678ff', false],
      ['critic', 'sc-pill', '#ff5fa2', false],
      [CHAT, 'sc-pill sc-model', '#22d3ee', false],
      ['hidream-i1-fast', 'sc-pill sc-model on', '#38bdf8', false],
    ]);
    // Unmeasured pills are 80 px wide, as the mock's place() takes them: the director's under (640, 60).
    expect(pills[1]?.style.getPropertyValue('transform')).toBe('translate(600.0px,78.0px)');
  });

  it('follows a resize: the canvas and the places again', () => {
    const { win, host, env } = rig();
    createStage(asHtml(host), env);
    host.rect = { width: 640, height: 270 };
    for (const callback of win.resizeCallbacks) callback();
    expect([canvasOf(host).width, canvasOf(host).height]).toEqual([640, 270]);
  });

  it('on destroy: cancels its frame, disconnects both observers, stops listening, and empties the host', () => {
    const { win, host, env } = rig();
    const stage = createStage(asHtml(host), env);
    stage.update(model());
    expect([win.frames.size, win.document.listening('visibilitychange')]).toEqual([1, 1]);
    stage.destroy();
    expect([
      win.frames.size,
      win.disconnected,
      win.document.listening('visibilitychange'),
      host.childNodes.length,
    ]).toEqual([0, 2, 0, 0]);
    stage.update(model());
    expect(win.requested).toBe(1);
  });
});

describe('framePlan and paint', () => {
  const at = model();
  const layout = layoutStage({
    width: 1280,
    height: 470,
    person: PERSON,
    entry: 'director',
    members: ['analyst', 'writer', 'critic'],
    models: at.models.map((m) => modelNode(m.id)),
    agentLabel: 132,
    entryLabel: 96,
    personLabel: 60,
    modelLabel: 180,
    key: true,
  });
  const scene = sceneOf(at, layout);
  const pulse: Pulse = { id: 'm-0005', from: 'writer', to: 'director', revise: false, at: 0 };

  it('holds no particle without motion, and particles with it', () => {
    const still = framePlan(scene, 1, BURST_MS / 2, [pulse], false);
    const moving = framePlan(scene, 1, BURST_MS / 2, [pulse], true);
    expect(still.filter((p) => p.particle)).toEqual([]);
    expect(moving.filter((p) => p.particle).length).toBeGreaterThan(0);
  });

  it('still draws the stream, the burst’s line and every orb without motion', () => {
    const still = framePlan(scene, 1, 0, [pulse], false);
    const curves = still.filter((p) => p.kind === 'curve');
    // A curve for every pair that talked, one for the stream to the rung, and one for the burst.
    expect(curves).toHaveLength(scene.lines.length + scene.streams.length + 1);
    expect(still.filter((p) => p.kind === 'ring')).toHaveLength(scene.nodes.length);
    // No words: a still frame holds lines and orbs alone.
    expect([...new Set(still.map((p) => p.kind))].sort((a, b) => a.localeCompare(b))).toEqual([
      'curve',
      'dot',
      'halo',
      'ring',
    ]);
  });

  it('paints each kind of thing, and leaves the context drawing over', () => {
    const { ctx, calls } = gradientContext();
    paint(ctx, framePlan(scene, 1, BURST_MS / 2, [pulse], true), 1280, 470);
    const names = new Set(calls.map((c) => c[0]));
    expect(
      ['clearRect', 'arc', 'fillRect', 'quadraticCurveTo', 'createRadialGradient', 'stroke'].every((n) => names.has(n)),
    ).toBe(true);
    expect(calls.at(-1)).toEqual(['=', 'globalCompositeOperation', 'source-over']);
  });

  it('draws nothing beside a member for what it made: no tile and no count (R38 (c), the owner, 2026-12-06)', () => {
    // The whole generation: the director has returned b1.png and b1.json, which the stage once drew as two tiles and "2".
    const done = model(GENERATION);
    expect(done.artifacts.map((a) => [a.by, a.file.name])).toEqual([
      ['director', 'b1.png'],
      ['director', 'b1.json'],
    ]);
    const made = sceneOf(done, layout);
    expect(Object.keys(made.nodes.find((n) => n.id === 'director') ?? {})).toEqual([
      'id',
      'kind',
      'x',
      'y',
      'row',
      'colour',
      'label',
      'entry',
      'on',
      'lit',
    ]);
    const kinds = (motion: boolean): readonly string[] =>
      [...new Set(framePlan(made, 1, BURST_MS / 2, [], motion).map((p) => p.kind))].sort((a, b) => a.localeCompare(b));
    expect([kinds(true), kinds(false)]).toEqual([
      ['curve', 'dot', 'grain', 'halo', 'ring'],
      ['curve', 'dot', 'halo', 'ring'],
    ]);
    const { ctx, calls } = gradientContext();
    paint(ctx, framePlan(made, 1, BURST_MS / 2, [], true), 1280, 470);
    expect(calls.filter((c) => c[0] === 'fillText' || c[0] === 'strokeRect')).toEqual([]);
    // A still frame holds four things a node and no more: its body, halo, centre and outline.
    const still = framePlan(made, 1, 0, [], false).filter((p) => p.kind !== 'curve');
    expect([made.nodes.length, still.length]).toEqual([7, 28]);
  });
});

describe('the activity list (R67, A49)', () => {
  it('holds four rows, one a member, each with its state in words and its model', () => {
    const win = new AppWindow();
    const list = createActivityList(win.document.asDocument());
    list.update(model());
    const rows = (list.element as unknown as AppElement).children;
    expect(rows.map((r) => r.textContent)).toEqual([
      `director Running generate, step 2 of 16, model ${CHAT}`,
      `analyst Idle, model ${CHAT}`,
      `writer Idle, model ${CHAT}`,
      `critic Idle, model ${CHAT}`,
    ]);
    expect([list.element.tagName, list.element.getAttribute('aria-label')]).toEqual([
      'UL',
      'The team, member by member',
    ]);
    list.update(model(GENERATION));
    expect(rows).toHaveLength(4);
    expect((list.element as unknown as AppElement).children[0]?.textContent).toBe(`director Idle, model ${CHAT}`);
  });

  it('words every state', () => {
    const base = model().agents[0];
    if (base === undefined) throw new Error('no director');
    const words = (
      [
        ['expected', ''],
        ['idle', ''],
        ['thinking', ''],
        ['writing', ''],
        ['asking', ''],
        ['consulting', ''],
        ['left', 'stopped'],
        ['left', ''],
        ['failed', 'out of memory'],
        ['failed', ''],
      ] as const
    ).map(([state, detail]) => stateWords({ ...base, state, detail }));
    expect(words).toEqual([
      'Not started',
      'Idle',
      'Thinking',
      'Writing',
      'Asking you',
      'Waiting for the team',
      'Left: stopped',
      'Left',
      'Failed: out of memory',
      'Failed',
    ]);
    expect(stateWords({ ...base, state: 'tool', tool: null })).toBe('Running a command');
    expect(
      stateWords({ ...base, state: 'tool', tool: { module: 'm', tool: 'edit', summary: '', step: 0, total: 0 } }),
    ).toBe('Running edit');
  });
});

describe('the canvas’s data-lines: the lines it draws, as text a browser test reads (R37 (i), 2026-12-06)', () => {
  it('linesAttribute: every line of the whole generation, each pair in code-unit order, sorted, models by node id', () => {
    const drawn = model(GENERATION);
    const scene = sceneOf(
      drawn,
      layoutStage({
        width: 1280,
        height: 470,
        person: PERSON,
        entry: 'director',
        members: ['analyst', 'writer', 'critic'],
        models: drawn.models.map((m) => modelNode(m.id)),
        agentLabel: 132,
        entryLabel: 96,
        personLabel: 60,
        modelLabel: 180,
        key: true,
      }),
    );
    expect(linesAttribute(scene)).toBe(
      [
        ':person|director:2',
        'analyst|director:2',
        `analyst|model:${CHAT}:1`,
        'critic|director:2',
        `critic|model:${CHAT}:1`,
        'director|model:hidream-i1-fast:1',
        'director|writer:2',
        `model:${CHAT}|writer:1`,
      ].join(' '),
    );
  });
});
