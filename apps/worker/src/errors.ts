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

/** The events queue refused the batch; rows stay stored, so a LINE redelivery enqueues them again. */
export class QueueUnavailable extends Schema.TaggedError<QueueUnavailable>()("QueueUnavailable", {}, HttpApiSchema.annotations({ status: 503 })) {}

export class PatientNotFound extends Schema.TaggedError<PatientNotFound>()("PatientNotFound", {}, HttpApiSchema.annotations({ status: 404 })) {}

/** LINE documents no cap on events per delivery, so the bound is on the raw bytes instead. */
export class PayloadTooLarge extends Schema.TaggedError<PayloadTooLarge>()("PayloadTooLarge", {}, HttpApiSchema.annotations({ status: 413 })) {}

/** Only after the signature verified: the sender is LINE, so a shape we cannot read is not an authentication failure. */
export class InvalidWebhookBody extends Schema.TaggedError<InvalidWebhookBody>()("InvalidWebhookBody", {}, HttpApiSchema.annotations({ status: 400 })) {}

export class ProtocolNotFound extends Schema.TaggedError<ProtocolNotFound>()("ProtocolNotFound", {}, HttpApiSchema.annotations({ status: 404 })) {}

export const invalidProtocolReasons = [
  "order_duplicate",
  "repeat_until_required",
  "schedule_invalid",
  "content_invalid",
  "preview_required",
  "preview_not_allowed",
  "alt_text_required",
  "alt_text_not_allowed",
  "upload_key_invalid",
  "upload_missing",
  "preview_too_large",
] as const;

/** The reason is one of a fixed set, so it can say what failed without repeating what the client sent. */
export class InvalidProtocol extends Schema.TaggedError<InvalidProtocol>()(
  "InvalidProtocol",
  { reason: Schema.Literal(...invalidProtocolReasons) },
  HttpApiSchema.annotations({ status: 400 }),
) {}

export class LengthRequired extends Schema.TaggedError<LengthRequired>()("LengthRequired", {}, HttpApiSchema.annotations({ status: 411 })) {}

export class UnsupportedMediaType extends Schema.TaggedError<UnsupportedMediaType>()("UnsupportedMediaType", {}, HttpApiSchema.annotations({ status: 415 })) {}

/** Zero length, or a body that does not match its Content-Length. */
export class InvalidUpload extends Schema.TaggedError<InvalidUpload>()("InvalidUpload", {}, HttpApiSchema.annotations({ status: 400 })) {}

export class StorageUnavailable extends Schema.TaggedError<StorageUnavailable>()("StorageUnavailable", {}, HttpApiSchema.annotations({ status: 503 })) {}

/** A preview or application would create more jobs than one apply can store. */
export class TooManySends extends Schema.TaggedError<TooManySends>()("TooManySends", {}, HttpApiSchema.annotations({ status: 422 })) {}

/** Confirming an application that would create no job. */
export class NothingToSend extends Schema.TaggedError<NothingToSend>()("NothingToSend", {}, HttpApiSchema.annotations({ status: 422 })) {}

/** The protocol was edited or archived after the sends were expanded, so the caller must preview again. */
export class ProtocolChanged extends Schema.TaggedError<ProtocolChanged>()("ProtocolChanged", {}, HttpApiSchema.annotations({ status: 409 })) {}

export class ApplicationNotFound extends Schema.TaggedError<ApplicationNotFound>()("ApplicationNotFound", {}, HttpApiSchema.annotations({ status: 404 })) {}

/** A removed application accepts no further edit or remove. */
export class ApplicationCancelled extends Schema.TaggedError<ApplicationCancelled>()("ApplicationCancelled", {}, HttpApiSchema.annotations({ status: 409 })) {}

/** Another write moved the expiry or the protocol's messages after this request read them, so the caller must reload. */
export class ApplicationChanged extends Schema.TaggedError<ApplicationChanged>()("ApplicationChanged", {}, HttpApiSchema.annotations({ status: 409 })) {}

/** The range depends on the stored application, so the message is fixed and never repeats the input. */
export class InvalidExpiry extends Schema.TaggedError<InvalidExpiry>()("InvalidExpiry", {}, HttpApiSchema.annotations({ status: 400 })) {}
