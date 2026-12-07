// docs/plans/archive/coding-agent.md A19 (R19): the owner's one workflow, from the tree as committed — teams/coding_docs/, a
// team of one member whose recipe is recipes/coding.json (R14) in all but its id, and workflows/coding-docs/, which
// names that team, coder-1 and R17's prompt; a folder set with team=coding_docs is that member's.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { describe, expect, it } from 'vitest';

import { Definitions } from '../../src/daemon/definitions/index.js';
import { folderTarget } from '../../src/daemon/repo/folder-target.js';
import { parseWorkflow } from '../../src/shared/workflow.js';

const ROOT = join(import.meta.dirname, '..', '..');
const json = (path: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(ROOT, path), 'utf8')) as Record<string, unknown>;
/** R17's prompt, word for word. */
const PROMPT = 'Write a documentation file at `docs/API.md` that describes every exported function in `src/`.';

describe('the coding_docs team and its workflow (coding-agent R19, A19)', () => {
  it("loads coding_docs with one member, coder, whose recipe is R14's but for its id", async () => {
    const team = await new Definitions(ROOT).team('coding_docs');
    expect(team.members.map((m) => m.name)).toEqual(['coder']);
    expect(team.entry).toBe('coder');
    const { id, ...rest } = json('teams/coding_docs/coder.json');
    const { id: codingId, ...coding } = json('recipes/coding.json');
    expect([id, codingId]).toEqual(['coder', 'coding']);
    expect(rest).toEqual(coding);
  });

  it('names the team, coder-1 and R17’s prompt in workflows/coding-docs/workflow.json', () => {
    const parsed = parseWorkflow(readFileSync(join(ROOT, 'workflows', 'coding-docs', 'workflow.json'), 'utf8'));
    expect(parsed).toMatchObject({ ok: true, definition: { team: 'coding_docs', to: 'coder-1', prompt: PROMPT } });
  });

  it('gives a folder set with team=coding_docs to its one folder member, coder', async () => {
    expect(await folderTarget(new Definitions(ROOT), { kind: 'team', id: 'coding_docs' })).toEqual({
      kind: 'team',
      id: 'coding_docs',
      folderMembers: ['coder'],
    });
  });
});
