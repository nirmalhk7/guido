import { once } from "node:events";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { createServer } from "node:http";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const browserEnabled = process.env.GUIDO_TEST_BROWSER === "1";

test("portable UI and Playwright compare each ordered pair against a controlled read-only source", {
  skip: !browserEnabled, timeout: 45_000,
}, async (t) => {
  const calls = [];
  const now = Date.now();
  const currentQuoteAt = new Date(now).toISOString();
  const staleQuoteAt = new Date(now - 86_400_000).toISOString();
  const branches = ["san-mateo", "belmont", "sfo"].map((id, index) => ({
    id, name: ["San Mateo test branch", "Belmont test branch", "SFO test branch"][index],
    kind: index === 2 ? "airport" : "non_airport",
    centerToPickup: { minutes: 5 + index, costCents: 200 * index },
    returnToCenter: { minutes: 8 - index, costCents: 100 * index },
  }));
  const stub = createServer((req, res) => {
    const url = new URL(req.url, "http://localhost");
    calls.push({ path: url.pathname, method: req.method, params: Object.fromEntries(url.searchParams) });
    const respond = (data) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(data));
    if (url.pathname === "/no-branches") return respond({ branches: [] });
    if (url.pathname === "/single-branch") return respond({ branches: [branches[0]] });
    if (url.pathname === "/sold-out") return respond({ status: "no_cars" });
    if (url.pathname === "/catalog") {
      return res.writeHead(200, { "content-type": "text/html" }).end(`<!doctype html><title>Synthetic catalog</title>
        <script id="guido-data" type="application/json">${JSON.stringify({ branches })}</script>
        <script>fetch('/checkout', {method: 'POST'});</script><iframe src="/payment"></iframe><img src="/sign-in">`);
    }
    if (url.pathname !== "/quotes") return res.writeHead(500).end("Unexpected route");
    const pair = `${url.searchParams.get("pickupId")}/${url.searchParams.get("returnId")}`;
    if (pair === "san-mateo/sfo") return res.writeHead(503).end();
    if (pair === "belmont/san-mateo") return res.writeHead(302, { location: "/sign-in" }).end();
    if (pair === "sfo/san-mateo") return res.writeHead(200, { "content-type": "text/html" }).end("<title>Verify your browser</title>");
    if (pair === "sfo/sfo") return respond({ status: "no_cars" });
    const base = pair === "belmont/sfo" ? 13000 : pair === "sfo/belmont" ? 12000 : 20000;
    return respond({
      status: "available",
      offers: [{
        id: "economy", vehicle: "Sample economy", carClass: "economy", currency: "USD",
        quotedAt: pair === "sfo/belmont" ? staleQuoteAt : currentQuoteAt,
        sourceUrl: `http://${req.headers.host}/checkout`,
        ...(pair === "san-mateo/belmont" && { supplementalEvidence: [{
          operation: "rate_rules", status: "informational",
          summary: "Supplier rules reported an estimate. Return fees still require verification.",
          sourceUrl: "https://example.com/checkout",
          amounts: { estimateCents: 24000 },
          lineItems: [{ category: "Tax", name: "Synthetic display tax", percentage: 8.3, inclusion: "total" }],
        }] }),
        charges: { base, taxes: "included", airport: 0, oneWay: pair === "san-mateo/belmont" ? null : 0,
          youngDriver: 0, additionalDriver: 0, otherMandatory: 0 },
      }],
    });
  }).listen(0, "127.0.0.1");
  t.after(() => { stub.closeAllConnections(); stub.close(); });
  await once(stub, "listening");
  const stubOrigin = `http://127.0.0.1:${stub.address().port}`;

  const temp = await mkdtemp(join(tmpdir(), "guido-browser-"));
  t.after(() => rm(temp, { recursive: true, force: true }));
  const config = join(temp, "providers.json");
  await writeFile(config, JSON.stringify([
    { id: "enterprise", name: "Controlled Quote Source", limits: { intervalMs: 0 }, sources: [{
      id: "chromium", kind: "playwright", catalogUrl: `${stubOrigin}/catalog`, quoteUrl: `${stubOrigin}/quotes`,
    }] },
  ]));
  const proc = spawn(process.execPath, ["bin/rental-server.ts"], {
    env: { ...process.env, HOST: "127.0.0.1", PORT: "0", GUIDO_RENTAL_CONFIG: config },
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => proc.kill());
  let startup = "";
  const baseUrl = await new Promise((resolve, reject) => {
    proc.once("error", reject);
    proc.once("exit", (code) => reject(new Error(`Guido exited with ${code}.`)));
    proc.stdout.on("data", (data) => {
      startup += data;
      const url = startup.match(/http:\/\/127\.0\.0\.1:\d+/);
      if (url) resolve(url[0]);
    });
  });
  const { chromium } = await import("playwright");
  const browser = await chromium.launch({ executablePath: process.env.GUIDO_CHROMIUM_EXECUTABLE });
  t.after(() => browser.close());
  const page = await browser.newPage();
  const errors = [];
  page.on("pageerror", (error) => errors.push(error.message));
  await page.goto(`${baseUrl}/search`);
  await page.getByRole("heading", { name: "Compare rental car branches" }).waitFor();
  const sampleButton = page.getByRole("button", { name: "Try sample trip" });
  await sampleButton.focus();
  await page.keyboard.press("Enter");
  const sampleHeading = page.getByRole("heading", { name: "San Mateo, Belmont and SFO" });
  await sampleHeading.waitFor();
  await page.waitForFunction(() => {
    const heading = document.getElementById("results-title");
    return heading === document.activeElement && heading.getBoundingClientRect().top < window.innerHeight / 2;
  });
  await page.getByText("Recommended among checked offers").waitFor();
  assert.equal(calls.length, 0, "Offline fixtures must not contact the configured provider");

  await page.getByLabel("Pickup city or area").fill("San Mateo");
  await page.getByLabel("Pickup date and time").fill("2030-06-15T10:00");
  await page.getByLabel("Return date and time").fill("2030-06-18T11:00");
  assert.deepEqual(await page.getByLabel("UTC offset").evaluateAll((fields) => fields.map((field) => field.value)), ["", ""]);
  const [response] = await Promise.all([
    page.waitForResponse((response) => response.url().endsWith("/api/rental-search")),
    page.getByRole("button", { name: "Search rental branches" }).click(),
  ]);
  assert.equal(response.status(), 200, await response.text());
  const result = await response.json();
  assert.equal(result.recommendation, "enterprise/belmont/sfo/economy");
  assert.equal(result.options[0].source.id, "chromium");
  assert.equal(result.options[0].source.url, `${stubOrigin}/quotes`);
  assert.equal(result.options[0].offer.quotedAt, currentQuoteAt);
  const stale = result.options.find(({ id }) => id === "enterprise/sfo/belmont/economy");
  assert.equal(stale.offer.quotedAt, staleQuoteAt);
  assert.equal(stale.knownRentalCents, 12000);
  assert.equal(stale.rank, null);
  assert.equal(stale.estimatedTotalCents, null);
  await page.getByText("Supplier quote was already more than 60 minutes old when checked.", { exact: true }).waitFor();
  const provisional = result.options.find(({ id }) => id === "enterprise/san-mateo/belmont/economy");
  assert.equal(provisional.estimatedTotalCents, null);
  assert.equal(provisional.offer.supplementalEvidence[0].sourceUrl, `${stubOrigin}/quotes`);
  const coverage = result.coverage.find(({ supplierId }) => supplierId === "enterprise");
  assert.deepEqual(result.coverage.filter(({ supplierId }) => supplierId !== "enterprise").map(({ status }) => status),
    ["unverified", "unverified"]);
  assert.equal(coverage.pairsChecked, 9);
  assert.equal(coverage.pairs.filter(({ status }) => status === "unavailable").length, 3);
  assert.equal(coverage.pairs.filter(({ status }) => status === "no_cars").length, 1);
  assert.equal(coverage.pairs.filter(({ status }) => status === "partial").length, 2);
  const quoteCalls = calls.filter(({ path }) => path === "/quotes");
  assert.equal(calls.length, 10);
  assert.equal(quoteCalls.length, 9);
  assert.ok(calls.every(({ method }) => method === "GET"));
  assert.deepEqual(calls.find(({ path }) => path === "/catalog").params, { area: "San Mateo", currency: "USD" });
  const expected = new Set(branches.flatMap(({ id }) => branches.map((dropoff) => `${id}/${dropoff.id}`)));
  for (const { params: { pickupId, returnId, ...input } } of quoteCalls) {
    assert.ok(expected.delete(`${pickupId}/${returnId}`), "Each ordered pair must be quoted exactly once");
    assert.deepEqual(input, {
      pickupAt: "2030-06-15T10:00:00-07:00", returnAt: "2030-06-18T11:00:00-07:00",
      currency: "USD", driverAge: "30", drivers: "1",
    });
  }
  assert.equal(expected.size, 0);

  await page.getByText("Controlled Quote Source · Partial coverage · 9/9 combinations attempted").click();
  await page.getByText("San Mateo test branch → SFO test branch · Unavailable").waitFor();
  await page.getByText("Price and quote details").first().click();
  await page.getByText("Quoted", { exact: false }).first().waitFor();
  await page.getByText("Supplier rules and counter evidence").click();
  await page.getByText("Synthetic display tax", { exact: false }).waitFor();
  await page.getByText("Reported estimate", { exact: true }).waitFor();
  const noCarsSummary = page.getByRole("status").filter({ hasText: "Suppliers reported no cars" });
  assert.equal(await noCarsSummary.count(), 0, "Do not show the empty result summary alongside offers");

  await t.test("the empty result summary reflects confirmed no-car results alongside empty branch catalogs", async () => {
    for (const soldOut of [true, false]) {
      await writeFile(config, JSON.stringify(["hertz", "avis", "enterprise"].map((id) => ({
        id, limits: { intervalMs: 0 }, sources: [{
          id: "chromium", kind: "playwright",
          catalogUrl: `${stubOrigin}/${soldOut && id === "enterprise" ? "single-branch" : "no-branches"}`,
          quoteUrl: `${stubOrigin}/sold-out`,
        }],
      }))));
      const [response] = await Promise.all([
        page.waitForResponse((response) => response.url().endsWith("/api/rental-search")),
        page.getByRole("button", { name: "Search rental branches" }).click(),
      ]);
      assert.equal(response.status(), 200, await response.text());
      const { options, coverage } = await response.json();
      assert.deepEqual(options, []);
      assert.deepEqual(coverage.map(({ status }) => status),
        ["no_matching_branches", "no_matching_branches", soldOut ? "no_cars" : "no_matching_branches"]);
      const summary = soldOut ? "Enterprise · No cars for checked combinations" : "Enterprise · No matching branches";
      await page.getByText(summary, { exact: false }).waitFor();
      if (soldOut) await noCarsSummary.waitFor({ timeout: 3000 });
      else assert.equal(await noCarsSummary.count(), 0, "An empty branch catalog does not confirm that cars sold out");
    }
  });

  await t.test("unverified zones and reversed real chronology block before sending a quote request", async () => {
    const originalCalls = calls.length;
    const requests = [];
    page.on("request", (request) => {
      if (request.url().endsWith("/api/rental-search")) requests.push(request.url());
    });
    await page.getByLabel("Return city or area").fill("Boston");
    await page.getByRole("button", { name: "Search rental branches" }).click();
    await page.getByText("Return: enter that location’s UTC offset for this date.").waitFor();
    await page.getByLabel("UTC offset").nth(1).fill("-04:00");
    await page.getByLabel("Return date and time").fill("2030-06-15T11:00");
    await page.getByRole("button", { name: "Search rental branches" }).click();
    await page.getByText("Return must be after pickup.").waitFor();
    assert.equal(requests.length, 0);
    assert.equal(calls.length, originalCalls);
  });

  for (const count of [27, 18]) {
    await t.test(`show more keeps keyboard focus in ${count} fixture offers`, async () => {
      await checkOfferPagination(page, result, count);
    });
  }

  await page.getByRole("link", { name: "Audit-trail demo" }).click();
  await page.getByRole("link", { name: "Search rentals" }).waitFor();
  assert.deepEqual(errors, []);
  assert.equal((await fetch(`${baseUrl}/api/book`, { method: "POST" })).status, 405);
});

async function checkOfferPagination(page, result, count) {
  const first = result.options[0];
  const options = Array.from({ length: count }, (_, index) => ({
    ...first, id: `fixture-${index + 1}`, rank: index + 1,
    offer: { ...first.offer, vehicle: `Fixture car ${index + 1}` },
  }));
  await page.route("**/api/rental-search", (route) => route.fulfill({
    json: { ...result, environment: "fixture", options, recommendation: options[0].id },
  }), { times: 1 });
  await page.getByRole("button", { name: "Try sample trip" }).click();
  const headings = page.getByRole("heading", { name: /Fixture car / });
  const prices = page.getByText("Price and quote details", { exact: true });
  const more = page.getByRole("button", { name: /^Show more offers/ });
  await headings.nth(11).waitFor();
  assert.equal(await headings.count(), 12);
  await prices.first().click();
  const firstPrice = await prices.first().elementHandle();

  for (let shown = 12; shown < count; shown += 12) {
    await more.focus();
    const before = await page.evaluate(() => window.scrollY);
    await page.keyboard.press("Enter");
    await headings.nth(shown).waitFor();
    const heading = headings.nth(shown);
    const focus = await heading.evaluate(async (element) => {
      await new Promise((resolve) => requestAnimationFrame(() => requestAnimationFrame(resolve)));
      return { focused: element === document.activeElement, active: document.activeElement.tagName, scroll: window.scrollY };
    });
    await page.keyboard.press("Tab");
    const correctTab = await prices.nth(shown).evaluate((element) => element === document.activeElement);
    assert.ok(focus.focused && correctTab, `Offer ${shown + 1}: focus was on ${focus.active}; Tab reached its price details: ${correctTab}`);
    assert.equal(focus.scroll, before);
    assert.equal(await headings.count(), Math.min(shown + 12, count));
    assert.ok(await firstPrice.evaluate((element) => element.isConnected && element.parentElement.open));
  }
  assert.equal(await more.count(), 0);
}
