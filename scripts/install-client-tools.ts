/**
 * Installs the portable MariaDB client pack into tools/mariadb/<platform>-<arch> through the same
 * ToolInstallerService the GUI uses (official archive, SHA-256 check, size limits). Used by CI;
 * operators can run it too: `npx tsx scripts/install-client-tools.ts`.
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ToolInstallerService } from '../src/backup/tool-installer.service';

async function main() {
  // The installer stages downloads under DATA_DIR/tmp; keep that out of the real data folder.
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'vaultback-tools-'));
  process.env.DATA_DIR = scratch;
  const installer = new ToolInstallerService();
  if (!installer.availablePackages().supported) throw new Error(`No portable client pack for ${process.platform}/${process.arch}`);
  let job: any = installer.startInstall();
  let lastMessage = '';
  while (['queued', 'downloading', 'verifying', 'extracting'].includes(job.state)) {
    await new Promise(resolve => setTimeout(resolve, 2000));
    job = installer.status(job.id);
    const message = `${job.state}: ${job.message}${job.percent != null ? ` (${job.percent}%)` : ''}`;
    if (message !== lastMessage) { console.log(message); lastMessage = message; }
  }
  fs.rmSync(scratch, { recursive: true, force: true });
  if (job.state !== 'completed') throw new Error(job.error || job.message || 'Tool setup failed');
  console.log(`Installed ${job.package} ${job.version} client tools.`);
}

main().catch(error => { console.error(String(error?.message || error)); process.exit(1); });
