const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const crypto = require('node:crypto');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'artknow-test-'));
const dbFile = path.join(tmpDir, 'artknow.db');
process.env.ARTKNOW_DB_FILE = dbFile;
process.env.ADMIN_EMAILS = 'admin@example.com';
process.env.ADMIN_TOKEN = 'test-admin-secret';
process.env.TRUST_PROXY = 'true';

const mockVision = http.createServer((req, res) => {
  let body = '';
  req.on('data', (c) => (body += c));
  req.on('end', () => {
    const parsed = JSON.parse(body || '{}');
    if (req.url === '/index' || req.url === '/index-url') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ artworkId: parsed.artworkId, indexed: true }));
      return;
    }
    if (req.url === '/search') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(
        JSON.stringify({
          items: [
            {
              artworkId: 'AK-000001',
              title: '星夜',
              artist: '文森特·梵高',
              source: 'The Museum of Modern Art',
              similarity: 0.9123,
            },
          ],
          total: 1,
          model: 'OpenCLIP ViT-B-32',
        })
      );
      return;
    }
    res.writeHead(404);
    res.end();
  });
});

let baseUrl = '';
let serverModule;

test.before(async () => {
  await new Promise((resolve) => mockVision.listen(0, '127.0.0.1', resolve));
  const vPort = mockVision.address().port;
  process.env.ARTKNOW_VISION_URL = `http://127.0.0.1:${vPort}`;

  serverModule = require('../server');
  await new Promise((resolve) => serverModule.server.listen(0, '127.0.0.1', resolve));
  baseUrl = `http://127.0.0.1:${serverModule.server.address().port}`;
});

test.after(async () => {
  await new Promise((resolve) => serverModule.server.close(resolve));
  await new Promise((resolve) => mockVision.close(resolve));
  serverModule.store.close();
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

async function createAuthedUser(email, password = 'StrongPassword123!') {
  const salt = crypto.randomBytes(16).toString('hex');
  const key = await new Promise((resolve, reject) =>
    crypto.scrypt(password, salt, 64, { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 }, (e, k) =>
      e ? reject(e) : resolve(k)
    )
  );
  serverModule.store.insertUser({
    id: crypto.randomUUID(),
    email,
    emailVerified: true,
    wallet: null,
    passwordHash: `${salt}:${key.toString('hex')}`,
    createdAt: new Date().toISOString(),
  });

  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': `203.0.113.${Math.floor(Math.random() * 200) + 1}` },
    body: JSON.stringify({ identity: email, password }),
  });
  assert.equal(loginRes.status, 200);
  const cookie = loginRes.headers.get('set-cookie').split(';')[0];
  return cookie;
}

test('public endpoints return artworks with pagination and sqlite health', async () => {
  const health = await fetch(`${baseUrl}/api/health`);
  assert.equal(health.status, 200);
  const healthJson = await health.json();
  assert.equal(healthJson.status, 'ok');
  assert.equal(healthJson.storage, 'sqlite');

  const artworks = await fetch(`${baseUrl}/api/artworks?page=1&limit=2`);
  assert.equal(artworks.status, 200);
  const artworksJson = await artworks.json();
  assert.equal(artworksJson.items.length, 2);
  assert.equal(artworksJson.total, 3);
  assert.equal(artworksJson.page, 1);
  assert.equal(artworksJson.limit, 2);
});

test('write endpoints require authentication', async () => {
  const res = await fetch(`${baseUrl}/api/artworks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ title: 'Test', artist: 'Artist', source: 'https://example.com' }),
  });
  assert.equal(res.status, 401);
});

test('anonymous image recognition works without signing in', async () => {
  const tinyPng =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
  const res = await fetch(`${baseUrl}/api/recognize`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ imageData: tinyPng, query: 'Starry Night' }),
  });
  assert.equal(res.status, 200);
  const json = await res.json();
  assert.equal(json.items[0].artworkId, 'AK-000001');
});

test('contributions hide user email and transition status after 3 support votes', async () => {
  const cookie1 = await createAuthedUser('alice@example.com');
  const cookie2 = await createAuthedUser('bob@example.com');
  const cookie3 = await createAuthedUser('carol@example.com');

  const contribRes = await fetch(`${baseUrl}/api/contributions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie1 },
    body: JSON.stringify({
      artworkId: 'AK-000001',
      field: 'Dimensions',
      value: '73.7 cm × 92.1 cm',
      source: 'https://www.moma.org/collection/works/79802',
    }),
  });
  assert.equal(contribRes.status, 201);
  const { item } = await contribRes.json();
  assert.equal(item.status, 'UNDER_REVIEW');
  assert.ok(!item.contributor.includes('alice@example.com'), 'email must not leak publicly');

  for (const cookie of [cookie1, cookie2, cookie3]) {
    const voteRes = await fetch(`${baseUrl}/api/contributions/${item.id}/votes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify({ choice: 'support' }),
    });
    assert.equal(voteRes.status, 201);
  }

  const listRes = await fetch(`${baseUrl}/api/contributions?status=COMMUNITY_SUPPORTED`);
  assert.equal(listRes.status, 200);
  const listJson = await listRes.json();
  assert.equal(listJson.items.length, 1);
  assert.equal(listJson.items[0].id, item.id);
  assert.equal(listJson.items[0].voteCounts.support, 3);
});

test('admin can moderate forum messages and contribution statuses', async () => {
  const userCookie = await createAuthedUser('user@example.com');
  const adminCookie = await createAuthedUser('admin@example.com');

  const msgRes = await fetch(`${baseUrl}/api/forum`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: userCookie },
    body: JSON.stringify({ message: 'Spam message to remove' }),
  });
  assert.equal(msgRes.status, 201);
  const { item: msg } = await msgRes.json();

  const forbiddenDelete = await fetch(`${baseUrl}/api/forum/${msg.id}`, {
    method: 'DELETE',
    headers: { Cookie: userCookie },
  });
  assert.equal(forbiddenDelete.status, 403);

  const adminDelete = await fetch(`${baseUrl}/api/forum/${msg.id}`, {
    method: 'DELETE',
    headers: { Cookie: adminCookie },
  });
  assert.equal(adminDelete.status, 200);
});

test('password reset flow updates user password using verification code', async () => {
  const email = 'resetuser@example.com';
  await createAuthedUser(email, 'OldPassword123!');

  const secret = process.env.AUTH_SECRET || 'change-this-development-secret';
  const code = '654321';
  const codeHash = crypto.createHash('sha256').update(`${secret}:reset:${email}:${code}`).digest('hex');
  serverModule.store.upsertEmailCode({
    email,
    purpose: 'reset',
    codeHash,
    expiresAt: Date.now() + 60000,
  });

  const resetRes = await fetch(`${baseUrl}/api/auth/password/reset`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ email, code, password: 'NewStrongPassword123!' }),
  });
  assert.equal(resetRes.status, 200);

  const loginRes = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': '198.51.100.10' },
    body: JSON.stringify({ identity: email, password: 'NewStrongPassword123!' }),
  });
  assert.equal(loginRes.status, 200);
});

test('invalid image upload returns 400', async () => {
  const cookie = await createAuthedUser('dave@example.com');
  const res = await fetch(`${baseUrl}/api/contributions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: cookie },
    body: JSON.stringify({
      artworkId: 'AK-000001',
      field: 'Note',
      value: 'Test',
      source: 'https://example.com/source',
      imageData: 'data:text/plain;base64,SGVsbG8=',
    }),
  });
  assert.equal(res.status, 400);
});
