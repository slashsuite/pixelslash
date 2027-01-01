import { ensureOrg } from "#/db/orgs";
import { failWith } from "./api-error";
import type { Ctx } from "./endpoint";
import { jsonBody } from "./json-body";
import { API_VERSION } from "./read";
import { BadRequest, Forbidden, object, projectName } from "./validate";

export async function createOrgByName(ctx: Ctx): Promise<Response> {
  if (ctx.actor.kind !== "user")
    throw new Forbidden("creating an organization requires a personal token");
  const fields = object(await jsonBody(ctx.request), "body");
  if (Object.keys(fields).some((key) => key !== "name")) throw new BadRequest("expected only name");
  const result = await ensureOrg(ctx.db, ctx.actor.userId, projectName(fields.name));
  if (!result)
    return failWith(false, {
      status: 409,
      code: "conflict",
      message:
        "You belong to multiple organizations with that name or do not own the matching organization.",
    });
  return Response.json(
    { api_version: API_VERSION, ...result },
    { status: result.created ? 201 : 200 },
  );
}
