const mongoose = require('mongoose');
const tableModel = require('../model/tableModel');
const areaModel = require('../model/areaSchema');
const branchModel = require('../model/branchSchema');
const cartModel = require('../model/cartSchema');
const { logAudit } = require('../utils/auditLogger');
const { appCache } = require('../utils/cache');

const TABLE_CACHE_TTL_MS = 15 * 1000; // 15s micro-cache (invalidated immediately on table/order mutations)
const STALE_SWEEP_INTERVAL_MS = 5 * 60 * 1000; // Run stale-order cleanup at most once every 5 minutes
let lastStaleSweepAt = 0;

function invalidateTableCache(orgId) {
  appCache.invalidatePrefix(orgId ? `tables:${String(orgId)}` : 'tables:');
  appCache.invalidatePrefix('tables:ALL');
  appCache.invalidatePrefix(orgId ? `table_lookup:${String(orgId)}` : 'table_lookup:');
  appCache.invalidatePrefix('table_lookup:ALL');
}

// Helper to sort tables naturally by table number (e.g. T1, T2, T3 ... T9, T10, T11, T12)
function sortTablesNaturally(tables) {
  if (!Array.isArray(tables)) return tables;
  return tables.sort((a, b) => {
    const strA = (a?.tableNumber || a?.tableName || '').toString().trim();
    const strB = (b?.tableNumber || b?.tableName || '').toString().trim();

    const matchA = strA.match(/\d+/);
    const matchB = strB.match(/\d+/);

    if (matchA && matchB) {
      const prefixA = strA.slice(0, matchA.index).replace(/[^a-zA-Z]/g, '').toLowerCase();
      const prefixB = strB.slice(0, matchB.index).replace(/[^a-zA-Z]/g, '').toLowerCase();

      if (prefixA !== prefixB) {
        return prefixA.localeCompare(prefixB);
      }

      const numA = parseInt(matchA[0], 10);
      const numB = parseInt(matchB[0], 10);

      if (numA !== numB) {
        return numA - numB;
      }
    }

    return strA.localeCompare(strB, undefined, { numeric: true, sensitivity: 'base' });
  });
}

// 1. Add Table (Tenant-Scoped)
async function addTableFun(req, res) {
  const { tableNumber, areaName } = req.body;
  const orgId = req.organizationId || req.user.organizationId;

  try {
    if (!tableNumber || !areaName) {
      return res.status(400).json({
        success: false,
        message: 'Table number and area are required',
      });
    }

    if (!orgId) {
      return res.status(403).json({
        success: false,
        message: 'Organization context required to add table',
      });
    }

    // Verify area belongs to organization
    const areaDoc = await areaModel.findOne({
      _id: areaName,
      organization: orgId,
    });

    if (!areaDoc) {
      return res.status(404).json({
        success: false,
        message: 'Area not found or does not belong to your organization',
      });
    }

    const newTable = new tableModel({
      organization: orgId,
      branch: areaDoc.branchName,
      tableNumber: tableNumber.toUpperCase().trim(),
      areaName: areaDoc._id,
      availabilityStatus: 'AVAILABLE',
      createdBy: req.user.userId,
    });

    await newTable.save();
    invalidateTableCache(orgId);

    await logAudit({
      req,
      action: 'TABLE_CREATED',
      module: 'table',
      targetId: newTable._id,
      description: `Table "${newTable.tableNumber}" created in area "${areaDoc.areaName}"`,
    });

    return res.status(201).json({
      success: true,
      message: 'Table Added Successfully',
      data: newTable,
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: err.message,
    });
  }
}

// Background non-blocking stale-order sweep (throttled to once every 5 minutes)
function triggerStaleOrderSweepInBackground(tableIds) {
  const now = Date.now();
  if (now - lastStaleSweepAt < STALE_SWEEP_INTERVAL_MS || !tableIds.length) {
    return;
  }
  lastStaleSweepAt = now;
  const twelveHoursAgo = new Date(now - 12 * 60 * 60 * 1000);
  const twoHoursAgo = new Date(now - 2 * 60 * 60 * 1000);

  cartModel
    .updateMany(
      {
        tableId: { $in: tableIds },
        status: { $in: ['PENDING', 'ORDERED', 'PREPARING', 'READY'] },
        $or: [
          { createdAt: { $lt: twelveHoursAgo } },
          { kitchenStatus: 'SERVED', updatedAt: { $lt: twoHoursAgo } },
        ],
      },
      {
        $set: {
          status: 'COMPLETED',
          kitchenStatus: 'SERVED',
          paidAt: new Date(),
          paymentMethod: 'CASH',
        },
      }
    )
    .catch((err) => console.error('Background stale sweep error:', err.message));
}

// Helper to auto-reconcile table availabilityStatus with active carts (fast, non-blocking writes)
async function reconcileTableStatuses(tables) {
  if (!tables || tables.length === 0) return tables;
  try {
    const tableIds = tables.map((t) => t._id);
    const twelveHoursAgo = new Date(Date.now() - 12 * 60 * 60 * 1000);

    // Run stale cleanup asynchronously every 5 min instead of blocking every GET
    triggerStaleOrderSweepInBackground(tableIds);

    // Any active cart with items (including PENDING unsettled bills) occupies the table until settled or cancelled
    const activeCarts = await cartModel.find({
      tableId: { $in: tableIds },
      isDeleted: { $ne: true },
      status: { $in: ['PENDING', 'ORDERED', 'PREPARING', 'READY'] },
      'items.0': { $exists: true },
      createdAt: { $gte: twelveHoursAgo },
    })
      .sort({ createdAt: -1 })
      .select('tableId status items kitchenStatus orderNumber subtotal gstAmount totalAmount billPrinted billPrintedAt createdAt')
      .lean();

    const activeCartMap = new Map();
    for (const c of activeCarts) {
      if (Array.isArray(c.items) && c.items.length > 0 && c.tableId) {
        const tKey = c.tableId.toString();
        if (!activeCartMap.has(tKey)) {
          activeCartMap.set(tKey, c);
        }
      }
    }

    const bulkOps = [];
    for (const table of tables) {
      const activeCart = activeCartMap.get(table._id.toString());
      const isOccupied = !!activeCart;
      const expected = isOccupied ? 'OCCUPIED' : 'AVAILABLE';
      if (table.availabilityStatus !== expected) {
        table.availabilityStatus = expected;
        bulkOps.push({
          updateOne: {
            filter: { _id: table._id },
            update: { $set: { availabilityStatus: expected } },
          },
        });
      }

      if (activeCart) {
        const orderNum = activeCart.orderNumber || `#${activeCart._id.toString().slice(-4).toUpperCase()}`;
        const totalItemsCount = (activeCart.items || []).reduce((sum, it) => sum + (it.quantity || 1), 0);
        const subtotal = activeCart.subtotal || 0;
        const gstAmount = activeCart.gstAmount || 0;
        const totalAmount = activeCart.totalAmount || (subtotal + gstAmount);

        table.activeOrder = {
          _id: activeCart._id,
          orderNumber: orderNum,
          itemsCount: totalItemsCount,
          items: (activeCart.items || []).map((it) => ({
            name: it.name,
            quantity: it.quantity || 1,
            price: it.price || 0,
          })),
          subtotal,
          gstAmount,
          totalAmount,
          status: activeCart.status,
          billPrinted: Boolean(activeCart.billPrinted),
          billPrintedAt: activeCart.billPrintedAt || null,
          createdAt: activeCart.createdAt,
        };
      } else {
        table.activeOrder = null;
      }
    }

    // Sync drifted statuses in background without delaying HTTP response
    if (bulkOps.length > 0) {
      tableModel.bulkWrite(bulkOps).catch((err) => {
        console.error('Background table status sync error:', err.message);
      });
    }
  } catch (err) {
    console.error('Error reconciling table statuses:', err.message);
  }
  return tables;
}

// 2. Get All Tables (Tenant-Scoped & Branch-Scoped)
async function getAllTables(req, res) {
  const orgId = req.organizationId || req.user.organizationId;
  const isSuperAdmin = req.user?.systemRole === 'SUPER_ADMIN';
  const isOwnerOrAdmin = req.user?.organizationRole === 'OWNER' || req.user?.organizationRole === 'ADMIN' || req.user?.role === 'Admin';
  const isManager = req.user?.organizationRole === 'MANAGER' || req.user?.role === 'Manager';

  let targetBranch = req.query.branchId;
  if (targetBranch === 'ALL' || targetBranch === 'all') {
    targetBranch = null;
  }

  // Only Staff is locked strictly to their assigned branch (Admin and Manager have multi-branch access)
  const staffBranch = req.user?.branch || req.user?.branchId;
  if (!isSuperAdmin && !isOwnerOrAdmin && !isManager && staffBranch) {
    targetBranch = staffBranch;
  }

  try {
    const cacheKey = `tables:${orgId ? String(orgId) : 'ALL'}:all:${targetBranch ? String(targetBranch) : 'ALL'}`;
    const cached = appCache.get(cacheKey);
    if (cached) {
      res.setHeader('X-Cache', 'HIT');
      return res.status(200).json({
        success: true,
        message: 'Data Fetched',
        data: cached,
      });
    }

    let filter = orgId ? { organization: orgId } : {};

    if (targetBranch) {
      if (!mongoose.Types.ObjectId.isValid(targetBranch)) {
        const foundBranch = await branchModel.findOne({
          organization: orgId,
          $or: [{ branchName: targetBranch }, { branchCode: targetBranch }],
        }).select('_id').lean();
        if (foundBranch) {
          targetBranch = foundBranch._id;
        } else {
          return res.status(200).json({
            success: true,
            message: 'Data Fetched',
            data: [],
          });
        }
      }

      const areas = await areaModel.find({
        ...(orgId ? { organization: orgId } : {}),
        branchName: targetBranch,
      }).select('_id').lean();
      const areaIds = areas.map((a) => a._id);

      filter.$or = [
        { branch: targetBranch },
        { areaName: { $in: areaIds } },
      ];
    }

    const getData = await tableModel.find(filter)
      .populate({
        path: 'areaName',
        select: 'areaName branchName areaCode',
        populate: {
          path: 'branchName',
          select: 'branchName branchCode',
        },
      })
      .lean();

    await reconcileTableStatuses(getData);
    const sortedData = sortTablesNaturally(getData);

    appCache.set(cacheKey, sortedData, TABLE_CACHE_TTL_MS);
    res.setHeader('X-Cache', 'MISS');
    return res.status(200).json({
      success: true,
      message: 'Data Fetched',
      data: sortedData,
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: err.message,
    });
  }
}

// 3. Get Tables By Area (Tenant-Scoped)
async function getTableByArea(req, res) {
  const { id } = req.params;
  const orgId = req.organizationId || req.user.organizationId;

  try {
    const filter = {
      areaName: id,
      ...(orgId ? { organization: orgId } : {}),
    };

    const getData = await tableModel.find(filter)
      .populate({
        path: 'areaName',
        select: 'areaName branchName areaCode',
        populate: {
          path: 'branchName',
          select: 'branchName branchCode',
        },
      })
      .lean();

    await reconcileTableStatuses(getData);
    const sortedData = sortTablesNaturally(getData);

    return res.status(200).json({
      success: true,
      message: 'Tables Fetched Successfully',
      data: sortedData,
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: err.message,
    });
  }
}

// 4. Get Tables By Branch (Tenant-Scoped)
async function getTableByBranch(req, res) {
  const orgId = req.organizationId || req.user.organizationId;
  const isSuperAdmin = req.user?.systemRole === 'SUPER_ADMIN';
  const isOwnerOrAdmin = req.user?.organizationRole === 'OWNER' || req.user?.organizationRole === 'ADMIN' || req.user?.role === 'Admin';
  const isManager = req.user?.organizationRole === 'MANAGER' || req.user?.role === 'Manager';

  let branchId = req.query.branchId;
  if (branchId === 'ALL' || branchId === 'all') {
    branchId = null;
  }

  // If user is staff/waiter, lock strictly to their assigned branch (Admin and Manager have multi-branch access)
  const staffBranch = req.user?.branch || req.user?.branchId;
  if (!isSuperAdmin && !isOwnerOrAdmin && !isManager && staffBranch) {
    branchId = staffBranch;
  }

  try {
    const cacheKey = `tables:${orgId ? String(orgId) : 'ALL'}:branch:${branchId ? String(branchId) : 'ALL'}`;
    const cached = appCache.get(cacheKey);
    if (cached) {
      res.setHeader('X-Cache', 'HIT');
      return res.status(200).json({
        success: true,
        message: 'Tables fetched by branch',
        data: cached,
      });
    }

    let filter = orgId ? { organization: orgId } : {};

    if (branchId) {
      if (!mongoose.Types.ObjectId.isValid(branchId)) {
        const foundBranch = await branchModel.findOne({
          organization: orgId,
          $or: [{ branchName: branchId }, { branchCode: branchId }],
        }).select('_id').lean();
        if (foundBranch) {
          branchId = foundBranch._id;
        } else {
          return res.status(200).json({
            success: true,
            message: 'Tables fetched by branch',
            data: [],
          });
        }
      }

      const areas = await areaModel.find({
        ...(orgId ? { organization: orgId } : {}),
        branchName: branchId,
      }).select('_id').lean();

      const areaIds = areas.map((a) => a._id);

      filter.$or = [
        { branch: branchId },
        { areaName: { $in: areaIds } },
      ];
    }

    const tables = await tableModel.find(filter)
      .populate({
        path: 'areaName',
        select: 'areaName branchName areaCode',
        populate: {
          path: 'branchName',
          select: 'branchName branchCode',
        },
      })
      .lean();

    await reconcileTableStatuses(tables);
    const sortedTables = sortTablesNaturally(tables);

    appCache.set(cacheKey, sortedTables, TABLE_CACHE_TTL_MS);
    res.setHeader('X-Cache', 'MISS');
    return res.status(200).json({
      success: true,
      message: 'Tables fetched by branch',
      data: sortedTables,
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: err.message,
    });
  }
}

// 5. Update Table
async function updateTable(req, res) {
  const { id } = req.params;
  const { tableNumber, areaName, availabilityStatus } = req.body;
  const orgId = req.organizationId || req.user.organizationId;

  try {
    const table = await tableModel.findOne({
      _id: id,
      ...(orgId ? { organization: orgId } : {}),
    });

    if (!table) {
      return res.status(404).json({
        success: false,
        message: 'Table not found or inaccessible',
      });
    }

    if (tableNumber) table.tableNumber = tableNumber.toUpperCase().trim();
    if (availabilityStatus) table.availabilityStatus = availabilityStatus;
    if (areaName) {
      const areaDoc = await areaModel.findOne({
        _id: areaName,
        ...(orgId ? { organization: orgId } : {}),
      });

      if (!areaDoc) {
        return res.status(404).json({
          success: false,
          message: 'Area not found or does not belong to your organization',
        });
      }

      table.areaName = areaDoc._id;
      table.branch = areaDoc.branchName;
    }

    await table.save();
    invalidateTableCache(orgId);

    await logAudit({
      req,
      action: 'TABLE_UPDATED',
      module: 'table',
      targetId: table._id,
      description: `Table "${table.tableNumber}" updated`,
    });

    return res.status(200).json({
      success: true,
      message: 'Table updated successfully',
      data: table,
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: err.message,
    });
  }
}

// 6. Delete Table
async function deleteTable(req, res) {
  const { id } = req.params;
  const orgId = req.organizationId || req.user.organizationId;

  try {
    const table = await tableModel.findOne({
      _id: id,
      ...(orgId ? { organization: orgId } : {}),
    });

    if (!table) {
      return res.status(404).json({
        success: false,
        message: 'Table not found or inaccessible',
      });
    }

    // Optional check: check if table is occupied
    if (table.availabilityStatus === 'OCCUPIED') {
      return res.status(400).json({
        success: false,
        message: 'Cannot delete an occupied table. Please clear the table first.',
      });
    }

    await tableModel.findByIdAndDelete(id);
    invalidateTableCache(orgId);

    await logAudit({
      req,
      action: 'TABLE_DELETED',
      module: 'table',
      targetId: id,
      description: `Table "${table.tableNumber}" deleted`,
    });

    return res.status(200).json({
      success: true,
      message: 'Table deleted successfully',
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: err.message,
    });
  }
}

module.exports = {
  addTableFun,
  getAllTables,
  getTableByArea,
  getTableByBranch,
  updateTable,
  deleteTable,
};