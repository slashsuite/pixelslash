import { fileURLToPath } from "node:url";
import { expect, test } from "vitest";

// The bundle (scripts/build-cli.ts) leaves every `dependencies` entry external, so the published CLI
// resolves them from its own install. The engine's accessibility scan reads axe-core's build by path at
// run time, so axe-core must resolve from this package, not only from the engine.
test("axe-core's build resolves from the CLI package", async () => {
  const path = fileURLToPath(import.meta.resolve("axe-core/axe.min.js"));
  expect(await Bun.file(path).exists()).toBe(true);
});
