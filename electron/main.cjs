const { app, BrowserWindow, ipcMain } = require("electron");
const asar = require("@electron/asar");
const crypto = require("crypto");
const fs = require("fs");
const fsp = fs.promises;
const https = require("https");
const path = require("path");
const { spawn } = require("child_process");

const isDev = !app.isPackaged;
const developmentMessage =
  "Automatic updates are available only in the packaged production application.";
const manifestUrl =
  "https://github.com/GLitch-Mandem747/classmate-companion/releases/latest/download/version.json";
const officialOwner = "GLitch-Mandem747";
const officialRepo = "classmate-companion";
const maximumManifestSize = 1024 * 1024;
const maximumAsarSize = 250 * 1024 * 1024;
const maxRedirects = 5;

let mainWindow = null;
let checkInFlight = false;
let downloadInFlight = false;
let installationStarted = false;
let stagedArchivePath = null;
let availableManifest = null;
let activeOperation = null;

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
  console.error("Update operation failed:", error);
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

function validateManifest(rawBuffer) {
  let manifest;
  try {
    manifest = JSON.parse(rawBuffer.toString("utf8"));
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
  if (Object.keys(manifest).some((key) => !allowedKeys.has(key))) {
    throw new Error("The update manifest contains unsupported fields.");
  }

  if (!parseSemanticVersion(manifest.version)) throw new Error("The update manifest has an invalid version.");
  if (!parseSemanticVersion(manifest.minimumSupportedVersion)) {
    throw new Error("The update manifest has an invalid minimum supported version.");
  }
  if (compareSemanticVersions(manifest.minimumSupportedVersion, manifest.version) > 0) {
    throw new Error("The update manifest minimum supported version exceeds the release version.");
  }
  if (typeof manifest.appAsarUrl !== "string") throw new Error("The update manifest has an invalid app archive URL.");
  if (!/^[a-f0-9]{64}$/i.test(manifest.sha256 || "")) {
    throw new Error("The update manifest has an invalid SHA-256 hash.");
  }
  if (!Number.isInteger(manifest.fileSize) || manifest.fileSize < 1 || manifest.fileSize > maximumAsarSize) {
    throw new Error("The update manifest has an invalid archive size.");
  }
  if (typeof manifest.releaseNotes !== "string") throw new Error("The update manifest has invalid release notes.");
  if (typeof manifest.publishedAt !== "string" || Number.isNaN(Date.parse(manifest.publishedAt))) {
    throw new Error("The update manifest has an invalid published date.");
  }

  let appUrl;
  try {
    appUrl = new URL(manifest.appAsarUrl);
  } catch {
    throw new Error("The update manifest has an invalid app archive URL.");
  }

  const expectedUrl =
    `https://github.com/${officialOwner}/${officialRepo}/releases/download/` +
    `v${manifest.version}/app.asar`;
  if (appUrl.protocol !== "https:" || appUrl.toString() !== expectedUrl) {
    throw new Error("The update archive URL is not the official version-specific asset.");
  }

  if (compareSemanticVersions(app.getVersion(), manifest.minimumSupportedVersion) < 0) {
    throw new Error("This installed version is too old to apply the published update.");
  }
  if (compareSemanticVersions(app.getVersion(), manifest.version) >= 0) {
    return null;
  }

  return manifest;
}

async function sha256File(filePath) {
  const hash = crypto.createHash("sha256");
  const stream = fs.createReadStream(filePath);
  for await (const chunk of stream) hash.update(chunk);
  return hash.digest("hex");
}

async function validateAsarArchive(filePath) {
  const stat = await fsp.stat(filePath);
  if (!stat.isFile() || stat.size < 100) throw new Error("The downloaded app archive is invalid.");

  try {
    const files = asar.listPackage(filePath).map((file) =>
      file.replace(/\\/g, "/").replace(/^\/+/, "")
    );
    if (!files.includes("package.json")) {
      throw new Error("The downloaded app archive does not contain package.json.");
    }
  } catch (error) {
    throw new Error(`The downloaded app archive is corrupt: ${getErrorMessage(error)}`);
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
    const rawManifest = await downloadBuffer(manifestUrl, maximumManifestSize);
    const manifest = validateManifest(rawManifest);
    if (!manifest) {
      availableManifest = null;
      stagedArchivePath = null;
      sendUpdateStatus("update-not-available");
      return { ok: true, state: "no-update" };
    }

    availableManifest = manifest;
    stagedArchivePath = null;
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

  let temporaryPath = null;
  let finalPath = null;
  downloadInFlight = true;
  activeOperation = "download";
  try {
    if (stagedArchivePath) {
      await fsp.stat(stagedArchivePath);
      sendUpdateStatus("update-downloaded", { version: availableManifest.version });
      return { ok: true, state: "downloaded", version: availableManifest.version };
    }

    const stagingRoot = path.join(app.getPath("temp"), "Classmate-Companion-Updates");
    await fsp.mkdir(stagingRoot, { recursive: true });
    temporaryPath = path.join(
      stagingRoot,
      `app-${availableManifest.version}-${process.pid}.asar.part`
    );
    finalPath = path.join(
      stagingRoot,
      `app-${availableManifest.version}-${process.pid}.asar`
    );

    await fsp.rm(temporaryPath, { force: true });
    await fsp.rm(finalPath, { force: true });

    sendUpdateStatus("update-download-progress", { percent: 0 });
    const archive = await downloadBuffer(
      availableManifest.appAsarUrl,
      maximumAsarSize,
      (percent) => sendUpdateStatus("update-download-progress", { percent })
    );
    if (archive.length !== availableManifest.fileSize) {
      throw new Error(
        `The downloaded archive size is invalid (expected ${availableManifest.fileSize}, received ${archive.length}).`
      );
    }
    await fsp.writeFile(temporaryPath, archive, { flag: "wx" });
    const temporaryHandle = await fsp.open(temporaryPath, "r");
    await temporaryHandle.sync();
    await temporaryHandle.close();

    sendUpdateStatus("update-verifying", { version: availableManifest.version });
    const actualHash = await sha256File(temporaryPath);
    if (actualHash !== availableManifest.sha256.toLowerCase()) {
      await fsp.rm(temporaryPath, { force: true });
      throw new Error("The downloaded archive SHA-256 hash does not match the update manifest.");
    }

    await validateAsarArchive(temporaryPath);
    await fsp.rename(temporaryPath, finalPath);
    stagedArchivePath = finalPath;

    sendUpdateStatus("update-downloaded", { version: availableManifest.version });
    return { ok: true, state: "downloaded", version: availableManifest.version };
  } catch (error) {
    if (stagedArchivePath) await fsp.rm(stagedArchivePath, { force: true }).catch(() => {});
    if (temporaryPath) await fsp.rm(temporaryPath, { force: true }).catch(() => {});
    if (finalPath) await fsp.rm(finalPath, { force: true }).catch(() => {});
    stagedArchivePath = null;
    return reportUpdateError(error, "download");
  } finally {
    downloadInFlight = false;
    activeOperation = null;
  }
}

async function confirmInstalledDirectoryWritable(directory, targetArchive) {
  await fsp.access(directory, fs.constants.R_OK | fs.constants.W_OK);
  await fsp.access(targetArchive, fs.constants.R_OK | fs.constants.W_OK);

  const probe = path.join(directory, `.classmate-update-write-${process.pid}-${Date.now()}`);
  const handle = await fsp.open(probe, "wx");
  await handle.sync();
  await handle.close();
  await fsp.rm(probe, { force: true });
}

async function installUpdateSafely() {
  if (isDev) return reportUnavailable();
  if (!stagedArchivePath || !availableManifest) {
    return {
      ok: false,
      state: "error",
      message: "The verified update archive is not ready to install.",
      operation: "install",
    };
  }
  if (installationStarted) {
    return { ok: true, state: "installation-pending" };
  }

  if (process.platform !== "win32") {
    return {
      ok: false,
      state: "error",
      message: "The separate ASAR update helper is currently available only on Windows.",
      operation: "install",
    };
  }

  const targetArchive = path.join(process.resourcesPath, "app.asar");
  const helperDirectory = path.join(process.resourcesPath, "updater-helper");
  const helperEntry = path.join(helperDirectory, "package.json");
  const helperLog = path.join(app.getPath("temp"), "Classmate-Companion-Updates", `helper-${process.pid}.log`);

  try {
    if (!fs.existsSync(helperEntry)) {
      throw new Error("The update helper is missing from the application installation.");
    }
    await confirmInstalledDirectoryWritable(process.resourcesPath, targetArchive);

    installationStarted = true;
    activeOperation = "install";
    sendUpdateStatus("update-installing", { version: availableManifest.version });

    const helper = spawn(
      process.execPath,
      [
        path.join(helperDirectory, "main.cjs"),
        `--update-staged=${stagedArchivePath}`,
        `--update-target=${targetArchive}`,
        `--update-executable=${process.execPath}`,
        `--update-pid=${process.pid}`,
        `--update-sha256=${availableManifest.sha256.toLowerCase()}`,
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
    helper.unref();

    setTimeout(() => app.quit(), 100);
    return { ok: true, state: "installation-pending" };
  } catch (error) {
    installationStarted = false;
    activeOperation = null;
    return reportUpdateError(error, "install");
  }
}

function setupUpdater() {
  ipcMain.handle("check-for-updates", checkForUpdatesSafely);
  ipcMain.handle("download-update", downloadUpdateSafely);
  ipcMain.handle("install-update", installUpdateSafely);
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

app.whenReady().then(() => {
  setupUpdater();
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on("window-all-closed", () => {
  if (!installationStarted && process.platform !== "darwin") {
    app.quit();
  } else if (installationStarted) {
    app.quit();
  }
});
