"use client";

import { useState } from "react";
import { KeyRound } from "lucide-react";

export default function LoginView() {
  const [token, setToken] = useState("");
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  async function submit(event) {
    event.preventDefault();
    setBusy(true);
    setError("");
    try {
      const res = await fetch("/api/auth/session", { method: "POST", credentials: "same-origin", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ token }) });
      const payload = await res.json().catch(() => ({}));
      if (!res.ok) throw new Error(payload.error || `Sign-in failed (${res.status})`);
      const next = new URLSearchParams(window.location.search).get("next");
      window.location.href = next && next.startsWith("/") && !next.startsWith("//") ? next : "/";
    } catch (err) {
      setError(err.message);
      setBusy(false);
    }
  }

  return (
    <div className="panel" style={{ maxWidth: 460, margin: "48px auto" }}>
      <div className="panel-body">
        <h1 className="page-title" style={{ fontSize: 20 }}>Sign in</h1>
        <p className="hint" style={{ margin: "8px 0 16px" }}>
          Paste an AegisRun API token. An admin creates one with <code>npm run aegisrun -- token create --name you --role operator</code>.
          The token is kept in an HttpOnly cookie for 12 hours.
        </p>
        <form onSubmit={submit}>
          <label className="label" htmlFor="token">API token</label>
          <input id="token" className="input" type="password" autoComplete="off" value={token} onChange={(e) => setToken(e.target.value)} placeholder="aeg_…" />
          {error ? <p className="hint" style={{ color: "var(--red, #c33)", marginTop: 8 }} role="alert">{error}</p> : null}
          <button className="btn btn-primary" style={{ marginTop: 12 }} type="submit" disabled={busy || !token.trim()}>
            <KeyRound size={13} /> {busy ? "Signing in…" : "Sign in"}
          </button>
        </form>
      </div>
    </div>
  );
}
