import { HttpApiBuilder, HttpServer } from "@effect/platform";
import { Effect, Layer } from "effect";
import { Api } from "./api.ts";
import { AdminAuthenticationLive, AuthGroupLive, AuthenticationLive, BootstrapAuthenticationLive } from "./auth.ts";
import { consumeEventMessage } from "./line-events.ts";
import { LineWebhookGroupLive } from "./line-webhook.ts";
import { PatientsGroupLive } from "./patients.ts";
import { OrganizationsGroupLive, SettingsGroupLive } from "./settings.ts";
import { InvitesGroupLive, StaffGroupLive } from "./staff.ts";
import {
  BucketUnwired,
  ClockLive,
  ConfigLive,
  CryptoLive,
  DbLive,
  DispatchQueueUnwired,
  EventsQueueLive,
  LineClient,
  LineClientUnwired,
} from "./services.ts";

type WebHandler = (request: Request) => Promise<Response>;

const servicesLayer = (env: Env, lineClient: Layer.Layer<LineClient>) =>
  Layer.mergeAll(DbLive(env.DB), ClockLive, ConfigLive(env), CryptoLive, BucketUnwired, DispatchQueueUnwired, EventsQueueLive(env.EVENTS_QUEUE), lineClient);

export function makeHandler(env: Env, lineClient: Layer.Layer<LineClient> = LineClientUnwired): WebHandler {
  const apiLayer = HttpApiBuilder.api(Api).pipe(
    Layer.provide(AuthGroupLive),
    Layer.provide(OrganizationsGroupLive),
    Layer.provide(SettingsGroupLive),
    Layer.provide(StaffGroupLive),
    Layer.provide(InvitesGroupLive),
    Layer.provide(PatientsGroupLive),
    Layer.provide(LineWebhookGroupLive),
    Layer.provide(AuthenticationLive),
    Layer.provide(AdminAuthenticationLive),
    Layer.provide(BootstrapAuthenticationLive),
    Layer.provide(servicesLayer(env, lineClient)),
  );
  return HttpApiBuilder.toWebHandler(Layer.mergeAll(apiLayer, HttpServer.layerContext)).handler;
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
    const done = await Effect.runPromise(consumeEventMessage(message.body).pipe(Effect.provide(servicesLayer(env, lineClient))));
    if (done) message.ack();
    else message.retry();
  }
}

export function makeQueueHandler(lineClient: Layer.Layer<LineClient> = LineClientUnwired): (batch: MessageBatch, env: Env) => Promise<void> {
  return async (batch, env) => {
    switch (batch.queue) {
      case "25pmm-events":
        return consumeEvents(batch, env, lineClient);
      // Dispatch is a later lane; retrying keeps its messages from being counted as sent.
      case "25pmm-dispatch":
        return batch.retryAll();
      case "25pmm-dlq":
        return;
      default:
        console.error("queue batch for an unknown queue", batch.queue);
        return batch.retryAll();
    }
  };
}

export default {
  fetch: (request, env) => handlerFor(env)(request),
  // Later lanes own scheduling and dispatch.
  scheduled: async () => {},
  queue: makeQueueHandler(),
} satisfies ExportedHandler<Env>;
