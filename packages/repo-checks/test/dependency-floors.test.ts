/**
 * #437: `@colyseus/core` 0.18.30 needs `@colyseus/schema` >= 5.0.51 for its
 * input-decoding hardening, but core and `@colyseus/sdk` both list the peer as
 * `^5.0.8`, so nothing stops pnpm resolving an older schema. The floor is a
 * lockfile property: core and the sdk must share one schema build at or above
 * it, because the schema version decides the wire encoding the server and the
 * web client exchange.
 */
import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

/** The hardening floor #437 pins with the `overrides:` entry. */
const SCHEMA_FLOOR = "5.0.51";

const lockfile = readFileSync(new URL("../../../pnpm-lock.yaml", import.meta.url), "utf8");

describe("the @colyseus/schema floor", () => {
  it(`resolves one schema build, at or above ${SCHEMA_FLOOR}`, () => {
    const versions = [
      ...new Set(
        [...lockfile.matchAll(/^ {2}'@colyseus\/schema@(\d+\.\d+\.\d+)/gm)].map(
          (match) => match[1]!,
        ),
      ),
    ];
    const floor = SCHEMA_FLOOR.split(".").map(Number);
    const belowFloor = versions.filter((version) => {
      const parts = version.split(".").map(Number);
      const firstDifference = parts.findIndex((part, index) => part !== floor[index]);
      return firstDifference !== -1 && parts[firstDifference]! < floor[firstDifference]!;
    });

    expect(versions).toHaveLength(1);
    expect(belowFloor).toEqual([]);
  });
});
