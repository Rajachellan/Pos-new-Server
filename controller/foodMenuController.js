const menuModel = require('../model/foodMenuSchema');
const categoryModel = require('../model/categorySchema');
const { logAudit } = require('../utils/auditLogger');
const { appCache } = require('../utils/cache');

// High-Speed In-Memory Cache for Menus and Categories
const menuCache = new Map();
const categoryCache = new Map();
const CACHE_TTL_MS = 10 * 60 * 1000; // 10 minutes TTL (invalidated immediately on writes)

function invalidateMenuCache(orgId) {
  appCache.invalidatePrefix('menu_item:');
  if (orgId) {
    menuCache.delete(String(orgId));
    categoryCache.delete(String(orgId));
  } else {
    menuCache.clear();
    categoryCache.clear();
  }
}

// 1. Add Food Menu Item (Tenant-Scoped)
async function addMenuFun(req, res) {
  const { category, name, price, description, imageUrl, isAvailable, foodType } = req.body;
  const orgId = req.organizationId || req.user.organizationId;

  try {
    if (!category || !name || price === undefined) {
      return res.status(400).json({
        success: false,
        message: 'Category, name, and price are required',
      });
    }

    if (!orgId) {
      return res.status(403).json({
        success: false,
        message: 'Organization context required to add menu item',
      });
    }

    const catUpper = category.trim().toUpperCase();

    // Auto-register category in organization's category collection if not present
    await categoryModel.updateOne(
      { organization: orgId, name: catUpper },
      { $setOnInsert: { organization: orgId, name: catUpper, createdBy: req.user.userId } },
      { upsert: true }
    );

    const addMenu = new menuModel({
      organization: orgId,
      category: catUpper,
      name: name.trim(),
      price: Number(price),
      description: description ? description.trim() : '',
      imageUrl: imageUrl ? imageUrl.trim() : '',
      isAvailable: isAvailable !== undefined ? Boolean(isAvailable) : true,
      foodType: foodType ? String(foodType).toUpperCase() : '',
      createdBy: req.user.userId,
    });

    await addMenu.save();
    invalidateMenuCache(orgId);

    logAudit({
      req,
      action: 'MENU_ITEM_CREATED',
      module: 'food_menu',
      targetId: addMenu._id,
      description: `Dish "${addMenu.name}" added to menu under "${addMenu.category}"`,
    }).catch(() => {});

    return res.status(201).json({
      success: true,
      message: 'Menu Added Successfully',
      data: addMenu,
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: err.message,
    });
  }
}

// 2. Get Food Menu Items (Tenant-Scoped with High-Speed In-Memory Cache)
async function getMenuFun(req, res) {
  const orgId = req.organizationId || req.user.organizationId;

  try {
    const orgKey = orgId ? String(orgId) : 'ALL';
    const now = Date.now();
    const cached = menuCache.get(orgKey);
    if (cached && now - cached.timestamp < CACHE_TTL_MS) {
      res.setHeader('X-Cache', 'HIT');
      res.setHeader('Cache-Control', 'private, max-age=60, stale-while-revalidate=300');
      return res.status(200).json({
        success: true,
        message: 'Data Fetched (cached)',
        data: cached.data,
      });
    }

    const filter = orgId ? { organization: orgId } : {};

    const getData = await menuModel
      .find(filter)
      .select('_id name price category foodType isAvailable description imageUrl')
      .lean()
      .sort({ category: 1, name: 1 });

    menuCache.set(orgKey, { timestamp: now, data: getData });

    res.setHeader('X-Cache', 'MISS');
    res.setHeader('Cache-Control', 'private, max-age=60, stale-while-revalidate=300');
    return res.status(200).json({
      success: true,
      message: 'Data Fetched',
      data: getData,
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: err.message,
    });
  }
}

function escapeRegex(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isAccountAdmin(user) {
  if (!user) return false;
  return Boolean(
    user.isSuperAdmin ||
      user.isAdmin ||
      user.systemRole === 'SUPER_ADMIN' ||
      user.organizationRole === 'OWNER' ||
      user.organizationRole === 'ADMIN' ||
      user.role === 'Admin' ||
      user.role === 'Super-Admin'
  );
}

// 3. Update Menu Item
async function updateMenuFun(req, res) {
  if (!isAccountAdmin(req.user)) {
    return res.status(403).json({
      success: false,
      message: 'Only account administrators can edit menu items',
    });
  }
  const { id } = req.params;
  const { category, name, price, description, imageUrl, isAvailable, foodType } = req.body;
  const orgId = req.organizationId || req.user.organizationId;

  try {
    const item = await menuModel.findOne({
      _id: id,
      ...(orgId ? { organization: orgId } : {}),
    });

    if (!item) {
      return res.status(404).json({
        success: false,
        message: 'Menu item not found or inaccessible',
      });
    }

    if (category) {
      const catUpper = category.trim().toUpperCase();
      item.category = catUpper;
      if (orgId) {
        await categoryModel.updateOne(
          { organization: orgId, name: catUpper },
          {
            $setOnInsert: {
              organization: orgId,
              name: catUpper,
              createdBy: req.user?.userId || req.user?.id || req.user?._id || null,
            },
          },
          { upsert: true }
        );
      }
    }
    if (name) item.name = name.trim();
    if (price !== undefined) item.price = Number(price);
    if (description !== undefined) item.description = description.trim();
    if (imageUrl !== undefined) item.imageUrl = imageUrl.trim();
    if (isAvailable !== undefined) item.isAvailable = Boolean(isAvailable);
    if (foodType !== undefined) item.foodType = String(foodType).toUpperCase();

    await item.save();
    invalidateMenuCache(orgId);

    logAudit({
      req,
      action: 'MENU_ITEM_UPDATED',
      module: 'food_menu',
      targetId: item._id,
      description: `Dish "${item.name}" updated`,
    }).catch(() => {});

    return res.status(200).json({
      success: true,
      message: 'Menu item updated successfully',
      data: item,
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: err.message,
    });
  }
}

// 4. Delete Menu Item
async function deleteMenuFun(req, res) {
  if (!isAccountAdmin(req.user)) {
    return res.status(403).json({
      success: false,
      message: 'Only account administrators can delete menu items',
    });
  }
  const { id } = req.params;
  const orgId = req.organizationId || req.user.organizationId;

  try {
    const item = await menuModel.findOneAndDelete({
      _id: id,
      ...(orgId ? { organization: orgId } : {}),
    });

    if (!item) {
      return res.status(404).json({
        success: false,
        message: 'Menu item not found or inaccessible',
      });
    }

    invalidateMenuCache(orgId);

    logAudit({
      req,
      action: 'MENU_ITEM_DELETED',
      module: 'food_menu',
      targetId: id,
      description: `Dish "${item.name}" deleted from menu`,
    }).catch(() => {});

    return res.status(200).json({
      success: true,
      message: 'Menu item deleted successfully',
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: err.message,
    });
  }
}

// 5. Get Categories (Tenant-Scoped, Dynamic with High-Speed In-Memory Cache)
async function getCategoriesFun(req, res) {
  const orgId = req.organizationId || req.user.organizationId;
  try {
    const orgKey = orgId ? String(orgId) : 'ALL';
    const now = Date.now();
    const cached = categoryCache.get(orgKey);
    if (cached && now - cached.timestamp < CACHE_TTL_MS) {
      res.setHeader('X-Cache', 'HIT');
      res.setHeader('Cache-Control', 'private, max-age=60, stale-while-revalidate=300');
      return res.status(200).json({
        success: true,
        message: 'Categories fetched successfully (cached)',
        data: cached.data,
      });
    }

    const filter = orgId ? { organization: orgId } : {};

    // Fetch explicitly created categories and distinct categories concurrently in parallel
    const [explicitCategories, itemCategories] = await Promise.all([
      categoryModel.find(filter).lean().sort({ name: 1 }),
      menuModel.distinct('category', filter),
    ]);

    const categoryMap = new Map();
    explicitCategories.forEach((c) => {
      const upper = (c.name || '').toUpperCase().trim();
      if (upper) {
        categoryMap.set(upper, {
          _id: c._id,
          name: upper,
          description: c.description || '',
        });
      }
    });

    itemCategories.forEach((catStr) => {
      if (catStr && typeof catStr === 'string' && catStr.trim()) {
        const upper = catStr.toUpperCase().trim();
        if (!categoryMap.has(upper)) {
          categoryMap.set(upper, {
            _id: upper,
            name: upper,
            description: '',
          });
        }
      }
    });

    const result = Array.from(categoryMap.values()).sort((a, b) => a.name.localeCompare(b.name));
    categoryCache.set(orgKey, { timestamp: now, data: result });

    res.setHeader('X-Cache', 'MISS');
    res.setHeader('Cache-Control', 'private, max-age=60, stale-while-revalidate=300');
    return res.status(200).json({
      success: true,
      message: 'Categories fetched successfully',
      data: result,
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: err.message,
    });
  }
}

// 6. Add Category (Tenant-Scoped)
async function addCategoryFun(req, res) {
  const { name, description = '' } = req.body;
  const orgId = req.organizationId || req.user.organizationId;

  try {
    if (!name || !name.trim()) {
      return res.status(400).json({
        success: false,
        message: 'Category name is required',
      });
    }

    if (!orgId) {
      return res.status(403).json({
        success: false,
        message: 'Organization context required',
      });
    }

    const trimmedUpper = name.trim().toUpperCase();

    const existing = await categoryModel.findOne({
      organization: orgId,
      name: trimmedUpper,
    });

    if (existing) {
      return res.status(200).json({
        success: true,
        message: 'Category already exists',
        data: existing,
      });
    }

    const newCategory = new categoryModel({
      organization: orgId,
      name: trimmedUpper,
      description: description.trim(),
      createdBy: req.user?.userId || req.user?.id || req.user?._id || null,
    });

    await newCategory.save();
    invalidateMenuCache(orgId);

    await logAudit({
      req,
      action: 'CATEGORY_CREATED',
      module: 'food_menu',
      targetId: newCategory._id,
      description: `Category "${newCategory.name}" created`,
    });

    return res.status(201).json({
      success: true,
      message: 'Category created successfully',
      data: newCategory,
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: err.message,
    });
  }
}

// 7. Delete Category (Tenant-Scoped, Admin-Only)
async function deleteCategoryFun(req, res) {
  if (!isAccountAdmin(req.user)) {
    return res.status(403).json({
      success: false,
      message: 'Only account administrators can delete categories',
    });
  }
  const rawId = decodeURIComponent(req.params.id || '').trim();
  const orgId = req.organizationId || req.user.organizationId;
  const deleteDishes = req.query.deleteDishes === 'true' || req.body?.deleteDishes === true;

  try {
    if (!rawId) {
      return res.status(400).json({
        success: false,
        message: 'Category identifier is required',
      });
    }

    const isObjectId = /^[0-9a-fA-F]{24}$/.test(rawId);
    const orgScope = orgId ? { organization: orgId } : {};

    const deleted = isObjectId
      ? await categoryModel.findOneAndDelete({ ...orgScope, _id: rawId })
      : await categoryModel.findOneAndDelete({
          ...orgScope,
          name: { $regex: new RegExp(`^${escapeRegex(rawId)}$`, 'i') },
        });

    const catName = (deleted ? deleted.name : rawId).toUpperCase().trim();
    const catNameRegex = new RegExp(`^${escapeRegex(catName)}$`, 'i');

    let deletedItemsCount = 0;
    let reassignedItemsCount = 0;

    if (deleteDishes) {
      const delRes = await menuModel.deleteMany({
        ...orgScope,
        category: { $regex: catNameRegex },
      });
      deletedItemsCount = delRes.deletedCount || 0;
    } else {
      // Reassign dishes to GENERAL so the deleted category doesn't reappear from distinct()
      const moveRes = await menuModel.updateMany(
        {
          ...orgScope,
          category: { $regex: catNameRegex },
        },
        { $set: { category: 'GENERAL' } }
      );
      reassignedItemsCount = moveRes.modifiedCount || 0;
      if (reassignedItemsCount > 0 && orgId) {
        await categoryModel.updateOne(
          { organization: orgId, name: 'GENERAL' },
          {
            $setOnInsert: {
              organization: orgId,
              name: 'GENERAL',
              createdBy: req.user?.userId || req.user?.id || null,
            },
          },
          { upsert: true }
        );
      }
    }

    invalidateMenuCache(orgId);

    logAudit({
      req,
      action: 'CATEGORY_DELETED',
      module: 'food_menu',
      targetId: deleted?._id || rawId,
      description: `Category "${catName}" deleted. ${deletedItemsCount} dishes removed, ${reassignedItemsCount} moved to GENERAL.`,
    }).catch(() => {});

    return res.status(200).json({
      success: true,
      message: 'Category removed successfully',
      data: deleted,
      deletedDishesCount: deletedItemsCount,
      reassignedDishesCount: reassignedItemsCount,
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: err.message,
    });
  }
}

// 8. Update / Rename Category (Tenant-Scoped, Admin-Only)
async function updateCategoryFun(req, res) {
  if (!isAccountAdmin(req.user)) {
    return res.status(403).json({
      success: false,
      message: 'Only account administrators can edit categories',
    });
  }
  const rawId = decodeURIComponent(req.params.id || '').trim();
  const { name, description } = req.body;
  const orgId = req.organizationId || req.user.organizationId;

  try {
    if (!name || !name.trim()) {
      return res.status(400).json({
        success: false,
        message: 'Category name is required',
      });
    }

    const trimmedUpper = name.trim().toUpperCase();
    const isObjectId = /^[0-9a-fA-F]{24}$/.test(rawId);
    const orgScope = orgId ? { organization: orgId } : {};

    const existingCat = isObjectId
      ? await categoryModel.findOne({ ...orgScope, _id: rawId })
      : await categoryModel.findOne({
          ...orgScope,
          name: { $regex: new RegExp(`^${escapeRegex(rawId)}$`, 'i') },
        });

    const oldName = (existingCat ? existingCat.name : rawId).toUpperCase().trim();

    // Check if another category with the target name already exists (merge safely if so)
    const duplicateTarget = await categoryModel.findOne({
      ...orgScope,
      name: trimmedUpper,
      ...(existingCat ? { _id: { $ne: existingCat._id } } : {}),
    });

    let updated;
    if (duplicateTarget) {
      if (existingCat) {
        await categoryModel.deleteOne({ _id: existingCat._id });
      }
      if (description !== undefined) {
        duplicateTarget.description = description.trim();
        await duplicateTarget.save();
      }
      updated = duplicateTarget;
    } else if (existingCat) {
      existingCat.name = trimmedUpper;
      if (description !== undefined) existingCat.description = description.trim();
      await existingCat.save();
      updated = existingCat;
    } else {
      updated = await categoryModel.create({
        ...(orgId ? { organization: orgId } : {}),
        name: trimmedUpper,
        description: description ? description.trim() : '',
        createdBy: req.user?.userId || req.user?.id || null,
      });
    }

    // Update all dishes belonging to the old category name (regex-escaped!)
    const menuUpdateRes = await menuModel.updateMany(
      {
        ...orgScope,
        category: { $regex: new RegExp(`^${escapeRegex(oldName)}$`, 'i') },
      },
      {
        $set: { category: trimmedUpper },
      }
    );

    invalidateMenuCache(orgId);

    logAudit({
      req,
      action: 'CATEGORY_UPDATED',
      module: 'food_menu',
      targetId: updated._id,
      description: `Category "${oldName}" renamed to "${trimmedUpper}". ${menuUpdateRes.modifiedCount} dishes updated.`,
    }).catch(() => {});

    return res.status(200).json({
      success: true,
      message: 'Category updated successfully',
      data: updated,
      itemsUpdated: menuUpdateRes.modifiedCount,
    });
  } catch (err) {
    return res.status(500).json({
      success: false,
      message: err.message,
    });
  }
}

module.exports = {
  addMenuFun,
  getMenuFun,
  updateMenuFun,
  deleteMenuFun,
  getCategoriesFun,
  addCategoryFun,
  deleteCategoryFun,
  updateCategoryFun,
  invalidateMenuCache,
};