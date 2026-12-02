import { useEffect, useState, type ReactNode } from "react";
import { Link, useOutletContext } from "react-router";
import { CalendarDays, Inbox } from "lucide-react";
import { request } from "../api.ts";
import { LoadError } from "../components/load-error.tsx";
import { ListFrame, type ListState } from "../components/list-frame.tsx";
import { MessageTypeIcon, type MessageType } from "../components/message-type-icon.tsx";
import { StatusBadge } from "../components/status-badge.tsx";
import { useSessionControls } from "../session-provider.tsx";
import type { Session } from "../session.ts";
import "./dashboard.css";

type JobStatus = "PENDING" | "QUEUED" | "SENT" | "FAILED" | "SKIPPED";

type Job = {
  readonly jobId: string;
  readonly scheduledAt: number;
  readonly sentAt: number | null;
  readonly protocolName: string;
  readonly messageType: MessageType;
  readonly content: string;
  readonly status: JobStatus;
  readonly lastError: string | null;
  readonly patientId: string;
  readonly displayName: string;
  readonly customName: string | null;
};

type Completed = {
  readonly applicationId: string;
  readonly patientId: string;
  readonly displayName: string;
  readonly customName: string | null;
  readonly protocolName: string;
  readonly expiresAt: number;
};

type Dashboard = {
  readonly activePatients: number;
  readonly activePatientsWithoutName: number;
  readonly protocolsInUse: number;
  readonly activeApplications: number;
  readonly today: { readonly sent: number; readonly pending: number; readonly failed: number; readonly total: number };
  readonly successRate7d: { readonly rate: number | null; readonly sent: number; readonly failed: number };
  readonly upcoming: readonly Job[];
  readonly sent: readonly Job[];
  readonly failed: readonly Job[];
  readonly recentCompleted: readonly Completed[];
  readonly lineTokenRejected: boolean;
};

type Tab = "upcoming" | "sent" | "failed";
type Load = { readonly data: Dashboard | null; readonly status: "loading" | "ok" | "failed" };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null;
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isNullable<T>(value: unknown, guard: (item: unknown) => item is T): value is T | null {
  return value === null || guard(value);
}

function isString(value: unknown): value is string {
  return typeof value === "string";
}

function isMessageType(value: unknown): value is MessageType {
  return value === "TEXT" || value === "IMAGE" || value === "VIDEO" || value === "FLEX";
}

function isJobStatus(value: unknown): value is JobStatus {
  return value === "PENDING" || value === "QUEUED" || value === "SENT" || value === "FAILED" || value === "SKIPPED";
}

function isJob(value: unknown): value is Job {
  if (!isRecord(value)) return false;
  return (
    isString(value["jobId"]) &&
    isNumber(value["scheduledAt"]) &&
    isNullable(value["sentAt"], isNumber) &&
    isString(value["protocolName"]) &&
    isMessageType(value["messageType"]) &&
    isString(value["content"]) &&
    isJobStatus(value["status"]) &&
    isNullable(value["lastError"], isString) &&
    isString(value["patientId"]) &&
    isString(value["displayName"]) &&
    isNullable(value["customName"], isString)
  );
}

function isCompleted(value: unknown): value is Completed {
  if (!isRecord(value)) return false;
  return (
    isString(value["applicationId"]) &&
    isString(value["patientId"]) &&
    isString(value["displayName"]) &&
    isNullable(value["customName"], isString) &&
    isString(value["protocolName"]) &&
    isNumber(value["expiresAt"])
  );
}

function isArrayOf<T>(value: unknown, guard: (item: unknown) => item is T): value is readonly T[] {
  return Array.isArray(value) && value.every(guard);
}

function isToday(value: unknown): value is Dashboard["today"] {
  return isRecord(value) && isNumber(value["sent"]) && isNumber(value["pending"]) && isNumber(value["failed"]) && isNumber(value["total"]);
}

function isRate(value: unknown): value is Dashboard["successRate7d"] {
  return isRecord(value) && isNullable(value["rate"], isNumber) && isNumber(value["sent"]) && isNumber(value["failed"]);
}

// Mirrors DashboardResponse in apps/worker/src/api.ts.
export function parseDashboard(body: unknown): Dashboard | null {
  if (!isRecord(body)) return null;
  const { activePatients, activePatientsWithoutName, protocolsInUse, activeApplications, today, successRate7d } = body;
  const { upcoming, sent, failed, recentCompleted, lineTokenRejected } = body;
  if (
    !isNumber(activePatients) ||
    !isNumber(activePatientsWithoutName) ||
    !isNumber(protocolsInUse) ||
    !isNumber(activeApplications) ||
    !isToday(today) ||
    !isRate(successRate7d) ||
    !isArrayOf(upcoming, isJob) ||
    !isArrayOf(sent, isJob) ||
    !isArrayOf(failed, isJob) ||
    !isArrayOf(recentCompleted, isCompleted) ||
    typeof lineTokenRejected !== "boolean"
  ) {
    return null;
  }
  return { activePatients, activePatientsWithoutName, protocolsInUse, activeApplications, today, successRate7d, upcoming, sent, failed, recentCompleted, lineTokenRejected };
}

type Clock = {
  readonly dateKey: (ms: number) => string;
  readonly time: (ms: number) => string;
  readonly longDate: (ms: number) => string;
  readonly shortDate: (ms: number) => string;
};

function partsOf(format: Intl.DateTimeFormat, ms: number): Readonly<Record<string, string>> {
  return Object.fromEntries(format.formatToParts(ms).map((part) => [part.type, part.value]));
}

// An unknown zone makes Intl throw RangeError; the caller shows the load error instead.
function makeClock(timeZone: string): Clock | null {
  try {
    const keyFormat = new Intl.DateTimeFormat("en-US", { timeZone, year: "numeric", month: "2-digit", day: "2-digit" });
    const timeFormat = new Intl.DateTimeFormat("en-GB", { timeZone, hour: "2-digit", minute: "2-digit", hourCycle: "h23" });
    const longFormat = new Intl.DateTimeFormat("en-GB", { timeZone, weekday: "long", day: "numeric", month: "long", year: "numeric" });
    const shortFormat = new Intl.DateTimeFormat("en-GB", { timeZone, day: "numeric", month: "short" });
    return {
      dateKey: (ms) => {
        const { year, month, day } = partsOf(keyFormat, ms);
        return `${year}-${month}-${day}`;
      },
      time: (ms) => {
        const { hour, minute } = partsOf(timeFormat, ms);
        return `${hour}:${minute}`;
      },
      longDate: (ms) => {
        const { weekday, day, month, year } = partsOf(longFormat, ms);
        return `${weekday}, ${day} ${month} ${year}`;
      },
      shortDate: (ms) => {
        const { day, month } = partsOf(shortFormat, ms);
        return `${day} ${month}`;
      },
    };
  } catch (error) {
    if (error instanceof RangeError) return null;
    throw error;
  }
}

function previousDateKey(dateKey: string): string {
  const day = new Date(`${dateKey}T00:00:00Z`);
  day.setUTCDate(day.getUTCDate() - 1);
  return day.toISOString().slice(0, 10);
}

function dayLabel(clock: Clock, ms: number, now: number): string {
  const key = clock.dateKey(ms);
  const today = clock.dateKey(now);
  if (key === today) return "Today";
  return key === previousDateKey(today) ? "Yesterday" : clock.shortDate(ms);
}

function patientName(person: { readonly customName: string | null; readonly displayName: string }): string {
  return person.customName ?? person.displayName;
}

function fileName(url: string): string {
  const segment = url.slice(url.lastIndexOf("/") + 1);
  try {
    return decodeURIComponent(segment);
  } catch {
    return segment;
  }
}

function messageText(job: Pick<Job, "messageType" | "content">): string {
  return job.messageType === "IMAGE" || job.messageType === "VIDEO" ? fileName(job.content) : job.content;
}

function jobTime(job: Pick<Job, "status" | "scheduledAt" | "sentAt">): number {
  return job.status === "SENT" && job.sentAt !== null ? job.sentAt : job.scheduledAt;
}

function statusBadge(status: JobStatus): ReactNode {
  if (status === "QUEUED") return <StatusBadge status="QUEUED" label="Pending" />;
  const label = { SENT: "Sent", FAILED: "Failed", SKIPPED: "Skipped", PENDING: "Pending" }[status];
  return <StatusBadge status={label} />;
}

function plural(count: number, one: string, many: string): string {
  return count === 1 ? one : many;
}

function formatRate(rate: number): string {
  return new Intl.NumberFormat("en-US", { style: "percent", minimumFractionDigits: 1, maximumFractionDigits: 1 }).format(rate);
}

function isEmptyDashboard(data: Dashboard): boolean {
  const { today } = data;
  const counts = [today.total, today.sent, today.pending, today.failed, data.activePatients, data.protocolsInUse];
  const lists = [data.upcoming, data.sent, data.failed, data.recentCompleted];
  return counts.every((count) => count === 0) && lists.every((list) => list.length === 0);
}

function LineBanner({ role }: { readonly role: Session["role"] }) {
  return (
    <div className="dash-banner" role="alert">
      <div className="dash-banner-text">
        <strong>Not connected</strong>
        <span>LINE rejected the channel access token. Messages can't be sent until it's fixed. Paste a new token in Settings &gt; LINE Official Account.</span>
      </div>
      {role === "ADMIN" ? (
        <Link to="/settings" className="btn btn-outline">
          Open Settings
        </Link>
      ) : null}
    </div>
  );
}

function FailedBanner({ failed }: { readonly failed: number }) {
  return (
    <div className="dash-banner dash-banner-attention" role="alert">
      <div className="dash-banner-text">
        <strong>Needs attention: {failed} {plural(failed, "message", "messages")} failed today</strong>
      </div>
      <a href="#failed" className="btn btn-outline">
        Review failed messages
      </a>
    </div>
  );
}

function StatCard({ label, value, children }: { readonly label: string; readonly value: string; readonly children: ReactNode }) {
  return (
    <div className="dash-card">
      <span className="dash-card-label">{label}</span>
      <span className="dash-card-value">{value}</span>
      <span className="dash-card-line">{children}</span>
    </div>
  );
}

function Cards({ data }: { readonly data: Dashboard }) {
  const { today, successRate7d: rate } = data;
  return (
    <div className="dash-cards">
      <StatCard label="Total Patients" value={String(data.activePatients)}>
        <Link to="/patients">{data.activePatientsWithoutName} still need a real name</Link>
      </StatCard>
      <StatCard label="Active Protocols" value={String(data.protocolsInUse)}>
        Applied to {data.activeApplications} {plural(data.activeApplications, "patient", "patients")}
      </StatCard>
      <StatCard label="Jobs Today" value={String(today.total)}>
        <span className="dash-counts">
          <span className="dash-count"><span className="dash-dot dash-dot-green" aria-hidden="true" />{today.sent} sent</span>
          <span className="dash-count"><span className="dash-dot dash-dot-blue" aria-hidden="true" />{today.pending} pending</span>
          <a href="#failed" className="dash-count"><span className="dash-dot dash-dot-red" aria-hidden="true" />{today.failed} failed</a>
        </span>
      </StatCard>
      <StatCard label="Success Rate (7 days)" value={rate.rate === null ? "-" : formatRate(rate.rate)}>
        {rate.rate === null ? "No delivered messages yet" : `${rate.sent} of ${rate.sent + rate.failed} delivered`}
      </StatCard>
    </div>
  );
}

function JobRow({ job, clock }: { readonly job: Job; readonly clock: Clock }) {
  const patientPath = `/patients/${job.patientId}`;
  return (
    <div className="dash-row">
      <span className="dash-time">{clock.time(jobTime(job))}</span>
      <div className="dash-row-main">
        <Link to={patientPath} className="dash-patient">{patientName(job)}</Link>
        <span className="dash-protocol">{job.protocolName}</span>
        <span className="dash-message">
          <MessageTypeIcon type={job.messageType} />
          <span className="dash-message-text">{messageText(job)}</span>
        </span>
        {job.status === "FAILED" ? (
          <span className="dash-failure">
            {job.lastError === null ? null : <span className="dash-error-text">{job.lastError}</span>}
            <Link to={patientPath}>Open patient</Link>
          </span>
        ) : null}
      </div>
      <span className="dash-status">{statusBadge(job.status)}</span>
    </div>
  );
}

function ColumnLabels() {
  return (
    <div className="dash-row dash-row-labels" aria-hidden="true">
      <span>Time</span>
      <span className="dash-labels-main"><span>Patient</span><span>Protocol</span><span>Message</span></span>
      <span>Status</span>
    </div>
  );
}

const tabLabels: Readonly<Record<Tab, string>> = { upcoming: "Upcoming", sent: "Sent", failed: "Failed" };
const tabs: readonly Tab[] = ["upcoming", "sent", "failed"];

function TabBar({ active, counts, onSelect }: { readonly active: Tab; readonly counts: Readonly<Record<Tab, number>>; readonly onSelect: (tab: Tab) => void }) {
  return (
    <div className="dash-tabs">
      {tabs.map((tab) => (
        <button key={tab} type="button" className="dash-tab" aria-pressed={active === tab} onClick={() => onSelect(tab)}>
          {tabLabels[tab]} <span className="dash-tab-count">{counts[tab]}</span>
        </button>
      ))}
    </div>
  );
}

function ListHeader({ data, clock }: { readonly data: Dashboard; readonly clock: Clock }) {
  const next = data.upcoming[0];
  return (
    <div className="dash-list-head">
      <h2>Today's upcoming messages</h2>
      <span>
        {data.today.pending} still to send
        {next === undefined ? "" : ` - next at ${clock.time(next.scheduledAt)}`}
      </span>
    </div>
  );
}

function RecentActivity({ data, clock, now }: { readonly data: Dashboard; readonly clock: Clock; readonly now: number }) {
  return (
    <section className="dash-recent">
      <h2>Recent activity</h2>
      {data.failed.length === 0 ? null : (
        <div id="failed" className="dash-failed-panel">
          <h3>Failed messages ({data.failed.length})</h3>
          <ul className="dash-plain-list">
            {data.failed.map((job) => (
              <li key={job.jobId} className="dash-failed-item">
                <div className="dash-failed-top">
                  <Link to={`/patients/${job.patientId}`} className="dash-patient">{patientName(job)}</Link>
                  <StatusBadge status="Failed" />
                </div>
                <span className="dash-protocol">{clock.time(job.scheduledAt)} - {job.protocolName}</span>
                {job.lastError === null ? null : <span className="dash-error-text">{job.lastError}</span>}
                <Link to={`/patients/${job.patientId}`}>Open patient</Link>
              </li>
            ))}
          </ul>
        </div>
      )}
      <h3>Completed protocols</h3>
      {data.recentCompleted.length === 0 ? (
        <p className="muted">No protocols completed recently.</p>
      ) : (
        <ul className="dash-plain-list">
          {data.recentCompleted.map((item) => (
            <li key={item.applicationId} className="dash-completed-item">
              <div>
                <Link to={`/patients/${item.patientId}`} className="dash-patient">{patientName(item)}</Link>
                <span className="dash-protocol">{item.protocolName} - {dayLabel(clock, item.expiresAt, now)}</span>
              </div>
              <StatusBadge status="Completed" />
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

function EmptyAll() {
  return (
    <div className="state-panel">
      <span className="dash-empty-icon" aria-hidden="true"><Inbox size={26} /></span>
      <h2>Nothing to show yet</h2>
      <p>Patients, protocols and messages will appear here once they exist.</p>
    </div>
  );
}

// Error shows the frame's own banner over shown rows, or its LoadError when nothing ever loaded.
function listStateOf(load: Load, shownRows: number): ListState {
  if (load.status === "loading") return { kind: "loading" };
  return load.status === "failed" && (load.data === null || shownRows > 0) ? { kind: "error" } : { kind: "ready" };
}

function Body({ session, clock, load, onRetry }: { readonly session: Session; readonly clock: Clock; readonly load: Load; readonly onRetry: () => void }) {
  const [tab, setTab] = useState<Tab>("upcoming");
  const now = Date.now();
  const { data } = load;
  const rows = data === null ? [] : data[tab];
  const counts = data === null ? { upcoming: 0, sent: 0, failed: 0 } : { upcoming: data.today.pending, sent: data.today.sent, failed: data.today.failed };
  const reloadFailedSilently = load.status === "failed" && data !== null && rows.length === 0;

  return (
    <>
      <div className="dash-head">
        <div>
          <h1 className="page-title">Dashboard</h1>
          <p className="muted dash-sub">Overview of today's follow-up messages and patients.</p>
        </div>
        <span className="dash-date"><CalendarDays size={16} aria-hidden="true" />{clock.longDate(now)}</span>
      </div>
      {data?.lineTokenRejected === true ? <LineBanner role={session.role} /> : null}
      {data !== null && data.today.failed > 0 ? <FailedBanner failed={data.today.failed} /> : null}
      {data === null ? null : <Cards data={data} />}
      {reloadFailedSilently ? (
        <div className="list-banner dash-reload-banner" role="alert">
          <span>Couldn't load the dashboard. Showing what was loaded before. Nothing was changed.</span>
          <button type="button" className="btn btn-outline btn-sm" onClick={onRetry}>Try again</button>
        </div>
      ) : null}
      {data !== null && load.status === "ok" && isEmptyDashboard(data) ? (
        <EmptyAll />
      ) : (
        <div className="dash-main">
          <ListFrame
            thing="the dashboard"
            state={listStateOf(load, rows.length)}
            header={data === null ? <h2>Today's upcoming messages</h2> : <ListHeader data={data} clock={clock} />}
            toolbar={<TabBar active={tab} counts={counts} onSelect={setTab} />}
            empty={<p className="dash-empty">No messages here today.</p>}
            onRetry={onRetry}
            rows={[...(rows.length > 0 ? [<ColumnLabels key="labels" />] : []), ...rows.map((job) => <JobRow key={job.jobId} job={job} clock={clock} />)]}
          />
          {data === null ? null : <RecentActivity data={data} clock={clock} now={now} />}
        </div>
      )}
    </>
  );
}

export function Dashboard() {
  const session = useOutletContext<Session>();
  const { load: reloadSession } = useSessionControls();
  const [load, setLoad] = useState<Load>({ data: null, status: "loading" });
  const [attempt, setAttempt] = useState(0);
  const clock = session.timezone === undefined ? null : makeClock(session.timezone);
  const canFetch = clock !== null;
  const [signedOut, setSignedOut] = useState(false);

  useEffect(() => {
    if (!canFetch) return;
    let cancelled = false;
    setLoad((previous) => ({ data: previous.data, status: "loading" }));
    void request("/dashboard").then((result) => {
      if (cancelled) return;
      if (result.kind === "unauthorized") {
        setSignedOut(true);
        void reloadSession();
        return;
      }
      const data = result.kind === "ok" ? parseDashboard(result.body) : null;
      setLoad((previous) => (data === null ? { data: previous.data, status: "failed" } : { data, status: "ok" }));
    });
    return () => {
      cancelled = true;
    };
  }, [attempt, canFetch, reloadSession]);

  if (clock === null) {
    return (
      <>
        <h1 className="page-title">Dashboard</h1>
        <section className="list-frame dash-gap"><LoadError thing="the dashboard" onRetry={() => void reloadSession()} /></section>
      </>
    );
  }
  if (signedOut) return null;
  return <Body session={session} clock={clock} load={load} onRetry={() => setAttempt((count) => count + 1)} />;
}
