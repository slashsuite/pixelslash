import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vitest";

/*
 * The exit codes the docs state, held against the exit table in docs/cli.md, the CLI's contract.
 * Each entry below is one place a doc lists codes: the codes it names, and whether its exit 1 is
 * the general one (both meanings) or one command's (a failed run only). A short meaning per code
 * is matched on cli.md's own row first, so the words a doc must use come from the contract.
 */
const ROOT = join(import.meta.dirname, "../../..");
const read = (path: string): string => readFileSync(join(ROOT, path), "utf8");
const CLI_MD = read("docs/cli.md");

/** The `| N | text |` rows of the first `| Code |` table after `heading`. */
function table(text: string, heading: string): Map<number, string> {
  const at = text.indexOf(heading);
  if (at === -1) throw new Error(`no heading ${heading}`);
  const lines = text.slice(text.indexOf("| Code |", at)).split("\n");
  const rows = new Map<number, string>();
  for (const line of lines.slice(2)) {
    const row = /^\| (\d+) \| (.*) \|$/.exec(line);
    if (!row) break;
    rows.set(Number(row[1]), row[2] ?? "");
  }
  return rows;
}

/** The `# exit 0 … · 1 … · 2 …` comment in cli.md's "Block CI on review" example. */
function comment(text: string): Map<number, string> {
  const line = text.split("\n").find((l) => l.startsWith("# exit 0 "));
  if (!line) throw new Error("no # exit comment");
  return new Map(
    line
      .slice("# exit ".length)
      .split(" · ")
      .map((part) => {
        const [, code, meaning] = /^(\d+) (.*)$/.exec(part) ?? [];
        return [Number(code), meaning ?? ""] as const;
      }),
  );
}

/** What each code means, short. Exit 1 has two meanings. */
const MEANING: Record<number, RegExp[]> = {
  0: [/\b(ok|worked|finished|accepted|unchanged|nothing changed)\b/i],
  1: [/violation/i, /fail/i],
  2: [/usage|command line was wrong/i],
  3: [/server/i],
  4: [/reject/i],
  5: [/wait/i],
  6: [/unstable/i],
  7: [/\bbug\b/i],
  8: [/twin|parity/i],
};

const WAIT = [0, 1, 2, 3, 4, 5, 7];
const CI_DOCS = ["github-actions", "any-ci", "circleci", "gitlab", "jenkins"];
const STATEMENTS: {
  doc: string;
  codes: number[];
  general: boolean;
  rows: () => Map<number, string>;
}[] = [
  {
    doc: "getting-started.md, The exit code",
    codes: [0, 1, 2, 7],
    general: true,
    rows: () => table(read("docs/getting-started.md"), "## The exit code"),
  },
  {
    doc: "help/exit-codes.md, At a glance",
    codes: [0, 1, 2, 3, 4, 5, 6, 7, 8],
    general: true,
    rows: () => table(read("docs/help/exit-codes.md"), "## At a glance"),
  },
  ...CI_DOCS.map((name) => ({
    doc: `ci/${name}.md, the --wait exits`,
    codes: WAIT,
    general: false,
    rows: () => table(read(`docs/ci/${name}.md`), "The exits of `upload --wait`"),
  })),
  {
    doc: "cli.md, the upload --wait comment",
    codes: WAIT,
    general: false,
    rows: () => comment(CLI_MD),
  },
];

describe("cli.md's exit table", () => {
  const contract = table(CLI_MD, "## Signing in and reading builds");

  test("has the codes 0 to 8", () => {
    expect([...contract.keys()]).toEqual([0, 1, 2, 3, 4, 5, 6, 7, 8]);
  });

  test("each row says what its short meaning says", () => {
    for (const [code, patterns] of Object.entries(MEANING)) {
      for (const pattern of patterns) expect(contract.get(Number(code))).toMatch(pattern);
    }
  });
});

describe.each(STATEMENTS)("$doc", ({ codes, general, rows }) => {
  test("names the codes it should, each in cli.md's table", () => {
    expect([...rows().keys()]).toEqual(codes);
  });

  test("gives each code cli.md's meaning", () => {
    for (const [code, text] of rows()) {
      const patterns = MEANING[code] ?? [];
      const matched = patterns.filter((p) => p.test(text));
      // A general exit 1 states both meanings; a command's own may state one.
      expect({ code, text, matched: matched.length }).toEqual({
        code,
        text,
        matched: general ? patterns.length : Math.max(1, matched.length),
      });
    }
  });
});
