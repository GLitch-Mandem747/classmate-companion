// Usage: node scripts/smoke-test-packaged.cjs <path to packaged recovery bootstrap>
// Fails unless the packaged interface actually renders (catches blank-window builds).
const { spawnSync } = require("child_process");
const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const executable = process.argv[2];
if (!executable) throw new Error("Pass the path of the packaged recovery bootstrap.");
const logFile = path.join(os.tmpdir(), `classmate-smoke-${process.pid}.log`);
const result = spawnSync(executable, ["--smoke-test", `--log=${logFile}`], { timeout: 90000, stdio: "inherit" });
if (result.status !== 0) {
  console.error("Smoke test FAILED: the interface did not render.");
  if (result.error) console.error(result.error.message);
  if (fs.existsSync(logFile)) {
    console.error(fs.readFileSync(logFile, "utf8"));
    fs.rmSync(logFile, { force: true });
  }
  process.exit(1);
}
fs.rmSync(logFile, { force: true });
console.log("Smoke test passed: the interface rendered.");
