// Verify the exact minisign format emitted by Tauri CLI 2.13.1. No npm dependencies.
import { createHash, createPublicKey, verify } from 'node:crypto';
import { createReadStream, readFileSync } from 'node:fs';

function requireValid(condition) {
  if (!condition) throw new Error('Invalid updater signature');
}

// Buffer.from alone accepts whitespace, URL-safe variants and truncated input.
function decode(text, size) {
  const bytes = Buffer.from(text, 'base64');
  requireValid(bytes.toString('base64') === text && (size === undefined || bytes.length === size));
  return bytes;
}

function lines(text, count) {
  const fields = decode(text).toString('latin1').split('\n');
  requireValid(fields.length === count + 1 && fields.pop() === '');
  return fields;
}

try {
  const { pubkey, version, files, scope } = JSON.parse(readFileSync(0, 'utf8'));
  const [header, payload] = lines(pubkey, 2);
  const key = decode(payload, 42);
  const id = key.subarray(2, 10);
  const label = id.readBigUInt64LE().toString(16).toUpperCase().padStart(16, '0');
  requireValid(key.toString('latin1', 0, 2) === 'Ed' && header === `untrusted comment: minisign public key: ${label}`);
  const publicKey = createPublicKey({
    format: 'jwk', key: { kty: 'OKP', crv: 'Ed25519', x: key.subarray(10).toString('base64url') },
  });

  const count = { release: 3, 'macos-arm64': 1, 'windows-x64': 2 }[scope];
  requireValid(files.length === count && new Set(files.map(file => file.original)).size === count);
  for (const { path, original, signature } of files) {
    const [comment, encoded, trusted, global] = lines(signature, 4);
    const packet = decode(encoded, 74);
    requireValid(comment === 'untrusted comment: signature from tauri secret key');
    requireValid(packet.toString('latin1', 0, 2) === 'ED' && packet.subarray(2, 10).equals(id));
    const sig = packet.subarray(10);
    const hash = createHash('blake2b512');
    for await (const chunk of createReadStream(path)) hash.update(chunk);
    requireValid(verify(null, hash.digest(), publicKey, sig));

    // The second Ed25519 signature authenticates the raw signature + trusted
    // comment (excluding its prefix), binding both Tauri's original name and version.
    const prefix = 'trusted comment: ';
    requireValid(trusted.startsWith(prefix));
    const body = trusted.slice(prefix.length);
    const message = Buffer.concat([sig, Buffer.from(body, 'latin1')]);
    requireValid(verify(null, message, publicKey, decode(global, 64)));
    const timestamp = body.split('\t', 1)[0];
    requireValid(/^timestamp:[1-9][0-9]{9}$/.test(timestamp));
    requireValid(body === `${timestamp}\tfile:${original}\tversion:${version}`);
  }
} catch {
  // Never echo the input or parser diagnostics into an Actions log.
  process.exitCode = 1;
}
