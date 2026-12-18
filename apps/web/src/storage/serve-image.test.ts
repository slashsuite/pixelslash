import { expect, test } from "vitest";
import { serveSignedImage } from "./serve-image";
import { signedImagePath } from "./signed";

test("image timing ends at the stream handle before any body bytes arrive", async () => {
  const secret = "test";
  const path = await signedImagePath("orgs/o/image.png", secret);
  const stream = new ReadableStream();
  const response = await serveSignedImage(new URL(path, "https://example.test"), {
    secret,
    store: { get: async () => stream },
  });
  expect(response.body).toBe(stream);
  expect(response.headers.get("cache-control")).toBe("private, max-age=300");
  expect(response.headers.get("server-timing")).toMatch(
    /^verify;dur=[\d.]+;desc="Worker clock advances at I\/O", store;dur=[\d.]+;desc="store.get to stream handle, before body read"$/,
  );
});
