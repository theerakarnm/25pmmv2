import { HttpApiBuilder, HttpServer } from "@effect/platform";
import { Layer } from "effect";
import { Api } from "./api.ts";
import { AuthGroupLive, AuthenticationLive } from "./auth.ts";
import {
  BucketUnwired,
  ClockLive,
  ConfigLive,
  CryptoLive,
  DbLive,
  DispatchQueueUnwired,
  LineClientUnwired,
} from "./services.ts";

type WebHandler = (request: Request) => Promise<Response>;

const servicesLayer = (env: Env) =>
  Layer.mergeAll(DbLive(env.DB), ClockLive, ConfigLive, CryptoLive, BucketUnwired, DispatchQueueUnwired, LineClientUnwired);

export function makeHandler(env: Env): WebHandler {
  const apiLayer = HttpApiBuilder.api(Api).pipe(
    Layer.provide(AuthGroupLive),
    Layer.provide(AuthenticationLive),
    Layer.provide(servicesLayer(env)),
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

export default {
  fetch: (request, env) => handlerFor(env)(request),
  // Later lanes own scheduling and dispatch; a consumer that returns without throwing acks its messages.
  scheduled: async () => {},
  queue: async () => {},
} satisfies ExportedHandler<Env>;
