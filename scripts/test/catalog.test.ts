import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

// One version per dependency. Shared versions live in the root package.json: `catalog` for most,
// `catalogs.<name>` for a group that must move together (playwright, react, tailwind, tanstack). A
// package names them as `catalog:` or `catalog:<name>`; Dependabot bumps the catalog itself.

type Manifest = {
  workspaces?: string[];
  catalog?: Record<string, string>;
  catalogs?: Record<string, Record<string, string>>;
  dependencies?: Record<string, string>;
  devDependencies?: Record<string, string>;
};

const root = join(import.meta.dirname, "../..");
const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);
const isStrings = (v: unknown): v is Record<string, string> =>
  isRecord(v) && Object.values(v).every((x) => typeof x === "string");
const absentOr = (v: unknown, ok: (x: unknown) => boolean) => v === undefined || ok(v);

function isManifest(v: unknown): v is Manifest {
  return (
    isRecord(v) &&
    absentOr(v.workspaces, (w) => Array.isArray(w) && w.every((p) => typeof p === "string")) &&
    absentOr(v.catalog, isStrings) &&
    absentOr(v.catalogs, (c) => isRecord(c) && Object.values(c).every(isStrings)) &&
    absentOr(v.dependencies, isStrings) &&
    absentOr(v.devDependencies, isStrings)
  );
}

function read(dir: string): Manifest {
  const manifest: unknown = JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8"));
  if (!isManifest(manifest))
    throw new Error(`${dir}/package.json is not a manifest this test reads`);
  return manifest;
}
const rootManifest = read(".");

const workspaceDirs = (rootManifest.workspaces ?? []).flatMap((pattern) =>
  pattern.endsWith("/*")
    ? [...new Bun.Glob(`${pattern}/package.json`).scanSync({ cwd: root })].map((f) =>
        f.replace(/\/package\.json$/, ""),
      )
    : [pattern],
);

// `npm pack` ships a published package's runtime `dependencies` as written, so those keep a plain
// version, which must equal the catalog's.
const PUBLISHED = new Set(["packages/cli", "packages/playwright"]);
// The UISlash kit packages are upgraded on their own; they stay out of the catalog for now.
const OWN_VERSION = new Set(["@slashsuite/themes", "@slashsuite/ui-react"]);
// The sample is installed with npm, outside the workspace, so it cannot read the catalog. Dependabot
// bumps it in its own npm pull request, which can land a week apart from the catalog's, so what it
// shares with the workspace need only be on the catalog's major; @types/node is its own: it runs on
// Node 24.
const EXAMPLE = "examples/playwright-node";
const major = (spec: string | undefined): string | undefined => /\d+/.exec(spec ?? "")?.[0];
const EXAMPLE_OWN = new Set(["@types/node"]);

function resolve(name: string, spec: string): string {
  if (spec === "catalog:") return rootManifest.catalog?.[name] ?? `missing from catalog`;
  if (spec.startsWith("catalog:")) {
    const group = spec.slice("catalog:".length);
    return rootManifest.catalogs?.[group]?.[name] ?? `missing from catalogs.${group}`;
  }
  return spec;
}

type Use = { dir: string; field: "dependencies" | "devDependencies"; spec: string };
const FIELDS = ["dependencies", "devDependencies"] as const;
const uses = new Map<string, Use[]>();
const allUses = [".", ...workspaceDirs].flatMap((dir) => {
  const manifest = read(dir);
  return FIELDS.flatMap((field) =>
    Object.entries(manifest[field] ?? {}).map(([name, spec]) => ({
      name,
      use: { dir, field, spec },
    })),
  );
});
for (const { name, use } of allUses) {
  if (use.spec.startsWith("workspace:")) continue;
  uses.set(name, [...(uses.get(name) ?? []), use]);
}
const catalogVersion = (name: string): string | undefined =>
  rootManifest.catalog?.[name] ??
  Object.values(rootManifest.catalogs ?? {}).find((group) => name in group)?.[name];

describe("the dependency catalog", () => {
  test("every workspace dependency resolves to one version", () => {
    const split = [...uses]
      .map(([name, list]) => [name, new Set(list.map((u) => resolve(name, u.spec)))] as const)
      .filter(([, versions]) => versions.size > 1)
      .map(([name, versions]) => `${name}: ${[...versions].join(", ")}`);
    expect(split).toEqual([]);
  });

  test("a dependency two packages share comes from the catalog", () => {
    const loose = [...uses]
      .filter(([name, list]) => list.length > 1 && !OWN_VERSION.has(name))
      .flatMap(([name, list]) =>
        list
          .filter((u) => !u.spec.startsWith("catalog:"))
          .filter((u) => !(PUBLISHED.has(u.dir) && u.field === "dependencies"))
          .map((u) => `${u.dir} ${u.field} ${name}@${u.spec}`),
      );
    expect(loose).toEqual([]);
  });

  test("every catalog entry is used, and named in only one catalog", () => {
    const groups = [rootManifest.catalog ?? {}, ...Object.values(rootManifest.catalogs ?? {})];
    const names = groups.flatMap((group) => Object.keys(group));
    expect(names.filter((name, i) => names.indexOf(name) !== i)).toEqual([]);
    expect(names.filter((name) => !uses.has(name))).toEqual([]);
  });

  test("the npm sample is on the catalog's major where it shares a dependency", () => {
    const sample = read(EXAMPLE);
    const drift = Object.entries({ ...sample.dependencies, ...sample.devDependencies })
      .filter(([name]) => !EXAMPLE_OWN.has(name))
      .filter(
        ([name, spec]) =>
          catalogVersion(name) !== undefined && major(catalogVersion(name)) !== major(spec),
      )
      .map(([name, spec]) => `${name}@${spec}, catalog ${catalogVersion(name)}`);
    expect(drift).toEqual([]);
  });
});
