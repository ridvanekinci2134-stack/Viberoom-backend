require('dotenv').config();

const express = require('express');
const http = require('http');
const cors = require('cors');
const { Pool } = require('pg');
const { Server } = require('socket.io');
const { AccessToken } = require('livekit-server-sdk');

const PORT = Number(process.env.PORT || 3000);
if (!process.env.DATABASE_URL) {
  throw new Error('DATABASE_URL ortam değişkeni tanımlı değil.');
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

app.get('/', (_req, res) => {
  res.json({ app: 'VibeRoom Backend', status: 'running' });
});

app.get('/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ status: 'ok', database: 'connected' });
  } catch (error) {
    console.error('Health database check failed:', error.message);
    res.status(503).json({ status: 'degraded', database: 'disconnected' });
  }
});

// Bu endpoint mevcut istemci uyumluluğu için korunmuştur.
// Üretim hesabı kimlik doğrulaması eklenmeden yayıncı yetkisi verilmemelidir.
app.post('/livekit/token', async (req, res) => {
  try {
    const roomName = String(req.body.roomName || '').trim();
    const participantName = String(req.body.participantName || '').trim();
    if (!roomName || !participantName) {
      return res.status(400).json({ error: 'Oda adı ve kullanıcı adı gerekli.' });
    }
    const apiKey = process.env.LIVEKIT_API_KEY;
    const apiSecret = process.env.LIVEKIT_API_SECRET;
    if (!apiKey || !apiSecret) {
      return res.status(500).json({ error: 'LiveKit sunucu anahtarları yapılandırılmamış.' });
    }
    const token = new AccessToken(apiKey, apiSecret, { identity: participantName, ttl: '1h' });
    token.addGrant({ roomJoin: true, room: roomName, canPublish: true, canSubscribe: true });
    return res.json({ token: await token.toJwt() });
  } catch (error) {
    console.error('LiveKit token hatası:', error);
    return res.status(500).json({ error: 'Token oluşturulamadı.' });
  }
});

app.get('/rooms', (_req, res) => {
  const result = [];
  for (const [roomId, room] of rooms.entries()) result.push({ roomId, userCount: room.users.size });
  res.json(result);
});

io.on('connection', (socket) => {
  console.log('Kullanıcı bağlandı:', socket.id);

  socket.on('room:join', (payload = {}) => {
    const { roomId, user } = payload;
    if (!roomId || !user || !user.username) return;
    if (socket.data.roomId) leaveRoom(socket);
    const normalizedRoomId = String(roomId);
    const room = getRoom(normalizedRoomId);
    const username = String(user.username).slice(0, 30);
    const userData = {
      socketId: socket.id,
      username,
      displayName: String(user.displayName || username).slice(0, 30),
      avatar: String(user.avatar || '😊'),
      micOn: false
    };
    room.users.set(socket.id, userData);
    socket.data.roomId = normalizedRoomId;
    socket.data.username = username;
    socket.join(normalizedRoomId);
    socket.emit('room:joined', { roomId: normalizedRoomId, users: Array.from(room.users.values()) });
    socket.to(normalizedRoomId).emit('room:userJoined', userData);
    io.to(normalizedRoomId).emit('room:count', { count: room.users.size });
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

  socket.on('gift:send', (payload = {}) => {
    const roomId = socket.data.roomId;
    if (!roomId) return;
    io.to(roomId).emit('gift:show', {
      giftId: String(payload.giftId || '').slice(0, 40),
      giftName: String(payload.giftName || 'Hediye').slice(0, 40),
      sender: socket.data.username,
      receiver: String(payload.receiver || '').slice(0, 30),
      createdAt: new Date().toISOString()
    });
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
    socket.to(roomId).emit('room:userLeft', { username: user?.username });
    io.to(roomId).emit('room:count', { count: room.users.size });
    if (room.users.size === 0) rooms.delete(roomId);
  }
  socket.leave(roomId);
  socket.data.roomId = null;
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
