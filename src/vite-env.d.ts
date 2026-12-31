/// <reference types="vite/client" />

interface UpdateInfo {
  version: string;
  releaseNotes?: string;
}

interface DownloadProgress {
  percent: number;
}

type UpdateOperation = 'check' | 'download' | 'install';

type UpdateActionResult =
  | {
      ok: true;
      state: 'checking' | 'available' | 'no-update' | 'busy' | 'downloaded' | 'installation-pending';
      message?: string;
      version?: string;
    }
  | {
      ok: false;
      state: 'error' | 'unavailable';
      message: string;
      operation?: UpdateOperation;
    };

interface UpdateError {
  message: string;
  operation: UpdateOperation;
}

interface ElectronAPI {
  reportReady: () => void;
  checkForUpdates: () => Promise<UpdateActionResult>;
  downloadUpdate: () => Promise<UpdateActionResult>;
  installUpdate: () => Promise<UpdateActionResult>;
  onUpdateChecking: (callback: () => void) => () => void;
  onUpdateAvailable: (callback: (info: UpdateInfo) => void) => () => void;
  onUpdateNotAvailable: (callback: () => void) => () => void;
  onUpdateDownloadProgress: (callback: (progress: DownloadProgress) => void) => () => void;
  onUpdateDownloaded: (callback: (info: UpdateInfo) => void) => () => void;
  onUpdateVerifying: (callback: (info: UpdateInfo) => void) => () => void;
  onUpdateInstalling: (callback: (info: UpdateInfo) => void) => () => void;
  onUpdateError: (callback: (error: UpdateError) => void) => () => void;
}

interface Window {
  electronAPI?: ElectronAPI;
}
