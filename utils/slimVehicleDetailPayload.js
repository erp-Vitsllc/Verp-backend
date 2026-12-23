import mongoose from 'mongoose';
import AssetItem from '../models/AssetItem.js';

const HEAVY_DESCRIPTION_BYTES = 8000;

function descriptionByteLength(description) {
    return Buffer.byteLength(String(description || ''), 'utf8');
}

export function isHeavyVehicleDocumentDescription(description) {
    const raw = String(description || '');
    if (!raw) return false;
    if (descriptionByteLength(raw) > HEAVY_DESCRIPTION_BYTES) return true;
    if (raw.includes('data:')) return true;
    return raw.includes('"receiverAssessment"');
}

export function slimVehicleDocumentForPaint(doc, { keepEmbeddedAttachments = false } = {}) {
    const description = String(doc?.description || '');
    const descriptionDeferred = Boolean(doc?.descriptionDeferred) || isHeavyVehicleDocumentDescription(description);
    const attachment = doc?.attachment || null;
    const attachmentIsEmbedded = String(attachment || '').startsWith('data:');
    return {
        _id: doc?._id,
        type: doc?.type,
        name: doc?.name,
        documentType: doc?.documentType,
        title: doc?.title,
        description: descriptionDeferred ? '' : description,
        descriptionDeferred,
        issueDate: doc?.issueDate,
        expiryDate: doc?.expiryDate,
        issueAuthority: doc?.issueAuthority,
        fee: doc?.fee,
        amount: doc?.amount,
        status: doc?.status,
        isLive: doc?.isLive,
        archiveReason: doc?.archiveReason,
        meta: doc?.meta,
        createdAt: doc?.createdAt,
        updatedAt: doc?.updatedAt,
        attachment: attachmentIsEmbedded && !keepEmbeddedAttachments ? null : attachment,
        hasAttachment: Boolean(attachment),
    };
}

export function slimVehicleDocumentsForPaint(documents, options) {
    return (Array.isArray(documents) ? documents : []).map((doc) =>
        slimVehicleDocumentForPaint(doc, options),
    );
}

/**
 * Load document cards without pulling multi-hundred-KB inspection descriptions
 * or embedded base64 files across the Atlas connection.
 */
export async function loadSlimVehicleDocumentsForPaint(
    assetId,
    { keepEmbeddedAttachments = false } = {},
) {
    if (!assetId || !mongoose.Types.ObjectId.isValid(String(assetId))) return [];
    const attachmentProjection = keepEmbeddedAttachments
        ? '$$d.attachment'
        : {
              $cond: [
                  {
                      $and: [
                          { $eq: [{ $type: '$$d.attachment' }, 'string'] },
                          { $eq: [{ $substrCP: ['$$d.attachment', 0, 5] }, 'data:'] },
                      ],
                  },
                  '',
                  '$$d.attachment',
              ],
          };
    const rows = await AssetItem.aggregate([
        { $match: { _id: new mongoose.Types.ObjectId(String(assetId)) } },
        {
            $project: {
                documents: {
                    $map: {
                        input: { $ifNull: ['$documents', []] },
                        as: 'd',
                        in: {
                            _id: '$$d._id',
                            type: '$$d.type',
                            name: '$$d.name',
                            documentType: '$$d.documentType',
                            title: '$$d.title',
                            issueDate: '$$d.issueDate',
                            expiryDate: '$$d.expiryDate',
                            issueAuthority: '$$d.issueAuthority',
                            fee: '$$d.fee',
                            amount: '$$d.amount',
                            status: '$$d.status',
                            isLive: '$$d.isLive',
                            archiveReason: '$$d.archiveReason',
                            meta: '$$d.meta',
                            createdAt: '$$d.createdAt',
                            updatedAt: '$$d.updatedAt',
                            attachment: attachmentProjection,
                            description: {
                                $let: {
                                    vars: { desc: { $ifNull: ['$$d.description', ''] } },
                                    in: {
                                        $cond: [
                                            { $gt: [{ $strLenBytes: '$$desc' }, HEAVY_DESCRIPTION_BYTES] },
                                            '',
                                            '$$desc',
                                        ],
                                    },
                                },
                            },
                            descriptionDeferred: {
                                $gt: [
                                    { $strLenBytes: { $ifNull: ['$$d.description', ''] } },
                                    HEAVY_DESCRIPTION_BYTES,
                                ],
                            },
                        },
                    },
                },
            },
        },
    ]);
    return slimVehicleDocumentsForPaint(rows?.[0]?.documents, { keepEmbeddedAttachments });
}

/** True when an invoice exists, without transferring a base64 PDF. */
export async function vehicleHasInvoiceFile(assetId) {
    if (!assetId || !mongoose.Types.ObjectId.isValid(String(assetId))) return false;
    const rows = await AssetItem.aggregate([
        { $match: { _id: new mongoose.Types.ObjectId(String(assetId)) } },
        {
            $project: {
                hasInvoiceFile: {
                    $gt: [{ $strLenCP: { $ifNull: ['$invoiceFile', ''] } }, 0],
                },
            },
        },
    ]);
    return Boolean(rows?.[0]?.hasInvoiceFile);
}

export function isEmbeddedAttachmentValue(value) {
    return String(value || '').startsWith('data:');
}
