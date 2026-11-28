// What a call throws, for a test that asserts the error's class and its whole message (PRINCIPLES §3): `toThrow`
// compares a message alone, and passes a call that throws anything when given no argument.

/** The value `run` throws; a `run` that returns fails the test, naming what it returned. */
export function thrownBy(run: () => unknown): unknown {
  let returned: unknown;
  try {
    returned = run();
  } catch (error) {
    return error;
  }
  throw new Error(`expected a throw, but the call returned ${JSON.stringify(returned)}`);
}
