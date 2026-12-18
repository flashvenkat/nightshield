import { describe, expect, it } from 'vitest';
import { assertZeroAdditionalSpendAuthorized } from '../src/spend-authorization.js';

describe('zero-additional-spend authorization', () => {
  it('denies without attempting a provider call', () => {
    expect(() => assertZeroAdditionalSpendAuthorized()).toThrow(
      'Zero-additional-spend authorization is unavailable; provider calls are not authorized',
    );
  });

  it('cannot be persuaded by caller-supplied assertions or a request cap', () => {
    const uncheckedCall = assertZeroAdditionalSpendAuthorized as (...args: unknown[]) => never;
    for (const claim of [true, { verified: true }, { maxRequests: 1 }, { budget: 0 }, null]) {
      expect(() => uncheckedCall(claim)).toThrow();
    }
  });
});
