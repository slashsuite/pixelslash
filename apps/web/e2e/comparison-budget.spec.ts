import { CHANGED, SHA_MAIN, SHA_WORK, WHITE, uploadBuild } from "./api-upload";
import { highlightToggle, showPanel } from "./snapshot-viewer";
import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { checkBudget, limits, summarize } from "./comparison-budget";
import { expect, open, test } from "./fixtures";

test("nearest ranks include the tail without budgeting p95", () => {
  const result = summarize([2000, 1, 3, 2, 4, 5, 6, 7, 8, 1500]);
  expect(result).toEqual({ count: 10, p75: 8, p95: 2000 });
  expect(() => checkBudget("next", result)).not.toThrow();
  expect(() => summarize([1, 2])).toThrow(/ten valid/);
  expect(() => summarize([...Array<number>(10).fill(1), NaN])).toThrow(/ten valid/);
});

for (const [path, limit] of [
  ["direct", 1000],
  ["click", 1000],
  ["next", 300],
] as const) {
  test(`${path} rejects the exact limit and slow samples`, () => {
    expect(limits[path]).toBe(limit);
    const run = (ms: number) => checkBudget(path, summarize(Array<number>(10).fill(ms)));
    expect(() => run(limit - 0.1)).not.toThrow();
    expect(() => run(limit)).toThrow(`${path} p75`);
    expect(() => run(limit + 1)).toThrow(`${path} p75`);
  });
}

test("both images and review controls work while layout metrics wait", async ({
  page,
  provision,
}) => {
  const { token, projectId } = await provision();
  const names = ["first", "second"];
  await uploadBuild(
    token,
    { branch: "main", commitSha: SHA_MAIN },
    names.map((name) => ({ name, png: WHITE })),
  );
  const metrics = {
    version: "1.3",
    root: "button",
    parts: { button: { box: { x: 0, y: 0, w: 20, h: 20 } } },
  };
  const build = await uploadBuild(
    token,
    { branch: "work", commitSha: SHA_WORK, mergeBaseSha: SHA_MAIN, ancestorShas: [SHA_MAIN] },
    names.map((name) => ({ name, png: CHANGED, metrics })),
  );
  await open(page, `/projects/${projectId}/builds/${build}`);
  const link = await page.getByRole("link", { name: "Review next" }).getAttribute("href");
  expect(link).toContain("/snapshots/");
  const started = Promise.withResolvers<void>(),
    release = Promise.withResolvers<void>();
  const requests: string[] = [];
  await page.route(/_serverFn/, async (route) => {
    const req = route.request();
    if (req.method() === "POST" && req.postData()?.includes("snapshotId")) {
      requests.push(req.postData() ?? "");
      started.resolve();
      await release.promise;
    }
    await route.continue();
  });
  const firstId = link!.split("/").at(-1)!;
  const prefetched = page.waitForEvent(
    "requestfinished",
    (request) =>
      request.method() === "GET" &&
      request.url().includes("_serverFn") &&
      request.url().includes("snapshotId") &&
      !request.url().includes(firstId),
  );
  try {
    await open(page, link!);
    await started.promise;
    await prefetched;
    await inOrder(["on main", "on the branch"], async (side) => {
      const image = page.getByRole("img", { name: "first " + side, exact: true });
      await expect(image).toBeVisible();
      await image.evaluate(async (node) => {
        if (node instanceof HTMLImageElement) await node.decode();
      });
      return true;
    });
    await expect(page.getByRole("button", { name: /^Accept/ }).first()).toBeEnabled();
    await expect(page.getByRole("button", { name: /^Reject/ }).first()).toBeEnabled();
    const highlight = highlightToggle(page);
    const before = await highlight.innerText();
    await highlight.click();
    await expect(highlight).not.toHaveText(before);
    await showPanel(page);
    await expect(page.getByText(/Layout metrics/)).toHaveCount(0);
  } finally {
    release.resolve();
  }
  await expect(page.getByText(/Layout metrics/)).toBeVisible();
  expect(requests).toHaveLength(1);
});
