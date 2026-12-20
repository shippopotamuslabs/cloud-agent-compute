// ESLint flat config. Type-aware rules (recommendedTypeChecked) are
// the point: floating/misused promises in the daemon's async paths
// are lost-work bugs tsc does not flag. Legacy findings are held in
// eslint-suppressions.json (generated) so the gate is green today;
// burn-down tickets remove suppressions rule by rule.
import js from "@eslint/js";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: ["dist/**", "contracts/**"],
  },
  js.configs.recommended,
  tseslint.configs.recommendedTypeChecked,
  {
    // Type-aware linting needs the TS program; scope it to the TS
    // files the tsconfig actually includes.
    files: ["**/*.{ts,tsx,mts,cts}"],
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    files: ["**/*.js", "**/*.mjs", "**/*.cjs"],
    languageOptions: { globals: globals.node },
  },
  {
    // JS files are outside tsconfig's program, so type-aware rules
    // cannot run on them; lint them untyped.
    files: ["**/*.js", "**/*.mjs", "**/*.cjs"],
    ...tseslint.configs.disableTypeChecked,
  },
  {
    rules: {
      // Underscore-prefixed bindings are the repo's intentional-unused
      // convention (interface params like _workdir).
      "@typescript-eslint/no-unused-vars": [
        "error",
        {
          argsIgnorePattern: "^_",
          varsIgnorePattern: "^_",
          caughtErrorsIgnorePattern: "^_",
        },
      ],
    },
  },
);
