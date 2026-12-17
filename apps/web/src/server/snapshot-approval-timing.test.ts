import { pixelsOf } from "#/db/approved-earlier";
import { context } from "#/diff/test-builds";
import { info } from "#/lib/log";
import { must } from "#/test/must";
import { expect, test, vi } from "vitest";
import { loadSnapshotPage, snapshotPageFor } from "./snapshot-page";
import { clock, mainCounts, scannedApprovalChain } from "./snapshot-timing-kit";

vi.mock("#/lib/log", () => ({ info: vi.fn(), warn: vi.fn() }));
vi.mock("#/server/env", () => ({ imageSigningSecret: () => "test-signing-secret" }));

test("late approval reads add up and matching main keys skip pixels", async () => {
  const { ctx, current, row, first } = await scannedApprovalChain(1, 7, false);
  const data = { projectId: ctx.projectId, buildId: current.id, snapshotId: row.id };
  vi.mocked(info).mockClear();
  const untimed = await snapshotPageFor(ctx.db, ctx.acme.user, data);
  expect(untimed.snapshot.approvedEarlier?.buildId).toBe(first.id);
  await loadSnapshotPage(ctx.db, async () => ctx.acme.user, data, clock(2));
  expect(info).toHaveBeenCalledTimes(1);
  const event: unknown = JSON.parse(must(vi.mocked(info).mock.calls[0])[0]);
  expect(event).toHaveProperty("counts", {
    ...mainCounts,
    a11yScanned: 1,
    a11yQueries: 1,
    approvalQueries: 8,
    approvalCalls: 8,
    approvalHops: 7,
    approvalFirstHopRows: 1,
    approvalHopRestIds: 2,
    approvalHopRestChunks: 2,
    approvalHopRestRows: 2,
    ...Object.fromEntries(
      [0, 1, 2, 3, 4].flatMap((h) =>
        ["Ids", "Chunks", "Rows"].map((k) => [`approvalHop${h}${k}`, 1]),
      ),
    ),
  });
  expect(event).toMatchObject({
    stagesMs: { "buildView.approvalHop4": 2, "buildView.approvalHopRest": 4 },
  });
  for (const key of ["approvalHop5", "approvalPixels", "approvalDefaultBranch"])
    expect(event).not.toHaveProperty(["stagesMs", `buildView.${key}`]);
});

test("content-addressed pixels report zero owners, chunks and rows", async () => {
  const ctx = await context();
  const count = vi.fn();
  const key = `images/${"a".repeat(64)}.png`;
  await pixelsOf(ctx.db, [key, key], {
    time: (_part, fn) => fn(),
    count,
  });
  expect(count).toHaveBeenCalledTimes(4);
  expect(Object.fromEntries(count.mock.calls)).toEqual({
    approvalPixelsKeys: 1,
    approvalPixelsOwners: 0,
    approvalPixelsChunks: 0,
    approvalPixelsRows: 0,
  });
});
