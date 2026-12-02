import { Check, CalendarSearch, ChevronLeft, Image, LayoutTemplate, MessageCircle, Search, Video, type LucideIcon } from "lucide-react";
import { useCallback, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { Link, useOutletContext } from "react-router";
import { request } from "../api.ts";
import { LoadError } from "../components/load-error.tsx";
import { MessageTypeIcon, type MessageType } from "../components/message-type-icon.tsx";
import { useSessionControls } from "../session-provider.tsx";
import { initialsOf, type Session } from "../session.ts";
import "./apply.css";

// ---- Types and boundary parsers ----

type PatientOption = { readonly id: string; readonly displayName: string; readonly customName: string | null };
type PatientPage = { readonly patients: readonly PatientOption[]; readonly total: number };
type ProtocolOption = { readonly id: string; readonly name: string; readonly expiryDays: number; readonly messageCount: number };
type ScheduleFields = {
  readonly repeatType: string;
  readonly sendTime: string;
  readonly dayOfWeek: number | null;
  readonly dayOfMonth: number | null;
  readonly repeatUntil: string;
  readonly repeatValue: string | null;
};
type DetailMessage = {
  readonly id: string;
  readonly messageType: MessageType;
  readonly content: string;
  readonly altText: string | null;
  readonly schedule: ScheduleFields;
};
type ProtocolDetail = { readonly expiryDays: number; readonly messages: readonly DetailMessage[] };
type Send = { readonly scheduledAt: number; readonly messageId: string };
type Preview = { readonly key: string; readonly appliedAt: number; readonly expiresAt: number; readonly sends: readonly Send[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isMessageType(value: unknown): value is MessageType {
  return value === "TEXT" || value === "IMAGE" || value === "VIDEO" || value === "FLEX";
}

function stringOrNull(value: unknown): string | null | undefined {
  if (value === null || value === undefined) return null;
  return typeof value === "string" ? value : undefined;
}

function numberOrNull(value: unknown): number | null | undefined {
  if (value === null || value === undefined) return null;
  return typeof value === "number" ? value : undefined;
}

function parseList<T>(value: unknown, parseItem: (item: unknown) => T | null): readonly T[] | null {
  if (!Array.isArray(value)) return null;
  const items: T[] = [];
  for (const raw of value) {
    const item = parseItem(raw);
    if (item === null) return null;
    items.push(item);
  }
  return items;
}

function parsePatient(raw: unknown): PatientOption | null {
  if (!isRecord(raw)) return null;
  const { id, displayName, customName } = raw;
  const custom = stringOrNull(customName);
  if (typeof id !== "string" || typeof displayName !== "string" || custom === undefined) return null;
  return { id, displayName, customName: custom };
}

function parsePatientPage(body: unknown): PatientPage | null {
  if (!isRecord(body) || typeof body["total"] !== "number") return null;
  const patients = parseList(body["patients"], parsePatient);
  return patients === null ? null : { patients, total: body["total"] };
}

function parseProtocolOption(raw: unknown): ProtocolOption | null {
  if (!isRecord(raw)) return null;
  const { id, name, expiryDays, messageCount } = raw;
  if (typeof id !== "string" || typeof name !== "string" || typeof expiryDays !== "number" || typeof messageCount !== "number") return null;
  return { id, name, expiryDays, messageCount };
}

function parseScheduleFields(raw: Record<string, unknown>): ScheduleFields | null {
  const { repeatType, sendTime, repeatUntil } = raw;
  const dayOfWeek = numberOrNull(raw["dayOfWeek"]);
  const dayOfMonth = numberOrNull(raw["dayOfMonth"]);
  const repeatValue = stringOrNull(raw["repeatValue"]);
  if (typeof repeatType !== "string" || typeof sendTime !== "string" || typeof repeatUntil !== "string") return null;
  if (dayOfWeek === undefined || dayOfMonth === undefined || repeatValue === undefined) return null;
  return { repeatType, sendTime, dayOfWeek, dayOfMonth, repeatUntil, repeatValue };
}

function parseDetailMessage(raw: unknown): DetailMessage | null {
  if (!isRecord(raw)) return null;
  const { id, messageType, content } = raw;
  const altText = stringOrNull(raw["altText"]);
  const schedule = parseScheduleFields(raw);
  if (typeof id !== "string" || !isMessageType(messageType) || typeof content !== "string") return null;
  if (altText === undefined || schedule === null) return null;
  return { id, messageType, content, altText, schedule };
}

function parseProtocolDetail(body: unknown): ProtocolDetail | null {
  if (!isRecord(body)) return null;
  const messages = parseList(body["messages"], parseDetailMessage);
  return messages === null || typeof body["expiryDays"] !== "number" ? null : { expiryDays: body["expiryDays"], messages };
}

function parseSendCount(body: unknown): number | null {
  if (!isRecord(body)) return null;
  const sends = parseList(body["sends"], (item) => (isRecord(item) ? item : null));
  return sends === null ? null : sends.length;
}

function parseSend(raw: unknown): Send | null {
  if (!isRecord(raw)) return null;
  const { scheduledAt, messageId } = raw;
  return typeof scheduledAt === "number" && typeof messageId === "string" ? { scheduledAt, messageId } : null;
}

function parsePreview(body: unknown, key: string): Preview | null {
  if (!isRecord(body)) return null;
  const { appliedAt, expiresAt } = body;
  const sends = parseList(body["sends"], parseSend);
  if (typeof appliedAt !== "number" || typeof expiresAt !== "number" || sends === null) return null;
  return { key, appliedAt, expiresAt, sends };
}

function parseJobCount(body: unknown): number | null {
  return isRecord(body) && typeof body["jobCount"] === "number" ? body["jobCount"] : null;
}

// ---- Request streams ----

// A late response from an older request, or one that arrives after unmount, is never current.
type RequestStream = { readonly begin: () => number; readonly isCurrent: (id: number) => boolean };

function useRequestStream(): RequestStream {
  const counter = useRef(0);
  const stream = useRef<RequestStream>({
    begin: () => ++counter.current,
    isCurrent: (id) => counter.current === id,
  });
  useEffect(() => {
    const current = counter;
    return () => {
      current.current += 1;
    };
  }, []);
  return stream.current;
}

// ---- Patient search ----

type SearchState = { readonly phase: "loading" | "error" | "ready"; readonly patients: readonly PatientOption[]; readonly total: number };

const SEARCH_PAGE_SIZE = 8;
const SEARCH_DEBOUNCE_MS = 250;

function searchPath(query: string): string {
  const term = query.trim();
  const search = term === "" ? "" : `search=${encodeURIComponent(term)}&`;
  return `/patients?${search}filter=active&page=1&pageSize=${SEARCH_PAGE_SIZE}`;
}

// A null query means the list is closed, so nothing is requested.
function usePatientSearch(query: string | null, retryTick: number): SearchState {
  const { load } = useSessionControls();
  const stream = useRequestStream();
  const [state, setState] = useState<SearchState>({ phase: "loading", patients: [], total: 0 });

  useEffect(() => {
    if (query === null) return;
    setState((previous) => ({ ...previous, phase: "loading" }));
    const timer = setTimeout(async () => {
      const id = stream.begin();
      const result = await request(searchPath(query));
      if (!stream.isCurrent(id)) return;
      if (result.kind === "unauthorized") return void load();
      const page = result.kind === "ok" ? parsePatientPage(result.body) : null;
      setState((previous) => (page === null ? { ...previous, phase: "error" } : { phase: "ready", ...page }));
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [query, retryTick, stream, load]);

  return state;
}

function patientName({ displayName, customName }: PatientOption): string {
  return customName ?? displayName;
}

function Highlighted({ text, query }: { readonly text: string; readonly query: string }) {
  const term = query.trim();
  const at = term === "" ? -1 : text.toLowerCase().indexOf(term.toLowerCase());
  if (at < 0) return <>{text}</>;
  return (
    <>
      {text.slice(0, at)}
      <strong className="apply-hit">{text.slice(at, at + term.length)}</strong>
      {text.slice(at + term.length)}
    </>
  );
}

const avatarTints = ["apply-tint-0", "apply-tint-1", "apply-tint-2"] as const;

function PatientRow(props: {
  readonly id: string;
  readonly patient: PatientOption;
  readonly tint: number;
  readonly query: string;
  readonly active: boolean;
  readonly onHover: () => void;
  readonly onPick: () => void;
}) {
  const { id, patient, tint, query, active, onHover, onPick } = props;
  const name = patientName(patient);
  return (
    <li
      id={id}
      role="option"
      aria-selected={active}
      className={active ? "apply-option apply-option-active" : "apply-option"}
      onMouseDown={(event) => event.preventDefault()}
      onMouseEnter={onHover}
      onClick={onPick}
    >
      <span className={`apply-option-avatar ${avatarTints[tint % avatarTints.length] ?? ""}`} aria-hidden="true">
        {initialsOf(name)}
      </span>
      <span className="apply-option-text">
        <span className="apply-option-name">
          <Highlighted text={name} query={query} />
        </span>
        <span className="apply-option-sub">{patient.customName === null ? "No real name yet" : patient.displayName}</span>
      </span>
      {active ? <Check size={18} aria-hidden="true" className="apply-option-check" /> : null}
    </li>
  );
}

function SearchFooter({ state, onRetry }: { readonly state: SearchState; readonly onRetry: () => void }) {
  if (state.phase === "error") {
    return (
      <div className="apply-list-foot apply-list-error" role="alert">
        <span>Couldn't search patients. Nothing was changed.</span>
        <button type="button" className="btn btn-outline btn-sm" onClick={onRetry}>
          Try again
        </button>
      </div>
    );
  }
  if (state.phase === "loading") return <div className="apply-list-foot">Searching…</div>;
  if (state.total === 0) return <div className="apply-list-foot">No patient matches. Try the real name or the LINE name.</div>;
  const count = state.total === 1 ? "1 match" : `${state.total} matches`;
  return <div className="apply-list-foot">{count} · search by real name or LINE name</div>;
}

function PatientPicker({ onSelect, onClear }: { readonly onSelect: (patient: PatientOption) => void; readonly onClear: () => void }) {
  const listId = useId();
  const [text, setText] = useState("");
  const [chosen, setChosen] = useState(false);
  const [open, setOpen] = useState(false);
  const [highlight, setHighlight] = useState(0);
  const [retryTick, setRetryTick] = useState(0);
  const state = usePatientSearch(open ? text : null, retryTick);

  const active = Math.min(highlight, state.patients.length - 1);
  const optionId = (index: number) => `${listId}-option-${index}`;

  function pick(patient: PatientOption) {
    setText(patientName(patient));
    setChosen(true);
    setOpen(false);
    onSelect(patient);
  }

  function onChange(value: string) {
    setText(value);
    setHighlight(0);
    setOpen(true);
    if (chosen) {
      setChosen(false);
      onClear();
    }
  }

  function onKeyDown(event: KeyboardEvent<HTMLInputElement>) {
    const last = state.patients.length - 1;
    if (event.key === "ArrowDown") {
      event.preventDefault();
      setOpen(true);
      setHighlight(Math.min(active + 1, last));
    } else if (event.key === "ArrowUp") {
      event.preventDefault();
      setHighlight(Math.max(active - 1, 0));
    } else if (event.key === "Escape") {
      setOpen(false);
    } else if (event.key === "Enter" && !event.nativeEvent.isComposing) {
      const patient = open ? state.patients[active] : undefined;
      if (patient === undefined) return;
      event.preventDefault();
      pick(patient);
    }
  }

  const hasActive = open && active >= 0;
  return (
    <div className="field apply-picker">
      <label htmlFor={`${listId}-input`}>Patient</label>
      <div className="apply-search">
        <Search size={18} className="apply-search-icon" aria-hidden="true" />
        <input
          id={`${listId}-input`}
          className="ctl apply-search-input"
          role="combobox"
          aria-expanded={open}
          aria-controls={listId}
          aria-autocomplete="list"
          {...(hasActive ? { "aria-activedescendant": optionId(active) } : {})}
          autoComplete="off"
          placeholder="Search by real name or LINE name"
          value={text}
          onChange={(event) => onChange(event.target.value)}
          onFocus={() => setOpen(true)}
          onClick={() => setOpen(true)}
          onBlur={() => setOpen(false)}
          onKeyDown={onKeyDown}
        />
        <div className="apply-listbox" hidden={!open}>
          <ul id={listId} role="listbox" aria-label="Matching patients" className="apply-options">
            {state.patients.map((patient, index) => (
              <PatientRow
                key={patient.id}
                id={optionId(index)}
                patient={patient}
                tint={index}
                query={text}
                active={index === active}
                onHover={() => setHighlight(index)}
                onPick={() => pick(patient)}
              />
            ))}
          </ul>
          <SearchFooter state={state} onRetry={() => setRetryTick((tick) => tick + 1)} />
        </div>
      </div>
    </div>
  );
}

// ---- Protocols and schedule ----

type ListLoad = { readonly phase: "loading" | "error" | "ready"; readonly protocols: readonly ProtocolOption[] };

function useProtocolList(): { readonly state: ListLoad; readonly reload: () => void } {
  const { load } = useSessionControls();
  const stream = useRequestStream();
  const [state, setState] = useState<ListLoad>({ phase: "loading", protocols: [] });

  const reload = useCallback(async () => {
    const id = stream.begin();
    setState((previous) => ({ ...previous, phase: "loading" }));
    const result = await request("/protocols");
    if (!stream.isCurrent(id)) return;
    if (result.kind === "unauthorized") return void load();
    const protocols = result.kind === "ok" ? parseList(result.body, parseProtocolOption) : null;
    setState((previous) => (protocols === null ? { ...previous, phase: "error" } : { phase: "ready", protocols }));
  }, [stream, load]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return { state, reload: () => void reload() };
}

type ScheduleState =
  | { readonly phase: "idle" | "loading" | "error" }
  | { readonly phase: "ready"; readonly detail: ProtocolDetail; readonly sendCount: number };

type ScheduleFetch =
  | { readonly kind: "ok"; readonly detail: ProtocolDetail; readonly sendCount: number }
  | { readonly kind: "unauthorized" }
  | { readonly kind: "failed" };

async function fetchSchedule(protocolId: string): Promise<ScheduleFetch> {
  const found = await request(`/protocols/${encodeURIComponent(protocolId)}`);
  if (found.kind === "unauthorized") return found;
  const detail = found.kind === "ok" ? parseProtocolDetail(found.body) : null;
  if (detail === null) return { kind: "failed" };
  const overview = await request("/protocols/overview", {
    method: "POST",
    body: { expiryDays: detail.expiryDays, messages: detail.messages.map((message) => message.schedule) },
  });
  if (overview.kind === "unauthorized") return overview;
  const sendCount = overview.kind === "ok" ? parseSendCount(overview.body) : null;
  return sendCount === null ? { kind: "failed" } : { kind: "ok", detail, sendCount };
}

function useProtocolSchedule(protocolId: string, timezone: string | undefined): { readonly state: ScheduleState; readonly reload: () => void } {
  const { load } = useSessionControls();
  const stream = useRequestStream();
  const [state, setState] = useState<ScheduleState>({ phase: "idle" });

  const reload = useCallback(async () => {
    const id = stream.begin();
    if (protocolId === "") return setState({ phase: "idle" });
    // Without the clinic zone no date can be shown correctly, and the browser zone would be wrong.
    if (timezone === undefined) return setState({ phase: "error" });
    setState({ phase: "loading" });
    const result = await fetchSchedule(protocolId);
    if (!stream.isCurrent(id)) return;
    if (result.kind === "unauthorized") return void load();
    setState(result.kind === "ok" ? { phase: "ready", detail: result.detail, sendCount: result.sendCount } : { phase: "error" });
  }, [protocolId, timezone, stream, load]);

  useEffect(() => {
    void reload();
  }, [reload]);

  return { state, reload: () => void reload() };
}

function ProtocolField(props: {
  readonly list: ListLoad;
  readonly onReload: () => void;
  readonly value: string;
  readonly onChange: (id: string) => void;
  readonly schedule: ScheduleState;
  readonly onRetrySchedule: () => void;
}) {
  const { list, onReload, value, onChange, schedule, onRetrySchedule } = props;
  const selectId = useId();
  if (list.phase === "error" && list.protocols.length === 0) return <LoadError thing="protocols" onRetry={onReload} />;
  if (list.phase === "ready" && list.protocols.length === 0) {
    return (
      <p className="muted">
        No protocols yet. <Link to="/protocols/new">Create one in Protocols.</Link>
      </p>
    );
  }
  const chosen = list.protocols.find((protocol) => protocol.id === value);
  return (
    <div className="field">
      <label htmlFor={selectId}>Protocol</label>
      <select id={selectId} className="ctl" value={value} onChange={(event) => onChange(event.target.value)} disabled={list.protocols.length === 0}>
        <option value="" disabled>
          Choose a protocol
        </option>
        {list.protocols.map((protocol) => (
          <option key={protocol.id} value={protocol.id}>
            {protocol.name} ({protocol.expiryDays} days)
          </option>
        ))}
      </select>
      {chosen === undefined ? null : <ScheduleHelp messageCount={chosen.messageCount} schedule={schedule} onRetry={onRetrySchedule} />}
    </div>
  );
}

function ScheduleHelp({ messageCount, schedule, onRetry }: { readonly messageCount: number; readonly schedule: ScheduleState; readonly onRetry: () => void }) {
  if (schedule.phase === "error") return <LoadError thing="the schedule" onRetry={onRetry} />;
  if (schedule.phase !== "ready") {
    return (
      <p className="help" role="status">
        Counting sends…
      </p>
    );
  }
  return (
    <p className="help">
      {messageCount} messages · {schedule.sendCount} sends in total
    </p>
  );
}

// ---- Dates in the clinic zone ----

type Clock = { readonly dayKey: (ms: number) => string; readonly time: (ms: number) => string };

function partsOf(formatter: Intl.DateTimeFormat, ms: number): Readonly<Record<string, string>> {
  const found: Record<string, string> = {};
  for (const part of formatter.formatToParts(ms)) found[part.type] = part.value;
  return found;
}

function makeClock(timeZone: string): Clock {
  const date = new Intl.DateTimeFormat("en-GB", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
  const clock = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
  return {
    dayKey: (ms) => {
      const { year = "", month = "", day = "" } = partsOf(date, ms);
      return `${year}-${month}-${day}`;
    },
    time: (ms) => {
      const { hour = "", minute = "" } = partsOf(clock, ms);
      return `${hour}:${minute}`;
    },
  };
}

const DAY_MS = 86_400_000;
const keyLabelFormat = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", weekday: "short", day: "numeric", month: "short", year: "numeric" });
const monthFormat = new Intl.DateTimeFormat("en-GB", { timeZone: "UTC", month: "short", year: "numeric" });
const zoneNameFormat = (timeZone: string) => new Intl.DateTimeFormat("en-GB", { timeZone, timeZoneName: "short" });

function utcOfKey(key: string): number {
  const [year = "0", month = "1", day = "1"] = key.split("-");
  return Date.UTC(Number(year), Number(month) - 1, Number(day));
}

function keyOfUtc(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

function dayLabel(key: string, withYear: boolean): string {
  const { weekday = "", day = "", month = "", year = "" } = partsOf(keyLabelFormat, utcOfKey(key));
  return `${weekday} ${day} ${month}${withYear ? ` ${year}` : ""}`;
}

function shortDayLabel(key: string): string {
  return dayLabel(key, false);
}

function dayNumber(key: string, startKey: string): number {
  return Math.round((utcOfKey(key) - utcOfKey(startKey)) / DAY_MS) + 1;
}

function dayOfMonthOf(key: string): number {
  return new Date(utcOfKey(key)).getUTCDate();
}

function monthLabelOf(key: string): { readonly month: string; readonly year: string } {
  const { month = "", year = "" } = partsOf(monthFormat, utcOfKey(key));
  return { month, year };
}

function calendarTitle(startKey: string, endKey: string): string {
  const start = monthLabelOf(startKey);
  const end = monthLabelOf(endKey);
  if (start.year !== end.year) return `${start.month} ${start.year} – ${end.month} ${end.year}`;
  if (start.month === end.month) return `${start.month} ${start.year}`;
  return `${start.month} – ${end.month} ${start.year}`;
}

// Monday-first grid from the Monday on or before the start to the Sunday on or after the end.
function calendarKeys(startKey: string, endKey: string): readonly string[] {
  const startMs = utcOfKey(startKey);
  const endMs = utcOfKey(endKey);
  const from = startMs - ((new Date(startMs).getUTCDay() + 6) % 7) * DAY_MS;
  const to = endMs + (6 - ((new Date(endMs).getUTCDay() + 6) % 7)) * DAY_MS;
  const keys: string[] = [];
  for (let ms = from; ms <= to; ms += DAY_MS) keys.push(keyOfUtc(ms));
  return keys;
}

function zoneLabel(timeZone: string): string {
  const name = partsOf(zoneNameFormat(timeZone), Date.now())["timeZoneName"];
  return name === undefined ? timeZone : `${timeZone} (${name})`;
}

// ---- Preview view model ----

type Row = { readonly time: string; readonly messageType: MessageType; readonly text: string };
type Day = { readonly key: string; readonly number: number; readonly rows: readonly Row[] };
type PreviewView = {
  readonly startKey: string;
  readonly endKey: string;
  readonly days: readonly Day[];
  readonly counts: Readonly<Record<MessageType, number>>;
};

const messageTypes: readonly MessageType[] = ["TEXT", "IMAGE", "VIDEO", "FLEX"];

function fileNameOf(content: string): string {
  return content.slice(content.lastIndexOf("/") + 1);
}

function contentLabel({ messageType, content, altText }: DetailMessage): string {
  if (messageType === "TEXT") return content;
  if (messageType === "FLEX") return altText ?? "Flex message";
  return fileNameOf(content);
}

// Returns null when a send points at a message the loaded protocol does not have.
function buildView(preview: Preview, detail: ProtocolDetail, clock: Clock): PreviewView | null {
  const byId = new Map(detail.messages.map((message) => [message.id, message]));
  const startKey = clock.dayKey(preview.appliedAt);
  const entries: { readonly key: string; readonly row: Row }[] = [];
  const counts: Record<MessageType, number> = { TEXT: 0, IMAGE: 0, VIDEO: 0, FLEX: 0 };
  for (const send of [...preview.sends].sort((a, b) => a.scheduledAt - b.scheduledAt)) {
    const message = byId.get(send.messageId);
    if (message === undefined) return null;
    counts[message.messageType] += 1;
    entries.push({ key: clock.dayKey(send.scheduledAt), row: { time: clock.time(send.scheduledAt), messageType: message.messageType, text: contentLabel(message) } });
  }
  const grouped = new Map<string, Row[]>();
  for (const { key, row } of entries) grouped.set(key, [...(grouped.get(key) ?? []), row]);
  const days = [...grouped].map(([key, rows]) => ({ key, number: dayNumber(key, startKey), rows }));
  return { startKey, endKey: clock.dayKey(preview.expiresAt), days, counts };
}

// ---- Step 2 pieces ----

const typeIcons: Readonly<Record<MessageType, { readonly label: string; readonly Icon: LucideIcon }>> = {
  TEXT: { label: "Text", Icon: MessageCircle },
  IMAGE: { label: "Image", Icon: Image },
  VIDEO: { label: "Video", Icon: Video },
  FLEX: { label: "Flex", Icon: LayoutTemplate },
};

const MAX_CELL_ICONS = 4;

function Legend({ counts }: { readonly counts: Readonly<Record<MessageType, number>> }) {
  return (
    <ul className="apply-legend" aria-label="Message types">
      {messageTypes
        .filter((type) => counts[type] > 0)
        .map((type) => {
          const { label, Icon } = typeIcons[type];
          return (
            <li key={type}>
              <Icon size={14} aria-hidden="true" />
              {label} <strong>{counts[type]}</strong>
            </li>
          );
        })}
    </ul>
  );
}

function cellLabel(key: string, number: number, count: number): string {
  const noun = count === 1 ? "message" : "messages";
  const { month = "" } = partsOf(keyLabelFormat, utcOfKey(key));
  return `${dayOfMonthOf(key)} ${month}, day ${number}, ${count} ${noun}`;
}

function CalendarCell({ dayKey, startKey, day }: { readonly dayKey: string; readonly startKey: string; readonly day: Day | undefined }) {
  const number = dayNumber(dayKey, startKey);
  const count = day?.rows.length ?? 0;
  const shown = day?.rows.slice(0, MAX_CELL_ICONS) ?? [];
  const className = count > 1 ? "apply-cell apply-cell-busy" : "apply-cell";
  return (
    <div role="listitem" className={className} aria-label={cellLabel(dayKey, number, count)}>
      <span className="apply-cell-top">
        <strong>{dayOfMonthOf(dayKey)}</strong>
        <span className="apply-cell-d">D{number}</span>
      </span>
      <span className="apply-cell-icons">
        {shown.map((row, index) => {
          const { label, Icon } = typeIcons[row.messageType];
          return <Icon key={index} size={14} aria-label={label} role="img" />;
        })}
        {count > MAX_CELL_ICONS ? <span className="apply-cell-more">+{count - MAX_CELL_ICONS}</span> : null}
      </span>
    </div>
  );
}

const weekdays = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"] as const;

function Calendar({ view }: { readonly view: PreviewView }) {
  const byKey = new Map(view.days.map((day) => [day.key, day]));
  return (
    <div className="apply-calendar">
      <h3>Calendar · {calendarTitle(view.startKey, view.endKey)}</h3>
      <Legend counts={view.counts} />
      <div className="apply-weekdays" aria-hidden="true">
        {weekdays.map((name) => (
          <span key={name}>{name}</span>
        ))}
      </div>
      <div className="apply-grid" role="list" aria-label="Protocol calendar">
        {calendarKeys(view.startKey, view.endKey).map((key) =>
          key < view.startKey || key > view.endKey ? (
            <div key={key} role="listitem" className="apply-cell apply-cell-out" aria-label={`${dayOfMonthOf(key)}, outside the protocol`}>
              {dayOfMonthOf(key)}
            </div>
          ) : (
            <CalendarCell key={key} dayKey={key} startKey={view.startKey} day={byKey.get(key)} />
          ),
        )}
      </div>
      <p className="help">Darker days send more than one message. D1 = first day of the protocol.</p>
    </div>
  );
}

function DayList({ days }: { readonly days: readonly Day[] }) {
  return (
    <div className="apply-days">
      <h3>All messages, by day</h3>
      <div className="apply-day-scroll" tabIndex={0} role="region" aria-label="Messages by day">
        {days.map((day) => (
          <section key={day.key} className="apply-day">
            <header>
              <h4>
                Day {day.number} · {shortDayLabel(day.key)}
              </h4>
              <span className="muted">{day.rows.length === 1 ? "1 message" : `${day.rows.length} messages`}</span>
            </header>
            {day.rows.map((row, index) => (
              <div key={index} className="apply-row">
                <span className="apply-time">{row.time}</span>
                <MessageTypeIcon type={row.messageType} />
                <span className="apply-row-text">{row.text}</span>
              </div>
            ))}
          </section>
        ))}
      </div>
    </div>
  );
}

function Summary(props: { readonly protocol: string; readonly patient: string; readonly total: number; readonly startKey: string; readonly endKey: string; readonly timezone: string }) {
  const { protocol, patient, total, startKey, endKey, timezone } = props;
  return (
    <div className="apply-summary">
      <p className="apply-summary-main">
        Applying <strong>{protocol}</strong> to <strong>{patient}</strong>, total <strong>{total}</strong> {total === 1 ? "message" : "messages"}
      </p>
      <p className="apply-summary-sub">
        Starts {dayLabel(startKey, true)} · Ends {dayLabel(endKey, true)} · Times in {zoneLabel(timezone)}
      </p>
    </div>
  );
}

function PreviewSkeleton() {
  return (
    <div aria-hidden="true">
      <div className="apply-skeleton apply-skeleton-summary" />
    </div>
  );
}

type PreviewProblem = "reload" | "empty" | "missing";

function messageForProblem(problem: PreviewProblem): string {
  if (problem === "empty") return "This protocol has no sends to apply.";
  if (problem === "missing") return "That patient or protocol no longer exists.";
  return "Couldn't refresh the preview. Showing what was loaded before. Nothing was changed.";
}

function confirmMessage(status: number | null): string {
  if (status === 422) return "This protocol has no sends to apply.";
  if (status === 404) return "That patient or protocol no longer exists.";
  return "Couldn't apply the protocol. Nothing was changed. Try again.";
}

function Stepper({ step }: { readonly step: 1 | 2 }) {
  const items = [
    { number: 1, label: "Choose patient and protocol" },
    { number: 2, label: "Preview and confirm" },
  ] as const;
  return (
    <ol className="apply-steps" aria-label="Steps">
      {items.map(({ number, label }) => {
        const state = number === step ? "active" : number < step ? "done" : "todo";
        return (
          <li key={number} className={`apply-step apply-step-${state}`} {...(state === "active" ? { "aria-current": "step" as const } : {})}>
            <span className="apply-step-circle">{state === "done" ? <Check size={18} aria-hidden="true" /> : number}</span>
            <span className="apply-step-label">{label}</span>
            {number === 1 ? <span className={state === "done" ? "apply-connector apply-connector-done" : "apply-connector"} aria-hidden="true" /> : null}
          </li>
        );
      })}
    </ol>
  );
}

// ---- Page ----

type Applied = { readonly jobCount: number; readonly patientId: string; readonly patientName: string };
type Confirm = { readonly phase: "idle" | "busy" } | { readonly phase: "error"; readonly message: string };

export function Apply() {
  const session = useOutletContext<Session>();
  const { load } = useSessionControls();
  const { timezone } = session;
  const previewStream = useRequestStream();
  const confirmStream = useRequestStream();
  const confirmLock = useRef(false);

  const [round, setRound] = useState(0);
  const [step, setStep] = useState<1 | 2>(1);
  const [patient, setPatient] = useState<PatientOption | null>(null);
  const [protocolId, setProtocolId] = useState("");
  const [preview, setPreview] = useState<Preview | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [problem, setProblem] = useState<PreviewProblem | null>(null);
  const [conflict, setConflict] = useState(false);
  const [confirm, setConfirm] = useState<Confirm>({ phase: "idle" });
  const [applied, setApplied] = useState<Applied | null>(null);

  const list = useProtocolList();
  const schedule = useProtocolSchedule(protocolId, timezone);
  const clock = useMemo(() => (timezone === undefined ? null : makeClock(timezone)), [timezone]);

  const protocol = list.state.protocols.find((option) => option.id === protocolId);
  const readySchedule = schedule.state.phase === "ready" ? schedule.state : null;
  const view = preview !== null && readySchedule !== null && clock !== null ? buildView(preview, readySchedule.detail, clock) : null;
  const stale = preview !== null && readySchedule !== null && view === null;
  const key = patient === null ? "" : `${patient.id}|${protocolId}`;

  function invalidatePreview() {
    previewStream.begin();
    setPreview(null);
    setPreviewLoading(false);
    setProblem(null);
    setConflict(false);
    setConfirm({ phase: "idle" });
  }

  function choosePatient(next: PatientOption | null) {
    setPatient(next);
    invalidatePreview();
  }

  function chooseProtocol(id: string) {
    setProtocolId(id);
    invalidatePreview();
  }

  async function loadPreview() {
    if (patient === null || protocolId === "") return;
    const id = previewStream.begin();
    setPreviewLoading(true);
    setProblem(null);
    const result = await request("/applications/preview", { method: "POST", body: { patientId: patient.id, protocolId } });
    if (!previewStream.isCurrent(id)) return;
    setPreviewLoading(false);
    if (result.kind === "unauthorized") return void load();
    const parsed = result.kind === "ok" ? parsePreview(result.body, key) : null;
    if (parsed !== null) return setPreview(parsed);
    const status = result.kind === "failed" ? result.status : null;
    setProblem(status === 422 ? "empty" : status === 404 ? "missing" : "reload");
  }

  function startPreview() {
    setStep(2);
    setPreview(null);
    setConflict(false);
    setConfirm({ phase: "idle" });
    void loadPreview();
  }

  function backToChoices() {
    previewStream.begin();
    setPreviewLoading(false);
    setStep(1);
  }

  async function reloadAfterConflict() {
    setConflict(true);
    schedule.reload();
    await loadPreview();
  }

  async function submit() {
    if (confirmLock.current || patient === null) return;
    confirmLock.current = true;
    setConfirm({ phase: "busy" });
    const id = confirmStream.begin();
    const result = await request("/applications", { method: "POST", body: { patientId: patient.id, protocolId } });
    if (!confirmStream.isCurrent(id)) return;
    const jobCount = result.kind === "ok" ? parseJobCount(result.body) : null;
    if (result.kind === "ok" && result.status === 201 && jobCount !== null) {
      setApplied({ jobCount, patientId: patient.id, patientName: patientName(patient) });
      return;
    }
    confirmLock.current = false;
    if (result.kind === "unauthorized") return void load();
    const status = result.kind === "failed" ? result.status : null;
    if (status === 409) {
      setConfirm({ phase: "idle" });
      return void reloadAfterConflict();
    }
    setConfirm({ phase: "error", message: confirmMessage(status) });
  }

  function reset() {
    previewStream.begin();
    confirmStream.begin();
    confirmLock.current = false;
    setRound((value) => value + 1);
    setStep(1);
    setPatient(null);
    setProtocolId("");
    setPreview(null);
    setPreviewLoading(false);
    setProblem(null);
    setConflict(false);
    setConfirm({ phase: "idle" });
    setApplied(null);
  }

  const sendCount = readySchedule?.sendCount ?? 0;
  const canPreview = patient !== null && protocolId !== "" && readySchedule !== null && sendCount > 0;
  const canConfirm =
    preview !== null && view !== null && preview.sends.length > 0 && preview.key === key && problem === null && !previewLoading && confirm.phase !== "busy";

  return (
    <div className="apply-page">
      <header className="apply-head">
        <h1 className="page-title">Apply Protocol</h1>
        <p className="apply-lead">Start a protocol's follow-up messages for one patient.</p>
      </header>
      <Stepper step={step} />
      {applied !== null ? (
        <SuccessPanel applied={applied} onReset={reset} />
      ) : step === 1 ? (
        <section className="apply-card apply-card-choose" aria-label="Choose patient and protocol">
          <PatientPicker key={round} onSelect={choosePatient} onClear={() => choosePatient(null)} />
          <ProtocolField
            list={list.state}
            onReload={list.reload}
            value={protocolId}
            onChange={chooseProtocol}
            schedule={schedule.state}
            onRetrySchedule={schedule.reload}
          />
          {readySchedule !== null && sendCount === 0 ? <p className="form-error">This protocol has no sends to apply.</p> : null}
          <button type="button" className="btn btn-primary apply-wide" disabled={!canPreview} onClick={startPreview}>
            <CalendarSearch size={18} aria-hidden="true" />
            Preview Schedule
          </button>
        </section>
      ) : (
        <section className="apply-card apply-card-preview" aria-label="Preview and confirm">
          {conflict || stale ? (
            <p className="notice apply-notice" role="status">
              The protocol changed, so the preview was reloaded. Check it, then confirm again.
            </p>
          ) : null}
          {problem === null ? null : (
            <div className="apply-banner-error" role="alert">
              <span>{messageForProblem(problem)}</span>
              {problem === "reload" ? (
                <button type="button" className="btn btn-outline btn-sm" onClick={() => void loadPreview()}>
                  Try again
                </button>
              ) : null}
            </div>
          )}
          {schedule.state.phase === "error" ? <LoadError thing="the schedule" onRetry={schedule.reload} /> : null}
          {confirm.phase === "error" ? (
            <p className="form-error" role="alert">
              {confirm.message}
            </p>
          ) : null}
          {preview !== null && view !== null && patient !== null && timezone !== undefined ? (
            <>
              <Summary
                protocol={protocol?.name ?? ""}
                patient={patientName(patient)}
                total={preview.sends.length}
                startKey={view.startKey}
                endKey={view.endKey}
                timezone={timezone}
              />
              {preview.sends.length === 0 ? <p className="form-error">This protocol has no sends to apply.</p> : null}
              <div className="apply-columns">
                <Calendar view={view} />
                <DayList days={view.days} />
              </div>
            </>
          ) : view === null && !stale && problem === null && schedule.state.phase !== "error" ? (
            <>
              <PreviewSkeleton />
              <p role="status" className="help">
                Loading preview…
              </p>
            </>
          ) : null}
          <footer className="apply-footer">
            <button type="button" className="btn btn-outline" disabled={confirm.phase === "busy"} onClick={backToChoices}>
              <ChevronLeft size={18} aria-hidden="true" />
              Back
            </button>
            <button type="button" className="btn btn-primary" disabled={!canConfirm} onClick={() => void submit()}>
              <Check size={18} aria-hidden="true" />
              {confirm.phase === "busy" ? "Applying…" : "Confirm Application"}
            </button>
          </footer>
        </section>
      )}
    </div>
  );
}

function SuccessPanel({ applied, onReset }: { readonly applied: Applied; readonly onReset: () => void }) {
  return (
    <section className="apply-card apply-success" aria-label="Protocol applied">
      <span className="apply-success-icon" aria-hidden="true">
        <Check size={28} />
      </span>
      <h2>Protocol applied</h2>
      <p>
        {applied.jobCount} {applied.jobCount === 1 ? "message is" : "messages are"} scheduled for {applied.patientName}.
      </p>
      <div className="apply-success-actions">
        <Link className="btn btn-primary" to={`/patients/${encodeURIComponent(applied.patientId)}`}>
          Open patient
        </Link>
        <button type="button" className="btn btn-outline" onClick={onReset}>
          Apply another
        </button>
      </div>
    </section>
  );
}
