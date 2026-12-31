const Product = require('../models/Product');
const Category = require('../models/Category');
const User = require('../models/User');
const Invoice = require('../models/Invoice');
const BillSetting = require('../models/BillSetting');
const GlobalSetting = require('../models/GlobalSetting');
const cache = require('../utils/cache');
const { getISTParts, getISTDayBounds, hasValidAutoPayProtection } = require('../utils/istTime');

function getLocalDateStr(date) {
  return getISTParts(date).dateKey;
}

exports.getClientStats = async (req, res) => {
  try {
    const tenantId = req.tenant._id;
    const isStaff = req.user?.role === 'STAFF';
    const cacheKey = isStaff ? `stats_${tenantId}_staff_${req.user._id}` : `stats_${tenantId}`;

    const cachedStats = await cache.get(cacheKey);
    if (cachedStats) {
      return res.json({ success: true, data: cachedStats, fromCache: true });
    }

    const now = new Date();
    const { start: startOfToday, end: endOfToday } = getISTDayBounds(now);
    const yesterdayRef = new Date(startOfToday.getTime() - 12 * 3600 * 1000);
    const { start: startOfYesterday, end: endOfYesterday } = getISTDayBounds(yesterdayRef);
    const startOfWeek = new Date(startOfToday.getTime() - 6 * 24 * 3600 * 1000);

    // STAFF DASHBOARD: Only personal sales, today vs yesterday comparison & 7-day performance
    if (isStaff) {
      const staffFilter = { tenant: tenantId, 'billedBy.user': req.user._id };

      const [billSetting, globalSetting, weekInvoices, staffRecentInvoices] = await Promise.all([
        BillSetting.findOne({ tenant: tenantId }).lean(),
        GlobalSetting.findOne().lean(),
        Invoice.find(
          { ...staffFilter, createdAt: { $gte: startOfWeek } },
          'grandTotal paymentMode createdAt'
        ).lean(),
        Invoice.find(staffFilter)
          .sort({ createdAt: -1 })
          .limit(5)
          .select('invoiceNumber customerName customerPhone grandTotal paymentMode createdAt items')
          .lean(),
      ]);

      let todaySales = 0, todayCount = 0;
      let yesterdaySales = 0, yesterdayCount = 0;
      let weekSales = 0, weekCount = 0;

      const weekMap = {};
      for (let i = 6; i >= 0; i--) {
        const d = new Date(startOfToday);
        d.setDate(d.getDate() - i);
        const dateStr = getLocalDateStr(d);
        const dayLabel = i === 0 ? 'Today' : i === 1 ? 'Yesterday' : d.toLocaleDateString('en-IN', { weekday: 'short' });
        weekMap[dateStr] = { date: dateStr, label: dayLabel, sales: 0, count: 0 };
      }

      const todayPaymentBreakdown = {
        UPI: { mode: 'UPI', sales: 0, count: 0 },
        CASH: { mode: 'Cash', sales: 0, count: 0 },
        CARD: { mode: 'Card', sales: 0, count: 0 },
        OTHER: { mode: 'Other', sales: 0, count: 0 },
      };

      weekInvoices.forEach((inv) => {
        const invDate = new Date(inv.createdAt);
        const amount = Number(inv.grandTotal) || 0;
        const dateStr = getLocalDateStr(invDate);

        weekSales += amount;
        weekCount += 1;
        if (weekMap[dateStr]) {
          weekMap[dateStr].sales += amount;
          weekMap[dateStr].count += 1;
        }

        if (invDate >= startOfToday && invDate <= endOfToday) {
          todaySales += amount;
          todayCount += 1;
          const mode = (inv.paymentMode || 'CASH').toUpperCase();
          if (todayPaymentBreakdown[mode]) {
            todayPaymentBreakdown[mode].sales += amount;
            todayPaymentBreakdown[mode].count += 1;
          } else {
            todayPaymentBreakdown.OTHER.sales += amount;
            todayPaymentBreakdown.OTHER.count += 1;
          }
        }

        if (invDate >= startOfYesterday && invDate <= endOfYesterday) {
          yesterdaySales += amount;
          yesterdayCount += 1;
        }
      });

      const salesDifference = todaySales - yesterdaySales;
      const growthPercent = yesterdaySales > 0
        ? Math.round(((todaySales - yesterdaySales) / yesterdaySales) * 100)
        : todaySales > 0 ? 100 : 0;

      const countDifference = todayCount - yesterdayCount;
      const countGrowthPercent = yesterdayCount > 0
        ? Math.round(((todayCount - yesterdayCount) / yesterdayCount) * 100)
        : todayCount > 0 ? 100 : 0;

      const todayAov = todayCount > 0 ? Math.round(todaySales / todayCount) : 0;
      const yesterdayAov = yesterdayCount > 0 ? Math.round(yesterdaySales / yesterdayCount) : 0;
      const weekAov = weekCount > 0 ? Math.round(weekSales / weekCount) : 0;

      const dayComparisonChart = [
        {
          label: 'Yesterday',
          date: getLocalDateStr(startOfYesterday),
          sales: yesterdaySales,
          count: yesterdayCount,
          aov: yesterdayAov,
        },
        {
          label: 'Today',
          date: getLocalDateStr(startOfToday),
          sales: todaySales,
          count: todayCount,
          aov: todayAov,
        },
      ];

      const weekChartData = Object.values(weekMap).map((d) => ({
        ...d,
        aov: d.count > 0 ? Math.round(d.sales / d.count) : 0,
      }));

      const staffPayload = {
        isStaffView: true,
        staff: {
          name: req.user.name,
          designation: req.user.designation || 'Cashier',
          role: req.user.role,
        },
        store: {
          name: req.tenant.businessName,
          logo: req.tenant.logo || '',
          tagline: billSetting?.tagline || '',
        },
        staffStats: {
          today: { sales: todaySales, bills: todayCount, aov: todayAov },
          yesterday: { sales: yesterdaySales, bills: yesterdayCount, aov: yesterdayAov },
          week: { sales: weekSales, bills: weekCount, aov: weekAov },
          comparison: {
            salesDifference,
            growthPercent,
            countDifference,
            countGrowthPercent,
          },
          charts: {
            day: dayComparisonChart,
            week: weekChartData,
          },
          todayPaymentBreakdown: Object.values(todayPaymentBreakdown).map((p) => ({
            ...p,
            percent: todaySales > 0 ? Math.round((p.sales / todaySales) * 100) : 0,
          })),
          recentInvoices: staffRecentInvoices.map((inv) => ({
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
        quotas: {
          smsBalance: req.tenant.smsBalance || 0,
          whatsAppBalance: req.tenant.whatsAppBalance || 0,
          isSmsGloballyEnabled: globalSetting?.isSmsGloballyEnabled !== false,
          isWhatsAppGloballyEnabled: globalSetting?.isWhatsAppGloballyEnabled !== false,
          smsDisabledNotice: globalSetting?.smsDisabledNotice || 'SMS service is temporarily paused by Admin',
          whatsAppDisabledNotice: globalSetting?.whatsAppDisabledNotice || 'WhatsApp service is temporarily paused by Admin',
        },
      };

      await cache.set(cacheKey, staffPayload, 15);
      return res.json({ success: true, data: staffPayload });
    }

    const startOfMonth = new Date(startOfToday.getTime() - 29 * 24 * 3600 * 1000);
    const { year: istYear } = getISTParts(now);
    const startOfYear = new Date(`${istYear}-01-01T00:00:00.000+05:30`);

    const [
      totalProducts,
      activeProducts,
      totalCategories,
      totalEmployees,
      totalInvoicesCount,
      recentProducts,
      recentInvoices,
      billSetting,
      globalSetting,
      pastYearInvoices,
    ] = await Promise.all([
      Product.countDocuments({ tenant: tenantId }),
      Product.countDocuments({ tenant: tenantId, isActive: true }),
      Category.countDocuments({ tenant: tenantId }),
      User.countDocuments({ tenant: tenantId, role: 'STAFF', isDeleted: { $ne: true } }),
      Invoice.countDocuments({ tenant: tenantId }),
      Product.find({ tenant: tenantId })
        .sort({ createdAt: -1 })
        .limit(5)
        .populate('category', 'name')
        .lean(),
      Invoice.find({ tenant: tenantId })
        .sort({ createdAt: -1 })
        .limit(6)
        .lean(),
      BillSetting.findOne({ tenant: tenantId }).lean(),
      GlobalSetting.findOne().lean(),
      Invoice.find(
        { tenant: tenantId, createdAt: { $gte: startOfYear } },
        'grandTotal paymentMode createdAt items'
      ).lean(),
    ]);

    // Sales Aggregations
    let todaySales = 0, todayCount = 0;
    let yesterdaySales = 0, yesterdayCount = 0;
    let weekSales = 0, weekCount = 0;
    let monthSales = 0, monthCount = 0;
    let yearSales = 0, yearCount = 0;

    // Day maps for Week (last 7 days)
    const weekMap = {};
    for (let i = 6; i >= 0; i--) {
      const d = new Date(startOfToday);
      d.setDate(d.getDate() - i);
      const dateStr = getLocalDateStr(d);
      const dayLabel = i === 0 ? 'Today' : i === 1 ? 'Yesterday' : d.toLocaleDateString('en-IN', { weekday: 'short' });
      weekMap[dateStr] = { date: dateStr, label: dayLabel, sales: 0, count: 0 };
    }

    // Month map (last 30 days)
    const monthMap = {};
    for (let i = 29; i >= 0; i--) {
      const d = new Date(startOfToday);
      d.setDate(d.getDate() - i);
      const dateStr = getLocalDateStr(d);
      const dayLabel = d.toLocaleDateString('en-IN', { day: '2-digit', month: 'short' });
      monthMap[dateStr] = { date: dateStr, label: dayLabel, sales: 0, count: 0 };
    }

    // Year map (12 months of current calendar year)
    const monthNames = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
    const yearMap = {};
    for (let m = 0; m < 12; m++) {
      yearMap[m] = { monthIndex: m, label: monthNames[m], sales: 0, count: 0 };
    }

    // Payment mode breakdown
    const paymentBreakdown = {
      UPI: { mode: 'UPI', sales: 0, count: 0 },
      CASH: { mode: 'Cash', sales: 0, count: 0 },
      CARD: { mode: 'Card', sales: 0, count: 0 },
      OTHER: { mode: 'Other', sales: 0, count: 0 },
    };

    pastYearInvoices.forEach((inv) => {
      const invDate = new Date(inv.createdAt);
      const amount = Number(inv.grandTotal) || 0;
      const dateStr = getLocalDateStr(invDate);
      const monthIndex = Math.max(0, Math.min(11, getISTParts(invDate).month - 1));

      // Year total
      yearSales += amount;
      yearCount += 1;
      if (yearMap[monthIndex]) {
        yearMap[monthIndex].sales += amount;
        yearMap[monthIndex].count += 1;
      }

      // Payment breakdown
      const mode = (inv.paymentMode || 'CASH').toUpperCase();
      if (paymentBreakdown[mode]) {
        paymentBreakdown[mode].sales += amount;
        paymentBreakdown[mode].count += 1;
      } else {
        paymentBreakdown.OTHER.sales += amount;
        paymentBreakdown.OTHER.count += 1;
      }

      // Today
      if (invDate >= startOfToday && invDate <= endOfToday) {
        todaySales += amount;
        todayCount += 1;
      }

      // Yesterday
      if (invDate >= startOfYesterday && invDate <= endOfYesterday) {
        yesterdaySales += amount;
        yesterdayCount += 1;
      }

      // Week
      if (invDate >= startOfWeek) {
        weekSales += amount;
        weekCount += 1;
        if (weekMap[dateStr]) {
          weekMap[dateStr].sales += amount;
          weekMap[dateStr].count += 1;
        }
      }

      // Month
      if (invDate >= startOfMonth) {
        monthSales += amount;
        monthCount += 1;
        if (monthMap[dateStr]) {
          monthMap[dateStr].sales += amount;
          monthMap[dateStr].count += 1;
        }
      }
    });

    // Comparison calculations
    const salesDifference = todaySales - yesterdaySales;
    const growthPercent = yesterdaySales > 0
      ? Math.round(((todaySales - yesterdaySales) / yesterdaySales) * 100)
      : todaySales > 0 ? 100 : 0;

    const countDifference = todayCount - yesterdayCount;
    const countGrowthPercent = yesterdayCount > 0
      ? Math.round(((todayCount - yesterdayCount) / yesterdayCount) * 100)
      : todayCount > 0 ? 100 : 0;

    // Standard retail estimated profit margin (~22%)
    const profitMargin = 0.22;
    const todayAov = todayCount > 0 ? Math.round(todaySales / todayCount) : 0;
    const yesterdayAov = yesterdayCount > 0 ? Math.round(yesterdaySales / yesterdayCount) : 0;
    const weekAov = weekCount > 0 ? Math.round(weekSales / weekCount) : 0;
    const monthAov = monthCount > 0 ? Math.round(monthSales / monthCount) : 0;
    const yearAov = yearCount > 0 ? Math.round(yearSales / yearCount) : 0;

    const dayComparisonChart = [
      {
        label: 'Yesterday',
        date: getLocalDateStr(startOfYesterday),
        sales: yesterdaySales,
        count: yesterdayCount,
        profit: Math.round(yesterdaySales * profitMargin),
        aov: yesterdayAov,
      },
      {
        label: 'Today',
        date: getLocalDateStr(startOfToday),
        sales: todaySales,
        count: todayCount,
        profit: Math.round(todaySales * profitMargin),
        aov: todayAov,
      },
    ];

    const weekChartData = Object.values(weekMap).map((d) => ({
      ...d,
      profit: Math.round(d.sales * profitMargin),
      aov: d.count > 0 ? Math.round(d.sales / d.count) : 0,
    }));

    const monthChartData = Object.values(monthMap).map((d) => ({
      ...d,
      profit: Math.round(d.sales * profitMargin),
      aov: d.count > 0 ? Math.round(d.sales / d.count) : 0,
    }));

    const yearChartData = Object.values(yearMap).map((d) => ({
      ...d,
      profit: Math.round(d.sales * profitMargin),
      aov: d.count > 0 ? Math.round(d.sales / d.count) : 0,
    }));

    // Subscription status
    const sub = req.tenant.currentSubscription;
    const isAutoPayActive = hasValidAutoPayProtection(req.tenant, sub, now);
    const configuredGraceDays = Math.max(0, Number(sub?.graceDays ?? sub?.plan?.graceDays ?? 0));
    const graceEndRaw = configuredGraceDays > 0 ? (req.tenant.graceEndDate || sub?.graceEndDate) : (sub?.status === 'HALTED' ? (req.tenant.graceEndDate || sub?.graceEndDate) : null);
    const isGracePeriod = Boolean(
      sub &&
        !isAutoPayActive &&
        graceEndRaw &&
        now <= new Date(graceEndRaw) &&
        (sub.status === 'HALTED' || (sub.endDate && new Date(sub.endDate) <= now))
    );
    let daysRemaining = null;
    let stackedDisplay = null;
    let isExpiringSoon = false;
    let isExpired = false;

    if (sub && sub.endDate) {
      const end = new Date(sub.endDate);
      const msLeft = end.getTime() - now.getTime();
      daysRemaining = Math.ceil(msLeft / (1000 * 60 * 60 * 24));
      if (isAutoPayActive) {
        daysRemaining = Math.max(0, daysRemaining);
        stackedDisplay = msLeft <= 0 ? 'AutoPay Pending Debit' : 'AutoPay Active';
      } else if (isGracePeriod) {
        daysRemaining = 0;
        const gDays = Math.max(1, Math.ceil((new Date(graceEndRaw).getTime() - now.getTime()) / (1000 * 60 * 60 * 24)));
        stackedDisplay = `Grace (${gDays}d left)`;
      } else if (daysRemaining > 0 && sub.status !== 'EXPIRED' && req.tenant.status !== 'EXPIRED') {
        if (sub.plan?.durationType === 'MINUTES' || msLeft < 24 * 60 * 60 * 1000) {
          const minsLeft = Math.max(1, Math.ceil(msLeft / 60000));
          stackedDisplay = minsLeft < 60 ? `${minsLeft} min left` : `${Math.ceil(minsLeft / 60)} hr left`;
        } else if (sub.stackedPreviousDays && sub.stackedPreviousDays > 0) {
          stackedDisplay = `${sub.stackedPreviousDays}+${sub.planDays || 30} day left`;
        } else {
          stackedDisplay = `${daysRemaining} day left`;
        }
      } else {
        daysRemaining = 0;
        stackedDisplay = 'Expired';
      }

      // Show expiry warning ONLY when AutoPay is NOT active and <= 10 days remain
      isExpiringSoon = !isAutoPayActive && !isGracePeriod && daysRemaining > 0 && daysRemaining <= 10;
      isExpired = !isAutoPayActive && !isGracePeriod && (daysRemaining <= 0 || sub.status === 'EXPIRED' || req.tenant.status === 'EXPIRED');
    }

    const statsPayload = {
      store: {
        name: req.tenant.businessName,
        slug: req.tenant.slug,
        phone: req.tenant.phone || billSetting?.phone || '',
        email: req.tenant.email || billSetting?.email || '',
        gstin: req.tenant.gstin || billSetting?.gstin || '',
        address: billSetting?.address || '',
        tagline: billSetting?.tagline || '',
        logo: req.tenant.logo || '',
        upiId: billSetting?.upiId || '',
        status: req.tenant.status,
        createdAt: req.tenant.createdAt,
        isLivePosReady: true,
      },
      periodStats: {
        day: {
          revenue: todaySales,
          bills: todayCount,
          aov: todayAov,
          profit: Math.round(todaySales * profitMargin),
          prevRevenue: yesterdaySales,
          prevBills: yesterdayCount,
          prevAov: yesterdayAov,
          prevProfit: Math.round(yesterdaySales * profitMargin),
          difference: salesDifference,
          growthPercent,
          countDifference,
          countGrowthPercent,
        },
        week: {
          revenue: weekSales,
          bills: weekCount,
          aov: weekAov,
          profit: Math.round(weekSales * profitMargin),
        },
        month: {
          revenue: monthSales,
          bills: monthCount,
          aov: monthAov,
          profit: Math.round(monthSales * profitMargin),
        },
        year: {
          revenue: yearSales,
          bills: yearCount,
          aov: yearAov,
          profit: Math.round(yearSales * profitMargin),
        },
      },
      salesComparison: {
        today: {
          sales: todaySales,
          count: todayCount,
          aov: todayAov,
          profit: Math.round(todaySales * profitMargin),
        },
        yesterday: {
          sales: yesterdaySales,
          count: yesterdayCount,
          aov: yesterdayAov,
          profit: Math.round(yesterdaySales * profitMargin),
        },
        difference: salesDifference,
        growthPercent,
        countDifference,
        countGrowthPercent,
      },
      charts: {
        day: dayComparisonChart,
        week: weekChartData,
        month: monthChartData,
        year: yearChartData,
      },
      paymentBreakdown: Object.values(paymentBreakdown).map((p) => ({
        ...p,
        percent: yearSales > 0 ? Math.round((p.sales / yearSales) * 100) : 0,
      })),
      summary: {
        todaySales,
        todayCount,
        yesterdaySales,
        yesterdayCount,
        weekSales,
        weekCount,
        monthSales,
        monthCount,
        yearSales,
        yearCount,
        totalLifetimeSales: yearSales,
        totalInvoicesCount,
      },
      quotas: {
        smsBalance: req.tenant.smsBalance || 0,
        smsPlanBalance: req.tenant.smsPlanBalance || 0,
        smsBoosterBalance: req.tenant.smsBoosterBalance || 0,
        smsTotalCredited: req.tenant.smsTotalCredited || 0,
        whatsAppBalance: req.tenant.whatsAppBalance || 0,
        whatsAppPlanBalance: req.tenant.whatsAppPlanBalance || 0,
        whatsAppBoosterBalance: req.tenant.whatsAppBoosterBalance || 0,
        whatsAppTotalCredited: req.tenant.whatsAppTotalCredited || 0,
        isSmsGloballyEnabled: globalSetting?.isSmsGloballyEnabled !== false,
        isWhatsAppGloballyEnabled: globalSetting?.isWhatsAppGloballyEnabled !== false,
        smsDisabledNotice: globalSetting?.smsDisabledNotice || 'SMS service is temporarily paused by Admin',
        whatsAppDisabledNotice: globalSetting?.whatsAppDisabledNotice || 'WhatsApp service is temporarily paused by Admin',
      },
      subscription: sub
        ? {
            planName: sub.plan?.name || 'Active Plan',
            durationType: sub.plan?.durationType,
            endDate: sub.endDate,
            daysRemaining,
            stackedDisplay,
            status: isGracePeriod ? 'GRACE' : isExpired ? 'EXPIRED' : sub.status,
            accessState: isGracePeriod ? 'GRACE' : isExpired ? 'EXPIRED' : 'ACTIVE',
            isExpiringSoon,
            isExpired,
            isGracePeriod,
            isReadOnly: isGracePeriod || isExpired,
            graceEndDate: graceEndRaw || null,
            autoPayStatus: req.tenant.autoPayStatus || 'INACTIVE',
            autoPayPaymentUrl: req.tenant.autoPayPaymentUrl || '',
            autoPayFailureReason: req.tenant.autoPayFailureReason || null,
            isAutoPayEnabled: Boolean(req.tenant.isAutoPayEnabled),
            isAutoPayProtected: isAutoPayActive,
          }
        : null,
      metrics: {
        totalProducts,
        activeProducts,
        totalCategories,
        totalEmployees,
        totalInvoicesCount,
      },
      recentInvoices: recentInvoices.map((inv) => ({
        id: inv._id,
        invoiceNumber: inv.invoiceNumber,
        customerName: inv.customerName || 'Walk-in Customer',
        customerPhone: inv.customerPhone || '',
        grandTotal: inv.grandTotal,
        subtotal: inv.subtotal,
        discount: inv.discount,
        paymentMode: inv.paymentMode,
        createdAt: inv.createdAt,
        items: inv.items || [],
        billedBy: inv.billedBy || { name: 'Store Admin', role: 'ADMIN', designation: 'Store Admin' },
        billSnapshot: inv.billSnapshot || {},
      })),
      recentProducts: recentProducts.map((p) => ({
        id: p._id,
        title: p.title,
        uniqueCode: p.uniqueCode,
        price: p.price,
        categoryName: p.category?.name || 'Uncategorized',
        createdAt: p.createdAt,
      })),
    };

    // Cache for 15s for fast dashboard updates
    await cache.set(cacheKey, statsPayload, 15);

    return res.json({
      success: true,
      data: statsPayload,
    });
  } catch (error) {
    console.error('getClientStats error:', error);
    return res.status(500).json({ success: false, error: error.message || 'Error fetching client stats' });
  }
};
