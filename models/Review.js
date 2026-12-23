const mongoose = require("mongoose");

const ReviewSchema = new mongoose.Schema({
  product: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "Product",
    required: true,
  },
  user: {
    type: mongoose.Schema.Types.ObjectId,
    ref: "User",
    required: true,
  },
  rating: {
    type: Number,
    required: true,
    min: 1,
    max: 5,
  },
  title: {
    type: String,
    required: true,
    maxLength: 100,
    trim: true,
  },
  comment: {
    type: String,
    required: true,
    maxLength: 1000,
    trim: true,
  },
  // Customer photos of product in use (e.g., jewelry worn)
  images: [
    {
      url: { type: String },
      publicId: { type: String },
      originalName: { type: String },
      uploadedAt: { type: Date, default: Date.now },
    },
  ],
  // Helpful votes from other users
  helpfulVotes: {
    type: Number,
    default: 0,
  },
  helpfulVoters: [
    {
      type: mongoose.Schema.Types.ObjectId,
      ref: "User",
    },
  ],
  // Verified purchase flag
  isVerifiedPurchase: {
    type: Boolean,
    default: false,
  },
  // Admin response to review
  adminResponse: {
    comment: { type: String },
    respondedAt: { type: Date },
    respondedBy: { type: mongoose.Schema.Types.ObjectId, ref: "User" },
  },
  // Review status for moderation
  status: {
    type: String,
    enum: ["pending", "approved", "rejected"],
    default: "pending", // Agent decides; stays pending if the agent errors (fail closed)
  },

  // AI moderation result (set by reviewAgentController)
  aiModeration: {
    verdict:     { type: String, enum: ["genuine", "suspicious", "spam"] },
    reason:      { type: String },
    confidence:  { type: Number },
    processedAt: { type: Date },
  },

  // AI-drafted response for 1–3 star reviews (admin must approve before it goes live)
  aiDraftResponse: {
    comment:      { type: String },
    generatedAt:  { type: Date },
    approvedAt:   { type: Date },
    approvedBy:   { type: mongoose.Schema.Types.ObjectId, ref: "User" },
    status: {
      type: String,
      enum: ["pending", "approved", "dismissed"],
      default: "pending",
    },
  },

  // Repeated-complaint insight surfaced by the agent (stored for admin context)
  productInsight: { type: String },
  createdAt: {
    type: Date,
    default: Date.now,
  },
  updatedAt: {
    type: Date,
    default: Date.now,
  },
});

// Index for efficient queries
ReviewSchema.index({ product: 1, createdAt: -1 });
ReviewSchema.index({ user: 1, product: 1 }, { unique: true }); // One review per user per product
ReviewSchema.index({ product: 1, status: 1, createdAt: -1 }); // Approved reviews per product
ReviewSchema.index({ status: 1, createdAt: -1 }); // Admin moderation queue

// Static method to calculate average rating for a product
ReviewSchema.statics.calculateAverageRating = async function (productId) {
  // Count each star value in the aggregation itself instead of $push-ing
  // every rating into an array shipped back to Node (this runs on every
  // product-page load, twice: summary + review list).
  const starCount = (stars) => ({
    $sum: { $cond: [{ $eq: ["$rating", stars] }, 1, 0] },
  });
  const result = await this.aggregate([
    { $match: { product: productId, status: "approved" } },
    {
      $group: {
        _id: "$product",
        averageRating: { $avg: "$rating" },
        reviewCount: { $sum: 1 },
        stars5: starCount(5),
        stars4: starCount(4),
        stars3: starCount(3),
        stars2: starCount(2),
        stars1: starCount(1),
      },
    },
  ]);

  if (result.length > 0) {
    const { averageRating, reviewCount } = result[0];

    const ratingBreakdown = {
      5: result[0].stars5,
      4: result[0].stars4,
      3: result[0].stars3,
      2: result[0].stars2,
      1: result[0].stars1,
    };

    return {
      averageRating: Math.round(averageRating * 10) / 10, // Round to 1 decimal
      reviewCount,
      ratingBreakdown,
    };
  }

  return {
    averageRating: 0,
    reviewCount: 0,
    ratingBreakdown: { 5: 0, 4: 0, 3: 0, 2: 0, 1: 0 },
  };
};

// Update timestamp on save
ReviewSchema.pre("save", function (next) {
  this.updatedAt = new Date();
  next();
});

module.exports = mongoose.model("Review", ReviewSchema);
