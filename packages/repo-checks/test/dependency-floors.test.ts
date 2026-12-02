/**
 * #437: `@colyseus/core` 0.18.30 needs `@colyseus/schema` >= 5.0.51 for its
 * input-decoding hardening, but core and `@colyseus/sdk` both list the peer as
 * `^5.0.8`, so nothing stops pnpm resolving an older schema. This test guards
 * the floor the `overrides:` entry in `pnpm-workspace.yaml` pins; the comment
 * beside that override holds the one-build rationale.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** The hardening floor #437 pins with the `overrides:` entry. */
const SCHEMA_FLOOR = "5.0.51";

const lockfile = readFileSync(new URL("../../../pnpm-lock.yaml", import.meta.url), "utf8");

/** Compares two `x.y.z` versions: negative when `a` is below `b`, zero when equal. */
function compareVersions(a: string, b: string): number {
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let index = 0; index < Math.max(left.length, right.length); index += 1) {
    const difference = (left[index] ?? 0) - (right[index] ?? 0);
    if (difference !== 0) return difference;
  }
  return 0;
}

describe("the @colyseus/schema floor", () => {
  it(`resolves no schema build below ${SCHEMA_FLOOR}`, () => {
    const versions = [
      ...new Set(
        [...lockfile.matchAll(/^[ \t]+'?@colyseus\/schema@(\d+\.\d+\.\d+)/gm)]
          .map((match) => match[1])
          .filter((version): version is string => version !== undefined),
      ),
    ];
    const belowFloor = versions.filter((version) => compareVersions(version, SCHEMA_FLOOR) < 0);

    expect(versions.length).toBeGreaterThan(0);
    expect(belowFloor).toEqual([]);
  });
});
