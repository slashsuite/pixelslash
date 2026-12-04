import { createFileRoute } from "@tanstack/react-router";
import { ForbiddenError, NotFoundError } from "#/db/db";
import { exportOrg } from "#/db/org-export";
import { database } from "#/server/env";
import { exportResponse } from "#/server/org-export";
import { viewer } from "#/server/session";

/**
 * An org's export as a JSON download, for its owners: projects, builds, review decisions, flaky
 * shots and the review-UI config, no images. Signed out is a 401, a member who is not an owner a
 * 403, and a non-member or a deleted org a 404.
 */
export const Route = createFileRoute("/orgs/$orgId/export.json")({
  server: {
    handlers: {
      GET: async ({ params }) => {
        const user = await viewer();
        if (!user) return new Response("sign in to export", { status: 401 });
        try {
          return exportResponse(await exportOrg(database(), user.id, params.orgId));
        } catch (error) {
          if (error instanceof ForbiddenError) return new Response("owners only", { status: 403 });
          if (error instanceof NotFoundError) return new Response("not found", { status: 404 });
          throw error;
        }
      },
    },
  },
});
