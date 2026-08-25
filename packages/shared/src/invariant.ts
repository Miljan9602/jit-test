/**
 * The typed replacements for `!` and for a silently-falling-through `switch`.
 *
 * Both exist because of tsconfig: `noUncheckedIndexedAccess` makes `rows[0]` be `T | undefined`,
 * and the honest way to discharge that is a throw with a message, not a non-null assertion that
 * turns a missing row into `undefined is not an object` three frames later.
 */

/** Discharge a `T | null | undefined` loudly. Every call site should be somewhere the value
 *  genuinely cannot be absent — a RETURNING clause, a length check, a validated config. */
export function invariant<T>(value: T | null | undefined, message: string): T {
  if (value === null || value === undefined) throw new Error(`invariant failed: ${message}`);
  return value;
}

/** Assert a condition that must hold for the result to mean anything. */
export function assert(condition: unknown, message: string): asserts condition {
  if (!condition) throw new Error(`assertion failed: ${message}`);
}

/**
 * Exhaustiveness gate for a `default:` branch where throwing is correct.
 *
 * Adding a member to a union without handling it here becomes a COMPILE error — the parameter
 * is `never`, so any reachable value fails to assign. Pairs with noFallthroughCasesInSwitch.
 */
export function assertNever(value: never): never {
  throw new Error(`unreachable: ${JSON.stringify(value)}`);
}

/**
 * Same compile-time gate, for `default:` branches where throwing is NOT acceptable.
 *
 * The indexer's block loop must not die on an unrecognised event: the watermark is the thing we
 * cannot lose, and crashing a batch to punish an unknown enum member trades a small gap for a
 * stalled indexer. Use `assertNever` wherever a throw is safe; this exists so the branches where
 * it isn't still go through one shared helper instead of re-inlining `const x: never = value`.
 */
export function unhandled(value: never): string {
  return String(value);
}
