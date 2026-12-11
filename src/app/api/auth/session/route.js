import { json, bad, guard, denied } from "../../../../lib/api.js";
import { principalFromToken, authConfig, rateLimit, rateLimitPeek, clientKey } from "../../../../lib/harness/auth.js";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

const cookie = (value, maxAge, req) => {
  const secure = process.env.NODE_ENV === "production" || new URL(req.url).protocol === "https:";
  return `aegis_session=${encodeURIComponent(value)}; Path=/; HttpOnly; SameSite=Strict; Max-Age=${maxAge}${secure ? "; Secure" : ""}`;
};

/** Who am I (and is auth on). */
export async function GET(req) {
  const cfg = authConfig();
  const g = await guard(req, "read");
  if (denied(g)) return json({ authenticated: false, auth: cfg }, 200);
  const p = g.principal;
  return json({ authenticated: true, auth: cfg, principal: { id: p.id, name: p.name, role: p.role, workspaces: p.workspaces } });
}

/** Exchange an API token for an HttpOnly, SameSite=Strict session cookie (used by the web UI). */
export async function POST(req) {
  // Only failed attempts count towards the limit; a blocked client is refused before the token is even checked.
  const key = clientKey(req);
  const rl = await rateLimitPeek(key, "auth_fail");
  if (!rl.ok) return json({ error: "too many sign-in attempts" }, 429, { "Retry-After": String(rl.resetSeconds) });
  const { token } = await req.json().catch(() => ({}));
  if (typeof token !== "string") return bad("token is required");
  const p = await principalFromToken(token.trim());
  if (!p) {
    await rateLimit(key, "auth_fail");
    return bad("invalid, expired or revoked token", 401);
  }
  return new Response(JSON.stringify({ ok: true, principal: { id: p.id, name: p.name, role: p.role, workspaces: p.workspaces } }), {
    status: 200,
    headers: { "Content-Type": "application/json", "Set-Cookie": cookie(token.trim(), 12 * 3600, req) },
  });
}

export async function DELETE(req) {
  return new Response(JSON.stringify({ ok: true }), { status: 200, headers: { "Content-Type": "application/json", "Set-Cookie": cookie("", 0, req) } });
}
