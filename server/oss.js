import crypto from 'node:crypto';

/**
 * 阿里云 OSS（V1 签名，路径风格 https://endpoint/bucket/key）
 * 仅依赖内置 crypto / fetch，不引入 SDK。
 */

function endpointHost(endpoint) {
  return String(endpoint || '')
    .replace(/^https?:\/\//, '')
    .replace(/\/+$/, '');
}

function sign({ method, bucket, key = '', query = '', contentType = '', md5 = '', date, secret, headers = {} }) {
  const canonicalResource = `/${bucket}/${key}${query}`;
  const ossHeaders = Object.keys(headers)
    .filter((k) => k.toLowerCase().startsWith('x-oss-'))
    .sort()
    .map((k) => `${k.toLowerCase()}:${headers[k]}\n`)
    .join('');
  const stringToSign = `${method}\n${md5}\n${contentType}\n${date}\n${ossHeaders}${canonicalResource}`;
  return crypto.createHmac('sha1', secret).update(stringToSign).digest('base64');
}

function httpDate() {
  return new Date().toUTCString();
}

function baseUrl(oss, bucket = oss.bucket) {
  const host = endpointHost(oss.endpoint);
  if (!host) throw new Error('请先填写 Endpoint');
  const scheme = /^https?:\/\//.test(oss.endpoint) ? oss.endpoint.split(':')[0] : 'https';
  /* 走三级域名（virtual-hosted）：新版桶已经禁止 https://endpoint/bucket 这种路径式访问，
     会直接返回 SecondLevelDomainForbidden。CanonicalizedResource 仍是 /bucket/key，签名不受影响。 */
  if (bucket && !host.startsWith(`${bucket}.`)) return `${scheme}://${bucket}.${host}`;
  return `${scheme}://${host}`;
}

export async function testOss(oss) {
  if (!oss.endpoint || !oss.bucket || !oss.access_key || !oss.secret_key) {
    return { ok: false, message: 'Endpoint / Bucket / AccessKey / SecretKey 四项都要填' };
  }
  const date = httpDate();
  /* 别用 ?bucketInfo：最小权限的 RAM 子账号通常没给 GetBucketInfo，会误报 AccessDenied。
     改用列一次对象（GET 桶根）探活，只要 PutObject/ListObjects 这条链路通就算连接正常。 */
  const signature = sign({
    method: 'GET',
    bucket: oss.bucket,
    key: '',
    query: '',
    date,
    secret: oss.secret_key,
  });
  const url = `${baseUrl(oss)}/`;
  const started = Date.now();
  try {
    const res = await fetch(url, {
      method: 'GET',
      headers: {
        Date: date,
        Authorization: `OSS ${oss.access_key}:${signature}`,
      },
      signal: AbortSignal.timeout(15000),
    });
    const text = await res.text();
    const latency = Date.now() - started;
    if (!res.ok) {
      return {
        ok: false,
        latency,
        status: res.status,
        message: extractOssError(text) || `OSS 返回 ${res.status}`,
      };
    }
    const name = /<Name>([^<]+)<\/Name>/.exec(text)?.[1] || oss.bucket;
    const objects = (text.match(/<Key>/g) || []).length;
    return { ok: true, latency, bucket: name, location: '', objects, message: `连接成功（桶内前 ${objects} 个对象可见）` };
  } catch (err) {
    return { ok: false, message: err?.name === 'TimeoutError' ? '连接超时（15s）' : String(err?.message || err) };
  }
}

function extractOssError(xml) {
  const code = /<Code>([^<]+)<\/Code>/.exec(xml || '')?.[1];
  const msg = /<Message>([^<]+)<\/Message>/.exec(xml || '')?.[1];
  if (!code && !msg) return '';
  return [code, msg].filter(Boolean).join(' · ');
}

export function publicUrl(oss, key) {
  if (oss.cdn_domain) {
    const base = String(oss.cdn_domain).replace(/^https?:\/\//, '').replace(/\/+$/, '');
    return `https://${base}/${key}`;
  }
  return `${baseUrl(oss)}/${key}`;
}

export async function putObject(oss, key, buffer, contentType = 'application/octet-stream') {
  const date = httpDate();
  const md5 = crypto.createHash('md5').update(buffer).digest('base64');
  const signature = sign({
    method: 'PUT',
    bucket: oss.bucket,
    key,
    contentType,
    md5,
    date,
    secret: oss.secret_key,
  });
  const res = await fetch(`${baseUrl(oss)}/${key}`, {
    method: 'PUT',
    headers: {
      Date: date,
      'Content-Type': contentType,
      'Content-MD5': md5,
      Authorization: `OSS ${oss.access_key}:${signature}`,
    },
    body: buffer,
    signal: AbortSignal.timeout(60000),
  });
  if (!res.ok) {
    const text = await res.text();
    throw new Error(`OSS 上传失败：${extractOssError(text) || res.status}`);
  }
  return publicUrl(oss, key);
}

/** 把上游返回的媒体 URL 抓下来转存 OSS，返回新的外链 */
export async function transferUrl(oss, url, prefix = 'gateway/', timeoutMs = 15000) {
  /* 转存是「顺手做」的事，不能拖住调用方：给一个短超时，失败就退回上游直链 */
  const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  if (!res.ok) throw new Error(`下载媒体失败：${res.status}`);
  const type = res.headers.get('content-type') || 'application/octet-stream';
  const ext = pickExt(type, url);
  const buf = Buffer.from(await res.arrayBuffer());
  const stamp = new Date();
  const day = `${stamp.getFullYear()}${String(stamp.getMonth() + 1).padStart(2, '0')}${String(stamp.getDate()).padStart(2, '0')}`;
  const key = `${prefix.replace(/^\/+/, '').replace(/\/?$/, '/')}${day}/${crypto.randomBytes(8).toString('hex')}.${ext}`;
  return putObject(oss, key, buf, type);
}

function pickExt(type, url) {
  const map = {
    'image/png': 'png',
    'image/jpeg': 'jpg',
    'image/webp': 'webp',
    'image/gif': 'gif',
    'video/mp4': 'mp4',
    'audio/mpeg': 'mp3',
  };
  if (map[type]) return map[type];
  const m = /\.([a-z0-9]{2,4})(?:\?|#|$)/i.exec(url || '');
  return m ? m[1].toLowerCase() : 'bin';
}
