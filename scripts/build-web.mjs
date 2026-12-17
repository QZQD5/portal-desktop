import { build } from "vite";
import { build as bundle } from "esbuild";
import pkg from "../package.json" with { type: "json" };
import { copyFile, writeFile } from "node:fs/promises";
import path from "node:path";
import { writeWebLicenses } from "./third-party-licenses.mjs";

const result = await build({ configFile: path.resolve("vite.web.config.mjs") });
// Include ws in the standalone server so deployments still need only Node.
const serverBundle = await bundle({
  entryPoints: ["web/voice-proxy.mjs"], outfile: "out/web/voice-proxy.mjs", bundle: true,
  platform: "node", format: "esm", metafile: true, external: ["bufferutil", "utf-8-validate"],
  banner: { js: 'import { createRequire } from "node:module"; const require = createRequire(import.meta.url);' },
});
const serverFiles = ["server.mjs", "proxy.mjs", "README.md"];
for (const file of serverFiles)
  await copyFile(`web/${file}`, `out/web/${file}`);
const licenses = await writeWebLicenses("out/web", result, Object.keys(serverBundle.metafile.inputs));
await writeFile(
  "out/web/package.json",
  JSON.stringify(
    {
      name: "beings-town-web",
      private: true,
      author: pkg.author,
      license: pkg.license,
      type: "module",
      scripts: { start: "node server.mjs" },
      engines: { node: ">=22.12" },
    },
    null,
    2,
  ) + "\n",
);
export const webFiles = ["public", "package.json", ...serverFiles, "voice-proxy.mjs", ...licenses];
console.log(
  "Standalone web build: out/web (no Electron, Rust or pnpm install needed to serve).",
);
