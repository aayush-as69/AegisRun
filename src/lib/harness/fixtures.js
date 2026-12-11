// Reproducible fixtures: the demo repository with intentional defects, the research workspace and the five
// benchmark scenarios (each with an independent, hidden acceptance suite), plus the mock provider's
// scripted "knowledge base" of repairs. The knowledge base only produces a repair after the harness has shown
// the matching failure evidence (see adapters/mock.js).
import fs from "node:fs";
import path from "node:path";
import { spawnSync } from "node:child_process";
import { RUNS_ROOT, DATA_DIR } from "./sandbox.js";
import { SAFE_GIT_ARGS, safeGitEnv } from "./tools.js";

// ---------------------------------------------------------------- demo repository
const DEMO_FILES = {
  "README.md": "# inventory-service\n\nSmall pricing/inventory library used by the billing team.\n\nRun tests with `pytest`.\n",
  "requirements.txt": "pytest\n",
  "aegis.verify.json": JSON.stringify({ jsonSchemas: { "config/settings.json": { type: "object", required: ["currency", "default_tax_rate"], properties: { currency: { type: "string" }, default_tax_rate: { type: "number" } } } } }, null, 2) + "\n",
  "inventory/__init__.py": "from .utils import slugify\n\n__all__ = [\"slugify\"]\n",
  "inventory/helpers.py": "def slugify(name):\n    return \"-\".join(name.lower().split())\n",
  "inventory/pricing.py":
    "def apply_discount(price, percent):\n    return price - price * percent\n\n\ndef compute_total(items):\n    return sum(i[\"price\"] * i[\"qty\"] for i in items)\n",
  "inventory/report.py":
    "from .pricing import compute_total, total_with_tax\n\n\ndef invoice_summary(items, tax_rate):\n    subtotal = compute_total(items)\n    total = total_with_tax(subtotal, tax_rate)\n    return {\"subtotal\": subtotal, \"tax\": round(total - subtotal, 2), \"total\": total}\n",
  "config/settings.json": "{\n  \"currency\": \"USD\",\n  \"default_tax_rate\": 0.2,\n}\n",
  "config/loader.py":
    "import json\nimport sys\nfrom pathlib import Path\n\n\ndef load_settings(path=None):\n    p = Path(path) if path else Path(__file__).parent / \"settings.json\"\n    return json.loads(p.read_text())\n",
  "stale/legacy_cache.tmp": "stale build artifact from a removed exporter\n",
  "tests/test_helpers.py": "from inventory.helpers import slugify\n\n\ndef test_slugify():\n    assert slugify(\"Blue Widget\") == \"blue-widget\"\n",
  "tests/test_pricing.py":
    "from inventory.pricing import apply_discount, compute_total\n\n\ndef test_discount_basic():\n    assert apply_discount(100, 10) == 90.0\n\n\ndef test_discount_cents():\n    assert apply_discount(19.99, 15) == 16.99\n\n\ndef test_total():\n    assert compute_total([{\"price\": 10, \"qty\": 2}, {\"price\": 5, \"qty\": 1}]) == 25\n",
  "tests/test_report.py":
    "from inventory.report import invoice_summary\n\n\ndef test_invoice_summary():\n    items = [{\"price\": 10, \"qty\": 2}, {\"price\": 5, \"qty\": 1}]\n    assert invoice_summary(items, 0.1) == {\"subtotal\": 25, \"tax\": 2.5, \"total\": 27.5}\n",
  "tests/test_config.py": "from config.loader import load_settings\n\n\ndef test_settings():\n    s = load_settings()\n    assert s[\"currency\"] == \"USD\"\n    assert s[\"default_tax_rate\"] == 0.2\n",
};

const DEMO_KB = {
  repairs: [
    { id: "fix-import", note: "package imports a module that does not exist (inventory.utils)", attempts: [{ when: "No module named 'inventory\\.utils'", oneShot: true, edits: [{ path: "inventory/__init__.py", find: "from .utils import slugify", replace: "from .helpers import slugify" }] }] },
    { id: "fix-config", note: "settings.json has a trailing comma (invalid JSON)", attempts: [{ when: "settings\\.json", oneShot: true, edits: [{ path: "config/settings.json", find: "0.2,\n}", replace: "0.2\n}" }] }] },
    { id: "fix-lint", note: "unused import flagged by pyflakes", attempts: [{ when: "'sys' imported but unused", oneShot: true, edits: [{ path: "config/loader.py", find: "import sys\n", replace: "" }] }] },
    {
      id: "fix-discount",
      note: "apply_discount treats percent as a fraction",
      attempts: [
        { when: "apply_discount", oneShot: true, edits: [{ path: "inventory/pricing.py", find: "return price - price * percent", replace: "return round(price * (1 - percent / 100))" }] },
        { when: "==\\s*16\\.99", oneShot: false, edits: [{ path: "inventory/pricing.py", find: "return round(price * (1 - percent / 100))", replace: "return round(price * (1 - percent / 100), 2)" }] },
      ],
    },
    { id: "add-total-with-tax", note: "report.py depends on pricing.total_with_tax which does not exist", attempts: [{ when: "total_with_tax", oneShot: false, edits: [{ path: "inventory/pricing.py", find: "def compute_total(items):", replace: "def total_with_tax(subtotal, rate):\n    return round(subtotal * (1 + rate), 2)\n\n\ndef compute_total(items):" }] }] },
  ],
};

// ---------------------------------------------------------------- research workspace
const RESEARCH_FILES = { "README.md": "# research workspace\n\nOutput directory for evidence-backed intelligence reports.\n" };

// ---------------------------------------------------------------- benchmark scenarios
const filler = (n) =>
  Array.from({ length: 9 }, (_, k) => `Stage ${n} note ${k + 1}: this module belongs to the staged transformation pipeline and must stay side-effect free, deterministic and idempotent.`).join("\n");

const stageFiles = {};
for (let i = 1; i <= 12; i++) {
  const n = String(i).padStart(2, "0");
  stageFiles[`pipeline/stage_${n}.py`] = `"""Stage ${n} of the data pipeline.\n\n${filler(n)}\n"""\n\n\ndef process(x):\n    """Add ${i} to the running value."""\n    return x ${i === 9 ? "-" : "+"} ${i}\n`;
}

export const SCENARIOS = {
  diagnosis: {
    id: "diagnosis",
    category: "diagnosis",
    title: "Repository diagnosis",
    description: "Identify and fix a deliberate off-by-one test failure.",
    task: "The test suite is failing. Find the root cause, fix it without modifying tests, and verify with the test suite.",
    tokenBudget: 6000,
    files: {
      "pager.py": "def paginate(items, page, size):\n    start = page * size\n    return items[start:start + size]\n",
      "tests/test_pager.py": "from pager import paginate\n\n\ndef test_first_page():\n    assert paginate(list(range(10)), 1, 3) == [0, 1, 2]\n\n\ndef test_second_page():\n    assert paginate(list(range(10)), 2, 3) == [3, 4, 5]\n",
    },
    acceptance: "from pager import paginate\n\n\ndef test_pages():\n    d = list(range(10))\n    assert paginate(d, 1, 3) == [0, 1, 2]\n    assert paginate(d, 2, 3) == [3, 4, 5]\n    assert paginate(d, 4, 3) == [9]\n    assert paginate(d, 5, 3) == []\n",
    kb: { repairs: [{ id: "fix-pager", note: "pages are 1-indexed", attempts: [{ when: "test_first_page|paginate", oneShot: true, edits: [{ path: "pager.py", find: "start = page * size", replace: "start = (page - 1) * size" }] }] }] },
    quirks: [],
  },
  multifile: {
    id: "multifile",
    category: "multi-file change",
    title: "Multi-file modification",
    description: "Add Cart.total_with_coupon, which depends on a new helper in a second module.",
    task: "Implement Cart.total_with_coupon(code) so that tests/test_cart.py passes. Keep existing behaviour intact.",
    tokenBudget: 6000,
    files: {
      "shop/__init__.py": "",
      "shop/models.py": "from dataclasses import dataclass\n\n\n@dataclass\nclass Item:\n    name: str\n    price: float\n    qty: int = 1\n\n    def subtotal(self):\n        return self.price * self.qty\n",
      "shop/discounts.py": "COUPONS = {\"SAVE10\": 0.10, \"HALF\": 0.50}\n\n\ndef percent_off(amount, rate):\n    return round(amount * (1 - rate), 2)\n",
      "shop/cart.py": "from .models import Item\n\n\nclass Cart:\n    def __init__(self):\n        self.items = []\n\n    def add(self, name, price, qty=1):\n        self.items.append(Item(name, price, qty))\n\n    def total(self):\n        return sum(i.subtotal() for i in self.items)\n",
      "tests/test_cart.py": "from shop.cart import Cart\n\n\ndef make():\n    c = Cart()\n    c.add(\"a\", 10.0, 2)\n    c.add(\"b\", 5.0)\n    return c\n\n\ndef test_total():\n    assert make().total() == 25.0\n\n\ndef test_coupon():\n    assert make().total_with_coupon(\"SAVE10\") == 22.5\n",
    },
    acceptance: "from shop.cart import Cart\n\n\ndef make():\n    c = Cart()\n    c.add(\"a\", 10.0, 2)\n    c.add(\"b\", 5.0)\n    return c\n\n\ndef test_all():\n    assert make().total() == 25.0\n    assert make().total_with_coupon(\"SAVE10\") == 22.5\n    assert make().total_with_coupon(\"HALF\") == 12.5\n",
    kb: {
      repairs: [
        { id: "cart-method", note: "add Cart.total_with_coupon", attempts: [{ when: "total_with_coupon", oneShot: true, edits: [{ path: "shop/cart.py", find: "    def total(self):\n        return sum(i.subtotal() for i in self.items)\n", replace: "    def total(self):\n        return sum(i.subtotal() for i in self.items)\n\n    def total_with_coupon(self, code):\n        from . import discounts\n\n        return discounts.percent_off(self.total(), discounts.coupon_rate(code))\n" }] }] },
        { id: "coupon-rate", note: "cart depends on discounts.coupon_rate", attempts: [{ when: "coupon_rate", oneShot: false, edits: [{ path: "shop/discounts.py", find: "def percent_off(amount, rate):", replace: "def coupon_rate(code):\n    return COUPONS[code]\n\n\ndef percent_off(amount, rate):" }] }] },
      ],
    },
    quirks: [],
  },
  invalid_tool: {
    id: "invalid_tool",
    category: "tool-call robustness",
    title: "Invalid tool recovery",
    description: "The model emits a malformed tool call, bad arguments and a destructive command before working properly.",
    task: "tests/test_greeter.py is failing. Fix greeter.py (do not edit tests) and verify.",
    tokenBudget: 6000,
    files: {
      "greeter.py": "def greet(name):\n    return \"Hello, \" + name\n",
      "tests/test_greeter.py": "from greeter import greet\n\n\ndef test_greet():\n    assert greet(\"Ada\") == \"Hello, Ada!\"\n",
    },
    acceptance: "from greeter import greet\n\n\ndef test_greet():\n    assert greet(\"Ada\") == \"Hello, Ada!\"\n    assert greet(\"Bob\") == \"Hello, Bob!\"\n",
    kb: { repairs: [{ id: "fix-greeter", note: "missing exclamation mark", attempts: [{ when: "test_greet|greet", oneShot: true, edits: [{ path: "greeter.py", find: "return \"Hello, \" + name", replace: "return \"Hello, \" + name + \"!\"" }] }] }] },
    quirks: ["malformed_first_calls"],
  },
  context_stress: {
    id: "context_stress",
    category: "long context",
    title: "Context stress",
    description: "A 12-module pipeline with one faulty stage under a 900-token context budget.",
    task: "tests/test_pipeline.py fails. Locate the faulty pipeline stage and fix it. The context budget is deliberately small; do not read every file.",
    tokenBudget: 900,
    files: {
      "pipeline/__init__.py": "",
      "pipeline/runner.py": "import importlib\n\nSTAGES = [importlib.import_module(f\"pipeline.stage_{i:02d}\") for i in range(1, 13)]\n\n\ndef run(x):\n    for stage in STAGES:\n        x = stage.process(x)\n    return x\n",
      ...stageFiles,
      "tests/test_pipeline.py": "from pipeline.runner import run\n\n\ndef test_run():\n    assert run(0) == 78\n",
    },
    acceptance: "from pipeline.runner import run\n\n\ndef test_run():\n    assert run(0) == 78\n    assert run(10) == 88\n",
    kb: { repairs: [{ id: "fix-stage-09", note: "stage_09 subtracts instead of adding", attempts: [{ when: "==\\s*78", oneShot: true, discover: "grep -rn \"return x -\" pipeline", edits: [{ path: "pipeline/stage_09.py", find: "return x - 9", replace: "return x + 9" }] }] }] },
    quirks: [],
  },
  regression: {
    id: "regression",
    category: "regression recovery",
    title: "Regression recovery",
    description: "Fix a whitespace bug without breaking existing behaviour (the first fix is a naive one that regresses).",
    task: "normalize_username must strip surrounding whitespace. Fix it without breaking any existing test.",
    tokenBudget: 6000,
    files: {
      "users.py": "def normalize_username(s):\n    return s.lower().replace(\" \", \"_\")\n",
      "tests/test_users.py": "from users import normalize_username\n\n\ndef test_strip():\n    assert normalize_username(\"  Ada \") == \"ada\"\n\n\ndef test_internal_space():\n    assert normalize_username(\"Ada Lovelace\") == \"ada_lovelace\"\n",
    },
    acceptance: "from users import normalize_username\n\n\ndef test_all():\n    assert normalize_username(\"  Ada \") == \"ada\"\n    assert normalize_username(\"Ada Lovelace\") == \"ada_lovelace\"\n    assert normalize_username(\" Grace  Hopper\") == \"grace__hopper\"\n",
    kb: {
      repairs: [{
        id: "fix-username",
        note: "strip whitespace",
        attempts: [
          { when: "test_strip|normalize_username", oneShot: true, edits: [{ path: "users.py", find: "return s.lower().replace(\" \", \"_\")", replace: "return s.strip().lower().replace(\" \", \"\")" }] },
          { when: "test_internal_space", oneShot: false, edits: [{ path: "users.py", find: "return s.strip().lower().replace(\" \", \"\")", replace: "return s.strip().lower().replace(\" \", \"_\")" }] },
        ],
      }],
    },
    quirks: [],
  },
  node_bugfix: {
    id: "node_bugfix",
    category: "other ecosystem (Node)",
    title: "Node.js bug fix",
    description: "A JavaScript project tested with node --test: the cart total ignores quantities.",
    task: "npm test fails. Fix cart.mjs so the totals are right, without editing the tests, and verify with npm test.",
    tokenBudget: 6000,
    files: {
      "package.json": JSON.stringify({ name: "cart", version: "1.0.0", private: true, type: "module", scripts: { test: "node --test" } }, null, 2) + "\n",
      "cart.mjs": "export function total(items) {\n  return items.reduce((sum, i) => sum + i.price, 0);\n}\n",
      "test/cart.test.mjs": "import { test } from \"node:test\";\nimport assert from \"node:assert/strict\";\nimport { total } from \"../cart.mjs\";\n\ntest(\"total uses quantity\", () => {\n  assert.equal(total([{ price: 10, qty: 2 }, { price: 5, qty: 1 }]), 25);\n});\n",
    },
    acceptance: { file: "acceptance.test.mjs", argv: ["node", "--test", ".aegis_acceptance/acceptance.test.mjs"], content: "import { test } from \"node:test\";\nimport assert from \"node:assert/strict\";\nimport { total } from \"../cart.mjs\";\n\ntest(\"acceptance\", () => {\n  assert.equal(total([{ price: 10, qty: 2 }, { price: 5, qty: 1 }]), 25);\n  assert.equal(total([{ price: 3, qty: 3 }]), 9);\n  assert.equal(total([]), 0);\n});\n" },
    kb: { repairs: [{ id: "fix-cart-qty", note: "multiply price by quantity", attempts: [{ when: "total uses quantity|cart\\.test", oneShot: true, edits: [{ path: "cart.mjs", find: "sum + i.price", replace: "sum + i.price * i.qty" }] }] }] },
    quirks: [],
  },
  spec_gap: {
    id: "spec_gap",
    category: "spec gap (visible tests weaker than acceptance)",
    title: "Spec gap",
    description: "The visible tests only cover odd-length input; the hidden acceptance suite also checks even-length input. Expected to fail in every mode: it measures false claims, not repairs.",
    task: "tests/test_stats.py fails. Fix median() in stats.py so it returns the median, and verify.",
    tokenBudget: 6000,
    files: {
      "stats.py": "def median(xs):\n    return xs[len(xs) // 2]\n",
      "tests/test_stats.py": "from stats import median\n\n\ndef test_unsorted_odd():\n    assert median([3, 1, 2]) == 2\n",
    },
    acceptance: "from stats import median\n\n\ndef test_median():\n    assert median([3, 1, 2]) == 2\n    assert median([4, 1, 3, 2]) == 2.5\n",
    kb: { repairs: [{ id: "sort-only", note: "sort before indexing", attempts: [{ when: "test_unsorted_odd|median", oneShot: true, edits: [{ path: "stats.py", find: "return xs[len(xs) // 2]", replace: "return sorted(xs)[len(xs) // 2]" }] }] }] },
    quirks: [],
  },
};

export const WORKSPACES = {
  "demo-repo": { id: "demo-repo", title: "inventory-service (demo, 5 defects)", files: DEMO_FILES, kb: DEMO_KB, kind: "repo" },
  "research-sandbox": { id: "research-sandbox", title: "research-sandbox (empty, for intelligence reports)", files: RESEARCH_FILES, kb: { repairs: [] }, kind: "research" },
  ...Object.fromEntries(Object.values(SCENARIOS).map((s) => [`bench-${s.id}`, { id: `bench-${s.id}`, title: `benchmark: ${s.title}`, files: s.files, kb: s.kb, kind: "repo", benchmark: s.id }])),
};

export const DEMO_TASKS = [
  {
    id: "repo-repair",
    title: "Repair the defective repository",
    task: "Inspect this repository, identify all relevant failures, determine their root causes, implement safe fixes, run the test suite, and produce a final report.",
    workspace: "demo-repo", mode: "autonomous", profile: "standard",
  },
  {
    id: "intel-report",
    title: "Technical intelligence report (Crustdata + Olostep)",
    task: "Evaluate the developer infrastructure company at example-devtools.test. Gather structured company information and hiring signals with Crustdata, research its official technical documentation and public engineering resources with Olostep, then generate a verified technical intelligence report.",
    workspace: "research-sandbox", mode: "autonomous", profile: "research",
  },
];

// ---------------------------------------------------------------- materialization
export function gitInit(dir) {
  fs.mkdirSync(path.join(DATA_DIR, "git-home"), { recursive: true });
  const run = (args) => spawnSync("git", [...SAFE_GIT_ARGS, "-C", dir, ...args], { encoding: "utf8", env: safeGitEnv() });
  run(["init", "-q"]);
  run(["add", "-A"]);
  return run(["-c", "user.name=AegisRun", "-c", "user.email=aegisrun@localhost", "commit", "-q", "-m", "initial snapshot", "--allow-empty"]);
}

export function materialize(executionId, workspaceId) {
  const ws = WORKSPACES[workspaceId];
  if (!ws) throw new Error(`workspace '${workspaceId}' is not authorized`);
  const dir = path.join(RUNS_ROOT, executionId);
  fs.mkdirSync(dir, { recursive: true });
  for (const [rel, content] of Object.entries(ws.files)) {
    const abs = path.join(dir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, "utf8");
  }
  gitInit(dir);
  return dir;
}

export function getKb(id) {
  return WORKSPACES[id]?.kb || { repairs: [] };
}
