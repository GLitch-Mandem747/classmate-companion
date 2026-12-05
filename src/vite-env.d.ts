/// <reference types="vite/client" />

interface UpdateInfo {
  version: string;
}

interface DownloadProgress {
  percent: number;
}

type UpdateOperation = 'check' | 'download' | 'install';

type UpdateActionResult =
  | {
      ok: true;
      state: 'checking' | 'busy' | 'downloaded' | 'installation-pending';
      message?: string;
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
  checkForUpdates: () => Promise<UpdateActionResult>;
  downloadUpdate: () => Promise<UpdateActionResult>;
  installUpdate: () => Promise<UpdateActionResult>;
  onUpdateChecking: (callback: () => void) => () => void;
  onUpdateAvailable: (callback: (info: UpdateInfo) => void) => () => void;
  onUpdateNotAvailable: (callback: () => void) => () => void;
  onUpdateDownloadProgress: (callback: (progress: DownloadProgress) => void) => () => void;
  onUpdateDownloaded: (callback: (info: UpdateInfo) => void) => () => void;
  onUpdateError: (callback: (error: UpdateError) => void) => () => void;
}

interface Window {
  electronAPI?: ElectronAPI;
}
