import { HttpApiBuilder, HttpServer } from "@effect/platform";
import { Effect, Layer } from "effect";
import { Api } from "./api.ts";
import { ApplyGroupLive } from "./apply.ts";
import { AdminAuthenticationLive, AuthGroupLive, AuthenticationLive, BootstrapAuthenticationLive } from "./auth.ts";
import { DashboardGroupLive } from "./dashboard.ts";
import { consumeDeadLetter, consumeDispatchMessage, dispatchCron, logAlert, type DispatchAlert, type Settled } from "./dispatch.ts";
import { HistoryGroupLive } from "./history.ts";
import { consumeEventMessage } from "./line-events.ts";
import { LineWebhookGroupLive } from "./line-webhook.ts";
import { serveMedia } from "./media.ts";
import { PatientsGroupLive } from "./patients.ts";
import { ProtocolsGroupLive } from "./protocols.ts";
import { UploadsGroupLive } from "./uploads.ts";
import { OrganizationsGroupLive, SettingsGroupLive } from "./settings.ts";
import { InvitesGroupLive, StaffGroupLive } from "./staff.ts";
import {
  Bucket,
  BucketLive,
  Clock,
  ClockLive,
  ConfigLive,
  CryptoLive,
  DbLive,
  DispatchQueueLive,
  EventsQueueLive,
  type FetchLine,
  LineClient,
  LineClientLive,
} from "./services.ts";

type WebHandler = (request: Request) => Promise<Response>;

const servicesLayer = (env: Env, lineClient: Layer.Layer<LineClient>, bucket: Layer.Layer<Bucket>, clock: Layer.Layer<Clock> = ClockLive) =>
  Layer.mergeAll(DbLive(env.DB), clock, ConfigLive(env), CryptoLive, bucket, DispatchQueueLive(env.DISPATCH_QUEUE), EventsQueueLive(env.EVENTS_QUEUE), lineClient);

type Services = Layer.Layer.Success<ReturnType<typeof servicesLayer>>;

export function makeHandler(
  env: Env,
  lineClient: Layer.Layer<LineClient> = LineClientLive(lineFetch),
  bucket: Layer.Layer<Bucket> = BucketLive(env.BUCKET),
  clock: Layer.Layer<Clock> = ClockLive,
): WebHandler {
  const apiLayer = HttpApiBuilder.api(Api).pipe(
    Layer.provide(AuthGroupLive),
    Layer.provide(OrganizationsGroupLive),
    Layer.provide(SettingsGroupLive),
    Layer.provide(StaffGroupLive),
    Layer.provide(InvitesGroupLive),
    Layer.provide(PatientsGroupLive),
    Layer.provide(HistoryGroupLive),
    Layer.provide(DashboardGroupLive),
    Layer.provide(ProtocolsGroupLive),
    Layer.provide(ApplyGroupLive),
    Layer.provide(UploadsGroupLive),
    Layer.provide(LineWebhookGroupLive),
    Layer.provide(AuthenticationLive),
    Layer.provide(AdminAuthenticationLive),
    Layer.provide(BootstrapAuthenticationLive),
    Layer.provide(servicesLayer(env, lineClient, bucket, clock)),
  );
  const api = HttpApiBuilder.toWebHandler(Layer.mergeAll(apiLayer, HttpServer.layerContext)).handler;
  const services = servicesLayer(env, lineClient, bucket, clock);
  // Media links carry their own signature, so they are served before the session-authenticated API.
  return (request) => (new URL(request.url).pathname.startsWith("/media/") ? Effect.runPromise(serveMedia(request).pipe(Effect.provide(services))) : api(request));
}

const handlers = new WeakMap<Env, WebHandler>();

function handlerFor(env: Env): WebHandler {
  const existing = handlers.get(env);
  if (existing !== undefined) return existing;
  const created = makeHandler(env);
  handlers.set(env, created);
  return created;
}

async function consumeEvents(batch: MessageBatch, env: Env, lineClient: Layer.Layer<LineClient>): Promise<void> {
  // Sequential on purpose: a batch is small and one failing message must not cancel its neighbours.
  for (const message of batch.messages) {
    const done = await Effect.runPromise(consumeEventMessage(message.body).pipe(Effect.provide(servicesLayer(env, lineClient, BucketLive(env.BUCKET)))));
    if (done) message.ack();
    else message.retry();
  }
}

function settle(message: Message, settled: Settled): void {
  if (settled.kind === "ack") message.ack();
  else message.retry({ delaySeconds: settled.delaySeconds });
}

async function consumeEach(
  batch: MessageBatch,
  consume: (message: Message) => Effect.Effect<Settled, never, Services>,
  layer: Layer.Layer<Services>,
): Promise<void> {
  // Sequential on purpose: one failing message must not affect its neighbours.
  for (const message of batch.messages) settle(message, await Effect.runPromise(consume(message).pipe(Effect.provide(layer))));
}

// Bound explicitly: a detached fetch throws "Illegal invocation" in Workers.
const lineFetch: FetchLine = (url, init) => fetch(url, init);

export function makeQueueHandler(
  lineClient: Layer.Layer<LineClient> = LineClientLive(lineFetch),
  clock: Layer.Layer<Clock> = ClockLive,
  alert: DispatchAlert = logAlert,
): (batch: MessageBatch, env: Env) => Promise<void> {
  return async (batch, env) => {
    switch (batch.queue) {
      case "25pmm-events":
        return consumeEvents(batch, env, lineClient);
      case "25pmm-dispatch":
        return consumeEach(batch, (message) => consumeDispatchMessage(message.body, message.attempts), servicesLayer(env, lineClient, BucketLive(env.BUCKET), clock));
      case "25pmm-dlq":
        return consumeEach(batch, (message) => consumeDeadLetter(message.body, alert), servicesLayer(env, lineClient, BucketLive(env.BUCKET), clock));
      default:
        console.error("queue batch for an unknown queue", batch.queue);
        return batch.retryAll();
    }
  };
}

export function makeScheduledHandler(clock: Layer.Layer<Clock> = ClockLive): (controller: ScheduledController, env: Env) => Promise<void> {
  return (_controller, env) =>
    Effect.runPromise(dispatchCron(env.DB).pipe(Effect.provide(servicesLayer(env, LineClientLive(lineFetch), BucketLive(env.BUCKET), clock))));
}

export default {
  fetch: (request, env) => handlerFor(env)(request),
  scheduled: makeScheduledHandler(),
  queue: makeQueueHandler(),
} satisfies ExportedHandler<Env>;
