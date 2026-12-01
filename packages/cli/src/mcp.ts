import {
  CLIENT_VERSION,
  CaptureError,
  DevLockError,
  FigmaError,
  UsageError,
} from "@slashsuite/pixelslash-engine";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
  type CallToolResult,
  type ToolAnnotations,
} from "@modelcontextprotocol/sdk/types.js";
import { RemoteError, fetchBlob, isObj, str, type Reply } from "./api.ts";
import { readFlagPairs } from "./args.ts";
import type { DevDeps } from "./dev.ts";
import { MCP_FLAGS, arg, devTools, pretty, text } from "./mcp-dev.ts";
import { localTools, watchOf } from "./mcp-local.ts";
import { servePrompts } from "./mcp-prompts.ts";
import { REVIEW_TOOLS } from "./mcp-review.ts";
import { loadManifest, parityReport } from "./parity.ts";
import { connect, resolveProject, type Remote } from "./remote.ts";
import type { Io } from "./run.ts";
import { inOrder } from "@slashsuite/pixelslash-engine/in-order";

type Args = Record<string, unknown>;
type Fetch = NonNullable<DevDeps["fetch"]>;
/** What a tool call runs against: the connection, `--project`, and the fetch for images. */
type Ctx = { remote: Remote; project: string | undefined; fetch: Fetch; cwd: string | undefined };
type Tool = {
  description: string;
  properties: Record<string, { type: string; description: string; enum?: string[] }>;
  required?: string[];
  /** Read-only unless it says otherwise: only the review tools write. */
  annotations?: ToolAnnotations;
  call: (ctx: Ctx, args: Args) => Promise<CallToolResult>;
};

type Listed = Pick<Tool, "description" | "required" | "annotations"> & {
  properties: Record<string, object>;
};

/** Each tool as `tools/list` names it; a server tool that sets no annotations is read-only. */
const listed = (tools: Record<string, Listed>) =>
  Object.entries(tools).map(([name, t]) => ({
    name,
    description: t.description,
    inputSchema: { type: "object" as const, properties: t.properties, required: t.required },
    annotations: t.annotations ?? { readOnlyHint: true, openWorldHint: false },
  }));

const PROJECT = {
  type: "string",
  description:
    "Project id or name. Optional when --project, upload.project or a single visible project names it.",
};
const LIMIT = { type: "string", description: "Rows per page, 1 to 100 (the API defaults to 50)." };
const CURSOR = { type: "string", description: "The previous page's next_cursor." };
const SNAPSHOT_ID = { type: "string", description: "A snapshot id, from get_build." };

const STATUSES = ["uploading", "processing", "changes", "passed", "failed", "errored"];
const IMAGES = ["head", "baseline", "diff"] as const;

function need(args: Args, name: string): string {
  const v = arg(args, name);
  if (v === undefined) throw new UsageError(`${name} is required`);
  return v;
}

const reply = (r: Reply): CallToolResult => text(r.text);
const id = (v: string) => encodeURIComponent(v);

async function projectId({ remote, project }: Ctx, args: Args): Promise<string> {
  return id((await resolveProject(remote, arg(args, "project") ?? project)).id);
}

const blob = ({ remote, fetch }: Ctx, url: string): Promise<ArrayBuffer> =>
  fetchBlob(remote.client.server, fetch, url);

const image = async (ctx: Ctx, url: string): Promise<string> =>
  Buffer.from(await blob(ctx, url)).toString("base64");

/**
 * `get_snapshot`: the API's record, plus the layout metrics file (`docs/metrics.md`) inline as
 * `metrics` when the shot has one, so an agent reads the parts without fetching a signed URL.
 * No metrics, no extra field and no extra request. The file is data, not pixels.
 */
async function snapshotRecord(ctx: Ctx, args: Args): Promise<CallToolResult> {
  const r = await ctx.remote.client.get(`/api/v1/snapshots/${id(need(args, "snapshot_id"))}`);
  const shot = r.body.snapshot;
  const url = isObj(shot) ? str(shot.metrics_url) : undefined;
  if (!isObj(shot) || !url) return reply(r);
  const metrics: unknown = JSON.parse(new TextDecoder().decode(await blob(ctx, url)));
  return text(pretty({ ...r.body, snapshot: { ...shot, metrics } }));
}

/** `get_snapshot_images`: the PNGs the shot has, each after a line naming it. */
async function snapshotImages(ctx: Ctx, args: Args): Promise<CallToolResult> {
  const sid = need(args, "snapshot_id");
  const which = arg(args, "which");
  if (which !== undefined && !IMAGES.some((w) => w === which))
    throw new UsageError(`which must be one of ${IMAGES.join(", ")}`);
  const { body } = await ctx.remote.client.get(`/api/v1/snapshots/${id(sid)}`);
  const images = isObj(body.snapshot) && isObj(body.snapshot.images) ? body.snapshot.images : {};
  const content: CallToolResult["content"] = [];
  await inOrder(IMAGES, async (name) => {
    if (which !== undefined && which !== name) return true;
    const url = str(images[name]);
    if (!url) {
      content.push({ type: "text", text: `${name}: none` });
      return true;
    }
    content.push({ type: "text", text: `${name}:` });
    content.push({ type: "image", mimeType: "image/png", data: await image(ctx, url) });
    return true;
  });
  return { content };
}

const TOOLS: Record<string, Tool> = {
  whoami: {
    description: "The server, where the token came from, and who it acts as (GET /api/v1/me).",
    properties: {},
    call: async ({ remote }) => {
      const me = await remote.client.get("/api/v1/me");
      return text(JSON.stringify({ server: remote.client.server, via: remote.via, me: me.body }));
    },
  },
  list_projects: {
    description: "The projects the token can read, with their ids (GET /api/v1/projects).",
    properties: {},
    call: async ({ remote }) => reply(await remote.client.get("/api/v1/projects")),
  },
  list_builds: {
    description:
      "A project's builds, newest first, with counts per group and review state (GET /api/v1/projects/:id/builds).",
    properties: {
      project: PROJECT,
      branch: { type: "string", description: "Only builds of this branch." },
      status: { type: "string", description: "Only builds in this status.", enum: STATUSES },
      limit: LIMIT,
      cursor: CURSOR,
    },
    call: async (ctx, args) => {
      const pid = await projectId(ctx, args);
      return reply(
        await ctx.remote.client.get(`/api/v1/projects/${pid}/builds`, {
          branch: arg(args, "branch"),
          status: arg(args, "status"),
          limit: arg(args, "limit"),
          cursor: arg(args, "cursor"),
        }),
      );
    },
  },
  get_build: {
    description:
      "One build: counts, and every snapshot in review order with its group, diff numbers, regions, review state, and carried_from / approved_earlier. A build with shots on more than one platform also has `twins`: the shots linked across platforms by name + theme and the unlinked ones, with `stale` and `stale_cause` on a twin a web change left unreviewed (GET /api/v1/builds/:id).",
    properties: { build_id: { type: "string", description: "A build id, from list_builds." } },
    required: ["build_id"],
    call: async ({ remote }, args) =>
      reply(await remote.client.get(`/api/v1/builds/${id(need(args, "build_id"))}`)),
  },
  get_parity_view: {
    description:
      "The parity view of one snapshot key (name + theme) of a build: its web, android and ios shots side by side (a platform with no shot is a `missing` column), each with its scale, physical size, source and stale cause; a similarity hint per native column against web (a hint, never a verdict: `score` is null when it cannot be scored); and the metrics comparison, as the sentences `pixelslash parity` prints, with `not_measured` for a side with no metrics file. The server keeps no parity manifest, so declared differences are not applied there: use get_parity for the verdict (GET /api/v1/builds/:id/parity).",
    properties: {
      build_id: { type: "string", description: "A build id, from list_builds." },
      name: { type: "string", description: "The snapshot name, from get_build." },
      theme: { type: "string", description: "The snapshot theme, from get_build." },
    },
    required: ["build_id", "name", "theme"],
    call: async ({ remote }, args) =>
      reply(
        await remote.client.get(`/api/v1/builds/${id(need(args, "build_id"))}/parity`, {
          name: need(args, "name"),
          theme: need(args, "theme"),
        }),
      ),
  },
  get_parity: {
    description:
      "Metrics parity of a build's twin pairs (docs/metrics.md): for each snapshot linked across platforms, the parts and fields whose layout metrics differ beyond tolerance, and the pairs with no metrics file (`not measured`, never drift). The same result as `pixelslash parity --build ID --json`; a drift is a verdict the CLI exits 8 on. Reads the manifest at `manifest`, else pixelslash.parity.json in the working directory when it exists.",
    properties: {
      build_id: { type: "string", description: "A build id, from list_builds." },
      manifest: {
        type: "string",
        description: "A parity manifest path. Optional; defaults as above.",
      },
    },
    required: ["build_id"],
    call: async ({ remote, fetch, cwd }, args) => {
      const { path, manifest } = await loadManifest(arg(args, "manifest"), cwd ?? process.cwd());
      const report = await parityReport(remote, fetch, need(args, "build_id"), {
        manifest,
        label: path,
      });
      return text(pretty(report));
    },
  },
  get_snapshot: {
    description:
      "One snapshot's record, with signed image URLs that expire after 5 minutes. No pixels; use get_snapshot_images for those. A snapshot that came with a layout metrics file (docs/metrics.md) also has it inline as `metrics` (GET /api/v1/snapshots/:id).",
    properties: { snapshot_id: SNAPSHOT_ID },
    required: ["snapshot_id"],
    call: snapshotRecord,
  },
  get_snapshot_images: {
    description:
      "The snapshot's head, baseline and diff PNGs, as images. They are page shots: calling this hands them to the model you run.",
    properties: {
      snapshot_id: SNAPSHOT_ID,
      which: {
        type: "string",
        description: "One image only; all three that exist when absent.",
        enum: [...IMAGES],
      },
    },
    required: ["snapshot_id"],
    call: snapshotImages,
  },
  list_flakes: {
    description:
      "A project's flaky shots, open first, with the evidence of each detection: runs, which differed, regions (GET /api/v1/projects/:id/flakes).",
    properties: { project: PROJECT },
    call: async (ctx, args) => {
      const pid = await projectId(ctx, args);
      return reply(await ctx.remote.client.get(`/api/v1/projects/${pid}/flakes`));
    },
  },
  list_stale: {
    description:
      "A project's stale native twins (PS-297, docs/cli.md): a snapshot of android or ios whose web twin changed and was accepted, with no native shot accepted since. Each has the sentence, the web change behind it (build, who, when) and the native shots to review. `platform` narrows to one (GET /api/v1/projects/:id/stale).",
    properties: {
      project: PROJECT,
      platform: { type: "string", description: "Only this platform.", enum: ["android", "ios"] },
    },
    call: async (ctx, args) => {
      const pid = await projectId(ctx, args);
      return reply(
        await ctx.remote.client.get(`/api/v1/projects/${pid}/stale`, {
          platform: arg(args, "platform"),
        }),
      );
    },
  },
  list_detection_flags: {
    description:
      "The mis-detections reviewers flagged on a project's snapshots, newest first: `missed` or `false_positive`, with the box drawn (GET /api/v1/projects/:id/detection-flags).",
    properties: { project: PROJECT, limit: LIMIT, cursor: CURSOR },
    call: async (ctx, args) => {
      const pid = await projectId(ctx, args);
      return reply(
        await ctx.remote.client.get(`/api/v1/projects/${pid}/detection-flags`, {
          limit: arg(args, "limit"),
          cursor: arg(args, "cursor"),
        }),
      );
    },
  },
  ...REVIEW_TOOLS,
};

const KNOWN_ERRORS = [UsageError, RemoteError, CaptureError, DevLockError, FigmaError];
/** A tool's error the agent reads; anything else is a bug and throws. */
function failed(e: unknown): CallToolResult {
  const known = KNOWN_ERRORS.some((c) => e instanceof c);
  if (known && e instanceof Error) return { ...text(e.message), isError: true };
  throw e;
}

/**
 * The MCP server over `flags`' server and token. It connects on each call, so a server that is
 * down or a token that is missing is a tool error the agent can read, not a server that will not
 * start. The dev tools need no server. `close` ends a dev session the server started.
 */
export function mcpServer(
  flags: Partial<Record<(typeof MCP_FLAGS)[number], string>>,
  deps: DevDeps = {},
  log: Io["stderr"] = process.stderr,
): { server: Server; close: () => Promise<void> } {
  const fetch = deps.fetch ?? globalThis.fetch.bind(globalThis);
  const dev = devTools(flags, deps, log);
  const local = localTools(flags, deps, log);
  const server = new Server(
    { name: "pixelslash", version: CLIENT_VERSION },
    { capabilities: { tools: {}, prompts: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [...listed(TOOLS), ...listed(local), ...listed(dev.tools)],
  }));
  server.setRequestHandler(CallToolRequestSchema, async (req, extra) => {
    const args = req.params.arguments ?? {};
    const devTool = dev.tools[req.params.name];
    if (devTool) return devTool.call(args).catch(failed);
    const fix = local[req.params.name];
    if (fix) return fix.call(args, watchOf(req.params, extra)).catch(failed);
    const tool = TOOLS[req.params.name];
    if (!tool) return { ...text(`unknown tool: ${req.params.name}`), isError: true };
    try {
      const remote = await connect(flags, { ...deps, fetch });
      return await tool.call({ remote, project: flags.project, fetch, cwd: deps.cwd }, args);
    } catch (e) {
      return failed(e);
    }
  });
  servePrompts(server);
  return {
    server,
    close: async () => {
      await dev.close();
      await server.close();
    },
  };
}

/** `pixelslash mcp`: serve on stdin/stdout until the client closes stdin. Nothing else goes to stdout. */
export async function runMcp(argv: string[], io: Io, deps: DevDeps = {}): Promise<number> {
  const flags = readFlagPairs(argv, MCP_FLAGS);
  const { server, close } = mcpServer(flags, deps, io.stderr);
  // The SDK's stdio transport does not watch for the end of stdin; the client hanging up is it.
  const ended = new Promise((done) => process.stdin.once("end", done));
  await server.connect(new StdioServerTransport());
  io.stderr.write("pixelslash mcp: serving on stdio\n");
  await ended;
  await close();
  return 0;
}
