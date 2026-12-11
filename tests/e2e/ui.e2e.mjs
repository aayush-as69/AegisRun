// Browser end-to-end tests: a real `next start` server, real PostgreSQL, the real sandbox and a real Chromium.
// Started by scripts/run-e2e.mjs, which sets E2E_BASE_URL. The execution uses the explicitly selected mock provider.
import test from "node:test";
import assert from "node:assert/strict";
import { chromium } from "playwright";
import { createToken } from "../../src/lib/harness/auth.js";
import { pool } from "../../src/db/index.js";

const BASE = process.env.E2E_BASE_URL;
const SKIP = BASE ? false : "E2E_BASE_URL not set (run via `npm run test:e2e`)";
let browser;
let admin;
let viewer;

test.before(async () => {
  if (SKIP) return;
  browser = await chromium.launch();
  admin = (await createToken({ name: `e2e-admin-${Date.now()}`, role: "admin", expiresInDays: 1 })).token;
  viewer = (await createToken({ name: `e2e-viewer-${Date.now()}`, role: "viewer", expiresInDays: 1 })).token;
});
test.after(async () => {
  await browser?.close();
  await pool.end();
});

async function signedIn(token, viewport = { width: 1366, height: 900 }) {
  const ctx = await browser.newContext({ viewport });
  const page = await ctx.newPage();
  const errors = [];
  page.on("pageerror", (e) => errors.push(e.message));
  await page.goto(`${BASE}/login`);
  await page.fill("#token", token);
  await page.click("button[type=submit]");
  await page.waitForURL((u) => !u.pathname.startsWith("/login"), { timeout: 15000 });
  return { ctx, page, errors };
}

const api = (path, token, init = {}) => fetch(`${BASE}${path}`, { ...init, headers: { authorization: `Bearer ${token}`, "content-type": "application/json", ...(init.headers || {}) } });

test("sign-in: a wrong token is refused, a valid one lands on the Command Center", { skip: SKIP }, async () => {
  const ctx = await browser.newContext();
  const page = await ctx.newPage();
  await page.goto(`${BASE}/`);
  await page.waitForURL(/\/login/);
  await page.fill("#token", "aeg_not_a_real_token");
  await page.click("button[type=submit]");
  await page.getByRole("alert").filter({ hasText: /invalid, expired or revoked/ }).waitFor({ timeout: 10000 });
  assert.match(page.url(), /\/login/);
  await ctx.close();

  const s = await signedIn(admin);
  await s.page.getByRole("heading", { name: "Command center" }).waitFor();
  assert.deepEqual(s.errors, []);
  await s.ctx.close();
});

test("an execution goes from queued to approved to COMPLETED through the UI, and its context is inspectable", { skip: SKIP, timeout: 300_000 }, async () => {
  const s = await signedIn(admin);
  const { page } = s;
  const res = await api("/api/executions", admin, {
    method: "POST",
    body: JSON.stringify({ task: "Inspect this repository, fix the failing tests and verify.", workspace: "demo-repo", mode: "autonomous", profile: "standard", provider: "mock" }),
  });
  assert.equal(res.status, 202, await res.clone().text());
  const { id } = await res.json();

  // It shows up live on the Command Center.
  await page.goto(`${BASE}/`);
  await page.locator(`a[href="/executions/${id}"]`).first().waitFor({ timeout: 30000 });

  // Approve whatever it asks for from the Approvals page until it finishes.
  const deadline = Date.now() + 240_000;
  let status;
  let approved = 0;
  for (;;) {
    status = (await (await api(`/api/executions/${id}`, admin)).json()).execution.status;
    if (["COMPLETED", "FAILED", "CANCELLED", "BUDGET_EXCEEDED"].includes(status)) break;
    assert.ok(Date.now() < deadline, `still ${status} after 4 minutes`);
    if (status === "WAITING_FOR_APPROVAL") {
      await page.goto(`${BASE}/approvals`);
      const btn = page.getByRole("button", { name: "Approve once" }).first();
      if (await btn.isVisible({ timeout: 5000 }).catch(() => false)) {
        await btn.click();
        approved++;
        await page.waitForTimeout(500);
      }
    } else await new Promise((r) => setTimeout(r, 750));
  }
  assert.equal(status, "COMPLETED");
  assert.ok(approved >= 1, "the run needed at least one human approval, given through the UI");

  // Execution page: the Context tab shows a profile for every model call.
  await page.goto(`${BASE}/executions/${id}`);
  await page.getByRole("button", { name: "Context", exact: true }).click();
  const list = page.getByRole("listbox", { name: "Model calls" });
  await list.waitFor();
  const calls = await list.getByRole("option").count();
  const ctx = await (await api(`/api/executions/${id}/context`, admin)).json();
  assert.equal(calls, ctx.profiled);
  assert.equal(ctx.profiled, ctx.calls.length);
  await list.getByRole("option").nth(2).click();
  await page.getByText("Total sent").waitFor();
  await page.getByText("Tools offered").waitFor();

  // The Changes tab still works next to it.
  await page.getByRole("button", { name: "Changes", exact: true }).click();
  await page.getByText(/pricing\.py/).first().waitFor({ timeout: 15000 });
  assert.deepEqual(s.errors, []);
  await s.ctx.close();
});

test("command palette: Ctrl+K finds pages and executions and is keyboard-operable", { skip: SKIP }, async () => {
  const s = await signedIn(admin);
  const { page } = s;
  await page.getByRole("heading", { name: "Command center" }).waitFor(); // hydrated: the shortcut listener is attached
  await page.keyboard.press("Control+k");
  const dialog = page.getByRole("dialog", { name: "Command palette" });
  await dialog.waitFor();
  await page.keyboard.type("security");
  await page.keyboard.press("Enter");
  await page.waitForURL(/\/security$/);
  await page.getByRole("heading", { name: "Security center" }).waitFor();
  assert.equal(await dialog.count(), 0, "palette closes after navigating");

  const latest = (await pool.query("SELECT id FROM executions WHERE kind = 'task' ORDER BY created_at DESC LIMIT 1")).rows[0].id;
  await page.keyboard.press("Control+k");
  await dialog.waitFor();
  assert.equal(await page.inputValue("[role=combobox]"), "", "a reopened palette starts empty (it used to keep the previous query)");
  await page.keyboard.type(latest);
  assert.equal(await page.inputValue("[role=combobox]"), latest);
  // Scoped to the dialog: the page behind it can have <option> elements of its own (the Security center's select).
  await dialog.getByRole("option", { name: new RegExp(latest) }).waitFor({ timeout: 15000 }).catch(async (e) => {
    const typed = await page.inputValue("[role=combobox]").catch(() => "?");
    throw new Error(`${e.message.split("\n")[0]} | typed: "${typed}" | palette: ${(await dialog.innerText().catch(() => "?")).replace(/\s+/g, " ").slice(0, 300)}`);
  });
  await page.keyboard.press("Enter");
  await page.waitForURL(new RegExp(`/executions/${latest}$`));

  await page.keyboard.press("Control+k");
  await dialog.waitFor();
  await page.keyboard.press("Escape");
  assert.equal(await dialog.count(), 0);
  assert.deepEqual(s.errors, []);
  await s.ctx.close();
});

test("Security center: admins see token hygiene, viewers do not, and the audit re-verification is shown", { skip: SKIP }, async () => {
  const a = await signedIn(admin);
  await a.page.goto(`${BASE}/security`);
  await a.page.getByText("API tokens").waitFor();
  await a.page.getByText(/most recent re-verified now/).waitFor();
  await a.page.selectOption("select[aria-label='Time window']", "1");
  await a.page.getByText(/actions blocked/i).waitFor();
  await a.ctx.close();

  const v = await signedIn(viewer);
  await v.page.goto(`${BASE}/security`);
  await v.page.getByText("Token hygiene is shown to admins only.").waitFor();
  assert.equal(await v.page.getByText("API tokens").count(), 0);
  const r = await api("/api/security", viewer);
  assert.equal((await r.json()).tokens, null);
  await v.ctx.close();
});

test("main pages render without errors or horizontal scrolling on a phone", { skip: SKIP }, async () => {
  const s = await signedIn(admin, { width: 390, height: 844 });
  for (const path of ["/", "/security", "/insights", "/executions", "/benchmarks", "/tools"]) {
    await s.page.goto(`${BASE}${path}`);
    await s.page.waitForLoadState("networkidle");
    const overflow = await s.page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
    assert.ok(overflow <= 1, `${path} scrolls horizontally by ${overflow}px`);
  }
  assert.deepEqual(s.errors, []);
  await s.ctx.close();
});
