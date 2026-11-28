// The conversation's one trace ID (src/shared/trace-id.ts): sha256 over the namespaced conversation, its first
// 32 hex characters, all zeros refused.

import { describe, expect, it } from 'vitest';

import { traceIdFor, traceIdFromDigest } from '../../src/shared/trace-id.js';

describe('traceIdFor', () => {
  it('is the first 32 hex characters of sha256("asha.trace\\0" + conversation), stable and distinct per conversation', () => {
    expect(traceIdFor('c1')).toBe('db33d0ce51b19461b270c0a65653ccb0');
    expect(traceIdFor('c1')).toBe(traceIdFor('c1'));
    expect(traceIdFor('c1')).not.toBe(traceIdFor('c2'));
    expect(traceIdFor('c1')).toMatch(/^[0-9a-f]{32}$/);
  });
});

describe('traceIdFromDigest', () => {
  it('slices the first 32 characters off a digest', () => {
    expect(traceIdFromDigest('db33d0ce51b19461b270c0a65653ccb0ffffffffffffffffffffffffffffffff')).toBe(
      'db33d0ce51b19461b270c0a65653ccb0',
    );
    expect(traceIdFromDigest('ab'.repeat(64))).toBe('ab'.repeat(16));
  });

  it('refuses an all-zero id, which W3C trace context cannot carry', () => {
    expect(() => traceIdFromDigest('0'.repeat(64))).toThrow('has an all-zero trace id');
    expect(() => traceIdFromDigest('0'.repeat(32) + 'ff'.repeat(32))).toThrow('has an all-zero trace id');
  });
});
