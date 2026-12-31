import { useCallback, useEffect, useRef, useState } from 'react';
import { AlertCircle, Check, Download, Loader2, RefreshCw, RotateCw, X } from 'lucide-react';
import { Button } from '@/components/ui/button';

type UpdateStatus =
  | 'idle'
  | 'checking'
  | 'no-update'
  | 'available'
  | 'downloading'
  | 'verifying'
  | 'downloaded'
  | 'installing'
  | 'installation-pending'
  | 'error'
  | 'unavailable';

const developmentMessage =
  'Automatic updates are available only in the packaged production application.';

function getErrorMessage(error: unknown) {
  return error instanceof Error ? error.message : 'An unexpected updater error occurred.';
}

export function UpdateNotifier() {
  const [status, setStatus] = useState<UpdateStatus>('idle');
  const [version, setVersion] = useState('');
  const [releaseNotes, setReleaseNotes] = useState('');
  const [progress, setProgress] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [errorOperation, setErrorOperation] = useState<UpdateOperation>('check');
  const [dismissed, setDismissed] = useState(false);
  const startupCheckRequested = useRef(false);
  const downloadInProgress = useRef(false);
  const installInProgress = useRef(false);

  const checkForUpdates = useCallback(async () => {
    const api = window.electronAPI;
    if (!api) {
      setError(developmentMessage);
      setStatus('unavailable');
      return;
    }

    setError('');
    setStatus('checking');
    try {
      const result = await api.checkForUpdates();
      if (!result.ok) {
        setError(result.message);
        setErrorOperation('check');
        setStatus(result.state === 'unavailable' ? 'unavailable' : 'error');
      } else if (result.state === 'no-update') {
        setStatus('no-update');
      } else if (result.state === 'available') {
        setVersion(result.version || '');
        setStatus('available');
      } else if (result.state === 'busy') {
        setStatus('idle');
      }
    } catch (requestError) {
      setError(getErrorMessage(requestError));
      setErrorOperation('check');
      setStatus('error');
    }
  }, []);

  useEffect(() => {
    const api = window.electronAPI;
    if (!api) {
      setError(developmentMessage);
      setStatus('unavailable');
      return;
    }

    const cleanups = [
      api.onUpdateChecking(() => setStatus('checking')),
      api.onUpdateAvailable((info) => {
        setVersion(info.version);
        setReleaseNotes(info.releaseNotes || '');
        setProgress(null);
        setError('');
        setStatus('available');
        setDismissed(false);
      }),
      api.onUpdateNotAvailable(() => {
        setError('');
        setProgress(null);
        setStatus('no-update');
      }),
      api.onUpdateDownloadProgress((downloadProgress) => {
        setProgress(Math.max(0, Math.min(100, Math.round(downloadProgress.percent))));
        setStatus('downloading');
      }),
      api.onUpdateVerifying((info) => {
        setVersion(info.version);
        setProgress(null);
        setStatus('verifying');
      }),
      api.onUpdateDownloaded((info) => {
        setVersion(info.version);
        setProgress(null);
        setError('');
        setStatus('downloaded');
        setDismissed(false);
      }),
      api.onUpdateInstalling((info) => {
        setVersion(info.version);
        setStatus('installing');
        setDismissed(false);
      }),
      api.onUpdateError((updateError) => {
        setError(updateError.message);
        setErrorOperation(updateError.operation || 'check');
        setProgress(null);
        setStatus('error');
        setDismissed(false);
      }),
    ];

    if (!startupCheckRequested.current) {
      startupCheckRequested.current = true;
      void checkForUpdates();
    }

    return () => cleanups.forEach((cleanup) => cleanup());
  }, [checkForUpdates]);

  const handleDownload = async () => {
    const api = window.electronAPI;
    if (!api || downloadInProgress.current) return;

    downloadInProgress.current = true;
    setError('');
    setProgress(0);
    setStatus('downloading');
    try {
      const result = await api.downloadUpdate();
      if (!result.ok) {
        setError(result.message);
        setErrorOperation('download');
        setStatus(result.state === 'unavailable' ? 'unavailable' : 'error');
      } else if (result.state === 'downloaded') {
        setVersion(result.version || version);
        setStatus('downloaded');
      } else if (result.state === 'busy') {
        setStatus('available');
      }
    } catch (requestError) {
      setError(getErrorMessage(requestError));
      setErrorOperation('download');
      setStatus('error');
    } finally {
      downloadInProgress.current = false;
    }
  };

  const handleInstall = async () => {
    const api = window.electronAPI;
    if (!api || installInProgress.current) return;

    installInProgress.current = true;
    setError('');
    try {
      const result = await api.installUpdate();
      if (!result.ok) {
        installInProgress.current = false;
        setError(result.message);
        setErrorOperation('install');
        setStatus(result.state === 'unavailable' ? 'unavailable' : 'error');
      } else {
        setStatus('installation-pending');
      }
    } catch (requestError) {
      installInProgress.current = false;
      setError(getErrorMessage(requestError));
      setErrorOperation('install');
      setStatus('error');
    }
  };

  if (dismissed) return null;

  const busy =
    status === 'checking' ||
    status === 'downloading' ||
    status === 'verifying' ||
    status === 'installing';

  return (
    <div
      className="fixed bottom-4 right-4 z-[100] w-[min(24rem,calc(100vw-2rem))] rounded-lg border border-border bg-card p-4 shadow-lg"
      role="status"
      aria-live="polite"
    >
      <div className="flex items-start justify-between gap-3">
        <div className="flex min-w-0 items-start gap-2">
          {busy ? (
            <Loader2 className="mt-0.5 h-4 w-4 shrink-0 animate-spin text-primary" />
          ) : status === 'downloaded' ? (
            <Check className="mt-0.5 h-4 w-4 shrink-0 text-primary" />
          ) : status === 'error' || status === 'unavailable' ? (
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0 text-destructive" />
          ) : null}

          <div className="min-w-0 space-y-1">
            {status === 'idle' && (
              <>
                <p className="text-sm font-semibold">Classmate Companion</p>
                <p className="text-xs text-muted-foreground">Check for application updates.</p>
              </>
            )}
            {status === 'checking' && (
              <>
                <p className="text-sm font-semibold">Checking for updates</p>
                <p className="text-xs text-muted-foreground">Looking for a newer application version.</p>
              </>
            )}
            {status === 'no-update' && (
              <>
                <p className="text-sm font-semibold">You are up to date</p>
                <p className="text-xs text-muted-foreground">No newer application version is available.</p>
              </>
            )}
            {status === 'available' && (
              <>
                <p className="text-sm font-semibold">Update available: version {version}</p>
                {releaseNotes && (
                  <p className="line-clamp-3 break-words text-xs text-muted-foreground">{releaseNotes}</p>
                )}
              </>
            )}
            {status === 'downloading' && (
              <>
                <p className="text-sm font-semibold">Downloading update</p>
                <p className="text-xs text-muted-foreground">
                  Version {version} — {progress === null ? 'Preparing download' : `${progress}%`}
                </p>
              </>
            )}
            {status === 'verifying' && (
              <>
                <p className="text-sm font-semibold">Verifying update</p>
                <p className="text-xs text-muted-foreground">
                  Checking the integrity of version {version}.
                </p>
              </>
            )}
            {status === 'downloaded' && (
              <>
                <p className="text-sm font-semibold">Update ready: version {version}</p>
                <p className="text-xs text-muted-foreground">
                  Export your marks first: unsaved marks are lost when the app restarts.
                </p>
              </>
            )}
            {(status === 'installing' || status === 'installation-pending') && (
              <>
                <p className="text-sm font-semibold">Restarting application</p>
                <p className="text-xs text-muted-foreground">
                  Installing version {version}; the application will reopen automatically.
                </p>
              </>
            )}
            {status === 'error' && (
              <>
                <p className="text-sm font-semibold">Update failed</p>
                <p className="break-words text-xs text-muted-foreground">{error}</p>
              </>
            )}
            {status === 'unavailable' && (
              <>
                <p className="text-sm font-semibold">Updater unavailable</p>
                <p className="break-words text-xs text-muted-foreground">{error}</p>
              </>
            )}
          </div>
        </div>
        <Button
          variant="ghost"
          size="icon"
          className="h-6 w-6 shrink-0"
          aria-label="Dismiss update notification"
          onClick={() => setDismissed(true)}
        >
          <X className="h-4 w-4" />
        </Button>
      </div>

      {status === 'downloading' && progress !== null && (
        <div
          className="mt-3 h-2 overflow-hidden rounded-full bg-muted"
          role="progressbar"
          aria-label="Update download progress"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={progress}
        >
          <div className="h-full rounded-full bg-primary transition-[width]" style={{ width: `${progress}%` }} />
        </div>
      )}

      <div className="mt-3 flex gap-2">
        {(status === 'idle' || status === 'no-update' || status === 'unavailable') && (
          <Button size="sm" variant="outline" onClick={checkForUpdates}>
            <RotateCw className="mr-2 h-4 w-4" />
            Check for updates
          </Button>
        )}
        {status === 'available' && (
          <Button size="sm" onClick={handleDownload}>
            <Download className="mr-2 h-4 w-4" />
            Download update
          </Button>
        )}
        {status === 'downloaded' && (
          <Button size="sm" onClick={handleInstall} disabled={installInProgress.current}>
            <RefreshCw className="mr-2 h-4 w-4" />
            Restart and install
          </Button>
        )}
        {status === 'error' && (
          <Button
            size="sm"
            variant="outline"
            onClick={
              errorOperation === 'download'
                ? handleDownload
                : errorOperation === 'install'
                  ? handleInstall
                  : checkForUpdates
            }
          >
            <RotateCw className="mr-2 h-4 w-4" />
            Retry
          </Button>
        )}
      </div>
    </div>
  );
}
