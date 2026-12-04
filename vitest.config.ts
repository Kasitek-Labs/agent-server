import { defineConfig } from "vitest/config";
export default defineConfig({
  test: {
    environment: "node",
    timeout: 30000,
    hookTimeout: 30000,
    exclude: ["**/node_modules/**", "dist/**", "sdk/**"],
    fileParallelism: false,
  },
});
