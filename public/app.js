const params = new URLSearchParams(window.location.search);
const KIOSK_ID = params.get('kiosk'); // null when opened remotely without QR
const QR_TARGET_KIOSK = KIOSK_ID || 'KIOSK-01';

document.getElementById('kioskBadge').textContent = KIOSK_ID
  ? `Connected Kiosk: ${KIOSK_ID}`
  : 'Remote Account Portal (Scan Kiosk QR to Recycle)';

// Always generate a valid sticker QR pointing to KIOSK-01 (or active kiosk)
const kioskUrl = `${window.location.origin}/?kiosk=${encodeURIComponent(QR_TARGET_KIOSK)}`;
document.getElementById('qrUrlText').textContent = kioskUrl;
new QRCode(document.getElementById('qrcode'), { text: kioskUrl, width: 140, height: 140 });

let mode = 'register';
let currentUser = JSON.parse(localStorage.getItem('aware_user') || 'null');
let pollTimer = null;

function updateAuthButtonLabel() {
  if (mode === 'register') {
    document.getElementById('submitBtn').textContent = KIOSK_ID
      ? `Register & Connect to ${KIOSK_ID}`
      : 'Create Account';
  } else {
    document.getElementById('submitBtn').textContent = KIOSK_ID
      ? `Login & Connect to ${KIOSK_ID}`
      : 'Login to Account';
  }
}

function switchTab(newMode) {
  mode = newMode;
  document.getElementById('tabRegister').classList.toggle('active', mode === 'register');
  document.getElementById('tabLogin').classList.toggle('active', mode === 'login');
  document.getElementById('nameGroup').classList.toggle('hidden', mode === 'login');
  document.getElementById('authError').classList.add('hidden');
  updateAuthButtonLabel();
}

updateAuthButtonLabel();

async function handleAuth(e) {
  e.preventDefault();
  const errBox = document.getElementById('authError');
  errBox.classList.add('hidden');

  const endpoint = mode === 'register' ? '/api/auth/register' : '/api/auth/login';
  const body = {
    name: document.getElementById('nameInput').value,
    email: document.getElementById('emailInput').value,
    password: document.getElementById('passwordInput').value,
    kioskId: KIOSK_ID || null,
  };

  try {
    const res = await fetch(endpoint, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Authentication failed');

    currentUser = data.user;
    localStorage.setItem('aware_user', JSON.stringify(currentUser));
    showDashboard();
  } catch (err) {
    errBox.textContent = err.message;
    errBox.classList.remove('hidden');
  }
}

async function refreshUser() {
  if (!currentUser) return;
  try {
    const query = KIOSK_ID ? `?kioskId=${encodeURIComponent(KIOSK_ID)}` : '';
    const res = await fetch(`/api/user/${currentUser.id}${query}`);
    if (!res.ok) return logout();
    const data = await res.json();
    currentUser = data.user;
    localStorage.setItem('aware_user', JSON.stringify(currentUser));

    document.getElementById('welcomeName').textContent = `Welcome, ${currentUser.name}`;
    document.getElementById('pointsDisplay').textContent = `${currentUser.points} pts`;
    document.getElementById('plasticCount').textContent = currentUser.plasticCount;
    document.getElementById('aluCount').textContent = currentUser.aluminiumCount;

    const banner = document.getElementById('statusBanner');
    if (!KIOSK_ID) {
      banner.className = 'status on';
      banner.textContent = 'REMOTE VIEW MODE — SCAN KIOSK QR TO DROP ITEMS';
    } else if (data.kioskConnected) {
      banner.className = 'status on';
      banner.textContent = `CONNECTED TO ${KIOSK_ID} — READY FOR DROP`;
    } else {
      banner.className = 'status off';
      banner.textContent = `SESSION EXPIRED — LOG IN AGAIN TO BIND ${KIOSK_ID}`;
    }

    const list = document.getElementById('historyList');
    if (currentUser.history && currentUser.history.length > 0) {
      list.innerHTML = currentUser.history
        .map((item) => {
          const weightBadge =
            item.weight != null
              ? `<span style="color:#555;font-weight:500;margin-right:10px;">${Number(item.weight).toFixed(1)} g</span>`
              : '';
          return `
          <div class="history-item">
            <span><strong>${item.material}</strong> (${new Date(item.timestamp).toLocaleTimeString()})</span>
            <span>
              ${weightBadge}
              <span style="color:#2e7d32;font-weight:700;">+${item.pointsEarned} pts</span>
            </span>
          </div>`;
        })
        .join('');
    }
  } catch (e) {}
}

function showDashboard() {
  document.getElementById('authView').classList.add('hidden');
  document.getElementById('dashboardView').classList.remove('hidden');
  refreshUser();
  if (pollTimer) clearInterval(pollTimer);
  pollTimer = setInterval(refreshUser, 1500);
}

async function simulateDrop(material) {
  const sampleWeight = material === 'ALUMINIUM' ? 14.0 : 18.0;
  await fetch('/api/kiosk/recycle', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      material,
      kioskId: KIOSK_ID || 'KIOSK-01',
      weight: sampleWeight,
    }),
  });
  refreshUser();
}

async function logout() {
  if (currentUser && KIOSK_ID) {
    await fetch('/api/kiosk/disconnect', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ userId: currentUser.id, kioskId: KIOSK_ID }),
    }).catch(() => {});
  }
  localStorage.removeItem('aware_user');
  currentUser = null;
  if (pollTimer) clearInterval(pollTimer);
  document.getElementById('dashboardView').classList.add('hidden');
  document.getElementById('authView').classList.remove('hidden');
}

if (currentUser) showDashboard();