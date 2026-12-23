const bcrypt = require("bcryptjs");
const User = require("../models/User");
const { issueTokens, revokeRefreshToken, setAuthCookies, clearAuthCookies } = require("../middlewares/authMiddleware");
const { isCapacitorClient, refreshTokenBodyField } = require("../utils/clientPlatform");

const { SECURITY_QUESTIONS } = require("../utils/securityQuestions");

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
    const { username, email, password, securityQuestions: sqRaw } = req.body;

    // Validate security questions presence
    if (!Array.isArray(sqRaw) || sqRaw.length < 2) {
      return res.status(400).json({ error: "Two security questions are required for account recovery." });
    }

    const chosen = sqRaw.slice(0, 2);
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
      hasSecurityQuestions: true,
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
    const user = await User.findOne({ email: req.body.email });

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

    const match = await bcrypt.compare(plainPassword, user.password);
    if (!match) {
      // Increment failed attempts
      user.loginAttempts = (user.loginAttempts || 0) + 1;
      if (user.loginAttempts >= MAX_LOGIN_ATTEMPTS) {
        user.lockUntil = new Date(Date.now() + LOCK_TIME_MS);
        await user.save();
        return res.status(423).json({
          error: "Too many failed attempts. Account locked for 15 minutes.",
        });
      }
      await user.save();
      const remaining = MAX_LOGIN_ATTEMPTS - user.loginAttempts;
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

    const user = await User.findById(req.user._id);
    if (!user.wishlist.some((id) => String(id) === String(productId))) {
      user.wishlist.push(productId);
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
    const user = await User.findById(req.user._id);
    user.wishlist = user.wishlist.filter(
      (id) => String(id) !== String(productId),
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
