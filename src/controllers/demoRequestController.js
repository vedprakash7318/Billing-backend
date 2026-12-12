const mongoose = require('mongoose');
const DemoRequest = require('../models/DemoRequest');

function escapeRegex(text) {
  if (!text) return '';
  return text.replace(/[-[\]{}()*+?.,\\^$|#\s]/g, '\\$&');
}

// SUPER ADMIN: List all Book Demo requests with status counts
exports.listDemoRequests = async (req, res) => {
  try {
    const status = req.query.status;
    const search = (req.query.search || '').trim();

    const filter = {};
    if (status && status !== 'ALL') {
      filter.status = status;
    }
    if (search) {
      const safe = escapeRegex(search);
      filter.$or = [
        { name: { $regex: safe, $options: 'i' } },
        { phone: { $regex: safe, $options: 'i' } },
        { businessName: { $regex: safe, $options: 'i' } },
      ];
    }

    const [items, countsAgg] = await Promise.all([
      DemoRequest.find(filter).sort({ createdAt: -1 }).limit(200).lean(),
      DemoRequest.aggregate([{ $group: { _id: '$status', count: { $sum: 1 } } }]),
    ]);

    const counts = { ALL: 0, NEW: 0, CONTACTED: 0, CONVERTED: 0, CLOSED: 0 };
    countsAgg.forEach((c) => {
      counts.ALL += c.count;
      if (counts[c._id] !== undefined) counts[c._id] = c.count;
    });

    return res.json({
      success: true,
      data: items.map((d) => ({ ...d, id: d._id })),
      counts,
    });
  } catch (error) {
    console.error('listDemoRequests error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Failed to load demo requests' });
  }
};

// SUPER ADMIN: Update demo request status & follow-up note
exports.updateDemoRequest = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(404).json({ success: false, error: 'Demo request not found' });
    }

    const demo = await DemoRequest.findById(id);
    if (!demo) {
      return res.status(404).json({ success: false, error: 'Demo request not found' });
    }

    const { status, superAdminNote } = req.body;
    if (status && ['NEW', 'CONTACTED', 'CONVERTED', 'CLOSED'].includes(status)) {
      demo.status = status;
    }
    if (superAdminNote !== undefined) {
      demo.superAdminNote = String(superAdminNote).trim();
    }

    await demo.save();
    return res.json({
      success: true,
      message: 'Demo request updated',
      data: { ...demo.toObject(), id: demo._id },
    });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message || 'Failed to update demo request' });
  }
};

// SUPER ADMIN: Delete a demo request
exports.deleteDemoRequest = async (req, res) => {
  try {
    const { id } = req.params;
    if (!mongoose.Types.ObjectId.isValid(id)) {
      return res.status(404).json({ success: false, error: 'Demo request not found' });
    }
    const deleted = await DemoRequest.findByIdAndDelete(id);
    if (!deleted) {
      return res.status(404).json({ success: false, error: 'Demo request not found' });
    }
    return res.json({ success: true, message: 'Demo request deleted' });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message || 'Failed to delete demo request' });
  }
};
