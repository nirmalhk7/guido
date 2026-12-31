import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";
import { POST } from "../lib/rental/http.ts";
import { loadSuppliers } from "../lib/rental/config.ts";
import { compareRentals } from "../lib/rental/search.ts";
import { ToolReadError } from "../lib/rental/contracts.ts";

const sampleTrip = JSON.parse(await readFile(new URL("../examples/rental-trip.json", import.meta.url), "utf8"));
const trip = { ...sampleTrip, origin: { area: "Maple Junction" }, destination: { area: "Harbor Point" } };
const completeCharges = {
  base: 20_000, taxes: "included", airport: 0, oneWay: 1800, youngDriver: 0,
  additionalDriver: 0, otherMandatory: 0,
};
const localBranch = {
  id: "local", name: "Test Downtown", kind: "non_airport",
  coordinates: { latitude: 40, longitude: -80 },
  centerToPickup: { minutes: 13, costCents: 400 },
  returnToCenter: { minutes: 9, costCents: 800 },
};
const airport = {
  id: "apt", name: "Test Airport", kind: "airport",
  coordinates: { latitude: 40.1, longitude: -80 },
  centerToPickup: { minutes: 6, costCents: 1200 },
  returnToCenter: { minutes: 20, costCents: 2500 },
};

const tool = (id, implementation = {}, environment = "live") => ({
  id, environment, create: () => ({
    async listBranches() { return { branches: [localBranch, airport] }; },
    async quote() { return quote(); },
    ...implementation,
  }),
});
const supplier = (tools, id = "test") => ({ id, name: "Test Rentals", tools });
const quote = (charges = completeCharges, properties = {}) => ({
  status: "available",
  offers: [{ id: "car", vehicle: "Economy", carClass: "economy", currency: "USD", charges, ...properties }],
});
const sameCity = { ...trip, destination: undefined };
const onePair = {
  ...trip,
  origin: { area: "Maple Junction", candidateBranches: [{ supplier: "test", branchId: "local" }] },
  destination: { area: "Harbor Point", candidateBranches: [{ supplier: "test", branchId: "apt" }] },
};

test("fixture CLI recommends a complete one-way trip and discloses unpriced drop fees", () => {
  const result = JSON.parse(execFileSync(process.execPath, ["bin/rental-search.ts", "--fixture", "examples/rental-trip.json"], { encoding: "utf8" }));
  assert.equal(result.environment, "fixture");
  assert.equal(result.recommendation, "sample/belmont/sfo/economy");
  assert.equal(result.options[0].estimatedTotalCents, 15740);
  assert.equal(result.options[0].source.environment, "fixture");
  assert.equal(result.request.pickupAt, sampleTrip.pickupAt);
  assert.equal(result.request.returnAt, sampleTrip.returnAt);
  assert.equal(result.coverage[0].pairsChecked, 9);
  assert.equal(result.coverage[0].pairs.length, 9);
  assert.equal(result.coverage[0].pairs.filter((pair) => pair.pickup.id === pair.return.id).length, 3);
  const reverse = result.options.find((item) => item.pickup.id === "sfo" && item.return.id === "belmont");
  assert.ok(reverse.estimatedTotalCents > result.options[0].estimatedTotalCents);
  const belmontReturns = new Map(result.options.filter(({ pickup }) => pickup.id === "belmont")
    .map((option) => [option.return.id, option.estimatedTotalCents]));
  assert.ok(belmontReturns.get("sfo") < belmontReturns.get("san-mateo"));
  assert.ok(belmontReturns.get("san-mateo") < belmontReturns.get("belmont"));
  assert.ok(result.options.filter((item) => item.pickup.id === item.return.id)
    .every((item) => item.estimatedTotalCents > result.options[0].estimatedTotalCents));
  assert.deepEqual(new Set(result.options.map(({ pickup }) => pickup.kind)), new Set(["airport", "non_airport"]));
  assert.deepEqual(new Set(result.options.map(({ return: dropoff }) => dropoff.kind)), new Set(["airport", "non_airport"]));
  const incomplete = result.options.find((item) => item.pickup.id === "san-mateo" && item.return.id === "sfo");
  assert.equal(incomplete.status, "provisional");
  assert.equal(incomplete.rank, null);
  assert.deepEqual(incomplete.missingCharges, ["oneWay"]);
  assert.equal(incomplete.estimatedTotalCents, null);
});

test("quotes only same-branch returns in round-trip mode and keeps pickup and return access independent", async () => {
  const pairs = [];
  const sources = [supplier([tool("primary", { async quote(input) {
    pairs.push([input.pickupId, input.returnId]);
    return quote();
  } })])];
  const result = await compareRentals({ ...sameCity, preferences: { oneWay: false } }, sources, "live");
  assert.deepEqual(pairs, [["apt", "apt"], ["local", "local"]]);
  const localOffer = result.options.find(({ pickup }) => pickup.id === "local");
  assert.equal(localOffer.pickup.access.minutes, 13);
  assert.equal(localOffer.return.access.minutes, 9);
  assert.equal(localOffer.estimatedTotalCents, 23000);
  assert.equal(result.attempts.filter(({ operation }) => operation === "pickup").length, 1);
});

test("form preferences constrain branch filters, seats, travel and cost; missing values stay provisional", async () => {
  const all = [supplier([tool("primary", { async quote() { return quote(completeCharges, { seats: 4 }); } })])];
  const result = await compareRentals({
    ...trip,
    preferences: { pickupKind: "airport", returnKind: "non_airport", minSeats: 5, maxPickupMinutes: 5, maxTotalCents: 10000 },
  }, all, "live");
  assert.equal(result.options.length, 1);
  const [option] = result.options;
  assert.equal(option.pickup.id, "apt");
  assert.equal(option.return.id, "local");
  assert.equal(option.status, "filtered");
  assert.match(option.reasons.join(" "), /too few seats.*Pickup travel time.*Estimated trip cost/);
  const unknown = await compareRentals({ ...onePair, preferences: { minSeats: 5 } }, [supplier([tool("primary")])], "live");
  assert.equal(unknown.recommendation, null);
  assert.equal(unknown.options[0].status, "provisional");
});

test("ranking priorities use the selected leg and never recommend an apparently cheaper incomplete quote", async () => {
  const sources = [supplier([tool("primary", { async quote({ pickupId, returnId }) {
    const base = pickupId === "local" && returnId === "local" ? 100 : 20000;
    return quote({ ...completeCharges, base, ...(base === 100 && { oneWay: null }) });
  } })])];
  for (const [priority, best] of [
    ["total_cost", "apt/local"], ["pickup_access", "apt/local"], ["return_access", "apt/local"],
  ]) {
    const result = await compareRentals({ ...sameCity, preferences: { priority } }, sources, "live");
    assert.equal(result.recommendation, `test/${best}/car`);
    assert.equal(result.options.at(-1).rank, null);
    assert.equal(result.options.at(-1).knownRentalCents, 100);
  }
  const cost = await compareRentals(sameCity, [supplier([tool("regular")])], "live");
  const access = await compareRentals({ ...sameCity, preferences: { priority: "pickup_access" } }, [supplier([tool("regular")])], "live");
  assert.equal(cost.recommendation, "test/local/local/car");
  assert.equal(access.recommendation, "test/apt/local/car");
});

test("precise location and access data stay local, and straight-line distance is not a trip-time estimate", async () => {
  const calls = [];
  const sources = [supplier([tool("primary", {
    async listBranches(input) { calls.push(input); return { branches: [localBranch, airport] }; },
    async quote(input) { calls.push(input); return quote(); },
  })])];
  const result = await compareRentals({
    ...onePair,
    origin: { ...onePair.origin, label: "Synthetic private address", coordinates: { latitude: 40, longitude: -80 } },
    destination: { ...onePair.destination, accessByBranch: [{ supplier: "test", branchId: "apt", minutes: 3, costCents: 0 }] },
  }, sources, "live");
  assert.deepEqual(calls.filter(({ area }) => area).map(({ area }) => area), ["Maple Junction", "Harbor Point"]);
  assert.deepEqual(Object.keys(calls.at(-1)).sort(), ["carClass", "currency", "driverAge", "drivers", "minSeats", "pickupAt", "pickupId", "returnAt", "returnId"]);
  assert.doesNotMatch(JSON.stringify(calls), /Synthetic|latitude|coordinates|accessByBranch/);
  const [option] = result.options;
  assert.equal(option.pickup.access.straightLineKm, 0);
  assert.equal(option.pickup.access.minutes, null);
  assert.equal(option.pickup.access.costCents, null);
  assert.equal(option.return.access.basis, "user_estimate");
  assert.equal(result.recommendation, null);
});

test("fails over per supplier and branch pair without combining fee evidence or mixing fixture sources", async () => {
  const sources = [supplier([
    tool("primary", {
      async listBranches() { throw new Error("private implementation detail"); },
      async quote() { return quote({ ...completeCharges, oneWay: null }); },
    }),
    tool("alternate", { async quote() { return quote({ ...completeCharges, base: 26000 }); } }),
    tool("sample", { async quote() { assert.fail("Live search must never use fixture"); } }, "fixture"),
  ])];
  const result = await compareRentals(onePair, sources, "live");
  assert.equal(result.coverage[0].status, "complete");
  assert.equal(result.options.length, 1);
  assert.equal(result.options[0].source.id, "alternate");
  assert.equal(result.options[0].charges.base, 26000);
  assert.deepEqual(result.attempts.filter(({ operation }) => operation === "quote").map(({ outcome }) => outcome), ["partial", "complete"]);
  assert.doesNotMatch(JSON.stringify(result), /private implementation detail|sample/);
});

test("a fallback with insufficient quote evidence cannot mark a partial pair complete", async () => {
  const primary = tool("limited-quote", { async quote() {
    return { ...quote(), partialReason: "Only part of the quote inventory was returned." };
  } });
  const alternate = tool("missing-fee", { async quote() {
    return quote({ ...completeCharges, oneWay: null });
  } });
  const partial = await compareRentals(onePair, [supplier([primary, alternate])], "live");
  assert.equal(partial.coverage[0].status, "partial");
  assert.equal(partial.coverage[0].pairs[0].status, "partial");
  assert.equal(partial.options[0].source.id, "limited-quote");
  assert.equal(partial.options[0].rank, 1);

  const complete = await compareRentals(onePair, [supplier([primary, alternate, tool("complete")])], "live");
  assert.deepEqual(complete.attempts.filter(({ operation }) => operation === "quote").map(({ outcome }) => outcome),
    ["partial", "partial", "complete"]);
  assert.equal(complete.coverage[0].pairs[0].status, "complete");
  assert.equal(complete.coverage[0].status, "complete");
});

test("unavailable, invalid data, cancellation, and confirmed empty inventory have distinct outcomes", async () => {
  for (const [expected, implementation] of [
    ["unavailable", { async quote() { return { status: "unavailable", reason: "Supplier blocked the request." }; } }],
    ["unavailable", { async quote() { return { status: "available", offers: [] }; } }],
    ["no_cars", { async quote() { return { status: "no_cars" }; } }],
    ["no_matching_branches", { async listBranches() { return { branches: [] }; } }],
  ]) {
    const result = await compareRentals(onePair, [supplier([tool("primary", implementation)])], "live");
    assert.equal(result.coverage[0].status, expected);
    if (expected !== "no_matching_branches") assert.equal(result.coverage[0].pairs[0].status, expected);
    assert.equal(result.recommendation, null);
  }
  const cancel = new AbortController();
  let closed = false;
  const source = tool("slow", { async listBranches() { cancel.abort(); await new Promise(() => {}); }, async close() { closed = true; } });
  const result = await compareRentals(onePair, [supplier([source])], "live", cancel.signal);
  assert.equal(result.coverage[0].status, "unavailable");
  assert.equal(closed, true);
});

test("loads a configured module and continues after an earlier module is absent", async () => {
  const temp = await mkdtemp(join(tmpdir(), "guido-config-"));
  try {
    await writeFile(join(temp, "adapter.mjs"), `export const createTool = (settings) => ({
      async listBranches() { return { branches: [${JSON.stringify(localBranch)}, ${JSON.stringify(airport)}] }; },
      async quote() { return settings.quote; }
    });`);
    const path = join(temp, "providers.json");
    await writeFile(path, JSON.stringify([
      { id: "enterprise", name: "Test", limits: { intervalMs: 0 }, sources: [
        { id: "missing", kind: "module", file: "./missing.mjs" },
        { id: "module", kind: "module", file: "./adapter.mjs", settings: { quote: quote() } },
      ] },
    ]));
    const result = await compareRentals(trip, await loadSuppliers("live", path), "live");
    assert.equal(result.options[0].source.id, "module");
    assert.match(result.attempts[0].reason, /module could not be loaded/);
  } finally {
    await rm(temp, { recursive: true, force: true });
  }
});

test("API rejects invalid dates, rejects a checkout action and avoids caching responses", async () => {
  const request = (body, type = "application/json") => new Request("http://local/api/rental-search", {
    method: "POST", headers: { "Content-Type": type }, body: JSON.stringify(body),
  });
  assert.equal((await POST(request({ trip }, "text/plain"))).status, 415);
  assert.equal((await POST(request({ trip, action: "book" }))).status, 400);
  assert.equal((await POST(request({ trip: { ...trip, returnAt: trip.pickupAt } }))).status, 400);
  assert.equal((await POST(request({ trip, data: "x".repeat(35_000) }))).status, 413);
  const response = await POST(request({ trip: sampleTrip, environment: "fixture" }));
  assert.equal(response.status, 200);
  assert.equal(response.headers.get("cache-control"), "no-store");
  assert.equal((await response.json()).environment, "fixture");
});

test("reports omitted combinations and individual pairs untried when the remaining search is canceled", async () => {
  const branches = Array.from({ length: 7 }, (_, i) => ({ ...localBranch, id: `local-${i}`, name: `Sample ${i}` }));
  branches.push(airport);
  const abort = new AbortController();
  const result = await compareRentals(sameCity, [supplier([tool("limited", {
    async listBranches() { return { branches }; },
    async quote() { abort.abort(); return quote(); },
  })])], "live", abort.signal);
  const [coverage] = result.coverage;
  assert.equal(coverage.pairsPlanned, 36);
  assert.equal(coverage.omitted.pairs, 28);
  assert.equal(coverage.omitted.pickups.length, 2);
  assert.ok(coverage.pairs.some(({ pickup }) => pickup.id === "apt"));
  assert.ok(coverage.pairs.some(({ status }) => status === "untried"));
  assert.equal(coverage.pairs.filter(({ status }) => status !== "untried").length, coverage.pairsChecked);
});

test("the default live selection reports the three unconfigured suppliers as unverified", async () => {
  const result = await compareRentals(sampleTrip, await loadSuppliers("live", ""), "live");
  assert.equal(result.environment, "live");
  assert.deepEqual(result.coverage.map(({ supplierId, status }) => [supplierId, status]),
    [["hertz", "unverified"], ["avis", "unverified"], ["enterprise", "unverified"]]);
  assert.deepEqual(result.attempts, []);
  assert.deepEqual(result.options, []);
});

test("omitting a same-address destination never copies the pickup ground estimate into the return leg", async () => {
  const origin = {
    area: "Maple Junction", label: "Synthetic hotel",
    accessByBranch: [{ supplier: "test", branchId: "local", minutes: 5, costCents: 500 }],
  };
  const request = { ...sameCity, origin, preferences: { oneWay: false } };
  const sources = [supplier([tool("primary")])];
  const result = await compareRentals(request, sources, "live");
  const local = result.options.find(({ pickup }) => pickup.id === "local");
  assert.equal(local.pickup.access.costCents, 500);
  assert.equal(local.return.access.costCents, null);
  assert.equal(local.estimatedTotalCents, null);
  assert.equal(local.rank, null);
  assert.equal(result.recommendation, null);

  const explicit = await compareRentals({
    ...request,
    destination: {
      area: origin.area, label: origin.label,
      accessByBranch: [{ supplier: "test", branchId: "local", minutes: 16, costCents: 0 }],
    },
  }, sources, "live");
  const directed = explicit.options.find(({ pickup }) => pickup.id === "local");
  assert.equal(directed.return.access.minutes, 16);
  assert.equal(directed.return.access.costCents, 0);
  assert.equal(directed.estimatedTotalCents, 22300);
  assert.equal(directed.rank, 1);
});

test("cancellation counts adapter calls that began, even inside a partially scheduled batch", async () => {
  const abort = new AbortController();
  const calls = [];
  const source = tool("primary", {
    async quote({ pickupId, returnId }) {
      calls.push(`${pickupId}/${returnId}`);
      abort.abort();
      await new Promise(() => {});
    },
  });
  const result = await compareRentals(sameCity, [supplier([source])], "live", abort.signal);
  const [coverage] = result.coverage;
  assert.equal(coverage.pairsChecked, calls.length);
  assert.equal(calls.length, 1);
  assert.equal(result.attempts.filter(({ operation }) => operation === "quote").length, 1);
  assert.deepEqual(coverage.pairs.filter(({ status }) => status !== "untried")
    .map((pair) => `${pair.pickup.id}/${pair.return.id}`), calls);
});

test("catalog cursors discover both legs, deduplicate stable stations and report page caps and repeated cursors", async () => {
  const fetches = [];
  const source = tool("paged", {
    async listBranches({ area, cursor }) {
      fetches.push([area, cursor]);
      if (cursor === undefined) return { branches: [localBranch], nextCursor: "two" };
      return { branches: [localBranch, airport], nextCursor: area === "Maple Junction" ? "two" : undefined };
    },
  });
  const result = await compareRentals(trip, [supplier([source])], "live");
  assert.deepEqual(fetches, [["Maple Junction", undefined], ["Harbor Point", undefined], ["Maple Junction", "two"], ["Harbor Point", "two"]]);
  const [coverage] = result.coverage;
  assert.equal(coverage.pickupCandidates, 2);
  assert.equal(coverage.returnCandidates, 2);
  assert.equal(coverage.discovery.pickup.state, "partial");
  assert.equal(coverage.discovery.return.state, "complete");
  assert.equal(coverage.pairsChecked, 4);
  assert.match(result.attempts.find(({ reason }) => reason?.includes("cursor")).reason, /repeated/);
  const limited = await compareRentals(trip, [{
    ...supplier([source]), limits: { catalogPagesPerLeg: 1 },
  }], "live");
  assert.equal(limited.coverage[0].discovery.pickup.pagesAttempted, 1);
  assert.equal(limited.coverage[0].status, "partial");
  assert.match(limited.attempts[0].reason, /page budget/);
});

test("an exact shared quote budget counts fallback requests and reports impossible remaining checks as untried", async () => {
  const via = [];
  const primary = tool("primary", {
    async quote() { via.push("primary"); return { status: "unavailable", reason: "Fixture upstream outage." }; },
  });
  const alternate = tool("alternate", {
    async quote() { via.push("alternate"); return quote(); },
  });
  const [coverage] = (await compareRentals(sameCity, [{
    ...supplier([primary, alternate]), limits: { quoteRequests: 2 },
  }], "live")).coverage;
  assert.deepEqual(via, ["primary", "primary"]);
  assert.equal(coverage.quotesAttempted, 2);
  assert.equal(coverage.pairsChecked, 2);
  assert.equal(coverage.pairs.filter(({ status, reason }) => status === "untried" && /budget/.test(reason)).length, 2);

  const single = await compareRentals(onePair, [{
    ...supplier([primary, alternate]), limits: { quoteRequests: 2 },
  }], "live");
  assert.equal(single.coverage[0].pairsChecked, 1);
  assert.equal(single.coverage[0].quotesAttempted, 2);
  assert.ok(single.recommendation);
});

test("shopping completes all ordered pairs for three independent suppliers without crossing station namespaces", async () => {
  const newer = new Date().toISOString();
  const counts = [];
  const three = ["hertz", "avis", "enterprise"].map((brand, index) => supplier([tool("documented-source", {
    async quote({ pickupId, returnId }) {
      counts.push([brand, pickupId, returnId]);
      return quote({ ...completeCharges, base: 12_000 + index * 1000 }, { quotedAt: newer });
    },
  })], brand));
  const result = await compareRentals(sameCity, three, "live");
  assert.equal(new Set(counts.map((row) => row.join("/"))).size, 12);
  for (const [idx, { supplierId, pairsChecked, status }] of result.coverage.entries()) {
    assert.equal(pairsChecked, 4);
    assert.equal(status, "complete");
    assert.deepEqual(new Set(counts.filter(([brand]) => brand === supplierId).map(([, pickup, dropoff]) => `${pickup}/${dropoff}`)),
      new Set(["apt/apt", "apt/local", "local/apt", "local/local"]));
    assert.equal(result.options.find(({ id }) => id.startsWith(supplierId)).offer.charges.base, 12_000 + idx * 1000);
  }
  assert.match(result.recommendation, /^hertz\//);
  assert.ok(result.options.every(({ offer }) => offer.quotedAt === newer));
});

test("an older one-way quote cannot beat a current quote with known taxes and fees", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2029-01-01T12:00:00Z") });
  const selected = (branchId) => ["avis", "hertz", "enterprise"].map((supplier) => ({ supplier, branchId }));
  const request = {
    ...trip,
    origin: { ...trip.origin, candidateBranches: selected("local") },
    destination: { ...trip.destination, candidateBranches: selected("apt") },
  };
  const cases = [
    ["avis", { ...completeCharges, base: 100, taxes: 10, oneWay: 20 }, "2029-01-01T10:59:59Z"],
    ["hertz", { ...completeCharges, taxes: 1400 }, "2029-01-01T11:00:00Z"],
    ["enterprise", { ...completeCharges, base: 500, oneWay: null }],
  ];
  const sources = cases.map(([brand, charges, quotedAt]) => supplier([tool("fixture", {
    async quote(input) {
      assert.equal(input.pickupId, "local");
      assert.equal(input.returnId, "apt");
      assert.equal(input.pickupAt, trip.pickupAt);
      assert.equal(input.returnAt, trip.returnAt);
      return quote(charges, { quotedAt });
    },
  }, "fixture")], brand));
  const result = await compareRentals(request, sources, "fixture");
  assert.equal(result.recommendation, "hertz/local/apt/car");
  const [hertz, avis, enterprise] = ["hertz", "avis", "enterprise"]
    .map((brand) => result.options.find(({ id }) => id === `${brand}/local/apt/car`));
  assert.equal(hertz.rentalTotalCents, 23200);
  assert.equal(hertz.estimatedTotalCents, 26100);
  assert.equal(avis.status, "provisional");
  assert.equal(avis.rank, null);
  assert.equal(avis.knownRentalCents, 130);
  assert.equal(avis.estimatedTotalCents, null);
  assert.match(avis.reasons.join(" "), /more than 60 minutes/);
  assert.equal(enterprise.status, "provisional");
  assert.deepEqual(enterprise.missingCharges, ["oneWay"]);
  assert.deepEqual(result.coverage.map(({ pairs, pairsChecked }) => [pairsChecked, pairs[0].status]),
    [[1, "partial"], [1, "complete"], [1, "partial"]]);
  assert.match(result.attempts.find(({ supplierId, operation }) => supplierId === "avis" && operation === "quote").reason,
    /more than 60 minutes/);
});

test("an older quote allows fallback for the same offering", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2029-01-01T12:00:00Z") });
  const stale = tool("cached", { async quote() {
    return quote(completeCharges, { quotedAt: "2028-12-31T12:00:00Z" });
  } }, "fixture");
  const current = tool("current", { async quote() {
    return quote({ ...completeCharges, base: 19000 });
  } }, "fixture");
  const result = await compareRentals(onePair, [supplier([stale, current])], "fixture");
  assert.equal(result.options.length, 1);
  assert.equal(result.options[0].source.id, "current");
  assert.equal(result.options[0].estimatedTotalCents, 23700);
  assert.equal(result.recommendation, "test/local/apt/car");
  assert.equal(result.coverage[0].pairs[0].status, "complete");
  assert.equal(result.coverage[0].quotesAttempted, 2);
});

test("a complete fallback must cover every retained offer before stopping", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: Date.parse("2029-01-01T12:00:00Z") });
  const first = tool("first", { async quote() {
    return quote(completeCharges, { quotedAt: "2029-01-01T10:59:59.999Z" });
  } }, "fixture");
  const second = tool("second", { async quote() {
    return quote(completeCharges, { id: "other" });
  } }, "fixture");
  const third = tool("third", { async quote() {
    return quote(completeCharges, { quotedAt: "2029-01-01T12:00:00+01:00" });
  } }, "fixture");
  const result = await compareRentals(onePair, [supplier([first, second, third])], "fixture");
  assert.equal(result.coverage[0].quotesAttempted, 3);
  assert.equal(result.coverage[0].pairs[0].status, "complete");
  assert.deepEqual(result.options.map(({ offer, source, rank }) => [offer.id, source.id, rank]),
    [["car", "third", 1], ["other", "second", 2]]);
});

test("supplier stop signals prevent further paced calls and leave the remaining pairs untried", async () => {
  let calls = 0;
  const blocked = tool("blocked", {
    async quote() {
      calls++;
      throw new ToolReadError("Supplier rate limit reached.", true);
    },
  });
  const result = await compareRentals(sameCity, [{
    ...supplier([blocked]), limits: { intervalMs: 10 },
  }], "live");
  assert.equal(calls, 1);
  assert.equal(result.coverage[0].quotesAttempted, 1);
  assert.equal(result.coverage[0].pairs.filter(({ status }) => status === "untried").length, 3);
  assert.equal(result.attempts.filter(({ operation }) => operation === "quote").length, 1);
});

test("all primary pairs start before price-ordered supplemental reads", async () => {
  const order = [];
  const source = tool("supplemental", {
    async quote({ pickupId, returnId }) {
      const pair = `${pickupId}/${returnId}`;
      order.push(`quote ${pair}`);
      return {
        ...quote({ ...completeCharges, oneWay: null }, {
          supplierEstimateCents: pickupId === "local" && returnId === "apt" ? 300 : 600,
        }),
        async followup(_offerId, read) {
          const response = await read("rate_rules", async () => {
            order.push(`rules ${pair}`);
            return true;
          });
          assert.equal(response.status, "returned");
          return [{ operation: "rate_rules", status: "informational", sourceUrl: "https://source.example/rules",
            summary: "Synthetic rule evidence" }];
        },
      };
    },
  });
  const result = await compareRentals(sameCity, [supplier([source])], "live");
  assert.equal(result.coverage[0].pairsChecked, 4);
  assert.equal(result.coverage[0].quotesAttempted, 4);
  assert.equal(result.coverage[0].followupsAttempted, 2);
  assert.ok(order.slice(0, 4).every((item) => item.startsWith("quote ")));
  assert.equal(order[4], "rules local/apt");
  assert.equal(result.recommendation, null);
});

test('future quotes beyond five minutes are provisional and allow fallback', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2029-01-01T12:00:00Z') });
  const future = tool('future', { async quote() { return quote(completeCharges, {quotedAt:'2029-01-01T12:05:00.001Z'}); } }, 'fixture');
  const current = tool('current', { async quote() { return quote(completeCharges); } }, 'fixture');
  const alone = await compareRentals(onePair, [supplier([future])], 'fixture');
  assert.equal(alone.options[0].rank, null);
  assert.equal(alone.options[0].estimatedTotalCents, null);
  const fallback = await compareRentals(onePair, [supplier([future, current])], 'fixture');
  assert.equal(fallback.options[0].source.id, 'current');
  const within = tool('within', { async quote() { return quote(completeCharges, {quotedAt:'2029-01-01T12:05:00Z'}); } }, 'fixture');
  assert.ok((await compareRentals(onePair, [supplier([within])], 'fixture')).recommendation);
});

test('rental API rejects malformed UTF-8 and accepts split valid Unicode', async () => {
  const payload = JSON.stringify({environment:'fixture', trip:{...trip, origin:{area:'Café'}}});
  const bytes = new TextEncoder().encode(payload);
  const unicode = bytes.indexOf(0xc3);
  const request = (chunks) => new Request('http://localhost/api/rental-search', {method:'POST', headers:{'content-type':'application/json'}, duplex:'half', body:new ReadableStream({start(c) { for (const chunk of chunks) c.enqueue(chunk); c.close(); }})});
  assert.equal((await POST(request([bytes.slice(0, unicode), new Uint8Array([0xff]), bytes.slice(unicode + 2)]))).status, 400);
  assert.equal((await POST(request([bytes.slice(0, unicode + 1), bytes.slice(unicode + 1)]))).status, 200);
});

test('trip timestamps enforce valid explicit offsets', async () => {
  const { tripSchema } = await import('../lib/rental/contracts.ts');
  for (const offset of ['Z', '+05:30', '+05:45', '+14:00', '-14:00']) {
    assert.equal(tripSchema.safeParse({...trip, pickupAt:`2030-01-01T10:00:00${offset}`, returnAt:`2030-01-02T10:00:00${offset}`}).success, true, offset);
  }
  for (const offset of ['+23:59', '-00:00', '+14:01', '-15:00']) {
    assert.equal(tripSchema.safeParse({...trip, pickupAt:`2030-01-01T10:00:00${offset}`, returnAt:`2030-01-02T10:00:00${offset}`}).success, false, offset);
  }
});

function pagedPickup(records) {
  return tool("paged-catalog", {
    async listBranches({ area, cursor }) {
      if (area === onePair.destination.area) return { branches: [airport] };
      const index = cursor === undefined ? 0 : Number(cursor);
      return { branches: [records[index]], nextCursor: index + 1 < records.length ? String(index + 1) : undefined };
    },
  });
}

test("a compatible fallback supplies missing branch access without changing quote attribution", async () => {
  const first = tool("directory", {
    async listBranches() {
      return { branches: [{ id: "local", name: localBranch.name, kind: localBranch.kind, hours: "09:00 to 17:00" }],
        partialReason: "The directory omitted travel estimates." };
    },
    async quote() { return quote({ ...completeCharges, oneWay: null }); },
  });
  const result = await compareRentals(onePair, [supplier([first, tool("contract")])], "live");
  const [option] = result.options;
  assert.equal(result.recommendation, option.id);
  assert.equal(option.pickup.hours, "09:00 to 17:00");
  assert.equal(option.pickup.access.costCents, 400);
  assert.equal(option.return.access.costCents, 2500);
  assert.equal(option.estimatedTotalCents, 24700);
  assert.equal(option.source.id, "contract");
  assert.deepEqual(result.attempts.filter(row => row.operation === "quote").map(row => row.outcome), ["partial", "complete"]);
});

test("catalog pages use a real directed estimate and never assemble one from complementary records", async (t) => {
  const time = { ...localBranch, centerToPickup: { minutes: 13 } };
  const cost = { ...localBranch, centerToPickup: { costCents: 0 } };
  await t.test("complementary fields stay separate", async () => {
    const result = await compareRentals(onePair, [supplier([pagedPickup([time, cost])])], "live");
    assert.equal(result.recommendation, null);
    assert.equal(result.options[0].pickup.access.minutes, 13);
    assert.equal(result.options[0].pickup.access.costCents, null);
  });
  await t.test("a real compatible observation fills the gap", async () => {
    const complete = { ...localBranch, centerToPickup: { minutes: 13, costCents: 0 } };
    const result = await compareRentals(onePair, [supplier([pagedPickup([time, cost, complete])])], "live");
    assert.equal(result.recommendation, result.options[0].id);
    assert.equal(result.options[0].pickup.access.costCents, 0);
  });
});

test("conflicting duplicate branch records stay unknown and are visible in the catalog audit", async (t) => {
  const earlier = { ...localBranch, address: "100 Synthetic Way" };
  const differentPrice = { ...earlier, centerToPickup: { minutes: 13, costCents: 50 } };
  const differentAddress = { ...earlier, address: "200 Synthetic Way" };
  for (const [label, middle] of [["travel estimate", differentPrice], ["station identity", differentAddress]]) {
    await t.test(label, async () => {
      const result = await compareRentals(onePair, [supplier([pagedPickup([earlier, middle, earlier])])], "live");
      const [option] = result.options;
      assert.equal(result.recommendation, null);
      assert.equal(option.pickup.address, earlier.address);
      assert.equal(option.pickup.access.basis, "unknown");
      assert.equal(option.pickup.access.costCents, null);
      assert.equal(option.return.access.costCents, 2500);
      assert.equal(result.coverage[0].discovery.pickup.state, "partial");
      assert.equal(result.coverage[0].discovery.pickup.pagesAttempted, 3);
      assert.ok(result.attempts.some(row => row.operation === "pickup" && /conflicting branch/i.test(row.reason ?? "")));
    });
  }
});

test("a user cost can replace a conflicting catalog estimate when the station identity is known", async () => {
  const request = { ...onePair, origin: {
    ...onePair.origin, accessByBranch: [{ supplier: "test", branchId: "local", minutes: 5, costCents: 0 }],
  } };
  const earlier = { ...localBranch, address: "100 Synthetic Way" };
  const differentPrice = { ...earlier, centerToPickup: { minutes: 13, costCents: 50 } };
  const differentAddress = { ...earlier, address: "200 Synthetic Way" };
  const search = (duplicate) => compareRentals(request, [supplier([pagedPickup([earlier, duplicate])])], "live");
  const known = await search(differentPrice);
  assert.equal(known.recommendation, known.options[0].id);
  assert.equal(known.options[0].pickup.access.basis, "user_estimate");
  const ambiguous = await search(differentAddress);
  assert.equal(ambiguous.recommendation, null);
  assert.equal(ambiguous.options[0].pickup.access.costCents, null);
  assert.equal(ambiguous.options[0].pickup.access.basis, "unknown");
});
