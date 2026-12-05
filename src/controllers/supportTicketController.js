const mongoose = require('mongoose');
const SupportTicket = require('../models/SupportTicket');
const Tenant = require('../models/Tenant');
const GlobalSetting = require('../models/GlobalSetting');

const DEFAULT_SUPPORT_CATEGORIES = [
  { label: 'Billing & POS', adminOnly: false, isActive: true },
  { label: 'Thermal Printer / Bluetooth', adminOnly: false, isActive: true },
  { label: 'Subscription & Payment', adminOnly: true, isActive: true },
  { label: 'SMS & WhatsApp Receipts', adminOnly: true, isActive: true },
  { label: 'Login & Account Access', adminOnly: false, isActive: true },
  { label: 'App Bug / Error', adminOnly: false, isActive: true },
  { label: 'Other Issue', adminOnly: false, isActive: true },
];

async function ensureGlobalSettingWithCategories() {
  let settings = await GlobalSetting.findOne();
  if (!settings) {
    settings = await GlobalSetting.create({ supportCategories: DEFAULT_SUPPORT_CATEGORIES });
  } else if (!Array.isArray(settings.supportCategories) || settings.supportCategories.length === 0) {
    settings.supportCategories = DEFAULT_SUPPORT_CATEGORIES;
    await settings.save();
  }
  return settings;
}

function escapeRegex(text) {
  if (!text) return '';
  return text.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
}

async function generateTicketNumber() {
  for (let i = 0; i < 6; i++) {
    const num = Math.floor(100000 + Math.random() * 900000);
    const candidate = `TKT-${num}`;
    const exists = await SupportTicket.exists({ ticketNumber: candidate });
    if (!exists) return candidate;
  }
  return `TKT-${Date.now().toString().slice(-7)}`;
}

// CLIENT ADMIN / STAFF: Get active dynamic support problem categories
exports.getClientCategories = async (req, res) => {
  try {
    const settings = await ensureGlobalSettingWithCategories();
    const isStaff = req.user?.role === 'STAFF';
    const categories = (settings.supportCategories || [])
      .filter((c) => c.isActive !== false && (!isStaff || !c.adminOnly))
      .map((c) => ({
        id: c._id,
        label: c.label,
        adminOnly: Boolean(c.adminOnly),
      }));

    return res.json({ success: true, data: categories });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message || 'Failed to load categories' });
  }
};

// CLIENT ADMIN / STAFF: Create a new support ticket (token)
exports.createTicket = async (req, res) => {
  try {
    const {
      subject,
      description,
      category = 'Other Issue',
      priority = 'MEDIUM',
    } = req.body;

    if (!subject || !subject.trim()) {
      return res.status(400).json({ success: false, error: 'Ticket subject is required' });
    }
    if (!description || !description.trim()) {
      return res.status(400).json({ success: false, error: 'Please describe your issue' });
    }

    const validPriorities = ['LOW', 'MEDIUM', 'HIGH', 'URGENT'];
    const cleanCategory = category && String(category).trim() ? String(category).trim() : 'Other Issue';

    const ticketNumber = await generateTicketNumber();

    const ticket = await SupportTicket.create({
      ticketNumber,
      tenant: req.tenant._id,
      createdBy: req.user._id,
      creatorName: req.user.name || 'User',
      creatorEmail: req.user.email || '',
      creatorPhone: req.user.phone || '',
      creatorRole: req.user.role === 'STAFF' ? 'STAFF' : 'ADMIN',
      creatorDesignation:
        req.user.role === 'STAFF' ? req.user.designation || 'Cashier' : 'Store Admin',
      category: cleanCategory.slice(0, 100),
      priority: validPriorities.includes(priority) ? priority : 'MEDIUM',
      subject: subject.trim(),
      description: description.trim(),
      status: 'OPEN',
    });

    return res.status(201).json({
      success: true,
      message: `Support token ${ticket.ticketNumber} created successfully`,
      data: { ...ticket.toObject(), id: ticket._id },
    });
  } catch (error) {
    console.error('createTicket error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Failed to create ticket' });
  }
};

// CLIENT ADMIN / STAFF: List support tickets
// Staff sees ONLY their own tickets; Admin sees all store tickets (admin + staff)
exports.getMyTickets = async (req, res) => {
  try {
    const status = req.query.status;
    const search = req.query.search ? req.query.search.trim() : '';

    const filter = { tenant: req.tenant._id };
    if (req.user?.role === 'STAFF') {
      filter.createdBy = req.user._id;
    }

    if (status && status !== 'ALL') {
      filter.status = status;
    }

    if (search) {
      const safe = escapeRegex(search);
      filter.$or = [
        { ticketNumber: { $regex: safe, $options: 'i' } },
        { subject: { $regex: safe, $options: 'i' } },
        { description: { $regex: safe, $options: 'i' } },
        { resolutionNote: { $regex: safe, $options: 'i' } },
      ];
    }

    const tickets = await SupportTicket.find(filter)
      .sort({ createdAt: -1 })
      .limit(100)
      .lean();

    return res.json({
      success: true,
      data: tickets.map((t) => ({ ...t, id: t._id })),
    });
  } catch (error) {
    console.error('getMyTickets error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Failed to fetch tickets' });
  }
};

// SUPER ADMIN: Get all support tickets across all stores & roles (Admin + Employee)
exports.getAllTickets = async (req, res) => {
  try {
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const limit = Math.max(1, Math.min(100, parseInt(req.query.limit, 10) || 20));
    const status = req.query.status;
    const creatorRole = req.query.creatorRole;
    const priority = req.query.priority;
    const search = req.query.search ? req.query.search.trim() : '';

    const filter = {};
    if (status && status !== 'ALL') {
      filter.status = status;
    }
    if (creatorRole && creatorRole !== 'ALL') {
      filter.creatorRole = creatorRole;
    }
    if (priority && priority !== 'ALL') {
      filter.priority = priority;
    }

    if (search) {
      const safe = escapeRegex(search);
      const matchingTenants = await Tenant.find({
        $or: [
          { businessName: { $regex: safe, $options: 'i' } },
          { slug: { $regex: safe, $options: 'i' } },
        ],
      })
        .select('_id')
        .lean();
      const tenantIds = matchingTenants.map((t) => t._id);

      filter.$or = [
        { ticketNumber: { $regex: safe, $options: 'i' } },
        { subject: { $regex: safe, $options: 'i' } },
        { description: { $regex: safe, $options: 'i' } },
        { creatorName: { $regex: safe, $options: 'i' } },
        { creatorEmail: { $regex: safe, $options: 'i' } },
        ...(tenantIds.length > 0 ? [{ tenant: { $in: tenantIds } }] : []),
      ];
    }

    const skip = (page - 1) * limit;

    const [total, tickets, openCount, inProgressCount, resolvedCount, closedCount] =
      await Promise.all([
        SupportTicket.countDocuments(filter),
        SupportTicket.find(filter)
          .populate('tenant', 'businessName slug phone email')
          .sort({ createdAt: -1 })
          .skip(skip)
          .limit(limit)
          .lean(),
        SupportTicket.countDocuments({ status: 'OPEN' }),
        SupportTicket.countDocuments({ status: 'IN_PROGRESS' }),
        SupportTicket.countDocuments({ status: 'RESOLVED' }),
        SupportTicket.countDocuments({ status: 'CLOSED' }),
      ]);

    const totalPages = Math.ceil(total / limit) || 1;

    return res.json({
      success: true,
      data: tickets.map((t) => ({ ...t, id: t._id })),
      counts: {
        total: openCount + inProgressCount + resolvedCount + closedCount,
        open: openCount,
        inProgress: inProgressCount,
        resolved: resolvedCount,
        closed: closedCount,
      },
      pagination: {
        page,
        limit,
        total,
        totalPages,
        hasNext: page < totalPages,
        hasPrev: page > 1,
      },
    });
  } catch (error) {
    console.error('getAllTickets error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Failed to load tickets' });
  }
};

// SUPER ADMIN: Resolve / update status and resolution note on a support ticket
exports.updateTicketResolution = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(404).json({ success: false, error: 'Ticket not found' });
    }

    const ticket = await SupportTicket.findById(id);
    if (!ticket) {
      return res.status(404).json({ success: false, error: 'Ticket not found' });
    }

    const { status, resolutionNote } = req.body;
    const validStatuses = ['OPEN', 'IN_PROGRESS', 'RESOLVED', 'CLOSED'];

    if (status && !validStatuses.includes(status)) {
      return res.status(400).json({ success: false, error: 'Invalid ticket status' });
    }

    if ((status === 'RESOLVED' || status === 'CLOSED') && (!resolutionNote || !resolutionNote.trim())) {
      return res.status(400).json({
        success: false,
        error: 'Please write a resolution note explaining how the issue was resolved',
      });
    }

    if (status) {
      ticket.status = status;
    }

    if (resolutionNote !== undefined) {
      ticket.resolutionNote = resolutionNote.trim();
    }

    if (ticket.status === 'RESOLVED' || ticket.status === 'CLOSED') {
      ticket.resolvedBy = req.user._id;
      ticket.resolvedByName = req.user.name || 'Super Admin';
      ticket.resolvedAt = ticket.resolvedAt || new Date();
    } else if (ticket.status === 'OPEN') {
      ticket.resolvedAt = null;
    }

    await ticket.save();

    const populated = await SupportTicket.findById(ticket._id)
      .populate('tenant', 'businessName slug phone email')
      .lean();

    return res.json({
      success: true,
      message: `Ticket ${ticket.ticketNumber} updated to ${ticket.status}`,
      data: { ...populated, id: populated._id },
    });
  } catch (error) {
    console.error('updateTicketResolution error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Failed to update ticket' });
  }
};

// SUPER ADMIN: Get all support categories (dynamic management)
exports.getSuperAdminCategories = async (req, res) => {
  try {
    const settings = await ensureGlobalSettingWithCategories();
    const list = (settings.supportCategories || []).map((c) => ({
      id: c._id,
      _id: c._id,
      label: c.label,
      adminOnly: Boolean(c.adminOnly),
      isActive: c.isActive !== false,
    }));
    return res.json({ success: true, data: list });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message || 'Failed to load categories' });
  }
};

// SUPER ADMIN: Add new support category
exports.addSupportCategory = async (req, res) => {
  try {
    const { label, adminOnly = false } = req.body;
    if (!label || !label.trim()) {
      return res.status(400).json({ success: false, error: 'Category label is required' });
    }

    const cleanLabel = label.trim();
    const settings = await ensureGlobalSettingWithCategories();
    const dup = settings.supportCategories.find(
      (c) => c.label.toLowerCase() === cleanLabel.toLowerCase()
    );
    if (dup) {
      return res.status(409).json({ success: false, error: 'Category already exists' });
    }

    settings.supportCategories.push({
      label: cleanLabel,
      adminOnly: Boolean(adminOnly),
      isActive: true,
    });
    await settings.save();

    return res.status(201).json({
      success: true,
      message: 'Problem category added successfully',
      data: settings.supportCategories.map((c) => ({
        id: c._id,
        _id: c._id,
        label: c.label,
        adminOnly: Boolean(c.adminOnly),
        isActive: c.isActive !== false,
      })),
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message || 'Failed to add category' });
  }
};

// SUPER ADMIN: Update support category
exports.updateSupportCategory = async (req, res) => {
  try {
    const { catId } = req.params;
    const { label, adminOnly, isActive } = req.body;
    const settings = await ensureGlobalSettingWithCategories();
    const item = settings.supportCategories.id(catId);
    if (!item) {
      return res.status(404).json({ success: false, error: 'Category not found' });
    }

    if (label !== undefined && label.trim()) item.label = label.trim();
    if (adminOnly !== undefined) item.adminOnly = Boolean(adminOnly);
    if (isActive !== undefined) item.isActive = Boolean(isActive);
    await settings.save();

    return res.json({
      success: true,
      message: 'Category updated',
      data: settings.supportCategories.map((c) => ({
        id: c._id,
        _id: c._id,
        label: c.label,
        adminOnly: Boolean(c.adminOnly),
        isActive: c.isActive !== false,
      })),
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message || 'Failed to update category' });
  }
};

// SUPER ADMIN: Delete support category
exports.deleteSupportCategory = async (req, res) => {
  try {
    const { catId } = req.params;
    const settings = await ensureGlobalSettingWithCategories();
    const item = settings.supportCategories.id(catId);
    if (!item) {
      return res.status(404).json({ success: false, error: 'Category not found' });
    }

    item.deleteOne();
    await settings.save();

    return res.json({
      success: true,
      message: 'Category removed',
      data: settings.supportCategories.map((c) => ({
        id: c._id,
        _id: c._id,
        label: c.label,
        adminOnly: Boolean(c.adminOnly),
        isActive: c.isActive !== false,
      })),
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message || 'Failed to delete category' });
  }
};
