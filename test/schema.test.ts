import { expect, it } from "vite-plus/test";
import { JOB_SCHEMA } from "../src/schema.ts";

it("names the job document", () => {
  expect(JOB_SCHEMA).toBe("fleetjobs/job@1");
});
