import path from "node:path"
import { fileURLToPath } from "node:url"

import tailwindcss from "@tailwindcss/vite"
import react from "@vitejs/plugin-react"
import { defineConfig } from "vite"

const here = path.dirname(fileURLToPath(import.meta.url))
const shim = (f: string) => path.resolve(here, "src/renderer/shim", f)

// Browser UI pages, served from sovereign://app/. The desktop app's views are
// reused as-is: their Tauri imports resolve to shims over the Electron bridge.
export default defineConfig({
  root: path.resolve(here, "src/renderer"),
  base: "./",
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@tauri-apps/api/core": shim("core.ts"),
      "@tauri-apps/api/event": shim("event.ts"),
      "@tauri-apps/api/webview": shim("webview.ts"),
      "@tauri-apps/plugin-dialog": shim("dialog.ts"),
      "@tauri-apps/plugin-opener": shim("opener.ts"),
      "@": path.resolve(here, "../desktop/src"),
    },
    // The desktop views live outside this package; make them use our React copy.
    dedupe: ["react", "react-dom", "zustand"],
  },
  build: {
    outDir: path.resolve(here, "dist/renderer"),
    emptyOutDir: true,
    target: "chrome130",
    sourcemap: false,
    rollupOptions: {
      input: {
        chrome: path.resolve(here, "src/renderer/chrome.html"),
        panel: path.resolve(here, "src/renderer/panel.html"),
        newtab: path.resolve(here, "src/renderer/newtab.html"),
        blocked: path.resolve(here, "src/renderer/blocked.html"),
      },
    },
  },
})
