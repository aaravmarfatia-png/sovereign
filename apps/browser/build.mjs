// Builds the main process, preload and page-injection bundles with esbuild,
// then the UI pages with Vite.
import { build as esbuild } from "esbuild"
import { build as vite } from "vite"

const common = { bundle: true, platform: "node", target: "node22", sourcemap: false, logLevel: "warning" }

await esbuild({ ...common, entryPoints: ["src/main/main.ts"], outfile: "dist/main/main.js", format: "esm", external: ["electron"] })
// Sandboxed preloads must be a single CommonJS file.
await esbuild({ ...common, entryPoints: ["src/preload/ui.ts"], outfile: "dist/preload/ui.cjs", format: "cjs", external: ["electron"] })
// Runs inside web pages (isolated world): browser platform, self-contained IIFE.
await esbuild({ ...common, platform: "browser", target: "chrome130", entryPoints: ["src/inject/truthlens.ts"], outfile: "dist/inject/truthlens.js", format: "iife" })
await esbuild({ ...common, platform: "browser", target: "chrome130", entryPoints: ["src/inject/extract.ts"], outfile: "dist/inject/extract.js", format: "iife" })
await vite({ configFile: "vite.config.ts", logLevel: "warn" })
console.log("built dist/")
