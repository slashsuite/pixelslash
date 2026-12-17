import { CHANGED, SHA_MAIN, SHA_WORK, WHITE, uploadBuild } from "./api-upload";
import { expect, open, test } from "./fixtures";
import { SENTRY_INGEST, SERVER } from "./ports";

// The run's Worker has a DSN pointing at e2e/sentry-ingest.ts (vite.config.ts), so the review app
// reports to a sink the spec can read (PS-227).

const COOKIE_SECRET = "browsercookiesecret";
const TOKEN = "psu_0123456789abcdefSECRET";
const PNG =
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==";

async function envelopes(): Promise<string[]> {
  const reply = await fetch(`${SENTRY_INGEST}/envelopes`);
  const body: unknown = await reply.json();
  return Array.isArray(body) ? body.map(String) : [];
}

test("a browser error reaches Sentry with release and environment, and no cookie, token or image", async ({
  page,
  context,
}) => {
  await context.addCookies([{ name: "ps_session", value: COOKIE_SECRET, url: SERVER }]);
  await open(page, "/");

  // The reporter loads after hydration, so throw until it is listening; each message differs, so
  // none is dropped as a repeat.
  let attempt = 0;
  await expect
    .poll(
      async () => {
        attempt += 1;
        const message = `e2e browser error ${attempt} ${TOKEN} data:image/png;base64,${PNG}`;
        await page.evaluate((text) => {
          // oxlint-disable-next-line no-restricted-globals -- not a wait: a throw from a task is how the page raises an uncaught error, which a throw inside evaluate is not
          setTimeout(() => {
            throw new Error(text);
          });
        }, message);
        return (await envelopes()).filter((text) => text.includes("e2e browser error")).length;
      },
      { intervals: [250] },
    )
    .toBeGreaterThan(0);

  const sent = (await envelopes()).filter((text) => text.includes("e2e browser error"));
  const text = sent.join("\n");
  expect(text).toContain('"release":"e2e"');
  expect(text).toContain('"environment":"e2e"');
  for (const secret of [COOKIE_SECRET, TOKEN, PNG, "ps_session"]) {
    expect(text, `the envelope carries ${secret}`).not.toContain(secret);
  }
});

const shots = (png: Buffer) => ["first", "second", "third"].map((name) => ({ name, png }));
function reviewLink(href: string | null) {
  if (!href) throw new Error("Missing review link");
  return href;
}

test("review Next reports image readiness without signed image queries", async ({
  page,
  provision,
}) => {
  const { projectId, token } = await provision();
  await uploadBuild(token, { branch: "main", commitSha: SHA_MAIN }, shots(WHITE));
  const build = await uploadBuild(
    token,
    { branch: "work", commitSha: SHA_WORK, mergeBaseSha: SHA_MAIN, ancestorShas: [SHA_MAIN] },
    shots(CHANGED),
  );
  await open(page, `/projects/${projectId}/builds/${build}`);
  const href = reviewLink(
    await page.getByRole("link", { name: "Review next" }).getAttribute("href"),
  );
  const before = (await envelopes()).length;
  const preload = page.waitForEvent(
    "requestfinished",
    (request) => request.url().includes("_serverFn") && request.url().includes("snapshotId"),
  );
  const signed = page.waitForRequest(
    (request) => request.url().includes("/images/orgs/") && request.url().includes("sig="),
  );
  await open(page, href);
  await signed;
  await preload;
  await expect
    .poll(async () =>
      (await envelopes()).some((text) => text.includes(href) && text.includes("pageload")),
    )
    .toBe(true);
  await page.getByRole("button", { name: "Next shot" }).click();
  await expect(page.getByTestId("position")).toHaveText("shot 2 of 3");
  await expect
    .poll(async () =>
      (await envelopes()).slice(before).find((text) => text.includes("ui.review.next")),
    )
    .toContain("review next");
  const warm = (await envelopes()).slice(before).find((text) => text.includes("ui.review.next"));
  expect(warm).toContain('"image_count":2');
  expect(warm).toContain('"prefetched":true');
  expect(warm).toContain('"status":"ok"');
  const accepted = (await envelopes()).length;
  await page.getByRole("button", { name: "Accept", exact: true }).click();
  await expect(page.getByTestId("position")).toHaveText("shot 3 of 3");
  await expect
    .poll(async () =>
      (await envelopes()).slice(accepted).find((text) => text.includes("ui.review.next")),
    )
    .toContain('"prefetched":false');
  const sent = (await envelopes()).slice(before);
  expect(
    sent.filter((text) => text.includes("ui.review.next") && text.includes('"status":"ok"')),
  ).toHaveLength(2);
  expect(sent.join("\n")).toContain("/images/orgs/");
  expect(sent.join("\n")).not.toMatch(/\?|(?:exp|sig)=/);
});
