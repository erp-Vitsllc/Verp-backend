import mongoose from 'mongoose';
import ItemCategory from '../../models/inventory/ItemCategory.js';
import ItemSubcategory from '../../models/inventory/ItemSubcategory.js';
import InventoryItem from '../../models/inventory/InventoryItem.js';
import InventoryVendorContact from '../../models/inventory/InventoryVendorContact.js';
import { httpError, idStrings, imageIdsFromQuery, nameKey, optionalImagePatch, readImage, requireName, sendError, sendStoredImages } from './http.js';
import {
    applyApprovalStamp,
    approvalMongoFilter,
    approvalQueryMode,
    approvalView,
    assertCanChangePending,
    assertPurchaserAvailable,
    decideCatalogRecord,
    hasApprovedSnapshot,
    heldCatalogView,
    heldRows,
    publishCatalogSave,
    restoreApprovedRecord,
    withdrawCatalogTask,
} from '../../utils/catalogRecordApproval.js';

function presentCategory(row, subcategoryCount, stats) {
    const brandIds = idStrings(stats?.brandIds);
    return {
        _id: row._id,
        name: row.name,
        imageName: row.imageName || '',
        subcategoryCount: subcategoryCount || 0,
        brandIds,
        brandCount: brandIds.length,
        itemCount: stats?.itemCount || 0,
        stockQuantity: stats?.stockQuantity || 0,
        stockAmount: Math.round((Number(stats?.stockAmount) || 0) * 100) / 100,
        ...approvalView(row),
    };
}

export async function listCategoryImages(req, res) {
    try {
        await sendStoredImages(res, ItemCategory, imageIdsFromQuery(req.query.ids));
    } catch (error) {
        sendError(res, error);
    }
}

export async function listCategories(req, res) {
    try {
        const mode = approvalQueryMode(req.query?.approval);
        const [categories, subcategoryCounts, itemStats] = await Promise.all([
            ItemCategory.find(approvalMongoFilter(mode, req.query?.include))
                .select('name imageName approvalStatus requestedByUserId requestedByName')
                .sort({ name: 1 })
                .lean(),
            ItemSubcategory.aggregate([
                { $match: { categoryId: { $exists: true, $ne: null } } },
                { $group: { _id: '$categoryId', count: { $sum: 1 } } },
            ]),
            InventoryItem.aggregate([
                { $match: { pendingStock: { $ne: true } } },
                {
                    $group: {
                        _id: '$categoryId',
                        itemCount: { $sum: 1 },
                        brandIds: { $addToSet: '$brandId' },
                        stockQuantity: { $sum: '$availableQuantity' },
                        stockAmount: {
                            $sum: {
                                $multiply: [
                                    { $ifNull: ['$availableQuantity', 0] },
                                    { $ifNull: ['$lastStockPrice', 0] },
                                ],
                            },
                        },
                    },
                },
            ]),
        ]);
        const subcategoryMap = new Map(subcategoryCounts.map((row) => [String(row._id), row.count]));
        const itemMap = new Map(itemStats.map((row) => [String(row._id), row]));
        const listed = categories.map((row) => presentCategory(
            row,
            subcategoryMap.get(String(row._id)),
            itemMap.get(String(row._id)),
        ));
        if (mode !== 'active') {
            const held = await heldRows('category');
            listed.push(...held.map((row) => heldCatalogView('category', row)));
        }
        listed.sort((left, right) => String(left.name || '').localeCompare(String(right.name || '')));
        res.json(listed);
    } catch (error) {
        sendError(res, error);
    }
}

export async function storeCategory(body, stamp = null) {
    const name = requireName(body?.name, 'Category name');
    const image = readImage(body?.image, { required: false });
    const category = await ItemCategory.create({
        name,
        nameKey: nameKey(name),
        imageData: image.imageData,
        imageName: image.imageName,
        approvalStatus: stamp?.approvalStatus === 'pending' ? 'pending' : 'active',
        requestedByUserId: stamp?.requestedByUserId || '',
        requestedByName: stamp?.requestedByName || '',
        approvedSnapshot: null,
    });
    return presentCategory(category, 0, null);
}

export async function createCategory(req, res) {
    try {
        requireName(req.body?.name, 'Category name');
        readImage(req.body?.image, { required: false });
        await assertPurchaserAvailable(req);
        const stamp = await applyApprovalStamp(req, null, null);
        const saved = await storeCategory(req.body, stamp);
        if (stamp.approvalStatus === 'pending') await publishCatalogSave(req, null, saved, 'category');
        res.status(stamp.approvalStatus === 'pending' ? 202 : 201).json(saved);
    } catch (error) {
        sendError(res, error);
    }
}

export async function updateCategory(req, res) {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) throw httpError(404, 'Category was not found.');
        const existing = await ItemCategory.findById(req.params.id);
        if (!existing) throw httpError(404, 'Category was not found.');
        await assertCanChangePending(req, existing);
        const name = requireName(req.body?.name, 'Category name');
        const snapshot = existing.approvalStatus === 'pending' ? null : {
            name: existing.name,
            nameKey: existing.nameKey,
            imageData: existing.imageData,
            imageName: existing.imageName,
        };
        const stamp = await applyApprovalStamp(req, existing, snapshot);
        if (stamp.approvalStatus === 'pending') await assertPurchaserAvailable(req);
        const category = await ItemCategory.findByIdAndUpdate(req.params.id, {
            name,
            nameKey: nameKey(name),
            ...optionalImagePatch(req.body),
            ...stamp,
        }, { new: true, runValidators: true });
        const saved = presentCategory(category, 0, null);
        await publishCatalogSave(req, existing, saved, 'category');
        res.json(saved);
    } catch (error) {
        sendError(res, error);
    }
}

async function removeCategoryDocument(id) {
    if (await InventoryItem.exists({ categoryId: id, availableQuantity: { $gt: 0 } })) {
        throw httpError(400, 'This category still has items with stock. Delete is available when that stock is 0.');
    }
    if (await ItemSubcategory.exists({ categoryId: id })) {
        throw httpError(400, 'Delete the subcategories in this category first.');
    }
    if (await InventoryItem.exists({ categoryId: id, pendingStock: { $ne: true } })) {
        throw httpError(400, 'Delete the items in this category first.');
    }
    await InventoryItem.deleteMany({ categoryId: id, pendingStock: true });
    if (await InventoryVendorContact.exists({ 'lines.categoryId': id })) {
        throw httpError(400, 'This category is used by a vendor. Remove it there first.');
    }
    await ItemCategory.deleteOne({ _id: id });
}

export async function deleteCategory(req, res) {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) throw httpError(404, 'Category was not found.');
        const category = await ItemCategory.findById(req.params.id);
        if (!category) throw httpError(404, 'Category was not found.');
        await assertCanChangePending(req, category);
        if (category.approvalStatus === 'pending' && hasApprovedSnapshot(category)) {
            await restoreApprovedRecord(category);
            await withdrawCatalogTask(req, category._id);
            res.json({ ok: true, restored: true });
            return;
        }
        const pending = category.approvalStatus === 'pending';
        await removeCategoryDocument(req.params.id);
        if (pending) await withdrawCatalogTask(req, req.params.id);
        res.json({ ok: true });
    } catch (error) {
        sendError(res, error);
    }
}

export async function decideCategory(req, res) {
    try {
        const outcome = await decideCatalogRecord(req, ItemCategory, {
            onRemove: (row) => removeCategoryDocument(row._id),
        });
        if (outcome.removed) {
            res.json({ ok: true, removed: true });
            return;
        }
        res.json(presentCategory(outcome.row, 0, null));
    } catch (error) {
        sendError(res, error);
    }
}
