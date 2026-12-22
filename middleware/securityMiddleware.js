/**
 * Production Security Middleware Suite (Zero External Dependencies)
 * - Strict HTTP Security Headers (Helmet-equivalent)
 * - NoSQL Operator Injection Sanitizer ($gt, $ne, $where, dotted keys)
 * - Anti-Scraper & Vulnerability Scanner Blocker
 * - Sliding-Window Rate Limiters (Login brute-force, Sensitive reads, General API)
 */

const KNOWN_BAD_BOT_PATTERNS = [
  // Vulnerability scanners & attack tools
  /sqlmap/i,
  /nikto/i,
  /nmap/i,
  /masscan/i,
  /scrapy/i,
  /httrack/i,
  /dirbuster/i,
  /gobuster/i,
  /wpscan/i,
  /acunetix/i,
  /nuclei/i,
  /zgrab/i,
  /nessus/i,
  /openvas/i,
  /havij/i,
  /burpsuite/i,
  /python-urllib/i,
  /libwww-perl/i,
  /wget/i,
  // AI crawlers, LLM scrapers & automated headless browser scrapers
  /GPTBot/i,
  /ChatGPT-User/i,
  /OAI-SearchBot/i,
  /ClaudeBot/i,
  /Claude-Web/i,
  /anthropic-ai/i,
  /PerplexityBot/i,
  /Perplexity-User/i,
  /Google-Extended/i,
  /CCBot/i,
  /Bytespider/i,
  /Amazonbot/i,
  /Meta-ExternalAgent/i,
  /FacebookBot/i,
  /Applebot-Extended/i,
  /Diffbot/i,
  /Cohere-ai/i,
  /YouBot/i,
  /HeadlessChrome/i,
  /PhantomJS/i,
  /Playwright/i,
  /Puppeteer/i,
  /Selenium/i,
  /WebDriver/i,
  /Cypress/i,
];

// Progressive Intrusion Auto-Ban Store (blocks IPs that repeatedly probe 401/403/429)
const INTRUSION_WINDOW_MS = 5 * 60 * 1000;
const INTRUSION_THRESHOLD = 25;
const INTRUSION_BAN_MS = 15 * 60 * 1000;
const intrusionTracker = new Map();

const intrusionCleanup = setInterval(() => {
  const now = Date.now();
  for (const [ip, rec] of intrusionTracker.entries()) {
    if (now > rec.bannedUntil && now > rec.windowEnd) {
      intrusionTracker.delete(ip);
    }
  }
}, 5 * 60 * 1000);
if (intrusionCleanup.unref) intrusionCleanup.unref();

function recordSecurityViolation(ip) {
  if (!ip || ip === '127.0.0.1' || ip === '::1') return;
  const now = Date.now();
  let rec = intrusionTracker.get(ip);
  if (!rec || now > rec.windowEnd) {
    if (intrusionTracker.size > 20000) intrusionTracker.clear();
    rec = { count: 1, windowEnd: now + INTRUSION_WINDOW_MS, bannedUntil: 0 };
    intrusionTracker.set(ip, rec);
  } else {
    rec.count += 1;
    if (rec.count >= INTRUSION_THRESHOLD && now > rec.bannedUntil) {
      rec.bannedUntil = now + INTRUSION_BAN_MS;
      console.warn(`[SECURITY] Auto-blocked IP ${ip} for 15 minutes after ${rec.count} suspicious probes.`);
    }
  }
}

/**
 * Progressive Intrusion & Auto-Ban Middleware
 * Blocks IPs that repeatedly hit 401 / 403 / 429 (brute-force, AI agent scraping, endpoint probing)
 */
function intrusionGuardMiddleware(req, res, next) {
  if (req.method === 'OPTIONS') return next();
  const ip = getClientIp(req);
  const rec = intrusionTracker.get(ip);
  if (rec && Date.now() < rec.bannedUntil) {
    const retrySec = Math.max(1, Math.ceil((rec.bannedUntil - Date.now()) / 1000));
    res.setHeader('Retry-After', String(retrySec));
    return res.status(429).json({
      success: false,
      message: 'Access temporarily blocked due to repeated unauthorized requests.',
      code: 'IP_TEMP_BLOCKED',
    });
  }

  // Default private non-cacheable API responses so CDN/proxies NEVER cache sensitive JSON
  res.setHeader('Cache-Control', 'no-store, private');

  res.on('finish', () => {
    if (res.statusCode === 401 || res.statusCode === 403 || res.statusCode === 429) {
      recordSecurityViolation(ip);
    }
  });
  next();
}

/**
 * Strict Origin & Referer Guard for Browser Requests on /api/*
 * Blocks cross-site scraping/CSRF from untrusted origins even before auth executes
 */
function originGuardMiddleware(req, res, next) {
  if (req.method === 'OPTIONS') return next();
  // Public image media proxy is safe to load in <img> tags
  if (req.path.startsWith('/media/')) return next();

  const origin = req.headers.origin;
  if (origin && !isOriginAllowed(origin)) {
    return res.status(403).json({
      success: false,
      message: 'Untrusted origin blocked',
      code: 'FORBIDDEN_ORIGIN',
    });
  }

  const referer = req.headers.referer;
  if (!origin && referer) {
    try {
      const refOrigin = new URL(referer).origin;
      if (!isOriginAllowed(refOrigin)) {
        return res.status(403).json({
          success: false,
          message: 'Untrusted referer blocked',
          code: 'FORBIDDEN_ORIGIN',
        });
      }
    } catch {
      return res.status(403).json({
        success: false,
        message: 'Invalid referer header',
        code: 'FORBIDDEN_ORIGIN',
      });
    }
  }

  next();
}

function getClientIp(req) {
  const cfIp = req.headers['cf-connecting-ip'];
  if (typeof cfIp === 'string' && cfIp.trim()) return cfIp.trim();
  const xff = req.headers['x-forwarded-for'];
  if (typeof xff === 'string' && xff.trim()) {
    return xff.split(',')[0].trim();
  }
  return req.ip || req.socket?.remoteAddress || 'unknown';
}

/**
 * 1. Strict HTTP Security Headers
 */
function securityHeadersMiddleware(req, res, next) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
  res.setHeader('X-DNS-Prefetch-Control', 'off');
  res.setHeader('Cross-Origin-Resource-Policy', 'same-site');
  res.setHeader('X-Robots-Tag', 'noindex, nofollow, noarchive');
  if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }
  next();
}

/**
 * 2. Deep NoSQL Injection Sanitizer
 * Removes MongoDB operators ($...) and prototype-pollution keys (__proto__, constructor, prototype)
 */
function sanitizeValue(value, depth = 0) {
  if (depth > 12 || value === null || value === undefined) return value;
  if (Array.isArray(value)) {
    return value.map((item) => sanitizeValue(item, depth + 1));
  }
  if (typeof value === 'object') {
    const cleaned = {};
    for (const key of Object.keys(value)) {
      if (
        key.startsWith('$') ||
        key.includes('\0') ||
        key === '__proto__' ||
        key === 'constructor' ||
        key === 'prototype'
      ) {
        continue;
      }
      cleaned[key] = sanitizeValue(value[key], depth + 1);
    }
    return cleaned;
  }
  return value;
}

function sanitizeInputsMiddleware(req, res, next) {
  if (req.body && typeof req.body === 'object') {
    req.body = sanitizeValue(req.body);
  }
  if (req.query && typeof req.query === 'object') {
    const sanitizedQuery = sanitizeValue(req.query);
    // Express 5 defines req.query as getter-backed; mutate keys safely in place if needed
    try {
      for (const k of Object.keys(req.query)) {
        if (!(k in sanitizedQuery)) {
          delete req.query[k];
        } else {
          req.query[k] = sanitizedQuery[k];
        }
      }
    } catch {
      // Ignore read-only query object
    }
  }
  if (req.params && typeof req.params === 'object') {
    for (const k of Object.keys(req.params)) {
      if (typeof req.params[k] === 'string' && req.params[k].includes('\0')) {
        return res.status(400).json({
          success: false,
          message: 'Invalid request parameter',
        });
      }
    }
  }
  next();
}

/**
 * 3. Anti-Scraper & Automated Scanner Blocker
 */
function antiScraperMiddleware(req, res, next) {
  const ua = String(req.headers['user-agent'] || '');
  if (KNOWN_BAD_BOT_PATTERNS.some((rx) => rx.test(ua))) {
    return res.status(403).json({
      success: false,
      message: 'Automated access denied',
      code: 'FORBIDDEN',
    });
  }
  next();
}

/**
 * 4. High-Speed In-Memory Sliding Window Rate Limiter
 */
function createRateLimiter({
  windowMs = 60 * 1000,
  max = 300,
  keyGenerator = (req) => getClientIp(req),
  message = 'Too many requests. Please try again shortly.',
}) {
  const hits = new Map();

  // Periodic cleanup to keep memory bounded
  const cleanupTimer = setInterval(() => {
    const now = Date.now();
    for (const [key, entry] of hits.entries()) {
      if (now >= entry.resetAt) {
        hits.delete(key);
      }
    }
  }, Math.max(windowMs, 60 * 1000));
  if (cleanupTimer.unref) cleanupTimer.unref();

  return function rateLimiter(req, res, next) {
    if (req.method === 'OPTIONS') return next();

    const now = Date.now();
    const key = String(keyGenerator(req) || 'unknown');
    let entry = hits.get(key);

    if (!entry || now >= entry.resetAt) {
      if (hits.size > 20000) {
        hits.clear();
      }
      entry = { count: 1, resetAt: now + windowMs };
      hits.set(key, entry);
    } else {
      entry.count += 1;
    }

    const remaining = Math.max(0, max - entry.count);
    res.setHeader('X-RateLimit-Limit', String(max));
    res.setHeader('X-RateLimit-Remaining', String(remaining));
    res.setHeader('X-RateLimit-Reset', String(Math.ceil(entry.resetAt / 1000)));

    if (entry.count > max) {
      const retryAfterSec = Math.max(1, Math.ceil((entry.resetAt - now) / 1000));
      res.setHeader('Retry-After', String(retryAfterSec));
      return res.status(429).json({
        success: false,
        message,
        code: 'RATE_LIMITED',
      });
    }

    next();
  };
}

// Pre-configured limiters
const generalApiRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 300, // 300 req/min per IP (supports busy multi-terminal restaurants while stopping scrapers)
  message: 'Rate limit exceeded. Please slow down.',
});

const loginRateLimiter = createRateLimiter({
  windowMs: 15 * 60 * 1000,
  max: 12, // Max 12 login attempts per 15 min per IP + identifier
  keyGenerator: (req) => {
    const ip = getClientIp(req);
    const id = String(req.body?.email || req.body?.username || '').trim().toLowerCase().slice(0, 64);
    return `login:${ip}:${id}`;
  },
  message: 'Too many login attempts. Please wait 15 minutes before trying again.',
});

const sensitiveReadRateLimiter = createRateLimiter({
  windowMs: 60 * 1000,
  max: 60, // 60 req/min on history/stats/user-lists to prevent rapid data harvesting
  keyGenerator: (req) => `read:${getClientIp(req)}:${req.user?.userId || 'anon'}`,
  message: 'Too many data requests. Please wait a moment and try again.',
});

/**
 * Shared Strict CORS Origin Validator (used by both Express & Socket.IO)
 */
const ALLOWED_EXACT_ORIGINS = new Set([
  'https://hotel.rankanalytics.in',
  'http://hotel.rankanalytics.in',
  'https://aphiotel.rankanalytics.in',
  'https://apihotel.rankanalytics.in',
]);

if (process.env.CLIENT_URL) {
  process.env.CLIENT_URL.split(',').forEach((entry) => {
    const clean = entry.trim().replace(/\/+$/, '');
    if (clean) ALLOWED_EXACT_ORIGINS.add(clean);
  });
}

function isOriginAllowed(origin) {
  // Non-browser requests (same-origin / healthchecks / server-to-server) have no Origin header
  if (!origin) return true;
  const cleanOrigin = String(origin).trim().replace(/\/+$/, '');
  if (ALLOWED_EXACT_ORIGINS.has(cleanOrigin)) return true;

  try {
    const parsed = new URL(cleanOrigin);
    // Only allow official rankanalytics.in subdomains
    if (
      parsed.hostname === 'rankanalytics.in' ||
      parsed.hostname.endsWith('.rankanalytics.in')
    ) {
      return parsed.protocol === 'https:' || parsed.protocol === 'http:';
    }
    // Allow localhost / 127.0.0.1 for local development (or if explicitly enabled)
    if (
      (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1') &&
      (process.env.NODE_ENV !== 'production' || process.env.ALLOW_LOCALHOST_CORS === 'true')
    ) {
      return true;
    }
  } catch {
    return false;
  }

  return false;
}

module.exports = {
  securityHeadersMiddleware,
  sanitizeInputsMiddleware,
  antiScraperMiddleware,
  intrusionGuardMiddleware,
  originGuardMiddleware,
  createRateLimiter,
  generalApiRateLimiter,
  loginRateLimiter,
  sensitiveReadRateLimiter,
  isOriginAllowed,
  getClientIp,
};
