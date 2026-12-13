import fs from "node:fs";
import { createRequire } from "node:module";
import path from "node:path";
import os from "node:os";
import { fileURLToPath } from "node:url";
import { computeUiSourceDigest } from "../src/ui/static-assets.js";

const root = fileURLToPath(new URL("../", import.meta.url));
try {
  const distMetaPath = path.join(root, "src", "ui", "public-dist", ".build-meta.json");
  const expectedDigest = computeUiSourceDigest({
    publicDir: path.join(root, "src", "ui", "public"),
    uiDir: path.join(root, "src", "ui"),
  });
  let isFresh = false;
  if (fs.existsSync(distMetaPath)) {
    try {
      const meta = JSON.parse(fs.readFileSync(distMetaPath, "utf8"));
      isFresh = meta?.sourceDigest === expectedDigest;
    } catch {}
  }
  if (!isFresh) {
    const req = createRequire(import.meta.url);
    req.resolve("vite", { paths: [root] });
    const { buildWebUi } = await import("./build-web-ui.mjs");
    await buildWebUi({ silent: true });
  }
} catch {}
const pkg = JSON.parse(fs.readFileSync(path.join(root, "package.json"), "utf8"));
const output = fs.mkdtempSync(path.join(os.tmpdir(), "localmcp-npm-"));
for (const name of ["src", "bin", "README.md", "LICENSE", "NOTICE"]) {
  fs.cpSync(path.join(root, name), path.join(output, name), {
    recursive: true,
    filter: (srcPath) => {
      const rel = path.relative(root, srcPath).replace(/\\/g, "/");
      return rel !== "bin/cua-cache" && !rel.startsWith("bin/cua-cache/");
    },
  });
}
fs.chmodSync(path.join(output, "bin/cli.js"), 0o755);
const { version, license, author, homepage, bugs, repository, engines, dependencies } = pkg;
const bin = { localmcp: "bin/cli.js", "localmcp-cli": "bin/cli.js" };
fs.writeFileSync(path.join(output, "package.json"), JSON.stringify({
  name: "localmcp-cli", version, license, author, homepage, bugs, repository, engines, dependencies, type: "module", bin,
  files: ["bin/", "src/", "README.md", "LICENSE", "NOTICE"]
}, null, 2) + "\n");
console.log(output);
