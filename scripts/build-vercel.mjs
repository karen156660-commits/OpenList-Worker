// Vercel build: bundle the API entry into a single ESM file.
// @vercel/node transpiles TS file-by-file, leaving extensionless relative
// imports (moduleResolution: "bundler") that Node ESM cannot resolve
// (ERR_MODULE_NOT_FOUND '/var/task/src/backend/index'). Bundling with
// esbuild inlines all relative imports; only Node builtins and native
// optional deps stay external.
import esbuild from "esbuild"
import fs from "fs"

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
  entryPoints: ["api/[...route].ts"],
  bundle: true,
  platform: "node",
  target: "node22",
  outfile: "api/[...route].js",
  minify: true,
  format: "esm",
  external: ["ssh2", "cpu-features", "iconv-lite", "mysql2"],
  loader: { ".html": "text", ".node": "empty" },
  plugins: [emptyNodeDriverPlugin],
})

// Remove the TS entry so Vercel uses the bundled JS function instead of
// transpiling the TS source file-by-file.
fs.rmSync("api/[...route].ts")
console.log("✓ Vercel bundle -> api/[...route].js")
