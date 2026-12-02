import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { structuredTool } from "../lib/rental/providers/structured.ts";

const brands = ["hertz", "avis", "enterprise"];
const trip = {
  origin: { area: "San Mateo" }, destination: { area: "SFO" },
  pickupAt: "2027-01-14T09:00:00-08:00", returnAt: "2027-01-16T10:00:00-08:00",
  preferences: { oneWay: true, driverAge: 29, drivers: 1, carClass: "economy", minSeats: 4 },
};

test("structured live mode accepts only reconciled exact-pair quotes from all three configured sources", { timeout: 20_000 }, async (t) => {
  const calls = [];
  const stub = createServer(async (req, res) => {
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const input = JSON.parse(Buffer.concat(chunks).toString() || "null");
    const respond = (data) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(data));
    const [, brand, action] = req.url.split("/");
    calls.push({ brand, action, method: req.method, input });
    const branch = (id, kind) => ({
      id, kind, name: `${brand} ${id}`,
      centerToPickup: { minutes: 5, costCents: 300 }, returnToCenter: { minutes: 8, costCents: 200 },
    });
    if (action === "catalog") {
      return respond({ branches: [branch("belmont", "non_airport"), branch("sfo", "airport")] });
    }
    if (action === "redirected") return res.writeHead(500).end("Must not follow");
    const pair = `${input.pickupId}/${input.returnId}`;
    if (brand === "hertz" && pair === "sfo/belmont") {
      return res.writeHead(307, { location: "/hertz/redirected" }).end();
    }
    const request = { ...input };
    if (brand === "avis" && pair === "sfo/belmont") {
      request.pickupId = "belmont";
      request.returnId = "sfo";
    }
    if (brand === "enterprise" && pair === "sfo/sfo") {
      request.drivers = 2;
      return respond({ request, quote: { status: "no_cars" } });
    }
    const base = pair === "belmont/sfo" ? { avis: 12000, hertz: 13000, enterprise: 14000 }[brand] : 20000;
    const oneWay = input.pickupId === input.returnId ? 0 : 1500;
    const mismatch = brand === "enterprise" && pair === "sfo/belmont";
    const provisional = brand === "hertz" && pair === "belmont/belmont";
    return respond({ request, quote: {
      status: "available",
      offers: [{
        id: "economy", vehicle: "Synthetic economy", currency: input.currency, carClass: "economy", seats: 4,
        quotedAt: new Date().toISOString(), providerReference: `${brand}-reference`,
        supplierEstimateCents: base + 1100 + oneWay - Number(mismatch),
        sourceUrl: "https://example.com/secret?token=never-render",
        charges: { base, taxes: 1100, airport: 0, oneWay: provisional ? null : oneWay,
          youngDriver: 0, additionalDriver: 0, otherMandatory: 0 },
      }],
    } });
  }).listen(0, "127.0.0.1");
  t.after(() => { stub.closeAllConnections(); stub.close(); });
  await once(stub, "listening");

  const directory = await mkdtemp(join(tmpdir(), "guido-structured-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const configPath = join(directory, "providers.json");
  const endpoint = (brand, path) => `http://127.0.0.1:${stub.address().port}/${brand}/${path}`;
  await writeFile(configPath, JSON.stringify(brands.map((id) => ({
    id, limits: { intervalMs: 0 }, sources: [{
      id: "synthetic", kind: "structured", catalogUrl: endpoint(id, "catalog"), quoteUrl: endpoint(id, "quotes"),
    }],
  }))));
  const proc = spawn(process.execPath, ["bin/rental-server.ts"], {
    env: { ...process.env, HOST: "127.0.0.1", PORT: "0", GUIDO_RENTAL_CONFIG: configPath },
    stdio: ["ignore", "pipe", "inherit"],
  });
  t.after(() => proc.kill());
  let startup = "";
  const url = await new Promise((resolve, reject) => {
    proc.once("error", reject);
    proc.once("exit", (code) => reject(new Error(`Guido exited with ${code}.`)));
    proc.stdout.on("data", (chunk) => {
      startup += chunk;
      const matched = startup.match(/http:\/\/127\.0\.0\.1:\d+/);
      if (matched) resolve(matched[0]);
    });
  });
  const response = await fetch(url + "/api/rental-search", {
    method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ trip, environment: "live" }),
  });
  assert.equal(response.status, 200);
  const result = await response.json();
  const options = result.options;
  const winner = options.find(({ rank }) => rank === 1);
  assert.equal(winner.id, "avis/belmont/sfo/economy");
  assert.equal(winner.estimatedTotalCents, 15100);
  assert.equal(winner.offer.providerReference, "avis-reference");
  assert.equal(winner.source.url, endpoint("avis", "quotes"));
  assert.equal(JSON.stringify(result).includes("never-render"), false);
  assert.deepEqual([...new Set(options.filter(({ rank }) => rank !== null).map((x) => x.supplier))].sort(), ["Avis", "Enterprise", "Hertz"]);
  assert.equal(options.find(({ id }) => id === "hertz/belmont/belmont/economy").rank, null);
  assert.equal(options.some(({ id }) => id.includes("/sfo/belmont/") || id === "enterprise/sfo/sfo/economy"), false);
  assert.ok(calls.every(({ method, action }) => method === "POST" && ["catalog", "quotes"].includes(action)));
  for (const brand of brands) {
    const requests = calls.filter((x) => x.brand === brand && x.action === "quotes").map((x) => x.input);
    assert.deepEqual(requests.map(({ pickupId, returnId }) => `${pickupId}/${returnId}`).sort(),
      ["belmont/belmont", "belmont/sfo", "sfo/belmont", "sfo/sfo"]);
    assert.ok(requests.every((x) => x.driverAge === 29 && x.drivers === 1 && x.currency === "USD"
      && x.minSeats === 4 && x.carClass === "economy" && x.pickupAt === trip.pickupAt && x.returnAt === trip.returnAt));
  }
});

test("structured adapter rejects cross-origin configuration and cleartext credentials", () => {
  assert.throws(() => structuredTool({ catalogUrl: "https://catalog.example/catalog", quoteUrl: "https://quote.example/quotes" }), /share an origin/);
  assert.throws(() => structuredTool({ catalogUrl: "http://localhost/catalog", quoteUrl: "http://localhost/quotes", bearer: "test" }), /requires HTTPS/);
});
