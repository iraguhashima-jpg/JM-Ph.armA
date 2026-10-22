const API = '/api';
let currentUser = null;
function sendOtp() {
  fetch(`${API}/auth/send-otp`, { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({phone: document.getElementById('phone').value}) })
    .then(r => r.json()).then(d => { if(d.ok) document.getElementById('otp-step').classList.remove('hidden'); else document.getElementById('err').innerText = d.error; });
}
async function login() {
  const res = await fetch(`${API}/auth/verify-otp`, { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({phone: document.getElementById('phone').value, code: document.getElementById('otp').value}) });
  const data = await res.json();
  if(data.ok) {
    currentUser = data.user;
    document.getElementById('login-screen').classList.add('hidden');
    document.getElementById('app-screen').classList.remove('hidden');
    document.getElementById('user-info').innerHTML = `<b>${currentUser.name}</b><br><span style="color:#ffeb3b">${currentUser.role}</span>`;
    setupRoleUI();
    showPage('dashboard');
  } else document.getElementById('err').innerText = data.error;
}
function setupRoleUI() {
  if(currentUser.role === 'PATIENT') {
    document.getElementById('nav-dash').classList.add('hidden'); document.getElementById('nav-pat').classList.add('hidden'); document.getElementById('nav-inv').classList.add('hidden'); document.getElementById('nav-staff').classList.add('hidden'); document.getElementById('pres-form').classList.add('hidden'); showPage('prescriptions');
  } else if(currentUser.role === 'STAFF') { document.getElementById('nav-staff').classList.add('hidden'); }
}
function logout() { location.reload(); }
function showPage(page) {
  document.querySelectorAll('.main-content > div').forEach(el => el.classList.add('hidden'));
  document.getElementById(`page-${page}`).classList.remove('hidden');
  if(page === 'dashboard') loadDash(); if(page === 'patients') loadPatients(); if(page === 'inventory') loadMeds(); if(page === 'prescriptions') loadPrescs(); if(page === 'staff') loadStaff();
}
async function loadDash() { const d = await (await fetch(`${API}/dashboard`)).json(); document.getElementById('s-pat').innerText = d.stats.patients; document.getElementById('s-med').innerText = d.stats.medicines; document.getElementById('s-pres').innerText = d.stats.prescriptions; document.getElementById('s-low').innerText = d.stats.lowStock; }
async function loadPatients() { const d = await (await fetch(`${API}/patients`)).json(); document.getElementById('t-pat').innerHTML = d.data.map(p => `<tr><td>${p.name}</td><td>${p.phone}</td><td>${p.age || '-'}</td></tr>`).join(''); }
async function addPatient() { await fetch(`${API}/patients`, { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({name: document.getElementById('p-name').value, phone: document.getElementById('p-phone').value, age: document.getElementById('p-age').value}) }); loadPatients(); }
async function loadMeds() { const d = await (await fetch(`${API}/medicines`)).json(); document.getElementById('t-med').innerHTML = d.data.map(m => `<tr><td>${m.name}</td><td style="color:${m.stock<10?'red':'black'}">${m.stock}</td><td>${m.price}</td></tr>`).join(''); }
async function addMedicine() { await fetch(`${API}/medicines`, { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({name: document.getElementById('m-name').value, stock: document.getElementById('m-stock').value, price: document.getElementById('m-price').value}) }); loadMeds(); }
async function loadPrescs() { const d = await (await fetch(`${API}/prescriptions`)).json(); document.getElementById('t-pres').innerHTML = d.data.map(p => `<tr><td>${p.patientName}</td><td>${p.medicineName}</td><td>${p.quantity}</td></tr>`).join(''); if(currentUser.role !== 'PATIENT') { const p = await (await fetch(`${API}/patients`)).json(); const m = await (await fetch(`${API}/medicines`)).json(); document.getElementById('pr-pat').innerHTML = p.data.map(x => `<option value="${x.id}">${x.name}</option>`).join(''); document.getElementById('pr-med').innerHTML = m.data.map(x => `<option value="${x.id}">${x.name}</option>`).join(''); } }
async function addPrescription() { await fetch(`${API}/prescriptions`, { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({patientId: document.getElementById('pr-pat').value, medicineId: document.getElementById('pr-med').value, quantity: document.getElementById('pr-qty').value}) }); loadPrescs(); }
async function loadStaff() { const d = await (await fetch(`${API}/users`)).json(); document.getElementById('t-staff').innerHTML = d.data.map(u => `<tr><td>${u.name}</td><td>${u.phone}</td><td><b>${u.role}</b></td></tr>`).join(''); }
