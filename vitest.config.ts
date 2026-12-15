import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    environment: "node",
    include: ["src/**/*.test.ts"],
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // Tests, shared contract suites and the process entry point (wiring only) are not measured.
      exclude: ["src/**/*.test.ts", "src/**/*.contract.ts", "src/server.ts"],
      reporter: ["text-summary", "json-summary", "lcov"],
      // A floor just under today's figures, so coverage cannot quietly erode. They are measured
      // without a database: the two ScyllaDB files only run in the integration tests, which take the
      // totals to roughly 92% lines / 80% branches. Raise these as coverage improves; never lower them
      // to make a failing build pass.
      thresholds: { statements: 86, branches: 79, functions: 85, lines: 89 },
    },
  },
});
