const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const { Wallet } = require('ethers');

const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'artknow-test-'));
const dbFile = path.join(tmpDir, 'artknow.db');
const adminWallet = Wallet.createRandom();

process.env.ARTKNOW_DB_FILE = dbFile;
process.env.ADMIN_WALLETS = adminWallet.address;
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
    if (req.url === '/delete') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ artworkId: parsed.artworkId, deleted: true }));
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

async function signInWithWallet(wallet = Wallet.createRandom(), { lowercase = false } = {}) {
  const ip = `203.0.113.${Math.floor(Math.random() * 200) + 1}`;
  const challengeRes = await fetch(`${baseUrl}/api/auth/wallet/challenge`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
    body: JSON.stringify({ address: lowercase ? wallet.address.toLowerCase() : wallet.address }),
  });
  assert.equal(challengeRes.status, 200);
  const challenge = await challengeRes.json();
  const signature = await wallet.signMessage(challenge.message);

  const verifyRes = await fetch(`${baseUrl}/api/auth/wallet/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Forwarded-For': ip },
    body: JSON.stringify({ message: challenge.message, nonce: challenge.nonce, signature }),
  });
  if (verifyRes.status !== 200 && verifyRes.status !== 201) {
    assert.fail(`Expected 200/201, got ${verifyRes.status}: ${await verifyRes.text()}`);
  }
  const verifyJson = await verifyRes.json();
  assert.equal(verifyJson.user.wallet, wallet.address.toLowerCase());
  const cookie = verifyRes.headers.get('set-cookie').split(';')[0];
  return { cookie, wallet, user: verifyJson.user };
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

test('write endpoints require wallet authentication', async () => {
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

test('wallet sign-in allows immediate forum post, artwork creation, contribution, and voting', async () => {
  const w1 = await signInWithWallet();
  const w2 = await signInWithWallet();
  const w3 = await signInWithWallet();

  // Can post to forum immediately after wallet auth (no password needed)
  const forumRes = await fetch(`${baseUrl}/api/forum`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: w1.cookie },
    body: JSON.stringify({ message: 'Hello from wallet user!' }),
  });
  assert.equal(forumRes.status, 201);

  const contribRes = await fetch(`${baseUrl}/api/contributions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: w1.cookie },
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
  // Masked wallet label (not full 42-char address)
  assert.ok(item.contributor.includes('...'));

  for (const w of [w1, w2, w3]) {
    const voteRes = await fetch(`${baseUrl}/api/contributions/${item.id}/votes`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Cookie: w.cookie },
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

test('returning wallet user and lowercase MetaMask address can sign in via SIWE', async () => {
  const wallet = Wallet.createRandom();
  await signInWithWallet(wallet, { lowercase: true });
  const second = await signInWithWallet(wallet, { lowercase: true });
  assert.equal(second.user.wallet, wallet.address.toLowerCase());
});

test('admin wallet can moderate forum messages, apply claims, and delete artworks', async () => {
  const user = await signInWithWallet();
  const admin = await signInWithWallet(adminWallet);
  assert.equal(admin.user.isAdmin, true);

  const msgRes = await fetch(`${baseUrl}/api/forum`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: user.cookie },
    body: JSON.stringify({ message: 'Spam message to remove' }),
  });
  assert.equal(msgRes.status, 201);
  const { item: msg } = await msgRes.json();

  const forbiddenDelete = await fetch(`${baseUrl}/api/forum/${msg.id}`, {
    method: 'DELETE',
    headers: { Cookie: user.cookie },
  });
  assert.equal(forbiddenDelete.status, 403);

  const adminDelete = await fetch(`${baseUrl}/api/forum/${msg.id}`, {
    method: 'DELETE',
    headers: { Cookie: admin.cookie },
  });
  assert.equal(adminDelete.status, 200);

  const artRes = await fetch(`${baseUrl}/api/artworks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: user.cookie },
    body: JSON.stringify({
      title: 'Wallet Landscape',
      artist: 'Wallet Painter',
      year: '1900',
      source: 'https://museum.example/wallet-landscape',
    }),
  });
  assert.equal(artRes.status, 201);
  const { item: art } = await artRes.json();

  const claimRes = await fetch(`${baseUrl}/api/contributions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: user.cookie },
    body: JSON.stringify({
      artworkId: art.id,
      field: 'year',
      value: '1901',
      source: 'https://museum.example/updated-catalogue',
    }),
  });
  const { item: claim } = await claimRes.json();

  const applyRes = await fetch(`${baseUrl}/api/contributions/${claim.id}/apply`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: admin.cookie },
  });
  assert.equal(applyRes.status, 200);
  const applied = await applyRes.json();
  assert.equal(applied.artwork.year, '1901');

  const activityRes = await fetch(`${baseUrl}/api/auth/me/activity`, {
    headers: { Cookie: user.cookie },
  });
  assert.equal(activityRes.status, 200);
  const activity = await activityRes.json();
  assert.equal(activity.artworks.length, 1);

  const statsRes = await fetch(`${baseUrl}/api/stats`);
  assert.equal(statsRes.status, 200);
  const stats = await statsRes.json();
  assert.ok(stats.artworks >= 4);

  const delArt = await fetch(`${baseUrl}/api/artworks/${art.id}`, {
    method: 'DELETE',
    headers: { Cookie: admin.cookie },
  });
  assert.equal(delArt.status, 200);
});

test('invalid image upload returns 400', async () => {
  const user = await signInWithWallet();
  const res = await fetch(`${baseUrl}/api/contributions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: user.cookie },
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

test('artwork and contribution with uploaded images are persisted and served via /uploads', async () => {
  const user = await signInWithWallet();
  const tinyPng =
    'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';

  const artRes = await fetch(`${baseUrl}/api/artworks`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: user.cookie },
    body: JSON.stringify({
      title: 'Uploaded Painting',
      artist: 'Local Artist',
      year: '2024',
      type: '绘画',
      source: 'https://example.com/uploaded-painting',
      imageData: tinyPng,
      imageName: 'painting.png',
    }),
  });
  assert.equal(artRes.status, 201);
  const { item: art } = await artRes.json();
  assert.match(art.image, /^\/uploads\/[a-f0-9-]+\.png$/);

  const imgRes = await fetch(`${baseUrl}${art.image}`);
  assert.equal(imgRes.status, 200);
  assert.equal(imgRes.headers.get('content-type'), 'image/png');
  assert.match(imgRes.headers.get('cache-control') || '', /max-age=31536000/);

  // Cross-language category filter: Painting matches 绘画
  const enFilter = await fetch(`${baseUrl}/api/artworks?type=Painting`);
  assert.equal(enFilter.status, 200);
  const enJson = await enFilter.json();
  assert.ok(enJson.items.some((a) => a.id === art.id));

  const contribRes = await fetch(`${baseUrl}/api/contributions`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Cookie: user.cookie },
    body: JSON.stringify({
      artworkId: art.id,
      field: 'medium',
      value: 'Oil on wood',
      source: 'https://example.com/detail-photo',
      imageData: tinyPng,
      imageName: 'detail.png',
    }),
  });
  assert.equal(contribRes.status, 201);
  const { item: contrib } = await contribRes.json();
  assert.match(contrib.image, /^\/uploads\/[a-f0-9-]+\.png$/);

  const contribImgRes = await fetch(`${baseUrl}${contrib.image}`);
  assert.equal(contribImgRes.status, 200);

  const detailRes = await fetch(`${baseUrl}/api/artworks/${art.id}`);
  assert.equal(detailRes.status, 200);
  const detail = await detailRes.json();
  assert.equal(detail.contributions.length, 1);
  assert.equal(detail.contributions[0].image, contrib.image);
});


test('artwork votes require evidence and unique accounts; only vetted reviewers quarantine', async () => {
  const id = 'AK-000001';
  const voter = await signInWithWallet();
  async function cast(cookie, body) {
    return fetch(`${baseUrl}/api/artworks/${id}/votes`, {
      method: 'POST', headers: { 'Content-Type': 'application/json', Cookie: cookie },
      body: JSON.stringify(body)
    });
  }
  assert.equal((await cast(voter.cookie, { choice: 'oppose' })).status, 400);
  const opposition = { choice: 'oppose', reason: 'Attribution disputed', source: 'Museum catalogue, entry 12' };
  assert.equal((await cast(voter.cookie, opposition)).status, 200);
  assert.equal((await cast(voter.cookie, opposition)).status, 409);
  const reviewers = Array.from({ length: 5 }, () => Wallet.createRandom());
  process.env.REVIEW_MODE = 'allowlist';
  process.env.REVIEWER_WALLETS = reviewers.map(w => w.address).join(',');
  try {
    for (const w of reviewers) {
      serverModule.store.insertUser({ id: require('node:crypto').randomUUID(), wallet: w.address.toLowerCase(),
        createdAt: new Date(Date.now() - 8 * 86400000).toISOString() });
      const session = await signInWithWallet(w);
      const result = await cast(session.cookie, opposition);
      assert.equal(result.status, 200);
    }
    assert.equal((await fetch(`${baseUrl}/api/artworks/${id}`)).status, 404);
    const catalog = await (await fetch(`${baseUrl}/api/artworks`)).json();
    assert.ok(!catalog.items.some(a => a.id === id));
    const queue = await fetch(`${baseUrl}/api/admin/artwork-review`, { headers: { 'X-Admin-Token': 'test-admin-secret' } });
    assert.equal(queue.status, 200);
    assert.ok((await queue.json()).items.some(a => a.id === id && a.status === 'QUARANTINED'));
    const restore = await fetch(`${baseUrl}/api/artworks/${id}/status`, {
      method: 'PATCH', headers: { 'Content-Type': 'application/json', 'X-Admin-Token': 'test-admin-secret' },
      body: JSON.stringify({ status: 'SOURCE_VERIFIED' })
    });
    assert.equal(restore.status, 200);
  } finally { delete process.env.REVIEWER_WALLETS; delete process.env.REVIEW_MODE; }
});
