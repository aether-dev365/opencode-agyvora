import parser from "@typescript-eslint/parser"

export default [
  {
    files: ["src/**/*.mjs", "scripts/**/*.mjs", "*.mjs", "*.tsx"],
    rules: {
      complexity: ["error", 18],
      "max-depth": ["error", 4],
      "no-dupe-else-if": "error",
      "no-duplicate-case": "error",
    },
  },
  { ignores: ["node_modules/**", "dist/**", ".superpowers/**", ".review/**"] },
  {
    files: ["**/*.mjs", "**/*.tsx"],
    rules: {
      "no-dupe-keys": "error",
      "no-duplicate-imports": ["error", { allowSeparateTypeImports: true }],
      "no-unreachable": "error",
      "no-unsafe-finally": "error",
      "no-async-promise-executor": "error",
      "no-fallthrough": "error",
      "no-constant-binary-expression": "error",
      "no-unused-vars": [
        "error",
        { args: "after-used", argsIgnorePattern: "^_", caughtErrors: "none", ignoreRestSiblings: true },
      ],
      "no-warning-comments": ["error", { terms: ["@ts-ignore", "@ts-nocheck"], location: "anywhere" }],
    },
  },
  {
    files: ["**/*.tsx"],
    languageOptions: { parser },
    rules: {
      "no-restricted-syntax": ["error", "TSAnyKeyword", "TSAsExpression > TSAsExpression"],
    },
  },
]
