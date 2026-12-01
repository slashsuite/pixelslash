import { inOrder } from "@slashsuite/pixelslash-engine/in-order";
import { expect } from "vitest";
import { createProject } from "#/db/orgs";
import { issueCiToken, issueUserToken } from "#/db/tokens";
import { signInGithubUser } from "#/db/users";
import { get } from "./test-read";
import { META, call, idOf, newBuild, setup, snapshotForm } from "./test-support";

/** Fixtures for the twin and stale tests on the API (PS-295, PS-297). */

export const PIXEL = {
  ...META,
  platform: "android",
  browser: "Pixel 8 API 35",
  viewport: "412x915",
  fingerprint: {
    image: "external",
    browser: "external",
    fonts: "unknown",
    platform: "android",
    device: "Pixel 8 API 35",
    scale: "2.625",
  },
};
export const WEB = { ...META, name: "Button/primary", theme: "dark" };
export const ANDROID = { ...PIXEL, name: "Button/primary", theme: "dark" };

export type Deps = Parameters<typeof call>[0];

type ApiTwin = Record<string, unknown>;
export type ApiTwinEntry = {
  name: string;
  platform: string;
  twins: ApiTwin[];
  [key: string]: unknown;
};
export type ApiTwins = {
  twin_project: { id: string; name: string } | null;
  linked: ApiTwinEntry[];
  unlinked: ApiTwinEntry[];
};

const isObject = (v: unknown): v is object => typeof v === "object" && v !== null;

const isTwinEntries = (v: unknown): v is ApiTwinEntry[] =>
  Array.isArray(v) &&
  v.every(
    (e: unknown) =>
      isObject(e) &&
      "name" in e &&
      typeof e.name === "string" &&
      "platform" in e &&
      typeof e.platform === "string" &&
      "twins" in e &&
      Array.isArray(e.twins),
  );

/** An object whose `twins` section, when it has one, is shaped as `ApiTwins`. */
function isBuildRead(v: unknown): v is { twins?: ApiTwins } {
  if (!isObject(v)) return false;
  if (!("twins" in v)) return true;
  const twins = v.twins;
  return (
    isObject(twins) &&
    "twin_project" in twins &&
    (twins.twin_project === null || isObject(twins.twin_project)) &&
    "linked" in twins &&
    isTwinEntries(twins.linked) &&
    "unlinked" in twins &&
    isTwinEntries(twins.unlinked)
  );
}

/** A build read, with the `twins` section the shared reply type does not name (it is optional). */
export async function readBuild(deps: Deps, id: string, token: string) {
  const res = await get(deps, `/api/v1/builds/${id}`, token);
  expect(res.status).toBe(200);
  const build: unknown = JSON.parse(JSON.stringify(res.body.build));
  if (!isBuildRead(build)) throw new Error("the build read has a malformed twins section");
  return build;
}

/** The `twins` section of a build that has one. */
export async function readTwins(deps: Deps, id: string, token: string): Promise<ApiTwins> {
  const { twins } = await readBuild(deps, id, token);
  if (!twins) throw new Error("the build carries no twins section");
  return twins;
}

export const jsonOf = async (res: Response): Promise<{ project: Record<string, unknown> }> =>
  await res.json();

/** A finalised build on `token`'s project holding `shots`. */
export async function upload(deps: Deps, token: string, shots: object[], extra: object = {}) {
  const id = await idOf(await call(deps, "POST /api/v1/builds", token, newBuild(extra)));
  await inOrder(shots, async (meta) => {
    const res = await call(deps, `PUT /api/v1/builds/${id}/snapshots`, token, snapshotForm(meta));
    expect(res.status).toBe(200);
    return true;
  });
  const done = await call(
    deps,
    `POST /api/v1/builds/${id}/finalize`,
    token,
    JSON.stringify({ snapshots: shots.length }),
  );
  expect(done.status).toBe(200);
  return id;
}

/** Ada owns Acme (projects `web` and `native`) and Other; Eve belongs to neither. */
export async function world() {
  const base = await setup();
  const { db, acme } = base;
  const native = await createProject(db, acme.user.id, acme.org.id, "native");
  const nativeCi = await issueCiToken(db, acme.user.id, native.id, "ci");
  const ada = await issueUserToken(db, acme.user.id, "laptop", null);
  const eve = await signInGithubUser(db, {
    githubId: 2,
    login: "eve",
    name: null,
    avatarUrl: null,
  });
  const eveToken = await issueUserToken(db, eve.id, "laptop", null);
  return { ...base, native, nativeCi: nativeCi.token, ada: ada.token, eve: eveToken.token };
}

export const putTwin = (deps: Deps, projectId: string, token: string | null, body: object) =>
  call(deps, `PUT /api/v1/projects/${projectId}/twin`, token, JSON.stringify(body));
