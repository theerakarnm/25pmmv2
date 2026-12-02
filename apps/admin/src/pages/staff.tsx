import { useCallback, useEffect, useState } from "react";
import type { FormEvent } from "react";
import { Trash2 } from "lucide-react";
import { useOutletContext } from "react-router";
import { request } from "../api.ts";
import { ListFrame } from "../components/list-frame.tsx";
import type { ListState } from "../components/list-frame.tsx";
import { LoadError } from "../components/load-error.tsx";
import { StatusBadge } from "../components/status-badge.tsx";
import { useSessionControls } from "../session-provider.tsx";
import { initialsOf } from "../session.ts";
import type { Role, Session } from "../session.ts";
import { CopyField, SettingsTabs, SignedOutNotice } from "./settings.tsx";
import "./settings.css";

// Mirrors staffStatuses in @25pmm/db/schema; the admin app does not depend on that package.
type StaffStatus = "ACTIVE" | "INVITED";

type StaffRow = {
  readonly id: string;
  readonly email: string;
  readonly name: string;
  readonly role: Role;
  readonly status: StaffStatus;
  readonly lastSignIn: number | null;
  readonly createdAt: number;
};

const genericError = "Couldn't save. Nothing was changed.";
const lastAdminError = "You can't change or remove the last admin or yourself.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isStaffStatus(value: unknown): value is StaffStatus {
  return value === "ACTIVE" || value === "INVITED";
}

function parseRow(value: unknown): StaffRow | null {
  if (!isRecord(value)) return null;
  const { id, email, name, role, status, lastSignIn, createdAt } = value;
  if (typeof id !== "string" || typeof email !== "string" || typeof name !== "string") return null;
  if (role !== "ADMIN" && role !== "STAFF") return null;
  if (!isStaffStatus(status) || typeof createdAt !== "number") return null;
  if (lastSignIn !== null && typeof lastSignIn !== "number") return null;
  return { id, email, name, role, status, lastSignIn, createdAt };
}

function parseRows(body: unknown): readonly StaffRow[] | null {
  if (!Array.isArray(body)) return null;
  const rows: StaffRow[] = [];
  const items: readonly unknown[] = body;
  for (const item of items) {
    const row = parseRow(item);
    if (row === null) return null;
    rows.push(row);
  }
  return rows;
}

function parsePath(body: unknown): string | null {
  return isRecord(body) && typeof body.setPasswordPath === "string" ? body.setPasswordPath : null;
}

type DayParts = { readonly year: number; readonly month: number; readonly day: number };

function dayPartsIn(formatter: Intl.DateTimeFormat, at: number): DayParts {
  const parts = formatter.formatToParts(new Date(at));
  const pick = (type: string) => Number(parts.find((part) => part.type === type)?.value);
  return { year: pick("year"), month: pick("month"), day: pick("day") };
}

const monthNames = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"] as const;

function dateText(parts: DayParts, withYear: boolean): string {
  const base = `${parts.day} ${monthNames[parts.month - 1] ?? ""}`;
  return withYear ? `${base} ${parts.year}` : base;
}

// Throws RangeError for an unknown time zone, so callers build it once before rendering rows.
export function makeDayFormatter(timeZone: string): Intl.DateTimeFormat {
  return new Intl.DateTimeFormat("en-GB", { timeZone, year: "numeric", month: "numeric", day: "numeric" });
}

export function lastSignInText(row: Pick<StaffRow, "status" | "lastSignIn" | "createdAt">, now: number, formatter: Intl.DateTimeFormat): string {
  const today = dayPartsIn(formatter, now);
  if (row.status === "INVITED") {
    const sent = dayPartsIn(formatter, row.createdAt);
    return `Invite sent ${dateText(sent, sent.year !== today.year)}`;
  }
  if (row.lastSignIn === null) return "Not signed in yet";
  const last = dayPartsIn(formatter, row.lastSignIn);
  const daysAgo = (Date.UTC(today.year, today.month - 1, today.day) - Date.UTC(last.year, last.month - 1, last.day)) / 86_400_000;
  if (daysAgo === 0) return "Today";
  if (daysAgo === 1) return "Yesterday";
  return dateText(last, true);
}

type LoadState = { readonly list: ListState; readonly rows: readonly StaffRow[] };

type Invite = { readonly email: string; readonly path: string };

function InviteBar({ onInvited, onUnauthorized }: { readonly onInvited: (invite: Invite) => void; readonly onUnauthorized: () => void }) {
  const [email, setEmail] = useState("");
  const [name, setName] = useState("");
  const [role, setRole] = useState<Role>("STAFF");
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const body = { email: email.trim(), name: name.trim(), role };
    if (body.email === "" || body.name === "") return;
    setSending(true);
    setError(null);
    const result = await request("/staff", { method: "POST", body });
    setSending(false);
    if (result.kind === "unauthorized") {
      onUnauthorized();
      return;
    }
    const path = result.kind === "ok" ? parsePath(result.body) : null;
    if (path === null) {
      const status = result.kind === "failed" ? result.status : null;
      setError(status === 409 ? "That email already has an account." : status === 400 ? "Check the name and email." : genericError);
      return;
    }
    setEmail("");
    setName("");
    setRole("STAFF");
    onInvited({ email: body.email, path });
  };

  return (
    <form className="staff-invite" onSubmit={submit}>
      <div className="staff-invite-row">
        <div className="field">
          <label htmlFor="invite-email">Email</label>
          <input id="invite-email" className="ctl" type="email" autoComplete="off" value={email} onChange={(event) => setEmail(event.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="invite-name">Name</label>
          <input id="invite-name" className="ctl" autoComplete="off" value={name} onChange={(event) => setName(event.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="invite-role">Role</label>
          <select id="invite-role" className="ctl" value={role} onChange={(event) => setRole(event.target.value === "ADMIN" ? "ADMIN" : "STAFF")}>
            <option value="STAFF">STAFF</option>
            <option value="ADMIN">ADMIN</option>
          </select>
        </div>
        <button type="submit" className="btn btn-primary" disabled={sending || email.trim() === "" || name.trim() === ""}>
          {sending ? "Sending…" : "Send invite"}
        </button>
      </div>
      {error === null ? null : <p className="form-error" role="alert">{error}</p>}
    </form>
  );
}

type RowProps = {
  readonly row: StaffRow;
  readonly isSelf: boolean;
  readonly lastSignIn: string;
  readonly busy: boolean;
  readonly confirming: boolean;
  readonly onRole: (role: Role) => void;
  readonly onResend: () => void;
  readonly onAskRemove: () => void;
  readonly onCancelRemove: () => void;
  readonly onRemove: () => void;
};

function StaffLine({ row, isSelf, lastSignIn, busy, confirming, onRole, onResend, onAskRemove, onCancelRemove, onRemove }: RowProps) {
  return (
    <div className="staff-row">
      <div className="staff-cell staff-person">
        <span className="avatar" aria-hidden="true">{initialsOf(row.name)}</span>
        <span className="staff-person-text">
          <span className="staff-person-name">{row.name}{isSelf ? <span className="muted"> (you)</span> : null}</span>
          <span className="staff-person-email">{row.email}</span>
        </span>
      </div>
      <div className="staff-cell">
        <label className="visually-hidden" htmlFor={`role-${row.id}`}>Role for {row.email}</label>
        <select
          id={`role-${row.id}`}
          className="ctl staff-role-select"
          value={row.role}
          disabled={busy || isSelf}
          onChange={(event) => onRole(event.target.value === "ADMIN" ? "ADMIN" : "STAFF")}
        >
          <option value="ADMIN">ADMIN</option>
          <option value="STAFF">STAFF</option>
        </select>
      </div>
      <div className="staff-cell">
        {row.status === "INVITED" ? <StatusBadge status="Invited" /> : <StatusBadge status="Active" />}
      </div>
      <div className="staff-cell staff-last muted">{lastSignIn}</div>
      <div className="staff-cell staff-actions">
        {row.status === "INVITED" ? (
          <button type="button" className="btn btn-outline btn-sm settings-quiet" onClick={onResend} disabled={busy}>Resend</button>
        ) : null}
        {isSelf ? null : (
          <button type="button" className="btn btn-outline btn-sm staff-remove" onClick={onAskRemove} disabled={busy}>
            <Trash2 size={16} aria-hidden="true" />
            Remove
          </button>
        )}
      </div>
      {confirming ? (
        <div className="staff-confirm" role="alertdialog" aria-label={`Remove ${row.email}`}>
          <p>Remove {row.email}? They lose access now. This cannot be undone.</p>
          <div className="staff-confirm-actions">
            <button type="button" className="btn btn-outline btn-sm" onClick={onCancelRemove}>Cancel</button>
            <button type="button" className="btn btn-outline btn-sm staff-remove" onClick={onRemove} disabled={busy}>Remove</button>
          </div>
        </div>
      ) : null}
    </div>
  );
}

export function Staff() {
  const session = useOutletContext<Session>();
  const { load: reloadSession } = useSessionControls();
  const [signedOut, setSignedOut] = useState(false);
  const [state, setState] = useState<LoadState>({ list: { kind: "loading" }, rows: [] });
  const [invite, setInvite] = useState<Invite | null>(null);
  const [busyId, setBusyId] = useState<string | null>(null);
  const [confirmId, setConfirmId] = useState<string | null>(null);
  const [actionError, setActionError] = useState<string | null>(null);

  // Drops every row and the invite link so a dead session leaves no staff data on screen.
  const signOut = useCallback(() => {
    setSignedOut(true);
    setState({ list: { kind: "loading" }, rows: [] });
    setInvite(null);
    setConfirmId(null);
    setActionError(null);
    void reloadSession();
  }, [reloadSession]);

  const load = useCallback(async () => {
    setState((current) => ({ ...current, list: { kind: "loading" } }));
    const result = await request("/staff");
    if (result.kind === "unauthorized") {
      signOut();
      return;
    }
    const rows = result.kind === "ok" ? parseRows(result.body) : null;
    setState((current) => (rows === null ? { rows: current.rows, list: { kind: "error" } } : { rows, list: { kind: "ready" } }));
  }, [signOut]);

  useEffect(() => {
    void load();
  }, [load]);

  if (signedOut) {
    return (
      <div className="settings-page">
        <SettingsTabs />
        <SignedOutNotice />
      </div>
    );
  }

  let formatter: Intl.DateTimeFormat | null = null;
  if (session.timezone !== undefined) {
    try {
      formatter = makeDayFormatter(session.timezone);
    } catch (error) {
      if (!(error instanceof RangeError)) throw error;
    }
  }
  if (formatter === null) {
    return (
      <div className="settings-page">
        <SettingsTabs />
        <LoadError thing="staff" onRetry={() => window.location.reload()} />
      </div>
    );
  }
  const dayFormatter = formatter;
  const now = Date.now();

  const act = async (id: string, path: string, init: { readonly method: string; readonly body?: unknown }, onOk: (body: unknown) => void) => {
    setBusyId(id);
    const result = await request(path, init);
    setBusyId(null);
    if (result.kind === "unauthorized") {
      signOut();
      return;
    }
    if (result.kind === "ok") {
      setActionError(null);
      onOk(result.body);
      void load();
      return;
    }
    const status = result.kind === "failed" ? result.status : null;
    if (status === 409 && path.endsWith("/resend")) {
      void load();
      return;
    }
    setActionError(status === 409 ? lastAdminError : genericError);
  };

  const rows = state.rows.map((row) => {
    const isSelf = row.id === session.staffId;
    return (
      <StaffLine
        key={row.id}
        row={row}
        isSelf={isSelf}
        lastSignIn={lastSignInText(row, now, dayFormatter)}
        busy={busyId === row.id}
        confirming={confirmId === row.id}
        onRole={(role) => void act(row.id, `/staff/${row.id}`, { method: "PATCH", body: { role } }, () => undefined)}
        onResend={() => void act(row.id, `/staff/${row.id}/resend`, { method: "POST" }, (body) => {
          const path = parsePath(body);
          if (path !== null) setInvite({ email: row.email, path });
        })}
        onAskRemove={() => setConfirmId(row.id)}
        onCancelRemove={() => setConfirmId(null)}
        onRemove={() => {
          setConfirmId(null);
          void act(row.id, `/staff/${row.id}`, { method: "DELETE" }, () => undefined);
        }}
      />
    );
  });

  const pending = state.rows.filter((row) => row.status === "INVITED").length;
  const countText = `${state.rows.length} ${state.rows.length === 1 ? "person" : "people"}${pending > 0 ? ` - ${pending} invite${pending === 1 ? "" : "s"} pending` : ""}`;

  return (
    <div className="settings-page">
      <SettingsTabs />
      <ListFrame
        thing="staff"
        state={state.list}
        rows={rows}
        onRetry={() => void load()}
        header={<div className="staff-header"><span>Staff</span><span className="muted">{state.list.kind === "ready" || rows.length > 0 ? countText : ""}</span></div>}
        toolbar={
          <>
            <InviteBar onInvited={(next) => { setInvite(next); void load(); }} onUnauthorized={signOut} />
            {invite === null ? null : (
              <div className="staff-invite-link">
                <CopyField id="invite-path" label={`Set-password link for ${invite.email}`} value={invite.path} />
                <p className="notice">No email is sent. Share this link with them yourself.</p>
              </div>
            )}
            {actionError === null ? null : <p className="form-error" role="alert">{actionError}</p>}
            <div className="staff-columns" aria-hidden="true">
              <span>Name</span><span>Role</span><span>Status</span><span>Last sign-in</span><span />
            </div>
          </>
        }
        empty={<p className="list-loading">No staff yet.</p>}
      />
      <div className="staff-hints">
        <div className="staff-hint">
          <p className="staff-hint-title">ADMIN</p>
          <p className="help">Everything STAFF can do, plus Settings, the LINE connection and managing staff.</p>
        </div>
        <div className="staff-hint">
          <p className="staff-hint-title">STAFF</p>
          <p className="help">Dashboard, Protocols, Patients and Apply Protocol. Can't see Settings.</p>
        </div>
      </div>
    </div>
  );
}
