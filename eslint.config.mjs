import { defineConfig, globalIgnores } from "eslint/config";
import nextVitals from "eslint-config-next/core-web-vitals";
import nextTs from "eslint-config-next/typescript";

const eslintConfig = defineConfig([
  ...nextVitals,
  ...nextTs,
  // shadcn base-nova scaffold (components/ui/*) uses the embla/carousel
  // setState-in-effect pattern by design. Keep the strict rule for our own
  // feature/layout code.
  {
    files: ["components/ui/**"],
    rules: {
      "react-hooks/set-state-in-effect": "off",
    },
  },
  // The driver-switch facades in lib/db/repos name their local driver check
  // `useSupabase()`. It is a plain boolean read of the configured DB driver, not
  // a React hook, but the name makes react-hooks/rules-of-hooks flag every call
  // site. The rule stays on everywhere else.
  {
    files: ["lib/db/repos/*-switch.ts"],
    rules: {
      "react-hooks/rules-of-hooks": "off",
    },
  },
  // Override default ignores of eslint-config-next.
  globalIgnores([
    // Default ignores of eslint-config-next:
    ".next/**",
    "out/**",
    "build/**",
    "next-env.d.ts",
  ]),
]);

export default eslintConfig;
