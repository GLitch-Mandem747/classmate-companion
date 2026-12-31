// Runs outside app.asar (as plain Node) while the app is closed. Replaces app.asar,
// starts the new version, and restores the old one unless the new one reports ready.
const crypto = require("crypto");
const fs = require("fs");
const path = require("path");
const { spawn } = require("child_process");
const core = require(path.join(__dirname, "updater-core.cjs"));

process.noAsar = true;
const fsp = fs.promises;
const HEALTH_TIMEOUT = Number(process.env.CLASSMATE_HEALTH_TIMEOUT_MS) || 180000;

const arg = (name) => {
  const prefix = `--update-${name}=`;
  const found = process.argv.find((value) => value.startsWith(prefix));
  return found ? found.slice(prefix.length) : null;
};
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const options = {
  mode: arg("mode") || "install",
  staged: arg("staged"),
  target: arg("target"),
  executable: arg("executable"),
  pid: Number(arg("pid")),
  sha256: (arg("sha256") || "").toLowerCase(),
  version: arg("version"),
  previousVersion: arg("previous-version"),
  result: arg("result"),
  log: arg("log"),
};
let files;
let releaseTransactionLock = null;
let transactionLockOwner = null;

async function writeTransaction(transaction) {
  transaction.lockOwnership = transactionLockOwner;
  transaction.timestamps.updatedAt = new Date().toISOString();
  await core.writeOwnedTransaction(options.target, transaction, transactionLockOwner);
}

async function log(message) {
  if (!options.log) return;
  await fsp.appendFile(options.log, `${new Date().toISOString()} ${message}\n`).catch(() => {});
}

async function sha256File(file) {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(file)) hash.update(chunk);
  return hash.digest("hex");
}

async function flush(file) {
  const handle = await fsp.open(file, "r+");
  await handle.sync();
  await handle.close();
}

// rename() replaces the destination in one step, so app.asar is never missing.
async function replaceFile(source, destination) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await fsp.rename(source, destination);
      return;
    } catch (error) {
      if (attempt >= 60 || !["EPERM", "EBUSY", "EACCES"].includes(error.code)) throw error;
      await sleep(250);
    }
  }
}

async function waitForExit(pid) {
  const started = Date.now();
  for (;;) {
    try {
      process.kill(pid, 0);
    } catch {
      return;
    }
    if (Date.now() - started > 180000) throw new Error("The application did not close in time.");
    await sleep(250);
  }
}

function launch(readinessPipe, readinessToken) {
  const env = { ...process.env };
  delete env.ELECTRON_RUN_AS_NODE;
  delete env.CLASSMATE_UPDATE_PIPE;
  delete env.CLASSMATE_UPDATE_SIGNAL_TOKEN;
  if (readinessPipe) {
    env.CLASSMATE_UPDATE_PIPE = readinessPipe;
    env.CLASSMATE_UPDATE_SIGNAL_TOKEN = readinessToken;
  }
  const child = spawn(
    options.executable,
    process.env.CLASSMATE_SMOKE_TEST === "1" ? ["--smoke-test"] : [],
    { detached: true, stdio: "ignore", env }
  );
  child.once("spawn", () => {
    process.stdout.write(`CLASSMATE_APP_PID=${child.pid}\n`);
  });
  child.on("error", () => {});
  if (process.env.CLASSMATE_SMOKE_TEST !== "1") child.unref();
  return child;
}

function waitForReadinessSignal(transaction, owner, signalToken) {
  return new Promise((resolve) => {
    let payload = "";
    let settled = false;
    const finish = (message) => {
      if (settled) return;
      settled = true;
      process.stdin.removeListener("data", onData);
      process.stdin.removeListener("end", onEnd);
      resolve(message);
    };
    const onData = (chunk) => {
      payload += chunk;
      if (payload.length > 8192) {
        payload = "";
        return;
      }
      let newline;
      while ((newline = payload.indexOf("\n")) !== -1) {
        const line = payload.slice(0, newline);
        payload = payload.slice(newline + 1);
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (
          message?.transactionId === transaction.transactionId &&
          message.recoveryNonce === transaction.recoveryNonce &&
          message.ownerId === owner.ownerId &&
          message.signalToken === signalToken &&
          typeof message.runningVersion === "string" &&
          message.stages &&
          typeof message.stages === "object" &&
          !Array.isArray(message.stages)
        ) {
          finish(message);
          return;
        }
      }
    };
    const onEnd = () => finish(null);
    process.stdin.setEncoding("utf8");
    process.stdin.on("data", onData);
    process.stdin.once("end", onEnd);
    process.stdin.resume();
  });
}

async function writeResult(ok, reason, version = options.version) {
  if (!options.result) return;
  const result = { ok, version, reason, at: new Date().toISOString() };
  await fsp.writeFile(options.result, JSON.stringify(result)).catch(() => {});
}

async function restoreBackup(reason, transaction = null) {
  const activeTransaction = transaction || await core.readTransaction(files.transaction);
  await log(`Restoring the previous version: ${reason}`);
  const restored = await core.restoreTransactionBackup(
    options.target,
    activeTransaction,
    transactionLockOwner,
    reason
  );
  await writeResult(false, reason);
  return restored;
}

async function waitUntilHealthy(child, transaction, signalToken) {
  let timeout;
  const timedOut = new Promise((resolve) => {
    timeout = setTimeout(() => resolve(null), HEALTH_TIMEOUT);
  });
  const childExited = new Promise((resolve) => {
    child.once("exit", () => resolve(null));
    child.once("error", () => resolve(null));
  });
  try {
    const message = await Promise.race([
      waitForReadinessSignal(transaction, transactionLockOwner, signalToken),
      childExited,
      timedOut,
    ]);
    if (!message) return false;
    if (transaction.state !== "health-pending") {
      throw new Error("The transaction is no longer awaiting health confirmation.");
    }

    transaction.healthStages = {
      ...transaction.healthStages,
      ...message.stages,
      runningVersion: message.runningVersion,
    };
    const { activeArchiveHash, activeVersion } = await core.verifyActiveArchive(options.target, transaction);
    if (activeVersion !== message.runningVersion) {
      throw new Error("The running application version does not match the active archive.");
    }
    core.verifyHealth(transaction, message.runningVersion, activeArchiveHash);
    transaction.healthStages.activeArchiveHash = activeArchiveHash;
    transaction.state = "health-confirmed";
    await writeTransaction(transaction);
    return true;
  } finally {
    clearTimeout(timeout);
  }
}

async function commitHealthConfirmed(transaction) {
  const committed = await core.commitConfirmedTransaction(
    options.target,
    transaction,
    transactionLockOwner
  );
  await writeResult(true, null, committed.targetVersion);
}

async function recoverTransaction(reason) {
  const recovered = await core.recoverTransaction(
    options.target,
    transactionLockOwner,
    reason || "Interrupted update recovery."
  );
  if (recovered.outcome === "rolled-back") {
    await writeResult(false, reason || "Interrupted update rolled back.", recovered.transaction.targetVersion);
  } else if (recovered.outcome === "updated") {
    await writeResult(true, null, recovered.transaction.targetVersion);
  }
}

function validate() {
  const { target, executable, pid, staged, sha256, version, previousVersion, mode } = options;
  if (!target || path.basename(target).toLowerCase() !== "app.asar") throw new Error("Only app.asar may be replaced.");
  if (!executable || !executable.toLowerCase().endsWith(".exe") || !fs.existsSync(executable)) {
    throw new Error("Invalid application executable.");
  }
  files = core.transactionFiles(target);
  if (mode === "startup") return;
  if (!Number.isInteger(pid) || pid <= 0) throw new Error("Invalid process id.");
  if (mode === "rollback" || mode === "recover") return;
  if (mode !== "install") throw new Error("Unsupported updater-helper mode.");
  if (!/^[a-f0-9]{64}$/.test(sha256) || !version || !previousVersion) {
    throw new Error("Invalid update details.");
  }
  if (!staged || !/^app-.+\.asar$/i.test(path.basename(staged)) ||
      path.basename(path.dirname(staged)) !== "Classmate-Companion-Updates") {
    throw new Error("The downloaded file is not in the approved folder.");
  }
}

async function install() {
  if ((await sha256File(options.staged)) !== options.sha256) throw new Error("The downloaded file failed verification.");
  if (core.readArchiveVersion(options.target) !== options.previousVersion) {
    throw new Error("The installed application version does not match the update transaction origin.");
  }
  if (fs.existsSync(files.transaction)) {
    await recoverTransaction("Resolving the previous update transaction before installing a newer update.");
  }
  await core.prepareTransactionForUpdate(options.target, transactionLockOwner);

  const originalHash = await sha256File(options.target);
  const now = new Date().toISOString();
  const transaction = {
    schemaVersion: core.TRANSACTION_SCHEMA_VERSION,
    transactionId: crypto.randomUUID(),
    state: "backup-creating",
    targetVersion: options.version,
    previousVersion: options.previousVersion,
    targetHash: options.sha256,
    backupHash: originalHash,
    incomingHash: options.sha256,
    recoveryNonce: crypto.randomBytes(32).toString("hex"),
    lockOwnership: transactionLockOwner,
    timestamps: { createdAt: now, updatedAt: now },
    healthDeadline: new Date(Date.now() + HEALTH_TIMEOUT).toISOString(),
    healthStages: {
      electronStartedAt: null,
      mainInitializedAt: null,
      rendererLoadedAt: null,
      localReadyAt: null,
      supabaseStatus: "pending",
      runningVersion: null,
      activeArchiveHash: null,
    },
    result: null,
  };
  await core.initializeOwnedTransaction(options.target, transaction, transactionLockOwner);

  await core.ensureVerifiedBackup(options.target, transaction, transactionLockOwner);
  transaction.state = "backup-verified";
  await writeTransaction(transaction);

  await fsp.copyFile(options.staged, files.incoming, fs.constants.COPYFILE_EXCL);
  await flush(files.incoming);
  if ((await sha256File(files.incoming)) !== options.sha256) throw new Error("The copied file failed verification.");
  transaction.state = "incoming-ready";
  await writeTransaction(transaction);
  transaction.state = "replacement-started";
  await writeTransaction(transaction);
  await replaceFile(files.incoming, options.target);
  transaction.state = "health-pending";
  await writeTransaction(transaction);

  const readinessPipe = process.env.CLASSMATE_UPDATE_PIPE;
  const readinessToken = process.env.CLASSMATE_UPDATE_SIGNAL_TOKEN;
  if (!readinessPipe || !/^[a-f0-9]{64}$/i.test(readinessToken || "")) {
    throw new Error("The native bootstrap did not provide a secure readiness channel.");
  }
  process.stdout.write(`CLASSMATE_HEALTH_EXPECTED=${JSON.stringify({
    transactionId: transaction.transactionId,
    recoveryNonce: transaction.recoveryNonce,
    ownerId: transactionLockOwner.ownerId,
    signalToken: readinessToken,
  })}\n`);
  const child = launch(readinessPipe, readinessToken);
  await new Promise((resolve, reject) => {
    child.once("spawn", resolve);
    child.once("error", reject);
  });
  transaction.healthStages.electronStartedAt = new Date().toISOString();
  await writeTransaction(transaction);
  if (await waitUntilHealthy(child, transaction, readinessToken)) {
    await log(`Version ${options.version} started successfully.`);
    await commitHealthConfirmed(transaction);
    if (options.staged) {
      try {
        await fsp.rm(options.staged, { force: true });
      } catch (error) {
        await log(`Could not remove the verified download: ${error.message}`);
      }
    }
    return;
  }
  try {
    child.kill();
  } catch {}
  await sleep(1000);
  await restoreBackup("The new version did not start correctly.");
  launch();
}

async function startup() {
  if (fs.existsSync(files.transaction)) {
    await recoverTransaction("An interrupted update was reconciled before Electron startup.");
  } else {
    await core.prepareTransactionForUpdate(options.target, transactionLockOwner);
  }
  core.readArchiveVersion(options.target);
  const child = launch();
  if (process.env.CLASSMATE_SMOKE_TEST === "1") {
    const exitCode = await new Promise((resolve, reject) => {
      child.once("exit", (code) => resolve(code));
      child.once("error", reject);
    });
    if (exitCode !== 0) throw new Error(`The packaged application smoke test exited with code ${exitCode}.`);
  }
}

async function main() {
  validate();
  releaseTransactionLock = await core.acquireTransactionLock(options.target);
  transactionLockOwner = releaseTransactionLock.owner;
  if (options.mode !== "startup") await waitForExit(options.pid);
  if (options.mode === "startup") {
    await startup();
    return;
  }
  if (options.mode === "recover" || options.mode === "rollback") {
    await recoverTransaction("An interrupted update was recovered on startup.");
    launch();
    return;
  }
  await install();
}

main().catch(async (error) => {
  await log(error.stack || String(error));
  if (!releaseTransactionLock) {
    if (
      options.mode !== "startup" &&
      error.code !== "ELOCKED" &&
      options.executable &&
      fs.existsSync(options.executable)
    ) launch();
    return;
  }
  if (options.mode === "startup") {
    process.exitCode = 1;
    return;
  }
  try {
    if (fs.existsSync(files.transaction)) {
      await recoverTransaction(error.message);
    } else {
      await writeResult(false, error.message);
    }
    if (options.staged) {
      try {
        await fsp.rm(options.staged, { force: true });
      } catch (error) {
        await log(`Could not remove the failed download: ${error.message}`);
      }
    }
    if (options.executable && fs.existsSync(options.executable)) launch();
  } catch (recoveryError) {
    await log(recoveryError.stack || String(recoveryError));
  }
  process.exitCode = 1;
}).finally(async () => {
  if (releaseTransactionLock) {
    const release = releaseTransactionLock;
    releaseTransactionLock = null;
    try {
      await release();
    } catch (error) {
      await log(`Could not release update lock: ${error.message}`);
      process.exitCode = 1;
    }
  }
});
