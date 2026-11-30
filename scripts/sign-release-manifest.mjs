// Signs a release manifest (latest.json) with a detached Ed25519 signature for the in-app updater.
// The private key comes from the UPDATE_SIGNING_KEY environment variable (PKCS#8 PEM) and is never
// written to disk or printed. The signature is base64 text over the exact manifest bytes.
//
//   UPDATE_SIGNING_KEY="$(cat update-signing-key.pem)" node scripts/sign-release-manifest.mjs --manifest release/latest.json
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const args = process.argv.slice(2);
function value(name, fallback = '') {
  const index = args.indexOf(`--${name}`);
  return index >= 0 ? String(args[index + 1] || fallback) : fallback;
}

function fail(message) {
  console.error(`::error title=Release signing failed::${message}`);
  process.exit(1);
}

const manifestPath = path.resolve(value('manifest', 'latest.json'));
const outputPath = path.resolve(value('output', `${manifestPath}.sig`));
const pinnedPath = path.resolve(value('public-key', path.join('scripts', 'release-keys', 'update-public-key.pem')));
const secret = String(process.env.UPDATE_SIGNING_KEY || '').trim().replace(/\\n/g, '\n');

if (!secret) fail('UPDATE_SIGNING_KEY is not set. Add the Ed25519 private key (PKCS#8 PEM) as a repository secret; releases are not published unsigned.');
if (!fs.existsSync(manifestPath)) fail(`Manifest not found: ${manifestPath}`);

let privateKey;
try { privateKey = crypto.createPrivateKey(secret); } catch { fail('UPDATE_SIGNING_KEY could not be parsed as a PEM private key.'); }
if (privateKey.asymmetricKeyType !== 'ed25519') fail('UPDATE_SIGNING_KEY must be an Ed25519 key.');

const manifest = fs.readFileSync(manifestPath);
const signature = crypto.sign(null, manifest, privateKey);
const publicKey = crypto.createPublicKey(privateKey);
if (!crypto.verify(null, manifest, publicKey, signature)) fail('The new signature did not verify.');

// When the repository ships a pinned public key, the signing key must match it, or installs would refuse the update.
if (fs.existsSync(pinnedPath)) {
  const pinned = crypto.createPublicKey(fs.readFileSync(pinnedPath, 'utf8'));
  if (!crypto.verify(null, manifest, pinned, signature)) fail(`UPDATE_SIGNING_KEY does not match the pinned public key in ${path.relative(process.cwd(), pinnedPath)}.`);
} else {
  console.warn(`::warning title=No pinned update key::${path.relative(process.cwd(), pinnedPath)} is missing, so installs of this release will refuse in-app updates until a public key is configured.`);
}

fs.writeFileSync(outputPath, `${signature.toString('base64')}\n`);
console.log(`Wrote ${outputPath}`);
