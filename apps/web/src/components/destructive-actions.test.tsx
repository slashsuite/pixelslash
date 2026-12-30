// @vitest-environment happy-dom
import { expect, test, vi } from "vitest";
import { render, screen, waitFor } from "#/test/render";
import { TokenTable as ProjectTokens } from "#/routes/projects/$projectId.settings";
import { TokenTable as PersonalTokens } from "#/routes/settings";
import { IgnoreBoxSettings } from "./ignore-box-settings";
import { ModelSettings } from "./model-settings";
import { OrgTokensPanel } from "./org-tokens";
import { OverrideSettings } from "./override-trail";
import { GithubRepo } from "./project-cards";

const actions = vi.hoisted(() => ({
  box: vi.fn(),
  override: vi.fn(),
  model: vi.fn(),
  repo: vi.fn(),
  org: vi.fn(),
  project: vi.fn(),
  personal: vi.fn(),
}));
vi.mock("#/server/ignore-boxes", () => ({ clearIgnoreBoxFromSettings: actions.box }));
vi.mock("#/server/overrides", () => ({ clearDiffOverride: actions.override }));
vi.mock("#/server/model", () => ({ removeProjectModel: actions.model }));
vi.mock("#/server/github-repo", () => ({ saveGithubRepo: actions.repo }));
vi.mock("#/server/org-token-fns", () => ({ revokeOrgTokenFn: actions.org }));
vi.mock("#/server/fns", () => ({ revokeToken: actions.project }));
vi.mock("#/server/account", () => ({ revokePersonalToken: actions.personal }));
vi.mock("#/server/env", () => import("#/test/render").then((m) => m.serverEnv));
vi.mock("#/server/session", () => import("#/test/render").then((m) => m.serverSession));

const now = new Date("2025-07-01");
const token = {
  id: "t",
  name: "Build",
  prefix: "test",
  createdAt: now,
  lastUsedAt: null,
  revokedAt: null,
};
const shot = { name: "Home", variant: null, by: "owner", at: now, snippet: "{}" };
const projectId = "p";

test.each([
  {
    action: "clear an ignore box",
    ui: (
      <IgnoreBoxSettings
        projectId={projectId}
        hydrated
        boxes={[{ ...shot, id: "box", rect: { x: 0, y: 0, width: 10, height: 10 }, cleared: null }]}
        trail={[]}
      />
    ),
    label: "Clear",
    busy: "Clearing…",
    request: actions.box,
    data: { projectId, boxId: "box" },
  },
  {
    action: "clear an override",
    ui: (
      <OverrideSettings
        projectId={projectId}
        hydrated
        overrides={{
          list: [{ ...shot, options: { threshold: 0.1 } }],
          changes: [],
          boxes: [],
          exported: "{}",
        }}
      />
    ),
    label: "Clear",
    busy: "Clearing…",
    request: actions.override,
    data: { projectId, name: "Home", variant: null },
  },
  {
    action: "remove a model",
    ui: (
      <ModelSettings
        scope={{ kind: "project", projectId }}
        hydrated
        saved={{ baseUrl: "http://localhost", model: "test", keySet: true, autoPassNoise: false }}
      />
    ),
    label: "Remove model and key",
    busy: "Removing…",
    request: actions.model,
    data: { projectId },
  },
  {
    action: "disconnect a repo",
    ui: <GithubRepo projectId={projectId} repo="acme/web" configured comment={false} />,
    label: "Disconnect acme/web",
    busy: "Disconnecting…",
    request: actions.repo,
    data: { projectId, repo: null },
  },
  {
    action: "revoke an org token",
    ui: <OrgTokensPanel orgId="org" orgName="Acme" isOwner hydrated tokens={[token]} />,
    label: "Revoke Build",
    busy: "Revoking…",
    request: actions.org,
    data: { tokenId: token.id },
  },
  {
    action: "revoke a project token",
    ui: <ProjectTokens tokens={[token]} hydrated />,
    label: "Revoke",
    busy: "Revoking…",
    request: actions.project,
    data: { tokenId: token.id },
  },
  {
    action: "revoke a personal token",
    ui: <PersonalTokens tokens={[{ ...token, expiresAt: null }]} now={now} hydrated />,
    label: "Revoke Build",
    busy: "Revoking…",
    request: actions.personal,
    data: { tokenId: token.id },
  },
])("$action only once while the request is pending", async ({ ui, label, busy, request, data }) => {
  const pending = Promise.withResolvers<void>();
  request.mockReturnValue(pending.promise);
  const { user } = await render(ui);
  const button = screen.getByRole("button", { name: label });
  await user.click(button);
  expect(request).toHaveBeenCalledWith({ data });
  expect(button.textContent).toBe(busy);
  expect(button.getAttribute("aria-busy")).toBe("true");
  expect(button.hasAttribute("disabled")).toBe(true);
  await user.click(button);
  expect(request).toHaveBeenCalledTimes(1);
  pending.resolve();
  await waitFor(() =>
    expect(screen.getByRole("button", { name: label }).hasAttribute("disabled")).toBe(false),
  );
});
