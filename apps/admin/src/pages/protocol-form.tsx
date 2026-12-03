import { CalendarDays, ChevronDown, ChevronLeft, ChevronRight, FileText, Image as ImageIcon, ImagePlus, Plus, Trash2, Undo2, Video, X } from "lucide-react";
import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from "react";
import { Link, useNavigate, useOutletContext, useParams } from "react-router";
import { request } from "../api.ts";
import { LoadError } from "../components/load-error.tsx";
import { MessageTypeIcon, type MessageType } from "../components/message-type-icon.tsx";
import { useSessionControls } from "../session-provider.tsx";
import type { Session } from "../session.ts";
import "./protocol-form.css";

type RepeatType = "ONCE" | "DAILY" | "WEEKLY" | "MONTHLY";
type RepeatUntil = "PROTOCOL_EXPIRY" | "N_TIMES" | "CUSTOM_DATE";
type UploadKind = "image" | "video" | "preview";
type UploadSlot = "content" | "preview";

const messageTypes: readonly MessageType[] = ["TEXT", "IMAGE", "VIDEO", "FLEX"];
const repeatTypes: readonly RepeatType[] = ["ONCE", "DAILY", "WEEKLY", "MONTHLY"];
const repeatUntils: readonly RepeatUntil[] = ["PROTOCOL_EXPIRY", "N_TIMES", "CUSTOM_DATE"];

const repeatLabels: Readonly<Record<RepeatType, string>> = { ONCE: "Once", DAILY: "Daily", WEEKLY: "Weekly", MONTHLY: "Monthly" };
const messageTypeLabels: Readonly<Record<MessageType, string>> = { TEXT: "Text", IMAGE: "Image", VIDEO: "Video", FLEX: "Flex" };
const untilLabels: Readonly<Record<RepeatUntil, string>> = { PROTOCOL_EXPIRY: "Protocol end", N_TIMES: "N times", CUSTOM_DATE: "Specific end" };
// Option order is Monday first; the stored value is 0 = Sunday to 6 = Saturday.
const weekdays: readonly { readonly value: number; readonly name: string }[] = [
  { value: 1, name: "Monday" },
  { value: 2, name: "Tuesday" },
  { value: 3, name: "Wednesday" },
  { value: 4, name: "Thursday" },
  { value: 5, name: "Friday" },
  { value: 6, name: "Saturday" },
  { value: 0, name: "Sunday" },
];
const zoneLabels: ReadonlyMap<string, string> = new Map([
  ["Asia/Bangkok", "Thailand time (GMT+7)"],
  ["Asia/Singapore", "Singapore time (GMT+8)"],
  ["Asia/Tokyo", "Japan time (GMT+9)"],
]);

const HOURS: readonly string[] = Array.from({ length: 24 }, (_, hour) => String(hour).padStart(2, "0"));
const MINUTES: readonly string[] = ["00", "10", "20", "30", "40", "50"];
const MONTH_DAYS: readonly number[] = Array.from({ length: 31 }, (_, index) => index + 1);

const NAME_MAX = 200;
const DESCRIPTION_MAX = 2000;
const EXPIRY_MAX = 3650;
const MESSAGES_MAX = 100;
const TEXT_MAX = 5000;
const FLEX_MAX = 50_000;
const ALT_MAX = 400;
const MAX_GRID_CELLS = 60;
const OVERVIEW_DEBOUNCE_MS = 400;
const UNDO_VISIBLE_MS = 8000;
const DAY_MS = 86_400_000;
const MB = 1024 * 1024;

const SEND_TIME_PATTERN = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_PATTERN = /^(\d{4})-(\d{2})-(\d{2})$/;
const POSITIVE_INTEGER_PATTERN = /^[1-9]\d*$/;

type DraftMessage = {
  readonly uid: number;
  readonly messageType: MessageType;
  readonly content: string;
  readonly previewUrl: string;
  readonly altText: string;
  readonly repeatType: RepeatType;
  readonly sendTime: string;
  // The minute loaded from the server when it is not on the 10-minute grid; dropped once the person picks a minute.
  readonly loadedMinute: string | null;
  readonly dayOfWeek: number;
  readonly dayOfMonth: number;
  readonly repeatUntil: RepeatUntil;
  readonly times: string;
  readonly endDate: string;
  // A loaded CUSTOM_DATE instant is sent back unchanged until the end date is edited.
  readonly endInstant: string | null;
  readonly onceDate: string;
};

type Draft = {
  readonly name: string;
  readonly condition: string;
  readonly description: string;
  readonly expiryDays: string;
  readonly messages: readonly DraftMessage[];
};

type StoredMessage = {
  readonly order: number;
  readonly messageType: MessageType;
  readonly content: string;
  readonly repeatType: RepeatType;
  readonly sendTime: string;
  readonly dayOfWeek: number | null;
  readonly dayOfMonth: number | null;
  readonly repeatUntil: RepeatUntil;
  readonly repeatValue: string | null;
  readonly previewUrl: string | null;
  readonly altText: string | null;
};

type StoredProtocol = {
  readonly name: string;
  readonly condition: string;
  readonly description: string | null;
  readonly expiryDays: number;
  readonly messages: readonly StoredMessage[];
};

type ScheduleBody = {
  readonly repeatType: RepeatType;
  readonly sendTime: string;
  readonly dayOfWeek?: number;
  readonly dayOfMonth?: number;
  readonly repeatUntil?: RepeatUntil;
  readonly repeatValue?: string;
};

type MessageBody = ScheduleBody & {
  readonly order: number;
  readonly messageType: MessageType;
  readonly content: string;
  readonly previewUrl?: string;
  readonly altText?: string;
};

type ProtocolBody = {
  readonly name: string;
  readonly condition: string;
  readonly description: string | null;
  readonly expiryDays: number;
  readonly messages: readonly MessageBody[];
};

type OverviewRequest = { readonly expiryDays: number; readonly messages: readonly ScheduleBody[] };
type Send = { readonly scheduledAt: number; readonly messageIndex: number };
type OverviewData = { readonly days: number; readonly appliedAt: number; readonly sends: readonly Send[] };

// ---- parsing at the API boundary ----

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function oneOf<T extends string>(values: readonly T[], value: unknown): T | null {
  return values.find((candidate) => candidate === value) ?? null;
}

function isNullableString(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isNullableNumber(value: unknown): value is number | null {
  return value === null || typeof value === "number";
}

function parseStoredMessage(value: unknown): StoredMessage | null {
  if (!isRecord(value)) return null;
  const messageType = oneOf(messageTypes, value.messageType);
  const repeatType = oneOf(repeatTypes, value.repeatType);
  const repeatUntil = oneOf(repeatUntils, value.repeatUntil);
  const { order, content, sendTime, dayOfWeek, dayOfMonth, repeatValue, previewUrl, altText } = value;
  if (messageType === null || repeatType === null || repeatUntil === null) return null;
  if (typeof order !== "number" || typeof content !== "string" || typeof sendTime !== "string" || !SEND_TIME_PATTERN.test(sendTime)) return null;
  if (!isNullableNumber(dayOfWeek) || !isNullableNumber(dayOfMonth)) return null;
  if (!isNullableString(repeatValue) || !isNullableString(previewUrl) || !isNullableString(altText)) return null;
  return { order, messageType, content, repeatType, sendTime, dayOfWeek, dayOfMonth, repeatUntil, repeatValue, previewUrl, altText };
}

function parseStoredProtocol(body: unknown): StoredProtocol | null {
  if (!isRecord(body)) return null;
  const { name, condition, description, expiryDays, messages } = body;
  if (typeof name !== "string" || typeof condition !== "string" || !isNullableString(description) || typeof expiryDays !== "number") return null;
  if (!Array.isArray(messages)) return null;
  const parsed = messages.map(parseStoredMessage);
  if (!parsed.every((message) => message !== null)) return null;
  return { name, condition, description, expiryDays, messages: [...parsed].sort((a, b) => a.order - b.order) };
}

function parseOverview(body: unknown, days: number): OverviewData | null {
  if (!isRecord(body) || typeof body.appliedAt !== "number" || !Array.isArray(body.sends)) return null;
  const sends = body.sends.map((entry: unknown): Send | null =>
    isRecord(entry) && typeof entry.scheduledAt === "number" && typeof entry.messageIndex === "number" ? { scheduledAt: entry.scheduledAt, messageIndex: entry.messageIndex } : null,
  );
  return sends.every((send) => send !== null) ? { days, appliedAt: body.appliedAt, sends } : null;
}

function parseKey(body: unknown): string | null {
  return isRecord(body) && typeof body.key === "string" && body.key !== "" ? body.key : null;
}

function parseCreatedId(body: unknown): string | null {
  return isRecord(body) && typeof body.id === "string" && body.id !== "" ? body.id : null;
}

// ---- clinic time zone helpers ----

const zoneFormatters = new Map<string, Intl.DateTimeFormat>();

function zoneFormatter(timezone: string): Intl.DateTimeFormat {
  const cached = zoneFormatters.get(timezone);
  if (cached !== undefined) return cached;
  const created = new Intl.DateTimeFormat("en-US", { timeZone: timezone, hourCycle: "h23", year: "numeric", month: "numeric", day: "numeric", hour: "numeric", minute: "numeric", second: "numeric" });
  zoneFormatters.set(timezone, created);
  return created;
}

/** The wall clock of an instant in the zone, read as if it were UTC. */
function wallClockMs(ms: number, timezone: string): number {
  const parts = zoneFormatter(timezone).formatToParts(ms);
  const get = (type: string) => Number(parts.find((part) => part.type === type)?.value ?? 0);
  return Date.UTC(get("year"), get("month") - 1, get("day"), get("hour"), get("minute"), get("second"));
}

function clinicDayNumber(ms: number, timezone: string): number {
  return Math.floor(wallClockMs(ms, timezone) / DAY_MS);
}

function clinicDateInput(ms: number, timezone: string): string {
  return new Date(wallClockMs(ms, timezone)).toISOString().slice(0, 10);
}

function parseDate(value: string): { readonly year: number; readonly month: number; readonly day: number } | null {
  const match = DATE_PATTERN.exec(value);
  if (match === null) return null;
  return { year: Number(match[1]), month: Number(match[2]), day: Number(match[3]) };
}

/** 23:59:59 of the date in the clinic zone, because the engine keeps sends at or before the instant. */
function endOfDayInstant(date: string, timezone: string): string | null {
  const parsed = parseDate(date);
  if (parsed === null) return null;
  const wall = Date.UTC(parsed.year, parsed.month - 1, parsed.day, 23, 59, 59);
  // Two passes settle the offset when it differs between the guess and the answer.
  const first = wall - (wallClockMs(wall, timezone) - wall);
  return new Date(wall - (wallClockMs(first, timezone) - first)).toISOString();
}

function startLabel(ms: number, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: timezone, weekday: "short", day: "numeric", month: "short" }).formatToParts(ms);
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? "";
  return `${part("weekday")} ${part("day")} ${part("month")}`;
}

function dateLabel(value: string): string {
  const parsed = parseDate(value);
  if (parsed === null) return value;
  return new Intl.DateTimeFormat("en-US", { timeZone: "UTC", day: "numeric", month: "short", year: "numeric" }).format(Date.UTC(parsed.year, parsed.month - 1, parsed.day));
}

function timeHelp(timezone: string): string {
  return zoneLabels.get(timezone) ?? `${timezone} time`;
}

// ---- draft <-> stored ----

let lastUid = 0;
function newUid(): number {
  lastUid += 1;
  return lastUid;
}

function newMessage(): DraftMessage {
  return {
    uid: newUid(),
    messageType: "TEXT",
    content: "",
    previewUrl: "",
    altText: "",
    repeatType: "DAILY",
    sendTime: "09:00",
    loadedMinute: null,
    dayOfWeek: 1,
    dayOfMonth: 1,
    repeatUntil: "PROTOCOL_EXPIRY",
    times: "2",
    endDate: "",
    endInstant: null,
    onceDate: "",
  };
}

function emptyDraft(): Draft {
  return { name: "", condition: "", description: "", expiryDays: "30", messages: [newMessage()] };
}

function draftMessageFromStored(stored: StoredMessage, timezone: string): DraftMessage {
  const { repeatValue } = stored;
  const customMs = stored.repeatUntil === "CUSTOM_DATE" && repeatValue !== null ? Date.parse(repeatValue) : Number.NaN;
  const minute = stored.sendTime.slice(3, 5);
  return {
    ...newMessage(),
    messageType: stored.messageType,
    content: stored.content,
    previewUrl: stored.previewUrl ?? "",
    altText: stored.altText ?? "",
    repeatType: stored.repeatType,
    sendTime: stored.sendTime,
    loadedMinute: MINUTES.includes(minute) ? null : minute,
    dayOfWeek: stored.dayOfWeek ?? 1,
    dayOfMonth: stored.dayOfMonth ?? 1,
    repeatUntil: stored.repeatUntil,
    times: stored.repeatUntil === "N_TIMES" ? (repeatValue ?? "") : "2",
    endDate: Number.isNaN(customMs) ? "" : clinicDateInput(customMs, timezone),
    endInstant: stored.repeatUntil === "CUSTOM_DATE" ? repeatValue : null,
    onceDate: stored.repeatType === "ONCE" ? (repeatValue ?? "") : "",
  };
}

function draftFromStored(stored: StoredProtocol, timezone: string): Draft {
  return {
    name: stored.name,
    condition: stored.condition,
    description: stored.description ?? "",
    expiryDays: String(stored.expiryDays),
    messages: stored.messages.map((message) => draftMessageFromStored(message, timezone)),
  };
}

function untilFields(message: DraftMessage, timezone: string): Pick<ScheduleBody, "repeatUntil" | "repeatValue"> {
  switch (message.repeatUntil) {
    case "PROTOCOL_EXPIRY":
      return { repeatUntil: "PROTOCOL_EXPIRY" };
    case "N_TIMES":
      return { repeatUntil: "N_TIMES", repeatValue: message.times };
    case "CUSTOM_DATE": {
      const instant = message.endInstant ?? endOfDayInstant(message.endDate, timezone);
      return instant === null ? { repeatUntil: "CUSTOM_DATE" } : { repeatUntil: "CUSTOM_DATE", repeatValue: instant };
    }
  }
}

/** Mirrors storedSchedule in the worker: a day field or end rule is sent only where the repeat type reads it. */
function scheduleBody(message: DraftMessage, timezone: string): ScheduleBody {
  const base = { repeatType: message.repeatType, sendTime: message.sendTime };
  switch (message.repeatType) {
    case "ONCE":
      return message.onceDate === "" ? base : { ...base, repeatValue: message.onceDate };
    case "DAILY":
      return { ...base, ...untilFields(message, timezone) };
    case "WEEKLY":
      return { ...base, dayOfWeek: message.dayOfWeek, ...untilFields(message, timezone) };
    case "MONTHLY":
      return { ...base, dayOfMonth: message.dayOfMonth, ...untilFields(message, timezone) };
  }
}

function messageBody(message: DraftMessage, order: number, timezone: string): MessageBody {
  return {
    order,
    messageType: message.messageType,
    content: message.content,
    ...scheduleBody(message, timezone),
    ...(message.messageType === "VIDEO" ? { previewUrl: message.previewUrl } : {}),
    ...(message.messageType === "FLEX" ? { altText: message.altText } : {}),
  };
}

function payloadFromDraft(draft: Draft, timezone: string): ProtocolBody {
  const description = draft.description.trim();
  return {
    name: draft.name.trim(),
    condition: draft.condition.trim(),
    description: description === "" ? null : description,
    expiryDays: Number(draft.expiryDays),
    messages: draft.messages.map((message, index) => messageBody(message, index + 1, timezone)),
  };
}

// ---- validation ----

// "required" errors wait for the first save attempt; "invalid" ones show at once.
type FieldError = { readonly text: string; readonly kind: "required" | "invalid" };

type MessageErrors = {
  readonly times: FieldError | null;
  readonly endDate: FieldError | null;
  readonly content: FieldError | null;
  readonly preview: FieldError | null;
  readonly altText: FieldError | null;
};

type DraftErrors = {
  readonly name: FieldError | null;
  readonly condition: FieldError | null;
  readonly description: FieldError | null;
  readonly expiryDays: FieldError | null;
  readonly count: FieldError | null;
  readonly messages: readonly MessageErrors[];
};

function textError(value: string, noun: string, max: number): FieldError | null {
  const length = value.trim().length;
  if (length === 0) return { kind: "required", text: `Enter ${noun}.` };
  return length > max ? { kind: "invalid", text: `Use ${max} characters or fewer.` } : null;
}

function expiryError(value: string): FieldError | null {
  const days = Number(value);
  const valid = /^\d+$/.test(value) && days >= 1 && days <= EXPIRY_MAX;
  return valid ? null : { kind: "invalid", text: `Enter a whole number from 1 to ${EXPIRY_MAX}.` };
}

function scheduleErrors(message: DraftMessage): Pick<MessageErrors, "times" | "endDate"> {
  const timesBad = message.repeatType !== "ONCE" && message.repeatUntil === "N_TIMES" && !POSITIVE_INTEGER_PATTERN.test(message.times);
  const dateBad = message.repeatType !== "ONCE" && message.repeatUntil === "CUSTOM_DATE" && message.endInstant === null && message.endDate === "";
  return {
    times: timesBad ? { kind: "invalid", text: "Enter a whole number, 1 or more." } : null,
    endDate: dateBad ? { kind: "invalid", text: "Pick an end date." } : null,
  };
}

function contentError(message: DraftMessage): FieldError | null {
  switch (message.messageType) {
    case "TEXT":
      return textError(message.content, "the message text", TEXT_MAX);
    case "FLEX":
      return textError(message.content, "the Flex JSON", FLEX_MAX);
    case "IMAGE":
      return message.content === "" ? { kind: "required", text: "Upload an image." } : null;
    case "VIDEO":
      return message.content === "" ? { kind: "required", text: "Upload a video." } : null;
  }
}

function messageErrors(message: DraftMessage): MessageErrors {
  return {
    ...scheduleErrors(message),
    content: contentError(message),
    preview: message.messageType === "VIDEO" && message.previewUrl === "" ? { kind: "required", text: "Upload a preview image." } : null,
    altText: message.messageType === "FLEX" ? textError(message.altText, "alt text", ALT_MAX) : null,
  };
}

function validateDraft(draft: Draft): DraftErrors {
  const count = draft.messages.length;
  return {
    name: textError(draft.name, "a protocol name", NAME_MAX),
    condition: textError(draft.condition, "a medical condition", NAME_MAX),
    description: draft.description.trim().length > DESCRIPTION_MAX ? { kind: "invalid", text: `Use ${DESCRIPTION_MAX} characters or fewer.` } : null,
    expiryDays: expiryError(draft.expiryDays),
    count: count === 0 ? { kind: "required", text: "Add at least one message." } : count > MESSAGES_MAX ? { kind: "invalid", text: `Use ${MESSAGES_MAX} messages or fewer.` } : null,
    messages: draft.messages.map(messageErrors),
  };
}

function isClean(errors: DraftErrors): boolean {
  const own = [errors.name, errors.condition, errors.description, errors.expiryDays, errors.count];
  const perMessage = errors.messages.flatMap((entry) => [entry.times, entry.endDate, entry.content, entry.preview, entry.altText]);
  return [...own, ...perMessage].every((error) => error === null);
}

function shown(error: FieldError | null, submitted: boolean): string | undefined {
  return error !== null && (error.kind === "invalid" || submitted) ? error.text : undefined;
}

/** The overview needs only the schedule to be sound, so it keeps updating while content is unfinished. */
function overviewRequest(draft: Draft, timezone: string): OverviewRequest | null {
  const count = draft.messages.length;
  const scheduleSound = draft.messages.every((message) => {
    const errors = scheduleErrors(message);
    return errors.times === null && errors.endDate === null;
  });
  if (expiryError(draft.expiryDays) !== null || count < 1 || count > MESSAGES_MAX || !scheduleSound) return null;
  return { expiryDays: Number(draft.expiryDays), messages: draft.messages.map((message) => scheduleBody(message, timezone)) };
}

// ---- overview grid ----

type TickMark = { readonly start: number; readonly span: number; readonly day: number };

type DayGrid = {
  readonly perCell: number;
  readonly rows: readonly (readonly boolean[])[];
  readonly counts: readonly number[];
  readonly ticks: readonly TickMark[];
};

function dayTicks(cells: number, perCell: number): TickMark[] {
  const step = cells <= 31 ? 7 : Math.ceil(cells / 5);
  const indexes = [0, ...Array.from({ length: Math.floor(cells / step) }, (_, k) => (k + 1) * step - 1)].filter((index) => index < cells);
  return [...new Set(indexes)].map((index) => ({ start: index + 1, span: Math.min(3, cells - index), day: index * perCell + 1 }));
}

function dayGrid(data: OverviewData, messageCount: number, timezone: string): DayGrid {
  const perCell = Math.max(1, Math.ceil(data.days / MAX_GRID_CELLS));
  const cells = Math.ceil(data.days / perCell);
  const rows = Array.from({ length: messageCount }, () => new Array<boolean>(cells).fill(false));
  const counts = new Array<number>(messageCount).fill(0);
  const appliedDay = clinicDayNumber(data.appliedAt, timezone);
  for (const send of data.sends) {
    const row = rows[send.messageIndex];
    if (row === undefined) continue;
    counts[send.messageIndex] = (counts[send.messageIndex] ?? 0) + 1;
    const cell = Math.floor((clinicDayNumber(send.scheduledAt, timezone) - appliedDay) / perCell);
    if (cell >= 0 && cell < cells) row[cell] = true;
  }
  return { perCell, rows, counts, ticks: dayTicks(cells, perCell) };
}

// ---- messages summary ----

function ordinal(day: number): string {
  const rest = day % 100;
  if (rest >= 11 && rest <= 13) return `${day}th`;
  return `${day}${["th", "st", "nd", "rd"][day % 10 > 3 ? 0 : day % 10] ?? "th"}`;
}

function whenText(message: DraftMessage): string {
  switch (message.repeatType) {
    case "ONCE":
      return message.onceDate === "" ? "Apply day" : dateLabel(message.onceDate);
    case "DAILY":
      return "Every day";
    case "WEEKLY":
      return `${weekdays.find((day) => day.value === message.dayOfWeek)?.name ?? "Weekly"}s`;
    case "MONTHLY":
      return `Every ${ordinal(message.dayOfMonth)}`;
  }
}

function untilText(message: DraftMessage): string {
  if (message.repeatType === "ONCE") return "";
  switch (message.repeatUntil) {
    case "PROTOCOL_EXPIRY":
      return "until protocol end";
    case "N_TIMES":
      return `${message.times} times`;
    case "CUSTOM_DATE":
      return message.endDate === "" ? "until the end date" : `until ${dateLabel(message.endDate)}`;
  }
}

function summaryText(message: DraftMessage, sendCount: number | undefined): string {
  const tail = sendCount === undefined ? untilText(message) : `${sendCount} ${sendCount === 1 ? "send" : "sends"}`;
  return [whenText(message), tail].filter((part) => part !== "").join(" · ");
}

// ---- loading and saving ----

type LoadOutcome =
  | { readonly kind: "ok"; readonly draft: Draft }
  | { readonly kind: "unauthorized" }
  | { readonly kind: "missing" }
  | { readonly kind: "failed" };

async function loadDraft(id: string, timezone: string): Promise<LoadOutcome> {
  const result = await request(`/protocols/${encodeURIComponent(id)}`);
  if (result.kind === "unauthorized") return { kind: "unauthorized" };
  if (result.kind === "failed") return result.status === 404 ? { kind: "missing" } : { kind: "failed" };
  const stored = parseStoredProtocol(result.body);
  return stored === null ? { kind: "failed" } : { kind: "ok", draft: draftFromStored(stored, timezone) };
}

type SaveOutcome =
  | { readonly kind: "created"; readonly id: string }
  | { readonly kind: "updated"; readonly draft: Draft }
  | { readonly kind: "unauthorized" }
  | { readonly kind: "rejected" }
  | { readonly kind: "failed" }
  | { readonly kind: "reload-failed" };

async function saveProtocol(id: string | undefined, body: ProtocolBody, timezone: string): Promise<SaveOutcome> {
  const result = id === undefined ? await request("/protocols", { method: "POST", body }) : await request(`/protocols/${encodeURIComponent(id)}`, { method: "PUT", body });
  if (result.kind === "unauthorized") return { kind: "unauthorized" };
  if (result.kind === "failed") return result.status === 400 || result.status === 422 ? { kind: "rejected" } : { kind: "failed" };
  if (id === undefined) {
    const createdId = parseCreatedId(result.body);
    return createdId === null ? { kind: "failed" } : { kind: "created", id: createdId };
  }
  const reloaded = await loadDraft(id, timezone);
  if (reloaded.kind === "ok") return { kind: "updated", draft: reloaded.draft };
  return reloaded.kind === "unauthorized" ? { kind: "unauthorized" } : { kind: "reload-failed" };
}

const SAVE_MESSAGES = {
  failed: "Couldn't save. Nothing was saved.",
  rejected: "The plan was rejected. Check the highlighted fields and save again.",
  reloadFailed: "Your changes were saved, but the page couldn't reload them. Reload the page to see the saved plan.",
  invalid: "Fix the highlighted fields before saving.",
} as const;

// ---- uploads ----

type UploadRule = { readonly types: readonly string[]; readonly maxBytes: number; readonly limit: string; readonly typeText: string };

const uploadRules: Readonly<Record<UploadKind, UploadRule>> = {
  image: { types: ["image/jpeg", "image/png"], maxBytes: 10 * MB, limit: "10 MB", typeText: "a JPG or PNG file" },
  video: { types: ["video/mp4"], maxBytes: 200 * MB, limit: "200 MB", typeText: "an MP4 file" },
  preview: { types: ["image/jpeg", "image/png"], maxBytes: 1 * MB, limit: "1 MB", typeText: "a JPG or PNG file" },
};

const uploadFailures: ReadonlyMap<number, string> = new Map([
  [413, "The file is too large."],
  [415, "This file type isn't allowed."],
  [400, "The file was rejected. Check that it is the right kind of file."],
  [411, "The browser did not send the file size. Try again or use another browser."],
  [503, "File storage is unavailable. Try again in a moment."],
]);

type UploadResult =
  | { readonly kind: "ok"; readonly key: string }
  | { readonly kind: "unauthorized" }
  | { readonly kind: "failed"; readonly reason: string };

function fileRejection(kind: UploadKind, file: File): string | null {
  const rule = uploadRules[kind];
  if (!rule.types.includes(file.type)) return `Use ${rule.typeText}. Nothing was uploaded.`;
  return file.size > rule.maxBytes ? `That file is larger than ${rule.limit}. Nothing was uploaded.` : null;
}

// request() in api.ts always JSON-encodes its body and api.ts is outside this lane, so the file goes through fetch.
async function uploadFile(kind: UploadKind, file: File): Promise<UploadResult> {
  let response: Response;
  try {
    response = await fetch(`/uploads?kind=${kind}`, { method: "POST", credentials: "include", headers: { "content-type": file.type }, body: file });
  } catch {
    return { kind: "failed", reason: "Could not upload, check the connection. Nothing was changed." };
  }
  if (response.status === 401) return { kind: "unauthorized" };
  if (!response.ok) return { kind: "failed", reason: `${uploadFailures.get(response.status) ?? "Couldn't upload the file."} Nothing was changed.` };
  const body: unknown = await response.json().catch(() => null);
  const key = parseKey(body);
  return key === null ? { kind: "failed", reason: "Couldn't upload the file. Nothing was changed." } : { kind: "ok", key };
}

function mediaBasename(stored: string): string {
  return stored.split(/[?#]/)[0]?.split("/").pop() ?? stored;
}

// ---- small shared pieces ----

type FieldBlockProps = {
  readonly id: string;
  readonly label: string;
  readonly help?: string;
  readonly error: string | undefined;
  readonly children: ReactNode;
};

// The message wrapper has a fixed id so a control can always point aria-describedby at it.
function FieldBlock({ id, label, help, error, children }: FieldBlockProps) {
  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      {children}
      <div id={`${id}-msg`} className="pform-msg-lines">
        {help === undefined ? null : <p className="help">{help}</p>}
        {error === undefined ? null : <p className="pform-error">{error}</p>}
      </div>
    </div>
  );
}

function plural(count: number, one: string, many: string): string {
  return `${count} ${count === 1 ? one : many}`;
}

// ---- basic information ----

type BasicProps = {
  readonly draft: Draft;
  readonly errors: DraftErrors;
  readonly submitted: boolean;
  readonly onChange: (patch: Partial<Draft>) => void;
};

function BasicInfo({ draft, errors, submitted, onChange }: BasicProps) {
  return (
    <section className="pform-card" aria-labelledby="pform-basic">
      <h2 id="pform-basic" className="pform-h2">
        Basic Information
      </h2>
      <FieldBlock id="pform-name" label="Protocol Name" error={shown(errors.name, submitted)}>
        <input id="pform-name" className="ctl" value={draft.name} aria-invalid={shown(errors.name, submitted) !== undefined} aria-describedby="pform-name-msg" onChange={(event) => onChange({ name: event.target.value })} />
      </FieldBlock>
      <FieldBlock id="pform-condition" label="Medical Condition" error={shown(errors.condition, submitted)}>
        <input id="pform-condition" className="ctl" value={draft.condition} aria-invalid={shown(errors.condition, submitted) !== undefined} aria-describedby="pform-condition-msg" onChange={(event) => onChange({ condition: event.target.value })} />
      </FieldBlock>
      <FieldBlock id="pform-days" label="Duration (Days)" help="Day 1 is the day the protocol is applied to a patient." error={shown(errors.expiryDays, submitted)}>
        <input id="pform-days" className="ctl pform-days" inputMode="numeric" value={draft.expiryDays} aria-invalid={shown(errors.expiryDays, submitted) !== undefined} aria-describedby="pform-days-msg" onChange={(event) => onChange({ expiryDays: event.target.value })} />
      </FieldBlock>
      <FieldBlock id="pform-description" label="Description" error={shown(errors.description, submitted)}>
        <textarea id="pform-description" className="ctl pform-textarea" rows={3} value={draft.description} aria-invalid={shown(errors.description, submitted) !== undefined} aria-describedby="pform-description-msg" onChange={(event) => onChange({ description: event.target.value })} />
      </FieldBlock>
    </section>
  );
}

// ---- schedule overview ----

type OverviewState = {
  readonly data: OverviewData | null;
  readonly status: "loading" | "ready" | "error";
  readonly blocked: boolean;
  readonly retry: () => void;
};

function useOverview(draft: Draft, timezone: string): OverviewState {
  const { load } = useSessionControls();
  const [data, setData] = useState<OverviewData | null>(null);
  const [status, setStatus] = useState<OverviewState["status"]>("loading");
  const [nonce, setNonce] = useState(0);
  const latest = useRef(0);
  const body = overviewRequest(draft, timezone);
  const key = body === null ? null : JSON.stringify(body);

  // The key stands for body: a new request is made only when the request content changes.
  useEffect(() => {
    const id = ++latest.current;
    if (body === null) return;
    setStatus("loading");
    const timer = setTimeout(async () => {
      const result = await request("/protocols/overview", { method: "POST", body });
      if (id !== latest.current) return;
      if (result.kind === "unauthorized") return void load();
      const parsed = result.kind === "ok" ? parseOverview(result.body, body.expiryDays) : null;
      if (parsed === null) return setStatus("error");
      setData(parsed);
      setStatus("ready");
    }, OVERVIEW_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [key, nonce, load]);

  return { data, status, blocked: body === null, retry: () => setNonce((value) => value + 1) };
}

function OverviewSkeleton() {
  return (
    <div className="pform-skeleton" aria-hidden="true">
      {[1, 2, 3].map((row) => (
        <span key={row} className="pform-skeleton-row" />
      ))}
    </div>
  );
}

function OverviewRow({ message, index, cells, count }: { readonly message: DraftMessage; readonly index: number; readonly cells: readonly boolean[]; readonly count: number }) {
  return (
    <div className="pform-ov-row">
      <span className="pform-ov-label">
        <span className="pform-num pform-muted">#{index + 1}</span>
        <MessageTypeIcon type={message.messageType} />
        <span>
          {repeatLabels[message.repeatType]} <span className="pform-num">{message.sendTime}</span>
        </span>
      </span>
      <div className="pform-cells" style={{ gridTemplateColumns: `repeat(${cells.length}, minmax(0, 1fr))` }} role="img" aria-label={`Message ${index + 1}: ${plural(count, "send", "sends")}`}>
        {cells.map((filled, cell) => (
          <span key={cell} className={filled ? "pform-cell pform-cell-on" : "pform-cell"} />
        ))}
      </div>
    </div>
  );
}

function OverviewBody({ view, grid, draft }: { readonly view: OverviewState; readonly grid: DayGrid | null; readonly draft: Draft }) {
  const { data } = view;
  if (data === null || grid === null) {
    if (view.blocked) return <p className="help">Fix the highlighted fields to see the overview.</p>;
    if (view.status === "error") return <OverviewError onRetry={view.retry} />;
    return <OverviewSkeleton />;
  }
  const cellCount = grid.rows[0]?.length ?? Math.ceil(data.days / grid.perCell);
  return (
    <>
      {view.blocked ? <p className="help">Fix the highlighted fields to update the overview</p> : null}
      {view.status === "error" ? <OverviewError onRetry={view.retry} /> : null}
      <div className="pform-ov">
        {draft.messages.map((message, index) => (
          <OverviewRow key={message.uid} message={message} index={index} cells={grid.rows[index] ?? []} count={grid.counts[index] ?? 0} />
        ))}
        <div className="pform-ov-row" aria-hidden="true">
          <span className="pform-axis-label">Day</span>
          <div className="pform-cells" style={{ gridTemplateColumns: `repeat(${cellCount}, minmax(0, 1fr))` }}>
            {grid.ticks.map((tick) => (
              <span key={tick.start} className="pform-tick pform-num" style={{ gridColumn: `${tick.start} / span ${tick.span}` }}>
                {tick.day}
              </span>
            ))}
          </div>
        </div>
      </div>
    </>
  );
}

function OverviewError({ onRetry }: { readonly onRetry: () => void }) {
  return (
    <div className="pform-inline-alert" role="alert">
      <span>Couldn't update the overview. Nothing was changed.</span>
      <button type="button" className="btn btn-outline btn-sm" onClick={onRetry}>
        Try again
      </button>
    </div>
  );
}

function OverviewCard({ view, grid, draft, timezone }: { readonly view: OverviewState; readonly grid: DayGrid | null; readonly draft: Draft; readonly timezone: string }) {
  const { data } = view;
  const perCell = grid?.perCell ?? 1;
  const start = data === null ? "today" : `today, ${startLabel(data.appliedAt, timezone)}`;
  return (
    <section className="pform-card" aria-labelledby="pform-overview">
      <div className="pform-card-head">
        <h2 id="pform-overview" className="pform-h2">
          Schedule overview
        </h2>
        {data === null ? null : <span className="pform-headline pform-num">{`${plural(data.sends.length, "message", "messages")} over ${plural(data.days, "day", "days")}`}</span>}
      </div>
      <p className="help">
        {perCell === 1 ? "Each square is one day." : `Each square is ${perCell} days.`} Filled = a message is sent. Weekly and monthly days assume the protocol starts {start}.
      </p>
      <OverviewBody view={view} grid={grid} draft={draft} />
    </section>
  );
}

// ---- message card ----

type MediaFieldProps = {
  readonly id: string;
  readonly label: string;
  readonly kind: UploadKind;
  readonly stored: string;
  readonly status: UploadStatus | undefined;
  readonly error: string | undefined;
  readonly onFile: (file: File) => void;
};

type UploadStatus = { readonly kind: "busy" } | { readonly kind: "error"; readonly text: string };

const mediaHelp: Readonly<Record<UploadKind, string>> = {
  image: "JPG or PNG, up to 10 MB.",
  video: "MP4, up to 200 MB.",
  preview: "Shown before the video plays. JPG or PNG, up to 1 MB. Required by LINE.",
};

function MediaField({ id, label, kind, stored, status, error, onFile }: MediaFieldProps) {
  const input = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);
  const busy = status?.kind === "busy";
  const Icon = kind === "video" ? Video : ImageIcon;
  const pick = (files: FileList | null) => {
    const file = files?.[0];
    if (file !== undefined) onFile(file);
  };
  const problem = status?.kind === "error" ? status.text : error;
  return (
    <div className="field" role="group" aria-labelledby={`${id}-label`}>
      <span className="pform-flabel" id={`${id}-label`}>
        {label}
      </span>
      <input ref={input} type="file" hidden accept={uploadRules[kind].types.join(",")} onChange={(event) => { pick(event.target.files); event.target.value = ""; }} />
      {stored !== "" ? (
        <div className="pform-file">
          <span className="pform-file-icon" aria-hidden="true">
            <Icon size={28} />
          </span>
          <div className="pform-file-text">
            <span className="pform-file-name">{mediaBasename(stored)}</span>
            <span className="pform-muted">{busy ? "Uploading…" : "Uploaded"}</span>
          </div>
          <button type="button" className="btn pform-btn-ghost btn-sm" disabled={busy} aria-label={`Replace ${label.toLowerCase()}`} onClick={() => input.current?.click()}>
            Replace
          </button>
        </div>
      ) : (
        <div
          className={dragging ? "pform-drop pform-drop-active" : "pform-drop"}
          onDragOver={(event) => { event.preventDefault(); setDragging(true); }}
          onDragLeave={() => setDragging(false)}
          onDrop={(event) => { event.preventDefault(); setDragging(false); pick(event.dataTransfer.files); }}
        >
          <span className="pform-drop-icon" aria-hidden="true">
            <ImagePlus size={22} />
          </span>
          {busy ? (
            <span className="pform-drop-text">Uploading…</span>
          ) : (
            <span className="pform-drop-text">
              Drag {kind === "video" ? "a video" : "an image"} here or{" "}
              <button type="button" className="pform-link-btn" aria-label={`Browse for ${label.toLowerCase()}`} onClick={() => input.current?.click()}>
                browse
              </button>
            </span>
          )}
        </div>
      )}
      <p className="help">{mediaHelp[kind]}</p>
      {problem === undefined ? null : <p className="pform-error" role="alert">{problem}</p>}
    </div>
  );
}

type TimeFieldProps = {
  readonly id: string;
  readonly message: DraftMessage;
  readonly timezone: string;
  readonly onChange: (patch: Partial<DraftMessage>) => void;
};

function TimeField({ id, message, timezone, onChange }: TimeFieldProps) {
  const hour = message.sendTime.slice(0, 2);
  const minute = message.sendTime.slice(3, 5);
  const minutes = message.loadedMinute === null ? MINUTES : [...MINUTES, message.loadedMinute].sort();
  return (
    <div className="field">
      <span className="pform-flabel" id={`${id}-label`}>
        Time
      </span>
      <div role="group" aria-labelledby={`${id}-label`} className="pform-time">
        <select className="ctl pform-num" aria-label="Hour" value={hour} onChange={(event) => onChange({ sendTime: `${event.target.value}:${minute}` })}>
          {HOURS.map((value) => (
            <option key={value}>{value}</option>
          ))}
        </select>
        <span className="pform-colon" aria-hidden="true">:</span>
        <select className="ctl pform-num" aria-label="Minute" value={minute} onChange={(event) => onChange({ sendTime: `${hour}:${event.target.value}`, loadedMinute: null })}>
          {minutes.map((value) => (
            <option key={value}>{value}</option>
          ))}
        </select>
      </div>
      <p className="help">{timeHelp(timezone)}</p>
    </div>
  );
}

const frequencyHelp: Readonly<Record<RepeatType, string>> = {
  ONCE: "Sends one time, on the day the protocol is applied.",
  DAILY: "Sends every day.",
  WEEKLY: "Sends every week on the day you pick.",
  MONTHLY: "Sends every month on the date you pick.",
};

function untilHelp(message: DraftMessage): string {
  switch (message.repeatUntil) {
    case "PROTOCOL_EXPIRY":
      return "Keeps sending until the protocol ends.";
    case "N_TIMES":
      return POSITIVE_INTEGER_PATTERN.test(message.times) ? `Stops after ${plural(Number(message.times), "send", "sends")}.` : "Stops after this many sends.";
    case "CUSTOM_DATE":
      return "Sends up to the end of that day, in clinic time.";
  }
}

type RepeatUntilProps = {
  readonly id: string;
  readonly message: DraftMessage;
  readonly errors: MessageErrors;
  readonly onChange: (patch: Partial<DraftMessage>) => void;
};

function RepeatUntilField({ id, message, errors, onChange }: RepeatUntilProps) {
  const error = errors.times?.text ?? errors.endDate?.text;
  return (
    <div className="field">
      <label htmlFor={`${id}-until`}>Repeat until</label>
      <div className="pform-until">
        <select id={`${id}-until`} className="ctl" aria-describedby={`${id}-until-msg`} value={message.repeatUntil} onChange={(event) => { const next = oneOf(repeatUntils, event.target.value); if (next !== null) onChange({ repeatUntil: next }); }}>
          {repeatUntils.map((value) => (
            <option key={value} value={value}>
              {untilLabels[value]}
            </option>
          ))}
        </select>
        {message.repeatUntil === "N_TIMES" ? (
          <div className="pform-times">
            <input className="ctl pform-num pform-times-input" inputMode="numeric" aria-label="Number of times" aria-invalid={errors.times !== null} aria-describedby={`${id}-until-msg`} value={message.times} onChange={(event) => onChange({ times: event.target.value })} />
            <span className="pform-muted">times</span>
          </div>
        ) : null}
        {message.repeatUntil === "CUSTOM_DATE" ? (
          <input type="date" className="ctl" aria-label="End date" aria-invalid={errors.endDate !== null} aria-describedby={`${id}-until-msg`} value={message.endDate} onChange={(event) => onChange({ endDate: event.target.value, endInstant: null })} />
        ) : null}
      </div>
      <div id={`${id}-until-msg`} className="pform-msg-lines">
        <p className="help">{untilHelp(message)}</p>
        {error === undefined ? null : <p className="pform-error">{error}</p>}
      </div>
    </div>
  );
}

function ScheduleFields({ id, message, errors, timezone, onChange }: RepeatUntilProps & { readonly timezone: string }) {
  const { repeatType } = message;
  return (
    <>
      <div className="pform-pair">
        <TimeField id={`${id}-time`} message={message} timezone={timezone} onChange={onChange} />
        <div className="field">
          <label htmlFor={`${id}-freq`}>Frequency</label>
          <select id={`${id}-freq`} className="ctl" aria-describedby={`${id}-freq-help`} value={repeatType} onChange={(event) => { const next = oneOf(repeatTypes, event.target.value); if (next !== null) onChange({ repeatType: next }); }}>
            {repeatTypes.map((value) => (
              <option key={value} value={value}>
                {repeatLabels[value]}
              </option>
            ))}
          </select>
          <p className="help" id={`${id}-freq-help`}>{frequencyHelp[repeatType]}</p>
        </div>
      </div>
      {repeatType === "ONCE" ? (
        <div className="field">
          <label htmlFor={`${id}-once`}>Send on (optional)</label>
          <input id={`${id}-once`} type="date" className="ctl pform-date" aria-describedby={`${id}-once-help`} value={message.onceDate} onChange={(event) => onChange({ onceDate: event.target.value })} />
          <p className="help" id={`${id}-once-help`}>Leave empty to send on the day the protocol is applied.</p>
        </div>
      ) : (
        <div className="pform-pair">
          {repeatType === "WEEKLY" ? (
            <div className="field">
              <label htmlFor={`${id}-dow`}>Day of Week</label>
              <select id={`${id}-dow`} className="ctl" value={message.dayOfWeek} onChange={(event) => onChange({ dayOfWeek: Number(event.target.value) })}>
                {weekdays.map((day) => (
                  <option key={day.value} value={day.value}>
                    {day.name}
                  </option>
                ))}
              </select>
            </div>
          ) : null}
          {repeatType === "MONTHLY" ? (
            <div className="field">
              <label htmlFor={`${id}-dom`}>Day of Month</label>
              <select id={`${id}-dom`} className="ctl" aria-describedby={`${id}-dom-help`} value={message.dayOfMonth} onChange={(event) => onChange({ dayOfMonth: Number(event.target.value) })}>
                {MONTH_DAYS.map((day) => (
                  <option key={day} value={day}>
                    {day}
                  </option>
                ))}
              </select>
              <p className="help" id={`${id}-dom-help`}>If a month has no such date, it sends on the last day.</p>
            </div>
          ) : null}
          <RepeatUntilField id={id} message={message} errors={errors} onChange={onChange} />
        </div>
      )}
    </>
  );
}

type ContentProps = {
  readonly id: string;
  readonly message: DraftMessage;
  readonly errors: MessageErrors;
  readonly submitted: boolean;
  readonly uploads: Readonly<Record<string, UploadStatus>>;
  readonly onChange: (patch: Partial<DraftMessage>) => void;
  readonly onFile: (slot: UploadSlot, file: File) => void;
};

function ContentFields({ id, message, errors, submitted, uploads, onChange, onFile }: ContentProps) {
  const contentText = shown(errors.content, submitted);
  switch (message.messageType) {
    case "TEXT":
      return (
        <FieldBlock id={`${id}-text`} label="Message text" error={contentText}>
          <textarea id={`${id}-text`} className="ctl pform-textarea" rows={4} value={message.content} aria-invalid={contentText !== undefined} aria-describedby={`${id}-text-msg`} onChange={(event) => onChange({ content: event.target.value })} />
        </FieldBlock>
      );
    case "FLEX":
      return (
        <>
          <FieldBlock id={`${id}-json`} label="Flex message JSON" error={contentText}>
            <textarea id={`${id}-json`} className="ctl pform-textarea pform-mono" rows={6} spellCheck={false} value={message.content} aria-invalid={contentText !== undefined} aria-describedby={`${id}-json-msg`} onChange={(event) => onChange({ content: event.target.value })} />
          </FieldBlock>
          <FieldBlock id={`${id}-alt`} label="Alt text" help="Shown in the chat list and notifications instead of the card. Up to 400 characters." error={shown(errors.altText, submitted)}>
            <input id={`${id}-alt`} className="ctl" value={message.altText} aria-invalid={shown(errors.altText, submitted) !== undefined} aria-describedby={`${id}-alt-msg`} onChange={(event) => onChange({ altText: event.target.value })} />
          </FieldBlock>
        </>
      );
    case "IMAGE":
      return <MediaField id={`${id}-image`} label="Image" kind="image" stored={message.content} status={uploads[`${message.uid}:content`]} error={contentText} onFile={(file) => onFile("content", file)} />;
    case "VIDEO":
      return (
        <>
          <MediaField id={`${id}-video`} label="Video" kind="video" stored={message.content} status={uploads[`${message.uid}:content`]} error={contentText} onFile={(file) => onFile("content", file)} />
          <MediaField id={`${id}-preview`} label="Preview image" kind="preview" stored={message.previewUrl} status={uploads[`${message.uid}:preview`]} error={shown(errors.preview, submitted)} onFile={(file) => onFile("preview", file)} />
        </>
      );
  }
}

type MessageCardProps = Omit<ContentProps, "id"> & {
  readonly index: number;
  readonly collapsed: boolean;
  readonly timezone: string;
  readonly sendCount: number | undefined;
  readonly onToggle: () => void;
  readonly onDelete: () => void;
};

function changedType(message: DraftMessage, next: MessageType): Partial<DraftMessage> {
  const keepsContent = (message.messageType === "TEXT" || message.messageType === "FLEX") && (next === "TEXT" || next === "FLEX");
  return { messageType: next, content: keepsContent ? message.content : "", previewUrl: "" };
}

function MessageCard(props: MessageCardProps) {
  const { message, index, collapsed, timezone, sendCount, errors, onChange, onToggle, onDelete } = props;
  const id = `pform-m${message.uid}`;
  const ToggleIcon = collapsed ? ChevronRight : ChevronDown;
  return (
    <article className="pform-msg">
      <div className="pform-msg-head">
        <span className="pform-msg-num pform-num">{index + 1}</span>
        <button type="button" className="pform-msg-toggle" aria-expanded={!collapsed} aria-controls={`${id}-body`} onClick={onToggle}>
          <ToggleIcon size={18} className="pform-muted" aria-hidden="true" />
          <span className="pform-msg-title">
            {repeatLabels[message.repeatType]} · <span className="pform-num">{message.sendTime}</span>
          </span>
          <MessageTypeIcon type={message.messageType} />
          <span className="pform-msg-summary">
            <CalendarDays size={16} aria-hidden="true" />
            {summaryText(message, sendCount)}
          </span>
        </button>
        <button type="button" className="icon-btn pform-icon-btn" aria-label={`Delete message ${index + 1}`} onClick={onDelete}>
          <Trash2 size={18} aria-hidden="true" />
        </button>
      </div>
      {collapsed && message.messageType === "TEXT" && message.content !== "" ? <p className="pform-msg-preview">{message.content}</p> : null}
      <div id={`${id}-body`} className="pform-msg-body" hidden={collapsed}>
        <ScheduleFields id={id} message={message} errors={errors} timezone={timezone} onChange={onChange} />
        <div className="field">
          <label htmlFor={`${id}-type`}>Message Type</label>
          <select id={`${id}-type`} className="ctl" value={message.messageType} onChange={(event) => { const next = oneOf(messageTypes, event.target.value); if (next !== null) onChange(changedType(message, next)); }}>
            {messageTypes.map((value) => (
              <option key={value} value={value}>
                {messageTypeLabels[value]}
              </option>
            ))}
          </select>
        </div>
        <ContentFields {...props} id={id} />
      </div>
    </article>
  );
}

// ---- undo toast ----

type Removed = { readonly message: DraftMessage; readonly index: number };

function useUndoToast() {
  const [removed, setRemoved] = useState<Removed | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);

  const stopTimer = useCallback(() => {
    if (timer.current !== null) clearTimeout(timer.current);
    timer.current = null;
  }, []);
  const dismiss = useCallback(() => {
    stopTimer();
    setRemoved(null);
  }, [stopTimer]);
  const show = useCallback(
    (next: Removed) => {
      stopTimer();
      setRemoved(next);
      timer.current = setTimeout(() => setRemoved(null), UNDO_VISIBLE_MS);
    },
    [stopTimer],
  );

  useEffect(() => stopTimer, [stopTimer]);
  return { removed, show, dismiss };
}

function UndoToast({ removed, onUndo, onDismiss }: { readonly removed: Removed | null; readonly onUndo: () => void; readonly onDismiss: () => void }) {
  return (
    <div role="status" className="pform-toast-region">
      {removed === null ? null : (
        <div className="pform-toast">
          <span className="pform-toast-text">
            <Trash2 size={16} aria-hidden="true" />
            Message {removed.index + 1} deleted
          </span>
          <button type="button" className="btn btn-sm pform-toast-undo" onClick={onUndo}>
            <Undo2 size={16} aria-hidden="true" />
            Undo
          </button>
          <button type="button" className="icon-btn pform-toast-close" aria-label="Dismiss" onClick={onDismiss}>
            <X size={18} aria-hidden="true" />
          </button>
        </div>
      )}
    </div>
  );
}

// ---- editor ----

type SaveState = { readonly kind: "idle" } | { readonly kind: "saving" } | { readonly kind: "saved" } | { readonly kind: "error"; readonly text: string };

function initialCollapsed(draft: Draft): ReadonlySet<number> {
  return draft.messages.length > 3 ? new Set(draft.messages.slice(1).map((message) => message.uid)) : new Set();
}

function insertAt<T>(items: readonly T[], index: number, item: T): T[] {
  const at = Math.min(index, items.length);
  return [...items.slice(0, at), item, ...items.slice(at)];
}

function without<T>(record: Readonly<Record<string, T>>, key: string): Record<string, T> {
  return Object.fromEntries(Object.entries(record).filter(([entry]) => entry !== key));
}

type EditorProps = { readonly id: string | undefined; readonly initial: Draft; readonly timezone: string };

function ProtocolEditor({ id, initial, timezone }: EditorProps) {
  const navigate = useNavigate();
  const { load } = useSessionControls();
  const [draft, setDraft] = useState(initial);
  const [baseline, setBaseline] = useState(() => JSON.stringify(initial));
  const [collapsed, setCollapsed] = useState(() => initialCollapsed(initial));
  const [uploads, setUploads] = useState<Readonly<Record<string, UploadStatus>>>({});
  const [save, setSave] = useState<SaveState>({ kind: "idle" });
  const [submitted, setSubmitted] = useState(false);
  const toast = useUndoToast();
  const overview = useOverview(draft, timezone);

  const errors = validateDraft(draft);
  const dirty = JSON.stringify(draft) !== baseline;
  const uploading = Object.values(uploads).some((status) => status.kind === "busy");
  const saving = save.kind === "saving";

  const patchDraft = (patch: Partial<Draft>) => setDraft((current) => ({ ...current, ...patch }));
  const patchMessage = (uid: number, patch: Partial<DraftMessage>) =>
    setDraft((current) => ({ ...current, messages: current.messages.map((message) => (message.uid === uid ? { ...message, ...patch } : message)) }));

  const addMessage = () => {
    const message = newMessage();
    setDraft((current) => ({ ...current, messages: [...current.messages, message] }));
  };

  const deleteMessage = (uid: number) => {
    const index = draft.messages.findIndex((message) => message.uid === uid);
    const message = draft.messages[index];
    if (message === undefined) return;
    setDraft((current) => ({ ...current, messages: current.messages.filter((entry) => entry.uid !== uid) }));
    toast.show({ message, index });
  };

  const undoDelete = () => {
    const { removed } = toast;
    if (removed === null) return;
    setDraft((current) => ({ ...current, messages: insertAt(current.messages, removed.index, removed.message) }));
    toast.dismiss();
  };

  const toggle = (uid: number) =>
    setCollapsed((current) => {
      const next = new Set(current);
      if (!next.delete(uid)) next.add(uid);
      return next;
    });
  const allCollapsed = draft.messages.length > 0 && draft.messages.every((message) => collapsed.has(message.uid));
  const toggleAll = () => setCollapsed(allCollapsed ? new Set() : new Set(draft.messages.map((message) => message.uid)));

  const upload = async (message: DraftMessage, slot: UploadSlot, file: File) => {
    const kind: UploadKind = slot === "preview" ? "preview" : message.messageType === "VIDEO" ? "video" : "image";
    const key = `${message.uid}:${slot}`;
    const rejection = fileRejection(kind, file);
    if (rejection !== null) return setUploads((current) => ({ ...current, [key]: { kind: "error", text: rejection } }));
    setUploads((current) => ({ ...current, [key]: { kind: "busy" } }));
    const result = await uploadFile(kind, file);
    if (result.kind === "ok") {
      setUploads((current) => without(current, key));
      // A type change during the upload makes the key meaningless for the card.
      setDraft((current) => ({
        ...current,
        messages: current.messages.map((entry) => (entry.uid === message.uid && entry.messageType === message.messageType ? { ...entry, ...(slot === "preview" ? { previewUrl: result.key } : { content: result.key }) } : entry)),
      }));
      return;
    }
    if (result.kind === "unauthorized") {
      setUploads((current) => without(current, key));
      return void load();
    }
    setUploads((current) => ({ ...current, [key]: { kind: "error", text: result.reason } }));
  };

  const applySaved = (saved: Draft) => {
    const wasCollapsed = draft.messages.map((message) => collapsed.has(message.uid));
    setDraft(saved);
    setBaseline(JSON.stringify(saved));
    setCollapsed(new Set(saved.messages.filter((_, index) => wasCollapsed[index] === true).map((message) => message.uid)));
    setSave({ kind: "saved" });
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (saving || uploading) return;
    if (!isClean(errors)) {
      setSubmitted(true);
      return setSave({ kind: "error", text: SAVE_MESSAGES.invalid });
    }
    // Removal becomes final here, so the undo toast goes away before the request.
    toast.dismiss();
    setSave({ kind: "saving" });
    const outcome = await saveProtocol(id, payloadFromDraft(draft, timezone), timezone);
    switch (outcome.kind) {
      case "created":
        return void navigate(`/protocols/${outcome.id}`, { replace: true });
      case "updated":
        return applySaved(outcome.draft);
      case "unauthorized":
        setSave({ kind: "idle" });
        return void load();
      case "rejected":
        return setSave({ kind: "error", text: SAVE_MESSAGES.rejected });
      case "reload-failed":
        return setSave({ kind: "error", text: SAVE_MESSAGES.reloadFailed });
      case "failed":
        return setSave({ kind: "error", text: SAVE_MESSAGES.failed });
    }
  };

  const grid = overview.data === null ? null : dayGrid(overview.data, draft.messages.length, timezone);
  const statusText = save.kind === "saved" && !dirty ? "Saved" : dirty && save.kind !== "saving" ? "Unsaved changes" : "";
  const isEdit = id !== undefined;
  const messageCount = draft.messages.length;

  return (
    <form className="pform" noValidate onSubmit={(event) => void submit(event)}>
      <div className="pform-head">
        <Link to="/protocols" className="pform-back">
          <ChevronLeft size={18} aria-hidden="true" />
          Protocols
        </Link>
        <h1 className="pform-title">{isEdit ? "Edit Protocol" : "Create Protocol"}</h1>
        <p className="pform-subtitle">Set up the messages a patient receives after this protocol is applied.</p>
      </div>
      <div className="pform-cols">
        <div className="pform-left">
          <BasicInfo draft={draft} errors={errors} submitted={submitted} onChange={patchDraft} />
          <OverviewCard view={overview} grid={grid} draft={draft} timezone={timezone} />
        </div>
        <section className="pform-right" aria-labelledby="pform-messages">
          <div className="pform-card-head">
            <div className="pform-title-row">
              <h2 id="pform-messages" className="pform-h2">
                Messages
              </h2>
              <span className="pform-muted">{plural(messageCount, "message", "messages")}</span>
            </div>
            <div className="pform-actions">
              <button type="button" className="btn pform-btn-ghost btn-sm" onClick={toggleAll}>
                {allCollapsed ? "Expand all" : "Collapse all"}
              </button>
              <button type="button" className="btn btn-outline" disabled={messageCount >= MESSAGES_MAX} onClick={addMessage}>
                <Plus size={18} aria-hidden="true" />
                Add Message
              </button>
            </div>
          </div>
          {shown(errors.count, submitted) === undefined ? null : <p className="pform-error">{shown(errors.count, submitted)}</p>}
          {draft.messages.map((message, index) => (
            <MessageCard
              key={message.uid}
              message={message}
              index={index}
              collapsed={collapsed.has(message.uid)}
              timezone={timezone}
              sendCount={overview.blocked ? undefined : grid?.counts[index]}
              errors={errors.messages[index] ?? messageErrors(message)}
              submitted={submitted}
              uploads={uploads}
              onChange={(patch) => patchMessage(message.uid, patch)}
              onFile={(slot, file) => void upload(message, slot, file)}
              onToggle={() => toggle(message.uid)}
              onDelete={() => deleteMessage(message.uid)}
            />
          ))}
        </section>
      </div>
      <div className="pform-footer">
        <p className="pform-save-status" role="status">
          {statusText}
        </p>
        {save.kind === "error" ? (
          <p className="pform-save-error" role="alert">
            {save.text}
          </p>
        ) : null}
        <Link to="/protocols" className="btn pform-btn-ghost">
          Cancel
        </Link>
        <button type="submit" className="btn btn-primary" disabled={saving || uploading || (isEdit && !dirty)}>
          {saving ? "Saving…" : isEdit ? "Save changes" : "Create Protocol"}
        </button>
      </div>
      <UndoToast removed={toast.removed} onUndo={undoDelete} onDismiss={toast.dismiss} />
    </form>
  );
}

// ---- page ----

type PageState =
  | { readonly kind: "loading" }
  | { readonly kind: "failed" }
  | { readonly kind: "missing" }
  | { readonly kind: "ready"; readonly draft: Draft };

function ProtocolLoader({ id, timezone }: { readonly id: string; readonly timezone: string }) {
  const { load } = useSessionControls();
  const [state, setState] = useState<PageState>({ kind: "loading" });
  const latest = useRef(0);

  const fetchDraft = useCallback(async () => {
    const attempt = ++latest.current;
    setState({ kind: "loading" });
    const outcome = await loadDraft(id, timezone);
    if (attempt !== latest.current) return;
    if (outcome.kind === "unauthorized") return void load();
    setState(outcome.kind === "ok" ? { kind: "ready", draft: outcome.draft } : { kind: outcome.kind });
  }, [id, timezone, load]);

  useEffect(() => {
    void fetchDraft();
  }, [fetchDraft]);

  switch (state.kind) {
    case "loading":
      return <p role="status" className="page-status">Loading protocol…</p>;
    case "failed":
      return <LoadError thing="the protocol" onRetry={() => void fetchDraft()} />;
    case "missing":
      return (
        <div className="state-panel">
          <span className="state-icon pform-state-icon-info" aria-hidden="true">
            <FileText size={26} />
          </span>
          <h2>Protocol not found</h2>
          <p>It may have been removed. Nothing was changed.</p>
          <Link to="/protocols" className="btn btn-outline">
            Back to Protocols
          </Link>
        </div>
      );
    case "ready":
      return <ProtocolEditor id={id} initial={state.draft} timezone={timezone} />;
  }
}

export function ProtocolForm() {
  const session = useOutletContext<Session>();
  const { id } = useParams();
  const { load } = useSessionControls();
  if (session.timezone === undefined) return <LoadError thing="the protocol builder" onRetry={() => void load()} />;
  // The key remounts the page when the route moves from a new protocol to the saved one.
  return id === undefined ? <ProtocolEditor key="new" id={undefined} initial={emptyDraft()} timezone={session.timezone} /> : <ProtocolLoader key={id} id={id} timezone={session.timezone} />;
}
