import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { PHONE_QUERY } from "./use-phone";

describe("PHONE_QUERY", () => {
  it("is Tailwind's sm, so the rendered variant and the sm: classes switch at the same width", () => {
    const theme = readFileSync(fileURLToPath(import.meta.resolve("tailwindcss/theme.css")), "utf8");
    const sm = /--breakpoint-sm:\s*([^;]+);/.exec(theme)?.[1]?.trim();
    expect(sm).toBeDefined();
    expect(PHONE_QUERY).toBe(`(min-width: ${sm})`);
  });
});
