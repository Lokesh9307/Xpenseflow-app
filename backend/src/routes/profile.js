const express = require('express');
const crypto = require('crypto');
const router = express.Router();
const auth = require('../middleware/auth');
const User = require('../models/User');
const Category = require('../models/Category');
const Expense = require('../models/Expense');
const Budget = require('../models/Budget');
const RecurringExpense = require('../models/RecurringExpense');
const Income = require('../models/Income');
const TiffinGroup = require('../models/TiffinGroup');
const TiffinEntry = require('../models/TiffinEntry');
const SplitGroup = require('../models/SplitGroup');
const SplitExpense = require('../models/SplitExpense');

// GET /api/profile
router.get('/', auth, async (req, res) => {
  try {
    const userId = req.user.id;
    const user = await User.findById(userId).select('-password -otp');
    if (!user) return res.status(404).json({ message: 'User not found' });
    return res.json({ user });
  } catch (err) {
    return res.status(500).json({ message: err.message || 'Server error' });
  }
});

// PUT /api/profile
router.put('/', auth, async (req, res) => {
  try {
    const userId = req.user.id;
    const allowed = ['name', 'avatar', 'isOnboarded', 'currency', 'autoSyncTiffin', 'autoSyncSplit'];
    const update = {};
    for (const key of allowed) {
      if (req.body[key] !== undefined) update[key] = req.body[key];
    }

    // If autoSyncTiffin is enabled, auto-create "Tiffin Expense" category and backfill meals
    if (update.autoSyncTiffin === true) {
      let existingTiffinCat = await Category.findOne({ userId, name: 'Tiffin Expense' });
      if (!existingTiffinCat) {
        existingTiffinCat = await Category.create({
          userId,
          name: 'Tiffin Expense',
          limit: 5000,
          color: '#ea580c',
          icon: 'restaurant-outline',
          isDefault: false,
        });
      }

      try {
        const tiffinGroups = await TiffinGroup.find({
          archived: { $ne: true },
          $or: [{ createdBy: userId }, { 'members.userId': userId }, { 'members.email': req.user.email }],
        });
        for (const g of tiffinGroups) {
          const entries = await TiffinEntry.find({ groupId: g._id, noTiffin: { $ne: true } });
          const userMember = g.members.find(
            (m) => String(m.userId) === userId ||
              (m.email && m.email.toLowerCase() === req.user.email?.toLowerCase()) ||
              (g.members.length === 1 && String(g.createdBy) === userId)
          );
          const mId = userMember ? String(userMember._id || userMember.userId) : userId;

          for (const e of entries) {
            const pricePerUnit = Number(e.pricePerTiffin || g.pricePerTiffin || g.defaultPrice || 100);
            let due = 0;

            if (e.memberBills && (e.memberBills[mId] !== undefined || e.memberBills[userId] !== undefined)) {
              due = parseFloat(e.memberBills[mId] ?? e.memberBills[userId]) || 0;
            } else {
              const baseQty = Math.floor(Number(e.baseQuantity) || 0);
              const participantIds = Array.isArray(e.participantMemberIds) && e.participantMemberIds.length > 0
                ? e.participantMemberIds.map(String)
                : (Array.isArray(e.splitMemberIds) && e.splitMemberIds.length > 0 ? e.splitMemberIds.map(String) : []);

              if (baseQty > 0 && participantIds.length > 0) {
                const uniqueParticipants = [...new Set(participantIds.filter(Boolean))];
                const isPart = uniqueParticipants.includes(mId) || uniqueParticipants.includes(userId);
                if (isPart) {
                  due += Math.round(((baseQty * pricePerUnit) / uniqueParticipants.length) * 100) / 100;
                }
                const extrasMap = e.participantQuantities || e.extras || {};
                const extraCount = parseInt(extrasMap[mId] ?? extrasMap[userId] ?? 0, 10) || 0;
                if (extraCount > 0) due += extraCount * pricePerUnit;
              } else if (participantIds.length > 0) {
                const isPart = participantIds.includes(mId) || participantIds.includes(userId);
                if (isPart) {
                  const extrasMap = e.participantQuantities || e.extras || {};
                  const count = Math.max(1, parseInt(extrasMap[mId] ?? extrasMap[userId] ?? 1, 10) || 1);
                  due = count * pricePerUnit;
                }
              } else if (Array.isArray(e.participants) && e.participants.length > 0) {
                const isPart = e.participants.some((p) => String(p.memberId || p._id || p.userId) === mId || String(p.memberId || p._id || p.userId) === userId);
                if (isPart) {
                  const total = Number(e.totalCost ?? e.totalPrice ?? (pricePerUnit * e.participants.length));
                  due = Math.round((total / e.participants.length) * 100) / 100;
                }
              } else if (g.members.length > 1) {
                const total = Number(e.totalCost ?? e.totalPrice ?? (pricePerUnit * (e.quantity || 1)));
                due = Math.round((total / g.members.length) * 100) / 100;
              } else if (g.members.length <= 1) {
                due = Number(e.totalCost ?? e.totalPrice ?? pricePerUnit);
              }
            }

            if (due > 0) {
              const syncRef = `tiffin_${e._id}_${g._id}_${mId}`;
              await Expense.findOneAndUpdate(
                { userId, syncRefId: syncRef },
                {
                  userId,
                  title: `Tiffin: ${(e.mealType || 'Meal').charAt(0).toUpperCase() + (e.mealType || 'Meal').slice(1)} (${g.name})`,
                  amount: Math.round(due * 100) / 100,
                  category: 'Tiffin Expense',
                  categoryId: existingTiffinCat._id,
                  date: e.date || e.createdAt,
                  paymentMethod: 'UPI',
                  notes: `Group: ${g.name} · Share: ₹${due}`,
                  syncSource: 'tiffin',
                  syncRefId: syncRef,
                },
                { upsert: true, new: true }
              );
            }
          }
        }
      } catch (err) {
        console.error('Backend autoSyncTiffin error:', err);
      }
    } else if (update.autoSyncTiffin === false) {
      try {
        await Expense.deleteMany({ userId, syncSource: 'tiffin' });
        await Expense.deleteMany({ userId, category: 'Tiffin Expense', notes: { $regex: /Auto-synced from Tiffin Tracker|Group: / } });
      } catch (e) {}
    }


    // If autoSyncSplit is enabled, auto-create "Split Expense" category and backfill bills
    if (update.autoSyncSplit === true) {
      let existingSplitCat = await Category.findOne({ userId, name: 'Split Expense' });
      if (!existingSplitCat) {
        existingSplitCat = await Category.create({
          userId,
          name: 'Split Expense',
          limit: 5000,
          color: '#77874F',
          icon: 'people-outline',
          isDefault: false,
        });
      }

      try {
        const splitGroups = await SplitGroup.find({
          $or: [{ createdBy: userId }, { 'members.userId': userId }, { 'members.email': req.user.email }],
        });
        for (const sg of splitGroups) {
          const splitExps = await SplitExpense.find({ groupId: sg._id });
          for (const se of splitExps) {
            const syncNote = `Auto-synced from Split Bills: ${sg.name} [split_${se._id}]`;
            const already = await Expense.findOne({ userId, notes: syncNote });
            if (!already) {
              let myShare = 0;
              if (Array.isArray(se.splitBetween)) {
                const mySplit = se.splitBetween.find((s) => String(s.userId) === userId);
                if (mySplit) myShare = mySplit.amount;
              }
              if (!myShare && sg.members.length > 0) {
                myShare = Math.round((se.amount / sg.members.length) * 100) / 100;
              }
              if (myShare > 0) {
                await Expense.create({
                  userId,
                  title: `Split: ${se.description || 'Shared Bill'} (${sg.name})`,
                  amount: myShare,
                  category: 'Split Expense',
                  categoryId: existingSplitCat._id,
                  date: se.date || se.createdAt,
                  paymentMethod: String(se.paidBy) === userId ? 'Paid by You' : 'Split Share',
                  notes: syncNote,
                });
              }
            }
          }
        }
      } catch (err) {
        console.error('Backend autoSyncSplit error:', err);
      }
    } else if (update.autoSyncSplit === false) {
      try {
        await Expense.deleteMany({ userId, category: 'Split Expense', notes: { $regex: /Auto-synced from Split Bills/ } });
      } catch (e) {}
    }

    const user = await User.findByIdAndUpdate(userId, { $set: update }, { new: true }).select(
      '-password -otp'
    );

    return res.json({ success: true, user });
  } catch (err) {
    return res.status(500).json({ message: err.message || 'Server error' });
  }
});

// POST /api/profile/avatar - signed Cloudinary upload
router.post('/avatar', auth, async (req, res) => {
  try {
    const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
    const apiKey = process.env.CLOUDINARY_API_KEY;
    const apiSecret = process.env.CLOUDINARY_API_SECRET;
    if (!cloudName || !apiKey || !apiSecret) {
      return res.status(503).json({ message: 'Cloudinary is not configured on the server' });
    }

    const raw = String(req.body?.imageBase64 || '').trim();
    if (!raw || !/^data:image\/(jpeg|jpg|png|webp|gif);base64,/i.test(raw)) {
      return res.status(400).json({ message: 'Provide a valid base64 image data URI' });
    }
    if (raw.length > 7.5 * 1024 * 1024) {
      return res.status(400).json({ message: 'Image must be under 5MB' });
    }

    const userId = req.user.id;
    const timestamp = String(Math.floor(Date.now() / 1000));
    const folder = 'xpenseflow/avatars';
    const publicId = `avatar_${userId}`;
    const overwrite = 'true';
    const transformation = 'c_fill,g_face,h_320,w_320/q_auto,f_auto';
    const signPayload = `folder=${folder}&overwrite=${overwrite}&public_id=${publicId}&timestamp=${timestamp}&transformation=${transformation}${apiSecret}`;
    const signature = crypto.createHash('sha1').update(signPayload).digest('hex');

    const form = new FormData();
    form.append('file', raw);
    form.append('api_key', apiKey);
    form.append('timestamp', timestamp);
    form.append('signature', signature);
    form.append('folder', folder);
    form.append('public_id', publicId);
    form.append('overwrite', overwrite);
    form.append('transformation', transformation);

    const response = await fetch(
      `https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudName)}/image/upload`,
      { method: 'POST', body: form }
    );
    const result = await response.json().catch(() => null);
    if (!response.ok || !result?.secure_url) {
      return res.status(502).json({ message: result?.error?.message || 'Cloudinary upload failed' });
    }

    const avatarUrl = String(result.secure_url);
    const user = await User.findByIdAndUpdate(
      userId,
      { avatar: avatarUrl },
      { new: true }
    ).select('-password -otp');

    return res.json({ success: true, avatarUrl, user });
  } catch (err) {
    console.error('Avatar upload error:', err);
    return res.status(500).json({ message: err.message || 'Failed to upload avatar' });
  }
});

// DELETE /api/profile/avatar - clear user avatar
router.delete('/avatar', auth, async (req, res) => {
  try {
    const userId = req.user.id;
    const cloudName = process.env.CLOUDINARY_CLOUD_NAME;
    const apiKey = process.env.CLOUDINARY_API_KEY;
    const apiSecret = process.env.CLOUDINARY_API_SECRET;
    if (cloudName && apiKey && apiSecret) {
      try {
        const timestamp = String(Math.floor(Date.now() / 1000));
        const publicId = `xpenseflow/avatars/avatar_${userId}`;
        const signature = crypto
          .createHash('sha1')
          .update(`public_id=${publicId}&timestamp=${timestamp}${apiSecret}`)
          .digest('hex');
        const form = new FormData();
        form.append('public_id', publicId);
        form.append('api_key', apiKey);
        form.append('timestamp', timestamp);
        form.append('signature', signature);
        await fetch(
          `https://api.cloudinary.com/v1_1/${encodeURIComponent(cloudName)}/image/destroy`,
          { method: 'POST', body: form }
        );
      } catch {
        // Non-fatal cleanup
      }
    }

    const user = await User.findByIdAndUpdate(
      userId,
      { avatar: '' },
      { new: true }
    ).select('-password -otp');

    return res.json({ success: true, avatarUrl: '', user });
  } catch (err) {
    return res.status(500).json({ message: err.message || 'Failed to remove avatar' });
  }
});

// POST /api/profile/reset-data - reset data
router.post('/reset-data', auth, async (req, res) => {
  try {
    const userId = req.user.id;
    const { scope = 'expenses' } = req.body;

    // Reset expense tracker core data
    await Expense.deleteMany({ userId });
    await Budget.deleteMany({ userId });
    await RecurringExpense.deleteMany({ userId });
    await Income.deleteMany({ userId });

    // Reset categories to fresh defaults
    await Category.deleteMany({ userId });
    const defaults = [
      { name: 'Food & Dining', limit: 8000, color: '#77874F', icon: 'fast-food-outline' },
      { name: 'Shopping', limit: 5000, color: '#84CC16', icon: 'cart-outline' },
      { name: 'Travel & Commute', limit: 4000, color: '#38BDF8', icon: 'car-outline' },
      { name: 'Bills & Utilities', limit: 6000, color: '#F59E0B', icon: 'flash-outline' },
      { name: 'Entertainment', limit: 3000, color: '#F472B6', icon: 'film-outline' },
      { name: 'Others', limit: 3000, color: '#9CA3AF', icon: 'ellipsis-horizontal-outline' },
    ];
    await Category.insertMany(defaults.map((d) => ({ ...d, userId, isDefault: true })));

    if (scope === 'all') {
      // Also reset tiffin & split data
      await TiffinGroup.deleteMany({ createdBy: userId });
      await TiffinEntry.deleteMany({ userId });
      await SplitGroup.deleteMany({ createdBy: userId });
      await SplitExpense.deleteMany({ paidBy: userId });
    }

    return res.json({
      success: true,
      message: scope === 'all' ? 'All workspace data reset successfully' : 'Expense tracker data reset successfully',
    });
  } catch (err) {
    console.error('Reset data error:', err);
    return res.status(500).json({ message: err.message || 'Failed to reset data' });
  }
});

module.exports = router;
