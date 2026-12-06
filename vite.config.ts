import { defineConfig, type UserConfig } from "vite-plus";

const config: UserConfig = defineConfig({
  // ESM with types, one entry per subpath export and the bin, and publint on the result. One file per
  // source module, so a bundler that takes one function from an entry loads only the modules it needs.
  pack: {
    entry: {
      index: "src/index.ts",
      schedule: "src/schedule.ts",
      schema: "src/schema.ts",
      cli: "src/cli.ts",
      // Not an export: the detached process `submit` starts for each job.
      supervisor: "src/supervisor.ts",
      // Not an export: the transport sends it to a host and runs it there.
      host: "src/host.ts",
    },
    unbundle: true,
    platform: "node",
    format: ["esm"],
    fixedExtension: true,
    dts: true,
    clean: true,
    publint: true,
  },
  test: {
    // On shared CI runners a test that races a timeout or a killed process can lose to a slow
    // machine now and then. A retry runs it again in a fresh temporary folder.
    retry: process.env.CI ? 2 : 0,
    projects: [
      { extends: true, test: { name: "unit", include: ["test/**/*.test.ts"] } },
      // Drives a real fleetjobs binary on this machine and on servarica: `pnpm test:live`, never in CI.
      {
        extends: true,
        test: {
          name: "live",
          include: ["test/live/**/*.live.ts"],
          fileParallelism: false,
          testTimeout: 120_000,
          hookTimeout: 60_000,
        },
      },
    ],
  },
  staged: {
    "*": "vp check --fix",
  },
  // docs/ is a Nuxt app with its own style, checked by its build and Vite Doctor.
  fmt: { ignorePatterns: ["**/dist/**", "docs/**"] },
  lint: {
    ignorePatterns: ["**/dist/**", "docs/**"],
    options: { typeAware: true, typeCheck: false },
    overrides: [{ files: ["src/**"], rules: { "typescript/no-explicit-any": "error" } }],
  },
});

export default config;
