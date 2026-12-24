// Post-quantum protection for receipts at rest.
// The worker seals each receipt with ML-KEM-768 (FIPS 203) + AES-256-GCM; the API
// decrypts it on read. PostgreSQL only ever stores ciphertext, so a stolen database
// copy stays unreadable, even to a future quantum computer.
// The 64-byte key seed comes from SSM Parameter Store (PQ_SEED), never from Git.
const crypto = require('crypto');

const ALG = 'ML-KEM-768+AES-256-GCM';
const b64 = (bytes) => Buffer.from(bytes).toString('base64');
const raw = (text) => Buffer.from(text, 'base64');

// The library is ESM only, so it is loaded with import().
const kem = async () => (await import('@noble/post-quantum/ml-kem.js')).ml_kem768;

async function keysFromSeed(hex) {
  if (!hex) return null; // feature off
  if (!/^[0-9a-f]{128}$/i.test(hex)) throw new Error('PQ_SEED must be 64 bytes in hex');
  return (await kem()).keygen(new Uint8Array(Buffer.from(hex, 'hex')));
}

// KEM shared secret -> AES key, bound to this exact KEM ciphertext.
const aesKey = (secret, kemCt) =>
  Buffer.from(crypto.hkdfSync('sha256', secret, kemCt, 'dispatch26/receipt/v1', 32));

async function seal(body, publicKey, tripId) {
  const { cipherText, sharedSecret } = (await kem()).encapsulate(publicKey);
  const iv = crypto.randomBytes(12);
  const c = crypto.createCipheriv('aes-256-gcm', aesKey(sharedSecret, cipherText), iv);
  c.setAAD(Buffer.from(tripId)); // a receipt cannot be moved to another trip
  const data = Buffer.concat([c.update(JSON.stringify(body), 'utf8'), c.final()]);
  return { alg: ALG, kem: b64(cipherText), iv: b64(iv), tag: b64(c.getAuthTag()), data: b64(data) };
}

const isSealed = (body) => Boolean(body && body.alg === ALG);

async function open(box, secretKey, tripId) {
  const kemCt = new Uint8Array(raw(box.kem));
  const secret = (await kem()).decapsulate(kemCt, secretKey);
  const d = crypto.createDecipheriv('aes-256-gcm', aesKey(secret, kemCt), raw(box.iv), { authTagLength: 16 });
  d.setAAD(Buffer.from(tripId));
  d.setAuthTag(raw(box.tag));
  return JSON.parse(Buffer.concat([d.update(raw(box.data)), d.final()]).toString('utf8'));
}

module.exports = { ALG, keysFromSeed, seal, open, isSealed };
