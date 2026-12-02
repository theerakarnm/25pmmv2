const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;
const weekdayNames = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"] as const;
const DAY_MS = 86_400_000;

type WallClock = {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
};

// Intl throws RangeError for an unknown zone. A missing or bad clinic zone means no dates are shown at all.
export function validZone(timezone: string | undefined): string | null {
  if (timezone === undefined) return null;
  try {
    new Intl.DateTimeFormat("en-US", { timeZone: timezone });
    return timezone;
  } catch {
    return null;
  }
}

function wallClock(instant: number, zone: string): WallClock {
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: zone,
    hourCycle: "h23",
    year: "numeric",
    month: "numeric",
    day: "numeric",
    hour: "numeric",
    minute: "numeric",
    second: "numeric",
  }).formatToParts(new Date(instant));
  const read = (type: Intl.DateTimeFormatPartTypes): number => Number(parts.find((part) => part.type === type)?.value ?? 0);
  return { year: read("year"), month: read("month"), day: read("day"), hour: read("hour"), minute: read("minute"), second: read("second") };
}

function offsetAt(instant: number, zone: string): number {
  const clock = wallClock(instant, zone);
  const wallAsUtc = Date.UTC(clock.year, clock.month - 1, clock.day, clock.hour, clock.minute, clock.second);
  return wallAsUtc - Math.floor(instant / 1000) * 1000;
}

function pad(value: number): string {
  return String(value).padStart(2, "0");
}

export function formatDate(instant: number, zone: string): string {
  const { year, month, day } = wallClock(instant, zone);
  return `${pad(day)} ${monthNames[month - 1] ?? ""} ${year}`;
}

export function formatClock(instant: number, zone: string): string {
  const { hour, minute } = wallClock(instant, zone);
  return `${pad(hour)}:${pad(minute)}`;
}

// The clinic-local calendar date as yyyy-mm-dd, the value format of an <input type="date">.
export function clinicDateInput(instant: number, zone: string): string {
  const { year, month, day } = wallClock(instant, zone);
  return `${year}-${pad(month)}-${pad(day)}`;
}

function dayNumber(instant: number, zone: string): number {
  const { year, month, day } = wallClock(instant, zone);
  return Date.UTC(year, month - 1, day) / DAY_MS;
}

function dayDistance(instant: number, now: number, zone: string): number {
  return dayNumber(instant, zone) - dayNumber(now, zone);
}

function shortDay(instant: number, zone: string): string {
  const { year, month, day } = wallClock(instant, zone);
  const weekday = weekdayNames[new Date(Date.UTC(year, month - 1, day)).getUTCDay()] ?? "";
  return `${weekday} ${pad(day)} ${monthNames[month - 1] ?? ""}`;
}

// "today 13:00", "tomorrow 08:00", otherwise "27 Nov 08:00".
export function formatNext(instant: number, now: number, zone: string): string {
  const distance = dayDistance(instant, now, zone);
  const clock = formatClock(instant, zone);
  if (distance === 0) return `today ${clock}`;
  if (distance === 1) return `tomorrow ${clock}`;
  return `${formatDate(instant, zone)} ${clock}`;
}

export function dayHeading(instant: number, now: number, zone: string): string {
  const distance = dayDistance(instant, now, zone);
  if (distance === 0) return `Today · ${shortDay(instant, zone)}`;
  if (distance === -1) return `Yesterday · ${shortDay(instant, zone)}`;
  return shortDay(instant, zone);
}

export function dayKey(instant: number, zone: string): string {
  return clinicDateInput(instant, zone);
}

// Last millisecond of a clinic-local yyyy-mm-dd date; null when the text is not a real date.
export function endOfClinicDay(dateText: string, zone: string): number | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})$/.exec(dateText);
  if (match === null) return null;
  const [year, month, day] = [Number(match[1]), Number(match[2]), Number(match[3])];
  const guess = Date.UTC(year, month - 1, day, 23, 59, 59, 999);
  if (new Date(guess).getUTCDate() !== day) return null;
  const first = guess - offsetAt(guess, zone);
  return guess - offsetAt(first, zone);
}
