const multer = require('multer');
const path = require('path');
const fs = require('fs');
const { uploadToR2, getObjectFromR2, isR2Configured } = require('../utils/r2Storage');

// Setup multer memory storage for in-memory buffer handling
const storage = multer.memoryStorage();

const fileFilter = (req, file, cb) => {
  // SVG intentionally excluded to prevent stored XSS
  const allowedTypes = ['image/jpeg', 'image/png', 'image/webp', 'image/gif'];
  if (allowedTypes.includes(file.mimetype)) {
    cb(null, true);
  } else {
    cb(new Error('Only safe raster image files (JPEG, PNG, WEBP, GIF) are allowed'), false);
  }
};

const SAFE_FOLDER_REGEX = /^[a-zA-Z0-9_-]{1,32}$/;

function sanitizeMediaKey(rawKey) {
  const normalized = String(rawKey || '').replace(/\\/g, '/').replace(/^\/+/, '');
  if (!normalized || normalized.includes('\0') || normalized.includes('..')) {
    return null;
  }
  // Allow only safe alphanumeric/dash/underscore/dot/slash media keys
  if (!/^[a-zA-Z0-9._/-]+$/.test(normalized)) {
    return null;
  }
  return normalized;
}

const upload = multer({
  storage,
  limits: {
    fileSize: 10 * 1024 * 1024, // 10MB max
  },
  fileFilter,
});

// Handler for single image upload
async function uploadImageHandler(req, res) {
  try {
    const file = req.file;
    if (!file) {
      return res.status(400).json({
        success: false,
        message: 'No image file uploaded. Please upload a file with field name "file" or "image".',
      });
    }

    const rawFolder = String(req.body.folder || req.query.folder || 'general').trim();
    const folder = SAFE_FOLDER_REGEX.test(rawFolder) ? rawFolder : 'general';

    // Construct server base URL for public/proxy links
    const protocol = req.protocol;
    const host = req.get('host');
    const hostBaseUrl = `${protocol}://${host}`;

    const result = await uploadToR2({
      buffer: file.buffer,
      originalname: file.originalname,
      mimetype: file.mimetype,
      folder,
      hostBaseUrl,
    });

    return res.status(200).json({
      success: true,
      message: 'Image uploaded successfully to Cloudflare R2',
      url: result.url,
      key: result.key,
      storage: result.storage,
    });
  } catch (err) {
    console.error('Error during image upload:', err);
    return res.status(500).json({
      success: false,
      message: err.message || 'Image upload failed',
    });
  }
}

// Handler for publicly streaming R2 media (handles keys like 'logos/123-abc.png')
async function streamR2MediaHandler(req, res) {
  try {
    let rawKey = '';
    if (Array.isArray(req.params.key)) {
      rawKey = req.params.key.join('/');
    } else if (req.params.key) {
      rawKey = req.params.key;
    } else if (req.params[0]) {
      rawKey = req.params[0];
    }

    const safeKey = sanitizeMediaKey(rawKey);
    if (!safeKey) {
      return res.status(400).send('Invalid media key');
    }

    res.setHeader('X-Content-Type-Options', 'nosniff');

    if (isR2Configured()) {
      try {
        const s3Response = await getObjectFromR2(safeKey);
        if (!s3Response || !s3Response.Body) {
          return res.status(404).send('Image not found in R2');
        }

        if (s3Response.ContentType) {
          res.setHeader('Content-Type', s3Response.ContentType);
        }
        if (s3Response.ContentLength) {
          res.setHeader('Content-Length', s3Response.ContentLength);
        }
        res.setHeader('Cache-Control', 'public, max-age=31536000, immutable');

        return s3Response.Body.pipe(res);
      } catch (r2Err) {
        if (r2Err.name === 'NoSuchKey' || r2Err.$metadata?.httpStatusCode === 404) {
          return res.status(404).send('Image not found in R2');
        }
        throw r2Err;
      }
    }

    // Fallback: strictly jailed to public/uploads (blocks path traversal like ../../.env)
    const uploadsRoot = path.resolve(__dirname, '..', 'public', 'uploads');
    const localPath = path.resolve(uploadsRoot, safeKey);
    if (!localPath.startsWith(uploadsRoot + path.sep)) {
      return res.status(403).send('Access denied');
    }
    if (fs.existsSync(localPath) && fs.statSync(localPath).isFile()) {
      return res.sendFile(localPath);
    }

    return res.status(404).send('Media not found');
  } catch (err) {
    console.error('Error streaming R2 media:', err);
    return res.status(500).send('Error loading media');
  }
}

// Handler for checking R2 storage configuration status (Admin-only, no bucket details leaked)
async function getStorageStatusHandler(req, res) {
  if (!req.user?.isAdmin && !req.user?.isSuperAdmin) {
    return res.status(403).json({ success: false, message: 'Admin access required' });
  }
  return res.status(200).json({
    success: true,
    r2Configured: isR2Configured(),
  });
}

module.exports = {
  upload,
  uploadImageHandler,
  streamR2MediaHandler,
  getStorageStatusHandler,
};
