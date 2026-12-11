# Tool plugin and MCP guide

Files: `src/lib/harness/tool-registry.js` (manifests, validation, plugins), `src/lib/harness/mcp.js` (MCP client and
manager). Tests: `tests/unit/tool-registry.test.mjs`, `tests/unit/mcp.test.mjs`, `tests/integration/mcp-execution.test.mjs`.
See every tool and its manifest with `aegisrun tools`, `GET /api/tools`, or the **Tool registry** page.

## Manifests

Every tool — built-in, plugin or MCP — has a manifest. Policy, dispatch and recovery read it:

| Field | Meaning |
|---|---|
| `name` | `^[a-z][a-z0-9_]{1,63}$`; MCP tools are `mcp__<server>__<tool>` |
| `version` | semver; recorded on every `tool.started` event |
| `description` | shown to the model |
| `inputSchema` | JSON schema (`type: "object"`); arguments are validated before policy runs |
| `outputSchema` | optional; plugin outputs that do not match fail the call |
| `permissions` | from `fs:read`, `fs:write`, `fs:delete`, `exec:sandbox`, `net:external`, `mcp`; checked against the execution's profile |
| `risk` | `LOW`…`CRITICAL`; HIGH and CRITICAL always need approval |
| `timeoutMs` | hard limit per call (100 ms–10 min) |
| `sideEffect` | `none`, `workspace` (recoverable via snapshots and re-verification) or `external` (not recoverable) |
| `idempotent` | whether repeating the call has the same effect |

Validation refuses unknown permissions, collisions with existing tools (built-ins can never be replaced), external side
effects without a network or MCP permission, and **non-idempotent external tools below HIGH risk**.

### Retries of non-idempotent external actions

Before a tool with `sideEffect: external` and `idempotent: false` runs, the harness looks for earlier attempts of the
exact same action (same action hash) in the execution's event log: one that succeeded, failed, or was interrupted with
an unknown outcome (for example, a worker crashed mid-call). If there is one, the call is never retried automatically: it
goes to the approval queue with the earlier outcomes in the reason ("reconcile before approving"), and a
`tool.reconciliation_required` event is recorded.

## Plugins

Set `AEGIS_PLUGIN_DIR` to a directory of `.mjs`/`.js` files, each exporting:

```js
export default {
  manifest: {
    name: "word_count", version: "1.0.0", description: "Count words in a string.",
    inputSchema: { type: "object", required: ["text"], properties: { text: { type: "string" } } },
    outputSchema: { type: "object", required: ["words"], properties: { words: { type: "integer" } } },
    permissions: [], risk: "LOW", timeoutMs: 1000, sideEffect: "none", idempotent: true,
  },
  async run(args, ctx) {            // ctx.root = the execution's workspace; use the sandbox for anything that executes
    return { ok: true, output: JSON.stringify({ words: args.text.split(/\s+/).length }) };
  },
};
```

A broken plugin is reported (`plugins.loaded` event, `/api/tools`, Tool registry page) and does not stop the others.
**Plugins are trusted server code** installed by an operator: they run in the worker process. Their output is still
treated as untrusted data.

## Where tools are offered

The model is not shown every tool on every call (see [`CONTEXT_ENGINEERING.md`](CONTEXT_ENGINEERING.md)). Plugin tools
and tools of MCP servers enabled for an execution are offered in inspect, fix, custom and research steps, not in
baseline, cleanup or verify. They are described to the model in compact form (name, first sentence of the description,
argument signature) when it chooses a tool, and with the full `inputSchema` when it fills in arguments, so write the
first sentence of `description` to stand on its own.

`pattern` in a plugin's `inputSchema` is enforced. In an MCP server's schema it is removed at registration and not
enforced, because the host would otherwise evaluate a regular expression chosen by the server.

## MCP servers

Operators register servers in a JSON file named by `AEGIS_MCP_CONFIG`:

```json
{ "servers": {
  "docs": {
    "command": ["node", "server.mjs"],
    "isolation": "sandbox",
    "mountDir": "/opt/mcp/docs",
    "network": false,
    "env": { "DOCS_TOKEN": "${env:DOCS_TOKEN}" },
    "allowTools": ["search"],
    "tools": { "search": { "risk": "MEDIUM", "sideEffect": "none", "idempotent": true } },
    "timeoutMs": 30000
  }
} }
```

An execution uses a server only if it asks for it: `mcpServers: ["docs"]` (API, SDK, `aegisrun.yaml`). Unknown servers
are rejected at creation. Otherwise the server's tools are neither shown to the model nor callable.

| Control | Implementation |
|---|---|
| Explicit registration | only servers in the config file exist |
| Tool discovery | `tools/list` (with pagination) at connect time |
| Capability allowlist | only `allowTools` are registered; everything else is reported as *withheld*; allowlisted tools missing on the server are reported |
| Conservative defaults | `risk: HIGH`, `sideEffect: external`, `idempotent: false` unless overridden per tool |
| Isolation | `sandbox` (default): the server runs in the sandbox image with no network (unless `network: true`), read-only root, dropped capabilities, PID and memory limits, `mountDir` read-only at `/mcp`; refused if no Docker sandbox is available. `host` must be chosen explicitly. |
| Credential isolation | the server gets only the variables listed in `env`, resolved from `${env:NAME}`; values travel through the environment, never the command line; nothing else (database URL, API keys) is inherited |
| Schema validation | the server's `inputSchema` is enforced on arguments before policy; schemas over 20 KB are refused |
| Tool-level approval | per-tool `risk` feeds the normal policy; HIGH/CRITICAL need approval; the `mcp` permission is granted only to executions that enabled a server |
| Untrusted metadata | tool descriptions and every `description`/`title` inside schemas are cleaned and **withheld if they look like a prompt injection** (`mcp.description_withheld` event) |
| Untrusted output | results are scanned for prompt injection (flagged lines removed), capped at 64 KB and wrapped as external data |
| Health | `ping`; `aegisrun mcp --health`, `GET /api/tools?health=1`; a crashed server restarts on next use, at most 3 times per 5 minutes, then calls fail with the reason |
| Lifecycle | one server process per worker; stopped (and its container removed) on worker shutdown |

Not supported: HTTP/SSE transports, server-initiated requests (sampling, roots), resources and prompts.
