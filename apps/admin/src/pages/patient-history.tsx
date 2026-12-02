import { useEffect, useState } from "react";
import { useOutletContext, useParams } from "react-router";
import { ListFrame, type ListState } from "../components/list-frame.tsx";
import { LoadError } from "../components/load-error.tsx";
import { MessageTypeIcon } from "../components/message-type-icon.tsx";
import { StatusBadge } from "../components/status-badge.tsx";
import { request } from "../api.ts";
import { useSessionControls } from "../session-provider.tsx";
import type { Session } from "../session.ts";
import { dayHeading, dayKey, formatClock, validZone } from "./patients/clinic-time.ts";
import { fileNameOf, jobLabel } from "./patients/labels.ts";
import { BackToPatients, PatientHeader } from "./patients/patient-header.tsx";
import { useRequestGuard } from "./patients/use-request-guard.ts";
import { Segmented } from "./patients/ui.tsx";
import { appendUnique, parseHistoryPage, parsePatientDetail, type HistoryMessage, type PatientDetailData } from "./patients/wire.ts";
import "./patients.css";

const PAGE_LIMIT = 20;

type StatusChip = "all" | "sent" | "failed" | "pending" | "skipped";
type Range = "7d" | "30d" | "all";
type Query = { readonly chip: StatusChip; readonly protocolId: string; readonly range: Range; readonly cursor: string | null };

const statusByChip: Readonly<Record<StatusChip, string | null>> = { all: null, sent: "SENT", failed: "FAILED", pending: "PENDING", skipped: "SKIPPED" };

const chipOptions = [
  { value: "all", label: "All" },
  { value: "sent", label: "Sent" },
  { value: "failed", label: "Failed" },
  { value: "pending", label: "Pending" },
  { value: "skipped", label: "Skipped" },
] as const;

function isRange(value: string): value is Range {
  return value === "7d" || value === "30d" || value === "all";
}

export function PatientHistory() {
  const session = useOutletContext<Session>();
  const { load } = useSessionControls();
  const { id } = useParams();
  const zone = validZone(session.timezone);
  if (zone === null || id === undefined) return <LoadError thing="message history" onRetry={() => void load()} />;
  return <HistoryPage key={id} id={id} zone={zone} />;
}

function HistoryPage({ id, zone }: { readonly id: string; readonly zone: string }) {
  const { load } = useSessionControls();
  const beginList = useRequestGuard();
  const beginPatient = useRequestGuard();
  const [patient, setPatient] = useState<PatientDetailData | null>(null);
  const [query, setQuery] = useState<Query>({ chip: "all", protocolId: "", range: "7d", cursor: null });
  const [rows, setRows] = useState<readonly HistoryMessage[]>([]);
  const [nextCursor, setNextCursor] = useState<string | null>(null);
  const [listState, setListState] = useState<ListState>({ kind: "loading" });
  const [reloadTick, setReloadTick] = useState(0);

  function signedOut() {
    setPatient(null);
    setRows([]);
    setNextCursor(null);
    setListState({ kind: "loading" });
    void load();
  }

  // The patient answer only feeds the header and the protocol filter, so a failure there is not a page error.
  useEffect(() => {
    const isCurrent = beginPatient();
    void request(`/patients/${encodeURIComponent(id)}`).then((result) => {
      if (!isCurrent()) return;
      if (result.kind === "unauthorized") return signedOut();
      setPatient(result.kind === "ok" ? parsePatientDetail(result.body) : null);
    });
  }, [id, reloadTick]);

  useEffect(() => {
    const isCurrent = beginList();
    setListState({ kind: "loading" });
    const params = new URLSearchParams({ range: query.range, limit: String(PAGE_LIMIT) });
    const status = statusByChip[query.chip];
    if (status !== null) params.set("status", status);
    if (query.protocolId !== "") params.set("protocolId", query.protocolId);
    if (query.cursor !== null) params.set("cursor", query.cursor);
    void request(`/patients/${encodeURIComponent(id)}/history?${params}`).then((result) => {
      if (!isCurrent()) return;
      if (result.kind === "unauthorized") return signedOut();
      const page = result.kind === "ok" ? parseHistoryPage(result.body) : null;
      if (page === null) return setListState({ kind: "error" });
      const append = query.cursor !== null;
      setRows((current) => (append ? appendUnique(current, page.items, (message) => message.jobId) : page.items));
      setNextCursor(page.nextCursor);
      setListState({ kind: "ready" });
    });
  }, [id, query, reloadTick]);

  function changeFilter(next: Query) {
    setQuery({ ...next, cursor: null });
    setRows([]);
    setNextCursor(null);
  }

  const protocols = patient === null ? [] : uniqueProtocols(patient);
  const now = Date.now();
  return (
    <div className="pt-page">
      {patient === null ? (
        <>
          <BackToPatients />
          <h1 className="pt-title">Message history</h1>
        </>
      ) : (
        <PatientHeader patient={patient.patient} zone={zone} protocolCount={patient.applications.length} historyCount={patient.historyCount} current="history" />
      )}
      <ListFrame
        thing="message history"
        state={listState}
        header={<span>Message History</span>}
        toolbar={
          <div className="pt-toolbar">
            <Segmented label="Filter by message status" options={chipOptions} value={query.chip} onChange={(chip) => changeFilter({ ...query, chip })} />
            {patient === null ? null : (
              <div className="pt-select">
                <label htmlFor="history-protocol" className="pt-visually-hidden">Protocol</label>
                <select id="history-protocol" className="ctl" value={query.protocolId} onChange={(event) => changeFilter({ ...query, protocolId: event.target.value })}>
                  <option value="">All protocols</option>
                  {protocols.map((protocol) => (
                    <option key={protocol.id} value={protocol.id}>{protocol.name}</option>
                  ))}
                </select>
              </div>
            )}
            <div className="pt-select">
              <label htmlFor="history-range" className="pt-visually-hidden">Date range</label>
              <select
                id="history-range"
                className="ctl"
                value={query.range}
                onChange={(event) => {
                  const range = event.target.value;
                  if (isRange(range)) changeFilter({ ...query, range });
                }}
              >
                <option value="7d">Last 7 days</option>
                <option value="30d">Last 30 days</option>
                <option value="all">All time</option>
              </select>
            </div>
          </div>
        }
        empty={
          <div className="state-panel">
            <h2>No messages found</h2>
            <p>Messages for this patient appear here once a protocol is applied. Try a wider date range or another filter.</p>
          </div>
        }
        onRetry={() => setReloadTick((tick) => tick + 1)}
        rows={rows.map((message, index) => (
          <HistoryRow key={message.jobId} message={message} zone={zone} heading={headingFor(message, rows[index - 1], now, zone)} />
        ))}
      />
      {nextCursor === null ? null : (
        <button type="button" className="btn pt-btn-ghost btn-sm pt-older" disabled={listState.kind === "loading"} onClick={() => setQuery({ ...query, cursor: nextCursor })}>
          Load older
        </button>
      )}
    </div>
  );
}

function uniqueProtocols(detail: PatientDetailData): readonly { readonly id: string; readonly name: string }[] {
  const seen = new Map<string, string>();
  for (const application of detail.applications) if (!seen.has(application.protocolId)) seen.set(application.protocolId, application.protocolName);
  return [...seen].map(([id, name]) => ({ id, name }));
}

function headingFor(message: HistoryMessage, previous: HistoryMessage | undefined, now: number, zone: string): string | null {
  if (previous !== undefined && dayKey(previous.scheduledAt, zone) === dayKey(message.scheduledAt, zone)) return null;
  return dayHeading(message.scheduledAt, now, zone);
}

type RowProps = { readonly message: HistoryMessage; readonly zone: string; readonly heading: string | null };

function HistoryRow({ message, zone, heading }: RowProps) {
  const media = message.messageType === "IMAGE" || message.messageType === "VIDEO";
  return (
    <>
      {heading === null ? null : <h2 className="pt-day">{heading}</h2>}
      <div className={message.status === "FAILED" ? "pt-message pt-message-failed" : "pt-message"}>
        <span className="pt-num pt-time">{formatClock(message.scheduledAt, zone)}</span>
        <div className="pt-message-body">
          <span className="pt-message-meta">
            {message.protocolName}
            <MessageTypeIcon type={message.messageType} />
          </span>
          <p className={media ? "pt-message-file" : "pt-message-text"}>{media ? fileNameOf(message.content) : message.content}</p>
          {message.lastError === null || (message.status !== "FAILED" && message.status !== "SKIPPED") ? null : (
            <p className={message.status === "FAILED" ? "pt-error" : "pt-sub"}>{message.lastError}</p>
          )}
        </div>
        <span className="pt-message-status">
          <StatusBadge status={jobLabel(message.status)} />
        </span>
      </div>
    </>
  );
}
