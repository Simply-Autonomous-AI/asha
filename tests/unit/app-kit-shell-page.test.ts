// The page an application's own address serves (docs/plans/archive/applications.md, Version 1.5, R115 to R120; A77 to A79): one
// experience with the website's console. The page's exact text; its top bar's structure; the theme it names to the
// bundle, the same attribute and value the bundle's stylesheet reads and the website's host sets; its frame's tokens,
// the console's dark ones as the bundle's own dark theme has them; and the logo, the website's file byte for byte.

import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

import { DARK, THEME_ATTRIBUTE } from '../../src/app-kit/colours.js';
import { SHELL_BRAND, SHELL_THEME, SHELL_THEME_ATTRIBUTE, shellHtml } from '../../src/daemon/apps/index.js';
import { PORTAL_STATIC_FILES } from '../../src/daemon/portal/index.js';

const read = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const FRAME_CSS = read('portal/app-shell.css');
const APP_CSS = read('modules/app_image_generation/static/app.css');

/** The website's `site/logo.svg` as read 2026-12-05: the file its console's top bar draws. */
const WEBSITE_LOGO_SHA256 = 'e2276be1ff58ead37d05316e4d4dd5b2d171bd3879f10cec178194638236ac71';
/** The website console's type family (its `site/auth/auth.css`, `body`, as read 2026-12-05). */
const CONSOLE_FONTS = 'ui-rounded, "SF Pro Rounded", system-ui, -apple-system, "Segoe UI", sans-serif';

/** A rule's declarations in the frame's stylesheet, outside any media query: the text between its braces. */
function rule(selector: string): string {
  const start = FRAME_CSS.indexOf(`\n${selector} {\n`);
  if (start === -1) throw new Error(`portal/app-shell.css has no rule ${selector}`);
  return FRAME_CSS.slice(start, FRAME_CSS.indexOf('}', start));
}

describe("an application's own page (Version 1.5)", () => {
  it('is this page, exactly: the frame’s sheet before the bundle’s, the top bar, the dark root, the script', () => {
    expect(shellHtml('app.js', 'Image Generation')).toBe(`<!doctype html>
<html lang="en">
  <head>
    <meta charset="utf-8">
    <meta name="viewport" content="width=device-width, initial-scale=1">
    <meta name="color-scheme" content="dark">
    <title>Image Generation — asha</title>
    <link rel="icon" href="/portal/static/favicon.svg" type="image/svg+xml">
    <link rel="stylesheet" href="/portal/static/app-shell.css">
    <link rel="stylesheet" href="ui/app.css">
  </head>
  <body>
    <header class="shell-bar">
      <div class="shell-brand"><img src="/portal/static/logo.svg" alt="" width="28" height="28"><span>SimplyAutonomous.AI</span></div>
      <h1 class="shell-title">Image Generation</h1>
    </header>
    <main id="app" data-entry="app.js" data-asha-theme="dark"></main>
    <script type="module" src="/apps/shell/src/app-shell/shell.js"></script>
  </body>
</html>
`);
  });

  it('has a top bar of the brand, the logo and the company’s name as text and no link, then the one <h1>, and nothing else', () => {
    const html = shellHtml('app.js', 'Image Generation');
    const header = html.slice(html.indexOf('<header'), html.indexOf('</header>'));
    // Every element the bar opens, in order.
    expect([...header.matchAll(/<([a-z0-9]+)[ >]/g)].map((match) => match[1])).toEqual([
      'header',
      'div',
      'img',
      'span',
      'h1',
    ]);
    // No way to the portal from here: this tab holds no key of the portal's (docs/plans/chat.md, design 5.5).
    expect(html).not.toContain('<a ');
    expect(html).not.toContain('href="/"');
    expect(html.match(/<h1/g)).toHaveLength(1);
    expect(SHELL_BRAND).toBe('SimplyAutonomous.AI');
    // What the website's bar has and this one leaves out (R118): the menu button, Refresh and the account.
    expect(html).not.toContain('<button');
    expect(html).not.toContain('<nav');
    expect(html.indexOf('</header>')).toBeLessThan(html.indexOf('<main id="app"'));
  });

  it('writes a title as text, in the tab’s name and in the bar', () => {
    const html = shellHtml('app.js', 'Tom & "Jerry" <b>');
    expect(html).toContain('<title>Tom &amp; &quot;Jerry&quot; &lt;b&gt; — asha</title>');
    expect(html).toContain('<h1 class="shell-title">Tom &amp; &quot;Jerry&quot; &lt;b&gt;</h1>');
    expect(html).not.toContain('<b>');
  });

  it('names the dark theme on the element the bundle is mounted in, as the website’s host does and the bundle’s sheet reads (R115, A78)', () => {
    // The website's host: THEME_ATTRIBUTE 'data-asha-theme' and THEME 'dark' (its auth-src/console/app-open.ts).
    expect([SHELL_THEME_ATTRIBUTE, SHELL_THEME]).toEqual(['data-asha-theme', 'dark']);
    expect(SHELL_THEME_ATTRIBUTE).toBe(THEME_ATTRIBUTE);
    expect(shellHtml('app.js', 'Fixture')).toContain(
      `<main id="app" data-entry="app.js" ${THEME_ATTRIBUTE}="dark"></main>`,
    );
    // The bundle's sheet gives its dark tokens to exactly that: the class `mount` adds, with the attribute.
    expect(APP_CSS).toContain(`.asha-app[${SHELL_THEME_ATTRIBUTE}="${SHELL_THEME}"] {`);
  });

  it('draws the frame in the console’s dark tokens, the values the bundle’s dark theme has, and in its type (R116)', () => {
    const root = rule(':root');
    const tokens: Record<string, string> = {};
    for (const [, name = '', value = ''] of root.matchAll(/^ {2}(--[a-z0-9-]+): (.+);$/gm)) tokens[name] = value;
    expect(tokens).toEqual({
      '--page': DARK.page,
      '--ink': DARK.ink,
      '--line': 'rgb(157 185 255 / 0.16)',
      '--focus': DARK.focus,
      '--solid': DARK.go,
      '--info-tint': DARK.tint,
      '--bar': '64px',
      '--elev-1': '0 1px 2px rgb(0 0 0 / 0.5), 0 1px 3px 1px rgb(0 0 0 / 0.35)',
    });
    expect(root).toContain('color-scheme: dark;');
    expect(rule('body')).toContain(`font-family: ${CONSOLE_FONTS};`);
    expect(rule('body')).toContain('background: var(--page);');
    expect(rule('body')).toContain('margin: 0;');
    // No colour is written outside the tokens: every other rule reads one.
    const afterRoot = FRAME_CSS.slice(FRAME_CSS.indexOf('}', FRAME_CSS.indexOf('\n:root {')));
    expect(afterRoot.match(/#[0-9a-f]{3,8}\b|rgb\(/g)).toBeNull();
  });

  it('gives the bar the console’s 64 px, centres the name in it, and gives the application the rest of the window (R117)', () => {
    const bar = rule('.shell-bar');
    expect(bar).toContain('height: var(--bar);');
    expect(bar).toContain('position: sticky;');
    expect(bar).toContain('padding: 0 20px;');
    const title = rule('.shell-title');
    for (const line of [
      'position: absolute;',
      'left: 50%;',
      'transform: translate(-50%, -50%);',
      'font-size: 18px;',
      'font-weight: 750;',
      'white-space: nowrap;',
      'text-overflow: ellipsis;',
    ])
      expect(title).toContain(line);
    // The brand is text and no link, so nothing in the frame styles it for keyboard focus.
    expect(FRAME_CSS).not.toContain('.shell-brand:focus-visible');
    const brand = rule('.shell-brand');
    expect(brand).toContain('font-size: 15px;');
    expect(brand).toContain('font-weight: 700;');
    const app = rule('#app');
    expect(app).toContain('flex: 1 0 auto;');
    expect(app).toContain('min-height: calc(100dvh - var(--bar));');
  });

  it('serves the frame’s sheet and the website’s logo, byte for byte, among the portal’s static files', () => {
    expect(PORTAL_STATIC_FILES).toEqual(['index.html', 'portal.css', 'favicon.svg', 'app-shell.css', 'logo.svg']);
    const logo = readFileSync(new URL('../../portal/logo.svg', import.meta.url));
    expect(createHash('sha256').update(logo).digest('hex')).toBe(WEBSITE_LOGO_SHA256);
  });
});
