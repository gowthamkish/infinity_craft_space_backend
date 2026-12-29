const bcrypt = require("bcryptjs");
const crypto = require("crypto");
const User = require("../models/User");
const Cart = require("../models/Cart");
const PushToken = require("../models/PushToken");
const AbandonedCart = require("../models/AbandonedCart");
const QnA = require("../models/QnA");
const Review = require("../models/Review");
const StockAlert = require("../models/StockAlert");
const NewsletterSubscriber = require("../models/NewsletterSubscriber");
const ChatLog = require("../models/ChatLog");
const { issueTokens, revokeRefreshToken, setAuthCookies, clearAuthCookies } = require("../middlewares/authMiddleware");
const { isCapacitorClient, refreshTokenBodyField } = require("../utils/clientPlatform");
const { resolveProduct } = require("../utils/resolveProduct");

const { SECURITY_QUESTIONS } = require("../utils/securityQuestions");
const {
  normalizeEmailAddress,
  gmailCanonical,
  findUserByEmail,
} = require("../utils/emailAddress");

const normaliseAnswer = (str) => str.trim().toLowerCase().replace(/\s+/g, " ");
const MIN_SECURITY_ANSWER_LENGTH = 4;
// Compared against when the email is unknown so login timing does not
// reveal whether an account exists. Generated lazily once, cost 12 to
// match real password hashes; it is not a real credential.
let dummyHashPromise = null;
const getDummyPasswordHash = () => {
  if (!dummyHashPromise) {
    dummyHashPromise = bcrypt.hash(`dummy-${Date.now()}-${Math.random()}`, 12);
  }
  return dummyHashPromise;
};

const register = async (req, res) => {
  try {
    const { username, password, securityQuestions: sqRaw } = req.body;
    // Stored exactly as entered (trim + lowercase; dots/plus preserved).
    const email = normalizeEmailAddress(req.body.email);

    // Security questions are deprecated (recovery is by emailed reset
    // code now): they are optional at registration. Old app versions
    // still send them — validate and store those as before so nothing
    // breaks — but new clients may omit them entirely.
    const chosen = Array.isArray(sqRaw) ? sqRaw.slice(0, 2) : [];
    if (chosen.length === 1) {
      return res.status(400).json({ error: "Please choose two different questions." });
    }
    for (const q of chosen) {
      if (typeof q.questionIndex !== "number" || q.questionIndex < 0 || q.questionIndex >= SECURITY_QUESTIONS.length) {
        return res.status(400).json({ error: "Invalid security question selection." });
      }
      if (!q.answer || typeof q.answer !== "string" || q.answer.trim().length < MIN_SECURITY_ANSWER_LENGTH) {
        return res.status(400).json({ error: `Each security answer must be at least ${MIN_SECURITY_ANSWER_LENGTH} characters.` });
      }
    }
    if (new Set(chosen.map((q) => q.questionIndex)).size !== chosen.length) {
      return res.status(400).json({ error: "Please choose two different security questions." });
    }

    const existingUser = await User.findOne({
      $or: [{ email }, { username }],
    });

    if (existingUser) {
      if (existingUser.email === email) {
        return res.status(400).json({ error: "Email already registered" });
      }
      return res.status(400).json({ error: "Username already taken" });
    }

    const [hashed, hashedQuestions] = await Promise.all([
      bcrypt.hash(password, 12),
      Promise.all(
        chosen.map(async (q) => ({
          questionIndex: q.questionIndex,
          answerHash: await bcrypt.hash(normaliseAnswer(q.answer), 12),
        }))
      ),
    ]);

    const newUser = new User({
      username,
      email,
      password: hashed,
      securityQuestions: hashedQuestions,
      hasSecurityQuestions: hashedQuestions.length >= 2,
    });
    await newUser.save();

    const tokens = await issueTokens(newUser._id);
    setAuthCookies(res, tokens);

    res.status(201).json({
      message: "User registered successfully",
      accessToken: tokens.accessToken,
      // Capacitor only: refresh token for native secure storage (WebView
      // cookies are unreliable cross-site). Web response is unchanged.
      ...refreshTokenBodyField(req, tokens),
      user: {
        id: newUser._id,
        username: newUser.username,
        email: newUser.email,
        isAdmin: newUser.isAdmin,
      },
    });
  } catch (error) {
    console.error("Registration error:", error);
    res.status(500).json({ error: "Registration failed" });
  }
};

const MAX_LOGIN_ATTEMPTS = 5;
const LOCK_TIME_MS = 15 * 60 * 1000; // 15 minutes

const login = async (req, res) => {
  try {
    const plainPassword = req.body.password;
    // Exact match first; Gmail dot/plus variants fall back to the
    // legacy dotless-stored account (see utils/emailAddress.js).
    const user = await findUserByEmail(User, req.body.email);

    if (!user) {
      // Spend the same bcrypt time as a real comparison (enumeration defence).
      await bcrypt.compare(String(plainPassword || ""), await getDummyPasswordHash()).catch(() => false);
      return res.status(400).json({ error: "Invalid email or password" });
    }

    // Check account lock
    if (user.lockUntil && user.lockUntil > Date.now()) {
      const remainingMs = user.lockUntil - Date.now();
      const remainingMins = Math.ceil(remainingMs / 60000);
      return res.status(423).json({
        error: `Account temporarily locked. Try again in ${remainingMins} minute${remainingMins !== 1 ? "s" : ""}.`,
      });
    }

    if (!user.password) {
      return res.status(400).json({
        error: "This account uses Google sign-in. Please continue with Google, or use Forgot password to set a password.",
      });
    }
    const match = await bcrypt.compare(plainPassword, user.password);
    if (!match) {
      // Atomic increment: parallel guesses cannot race the counter.
      const updated = await User.findOneAndUpdate(
        { _id: user._id },
        { $inc: { loginAttempts: 1 } },
        { new: true },
      );
      const attempts = updated?.loginAttempts || MAX_LOGIN_ATTEMPTS;
      if (attempts >= MAX_LOGIN_ATTEMPTS) {
        await User.updateOne({ _id: user._id }, { $set: { lockUntil: new Date(Date.now() + LOCK_TIME_MS) } });
        return res.status(423).json({
          error: "Too many failed attempts. Account locked for 15 minutes.",
        });
      }
      const remaining = MAX_LOGIN_ATTEMPTS - attempts;
      return res.status(400).json({
        error: `Invalid email or password. ${remaining} attempt${remaining !== 1 ? "s" : ""} remaining.`,
      });
    }

    // Successful login — reset lockout
    if (user.loginAttempts > 0 || user.lockUntil) {
      user.loginAttempts = 0;
      user.lockUntil = null;
      await user.save();
    }

    const tokens = await issueTokens(user._id);
    setAuthCookies(res, tokens);

    res.json({
      accessToken: tokens.accessToken,
      // Capacitor only: refresh token for native secure storage (WebView
      // cookies are unreliable cross-site). Web response is unchanged.
      ...refreshTokenBodyField(req, tokens),
      user: {
        id: user._id,
        username: user.username,
        email: user.email,
        isAdmin: user.isAdmin,
      },
    });
  } catch (error) {
    console.error("Login error:", error);
    res.status(500).json({ error: "Internal server error" });
  }
};

const logout = async (req, res) => {
  // Revoke server-side so the refresh token can't be replayed after logout
  try {
    await revokeRefreshToken(req.cookies?.refreshToken);
    // Capacitor clients may hold the refresh token only in native storage
    // (no cookie) — revoke that copy too so logout really ends the session.
    if (isCapacitorClient(req) && typeof req.body?.refreshToken === "string") {
      await revokeRefreshToken(req.body.refreshToken);
    }
  } catch (err) {
    console.error("Logout revoke error:", err.message);
  }
  clearAuthCookies(res);
  res.json({ message: "Logged out successfully" });
};

const getProfile = (req, res) => {
  res.json(req.user);
};

// ── Account deletion (Google Play / DPDP self-service deletion) ─────────────
// DELETE /api/auth/account — authenticated, current password required.
//
// The User document is NOT hard-deleted. Orders require a userId (unless they
// are guest orders) and admin order/return views plus public reviews/Q&A
// populate the user's username/email, so removing the document would leave
// dangling references and break invoice/order history that must be retained
// for tax and accounting. Instead the document becomes an anonymised
// tombstone: every personal field is scrubbed, the password is replaced with
// a hash of random bytes nobody knows, all sessions are revoked, and
// deletedAt is stamped (protect rejects tombstones outright). Personal data
// held in other collections is deleted; Q&A display names/emails are
// anonymised (reviews store no name/email — they populate the tombstone's
// "Deleted user"). Orders and return requests are retained against the
// tombstone for legal/tax reasons, as the deletion page explains.
const SUPPORT_EMAIL = "infinitycraftspacejsag@gmail.com";

const deleteAccount = async (req, res) => {
  try {
    const password = req.body?.password;

    const user = await User.findById(req.user._id);
    if (!user || user.deletedAt) {
      return res.status(404).json({ error: "Account not found" });
    }

    // Never let a staff/admin account delete itself through the customer
    // flow — that could lock the shop out of its own admin.
    if (user.isAdmin || ["staff", "admin", "superadmin"].includes(user.role)) {
      return res.status(400).json({
        error: `Staff and admin accounts can't be deleted here. Please contact support at ${SUPPORT_EMAIL}.`,
      });
    }

    if (user.password) {
      if (typeof password !== "string" || !password) {
        return res.status(400).json({
          error: "Please enter your current password to delete your account.",
        });
      }
      const match = await bcrypt.compare(password, user.password);
      if (!match) {
      return res.status(400).json({
          error: "Incorrect password. Your account has not been deleted.",
        });
      }
    } else if (req.body?.confirmDelete !== true) {
      // Google-only accounts have no password; the authenticated session
      // plus an explicit confirmation is the proof. Frontend must send
      // confirmDelete only after the user types/confirms in the UI.
      return res.status(400).json({
        error: "Please confirm account deletion to continue.",
      });
    }

    const userId = user._id;
    const email = user.email;
    // Related rows may hold a Gmail dot/plus variant of the stored
    // address (e.g. subscribed with dots, account stored dotless).
    const canonical = gmailCanonical(email);
    const emailVariants = [...new Set([normalizeEmailAddress(email), canonical].filter(Boolean))];

    // Delete/anonymise personal data in other collections first, and only
    // tombstone the user last: if anything fails part-way, the customer can
    // simply retry with the same password.
    await Promise.all([
      Cart.deleteMany({ userId: String(userId) }),
      PushToken.deleteMany({ user: userId }),
      AbandonedCart.deleteMany({ user: userId }),
      StockAlert.deleteMany({
        $or: [{ userId }, { email: { $in: emailVariants } }],
      }),
      NewsletterSubscriber.deleteMany({ email: { $in: emailVariants } }),
      ChatLog.deleteMany({ userId }),
      // Q&A stores a denormalised display name + email on the question and a
      // display name on each answer.
      QnA.updateMany(
        { user: userId },
        { $set: { userName: "Deleted user" }, $unset: { userEmail: "" } },
      ),
      QnA.updateMany(
        { "answers.user": userId },
        { $set: { "answers.$[a].userName": "Deleted user" } },
        { arrayFilters: [{ "a.user": userId }] },
      ),
      Review.updateMany(
        { helpfulVoters: userId },
        { $pull: { helpfulVoters: userId } },
      ),
    ]);

    const unusablePasswordHash = await bcrypt.hash(
      crypto.randomBytes(32).toString("hex"),
      12,
    );

    // updateOne deliberately bypasses the pre-save hook: that hook would
    // regenerate a referralCode for a tombstone. role/isAdmin are therefore
    // set explicitly here instead of relying on the hook to sync them.
    // passwordChangedAt + empty refreshTokens revoke every existing session.
    await User.updateOne(
      { _id: userId },
      {
        $set: {
          username: "Deleted user",
          email: `deleted+${userId}@deleted.invalid`,
          password: unusablePasswordHash,
          isAdmin: false,
          role: "customer",
          permissions: [],
          addresses: [],
          wishlist: [],
          loginAttempts: 0,
          lockUntil: null,
          loyaltyPoints: 0,
          loyaltyTier: "bronze",
          referredBy: null,
          referralCredits: 0,
          hasSecurityQuestions: false,
          authProvider: "local",
          securityQuestions: [],
          verificationAttempts: 0,
          passwordChangedAt: new Date(),
          refreshTokens: [],
          deletedAt: new Date(),
        },
        $unset: {
          referralCode: "",
          googleId: "",
          avatar: "",
          verificationToken: "",
          verificationTokenExpiry: "",
          resetToken: "",
          resetTokenExpiry: "",
          passwordResetOtpHash: "",
          passwordResetOtpExpiry: "",
          passwordResetOtpAttempts: "",
          previousPasswordHash: "",
        },
      },
    );

    clearAuthCookies(res);
    res.json({ message: "Your account has been deleted." });
  } catch (error) {
    console.error("Account deletion error:", error);
    res.status(500).json({ error: "Account deletion failed. Please try again." });
  }
};

const getAddresses = async (req, res) => {
  try {
    const user = await User.findById(req.user._id).select("addresses");
    res.json({ addresses: user.addresses || [] });
  } catch (err) {
    console.error("Error fetching addresses", err);
    res.status(500).json({ error: "Failed to fetch addresses" });
  }
};

const addAddress = async (req, res) => {
  try {
    const { label, street, city, state, zipCode, country, phone, isDefault } =
      req.body;

    const user = await User.findById(req.user._id);
    if (isDefault) {
      user.addresses.forEach((a) => { a.isDefault = false; });
    }
    user.addresses.unshift({ label, street, city, state, zipCode, country, phone, isDefault: !!isDefault });
    if (user.addresses.length > 20) user.addresses = user.addresses.slice(0, 20);
    await user.save();
    res.status(201).json({ addresses: user.addresses });
  } catch (err) {
    console.error("Error saving address", err);
    res.status(500).json({ error: "Failed to save address" });
  }
};

const deleteAddress = async (req, res) => {
  try {
    const { addressId } = req.params;
    const user = await User.findById(req.user._id);
    user.addresses = user.addresses.filter(
      (a) => String(a._id) !== String(addressId),
    );
    await user.save();
    res.json({ addresses: user.addresses });
  } catch (err) {
    console.error("Error deleting address", err);
    res.status(500).json({ error: "Failed to delete address" });
  }
};

const updateAddress = async (req, res) => {
  try {
    const { addressId } = req.params;
    const { label, street, city, state, zipCode, country, phone, isDefault } =
      req.body;
    const user = await User.findById(req.user._id);
    const addr = user.addresses.id(addressId);
    if (!addr) return res.status(404).json({ error: "Address not found" });

    addr.label = label ?? addr.label;
    addr.street = street ?? addr.street;
    addr.city = city ?? addr.city;
    addr.state = state ?? addr.state;
    addr.zipCode = zipCode ?? addr.zipCode;
    addr.country = country ?? addr.country;
    addr.phone = phone ?? addr.phone;
    if (typeof isDefault !== "undefined" && isDefault) {
      user.addresses.forEach((a) => { a.isDefault = false; });
      addr.isDefault = true;
    } else if (typeof isDefault !== "undefined") {
      addr.isDefault = !!isDefault;
    }

    await user.save();
    res.json({ addresses: user.addresses });
  } catch (err) {
    console.error("Error updating address", err);
    res.status(500).json({ error: "Failed to update address" });
  }
};

const setDefaultAddress = async (req, res) => {
  try {
    const { addressId } = req.params;
    const user = await User.findById(req.user._id);
    const addr = user.addresses.id(addressId);
    if (!addr) return res.status(404).json({ error: "Address not found" });
    user.addresses.forEach((a) => { a.isDefault = false; });
    addr.isDefault = true;
    await user.save();
    res.json({ addresses: user.addresses });
  } catch (err) {
    console.error("Error setting default address", err);
    res.status(500).json({ error: "Failed to set default address" });
  }
};

const getWishlist = async (req, res) => {
  try {
    const user = await User.findById(req.user._id).populate({
      path: "wishlist",
      model: "Product",
    });
    res.json({ wishlist: user.wishlist || [] });
  } catch (err) {
    console.error("Error fetching wishlist", err);
    res.status(500).json({ error: "Failed to fetch wishlist" });
  }
};

const addToWishlist = async (req, res) => {
  try {
    const { productId } = req.body;
    if (!productId) return res.status(400).json({ error: "productId required" });

    // Slug or ObjectId; store the real ObjectId
    const product = await resolveProduct(productId);
    if (!product) return res.status(404).json({ error: "Product not found" });

    const user = await User.findById(req.user._id);
    if (!user.wishlist.some((id) => String(id) === String(product._id))) {
      user.wishlist.push(product._id);
      await user.save();
    }
    const populated = await User.findById(req.user._id).populate({
      path: "wishlist",
      model: "Product",
    });
    res.status(201).json({ wishlist: populated.wishlist });
  } catch (err) {
    console.error("Error adding to wishlist", err);
    res.status(500).json({ error: "Failed to add to wishlist" });
  }
};

const removeFromWishlist = async (req, res) => {
  try {
    const { productId } = req.params;
    // Resolve slug to ObjectId when possible; unknown refs just no-op
    const product = await resolveProduct(productId);
    const targetId = product ? String(product._id) : String(productId);
    const user = await User.findById(req.user._id);
    user.wishlist = user.wishlist.filter(
      (id) => String(id) !== targetId,
    );
    await user.save();
    const populated = await User.findById(req.user._id).populate({
      path: "wishlist",
      model: "Product",
    });
    res.json({ wishlist: populated.wishlist });
  } catch (err) {
    console.error("Error removing from wishlist", err);
    res.status(500).json({ error: "Failed to remove from wishlist" });
  }
};

module.exports = {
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
};
