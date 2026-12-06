import { expect, it } from "vite-plus/test";
import { cancel, status, submit, wait } from "../src/index.ts";

it("rejects every call until the runner exists", async () => {
  await expect(submit(["true"])).rejects.toThrow("not implemented");
  await expect(wait("x")).rejects.toThrow("not implemented");
  await expect(status()).rejects.toThrow("not implemented");
  await expect(cancel("x")).rejects.toThrow("not implemented");
});
