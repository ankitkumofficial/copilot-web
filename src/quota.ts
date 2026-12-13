import { randomBytes } from "node:crypto";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import path from "node:path";

import { isRecord } from "./acp.js";
import { SerialTaskQueue } from "./persistence.js";

export interface DailyQuotaRecord {
  // Server-local calendar day (YYYY-MM-DD) the usage belongs to.
  date: string;
  used: number;
  // When the day's first reading was taken; null only in records written by an older version.
  since: string | null;
  lastUsed: number;
  resetDate: string | null;
}

export function localDate(now: Date): string {
  const month = String(now.getMonth() + 1).padStart(2, "0");
  const day = String(now.getDate()).padStart(2, "0");
  return `${now.getFullYear()}-${month}-${day}`;
}

function roundCredits(value: number): number {
  return Math.round(value * 1_000_000) / 1_000_000;
}

export function advanceDailyQuota(
  previous: DailyQuotaRecord | undefined,
  used: number,
  resetDate: string | null,
  now: Date
): DailyQuotaRecord {
  const date = localDate(now);
  if (!previous || previous.date !== date) {
    // The day's first reading is the baseline; earlier usage, including overnight, is not counted.
    return {
      date,
      used: 0,
      since: now.toISOString(),
      lastUsed: used,
      resetDate: resetDate ?? previous?.resetDate ?? null
    };
  }
  const quotaReset = previous.resetDate !== null &&
    resetDate !== null &&
    previous.resetDate !== resetDate;
  // After a quota reset the account counter restarts, so everything used since then is new.
  const delta = quotaReset ? used : Math.max(0, used - previous.lastUsed);
  return {
    date,
    used: roundCredits(previous.used + delta),
    since: previous.since,
    lastUsed: used,
    resetDate: resetDate ?? previous.resetDate
  };
}

function parseDailyQuotaRecord(value: unknown): DailyQuotaRecord | undefined {
  if (
    !isRecord(value) ||
    typeof value.date !== "string" ||
    !/^\d{4}-\d{2}-\d{2}$/.test(value.date) ||
    typeof value.used !== "number" ||
    !Number.isFinite(value.used) ||
    value.used < 0 ||
    (value.since !== null && (typeof value.since !== "string" || Number.isNaN(Date.parse(value.since)))) ||
    typeof value.lastUsed !== "number" ||
    !Number.isFinite(value.lastUsed) ||
    (value.resetDate !== null && typeof value.resetDate !== "string")
  ) {
    return undefined;
  }
  return {
    date: value.date,
    used: value.used,
    since: value.since,
    lastUsed: value.lastUsed,
    resetDate: value.resetDate
  };
}

async function loadDailyQuota(filePath: string): Promise<DailyQuotaRecord | undefined> {
  let content: string;
  try {
    content = await readFile(filePath, "utf8");
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    parsed = undefined;
  }
  const record = parseDailyQuotaRecord(parsed);
  if (!record) {
    console.warn(`[quota] Ignoring invalid daily quota usage at ${filePath}; tracking restarts now`);
  }
  return record;
}

async function saveDailyQuota(filePath: string, record: DailyQuotaRecord): Promise<void> {
  await writeJsonFile(filePath, record);
}

async function writeJsonFile(filePath: string, value: unknown): Promise<void> {
  await mkdir(path.dirname(filePath), { recursive: true });
  const temporaryPath = `${filePath}.${process.pid}.${randomBytes(8).toString("hex")}.tmp`;
  await writeFile(temporaryPath, JSON.stringify(value, null, 2) + "\n", "utf8");
  await rename(temporaryPath, filePath);
}

export class DailyQuotaTracker {
  private record: DailyQuotaRecord | undefined;
  private loaded = false;
  private readonly writes = new SerialTaskQueue();

  public constructor(
    private readonly filePath: string,
    private readonly now: () => Date = () => new Date()
  ) {}

  public observe(used: number, resetDate: string | null): Promise<DailyQuotaRecord> {
    return this.writes.enqueue(async () => {
      if (!this.loaded) {
        this.record = await loadDailyQuota(this.filePath);
        this.loaded = true;
      }
      const next = advanceDailyQuota(this.record, used, resetDate, this.now());
      if (JSON.stringify(next) !== JSON.stringify(this.record)) {
        await saveDailyQuota(this.filePath, next);
      }
      this.record = next;
      return next;
    });
  }
}

export interface DayOff {
  // Local calendar date (YYYY-MM-DD); only weekdays are accepted.
  date: string;
  // 1 for a full day off, 0.5 for a half day.
  amount: number;
}

export interface QuotaSettings {
  daysOff: DayOff[];
  // Local calendar day (YYYY-MM-DD) when the days off were saved.
  savedOn: string;
}

export interface MonthlyPace {
  daysOff: DayOff[];
  offDays: number;
  workingDays: number;
  workingDay: number;
  dailyBudget: number;
  limitToDate: number;
}

function isWeekdayDate(value: string): boolean {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(value);
  if (!match) {
    return false;
  }
  const date = new Date(Number(match[1]), Number(match[2]) - 1, Number(match[3]));
  return localDate(date) === value && isWeekday(date);
}

// Returns the days off sorted by date, or undefined unless each entry is a unique weekday with amount 1 or 0.5.
export function parseDaysOff(value: unknown): DayOff[] | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const entries: DayOff[] = [];
  for (const item of value) {
    const date = isRecord(item) ? item.date : undefined;
    const amount = isRecord(item) ? item.amount : undefined;
    if (typeof date !== "string" || !isWeekdayDate(date) || (amount !== 1 && amount !== 0.5)) {
      return undefined;
    }
    entries.push({ date, amount: amount === 1 ? 1 : 0.5 });
  }
  if (new Set(entries.map((entry) => entry.date)).size !== entries.length) {
    return undefined;
  }
  return entries.sort((a, b) => a.date.localeCompare(b.date));
}

// Days off only apply to the month they were saved in, so a new month starts with none.
export function currentDaysOff(settings: QuotaSettings | undefined, now: Date): DayOff[] {
  const month = localDate(now).slice(0, 7);
  if (settings === undefined || settings.savedOn.slice(0, 7) !== month) {
    return [];
  }
  return settings.daysOff.filter((day) => day.date.startsWith(`${month}-`));
}

function isWeekday(date: Date): boolean {
  const day = date.getDay();
  return day !== 0 && day !== 6;
}

export function weekdaysInMonth(now: Date): number {
  const year = now.getFullYear();
  const month = now.getMonth();
  const daysInMonth = new Date(year, month + 1, 0).getDate();
  let weekdays = 0;
  for (let day = 1; day <= daysInMonth; day += 1) {
    if (isWeekday(new Date(year, month, day))) {
      weekdays += 1;
    }
  }
  return weekdays;
}

export function monthlyPace(total: number, now: Date, daysOff: DayOff[]): MonthlyPace {
  const year = now.getFullYear();
  const month = now.getMonth();
  const today = localDate(now);
  const weekdays = weekdaysInMonth(now);
  let weekdaysSoFar = 0;
  for (let day = 1; day <= now.getDate(); day += 1) {
    if (isWeekday(new Date(year, month, day))) {
      weekdaysSoFar += 1;
    }
  }
  // Only days off on or before today reduce the working-day number; future days off are already
  // excluded from the monthly working days.
  const offDays = daysOff.reduce((sum, day) => sum + day.amount, 0);
  const offSoFar = daysOff
    .filter((day) => day.date <= today)
    .reduce((sum, day) => sum + day.amount, 0);
  const workingDays = Math.max(1, weekdays - offDays);
  const workingDay = Math.min(workingDays, Math.max(0, weekdaysSoFar - offSoFar));
  const dailyBudget = total / workingDays;
  return {
    daysOff,
    offDays,
    workingDays,
    workingDay,
    dailyBudget,
    limitToDate: dailyBudget * workingDay
  };
}

export async function loadQuotaSettings(filePath: string): Promise<QuotaSettings | undefined> {
  let content: string;
  try {
    content = await readFile(filePath, "utf8");
  } catch (error) {
    if (isRecord(error) && error.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(content);
  } catch {
    parsed = undefined;
  }
  if (
    isRecord(parsed) &&
    typeof parsed.savedOn === "string" &&
    /^\d{4}-\d{2}-\d{2}$/.test(parsed.savedOn)
  ) {
    const daysOff = parseDaysOff(parsed.daysOff);
    if (daysOff !== undefined) {
      return { daysOff, savedOn: parsed.savedOn };
    }
  }
  console.warn(`[quota] Ignoring invalid quota settings at ${filePath}; days off default to none`);
  return undefined;
}

export async function saveQuotaSettings(filePath: string, settings: QuotaSettings): Promise<void> {
  await writeJsonFile(filePath, settings);
}

