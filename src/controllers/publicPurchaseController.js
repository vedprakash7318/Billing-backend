const crypto = require('crypto');
const mongoose = require('mongoose');
const bcrypt = require('bcryptjs');
const Plan = require('../models/Plan');
const User = require('../models/User');
const Subscription = require('../models/Subscription');
const GlobalSetting = require('../models/GlobalSetting');
const DemoRequest = require('../models/DemoRequest');
const PendingPurchase = require('../models/PendingPurchase');
const PaymentRecord = require('../models/PaymentRecord');
const { provisionStoreAndSubscription } = require('../utils/onboardingHelper');
const { sendStoreActivationEmail, notifySuperAdminNewStore } = require('../utils/emailService');
const { recordPaymentEvent } = require('../utils/paymentRecorder');
const { resolveRazorpayCredentials, getRazorpayClientAndCreds } = require('../utils/razorpayHelper');
const {
  pollRazorpayPaymentStatus,
  createCombinedPlanAutoPaySubscription,
  applyInitialAutoPayToProvisionedStore,
  formatPaymentMethodFromRazorpay,
} = require('../utils/autoPayRenewalHelper');
const { ensureGstInvoiceForPayment } = require('../utils/gstInvoicePdf');
const { formatDurationLabel, calculateSubscriptionDates } = require('../utils/duration');

function validateSignupInput(body) {
  const { businessName, ownerName, email, phone, password, planId } = body || {};
  if (!businessName || !businessName.trim()) return 'Business / Shop name is required';
  if (!ownerName || !ownerName.trim()) return 'Owner name is required';
  if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email.trim())) return 'Valid email address is required';
  if (!phone || String(phone).replace(/\D/g, '').length < 10) return 'Valid 10-digit mobile number is required';
  if (!password || String(password).length < 4) return 'Password must be at least 4 characters';
  if (!planId || !mongoose.Types.ObjectId.isValid(planId)) return 'Please select a valid subscription plan';
  return null;
}

async function resolveAppLinks() {
  const settings = await GlobalSetting.findOne().lean();
  const appDownloadUrl = (settings?.appDownloadUrl || process.env.APP_DOWNLOAD_URL || '').trim();
  const adminWebUrl = (settings?.adminWebUrl || process.env.ADMIN_WEB_URL || '').trim();
  return { appDownloadUrl, adminWebUrl };
}

// 1. PUBLIC: List active subscription plans, app links & WhatsApp contact details
exports.getPublicPlans = async (req, res) => {
  try {
    const [plans, links, rzpCreds, globalSetting] = await Promise.all([
      Plan.find({ isActive: true }).sort({ sortOrder: 1, price: 1 }).lean(),
      resolveAppLinks(),
      resolveRazorpayCredentials(),
      GlobalSetting.findOne().select('salesWhatsAppNumber supportWhatsAppNumber supportCallNumber supportEmail').lean(),
    ]);

    return res.json({
      success: true,
      data: plans.map((p) => ({ ...p, id: p._id })),
      razorpayKeyId: rzpCreds.keyId || '',
      links,
      contact: {
        whatsappNumber: (globalSetting?.salesWhatsAppNumber || globalSetting?.supportWhatsAppNumber || '').trim(),
        callNumber: (globalSetting?.supportCallNumber || '').trim(),
        email: (globalSetting?.supportEmail || '').trim(),
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message || 'Failed to load plans' });
  }
};

// 1B. PUBLIC: Submit Book Demo request (saved for Super Admin)
exports.bookDemo = async (req, res) => {
  try {
    const { name, phone, businessName = '', note = '' } = req.body || {};
    if (!name || !String(name).trim()) {
      return res.status(400).json({ success: false, error: 'Please enter your name' });
    }
    const cleanDigits = String(phone || '').replace(/\D/g, '');
    if (cleanDigits.length < 10) {
      return res.status(400).json({ success: false, error: 'Please enter a valid 10-digit mobile / WhatsApp number' });
    }

    const demo = await DemoRequest.create({
      name: String(name).trim(),
      phone: String(phone).trim(),
      businessName: String(businessName || '').trim(),
      note: String(note || '').trim(),
      source: 'WEBSITE',
    });

    return res.status(201).json({
      success: true,
      message: 'Demo request submitted! Hamari team aapse jaldi contact karegi.',
      data: { id: demo._id, name: demo.name, phone: demo.phone },
    });
  } catch (error) {
    console.error('bookDemo error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Failed to submit demo request' });
  }
};

// 2. PUBLIC: Pre-check store details & create Razorpay order for paid plan
exports.createPurchaseOrder = async (req, res) => {
  try {
    const validationErr = validateSignupInput(req.body);
    if (validationErr) {
      return res.status(400).json({ success: false, error: validationErr });
    }

    const cleanEmail = req.body.email.toLowerCase().trim();
    const existingUser = await User.findOne({ email: cleanEmail }).lean();
    if (existingUser) {
      return res.status(409).json({
        success: false,
        error: 'An account with this email already exists. Please use a different email or log in directly.',
      });
    }

    const plan = await Plan.findOne({ _id: req.body.planId, isActive: true });
    if (!plan) {
      return res.status(404).json({ success: false, error: 'Selected plan is unavailable' });
    }

    const isFree = plan.planType === 'FREE_TRIAL' || plan.planType === 'FREE' || Number(plan.price) <= 0;
    if (isFree) {
      return res.json({
        success: true,
        isFreePlan: true,
        plan: { ...plan.toObject(), id: plan._id },
      });
    }

    const { client: razorpay, keyId } = await getRazorpayClientAndCreds();
    const amountInPaise = Math.round(Number(plan.price) * 100);
    const wantsAutoPay = Boolean(req.body.enableAutoPay) && plan.durationType !== 'LIFETIME';
    const pwdHash = await bcrypt.hash(String(req.body.password), 10);

    if (wantsAutoPay) {
      const billingDurationType = plan.autoPayRenewalDurationType || plan.durationType;
      const billingDurationValue = plan.autoPayRenewalDurationValue || plan.durationValue || 1;
      const cycleLabel = formatDurationLabel(billingDurationType, billingDurationValue);
      const { endDate: projectedEndDate } = calculateSubscriptionDates(plan.durationType, plan.durationValue);

      const combined = await createCombinedPlanAutoPaySubscription({
        razorpay,
        keyId,
        plan,
        projectedEndDate,
        billingDurationType,
        billingDurationValue,
        amountInPaise,
        cycleLabel,
        businessName: req.body.businessName.trim().slice(0, 60),
        tenantId: null,
        notes: {
          type: 'PUBLIC_STORE_SIGNUP_AUTOPAY',
          planId: plan._id.toString(),
          email: cleanEmail,
          businessName: req.body.businessName.trim().slice(0, 60),
        },
      });

      if (combined?.rzpSub?.id) {
        const subPlaceholderOrderId = `sub_pending_${combined.rzpSub.id}`;
        await PendingPurchase.findOneAndUpdate(
          { razorpaySubscriptionId: combined.rzpSub.id },
          {
            $set: {
              razorpayOrderId: subPlaceholderOrderId,
              razorpaySubscriptionId: combined.rzpSub.id,
              enableAutoPay: true,
              plan: plan._id,
              businessName: req.body.businessName.trim(),
              ownerName: req.body.ownerName.trim(),
              email: cleanEmail,
              phone: (req.body.phone || '').trim(),
              passwordHash: pwdHash,
              address: (req.body.address || '').trim(),
              city: (req.body.city || '').trim(),
              state: (req.body.state || '').trim(),
              pincode: (req.body.pincode || '').trim(),
              gstin: (req.body.gstin || '').trim().toUpperCase(),
              status: 'PENDING',
            },
          },
          { upsert: true }
        ).catch(() => {});

        return res.json({
          success: true,
          isFreePlan: false,
          mode: 'SUBSCRIPTION',
          autoPayEnabledAtPurchase: true,
          subscriptionId: combined.rzpSub.id,
          amount: amountInPaise,
          currency: plan.currency || 'INR',
          keyId,
          nextDebitDate: combined.nextDebitDate,
          cycleLabel,
          plan: { ...plan.toObject(), id: plan._id },
        });
      }
    }

    const receipt = `pub_${Date.now().toString().slice(-10)}`;

    const order = await razorpay.orders.create({
      amount: amountInPaise,
      currency: plan.currency || 'INR',
      payment_capture: 1,
      receipt,
      notes: {
        type: 'PUBLIC_STORE_SIGNUP',
        planId: plan._id.toString(),
        email: cleanEmail,
        businessName: req.body.businessName.trim().slice(0, 60),
      },
    });

    // Store hashed pending purchase so webhook / zero-webhook poller can still provision if customer closes browser mid-checkout
    await PendingPurchase.findOneAndUpdate(
      { razorpayOrderId: order.id },
      {
        $set: {
          razorpayOrderId: order.id,
          enableAutoPay: false,
          plan: plan._id,
          businessName: req.body.businessName.trim(),
          ownerName: req.body.ownerName.trim(),
          email: cleanEmail,
          phone: (req.body.phone || '').trim(),
          passwordHash: pwdHash,
          address: (req.body.address || '').trim(),
          city: (req.body.city || '').trim(),
          state: (req.body.state || '').trim(),
          pincode: (req.body.pincode || '').trim(),
          gstin: (req.body.gstin || '').trim().toUpperCase(),
          status: 'PENDING',
        },
      },
      { upsert: true }
    ).catch(() => {});

    return res.json({
      success: true,
      isFreePlan: false,
      mode: 'ORDER',
      autoPayEnabledAtPurchase: false,
      orderId: order.id,
      amount: order.amount,
      currency: order.currency,
      keyId,
      plan: { ...plan.toObject(), id: plan._id },
    });
  } catch (error) {
    console.error('createPurchaseOrder error:', error);
    return res.status(500).json({
      success: false,
      error: error.error?.description || error.message || 'Unable to initiate payment order',
    });
  }
};

// 3. PUBLIC: Verify Razorpay payment, activate Store Admin account, and send email with credentials & APK link
exports.verifyAndActivatePurchase = async (req, res) => {
  try {
    const validationErr = validateSignupInput(req.body);
    if (validationErr) {
      return res.status(400).json({ success: false, error: validationErr });
    }

    const {
      razorpay_order_id = '',
      razorpay_payment_id = '',
      razorpay_signature = '',
      razorpay_subscription_id = '',
      subscriptionId = '',
      businessName,
      ownerName,
      email,
      phone,
      password,
      address,
      city,
      state,
      pincode,
      gstin,
      planId,
    } = req.body;

    const effectiveSubId = String(razorpay_subscription_id || subscriptionId || '').trim();
    const effectiveOrderId = String(razorpay_order_id || '').trim();

    if (!razorpay_payment_id || (!effectiveOrderId && !effectiveSubId)) {
      return res.status(400).json({
        success: false,
        error: 'Incomplete payment verification payload (payment_id and order_id or subscription_id required)',
      });
    }

    const { keySecret } = await resolveRazorpayCredentials();
    if (!keySecret) {
      return res.status(500).json({ success: false, error: 'Payment secret is not configured on server' });
    }

    let verifiedVia = 'SIGNATURE';
    let sigMatched = false;
    if (razorpay_signature && typeof razorpay_signature === 'string') {
      const sigBuf = Buffer.from(razorpay_signature, 'utf8');
      if (effectiveSubId) {
        const expectedSubSig = crypto
          .createHmac('sha256', keySecret)
          .update(`${razorpay_payment_id}|${effectiveSubId}`)
          .digest('hex');
        const expSubBuf = Buffer.from(expectedSubSig, 'utf8');
        if (expSubBuf.length === sigBuf.length && crypto.timingSafeEqual(expSubBuf, sigBuf)) {
          sigMatched = true;
        }
      }
      if (!sigMatched && effectiveOrderId) {
        const expectedOrderSig = crypto
          .createHmac('sha256', keySecret)
          .update(`${effectiveOrderId}|${razorpay_payment_id}`)
          .digest('hex');
        const expOrdBuf = Buffer.from(expectedOrderSig, 'utf8');
        if (expOrdBuf.length === sigBuf.length && crypto.timingSafeEqual(expOrdBuf, sigBuf)) {
          sigMatched = true;
        }
      }
    }

    let verifiedAmountInPaise = null;
    let resolvedOrderId = effectiveOrderId;
    let paymentMethodLabel = effectiveSubId ? 'UPI AutoPay' : 'RAZORPAY';
    let rzpSubObj = null;

    try {
      const { client: razorpay } = await getRazorpayClientAndCreds();
      const [rzpOrder, rzpSub, rzpPayInit] = await Promise.all([
        effectiveOrderId ? razorpay.orders.fetch(effectiveOrderId).catch(() => null) : Promise.resolve(null),
        effectiveSubId ? razorpay.subscriptions.fetch(effectiveSubId).catch(() => null) : Promise.resolve(null),
        sigMatched
          ? razorpay.payments.fetch(razorpay_payment_id).catch(() => null)
          : pollRazorpayPaymentStatus(razorpay, razorpay_payment_id, 3, 1200).catch(() => null),
      ]);
      rzpSubObj = rzpSub;

      if (rzpSub?.notes?.planId && String(rzpSub.notes.planId) !== String(planId)) {
        return res.status(400).json({ success: false, error: 'Subscription plan mismatch. Payment rejected.' });
      }
      if (rzpOrder?.notes?.planId && String(rzpOrder.notes.planId) !== String(planId)) {
        return res.status(400).json({ success: false, error: 'Order plan mismatch. Payment rejected.' });
      }
      if (effectiveOrderId && rzpPayInit?.order_id && rzpPayInit.order_id !== effectiveOrderId) {
        return res.status(400).json({ success: false, error: 'Payment does not belong to this order.' });
      }
      if (effectiveSubId && rzpPayInit?.subscription_id && rzpPayInit.subscription_id !== effectiveSubId) {
        return res.status(400).json({ success: false, error: 'Payment does not belong to this subscription.' });
      }

      let rzpPayment = rzpPayInit;
      if (rzpPayment) {
        if (!resolvedOrderId && rzpPayment.order_id) {
          resolvedOrderId = rzpPayment.order_id;
        }
        paymentMethodLabel = formatPaymentMethodFromRazorpay(rzpPayment, paymentMethodLabel);
        if (rzpPayment.status === 'authorized') {
          try {
            rzpPayment = await razorpay.payments.capture(
              razorpay_payment_id,
              rzpPayment.amount,
              rzpPayment.currency || 'INR'
            );
          } catch {
            const refetched = await razorpay.payments.fetch(razorpay_payment_id).catch(() => null);
            if (refetched) rzpPayment = refetched;
          }
        }

        verifiedAmountInPaise = rzpPayment.amount || null;
        if (!sigMatched && rzpPayment.status === 'captured') {
          const orderMatches = !effectiveOrderId || rzpPayment.order_id === effectiveOrderId;
          let subMatches = !effectiveSubId || rzpPayment.subscription_id === effectiveSubId;
          if (!subMatches && effectiveSubId && rzpPayment.invoice_id) {
            const inv = await razorpay.invoices.fetch(rzpPayment.invoice_id).catch(() => null);
            if (inv?.subscription_id === effectiveSubId) subMatches = true;
          }
          if (!subMatches && effectiveSubId && rzpSub && ['active', 'authenticated'].includes(rzpSub.status)) {
            subMatches = true;
          }
          if (orderMatches && subMatches) {
            sigMatched = true;
            verifiedVia = 'RAZORPAY_API';
          }
        } else if (!sigMatched && (rzpPayment.status === 'created' || rzpPayment.status === 'authorized')) {
          return res.status(202).json({
            success: true,
            pending: true,
            status: 'PENDING',
            message: 'Payment bank se confirm ho raha hai. Kuch seconds me aapka account activate ho jayega.',
            data: { orderId: resolvedOrderId, subscriptionId: effectiveSubId, paymentId: razorpay_payment_id, status: 'PENDING' },
          });
        }
      }
    } catch {}

    if (!sigMatched) {
      return res.status(400).json({ success: false, error: 'Payment signature verification failed' });
    }

    // Prevent duplicate activation if user refreshes, clicks twice, or webhook/auto-sync already provisioned
    const findExistingProvisionedSub = async () =>
      Subscription.findOne({ transactionRef: razorpay_payment_id })
        .populate('tenant')
        .populate('plan')
        .lean();

    const pendingClaimQuery = effectiveSubId
      ? {
          $or: [
            { razorpaySubscriptionId: effectiveSubId },
            ...(resolvedOrderId ? [{ razorpayOrderId: resolvedOrderId }] : []),
          ],
          status: 'PENDING',
        }
      : { razorpayOrderId: resolvedOrderId, status: 'PENDING' };

    const claimPending = await PendingPurchase.findOneAndUpdate(
      pendingClaimQuery,
      { $set: { status: 'PROCESSING' } },
      { new: true }
    ).catch(() => null);

    if (!claimPending) {
      for (let i = 0; i < 4; i++) {
        const alreadySub = await findExistingProvisionedSub();
        if (alreadySub && alreadySub.tenant) break;
        await new Promise((r) => setTimeout(r, 400));
      }
    }

    const existingSub = await findExistingProvisionedSub();
    if (existingSub && existingSub.tenant) {
      const links = await resolveAppLinks();
      return res.json({
        success: true,
        message: 'Store is already activated for this payment!',
        data: {
          businessName: existingSub.tenant.businessName,
          slug: existingSub.tenant.slug,
          email: email.toLowerCase().trim(),
          password,
          planName: existingSub.plan?.name || 'Active Plan',
          endDate: existingSub.endDate,
          paymentRef: razorpay_payment_id,
          amountPaid: existingSub.amountPaid,
          autoPayEnabled: Boolean(existingSub.isAutoPayEnabled || effectiveSubId),
          razorpaySubscriptionId: effectiveSubId || existingSub.razorpaySubscriptionId || '',
          links,
          emailSent: true,
        },
      });
    }

    const cleanEmail = email.toLowerCase().trim();
    const existingUser = await User.findOne({ email: cleanEmail }).lean();
    if (existingUser) {
      const webhookSub = await findExistingProvisionedSub();
      if (webhookSub && webhookSub.tenant) {
        const links = await resolveAppLinks();
        return res.json({
          success: true,
          message: 'Store is already activated for this payment!',
          data: {
            businessName: webhookSub.tenant.businessName,
            slug: webhookSub.tenant.slug,
            email: cleanEmail,
            password,
            planName: webhookSub.plan?.name || 'Active Plan',
            endDate: webhookSub.endDate,
            paymentRef: razorpay_payment_id,
            amountPaid: webhookSub.amountPaid,
            autoPayEnabled: Boolean(webhookSub.isAutoPayEnabled || effectiveSubId),
            razorpaySubscriptionId: effectiveSubId || webhookSub.razorpaySubscriptionId || '',
            links,
            emailSent: true,
          },
        });
      }
      return res.status(409).json({
        success: false,
        error: 'An account with this email already exists.',
      });
    }

    const plan = await Plan.findById(planId);
    if (!plan) {
      return res.status(404).json({ success: false, error: 'Selected plan not found' });
    }
    if (verifiedAmountInPaise !== null && Math.round(Number(plan.price) * 100) > Number(verifiedAmountInPaise)) {
      return res.status(400).json({ success: false, error: 'Paid amount does not match selected plan price' });
    }

    const { tenant, subscription } = await provisionStoreAndSubscription({
      businessName,
      ownerName,
      email: cleanEmail,
      password,
      phone,
      address,
      city,
      state,
      pincode,
      gstin,
      plan,
      paymentStatus: 'PAID',
      paymentMethod: effectiveSubId ? 'UPI' : (paymentMethodLabel || 'RAZORPAY'),
      amountPaid: plan.price,
      transactionRef: razorpay_payment_id,
      razorpayOrderId: resolvedOrderId,
      notes: effectiveSubId
        ? `Self-serve Website Purchase with AutoPay (Sub: ${effectiveSubId}, Payment: ${razorpay_payment_id})`
        : `Self-serve Website Purchase (Order: ${resolvedOrderId}, Payment: ${razorpay_payment_id})`,
      performedBy: cleanEmail,
    });

    if (effectiveSubId) {
      await applyInitialAutoPayToProvisionedStore({
        tenantId: tenant._id,
        subscriptionId: subscription._id,
        subEndDate: subscription.endDate,
        plan,
        rzpSubscriptionId: effectiveSubId,
        paymentMethodLabel,
        rzpSubObj,
      });
    }

    const pendingCompleteQuery = effectiveSubId
      ? { $or: [{ razorpaySubscriptionId: effectiveSubId }, ...(resolvedOrderId ? [{ razorpayOrderId: resolvedOrderId }] : [])] }
      : { razorpayOrderId: resolvedOrderId };
    await PendingPurchase.updateOne(
      pendingCompleteQuery,
      {
        $set: {
          status: 'COMPLETED',
          completedTenant: tenant._id,
          completedAt: new Date(),
          ...(resolvedOrderId ? { razorpayOrderId: resolvedOrderId } : {}),
        },
      }
    ).catch(() => {});

    const billingDurationType = plan.autoPayRenewalDurationType || plan.durationType;
    const billingDurationValue = plan.autoPayRenewalDurationValue || plan.durationValue || 1;
    const displayCycleLabel = effectiveSubId
      ? formatDurationLabel(billingDurationType, billingDurationValue)
      : formatDurationLabel(plan.durationType, plan.durationValue);

    const paymentRecord = await recordPaymentEvent({
      tenantId: tenant._id,
      planId: plan._id,
      subscriptionId: subscription._id,
      businessName: tenant.businessName,
      ownerName: ownerName.trim(),
      email: cleanEmail,
      phone: phone || '',
      type: 'PLAN_PURCHASE',
      status: 'SUCCESS',
      amount: plan.price,
      currency: plan.currency || 'INR',
      paymentMethod: paymentMethodLabel,
      planName: plan.name,
      cycleLabel: displayCycleLabel,
      razorpayPaymentId: razorpay_payment_id,
      razorpayOrderId: resolvedOrderId,
      razorpaySubscriptionId: effectiveSubId,
      verifiedVia,
      notes: effectiveSubId ? 'Website Self-Serve Store Activation + UPI AutoPay ON' : 'Website Self-Serve Store Activation',
    });

    const invoiceBundle = await ensureGstInvoiceForPayment(paymentRecord, { tenant, subscription, plan }).catch(() => null);
    if (invoiceBundle?.invoiceNumber) {
      await Subscription.updateOne({ _id: subscription._id }, { $set: { gstInvoiceNumber: invoiceBundle.invoiceNumber } }).catch(() => {});
    }

    const links = await resolveAppLinks();
    const emailPromise = sendStoreActivationEmail({
      toEmail: cleanEmail,
      ownerName: ownerName.trim(),
      businessName: tenant.businessName,
      password,
      planName: plan.name,
      startDate: subscription.startDate,
      endDate: subscription.endDate,
      amountPaid: plan.price,
      paymentRef: razorpay_payment_id,
      paymentModeLabel: effectiveSubId ? 'UPI AutoPay (Auto-Renewal ON)' : 'One-Time Payment (Razorpay)',
      billingCycle: displayCycleLabel,
      invoiceNumber: invoiceBundle?.invoiceNumber || '',
      attachmentBase64: invoiceBundle?.attachmentBase64 || '',
      attachmentName: invoiceBundle?.attachmentName || '',
      appDownloadUrl: links.appDownloadUrl,
      adminWebUrl: links.adminWebUrl,
    });

    emailPromise
      .then((resEmail) => {
        if (paymentRecord?._id) {
          PaymentRecord.updateOne(
            { _id: paymentRecord._id },
            {
              $set: {
                invoiceEmailSentAt: resEmail?.sent ? new Date() : null,
                invoiceEmailStatus: resEmail?.sent ? 'SENT' : 'FAILED',
                invoiceEmailError: resEmail?.sent ? '' : (resEmail?.reason || ''),
              },
            }
          ).catch(() => {});
        }
      })
      .catch(() => {});

    notifySuperAdminNewStore({
      businessName: tenant.businessName,
      ownerName: ownerName.trim(),
      email: cleanEmail,
      phone,
      planName: plan.name,
      amountPaid: plan.price,
      paymentMethod: paymentMethodLabel,
      paymentRef: razorpay_payment_id,
      source: effectiveSubId ? 'Website Self-Purchase (AutoPay ON)' : 'Website Self-Purchase',
    }).catch(() => {});

    const emailResult = await Promise.race([
      emailPromise,
      new Promise((resolve) => setTimeout(() => resolve({ sent: true, deferred: true }), 4000)),
    ]);

    return res.status(201).json({
      success: true,
      message: effectiveSubId
        ? 'Payment verified! Store & UPI AutoPay activated. Credentials emailed to you.'
        : emailResult.sent
          ? 'Payment verified! Store activated & credentials emailed to you.'
          : 'Payment verified & Store activated! Save your credentials below.',
      data: {
        businessName: tenant.businessName,
        slug: tenant.slug,
        email: cleanEmail,
        password,
        planName: plan.name,
        endDate: subscription.endDate,
        paymentRef: razorpay_payment_id,
        amountPaid: plan.price,
        autoPayEnabled: Boolean(effectiveSubId),
        razorpaySubscriptionId: effectiveSubId || '',
        links,
        emailSent: emailResult.sent,
        emailReason: emailResult.reason || null,
      },
    });
  } catch (error) {
    console.error('verifyAndActivatePurchase error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Activation failed' });
  }
};

// 4. PUBLIC: Activate Free Trial / Zero-price Plan & send credentials email
exports.activateFreePurchase = async (req, res) => {
  try {
    const validationErr = validateSignupInput(req.body);
    if (validationErr) {
      return res.status(400).json({ success: false, error: validationErr });
    }

    const cleanEmail = req.body.email.toLowerCase().trim();
    const existingUser = await User.findOne({ email: cleanEmail }).lean();
    if (existingUser) {
      return res.status(409).json({
        success: false,
        error: 'An account with this email already exists. Please login instead.',
      });
    }

    const plan = await Plan.findOne({ _id: req.body.planId, isActive: true });
    if (!plan) {
      return res.status(404).json({ success: false, error: 'Selected plan is unavailable' });
    }

    const isFree = plan.planType === 'FREE_TRIAL' || plan.planType === 'FREE' || Number(plan.price) <= 0;
    if (!isFree) {
      return res.status(400).json({ success: false, error: 'Paid plans require Razorpay checkout verification' });
    }

    const { businessName, ownerName, phone, password, address, city, state, pincode, gstin } = req.body;
    const { tenant, subscription } = await provisionStoreAndSubscription({
      businessName,
      ownerName,
      email: cleanEmail,
      password,
      phone,
      address,
      city,
      state,
      pincode,
      gstin,
      plan,
      paymentStatus: 'FREE',
      paymentMethod: 'FREE',
      amountPaid: 0,
      notes: `Self-serve Website Free Activation (${plan.name})`,
      performedBy: cleanEmail,
    });

    const links = await resolveAppLinks();
    const [emailResult] = await Promise.all([
      sendStoreActivationEmail({
        toEmail: cleanEmail,
        ownerName: ownerName.trim(),
        businessName: tenant.businessName,
        password,
        planName: plan.name,
        endDate: subscription.endDate,
        amountPaid: 0,
        paymentRef: 'FREE_TRIAL',
        appDownloadUrl: links.appDownloadUrl,
        adminWebUrl: links.adminWebUrl,
      }),
      notifySuperAdminNewStore({
        businessName: tenant.businessName,
        ownerName: ownerName.trim(),
        email: cleanEmail,
        phone,
        planName: plan.name,
        amountPaid: 0,
        paymentMethod: 'FREE',
        paymentRef: 'FREE_TRIAL',
        source: 'Website Free Trial',
      }).catch(() => {}),
    ]);

    return res.status(201).json({
      success: true,
      message: emailResult.sent
        ? 'Store activated! Your credentials & app link have been sent to your email.'
        : 'Store activated! Your login credentials are ready below.',
      data: {
        businessName: tenant.businessName,
        slug: tenant.slug,
        email: cleanEmail,
        password,
        planName: plan.name,
        endDate: subscription.endDate,
        paymentRef: 'FREE_TRIAL',
        amountPaid: 0,
        links,
        emailSent: emailResult.sent,
        emailReason: emailResult.reason || null,
      },
    });
  } catch (error) {
    console.error('activateFreePurchase error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Activation failed' });
  }
};
