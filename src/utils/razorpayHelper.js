const Razorpay = require('razorpay');
const GlobalSetting = require('../models/GlobalSetting');

async function resolveRazorpayCredentials() {
  let keyId = (process.env.RAZORPAY_KEY_ID || '').trim();
  let keySecret = (process.env.RAZORPAY_KEY_SECRET || '').trim();

  if (!keyId || !keySecret) {
    const settings = await GlobalSetting.findOne().select('razorpayKeyId razorpayKeySecret').lean();
    if (!keyId && settings?.razorpayKeyId) keyId = settings.razorpayKeyId.trim();
    if (!keySecret && settings?.razorpayKeySecret) keySecret = settings.razorpayKeySecret.trim();
  }

  return { keyId, keySecret };
}

async function getRazorpayClientAndCreds() {
  const { keyId, keySecret } = await resolveRazorpayCredentials();
  if (!keyId || !keySecret) {
    throw new Error(
      'Razorpay keys are not configured on server. Please set RAZORPAY_KEY_ID & RAZORPAY_KEY_SECRET in Render Environment or Super Admin Global Settings.'
    );
  }
  const client = new Razorpay({ key_id: keyId, key_secret: keySecret });
  return { client, keyId, keySecret };
}

module.exports = { resolveRazorpayCredentials, getRazorpayClientAndCreds };
