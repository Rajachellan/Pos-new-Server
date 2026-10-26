const mongoose = require('mongoose');

const schema = new mongoose.Schema(
  {
    organization: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'Organization',
      required: true,
      index: true,
    },
    category: {
      type: String,
      required: true,
      trim: true,
    },
    name: {
      type: String,
      required: true,
      trim: true,
    },
    price: {
      type: Number,
      required: true,
      min: 0,
    },
    description: {
      type: String,
      trim: true,
      default: '',
    },
    imageUrl: {
      type: String,
      trim: true,
      default: '',
    },
    isAvailable: {
      type: Boolean,
      default: true,
    },
    foodType: {
      type: String,
      enum: ['VEG', 'NON_VEG', 'EGG', ''],
      default: '',
    },
    createdBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: 'User',
      default: null,
    },
  },
  {
    timestamps: true,
  }
);

schema.index({ organization: 1, category: 1 });
schema.index({ organization: 1, name: 1 });
schema.index({ organization: 1, category: 1, name: 1 });
schema.index({ organization: 1, isAvailable: 1 });

const model = mongoose.model('MenuLists', schema);

module.exports = model;