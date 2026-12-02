import { Pencil, Trash2, Undo2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { Link, useOutletContext, useParams } from "react-router";
import { ListFrame, type ListState } from "../components/list-frame.tsx";
import { LoadError } from "../components/load-error.tsx";
import { StatusBadge } from "../components/status-badge.tsx";
import { request } from "../api.ts";
import { useSessionControls } from "../session-provider.tsx";
import type { Session } from "../session.ts";
import { clinicDateInput, endOfClinicDay, formatDate, formatNext, validZone } from "./patients/clinic-time.ts";
import { applicationLabel, nameForStaff } from "./patients/labels.ts";
import { Modal } from "./patients/modal.tsx";
import { PatientHeader } from "./patients/patient-header.tsx";
import { useRequestGuard } from "./patients/use-request-guard.ts";
import { parsePatientDetail, type Application, type PatientDetailData } from "./patients/wire.ts";
import "./patients.css";

const UNDO_WINDOW_MS = 8000;

type Removal = "waiting" | "sending";
type RemovalOutcome = "ok" | "unauthorized" | "failed";

// What a mounted page needs to hear about a removal. It is null while no page for that patient is on screen.
type RemovalListener = {
  readonly sending: (applicationId: string) => void;
  readonly finished: (applicationId: string, outcome: RemovalOutcome) => void;
};

type ScheduledRemoval = {
  readonly patientId: string;
  phase: Removal;
  timer: number;
  listener: RemovalListener | null;
};

// Lives at module level on purpose: leaving the page is not Undo, so the DELETE must still fire after the page unmounts.
const scheduledRemovals = new Map<string, ScheduledRemoval>();

function scheduleRemoval(patientId: string, applicationId: string, listener: RemovalListener) {
  if (scheduledRemovals.has(applicationId)) return;
  const timer = window.setTimeout(() => void sendRemoval(applicationId), UNDO_WINDOW_MS);
  scheduledRemovals.set(applicationId, { patientId, phase: "waiting", timer, listener });
}

function cancelRemoval(applicationId: string) {
  const scheduled = scheduledRemovals.get(applicationId);
  if (scheduled === undefined || scheduled.phase !== "waiting") return;
  clearTimeout(scheduled.timer);
  scheduledRemovals.delete(applicationId);
}

async function sendRemoval(applicationId: string) {
  const scheduled = scheduledRemovals.get(applicationId);
  if (scheduled === undefined) return;
  scheduled.phase = "sending";
  scheduled.listener?.sending(applicationId);
  const result = await request(`/applications/${encodeURIComponent(applicationId)}`, { method: "DELETE" });
  scheduledRemovals.delete(applicationId);
  scheduled.listener?.finished(applicationId, result.kind);
}

function removalsForPatient(patientId: string): ReadonlyMap<string, Removal> {
  const found = new Map<string, Removal>();
  for (const [applicationId, scheduled] of scheduledRemovals) {
    if (scheduled.patientId === patientId) found.set(applicationId, scheduled.phase);
  }
  return found;
}
type LoadState = { readonly kind: "loading" } | { readonly kind: "error" } | { readonly kind: "ready" };

export function PatientDetail() {
  const session = useOutletContext<Session>();
  const { load } = useSessionControls();
  const { id } = useParams();
  const zone = validZone(session.timezone);
  if (zone === null || id === undefined) return <LoadError thing="patient" onRetry={() => void load()} />;
  return <DetailPage key={id} id={id} zone={zone} />;
}

function DetailPage({ id, zone }: { readonly id: string; readonly zone: string }) {
  const { load } = useSessionControls();
  const begin = useRequestGuard();
  const [detail, setDetail] = useState<PatientDetailData | null>(null);
  const [state, setState] = useState<LoadState>({ kind: "loading" });
  const [removals, setRemovals] = useState<ReadonlyMap<string, Removal>>(new Map());
  const [removeError, setRemoveError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<Application | null>(null);
  const [editing, setEditing] = useState<Application | null>(null);
  const listener = useRef<RemovalListener | null>(null);

  async function reload() {
    const isCurrent = begin();
    setState({ kind: "loading" });
    const result = await request(`/patients/${encodeURIComponent(id)}`);
    if (!isCurrent()) return;
    if (result.kind === "unauthorized") return signedOut();
    const parsed = result.kind === "ok" ? parsePatientDetail(result.body) : null;
    if (parsed === null) return setState({ kind: "error" });
    setDetail(parsed);
    setRemovals(removalsForPatient(id));
    setState({ kind: "ready" });
  }

  function signedOut() {
    setDetail(null);
    setState({ kind: "loading" });
    void load();
  }

  useEffect(() => {
    const mine: RemovalListener = {
      sending: (applicationId) => setRemoval(applicationId, "sending"),
      finished: (applicationId, outcome) => {
        if (outcome === "unauthorized") return signedOut();
        if (outcome === "failed") {
          setRemoval(applicationId, null);
          setRemoveError("Couldn't remove the protocol. Check the internet connection and try again.");
        }
        void reload();
      },
    };
    listener.current = mine;
    // A removal still counting down from an earlier visit to this patient shows its Undo again.
    for (const scheduled of scheduledRemovals.values()) {
      if (scheduled.patientId === id) scheduled.listener = mine;
    }
    setRemovals(removalsForPatient(id));
    void reload();
    return () => {
      listener.current = null;
      for (const scheduled of scheduledRemovals.values()) {
        if (scheduled.listener === mine) scheduled.listener = null;
      }
    };
  }, [id]);

  function setRemoval(applicationId: string, removal: Removal | null) {
    setRemovals((current) => {
      const next = new Map(current);
      if (removal === null) next.delete(applicationId);
      else next.set(applicationId, removal);
      return next;
    });
  }

  function startRemoval(application: Application) {
    setConfirming(null);
    setRemoveError(null);
    if (listener.current === null) return;
    scheduleRemoval(id, application.id, listener.current);
    setRemoval(application.id, "waiting");
  }

  function undoRemoval(applicationId: string) {
    cancelRemoval(applicationId);
    setRemoval(applicationId, null);
  }

  if (detail === null) {
    return state.kind === "error" ? <LoadError thing="patient" onRetry={() => void reload()} /> : <p role="status" className="page-status">Loading patient…</p>;
  }

  const listState: ListState = state.kind === "error" ? { kind: "error" } : { kind: "ready" };
  const patientName = nameForStaff(detail.patient);
  return (
    <div className="pt-page">
      <PatientHeader patient={detail.patient} zone={zone} protocolCount={detail.applications.length} historyCount={detail.historyCount} current="protocols" />
      {removeError === null ? null : <p className="form-error" role="alert">{removeError}</p>}
      <ListFrame
        thing="patient"
        state={listState}
        header={<span>Protocols</span>}
        empty={
          <div className="state-panel">
            <h2>No protocols applied yet</h2>
            <p>Apply a protocol to start sending messages to this patient.</p>
            <Link to="/apply" className="btn btn-outline btn-sm">Apply protocol</Link>
          </div>
        }
        onRetry={() => void reload()}
        rows={detail.applications.map((application) => (
          <ApplicationCard
            key={application.id}
            application={application}
            zone={zone}
            removal={removals.get(application.id)}
            onEdit={() => setEditing(application)}
            onRemove={() => setConfirming(application)}
            onUndo={() => undoRemoval(application.id)}
          />
        ))}
      />
      {confirming === null ? null : (
        <ConfirmRemove application={confirming} patientName={patientName} onCancel={() => setConfirming(null)} onConfirm={() => startRemoval(confirming)} />
      )}
      {editing === null ? null : (
        <EditExpiry
          application={editing}
          patientName={patientName}
          zone={zone}
          onClose={() => setEditing(null)}
          onDone={() => {
            setEditing(null);
            void reload();
          }}
          onUnauthorized={signedOut}
        />
      )}
    </div>
  );
}

type CardProps = {
  readonly application: Application;
  readonly zone: string;
  readonly removal: Removal | undefined;
  readonly onEdit: () => void;
  readonly onRemove: () => void;
  readonly onUndo: () => void;
};

function ApplicationCard({ application, zone, removal, onEdit, onRemove, onUndo }: CardProps) {
  const percent = application.durationDays > 0 ? Math.min(100, Math.max(0, (application.day / application.durationDays) * 100)) : 0;
  const editable = application.status !== "CANCELLED";
  const label = applicationLabel(application.status);
  return (
    <div className="pt-app">
      <div className="pt-app-main">
        <span className="pt-app-name">{application.protocolName}</span>
        <span className="pt-num pt-sub">
          Applied {formatDate(application.appliedAt, zone)} · Expires {formatDate(application.expiresAt, zone)}
        </span>
        <div className="pt-progress-line">
          <div
            role="progressbar"
            aria-label="Progress"
            aria-valuenow={application.day}
            aria-valuemin={0}
            aria-valuemax={application.durationDays}
            className="pt-progress"
          >
            <div className={`pt-progress-fill pt-progress-${application.status === "COMPLETED" ? "done" : "active"}`} style={{ width: `${percent}%` }} />
          </div>
          <span className="pt-num pt-sub">
            Day {application.day} of {application.durationDays}
            {application.nextSendAt === null ? "" : ` · Next: ${formatNext(application.nextSendAt, Date.now(), zone)}`}
          </span>
        </div>
      </div>
      {removal === undefined ? (
        <div className="pt-actions">
          {editable ? (
            <>
              <button type="button" className="btn btn-outline btn-sm" onClick={onEdit}>
                <Pencil size={15} aria-hidden="true" />
                Edit
              </button>
              <button type="button" className="btn pt-btn-danger btn-sm" onClick={onRemove}>
                <Trash2 size={15} aria-hidden="true" />
                Remove
              </button>
            </>
          ) : null}
          <span className="pt-app-status">
            <StatusBadge status={label} />
          </span>
        </div>
      ) : (
        <div role="status" className="pt-toast">
          <span>{removal === "waiting" ? "Protocol removed" : "Removing…"}</span>
          {removal === "waiting" ? (
            <button type="button" className="btn btn-sm pt-toast-undo" onClick={onUndo}>
              <Undo2 size={15} aria-hidden="true" />
              Undo
            </button>
          ) : null}
        </div>
      )}
    </div>
  );
}

type ConfirmProps = {
  readonly application: Application;
  readonly patientName: string;
  readonly onCancel: () => void;
  readonly onConfirm: () => void;
};

function ConfirmRemove({ application, patientName, onCancel, onConfirm }: ConfirmProps) {
  return (
    <Modal labelledBy="remove-title" onClose={onCancel}>
      <div className="pt-dialog-head">
        <span className="pt-dialog-icon" aria-hidden="true">
          <Trash2 size={20} />
        </span>
        <div>
          <h2 id="remove-title" className="pt-dialog-title">Remove {application.protocolName}?</h2>
          <p className="pt-dialog-copy">
            {patientName} will stop getting the remaining messages. Messages already sent stay in Message History.
          </p>
        </div>
      </div>
      <div className="pt-dialog-actions">
        <button type="button" className="btn pt-btn-ghost" data-autofocus onClick={onCancel}>
          Cancel
        </button>
        <button type="button" className="btn pt-btn-danger-solid" onClick={onConfirm}>
          Remove protocol
        </button>
      </div>
    </Modal>
  );
}

type EditProps = {
  readonly application: Application;
  readonly patientName: string;
  readonly zone: string;
  readonly onClose: () => void;
  readonly onDone: () => void;
  readonly onUnauthorized: () => void;
};

function EditExpiry({ application, patientName, zone, onClose, onDone, onUnauthorized }: EditProps) {
  const begin = useRequestGuard();
  const [date, setDate] = useState(() => clinicDateInput(application.expiresAt, zone));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function save() {
    if (saving) return;
    const expiresAt = endOfClinicDay(date, zone);
    if (expiresAt === null) return setError("Pick a valid date.");
    const isCurrent = begin();
    setSaving(true);
    setError(null);
    const result = await request(`/applications/${encodeURIComponent(application.id)}`, { method: "PATCH", body: { expiresAt } });
    if (!isCurrent()) return;
    if (result.kind === "unauthorized") return onUnauthorized();
    if (result.kind === "ok") return onDone();
    setSaving(false);
    if (result.status === 409 || result.status === 404) return onDone();
    setError(expiryErrorFor(result.status));
  }

  return (
    <Modal labelledBy="expiry-title" onClose={onClose}>
      <div className="pt-dialog-head pt-dialog-head-spread">
        <div>
          <h2 id="expiry-title" className="pt-dialog-title">Edit expiry date</h2>
          <p className="pt-dialog-copy">{application.protocolName} for {patientName}</p>
        </div>
      </div>
      <div className="field">
        <label htmlFor="expiry-date">Expiry date</label>
        <input id="expiry-date" type="date" className="ctl pt-num" value={date} data-autofocus onChange={(event) => setDate(event.target.value)} />
        <p className="help">Messages scheduled after this date won't be sent. Applied on {formatDate(application.appliedAt, zone)}.</p>
      </div>
      {error === null ? null : <p className="form-error" role="alert">{error}</p>}
      <div className="pt-dialog-actions">
        <button type="button" className="btn pt-btn-ghost" onClick={onClose}>
          Cancel
        </button>
        <button type="button" className="btn btn-primary" disabled={saving} onClick={() => void save()}>
          Save
        </button>
      </div>
    </Modal>
  );
}

function expiryErrorFor(status: number | null): string {
  if (status === 400) return "That date isn't allowed. Pick a date after the protocol was applied.";
  if (status === 422) return "That date would schedule too many messages. Pick an earlier date.";
  return "Couldn't save the date. Check the internet connection and try again.";
}
