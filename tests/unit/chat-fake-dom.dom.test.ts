// The fake DOM the Chat page's tests run on (tests/helpers/fake-dom.ts, tests/fixtures/apps/app-dom.ts), grown for the
// list, the drawer, the menus, the dialogs, the composer and the icons (chat plan, part 3, T4 and N6). The fake must not
// be kinder than a browser: a test that passes on it and fails in a page is worse than no test. So each feature here is
// held to the builder's reading of the DOM standard: an event's target and how it bubbles, what `closest` and
// `querySelectorAll` match, what `inert` does to focus, what `dataset` makes of `data-a-b`; and where the fake takes
// less than the standard it throws an error that says so, never an empty answer. The focus, scroll, composition, form
// and strict-window cases of the review's first round are in chat-fake-dom-strict.dom.test.ts.

import { describe, expect, it } from 'vitest';

import { FAKE_ELEMENT_KINDS, FakeEvent, FakeWindow, type FakeElement, type FakeTarget } from '../helpers/fake-dom.js';
import { AppWindow, FakePointerEvent, type AppElement } from '../fixtures/apps/app-dom.js';

const SVG = 'http://www.w3.org/2000/svg';
const HTML = 'http://www.w3.org/1999/xhtml';

type Child = AppElement | string;

/** A page: its window and document, a maker of elements with attributes and children, and the body to mount in. */
function world(strict = true): {
  readonly win: AppWindow;
  readonly doc: AppWindow['document'];
  readonly el: (tag: string, attrs?: Readonly<Record<string, string>>, ...kids: Child[]) => AppElement;
  readonly mount: (...nodes: AppElement[]) => void;
  /** The short name of an event's target or current target in a log: an id, `document` or `window`. */
  readonly name: (target: unknown) => string;
} {
  const win = new AppWindow();
  const doc = win.document;
  if (strict) doc.strict();
  const el = (tag: string, attrs: Readonly<Record<string, string>> = {}, ...kids: Child[]): AppElement => {
    const node = doc.createElement(tag);
    for (const [key, value] of Object.entries(attrs)) node.setAttribute(key, value);
    node.append(...kids);
    return node;
  };
  const mount = (...nodes: AppElement[]): void => {
    doc.body.append(...nodes);
  };
  const name = (target: unknown): string => {
    if (target === doc) return 'document';
    if (target === win) return 'window';
    if (target === null) return 'null';
    return (target as FakeElement).id;
  };
  return { win, doc, el, mount, name };
}

/** The name of the error a call throws, as the DOM names its own (a DOMException's `name`), or `none`. */
const failureOf = (call: () => unknown): string => {
  try {
    call();
    return 'none';
  } catch (error) {
    return (error as Error).name;
  }
};

/** The ids of elements, in order. */
const ids = (nodes: readonly FakeElement[]): string[] => nodes.map((n) => n.id);

describe('an event reaches its target and bubbles as the DOM says', () => {
  it('a click on an inner element reaches each ancestor, the document and the window, with the inner one as target', () => {
    const { win, doc, el, mount, name } = world();
    const icon = el('span', { id: 'icon' });
    const button = el('button', { id: 'btn' }, icon);
    const list = el('div', { id: 'list' }, button);
    mount(list);
    const seen: string[] = [];
    const watch = (t: FakeTarget, label: string): void => {
      t.addEventListener('click', (e) => {
        seen.push(`${label} target=${name(e.target)} current=${name(e.currentTarget)} phase=${String(e.eventPhase)}`);
      });
    };
    watch(icon, 'icon');
    watch(button, 'button');
    watch(list, 'list');
    watch(doc, 'document');
    watch(win, 'window');
    icon.click();
    expect(seen).toEqual([
      'icon target=icon current=icon phase=2',
      'button target=icon current=btn phase=3',
      'list target=icon current=list phase=3',
      'document target=icon current=document phase=3',
      'window target=icon current=window phase=3',
    ]);
  });

  it('a delegated handler finds the control with closest from the event target, and none above the controls', () => {
    const { el, mount } = world();
    const glyph = el('span');
    const more = el('button', { 'data-act': 'more', id: 'more' }, glyph);
    const title = el('span', { id: 'title' });
    const row = el('div', { id: 'row' }, title, more);
    mount(row);
    const acts: (string | undefined)[] = [];
    row.addEventListener('click', (e) => {
      acts.push((e.target as FakeElement).closest('[data-act]')?.dataset.act);
    });
    glyph.click();
    title.click();
    row.click();
    expect(acts).toEqual(['more', undefined, undefined]);
  });

  it('stopPropagation ends the path after the node it was called on, and that node’s other listeners still run', () => {
    const { doc, el, mount } = world();
    const inner = el('button', { id: 'inner' });
    const outer = el('div', { id: 'outer' }, inner);
    mount(outer);
    const seen: string[] = [];
    inner.addEventListener('click', (e) => {
      seen.push('inner 1');
      e.stopPropagation();
    });
    inner.addEventListener('click', () => {
      seen.push('inner 2');
    });
    outer.addEventListener('click', () => {
      seen.push('outer');
    });
    doc.addEventListener('click', () => {
      seen.push('document');
    });
    inner.click();
    expect(seen).toEqual(['inner 1', 'inner 2']);
  });

  it('stopImmediatePropagation also skips the node’s later listeners', () => {
    const { el, mount } = world();
    const inner = el('button');
    const outer = el('div', {}, inner);
    mount(outer);
    const seen: string[] = [];
    inner.addEventListener('click', (e) => {
      seen.push('first');
      e.stopImmediatePropagation();
    });
    inner.addEventListener('click', () => {
      seen.push('second');
    });
    outer.addEventListener('click', () => {
      seen.push('outer');
    });
    inner.click();
    expect(seen).toEqual(['first']);
  });

  it('an event that does not bubble reaches the target alone, but a capture listener above it still runs', () => {
    const { el, mount } = world();
    const dialog = el('div', { id: 'dialog' });
    const page = el('div', { id: 'page' }, dialog);
    mount(page);
    const seen: string[] = [];
    dialog.addEventListener('close', () => {
      seen.push('target');
    });
    page.addEventListener('close', () => {
      seen.push('bubble');
    });
    page.addEventListener(
      'close',
      () => {
        seen.push('capture');
      },
      true,
    );
    dialog.dispatch(new FakeEvent('close'));
    expect(seen).toEqual(['capture', 'target']);
  });

  it('an event made with bubbles: true bubbles, and one of an unknown type does not unless it says so', () => {
    const { el, mount } = world();
    const inner = el('div');
    const outer = el('div', {}, inner);
    mount(outer);
    let reached = 0;
    outer.addEventListener('asha-custom', () => {
      reached += 1;
    });
    inner.dispatch(new FakeEvent('asha-custom'));
    expect(reached).toBe(0);
    inner.dispatch(new FakeEvent('asha-custom', { bubbles: true }));
    expect(reached).toBe(1);
  });

  it('runs capture listeners from the outside in, then the target’s capture and bubble listeners, then bubble outwards', () => {
    const { win, doc, el, mount, name } = world();
    const button = el('button', { id: 'button' });
    const list = el('div', { id: 'list' }, button);
    mount(list);
    const seen: string[] = [];
    const watch = (t: FakeTarget, label: string, capture: boolean): void => {
      t.addEventListener(
        'keydown',
        (e) => {
          seen.push(`${label}${capture ? ' capture' : ''} ${String(e.eventPhase)} ${name(e.currentTarget)}`);
        },
        capture,
      );
    };
    watch(win, 'window', false);
    watch(doc, 'document', false);
    watch(list, 'list', false);
    watch(button, 'button', false);
    watch(button, 'button', true);
    watch(list, 'list', true);
    watch(doc, 'document', true);
    watch(win, 'window', true);
    button.dispatch(new FakeEvent('keydown', { key: 'a' }));
    expect(seen).toEqual([
      'window capture 1 window',
      'document capture 1 document',
      'list capture 1 list',
      'button capture 2 button',
      'button 2 button',
      'list 3 list',
      'document 3 document',
      'window 3 window',
    ]);
  });

  it('adds a listener once for one handler and capture flag, and removes it only with the same flag', () => {
    const { el, mount } = world();
    const button = el('button');
    mount(button);
    let runs = 0;
    const handler = (): void => {
      runs += 1;
    };
    button.addEventListener('click', handler);
    button.addEventListener('click', handler);
    button.addEventListener('click', handler, true);
    button.click();
    expect(runs).toBe(2);
    expect(button.listening('click')).toBe(2);
    button.removeEventListener('click', handler, { capture: true });
    button.removeEventListener('click', handler);
    expect(button.listening('click')).toBe(0);
    button.click();
    expect(runs).toBe(2);
    // Removing one that is not there is not an error.
    button.removeEventListener('click', handler);
  });

  it('a once listener runs once; one added while its node runs waits for the next event; one removed does not run', () => {
    const { el, mount } = world();
    const button = el('button');
    mount(button);
    const seen: string[] = [];
    const late = (): void => {
      seen.push('late');
    };
    const doomed = (): void => {
      seen.push('doomed');
    };
    button.addEventListener(
      'click',
      () => {
        seen.push('once');
      },
      { once: true },
    );
    button.addEventListener('click', () => {
      seen.push('first');
      button.addEventListener('click', late);
      button.removeEventListener('click', doomed);
    });
    button.addEventListener('click', doomed);
    button.click();
    button.click();
    expect(seen).toEqual(['once', 'first', 'first', 'late']);
  });

  it('refuses a signal option, which the fake does not model, instead of ignoring it', () => {
    const { el } = world();
    expect(() => {
      el('button').addEventListener('click', () => undefined, { signal: new AbortController().signal });
    }).toThrow(/signal/);
  });

  it('preventDefault counts only on a cancelable event and not inside a passive listener', () => {
    const { el, mount } = world();
    const field = el('textarea');
    mount(field);
    field.addEventListener('keydown', (e) => {
      e.preventDefault();
    });
    field.addEventListener('input', (e) => {
      e.preventDefault();
    });
    field.addEventListener(
      'wheel',
      (e) => {
        e.preventDefault();
      },
      { passive: true },
    );
    const keydown = field.dispatch(new FakeEvent('keydown', { key: 'a' }));
    const input = field.dispatch(new FakeEvent('input'));
    const wheel = field.dispatch(new FakeEvent('wheel'));
    expect([keydown.defaultPrevented, input.defaultPrevented, wheel.defaultPrevented]).toEqual([true, false, false]);
  });

  it.each([
    ['click', true, true],
    ['keydown', true, true],
    ['contextmenu', true, true],
    ['pointerdown', true, true],
    ['submit', true, true],
    ['input', true, false],
    ['change', true, false],
    ['focusin', true, false],
    ['focus', false, false],
    ['blur', false, false],
    ['close', false, false],
    ['cancel', false, true],
    ['scroll', false, false],
    ['asha-wait', false, false],
  ])('a %s event bubbles: %s, and is cancelable: %s, as the browser’s own is', (type, bubbles, cancelable) => {
    const event = new FakeEvent(type);
    expect([event.bubbles, event.cancelable]).toEqual([bubbles, cancelable]);
  });

  it('a listener that throws does not stop the others, and the error comes out of the dispatch after they ran', () => {
    const { el, mount } = world();
    const inner = el('button');
    const outer = el('div', {}, inner);
    mount(outer);
    const seen: string[] = [];
    inner.addEventListener('click', () => {
      throw new Error('the page broke');
    });
    outer.addEventListener('click', () => {
      seen.push('outer');
    });
    expect(() => {
      inner.click();
    }).toThrow('the page broke');
    expect(seen).toEqual(['outer']);
  });

  it('refuses to dispatch an event that is being dispatched', () => {
    const { el, mount } = world();
    const button = el('button');
    mount(button);
    const event = new FakeEvent('custom');
    button.addEventListener('custom', () => {
      button.dispatch(event);
    });
    expect(() => button.dispatch(event)).toThrow(/already being dispatched/);
  });

  it('keeps target after the dispatch, empties currentTarget and phase, and a second dispatch sets a new target', () => {
    const { el, mount } = world();
    const first = el('button', { id: 'first' });
    const second = el('button', { id: 'second' });
    mount(first, second);
    const event = new FakeEvent('custom');
    first.dispatch(event);
    expect([event.target, event.currentTarget, event.eventPhase]).toEqual([first, null, 0]);
    second.dispatch(event);
    expect(event.target).toBe(second);
  });

  it('dispatchEvent answers false when a handler prevented the default, and dispatch answers the event', () => {
    const { el, mount } = world();
    const button = el('button');
    mount(button);
    button.addEventListener('keydown', (e) => {
      if (e.key === 'x') e.preventDefault();
    });
    expect(button.dispatchEvent(new FakeEvent('keydown', { key: 'x' }))).toBe(false);
    expect(button.dispatchEvent(new FakeEvent('keydown', { key: 'y' }))).toBe(true);
    const event = new FakeEvent('keydown', { key: 'z' });
    expect(button.dispatch(event)).toBe(event);
  });

  it('a target an earlier test gave an event is kept when it lies inside the node dispatched on, and refused when not', () => {
    const { el, mount } = world();
    const frame = el('div', { id: 'frame' });
    const stage = el('div', { id: 'stage' }, frame);
    const other = el('div', { id: 'other' });
    mount(stage, other);
    const seen: (FakeTarget | null)[] = [];
    stage.addEventListener('click', (e) => {
      seen.push(e.target);
    });
    stage.dispatch(Object.assign(new FakeEvent('click'), { target: frame }));
    stage.dispatch(new FakeEvent('click'));
    expect(seen).toEqual([frame, stage]);
    expect(() => stage.dispatch(Object.assign(new FakeEvent('click'), { target: other }))).toThrow(/inside/);
  });

  it('an event on a tree that is not in the page does not reach the document or the window', () => {
    const { win, doc, el } = world();
    const inner = el('button');
    const detached = el('div', {}, inner);
    let reached = 0;
    const count = (): void => {
      reached += 1;
    };
    doc.addEventListener('click', count);
    win.addEventListener('click', count);
    detached.addEventListener('click', count);
    inner.click();
    expect(reached).toBe(1);
  });

  it('the document and the window take listeners that receive the event, remove them, and count them', () => {
    const { win, doc, el, mount, name } = world();
    const button = el('button', { id: 'press' });
    mount(button);
    const targets: string[] = [];
    const onDocument = (e: FakeEvent): void => {
      targets.push(`document ${name(e.target)}`);
    };
    const onWindow = (e: FakeEvent): void => {
      targets.push(`window ${name(e.target)}`);
    };
    doc.addEventListener('pointerdown', onDocument);
    win.addEventListener('pointerdown', onWindow);
    expect([doc.listening('pointerdown'), win.listening('pointerdown')]).toEqual([1, 1]);
    button.dispatch(new FakePointerEvent('pointerdown', 5, 6));
    doc.removeEventListener('pointerdown', onDocument);
    win.removeEventListener('pointerdown', onWindow);
    button.dispatch(new FakePointerEvent('pointerdown', 5, 6));
    expect(targets).toEqual(['document press', 'window press']);
    expect([doc.listening('pointerdown'), win.listening('pointerdown')]).toEqual([0, 0]);
  });

  it('the pointer event of a splitter carries its position and bubbles to the document', () => {
    const { doc, el, mount } = world();
    const bar = el('div');
    mount(bar);
    const seen: number[] = [];
    doc.addEventListener('pointermove', (e) => {
      seen.push(e.clientX, e.clientY);
    });
    bar.dispatch(new FakePointerEvent('pointermove', 40, 50));
    expect(seen).toEqual([40, 50]);
  });

  it('the portal’s window takes events from its document’s elements too', () => {
    const win = new FakeWindow();
    const button = win.document.createElement('button');
    win.document.body.append(button);
    const seen: string[] = [];
    win.addEventListener('keydown', (e) => {
      seen.push(e.key);
    });
    button.dispatch(new FakeEvent('keydown', { key: 'Escape' }));
    expect(seen).toEqual(['Escape']);
  });
});

describe('a user’s click, press and context menu', () => {
  it('click does nothing on a disabled control, nor inside a disabled fieldset, but runs on the legend’s controls', () => {
    const { el, mount } = world();
    const alone = el('button', { disabled: '' });
    const inside = el('button');
    const legendBtn = el('button');
    const set = el('fieldset', { disabled: '' }, el('legend', {}, legendBtn), inside);
    mount(alone, set);
    const seen: string[] = [];
    alone.addEventListener('click', () => seen.push('alone'));
    inside.addEventListener('click', () => seen.push('inside'));
    legendBtn.addEventListener('click', () => seen.push('legend'));
    alone.click();
    inside.click();
    legendBtn.click();
    expect(seen).toEqual(['legend']);
  });

  it('click refuses an element a user cannot reach because it, or something above it, is inert', () => {
    const { el, mount } = world();
    const button = el('button', { id: 'behind' });
    const panel = el('div', { inert: '' }, button);
    mount(panel);
    let clicked = 0;
    button.addEventListener('click', () => {
      clicked += 1;
    });
    expect(() => {
      button.click();
    }).toThrow(/inert/);
    expect(clicked).toBe(0);
    panel.inert = false;
    button.click();
    expect(clicked).toBe(1);
  });

  it('pointerClick presses down, lets go and clicks, in the order a mouse does, at the element', () => {
    const { doc, el, mount, name } = world();
    const button = el('button', { id: 'b' });
    mount(button);
    const seen: string[] = [];
    for (const type of ['pointerdown', 'mousedown', 'pointerup', 'mouseup', 'click']) {
      doc.addEventListener(type, (e) => {
        seen.push(`${e.type}:${name(e.target)}`);
      });
    }
    const click = button.pointerClick();
    expect(seen).toEqual(['pointerdown:b', 'mousedown:b', 'pointerup:b', 'mouseup:b', 'click:b']);
    expect(click.type).toBe('click');
  });

  it('pointerClick refuses what a user could not press: hidden, not in the page, or inert', () => {
    const { el, mount } = world();
    const hidden = el('button', { hidden: '' });
    const loose = el('button');
    const behind = el('div', { inert: '' }, el('button'));
    mount(hidden, behind);
    expect(() => hidden.pointerClick()).toThrow(/hidden/);
    expect(() => loose.pointerClick()).toThrow(/not in the page/);
    expect(() => behind.children[0]?.pointerClick()).toThrow(/inert/);
  });

  it('contextMenu fires a bubbling, cancelable contextmenu with the position and the secondary button', () => {
    const { doc, el, mount } = world();
    const row = el('div', { id: 'row', class: 'c-session' });
    const title = el('span', { id: 'title' });
    row.append(title);
    mount(row);
    const seen: string[] = [];
    doc.addEventListener('contextmenu', (e) => {
      const hit = (e.target as FakeElement).closest('.c-session');
      seen.push(`${hit?.id ?? '-'} ${String(e.clientX)},${String(e.clientY)} button ${String(e.button)}`);
      e.preventDefault();
    });
    const event = title.contextMenu({ clientX: 12, clientY: 34 });
    expect(seen).toEqual(['row 12,34 button 2']);
    expect(event.defaultPrevented).toBe(true);
  });
});

describe('closest, matches, querySelector and querySelectorAll match as the standard says', () => {
  const tree = (): ReturnType<typeof world> & {
    readonly shell: AppElement;
    readonly row: AppElement;
    readonly more: AppElement;
    readonly glyph: AppElement;
  } => {
    const w = world();
    const glyph = w.el('span', { id: 'glyph', class: 'g' });
    const more = w.el(
      'button',
      { id: 'more', class: 'c-session__more x', 'data-act': 'more', 'data-id': 'c1', 'aria-expanded': 'false' },
      glyph,
    );
    const main = w.el('button', { id: 'main', 'data-act': 'open-chat', 'data-id': 'c1', disabled: '' });
    const row = w.el('div', { id: 'row', class: 'c-session is-active', 'data-id': 'c1' }, main, more);
    const list = w.el('div', { id: 'list', class: 'c-sessions' }, row);
    const shell = w.el('section', { id: 'shell', class: 'c-console' }, list);
    w.mount(shell);
    return { ...w, shell, row, more, glyph };
  };

  it('closest starts at the element itself and climbs through the ancestors', () => {
    const { glyph, more, row } = tree();
    expect(glyph.closest('.g')).toBe(glyph);
    expect(glyph.closest('button')).toBe(more);
    expect(glyph.closest('[data-act]')).toBe(more);
    expect(glyph.closest('.c-session')).toBe(row);
    expect(glyph.closest('[data-id="c1"]')).toBe(more);
    expect(glyph.closest('#list')?.id).toBe('list');
    expect(glyph.closest('table')).toBeNull();
  });

  it('closest still answers [hidden] with the nearest hidden ancestor, as before', () => {
    const { glyph, row } = tree();
    expect(glyph.closest('[hidden]')).toBeNull();
    row.hidden = true;
    expect(glyph.closest('[hidden]')).toBe(row);
  });

  it('matches a compound selector only when every part holds', () => {
    const { more } = tree();
    expect(more.matches('button.c-session__more[aria-expanded="false"]')).toBe(true);
    expect(more.matches('button.c-session__more[aria-expanded="true"]')).toBe(false);
    expect(more.matches('a.c-session__more')).toBe(false);
    expect(more.matches('.c-session__more.x#more')).toBe(true);
    expect(more.matches('*')).toBe(true);
  });

  it('descendant and child combinators look at the real parents, and sibling combinators at the real siblings', () => {
    const { glyph, more, row } = tree();
    expect(glyph.matches('.c-session span')).toBe(true);
    expect(glyph.matches('.c-session > span')).toBe(false);
    expect(glyph.matches('button > span')).toBe(true);
    expect(more.matches('#main + button')).toBe(true);
    expect(more.matches('#main ~ .x')).toBe(true);
    expect(more.matches('#more + button')).toBe(false);
    expect(row.matches('section > div div')).toBe(true);
  });

  it('a selector list matches an element that fits any of its selectors', () => {
    const { glyph, more } = tree();
    expect(glyph.closest('table, [data-act]')).toBe(more);
    expect(more.matches('table, .x')).toBe(true);
  });

  it('querySelectorAll gives the matches below the element, in document order and once each, never the element', () => {
    const { shell, row } = tree();
    expect(ids(shell.querySelectorAll('div, button, span'))).toEqual(['list', 'row', 'main', 'more', 'glyph']);
    expect(ids(shell.querySelectorAll('[data-id]'))).toEqual(['row', 'main', 'more']);
    expect(ids(row.querySelectorAll('div'))).toEqual([]);
    expect(shell.querySelector('section')).toBeNull();
    expect(shell.querySelector('button')?.id).toBe('main');
    expect(shell.querySelector('#nothing')).toBeNull();
  });

  it('a selector below an element is matched against the whole tree, ancestors outside the element included', () => {
    const { shell, row, glyph } = tree();
    expect(ids(row.querySelectorAll('.c-console .g'))).toEqual(['glyph']);
    expect(ids(row.querySelectorAll('#shell > #list #glyph'))).toEqual(['glyph']);
    expect(row.querySelector('.c-sessions button')?.id).toBe('main');
    // :scope is the element asked, so only what lies below it can be matched through it.
    expect(ids(row.querySelectorAll(':scope > button'))).toEqual(['main', 'more']);
    expect(ids(shell.querySelectorAll(':scope > button'))).toEqual([]);
    expect(glyph.matches(':scope')).toBe(true);
  });

  it('the document queries its whole tree, and a detached tree answers for itself only', () => {
    const { doc, el, shell } = tree();
    expect(doc.querySelector('#glyph')?.id).toBe('glyph');
    expect(doc.querySelectorAll('button')).toHaveLength(2);
    const loose = el('div', {}, el('b', { id: 'bold' }));
    expect(loose.querySelector('#bold')?.id).toBe('bold');
    expect(doc.querySelector('#bold')).toBeNull();
    expect(shell.isConnected).toBe(true);
  });

  it('attribute selectors: presence, the six operators, quotes and the i flag', () => {
    const { shell } = tree();
    const hits = (selector: string): string[] => ids(shell.querySelectorAll(selector));
    expect(hits('[data-act]')).toEqual(['main', 'more']);
    expect(hits('[data-act=more]')).toEqual(['more']);
    expect(hits('[data-act="open-chat"]')).toEqual(['main']);
    expect(hits("[data-act='more']")).toEqual(['more']);
    expect(hits('[class~="x"]')).toEqual(['more']);
    expect(hits('[data-act|="open"]')).toEqual(['main']);
    expect(hits('[data-act^="op"]')).toEqual(['main']);
    expect(hits('[data-act$="re"]')).toEqual(['more']);
    expect(hits('[data-act*="hat"]')).toEqual(['main']);
    expect(hits('[data-act="MORE"]')).toEqual([]);
    expect(hits('[data-act="MORE" i]')).toEqual(['more']);
    expect(hits('[DATA-ACT=more]')).toEqual(['more']);
  });

  it('an unquoted attribute value must be an identifier, so [data-n=1] is the SyntaxError a browser throws', () => {
    const { shell } = tree();
    expect(failureOf(() => shell.querySelector('[data-n=1]'))).toBe('SyntaxError');
    expect(shell.querySelector('[data-n="1"]')).toBeNull();
  });

  it('the type attribute’s value is matched without regard to case, any other’s with it', () => {
    const { el, mount, doc } = world();
    const field = el('input', { type: 'text', title: 'Name' });
    mount(field);
    expect(doc.querySelector('[type=TEXT]')).toBe(field);
    expect(doc.querySelector('[title=name]')).toBeNull();
  });

  it('tag names match without regard to case in HTML and with it in SVG', () => {
    const { doc, el, mount } = world();
    const button = el('button');
    const gradient = doc.createElementNS(SVG, 'linearGradient');
    mount(button);
    button.append(gradient);
    expect(doc.querySelector('BUTTON')).toBe(button);
    expect(doc.querySelector('linearGradient')).toBe(gradient);
    expect(doc.querySelector('lineargradient')).toBeNull();
  });

  it('pseudo-classes: :not, :is, :where, :disabled, :enabled, :checked, positions, :empty, :focus, :root', () => {
    const { doc, el, mount } = world();
    const a = el('button', { id: 'a' });
    const b = el('button', { id: 'b', disabled: '' });
    const c = el('input', { id: 'c', type: 'checkbox' });
    const d = el('div', { id: 'd' });
    const e = el('a', { id: 'e', href: '#x' }, 'text');
    mount(a, b, c, d, e);
    c.checked = true;
    a.focus();
    const hits = (selector: string): string[] => ids(doc.querySelectorAll(selector));
    expect(hits('button:not([disabled])')).toEqual(['a']);
    expect(hits('button:not([disabled]), input, a[href]')).toEqual(['a', 'c', 'e']);
    expect(hits(':not(button, input, a)')).toContain('d');
    expect(hits(':is(#a, #b)')).toEqual(['a', 'b']);
    expect(hits(':where(#c, #d)')).toEqual(['c', 'd']);
    expect(hits('button:disabled')).toEqual(['b']);
    expect(hits('button:enabled')).toEqual(['a']);
    expect(hits('input:checked')).toEqual(['c']);
    expect(hits('body > :first-child')).toEqual(['a']);
    expect(hits('body > :last-child')).toEqual(['e']);
    expect(hits('#d:empty')).toEqual(['d']);
    expect(hits('#e:empty')).toEqual([]);
    expect(hits(':focus')).toEqual(['a']);
    expect(doc.querySelectorAll('body:focus-within')).toEqual([doc.body]);
    expect(doc.querySelectorAll('div:focus-within')).toEqual([]);
    expect(doc.documentElement.matches(':root')).toBe(true);
    expect(a.matches(':root')).toBe(false);
  });

  it('getElementsByTagName and getElementsByClassName list descendants in document order', () => {
    const { shell } = tree();
    expect(ids(shell.getElementsByTagName('BUTTON'))).toEqual(['main', 'more']);
    expect(ids(shell.getElementsByClassName('c-session is-active'))).toEqual(['row']);
    expect(ids(shell.getElementsByTagName('*'))).toEqual(['list', 'row', 'main', 'more', 'glyph']);
  });

  it.each([
    [':hover'],
    [':active'],
    ['a:visited'],
    ['li:nth-child(2n+1)'],
    ['li:nth-of-type(2)'],
    ['div:has(a)'],
    ['p:lang(en)'],
    ['input:focus-visible'],
    ['p::before'],
    ['svg|a'],
    ['div:unknown-thing'],
  ])('a selector the fake does not know, %s, is an error that says so, not an empty answer', (selector) => {
    const { doc } = world();
    expect(() => doc.querySelectorAll(selector)).toThrow(/does not support the selector/);
    expect(() => doc.body.closest(selector)).toThrow(/does not support the selector/);
    expect(() => doc.body.matches(selector)).toThrow(/does not support the selector/);
  });

  it.each([
    [''],
    ['  '],
    ['div >'],
    ['> div'],
    ['[a'],
    ['.'],
    ['#'],
    ['a,'],
    [',a'],
    ['[a=]'],
    ['1a'],
    ['.1a'],
    ['a b >'],
  ])('the invalid selector %j is a SyntaxError, as in a browser', (selector) => {
    const { doc } = world();
    expect(failureOf(() => doc.querySelector(selector))).toBe('SyntaxError');
  });
});

describe('the tree', () => {
  it('contains is true for the node itself and its descendants, false for ancestors, siblings, null and strangers', () => {
    const { doc, el, mount } = world();
    const child = el('i');
    const parent = el('div', {}, child, 'words');
    const sibling = el('div');
    mount(parent, sibling);
    const text = parent.childNodes[1];
    expect([parent.contains(parent), parent.contains(child), child.contains(parent), parent.contains(sibling)]).toEqual(
      [true, true, false, false],
    );
    expect([parent.contains(null), parent.contains(text ?? null), doc.contains(child), doc.contains(el('b'))]).toEqual([
      false,
      true,
      true,
      false,
    ]);
    expect(doc.body.contains(doc.body)).toBe(true);
  });

  it('parentElement, isConnected and the siblings follow the tree, text nodes included in the node lists only', () => {
    const { doc, el, mount } = world();
    const one = el('i', { id: 'one' });
    const two = el('i', { id: 'two' });
    const parent = el('div', {}, one, 'between', two);
    expect(parent.isConnected).toBe(false);
    mount(parent);
    expect([one.parentElement, parent.isConnected, doc.documentElement.parentElement]).toEqual([parent, true, null]);
    expect([one.nextElementSibling, two.previousElementSibling, one.previousElementSibling]).toEqual([two, one, null]);
    expect([
      one.nextSibling?.textContent,
      two.previousSibling?.textContent,
      parent.firstChild,
      parent.lastChild,
    ]).toEqual(['between', 'between', one, two]);
    expect(parent.childElementCount).toBe(2);
    const text = parent.childNodes[1];
    expect(text?.parentElement).toBe(parent);
  });

  it('appendChild, removeChild, before, after and replaceWith move nodes as the DOM does', () => {
    const { el, mount } = world();
    const a = el('i', { id: 'a' });
    const b = el('i', { id: 'b' });
    const c = el('i', { id: 'c' });
    const parent = el('div', {}, a);
    mount(parent);
    expect(parent.appendChild(b)).toBe(b);
    a.before(c);
    expect(ids(parent.children)).toEqual(['c', 'a', 'b']);
    a.after(el('i', { id: 'd' }));
    expect(ids(parent.children)).toEqual(['c', 'a', 'd', 'b']);
    a.replaceWith(el('i', { id: 'e' }));
    expect(ids(parent.children)).toEqual(['c', 'e', 'd', 'b']);
    expect(parent.removeChild(c)).toBe(c);
    expect(ids(parent.children)).toEqual(['e', 'd', 'b']);
    expect(() => parent.removeChild(c)).toThrow(/not a child/);
  });

  it('textContent = "" leaves no child, as in a browser, and any other text leaves one text node', () => {
    const { el } = world();
    const node = el('p', {}, el('b'), 'x');
    node.textContent = '';
    expect(node.childNodes).toHaveLength(0);
    node.textContent = 'hi';
    expect(node.childNodes).toHaveLength(1);
  });

  it('innerHTML is not a parser here: reading or writing words throws, and "" clears', () => {
    const { el } = world();
    const node = el('div', {}, el('b'));
    expect(() => node.innerHTML).toThrow(/markup/);
    expect(() => {
      node.innerHTML = '<b>x</b>';
    }).toThrow(/markup/);
    expect(() => {
      node.insertAdjacentHTML('beforeend', '<b>x</b>');
    }).toThrow(/markup/);
    node.innerHTML = '';
    expect(node.childNodes).toHaveLength(0);
  });
});

describe('attributes, properties and the class list', () => {
  it('dataset turns data-a-b into aB, both ways, as the DOM does', () => {
    const { el } = world();
    const node = el('div', { 'data-chat-id': 'c1', 'data-x': '1' });
    expect(node.dataset.chatId).toBe('c1');
    expect(node.dataset.x).toBe('1');
    expect(node.dataset.missing).toBeUndefined();
    node.dataset.lastSeenAt = 'noon';
    expect(node.getAttribute('data-last-seen-at')).toBe('noon');
    node.dataset.count = 3 as unknown as string;
    expect(node.getAttribute('data-count')).toBe('3');
    expect(Object.keys(node.dataset)).toEqual(['chatId', 'x', 'lastSeenAt', 'count']);
    expect('chatId' in node.dataset).toBe(true);
    expect('nope' in node.dataset).toBe(false);
    delete node.dataset.x;
    expect(node.hasAttribute('data-x')).toBe(false);
    node.dataset.Upper = 'u';
    expect(node.getAttribute('data--upper')).toBe('u');
  });

  it('dataset refuses a name with a hyphen before a lower-case letter, and does not see the dashed name', () => {
    const { el } = world();
    const node = el('div', { 'data-a-b': '1' });
    expect(
      failureOf(() => {
        node.dataset['a-b'] = 'x';
      }),
    ).toBe('SyntaxError');
    expect(node.dataset['a-b']).toBeUndefined();
    expect(node.dataset.aB).toBe('1');
  });

  it('setAttribute lowercases the name of an HTML element and keeps the case of an SVG one; values become strings', () => {
    const { doc, el } = world();
    const div = el('div');
    div.setAttribute('TabIndex', '4');
    expect(div.getAttribute('tabindex')).toBe('4');
    expect(div.hasAttribute('TABINDEX')).toBe(true);
    div.setAttribute('data-n', 5);
    expect(div.getAttribute('data-n')).toBe('5');
    const svg = doc.createElementNS(SVG, 'svg');
    svg.setAttribute('viewBox', '0 0 24 24');
    expect(svg.getAttribute('viewBox')).toBe('0 0 24 24');
    expect(svg.getAttribute('viewbox')).toBeNull();
    expect(svg.getAttributeNames()).toEqual(['viewBox']);
  });

  it('hasAttribute, toggleAttribute and getAttributeNames, in the order the attributes were set', () => {
    const { el } = world();
    const node = el('div', { b: '1', a: '2' });
    expect(node.getAttributeNames()).toEqual(['b', 'a']);
    expect(node.toggleAttribute('hidden')).toBe(true);
    expect([node.hidden, node.getAttribute('hidden')]).toEqual([true, '']);
    expect(node.toggleAttribute('hidden')).toBe(false);
    expect(node.toggleAttribute('data-x', true)).toBe(true);
    expect(node.toggleAttribute('data-x', true)).toBe(true);
    expect(node.hasAttribute('data-x')).toBe(true);
    node.setAttribute('b', '9');
    expect(node.getAttributeNames()).toEqual(['b', 'a', 'data-x']);
  });

  it('id, title, name, placeholder, hidden, disabled and inert reflect their attributes both ways', () => {
    const { el } = world();
    const node = el('button');
    node.id = 'x';
    node.title = 'Tip';
    node.name = 'n';
    node.placeholder = 'p';
    node.hidden = true;
    node.disabled = true;
    node.inert = true;
    expect(node.getAttributeNames()).toEqual(['id', 'title', 'name', 'placeholder', 'hidden', 'disabled', 'inert']);
    node.setAttribute('title', 'Other');
    node.removeAttribute('inert');
    expect([node.title, node.inert]).toEqual(['Other', false]);
    expect(node.matches('#x[title="Other"][hidden][disabled]:not([inert])')).toBe(true);
  });

  it('tabIndex is 0 for a control, -1 for a plain element, and what the attribute says when it is a whole number', () => {
    const { el } = world();
    expect([el('button').tabIndex, el('div').tabIndex, el('a', { href: '#' }).tabIndex, el('a').tabIndex]).toEqual([
      0, -1, 0, -1,
    ]);
    const node = el('div', { tabindex: '3' });
    expect(node.tabIndex).toBe(3);
    node.tabIndex = -1;
    expect(node.getAttribute('tabindex')).toBe('-1');
    node.setAttribute('tabindex', 'soon');
    expect(node.tabIndex).toBe(-1);
  });

  it('classList adds, removes, toggles and replaces tokens in order and writes the class attribute tidily', () => {
    const { el } = world();
    const node = el('div', { class: 'a  b a' });
    node.classList.add('c', 'd');
    expect(node.className).toBe('a b c d');
    node.classList.remove('b', 'zzz');
    expect(node.className).toBe('a c d');
    expect(node.classList.toggle('c', true)).toBe(true);
    expect(node.className).toBe('a c d');
    expect(node.classList.toggle('c')).toBe(false);
    expect(node.classList.toggle('c')).toBe(true);
    expect(node.className).toBe('a d c');
    expect(node.classList.toggle('d', false)).toBe(false);
    expect(node.classList.replace('a', 'z')).toBe(true);
    expect(node.classList.replace('nothing', 'q')).toBe(false);
    expect([node.className, node.classList.length, node.classList.item(1), node.classList.item(9)]).toEqual([
      'z c',
      2,
      'c',
      null,
    ]);
    expect(node.classList.value).toBe('z c');
    expect([node.classList.contains('z'), node.classList.contains('a')]).toEqual([true, false]);
  });

  it('classList refuses an empty token and a token with a space, as the DOM does', () => {
    const { el } = world();
    const node = el('div');
    expect(
      failureOf(() => {
        node.classList.add('');
      }),
    ).toBe('SyntaxError');
    expect(
      failureOf(() => {
        node.classList.add('a b');
      }),
    ).toBe('InvalidCharacterError');
    expect(node.classList.contains('a b')).toBe(false);
  });
});

describe('createElementNS and the icons', () => {
  it('makes an SVG element whose case is kept, which is not an HTMLElement and is an SVGElement', () => {
    const { doc } = world();
    const svg = doc.createElementNS(SVG, 'svg');
    const path = doc.createElementNS(SVG, 'path');
    svg.append(path);
    expect([svg.namespaceURI, svg.tagName, svg.localName, svg.children[0]]).toEqual([SVG, 'svg', 'svg', path]);
    const kinds = FAKE_ELEMENT_KINDS as Readonly<Record<string, new () => unknown>>;
    const is = (kind: string, node: unknown): boolean => node instanceof (kinds[kind] ?? Object);
    expect([is('HTMLElement', svg), is('SVGElement', svg), is('Element', svg)]).toEqual([false, true, true]);
    const div = doc.createElement('div');
    expect([is('HTMLElement', div), is('SVGElement', div), is('Element', div)]).toEqual([true, false, true]);
    expect([div.namespaceURI, div.tagName, div.localName]).toEqual([HTML, 'DIV', 'div']);
  });

  it('an SVG element’s className is an object a page cannot assign to, as in a browser; classList and class work', () => {
    const { doc } = world();
    const svg = doc.createElementNS(SVG, 'svg');
    expect(() => {
      svg.className = 'icon';
    }).toThrow(TypeError);
    svg.classList.add('icon', 'small');
    svg.setAttribute('aria-hidden', 'true');
    const animated = svg.className as unknown as { baseVal: string; animVal: string };
    expect([animated.baseVal, animated.animVal, svg.getAttribute('class')]).toEqual([
      'icon small',
      'icon small',
      'icon small',
    ]);
    expect(svg.matches('svg.icon[aria-hidden=true]')).toBe(true);
  });

  it('makes an HTML element for the XHTML namespace and refuses a namespace it does not know', () => {
    const { doc } = world();
    expect(doc.createElementNS(HTML, 'section').tagName).toBe('SECTION');
    expect(() => doc.createElementNS('http://www.w3.org/1998/Math/MathML', 'math')).toThrow(/namespace/);
    expect(() => doc.createElementNS(SVG, '')).toThrow(/name/);
  });

  it('the apps’ document makes app elements of an SVG too, which take listeners and are found by tag', () => {
    const { doc, mount, el } = world();
    const svg = doc.createElementNS(SVG, 'svg') as AppElement;
    const holder = el('button', {}, svg);
    mount(holder);
    let clicked = 0;
    svg.addEventListener('click', () => {
      clicked += 1;
    });
    svg.dispatch(new FakeEvent('click'));
    expect([clicked, svg.listening('click'), holder.byTag('svg')]).toEqual([1, 1, [svg]]);
  });
});

describe('focus, inert and the focus order', () => {
  it('focus fires blur and focusout on the old element, then focus and focusin on the new, each with the other as related', () => {
    const { doc, el, mount, name } = world();
    const a = el('button', { id: 'a' });
    const b = el('button', { id: 'b' });
    mount(a, b);
    const seen: string[] = [];
    for (const [node, label] of [
      [a, 'a'],
      [b, 'b'],
    ] as const) {
      for (const type of ['blur', 'focusout', 'focus', 'focusin']) {
        node.addEventListener(type, (e) => {
          seen.push(`${label} ${type} related=${name(e.relatedTarget)}`);
        });
      }
    }
    doc.addEventListener('focusin', (e) => {
      seen.push(`document focusin ${name(e.target)}`);
    });
    a.focus();
    seen.length = 0;
    b.focus();
    expect(seen).toEqual([
      'a blur related=b',
      'a focusout related=b',
      'b focus related=a',
      'b focusin related=a',
      'document focusin b',
    ]);
    expect(doc.activeElement).toBe(b);
    seen.length = 0;
    b.focus();
    expect(seen).toEqual([]);
  });

  it('records the options of a focus, and blur gives the focus up', () => {
    const { doc, el, mount } = world();
    const a = el('button');
    mount(a);
    a.focus({ preventScroll: true });
    expect([a.focusedWith, doc.activeElement]).toEqual([{ preventScroll: true }, a]);
    a.blur();
    expect(doc.activeElement).toBe(doc.body);
  });

  it('an element that cannot take focus leaves the focus where it was', () => {
    const { doc, el, mount } = world();
    const keep = el('button', { id: 'keep' });
    mount(keep);
    keep.focus();
    const cannot: [string, AppElement][] = [
      ['a div with no tabindex', el('div')],
      ['a span', el('span', { tabindex: 'soon' })],
      ['a disabled button', el('button', { disabled: '' })],
      ['a hidden button', el('button', { hidden: '' })],
      ['a link with no href', el('a')],
      ['a hidden input', el('input', { type: 'hidden' })],
    ];
    for (const [, node] of cannot) mount(node);
    for (const [what, node] of cannot) {
      node.focus();
      expect(doc.activeElement, what).toBe(keep);
    }
    el('button').focus();
    expect(doc.activeElement, 'a button not in the page').toBe(keep);
  });

  it('an element with a tabindex, a link with an href, a textarea and a control in a legend can take focus', () => {
    const { doc, el, mount } = world();
    const inLegend = el('button');
    const summary = el('summary');
    const targets = [
      el('div', { tabindex: '-1' }),
      el('div', { tabindex: '0' }),
      el('a', { href: '#' }),
      el('textarea'),
      el('select'),
      summary,
      inLegend,
    ];
    mount(...targets.slice(0, 5), el('details', {}, summary));
    mount(el('fieldset', { disabled: '' }, el('legend', {}, inLegend)));
    for (const node of targets) {
      doc.activeElement = null;
      node.focus();
      expect(doc.activeElement, node.tagName).toBe(node);
    }
  });

  it('inert takes the element and everything inside it out of focus, and out of the focus order', () => {
    const { doc, el, mount } = world();
    const inside = el('button', { id: 'inside' });
    const panel = el('div', { id: 'panel' }, inside);
    const free = el('button', { id: 'free' });
    mount(panel, free);
    panel.inert = true;
    inside.focus();
    expect(doc.activeElement).toBe(doc.body);
    expect(ids(doc.tabOrder())).toEqual(['free']);
    panel.inert = false;
    inside.focus();
    expect(doc.activeElement).toBe(inside);
    expect(ids(doc.tabOrder())).toEqual(['inside', 'free']);
  });

  it('making the focused element inert, hidden or disabled leaves nothing focused after the next frame, and removing it at once', () => {
    const { win, doc, el, mount } = world();
    const cases: ((node: AppElement) => void)[] = [
      (node) => {
        node.inert = true;
      },
      (node) => {
        node.hidden = true;
      },
      (node) => {
        node.disabled = true;
      },
      (node) => {
        node.remove();
      },
    ];
    for (const change of cases) {
      const button = el('button');
      mount(button);
      button.focus();
      expect(doc.activeElement).toBe(button);
      change(button);
      win.runFrames(16);
      expect(doc.activeElement).toBe(doc.body);
    }
  });

  it('an element a test says the stylesheet hides cannot take focus either', () => {
    const { doc, el, mount } = world();
    const a = el('button', { id: 'a' });
    const inner = el('button', { id: 'b' });
    const hidden = el('div', {}, inner);
    mount(a, hidden);
    hidden.displayNone = true;
    inner.focus();
    expect(doc.activeElement).toBe(doc.body);
    expect(ids(doc.tabOrder())).toEqual(['a']);
    hidden.displayNone = false;
    hidden.visibilityHidden = true;
    inner.focus();
    expect(doc.activeElement).toBe(doc.body);
    expect(ids(doc.tabOrder())).toEqual(['a']);
  });

  it('tabOrder lists positive tabindexes first by number, then the others in tree order, leaving out what Tab skips', () => {
    const { doc, el, mount } = world();
    mount(
      el('button', { id: 'b1' }),
      el('div', { id: 'neg', tabindex: '-1' }),
      el('input', { id: 'in' }),
      el('button', { id: 'two', tabindex: '2' }),
      el('a', { id: 'link', href: '#' }),
      el('a', { id: 'bare' }),
      el('button', { id: 'dis', disabled: '' }),
      el('input', { id: 'hid', type: 'hidden' }),
      el('div', { id: 'zero', tabindex: '0' }),
      el('button', { id: 'one', tabindex: '1' }),
      el('button', { id: 'gone', hidden: '' }),
    );
    expect(ids(doc.tabOrder())).toEqual(['one', 'two', 'b1', 'in', 'link', 'zero']);
  });

  it('Tab moves to the next element in the order and Shift+Tab to the previous; past the ends focus leaves the page', () => {
    const { doc, el, mount } = world();
    const [a, b, c] = [el('button', { id: 'a' }), el('button', { id: 'b' }), el('button', { id: 'c' })];
    mount(a, b, c);
    const at = (): string => (doc.activeElement === doc.body ? 'none' : (doc.activeElement?.id ?? 'null'));
    a.focus();
    const trail: string[] = [];
    for (const shiftKey of [false, false, false, false, true, true, true, true]) {
      doc.press('Tab', { shiftKey });
      trail.push(at());
    }
    expect(trail).toEqual(['b', 'c', 'none', 'a', 'none', 'c', 'b', 'a']);
  });

  it('a page that wraps Tab by preventing it and focusing the first element wraps; one that only focuses the first does not', () => {
    const { doc, el, mount } = world();
    const [a, b, c] = [el('button', { id: 'a' }), el('button', { id: 'b' }), el('button', { id: 'c' })];
    mount(a, b, c);
    let prevent = true;
    doc.addEventListener('keydown', (e) => {
      if (e.key === 'Tab' && !e.shiftKey && doc.activeElement === c) {
        if (prevent) e.preventDefault();
        a.focus();
      }
    });
    c.focus();
    doc.press('Tab');
    expect(doc.activeElement).toBe(a);
    // Without preventDefault the browser still moves on from the element the handler focused: to the second.
    prevent = false;
    c.focus();
    doc.press('Tab');
    expect(doc.activeElement).toBe(b);
  });

  it('Tab from an element outside the order, as a tabindex of -1, goes to the next one after it in the tree', () => {
    const { doc, el, mount } = world();
    const [a, mid, c] = [
      el('button', { id: 'a' }),
      el('div', { id: 'mid', tabindex: '-1' }),
      el('button', { id: 'c' }),
    ];
    mount(a, mid, c);
    mid.focus();
    doc.press('Tab');
    expect(doc.activeElement).toBe(c);
    mid.focus();
    doc.press('Tab', { shiftKey: true });
    expect(doc.activeElement).toBe(a);
  });

  it('press sends the key to the focused element, bubbling to the document, or to the body when nothing has focus', () => {
    const { doc, el, mount, name } = world();
    const button = el('button', { id: 'b' });
    mount(button);
    const seen: string[] = [];
    doc.addEventListener('keydown', (e) => {
      seen.push(`${e.key} shift=${String(e.shiftKey)} ctrl=${String(e.ctrlKey)} target=${name(e.target)}`);
    });
    doc.addEventListener('keyup', (e) => {
      seen.push(`up ${e.key}`);
    });
    doc.press('x');
    button.focus();
    doc.press('ArrowDown', { shiftKey: true, ctrlKey: true });
    expect(seen).toEqual([
      'x shift=false ctrl=false target=',
      'up x',
      'ArrowDown shift=true ctrl=true target=b',
      'up ArrowDown',
    ]);
  });

  it('Enter on a button, and Space (on key up), click it; on a link too; a prevented keydown does not', () => {
    const { doc, el, mount } = world();
    const button = el('button');
    const link = el('a', { href: '#' });
    mount(button, link);
    let clicks = 0;
    button.addEventListener('click', () => {
      clicks += 1;
    });
    link.addEventListener('click', (e) => {
      e.preventDefault();
      clicks += 10;
    });
    button.focus();
    doc.press('Enter');
    doc.press(' ');
    expect(clicks).toBe(2);
    link.focus();
    doc.press('Enter');
    expect(clicks).toBe(12);
    button.focus();
    const stop = (e: FakeEvent): void => {
      e.preventDefault();
    };
    button.addEventListener('keydown', stop);
    doc.press('Enter');
    expect(clicks).toBe(12);
  });
});

describe('a modal dialog', () => {
  const modal = (): ReturnType<typeof world> & {
    readonly outside: AppElement;
    readonly dialog: AppElement;
    readonly first: AppElement;
    readonly last: AppElement;
  } => {
    const w = world();
    const outside = w.el('button', { id: 'outside' });
    const first = w.el('button', { id: 'first' });
    const last = w.el('button', { id: 'last' });
    const dialog = w.el('dialog', { id: 'dialog' }, first, last);
    w.mount(outside, dialog);
    return { ...w, outside, dialog, first, last };
  };

  it('is not in the focus order or focusable until it is opened', () => {
    const { doc, dialog, first, outside } = modal();
    first.focus();
    expect(doc.activeElement).toBe(doc.body);
    expect(ids(doc.tabOrder())).toEqual(['outside']);
    outside.focus();
    expect(doc.activeElement).toBe(outside);
    expect(dialog.getAttribute('open')).toBeNull();
  });

  it('showModal takes the first focusable element in it, makes the rest of the page inert, and close gives focus back', () => {
    const { doc, dialog, first, last, outside } = modal();
    outside.focus();
    dialog.showModal();
    expect(doc.activeElement).toBe(first);
    expect(ids(doc.tabOrder())).toEqual(['first', 'last']);
    outside.focus();
    expect(doc.activeElement).toBe(first);
    last.focus();
    expect(doc.activeElement).toBe(last);
    dialog.close();
    expect(doc.activeElement).toBe(outside);
    expect(ids(doc.tabOrder())).toEqual(['outside']);
  });

  it('Tab at the last element of a modal leaves the page instead of reaching what is behind it', () => {
    const { doc, dialog, last } = modal();
    dialog.showModal();
    last.focus();
    doc.press('Tab');
    expect(doc.activeElement).toBe(doc.body);
    doc.press('Tab');
    expect(doc.activeElement?.id).toBe('first');
  });

  it('Escape fires cancel at the dialog and closes it unless cancel was prevented; close fires after', () => {
    const { doc, dialog, outside } = modal();
    const seen: string[] = [];
    dialog.addEventListener('cancel', (e) => {
      seen.push(`cancel bubbles=${String(e.bubbles)} cancelable=${String(e.cancelable)}`);
    });
    dialog.addEventListener('close', () => {
      seen.push('close');
    });
    outside.focus();
    // The person's click that opened it, and again between the two Escapes: a cancel is cancelable only after one.
    doc.activate();
    dialog.showModal();
    let keep = true;
    dialog.addEventListener('cancel', (e) => {
      if (keep) e.preventDefault();
    });
    doc.press('Escape');
    expect(dialog.getAttribute('open')).toBe('');
    keep = false;
    doc.activate();
    doc.press('Escape');
    expect(dialog.getAttribute('open')).toBeNull();
    expect(seen).toEqual(['cancel bubbles=false cancelable=true', 'cancel bubbles=false cancelable=true']);
    doc.runTasks();
    expect(seen).toEqual(['cancel bubbles=false cancelable=true', 'cancel bubbles=false cancelable=true', 'close']);
    expect(doc.activeElement).toBe(outside);
  });

  it('a second modal blocks the first, and a dialog taken out of the page no longer blocks anything', () => {
    const { doc, el, mount, dialog, outside } = modal();
    const other = el('dialog', {}, el('button', { id: 'other-button' }));
    mount(other);
    dialog.showModal();
    other.showModal();
    expect(ids(doc.tabOrder())).toEqual(['other-button']);
    other.remove();
    expect(ids(doc.tabOrder())).toEqual(['first', 'last']);
    dialog.remove();
    expect(ids(doc.tabOrder())).toEqual(['outside']);
    outside.focus();
    expect(doc.activeElement).toBe(outside);
  });

  it('shown twice it is left as it is, and out of the page it is an InvalidStateError; the fake counts its modal shows', () => {
    const { el, dialog } = modal();
    dialog.showModal();
    dialog.showModal();
    expect(() => {
      el('dialog').showModal();
    }).toThrow(/not in the page/);
    expect(
      failureOf(() => {
        el('dialog').showModal();
      }),
    ).toBe('InvalidStateError');
    expect(dialog.modalShows).toBe(1);
  });
});

describe('typing, Enter and forms', () => {
  it('typed characters go into the focused text control at the caret, with a bubbling input event that cannot be cancelled', () => {
    const { doc, el, mount } = world();
    const box = el('textarea');
    mount(box);
    const seen: string[] = [];
    doc.addEventListener('input', (e) => {
      seen.push(`${e.type} bubbles=${String(e.bubbles)} cancelable=${String(e.cancelable)}`);
    });
    box.focus();
    doc.press('h');
    doc.press('i');
    expect([box.value, box.selectionStart, box.selectionEnd]).toEqual(['hi', 2, 2]);
    doc.press('Backspace');
    expect(box.value).toBe('h');
    expect(seen).toHaveLength(3);
    expect(seen[0]).toBe('input bubbles=true cancelable=false');
  });

  it('a prevented keydown types nothing; a modifier chord types nothing and says so; a read-only control takes nothing', () => {
    const { doc, el, mount } = world();
    const box = el('input', { type: 'text' });
    const locked = el('input', { type: 'text', readonly: '' });
    mount(box, locked);
    box.focus();
    // A shortcut is the browser's (select all), which this does not do: the error says so (second review, N7).
    expect(() => doc.press('a', { ctrlKey: true })).toThrow(/shortcut/);
    expect(box.value).toBe('');
    box.addEventListener('keydown', (e) => {
      e.preventDefault();
    });
    doc.press('b');
    expect(box.value).toBe('');
    locked.focus();
    doc.press('c');
    expect(locked.value).toBe('');
  });

  it('Enter makes a line in a textarea, Shift+Enter too, unless the page prevents Enter, as a composer does', () => {
    const { doc, el, mount } = world();
    const box = el('textarea');
    mount(box);
    const sent: string[] = [];
    box.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.shiftKey && !e.isComposing) {
        e.preventDefault();
        sent.push(box.value);
      }
    });
    box.focus();
    doc.press('a');
    doc.press('Enter', { shiftKey: true });
    doc.press('b');
    expect(box.value).toBe('a\nb');
    doc.press('Enter');
    expect([box.value, sent]).toEqual(['a\nb', ['a\nb']]);
    box.dispatch(new FakeEvent('keydown', { key: 'Enter', isComposing: true }));
    expect(sent).toHaveLength(1);
  });

  it('typing stops at the maxlength attribute, and setting value moves the caret to the end; select() selects it all', () => {
    const { doc, el, mount } = world();
    const box = el('input', { type: 'text', maxlength: '3' });
    mount(box);
    box.value = 'ab';
    expect([box.selectionStart, box.selectionEnd]).toEqual([2, 2]);
    box.focus();
    doc.press('c');
    doc.press('d');
    expect(box.value).toBe('abc');
    box.select();
    expect([box.selectionStart, box.selectionEnd]).toEqual([0, 3]);
    doc.press('x');
    expect(box.value).toBe('x');
    box.setSelectionRange(0, 0);
    doc.press('y');
    expect(box.value).toBe('yx');
    expect(() => {
      el('div').select();
    }).toThrow(TypeError);
  });

  it('a button in a form with no type submits it; type=button does not; a prevented click does not', () => {
    const { doc, el, mount } = world();
    const submit = el('button', { id: 'go' });
    const plain = el('button', { type: 'button' });
    const form = el('form', {}, submit, plain);
    mount(form);
    const seen: string[] = [];
    form.addEventListener('submit', (e) => {
      seen.push(`submit ${e.submitter?.id ?? '-'} bubbles=${String(e.bubbles)}`);
      e.preventDefault();
    });
    submit.click();
    plain.click();
    expect(seen).toEqual(['submit go bubbles=true']);
    submit.addEventListener('click', (e) => {
      e.preventDefault();
    });
    submit.click();
    expect(seen).toHaveLength(1);
    expect(doc.navigations).toEqual([]);
  });

  it('a submit that no handler prevents is an error, since the page would reload; nothing is recorded as a navigation', () => {
    const { doc, el, mount } = world();
    const form = el('form', { action: '/save' }, el('button'));
    mount(form);
    expect(() => {
      form.children[0]?.click();
    }).toThrow(/would reload the page/);
    expect(doc.navigations).toEqual([]);
  });

  it('requestSubmit fires submit with the submitter and does not leave when prevented', () => {
    const { el, mount } = world();
    const button = el('button');
    const form = el('form', {}, button);
    mount(form);
    const seen: (FakeElement | null | undefined)[] = [];
    form.addEventListener('submit', (e) => {
      seen.push(e.submitter);
      e.preventDefault();
    });
    form.requestSubmit(button);
    form.requestSubmit();
    expect(seen).toEqual([button, null]);
  });

  it('Enter in a text field submits through the form’s first submit button, unless it is disabled or there is none and several fields', () => {
    const { doc, el, mount } = world();
    const field = el('input', { type: 'text' });
    const go = el('button', { id: 'go' });
    const form = el('form', {}, field, go);
    mount(form);
    const seen: string[] = [];
    go.addEventListener('click', () => {
      seen.push('click');
    });
    form.addEventListener('submit', (e) => {
      seen.push('submit');
      e.preventDefault();
    });
    field.focus();
    doc.press('Enter');
    expect(seen).toEqual(['click', 'submit']);
    go.disabled = true;
    doc.press('Enter');
    expect(seen).toHaveLength(2);
    go.remove();
    doc.press('Enter');
    expect(seen).toEqual(['click', 'submit', 'submit']);
    form.append(el('input', { type: 'text' }));
    doc.press('Enter');
    expect(seen).toHaveLength(3);
  });

  it('a click on a checkbox toggles it before its listeners run and fires input and change after; a prevented one is undone', () => {
    const { el, mount } = world();
    const box = el('input', { type: 'checkbox' });
    mount(box);
    const seen: string[] = [];
    box.addEventListener('click', () => {
      seen.push(`click checked=${String(box.checked)}`);
    });
    box.addEventListener('input', () => {
      seen.push('input');
    });
    box.addEventListener('change', () => {
      seen.push('change');
    });
    box.click();
    expect(seen).toEqual(['click checked=true', 'input', 'change']);
    seen.length = 0;
    box.addEventListener('click', (e) => {
      e.preventDefault();
    });
    box.click();
    expect([seen, box.checked]).toEqual([['click checked=false'], true]);
  });

  it('a click on a radio button is refused, as the fake does not group radios', () => {
    const { el, mount } = world();
    const radio = el('input', { type: 'radio' });
    mount(radio);
    expect(() => {
      radio.click();
    }).toThrow(/radio/);
  });

  it('a click on a link nobody prevents leaves the page and is recorded with its target; one that is prevented does not', () => {
    const { doc, el, mount } = world();
    const link = el('a', { href: 'https://example.test/a', target: '_blank' }, el('span', { id: 'inner' }));
    const bare = el('a');
    mount(link, bare);
    link.children[0]?.click();
    bare.click();
    expect(doc.navigations).toEqual([{ kind: 'link', href: 'https://example.test/a', target: '_blank' }]);
    link.addEventListener('click', (e) => {
      e.preventDefault();
    });
    link.click();
    expect(doc.navigations).toHaveLength(1);
  });

  it('ContextMenu and Shift+F10 fire a contextmenu at the focused element, which a page can prevent', () => {
    const { doc, el, mount } = world();
    const row = el('button');
    mount(row);
    let menus = 0;
    row.addEventListener('contextmenu', (e) => {
      menus += 1;
      e.preventDefault();
    });
    row.focus();
    doc.press('ContextMenu');
    doc.press('F10', { shiftKey: true });
    doc.press('F10');
    expect(menus).toBe(2);
  });
});

describe('boxes, scroll and style', () => {
  it('getBoundingClientRect answers every field of a rectangle from the box a test gave, zeros before one is given', () => {
    const { el, mount } = world();
    const node = el('div');
    mount(node);
    expect(node.getBoundingClientRect()).toMatchObject({
      x: 0,
      y: 0,
      width: 0,
      height: 0,
      top: 0,
      left: 0,
      right: 0,
      bottom: 0,
    });
    node.rect = { width: 300, height: 200 };
    expect(node.getBoundingClientRect()).toMatchObject({
      x: 0,
      y: 0,
      width: 300,
      height: 200,
      right: 300,
      bottom: 200,
    });
    node.rect = { left: 40, top: 10, width: 300, height: 200 };
    expect(node.getBoundingClientRect()).toMatchObject({ x: 40, y: 10, left: 40, top: 10, right: 340, bottom: 210 });
    node.rect = { x: 5, y: 6, width: 1, height: 2 };
    expect(node.getBoundingClientRect()).toMatchObject({ left: 5, top: 6, right: 6, bottom: 8 });
  });

  it('refuses a box with a missing or negative size', () => {
    const { el } = world();
    const node = el('div');
    node.rect = { width: -1, height: 2 };
    expect(() => node.getBoundingClientRect()).toThrow(/size/);
  });

  it('offsetParent is null for an element that is hidden, out of the page or sets display: none; offsetWidth and offsetHeight are the test’s', () => {
    const { el, mount } = world();
    const node = el('button');
    const hider = el('div', {}, node);
    expect(node.offsetParent).toBeNull();
    mount(hider);
    expect(node.offsetParent).not.toBeNull();
    hider.hidden = true;
    expect(node.offsetParent).toBeNull();
    hider.hidden = false;
    node.displayNone = true;
    expect(node.offsetParent).toBeNull();
    node.offsetWidth = 120;
    node.offsetHeight = 30;
    expect([node.offsetWidth, node.offsetHeight]).toEqual([120, 30]);
  });

  it('scroll metrics are the test’s, and scrollTo sets the position', () => {
    const { el } = world();
    const node = el('div');
    Object.assign(node, { scrollHeight: 1000, clientHeight: 400, scrollWidth: 800, clientWidth: 300 });
    node.scrollTo({ top: 600, left: 5 });
    expect([node.scrollTop, node.scrollLeft]).toEqual([600, 5]);
    node.scrollTo(7, 9);
    expect([node.scrollLeft, node.scrollTop]).toEqual([7, 9]);
  });

  it('style.setProperty is readable for any property, by name and by the properties that exist, and removable', () => {
    const { el } = world();
    const node = el('div');
    node.style.setProperty('height', '140px');
    node.style.setProperty('width', '90%');
    node.style.setProperty('left', '8px');
    node.style.setProperty('top', '2px');
    node.style.setProperty('--om-x', '1');
    node.style.setProperty('Min-Height', '10px');
    expect([node.style.height, node.style.width, node.style.left, node.style.top]).toEqual([
      '140px',
      '90%',
      '8px',
      '2px',
    ]);
    expect([node.style.getPropertyValue('width'), node.style.getPropertyValue('--om-x')]).toEqual(['90%', '1']);
    expect(node.style.getPropertyValue('min-height')).toBe('10px');
    expect(node.style.heights).toEqual(['140px']);
    node.style.height = 'auto';
    expect([node.style.getPropertyValue('height'), node.style.heights]).toEqual(['auto', ['140px', 'auto']]);
    expect(node.style.removeProperty('width')).toBe('90%');
    expect(node.style.getPropertyValue('width')).toBe('');
    expect(node.style.cssText).toContain('left: 8px');
  });

  it('a length a browser would ignore, 140 without px, is an error here, and calc(), var() and auto are accepted', () => {
    const { el } = world();
    const node = el('div');
    expect(() => {
      node.style.setProperty('height', '140');
    }).toThrow(/ignore/);
    expect(() => {
      node.style.setProperty('width', 140);
    }).toThrow(/ignore/);
    for (const fine of [
      '0',
      'auto',
      '12.5px',
      '50%',
      'calc(100% - 8px)',
      'var(--w)',
      'min(10px, 2rem)',
      'fit-content',
      '',
    ]) {
      node.style.setProperty('height', fine);
    }
    node.style.setProperty('z-index', '4');
  });
});

describe('ResizeObserver', () => {
  it('delivers an entry for each observed element whose size changed since the last delivery, when the test runs the observers', () => {
    const { win, el, mount } = world();
    const room = el('div', { id: 'room' });
    const side = el('div', { id: 'side' });
    mount(room, side);
    const batches: string[][] = [];
    const observer = new win.ResizeObserver((entries, seen) => {
      expect(seen).toBe(observer);
      batches.push(
        entries.map(
          (e) => `${(e.target as AppElement).id} ${String(e.contentRect.width)}x${String(e.contentRect.height)}`,
        ),
      );
    });
    observer.observe(room);
    observer.observe(side);
    win.runResizeObservers();
    expect(batches).toEqual([]);
    room.rect = { width: 1000, height: 700 };
    win.runResizeObservers();
    win.runResizeObservers();
    room.rect = { width: 900, height: 700 };
    side.rect = { width: 10, height: 10 };
    win.runResizeObservers();
    expect(batches).toEqual([['room 1000x700'], ['room 900x700', 'side 10x10']]);
  });

  it('never calls back on its own: observing alone delivers nothing, and an element sized 0 by 0 is not reported', () => {
    const { win, el, mount } = world();
    const room = el('div');
    mount(room);
    room.rect = { width: 500, height: 300 };
    let calls = 0;
    const observer = new win.ResizeObserver(() => {
      calls += 1;
    });
    observer.observe(room);
    expect(calls).toBe(0);
    win.runResizeObservers();
    expect(calls).toBe(1);
  });

  it('unobserve and disconnect stop deliveries, and disconnect is counted', () => {
    const { win, el, mount } = world();
    const one = el('div');
    const two = el('div');
    mount(one, two);
    let calls = 0;
    const observer = new win.ResizeObserver(() => {
      calls += 1;
    });
    observer.observe(one);
    observer.observe(two);
    observer.unobserve(one);
    one.rect = { width: 5, height: 5 };
    two.rect = { width: 5, height: 5 };
    win.runResizeObservers();
    expect(calls).toBe(1);
    two.rect = { width: 6, height: 6 };
    observer.disconnect();
    win.runResizeObservers();
    expect([calls, win.disconnected]).toEqual([1, 1]);
  });

  it('observing again starts over, so the element is reported again at its present size', () => {
    const { win, el, mount } = world();
    const room = el('div');
    mount(room);
    room.rect = { width: 5, height: 5 };
    let calls = 0;
    const observer = new win.ResizeObserver(() => {
      calls += 1;
    });
    observer.observe(room);
    win.runResizeObservers();
    observer.observe(room);
    win.runResizeObservers();
    expect(calls).toBe(2);
  });

  it('is one class per window, refuses a missing callback, a non-element and a box it does not model', () => {
    const { win, el } = world();
    expect(win.ResizeObserver).toBe(win.ResizeObserver);
    expect(() => new (win.ResizeObserver as unknown as new () => unknown)()).toThrow(TypeError);
    const observer = new win.ResizeObserver(() => undefined);
    expect(() => {
      observer.observe({});
    }).toThrow(TypeError);
    expect(() => {
      observer.observe(el('div'), { box: 'border-box' });
    }).toThrow(/box/);
  });

  it('keeps the old way: each callback is in resizeCallbacks, and calling it runs the page’s callback', () => {
    const { win } = world();
    let calls = 0;
    const observer = new win.ResizeObserver(() => {
      calls += 1;
    });
    expect(win.resizeCallbacks).toHaveLength(1);
    win.resizeCallbacks[0]?.();
    expect(calls).toBe(1);
    observer.disconnect();
    expect(win.disconnected).toBe(1);
  });
});

describe('what the kinds answer, and the document’s own state', () => {
  it('the kinds a page tests with instanceof answer by tag, and the anchor and the dialog join them', () => {
    const { doc } = world();
    const kinds = FAKE_ELEMENT_KINDS as Readonly<Record<string, new () => unknown>>;
    const is = (kind: string, node: unknown): boolean => node instanceof (kinds[kind] ?? Object);
    expect([is('HTMLAnchorElement', doc.createElement('a')), is('HTMLAnchorElement', doc.createElement('b'))]).toEqual([
      true,
      false,
    ]);
    expect([
      is('HTMLDialogElement', doc.createElement('dialog')),
      is('HTMLButtonElement', doc.createElement('button')),
    ]).toEqual([true, true]);
  });

  it('activeElement can still be assigned, and is the body when nothing has focus', () => {
    const { doc, el, mount } = world();
    const button = el('button');
    mount(button);
    button.focus();
    doc.activeElement = null;
    expect(doc.activeElement).toBe(doc.body);
  });
});

describe('the old fake’s five leniencies are named, on by default for the tests that rely on them, and gone with strict()', () => {
  // app-image-page.dom.test.ts assigns null to activeElement and reads it back, and clicks an element a modal dialog
  // covers; chat-thread, portal-dom and send-view set a scrollTop the content could not give. A browser does none of
  // these; a new test calls `document.strict()` (or strictWindow()) and gets what a browser does. Two more are named
  // for what the old fake never did and no old test could notice: a dialog's close event came at once and a changed
  // scroll position fired no scroll event. Two others, focus in a hidden subtree and a click on a button with no type
  // not submitting its form, were corrected in the two tests that leaned on them and are gone.
  it('names them, all on in a new document and off after strict()', () => {
    const { doc } = world(false);
    expect(doc.legacy).toEqual({
      activeElementNull: true,
      scrollUnclamped: true,
      clickBehindModal: true,
      noScrollEvents: true,
      closeEventAtOnce: true,
    });
    doc.strict();
    expect(doc.legacy).toEqual({
      activeElementNull: false,
      scrollUnclamped: false,
      clickBehindModal: false,
      noScrollEvents: false,
      closeEventAtOnce: false,
    });
  });

  it('a changed scroll position fires no scroll event by default, and one at the next frame after strict()', () => {
    const run = (strict: boolean): number => {
      const { win, el, mount } = world(strict);
      const log = el('div');
      mount(log);
      Object.assign(log, { scrollHeight: 1000, clientHeight: 400 });
      let scrolls = 0;
      log.addEventListener('scroll', () => {
        scrolls += 1;
      });
      log.scrollTop = 100;
      win.runFrames(16);
      return scrolls;
    };
    expect(run(false)).toBe(0);
    expect(run(true)).toBe(1);
  });

  it('activeElement is null when nothing has focus by default, and the body after strict()', () => {
    const lenient = world(false);
    expect(lenient.doc.activeElement).toBeNull();
    const strict = world();
    expect(strict.doc.activeElement).toBe(strict.doc.body);
  });

  it('scrollTop takes any number by default, and is held to what the content allows after strict()', () => {
    const run = (strict: boolean): number => {
      const { el, mount } = world(strict);
      const log = el('div');
      mount(log);
      Object.assign(log, { scrollHeight: 1000, clientHeight: 400 });
      log.scrollTop = 1000;
      return log.scrollTop;
    };
    expect(run(false)).toBe(1000);
    expect(run(true)).toBe(600);
  });

  it('click() reaches an element behind an open modal dialog by default, and refuses it after strict()', () => {
    const run = (strict: boolean): string => {
      const { el, mount } = world(strict);
      const behind = el('button');
      const dialog = el('dialog', {}, el('button'));
      mount(behind, dialog);
      dialog.showModal();
      return failureOf(() => {
        behind.click();
      });
    };
    expect(run(false)).toBe('none');
    expect(run(true)).toBe('Error');
  });
});
