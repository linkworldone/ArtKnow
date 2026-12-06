const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const PORT = Number(process.env.PORT || 3000);
const DATA_FILE = process.env.ARTKNOW_DATA_FILE || path.join(__dirname, 'data', 'store.json');
const UPLOADS_DIR = path.join(path.dirname(DATA_FILE), 'uploads');
const VISION_URL = (process.env.ARTKNOW_VISION_URL || '').replace(/\/$/, '');
const VISION_TOKEN = process.env.ARTKNOW_VISION_TOKEN || '';

const STATUSES = new Set([
  'UNVERIFIED',
  'UNDER_REVIEW',
  'COMMUNITY_SUPPORTED',
  'SOURCE_VERIFIED',
  'EXPERT_REVIEWED',
  'DISPUTED',
  'REJECTED',
  'SUPERSEDED',
]);

const SEED_ARTWORKS = [
  {
    id: 'AK-000001',
    title: '星夜',
    artist: '文森特·梵高',
    year: '1889',
    type: '绘画',
    movement: '后印象派',
    medium: '布面油画',
    image: 'https://commons.wikimedia.org/wiki/Special:FilePath/Vincent_van_Gogh_Starry_Night.jpg?width=900',
    imageSource: 'Wikimedia Commons · Vincent van Gogh Starry Night',
    source: 'The Museum of Modern Art',
    claims: [],
  },
  {
    id: 'AK-000002',
    title: '睡莲',
    artist: '克劳德·莫奈',
    year: '1906',
    type: '绘画',
    movement: '印象派',
    medium: '布面油画',
    image: 'https://commons.wikimedia.org/wiki/Special:FilePath/Claude_Monet_-_Water_Lilies_-_1906,_Ryerson.jpg?width=900',
    imageSource: 'Wikimedia Commons · Claude Monet, Water Lilies, 1906',
    source: 'Art Institute of Chicago',
    claims: [],
  },
  {
    id: 'AK-000003',
    title: '米洛的维纳斯',
    artist: '古希腊雕塑家（佚名）',
    year: '约公元前 130–100 年',
    type: '雕塑',
    movement: '希腊化时期',
    medium: '大理石',
    image: 'https://commons.wikimedia.org/wiki/Special:FilePath/Venus_de_Milo_Louvre_Ma399.jpg?width=900',
    imageSource: 'Wikimedia Commons · Venus de Milo, Louvre',
    source: '卢浮宫馆藏资料',
    claims: [],
  },
];

class HttpError extends Error {
  constructor(status, message, code) {
    super(message);
    this.status = status;
    this.code = code;
  }
}

function getAuthSecret() {
  if (process.env.AUTH_SECRET) return process.env.AUTH_SECRET;
  if (process.env.NODE_ENV === 'production') {
    throw new Error('AUTH_SECRET must be set in production');
  }
  return 'change-this-development-secret';
}

function loadDb() {
  try {
    const d = JSON.parse(fs.readFileSync(DATA_FILE, 'utf8'));
    return {
      artworks: Array.isArray(d.artworks) ? d.artworks : [...SEED_ARTWORKS],
      contributions: Array.isArray(d.contributions) ? d.contributions : [],
      votes: Array.isArray(d.votes) ? d.votes : [],
      messages: Array.isArray(d.messages) ? d.messages : [],
      users: Array.isArray(d.users) ? d.users : [],
      sessions: Array.isArray(d.sessions) ? d.sessions : [],
      emailCodes: Array.isArray(d.emailCodes) ? d.emailCodes : [],
      walletNonces: Array.isArray(d.walletNonces) ? d.walletNonces : [],
    };
  } catch {
    return {
      artworks: [...SEED_ARTWORKS],
      contributions: [],
      votes: [],
      messages: [],
      users: [],
      sessions: [],
      emailCodes: [],
      walletNonces: [],
    };
  }
}

let db = loadDb();
db.artworks = db.artworks.map((a) => {
  const current = SEED_ARTWORKS.find((s) => s.id === a.id);
  return current ? { ...a, ...current, claims: a.claims || [] } : a;
});

const limits = new Map();
let catalogIndexed = false;

function pruneExpired() {
  const now = Date.now();
  db.sessions = db.sessions.filter((s) => s.expiresAt > now);
  db.emailCodes = db.emailCodes.filter((c) => c.expiresAt > now);
  db.walletNonces = db.walletNonces.filter((n) => n.expiresAt > now);
  for (const [key, entry] of limits.entries()) {
    if (entry.until <= now) limits.delete(key);
  }
}

function saveDb() {
  pruneExpired();
  fs.mkdirSync(path.dirname(DATA_FILE), { recursive: true });
  const tmp = `${DATA_FILE}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(db, null, 2));
  fs.renameSync(tmp, DATA_FILE);
}

function send(res, status, data, type = 'application/json; charset=utf-8') {
  res.writeHead(status, {
    'Content-Type': type,
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
  });
  res.end(type.startsWith('application/json') ? JSON.stringify(data) : data);
}

function readJsonBody(req) {
  return new Promise((resolve, reject) => {
    let raw = '';
    req.on('data', (chunk) => {
      raw += chunk;
      if (raw.length > 8e6) {
        reject(new HttpError(413, 'Request too large'));
        req.destroy();
      }
    });
    req.on('end', () => {
      try {
        resolve(JSON.parse(raw || '{}'));
      } catch {
        reject(new HttpError(400, 'Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function clean(s, max = 500) {
  return typeof s === 'string' ? s.trim().slice(0, max) : '';
}

function isLimited(key, max, windowMs) {
  const now = Date.now();
  const entry = limits.get(key) || { count: 0, until: now + windowMs };
  if (now > entry.until) {
    entry.count = 0;
    entry.until = now + windowMs;
  }
  entry.count += 1;
  limits.set(key, entry);
  return entry.count > max;
}

function sha256(value) {
  return crypto.createHash('sha256').update(value).digest('hex');
}

function cookieToken(req) {
  const raw = req.headers.cookie || '';
  const item = raw
    .split(';')
    .map((x) => x.trim())
    .find((x) => x.startsWith('artknow_session='));
  return item ? decodeURIComponent(item.slice('artknow_session='.length)) : '';
}

function setSession(res, user, needsPassword = false) {
  const token = crypto.randomBytes(32).toString('hex');
  const expiresAt = Date.now() + 7 * 24 * 60 * 60 * 1000;
  db.sessions = db.sessions.filter((s) => s.userId !== user.id);
  db.sessions.push({
    tokenHash: sha256(token),
    userId: user.id,
    expiresAt,
    needsPassword,
  });
  saveDb();
  const secureFlag = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `artknow_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=604800${secureFlag}`
  );
}

function currentSession(req) {
  const token = cookieToken(req);
  if (!token) return null;
  const session = db.sessions.find(
    (x) => x.tokenHash === sha256(token) && x.expiresAt > Date.now()
  );
  if (!session) return null;
  const user = db.users.find((x) => x.id === session.userId);
  return user ? { user, session } : null;
}

function safeUser(user) {
  return {
    id: user.id,
    email: user.email || null,
    wallet: user.wallet || null,
    needsPassword: !user.passwordHash,
  };
}

function publicContributorLabel(user, preferredName) {
  const name = clean(preferredName, 80);
  if (name) return name;
  if (user.wallet) {
    return `${user.wallet.slice(0, 6)}...${user.wallet.slice(-4)}`;
  }
  return `Member #${user.id.slice(0, 6)}`;
}

function authRequired(req, res) {
  const sessionInfo = currentSession(req);
  if (!sessionInfo) {
    send(res, 401, { error: 'Please register or sign in', code: 'AUTH_REQUIRED' });
    return null;
  }
  if (!sessionInfo.user.passwordHash || sessionInfo.session.needsPassword) {
    send(res, 403, {
      error: 'Set a password before contributing or voting',
      code: 'PASSWORD_SETUP_REQUIRED',
    });
    return null;
  }
  return sessionInfo.user;
}

function originAllowed(req) {
  const origin = req.headers.origin;
  if (!origin) return true;
  try {
    return new URL(origin).host === req.headers.host;
  } catch {
    return false;
  }
}

function passwordHash(password) {
  return new Promise((resolve, reject) => {
    const salt = crypto.randomBytes(16).toString('hex');
    crypto.scrypt(
      password,
      salt,
      64,
      { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 },
      (err, key) => (err ? reject(err) : resolve(`${salt}:${key.toString('hex')}`))
    );
  });
}

function passwordMatches(password, stored) {
  return new Promise((resolve, reject) => {
    const [salt, hex] = String(stored || '').split(':');
    if (!salt || !hex) return resolve(false);
    crypto.scrypt(
      password,
      salt,
      64,
      { N: 32768, r: 8, p: 1, maxmem: 64 * 1024 * 1024 },
      (err, key) => {
        if (err) return reject(err);
        const expected = Buffer.from(hex, 'hex');
        resolve(expected.length === key.length && crypto.timingSafeEqual(expected, key));
      }
    );
  });
}

function validPassword(s) {
  return typeof s === 'string' && s.length >= 12 && s.length <= 128;
}

function storeImage(data) {
  if (!data) return '';
  const match = String(data).match(/^data:image\/(png|jpeg|webp);base64,/i);
  if (!match) {
    throw new HttpError(400, 'Artwork image must be PNG, JPEG, or WebP');
  }
  const raw = Buffer.from(String(data).split(',')[1], 'base64');
  if (raw.length > 5e6) {
    throw new HttpError(413, 'Image must be under 5 MB');
  }
  const ext = match[1].toLowerCase().replace('jpeg', 'jpg');
  const name = `${crypto.randomUUID()}.${ext}`;
  fs.mkdirSync(UPLOADS_DIR, { recursive: true });
  fs.writeFileSync(path.join(UPLOADS_DIR, name), raw);
  return `/uploads/${name}`;
}

function visionHeaders() {
  const headers = { 'Content-Type': 'application/json' };
  if (VISION_TOKEN) headers['X-Internal-Token'] = VISION_TOKEN;
  return headers;
}

async function indexCatalogArtworks() {
  if (!VISION_URL) return [];
  const results = await Promise.all(
    db.artworks
      .filter((a) => a.image)
      .map(async (a) => {
        try {
          if (a.image.startsWith('/uploads/')) {
            const filePath = path.join(UPLOADS_DIR, path.basename(a.image));
            if (!fs.existsSync(filePath)) return { artworkId: a.id, indexed: false };
            const ext = path.extname(filePath).slice(1).replace('jpg', 'jpeg');
            const imageData = `data:image/${ext};base64,${fs.readFileSync(filePath).toString('base64')}`;
            const r = await fetch(`${VISION_URL}/index`, {
              method: 'POST',
              headers: visionHeaders(),
              body: JSON.stringify({
                artworkId: a.id,
                imageId: a.image,
                imageData,
                title: a.title,
                artist: a.artist,
                source: a.source,
              }),
            });
            return { artworkId: a.id, indexed: r.ok };
          }
          const r = await fetch(`${VISION_URL}/index-url`, {
            method: 'POST',
            headers: visionHeaders(),
            body: JSON.stringify({
              artworkId: a.id,
              imageId: a.image,
              imageUrl: a.image,
              title: a.title,
              artist: a.artist,
              source: a.source,
            }),
          });
          return { artworkId: a.id, indexed: r.ok };
        } catch {
          return { artworkId: a.id, indexed: false };
        }
      })
  );
  if (results.some((x) => x.indexed)) {
    catalogIndexed = true;
  }
  return results;
}

function voteCountsFor(contributionId) {
  const counts = { support: 0, oppose: 0, insufficient_evidence: 0 };
  for (const v of db.votes) {
    if (v.contributionId === contributionId && counts[v.choice] !== undefined) {
      counts[v.choice] += 1;
    }
  }
  return counts;
}

function evaluateContributionStatus(counts) {
  const total = counts.support + counts.oppose + counts.insufficient_evidence;
  if (total < 3) return 'UNDER_REVIEW';
  if (counts.support >= 3 && counts.support > counts.oppose * 2) {
    return 'COMMUNITY_SUPPORTED';
  }
  if (counts.oppose >= 3 && counts.oppose >= counts.support) {
    return 'DISPUTED';
  }
  return 'UNDER_REVIEW';
}

function publicContribution(c) {
  return {
    id: c.id,
    artworkId: c.artworkId,
    field: c.field,
    value: c.value,
    source: c.source,
    contributor: c.contributor,
    image: c.image || '',
    imageName: c.imageName || '',
    status: c.status,
    createdAt: c.createdAt,
    voteCounts: voteCountsFor(c.id),
  };
}

function publicArtwork(a) {
  return {
    id: a.id,
    title: a.title,
    artist: a.artist,
    year: a.year,
    type: a.type,
    movement: a.movement,
    medium: a.medium,
    materials: a.materials,
    dimensions: a.dimensions,
    region: a.region,
    image: a.image,
    imageSource: a.imageSource,
    source: a.source,
    status: a.status || (a.id.startsWith('AK-00000') && Number(a.id.slice(3)) <= 3 ? 'SOURCE_VERIFIED' : 'UNVERIFIED'),
    submittedBy: a.submittedBy || '',
    createdAt: a.createdAt || '',
    claims: a.claims || [],
    contributions: db.contributions
      .filter((c) => c.artworkId === a.id)
      .map(publicContribution),
  };
}

const server = http.createServer(async (req, res) => {
  if (req.method === 'OPTIONS') {
    send(res, 204, '');
    return;
  }

  const url = new URL(req.url, 'http://localhost');

  try {
    if (req.method !== 'GET' && !originAllowed(req)) {
      return send(res, 403, { error: 'Request origin is not allowed' });
    }

    if (req.method === 'GET' && url.pathname === '/api/auth/me') {
      const s = currentSession(req);
      return send(res, 200, { user: s ? safeUser(s.user) : null });
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/email/code') {
      const b = await readJsonBody(req);
      const email = clean(b.email, 254).toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return send(res, 400, { error: 'Enter a valid email address' });
      }
      if (db.users.some((u) => u.email === email)) {
        return send(res, 409, { error: 'An account already uses this email. Sign in instead.' });
      }
      const ip = req.socket.remoteAddress || 'unknown';
      if (isLimited(`email-ip:${ip}`, 5, 10 * 60 * 1000) || isLimited(`email:${email}`, 3, 10 * 60 * 1000)) {
        return send(res, 429, { error: 'Too many verification requests. Try again later.' });
      }
      if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS) {
        return send(res, 503, {
          error: 'Email verification is not configured. Set SMTP_HOST, SMTP_USER, SMTP_PASS, and SMTP_FROM.',
        });
      }
      const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
      const secret = getAuthSecret();
      const nodemailer = require('nodemailer');
      const transport = nodemailer.createTransport({
        host: process.env.SMTP_HOST,
        port: Number(process.env.SMTP_PORT || 587),
        secure: process.env.SMTP_SECURE === 'true',
        auth: { user: process.env.SMTP_USER, pass: process.env.SMTP_PASS },
      });
      await transport.sendMail({
        from: process.env.SMTP_FROM || process.env.SMTP_USER,
        to: email,
        subject: 'Your ArtKnow verification code',
        text: `Your ArtKnow registration code is ${code}. It expires in 10 minutes. If you did not request it, ignore this email.`,
      });
      db.emailCodes = db.emailCodes.filter((x) => x.email !== email);
      db.emailCodes.push({
        email,
        codeHash: sha256(secret + email + code),
        expiresAt: Date.now() + 10 * 60 * 1000,
        attempts: 0,
      });
      saveDb();
      return send(res, 200, {
        sent: true,
        message: 'If the address can register, a verification code has been sent.',
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/email/register') {
      const b = await readJsonBody(req);
      const email = clean(b.email, 254).toLowerCase();
      const code = clean(b.code, 6);
      const password = b.password;
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^[0-9]{6}$/.test(code) || !validPassword(password)) {
        return send(res, 400, {
          error: 'Enter a valid email, 6-digit code, and password of at least 12 characters',
        });
      }
      if (db.users.some((u) => u.email === email)) {
        return send(res, 409, { error: 'An account already uses this email' });
      }
      const entry = db.emailCodes.find((x) => x.email === email);
      if (!entry || entry.expiresAt < Date.now() || entry.attempts >= 5) {
        return send(res, 400, { error: 'The verification code is invalid or expired' });
      }
      entry.attempts += 1;
      const expected = sha256(getAuthSecret() + email + code);
      if (entry.codeHash !== expected) {
        saveDb();
        return send(res, 400, { error: 'The verification code is invalid or expired' });
      }
      db.emailCodes = db.emailCodes.filter((x) => x.email !== email);
      const user = {
        id: crypto.randomUUID(),
        email,
        emailVerified: true,
        wallet: null,
        passwordHash: await passwordHash(password),
        createdAt: new Date().toISOString(),
      };
      db.users.push(user);
      setSession(res, user);
      return send(res, 201, { user: safeUser(user) });
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/login') {
      const b = await readJsonBody(req);
      const identity = clean(b.identity, 254);
      const password = b.password;
      if (!identity || typeof password !== 'string') {
        return send(res, 400, { error: 'Enter your email or wallet address and password' });
      }
      const ip = req.socket.remoteAddress || 'unknown';
      if (isLimited(`login:${ip}`, 12, 10 * 60 * 1000)) {
        return send(res, 429, { error: 'Too many sign-in attempts. Try again later.' });
      }
      const user = identity.includes('@')
        ? db.users.find((u) => u.email === identity.toLowerCase())
        : db.users.find((u) => u.wallet && u.wallet.toLowerCase() === identity.toLowerCase());
      if (!user || !(await passwordMatches(password, user.passwordHash))) {
        return send(res, 401, { error: 'Email/wallet or password is incorrect' });
      }
      setSession(res, user);
      return send(res, 200, { user: safeUser(user) });
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/password/set') {
      const s = currentSession(req);
      if (!s) return send(res, 401, { error: 'Register or sign in first' });
      const b = await readJsonBody(req);
      if (!validPassword(b.password)) {
        return send(res, 400, { error: 'Password must contain 12 to 128 characters' });
      }
      s.user.passwordHash = await passwordHash(b.password);
      s.session.needsPassword = false;
      saveDb();
      return send(res, 200, { user: safeUser(s.user) });
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/wallet/challenge') {
      const b = await readJsonBody(req);
      const address = clean(b.address, 64);
      if (!/^0x[a-fA-F0-9]{40}$/.test(address)) {
        return send(res, 400, { error: 'Connect a valid Ethereum wallet' });
      }
      if (isLimited(`wallet:${req.socket.remoteAddress}`, 10, 10 * 60 * 1000)) {
        return send(res, 429, { error: 'Too many wallet verification attempts' });
      }
      const existing = db.users.find((u) => u.wallet && u.wallet.toLowerCase() === address.toLowerCase());
      const domain = clean(process.env.ARTKNOW_DOMAIN || req.headers.host, 255);
      const scheme = process.env.NODE_ENV === 'production' ? 'https' : 'http';
      const nonce = crypto.randomBytes(16).toString('hex').slice(0, 24);
      const issued = new Date();
      const expires = new Date(Date.now() + 5 * 60 * 1000);
      const statement = existing ? 'Sign in to ArtKnow.' : 'Register for ArtKnow.';
      const message = `${domain} wants you to sign in with your Ethereum account:\n${address}\n\n${statement}\n\nURI: ${scheme}://${domain}\nVersion: 1\nChain ID: 1\nNonce: ${nonce}\nIssued At: ${issued.toISOString()}\nExpiration Time: ${expires.toISOString()}`;
      db.walletNonces = db.walletNonces.filter((x) => x.address !== address.toLowerCase());
      db.walletNonces.push({
        address: address.toLowerCase(),
        nonce,
        message,
        expiresAt: expires.getTime(),
      });
      saveDb();
      return send(res, 200, { message, nonce, existing: Boolean(existing) });
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/wallet/verify') {
      const b = await readJsonBody(req);
      const message = clean(b.message, 3000);
      const nonce = clean(b.nonce, 32);
      const signature = clean(b.signature, 2000);
      const challenge = db.walletNonces.find((x) => x.nonce === nonce);
      if (!challenge || challenge.expiresAt < Date.now() || challenge.message !== message) {
        return send(res, 400, { error: 'Wallet challenge is invalid or expired' });
      }
      db.walletNonces = db.walletNonces.filter((x) => x.nonce !== nonce);
      saveDb();

      try {
        const { SiweMessage } = await import('siwe');
        const parsed = new SiweMessage(message);
        const domain = clean(process.env.ARTKNOW_DOMAIN || req.headers.host, 255);
        const scheme = process.env.NODE_ENV === 'production' ? 'https' : 'http';
        const verified = await parsed.verify({ signature, nonce, domain, scheme });
        if (!verified.success || parsed.address.toLowerCase() !== challenge.address) {
          return send(res, 401, { error: 'Wallet signature could not be verified' });
        }
      } catch {
        return send(res, 401, { error: 'Wallet signature could not be verified' });
      }

      const existing = db.users.find((u) => u.wallet && u.wallet.toLowerCase() === challenge.address);
      if (existing) {
        const needsPassword = !existing.passwordHash;
        setSession(res, existing, needsPassword);
        return send(res, 200, { user: safeUser(existing), needsPassword });
      }

      const user = {
        id: crypto.randomUUID(),
        wallet: challenge.address,
        email: null,
        emailVerified: false,
        passwordHash: null,
        createdAt: new Date().toISOString(),
      };
      db.users.push(user);
      setSession(res, user, true);
      return send(res, 201, { user: safeUser(user), needsPassword: true });
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/logout') {
      const s = currentSession(req);
      if (s) {
        db.sessions = db.sessions.filter((x) => x.userId !== s.user.id);
        saveDb();
      }
      const secureFlag = process.env.NODE_ENV === 'production' ? '; Secure' : '';
      res.setHeader('Set-Cookie', `artknow_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secureFlag}`);
      return send(res, 200, { ok: true });
    }

    if (req.method === 'GET' && url.pathname === '/api/health') {
      return send(res, 200, { status: 'ok', service: 'ArtKnow API' });
    }

    if (req.method === 'GET' && url.pathname === '/api/docs') {
      return send(res, 200, {
        title: 'ArtKnow Public API',
        version: '1.0.0',
        baseUrl: 'Same origin as the ArtKnow web app',
        authentication: 'No API key required for current public read endpoints or image search',
        endpoints: [
          { method: 'GET', path: '/api/auth/me', description: 'Current signed-in account' },
          { method: 'POST', path: '/api/auth/email/code', description: 'Send a registration code using configured SMTP' },
          { method: 'POST', path: '/api/auth/email/register', description: 'Verify email code and create password account' },
          { method: 'POST', path: '/api/auth/wallet/challenge', description: 'Create a one-time SIWE wallet challenge for registration or sign-in' },
          { method: 'POST', path: '/api/auth/wallet/verify', description: 'Verify SIWE signature and sign in or create wallet account' },
          { method: 'POST', path: '/api/auth/login', description: 'Sign in with email or wallet and password' },
          { method: 'POST', path: '/api/auth/password/set', description: 'Set the required password after wallet registration' },
          { method: 'POST', path: '/api/auth/logout', description: 'End the current session' },
          { method: 'GET', path: '/api/health', description: 'Service status' },
          { method: 'POST', path: '/api/artworks', description: 'Propose an artwork record with an optional image and source' },
          { method: 'GET', path: '/api/artworks', query: { q: 'Search title, artist, or movement', type: 'Optional artwork category' }, response: { items: 'Artwork[]', total: 'number' } },
          { method: 'GET', path: '/api/artworks/{id}', description: 'Artwork details and related contributions' },
          { method: 'GET', path: '/api/contributions?status=UNDER_REVIEW', description: 'Review queue' },
          { method: 'POST', path: '/api/contributions', body: { artworkId: 'AK-000001', field: 'Creation date', value: '1889', source: 'https://museum.example/object/1', contributor: 'Your display name' }, response: '201 { item: Contribution }' },
          { method: 'POST', path: '/api/contributions/{id}/votes', body: { choice: 'support | oppose | insufficient_evidence' } },
          { method: 'POST', path: '/api/recognition/index-catalog', description: 'Index artwork source images with OpenCLIP' },
          { method: 'POST', path: '/api/recognize', description: 'Find up to five image-similarity candidates (public)' },
          { method: 'GET', path: '/api/forum' },
          { method: 'POST', path: '/api/forum', body: { message: 'Hello ArtKnow' } },
        ],
        notes: [
          'Community votes do not certify facts.',
          'Use JSON request bodies for POST endpoints.',
          'Production deployments should enable authentication, abuse controls, and durable database storage.',
        ],
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/forum') {
      return send(res, 200, { items: db.messages });
    }

    if (req.method === 'POST' && url.pathname === '/api/forum') {
      const user = authRequired(req, res);
      if (!user) return;
      const b = await readJsonBody(req);
      const message = clean(b.message, 2000);
      if (!message) return send(res, 400, { error: 'Message is required' });
      const item = { id: crypto.randomUUID(), message, createdAt: new Date().toISOString() };
      db.messages.unshift(item);
      saveDb();
      return send(res, 201, { item });
    }

    if (req.method === 'GET' && url.pathname === '/api/artworks') {
      const q = clean(url.searchParams.get('q'), 100).toLowerCase();
      const type = clean(url.searchParams.get('type'), 40);
      const list = db.artworks.filter(
        (a) =>
          (!type || a.type === type) &&
          (!q || [a.title, a.artist, a.movement].join(' ').toLowerCase().includes(q))
      );
      return send(res, 200, { items: list.map(publicArtwork), total: list.length });
    }

    if (req.method === 'POST' && url.pathname === '/api/artworks') {
      const user = authRequired(req, res);
      if (!user) return;
      const b = await readJsonBody(req);
      const title = clean(b.title, 200);
      const artist = clean(b.artist, 200);
      const year = clean(b.year, 100);
      const type = clean(b.type, 60);
      const source = clean(b.source, 1000);
      const submittedBy = publicContributorLabel(user, b.submittedBy);

      if (!title || !artist || !source) {
        return send(res, 400, { error: 'title, artist, and a traceable source are required' });
      }
      const duplicate = db.artworks.find(
        (a) =>
          a.title.toLocaleLowerCase() === title.toLocaleLowerCase() &&
          a.artist.toLocaleLowerCase() === artist.toLocaleLowerCase()
      );
      if (duplicate) {
        return send(res, 409, {
          error: 'A likely matching artwork already exists',
          artworkId: duplicate.id,
        });
      }
      if (!/^https?:\/\//i.test(source) && source.length < 12) {
        return send(res, 400, {
          error: 'Provide a source URL or meaningful bibliographic reference',
        });
      }

      const number = Math.max(0, ...db.artworks.map((a) => Number(String(a.id).replace('AK-', '')) || 0)) + 1;
      const image = storeImage(b.imageData);
      const artwork = {
        id: `AK-${String(number).padStart(6, '0')}`,
        title,
        artist,
        year,
        type: type || '其他',
        movement: clean(b.movement, 120),
        medium: clean(b.medium, 120),
        materials: clean(b.materials, 240),
        dimensions: clean(b.dimensions, 120),
        region: clean(b.region, 120),
        image,
        imageName: clean(b.imageName, 200),
        imageSource: source,
        source,
        status: 'UNVERIFIED',
        createdAt: new Date().toISOString(),
        submittedBy,
        submittedById: user.id,
        claims: [],
        history: [{ event: 'artwork_created', at: new Date().toISOString(), by: submittedBy }],
      };
      db.artworks.unshift(artwork);
      saveDb();

      if (artwork.image && VISION_URL) {
        try {
          await fetch(`${VISION_URL}/index`, {
            method: 'POST',
            headers: visionHeaders(),
            body: JSON.stringify({
              artworkId: artwork.id,
              imageId: artwork.image,
              imageData: b.imageData,
              title: artwork.title,
              artist: artwork.artist,
              source,
            }),
          });
        } catch {
          // Vision indexing is best-effort
        }
      }
      return send(res, 201, { item: publicArtwork(artwork) });
    }

    const artworkMatch = url.pathname.match(/^\/api\/artworks\/([^/]+)$/);
    if (req.method === 'GET' && artworkMatch) {
      const a = db.artworks.find((x) => x.id === decodeURIComponent(artworkMatch[1]));
      return a ? send(res, 200, publicArtwork(a)) : send(res, 404, { error: 'Artwork not found' });
    }

    if (req.method === 'GET' && url.pathname === '/api/contributions') {
      const status = clean(url.searchParams.get('status'), 30);
      if (status && !STATUSES.has(status)) {
        return send(res, 400, { error: 'Invalid status filter' });
      }
      const items = db.contributions
        .filter((c) => !status || c.status === status)
        .map(publicContribution);
      return send(res, 200, { items });
    }

    if (req.method === 'POST' && url.pathname === '/api/contributions') {
      const user = authRequired(req, res);
      if (!user) return;
      const b = await readJsonBody(req);
      const art = db.artworks.find((x) => x.id === clean(b.artworkId, 40));
      const field = clean(b.field, 80);
      const value = clean(b.value, 500);
      const source = clean(b.source, 1000);
      const contributor = publicContributorLabel(user, b.contributor);

      if (!art || !field || !value || !source) {
        return send(res, 400, { error: 'artworkId, field, value, and source are required' });
      }
      if (!/^https?:\/\//i.test(source) && source.length < 12) {
        return send(res, 400, { error: 'Provide a source URL or a meaningful bibliographic reference' });
      }

      const image = storeImage(b.imageData);
      let imageIndexed = false;
      if (image && VISION_URL) {
        try {
          const r = await fetch(`${VISION_URL}/index`, {
            method: 'POST',
            headers: visionHeaders(),
            body: JSON.stringify({
              artworkId: art.id,
              imageId: image,
              imageData: b.imageData,
              title: art.title,
              artist: art.artist,
              source,
            }),
          });
          imageIndexed = r.ok;
        } catch {
          imageIndexed = false;
        }
      }

      const contribution = {
        id: crypto.randomUUID(),
        artworkId: art.id,
        field,
        value,
        source,
        contributor,
        contributorId: user.id,
        image,
        imageName: clean(b.imageName, 200),
        status: 'UNDER_REVIEW',
        createdAt: new Date().toISOString(),
        history: [{ status: 'UNDER_REVIEW', at: new Date().toISOString(), by: contributor }],
      };
      db.contributions.unshift(contribution);
      saveDb();
      return send(res, 201, { item: publicContribution(contribution), imageIndexed });
    }

    const voteMatch = url.pathname.match(/^\/api\/contributions\/([^/]+)\/votes$/);
    if (req.method === 'POST' && voteMatch) {
      const user = authRequired(req, res);
      if (!user) return;
      const c = db.contributions.find((x) => x.id === decodeURIComponent(voteMatch[1]));
      if (!c) return send(res, 404, { error: 'Contribution not found' });

      const b = await readJsonBody(req);
      const choice = clean(b.choice, 30);
      if (!['support', 'oppose', 'insufficient_evidence'].includes(choice)) {
        return send(res, 400, { error: 'Invalid vote' });
      }
      if (db.votes.some((v) => v.contributionId === c.id && v.userId === user.id)) {
        return send(res, 409, { error: 'You have already voted on this contribution' });
      }

      const voterLabel = publicContributorLabel(user);
      db.votes.push({
        id: crypto.randomUUID(),
        contributionId: c.id,
        userId: user.id,
        choice,
        voter: voterLabel,
        createdAt: new Date().toISOString(),
      });
      c.history.push({
        event: 'vote',
        choice,
        at: new Date().toISOString(),
        by: voterLabel,
      });

      const voteCounts = voteCountsFor(c.id);
      const nextStatus = evaluateContributionStatus(voteCounts);
      if (nextStatus !== c.status) {
        c.status = nextStatus;
        c.history.push({
          event: 'status_changed',
          status: nextStatus,
          at: new Date().toISOString(),
        });
      }
      saveDb();
      return send(res, 201, {
        contributionId: c.id,
        status: c.status,
        voteCounts,
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/recognize') {
      const b = await readJsonBody(req);
      if (!b.imageData || !/^data:image\/(png|jpeg|webp);base64,/i.test(b.imageData)) {
        return send(res, 400, { error: 'Upload a PNG, JPEG, or WebP image' });
      }
      if (b.imageData.length > 7e6) {
        return send(res, 413, { error: 'Image must be under 5 MB' });
      }
      if (!VISION_URL) {
        return send(res, 503, {
          error: 'OpenCLIP service is not configured. Start the AI service and set ARTKNOW_VISION_URL.',
          code: 'RECOGNITION_NOT_CONFIGURED',
        });
      }

      if (!catalogIndexed) {
        await indexCatalogArtworks();
      }

      const query = clean(b.query, 200);
      const vr = await fetch(`${VISION_URL}/search`, {
        method: 'POST',
        headers: visionHeaders(),
        body: JSON.stringify({ imageData: b.imageData, query }),
      });
      const result = await vr.json();
      if (!vr.ok) return send(res, vr.status, result);
      return send(res, 200, {
        ...result,
        disclaimer: 'Similarity candidates are for discovery only and do not authenticate artworks.',
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/recognition/index-catalog') {
      const user = authRequired(req, res);
      if (!user) return;
      if (isLimited(`catalog-index:${req.socket.remoteAddress}`, 2, 60 * 60 * 1000)) {
        return send(res, 429, { error: 'Catalog indexing is rate limited' });
      }
      if (!VISION_URL) {
        return send(res, 503, {
          error: 'OpenCLIP service is not configured',
          code: 'RECOGNITION_NOT_CONFIGURED',
        });
      }
      const results = await indexCatalogArtworks();
      return send(res, 200, {
        indexed: results.filter((x) => x.indexed).length,
        total: results.length,
        items: results,
      });
    }

    const uploadMatch = url.pathname.match(/^\/uploads\/([a-f0-9-]+\.(?:png|jpg|webp))$/);
    if (req.method === 'GET' && uploadMatch) {
      const file = path.join(UPLOADS_DIR, uploadMatch[1]);
      if (!fs.existsSync(file)) return send(res, 404, { error: 'Image not found' });
      const mime = file.endsWith('.jpg') ? 'image/jpeg' : file.endsWith('.png') ? 'image/png' : 'image/webp';
      return send(res, 200, fs.readFileSync(file), mime);
    }

    if (req.method === 'GET' && (url.pathname === '/' || url.pathname === '/index.html')) {
      const html = fs.readFileSync(path.join(__dirname, 'index.html'));
      return send(res, 200, html.toString(), 'text/html; charset=utf-8');
    }

    if (req.method === 'GET' && url.pathname === '/favicon.ico') {
      return send(res, 204, '', 'text/plain');
    }

    send(res, 404, { error: 'Not found' });
  } catch (err) {
    if (err instanceof HttpError) {
      return send(res, err.status, { error: err.message, ...(err.code ? { code: err.code } : {}) });
    }
    send(res, 500, { error: err.message || 'Internal server error' });
  }
});

if (require.main === module) {
  server.listen(PORT, () => {
    console.log(`ArtKnow running at http://localhost:${PORT}`);
    if (VISION_URL) {
      indexCatalogArtworks().catch(() => {});
    }
  });
}

module.exports = { server, db, saveDb, loadDb };
