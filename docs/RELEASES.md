# VaultBack release and in-app update operations

VaultBack is distributed as versioned release archives. A deployment does not need Git access after the initial installation, and normal updates do not use `git pull`.

## Release topology

```text
Developer workstation
        │ push tag v1.2.3
        ▼
GitHub Actions
  build + package + SHA-256
        ▼
GitHub Release
  VaultBack-1.2.3-linux-x64.tar.gz
  latest.json
        ▲
        │ HTTPS manifest check/download
        │
VaultBack administrator → Settings → Software updates
        │
        └─ updater preserves data/.env/tools, replaces application files, restarts PM2
```

The included workflow publishes Linux x64 for aaPanel and Windows x64 packages from the same application source. Add another artifact to the manifest when publishing an ARM build; the artifact key must match `${process.platform}-${process.arch}`, for example `linux-arm64`.

## One-command bootstrap installers

The repository hosts small Linux and Windows bootstrap scripts so an administrator does not need to upload an archive, extract it, run `npm ci`, and restart PM2 as separate steps. The aaPanel launcher is intentionally install-only; aaPanel remains responsible for the PM2 stop/start controls. The general Linux and Windows launchers can manage PM2 when that is desired.

aaPanel install-only mode:

```bash
curl --fail --location --proto '=https' --tlsv1.2 \
  https://raw.githubusercontent.com/dr-rei/VaultBack/main/scripts/install-aapanel.sh \
  | sudo bash -s -- /www/wwwroot/vaultback
```

This command runs the installer as `www`, preserves `data/`, `.env`, and `tools/`, and does not touch the current PM2 process. Restart the project from the aaPanel GUI after the command completes. It also repairs ownership of the application directory as `www:www`.

Linux/aaPanel:

```bash
curl --fail --location --proto '=https' --tlsv1.2 \
  https://raw.githubusercontent.com/dr-rei/VaultBack/main/scripts/install-release.sh \
  | sudo -u www -H env "PATH=$PATH" bash -s -- /www/wwwroot/vaultback
```

Windows PowerShell:

```powershell
$installer = Join-Path $env:TEMP 'vaultback-install.ps1'
Invoke-WebRequest -UseBasicParsing https://raw.githubusercontent.com/dr-rei/VaultBack/main/scripts/install-release.ps1 -OutFile $installer
powershell -ExecutionPolicy Bypass -File $installer -AppRoot 'C:\VaultBack' -Pm2App vaultback
Remove-Item -LiteralPath $installer -Force
```

The default PM2 process name is `vaultback`; use `--pm2-app` on Linux or `-Pm2App` on Windows when it differs. On aaPanel, run the Linux command as `www` so the application and PM2 files have the correct owner. The installer supports an empty application directory for first installation and an existing deployment for upgrades. It downloads the platform artifact, verifies its SHA-256 value from `latest.json`, preserves `data/`, `.env`, and `tools/`, installs production dependencies, starts or restarts PM2, and checks `/api/health` on loopback while sending the configured `APP_DOMAIN` as the `Host` header. If needed, override that header with Linux `--health-host` or Windows `-HealthHost`. Existing application files are restored automatically if the deployment fails.

Required host tools are Node.js 22 or newer, PM2, and the platform's normal `curl`/PowerShell and `tar` utilities. The command still requires first-time configuration of `.env`, the stable encryption key, and database client tools. Review the launcher before piping it into a shell; environments that require pinned inputs can replace the `main` URL with a reviewed Git tag.

## Publish a release

1. Update `version` in `package.json` and commit the change.
2. Create and push an annotated tag with the exact same version:

   ```bash
   git tag -a v1.2.3 -m "VaultBack 1.2.3"
   git push origin main --follow-tags
   ```

3. GitHub Actions runs `.github/workflows/release.yml`, builds `dist/`, creates the archive, calculates its SHA-256 checksum, creates `latest.json`, signs it into `latest.json.sig` with the `UPDATE_SIGNING_KEY` secret, and publishes a GitHub Release.
4. Confirm the release asset and `latest.json` are publicly readable before enabling automatic checks for users. The manifest includes the release history, so administrators running an older version can review every newer release in **Settings → Software updates**.

Release descriptions are generated from the Conventional Commit prefixes between the previous tag and the new tag. `feat:` entries appear under **New features**, `fix:` under **Bug fixes**, `security:` under **Security**, and `docs:` under **Documentation**. Every release also includes upgrade notes and a direct comparison link. Use clear messages such as `feat: show application version in footer` or `fix: use POST for release checks` so the public release page explains what changed.

Do not put `data/`, `.env`, credentials, local backups, or `tools/` binaries into the release archive. The package script intentionally excludes them.

## Sign update manifests

The in-app updater accepts `latest.json` only with a valid detached Ed25519 signature in `latest.json.sig` (base64 of the 64-byte signature over the exact file bytes). The release workflow signs the manifest with the repository secret `UPDATE_SIGNING_KEY` and **fails if the secret is missing**, so a release is never published with an unsigned manifest.

Generate the key pair once, on a trusted machine, outside the repository:

```bash
openssl genpkey -algorithm ed25519 -out update-signing-key.pem
openssl pkey -in update-signing-key.pem -pubout -out update-public-key.pem
```

(Without OpenSSL: `node -e "const k=require('crypto').generateKeyPairSync('ed25519');require('fs').writeFileSync('update-signing-key.pem',k.privateKey.export({type:'pkcs8',format:'pem'}),{mode:0o600});require('fs').writeFileSync('update-public-key.pem',k.publicKey.export({type:'spki',format:'pem'}))"`.)

1. Store the full contents of `update-signing-key.pem` as the GitHub Actions secret `UPDATE_SIGNING_KEY` (Settings → Secrets and variables → Actions). Keep an offline backup; never commit it.
2. Commit `update-public-key.pem` as `scripts/release-keys/update-public-key.pem`. Releases ship it, and installs pin it. `scripts/sign-release-manifest.mjs` refuses to sign when the secret does not match this file.
3. The first release that ships the public key still has to be installed with the release install scripts (or with `UPDATE_PUBLIC_KEY` set by hand), because older installs did not check signatures and installs without a key refuse in-app updates.

To sign a manifest by hand: `UPDATE_SIGNING_KEY="$(cat update-signing-key.pem)" node scripts/sign-release-manifest.mjs --manifest release/latest.json`.

Key rotation: commit the new public key and release with the **old** signing key once (installs trust the release signed by the key they pin, then pin the new key it ships); afterwards switch the secret to the new private key. If the private key leaks, remove it from the secret, publish a new key, and tell operators to set `UPDATE_PUBLIC_KEY` or reinstall with the install scripts, because a leaked key can sign a manifest that installs trust.

A self-hosted feed must publish `latest.json.sig` next to `latest.json` (or set `UPDATE_SIGNATURE_URL`) and set `UPDATE_PUBLIC_KEY` to its own public key.

## Configure a deployment

For the default GitHub feed, no update URL is required. To use a private or self-hosted release server, set an HTTPS URL in `.env`:

```env
UPDATE_MANIFEST_URL=https://updates.example.com/vaultback/latest.json
UPDATE_CHANNEL=stable
UPDATE_PM2_APP=vaultback
```

The manifest must contain a semantic `version`, optional release notes, and an artifact for the current platform. Each artifact must include an HTTPS `url`, a lowercase or uppercase 64-character SHA-256 `sha256`, and optional `bytes`. Example:

```json
{
  "version": "1.2.3",
  "channel": "stable",
  "releaseNotesUrl": "https://github.com/dr-rei/VaultBack/releases/tag/v1.2.3",
  "releases": [
    {
      "version": "1.2.3",
      "releaseNotesUrl": "https://github.com/dr-rei/VaultBack/releases/tag/v1.2.3"
    },
    {
      "version": "1.2.2",
      "releaseNotesUrl": "https://github.com/dr-rei/VaultBack/releases/tag/v1.2.2"
    }
  ],
  "artifacts": {
    "linux-x64": {
      "url": "https://updates.example.com/vaultback/VaultBack-1.2.3-linux-x64.tar.gz",
      "sha256": "replace-with-the-64-character-sha256",
      "bytes": 1234567
    }
  }
}
```

`UPDATE_PM2_APP` is important for unattended updates. The updater stops the named PM2 process, verifies the archive, makes a rollback copy of managed application files, installs dependencies, restarts PM2, and checks `/api/health`. If installation or health verification fails, it restores the previous release and restarts PM2. The updater never replaces `data/`, `tools/`, or `.env`. It runs with a minimal environment (no credentials or encryption keys) and holds `data/update.lock` for its whole run, so only one update runs at a time.

## aaPanel user flow

1. Keep the project under PM2 with **Auto Restart** enabled and a single instance.
2. Set `UPDATE_PM2_APP=vaultback` in the deployment `.env` or PM2 environment.
3. Sign in as an administrator and open **Settings → Software updates**.
4. Select **Check for updates**. Review the complete list of releases newer than the installed version; each entry links to its changelog.
5. Select **Install update** for the latest verified package.
6. Do not start a backup while the update is installing. The browser may disconnect briefly while PM2 restarts the process.
7. If the site does not return, inspect `pm2 status`, `pm2 logs vaultback`, `data/update-status.json`, and `data/logs/update.log` for the exact updater stage and command output.

Before every upgrade, retain a copy of `data/`, `.env`, and the current `APP_ENCRYPTION_KEY`. The release updater is designed to preserve them, but these are still the recovery boundary for encrypted credentials and application state.
