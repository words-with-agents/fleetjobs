import { readFileSync } from "node:fs";

/** The version in the package's own package.json, which sits one folder above `src/` and `dist/`. */
export function version(): string {
  const pkg: unknown = JSON.parse(
    readFileSync(new URL("../package.json", import.meta.url), "utf8"),
  );
  if (
    typeof pkg === "object" &&
    pkg !== null &&
    "version" in pkg &&
    typeof pkg.version === "string"
  )
    return pkg.version;
  throw new Error("package.json has no version");
}
