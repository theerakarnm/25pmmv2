import { useState, type FormEvent } from "react";
import { useLocation, useNavigate } from "react-router";
import { request } from "../api.ts";
import { AuthLayout } from "../components/auth-layout.tsx";
import { useSessionControls } from "../session-provider.tsx";

const WRONG_CREDENTIALS = "Email or password is incorrect.";
const CANNOT_REACH = "Couldn't sign in. Check the connection and try again.";

function noticeFrom(state: unknown): string | null {
  if (typeof state !== "object" || state === null || !("notice" in state)) return null;
  return typeof state.notice === "string" ? state.notice : null;
}

export function SignIn() {
  const navigate = useNavigate();
  const { load } = useSessionControls();
  const notice = noticeFrom(useLocation().state);
  const [email, setEmail] = useState("");
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    setBusy(true);
    setError(null);
    const result = await request("/sign-in", { method: "POST", body: { email, password } });
    if (result.kind === "ok") {
      await load();
      navigate("/", { replace: true });
      return;
    }
    // A 400 means the body did not decode; to the person it is the same as wrong details.
    const wrong = result.kind === "unauthorized" || result.status === 400;
    setError(wrong ? WRONG_CREDENTIALS : CANNOT_REACH);
    setPassword("");
    setBusy(false);
  };

  return (
    <AuthLayout title="Sign in">
      {notice === null ? null : <p className="notice" role="status">{notice}</p>}
      <form onSubmit={(event) => void submit(event)} className="auth-form">
        <div className="field">
          <label htmlFor="email">Email</label>
          <input id="email" className="ctl" type="email" autoComplete="username" required value={email} onChange={(event) => setEmail(event.target.value)} />
        </div>
        <div className="field">
          <label htmlFor="password">Password</label>
          <input id="password" className="ctl" type="password" autoComplete="current-password" required value={password} onChange={(event) => setPassword(event.target.value)} />
        </div>
        {error === null ? null : <p className="form-error" role="alert">{error}</p>}
        <button type="submit" className="btn btn-primary" disabled={busy}>Sign in</button>
      </form>
    </AuthLayout>
  );
}
