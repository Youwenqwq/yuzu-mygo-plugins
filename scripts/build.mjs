import { execFileSync } from "node:child_process";
import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");

const targets = [
  {
    name: "yuzu-library",
    entry: resolve(root, "src/library/index.ts"),
    out: resolve(root, "plugins/yuzu-library/index.js"),
  },
  {
    name: "yuzu-room",
    entry: resolve(root, "src/room/index.ts"),
    out: resolve(root, "plugins/yuzu-room/index.js"),
  },
];

for (const target of targets) {
  mkdirSync(dirname(target.out), { recursive: true });
  execFileSync(
    "bun",
    [
      "build",
      target.entry,
      "--outfile",
      target.out,
      "--format=esm",
      "--target=browser",
    ],
    { stdio: "inherit", cwd: root },
  );
  console.log(`Built ${target.name} -> ${target.out}`);
}
