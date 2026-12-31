const { app, BrowserWindow, ipcMain } = require("electron");
const asar = require("@electron/asar");
const crypto = require("crypto");
const https = require("https");
const net = require("net");
const path = require("path");
const { spawn } = require("child_process");
const core = require("./updater-core.cjs");

const fs = core.realFs();
const fsp = fs.promises;
const isDev = !app.isPackaged;
const isSmokeTest = process.argv.includes("--smoke-test");
const developmentMessage =
  "Automatic updates are available only in the packaged production application.";
const officialOwner = core.REPO_OWNER;
const officialRepo = core.UPDATES_REPO;
const maximumManifestSize = 1024 * 1024;
const maxRedirects = 5;

let mainWindow = null;
let checkInFlight = false;
let downloadInFlight = false;
let installationStarted = false;
let stagedArchivePath = null;
let availableManifest = null;
let activeOperation = null;
let appReady = false;
let mainInitializedAt = null;

const targetArchive = () => path.join(process.resourcesPath, "app.asar");
const resultFile = () => path.join(app.getPath("userData"), "last-update-result.json");
const logFile = () => path.join(app.getPath("userData"), "updater.log");

function log(message) {
  console.log(message);
  try {
    fs.appendFileSync(logFile(), `${new Date().toISOString()} ${message}\n`);
  } catch {}
}

function authenticateBootstrapLaunch() {
  const pipePath = process.env.CLASSMATE_BOOTSTRAP_PIPE;
  const bootstrapToken = process.env.CLASSMATE_BOOTSTRAP_PIPE_TOKEN;
  if (
    !pipePath ||
    !/^[a-f0-9]{64}$/i.test(bootstrapToken || "") ||
    process.env.CLASSMATE_BOOTSTRAP_LAUNCHED !== "1" ||
    !/^[a-f0-9]{64}$/i.test(process.env.CLASSMATE_BOOTSTRAP_TOKEN || "")
  ) {
    return Promise.reject(new Error("The recovery bootstrap launch credentials are missing."));
  }

  return new Promise((resolve, reject) => {
    const deadline = Date.now() + 10000;
    let socket = null;
    let retryTimer = null;
    let done = false;
    const finish = (error) => {
      if (done) return;
      done = true;
      if (retryTimer) clearTimeout(retryTimer);
      if (socket) socket.destroy();
      if (error) reject(error);
      else resolve();
    };
    const retry = () => {
      if (done) return;
      const previousSocket = socket;
      socket = null;
      if (previousSocket) {
        previousSocket.removeAllListeners();
        previousSocket.destroy();
      }
      retryTimer = setTimeout(attempt, 100);
    };
    const attempt = () => {
      if (done) return;
      if (Date.now() >= deadline) {
        finish(new Error("The recovery bootstrap authentication timed out."));
        return;
      }
      const currentSocket = net.createConnection(pipePath);
      socket = currentSocket;
      currentSocket.once("connect", () => {
        currentSocket.write(`${JSON.stringify({ kind: "launch", bootstrapToken })}\n`);
      });
      currentSocket.once("data", (response) => {
        if (response.toString().startsWith("accepted")) {
          finish();
          return;
        }
        retry();
      });
      currentSocket.once("error", retry);
    };
    attempt();
  });
}

function readJson(file) {
  try {
    return JSON.parse(fs.readFileSync(file, "utf8"));
  } catch {
    return null;
  }
}

function sendUpdateStatus(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function getErrorMessage(error) {
  if (error && typeof error.message === "string" && error.message.trim()) {
    return error.message;
  }
  if (typeof error === "string" && error.trim()) return error;
  return "An unexpected updater error occurred.";
}

function reportUpdateError(error, operation = activeOperation || "check") {
  const message = getErrorMessage(error);
  log(`Update ${operation} failed: ${error?.stack || message}`);
  sendUpdateStatus("update-error", { message, operation });
  return { ok: false, state: "error", message, operation };
}

function reportUnavailable() {
  return {
    ok: false,
    state: "unavailable",
    message: developmentMessage,
  };
}

function isTrustedRedirect(url) {
  const parsed = new URL(url);
  if (parsed.protocol !== "https:") return false;
  return (
    (parsed.hostname === "github.com" &&
      parsed.pathname.startsWith(`/${officialOwner}/${officialRepo}/`)) ||
    parsed.hostname === "release-assets.githubusercontent.com" ||
    parsed.hostname === "objects.githubusercontent.com"
  );
}

function downloadBuffer(url, maximumSize, onProgress) {
  return new Promise((resolve, reject) => {
    let redirectCount = 0;

    const requestUrl = (currentUrl) => {
      let parsed;
      try {
        parsed = new URL(currentUrl);
      } catch {
        reject(new Error("The update server returned an invalid URL."));
        return;
      }

      if (parsed.protocol !== "https:") {
        reject(new Error("Only HTTPS update downloads are allowed."));
        return;
      }
      if (
        parsed.hostname !== "github.com" &&
        parsed.hostname !== "release-assets.githubusercontent.com" &&
        parsed.hostname !== "objects.githubusercontent.com"
      ) {
        reject(new Error("The update response redirected to an untrusted host."));
        return;
      }

      const request = https.get(parsed, {
        headers: {
          "User-Agent": "Classmate-Companion-Updater",
          Accept: "application/octet-stream",
        },
      }, (response) => {
        const statusCode = response.statusCode || 0;
        if (statusCode >= 300 && statusCode < 400 && response.headers.location) {
          response.resume();
          redirectCount += 1;
          if (redirectCount > maxRedirects) {
            reject(new Error("The update download exceeded the redirect limit."));
            return;
          }
          const redirected = new URL(response.headers.location, currentUrl).toString();
          if (!isTrustedRedirect(redirected)) {
            reject(new Error("The update response redirected to an untrusted URL."));
            return;
          }
          requestUrl(redirected);
          return;
        }

        if (statusCode !== 200) {
          response.resume();
          reject(new Error(`Update server returned HTTP ${statusCode}.`));
          return;
        }

        const contentLength = Number(response.headers["content-length"]);
        if (Number.isFinite(contentLength) && contentLength > maximumSize) {
          response.resume();
          reject(new Error("The update response exceeds the maximum allowed size."));
          return;
        }

        const chunks = [];
        let received = 0;
        response.on("data", (chunk) => {
          received += chunk.length;
          if (received > maximumSize) {
            response.destroy();
            reject(new Error("The update response exceeds the maximum allowed size."));
            return;
          }
          chunks.push(chunk);
          if (typeof onProgress === "function") {
            const percent = Number.isFinite(contentLength) && contentLength > 0
              ? Math.round((received / contentLength) * 100)
              : null;
            if (percent !== null) onProgress(percent);
          }
        });
        response.on("end", () => resolve(Buffer.concat(chunks)));
        response.on("error", reject);
      });

      request.setTimeout(30000, () => {
        request.destroy(new Error("The update server timed out."));
      });
      request.on("error", reject);
    };

    requestUrl(url);
  });
}

async function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  for await (const chunk of fs.createReadStream(filePath)) hash.update(chunk);
  return hash.digest("hex");
}

function validateAsarArchive(filePath, version) {
  const manifest = JSON.parse(asar.extractFile(filePath, "package.json").toString("utf8"));
  if (manifest.version !== version) {
    throw new Error("The downloaded application does not match the announced version.");
  }
}

async function checkForUpdatesSafely() {
  if (isDev) return reportUnavailable();
  if (checkInFlight || downloadInFlight || installationStarted) {
    return { ok: true, state: "busy", message: "An update operation is already in progress." };
  }

  checkInFlight = true;
  activeOperation = "check";
  try {
    sendUpdateStatus("update-checking");
    availableManifest = null;
    stagedArchivePath = null;
    const raw = await downloadBuffer(core.MANIFEST_URL, maximumManifestSize);
    const { state, manifest } = core.evaluateManifest(raw, app.getVersion());
    if (state === "none") {
      sendUpdateStatus("update-not-available");
      return { ok: true, state: "no-update" };
    }
    if (state === "needs-installer") {
      throw new Error(
        `Version ${manifest.version} needs the full installer. Download it from ${core.INSTALLER_PAGE}`
      );
    }
    const last = readJson(resultFile());
    if (last && !last.ok && last.version === manifest.version) {
      throw new Error(
        `Version ${manifest.version} could not be installed on this computer, so the previous version was kept.`
      );
    }

    availableManifest = manifest;
    sendUpdateStatus("update-available", {
      version: manifest.version,
      releaseNotes: manifest.releaseNotes,
    });
    return { ok: true, state: "available", version: manifest.version };
  } catch (error) {
    return reportUpdateError(error, "check");
  } finally {
    checkInFlight = false;
    activeOperation = null;
  }
}

async function downloadUpdateSafely() {
  if (isDev) return reportUnavailable();
  if (downloadInFlight || checkInFlight || installationStarted) {
    return { ok: true, state: "busy", message: "An update operation is already in progress." };
  }
  if (!availableManifest) {
    return {
      ok: false,
      state: "error",
      message: "There is no available update to download. Check for updates first.",
      operation: "download",
    };
  }

  const { version } = availableManifest;
  const stagingRoot = path.join(app.getPath("temp"), "Classmate-Companion-Updates");
  const temporaryPath = path.join(stagingRoot, `app-${version}-${process.pid}.asar.part`);
  const finalPath = path.join(stagingRoot, `app-${version}-${process.pid}.asar`);
  downloadInFlight = true;
  activeOperation = "download";
  try {
    await fsp.mkdir(stagingRoot, { recursive: true });
    await fsp.rm(temporaryPath, { force: true });
    await fsp.rm(finalPath, { force: true });

    sendUpdateStatus("update-download-progress", { percent: 0 });
    let shown = 0;
    const archive = await downloadBuffer(availableManifest.appAsarUrl, core.MAX_ASAR_SIZE, (percent) => {
      if (percent !== shown) sendUpdateStatus("update-download-progress", { percent: (shown = percent) });
    });
    if (archive.length !== availableManifest.fileSize) {
      throw new Error("The download was incomplete. Please try again.");
    }
    await fsp.writeFile(temporaryPath, archive, { flag: "wx" });

    sendUpdateStatus("update-verifying", { version });
    if ((await sha256File(temporaryPath)) !== availableManifest.sha256.toLowerCase()) {
      throw new Error("The downloaded file failed verification.");
    }
    await fsp.rename(temporaryPath, finalPath);
    validateAsarArchive(finalPath, version);
    stagedArchivePath = finalPath;

    sendUpdateStatus("update-downloaded", { version });
    return { ok: true, state: "downloaded", version };
  } catch (error) {
    await fsp.rm(temporaryPath, { force: true }).catch(() => {});
    await fsp.rm(finalPath, { force: true }).catch(() => {});
    stagedArchivePath = null;
    return reportUpdateError(error, "download");
  } finally {
    downloadInFlight = false;
    activeOperation = null;
  }
}

function startHelper(extraArguments) {
  const bootstrap = path.join(process.resourcesPath, "Classmate Companion Bootstrap.exe");
  if (!fs.existsSync(bootstrap)) {
    throw new Error("The recovery bootstrap is missing from this installation.");
  }
  const bootstrapArguments = [
    "--mode=install",
    `--pid=${process.pid}`,
    `--previous-version=${app.getVersion()}`,
    `--result=${resultFile()}`,
    `--log=${logFile()}`,
    ...extraArguments.map((value) => value.replace(/^--update-/, "--")),
  ];
  const helper = spawn(
    bootstrap,
    bootstrapArguments,
    {
      detached: true,
      windowsHide: true,
      stdio: "ignore",
      env: process.env,
    }
  );
  helper.unref();
}

async function installUpdateSafely() {
  if (isDev) return reportUnavailable();
  if (!stagedArchivePath || !availableManifest) {
    return {
      ok: false,
      state: "error",
      message: "The verified update is not ready to install.",
      operation: "install",
    };
  }
  if (installationStarted) return { ok: true, state: "installation-pending" };
  if (process.platform !== "win32") {
    return { ok: false, state: "error", message: "Updates are installed on Windows only.", operation: "install" };
  }

  try {
    const files = core.transactionFiles(targetArchive());
    try {
      await core.readTransaction(files.transaction);
    } catch (error) {
      if (error.code !== "ENOENT") {
        if (error.code === "ELEGACY_TRANSACTION") {
          throw new Error("A legacy update transaction was preserved and needs manual recovery.");
        }
        throw error;
      }
    }
    await core.assertArchiveWritable(targetArchive()).catch(() => {
      throw new Error(
        `Windows does not allow this account to update the app. Ask an administrator to run the full installer from ${core.INSTALLER_PAGE}`
      );
    });
    installationStarted = true;
    activeOperation = "install";
    sendUpdateStatus("update-installing", { version: availableManifest.version });
    await fsp.rm(resultFile(), { force: true });
    startHelper([
      `--update-staged=${stagedArchivePath}`,
      `--update-sha256=${availableManifest.sha256.toLowerCase()}`,
      `--update-version=${availableManifest.version}`,
    ]);
    setTimeout(() => app.quit(), 100);
    return { ok: true, state: "installation-pending" };
  } catch (error) {
    installationStarted = false;
    activeOperation = null;
    return reportUpdateError(error, "install");
  }
}

// The interface calls this once it has rendered. Only then is a new version trusted.
async function handleAppReady() {
  if (appReady) return;
  appReady = true;
  if (isSmokeTest) return app.exit(0);
  if (isDev) return;

  const pipePath = process.env.CLASSMATE_UPDATE_PIPE;
  if (pipePath) {
    let socket;
    try {
      const files = core.transactionFiles(targetArchive());
      const transaction = await core.readTransaction(files.transaction);
      if (transaction.state === "health-pending") {
        const now = new Date().toISOString();
        const message = {
          kind: "health",
          transactionId: transaction.transactionId,
          recoveryNonce: transaction.recoveryNonce,
          ownerId: transaction.lockOwnership.ownerId,
          signalToken: process.env.CLASSMATE_UPDATE_SIGNAL_TOKEN,
          runningVersion: app.getVersion(),
          stages: {
            mainInitializedAt: mainInitializedAt || now,
            rendererLoadedAt: now,
            localReadyAt: now,
            supabaseStatus: "pending",
          },
        };
        socket = net.createConnection(pipePath);
        await new Promise((resolve, reject) => {
          const timeout = setTimeout(() => reject(new Error("The updater readiness channel timed out.")), 5000);
          socket.once("connect", () => socket.write(`${JSON.stringify(message)}\n`));
          socket.once("data", (response) => {
            clearTimeout(timeout);
            if (response.toString().startsWith("accepted")) resolve();
            else reject(new Error("The updater did not accept the readiness signal."));
          });
          socket.once("error", (error) => {
            clearTimeout(timeout);
            reject(error);
          });
        });
      }
    } catch (error) {
      if (error.code === "ELEGACY_TRANSACTION") {
        log("A legacy update transaction remains unresolved and was preserved.");
      } else if (error.code !== "ENOENT") {
        log(`Could not send update readiness to the helper: ${error.message}`);
      }
    } finally {
      if (socket) socket.destroy();
    }
  }

  const last = readJson(resultFile());
  if (last && !last.ok) {
    sendUpdateStatus("update-error", {
      operation: "check",
      message: `The update to version ${last.version} did not work, so your previous version was restored.`,
    });
  }
}

function setupUpdater() {
  ipcMain.handle("check-for-updates", checkForUpdatesSafely);
  ipcMain.handle("download-update", downloadUpdateSafely);
  ipcMain.handle("install-update", installUpdateSafely);
  ipcMain.on("app-ready", () => { void handleAppReady(); });
}

function createWindow() {
  mainWindow = new BrowserWindow({
    width: 1200,
    height: 800,
    minWidth: 900,
    minHeight: 600,
    icon: path.join(__dirname, "assets", "icon.ico"),
    webPreferences: {
      preload: path.join(__dirname, "preload.cjs"),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });

  if (isDev) {
    mainWindow.loadURL("http://localhost:8080");
  } else {
    mainWindow.loadFile(path.join(__dirname, "../dist/index.html"));
  }

  mainWindow.webContents.on("did-fail-load", (_event, errorCode, errorDescription) => {
    console.log(`Failed to load: ${errorCode} - ${errorDescription}`);
  });

  mainWindow.webContents.on("did-finish-load", () => {
    console.log("Window loaded successfully.");
  });
}

if (!isSmokeTest && !app.requestSingleInstanceLock()) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });

  app.whenReady().then(async () => {
    if (!isDev) {
      try {
        await authenticateBootstrapLaunch();
      } catch (error) {
        log(`Application launch rejected: ${error.message}`);
        app.quit();
        return;
      }
    }
    mainInitializedAt = new Date().toISOString();
    setupUpdater();
    createWindow();
    if (isSmokeTest) setTimeout(() => app.exit(1), 60000);

    app.on("activate", () => {
      if (BrowserWindow.getAllWindows().length === 0) createWindow();
    });
  });

  app.on("window-all-closed", () => app.quit());
}
