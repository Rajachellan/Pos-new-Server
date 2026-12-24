const express = require('express');

const router = express.Router();
const authMiddleware = require('../middleware/authMiddleware');
const organizationMiddleware = require('../middleware/organizationMiddleware');
const { sensitiveReadRateLimiter } = require('../middleware/securityMiddleware');

const {
	addToCart,
	getCart,
	getKitchenOrders,
	getOrderHistory,
	getFinanceAnalytics,
	takeOrder,
	payOrder,
	markBillPrinted,
	updateKitchenOrderStatus,
	removeFromCart,
	updateItemQuantity,
	toggleGst,
	getPosStats,
	releaseTable,
	cancelOrder,
	softDeleteOrder,
	createTakeawayOrder,
	getTakeawayOrders,
} = require('../controller/cartController');

// Strictly require valid JWT authentication + tenant scoping on ALL order, billing, and kitchen routes
const requireAuthTenant = [authMiddleware, organizationMiddleware];

router.get('/pos/stats', ...requireAuthTenant, sensitiveReadRateLimiter, getPosStats);
router.post('/add/cart', ...requireAuthTenant, addToCart);
router.post('/remove/cart', ...requireAuthTenant, removeFromCart);
router.post('/update/quantity', ...requireAuthTenant, updateItemQuantity);
router.post('/toggle/gst', ...requireAuthTenant, toggleGst);
router.get('/get/cart/:tableId', ...requireAuthTenant, getCart);
router.get('/kitchen/orders', ...requireAuthTenant, getKitchenOrders);
router.get('/orders/history', ...requireAuthTenant, sensitiveReadRateLimiter, getOrderHistory);
router.get('/cart/orders/history', ...requireAuthTenant, sensitiveReadRateLimiter, getOrderHistory);
router.get('/analytics/finance', ...requireAuthTenant, sensitiveReadRateLimiter, getFinanceAnalytics);
router.post('/take/order', ...requireAuthTenant, takeOrder);
router.post('/orders/:orderId/confirm-kot', ...requireAuthTenant, takeOrder);
router.post('/pay/order', ...requireAuthTenant, payOrder);
router.post('/bill/print', ...requireAuthTenant, markBillPrinted);
router.patch('/orders/:id/status', ...requireAuthTenant, updateKitchenOrderStatus);
router.patch('/kitchen/orders/:id/status', ...requireAuthTenant, updateKitchenOrderStatus);
router.post('/tables/:tableId/release', ...requireAuthTenant, releaseTable);
router.post('/tables/release/:tableId', ...requireAuthTenant, releaseTable);
router.post('/cancel/order', ...requireAuthTenant, cancelOrder);
router.post('/orders/:orderId/cancel', ...requireAuthTenant, cancelOrder);
router.delete('/orders/:orderId', ...requireAuthTenant, softDeleteOrder);
router.post('/orders/:orderId/delete', ...requireAuthTenant, softDeleteOrder);

// Takeaway Routes
router.post('/takeaway/create', ...requireAuthTenant, createTakeawayOrder);
router.get('/takeaway/orders', ...requireAuthTenant, getTakeawayOrders);

module.exports = router;