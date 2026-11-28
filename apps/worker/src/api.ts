import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiMiddleware, HttpApiSchema, HttpApiSecurity } from "@effect/platform";
import { Context, Schema } from "effect";
import { patientStatuses, staffRoles, staffStatuses, timezones } from "@25pmm/db/schema";
import {
  CannotChangeSelf,
  ChannelIdTaken,
  DatabaseUnavailable,
  EmailTaken,
  Forbidden,
  InvalidInviteToken,
  LastAdmin,
  InvalidWebhookBody,
  LineUnavailable,
  PayloadTooLarge,
  PatientNotFound,
  QueueUnavailable,
  StaffAlreadyActive,
  StaffNotFound,
  Unauthorized,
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
});

export type CurrentStaffValue = {
  readonly staffId: string;
  readonly organizationId: string;
  readonly staffName: string;
  readonly clinicName: string;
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
  .add(LineWebhookGroup) {}
