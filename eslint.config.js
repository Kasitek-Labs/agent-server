import js from "@eslint/js";
import tseslint from "typescript-eslint";

export default tseslint.config(
  { ignores: ["dist/**", "node_modules/**", "sdk/typescript/dist/**", "coverage/**", "ui/vendor/**", "docker/**"] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    files: ["ui/app.js"],
    languageOptions: {
      globals: {
        document: "readonly",
        fetch: "readonly",
        setTimeout: "readonly",
        clearTimeout: "readonly",
        setInterval: "readonly",
        clearInterval: "readonly",
        window: "readonly",
        URL: "readonly",
        URLSearchParams: "readonly",
        location: "readonly",
        history: "readonly",
        structuredClone: "readonly",
        navigator: "readonly",
        console: "readonly",
      },
    },
  },
  {
    files: ["scripts/**/*.mjs", "sdk/typescript/test/**/*.mjs"],
    languageOptions: {
      globals: {
        console: "readonly",
        Response: "readonly",
        ReadableStream: "readonly",
        TextEncoder: "readonly",
        process: "readonly",
        performance: "readonly",
        fetch: "readonly",
        setTimeout: "readonly",
      },
    },
  },
  {
    rules: {
      "@typescript-eslint/no-explicit-any": "off",
      "@typescript-eslint/no-require-imports": "off",
      "@typescript-eslint/no-unused-vars": ["warn", { argsIgnorePattern: "^_", varsIgnorePattern: "^_" }],
    },
  },
);
