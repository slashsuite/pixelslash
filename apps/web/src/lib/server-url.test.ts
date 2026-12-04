import { describe, expect, it } from "vitest";
import { serverUrlOf } from "./server-url";

const origin = "http://10.0.0.5:3000";

describe("serverUrlOf", () => {
  it("uses the request origin when the public URL is unset, empty or blank", () => {
    expect(serverUrlOf(undefined, origin)).toBe(origin);
    expect(serverUrlOf("", origin)).toBe(origin);
    expect(serverUrlOf("   ", origin)).toBe(origin);
  });

  it("prefers the public URL over the request origin", () => {
    expect(serverUrlOf("https://x", "http://x")).toBe("https://x");
  });

  it("drops trailing slashes", () => {
    expect(serverUrlOf("https://x/", origin)).toBe("https://x");
    expect(serverUrlOf("https://x//", origin)).toBe("https://x");
  });

  it("trims the public URL before it is checked and used", () => {
    expect(serverUrlOf(" https://x ", origin)).toBe("https://x");
  });

  it("falls back to the request origin on a value that is not an http(s) URL", () => {
    expect(serverUrlOf("x.example.com", origin)).toBe(origin);
    expect(serverUrlOf("ftp://x", origin)).toBe(origin);
  });
});
