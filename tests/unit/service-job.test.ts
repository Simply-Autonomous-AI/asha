// asha's launchd job as data (docs/plans/archive/persistent-macos.md R5, R9–R11; A9, A11): the label, the
// folders launchd cannot reach, the plist byte for byte, the home's job, and launchd's answers.

import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import {
  installedPlist,
  jobState,
  serviceJob,
  serviceLabel,
  servicePlist,
  unreachableAtBoot,
  type HostCommandResult,
} from '../../src/cli/service-job.js';

describe('serviceLabel', () => {
  it('is the home’s own, and a job outside the system domain says it is a test', () => {
    expect([serviceLabel('system', '0a1b2c3d'), serviceLabel('gui/501', '0a1b2c3d')]).toEqual([
      'ai.simplyautonomous.asha.0a1b2c3d',
      'ai.simplyautonomous.asha.test-0a1b2c3d',
    ]);
  });
});

describe('unreachableAtBoot', () => {
  it.each([
    ['/Users/me/Documents/asha', 'macOS keeps background programs out of /Users/me/Documents'],
    ['/Users/me/Desktop', 'macOS keeps background programs out of /Users/me/Desktop'],
    ['/Users/me/x/../Downloads/a', 'macOS keeps background programs out of /Users/me/Downloads'],
    ['/Users/me/Library/Mobile Documents/a', 'macOS keeps background programs out of iCloud Drive'],
    ['/Volumes/Disk/asha', 'it is on a volume that may not be there when the Mac starts'],
    ['/Users/me/Documents2/asha', undefined],
    ['/Users/me/.simplyautonomous/harness', undefined],
    ['/opt/homebrew/bin/asha', undefined],
  ])('%s: %s', (path, reason) => {
    expect(unreachableAtBoot(path, '/Users/me')).toBe(reason);
  });
});

describe('servicePlist', () => {
  const PROPS = {
    label: 'ai.simplyautonomous.asha.0a1b2c3d',
    domain: 'system',
    program: '/opt/homebrew/bin/asha',
    path: '/opt/homebrew/bin:/usr/bin',
    home: '/Users/me/.simplyautonomous/harness',
    username: 'o',
    homedir: '/Users/me',
  };
  const SYSTEM = `<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key><string>ai.simplyautonomous.asha.0a1b2c3d</string>
  <key>UserName</key><string>o</string>
  <key>ProgramArguments</key>
  <array><string>/opt/homebrew/bin/asha</string><string>--server</string></array>
  <key>EnvironmentVariables</key>
  <dict>
    <key>ASHA_HOME</key><string>/Users/me/.simplyautonomous/harness</string>
    <key>ASHA_SUPERVISOR</key><string>launchd:ai.simplyautonomous.asha.0a1b2c3d</string>
    <key>HOME</key><string>/Users/me</string>
    <key>LOGNAME</key><string>o</string>
    <key>PATH</key><string>/opt/homebrew/bin:/usr/bin</string>
    <key>USER</key><string>o</string>
  </dict>
  <key>KeepAlive</key>
  <dict><key>SuccessfulExit</key><false/></dict>
  <key>ExitTimeOut</key><integer>60</integer>
  <key>ProcessType</key><string>Interactive</string>
</dict>
</plist>
`;

  it('is exactly this for the system domain', () => {
    expect(servicePlist(PROPS)).toBe(SYSTEM);
  });

  it('for a test’s domain differs in having no UserName alone', () => {
    expect(servicePlist({ ...PROPS, domain: 'gui/501' })).toBe(
      SYSTEM.replace('  <key>UserName</key><string>o</string>\n', ''),
    );
  });

  it('names the models folder when it was set, and is XML whatever a path holds (plutil reads each value back)', () => {
    const plist = servicePlist({ ...PROPS, home: '/Users/me/a & <b>', modelsDir: '/Users/me/m' });
    expect(plist).toBe(
      SYSTEM.replace(
        '/Users/me/.simplyautonomous/harness</string>\n',
        '/Users/me/a &amp; &lt;b&gt;</string>\n    <key>ASHA_MODELS_DIR</key><string>/Users/me/m</string>\n',
      ),
    );
    const read = spawnSync('/usr/bin/plutil', ['-convert', 'json', '-o', '-', '-'], { input: plist, encoding: 'utf8' });
    expect([read.status, (JSON.parse(read.stdout) as { EnvironmentVariables: unknown }).EnvironmentVariables]).toEqual([
      0,
      {
        ASHA_HOME: '/Users/me/a & <b>',
        ASHA_MODELS_DIR: '/Users/me/m',
        ASHA_SUPERVISOR: 'launchd:ai.simplyautonomous.asha.0a1b2c3d',
        HOME: '/Users/me',
        LOGNAME: 'o',
        PATH: '/opt/homebrew/bin:/usr/bin',
        USER: 'o',
      },
    ]);
  });
});

describe('serviceJob and installedPlist', () => {
  it('a job is worked out from the home alone, and installed exactly while its plist is there', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'asha-service-job-'));
    try {
      const job = serviceJob({ domain: 'system', plistDir: dir }, '0a1b2c3d');
      const plist = join(dir, 'ai.simplyautonomous.asha.0a1b2c3d.plist');
      expect(job).toEqual({ domain: 'system', label: 'ai.simplyautonomous.asha.0a1b2c3d', plist });
      expect(await installedPlist(job)).toBeUndefined();
      await writeFile(plist, 'text');
      expect(await installedPlist(job)).toBe('text');
      await expect(installedPlist({ plist: dir })).rejects.toThrow('EISDIR');
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });
});

describe('jobState', () => {
  /** `launchctl print`'s text on macOS 27.2.1 (2026-12-11), shortened; an endpoint's own state lies deeper. */
  const PRINTED =
    'gui/501/l = {\n\tactive count = 0\n\tstate = spawn scheduled\n\n\truns = 5\n\tlast exit code = 78: EX_CONFIG\n\tevent channels = {\n\t\tstate = active\n\t}\n}\n';
  const asked = async (answer: HostCommandResult | Error) => {
    const calls: unknown[] = [];
    const state = await jobState(
      {
        run: (...call) => {
          calls.push(call);
          return answer instanceof Error ? Promise.reject(answer) : Promise.resolve(answer);
        },
      },
      { domain: 'gui/501', label: 'l' },
    );
    expect(calls).toEqual([['/bin/launchctl', ['print', 'gui/501/l'], 30_000]]);
    return state;
  };
  it.each([
    [
      { code: 0, stdout: PRINTED, stderr: '' },
      { kind: 'loaded', state: 'spawn scheduled', lastExit: '78: EX_CONFIG' },
    ],
    [
      { code: 0, stdout: '\tstate = running\n', stderr: '' },
      { kind: 'loaded', state: 'running', lastExit: undefined },
    ],
    [{ code: 113, stdout: '', stderr: 'Could not find service' }, { kind: 'absent' }],
    [
      { code: 5, stdout: '', stderr: 'I/O\n' },
      { kind: 'unknown', reason: 'launchctl print exited 5: I/O' },
    ],
    [
      { code: 0, stdout: '\t\tstate = active\n', stderr: '' },
      { kind: 'unknown', reason: 'launchctl print named no state' },
    ],
    [new Error('timed out'), { kind: 'unknown', reason: 'timed out' }],
  ] as const)('%j: %j', async (answer, state) => {
    expect(await asked(answer)).toEqual(state);
  });
});
