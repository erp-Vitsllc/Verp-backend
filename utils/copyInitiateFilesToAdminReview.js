const IMAGE_EXT = /\.(jpe?g|png|gif|webp|bmp|heic|heif)$/i;
const ADMIN_PHOTO_FIELD = {
    'Accident Repair': 'accidentImages',
    'Mechanical Work': 'bodyWorkImages',
    'Body Work': 'bodyWorkImages',
    'Tire Change': 'bodyWorkImages',
};
const MAX_ADMIN_PHOTOS = 10;

function fileName(file) {
    if (!file) return '';
    if (typeof file === 'string') return file;
    return String(file.name || file.fileName || '').trim();
}

function fileMime(file) {
    if (!file || typeof file === 'string') return '';
    return String(file.mime || file.mimeType || '').trim().toLowerCase();
}

function fileUrl(file) {
    if (!file) return '';
    if (typeof file === 'string') return file.trim();
    return String(file.url || file.publicId || file.key || '').trim();
}

function urlWithoutQuery(value) {
    const raw = String(value || '').trim();
    const query = raw.indexOf('?');
    return query >= 0 ? raw.slice(0, query) : raw;
}

export function isInitiateImageFile(file) {
    const mime = fileMime(file);
    if (mime.startsWith('image/')) return true;
    if (mime && mime !== 'application/octet-stream') return false;
    return IMAGE_EXT.test(fileName(file)) || IMAGE_EXT.test(urlWithoutQuery(fileUrl(file)));
}

export function isInitiateDocumentFile(file) {
    if (!fileUrl(file) && !fileName(file)) return false;
    return !isInitiateImageFile(file);
}

function photoIdentity(file) {
    const raw = urlWithoutQuery(fileUrl(file));
    if (!raw) return '';
    const marker = 'asset-service-attachments/';
    const idx = raw.indexOf(marker);
    return idx >= 0 ? raw.slice(idx) : raw;
}

function asAdminPhoto(file) {
    const url = fileUrl(file);
    if (!url) return null;
    return {
        url,
        name: fileName(file) || 'Photo',
        ...(fileMime(file) ? { mime: fileMime(file) } : {}),
    };
}

function storedPhotoUrl(file) {
    const id = photoIdentity(file);
    if (id.startsWith('asset-service-attachments/')) return id;
    const raw = fileUrl(file);
    if (raw && !/^https?:/i.test(raw) && !raw.startsWith('data:')) return raw;
    return id || raw;
}

/** Remaining saved rectification photos, matched by storage key rather than signed URL. */
export function keepAdminReviewPhotos(storedPhotos, supportingFiles, keepList) {
    const pool = [];
    if (Array.isArray(storedPhotos)) pool.push(...storedPhotos);
    if (Array.isArray(supportingFiles)) {
        for (const file of supportingFiles) {
            if (isInitiateImageFile(file)) pool.push(file);
        }
    }
    const byId = new Map();
    for (const file of pool) {
        const id = photoIdentity(file);
        if (!id || byId.has(id)) continue;
        const url = storedPhotoUrl(file);
        if (!url) continue;
        byId.set(id, {
            url,
            name: fileName(file) || 'Photo',
            ...(fileMime(file) ? { mime: fileMime(file) } : {}),
        });
    }
    const kept = [];
    const seen = new Set();
    for (const row of Array.isArray(keepList) ? keepList : []) {
        const id = photoIdentity(row);
        if (!id || seen.has(id)) continue;
        const match = byId.get(id);
        if (!match) continue;
        seen.add(id);
        kept.push(match);
    }
    return kept;
}

export function filterAdminReviewPhotosToKeep(photos, keepList, extraPhotos = []) {
    const allowed = new Set(
        [...(Array.isArray(keepList) ? keepList : []), ...(Array.isArray(extraPhotos) ? extraPhotos : [])]
            .map(photoIdentity)
            .filter(Boolean),
    );
    return (Array.isArray(photos) ? photos : []).filter((photo) => allowed.has(photoIdentity(photo)));
}

/**
 * Copy Initiate supporting images/docs into Vehicle Admin Review fields
 * when that service type actually has those upload slots.
 */
export function applyInitiateFilesToAdminReview(remarkObj, serviceType) {
    if (!remarkObj || typeof remarkObj !== 'object') return remarkObj;
    const files = Array.isArray(remarkObj.supportingFiles) ? remarkObj.supportingFiles : [];
    if (!files.length) return remarkObj;

    const type = String(serviceType || remarkObj.serviceType || '').trim();
    const photoField = ADMIN_PHOTO_FIELD[type];
    if (photoField) {
        const existing = Array.isArray(remarkObj[photoField]) ? remarkObj[photoField] : [];
        const seen = new Set(existing.map(photoIdentity).filter(Boolean));
        const next = [...existing];
        for (const file of files) {
            if (next.length >= MAX_ADMIN_PHOTOS) break;
            if (!isInitiateImageFile(file)) continue;
            const photo = asAdminPhoto(file);
            const id = photoIdentity(photo);
            if (!photo || !id || seen.has(id)) continue;
            seen.add(id);
            next.push(photo);
        }
        if (next.length) remarkObj[photoField] = next;
    }

    if (type === 'Accident Repair' && !String(remarkObj.tireConditionUrl || '').trim()) {
        const doc = files.find(isInitiateDocumentFile);
        const url = fileUrl(doc);
        if (url) {
            remarkObj.tireConditionUrl = url;
            remarkObj.tireConditionName = fileName(doc) || 'Other Document';
        }
    }

    return remarkObj;
}
