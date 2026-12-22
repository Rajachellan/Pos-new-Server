const express = require('express');
const router = express.Router();

const authMiddleware = require('../middleware/authMiddleware');
const organizationMiddleware = require('../middleware/organizationMiddleware');
const {
  getRooms,
  createRoom,
  checkInGuest,
  checkOutGuest,
  getRoomHistory,
} = require('../controller/roomController');

router.get('/rooms', authMiddleware, organizationMiddleware, getRooms);
router.post('/rooms', authMiddleware, organizationMiddleware, createRoom);
router.post('/rooms/:roomId/check-in', authMiddleware, organizationMiddleware, checkInGuest);
router.post('/rooms/bookings/:bookingId/check-out', authMiddleware, organizationMiddleware, checkOutGuest);
router.get('/rooms/history', authMiddleware, organizationMiddleware, getRoomHistory);

module.exports = router;
