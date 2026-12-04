import type { OrgExport } from "#/db/org-export-types";

/* The org export as a download: what the browser route and the API answer alike. */

/** The download's file name: the org's name as a slug, or its id when the name has no letter or digit. */
export function exportFileName(org: { id: string; name: string }): string {
  const slug = org.name
    .normalize("NFKD")
    .replaceAll(/\p{M}/gu, "")
    .toLowerCase()
    .replaceAll(/[^a-z0-9]+/g, "-")
    .replaceAll(/^-+|-+$/g, "")
    .slice(0, 60)
    .replace(/-+$/, "");
  const safeId = org.id.replaceAll(/[^A-Za-z0-9-]/g, "");
  return `${slug || safeId || "org"}-export.json`;
}

/** The export as a JSON attachment the browser saves, never cached. */
export function exportResponse(body: OrgExport): Response {
  return new Response(JSON.stringify(body, null, 2), {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="${exportFileName(body.org)}"`,
      "cache-control": "no-store",
    },
  });
}
