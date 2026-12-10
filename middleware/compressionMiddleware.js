const zlib = require('zlib');

const MIN_COMPRESS_BYTES = 1024; // Only compress responses >= 1 KB

/**
 * Lightweight Gzip / Brotli JSON & Text Response Compression Middleware
 * Uses Node.js built-in zlib (zero external dependencies, Express 5 safe).
 */
function compressionMiddleware(req, res, next) {
  const acceptEncoding = String(req.headers['accept-encoding'] || '');
  const supportsBr = acceptEncoding.includes('br');
  const supportsGzip = acceptEncoding.includes('gzip');

  if (!supportsBr && !supportsGzip) {
    return next();
  }

  const originalJson = res.json.bind(res);

  res.json = function compressedJson(body) {
    if (res.headersSent) {
      return originalJson(body);
    }

    try {
      const jsonStr = JSON.stringify(body);
      const rawBuf = Buffer.from(jsonStr, 'utf8');

      if (rawBuf.length < MIN_COMPRESS_BYTES) {
        res.setHeader('Content-Type', 'application/json; charset=utf-8');
        return res.send(rawBuf);
      }

      res.setHeader('Vary', 'Accept-Encoding');
      res.setHeader('Content-Type', 'application/json; charset=utf-8');

      if (supportsBr) {
        const compressed = zlib.brotliCompressSync(rawBuf, {
          params: {
            [zlib.constants.BROTLI_PARAM_QUALITY]: 4, // Fast compression level for low latency
          },
        });
        res.setHeader('Content-Encoding', 'br');
        res.setHeader('Content-Length', compressed.length);
        return res.end(compressed);
      }

      const compressed = zlib.gzipSync(rawBuf, { level: 6 });
      res.setHeader('Content-Encoding', 'gzip');
      res.setHeader('Content-Length', compressed.length);
      return res.end(compressed);
    } catch (err) {
      return originalJson(body);
    }
  };

  next();
}

module.exports = compressionMiddleware;
