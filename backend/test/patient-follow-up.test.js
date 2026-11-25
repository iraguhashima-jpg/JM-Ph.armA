import test, { after } from 'node:test';
import assert from 'node:assert/strict';
import express from 'express';
import { pool } from '../src/db.js';
import { registerPageRoutes } from '../src/page-routes.js';

after(async () => {
  await pool.end();
});

async function createFixture(client) {
  const suffix = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
  const pharmacy = await client.query(
    `INSERT INTO pharmacies (name, email) VALUES ($1,$2) RETURNING id`,
    [`Test Pharmacy ${suffix}`, `${suffix}@example.test`]
  );
  const otherPharmacy = await client.query(
    `INSERT INTO pharmacies (name, email) VALUES ($1,$2) RETURNING id`,
    [`Other Pharmacy ${suffix}`, `other-${suffix}@example.test`]
  );
  const user = await client.query(`
    INSERT INTO users (name,email,password_hash,role,pharmacy_id,status)
    VALUES ($1,$2,'not-a-login-hash','PHARMACIST',$3,'ACTIVE')
    RETURNING id
  `, [`Test Pharmacist ${suffix}`, `pharmacist-${suffix}@example.test`, pharmacy.rows[0].id]);
  const patient = await client.query(
    `INSERT INTO patients (pharmacy_id,full_name,email,status) VALUES ($1,$2,$3,'ACTIVE') RETURNING id`,
    [pharmacy.rows[0].id, `Test Patient ${suffix}`, `patient-${suffix}@example.test`]
  );
  const otherPatient = await client.query(
    `INSERT INTO patients (pharmacy_id,full_name,status) VALUES ($1,$2,'ACTIVE') RETURNING id`,
    [otherPharmacy.rows[0].id, `Other Patient ${suffix}`]
  );
  const prescription = await client.query(
    `INSERT INTO prescriptions (pharmacy_id,patient_id,status,created_by) VALUES ($1,$2,'OPEN',$3) RETURNING id`,
    [pharmacy.rows[0].id, patient.rows[0].id, user.rows[0].id]
  );
  const medicine = await client.query(
    `INSERT INTO medicines (name,sku,pharmacy_id) VALUES ($1,$2,$3) RETURNING id`,
    [`Test Medicine ${suffix}`, `SKU-${suffix}`, pharmacy.rows[0].id]
  );
  const item = await client.query(
    `INSERT INTO prescription_items (prescription_id,medicine_id,medicine_name,dosage,quantity)
     VALUES ($1,$2,$3,'Once daily',30) RETURNING id`,
    [prescription.rows[0].id, medicine.rows[0].id, `Test Medicine ${suffix}`]
  );
  return {
    pharmacy: pharmacy.rows[0].id,
    otherPharmacy: otherPharmacy.rows[0].id,
    user: user.rows[0].id,
    patient: patient.rows[0].id,
    otherPatient: otherPatient.rows[0].id,
    prescription: prescription.rows[0].id,
    item: item.rows[0].id
  };
}

test('patient conversations persist and unread patient messages are tenant isolated', async () => {
  await pool.query('BEGIN');
  try {
    const fixture = await createFixture(pool);
    const conversation = await pool.query(
      `INSERT INTO patient_conversations (pharmacy_id,patient_id) VALUES ($1,$2) RETURNING id`,
      [fixture.pharmacy, fixture.patient]
    );
    await pool.query(`
      INSERT INTO patient_conversation_messages
        (conversation_id,pharmacy_id,patient_id,sender_kind,body)
      VALUES ($1,$2,$3,'PATIENT','I have a question about this medicine.')
    `, [conversation.rows[0].id, fixture.pharmacy, fixture.patient]);
    await pool.query(`
      INSERT INTO patient_conversation_messages
        (conversation_id,pharmacy_id,patient_id,sender_kind,sender_user_id,body)
      VALUES ($1,$2,$3,'STAFF',$4,'The pharmacist can help.')
    `, [conversation.rows[0].id, fixture.pharmacy, fixture.patient, fixture.user]);

    const persisted = await pool.query(
      `SELECT sender_kind,body FROM patient_conversation_messages
       WHERE conversation_id=$1 AND pharmacy_id=$2 ORDER BY id`,
      [conversation.rows[0].id, fixture.pharmacy]
    );
    assert.equal(persisted.rows.length, 2);
    assert.equal(persisted.rows[0].sender_kind, 'PATIENT');
    assert.equal(persisted.rows[1].sender_kind, 'STAFF');

    const wrongTenant = await pool.query(
      `SELECT id FROM patient_conversations WHERE pharmacy_id=$1 AND patient_id=$2`,
      [fixture.otherPharmacy, fixture.patient]
    );
    assert.equal(wrongTenant.rows.length, 0);
  } finally {
    await pool.query('ROLLBACK');
  }
});

test('adherence and side-effect reports persist with pharmacy and patient ownership', async () => {
  await pool.query('BEGIN');
  try {
    const fixture = await createFixture(pool);
    const adherence = await pool.query(`
      INSERT INTO medication_adherence_reports
        (patient_id,pharmacy_id,prescription_id,prescription_item_id,medicine_name,status,
         missed_dose,missed_dose_reason,requires_attention)
      VALUES ($1,$2,$3,$4,'Test Medicine','MISSED_DOSE',true,'Away from home',true)
      RETURNING id
    `, [fixture.patient, fixture.pharmacy, fixture.prescription, fixture.item]);
    const sideEffect = await pool.query(`
      INSERT INTO patient_feedback
        (patient_id,pharmacy_id,prescription_id,prescription_item_id,medicine_name,
         effect_status,description,severity,requires_attention,submission_key)
      VALUES ($1,$2,$3,$4,'Test Medicine','EXPERIENCED','Nausea','SEVERE',true,gen_random_uuid())
      RETURNING id
    `, [fixture.patient, fixture.pharmacy, fixture.prescription, fixture.item]);

    assert.ok(adherence.rows[0].id);
    assert.ok(sideEffect.rows[0].id);
    const unauthorized = await pool.query(
      `SELECT id FROM medication_adherence_reports WHERE patient_id=$1 AND pharmacy_id=$2`,
      [fixture.otherPatient, fixture.pharmacy]
    );
    assert.equal(unauthorized.rows.length, 0);
  } finally {
    await pool.query('ROLLBACK');
  }
});

test('follow-up actions and patient notifications are stored for the correct recipient', async () => {
  await pool.query('BEGIN');
  try {
    const fixture = await createFixture(pool);
    const report = await pool.query(`
      INSERT INTO medication_adherence_reports
        (patient_id,pharmacy_id,prescription_id,prescription_item_id,medicine_name,status)
      VALUES ($1,$2,$3,$4,'Test Medicine','NEEDS_ASSISTANCE') RETURNING id
    `, [fixture.patient, fixture.pharmacy, fixture.prescription, fixture.item]);
    await pool.query(`
      INSERT INTO medication_follow_up_actions
        (pharmacy_id,patient_id,report_type,report_id,action,
         requires_attention,follow_up_status,created_by)
      VALUES ($1,$2,'ADHERENCE',$3,'Contacted patient',true,'FOLLOW_UP',$4)
    `, [fixture.pharmacy, fixture.patient, report.rows[0].id, fixture.user]);
    await pool.query(`
      INSERT INTO patient_notifications
        (pharmacy_id,patient_id,kind,title,body,entity_type,entity_id)
      VALUES ($1,$2,'ADHERENCE_REVIEW','Report reviewed','Your pharmacy reviewed the report','ADHERENCE',$3)
    `, [fixture.pharmacy, fixture.patient, report.rows[0].id]);

    const action = await pool.query(
      `SELECT action,requires_attention,follow_up_status FROM medication_follow_up_actions WHERE report_id=$1`,
      [report.rows[0].id]
    );
    const notification = await pool.query(
      `SELECT kind FROM patient_notifications WHERE patient_id=$1 AND pharmacy_id=$2`,
      [fixture.patient, fixture.pharmacy]
    );
    assert.equal(action.rows[0].action, 'Contacted patient');
    assert.equal(action.rows[0].requires_attention, true);
    assert.equal(notification.rows[0].kind, 'ADHERENCE_REVIEW');
  } finally {
    await pool.query('ROLLBACK');
  }
});

test('pharmacist can resolve feedback and delete only their own notification through the API', async () => {
  const fixture = await createFixture(pool);
  const otherUser = await pool.query(`
    INSERT INTO users (name,email,password_hash,role,pharmacy_id,status)
    VALUES ('Other Pharmacist',$1,'not-a-login-hash','PHARMACIST',$2,'ACTIVE')
    RETURNING id
  `, [`other-${Date.now()}@example.test`, fixture.otherPharmacy]);
  const feedback = await pool.query(`
    INSERT INTO patient_feedback
      (patient_id,pharmacy_id,prescription_id,prescription_item_id,medicine_name,
       effect_status,description,submission_key)
    VALUES ($1,$2,$3,$4,'Test Medicine','EXPERIENCED','Reported effect',gen_random_uuid())
    RETURNING id
  `, [fixture.patient, fixture.pharmacy, fixture.prescription, fixture.item]);
  const app = express();
  app.use(express.json());
  app.use((req, _res, next) => {
    req.session = { user: { id: fixture.user, role: 'PHARMACIST' } };
    next();
  });
  registerPageRoutes(app);
  const server = app.listen(0);

  try {
    await new Promise((resolve, reject) => {
      server.once('listening', resolve);
      server.once('error', reject);
    });
    const response = await fetch(
      `http://127.0.0.1:${server.address().port}/api/patient-feedback/${feedback.rows[0].id}`,
      {
        method: 'PATCH',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ status: 'RESOLVED', staff_response: 'Please contact the pharmacy if symptoms continue.' })
      }
    );
    assert.equal(response.status, 200, await response.text());

    const updated = await pool.query(
      'SELECT status, staff_response, reviewed_by FROM patient_feedback WHERE id = $1',
      [feedback.rows[0].id]
    );
    assert.equal(updated.rows[0].status, 'RESOLVED');
    assert.equal(updated.rows[0].staff_response, 'Please contact the pharmacy if symptoms continue.');
    assert.equal(updated.rows[0].reviewed_by, fixture.user);

    const patientNotice = await pool.query(
      'SELECT body FROM patient_notifications WHERE patient_id = $1 AND entity_id = $2',
      [fixture.patient, feedback.rows[0].id]
    );
    assert.equal(patientNotice.rows[0].body, 'Please contact the pharmacy if symptoms continue.');

    const staffNotice = await pool.query(
      'SELECT id FROM notifications WHERE user_id = $1 AND entity_id = $2',
      [fixture.user, feedback.rows[0].id]
    );
    const otherNotice = await pool.query(`
      INSERT INTO notifications
        (pharmacy_id,user_id,kind,title,body,entity_type,entity_id)
      VALUES ($1,$2,'TEST','Other user notice','Do not delete','TEST',1)
      RETURNING id
    `, [fixture.otherPharmacy, otherUser.rows[0].id]);

    const forbiddenDelete = await fetch(
      `http://127.0.0.1:${server.address().port}/api/notifications/${otherNotice.rows[0].id}`,
      { method: 'DELETE' }
    );
    assert.equal(forbiddenDelete.status, 404);
    const retained = await pool.query('SELECT id FROM notifications WHERE id = $1', [otherNotice.rows[0].id]);
    assert.equal(retained.rows.length, 1);

    const deleteResponse = await fetch(
      `http://127.0.0.1:${server.address().port}/api/notifications/${staffNotice.rows[0].id}`,
      { method: 'DELETE' }
    );
    assert.equal(deleteResponse.status, 200);
    const deleted = await pool.query('SELECT id FROM notifications WHERE id = $1', [staffNotice.rows[0].id]);
    assert.equal(deleted.rows.length, 0);
  } finally {
    if (server.listening) {
      await new Promise((resolve, reject) => server.close((error) => error ? reject(error) : resolve()));
    }
    await pool.query('DELETE FROM notifications WHERE user_id = ANY($1::int[])', [[fixture.user, otherUser.rows[0].id]]);
    await pool.query('UPDATE prescriptions SET created_by = NULL WHERE created_by = $1', [fixture.user]);
    await pool.query(
      'UPDATE patient_feedback SET reviewed_by = NULL, follow_up_by = NULL WHERE reviewed_by = $1 OR follow_up_by = $1',
      [fixture.user]
    );
    await pool.query('DELETE FROM users WHERE id = ANY($1::int[])', [[fixture.user, otherUser.rows[0].id]]);
    await pool.query('DELETE FROM prescriptions WHERE pharmacy_id = ANY($1::int[])', [[fixture.pharmacy, fixture.otherPharmacy]]);
    await pool.query('DELETE FROM medicines WHERE pharmacy_id = ANY($1::int[])', [[fixture.pharmacy, fixture.otherPharmacy]]);
    await pool.query('DELETE FROM pharmacies WHERE id = ANY($1::int[])', [[fixture.pharmacy, fixture.otherPharmacy]]);
  }
});
