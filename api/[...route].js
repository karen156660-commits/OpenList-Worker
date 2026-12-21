// Placeholder so Vercel's functions pattern validation passes before buildCommand runs.
// scripts/build-vercel.mjs overwrites this file with the bundled handler during build.
export default function handler(req, res) {
  res.status(500).json({ error: "placeholder: build did not run" });
}
