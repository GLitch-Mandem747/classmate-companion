const crypto = require("crypto");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { spawn, spawnSync } = require("child_process");
const asar = require("@electron/asar");

if (process.platform !== "win32") {
  console.log("Installed Classmate Companion ASAR test is Windows-only.");
  process.exit(0);
}

function sha256File(filePath) {
  return crypto.createHash("sha256").update(fs.readFileSync(filePath)).digest("hex");
}

async function sleep(milliseconds) {
  await new Promise((resolve) => setTimeout(resolve, milliseconds));
}

function getAppProcessIds(executableName) {
  const escapedName = executableName.replace(/'/g, "''");
  const command =
    `$processes = Get-CimInstance Win32_Process -Filter "Name='${escapedName}'"; ` +
    '$processes | ForEach-Object { $_.ProcessId }';
  const result = spawnSync(
    "powershell.exe",
    [
      "-NoProfile",
      "-NonInteractive",
      "-Command",
      command,
    ],
    { windowsHide: true, encoding: "utf8" }
  );
  if (result.status !== 0) return [];
  return result.stdout
    .split(/\r?\n/)
    .map((value) => Number(value.trim()))
    .filter((value) => Number.isInteger(value) && value > 0);
}

function stopProcessIds(processIds) {
  for (const pid of processIds) {
    try {
      process.kill(pid);
    } catch {}
  }
}

function findExecutable(installedDir) {
  const candidates = fs.readdirSync(installedDir)
    .filter((name) => name.toLowerCase().endsWith(".exe"))
    .map((name) => path.join(installedDir, name));
  if (candidates.length !== 1) {
    throw new Error(`Expected one installed executable, found ${candidates.length}.`);
  }
  return candidates[0];
}

async function main() {
  const projectPackageJsonPath = path.resolve(__dirname, "..", "package.json");
  const projectPackageJson = JSON.parse(fs.readFileSync(projectPackageJsonPath, "utf8"));
  const expectedVersion = projectPackageJson.version;
  if (typeof expectedVersion !== "string" || !/^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?$/.test(expectedVersion)) {
    throw new Error("The project package.json does not contain a valid application version.");
  }

  const installedDir = process.argv[2] || process.env.CLASSMATE_INSTALLED_DIR;
  if (!installedDir) {
    throw new Error("Pass the isolated win-unpacked directory as the first argument.");
  }

  const resources = path.join(installedDir, "resources");
  const target = path.join(resources, "app.asar");
  const helperDir = path.join(resources, "updater-helper");
  const helper = path.join(helperDir, "main.cjs");
  const executable = findExecutable(installedDir);

  if (!fs.existsSync(target) || !fs.statSync(target).isFile()) {
    throw new Error(`Installed app.asar is missing: ${target}`);
  }
  if (!fs.existsSync(helper) || !fs.statSync(helper).isFile()) {
    throw new Error(`Independent updater helper is missing: ${helper}`);
  }

  const packageJson = JSON.parse(asar.extractFile(target, "package.json").toString("utf8"));
  if (packageJson.version !== expectedVersion) {
    throw new Error(`Unexpected installed app version: ${packageJson.version}`);
  }
  if (fs.existsSync(path.join(resources, "app.asar.unpacked"))) {
    throw new Error("The isolated installed copy contains app.asar.unpacked resources.");
  }

  const stagingRoot = path.join(os.tmpdir(), "Classmate-Companion-Updates");
  fs.mkdirSync(stagingRoot, { recursive: true });
  const staged = path.join(stagingRoot, `app-${expectedVersion}-installed-validation.asar`);
  fs.copyFileSync(target, staged);
  const stagedHash = sha256File(staged);

  const appDataRoot = fs.mkdtempSync(path.join(os.tmpdir(), "Classmate-Companion-AppData-"));
  const userData = path.join(appDataRoot, "Classmate Companion");
  fs.mkdirSync(userData, { recursive: true });
  const protectedFiles = [
    ["student-records.json", '{"test":"student-record-preservation"}'],
    ["supabase.json", '{"test":"supabase-preservation"}'],
    ["settings.json", '{"test":"settings-preservation"}'],
  ];
  for (const [name, content] of protectedFiles) {
    fs.writeFileSync(path.join(userData, name), content);
  }
  const beforeHashes = Object.fromEntries(
    protectedFiles.map(([name]) => [
      name,
      sha256File(path.join(userData, name)),
    ])
  );

  const executableName = path.basename(executable);
  const beforeProcessIds = new Set(getAppProcessIds(executableName));

  const appProcess = spawn(executable, ["--no-sandbox"], {
    detached: false,
    windowsHide: false,
    stdio: "ignore",
    env: {
      ...process.env,
      APPDATA: appDataRoot,
      LOCALAPPDATA: appDataRoot,
      ELECTRON_RUN_AS_NODE: undefined,
    },
  });

  await sleep(3000);
  if (appProcess.exitCode !== null) {
    throw new Error(`The isolated Classmate Companion process exited before testing: ${appProcess.exitCode}`);
  }

  const targetHashBefore = sha256File(target);
  const helperLog = path.join(stagingRoot, `helper-installed-validation-${process.pid}.log`);
  const helperProcess = spawn(
    executable,
    [
      helper,
      `--update-staged=${staged}`,
      `--update-target=${target}`,
      `--update-executable=${executable}`,
      `--update-pid=${appProcess.pid}`,
      `--update-sha256=${stagedHash}`,
      `--update-log=${helperLog}`,
    ],
    {
      detached: true,
      windowsHide: true,
      stdio: "ignore",
      env: {
        ...process.env,
        ELECTRON_RUN_AS_NODE: "1",
      },
    }
  );

  helperProcess.unref();
  appProcess.kill();

  let helperExitCode = null;
  const helperStarted = Date.now();
  while (Date.now() - helperStarted < 60000) {
    const result = spawnSync(
      "tasklist",
      ["/FI", `PID eq ${helperProcess.pid}`, "/FO", "CSV", "/NH"],
      { windowsHide: true, encoding: "utf8" }
    );
    if (!result.stdout || result.stdout.trim() === "INFO: No tasks are running which match the specified criteria.") {
      helperExitCode = 0;
      break;
    }
    await sleep(250);
  }
  if (helperExitCode !== 0) {
    throw new Error("The helper did not finish within 60 seconds.");
  }

  await sleep(3000);

  let relaunchProcessIds = [];
  const relaunchDeadline = Date.now() + 15000;
  while (Date.now() < relaunchDeadline) {
    relaunchProcessIds = getAppProcessIds(executableName).filter(
      (pid) => !beforeProcessIds.has(pid) && pid !== appProcess.pid
    );
    if (relaunchProcessIds.length > 0) break;
    await sleep(250);
  }
  if (relaunchProcessIds.length === 0) {
    throw new Error("The helper did not relaunch the isolated installed application.");
  }

  const targetHashAfter = sha256File(target);
  if (targetHashAfter !== stagedHash) {
    throw new Error("The isolated app.asar hash does not match the staged archive after replacement.");
  }
  if (targetHashBefore !== stagedHash) {
    throw new Error("The staged archive unexpectedly differed from the original target.");
  }

  const replacedPackageJson = JSON.parse(asar.extractFile(target, "package.json").toString("utf8"));
  if (replacedPackageJson.version !== expectedVersion) {
    throw new Error(`Application version after replacement is ${replacedPackageJson.version}.`);
  }

  for (const [name, beforeHash] of Object.entries(beforeHashes)) {
    const afterHash = sha256File(path.join(userData, name));
    if (afterHash !== beforeHash) {
      throw new Error(`Protected userData file changed: ${name}`);
    }
  }

  console.log("Isolated installed-directory ASAR test passed.");
  console.log(`Executable: ${executable}`);
  console.log(`Target app.asar SHA-256: ${targetHashAfter}`);
  console.log(`Application version after replacement: ${expectedVersion}`);
  console.log("Protected userData sentinels remained unchanged.");

  stopProcessIds(relaunchProcessIds);
  fs.rmSync(staged, { force: true });
  fs.rmSync(appDataRoot, { recursive: true, force: true });
  fs.rmSync(stagingRoot, { recursive: true, force: true });
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
