import { expect, it } from "vite-plus/test";
import { version } from "../src/version.ts";

it("reads the version from package.json", () => {
  expect(version()).toMatch(/^\d+\.\d+\.\d+/);
});
