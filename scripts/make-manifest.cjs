// Usage: node scripts/make-manifest.cjs <app.asar> <output folder>
// Copies app.asar and writes the matching version.json for the updates repository.
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const core = require("../electron/updater-core.cjs");
const pkg = require("../package.json");

const [source, output] = process.argv.slice(2);
if (fs.existsSync(`${source}.unpacked`)) throw new Error("Unpacked resources need a full installer.");
const archive = fs.readFileSync(source);
const manifest = {
  version: pkg.version,
  minimumSupportedVersion: pkg.minimumSupportedVersion,
  appAsarUrl: `https://github.com/${core.REPO_OWNER}/${core.UPDATES_REPO}/releases/download/v${pkg.version}/app.asar`,
  sha256: crypto.createHash("sha256").update(archive).digest("hex"),
  fileSize: archive.length,
  releaseNotes: `Classmate Companion ${pkg.version}`,
  publishedAt: new Date().toISOString(),
};
core.evaluateManifest(JSON.stringify(manifest), pkg.minimumSupportedVersion);
fs.mkdirSync(output, { recursive: true });
fs.copyFileSync(source, path.join(output, "app.asar"));
fs.writeFileSync(path.join(output, "version.json"), JSON.stringify(manifest, null, 2));
console.log(`version.json written for ${pkg.version} (${manifest.sha256}).`);
