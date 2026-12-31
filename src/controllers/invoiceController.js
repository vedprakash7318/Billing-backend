const crypto = require('crypto');
const mongoose = require('mongoose');
const Invoice = require('../models/Invoice');
const BillSetting = require('../models/BillSetting');
const Product = require('../models/Product');
const Tenant = require('../models/Tenant');
const GlobalSetting = require('../models/GlobalSetting');
const MessageLog = require('../models/MessageLog');
const cache = require('../utils/cache');
const { deductMessageQuota } = require('../utils/quotaHelper');
const { getISTParts } = require('../utils/istTime');

function escapeRegex(text) {
  if (!text) return '';
  return text.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
}

function generateInvoiceNumber() {
  const dateStr = getISTParts(new Date()).dateKey.replace(/-/g, '');
  const randomPart = Math.floor(1000 + Math.random() * 9000);
  return `INV-${dateStr}-${randomPart}`;
}

const SLUG_ALPHABET = 'abcdefghjkmnpqrstuvwxyz23456789';

function createRandomSlug(length = 8) {
  const bytes = crypto.randomBytes(length);
  let out = '';
  for (let i = 0; i < length; i++) {
    out += SLUG_ALPHABET[bytes[i] % SLUG_ALPHABET.length];
  }
  return out;
}

async function generateUniqueBillSlug() {
  for (let attempt = 0; attempt < 8; attempt++) {
    const candidate = createRandomSlug(8);
    const exists = await Invoice.exists({ slug: candidate });
    if (!exists) return candidate;
  }
  return createRandomSlug(12);
}

function resolveShopSlug(tenant) {
  if (tenant?.slug) return tenant.slug.toLowerCase().trim();
  const base = (tenant?.businessName || 'store')
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return base || 'store';
}

function buildPublicReceiptUrl(clientOrigin, shopSlug, billSlug) {
  const base = (clientOrigin || 'http://localhost:3002').replace(/\/$/, '');
  return `${base}/${shopSlug}/${billSlug}`;
}

function buildShareMessage(storeName, receiptUrl) {
  const cleanStore = (storeName || 'Store').trim();
  return `Download your bill from ${cleanStore} click here: ${receiptUrl} Powered by DigiCoders`;
}

// CREATE / GENERATE NEW BILL
exports.createInvoice = async (req, res) => {
  try {
    const tenant = req.tenant;
    const {
      customerName = 'Walk-in Customer',
      customerPhone = '',
      items,
      discount = 0,
      tax = 0,
      paymentMode = 'CASH',
      paymentStatus = 'PAID',
      deliveryMethod = 'PRINT',
      clientOrigin = 'http://localhost:3002',
      notes = '',
    } = req.body;

    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, error: 'At least one item is required in the bill' });
    }

    if ((deliveryMethod === 'SMS' || deliveryMethod === 'WHATSAPP') && (!customerPhone || customerPhone.trim().length < 8)) {
      return res.status(400).json({
        success: false,
        error: `Customer mobile number is required to send bill via ${deliveryMethod}`,
      });
    }

    // Check Global Service Toggles & Tenant Quota Balances
    const [liveTenant, globalSetting] = await Promise.all([
      Tenant.findById(tenant._id),
      GlobalSetting.findOne().lean(),
    ]);

    if (deliveryMethod === 'SMS') {
      if (globalSetting?.isSmsGloballyEnabled === false) {
        return res.status(400).json({
          success: false,
          error: globalSetting?.smsDisabledNotice || 'SMS service is temporarily paused by Super Admin for maintenance.',
        });
      }
      if ((liveTenant?.smsBalance || 0) <= 0) {
        return res.status(400).json({
          success: false,
          error: 'Your store SMS message balance is 0. Please recharge SMS pack from Subscription & Add-On Packs.',
        });
      }
    } else if (deliveryMethod === 'WHATSAPP') {
      if (globalSetting?.isWhatsAppGloballyEnabled === false) {
        return res.status(400).json({
          success: false,
          error: globalSetting?.whatsAppDisabledNotice || 'WhatsApp service is temporarily paused by Super Admin for maintenance.',
        });
      }
      if ((liveTenant?.whatsAppBalance || 0) <= 0) {
        return res.status(400).json({
          success: false,
          error: 'Your store WhatsApp message balance is 0. Please recharge WhatsApp pack from Subscription & Add-On Packs.',
        });
      }
    }

    // Validate items and calculate subtotal
    let subtotal = 0;
    const formattedItems = [];

    for (const it of items) {
      const price = Number(it.price) || 0;
      const quantity = Math.max(1, Number(it.quantity) || 1);
      const total = price * quantity;
      subtotal += total;

      formattedItems.push({
        product: it.product || it.productId || null,
        title: it.title || 'Item',
        uniqueCode: it.uniqueCode || '',
        price,
        quantity,
        total,
      });
    }

    const discountAmount = Math.max(0, Number(discount) || 0);
    const taxAmount = Math.max(0, Number(tax) || 0);
    const grandTotal = Math.max(0, subtotal - discountAmount + taxAmount);

    // Get current bill header/footer settings snapshot
    let billSetting = await BillSetting.findOne({ tenant: tenant._id }).lean();
    if (!billSetting) {
      billSetting = {
        headerTitle: 'TAX INVOICE',
        businessName: tenant.businessName || '',
        tagline: '',
        address: [tenant.address, tenant.city, tenant.state].filter(Boolean).join(', ') || '',
        phone: tenant.phone || '',
        gstin: tenant.gstin || '',
        footerMessage: 'Thank You for Shopping With Us! Visit Again 🙏',
        termsAndConditions: 'Goods once sold cannot be returned without bill.',
        showGstin: true,
        showPhone: true,
        showAddress: true,
        showSignatory: true,
        authorizedSignatoryText: 'Authorized Signatory',
        signatureUrl: '',
        showSignatureImage: true,
      };
    }

    // Ensure unique invoice number
    let invoiceNumber = generateInvoiceNumber();
    let exists = await Invoice.findOne({ tenant: tenant._id, invoiceNumber });
    while (exists) {
      invoiceNumber = generateInvoiceNumber();
      exists = await Invoice.findOne({ tenant: tenant._id, invoiceNumber });
    }

    const billedBy = {
      user: req.user?._id || null,
      name: req.user?.name || (req.user?.role === 'STAFF' ? 'Staff' : 'Admin'),
      role: req.user?.role || 'ADMIN',
      designation: req.user?.designation || (req.user?.role === 'STAFF' ? 'Cashier' : 'Store Admin'),
    };

    const billSlug = await generateUniqueBillSlug();
    const shopSlug = resolveShopSlug(tenant);

    const invoice = await Invoice.create({
      invoiceNumber,
      slug: billSlug,
      tenant: tenant._id,
      customerName: customerName ? customerName.trim() : 'Walk-in Customer',
      customerPhone: customerPhone ? customerPhone.trim() : '',
      items: formattedItems,
      subtotal,
      discount: discountAmount,
      tax: taxAmount,
      grandTotal,
      paymentMode,
      paymentStatus,
      deliveryMethod,
      deliveryStatus: deliveryMethod === 'PRINT' ? 'PRINTED' : 'SENT',
      notes: notes ? notes.trim() : '',
      billedBy,
      billSnapshot: billSetting,
    });

    // Invalidate dashboard & invoice list caches (store + billedBy staff)
    await cache.del(`stats_${tenant._id}`);
    await cache.delPattern(`invoices_${tenant._id}_`);
    if (billedBy?.user) {
      await cache.del(`stats_${tenant._id}_staff_${billedBy.user}`);
    }
    if (req.user?._id) {
      await cache.del(`stats_${tenant._id}_staff_${req.user._id}`);
    }

    const receiptUrl = buildPublicReceiptUrl(clientOrigin, shopSlug, invoice.slug);
    const storeName = billSetting.businessName || tenant.businessName || 'Store';
    const messageText = buildShareMessage(storeName, receiptUrl);

    let whatsappUrl = null;
    let quotaDeducted = false;

    if (deliveryMethod === 'SMS') {
      try {
        console.log(`[SMS DISPATCH] To: ${invoice.customerPhone} | Message: ${messageText}`);
        // Deduct 1 SMS credit with priority (Plan Quota first, then Booster)
        const deductResult = await deductMessageQuota(tenant._id, 'SMS');
        await MessageLog.create({
          tenant: tenant._id,
          invoice: invoice._id,
          type: 'SMS',
          recipient: invoice.customerPhone,
          message: messageText,
          status: 'DELIVERED',
          costDeducted: 1,
        });
        quotaDeducted = true;
      } catch (smsErr) {
        console.error('SMS dispatch error:', smsErr);
        await MessageLog.create({
          tenant: tenant._id,
          invoice: invoice._id,
          type: 'SMS',
          recipient: invoice.customerPhone,
          message: messageText,
          status: 'FAILED',
          failureReason: smsErr.message,
          costDeducted: 0,
        });
      }
    } else if (deliveryMethod === 'WHATSAPP') {
      try {
        const cleanPhone = invoice.customerPhone.replace(/[^0-9]/g, '');
        const phoneWithCountry = cleanPhone.length === 10 ? `91${cleanPhone}` : cleanPhone;
        whatsappUrl = `https://wa.me/${phoneWithCountry}?text=${encodeURIComponent(messageText)}`;
        console.log(`[WHATSAPP DISPATCH] To: ${phoneWithCountry} | Link: ${receiptUrl}`);

        // Deduct 1 WhatsApp credit with priority (Plan Quota first, then Booster)
        const deductResult = await deductMessageQuota(tenant._id, 'WHATSAPP');
        await MessageLog.create({
          tenant: tenant._id,
          invoice: invoice._id,
          type: 'WHATSAPP',
          recipient: phoneWithCountry,
          message: messageText,
          status: 'DELIVERED',
          costDeducted: 1,
        });
        quotaDeducted = true;
      } catch (waErr) {
        console.error('WhatsApp dispatch error:', waErr);
        await MessageLog.create({
          tenant: tenant._id,
          invoice: invoice._id,
          type: 'WHATSAPP',
          recipient: invoice.customerPhone,
          message: messageText,
          status: 'FAILED',
          failureReason: waErr.message,
          costDeducted: 0,
        });
      }
    }

    // Invalidate tenant cache if quota was consumed
    if (quotaDeducted) {
      await cache.del(`sub_overview_${tenant._id}`);
      await cache.del(`stats_${tenant._id}`);
    }

    return res.status(201).json({
      success: true,
      message:
        deliveryMethod === 'PRINT'
          ? 'Bill created and ready to print'
          : `Bill saved and ${deliveryMethod} receipt prepared for ${invoice.customerPhone}`,
      data: {
        ...invoice.toObject(),
        id: invoice._id,
        shopSlug,
        receiptUrl,
        whatsappUrl,
        messageText,
        quotaDeducted,
      },
    });
  } catch (error) {
    console.error('createInvoice error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Error generating bill' });
  }
};

// GET Invoices List
exports.getInvoices = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.max(1, Math.min(100, parseInt(req.query.limit, 10) || 10));
    const search = req.query.search ? req.query.search.trim() : '';
    const paymentMode = req.query.paymentMode;

    const isCacheable = !search && page <= 2;
    const roleScope = req.user?.role === 'STAFF' ? `staff_${req.user._id}` : 'admin';
    const invCacheKey = `invoices_${req.tenant._id}_${roleScope}_p${page}_l${limit}_m${paymentMode || 'ALL'}`;
    if (isCacheable) {
      const cached = await cache.get(invCacheKey);
      if (cached) {
        return res.json({ ...cached, fromCache: true });
      }
    }

    const filter = { tenant: req.tenant._id };
    if (req.user?.role === 'STAFF') {
      filter['billedBy.user'] = req.user._id;
    }

    if (search) {
      const safeSearch = escapeRegex(search);
      filter.$or = [
        { invoiceNumber: { $regex: safeSearch, $options: 'i' } },
        { customerName: { $regex: safeSearch, $options: 'i' } },
        { customerPhone: { $regex: safeSearch, $options: 'i' } },
      ];
    }

    if (paymentMode && paymentMode !== 'ALL') {
      filter.paymentMode = paymentMode;
    }

    const skip = (page - 1) * limit;

    const [total, invoices] = await Promise.all([
      Invoice.countDocuments(filter),
      Invoice.find(filter)
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
    ]);

    const totalPages = Math.ceil(total / limit) || 1;
    const shopSlug = resolveShopSlug(req.tenant);

    // Ensure every returned invoice has a secure unique slug
    const enriched = await Promise.all(
      invoices.map(async (inv) => {
        let slug = inv.slug;
        if (!slug) {
          slug = await generateUniqueBillSlug();
          await Invoice.updateOne({ _id: inv._id, slug: { $exists: false } }, { $set: { slug } }).catch(() => {});
        }
        return { ...inv, id: inv._id, slug, shopSlug };
      })
    );

    const payload = {
      success: true,
      data: enriched,
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasNext: page < totalPages,
        hasPrev: page > 1,
      },
    };

    if (isCacheable) {
      await cache.set(invCacheKey, payload, 30);
    }

    return res.json(payload);
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

// GET Single Invoice by ID
exports.getInvoiceById = async (req, res) => {
  try {
    const query = { _id: req.params.id, tenant: req.tenant._id };
    if (req.user?.role === 'STAFF') {
      query['billedBy.user'] = req.user._id;
    }
    const invoice = await Invoice.findOne(query).lean();
    if (!invoice) {
      return res.status(404).json({ success: false, error: 'Bill/Invoice not found' });
    }
    let slug = invoice.slug;
    if (!slug) {
      slug = await generateUniqueBillSlug();
      await Invoice.updateOne({ _id: invoice._id }, { $set: { slug } }).catch(() => {});
    }
    const shopSlug = resolveShopSlug(req.tenant);
    return res.json({ success: true, data: { ...invoice, id: invoice._id, slug, shopSlug } });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};


// PUBLIC: Get Digital Receipt strictly by shopSlug + unique bill slug (never by guessable ID)
exports.getPublicReceipt = async (req, res) => {
  try {
    const { shopSlug, billSlug } = req.params;
    if (!shopSlug || !billSlug || !shopSlug.trim() || !billSlug.trim()) {
      return res.status(404).json({ success: false, error: 'Invalid receipt link' });
    }

    const cleanShopSlug = shopSlug.trim().toLowerCase();
    const cleanBillSlug = billSlug.trim().toLowerCase();

    const tenant = await Tenant.findOne({ slug: cleanShopSlug })
      .select('_id slug businessName status')
      .lean();
    if (!tenant) {
      return res.status(404).json({ success: false, error: 'Receipt not found' });
    }

    const invoice = await Invoice.findOne({ tenant: tenant._id, slug: cleanBillSlug }).lean();
    if (!invoice) {
      return res.status(404).json({ success: false, error: 'Receipt not found' });
    }

    return res.json({
      success: true,
      data: { ...invoice, id: invoice._id, shopSlug: tenant.slug },
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

// POST Send / Re-send Receipt via SMS or WhatsApp for an existing invoice
exports.sendInvoiceReceipt = async (req, res) => {
  try {
    const { id } = req.params;
    const { method = 'WHATSAPP', phone, clientOrigin = 'http://localhost:3002' } = req.body;

    const invoiceQuery = { _id: id, tenant: req.tenant._id };
    if (req.user?.role === 'STAFF') {
      invoiceQuery['billedBy.user'] = req.user._id;
    }

    const [invoice, tenant, globalSetting] = await Promise.all([
      Invoice.findOne(invoiceQuery),
      Tenant.findById(req.tenant._id),
      GlobalSetting.findOne().lean(),
    ]);

    if (!invoice) {
      return res.status(404).json({ success: false, error: 'Invoice not found' });
    }

    const targetPhone = phone || invoice.customerPhone;
    if (!targetPhone || targetPhone.trim().length < 8) {
      return res.status(400).json({ success: false, error: 'Valid customer phone number is required' });
    }

    if (!invoice.slug) {
      invoice.slug = await generateUniqueBillSlug();
      await invoice.save();
    }

    const shopSlug = resolveShopSlug(tenant || req.tenant);
    const receiptUrl = buildPublicReceiptUrl(clientOrigin, shopSlug, invoice.slug);
    const storeName = invoice.billSnapshot?.businessName || req.tenant.businessName || 'Store';
    const messageText = buildShareMessage(storeName, receiptUrl);

    if (method === 'SMS') {
      if (globalSetting?.isSmsGloballyEnabled === false) {
        return res.status(400).json({
          success: false,
          error: globalSetting?.smsDisabledNotice || 'SMS service is temporarily paused by Super Admin for maintenance.',
        });
      }
      if ((tenant?.smsBalance || 0) <= 0) {
        return res.status(400).json({
          success: false,
          error: 'Store SMS balance is 0. Please recharge SMS pack from Subscription & Add-Ons.',
        });
      }

      console.log(`[SMS SEND] To: ${targetPhone} | Message: ${messageText}`);
      const deductResult = await deductMessageQuota(tenant._id, 'SMS');
      await MessageLog.create({
        tenant: tenant._id,
        invoice: invoice._id,
        type: 'SMS',
        recipient: targetPhone,
        message: messageText,
        status: 'DELIVERED',
        costDeducted: 1,
      });

      return res.json({
        success: true,
        message: `SMS sent successfully to ${targetPhone} (deducted from ${deductResult.deductedFrom})`,
        receiptUrl,
        messageText,
        newBalance: deductResult.newTotal,
        deductedFrom: deductResult.deductedFrom,
      });
    } else {
      if (globalSetting?.isWhatsAppGloballyEnabled === false) {
        return res.status(400).json({
          success: false,
          error: globalSetting?.whatsAppDisabledNotice || 'WhatsApp messaging is temporarily paused by Super Admin for maintenance.',
        });
      }
      if ((tenant?.whatsAppBalance || 0) <= 0) {
        return res.status(400).json({
          success: false,
          error: 'Store WhatsApp balance is 0. Please recharge WhatsApp pack from Subscription & Add-Ons.',
        });
      }

      const cleanPhone = targetPhone.replace(/[^0-9]/g, '');
      const phoneWithCountry = cleanPhone.length === 10 ? `91${cleanPhone}` : cleanPhone;
      const whatsappUrl = `https://wa.me/${phoneWithCountry}?text=${encodeURIComponent(messageText)}`;

      const deductResult = await deductMessageQuota(tenant._id, 'WHATSAPP');
      await MessageLog.create({
        tenant: tenant._id,
        invoice: invoice._id,
        type: 'WHATSAPP',
        recipient: phoneWithCountry,
        message: messageText,
        status: 'DELIVERED',
        costDeducted: 1,
      });

      return res.json({
        success: true,
        message: `WhatsApp receipt ready for ${phoneWithCountry} (deducted from ${deductResult.deductedFrom})`,
        receiptUrl,
        messageText,
        whatsappUrl,
        newBalance: deductResult.newTotal,
        deductedFrom: deductResult.deductedFrom,
      });
    }
  } catch (error) {
    console.error('sendInvoiceReceipt error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Failed to send receipt' });
  }
};

// Export Invoices CSV (Remains accessible during Grace Period for data portability)
exports.exportInvoicesCsv = async (req, res) => {
  try {
    const tenantId = req.tenant._id;
    const csvFilter = { tenant: tenantId, isDeleted: { $ne: true } };
    if (req.user?.role === 'STAFF' && req.user?._id) {
      csvFilter['billedBy.user'] = req.user._id;
    }
    const invoices = await Invoice.find(csvFilter)
      .sort({ createdAt: -1 })
      .limit(5000)
      .lean();

    const csvEscape = (val) => {
      const str = String(val ?? '');
      if (/[",\n\r]/.test(str)) {
        return `"${str.replace(/"/g, '""')}"`;
      }
      return str;
    };

    const headers = [
      'Invoice Number',
      'Date',
      'Customer Name',
      'Customer Phone',
      'Subtotal',
      'Discount',
      'Tax',
      'Total Amount',
      'Payment Method',
      'Payment Status',
    ];

    const rows = [headers.join(',')];
    for (const inv of invoices) {
      const line = [
        csvEscape(inv.invoiceNumber),
        csvEscape(inv.createdAt ? new Date(inv.createdAt).toLocaleString('en-IN', { timeZone: 'Asia/Kolkata' }) : ''),
        csvEscape(inv.customerName || 'Walk-in'),
        csvEscape(inv.customerPhone || ''),
        Number(inv.subtotal || 0).toFixed(2),
        Number(inv.discount || 0).toFixed(2),
        Number(inv.tax || 0).toFixed(2),
        Number(inv.grandTotal || 0).toFixed(2),
        csvEscape(inv.paymentMode || 'CASH'),
        csvEscape(inv.paymentStatus || 'PAID'),
      ];
      rows.push(line.join(','));
    }

    res.setHeader('Content-Type', 'text/csv; charset=utf-8');
    res.setHeader('Content-Disposition', `attachment; filename="invoices_export_${Date.now()}.csv"`);
    return res.send(rows.join('\r\n'));
  } catch (error) {
    console.error('exportInvoicesCsv error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Failed to export invoices' });
  }
};

