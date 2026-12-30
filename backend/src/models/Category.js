const mongoose = require('mongoose');

const categorySchema = new mongoose.Schema(
  {
    userId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true, index: true },
    name: { type: String, required: true },
    monthlyLimit: { type: Number },
    limit: { type: Number },
    warningThreshold: { type: Number, default: 80 },
    criticalThreshold: { type: Number, default: 95 },
    color: { type: String, default: '#77874F' },
    icon: { type: String, default: 'fast-food-outline' },
    isDefault: { type: Boolean, default: false },
  },
  { timestamps: true }
);

module.exports = mongoose.models.Category || mongoose.model('Category', categorySchema);
