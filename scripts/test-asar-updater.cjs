const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawnSync } = require("child_process");

if (process.platform !== "win32") {
  console.log("ASAR updater helper tests are Windows-only.");
  process.exit(0);
}

const root = path.join(os.tmpdir(), "Classmate-Companion-Updates");
fs.mkdirSync(root, { recursive: true });
const target = path.join(root, "app.asar");
const staged = path.join(root, "app-1.0.1-validation.asar");
const marker = `${target}.update-state.json`;
const backup = `${target}.backup`;
const replacing = `${target}.replacing`;
const incoming = `${target}.incoming`;
const helper = path.join(__dirname, "..", "electron", "updater-helper", "main.cjs");
const electronExe = path.join(__dirname, "..", "node_modules", "electron", "dist", "electron.exe");
const relaunchExe = "C:\\Windows\\System32\\where.exe";

if (!fs.existsSync(electronExe)) {
  throw new Error(`Electron test executable is missing: ${electronExe}`);
}

function sha256(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

function resetFixture(oldContent, newContent) {
  for (const file of [target, marker, backup, replacing, incoming, staged]) {
    fs.rmSync(file, { force: true });
  }
  fs.writeFileSync(target, oldContent.padEnd(100, "x"));
  fs.writeFileSync(staged, newContent.padEnd(100, "y"));
}

function runHelper(expectedSha256) {
  return spawnSync(
    electronExe,
    [
      helper,
      `--update-staged=${staged}`,
      `--update-target=${target}`,
      `--update-executable=${relaunchExe}`,
      "--update-pid=99999999",
      `--update-sha256=${expectedSha256}`,
    ],
    {
      windowsHide: true,
      encoding: "utf8",
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
      },
    }
  );
}

// Wrong SHA-256 must leave the target unchanged.
resetFixture("old-application-archive", "new-application-archive");
const wrongHashResult = runHelper("0".repeat(64));
if (wrongHashResult.status !== 1) {
  throw new Error("The helper should reject an archive with the wrong SHA-256.");
}
if (!fs.readFileSync(target, "utf8").startsWith("old-")) {
  throw new Error("The target changed after wrong-hash rejection.");

}

// Successful replacement must remove temporary transaction files.
resetFixture("old-application-archive", "new-application-archive");
const correctHash = sha256(staged);
const successResult = runHelper(correctHash);
if (successResult.status !== 0) {
  throw new Error(`The helper failed successful replacement: ${successResult.stderr}`);
}
if (!fs.readFileSync(target, "utf8").startsWith("new-")) {
  throw new Error("The helper did not replace the target archive.");
}
for (const transactionFile of [marker, backup, replacing, incoming]) {
  if (fs.existsSync(transactionFile)) {
    throw new Error(`The helper left transaction file ${path.basename(transactionFile)}.`);
  }
}

// Simulated interruption after target removal must complete or restore safely.
resetFixture("old-application-archive", "new-application-archive");
fs.copyFileSync(target, backup);
fs.copyFileSync(staged, incoming);
fs.rmSync(target, { force: true });
fs.copyFileSync(backup, replacing);
fs.writeFileSync(marker, JSON.stringify({
  staged,
  target,
  executable: relaunchExe,
  expectedSha256: correctHash,
  stage: "target-moved",
}));
const recoveryResult = runHelper(correctHash);
if (recoveryResult.status !== 0) {
  throw new Error(`Interrupted-update recovery failed: ${recoveryResult.stderr}`);
}
if (!fs.readFileSync(target, "utf8").startsWith("new-")) {
  throw new Error("Interrupted-update recovery did not complete or restore safely.");
}

// Simulated interruption with a corrupted incoming archive must restore the original.
resetFixture("old-application-archive", "new-application-archive");
fs.copyFileSync(target, backup);
fs.copyFileSync(staged, incoming);
fs.appendFileSync(incoming, "corruption");
fs.rmSync(target, { force: true });
fs.copyFileSync(backup, replacing);
fs.writeFileSync(marker, JSON.stringify({
  staged,
  target,
  executable: relaunchExe,
  expectedSha256: correctHash,
  stage: "target-moved",
}));
const rollbackResult = runHelper(correctHash);
if (rollbackResult.status !== 0) {
  throw new Error(`Corrupted interruption recovery did not complete: ${rollbackResult.stderr}`);
}
if (!fs.readFileSync(target, "utf8").startsWith("old-")) {
  throw new Error("Corrupted interruption recovery did not restore the original archive.");
}
for (const transactionFile of [marker, backup, replacing, incoming]) {
  if (fs.existsSync(transactionFile)) {
    throw new Error(`Rollback left transaction file ${path.basename(transactionFile)}.`);
  }
}

// A missing target/permission failure must be reported and must not overwrite the wrong path.
const missingTargetRoot = fs.mkdtempSync(path.join(os.tmpdir(), "Classmate-Companion-Updates-"));
const missingTarget = path.join(missingTargetRoot, "missing", "app.asar");
const missingResult = spawnSync(
  electronExe,
  [
    helper,
    `--update-staged=${staged}`,
    `--update-target=${missingTarget}`,
    `--update-executable=${relaunchExe}`,
    "--update-pid=99999999",
    `--update-sha256=${correctHash}`,
  ],
  {
    windowsHide: true,
    encoding: "utf8",
    env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
  }
);
if (missingResult.status !== 1) {
  throw new Error("The helper should fail safely when the target is inaccessible.");
}
if (fs.existsSync(missingTarget)) {
  throw new Error("The helper created an app.asar outside the requested installation archive.");
}

fs.rmSync(root, { recursive: true, force: true });
fs.rmSync(missingTargetRoot, { recursive: true, force: true });
console.log("ASAR updater helper execution, hash rejection, success replacement, interrupted recovery, rollback, and permission-failure tests passed.");
