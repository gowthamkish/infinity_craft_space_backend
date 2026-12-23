const Product = require("../models/Product");
const { deleteMultipleImages } = require("../config/cloudinary");
const {
  getRecommendationsByProductId,
  getPopularProducts,
  getTrendingProducts,
  getPersonalizedRecommendations,
  getBoughtTogether,
} = require("../utils/recommendations");

const listCache = require("../utils/productListCache");
const { parseProductListQuery } = require("../utils/productListQuery");

// Public catalogue reads are identical for every visitor, so browsers (and any
// CDN in front of Render) may reuse them briefly instead of re-hitting the API
// on every navigation. stale-while-revalidate keeps repeat clicks instant
// while the browser refreshes in the background. The window is short because
// stock/price edits are not pushed to HTTP caches the way the in-memory list
// cache is cleared on writes.
const PUBLIC_CACHE = "public, max-age=30, stale-while-revalidate=120";

// Fields no list consumer reads (storefront cards, home sections, admin table
// and the admin edit form seeded from the list row were all checked). The
// detail endpoint still returns them. `description`/`images` stay: the admin
// table/edit form use them.
const LIST_EXCLUDE =
  "-variants -variantTypes -hasVariants -relatedProducts -tags " +
  "-seoTitle -seoDescription -seoKeywords -bulkDiscounts";

const getAllProducts = async (req, res) => {
  try {
    // Filters (incl. customizable), allow-listed sort and the cache key are
    // parsed in one place so the storefront can filter server-side.
    const { filter, sort, pageNum, limitNum, cacheKey } =
      parseProductListQuery(req.query);
    const cached = cacheKey && listCache.get(cacheKey);
    if (cached) return res.set("Cache-Control", PUBLIC_CACHE).type("json").send(cached);
    const cacheVersion = listCache.version();

    const [products, total] = await Promise.all([
      Product.find(filter)
        .select(LIST_EXCLUDE)
        .sort(sort)
        .skip((pageNum - 1) * limitNum)
        .limit(limitNum)
        .lean(),
      Product.countDocuments(filter),
    ]);

    const body = JSON.stringify({
      success: true,
      count: products.length,
      total,
      page: pageNum,
      pages: Math.ceil(total / limitNum),
      products,
    });
    if (cacheKey) listCache.set(cacheKey, body, cacheVersion);
    res.set("Cache-Control", PUBLIC_CACHE).type("json").send(body);
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

const getProduct = async (req, res) => {
  try {
    // Accept either the ObjectId or the SEO slug (canonical URLs use the slug)
    const { id } = req.params;
    const product = require("mongoose").Types.ObjectId.isValid(id)
      ? await Product.findById(id).lean()
      : await Product.findOne({ slug: id }).lean();
    // Deactivated products are gone for customers (404, same as missing);
    // admins may still open them, e.g. to edit/reactivate.
    if (!product || (product.isActive === false && !req.user?.isAdmin)) {
      return res.status(404).json({ success: false, error: "Product not found" });
    }
    // Only the guest view of an active product is publicly cacheable. An
    // admin opening a deactivated product must never have that response
    // stored by a shared/browser cache and replayed to customers, and
    // signed-in requests keep today's always-fresh behaviour (live stock).
    if (!req.user && product.isActive !== false) {
      res.set("Cache-Control", PUBLIC_CACHE);
    } else if (product.isActive === false) {
      res.set("Cache-Control", "private, no-store");
    }
    res.json({ success: true, product });
  } catch (err) {
    res.status(500).json({ success: false, error: err.message });
  }
};

const deleteProduct = async (req, res) => {
  try {
    const product = await Product.findById(req.params.id);
    if (!product) {
      return res.status(404).json({ success: false, error: "Product not found" });
    }

    const imagesToDelete = [];
    if (product.images && product.images.length > 0) {
      imagesToDelete.push(...product.images.map((img) => img.publicId).filter(Boolean));
    }
    if (product.image?.publicId && !imagesToDelete.includes(product.image.publicId)) {
      imagesToDelete.push(product.image.publicId);
    }

    if (imagesToDelete.length > 0) {
      try {
        await deleteMultipleImages(imagesToDelete);
      } catch (imageError) {
        console.error("Failed to delete images from Cloudinary:", imageError);
      }
    }

    await Product.findByIdAndUpdate(req.params.id, { isActive: false });
    res.json({ success: true, message: "Product deactivated successfully" });
  } catch (err) {
    console.error("Product deletion error:", err);
    res.status(500).json({ success: false, error: err.message });
  }
};

const checkStock = async (req, res) => {
  try {
    const { items } = req.body;
    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, error: "Items array is required" });
    }

    // Batch-fetch all products in one query
    const productIds = items.map((i) => i.productId).filter(Boolean);
    const dbProducts = await Product.find({ _id: { $in: productIds } })
      .select("name stock trackInventory lowStockThreshold")
      .lean();
    const productMap = Object.fromEntries(dbProducts.map((p) => [String(p._id), p]));

    const stockStatus = [];
    let allAvailable = true;

    for (const item of items) {
      const product = productMap[String(item.productId)];
      if (!product) {
        stockStatus.push({ productId: item.productId, available: false, error: "Product not found" });
        allAvailable = false;
        continue;
      }

      const isAvailable   = !product.trackInventory || product.stock >= item.quantity;
      const isLowStock    = product.trackInventory && product.stock <= product.lowStockThreshold && product.stock > 0;
      const isOutOfStock  = product.trackInventory && product.stock <= 0;

      stockStatus.push({
        productId:         item.productId,
        name:              product.name,
        requestedQuantity: item.quantity,
        availableStock:    product.trackInventory ? product.stock : null,
        trackInventory:    product.trackInventory,
        available:         isAvailable,
        isLowStock,
        isOutOfStock,
        lowStockThreshold: product.lowStockThreshold,
      });

      if (!isAvailable) allAvailable = false;
    }

    res.json({ success: true, allAvailable, items: stockStatus });
  } catch (err) {
    console.error("Stock check error:", err);
    res.status(500).json({ success: false, error: err.message });
  }
};

const updateStock = async (req, res) => {
  try {
    const { items } = req.body;
    if (!items || !Array.isArray(items) || items.length === 0) {
      return res.status(400).json({ success: false, error: "Items array is required" });
    }

    // Batch-fetch all products in one query
    const productIds = items.map((i) => i.productId).filter(Boolean);
    const dbProducts = await Product.find({ _id: { $in: productIds } })
      .select("name stock trackInventory lowStockThreshold")
      .lean();
    const productMap = Object.fromEntries(dbProducts.map((p) => [String(p._id), p]));

    const results = [];
    const bulkOps = [];

    for (const item of items) {
      const product = productMap[String(item.productId)];
      if (!product) {
        results.push({ productId: item.productId, success: false, error: "Product not found" });
        continue;
      }

      if (product.trackInventory) {
        const newStock = Math.max(0, product.stock - item.quantity);
        // Collect update for bulk execution
        bulkOps.push({
          updateOne: {
            filter: { _id: product._id },
            update: { $set: { stock: newStock, updatedAt: new Date() } },
          },
        });
        results.push({
          productId:       item.productId,
          name:            product.name,
          previousStock:   product.stock,
          quantityDeducted: item.quantity,
          newStock,
          success:         true,
        });
      } else {
        results.push({
          productId: item.productId,
          name:      product.name,
          success:   true,
          message:   "Inventory tracking disabled for this product",
        });
      }
    }

    // Single round-trip for all stock updates
    if (bulkOps.length) await Product.bulkWrite(bulkOps);

    res.json({ success: true, results });
  } catch (err) {
    console.error("Stock update error:", err);
    res.status(500).json({ success: false, error: err.message });
  }
};

const getRecommendations = async (req, res) => {
  try {
    const { id } = req.params;
    const limit = Math.min(parseInt(req.query.limit) || 6, 20);
    const product = await Product.findById(id).select("_id").lean();
    if (!product) {
      return res.status(404).json({ success: false, error: "Product not found" });
    }
    const recommendations = await getRecommendationsByProductId(id, limit);
    res.set("Cache-Control", PUBLIC_CACHE);
    res.json({ success: true, count: recommendations.length, data: recommendations });
  } catch (err) {
    console.error("Error fetching recommendations:", err);
    res.status(500).json({ success: false, error: err.message });
  }
};

const getPopular = async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 6, 20);
    const minRating = parseFloat(req.query.minRating) || 3.5;
    const products = await getPopularProducts(limit, minRating);
    res.set("Cache-Control", PUBLIC_CACHE);
    res.json({ success: true, count: products.length, data: products });
  } catch (err) {
    console.error("Error fetching popular products:", err);
    res.status(500).json({ success: false, error: err.message });
  }
};

const getTrending = async (req, res) => {
  try {
    const limit = Math.min(parseInt(req.query.limit) || 6, 20);
    const days = parseInt(req.query.days) || 30;
    const products = await getTrendingProducts(limit, days);
    res.set("Cache-Control", PUBLIC_CACHE);
    res.json({ success: true, count: products.length, data: products });
  } catch (err) {
    console.error("Error fetching trending products:", err);
    res.status(500).json({ success: false, error: err.message });
  }
};

const getBoughtTogetherProducts = async (req, res) => {
  try {
    const { id } = req.params;
    const limit = Math.min(parseInt(req.query.limit) || 5, 15);
    const product = await Product.findById(id).select("_id").lean();
    if (!product) {
      return res.status(404).json({ success: false, error: "Product not found" });
    }
    const products = await getBoughtTogether(id, limit);
    res.set("Cache-Control", PUBLIC_CACHE);
    res.json({ success: true, count: products.length, data: products });
  } catch (err) {
    console.error("Error fetching bought together products:", err);
    res.status(500).json({ success: false, error: err.message });
  }
};

const getPersonalized = async (req, res) => {
  try {
    const userId = req.user.id;
    const limit = Math.min(parseInt(req.query.limit) || 6, 20);
    const products = await getPersonalizedRecommendations(userId, limit);
    res.json({ success: true, count: products.length, products });
  } catch (err) {
    console.error("Error fetching personalized recommendations:", err);
    res.status(500).json({ success: false, error: err.message });
  }
};

module.exports = {
  getAllProducts,
  getProduct,
  deleteProduct,
  checkStock,
  updateStock,
  getRecommendations,
  getPopular,
  getTrending,
  getBoughtTogetherProducts,
  getPersonalized,
};
