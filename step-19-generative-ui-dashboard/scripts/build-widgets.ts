// Builds every MCP Apps widget into ONE self-contained HTML file:
//
//   npm run build:widgets
//
// Each folder in widgets/ with an index.html is a widget (widgets/_shared/ is
// code they share, not a widget). widgets/orders-table/index.html becomes
// dist/widgets/orders-table.html, with its React, the ext-apps client and its
// CSS all inlined (vite-plugin-singlefile).
//
// Why one self-contained file: the host shows the widget in a sandboxed
// iframe whose Content Security Policy blocks loading scripts or styles from
// anywhere else, a CDN included. Everything the widget needs has to be inside
// the HTML the server sends. The Worker imports these files as text
// (src/widgets.ts) and serves them as ui:// resources.
//
// dist/ is build output and stays out of git; `npm run dev`, `npm test` and
// `npm run deploy` run this first, so a missing or stale widget can't be
// served.
//
// This file runs in Node, never in the Worker.
import { mkdir, readdir, rename, rm, stat } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import react from "@vitejs/plugin-react";
import { build } from "vite";
import { viteSingleFile } from "vite-plugin-singlefile";

const ROOT = fileURLToPath(new URL("../", import.meta.url));
const WIDGETS = `${ROOT}widgets/`;
const OUT = `${ROOT}dist/widgets/`;

// A widget is shown inline in the chat and fetched by the host each time; a
// file this big means something heavy (a whole charting library, an image)
// was bundled by mistake.
const MAX_BYTES = 600 * 1024;

async function widgetNames(): Promise<string[]> {
  const names: string[] = [];
  for (const entry of await readdir(WIDGETS, { withFileTypes: true })) {
    if (!entry.isDirectory() || entry.name.startsWith("_")) continue;
    if (!/^[a-z0-9-]+$/.test(entry.name)) throw new Error(`Widget folder names are lowercase-with-dashes: ${entry.name}`);
    try {
      await stat(`${WIDGETS}${entry.name}/index.html`);
      names.push(entry.name);
    } catch {
      // a folder without index.html isn't a widget
    }
  }
  return names.sort();
}

async function main(): Promise<void> {
  const names = await widgetNames();
  if (names.length === 0) throw new Error("No widgets found in widgets/.");
  await rm(OUT, { recursive: true, force: true });
  await mkdir(OUT, { recursive: true });

  for (const name of names) {
    const staging = `${OUT}.${name}/`;
    await build({
      configFile: false,
      root: `${WIDGETS}${name}`,
      logLevel: "warn",
      plugins: [react(), viteSingleFile()],
      build: {
        outDir: staging,
        emptyOutDir: true,
        // Readable when something goes wrong in the iframe; the HTML is
        // still small enough to send every time.
        minify: true,
        reportCompressedSize: false,
      },
    });
    await rename(`${staging}index.html`, `${OUT}${name}.html`);
    await rm(staging, { recursive: true, force: true });

    const { size } = await stat(`${OUT}${name}.html`);
    console.log(`  ${name}.html  ${(size / 1024).toFixed(1)} KB`);
    if (size > MAX_BYTES) {
      throw new Error(`${name}.html is ${(size / 1024).toFixed(0)} KB, over the ${MAX_BYTES / 1024} KB limit. Something heavy was bundled.`);
    }
  }
  console.log(`Built ${names.length} widget${names.length === 1 ? "" : "s"} into dist/widgets/.`);

  // --preview also builds the local preview host (widgets/_preview/), a
  // stand-in for Claude or ChatGPT that shows a widget with made-up data in
  // an ordinary browser. A development tool only; never served by the Worker.
  if (process.argv.includes("--preview")) {
    await build({
      configFile: false,
      root: `${WIDGETS}_preview`,
      logLevel: "warn",
      plugins: [viteSingleFile()],
      build: { outDir: `${ROOT}dist/preview/`, emptyOutDir: true, reportCompressedSize: false },
    });
    console.log("Built the preview host: open dist/preview/index.html?widget=orders-table, sales-chart, order-form, task-status or dashboard (add &theme=dark; &forecast=1 for the chart).");
  }
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : error);
  process.exitCode = 1;
});
