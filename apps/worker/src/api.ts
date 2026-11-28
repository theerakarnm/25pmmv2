import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiMiddleware, HttpApiSchema, HttpApiSecurity } from "@effect/platform";
import { Context, Schema } from "effect";
import { staffRoles, timezones } from "@25pmm/db/schema";
import { ChannelIdTaken, DatabaseUnavailable, Forbidden, LineUnavailable, Unauthorized } from "./errors.ts";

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

export const SettingsResponse = Schema.Struct({
  name: Schema.String,
  timezone: Schema.Literal(...timezones),
  lineChannelId: Schema.String,
  lineBasicId: Schema.NullOr(Schema.String),
  lineTokenRejected: Schema.Boolean,
  webhookUrl: Schema.String,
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

export class Api extends HttpApi.make("25pmm").add(AuthGroup).add(OrganizationsGroup).add(SettingsGroup) {}
