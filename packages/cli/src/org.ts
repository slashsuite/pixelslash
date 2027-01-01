import { UploadError, UsageError } from "@slashsuite/pixelslash-engine";
import { RemoteError, str } from "./api.ts";
import { readFlagPairs, takeJson } from "./args.ts";
import { REMOTE_FLAGS, connect, type RemoteDeps } from "./remote.ts";
import type { Io } from "./run.ts";

export const ORG_USAGE = `pixelslash org create NAME [--server URL] [--token-path PATH] [--config FILE] [--json]
Create an organization with a personal token. Pass its id to project create --org.
Exit 0 for a new organization or one you already own, 1 if the server refuses, fails or cannot be reached, 2 on usage error.`;

export async function runOrg(argv: string[], io: Io, deps: RemoteDeps = {}): Promise<number> {
  const [verb, name, ...more] = argv;
  if (verb !== "create" || !name?.trim() || name.startsWith("--"))
    throw new UsageError("need `org create NAME`");
  const { json, rest } = takeJson(more);
  const remote = await connect(readFlagPairs(rest, REMOTE_FLAGS), deps);
  let reply;
  try {
    reply = await remote.client.post("/api/v1/orgs", { name });
  } catch (e) {
    if (e instanceof RemoteError)
      throw new UploadError(e.message.replaceAll(remote.token, "[redacted]"));
    throw e;
  }
  const { body } = reply;
  const output = json
    ? reply.text
    : `${body.created === true ? "created" : "already exists"}: ${str(body.name)} ${str(body.id)}`;
  io.stdout.write(`${output.replaceAll(remote.token, "[redacted]")}\n`);
  return 0;
}
