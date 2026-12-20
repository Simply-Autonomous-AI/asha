// The activity list: the stage as text (docs/plans/archive/applications.md, Version 1, R67; the umbrella's §4, part 3). One row
// a roster member with its state in words and its model, always in the accessibility tree; the canvas beside it is
// `aria-hidden`. It is the line at the stage's foot that says what the team is doing (the mock's `.sc-now`).

import type { ActivityModel, Agent, AgentState } from './activity.js';

/** Each state, in words: a table, so a state added to AgentState fails the type-check until it is worded here. */
const WORDS: Readonly<Record<AgentState, (agent: Agent) => string>> = {
  expected: () => 'Not started',
  idle: () => 'Idle',
  thinking: () => 'Thinking',
  writing: () => 'Writing',
  tool: (agent) => {
    const tool = agent.tool;
    if (tool === null) return 'Running a command';
    const step = tool.total > 0 ? `, step ${String(tool.step)} of ${String(tool.total)}` : '';
    return `Running ${tool.tool}${step}`;
  },
  asking: () => 'Asking you',
  consulting: () => 'Waiting for the team',
  left: (agent) => (agent.detail === '' ? 'Left' : `Left: ${agent.detail}`),
  failed: (agent) => (agent.detail === '' ? 'Failed' : `Failed: ${agent.detail}`),
};

/** A member's state, in words. */
export function stateWords(agent: Agent): string {
  return WORDS[agent.state](agent);
}

export interface ActivityList {
  readonly element: HTMLUListElement;
  readonly update: (model: ActivityModel) => void;
}

/** The list, empty until its first model. */
export function createActivityList(doc: Document): ActivityList {
  const element = doc.createElement('ul');
  element.className = 'asha-activity';
  element.setAttribute('aria-label', 'The team, member by member');
  return {
    element,
    update(model: ActivityModel): void {
      element.replaceChildren(
        ...model.agents.map((agent) => {
          const row = doc.createElement('li');
          row.className = agent.state === 'idle' || agent.state === 'expected' ? 'rest' : 'busy';
          row.style.setProperty('--c', agent.colour);
          const swatch = doc.createElement('i');
          swatch.className = 'agent-dot';
          const name = doc.createElement('b');
          name.textContent = agent.member;
          const state = doc.createElement('span');
          state.textContent = ` ${stateWords(agent)}`;
          const runsOn = doc.createElement('span');
          runsOn.className = 'asha-sr';
          runsOn.textContent = `, model ${agent.model}`;
          row.append(swatch, name, state, runsOn);
          return row;
        }),
      );
    },
  };
}
