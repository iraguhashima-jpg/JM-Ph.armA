const API = '/api';
let currentUser = null;
let currentPharmacy = null;

function sendOtp() {
  const phone = document.getElementById('phone').value;
  const name = document.getElementById('pharmacy-name').value;
  const btn = document.getElementById('btn-send');

  if(!name) return alert('Please enter a Pharmacy Name.');
  if(!phone) return alert('Please enter a Phone Number.');
  
  btn.innerText = 'Sending...'; btn.disabled = true;

  fetch(`${API}/auth/send-otp`, { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({phone}) })
    .then(r => r.json()).then(d => { 
      btn.innerText = 'Send OTP'; btn.disabled = false;
      if(d.ok) { 
        // Instantly reveal the OTP box on the same screen
        document.getElementById('otp-section').style.display = 'block'; 
      } else {
        alert("Failed: " + d.error);
      }
    }).catch(e => { btn.innerText = 'Send OTP'; btn.disabled = false; alert("Network error"); });
}

async function login() {
  const phone = document.getElementById('phone').value;
  const pharmacyName = document.getElementById('pharmacy-name').value;
  const code = document.getElementById('otp').value;
  const btn = document.getElementById('btn-login');

  if(!code) return alert('Please enter the OTP code.');
  btn.innerText = 'Verifying...'; btn.disabled = true;

  try {
    const res = await fetch(`${API}/auth/verify-otp`, { 
      method: 'POST', headers: {'Content-Type':'application/json'}, 
      body: JSON.stringify({ phone, code, pharmacyName }) 
    });
    const data = await res.json();
    
    if(data.ok) {
      currentUser = data.user;
      currentPharmacy = data.pharmacy;
      
      document.getElementById('login-screen').classList.add('hidden');
      document.getElementById('app-screen').classList.remove('hidden');
      
      document.getElementById('display-pharmacy').innerText = '💊 ' + currentPharmacy.name;
      document.getElementById('user-info').innerHTML = `<b>${currentUser.name}</b><br><span style="color:#ffeb3b">Role: ${currentUser.role}</span>`;
      
      showPage('dashboard', { target: document.getElementById('nav-dash') });
    } else {
      alert("Login Failed: " + data.error);
      btn.innerText = 'Verify & Enter Dashboard'; btn.disabled = false;
    }
  } catch(e) {
    alert("Network Error");
    btn.innerText = 'Verify & Enter Dashboard'; btn.disabled = false;
  }
}

function logout() { location.reload(); }

function showPage(page, event) {
  document.querySelectorAll('.main-content > div').forEach(el => el.classList.add('hidden'));
  document.getElementById(`page-${page}`).classList.remove('hidden');
  if(event && event.target) {
    document.querySelectorAll('.sidebar a').forEach(el => el.classList.remove('active'));
    event.target.classList.add('active');
  }
  if(page === 'dashboard') loadDash(); if(page === 'patients') loadPatients(); if(page === 'inventory') loadMeds();
}

async function loadDash() { const d = await (await fetch(`${API}/dashboard?pharmacyId=${currentPharmacy.id}`)).json(); document.getElementById('s-pat').innerText = d.stats.patients; document.getElementById('s-med').innerText = d.stats.medicines; }
async function loadPatients() { const d = await (await fetch(`${API}/patients?pharmacyId=${currentPharmacy.id}`)).json(); document.getElementById('t-pat').innerHTML = d.data.map(p => `<tr><td>${p.name}</td><td>${p.phone}</td><td>${p.age || '-'}</td></tr>`).join(''); }
async function addPatient() { 
  const btn = document.getElementById('btn-add-pat'); btn.innerText = 'Saving...'; btn.disabled = true;
  await fetch(`${API}/patients`, { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({name: document.getElementById('p-name').value, phone: document.getElementById('p-phone').value, age: document.getElementById('p-age').value, pharmacyId: currentPharmacy.id}) }); 
  document.getElementById('p-name').value = ''; document.getElementById('p-phone').value = ''; document.getElementById('p-age').value = '';
  loadPatients(); btn.innerText = 'Add Patient'; btn.disabled = false;
}
async function loadMeds() { const d = await (await fetch(`${API}/medicines?pharmacyId=${currentPharmacy.id}`)).json(); document.getElementById('t-med').innerHTML = d.data.map(m => `<tr><td>${m.name}</td><td style="color:${m.stock<10?'red':'black'}">${m.stock}</td><td>${m.price} RWF</td></tr>`).join(''); }
async function addMedicine() { 
  const btn = document.getElementById('btn-add-med'); btn.innerText = 'Saving...'; btn.disabled = true;
  await fetch(`${API}/medicines`, { method: 'POST', headers: {'Content-Type':'application/json'}, body: JSON.stringify({name: document.getElementById('m-name').value, stock: document.getElementById('m-stock').value, price: document.getElementById('m-price').value, pharmacyId: currentPharmacy.id}) }); 
  document.getElementById('m-name').value = ''; document.getElementById('m-stock').value = ''; document.getElementById('m-price').value = '';
  loadMeds(); btn.innerText = 'Add Medicine'; btn.disabled = false;
}
