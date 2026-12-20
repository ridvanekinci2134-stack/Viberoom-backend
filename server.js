require('dotenv').config();

const express = require('express');
const http = require('http');
const cors = require('cors');
const { Pool } = require('pg');
const { Server } = require('socket.io');
const { AccessToken } = require('livekit-server-sdk');
const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const { rateLimit } = require('express-rate-limit');

const PORT = Number(process.env.PORT || 3000);
if (!process.env.JWT_SECRET) {
  throw new Error('JWT_SECRET ortam değişkeni tanımlı değil.');
}

const pool = new Pool({
  connectionString: process.env.DATABASE_URL,
  // Render Internal Database URL için genellikle SSL gerekmez.
  // Harici/SSL zorunlu bağlantı kullanılırsa PGSSL=true ayarlanabilir.
  ssl: process.env.PGSSL === 'true' ? { rejectUnauthorized: false } : undefined,
  max: 5,
  idleTimeoutMillis: 30000,
  connectionTimeoutMillis: 10000,
});

const app = express();
const server = http.createServer(app);
app.use(cors());
app.use(express.json({ limit: '1mb' }));

const io = new Server(server, {
  cors: { origin: '*', methods: ['GET', 'POST'] }
});

const rooms = new Map();
function getRoom(roomId) {
  if (!rooms.has(roomId)) rooms.set(roomId, { users: new Map() });
  return rooms.get(roomId);
}

// VIBEROOM MERKEZI HEDIYE KATALOGU
const GIFT_CATALOG = Object.freeze({
  rose: {
    id: 'rose',
    name: 'Gül',
    category: 'main',
    price: 10
  },
  heart: {
    id: 'heart',
    name: 'Kalp',
    category: 'main',
    price: 50
  },
  teddy: {
    id: 'teddy',
    name: 'Ayıcık',
    category: 'main',
    price: 100
  },
  butterfly: {
    id: 'butterfly',
    name: 'Kelebek',
    category: 'main',
    price: 250
  },
  crown: {
    id: 'crown',
    name: 'Taç',
    category: 'main',
    price: 500
  },
  sports_car: {
    id: 'sports_car',
    name: 'Spor Araba',
    category: 'special',
    price: 4000
  },
  lion: {
    id: 'lion',
    name: 'Aslan',
    category: 'special',
    price: 15000
  },
  dragon: {
    id: 'dragon',
    name: 'Ejderha',
    category: 'special',
    price: 30000
  },
  imperial_ship: {
    id: 'imperial_ship',
    name: 'İmparatorluk Gemisi',
    category: 'special',
    price: 75500
  }
});

async function initializeDatabase() {
  const client = await pool.connect();
  try {
    await client.query('BEGIN');
    await client.query(`
            CREATE TABLE IF NOT EXISTS users (
        id BIGSERIAL PRIMARY KEY,
        username VARCHAR(30) NOT NULL UNIQUE,
        display_name VARCHAR(30) NOT NULL,
        avatar TEXT NOT NULL DEFAULT '😊',
        phone_e164 VARCHAR(20),
        phone_verified_at TIMESTAMPTZ,
        person_key_hash CHAR(64),
        role VARCHAR(20) NOT NULL DEFAULT 'user' CHECK (role IN ('user', 'publisher', 'admin')),
        account_status VARCHAR(20) NOT NULL DEFAULT 'active' CHECK (account_status IN ('active', 'suspended', 'deleted')),
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS custom_rooms (
  id BIGSERIAL PRIMARY KEY,

  owner_id BIGINT NOT NULL
    REFERENCES users(id) ON DELETE CASCADE,

  name VARCHAR(60) NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  category VARCHAR(30) NOT NULL DEFAULT 'Sohbet',

  privacy VARCHAR(10) NOT NULL DEFAULT 'public'
    CHECK (privacy IN ('public', 'private', 'hidden')),

  pin_hash TEXT,

  seat_count SMALLINT NOT NULL DEFAULT 4
    CHECK (seat_count BETWEEN 1 AND 20),

  theme_color VARCHAR(20) NOT NULL DEFAULT '#241631',
  room_background_image TEXT,

  effects_enabled BOOLEAN NOT NULL DEFAULT TRUE,
  music JSONB,

 is_active BOOLEAN NOT NULL DEFAULT TRUE,

created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE custom_rooms
DROP CONSTRAINT IF EXISTS custom_rooms_privacy_check;

ALTER TABLE custom_rooms
ADD CONSTRAINT custom_rooms_privacy_check
CHECK (privacy IN ('public', 'private', 'hidden'));

CREATE INDEX IF NOT EXISTS custom_rooms_active_idx
ON custom_rooms(is_active, created_at DESC);

CREATE INDEX IF NOT EXISTS custom_rooms_owner_idx
ON custom_rooms(owner_id);

      ALTER TABLE users
      ADD COLUMN IF NOT EXISTS password_hash TEXT;
      ALTER TABLE users
ADD COLUMN IF NOT EXISTS coins BIGINT NOT NULL DEFAULT 0
CHECK (coins >= 0);

ALTER TABLE users
ADD COLUMN IF NOT EXISTS diamonds BIGINT NOT NULL DEFAULT 0
CHECK (diamonds >= 0);

CREATE TABLE IF NOT EXISTS diamond_transactions (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id),
  transaction_type VARCHAR(30) NOT NULL
    CHECK (transaction_type IN (
      'gift_received',
      'admin_adjustment',
      'payout'
    )),
  direction VARCHAR(10) NOT NULL
    CHECK (direction IN ('credit', 'debit')),
  amount BIGINT NOT NULL CHECK (amount > 0),
  balance_after BIGINT NOT NULL CHECK (balance_after >= 0),
  related_user_id BIGINT REFERENCES users(id),
  description TEXT,
  idempotency_key VARCHAR(100) UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS diamond_transactions_user_idx
ON diamond_transactions(user_id, created_at DESC);

CREATE TABLE IF NOT EXISTS coin_transactions (
  id BIGSERIAL PRIMARY KEY,
  user_id BIGINT NOT NULL REFERENCES users(id),
  transaction_type VARCHAR(30) NOT NULL
    CHECK (transaction_type IN (
      'purchase',
      'gift_sent',
      'gift_received',
      'admin_adjustment',
      'refund'
    )),
  direction VARCHAR(10) NOT NULL
    CHECK (direction IN ('credit', 'debit')),
  amount BIGINT NOT NULL CHECK (amount > 0),
  balance_after BIGINT NOT NULL CHECK (balance_after >= 0),
  related_user_id BIGINT REFERENCES users(id),
  description TEXT,
  idempotency_key VARCHAR(100) UNIQUE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS coin_transactions_user_idx
ON coin_transactions(user_id, created_at DESC);

      CREATE INDEX IF NOT EXISTS users_person_key_hash_idx ON users(person_key_hash);
      CREATE INDEX IF NOT EXISTS users_phone_e164_idx ON users(phone_e164);

      CREATE TABLE IF NOT EXISTS user_devices (
        id BIGSERIAL PRIMARY KEY,
        user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        device_key_hash CHAR(64) NOT NULL,
        first_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
        UNIQUE(user_id, device_key_hash)
      );

      CREATE TABLE IF NOT EXISTS account_sessions (
        id BIGSERIAL PRIMARY KEY,
        user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        refresh_token_hash CHAR(64) NOT NULL UNIQUE,
        ip_key_hash CHAR(64),
        user_agent TEXT,
        expires_at TIMESTAMPTZ NOT NULL,
        revoked_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS account_sessions_user_id_idx ON account_sessions(user_id);

      CREATE TABLE IF NOT EXISTS phone_verification_codes (
        id BIGSERIAL PRIMARY KEY,
        phone_e164 VARCHAR(20) NOT NULL,
        code_hash CHAR(64) NOT NULL,
        expires_at TIMESTAMPTZ NOT NULL,
        verified_at TIMESTAMPTZ,
        attempts SMALLINT NOT NULL DEFAULT 0,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS phone_verification_phone_idx ON phone_verification_codes(phone_e164, created_at DESC);

      CREATE TABLE IF NOT EXISTS publisher_applications (
        id BIGSERIAL PRIMARY KEY,
        user_id BIGINT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
        status VARCHAR(20) NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'approved', 'rejected')),
        reviewed_at TIMESTAMPTZ,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
      CREATE INDEX IF NOT EXISTS publisher_applications_user_idx ON publisher_applications(user_id);

      CREATE TABLE IF NOT EXISTS publisher_ip_claims (
        id BIGSERIAL PRIMARY KEY,
        user_id BIGINT NOT NULL UNIQUE REFERENCES users(id) ON DELETE CASCADE,
        ip_key_hash CHAR(64) NOT NULL UNIQUE,
        created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      );
    `);
    await client.query('COMMIT');
    console.log('PostgreSQL bağlantısı başarılı; tablolar hazır.');
  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}



async function processGiftTransaction({
  senderId,
  receiverId,
  gift,
  requestId
}) {
  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    if (
      !gift ||
      !Number.isSafeInteger(gift.price) ||
      gift.price <= 0 ||
      !senderId ||
      !receiverId ||
      String(senderId) === String(receiverId) ||
      typeof requestId !== 'string' ||
      !/^[a-zA-Z0-9_-]{8,70}$/.test(requestId)
    ) {
      throw new Error('Geçersiz hediye işlemi.');
    }

    const transactionKey =
      `gift:${senderId}:${requestId}`;

    // Aynı işlem daha önce tamamlanmış mı?
    const existing = await client.query(
      `SELECT id, balance_after
       FROM coin_transactions
       WHERE idempotency_key = $1`,
      [transactionKey]
    );

    if (existing.rowCount > 0) {
      await client.query('COMMIT');

      return {
        success: true,
        duplicate: true
      };
    }

    // Gönderen ve alıcı hesaplarını kilitle
    const accounts = await client.query(
      `SELECT id, role, account_status
       FROM users
       WHERE id = ANY($1::bigint[])
       ORDER BY id
       FOR UPDATE`,
      [[String(senderId), String(receiverId)]]
    );

    if (accounts.rowCount !== 2) {
      throw new Error('Gönderen veya alıcı bulunamadı.');
    }

    const sender = accounts.rows.find(
      user => String(user.id) === String(senderId)
    );

    const receiver = accounts.rows.find(
      user => String(user.id) === String(receiverId)
    );

    if (
      !sender ||
      !receiver ||
      sender.account_status !== 'active' ||
      receiver.account_status !== 'active'
    ) {
      throw new Error('Hesaplardan biri aktif değil.');
    }

    // Coin bakiyesinden güvenli düşüm
    const debit = await client.query(
      `UPDATE users
       SET coins = coins - $1
       WHERE id = $2
       AND coins >= $1
       RETURNING coins`,
      [gift.price, senderId]
    );

    if (debit.rowCount === 0) {
      throw new Error('Yetersiz Coin bakiyesi.');
    }

    const senderBalance = debit.rows[0].coins;

    // Gönderenin Coin hareketini kaydet
    await client.query(
      `INSERT INTO coin_transactions
       (user_id, transaction_type, direction,
        amount, balance_after, related_user_id,
        description, idempotency_key)
       VALUES ($1, 'gift_sent', 'debit',
        $2, $3, $4, $5, $6)`,
      [
        senderId,
        gift.price,
        senderBalance,
        receiverId,
        `${gift.name} hediyesi gönderildi.`,
        transactionKey
      ]
    );

    let diamondBalance = null;
    let diamondAmount = 0;

    // Yalnızca yayıncılar Diamond kazanır
    if (receiver.role === 'publisher') {
      diamondAmount = Math.floor(gift.price * 0.50);

      const credit = await client.query(
        `UPDATE users
         SET diamonds = diamonds + $1
         WHERE id = $2
         RETURNING diamonds`,
        [diamondAmount, receiverId]
      );

      diamondBalance = credit.rows[0].diamonds;

      await client.query(
        `INSERT INTO diamond_transactions
         (user_id, transaction_type, direction,
          amount, balance_after, related_user_id,
          description, idempotency_key)
         VALUES ($1, 'gift_received', 'credit',
          $2, $3, $4, $5, $6)`,
        [
          receiverId,
          diamondAmount,
          diamondBalance,
          senderId,
          `${gift.name} hediyesinden kazanılan Diamond.`,
          transactionKey
        ]
      );
    }

    await client.query('COMMIT');

    return {
      success: true,
      duplicate: false,
      senderBalance,
      diamondAmount,
      diamondBalance
    };

  } catch (error) {
    await client.query('ROLLBACK');
    throw error;
  } finally {
    client.release();
  }
}


const registerLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 5,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: {
    error: 'Çok fazla kayıt denemesi yaptınız. Lütfen daha sonra tekrar deneyin.'
  }
});

// KULLANICI KAYIT SİSTEMİ
app.post('/auth/register', registerLimiter, async (req, res) => {
  try {
    const { username, displayName, password, avatar } = req.body || {};

    if (
      typeof username !== 'string' ||
      typeof displayName !== 'string' ||
      typeof password !== 'string'
    ) {
      return res.status(400).json({
        error: 'Kullanıcı adı, görünen ad ve şifre zorunludur.'
      });
    }

    const cleanUsername = username.trim().toLowerCase();
    const cleanDisplayName = displayName.trim();

    if (!/^[a-z0-9_]{3,30}$/.test(cleanUsername)) {
      return res.status(400).json({
        error: 'Kullanıcı adı 3-30 karakter olmalı; harf, rakam ve alt çizgi içermelidir.'
      });
    }

    if (cleanDisplayName.length < 2 || cleanDisplayName.length > 30) {
      return res.status(400).json({
        error: 'Görünen ad 2-30 karakter arasında olmalıdır.'
      });
    }

    if (
      password.length < 10 ||
      Buffer.byteLength(password, 'utf8') > 72
    ) {
      return res.status(400).json({
        error: 'Şifre en az 10 karakter olmalı ve en fazla 72 bayt uzunluğunda olmalıdır.'
      });
    }

    const cleanAvatar =
      typeof avatar === 'string' && avatar.length <= 100
        ? avatar
        : '😊';

    const passwordHash = await bcrypt.hash(password, 12);

    const result = await pool.query(
  `INSERT INTO users
    (username, display_name, avatar, password_hash, role, coins, diamonds)
   VALUES ($1, $2, $3, $4, 'user', 500, 0)
   RETURNING id, username, display_name AS "displayName", avatar, role, coins, diamonds, created_at`,
  [cleanUsername, cleanDisplayName, cleanAvatar, passwordHash]
);

    const user = result.rows[0];

    const token = jwt.sign(
      { sub: String(user.id) },
      process.env.JWT_SECRET,
      {
        expiresIn: '1h',
        issuer: 'viberoom'
      }
    );

    return res.status(201).json({
      message: 'Kayıt başarılı.',
      token,
      user
    });

  } catch (error) {
    if (error.code === '23505') {
      return res.status(409).json({
        error: 'Bu kullanıcı adı zaten kullanılıyor.'
      });
    }

    console.error('Kayıt hatası:', error.message);

    return res.status(500).json({
      error: 'Kayıt işlemi tamamlanamadı.'
    });
  }
});

// KULLANICI GİRİŞ SINIRLAMASI
const loginLimiter = rateLimit({
  windowMs: 15 * 60 * 1000,
  limit: 10,
  standardHeaders: 'draft-8',
  legacyHeaders: false,
  message: {
    error: 'Çok fazla giriş denemesi yaptınız. Lütfen daha sonra tekrar deneyin.'
  }
});

// KULLANICI GİRİŞ SİSTEMİ
app.post('/auth/login', loginLimiter, async (req, res) => {
  try {
    const { username, password } = req.body || {};

    if (
      typeof username !== 'string' ||
      typeof password !== 'string' ||
      !username.trim() ||
      !password ||
      Buffer.byteLength(password, 'utf8') > 72
    ) {
      return res.status(400).json({
        error: 'Geçerli kullanıcı adı ve şifre giriniz.'
      });
    }

    const cleanUsername = username.trim().toLowerCase();

   const result = await pool.query(
  `SELECT id, username, display_name, avatar,
          password_hash, role, account_status, coins, diamonds
   FROM users
   WHERE username = $1
   LIMIT 1`,
  [cleanUsername]
);

    const user = result.rows[0];

    // Kullanıcı adı ve şifre hatalarında aynı mesajı ver.
    if (!user || !user.password_hash) {
      return res.status(401).json({
        error: 'Kullanıcı adı veya şifre hatalı.'
      });
    }

    const passwordMatches = await bcrypt.compare(
      password,
      user.password_hash
    );

    if (!passwordMatches) {
      return res.status(401).json({
        error: 'Kullanıcı adı veya şifre hatalı.'
      });
    }

    if (user.account_status !== 'active') {
      return res.status(403).json({
        error: 'Hesabınız şu anda kullanılamıyor.'
      });
    }

    const token = jwt.sign(
      { sub: String(user.id) },
      process.env.JWT_SECRET,
      {
        expiresIn: '1h',
        issuer: 'viberoom'
      }
    );

    return res.json({
      message: 'Giriş başarılı.',
      token,
    user: {
  id: user.id,
  username: user.username,
  displayName: user.display_name,
  avatar: user.avatar,
  role: user.role,
  coins: user.coins,
  diamonds: user.diamonds
}
    });

  } catch (error) {
    console.error('Giriş hatası:', error.message);

    return res.status(500).json({
      error: 'Giriş işlemi tamamlanamadı.'
    });
  }
});


// JWT KİMLİK DOĞRULAMA
function authenticateToken(req, res, next) {
  const authHeader = req.headers.authorization;
  const token = authHeader && authHeader.split(' ')[1];

  if (!token) {
    return res.status(401).json({
      error: 'Giriş yapmanız gerekiyor.'
    });
  }

  jwt.verify(token, process.env.JWT_SECRET, (err, user) => {
    if (err) {
      return res.status(403).json({
        error: 'Geçersiz veya süresi dolmuş oturum.'
      });
    }

    req.user = user;
    next();
  });
}
// KULLANICI ROLÜ VE YETKİ KONTROLÜ
function requireRole(...allowedRoles) {
  return async (req, res, next) => {
    try {
     const result = await pool.query(
  `SELECT id, username, display_name, avatar, role,
          account_status, coins, diamonds
   FROM users
   WHERE id = $1`,
  [req.user.sub]
);

      if (result.rows.length === 0) {
        return res.status(401).json({
          error: 'Kullanıcı bulunamadı.'
        });
      }

      const user = result.rows[0];

      if (user.account_status !== 'active') {
        return res.status(403).json({
          error: 'Hesabınız aktif değil.'
        });
      }

      if (!allowedRoles.includes(user.role)) {
        return res.status(403).json({
          error: 'Bu işlem için yetkiniz bulunmuyor.'
        });
      }

         req.account = user;
      next();
    } catch (error) {
      console.error('Rol kontrol hatası:', error);

      return res.status(500).json({
        error: 'Yetki kontrolü sırasında sunucu hatası.'
      });
    }
  };
}

// GİRİŞ YAPAN KULLANICI BİLGİSİ
app.get('/auth/me', authenticateToken, async (req, res) => {
  try {
    const result = await pool.query(
      `SELECT
         id,
         username,
         display_name AS "displayName",
         avatar,
         role,
         account_status AS "accountStatus",
         coins,
         diamonds
       FROM users
       WHERE id = $1`,
      [req.user.sub]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        error: 'Kullanıcı bulunamadı.'
      });
    }

    const user = result.rows[0];

    if (user.accountStatus !== 'active') {
      return res.status(403).json({
        error: 'Hesabınız aktif değil.'
      });
    }

    return res.json({
      message: 'Oturum doğrulandı.',
      user
    });
  } catch (error) {
    console.error('Kullanıcı doğrulama hatası:', error);

    return res.status(500).json({
      error: 'Sunucu hatası.'
    });
  }
});
// YÖNETİCİ ERİŞİM TESTİ
app.get(
  '/admin/test',
  authenticateToken,
  requireRole('admin'),
  (req, res) => {
    res.json({
      message: 'Yönetici erişimi başarılı.',
      user: req.account
    });
  }
);

 // YÖNETİCİ - YAYINCI BAŞVURULARINI LİSTELE
app.get(
  '/admin/publisher-applications',
  authenticateToken,
  requireRole('admin'),
  async (req, res) => {
    try {
      const result = await pool.query(
        `SELECT
           pa.id,
           pa.user_id,
           u.username,
           u.display_name,
           pa.status,
           pa.created_at
         FROM publisher_applications pa
         JOIN users u ON u.id = pa.user_id
         ORDER BY pa.created_at DESC`
      );
            res.json({
        applications: result.rows
      });

    } catch (error) {
      console.error('Başvuru listeleme hatası:', error);

      res.status(500).json({
        error: 'Başvurular getirilemedi.'
      });
    }
  }
);
// YAYINCI BAŞVURUSUNU ONAYLA
app.post(
  '/admin/publisher-applications/:id/approve',
  authenticateToken,
  requireRole('admin'),
  async (req, res) => {
    const applicationId = Number(req.params.id);

    if (!Number.isInteger(applicationId) || applicationId <= 0) {
      return res.status(400).json({
        error: 'Geçersiz başvuru numarası.'
      });
    }

    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const application = await client.query(
        `SELECT id, user_id, status
         FROM publisher_applications
         WHERE id = $1
         FOR UPDATE`,
        [applicationId]
      );

      if (application.rowCount === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({
          error: 'Başvuru bulunamadı.'
        });
      }

      if (application.rows[0].status !== 'pending') {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: 'Bu başvuru daha önce değerlendirilmiş.'
        });
      }

      await client.query(
        `UPDATE publisher_applications
         SET status = 'approved', reviewed_at = NOW()
         WHERE id = $1`,
        [applicationId]
      );

      await client.query(
        `UPDATE users
         SET role = 'publisher'
         WHERE id = $1 AND role = 'user'`,
        [application.rows[0].user_id]
      );

      await client.query('COMMIT');

      res.json({
        message: 'Yayıncı başvurusu onaylandı.',
        applicationId,
        role: 'publisher'
      });

    } catch (error) {
      await client.query('ROLLBACK');
      console.error('Başvuru onaylama hatası:', error);

      res.status(500).json({
        error: 'Başvuru onaylanamadı.'
      });

    } finally {
      client.release();
    }
  }
);

 // YONETICI - YAYINCI BASVURUSUNU REDDET
app.post(
  '/admin/publisher-applications/:id/reject',
  authenticateToken,
  requireRole('admin'),
  async (req, res) => {
    const applicationId = Number(req.params.id);

    if (!Number.isInteger(applicationId) || applicationId <= 0) {
      return res.status(400).json({
        error: 'Gecersiz basvuru numarasi.'
      });
    }

    const client = await pool.connect();

    try {
      await client.query('BEGIN');

      const application = await client.query(
        `SELECT id, status
         FROM publisher_applications
         WHERE id = $1
         FOR UPDATE`,
        [applicationId]
      );

      if (application.rowCount === 0) {
        await client.query('ROLLBACK');
        return res.status(404).json({
          error: 'Basvuru bulunamadi.'
        });
      }

      if (application.rows[0].status !== 'pending') {
        await client.query('ROLLBACK');
        return res.status(409).json({
          error: 'Bu basvuru daha once degerlendirilmis.'
        });
      }

      await client.query(
        `UPDATE publisher_applications
         SET status = 'rejected', reviewed_at = NOW()
         WHERE id = $1`,
        [applicationId]
      );

      await client.query('COMMIT');

      res.json({
        message: 'Yayinci basvurusu reddedildi.',
        applicationId,
        status: 'rejected'
      });

    } catch (error) {
      await client.query('ROLLBACK');
      console.error('Basvuru reddetme hatasi:', error);

      res.status(500).json({
        error: 'Basvuru reddedilemedi.'
      });

    } finally {
      client.release();
    }
  }
);

// YAYINCI BAŞVURU SİSTEMİ
app.post(
  '/publisher/apply',
  authenticateToken,
  requireRole('user'),
  async (req, res) => {
    try {
      const existing = await pool.query(
        `SELECT id, status
         FROM publisher_applications
         WHERE user_id = $1
         AND status IN ('pending', 'approved')
         LIMIT 1`,
        [req.account.id]
      );

      if (existing.rows.length > 0) {
        return res.status(409).json({
          error: existing.rows[0].status === 'pending'
            ? 'Başvurunuz zaten incelemede.'
            : 'Yayıncı başvurunuz zaten onaylanmış.'
        });
      }

      const result = await pool.query(
        `INSERT INTO publisher_applications (user_id, status)
         VALUES ($1, 'pending')
         RETURNING id, status, created_at`,
        [req.account.id]
      );

      return res.status(201).json({
        message: 'Yayıncı başvurunuz alındı.',
        application: result.rows[0]
      });

    } catch (error) {
      console.error('Yayıncı başvuru hatası:', error);

      return res.status(500).json({
        error: 'Başvuru sırasında sunucu hatası.'
      });
    }
  }
);

// ANA SAYFA
app.get('/', (_req, res) => {
  res.json({ app: 'VibeRoom Backend', status: 'running' });
});

// VERİTABANI SAĞLIK KONTROLÜ
app.get('/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', database: 'connected' });
  } catch (error) {
    console.error('Health database check failed:', error.message);
    res.status(503).json({
      status: 'degraded',
      database: 'disconnected'
    });
  }
});

// HEDIYE KATALOGU API
app.get('/gifts', (_req, res) => {
  res.json({
    gifts: Object.values(GIFT_CATALOG)
  });
});

// LIVEKIT TOKEN
app.post('/livekit/token', async (req, res) => {
  try {
    const roomName = String(req.body.roomName || '').trim();
    const participantName = String(req.body.participantName || '').trim();

    if (!roomName || !participantName) {
      return res.status(400).json({
        error: 'Oda adı ve kullanıcı adı gerekli.'
      });
    }

    const apiKey = process.env.LIVEKIT_API_KEY;
    const apiSecret = process.env.LIVEKIT_API_SECRET;

    if (!apiKey || !apiSecret) {
      return res.status(500).json({
        error: 'LiveKit sunucu anahtarları yapılandırılmamış.'
      });
    }

    const token = new AccessToken(apiKey, apiSecret, {
      identity: participantName,
      ttl: '1h'
    });

    token.addGrant({
      roomJoin: true,
      room: roomName,
      canPublish: true,
      canSubscribe: true
    });

    return res.json({ token: await token.toJwt() });

  } catch (error) {
    console.error('LiveKit token hatası:', error);
    return res.status(500).json({
      error: 'Token oluşturulamadı.'
    });
  }
});


// Bu endpoint mevcut istemci uyumluluğu için korunmuştur.
// Üretim hesabı kimlik doğrulaması eklenmeden yayıncı yetkisi verilmemelidir.


function mapCustomRoom(row) {
  return {
    id: String(row.id),
    name: row.name,
    emoji: row.emoji,
    color: row.color,
    description: row.description,
    category: row.category,
    privacy: row.privacy,
    owner: row.owner,
    ownerUsername: row.ownerUsername,
    isCustom: true,
    seatCount: row.seatCount,
    themeColor: row.themeColor,
    roomBackgroundImage: row.roomBackgroundImage,
    effectsEnabled: row.effectsEnabled,
    music: row.music,
  };
}

// Ortak oda listesi
app.get('/rooms', authenticateToken, async (req, res) => {
  try {
    const result = await pool.query(`
      SELECT
        r.id,
        r.name,
        r.description,
        r.category,
        r.privacy,
        r.seat_count AS "seatCount",
        r.theme_color AS "themeColor",
        r.room_background_image AS "roomBackgroundImage",
        r.effects_enabled AS "effectsEnabled",
        r.music,
        u.display_name AS owner,
        u.username AS "ownerUsername"
      FROM custom_rooms r
      JOIN users u ON u.id = r.owner_id
   WHERE r.is_active = TRUE
  AND (
    r.privacy = 'public'
    OR r.owner_id = $1
  )
ORDER BY r.created_at DESC
`, [req.user.sub]);cd

    const resultRooms = result.rows
  .map(row => {
    const userCount =
      rooms.get(String(row.id))?.users.size || 0;

    return {
      ...mapCustomRoom({
        ...row,
        emoji: row.privacy === 'private' ? '🔒' : '💬',
        color: '#7545B8',
      }),
      userCount,
      ownerId: String(row.ownerId),
    };
  })
  .filter(room =>
    room.userCount > 0 ||
    room.ownerId === String(req.user.sub)
  );

    res.json({ rooms: resultRooms });
  } catch (error) {
    console.error('Oda listesi hatası:', error);
    res.status(500).json({ error: 'Odalar yüklenemedi.' });
  }
});

// Yeni oda oluştur
app.post('/rooms', authenticateToken, async (req, res) => {
  try {
    const {
      name,
      description,
      category,
      privacy,
      pin,
      seatCount,
      themeColor,
      roomBackgroundImage,
      effectsEnabled,
      music,
      emoji,
      color,
    } = req.body || {};

    const cleanName = String(name || '').trim();
    const cleanPrivacy = String(privacy || 'public');

    if (!cleanName || cleanName.length > 60) {
      return res.status(400).json({
        error: 'Oda adı 1-60 karakter arasında olmalıdır.',
      });
    }

    if (!['public', 'private', 'hidden'].includes(cleanPrivacy)) {
      return res.status(400).json({
        error: 'Geçersiz oda gizlilik türü.',
      });
    }

    if (
      cleanPrivacy !== 'public' &&
      (!/^\d{4,8}$/.test(String(pin || '')))
    ) {
      return res.status(400).json({
        error: 'Özel ve gizli odalar için 4-8 haneli PIN gereklidir.',
      });
    }

    const pinHash =
      cleanPrivacy === 'public'
        ? null
        : await bcrypt.hash(String(pin), 12);

    const result = await pool.query(
      `INSERT INTO custom_rooms (
        owner_id,
        name,
        description,
        category,
        privacy,
        pin_hash,
        seat_count,
        theme_color,
        room_background_image,
        effects_enabled,
        music
      )
      VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
      RETURNING id`,
      [
        req.user.sub,
        cleanName,
        String(description || '').trim(),
        String(category || 'Sohbet'),
        cleanPrivacy,
        pinHash,
        Math.max(1, Math.min(20, Number(seatCount) || 4)),
        String(themeColor || '#241631'),
        roomBackgroundImage || null,
        effectsEnabled !== false,
        music ? JSON.stringify(music) : null,
      ]
    );

    const roomId = String(result.rows[0].id);

    const roomResult = await pool.query(
      `SELECT
        r.id,
        r.name,
        r.description,
        r.category,
        r.privacy,
        r.seat_count AS "seatCount",
        r.theme_color AS "themeColor",
        r.room_background_image AS "roomBackgroundImage",
        r.effects_enabled AS "effectsEnabled",
        r.music,
        u.display_name AS owner,
        u.username AS "ownerUsername"
      FROM custom_rooms r
      JOIN users u ON u.id = r.owner_id
      WHERE r.id = $1`,
      [roomId]
    );

    const room = mapCustomRoom({
      ...roomResult.rows[0],
      emoji: emoji || (cleanPrivacy === 'private' ? '🔒' : '💬'),
      color: color || '#7545B8',
    });

    io.emit('rooms:updated');

    res.status(201).json({ room });
  } catch (error) {
    console.error('Oda oluşturma hatası:', error);
    res.status(500).json({
      error: 'Oda oluşturulamadı.',
    });
  }
});

// Oda sil
app.delete('/rooms/:id', authenticateToken, async (req, res) => {
  try {
    const result = await pool.query(
      `UPDATE custom_rooms
       SET is_active = FALSE, updated_at = NOW()
       WHERE id = $1
         AND owner_id = $2
         AND is_active = TRUE
       RETURNING id`,
      [req.params.id, req.user.sub]
    );

    if (result.rows.length === 0) {
      return res.status(404).json({
        error: 'Oda bulunamadı veya silme yetkiniz yok.',
      });
    }

    const roomId = String(result.rows[0].id);

    io.in(roomId).emit('room:closed', { roomId });
    io.emit('rooms:updated');

    res.json({ success: true, roomId });
  } catch (error) {
    console.error('Oda silme hatası:', error);
    res.status(500).json({
      error: 'Oda silinemedi.',
    });
  }
});


// SOCKET.IO JWT KİMLİK DOĞRULAMA
io.use(async (socket, next) => {
  try {
    const token = socket.handshake.auth?.token;

    if (!token) {
      return next(new Error('Oturum tokenı bulunamadı.'));
    }

    const decoded = jwt.verify(
      token,
      process.env.JWT_SECRET,
      { issuer: 'viberoom' }
    );

    const result = await pool.query(
      `SELECT id, username, display_name, avatar, role, account_status
       FROM users
       WHERE id = $1`,
      [decoded.sub]
    );

    if (result.rows.length === 0) {
      return next(new Error('Kullanıcı bulunamadı.'));
    }

    const user = result.rows[0];

    if (user.account_status !== 'active') {
      return next(new Error('Hesabınız aktif değil.'));
    }

    socket.data.authUser = user;

    next();
  } catch (error) {
    console.log('Socket JWT doğrulama hatası:', error.message);
    next(new Error('Geçersiz veya süresi dolmuş oturum.'));
  }
});

io.on('connection', (socket) => {
  console.log('Kullanıcı bağlandı:', socket.id);

socket.on('room:join', (payload = {}) => {
  // Kullanıcının kimliği JWT doğrulamasından gelir
  const authUser = socket.data.authUser;

  if (!authUser) return;

  const roomId = String(payload.roomId || '').trim();

  if (!roomId) return;

  if (socket.data.roomId) {
    leaveRoom(socket);
  }

  const normalizedRoomId = roomId;
  const room = getRoom(normalizedRoomId);

  // Kullanıcı bilgileri PostgreSQL'den alınır
  const username = authUser.username;

  const userData = {
    socketId: socket.id,
    userId: String(authUser.id),
    username: authUser.username,
    displayName: authUser.display_name,
    avatar: authUser.avatar || '😊',
    micOn: false
  };

  room.users.set(socket.id, userData);

  socket.data.roomId = normalizedRoomId;
  socket.data.username = username;

  socket.join(normalizedRoomId);

  socket.emit('room:joined', {
    roomId: normalizedRoomId,
    users: Array.from(room.users.values())
  });

  socket.to(normalizedRoomId).emit('room:userJoined', userData);

 io.to(normalizedRoomId).emit('room:count', {
  count: room.users.size
});

// Oda aktif oldu; diğer cihazların listesini yenile.
io.emit('rooms:updated');

});
  socket.on('chat:send', (payload = {}) => {
    const roomId = socket.data.roomId;
    if (!roomId || typeof payload.text !== 'string') return;
    const messageText = payload.text.trim().slice(0, 200);
    if (!messageText) return;
    io.to(roomId).emit('chat:message', {
      id: `${Date.now()}-${socket.id}`,
      username: socket.data.username,
      text: messageText,
      createdAt: new Date().toISOString()
    });
  });

  socket.on('mic:toggle', (payload = {}) => {
    const roomId = socket.data.roomId;
    if (!roomId) return;
    const user = rooms.get(roomId)?.users.get(socket.id);
    if (!user) return;
    user.micOn = Boolean(payload.enabled);
    io.to(roomId).emit('mic:updated', { username: user.username, enabled: user.micOn });
  });

  socket.on('gift:send', async (payload = {}) => {
  try {
    const roomId = socket.data.roomId;
    const authUser = socket.data.authUser;

    if (!roomId || !authUser) return;

    const room = rooms.get(roomId);
    if (!room) return;

    const giftId = String(payload.giftId || '');
    const gift = GIFT_CATALOG[giftId];

    if (!gift) {
      socket.emit('gift:error', {
        message: 'Geçersiz hediye.'
      });
      return;
    }

    const receiverUsername =
      typeof payload.receiver === 'string'
        ? payload.receiver.trim().replace(/^@/, '')
        : '';

    const receiver = [...room.users.values()].find(
      user => user.username === receiverUsername
    );

    if (!receiver || !receiver.userId) {
      socket.emit('gift:error', {
        message: 'Hediye alıcısı odada bulunamadı.'
      });
      return;
    }

    if (String(receiver.userId) === String(authUser.id)) {
      socket.emit('gift:error', {
        message: 'Kendinize hediye gönderemezsiniz.'
      });
      return;
    }

    const result = await processGiftTransaction({
      senderId: authUser.id,
      receiverId: receiver.userId,
      gift,
      requestId: payload.requestId
    });

    if (result.duplicate) {
      socket.emit('gift:result', {
  success: true,
  duplicate: true,
  requestId: payload.requestId
});
      return;
    }

    socket.emit('gift:result', {
  success: true,
  balance: result.senderBalance,
  diamondAmount: result.diamondAmount,
  requestId: payload.requestId
});

    io.to(roomId).emit('gift:show', {
      giftId: gift.id,
      giftName: gift.name,
      price: gift.price,
      sender: authUser.username,
      receiver: receiver.username,
      diamondAmount: result.diamondAmount,
      createdAt: new Date().toISOString()
    });

  } catch (error) {
    console.error('Hediye gönderme hatası:', error.message);

    socket.emit('gift:error', {
      message: error.message === 'Yetersiz Coin bakiyesi.'
        ? error.message
        : 'Hediye gönderilemedi. Lütfen tekrar deneyin.'
    });
  }
});


  socket.on('room:leave', () => leaveRoom(socket));
  socket.on('disconnect', () => {
    leaveRoom(socket);
    console.log('Kullanıcı ayrıldı:', socket.id);
  });
});


function leaveRoom(socket) {
  const roomId = socket.data.roomId;
  if (!roomId) return;

  const room = rooms.get(roomId);

  if (room) {
    const user = room.users.get(socket.id);

    room.users.delete(socket.id);

    socket.to(roomId).emit('room:userLeft', {
      username: user?.username,
    });

    io.to(roomId).emit('room:count', {
      count: room.users.size,
    });

    if (room.users.size === 0) {
      rooms.delete(roomId);
    }
  }

  socket.leave(roomId);
  socket.data.roomId = null;

  // Diğer cihazlara oda listesini yenilemelerini bildir.
  io.emit('rooms:updated');
}


async function start() {
  await initializeDatabase();
  server.listen(PORT, '0.0.0.0', () => {
    console.log(`VibeRoom sunucusu ${PORT} portunda çalışıyor.`);
  });
}

start().catch((error) => {
  console.error('VibeRoom başlatılamadı:', error);
  process.exit(1);
});

process.on('SIGTERM', async () => {
  await pool.end();
  server.close(() => process.exit(0));
});
