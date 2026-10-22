import 'dotenv/config';

export async function sendOtp(phone, code) {
  try {
    let rawPhone = phone;
    let otpCode = code;
    
    if (typeof phone === 'object' && phone !== null) {
      rawPhone = phone.phone || phone.phoneNumber;
      otpCode = phone.code || phone.otp;
    }

    let clean = String(rawPhone).replace(/\D/g, '');
    if (clean.startsWith('0')) clean = '250' + clean.substring(1);
    const formatted = '+' + clean;

    console.log(`\n📡 [YOOLA] Attempting to send OTP to ${formatted}...`);

    const res = await fetch('https://yoolasms.com/api/v1/send.php', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        phone: formatted,
        message: `Your MediFlow OTP is ${otpCode}`,
        api_key: process.env.YOOLA_API_KEY,
        sender: process.env.YOOLA_SENDER || 'YoolaSMS'
      })
    });

    const data = await res.json();
    
    if (!res.ok || data.status !== 'success') {
      console.error('❌ Yoola API Error:', data.message || JSON.stringify(data));
      throw new Error(data.message || 'SMS Failed');
    }
    
    console.log(`✅ [YOOLA] SMS Delivered Successfully!`);
    return data;
  } catch (err) {
    console.error(`❌ OTP Sending Error:`, err.message);
    throw err;
  }
}
