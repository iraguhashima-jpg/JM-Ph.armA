import 'dotenv/config';
import { pool } from './db.js';
import { sendSms, SMS_INFO } from './sms.js';

export function startReminderScheduler() {
  if (!SMS_INFO.configured) {
    console.warn('[Reminders] Scheduler is disabled until the SMS provider is configured.');
    return;
  }

  const intervalSeconds = Number(process.env.REMINDER_TICK_SECONDS || '60');
  if (!Number.isInteger(intervalSeconds) || intervalSeconds < 10 || intervalSeconds > 3600) {
    throw new Error('REMINDER_TICK_SECONDS must be an integer between 10 and 3600.');
  }
  console.log(`[Reminders] Scheduler started. Checking every ${intervalSeconds} seconds...`);
  
  setInterval(async () => {
    try {
      // Find reminders that are ACTIVE and due
      const { rows: reminders } = await pool.query(`
        SELECT r.*, p.full_name AS patient_name, ph.name AS pharmacy_name
        FROM reminders r
        JOIN patients p ON p.id = r.patient_id
        JOIN pharmacies ph ON ph.id = r.pharmacy_id
        WHERE r.status = 'ACTIVE'
      `);

      const now = new Date();

      for (const r of reminders) {
        // Calculate when the next dose is due
        const nextDoseTime = new Date(new Date(r.first_dose_at).getTime() + (r.doses_sent * r.interval_minutes * 60000));
        
        if (now >= nextDoseTime) {
          if (r.doses_sent >= r.total_doses) {
            // Mark completed
            await pool.query(`UPDATE reminders SET status = 'COMPLETED' WHERE id = $1`, [r.id]);
            continue;
          }

          // Send the SMS
          const message = `Hello ${r.patient_name}, this is a reminder from ${r.pharmacy_name} to take your medicine: ${r.medicine_name}. Instructions: ${r.dosage_instructions || 'As directed'}. (Dose ${r.doses_sent + 1} of ${r.total_doses})`;
          
          const result = await sendSms({ to: r.phone, body: message });

          // Log the send
          await pool.query(`
            INSERT INTO reminder_sends (reminder_id, dose_number, phone, body, provider, provider_message_id, status)
            VALUES ($1, $2, $3, $4, $5, $6, $7)
          `, [r.id, r.doses_sent + 1, r.phone, message, result.provider, result.providerMessageId || null, result.ok ? 'SENT' : 'FAILED']);

          if (result.ok) {
            const newCount = r.doses_sent + 1;
            const newStatus = newCount >= r.total_doses ? 'COMPLETED' : 'ACTIVE';
            await pool.query(`UPDATE reminders SET doses_sent = $1, status = $2 WHERE id = $3`, [newCount, newStatus, r.id]);
            console.log(`[Reminders] Sent dose ${newCount}/${r.total_doses} to reminder ${r.id}`);
          } else {
            console.error(`[Reminders] SMS failed for reminder ${r.id}: ${result.error}`);
          }
        }
      }
    } catch (err) {
      console.error('[Reminders] Error:', err.message);
    }
  }, intervalSeconds * 1000);
}
