/**
 * Shipping Routes — /api/shipping
 *
 * NOTE: Shiprocket integration is disabled. Will be re-enabled in a future release.
 * Cancel order is handled internally (no Shiprocket API calls).
 * Rate/track/return endpoints return 503 until integration is live.
 */

const express = require("express");
const router = express.Router();
const { cancelOrder } = require("../controllers/orderController");
const mongoose = require("mongoose");
const Order = require("../models/Order");
const Product = require("../models/Product");
const Notification = require("../models/Notification");
const { protect, optionalAuth } = require("../middlewares/authMiddleware");
const { guestTrackingLimiter } = require("../middlewares/rateLimiter");
const { guestMatchesOrder, isGuestOrder } = require("../utils/guestCheckout");

const validateObjectId = (res, id) => {
  if (!mongoose.Types.ObjectId.isValid(id)) {
    res.status(400).json({ success: false, error: "Invalid order ID" });
    return false;
  }
  return true;
};

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/shipping/rates — disabled until Shiprocket is integrated
// ─────────────────────────────────────────────────────────────────────────────
router.get("/rates", protect, (_req, res) => {
  res.status(503).json({ success: false, error: "Shipping rate lookup coming soon" });
});

// ─────────────────────────────────────────────────────────────────────────────
// GET /api/shipping/pickup-locations — disabled until Shiprocket is integrated
// ─────────────────────────────────────────────────────────────────────────────
router.get("/pickup-locations", protect, (_req, res) => {
  if (!_req.user?.isAdmin) return res.status(403).json({ success: false, error: "Admin only" });
  res.status(503).json({ success: false, error: "Pickup locations coming soon" });
});

// ─────────────────────────────────────────────────────────────────────────────
// Order tracking — returns the order timeline (no live Shiprocket call).
//
//   GET  /api/shipping/track/:orderId            signed-in owner, as before
//   GET  /api/shipping/track/:orderId?email=…    guest: order id + the email
//   GET  /api/shipping/track/:orderId?phone=…    or phone used at checkout
//   POST /api/shipping/track  { orderId, email } same guest lookup, but the
//                                                contact detail stays out of
//                                                URLs/logs (preferred)
//
// Guest lookup safety: the full 24-char order id plus an exact email/phone
// match against that order's guest contact, rate-limited per IP, and every
// failure (unknown id, wrong email/phone, a registered customer's order)
// returns the same 404 — there is no oracle for whether an order exists.
// ─────────────────────────────────────────────────────────────────────────────
async function trackOrder(req, res, orderId, contact) {
  try {
    if (!validateObjectId(res, orderId)) return;
    const order = await Order.findById(orderId).lean();

    const isOwner = !!req.user && !!order?.userId &&
      String(order.userId) === String(req.user._id);
    // Exact email/phone match also works if the guest has since signed in.
    const isGuestMatch = guestMatchesOrder(order, contact);

    if (!order || (!isOwner && !isGuestMatch)) {
      // Signed-in non-owners keep the historical 403; everyone else gets a
      // uniform 404 so guest lookups can't probe for valid order ids.
      if (req.user && order) {
        return res.status(403).json({ success: false, error: "Access denied" });
      }
      return res.status(404).json({ success: false, error: "Order not found" });
    }

    res.json({
      success: true,
      tracking: null,
      order: {
        _id: order._id,
        status: order.status,
        paymentStatus: order.paymentStatus,
        timeline: order.timeline,
        createdAt: order.createdAt,
        totalAmount: order.totalAmount,
        subtotal: order.subtotal,
        discount: order.discount,
        shipping: order.shipping,
        shippingAddress: order.shippingAddress,
        items: order.items,
        trackingNumber: order.trackingNumber || order.shiprocket?.awbCode || null,
        estimatedDelivery: order.estimatedDelivery,
        isGuest: isGuestOrder(order),
        ...(isGuestOrder(order) ? { guestContact: order.guestContact } : {}),
      },
      message: "Live tracking not yet available",
    });
  } catch (err) {
    console.error("[Shipping] Track error:", err.message);
    res.status(500).json({ success: false, error: "Failed to fetch order details" });
  }
}

router.get("/track/:orderId", optionalAuth, guestTrackingLimiter, (req, res) =>
  trackOrder(req, res, req.params.orderId, { email: req.query.email, phone: req.query.phone }),
);

router.post("/track", optionalAuth, guestTrackingLimiter, (req, res) =>
  trackOrder(req, res, req.body?.orderId, { email: req.body?.email, phone: req.body?.phone }),
);

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/shipping/cancel/:orderId — customer cancels their own order; paid orders are refunded via Razorpay
// ─────────────────────────────────────────────────────────────────────────────
router.post("/cancel/:orderId", protect, cancelOrder);

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/shipping/return/:orderId — disabled until Shiprocket is integrated
// ─────────────────────────────────────────────────────────────────────────────
router.post("/return/:orderId", protect, (_req, res) => {
  res.status(503).json({ success: false, error: "Return pickup coming soon" });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/shipping/webhook — disabled until Shiprocket is integrated
// ─────────────────────────────────────────────────────────────────────────────
router.post("/webhook", (_req, res) => {
  res.json({ success: true, message: "Webhook integration pending" });
});

// ─────────────────────────────────────────────────────────────────────────────
// POST /api/shipping/retry/:orderId — disabled until Shiprocket is integrated
// ─────────────────────────────────────────────────────────────────────────────
router.post("/retry/:orderId", protect, (_req, res) => {
  if (!_req.user?.isAdmin) return res.status(403).json({ success: false, error: "Admin only" });
  res.status(503).json({ success: false, error: "Shiprocket integration coming soon" });
});

module.exports = router;
