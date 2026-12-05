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

/** The `@colyseus/schema` versions a lockfile pins, prerelease suffix included. */
function schemaVersions(lockfileText: string): string[] {
  const entries = /^[ \t]+'?@colyseus\/schema@(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/gm;
  return [
    ...new Set(
      [...lockfileText.matchAll(entries)]
        .map((match) => match[1])
        .filter((version): version is string => version !== undefined),
    ),
  ];
}

/** A version's numeric core and the prerelease suffix after the first `-`. */
type Version = { core: number[]; prerelease: string | null };

/** Splits `x.y.z` or `x.y.z-suffix` into its numeric core and prerelease suffix. */
function parseVersion(version: string): Version {
  const hyphen = version.indexOf("-");
  return {
    core: (hyphen === -1 ? version : version.slice(0, hyphen)).split(".").map(Number),
    prerelease: hyphen === -1 ? null : version.slice(hyphen + 1),
  };
}

/**
 * Compares two `x.y.z` or `x.y.z-suffix` versions: negative when `a` is below
 * `b`, zero when equal. A prerelease suffix sorts below the plain release of
 * the same x.y.z. Two suffixes compare by their dot-separated identifiers the
 * way semver does: numeric identifiers numerically, alphanumeric ones
 * lexically, a numeric identifier below an alphanumeric one, and a shorter
 * list below a longer one when the leading identifiers are equal.
 */
function compareVersions(a: string, b: string): number {
  const left = parseVersion(a);
  const right = parseVersion(b);
  for (let index = 0; index < Math.max(left.core.length, right.core.length); index += 1) {
    const difference = (left.core[index] ?? 0) - (right.core[index] ?? 0);
    if (difference !== 0) return difference;
  }
  if (left.prerelease === right.prerelease) return 0;
  if (left.prerelease === null) return 1;
  if (right.prerelease === null) return -1;
  return comparePrereleases(left.prerelease, right.prerelease);
}

/** Compares two dot-separated prerelease suffixes, identifier by identifier. */
function comparePrereleases(left: string, right: string): number {
  const leftIds = left.split(".");
  const rightIds = right.split(".");
  for (const [index, leftId] of leftIds.entries()) {
    const rightId = rightIds[index];
    if (rightId === undefined) break;
    if (leftId === rightId) continue;
    const leftNumeric = /^\d+$/.test(leftId);
    const rightNumeric = /^\d+$/.test(rightId);
    if (leftNumeric && rightNumeric) return Number(leftId) - Number(rightId);
    if (leftNumeric !== rightNumeric) return leftNumeric ? -1 : 1;
    return leftId < rightId ? -1 : 1;
  }
  return leftIds.length - rightIds.length;
}

describe("the @colyseus/schema floor", () => {
  it("reads a pinned prerelease suffix out of the lockfile", () => {
    const sample = [
      "  '@colyseus/schema@5.0.51-beta(typescript@7.0.2)':",
      "  '@colyseus/schema@5.0.52':",
      "  '@colyseus/schema@5.0.53':",
      "  @colyseus/schema@5.0.54:",
    ].join("\n");

    expect(schemaVersions(sample)).toEqual(["5.0.51-beta", "5.0.52", "5.0.53", "5.0.54"]);
  });

  it(`resolves no schema build below ${SCHEMA_FLOOR}`, () => {
    const versions = schemaVersions(lockfile);
    const belowFloor = versions.filter((version) => compareVersions(version, SCHEMA_FLOOR) < 0);

    expect(versions.length).toBeGreaterThan(0);
    expect(belowFloor).toEqual([]);
  });
});

describe("the version comparison", () => {
  it(`ranks a prerelease below the plain release it follows (${SCHEMA_FLOOR})`, () => {
    expect(compareVersions("5.0.51-beta", SCHEMA_FLOOR)).toBeLessThan(0);
    expect(compareVersions(SCHEMA_FLOOR, "5.0.51-beta")).toBeGreaterThan(0);
    expect(compareVersions(SCHEMA_FLOOR, SCHEMA_FLOOR)).toBe(0);
  });

  it("keeps a prerelease of a higher x.y.z above the floor", () => {
    expect(compareVersions("5.0.52-rc.1", SCHEMA_FLOOR)).toBeGreaterThan(0);
    expect(compareVersions("5.0.50", SCHEMA_FLOOR)).toBeLessThan(0);
  });

  it("orders two alphanumeric prerelease identifiers lexically", () => {
    expect(compareVersions("5.0.51-alpha", "5.0.51-beta")).toBeLessThan(0);
  });

  it("orders two numeric prerelease identifiers numerically", () => {
    expect(compareVersions("5.0.51-rc.2", "5.0.51-rc.10")).toBeLessThan(0);
    expect(compareVersions("5.0.51-rc.10", "5.0.51-rc.2")).toBeGreaterThan(0);
  });

  it("orders a numeric prerelease identifier below an alphanumeric one", () => {
    expect(compareVersions("5.0.51-rc.1", "5.0.51-rc.beta")).toBeLessThan(0);
    expect(compareVersions("5.0.51-rc.beta", "5.0.51-rc.1")).toBeGreaterThan(0);
  });

  it("orders a shorter prerelease identifier list below a longer one", () => {
    expect(compareVersions("5.0.51-rc", "5.0.51-rc.1")).toBeLessThan(0);
  });
});
