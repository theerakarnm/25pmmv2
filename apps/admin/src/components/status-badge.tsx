export type StatusTone = "green" | "blue" | "red" | "grey" | "violet" | "amber";

// Words from Messages, Protocol on a patient, Patient and Staff in the States design. QUEUED reads as Pending.
const toneByStatus: Readonly<Record<string, StatusTone>> = {
  Sent: "green",
  Active: "green",
  ACTIVE: "green",
  Pending: "blue",
  QUEUED: "blue",
  Failed: "red",
  BLOCKED: "red",
  "Not connected": "red",
  Skipped: "grey",
  Cancelled: "grey",
  Completed: "violet",
  Invited: "amber",
};

function toneOf(status: string): StatusTone | undefined {
  return toneByStatus[status];
}

export function StatusBadge({ status, label }: { readonly status: string; readonly label?: string }) {
  const tone = toneOf(status) ?? "grey";
  return (
    <span className={`pill pill-${tone}`}>
      <span className="dot" aria-hidden="true" />
      {label ?? status}
    </span>
  );
}
