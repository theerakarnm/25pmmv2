import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { request } from "./api.ts";
import { parseSession, type Session } from "./session.ts";

export type SessionState =
  | { readonly kind: "loading" }
  | { readonly kind: "signed-out" }
  | { readonly kind: "failed" }
  | { readonly kind: "ready"; readonly session: Session };

type SessionControls = {
  readonly state: SessionState;
  readonly load: () => Promise<void>;
  readonly clear: () => void;
};

const SessionContext = createContext<SessionControls | null>(null);

export function SessionProvider({ children }: { readonly children: ReactNode }) {
  const [state, setState] = useState<SessionState>({ kind: "loading" });

  const load = useCallback(async () => {
    const result = await request("/me");
    if (result.kind === "unauthorized") return setState({ kind: "signed-out" });
    const session = result.kind === "ok" ? parseSession(result.body) : null;
    setState(session === null ? { kind: "failed" } : { kind: "ready", session });
  }, []);

  const clear = useCallback(() => setState({ kind: "signed-out" }), []);

  useEffect(() => {
    void load();
  }, [load]);

  const value = useMemo(() => ({ state, load, clear }), [state, load, clear]);
  return <SessionContext value={value}>{children}</SessionContext>;
}

export function useSessionControls(): SessionControls {
  const controls = useContext(SessionContext);
  if (controls === null) throw new Error("useSessionControls needs a SessionProvider");
  return controls;
}
