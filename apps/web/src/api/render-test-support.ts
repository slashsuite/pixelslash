import { expect } from "vitest";
import { TAR_END, tarHeader, tarPadding } from "@slashsuite/pixelslash-engine/bundle-tar";
import type { ApiDeps } from "./handler";
import { call, idOf, newBuild } from "./test-support";

/** What the bundle-render tests share: a plan, a bundle, and opening and sending a bundle build. */

export const PLAN = { storybook: { include: ["ui-*"] }, viewports: [{ width: 1280, height: 720 }] };
const INDEX = { v: 5, entries: { "ui-card--default": { type: "story", id: "ui-card--default" } } };

/** A gzipped ustar of `files`, in order, as the CLI packs a bundle. */
export async function gzTar(files: [string, string][]): Promise<Uint8Array<ArrayBuffer>> {
  const parts: BlobPart[] = [];
  for (const [path, text] of files) {
    const data = new TextEncoder().encode(text);
    parts.push(tarHeader(path, data.length), data, new Uint8Array(tarPadding(data.length)));
  }
  parts.push(TAR_END);
  const gz = new Blob(parts).stream().pipeThrough(new CompressionStream("gzip"));
  return new Uint8Array(await new Response(gz).arrayBuffer());
}

export const bundle = () =>
  gzTar([
    ["index.json", JSON.stringify(INDEX)],
    ["iframe.html", "<html></html>"],
  ]);

/** What the server hands the renderer: the build and its render token. */
export const isJob = (v: unknown): v is { buildId: string; token: string } =>
  typeof v === "object" &&
  v !== null &&
  "buildId" in v &&
  typeof v.buildId === "string" &&
  "token" in v &&
  typeof v.token === "string";

export async function openBundleBuild(deps: ApiDeps, token: string) {
  const res = await call(
    deps,
    "POST /api/v1/builds",
    token,
    newBuild({ render: { kind: "bundle", plan: PLAN } }),
  );
  expect(res.status).toBe(201);
  return idOf(res);
}

export const putBundle = async (
  deps: ApiDeps,
  id: string,
  token: string,
  gz: Uint8Array<ArrayBuffer>,
) => call(deps, `PUT /api/v1/builds/${id}/bundle`, token, new Blob([gz]));
