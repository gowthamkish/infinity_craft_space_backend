const Product = require("../models/Product");
const Review = require("../models/Review");

// Same public-cache window as the catalogue / review reads (nav-perf):
// identical for every visitor, short enough that new reviews/products
// show up quickly, stale-while-revalidate keeps repeat home loads instant.
const PUBLIC_CACHE = "public, max-age=30, stale-while-revalidate=120";

// GET /api/stats/public — real storefront numbers for the home page
// (replaces the hardcoded "1,200+ customers / 500+ products / 4.9" claims).
// Only approved reviews count, testimonials carry no email addresses, and
// averageRating is null (not 0) when there are no approved reviews yet so
// the frontend can hide the rating instead of showing a fake one.
const getPublicStats = async (req, res) => {
  try {
    const [productCount, ratingAgg, testimonials] = await Promise.all([
      // Storefront-visible definition, same as the product list filter.
      Product.countDocuments({ isActive: { $ne: false } }),
      Review.aggregate([
        { $match: { status: "approved" } },
        {
          $group: {
            _id: null,
            averageRating: { $avg: "$rating" },
            reviewCount: { $sum: 1 },
          },
        },
      ]),
      Review.find({
        status: "approved",
        comment: { $regex: /\S/ }, // non-empty text only
      })
        .sort({ rating: -1, createdAt: -1 }) // top-rated, then most recent
        .limit(6)
        .populate("user", "username") // username only — never email
        .populate("product", "name")
        .select("rating comment createdAt user product")
        .lean(),
    ]);

    const agg = ratingAgg[0] || null;
    const reviewCount = agg ? agg.reviewCount : 0;

    res.set("Cache-Control", PUBLIC_CACHE);
    return res.json({
      success: true,
      data: {
        productCount,
        averageRating:
          agg && reviewCount > 0
            ? Math.round(agg.averageRating * 10) / 10
            : null,
        reviewCount,
        testimonials: testimonials.map((r) => ({
          // Deleted accounts populate as "Deleted user" — show a neutral
          // label instead of that tombstone name on the home page.
          name:
            r.user?.username && r.user.username !== "Deleted user"
              ? r.user.username
              : "Customer",
          rating: r.rating,
          text: String(r.comment || "").trim(),
          productName: r.product?.name || null,
          createdAt: r.createdAt,
        })),
      },
    });
  } catch (err) {
    console.error("getPublicStats error:", err);
    return res
      .status(500)
      .json({ success: false, error: "Could not load store stats" });
  }
};

module.exports = { getPublicStats, PUBLIC_CACHE };
