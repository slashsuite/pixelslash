// Run by fresh-connection.test.ts under Node, as `vite preview` runs. A stand-in for workerd answers
// one request with a body and closes the socket (`Connection: close`), while the client has
// not read the body yet, so undici's parser is paused by backpressure when the socket ends. Prints the
// body length the client read; undici 7.26.0 to 7.30.3 instead throw `assert(!this.paused)` from the
// socket's end handler, uncaught, and the process dies (the preview server did, mid-hydration).
import { createServer } from "node:net";
import { resolve } from "node:path";
import { freshConnectionPreview, miniflareUndici } from "./fresh-connection.ts";

// past undici's 64 KiB body buffer, so the parser pauses before the socket ends
const BODY = 70_000;

type RequestPool = {
  request(options: { path: string; method: string; reset: boolean }): Promise<{
    statusCode: number;
    body: { text(): Promise<string> };
  }>;
  close(): Promise<void>;
};
type RequestPoolClass = new (origin: string) => RequestPool;
const isPoolClass = (pool: unknown): pool is RequestPoolClass => typeof pool === "function";

const workerd = createServer((socket) => {
  socket.once("data", () => {
    socket.end(
      `HTTP/1.1 200 OK\r\ncontent-type: text/javascript\r\ncontent-length: ${BODY}\r\nconnection: close\r\n\r\n` +
        "x".repeat(BODY),
    );
  });
});
await new Promise<void>((done) => workerd.listen(0, "127.0.0.1", () => done()));

const root = resolve(import.meta.dirname, "../..");
freshConnectionPreview({ config: { root } });
const { Pool } = miniflareUndici(root);
if (!isPoolClass(Pool)) throw new Error("paused-close: miniflare's undici Pool is not a class");
const address = workerd.address();
if (address === null || typeof address === "string") throw new Error("the stand-in has no port");
const pool = new Pool(`http://127.0.0.1:${address.port}`);
const res = await pool.request({ path: "/assets/index.js", method: "GET", reset: false });
// a slow reader: the browser has not pulled the body yet when workerd ends the socket
await new Promise((done) => setTimeout(done, 300));
const text = await res.body.text();
process.stdout.write(JSON.stringify([res.statusCode, text.length]));
await pool.close();
workerd.close();
