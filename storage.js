const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');

function hmac(key, data) {
  return crypto.createHmac('sha256', key).update(data).digest();
}

function sha256Hex(data) {
  return crypto.createHash('sha256').update(data).digest('hex');
}

function createMediaStorage({ uploadsDir }) {
  const endpoint = (process.env.S3_ENDPOINT || '').replace(/\/$/, '');
  const bucket = process.env.S3_BUCKET || '';
  const region = process.env.S3_REGION || 'auto';
  const accessKeyId = process.env.S3_ACCESS_KEY_ID || '';
  const secretAccessKey = process.env.S3_SECRET_ACCESS_KEY || '';
  const publicUrlBase = (process.env.S3_PUBLIC_URL || '').replace(/\/$/, '');

  const s3Enabled = Boolean(endpoint && bucket && accessKeyId && secretAccessKey);

  async function uploadToS3(key, buffer, contentType) {
    const targetUrl = new URL(`${endpoint}/${bucket}/${key}`);
    const now = new Date();
    const amzDate = now.toISOString().replace(/[:-]|\.\d{3}/g, '');
    const dateStamp = amzDate.slice(0, 8);
    const payloadHash = sha256Hex(buffer);

    const headers = {
      host: targetUrl.host,
      'content-type': contentType,
      'x-amz-content-sha256': payloadHash,
      'x-amz-date': amzDate,
    };

    const sortedKeys = Object.keys(headers).sort();
    const canonicalHeaders = sortedKeys.map((k) => `${k}:${headers[k]}\n`).join('');
    const signedHeaders = sortedKeys.join(';');
    const canonicalRequest = [
      'PUT',
      targetUrl.pathname,
      '',
      canonicalHeaders,
      signedHeaders,
      payloadHash,
    ].join('\n');

    const credentialScope = `${dateStamp}/${region}/s3/aws4_request`;
    const stringToSign = [
      'AWS4-HMAC-SHA256',
      amzDate,
      credentialScope,
      sha256Hex(canonicalRequest),
    ].join('\n');

    const kDate = hmac(`AWS4${secretAccessKey}`, dateStamp);
    const kRegion = hmac(kDate, region);
    const kService = hmac(kRegion, 's3');
    const kSigning = hmac(kService, 'aws4_request');
    const signature = crypto.createHmac('sha256', kSigning).update(stringToSign).digest('hex');

    const authorization =
      `AWS4-HMAC-SHA256 Credential=${accessKeyId}/${credentialScope}, ` +
      `SignedHeaders=${signedHeaders}, Signature=${signature}`;

    const res = await fetch(targetUrl.toString(), {
      method: 'PUT',
      headers: {
        ...headers,
        Authorization: authorization,
      },
      body: buffer,
    });

    if (!res.ok) {
      const errText = await res.text().catch(() => '');
      throw new Error(`Object storage upload failed (${res.status}): ${errText.slice(0, 200)}`);
    }

    if (publicUrlBase) return `${publicUrlBase}/${key}`;
    return targetUrl.toString();
  }

  return {
    mode: s3Enabled ? 's3' : 'local',

    async saveImage(buffer, ext) {
      const name = `${crypto.randomUUID()}.${ext}`;
      const contentType = ext === 'jpg' ? 'image/jpeg' : `image/${ext}`;
      if (s3Enabled) {
        return uploadToS3(`uploads/${name}`, buffer, contentType);
      }
      fs.mkdirSync(uploadsDir, { recursive: true });
      fs.writeFileSync(path.join(uploadsDir, name), buffer);
      return `/uploads/${name}`;
    },

    removeLocalFiles(paths) {
      for (const p of paths || []) {
        if (typeof p === 'string' && p.startsWith('/uploads/')) {
          const file = path.join(uploadsDir, path.basename(p));
          try {
            if (fs.existsSync(file)) fs.unlinkSync(file);
          } catch {
            // Ignore cleanup failure
          }
        }
      }
    },
  };
}

module.exports = { createMediaStorage };
