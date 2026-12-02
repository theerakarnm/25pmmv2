import { useCallback, useEffect, useRef, useState } from "react";
import type { FormEvent } from "react";
import { NavLink } from "react-router";
import { request } from "../api.ts";
import { LoadError } from "../components/load-error.tsx";
import { StatusBadge } from "../components/status-badge.tsx";
import { useSessionControls } from "../session-provider.tsx";
import "./settings.css";

type Settings = {
  readonly name: string;
  readonly timezone: string;
  readonly lineChannelId: string;
  readonly lineBasicId: string | null;
  readonly lineTokenRejected: boolean;
  readonly webhookUrl: string;
};

type LoadState = { readonly kind: "loading" } | { readonly kind: "error" } | { readonly kind: "signed-out" } | { readonly kind: "ready"; readonly settings: Settings };

const timezones: readonly { readonly id: string; readonly label: string }[] = [
  { id: "Asia/Bangkok", label: "Asia/Bangkok (GMT+7)" },
  { id: "Asia/Singapore", label: "Asia/Singapore (GMT+8)" },
  { id: "Asia/Tokyo", label: "Asia/Tokyo (GMT+9)" },
];

const genericError = "Couldn't save. Nothing was changed.";

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function parseSettings(body: unknown): Settings | null {
  if (!isRecord(body)) return null;
  const { name, timezone, lineChannelId, lineBasicId, lineTokenRejected, webhookUrl } = body;
  if (typeof name !== "string" || typeof timezone !== "string" || typeof lineChannelId !== "string") return null;
  if (typeof webhookUrl !== "string" || typeof lineTokenRejected !== "boolean") return null;
  if (lineBasicId !== null && typeof lineBasicId !== "string") return null;
  return { name, timezone, lineChannelId, lineBasicId, lineTokenRejected, webhookUrl };
}

export function SignedOutNotice() {
  return <p role="status" className="muted">Your session ended. Signing you out…</p>;
}

export function SettingsTabs() {
  return (
    <>
      <div className="settings-head">
        <div className="settings-head-text">
          <h1 className="page-title">Settings</h1>
          <p className="settings-subtitle">Clinic details and the LINE connection.</p>
        </div>
        <span className="pill pill-grey">ADMIN only</span>
      </div>
      <nav className="settings-tabs" aria-label="Settings sections">
        <NavLink to="/settings" end>General</NavLink>
        <NavLink to="/settings/staff" end>Staff</NavLink>
      </nav>
    </>
  );
}

export function CopyField({ id, label, value }: { readonly id: string; readonly label: string; readonly value: string }) {
  const [state, setState] = useState<"idle" | "copied" | "failed">("idle");
  const timer = useRef<number | undefined>(undefined);
  useEffect(() => () => window.clearTimeout(timer.current), []);

  const copy = () => {
    window.clearTimeout(timer.current);
    navigator.clipboard.writeText(value).then(
      () => {
        setState("copied");
        timer.current = window.setTimeout(() => setState("idle"), 2000);
      },
      () => setState("failed"),
    );
  };

  return (
    <div className="field">
      <label htmlFor={id}>{label}</label>
      <div className="settings-inline">
        <input id={id} className="ctl settings-mono settings-readonly" readOnly value={value} />
        <button type="button" className="btn btn-primary btn-sm" onClick={copy}>
          {state === "copied" ? "Copied" : "Copy"}
        </button>
      </div>
      <span role="status" className="help">{state === "copied" ? "Copied to the clipboard." : ""}</span>
      {state === "failed" ? <p className="form-error" role="alert">Couldn't copy. Select the text and copy it yourself.</p> : null}
    </div>
  );
}

type CardProps = { readonly settings: Settings; readonly onSaved: (next: Settings) => void; readonly onUnauthorized: () => void };

function ClinicCard({ settings, onSaved, onUnauthorized }: CardProps) {
  const [name, setName] = useState(settings.name);
  const [timezone, setTimezone] = useState(settings.timezone);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState(false);

  const trimmed = name.trim();
  const changes = {
    ...(trimmed !== settings.name ? { name: trimmed } : {}),
    ...(timezone !== settings.timezone ? { timezone } : {}),
  };
  const changed = Object.keys(changes).length > 0;

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!changed || trimmed === "") return;
    setSaving(true);
    setError(false);
    const result = await request("/settings", { method: "PATCH", body: changes });
    setSaving(false);
    if (result.kind === "unauthorized") {
      onUnauthorized();
      return;
    }
    const next = result.kind === "ok" ? parseSettings(result.body) : null;
    if (next === null) {
      setError(true);
      return;
    }
    setName(next.name);
    setTimezone(next.timezone);
    onSaved(next);
  };

  const cancel = () => {
    setName(settings.name);
    setTimezone(settings.timezone);
    setError(false);
  };

  return (
    <form className="settings-card" aria-labelledby="clinic-heading" onSubmit={submit}>
      <div>
        <h2 id="clinic-heading" className="settings-card-title">Clinic</h2>
        <p className="help">Shown to staff in the app. Patients see the name on your LINE OA instead.</p>
      </div>
      <div className="settings-grid">
        <div className="field">
          <label htmlFor="clinic-name">Clinic name</label>
          <input id="clinic-name" className="ctl" value={name} maxLength={100} onChange={(event) => setName(event.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="clinic-timezone">Timezone</label>
          <select id="clinic-timezone" className="ctl" value={timezone} onChange={(event) => setTimezone(event.target.value)}>
            {timezones.map((zone) => <option key={zone.id} value={zone.id}>{zone.label}</option>)}
          </select>
          <p className="help">Every message time in protocols uses this timezone.</p>
        </div>
      </div>
      {error ? <p className="form-error" role="alert">{genericError}</p> : null}
      <div className="settings-actions">
        <button type="button" className="btn btn-outline btn-sm" onClick={cancel} disabled={!changed || saving}>Cancel</button>
        <button type="submit" className="btn btn-primary" disabled={!changed || trimmed === "" || saving}>
          {saving ? "Saving…" : "Save changes"}
        </button>
      </div>
    </form>
  );
}

function lineErrorText(status: number | null): string {
  if (status === 409) return "That channel ID is already used by another clinic.";
  if (status === 503) return "LINE could not verify these credentials. Check them and try again.";
  return genericError;
}

function LineCard({ settings, onSaved, onUnauthorized }: CardProps) {
  const [channelId, setChannelId] = useState(settings.lineChannelId);
  const [secret, setSecret] = useState("");
  const [token, setToken] = useState("");
  const [revealed, setRevealed] = useState(false);
  const [revealing, setRevealing] = useState(false);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  // Credentials must not outlive the page in memory.
  useEffect(() => () => {
    setSecret("");
    setToken("");
  }, []);

  const connected = settings.lineBasicId !== null && !settings.lineTokenRejected;
  const complete = channelId.trim() !== "" && secret.trim() !== "" && token.trim() !== "";

  const toggleReveal = async () => {
    if (revealed) {
      setSecret("");
      setRevealed(false);
      return;
    }
    setRevealing(true);
    setError(null);
    const result = await request("/settings/reveal-secret", { method: "POST" });
    setRevealing(false);
    if (result.kind === "unauthorized") {
      setSecret("");
      setToken("");
      onUnauthorized();
      return;
    }
    const value = result.kind === "ok" && isRecord(result.body) ? result.body.channelSecret : undefined;
    if (typeof value !== "string") {
      setError("Couldn't show the secret. Try again.");
      return;
    }
    setSecret(value);
    setRevealed(true);
  };

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (!complete) return;
    setSaving(true);
    setError(null);
    const result = await request("/settings/line", {
      method: "PUT",
      body: { lineChannelId: channelId.trim(), lineChannelSecret: secret.trim(), lineChannelToken: token.trim() },
    });
    setSaving(false);
    if (result.kind === "unauthorized") {
      setSecret("");
      setToken("");
      onUnauthorized();
      return;
    }
    if (result.kind !== "ok") {
      setError(lineErrorText(result.kind === "failed" ? result.status : null));
      return;
    }
    const next = parseSettings(result.body);
    if (next === null) {
      setError(genericError);
      return;
    }
    setSecret("");
    setToken("");
    setRevealed(false);
    setChannelId(next.lineChannelId);
    onSaved(next);
  };

  return (
    <form className="settings-card" aria-labelledby="line-heading" onSubmit={submit}>
      <div className="settings-card-head">
        <div>
          <h2 id="line-heading" className="settings-card-title">LINE Official Account</h2>
          <p className="help">Copy these from LINE Developers Console &gt; your channel &gt; Messaging API.</p>
        </div>
        <span className="settings-inline">
          {connected ? <StatusBadge status="Active" label="Connected" /> : <StatusBadge status="Not connected" />}
          {settings.lineBasicId === null ? null : <span className="help">{settings.lineBasicId}</span>}
        </span>
      </div>
      <div className="settings-grid">
        <div className="field">
          <label htmlFor="line-channel-id">Channel ID</label>
          <input id="line-channel-id" className="ctl settings-mono" autoComplete="off" value={channelId} onChange={(event) => setChannelId(event.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="line-channel-secret">Channel secret</label>
          <div className="settings-inline">
            <input
              id="line-channel-secret"
              className="ctl settings-mono"
              type={revealed ? "text" : "password"}
              autoComplete="off"
              value={secret}
              onChange={(event) => setSecret(event.target.value)}
            />
            <button type="button" className="btn btn-outline btn-sm settings-quiet" onClick={toggleReveal} disabled={revealing}>
              {revealed ? "Hide" : "Show"}
            </button>
          </div>
        </div>
      </div>
      <div className="field">
        <label htmlFor="line-channel-token">Channel access token</label>
        <input
          id="line-channel-token"
          className="ctl settings-mono"
          type="password"
          autoComplete="off"
          value={token}
          onChange={(event) => setToken(event.target.value)}
        />
        <p className="help">Use a long-lived token. Saving a new token replaces the old one.</p>
      </div>
      <CopyField id="line-webhook-url" label="Webhook URL" value={settings.webhookUrl} />
      <p className="help">Paste this into LINE Developers &gt; Messaging API &gt; Webhook URL, then turn on "Use webhook". New followers then appear in Patients.</p>
      {error === null ? null : <p className="form-error" role="alert">{error}</p>}
      <div className="settings-actions">
        {complete ? null : <p className="help settings-actions-help">Channel ID, secret and token are all needed to save.</p>}
        <button type="submit" className="btn btn-primary" disabled={!complete || saving}>
          {saving ? "Saving…" : "Save LINE connection"}
        </button>
      </div>
    </form>
  );
}

export function Settings() {
  const { load: reloadSession } = useSessionControls();
  const [state, setState] = useState<LoadState>({ kind: "loading" });

  // Unmounting the cards drops the revealed secret from memory.
  const signOut = useCallback(() => {
    setState({ kind: "signed-out" });
    void reloadSession();
  }, [reloadSession]);

  const load = useCallback(async () => {
    setState({ kind: "loading" });
    const result = await request("/settings");
    if (result.kind === "unauthorized") {
      signOut();
      return;
    }
    const settings = result.kind === "ok" ? parseSettings(result.body) : null;
    setState(settings === null ? { kind: "error" } : { kind: "ready", settings });
  }, [signOut]);

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="settings-page">
      <SettingsTabs />
      {state.kind === "signed-out" ? <SignedOutNotice /> : null}
      {state.kind === "loading" ? <p role="status" className="muted">Loading settings…</p> : null}
      {state.kind === "error" ? <LoadError thing="settings" onRetry={() => void load()} /> : null}
      {state.kind === "ready" ? (
        <div className="settings-body">
          <ClinicCard settings={state.settings} onSaved={(settings) => setState({ kind: "ready", settings })} onUnauthorized={signOut} />
          <LineCard settings={state.settings} onSaved={(settings) => setState({ kind: "ready", settings })} onUnauthorized={signOut} />
        </div>
      ) : null}
    </div>
  );
}
