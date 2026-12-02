const express = require('express');
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { MongoClient } = require('mongodb');

const app = express();
const PORT = process.env.PORT || 5000;
const DB_FILE = path.join(__dirname, 'database.json');
const MONGODB_URI = process.env.MONGODB_URI || '';

app.use(express.json());
app.use(express.static(path.join(__dirname, 'public')));

let usersCol = null;
let kiosksCol = null;

async function initDB() {
  if (!MONGODB_URI) {
    console.log('[DB] MONGODB_URI not set — using local database.json');
    return;
  }
  const client = new MongoClient(MONGODB_URI);
  await client.connect();
  const db = client.db('aware_kiosk');
  usersCol = db.collection('users');
  kiosksCol = db.collection('active_kiosks');
  await usersCol.createIndex({ email: 1 }, { unique: true });
  console.log('[DB] Connected to MongoDB Atlas (Persistent Storage)');
}

// Local fallback helpers (only used if MONGODB_URI is empty)
function readLocalDB() {
  if (!fs.existsSync(DB_FILE)) {
    const initial = { users: [], activeKiosks: {} };
    fs.writeFileSync(DB_FILE, JSON.stringify(initial, null, 2));
    return initial;
  }
  return JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
}

function writeLocalDB(data) {
  fs.writeFileSync(DB_FILE, JSON.stringify(data, null, 2));
}

function hashPassword(password) {
  return crypto.createHash('sha256').update(String(password)).digest('hex');
}

// 1. Register New User & Optionally Bind Kiosk
app.post('/api/auth/register', async (req, res) => {
  try {
    const { name, email, password, kioskId = null } = req.body || {};
    if (!name || !email || !password) {
      return res.status(400).json({ error: 'Name, email, and password are required.' });
    }

    const normalizedEmail = email.trim().toLowerCase();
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

    if (usersCol) {
      const existing = await usersCol.findOne({ email: normalizedEmail });
      if (existing) {
        return res.status(409).json({ error: 'Email already registered. Please log in.' });
      }
      await usersCol.insertOne({ ...newUser });
      if (kioskId) {
        await kiosksCol.updateOne(
          { kioskId },
          { $set: { kioskId, userId: newUser.id, userName: newUser.name, connectedAt: new Date().toISOString() } },
          { upsert: true }
        );
        console.log(`[REGISTER] ${newUser.name} (${newUser.email}) bound to ${kioskId}`);
      } else {
        console.log(`[REGISTER] ${newUser.name} (${newUser.email}) registered remotely`);
      }
    } else {
      const db = readLocalDB();
      if (db.users.find((u) => u.email === normalizedEmail)) {
        return res.status(409).json({ error: 'Email already registered. Please log in.' });
      }
      db.users.push(newUser);
      if (kioskId) {
        db.activeKiosks[kioskId] = { userId: newUser.id, userName: newUser.name, connectedAt: new Date().toISOString() };
      }
      writeLocalDB(db);
    }

    const { passwordHash, ...safeUser } = newUser;
    res.json({ success: true, user: safeUser, kioskId });
  } catch (err) {
    console.error('[REGISTER ERROR]', err);
    res.status(500).json({ error: 'Server error during registration.' });
  }
});

// 2. Login Existing User & Optionally Bind Kiosk
app.post('/api/auth/login', async (req, res) => {
  try {
    const { email, password, kioskId = null } = req.body || {};
    if (!email || !password) {
      return res.status(400).json({ error: 'Email and password are required.' });
    }

    const normalizedEmail = email.trim().toLowerCase();
    const hashed = hashPassword(password);
    let user = null;

    if (usersCol) {
      user = await usersCol.findOne({ email: normalizedEmail, passwordHash: hashed });
      if (!user) return res.status(401).json({ error: 'Invalid email or password.' });
      if (kioskId) {
        await kiosksCol.updateOne(
          { kioskId },
          { $set: { kioskId, userId: user.id, userName: user.name, connectedAt: new Date().toISOString() } },
          { upsert: true }
        );
        console.log(`[LOGIN] ${user.name} bound to ${kioskId}`);
      } else {
        console.log(`[LOGIN] ${user.name} logged in remotely`);
      }
    } else {
      const db = readLocalDB();
      user = db.users.find((u) => u.email === normalizedEmail && u.passwordHash === hashed);
      if (!user) return res.status(401).json({ error: 'Invalid email or password.' });
      if (kioskId) {
        db.activeKiosks[kioskId] = { userId: user.id, userName: user.name, connectedAt: new Date().toISOString() };
        writeLocalDB(db);
      }
    }

    const { passwordHash, _id, ...safeUser } = user;
    res.json({ success: true, user: safeUser, kioskId });
  } catch (err) {
    console.error('[LOGIN ERROR]', err);
    res.status(500).json({ error: 'Server error during login.' });
  }
});

// 3. Get Live User Profile & Kiosk Connection Status
app.get('/api/user/:id', async (req, res) => {
  try {
    const kioskId = req.query.kioskId || null;
    let user = null;
    let activeSession = null;

    if (usersCol) {
      user = await usersCol.findOne({ id: req.params.id });
      if (kioskId) activeSession = await kiosksCol.findOne({ kioskId });
    } else {
      const db = readLocalDB();
      user = db.users.find((u) => u.id === req.params.id);
      if (kioskId) activeSession = db.activeKiosks[kioskId] || null;
    }

    if (!user) return res.status(404).json({ error: 'User not found.' });

    const isConnectedToThisKiosk = Boolean(activeSession && activeSession.userId === user.id);
    const { passwordHash, _id, ...safeUser } = user;
    res.json({ user: safeUser, kioskId, kioskConnected: isConnectedToThisKiosk });
  } catch (err) {
    res.status(500).json({ error: 'Failed to fetch user.' });
  }
});

// 4. Release Kiosk Session on Logout
app.post('/api/kiosk/disconnect', async (req, res) => {
  try {
    const { userId, kioskId = null } = req.body || {};
    if (kioskId) {
      if (usersCol) {
        await kiosksCol.deleteOne({ kioskId, userId });
      } else {
        const db = readLocalDB();
        if (db.activeKiosks[kioskId]?.userId === userId) {
          delete db.activeKiosks[kioskId];
          writeLocalDB(db);
        }
      }
      console.log(`[KIOSK] User ${userId} disconnected from ${kioskId}`);
    }
    res.json({ success: true });
  } catch (err) {
    res.status(500).json({ error: 'Disconnect failed.' });
  }
});

// 5. Receive Classification Event from main-2.py (OR Web Simulator)
app.post('/api/kiosk/recycle', async (req, res) => {
  try {
    const { material, kioskId = 'KIOSK-01', weight } = req.body || {};
    const normalizedMaterial = String(material || '').toUpperCase();

    if (!['PLASTIC', 'ALUMINIUM'].includes(normalizedMaterial)) {
      return res.status(400).json({ error: 'Invalid material type.' });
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

    const entry = {
      id: Date.now(),
      kioskId,
      material: normalizedMaterial,
      weight: weightGrams,
      pointsEarned,
      timestamp: new Date().toISOString(),
    };

    if (usersCol) {
      const session = await kiosksCol.findOne({ kioskId });
      if (!session) {
        console.log(`[RECYCLE IGNORED] Received ${normalizedMaterial}, no user logged into ${kioskId}.`);
        return res.status(409).json({
          success: false,
          error: `No active user session on ${kioskId}. Scan QR and log in first.`,
        });
      }

      const incFields = {
        points: pointsEarned,
        ...(normalizedMaterial === 'PLASTIC' ? { plasticCount: 1 } : { aluminiumCount: 1 }),
      };

      const updated = await usersCol.findOneAndUpdate(
        { id: session.userId },
        {
          $inc: incFields,
          $push: { history: { $each: [entry], $position: 0, $slice: 20 } },
        },
        { returnDocument: 'after' }
      );

      if (!updated) return res.status(404).json({ error: 'Session user not found.' });

      console.log(
        `[RECYCLE] ${updated.name} recycled ${normalizedMaterial} (${weightGrams} g, +${pointsEarned} pts) -> Total: ${updated.points} pts`
      );
      return res.json({
        success: true,
        userName: updated.name,
        material: normalizedMaterial,
        weight: weightGrams,
        pointsEarned,
        totalPoints: updated.points,
      });
    } else {
      const db = readLocalDB();
      const session = db.activeKiosks[kioskId];
      if (!session) {
        return res.status(409).json({
          success: false,
          error: `No active user session on ${kioskId}. Scan QR and log in first.`,
        });
      }
      const user = db.users.find((u) => u.id === session.userId);
      if (!user) return res.status(404).json({ error: 'Session user not found.' });

      user.points += pointsEarned;
      if (normalizedMaterial === 'PLASTIC') user.plasticCount += 1;
      if (normalizedMaterial === 'ALUMINIUM') user.aluminiumCount += 1;
      user.history.unshift(entry);
      if (user.history.length > 20) user.history.pop();
      writeLocalDB(db);

      return res.json({
        success: true,
        userName: user.name,
        material: normalizedMaterial,
        weight: weightGrams,
        pointsEarned,
        totalPoints: user.points,
      });
    }
  } catch (err) {
    console.error('[RECYCLE ERROR]', err);
    res.status(500).json({ error: 'Server error recording drop.' });
  }
});

initDB()
  .then(() => {
    app.listen(PORT, '0.0.0.0', () => {
      console.log(`AWaRe Web Kiosk Server running at http://0.0.0.0:${PORT}`);
    });
  })
  .catch((err) => {
    console.error('[DB INIT FAILED]', err);
    process.exit(1);
  });