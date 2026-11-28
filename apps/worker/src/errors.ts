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

export class LineUnavailable extends Schema.TaggedError<LineUnavailable>()("LineUnavailable", {}, HttpApiSchema.annotations({ status: 503 })) {}
