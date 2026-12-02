import { Navigate } from "react-router";
import { useSessionControls } from "../session-provider.tsx";
import { AppShell } from "./app-shell.tsx";
import { LoadError } from "./load-error.tsx";

export function ProtectedRoute() {
  const { state, load } = useSessionControls();
  switch (state.kind) {
    case "loading":
      return <p role="status" className="page-status">Loading…</p>;
    case "signed-out":
      return <Navigate to="/sign-in" replace />;
    case "failed":
      return (
        <main className="page-center">
          <LoadError thing="your account" onRetry={() => void load()} />
        </main>
      );
    case "ready":
      return <AppShell session={state.session} />;
  }
}
