const express = require("express");
const router = express.Router();
const { protect, isAdmin } = require("../middlewares/authMiddleware");
const ReturnRequest = require("../models/ReturnRequest");
const Order = require("../models/Order");
const { body, validationResult } = require("express-validator");
const multer = require("multer");
const cloudinary = require("cloudinary").v2;
const { CloudinaryStorage } = require("multer-storage-cloudinary");
const { RETURN_WINDOW_DAYS, daysSinceDelivery } = require("../utils/returnsWindow");

// Configure Cloudinary storage
const storage = new CloudinaryStorage({
  cloudinary: cloudinary,
  params: {
    folder: "return-requests",
    resource_type: "auto",
    allowed_formats: ["jpg", "jpeg", "png", "gif", "webp"],
    max_file_size: 5242880, // 5MB
  },
});

const upload = multer({
  storage,
  limits: { fileSize: 5 * 1024 * 1024, files: 5 }, // 5 MB/photo, matches the storefront
  fileFilter: (_req, file, cb) => {
    const allowed = ["image/jpeg", "image/png", "image/webp", "image/gif"];
    if (allowed.includes(file.mimetype)) cb(null, true);
    else cb(new Error(`Unsupported file type: ${file.mimetype}. Allowed: JPEG, PNG, WebP, GIF.`), false);
  },
});

// Get user's return requests (authenticated)
router.get("/", protect, async (req, res) => {
  try {
    const { page = 1, limit = 10, status } = req.query;
    const query = { userId: req.user._id };

    if (status) {
      query.status = status;
    }

    const safeLimit = Math.min(50, Math.max(1, parseInt(limit, 10) || 10));
    const safePage  = Math.max(1, parseInt(page, 10) || 1);

    const returnRequests = await ReturnRequest.find(query)
      .populate("orderId", "orderNumber totalAmount")
      .sort({ createdAt: -1 })
      .skip((safePage - 1) * safeLimit)
      .limit(safeLimit);

    const total = await ReturnRequest.countDocuments(query);

    res.status(200).json({
      success: true,
      data: returnRequests,
      pagination: {
        total,
        page: safePage,
        pages: Math.ceil(total / safeLimit),
      },
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: "Failed to fetch return requests",
      details: error.message,
    });
  }
});

// Get return request details (authenticated)
router.get("/:id", protect, async (req, res) => {
  try {
    const returnRequest = await ReturnRequest.findById(req.params.id)
      .populate("orderId")
      .populate("userId", "email username");

    if (!returnRequest) {
      return res.status(404).json({
        success: false,
        error: "Return request not found",
      });
    }

    // Check if user is authorized. userId is populated, so compare the
    // populated document's _id (its toString() is not the raw id).
    const ownerId = returnRequest.userId?._id || returnRequest.userId;
    if (
      String(ownerId) !== String(req.user._id) &&
      !req.user.isAdmin
    ) {
      return res.status(403).json({
        success: false,
        error: "Unauthorized",
      });
    }

    res.status(200).json({
      success: true,
      data: returnRequest,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: "Failed to fetch return request",
      details: error.message,
    });
  }
});

// Create return request (authenticated)
router.post(
  "/",
  protect,
  upload.array("images", 5),
  [
    body("orderId").notEmpty(),
    body("reason").isIn([
      "defective",
      "wrong_item",
      "not_as_described",
      "size_mismatch",
      "quality_issue",
      "changed_mind",
      "duplicate_order",
      "other",
    ]),
    // items arrives as JSON string when sent via FormData
    body("returnType").isIn(["return", "exchange", "refund"]),
  ],
  async (req, res) => {
    try {
      const errors = validationResult(req);
      if (!errors.isEmpty()) {
        return res.status(400).json({ success: false, errors: errors.array() });
      }

      // Parse items — may arrive as a JSON string from FormData
      let parsedItems = req.body.items;
      if (typeof parsedItems === "string") {
        try { parsedItems = JSON.parse(parsedItems); } catch { parsedItems = []; }
      }
      if (!Array.isArray(parsedItems) || parsedItems.length === 0) {
        return res.status(400).json({ success: false, error: "At least one item is required" });
      }

      // Verify order belongs to user
      const order = await Order.findById(req.body.orderId);
      if (!order) {
        return res.status(404).json({
          success: false,
          error: "Order not found",
        });
      }

      // Guest orders (no userId) can't be returned online — via support/admin
      if (!order.userId || order.userId.toString() !== req.user._id.toString()) {
        return res.status(403).json({
          success: false,
          error: "Unauthorized",
        });
      }

      // Only delivered orders are eligible for return
      if (order.status !== "delivered") {
        return res.status(400).json({
          success: false,
          error: "Only delivered orders can be returned",
        });
      }

      // Advertised 7-day return window from delivery date
      const deliveredAt = order.deliveredAt || order.updatedAt;
      if (daysSinceDelivery(deliveredAt) > RETURN_WINDOW_DAYS) {
        return res.status(400).json({
          success: false,
          error: `Return window expired (${RETURN_WINDOW_DAYS} days after delivery)`,
        });
      }

      // Validate return items against the order: no duplicates, item must
      // belong to this order, quantity cannot exceed purchased quantity.
      const orderItems = new Map((order.items || []).map((i) => [String(i.product?._id || i.product), i]));
      const seen = new Set();
      for (const item of parsedItems) {
        const pid = String(item.productId || item.product || item._id || "");
        if (!pid || seen.has(pid) || !orderItems.has(pid)) {
          return res.status(400).json({ success: false, error: "Return items must belong to this order, without duplicates." });
        }
        seen.add(pid);
        const qty = Number(item.quantity || 1);
        const bought = Number(orderItems.get(pid).quantity || 1);
        if (!Number.isInteger(qty) || qty < 1 || qty > bought) {
          return res.status(400).json({ success: false, error: "Return quantity exceeds purchased quantity." });
        }
        item.quantity = qty;
      }

      // Process uploaded images
      const images = req.files
        ? req.files.map((file) => ({
            url: file.path,
            publicId: file.filename,
            uploadedAt: new Date(),
          }))
        : [];

      const returnRequest = new ReturnRequest({
        orderId: req.body.orderId,
        userId: req.user._id,
        userEmail: req.user.email,
        items: parsedItems,
        returnType: req.body.returnType,
        reason: req.body.reason,
        reasonDetails: req.body.reasonDetails,
        images,
        status: "requested",
      });

      await returnRequest.save();

      // Update order
      await Order.findByIdAndUpdate(req.body.orderId, {
        hasReturnRequest: true,
        returnRequestId: returnRequest._id,
      });

      res.status(201).json({
        success: true,
        data: returnRequest,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: "Failed to create return request",
        details: error.message,
      });
    }
  },
);

// Approve return request (admin only)
router.put(
  "/:id/approve",
  protect,
  isAdmin,
  [
    body("refundAmount").isFloat({ min: 0 }),
    body("refundMethod").isIn(["original_payment", "wallet", "credit"]),
  ],
  async (req, res) => {
    try {
      const returnRequest = await ReturnRequest.findByIdAndUpdate(
        req.params.id,
        {
          status: "approved",
          refundAmount: req.body.refundAmount,
          refundMethod: req.body.refundMethod,
          returnAddress: req.body.returnAddress || undefined,
        },
        { new: true },
      );

      if (!returnRequest) {
        return res.status(404).json({
          success: false,
          error: "Return request not found",
        });
      }

      res.status(200).json({
        success: true,
        data: returnRequest,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: "Failed to approve return request",
        details: error.message,
      });
    }
  },
);

// Reject return request (admin only)
router.put("/:id/reject", protect, isAdmin, async (req, res) => {
  try {
    const returnRequest = await ReturnRequest.findByIdAndUpdate(
      req.params.id,
      {
        status: "rejected",
        adminNotes: req.body.reason,
      },
      { new: true },
    );

    if (!returnRequest) {
      return res.status(404).json({
        success: false,
        error: "Return request not found",
      });
    }

    res.status(200).json({
      success: true,
      data: returnRequest,
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: "Failed to reject return request",
      details: error.message,
    });
  }
});

// Update return status (admin only)
router.put(
  "/:id/status",
  protect,
  isAdmin,
  [
    body("status").isIn([
      "requested",
      "approved",
      "rejected",
      "in_transit",
      "received",
      "refunded",
      "completed",
    ]),
  ],
  async (req, res) => {
    try {
      const returnRequest = await ReturnRequest.findByIdAndUpdate(
        req.params.id,
        {
          status: req.body.status,
          trackingNumber: req.body.trackingNumber || undefined,
          updatedAt: new Date(),
        },
        { new: true },
      );

      if (!returnRequest) {
        return res.status(404).json({
          success: false,
          error: "Return request not found",
        });
      }

      res.status(200).json({
        success: true,
        data: returnRequest,
      });
    } catch (error) {
      res.status(500).json({
        success: false,
        error: "Failed to update return status",
        details: error.message,
      });
    }
  },
);

// Get all return requests (admin only)
router.get("/admin/all", protect, isAdmin, async (req, res) => {
  try {
    const { page = 1, limit = 20, status } = req.query;
    const query = {};

    if (status) {
      query.status = status;
    }

    const safeLimit = Math.min(100, Math.max(1, parseInt(limit, 10) || 20));
    const safePage  = Math.max(1, parseInt(page, 10) || 1);

    const returnRequests = await ReturnRequest.find(query)
      .populate("userId", "email username")
      .populate("orderId", "orderNumber totalAmount")
      .sort({ createdAt: -1 })
      .skip((safePage - 1) * safeLimit)
      .limit(safeLimit);

    const total = await ReturnRequest.countDocuments(query);

    res.status(200).json({
      success: true,
      data: returnRequests,
      pagination: {
        total,
        page: safePage,
        pages: Math.ceil(total / safeLimit),
      },
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      error: "Failed to fetch return requests",
      details: error.message,
    });
  }
});

module.exports = router;
