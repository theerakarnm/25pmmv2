export type Timezone = "Asia/Bangkok" | "Asia/Singapore" | "Asia/Tokyo";

export type RepeatType = "ONCE" | "DAILY" | "WEEKLY" | "MONTHLY";
export type RepeatUntil = "PROTOCOL_EXPIRY" | "N_TIMES" | "CUSTOM_DATE";

export type StoredScheduleDetail = {
  readonly repeatType: RepeatType;
  readonly sendTime: string;
  readonly dayOfWeek: number | null;
  readonly dayOfMonth: number | null;
  readonly repeatUntil: RepeatUntil;
  readonly repeatValue: string | null;
};

export type SendTime = { readonly hour: number; readonly minute: number };
export type CalendarDate = { readonly year: number; readonly month: number; readonly day: number };

export type Until =
  | { readonly kind: "PROTOCOL_EXPIRY" }
  | { readonly kind: "N_TIMES"; readonly count: number }
  | { readonly kind: "CUSTOM_DATE"; readonly instant: Date };

export type ScheduleRule =
  | { readonly repeatType: "ONCE"; readonly sendTime: SendTime; readonly date: CalendarDate | null }
  | { readonly repeatType: "DAILY"; readonly sendTime: SendTime; readonly until: Until }
  | { readonly repeatType: "WEEKLY"; readonly sendTime: SendTime; readonly dayOfWeek: number; readonly until: Until }
  | { readonly repeatType: "MONTHLY"; readonly sendTime: SendTime; readonly dayOfMonth: number; readonly until: Until };

export class InvalidScheduleError extends Error {
  readonly field: string;
  readonly reason: string;

  constructor(field: string, reason: string) {
    super(`Invalid schedule ${field}: ${reason}`);
    this.name = "InvalidScheduleError";
    this.field = field;
    this.reason = reason;
  }
}

const SEND_TIME_PATTERN = /^(\d{2}):(\d{2})$/;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const INSTANT_PATTERN = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2})(?:\.\d+)?)?(?:Z|[+-]\d{2}:\d{2})$/;
const POSITIVE_INTEGER_PATTERN = /^[1-9]\d*$/;
const MILLISECONDS_PER_DAY = 86_400_000;

function daysInMonth(year: number, month: number): number {
  return new Date(Date.UTC(year, month, 0)).getUTCDate();
}

function isRealDate(year: number, month: number, day: number): boolean {
  return month >= 1 && month <= 12 && day >= 1 && day <= daysInMonth(year, month);
}

function parseSendTime(value: string): SendTime {
  const match = SEND_TIME_PATTERN.exec(value);
  const hour = Number(match?.[1]);
  const minute = Number(match?.[2]);
  if (match === null || hour > 23 || minute > 59) {
    throw new InvalidScheduleError("sendTime", "must be HH:MM from 00:00 to 23:59");
  }
  return { hour, minute };
}

function parseIntegerInRange(value: number | null, field: string, min: number, max: number): number {
  if (value === null || !Number.isInteger(value) || value < min || value > max) {
    throw new InvalidScheduleError(field, `must be an integer from ${min} to ${max}`);
  }
  return value;
}

function parseOnceDate(value: string | null): CalendarDate | null {
  if (value === null) return null;
  const match = DATE_PATTERN.exec(value);
  const year = Number(match?.[1]);
  const month = Number(match?.[2]);
  const day = Number(match?.[3]);
  if (match === null || !isRealDate(year, month, day)) {
    throw new InvalidScheduleError("repeatValue", "must be an existing date as YYYY-MM-DD");
  }
  return { year, month, day };
}

function parseCustomInstant(value: string | null): Date {
  const match = value === null ? null : INSTANT_PATTERN.exec(value);
  if (value === null || match === null) {
    throw new InvalidScheduleError("repeatValue", "must be an ISO instant with Z or a UTC offset");
  }
  const [year, month, day, hour, minute, second] = match.slice(1).map(Number);
  const instant = new Date(value);
  const fieldsInRange =
    isRealDate(year ?? 0, month ?? 0, day ?? 0) && (hour ?? 0) <= 23 && (minute ?? 0) <= 59 && (second ?? 0) <= 59;
  if (!fieldsInRange || Number.isNaN(instant.getTime())) {
    throw new InvalidScheduleError("repeatValue", "must be an existing ISO instant");
  }
  return instant;
}

function parseUntil(row: StoredScheduleDetail): Until {
  switch (row.repeatUntil) {
    case "PROTOCOL_EXPIRY":
      return { kind: "PROTOCOL_EXPIRY" };
    case "N_TIMES": {
      if (row.repeatValue === null || !POSITIVE_INTEGER_PATTERN.test(row.repeatValue)) {
        throw new InvalidScheduleError("repeatValue", "must be a positive integer");
      }
      return { kind: "N_TIMES", count: Number(row.repeatValue) };
    }
    case "CUSTOM_DATE":
      return { kind: "CUSTOM_DATE", instant: parseCustomInstant(row.repeatValue) };
    default: {
      const unreachable: never = row.repeatUntil;
      throw new InvalidScheduleError("repeatUntil", `unknown value ${String(unreachable)}`);
    }
  }
}

/** The only place stored rows are validated; everything downstream trusts the rule. */
export function parseScheduleDetail(row: StoredScheduleDetail): ScheduleRule {
  const sendTime = parseSendTime(row.sendTime);
  switch (row.repeatType) {
    case "ONCE":
      return { repeatType: "ONCE", sendTime, date: parseOnceDate(row.repeatValue) };
    case "DAILY":
      return { repeatType: "DAILY", sendTime, until: parseUntil(row) };
    case "WEEKLY":
      return {
        repeatType: "WEEKLY",
        sendTime,
        dayOfWeek: parseIntegerInRange(row.dayOfWeek, "dayOfWeek", 0, 6),
        until: parseUntil(row),
      };
    case "MONTHLY":
      return {
        repeatType: "MONTHLY",
        sendTime,
        dayOfMonth: parseIntegerInRange(row.dayOfMonth, "dayOfMonth", 1, 31),
        until: parseUntil(row),
      };
    default: {
      const unreachable: never = row.repeatType;
      throw new InvalidScheduleError("repeatType", `unknown value ${String(unreachable)}`);
    }
  }
}

const formatters = new Map<Timezone, Intl.DateTimeFormat>();

function formatterFor(timezone: Timezone): Intl.DateTimeFormat {
  const cached = formatters.get(timezone);
  if (cached !== undefined) return cached;
  const created = new Intl.DateTimeFormat("en-US", {
    timeZone: timezone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  });
  formatters.set(timezone, created);
  return created;
}

/** Wall clock of an instant in the zone, read as if it were UTC fields. */
function wallClockAsUtcMs(instant: Date, timezone: Timezone): number {
  const parts = new Map<string, number>();
  for (const part of formatterFor(timezone).formatToParts(instant)) {
    parts.set(part.type, Number(part.value));
  }
  const get = (type: string): number => parts.get(type) ?? 0;
  return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
}

function localDateOf(instant: Date, timezone: Timezone): CalendarDate {
  const wall = new Date(wallClockAsUtcMs(instant, timezone));
  return { year: wall.getUTCFullYear(), month: wall.getUTCMonth() + 1, day: wall.getUTCDate() };
}

function instantAt(date: CalendarDate, sendTime: SendTime, timezone: Timezone): Date {
  const wallMs = Date.UTC(date.year, date.month - 1, date.day, sendTime.hour, sendTime.minute);
  // Two passes settle the offset even when it differs between the guess and the answer.
  const firstGuess = wallMs - (wallClockAsUtcMs(new Date(wallMs), timezone) - wallMs);
  return new Date(wallMs - (wallClockAsUtcMs(new Date(firstGuess), timezone) - firstGuess));
}

/** The instant the clinic-local day starts, `dayOffset` days from the day `instant` falls on. */
export function localDayStart(instant: Date, dayOffset: number, timezone: Timezone): Date {
  const { year, month, day } = localDateOf(instant, timezone);
  // Date.UTC rolls an out-of-range day into the right month, so the offset never needs 24h arithmetic.
  const target = new Date(Date.UTC(year, month - 1, day + dayOffset));
  return instantAt({ year: target.getUTCFullYear(), month: target.getUTCMonth() + 1, day: target.getUTCDate() }, { hour: 0, minute: 0 }, timezone);
}

/** Calendar days from the local day of `from` to the local day of `to`; negative when `to` is earlier. */
export function localDaysBetween(from: Date, to: Date, timezone: Timezone): number {
  const dayKey = ({ year, month, day }: CalendarDate) => Date.UTC(year, month - 1, day);
  return (dayKey(localDateOf(to, timezone)) - dayKey(localDateOf(from, timezone))) / MILLISECONDS_PER_DAY;
}

function nextDay(date: CalendarDate): CalendarDate {
  const next = new Date(Date.UTC(date.year, date.month - 1, date.day) + MILLISECONDS_PER_DAY);
  return { year: next.getUTCFullYear(), month: next.getUTCMonth() + 1, day: next.getUTCDate() };
}

type RepeatingRule = Exclude<ScheduleRule, { repeatType: "ONCE" }>;

function matchesRule(rule: RepeatingRule, date: CalendarDate): boolean {
  switch (rule.repeatType) {
    case "DAILY":
      return true;
    case "WEEKLY":
      return new Date(Date.UTC(date.year, date.month - 1, date.day)).getUTCDay() === rule.dayOfWeek;
    case "MONTHLY":
      // A day missing from a short month falls back to that month's last day.
      return date.day === Math.min(rule.dayOfMonth, daysInMonth(date.year, date.month));
    default: {
      const unreachable: never = rule;
      return unreachable;
    }
  }
}

function inWindow(instant: Date, applyInstant: Date, expiryInstant: Date): boolean {
  return instant.getTime() >= applyInstant.getTime() && instant.getTime() < expiryInstant.getTime();
}

function expandOnce(
  rule: Extract<ScheduleRule, { repeatType: "ONCE" }>,
  applyInstant: Date,
  expiryInstant: Date,
  timezone: Timezone,
): Date[] {
  const date = rule.date ?? localDateOf(applyInstant, timezone);
  const instant = instantAt(date, rule.sendTime, timezone);
  return inWindow(instant, applyInstant, expiryInstant) ? [instant] : [];
}

function expandRepeating(
  rule: RepeatingRule,
  applyInstant: Date,
  expiryInstant: Date,
  timezone: Timezone,
): Date[] {
  const hits: Date[] = [];
  const lastDay = localDateOf(expiryInstant, timezone);
  const lastDayKey = Date.UTC(lastDay.year, lastDay.month - 1, lastDay.day);
  let day = localDateOf(applyInstant, timezone);
  while (Date.UTC(day.year, day.month - 1, day.day) <= lastDayKey) {
    const instant = instantAt(day, rule.sendTime, timezone);
    if (matchesRule(rule, day) && inWindow(instant, applyInstant, expiryInstant)) hits.push(instant);
    day = nextDay(day);
  }
  return hits;
}

function applyUntil(hits: Date[], until: Until): Date[] {
  switch (until.kind) {
    case "PROTOCOL_EXPIRY":
      return hits;
    case "N_TIMES":
      return hits.slice(0, until.count);
    case "CUSTOM_DATE":
      return hits.filter((hit) => hit.getTime() <= until.instant.getTime());
    default: {
      const unreachable: never = until;
      return unreachable;
    }
  }
}

/** Send instants in [applyInstant, expiryInstant), ascending. The rule is trusted: parse it first. */
export function expandSchedule(
  rule: ScheduleRule,
  applyInstant: Date,
  expiryInstant: Date,
  timezone: Timezone,
): Date[] {
  switch (rule.repeatType) {
    case "ONCE":
      return expandOnce(rule, applyInstant, expiryInstant, timezone);
    case "DAILY":
    case "WEEKLY":
    case "MONTHLY":
      return applyUntil(expandRepeating(rule, applyInstant, expiryInstant, timezone), rule.until);
    default: {
      const unreachable: never = rule;
      return unreachable;
    }
  }
}
