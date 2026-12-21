// Vercel build: bundle the API entry into a single ESM file.
// @vercel/node transpiles TS file-by-file, leaving extensionless relative
// imports (moduleResolution: "bundler") that Node ESM cannot resolve
// (ERR_MODULE_NOT_FOUND '/var/task/src/backend/index'). Bundling with
// esbuild inlines all relative imports; only Node builtins and native
// optional deps stay external.
// The entry lives in scripts/ (not api/) so it does not conflict with the
// placeholder api/[...route].js that Vercel validates before buildCommand.
import esbuild from "esbuild"

const emptyNodeDriverPlugin = {
  name: "empty-node-driver",
  setup(build) {
    build.onResolve({ filter: /drivers[\\/](sftp|ftp)([\\/].*)?$/ }, (args) => ({
      path: args.path,
      namespace: "empty-node-driver",
    }))
    build.onResolve({ filter: /^(ssh2|cpu-features|iconv-lite|mysql2)(\/.*)?$/ }, (args) => ({
      path: args.path,
      namespace: "empty-node-driver",
    }))
    build.onLoad({ filter: /.*/, namespace: "empty-node-driver" }, () => ({
      contents: "export default {}",
      loader: "js",
    }))
  },
}

await esbuild.build({
  entryPoints: ["scripts/vercel-entry.ts"],
  bundle: true,
  platform: "node",
  target: "node22",
  outfile: "api/[...route].js",
  minify: true,
  format: "esm",
  // Bundled CJS deps call require() (e.g. crypto); ESM output needs a shim.
  banner: {
    js: "import { createRequire } from 'node:module'; const require = createRequire(import.meta.url);",
  },
  external: ["ssh2", "cpu-features", "iconv-lite", "mysql2"],
  loader: { ".html": "text", ".node": "empty" },
  plugins: [emptyNodeDriverPlugin],
})
console.log("\u2713 Vercel bundle -> api/[...route].js")
