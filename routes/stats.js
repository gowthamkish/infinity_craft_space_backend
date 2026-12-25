const router = require("express").Router();
const { getPublicStats } = require("../controllers/statsController");

// Public home-page stats (product count, real average rating, testimonials)
router.get("/public", getPublicStats);

module.exports = router;
