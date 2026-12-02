import { useState, type FormEvent } from "react";
import { useNavigate, useSearchParams } from "react-router";
import { request } from "../api.ts";
import { AuthLayout } from "../components/auth-layout.tsx";

const BAD_LINK = "This link is invalid or has already been used.";
const BAD_LENGTH = "Use 8 to 128 characters.";

export function SetPassword() {
  const navigate = useNavigate();
  const token = useSearchParams()[0].get("token") ?? "";
  const [password, setPassword] = useState("");
  const [error, setError] = useState<string | null>(token === "" ? BAD_LINK : null);
  const [busy, setBusy] = useState(false);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (token === "") return setError(BAD_LINK);
    if (password.length < 8 || password.length > 128) return setError(BAD_LENGTH);
    setBusy(true);
    setError(null);
    const result = await request("/staff/set-password", { method: "POST", body: { token, password } });
    if (result.kind === "ok") {
      navigate("/sign-in", { replace: true, state: { notice: "Password set. Sign in to continue." } });
      return;
    }
    const rejected = result.kind === "unauthorized" || (result.status !== null && result.status < 500);
    setError(rejected ? BAD_LINK : "Couldn't set the password. Check the connection and try again.");
    setBusy(false);
  };

  return (
    <AuthLayout title="Set your password">
      <form onSubmit={(event) => void submit(event)} className="auth-form">
        <div className="field">
          <label htmlFor="new-password">New password</label>
          <input id="new-password" className="ctl" type="password" autoComplete="new-password" required value={password} onChange={(event) => setPassword(event.target.value)} />
          <p className="help">8 to 128 characters.</p>
        </div>
        {error === null ? null : <p className="form-error" role="alert">{error}</p>}
        <button type="submit" className="btn btn-primary" disabled={busy || token === ""}>Set password</button>
      </form>
    </AuthLayout>
  );
}
