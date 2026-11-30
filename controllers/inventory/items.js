import mongoose from 'mongoose';
import InventoryItem, { INVENTORY_UNITS, INVENTORY_STATUSES } from '../../models/inventory/InventoryItem.js';
import ItemCategory from '../../models/inventory/ItemCategory.js';
import ItemSubcategory from '../../models/inventory/ItemSubcategory.js';
import ItemOption from '../../models/inventory/ItemOption.js';
import ItemBrand from '../../models/inventory/ItemBrand.js';
import InventoryVendorContact from '../../models/inventory/InventoryVendorContact.js';
import InventoryStockEntry from '../../models/inventory/InventoryStockEntry.js';
import DeliveryOrder from '../../models/inventory/DeliveryOrder.js';
import { escapeRegex } from '../../utils/regexHelper.js';
import { cleanName, httpError, listLimit, nameKey, requireName, sendError } from './http.js';
import { syncBoqPendingItem } from '../../utils/syncBoqPendingItem.js';
import {
    applyApprovalStamp,
    approvalQueryMode,
    approvalView,
    assertCanChangePending,
    assertPurchaserAvailable,
    decideCatalogRecord,
    hasApprovedSnapshot,
    heldItemView,
    heldRows,
    publishCatalogSave,
    restoreApprovedRecord,
    savesDirectly,
    syncCatalogApprovalTask,
    withdrawCatalogTask,
} from '../../utils/catalogRecordApproval.js';

const ITEM_POPULATE = [
    { path: 'categoryId', select: 'name' },
    { path: 'subcategoryId', select: 'name reservationQuantity' },
    { path: 'itemOptionId', select: 'name' },
    { path: 'brandId', select: 'name' },
];

const DETAIL_POPULATE = [
    { path: 'categoryId', select: 'name' },
    { path: 'subcategoryId', select: 'name imageData reservationQuantity' },
    { path: 'itemOptionId', select: 'name' },
    { path: 'brandId', select: 'name' },
];

const DISPLAY_STATUSES = ['Stock In', 'Low Stock', 'Out of Stock'];

/**
 * Status for every item in a subcategory.
 * onHand is the sum of available quantity for all items in that subcategory.
 * Sum 0 is Out of Stock. Reservation above that sum is Low Stock. Reservation at or below the sum is Stock In.
 */
export function stockStatus(availableQuantity, reservationQuantity) {
    const stock = Number(availableQuantity);
    const onHand = Number.isFinite(stock) ? stock : 0;
    if (onHand === 0) return 'Out of Stock';
    if (reservationQuantity == null || reservationQuantity === '') return 'Stock In';
    const reserve = Number(reservationQuantity);
    if (!Number.isFinite(reserve)) return 'Stock In';
    if (reserve > onHand) return 'Low Stock';
    return 'Stock In';
}

export async function subcategoryOnHandMap(subcategoryIds) {
    const ids = [...new Set((subcategoryIds || []).map((id) => String(id || '')).filter((id) => mongoose.isValidObjectId(id)))];
    if (!ids.length) return new Map();
    const rows = await InventoryItem.aggregate([
        { $match: { subcategoryId: { $in: ids.map((id) => new mongoose.Types.ObjectId(id)) } } },
        { $group: { _id: '$subcategoryId', total: { $sum: { $ifNull: ['$availableQuantity', 0] } } } },
    ]);
    return new Map(rows.map((row) => [String(row._id), Number(row.total) || 0]));
}

export async function subcategoryStockStatus(subcategoryId, reservationQuantity) {
    const totals = await subcategoryOnHandMap([subcategoryId]);
    return stockStatus(totals.get(String(subcategoryId || '')) ?? 0, reservationQuantity);
}

function refId(value) {
    if (!value) return '';
    if (typeof value === 'object') return String(value._id || '');
    return String(value);
}

function presentItem(row, onHandBySubcategory) {
    const subcategoryId = refId(row.subcategoryId);
    const summed = onHandBySubcategory instanceof Map ? onHandBySubcategory.get(subcategoryId) : undefined;
    return {
        _id: row._id,
        itemCode: row.itemCode,
        description: row.description,
        moreDescription: row.moreDescription || '',
        copyToDescription: Boolean(row.copyToDescription),
        modelNumber: row.modelNumber,
        unitOfMeasure: row.unitOfMeasure,
        manufacturerPartNumber: row.manufacturerPartNumber || '',
        reservationQuantity: row.reservationQuantity || 0,
        hsCode: row.hsCode || '',
        countryOfOrigin: row.countryOfOrigin || '',
        status: stockStatus(summed == null ? row.availableQuantity : summed, row.subcategoryId?.reservationQuantity),
        availableQuantity: row.availableQuantity || 0,
        lastStockPrice: Number(row.lastStockPrice) || 0,
        categoryId: refId(row.categoryId),
        subcategoryId: refId(row.subcategoryId),
        itemOptionId: refId(row.itemOptionId),
        brandId: refId(row.brandId),
        categoryName: row.categoryId?.name || '',
        subcategoryName: row.subcategoryId?.name || '',
        subcategoryImage: row.subcategoryId?.imageData || '',
        itemName: row.itemOptionId?.name || '',
        brandName: row.brandId?.name || '',
        ...approvalView(row),
    };
}

export async function nextItemCode() {
    const latest = await InventoryItem.findOne().sort({ itemCode: -1 }).select('itemCode').lean();
    const current = latest ? Number(String(latest.itemCode).replace(/\D/g, '')) : 0;
    const next = Number.isFinite(current) ? current + 1 : 1;
    return `ITM-${String(next).padStart(5, '0')}`;
}

export async function assertModelNumberAvailable(modelNumber, exceptId = '') {
    const model = cleanName(modelNumber);
    if (!model) return;
    const rows = await InventoryItem.find({
        modelNumber: new RegExp(`^${escapeRegex(model)}$`, 'i'),
    }).select('_id modelNumber').lean();
    const conflict = rows.some((row) => cleanName(row.modelNumber) && String(row._id) !== String(exceptId || ''));
    if (conflict) throw httpError(400, `This model no "${model}" is already used on another item.`);
}

export async function assertLinks({ categoryId, subcategoryId, itemOptionId, brandId }) {
    if (![categoryId, subcategoryId, brandId].every((id) => mongoose.isValidObjectId(id))) {
        throw httpError(400, 'Category, subcategory, and brand are required.');
    }
    const [category, subcategory, option, brand] = await Promise.all([
        ItemCategory.findById(categoryId).select('_id'),
        ItemSubcategory.findById(subcategoryId).select('_id categoryId'),
        itemOptionId ? ItemOption.findById(itemOptionId).select('subcategoryId') : null,
        ItemBrand.findById(brandId).select('_id'),
    ]);
    if (!category) throw httpError(400, 'Category was not found.');
    if (!subcategory) throw httpError(400, 'Subcategory was not found.');
    if (subcategory.categoryId && String(subcategory.categoryId) !== String(categoryId)) {
        throw httpError(400, 'Subcategory does not belong to the selected category.');
    }
    if (itemOptionId && (!option || String(option.subcategoryId) !== String(subcategoryId))) {
        throw httpError(400, 'Item does not belong to the selected subcategory.');
    }
    if (!brand) throw httpError(400, 'Brand was not found.');
}

function buildStoredDescription({ brandName, itemName, modelNumber, subcategoryName }) {
    const description = [brandName, itemName, modelNumber, subcategoryName]
        .map((part) => cleanName(part))
        .filter(Boolean)
        .join(' ');
    if (!description) throw httpError(400, 'Item name is required.');
    return description;
}

function modelQuery(modelNumber) {
    const model = cleanName(modelNumber);
    if (!model) return { $in: ['', null] };
    return new RegExp(`^${escapeRegex(model)}$`, 'i');
}

async function findOrCreateNamed(Model, name, extra = {}, stamp = null, kind = '') {
    const key = nameKey(name);
    const found = await Model.findOne({ nameKey: key, ...extra });
    if (found) return found;
    const pending = stamp?.approvalStatus === 'pending'
        ? {
            approvalStatus: 'pending',
            requestedByUserId: stamp.requestedByUserId || '',
            requestedByName: stamp.requestedByName || '',
        }
        : {};
    try {
        const created = await Model.create({ name, nameKey: key, ...extra, ...pending });
        if (pending.approvalStatus === 'pending' && kind) {
            await syncCatalogApprovalTask(created, kind);
        }
        return created;
    } catch (error) {
        if (error?.code !== 11000) throw error;
        const again = await Model.findOne({ nameKey: key, ...extra });
        if (again) return again;
        throw error;
    }
}

async function resolveCategory({ categoryId, categoryName }, stamp = null) {
    const named = cleanName(categoryName);
    if (categoryId && mongoose.isValidObjectId(categoryId)) {
        const row = await ItemCategory.findById(categoryId);
        if (row && (!named || nameKey(row.name) === nameKey(named))) return row;
    }
    return findOrCreateNamed(ItemCategory, requireName(named, 'Category'), {}, stamp, 'category');
}

async function resolveBrand({ brandId, brandName }, stamp = null) {
    const named = cleanName(brandName);
    if (brandId && mongoose.isValidObjectId(brandId)) {
        const row = await ItemBrand.findById(brandId);
        if (row && (!named || nameKey(row.name) === nameKey(named))) return row;
    }
    return findOrCreateNamed(ItemBrand, requireName(named, 'Brand'), {}, stamp, 'brand');
}

async function resolveSubcategory(categoryId, { subcategoryId, subcategoryName }, stamp = null) {
    const named = cleanName(subcategoryName);
    const key = named ? nameKey(named) : '';
    if (subcategoryId && mongoose.isValidObjectId(subcategoryId)) {
        const row = await ItemSubcategory.findById(subcategoryId);
        if (row && (!key || nameKey(row.name) === key)) {
            if (String(row.categoryId) !== String(categoryId)) {
                throw httpError(400, 'Sub category does not belong to the selected category.');
            }
            return row;
        }
    }
    const name = requireName(named, 'Sub category');
    const existing = await ItemSubcategory.findOne({ nameKey: nameKey(name) });
    if (existing) {
        if (String(existing.categoryId) !== String(categoryId)) {
            throw httpError(400, 'This sub category already belongs to another category.');
        }
        return existing;
    }
    const pending = stamp?.approvalStatus === 'pending'
        ? {
            approvalStatus: 'pending',
            requestedByUserId: stamp.requestedByUserId || '',
            requestedByName: stamp.requestedByName || '',
        }
        : {};
    try {
        const created = await ItemSubcategory.create({ categoryId, name, nameKey: nameKey(name), ...pending });
        if (pending.approvalStatus === 'pending') await syncCatalogApprovalTask(created, 'subcategory');
        return created;
    } catch (error) {
        if (error?.code !== 11000) throw error;
        const again = await ItemSubcategory.findOne({ nameKey: nameKey(name) });
        if (again && String(again.categoryId) === String(categoryId)) return again;
        throw httpError(400, 'This sub category already belongs to another category.');
    }
}

async function resolveItemOption(subcategoryId, itemOptionId, itemName) {
    const named = cleanName(itemName);
    if (itemOptionId && mongoose.isValidObjectId(itemOptionId)) {
        const row = await ItemOption.findById(itemOptionId);
        if (row && String(row.subcategoryId) === String(subcategoryId) && (!named || nameKey(row.name) === nameKey(named))) {
            return row;
        }
    }
    return findOrCreateNamed(ItemOption, requireName(named, 'Item'), { subcategoryId });
}

export async function resolveItemCatalog(body, stamp = null) {
    const category = await resolveCategory(body || {}, stamp);
    const subcategory = await resolveSubcategory(category._id, body || {}, stamp);
    const brand = await resolveBrand(body || {}, stamp);
    const option = await resolveItemOption(subcategory._id, body?.itemOptionId, body?.itemName);
    const modelNumber = cleanName(body?.modelNumber);
    return {
        categoryId: category._id,
        subcategoryId: subcategory._id,
        brandId: brand._id,
        itemOptionId: option._id,
        categoryName: category.name,
        subcategoryName: subcategory.name,
        brandName: brand.name,
        itemName: option.name,
        modelNumber,
        description: buildStoredDescription({
            brandName: brand.name,
            itemName: option.name,
            modelNumber,
            subcategoryName: subcategory.name,
        }),
    };
}

export async function findSameItem(catalog, exceptId = '') {
    const filter = {
        categoryId: catalog.categoryId,
        subcategoryId: catalog.subcategoryId,
        brandId: catalog.brandId,
        itemOptionId: catalog.itemOptionId,
        modelNumber: modelQuery(catalog.modelNumber),
    };
    if (exceptId && mongoose.isValidObjectId(exceptId)) filter._id = { $ne: exceptId };
    return InventoryItem.findOne(filter);
}

async function assertItemIdentityAvailable(catalog, exceptId = '') {
    if (!cleanName(catalog?.modelNumber)) return;
    const conflict = await findSameItem(catalog, exceptId);
    if (conflict) {
        throw httpError(400, 'An item with this category, sub category, item, brand, and model no already exists.');
    }
}

async function syncItemCopies(itemId, catalog) {
    const objectId = new mongoose.Types.ObjectId(String(itemId));
    const idString = String(itemId);
    const stockPatch = {
        'lines.$[line].categoryId': catalog.categoryId,
        'lines.$[line].subcategoryId': catalog.subcategoryId,
        'lines.$[line].brandId': catalog.brandId,
        'lines.$[line].modelNumber': catalog.modelNumber,
        'lines.$[line].itemName': catalog.itemName,
        'lines.$[line].description': catalog.description,
    };
    await InventoryStockEntry.updateMany(
        { 'lines.itemId': objectId },
        { $set: stockPatch },
        { arrayFilters: [{ 'line.itemId': objectId }] },
    );
    await InventoryStockEntry.updateMany(
        { 'pendingEdit.lines.itemId': objectId },
        { $set: {
            'pendingEdit.lines.$[line].categoryId': catalog.categoryId,
            'pendingEdit.lines.$[line].subcategoryId': catalog.subcategoryId,
            'pendingEdit.lines.$[line].brandId': catalog.brandId,
            'pendingEdit.lines.$[line].modelNumber': catalog.modelNumber,
            'pendingEdit.lines.$[line].itemName': catalog.itemName,
            'pendingEdit.lines.$[line].description': catalog.description,
        } },
        { arrayFilters: [{ 'line.itemId': objectId }] },
    );
    const deliveryPatch = {
        'lines.$[line].categoryId': String(catalog.categoryId),
        'lines.$[line].categoryName': catalog.categoryName,
        'lines.$[line].subcategoryId': String(catalog.subcategoryId),
        'lines.$[line].subcategoryName': catalog.subcategoryName,
        'lines.$[line].itemOptionId': String(catalog.itemOptionId),
        'lines.$[line].itemName': catalog.itemName,
        'lines.$[line].brandId': String(catalog.brandId),
        'lines.$[line].brandName': catalog.brandName,
        'lines.$[line].modelNumber': catalog.modelNumber,
        'lines.$[line].description': catalog.description,
    };
    await DeliveryOrder.updateMany(
        { 'lines.inventoryItemId': idString },
        { $set: deliveryPatch },
        { arrayFilters: [{ 'line.inventoryItemId': idString }] },
    );
    await DeliveryOrder.updateMany(
        { 'pendingEdit.lines.inventoryItemId': idString },
        { $set: {
            'pendingEdit.lines.$[line].categoryId': String(catalog.categoryId),
            'pendingEdit.lines.$[line].categoryName': catalog.categoryName,
            'pendingEdit.lines.$[line].subcategoryId': String(catalog.subcategoryId),
            'pendingEdit.lines.$[line].subcategoryName': catalog.subcategoryName,
            'pendingEdit.lines.$[line].itemOptionId': String(catalog.itemOptionId),
            'pendingEdit.lines.$[line].itemName': catalog.itemName,
            'pendingEdit.lines.$[line].brandId': String(catalog.brandId),
            'pendingEdit.lines.$[line].brandName': catalog.brandName,
            'pendingEdit.lines.$[line].modelNumber': catalog.modelNumber,
            'pendingEdit.lines.$[line].description': catalog.description,
        } },
        { arrayFilters: [{ 'line.inventoryItemId': idString }] },
    );
    await InventoryVendorContact.updateMany(
        { 'lines.itemId': objectId },
        { $set: {
            'lines.$[line].itemLabel': catalog.description,
            'lines.$[line].categoryId': catalog.categoryId,
            'lines.$[line].categoryName': catalog.categoryName,
            'lines.$[line].brandId': catalog.brandId,
            'lines.$[line].brandName': catalog.brandName,
        } },
        { arrayFilters: [{ 'line.itemId': objectId }] },
    );
}

function waitingStatus(name) {
    return `Waiting for ${String(name || '').trim() || 'Purchase Officer'}`;
}

function isWaitingStatus(status) {
    return String(status || '').startsWith('Waiting for ');
}

async function waitingItemMap() {
    const entries = await InventoryStockEntry.find({ status: 'pending' })
        .select('lines.itemId approverName')
        .lean();
    const waiting = new Map();
    entries.forEach((entry) => {
        const label = waitingStatus(entry.approverName);
        (entry.lines || []).forEach((line) => {
            if (line.itemId) waiting.set(String(line.itemId), label);
        });
    });
    return waiting;
}

function withWaitingStatus(item, waiting) {
    const label = waiting.get(String(item._id));
    if (!label) return item;
    return { ...item, status: label };
}

function matchesStockFilter(rowStatus, statusQuery) {
    if (isWaitingStatus(rowStatus)) {
        return !statusQuery || statusQuery === 'All' || statusQuery === 'Stock In';
    }
    if (statusQuery === 'All') return true;
    if (!statusQuery || statusQuery === 'Stock In') {
        return rowStatus === 'Stock In' || rowStatus === 'Low Stock';
    }
    return rowStatus === statusQuery;
}

const SEARCH_STATUS_LABELS = ['Out of Stock', 'Low Stock', 'Stock In'];

function searchTokens(search) {
    return cleanName(search)
        .toLowerCase()
        .split(' ')
        .map((token) => token.replace(/^[,.;:]+|[,.;:]+$/g, ''))
        .filter(Boolean);
}

function textHas(value, token) {
    return String(value ?? '').toLowerCase().includes(token);
}

function tokenMatchesEveryStatus(token, waiting) {
    if (!SEARCH_STATUS_LABELS.every((label) => textHas(label, token))) return false;
    for (const label of waiting.values()) {
        if (!textHas(label, token)) return false;
    }
    return true;
}

function namedHits(rows, token) {
    const hits = rows.filter((row) => textHas(row.name, token));
    return {
        ids: hits.map((row) => row._id),
        keys: new Set(hits.map((row) => String(row._id))),
    };
}

function rowHasSearchToken(row, token, ids) {
    if (textHas(row.status, token) || textHas(row.availableQuantity, token)) return true;
    if (textHas(row.itemCode, token) || textHas(row.modelNumber, token) || textHas(row.description, token)) return true;
    if (textHas(row.manufacturerPartNumber, token)) return true;
    if (ids.categories.keys.has(String(row.categoryId || ''))) return true;
    if (ids.subcategories.keys.has(String(row.subcategoryId || ''))) return true;
    if (ids.brands.keys.has(String(row.brandId || ''))) return true;
    if (ids.options.keys.has(String(row.itemOptionId || ''))) return true;
    return false;
}

function quantitySearchClause(token) {
    if (!/^\d+$/.test(token)) return null;
    return {
        $expr: {
            $regexMatch: {
                input: {
                    $toString: {
                        $toLong: { $ifNull: ['$availableQuantity', 0] },
                    },
                },
                regex: escapeRegex(token),
            },
        },
    };
}

/**
 * Every word must show up in item code, name, brand, model, description,
 * category, subcategory, qty, or status. Status is derived from quantity, so
 * those clauses only narrow the query; the row check uses the label on screen.
 */
async function buildItemSearchPlan(search, waiting) {
    const active = searchTokens(search).filter((token) => !tokenMatchesEveryStatus(token, waiting));
    if (!active.length) return { constraint: null, matches: () => true };

    const nameClause = { $or: active.map((token) => ({ name: new RegExp(escapeRegex(token), 'i') })) };
    const [categories, subcategories, brands, options] = await Promise.all([
        ItemCategory.find(nameClause).select('_id name').lean(),
        ItemSubcategory.find(nameClause).select('_id name').lean(),
        ItemBrand.find(nameClause).select('_id name').lean(),
        ItemOption.find(nameClause).select('_id name').lean(),
    ]);

    const clauses = [];
    const checks = active.map((token) => {
        const ids = {
            categories: namedHits(categories, token),
            subcategories: namedHits(subcategories, token),
            brands: namedHits(brands, token),
            options: namedHits(options, token),
        };
        const matchesOut = textHas('out of stock', token);
        const matchesLow = textHas('low stock', token);
        const matchesIn = textHas('stock in', token);
        const regex = new RegExp(escapeRegex(token), 'i');
        const or = [
            { itemCode: regex },
            { description: regex },
            { modelNumber: regex },
            { manufacturerPartNumber: regex },
        ];
        if (ids.categories.ids.length) or.push({ categoryId: { $in: ids.categories.ids } });
        if (ids.subcategories.ids.length) or.push({ subcategoryId: { $in: ids.subcategories.ids } });
        if (ids.brands.ids.length) or.push({ brandId: { $in: ids.brands.ids } });
        if (ids.options.ids.length) or.push({ itemOptionId: { $in: ids.options.ids } });
        const quantityClause = quantitySearchClause(token);
        if (quantityClause) or.push(quantityClause);
        if (matchesOut) or.push({ availableQuantity: { $in: [0, null] } });
        if (matchesLow || matchesIn) or.push({ availableQuantity: { $gt: 0 } });
        const waitingIds = [];
        waiting.forEach((label, id) => {
            if (textHas(label, token) && mongoose.isValidObjectId(id)) waitingIds.push(new mongoose.Types.ObjectId(id));
        });
        if (waitingIds.length) or.push({ _id: { $in: waitingIds } });
        const coversEveryQuantity = matchesOut && matchesLow && matchesIn;
        if (!coversEveryQuantity) clauses.push({ $or: or });
        return (row) => rowHasSearchToken(row, token, ids);
    });

    return {
        constraint: clauses.length === 0 ? null : clauses.length === 1 ? clauses[0] : { $and: clauses },
        matches: (row) => checks.every((check) => check(row)),
    };
}

function readItemDetails(body) {
    const unitOfMeasure = cleanName(body?.unitOfMeasure);
    const reservationQuantity = Number(body?.reservationQuantity ?? 0);
    if (!unitOfMeasure || unitOfMeasure === 'None' || !INVENTORY_UNITS.includes(unitOfMeasure)) {
        throw httpError(400, 'Choose a unit of measure.');
    }
    if (!Number.isFinite(reservationQuantity) || reservationQuantity < 0) {
        throw httpError(400, 'Reservation quantity must be zero or more.');
    }
    const status = cleanName(body?.status);
    return {
        unitOfMeasure,
        manufacturerPartNumber: cleanName(body?.manufacturerPartNumber),
        reservationQuantity,
        hsCode: cleanName(body?.hsCode),
        countryOfOrigin: cleanName(body?.countryOfOrigin),
        ...(INVENTORY_STATUSES.includes(status) ? { status } : {}),
    };
}

const ITEM_NAME_SORT = {
    itemName: { field: 'itemOptionId', model: ItemOption },
    brandName: { field: 'brandId', model: ItemBrand },
    categoryName: { field: 'categoryId', model: ItemCategory },
    subcategoryName: { field: 'subcategoryId', model: ItemSubcategory },
};

const ITEM_SORT_KEYS = new Set([
    'itemCode', 'itemName', 'brandName', 'modelNumber', 'description',
    'categoryName', 'subcategoryName', 'availableQuantity', 'status',
]);

function itemColumnValue(row, sortKey, names) {
    if (sortKey === 'availableQuantity') return Number(row.availableQuantity) || 0;
    const named = ITEM_NAME_SORT[sortKey];
    if (named) return names.get(String(row[named.field] || '')) || '';
    return row[sortKey] || '';
}

async function sortItemRows(rows, sortKey, sortDir) {
    const key = String(sortKey || '').trim();
    if (!ITEM_SORT_KEYS.has(key)) return rows;
    const spec = ITEM_NAME_SORT[key];
    let names = new Map();
    if (spec) {
        const ids = [...new Set(rows.map((row) => String(row[spec.field] || '')).filter((id) => mongoose.isValidObjectId(id)))];
        const found = ids.length ? await spec.model.find({ _id: { $in: ids } }).select('name').lean() : [];
        names = new Map(found.map((row) => [String(row._id), row.name || '']));
    }
    const dir = String(sortDir || '').toLowerCase() === 'desc' ? -1 : 1;
    return rows.slice().sort((left, right) => {
        const a = itemColumnValue(left, key, names);
        const b = itemColumnValue(right, key, names);
        if (a === '' && b === '') return 0;
        if (a === '') return 1;
        if (b === '') return -1;
        if (typeof a === 'number' && typeof b === 'number') return (a - b) * dir;
        return String(a).localeCompare(String(b), undefined, { numeric: true, sensitivity: 'base' }) * dir;
    });
}

export async function listItems(req, res) {
    try {
        const page = Math.max(1, Number(req.query.page) || 1);
        const limit = listLimit(req.query.limit);
        const waiting = await waitingItemMap();
        const waitingIds = [...waiting.keys()].filter((id) => mongoose.isValidObjectId(id));
        const mode = approvalQueryMode(req.query.approval);
        const constraints = [
            waitingIds.length
                ? { $or: [{ pendingStock: { $ne: true } }, { _id: { $in: waitingIds } }] }
                : { pendingStock: { $ne: true } },
        ];
        const separateStockWaiting = String(req.query.excludeStockWaiting || '') === '1';
        if (mode === 'pending') {
            const pendingOrWaiting = [{ approvalStatus: 'pending' }];
            if (waitingIds.length) pendingOrWaiting.push({ _id: { $in: waitingIds } });
            constraints.push({ $or: pendingOrWaiting });
        } else if (mode === 'active') {
            constraints.push({ approvalStatus: { $ne: 'pending' } });
            if (separateStockWaiting && waitingIds.length) constraints.push({ _id: { $nin: waitingIds } });
        }
        const filter = {};
        if (req.query.categoryId && mongoose.isValidObjectId(req.query.categoryId)) {
            constraints.push({ categoryId: req.query.categoryId });
        }
        if (req.query.subcategoryId && mongoose.isValidObjectId(req.query.subcategoryId)) {
            constraints.push({ subcategoryId: req.query.subcategoryId });
        }
        if (req.query.brandId && mongoose.isValidObjectId(req.query.brandId)) {
            constraints.push({ brandId: req.query.brandId });
        }
        if (req.query.itemOptionId && mongoose.isValidObjectId(req.query.itemOptionId)) {
            constraints.push({ itemOptionId: req.query.itemOptionId });
        }
        const requestedStatus = String(req.query.status || '').trim();
        const statusQuery = requestedStatus === 'All' || DISPLAY_STATUSES.includes(requestedStatus)
            ? requestedStatus
            : '';
        const searchPlan = cleanName(req.query.search)
            ? await buildItemSearchPlan(req.query.search, waiting)
            : { constraint: null, matches: () => true };
        if (searchPlan.constraint) constraints.push(searchPlan.constraint);
        const query = constraints.length === 1 ? constraints[0] : { $and: constraints };
        Object.assign(filter, query);
        const rows = await InventoryItem.find(filter)
            .select('itemCode description moreDescription copyToDescription modelNumber unitOfMeasure manufacturerPartNumber reservationQuantity hsCode countryOfOrigin availableQuantity lastStockPrice categoryId subcategoryId itemOptionId brandId approvalStatus requestedByUserId requestedByName')
            .lean();
        const subcategoryIds = [...new Set(rows.map((row) => String(row.subcategoryId || '')).filter((id) => mongoose.isValidObjectId(id)))];
        const [reservationRows, onHandBySubcategory] = await Promise.all([
            subcategoryIds.length
                ? ItemSubcategory.find({ _id: { $in: subcategoryIds } }).select('reservationQuantity').lean()
                : [],
            subcategoryOnHandMap(subcategoryIds),
        ]);
        const reservationById = new Map(reservationRows.map((row) => [String(row._id), row.reservationQuantity]));
        const matched = rows
            .map((row) => withWaitingStatus(presentItem({
                ...row,
                subcategoryId: { _id: row.subcategoryId, reservationQuantity: reservationById.get(String(row.subcategoryId)) },
            }, onHandBySubcategory), waiting))
            .filter((row) => {
                if (!searchPlan.matches(row)) return false;
                if (mode !== 'active' && row.approvalStatus === 'pending') return true;
                return matchesStockFilter(row.status, statusQuery);
            });
        if (mode !== 'active') {
            const tokens = searchTokens(req.query.search);
            const held = await heldRows('item');
            held.forEach((entry) => {
                const view = heldItemView(entry);
                if (req.query.categoryId && String(view.categoryId) !== String(req.query.categoryId)) return;
                if (req.query.subcategoryId && String(view.subcategoryId) !== String(req.query.subcategoryId)) return;
                if (req.query.brandId && String(view.brandId) !== String(req.query.brandId)) return;
                if (req.query.itemOptionId && String(view.itemOptionId) !== String(req.query.itemOptionId)) return;
                const haystack = [
                    view.itemName,
                    view.brandName,
                    view.modelNumber,
                    view.description,
                    view.categoryName,
                    view.subcategoryName,
                    view.requestedByName,
                ].join(' ').toLowerCase();
                if (tokens.length && !tokens.every((token) => haystack.includes(token))) return;
                matched.push(view);
            });
        }
        matched.sort((left, right) => {
            const stockGap = (Number(right.availableQuantity) || 0) - (Number(left.availableQuantity) || 0);
            if (stockGap) return stockGap;
            return String(left.itemCode || '').localeCompare(String(right.itemCode || ''));
        });
        const ordered = await sortItemRows(matched, req.query.sort, req.query.dir);
        const start = limit > 0 ? (page - 1) * limit : 0;
        const pageRows = limit > 0 ? ordered.slice(start, start + limit) : ordered;
        const idsOf = (key) => [...new Set(pageRows.map((row) => row[key]).filter((id) => mongoose.isValidObjectId(id)))];
        const [categories, subcategories, options, brands] = await Promise.all([
            idsOf('categoryId').length ? ItemCategory.find({ _id: { $in: idsOf('categoryId') } }).select('name').lean() : [],
            idsOf('subcategoryId').length ? ItemSubcategory.find({ _id: { $in: idsOf('subcategoryId') } }).select('name').lean() : [],
            idsOf('itemOptionId').length ? ItemOption.find({ _id: { $in: idsOf('itemOptionId') } }).select('name').lean() : [],
            idsOf('brandId').length ? ItemBrand.find({ _id: { $in: idsOf('brandId') } }).select('name').lean() : [],
        ]);
        const nameOf = (list) => new Map(list.map((row) => [String(row._id), row.name || '']));
        const categoryNames = nameOf(categories);
        const subcategoryNames = nameOf(subcategories);
        const optionNames = nameOf(options);
        const brandNames = nameOf(brands);
        res.json({
            items: pageRows.map((row) => ({
                ...row,
                categoryName: categoryNames.get(row.categoryId) || row.categoryName || '',
                subcategoryName: subcategoryNames.get(row.subcategoryId) || row.subcategoryName || '',
                itemName: optionNames.get(row.itemOptionId) || row.itemName || '',
                brandName: brandNames.get(row.brandId) || row.brandName || '',
            })),
            total: ordered.length,
            page,
            limit,
        });
    } catch (error) {
        sendError(res, error);
    }
}

async function itemMovement(itemId) {
    const objectId = new mongoose.Types.ObjectId(itemId);
    const id = String(itemId);
    const [broughtRows, soldRows] = await Promise.all([
        InventoryStockEntry.aggregate([
            { $match: { status: 'posted', $or: [{ 'lines.itemId': objectId }, { 'lines.itemId': id }] } },
            { $unwind: '$lines' },
            { $match: { $or: [{ 'lines.itemId': objectId }, { 'lines.itemId': id }] } },
            { $group: { _id: null, total: { $sum: '$lines.quantity' } } },
        ]),
        DeliveryOrder.aggregate([
            { $match: { stockApplied: true, 'lines.inventoryItemId': id } },
            { $unwind: '$lines' },
            { $match: { 'lines.inventoryItemId': id } },
            { $group: { _id: null, total: { $sum: '$lines.quantity' } } },
        ]),
    ]);
    return {
        broughtQuantity: Number(broughtRows[0]?.total) || 0,
        soldQuantity: Number(soldRows[0]?.total) || 0,
    };
}

export async function getItem(req, res) {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) throw httpError(404, 'Item was not found.');
        const row = await InventoryItem.findById(req.params.id).populate(DETAIL_POPULATE).lean();
        if (!row) throw httpError(404, 'Item was not found.');
        const [waiting, movement, onHandBySubcategory] = await Promise.all([
            waitingItemMap(),
            itemMovement(row._id),
            subcategoryOnHandMap([refId(row.subcategoryId)]),
        ]);
        res.json({ ...withWaitingStatus(presentItem(row, onHandBySubcategory), waiting), ...movement, viewerCanDecide: await savesDirectly(req) });
    } catch (error) {
        sendError(res, error);
    }
}

export async function storeInventoryItem(body, stamp = null) {
    const catalog = await resolveItemCatalog(body, stamp);
    const details = readItemDetails(body);
    await assertItemIdentityAvailable(catalog);
    await assertModelNumberAvailable(catalog.modelNumber);
    const item = await InventoryItem.create({
        ...details,
        categoryId: catalog.categoryId,
        subcategoryId: catalog.subcategoryId,
        brandId: catalog.brandId,
        itemOptionId: catalog.itemOptionId,
        description: catalog.description,
        modelNumber: catalog.modelNumber,
        itemCode: await nextItemCode(),
        status: details.status || 'Active',
        approvalStatus: stamp?.approvalStatus === 'pending' ? 'pending' : 'active',
        requestedByUserId: stamp?.requestedByUserId || '',
        requestedByName: stamp?.requestedByName || '',
        approvedSnapshot: null,
    });
    const saved = await InventoryItem.findById(item._id).populate(ITEM_POPULATE).lean();
    const onHandBySubcategory = await subcategoryOnHandMap([refId(saved.subcategoryId)]);
    return presentItem(saved, onHandBySubcategory);
}

export async function createItem(req, res) {
    try {
        await assertPurchaserAvailable(req);
        const stamp = await applyApprovalStamp(req, null, null);
        const saved = await storeInventoryItem(req.body, stamp);
        if (stamp.approvalStatus === 'pending') await publishCatalogSave(req, null, saved, 'item');
        res.status(stamp.approvalStatus === 'pending' ? 202 : 201).json(saved);
    } catch (error) {
        sendError(res, error);
    }
}

function itemSnapshot(row) {
    return {
        categoryId: row.categoryId,
        subcategoryId: row.subcategoryId,
        itemOptionId: row.itemOptionId,
        brandId: row.brandId,
        description: row.description,
        moreDescription: row.moreDescription || '',
        copyToDescription: Boolean(row.copyToDescription),
        modelNumber: row.modelNumber,
        unitOfMeasure: row.unitOfMeasure,
        manufacturerPartNumber: row.manufacturerPartNumber || '',
        reservationQuantity: row.reservationQuantity || 0,
        hsCode: row.hsCode || '',
        countryOfOrigin: row.countryOfOrigin || '',
        status: row.status || 'Active',
    };
}

export async function updateItem(req, res) {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) throw httpError(404, 'Item was not found.');
        const existing = await InventoryItem.findById(req.params.id);
        if (!existing) throw httpError(404, 'Item was not found.');
        await assertCanChangePending(req, existing);
        const snapshot = existing.approvalStatus === 'pending' ? null : itemSnapshot(existing);
        const stamp = await applyApprovalStamp(req, existing, snapshot);
        if (stamp.approvalStatus === 'pending') await assertPurchaserAvailable(req);
        const catalog = await resolveItemCatalog(req.body, stamp);
        const details = readItemDetails(req.body);
        await assertItemIdentityAvailable(catalog, req.params.id);
        await assertModelNumberAvailable(catalog.modelNumber, req.params.id);
        const saved = await InventoryItem.findByIdAndUpdate(req.params.id, {
            ...details,
            categoryId: catalog.categoryId,
            subcategoryId: catalog.subcategoryId,
            brandId: catalog.brandId,
            itemOptionId: catalog.itemOptionId,
            description: catalog.description,
            modelNumber: catalog.modelNumber,
            ...stamp,
        }, {
            new: true,
            runValidators: true,
        }).populate(ITEM_POPULATE).lean();
        if (!saved) throw httpError(404, 'Item was not found.');
        if (stamp.approvalStatus !== 'pending') await syncItemCopies(req.params.id, catalog);
        await publishCatalogSave(req, existing, saved, 'item');
        if (existing.approvalStatus === 'pending' && saved.approvalStatus !== 'pending') {
            await syncBoqPendingItem(saved._id, { removed: false });
        }
        const onHandBySubcategory = await subcategoryOnHandMap([refId(saved.subcategoryId)]);
        res.json(presentItem(saved, onHandBySubcategory));
    } catch (error) {
        sendError(res, error);
    }
}

async function removeItemDocument(id) {
    const item = await InventoryItem.findById(id).select('_id availableQuantity');
    if (!item) throw httpError(404, 'Item was not found.');
    if (Number(item.availableQuantity) > 0) {
        throw httpError(400, 'This item still has stock. Delete is available when stock is 0.');
    }
    if (await InventoryVendorContact.exists({ 'lines.itemId': id })) {
        throw httpError(400, 'This item is used by a vendor. Remove it there first.');
    }
    await InventoryItem.deleteOne({ _id: id });
}

export async function deleteItem(req, res) {
    try {
        if (!mongoose.isValidObjectId(req.params.id)) throw httpError(404, 'Item was not found.');
        const item = await InventoryItem.findById(req.params.id);
        if (!item) throw httpError(404, 'Item was not found.');
        await assertCanChangePending(req, item);
        if (item.approvalStatus === 'pending' && hasApprovedSnapshot(item)) {
            await restoreApprovedRecord(item);
            await withdrawCatalogTask(req, item._id);
            res.json({ ok: true, restored: true });
            return;
        }
        const pending = item.approvalStatus === 'pending';
        await removeItemDocument(req.params.id);
        if (pending) {
            await withdrawCatalogTask(req, req.params.id);
            await syncBoqPendingItem(req.params.id, { removed: true });
        }
        res.json({ ok: true });
    } catch (error) {
        sendError(res, error);
    }
}

export async function decideItem(req, res) {
    try {
        const outcome = await decideCatalogRecord(req, InventoryItem, {
            onRemove: (row) => removeItemDocument(row._id),
        });
        await syncBoqPendingItem(outcome.row._id, { removed: Boolean(outcome.removed) });
        if (outcome.removed) {
            res.json({ ok: true, removed: true });
            return;
        }
        const saved = await InventoryItem.findById(outcome.row._id).populate(ITEM_POPULATE).lean();
        if (!outcome.restored) {
            await syncItemCopies(saved._id, {
                categoryId: saved.categoryId?._id || saved.categoryId,
                subcategoryId: saved.subcategoryId?._id || saved.subcategoryId,
                brandId: saved.brandId?._id || saved.brandId,
                itemOptionId: saved.itemOptionId?._id || saved.itemOptionId,
                categoryName: saved.categoryId?.name || '',
                subcategoryName: saved.subcategoryId?.name || '',
                brandName: saved.brandId?.name || '',
                itemName: saved.itemOptionId?.name || '',
                modelNumber: saved.modelNumber,
                description: saved.description,
            });
        }
        const onHandBySubcategory = await subcategoryOnHandMap([refId(saved.subcategoryId)]);
        res.json(presentItem(saved, onHandBySubcategory));
    } catch (error) {
        sendError(res, error);
    }
}
