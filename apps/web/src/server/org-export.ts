import { AsyncLocalStorage } from "node:async_hooks";
import type { OrgExportText } from "#/db/org-export";
import { reportError } from "./sentry";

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

/**
 * `parts` as a byte stream, each read when the client has taken the one before. A read that fails
 * errors the stream, so the download fails instead of ending as a file that looks whole. No caller
 * is left to catch it by then, so it is reported here, in the request's own context (`bind`), which
 * is how Sentry keeps the request open until the report is sent. A client that went away closed the
 * stream itself, so what its last read gives, or fails with, is dropped.
 */
function streamOf(parts: OrgExportText["parts"]): ReadableStream<Uint8Array> {
  const encoder = new TextEncoder();
  let cancelled = false;
  return new ReadableStream<Uint8Array>({
    pull: AsyncLocalStorage.bind(
      async (controller: ReadableStreamDefaultController<Uint8Array>) => {
        try {
          const next = await parts.next();
          if (cancelled) return;
          if (next.done) controller.close();
          else controller.enqueue(encoder.encode(next.value));
        } catch (error) {
          if (cancelled) return;
          reportError(error, { area: "org-export" });
          controller.error(error);
        }
      },
    ),
    cancel: async () => {
      cancelled = true;
      await parts.return();
    },
  });
}

/** The export as a JSON attachment the browser saves, never cached. */
export function exportResponse({ org, parts }: OrgExportText): Response {
  return new Response(streamOf(parts), {
    headers: {
      "content-type": "application/json; charset=utf-8",
      "content-disposition": `attachment; filename="${exportFileName(org)}"`,
      "cache-control": "no-store",
    },
  });
}
