// @vitest-environment happy-dom
import { describe, expect, test, vi } from "vitest";
import { shotLabeller } from "#/lib/shot-label";
import { render, screen } from "#/test/render";
import { snapshotView } from "#/test/snapshot-view";
import { ShotCard } from "./shot-card";

// The card's flaky-shot badge imports a server function, which loads the Worker's env and session.
vi.mock("#/server/env", () => import("#/test/render").then((m) => m.serverEnv));
vi.mock("#/server/session", () => import("#/test/render").then((m) => m.serverSession));

/** The card's quiet run of facts, item by item, without the list's aria-hidden separators. */
const chipItems = () =>
  [...screen.getByTestId("shot-chips").querySelectorAll("li")].map((li) =>
    [...li.childNodes]
      .filter((node) => !(node instanceof Element && node.getAttribute("aria-hidden") === "true"))
      .map((node) => node.textContent)
      .join(""),
  );

describe("the build page card's title and chips", () => {
  const names = ["actions-button-with-count", "actions-button-with-label"];
  const labelled = (shared: string[] = []) => {
    const s = snapshotView({
      name: "actions-button-with-count",
      theme: "light",
      viewport: "1280x720",
    });
    return render(
      <ShotCard
        projectId="p1"
        buildId="b1"
        shot={s}
        label={shotLabeller(names)(s.name)}
        src={undefined}
        baseline={false}
        shared={shared}
      />,
    );
  };

  test("the component and the story are one title: the component muted, the story strong", async () => {
    await labelled();
    const title = screen.getByTestId("shot-title");
    expect(title.textContent).toBe("Actions button with Count");
    expect(title.getAttribute("title")).toBe("actions-button-with-count");
    const component = screen.getByTestId("shot-component");
    const story = screen.getByTestId("shot-story");
    expect(component.textContent).toBe("Actions button with");
    expect(story.textContent).toBe("Count");
    expect(title.contains(component)).toBe(true);
    expect(title.contains(story)).toBe(true);
  });

  test("a chip every card shares is left off the card", async () => {
    await labelled(["Desktop 1280x720"]);
    expect(chipItems()).toEqual(["Light"]);
  });

  test("a card with no chip of its own draws no chip row", async () => {
    await labelled(["Light", "Desktop 1280x720"]);
    expect(screen.queryByTestId("shot-chips")).toBeNull();
  });

  test("with nothing shared, every chip is on the card", async () => {
    await labelled();
    expect(chipItems()).toEqual(["Light", "Desktop 1280x720"]);
  });
});
