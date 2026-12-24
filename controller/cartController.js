const mongoose = require("mongoose");
const cartModel = require("../model/cartSchema");
const menuModel = require("../model/foodMenuSchema");
const tableModel = require("../model/tableModel");
const branchModel = require("../model/branchSchema");
const { emitToBranch } = require("../utils/socket");
const { appCache } = require("../utils/cache");

const CART_CACHE_TTL_MS = 30 * 1000;
const APP_TZ_OFFSET_MINUTES = Number(process.env.APP_TIMEZONE_OFFSET_MINUTES || 330); // Default IST (UTC+05:30)
const APP_TZ_OFFSET_MS = APP_TZ_OFFSET_MINUTES * 60 * 1000;
const APP_TIMEZONE_NAME = process.env.APP_TIMEZONE_NAME || "Asia/Kolkata";
const PAID_PAYMENT_METHODS = ["CASH", "CARD", "UPI", "CHEQUE"];

function toObjectIdSafe(id) {
  if (!id) return null;
  if (id instanceof mongoose.Types.ObjectId) return id;
  const str = String(id).trim();
  return mongoose.Types.ObjectId.isValid(str) ? new mongoose.Types.ObjectId(str) : str;
}

// Consistent IST (Asia/Kolkata) calendar boundaries regardless of server UTC timezone
function getIstDateRanges(referenceDate = new Date()) {
  const istShifted = new Date(referenceDate.getTime() + APP_TZ_OFFSET_MS);
  const y = istShifted.getUTCFullYear();
  const m = istShifted.getUTCMonth();
  const d = istShifted.getUTCDate();

  return {
    startOfToday: new Date(Date.UTC(y, m, d, 0, 0, 0, 0) - APP_TZ_OFFSET_MS),
    endOfToday: new Date(Date.UTC(y, m, d, 23, 59, 59, 999) - APP_TZ_OFFSET_MS),
    startOfYesterday: new Date(Date.UTC(y, m, d - 1, 0, 0, 0, 0) - APP_TZ_OFFSET_MS),
    endOfYesterday: new Date(Date.UTC(y, m, d - 1, 23, 59, 59, 999) - APP_TZ_OFFSET_MS),
    startOfWeek: new Date(Date.UTC(y, m, d - 6, 0, 0, 0, 0) - APP_TZ_OFFSET_MS),
    startOfMonth: new Date(Date.UTC(y, m, 1, 0, 0, 0, 0) - APP_TZ_OFFSET_MS),
    endOfMonth: new Date(Date.UTC(y, m + 1, 0, 23, 59, 59, 999) - APP_TZ_OFFSET_MS),
  };
}

// Canonical check for whether an order represents a paid/settled sale (includes pre-paid Takeaway orders!)
function isOrderPaidDoc(order) {
  if (!order || order.status === "CANCELLED") return false;
  if (order.status === "COMPLETED") return true;
  if (order.paidAt) return true;
  const pm = String(order.paymentMethod || "").trim().toUpperCase();
  return PAID_PAYMENT_METHODS.includes(pm);
}

// MongoDB aggregation expression matching isOrderPaidDoc
const IS_PAID_ORDER_EXPR = {
  $and: [
    { $ne: ["$status", "CANCELLED"] },
    {
      $or: [
        { $eq: ["$status", "COMPLETED"] },
        { $ne: [{ $ifNull: ["$paidAt", null] }, null] },
        { $in: [{ $toUpper: { $ifNull: ["$paymentMethod", ""] } }, PAID_PAYMENT_METHODS] },
      ],
    },
  ],
};

// MongoDB match filter for paid orders (safe to combine inside $and)
const PAID_ORDER_MATCH_CLAUSE = {
  status: { $ne: "CANCELLED" },
  $or: [
    { status: "COMPLETED" },
    { paidAt: { $exists: true, $ne: null } },
    { paymentMethod: { $in: PAID_PAYMENT_METHODS } },
  ],
};

// Resolve all table ObjectIds belonging to a given branch from the RAM-cached tableMap
function getBranchTableObjectIds(targetBranch, tableMap) {
  if (!targetBranch || !tableMap) return [];
  const targetStr = String(targetBranch);
  const ids = [];
  for (const [, t] of tableMap.entries()) {
    const tBranch =
      t?.branch ||
      t?.areaName?.branchName?._id ||
      t?.areaName?.branchName ||
      null;
    if (tBranch && String(tBranch) === targetStr) {
      ids.push(toObjectIdSafe(t._id));
    }
  }
  return ids;
}

// Build an ObjectId-safe MongoDB filter usable identically in both .find() and .aggregate()
function buildOrderMatchFilter({ orgId, targetBranch, tableMap, status, startDate, endDate, includeEmptyDrafts = false }) {
  const andClauses = [{ isDeleted: { $ne: true } }];

  if (orgId) {
    andClauses.push({ organization: toObjectIdSafe(orgId) });
  }

  if (targetBranch) {
    const branchObjId = toObjectIdSafe(targetBranch);
    const branchTableIds = getBranchTableObjectIds(targetBranch, tableMap);
    if (branchTableIds.length > 0) {
      // Include legacy orders whose branchId was null but whose tableId belongs to this branch
      andClauses.push({
        $or: [
          { branchId: branchObjId },
          { branchId: { $in: [null, undefined] }, tableId: { $in: branchTableIds } },
        ],
      });
    } else {
      andClauses.push({ branchId: branchObjId });
    }
  }

  if (!includeEmptyDrafts) {
    andClauses.push({
      $or: [
        { "items.0": { $exists: true } },
        { status: "CANCELLED" },
      ],
    });
  }

  if (status && status !== "ALL") {
    if (status === "ACTIVE") {
      andClauses.push({
        status: { $in: ["PENDING", "ORDERED", "PREPARING", "READY"] },
      });
    } else if (status === "COMPLETED") {
      andClauses.push(PAID_ORDER_MATCH_CLAUSE);
    } else {
      andClauses.push({ status });
    }
  }

  if (startDate || endDate) {
    const createdAtRange = {};
    if (startDate) {
      const s = startDate instanceof Date ? startDate : new Date(startDate);
      if (!isNaN(s.getTime())) createdAtRange.$gte = s;
    }
    if (endDate) {
      const e = endDate instanceof Date ? endDate : new Date(endDate);
      if (!isNaN(e.getTime())) createdAtRange.$lte = e;
    }
    if (Object.keys(createdAtRange).length > 0) {
      andClauses.push({ createdAt: createdAtRange });
    }
  }

  return andClauses.length === 1 ? andClauses[0] : { $and: andClauses };
}

function getCartCacheKey(orgId, tableId) {
  return `cart:${orgId ? String(orgId) : "ALL"}:${String(tableId)}`;
}

function setCartCache(orgId, tableId, cartDoc) {
  if (!tableId) return;
  const plain = cartDoc && typeof cartDoc.toObject === "function" ? cartDoc.toObject() : cartDoc;
  appCache.set(getCartCacheKey(orgId, tableId), plain, CART_CACHE_TTL_MS);
}

function clearCartCache(orgId, tableId) {
  if (!tableId) return;
  appCache.delete(getCartCacheKey(orgId, tableId));
  appCache.delete(getCartCacheKey("ALL", tableId));
}

// Fast targeted invalidation for PENDING cart edits (keeps history, revenue, kitchen, and takeaway caches HOT!)
function invalidateCartAndTableCaches(orgId, tableId) {
  clearCartCache(orgId, tableId);
  appCache.invalidatePrefix(orgId ? `tables:${String(orgId)}` : "tables:");
  appCache.invalidatePrefix("tables:ALL");
}

function invalidateOrderRelatedCaches(orgId, tableId = null) {
  if (tableId) {
    clearCartCache(orgId, tableId);
  } else {
    appCache.invalidatePrefix(orgId ? `cart:${String(orgId)}` : "cart:");
    appCache.invalidatePrefix("cart:ALL");
  }
  appCache.invalidatePrefix(orgId ? `tables:${String(orgId)}` : "tables:");
  appCache.invalidatePrefix("tables:ALL");
  appCache.invalidatePrefix(orgId ? `kitchen:${String(orgId)}` : "kitchen:");
  appCache.invalidatePrefix("kitchen:ALL");
  appCache.invalidatePrefix(orgId ? `stats:${String(orgId)}` : "stats:");
  appCache.invalidatePrefix("stats:ALL");
  appCache.invalidatePrefix(orgId ? `history:${String(orgId)}` : "history:");
  appCache.invalidatePrefix("history:ALL");
  appCache.invalidatePrefix(orgId ? `rev:${String(orgId)}` : "rev:");
  appCache.invalidatePrefix("rev:ALL");
  appCache.invalidatePrefix(orgId ? `finance:${String(orgId)}` : "finance:");
  appCache.invalidatePrefix("finance:ALL");
  appCache.invalidatePrefix(orgId ? `takeaway:${String(orgId)}` : "takeaway:");
  appCache.invalidatePrefix("takeaway:ALL");
}

// Ultra-fast cached table->area->branch lookup map (avoids nested DB populate roundtrips on History, Kitchen, and Cart!)
async function getTableLookupMap(orgId) {
  const key = `table_lookup:${orgId ? String(orgId) : "ALL"}`;
  const cached = appCache.get(key);
  if (cached) return cached;

  const filter = orgId ? { organization: orgId } : {};
  const tables = await tableModel
    .find(filter)
    .select("_id tableNumber areaName availabilityStatus branch organization")
    .populate({
      path: "areaName",
      select: "areaName branchName",
      populate: {
        path: "branchName",
        select: "branchName branchCode address",
      },
    })
    .lean();

  const map = new Map();
  for (const t of tables) {
    map.set(t._id.toString(), {
      _id: t._id,
      tableNumber: t.tableNumber,
      availabilityStatus: t.availabilityStatus,
      branch: t.branch,
      organization: t.organization,
      areaName: t.areaName
        ? {
            _id: t.areaName._id,
            areaName: t.areaName.areaName,
            branchName: t.areaName.branchName || undefined,
          }
        : undefined,
    });
  }
  appCache.set(key, map, 5 * 60 * 1000);
  return map;
}

// Cached single menu item lookup for blazing-fast +Add clicks on POS Menu
async function getMenuItemFast(menuId) {
  const key = `menu_item:${String(menuId)}`;
  const cached = appCache.get(key);
  if (cached) return cached;

  const menu = await menuModel.findById(menuId).select("_id name price").lean();
  if (menu) {
    appCache.set(key, menu, 5 * 60 * 1000);
  }
  return menu;
}

function recalculateCart(cart) {
  const subtotal = cart.items.reduce(
    (total, item) => total + (Number(item.price) || 0) * (Number(item.quantity) || 1),
    0
  );
  cart.subtotal = Math.round(subtotal * 100) / 100;
  cart.gstAmount = cart.gstEnabled ? Math.round(subtotal * 0.05 * 100) / 100 : 0;
  const serviceCharge = Number(cart.serviceCharge) || 0;
  const discount = Number(cart.discount) || 0;
  cart.totalAmount = Math.max(0, Math.round((cart.subtotal + cart.gstAmount + serviceCharge - discount) * 100) / 100);
}

async function addToCart(req, res) {
  const { tableId, menuId, quantity = 1, isManual = false, name, price } = req.body;

  try {
    if (!tableId) {
      return res.status(400).json({
        success: false,
        message: "tableId is required",
      });
    }

    if (!isManual && !menuId) {
      return res.status(400).json({
        success: false,
        message: "menuId is required for menu items",
      });
    }

    if (isManual && (!name || price === undefined || price === null)) {
      return res.status(400).json({
        success: false,
        message: "Item name and price are required for manual item",
      });
    }

    const reqOrgId = req.organizationId || req.user?.organizationId;

    // Fetch menu item (RAM cache), table (RAM cache!), and existing cart in parallel — ONLY 1 DB query!
    const [menu, tableMap, existingCart] = await Promise.all([
      !isManual ? getMenuItemFast(menuId) : Promise.resolve(null),
      getTableLookupMap(reqOrgId),
      cartModel.findOne({
        tableId,
        ...(reqOrgId ? { organization: reqOrgId } : {}),
        isDeleted: { $ne: true },
        status: { $in: ["PENDING", "ORDERED", "PREPARING", "READY"] },
      }).sort({ createdAt: -1 }),
    ]);

    const table = tableMap.get(String(tableId)) || null;

    if (!isManual && !menu) {
      return res.status(404).json({
        success: false,
        message: "Menu item not found",
      });
    }

    const orgId = req.user?.organizationId || table?.organization;
    const branchId =
      table?.branch ||
      table?.areaName?.branchName?._id ||
      table?.areaName?.branchName ||
      req.user?.branchId ||
      req.user?.branch ||
      null;

    let cart = existingCart;

    if (!cart) {
      cart = new cartModel({
        organization: orgId,
        branchId: branchId,
        tableId,
        items: [],
        subtotal: 0,
        gstEnabled: true,
        gstAmount: 0,
        serviceCharge: 0,
        totalAmount: 0,
        status: "PENDING",
      });
    } else {
      if (!cart.branchId && branchId) {
        cart.branchId = branchId;
      }
      if (!cart.organization && orgId) {
        cart.organization = orgId;
      }
    }

    if (isManual) {
      const existingManual = cart.items.find(
        (item) => item.isManual && item.name.toLowerCase() === name.trim().toLowerCase()
      );
      if (existingManual) {
        existingManual.quantity += Number(quantity);
      } else {
        cart.items.push({
          name: name.trim(),
          price: Number(price),
          quantity: Number(quantity),
          isManual: true,
          kitchenStatus: "NEW",
        });
      }
    } else {
      const existingItem = cart.items.find(
        (item) => item.menuId && item.menuId.toString() === menuId
      );

      if (existingItem) {
        existingItem.quantity += Number(quantity);
      } else {
        cart.items.push({
          menuId: menu._id,
          name: menu.name,
          price: menu.price,
          quantity: Number(quantity),
          isManual: false,
          kitchenStatus: "NEW",
        });
      }
    }

    recalculateCart(cart);
    await cart.save();

    // Mark table OCCUPIED immediately when transitioning from AVAILABLE (non-blocking)
    if (tableId && cart.items.length > 0 && table?.availabilityStatus !== "OCCUPIED") {
      if (table) table.availabilityStatus = "OCCUPIED";
      tableModel
        .updateOne(
          { _id: tableId, availabilityStatus: { $ne: "OCCUPIED" } },
          { $set: { availabilityStatus: "OCCUPIED" } }
        )
        .catch(() => {});
      const branchIdStr = branchId ? branchId.toString() : null;
      emitToBranch(branchIdStr, "table_updated", {
        tableId,
        availabilityStatus: "OCCUPIED",
      }, orgId);
    }

    // Targeted cache update: keep history/revenue/takeaway caches hot while editing PENDING carts!
    if (cart.status === "PENDING") {
      invalidateCartAndTableCaches(cart.organization || reqOrgId, tableId);
    } else {
      invalidateOrderRelatedCaches(cart.organization || reqOrgId, tableId);
    }
    setCartCache(cart.organization || reqOrgId, tableId, cart);

    return res.status(200).json({
      success: true,
      message: "Item added to cart",
      data: cart,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
}

async function getCart(req, res) {
  const { tableId } = req.params;
  const orgId = req.organizationId || req.user?.organizationId;

  try {
    // Sub-millisecond RAM cache hit for active table cart!
    const cacheKey = getCartCacheKey(orgId, tableId);
    const cachedCart = appCache.get(cacheKey);
    if (cachedCart !== undefined) {
      res.setHeader("X-Cache", "HIT");
      return res.status(200).json({
        success: true,
        data: cachedCart || {
          tableId,
          items: [],
          subtotal: 0,
          gstEnabled: true,
          gstAmount: 0,
          serviceCharge: 0,
          totalAmount: 0,
          status: "PENDING",
        },
      });
    }

    const cartFilter = {
      tableId,
      isDeleted: { $ne: true },
      status: { $in: ["PENDING", "ORDERED", "PREPARING", "READY"] },
      ...(orgId ? { organization: orgId } : {}),
    };

    const [cart, tableMap] = await Promise.all([
      cartModel
        .findOne(cartFilter)
        .sort({ createdAt: -1 })
        .lean(),
      getTableLookupMap(orgId),
    ]);

    if (cart) {
      const mappedTable = tableMap.get(String(cart.tableId));
      if (mappedTable) {
        cart.tableId = mappedTable;
      }
      recalculateCart(cart);
    }

    // Cache result in RAM (including null for empty tables so repeat clicks are instant)
    appCache.set(cacheKey, cart || null, CART_CACHE_TTL_MS);

    // If no active items exist for this table, ensure table is marked AVAILABLE in background
    if (!cart || !cart.items || cart.items.length === 0) {
      tableModel
        .updateOne(
          { _id: tableId, availabilityStatus: "OCCUPIED" },
          { $set: { availabilityStatus: "AVAILABLE" } }
        )
        .catch(() => {});
    }

    res.setHeader("X-Cache", "MISS");
    return res.status(200).json({
      success: true,
      data: cart || {
        tableId,
        items: [],
        subtotal: 0,
        gstEnabled: true,
        gstAmount: 0,
        serviceCharge: 0,
        totalAmount: 0,
        status: "PENDING",
      },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
}

async function getKitchenOrders(req, res) {
  try {
    // Multi-tenant branch resolution
    let targetBranch = req.query.branchId;
    if (targetBranch === "ALL" || targetBranch === "all") {
      targetBranch = null;
    }

    const isSuperAdmin = req.user?.systemRole === 'SUPER_ADMIN';
    const isOwnerOrAdmin = req.user?.organizationRole === 'OWNER' || req.user?.organizationRole === 'ADMIN' || req.user?.role === 'Admin';
    const isManager = req.user?.organizationRole === 'MANAGER' || req.user?.role === 'Manager';
    const staffBranch = req.user?.branch || req.user?.branchId;

    // Strict security enforcement: Only Staff is locked to their assigned branch (Admin and Manager have multi-branch access)
    if (!isSuperAdmin && !isOwnerOrAdmin && !isManager && staffBranch) {
      targetBranch = staffBranch;
    }

    const cacheKey = `kitchen:${req.user?.organizationId ? String(req.user.organizationId) : "ALL"}:${targetBranch ? String(targetBranch) : "ALL"}`;
    const cachedKitchen = appCache.get(cacheKey);
    if (cachedKitchen) {
      res.setHeader("X-Cache", "HIT");
      return res.status(200).json({
        success: true,
        data: cachedKitchen,
      });
    }

    // Query active kitchen orders (PENDING with items, ORDERED, PREPARING, READY)
    let query = {
      isDeleted: { $ne: true },
      status: { $in: ["PENDING", "ORDERED", "PREPARING", "READY"] },
      kitchenStatus: { $ne: "SERVED" },
      "items.0": { $exists: true },
    };

    if (req.user?.organizationId) {
      query.organization = req.user.organizationId;
    }

    const [rawOrders, tableMap] = await Promise.all([
      cartModel
        .find(query)
        .select("_id orderNumber orderType tableId roomNumber customerName branchId items status kitchenStatus notes startedAt readyAt createdAt updatedAt")
        .sort({ createdAt: 1 })
        .lean(),
      getTableLookupMap(req.user?.organizationId),
    ]);

    // Attach cached table->area->branch objects in memory (0 extra DB populates!)
    const orders = rawOrders.map((order) => {
      if (order.tableId) {
        const mapped = tableMap.get(String(order.tableId));
        if (mapped) {
          order.tableId = mapped;
        }
      }
      return order;
    });

    // Multi-tenant branch filtering: direct branch, table branch, or fallback for organization orders
    const filteredOrders = orders.filter((order) => {
      if (!targetBranch || targetBranch === "ALL" || targetBranch === "all") return true;
      const directBranch = order.branchId ? order.branchId.toString() : null;
      const tableBranch =
        order.tableId?.areaName?.branchName?._id?.toString() ||
        order.tableId?.areaName?.branchName?.toString() ||
        order.tableId?.branch?.toString();
      
      if (directBranch) {
        return directBranch === targetBranch.toString();
      }
      if (tableBranch) {
        return tableBranch === targetBranch.toString();
      }
      // If takeaway/order has no branch assigned, include it for the organization's branch context
      return true;
    });

    // Keep READY orders from the last 24 hours so stale days-old orders do not flood the KDS
    const cutoff24h = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const activeOrders = filteredOrders.filter((order) => {
      if (order.kitchenStatus === "READY" || order.status === "READY") {
        return new Date(order.createdAt) >= cutoff24h;
      }
      return true;
    });

    // Format output (already lean plain objects)
    const formattedOrders = activeOrders.map((order) => {
      if (!order.orderNumber) {
        order.orderNumber = `#${order._id.toString().slice(-4).toUpperCase()}`;
      }
      if (!order.kitchenStatus) {
        order.kitchenStatus =
          order.status === "PREPARING"
            ? "PREPARING"
            : order.status === "READY"
            ? "READY"
            : "NEW";
      }
      return order;
    });

    appCache.set(cacheKey, formattedOrders, 10000); // 10s cache (invalidated immediately on mutations)
    res.setHeader("X-Cache", "MISS");
    return res.status(200).json({
      success: true,
      data: formattedOrders,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
}

async function removeFromCart(req, res) {
  const { tableId, menuId, itemId } = req.body;
  const reqOrgId = req.organizationId || req.user?.organizationId;

  try {
    const cart = await cartModel.findOne({
      tableId,
      ...(reqOrgId ? { organization: reqOrgId } : {}),
      isDeleted: { $ne: true },
      status: { $in: ["PENDING", "ORDERED", "PREPARING", "READY"] },
    }).sort({ createdAt: -1 });

    if (!cart) {
      return res.status(404).json({
        success: false,
        message: "Cart not found",
      });
    }

    if (cart.billPrinted) {
      return res.status(403).json({
        success: false,
        code: "BILL_LOCKED",
        message: "Bill has already been printed. Items cannot be removed after printing the bill.",
      });
    }

    const itemToRemove = cart.items.find((item) => {
      if (itemId && item._id.toString() === itemId) return true;
      if (menuId && item.menuId && item.menuId.toString() === menuId) return true;
      return false;
    });

    if (itemToRemove) {
      cart.items.pull(itemToRemove._id);
    } else {
      cart.items = cart.items.filter((item) => {
        if (itemId && item._id.toString() === itemId) return false;
        if (menuId && item.menuId && item.menuId.toString() === menuId) return false;
        return true;
      });
    }

    recalculateCart(cart);

    if (cart.items.length === 0) {
      cart.status = "CANCELLED";
      cart.kitchenStatus = "SERVED";
    }

    await cart.save();
    invalidateOrderRelatedCaches(cart.organization || req.user?.organizationId);

    const branchIdStr = cart.branchId ? cart.branchId.toString() : null;

    if (cart.items.length === 0) {
      await tableModel.updateOne(
        { _id: tableId },
        { $set: { availabilityStatus: "AVAILABLE" } }
      );
      emitToBranch(branchIdStr, "table_updated", {
        tableId,
        availabilityStatus: "AVAILABLE",
      });
      emitToBranch(branchIdStr, "order_updated", {
        orderId: cart._id,
        status: "CANCELLED",
        kitchenStatus: "SERVED",
      });
    } else if (cart.status !== "PENDING") {
      emitToBranch(branchIdStr, "order_updated", {
        orderId: cart._id,
        branchId: branchIdStr,
        status: cart.status,
        kitchenStatus: cart.kitchenStatus,
        items: cart.items,
      });
    }

    return res.status(200).json({
      success: true,
      message: "Item removed from cart",
      data: cart,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
}

async function updateItemQuantity(req, res) {
  const { tableId, itemId, action } = req.body; // action: 'increase' | 'decrease'

  try {
    if (!tableId || !itemId) {
      return res.status(400).json({
        success: false,
        message: "tableId and itemId are required",
      });
    }

    const reqOrgId = req.organizationId || req.user?.organizationId;
    const cart = await cartModel.findOne({
      tableId,
      ...(reqOrgId ? { organization: reqOrgId } : {}),
      isDeleted: { $ne: true },
      status: { $in: ["PENDING", "ORDERED", "PREPARING", "READY"] },
    }).sort({ createdAt: -1 });

    if (!cart) {
      return res.status(404).json({
        success: false,
        message: "Cart not found",
      });
    }

    const item = cart.items.id(itemId) || cart.items.find((i) => i._id.toString() === itemId || i.menuId?.toString() === itemId);

    if (!item) {
      return res.status(404).json({
        success: false,
        message: "Item not found in cart",
      });
    }

    if (action === "decrease") {
      if (cart.billPrinted) {
        return res.status(403).json({
          success: false,
          code: "BILL_LOCKED",
          message: "Bill has already been printed. Item quantities cannot be reduced or removed after billing.",
        });
      }
      if (item.quantity > 1) {
        item.quantity -= 1;
        if (cart.status !== "PENDING") {
          item.kitchenStatus = "NEW";
        }
      } else {
        // Quantity is 1; pull the subdocument cleanly to avoid min: 1 validation error
        cart.items.pull(item._id);
      }
    } else {
      item.quantity += 1;
      if (cart.status !== "PENDING") {
        item.kitchenStatus = "NEW";
      }
    }

    recalculateCart(cart);

    if (cart.items.length === 0) {
      cart.status = "CANCELLED";
      cart.kitchenStatus = "SERVED";
    }

    await cart.save();
    const cartOrgId = cart.organization || req.organizationId || req.user?.organizationId;
    if (cart.status === "PENDING") {
      invalidateCartAndTableCaches(cartOrgId, tableId);
    } else {
      invalidateOrderRelatedCaches(cartOrgId, tableId);
    }
    if (cart.items.length > 0) {
      setCartCache(cartOrgId, tableId, cart);
    } else {
      clearCartCache(cartOrgId, tableId);
    }

    const branchIdStr = cart.branchId ? cart.branchId.toString() : null;

    if (cart.items.length === 0) {
      tableModel
        .updateOne(
          { _id: tableId },
          { $set: { availabilityStatus: "AVAILABLE" } }
        )
        .catch(() => {});
      emitToBranch(branchIdStr, "table_updated", {
        tableId,
        availabilityStatus: "AVAILABLE",
      }, cartOrgId);
      emitToBranch(branchIdStr, "order_updated", {
        orderId: cart._id,
        status: "CANCELLED",
        kitchenStatus: "SERVED",
      }, cartOrgId);
    } else if (cart.status !== "PENDING") {
      emitToBranch(branchIdStr, "order_updated", {
        orderId: cart._id,
        branchId: branchIdStr,
        status: cart.status,
        kitchenStatus: cart.kitchenStatus,
        items: cart.items,
      }, cartOrgId);
    }

    return res.status(200).json({
      success: true,
      message: "Quantity updated",
      data: cart,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
}

async function cancelOrder(req, res) {
  const { tableId, orderId, reason } = req.body;

  try {
    let cart = null;
    if (orderId) {
      cart = await cartModel.findById(orderId);
    } else if (tableId) {
      cart = await cartModel.findOne({
        tableId,
        status: { $in: ["PENDING", "ORDERED", "PREPARING", "READY"] },
      }).sort({ createdAt: -1 });
    }

    if (cart && cart.billPrinted) {
      return res.status(403).json({
        success: false,
        code: "BILL_LOCKED",
        message: "Bill has already been printed. Order cannot be cancelled after printing the bill.",
      });
    }

    const targetTableId = tableId || cart?.tableId;

    if (cart) {
      cart.status = "CANCELLED";
      cart.kitchenStatus = "SERVED";
      if (reason) {
        cart.notes = (cart.notes ? cart.notes + " | " : "") + `Cancelled: ${reason}`;
      }
      await cart.save();

      const branchIdStr = cart.branchId ? cart.branchId.toString() : null;
      emitToBranch(branchIdStr, "order_updated", {
        orderId: cart._id,
        branchId: branchIdStr,
        status: "CANCELLED",
        kitchenStatus: "SERVED",
      });
    }

    if (targetTableId) {
      await tableModel.updateOne(
        { _id: targetTableId },
        { $set: { availabilityStatus: "AVAILABLE" } }
      );
      emitToBranch(null, "table_updated", {
        tableId: targetTableId,
        availabilityStatus: "AVAILABLE",
      });
    }

    return res.status(200).json({
      success: true,
      message: "Order / Bill cancelled successfully",
      data: cart,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
}

async function toggleGst(req, res) {
  const { tableId, gstEnabled } = req.body;
  const reqOrgId = req.organizationId || req.user?.organizationId;

  try {
    if (!tableId) {
      return res.status(400).json({
        success: false,
        message: "tableId is required",
      });
    }

    const cart = await cartModel.findOne({
      tableId,
      ...(reqOrgId ? { organization: reqOrgId } : {}),
      isDeleted: { $ne: true },
      status: { $in: ["PENDING", "ORDERED", "PREPARING", "READY"] },
    }).sort({ createdAt: -1 });

    if (!cart) {
      return res.status(404).json({
        success: false,
        message: "Cart not found",
      });
    }

    if (cart.billPrinted) {
      return res.status(403).json({
        success: false,
        code: "BILL_LOCKED",
        message: "Bill has already been printed. GST cannot be changed after billing.",
      });
    }

    cart.gstEnabled = gstEnabled !== undefined ? Boolean(gstEnabled) : !cart.gstEnabled;
    recalculateCart(cart);
    await cart.save();
    setCartCache(cart.organization || reqOrgId, tableId, cart);

    return res.status(200).json({
      success: true,
      message: "GST preference updated",
      data: cart,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
}

async function takeOrder(req, res) {
  const { tableId } = req.body;
  const reqOrgId = req.organizationId || req.user?.organizationId;

  try {
    if (!tableId) {
      return res.status(400).json({
        success: false,
        message: "tableId is required",
      });
    }

    // Run cart lookup and RAM table map lookup in parallel (1 DB read instead of 4!)
    const [cart, tableMap] = await Promise.all([
      cartModel.findOne({
        tableId,
        ...(reqOrgId ? { organization: reqOrgId } : {}),
        isDeleted: { $ne: true },
        status: { $in: ["PENDING", "ORDERED", "PREPARING", "READY"] },
      }).sort({ createdAt: -1 }),
      getTableLookupMap(reqOrgId),
    ]);

    if (!cart || cart.items.length === 0) {
      return res.status(400).json({
        success: false,
        message: "Cart is empty",
      });
    }

    const table = tableMap.get(String(tableId)) || null;

    // Determine branchId directly from RAM table cache
    const branchId =
      table?.areaName?.branchName?._id ||
      table?.areaName?.branchName ||
      table?.branch ||
      cart.branchId ||
      req.user?.branch ||
      null;

    cart.status = "ORDERED";
    cart.kitchenStatus = "NEW";
    if (!cart.orderNumber) {
      cart.orderNumber = `#${cart._id.toString().slice(-4).toUpperCase()}`;
    }
    if (branchId) {
      cart.branchId = branchId;
    }

    // Mark all items as NEW for kitchen
    cart.items.forEach((item) => {
      item.kitchenStatus = "NEW";
    });

    recalculateCart(cart);

    // Save cart and mark table OCCUPIED in parallel (1 DB write roundtrip instead of 2!)
    const writeOps = [cart.save()];
    if (!table || table.availabilityStatus !== "OCCUPIED") {
      if (table) table.availabilityStatus = "OCCUPIED";
      writeOps.push(
        tableModel.updateOne(
          { _id: tableId, availabilityStatus: { $ne: "OCCUPIED" } },
          { $set: { availabilityStatus: "OCCUPIED" } }
        )
      );
    }
    await Promise.all(writeOps);

    const finalOrgId = cart.organization || reqOrgId;
    invalidateOrderRelatedCaches(finalOrgId, tableId);
    setCartCache(finalOrgId, tableId, cart);

    // Realtime Socket.IO emission to branch room
    const branchIdStr = branchId ? branchId.toString() : null;
    emitToBranch(branchIdStr, "kot_received", {
      orderId: cart._id,
      branchId: branchIdStr,
      orderNumber: cart.orderNumber,
      orderType: cart.orderType || "DINE-IN",
      tableNumber: table?.tableNumber || "",
      roomNumber: cart.roomNumber || "",
      items: cart.items.map((i) => ({
        name: i.name,
        quantity: i.quantity,
        price: i.price,
        isManual: i.isManual || false,
        notes: i.notes || "",
        kitchenStatus: i.kitchenStatus || "NEW",
      })),
      notes: cart.notes || "",
      status: "ORDERED",
      kitchenStatus: "NEW",
      createdAt: cart.createdAt || new Date(),
    }, finalOrgId);

    // Notify Table Grid of occupied status
    emitToBranch(branchIdStr, "table_updated", {
      tableId: table?._id || tableId,
      availabilityStatus: "OCCUPIED",
    }, finalOrgId);

    return res.status(200).json({
      success: true,
      message: "Order placed and table booked",
      data: cart,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
}

async function payOrder(req, res) {
  const { tableId, orderId, paymentMethod = "CASH" } = req.body;
  const reqOrgId = req.organizationId || req.user?.organizationId;

  try {
    if (!tableId && !orderId) {
      return res.status(400).json({
        success: false,
        message: "tableId or orderId is required",
      });
    }

    const orgScope = reqOrgId ? { organization: reqOrgId } : {};
    const query = orderId
      ? { _id: orderId, ...orgScope }
      : {
          tableId,
          ...orgScope,
          isDeleted: { $ne: true },
          status: { $in: ["PENDING", "ORDERED", "PREPARING", "READY"] },
        };

    const [cart, tableMap] = await Promise.all([
      cartModel.findOne(query).sort({ createdAt: -1 }),
      getTableLookupMap(reqOrgId),
    ]);

    if (!cart) {
      // If order was already paid, ensure table is marked available and return success
      const completedQuery = orderId
        ? { _id: orderId, ...orgScope }
        : { tableId, ...orgScope, status: "COMPLETED" };
      const alreadyPaidCart = await cartModel.findOne(completedQuery).sort({ updatedAt: -1 }).lean();

      if (alreadyPaidCart) {
        const targetTId = tableId || alreadyPaidCart.tableId;
        if (targetTId) {
          clearCartCache(reqOrgId, targetTId);
          tableModel
            .updateOne(
              { _id: targetTId },
              { $set: { availabilityStatus: "AVAILABLE" } }
            )
            .catch(() => {});
          emitToBranch(alreadyPaidCart.branchId ? String(alreadyPaidCart.branchId) : null, "table_updated", {
            tableId: targetTId,
            availabilityStatus: "AVAILABLE",
          }, reqOrgId);
        }
        return res.status(200).json({
          success: true,
          message: `Payment already completed and table is available`,
          data: alreadyPaidCart,
        });
      }

      return res.status(404).json({
        success: false,
        message: "Active order not found",
      });
    }

    cart.status = "COMPLETED";
    cart.kitchenStatus = "SERVED";
    cart.paymentMethod = paymentMethod.toUpperCase();
    cart.paidAt = new Date();
    recalculateCart(cart);

    const targetTableId = tableId || cart.tableId;
    const table = targetTableId ? tableMap.get(String(targetTableId)) || null : null;

    // Save completed cart and free table in ONE parallel DB roundtrip (instead of 5 sequential roundtrips!)
    const parallelWrites = [cart.save()];
    if (targetTableId) {
      if (table) table.availabilityStatus = "AVAILABLE";
      parallelWrites.push(
        tableModel.updateOne(
          { _id: targetTableId },
          { $set: { availabilityStatus: "AVAILABLE" } }
        )
      );
    }
    await Promise.all(parallelWrites);

    const finalOrgId = cart.organization || reqOrgId;
    invalidateOrderRelatedCaches(finalOrgId, targetTableId);

    // Close any stray open draft orders for this table asynchronously in background
    if (targetTableId) {
      cartModel
        .updateMany(
          {
            tableId: targetTableId,
            _id: { $ne: cart._id },
            status: { $in: ["PENDING", "ORDERED", "PREPARING", "READY"] },
          },
          {
            $set: {
              status: "COMPLETED",
              kitchenStatus: "SERVED",
              paidAt: new Date(),
              paymentMethod: paymentMethod.toUpperCase(),
            },
          }
        )
        .catch(() => {});
    }

    const branchId =
      cart.branchId ||
      table?.areaName?.branchName?._id ||
      table?.areaName?.branchName ||
      table?.branch ||
      req.user?.branch ||
      null;

    const branchIdStr = branchId ? branchId.toString() : null;

    // Realtime notification of completed order and freed table
    emitToBranch(branchIdStr, "order_updated", {
      orderId: cart._id,
      branchId: branchIdStr,
      status: "COMPLETED",
      kitchenStatus: "SERVED",
      paymentMethod: cart.paymentMethod,
    }, finalOrgId);

    if (targetTableId) {
      emitToBranch(branchIdStr, "table_updated", {
        tableId: targetTableId,
        availabilityStatus: "AVAILABLE",
      }, finalOrgId);
    }

    return res.status(200).json({
      success: true,
      message: `Payment completed via ${cart.paymentMethod} and table is now available`,
      data: cart,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
}

async function updateKitchenOrderStatus(req, res) {
  const { id } = req.params;
  const { status } = req.body;
  const allowedStatuses = ["PREPARING", "READY", "SERVED", "CANCELLED"];

  try {
    if (!allowedStatuses.includes(status)) {
      return res.status(400).json({
        success: false,
        message: `Invalid kitchen order status. Allowed: ${allowedStatuses.join(", ")}`,
      });
    }

    const reqOrgId = req.organizationId || req.user?.organizationId;
    const order = await cartModel
      .findOne({
        _id: id,
        ...(reqOrgId ? { organization: reqOrgId } : {}),
        isDeleted: { $ne: true },
      })
      .populate({
        path: "tableId",
        select: "tableNumber areaName",
        populate: {
          path: "areaName",
          select: "branchName",
        },
      });

    if (!order) {
      return res.status(404).json({
        success: false,
        message: "Active kitchen order not found",
      });
    }

    const now = new Date();
    if (status === "PREPARING") {
      order.kitchenStatus = "PREPARING";
      if (order.status !== "COMPLETED") {
        order.status = "PREPARING";
      }
      if (!order.startedAt) order.startedAt = now;
      order.items.forEach((item) => {
        if (item.kitchenStatus === "NEW" || !item.kitchenStatus) {
          item.kitchenStatus = "PREPARING";
        }
      });
    } else if (status === "READY") {
      order.kitchenStatus = "READY";
      if (order.status !== "COMPLETED") {
        order.status = "READY";
      }
      if (!order.readyAt) order.readyAt = now;
      order.items.forEach((item) => {
        item.kitchenStatus = "READY";
      });
    } else if (status === "SERVED") {
      order.kitchenStatus = "SERVED";
      order.servedAt = now;
      // If order was already paid upfront (e.g., pre-paid Takeaway), mark it COMPLETED on handover
      if (isOrderPaidDoc(order)) {
        order.status = "COMPLETED";
      }
      order.items.forEach((item) => {
        item.kitchenStatus = "SERVED";
      });
    } else if (status === "CANCELLED") {
      order.kitchenStatus = "SERVED";
      order.status = "CANCELLED";
    }

    await order.save();
    invalidateOrderRelatedCaches(order.organization || req.user?.organizationId);

    const branchId =
      order.branchId ||
      order.tableId?.areaName?.branchName?._id ||
      order.tableId?.areaName?.branchName ||
      req.user?.branch ||
      null;

    const branchIdStr = branchId ? branchId.toString() : null;

    // Realtime broadcast to branch room
    emitToBranch(branchIdStr, "order_updated", {
      orderId: order._id,
      branchId: branchIdStr,
      status: order.status,
      kitchenStatus: order.kitchenStatus,
      startedAt: order.startedAt,
      readyAt: order.readyAt,
      servedAt: order.servedAt,
    });

    return res.status(200).json({
      success: true,
      message: `Order status updated to ${status}`,
      data: order,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
}

async function getOrderHistory(req, res) {
  try {
    const { status, startDate, endDate, limit } = req.query;
    const orgId = req.user?.organizationId || null;

    let targetBranch = req.query.branchId;
    if (targetBranch === "ALL" || targetBranch === "all") targetBranch = null;
    const isSuperAdmin = req.user?.systemRole === 'SUPER_ADMIN';
    const isOwnerOrAdmin = req.user?.organizationRole === 'OWNER' || req.user?.organizationRole === 'ADMIN' || req.user?.role === 'Admin';
    const isManager = req.user?.organizationRole === 'MANAGER' || req.user?.role === 'Manager';
    const staffBranch = req.user?.branch || req.user?.branchId;

    // Only Staff is locked to their designated branch (Admin & Manager can view all)
    if (!isSuperAdmin && !isOwnerOrAdmin && !isManager && staffBranch) {
      targetBranch = staffBranch;
    }

    const canViewFinances = isSuperAdmin || isOwnerOrAdmin;
    // Cap maximum bulk row payload at 500 records per request (KPI summary always aggregates 100% of matching orders!)
    const maxDocs = Math.min(Math.max(parseInt(limit, 10) || 200, 1), 500);

    // Check high-speed server memory cache first (< 2ms!)
    const cacheKey = `history:${orgId ? String(orgId) : "ALL"}:${targetBranch ? String(targetBranch) : "ALL"}:${status || "ALL"}:${startDate || ""}:${endDate || ""}:${canViewFinances ? "fin" : "ops"}:${maxDocs}`;
    const cachedResponse = appCache.get(cacheKey);
    if (cachedResponse) {
      res.setHeader("X-Cache", "HIT");
      res.setHeader("Cache-Control", "private, max-age=15, stale-while-revalidate=60");
      return res.status(200).json(cachedResponse);
    }

    // Fetch RAM-cached table map first so branch filter also includes legacy orders whose branch lives on tableId
    const tableMap = await getTableLookupMap(orgId);

    const filter = buildOrderMatchFilter({
      orgId,
      targetBranch,
      tableMap,
      status,
      startDate,
      endDate,
      includeEmptyDrafts: false,
    });

    // Exact IST (Asia/Kolkata) calendar boundaries regardless of server UTC timezone
    const {
      startOfToday,
      endOfToday,
      startOfYesterday,
      endOfYesterday,
      startOfMonth,
      endOfMonth,
    } = getIstDateRanges();
    const minDate = startOfYesterday < startOfMonth ? startOfYesterday : startOfMonth;

    // Cached IST revenue glance (Today / Yesterday / This Month)
    const revCacheKey = `rev:${orgId ? String(orgId) : "ALL"}:${targetBranch ? String(targetBranch) : "ALL"}`;
    const cachedRev = canViewFinances ? appCache.get(revCacheKey) : null;

    const revMatchFilter = buildOrderMatchFilter({
      orgId,
      targetBranch,
      tableMap,
      status: "COMPLETED", // Uses PAID_ORDER_MATCH_CLAUSE (includes Completed + pre-paid Takeaway!)
      startDate: minDate,
      endDate: endOfMonth,
      includeEmptyDrafts: false,
    });

    // Run paginated rows + FULL exact summary aggregation + (optional) IST revenue glance in parallel!
    const [rawOrders, fullSummaryAgg, revAgg] = await Promise.all([
      cartModel
        .find(filter)
        .select("_id orderNumber orderType tableId items.name items.price items.quantity items._id subtotal gstAmount totalAmount paymentMethod paidAt status kitchenStatus notes billPrinted createdAt updatedAt")
        .sort({ createdAt: -1 })
        .limit(maxDocs)
        .lean(),
      cartModel.aggregate([
        { $match: filter },
        {
          $group: {
            _id: null,
            totalOrders: { $sum: 1 },
            totalRevenue: {
              $sum: {
                $cond: [IS_PAID_ORDER_EXPR, { $ifNull: ["$totalAmount", 0] }, 0],
              },
            },
            completedCount: {
              $sum: {
                $cond: [IS_PAID_ORDER_EXPR, 1, 0],
              },
            },
            cancelledCount: {
              $sum: {
                $cond: [{ $eq: ["$status", "CANCELLED"] }, 1, 0],
              },
            },
            activeCount: {
              $sum: {
                $cond: [
                  {
                    $and: [
                      { $not: [IS_PAID_ORDER_EXPR] },
                      { $in: ["$status", ["PENDING", "ORDERED", "PREPARING", "READY"]] },
                    ],
                  },
                  1,
                  0,
                ],
              },
            },
          },
        },
      ]),
      canViewFinances && !cachedRev
        ? cartModel.aggregate([
            { $match: revMatchFilter },
            {
              $group: {
                _id: null,
                thisMonthRevenue: {
                  $sum: {
                    $cond: [
                      { $and: [{ $gte: ["$createdAt", startOfMonth] }, { $lte: ["$createdAt", endOfMonth] }] },
                      { $ifNull: ["$totalAmount", 0] },
                      0,
                    ],
                  },
                },
                todayRevenue: {
                  $sum: {
                    $cond: [
                      { $and: [{ $gte: ["$createdAt", startOfToday] }, { $lte: ["$createdAt", endOfToday] }] },
                      { $ifNull: ["$totalAmount", 0] },
                      0,
                    ],
                  },
                },
                yesterdayRevenue: {
                  $sum: {
                    $cond: [
                      { $and: [{ $gte: ["$createdAt", startOfYesterday] }, { $lte: ["$createdAt", endOfYesterday] }] },
                      { $ifNull: ["$totalAmount", 0] },
                      0,
                    ],
                  },
                },
              },
            },
          ])
        : Promise.resolve(null),
    ]);

    // Attach table info in-memory in O(N) (zero extra DB queries!)
    const orders = rawOrders.map((o) => {
      if (o.tableId) {
        const mapped = tableMap.get(String(o.tableId));
        if (mapped) {
          return { ...o, tableId: mapped };
        }
      }
      return o;
    });

    const summaryRow = Array.isArray(fullSummaryAgg) && fullSummaryAgg[0] ? fullSummaryAgg[0] : {};
    const totalOrders = Number(summaryRow.totalOrders) || 0;
    const completedCount = Number(summaryRow.completedCount) || 0;
    const activeCount = Number(summaryRow.activeCount) || 0;
    const cancelledCount = Number(summaryRow.cancelledCount) || 0;
    const totalRevenue = canViewFinances ? Math.round((Number(summaryRow.totalRevenue) || 0) * 100) / 100 : null;

    let revSummary = cachedRev;
    if (canViewFinances && !revSummary) {
      const revRow = Array.isArray(revAgg) && revAgg[0] ? revAgg[0] : {};
      revSummary = {
        todayRevenue: Math.round((Number(revRow.todayRevenue) || 0) * 100) / 100,
        yesterdayRevenue: Math.round((Number(revRow.yesterdayRevenue) || 0) * 100) / 100,
        thisMonthRevenue: Math.round((Number(revRow.thisMonthRevenue) || 0) * 100) / 100,
      };
      appCache.set(revCacheKey, revSummary, 60 * 1000);
    }

    const todayRevenue = canViewFinances ? revSummary?.todayRevenue || 0 : 0;
    const yesterdayRevenue = canViewFinances ? revSummary?.yesterdayRevenue || 0 : 0;
    const thisMonthRevenue = canViewFinances ? revSummary?.thisMonthRevenue || 0 : 0;

    const payload = {
      success: true,
      data: orders,
      summary: {
        totalOrders,
        completedCount,
        totalRevenue,
        canViewFinances,
        activeCount,
        cancelledCount,
        todayRevenue,
        yesterdayRevenue,
        thisMonthRevenue,
        returnedOrders: orders.length,
        isTruncated: totalOrders > orders.length,
        timezone: APP_TIMEZONE_NAME,
      },
    };

    appCache.set(cacheKey, payload, 45 * 1000); // 45s cache (invalidated immediately on any order mutation)
    res.setHeader("X-Cache", "MISS");
    res.setHeader("Cache-Control", "private, max-age=15, stale-while-revalidate=60");
    return res.status(200).json(payload);
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
}

// Dedicated Finance & Sales Analytics endpoint — 100% server-aggregated across ALL matching orders (never truncated by row limit!)
async function getFinanceAnalytics(req, res) {
  try {
    const isSuperAdmin = req.user?.systemRole === "SUPER_ADMIN";
    const isOwnerOrAdmin =
      req.user?.organizationRole === "OWNER" ||
      req.user?.organizationRole === "ADMIN" ||
      req.user?.role === "Admin";

    if (!isSuperAdmin && !isOwnerOrAdmin) {
      return res.status(403).json({
        success: false,
        message: "Access denied. Finance analytics are restricted to Administrators and Owners.",
      });
    }

    const orgId = req.user?.organizationId || null;
    let targetBranch = req.query.branchId;
    if (!targetBranch || targetBranch === "ALL" || targetBranch === "all") targetBranch = null;

    const rawDateFilter = String(req.query.dateFilter || "MONTH").toUpperCase();
    const allowedFilters = ["TODAY", "YESTERDAY", "WEEK", "MONTH", "ALL"];
    const dateFilter = allowedFilters.includes(rawDateFilter) ? rawDateFilter : "MONTH";
    const ledgerLimit = Math.min(Math.max(parseInt(req.query.limit, 10) || 500, 1), 500);

    const { startDate: qsStart, endDate: qsEnd } = req.query;

    const cacheKey = `finance:${orgId ? String(orgId) : "ALL"}:${targetBranch ? String(targetBranch) : "ALL"}:${dateFilter}:${qsStart || ""}:${qsEnd || ""}:${ledgerLimit}`;
    const cached = appCache.get(cacheKey);
    if (cached) {
      res.setHeader("X-Cache", "HIT");
      res.setHeader("Cache-Control", "private, max-age=15, stale-while-revalidate=45");
      return res.status(200).json(cached);
    }

    // Resolve IST date window unless explicit startDate/endDate query params were passed
    const ranges = getIstDateRanges();
    let startDate = qsStart || null;
    let endDate = qsEnd || null;

    if (!startDate && !endDate) {
      if (dateFilter === "TODAY") {
        startDate = ranges.startOfToday;
        endDate = ranges.endOfToday;
      } else if (dateFilter === "YESTERDAY") {
        startDate = ranges.startOfYesterday;
        endDate = ranges.endOfYesterday;
      } else if (dateFilter === "WEEK") {
        startDate = ranges.startOfWeek;
        endDate = ranges.endOfToday;
      } else if (dateFilter === "MONTH") {
        startDate = ranges.startOfMonth;
        endDate = ranges.endOfMonth;
      }
    }

    const tableMap = await getTableLookupMap(orgId);
    const matchFilter = buildOrderMatchFilter({
      orgId,
      targetBranch,
      tableMap,
      status: "ALL",
      startDate,
      endDate,
      includeEmptyDrafts: false,
    });

    const upperOrderType = { $toUpper: { $ifNull: ["$orderType", "DINE-IN"] } };
    const upperPayment = { $toUpper: { $ifNull: ["$paymentMethod", "CASH"] } };
    const isTakeawayExpr = { $gte: [{ $indexOfCP: [upperOrderType, "TAKEAWAY"] }, 0] };
    const isDeliveryExpr = { $gte: [{ $indexOfCP: [upperOrderType, "DELIVERY"] }, 0] };
    const isCardExpr = { $gte: [{ $indexOfCP: [upperPayment, "CARD"] }, 0] };
    const isUpiExpr = {
      $or: [
        { $gte: [{ $indexOfCP: [upperPayment, "UPI"] }, 0] },
        { $gte: [{ $indexOfCP: [upperPayment, "ONLINE"] }, 0] },
        { $gte: [{ $indexOfCP: [upperPayment, "SCAN"] }, 0] },
        { $gte: [{ $indexOfCP: [upperPayment, "QR"] }, 0] },
      ],
    };
    const safeTotalExpr = { $ifNull: ["$totalAmount", 0] };
    const safeGstExpr = { $ifNull: ["$gstAmount", 0] };
    const safeNetExpr = {
      $cond: [
        { $gt: [{ $ifNull: ["$subtotal", 0] }, 0] },
        "$subtotal",
        { $max: [0, { $subtract: [safeTotalExpr, safeGstExpr] }] },
      ],
    };

    const [facetResult, rawLedgerOrders] = await Promise.all([
      cartModel.aggregate([
        { $match: matchFilter },
        {
          $facet: {
            overview: [
              {
                $group: {
                  _id: null,
                  totalOrders: { $sum: 1 },
                  completedCount: { $sum: { $cond: [IS_PAID_ORDER_EXPR, 1, 0] } },
                  cancelledCount: { $sum: { $cond: [{ $eq: ["$status", "CANCELLED"] }, 1, 0] } },
                  activeCount: {
                    $sum: {
                      $cond: [
                        {
                          $and: [
                            { $not: [IS_PAID_ORDER_EXPR] },
                            { $in: ["$status", ["PENDING", "ORDERED", "PREPARING", "READY"]] },
                          ],
                        },
                        1,
                        0,
                      ],
                    },
                  },
                  grossRevenue: { $sum: { $cond: [IS_PAID_ORDER_EXPR, safeTotalExpr, 0] } },
                  totalGst: { $sum: { $cond: [IS_PAID_ORDER_EXPR, safeGstExpr, 0] } },
                  netRevenue: { $sum: { $cond: [IS_PAID_ORDER_EXPR, safeNetExpr, 0] } },

                  takeawaySales: {
                    $sum: { $cond: [{ $and: [IS_PAID_ORDER_EXPR, isTakeawayExpr] }, safeTotalExpr, 0] },
                  },
                  takeawayOrders: {
                    $sum: { $cond: [{ $and: [IS_PAID_ORDER_EXPR, isTakeawayExpr] }, 1, 0] },
                  },
                  deliverySales: {
                    $sum: {
                      $cond: [
                        { $and: [IS_PAID_ORDER_EXPR, { $not: [isTakeawayExpr] }, isDeliveryExpr] },
                        safeTotalExpr,
                        0,
                      ],
                    },
                  },
                  deliveryOrders: {
                    $sum: {
                      $cond: [
                        { $and: [IS_PAID_ORDER_EXPR, { $not: [isTakeawayExpr] }, isDeliveryExpr] },
                        1,
                        0,
                      ],
                    },
                  },
                  dineInSales: {
                    $sum: {
                      $cond: [
                        { $and: [IS_PAID_ORDER_EXPR, { $not: [isTakeawayExpr] }, { $not: [isDeliveryExpr] }] },
                        safeTotalExpr,
                        0,
                      ],
                    },
                  },
                  dineInOrders: {
                    $sum: {
                      $cond: [
                        { $and: [IS_PAID_ORDER_EXPR, { $not: [isTakeawayExpr] }, { $not: [isDeliveryExpr] }] },
                        1,
                        0,
                      ],
                    },
                  },

                  cardSales: {
                    $sum: { $cond: [{ $and: [IS_PAID_ORDER_EXPR, isCardExpr] }, safeTotalExpr, 0] },
                  },
                  upiSales: {
                    $sum: {
                      $cond: [
                        { $and: [IS_PAID_ORDER_EXPR, { $not: [isCardExpr] }, isUpiExpr] },
                        safeTotalExpr,
                        0,
                      ],
                    },
                  },
                  cashSales: {
                    $sum: {
                      $cond: [
                        { $and: [IS_PAID_ORDER_EXPR, { $not: [isCardExpr] }, { $not: [isUpiExpr] }] },
                        safeTotalExpr,
                        0,
                      ],
                    },
                  },
                },
              },
            ],
            topItems: [
              { $match: PAID_ORDER_MATCH_CLAUSE },
              { $unwind: "$items" },
              {
                $group: {
                  _id: { $trim: { input: { $ifNull: ["$items.name", "Unnamed"] } } },
                  quantity: { $sum: { $ifNull: ["$items.quantity", 1] } },
                  revenue: {
                    $sum: {
                      $multiply: [
                        { $ifNull: ["$items.price", 0] },
                        { $ifNull: ["$items.quantity", 1] },
                      ],
                    },
                  },
                },
              },
              { $sort: { revenue: -1 } },
              { $limit: 10 },
              {
                $project: {
                  _id: 0,
                  name: "$_id",
                  quantity: 1,
                  revenue: { $round: ["$revenue", 2] },
                },
              },
            ],
            dailyTrend: [
              { $match: PAID_ORDER_MATCH_CLAUSE },
              {
                $group: {
                  _id: {
                    $dateToString: {
                      format: "%Y-%m-%d",
                      date: "$createdAt",
                      timezone: APP_TIMEZONE_NAME,
                    },
                  },
                  amount: { $sum: safeTotalExpr },
                  orders: { $sum: 1 },
                },
              },
              { $sort: { _id: 1 } },
            ],
          },
        },
      ]),
      cartModel
        .find(matchFilter)
        .select("_id orderNumber orderType tableId roomNumber items.name items.price items.quantity items._id subtotal gstAmount totalAmount paymentMethod paidAt status kitchenStatus notes billPrinted createdAt updatedAt branchId")
        .sort({ createdAt: -1 })
        .limit(ledgerLimit)
        .lean(),
    ]);

    const facet = Array.isArray(facetResult) && facetResult[0] ? facetResult[0] : {};
    const ov = Array.isArray(facet.overview) && facet.overview[0] ? facet.overview[0] : {};

    const round2 = (n) => Math.round((Number(n) || 0) * 100) / 100;
    const grossRevenue = round2(ov.grossRevenue);
    const totalGst = round2(ov.totalGst);
    const netRevenue = round2(ov.netRevenue);
    const completedCount = Number(ov.completedCount) || 0;
    const activeCount = Number(ov.activeCount) || 0;
    const cancelledCount = Number(ov.cancelledCount) || 0;
    const totalOrders = Number(ov.totalOrders) || 0;
    const aov = completedCount > 0 ? Math.round(grossRevenue / completedCount) : 0;

    const dailyTrend = (facet.dailyTrend || []).map((row) => {
      const [yr, mo, dy] = String(row._id || "").split("-").map(Number);
      const labelDate = yr && mo && dy ? new Date(Date.UTC(yr, mo - 1, dy)) : null;
      const dayLabel = labelDate
        ? labelDate.toLocaleDateString("en-US", { month: "short", day: "numeric", timeZone: "UTC" })
        : row._id;
      return {
        dateKey: row._id,
        day: dayLabel,
        amount: round2(row.amount),
        orders: Number(row.orders) || 0,
      };
    });

    const orders = rawLedgerOrders.map((o) => {
      if (o.tableId) {
        const mapped = tableMap.get(String(o.tableId));
        if (mapped) {
          return { ...o, tableId: mapped };
        }
      }
      return o;
    });

    const payload = {
      success: true,
      metrics: {
        grossRevenue,
        netRevenue,
        totalGst,
        aov,
        completedCount,
        activeCount,
        cancelledCount,
        totalOrders,
        dineInSales: round2(ov.dineInSales),
        dineInOrders: Number(ov.dineInOrders) || 0,
        takeawaySales: round2(ov.takeawaySales),
        takeawayOrders: Number(ov.takeawayOrders) || 0,
        deliverySales: round2(ov.deliverySales),
        deliveryOrders: Number(ov.deliveryOrders) || 0,
        cashSales: round2(ov.cashSales),
        cardSales: round2(ov.cardSales),
        upiSales: round2(ov.upiSales),
        topItems: (facet.topItems || []).slice(0, 5),
        allTopItems: facet.topItems || [],
        dailyTrend,
      },
      meta: {
        dateFilter,
        startDate: startDate ? new Date(startDate).toISOString() : null,
        endDate: endDate ? new Date(endDate).toISOString() : null,
        totalMatchingOrders: totalOrders,
        returnedOrders: orders.length,
        ledgerTruncated: totalOrders > orders.length,
        timezone: APP_TIMEZONE_NAME,
      },
      data: orders,
    };

    appCache.set(cacheKey, payload, 30 * 1000);
    res.setHeader("X-Cache", "MISS");
    res.setHeader("Cache-Control", "private, max-age=15, stale-while-revalidate=45");
    return res.status(200).json(payload);
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
}

async function getPosStats(req, res) {
  try {
    const orgId = req.user?.organizationId;
    const isSuperAdmin = req.user?.systemRole === 'SUPER_ADMIN';
    const isOwnerOrAdmin = req.user?.organizationRole === 'OWNER' || req.user?.organizationRole === 'ADMIN' || req.user?.role === 'Admin';
    const canViewFinances = isSuperAdmin || isOwnerOrAdmin;

    const cacheKey = `stats:${orgId ? String(orgId) : "ALL"}:${canViewFinances ? "fin" : "ops"}`;
    const cached = appCache.get(cacheKey);
    if (cached) {
      res.setHeader("X-Cache", "HIT");
      return res.status(200).json({ success: true, data: cached });
    }

    const { startOfToday: startOfDay, startOfMonth } = getIstDateRanges();

    // Only scan this month's orders + any currently active orders (never full historical table!)
    let query = {
      isDeleted: { $ne: true },
      "items.0": { $exists: true },
      $or: [
        { createdAt: { $gte: startOfMonth } },
        { status: { $in: ["PENDING", "ORDERED", "PREPARING", "READY"] } },
      ],
    };
    if (orgId) query.organization = orgId;

    const orders = await cartModel
      .find(query)
      .select("status paidAt paymentMethod totalAmount orderType createdAt updatedAt")
      .lean();

    let totalSalesMonth = 0;
    let dineInSales = 0;
    let takeawaySales = 0;
    let deliverySales = 0;
    let dineInActiveCount = 0;
    let takeawayCountToday = 0;
    let deliveryActiveCount = 0;

    for (const o of orders) {
      const orderDate = new Date(o.createdAt || o.updatedAt);
      const isThisMonth = orderDate >= startOfMonth;
      const isToday = orderDate >= startOfDay;
      const amount = Number(o.totalAmount) || 0;
      const type = (o.orderType || "DINE-IN").toUpperCase();
      const isPaid = isOrderPaidDoc(o);
      const isActive = !isPaid && (o.status === "PENDING" || o.status === "ORDERED" || o.status === "PREPARING" || o.status === "READY");

      if (isPaid && isThisMonth) {
        totalSalesMonth += amount;
      }

      if (isToday) {
        if (type.includes("DINE")) {
          if (isPaid) dineInSales += amount;
        } else if (type.includes("TAKEAWAY")) {
          if (isPaid) takeawaySales += amount;
          takeawayCountToday++;
        } else if (type.includes("DELIVERY")) {
          if (isPaid) deliverySales += amount;
        }
      }

      if (isActive) {
        if (type.includes("DINE")) dineInActiveCount++;
        else if (type.includes("DELIVERY")) deliveryActiveCount++;
      }
    }

    const payload = {
      totalSalesMonth: canViewFinances ? Math.round(totalSalesMonth * 100) / 100 : null,
      dineInSales: canViewFinances ? Math.round(dineInSales * 100) / 100 : null,
      takeawaySales: canViewFinances ? Math.round(takeawaySales * 100) / 100 : null,
      deliverySales: canViewFinances ? Math.round(deliverySales * 100) / 100 : null,
      dineInActiveCount,
      takeawayCountToday,
      deliveryActiveCount,
      canViewFinances,
    };

    appCache.set(cacheKey, payload, 15000);
    res.setHeader("X-Cache", "MISS");
    return res.status(200).json({
      success: true,
      data: payload,
    });
  } catch (error) {
    return res.status(500).json({ success: false, message: error.message });
  }
}

async function releaseTable(req, res) {
  const { tableId } = req.params;

  try {
    if (!tableId) {
      return res.status(400).json({
        success: false,
        message: "tableId is required",
      });
    }

    const reqOrgId = req.organizationId || req.user?.organizationId;
    const orgScope = reqOrgId ? { organization: reqOrgId } : {};

    // Prevent releasing table without payment if a bill was already printed
    const activeCarts = await cartModel.find({
      tableId,
      ...orgScope,
      isDeleted: { $ne: true },
      status: { $in: ["PENDING", "ORDERED", "PREPARING", "READY"] },
    });

    if (activeCarts.some((c) => c.billPrinted)) {
      return res.status(403).json({
        success: false,
        code: "BILL_LOCKED",
        message: "Bill has already been printed for this table. Please settle payment to release the table.",
      });
    }

    const table = await tableModel
      .findOneAndUpdate(
        { _id: tableId, ...orgScope },
        { $set: { availabilityStatus: "AVAILABLE" } },
        { new: true }
      )
      .populate({
        path: "areaName",
        populate: { path: "branchName" },
      });

    if (!table) {
      return res.status(404).json({
        success: false,
        message: "Table not found",
      });
    }

    const now = new Date();
    for (const c of activeCarts) {
      if (c.status === "PENDING" && (!c.items || c.items.length === 0)) {
        await cartModel.deleteOne({ _id: c._id });
      } else {
        c.status = "CANCELLED";
        c.kitchenStatus = "SERVED";
        c.cancelledAt = now;
        c.notes = (c.notes ? c.notes + " | " : "") + "Table released without settlement";
        await c.save();
      }
    }

    const branchId =
      table?.areaName?.branchName?._id ||
      table?.areaName?.branchName ||
      table?.branch ||
      req.user?.branch ||
      null;

    const branchIdStr = branchId ? branchId.toString() : null;
    invalidateOrderRelatedCaches(table.organization || req.user?.organizationId);

    emitToBranch(branchIdStr, "table_updated", {
      tableId: table._id,
      availabilityStatus: "AVAILABLE",
    });

    return res.status(200).json({
      success: true,
      message: `Table ${table.tableNumber} released and marked available`,
      data: table,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
}

async function cancelOrder(req, res) {
  try {
    const orderId = req.params.orderId || req.body.orderId;
    const { tableId, reason } = req.body;
    const trimmedReason = typeof reason === "string" ? reason.trim() : "";
    const orgId = req.organizationId || req.user?.organizationId;
    const orgScope = orgId ? { organization: orgId } : {};

    let cart = null;
    if (orderId) {
      cart = await cartModel.findOne({ _id: orderId, ...orgScope });
    } else if (tableId) {
      cart = await cartModel
        .findOne({
          tableId,
          ...orgScope,
          status: { $in: ["PENDING", "ORDERED", "PREPARING", "READY"] },
        })
        .sort({ createdAt: -1 });
    }

    if (!cart) {
      return res.status(404).json({
        success: false,
        message: "Order not found or already settled/cancelled",
      });
    }

    if (cart.status === "COMPLETED") {
      return res.status(403).json({
        success: false,
        code: "ORDER_COMPLETED",
        message: "Paid/completed orders cannot be cancelled.",
      });
    }

    // Cancelling a printed bill is allowed ONLY with an explicit cancellation reason for audit trail
    if (cart.billPrinted && trimmedReason.length < 3) {
      return res.status(400).json({
        success: false,
        code: "CANCEL_REASON_REQUIRED",
        message: "Please enter a valid cancellation reason (minimum 3 characters) to cancel a printed bill.",
      });
    }

    const finalReason = trimmedReason || "Cancelled by user";
    const actor = req.user?.name || req.user?.email || "Staff";
    const auditPrefix = cart.billPrinted ? `Cancelled AFTER Bill Print (${actor})` : `Cancelled (${actor})`;

    const now = new Date();
    cart.status = "CANCELLED";
    cart.kitchenStatus = "SERVED";
    cart.cancelledAt = now;
    cart.notes = (cart.notes ? cart.notes + " | " : "") + `${auditPrefix}: ${finalReason}`;
    await cart.save();
    invalidateOrderRelatedCaches(cart.organization || req.user?.organizationId);

    const targetTableId = tableId || cart.tableId;
    if (targetTableId) {
      const freedTable = await tableModel
        .findByIdAndUpdate(
          targetTableId,
          { $set: { availabilityStatus: "AVAILABLE" } },
          { new: true }
        )
        .populate({
          path: "areaName",
          populate: { path: "branchName" },
        });

      const branchId =
        freedTable?.areaName?.branchName?._id ||
        freedTable?.areaName?.branchName ||
        freedTable?.branch ||
        req.user?.branch ||
        null;
      const branchIdStr = branchId ? branchId.toString() : null;

      emitToBranch(branchIdStr, "table_updated", {
        tableId: targetTableId,
        availabilityStatus: "AVAILABLE",
      });
    }

    const branchIdStr = (cart.branchId || req.user?.branch || "").toString() || null;
    emitToBranch(branchIdStr, "order_updated", {
      orderId: cart._id,
      status: "CANCELLED",
    });

    return res.status(200).json({
      success: true,
      message: `Order #${cart.orderNumber || cart._id.toString().slice(-6)} cancelled successfully`,
      data: cart,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
}


// =========================================================================
// TAKEAWAY / PARCEL ORDER CONTROLLERS
// =========================================================================

async function createTakeawayOrder(req, res) {
  const {
    customerName = "",
    customerPhone = "",
    items = [],
    notes = "",
    paymentMethod = "",
    gstEnabled = true,
    discount = 0,
    branchId: bodyBranchId,
  } = req.body;

  try {
    if (!Array.isArray(items) || items.length === 0) {
      return res.status(400).json({
        success: false,
        message: "At least one item is required for takeaway order",
      });
    }

    const orgId = req.user?.organizationId;
    let branchId =
      bodyBranchId ||
      req.headers["x-branch-id"] ||
      req.user?.branch ||
      req.user?.branchId ||
      null;

    // Fallback: If no branch provided, auto-assign to the organization's primary/only branch
    if (!branchId && orgId) {
      const defaultBranch = await branchModel.findOne({ organization: orgId }).sort({ createdAt: 1 });
      if (defaultBranch) {
        branchId = defaultBranch._id;
      }
    }

    // Calculate sequential token number for today (IST)
    const { startOfToday } = getIstDateRanges();

    const todayCount = await cartModel.countDocuments({
      ...(orgId ? { organization: orgId } : {}),
      orderType: "TAKEAWAY",
      createdAt: { $gte: startOfToday },
    });

    const tokenNum = String(todayCount + 1).padStart(2, "0");
    const orderNumber = `TK-${tokenNum}`;

    const subtotal = items.reduce(
      (sum, item) => sum + (Number(item.price) || 0) * (Number(item.quantity) || 1),
      0
    );
    const gstAmount = gstEnabled ? Math.round(subtotal * 0.05 * 100) / 100 : 0;
    const totalAmount = Math.max(0, Math.round((subtotal + gstAmount - (Number(discount) || 0)) * 100) / 100);

    const isPaid = Boolean(paymentMethod);

    const newCart = new cartModel({
      organization: orgId,
      branchId,
      orderType: "TAKEAWAY",
      orderNumber,
      customerName: customerName.trim(),
      customerPhone: customerPhone.trim(),
      notes: notes.trim(),
      items: items.map((i) => ({
        menuId: i.menuId || undefined,
        name: i.name,
        price: Number(i.price) || 0,
        quantity: Number(i.quantity) || 1,
        isManual: Boolean(i.isManual),
        kitchenStatus: "NEW",
        notes: i.notes || "",
      })),
      subtotal,
      gstEnabled,
      gstAmount,
      discount: Number(discount) || 0,
      totalAmount,
      paymentMethod: paymentMethod || "",
      paidAt: isPaid ? new Date() : undefined,
      status: "ORDERED",
      kitchenStatus: "NEW",
      startedAt: new Date(),
    });

    await newCart.save();
    invalidateOrderRelatedCaches(orgId);

    // Broadcast to kitchen & branch displays
    const branchIdStr = branchId ? branchId.toString() : null;
    emitToBranch(branchIdStr, "kot_received", {
      orderId: newCart._id,
      branchId: branchIdStr,
      orderNumber: newCart.orderNumber,
      orderType: "TAKEAWAY",
      customerName: newCart.customerName,
      customerPhone: newCart.customerPhone,
      items: newCart.items.map((i) => ({
        name: i.name,
        price: i.price,
        quantity: i.quantity,
        isManual: i.isManual || false,
        notes: i.notes || "",
        kitchenStatus: i.kitchenStatus || "NEW",
      })),
      notes: newCart.notes,
      status: "ORDERED",
      kitchenStatus: "NEW",
      createdAt: newCart.createdAt,
    });

    emitToBranch(branchIdStr, "order_updated", {
      orderId: newCart._id,
      branchId: branchIdStr,
      orderNumber: newCart.orderNumber,
      orderType: "TAKEAWAY",
      status: "ORDERED",
      kitchenStatus: "NEW",
    });

    return res.status(201).json({
      success: true,
      message: "Takeaway order created successfully",
      data: newCart,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
}

async function getTakeawayOrders(req, res) {
  try {
    const orgId = req.user?.organizationId;
    let targetBranch = req.query.branchId;
    if (targetBranch === "ALL" || targetBranch === "all") targetBranch = null;
    const isSuperAdmin = req.user?.systemRole === "SUPER_ADMIN";
    const isOwnerOrAdmin = req.user?.organizationRole === "OWNER" || req.user?.organizationRole === "ADMIN" || req.user?.role === "Admin";
    const isManager = req.user?.organizationRole === "MANAGER" || req.user?.role === "Manager";
    const staffBranch = req.user?.branch || req.user?.branchId;

    if (!isSuperAdmin && !isOwnerOrAdmin && !isManager && staffBranch) {
      targetBranch = staffBranch;
    }

    const cacheKey = `takeaway:${orgId ? String(orgId) : "ALL"}:${targetBranch ? String(targetBranch) : "ALL"}`;
    const cachedTakeaway = appCache.get(cacheKey);
    if (cachedTakeaway) {
      res.setHeader("X-Cache", "HIT");
      return res.status(200).json(cachedTakeaway);
    }

    const filter = {
      isDeleted: { $ne: true },
      orderType: "TAKEAWAY",
      ...(orgId ? { organization: orgId } : {}),
      ...(targetBranch ? { branchId: targetBranch } : {}),
    };

    const orders = await cartModel.find(filter).sort({ createdAt: -1 }).limit(200).lean();

    const todayStart = new Date();
    todayStart.setHours(0, 0, 0, 0);
    const todayOrders = orders.filter((o) => new Date(o.createdAt) >= todayStart);

    const todaySales = todayOrders
      .filter((o) => o.status === "COMPLETED")
      .reduce((sum, o) => sum + (o.totalAmount || 0), 0);
    const activeOrders = orders.filter((o) => ["ORDERED", "PREPARING", "READY"].includes(o.status));
    const readyOrders = orders.filter((o) => o.kitchenStatus === "READY" && o.status !== "COMPLETED");

    const takeawayPayload = {
      success: true,
      data: orders,
      metrics: {
        todaySales,
        totalToday: todayOrders.length,
        activeCount: activeOrders.length,
        readyCount: readyOrders.length,
      },
    };
    appCache.set(cacheKey, takeawayPayload, 15 * 1000);
    res.setHeader("X-Cache", "MISS");
    return res.status(200).json(takeawayPayload);
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
}

async function markBillPrinted(req, res) {
  const { tableId, orderId } = req.body;

  try {
    if (!tableId && !orderId) {
      return res.status(400).json({
        success: false,
        message: "tableId or orderId is required",
      });
    }

    const reqOrgId = req.organizationId || req.user?.organizationId;
    const orgScope = reqOrgId ? { organization: reqOrgId } : {};
    const query = orderId
      ? { _id: orderId, ...orgScope }
      : {
          tableId,
          ...orgScope,
          isDeleted: { $ne: true },
          status: { $in: ["PENDING", "ORDERED", "PREPARING", "READY"] },
        };

    const cart = await cartModel.findOne(query).sort({ createdAt: -1 });
    if (!cart || !cart.items || cart.items.length === 0) {
      return res.status(404).json({
        success: false,
        message: "Active order not found to bill",
      });
    }

    cart.billPrinted = true;
    if (!cart.billPrintedAt) {
      cart.billPrintedAt = new Date();
    }
    if (cart.status === "PENDING") {
      cart.status = "ORDERED";
    }
    if (!cart.orderNumber) {
      cart.orderNumber = `#${cart._id.toString().slice(-4).toUpperCase()}`;
    }

    recalculateCart(cart);
    const targetTableId = tableId || cart.tableId;

    const billWriteOps = [cart.save()];
    if (targetTableId) {
      billWriteOps.push(
        tableModel.updateOne(
          { _id: targetTableId, ...orgScope },
          { $set: { availabilityStatus: "OCCUPIED" } }
        )
      );
    }
    await Promise.all(billWriteOps);

    const finalOrgId = cart.organization || reqOrgId;
    invalidateOrderRelatedCaches(finalOrgId, targetTableId);
    setCartCache(finalOrgId, targetTableId, cart);

    const branchIdStr = cart.branchId ? cart.branchId.toString() : null;
    if (targetTableId) {
      emitToBranch(branchIdStr, "table_updated", {
        tableId: targetTableId,
        availabilityStatus: "OCCUPIED",
        billPrinted: true,
      });
    }

    return res.status(200).json({
      success: true,
      message: "Bill marked as printed and locked against item removal",
      data: cart,
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
}

async function softDeleteOrder(req, res) {
  try {
    const isSuperAdmin = req.user?.systemRole === "SUPER_ADMIN";
    const isOwnerOrAdmin =
      req.user?.organizationRole === "OWNER" ||
      req.user?.organizationRole === "ADMIN" ||
      req.user?.role === "Admin";

    if (!isSuperAdmin && !isOwnerOrAdmin) {
      return res.status(403).json({
        success: false,
        message: "Only admins are allowed to delete order history records.",
      });
    }

    const orderId = req.params.orderId || req.body.orderId;
    if (!orderId) {
      return res.status(400).json({
        success: false,
        message: "orderId is required",
      });
    }

    const filter = { _id: orderId };
    if (!isSuperAdmin && req.user?.organizationId) {
      filter.organization = req.user.organizationId;
    }

    const order = await cartModel.findOne(filter);
    if (!order || order.isDeleted) {
      return res.status(404).json({
        success: false,
        message: "Order not found or already deleted",
      });
    }

    const wasActive = ["PENDING", "ORDERED", "PREPARING", "READY"].includes(order.status);

    // Soft-delete: keep record intact in MongoDB for audit/DB archive, hide from UI & queries
    order.isDeleted = true;
    order.deletedAt = new Date();
    order.deletedBy = req.user?.userId || req.user?._id || null;
    order.deletedByName = req.user?.name || req.user?.email || "Admin";
    await order.save();

    // If the deleted order was actively occupying a table, free the table if no other active orders remain
    if (wasActive && order.tableId) {
      const remainingActive = await cartModel.exists({
        tableId: order.tableId,
        _id: { $ne: order._id },
        isDeleted: { $ne: true },
        status: { $in: ["PENDING", "ORDERED", "PREPARING", "READY"] },
        "items.0": { $exists: true },
      });

      if (!remainingActive) {
        const freedTable = await tableModel
          .findByIdAndUpdate(
            order.tableId,
            { $set: { availabilityStatus: "AVAILABLE" } },
            { new: true }
          )
          .populate({
            path: "areaName",
            populate: { path: "branchName" },
          });

        const branchId =
          freedTable?.areaName?.branchName?._id ||
          freedTable?.areaName?.branchName ||
          freedTable?.branch ||
          order.branchId ||
          req.user?.branch ||
          null;

        emitToBranch(branchId ? branchId.toString() : null, "table_updated", {
          tableId: order.tableId,
          availabilityStatus: "AVAILABLE",
        });
      }
    }

    invalidateOrderRelatedCaches(order.organization || req.user?.organizationId);

    const branchIdStr = (order.branchId || req.user?.branch || "").toString() || null;
    emitToBranch(branchIdStr, "order_updated", {
      orderId: order._id,
      isDeleted: true,
    });

    return res.status(200).json({
      success: true,
      message: `Order ${order.orderNumber || `#${order._id.toString().slice(-6).toUpperCase()}`} deleted from history`,
      data: { _id: order._id, isDeleted: true },
    });
  } catch (error) {
    return res.status(500).json({
      success: false,
      message: error.message,
    });
  }
}

module.exports = {
  addToCart,
  getCart,
  getKitchenOrders,
  getOrderHistory,
  getFinanceAnalytics,
  getPosStats,
  removeFromCart,
  updateItemQuantity,
  toggleGst,
  takeOrder,
  payOrder,
  markBillPrinted,
  updateKitchenOrderStatus,
  releaseTable,
  cancelOrder,
  softDeleteOrder,
  createTakeawayOrder,
  getTakeawayOrders,
};