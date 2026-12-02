import { FileText, MessageCircle, Search, SearchX, Users } from "lucide-react";
import { useCallback, useEffect, useRef, useState } from "react";
import { Link, useOutletContext } from "react-router";
import { request } from "../api.ts";
import { ListFrame, type ListState } from "../components/list-frame.tsx";
import { LoadError } from "../components/load-error.tsx";
import { useSessionControls } from "../session-provider.tsx";
import type { Session } from "../session.ts";
import "./protocols.css";

type ProtocolRow = {
  readonly id: string;
  readonly name: string;
  readonly condition: string;
  readonly expiryDays: number;
  readonly messageCount: number;
  readonly patientCount: number;
  readonly createdAt: number;
};

const SEARCH_DEBOUNCE_MS = 300;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseRow(value: unknown): ProtocolRow | null {
  if (!isRecord(value)) return null;
  const { id, name, condition, expiryDays, messageCount, patientCount, createdAt } = value;
  if (typeof id !== "string" || typeof name !== "string" || typeof condition !== "string") return null;
  if (typeof expiryDays !== "number" || typeof messageCount !== "number" || typeof patientCount !== "number" || typeof createdAt !== "number") return null;
  return { id, name, condition, expiryDays, messageCount, patientCount, createdAt };
}

function parseRows(body: unknown): ProtocolRow[] | null {
  if (!Array.isArray(body)) return null;
  const rows = body.map(parseRow);
  return rows.every((row) => row !== null) ? rows : null;
}

function listPath(search: string, condition: string): string {
  const params = new URLSearchParams();
  if (search !== "") params.set("search", search);
  if (condition !== "") params.set("condition", condition);
  const query = params.toString();
  return query === "" ? "/protocols" : `/protocols?${query}`;
}

function createdOn(createdAt: number, timezone: string): string {
  const parts = new Intl.DateTimeFormat("en-US", { timeZone: timezone, day: "2-digit", month: "short", year: "numeric" }).formatToParts(createdAt);
  const part = (type: string) => parts.find((entry) => entry.type === type)?.value ?? "";
  return `${part("day")} ${part("month")} ${part("year")}`;
}

function distinct(values: readonly string[]): string[] {
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

function useProtocolList(search: string, condition: string) {
  const { load } = useSessionControls();
  const [rows, setRows] = useState<readonly ProtocolRow[]>([]);
  const [conditions, setConditions] = useState<readonly string[]>([]);
  const [state, setState] = useState<ListState>({ kind: "loading" });
  const latest = useRef(0);

  const fetchList = useCallback(async () => {
    const id = ++latest.current;
    setState({ kind: "loading" });
    const result = await request(listPath(search, condition));
    if (id !== latest.current) return;
    if (result.kind === "unauthorized") return void load();
    const parsed = result.kind === "ok" ? parseRows(result.body) : null;
    if (parsed === null) return setState({ kind: "error" });
    setRows(parsed);
    // Only an unfiltered list holds every condition, so only it may seed the options.
    if (search === "" && condition === "") setConditions(distinct(parsed.map((row) => row.condition)));
    setState({ kind: "ready" });
  }, [search, condition, load]);

  useEffect(() => {
    void fetchList();
  }, [fetchList]);

  return { rows, conditions, state, retry: fetchList };
}

function Columns() {
  return (
    <div className="proto-grid proto-cols">
      <span>Name</span>
      <span>Condition</span>
      <span>Duration</span>
      <span>Messages</span>
      <span>Patients using</span>
      <span>Created At</span>
      <span className="proto-sr">Actions</span>
    </div>
  );
}

function Row({ row, timezone }: { readonly row: ProtocolRow; readonly timezone: string }) {
  return (
    <div className="proto-grid">
      <Link to={`/protocols/${row.id}`} className="proto-name">
        {row.name}
      </Link>
      <span className="proto-muted">{row.condition}</span>
      <span className="proto-num">{row.expiryDays} days</span>
      <span className="proto-num proto-icon-text">
        <MessageCircle size={16} aria-hidden="true" />
        {row.messageCount}
      </span>
      {row.patientCount === 0 ? (
        <span className="proto-muted">Not used</span>
      ) : (
        <span className="proto-num proto-icon-text proto-strong">
          <Users size={16} aria-hidden="true" />
          {row.patientCount}
        </span>
      )}
      <span className="proto-num proto-muted proto-nowrap">{createdOn(row.createdAt, timezone)}</span>
      <span className="proto-end">
        <Link to={`/protocols/${row.id}`} className="btn btn-outline btn-sm">
          Edit
        </Link>
      </span>
    </div>
  );
}

function Empty({ filtered, onClear }: { readonly filtered: boolean; readonly onClear: () => void }) {
  if (filtered) {
    return (
      <div className="state-panel">
        <span className="state-icon proto-state-icon-info" aria-hidden="true">
          <SearchX size={26} />
        </span>
        <h2>No protocols match</h2>
        <p>Try a different name or condition.</p>
        <button type="button" className="btn btn-outline" onClick={onClear}>
          Clear search and filter
        </button>
      </div>
    );
  }
  return (
    <div className="state-panel">
      <span className="state-icon proto-state-icon-info" aria-hidden="true">
        <FileText size={26} />
      </span>
      <h2>No protocols yet</h2>
      <p>Create your first follow-up plan. You can apply it to patients afterwards.</p>
      <Link to="/protocols/new" className="btn btn-primary">
        Create Protocol
      </Link>
    </div>
  );
}

type ToolbarProps = {
  readonly searchInput: string;
  readonly condition: string;
  readonly conditions: readonly string[];
  readonly count: number;
  readonly onSearch: (value: string) => void;
  readonly onCondition: (value: string) => void;
};

function Toolbar({ searchInput, condition, conditions, count, onSearch, onCondition }: ToolbarProps) {
  // A selected condition that the unfiltered list no longer holds must stay selectable.
  const options = conditions.includes(condition) || condition === "" ? conditions : [...conditions, condition];
  return (
    <div className="proto-toolbar">
      <div className="proto-filters">
        <div className="proto-search">
          <Search size={18} aria-hidden="true" />
          <label htmlFor="proto-search" className="proto-sr">
            Search protocols by name or condition
          </label>
          <input id="proto-search" className="ctl proto-pill-ctl" type="search" maxLength={100} placeholder="Search protocols by name or condition" value={searchInput} onChange={(event) => onSearch(event.target.value)} />
        </div>
        <div className="proto-condition">
          <label htmlFor="proto-condition" className="proto-sr">
            Condition
          </label>
          <select id="proto-condition" className="ctl proto-pill-ctl" value={condition} onChange={(event) => onCondition(event.target.value)}>
            <option value="">All conditions</option>
            {options.map((name) => (
              <option key={name} value={name}>
                {name}
              </option>
            ))}
          </select>
        </div>
      </div>
      <span className="proto-count" aria-live="polite">
        {count} {count === 1 ? "protocol" : "protocols"}
      </span>
    </div>
  );
}

function ProtocolList({ timezone }: { readonly timezone: string }) {
  const [searchInput, setSearchInput] = useState("");
  const [search, setSearch] = useState("");
  const [condition, setCondition] = useState("");
  const { rows, conditions, state, retry } = useProtocolList(search, condition);

  useEffect(() => {
    const timer = setTimeout(() => setSearch(searchInput.trim()), SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [searchInput]);

  const clear = () => {
    setSearchInput("");
    setSearch("");
    setCondition("");
  };

  return (
    <div className="proto">
      <div className="proto-head">
        <div>
          <h1 className="proto-title">Protocols</h1>
          <p className="proto-subtitle">Follow-up message plans you can apply to patients.</p>
        </div>
        <Link to="/protocols/new" className="btn btn-primary">
          Create Protocol
        </Link>
      </div>
      <section className="proto-card">
        <Toolbar searchInput={searchInput} condition={condition} conditions={conditions} count={rows.length} onSearch={setSearchInput} onCondition={setCondition} />
        <div className="proto-scroll">
          <ListFrame
            thing="protocols"
            state={state}
            header={<Columns />}
            empty={<Empty filtered={search !== "" || condition !== ""} onClear={clear} />}
            onRetry={() => void retry()}
            rows={rows.map((row) => <Row key={row.id} row={row} timezone={timezone} />)}
          />
        </div>
      </section>
    </div>
  );
}

export function Protocols() {
  const session = useOutletContext<Session>();
  const { load } = useSessionControls();
  if (session.timezone === undefined) return <LoadError thing="protocols" onRetry={() => void load()} />;
  return <ProtocolList timezone={session.timezone} />;
}
