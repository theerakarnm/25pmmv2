import { HttpApiBuilder, HttpServer } from "@effect/platform";
import { Layer } from "effect";
import { Api } from "./api.ts";
import { AdminAuthenticationLive, AuthGroupLive, AuthenticationLive, BootstrapAuthenticationLive } from "./auth.ts";
import { OrganizationsGroupLive, SettingsGroupLive } from "./settings.ts";
import { InvitesGroupLive, StaffGroupLive } from "./staff.ts";
import {
  BucketUnwired,
  ClockLive,
  ConfigLive,
  CryptoLive,
  DbLive,
  DispatchQueueUnwired,
  LineClient,
  LineClientUnwired,
} from "./services.ts";

type WebHandler = (request: Request) => Promise<Response>;

const servicesLayer = (env: Env, lineClient: Layer.Layer<LineClient>) =>
  Layer.mergeAll(DbLive(env.DB), ClockLive, ConfigLive(env), CryptoLive, BucketUnwired, DispatchQueueUnwired, lineClient);

export function makeHandler(env: Env, lineClient: Layer.Layer<LineClient> = LineClientUnwired): WebHandler {
  const apiLayer = HttpApiBuilder.api(Api).pipe(
    Layer.provide(AuthGroupLive),
    Layer.provide(OrganizationsGroupLive),
    Layer.provide(SettingsGroupLive),
    Layer.provide(StaffGroupLive),
    Layer.provide(InvitesGroupLive),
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

export default {
  fetch: (request, env) => handlerFor(env)(request),
  // Later lanes own scheduling and dispatch; a consumer that returns without throwing acks its messages.
  scheduled: async () => {},
  queue: async () => {},
} satisfies ExportedHandler<Env>;
