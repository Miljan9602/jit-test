/**
 * ESLint 10 flat config.
 *
 * Two tiers deliberately: the type-aware `strictTypeChecked` set is what catches the bugs that
 * matter in an async indexer — a floating `notify()` or an unawaited `setMeta` is a silently
 * dropped side effect in a service whose whole premise is that the watermark never lies. Prettier
 * is NOT run through ESLint; formatting is a separate concern and eslint-config-prettier only
 * turns off the rules that would fight it.
 */
import eslint from "@eslint/js";
import tseslint from "typescript-eslint";
import prettier from "eslint-config-prettier/flat";

export default tseslint.config(
  { ignores: ["dist/", "node_modules/", "**/*.js"] },
  eslint.configs.recommended,
  tseslint.configs.strictTypeChecked,
  tseslint.configs.stylisticTypeChecked,
  {
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      /* Ports and row shapes are unions and intersections; `type` also can't be reopened by a
         third-party .d.ts the way an interface can. */
      "@typescript-eslint/consistent-type-definitions": ["error", "type"],
      /* verbatimModuleSyntax erases `import type` 1:1, so this makes the runtime import graph
         literally visible in source. */
      "@typescript-eslint/consistent-type-imports": "error",
      /* The headline rule. An unawaited promise here is a lost episode or an unreleased client. */
      "@typescript-eslint/no-floating-promises": "error",
      "@typescript-eslint/no-misused-promises": "error",
      "@typescript-eslint/no-non-null-assertion": "error",
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_", caughtErrorsIgnorePattern: "^_" },
      ],
      /* console is the logger's own transport; everywhere else must go through the seam so
         redaction and structure are not optional. */
      "no-console": "error",
      /* Interpolating a number or a bigint is not a defect — this codebase formats block
         numbers, ticks and USD figures into strings constantly. Objects and nullables still
         error, which is the case the rule actually protects against. */
      "@typescript-eslint/restrict-template-expressions": [
        "error",
        { allowNumber: true, allowBoolean: true },
      ],
      "@typescript-eslint/restrict-plus-operands": [
        "error",
        { allowNumberAndString: true },
      ],
    },
  },
  {
    /* The logger IS the console seam; the boot paths print actionable fixes before a logger
       exists (or when the process is about to exit non-zero and stdout is all there is). */
    files: [
      "packages/shared/src/logger.ts",
      "packages/shared/src/db.ts",
      "packages/shared/src/config.ts",
      "packages/shared/src/doctor.ts",
      "packages/shared/src/migrate.ts",
      "packages/*/src/main.ts",
    ],
    rules: { "no-console": "off" },
  },
  {
    /* The browser bundle has no Node globals and no logger; it is also the one place `any` from
       a JSON response is unavoidable without duplicating every server type. */
    files: ["apps/web/**/*.ts"],
    rules: {
      "no-console": "off",
      "@typescript-eslint/no-unsafe-assignment": "off",
      "@typescript-eslint/no-unsafe-member-access": "off",
      "@typescript-eslint/no-unsafe-argument": "off",
    },
  },
  prettier,
);
