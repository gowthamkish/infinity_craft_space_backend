const cloudinary = require('cloudinary').v2;
const { CloudinaryStorage } = require('multer-storage-cloudinary');
const multer = require('multer');

// Configure Cloudinary
cloudinary.config({
  cloud_name: process.env.CLOUDINARY_CLOUD_NAME,
  api_key: process.env.CLOUDINARY_API_KEY,
  api_secret: process.env.CLOUDINARY_API_SECRET,
});

// Configure Cloudinary storage for multer
const storage = new CloudinaryStorage({
  cloudinary: cloudinary,
  params: {
    folder: 'infinity_craft_products', // Folder in Cloudinary
    allowed_formats: ['jpg', 'jpeg', 'png', 'gif', 'webp'], // Allowed formats
    transformation: [
      { width: 800, height: 600, crop: 'limit' }, // Resize images
      { quality: 'auto' } // Auto optimize quality
    ]
  }
});

// Create multer upload middleware
const upload = multer({
  storage: storage,
  limits: {
    fileSize: 10 * 1024 * 1024, // 10MB limit per file
    files: 10 // Maximum 10 files
  },
  fileFilter: (_req, file, cb) => {
    const allowed = ["image/jpeg", "image/png", "image/webp", "image/gif"];
    if (allowed.includes(file.mimetype)) {
      cb(null, true);
    } else {
      cb(new Error(`Unsupported file type: ${file.mimetype}. Allowed: JPEG, PNG, WebP, GIF.`), false);
    }
  }
});

const MAX_BASE64_IMAGE_BYTES = 10 * 1024 * 1024; // matches the admin UI's 10 MB/file cap
const ALLOWED_IMAGE_MIME = ["image/jpeg", "image/png", "image/webp", "image/gif"];

/**
 * Validate a base64 image (data URL or plain base64, assumed JPEG for the
 * legacy plain form). Returns { dataUrl, mime, bytes } or throws with a
 * customer-safe message. Decoded size is estimated from the base64 length
 * so we never allocate the decoded buffer just to measure it.
 */
function validateBase64Image(input) {
  if (typeof input !== "string" || input.length < 100) {
    throw new Error("Invalid image data");
  }
  let mime = "image/jpeg";
  let payload = input.trim();
  const match = payload.match(/^data:([^;,]+);base64,(.*)$/s);
  if (match) {
    mime = match[1].toLowerCase();
    payload = match[2].replace(/\s/g, "");
    if (!ALLOWED_IMAGE_MIME.includes(mime)) {
      throw new Error(`Unsupported image type: ${mime}. Allowed: JPEG, PNG, WebP, GIF.`);
    }
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(payload)) {
    throw new Error("Invalid image data");
  }
  const padding = payload.endsWith("==") ? 2 : payload.endsWith("=") ? 1 : 0;
  const bytes = Math.floor((payload.length * 3) / 4) - padding;
  // Magic-byte check: decoded header must match the claimed image type.
  const head = Buffer.from(payload.slice(0, 24), 'base64');
  const magicOk =
    (mime === 'image/jpeg' && head[0] === 0xff && head[1] === 0xd8) ||
    (mime === 'image/png' && head.subarray(0, 4).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47]))) ||
    (mime === 'image/gif' && head.subarray(0, 3).toString() === 'GIF') ||
    (mime === 'image/webp' && head.subarray(0, 4).toString() === 'RIFF' && head.subarray(8, 12).toString() === 'WEBP');
  if (!magicOk) throw new Error('Image data does not match its file type.');
  if (bytes > MAX_BASE64_IMAGE_BYTES) {
    throw new Error("Image is too large. Maximum size is 10 MB per image.");
  }
  return { dataUrl: `data:${mime};base64,${payload}`, mime, bytes };
}

// Upload multiple images from base64 array
const uploadMultipleBase64Images = async (imageArray, options = {}) => {
  if (!Array.isArray(imageArray) || imageArray.length > 10) {
    throw new Error("A maximum of 10 images can be uploaded at once");
  }
  try {
    const uploadPromises = imageArray.map(async (imageData, index) => {
      const { dataUrl: base64Data } = validateBase64Image(imageData.base64 || imageData.data || imageData);
      
      const uploadOptions = {
        folder: 'infinity_craft_products',
        public_id: `product_${Date.now()}_${index}`,
        transformation: [
          { width: 800, height: 600, crop: 'limit' },
          { quality: 'auto' }
        ],
        ...options
      };

      const result = await cloudinary.uploader.upload(base64Data, uploadOptions);

      return {
        url: result.secure_url,
        publicId: result.public_id,
        originalName: imageData.originalName || imageData.filename || `image_${index + 1}.jpg`,
        isPrimary: index === 0, // First image is primary
        width: result.width,
        height: result.height,
        format: result.format,
        bytes: result.bytes,
        uploadedAt: new Date()
      };
    });

    return await Promise.all(uploadPromises);
  } catch (error) {
    console.error('Multiple images upload error:', error);
    throw new Error(`Multiple images upload failed: ${error.message}`);
  }
};

// Delete multiple images from Cloudinary
const deleteMultipleImages = async (publicIds) => {
  try {
    const deletePromises = publicIds.map(publicId => cloudinary.uploader.destroy(publicId));
    return await Promise.all(deletePromises);
  } catch (error) {
    throw new Error(`Multiple images delete failed: ${error.message}`);
  }
};

// Upload image from base64 string
const uploadBase64Image = async (base64String, options = {}) => {
  try {
    const { dataUrl: base64Data } = validateBase64Image(base64String);
    
    const uploadOptions = {
      folder: 'infinity_craft_products',
      transformation: [
        { width: 800, height: 600, crop: 'limit' },
        { quality: 'auto' }
      ],
      ...options
    };

    const result = await cloudinary.uploader.upload(base64Data, uploadOptions);

    return {
      url: result.secure_url,
      publicId: result.public_id,
      width: result.width,
      height: result.height,
      format: result.format,
      bytes: result.bytes,
      createdAt: result.created_at
    };
  } catch (error) {
    console.error('Cloudinary upload error:', error);
    throw new Error(`Cloudinary upload failed: ${error.message}`);
  }
};

// Delete image from Cloudinary
const deleteImage = async (publicId) => {
  try {
    const result = await cloudinary.uploader.destroy(publicId);
    return result;
  } catch (error) {
    throw new Error(`Cloudinary delete failed: ${error.message}`);
  }
};

module.exports = {
  cloudinary,
  upload,
  uploadBase64Image,
  uploadMultipleBase64Images,
  deleteImage,
  deleteMultipleImages,
  validateBase64Image,
  MAX_BASE64_IMAGE_BYTES
};