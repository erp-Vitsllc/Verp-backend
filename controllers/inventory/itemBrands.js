import mongoose from 'mongoose';
import ItemBrand from '../../models/inventory/ItemBrand.js';
import InventoryItem from '../../models/inventory/InventoryItem.js';
import InventoryVendor from '../../models/inventory/InventoryVendor.js';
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

async function vendorBrandUsage() {
    const [brandIds, contactNames, vendorNames] = await Promise.all([
        InventoryVendorContact.distinct('lines.brandId'),
        InventoryVendorContact.distinct('lines.brandName'),
        InventoryVendor.distinct('brands'),
    ]);
    return {
        ids: new Set(brandIds.filter(Boolean).map((id) => String(id))),
        names: new Set([...contactNames, ...vendorNames].map((name) => nameKey(name)).filter(Boolean)),
    };
}

function withVendorFlag(row, usage) {
    const id = String(row?._id || '');
    const name = nameKey(row?.name);
    return {
        ...row,
        onVendor: Boolean((id && usage.ids.has(id)) || (name && usage.names.has(name))),
    };
}

function presentBrand(row, stats) {
    const categoryIds = idStrings(stats?.categoryIds);
    const subcategoryIds = idStrings(stats?.subcategoryIds);
    return {
        _id: row._id,
        name: row.name,
        imageName: row.imageName || '',
        categoryIds,
        categoryCount: categoryIds.length,
        subcategoryIds,
        subcategoryCount: subcategoryIds.length,
        itemCount: stats?.itemCount || 0,
        stockQuantity: Number(stats?.stockQuantity) || 0,
        stockAmount: Math.round((Number(stats?.stockAmount) || 0) * 100) / 100,
        inStock: Number(stats?.inStockCount) > 0,
        ...approvalView(row),
    };
}

export async function listBrandImages(req, res) {
    try {
        await sendStoredImages(res, ItemBrand, imageIdsFromQuery(req.query.ids));
    } catch (error) {
        sendError(res, error);
    }
}

export async function listBrands(req, res) {
    try {
        const mode = approvalQueryMode(req.query?.approval);
        const [brands, itemStats, usage] = await Promise.all([
            ItemBrand.find(approvalMongoFilter(mode, req.query?.include))
                .select('name imageName approvalStatus requestedByUserId requestedByName')
                .sort({ name: 1 })
                .lean(),
            InventoryItem.aggregate([
                { $match: { pendingStock: { $ne: true } } },
                {
                    $group: {
                        _id: '$brandId',
                        itemCount: { $sum: 1 },
                        categoryIds: { $addToSet: '$categoryId' },
                        subcategoryIds: { $addToSet: '$subcategoryId' },
                        inStockCount: {
                            $sum: {
                                $cond: [{ $gt: [{ $ifNull: ['$availableQuantity', 0] }, 0] }, 1, 0],
                            },
                        },
                        stockQuantity: { $sum: { $ifNull: ['$availableQuantity', 0] } },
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
            vendorBrandUsage(),
        ]);
        const itemMap = new Map(itemStats.map((row) => [String(row._id), row]));
        const listed = brands.map((row) => withVendorFlag(presentBrand(row, itemMap.get(String(row._id))), usage));
        if (mode !== 'active') {
            const held = await heldRows('brand');
            listed.push(...held.map((row) => withVendorFlag(heldCatalogView('brand', row), usage)));
        }
        listed.sort((left, right) => String(left.name || '').localeCompare(String(right.name || '')));
        res.json(listed);
    } catch (error) {
        sendError(res, error);
    }
}

export async function storeBrand(body, stamp = null) {
    const name = requireName(body?.name, 'Brand name');
    const image = readImage(body?.image, { required: false });
    const brand = await ItemBrand.create({
        name,
        nameKey: nameKey(name),
        imageData: image.imageData,
        imageName: image.imageName,
        approvalStatus: stamp?.approvalStatus === 'pending' ? 'pending' : 'active',
        requestedByUserId: stamp?.requestedByUserId || '',
        requestedByName: stamp?.requestedByName || '',
        approvedSnapshot: null,
    });
    return presentBrand(brand, null);
}

export async function createBrand(req, res) {
    try {
        requireName(req.body?.name, 'Brand name');
        readImage(req.body?.image, { required: false });
        await assertPurchaserAvailable(req);
        const stamp = await applyApprovalStamp(req, null, null);
        const saved = await storeBrand(req.body, stamp);
        if (stamp.approvalStatus === 'pending') await publishCatalogSave(req, null, saved, 'brand');
        res.status(stamp.approvalStatus === 'pending' ? 202 : 201).json(saved);
    } catch (error) {
        sendError(res, error);
    }
}

export async function updateBrand(req, res) {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) throw httpError(404, 'Brand was not found.');
        const existing = await ItemBrand.findById(req.params.id);
        if (!existing) throw httpError(404, 'Brand was not found.');
        await assertCanChangePending(req, existing);
        const name = requireName(req.body?.name, 'Brand name');
        const snapshot = existing.approvalStatus === 'pending' ? null : {
            name: existing.name,
            nameKey: existing.nameKey,
            imageData: existing.imageData,
            imageName: existing.imageName,
        };
        const stamp = await applyApprovalStamp(req, existing, snapshot);
        if (stamp.approvalStatus === 'pending') await assertPurchaserAvailable(req);
        const brand = await ItemBrand.findByIdAndUpdate(req.params.id, {
            name,
            nameKey: nameKey(name),
            ...optionalImagePatch(req.body),
            ...stamp,
        }, { new: true, runValidators: true });
        const saved = presentBrand(brand, null);
        await publishCatalogSave(req, existing, saved, 'brand');
        res.json(saved);
    } catch (error) {
        sendError(res, error);
    }
}

async function removeBrandDocument(id) {
    if (await InventoryItem.exists({ brandId: id, pendingStock: { $ne: true } })) {
        throw httpError(400, 'Delete the items that use this brand first.');
    }
    await InventoryItem.deleteMany({ brandId: id, pendingStock: true });
    if (await InventoryVendorContact.exists({ 'lines.brandId': id })) {
        throw httpError(400, 'This brand is used by a vendor. Remove it there first.');
    }
    await ItemBrand.deleteOne({ _id: id });
}

export async function deleteBrand(req, res) {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) throw httpError(404, 'Brand was not found.');
        const brand = await ItemBrand.findById(req.params.id);
        if (!brand) throw httpError(404, 'Brand was not found.');
        await assertCanChangePending(req, brand);
        if (brand.approvalStatus === 'pending' && hasApprovedSnapshot(brand)) {
            await restoreApprovedRecord(brand);
            await withdrawCatalogTask(req, brand._id);
            res.json({ ok: true, restored: true });
            return;
        }
        const pending = brand.approvalStatus === 'pending';
        await removeBrandDocument(req.params.id);
        if (pending) await withdrawCatalogTask(req, req.params.id);
        res.json({ ok: true });
    } catch (error) {
        sendError(res, error);
    }
}

export async function decideBrand(req, res) {
    try {
        const outcome = await decideCatalogRecord(req, ItemBrand, {
            onRemove: (row) => removeBrandDocument(row._id),
        });
        if (outcome.removed) {
            res.json({ ok: true, removed: true });
            return;
        }
        res.json(presentBrand(outcome.row, null));
    } catch (error) {
        sendError(res, error);
    }
}
