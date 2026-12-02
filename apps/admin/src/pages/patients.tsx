import { Check, ChevronLeft, ChevronRight, Pencil, Search, Users, X } from "lucide-react";
import { useEffect, useState } from "react";
import { Link, useOutletContext } from "react-router";
import { ListFrame, type ListState } from "../components/list-frame.tsx";
import { LoadError } from "../components/load-error.tsx";
import { StatusBadge } from "../components/status-badge.tsx";
import { request } from "../api.ts";
import { useSessionControls } from "../session-provider.tsx";
import type { Role, Session } from "../session.ts";
import { formatDate, validZone } from "./patients/clinic-time.ts";
import { nameForStaff, patientStatusLabel } from "./patients/labels.ts";
import { useRequestGuard } from "./patients/use-request-guard.ts";
import { Avatar, Segmented } from "./patients/ui.tsx";
import { appendUnique, parsePatient, parsePatientsPage, type Patient, type PatientsPage } from "./patients/wire.ts";
import "./patients.css";

const PAGE_SIZE = 20;
const SEARCH_DEBOUNCE_MS = 300;
const NARROW_QUERY = "(max-width: 767px)";

type Filter = "all" | "active" | "blocked" | "noRealName";
type Query = { readonly search: string; readonly filter: Filter; readonly page: number; readonly narrow: boolean };

function useNarrowScreen(): boolean {
  const [narrow, setNarrow] = useState(() => window.matchMedia(NARROW_QUERY).matches);
  useEffect(() => {
    const media = window.matchMedia(NARROW_QUERY);
    const update = () => setNarrow(media.matches);
    update();
    media.addEventListener("change", update);
    return () => media.removeEventListener("change", update);
  }, []);
  return narrow;
}

export function Patients() {
  const session = useOutletContext<Session>();
  const { load } = useSessionControls();
  const zone = validZone(session.timezone);
  if (zone === null) return <LoadError thing="patients" onRetry={() => void load()} />;
  return <PatientList zone={zone} role={session.role} />;
}

function PatientList({ zone, role }: { readonly zone: string; readonly role: Role }) {
  const { load } = useSessionControls();
  const narrow = useNarrowScreen();
  const begin = useRequestGuard();
  const [searchText, setSearchText] = useState("");
  const [query, setQuery] = useState<Query>({ search: "", filter: "all", page: 1, narrow });
  const [rows, setRows] = useState<readonly Patient[]>([]);
  const [meta, setMeta] = useState<PatientsPage | null>(null);
  const [listState, setListState] = useState<ListState>({ kind: "loading" });
  const [reloadTick, setReloadTick] = useState(0);

  function changeQuery(next: Query) {
    setQuery(next);
    setRows([]);
  }

  // Crossing the breakpoint switches between pages and load-more, so pagination starts again.
  if (query.narrow !== narrow) changeQuery({ ...query, page: 1, narrow });

  useEffect(() => {
    const timer = setTimeout(() => {
      const next = searchText.trim();
      if (next !== query.search) changeQuery({ ...query, search: next, page: 1 });
    }, SEARCH_DEBOUNCE_MS);
    return () => clearTimeout(timer);
  }, [searchText, query]);

  useEffect(() => {
    const isCurrent = begin();
    setListState({ kind: "loading" });
    const params = new URLSearchParams({ filter: query.filter, page: String(query.page), pageSize: String(PAGE_SIZE) });
    if (query.search !== "") params.set("search", query.search);
    void request(`/patients?${params}`).then((result) => {
      if (!isCurrent()) return;
      if (result.kind === "unauthorized") {
        setRows([]);
        setMeta(null);
        void load();
        return;
      }
      const parsed = result.kind === "ok" ? parsePatientsPage(result.body) : null;
      if (parsed === null) return setListState({ kind: "error" });
      const append = query.narrow && query.page > 1;
      setRows((current) => (append ? appendUnique(current, parsed.patients, (patient) => patient.id) : parsed.patients));
      setMeta(parsed);
      setListState({ kind: "ready" });
    });
  }, [query, reloadTick]);

  function onSaved(saved: Patient) {
    setRows((current) => current.map((patient) => (patient.id === saved.id ? saved : patient)));
    setReloadTick((tick) => tick + 1);
  }

  function onUnauthorized() {
    setRows([]);
    setMeta(null);
    void load();
  }

  function clearQuery() {
    setSearchText("");
    changeQuery({ ...query, search: "", filter: "all", page: 1 });
  }

  const counts = meta?.counts;
  const filterOptions = [
    { value: "all", label: "All", ...(counts === undefined ? {} : { count: counts.all }) },
    { value: "active", label: "Active", ...(counts === undefined ? {} : { count: counts.active }) },
    { value: "blocked", label: "Blocked", ...(counts === undefined ? {} : { count: counts.blocked }) },
    { value: "noRealName", label: "No real name", ...(counts === undefined ? {} : { count: counts.noRealName }) },
  ] as const;
  const noMatches = query.search !== "" || query.filter !== "all";
  const pageCount = meta === null ? 1 : Math.max(1, Math.ceil(meta.total / meta.pageSize));

  return (
    <div className="pt-page">
      <div>
        <h1 className="pt-title">Patients</h1>
        <p className="pt-sub">Everyone who has added your clinic's LINE OA.</p>
      </div>
      <ListFrame
        thing="patients"
        state={listState}
        header={<span>{meta === null ? "Patients" : countText(meta, rows.length, query)}</span>}
        toolbar={
          <div className="pt-toolbar">
            <div className="pt-search">
              <Search size={18} aria-hidden="true" />
              <label htmlFor="patient-search" className="pt-visually-hidden">
                Search by real name or LINE name
              </label>
              <input
                id="patient-search"
                className="ctl"
                value={searchText}
                placeholder="Search by real name or LINE name"
                onChange={(event) => setSearchText(event.target.value)}
              />
            </div>
            <Segmented
              label="Filter by status"
              options={filterOptions}
              value={query.filter}
              onChange={(filter) => changeQuery({ ...query, filter, page: 1 })}
            />
          </div>
        }
        empty={
          noMatches ? (
            <NoMatches search={query.search} onClear={clearQuery} />
          ) : (
            <EmptyClinic role={role} />
          )
        }
        onRetry={() => setReloadTick((tick) => tick + 1)}
        rows={rows.map((patient) => (
          <PatientRow key={patient.id} patient={patient} zone={zone} onSaved={onSaved} onUnauthorized={onUnauthorized} />
        ))}
      />
      {meta === null || rows.length === 0 ? null : query.narrow ? (
        rows.length < meta.total ? (
          <button type="button" className="btn btn-outline pt-more" disabled={listState.kind === "loading"} onClick={() => setQuery({ ...query, page: query.page + 1 })}>
            Load more
          </button>
        ) : null
      ) : (
        <Pager page={query.page} pageCount={pageCount} onPage={(page) => setQuery({ ...query, page })} />
      )}
    </div>
  );
}

function countText(meta: PatientsPage, shown: number, query: Query): string {
  if (meta.total === 0) return "0 patients";
  if (query.narrow) return `Showing ${shown} of ${meta.total}`;
  const first = (query.page - 1) * meta.pageSize + 1;
  return `Showing ${first}–${Math.min(meta.total, first + shown - 1)} of ${meta.total}`;
}

function Pager({ page, pageCount, onPage }: { readonly page: number; readonly pageCount: number; readonly onPage: (page: number) => void }) {
  if (pageCount < 2) return null;
  return (
    <nav className="pt-card pt-pager" aria-label="Pages">
      <span className="pt-sub">
        Page {page} of {pageCount}
      </span>
      <div className="pt-actions">
        <button type="button" className="btn pt-btn-ghost btn-sm" disabled={page <= 1} onClick={() => onPage(page - 1)}>
          <ChevronLeft size={16} aria-hidden="true" />
          Previous
        </button>
        <button type="button" className="btn btn-outline btn-sm" disabled={page >= pageCount} onClick={() => onPage(page + 1)}>
          Next
        </button>
      </div>
    </nav>
  );
}

function EmptyClinic({ role }: { readonly role: Role }) {
  return (
    <div className="state-panel pt-empty">
      <span className="state-icon pt-empty-icon" aria-hidden="true">
        <Users size={30} />
      </span>
      <h2>No patients yet</h2>
      <p>Patients appear here automatically after they add your clinic's LINE Official Account as a friend. You can then give each one their real name.</p>
      {role === "ADMIN" ? (
        <Link to="/settings" className="btn btn-outline">
          Check LINE OA connection
        </Link>
      ) : null}
    </div>
  );
}

function NoMatches({ search, onClear }: { readonly search: string; readonly onClear: () => void }) {
  return (
    <div className="state-panel">
      <span className="state-icon pt-muted-icon" aria-hidden="true">
        <Search size={24} />
      </span>
      <h2>{search === "" ? "No patients match this filter" : `No patients match “${search}”`}</h2>
      <p>Try fewer letters, or search the LINE name instead.</p>
      <button type="button" className="btn btn-outline btn-sm" onClick={onClear}>
        {search === "" ? "Clear filter" : "Clear search"}
      </button>
    </div>
  );
}

type RowProps = {
  readonly patient: Patient;
  readonly zone: string;
  readonly onSaved: (patient: Patient) => void;
  readonly onUnauthorized: () => void;
};

function PatientRow({ patient, zone, onSaved, onUnauthorized }: RowProps) {
  const joined = formatDate(patient.createdAt, zone);
  const staffName = nameForStaff(patient);
  return (
    <div className="pt-row">
      <div className="pt-row-who">
        <Avatar name={staffName} size="small" />
        <div className="pt-row-text">
          <NameCell patient={patient} onSaved={onSaved} onUnauthorized={onUnauthorized} />
          <span className="pt-sub">
            {patient.displayName}
            <span className="pt-joined-inline"> · Joined {joined}</span>
          </span>
        </div>
      </div>
      <span className="pt-row-status">
        <StatusBadge status={patient.status} label={patientStatusLabel(patient.status)} />
      </span>
      <span className="pt-num pt-sub pt-joined">{joined}</span>
      <Link to={`/patients/${encodeURIComponent(patient.id)}`} className="btn btn-outline btn-sm pt-view" aria-label={`View details for ${staffName}`}>
        <span className="pt-wide-only">View Details</span>
        <ChevronRight size={18} className="pt-narrow-only" aria-hidden="true" />
      </Link>
    </div>
  );
}

function NameCell({ patient, onSaved, onUnauthorized }: Omit<RowProps, "zone">) {
  const begin = useRequestGuard();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  function start() {
    setDraft(patient.customName ?? "");
    setError(null);
    setEditing(true);
  }

  function cancel() {
    if (saving) return;
    setEditing(false);
    setError(null);
  }

  async function save() {
    if (saving) return;
    const trimmed = draft.trim();
    const next = trimmed === "" ? null : trimmed;
    if (next === patient.customName) return setEditing(false);
    const isCurrent = begin();
    setSaving(true);
    setError(null);
    const result = await request(`/patients/${encodeURIComponent(patient.id)}`, { method: "PATCH", body: { customName: next } });
    if (!isCurrent()) return;
    setSaving(false);
    if (result.kind === "unauthorized") return onUnauthorized();
    const saved = result.kind === "ok" ? parsePatient(result.body) : null;
    if (saved === null) return setError("Couldn't save the name. Check the internet connection and try again.");
    setEditing(false);
    onSaved(saved);
  }

  function onKeyDown(event: React.KeyboardEvent<HTMLInputElement>) {
    if (event.key === "Enter") {
      event.preventDefault();
      if (!event.nativeEvent.isComposing) void save();
    } else if (event.key === "Escape") {
      cancel();
    }
  }

  if (!editing) {
    return (
      <span className="pt-name">
        {patient.customName === null ? (
          <>
            <span className="pt-unset">No real name yet</span>
            <button type="button" className="btn pt-btn-ghost btn-sm pt-set-name" onClick={start}>
              <Pencil size={14} aria-hidden="true" />
              Set name
            </button>
          </>
        ) : (
          <>
            <strong>{patient.customName}</strong>
            <button type="button" className="icon-btn pt-edit" aria-label={`Edit real name for ${patient.customName}`} onClick={start}>
              <Pencil size={15} aria-hidden="true" />
            </button>
          </>
        )}
      </span>
    );
  }

  return (
    <span className="pt-edit-box">
      <span className="pt-edit-line">
        <label htmlFor={`name-${patient.id}`} className="pt-visually-hidden">
          Real name
        </label>
        <input
          id={`name-${patient.id}`}
          className="ctl pt-edit-input"
          value={draft}
          maxLength={100}
          autoFocus
          readOnly={saving}
          aria-describedby={error === null ? undefined : `name-error-${patient.id}`}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={onKeyDown}
          onBlur={cancel}
        />
        <button type="button" className="icon-btn pt-save" aria-label="Save name" disabled={saving} onMouseDown={(event) => event.preventDefault()} onClick={() => void save()}>
          <Check size={16} aria-hidden="true" />
        </button>
        <button type="button" className="icon-btn" aria-label="Cancel" disabled={saving} onMouseDown={(event) => event.preventDefault()} onClick={cancel}>
          <X size={16} aria-hidden="true" />
        </button>
      </span>
      {error === null ? <span className="pt-sub">Enter to save, Esc to cancel</span> : <span id={`name-error-${patient.id}`} role="alert" className="pt-error">{error}</span>}
    </span>
  );
}
