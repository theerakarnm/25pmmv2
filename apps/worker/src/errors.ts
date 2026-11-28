import { HttpApiSchema } from "@effect/platform";
import { Schema } from "effect";

/** The only place domain errors get an HTTP status. Bodies carry no detail on purpose. */
export class Unauthorized extends Schema.TaggedError<Unauthorized>()("Unauthorized", {}, HttpApiSchema.annotations({ status: 401 })) {}

export class DatabaseUnavailable extends Schema.TaggedError<DatabaseUnavailable>()(
  "DatabaseUnavailable",
  {},
  HttpApiSchema.annotations({ status: 503 }),
) {}

export class Forbidden extends Schema.TaggedError<Forbidden>()("Forbidden", {}, HttpApiSchema.annotations({ status: 403 })) {}

export class ChannelIdTaken extends Schema.TaggedError<ChannelIdTaken>()("ChannelIdTaken", {}, HttpApiSchema.annotations({ status: 409 })) {}

/** One error for unknown, expired and used tokens, so a caller cannot tell them apart. */
export class InvalidInviteToken extends Schema.TaggedError<InvalidInviteToken>()("InvalidInviteToken", {}, HttpApiSchema.annotations({ status: 400 })) {}

export class StaffNotFound extends Schema.TaggedError<StaffNotFound>()("StaffNotFound", {}, HttpApiSchema.annotations({ status: 404 })) {}

export class StaffAlreadyActive extends Schema.TaggedError<StaffAlreadyActive>()("StaffAlreadyActive", {}, HttpApiSchema.annotations({ status: 409 })) {}

export class CannotChangeSelf extends Schema.TaggedError<CannotChangeSelf>()("CannotChangeSelf", {}, HttpApiSchema.annotations({ status: 409 })) {}

export class LastAdmin extends Schema.TaggedError<LastAdmin>()("LastAdmin", {}, HttpApiSchema.annotations({ status: 409 })) {}

export class EmailTaken extends Schema.TaggedError<EmailTaken>()("EmailTaken", {}, HttpApiSchema.annotations({ status: 409 })) {}

export class LineUnavailable extends Schema.TaggedError<LineUnavailable>()("LineUnavailable", {}, HttpApiSchema.annotations({ status: 503 })) {}
