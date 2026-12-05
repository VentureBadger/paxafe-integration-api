import { fileURLToPath } from "node:url";
import { defineConfig } from "vitest/config";

export default defineConfig({
  resolve: { alias: { "@": fileURLToPath(new URL("./src", import.meta.url)) } },
  test: {
    include: ["tests/**/*.test.ts"],
    // Integration tests share one database; run files serially.
    fileParallelism: false,
    coverage: { include: ["src/lib/**"], reporter: ["text", "html"] },
  },
});
