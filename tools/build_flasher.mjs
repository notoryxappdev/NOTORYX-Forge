#!/usr/bin/env node
// Builds the offline web flasher: one HTML file with everything inside it.
//   npm run build:flasher  ->  dist-flasher/NOTORYX-Forge-offline-flasher.html
// The page's own security policy blocks every network request, and the build
// stops if a bundled package has no licence notice below.
import { createHash } from "node:crypto";
import { mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { build } from "vite";

const root = fileURLToPath(new URL("..", import.meta.url));
const read = (p) => readFileSync(root + p, "utf8");
const pkgJson = (n) => JSON.parse(read(`node_modules/${n}/package.json`));

const NOTICES = {
  "esptool-js": () => `Copyright Espressif Systems (Shanghai) CO LTD. Licensed under Apache-2.0. https://github.com/espressif/esptool-js
Includes the esp-flasher-stub programs that run on the chip while flashing. Copyright Espressif Systems (Shanghai) CO LTD.
Licensed under Apache-2.0 or MIT, used here under Apache-2.0. https://github.com/espressif/esp-flasher-stub

${read("node_modules/esptool-js/LICENSE")}`,
  pako: () => `${read("node_modules/pako/LICENSE")}\n${read("node_modules/pako/lib/zlib/README")}`,
  "atob-lite": () => read("node_modules/atob-lite/LICENSE.md"),
};

const out = await build({
  root, configFile: false, logLevel: "warn", publicDir: false,
  build: {
    write: false, target: "es2021", minify: true,
    rollupOptions: { input: `${root}src/flasher/main.ts`, output: { format: "iife", inlineDynamicImports: true } },
  },
});
const chunks = [out].flat().flatMap((o) => o.output);
if (chunks.length !== 1 || chunks[0].type !== "chunk") throw new Error("Expected one script and nothing else");

const bundled = new Set(chunks[0].moduleIds.map((id) => id.match(/node_modules\/((?:@[^/]+\/)?[^/]+)/)?.[1]).filter(Boolean));
const missing = [...bundled].filter((n) => !NOTICES[n]);
if (missing.length) throw new Error(`No licence notice for: ${missing.join(", ")}. Add it in tools/build_flasher.mjs`);

// "</script" or "<!--" inside a string would end or confuse the script element.
const js = chunks[0].code.trim().replace(/<\/script/gi, "<\\/script").replace(/<!--/g, "<\\!--");
const css = read("src/flasher/flasher.css").trim();
const sha = (s) => `'sha256-${createHash("sha256").update(s).digest("base64")}'`;
const esc = (s) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

const notices = [
  `NOTORYX Forge offline flasher, GPL-3.0-only. The full licence is at the end.`,
  ...[...bundled].sort().map((n) => `${"=".repeat(60)}\n${n} ${pkgJson(n).version} (${pkgJson(n).license})\n\n${NOTICES[n]().trim()}`),
  `${"=".repeat(60)}\nNOTORYX Forge\n\n${read("LICENSE").trim()}`,
].join("\n\n");

const body = read("src/flasher/index.html").trim()
  .replace("<!--VERSION-->", () => esc(JSON.parse(read("package.json")).version))
  .replace("<!--NOTICES-->", () => esc(notices));
// unsafe-inline covers style="" set from the script (the progress bar); it can't load anything.
const csp = `default-src 'none'; script-src ${sha(js)}; style-src 'unsafe-inline'; base-uri 'none'; form-action 'none'`;
const html = `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="${csp}">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>NOTORYX Forge offline flasher</title>
<style>${css}</style>
</head>
<body>
${body}
<script>${js}</script>
</body>
</html>
`;
mkdirSync(`${root}dist-flasher`, { recursive: true });
const file = "dist-flasher/NOTORYX-Forge-offline-flasher.html";
writeFileSync(root + file, html);
console.log(`${file}  ${(html.length / 1024).toFixed(0)} KB, bundles ${[...bundled].sort().join(", ")}`);
