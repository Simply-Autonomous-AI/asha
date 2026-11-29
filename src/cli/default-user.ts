// The user ID a command takes when no user= is typed (cli-interactive R16): the login name, converted to fit the
// user-ID rule and checked. Shared by the message commands (commands.ts) and `asha --login`'s agreement (the web plan
// cloud-connect-live-channels, R1), which checks it also against another account's form (`sayUserProblem`).

import { loginNameToUserId, userIdProblem } from '../shared/protocol.js';

/** The converted login name and, when it changed, the line that says so; or the refusal, in the command line's words. */
export type DefaultUser = { readonly user: string; readonly note?: string } | { readonly refusal: string };

/** The login name made a user ID, checked by `problemOf` (by default the user-ID rule for a default). */
export function defaultUserOf(
  loginName: () => string,
  problemOf: (user: string) => string | undefined = (user) => userIdProblem(user, { isDefault: true }),
): DefaultUser {
  let name: string;
  try {
    name = loginName();
  } catch (error) {
    return {
      refusal: `cannot read your login name: ${error instanceof Error ? error.message : String(error)}; type user=<id> to choose one`,
    };
  }
  const converted = loginNameToUserId(name);
  const problem = problemOf(converted);
  if (problem !== undefined)
    return {
      refusal: `your login name "${name}" converts to "${converted}", which cannot be a user ID: ${problem}; type user=<id> to choose one`,
    };
  return converted === name
    ? { user: converted }
    : { user: converted, note: `your login name "${name}" is sent as user ID "${converted}"` };
}
