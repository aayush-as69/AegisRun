// Crustdata service module (API version 2025-11-01).
// Auth: `Authorization: Bearer <CRUSTDATA_API_KEY>` + `x-api-version: 2025-11-01`. Key stays server-side.
// Mode: AEGIS_INTEGRATION_MODE = auto (live if key present, else labelled mock) | live | mock
import { sleep } from "../util.js";

const BASE = process.env.CRUSTDATA_BASE_URL || "https://api.crustdata.com";
export const CRUSTDATA_API_VERSION = "2025-11-01";

export function crustdataMode() {
  const m = process.env.AEGIS_INTEGRATION_MODE || "auto";
  const hasKey = Boolean(process.env.CRUSTDATA_API_KEY);
  if (m === "mock") return "mock";
  if (m === "live") return hasKey ? "live" : "unavailable";
  return hasKey ? "live" : "mock";
}

export function crustdataStatus() {
  return { configured: Boolean(process.env.CRUSTDATA_API_KEY), mode: crustdataMode(), baseUrl: BASE, apiVersion: CRUSTDATA_API_VERSION };
}

const MOCK = {
  company: {
    crustdata_company_id: 0,
    basic_info: { name: "Example DevTools Inc.", primary_domain: "example-devtools.test", year_founded: 2019, company_type: "Privately Held" },
    headcount: { total: 212, growth_percent: { "6m": 14.2, "12m": 31.0 } },
    funding: { last_round_type: "series_b" },
    hiring: { open_roles_total: 18, engineering_roles: 11 },
  },
  people: [
    { crustdata_person_id: 0, basic_profile: { name: "Avery Example (mock)", headline: "VP Engineering" }, title: "VP Engineering" },
    { crustdata_person_id: 0, basic_profile: { name: "Jordan Sample (mock)", headline: "Head of Platform" }, title: "Head of Platform" },
  ],
  jobs: [
    { job_details: { title: "Senior Backend Engineer", url: "https://example-devtools.test/careers/backend" }, location: { raw: "Remote" } },
    { job_details: { title: "Staff Infrastructure Engineer", url: "https://example-devtools.test/careers/infra" }, location: { raw: "Berlin" } },
  ],
};

function mockResponse(endpoint, body) {
  const data =
    endpoint === "/company/enrich"
      ? [{ matched_on: (body.domains || body.names || ["mock"])[0], match_type: "domain", matches: [{ confidence_score: 1, company_data: MOCK.company }] }]
      : endpoint === "/company/identify"
        ? [{ matched_on: (body.domains || ["mock"])[0], matches: [{ crustdata_company_id: 0, basic_info: MOCK.company.basic_info }] }]
        : endpoint === "/company/search"
          ? { companies: [{ crustdata_company_id: 0, basic_info: MOCK.company.basic_info, headcount: MOCK.company.headcount }], next_cursor: null, total_count: null }
          : endpoint === "/person/search"
            ? { profiles: MOCK.people, next_cursor: null, total_count: MOCK.people.length }
            : endpoint === "/person/enrich"
              ? [{ matched_on: "mock", matches: [{ confidence_score: 1, person_data: MOCK.people[0] }] }]
              : { job_listings: MOCK.jobs, next_cursor: null, total_count: MOCK.jobs.length };
  return { ok: true, status: 200, data, meta: { source: "crustdata", endpoint, apiVersion: CRUSTDATA_API_VERSION, retrievedAt: new Date().toISOString(), latencyMs: 1, mock: true, provenance: "MOCK FIXTURE — not real Crustdata data", attempts: 1 } };
}

const SHAPES = {
  "/company/enrich": (d) => Array.isArray(d),
  "/company/identify": (d) => Array.isArray(d),
  "/company/search": (d) => d && Array.isArray(d.companies),
  "/person/search": (d) => d && Array.isArray(d.profiles),
  "/person/enrich": (d) => Array.isArray(d),
  "/job/search": (d) => d && Array.isArray(d.job_listings),
};

async function call(endpoint, body, { retries = 2, timeoutMs = 25000 } = {}) {
  const mode = crustdataMode();
  if (mode === "mock") return mockResponse(endpoint, body);
  if (mode === "unavailable") return { ok: false, errorClass: "not_configured", error: "CRUSTDATA_API_KEY is not set and AEGIS_INTEGRATION_MODE=live", meta: { source: "crustdata", endpoint } };
  const started = Date.now();
  let attempt = 0;
  for (;;) {
    attempt++;
    try {
      const res = await fetch(BASE + endpoint, {
        method: "POST",
        headers: { Authorization: `Bearer ${process.env.CRUSTDATA_API_KEY}`, "Content-Type": "application/json", "x-api-version": CRUSTDATA_API_VERSION },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(timeoutMs),
      });
      const text = await res.text();
      let json = null;
      try {
        json = JSON.parse(text);
      } catch {}
      const meta = { source: "crustdata", endpoint, apiVersion: CRUSTDATA_API_VERSION, retrievedAt: new Date().toISOString(), latencyMs: Date.now() - started, mock: false, attempts: attempt };
      if (res.ok) {
        if (!json || !SHAPES[endpoint](json)) return { ok: false, errorClass: "invalid_response", error: "response did not match the expected schema", meta };
        return { ok: true, status: res.status, data: json, meta };
      }
      if ((res.status === 429 || res.status >= 500) && attempt <= retries) {
        const ra = Number(res.headers.get("retry-after"));
        await sleep(ra > 0 ? Math.min(ra * 1000, 10000) : 500 * 2 ** attempt);
        continue;
      }
      const cls = res.status === 401 || res.status === 403 ? "auth" : res.status === 429 ? "rate_limited" : res.status >= 500 ? "api_unavailable" : "api_error";
      return { ok: false, status: res.status, errorClass: cls, error: `Crustdata HTTP ${res.status}: ${String(text).slice(0, 300)}`, meta };
    } catch (e) {
      if (attempt <= retries) {
        await sleep(500 * 2 ** attempt);
        continue;
      }
      return { ok: false, errorClass: "network", error: `Crustdata request failed: ${e.message}`, meta: { source: "crustdata", endpoint, latencyMs: Date.now() - started, attempts: attempt } };
    }
  }
}

export const crustdata = {
  identify: ({ domain, name }) => call("/company/identify", domain ? { domains: [domain] } : { names: [name] }),
  companyEnrich: ({ domain, name, fields }) =>
    call("/company/enrich", { ...(domain ? { domains: [domain] } : { names: [name] }), fields: fields || ["basic_info", "headcount", "funding", "hiring"] }),
  companySearch: ({ query, limit = 5 }) =>
    call("/company/search", { search: { query, mode: "hybrid" }, fields: ["basic_info.name", "basic_info.primary_domain", "headcount.total"], limit }),
  personSearch: ({ domain, title, limit = 5 }) =>
    call("/person/search", {
      filters: { op: "and", conditions: [
        { field: "experience.employment_details.current.company_website_domain", type: "=", value: domain },
        { field: "experience.employment_details.current.title", type: "(.)", value: title || "VP Engineering" },
      ] },
      limit,
    }),
  personEnrich: ({ profileUrl }) => call("/person/enrich", { professional_network_profile_urls: [profileUrl] }),
  jobSearch: ({ domain, title, limit = 10 }) =>
    call("/job/search", {
      filters: { op: "and", conditions: [
        { field: "company.basic_info.primary_domain", type: "=", value: domain },
        ...(title ? [{ field: "job_details.title", type: "[.]", value: title }] : []),
      ] },
      fields: ["job_details.title", "job_details.url", "company.basic_info.name", "location.raw", "metadata.date_added"],
      sorts: [{ field: "metadata.date_added", order: "desc" }],
      limit,
    }),
};
