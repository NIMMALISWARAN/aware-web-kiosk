const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const app = express();
const PORT = process.env.PORT || 5000;
const DB_FILE = path.join(__dirname, 'database.json');

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

function readDB() {
  if (!fs.existsSync(DB_FILE)) {
    const initial = { users: [], activeKiosks: {} };
    fs.writeFileSync(DB_FILE, JSON.stringify(initial, null, 2));
    return initial;
  }
  return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
}

function writeDB(data) {
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
}

function hashPassword(password) {
  return crypto.createHash('sha256').update(String(password)).digest('hex');
}

// 1. Register New User & Optionally Bind Kiosk
app.post('/api/auth/register', (req, res) => {
  const { name, email, password, kioskId = null } = req.body || {};
  if (!name || !email || !password) {
    return res.status(400).json({ error: 'Name, email, and password are required.' });
  }

  const db = readDB();
  const normalizedEmail = email.trim().toLowerCase();

  if (db.users.find((u) => u.email === normalizedEmail)) {
    return res.status(409).json({ error: 'Email already registered. Please log in.' });
  }

  const newUser = {
    id: crypto.randomUUID(),
    name: name.trim(),
    email: normalizedEmail,
    passwordHash: hashPassword(password),
    points: 0,
    plasticCount: 0,
    aluminiumCount: 0,
    history: [],
    createdAt: new Date().toISOString(),
  };

  db.users.push(newUser);

  if (kioskId) {
    db.activeKiosks[kioskId] = {
      userId: newUser.id,
      userName: newUser.name,
      connectedAt: new Date().toISOString(),
    };
    console.log(`[REGISTER] ${newUser.name} (${newUser.email}) bound to ${kioskId}`);
  } else {
    console.log(`[REGISTER] ${newUser.name} (${newUser.email}) registered remotely`);
  }

  writeDB(db);

  const { passwordHash, ...safeUser } = newUser;
  res.json({ success: true, user: safeUser, kioskId });
});

// 2. Login Existing User & Optionally Bind Kiosk
app.post('/api/auth/login', (req, res) => {
  const { email, password, kioskId = null } = req.body || {};
  if (!email || !password) {
    return res.status(400).json({ error: 'Email and password are required.' });
  }

  const db = readDB();
  const normalizedEmail = email.trim().toLowerCase();
  const user = db.users.find(
    (u) => u.email === normalizedEmail && u.passwordHash === hashPassword(password)
  );

  if (!user) {
    return res.status(401).json({ error: 'Invalid email or password.' });
  }

  if (kioskId) {
    db.activeKiosks[kioskId] = {
      userId: user.id,
      userName: user.name,
      connectedAt: new Date().toISOString(),
    };
    console.log(`[LOGIN] ${user.name} bound to ${kioskId}`);
  } else {
    console.log(`[LOGIN] ${user.name} logged in remotely`);
  }

  writeDB(db);

  const { passwordHash, ...safeUser } = user;
  res.json({ success: true, user: safeUser, kioskId });
});

// 3. Get Live User Profile & Kiosk Connection Status
app.get('/api/user/:id', (req, res) => {
  const db = readDB();
  const user = db.users.find((u) => u.id === req.params.id);
  if (!user) {
    return res.status(404).json({ error: 'User not found.' });
  }

  const kioskId = req.query.kioskId || null;
  const activeSession = kioskId ? db.activeKiosks[kioskId] : null;
  const isConnectedToThisKiosk = Boolean(activeSession && activeSession.userId === user.id);

  const { passwordHash, ...safeUser } = user;
  res.json({
    user: safeUser,
    kioskId,
    kioskConnected: isConnectedToThisKiosk,
  });
});

// 4. Release Kiosk Session on Logout
app.post('/api/kiosk/disconnect', (req, res) => {
  const { userId, kioskId = null } = req.body || {};
  const db = readDB();
  if (kioskId && db.activeKiosks[kioskId]?.userId === userId) {
    delete db.activeKiosks[kioskId];
    writeDB(db);
    console.log(`[KIOSK] User ${userId} disconnected from ${kioskId}`);
  }
  res.json({ success: true });
});

// 5. Receive Classification Event from main-2.py (OR Web Simulator)
app.post('/api/kiosk/recycle', (req, res) => {
  const { material, kioskId = 'KIOSK-01', weight } = req.body || {};
  const normalizedMaterial = String(material || '').toUpperCase();

  if (!['PLASTIC', 'ALUMINIUM'].includes(normalizedMaterial)) {
    return res.status(400).json({ error: 'Invalid material type.' });
  }

  const db = readDB();
  const session = db.activeKiosks[kioskId];

  if (!session) {
    console.log(`[RECYCLE IGNORED] Received ${normalizedMaterial}, no user logged into ${kioskId}.`);
    return res.status(409).json({
      success: false,
      error: `No active user session on ${kioskId}. Scan QR and log in first.`,
    });
  }

  const user = db.users.find((u) => u.id === session.userId);
  if (!user) {
    return res.status(404).json({ error: 'Session user not found.' });
  }

  const parsedWeight = Number(weight);
  const weightGrams =
    Number.isFinite(parsedWeight) && parsedWeight > 0
      ? Number(parsedWeight.toFixed(1))
      : normalizedMaterial === 'ALUMINIUM'
      ? 14.0
      : 18.0;

  const pointsEarned =
    normalizedMaterial === 'ALUMINIUM'
      ? Math.max(10, Math.round(weightGrams * 0.75))
      : Math.max(5, Math.round(weightGrams * 0.30));

  user.points += pointsEarned;
  if (normalizedMaterial === 'PLASTIC') user.plasticCount += 1;
  if (normalizedMaterial === 'ALUMINIUM') user.aluminiumCount += 1;

  const entry = {
    id: Date.now(),
    kioskId,
    material: normalizedMaterial,
    weight: weightGrams,
    pointsEarned,
    timestamp: new Date().toISOString(),
  };
  user.history.unshift(entry);
  if (user.history.length > 20) user.history.pop();

  writeDB(db);

  console.log(
    `[RECYCLE] ${user.name} recycled ${normalizedMaterial} (${weightGrams} g, +${pointsEarned} pts) -> Total: ${user.points} pts`
  );
  res.json({
    success: true,
    userName: user.name,
    material: normalizedMaterial,
    weight: weightGrams,
    pointsEarned,
    totalPoints: user.points,
  });
});

app.listen(PORT, '0.0.0.0', () => {
  console.log(`AWaRe Web Kiosk Server running at http://0.0.0.0:${PORT}`);
});