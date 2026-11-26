import 'dotenv/config';
import express from 'express';
import session from 'express-session';
import connectPgSimple from 'connect-pg-simple';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import crypto from 'node:crypto';
import { pool } from './db.js';
import { createCorsMiddleware } from './cors-config.js';
import { sendOtp, verifyOtpDetailed } from './otp.js';
import { normalizePhone, sendSms, SMS_INFO } from './sms.js';
import { startReminderScheduler } from './reminders.js';
import { sessionCookieOptions } from './session-config.js';
import { registerPageRoutes } from './page-routes.js';

const app = express();
app.set('trust proxy', 1);
app.use(createCorsMiddleware());
app.use(express.json());

const PgStore = connectPgSimple(session);
app.use(session({
  store: new PgStore({ pool, tableName: 'session', createTableIfMissing: true }),
  name: 'mediflow.sid',
  secret: process.env.SESSION_SECRET || 'dev-secret-change-me',
  resave: false,
  saveUninitialized: false,
  cookie: sessionCookieOptions()
}));

const auth = (req, res, next) => req.session?.user ? next() : res.status(401).json({ error: 'Authentication required.' });
const ownerOnly = (req, res, next) => req.session?.user?.role === 'OWNER'
  ? next()
  : res.status(403).json({ error: 'Owner access required.' });
const prescriptionWriter = (req, res, next) => ['OWNER', 'PHARMACIST'].includes(req.session?.user?.role)
  ? next()
  : res.status(403).json({ error: 'Owner or pharmacist access required.' });
const smsRateLimitHistory = new Map();
const OTP_SEND_WINDOW_MS = 15 * 60 * 1000;
const otpVerificationError = (reason) => ({
  not_found: 'No active verification code was found. Request a new code.',
  expired: 'The verification code expired. Request a new code.',
  locked: 'Too many incorrect attempts. Wait 15 minutes, then request a new code.',
  invalid: 'The verification code is incorrect.'
}[reason] || 'The verification code is invalid.');

function pruneSmsRateLimitHistory(now) {
  for (const [key, timestamps] of smsRateLimitHistory) {
    const active = timestamps.filter((timestamp) => now - timestamp < OTP_SEND_WINDOW_MS);
    if (active.length) smsRateLimitHistory.set(key, active);
    else smsRateLimitHistory.delete(key);
  }
}

function canSendWithLimit(key, limit, now = Date.now()) {
  pruneSmsRateLimitHistory(now);
  const recent = smsRateLimitHistory.get(key) || [];
  if (recent.length >= limit) return false;
  recent.push(now);
  smsRateLimitHistory.set(key, recent);
  return true;
}

function canSendOtp(phone, clientAddress) {
  const now = Date.now();
  const buckets = [
    { key: `phone:${phone}`, limit: 3 },
    { key: `ip:${clientAddress}`, limit: 10 }
  ];
  pruneSmsRateLimitHistory(now);
  if (buckets.some(({ key, limit }) => (smsRateLimitHistory.get(key)?.length || 0) >= limit)) return false;

  for (const { key } of buckets) {
    const recent = smsRateLimitHistory.get(key) || [];
    recent.push(now);
    smsRateLimitHistory.set(key, recent);
  }
  return true;
}
const currentPharmacyId = async (userId) => {
  const { rows } = await pool.query('SELECT pharmacy_id FROM users WHERE id = $1', [userId]);
  return rows[0]?.pharmacy_id;
};

// ================== AUTH & OTP ==================
app.post('/api/auth/send-otp', async (req, res) => {
  try {
    const phone = normalizePhone(req.body?.phone);
    if (!phone) return res.status(422).json({ error: 'Invalid phone number.' });
    if (!canSendOtp(phone, req.ip || req.socket.remoteAddress || 'unknown')) {
      return res.status(429).json({ error: 'Too many verification messages. Try again in 15 minutes.' });
    }
    const delivery = await sendOtp(phone);
    res.json({
      ok: true,
      message: delivery.mode === 'development'
        ? 'Development verification code is ready: 123456. No SMS was sent.'
        : 'Verification code sent to your phone.'
    });
  } catch (err) {
    console.error('[OTP] Request failed:', err.code || 'INTERNAL_ERROR');
    if (err.code === 'OTP_LOCKED') {
      return res.status(429).json({ error: err.message });
    }
    if (err.code === 'OTP_STORAGE_FAILURE') {
      return res.status(503).json({
        error: 'Verification storage is temporarily unavailable. Please try again later.'
      });
    }
    if (err.code === 'SMS_NOT_CONFIGURED') {
      return res.status(503).json({
        error: 'Production SMS delivery is not configured. Contact the site administrator.'
      });
    }
    if (err.code === 'SMS_UNAVAILABLE' || err.code === 'SMS_PROVIDER_FAILURE') {
      return res.status(502).json({ error: 'SMS delivery failed. Please try again later.' });
    }
    res.status(500).json({ error: 'Could not request a verification code. Please try again later.' });
  }
});

app.post('/api/auth/register', async (req, res) => {
  try {
    const input = z.object({
      ownerName: z.string().min(2), email: z.string().email(), password: z.string().min(10),
      pharmacyName: z.string().min(2), phone: z.string(), otp_code: z.string(),
      pharmacyCity: z.string().optional().nullable(), pharmacyAddress: z.string().optional().nullable()
    }).parse(req.body);

    const email = input.email.toLowerCase();

    if (input.password.toLowerCase() === email) return res.status(422).json({ error: 'Password cannot be your email.' });

    const phone = normalizePhone(input.phone);
    if (!phone) return res.status(422).json({ error: 'Invalid phone number.' });
    const verification = await verifyOtpDetailed(phone, input.otp_code);
    if (!verification.verified) {
      return res.status(400).json({ error: otpVerificationError(verification.reason) });
    }

    const exists = await pool.query('SELECT id FROM users WHERE email = $1', [email]);
    if (exists.rows.length > 0) return res.status(409).json({ error: 'Email already registered.' });

    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const slug = input.pharmacyName.toLowerCase().replace(/[^a-z0-9]+/g, '-') + '-' + Date.now();
      const ph = await client.query(`INSERT INTO pharmacies (name, slug, patient_self_registration) VALUES ($1, $2, true) RETURNING id`, [input.pharmacyName, slug]);

      const hash = bcrypt.hashSync(input.password, 12);
      const u = await client.query(
        `INSERT INTO users (name, email, password_hash, role, status, must_change_password, pharmacy_id, phone, approval_status)
         VALUES ($1, $2, $3, 'OWNER', 'ACTIVE', false, $4, $5, 'APPROVED') RETURNING id, name, email, role`,
        [input.ownerName, email, hash, ph.rows[0].id, phone]
      );
      await client.query('COMMIT');

      req.session.user = { id: u.rows[0].id, name: u.rows[0].name, email: u.rows[0].email, role: u.rows[0].role };
      res.status(201).json({ user: req.session.user });
    } catch (err) { await client.query('ROLLBACK'); res.status(500).json({ error: err.message }); } finally { client.release(); }
  } catch (err) { res.status(422).json({ error: 'Validation failed.' }); }
});

app.post('/api/auth/request-join', async (req, res) => {
  try {
    const { name, email, password, phone, pharmacy_slug, requested_role, otp_code } = req.body;
    const requestedRole = requested_role || 'STAFF';
    if (!['STAFF', 'PHARMACIST'].includes(requestedRole)) {
      return res.status(422).json({ error: 'Select a valid pharmacy staff role.' });
    }
    const normalizedPhone = normalizePhone(phone);
    if (!normalizedPhone) return res.status(422).json({ error: 'Invalid phone number.' });
    const emailLower = email.toLowerCase();

    if (password.toLowerCase() === emailLower) return res.status(422).json({ error: 'Password cannot be your email.' });

    const verification = await verifyOtpDetailed(normalizedPhone, otp_code);
    if (!verification.verified) {
      return res.status(400).json({ error: otpVerificationError(verification.reason) });
    }

    const exists = await pool.query('SELECT id FROM users WHERE email = $1', [emailLower]);
    if (exists.rows.length > 0) return res.status(409).json({ error: 'Email already registered.' });

    const ph = await pool.query('SELECT id FROM pharmacies WHERE slug = $1', [pharmacy_slug]);
    if (!ph.rows[0]) return res.status(404).json({ error: 'Pharmacy not found.' });

    const hash = bcrypt.hashSync(password, 12);
    const client = await pool.connect();
    let rows;
    try {
      await client.query('BEGIN');
      const created = await client.query(`
        INSERT INTO users (name, email, password_hash, role, status, must_change_password, pharmacy_id, phone, approval_status)
        VALUES ($1, $2, $3, $4, 'ACTIVE', false, $5, $6, 'PENDING') RETURNING id, name, email, role
      `, [name, emailLower, hash, requestedRole, ph.rows[0].id, normalizedPhone]);
      rows = created.rows;
      await client.query(`
        INSERT INTO notifications (pharmacy_id, user_id, kind, title, body, entity_type, entity_id)
        SELECT $1, id, 'STAFF_JOIN_REQUEST', 'New staff join request', $2, 'STAFF_JOIN_REQUEST', $3
        FROM users WHERE pharmacy_id = $1 AND role = 'OWNER' AND status = 'ACTIVE'
      `, [ph.rows[0].id, `${name} requested to join as ${requestedRole}.`, rows[0].id]);
      await client.query('COMMIT');
    } catch (error) {
      await client.query('ROLLBACK');
      throw error;
    } finally { client.release(); }

    res.status(201).json({ ok: true, user: rows[0], message: 'Request sent. The owner must approve you.' });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.post('/api/auth/login', async (req, res) => {
  const { email, password } = req.body;
  const { rows } = await pool.query('SELECT id, name, email, password_hash, role FROM users WHERE email = $1', [email.toLowerCase()]);
  const user = rows[0];
  if (!user || !bcrypt.compareSync(password, user.password_hash)) return res.status(401).json({ error: 'Incorrect email or password.' });

  req.session.user = { id: user.id, name: user.name, email: user.email, role: user.role };
  res.json({ user: req.session.user });
});

app.get('/api/auth/me', (req, res) => res.json({ user: req.session.user || null }));
app.post('/api/auth/logout', (req, res) => req.session.destroy(() => res.clearCookie('mediflow.sid').json({ ok: true })));

app.get('/api/settings/sms', auth, ownerOnly, (_req, res) => {
  res.json(SMS_INFO);
});

app.post('/api/settings/sms/test', auth, ownerOnly, async (req, res) => {
  const input = z.object({ to: z.string().min(1) }).safeParse(req.body);
  if (!input.success) return res.status(422).json({ error: 'Enter a phone number.' });
  if (!canSendWithLimit(`test:${req.session.user.id}`, 5)) {
    return res.status(429).json({ error: 'Too many test messages. Try again in 15 minutes.' });
  }

  const result = await sendSms({
    to: input.data.to,
    body: 'This is a test message from JM PHARMA SMS settings.'
  });
  if (!result.ok) return res.status(502).json({ ok: false, error: result.error });
  res.json({ ok: true, provider: result.provider, providerMessageId: result.providerMessageId });
});

// ================== DASHBOARD & ALERTS ==================
app.get('/api/profile', auth, async (req, res) => {
  try {
    const uid = req.session.user.id;
    const { rows } = await pool.query(`
      SELECT u.id, u.name, u.email, u.role, u.phone, u.job_title, u.license_number,
             u.avatar_path, u.pharmacy_id, p.*
      FROM users u LEFT JOIN pharmacies p ON p.id = u.pharmacy_id WHERE u.id = $1
    `, [uid]);
    const row = rows[0];
    if (!row) return res.status(404).json({ error: 'User not found.' });
    const pharmacy = row.pharmacy_id ? Object.fromEntries(
      Object.entries(row).filter(([key]) => !['id', 'name', 'email', 'role', 'phone', 'job_title', 'license_number', 'avatar_path', 'pharmacy_id'].includes(key))
    ) : null;
    res.json({
      user: {
        id: row.id, name: row.name, email: row.email, role: row.role, phone: row.phone,
        job_title: row.job_title, license_number: row.license_number, avatar_path: row.avatar_path,
        pharmacy_id: row.pharmacy_id
      },
      pharmacy
    });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/alerts', auth, async (req, res) => {
  try {
    const pid = await currentPharmacyId(req.session.user.id);
    const { rows } = await pool.query(`
      SELECT p.full_name AS patient_name, pi.medicine_name, pi.patient_side_effects, pi.patient_feedback_at
      FROM prescription_items pi
      JOIN prescriptions pr ON pr.id = pi.prescription_id
      JOIN patients p ON p.id = pr.patient_id
      WHERE pr.pharmacy_id = $1 AND pi.patient_side_effects IS NOT NULL AND pi.patient_side_effects != ''
      ORDER BY pi.patient_feedback_at DESC LIMIT 10
    `, [pid]);
    res.json(rows);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

app.get('/api/dashboard', auth, async (req, res) => {
  try {
    const pid = await currentPharmacyId(req.session.user.id);
    const meds = (await pool.query(`SELECT m.*, COALESCE(SUM(b.quantity),0)::int AS stock FROM medicines m LEFT JOIN batches b ON b.medicine_id = m.id WHERE m.pharmacy_id = $1 GROUP BY m.id`, [pid])).rows;
    const salesToday = (await pool.query(`SELECT COALESCE(SUM(total),0)::float AS total, COUNT(*)::int AS count FROM sales WHERE pharmacy_id = $1 AND created_at::date = CURRENT_DATE`, [pid])).rows[0];
    const feedbackAlerts = (await pool.query(`SELECT p.full_name AS patient_name, pi.medicine_name, pi.patient_side_effects, pi.patient_feedback_at FROM prescription_items pi JOIN prescriptions pr ON pr.id = pi.prescription_id JOIN patients p ON p.id = pr.patient_id WHERE pr.pharmacy_id = $1 AND pi.patient_side_effects IS NOT NULL AND pi.patient_side_effects != '' ORDER BY pi.patient_feedback_at DESC LIMIT 10`, [pid])).rows;
    res.json({ role: req.session.user.role, metrics: { medicineCount: meds.length, salesToday: Number(salesToday.total), transactionsToday: Number(salesToday.count), lowStock: meds.filter(m=>m.stock<=m.reorder_level).length }, lowStock: meds.filter(m=>m.stock<=m.reorder_level).slice(0,8), feedbackAlerts, expiryBuckets: { within30:0, within60:0, within90:0 }, activity: [], recentSales: [] });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

registerPageRoutes(app);

// ================== CORE ROUTES ==================

app.get('/api/prescriptions', auth, async (req, res) => {
  const filter = z.enum(['OPEN', 'DISPENSED', 'CANCELLED']).optional().safeParse(req.query.status || undefined);
  if (!filter.success) return res.status(422).json({ error: 'Invalid prescription status filter.' });
  try {
    const pid = await currentPharmacyId(req.session.user.id);
    const { rows } = await pool.query(`
      SELECT pr.*, p.full_name AS patient_name, u.name AS created_by_name,
             COALESCE(
               (SELECT json_agg(pi ORDER BY pi.id) FROM prescription_items pi WHERE pi.prescription_id = pr.id),
               '[]'::json
             ) AS items
      FROM prescriptions pr
      JOIN patients p ON p.id = pr.patient_id
      LEFT JOIN users u ON u.id = pr.created_by
      WHERE pr.pharmacy_id = $1 AND ($2::text IS NULL OR pr.status = $2)
      ORDER BY pr.id DESC
    `, [pid, filter.data || null]);
    res.json(rows);
  } catch (err) {
    console.error('[prescriptions] list failed:', err);
    res.status(500).json({ error: 'Could not load prescriptions.' });
  }
});

app.post('/api/prescriptions', auth, prescriptionWriter, async (req, res) => {
  const input = z.object({
    patient_id: z.coerce.number().int().positive(),
    prescriber_name: z.string().trim().nullable().optional(),
    prescriber_license: z.string().trim().nullable().optional(),
    notes: z.string().trim().nullable().optional(),
    issued_at: z.string().date().optional(),
    items: z.array(z.object({
      medicine_id: z.coerce.number().int().positive().nullable().optional(),
      medicine_name: z.string().trim().min(1),
      dosage: z.string().trim().nullable().optional(),
      quantity: z.coerce.number().int().positive(),
      notes: z.string().trim().nullable().optional()
    })).min(1)
  }).safeParse(req.body);
  if (!input.success) return res.status(422).json({ error: 'Prescription details are invalid.' });

  let client;
  try {
    const pharmacyId = await currentPharmacyId(req.session.user.id);
    const patient = await pool.query(
      'SELECT id FROM patients WHERE id = $1 AND pharmacy_id = $2 AND status = $3',
      [input.data.patient_id, pharmacyId, 'ACTIVE']
    );
    if (!patient.rows.length) return res.status(404).json({ error: 'Active patient not found in this pharmacy.' });

    const medicineIds = [...new Set(input.data.items.map((item) => item.medicine_id).filter(Boolean))];
    if (medicineIds.length) {
      const medicines = await pool.query(
        'SELECT id FROM medicines WHERE id = ANY($1::int[]) AND pharmacy_id = $2',
        [medicineIds, pharmacyId]
      );
      if (medicines.rows.length !== medicineIds.length) {
        return res.status(422).json({ error: 'A selected medicine does not belong to this pharmacy.' });
      }
    }

    client = await pool.connect();
    await client.query('BEGIN');
    const prescription = await client.query(`
      INSERT INTO prescriptions
        (pharmacy_id, patient_id, prescriber_name, prescriber_license, notes, issued_at, created_by)
      VALUES ($1, $2, $3, $4, $5, COALESCE($6::date, CURRENT_DATE), $7)
      RETURNING id
    `, [
      pharmacyId,
      input.data.patient_id,
      input.data.prescriber_name || null,
      input.data.prescriber_license || null,
      input.data.notes || null,
      input.data.issued_at || null,
      req.session.user.id
    ]);

    for (const item of input.data.items) {
      await client.query(`
        INSERT INTO prescription_items
          (prescription_id, medicine_id, medicine_name, dosage, quantity, notes)
        VALUES ($1, $2, $3, $4, $5, $6)
      `, [
        prescription.rows[0].id,
        item.medicine_id || null,
        item.medicine_name,
        item.dosage || null,
        item.quantity,
        item.notes || null
      ]);
    }
    await client.query('COMMIT');
    res.status(201).json({ id: prescription.rows[0].id });
  } catch (err) {
    if (client) await client.query('ROLLBACK');
    console.error('[prescriptions] create failed:', err);
    res.status(500).json({ error: 'Could not create prescription.' });
  } finally {
    client?.release();
  }
});

app.get('/api/prescriptions/:id', auth, async (req, res) => {
  const id = z.coerce.number().int().positive().safeParse(req.params.id);
  if (!id.success) return res.status(422).json({ error: 'Invalid prescription ID.' });
  try {
    const pharmacyId = await currentPharmacyId(req.session.user.id);
    const prescription = await pool.query(`
      SELECT pr.*, p.full_name AS patient_name
      FROM prescriptions pr
      JOIN patients p ON p.id = pr.patient_id
      WHERE pr.id = $1 AND pr.pharmacy_id = $2
    `, [id.data, pharmacyId]);
    if (!prescription.rows.length) return res.status(404).json({ error: 'Prescription not found.' });

    const items = await pool.query(`
      SELECT pi.*
      FROM prescription_items pi
      JOIN prescriptions pr ON pr.id = pi.prescription_id
      WHERE pr.id = $1 AND pr.pharmacy_id = $2
      ORDER BY pi.id
    `, [id.data, pharmacyId]);
    res.json({ prescription: prescription.rows[0], items: items.rows });
  } catch (err) {
    console.error('[prescriptions] detail failed:', err);
    res.status(500).json({ error: 'Could not load prescription.' });
  }
});

app.patch('/api/prescriptions/:id', auth, prescriptionWriter, async (req, res) => {
  const id = z.coerce.number().int().positive().safeParse(req.params.id);
  const input = z.object({ status: z.enum(['OPEN', 'DISPENSED', 'CANCELLED']) }).safeParse(req.body);
  if (!id.success || !input.success) return res.status(422).json({ error: 'Invalid prescription status update.' });
  try {
    const pharmacyId = await currentPharmacyId(req.session.user.id);
    const updated = await pool.query(`
      UPDATE prescriptions
      SET status = $1, updated_at = now()
      WHERE id = $2 AND pharmacy_id = $3
      RETURNING id, status
    `, [input.data.status, id.data, pharmacyId]);
    if (!updated.rows.length) return res.status(404).json({ error: 'Prescription not found.' });
    res.json(updated.rows[0]);
  } catch (err) {
    console.error('[prescriptions] status update failed:', err);
    res.status(500).json({ error: 'Could not update prescription.' });
  }
});

app.get('/api/reminders', auth, async (req, res) => {
  try {
    const pharmacyId = await currentPharmacyId(req.session.user.id);
    const { rows } = await pool.query(`
      SELECT r.*, p.full_name AS patient_name, ph.name AS pharmacy_name
      FROM reminders r
      JOIN patients p ON p.id = r.patient_id
      JOIN pharmacies ph ON ph.id = r.pharmacy_id
      WHERE r.pharmacy_id = $1
      ORDER BY r.first_dose_at DESC, r.id DESC
    `, [pharmacyId]);
    res.json(rows);
  } catch (err) {
    console.error('[reminders] list failed:', err);
    res.status(500).json({ error: 'Could not load reminders.' });
  }
});

app.post('/api/reminders', auth, prescriptionWriter, async (req, res) => {
  const input = z.object({
    patient_id: z.coerce.number().int().positive(),
    prescription_id: z.coerce.number().int().positive(),
    medicine_name: z.string().trim().min(1),
    dosage_instructions: z.string().trim().nullable().optional(),
    phone: z.string().min(1),
    first_dose_at: z.string().datetime(),
    interval_minutes: z.coerce.number().int().positive(),
    total_doses: z.coerce.number().int().positive()
  }).safeParse(req.body);
  if (!input.success) return res.status(422).json({ error: 'Reminder schedule is invalid.' });

  const phone = normalizePhone(input.data.phone);
  if (!phone) return res.status(422).json({ error: 'Invalid reminder phone number.' });

  try {
    const pharmacyId = await currentPharmacyId(req.session.user.id);
    const parent = await pool.query(`
      SELECT p.id
      FROM patients p
      JOIN prescriptions pr ON pr.patient_id = p.id AND pr.pharmacy_id = p.pharmacy_id
      WHERE p.id = $1 AND p.pharmacy_id = $2 AND pr.id = $3
    `, [input.data.patient_id, pharmacyId, input.data.prescription_id]);
    if (!parent.rows.length) return res.status(404).json({ error: 'Prescription and patient were not found in this pharmacy.' });

    const { rows } = await pool.query(`
      INSERT INTO reminders
        (pharmacy_id, patient_id, prescription_id, medicine_name, dosage_instructions, phone,
         first_dose_at, interval_minutes, total_doses, created_by)
      VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
      RETURNING id
    `, [
      pharmacyId,
      input.data.patient_id,
      input.data.prescription_id,
      input.data.medicine_name,
      input.data.dosage_instructions || null,
      phone,
      input.data.first_dose_at,
      input.data.interval_minutes,
      input.data.total_doses,
      req.session.user.id
    ]);
    res.status(201).json({ id: rows[0].id });
  } catch (err) {
    console.error('[reminders] create failed:', err);
    res.status(500).json({ error: 'Could not create reminder.' });
  }
});

app.get('/api/pharmacies/public', async (req, res) => {
  const { rows } = await pool.query('SELECT slug, name, city FROM pharmacies WHERE slug IS NOT NULL ORDER BY name');
  res.json(rows);
});

app.get('/api/health', async (_req, res) => {
  try {
    await pool.query('SELECT 1');
    res.json({ ok: true });
  } catch (err) {
    console.error('[health] database check failed:', err);
    res.status(503).json({ ok: false, error: 'Database unavailable.' });
  }
});

app.use((err, _req, res, next) => {
  if (err?.code === 'CORS_ORIGIN_DENIED') {
    console.warn('[CORS] Rejected request from an origin not listed in FRONTEND_ORIGIN.');
    return res.status(403).json({ error: 'This website is not allowed to access the API.' });
  }
  return next(err);
});

const port = Number(process.env.PORT || 4000);
const server = app.listen(port, () => {
  console.log(`JM PHARMA API listening on port ${port}`);
  startReminderScheduler();
});

server.on('error', (err) => {
  if (err.code === 'EADDRINUSE') {
    console.error(`[server] Port ${port} is already in use. Stop the other process using it before starting JM PHARMA.`);
  } else {
    console.error('[server] Failed to start:', err);
  }
  process.exit(1);
});
