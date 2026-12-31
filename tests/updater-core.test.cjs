const test = require("node:test");
const assert = require("node:assert");
const crypto = require("node:crypto");
const { spawn, spawnSync } = require("node:child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const asar = require("@electron/asar");
const core = require("../electron/updater-core.cjs");

const manifest = (extra = {}) => JSON.stringify({
  version: "1.0.4",
  minimumSupportedVersion: "1.0.3",
  appAsarUrl: "https://github.com/GLitch-Mandem747/classmate-companion-updates/releases/download/v1.0.4/app.asar",
  sha256: "a".repeat(64),
  fileSize: 1000,
  ...extra,
});

const transaction = (overrides = {}) => ({
  schemaVersion: core.TRANSACTION_SCHEMA_VERSION,
  transactionId: "12345678-1234-4234-8234-123456789abc",
  state: "backup-creating",
  targetVersion: "1.0.4",
  previousVersion: "1.0.3",
  targetHash: "a".repeat(64),
  backupHash: null,
  incomingHash: "a".repeat(64),
  recoveryNonce: "b".repeat(64),
  lockOwnership: { pid: 1234, ownerId: "test-owner" },
  timestamps: {
    createdAt: "2026-12-28T06:00:00.000Z",
    updatedAt: "2026-12-28T06:00:00.000Z",
  },
  healthDeadline: "2026-12-28T06:03:00.000Z",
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
  ...overrides,
});

const sha256 = (value) => crypto.createHash("sha256").update(value).digest("hex");

async function createAsarArchive(target, version) {
  const source = `${target}-source`;
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, "package.json"), JSON.stringify({ version }));
  fs.writeFileSync(path.join(source, "payload.txt"), "test archive");
  fs.rmSync(target, { force: true });
  await asar.createPackage(source, target);
  return fs.readFileSync(target);
}

async function withTransactionLock(target, action) {
  const release = await core.acquireTransactionLock(target);
  try {
    return await action(release.owner);
  } finally {
    await release();
  }
}

async function createResolvedRollback(dir) {
  const target = path.join(dir, "app.asar");
  const files = core.transactionFiles(target);
  const previousArchive = Buffer.from("restored previous archive");
  const targetArchive = Buffer.from("new archive that failed health");
  const backupHash = sha256(previousArchive);
  const targetHash = sha256(targetArchive);
  fs.writeFileSync(target, previousArchive);
  fs.writeFileSync(files.backup, previousArchive);

  const value = transaction({
    state: "rollback-in-progress",
    targetHash,
    backupHash,
    incomingHash: targetHash,
  });
  core.recordRollbackResult(value, "health confirmation failed", backupHash);
  await core.initializeTransaction(files.transaction, value);
  return { target, files, transaction: value, previousArchive, targetArchive, backupHash, targetHash };
}

async function createRecoveryFixture(dir, state) {
  const target = path.join(dir, "app.asar");
  const files = core.transactionFiles(target);
  const previousArchive = Buffer.from("previous application archive");
  const newArchive = Buffer.from("new application archive");
  const backupHash = sha256(previousArchive);
  let targetHash = sha256(newArchive);
  const active = ["backup-creating", "backup-verified", "incoming-ready", "rollback-confirmed"].includes(state)
    ? previousArchive
    : newArchive;
  fs.writeFileSync(target, active);
  if (state === "committed" || state === "health-confirmed") {
    const activeAsar = await createAsarArchive(target, "1.0.4");
    targetHash = sha256(activeAsar);
  }
  if (state !== "backup-creating") fs.writeFileSync(files.backup, previousArchive);

  const value = transaction({
    state,
    targetHash,
    backupHash,
    incomingHash: targetHash,
  });
  if (state === "health-confirmed") {
    const now = new Date().toISOString();
    value.healthStages = {
      ...value.healthStages,
      electronStartedAt: now,
      mainInitializedAt: now,
      rendererLoadedAt: now,
      localReadyAt: now,
      runningVersion: value.targetVersion,
      activeArchiveHash: targetHash,
    };
  } else if (state === "rollback-confirmed") {
    value.state = "rollback-in-progress";
    core.recordRollbackResult(value, "recovery test", backupHash);
  } else if (state === "committed") {
    value.result = {
      outcome: "updated",
      completedAt: value.timestamps.updatedAt,
      reason: "Health confirmation succeeded.",
      restoredArchiveHash: null,
      restoredVersion: null,
    };
  }
  await core.initializeTransaction(files.transaction, value);
  return { target, files, value, previousArchive, newArchive, backupHash, targetHash };
}

test("offers a newer version", () => {
  assert.equal(core.evaluateManifest(manifest(), "1.0.3").state, "available");
});
test("ignores the same or an older version", () => {
  assert.equal(core.evaluateManifest(manifest(), "1.0.4").state, "none");
  assert.equal(core.evaluateManifest(manifest(), "1.1.0").state, "none");
});
test("asks for the installer when the installed version is too old", () => {
  assert.equal(core.evaluateManifest(manifest(), "1.0.0").state, "needs-installer");
});
test("rejects invalid update information", () => {
  for (const bad of [
    "not json",
    manifest({ version: "latest" }),
    manifest({ sha256: "123" }),
    manifest({ fileSize: -1 }),
    manifest({ appAsarUrl: "https://example.com/app.asar" }),
    manifest({ minimumSupportedVersion: "2.0.0" }),
  ]) {
    assert.throws(() => core.evaluateManifest(bad, "1.0.3"));
  }
});
test("write check works on a real file", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-"));
  const target = path.join(dir, "app.asar");
  fs.writeFileSync(target, "x");
  await core.assertArchiveWritable(target);
  assert.deepEqual(fs.readdirSync(dir), ["app.asar"]);
  await assert.rejects(core.assertArchiveWritable(path.join(dir, "missing.asar")));
  fs.rmSync(dir, { recursive: true });
});

test("transaction paths use one canonical state file and stable artifact names", () => {
  const target = path.join("C:\\", "Program Files", "Classmate Companion", "resources", "app.asar");
  const files = core.transactionFiles(target);
  assert.equal(files.transaction, `${target}.update-state.json`);
  assert.equal(files.backup, `${target}.backup`);
  assert.equal(files.incoming, `${target}.incoming`);
  assert.equal(files.lock, `${target}.update-lock`);
  assert.equal(Object.values(files).filter((file) => file.endsWith(".update-state.json")).length, 1);
  assert.throws(() => core.transactionFiles(path.join("C:\\", "app.exe")));
});

test("validates every supported transaction state", () => {
  for (const state of core.TRANSACTION_STATES) {
    let value = transaction({
      state,
      backupHash: state === "backup-creating" ? null : "c".repeat(64),
    });
    if (state === "committed") {
      value = transaction({
        state,
        backupHash: "c".repeat(64),
        result: {
          outcome: "updated",
          completedAt: value.timestamps.updatedAt,
          reason: "Health confirmation succeeded.",
          restoredArchiveHash: null,
          restoredVersion: null,
        },
      });
    } else if (state === "rollback-confirmed") {
      value = transaction({
        state,
        backupHash: "c".repeat(64),
        result: {
          outcome: "rolled-back",
          completedAt: value.timestamps.updatedAt,
          reason: "The updated application failed health checks.",
          restoredArchiveHash: "c".repeat(64),
          restoredVersion: value.previousVersion,
        },
      });
    }
    assert.equal(core.validateTransaction(value).state, state);
  }
});

test("recovery policy handles every transaction state explicitly", () => {
  const expected = new Map([
    ["backup-creating", "verify-original-and-backup"],
    ["backup-verified", "rollback"],
    ["incoming-ready", "rollback"],
    ["replacement-started", "rollback"],
    ["health-pending", "rollback"],
    ["health-confirmed", "commit-if-health-still-verifies"],
    ["rollback-required", "rollback"],
    ["rollback-in-progress", "rollback"],
    ["rollback-confirmed", "archive-completed"],
    ["committed", "archive-completed"],
  ]);
  for (const [state, plan] of expected) {
    assert.equal(core.getRecoveryPlan(transaction({
      state,
      backupHash: state === "backup-creating" ? null : "c".repeat(64),
      ...(state === "committed" ? {
        result: {
          outcome: "updated",
          completedAt: "2026-12-28T06:00:00.000Z",
          reason: "Health confirmation succeeded.",
          restoredArchiveHash: null,
          restoredVersion: null,
        },
      } : {}),
      ...(state === "rollback-confirmed" ? {
        result: {
          outcome: "rolled-back",
          completedAt: "2026-12-28T06:00:00.000Z",
          reason: "Rollback completed.",
          restoredArchiveHash: "c".repeat(64),
          restoredVersion: "1.0.3",
        },
      } : {}),
    })), plan, state);
  }
});

test("rejects an invalid transaction state", () => {
  assert.throws(() => core.validateTransaction(transaction({ state: "unknown" })), /invalid state/i);
});

test("rejects malformed transaction JSON", () => {
  assert.throws(() => core.parseTransaction("{broken"), /not valid JSON/i);
});

test("rejects transaction JSON with missing required fields", () => {
  for (const field of core.TRANSACTION_REQUIRED_FIELDS) {
    const value = transaction();
    delete value[field];
    assert.throws(() => core.validateTransaction(value), /missing required fields/i, field);
  }
});

test("rejects invalid transaction field types and values", () => {
  const invalidCases = [
    { schemaVersion: "2" },
    { transactionId: 7 },
    { state: "unknown" },
    { targetVersion: 4 },
    { previousVersion: null },
    { targetHash: 123 },
    { backupHash: 9 },
    { incomingHash: {} },
    { recoveryNonce: 15 },
    { lockOwnership: [] },
    { timestamps: "now" },
    { healthDeadline: 42 },
    { healthStages: [] },
    { result: "failed" },
    { lockOwnership: { pid: "123", ownerId: "owner" } },
    { timestamps: { createdAt: "yesterday", updatedAt: null } },
    { healthStages: { ...transaction().healthStages, runningVersion: 99 } },
    { healthStages: { ...transaction().healthStages, activeArchiveHash: "bad" } },
  ];
  for (const invalid of invalidCases) {
    assert.throws(() => core.validateTransaction(transaction(invalid)));
  }
});

test("health verification rejects an incorrect archive hash or running version", () => {
  const now = "2026-12-28T06:00:00.000Z";
  const value = transaction({
    state: "health-pending",
    backupHash: "c".repeat(64),
    healthStages: {
      ...transaction().healthStages,
      electronStartedAt: now,
      mainInitializedAt: now,
      rendererLoadedAt: now,
      localReadyAt: now,
      runningVersion: "1.0.4",
    },
  });
  assert.equal(core.verifyHealth(value, "1.0.4", "a".repeat(64)), true);
  assert.throws(() => core.verifyHealth(value, "1.0.4", "c".repeat(64)), /archive hash/i);
  assert.throws(() => core.verifyHealth(value, "1.0.3", "a".repeat(64)), /running application version/i);
});

test("active archive verification checks both its bytes and embedded version", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-active-asar-"));
  const target = path.join(dir, "app.asar");
  const bytes = await createAsarArchive(target, "1.0.3");
  const value = transaction({
    state: "health-pending",
    targetHash: sha256(bytes),
    backupHash: "c".repeat(64),
  });

  await assert.rejects(core.verifyActiveArchive(target, value), /archive version/i);
  value.targetVersion = "1.0.3";
  value.targetHash = "d".repeat(64);
  await assert.rejects(core.verifyActiveArchive(target, value), /archive hash/i);
  fs.rmSync(dir, { recursive: true });
});

test("legacy marker is recognized and left unchanged", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-legacy-"));
  const files = core.transactionFiles(path.join(dir, "app.asar"));
  const original = JSON.stringify({ version: "1.0.4", helperPid: 4321 });
  fs.writeFileSync(files.transaction, original);

  await assert.rejects(core.readTransaction(files.transaction), (error) => error.code === "ELEGACY_TRANSACTION");
  assert.equal(fs.readFileSync(files.transaction, "utf8"), original);
  fs.rmSync(dir, { recursive: true });
});

test("rollback result is retained with a verifiable restored archive", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-rollback-"));
  const files = core.transactionFiles(path.join(dir, "app.asar"));
  const backup = Buffer.from("verified previous archive");
  const backupHash = crypto.createHash("sha256").update(backup).digest("hex");
  fs.writeFileSync(files.backup, backup);
  const value = transaction({ state: "rollback-in-progress", backupHash });

  core.recordRollbackResult(value, "new version did not start", backupHash);
  await core.initializeTransaction(files.transaction, value);

  const saved = await core.readTransaction(files.transaction);
  assert.equal(saved.state, "rollback-confirmed");
  assert.equal(saved.result.restoredArchiveHash, backupHash);
  assert.equal(saved.result.restoredVersion, saved.previousVersion);
  assert.equal(crypto.createHash("sha256").update(fs.readFileSync(files.backup)).digest("hex"), backupHash);
  fs.rmSync(dir, { recursive: true });
});

test("a new update may start after rollback evidence is safely archived", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-rollback-next-"));
  const resolved = await createResolvedRollback(dir);
  const paths = core.historyFiles(resolved.target, resolved.transaction.transactionId);

  await withTransactionLock(resolved.target, (owner) =>
    core.prepareTransactionForUpdate(resolved.target, owner)
  );
  assert.equal(fs.existsSync(resolved.files.transaction), false);
  assert.equal(fs.existsSync(resolved.files.backup), false);
  assert.equal((await core.readTransaction(paths.record)).state, "rollback-confirmed");
  assert.equal(await sha256(fs.readFileSync(paths.backup)), resolved.backupHash);

  const next = transaction({
    transactionId: "22345678-1234-4234-8234-123456789abc",
    targetHash: "d".repeat(64),
  });
  await core.initializeTransaction(resolved.files.transaction, next);
  assert.equal((await core.readTransaction(resolved.files.transaction)).transactionId, next.transactionId);
  assert.equal(await sha256(fs.readFileSync(paths.backup)), resolved.backupHash);
  fs.rmSync(dir, { recursive: true });
});

test("committed-update cleanup archives its transaction and verified backup", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-committed-history-"));
  const target = path.join(dir, "app.asar");
  const files = core.transactionFiles(target);
  const previousArchive = Buffer.from("previous committed backup");
  const activeArchive = await createAsarArchive(path.join(dir, "app.asar"), "1.0.4");
  const backupHash = sha256(previousArchive);
  const targetHash = sha256(activeArchive);
  fs.writeFileSync(target, activeArchive);
  fs.writeFileSync(files.backup, previousArchive);
  const value = transaction({
    state: "committed",
    targetHash,
    backupHash,
    incomingHash: targetHash,
    result: {
      outcome: "updated",
      completedAt: "2026-12-28T06:02:00.000Z",
      reason: "Health confirmation succeeded.",
      restoredArchiveHash: null,
      restoredVersion: null,
    },
  });
  await core.initializeTransaction(files.transaction, value);

  await withTransactionLock(target, (owner) =>
    core.prepareTransactionForUpdate(target, owner)
  );
  const paths = core.historyFiles(target, value.transactionId);
  assert.equal((await core.readTransaction(paths.record)).result.outcome, "updated");
  assert.equal(await sha256(fs.readFileSync(paths.backup)), backupHash);
  assert.equal(fs.existsSync(files.transaction), false);
  assert.equal(fs.existsSync(files.backup), false);
  fs.rmSync(dir, { recursive: true });
});

test("an unresolved rollback blocks a new update and preserves its artifacts", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-rollback-unresolved-"));
  const target = path.join(dir, "app.asar");
  const files = core.transactionFiles(target);
  const backup = Buffer.from("only verified backup");
  const backupHash = sha256(backup);
  fs.writeFileSync(target, "new archive");
  fs.writeFileSync(files.backup, backup);
  await core.initializeTransaction(files.transaction, transaction({
    state: "rollback-in-progress",
    backupHash,
  }));

  await withTransactionLock(target, (owner) =>
    assert.rejects(core.prepareTransactionForUpdate(target, owner), /unresolved transaction/i)
  );
  assert.equal(fs.readFileSync(files.backup).toString(), backup.toString());
  assert.equal((await core.readTransaction(files.transaction)).state, "rollback-in-progress");
  fs.rmSync(dir, { recursive: true });
});

test("legacy markers continue to block updates without touching recovery files", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-legacy-block-"));
  const target = path.join(dir, "app.asar");
  const files = core.transactionFiles(target);
  const marker = JSON.stringify({ version: "1.0.2", helperPid: 4321 });
  fs.writeFileSync(files.transaction, marker);
  fs.writeFileSync(files.backup, "legacy backup");

  await withTransactionLock(target, (owner) =>
    assert.rejects(core.prepareTransactionForUpdate(target, owner), (error) => error.code === "ELEGACY_TRANSACTION")
  );
  assert.equal(fs.readFileSync(files.transaction, "utf8"), marker);
  assert.equal(fs.readFileSync(files.backup, "utf8"), "legacy backup");
  fs.rmSync(dir, { recursive: true });
});

test("history reconciliation finishes cleanup interrupted after the transaction record was removed", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-history-cleanup-"));
  const resolved = await createResolvedRollback(dir);
  const paths = core.historyFiles(resolved.target, resolved.transaction.transactionId);
  fs.mkdirSync(resolved.files.historyDirectory);
  fs.copyFileSync(resolved.files.backup, paths.backup);
  await core.initializeTransaction(paths.record, resolved.transaction);
  fs.writeFileSync(resolved.files.incoming, resolved.targetArchive);
  fs.writeFileSync(resolved.files.rollbackIncoming, resolved.previousArchive);
  fs.rmSync(resolved.files.transaction);

  await withTransactionLock(resolved.target, (owner) =>
    core.prepareTransactionForUpdate(resolved.target, owner)
  );
  for (const artifact of [resolved.files.backup, resolved.files.incoming, resolved.files.rollbackIncoming]) {
    assert.equal(fs.existsSync(artifact), false);
  }
  assert.equal((await core.readTransaction(paths.record)).result.outcome, "rolled-back");
  assert.equal(await sha256(fs.readFileSync(paths.backup)), resolved.backupHash);
  fs.rmSync(dir, { recursive: true });
});

test("history rotation resumes after power loss left only temporary history files", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-history-resume-"));
  const resolved = await createResolvedRollback(dir);
  const paths = core.historyFiles(resolved.target, resolved.transaction.transactionId);
  fs.mkdirSync(resolved.files.historyDirectory);
  fs.writeFileSync(paths.backupTemporary, "partial backup copy");
  fs.writeFileSync(paths.recordTemporary, "partial JSON");

  await withTransactionLock(resolved.target, (owner) =>
    core.prepareTransactionForUpdate(resolved.target, owner)
  );
  assert.equal(await sha256(fs.readFileSync(paths.backup)), resolved.backupHash);
  assert.equal((await core.readTransaction(paths.record)).state, "rollback-confirmed");
  assert.equal(fs.existsSync(paths.backupTemporary), false);
  assert.equal(fs.existsSync(paths.recordTemporary), false);
  fs.rmSync(dir, { recursive: true });
});

test("history conflicts preserve the active transaction and its only verified backup", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-history-conflict-"));
  const resolved = await createResolvedRollback(dir);
  const paths = core.historyFiles(resolved.target, resolved.transaction.transactionId);
  fs.mkdirSync(resolved.files.historyDirectory);
  fs.writeFileSync(paths.backup, "wrong historical bytes");

  await withTransactionLock(resolved.target, (owner) =>
    assert.rejects(
      core.prepareTransactionForUpdate(resolved.target, owner),
      /history backup failed verification/i
    )
  );
  assert.equal((await core.readTransaction(resolved.files.transaction)).state, "rollback-confirmed");
  assert.equal(await sha256(fs.readFileSync(resolved.files.backup)), resolved.backupHash);
  fs.rmSync(dir, { recursive: true });
});

test("recovery helper finalizes health-confirmed after the original helper is gone", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-recover-health-confirmed-"));
  const fixture = await createRecoveryFixture(dir, "health-confirmed");
  const result = await withTransactionLock(fixture.target, (owner) =>
    core.recoverTransaction(fixture.target, owner, "The original helper terminated.")
  );
  const paths = core.historyFiles(fixture.target, fixture.value.transactionId);
  assert.equal(result.outcome, "updated");
  assert.equal((await core.readTransaction(paths.record)).state, "committed");
  assert.equal(await sha256(fs.readFileSync(paths.backup)), fixture.backupHash);
  assert.equal(fs.existsSync(fixture.files.transaction), false);
  fs.rmSync(dir, { recursive: true });
});

test("interrupted backup creation verifies the original before rebuilding backup", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-recover-backup-creating-"));
  const fixture = await createRecoveryFixture(dir, "backup-creating");
  fs.writeFileSync(fixture.files.backupTemporary, "partial interrupted backup");

  const result = await withTransactionLock(fixture.target, (owner) =>
    core.recoverTransaction(fixture.target, owner, "The helper terminated during backup creation.")
  );
  assert.equal(result.outcome, "rolled-back");
  assert.equal((await core.readTransaction(fixture.files.transaction)).state, "rollback-confirmed");
  assert.equal(await sha256(fs.readFileSync(fixture.files.backup)), fixture.backupHash);
  assert.equal(await sha256(fs.readFileSync(fixture.target)), fixture.backupHash);
  assert.equal(fs.existsSync(fixture.files.backupTemporary), false);
  fs.rmSync(dir, { recursive: true });
});

test("backup-creating with no recorded hash verifies the original archive version first", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-backup-no-hash-"));
  const fixture = await createRecoveryFixture(dir, "backup-creating");
  const source = path.join(dir, "original-app");
  fs.mkdirSync(source);
  fs.writeFileSync(path.join(source, "package.json"), JSON.stringify({ version: "1.0.3" }));
  fs.rmSync(fixture.target);
  await asar.createPackage(source, fixture.target);
  fixture.value.backupHash = null;
  await core.writeTransaction(fixture.files.transaction, fixture.value);

  const result = await withTransactionLock(fixture.target, (owner) =>
    core.recoverTransaction(fixture.target, owner, "Recovery before the backup hash was recorded.")
  );
  assert.equal(result.outcome, "rolled-back");
  const recovered = await core.readTransaction(fixture.files.transaction);
  assert.equal(recovered.state, "rollback-confirmed");
  assert.equal(sha256(fs.readFileSync(fixture.target)), recovered.backupHash);
  assert.equal(core.readArchiveVersion(fixture.target), "1.0.3");
  fs.rmSync(dir, { recursive: true });
});

test("recovery dispatches deterministically for every persisted transaction state", async () => {
  for (const state of core.TRANSACTION_STATES) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `cc-state-${state}-`));
    const fixture = await createRecoveryFixture(dir, state);
    const result = await withTransactionLock(fixture.target, (owner) =>
      core.recoverTransaction(fixture.target, owner, `Recover ${state}.`)
    );
    if (state === "health-confirmed" || state === "committed") {
      assert.equal(result.outcome, "updated", state);
      const history = core.historyFiles(fixture.target, fixture.value.transactionId);
      assert.equal((await core.readTransaction(history.record)).state, "committed");
      assert.equal(await sha256(fs.readFileSync(history.backup)), fixture.backupHash);
    } else if (state === "rollback-confirmed") {
      assert.equal(result.outcome, "rolled-back", state);
      const history = core.historyFiles(fixture.target, fixture.value.transactionId);
      assert.equal((await core.readTransaction(history.record)).state, "rollback-confirmed");
    } else {
      assert.equal(result.outcome, "rolled-back", state);
      assert.equal((await core.readTransaction(fixture.files.transaction)).state, "rollback-confirmed", state);
      assert.equal(await sha256(fs.readFileSync(fixture.target)), fixture.backupHash, state);
    }
    fs.rmSync(dir, { recursive: true });
  }
});

test("missing or corrupt backup blocks recovery without changing archive or evidence", async () => {
  for (const corruption of ["missing", "corrupt"]) {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), `cc-backup-${corruption}-`));
    const fixture = await createRecoveryFixture(dir, "replacement-started");
    const activeBefore = fs.readFileSync(fixture.target);
    if (corruption === "corrupt") fs.writeFileSync(fixture.files.backup, "wrong bytes");
    else fs.rmSync(fixture.files.backup);

    await withTransactionLock(fixture.target, (owner) =>
      assert.rejects(core.recoverTransaction(fixture.target, owner), /backup/i)
    );
    assert.deepEqual(fs.readFileSync(fixture.target), activeBefore);
    assert.equal((await core.readTransaction(fixture.files.transaction)).state, "replacement-started");
    if (corruption === "corrupt") assert.equal(fs.readFileSync(fixture.files.backup, "utf8"), "wrong bytes");
    else assert.equal(fs.existsSync(fixture.files.backup), false);
    fs.rmSync(dir, { recursive: true });
  }
});

test("transaction lock contends across processes and releases cleanly", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-lock-"));
  const target = path.join(dir, "app.asar");
  fs.writeFileSync(target, "archive");
  const corePath = path.resolve(__dirname, "../electron/updater-core.cjs");
  const childAttempt = `const core=require(${JSON.stringify(corePath)});` +
    `core.acquireTransactionLock(${JSON.stringify(target)}).then(async release=>{await release();})` +
    `.catch(error=>{process.stderr.write(error.code||error.message);process.exitCode=error.code==="ELOCKED"?23:1;});`;
  const release = await core.acquireTransactionLock(target);
  assert.equal(await core.isTransactionLockOwned(target, release.owner), true);
  const contended = spawnSync(process.execPath, ["-e", childAttempt], { encoding: "utf8" });
  assert.equal(contended.status, 23, contended.stderr);
  assert.equal(await core.isTransactionLockOwned(target, release.owner), true);
  await release();
  assert.equal(await core.isTransactionLockOwned(target, release.owner), false);
  const acquired = spawnSync(process.execPath, ["-e", childAttempt], { encoding: "utf8" });
  assert.equal(acquired.status, 0, acquired.stderr);
  fs.rmSync(dir, { recursive: true });
});

test("owner token rejects PID-only matches and unauthorized transaction writes", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-owner-token-"));
  const target = path.join(dir, "app.asar");
  const files = core.transactionFiles(target);
  fs.writeFileSync(target, "archive");
  const release = await core.acquireTransactionLock(target);
  const value = transaction({
    lockOwnership: release.owner,
  });
  await core.initializeOwnedTransaction(target, value, release.owner);
  const before = fs.readFileSync(files.transaction);
  const reusedPid = { pid: release.owner.pid, ownerId: "different-owner-token" };

  assert.equal(await core.isTransactionLockOwned(target, reusedPid), false);
  await assert.rejects(
    core.writeOwnedTransaction(target, transaction({ lockOwnership: reusedPid }), reusedPid),
    (error) => error.code === "ELOCKLOST"
  );
  assert.deepEqual(fs.readFileSync(files.transaction), before);
  fs.writeFileSync(files.lockOwner, JSON.stringify(reusedPid));
  await assert.rejects(release(), (error) => error.code === "ELOCKLOST");
  assert.equal(fs.existsSync(files.lock), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(files.lockOwner, "utf8")), reusedPid);
  fs.writeFileSync(files.lockOwner, JSON.stringify(release.owner));
  await release();
  fs.rmSync(dir, { recursive: true });
});

test("transaction lock becomes available after forced owner termination and stale expiry", { timeout: 40000 }, async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-lock-kill-"));
  const target = path.join(dir, "app.asar");
  const files = core.transactionFiles(target);
  fs.writeFileSync(target, "archive");
  const corePath = path.resolve(__dirname, "../electron/updater-core.cjs");
  const source = `const core=require(${JSON.stringify(corePath)});` +
    `core.acquireTransactionLock(${JSON.stringify(target)}).then(()=>{process.stdout.write("LOCKED\\n");process.stdin.resume();});`;
  const child = spawn(process.execPath, ["-e", source], { stdio: ["pipe", "pipe", "pipe"] });
  let output = "";
  await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error("Lock owner did not start in time.")), 10000);
    child.stdout.on("data", (chunk) => {
      output += chunk.toString();
      if (output.includes("LOCKED")) {
        clearTimeout(timer);
        resolve();
      }
    });
    child.once("error", (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once("exit", (code) => {
      if (!output.includes("LOCKED")) {
        clearTimeout(timer);
        reject(new Error(`Lock owner exited before acquiring the lock: ${code}`));
      }
    });
  });

  child.kill("SIGKILL");
  await new Promise((resolve) => child.once("exit", resolve));
  await new Promise((resolve) => setTimeout(resolve, 17000));
  const release = await core.acquireTransactionLock(target);
  await release();
  assert.equal(fs.existsSync(files.lock), false);
  fs.rmSync(dir, { recursive: true });
});

test("transaction lock is cleaned up when its owner process exits", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-lock-exit-"));
  const target = path.join(dir, "app.asar");
  fs.writeFileSync(target, "archive");
  const corePath = path.resolve(__dirname, "../electron/updater-core.cjs");
  const child = `const core=require(${JSON.stringify(corePath)});` +
    `core.acquireTransactionLock(${JSON.stringify(target)}).then(()=>process.exit(0));`;
  const exited = spawnSync(process.execPath, ["-e", child], { encoding: "utf8" });
  assert.equal(exited.status, 0, exited.stderr);
  const release = await core.acquireTransactionLock(target);
  await release();
  fs.rmSync(dir, { recursive: true });
});

test("transaction initialization preserves backups and refuses to replace existing state", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "cc-transaction-"));
  const files = core.transactionFiles(path.join(dir, "app.asar"));
  fs.writeFileSync(files.backup, "original-backup");

  await core.initializeTransaction(files.transaction, transaction());
  assert.equal(fs.readFileSync(files.backup, "utf8"), "original-backup");
  await assert.rejects(core.initializeTransaction(files.transaction, transaction()));
  assert.equal(fs.readFileSync(files.backup, "utf8"), "original-backup");
  assert.equal((await core.readTransaction(files.transaction)).transactionId, transaction().transactionId);
  const updated = transaction({ state: "backup-verified", backupHash: "c".repeat(64) });
  await core.writeTransaction(files.transaction, updated);
  assert.equal((await core.readTransaction(files.transaction)).state, "backup-verified");
  fs.rmSync(dir, { recursive: true });
});
