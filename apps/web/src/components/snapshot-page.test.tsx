// @vitest-environment happy-dom
import * as sentry from "#/lib/sentry-browser";
import * as fns from "#/server/fns";
import { eq } from "drizzle-orm";
import { afterEach, expect, test, vi } from "vitest";
import { users } from "#/db/schema";
import { type Shot, context, onlyShot, sha, upload } from "#/diff/test-builds";
import { RED, shot } from "#/diff/test-shots";
import { Route } from "#/routes/projects/$projectId.builds.$buildId_.snapshots.$snapshotId";
import { snapshotPageFor } from "#/server/snapshot-page";
import { keyValues } from "#/test/key-values";
import { must } from "#/test/must";
import { act, render, screen } from "#/test/render";

/**
 * The shot page with two comparisons: the hatch, the edge warning and the panel's Measured blocks
 * say what the one on screen measured, and follow the "Compared with" switch.
 */

const held = vi.hoisted(() => ({ store: undefined as unknown }));

vi.mock("#/server/env", () => ({
  blobStore: () => held.store,
  imageSigningSecret: () => "test-signing-secret",
}));
// The header reads the app's root route, which is not rendered here.
vi.mock("#/components/shell", () => ({ AppBrand: () => null, AppControls: () => null }));
vi.mock("#/server/session", () => import("#/test/render").then((m) => m.serverSession));
// happy-dom's URL cannot find the engine's diff.wasm; the diff runs here (`#/test/diff-module`).
vi.mock("../../../../packages/engine/src/diff-module.bun.ts", () => import("#/test/diff-module"));

afterEach(() => vi.restoreAllMocks());

const white = shot();
const red = shot({ blocks: [{ x: 8, y: 8, w: 16, h: 12, rgb: RED }] });
const WHOLE = { x: 0, y: 0, width: 64, height: 48 };

/** Main's shot (null: main has none), then two builds of a branch; opens the second one's page. */
async function open(main: Shot | null, previous: Shot, latest: Shot, diffError?: string) {
  const ctx = await context();
  held.store = ctx.deps.store;
  const other = { name: "other", png: white };
  await upload(ctx, { branch: "main", commit: sha(1), shots: [main ?? other] });
  const feat = { branch: "feat", mergeBase: sha(1) };
  await upload(ctx, { ...feat, commit: sha(2), ancestors: [sha(1)], shots: [previous] });
  const build = await upload(ctx, {
    ...feat,
    commit: sha(3),
    ancestors: [sha(2), sha(1)],
    shots: [latest],
  });
  const user = must((await ctx.db.select().from(users).where(eq(users.id, ctx.userId)))[0]);
  const data = await snapshotPageFor(ctx.db, user, {
    projectId: ctx.projectId,
    buildId: build.id,
    snapshotId: (await onlyShot(ctx, build)).id,
  });
  if (diffError) data.snapshot.diffError = diffError;
  vi.spyOn(Route, "useLoaderData").mockReturnValue(data);
  const Page = must(Route.options.component);
  const page = await render(<Page />);
  // Folded away at Fit on a wide screen.
  await page.user.click(screen.getByRole("button", { name: "Side panel" }));
  return {
    ...page,
    data,
    against: (side: "main" | "build") =>
      page.user.click(screen.getByRole("radio", { name: new RegExp(`^Against ${side}`) })),
  };
}

/** The earlier build's shot ignored the whole image, main's and this one ignore nothing. */
const hidden = () =>
  open(
    { name: "home", png: white },
    { name: "home", png: white, ignore: [WHOLE] },
    { name: "home", png: red },
  );

test("the hatch is what the comparison on screen ignored", async () => {
  const { against } = await hidden();
  await against("main");
  expect(screen.queryAllByTestId("ignore-box")).toHaveLength(0);
  await against("build");
  // Both panes, the whole image.
  const boxes = screen.getAllByTestId("ignore-box");
  expect(boxes).toHaveLength(2);
  for (const box of boxes) expect(box.style).toMatchObject({ width: "100%", height: "100%" });
});

test("Measured counts the comparison on screen", async () => {
  const { against } = await hidden();
  await against("main");
  expect(screen.getByTestId("changed-px").textContent).toMatch(/^192 /);
  await against("build");
  expect(screen.getByTestId("changed-px").textContent).toMatch(/^0 /);
});

test("Details says who measured the shot's own comparison, and not on main's separate one", async () => {
  const { against, user } = await hidden();
  await user.click(screen.getByRole("button", { name: "Details" }));
  await against("main");
  const provenance = ["Measured by", "Engine", "Compare time"];
  expect(keyValues()).toMatchObject({ "Ignored px": "0" });
  for (const label of provenance) expect(keyValues()).not.toHaveProperty(label);
  await against("build");
  expect(keyValues()).toMatchObject({ "Ignored px": "3,072" });
  for (const label of provenance) expect(keyValues()).toHaveProperty(label);
});

test("a shot main does not have is not measured against main", async () => {
  const same = { name: "home", png: red };
  const { against } = await open(null, same, same, "the earlier comparison failed");
  await against("main");
  expect(screen.getByText("Not measured")).toBeTruthy();
  expect(screen.getByTestId("sizes").textContent).toBe("New against main: main has no such shot.");
  expect(screen.queryByTestId("diff-error")).toBeNull();
});

test("the edge warning is for a change the comparison on screen measured", async () => {
  const area = { x: 8, y: 8, width: 8, height: 12 };
  const { against } = await open(
    { name: "home", png: white },
    { name: "home", png: white, ignore: [area] },
    { name: "home", png: red },
  );
  await against("main");
  expect(screen.queryByTestId("ignore-edge-warning")).toBeNull();
  await against("build");
  expect(screen.getByTestId("ignore-edge-warning")).toBeTruthy();
});

const pending = () => Promise.withResolvers<Awaited<ReturnType<typeof fns.getSnapshotMetrics>>>();

test("layout metrics ignore late results after returning to a shot and retry only the current failure", async () => {
  const metrics = {
    version: "1.3" as const,
    root: "button",
    parts: { button: { box: { x: 0, y: 0, w: 20, h: 20 } } },
  };
  const first = pending(),
    second = pending(),
    back = pending();
  const read = vi
    .spyOn(fns, "getSnapshotMetrics")
    .mockReturnValueOnce(first.promise)
    .mockReturnValueOnce(second.promise)
    .mockReturnValueOnce(back.promise)
    .mockResolvedValueOnce(null);
  const original = { name: "home", png: white };
  const { data, user, against } = await open(
    original,
    { ...original, ignore: [WHOLE] },
    { name: "home", png: red, metrics },
  );
  await against("build");
  expect(screen.getAllByTestId("ignore-box")).toHaveLength(2);
  expect(screen.queryByText(/Layout metrics/)).toBeNull();
  const switchTo = async (id: string) => {
    vi.mocked(Route.useLoaderData).mockReturnValue({ ...data, snapshot: { ...data.snapshot, id } });
    await user.click(screen.getByRole("button", { name: "Side panel" }));
  };
  await switchTo("second");
  await switchTo(data.snapshot.id);
  expect(read).toHaveBeenCalledTimes(3);
  await act(async () => {
    back.reject(new Error("offline"));
  });
  const retry = screen.getByRole("button", { name: "Retry layout metrics" });
  await act(async () => {
    first.resolve(metrics);
    second.resolve(metrics);
  });
  expect(screen.queryByText(/Layout metrics/)).toBeNull();
  await user.click(retry);
  expect(read).toHaveBeenCalledTimes(4);
  expect(screen.queryByRole("button", { name: "Retry layout metrics" })).toBeNull();
  await against("build");
  expect(screen.getAllByTestId("ignore-box")).toHaveLength(2);
});

async function advance(action: "Next" | "j" | "Accept", empty = false) {
  const { data, user, router, unmount } = await hidden();
  const end = vi.fn();
  const start = vi.spyOn(sentry, "startNextShotSpan").mockReturnValue(end);
  vi.spyOn(router, "navigate").mockResolvedValue(undefined);
  vi.spyOn(router, "invalidate").mockResolvedValue(undefined);
  const next = { projectId: data.project.id, buildId: data.build.id, snapshotId: "second" };
  vi.spyOn(fns, "reviewShot").mockResolvedValue({
    next,
    status: "changes",
    buildStatus: "changes",
    commit: null,
  });
  const refresh = () => user.click(screen.getByRole("button", { name: "Side panel" }));
  vi.mocked(Route.useLoaderData).mockReturnValue({ ...data, nextId: "second" });
  await refresh();
  if (action === "j") await user.keyboard("j");
  else
    await user.click(
      screen.getByRole("button", { name: action === "Next" ? "Next shot" : "Accept" }),
    );
  expect(start).toHaveBeenCalledExactlyOnceWith(false);
  expect(end).not.toHaveBeenCalled();
  const first = Promise.withResolvers<void>();
  const last = Promise.withResolvers<void>();
  const decode = vi
    .spyOn(HTMLImageElement.prototype, "decode")
    .mockReturnValueOnce(first.promise)
    .mockReturnValue(last.promise);
  vi.mocked(Route.useLoaderData).mockReturnValue({
    ...data,
    snapshot: { ...data.snapshot, id: "second" },
    images: empty
      ? { ...data.images, main: null, mainBaseline: null, branch: null, diff: null }
      : data.images,
  });
  await refresh();
  return { first, last, end, decode, unmount };
}

test.each(["Next", "j", "Accept"] as const)(
  "%s waits for both destination images",
  async (action) => {
    const { first, last, end, decode } = await advance(action);
    expect(decode).toHaveBeenCalledTimes(2);
    first.resolve();
    await first.promise;
    expect(end).not.toHaveBeenCalled();
    last.resolve();
    await vi.waitFor(() => expect(end).toHaveBeenCalledExactlyOnceWith("ok", 2));
  },
);

test("Next reports a failed decode", async () => {
  const { first, end } = await advance("Next");
  first.reject(new Error("decode"));
  await vi.waitFor(() => expect(end).toHaveBeenCalledExactlyOnceWith("internal_error", 2));
});

test("leaving the viewer cancels Next even if both images later decode", async () => {
  const { first, last, end, unmount } = await advance("Next");
  unmount();
  first.resolve();
  last.resolve();
  await Promise.all([first.promise, last.promise]);
  expect(end).toHaveBeenCalledExactlyOnceWith("cancelled", 2);
});

test("a destination with no images ends Next immediately", async () => {
  const { end } = await advance("Next", true);
  expect(end).toHaveBeenCalledExactlyOnceWith("ok", 0);
});
