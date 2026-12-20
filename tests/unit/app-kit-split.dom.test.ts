// The splitter (docs/plans/archive/applications.md, Version 1, R68, A49), on the apps' fake DOM: a separator with its role,
// orientation and values; ArrowRight moving it 16 px; stopping at 160 px; Home and End reaching the limits; the pointer
// dragging it; and the least height of a horizontal one, 96 px.

import { describe, expect, it, vi } from 'vitest';

import { MIN_HEIGHT, MIN_WIDTH, SPLIT_STEP, splitter } from '../../src/app-kit/split.js';
import { FakeEvent } from '../helpers/fake-dom.js';
import { AppWindow, FakePointerEvent, asFake } from '../fixtures/apps/app-dom.js';

const make = (value: number, orientation: 'vertical' | 'horizontal' = 'vertical', min = 0, max = 480) => {
  const onChange = vi.fn<(value: number) => void>();
  const doc = new AppWindow().document.asDocument();
  const split = splitter(doc, { orientation, label: 'Resize the Read column', value, min, max, onChange });
  return { split, element: asFake(split.element), onChange };
};
const key = (name: string): FakeEvent => new FakeEvent('keydown', { key: name });

describe('splitter (R68, A49)', () => {
  it('is a focusable separator with its orientation and values', () => {
    const { element } = make(240);
    expect(
      ['role', 'tabindex', 'aria-orientation', 'aria-label', 'aria-valuenow', 'aria-valuemin', 'aria-valuemax'].map(
        (a) => element.getAttribute(a),
      ),
    ).toEqual(['separator', '0', 'vertical', 'Resize the Read column', '240', '160', '480']);
    expect(element.className).toBe('asha-split vertical');
  });

  it('moves 16 px on ArrowRight and back on ArrowLeft, telling the page each value', () => {
    const { split, element, onChange } = make(240);
    const event = element.dispatch(key('ArrowRight'));
    expect([element.getAttribute('aria-valuenow'), split.value(), event.defaultPrevented]).toEqual(['256', 256, true]);
    element.dispatch(key('ArrowLeft'));
    expect(element.getAttribute('aria-valuenow')).toBe('240');
    expect(onChange.mock.calls).toEqual([[256], [240]]);
    expect(SPLIT_STEP).toBe(16);
  });

  it('stops at 160 px, and Home and End reach the limits', () => {
    const { element, onChange } = make(176);
    element.dispatch(key('ArrowLeft'));
    element.dispatch(key('ArrowLeft'));
    expect(element.getAttribute('aria-valuenow')).toBe(String(MIN_WIDTH));
    element.dispatch(key('End'));
    expect(element.getAttribute('aria-valuenow')).toBe('480');
    element.dispatch(key('Home'));
    expect(element.getAttribute('aria-valuenow')).toBe('160');
    expect(onChange.mock.calls).toEqual([[160], [480], [160]]);
  });

  it('ignores another key, and lets it through', () => {
    const { element, onChange } = make(240);
    const event = element.dispatch(key('a'));
    expect([event.defaultPrevented, onChange.mock.calls.length]).toEqual([false, 0]);
  });

  it('follows a drag by the pointer, captured, until it is let go', () => {
    const { element, onChange } = make(240);
    element.dispatch(new FakePointerEvent('pointerdown', 500, 0, 7));
    element.dispatch(new FakePointerEvent('pointermove', 540, 0));
    element.dispatch(new FakePointerEvent('pointermove', 2000, 0));
    element.dispatch(new FakePointerEvent('pointerup', 2000, 0));
    element.dispatch(new FakePointerEvent('pointermove', 100, 0));
    expect([onChange.mock.calls, element.captured]).toEqual([[[280], [480]], [7]]);
  });

  it('reversed, for a panel after it: ArrowLeft and a drag to the left raise the value', () => {
    const onChange = vi.fn<(value: number) => void>();
    const doc = new AppWindow().document.asDocument();
    const split = splitter(doc, {
      orientation: 'vertical',
      label: 'Resize the composer',
      value: 240,
      min: 0,
      max: 480,
      reversed: true,
      onChange,
    });
    const element = asFake(split.element);
    element.dispatch(key('ArrowLeft'));
    element.dispatch(key('ArrowRight'));
    element.dispatch(key('ArrowRight'));
    element.dispatch(new FakePointerEvent('pointerdown', 500, 0, 3));
    element.dispatch(new FakePointerEvent('pointermove', 400, 0));
    element.dispatch(new FakePointerEvent('pointermove', 900, 0));
    element.dispatch(new FakePointerEvent('pointerup', 900, 0));
    element.dispatch(key('End'));
    expect(onChange.mock.calls).toEqual([[256], [240], [224], [324], [160], [480]]);
    expect(element.getAttribute('aria-valuenow')).toBe('480');
  });

  it('a horizontal one: up and down, and at least 96 px', () => {
    const { element } = make(100, 'horizontal', 50, 300);
    expect([element.getAttribute('aria-orientation'), element.getAttribute('aria-valuemin')]).toEqual([
      'horizontal',
      String(MIN_HEIGHT),
    ]);
    element.dispatch(key('ArrowDown'));
    expect(element.getAttribute('aria-valuenow')).toBe('116');
    element.dispatch(key('ArrowUp'));
    element.dispatch(key('ArrowUp'));
    expect(element.getAttribute('aria-valuenow')).toBe('96');
    element.dispatch(new FakePointerEvent('pointerdown', 0, 100));
    element.dispatch(new FakePointerEvent('pointermove', 0, 150));
    expect(element.getAttribute('aria-valuenow')).toBe('146');
  });

  it('starts inside its limits and set() clamps', () => {
    const { split, element } = make(9999);
    expect(element.getAttribute('aria-valuenow')).toBe('480');
    split.set(10);
    expect(split.value()).toBe(160);
  });
});
