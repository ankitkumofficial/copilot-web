import assert from "node:assert/strict";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import test from "node:test";

import { advanceDailyQuota, currentDaysOff, DailyQuotaTracker, type DailyQuotaRecord, monthlyPace, parseDaysOff, weekdaysInMonth } from "./quota.js";

const resetDate = "2027-01-01T00:00:00.000Z";
const morning = new Date(2026, 11, 16, 9, 30);

test("starts tracking at zero and accumulates usage during the day", () => {
  const first = advanceDailyQuota(undefined, 100, resetDate, morning);
  assert.deepEqual(first, {
    date: "2026-12-16",
    used: 0,
    since: morning.toISOString(),
    lastUsed: 100,
    resetDate
  });
  const second = advanceDailyQuota(first, 112.4, resetDate, new Date(2026, 11, 16, 11));
  const third = advanceDailyQuota(second, 130.1, resetDate, new Date(2026, 11, 16, 18));
  assert.equal(third.used, 30.1);
  assert.equal(third.since, morning.toISOString());
});

test("starts a new day at its first reading instead of counting usage since yesterday's last reading", () => {
  const yesterday: DailyQuotaRecord = {
    date: "2026-12-15",
    used: 50,
    since: null,
    lastUsed: 200,
    resetDate
  };
  const firstToday = advanceDailyQuota(yesterday, 204, resetDate, morning);
  assert.deepEqual(firstToday, {
    date: "2026-12-16",
    used: 0,
    since: morning.toISOString(),
    lastUsed: 204,
    resetDate
  });
  assert.equal(advanceDailyQuota(firstToday, 210, resetDate, new Date(2026, 11, 16, 11)).used, 6);
});

test("handles monthly resets and ignores small decreases", () => {
  const previous: DailyQuotaRecord = {
    date: "2027-01-01",
    used: 10,
    since: null,
    lastUsed: 29_000,
    resetDate
  };
  const afterReset = advanceDailyQuota(
    previous,
    6,
    "2027-02-01T00:00:00.000Z",
    new Date(2027, 0, 1, 9)
  );
  assert.equal(afterReset.used, 16);
  assert.equal(afterReset.lastUsed, 6);

  const decreased = advanceDailyQuota(afterReset, 5.5, afterReset.resetDate, new Date(2027, 0, 1, 10));
  assert.equal(decreased.used, 16);
  assert.equal(decreased.lastUsed, 5.5);
});

test("persists daily usage across tracker instances and recovers from invalid files", async (t) => {
  const directory = await mkdtemp(path.join(tmpdir(), "copilot-web-quota-test-"));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const filePath = path.join(directory, "state", "quota-daily.json");
  let now = morning;
  const clock = () => now;

  await new DailyQuotaTracker(filePath, clock).observe(100, resetDate);
  now = new Date(2026, 11, 16, 12);
  const restarted = await new DailyQuotaTracker(filePath, clock).observe(108, resetDate);
  assert.equal(restarted.used, 8);
  assert.equal(restarted.since, morning.toISOString());
  assert.deepEqual(JSON.parse(await readFile(filePath, "utf8")), restarted);

  await writeFile(filePath, "{not json");
  t.mock.method(console, "warn", () => undefined);
  const recovered = await new DailyQuotaTracker(filePath, clock).observe(110, resetDate);
  assert.equal(recovered.used, 0);
  assert.equal(recovered.lastUsed, 110);
});

test("reproduces the December plan: 16 working days, 1,875 per day, 11 × 1,875 on Dec 16", () => {
  // 23 weekdays minus 7 days off leave 16 working days. Dec 14 is past, so only it lowers today's number.
  const daysOff = ["2026-12-14", "2026-12-24", "2026-12-25", "2026-12-28", "2026-12-29", "2026-12-30", "2026-12-31"]
    .map((date) => ({ date, amount: 1 }));
  const pace = monthlyPace(30000, new Date(2026, 11, 16, 9), daysOff);
  assert.equal(pace.workingDays, 16);
  assert.equal(pace.workingDay, 11);
  assert.equal(pace.dailyBudget, 1875);
  assert.equal(pace.limitToDate, 20625);
});

test("counts half days as half a working day, both in the pool and in today's number", () => {
  const pace = monthlyPace(30000, new Date(2026, 11, 16, 9), [{ date: "2026-12-14", amount: 0.5 }]);
  assert.equal(pace.workingDays, 22.5);
  assert.equal(pace.workingDay, 11.5);
  assert.ok(Math.abs(pace.limitToDate - 30000 / 22.5 * 11.5) < 1e-9);
});

test("keeps the number at the last working day on a weekend or on a day off today", () => {
  const friday = monthlyPace(30000, new Date(2026, 11, 18, 9), []);
  const saturday = monthlyPace(30000, new Date(2026, 11, 19, 9), []);
  assert.equal(saturday.workingDay, friday.workingDay);
  const dayOffToday = monthlyPace(30000, new Date(2026, 11, 16, 9), [{ date: "2026-12-16", amount: 1 }]);
  const yesterday = monthlyPace(30000, new Date(2026, 11, 15, 9), []);
  assert.equal(dayOffToday.workingDay, yesterday.workingDay);
});

test("counts weekdays through today and caps the limit at the monthly allowance", () => {
  const midMonth = monthlyPace(30000, new Date(2026, 11, 16, 9), []);
  assert.equal(midMonth.workingDays, 23);
  assert.equal(midMonth.workingDay, 12);
  const lastDay = monthlyPace(30000, new Date(2026, 11, 31, 18), []);
  assert.equal(lastDay.workingDay, lastDay.workingDays);
  assert.ok(Math.abs(lastDay.limitToDate - 30000) < 1e-6);
});

test("applies saved days off only within the month they were saved in", () => {
  const settings = {
    daysOff: [{ date: "2026-11-30", amount: 1 }, { date: "2026-12-14", amount: 0.5 }],
    savedOn: "2026-11-30"
  };
  assert.deepEqual(currentDaysOff(settings, new Date(2026, 10, 20)), [{ date: "2026-11-30", amount: 1 }]);
  assert.deepEqual(currentDaysOff(settings, new Date(2026, 11, 1)), []);
  assert.deepEqual(currentDaysOff(undefined, new Date(2026, 11, 1)), []);
});

test("counts the weekdays in the month", () => {
  assert.equal(weekdaysInMonth(new Date(2026, 11, 16)), 23);
  assert.equal(weekdaysInMonth(new Date(2026, 1, 10)), 20);
});

test("accepts only unique weekdays with amount 1 or 0.5, sorted by date", () => {
  assert.deepEqual(
    parseDaysOff([{ date: "2026-12-15", amount: 0.5 }, { date: "2026-12-14", amount: 1 }]),
    [{ date: "2026-12-14", amount: 1 }, { date: "2026-12-15", amount: 0.5 }]
  );
  assert.deepEqual(parseDaysOff([]), []);
  for (const invalid of [
    [{ date: "2026-12-13", amount: 1 }],
    [{ date: "2026-12-14", amount: 1 }, { date: "2026-12-14", amount: 0.5 }],
    [{ date: "2026-02-30", amount: 1 }],
    [{ date: "2026-12-14", amount: 0.25 }],
    [{ date: "2026-12-14" }],
    ["2026-12-14"],
    "2026-12-14"
  ]) {
    assert.equal(parseDaysOff(invalid), undefined);
  }
});

