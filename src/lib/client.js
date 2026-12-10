// Browser-side fetch helpers. The UI authenticates with the HttpOnly session cookie set by /api/auth/session.
// A 401 sends the user to /login (keeping the page they were on).
function onUnauthorized(response) {
  if (response.status === 401 && typeof window !== "undefined" && !window.location.pathname.startsWith("/login")) {
    window.location.replace(`/login?next=${encodeURIComponent(window.location.pathname + window.location.search)}`); // full reload: drop client state after the session ends
  }
}

async function handle(response) {
  onUnauthorized(response);
  const payload = await response.json().catch(() => ({}));
  if (!response.ok) throw new Error(payload.error || `Request failed (${response.status})`);
  return payload;
}

export async function getJson(url) {
  return handle(await fetch(url, { cache: "no-store", credentials: "same-origin" }));
}

export async function postJson(url, body) {
  return handle(
    await fetch(url, {
      method: "POST",
      credentials: "same-origin",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(body ?? {}),
    }),
  );
}

export async function deleteJson(url) {
  return handle(await fetch(url, { method: "DELETE", credentials: "same-origin" }));
}

export function useInterval(callback, delay) {
  if (typeof window === "undefined") return;
  window.setInterval(callback, delay);
}
