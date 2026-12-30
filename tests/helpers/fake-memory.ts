// The memory reading a HostUsage takes at each window's close, for a test that is not about low memory: the kernel's
// level unreadable, nothing held, so no frame carries a pressure key and no `ps` is asked for. (A test of low memory
// builds its own: tests/unit/cloud-relay-programs.test.ts.)

import type { HostUsageProps } from '../../src/daemon/cloud/host-usage.js';

export const NO_MEMORY: Pick<HostUsageProps, 'pressure' | 'parts' | 'loginName'> = {
  pressure: { read: () => Promise.resolve({ state: 'unknown' }) },
  parts: () => Promise.resolve({}),
  loginName: 'testuser',
};
