import { ArrowLeft, CalendarPlus } from "lucide-react";
import { Link } from "react-router";
import { StatusBadge } from "../../components/status-badge.tsx";
import { formatDate } from "./clinic-time.ts";
import { nameForStaff, patientStatusLabel } from "./labels.ts";
import { Avatar } from "./ui.tsx";
import type { Patient } from "./wire.ts";

type Props = {
  readonly patient: Patient;
  readonly zone: string;
  readonly protocolCount: number;
  readonly historyCount: number;
  readonly current: "protocols" | "history";
};

export function BackToPatients() {
  return (
    <Link to="/patients" className="pt-back">
      <ArrowLeft size={16} aria-hidden="true" />
      Patients
    </Link>
  );
}

export function PatientHeader({ patient, zone, protocolCount, historyCount, current }: Props) {
  return (
    <>
      <BackToPatients />
      <section className="pt-card pt-header">
        <div className="pt-header-who">
          <Avatar name={nameForStaff(patient)} size="large" />
          <div className="pt-header-text">
            <h1 className={patient.customName === null ? "pt-title pt-title-unset" : "pt-title"}>{patient.customName ?? "No real name yet"}</h1>
            <span className="pt-sub">LINE name: {patient.displayName}</span>
            <div className="pt-header-meta">
              <StatusBadge status={patient.status} label={patientStatusLabel(patient.status)} />
              <span className="pt-num pt-sub">Joined {formatDate(patient.createdAt, zone)}</span>
            </div>
          </div>
        </div>
        <Link to="/apply" className="btn btn-primary">
          <CalendarPlus size={18} aria-hidden="true" />
          Apply protocol
        </Link>
      </section>
      <nav className="pt-tabs" aria-label="Patient sections">
        <Link to={`/patients/${encodeURIComponent(patient.id)}`} aria-current={current === "protocols" ? "page" : undefined}>
          Protocols<span className="pt-num">{protocolCount}</span>
        </Link>
        <Link to={`/patients/${encodeURIComponent(patient.id)}/history`} aria-current={current === "history" ? "page" : undefined}>
          Message History<span className="pt-num">{historyCount}</span>
        </Link>
      </nav>
    </>
  );
}
