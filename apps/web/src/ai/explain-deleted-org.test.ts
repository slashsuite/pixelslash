import { eq } from "drizzle-orm";
import { describe, expect, test } from "vitest";
import { orgs } from "#/db/schema";
import { consumerDeps, context, onlyShot, sha, upload } from "#/diff/test-builds";
import { consumeExplain } from "./explain-queue";
import { memoryQueue } from "./explain-queue-kit";
import { stubModel, twoChanges, white, withModel } from "./explain-test-kit";

/** An org deleted while its shots wait on the explain queue: nothing of it goes to the model. */
describe("the explain queue after the org is deleted", () => {
  test("its jobs are acked without a call to the model", async () => {
    const ctx = await context();
    await withModel(ctx, false);
    await upload(ctx, { branch: "main", commit: sha(1), shots: [{ png: white }] });
    const queue = memoryQueue();
    const { sent, modelFetch } = stubModel();
    const build = await upload(
      ctx,
      { branch: "feat/x", commit: sha(2), mergeBase: sha(1), shots: [{ png: twoChanges }] },
      { modelFetch, queue },
    );
    expect(queue.waiting.length).toBeGreaterThan(0);
    await ctx.db.update(orgs).set({ deletedAt: new Date() }).where(eq(orgs.id, ctx.orgId));
    const settled: string[] = [];
    await consumeExplain(
      consumerDeps({ db: ctx.db, blobs: ctx.scoped, modelFetch }),
      queue.waiting.splice(0).map(({ body, attempts }) => ({
        body,
        attempts,
        ack: () => void settled.push(`ack ${body.kind}`),
        retry: () => void settled.push(`retry ${body.kind}`),
      })),
    );
    expect(settled).toEqual(["ack shot"]);
    expect(sent).toHaveLength(0);
    expect(queue.waiting).toEqual([]);
    expect((await onlyShot(ctx, build)).aiReview).toBeNull();
  });
});
