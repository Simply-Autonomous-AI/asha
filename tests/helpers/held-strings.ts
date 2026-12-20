// Every string a value holds, for the tests that show a store keeps no secret (the same walk tests/unit/apps-keys.test.ts
// makes for the local keys): own properties, symbol keys, maps' keys and values, sets' members and arrays, and each
// buffer's bytes as hex and as text. A closure's captured variables and a native handle's bytes are not reachable here,
// which is why the stores keep digests and key objects and not raw secrets in their fields.

/** Every string reachable from `root`, in the order found. */
export function heldStrings(root: unknown): string[] {
  const seen = new Set<unknown>();
  const found: string[] = [];
  const visit = (value: unknown): void => {
    if (typeof value === 'string') found.push(value);
    if (ArrayBuffer.isView(value)) {
      const bytes = Buffer.from(value.buffer, value.byteOffset, value.byteLength);
      found.push(bytes.toString('hex'), bytes.toString('utf8'));
    }
    if (typeof value !== 'object' || value === null || seen.has(value) || ArrayBuffer.isView(value)) return;
    seen.add(value);
    if (value instanceof Map) {
      value.forEach((each, name) => {
        visit(name);
        visit(each);
      });
    } else if (value instanceof Set) {
      value.forEach((each) => {
        visit(each);
      });
    } else {
      Reflect.ownKeys(value).forEach((name) => {
        visit(name);
        visit(Reflect.get(value, name));
      });
    }
  };
  visit(root);
  return found;
}
