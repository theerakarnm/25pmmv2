import { Outlet, useOutletContext } from "react-router";
import type { Session } from "../session.ts";

// One gate for every Settings route: the worker also refuses STAFF, this only avoids showing a broken page.
export function SettingsGate() {
  const session = useOutletContext<Session>();
  if (session.role !== "ADMIN") {
    return (
      <section className="forbidden" role="alert">
        <h1>You don't have access to this page</h1>
        <p>Ask an admin if you need to change clinic settings or staff.</p>
      </section>
    );
  }
  return <Outlet context={session} />;
}
