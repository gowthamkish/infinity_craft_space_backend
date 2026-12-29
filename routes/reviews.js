const router = require("express").Router();
const Review = require("../models/Review");
const Order = require("../models/Order");
const { protect, isAdmin } = require("../middlewares/authMiddleware");
const { uploadBase64Image, deleteImage } = require("../config/cloudinary");
const { runReviewModerationAgent } = require("../controllers/reviewAgentController");
const { recalculateProductRating } = require("../utils/productRatings");
const { resolveProduct, isObjectIdString, PRODUCT_NOT_FOUND } = require("../utils/resolveProduct");

// Friendly errors only — never leak raw Mongoose cast/validation messages.
const friendly = (res, status, error) => res.status(status).json({ success: false, error });

// Get all reviews for a product (public)

// Upload review images to Cloudinary in parallel (max 5) while preserving the
// user's order. Failed uploads are logged and skipped, as before.
async function uploadReviewImages(imagesToUpload) {
  const results = await Promise.allSettled(
    imagesToUpload.map((imageData) => uploadBase64Image(imageData.base64 || imageData.data || imageData, { folder: "reviews" })),
  );
  const uploaded = [];
  results.forEach((r, i) => {
    if (r.status === "fulfilled") {
      uploaded.push({
        url: r.value.url,
        publicId: r.value.publicId,
        originalName: imagesToUpload[i].name || "review-image",
      });
    } else {
      console.error("Error uploading review image:", r.reason);
    }
  });
  return uploaded;
}

// Delete Cloudinary images in parallel; failures are logged, never thrown.
async function deleteReviewImages(publicIds) {
  const results = await Promise.allSettled(publicIds.map((id) => deleteImage(id)));
  results.forEach((r) => {
    if (r.status === "rejected") console.error("Error deleting image:", r.reason);
  });
}

router.get("/product/:productId", async (req, res) => {
  try {
    const { page = 1, limit = 10, sortBy = "newest" } = req.query;
    // Slug or ObjectId (PDP route param is the slug)
    const product = await resolveProduct(req.params.productId);
    if (!product) return res.status(404).json(PRODUCT_NOT_FOUND);
    const productId = product._id;

    // Determine sort order
    let sortOptions = {};
    switch (sortBy) {
      case "newest":
        sortOptions = { createdAt: -1 };
        break;
      case "oldest":
        sortOptions = { createdAt: 1 };
        break;
      case "highest":
        sortOptions = { rating: -1, createdAt: -1 };
        break;
      case "lowest":
        sortOptions = { rating: 1, createdAt: -1 };
        break;
      case "helpful":
        sortOptions = { helpfulVotes: -1, createdAt: -1 };
        break;
      default:
        sortOptions = { createdAt: -1 };
    }

    // Clamp like the admin queue does: an unclamped limit lets one request
    // pull every review (with populate) for a product.
    const safeLimit = Math.min(50, Math.max(1, parseInt(limit, 10) || 10));
    const safePage = Math.max(1, parseInt(page, 10) || 1);
    const skip = (safePage - 1) * safeLimit;

    // Independent queries — one round-trip of latency, not three.
    const [reviews, totalReviews, ratingStats] = await Promise.all([
      Review.find({
        product: productId,
        status: "approved",
      })
        // Public response: never expose customer email addresses.
        .populate("user", "username")
        .sort(sortOptions)
        .skip(skip)
        .limit(safeLimit)
        .lean(),
      Review.countDocuments({
        product: productId,
        status: "approved",
      }),
      Review.calculateAverageRating(productId),
    ]);

    res.set("Cache-Control", "public, max-age=30, stale-while-revalidate=120");
    res.json({
      success: true,
      reviews,
      pagination: {
        currentPage: safePage,
        totalPages: Math.ceil(totalReviews / safeLimit),
        totalReviews,
        hasMore: skip + reviews.length < totalReviews,
      },
      ratingStats,
    });
  } catch (err) {
    console.error("Error fetching reviews:", err);
    res.status(500).json({
      success: false,
      error: "Something went wrong. Please try again.",
    });
  }
});

// Get rating summary for a product (for product cards)
router.get("/product/:productId/summary", async (req, res) => {
  try {
    const product = await resolveProduct(req.params.productId);
    if (!product) return res.status(404).json(PRODUCT_NOT_FOUND);

    const ratingStats = await Review.calculateAverageRating(product._id);

    res.set("Cache-Control", "public, max-age=30, stale-while-revalidate=120");
    res.json({
      success: true,
      ...ratingStats,
    });
  } catch (err) {
    console.error("Error fetching rating summary:", err);
    res.status(500).json({
      success: false,
      error: "Something went wrong. Please try again.",
    });
  }
});

// Check if user can review a product (must have purchased)
router.get("/can-review/:productId", protect, async (req, res) => {
  try {
    const product = await resolveProduct(req.params.productId);
    if (!product) return res.status(404).json(PRODUCT_NOT_FOUND);
    const productId = product._id;
    const userId = req.user._id;

    // Independent checks — run together instead of serially.
    const [existingReview, hasPurchased] = await Promise.all([
      Review.findOne({
        product: productId,
        user: userId,
      }).lean(),
      Order.findOne({
        userId: userId,
        "items.product._id": productId,
        status: { $in: ["delivered", "confirmed", "shipped"] },
      })
        .select("_id")
        .lean(),
    ]);

    if (existingReview) {
      return res.json({
        success: true,
        canReview: false,
        reason: "already_reviewed",
        existingReview,
      });
    }

    res.json({
      success: true,
      canReview: true,
      isVerifiedPurchase: !!hasPurchased,
    });
  } catch (err) {
    console.error("Error checking review eligibility:", err);
    res.status(500).json({
      success: false,
      error: "Something went wrong. Please try again.",
    });
  }
});

// Create a new review (authenticated)
router.post("/", protect, async (req, res) => {
  try {
    const { productId, rating, title, comment, images } = req.body;
    const userId = req.user._id;

    // Validate required fields
    if (!productId || !rating || !title || !comment) {
      return res.status(400).json({
        success: false,
        error: "Product ID, rating, title, and comment are required",
      });
    }

    // Accept slug or ObjectId; store the real ObjectId
    const product = await resolveProduct(productId);
    if (!product) return res.status(404).json(PRODUCT_NOT_FOUND);
    const resolvedProductId = product._id;

    // Check if user already reviewed this product
    const existingReview = await Review.findOne({
      product: resolvedProductId,
      user: userId,
    });

    if (existingReview) {
      return res.status(400).json({
        success: false,
        error: "You have already reviewed this product",
      });
    }

    // Check if user has purchased this product
    const hasPurchased = await Order.findOne({
      userId: userId,
      "items.product._id": resolvedProductId,
      status: { $in: ["delivered", "confirmed", "shipped"] },
    });

    // Upload images to Cloudinary if provided
    let uploadedImages = [];
    if (images && images.length > 0) {
      const maxImages = 5; // Limit to 5 images per review
      const imagesToUpload = images.slice(0, maxImages);

      // Continue with other images even if one fails
      uploadedImages = await uploadReviewImages(imagesToUpload);
    }

    const review = new Review({
      product: resolvedProductId,
      user: userId,
      rating: parseInt(rating),
      title: title.trim(),
      comment: comment.trim(),
      images: uploadedImages,
      isVerifiedPurchase: !!hasPurchased,
    });

    await review.save();
    await recalculateProductRating(review.product);

    // Fire-and-forget: run AI moderation agent asynchronously
    runReviewModerationAgent(review).catch((e) =>
      console.error("[ReviewAgent] Unhandled error:", e.message)
    );

    // Populate user info before returning (username only — no email leakage)
    await review.populate("user", "username");

    res.status(201).json({
      success: true,
      message: "Review submitted successfully. It will be visible once approved.",
      review,
    });
  } catch (err) {
    console.error("Error creating review:", err);

    // Handle duplicate key error
    if (err.code === 11000) {
      return res.status(400).json({
        success: false,
        error: "You have already reviewed this product",
      });
    }

    if (err.name === "ValidationError") {
      return friendly(res, 400, "Please check your rating, title and review and try again.");
    }
    res.status(500).json({
      success: false,
      error: "Something went wrong. Please try again.",
    });
  }
});

// Update a review (only by the review author)
router.put("/:reviewId", protect, async (req, res) => {
  try {
    const { reviewId } = req.params;
    const { rating, title, comment, images, imagesToDelete } = req.body;
    const userId = req.user._id;

    if (!isObjectIdString(reviewId)) return friendly(res, 404, "Review not found");
    const review = await Review.findById(reviewId);

    if (!review) {
      return res.status(404).json({
        success: false,
        error: "Review not found",
      });
    }

    // Check if user is the author
    if (review.user.toString() !== userId.toString()) {
      return res.status(403).json({
        success: false,
        error: "You can only edit your own reviews",
      });
    }

    // Delete specified images from Cloudinary — only images that actually
    // belong to this review, never arbitrary publicIds supplied by a client.
    if (Array.isArray(imagesToDelete) && imagesToDelete.length > 0) {
      const ownedIds = new Set(review.images.map((img) => img.publicId).filter(Boolean));
      const deleteSet = new Set(imagesToDelete.filter((id) => ownedIds.has(id)));
      if (deleteSet.size > 0) {
        await deleteReviewImages([...deleteSet]);
        review.images = review.images.filter((img) => !deleteSet.has(img.publicId));
      }
    }

    // Upload new images if provided
    if (images && images.length > 0) {
      const currentImageCount = review.images.length;
      const maxNewImages = 5 - currentImageCount;
      const imagesToUpload = images.slice(0, maxNewImages);

      review.images.push(...(await uploadReviewImages(imagesToUpload)));
    }

    // Update review fields. Any content edit sends the review back to
    // moderation so approved text cannot be swapped for unreviewed text.
    if (rating) review.rating = parseInt(rating);
    if (title) review.title = title.trim();
    if (comment) review.comment = comment.trim();
    if (!req.user.isAdmin) review.status = "pending";

    await review.save();
    await recalculateProductRating(review.product);
    await review.populate("user", "username");

    res.json({
      success: true,
      message: "Review updated successfully",
      review,
    });
  } catch (err) {
    console.error("Error updating review:", err);
    res.status(500).json({
      success: false,
      error: "Something went wrong. Please try again.",
    });
  }
});

// Delete a review (by author or admin)
router.delete("/:reviewId", protect, async (req, res) => {
  try {
    const { reviewId } = req.params;
    const userId = req.user._id;
    const isUserAdmin = req.user.isAdmin;

    if (!isObjectIdString(reviewId)) return friendly(res, 404, "Review not found");
    const review = await Review.findById(reviewId);

    if (!review) {
      return res.status(404).json({
        success: false,
        error: "Review not found",
      });
    }

    // Check if user is the author or admin
    if (review.user.toString() !== userId.toString() && !isUserAdmin) {
      return res.status(403).json({
        success: false,
        error: "You can only delete your own reviews",
      });
    }

    // Delete images from Cloudinary
    if (review.images && review.images.length > 0) {
      await deleteReviewImages(review.images.map((image) => image.publicId));
    }

    const productId = review.product;
    await Review.findByIdAndDelete(reviewId);
    await recalculateProductRating(productId);

    res.json({
      success: true,
      message: "Review deleted successfully",
    });
  } catch (err) {
    console.error("Error deleting review:", err);
    res.status(500).json({
      success: false,
      error: "Something went wrong. Please try again.",
    });
  }
});

// Mark a review as helpful (authenticated)
router.post("/:reviewId/helpful", protect, async (req, res) => {
  try {
    const { reviewId } = req.params;
    const userId = req.user._id;

    if (!isObjectIdString(reviewId)) return friendly(res, 404, "Review not found");
    const review = await Review.findById(reviewId);

    if (!review) {
      return res.status(404).json({
        success: false,
        error: "Review not found",
      });
    }

    // Check if user already voted
    const hasVoted = review.helpfulVoters.includes(userId);

    if (hasVoted) {
      // Remove vote
      review.helpfulVoters = review.helpfulVoters.filter(
        (id) => id.toString() !== userId.toString(),
      );
      review.helpfulVotes = Math.max(0, review.helpfulVotes - 1);
    } else {
      // Add vote
      review.helpfulVoters.push(userId);
      review.helpfulVotes += 1;
    }

    await review.save();

    res.json({
      success: true,
      helpfulVotes: review.helpfulVotes,
      hasVoted: !hasVoted,
    });
  } catch (err) {
    console.error("Error marking review as helpful:", err);
    res.status(500).json({
      success: false,
      error: "Something went wrong. Please try again.",
    });
  }
});

// Admin: Add response to a review
router.post("/:reviewId/respond", protect, isAdmin, async (req, res) => {
  try {
    const { reviewId } = req.params;
    const { comment } = req.body;
    const adminId = req.user._id;

    if (!comment) {
      return res.status(400).json({
        success: false,
        error: "Response comment is required",
      });
    }

    if (!isObjectIdString(reviewId)) return friendly(res, 404, "Review not found");
    const review = await Review.findById(reviewId);

    if (!review) {
      return res.status(404).json({
        success: false,
        error: "Review not found",
      });
    }

    review.adminResponse = {
      comment: comment.trim(),
      respondedAt: new Date(),
      respondedBy: adminId,
    };

    await review.save();
    await review.populate("user", "username email");
    await review.populate("adminResponse.respondedBy", "username");

    res.json({
      success: true,
      message: "Response added successfully",
      review,
    });
  } catch (err) {
    console.error("Error adding admin response:", err);
    res.status(500).json({
      success: false,
      error: "Something went wrong. Please try again.",
    });
  }
});

// ── Admin: Moderation queue ───────────────────────────────────────────────────

// GET /reviews/admin/queue — reviews pending moderation + reviews with draft responses
router.get("/admin/queue", protect, isAdmin, async (req, res) => {
  try {
    const { tab = "pending", page = 1, limit = 20 } = req.query;
    const safeLimit = Math.min(50, Math.max(1, parseInt(limit, 10) || 20));
    const safePage  = Math.max(1, parseInt(page, 10) || 1);

    let filter = {};
    if (tab === "pending")  filter = { status: "pending" };
    if (tab === "drafts")   filter = { "aiDraftResponse.status": "pending", status: "approved" };
    if (tab === "flagged")  filter = { "aiModeration.verdict": { $in: ["suspicious", "spam"] } };
    if (tab === "insights") filter = { productInsight: { $exists: true, $ne: null } };

    const [reviews, total] = await Promise.all([
      Review.find(filter)
        .populate("product", "name images")
        .populate("user", "username email")
        .sort({ createdAt: -1 })
        .skip((safePage - 1) * safeLimit)
        .limit(safeLimit)
        .lean(),
      Review.countDocuments(filter),
    ]);

    res.json({
      success: true,
      reviews,
      pagination: { page: safePage, limit: safeLimit, total, pages: Math.ceil(total / safeLimit) },
    });
  } catch (err) {
    res.status(500).json({ success: false, error: "Something went wrong. Please try again." });
  }
});

// PUT /reviews/:reviewId/moderate — admin manually approve or reject a review
router.put("/:reviewId/moderate", protect, isAdmin, async (req, res) => {
  try {
    const { action } = req.body; // "approve" | "reject"
    if (!["approve", "reject"].includes(action)) {
      return res.status(400).json({ success: false, error: "action must be 'approve' or 'reject'" });
    }

    if (!isObjectIdString(req.params.reviewId)) return friendly(res, 404, "Review not found");
    const review = await Review.findByIdAndUpdate(
      req.params.reviewId,
      { status: action === "approve" ? "approved" : "rejected" },
      { new: true }
    ).populate("user", "username email").populate("product", "name");

    if (!review) return res.status(404).json({ success: false, error: "Review not found" });

    await recalculateProductRating(review.product);
    res.json({ success: true, review });
  } catch (err) {
    res.status(500).json({ success: false, error: "Something went wrong. Please try again." });
  }
});

// POST /reviews/:reviewId/approve-draft — admin approves the AI-drafted response and posts it live
router.post("/:reviewId/approve-draft", protect, isAdmin, async (req, res) => {
  try {
    const { editedComment } = req.body; // optional: admin can edit before approving

    if (!isObjectIdString(req.params.reviewId)) return friendly(res, 404, "Review not found");
    const review = await Review.findById(req.params.reviewId);
    if (!review) return res.status(404).json({ success: false, error: "Review not found" });
    if (!review.aiDraftResponse?.comment) {
      return res.status(400).json({ success: false, error: "No AI draft response found" });
    }
    if (review.aiDraftResponse.status !== "pending") {
      return res.status(400).json({ success: false, error: "Draft has already been actioned" });
    }

    const finalComment = editedComment?.trim() || review.aiDraftResponse.comment;

    review.adminResponse = {
      comment:       finalComment,
      respondedAt:   new Date(),
      respondedBy:   req.user._id,
    };
    review.aiDraftResponse.status     = "approved";
    review.aiDraftResponse.approvedAt = new Date();
    review.aiDraftResponse.approvedBy = req.user._id;

    await review.save();
    await review.populate("user", "username email");
    await review.populate("adminResponse.respondedBy", "username");

    res.json({ success: true, message: "Draft approved and posted", review });
  } catch (err) {
    res.status(500).json({ success: false, error: "Something went wrong. Please try again." });
  }
});

// POST /reviews/:reviewId/dismiss-draft — admin dismisses the AI draft without posting
router.post("/:reviewId/dismiss-draft", protect, isAdmin, async (req, res) => {
  try {
    if (!isObjectIdString(req.params.reviewId)) return friendly(res, 404, "Review not found");
    const review = await Review.findByIdAndUpdate(
      req.params.reviewId,
      { "aiDraftResponse.status": "dismissed" },
      { new: true }
    );
    if (!review) return res.status(404).json({ success: false, error: "Review not found" });
    res.json({ success: true, message: "Draft dismissed" });
  } catch (err) {
    res.status(500).json({ success: false, error: "Something went wrong. Please try again." });
  }
});

// ── User: Get own reviews ─────────────────────────────────────────────────────

// Get user's reviews (authenticated)
router.get("/my-reviews", protect, async (req, res) => {
  try {
    const userId = req.user._id;
    const { page = 1, limit = 10 } = req.query;

    const skip = (parseInt(page) - 1) * parseInt(limit);

    const reviews = await Review.find({ user: userId })
      .populate("product", "name price images image")
      .sort({ createdAt: -1 })
      .skip(skip)
      .limit(parseInt(limit));

    const totalReviews = await Review.countDocuments({ user: userId });

    res.json({
      success: true,
      reviews,
      pagination: {
        currentPage: parseInt(page),
        totalPages: Math.ceil(totalReviews / parseInt(limit)),
        totalReviews,
        hasMore: skip + reviews.length < totalReviews,
      },
    });
  } catch (err) {
    console.error("Error fetching user reviews:", err);
    res.status(500).json({
      success: false,
      error: "Something went wrong. Please try again.",
    });
  }
});

module.exports = router;
