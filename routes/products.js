const router = require("express").Router();
const Product = require("../models/Product");
const { sanitizeStringSizes } = require("../utils/stringSizes");
const { resolveProduct } = require("../utils/resolveProduct");
const {
  upload,
  uploadBase64Image,
  uploadMultipleBase64Images,
  deleteImage,
  deleteMultipleImages,
} = require("../config/cloudinary");
const { protect, isAdmin, optionalAuth } = require("../middlewares/authMiddleware");
const {
  productValidation,
  productUpdateValidation,
  mongoIdValidation,
} = require("../middlewares/validators");
const {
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
} = require("../controllers/productController");

router.get("/", getAllProducts);
router.get("/popular/list", getPopular);
router.get("/trending/list", getTrending);
router.get("/personalized/recommendations", protect, getPersonalized);
router.get("/:id", optionalAuth, getProduct);
router.delete("/:id", protect, isAdmin, deleteProduct);
router.post("/check-stock", checkStock);
router.post("/update-stock", protect, isAdmin, updateStock);
router.get("/:id/recommendations", getRecommendations);
router.get("/:id/bought-together", getBoughtTogetherProducts);

// Restock a product (admin only)
router.patch("/:id/restock", protect, isAdmin, async (req, res) => {
  try {
    const { quantity, note } = req.body;
    const qty = parseInt(quantity, 10);
    if (!qty || qty <= 0) {
      return res.status(400).json({ success: false, error: "Quantity must be a positive integer" });
    }

    const product = await require("../models/Product").findById(req.params.id);
    if (!product) {
      return res.status(404).json({ success: false, error: "Product not found" });
    }

    const previousStock = product.stock;
    const newStock = previousStock + qty;

    const updated = await require("../models/Product").findByIdAndUpdate(
      req.params.id,
      {
        $set: {
          stock: newStock,
          updatedAt: new Date(),
          lastEditedAt: new Date(),
          "lastEditedBy.userId": req.user._id,
          "lastEditedBy.name":   req.user.username || req.user.name || "Admin",
          "lastEditedBy.email":  req.user.email,
        },
      },
      { new: true },
    );

    console.log(`[Restock] ${updated.name}: ${previousStock} → ${newStock} (+${qty}) by ${req.user.email}${note ? ` — Note: ${note}` : ""}`);

    // If product was out of stock and now has stock, fire stock alerts (non-blocking)
    if (previousStock <= 0 && newStock > 0) {
      setImmediate(async () => {
        try {
          const StockAlert = require("../models/StockAlert");
          const { enqueueEmail } = require("../utils/emailQueue");
          const { sendStockAlertEmail } = require("../utils/emailService");

          const alerts = await StockAlert.find({
            productId: req.params.id,
            notifiedAt: null,
          }).lean();

          for (const alert of alerts) {
            enqueueEmail(() => sendStockAlertEmail(alert.email, updated));
          }
          // Mark all as notified in a single query instead of one update per subscriber
          if (alerts.length > 0) {
            await StockAlert.updateMany(
              { _id: { $in: alerts.map((a) => a._id) } },
              { $set: { notifiedAt: new Date() } },
            );
          }

          if (alerts.length > 0) {
            console.log(`[Restock] Sent back-in-stock alerts to ${alerts.length} subscriber(s) for ${updated.name}`);
          }
        } catch (alertErr) {
          console.error("[Restock] Stock alert notification failed:", alertErr.message);
        }
      });
    }

    res.json({
      success: true,
      product: updated,
      restock: { previousStock, addedQuantity: qty, newStock, note: note || null },
    });
  } catch (err) {
    console.error("Restock error:", err);
    res.status(500).json({ success: false, error: err.message });
  }
});

// Add product with multiple images (base64) - Admin only
router.post("/", protect, isAdmin, productValidation, async (req, res) => {
  try {
    const { name, description, price, images, image, category, subCategory } =
      req.body;
    if (!name || !price || !category || !subCategory) {
      return res.status(400).json({
        success: false,
        error:
          "Missing required fields: name, price, category, and subCategory are required",
      });
    }

    let imagesData = [];
    let singleImageData = null;

    // Handle multiple images upload if provided
    if (images && Array.isArray(images) && images.length > 0) {
      try {
        // Filter valid images
        const validImages = images.filter((img) => {
          return (
            img &&
            (img.base64 || img.data) &&
            (img.base64?.length > 100 || img.data?.length > 100)
          );
        });

        if (validImages.length > 0) {
          imagesData = await uploadMultipleBase64Images(validImages);
        }
      } catch (imageError) {
        console.error("Multiple images upload failed:", imageError);
        return res.status(400).json({
          success: false,
          error: `Images upload failed: ${imageError.message}`,
        });
      }
    }
    // Handle single image for backward compatibility
    else if (
      image &&
      typeof image === "object" &&
      Object.keys(image).length > 0
    ) {
      try {
        let imageToUpload = null;

        // Handle different image formats
        if (typeof image === "string") {
          imageToUpload = image;
        } else if (image.base64) {
          imageToUpload = image.base64;
        } else if (image.data) {
          imageToUpload = image.data;
        }

        if (imageToUpload && imageToUpload.length > 100) {
          const cloudinaryResult = await uploadBase64Image(imageToUpload, {
            public_id: `product_${Date.now()}`,
          });

          singleImageData = {
            url: cloudinaryResult.url,
            publicId: cloudinaryResult.publicId,
            originalName: image.originalName || image.filename || `${name}.jpg`,
            uploadedAt: new Date(),
          };

          // Also add to images array for consistency
          imagesData.push({
            ...singleImageData,
            isPrimary: true,
          });
        }
      } catch (imageError) {
        console.error("Single image upload failed:", imageError);
        return res.status(400).json({
          success: false,
          error: `Image upload failed: ${imageError.message}`,
        });
      }
    }

    // Create product
    const productData = {
      name,
      sku: String(req.body.sku || "").trim().toUpperCase() || undefined,
      description,
      price: parseFloat(price),
      compareAtPrice: req.body.compareAtPrice ? parseFloat(req.body.compareAtPrice) : null,
      category,
      subCategory,
      // Stock/Inventory fields
      stock:
        req.body.stock == null || String(req.body.stock).trim() === ""
          ? 0
          : parseInt(req.body.stock, 10),
      lowStockThreshold:
        req.body.lowStockThreshold !== undefined
          ? parseInt(req.body.lowStockThreshold)
          : 5,
      trackInventory:
        req.body.trackInventory !== undefined ? req.body.trackInventory : true,
      estimatedDelivery:
        req.body.estimatedDelivery !== undefined
          ? parseInt(req.body.estimatedDelivery)
          : 5,
      weightInGrams:
        req.body.weightInGrams !== undefined
          ? parseInt(req.body.weightInGrams)
          : 500,
      isCustomizable: req.body.isCustomizable === true || req.body.isCustomizable === "true",
      processingDaysMin: req.body.processingDaysMin !== undefined ? parseInt(req.body.processingDaysMin) : 10,
      processingDaysMax: req.body.processingDaysMax !== undefined ? parseInt(req.body.processingDaysMax) : 12,
      showColorPickerToUsers: req.body.showColorPickerToUsers === true || req.body.showColorPickerToUsers === "true",
      colors: Array.isArray(req.body.colors)
        ? req.body.colors.map((c, i) => ({
            name:           String(c.name || "").slice(0, 30),
            hex:            String(c.hex || "#000000"),
            stock:          c.stock !== undefined && c.stock !== "" ? parseInt(c.stock) : 0,
            visibleToUsers: c.visibleToUsers !== false,
            sortOrder:      c.sortOrder !== undefined ? parseInt(c.sortOrder) : i,
          }))
        : [],
      showHoopSizePicker: req.body.showHoopSizePicker === true || req.body.showHoopSizePicker === "true",
      hoopSizes: Array.isArray(req.body.hoopSizes)
        ? req.body.hoopSizes.map(Number).filter((n) => [6, 8, 10, 12].includes(n))
        : [],
      showStringSizePicker: req.body.showStringSizePicker === true || req.body.showStringSizePicker === "true",
      stringSizes: sanitizeStringSizes(req.body.stringSizes),
      createdAt: new Date(),
      updatedAt: new Date(),
    };

    // Listing cards/sorting use `price`, so keep it at the cheapest string length ("from" price)
    if (productData.stringSizes.length > 0) {
      productData.price = Math.min(...productData.stringSizes.map((s) => s.price));
    }

    // Add images data
    if (imagesData.length > 0) {
      productData.images = imagesData;

      // Keep backward compatibility - set primary image as main image
      const primaryImage =
        imagesData.find((img) => img.isPrimary) || imagesData[0];
      if (primaryImage) {
        productData.image = {
          url: primaryImage.url,
          publicId: primaryImage.publicId,
          originalName: primaryImage.originalName,
          uploadedAt: primaryImage.uploadedAt,
        };
      }
    } else if (singleImageData) {
      productData.image = singleImageData;
    }

    const product = new Product(productData);
    await product.save();

    res.status(201).json({
      success: true,
      message: "Product created successfully",
      product,
    });
  } catch (err) {
    console.error("Product creation error:", err);
    res.status(400).json({
      success: false,
      error: err.message,
    });
  }
});

// Add product with multiple file uploads (multipart/form-data) - Admin only
router.post(
  "/upload",
  protect,
  isAdmin,
  upload.array("images", 10),
  async (req, res) => {
    try {
      const { name, description, price, category, subCategory } = req.body;

      // Validate required fields
      if (!name || !price || !category || !subCategory) {
        return res.status(400).json({
          success: false,
          error:
            "Missing required fields: name, price, category, and subCategory are required",
        });
      }

      let imagesData = [];
      let singleImageData = null;

      if (req.files && req.files.length > 0) {
        imagesData = req.files.map((file, index) => ({
          url: file.path, // Cloudinary URL
          publicId: file.filename, // Cloudinary public ID
          originalName: file.originalname,
          isPrimary: index === 0, // First image is primary
          uploadedAt: new Date(),
        }));

        // Set primary image for backward compatibility
        singleImageData = {
          url: imagesData[0].url,
          publicId: imagesData[0].publicId,
          originalName: imagesData[0].originalName,
          uploadedAt: imagesData[0].uploadedAt,
        };
      }

      const productData = {
        name,
        description,
        price: parseFloat(price),
        category,
        subCategory,
        // Stock/Inventory fields
        stock:
          req.body.stock == null || String(req.body.stock).trim() === ""
            ? 0
            : parseInt(req.body.stock, 10),
        lowStockThreshold:
          req.body.lowStockThreshold !== undefined
            ? parseInt(req.body.lowStockThreshold)
            : 5,
        trackInventory:
          req.body.trackInventory !== undefined
            ? req.body.trackInventory
            : true,
        estimatedDelivery:
          req.body.estimatedDelivery !== undefined
            ? parseInt(req.body.estimatedDelivery)
            : 5,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      if (imagesData.length > 0) {
        productData.images = imagesData;
        productData.image = singleImageData; // Backward compatibility
      }

      const product = new Product(productData);
      await product.save();

      res.status(201).json({
        success: true,
        message: `Product created successfully with ${imagesData.length} image(s)`,
        product,
      });
    } catch (err) {
      console.error("Product upload error:", err);
      res.status(400).json({
        success: false,
        error: err.message,
      });
    }
  },
);

// Add single file upload route for backward compatibility - Admin only
router.post(
  "/upload-single",
  protect,
  isAdmin,
  upload.single("image"),
  async (req, res) => {
    try {
      const { name, description, price, category, subCategory } = req.body;

      // Validate required fields
      if (!name || !price || !category || !subCategory) {
        return res.status(400).json({
          success: false,
          error:
            "Missing required fields: name, price, category, and subCategory are required",
        });
      }

      let imageData = null;
      let imagesData = [];

      if (req.file) {
        imageData = {
          url: req.file.path, // Cloudinary URL
          publicId: req.file.filename, // Cloudinary public ID
          originalName: req.file.originalname,
          uploadedAt: new Date(),
        };

        // Also add to images array
        imagesData.push({
          ...imageData,
          isPrimary: true,
        });
      }

      const productData = {
        name,
        description,
        price: parseFloat(price),
        category,
        subCategory,
        image: imageData,
        images: imagesData,
        createdAt: new Date(),
        updatedAt: new Date(),
      };

      const product = new Product(productData);
      await product.save();

      res.status(201).json({
        success: true,
        message: "Product created successfully with single file upload",
        product,
      });
    } catch (err) {
      console.error("Single product upload error:", err);
      res.status(400).json({
        success: false,
        error: err.message,
      });
    }
  },
);

// Update product
router.put("/:id", protect, isAdmin, async (req, res) => {
  try {
    const {
      name,
      description,
      price,
      images,
      image,
      category,
      subCategory,
      keepExistingImages,
    } = req.body;

    const product = await Product.findById(req.params.id);
    if (!product) {
      return res.status(404).json({
        success: false,
        error: "Product not found",
      });
    }

    const updateData = {
      updatedAt: new Date(),
      lastEditedAt: new Date(),
      lastEditedBy: {
        userId: req.user._id,
        name: req.user.name || req.user.email,
        email: req.user.email,
      },
    };

    // Update basic fields
    if (name) updateData.name = name;
    if (req.body.sku !== undefined) updateData.sku = String(req.body.sku || "").trim().toUpperCase() || null;
    if (description !== undefined) updateData.description = description;
    if (price) updateData.price = parseFloat(price);
    if (req.body.compareAtPrice !== undefined)
      updateData.compareAtPrice = req.body.compareAtPrice ? parseFloat(req.body.compareAtPrice) : null;
    if (category) updateData.category = category;
    if (subCategory) updateData.subCategory = subCategory;

    // Update stock/inventory fields
    if (req.body.stock !== undefined)
      updateData.stock =
        req.body.stock == null || String(req.body.stock).trim() === ""
          ? 0
          : parseInt(req.body.stock, 10);
    if (req.body.lowStockThreshold !== undefined)
      updateData.lowStockThreshold = parseInt(req.body.lowStockThreshold);
    if (req.body.trackInventory !== undefined)
      updateData.trackInventory = req.body.trackInventory;
    if (req.body.estimatedDelivery !== undefined)
      updateData.estimatedDelivery = parseInt(req.body.estimatedDelivery);
    if (req.body.weightInGrams !== undefined)
      updateData.weightInGrams = parseInt(req.body.weightInGrams);
    if (req.body.isCustomizable !== undefined)
      updateData.isCustomizable = req.body.isCustomizable === true || req.body.isCustomizable === "true";
    if (req.body.processingDaysMin !== undefined)
      updateData.processingDaysMin = parseInt(req.body.processingDaysMin);
    if (req.body.processingDaysMax !== undefined)
      updateData.processingDaysMax = parseInt(req.body.processingDaysMax);
    if (req.body.showColorPickerToUsers !== undefined)
      updateData.showColorPickerToUsers = req.body.showColorPickerToUsers === true || req.body.showColorPickerToUsers === "true";
    if (req.body.showHoopSizePicker !== undefined)
      updateData.showHoopSizePicker = req.body.showHoopSizePicker === true || req.body.showHoopSizePicker === "true";
    if (req.body.showStringSizePicker !== undefined)
      updateData.showStringSizePicker = req.body.showStringSizePicker === true || req.body.showStringSizePicker === "true";
    if (Array.isArray(req.body.stringSizes))
      updateData.stringSizes = sanitizeStringSizes(req.body.stringSizes);
    if (updateData.stringSizes?.length > 0)
      updateData.price = Math.min(...updateData.stringSizes.map((s) => s.price));
    if (Array.isArray(req.body.hoopSizes))
      updateData.hoopSizes = req.body.hoopSizes.map(Number).filter((n) => [6, 8, 10, 12].includes(n));
    if (Array.isArray(req.body.colors))
      updateData.colors = req.body.colors.map((c, i) => ({
        name:           String(c.name || "").slice(0, 30),
        hex:            String(c.hex || "#000000"),
        stock:          c.stock !== undefined && c.stock !== "" ? parseInt(c.stock) : 0,
        visibleToUsers: c.visibleToUsers !== false,
        sortOrder:      c.sortOrder !== undefined ? parseInt(c.sortOrder) : i,
      }));

    // Admin edited the gallery: `existingImages` is the kept images in their final order
    // (removed ones are simply absent); any new uploads in `images` go after them.
    if (Array.isArray(req.body.existingImages)) {
      try {
        const imgKey = (i) => i.publicId || i.url;
        const plain = product.toObject();
        const source = plain.images?.length
          ? plain.images
          : plain.image?.url
            ? [{ ...plain.image, isPrimary: true }]
            : [];
        const kept = [];
        const keptKeys = new Set();
        for (const e of req.body.existingImages) {
          const k = imgKey(e || {});
          const match = k && !keptKeys.has(k) && source.find((s) => imgKey(s) === k);
          if (match) { kept.push(match); keptKeys.add(k); }
        }
        const removed = source.filter((s) => !keptKeys.has(imgKey(s)));

        const validImages = (Array.isArray(images) ? images : []).filter(
          (img) => img && (img.base64?.length > 100 || img.data?.length > 100),
        );
        const uploaded = validImages.length > 0 ? await uploadMultipleBase64Images(validImages) : [];

        const finalImages = [...kept, ...uploaded].map((img, idx) => ({ ...img, isPrimary: idx === 0 }));
        if (finalImages.length + 0 > 10) {
          return res.status(400).json({ success: false, error: "A product can have at most 10 images" });
        }
        updateData.images = finalImages;
        updateData.image = finalImages[0]
          ? {
              url: finalImages[0].url,
              publicId: finalImages[0].publicId,
              originalName: finalImages[0].originalName,
              uploadedAt: finalImages[0].uploadedAt,
            }
          : {};

        // Best-effort Cloudinary cleanup after the new gallery is ready
        const removedIds = removed.map((r) => r.publicId).filter(Boolean);
        if (removedIds.length > 0) {
          deleteMultipleImages(removedIds).catch((e) => console.error("Image cleanup failed:", e.message));
        }
      } catch (imageError) {
        console.error("Gallery update failed:", imageError);
        return res.status(400).json({ success: false, error: `Images update failed: ${imageError.message}` });
      }
    }
    // Handle multiple images update
    else if (images && Array.isArray(images) && images.length > 0) {
      try {
        // Delete old images if not keeping existing ones
        if (
          !keepExistingImages &&
          product.images &&
          product.images.length > 0
        ) {
          const publicIds = product.images
            .map((img) => img.publicId)
            .filter(Boolean);
          if (publicIds.length > 0) {
            await deleteMultipleImages(publicIds);
          }
        }

        // Also delete old single image for backward compatibility
        if (!keepExistingImages && product.image && product.image.publicId) {
          await deleteImage(product.image.publicId);
        }

        // Upload new images
        const validImages = images.filter((img) => {
          return (
            img &&
            (img.base64 || img.data) &&
            (img.base64?.length > 100 || img.data?.length > 100)
          );
        });

        let newImagesData = [];
        if (validImages.length > 0) {
          newImagesData = await uploadMultipleBase64Images(validImages);
        }

        // Combine with existing images if keeping them
        if (keepExistingImages && product.images) {
          updateData.images = [...product.images, ...newImagesData];
        } else {
          updateData.images = newImagesData;
        }

        // Update primary image for backward compatibility
        if (updateData.images.length > 0) {
          const primaryImage =
            updateData.images.find((img) => img.isPrimary) ||
            updateData.images[0];
          updateData.image = {
            url: primaryImage.url,
            publicId: primaryImage.publicId,
            originalName: primaryImage.originalName,
            uploadedAt: primaryImage.uploadedAt,
          };
        }
      } catch (imageError) {
        console.error("Multiple images update failed:", imageError);
        return res.status(400).json({
          success: false,
          error: `Images update failed: ${imageError.message}`,
        });
      }
    }
    // Handle single image update for backward compatibility
    else if (image) {
      try {
        // Delete old images
        if (product.images && product.images.length > 0) {
          const publicIds = product.images
            .map((img) => img.publicId)
            .filter(Boolean);
          if (publicIds.length > 0) {
            await deleteMultipleImages(publicIds);
          }
        }

        // Delete old single image
        if (product.image && product.image.publicId) {
          await deleteImage(product.image.publicId);
        }

        // Upload new single image
        let imageToUpload = null;
        if (typeof image === "string") {
          imageToUpload = image;
        } else if (image.base64) {
          imageToUpload = image.base64;
        } else if (image.data) {
          imageToUpload = image.data;
        }

        if (imageToUpload) {
          const cloudinaryResult = await uploadBase64Image(imageToUpload, {
            public_id: `product_${Date.now()}`,
          });

          const newImageData = {
            url: cloudinaryResult.url,
            publicId: cloudinaryResult.publicId,
            originalName:
              image.originalName ||
              image.filename ||
              `${name || product.name}.jpg`,
            uploadedAt: new Date(),
          };

          updateData.image = newImageData;
          updateData.images = [
            {
              ...newImageData,
              isPrimary: true,
            },
          ];
        }
      } catch (imageError) {
        console.error("Single image update failed:", imageError);
        return res.status(400).json({
          success: false,
          error: `Image update failed: ${imageError.message}`,
        });
      }
    }

    const updated = await Product.findByIdAndUpdate(req.params.id, updateData, {
      new: true,
    });

    res.json({
      success: true,
      message: "Product updated successfully",
      product: updated,
    });
  } catch (err) {
    console.error("Product update error:", err);
    res.status(400).json({
      success: false,
      error: err.message,
    });
  }
});

// ─────────────────────────────────────────────────────────────────────────────
// Stock Alert ("Notify Me") endpoints
// POST /api/products/:id/notify  — subscribe to back-in-stock alert
// DELETE /api/products/:id/notify — unsubscribe
// ─────────────────────────────────────────────────────────────────────────────
const StockAlert = require("../models/StockAlert");

router.post("/:id/notify", async (req, res) => {
  try {
    const { email } = req.body;
    if (!email || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return res.status(400).json({ success: false, error: "Valid email is required" });
    }

    // Slug or ObjectId (PDP route param is the slug)
    const product = await resolveProduct(req.params.id, {
      select: "_id trackInventory stock",
    });
    if (!product) {
      return res.status(404).json({ success: false, error: "Product not found" });
    }

    if (product.trackInventory !== false && product.stock > 0) {
      return res.status(400).json({ success: false, error: "Product is already in stock" });
    }

    await StockAlert.findOneAndUpdate(
      { productId: product._id, email: email.trim().toLowerCase() },
      {
        productId: product._id,
        email: email.trim().toLowerCase(),
        userId: req.user?._id || null,
        notifiedAt: null,
      },
      { upsert: true, new: true },
    );

    res.json({ success: true, message: "You'll be notified when this product is back in stock." });
  } catch (err) {
    if (err.code === 11000) {
      return res.json({ success: true, message: "You're already subscribed for this product." });
    }
    console.error("Stock alert error:", err);
    res.status(500).json({ success: false, error: "Failed to register alert" });
  }
});

router.delete("/:id/notify", async (req, res) => {
  try {
    const { email } = req.body;
    const product = await resolveProduct(req.params.id);
    await StockAlert.deleteOne({ productId: product ? product._id : req.params.id, email: String(email || "").trim().toLowerCase() });
    res.json({ success: true, message: "Notification cancelled." });
  } catch (err) {
    res.status(500).json({ success: false, error: "Failed to cancel alert" });
  }
});

module.exports = router;
