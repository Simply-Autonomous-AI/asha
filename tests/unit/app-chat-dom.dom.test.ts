// The Chat page's helpers the views share (docs/plans/chat.md, Part 3), those of the Image Generation page: an element
// made with createElement and its text set as text, a button that never submits, an icon button named for a screen
// reader and for its tooltip (and refused with no name), an element shown or hidden (and the stylesheet rule that makes
// hidden hide), and what the Chat page adds: the Tab trap of a drawer, a menu or a dialog, and the byte count of a text
// against the image's limits. On the apps' fake DOM.

import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  MAX_TEXT_BYTES,
  MAX_TEXT_JSON_BYTES,
  button,
  el,
  focusables,
  iconButton,
  jsonTextBytes,
  show,
  trapTab,
  utf8Bytes,
} from '../../modules/app_chat/src/dom.js';
import { FakeEvent } from '../helpers/fake-dom.js';
import { asFake, asHtml, strictWindow, type AppElement, type AppWindow } from '../fixtures/apps/app-dom.js';

const doc = strictWindow().document.asDocument();

/** The stylesheet of the page, read where it is: the one the manifest hashes. */
const STYLESHEET = join(import.meta.dirname, '..', '..', 'modules', 'app_chat', 'static', 'app.css');

/**
 * A run of white space, which a rule's selector and declaration are read with as one space.
 * Accepts "  " and "\n"; rejects "a" and "".
 * Tester: https://regex101.com/?flavor=javascript&regex=%5Cs%2B&flags=gu&testString=a%20%20b%0A%5Bhidden%5D
 */
const SPACES = /\s+/gu;
const oneSpace = (text: string): string => text.trim().replace(SPACES, ' ');

/** A style sheet without its comments, the text from each comment's opening to its closing. */
const withoutComments = (css: string): string =>
  css
    .split('/*')
    .map((piece, i) => {
      if (i === 0) return piece;
      const end = piece.indexOf('*/');
      return end < 0 ? '' : piece.slice(end + 2);
    })
    .join('');

/** Whether a rule of `css` says `.asha-app [hidden] { display: none !important; }`, which is what makes `show` hide. */
function holdsHiddenRule(css: string): boolean {
  return withoutComments(css)
    .split('}')
    .some((rule) => {
      const [selectors = '', body = ''] = rule.split('{');
      return (
        selectors.split(',').some((selector) => oneSpace(selector) === '.asha-app [hidden]') &&
        body.split(';').some((declaration) => oneSpace(declaration) === 'display: none !important')
      );
    });
}

describe('el', () => {
  it('makes an element of a tag with a class and its text as text, never as markup', () => {
    const made = asFake(el(doc, 'p', 'c-note', '<b>not bold</b> & more'));
    expect([made.tagName, made.className, made.textContent, made.children.length]).toEqual([
      'P',
      'c-note',
      '<b>not bold</b> & more',
      0,
    ]);
  });

  it('sets no class and no text when it is given none', () => {
    const made = asFake(el(doc, 'div'));
    expect([made.getAttribute('class'), made.textContent, made.children.length]).toEqual([null, '', 0]);
  });
});

describe('button', () => {
  it('is a button of type button that runs its handler at a click', () => {
    const clicked: string[] = [];
    const made = asFake(
      button(doc, 'c-send', 'Send', () => {
        clicked.push('click');
      }),
    );
    expect([made.tagName, made.getAttribute('type'), made.className, made.textContent]).toEqual([
      'BUTTON',
      'button',
      'c-send',
      'Send',
    ]);
    made.click();
    made.click();
    expect(clicked).toEqual(['click', 'click']);
  });
});

describe('iconButton', () => {
  it('holds one hidden icon, is named for a screen reader and for its tooltip by the same words, and is a c-iconbtn', () => {
    const clicked: string[] = [];
    const made = asFake(
      iconButton(doc, 'chats', 'Open chat list', () => {
        clicked.push('open');
      }),
    );
    expect([made.tagName, made.getAttribute('type'), made.className]).toEqual(['BUTTON', 'button', 'c-iconbtn']);
    expect([made.getAttribute('aria-label'), made.getAttribute('title'), made.textContent]).toEqual([
      'Open chat list',
      'Open chat list',
      '',
    ]);
    expect(made.children.map((child) => [child.tagName, child.getAttribute('aria-hidden')])).toEqual([['svg', 'true']]);
    made.click();
    expect(clicked).toEqual(['open']);
  });

  it('takes the class the place gives it in place of the default', () => {
    const made = asFake(iconButton(doc, 'close', 'Close chat list', () => undefined, 'c-collapse-btn'));
    expect(made.className).toBe('c-collapse-btn');
  });
});

describe('iconButton with no name', () => {
  it('throws for an empty label and for one of white space only, naming the icon, and makes no button', () => {
    const thrown = ['', ' ', '\n\t'].map((label) => {
      try {
        iconButton(doc, 'close', label, () => undefined);
        return 'made a button';
      } catch (error) {
        return error instanceof Error ? error.message : 'not an Error';
      }
    });
    expect(thrown).toEqual([
      'iconButton: the "close" button has no name',
      'iconButton: the "close" button has no name',
      'iconButton: the "close" button has no name',
    ]);
  });
});

describe('show', () => {
  it('shows an element by taking hidden away and hides it by setting it', () => {
    const made = asFake(el(doc, 'section'));
    show(made as unknown as HTMLElement, false);
    expect(made.hidden).toBe(true);
    show(made as unknown as HTMLElement, true);
    expect(made.hidden).toBe(false);
  });
});

describe('the stylesheet rule that makes hidden hide', () => {
  it('is held by the page’s stylesheet: show() sets hidden, which an element with a display rule of its own ignores without it', () => {
    expect(holdsHiddenRule(readFileSync(STYLESHEET, 'utf8'))).toBe(true);
  });

  it('is told from a rule that is not it: no !important, another scope, another attribute, or a comment', () => {
    const rules = [
      '.asha-app [hidden] { display: none !important; }',
      '.asha-app   [hidden]\n{\n  color: red;\n  display:  none  !important;\n}',
      '.a, .asha-app [hidden] { display: none !important }',
    ];
    const not = [
      '',
      '.asha-app [hidden] { display: none; }',
      '.asha-app [hidden] { display: block !important; }',
      '.c-x [hidden] { display: none !important; }',
      '[hidden] { display: none !important; }',
      '.asha-app [open] { display: none !important; }',
      '/* .asha-app [hidden] { display: none !important; } */',
      '.asha-app { display: none !important; }',
    ];
    expect([rules.map(holdsHiddenRule), not.map(holdsHiddenRule)]).toEqual([
      rules.map(() => true),
      not.map(() => false),
    ]);
  });
});

/** A page of a modal's own: buttons around and in a dialog, and the dialog's keydown handled by `trapTab`. */
function world(): {
  readonly win: AppWindow;
  readonly before: AppElement;
  readonly root: AppElement;
  readonly after: AppElement;
  readonly make: (tag: string, id: string, attributes?: Record<string, string>) => AppElement;
  readonly ids: (nodes: readonly Element[]) => string[];
} {
  const win = strictWindow();
  const make = (tag: string, id: string, attributes: Record<string, string> = {}): AppElement => {
    const node = win.document.createElement(tag);
    node.setAttribute('id', id);
    Object.entries(attributes).forEach(([name, value]) => {
      node.setAttribute(name, value);
    });
    return node;
  };
  const before = make('button', 'before');
  const root = make('div', 'root', { tabindex: '-1' });
  const after = make('button', 'after');
  root.append(make('button', 'one'), make('button', 'two'), make('button', 'three'));
  win.document.body.append(before, root, after);
  root.addEventListener('keydown', (event) => {
    trapTab(event as unknown as KeyboardEvent, asHtml(root));
  });
  return {
    win,
    before,
    root,
    after,
    make,
    ids: (nodes) => nodes.map((node) => node.id),
  };
}

/**
 * An element as a browser reports it: an anchor with no address and an input of type hidden both answer a tabIndex of
 * 0, though neither can take focus, which the fake does not (it answers -1), so a test says it for the fake.
 */
const browserTabs = (node: AppElement): AppElement => {
  Object.defineProperty(node, 'tabIndex', { value: 0 });
  return node;
};

describe('focusables', () => {
  it('lists, in document order, what Tab visits: links with an address, controls, a tabindex of 0 or more; and not what is disabled, hidden, inert, hidden by an ancestor, an input of type hidden or a tabindex of -1', () => {
    const { root, make, ids } = world();
    root.children.forEach((child) => {
      child.remove();
    });
    const group = make('div', 'group', { hidden: '' });
    group.append(make('button', 'inside-hidden'));
    const sealed = make('div', 'sealed', { inert: '' });
    sealed.append(make('button', 'inside-inert'));
    root.append(
      make('a', 'link', { href: '#x' }),
      browserTabs(make('a', 'anchor')),
      make('button', 'plain'),
      make('button', 'off', { disabled: '' }),
      make('button', 'gone', { hidden: '' }),
      make('input', 'text'),
      browserTabs(make('input', 'secret', { type: 'hidden' })),
      make('textarea', 'area'),
      make('select', 'pick'),
      make('div', 'zero', { tabindex: '0' }),
      make('div', 'skip', { tabindex: '-1' }),
      group,
      sealed,
    );
    expect(ids(focusables(asHtml(root)))).toEqual(['link', 'plain', 'text', 'area', 'pick', 'zero']);
  });

  it('is empty for a root that holds nothing to visit', () => {
    const { root } = world();
    root.children.forEach((child) => {
      child.remove();
    });
    expect(focusables(asHtml(root))).toEqual([]);
  });
});

describe('trapTab', () => {
  const steps = (win: AppWindow, presses: readonly boolean[]): string[] =>
    presses.map((shiftKey) => {
      win.document.press('Tab', { shiftKey });
      return win.document.activeElement?.id ?? 'none';
    });

  it('keeps Tab inside: past the last element it goes to the first, and Shift+Tab before the first goes to the last', () => {
    const { win } = world();
    win.document.getElementById('one')?.focus();
    const forward = steps(win, [false, false, false, false, false]);
    const back = steps(win, [true, true, true, true]);
    expect([forward, back]).toEqual([
      ['two', 'three', 'one', 'two', 'three'],
      ['two', 'one', 'three', 'two'],
    ]);
  });

  it('takes the key from the browser at the ends, so that focus never leaves the dialog', () => {
    const { win } = world();
    win.document.getElementById('three')?.focus();
    const forward = win.document.press('Tab');
    win.document.getElementById('one')?.focus();
    const back = win.document.press('Tab', { shiftKey: true });
    const middle = (): boolean => {
      win.document.getElementById('two')?.focus();
      return win.document.press('Tab').defaultPrevented;
    };
    expect([forward.defaultPrevented, back.defaultPrevented, middle()]).toEqual([true, true, false]);
  });

  it('leaves a Tab with Ctrl, Alt or Meta held to the browser, at either end: the key is no step of the dialog', () => {
    const { win, root } = world();
    const press = (
      id: string,
      modifiers: { ctrlKey?: boolean; altKey?: boolean; metaKey?: boolean; shiftKey?: boolean },
    ): [string, boolean] => {
      win.document.getElementById(id)?.focus();
      const event = new FakeEvent('keydown', { key: 'Tab', ...modifiers });
      trapTab(event as unknown as KeyboardEvent, asHtml(root));
      return [win.document.activeElement?.id ?? 'none', event.defaultPrevented];
    };
    const held = [{ ctrlKey: true }, { altKey: true }, { metaKey: true }, { ctrlKey: true, shiftKey: true }];
    expect(held.map((modifiers) => press('three', modifiers))).toEqual(held.map(() => ['three', false]));
    expect(held.map((modifiers) => press('one', { ...modifiers, shiftKey: true }))).toEqual(
      held.map(() => ['one', false]),
    );
    expect(press('three', {})).toEqual(['one', true]);
  });

  it('wraps from a handler on the document when the focused button has been removed, the key then starting on the body', () => {
    const { win, root } = world();
    win.document.addEventListener('keydown', (event) => {
      trapTab(event as unknown as KeyboardEvent, asHtml(root));
    });
    win.document.getElementById('three')?.focus();
    win.document.getElementById('three')?.remove();
    // A browser makes the body the active element when the focused one is removed; a lenient fake said null.
    expect(win.document.activeElement).toBe(win.document.body);
    const key = win.document.press('Tab');
    expect([win.document.activeElement?.id, key.defaultPrevented]).toEqual(['one', true]);
  });

  it('puts focus that is on the dialog itself, or outside it, on the end the key points at', () => {
    const { win, root, before } = world();
    root.focus();
    const onRoot = steps(win, [false]);
    root.focus();
    const onRootBack = steps(win, [true]);
    expect([onRoot, onRootBack]).toEqual([['one'], ['three']]);
    // A handler on the document sees a key pressed outside the dialog: focus goes into it, and the key is taken.
    const outside = (shiftKey: boolean): [string, boolean] => {
      before.focus();
      const event = new FakeEvent('keydown', { key: 'Tab', shiftKey });
      trapTab(event as unknown as KeyboardEvent, asHtml(root));
      return [win.document.activeElement?.id ?? 'none', event.defaultPrevented];
    };
    expect([outside(false), outside(true)]).toEqual([
      ['one', true],
      ['three', true],
    ]);
  });

  it('with nothing to visit keeps focus where it is, and leaves every other key alone', () => {
    const { win, root } = world();
    root.children.forEach((child) => {
      child.remove();
    });
    root.focus();
    const tab = win.document.press('Tab');
    const other = win.document.press('ArrowDown');
    const escape = win.document.press('Escape');
    expect([tab.defaultPrevented, other.defaultPrevented, escape.defaultPrevented, win.document.activeElement]).toEqual(
      [true, false, false, root],
    );
  });

  it('skips what is disabled or hidden at the ends, as the Tab key would', () => {
    const { win, root } = world();
    win.document.getElementById('three')?.setAttribute('disabled', '');
    win.document.getElementById('one')?.setAttribute('hidden', '');
    win.document.getElementById('two')?.focus();
    expect(root.children).toHaveLength(3);
    expect(steps(win, [false, false, true])).toEqual(['two', 'two', 'two']);
  });
});

describe('the byte count of a text', () => {
  it('names the image’s two limits: 32,768 bytes of a person’s text, and 40,000 of it written as JSON inside its quotes', () => {
    expect([MAX_TEXT_BYTES, MAX_TEXT_JSON_BYTES]).toEqual([32768, 40000]);
  });

  it('counts UTF-8 bytes, not characters: a letter is one, an accented letter two, a symbol three, an emoji four', () => {
    expect(['', 'a', '\u{e9}', '\u{20ac}', '\u{1f600}', 'a\u{e9}\u{20ac}\u{1f600}'].map(utf8Bytes)).toEqual([
      0, 1, 2, 3, 4, 10,
    ]);
  });

  it('counts the text as JSON without its quotes: a quote, a backslash or a newline takes two, a control character six', () => {
    const cases: [string, number][] = [
      ['', 0],
      ['abc', 3],
      ['a"b', 4],
      ['a\\b', 4],
      ['a\nb', 4],
      ['a\u{1}b', 8],
      ['\u{20ac}', 3],
    ];
    expect(cases.map(([text]) => jsonTextBytes(text))).toEqual(cases.map(([, bytes]) => bytes));
  });

  it('is what the two limits are held to: a text of 32,768 bytes of quotes is under the first and past the second', () => {
    const quotes = '"'.repeat(MAX_TEXT_BYTES);
    expect([utf8Bytes(quotes) <= MAX_TEXT_BYTES, jsonTextBytes(quotes) > MAX_TEXT_JSON_BYTES]).toEqual([true, true]);
  });
});
