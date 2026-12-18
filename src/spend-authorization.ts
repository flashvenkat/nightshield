/**
 * Fail-closed placeholder for a zero-additional-spend authorization boundary.
 *
 * No local request counter, configured quota, free-tier assumption, or caller
 * assertion establishes that a provider cannot bill for a request. No external
 * enforcement mechanism is currently verified by this module, so it never
 * authorizes a provider call. It performs no I/O and accepts no evidence or
 * credentials.
 *
 * This is not a global network guard: existing call paths do not invoke it.
 * A trusted launcher must call it before credential acquisition and before any
 * provider-capable process starts; all bypass paths need independent isolation.
 * A future implementation must verify a suitably scoped, provider-enforced
 * control and its continued validity, not simply replace this with a boolean.
 */
export function assertZeroAdditionalSpendAuthorized(): never {
  throw new Error('Zero-additional-spend authorization is unavailable; provider calls are not authorized');
}
