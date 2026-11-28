// The agent's logging facade (PRINCIPLES §11): one JSON line per record on the
// agent's stdout, which the harness appends to logs/agents/<container>.log on
// the host. Tool failures, tool crashes and file writes go through it
// (docs/plans/archive/agent-tools.md R4, R9), so one query over those files finds them:
//
//   jq -cR 'fromjson? | select(.event=="tool.failed" or .event=="tool.crashed")' "$ASHA_HOME"/logs/agents/*.log
//
// (`-R … fromjson?`: an agent's log also holds plain lines, such as "joining
// the channel as hewo" and a crash's stack trace, which plain `jq` stops at.)

import { recordJson, serializeError, type ErrorForm } from '../shared/log-record.js';

export type AgentLogFields = Readonly<Record<string, unknown>>;

/**
 * Every Error in a record's fields, at any level and in any field, at any depth, is written as `error` is; a field JSON
 * cannot write (a circular object, a BigInt) is written as its type, and the rest of the record whole.
 */
export interface AgentLog {
  info(event: string, fields: AgentLogFields): void;
  warn(event: string, fields: AgentLogFields): void;
  /** `error` is written with its name, message, cause chain and an AggregateError's inner errors. */
  error(event: string, fields: AgentLogFields & { readonly error: unknown }): void;
}

export interface JsonLinesAgentLogProps {
  /** Writes one line; the agent's main passes stdout. */
  readonly write: (line: string) => void;
  readonly clock: () => Date;
}

/**
 * The agent's form, kept as it has been since agent-tools (2026-09-27): each error's name and message without its
 * stack, and a thrown value that is no Error as its String — an object by its type alone. The walk is the daemon's
 * (src/shared/log-record.ts), shared, not copied: src/shared is in every agent image, src/daemon in none.
 */
const FORM: ErrorForm = { stacks: false, other: 'string' };

export class JsonLinesAgentLog implements AgentLog {
  constructor(private readonly props: JsonLinesAgentLogProps) {}

  info(event: string, fields: AgentLogFields): void {
    this.line('info', event, fields);
  }

  warn(event: string, fields: AgentLogFields): void {
    this.line('warn', event, fields);
  }

  error(event: string, fields: AgentLogFields & { readonly error: unknown }): void {
    this.line('error', event, { ...fields, error: serializeError(fields.error, FORM) });
  }

  private line(level: 'info' | 'warn' | 'error', event: string, fields: AgentLogFields): void {
    const ts = this.props.clock().toISOString();
    // ts, level and event lead and win: no field can hide a record from the query (recordJson).
    this.props.write(`${recordJson({ ts, level, event }, fields, FORM)}\n`);
  }
}
