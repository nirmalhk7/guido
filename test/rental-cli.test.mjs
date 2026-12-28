import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

function search(args, input) {
  return spawnSync(process.execPath, ["bin/rental-search.ts", ...args], {
    input, encoding: "utf8", timeout: 15_000,
  });
}

async function temporaryDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), "guido-cli-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  return directory;
}

test("CLI waits for a stalled quote to time out and returns the fallback result", async (t) => {
  const directory = await temporaryDirectory(t);
  await writeFile(join(directory, "adapter.mjs"), `
    export const createTool = ({ stall }) => ({
      async listBranches() {
        return { branches: [{ id: "local", name: "Local", kind: "airport" }] };
      },
      async quote(input, signal) {
        if (!stall) return { status: "no_cars" };
        return new Promise((_, reject) => signal.addEventListener("abort", () => reject(signal.reason)));
      }
    });
  `);
  const config = join(directory, "providers.json");
  await writeFile(config, JSON.stringify([{
    id: "avis", limits: { intervalMs: 0 }, sources: [
      { id: "slow", kind: "module", file: "./adapter.mjs", settings: { stall: true } },
      { id: "fallback", kind: "module", file: "./adapter.mjs" },
    ],
  }]));
  const result = search(["--config", config, "examples/rental-trip.json"]);
  assert.equal(result.status, 0, result.stderr);
  assert.ok(result.stdout, "CLI exited without a comparison");
  const { attempts, coverage } = JSON.parse(result.stdout);
  const quotes = attempts.filter(({ operation }) => operation === "quote");
  assert.deepEqual(quotes.map(({ source, outcome }) => [source, outcome]), [
    ["slow", "unavailable"], ["fallback", "no_cars"],
  ]);
  assert.match(quotes[0].reason, /timed out/);
  assert.equal(coverage.find(({ supplierId }) => supplierId === "avis").status, "no_cars");
});

test("CLI rejects malformed UTF-8 in trip files and standard input", async (t) => {
  const file = join(await temporaryDirectory(t), "trip.json");
  const input = Buffer.from(JSON.stringify({
    origin: { area: "Café" }, pickupAt: "2030-01-01T10:00:00Z", returnAt: "2030-01-02T10:00:00Z",
  }));
  input[input.indexOf("é")] = 0xff;
  await writeFile(file, input);
  for (const path of [file, "-"]) {
    const result = search(["--fixture", path], input);
    assert.equal(result.status, 1);
    assert.equal(result.stdout, "");
    assert.match(result.stderr, /utf-8/i);
  }
});
