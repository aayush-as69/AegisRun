import { json, bad, guard, denied } from "@/lib/api.js";
import { createToken, listTokens, revokeToken, ROLES } from "@/lib/harness/auth.js";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

export async function GET(req) {
  const g = await guard(req, "admin:tokens", { global: true });
  if (denied(g)) return g;
  return json({ tokens: await listTokens(), roles: ROLES });
}

/** Create a token. The secret is returned once and never stored. */
export async function POST(req) {
  const g = await guard(req, "admin:tokens", { global: true });
  if (denied(g)) return g;
  const b = await req.json().catch(() => ({}));
  try {
    const t = await createToken({ name: b.name, role: b.role, workspaces: b.workspaces || ["*"], expiresInDays: b.expiresInDays ?? null });
    return json({ ...t, note: "store this token now; it cannot be shown again" }, 201);
  } catch (e) {
    return bad(e.message);
  }
}

export async function DELETE(req) {
  const g = await guard(req, "admin:tokens", { global: true });
  if (denied(g)) return g;
  const id = new URL(req.url).searchParams.get("id");
  if (!id) return bad("id is required");
  if (id === g.principal.id) return bad("refusing to revoke the token making this request");
  return (await revokeToken(id)) ? json({ ok: true }) : bad("token not found or already revoked", 404);
}
