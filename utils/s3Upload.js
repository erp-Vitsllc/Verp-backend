import { PutObjectCommand, DeleteObjectCommand, GetObjectCommand, HeadObjectCommand, CopyObjectCommand } from "@aws-sdk/client-s3";
import { getSignedUrl } from "@aws-sdk/s3-request-presigner";
import s3Client, { bucketName } from '../config/s3Client.js';
import { getS3ReadBucketNames } from '../config/storageConfig.js';
import { randomUUID } from 'crypto';
import { assertAllowedUploadMime } from './allowedUploadMime.js';

const S3_STORAGE_FOLDER_PREFIXES = [
    'admin-deletion-archive',
    'asset-documents',
    'asset-invoices',
    'asset-photos',
    'asset-service-invoices',
    'asset-service-attachments',
    'asset-services',
    'asset-history',
    'asset-accessories',
    'asset-service-workflow-completion',
    'asset-negotiation',
    'asset-ld-company-approved-handover',
    'asset-accessory-request-handover',
    'employee-documents',
    'employee-profiles',
    'employee-signatures',
    'profile-pictures',
    'user-profiles',
    'signatures',
    'rewards',
    'fines',
    'loans',
    'company-documents',
    'salary-policy',
];

function isStoredObjectKey(key) {
    const cleaned = String(key || '').replace(/^\/+/, '');
    if (!cleaned || cleaned.startsWith('data:')) return false;
    if (S3_STORAGE_FOLDER_PREFIXES.some((prefix) => cleaned === prefix || cleaned.startsWith(`${prefix}/`))) {
        return true;
    }
    return /^[\w.-]+\/.+\.(pdf|jpe?g|png)$/i.test(cleaned);
}

/**
 * Resolve a DB value or signed URL to the underlying S3 object key.
 * @param {string} keyOrUrl
 * @returns {string|null}
 */
export function normalizeS3Key(keyOrUrl) {
    if (!keyOrUrl || typeof keyOrUrl !== 'string') return null;
    let key = keyOrUrl.trim();
    if (!key || key.startsWith('data:')) return null;

    const encodedQuery = key.search(/%3[fF]/);
    if (encodedQuery !== -1) key = key.slice(0, encodedQuery);
    const queryCut = key.search(/[?#]|X-Amz-|AWSAccessKeyId=|Signature=/i);
    if (queryCut !== -1) key = key.slice(0, queryCut);
    try {
        if (key.includes('%')) key = decodeURIComponent(key);
    } catch {
        /* keep the cut key */
    }
    const queryAgain = key.search(/[?#]|X-Amz-|AWSAccessKeyId=|Signature=/i);
    if (queryAgain !== -1) key = key.slice(0, queryAgain);

    if (key.startsWith('http')) {
        for (const folder of S3_STORAGE_FOLDER_PREFIXES) {
            const index = key.indexOf(folder);
            if (index !== -1) {
                key = decodeURIComponent(key.substring(index).split('?')[0]);
                return key;
            }
        }
        try {
            const parsed = new URL(key);
            let pathKey = decodeURIComponent(String(parsed.pathname || '').replace(/^\/+/, ''));
            const bucketPrefixes = [
                bucketName,
                ...getS3ReadBucketNames(),
            ].filter(Boolean);
            for (const name of bucketPrefixes) {
                const prefix = `${name}/`;
                if (pathKey.startsWith(prefix)) {
                    pathKey = pathKey.substring(prefix.length);
                    break;
                }
            }
            // Filenames may include spaces / parentheses (e.g. "Report (2).pdf").
            if (pathKey && isStoredObjectKey(pathKey)) return pathKey;
        } catch {
            return null;
        }
        return null;
    }

    return key.replace(/^\/+/, '');
}

/**
 * Find which configured bucket holds the object (primary first, then fallbacks).
 * @returns {Promise<string|null>}
 */
export async function resolveBucketForKey(key) {
    const normalized = normalizeS3Key(key);
    if (!normalized) return null;

    const buckets = getS3ReadBucketNames();
    if (!buckets.length) return bucketName || null;

    let lastAmbiguousError = null;
    for (const bucket of buckets) {
        try {
            await s3Client.send(
                new HeadObjectCommand({
                    Bucket: bucket,
                    Key: normalized,
                }),
            );
            return bucket;
        } catch (error) {
            if (error?.name === 'NotFound' || error?.$metadata?.httpStatusCode === 404) {
                continue;
            }
            // HeadObject can fail on permissions while GetObject still works — prefer this bucket.
            lastAmbiguousError = error;
            console.warn('[resolveBucketForKey]', bucket, normalized, error?.message || error);
            return bucket;
        }
    }

    if (lastAmbiguousError) return buckets[0] || bucketName || null;
    return null;
}

export async function s3ObjectExists(key) {
    const bucket = await resolveBucketForKey(key);
    return Boolean(bucket);
}

/**
 * Normalize a DB attachment value to an S3 key (upload inline base64 objects when needed).
 * @param {string|object|null} value
 * @param {string} folder
 * @param {string} fileName
 * @returns {Promise<string|object|null>}
 */
export async function persistStoredAttachmentValue(value, folder = 'asset-documents', fileName = 'attachment') {
    if (value == null || value === '') return null;

    if (typeof value === 'string') {
        const trimmed = value.trim();
        if (!trimmed) return null;
        if (trimmed.startsWith('data:')) {
            const uploadResult = await uploadDocumentToS3(trimmed, folder, fileName);
            return uploadResult.publicId;
        }
        const fromUrl = normalizeS3Key(trimmed);
        if (fromUrl) return fromUrl;
        if (
            trimmed.startsWith('http') ||
            S3_STORAGE_FOLDER_PREFIXES.some((prefix) => trimmed === prefix || trimmed.startsWith(`${prefix}/`))
        ) {
            return trimmed;
        }
        if (trimmed.length > 80 && !trimmed.includes('/') && !trimmed.includes(' ')) {
            const uploadResult = await uploadDocumentToS3(trimmed, folder, fileName);
            return uploadResult.publicId;
        }
        return trimmed;
    }

    if (typeof value === 'object' && !Array.isArray(value)) {
        if (value.publicId) return String(value.publicId).trim();
        if (value.data) {
            const uploadResult = await uploadDocumentToS3(
                value.data,
                folder,
                value.name || value.fileName || fileName,
            );
            return uploadResult.publicId;
        }
        const url = value.url || value.href;
        if (url) {
            const fromUrl = normalizeS3Key(String(url));
            if (fromUrl) return fromUrl;
        }
    }

    return value;
}

function sanitizeS3FileName(name, fallbackExt = 'pdf') {
    const raw = String(name || '').trim();
    let base = raw.replace(/[/\\?%*:|"<>]/g, '-').replace(/\s+/g, '-');
    if (!base || base === 'Existing-file-—-click-to-replace') {
        base = `file-${randomUUID()}.${fallbackExt}`;
    }
    if (!base.includes('.')) {
        base = `${base}.${fallbackExt}`;
    }
    return base.slice(0, 180);
}

function inferMimeAndExtension(base64Data, fileName, resourceType) {
    let contentType = 'application/octet-stream';
    let extension = 'bin';

    const typeMatch = String(base64Data || '').match(/^data:([\w/+.+-]+);base64,/i);
    if (typeMatch) {
        contentType = typeMatch[1];
        if (contentType === 'application/pdf') extension = 'pdf';
        else if (contentType === 'image/jpeg') extension = 'jpg';
        else if (contentType === 'image/png') extension = 'png';
        else {
            const tail = contentType.split('/').pop() || '';
            extension = tail.includes('.') ? tail.split('.').pop() : tail || 'bin';
        }
    } else if (fileName) {
        const lowerName = String(fileName).toLowerCase();
        if (lowerName.endsWith('.pdf')) {
            contentType = 'application/pdf';
            extension = 'pdf';
        } else if (lowerName.endsWith('.jpg') || lowerName.endsWith('.jpeg')) {
            contentType = 'image/jpeg';
            extension = 'jpg';
        } else if (lowerName.endsWith('.png')) {
            contentType = 'image/png';
            extension = 'png';
        }
    } else if (resourceType === 'image') {
        contentType = 'image/jpeg';
        extension = 'jpg';
    } else if (resourceType === 'raw') {
        contentType = 'application/pdf';
        extension = 'pdf';
    }

    return { contentType, extension };
}

async function putObjectCompat(uploadParams) {
    try {
        await s3Client.send(new PutObjectCommand(uploadParams));
    } catch (error) {
        const msg = String(error?.message || '');
        if (uploadParams.ACL && /ACL|AccessControlList|not supported/i.test(msg)) {
            const { ACL, ...withoutAcl } = uploadParams;
            await s3Client.send(new PutObjectCommand(withoutAcl));
            return;
        }
        throw error;
    }
}

export async function copyS3Object(sourceKey, destKey) {
    const source = normalizeS3Key(sourceKey);
    const dest = normalizeS3Key(destKey);
    if (!source || !dest) throw new Error('Invalid S3 keys for copy.');
    await s3Client.send(
        new CopyObjectCommand({
            Bucket: bucketName,
            CopySource: `${bucketName}/${source}`,
            Key: dest,
        })
    );
    return dest;
}

async function streamToBuffer(body) {
    if (!body) return Buffer.alloc(0);
    if (Buffer.isBuffer(body)) return body;
    if (typeof body.transformToByteArray === 'function') {
        const bytes = await body.transformToByteArray();
        return Buffer.from(bytes);
    }
    const chunks = [];
    for await (const chunk of body) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    }
    return Buffer.concat(chunks);
}

/** Download object bytes directly from S3 (preferred for server-side PDF/email). */
export async function downloadS3ObjectBytes(keyOrUrl) {
    const key = normalizeS3Key(keyOrUrl);
    if (!key) return null;

    const buckets = [];
    try {
        const resolved = await resolveBucketForKey(key);
        if (resolved) buckets.push(resolved);
    } catch (error) {
        console.warn('[downloadS3ObjectBytes] bucket lookup failed', key, error?.message || error);
    }
    if (bucketName && !buckets.includes(bucketName)) buckets.push(bucketName);

    for (const bucket of buckets) {
        try {
            const response = await s3Client.send(
                new GetObjectCommand({ Bucket: bucket, Key: key }),
            );
            const buffer = await streamToBuffer(response.Body);
            if (buffer?.length) return buffer;
        } catch (error) {
            console.warn('[downloadS3ObjectBytes]', bucket, key, error?.message || error);
        }
    }
    return null;
}

/** Copy object into archive folder; falls back to download+upload if server-side copy fails. */
export async function replicateS3ObjectToKey(sourceKey, destKey) {
    const source = normalizeS3Key(sourceKey);
    const dest = normalizeS3Key(destKey);
    if (!source || !dest) throw new Error('Invalid S3 keys for replicate.');

    if (await s3ObjectExists(source)) {
        try {
            await copyS3Object(source, dest);
            return dest;
        } catch (copyErr) {
            console.warn('[replicateS3ObjectToKey] copy failed, trying get/put:', source, copyErr?.message || copyErr);
        }
        const response = await s3Client.send(
            new GetObjectCommand({ Bucket: bucketName, Key: source })
        );
        const buffer = await streamToBuffer(response.Body);
        if (!buffer.length) throw new Error('Source object is empty.');
        await putObjectCompat({
            Bucket: bucketName,
            Key: dest,
            Body: buffer,
            ContentType: response.ContentType || 'application/octet-stream',
        });
        return dest;
    }

    throw new Error(`Source not found in storage: ${source}`);
}

/**
 * Upload document to IDrive e2 (S3 compatible)
 * @param {string} base64Data - Base64 encoded document data
 * @param {string} folder - Folder path (e.g., 'employee-documents/123')
 * @param {string} fileName - Optional file name
 * @param {string} resourceType - 'auto', 'image', 'raw' (used for extension inference)
 * @returns {Promise<{url: string, publicId: string, format: string, resourceType: string}>}
 */
export const uploadDocumentToS3 = async (base64Data, folder = 'employee-documents', fileName = null, resourceType = 'auto') => {
    try {
        if (!base64Data || typeof base64Data !== 'string') {
            throw new Error('No file data provided.');
        }

        let { contentType, extension } = inferMimeAndExtension(base64Data, fileName, resourceType);
        contentType = assertAllowedUploadMime(contentType, fileName, folder);
        if (contentType === 'application/pdf') extension = 'pdf';
        else if (contentType === 'image/jpeg') extension = 'jpg';
        else if (contentType === 'image/png') extension = 'png';

        // Clean base64 string (supports raw base64 or full data: URL)
        const cleanBase64 = String(base64Data)
            .replace(/^data:[\w/+.+-]+;base64,/i, '')
            .replace(/\s/g, '');
        if (!cleanBase64) {
            throw new Error('File data is empty.');
        }

        const buffer = Buffer.from(cleanBase64, 'base64');
        if (!buffer.length) {
            throw new Error('File data is invalid or empty.');
        }

        const safeName = sanitizeS3FileName(fileName, extension);
        const finalFileName = `${randomUUID()}-${safeName}`;

        const cleanFolder = String(folder || '').replace(/^\/+|\/+$/g, '');
        const key = cleanFolder ? `${cleanFolder}/${finalFileName}` : finalFileName;

        const uploadParams = {
            Bucket: bucketName,
            Key: key,
            Body: buffer,
            ContentType: contentType,
            ACL: 'private',
        };

        await putObjectCompat(uploadParams);

        // Generate a temporary signed URL for immediate display
        const signedUrl = await getSignedFileUrl(key);

        return {
            url: signedUrl, // Return signed URL for immediate use
            publicId: key,  // Store this Key in DB for future reference
            format: extension,
            resourceType: resourceType || 'auto'
        };

    } catch (error) {
        console.error('Error uploading to S3:', error);
        throw new Error(`Failed to upload to storage: ${error.message}`);
    }
};

/**
 * True when an S3 presigned URL is still valid for at least minRemainingSeconds.
 * Avoids re-signing the same object on every API response.
 */
export function isPresignedUrlStillFresh(url, minRemainingSeconds = 3600) {
    if (!url || typeof url !== "string" || !url.startsWith("http")) return false;
    try {
        const u = new URL(url);
        const amzDate = u.searchParams.get("X-Amz-Date");
        const amzExpires = u.searchParams.get("X-Amz-Expires");
        if (!amzDate || !amzExpires) return false;
        const issuedMs = Date.parse(
            amzDate.replace(
                /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/,
                "$1-$2-$3T$4:$5:$6Z",
            ),
        );
        const ttlSec = Number(amzExpires);
        if (Number.isNaN(issuedMs) || !Number.isFinite(ttlSec) || ttlSec <= 0) return false;
        const expiryMs = issuedMs + ttlSec * 1000;
        return Date.now() + minRemainingSeconds * 1000 < expiryMs;
    } catch {
        return false;
    }
}

/**
 * Refresh expiring presigned URLs on attachment objects (mutates items in place).
 */
export async function refreshStoredAttachmentUrls(items) {
    if (!Array.isArray(items) || items.length === 0) return items;

    await Promise.all(
        items.map(async (item) => {
            if (!item || typeof item !== 'object') return;

            if (item.url && isPresignedUrlStillFresh(item.url)) return;

            let key = item.publicId;
            if (!key && item.url) {
                key = normalizeS3Key(item.url);
            }
            if (!key) return;

            try {
                const signed = await getSignedFileUrl(key);
                if (signed) item.url = signed;
            } catch (err) {
                console.error('[refreshStoredAttachmentUrls]', err?.message || err);
            }
        }),
    );

    return items;
}

/**
 * Generate a signed URL for a private file
 * @param {string} key - The S3 key (file path) or an existing URL
 * @param {number} expiresIn - Expiration time in seconds (default 86400 = 24 hours)
 * @returns {Promise<string>} Signed URL
 */
function signedDownloadFileName(key) {
    const base = String(key || '').split('/').pop() || '';
    const uuidPrefix =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}-/i;
    const uuidStem =
        /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
    const extMatch = base.match(/^(.*?)(\.[A-Za-z0-9]{1,8})$/);
    const stem = extMatch ? extMatch[1] : base;
    const ext = extMatch ? extMatch[2] : '.pdf';
    let name = base;
    if (uuidPrefix.test(stem)) {
        const recovered = stem.replace(uuidPrefix, '').trim();
        name = recovered && !uuidStem.test(recovered) && !/^file$/i.test(recovered)
            ? `${recovered}${ext}`
            : `Document${ext}`;
    } else if (uuidStem.test(stem) || /^file-[0-9a-f-]{36}$/i.test(stem) || !base) {
        name = `Document${ext}`;
    }
    return name.replace(/[<>:"/\\|?*\u0000-\u001F]/g, ' ').replace(/\s+/g, ' ').trim() || `Document${ext}`;
}

export const getSignedFileUrl = async (key, expiresIn = 86400) => {
    try {
        if (!key) return null;

        // If key is already a full URL, try to extract the object key
        const normalizedFromUrl = normalizeS3Key(key);
        if (normalizedFromUrl) {
            key = normalizedFromUrl;
        } else if (typeof key === 'string' && key.startsWith('http')) {
            return null;
        }

        // Handle base64 fallbacks (if any old data exists)
        if (typeof key === 'string' && key.startsWith('data:')) {
            return key;
        }

        const resolvedBucket = (await resolveBucketForKey(key)) || bucketName;
        if (!resolvedBucket) return null;

        const fileName = signedDownloadFileName(key);
        const asciiName = fileName.replace(/[^\x20-\x7E]/g, '_').replace(/"/g, '');
        try {
            const namedCommand = new GetObjectCommand({
                Bucket: resolvedBucket,
                Key: key,
                ResponseContentDisposition: `inline; filename="${asciiName}"; filename*=UTF-8''${encodeURIComponent(fileName)}`,
            });
            return await getSignedUrl(s3Client, namedCommand, { expiresIn });
        } catch (namedError) {
            console.warn('[getSignedFileUrl] named download fallback', namedError?.message || namedError);
        }

        const command = new GetObjectCommand({
            Bucket: resolvedBucket,
            Key: key,
        });

        const url = await getSignedUrl(s3Client, command, { expiresIn });
        return url;
    } catch (error) {
        console.error('Error generating signed URL:', error);
        return null;
    }
};

/**
 * Sign a storage key/URL for API responses. On failure keep the original value
 * so clients can still open via /storage/file (key) instead of losing the file.
 */
export async function signOrKeepAttachmentUrl(value, expiresIn = 86400) {
    if (value == null || value === '') return value;
    if (typeof value !== 'string') return value;
    const signed = await getSignedFileUrl(value, expiresIn);
    return signed || value;
}

function sleep(ms) {
    return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Ensure an attachment is stored permanently in S3 before saving metadata to MongoDB.
 * Uploads inline base64 when needed; verifies existing keys. Never returns without publicId.
 */
export async function ensureAttachmentPersistedToS3(
    attachment,
    { folder = 'employee-documents', fileName = 'attachment.pdf', resourceType = 'auto', retries = 3 } = {},
) {
    if (!attachment || typeof attachment !== 'object') return null;

    const name = attachment.name || attachment.fileName || fileName;
    const mimeType = attachment.mimeType || attachment.mime || 'application/pdf';

    const existingKey = attachment.publicId ? normalizeS3Key(String(attachment.publicId).trim()) : null;
    if (existingKey && (await s3ObjectExists(existingKey))) {
        const signedUrl = await getSignedFileUrl(existingKey);
        return {
            name,
            mimeType,
            publicId: existingKey,
            url: signedUrl || attachment.url || '',
        };
    }

    const urlKey = attachment.url ? normalizeS3Key(String(attachment.url).trim()) : null;
    if (urlKey && (await s3ObjectExists(urlKey))) {
        const signedUrl = await getSignedFileUrl(urlKey);
        return {
            name,
            mimeType,
            publicId: urlKey,
            url: signedUrl || attachment.url || '',
        };
    }

    const data = attachment.data || attachment.base64;
    if (data) {
        const dataStr = typeof data === 'string' ? data : String(data);
        let lastErr;
        for (let attempt = 1; attempt <= retries; attempt += 1) {
            try {
                const uploaded = await uploadDocumentToS3(dataStr, folder, name, resourceType);
                return {
                    name,
                    mimeType,
                    publicId: uploaded.publicId,
                    url: uploaded.url || '',
                };
            } catch (err) {
                lastErr = err;
                console.warn(
                    `[ensureAttachmentPersistedToS3] upload attempt ${attempt}/${retries} failed:`,
                    err?.message || err,
                );
                if (attempt < retries) await sleep(500 * attempt);
            }
        }
        throw new Error(
            `Failed to persist attachment to storage after ${retries} attempts: ${lastErr?.message || lastErr}`,
        );
    }

    if (existingKey || urlKey) {
        throw new Error(`Attachment file missing from storage: ${existingKey || urlKey}`);
    }

    return null;
}

/** Repair attachment arrays/objects that still hold inline data — upload to S3 and strip data field. */
export async function repairStoredAttachments(items, { folder, fileName = 'attachment.pdf', resourceType = 'auto' } = {}) {
    if (!items) return items;
    const list = Array.isArray(items) ? items : [items];

    await Promise.all(
        list.map(async (item, index) => {
            if (!item || typeof item !== 'object') return;
            if (item.publicId && (await s3ObjectExists(normalizeS3Key(item.publicId)))) return;
            if (!item.data && !item.base64) return;

            const persisted = await ensureAttachmentPersistedToS3(item, {
                folder,
                fileName: item.name || `${fileName}-${index + 1}`,
                resourceType,
            });
            if (!persisted?.publicId) return;

            item.publicId = persisted.publicId;
            item.url = persisted.url;
            item.name = persisted.name || item.name;
            item.mimeType = persisted.mimeType || item.mimeType;
            delete item.data;
            delete item.base64;
        }),
    );

    return items;
}

/** Store S3 object key in DB — never persist expiring signed URLs when the key can be extracted. */
export function attachmentValueForDatabase(value) {
    if (value == null || value === '') return value;
    if (typeof value !== 'string') return value;
    const trimmed = value.trim();
    if (!trimmed || trimmed.startsWith('data:')) return value;
    const key = normalizeS3Key(trimmed);
    return key || trimmed;
}

/**
 * Delete document from IDrive e2
 * @param {string} key - The S3 key (file path)
 * @returns {Promise<void>}
 */
export const deleteDocumentFromS3 = async (key) => {
    try {
        const normalized = normalizeS3Key(key);
        if (!normalized) return;

        const deleteParams = {
            Bucket: bucketName,
            Key: normalized,
        };

        await s3Client.send(new DeleteObjectCommand(deleteParams));
        console.log(`Successfully deleted ${normalized} from S3`);
    } catch (error) {
        console.error('Error deleting from S3:', error);
        // Don't throw for delete errors to avoid breaking main flows
    }
};
