import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { pool } from './db.js';
import { splitAmount } from './insurance.js';
import { normalizePhone, sendSms } from './sms.js';
import { avatarUpload, patientAvatarUpload, deleteAvatarFile, UPLOADS_ROOT } from './uploads.js';
import { hashPassword, validatePassword } from './auth.js';
import path from 'node:path';

const auth = (req, res, next) => req.session?.user
  ? next()
  : res.status(401).json({ error: 'Authentication required.' });
const roles = (...allowed) => (req, res, next) => {
  if (!req.session?.user) return res.status(401).json({ error: 'Authentication required.' });
  return allowed.includes(req.session.user.role)
    ? next()
    : res.status(403).json({ error: 'You do not have permission for this action.' });
};
const intId = z.coerce.number().int().positive();
const dateString = z.string().date();

async function pharmacyIdFor(userId) {
  const { rows } = await pool.query('SELECT pharmacy_id FROM users WHERE id = $1', [userId]);
  return rows[0]?.pharmacy_id ?? null;
}

function reportError(res, label, error) {
  console.error(`[${label}]`, error);
  return res.status(500).json({ error: `Could not ${label}.` });
}

function handleUploadWith(upload) {
  return (req, res, next) => upload(req, res, (error) => {
    if (error) return res.status(error.status || 422).json({ error: error.message });
    next();
  });
}

const handleUpload = handleUploadWith(avatarUpload);
const handlePatientAvatarUpload = handleUploadWith(patientAvatarUpload);

async function patientPortalIdentity(req, res, next) {
  try {
    const { rows } = await pool.query(
      "SELECT id, pharmacy_id, avatar_path FROM patients WHERE access_token = $1 AND status = 'ACTIVE'",
      [req.params.token]
    );
    if (!rows.length) return res.status(404).json({ error: 'This link is invalid or has been revoked.' });
    req.portalPatient = rows[0];
    next();
  } catch (error) {
    reportError(res, 'load patient portal profile', error);
  }
}

function sendAvatarFile(res, relativePath) {
  if (!relativePath) return res.status(404).json({ error: 'Profile picture not found.' });
  const filePath = path.resolve(UPLOADS_ROOT, relativePath);
  if (!filePath.startsWith(`${UPLOADS_ROOT}${path.sep}`)) {
    return res.status(404).json({ error: 'Profile picture not found.' });
  }
  res.set('Cache-Control', 'private, no-store');
  res.sendFile(filePath, (error) => {
    if (!error || res.headersSent) return;
    if (error.statusCode !== 404) console.error('[load profile picture]', error);
    res.status(error.statusCode === 404 ? 404 : 500)
      .json({ error: error.statusCode === 404 ? 'Profile picture not found.' : 'Could not load profile picture.' });
  });
}

async function notifyPharmacyUsers(client, pharmacyId, allowedRoles, notification) {
  await client.query(`
    INSERT INTO notifications (pharmacy_id, user_id, kind, title, body, entity_type, entity_id)
    SELECT $1, id, $3, $4, $5, $6, $7
    FROM users
    WHERE pharmacy_id = $1 AND role = ANY($2::text[]) AND status = 'ACTIVE'
  `, [pharmacyId, allowedRoles, notification.kind, notification.title, notification.body,
    notification.entityType, notification.entityId]);
}

export function registerPageRoutes(app) {
  app.get('/api/profile/avatar', auth, async (req, res) => {
    try {
      const { rows } = await pool.query('SELECT avatar_path FROM users WHERE id = $1', [req.session.user.id]);
      if (!rows.length) return res.status(404).json({ error: 'User not found.' });
      sendAvatarFile(res, rows[0].avatar_path);
    } catch (error) { reportError(res, 'load profile picture', error); }
  });

  app.get('/api/users/:id/avatar', auth, async (req, res) => {
    const id = intId.safeParse(req.params.id);
    if (!id.success) return res.status(422).json({ error: 'Invalid user ID.' });
    try {
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      const { rows } = await pool.query(
        "SELECT avatar_path FROM users WHERE id = $1 AND pharmacy_id = $2 AND status = 'ACTIVE'",
        [id.data, pharmacyId]
      );
      if (!rows.length) return res.status(404).json({ error: 'User not found.' });
      sendAvatarFile(res, rows[0].avatar_path);
    } catch (error) { reportError(res, 'load user picture', error); }
  });

  app.get('/api/patients/:id/avatar', auth, async (req, res) => {
    const id = intId.safeParse(req.params.id);
    if (!id.success) return res.status(422).json({ error: 'Invalid patient ID.' });
    try {
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      const { rows } = await pool.query(
        "SELECT avatar_path FROM patients WHERE id = $1 AND pharmacy_id = $2 AND status = 'ACTIVE'",
        [id.data, pharmacyId]
      );
      if (!rows.length) return res.status(404).json({ error: 'Patient not found.' });
      sendAvatarFile(res, rows[0].avatar_path);
    } catch (error) { reportError(res, 'load patient picture', error); }
  });

  app.get('/api/patient-portal/:token/avatar', patientPortalIdentity, (req, res) => {
    sendAvatarFile(res, req.portalPatient.avatar_path);
  });

  app.get('/api/patient-portal/:token/avatar/users/:userId', patientPortalIdentity, async (req, res) => {
    const userId = intId.safeParse(req.params.userId);
    if (!userId.success) return res.status(422).json({ error: 'Invalid user ID.' });
    try {
      const { rows } = await pool.query(
        "SELECT avatar_path FROM users WHERE id = $1 AND pharmacy_id = $2 AND status = 'ACTIVE'",
        [userId.data, req.portalPatient.pharmacy_id]
      );
      if (!rows.length) return res.status(404).json({ error: 'Pharmacy user not found.' });
      sendAvatarFile(res, rows[0].avatar_path);
    } catch (error) { reportError(res, 'load pharmacist picture', error); }
  });

  app.post('/api/patient-portal/:token/avatar', patientPortalIdentity, handlePatientAvatarUpload, async (req, res) => {
    if (!req.file) return res.status(422).json({ error: 'Select an image to upload.' });
    const relativePath = path.relative(UPLOADS_ROOT, req.file.path);
    try {
      const { rows } = await pool.query(`
        UPDATE patients
        SET avatar_path = $1, avatar_updated_at = now()
        WHERE id = $2 AND access_token = $3 AND status = 'ACTIVE'
        RETURNING avatar_path
      `, [relativePath, req.portalPatient.id, req.params.token]);
      if (!rows.length) {
        deleteAvatarFile(relativePath);
        return res.status(404).json({ error: 'This link is invalid or has been revoked.' });
      }
      deleteAvatarFile(req.portalPatient.avatar_path);
      res.json({ avatar_path: rows[0].avatar_path });
    } catch (error) {
      deleteAvatarFile(relativePath);
      reportError(res, 'save patient picture', error);
    }
  });

  app.delete('/api/patient-portal/:token/avatar', patientPortalIdentity, async (req, res) => {
    try {
      const { rows } = await pool.query(`
        UPDATE patients
        SET avatar_path = NULL, avatar_updated_at = NULL
        WHERE id = $1 AND access_token = $2 AND status = 'ACTIVE'
        RETURNING id
      `, [req.portalPatient.id, req.params.token]);
      if (!rows.length) return res.status(404).json({ error: 'This link is invalid or has been revoked.' });
      deleteAvatarFile(req.portalPatient.avatar_path);
      res.json({ ok: true });
    } catch (error) { reportError(res, 'remove patient picture', error); }
  });

  app.patch('/api/profile', auth, async (req, res) => {
    const input = z.object({
      name: z.string().trim().min(2).max(120).optional(),
      job_title: z.string().trim().max(120).nullable().optional(),
      license_number: z.string().trim().max(120).nullable().optional(),
      phone: z.string().trim().max(40).nullable().optional()
    }).safeParse(req.body);
    if (!input.success) return res.status(422).json({ error: 'Profile details are invalid.' });
    try {
      const fields = Object.entries(input.data).filter(([, value]) => value !== undefined);
      if (!fields.length) return res.status(422).json({ error: 'No profile changes were provided.' });
      const values = fields.map(([, value]) => value || null);
      const set = fields.map(([key], index) => `${key} = $${index + 1}`).join(', ');
      const { rows } = await pool.query(
        `UPDATE users SET ${set} WHERE id = $${values.length + 1}
         RETURNING id, name, email, role, phone, job_title, license_number, avatar_path, pharmacy_id`,
        [...values, req.session.user.id]
      );
      res.json({ user: rows[0] });
    } catch (error) { reportError(res, 'update profile', error); }
  });

  app.post('/api/profile/avatar', auth, handleUpload, async (req, res) => {
    if (!req.file) return res.status(422).json({ error: 'Select an image to upload.' });
    try {
      const { rows } = await pool.query('SELECT avatar_path FROM users WHERE id = $1', [req.session.user.id]);
      const oldPath = rows[0]?.avatar_path;
      const relativePath = path.relative(UPLOADS_ROOT, req.file.path);
      await pool.query(
        'UPDATE users SET avatar_path = $1, avatar_updated_at = now() WHERE id = $2',
        [relativePath, req.session.user.id]
      );
      deleteAvatarFile(oldPath);
      res.json({ avatar_path: relativePath });
    } catch (error) {
      deleteAvatarFile(path.relative(UPLOADS_ROOT, req.file.path));
      reportError(res, 'save profile picture', error);
    }
  });

  app.delete('/api/profile/avatar', auth, async (req, res) => {
    try {
      const { rows } = await pool.query(
        'UPDATE users SET avatar_path = NULL, avatar_updated_at = NULL WHERE id = $1 RETURNING avatar_path',
        [req.session.user.id]
      );
      if (!rows.length) return res.status(404).json({ error: 'User not found.' });
      res.json({ ok: true });
    } catch (error) { reportError(res, 'remove profile picture', error); }
  });

  app.post('/api/auth/change-password', auth, async (req, res) => {
    const input = z.object({
      currentPassword: z.string().min(1),
      newPassword: z.string().min(10).max(200)
    }).safeParse(req.body);
    if (!input.success) return res.status(422).json({ error: 'Enter your current password and a new password of at least 10 characters.' });
    try {
      const { rows } = await pool.query('SELECT email, password_hash FROM users WHERE id = $1', [req.session.user.id]);
      if (!rows.length || !await bcrypt.compare(input.data.currentPassword, rows[0].password_hash)) {
        return res.status(400).json({ error: 'Current password is incorrect.' });
      }
      const passwordError = validatePassword(input.data.newPassword, rows[0].email);
      if (passwordError) return res.status(422).json({ error: passwordError });
      await pool.query(
        'UPDATE users SET password_hash = $1, must_change_password = false WHERE id = $2',
        [await hashPassword(input.data.newPassword), req.session.user.id]
      );
      if (req.session.user.must_change_password) req.session.user.must_change_password = false;
      res.json({ ok: true });
    } catch (error) { reportError(res, 'change password', error); }
  });

  app.get('/api/pharmacy', auth, async (req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT p.* FROM pharmacies p JOIN users u ON u.pharmacy_id = p.id WHERE u.id = $1`,
        [req.session.user.id]
      );
      res.json({ pharmacy: rows[0] || null });
    } catch (error) { reportError(res, 'load pharmacy', error); }
  });

  app.patch('/api/pharmacy', roles('OWNER'), async (req, res) => {
    const input = z.object({
      name: z.string().trim().min(2).max(160).optional(),
      legal_name: z.string().trim().max(160).nullable().optional(),
      address: z.string().trim().max(300).nullable().optional(),
      city: z.string().trim().max(120).nullable().optional(),
      country: z.string().trim().min(2).max(100).optional(),
      phone: z.string().trim().max(40).nullable().optional(),
      email: z.union([z.string().email(), z.literal('')]).nullable().optional(),
      license_number: z.string().trim().max(120).nullable().optional(),
      tax_id: z.string().trim().max(120).nullable().optional(),
      slug: z.string().trim().regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/).nullable().optional(),
      patient_self_registration: z.boolean().optional()
    }).safeParse(req.body);
    if (!input.success) return res.status(422).json({ error: 'Pharmacy details are invalid.' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      let { rows } = await client.query('SELECT pharmacy_id FROM users WHERE id = $1 FOR UPDATE', [req.session.user.id]);
      let pharmacyId = rows[0]?.pharmacy_id;
      if (!pharmacyId) {
        const created = await client.query(
          'INSERT INTO pharmacies (name, created_by) VALUES ($1, $2) RETURNING id',
          [input.data.name || 'My Pharmacy', req.session.user.id]
        );
        pharmacyId = created.rows[0].id;
        await client.query('UPDATE users SET pharmacy_id = $1 WHERE id = $2', [pharmacyId, req.session.user.id]);
      }
      const entries = Object.entries(input.data);
      if (entries.length) {
        const assignments = entries.map(([key], index) => `${key} = $${index + 1}`).concat('updated_at = now()');
        await client.query(
          `UPDATE pharmacies SET ${assignments.join(', ')} WHERE id = $${entries.length + 1}`,
          [...entries.map(([, value]) => value || null), pharmacyId]
        );
      }
      const result = await client.query('SELECT * FROM pharmacies WHERE id = $1', [pharmacyId]);
      await client.query('COMMIT');
      res.json({ pharmacy: result.rows[0] });
    } catch (error) {
      await client.query('ROLLBACK');
      if (error.code === '23505') return res.status(409).json({ error: 'That pharmacy URL slug is already in use.' });
      reportError(res, 'save pharmacy', error);
    } finally { client.release(); }
  });

  app.get('/api/pharmacy/public/:slug', async (req, res) => {
    try {
      const { rows } = await pool.query(
        `SELECT name, city, address, slug FROM pharmacies
         WHERE slug = $1 AND patient_self_registration = true`,
        [req.params.slug]
      );
      if (!rows.length) return res.status(404).json({ error: 'Registration is not available for this pharmacy.' });
      res.json({ pharmacy: rows[0] });
    } catch (error) { reportError(res, 'load public pharmacy', error); }
  });

  app.get('/api/medicines', auth, async (req, res) => {
    try {
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      const search = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      const { rows } = await pool.query(`
        SELECT m.*, COALESCE(SUM(b.quantity), 0)::int AS stock
        FROM medicines m LEFT JOIN batches b ON b.medicine_id = m.id AND b.pharmacy_id = m.pharmacy_id
        WHERE m.pharmacy_id = $1 AND ($2 = '' OR m.name ILIKE '%' || $2 || '%' OR m.sku ILIKE '%' || $2 || '%')
        GROUP BY m.id ORDER BY m.name
      `, [pharmacyId, search]);
      res.json(rows);
    } catch (error) { reportError(res, 'load medicines', error); }
  });

  app.post('/api/medicines', roles('OWNER'), async (req, res) => {
    const input = z.object({
      name: z.string().trim().min(2).max(160),
      sku: z.string().trim().min(1).max(80).regex(/^[A-Za-z0-9_-]+$/),
      category: z.string().trim().min(1).max(100).default('General'),
      unit: z.string().trim().min(1).max(40).default('unit'),
      reorder_level: z.coerce.number().int().min(0).default(10)
    }).safeParse(req.body);
    if (!input.success) return res.status(422).json({ error: 'Medicine details are invalid.' });
    try {
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      const { rows } = await pool.query(`
        INSERT INTO medicines (pharmacy_id, name, sku, category, unit, reorder_level)
        VALUES ($1, $2, $3, $4, $5, $6) RETURNING *
      `, [pharmacyId, input.data.name, input.data.sku, input.data.category, input.data.unit, input.data.reorder_level]);
      res.status(201).json(rows[0]);
    } catch (error) {
      if (error.code === '23505') return res.status(409).json({ error: 'That SKU is already in use.' });
      reportError(res, 'create medicine', error);
    }
  });

  app.delete('/api/medicines/:id', roles('OWNER'), async (req, res) => {
    const id = intId.safeParse(req.params.id);
    if (!id.success) return res.status(422).json({ error: 'Invalid medicine ID.' });
    try {
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      const result = await pool.query('DELETE FROM medicines WHERE id = $1 AND pharmacy_id = $2 RETURNING id', [id.data, pharmacyId]);
      if (!result.rows.length) return res.status(404).json({ error: 'Medicine not found.' });
      res.json({ ok: true });
    } catch (error) {
      if (error.code === '23503') return res.status(409).json({ error: 'This medicine has sales or prescriptions and cannot be deleted.' });
      reportError(res, 'delete medicine', error);
    }
  });

  app.get('/api/batches', auth, async (req, res) => {
    try {
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      const search = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      const { rows } = await pool.query(`
        SELECT b.*, m.name AS medicine_name, m.sku
        FROM batches b JOIN medicines m ON m.id = b.medicine_id AND m.pharmacy_id = b.pharmacy_id
        WHERE b.pharmacy_id = $1 AND ($2 = '' OR m.name ILIKE '%' || $2 || '%' OR m.sku ILIKE '%' || $2 || '%' OR b.batch_number ILIKE '%' || $2 || '%')
        ORDER BY b.expiry_date, b.id
      `, [pharmacyId, search]);
      res.json(rows);
    } catch (error) { reportError(res, 'load batches', error); }
  });

  app.post('/api/batches', roles('OWNER', 'PHARMACIST'), async (req, res) => {
    const input = z.object({
      medicine_id: z.coerce.number().int().positive(),
      batch_number: z.string().trim().min(1).max(100),
      quantity: z.coerce.number().int().positive(),
      expiry_date: dateString,
      cost_price: z.coerce.number().finite().min(0),
      selling_price: z.coerce.number().finite().min(0)
    }).safeParse(req.body);
    if (!input.success) return res.status(422).json({ error: 'Batch details are invalid.' });
    try {
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      const medicine = await pool.query('SELECT id FROM medicines WHERE id = $1 AND pharmacy_id = $2', [input.data.medicine_id, pharmacyId]);
      if (!medicine.rows.length) return res.status(404).json({ error: 'Medicine not found in this pharmacy.' });
      const { rows } = await pool.query(`
        INSERT INTO batches (pharmacy_id, medicine_id, batch_number, quantity, expiry_date, cost_price, selling_price)
        VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING *
      `, [pharmacyId, input.data.medicine_id, input.data.batch_number, input.data.quantity, input.data.expiry_date, input.data.cost_price, input.data.selling_price]);
      res.status(201).json(rows[0]);
    } catch (error) { reportError(res, 'receive stock', error); }
  });

  app.get('/api/sales', auth, async (req, res) => {
    try {
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      const { rows } = await pool.query(`
        SELECT s.*, m.name AS medicine_name, u.name AS sold_by_name, p.full_name AS patient_name
        FROM sales s JOIN medicines m ON m.id = s.medicine_id
        LEFT JOIN users u ON u.id = s.sold_by
        LEFT JOIN patients p ON p.id = s.patient_id
        WHERE s.pharmacy_id = $1 ORDER BY s.created_at DESC, s.id DESC LIMIT 500
      `, [pharmacyId]);
      res.json(rows);
    } catch (error) { reportError(res, 'load sales', error); }
  });

  app.post('/api/sales', roles('OWNER', 'PHARMACIST', 'STAFF'), async (req, res) => {
    const input = z.object({
      batch_id: z.coerce.number().int().positive(),
      quantity: z.coerce.number().int().positive(),
      patient_id: z.coerce.number().int().positive().nullable().optional(),
      payment_method: z.enum(['CASH', 'MOBILE_MONEY', 'CARD', 'INSURANCE']).default('CASH'),
      insurance_id: z.coerce.number().int().positive().nullable().optional(),
      insurance_member_number: z.string().trim().max(120).nullable().optional()
    }).safeParse(req.body);
    if (!input.success) return res.status(422).json({ error: 'Sale details are invalid.' });
    const pharmacyId = await pharmacyIdFor(req.session.user.id);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const batch = await client.query(`
        SELECT b.*, m.id AS medicine_id
        FROM batches b JOIN medicines m ON m.id = b.medicine_id AND m.pharmacy_id = b.pharmacy_id
        WHERE b.id = $1 AND b.pharmacy_id = $2 FOR UPDATE OF b
      `, [input.data.batch_id, pharmacyId]);
      if (!batch.rows.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Batch not found in this pharmacy.' });
      }
      const b = batch.rows[0];
      if (new Date(`${b.expiry_date.toISOString?.().slice(0, 10) || b.expiry_date}`) < new Date(new Date().toISOString().slice(0, 10))) {
        await client.query('ROLLBACK');
        return res.status(422).json({ error: 'Expired stock cannot be sold.' });
      }
      if (b.quantity < input.data.quantity) {
        await client.query('ROLLBACK');
        return res.status(422).json({ error: 'Not enough stock in this batch.' });
      }

      let patientId = input.data.patient_id || null;
      if (patientId) {
        const patient = await client.query('SELECT id FROM patients WHERE id = $1 AND pharmacy_id = $2 AND status = $3', [patientId, pharmacyId, 'ACTIVE']);
        if (!patient.rows.length) {
          await client.query('ROLLBACK');
          return res.status(404).json({ error: 'Active patient not found in this pharmacy.' });
        }
      }
      let insurance = null;
      if (input.data.payment_method === 'INSURANCE') {
        if (!patientId || !input.data.insurance_id) {
          await client.query('ROLLBACK');
          return res.status(422).json({ error: 'Select a patient and insurance provider for an insured sale.' });
        }
        const result = await client.query('SELECT * FROM insurances WHERE id = $1 AND pharmacy_id = $2 AND active = true', [input.data.insurance_id, pharmacyId]);
        insurance = result.rows[0];
        if (!insurance) {
          await client.query('ROLLBACK');
          return res.status(404).json({ error: 'Active insurance provider not found in this pharmacy.' });
        }
      }

      const total = Number((Number(b.selling_price) * input.data.quantity).toFixed(2));
      const shares = splitAmount(total, insurance, input.data.insurance_member_number);
      const receiptNumber = `MF-${Date.now()}-${crypto.randomBytes(3).toString('hex').toUpperCase()}`;
      const inserted = await client.query(`
        INSERT INTO sales
          (pharmacy_id, receipt_number, medicine_id, batch_id, quantity, unit_price, total, sold_by, patient_id,
           payment_method, insurance_id, insurance_member_number, patient_contribution, insurance_contribution, claim_status)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)
        RETURNING id, receipt_number, total, patient_contribution, insurance_contribution
      `, [pharmacyId, receiptNumber, b.medicine_id, b.id, input.data.quantity, b.selling_price, total,
        req.session.user.id, patientId, input.data.payment_method, insurance?.id || null,
        input.data.insurance_member_number || null, shares.patient, shares.insurer, shares.claimStatus]);
      await client.query('UPDATE batches SET quantity = quantity - $1 WHERE id = $2', [input.data.quantity, b.id]);
      await client.query('COMMIT');
      res.status(201).json(inserted.rows[0]);
    } catch (error) {
      await client.query('ROLLBACK');
      reportError(res, 'record sale', error);
    } finally { client.release(); }
  });

  app.get('/api/insurances', auth, async (req, res) => {
    try {
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      const { rows } = await pool.query('SELECT * FROM insurances WHERE pharmacy_id = $1 ORDER BY name', [pharmacyId]);
      res.json(rows);
    } catch (error) { reportError(res, 'load insurances', error); }
  });

  app.post('/api/insurances', roles('OWNER', 'PHARMACIST'), async (req, res) => {
    const input = insuranceSchema.safeParse(req.body);
    if (!input.success) return res.status(422).json({ error: 'Insurance details are invalid.' });
    try {
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      const { rows } = await pool.query(`
        INSERT INTO insurances
          (pharmacy_id, code, name, contact_phone, contact_email, billing_model, coverage_percent, member_id_label, notes, active)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *
      `, [pharmacyId, input.data.code.toUpperCase(), input.data.name, input.data.contact_phone || null,
        input.data.contact_email || null, input.data.billing_model, input.data.coverage_percent,
        input.data.member_id_label, input.data.notes || null, input.data.active]);
      res.status(201).json(rows[0]);
    } catch (error) {
      if (error.code === '23505') return res.status(409).json({ error: 'An insurance provider with that code already exists.' });
      reportError(res, 'create insurance', error);
    }
  });

  app.patch('/api/insurances/:id', roles('OWNER', 'PHARMACIST'), async (req, res) => {
    const id = intId.safeParse(req.params.id);
    const input = insuranceSchema.partial().safeParse(req.body);
    if (!id.success || !input.success || !Object.keys(input.data).length) return res.status(422).json({ error: 'Insurance update is invalid.' });
    try {
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      const fields = Object.entries(input.data).filter(([key]) => key !== 'code');
      if (input.data.code !== undefined) fields.push(['code', input.data.code.toUpperCase()]);
      const set = fields.map(([key], index) => `${key} = $${index + 1}`).concat('updated_at = now()').join(', ');
      const { rows } = await pool.query(
        `UPDATE insurances SET ${set} WHERE id = $${fields.length + 1} AND pharmacy_id = $${fields.length + 2} RETURNING *`,
        [...fields.map(([, value]) => value || null), id.data, pharmacyId]
      );
      if (!rows.length) return res.status(404).json({ error: 'Insurance provider not found.' });
      res.json(rows[0]);
    } catch (error) { reportError(res, 'update insurance', error); }
  });

  app.get('/api/insurance-claims', roles('OWNER', 'PHARMACIST'), async (req, res) => {
    try {
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      const { rows } = await pool.query(`
        SELECT c.*, i.code AS insurance_code, i.name AS insurance_name
        FROM insurance_claims c JOIN insurances i ON i.id = c.insurance_id
        WHERE c.pharmacy_id = $1 ORDER BY c.created_at DESC
      `, [pharmacyId]);
      res.json(rows);
    } catch (error) { reportError(res, 'load insurance claims', error); }
  });

  app.get('/api/insurance-claims/preview', roles('OWNER', 'PHARMACIST'), async (req, res) => {
    const input = claimPeriodSchema.safeParse(req.query);
    if (!input.success) return res.status(422).json({ error: 'Select a valid insurer and date range.' });
    try {
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      const summary = await pool.query(`
        SELECT COUNT(*)::int AS line_count,
               COALESCE(SUM(s.insurance_contribution),0)::numeric(14,2) AS total_claimed
        FROM sales s
        WHERE s.pharmacy_id = $1 AND s.insurance_id = $2 AND s.claim_status = 'PENDING'
          AND s.created_at::date BETWEEN $3::date AND $4::date
          AND NOT EXISTS (SELECT 1 FROM insurance_claim_lines l WHERE l.sale_id = s.id)
      `, [pharmacyId, input.data.insurance_id, input.data.period_start, input.data.period_end]);
      res.json(summary.rows[0]);
    } catch (error) { reportError(res, 'preview insurance claim', error); }
  });

  app.post('/api/insurance-claims', roles('OWNER', 'PHARMACIST'), async (req, res) => {
    const input = claimPeriodSchema.extend({
      reference_number: z.string().trim().max(120).nullable().optional(),
      notes: z.string().trim().max(2000).nullable().optional()
    }).safeParse(req.body);
    if (!input.success) return res.status(422).json({ error: 'Claim details are invalid.' });
    const pharmacyId = await pharmacyIdFor(req.session.user.id);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const insurer = await client.query('SELECT id FROM insurances WHERE id = $1 AND pharmacy_id = $2 AND active = true', [input.data.insurance_id, pharmacyId]);
      if (!insurer.rows.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Active insurance provider not found.' });
      }
      const sales = await client.query(`
        SELECT s.id, s.total, s.insurance_contribution
        FROM sales s
        WHERE s.pharmacy_id = $1 AND s.insurance_id = $2 AND s.claim_status = 'PENDING'
          AND s.created_at::date BETWEEN $3::date AND $4::date
          AND NOT EXISTS (SELECT 1 FROM insurance_claim_lines l WHERE l.sale_id = s.id)
        FOR UPDATE
      `, [pharmacyId, input.data.insurance_id, input.data.period_start, input.data.period_end]);
      if (!sales.rows.length) {
        await client.query('ROLLBACK');
        return res.status(422).json({ error: 'There are no unclaimed pending sales in this period.' });
      }
      const totalAmount = sales.rows.reduce((sum, sale) => sum + Number(sale.total), 0);
      const claimedAmount = sales.rows.reduce((sum, sale) => sum + Number(sale.insurance_contribution || 0), 0);
      const claim = await client.query(`
        INSERT INTO insurance_claims
          (pharmacy_id, insurance_id, period_start, period_end, line_count, total_amount, claimed_amount,
           reference_number, notes, created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING *
      `, [pharmacyId, input.data.insurance_id, input.data.period_start, input.data.period_end,
        sales.rows.length, totalAmount, claimedAmount, input.data.reference_number || null,
        input.data.notes || null, req.session.user.id]);
      for (const sale of sales.rows) {
        await client.query('INSERT INTO insurance_claim_lines (claim_id, sale_id, claimed_amount) VALUES ($1,$2,$3)',
          [claim.rows[0].id, sale.id, sale.insurance_contribution]);
      }
      await client.query('COMMIT');
      res.status(201).json({
        claim: claim.rows[0],
        line_count: sales.rows.length,
        total_claimed: claimedAmount
      });
    } catch (error) {
      await client.query('ROLLBACK');
      reportError(res, 'create insurance claim', error);
    } finally { client.release(); }
  });

  app.get('/api/insurance-claims/:id', roles('OWNER', 'PHARMACIST'), async (req, res) => {
    const id = intId.safeParse(req.params.id);
    if (!id.success) return res.status(422).json({ error: 'Invalid claim ID.' });
    try {
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      const claim = await pool.query(`
        SELECT c.*, i.code AS insurance_code, i.name AS insurance_name,
               i.contact_phone AS insurance_phone, i.contact_email AS insurance_email,
               i.member_id_label AS insurance_member_id_label
        FROM insurance_claims c JOIN insurances i ON i.id = c.insurance_id
        WHERE c.id = $1 AND c.pharmacy_id = $2
      `, [id.data, pharmacyId]);
      if (!claim.rows.length) return res.status(404).json({ error: 'Claim not found.' });
      const lines = await pool.query(`
        SELECT l.claimed_amount, s.receipt_number, s.created_at, s.quantity, s.unit_price, s.total,
               s.insurance_member_number, p.full_name AS patient_name, p.national_id,
               m.name AS medicine_name
        FROM insurance_claim_lines l
        JOIN sales s ON s.id = l.sale_id
        JOIN medicines m ON m.id = s.medicine_id
        LEFT JOIN patients p ON p.id = s.patient_id
        WHERE l.claim_id = $1 ORDER BY s.created_at, s.id
      `, [id.data]);
      res.json({ claim: claim.rows[0], lines: lines.rows });
    } catch (error) { reportError(res, 'load insurance claim', error); }
  });

  app.patch('/api/insurance-claims/:id', roles('OWNER', 'PHARMACIST'), async (req, res) => {
    const id = intId.safeParse(req.params.id);
    const input = z.object({
      status: z.enum(['SUBMITTED', 'PAID', 'PARTIALLY_PAID', 'REJECTED']),
      paid_amount: z.coerce.number().positive().optional(),
      rejection_reason: z.string().trim().max(1000).nullable().optional()
    }).safeParse(req.body);
    if (!id.success || !input.success) return res.status(422).json({ error: 'Claim status update is invalid.' });
    const pharmacyId = await pharmacyIdFor(req.session.user.id);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const current = await client.query('SELECT * FROM insurance_claims WHERE id = $1 AND pharmacy_id = $2 FOR UPDATE', [id.data, pharmacyId]);
      if (!current.rows.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Claim not found.' });
      }
      const claim = current.rows[0];
      const allowed = {
        DRAFT: ['SUBMITTED'],
        SUBMITTED: ['PAID', 'PARTIALLY_PAID', 'REJECTED'],
        PARTIALLY_PAID: ['PAID', 'PARTIALLY_PAID', 'REJECTED']
      };
      if (!allowed[claim.status]?.includes(input.data.status)) {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: `Cannot change a ${claim.status} claim to ${input.data.status}.` });
      }
      const paidAmount = input.data.status === 'PAID' ? Number(claim.claimed_amount)
        : input.data.status === 'PARTIALLY_PAID' ? input.data.paid_amount
          : Number(claim.paid_amount);
      if (input.data.status === 'PARTIALLY_PAID' && (!paidAmount || paidAmount >= Number(claim.claimed_amount) || paidAmount <= Number(claim.paid_amount))) {
        await client.query('ROLLBACK');
        return res.status(422).json({ error: 'Partial payment must increase the paid total and remain below the claimed amount.' });
      }
      const updated = await client.query(`
        UPDATE insurance_claims
        SET status = $1,
            paid_amount = $2,
            rejection_reason = $3,
            submitted_at = CASE WHEN $1 = 'SUBMITTED' THEN now() ELSE submitted_at END,
            paid_at = CASE WHEN $1 = 'PAID' THEN now() ELSE paid_at END,
            updated_at = now()
        WHERE id = $4 RETURNING *
      `, [input.data.status, paidAmount, input.data.rejection_reason || null, id.data]);
      if (input.data.status === 'SUBMITTED') {
        await client.query(`UPDATE sales SET claim_status = 'SUBMITTED' WHERE id IN (SELECT sale_id FROM insurance_claim_lines WHERE claim_id = $1)`, [id.data]);
      } else if (input.data.status === 'PAID') {
        await client.query(`UPDATE sales SET claim_status = 'PAID' WHERE id IN (SELECT sale_id FROM insurance_claim_lines WHERE claim_id = $1)`, [id.data]);
      } else if (input.data.status === 'REJECTED') {
        await client.query(`UPDATE sales SET claim_status = 'REJECTED' WHERE id IN (SELECT sale_id FROM insurance_claim_lines WHERE claim_id = $1)`, [id.data]);
      }
      await client.query('COMMIT');
      res.json(updated.rows[0]);
    } catch (error) {
      await client.query('ROLLBACK');
      reportError(res, 'update insurance claim', error);
    } finally { client.release(); }
  });

  app.delete('/api/insurance-claims/:id', roles('OWNER', 'PHARMACIST'), async (req, res) => {
    const id = intId.safeParse(req.params.id);
    if (!id.success) return res.status(422).json({ error: 'Invalid claim ID.' });
    const pharmacyId = await pharmacyIdFor(req.session.user.id);
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const claim = await client.query('SELECT status FROM insurance_claims WHERE id = $1 AND pharmacy_id = $2 FOR UPDATE', [id.data, pharmacyId]);
      if (!claim.rows.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Claim not found.' });
      }
      if (claim.rows[0].status !== 'DRAFT') {
        await client.query('ROLLBACK');
        return res.status(409).json({ error: 'Only draft claims can be deleted.' });
      }
      await client.query('DELETE FROM insurance_claims WHERE id = $1', [id.data]);
      await client.query('COMMIT');
      res.json({ ok: true });
    } catch (error) {
      await client.query('ROLLBACK');
      reportError(res, 'delete insurance claim', error);
    } finally { client.release(); }
  });

  app.get('/api/reports/stock', roles('OWNER', 'PHARMACIST'), async (req, res) => {
    try {
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      const { rows } = await pool.query(`
        SELECT m.id, m.name, m.sku, m.reorder_level,
               COALESCE(SUM(b.quantity), 0)::int AS stock,
               COALESCE(SUM(b.quantity * b.cost_price), 0)::numeric(14,2) AS stock_value
        FROM medicines m LEFT JOIN batches b ON b.medicine_id = m.id AND b.pharmacy_id = m.pharmacy_id
        WHERE m.pharmacy_id = $1 GROUP BY m.id ORDER BY m.name
      `, [pharmacyId]);
      res.json(rows);
    } catch (error) { reportError(res, 'load stock report', error); }
  });

  app.get('/api/users', roles('OWNER'), async (req, res) => {
    try {
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      const { rows } = await pool.query(`
        SELECT id, name, email, role, status, approval_status, created_at
        FROM users WHERE pharmacy_id = $1 ORDER BY name
      `, [pharmacyId]);
      res.json(rows);
    } catch (error) { reportError(res, 'load users', error); }
  });

  app.get('/api/users/pending', roles('OWNER'), async (req, res) => {
    try {
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      const { rows } = await pool.query(`
        SELECT id, name, email, role, status, approval_status, approval_requested_at
        FROM users WHERE pharmacy_id = $1 AND approval_status = 'PENDING'
        ORDER BY approval_requested_at, id
      `, [pharmacyId]);
      res.json(rows);
    } catch (error) { reportError(res, 'load pending users', error); }
  });

  app.post('/api/users', roles('OWNER'), async (req, res) => {
    const input = z.object({
      name: z.string().trim().min(2).max(120),
      email: z.string().email().transform((value) => value.toLowerCase()),
      password: z.string().min(10).max(200),
      role: z.enum(['PHARMACIST', 'STAFF'])
    }).safeParse(req.body);
    if (!input.success) return res.status(422).json({ error: 'User details are invalid.' });
    const passwordError = validatePassword(input.data.password, input.data.email);
    if (passwordError) return res.status(422).json({ error: passwordError });
    try {
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      const { rows } = await pool.query(`
        INSERT INTO users (name, email, password_hash, role, pharmacy_id, created_by, approval_status)
        VALUES ($1, $2, $3, $4, $5, $6, 'APPROVED')
        RETURNING id, name, email, role, status, approval_status
      `, [input.data.name, input.data.email, await hashPassword(input.data.password), input.data.role, pharmacyId, req.session.user.id]);
      res.status(201).json({ user: rows[0] });
    } catch (error) {
      if (error.code === '23505') return res.status(409).json({ error: 'That email address is already registered.' });
      reportError(res, 'create user', error);
    }
  });

  app.post('/api/users/:id/approve', roles('OWNER'), async (req, res) => {
    await updateUserApproval(req, res, 'APPROVED', null);
  });
  app.post('/api/users/:id/reject', roles('OWNER'), async (req, res) => {
    const reason = z.object({ reason: z.string().trim().max(1000).nullable().optional() }).safeParse(req.body);
    if (!reason.success) return res.status(422).json({ error: 'Invalid rejection reason.' });
    await updateUserApproval(req, res, 'REJECTED', reason.data.reason || null);
  });

  app.get('/api/patients', auth, async (req, res) => {
    try {
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      const search = typeof req.query.q === 'string' ? req.query.q.trim() : '';
      const status = z.enum(['ACTIVE', 'ARCHIVED']).or(z.literal('')).safeParse(req.query.status ?? 'ACTIVE');
      if (!status.success) return res.status(422).json({ error: 'Invalid patient status filter.' });
      const { rows } = await pool.query(`
        SELECT p.*, i.code AS insurance_code, i.name AS insurance_name
        FROM patients p LEFT JOIN insurances i ON i.id = p.insurance_id AND i.pharmacy_id = p.pharmacy_id
        WHERE p.pharmacy_id = $1
          AND ($2 = '' OR p.full_name ILIKE '%' || $2 || '%' OR COALESCE(p.phone,'') ILIKE '%' || $2 || '%'
               OR COALESCE(p.email,'') ILIKE '%' || $2 || '%' OR COALESCE(p.national_id,'') ILIKE '%' || $2 || '%')
          AND ($3 = '' OR p.status = $3)
        ORDER BY p.full_name
      `, [pharmacyId, search, status.data]);
      res.json(rows);
    } catch (error) { reportError(res, 'load patients', error); }
  });

  app.post('/api/patients', auth, async (req, res) => {
    const input = patientSchema.safeParse(req.body);
    if (!input.success) return res.status(422).json({ error: 'Patient details are invalid.' });
    try {
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      if (input.data.insurance_id && !(await insuranceBelongsToPharmacy(input.data.insurance_id, pharmacyId))) {
        return res.status(422).json({ error: 'Select an insurance provider from this pharmacy.' });
      }
      const { rows } = await pool.query(`
        INSERT INTO patients
          (pharmacy_id, full_name, phone, email, national_id, date_of_birth, gender, address, allergies,
           chronic_conditions, notes, insurance_id, insurance_member_number, insurance_expires_at, created_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15) RETURNING id
      `, [pharmacyId, input.data.full_name, input.data.phone || null, input.data.email || null, input.data.national_id || null,
        input.data.date_of_birth || null, input.data.gender, input.data.address || null, input.data.allergies || null,
        input.data.chronic_conditions || null, input.data.notes || null, input.data.insurance_id || null,
        input.data.insurance_member_number || null, input.data.insurance_expires_at || null, req.session.user.id]);
      res.status(201).json({ id: rows[0].id });
    } catch (error) { reportError(res, 'register patient', error); }
  });

  app.get('/api/patients/:id', auth, async (req, res) => {
    const id = intId.safeParse(req.params.id);
    if (!id.success) return res.status(422).json({ error: 'Invalid patient ID.' });
    try {
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      const patient = await pool.query(`
        SELECT p.*, i.code AS insurance_code, i.name AS insurance_name, ph.name AS pharmacy_name, ph.phone AS pharmacy_phone
        FROM patients p
        JOIN pharmacies ph ON ph.id = p.pharmacy_id
        LEFT JOIN insurances i ON i.id = p.insurance_id AND i.pharmacy_id = p.pharmacy_id
        WHERE p.id = $1 AND p.pharmacy_id = $2
      `, [id.data, pharmacyId]);
      if (!patient.rows.length) return res.status(404).json({ error: 'Patient not found.' });
      const prescriptions = await pool.query(`
        SELECT pr.*, COALESCE(json_agg(pi ORDER BY pi.id) FILTER (WHERE pi.id IS NOT NULL), '[]'::json) AS items
        FROM prescriptions pr LEFT JOIN prescription_items pi ON pi.prescription_id = pr.id
        WHERE pr.patient_id = $1 AND pr.pharmacy_id = $2
        GROUP BY pr.id ORDER BY pr.issued_at DESC, pr.id DESC
      `, [id.data, pharmacyId]);
      const purchases = await pool.query(`
        SELECT s.*, m.name AS medicine_name
        FROM sales s JOIN medicines m ON m.id = s.medicine_id
        WHERE s.patient_id = $1 AND s.pharmacy_id = $2 ORDER BY s.created_at DESC LIMIT 100
      `, [id.data, pharmacyId]);
      res.json({ patient: patient.rows[0], prescriptions: prescriptions.rows, purchases: purchases.rows });
    } catch (error) { reportError(res, 'load patient', error); }
  });

  app.patch('/api/patients/:id', auth, async (req, res) => {
    const id = intId.safeParse(req.params.id);
    const input = patientSchema.partial().extend({
      status: z.enum(['ACTIVE', 'ARCHIVED']).optional()
    }).safeParse(req.body);
    if (!id.success || !input.success || !Object.keys(input.data).length) return res.status(422).json({ error: 'Patient update is invalid.' });
    try {
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      if (input.data.insurance_id && !(await insuranceBelongsToPharmacy(input.data.insurance_id, pharmacyId))) {
        return res.status(422).json({ error: 'Select an insurance provider from this pharmacy.' });
      }
      const fields = Object.entries(input.data);
      const set = fields.map(([key], index) => `${key} = $${index + 1}`).concat('updated_at = now()').join(', ');
      const { rows } = await pool.query(
        `UPDATE patients SET ${set} WHERE id = $${fields.length + 1} AND pharmacy_id = $${fields.length + 2} RETURNING *`,
        [...fields.map(([, value]) => value || null), id.data, pharmacyId]
      );
      if (!rows.length) return res.status(404).json({ error: 'Patient not found.' });
      res.json({ patient: rows[0] });
    } catch (error) { reportError(res, 'update patient', error); }
  });

  app.post('/api/patients/:id/portal-link', auth, async (req, res) => {
    const id = intId.safeParse(req.params.id);
    if (!id.success) return res.status(422).json({ error: 'Invalid patient ID.' });
    try {
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      const token = crypto.randomBytes(32).toString('base64url');
      const result = await pool.query(
        'UPDATE patients SET access_token = $1, updated_at = now() WHERE id = $2 AND pharmacy_id = $3 RETURNING id',
        [token, id.data, pharmacyId]
      );
      if (!result.rows.length) return res.status(404).json({ error: 'Patient not found.' });
      res.status(201).json({ token });
    } catch (error) { reportError(res, 'generate patient portal link', error); }
  });

  app.delete('/api/patients/:id/portal-link', auth, async (req, res) => {
    const id = intId.safeParse(req.params.id);
    if (!id.success) return res.status(422).json({ error: 'Invalid patient ID.' });
    try {
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      const result = await pool.query(
        'UPDATE patients SET access_token = NULL, updated_at = now() WHERE id = $1 AND pharmacy_id = $2 RETURNING id',
        [id.data, pharmacyId]
      );
      if (!result.rows.length) return res.status(404).json({ error: 'Patient not found.' });
      res.json({ ok: true });
    } catch (error) { reportError(res, 'revoke patient portal link', error); }
  });

  app.post('/api/patients/:id/send-sms', auth, async (req, res) => {
    const id = intId.safeParse(req.params.id);
    const input = z.object({ message: z.string().trim().min(1).max(1600) }).safeParse(req.body);
    if (!id.success || !input.success) return res.status(422).json({ error: 'Patient SMS details are invalid.' });
    try {
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      const patient = await pool.query('SELECT id, phone FROM patients WHERE id = $1 AND pharmacy_id = $2', [id.data, pharmacyId]);
      if (!patient.rows.length) return res.status(404).json({ error: 'Patient not found.' });
      if (!patient.rows[0].phone) return res.status(422).json({ error: 'This patient has no phone number.' });
      const result = await sendSms({ to: patient.rows[0].phone, body: input.data.message });
      await pool.query(`
        INSERT INTO patient_messages (pharmacy_id, patient_id, phone, body, provider, provider_message_id, status, error, sent_by)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9)
      `, [pharmacyId, id.data, patient.rows[0].phone, input.data.message, result.provider,
        result.providerMessageId || null, result.ok ? 'SENT' : 'FAILED', result.ok ? null : result.error, req.session.user.id]);
      if (!result.ok) return res.status(502).json({ error: result.error || 'Yoola could not send the message.' });
      res.json({ ok: true, message_id: result.providerMessageId });
    } catch (error) { reportError(res, 'send patient SMS', error); }
  });

  app.get('/api/patients/:id/messages', auth, async (req, res) => {
    const id = intId.safeParse(req.params.id);
    if (!id.success) return res.status(422).json({ error: 'Invalid patient ID.' });
    try {
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      const { rows } = await pool.query(
        'SELECT id, phone, body, provider, provider_message_id, status, error, created_at FROM patient_messages WHERE patient_id = $1 AND pharmacy_id = $2 ORDER BY created_at DESC LIMIT 100',
        [id.data, pharmacyId]
      );
      res.json(rows);
    } catch (error) { reportError(res, 'load patient messages', error); }
  });

  app.get('/api/notifications', auth, async (req, res) => {
    try {
      const [list, count] = await Promise.all([
        pool.query(`
          SELECT id, kind, title, body, entity_type, entity_id, created_at, read_at
          FROM notifications WHERE user_id = $1
          ORDER BY created_at DESC LIMIT 50
        `, [req.session.user.id]),
        pool.query('SELECT COUNT(*)::int AS count FROM notifications WHERE user_id = $1 AND read_at IS NULL', [req.session.user.id])
      ]);
      res.json({ notifications: list.rows, unreadCount: count.rows[0].count });
    } catch (error) { reportError(res, 'load notifications', error); }
  });

  app.patch('/api/notifications/:id/read', auth, async (req, res) => {
    const id = intId.safeParse(req.params.id);
    if (!id.success) return res.status(422).json({ error: 'Invalid notification ID.' });
    try {
      const result = await pool.query(
        'UPDATE notifications SET read_at = COALESCE(read_at, now()) WHERE id = $1 AND user_id = $2 RETURNING id, read_at',
        [id.data, req.session.user.id]
      );
      if (!result.rows.length) return res.status(404).json({ error: 'Notification not found.' });
      res.json({ notification: result.rows[0] });
    } catch (error) { reportError(res, 'mark notification read', error); }
  });

  app.delete('/api/notifications/:id', auth, async (req, res) => {
    const id = intId.safeParse(req.params.id);
    if (!id.success) return res.status(422).json({ error: 'Invalid notification ID.' });
    try {
      const result = await pool.query(
        'DELETE FROM notifications WHERE id = $1 AND user_id = $2 RETURNING id',
        [id.data, req.session.user.id]
      );
      if (!result.rows.length) return res.status(404).json({ error: 'Notification not found.' });
      res.json({ ok: true });
    } catch (error) { reportError(res, 'delete notification', error); }
  });

  app.get('/api/patient-conversations', roles('OWNER', 'PHARMACIST'), async (req, res) => {
    try {
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      const { rows } = await pool.query(`
        SELECT c.id, c.patient_id, c.updated_at,
               p.full_name AS patient_name, p.avatar_path AS patient_avatar_path,
               lm.body AS last_message, lm.sender_kind AS last_sender, lm.created_at AS last_message_at,
               COUNT(m.id) FILTER (
                 WHERE m.sender_kind = 'PATIENT' AND m.read_at IS NULL
               )::int AS unread_count
        FROM patient_conversations c
        JOIN patients p ON p.id = c.patient_id
        LEFT JOIN LATERAL (
          SELECT body, sender_kind, created_at
          FROM patient_conversation_messages
          WHERE conversation_id = c.id
          ORDER BY created_at DESC, id DESC LIMIT 1
        ) lm ON true
        LEFT JOIN patient_conversation_messages m ON m.conversation_id = c.id
        WHERE c.pharmacy_id = $1
        GROUP BY c.id, c.patient_id, c.updated_at, p.full_name, p.avatar_path,
                 lm.body, lm.sender_kind, lm.created_at
        ORDER BY COALESCE(lm.created_at, c.updated_at) DESC
      `, [pharmacyId]);
      res.json({ conversations: rows });
    } catch (error) { reportError(res, 'load patient conversations', error); }
  });

  app.get('/api/patient-conversations/:patientId', roles('OWNER', 'PHARMACIST'), async (req, res) => {
    const patientId = intId.safeParse(req.params.patientId);
    if (!patientId.success) return res.status(422).json({ error: 'Invalid patient ID.' });
    try {
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      const patient = await pool.query(
        'SELECT id, full_name, avatar_path FROM patients WHERE id = $1 AND pharmacy_id = $2',
        [patientId.data, pharmacyId]
      );
      if (!patient.rows.length) return res.status(404).json({ error: 'Patient not found.' });
      const conversation = await pool.query(
        'INSERT INTO patient_conversations (pharmacy_id, patient_id) VALUES ($1,$2) ON CONFLICT (pharmacy_id, patient_id) DO UPDATE SET updated_at = patient_conversations.updated_at RETURNING id',
        [pharmacyId, patientId.data]
      );
      const [messages, adherence, effects] = await Promise.all([
        pool.query(`
          SELECT m.id, m.sender_kind, m.sender_user_id, m.body, m.created_at, m.read_at,
                 u.name AS sender_name, u.avatar_path AS sender_avatar_path
          FROM patient_conversation_messages m
          LEFT JOIN users u ON u.id = m.sender_user_id
          WHERE m.conversation_id = $1 AND m.pharmacy_id = $2
          ORDER BY m.created_at ASC, m.id ASC
        `, [conversation.rows[0].id, pharmacyId]),
        pool.query(`
          SELECT id, medicine_name, status, is_taking, took_scheduled_dose, missed_dose,
                 missed_dose_reason, comments, follow_up_status, requires_attention,
                 reviewed_at, submitted_at
          FROM medication_adherence_reports
          WHERE patient_id = $1 AND pharmacy_id = $2
          ORDER BY submitted_at DESC LIMIT 50
        `, [patientId.data, pharmacyId]),
        pool.query(`
          SELECT id, medicine_name, effect_status, description, severity,
                 occurred_at, occurred_after_taking, effect_ongoing,
                 contacted_healthcare_professional, additional_comments,
                 status, requires_attention, reviewed_at, submitted_at, staff_response
          FROM patient_feedback
          WHERE patient_id = $1 AND pharmacy_id = $2
          ORDER BY submitted_at DESC LIMIT 50
        `, [patientId.data, pharmacyId])
      ]);
      await pool.query(`
        UPDATE patient_conversation_messages
        SET read_at = COALESCE(read_at, now()), read_by = COALESCE(read_by, $3)
        WHERE conversation_id = $1 AND pharmacy_id = $2 AND sender_kind = 'PATIENT' AND read_at IS NULL
      `, [conversation.rows[0].id, pharmacyId, req.session.user.id]);
      res.json({
        conversation: conversation.rows[0],
        patient: patient.rows[0],
        messages: messages.rows,
        adherenceReports: adherence.rows,
        sideEffectReports: effects.rows
      });
    } catch (error) { reportError(res, 'open patient conversation', error); }
  });

  app.post('/api/patient-conversations/:patientId/messages', roles('OWNER', 'PHARMACIST'), async (req, res) => {
    const patientId = intId.safeParse(req.params.patientId);
    const input = z.object({ body: z.string().trim().min(1).max(4000) }).safeParse(req.body);
    if (!patientId.success || !input.success) return res.status(422).json({ error: 'Message is invalid.' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      const patient = await client.query(
        'SELECT id FROM patients WHERE id = $1 AND pharmacy_id = $2 AND status = $3',
        [patientId.data, pharmacyId, 'ACTIVE']
      );
      if (!patient.rows.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Patient not found.' });
      }
      const conversation = await client.query(`
        INSERT INTO patient_conversations (pharmacy_id, patient_id)
        VALUES ($1,$2)
        ON CONFLICT (pharmacy_id, patient_id) DO UPDATE SET updated_at = now()
        RETURNING id
      `, [pharmacyId, patientId.data]);
      const message = await client.query(`
        INSERT INTO patient_conversation_messages
          (conversation_id, pharmacy_id, patient_id, sender_kind, sender_user_id, body)
        VALUES ($1,$2,$3,'STAFF',$4,$5)
        RETURNING id, sender_kind, sender_user_id, body, created_at, read_at
      `, [conversation.rows[0].id, pharmacyId, patientId.data, req.session.user.id, input.data.body]);
      await client.query(`
        INSERT INTO patient_notifications
          (pharmacy_id, patient_id, kind, title, body, entity_type, entity_id)
        VALUES ($1,$2,'PHARMACIST_MESSAGE','New message from your pharmacy',$3,'CONVERSATION',$4)
      `, [pharmacyId, patientId.data, 'A pharmacist sent you a new private message.', conversation.rows[0].id]);
      await client.query('COMMIT');
      res.status(201).json({ message: message.rows[0] });
    } catch (error) {
      await client.query('ROLLBACK');
      reportError(res, 'send patient message', error);
    } finally { client.release(); }
  });

  app.get('/api/patient-feedback', roles('OWNER', 'PHARMACIST'), async (req, res) => {
    try {
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      const { rows } = await pool.query(`
        SELECT f.id, f.patient_id, f.prescription_id, f.prescription_item_id,
               f.medicine_name, f.effect_status, f.description, f.occurred_at,
               f.status, f.submitted_at, f.reviewed_at, f.staff_response,
                 f.severity, f.occurred_after_taking, f.effect_ongoing,
                 f.contacted_healthcare_professional, f.additional_comments,
                 f.requires_attention, f.follow_up_status, f.follow_up_action,
               p.full_name AS patient_name, reviewer.name AS reviewer_name
        FROM patient_feedback f
        JOIN patients p ON p.id = f.patient_id
        LEFT JOIN users reviewer ON reviewer.id = f.reviewed_by
        WHERE f.pharmacy_id = $1
        ORDER BY f.submitted_at DESC LIMIT 200
      `, [pharmacyId]);
      res.json(rows);
    } catch (error) { reportError(res, 'load patient feedback', error); }
  });

  app.patch('/api/patient-feedback/:id', roles('OWNER', 'PHARMACIST'), async (req, res) => {
    const id = intId.safeParse(req.params.id);
    const input = z.object({
      status: z.enum(['ACKNOWLEDGED', 'FOLLOW_UP', 'RESOLVED']),
      staff_response: z.string().trim().max(2000).optional().default(''),
      requires_attention: z.boolean().optional(),
      follow_up_action: z.string().trim().max(2000).optional().default('')
    }).safeParse(req.body);
    if (!id.success || !input.success) return res.status(422).json({ error: 'Feedback update is invalid.' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      const result = await client.query(`
        UPDATE patient_feedback
        SET status = $1, reviewed_by = $2, reviewed_at = now(), staff_response = NULLIF($3, ''),
            requires_attention = COALESCE($6, requires_attention),
            follow_up_status = $1, follow_up_action = NULLIF($7, ''),
            follow_up_at = now(), follow_up_by = $2
        WHERE id = $4 AND pharmacy_id = $5
        RETURNING id, patient_id, medicine_name, effect_status, status
      `, [input.data.status, req.session.user.id, input.data.staff_response, id.data, pharmacyId,
        input.data.requires_attention, input.data.follow_up_action]);
      if (!result.rows.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Feedback not found.' });
      }
      await notifyPharmacyUsers(client, pharmacyId, ['OWNER', 'PHARMACIST'], {
        kind: 'FEEDBACK_UPDATED', title: 'Patient feedback updated',
        body: `${result.rows[0].medicine_name}: ${input.data.status.toLowerCase().replace('_', ' ')}.`,
        entityType: 'FEEDBACK', entityId: result.rows[0].id
      });
      await client.query(`
        INSERT INTO patient_notifications
          (pharmacy_id, patient_id, kind, title, body, entity_type, entity_id)
        VALUES ($1,$2,'FEEDBACK_RESPONSE','Response to your medicine report',$3,'FEEDBACK',$4)
      `, [pharmacyId, result.rows[0].patient_id,
        input.data.staff_response || 'Your pharmacy reviewed your medicine report.',
        result.rows[0].id]);
      await client.query('COMMIT');
      res.json({ feedback: result.rows[0] });
    } catch (error) {
      await client.query('ROLLBACK');
      reportError(res, 'update patient feedback', error);
    } finally { client.release(); }
  });

  app.get('/api/adherence-reports', roles('OWNER', 'PHARMACIST'), async (req, res) => {
    try {
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      const { rows } = await pool.query(`
        SELECT r.id, r.patient_id, r.prescription_id, r.prescription_item_id,
               r.medicine_name, r.status, r.is_taking, r.took_scheduled_dose,
               r.missed_dose, r.missed_dose_reason, r.comments,
               r.follow_up_status, r.requires_attention, r.reviewed_by,
               r.reviewed_at, r.submitted_at,
               p.full_name AS patient_name, reviewer.name AS reviewer_name
        FROM medication_adherence_reports r
        JOIN patients p ON p.id = r.patient_id
        LEFT JOIN users reviewer ON reviewer.id = r.reviewed_by
        WHERE r.pharmacy_id = $1
        ORDER BY r.submitted_at DESC LIMIT 300
      `, [pharmacyId]);
      res.json({ reports: rows });
    } catch (error) { reportError(res, 'load medication adherence reports', error); }
  });

  app.patch('/api/adherence-reports/:id', roles('OWNER', 'PHARMACIST'), async (req, res) => {
    const id = intId.safeParse(req.params.id);
    const input = z.object({
      follow_up_status: z.enum(['ACKNOWLEDGED','FOLLOW_UP','REVIEWED','RESOLVED']),
      requires_attention: z.boolean().optional(),
      follow_up_action: z.string().trim().max(2000).optional().default('')
    }).safeParse(req.body);
    if (!id.success || !input.success) return res.status(422).json({ error: 'Adherence review is invalid.' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      const result = await client.query(`
        UPDATE medication_adherence_reports
        SET follow_up_status = $1,
            requires_attention = COALESCE($2, requires_attention),
            reviewed_by = $3,
            reviewed_at = now()
        WHERE id = $4 AND pharmacy_id = $5
        RETURNING id, patient_id, medicine_name, status, follow_up_status
      `, [input.data.follow_up_status, input.data.requires_attention ?? null,
        req.session.user.id, id.data, pharmacyId]);
      if (!result.rows.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Adherence report not found.' });
      }
      await client.query(`
        INSERT INTO medication_follow_up_actions
          (pharmacy_id, patient_id, report_type, report_id, action,
           requires_attention, follow_up_status, created_by)
        VALUES ($1,$2,'ADHERENCE',$3,NULLIF($4,''),$5,$6,$7)
      `, [pharmacyId, result.rows[0].patient_id, result.rows[0].id,
        input.data.follow_up_action, input.data.requires_attention ?? false,
        input.data.follow_up_status, req.session.user.id]);
      await client.query(`
        INSERT INTO patient_notifications
          (pharmacy_id, patient_id, kind, title, body, entity_type, entity_id)
        VALUES ($1,$2,'ADHERENCE_REVIEW','Response to your adherence report',$3,'ADHERENCE',$4)
      `, [pharmacyId, result.rows[0].patient_id,
        input.data.follow_up_action || 'Your pharmacy reviewed your medication report.',
        result.rows[0].id]);
      await client.query('COMMIT');
      res.json({ report: result.rows[0] });
    } catch (error) {
      await client.query('ROLLBACK');
      reportError(res, 'review medication adherence report', error);
    } finally { client.release(); }
  });

  app.post('/api/patient-feedback/:id/follow-up', roles('OWNER', 'PHARMACIST'), async (req, res) => {
    const id = intId.safeParse(req.params.id);
    const input = z.object({
      action: z.string().trim().min(1).max(2000),
      requires_attention: z.boolean().optional().default(false),
      follow_up_status: z.enum(['ACKNOWLEDGED','FOLLOW_UP','REVIEWED','RESOLVED'])
    }).safeParse(req.body);
    if (!id.success || !input.success) return res.status(422).json({ error: 'Follow-up action is invalid.' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      const report = await client.query(`
        SELECT id, patient_id
        FROM patient_feedback
        WHERE id = $1 AND pharmacy_id = $2
      `, [id.data, pharmacyId]);
      if (!report.rows.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Feedback report not found.' });
      }
      await client.query(`
        UPDATE patient_feedback
        SET status = $1, follow_up_status = $1, requires_attention = $2,
            follow_up_action = $3, follow_up_at = now(), follow_up_by = $4,
            reviewed_by = COALESCE(reviewed_by, $4), reviewed_at = COALESCE(reviewed_at, now())
        WHERE id = $5 AND pharmacy_id = $6
      `, [input.data.follow_up_status, input.data.requires_attention,
        input.data.action, req.session.user.id, id.data, pharmacyId]);
      await client.query(`
        INSERT INTO medication_follow_up_actions
          (pharmacy_id, patient_id, report_type, report_id, action,
           requires_attention, follow_up_status, created_by)
        VALUES ($1,$2,'EFFECT',$3,$4,$5,$6,$7)
      `, [pharmacyId, report.rows[0].patient_id, id.data, input.data.action,
        input.data.requires_attention, input.data.follow_up_status, req.session.user.id]);
      await client.query(`
        INSERT INTO patient_notifications
          (pharmacy_id, patient_id, kind, title, body, entity_type, entity_id)
        VALUES ($1,$2,'EFFECT_FOLLOW_UP','Medication report follow-up',$3,'FEEDBACK',$4)
      `, [pharmacyId, report.rows[0].patient_id, input.data.action, id.data]);
      await client.query('COMMIT');
      res.status(201).json({ ok: true });
    } catch (error) {
      await client.query('ROLLBACK');
      reportError(res, 'record medication follow-up', error);
    } finally { client.release(); }
  });

  app.get('/api/staff-requests', auth, async (req, res) => {
    try {
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      const isReviewer = ['OWNER', 'PHARMACIST'].includes(req.session.user.role);
      const { rows } = await pool.query(`
        SELECT r.id, r.request_type, r.reason, r.status, r.submitted_at,
               r.reviewed_at, r.reviewer_response, r.requester_id,
               requester.name AS requester_name, reviewer.name AS reviewer_name
        FROM staff_requests r
        JOIN users requester ON requester.id = r.requester_id
        LEFT JOIN users reviewer ON reviewer.id = r.reviewer_id
        WHERE r.pharmacy_id = $1 AND ($2::boolean OR r.requester_id = $3)
        ORDER BY r.submitted_at DESC LIMIT 100
      `, [pharmacyId, isReviewer, req.session.user.id]);
      res.json(rows);
    } catch (error) { reportError(res, 'load staff requests', error); }
  });

  app.post('/api/staff-requests', roles('STAFF'), async (req, res) => {
    const input = z.object({
      request_type: z.enum(['LEAVE', 'BREAK', 'RESTROOM', 'STOCK_REPLENISHMENT', 'OTHER']),
      reason: z.string().trim().max(1000).optional().default('')
    }).safeParse(req.body);
    if (!input.success) return res.status(422).json({ error: 'Request details are invalid.' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      if (!pharmacyId) {
        await client.query('ROLLBACK');
        return res.status(403).json({ error: 'Your account is not assigned to a pharmacy.' });
      }
      const { rows } = await client.query(`
        INSERT INTO staff_requests (pharmacy_id, requester_id, request_type, reason)
        VALUES ($1, $2, $3, NULLIF($4, ''))
        RETURNING id, request_type, reason, status, submitted_at
      `, [pharmacyId, req.session.user.id, input.data.request_type, input.data.reason]);
      const label = input.data.request_type.toLowerCase().replace('_', ' ');
      await notifyPharmacyUsers(client, pharmacyId, ['OWNER'], {
        kind: 'STAFF_REQUEST', title: 'New staff request',
        body: `${req.session.user.name} submitted a ${label} request.`,
        entityType: 'STAFF_REQUEST', entityId: rows[0].id
      });
      await client.query('COMMIT');
      res.status(201).json({ request: rows[0] });
    } catch (error) {
      await client.query('ROLLBACK');
      reportError(res, 'submit staff request', error);
    } finally { client.release(); }
  });

  app.patch('/api/staff-requests/:id', roles('OWNER'), async (req, res) => {
    const id = intId.safeParse(req.params.id);
    const input = z.object({
      status: z.enum(['APPROVED', 'REJECTED']),
      reviewer_response: z.string().trim().max(1000).optional().default('')
    }).safeParse(req.body);
    if (!id.success || !input.success) return res.status(422).json({ error: 'Request review is invalid.' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const pharmacyId = await pharmacyIdFor(req.session.user.id);
      const { rows } = await client.query(`
        UPDATE staff_requests
        SET status = $1, reviewer_id = $2, reviewed_at = now(), reviewer_response = NULLIF($3, '')
        WHERE id = $4 AND pharmacy_id = $5 AND status = 'PENDING'
        RETURNING id, requester_id, request_type, status
      `, [input.data.status, req.session.user.id, input.data.reviewer_response, id.data, pharmacyId]);
      if (!rows.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'Pending request not found.' });
      }
      await client.query(`
        INSERT INTO notifications (pharmacy_id, user_id, kind, title, body, entity_type, entity_id)
        VALUES ($1, $2, 'STAFF_REQUEST_UPDATED', 'Staff request updated', $3, 'STAFF_REQUEST', $4)
      `, [pharmacyId, rows[0].requester_id,
        `Your ${rows[0].request_type.toLowerCase().replace('_', ' ')} request was ${input.data.status.toLowerCase()}.`, rows[0].id]);
      await client.query('COMMIT');
      res.json({ request: rows[0] });
    } catch (error) {
      await client.query('ROLLBACK');
      reportError(res, 'review staff request', error);
    } finally { client.release(); }
  });

  app.get('/api/patient-portal/:token', async (req, res) => {
    try {
      const { rows } = await pool.query(`
        SELECT p.id, p.full_name, p.avatar_path, ph.name AS pharmacy_name
        FROM patients p JOIN pharmacies ph ON ph.id = p.pharmacy_id
        WHERE p.access_token = $1 AND p.status = 'ACTIVE'
      `, [req.params.token]);
      if (!rows.length) return res.status(404).json({ error: 'This link is invalid or has been revoked.' });
      res.json({ patient: rows[0] });
    } catch (error) { reportError(res, 'load patient portal', error); }
  });

  app.get('/api/patient-portal/:token/prescriptions', async (req, res) => {
    try {
      const patient = await pool.query('SELECT id FROM patients WHERE access_token = $1 AND status = $2', [req.params.token, 'ACTIVE']);
      if (!patient.rows.length) return res.status(404).json({ error: 'This link is invalid or has been revoked.' });
      const { rows } = await pool.query(`
        SELECT pr.id, pr.issued_at, pr.status,
               COALESCE(json_agg(json_build_object(
                 'id', pi.id, 'medicine_name', pi.medicine_name, 'dosage', pi.dosage,
                 'quantity', pi.quantity, 'patient_is_taking', pi.patient_is_taking,
                 'patient_effect', pi.patient_effect, 'patient_side_effects', pi.patient_side_effects
               ) ORDER BY pi.id) FILTER (WHERE pi.id IS NOT NULL), '[]'::json) AS items
        FROM prescriptions pr LEFT JOIN prescription_items pi ON pi.prescription_id = pr.id
        WHERE pr.patient_id = $1 GROUP BY pr.id ORDER BY pr.issued_at DESC, pr.id DESC
      `, [patient.rows[0].id]);
      res.json({ prescriptions: rows });
    } catch (error) { reportError(res, 'load portal prescriptions', error); }
  });

  app.post('/api/patient-portal/:token/feedback', async (req, res) => {
    const input = z.object({
      item_id: z.coerce.number().int().positive(),
      is_taking: z.boolean().nullable().optional(),
      effect_status: z.enum(['NONE', 'EXPERIENCED', 'UNSURE']),
      severity: z.enum(['NONE', 'MILD', 'MODERATE', 'SEVERE', 'OTHER']).optional(),
      occurred_after_taking: z.boolean().optional(),
      effect_ongoing: z.boolean().optional(),
      contacted_healthcare_professional: z.boolean().optional(),
      additional_comments: z.string().trim().max(2000).optional().default(''),
      description: z.string().trim().max(2000).optional().default(''),
      occurred_at: z.string().datetime().nullable().optional(),
      submission_key: z.string().uuid()
    }).safeParse(req.body);
    if (!input.success) return res.status(422).json({ error: 'Feedback is invalid.' });
    if (input.data.effect_status === 'EXPERIENCED' && !input.data.description) {
      return res.status(422).json({ error: 'Describe the unwanted effect before submitting.' });
    }
    try {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const item = await client.query(`
          SELECT p.id AS patient_id, p.pharmacy_id, pr.id AS prescription_id,
                 pi.id AS item_id, pi.medicine_id, pi.medicine_name
          FROM patients p
          JOIN prescriptions pr ON pr.patient_id = p.id AND pr.pharmacy_id = p.pharmacy_id
          JOIN prescription_items pi ON pi.prescription_id = pr.id
          WHERE p.access_token = $1 AND p.status = 'ACTIVE' AND pi.id = $2
        `, [req.params.token, input.data.item_id]);
        if (!item.rows.length) {
          await client.query('ROLLBACK');
          return res.status(404).json({ error: 'This medicine or portal link was not found.' });
        }
        const record = item.rows[0];
        const sideEffects = input.data.effect_status === 'EXPERIENCED' ? input.data.description : null;
        const saved = await client.query(`
          INSERT INTO patient_feedback
            (patient_id, pharmacy_id, prescription_id, prescription_item_id, medicine_id,
             medicine_name, effect_status, description, occurred_at, submission_key,
             severity, occurred_after_taking, effect_ongoing,
             contacted_healthcare_professional, additional_comments,
             requires_attention, follow_up_status)
          VALUES ($1,$2,$3,$4,$5,$6,$7,NULLIF($8, ''),$9,$10,
                  $11,$12,$13,$14,NULLIF($15,''),$16,'NEW')
          ON CONFLICT (patient_id, prescription_item_id, submission_key) DO NOTHING
          RETURNING id, status, submitted_at
        `, [record.patient_id, record.pharmacy_id, record.prescription_id, record.item_id,
          record.medicine_id, record.medicine_name, input.data.effect_status,
          input.data.description, input.data.occurred_at || null, input.data.submission_key,
          input.data.severity || (input.data.effect_status === 'NONE' ? 'NONE' : 'UNSPECIFIED'),
          input.data.occurred_after_taking ?? null,
          input.data.effect_ongoing ?? null,
          input.data.contacted_healthcare_professional ?? null,
          input.data.additional_comments,
          input.data.severity === 'SEVERE']);
        let feedback = saved.rows[0];
        if (feedback) {
          await client.query(`
            UPDATE prescription_items
            SET patient_is_taking = $1, patient_effect = $2,
                patient_side_effects = NULLIF($3, ''), patient_feedback_at = now()
            WHERE id = $4
          `, [input.data.is_taking ?? null,
            input.data.effect_status === 'EXPERIENCED' ? true : input.data.effect_status === 'NONE' ? false : null,
            sideEffects || '', record.item_id]);
          const possibleAdverseEffect = input.data.effect_status !== 'NONE';
          await notifyPharmacyUsers(client, record.pharmacy_id, ['OWNER', 'PHARMACIST'], {
            kind: possibleAdverseEffect ? 'POSSIBLE_ADVERSE_EFFECT' : 'PATIENT_FEEDBACK',
            title: possibleAdverseEffect ? 'Possible unwanted medicine effect reported' : 'New patient medicine feedback',
            body: `${record.medicine_name}${sideEffects ? `: ${sideEffects}` : ''}`,
            entityType: 'FEEDBACK', entityId: feedback.id
          });
        } else {
          const existing = await client.query(`
            SELECT id, status, submitted_at FROM patient_feedback
            WHERE patient_id = $1 AND prescription_item_id = $2 AND submission_key = $3
          `, [record.patient_id, record.item_id, input.data.submission_key]);
          feedback = existing.rows[0];
        }
        await client.query('COMMIT');
        res.status(saved.rows.length ? 201 : 200).json({ ok: true, feedback });
      } catch (error) {
        await client.query('ROLLBACK');
        throw error;
      } finally { client.release(); }
    } catch (error) { reportError(res, 'save patient feedback', error); }
  });

  app.get('/api/patient-portal/:token/feedback', async (req, res) => {
    try {
      const { rows } = await pool.query(`
        SELECT f.id, f.prescription_id, f.prescription_item_id, f.medicine_name,
               f.effect_status, f.description, f.occurred_at, f.status, f.submitted_at,
               f.reviewed_at, f.staff_response, f.severity, f.occurred_after_taking,
               f.effect_ongoing, f.contacted_healthcare_professional, f.additional_comments,
               f.requires_attention
        FROM patient_feedback f JOIN patients p ON p.id = f.patient_id
        WHERE p.access_token = $1 AND p.status = 'ACTIVE'
        ORDER BY f.submitted_at DESC
      `, [req.params.token]);
      if (!rows.length) {
        const patient = await pool.query("SELECT id FROM patients WHERE access_token = $1 AND status = 'ACTIVE'", [req.params.token]);
        if (!patient.rows.length) return res.status(404).json({ error: 'This link is invalid or has been revoked.' });
      }
      res.json({ feedback: rows });
    } catch (error) { reportError(res, 'load patient feedback history', error); }
  });

  app.post('/api/patient-portal/:token/adherence', async (req, res) => {
    const input = z.object({
      item_id: z.coerce.number().int().positive(),
      status: z.enum([
        'TAKING_AS_PRESCRIBED','MISSED_DOSE','STOPPED_TAKING',
        'DIFFICULTY_TAKING','NEEDS_ASSISTANCE'
      ]),
      is_taking: z.boolean(),
      took_scheduled_dose: z.boolean().nullable().optional(),
      missed_dose: z.boolean().nullable().optional(),
      missed_dose_reason: z.string().trim().max(1000).optional().default(''),
      comments: z.string().trim().max(2000).optional().default('')
    }).safeParse(req.body);
    if (!input.success) return res.status(422).json({ error: 'Adherence report is invalid.' });
    if (input.data.status === 'MISSED_DOSE' && !input.data.missed_dose_reason) {
      return res.status(422).json({ error: 'Please provide a reason for the missed dose.' });
    }
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const item = await client.query(`
        SELECT p.id AS patient_id, p.pharmacy_id, pr.id AS prescription_id,
               pi.id AS item_id, pi.medicine_id, pi.medicine_name
        FROM patients p
        JOIN prescriptions pr ON pr.patient_id = p.id AND pr.pharmacy_id = p.pharmacy_id
        JOIN prescription_items pi ON pi.prescription_id = pr.id
        WHERE p.access_token = $1 AND p.status = 'ACTIVE' AND pi.id = $2
      `, [req.params.token, input.data.item_id]);
      if (!item.rows.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'This medicine or portal link was not found.' });
      }
      const record = item.rows[0];
      const requiresAttention = ['MISSED_DOSE', 'STOPPED_TAKING', 'DIFFICULTY_TAKING', 'NEEDS_ASSISTANCE'].includes(input.data.status);
      const saved = await client.query(`
        INSERT INTO medication_adherence_reports
          (patient_id, pharmacy_id, prescription_id, prescription_item_id, medicine_id,
           medicine_name, status, is_taking, took_scheduled_dose, missed_dose,
           missed_dose_reason, comments, requires_attention)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,NULLIF($11,''),NULLIF($12,''),$13)
        RETURNING id, status, follow_up_status, submitted_at
      `, [record.patient_id, record.pharmacy_id, record.prescription_id, record.item_id,
        record.medicine_id, record.medicine_name, input.data.status,
        input.data.is_taking ?? null, input.data.took_scheduled_dose ?? null,
        input.data.missed_dose ?? null, input.data.missed_dose_reason,
        input.data.comments, requiresAttention]);
      await notifyPharmacyUsers(client, record.pharmacy_id, ['OWNER', 'PHARMACIST'], {
        kind: requiresAttention ? 'ADHERENCE_ATTENTION' : 'ADHERENCE_REPORT',
        title: requiresAttention ? 'Medication adherence report needs attention' : 'New medication adherence report',
        body: `${record.medicine_name}: ${input.data.status.toLowerCase().replaceAll('_', ' ')}`,
        entityType: 'ADHERENCE', entityId: saved.rows[0].id
      });
      await client.query('COMMIT');
      res.status(201).json({ report: saved.rows[0] });
    } catch (error) {
      await client.query('ROLLBACK');
      reportError(res, 'submit medication adherence report', error);
    } finally { client.release(); }
  });

  app.get('/api/patient-portal/:token/adherence', async (req, res) => {
    try {
      const patient = await pool.query(
        "SELECT id FROM patients WHERE access_token = $1 AND status = 'ACTIVE'",
        [req.params.token]
      );
      if (!patient.rows.length) return res.status(404).json({ error: 'This link is invalid or has been revoked.' });
      const { rows } = await pool.query(`
        SELECT id, prescription_id, prescription_item_id, medicine_name, status,
               is_taking, took_scheduled_dose, missed_dose, missed_dose_reason,
               comments, follow_up_status, requires_attention, reviewed_at, submitted_at
        FROM medication_adherence_reports
        WHERE patient_id = $1
        ORDER BY submitted_at DESC
      `, [patient.rows[0].id]);
      res.json({ reports: rows });
    } catch (error) { reportError(res, 'load medication adherence reports', error); }
  });

  app.get('/api/patient-portal/:token/conversation', async (req, res) => {
    try {
      const patient = await pool.query(
        "SELECT id, pharmacy_id FROM patients WHERE access_token = $1 AND status = 'ACTIVE'",
        [req.params.token]
      );
      if (!patient.rows.length) return res.status(404).json({ error: 'This link is invalid or has been revoked.' });
      const conversation = await pool.query(`
        INSERT INTO patient_conversations (pharmacy_id, patient_id)
        VALUES ($1,$2)
        ON CONFLICT (pharmacy_id, patient_id) DO UPDATE SET updated_at = patient_conversations.updated_at
        RETURNING id
      `, [patient.rows[0].pharmacy_id, patient.rows[0].id]);
      const { rows } = await pool.query(`
        SELECT m.id, m.sender_kind, m.sender_user_id, m.body, m.created_at, m.read_at,
               u.name AS sender_name, u.avatar_path AS sender_avatar_path
        FROM patient_conversation_messages m
        LEFT JOIN users u ON u.id = m.sender_user_id
        WHERE m.conversation_id = $1
        ORDER BY m.created_at ASC, m.id ASC
      `, [conversation.rows[0].id]);
      await pool.query(`
        UPDATE patient_conversation_messages
        SET read_at = COALESCE(read_at, now())
        WHERE conversation_id = $1 AND sender_kind = 'STAFF' AND read_at IS NULL
      `, [conversation.rows[0].id]);
      res.json({ conversation: conversation.rows[0], messages: rows });
    } catch (error) { reportError(res, 'load patient conversation', error); }
  });

  app.post('/api/patient-portal/:token/conversation/messages', async (req, res) => {
    const input = z.object({ body: z.string().trim().min(1).max(4000) }).safeParse(req.body);
    if (!input.success) return res.status(422).json({ error: 'Message is invalid.' });
    const client = await pool.connect();
    try {
      await client.query('BEGIN');
      const patient = await client.query(
        "SELECT id, pharmacy_id FROM patients WHERE access_token = $1 AND status = 'ACTIVE'",
        [req.params.token]
      );
      if (!patient.rows.length) {
        await client.query('ROLLBACK');
        return res.status(404).json({ error: 'This link is invalid or has been revoked.' });
      }
      const record = patient.rows[0];
      const conversation = await client.query(`
        INSERT INTO patient_conversations (pharmacy_id, patient_id)
        VALUES ($1,$2)
        ON CONFLICT (pharmacy_id, patient_id) DO UPDATE SET updated_at = now()
        RETURNING id
      `, [record.pharmacy_id, record.id]);
      const message = await client.query(`
        INSERT INTO patient_conversation_messages
          (conversation_id, pharmacy_id, patient_id, sender_kind, body)
        VALUES ($1,$2,$3,'PATIENT',$4)
        RETURNING id, sender_kind, body, created_at, read_at
      `, [conversation.rows[0].id, record.pharmacy_id, record.id, input.data.body]);
      await notifyPharmacyUsers(client, record.pharmacy_id, ['OWNER', 'PHARMACIST'], {
        kind: 'PATIENT_MESSAGE',
        title: 'New patient message',
        body: 'A patient sent a private message.',
        entityType: 'CONVERSATION',
        entityId: record.id
      });
      await client.query('COMMIT');
      res.status(201).json({ message: message.rows[0] });
    } catch (error) {
      await client.query('ROLLBACK');
      reportError(res, 'send patient message', error);
    } finally { client.release(); }
  });

  app.get('/api/patient-portal/:token/notifications', async (req, res) => {
    try {
      const patient = await pool.query(
        "SELECT id FROM patients WHERE access_token = $1 AND status = 'ACTIVE'",
        [req.params.token]
      );
      if (!patient.rows.length) return res.status(404).json({ error: 'This link is invalid or has been revoked.' });
      const { rows } = await pool.query(`
        SELECT id, kind, title, body, entity_type, entity_id, created_at, read_at
        FROM patient_notifications
        WHERE patient_id = $1
        ORDER BY created_at DESC LIMIT 50
      `, [patient.rows[0].id]);
      const unread = rows.filter(row => !row.read_at).length;
      res.json({ notifications: rows, unreadCount: unread });
    } catch (error) { reportError(res, 'load patient notifications', error); }
  });

  app.patch('/api/patient-portal/:token/notifications/:id/read', async (req, res) => {
    const id = intId.safeParse(req.params.id);
    if (!id.success) return res.status(422).json({ error: 'Invalid notification ID.' });
    try {
      const patient = await pool.query(
        "SELECT id FROM patients WHERE access_token = $1 AND status = 'ACTIVE'",
        [req.params.token]
      );
      if (!patient.rows.length) return res.status(404).json({ error: 'This link is invalid or has been revoked.' });
      const result = await pool.query(`
        UPDATE patient_notifications
        SET read_at = COALESCE(read_at, now())
        WHERE id = $1 AND patient_id = $2
        RETURNING id, read_at
      `, [id.data, patient.rows[0].id]);
      if (!result.rows.length) return res.status(404).json({ error: 'Notification not found.' });
      res.json({ notification: result.rows[0] });
    } catch (error) { reportError(res, 'mark patient notification read', error); }
  });

  app.post('/api/public/register-client/:slug', async (req, res) => {
    const input = patientSchema.omit({
      national_id: true, insurance_id: true, insurance_member_number: true, insurance_expires_at: true
    }).safeParse(req.body);
    if (!input.success || !input.data.phone) return res.status(422).json({ error: 'Name and phone number are required.' });
    try {
      const pharmacy = await pool.query(
        'SELECT id FROM pharmacies WHERE slug = $1 AND patient_self_registration = true',
        [req.params.slug]
      );
      if (!pharmacy.rows.length) return res.status(404).json({ error: 'Registration is not available for this pharmacy.' });
      const { rows } = await pool.query(`
        INSERT INTO patients (pharmacy_id, full_name, phone, email, date_of_birth, gender, address, allergies, chronic_conditions, notes)
        VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10) RETURNING id
      `, [pharmacy.rows[0].id, input.data.full_name, input.data.phone, input.data.email || null,
        input.data.date_of_birth || null, input.data.gender, input.data.address || null,
        input.data.allergies || null, input.data.chronic_conditions || null, input.data.notes || null]);
      res.status(201).json({ id: rows[0].id });
    } catch (error) { reportError(res, 'register client', error); }
  });
}

const insuranceSchema = z.object({
  code: z.string().trim().min(1).max(30),
  name: z.string().trim().min(2).max(160),
  contact_phone: z.string().trim().max(40).nullable().optional(),
  contact_email: z.union([z.string().email(), z.literal('')]).nullable().optional(),
  billing_model: z.enum(['PATIENT_PAYS_ALL', 'SPLIT_AT_COUNTER', 'INSURER_PAYS_ALL']).default('SPLIT_AT_COUNTER'),
  coverage_percent: z.coerce.number().min(0).max(100).default(80),
  member_id_label: z.string().trim().min(1).max(100).default('Member number'),
  notes: z.string().trim().max(2000).nullable().optional(),
  active: z.boolean().default(true)
});

const claimPeriodSchema = z.object({
  insurance_id: z.coerce.number().int().positive(),
  period_start: dateString,
  period_end: dateString
}).refine((value) => value.period_start <= value.period_end, { message: 'Invalid claim date range.' });

const patientSchema = z.object({
  full_name: z.string().trim().min(2).max(160),
  phone: z.string().trim().max(40).nullable().optional(),
  email: z.union([z.string().email(), z.literal('')]).nullable().optional(),
  national_id: z.string().trim().max(80).nullable().optional(),
  date_of_birth: dateString.nullable().optional(),
  gender: z.enum(['MALE', 'FEMALE', 'OTHER', 'UNSPECIFIED']).default('UNSPECIFIED'),
  address: z.string().trim().max(300).nullable().optional(),
  allergies: z.string().trim().max(2000).nullable().optional(),
  chronic_conditions: z.string().trim().max(2000).nullable().optional(),
  notes: z.string().trim().max(4000).nullable().optional(),
  insurance_id: z.coerce.number().int().positive().nullable().optional(),
  insurance_member_number: z.string().trim().max(120).nullable().optional(),
  insurance_expires_at: dateString.nullable().optional()
});

async function insuranceBelongsToPharmacy(insuranceId, pharmacyId) {
  const result = await pool.query('SELECT id FROM insurances WHERE id = $1 AND pharmacy_id = $2', [insuranceId, pharmacyId]);
  return result.rows.length > 0;
}

async function updateUserApproval(req, res, approvalStatus, rejectionReason) {
  const id = intId.safeParse(req.params.id);
  if (!id.success) return res.status(422).json({ error: 'Invalid user ID.' });
  try {
    const pharmacyId = await pharmacyIdFor(req.session.user.id);
    const { rows } = await pool.query(`
      UPDATE users
      SET approval_status = $1, rejection_reason = $2,
          approved_by = CASE WHEN $1 = 'APPROVED' THEN $3::integer ELSE NULL END,
          approved_at = CASE WHEN $1 = 'APPROVED' THEN now() ELSE NULL END,
          status = CASE WHEN $1 = 'APPROVED' THEN 'ACTIVE' ELSE status END
      WHERE id = $4 AND pharmacy_id = $5 AND approval_status = 'PENDING' AND role IN ('STAFF', 'PHARMACIST')
      RETURNING id, name, email, role, approval_status
    `, [approvalStatus, rejectionReason, req.session.user.id, id.data, pharmacyId]);
    if (!rows.length) return res.status(404).json({ error: 'This request is no longer pending or is not assigned to your pharmacy.' });
    res.json({ user: rows[0] });
  } catch (error) {
    console.error('[update user approval]', { code: error.code, constraint: error.constraint, message: error.message });
    return res.status(500).json({ error: 'Could not update user approval. Please verify the backend database is migrated and try again.' });
  }
}
