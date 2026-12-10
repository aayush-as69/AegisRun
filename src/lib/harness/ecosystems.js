// Ecosystem detection and deterministic validators per ecosystem.
//
// Every validator is an argv run in the sandbox (no network) against the acceptance snapshot. Commands come from the
// harness, never from the model; for Node the scripts run are the ORIGINAL package.json scripts (restored from the vault
// in the snapshot), so an agent cannot rewrite "test" into "exit 0".
//
// A toolchain that is missing from the sandbox image makes the validator fail as an infrastructure problem: the
// acceptance gate treats "could not verify" as "not verified".
import fs from "node:fs";
import path from "node:path";

const has = (files, name) => files.includes(name);
const any = (files, re) => files.some((f) => re.test(f));
const readJson = (p) => {
  try {
    return JSON.parse(fs.readFileSync(p, "utf8"));
  } catch {
    return null;
  }
};

/** npm's placeholder test script fails by design; treat it as "no test script". */
const NPM_PLACEHOLDER = /no test specified/i;

export const ECOSYSTEMS = [
  {
    id: "python",
    detect: (files) => any(files, /\.py$/),
    // Python validators (pytest, syntax, imports, pyflakes) are implemented in verify.js.
    validators: () => [],
  },
  {
    id: "node",
    detect: (files) => has(files, "package.json"),
    validators(root) {
      const pkg = readJson(path.join(root, "package.json")) || {};
      const s = pkg.scripts || {};
      const out = [];
      const hasDeps = Object.keys({ ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) }).length > 0;
      if (hasDeps && !fs.existsSync(path.join(root, "node_modules"))) {
        out.push({ type: "node_dependencies", validator: "node_modules present", precheckFailure: "package.json declares dependencies but node_modules is missing; enable verification.install so the harness installs them (npm ci --ignore-scripts) before running" });
        return out;
      }
      if (s.test && !NPM_PLACEHOLDER.test(s.test)) out.push({ type: "npm_test", validator: "npm test", argv: ["npm", "test", "--silent"] });
      if (s.lint) out.push({ type: "npm_lint", validator: "npm run lint", argv: ["npm", "run", "lint", "--silent"] });
      if (s.typecheck) out.push({ type: "npm_typecheck", validator: "npm run typecheck", argv: ["npm", "run", "typecheck", "--silent"] });
      if (s.build) out.push({ type: "npm_build", validator: "npm run build", argv: ["npm", "run", "build", "--silent"] });
      if (!out.length) out.push({ type: "node_syntax", validator: "node --check over .js/.mjs/.cjs", argv: null, nodeSyntax: true });
      return out;
    },
  },
  {
    id: "go",
    detect: (files) => has(files, "go.mod"),
    validators: () => [
      { type: "go_build", validator: "go build ./...", argv: ["go", "build", "./..."] },
      { type: "go_vet", validator: "go vet ./...", argv: ["go", "vet", "./..."] },
      { type: "go_test", validator: "go test ./...", argv: ["go", "test", "./..."] },
    ],
  },
  {
    id: "rust",
    detect: (files) => has(files, "Cargo.toml"),
    validators: () => [
      { type: "cargo_test", validator: "cargo test --offline", argv: ["cargo", "test", "--offline", "--quiet"] },
      { type: "cargo_clippy", validator: "cargo clippy --offline -D warnings", argv: ["cargo", "clippy", "--offline", "--quiet", "--", "-D", "warnings"], optional: true },
    ],
  },
  {
    id: "java-maven",
    detect: (files) => has(files, "pom.xml"),
    validators: () => [{ type: "maven_test", validator: "mvn -o -q test", argv: ["mvn", "-o", "-q", "-B", "test"] }],
  },
  {
    id: "java-gradle",
    detect: (files) => has(files, "build.gradle") || has(files, "build.gradle.kts"),
    validators: (root) => [{ type: "gradle_test", validator: "gradle test --offline", argv: fs.existsSync(path.join(root, "gradlew")) ? ["sh", "./gradlew", "test", "--offline", "-q"] : ["gradle", "test", "--offline", "-q"] }],
  },
  {
    id: "c-cmake",
    detect: (files) => has(files, "CMakeLists.txt"),
    validators: () => [
      { type: "cmake_build", validator: "cmake configure + build", argv: ["sh", "-c", "cmake -S . -B /tmp/aegis-build -DCMAKE_BUILD_TYPE=Debug >/dev/null && cmake --build /tmp/aegis-build -j 2 && ctest --test-dir /tmp/aegis-build --output-on-failure"] },
    ],
  },
];

export function detectEcosystems(files) {
  return ECOSYSTEMS.filter((e) => e.detect(files)).map((e) => e.id);
}

export const ecosystemById = (id) => ECOSYSTEMS.find((e) => e.id === id);

/** Output that means the toolchain binary does not exist in the sandbox image. */
export const toolchainMissing = (r) => r.exitCode === 127 || /executable file not found|: not found$|No such file or directory.*(npm|go|cargo|mvn|gradle|cmake)/m.test(`${r.stdout}\n${r.stderr}`);

/** Dependency installation commands, run by the harness (never by the model) with network, scripts disabled. */
export function installPlan(root) {
  if (fs.existsSync(path.join(root, "package.json"))) {
    const pkg = readJson(path.join(root, "package.json")) || {};
    const deps = Object.keys({ ...(pkg.dependencies || {}), ...(pkg.devDependencies || {}) }).length;
    if (!deps) return [];
    return [{ ecosystem: "node", argv: fs.existsSync(path.join(root, "package-lock.json")) ? ["npm", "ci", "--ignore-scripts", "--no-audit", "--no-fund"] : ["npm", "install", "--ignore-scripts", "--no-audit", "--no-fund"] }];
  }
  return [];
}
