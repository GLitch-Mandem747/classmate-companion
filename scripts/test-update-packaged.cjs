// Usage: node scripts/test-update-packaged.cjs <unpacked app folder> <executable name>
// Runs the real helper against a copy of the packaged app.
const { spawn, spawnSync } = require("child_process");
const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const asar = require("@electron/asar");

const [source, executableName] = process.argv.slice(2);
if (!source || !executableName) throw new Error("Pass the unpacked app folder and executable name.");
const work = fs.mkdtempSync(path.join(os.tmpdir(), "cc-update-test-"));
const appDir = path.join(work, "app");
fs.cpSync(source, appDir, { recursive: true, verbatimSymlinks: true });
// The helper only accepts .exe names; on other systems copy the binary under one.
let executable = path.join(appDir, executableName);
if (!executable.endsWith(".exe")) {
  fs.copyFileSync(executable, `${executable}.exe`);
  executable = `${executable}.exe`;
  fs.chmodSync(executable, 0o755);
}
const target = path.join(appDir, "resources", "app.asar");
const bootstrap = path.join(appDir, "resources", "Classmate Companion Bootstrap.exe");
const profile = path.join(work, "profile");
const env = { ...process.env, HOME: profile, APPDATA: profile, XDG_CONFIG_HOME: profile };
delete env.ELECTRON_RUN_AS_NODE;
fs.mkdirSync(profile);

const sha = (file) => {
  const previous = process.noAsar;
  process.noAsar = true;
  const value = crypto.createHash("sha256").update(fs.readFileSync(file)).digest("hex");
  process.noAsar = previous;
  return value;
};

async function variant(name, version, breakInterface) {
  const unpacked = path.join(work, `src-${name}`);
  asar.extractAll(target, unpacked);
  const manifest = JSON.parse(fs.readFileSync(path.join(unpacked, "package.json")));
  fs.writeFileSync(path.join(unpacked, "package.json"), JSON.stringify({ ...manifest, version }));
  if (breakInterface) {
    const assets = path.join(unpacked, "dist", "assets");
    for (const file of fs.readdirSync(assets).filter((f) => f.endsWith(".js"))) {
      fs.writeFileSync(path.join(assets, file), 'throw new Error("broken build");');
    }
  }
  const staging = path.join(work, "Classmate-Companion-Updates");
  fs.mkdirSync(staging, { recursive: true });
  const archive = path.join(staging, `app-${version}-test.asar`);
  await asar.createPackage(unpacked, archive);
  return archive;
}

function stopApp() {
  if (process.platform === "win32") {
    const escaped = executable.replace(/'/g, "''");
    const command = `$target = '${escaped}'; Get-CimInstance Win32_Process -Filter "Name='${path.basename(executable)}'" | Where-Object { $_.ExecutablePath -eq $target } | ForEach-Object { Stop-Process -Id $_.ProcessId -Force }`;
    spawnSync("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-Command", command]);
  }
}

function runHelper(staged, version, hash) {
  const result = path.join(work, "result.json");
  fs.rmSync(result, { force: true });
  const previousVersion = JSON.parse(asar.extractFile(target, "package.json").toString("utf8")).version;
  return new Promise((resolve) => {
    const child = spawn(
      bootstrap,
      ["--mode=install", "--pid=999999999", `--staged=${staged}`, `--sha256=${hash}`,
        `--version=${version}`, `--previous-version=${previousVersion}`, `--result=${result}`,
        `--log=${path.join(work, "helper.log")}`],
      { env: { ...env, CLASSMATE_HEALTH_TIMEOUT_MS: "25000" }, stdio: "inherit" }
    );
    child.on("exit", () => {
      stopApp();
      resolve(JSON.parse(fs.readFileSync(result, "utf8")));
    });
  });
}

let failures = 0;
function check(label, ok) {
  console.log(`${ok ? "PASS" : "FAIL"}  ${label}`);
  if (!ok) failures += 1;
}
const liveRecoveryArtifacts = () =>
  [".update-state.json", ".backup", ".backup-creating", ".incoming", ".rollback-incoming"]
    .map((suffix) => `${target}${suffix}`)
    .filter((file) => fs.existsSync(file));
const hasCompletedHistory = () => {
  const history = `${target}.update-history`;
  return fs.existsSync(history) &&
    fs.readdirSync(history).some((name) => name.endsWith(".json")) &&
    fs.readdirSync(history).some((name) => name.endsWith(".backup"));
};

(async () => {
  const original = sha(target);

  let staged = await variant("hash", "9.0.0", false);
  let result = await runHelper(staged, "9.0.0", "0".repeat(64));
  check("wrong checksum is rejected and the app is unchanged", !result.ok && sha(target) === original);

  staged = await variant("broken", "9.0.1", true);
  result = await runHelper(staged, "9.0.1", sha(staged));
  check("a version that renders nothing is rolled back", !result.ok && sha(target) === original);
  check("rollback leaves no live recovery artifacts and retains history", liveRecoveryArtifacts().length === 0 && hasCompletedHistory());

  staged = await variant("good", "9.0.2", false);
  const goodHash = sha(staged);
  result = await runHelper(staged, "9.0.2", goodHash);
  check("a working version is installed and confirmed", result.ok && sha(target) === goodHash);
  check("success leaves no live recovery artifacts and retains history", liveRecoveryArtifacts().length === 0 && hasCompletedHistory());

  fs.rmSync(work, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 });
  process.exit(failures ? 1 : 0);
})().catch((error) => {
  stopApp();
  console.error(error);
  process.exit(1);
});
