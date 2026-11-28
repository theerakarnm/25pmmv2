import { HttpApiBuilder, HttpServerRequest, HttpServerResponse } from "@effect/platform";
import { and, eq, inArray, isNotNull, isNull, sql } from "drizzle-orm";
import { Effect, Schema } from "effect";
import { organizations, webhookEvents } from "@25pmm/db/schema";
import { Api, type EventMessage } from "./api.ts";
import { query } from "./auth.ts";
import { InvalidWebhookBody, PayloadTooLarge, Unauthorized } from "./errors.ts";
import { decryptChannel } from "./settings.ts";
import { Clock, Crypto, EventsQueue } from "./services.ts";

const LINE_ID_MAX_LENGTH = 64;
const EVENT_TYPE_MAX_LENGTH = 64;
const BODY_MAX_BYTES = 1_048_576;
// Queue.sendBatch accepts at most 100 messages per call.
const QUEUE_BATCH_MAX = 100;
// One statement binds the organization id and the ids, and D1 allows 100 bound values per statement.
const SELECT_CHUNK = 90;

const lineId = Schema.String.pipe(Schema.minLength(1), Schema.maxLength(LINE_ID_MAX_LENGTH));

const Destination = Schema.Struct({ destination: lineId });

const WebhookEvents = Schema.Struct({
  events: Schema.Array(
    Schema.Struct({
      type: Schema.String.pipe(Schema.maxLength(EVENT_TYPE_MAX_LENGTH)),
      webhookEventId: lineId,
      timestamp: Schema.Int,
      source: Schema.optional(Schema.Struct({ type: Schema.String.pipe(Schema.maxLength(EVENT_TYPE_MAX_LENGTH)), userId: Schema.optional(lineId) })),
    }),
  ),
});

type LineEvent = Schema.Schema.Type<typeof WebhookEvents>["events"][number];

const decodeDestination = Schema.decodeUnknown(Schema.parseJson(Destination));
const decodeEvents = Schema.decodeUnknown(Schema.parseJson(WebhookEvents));

/** Only follow and unfollow from a person carry a LINE user id that the consumer acts on. */
function patientUserId(event: LineEvent): string | null {
  if (event.type !== "follow" && event.type !== "unfollow") return null;
  return event.source?.type === "user" ? (event.source.userId ?? null) : null;
}

function chunked<A>(items: readonly A[], size: number): A[][] {
  return Array.from({ length: Math.ceil(items.length / size) }, (_, index) => items.slice(index * size, (index + 1) * size));
}

/** The clinic comes from the bot user id LINE sends, never from the client; every failure looks the same. */
function verifiedClinic(destination: string, signature: string, body: ArrayBuffer) {
  return Effect.gen(function* () {
    const rows = yield* query("findWebhookClinic", (db) =>
      db
        .select({ id: organizations.id, secret: organizations.lineChannelSecret, keyVersion: organizations.keyVersion })
        .from(organizations)
        .where(eq(organizations.lineBotUserId, destination))
        .limit(1),
    );
    const clinic = rows[0];
    if (clinic === undefined) return yield* new Unauthorized();
    const secret = yield* decryptChannel("line_channel_secret", clinic.id, clinic.keyVersion, clinic.secret);
    if (!(yield* (yield* Crypto).hmacSha256Verify(secret, signature, body))) return yield* new Unauthorized();
    return clinic.id;
  });
}

function storeEvents(organizationId: string, events: readonly LineEvent[]) {
  return Effect.gen(function* () {
    const crypto = yield* Crypto;
    const receivedAt = yield* (yield* Clock).nowMs;
    const rows = events.map((event) => ({
      id: crypto.uuid(),
      organizationId,
      lineEventId: event.webhookEventId,
      eventType: event.type,
      receivedAt,
      lineUserId: patientUserId(event),
      occurredAt: event.timestamp,
    }));
    yield* query("storeWebhookEvents", async (db) => {
      const [first, ...rest] = rows.map((row) =>
        db.insert(webhookEvents).values(row).onConflictDoNothing({ target: [webhookEvents.organizationId, webhookEvents.lineEventId] }),
      );
      if (first !== undefined) await db.batch([first, ...rest]);
    });
  });
}

/** Includes rows stored by an earlier delivery whose enqueue failed, so a redelivery repairs them. */
function unprocessedPatientEvents(organizationId: string, events: readonly LineEvent[]) {
  return Effect.gen(function* () {
    const ids = [...new Set(events.filter((event) => patientUserId(event) !== null).map((event) => event.webhookEventId))];
    const found: EventMessage[] = [];
    for (const chunk of chunked(ids, SELECT_CHUNK)) {
      const rows = yield* query("findUnprocessedEvents", (db) =>
        db
          .select({ lineEventId: webhookEvents.lineEventId })
          .from(webhookEvents)
          .where(
            and(
              eq(webhookEvents.organizationId, organizationId),
              inArray(webhookEvents.lineEventId, chunk),
              isNotNull(webhookEvents.lineUserId),
              sql`${webhookEvents.eventType} IN ('follow', 'unfollow')`,
              isNull(webhookEvents.processedAt),
            ),
          ),
      );
      found.push(...rows.map((row) => ({ organizationId, lineEventId: row.lineEventId })));
    }
    return found;
  });
}

export const LineWebhookGroupLive = HttpApiBuilder.group(Api, "lineWebhook", (handlers) =>
  handlers.handle("receive", () =>
    Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const raw = yield* request.arrayBuffer.pipe(Effect.orDie);
      if (raw.byteLength > BODY_MAX_BYTES) return yield* new PayloadTooLarge();
      const text = new TextDecoder().decode(raw);
      const { destination } = yield* decodeDestination(text).pipe(Effect.mapError(() => new Unauthorized()));
      const organizationId = yield* verifiedClinic(destination, request.headers["x-line-signature"] ?? "", raw);
      const { events } = yield* decodeEvents(text).pipe(
        Effect.tapError(() => Effect.logError("verified webhook body failed the schema").pipe(Effect.annotateLogs({ organizationId }))),
        Effect.mapError(() => new InvalidWebhookBody()),
      );
      yield* storeEvents(organizationId, events);
      const pending = yield* unprocessedPatientEvents(organizationId, events);
      const queue = yield* EventsQueue;
      for (const chunk of chunked(pending, QUEUE_BATCH_MAX)) {
        yield* queue.sendBatch(chunk).pipe(
          Effect.tapError(() => Effect.logError("events queue send failed").pipe(Effect.annotateLogs({ organizationId }))),
        );
      }
      return HttpServerResponse.empty({ status: 200 });
    }),
  ),
);
