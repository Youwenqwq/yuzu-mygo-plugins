import { execFileSync } from "node:child_process";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const entry = resolve(root, "src/index.ts");
const out = resolve(root, "index.js");

execFileSync(
  "bun",
  ["build", entry, "--outfile", out, "--format=esm", "--target=browser"],
  { stdio: "inherit", cwd: root },
);
console.log(`Built yuzu-jukebox -> ${out}`);
