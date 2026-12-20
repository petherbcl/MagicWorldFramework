import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { createReadStream, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";

// The CEF page is served from fw://resources/ms-inventory/client/ui/. Module scripts with
// `crossorigin` over a custom scheme are a CORS risk, so the bundle is a classic IIFE loaded
// with `defer`, exactly like ms-character / ms-spawn / ms-hud. The CSP stays 'self'-only.
const CSP = "default-src 'none'; script-src 'self'; style-src 'self'; img-src 'self'; font-src 'self'; base-uri 'none'; form-action 'none'";
function classicScripts() {
  return {
    name: "ms-classic-scripts",
    apply: "build", // The dev server needs inline styles and module scripts; the CSP applies to the game build.
    enforce: "post",
    transformIndexHtml(html) {
      return html.replace(/<script type="module" crossorigin/g, "<script defer").replace(/ crossorigin/g, "")
        .replace('<meta charset="utf-8">', `<meta charset="utf-8">
  <meta http-equiv="Content-Security-Policy" content="${CSP}">`);
    },
  };
}

// dev:ui only: serves the example item icons of src/dev/items/ as /items/dev-*.svg so the mocked catalog has real SVGs next to
// items whose file is missing (those show the placeholder). `apply: "serve"` means neither the plugin nor those files reach the
// build: client/ui/items/ comes from public/items/ (the placeholder only; production icons are STORY-07.11).
const DEV_ITEMS = fileURLToPath(new URL("./src/dev/items/", import.meta.url));
function devItems() {
  return {
    name: "ms-dev-items",
    apply: "serve",
    configureServer(server) {
      server.middlewares.use("/items", (req, res, next) => {
        const name = decodeURIComponent((req.url ?? "").split("?")[0].slice(1));
        if (!/^dev-[a-z0-9_-]+\.svg$/.test(name) || !existsSync(DEV_ITEMS + name)) return next();
        res.setHeader("Content-Type", "image/svg+xml");
        createReadStream(DEV_ITEMS + name).pipe(res);
      });
    },
  };
}

export default defineConfig({
  base: "./",
  plugins: [react(), tailwindcss(), classicScripts(), devItems()],
  build: {
    outDir: "../client/ui",
    emptyOutDir: true,
    modulePreload: false,
    // One CSS file linked from index.html: JS-injected <style> tags would be blocked by style-src 'self'.
    cssCodeSplit: false,
    target: "chrome100",
    assetsDir: "assets",
    // Never inline assets as data: URIs (the font must ship as a file for font-src 'self').
    assetsInlineLimit: 0,
    rollupOptions: { output: { format: "iife", inlineDynamicImports: true } },
  },
});
