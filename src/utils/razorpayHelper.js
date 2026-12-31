const Razorpay = require('razorpay');
const GlobalSetting = require('../models/GlobalSetting');

function resolveRazorpayCredentials() {
  const keyId = (process.env.RAZORPAY_KEY_ID || '').trim();
  const keySecret = (process.env.RAZORPAY_KEY_SECRET || '').trim();
  const webhookSecret = (process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();
  return { keyId, keySecret, webhookSecret };
}

async function resolveWebhookSecret() {
  const envSecret = (process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();
  if (envSecret) return envSecret;
  try {
    const settings = await GlobalSetting.findOne().select('razorpayWebhookSecret').lean();
    return (settings?.razorpayWebhookSecret || '').trim();
  } catch {
    return '';
  }
}

async function getRazorpayClientAndCreds() {
  const { keyId, keySecret } = resolveRazorpayCredentials();
  if (!keyId || !keySecret) {
    throw new Error(
      'Razorpay keys are not configured on server. Please set RAZORPAY_KEY_ID & RAZORPAY_KEY_SECRET in server .env or Render Environment.'
    );
  }
  const client = new Razorpay({ key_id: keyId, key_secret: keySecret });
  return { client, keyId, keySecret };
}

module.exports = { resolveRazorpayCredentials, resolveWebhookSecret, getRazorpayClientAndCreds };
