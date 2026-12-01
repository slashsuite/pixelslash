// Run by fresh-connection.test.ts under Node, which is what `vite preview` runs on: Bun's own
// socket handling does not fail the way Node's does. Prints the outcome of two finalizes sent
// one after the other through undici's Pool, the class miniflare sends workerd's requests with.
import { createServer } from "node:http";
import type { Socket } from "node:net";
import { resolve } from "node:path";
import {
  freshConnectionPerRequest,
  freshConnectionPreview,
  miniflareUndici,
} from "./fresh-connection.ts";

const HOLD_MS = 200;

/** What the repro uses of undici's `Pool`: one request at a time, then close. */
type RequestPool = {
  request(options: { path: string; method: string; reset: boolean }): Promise<{
    statusCode: number;
    body: { text(): Promise<string> };
  }>;
  close(): Promise<void>;
};
type RequestPoolClass = new (
  origin: string,
  options: { keepAliveTimeout: number; keepAliveMaxTimeout: number },
) => RequestPool;

// `miniflareUndici` has already checked that `Pool` is a class with a dispatch.
const isPoolClass = (pool: unknown): pool is RequestPoolClass => typeof pool === "function";

// workerd closes the connection a moment after it answers. A clock cannot stand in for that: a
// loaded host lags past any delay between the first answer and the second send, and the second
// request then finds the socket already gone and opens a fresh one. What the CT's close does to the
// client is fail a request that was dispatched on the kept socket, so the server does exactly that:
// the first request on a socket is answered, a second one on the same socket is cut off unanswered.
const requestsOn = new WeakMap<Socket, number>();
const workerd = createServer((req, res) => {
  req.resume();
  const count = (requestsOn.get(req.socket) ?? 0) + 1;
  requestsOn.set(req.socket, count);
  if (count > 1) {
    req.socket.destroy();
    return;
  }
  setTimeout(() => {
    res.writeHead(200, { "content-type": "application/json" });
    res.end('{"status":"done"}');
  }, HOLD_MS);
});
await new Promise<void>((done) => workerd.listen(0, "127.0.0.1", () => done()));

const root = resolve(import.meta.dirname, "../..");
const { Pool } = miniflareUndici(root);
if (!isPoolClass(Pool)) throw new Error("fresh-connection: miniflare's undici Pool is not a class");
// the plugin's own preview hook, as `vite preview` calls it
if (freshConnectionPerRequest().configurePreviewServer !== freshConnectionPreview)
  throw new Error("fresh-connection: the plugin's preview hook is not freshConnectionPreview");
if (process.argv[2] === "fresh") freshConnectionPreview({ config: { root } });

const address = workerd.address();
if (address === null || typeof address === "string") throw new Error("the stand-in has no port");
const pool = new Pool(`http://127.0.0.1:${address.port}`, {
  keepAliveTimeout: 1000,
  keepAliveMaxTimeout: 1000,
});
const outcomes: unknown[] = [];
/** The `i`th of the two finalizes, sent once the one before it has its outcome. */
async function finalize(i: number): Promise<void> {
  if (i >= 2) return;
  // the CLI's next finalize reaches the pool a few ms after the first one is answered
  if (i > 0) await new Promise((done) => setTimeout(done, 5));
  try {
    // miniflare sends `reset: false` on every request
    const res = await pool.request({ path: "/finalize", method: "POST", reset: false });
    await res.body.text();
    outcomes.push(res.statusCode);
  } catch (error) {
    const code = typeof error === "object" && error !== null && "code" in error ? error.code : null;
    outcomes.push(code ?? String(error));
  }
  return finalize(i + 1);
}
await finalize(0);
process.stdout.write(JSON.stringify(outcomes));
await pool.close();
workerd.close();
