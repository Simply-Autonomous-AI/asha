// The test-only applications the integration tests put in a daemon (tests/helpers/test-apps.ts; docs/plans/chat.md, step 12):
// they are the folders of tests/fixtures/apps that hold a module.json, and each one's image is the one its team's recipe
// names, so a new application is a folder and a kit of cases and needs no list to join (R7, R59).

import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { imageOfTestApp, putTestApp, slugOfTestApp, testApps } from '../helpers/test-apps.js';

describe('the test-only applications', () => {
  it('are the fixtures that hold a manifest, Counter and Notes, and the guard fixtures are not among them', () => {
    // By hand, because testApps() is the folders' own list: one derived the same way would pass whatever they hold.
    expect(testApps()).toEqual(['counter', 'notes']);
  });

  it("have each the image of their API member's recipe: images/suite-app-<name>", () => {
    // By hand, because the image is read from the recipe: the name the images/ folder has is what the recipe must say.
    expect(testApps().map((app) => imageOfTestApp(app))).toEqual(['suite-app-counter', 'suite-app-notes']);
  });

  // R248: Counter and Notes are `counter` and `notes` in the website's beta-only key if a shipped application ever takes either
  // word; the prefix makes that structural. By hand, because the slug is read from the manifest and the rule is the names.
  it('have slugs that begin suite-, as their module ids, teams and images carry it, so that no shipped application can take one', () => {
    expect(testApps().map((app) => slugOfTestApp(app))).toEqual(['suite-counter', 'suite-notes']);
    expect(() => slugOfTestApp('chat')).toThrow('no test application named chat: there are counter, notes');
  });

  it('refuse a name that is none, naming those there are, before any file is read or written', async () => {
    expect(() => imageOfTestApp('chat')).toThrow('no test application named chat: there are counter, notes');
    const root = await mkdtemp(join(tmpdir(), 'asha-test-apps-'));
    try {
      await expect(putTestApp(root, 'guard')).rejects.toThrow('no test application named guard');
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
