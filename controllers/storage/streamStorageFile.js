import { GetObjectCommand } from '@aws-sdk/client-s3';
import s3Client, { bucketName } from '../../config/s3Client.js';
import { getS3ReadBucketNames } from '../../config/storageConfig.js';
import { normalizeS3Key } from '../../utils/s3Upload.js';

function isMissingObjectError(error) {
    const status = error?.$metadata?.httpStatusCode;
    return status === 404 || error?.name === 'NoSuchKey' || error?.name === 'NotFound';
}

const UUID_STEM_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_PREFIX_RE =
    /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-/i;

function extensionFromContentType(contentType) {
    const mime = String(contentType || '').toLowerCase();
    if (mime.includes('png')) return '.png';
    if (mime.includes('jpeg') || mime.includes('jpg')) return '.jpg';
    return '.pdf';
}

function sanitizeDownloadBaseName(name) {
    return String(name || '')
        .split(/[/\\]/)
        .pop()
        .replace(/[<>:"/\\|?*\u0000-\u001F]/g, ' ')
        .replace(/\s+/g, ' ')
        .trim()
        .slice(0, 180);
}

function recoveredNameFromStorageKey(key) {
    const base = String(key || '').split('/').pop() || '';
    if (!base) return '';
    const extMatch = base.match(/^(.*?)(\.[A-Za-z0-9]{1,8})$/);
    const stem = extMatch ? extMatch[1] : base;
    const ext = extMatch ? extMatch[2] : '';
    if (UUID_PREFIX_RE.test(stem)) {
        const recovered = stem.replace(UUID_PREFIX_RE, '').trim();
        if (!recovered || UUID_STEM_RE.test(recovered) || /^file$/i.test(recovered)) return '';
        return `${recovered}${ext}`;
    }
    if (UUID_STEM_RE.test(stem) || /^file-[0-9a-f-]{36}$/i.test(stem)) return '';
    return base;
}

function isUnusableDownloadName(name) {
    const stem = String(name || '')
        .replace(/\.(pdf|jpe?g|png)$/i, '')
        .trim();
    if (!stem) return true;
    if (UUID_STEM_RE.test(stem) || UUID_PREFIX_RE.test(stem)) return true;
    return ['document', 'attachment', 'file', 'download', 'untitled'].includes(stem.toLowerCase());
}

function downloadFileNameFromStorage(key, requestedName, contentType) {
    const requested = sanitizeDownloadBaseName(requestedName);
    const recovered = sanitizeDownloadBaseName(recoveredNameFromStorageKey(key));
    const chosen =
        (!isUnusableDownloadName(requested) && requested) ||
        (!isUnusableDownloadName(recovered) && recovered) ||
        'Document';
    if (/\.(pdf|jpe?g|png)$/i.test(chosen)) return chosen;
    return `${chosen}${extensionFromContentType(contentType)}`;
}

function contentDispositionInline(fileName) {
    const ascii = String(fileName || 'Document.pdf').replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '');
    return `inline; filename="${ascii}"; filename*=UTF-8''${encodeURIComponent(fileName)}`;
}

function pushKey(list, value) {
    const key = String(value || '').trim().replace(/^\/+/, '');
    if (!key || list.includes(key)) return;
    list.push(key);
}

/** Alternate keys for older registration cards saved without a folder or with a signed-link suffix. */
function candidateStorageKeys(raw) {
    const keys = [];
    const normalized = normalizeS3Key(String(raw || '').trim());
    pushKey(keys, normalized);
    if (!normalized) return keys;

    try {
        pushKey(keys, decodeURIComponent(normalized));
    } catch {
        /* keep the original key */
    }
    pushKey(keys, normalized.replace(/\+/g, ' '));

    const slash = normalized.indexOf('/');
    if (slash > 0) {
        const rest = normalized.slice(slash + 1);
        pushKey(keys, rest);
        if (!rest.startsWith('asset-documents/')) {
            pushKey(keys, `asset-documents/${rest.split('/').pop()}`);
        }
    } else {
        pushKey(keys, `asset-documents/${normalized}`);
    }

    const handoverFolders = ['asset-history', 'asset-accessories', 'asset-photos', 'asset-documents'];
    for (const folder of handoverFolders) {
        const marker = `${folder}/`;
        const index = normalized.indexOf(marker);
        if (index > 0) pushKey(keys, normalized.slice(index));
    }
    const baseName = normalized.split('/').pop();
    if (baseName && baseName !== normalized) {
        for (const folder of handoverFolders) {
            pushKey(keys, `${folder}/${baseName}`);
        }
    }

    return keys.slice(0, 16);
}

/**
 * Stream a private object from Wasabi through the API (auth required).
 * Avoids browser presigned-URL CORS/DNS issues. Tries primary + fallback buckets.
 */
export const streamStorageFile = async (req, res) => {
    try {
        const raw = req.body?.key ?? req.query?.key ?? req.query?.url ?? req.query?.publicId;
        if (!raw || typeof raw !== 'string') {
            return res.status(400).json({ message: 'key is required' });
        }

        const keys = candidateStorageKeys(raw.trim());
        if (!keys.length) {
            return res.status(400).json({ message: 'Invalid storage key' });
        }

        const buckets = getS3ReadBucketNames();
        if (!buckets.length) {
            return res.status(500).json({ message: 'Storage bucket is not configured' });
        }

        let response = null;
        let usedBucket = null;
        let key = keys[0];
        let lastError = null;

        for (const candidate of keys) {
            for (const bucket of buckets) {
                try {
                    response = await s3Client.send(
                        new GetObjectCommand({
                            Bucket: bucket,
                            Key: candidate,
                        }),
                    );
                    usedBucket = bucket;
                    key = candidate;
                    break;
                } catch (error) {
                    lastError = error;
                    const status = error?.$metadata?.httpStatusCode;
                    // A miss or a deny on one bucket must not hide the same file in the next bucket.
                    if (isMissingObjectError(error) || status === 403) continue;
                    console.error(
                        `[streamStorageFile] bucket=${bucket} key=${candidate}`,
                        error?.message || error,
                    );
                }
            }
            if (response) break;
        }

        if (!response) {
            console.warn(
                `[streamStorageFile] missing object buckets=${buckets.join(',')} key=${key || raw || '(none)'}`,
                lastError?.message || '',
            );
            return res.status(404).json({
                message: 'File not found in storage',
                bucket: bucketName || null,
                key: key || null,
            });
        }

        const contentType = response.ContentType || 'application/octet-stream';
        const requestedName = req.body?.filename ?? req.query?.filename ?? req.query?.name;
        const fileName = downloadFileNameFromStorage(key, requestedName, contentType);

        res.setHeader('Content-Type', contentType);
        res.setHeader('Content-Disposition', contentDispositionInline(fileName));
        res.setHeader('Cache-Control', 'private, max-age=120');
        res.setHeader('X-Accel-Buffering', 'no');
        if (response.ContentLength != null) {
            res.setHeader('Content-Length', String(response.ContentLength));
        }
        if (usedBucket) res.setHeader('X-Storage-Bucket', usedBucket);
        if (typeof res.flushHeaders === 'function') res.flushHeaders();

        const body = response.Body;
        if (body && typeof body.pipe === 'function') {
            body.pipe(res);
            return;
        }

        if (body && typeof body.transformToByteArray === 'function') {
            const bytes = await body.transformToByteArray();
            return res.send(Buffer.from(bytes));
        }

        return res.status(500).json({ message: 'Empty file in storage' });
    } catch (error) {
        const raw = req.body?.key ?? req.query?.key ?? req.query?.url ?? req.query?.publicId;
        const key = typeof raw === 'string' ? normalizeS3Key(raw.trim()) : null;
        console.error(
            `[streamStorageFile] bucket=${bucketName || '(unset)'} key=${key || raw || '(none)'}`,
            error?.message || error,
        );
        return res.status(500).json({ message: 'Failed to load file from storage' });
    }
};
