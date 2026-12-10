import { defineConfig } from "vitest/config";

// Separate from vite.config.js on purpose: that file reads `.port` and
// configures the dev proxy, none of which tests need.
export default defineConfig({
  test: {
    environment: "node",
    include: ["tests/**/*.test.js"],
    setupFiles: ["tests/setup.js"],
    // The server modules log heavily; keep test output readable.
    silent: true,
    restoreMocks: true,
    unstubGlobals: true,
  },
});
