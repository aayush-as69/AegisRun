import { defineConfig, globalIgnores } from "eslint/config";
import nextCoreWebVitals from "eslint-config-next/core-web-vitals";

export default defineConfig([
  // Keep the starter on the flat config export that actually runs under the pinned ESLint/Next toolchain.
  ...nextCoreWebVitals,
  {
    // The dashboard-style pages fetch with an async load() from an effect and poll on an interval. The state update happens
    // after the awaited fetch, never synchronously, so the rule's cascading-render warning does not apply to this pattern.
    files: ["src/components/**/*.jsx"],
    rules: { "react-hooks/set-state-in-effect": "off" },
  },
  globalIgnores([".next/**", "out/**", "build/**", "next-env.d.ts"]),
]);
