const crypto = require("crypto");
const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const { spawn } = require("child_process");

process.noAsar = true;

function getArgument(name) {
  const prefix = `--${name}=`;
  const argument = process.argv.find((value) => value.startsWith(prefix));
  return argument ? argument.slice(prefix.length) : null;
}

function isProcessRunning(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function waitForExit(pid, timeoutMilliseconds = 180000) {
  const startedAt = Date.now();
  while (isProcessRunning(pid)) {
    if (Date.now() - startedAt >= timeoutMilliseconds) {
      throw new Error("The main application did not exit in time.");
    }
    await new Promise((resolve) => setTimeout(resolve, 250));
  }
}

async function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const stream = fs.createReadStream(filePath);
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest("hex");
}

async function retryRename(source, destination, attempts = 40, delay = 250) {
  let lastError = null;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    try {
      await fsp.rename(source, destination);
      return;
    } catch (error) {
      lastError = error;
      if (!["EPERM", "EBUSY", "EACCES"].includes(error.code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, delay));
    }
  }
  throw lastError || new Error("The file could not be replaced.");
}

async function confirmWritable(filePath) {
  const directory = path.dirname(filePath);
  await confirmWritableDirectory(directory);
  await fsp.access(filePath, fs.constants.R_OK | fs.constants.W_OK);
}

async function confirmWritableDirectory(directory) {
  await fsp.access(directory, fs.constants.R_OK | fs.constants.W_OK);

  const probe = path.join(directory, `.classmate-update-write-${process.pid}-${Date.now()}`);
  const handle = await fsp.open(probe, "wx");
  await handle.sync();
  await handle.close();
  await fsp.rm(probe, { force: true });
}

async function fsyncFile(filePath) {
  const handle = await fsp.open(filePath, "r+");
  await handle.sync();
  await handle.close();
}

async function relaunch(executable) {
  const relaunchEnvironment = { ...process.env };
  delete relaunchEnvironment.ELECTRON_RUN_AS_NODE;
  const child = spawn(executable, [], {
    detached: true,
    windowsHide: false,
    stdio: "ignore",
    env: relaunchEnvironment,
  });
  child.unref();
}

async function validateArguments(staged, target, executable, pidText, expectedSha256) {
  if (!staged || !target || !executable || !pidText || !/^\d+$/.test(pidText)) {
    throw new Error("The update helper received invalid arguments.");
  }
  if (!/^[a-f0-9]{64}$/i.test(expectedSha256 || "")) {
    throw new Error("The update helper received an invalid archive hash.");
  }

  if (path.basename(target).toLowerCase() !== "app.asar") {
    throw new Error("The update helper may replace only app.asar.");
  }
  if (!/^app-.+\.asar$/i.test(path.basename(staged))) {
    throw new Error("The staged archive filename is invalid.");
  }
  if (path.basename(path.dirname(staged)) !== "Classmate-Companion-Updates") {
    throw new Error("The staged archive is outside the approved temporary directory.");
  }
  if (path.extname(executable).toLowerCase() !== ".exe") {
    throw new Error("The relaunch executable must be a Windows executable.");
  }

  await fsp.access(executable, fs.constants.F_OK);
  const executableStat = await fsp.stat(executable);
  if (!executableStat.isFile()) throw new Error("The relaunch executable is invalid.");
}

async function writeState(marker, state) {
  await fsp.writeFile(marker, JSON.stringify(state), { flag: "w" });
  await fsyncFile(marker);
}

async function recoverInterruption({
  marker,
  backup,
  replacing,
  incoming,
  target,
  staged,
  executable,
  expectedSha256,
}) {
  let state;
  try {
    state = JSON.parse(await fsp.readFile(marker, "utf8"));
  } catch {
    await fsp.rm(marker, { force: true }).catch(() => {});
    return false;
  }

  if (
    state.staged !== staged ||
    state.target !== target ||
    state.executable !== executable ||
    state.expectedSha256 !== expectedSha256.toLowerCase()
  ) {
    throw new Error("The interrupted update transaction is inconsistent.");
  }

  const targetExists = fs.existsSync(target);
  if (targetExists) {
    const targetHash = await sha256File(target);
    if (targetHash === expectedSha256.toLowerCase()) {
      await fsp.rm(replacing, { force: true }).catch(() => {});
      await fsp.rm(incoming, { force: true }).catch(() => {});
      await fsp.rm(backup, { force: true }).catch(() => {});
      await fsp.rm(marker, { force: true }).catch(() => {});
      await relaunch(executable);
      return true;
    }
  }

  if (fs.existsSync(incoming)) {
    const incomingHash = await sha256File(incoming);
    if (incomingHash === expectedSha256.toLowerCase()) {
      if (targetExists) await fsp.rm(target, { force: true }).catch(() => {});
      await retryRename(incoming, target);
      if ((await sha256File(target)) === expectedSha256.toLowerCase()) {
        await fsp.rm(replacing, { force: true }).catch(() => {});
        await fsp.rm(backup, { force: true }).catch(() => {});
        await fsp.rm(marker, { force: true }).catch(() => {});
        await relaunch(executable);
        return true;
      }
    }
  }

  if (fs.existsSync(backup)) {
    await fsp.rm(target, { force: true }).catch(() => {});
    await retryRename(backup, target);
  } else if (fs.existsSync(replacing)) {
    await fsp.rm(target, { force: true }).catch(() => {});
    await retryRename(replacing, target);
  }

  await fsp.rm(incoming, { force: true }).catch(() => {});
  await fsp.rm(replacing, { force: true }).catch(() => {});
  await fsp.rm(backup, { force: true }).catch(() => {});
  await fsp.rm(marker, { force: true }).catch(() => {});
  return true;
}

async function run() {
  const staged = getArgument("update-staged");
  const target = getArgument("update-target");
  const executable = getArgument("update-executable");
  const pidText = getArgument("update-pid");
  const expectedSha256 = getArgument("update-sha256");

  await validateArguments(staged, target, executable, pidText, expectedSha256);

  const pid = Number(pidText);
  const backup = `${target}.backup`;
  const replacing = `${target}.replacing`;
  const incoming = `${target}.incoming`;
  const marker = `${target}.update-state.json`;

  await waitForExit(pid);

  if (fs.existsSync(marker)) {
    await confirmWritableDirectory(path.dirname(target));
    await recoverInterruption({
      marker,
      backup,
      replacing,
      incoming,
      target,
      staged,
      executable,
      expectedSha256,
    });
    return;
  }

  await confirmWritable(target);
  const stagedStat = await fsp.stat(staged);
  if (!stagedStat.isFile() || stagedStat.size < 100) {
    throw new Error("The staged app archive is missing or invalid.");
  }

  const stagedHash = await sha256File(staged);
  if (stagedHash !== expectedSha256.toLowerCase()) {
    throw new Error("The staged app archive failed SHA-256 verification.");
  }

  await fsp.rm(backup, { force: true });
  await fsp.rm(replacing, { force: true });
  await fsp.rm(incoming, { force: true });
  await fsp.copyFile(target, backup);
  await fsyncFile(backup);

  await writeState(marker, {
    staged,
    target,
    executable,
    expectedSha256: expectedSha256.toLowerCase(),
    stage: "backup-created",
  });

  await fsp.copyFile(staged, incoming);
  await fsyncFile(incoming);
  const incomingHash = await sha256File(incoming);
  if (incomingHash !== expectedSha256.toLowerCase()) {
    throw new Error("The incoming app archive failed SHA-256 verification.");
  }

  await writeState(marker, {
    staged,
    target,
    executable,
    expectedSha256: expectedSha256.toLowerCase(),
    stage: "incoming-verified",
  });

  await retryRename(target, replacing);
  await writeState(marker, {
    staged,
    target,
    executable,
    expectedSha256: expectedSha256.toLowerCase(),
    stage: "target-moved",
  });

  await retryRename(incoming, target);
  await writeState(marker, {
    staged,
    target,
    executable,
    expectedSha256: expectedSha256.toLowerCase(),
    stage: "replacement-installed",
  });

  await fsyncFile(target);
  const replacementHash = await sha256File(target);
  if (replacementHash !== expectedSha256.toLowerCase()) {
    await fsp.rm(target, { force: true }).catch(() => {});
    await retryRename(backup, target);
    await fsp.rm(replacing, { force: true }).catch(() => {});
    await fsp.rm(incoming, { force: true }).catch(() => {});
    await fsp.rm(marker, { force: true }).catch(() => {});
    throw new Error("The replacement archive failed verification.");
  }

  await fsp.rm(replacing, { force: true }).catch(() => {});
  await fsp.rm(incoming, { force: true }).catch(() => {});
  await fsp.rm(marker, { force: true }).catch(() => {});
  await fsp.rm(backup, { force: true }).catch(() => {});
  await relaunch(executable);
}

run()
  .then(() => process.exit(0))
  .catch(async (error) => {
    console.error("ASAR update helper failed:", error);
    const staged = getArgument("update-staged");
    const target = getArgument("update-target");
    const executable = getArgument("update-executable");
    const expectedSha256 = getArgument("update-sha256");
    if (staged && target && executable && expectedSha256) {
      const marker = `${target}.update-state.json`;
      if (fs.existsSync(marker)) {
        await recoverInterruption({
          marker,
          backup: `${target}.backup`,
          replacing: `${target}.replacing`,
          incoming: `${target}.incoming`,
          target,
          staged,
          executable,
          expectedSha256,
        }).catch(() => {});
      }
    }
    const logPath = getArgument("update-log");
    if (logPath) {
      await fsp.writeFile(
        logPath,
        `${error && error.stack ? error.stack : String(error)}\n`,
        "utf8"
      ).catch(() => {});
    }
    process.exit(1);
  });
