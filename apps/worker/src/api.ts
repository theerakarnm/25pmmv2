import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiMiddleware, HttpApiSchema, HttpApiSecurity } from "@effect/platform";
import { Context, ParseResult, Schema } from "effect";
import { appliedProtocolStatuses, jobStatuses, messageTypes, patientStatuses, repeatTypes, repeatUntils, staffRoles, staffStatuses, timezones } from "@25pmm/db/schema";
import {
  CannotChangeSelf,
  ChannelIdTaken,
  DatabaseUnavailable,
  EmailTaken,
  Forbidden,
  InvalidInviteToken,
  InvalidProtocol,
  InvalidUpload,
  LastAdmin,
  InvalidExpiry,
  InvalidWebhookBody,
  ApplicationCancelled,
  ApplicationChanged,
  ApplicationNotFound,
  LengthRequired,
  LineUnavailable,
  NothingToSend,
  PayloadTooLarge,
  PatientNotFound,
  ProtocolChanged,
  ProtocolNotFound,
  QueueUnavailable,
  StaffAlreadyActive,
  StaffNotFound,
  StorageUnavailable,
  TooManySends,
  Unauthorized,
  UnsupportedMediaType,
} from "./errors.ts";

export const SESSION_COOKIE = "__Host-sid";

// Messages are fixed so a decode failure never repeats what the client sent.
const invalid = (field: string) => ({ message: () => `${field} is invalid` });

export const SignInPayload = Schema.Struct({
  email: Schema.String.annotations(invalid("email")),
  password: Schema.Redacted(Schema.String.annotations(invalid("password"))),
}).annotations(invalid("body"));

const CLINIC_NAME_MAX_LENGTH = 100;
const CHANNEL_ID_MAX_LENGTH = 64;
const CHANNEL_SECRET_MAX_LENGTH = 128;
const CHANNEL_TOKEN_MAX_LENGTH = 512;

const ClinicName = Schema.Trim.pipe(Schema.minLength(1), Schema.maxLength(CLINIC_NAME_MAX_LENGTH)).annotations(invalid("name"));
const Timezone = Schema.Literal(...timezones).annotations(invalid("timezone"));
const ChannelId = Schema.String.pipe(Schema.minLength(1), Schema.maxLength(CHANNEL_ID_MAX_LENGTH)).annotations(invalid("lineChannelId"));
const ChannelSecret = Schema.Redacted(
  Schema.String.annotations(invalid("lineChannelSecret")).pipe(Schema.minLength(1), Schema.maxLength(CHANNEL_SECRET_MAX_LENGTH)).annotations(invalid("lineChannelSecret")),
);
const ChannelToken = Schema.Redacted(
  Schema.String.annotations(invalid("lineChannelToken")).pipe(Schema.minLength(1), Schema.maxLength(CHANNEL_TOKEN_MAX_LENGTH)).annotations(invalid("lineChannelToken")),
);

export const CreateOrganizationPayload = Schema.Struct({
  name: ClinicName,
  lineChannelId: ChannelId,
  lineChannelSecret: ChannelSecret,
  lineChannelToken: ChannelToken,
  timezone: Timezone,
}).annotations(invalid("body"));

export const UpdateSettingsPayload = Schema.Struct({
  name: Schema.optional(ClinicName),
  timezone: Schema.optional(Timezone),
})
  .pipe(Schema.filter((payload) => payload.name !== undefined || payload.timezone !== undefined))
  .annotations(invalid("body"));

export const ReplaceLinePayload = Schema.Struct({
  lineChannelId: ChannelId,
  lineChannelSecret: ChannelSecret,
  lineChannelToken: ChannelToken,
}).annotations(invalid("body"));

const STAFF_NAME_MAX_LENGTH = 100;
const EMAIL_MAX_LENGTH = 254;

// Each check carries the fixed message because a nested failure otherwise reports the rejected value.
const StaffName = Schema.Trim.pipe(Schema.minLength(1, invalid("name")), Schema.maxLength(STAFF_NAME_MAX_LENGTH, invalid("name"))).annotations(invalid("name"));
const StaffRole = Schema.Union(Schema.Literal("ADMIN").annotations(invalid("role")), Schema.Literal("STAFF").annotations(invalid("role"))).annotations(invalid("role"));
// Stored exactly as sent: sign-in matches exactly, so folding case here would split accounts.
const StaffEmail = Schema.String.pipe(Schema.pattern(/^[^\s@]+@[^\s@]+$/, invalid("email")), Schema.maxLength(EMAIL_MAX_LENGTH, invalid("email"))).annotations(invalid("email"));

export const InviteStaffPayload = Schema.Struct({ email: StaffEmail, name: StaffName, role: StaffRole }).annotations(invalid("body"));

const INVITE_TOKEN_LENGTH = 43;
const PASSWORD_MIN_LENGTH = 8;
const PASSWORD_MAX_LENGTH = 128;

const InviteToken = Schema.String.pipe(
  Schema.length(INVITE_TOKEN_LENGTH, invalid("token")),
  Schema.pattern(/^[A-Za-z0-9_-]+$/, invalid("token")),
).annotations(invalid("token"));
const NewPassword = Schema.Redacted(
  Schema.String.pipe(Schema.minLength(PASSWORD_MIN_LENGTH, invalid("password")), Schema.maxLength(PASSWORD_MAX_LENGTH, invalid("password"))).annotations(invalid("password")),
);

export const ChangeRolePayload = Schema.Struct({ role: StaffRole }).annotations(invalid("body"));

const StaffIdPath = Schema.Struct({ id: Schema.String });

export const SetPasswordPayload = Schema.Struct({ token: InviteToken, password: NewPassword }).annotations(invalid("body"));

export const StaffListItem = Schema.Struct({
  id: Schema.String,
  email: Schema.String,
  name: Schema.String,
  role: Schema.Literal(...staffRoles),
  status: Schema.Literal(...staffStatuses),
  lastSignIn: Schema.NullOr(Schema.Number),
  createdAt: Schema.Number,
});

export const SettingsResponse = Schema.Struct({
  name: Schema.String,
  timezone: Schema.Literal(...timezones),
  lineChannelId: Schema.String,
  lineBasicId: Schema.NullOr(Schema.String),
  lineTokenRejected: Schema.Boolean,
  webhookUrl: Schema.String,
});

export const EventMessage = Schema.Struct({ organizationId: Schema.String, lineEventId: Schema.String });
export type EventMessage = Schema.Schema.Type<typeof EventMessage>;

const PATIENT_SEARCH_MAX_LENGTH = 100;
const PATIENT_NAME_MAX_LENGTH = 100;
const PAGE_MAX = 100_000;
const PAGE_SIZE_MAX = 100;

export const patientFilters = ["all", "active", "blocked", "noRealName"] as const;
export type PatientFilter = (typeof patientFilters)[number];

const boundedInt = (field: string, min: number, max: number) =>
  Schema.NumberFromString.pipe(Schema.int(invalid(field)), Schema.between(min, max, invalid(field))).annotations(invalid(field));

export const PatientsQuery = Schema.Struct({
  search: Schema.optional(Schema.Trim.pipe(Schema.maxLength(PATIENT_SEARCH_MAX_LENGTH, invalid("search"))).annotations(invalid("search"))),
  filter: Schema.optionalWith(Schema.Literal(...patientFilters).annotations(invalid("filter")), { default: () => "all" }),
  page: Schema.optionalWith(boundedInt("page", 1, PAGE_MAX), { default: () => 1 }),
  pageSize: Schema.optionalWith(boundedInt("pageSize", 1, PAGE_SIZE_MAX), { default: () => 20 }),
}).annotations(invalid("query"));

const CustomName = Schema.NullOr(Schema.Trim.pipe(Schema.maxLength(PATIENT_NAME_MAX_LENGTH, invalid("customName"))).annotations(invalid("customName")));

/** An empty name clears the real name, so the stored value is never an empty string. */
export const UpdatePatientPayload = Schema.Struct({
  customName: Schema.transform(CustomName, Schema.NullOr(Schema.String), {
    strict: true,
    decode: (name) => (name === "" ? null : name),
    encode: (name) => name,
  }),
}).annotations(invalid("body"));

const PatientIdPath = Schema.Struct({ id: Schema.String });

export const PatientListItem = Schema.Struct({
  id: Schema.String,
  displayName: Schema.String,
  pictureUrl: Schema.NullOr(Schema.String),
  customName: Schema.NullOr(Schema.String),
  status: Schema.Literal(...patientStatuses),
  createdAt: Schema.Number,
});

export const PatientsResponse = Schema.Struct({
  patients: Schema.Array(PatientListItem),
  total: Schema.Number,
  page: Schema.Number,
  pageSize: Schema.Number,
  counts: Schema.Struct({ all: Schema.Number, active: Schema.Number, blocked: Schema.Number, noRealName: Schema.Number }),
});

export const MeResponse = Schema.Struct({
  clinicName: Schema.String,
  staffName: Schema.String,
  role: Schema.Literal(...staffRoles),
  staffId: Schema.String,
  timezone: Schema.Literal(...timezones),
});

export type CurrentStaffValue = {
  readonly staffId: string;
  readonly organizationId: string;
  readonly staffName: string;
  readonly clinicName: string;
  readonly timezone: (typeof timezones)[number];
  readonly role: (typeof staffRoles)[number];
};

export class CurrentStaff extends Context.Tag("25pmm/CurrentStaff")<CurrentStaff, CurrentStaffValue>() {}

export const sessionSecurity = HttpApiSecurity.apiKey({ in: "cookie", key: SESSION_COOKIE });

export class Authentication extends HttpApiMiddleware.Tag<Authentication>()("Authentication", {
  failure: Schema.Union(Unauthorized, DatabaseUnavailable),
  provides: CurrentStaff,
  security: { session: sessionSecurity },
}) {}

export class AdminAuthentication extends HttpApiMiddleware.Tag<AdminAuthentication>()("AdminAuthentication", {
  failure: Schema.Union(Unauthorized, Forbidden, DatabaseUnavailable),
  provides: CurrentStaff,
  security: { session: sessionSecurity },
}) {}

export class BootstrapAuthentication extends HttpApiMiddleware.Tag<BootstrapAuthentication>()("BootstrapAuthentication", {
  failure: Unauthorized,
  security: { bearer: HttpApiSecurity.bearer },
}) {}

export class AuthGroup extends HttpApiGroup.make("auth")
  .add(
    HttpApiEndpoint.post("signIn", "/sign-in")
      .setPayload(SignInPayload)
      .addSuccess(HttpApiSchema.NoContent)
      .addError(Unauthorized)
      .addError(DatabaseUnavailable),
  )
  .add(HttpApiEndpoint.post("logout", "/logout").addSuccess(HttpApiSchema.NoContent).addError(DatabaseUnavailable))
  .add(
    HttpApiEndpoint.get("me", "/me")
      .addSuccess(MeResponse)
      .middleware(Authentication),
  ) {}

export class OrganizationsGroup extends HttpApiGroup.make("organizations").add(
  HttpApiEndpoint.post("create", "/organizations")
    .setPayload(CreateOrganizationPayload)
    .addSuccess(Schema.Struct({ id: Schema.String }), { status: 201 })
    .addError(ChannelIdTaken)
    .addError(DatabaseUnavailable)
    .middleware(BootstrapAuthentication),
) {}

export class SettingsGroup extends HttpApiGroup.make("settings")
  .add(HttpApiEndpoint.get("get", "/settings").addSuccess(SettingsResponse).addError(DatabaseUnavailable))
  .add(
    HttpApiEndpoint.post("revealSecret", "/settings/reveal-secret")
      .addSuccess(Schema.Struct({ channelSecret: Schema.String }))
      .addError(DatabaseUnavailable),
  )
  .add(
    HttpApiEndpoint.patch("update", "/settings")
      .setPayload(UpdateSettingsPayload)
      .addSuccess(SettingsResponse)
      .addError(DatabaseUnavailable),
  )
  .add(
    HttpApiEndpoint.put("replaceLine", "/settings/line")
      .setPayload(ReplaceLinePayload)
      .addSuccess(SettingsResponse)
      .addError(ChannelIdTaken)
      .addError(LineUnavailable)
      .addError(DatabaseUnavailable),
  )
  .middleware(AdminAuthentication) {}

export class StaffGroup extends HttpApiGroup.make("staff")
  .add(
    HttpApiEndpoint.post("invite", "/staff")
      .setPayload(InviteStaffPayload)
      .addSuccess(Schema.Struct({ id: Schema.String, setPasswordPath: Schema.String }), { status: 201 })
      .addError(EmailTaken)
      .addError(DatabaseUnavailable),
  )
  .add(HttpApiEndpoint.get("list", "/staff").addSuccess(Schema.Array(StaffListItem)).addError(DatabaseUnavailable))
  .add(
    HttpApiEndpoint.post("resend", "/staff/:id/resend")
      .setPath(StaffIdPath)
      .addSuccess(Schema.Struct({ setPasswordPath: Schema.String }))
      .addError(StaffNotFound)
      .addError(StaffAlreadyActive)
      .addError(DatabaseUnavailable),
  )
  .add(
    HttpApiEndpoint.del("remove", "/staff/:id")
      .setPath(StaffIdPath)
      .addSuccess(HttpApiSchema.NoContent)
      .addError(StaffNotFound)
      .addError(CannotChangeSelf)
      .addError(LastAdmin)
      .addError(DatabaseUnavailable),
  )
  .add(
    HttpApiEndpoint.patch("changeRole", "/staff/:id")
      .setPath(StaffIdPath)
      .setPayload(ChangeRolePayload)
      .addSuccess(HttpApiSchema.NoContent)
      .addError(StaffNotFound)
      .addError(CannotChangeSelf)
      .addError(LastAdmin)
      .addError(DatabaseUnavailable),
  )
  .middleware(AdminAuthentication) {}

export class InvitesGroup extends HttpApiGroup.make("invites").add(
  HttpApiEndpoint.post("setPassword", "/staff/set-password")
    .setPayload(SetPasswordPayload)
    .addSuccess(HttpApiSchema.NoContent)
    .addError(InvalidInviteToken)
    .addError(DatabaseUnavailable),
) {}

export class PatientsGroup extends HttpApiGroup.make("patients")
  .add(HttpApiEndpoint.get("list", "/patients").setUrlParams(PatientsQuery).addSuccess(PatientsResponse).addError(DatabaseUnavailable))
  .add(
    HttpApiEndpoint.patch("updateName", "/patients/:id")
      .setPath(PatientIdPath)
      .setPayload(UpdatePatientPayload)
      .addSuccess(PatientListItem)
      .addError(PatientNotFound)
      .addError(DatabaseUnavailable),
  )
  .middleware(Authentication) {}

const HISTORY_LIMIT_MAX = 100;
const CURSOR_PATTERN = /^(\d{1,16})_(.{1,100})$/;

export const historyRanges = ["7d", "30d", "all"] as const;

/** The cursor decodes to a typed position, so no handler parses a string. */
const HistoryCursor = Schema.transformOrFail(Schema.String, Schema.Struct({ scheduledAt: Schema.Number, jobId: Schema.String }), {
  strict: true,
  decode: (value, _options, ast) => {
    const match = CURSOR_PATTERN.exec(value);
    return match === null ? ParseResult.fail(new ParseResult.Type(ast, value)) : ParseResult.succeed({ scheduledAt: Number(match[1]), jobId: match[2] ?? "" });
  },
  encode: ({ scheduledAt, jobId }) => ParseResult.succeed(`${scheduledAt}_${jobId}`),
}).annotations(invalid("cursor"));

export const encodeHistoryCursor = Schema.encodeSync(HistoryCursor);

export const HistoryQuery = Schema.Struct({
  status: Schema.optional(Schema.Literal(...jobStatuses).annotations(invalid("status"))),
  protocolId: Schema.optional(Schema.String.annotations(invalid("protocolId"))),
  range: Schema.optionalWith(Schema.Literal(...historyRanges).annotations(invalid("range")), { default: () => "all" }),
  cursor: Schema.optional(HistoryCursor),
  limit: Schema.optionalWith(boundedInt("limit", 1, HISTORY_LIMIT_MAX), { default: () => 20 }),
}).annotations(invalid("query"));
export type HistoryQuery = Schema.Schema.Type<typeof HistoryQuery>;

const JobMessage = {
  jobId: Schema.String,
  scheduledAt: Schema.Number,
  sentAt: Schema.NullOr(Schema.Number),
  protocolId: Schema.String,
  protocolName: Schema.String,
  messageType: Schema.Literal(...messageTypes),
  content: Schema.String,
  previewUrl: Schema.NullOr(Schema.String),
  altText: Schema.NullOr(Schema.String),
  status: Schema.Literal(...jobStatuses),
  lastError: Schema.NullOr(Schema.String),
};

export const HistoryResponse = Schema.Struct({ items: Schema.Array(Schema.Struct(JobMessage)), nextCursor: Schema.NullOr(Schema.String) });

export const PatientDetailResponse = Schema.Struct({
  patient: PatientListItem,
  historyCount: Schema.Number,
  applications: Schema.Array(
    Schema.Struct({
      id: Schema.String,
      protocolId: Schema.String,
      protocolName: Schema.String,
      status: Schema.Literal(...appliedProtocolStatuses),
      appliedAt: Schema.Number,
      expiresAt: Schema.Number,
      day: Schema.Number,
      durationDays: Schema.Number,
      nextSendAt: Schema.NullOr(Schema.Number),
    }),
  ),
  history: HistoryResponse,
});

export class HistoryGroup extends HttpApiGroup.make("history")
  .add(HttpApiEndpoint.get("patient", "/patients/:id").setPath(PatientIdPath).addSuccess(PatientDetailResponse).addError(PatientNotFound).addError(DatabaseUnavailable))
  .add(
    HttpApiEndpoint.get("history", "/patients/:id/history")
      .setPath(PatientIdPath)
      .setUrlParams(HistoryQuery)
      .addSuccess(HistoryResponse)
      .addError(PatientNotFound)
      .addError(DatabaseUnavailable),
  )
  .middleware(Authentication) {}

const DashboardJob = Schema.Struct({
  ...JobMessage,
  patientId: Schema.String,
  displayName: Schema.String,
  customName: Schema.NullOr(Schema.String),
});

export const DashboardResponse = Schema.Struct({
  activePatients: Schema.Number,
  activePatientsWithoutName: Schema.Number,
  protocolsInUse: Schema.Number,
  activeApplications: Schema.Number,
  today: Schema.Struct({ sent: Schema.Number, pending: Schema.Number, failed: Schema.Number, total: Schema.Number }),
  successRate7d: Schema.Struct({ rate: Schema.NullOr(Schema.Number), sent: Schema.Number, failed: Schema.Number }),
  upcoming: Schema.Array(DashboardJob),
  sent: Schema.Array(DashboardJob),
  failed: Schema.Array(DashboardJob),
  recentCompleted: Schema.Array(
    Schema.Struct({
      applicationId: Schema.String,
      patientId: Schema.String,
      displayName: Schema.String,
      customName: Schema.NullOr(Schema.String),
      protocolId: Schema.String,
      protocolName: Schema.String,
      appliedAt: Schema.Number,
      expiresAt: Schema.Number,
    }),
  ),
  lineTokenRejected: Schema.Boolean,
});

export class DashboardGroup extends HttpApiGroup.make("dashboard")
  .add(HttpApiEndpoint.get("get", "/dashboard").addSuccess(DashboardResponse).addError(DatabaseUnavailable))
  .middleware(Authentication) {}

const PROTOCOL_TEXT_MAX_LENGTH = 200;
const PROTOCOL_DESCRIPTION_MAX_LENGTH = 2000;
const PROTOCOL_SEARCH_MAX_LENGTH = 100;
const EXPIRY_DAYS_MAX = 3650;
const MESSAGES_MAX = 100;
const ORDER_MAX = 1000;
const CONTENT_MAX_LENGTH = 50_000;
const ALT_TEXT_MAX_LENGTH = 400;
/** LINE refuses a media URL longer than this. */
export const MEDIA_URL_MAX_LENGTH = 2000;

const jsonInt = (field: string, min: number, max: number) =>
  Schema.Number.annotations(invalid(field)).pipe(Schema.int(invalid(field)), Schema.between(min, max, invalid(field))).annotations(invalid(field));
const protocolText = (field: string) =>
  Schema.Trim.pipe(Schema.minLength(1, invalid(field)), Schema.maxLength(PROTOCOL_TEXT_MAX_LENGTH, invalid(field))).annotations(invalid(field));
// Exact, so a failure reports the field's own message instead of also listing undefined with the rejected value.
const optionalExact = <S extends Schema.Schema.Any>(schema: S) => Schema.optionalWith(schema, { exact: true });
// GET returns absent message fields as null, so null must decode as absent for a client to save what it loaded.
// The null-or-value union carries the fixed message so a rejected value is never echoed.
const optionalOrNull = <S extends Schema.Schema.Any>(field: string, schema: S) =>
  Schema.optionalWith(
    Schema.transform(Schema.Union(schema, Schema.Null.annotations(invalid(field))).annotations(invalid(field)), Schema.UndefinedOr(Schema.typeSchema(schema)), {
      strict: true,
      decode: (value) => value ?? undefined,
      encode: (value) => value ?? null,
    }),
    { exact: true },
  );
const boundedString = (field: string, max: number) => Schema.String.pipe(Schema.maxLength(max, invalid(field))).annotations(invalid(field));

// Each member carries the fixed message because a failed union otherwise lists every member with the rejected value.
const MessageType = Schema.Union(
  Schema.Literal("TEXT").annotations(invalid("messageType")),
  Schema.Literal("IMAGE").annotations(invalid("messageType")),
  Schema.Literal("VIDEO").annotations(invalid("messageType")),
  Schema.Literal("FLEX").annotations(invalid("messageType")),
).annotations(invalid("messageType"));
const RepeatType = Schema.Union(
  Schema.Literal("ONCE").annotations(invalid("repeatType")),
  Schema.Literal("DAILY").annotations(invalid("repeatType")),
  Schema.Literal("WEEKLY").annotations(invalid("repeatType")),
  Schema.Literal("MONTHLY").annotations(invalid("repeatType")),
).annotations(invalid("repeatType"));
const RepeatUntil = Schema.Union(
  Schema.Literal("PROTOCOL_EXPIRY").annotations(invalid("repeatUntil")),
  Schema.Literal("N_TIMES").annotations(invalid("repeatUntil")),
  Schema.Literal("CUSTOM_DATE").annotations(invalid("repeatUntil")),
).annotations(invalid("repeatUntil"));

const scheduleFields = {
  repeatType: RepeatType,
  sendTime: Schema.String.annotations(invalid("sendTime")),
  dayOfWeek: optionalOrNull("dayOfWeek", Schema.Number.annotations(invalid("dayOfWeek"))),
  dayOfMonth: optionalOrNull("dayOfMonth", Schema.Number.annotations(invalid("dayOfMonth"))),
  repeatUntil: optionalOrNull("repeatUntil", RepeatUntil),
  repeatValue: optionalOrNull("repeatValue", boundedString("repeatValue", PROTOCOL_TEXT_MAX_LENGTH)),
};

/** The schedule part of a message; the builder overview sends only this. Cross-field rules run after decoding, in protocols.ts. */
export const ScheduleInput = Schema.Struct(scheduleFields).annotations(invalid("message"));
export type ScheduleInput = Schema.Schema.Type<typeof ScheduleInput>;

/** Cross-field rules (schedule, media, uploads) run after decoding, in protocols.ts. */
export const ProtocolMessageInput = Schema.Struct({
  order: jsonInt("order", 1, ORDER_MAX),
  messageType: MessageType,
  content: boundedString("content", CONTENT_MAX_LENGTH),
  ...scheduleFields,
  previewUrl: optionalOrNull("previewUrl", boundedString("previewUrl", MEDIA_URL_MAX_LENGTH)),
  altText: optionalOrNull("altText", boundedString("altText", ALT_TEXT_MAX_LENGTH)),
}).annotations(invalid("message"));
export type ProtocolMessageInput = Schema.Schema.Type<typeof ProtocolMessageInput>;

export const ProtocolPayload = Schema.Struct({
  name: protocolText("name"),
  condition: protocolText("condition"),
  description: optionalExact(Schema.NullOr(boundedString("description", PROTOCOL_DESCRIPTION_MAX_LENGTH))),
  expiryDays: jsonInt("expiryDays", 1, EXPIRY_DAYS_MAX),
  messages: Schema.Array(ProtocolMessageInput).pipe(Schema.minItems(1, invalid("messages")), Schema.maxItems(MESSAGES_MAX, invalid("messages"))).annotations(invalid("messages")),
}).annotations(invalid("body"));
export type ProtocolPayload = Schema.Schema.Type<typeof ProtocolPayload>;

export const ProtocolsQuery = Schema.Struct({
  search: optionalExact(Schema.Trim.pipe(Schema.maxLength(PROTOCOL_SEARCH_MAX_LENGTH, invalid("search"))).annotations(invalid("search"))),
  condition: optionalExact(boundedString("condition", PROTOCOL_TEXT_MAX_LENGTH)),
}).annotations(invalid("query"));

const ProtocolIdPath = Schema.Struct({ id: Schema.String });

export const ProtocolListItem = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  condition: Schema.String,
  expiryDays: Schema.Number,
  messageCount: Schema.Number,
  patientCount: Schema.Number,
  createdAt: Schema.Number,
});

export const ProtocolMessage = Schema.Struct({
  id: Schema.String,
  order: Schema.Number,
  messageType: Schema.Literal(...messageTypes),
  content: Schema.String,
  repeatType: Schema.Literal(...repeatTypes),
  sendTime: Schema.String,
  dayOfWeek: Schema.NullOr(Schema.Number),
  dayOfMonth: Schema.NullOr(Schema.Number),
  repeatUntil: Schema.Literal(...repeatUntils),
  repeatValue: Schema.NullOr(Schema.String),
  previewUrl: Schema.NullOr(Schema.String),
  altText: Schema.NullOr(Schema.String),
});

export const ProtocolDetail = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  condition: Schema.String,
  description: Schema.NullOr(Schema.String),
  expiryDays: Schema.Number,
  createdAt: Schema.Number,
  messages: Schema.Array(ProtocolMessage),
});

export class ProtocolsGroup extends HttpApiGroup.make("protocols")
  .add(
    HttpApiEndpoint.get("list", "/protocols")
      .setUrlParams(ProtocolsQuery)
      .addSuccess(Schema.Array(ProtocolListItem))
      .addError(DatabaseUnavailable)
      .middleware(Authentication),
  )
  .add(
    HttpApiEndpoint.get("get", "/protocols/:id")
      .setPath(ProtocolIdPath)
      .addSuccess(ProtocolDetail)
      .addError(ProtocolNotFound)
      .addError(DatabaseUnavailable)
      .middleware(Authentication),
  )
  .add(
    HttpApiEndpoint.post("create", "/protocols")
      .setPayload(ProtocolPayload)
      .addSuccess(Schema.Struct({ id: Schema.String }), { status: 201 })
      .addError(InvalidProtocol)
      .addError(StorageUnavailable)
      .addError(DatabaseUnavailable)
      .middleware(Authentication),
  )
  .add(
    HttpApiEndpoint.put("update", "/protocols/:id")
      .setPath(ProtocolIdPath)
      .setPayload(ProtocolPayload)
      .addSuccess(HttpApiSchema.NoContent)
      .addError(ProtocolNotFound)
      .addError(InvalidProtocol)
      .addError(StorageUnavailable)
      .addError(DatabaseUnavailable)
      .middleware(Authentication),
  )
  .add(
    HttpApiEndpoint.post("archive", "/protocols/:id/archive")
      .setPath(ProtocolIdPath)
      .addSuccess(HttpApiSchema.NoContent)
      .addError(ProtocolNotFound)
      .addError(DatabaseUnavailable)
      .middleware(AdminAuthentication),
  ) {}

export const OverviewPayload = Schema.Struct({
  expiryDays: jsonInt("expiryDays", 1, EXPIRY_DAYS_MAX),
  messages: Schema.Array(ScheduleInput).pipe(Schema.minItems(1, invalid("messages")), Schema.maxItems(MESSAGES_MAX, invalid("messages"))).annotations(invalid("messages")),
}).annotations(invalid("body"));

export const ApplicationPayload = Schema.Struct({
  patientId: Schema.String.annotations(invalid("patientId")),
  protocolId: Schema.String.annotations(invalid("protocolId")),
}).annotations(invalid("body"));

const ApplicationIdPath = Schema.Struct({ id: Schema.String });

export const ExpiryPayload = Schema.Struct({ expiresAt: jsonInt("expiresAt", 0, Number.MAX_SAFE_INTEGER) }).annotations(invalid("body"));

const ApplicationWindow = { appliedAt: Schema.Number, expiresAt: Schema.Number };

export const OverviewResponse = Schema.Struct({
  ...ApplicationWindow,
  sends: Schema.Array(Schema.Struct({ scheduledAt: Schema.Number, messageIndex: Schema.Number })),
});

export const ApplicationPreviewResponse = Schema.Struct({
  ...ApplicationWindow,
  sends: Schema.Array(Schema.Struct({ scheduledAt: Schema.Number, messageId: Schema.String })),
});

export class ApplyGroup extends HttpApiGroup.make("apply")
  .add(
    HttpApiEndpoint.post("overview", "/protocols/overview")
      .setPayload(OverviewPayload)
      .addSuccess(OverviewResponse)
      .addError(InvalidProtocol)
      .addError(TooManySends)
      .addError(DatabaseUnavailable),
  )
  .add(
    HttpApiEndpoint.post("preview", "/applications/preview")
      .setPayload(ApplicationPayload)
      .addSuccess(ApplicationPreviewResponse)
      .addError(PatientNotFound)
      .addError(ProtocolNotFound)
      .addError(TooManySends)
      .addError(DatabaseUnavailable),
  )
  .add(
    HttpApiEndpoint.post("confirm", "/applications")
      .setPayload(ApplicationPayload)
      .addSuccess(Schema.Struct({ id: Schema.String, jobCount: Schema.Number }), { status: 201 })
      .addError(PatientNotFound)
      .addError(ProtocolNotFound)
      .addError(NothingToSend)
      .addError(TooManySends)
      .addError(ProtocolChanged)
      .addError(DatabaseUnavailable),
  )
  .add(
    HttpApiEndpoint.patch("editExpiry", "/applications/:id")
      .setPath(ApplicationIdPath)
      .setPayload(ExpiryPayload)
      .addSuccess(HttpApiSchema.NoContent)
      .addError(ApplicationNotFound)
      .addError(ApplicationCancelled)
      .addError(InvalidExpiry)
      .addError(TooManySends)
      .addError(ApplicationChanged)
      .addError(DatabaseUnavailable),
  )
  .add(
    HttpApiEndpoint.del("remove", "/applications/:id")
      .setPath(ApplicationIdPath)
      .addSuccess(HttpApiSchema.NoContent)
      .addError(ApplicationNotFound)
      .addError(ApplicationCancelled)
      .addError(DatabaseUnavailable),
  )
  .middleware(Authentication) {}

export const uploadKinds = ["image", "video", "preview"] as const;
export type UploadKind = (typeof uploadKinds)[number];

export const UploadQuery = Schema.Struct({ kind: Schema.Literal(...uploadKinds).annotations(invalid("kind")) }).annotations(invalid("query"));

/** No payload schema: the body is streamed to the bucket, never buffered. */
export class UploadsGroup extends HttpApiGroup.make("uploads").add(
  HttpApiEndpoint.post("upload", "/uploads")
    .setUrlParams(UploadQuery)
    .addSuccess(Schema.Struct({ key: Schema.String }), { status: 201 })
    .addError(InvalidUpload)
    .addError(LengthRequired)
    .addError(PayloadTooLarge)
    .addError(UnsupportedMediaType)
    .addError(StorageUnavailable)
    .middleware(Authentication),
) {}

/** No payload schema: the handler reads the raw bytes itself, because the signature covers them. */
export class LineWebhookGroup extends HttpApiGroup.make("lineWebhook").add(
  HttpApiEndpoint.post("receive", "/line/webhook")
    .addSuccess(Schema.Void, { status: 200 })
    .addError(Unauthorized)
    .addError(PayloadTooLarge)
    .addError(InvalidWebhookBody)
    .addError(QueueUnavailable)
    .addError(DatabaseUnavailable),
) {}

export class Api extends HttpApi.make("25pmm")
  .add(AuthGroup)
  .add(OrganizationsGroup)
  .add(SettingsGroup)
  .add(StaffGroup)
  .add(InvitesGroup)
  .add(PatientsGroup)
  .add(HistoryGroup)
  .add(DashboardGroup)
  .add(ProtocolsGroup)
  .add(ApplyGroup)
  .add(UploadsGroup)
  .add(LineWebhookGroup) {}
