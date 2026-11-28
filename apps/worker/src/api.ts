import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiMiddleware, HttpApiSchema, HttpApiSecurity } from "@effect/platform";
import { Context, Schema } from "effect";
import { staffRoles } from "@25pmm/db/schema";
import { DatabaseUnavailable, Unauthorized } from "./errors.ts";

export const SESSION_COOKIE = "__Host-sid";

// Messages are fixed so a decode failure never repeats what the client sent.
const invalid = (field: string) => ({ message: () => `${field} is invalid` });

export const SignInPayload = Schema.Struct({
  email: Schema.String.annotations(invalid("email")),
  password: Schema.Redacted(Schema.String.annotations(invalid("password"))),
}).annotations(invalid("body"));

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

export class Api extends HttpApi.make("25pmm").add(AuthGroup) {}
