import { defineConfig } from "vitest/config";

// `npm test` runs unit tests only (no hardware, no network).
// `npm run test:live` sets BAMBU_LIVE=1 and runs the read-only live checks instead.
const live = process.env.BAMBU_LIVE === "1";

export default defineConfig({
  test: {
    include: live ? ["test/live/**/*.test.ts"] : ["test/unit/**/*.test.ts"],
    environment: "node",
    passWithNoTests: live,
    // Real HA camera frames can take several seconds (HA grabs one from the printer's stream).
    testTimeout: live ? 30000 : 5000,
  },
});
