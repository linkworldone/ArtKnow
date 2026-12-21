const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { createStore } = require('./db');

const PORT = Number(process.env.PORT || 3000);
const LEGACY_DATA_FILE = process.env.ARTKNOW_DATA_FILE || path.join(__dirname, 'data', 'store.json');
const DB_FILE =
  process.env.ARTKNOW_DB_FILE ||
  (process.env.ARTKNOW_DATA_FILE
    ? path.join(path.dirname(process.env.ARTKNOW_DATA_FILE), 'artknow.db')
    : path.join(__dirname, 'data', 'artknow.db'));
const UPLOADS_DIR = path.join(path.dirname(DB_FILE), 'uploads');
const VISION_URL = (process.env.ARTKNOW_VISION_URL || '').replace(/\/$/, '');
const VISION_TOKEN = process.env.ARTKNOW_VISION_TOKEN || '';
const TRUST_PROXY = process.env.TRUST_PROXY === 'true';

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

if (process.env.NODE_ENV === 'production' && !process.env.AUTH_SECRET) {
  throw new Error('AUTH_SECRET must be set when NODE_ENV=production');
}

const store = createStore(DB_FILE, LEGACY_DATA_FILE);
const limits = new Map();
let catalogIndexed = false;

function pruneLimits() {
  const now = Date.now();
  for (const [key, entry] of limits.entries()) {
    if (entry.until <= now) limits.delete(key);
  }
  store.pruneExpired();
}

const cleanupTimer = setInterval(pruneLimits, 10 * 60 * 1000);
cleanupTimer.unref();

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

function parsePagination(url, defaultLimit = 50, maxLimit = 100) {
  const page = Math.max(1, Number.parseInt(url.searchParams.get('page') || '1', 10) || 1);
  const rawLimit = Number.parseInt(url.searchParams.get('limit') || String(defaultLimit), 10) || defaultLimit;
  const limit = Math.min(maxLimit, Math.max(1, rawLimit));
  return { page, limit };
}

function clientIp(req) {
  if (TRUST_PROXY) {
    const xff = req.headers['x-forwarded-for'];
    if (typeof xff === 'string' && xff.trim()) {
      const parts = xff.split(',').map((s) => s.trim()).filter(Boolean);
      if (parts.length) return parts[0];
    }
    const realIp = req.headers['x-real-ip'];
    if (typeof realIp === 'string' && realIp.trim()) return realIp.trim();
  }
  return req.socket.remoteAddress || 'unknown';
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
  store.setSession({
    tokenHash: sha256(token),
    userId: user.id,
    expiresAt,
    needsPassword,
  });
  const secureFlag = process.env.NODE_ENV === 'production' ? '; Secure' : '';
  res.setHeader(
    'Set-Cookie',
    `artknow_session=${token}; Path=/; HttpOnly; SameSite=Strict; Max-Age=604800${secureFlag}`
  );
}

function currentSession(req) {
  const token = cookieToken(req);
  if (!token) return null;
  const session = store.getSession(sha256(token));
  if (!session) return null;
  const user = store.getUserById(session.userId);
  return user ? { user, session } : null;
}

function isAdminUser(user) {
  if (!user) return false;
  const adminEmails = (process.env.ADMIN_EMAILS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  const adminWallets = (process.env.ADMIN_WALLETS || '')
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (user.email && adminEmails.includes(user.email.toLowerCase())) return true;
  if (user.wallet && adminWallets.includes(user.wallet.toLowerCase())) return true;
  return false;
}

function safeUser(user) {
  return {
    id: user.id,
    email: user.email || null,
    wallet: user.wallet || null,
    needsPassword: !user.passwordHash,
    isAdmin: isAdminUser(user),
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

function adminRequired(req, res) {
  const token = req.headers['x-admin-token'];
  if (process.env.ADMIN_TOKEN && token && token === process.env.ADMIN_TOKEN) {
    return { id: 'admin-token', label: 'Admin' };
  }
  const user = authRequired(req, res);
  if (!user) return null;
  if (!isAdminUser(user)) {
    send(res, 403, { error: 'Admin access required', code: 'ADMIN_REQUIRED' });
    return null;
  }
  return { id: user.id, label: publicContributorLabel(user) };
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

async function sendVerificationEmail(email, subject, text) {
  if (!process.env.SMTP_HOST || !process.env.SMTP_USER || !process.env.SMTP_PASS) {
    throw new HttpError(
      503,
      'Email verification is not configured. Set SMTP_HOST, SMTP_USER, SMTP_PASS, and SMTP_FROM.'
    );
  }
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
    subject,
    text,
  });
}

function visionHeaders() {
  const headers = { 'Content-Type': 'application/json' };
  if (VISION_TOKEN) headers['X-Internal-Token'] = VISION_TOKEN;
  return headers;
}

async function indexCatalogArtworks() {
  if (!VISION_URL) return [];
  const artworks = store.getAllArtworksForIndexing();
  const results = await Promise.all(
    artworks.map(async (a) => {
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
    voteCounts: store.getVoteCounts(c.id),
  };
}

function removeUploadedFiles(paths) {
  for (const p of paths || []) {
    if (typeof p === 'string' && p.startsWith('/uploads/')) {
      const file = path.join(UPLOADS_DIR, path.basename(p));
      try {
        if (fs.existsSync(file)) fs.unlinkSync(file);
      } catch {
        // Ignore cleanup failure
      }
    }
  }
}

const CLAIM_FIELD_MAP = {
  title: 'title',
  '作品名称': 'title',
  artist: 'artist',
  '艺术家': 'artist',
  year: 'year',
  'creation date': 'year',
  'date': 'year',
  '创作年份': 'year',
  '创作年代': 'year',
  type: 'type',
  category: 'type',
  '类型': 'type',
  movement: 'movement',
  'art movement': 'movement',
  '艺术流派': 'movement',
  medium: 'medium',
  '媒介': 'medium',
  '媒介与材料': 'medium',
  materials: 'materials',
  '材料': 'materials',
  dimensions: 'dimensions',
  '尺寸': 'dimensions',
  region: 'region',
  '国家或地区': 'region',
  source: 'source',
  '参考来源': 'source',
};

function applyContributionToArtwork(c, actorLabel) {
  const artwork = store.getArtworkById(c.artworkId);
  if (!artwork) throw new HttpError(404, 'Artwork not found');
  const mappedField = CLAIM_FIELD_MAP[String(c.field || '').trim().toLowerCase()];
  const claims = [
    ...(artwork.claims || []),
    {
      contributionId: c.id,
      field: c.field,
      value: c.value,
      source: c.source,
      appliedAt: new Date().toISOString(),
      appliedBy: actorLabel,
    },
  ];
  const updates = {};
  if (mappedField) {
    updates[mappedField] = c.value;
  }
  const history = [
    ...(artwork.history || []),
    {
      event: 'claim_applied',
      contributionId: c.id,
      field: mappedField || c.field,
      previousValue: mappedField ? artwork[mappedField] || '' : '',
      newValue: c.value,
      source: c.source,
      at: new Date().toISOString(),
      by: actorLabel,
    },
  ];
  store.updateArtworkFields(artwork.id, updates, claims, history);
  return store.getArtworkById(artwork.id);
}

function publicArtwork(a) {
  const { items: contributions } = store.listContributions({ artworkId: a.id, page: 1, limit: 100 });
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
    status: a.status || 'UNVERIFIED',
    submittedBy: a.submittedBy || '',
    createdAt: a.createdAt || '',
    claims: a.claims || [],
    history: a.history || [],
    contributions: contributions.map(publicContribution),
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
      if (store.getUserByEmail(email)) {
        return send(res, 409, { error: 'An account already uses this email. Sign in instead.' });
      }
      const ip = clientIp(req);
      if (isLimited(`email-ip:${ip}`, 5, 10 * 60 * 1000) || isLimited(`email:${email}`, 3, 10 * 60 * 1000)) {
        return send(res, 429, { error: 'Too many verification requests. Try again later.' });
      }
      const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
      const secret = getAuthSecret();
      await sendVerificationEmail(
        email,
        'Your ArtKnow verification code',
        `Your ArtKnow registration code is ${code}. It expires in 10 minutes. If you did not request it, ignore this email.`
      );
      store.upsertEmailCode({
        email,
        purpose: 'register',
        codeHash: sha256(`${secret}:register:${email}:${code}`),
        expiresAt: Date.now() + 10 * 60 * 1000,
      });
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
      if (store.getUserByEmail(email)) {
        return send(res, 409, { error: 'An account already uses this email' });
      }
      const entry = store.getEmailCode(email, 'register');
      if (!entry || entry.expiresAt < Date.now() || entry.attempts >= 5) {
        return send(res, 400, { error: 'The verification code is invalid or expired' });
      }
      store.incrementEmailCodeAttempts(email, 'register');
      const expected = sha256(`${getAuthSecret()}:register:${email}:${code}`);
      if (entry.codeHash !== expected) {
        return send(res, 400, { error: 'The verification code is invalid or expired' });
      }
      store.deleteEmailCode(email, 'register');
      const user = {
        id: crypto.randomUUID(),
        email,
        emailVerified: true,
        wallet: null,
        passwordHash: await passwordHash(password),
        createdAt: new Date().toISOString(),
      };
      store.insertUser(user);
      setSession(res, user);
      return send(res, 201, { user: safeUser(user) });
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/password/reset/code') {
      const b = await readJsonBody(req);
      const email = clean(b.email, 254).toLowerCase();
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
        return send(res, 400, { error: 'Enter a valid email address' });
      }
      const ip = clientIp(req);
      if (isLimited(`reset-ip:${ip}`, 5, 10 * 60 * 1000) || isLimited(`reset:${email}`, 3, 10 * 60 * 1000)) {
        return send(res, 429, { error: 'Too many reset requests. Try again later.' });
      }
      const existingUser = store.getUserByEmail(email);
      if (existingUser) {
        const code = String(crypto.randomInt(0, 1000000)).padStart(6, '0');
        const secret = getAuthSecret();
        await sendVerificationEmail(
          email,
          'ArtKnow password reset code',
          `Your ArtKnow password reset code is ${code}. It expires in 10 minutes. If you did not request it, ignore this email.`
        );
        store.upsertEmailCode({
          email,
          purpose: 'reset',
          codeHash: sha256(`${secret}:reset:${email}:${code}`),
          expiresAt: Date.now() + 10 * 60 * 1000,
        });
      }
      return send(res, 200, {
        sent: true,
        message: 'If an account exists for that email, a reset code has been sent.',
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/password/reset') {
      const b = await readJsonBody(req);
      const email = clean(b.email, 254).toLowerCase();
      const code = clean(b.code, 6);
      const password = b.password;
      if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email) || !/^[0-9]{6}$/.test(code) || !validPassword(password)) {
        return send(res, 400, {
          error: 'Enter a valid email, 6-digit code, and password of at least 12 characters',
        });
      }
      const entry = store.getEmailCode(email, 'reset');
      if (!entry || entry.expiresAt < Date.now() || entry.attempts >= 5) {
        return send(res, 400, { error: 'The reset code is invalid or expired' });
      }
      store.incrementEmailCodeAttempts(email, 'reset');
      const expected = sha256(`${getAuthSecret()}:reset:${email}:${code}`);
      if (entry.codeHash !== expected) {
        return send(res, 400, { error: 'The reset code is invalid or expired' });
      }
      const user = store.getUserByEmail(email);
      if (!user) {
        return send(res, 400, { error: 'The reset code is invalid or expired' });
      }
      store.deleteEmailCode(email, 'reset');
      store.updateUserPassword(user.id, await passwordHash(password));
      store.deleteUserSessions(user.id);
      setSession(res, store.getUserById(user.id));
      return send(res, 200, { user: safeUser(store.getUserById(user.id)) });
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/login') {
      const b = await readJsonBody(req);
      const identity = clean(b.identity, 254);
      const password = b.password;
      if (!identity || typeof password !== 'string') {
        return send(res, 400, { error: 'Enter your email or wallet address and password' });
      }
      const ip = clientIp(req);
      if (isLimited(`login:${ip}`, 12, 10 * 60 * 1000)) {
        return send(res, 429, { error: 'Too many sign-in attempts. Try again later.' });
      }
      const user = identity.includes('@')
        ? store.getUserByEmail(identity.toLowerCase())
        : store.getUserByWallet(identity);
      if (!user || !(await passwordMatches(password, user.passwordHash))) {
        return send(res, 401, { error: 'Email/wallet or password is incorrect' });
      }
      setSession(res, user);
      return send(res, 200, { user: safeUser(user) });
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/password/set') {
      const s = currentSession(req);
      if (!s) return send(res, 401, { error: 'Register or sign in first' });
      if (s.user.passwordHash && !s.session.needsPassword) {
        return send(res, 400, { error: 'Password is already set. Use /api/auth/password/change instead.' });
      }
      const b = await readJsonBody(req);
      if (!validPassword(b.password)) {
        return send(res, 400, { error: 'Password must contain 12 to 128 characters' });
      }
      store.updateUserPassword(s.user.id, await passwordHash(b.password));
      store.clearSessionNeedsPassword(s.session.tokenHash);
      return send(res, 200, { user: safeUser(store.getUserById(s.user.id)) });
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/password/change') {
      const user = authRequired(req, res);
      if (!user) return;
      const b = await readJsonBody(req);
      if (typeof b.currentPassword !== 'string' || !(await passwordMatches(b.currentPassword, user.passwordHash))) {
        return send(res, 401, { error: 'Current password is incorrect' });
      }
      if (!validPassword(b.newPassword)) {
        return send(res, 400, { error: 'New password must contain 12 to 128 characters' });
      }
      store.updateUserPassword(user.id, await passwordHash(b.newPassword));
      const updatedUser = store.getUserById(user.id);
      setSession(res, updatedUser);
      return send(res, 200, { user: safeUser(updatedUser) });
    }

    if (req.method === 'GET' && url.pathname === '/api/auth/me/activity') {
      const user = authRequired(req, res);
      if (!user) return;
      const activity = store.listUserActivity(user.id);
      return send(res, 200, {
        artworks: activity.artworks.map(publicArtwork),
        contributions: activity.contributions.map(publicContribution),
        votes: activity.votes,
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/wallet/challenge') {
      const b = await readJsonBody(req);
      const address = clean(b.address, 64);
      if (!/^0x[a-fA-F0-9]{40}$/.test(address)) {
        return send(res, 400, { error: 'Connect a valid Ethereum wallet' });
      }
      if (isLimited(`wallet:${clientIp(req)}`, 10, 10 * 60 * 1000)) {
        return send(res, 429, { error: 'Too many wallet verification attempts' });
      }
      const existing = store.getUserByWallet(address);
      const domain = clean(process.env.ARTKNOW_DOMAIN || req.headers.host, 255);
      const scheme = process.env.NODE_ENV === 'production' ? 'https' : 'http';
      const nonce = crypto.randomBytes(16).toString('hex').slice(0, 24);
      const issued = new Date();
      const expires = new Date(Date.now() + 5 * 60 * 1000);
      const statement = existing ? 'Sign in to ArtKnow.' : 'Register for ArtKnow.';
      const message = `${domain} wants you to sign in with your Ethereum account:\n${address}\n\n${statement}\n\nURI: ${scheme}://${domain}\nVersion: 1\nChain ID: 1\nNonce: ${nonce}\nIssued At: ${issued.toISOString()}\nExpiration Time: ${expires.toISOString()}`;
      store.upsertWalletNonce({
        address: address.toLowerCase(),
        nonce,
        message,
        expiresAt: expires.getTime(),
      });
      return send(res, 200, { message, nonce, existing: Boolean(existing) });
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/wallet/verify') {
      const b = await readJsonBody(req);
      const message = clean(b.message, 3000);
      const nonce = clean(b.nonce, 32);
      const signature = clean(b.signature, 2000);
      const challenge = store.getWalletNonceByNonce(nonce);
      if (!challenge || challenge.expiresAt < Date.now() || challenge.message !== message) {
        return send(res, 400, { error: 'Wallet challenge is invalid or expired' });
      }
      store.deleteWalletNonce(nonce);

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

      const existing = store.getUserByWallet(challenge.address);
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
      store.insertUser(user);
      setSession(res, user, true);
      return send(res, 201, { user: safeUser(user), needsPassword: true });
    }

    if (req.method === 'POST' && url.pathname === '/api/auth/logout') {
      const s = currentSession(req);
      if (s) store.deleteUserSessions(s.user.id);
      const secureFlag = process.env.NODE_ENV === 'production' ? '; Secure' : '';
      res.setHeader('Set-Cookie', `artknow_session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0${secureFlag}`);
      return send(res, 200, { ok: true });
    }

    if (req.method === 'GET' && url.pathname === '/api/health') {
      return send(res, 200, { status: 'ok', service: 'ArtKnow API', storage: 'sqlite' });
    }

    if (req.method === 'GET' && url.pathname === '/api/stats') {
      return send(res, 200, store.getStats());
    }

    if (req.method === 'GET' && url.pathname === '/api/docs') {
      return send(res, 200, {
        title: 'ArtKnow Public API',
        version: '1.1.0',
        baseUrl: 'Same origin as the ArtKnow web app',
        authentication: 'No API key required for current public read endpoints or image search',
        endpoints: [
          { method: 'GET', path: '/api/auth/me', description: 'Current signed-in account' },
          { method: 'GET', path: '/api/auth/me/activity', description: 'Current signed-in user artworks, contributions, and votes' },
          { method: 'POST', path: '/api/auth/email/code', description: 'Send a registration code using configured SMTP' },
          { method: 'POST', path: '/api/auth/email/register', description: 'Verify email code and create password account' },
          { method: 'POST', path: '/api/auth/password/reset/code', description: 'Send a password reset code to registered email' },
          { method: 'POST', path: '/api/auth/password/reset', description: 'Reset password using email verification code' },
          { method: 'POST', path: '/api/auth/password/change', description: 'Change password with current password' },
          { method: 'POST', path: '/api/auth/wallet/challenge', description: 'Create a one-time SIWE wallet challenge for registration or sign-in' },
          { method: 'POST', path: '/api/auth/wallet/verify', description: 'Verify SIWE signature and sign in or create wallet account' },
          { method: 'POST', path: '/api/auth/login', description: 'Sign in with email or wallet and password' },
          { method: 'POST', path: '/api/auth/password/set', description: 'Set the initial password after wallet registration' },
          { method: 'POST', path: '/api/auth/logout', description: 'End the current session' },
          { method: 'GET', path: '/api/health', description: 'Service status' },
          { method: 'GET', path: '/api/stats', description: 'Public catalog and community statistics' },
          { method: 'GET', path: '/api/artworks', query: { q: 'Search', type: 'Category', page: 'Page number', limit: 'Page size' } },
          { method: 'POST', path: '/api/artworks', description: 'Propose an artwork record with an optional image and source' },
          { method: 'GET', path: '/api/artworks/{id}', description: 'Artwork details and related contributions' },
          { method: 'PATCH', path: '/api/artworks/{id}/status', description: 'Admin: update artwork status' },
          { method: 'DELETE', path: '/api/artworks/{id}', description: 'Admin: delete artwork and related data' },
          { method: 'GET', path: '/api/contributions?status=UNDER_REVIEW', query: { page: 'Page number', limit: 'Page size' } },
          { method: 'POST', path: '/api/contributions', description: 'Submit sourced claim' },
          { method: 'PATCH', path: '/api/contributions/{id}/status', description: 'Admin: update contribution status' },
          { method: 'POST', path: '/api/contributions/{id}/apply', description: 'Admin: apply verified claim to artwork record' },
          { method: 'DELETE', path: '/api/contributions/{id}', description: 'Author (unreviewed) or admin: delete contribution' },
          { method: 'POST', path: '/api/contributions/{id}/votes', description: 'Vote on contribution' },
          { method: 'POST', path: '/api/recognition/index-catalog', description: 'Index artwork source images with OpenCLIP' },
          { method: 'POST', path: '/api/recognize', description: 'Find up to five image-similarity candidates (public)' },
          { method: 'GET', path: '/api/forum', query: { page: 'Page number', limit: 'Page size' } },
          { method: 'POST', path: '/api/forum', description: 'Post forum message' },
          { method: 'DELETE', path: '/api/forum/{id}', description: 'Admin: remove forum message' },
        ],
      });
    }

    if (req.method === 'GET' && url.pathname === '/api/forum') {
      const { page, limit } = parsePagination(url);
      const result = store.listMessages({ page, limit });
      return send(res, 200, { items: result.items, total: result.total, page, limit });
    }

    if (req.method === 'POST' && url.pathname === '/api/forum') {
      const user = authRequired(req, res);
      if (!user) return;
      const b = await readJsonBody(req);
      const message = clean(b.message, 2000);
      if (!message) return send(res, 400, { error: 'Message is required' });
      const item = { id: crypto.randomUUID(), message, createdAt: new Date().toISOString() };
      store.insertMessage(item);
      return send(res, 201, { item });
    }

    const forumDeleteMatch = url.pathname.match(/^\/api\/forum\/([^/]+)$/);
    if (req.method === 'DELETE' && forumDeleteMatch) {
      const admin = adminRequired(req, res);
      if (!admin) return;
      const deleted = store.deleteMessage(decodeURIComponent(forumDeleteMatch[1]));
      return deleted ? send(res, 200, { ok: true }) : send(res, 404, { error: 'Message not found' });
    }

    if (req.method === 'GET' && url.pathname === '/api/artworks') {
      const q = clean(url.searchParams.get('q'), 100).toLowerCase();
      const type = clean(url.searchParams.get('type'), 40);
      const { page, limit } = parsePagination(url);
      const result = store.listArtworks({ q, type, page, limit });
      return send(res, 200, {
        items: result.items.map(publicArtwork),
        total: result.total,
        page,
        limit,
      });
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
      const duplicate = store.findDuplicateArtwork(title, artist);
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

      const image = storeImage(b.imageData);
      const artwork = {
        id: store.nextArtworkId(),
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
      store.insertArtwork(artwork);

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

    const artworkStatusMatch = url.pathname.match(/^\/api\/artworks\/([^/]+)\/status$/);
    if (req.method === 'PATCH' && artworkStatusMatch) {
      const admin = adminRequired(req, res);
      if (!admin) return;
      const artwork = store.getArtworkById(decodeURIComponent(artworkStatusMatch[1]));
      if (!artwork) return send(res, 404, { error: 'Artwork not found' });
      const b = await readJsonBody(req);
      const status = clean(b.status, 30);
      if (!STATUSES.has(status)) return send(res, 400, { error: 'Invalid status' });
      const history = [
        ...(artwork.history || []),
        { event: 'admin_status_changed', status, at: new Date().toISOString(), by: admin.label },
      ];
      store.updateArtworkStatus(artwork.id, status, history);
      return send(res, 200, { item: publicArtwork(store.getArtworkById(artwork.id)) });
    }

    const artworkMatch = url.pathname.match(/^\/api\/artworks\/([^/]+)$/);
    if (req.method === 'GET' && artworkMatch) {
      const a = store.getArtworkById(decodeURIComponent(artworkMatch[1]));
      return a ? send(res, 200, publicArtwork(a)) : send(res, 404, { error: 'Artwork not found' });
    }

    if (req.method === 'DELETE' && artworkMatch) {
      const admin = adminRequired(req, res);
      if (!admin) return;
      const artworkId = decodeURIComponent(artworkMatch[1]);
      const { deleted, imagePaths } = store.deleteArtwork(artworkId);
      if (!deleted) return send(res, 404, { error: 'Artwork not found' });
      removeUploadedFiles(imagePaths);
      if (VISION_URL) {
        try {
          await fetch(`${VISION_URL}/delete`, {
            method: 'POST',
            headers: visionHeaders(),
            body: JSON.stringify({ artworkId }),
          });
        } catch {
          // Best-effort vector cleanup
        }
      }
      return send(res, 200, { ok: true, artworkId });
    }

    if (req.method === 'GET' && url.pathname === '/api/contributions') {
      const status = clean(url.searchParams.get('status'), 30);
      if (status && !STATUSES.has(status)) {
        return send(res, 400, { error: 'Invalid status filter' });
      }
      const { page, limit } = parsePagination(url);
      const result = store.listContributions({ status, page, limit });
      return send(res, 200, {
        items: result.items.map(publicContribution),
        total: result.total,
        page,
        limit,
      });
    }

    if (req.method === 'POST' && url.pathname === '/api/contributions') {
      const user = authRequired(req, res);
      if (!user) return;
      const b = await readJsonBody(req);
      const art = store.getArtworkById(clean(b.artworkId, 40));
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
      store.insertContribution(contribution);
      return send(res, 201, { item: publicContribution(contribution), imageIndexed });
    }

    const contribStatusMatch = url.pathname.match(/^\/api\/contributions\/([^/]+)\/status$/);
    if (req.method === 'PATCH' && contribStatusMatch) {
      const admin = adminRequired(req, res);
      if (!admin) return;
      const c = store.getContributionById(decodeURIComponent(contribStatusMatch[1]));
      if (!c) return send(res, 404, { error: 'Contribution not found' });
      const b = await readJsonBody(req);
      const status = clean(b.status, 30);
      if (!STATUSES.has(status)) return send(res, 400, { error: 'Invalid status' });
      const history = [
        ...(c.history || []),
        { event: 'admin_status_changed', status, at: new Date().toISOString(), by: admin.label },
      ];
      store.updateContributionStatus(c.id, status, history);
      let updatedArtwork = null;
      if (b.apply === true && ['SOURCE_VERIFIED', 'EXPERT_REVIEWED', 'COMMUNITY_SUPPORTED'].includes(status)) {
        updatedArtwork = publicArtwork(applyContributionToArtwork(c, admin.label));
      }
      return send(res, 200, {
        item: publicContribution(store.getContributionById(c.id)),
        ...(updatedArtwork ? { artwork: updatedArtwork } : {}),
      });
    }

    const contribApplyMatch = url.pathname.match(/^\/api\/contributions\/([^/]+)\/apply$/);
    if (req.method === 'POST' && contribApplyMatch) {
      const admin = adminRequired(req, res);
      if (!admin) return;
      const c = store.getContributionById(decodeURIComponent(contribApplyMatch[1]));
      if (!c) return send(res, 404, { error: 'Contribution not found' });
      const updatedArtwork = applyContributionToArtwork(c, admin.label);
      const history = [
        ...(c.history || []),
        { event: 'applied_to_artwork', at: new Date().toISOString(), by: admin.label },
      ];
      const nextStatus = c.status === 'UNDER_REVIEW' ? 'SOURCE_VERIFIED' : c.status;
      store.updateContributionStatus(c.id, nextStatus, history);
      return send(res, 200, {
        item: publicContribution(store.getContributionById(c.id)),
        artwork: publicArtwork(updatedArtwork),
      });
    }

    const contribMatch = url.pathname.match(/^\/api\/contributions\/([^/]+)$/);
    if (req.method === 'DELETE' && contribMatch) {
      const user = authRequired(req, res);
      if (!user) return;
      const c = store.getContributionById(decodeURIComponent(contribMatch[1]));
      if (!c) return send(res, 404, { error: 'Contribution not found' });
      const canDelete = isAdminUser(user) || (c.contributorId === user.id && c.status === 'UNDER_REVIEW');
      if (!canDelete) {
        return send(res, 403, { error: 'Only an admin or the author of an unreviewed claim can delete it' });
      }
      const { deleted, image } = store.deleteContribution(c.id);
      if (deleted && image) removeUploadedFiles([image]);
      return send(res, 200, { ok: true, id: c.id });
    }

    const voteMatch = url.pathname.match(/^\/api\/contributions\/([^/]+)\/votes$/);
    if (req.method === 'POST' && voteMatch) {
      const user = authRequired(req, res);
      if (!user) return;
      const c = store.getContributionById(decodeURIComponent(voteMatch[1]));
      if (!c) return send(res, 404, { error: 'Contribution not found' });

      const b = await readJsonBody(req);
      const choice = clean(b.choice, 30);
      if (!['support', 'oppose', 'insufficient_evidence'].includes(choice)) {
        return send(res, 400, { error: 'Invalid vote' });
      }
      if (store.hasVoted(c.id, user.id)) {
        return send(res, 409, { error: 'You have already voted on this contribution' });
      }

      const voterLabel = publicContributorLabel(user);
      store.insertVote({
        id: crypto.randomUUID(),
        contributionId: c.id,
        userId: user.id,
        choice,
        voter: voterLabel,
        createdAt: new Date().toISOString(),
      });

      const history = [
        ...(c.history || []),
        { event: 'vote', choice, at: new Date().toISOString(), by: voterLabel },
      ];
      const voteCounts = store.getVoteCounts(c.id);
      const nextStatus = evaluateContributionStatus(voteCounts);
      if (nextStatus !== c.status) {
        history.push({ event: 'status_changed', status: nextStatus, at: new Date().toISOString() });
      }
      store.updateContributionStatus(c.id, nextStatus, history);
      return send(res, 201, {
        contributionId: c.id,
        status: nextStatus,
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
      if (isLimited(`catalog-index:${clientIp(req)}`, 2, 60 * 60 * 1000)) {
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

  const shutdown = () => {
    clearInterval(cleanupTimer);
    server.close(() => {
      try {
        store.close();
      } catch {
        // Ignore close errors
      }
      process.exit(0);
    });
  };
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}

module.exports = { server, store };
