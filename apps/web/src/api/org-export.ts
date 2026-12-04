import { exportOrg } from "#/db/org-export";
import { exportResponse } from "#/server/org-export";
import type { Ctx } from "./endpoint";
import { Forbidden } from "./validate";

/**
 * `GET /api/v1/orgs/:id/export`: the org's export, as the organizations page downloads it. Only a
 * person exports, and only an owner: a CI or org token is a 403, as is a member who is not an
 * owner; a non-member, or a deleted org, a 404.
 */
export async function exportOrgEndpoint(ctx: Ctx, [orgId = ""]: string[]): Promise<Response> {
  if (ctx.actor.kind !== "user") throw new Forbidden("an org export needs a personal token");
  return exportResponse(await exportOrg(ctx.db, ctx.actor.userId, orgId));
}
