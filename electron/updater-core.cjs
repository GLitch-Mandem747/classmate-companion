const fs = require("node:fs");
const fsp = fs.promises;
const path = require("node:path");
const { isDeepStrictEqual } = require("node:util");
const crypto = require("node:crypto");
const asar = require("@electron/asar");
const lockfile = require("proper-lockfile");

const REPO_OWNER = "GLitch-Mandem747";
const UPDATES_REPO = "classmate-companion-updates";
const MANIFEST_URL =
  `https://github.com/${REPO_OWNER}/${UPDATES_REPO}/releases/latest/download/version.json`;
const INSTALLER_PAGE = `https://github.com/${REPO_OWNER}/classmate-companion/releases`;
const MAX_ASAR_SIZE = 250 * 1024 * 1024;
const TRANSACTION_SCHEMA_VERSION = 2;
const TRANSACTION_STATES = Object.freeze([
  "backup-creating",
  "backup-verified",
  "incoming-ready",
  "replacement-started",
  "health-pending",
  "health-confirmed",
  "rollback-required",
  "rollback-in-progress",
  "rollback-confirmed",
  "committed",
]);
const TRANSACTION_REQUIRED_FIELDS = Object.freeze([
  "schemaVersion",
  "transactionId",
  "state",
  "targetVersion",
  "previousVersion",
  "targetHash",
  "backupHash",
  "incomingHash",
  "recoveryNonce",
  "lockOwnership",
  "timestamps",
  "healthDeadline",
  "healthStages",
  "result",
]);

const hashPattern = /^[a-f0-9]{64}$/i;
const transactionIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i;
const recoveryNoncePattern = /^[a-f0-9]{64}$/i;

function isValidTimestamp(value) {
  return typeof value === "string" && !Number.isNaN(Date.parse(value));
}

function transactionFiles(targetArchive) {
  if (typeof targetArchive !== "string" || path.basename(targetArchive).toLowerCase() !== "app.asar") {
    throw new Error("Transaction paths require an app.asar target.");
  }
  return {
    transaction: `${targetArchive}.update-state.json`,
    backup: `${targetArchive}.backup`,
    backupTemporary: `${targetArchive}.backup-creating`,
    incoming: `${targetArchive}.incoming`,
    rollbackIncoming: `${targetArchive}.rollback-incoming`,
    lock: `${targetArchive}.update-lock`,
    lockOwner: `${targetArchive}.update-lock-owner.json`,
    historyDirectory: `${targetArchive}.update-history`,
  };
}

function isLegacyTransaction(transaction) {
  return Boolean(
    transaction &&
    typeof transaction === "object" &&
    !Array.isArray(transaction) &&
    typeof transaction.version === "string" &&
    Number.isInteger(transaction.helperPid)
  );
}

function validateTransaction(transaction) {
  if (!transaction || typeof transaction !== "object" || Array.isArray(transaction)) {
    throw new Error("The update transaction must be an object.");
  }

  if (
    Object.keys(transaction).length !== TRANSACTION_REQUIRED_FIELDS.length ||
    TRANSACTION_REQUIRED_FIELDS.some((key) => !Object.prototype.hasOwnProperty.call(transaction, key))
  ) {
    throw new Error("The update transaction is missing required fields or has unsupported fields.");
  }

  if (transaction.schemaVersion !== TRANSACTION_SCHEMA_VERSION) {
    throw new Error("The update transaction schema version is unsupported.");
  }
  if (typeof transaction.transactionId !== "string" || !transactionIdPattern.test(transaction.transactionId)) {
    throw new Error("The update transaction has an invalid transaction ID.");
  }
  if (!TRANSACTION_STATES.includes(transaction.state)) {
    throw new Error("The update transaction has an invalid state.");
  }
  if (!parseSemanticVersion(transaction.targetVersion) || !parseSemanticVersion(transaction.previousVersion)) {
    throw new Error("The update transaction has an invalid application version.");
  }
  if (!hashPattern.test(transaction.targetHash || "")) {
    throw new Error("The update transaction has an invalid target hash.");
  }
  if (transaction.backupHash !== null && !hashPattern.test(transaction.backupHash || "")) {
    throw new Error("The update transaction has an invalid backup hash.");
  }
  if (transaction.backupHash === null && transaction.state !== "backup-creating") {
    throw new Error("Only backup-creating may have no recorded backup hash.");
  }
  if (transaction.incomingHash !== null && !hashPattern.test(transaction.incomingHash || "")) {
    throw new Error("The update transaction has an invalid incoming hash.");
  }
  if (!recoveryNoncePattern.test(transaction.recoveryNonce || "")) {
    throw new Error("The update transaction has an invalid recovery nonce.");
  }

  const owner = transaction.lockOwnership;
  if (
    !owner ||
    typeof owner !== "object" ||
    Array.isArray(owner) ||
    Object.keys(owner).length !== 2 ||
    !Number.isInteger(owner.pid) ||
    owner.pid <= 0 ||
    typeof owner.ownerId !== "string" ||
    !owner.ownerId.trim()
  ) {
    throw new Error("The update transaction has invalid lock ownership.");
  }

  const timestamps = transaction.timestamps;
  if (
    !timestamps ||
    typeof timestamps !== "object" ||
    Array.isArray(timestamps) ||
    Object.keys(timestamps).length !== 2 ||
    !isValidTimestamp(timestamps.createdAt) ||
    !isValidTimestamp(timestamps.updatedAt)
  ) {
    throw new Error("The update transaction has invalid timestamps.");
  }

  if (transaction.healthDeadline !== null && !isValidTimestamp(transaction.healthDeadline)) {
    throw new Error("The update transaction has an invalid health deadline.");
  }

  const healthStages = transaction.healthStages;
  const expectedHealthStages = [
    "electronStartedAt",
    "mainInitializedAt",
    "rendererLoadedAt",
    "localReadyAt",
    "supabaseStatus",
    "runningVersion",
    "activeArchiveHash",
  ];
  if (
    !healthStages ||
    typeof healthStages !== "object" ||
    Array.isArray(healthStages) ||
    Object.keys(healthStages).length !== expectedHealthStages.length ||
    expectedHealthStages.some((key) => !Object.prototype.hasOwnProperty.call(healthStages, key))
  ) {
    throw new Error("The update transaction has incomplete health stages.");
  }
  for (const stage of ["electronStartedAt", "mainInitializedAt", "rendererLoadedAt", "localReadyAt"]) {
    if (healthStages[stage] !== null && !isValidTimestamp(healthStages[stage])) {
      throw new Error(`The update transaction has an invalid ${stage} timestamp.`);
    }
  }
  if (!["pending", "available", "unavailable", "not-configured"].includes(healthStages.supabaseStatus)) {
    throw new Error("The update transaction has an invalid Supabase health status.");
  }
  if (
    healthStages.runningVersion !== null &&
    !parseSemanticVersion(healthStages.runningVersion)
  ) {
    throw new Error("The update transaction has an invalid running application version.");
  }
  if (
    healthStages.activeArchiveHash !== null &&
    !hashPattern.test(healthStages.activeArchiveHash || "")
  ) {
    throw new Error("The update transaction has an invalid active archive hash.");
  }

  if (transaction.result !== null) {
    const result = transaction.result;
    const resultKeys = ["outcome", "completedAt", "reason", "restoredArchiveHash", "restoredVersion"];
    if (
      !result ||
      typeof result !== "object" ||
      Array.isArray(result) ||
      Object.keys(result).length !== resultKeys.length ||
      resultKeys.some((key) => !Object.prototype.hasOwnProperty.call(result, key)) ||
      !["updated", "rolled-back"].includes(result.outcome) ||
      !isValidTimestamp(result.completedAt) ||
      typeof result.reason !== "string" ||
      (result.restoredArchiveHash !== null && !hashPattern.test(result.restoredArchiveHash || "")) ||
      (result.restoredVersion !== null && !parseSemanticVersion(result.restoredVersion)) ||
      (result.outcome === "updated" &&
        (result.restoredArchiveHash !== null || result.restoredVersion !== null)) ||
      (result.outcome === "rolled-back" &&
        (result.restoredArchiveHash !== transaction.backupHash ||
          result.restoredVersion !== transaction.previousVersion))
    ) {
      throw new Error("The update transaction has an invalid result record.");
    }
  }

  if (
    (transaction.state === "committed" &&
      (!transaction.result || transaction.result.outcome !== "updated" || !transaction.backupHash)) ||
    (transaction.state === "rollback-confirmed" &&
      (!transaction.result || transaction.result.outcome !== "rolled-back" || !transaction.backupHash)) ||
    (transaction.result !== null &&
      !["committed", "rollback-confirmed"].includes(transaction.state))
  ) {
    throw new Error("The update transaction result does not match its completed state.");
  }

  return transaction;
}

function parseTransaction(raw) {
  let transaction;
  try {
    transaction = JSON.parse(Buffer.isBuffer(raw) ? raw.toString("utf8") : raw);
  } catch {
    throw new Error("The update transaction is not valid JSON.");
  }
  if (isLegacyTransaction(transaction)) {
    const error = new Error("A legacy update transaction is unresolved and must be preserved.");
    error.code = "ELEGACY_TRANSACTION";
    throw error;
  }
  return validateTransaction(transaction);
}

async function readTransaction(filePath) {
  return parseTransaction(await fsp.readFile(filePath));
}

async function initializeTransaction(filePath, transaction) {
  validateTransaction(transaction);
  const temporaryPath = `${filePath}.${process.pid}.${crypto.randomUUID()}.init.tmp`;
  const handle = await fsp.open(temporaryPath, "wx");
  try {
    await handle.writeFile(JSON.stringify(transaction));
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await fsp.link(temporaryPath, filePath);
  } finally {
    await fsp.rm(temporaryPath, { force: true });
  }
}

async function writeTransaction(filePath, transaction) {
  validateTransaction(transaction);
  const temporaryPath = `${filePath}.${process.pid}.${Date.now()}.tmp`;
  const handle = await fsp.open(temporaryPath, "wx");
  try {
    await handle.writeFile(JSON.stringify(transaction));
    await handle.sync();
  } finally {
    await handle.close();
  }
  try {
    await fsp.rename(temporaryPath, filePath);
  } catch (error) {
    await fsp.rm(temporaryPath, { force: true }).catch(() => {});
    throw error;
  }
}

function verifyHealth(transaction, runningVersion, activeArchiveHash) {
  validateTransaction(transaction);
  if (transaction.state !== "health-pending") {
    throw new Error("The update transaction is not awaiting health confirmation.");
  }
  if (runningVersion !== transaction.targetVersion) {
    throw new Error("The running application version does not match the update target.");
  }
  if (
    typeof activeArchiveHash !== "string" ||
    activeArchiveHash.toLowerCase() !== transaction.targetHash.toLowerCase()
  ) {
    throw new Error("The active application archive hash does not match the update target.");
  }
  const stages = transaction.healthStages;
  for (const stage of ["electronStartedAt", "mainInitializedAt", "rendererLoadedAt", "localReadyAt"]) {
    if (!isValidTimestamp(stages[stage])) {
      throw new Error(`The required health stage ${stage} is missing.`);
    }
  }
  if (stages.runningVersion !== runningVersion) {
    throw new Error("The running version does not match the reported health stages.");
  }
  return true;
}

async function verifyActiveArchive(targetArchive, transaction) {
  validateTransaction(transaction);
  const [activeArchiveHash, activeVersion] = await Promise.all([
    sha256File(targetArchive),
    Promise.resolve(readArchiveVersion(targetArchive)),
  ]);
  if (activeArchiveHash.toLowerCase() !== transaction.targetHash.toLowerCase()) {
    throw new Error("The active application archive hash does not match the transaction target.");
  }
  if (activeVersion !== transaction.targetVersion) {
    throw new Error("The active application archive version does not match the transaction target.");
  }
  return { activeArchiveHash, activeVersion };
}

function verifyConfirmedHealth(transaction, activeArchiveHash) {
  validateTransaction(transaction);
  if (transaction.state !== "health-confirmed") {
    throw new Error("The transaction has no helper-confirmed health result.");
  }
  const stages = transaction.healthStages;
  for (const stage of ["electronStartedAt", "mainInitializedAt", "rendererLoadedAt", "localReadyAt"]) {
    if (!isValidTimestamp(stages[stage])) {
      throw new Error(`The required health stage ${stage} is missing.`);
    }
  }
  if (stages.runningVersion !== transaction.targetVersion) {
    throw new Error("The confirmed running version does not match the update target.");
  }
  if (
    typeof activeArchiveHash !== "string" ||
    activeArchiveHash.toLowerCase() !== transaction.targetHash.toLowerCase() ||
    stages.activeArchiveHash?.toLowerCase() !== transaction.targetHash.toLowerCase()
  ) {
    throw new Error("The confirmed active archive hash does not match the update target.");
  }
  return true;
}

function getRecoveryPlan(transaction) {
  validateTransaction(transaction);
  switch (transaction.state) {
    case "backup-creating":
      return "verify-original-and-backup";
    case "backup-verified":
    case "incoming-ready":
    case "replacement-started":
    case "health-pending":
    case "rollback-required":
    case "rollback-in-progress":
      return "rollback";
    case "health-confirmed":
      return "commit-if-health-still-verifies";
    case "rollback-confirmed":
    case "committed":
      return "archive-completed";
    default:
      throw new Error(`No recovery policy exists for transaction state ${transaction.state}.`);
  }
}

function recordRollbackResult(transaction, reason, restoredArchiveHash) {
  validateTransaction(transaction);
  if (transaction.state !== "rollback-in-progress") {
    throw new Error("Rollback results can only be recorded after rollback starts.");
  }
  if (restoredArchiveHash !== transaction.backupHash) {
    throw new Error("The restored archive hash does not match the verified backup.");
  }
  transaction.state = "rollback-confirmed";
  transaction.timestamps.updatedAt = new Date().toISOString();
  transaction.result = {
    outcome: "rolled-back",
    completedAt: transaction.timestamps.updatedAt,
    reason: String(reason),
    restoredArchiveHash,
    restoredVersion: transaction.previousVersion,
  };
  return validateTransaction(transaction);
}

function historyFiles(targetArchive, transactionId) {
  if (!transactionIdPattern.test(transactionId || "")) {
    throw new Error("History paths require a valid transaction ID.");
  }
  const files = transactionFiles(targetArchive);
  const prefix = path.join(files.historyDirectory, transactionId);
  return {
    record: `${prefix}.json`,
    recordTemporary: `${prefix}.json.tmp`,
    backup: `${prefix}.backup`,
    backupTemporary: `${prefix}.backup.tmp`,
  };
}

async function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}

function readArchiveVersion(filePath) {
  const manifest = JSON.parse(asar.extractFile(filePath, "package.json").toString("utf8"));
  if (!parseSemanticVersion(manifest.version)) {
    throw new Error("The active application archive has no valid package version.");
  }
  return manifest.version;
}

async function flushFile(filePath) {
  const handle = await fsp.open(filePath, "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
}

async function pathExists(filePath) {
  try {
    await fsp.access(filePath);
    return true;
  } catch (error) {
    if (error.code === "ENOENT") return false;
    throw error;
  }
}

function isCompletedTransaction(transaction) {
  try {
    validateTransaction(transaction);
  } catch {
    return false;
  }
  return (
    (transaction.state === "rollback-confirmed" && transaction.result.outcome === "rolled-back") ||
    (transaction.state === "committed" && transaction.result.outcome === "updated")
  );
}

function completedArchiveHash(transaction) {
  if (!isCompletedTransaction(transaction)) {
    throw new Error("Only a completed transaction can be archived.");
  }
  return transaction.state === "rollback-confirmed"
    ? transaction.result.restoredArchiveHash
    : transaction.targetHash;
}

async function verifyHistoryRecord(targetArchive, transactionId) {
  const paths = historyFiles(targetArchive, transactionId);
  const transaction = await readTransaction(paths.record);
  if (transaction.transactionId !== transactionId || !isCompletedTransaction(transaction)) {
    throw new Error("The archived transaction record is invalid.");
  }
  if ((await sha256File(paths.backup)) !== transaction.backupHash) {
    throw new Error("The archived transaction backup failed verification.");
  }
  return transaction;
}

async function createHistoryBackup(targetArchive, source, destination, temporary, expectedHash, owner) {
  if (await pathExists(destination)) {
    if ((await sha256File(destination)) !== expectedHash) {
      throw new Error("An existing transaction-history backup failed verification and was preserved.");
    }
    return;
  }

  await assertTransactionLockOwner(targetArchive, owner);
  await fsp.rm(temporary, { force: true });
  await fsp.copyFile(source, temporary, fs.constants.COPYFILE_EXCL);
  const handle = await fsp.open(temporary, "r+");
  try {
    await handle.sync();
  } finally {
    await handle.close();
  }
  if ((await sha256File(temporary)) !== expectedHash) {
    throw new Error("The transaction-history backup failed verification.");
  }
  await assertTransactionLockOwner(targetArchive, owner);
  await fsp.rename(temporary, destination);
}

async function createHistoryRecord(targetArchive, destination, temporary, transaction, owner) {
  if (await pathExists(destination)) {
    const existing = await readTransaction(destination);
    if (!isDeepStrictEqual(existing, transaction)) {
      throw new Error("An existing transaction-history record conflicts and was preserved.");
    }
    return;
  }

  await assertTransactionLockOwner(targetArchive, owner);
  await fsp.rm(temporary, { force: true });
  const handle = await fsp.open(temporary, "wx");
  try {
    await handle.writeFile(JSON.stringify(transaction));
    await handle.sync();
  } finally {
    await handle.close();
  }
  await assertTransactionLockOwner(targetArchive, owner);
  await fsp.rename(temporary, destination);
  const archived = await readTransaction(destination);
  if (!isDeepStrictEqual(archived, transaction)) {
    throw new Error("The transaction-history record failed verification.");
  }
}

async function archiveCompletedTransaction(targetArchive, owner) {
  await assertTransactionLockOwner(targetArchive, owner);
  const files = transactionFiles(targetArchive);
  const transaction = await readTransaction(files.transaction);
  if (!isCompletedTransaction(transaction)) {
    throw new Error("An unresolved transaction cannot be archived.");
  }
  if ((await sha256File(targetArchive)) !== completedArchiveHash(transaction)) {
    throw new Error("The active archive does not match the completed transaction.");
  }
  if (
    transaction.state === "committed" &&
    readArchiveVersion(targetArchive) !== transaction.targetVersion
  ) {
    throw new Error("The active archive version does not match the completed transaction.");
  }
  if ((await sha256File(files.backup)) !== transaction.backupHash) {
    throw new Error("The verified transaction backup is missing or corrupt; it was preserved.");
  }

  const paths = historyFiles(targetArchive, transaction.transactionId);
  await fsp.mkdir(files.historyDirectory, { recursive: true });
  await createHistoryBackup(
    targetArchive,
    files.backup,
    paths.backup,
    paths.backupTemporary,
    transaction.backupHash,
    owner
  );
  await createHistoryRecord(
    targetArchive,
    paths.record,
    paths.recordTemporary,
    transaction,
    owner
  );
  await verifyHistoryRecord(targetArchive, transaction.transactionId);

  await assertTransactionLockOwner(targetArchive, owner);
  await fsp.rm(files.transaction);
  try {
    await reconcileHistoryArtifacts(targetArchive, owner);
  } catch (error) {
    error.code = "ERESOLVEDHISTORYCLEANUP";
    throw error;
  }
  return transaction;
}

async function reconcileHistoryArtifacts(targetArchive, owner) {
  const files = transactionFiles(targetArchive);
  if (await pathExists(files.transaction)) {
    throw new Error("A transaction record still exists; history artifacts were not cleaned.");
  }

  const artifacts = [files.backup, files.backupTemporary, files.incoming, files.rollbackIncoming];
  const present = [];
  for (const artifact of artifacts) {
    if (await pathExists(artifact)) present.push(artifact);
  }
  if (present.length === 0) return false;

  let names;
  try {
    names = await fsp.readdir(files.historyDirectory);
  } catch (error) {
    if (error.code === "ENOENT") {
      throw new Error("Unresolved update artifacts were preserved; no verified history exists.");
    }
    throw error;
  }

  const activeHash = await sha256File(targetArchive);
  const candidates = [];
  for (const name of names) {
    if (!name.endsWith(".json")) continue;
    const transactionId = name.slice(0, -".json".length);
    if (!transactionIdPattern.test(transactionId)) continue;
    let transaction;
    try {
      transaction = await verifyHistoryRecord(targetArchive, transactionId);
    } catch {
      continue;
    }
    if (completedArchiveHash(transaction) !== activeHash) continue;

    const expectedHashes = new Map([
      [files.backup, transaction.backupHash],
      [files.incoming, transaction.incomingHash],
      [files.rollbackIncoming, transaction.backupHash],
    ]);
    let matches = true;
    for (const artifact of present) {
      if (artifact === files.backupTemporary) continue;
      try {
        if ((await sha256File(artifact)) !== expectedHashes.get(artifact)) matches = false;
      } catch {
        matches = false;
      }
    }
    if (matches) candidates.push(transaction);
  }

  if (candidates.length === 0) {
    throw new Error("Unresolved update artifacts were preserved; no matching verified history exists.");
  }

  await assertTransactionLockOwner(targetArchive, owner);
  for (const artifact of present) await fsp.rm(artifact);
  return true;
}

async function prepareTransactionForUpdate(targetArchive, owner) {
  await assertTransactionLockOwner(targetArchive, owner);
  const files = transactionFiles(targetArchive);
  if (await pathExists(files.transaction)) {
    const transaction = await readTransaction(files.transaction);
    if (!isCompletedTransaction(transaction)) {
      throw new Error("An unresolved transaction must be recovered before another update can start.");
    }
    await archiveCompletedTransaction(targetArchive, owner);
  } else {
    await reconcileHistoryArtifacts(targetArchive, owner);
  }

  for (const artifact of [
    files.transaction,
    files.backup,
    files.backupTemporary,
    files.incoming,
    files.rollbackIncoming,
  ]) {
    if (await pathExists(artifact)) {
      throw new Error("Existing update recovery files were preserved; recovery is required before another update.");
    }
  }
  return true;
}

async function acquireTransactionLock(targetArchive) {
  const files = transactionFiles(targetArchive);
  const releaseLock = await lockfile.lock(targetArchive, {
    lockfilePath: files.lock,
    realpath: false,
    stale: 15000,
    update: 5000,
    retries: 0,
  });
  const owner = { pid: process.pid, ownerId: crypto.randomUUID() };
  const temporaryPath = `${files.lockOwner}.${process.pid}.${owner.ownerId}.tmp`;
  try {
    const handle = await fsp.open(temporaryPath, "wx");
    try {
      await handle.writeFile(JSON.stringify(owner));
      await handle.sync();
    } finally {
      await handle.close();
    }
    await fsp.rm(files.lockOwner, { force: true });
    await fsp.rename(temporaryPath, files.lockOwner);
  } catch (error) {
    await fsp.rm(temporaryPath, { force: true }).catch(() => {});
    await releaseLock();
    throw error;
  }

  const release = async () => {
    const owned = await isTransactionLockOwned(targetArchive, owner).catch(() => false);
    if (!owned) {
      const error = new Error("The update lock ownership changed before release.");
      error.code = "ELOCKLOST";
      throw error;
    }
    await fsp.rm(files.lockOwner, { force: true });
    await releaseLock();
  };
  release.owner = owner;
  return release;
}

async function isTransactionLockOwned(targetArchive, expectedOwner) {
  const files = transactionFiles(targetArchive);
  let actualOwner;
  try {
    actualOwner = JSON.parse(await fsp.readFile(files.lockOwner, "utf8"));
  } catch (error) {
    if (error.code === "ENOENT" || error instanceof SyntaxError) return false;
    throw error;
  }
  if (
    !actualOwner ||
    typeof actualOwner !== "object" ||
    !expectedOwner ||
    actualOwner.ownerId !== expectedOwner.ownerId ||
    actualOwner.pid !== expectedOwner.pid
  ) return false;
  return lockfile.check(targetArchive, {
    lockfilePath: files.lock,
    realpath: false,
    stale: 15000,
  });
}

async function assertTransactionLockOwner(targetArchive, owner) {
  if (!owner || !owner.ownerId || owner.pid !== process.pid) {
    const error = new Error("This process does not own the update transaction lock.");
    error.code = "ELOCKOWNER";
    throw error;
  }
  if (!(await isTransactionLockOwned(targetArchive, owner))) {
    const error = new Error("The update transaction lock is no longer owned by this helper.");
    error.code = "ELOCKLOST";
    throw error;
  }
}

async function initializeOwnedTransaction(targetArchive, transaction, owner) {
  await assertTransactionLockOwner(targetArchive, owner);
  if (
    transaction.lockOwnership.pid !== owner.pid ||
    transaction.lockOwnership.ownerId !== owner.ownerId
  ) {
    throw new Error("The transaction owner does not match the helper holding the lock.");
  }
  return initializeTransaction(transactionFiles(targetArchive).transaction, transaction);
}

async function writeOwnedTransaction(targetArchive, transaction, owner) {
  await assertTransactionLockOwner(targetArchive, owner);
  if (
    transaction.lockOwnership.pid !== owner.pid ||
    transaction.lockOwnership.ownerId !== owner.ownerId
  ) {
    throw new Error("The transaction owner does not match the helper holding the lock.");
  }
  return writeTransaction(transactionFiles(targetArchive).transaction, transaction);
}

async function ensureVerifiedBackup(targetArchive, transaction, owner) {
  await assertTransactionLockOwner(targetArchive, owner);
  const files = transactionFiles(targetArchive);
  if (!transaction.backupHash) {
    if (transaction.state !== "backup-creating") {
      throw new Error("This transaction has no recorded backup hash; recovery evidence was preserved.");
    }
    if (readArchiveVersion(targetArchive) !== transaction.previousVersion) {
      throw new Error("The original archive version cannot be established; transaction evidence was preserved.");
    }
    transaction.backupHash = await sha256File(targetArchive);
    transaction.lockOwnership = owner;
    transaction.timestamps.updatedAt = new Date().toISOString();
    await writeOwnedTransaction(targetArchive, transaction, owner);
  }

  if (await pathExists(files.backup)) {
    if ((await sha256File(files.backup)) !== transaction.backupHash) {
      throw new Error("The update backup failed verification and was preserved.");
    }
    return true;
  }

  if ((await sha256File(targetArchive)) !== transaction.backupHash) {
    throw new Error("The original archive is not verified and the backup is missing.");
  }

  if (await pathExists(files.backupTemporary)) {
    if ((await sha256File(files.backupTemporary)) === transaction.backupHash) {
      await assertTransactionLockOwner(targetArchive, owner);
      await fsp.rename(files.backupTemporary, files.backup);
      if ((await sha256File(files.backup)) !== transaction.backupHash) {
        throw new Error("The finalized backup failed verification and was preserved.");
      }
      return true;
    }
    await assertTransactionLockOwner(targetArchive, owner);
    await fsp.rm(files.backupTemporary);
  }

  await assertTransactionLockOwner(targetArchive, owner);
  await fsp.copyFile(targetArchive, files.backupTemporary, fs.constants.COPYFILE_EXCL);
  await flushFile(files.backupTemporary);
  if ((await sha256File(files.backupTemporary)) !== transaction.backupHash) {
    throw new Error("The backup copy failed verification and was preserved.");
  }
  await assertTransactionLockOwner(targetArchive, owner);
  await fsp.rename(files.backupTemporary, files.backup);
  if ((await sha256File(files.backup)) !== transaction.backupHash) {
    throw new Error("The finalized backup failed verification and was preserved.");
  }
  return true;
}

async function renameWithRetry(source, destination) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      await fsp.rename(source, destination);
      return;
    } catch (error) {
      if (attempt >= 60 || !["EPERM", "EBUSY", "EACCES"].includes(error.code)) throw error;
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
}

async function restoreTransactionBackup(targetArchive, transaction, owner, reason) {
  await ensureVerifiedBackup(targetArchive, transaction, owner);
  const files = transactionFiles(targetArchive);
  transaction.lockOwnership = owner;
  transaction.state = "rollback-in-progress";
  transaction.timestamps.updatedAt = new Date().toISOString();
  await writeOwnedTransaction(targetArchive, transaction, owner);

  let activeHash = await pathExists(targetArchive) ? await sha256File(targetArchive) : null;
  if (activeHash !== transaction.backupHash) {
    if (await pathExists(files.rollbackIncoming)) {
      if ((await sha256File(files.rollbackIncoming)) !== transaction.backupHash) {
        throw new Error("The rollback staging archive failed verification and was preserved.");
      }
    } else {
      await assertTransactionLockOwner(targetArchive, owner);
      await fsp.copyFile(files.backup, files.rollbackIncoming, fs.constants.COPYFILE_EXCL);
      await flushFile(files.rollbackIncoming);
      if ((await sha256File(files.rollbackIncoming)) !== transaction.backupHash) {
        throw new Error("The rollback staging archive failed verification and was preserved.");
      }
    }
    await assertTransactionLockOwner(targetArchive, owner);
    await renameWithRetry(files.rollbackIncoming, targetArchive);
    activeHash = await sha256File(targetArchive);
  }
  if (activeHash !== transaction.backupHash) {
    throw new Error("The restored application archive failed verification.");
  }

  recordRollbackResult(transaction, reason, activeHash);
  transaction.lockOwnership = owner;
  await writeOwnedTransaction(targetArchive, transaction, owner);
  return transaction;
}

async function commitConfirmedTransaction(targetArchive, transaction, owner) {
  await assertTransactionLockOwner(targetArchive, owner);
  verifyConfirmedHealth(transaction, await sha256File(targetArchive));
  if (readArchiveVersion(targetArchive) !== transaction.targetVersion) {
    throw new Error("The active application archive version does not match the update target.");
  }
  await ensureVerifiedBackup(targetArchive, transaction, owner);
  transaction.state = "committed";
  transaction.lockOwnership = owner;
  transaction.timestamps.updatedAt = new Date().toISOString();
  transaction.result = {
    outcome: "updated",
    completedAt: transaction.timestamps.updatedAt,
    reason: "Health confirmation succeeded.",
    restoredArchiveHash: null,
    restoredVersion: null,
  };
  await writeOwnedTransaction(targetArchive, transaction, owner);
  await archiveCompletedTransaction(targetArchive, owner);
  return transaction;
}

async function recoverTransaction(targetArchive, owner, reason = "Interrupted update recovery.") {
  await assertTransactionLockOwner(targetArchive, owner);
  const files = transactionFiles(targetArchive);
  const transaction = await readTransaction(files.transaction);
  const plan = getRecoveryPlan(transaction);

  if (plan === "archive-completed") {
    await archiveCompletedTransaction(targetArchive, owner);
    return { outcome: transaction.result.outcome, transaction };
  }
  if (plan === "commit-if-health-still-verifies") {
    try {
      verifyConfirmedHealth(transaction, await sha256File(targetArchive));
      if (readArchiveVersion(targetArchive) !== transaction.targetVersion) {
        throw new Error("The active application archive version does not match the update target.");
      }
    } catch (healthError) {
      const rolledBack = await restoreTransactionBackup(
        targetArchive,
        transaction,
        owner,
        `${reason} Health confirmation did not revalidate: ${healthError.message}`
      );
      return { outcome: "rolled-back", transaction: rolledBack };
    }
    const committed = await commitConfirmedTransaction(targetArchive, transaction, owner);
    return { outcome: "updated", transaction: committed };
  }

  await ensureVerifiedBackup(targetArchive, transaction, owner);
  const rolledBack = await restoreTransactionBackup(targetArchive, transaction, owner, reason);
  return { outcome: "rolled-back", transaction: rolledBack };
}

function parseSemanticVersion(value) {
  if (typeof value !== "string") return null;
  const match = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?$/.exec(value.trim());
  if (!match) return null;
  return {
    core: [Number(match[1]), Number(match[2]), Number(match[3])],
    prerelease: match[4] ? match[4].split(".") : [],
  };
}

function compareSemanticVersions(left, right) {
  const leftVersion = parseSemanticVersion(left);
  const rightVersion = parseSemanticVersion(right);
  if (!leftVersion || !rightVersion) throw new Error("Invalid semantic version.");

  for (let index = 0; index < 3; index += 1) {
    if (leftVersion.core[index] !== rightVersion.core[index]) {
      return leftVersion.core[index] > rightVersion.core[index] ? 1 : -1;
    }
  }

  if (leftVersion.prerelease.length === 0 && rightVersion.prerelease.length === 0) return 0;
  if (leftVersion.prerelease.length === 0) return 1;
  if (rightVersion.prerelease.length === 0) return -1;

  const length = Math.max(leftVersion.prerelease.length, rightVersion.prerelease.length);
  for (let index = 0; index < length; index += 1) {
    if (leftVersion.prerelease[index] === undefined) return -1;
    if (rightVersion.prerelease[index] === undefined) return 1;
    if (leftVersion.prerelease[index] === rightVersion.prerelease[index]) continue;

    const leftNumeric = /^\d+$/.test(leftVersion.prerelease[index]);
    const rightNumeric = /^\d+$/.test(rightVersion.prerelease[index]);
    if (leftNumeric && rightNumeric) {
      return Number(leftVersion.prerelease[index]) > Number(rightVersion.prerelease[index]) ? 1 : -1;
    }
    if (leftNumeric) return -1;
    if (rightNumeric) return 1;
    return leftVersion.prerelease[index] > rightVersion.prerelease[index] ? 1 : -1;
  }
  return 0;
}

function evaluateManifest(raw, installedVersion) {
  let manifest;
  try {
    manifest = JSON.parse(Buffer.isBuffer(raw) ? raw.toString("utf8") : raw);
  } catch {
    throw new Error("The update manifest is not valid JSON.");
  }

  if (!manifest || typeof manifest !== "object" || Array.isArray(manifest)) {
    throw new Error("The update manifest has an invalid format.");
  }

  const allowedKeys = new Set([
    "version",
    "minimumSupportedVersion",
    "appAsarUrl",
    "sha256",
    "fileSize",
    "releaseNotes",
    "publishedAt",
  ]);
  for (const key of Object.keys(manifest)) {
    if (!allowedKeys.has(key)) throw new Error("The update manifest contains an unknown field.");
  }

  if (!parseSemanticVersion(manifest.version)) throw new Error("The update manifest has an invalid version.");
  if (!parseSemanticVersion(manifest.minimumSupportedVersion)) {
    throw new Error("The update manifest has an invalid minimum supported version.");
  }
  if (!parseSemanticVersion(installedVersion)) throw new Error("The installed app version is invalid.");

  if (compareSemanticVersions(manifest.minimumSupportedVersion, manifest.version) > 0) {
    throw new Error("The minimum supported version exceeds the update version.");
  }

  if (typeof manifest.appAsarUrl !== "string") {
    throw new Error("The update manifest has an invalid app archive URL.");
  }
  let downloadUrl;
  try {
    downloadUrl = new URL(manifest.appAsarUrl);
  } catch {
    throw new Error("The update manifest has an invalid app archive URL.");
  }
  if (
    downloadUrl.protocol !== "https:" ||
    downloadUrl.hostname !== "github.com" ||
    !downloadUrl.pathname.startsWith(`/${REPO_OWNER}/${UPDATES_REPO}/releases/`)
  ) {
    throw new Error("The update archive URL is not from the official updates repository.");
  }

  if (!/^([a-fA-F0-9]{64})$/.test(manifest.sha256 || "")) {
    throw new Error("The update manifest has an invalid SHA-256 checksum.");
  }
  if (!Number.isInteger(manifest.fileSize) || manifest.fileSize <= 0 || manifest.fileSize > MAX_ASAR_SIZE) {
    throw new Error("The update manifest has an invalid file size.");
  }
  if (manifest.releaseNotes !== undefined && typeof manifest.releaseNotes !== "string") {
    throw new Error("The update manifest has invalid release notes.");
  }
  if (manifest.publishedAt !== undefined && typeof manifest.publishedAt !== "string") {
    throw new Error("The update manifest has an invalid publication date.");
  }

  if (compareSemanticVersions(installedVersion, manifest.minimumSupportedVersion) < 0) {
    return { state: "needs-installer", manifest };
  }
  if (compareSemanticVersions(manifest.version, installedVersion) <= 0) {
    return { state: "none", manifest };
  }
  return { state: "available", manifest };
}

async function assertArchiveWritable(filePath) {
  await fsp.access(filePath, fs.constants.W_OK);
  const handle = await fsp.open(filePath, "r+");
  await handle.close();
  return true;
}

module.exports = {
  REPO_OWNER,
  UPDATES_REPO,
  MANIFEST_URL,
  INSTALLER_PAGE,
  MAX_ASAR_SIZE,
  TRANSACTION_SCHEMA_VERSION,
  TRANSACTION_STATES,
  TRANSACTION_REQUIRED_FIELDS,
  parseSemanticVersion,
  compareSemanticVersions,
  evaluateManifest,
  transactionFiles,
  isLegacyTransaction,
  validateTransaction,
  parseTransaction,
  readTransaction,
  initializeTransaction,
  writeTransaction,
  verifyHealth,
  verifyActiveArchive,
  verifyConfirmedHealth,
  recordRollbackResult,
  getRecoveryPlan,
  isCompletedTransaction,
  historyFiles,
  archiveCompletedTransaction,
  reconcileHistoryArtifacts,
  prepareTransactionForUpdate,
  acquireTransactionLock,
  isTransactionLockOwned,
  assertTransactionLockOwner,
  initializeOwnedTransaction,
  writeOwnedTransaction,
  ensureVerifiedBackup,
  restoreTransactionBackup,
  commitConfirmedTransaction,
  recoverTransaction,
  readArchiveVersion,
  assertArchiveWritable,
  realFs: () => fs,
};
