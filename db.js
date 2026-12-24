const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');

const SEED_ARTWORKS = [
  {
    id: 'AK-000001',
    title: '星夜',
    artist: '文森特·梵高',
    year: '1889',
    type: '绘画',
    movement: '后印象派',
    medium: '布面油画',
    materials: '',
    dimensions: '',
    region: '',
    image: 'https://commons.wikimedia.org/wiki/Special:FilePath/Vincent_van_Gogh_Starry_Night.jpg?width=900',
    imageName: '',
    imageSource: 'Wikimedia Commons · Vincent van Gogh Starry Night',
    source: 'The Museum of Modern Art',
    status: 'SOURCE_VERIFIED',
    createdAt: '',
    submittedBy: '',
    submittedById: '',
    claims: [],
    history: [],
  },
  {
    id: 'AK-000002',
    title: '睡莲',
    artist: '克劳德·莫奈',
    year: '1906',
    type: '绘画',
    movement: '印象派',
    medium: '布面油画',
    materials: '',
    dimensions: '',
    region: '',
    image: 'https://commons.wikimedia.org/wiki/Special:FilePath/Claude_Monet_-_Water_Lilies_-_1906,_Ryerson.jpg?width=900',
    imageName: '',
    imageSource: 'Wikimedia Commons · Claude Monet, Water Lilies, 1906',
    source: 'Art Institute of Chicago',
    status: 'SOURCE_VERIFIED',
    createdAt: '',
    submittedBy: '',
    submittedById: '',
    claims: [],
    history: [],
  },
  {
    id: 'AK-000003',
    title: '米洛的维纳斯',
    artist: '古希腊雕塑家（佚名）',
    year: '约公元前 130–100 年',
    type: '雕塑',
    movement: '希腊化时期',
    medium: '大理石',
    materials: '',
    dimensions: '',
    region: '',
    image: 'https://commons.wikimedia.org/wiki/Special:FilePath/Venus_de_Milo_Louvre_Ma399.jpg?width=900',
    imageName: '',
    imageSource: 'Wikimedia Commons · Venus de Milo, Louvre',
    source: '卢浮宫馆藏资料',
    status: 'SOURCE_VERIFIED',
    createdAt: '',
    submittedBy: '',
    submittedById: '',
    claims: [],
    history: [],
  },
];

function createStore(dbFile, legacyJsonFile) {
  fs.mkdirSync(path.dirname(dbFile), { recursive: true });
  const sqlite = new DatabaseSync(dbFile);
  sqlite.exec('PRAGMA journal_mode = WAL;');
  sqlite.exec('PRAGMA foreign_keys = ON;');

  sqlite.exec(`
    CREATE TABLE IF NOT EXISTS artworks (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      artist TEXT NOT NULL,
      year TEXT DEFAULT '',
      type TEXT DEFAULT '',
      movement TEXT DEFAULT '',
      medium TEXT DEFAULT '',
      materials TEXT DEFAULT '',
      dimensions TEXT DEFAULT '',
      region TEXT DEFAULT '',
      image TEXT DEFAULT '',
      imageName TEXT DEFAULT '',
      imageSource TEXT DEFAULT '',
      source TEXT NOT NULL,
      status TEXT DEFAULT 'UNVERIFIED',
      createdAt TEXT DEFAULT '',
      submittedBy TEXT DEFAULT '',
      submittedById TEXT DEFAULT '',
      claimsJson TEXT DEFAULT '[]',
      historyJson TEXT DEFAULT '[]',
      sortOrder INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS contributions (
      id TEXT PRIMARY KEY,
      artworkId TEXT NOT NULL,
      field TEXT NOT NULL,
      value TEXT NOT NULL,
      source TEXT NOT NULL,
      contributor TEXT DEFAULT '',
      contributorId TEXT DEFAULT '',
      image TEXT DEFAULT '',
      imageName TEXT DEFAULT '',
      status TEXT DEFAULT 'UNDER_REVIEW',
      createdAt TEXT NOT NULL,
      historyJson TEXT DEFAULT '[]'
    );

    CREATE TABLE IF NOT EXISTS votes (
      id TEXT PRIMARY KEY,
      contributionId TEXT NOT NULL,
      userId TEXT NOT NULL,
      choice TEXT NOT NULL,
      voter TEXT DEFAULT '',
      createdAt TEXT NOT NULL,
      UNIQUE(contributionId, userId)
    );

    CREATE TABLE IF NOT EXISTS artwork_votes (
      artworkId TEXT NOT NULL,
      userId TEXT NOT NULL,
      choice TEXT NOT NULL CHECK(choice IN ('support','oppose','insufficient_evidence')),
      reason TEXT NOT NULL DEFAULT '',
      source TEXT NOT NULL DEFAULT '',
      createdAt TEXT NOT NULL,
      PRIMARY KEY (artworkId, userId)
    );

    CREATE TABLE IF NOT EXISTS messages (
      id TEXT PRIMARY KEY,
      message TEXT NOT NULL,
      createdAt TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE,
      emailVerified INTEGER DEFAULT 0,
      wallet TEXT UNIQUE,
      passwordHash TEXT,
      createdAt TEXT NOT NULL
    );

    CREATE TABLE IF NOT EXISTS sessions (
      tokenHash TEXT PRIMARY KEY,
      userId TEXT NOT NULL,
      expiresAt INTEGER NOT NULL,
      needsPassword INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS email_codes (
      email TEXT NOT NULL,
      purpose TEXT NOT NULL DEFAULT 'register',
      codeHash TEXT NOT NULL,
      expiresAt INTEGER NOT NULL,
      attempts INTEGER DEFAULT 0,
      PRIMARY KEY (email, purpose)
    );

    CREATE TABLE IF NOT EXISTS wallet_nonces (
      address TEXT PRIMARY KEY,
      nonce TEXT NOT NULL,
      message TEXT NOT NULL,
      expiresAt INTEGER NOT NULL
    );

    CREATE INDEX IF NOT EXISTS idx_contributions_artwork ON contributions(artworkId);
    CREATE INDEX IF NOT EXISTS idx_contributions_status ON contributions(status);
    CREATE INDEX IF NOT EXISTS idx_votes_contribution ON votes(contributionId);
  `);

  for (const sql of [
    "ALTER TABLE artworks ADD COLUMN lang TEXT DEFAULT 'zh'",
    "ALTER TABLE contributions ADD COLUMN lang TEXT DEFAULT 'zh'",
  ]) {
    try {
      sqlite.exec(sql);
    } catch {
      // Column already exists
    }
  }

  function mapArtwork(row) {
    if (!row) return null;
    return {
      id: row.id,
      title: row.title,
      artist: row.artist,
      year: row.year,
      type: row.type,
      movement: row.movement,
      medium: row.medium,
      materials: row.materials,
      dimensions: row.dimensions,
      region: row.region,
      image: row.image,
      imageName: row.imageName,
      imageSource: row.imageSource,
      source: row.source,
      status: row.status,
      lang: row.lang || 'zh',
      createdAt: row.createdAt,
      submittedBy: row.submittedBy,
      submittedById: row.submittedById,
      claims: JSON.parse(row.claimsJson || '[]'),
      history: JSON.parse(row.historyJson || '[]'),
    };
  }

  function mapContribution(row) {
    if (!row) return null;
    return {
      id: row.id,
      artworkId: row.artworkId,
      field: row.field,
      value: row.value,
      source: row.source,
      contributor: row.contributor,
      contributorId: row.contributorId,
      image: row.image,
      imageName: row.imageName,
      status: row.status,
      lang: row.lang || 'zh',
      createdAt: row.createdAt,
      history: JSON.parse(row.historyJson || '[]'),
    };
  }

  function mapUser(row) {
    if (!row) return null;
    return {
      id: row.id,
      email: row.email || null,
      emailVerified: Boolean(row.emailVerified),
      wallet: row.wallet || null,
      passwordHash: row.passwordHash || null,
      createdAt: row.createdAt,
    };
  }

  const insertArtworkStmt = sqlite.prepare(`
    INSERT OR IGNORE INTO artworks (
      id, title, artist, year, type, movement, medium, materials, dimensions, region,
      image, imageName, imageSource, source, status, createdAt, submittedBy, submittedById,
      claimsJson, historyJson, sortOrder
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `);

  function bootstrap() {
    const count = sqlite.prepare('SELECT COUNT(*) AS c FROM artworks').get().c;
    if (count > 0) return;

    if (legacyJsonFile && fs.existsSync(legacyJsonFile)) {
      try {
        const legacy = JSON.parse(fs.readFileSync(legacyJsonFile, 'utf8'));
        const artworks = Array.isArray(legacy.artworks) ? legacy.artworks : SEED_ARTWORKS;
        artworks.forEach((a, idx) => {
          const seed = SEED_ARTWORKS.find((s) => s.id === a.id);
          const merged = seed ? { ...a, ...seed } : a;
          insertArtworkStmt.run(
            merged.id,
            merged.title || '',
            merged.artist || '',
            merged.year || '',
            merged.type || '',
            merged.movement || '',
            merged.medium || '',
            merged.materials || '',
            merged.dimensions || '',
            merged.region || '',
            merged.image || '',
            merged.imageName || '',
            merged.imageSource || '',
            merged.source || '',
            merged.status || 'UNVERIFIED',
            merged.createdAt || '',
            merged.submittedBy || '',
            merged.submittedById || '',
            JSON.stringify(merged.claims || []),
            JSON.stringify(merged.history || []),
            artworks.length - idx
          );
        });
        for (const c of legacy.contributions || []) {
          sqlite
            .prepare(
              `INSERT OR IGNORE INTO contributions (id, artworkId, field, value, source, contributor, contributorId, image, imageName, status, createdAt, historyJson)
               VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
            )
            .run(
              c.id,
              c.artworkId,
              c.field,
              c.value,
              c.source,
              c.contributor || '',
              c.contributorId || '',
              c.image || '',
              c.imageName || '',
              c.status || 'UNDER_REVIEW',
              c.createdAt || new Date().toISOString(),
              JSON.stringify(c.history || [])
            );
        }
        for (const v of legacy.votes || []) {
          sqlite
            .prepare(
              `INSERT OR IGNORE INTO votes (id, contributionId, userId, choice, voter, createdAt)
               VALUES (?, ?, ?, ?, ?, ?)`
            )
            .run(v.id, v.contributionId, v.userId, v.choice, v.voter || '', v.createdAt || new Date().toISOString());
        }
        for (const m of legacy.messages || []) {
          sqlite
            .prepare(`INSERT OR IGNORE INTO messages (id, message, createdAt) VALUES (?, ?, ?)`)
            .run(m.id, m.message, m.createdAt || new Date().toISOString());
        }
        for (const u of legacy.users || []) {
          sqlite
            .prepare(
              `INSERT OR IGNORE INTO users (id, email, emailVerified, wallet, passwordHash, createdAt)
               VALUES (?, ?, ?, ?, ?, ?)`
            )
            .run(u.id, u.email || null, u.emailVerified ? 1 : 0, u.wallet || null, u.passwordHash || null, u.createdAt || new Date().toISOString());
        }
        return;
      } catch {
        // Fallback to seed
      }
    }

    SEED_ARTWORKS.forEach((a, idx) => {
      insertArtworkStmt.run(
        a.id,
        a.title,
        a.artist,
        a.year,
        a.type,
        a.movement,
        a.medium,
        a.materials,
        a.dimensions,
        a.region,
        a.image,
        a.imageName,
        a.imageSource,
        a.source,
        a.status,
        a.createdAt,
        a.submittedBy,
        a.submittedById,
        JSON.stringify(a.claims),
        JSON.stringify(a.history),
        SEED_ARTWORKS.length - idx
      );
    });
  }

  bootstrap();

  return {
    pruneExpired() {
      const now = Date.now();
      sqlite.prepare('DELETE FROM sessions WHERE expiresAt <= ?').run(now);
      sqlite.prepare('DELETE FROM email_codes WHERE expiresAt <= ?').run(now);
      sqlite.prepare('DELETE FROM wallet_nonces WHERE expiresAt <= ?').run(now);
    },

    listArtworks({ q = '', type = '', lang = '', page = 1, limit = 50 } = {}) {
      const TYPE_GROUPS = {
        painting: ['绘画', 'painting', 'Painting'],
        '绘画': ['绘画', 'painting', 'Painting'],
        sculpture: ['雕塑', 'sculpture', 'Sculpture'],
        '雕塑': ['雕塑', 'sculpture', 'Sculpture'],
        photography: ['摄影', 'photography', 'Photography'],
        '摄影': ['摄影', 'photography', 'Photography'],
        other: ['其他', 'other', 'Other'],
        '其他': ['其他', 'other', 'Other'],
      };
      const where = ["status != 'QUARANTINED'"];
      const params = [];
      if (type) {
        const group = TYPE_GROUPS[type.toLowerCase()] || TYPE_GROUPS[type];
        if (group) {
          where.push(`type IN (${group.map(() => '?').join(',')})`);
          params.push(...group);
        } else {
          where.push('type = ?');
          params.push(type);
        }
      }
      if (lang) {
        where.push('lang = ?');
        params.push(lang);
      }
      if (q) {
        const like = `%${q}%`;
        where.push('(LOWER(title) LIKE ? OR LOWER(artist) LIKE ? OR LOWER(movement) LIKE ?)');
        params.push(like, like, like);
      }
      const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const total = sqlite.prepare(`SELECT COUNT(*) AS c FROM artworks ${clause}`).get(...params).c;
      const offset = (page - 1) * limit;
      const rows = sqlite
        .prepare(`SELECT * FROM artworks ${clause} ORDER BY sortOrder DESC, createdAt DESC LIMIT ? OFFSET ?`)
        .all(...params, limit, offset);
      return { items: rows.map(mapArtwork), total };
    },

    getAllArtworksForIndexing() {
      return sqlite.prepare("SELECT * FROM artworks WHERE image != '' AND status != 'QUARANTINED'").all().map(mapArtwork);
    },

    listReviewCandidates() {
      return sqlite.prepare("SELECT * FROM artworks WHERE status = 'QUARANTINED' OR id IN (SELECT artworkId FROM artwork_votes WHERE choice = 'oppose') ORDER BY createdAt DESC").all().map(mapArtwork);
    },

    getArtworkVotes(id) {
      return sqlite.prepare(`SELECT v.*, u.wallet, u.createdAt AS userCreatedAt
        FROM artwork_votes v JOIN users u ON u.id = v.userId WHERE v.artworkId = ?`).all(id);
    },

    insertArtworkVote(v) {
      return sqlite.prepare(`INSERT OR IGNORE INTO artwork_votes
        (artworkId,userId,choice,reason,source,createdAt) VALUES (?,?,?,?,?,?)`)
        .run(v.artworkId,v.userId,v.choice,v.reason,v.source,v.createdAt).changes > 0;
    },

    getArtworkById(id) {
      return mapArtwork(sqlite.prepare('SELECT * FROM artworks WHERE id = ?').get(id));
    },

    findDuplicateArtwork(title, artist) {
      return mapArtwork(
        sqlite
          .prepare('SELECT * FROM artworks WHERE LOWER(title) = LOWER(?) AND LOWER(artist) = LOWER(?) LIMIT 1')
          .get(title, artist)
      );
    },

    nextArtworkId() {
      const rows = sqlite.prepare('SELECT id FROM artworks').all();
      const maxNum = rows.reduce((acc, r) => Math.max(acc, Number(String(r.id).replace('AK-', '')) || 0), 0);
      return `AK-${String(maxNum + 1).padStart(6, '0')}`;
    },

    insertArtwork(artwork) {
      const maxOrder = sqlite.prepare('SELECT COALESCE(MAX(sortOrder), 0) AS m FROM artworks').get().m;
      insertArtworkStmt.run(
        artwork.id,
        artwork.title,
        artwork.artist,
        artwork.year || '',
        artwork.type || '',
        artwork.movement || '',
        artwork.medium || '',
        artwork.materials || '',
        artwork.dimensions || '',
        artwork.region || '',
        artwork.image || '',
        artwork.imageName || '',
        artwork.imageSource || '',
        artwork.source,
        artwork.status || 'UNVERIFIED',
        artwork.createdAt,
        artwork.submittedBy || '',
        artwork.submittedById || '',
        JSON.stringify(artwork.claims || []),
        JSON.stringify(artwork.history || []),
        maxOrder + 1
      );
      if (artwork.lang) {
        sqlite.prepare('UPDATE artworks SET lang = ? WHERE id = ?').run(artwork.lang, artwork.id);
      }
    },

    updateArtworkStatus(id, status, history) {
      sqlite
        .prepare('UPDATE artworks SET status = ?, historyJson = ? WHERE id = ?')
        .run(status, JSON.stringify(history || []), id);
    },

    updateArtworkFields(id, updates, claims, history) {
      const allowed = [
        'title',
        'artist',
        'year',
        'type',
        'movement',
        'medium',
        'materials',
        'dimensions',
        'region',
        'source',
      ];
      const sets = [];
      const params = [];
      for (const key of allowed) {
        if (updates[key] !== undefined) {
          sets.push(`${key} = ?`);
          params.push(updates[key]);
        }
      }
      if (claims !== undefined) {
        sets.push('claimsJson = ?');
        params.push(JSON.stringify(claims));
      }
      if (history !== undefined) {
        sets.push('historyJson = ?');
        params.push(JSON.stringify(history));
      }
      if (!sets.length) return;
      params.push(id);
      sqlite.prepare(`UPDATE artworks SET ${sets.join(', ')} WHERE id = ?`).run(...params);
    },

    deleteArtwork(id) {
      const art = sqlite.prepare('SELECT image FROM artworks WHERE id = ?').get(id);
      if (!art) return { deleted: false, imagePaths: [] };
      const contribs = sqlite.prepare('SELECT id, image FROM contributions WHERE artworkId = ?').all(id);
      const imagePaths = [art.image, ...contribs.map((c) => c.image)].filter(Boolean);
      sqlite.exec('BEGIN');
      try {
        for (const c of contribs) {
          sqlite.prepare('DELETE FROM votes WHERE contributionId = ?').run(c.id);
        }
        sqlite.prepare('DELETE FROM artwork_votes WHERE artworkId = ?').run(id);
        sqlite.prepare('DELETE FROM contributions WHERE artworkId = ?').run(id);
        sqlite.prepare('DELETE FROM artworks WHERE id = ?').run(id);
        sqlite.exec('COMMIT');
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
      return { deleted: true, imagePaths };
    },

    listContributions({ status = '', artworkId = '', page = 1, limit = 50 } = {}) {
      const where = [];
      const params = [];
      if (status) {
        where.push('status = ?');
        params.push(status);
      }
      if (artworkId) {
        where.push('artworkId = ?');
        params.push(artworkId);
      }
      const clause = where.length ? `WHERE ${where.join(' AND ')}` : '';
      const total = sqlite.prepare(`SELECT COUNT(*) AS c FROM contributions ${clause}`).get(...params).c;
      const offset = (page - 1) * limit;
      const rows = sqlite
        .prepare(`SELECT * FROM contributions ${clause} ORDER BY createdAt DESC LIMIT ? OFFSET ?`)
        .all(...params, limit, offset);
      return { items: rows.map(mapContribution), total };
    },

    getContributionById(id) {
      return mapContribution(sqlite.prepare('SELECT * FROM contributions WHERE id = ?').get(id));
    },

    insertContribution(c) {
      sqlite
        .prepare(
          `INSERT INTO contributions (id, artworkId, field, value, source, contributor, contributorId, image, imageName, status, lang, createdAt, historyJson)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          c.id,
          c.artworkId,
          c.field,
          c.value,
          c.source,
          c.contributor || '',
          c.contributorId || '',
          c.image || '',
          c.imageName || '',
          c.status || 'UNDER_REVIEW',
          c.lang || 'zh',
          c.createdAt,
          JSON.stringify(c.history || [])
        );
    },

    updateContributionStatus(id, status, history) {
      sqlite
        .prepare('UPDATE contributions SET status = ?, historyJson = ? WHERE id = ?')
        .run(status, JSON.stringify(history || []), id);
    },

    deleteContribution(id) {
      const row = sqlite.prepare('SELECT image FROM contributions WHERE id = ?').get(id);
      if (!row) return { deleted: false, image: '' };
      sqlite.exec('BEGIN');
      try {
        sqlite.prepare('DELETE FROM votes WHERE contributionId = ?').run(id);
        sqlite.prepare('DELETE FROM contributions WHERE id = ?').run(id);
        sqlite.exec('COMMIT');
      } catch (err) {
        sqlite.exec('ROLLBACK');
        throw err;
      }
      return { deleted: true, image: row.image || '' };
    },

    getVoteCounts(contributionId) {
      const counts = { support: 0, oppose: 0, insufficient_evidence: 0 };
      const rows = sqlite
        .prepare('SELECT choice, COUNT(*) AS c FROM votes WHERE contributionId = ? GROUP BY choice')
        .all(contributionId);
      for (const r of rows) {
        if (counts[r.choice] !== undefined) counts[r.choice] = r.c;
      }
      return counts;
    },

    hasVoted(contributionId, userId) {
      const row = sqlite
        .prepare('SELECT 1 FROM votes WHERE contributionId = ? AND userId = ? LIMIT 1')
        .get(contributionId, userId);
      return Boolean(row);
    },

    insertVote(vote) {
      sqlite
        .prepare('INSERT INTO votes (id, contributionId, userId, choice, voter, createdAt) VALUES (?, ?, ?, ?, ?, ?)')
        .run(vote.id, vote.contributionId, vote.userId, vote.choice, vote.voter || '', vote.createdAt);
    },

    listMessages({ page = 1, limit = 50 } = {}) {
      const total = sqlite.prepare('SELECT COUNT(*) AS c FROM messages').get().c;
      const offset = (page - 1) * limit;
      const items = sqlite
        .prepare('SELECT id, message, createdAt FROM messages ORDER BY createdAt DESC LIMIT ? OFFSET ?')
        .all(limit, offset);
      return { items, total };
    },

    insertMessage(item) {
      sqlite
        .prepare('INSERT INTO messages (id, message, createdAt) VALUES (?, ?, ?)')
        .run(item.id, item.message, item.createdAt);
    },

    deleteMessage(id) {
      return sqlite.prepare('DELETE FROM messages WHERE id = ?').run(id).changes > 0;
    },

    getUserByEmail(email) {
      return mapUser(sqlite.prepare('SELECT * FROM users WHERE email = ?').get(email));
    },

    getUserByWallet(wallet) {
      return mapUser(sqlite.prepare('SELECT * FROM users WHERE LOWER(wallet) = LOWER(?)').get(wallet));
    },

    getUserById(id) {
      return mapUser(sqlite.prepare('SELECT * FROM users WHERE id = ?').get(id));
    },

    insertUser(user) {
      sqlite
        .prepare(
          'INSERT INTO users (id, email, emailVerified, wallet, passwordHash, createdAt) VALUES (?, ?, ?, ?, ?, ?)'
        )
        .run(
          user.id,
          user.email || null,
          user.emailVerified ? 1 : 0,
          user.wallet || null,
          user.passwordHash || null,
          user.createdAt
        );
    },

    updateUserPassword(userId, passwordHash) {
      sqlite.prepare('UPDATE users SET passwordHash = ? WHERE id = ?').run(passwordHash, userId);
    },

    setSession({ tokenHash, userId, expiresAt, needsPassword }) {
      sqlite.prepare('DELETE FROM sessions WHERE userId = ?').run(userId);
      sqlite
        .prepare('INSERT INTO sessions (tokenHash, userId, expiresAt, needsPassword) VALUES (?, ?, ?, ?)')
        .run(tokenHash, userId, expiresAt, needsPassword ? 1 : 0);
    },

    getSession(tokenHash) {
      const row = sqlite
        .prepare('SELECT * FROM sessions WHERE tokenHash = ? AND expiresAt > ?')
        .get(tokenHash, Date.now());
      if (!row) return null;
      return {
        tokenHash: row.tokenHash,
        userId: row.userId,
        expiresAt: row.expiresAt,
        needsPassword: Boolean(row.needsPassword),
      };
    },

    clearSessionNeedsPassword(tokenHash) {
      sqlite.prepare('UPDATE sessions SET needsPassword = 0 WHERE tokenHash = ?').run(tokenHash);
    },

    deleteUserSessions(userId) {
      sqlite.prepare('DELETE FROM sessions WHERE userId = ?').run(userId);
    },

    upsertEmailCode({ email, purpose = 'register', codeHash, expiresAt }) {
      sqlite
        .prepare(
          `INSERT INTO email_codes (email, purpose, codeHash, expiresAt, attempts)
           VALUES (?, ?, ?, ?, 0)
           ON CONFLICT(email, purpose) DO UPDATE SET
             codeHash = excluded.codeHash,
             expiresAt = excluded.expiresAt,
             attempts = 0`
        )
        .run(email, purpose, codeHash, expiresAt);
    },

    getEmailCode(email, purpose = 'register') {
      return sqlite.prepare('SELECT * FROM email_codes WHERE email = ? AND purpose = ?').get(email, purpose);
    },

    incrementEmailCodeAttempts(email, purpose = 'register') {
      sqlite
        .prepare('UPDATE email_codes SET attempts = attempts + 1 WHERE email = ? AND purpose = ?')
        .run(email, purpose);
    },

    deleteEmailCode(email, purpose = 'register') {
      sqlite.prepare('DELETE FROM email_codes WHERE email = ? AND purpose = ?').run(email, purpose);
    },

    upsertWalletNonce({ address, nonce, message, expiresAt }) {
      sqlite
        .prepare(
          `INSERT INTO wallet_nonces (address, nonce, message, expiresAt)
           VALUES (?, ?, ?, ?)
           ON CONFLICT(address) DO UPDATE SET
             nonce = excluded.nonce,
             message = excluded.message,
             expiresAt = excluded.expiresAt`
        )
        .run(address, nonce, message, expiresAt);
    },

    getWalletNonceByNonce(nonce) {
      return sqlite.prepare('SELECT * FROM wallet_nonces WHERE nonce = ?').get(nonce);
    },

    deleteWalletNonce(nonce) {
      sqlite.prepare('DELETE FROM wallet_nonces WHERE nonce = ?').run(nonce);
    },

    listUserActivity(userId) {
      const artworks = sqlite
        .prepare('SELECT * FROM artworks WHERE submittedById = ? ORDER BY createdAt DESC LIMIT 50')
        .all(userId)
        .map(mapArtwork);
      const contributions = sqlite
        .prepare('SELECT * FROM contributions WHERE contributorId = ? ORDER BY createdAt DESC LIMIT 50')
        .all(userId)
        .map(mapContribution);
      const votes = sqlite
        .prepare('SELECT id, contributionId, choice, createdAt FROM votes WHERE userId = ? ORDER BY createdAt DESC LIMIT 50')
        .all(userId);
      return { artworks, contributions, votes };
    },

    getStats() {
      const artworks = sqlite.prepare('SELECT COUNT(*) AS c FROM artworks').get().c;
      const messages = sqlite.prepare('SELECT COUNT(*) AS c FROM messages').get().c;
      const users = sqlite.prepare('SELECT COUNT(*) AS c FROM users').get().c;
      const votes = sqlite.prepare('SELECT COUNT(*) AS c FROM votes').get().c;
      const contribRows = sqlite.prepare('SELECT status, COUNT(*) AS c FROM contributions GROUP BY status').all();
      const contributionsByStatus = {};
      let contributionsTotal = 0;
      for (const r of contribRows) {
        contributionsByStatus[r.status] = r.c;
        contributionsTotal += r.c;
      }
      return {
        artworks,
        contributions: contributionsTotal,
        contributionsByStatus,
        votes,
        forumMessages: messages,
        users,
      };
    },

    close() {
      sqlite.close();
    },
  };
}

module.exports = { createStore, SEED_ARTWORKS };
