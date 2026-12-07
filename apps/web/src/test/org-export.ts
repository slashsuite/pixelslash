import { exportOrg } from "#/db/org-export";
import type { OrgExport } from "#/db/org-export-types";
import { exportResponse } from "#/server/org-export";

/** The export as a client reads it: the whole download, parsed. */
export async function readExport(...args: Parameters<typeof exportOrg>): Promise<OrgExport> {
  return exportResponse(await exportOrg(...args)).json();
}
