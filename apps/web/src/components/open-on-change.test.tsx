// @vitest-environment happy-dom
import { expect, test, vi } from "vitest";
import { basesOf } from "#/lib/viewer-bases";
import { FORMAT, input } from "#/lib/viewer-bases-test-kit";
import { render, screen } from "#/test/render";
import { SnapshotViewer, useViewState } from "./snapshot-viewer";

const given = input({ snapshot: { carriedFrom: null } });
/** A shot that opens on a pair with no change and still differs from main. */
function Viewer() {
  const view = useViewState();
  return (
    <SnapshotViewer
      snapshotId="s"
      bases={basesOf(given, FORMAT)}
      name="about"
      mainUrl={given.images.main}
      branchUrl="/b.png"
      diffUrl={null}
      result={given.snapshot.diffResult}
      removed={false}
      view={view}
      panel={null}
    />
  );
}
test("a reviewer who switches from a pair with no change to one with a change is not scrolled", async () => {
  vi.spyOn(HTMLImageElement.prototype, "complete", "get").mockReturnValue(true);
  vi.spyOn(HTMLImageElement.prototype, "naturalWidth", "get").mockReturnValue(100);
  vi.spyOn(Element.prototype, "getBoundingClientRect").mockReturnValue(
    new DOMRect(0, 5000, 10, 10),
  );
  const scroll = vi.spyOn(window, "scrollTo").mockImplementation(() => {});
  const { user } = await render(<Viewer />);
  await user.click(screen.getByText("Against main"));
  expect(screen.getAllByText(/^change:/).length).toBeGreaterThan(0);
  expect(scroll).not.toHaveBeenCalledWith(expect.objectContaining({ behavior: "instant" }));
});
