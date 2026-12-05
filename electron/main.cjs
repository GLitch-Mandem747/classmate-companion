const { app, BrowserWindow, ipcMain } = require("electron");
const { autoUpdater } = require("electron-updater");
const path = require("path");

const isDev = !app.isPackaged;
const developmentMessage =
  "Automatic updates are available only in the packaged production application.";
let mainWindow = null;
let checkInFlight = false;
let downloadInFlight = false;
let updateAvailable = false;
let updateDownloaded = false;
let installationStarted = false;
let availableVersion = null;
let activeOperation = null;
const reportedErrors = new WeakSet();

function sendUpdateStatus(channel, payload) {
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send(channel, payload);
  }
}

function getErrorMessage(error) {
  if (error && typeof error.message === "string" && error.message.trim()) {
    return error.message;
  }
  return "An unexpected updater error occurred.";
}

function reportUpdateError(error, operation = activeOperation || "check") {
  const isObjectError = error !== null && (typeof error === "object" || typeof error === "function");
  if (isObjectError && reportedErrors.has(error)) {
    return { ok: false, state: "error", message: getErrorMessage(error), operation };
  }
  if (isObjectError) reportedErrors.add(error);

  const message = getErrorMessage(error);
  console.error("Update operation failed:", error);
  sendUpdateStatus("update-error", { message, operation });
  return { ok: false, state: "error", message, operation };
}

function reportUnavailable() {
  return { ok: false, state: "unavailable", message: developmentMessage };
}

async function checkForUpdatesSafely() {
  if (isDev) return reportUnavailable();
  if (checkInFlight || downloadInFlight || installationStarted) {
    return {
      ok: true,
      state: "busy",
      message: "An update operation is already in progress.",
    };
  }

  checkInFlight = true;
  activeOperation = "check";
  try {
    await autoUpdater.checkForUpdates();
    return { ok: true, state: "checking" };
  } catch (error) {
    return reportUpdateError(error, "check");
  } finally {
    checkInFlight = false;
    activeOperation = null;
  }
}

async function downloadUpdateSafely() {
  if (isDev) return reportUnavailable();
  if (checkInFlight || downloadInFlight || installationStarted) {
    return {
      ok: true,
      state: "busy",
      message: "An update operation is already in progress.",
    };
  }
  if (updateDownloaded) return { ok: true, state: "downloaded" };
  if (!updateAvailable) {
    return {
      ok: false,
      state: "error",
      message: "There is no available update to download. Check for updates first.",
      operation: "download",
    };
  }

  downloadInFlight = true;
  activeOperation = "download";
  try {
    await autoUpdater.downloadUpdate();
    if (!updateDownloaded) {
      updateDownloaded = true;
      sendUpdateStatus("update-downloaded", { version: availableVersion });
    }
    return { ok: true, state: "downloaded" };
  } catch (error) {
    return reportUpdateError(error, "download");
  } finally {
    downloadInFlight = false;
    activeOperation = null;
  }
}

function installUpdateSafely() {
  if (isDev) return reportUnavailable();
  if (!updateDownloaded) {
    return {
      ok: false,
      state: "error",
      message: "The update must finish downloading before it can be installed.",
      operation: "install",
    };
  }
  if (installationStarted) {
    return { ok: true, state: "installation-pending" };
  }

  installationStarted = true;
  activeOperation = "install";
  try {
    autoUpdater.quitAndInstall();
    return { ok: true, state: "installation-pending" };
  } catch (error) {
    installationStarted = false;
    activeOperation = null;
    return reportUpdateError(error, "install");
  }
}

function setupAutoUpdater() {
  if (!isDev) {
    autoUpdater.autoDownload = false;
    autoUpdater.autoInstallOnAppQuit = false;

    autoUpdater.on("checking-for-update", () => {
      sendUpdateStatus("update-checking");
    });

    autoUpdater.on("update-available", (info) => {
      updateAvailable = true;
      updateDownloaded = false;
      availableVersion = info.version;
      sendUpdateStatus("update-available", { version: info.version });
    });

    autoUpdater.on("update-not-available", () => {
      updateAvailable = false;
      availableVersion = null;
      sendUpdateStatus("update-not-available");
    });

    autoUpdater.on("download-progress", (progress) => {
      sendUpdateStatus("update-download-progress", {
        percent: progress.percent,
      });
    });

    autoUpdater.on("update-downloaded", (info) => {
      updateAvailable = true;
      updateDownloaded = true;
      availableVersion = info.version;
      sendUpdateStatus("update-downloaded", { version: info.version });
    });

    autoUpdater.on("error", (error) => {
      reportUpdateError(error);
    });
  }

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
  setupAutoUpdater();
  createWindow();

  app.on("activate", () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow();
    }
  });
});

app.on("window-all-closed", () => {
  if (process.platform !== "darwin") {
    app.quit();
  }
});
