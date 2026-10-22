import { pool } from './src/db.js';

async function wipe() {
  await pool.query('TRUNCATE TABLE users, pharmacies, otp_codes CASCADE;');
  console.log('✅ Live Database wiped clean!');
  await pool.end();
}

wipe();
