require('dotenv').config();

const express = require('express');
const app = express();
const cors = require('cors');
const compressionMiddleware = require('./middleware/compressionMiddleware');
const {
  securityHeadersMiddleware,
  sanitizeInputsMiddleware,
  antiScraperMiddleware,
  intrusionGuardMiddleware,
  originGuardMiddleware,
  generalApiRateLimiter,
  isOriginAllowed,
} = require('./middleware/securityMiddleware');

const corsOptions = {
  origin: function (origin, callback) {
    if (isOriginAllowed(origin)) {
      return callback(null, true);
    }
    return callback(new Error('Not allowed by CORS'));
  },
  credentials: true,
  methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
  allowedHeaders: [
    'Content-Type',
    'Authorization',
    'x-organization-id',
    'x-branch-id',
    'Accept',
    'Origin',
    'X-Requested-With',
  ],
  exposedHeaders: ['Authorization', 'x-organization-id', 'x-branch-id'],
  maxAge: 86400, // Cache CORS preflight responses for 24 hours to avoid extra OPTIONS roundtrips
};

app.set('trust proxy', 1);
app.disable('x-powered-by');
app.use(securityHeadersMiddleware);
app.use(cors(corsOptions));
app.use(compressionMiddleware);

app.use(express.json({ limit: '1mb' }));
app.use(express.urlencoded({ extended: false, limit: '1mb' }));
app.use(sanitizeInputsMiddleware);

const portNumber = process.env.PORT || 8002;

const dbConnect = require('./config/db');
dbConnect();

// Block crawlers & AI scrapers from indexing API endpoints
app.get('/robots.txt', (req, res) => {
  res.type('text/plain').send('User-agent: *\nDisallow: /\n');
});

// Health check endpoint for Docker / Coolify
app.get('/health', (req, res) => {
  res.status(200).json({ status: 'ok', timestamp: new Date().toISOString() });
});
app.get('/', (req, res) => {
  res.status(200).send('POS Server API is running');
});

// Apply intrusion auto-ban, strict origin check, anti-AI-scraper guard, and rate limiting to all /api endpoints
app.use('/api', intrusionGuardMiddleware, originGuardMiddleware, antiScraperMiddleware, generalApiRateLimiter);

const userRoute=require('./routes/userRoutes')
app.use('/api',userRoute)

// Branch Route
const branchRoute=require('./routes/branchRoutes')
app.use('/api',branchRoute)

//Area Route
const areaRoute=require('./routes/areaRoutes')
app.use('/api',areaRoute)

// Tables Route
const tableRoute=require('./routes/tableRoutes')
app.use('/api',tableRoute)

// Menu Items Route
const menuRoute=require('./routes/menuRoutes')
app.use('/api',menuRoute)

// Cart Route
const cartRoute=require('./routes/cartRoutes')
app.use('/api',cartRoute)

// Super Admin Routes
const superAdminRoute=require('./routes/superAdminRoutes')
app.use('/api',superAdminRoute)

// Organization Routes
const organizationRoute=require('./routes/organizationRoutes')
app.use('/api',organizationRoute)

// Role & Permission Routes
const roleRoute=require('./routes/roleRoutes')
app.use('/api',roleRoute)

// Rooms & Booking Routes
const roomRoute=require('./routes/roomRoutes')
app.use('/api',roomRoute)

// Upload Routes (Cloudflare R2)
const path = require('path');
app.use('/uploads', express.static(path.join(__dirname, 'public/uploads'), { maxAge: '7d', immutable: true }));
const uploadRoute = require('./routes/uploadRoutes');
app.use('/api', uploadRoute);


// Global error handler — never expose internal stack traces or CORS internals in production
app.use((err, req, res, next) => {
  if (err && err.message === 'Not allowed by CORS') {
    return res.status(403).json({ success: false, message: 'Origin not allowed', code: 'CORS_DENIED' });
  }
  console.error('[Server Error]', err?.message || err);
  return res.status(err?.statusCode || 500).json({
    success: false,
    message: process.env.NODE_ENV === 'production' ? 'Internal server error' : (err?.message || 'Internal server error'),
  });
});

const http = require('http')
const server = http.createServer(app)
server.keepAliveTimeout = 65000
server.headersTimeout = 66000
const { initSocket } = require('./utils/socket')
initSocket(server)

server.listen( portNumber, ()=>{
    console.log(`Server & Socket.IO Running Successfully On ${portNumber}`);
})