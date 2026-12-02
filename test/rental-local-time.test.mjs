import assert from "node:assert/strict";
import test from "node:test";
import { rentalLocalTime, usesBayAreaTime } from "../frontend/src/lib/rental-time.ts";

test("only known pilot areas supply a default, and apply each date's Pacific offset", () => {
  assert.deepEqual(rentalLocalTime("2030-01-16T09:00", "San Mateo", ""), { date: "2030-01-16T09:00:00-08:00" });
  assert.deepEqual(rentalLocalTime("2030-06-16T09:00", "  Belmont, CA.  ", ""), { date: "2030-06-16T09:00:00-07:00" });
  assert.equal(usesBayAreaTime("Belmont"), false);
  assert.equal(usesBayAreaTime("Belmont, MA"), false);
  assert.equal(usesBayAreaTime("SFO"), true);
});

test("Pacific clock changes reject gaps and require a matching choice for folds", () => {
  assert.match(rentalLocalTime("2030-03-10T02:30", "SFO", "").error, /does not exist/);
  assert.match(rentalLocalTime("2030-03-10T02:30", "SFO", "-08:00").error, /does not exist/);
  assert.match(rentalLocalTime("2030-11-03T01:30", "SFO", "").error, /occurs twice/);
  assert.deepEqual(rentalLocalTime("2030-11-03T01:30", "SFO", "-07:00"), { date: "2030-11-03T01:30:00-07:00" });
  assert.deepEqual(rentalLocalTime("2030-11-03T01:30", "SFO", "-08:00"), { date: "2030-11-03T01:30:00-08:00" });
  assert.match(rentalLocalTime("2030-06-16T09:00", "SFO", "Z").error, /does not match/);
});

test("unrecognized areas need intentional offsets, and malformed local clocks fail closed", () => {
  assert.match(rentalLocalTime("2030-06-16T09:00", "Boston", "").error, /enter that location/);
  assert.deepEqual(rentalLocalTime("2030-06-16T09:00", "London", "Z"), { date: "2030-06-16T09:00:00Z" });
  assert.deepEqual(rentalLocalTime("2030-06-16T09:00", "Boston", "-04:00"), { date: "2030-06-16T09:00:00-04:00" });
  assert.match(rentalLocalTime("2030-06-16T09:00", "Boston", "-00:00").error, /enter Z/);
  assert.match(rentalLocalTime("2030-06-16T09:00", "Boston", "+14:30").error, /enter Z/);
  assert.match(rentalLocalTime("2030-02-30T09:00", "SFO", "").error, /valid local date/);
});
