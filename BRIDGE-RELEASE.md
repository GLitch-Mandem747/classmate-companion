# Releasing the v1.0.3 bridge

Rules: keep v1.0.3 as the latest release in this repository for good. All later
updates go to `classmate-companion-updates`.

## Before you start
- Actions variables: `VITE_SUPABASE_URL`, `VITE_SUPABASE_PUBLISHABLE_KEY`.
- Windows builds require Go 1.27.5 to compile the native recovery bootstrap.
- Actions secret: `UPDATES_REPO_TOKEN`, a fine-grained token with
  "Contents: read and write" on `classmate-companion-updates` only.

`npm run dist` builds the bootstrap and stages the updater helper (with its
full Node dependency tree) before Electron Builder. When invoking Electron
Builder directly, first run `npm run build:bootstrap` and `npm run stage:helper`.
The installer
places the bootstrap at the normal application shortcut path and keeps the
Electron runtime under the distinct `Classmate Companion Runtime.exe` name.
Desktop and Start Menu shortcuts must point to `Classmate Companion.exe` (the
bootstrap), not directly to the Electron runtime.
The current build does not sign the bootstrap or installer. Confirm the
deployment's Windows App Control policy permits them, or add approved code
signing before distribution; do not treat a successful CI build as proof that
managed school PCs will allow execution.

## Order
1. Merge this branch after the "Windows installer CI" run passes.
2. Run "Draft bridge release v1.0.3". Download the installer from the draft.
3. Test on a Windows PC (below). Do not publish the draft yet.
4. Run "Draft app.asar update" and publish that draft in the updates repository.
5. Publish the v1.0.3 draft here with "Set as the latest release" ticked.
6. Add the Actions variable `BRIDGE_LIVE` = `true`.

## Windows tests
- [ ] Install the public v1.0.0 installer and sign in.
- [ ] Run the v1.0.3 installer over it: still signed in, app opens.
- [ ] Old-updater test: publish the three bridge files to a private-use PUBLIC test
      repository; in the installed v1.0.0, edit `resources\app-update.yml` so `repo:`
      names it. The app should offer 1.0.3, install it and keep you signed in.
- [ ] Repeat with an "install for all users" copy.
- [ ] A fresh v1.0.3 install shows the sign-in screen.
- [ ] After publishing the 1.0.3 update files, "Check for updates" says up to date.
- [ ] With the first 1.0.4: download, restart, app reopens on 1.0.4.
- [ ] With Wi-Fi off during a download: clear error, app keeps working.
- [ ] Run the packaged bootstrap smoke test and update/rollback test from the
      Windows installer CI artifact before publishing.
