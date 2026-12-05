const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const User = require('../models/User');
const Invoice = require('../models/Invoice');
const cache = require('../utils/cache');

function escapeRegex(text) {
  if (!text) return '';
  return text.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
}

// GET all employees (STAFF) for the current tenant
exports.getEmployees = async (req, res) => {
  try {
    const tenantId = req.tenant._id;
    const search = req.query.search ? req.query.search.trim() : '';
    const status = req.query.status;
    const isUnfiltered = !search && (!status || status === 'ALL');
    const empCacheKey = `employees_${tenantId}`;

    if (isUnfiltered) {
      const cached = await cache.get(empCacheKey);
      if (cached) {
        return res.json({ ...cached, fromCache: true });
      }
    }

    const filter = { tenant: tenantId, role: 'STAFF', isDeleted: { $ne: true } };

    if (search) {
      const safeSearch = escapeRegex(search);
      filter.$or = [
        { name: { $regex: safeSearch, $options: 'i' } },
        { email: { $regex: safeSearch, $options: 'i' } },
        { phone: { $regex: safeSearch, $options: 'i' } },
        { designation: { $regex: safeSearch, $options: 'i' } },
      ];
    }

    if (status && status !== 'ALL') {
      filter.status = status;
    }

    const employees = await User.find(filter)
      .select('-passwordHash')
      .sort({ createdAt: -1 })
      .lean();

    // Calculate total actual active (non-deleted) staff count for this tenant
    const totalStaffCount = await User.countDocuments({
      tenant: tenantId,
      role: 'STAFF',
      isDeleted: { $ne: true },
    });

    // Quota info from store subscription plan
    let plan = req.tenant?.currentSubscription?.plan;
    if (!plan && req.tenant?.currentSubscription) {
      const Subscription = mongoose.models.Subscription || require('../models/Subscription');
      const sub = await Subscription.findById(req.tenant.currentSubscription).populate('plan').lean();
      plan = sub?.plan;
    }

    const maxStaff = (plan && typeof plan.maxUsers === 'number') ? plan.maxUsers : -1;
    const isLimitReached = maxStaff > 0 && totalStaffCount >= maxStaff;

    const payload = {
      success: true,
      data: employees.map((e) => ({ ...e, id: e._id })),
      total: employees.length,
      quota: {
        current: totalStaffCount,
        max: maxStaff,
        isLimitReached,
        planName: plan?.name || 'Current Plan',
      },
    };

    if (isUnfiltered) {
      await cache.set(empCacheKey, payload, 45);
    }

    return res.json(payload);
  } catch (error) {
    console.error('getEmployees error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Error fetching employees' });
  }
};

// GET single employee by ID (with personal billing performance & recent bills)
exports.getEmployeeById = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(404).json({ success: false, error: 'Employee not found' });
    }

    const employee = await User.findOne({
      _id: id,
      tenant: req.tenant._id,
      role: 'STAFF',
      isDeleted: { $ne: true },
    })
      .select('-passwordHash')
      .lean();

    if (!employee) {
      return res.status(404).json({ success: false, error: 'Employee not found' });
    }

    const now = new Date();
    const startOfToday = new Date(now.getFullYear(), now.getMonth(), now.getDate(), 0, 0, 0, 0);
    const startOfYesterday = new Date(startOfToday);
    startOfYesterday.setDate(startOfYesterday.getDate() - 1);
    const endOfYesterday = new Date(startOfToday.getTime() - 1);

    const staffInvoiceFilter = { tenant: req.tenant._id, 'billedBy.user': employee._id };
    const [allInvoices, recentInvoices] = await Promise.all([
      Invoice.find(staffInvoiceFilter, 'grandTotal createdAt').lean(),
      Invoice.find(staffInvoiceFilter)
        .sort({ createdAt: -1 })
        .limit(10)
        .select('invoiceNumber customerName customerPhone grandTotal paymentMode createdAt items')
        .lean(),
    ]);

    let todaySales = 0, todayBills = 0;
    let yesterdaySales = 0, yesterdayBills = 0;
    let totalSales = 0;
    const totalBills = allInvoices.length;

    allInvoices.forEach((inv) => {
      const amt = Number(inv.grandTotal) || 0;
      const dt = new Date(inv.createdAt);
      totalSales += amt;
      if (dt >= startOfToday) {
        todaySales += amt;
        todayBills += 1;
      } else if (dt >= startOfYesterday && dt <= endOfYesterday) {
        yesterdaySales += amt;
        yesterdayBills += 1;
      }
    });

    const avgBill = totalBills > 0 ? Math.round(totalSales / totalBills) : 0;

    return res.json({
      success: true,
      data: {
        ...employee,
        id: employee._id,
        stats: {
          todaySales,
          todayBills,
          yesterdaySales,
          yesterdayBills,
          totalSales,
          totalBills,
          avgBill,
        },
        recentInvoices: recentInvoices.map((inv) => ({
          id: inv._id,
          invoiceNumber: inv.invoiceNumber,
          customerName: inv.customerName || 'Walk-in Customer',
          customerPhone: inv.customerPhone || '',
          grandTotal: inv.grandTotal,
          paymentMode: inv.paymentMode,
          createdAt: inv.createdAt,
          itemCount: inv.items?.length || 0,
        })),
      },
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

// CREATE new employee
exports.createEmployee = async (req, res) => {
  try {
    const tenantId = req.tenant._id;

    // Check staff quota from store subscription plan
    let plan = req.tenant?.currentSubscription?.plan;
    if (!plan && req.tenant?.currentSubscription) {
      const Subscription = mongoose.models.Subscription || require('../models/Subscription');
      const sub = await Subscription.findById(req.tenant.currentSubscription).populate('plan').lean();
      plan = sub?.plan;
    }

    const maxStaff = (plan && typeof plan.maxUsers === 'number') ? plan.maxUsers : -1;
    const currentStaffCount = await User.countDocuments({
      tenant: tenantId,
      role: 'STAFF',
      isDeleted: { $ne: true },
    });

    if (maxStaff > 0 && currentStaffCount >= maxStaff) {
      return res.status(403).json({
        success: false,
        limitReached: true,
        error: `Staff limit reached! Your current subscription plan (${plan?.name || 'Current Plan'}) allows up to ${maxStaff} cashier staff account${maxStaff > 1 ? 's' : ''}. Please upgrade your plan to add more staff.`,
        quota: {
          current: currentStaffCount,
          max: maxStaff,
          isLimitReached: true,
          planName: plan?.name || 'Current Plan',
        },
      });
    }

    const { name, email, phone = '', password, designation = 'Cashier', status = 'ACTIVE' } = req.body;

    if (!name || !name.trim()) {
      return res.status(400).json({ success: false, error: 'Employee name is required' });
    }
    if (!email || !email.includes('@')) {
      return res.status(400).json({ success: false, error: 'Valid email is required' });
    }
    if (!password || password.length < 6) {
      return res.status(400).json({ success: false, error: 'Password must be at least 6 characters' });
    }

    const cleanEmail = email.toLowerCase().trim();
    const existing = await User.findOne({ email: cleanEmail });
    if (existing) {
      return res.status(409).json({ success: false, error: 'An account with this email already exists' });
    }

    const passwordHash = await bcrypt.hash(password, 10);

    const employee = await User.create({
      name: name.trim(),
      email: cleanEmail,
      phone: phone ? phone.trim() : '',
      passwordHash,
      role: 'STAFF',
      tenant: req.tenant._id,
      designation: designation ? designation.trim() : 'Cashier',
      status: ['ACTIVE', 'INACTIVE', 'SUSPENDED'].includes(status) ? status : 'ACTIVE',
    });

    const result = employee.toObject();
    delete result.passwordHash;
    await cache.del(`stats_${req.tenant._id}`);
    await cache.del(`employees_${req.tenant._id}`);

    return res.status(201).json({
      success: true,
      message: 'Employee added successfully',
      data: { ...result, id: result._id },
    });
  } catch (error) {
    console.error('createEmployee error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Error creating employee' });
  }
};

// UPDATE employee
exports.updateEmployee = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(404).json({ success: false, error: 'Employee not found' });
    }

    const employee = await User.findOne({
      _id: id,
      tenant: req.tenant._id,
      role: 'STAFF',
      isDeleted: { $ne: true },
    });
    if (!employee) {
      return res.status(404).json({ success: false, error: 'Employee not found' });
    }

    const { name, phone, designation, status, newPassword } = req.body;

    if (name && name.trim()) employee.name = name.trim();
    if (phone !== undefined) employee.phone = phone.trim();
    if (designation && designation.trim()) employee.designation = designation.trim();
    if (status && ['ACTIVE', 'INACTIVE', 'SUSPENDED'].includes(status)) {
      employee.status = status;
    }

    if (newPassword && newPassword.trim()) {
      if (newPassword.trim().length < 6) {
        return res.status(400).json({ success: false, error: 'New password must be at least 6 characters' });
      }
      employee.passwordHash = await bcrypt.hash(newPassword.trim(), 10);
    }

    await employee.save();

    await cache.del(`employees_${req.tenant._id}`);
    await cache.del(`auth_user_${employee._id}`);

    const result = employee.toObject();
    delete result.passwordHash;

    return res.json({
      success: true,
      message: 'Employee updated successfully',
      data: { ...result, id: result._id },
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};

// DELETE employee
exports.deleteEmployee = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(404).json({ success: false, error: 'Employee not found' });
    }

    const employee = await User.findOne({
      _id: id,
      tenant: req.tenant._id,
      role: 'STAFF',
      isDeleted: { $ne: true },
    });
    if (!employee) {
      return res.status(404).json({ success: false, error: 'Employee not found' });
    }

    employee.isDeleted = true;
    employee.deletedAt = new Date();
    employee.status = 'INACTIVE';
    if (employee.email && !employee.email.startsWith('deleted_')) {
      employee.deletedEmail = employee.email;
      employee.email = `deleted_${Date.now()}_${employee.email}`;
    }
    await employee.save();

    await cache.del(`stats_${req.tenant._id}`);
    await cache.del(`stats_${req.tenant._id}_staff_${employee._id}`);
    await cache.del(`employees_${req.tenant._id}`);
    await cache.del(`auth_user_${employee._id}`);

    return res.json({
      success: true,
      message: 'Employee soft-deleted successfully (billing history preserved)',
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
};
