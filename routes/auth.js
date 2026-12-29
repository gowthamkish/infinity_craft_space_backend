const router = require("express").Router();
const {
  protect,
  refreshAccessToken,
} = require("../middlewares/authMiddleware");
const {
  registerValidation,
  loginValidation,
  addressValidation,
  mongoIdValidation,
} = require("../middlewares/validators");
const {
  loginLimiter,
  registerLimiter,
  accountDeletionLimiter,
  googleAuthLimiter,
} = require("../middlewares/rateLimiter");
const {
  register,
  login,
  logout,
  deleteAccount,
  getProfile,
  getAddresses,
  addAddress,
  deleteAddress,
  updateAddress,
  setDefaultAddress,
  getWishlist,
  addToWishlist,
  removeFromWishlist,
} = require("../controllers/authController");
const {
  googleLogin,
  googleStart,
  googleCallback,
  googleExchange,
} = require("../controllers/googleAuthController");

// Token refresh
router.post("/refresh-token", refreshAccessToken);

// Auth
router.post("/register", registerLimiter, registerValidation, register);
router.post("/login", loginLimiter, loginValidation, login);
router.post("/logout", logout);

// Google sign-in: web/mobile-web ID token, plus the Android system-browser
// flow (start -> Google -> callback -> deep link -> one-time code exchange).
router.post("/google", googleAuthLimiter, googleLogin);
router.get("/google/start", googleAuthLimiter, googleStart);
router.get("/google/callback", googleCallback);
router.post("/google/exchange", googleAuthLimiter, googleExchange);

// Profile
router.get("/profile", protect, getProfile);

// Self-service account deletion (Google Play requirement). Authenticated +
// current password in the body; see deleteAccount for what is removed,
// anonymised and retained.
router.delete("/account", protect, accountDeletionLimiter, deleteAccount);

// Addresses
router.get("/addresses", protect, getAddresses);
router.post("/addresses", protect, addressValidation, addAddress);
router.delete("/addresses/:addressId", protect, deleteAddress);
router.put("/addresses/:addressId", protect, updateAddress);
router.post("/addresses/:addressId/default", protect, setDefaultAddress);

// Wishlist
router.get("/wishlist", protect, getWishlist);
router.post("/wishlist", protect, addToWishlist);
router.delete("/wishlist/:productId", protect, removeFromWishlist);

// NOTE: Admin routes are now in /api/admin routes for better organization
// See /routes/admin.js for admin user management

module.exports = router;
