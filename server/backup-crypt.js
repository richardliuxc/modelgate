/* 备份包加密（AES-256-GCM 整包加密）
 *
 * 备份 zip 里有 .secret（上游 Key 的主密钥），导出的文件一旦落到网盘就是明文凭据。
 * 这里不碰 zip 内部格式，而是把整包 zip 再套一层加密，产出一个 .zip.enc：
 *
 *   MGENC1(6 字节) | salt(16) | iv(12) | gcm tag(16) | 密文
 *
 * 密钥用 scrypt(口令, salt) 现算，不落盘、不进日志；口令忘了就解不开，这是设计意图。
 */
import crypto from 'node:crypto';

const MAGIC = Buffer.from('MGENC1');

export function isEncrypted(buffer) {
  return buffer.length > MAGIC.length + 34 && buffer.subarray(0, MAGIC.length).equals(MAGIC);
}

function derive(password, salt) {
  return crypto.scryptSync(String(password), salt, 32, { N: 16384, r: 8, p: 1 });
}

export function encryptBackup(zipBuffer, password) {
  const salt = crypto.randomBytes(16);
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv('aes-256-gcm', derive(password, salt), iv);
  const body = Buffer.concat([cipher.update(zipBuffer), cipher.final()]);
  return Buffer.concat([MAGIC, salt, iv, cipher.getAuthTag(), body]);
}

export function decryptBackup(buffer, password) {
  if (!isEncrypted(buffer)) return buffer;
  if (!password) {
    throw Object.assign(new Error('这个备份是加密的，需要先输入导出时设置的口令'), { status: 400, code: 'BACKUP_PASSWORD_REQUIRED' });
  }
  const salt = buffer.subarray(MAGIC.length, MAGIC.length + 16);
  const iv = buffer.subarray(MAGIC.length + 16, MAGIC.length + 28);
  const tag = buffer.subarray(MAGIC.length + 28, MAGIC.length + 44);
  const body = buffer.subarray(MAGIC.length + 44);
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', derive(password, salt), iv);
    decipher.setAuthTag(tag);
    return Buffer.concat([decipher.update(body), decipher.final()]);
  } catch {
    throw Object.assign(new Error('口令不对，或备份文件已损坏'), { status: 400, code: 'BACKUP_PASSWORD_WRONG' });
  }
}
