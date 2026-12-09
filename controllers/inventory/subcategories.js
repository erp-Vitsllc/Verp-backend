import mongoose from 'mongoose';
import ItemCategory from '../../models/inventory/ItemCategory.js';
import ItemSubcategory from '../../models/inventory/ItemSubcategory.js';
import ItemOption from '../../models/inventory/ItemOption.js';
import InventoryItem from '../../models/inventory/InventoryItem.js';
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

function readReservationQuantity(value) {
    if (value == null || value === '') return null;
    const count = Number(value);
    if (!Number.isInteger(count) || count < 0) {
        throw httpError(400, 'Enter a whole reservation count of zero or more.');
    }
    return count;
}

function presentSubcategory(row, stats) {
    const categoryIds = idStrings([
        ...(row.categoryId ? [row.categoryId] : []),
        ...(stats?.categoryIds || []),
    ]);
    const brandIds = idStrings(stats?.brandIds);
    return {
        _id: row._id,
        name: row.name,
        categoryId: row.categoryId ? String(row.categoryId) : '',
        imageName: row.imageName || '',
        reservationQuantity: row.reservationQuantity == null ? null : row.reservationQuantity,
        categoryIds,
        categoryCount: categoryIds.length,
        brandIds,
        brandCount: brandIds.length,
        itemCount: stats?.itemCount || 0,
        stockQuantity: stats?.stockQuantity || 0,
        stockAmount: Math.round((Number(stats?.stockAmount) || 0) * 100) / 100,
        ...approvalView(row),
    };
}

export async function listSubcategoryImages(req, res) {
    try {
        await sendStoredImages(res, ItemSubcategory, imageIdsFromQuery(req.query.ids));
    } catch (error) {
        sendError(res, error);
    }
}

export async function listSubcategories(req, res) {
    try {
        const mode = approvalQueryMode(req.query?.approval);
        const filter = { ...approvalMongoFilter(mode, req.query?.include) };
        if (req.query.categoryId) {
            if (!mongoose.isValidObjectId(req.query.categoryId)) {
                throw httpError(400, 'Category was not found.');
            }
            filter.categoryId = req.query.categoryId;
        }
        const rows = await ItemSubcategory.find(filter)
            .select('name categoryId imageName reservationQuantity approvalStatus requestedByUserId requestedByName')
            .sort({ name: 1 })
            .lean();
        const ids = rows.map((row) => row._id);
        const itemStats = ids.length
            ? await InventoryItem.aggregate([
                { $match: { subcategoryId: { $in: ids }, pendingStock: { $ne: true } } },
                {
                    $group: {
                        _id: '$subcategoryId',
                        itemCount: { $sum: 1 },
                        brandIds: { $addToSet: '$brandId' },
                        categoryIds: { $addToSet: '$categoryId' },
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
            ])
            : [];
        const itemMap = new Map(itemStats.map((row) => [String(row._id), row]));
        const listed = rows.map((row) => presentSubcategory(row, itemMap.get(String(row._id))));
        if (mode !== 'active') {
            const held = await heldRows('subcategory');
            const parentId = String(req.query.categoryId || '');
            listed.push(...held
                .map((row) => heldCatalogView('subcategory', row))
                .filter((row) => !parentId || String(row.categoryId) === parentId));
        }
        listed.sort((left, right) => String(left.name || '').localeCompare(String(right.name || '')));
        res.json(listed);
    } catch (error) {
        sendError(res, error);
    }
}

export async function storeSubcategory(body, stamp = null) {
    const name = requireName(body?.name, 'Subcategory name');
    const categoryId = body?.categoryId;
    if (!categoryId || !mongoose.isValidObjectId(categoryId)) {
        throw httpError(400, 'Category is required.');
    }
    const category = await ItemCategory.findById(categoryId).select('_id name');
    if (!category) throw httpError(400, 'Category was not found.');
    const image = readImage(body?.image, { required: false });
    const reservationQuantity = readReservationQuantity(body?.reservationQuantity);
    const row = await ItemSubcategory.create({
        categoryId,
        name,
        nameKey: nameKey(name),
        imageData: image.imageData,
        imageName: image.imageName,
        reservationQuantity,
        approvalStatus: stamp?.approvalStatus === 'pending' ? 'pending' : 'active',
        requestedByUserId: stamp?.requestedByUserId || '',
        requestedByName: stamp?.requestedByName || '',
        approvedSnapshot: null,
    });
    return presentSubcategory(row, null);
}

export async function createSubcategory(req, res) {
    try {
        requireName(req.body?.name, 'Subcategory name');
        const categoryId = req.body?.categoryId;
        if (!categoryId || !mongoose.isValidObjectId(categoryId)) {
            throw httpError(400, 'Category is required.');
        }
        const category = await ItemCategory.findById(categoryId).select('_id name');
        if (!category) throw httpError(400, 'Category was not found.');
        readImage(req.body?.image, { required: false });
        readReservationQuantity(req.body?.reservationQuantity);
        await assertPurchaserAvailable(req);
        const stamp = await applyApprovalStamp(req, null, null);
        const saved = await storeSubcategory(req.body, stamp);
        if (stamp.approvalStatus === 'pending') await publishCatalogSave(req, null, saved, 'subcategory');
        res.status(stamp.approvalStatus === 'pending' ? 202 : 201).json(saved);
    } catch (error) {
        sendError(res, error);
    }
}

export async function updateSubcategory(req, res) {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) throw httpError(404, 'Subcategory was not found.');
        const existing = await ItemSubcategory.findById(req.params.id);
        if (!existing) throw httpError(404, 'Subcategory was not found.');
        await assertCanChangePending(req, existing);
        const name = requireName(req.body?.name, 'Subcategory name');
        const categoryId = req.body?.categoryId;
        if (!categoryId || !mongoose.isValidObjectId(categoryId)) {
            throw httpError(400, 'Category is required.');
        }
        const category = await ItemCategory.findById(categoryId).select('_id');
        if (!category) throw httpError(400, 'Category was not found.');
        const reservationQuantity = readReservationQuantity(req.body?.reservationQuantity);
        const snapshot = existing.approvalStatus === 'pending' ? null : {
            categoryId: existing.categoryId,
            name: existing.name,
            nameKey: existing.nameKey,
            imageData: existing.imageData,
            imageName: existing.imageName,
            reservationQuantity: existing.reservationQuantity,
        };
        const stamp = await applyApprovalStamp(req, existing, snapshot);
        if (stamp.approvalStatus === 'pending') await assertPurchaserAvailable(req);
        const row = await ItemSubcategory.findByIdAndUpdate(req.params.id, {
            categoryId,
            name,
            nameKey: nameKey(name),
            reservationQuantity,
            ...optionalImagePatch(req.body),
            ...stamp,
        }, { new: true, runValidators: true });
        const saved = presentSubcategory(row, null);
        await publishCatalogSave(req, existing, saved, 'subcategory');
        res.json(saved);
    } catch (error) {
        sendError(res, error);
    }
}

async function removeSubcategoryDocument(id) {
    if (await InventoryItem.exists({ subcategoryId: id, availableQuantity: { $gt: 0 } })) {
        throw httpError(400, 'This subcategory still has items with stock. Delete is available when that stock is 0.');
    }
    if (await InventoryItem.exists({ subcategoryId: id, pendingStock: { $ne: true } })) {
        throw httpError(400, 'Delete the items in this subcategory first.');
    }
    await InventoryItem.deleteMany({ subcategoryId: id, pendingStock: true });
    await ItemOption.deleteMany({ subcategoryId: id });
    await ItemSubcategory.deleteOne({ _id: id });
}

export async function deleteSubcategory(req, res) {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) throw httpError(404, 'Subcategory was not found.');
        const row = await ItemSubcategory.findById(req.params.id);
        if (!row) throw httpError(404, 'Subcategory was not found.');
        await assertCanChangePending(req, row);
        if (row.approvalStatus === 'pending' && hasApprovedSnapshot(row)) {
            await restoreApprovedRecord(row);
            await withdrawCatalogTask(req, row._id);
            res.json({ ok: true, restored: true });
            return;
        }
        const pending = row.approvalStatus === 'pending';
        await removeSubcategoryDocument(req.params.id);
        if (pending) await withdrawCatalogTask(req, req.params.id);
        res.json({ ok: true });
    } catch (error) {
        sendError(res, error);
    }
}

export async function decideSubcategory(req, res) {
    try {
        const outcome = await decideCatalogRecord(req, ItemSubcategory, {
            onRemove: (entry) => removeSubcategoryDocument(entry._id),
        });
        if (outcome.removed) {
            res.json({ ok: true, removed: true });
            return;
        }
        res.json(presentSubcategory(outcome.row, null));
    } catch (error) {
        sendError(res, error);
    }
}
