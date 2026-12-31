import assert from "node:assert/strict";
import { spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

const tripPath = "examples/rental-trip.json";
const trip = JSON.parse(await readFile(tripPath, "utf8"));
const healthyTrip = { ...trip, pickupAt: "2030-06-15T11:00:00-07:00" };
const lateStallTrip = { ...trip, pickupAt: "2030-06-15T12:00:00-07:00" };

const clock = `
  const shorten = (ms) => ms === 35000 ? 1200 : ms === 8000 ? 250 : ms;
  const timeout = AbortSignal.timeout.bind(AbortSignal);
  const schedule = globalThis.setTimeout;
  AbortSignal.timeout = (ms) => timeout(shorten(ms));
  globalThis.setTimeout = (work, ms, ...args) => schedule(work, shorten(ms), ...args);
`;

const adapter = `
  import { appendFileSync } from "node:fs";
  import { setTimeout as delay } from "node:timers/promises";

  export function createTool({ trace }) {
    const log = (event) => {
      appendFileSync(trace, event + "\\n");
      process.send?.(event);
    };
    async function followup(mode, read) {
      log("followup");
      if (mode === "10") return new Promise(() => {});
      const rules = await supplement(read, "rate_rules", log);
      if (mode === "12") return new Promise(() => {});
      return [rules, await supplement(read, "pickup_details", log)];
    }
    return {
      async listBranches() {
        log("catalog");
        return { branches: [{
          id: "local", name: "Synthetic airport", kind: "airport",
          centerToPickup: { minutes: 5, costCents: 400 },
          returnToCenter: { minutes: 6, costCents: 500 },
        }] };
      },
      async quote({ pickupAt }) {
        log("quote");
        return { status: "available", offers: [{
          id: "economy", vehicle: "Synthetic economy", carClass: "economy", currency: "USD",
          charges: { base: 15000, taxes: "included", airport: 0, oneWay: 0,
            youngDriver: 0, additionalDriver: 0, otherMandatory: 0 },
        }], followup: (_offerId, read) => followup(pickupAt.slice(11, 13), read) };
      },
      async close() { log("close"); },
    };
  }

  async function supplement(read, operation, log) {
    const result = await read(operation, async (signal) => {
      log(operation);
      // Two successful reads together take longer than one operation deadline.
      await delay(140, undefined, { signal });
      return "Synthetic detail";
    });
    if (result.status !== "returned") throw new Error(result.reason);
    return { operation, status: "informational", summary: result.value, sourceUrl: "https://fixture.invalid/" };
  }
`;

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), "guido-followup-"));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const paths = {
    config: join(dir, "suppliers.json"), clock: join(dir, "clock.mjs"), trace: join(dir, "calls.log"),
  };
  await Promise.all([
    writeFile(paths.clock, clock), writeFile(paths.trace, ""), writeFile(join(dir, "adapter.mjs"), adapter),
    writeFile(paths.config, JSON.stringify([{ id: "avis", limits: { intervalMs: 0 }, sources: [
      { id: "local-fixture", kind: "module", file: "./adapter.mjs", settings: { trace: paths.trace } },
    ] }])),
  ]);
  return paths;
}

function runCli(paths, input) {
  const result = spawnSync(process.execPath,
    ["--import", paths.clock, "bin/rental-search.ts", "--config", paths.config, "-"],
    { input: JSON.stringify(input), encoding: "utf8", timeout: 5000 });
  assert.ifError(result.error);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stderr, "");
  assert.ok(result.stdout, "CLI exited before printing the original quote");
  return JSON.parse(result.stdout);
}

function assertQuote(result, reads) {
  assert.equal(result.recommendation, "avis/local/local/economy");
  assert.equal(result.options.length, 1);
  assert.equal(result.options[0].estimatedTotalCents, 15900);
  assert.equal(result.options[0].source.id, "local-fixture");
  const supplier = result.coverage.find(({ supplierId }) => supplierId === "avis");
  assert.equal(supplier.status, "complete");
  assert.equal(supplier.quotesAttempted, 1);
  assert.equal(supplier.followupsAttempted, reads.length);
  assert.deepEqual(result.attempts.map(({ operation, outcome }) => [operation, outcome]),
    ["pickup", "return", "quote", ...reads].map((operation) => [operation, "complete"]));
}

test("the CLI returns the original quote when a follow-up never settles", async (t) => {
  for (const [input, reads] of [[trip, []], [lateStallTrip, ["rate_rules"]]]) {
    await t.test(reads.length ? "after a completed read" : "before any read", async (t) => {
      const paths = await fixture(t);
      const result = runCli(paths, input);
      assertQuote(result, reads);
      assert.equal(result.options[0].offer.supplementalEvidence, undefined);
      assert.equal(await readFile(paths.trace, "utf8"), ["catalog", "quote", "followup", ...reads, "close", ""].join("\n"));
    });
  }
});

test("the CLI preserves successful follow-up reads and evidence order", async (t) => {
  const paths = await fixture(t);
  const reads = ["rate_rules", "pickup_details"];
  const result = runCli(paths, healthyTrip);
  assertQuote(result, reads);
  assert.deepEqual(result.options[0].offer.supplementalEvidence.map(({ operation, summary }) => [operation, summary]),
    reads.map((operation) => [operation, "Synthetic detail"]));
  assert.equal(await readFile(paths.trace, "utf8"), ["catalog", "quote", "followup", ...reads, "close", ""].join("\n"));
});

async function startServer(t, paths, limitSearch) {
  const preload = limitSearch ? ["--import", paths.clock] : [];
  const server = spawn(process.execPath, [...preload, "bin/rental-server.ts"], {
    env: { ...process.env, GUIDO_RENTAL_CONFIG: paths.config, HOST: "127.0.0.1", PORT: "0" },
    stdio: ["ignore", "pipe", "inherit", "ipc"],
  });
  const exited = once(server, "exit");
  t.after(async () => { server.kill(); await exited; });
  const [line] = await once(server.stdout, "data", { signal: AbortSignal.timeout(3000) });
  return { server, url: new URL("/api/rental-search", line.toString().trim().split(" ").at(-1)) };
}

function post(url, input, signal) {
  return fetch(url, {
    signal, method: "POST", headers: { "content-type": "application/json" },
    body: JSON.stringify({ environment: "live", trip: input }),
  });
}

test("the server returns the original quote at its search deadline", async (t) => {
  const paths = await fixture(t);
  const { url } = await startServer(t, paths, true);
  const response = await post(url, trip, AbortSignal.timeout(2500));
  assert.equal(response.status, 200);
  assertQuote(await response.json(), []);
  assert.equal(await readFile(paths.trace, "utf8"), "catalog\nquote\nfollowup\nclose\n");
});

test("disconnecting the client closes the stalled adapter", async (t) => {
  const paths = await fixture(t);
  const { server, url } = await startServer(t, paths, false);
  const controller = new AbortController();
  const finished = AbortSignal.timeout(2500);
  const started = new Promise((resolve) => server.on("message", (event) => { if (event === "followup") resolve(); }));
  const closed = new Promise((resolve) => server.on("message", (event) => { if (event === "close") resolve(); }));
  const pending = assert.rejects(post(url, trip, AbortSignal.any([controller.signal, finished])), { name: "AbortError" });
  await Promise.race([started, once(finished, "abort").then(() => { throw finished.reason; })]);
  controller.abort();
  await pending;
  await Promise.race([closed, once(finished, "abort").then(() => { throw finished.reason; })]);
  assert.equal(await readFile(paths.trace, "utf8"), "catalog\nquote\nfollowup\nclose\n");
  const response = await post(url, healthyTrip, AbortSignal.timeout(2500));
  assert.equal(response.status, 200);
  assertQuote(await response.json(), ["rate_rules", "pickup_details"]);
});
