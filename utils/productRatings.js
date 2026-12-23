// Keeps Product.averageRating / ratingCount in sync with approved reviews.
// Recommendations, chat search and SEO structured data read these counters,
// so they must be recalculated whenever a review is created, edited,
// deleted or moderated — not just computed on the review summary endpoint.

/** Pure: approved-rating aggregate -> the counters stored on Product. */
function ratingCountersFromStats(stats) {
  const count = stats?.reviewCount || 0;
  if (!count) return { averageRating: 0, ratingCount: 0 };
  return {
    averageRating: Math.round((stats.averageRating || 0) * 10) / 10,
    ratingCount: count,
  };
}

/** Recompute and persist the counters for one product. Never throws. */
async function recalculateProductRating(productId) {
  if (!productId) return;
  try {
    // Required lazily so unit tests for the pure helper don't load Mongoose models.
    const mongoose = require("mongoose");
    const Review = require("../models/Review");
    const Product = require("../models/Product");
    if (!mongoose.Types.ObjectId.isValid(productId)) return;
    const stats = await Review.calculateAverageRating(
      new mongoose.Types.ObjectId(productId),
    );
    await Product.updateOne(
      { _id: productId },
      { $set: ratingCountersFromStats(stats) },
    );
  } catch (err) {
    console.error("[ProductRatings] Recalculation failed:", err.message);
  }
}

module.exports = { ratingCountersFromStats, recalculateProductRating };
