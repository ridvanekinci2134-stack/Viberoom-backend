
require('dotenv').config();

const express = require('express');
const http = require('http');
const cors = require('cors');
const { Server } = require('socket.io');
const { AccessToken } = require('livekit-server-sdk');

const PORT = Number(process.env.PORT || 3000);

const app = express();
const server = http.createServer(app);

app.use(cors());
app.use(express.json());

const io = new Server(server, {
  cors: {
    origin: '*',
    methods: ['GET', 'POST']
  }
});

const rooms = new Map();

function getRoom(roomId) {
  if (!rooms.has(roomId)) {
    rooms.set(roomId, {
      users: new Map()
    });
  }

  return rooms.get(roomId);
}

app.get('/', (req, res) => {
  res.json({
    app: 'VibeRoom Backend',
    status: 'running'
  });
});

app.get('/health', (req, res) => {
  res.json({ status: 'ok' });
});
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

    return res.json({
      token: await token.toJwt()
    });
  } catch (error) {
    console.error('LiveKit token hatası:', error);

    return res.status(500).json({
      error: 'Token oluşturulamadı.'
    });
  }
});

app.get('/rooms', (req, res) => {
  const result = [];

  for (const [roomId, room] of rooms.entries()) {
    result.push({
      roomId,
      userCount: room.users.size
    });
  }

  res.json(result);
});

io.on('connection', (socket) => {
  console.log('Kullanıcı bağlandı:', socket.id);

  socket.on('room:join', ({ roomId, user }) => {
    if (!roomId || !user || !user.username) return;

    if (socket.data.roomId) {
      socket.leave(socket.data.roomId);
    }

    const room = getRoom(String(roomId));
    const username = String(user.username).slice(0, 30);

    const userData = {
      socketId: socket.id,
      username,
      displayName: String(user.displayName || username).slice(0, 30),
      avatar: String(user.avatar || '😊'),
      micOn: false
    };

    room.users.set(socket.id, userData);
    socket.data.roomId = String(roomId);
    socket.data.username = username;
    socket.join(String(roomId));

    socket.emit('room:joined', {
      roomId: String(roomId),
      users: Array.from(room.users.values())
    });

    socket.to(String(roomId)).emit('room:userJoined', userData);

    io.to(String(roomId)).emit('room:count', {
      count: room.users.size
    });
  });

  socket.on('chat:send', ({ text }) => {
    const roomId = socket.data.roomId;

    if (!roomId || typeof text !== 'string') return;

    const messageText = text.trim().slice(0, 200);
    if (!messageText) return;

    io.to(roomId).emit('chat:message', {
      id: `${Date.now()}-${socket.id}`,
      username: socket.data.username,
      text: messageText,
      createdAt: new Date().toISOString()
    });
  });

  socket.on('mic:toggle', ({ enabled }) => {
    const roomId = socket.data.roomId;
    if (!roomId) return;

    const room = rooms.get(roomId);
    const user = room?.users.get(socket.id);
    if (!user) return;

    user.micOn = Boolean(enabled);

    io.to(roomId).emit('mic:updated', {
      username: user.username,
      enabled: user.micOn
    });
  });

  socket.on('gift:send', ({ giftId, giftName, receiver }) => {
    const roomId = socket.data.roomId;
    if (!roomId) return;

    const gift = {
      giftId: String(giftId || '').slice(0, 40),
      giftName: String(giftName || 'Hediye').slice(0, 40),
      sender: socket.data.username,
      receiver: String(receiver || '').slice(0, 30),
      createdAt: new Date().toISOString()
    };

    // Hediye sohbet mesajına eklenmez.
    // Yalnızca odadaki kullanıcılara animasyon olayı gönderilir.
    io.to(roomId).emit('gift:show', gift);
  });

  socket.on('room:leave', () => {
    leaveRoom(socket);
  });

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
      username: user?.username
    });

    io.to(roomId).emit('room:count', {
      count: room.users.size
    });

    if (room.users.size === 0) {
      rooms.delete(roomId);
    }
  }

  socket.leave(roomId);
  socket.data.roomId = null;
}

server.listen(PORT, '0.0.0.0', () => {
  console.log(`VibeRoom sunucusu ${PORT} portunda çalışıyor.`);
});
