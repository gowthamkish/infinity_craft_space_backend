const express = require("express");
const router = express.Router();
const { protect, isAdmin } = require("../middlewares/authMiddleware");
const {
  getUserOrders,
  getOrderById,
  updateOrderStatus,
  downloadInvoice,
  getStatusUpdates,
  ackStatusUpdates,
} = require("../controllers/orderController");

// NOTE: orders are created only by the verified Razorpay checkout flow
// (POST /api/payment). The legacy unpaid POST /api/orders path was removed.
router.get("/", getUserOrders);
router.get("/status-updates", getStatusUpdates); // before /:orderId
router.post("/status-updates/ack", ackStatusUpdates);
router.get("/:orderId/invoice", downloadInvoice);
router.get("/:orderId", getOrderById);
// updateOrderStatus should only be accessible to admins
router.put("/:orderId/status", protect, isAdmin, updateOrderStatus);

module.exports = router;
