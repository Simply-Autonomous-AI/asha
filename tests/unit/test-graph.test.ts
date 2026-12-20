// What `npm run test:affected` knows of an integration test before it starts it (tools/affected/test-graph.mts): whether
// it drives a browser, which never runs on the owner's Mac, headless included; whether it signs code, which only macOS
// can; and which tests use a changed helper. Read from the test files' own imports, over files given here, and once over
// the real tree.

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { byCodeUnit } from '../../src/shared/order.js';
import { testGraph } from '../../tools/affected/test-graph.mjs';
import { internalOnly } from '../helpers/oss-tree.js';

const FILES: Readonly<Record<string, string>> = {
  'tests/helpers/browser.ts': "import { chromium, type Browser } from 'playwright-core';\n",
  'tests/helpers/page.ts': "import type { Page } from 'playwright-core';\nexport const page = 1;\n",
  'tests/helpers/harness.ts': "import { page } from './page.js';\nexport { page };\n",
  'tests/helpers/late.ts': "export const open = () => import('playwright');\n",
  'tests/helpers/shot.mts': "import { firefox } from 'playwright-core';\n",
  'tests/helpers/round.ts': "import './ring.js';\n",
  'tests/helpers/ring.ts': "import './round.js';\n",
  'tests/integration/direct.test.ts': "import { launch } from '../helpers/browser.js';\n",
  'tests/integration/lazy.test.ts': "import { open } from '../helpers/late.js';\n",
  'tests/integration/later.test.ts': "const { launch } = await import('../helpers/browser.js');\n",
  'tests/integration/module.test.ts': "import { shot } from '../helpers/shot.mjs';\n",
  'tests/integration/plain.test.ts':
    "import { page } from '../helpers/harness.js';\nimport '../helpers/round.js';\nimport { x } from '../../src/x.js';\nread('fixtures/serve.py');\nread('../fixtures/modules/calls.json');\nread('both.json');\n",
  'tests/integration/signs.test.ts':
    "import { writeAndSignBundle } from '../../src/b.js';\nawait writeAndSignBundle(r);\n",
  'tests/unit/a.test.ts': "import { page } from '../helpers/page.js';\nread('both.json');\n",
};

describe('the integration tests, by what they reach (test:affected)', () => {
  const graph = testGraph(Object.keys(FILES), (path) => FILES[path] ?? '');

  it('one drives a browser when it, or a helper it loads, loads Playwright — at once or later — and not for a type', () => {
    expect(
      ['direct', 'lazy', 'later', 'module', 'plain', 'signs'].map((name) =>
        graph.drivesBrowser(`tests/integration/${name}.test.ts`),
      ),
    ).toEqual([true, true, true, true, false, false]);
  });

  it('one signs code when it makes a signed bundle', () => {
    expect(['plain', 'signs'].map((name) => graph.signsCode(`tests/integration/${name}.test.ts`))).toEqual([
      false,
      true,
    ]);
  });

  it('names the integration tests that use a helper or a fixture no unit test uses', () => {
    expect(
      [
        'tests/helpers/browser.ts',
        'tests/helpers/harness.ts',
        'tests/helpers/ring.ts',
        'tests/integration/fixtures/serve.py',
        'tests/fixtures/modules/calls.json',
      ].map((path) => graph.onlyIntegration(path)),
    ).toEqual([
      ['tests/integration/direct.test.ts', 'tests/integration/later.test.ts'],
      ['tests/integration/plain.test.ts'],
      ['tests/integration/plain.test.ts'],
      ['tests/integration/plain.test.ts'],
      ['tests/integration/plain.test.ts'],
    ]);
  });

  it('names none for a helper or a fixture a unit test uses too, one no test uses, a test, or a file outside tests/', () => {
    expect(
      [
        'tests/helpers/page.ts',
        'tests/fixtures/both.json',
        'tests/helpers/unused.ts',
        'tests/integration/plain.test.ts',
        'src/x.ts',
      ].map((path) => graph.onlyIntegration(path)),
    ).toEqual([[], [], [], [], []]);
  });
});

describe('over the real tree', () => {
  const ROOT = join(import.meta.dirname, '..', '..');
  const files = readdirSync(join(ROOT, 'tests'), { recursive: true, encoding: 'utf8' })
    .filter((file) => /\.m?ts$/.test(file))
    .map((file) => `tests/${file}`);
  const graph = testGraph(files, (path) => readFileSync(join(ROOT, path), 'utf8'));
  const integration = files.filter((file) => /^tests\/integration\/[^/]+\.test\.ts$/.test(file));

  it('marks every shipped integration test that launches a browser, and no other', () => {
    // Told apart here another way: by the helper's launch call in the test's own text.
    const launches = integration.filter((file) => /\blaunchBrowser\(/.test(readFileSync(join(ROOT, file), 'utf8')));
    expect(launches.filter((file) => !internalOnly(file))).not.toEqual([]);
    expect(integration.filter((file) => graph.drivesBrowser(file))).toEqual(launches);
  });

  it('marks the shipped integration tests that sign a bundle', () => {
    // By name: the two the export ships; tests/unit/test-affected-tree.test.ts names the third.
    expect(integration.filter((file) => graph.signsCode(file) && !internalOnly(file)).sort(byCodeUnit)).toEqual([
      'tests/integration/jobs-restart.test.ts',
      'tests/integration/python-sandbox.test.ts',
    ]);
  });
});
