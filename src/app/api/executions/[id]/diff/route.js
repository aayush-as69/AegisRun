import { json, bad, guardExecution, denied } from "@/lib/api.js";
import { changes, patch } from "@/lib/harness/gitflow.js";

export const dynamic = "force-dynamic";
export const runtime = "nodejs";

/**
 * GET → { files: [{path, status, additions, deletions, binary, from?}], patch }  (patch capped at 2 MB)
 * GET ?file=<path> → that file's diff.   GET ?format=patch → text/x-diff download of the whole change.
 */
export async function GET(req, { params }) {
  const { id } = await params;
  const g = await guardExecution(req, "read", id);
  if (denied(g)) return g;
  const sp = new URL(req.url).searchParams;
  const file = sp.get("file");
  try {
    if (sp.get("format") === "patch") {
      return new Response(patch(g.ex.runDir), { headers: { "Content-Type": "text/x-diff; charset=utf-8", "Content-Disposition": `attachment; filename="${id}.patch"` } });
    }
    const files = changes(g.ex.runDir);
    if (file && !files.some((f) => f.path === file)) return bad("file is not part of this change", 404);
    const p = patch(g.ex.runDir, file || null);
    const cap = 2 * 1024 * 1024;
    return json({ files, patch: p.length > cap ? p.slice(0, cap) : p, truncated: p.length > cap });
  } catch (e) {
    return bad(`diff unavailable: ${e.message}`, 409);
  }
}
