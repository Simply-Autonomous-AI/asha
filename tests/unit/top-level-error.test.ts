// What the CLI says when a module.json this build does not accept reaches the top of `asha` (leftover 74, owner policy R282):
// the module, the field and why, and the fix for this install, instead of Node's stack trace for
// `ManifestInvalid: module app_chat: application.api: unknown field`. src/cli/top-level-error.ts; main.ts's use of it is in
// cli-main-errors.test.ts.

import { describe, expect, it } from 'vitest';

import { topLevelProblem } from '../../src/cli/top-level-error.js';
import { REBUILD_COMMAND } from '../../src/shared/lines.js';
import { ManifestInvalid } from '../../src/shared/modules.js';
import { hasInvisible } from '../../src/shared/visible.js';

const ROOT = '/path/to/asha';
const HOME = '/path/to/home';
const owners = new ManifestInvalid('app_chat', 'application.api', 'unknown field');

describe('topLevelProblem', () => {
  it("says the module, the field and why, the files it may be in, and both fixes: rebuild in the checkout's folder, or correct the file", () => {
    expect(topLevelProblem(owners, { root: ROOT, home: HOME, checkout: true })).toBe(
      '✗ module app_chat: application.api: unknown field\n' +
        `  This build of asha does not accept that part of module app_chat's module.json: ${ROOT}/modules/app_chat/module.json, or ${HOME}/modules/app_chat/module.json if you installed it.\n` +
        `  If asha was updated and not rebuilt, its build is older than the module. Rebuild it: run \`npm install && npm run build\` in ${ROOT}.\n` +
        '  If not, that part of the file is wrong: correct it, or `asha --uninstall-module id=app_chat` removes a module you installed.\n',
    );
    expect(REBUILD_COMMAND).toBe('npm install && npm run build');
  });

  it("names the update of a release's install, which has no folder to rebuild in", () => {
    const said = topLevelProblem(owners, { root: ROOT, home: HOME, checkout: false });
    expect(said).toContain('Update it: run `brew upgrade asha`.');
    expect(said).not.toContain('npm run build');
  });

  it('finds the failure as the cause of another, which wraps it', () => {
    const wrapped = new Error('the daemon could not start', { cause: new Error('loading modules', { cause: owners }) });
    expect(topLevelProblem(wrapped, { root: ROOT, home: HOME, checkout: true })).toContain(
      '✗ module app_chat: application.api:',
    );
  });

  it("shows a module's and a field's invisible characters escaped, as the message does", () => {
    const escape = String.fromCodePoint(0x1b);
    const reversing = String.fromCodePoint(0x202e);
    const bell = String.fromCodePoint(7);
    const said = topLevelProblem(new ManifestInvalid(`bad${escape}[3Amod`, `f${reversing}ld`, `no${bell}pe`), {
      root: ROOT,
      home: HOME,
      checkout: true,
    });
    const first = said?.split('\n')[0] ?? '';
    expect(hasInvisible(first)).toBe(false);
    expect(first).toBe('✗ module bad\\u001b[3Amod: f\\u202eld: no\\u0007pe');
  });

  it.each([[new Error('boom')], [new TypeError('x', { cause: new Error('y') })], ['a string'], [undefined]])(
    'describes no other failure, which keeps its stack: %j',
    (error) => {
      expect(topLevelProblem(error, { root: ROOT, home: HOME, checkout: true })).toBeUndefined();
    },
  );
});
