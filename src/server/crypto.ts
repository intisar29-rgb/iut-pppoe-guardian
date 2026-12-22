import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

export class VaultCrypto {
  private readonly masterKey: Buffer;

  constructor(keyFilePath: string) {
    fs.mkdirSync(path.dirname(keyFilePath), { recursive: true });
    if (fs.existsSync(keyFilePath)) {
      const hex = fs.readFileSync(keyFilePath, 'utf8').trim();
      this.masterKey = Buffer.from(hex, 'hex');
    } else {
      this.masterKey = crypto.randomBytes(32);
      fs.writeFileSync(keyFilePath, this.masterKey.toString('hex'), { mode: 0o600 });
    }
  }

  encrypt(plainText: string): string {
    if (!plainText) return '';
    const iv = crypto.randomBytes(12);
    const cipher = crypto.createCipheriv('aes-256-gcm', this.masterKey, iv);
    const enc = Buffer.concat([cipher.update(plainText, 'utf8'), cipher.final()]);
    const tag = cipher.getAuthTag();
    return `${iv.toString('hex')}:${tag.toString('hex')}:${enc.toString('hex')}`;
  }

  decrypt(payload: string): string {
    if (!payload) return '';
    const parts = payload.split(':');
    if (parts.length !== 3) return payload;
    const [ivHex, tagHex, encHex] = parts;
    const decipher = crypto.createDecipheriv(
      'aes-256-gcm',
      this.masterKey,
      Buffer.from(ivHex, 'hex')
    );
    decipher.setAuthTag(Buffer.from(tagHex, 'hex'));
    const dec = Buffer.concat([
      decipher.update(Buffer.from(encHex, 'hex')),
      decipher.final(),
    ]);
    return dec.toString('utf8');
  }

  signSessionToken(accessKey: string): string {
    return crypto
      .createHmac('sha256', this.masterKey)
      .update(`remote-session:${accessKey}`)
      .digest('hex');
  }

  verifyAccessKeyOrSession(provided: string, actualAccessKey: string): boolean {
    if (!provided || !actualAccessKey) return false;
    const expectedSession = this.signSessionToken(actualAccessKey);
    return (
      timingSafeEqualStr(provided, actualAccessKey) ||
      timingSafeEqualStr(provided, expectedSession)
    );
  }
}

export function timingSafeEqualStr(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function maskSecret(secret: string): string {
  if (!secret) return '';
  if (secret.length <= 4) return '••••';
  return `${secret.slice(0, 2)}${'•'.repeat(Math.min(8, secret.length - 3))}${secret.slice(-1)}`;
}

/**
 * Computes Tenda router login hash:
 * hex_md5( base64_utf8(password) + randomChallenge )
 */
export function computeTendaLoginHash(adminPassword: string, randomToken: string): string {
  const b64 = Buffer.from(adminPassword, 'utf8').toString('base64');
  return crypto.createHash('md5').update(b64 + randomToken, 'utf8').digest('hex');
}

export function generateAccessKey(): string {
  return crypto.randomBytes(9).toString('base64url');
}

export function generateNtfyTopic(): string {
  return `iut-pppoe-${crypto.randomBytes(5).toString('hex')}`;
}
