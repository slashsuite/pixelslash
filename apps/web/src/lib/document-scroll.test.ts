import { describe, expect, it } from "vitest";
import { keepMovedDocumentScroll } from "./document-scroll";

describe("keepMovedDocumentScroll", () => {
  it("does not restore over a page the reviewer moved before it hydrated", () => {
    const restore = keepMovedDocumentScroll(() => 60);
    expect(restore()).toBe(false);
  });

  it("restores on a document load that has not moved", () => {
    expect(keepMovedDocumentScroll(() => 0)()).toBe(true);
  });

  it("restores on every navigation after the document load, moved or not", () => {
    let y = 60;
    const restore = keepMovedDocumentScroll(() => y);
    restore();
    expect(restore()).toBe(true);
    y = 0;
    expect(restore()).toBe(true);
  });

  it("keeps the server's restore script", () => {
    expect(keepMovedDocumentScroll(() => undefined)()).toBe(true);
  });
});
