// Hand-written parsers for the worker shapes in apps/worker/src/api.ts. A body that does not parse is a failed load.
export type PatientStatus = "ACTIVE" | "BLOCKED";
export type JobStatus = "PENDING" | "QUEUED" | "SENT" | "FAILED" | "SKIPPED";
export type ApplicationStatus = "ACTIVE" | "COMPLETED" | "CANCELLED";
export type MessageKind = "TEXT" | "IMAGE" | "VIDEO" | "FLEX";

export type Patient = {
  readonly id: string;
  readonly displayName: string;
  readonly pictureUrl: string | null;
  readonly customName: string | null;
  readonly status: PatientStatus;
  readonly createdAt: number;
};

export type PatientCounts = { readonly all: number; readonly active: number; readonly blocked: number; readonly noRealName: number };

export type PatientsPage = {
  readonly patients: readonly Patient[];
  readonly total: number;
  readonly pageSize: number;
  readonly counts: PatientCounts;
};

export type HistoryMessage = {
  readonly jobId: string;
  readonly scheduledAt: number;
  readonly protocolId: string;
  readonly protocolName: string;
  readonly messageType: MessageKind;
  readonly content: string;
  readonly status: JobStatus;
  readonly lastError: string | null;
};

export type HistoryPage = { readonly items: readonly HistoryMessage[]; readonly nextCursor: string | null };

export type Application = {
  readonly id: string;
  readonly protocolId: string;
  readonly protocolName: string;
  readonly status: ApplicationStatus;
  readonly appliedAt: number;
  readonly expiresAt: number;
  readonly day: number;
  readonly durationDays: number;
  readonly nextSendAt: number | null;
};

export type PatientDetailData = {
  readonly patient: Patient;
  readonly historyCount: number;
  readonly applications: readonly Application[];
  readonly history: HistoryPage;
};

type Row = Record<string, unknown>;

function isRow(value: unknown): value is Row {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isPatientStatus(value: unknown): value is PatientStatus {
  return value === "ACTIVE" || value === "BLOCKED";
}

function isJobStatus(value: unknown): value is JobStatus {
  return value === "PENDING" || value === "QUEUED" || value === "SENT" || value === "FAILED" || value === "SKIPPED";
}

function isApplicationStatus(value: unknown): value is ApplicationStatus {
  return value === "ACTIVE" || value === "COMPLETED" || value === "CANCELLED";
}

function isMessageKind(value: unknown): value is MessageKind {
  return value === "TEXT" || value === "IMAGE" || value === "VIDEO" || value === "FLEX";
}

function isNumber(value: unknown): value is number {
  return typeof value === "number" && Number.isFinite(value);
}

function isStringOrNull(value: unknown): value is string | null {
  return value === null || typeof value === "string";
}

function isNumberOrNull(value: unknown): value is number | null {
  return value === null || isNumber(value);
}

function parseList<T>(value: unknown, parseItem: (item: unknown) => T | null): readonly T[] | null {
  if (!Array.isArray(value)) return null;
  const items: T[] = [];
  for (const entry of value) {
    const item = parseItem(entry);
    if (item === null) return null;
    items.push(item);
  }
  return items;
}

export function parsePatient(value: unknown): Patient | null {
  if (!isRow(value)) return null;
  const { id, displayName, pictureUrl, customName, status, createdAt } = value;
  if (typeof id !== "string" || typeof displayName !== "string" || !isStringOrNull(pictureUrl)) return null;
  if (!isStringOrNull(customName) || !isPatientStatus(status) || !isNumber(createdAt)) return null;
  return { id, displayName, pictureUrl, customName, status, createdAt };
}

function parseCounts(value: unknown): PatientCounts | null {
  if (!isRow(value)) return null;
  const { all, active, blocked, noRealName } = value;
  if (!isNumber(all) || !isNumber(active) || !isNumber(blocked) || !isNumber(noRealName)) return null;
  return { all, active, blocked, noRealName };
}

export function parsePatientsPage(body: unknown): PatientsPage | null {
  if (!isRow(body)) return null;
  const patients = parseList(body.patients, parsePatient);
  const counts = parseCounts(body.counts);
  const { total, pageSize } = body;
  if (patients === null || counts === null || !isNumber(total) || !isNumber(pageSize) || pageSize < 1) return null;
  return { patients, total, pageSize, counts };
}

function parseMessage(value: unknown): HistoryMessage | null {
  if (!isRow(value)) return null;
  const { jobId, scheduledAt, protocolId, protocolName, messageType, content, status, lastError } = value;
  if (typeof jobId !== "string" || !isNumber(scheduledAt) || typeof protocolId !== "string" || typeof protocolName !== "string") return null;
  if (!isMessageKind(messageType) || typeof content !== "string" || !isJobStatus(status) || !isStringOrNull(lastError)) return null;
  return { jobId, scheduledAt, protocolId, protocolName, messageType, content, status, lastError };
}

export function parseHistoryPage(body: unknown): HistoryPage | null {
  if (!isRow(body)) return null;
  const items = parseList(body.items, parseMessage);
  if (items === null || !isStringOrNull(body.nextCursor)) return null;
  return { items, nextCursor: body.nextCursor };
}

function parseApplication(value: unknown): Application | null {
  if (!isRow(value)) return null;
  const { id, protocolId, protocolName, status, appliedAt, expiresAt, day, durationDays, nextSendAt } = value;
  if (typeof id !== "string" || typeof protocolId !== "string" || typeof protocolName !== "string" || !isApplicationStatus(status)) return null;
  if (!isNumber(appliedAt) || !isNumber(expiresAt) || !isNumber(day) || !isNumber(durationDays) || !isNumberOrNull(nextSendAt)) return null;
  return { id, protocolId, protocolName, status, appliedAt, expiresAt, day, durationDays, nextSendAt };
}

export function parsePatientDetail(body: unknown): PatientDetailData | null {
  if (!isRow(body)) return null;
  const patient = parsePatient(body.patient);
  const applications = parseList(body.applications, parseApplication);
  const history = parseHistoryPage(body.history);
  if (patient === null || applications === null || history === null || !isNumber(body.historyCount)) return null;
  return { patient, historyCount: body.historyCount, applications, history };
}

export function realNameOf(patient: Patient): string | null {
  return patient.customName;
}

export function appendUnique<T>(current: readonly T[], incoming: readonly T[], idOf: (item: T) => string): readonly T[] {
  const seen = new Set(current.map(idOf));
  return [...current, ...incoming.filter((item) => !seen.has(idOf(item)))];
}
