# VaultBack releases

VaultBack is a self-hosted MySQL and MariaDB backup manager. This repository publishes its releases and installers. It does not contain the source code.

Download a release from the [releases page](https://github.com/dr-rei/VaultBack/releases). Each release has a Linux x64 and a Windows x64 archive and a signed update manifest. Installed copies find new versions here from **Settings → Software updates**.

## Install or upgrade

Node.js 22 or newer and PM2 are required. The installers keep `data/`, `.env` and `tools/`. Review a script before running it.

aaPanel (install only; start the project from the aaPanel GUI):

```bash
curl --fail --location --proto '=https' --tlsv1.2 \
  https://raw.githubusercontent.com/dr-rei/VaultBack/main/scripts/install-aapanel.sh \
  | sudo bash -s -- /www/wwwroot/vaultback
```

Linux:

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

Use of VaultBack is subject to [LICENSE](LICENSE) and the [terms of use](docs/TERMS_OF_USE.md).
