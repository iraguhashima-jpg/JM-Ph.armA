import crypto from 'node:crypto';
import bcrypt from 'bcryptjs';
import { z } from 'zod';
import { pool } from './db.js';
import { splitAmount } from './insurance.js';
import { normalizePhone, sendSms } from './sms.js';
import { avatarUpload, deleteAvatarFile, UPLOADS_ROOT } from './uploads.js';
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

function handleUpload(req, res, next) {
  avatarUpload(req, res, (error) => {
    if (error) return res.status(error.status || 422).json({ error: error.message });
    next();
  });
}

export function registerPageRoutes(app) {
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

  app.get('/api/patient-portal/:token', async (req, res) => {
    try {
      const { rows } = await pool.query(`
        SELECT p.id, p.full_name, ph.name AS pharmacy_name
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
      is_taking: z.boolean().nullable(),
      had_effect: z.boolean().nullable().optional(),
      side_effects: z.string().trim().max(2000).optional().default('')
    }).safeParse(req.body);
    if (!input.success) return res.status(422).json({ error: 'Feedback is invalid.' });
    try {
      const { rows } = await pool.query(`
        UPDATE prescription_items pi
        SET patient_is_taking = $1,
            patient_effect = $2,
            patient_side_effects = NULLIF($3, ''),
            patient_feedback_at = now()
        FROM prescriptions pr JOIN patients p ON p.id = pr.patient_id
        WHERE pi.id = $4 AND pi.prescription_id = pr.id AND p.access_token = $5 AND p.status = 'ACTIVE'
        RETURNING pi.id
      `, [
        input.data.is_taking,
        input.data.had_effect ?? null,
        input.data.side_effects,
        input.data.item_id,
        req.params.token
      ]);
      if (!rows.length) return res.status(404).json({ error: 'This medicine or portal link was not found.' });
      res.json({ ok: true });
    } catch (error) { reportError(res, 'save patient feedback', error); }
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
          approved_by = CASE WHEN $1 = 'APPROVED' THEN $3 ELSE NULL END,
          approved_at = CASE WHEN $1 = 'APPROVED' THEN now() ELSE NULL END,
          status = CASE WHEN $1 = 'APPROVED' THEN 'ACTIVE' ELSE status END
      WHERE id = $4 AND pharmacy_id = $5 AND approval_status = 'PENDING'
      RETURNING id, name, email, role, approval_status
    `, [approvalStatus, rejectionReason, req.session.user.id, id.data, pharmacyId]);
    if (!rows.length) return res.status(404).json({ error: 'Pending user not found in this pharmacy.' });
    res.json({ user: rows[0] });
  } catch (error) { reportError(res, 'update user approval', error); }
}
