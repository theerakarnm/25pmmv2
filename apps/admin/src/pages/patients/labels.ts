import type { ApplicationStatus, JobStatus, Patient } from "./wire.ts";

export function applicationLabel(status: ApplicationStatus): string {
  switch (status) {
    case "ACTIVE":
      return "Active";
    case "COMPLETED":
      return "Completed";
    case "CANCELLED":
      return "Cancelled";
  }
}

export function jobLabel(status: JobStatus): string {
  switch (status) {
    case "PENDING":
    case "QUEUED":
      return "Pending";
    case "SENT":
      return "Sent";
    case "FAILED":
      return "Failed";
    case "SKIPPED":
      return "Skipped";
  }
}

export function patientStatusLabel(status: Patient["status"]): string {
  return status === "ACTIVE" ? "Active" : "Blocked";
}

// The name shown to staff: the real name when set, otherwise the LINE name (used for avatars and dialog copy).
export function nameForStaff(patient: Patient): string {
  return patient.customName ?? patient.displayName;
}

// Stored media content is an object key; only the file name is shown.
export function fileNameOf(content: string): string {
  const segments = content.split("/");
  return segments[segments.length - 1] ?? content;
}
