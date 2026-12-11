function plainText(value) {
    return String(value ?? '')
        .replace(/<br\s*\/?>/gi, ' ')
        .replace(/<[^>]*>/g, '')
        .replace(/&nbsp;/gi, ' ')
        .replace(/\s+/g, ' ')
        .trim();
}

export function vendorDescKey(value) {
    return plainText(value).toLowerCase();
}

function qty3(value) {
    const amount = Number(value);
    if (!Number.isFinite(amount)) return null;
    return Math.round(amount * 1000) / 1000;
}

function money2(value) {
    const amount = Number(value);
    if (!Number.isFinite(amount)) return null;
    return Math.round(amount * 100) / 100;
}

function formatQty(value) {
    const amount = qty3(value) || 0;
    return String(amount);
}

function dateKey(value) {
    const match = String(value || '').trim().match(/^(\d{4}-\d{2}-\d{2})/);
    return match ? match[1] : '';
}

function sameQty(left, right) {
    return (qty3(left?.quantity) || 0) === (qty3(right?.quantity) || 0);
}

function sameRate(left, right) {
    return (money2(left?.unitPrice ?? left?.rate) || 0) === (money2(right?.unitPrice ?? right?.rate) || 0);
}

export function zohoPurchaseOrderLines(purchaseOrder, vendorName = '') {
    const items = Array.isArray(purchaseOrder?.line_items) ? purchaseOrder.line_items : [];
    return items.map((item, index) => {
        const quantity = qty3(item?.quantity);
        const rate = money2(item?.rate);
        return {
            lineItemId: String(item?.line_item_id || '').trim(),
            description: plainText(item?.description) || plainText(item?.name),
            quantity: quantity == null ? '' : quantity,
            unitPrice: rate == null ? '' : rate,
            accountId: String(item?.account_id || '').trim(),
            accountName: plainText(item?.account_name).slice(0, 160),
            taxId: String(item?.tax_id || '').trim(),
            taxName: plainText(item?.tax_name).slice(0, 120),
            taxPercentage: Number(item?.tax_percentage) || 0,
            vendorName,
            index,
        };
    }).filter((row) => row.description);
}

function storedTextChanged(stored, zoho) {
    const left = vendorDescKey(stored);
    if (!left) return false;
    return left !== vendorDescKey(zoho);
}

function storedDateChanged(stored, zoho) {
    const left = dateKey(stored);
    if (!left) return false;
    return left !== dateKey(zoho);
}

function headerChanged(entry, purchaseOrder) {
    if (storedTextChanged(entry?.lpoNo, purchaseOrder?.purchaseorder_number)) return true;
    if (storedDateChanged(entry?.lpoDate, purchaseOrder?.date)) return true;
    if (storedDateChanged(entry?.deliveryDate, purchaseOrder?.delivery_date)) return true;
    if (storedTextChanged(entry?.reference, purchaseOrder?.reference_number)) return true;
    if (storedTextChanged(entry?.paymentTerms, purchaseOrder?.payment_terms_label)) return true;
    const storedTerms = vendorDescKey(entry?.paymentTerms);
    if (storedTerms && (Number(entry?.paymentTermsDays) || 0) !== (Number(purchaseOrder?.payment_terms) || 0)) return true;
    return false;
}

function takeErpRow(pool, line) {
    const id = String(line?.lineItemId || '').trim();
    if (id) {
        const byId = pool.find((row) => !row.used && String(row.lineItemId || '').trim() === id);
        if (byId) return byId;
    }
    const key = vendorDescKey(line?.description);
    const candidates = pool.filter((row) => !row.used && vendorDescKey(row.description) === key);
    return candidates.find((row) => (
        sameQty(row, line)
        && sameRate(row, line)
        && (!row.accountId || !line.accountId || String(row.accountId) === String(line.accountId))
        && (!row.taxId || !line.taxId || String(row.taxId) === String(line.taxId))
    )) || candidates[0] || null;
}

function lineDetailsChanged(erpRow, zohoLine) {
    if (vendorDescKey(erpRow?.description) !== vendorDescKey(zohoLine?.description)) return true;
    if (!sameQty(erpRow, zohoLine) || !sameRate(erpRow, zohoLine)) return true;
    if (erpRow?.accountId && zohoLine?.accountId && String(erpRow.accountId) !== String(zohoLine.accountId)) return true;
    if (erpRow?.taxId && zohoLine?.taxId && String(erpRow.taxId) !== String(zohoLine.taxId)) return true;
    return false;
}

export function purchaseOrderChangedInZoho(entry, purchaseOrder) {
    if (!String(entry?.zohoPurchaseOrderId || '').trim() || !purchaseOrder) return false;
    if (headerChanged(entry, purchaseOrder)) return true;
    const zohoLines = zohoPurchaseOrderLines(purchaseOrder, entry.vendorName);
    const pool = (Array.isArray(entry?.rows) ? entry.rows : [])
        .filter((row) => vendorDescKey(row?.description))
        .map((row) => ({ ...row, used: false }));
    for (const line of zohoLines) {
        const match = takeErpRow(pool, line);
        if (!match) return true;
        match.used = true;
        if (lineDetailsChanged(match, line)) return true;
    }
    return pool.some((row) => !row.used);
}

export function zohoSyncIssues(zohoLines, mrLines, storedLines = []) {
    const mrBySource = new Map();
    const mrByDesc = new Map();
    (Array.isArray(mrLines) ? mrLines : []).forEach((line) => {
        const key = vendorDescKey(line?.description);
        const source = String(line?.sourceKey || '').trim();
        const qty = qty3(line?.quantity) || 0;
        if (source) mrBySource.set(source, line);
        if (!key) return;
        const current = mrByDesc.get(key) || { qty: 0, description: plainText(line.description) };
        current.qty += qty;
        mrByDesc.set(key, current);
    });
    const storedByLine = new Map();
    (Array.isArray(storedLines) ? storedLines : []).forEach((row) => {
        const id = String(row?.lineItemId || '').trim();
        if (id && !storedByLine.has(id)) storedByLine.set(id, row);
    });

    const usedByKey = new Map();
    const issues = [];
    const missing = new Set();
    (Array.isArray(zohoLines) ? zohoLines : []).forEach((line) => {
        const description = plainText(line?.description) || 'A line';
        const key = vendorDescKey(description);
        const stored = storedByLine.get(String(line?.lineItemId || '').trim());
        const linked = stored?.sourceKey ? mrBySource.get(String(stored.sourceKey).trim()) : null;
        const linkedKey = vendorDescKey(linked?.description);
        const poolKey = linkedKey && mrByDesc.has(linkedKey) ? linkedKey : (mrByDesc.has(key) ? key : '');
        if (!poolKey) {
            if (!missing.has(key || description)) {
                missing.add(key || description);
                issues.push(`${description} is not on the material request. Update the material request first.`);
            }
            return;
        }
        usedByKey.set(poolKey, (usedByKey.get(poolKey) || 0) + (qty3(line?.quantity) || 0));
    });
    usedByKey.forEach((used, key) => {
        const mr = mrByDesc.get(key);
        const usedQty = qty3(used) || 0;
        const mrQty = qty3(mr?.qty) || 0;
        if (usedQty > mrQty) {
            issues.push(`${mr.description} quantity on Zoho is ${formatQty(usedQty)}. The material request only has ${formatQty(mrQty)}. Update the material request first.`);
        }
    });
    return issues;
}

function mrSourceKey(value) {
    const source = String(value || '').trim();
    if (!source || source.startsWith('line-') || !source.includes(':')) return '';
    return source;
}

export function rowsFromZoho(zohoLines, storedLines = [], mrLines = []) {
    const storedByLine = new Map();
    const storedPool = (Array.isArray(storedLines) ? storedLines : []).map((row) => ({ ...row, used: false }));
    storedPool.forEach((row) => {
        const id = String(row?.lineItemId || '').trim();
        if (id && !storedByLine.has(id)) storedByLine.set(id, row);
    });
    return (Array.isArray(zohoLines) ? zohoLines : []).map((line, index) => {
        const id = String(line?.lineItemId || '').trim();
        let stored = id ? storedByLine.get(id) : null;
        if (!stored) {
            const key = vendorDescKey(line?.description);
            stored = storedPool.find((row) => !row.used && vendorDescKey(row.description) === key) || null;
        }
        if (stored) stored.used = true;
        const mr = (Array.isArray(mrLines) ? mrLines : []).find((item) => (
            vendorDescKey(item?.description) === vendorDescKey(line?.description)
        ));
        const sourceKey = mrSourceKey(stored?.sourceKey) || mrSourceKey(mr?.sourceKey) || id || `line-${index + 1}`;
        return {
            sourceKey,
            mrTitle: plainText(stored?.mrTitle || mr?.mrTitle).slice(0, 80),
            description: plainText(line?.description),
            quantity: line?.quantity ?? '',
            unitPrice: line?.unitPrice ?? '',
            paymentTerms: plainText(stored?.paymentTerms || mr?.paymentTerms).slice(0, 120),
            accountId: String(line?.accountId || '').trim(),
            accountName: plainText(line?.accountName).slice(0, 160),
            taxId: String(line?.taxId || '').trim(),
            taxName: plainText(line?.taxName).slice(0, 120),
            taxPercentage: Number(line?.taxPercentage) || 0,
            lineItemId: id,
            vendorName: plainText(line?.vendorName || stored?.vendorName || mr?.vendorName).slice(0, 160),
        };
    });
}

export function mergeZohoLineIds(rows, zohoLines) {
    const used = new Set();
    return (Array.isArray(rows) ? rows : []).map((row, index) => {
        const ownId = String(row?.lineItemId || '').trim();
        if (ownId) {
            used.add(ownId);
            return row;
        }
        const key = vendorDescKey(row?.description);
        const indexed = zohoLines?.[index];
        const indexedId = String(indexed?.lineItemId || '').trim();
        if (indexedId && !used.has(indexedId) && vendorDescKey(indexed?.description) === key) {
            used.add(indexedId);
            return { ...row, lineItemId: indexedId };
        }
        const found = (Array.isArray(zohoLines) ? zohoLines : []).find((line) => {
            const id = String(line?.lineItemId || '').trim();
            return id && !used.has(id) && vendorDescKey(line?.description) === key;
        });
        if (!found?.lineItemId) return row;
        used.add(found.lineItemId);
        return { ...row, lineItemId: found.lineItemId };
    });
}
