// Run by tests/unit/tree-reads-watch.test.ts in a vitest of its own: lists the tree as a guard does. Given an index by
// `npm run test:affected`'s variable, it prints what that index holds (tools/affected/new-files.mts).

import { execFileSync } from 'node:child_process';
import { join } from 'node:path';

import { expect, it } from 'vitest';

it('lists the checkout', () => {
  const listed = execFileSync('git', ['ls-files', '--', '*.only-in-the-copy'], {
    cwd: join(import.meta.dirname, '..', '..', '..'),
    encoding: 'utf8',
  });
  expect(listed).toBeTypeOf('string');
  console.log(`listed: ${JSON.stringify(listed)}`);
});
