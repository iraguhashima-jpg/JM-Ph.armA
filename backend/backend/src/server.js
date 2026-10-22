import express from 'express';
import cors from 'cors';
import { PrismaClient } from '@prisma/client';
import crypto from 'node:crypto';
import 'dotenv/config';

const app = express();
const prisma = new PrismaClient();

// Allow Vue Frontend (Port 5173) to securely talk to this backend
app.use(cors({ origin: 'http://localhost:5173', credentials: true }));
app.use(express.json());

const hash = (c) => crypto.createHmac('sha256', process.env.OTP_PEPPER || 'secret').update(String(c)).digest('hex');

async function sendSms(to, message) {
  let clean = String(to).replace(/\D/g, '');
  if (clean.startsWith('0')) clean = '250' + clean.substring(1);
  
  console.log(`\n📡 [YOOLA API] Sending OTP to +${clean}...`);
  const res = await fetch('https://yoolasms.com/api/v1/send.php', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ phone: '+' + clean, message, api_key: process.env.YOOLA_API_KEY, sender: process.env.YOOLA_SENDER }),
  });
  const data = await res.json();
  
  if (!res.ok || data.status !== 'success') {
    console.error(`❌ Yoola Error:`, data.message);
    throw new Error(data.message || 'Yoola SMS failed');
  }
  console.log(`✅ [YOOLA API] Real SMS Delivered successfully!`);
}

// 1. Request OTP
app.post('/api/auth/send-otp', async (req, res) => {
  try {
    const phone = req.body.phone || req.body.phoneNumber;
    if (!phone) return res.status(400).json({ ok: false, error: 'Phone number required' });

    const code = String(crypto.randomInt(0, 1_000_000)).padStart(6, '0');
    await prisma.otpCode.deleteMany({ where: { phone } });
    await prisma.otpCode.create({ data: { phone, codeHash: hash(code), expiresAt: new Date(Date.now() + 300000) } });
    
    await sendSms(phone, `Your MediFlow OTP is ${code}`);
    res.json({ ok: true, success: true, message: 'OTP sent' });
  } catch (e) { 
    res.status(500).json({ ok: false, success: false, error: e.message }); 
  }
});

// 2. Register / Sign In
app.post('/api/auth/verify-otp', async (req, res) => {
  try {
    const phone = req.body.phone || req.body.phoneNumber;
    const code = req.body.code || req.body.otp;
    const pharmacyName = req.body.pharmacyName || req.body.pharmacy || 'MediFlow Pharmacy';
    
    const rec = await prisma.otpCode.findFirst({ where: { phone, consumedAt: null }, orderBy: { createdAt: 'desc' } });
    if (!rec) return res.status(400).json({ ok: false, success: false, error: 'No active OTP' });
    
    const a = Buffer.from(hash(code), 'hex'), b = Buffer.from(rec.codeHash, 'hex');
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return res.status(400).json({ ok: false, success: false, error: 'Invalid OTP' });
    
    await prisma.otpCode.update({ where: { id: rec.id }, data: { consumedAt: new Date() } });
    
    let pharmacy = await prisma.pharmacy.findUnique({ where: { name: pharmacyName } });
    if (!pharmacy) pharmacy = await prisma.pharmacy.create({ data: { name: pharmacyName } });

    let user = await prisma.user.findUnique({ where: { phone } });
    if (!user) {
      const userCount = await prisma.user.count();
      user = await prisma.user.create({ 
        data: { 
          name: userCount === 0 ? 'Pharmacy Owner' : 'Staff Member', 
          phone, 
          role: userCount === 0 ? 'OWNER' : 'STAFF',
          pharmacyId: pharmacy.id
        } 
      });
    }
    
    res.json({ ok: true, success: true, token: 'real-jwt-token', user, pharmacy });
  } catch (e) { 
    res.status(500).json({ ok: false, success: false, error: e.message }); 
  }
});

// 3. Real Data APIs for Vue to consume
app.get('/api/dashboard', async (req, res) => {
  const pId = req.query.pharmacyId;
  res.json({ ok: true, stats: { patients: await prisma.patient.count({ where: { pharmacyId: pId } }), medicines: await prisma.medicine.count({ where: { pharmacyId: pId } }) } });
});

app.get('/api/patients', async (req, res) => {
  const data = await prisma.patient.findMany({ where: { pharmacyId: req.query.pharmacyId } });
  res.json({ ok: true, data });
});

app.post('/api/patients', async (req, res) => {
  const p = await prisma.patient.create({ data: { name: req.body.name, phone: req.body.phone, age: parseInt(req.body.age) || null, pharmacyId: req.body.pharmacyId } });
  res.json({ ok: true, data: p });
});

app.get('/api/medicines', async (req, res) => {
  const data = await prisma.medicine.findMany({ where: { pharmacyId: req.query.pharmacyId } });
  res.json({ ok: true, data });
});

app.post('/api/medicines', async (req, res) => {
  const m = await prisma.medicine.create({ data: { name: req.body.name, stock: parseInt(req.body.stock), price: parseFloat(req.body.price), pharmacyId: req.body.pharmacyId } });
  res.json({ ok: true, data: m });
});

app.listen(4000, () => console.log('✅ REAL BACKEND RUNNING ON http://localhost:4000'));
