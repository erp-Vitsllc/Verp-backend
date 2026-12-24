import test from 'node:test';
import assert from 'node:assert/strict';
import {
    applyInitiateFilesToAdminReview,
    filterAdminReviewPhotosToKeep,
    isInitiateDocumentFile,
    isInitiateImageFile,
    keepAdminReviewPhotos,
} from './copyInitiateFilesToAdminReview.js';

test('classifies initiate images and documents', () => {
    assert.equal(isInitiateImageFile({ name: 'dent.jpg', mime: 'image/jpeg', url: 'a' }), true);
    assert.equal(isInitiateDocumentFile({ name: 'report.pdf', mime: 'application/pdf', url: 'b' }), true);
    assert.equal(isInitiateImageFile({ name: 'report.pdf', mime: 'application/pdf', url: 'b' }), false);
});

test('copies accident initiate images and the first document into admin review', () => {
    const remark = applyInitiateFilesToAdminReview(
        {
            supportingFiles: [
                { url: 'img-1', name: 'front.jpg', mime: 'image/jpeg' },
                { url: 'doc-1', name: 'note.pdf', mime: 'application/pdf' },
                { url: 'doc-2', name: 'extra.pdf', mime: 'application/pdf' },
            ],
        },
        'Accident Repair',
    );
    assert.deepEqual(remark.accidentImages, [{ url: 'img-1', name: 'front.jpg', mime: 'image/jpeg' }]);
    assert.equal(remark.tireConditionUrl, 'doc-1');
    assert.equal(remark.tireConditionName, 'note.pdf');
});

test('copies mechanical initiate images and leaves other document empty', () => {
    const remark = applyInitiateFilesToAdminReview(
        {
            supportingFiles: [
                { url: 'img-1', name: 'engine.jpeg', mime: 'image/jpeg' },
                { url: 'doc-1', name: 'note.pdf', mime: 'application/pdf' },
            ],
        },
        'Mechanical Work',
    );
    assert.equal(remark.bodyWorkImages.length, 1);
    assert.equal(remark.tireConditionUrl, undefined);
});

test('does not copy oil service initiate files into admin review', () => {
    const remark = applyInitiateFilesToAdminReview(
        {
            supportingFiles: [{ url: 'img-1', name: 'oil.jpg', mime: 'image/jpeg' }],
        },
        'Oil Service',
    );
    assert.equal(remark.accidentImages, undefined);
    assert.equal(remark.bodyWorkImages, undefined);
    assert.equal(remark.tireConditionUrl, undefined);
});

test('keeps remaining rectification photos by storage key', () => {
    const kept = keepAdminReviewPhotos(
        [
            { url: 'asset-service-attachments/keep.jpg', name: 'keep.jpg' },
            { url: 'asset-service-attachments/drop.jpg', name: 'drop.jpg' },
        ],
        [{ url: 'asset-service-attachments/from-initiate.jpg', name: 'from-initiate.jpg', mime: 'image/jpeg' }],
        [
            {
                url: 'https://files.example/asset-service-attachments/keep.jpg?X-Amz-Signature=abc',
                name: 'keep.jpg',
            },
            {
                url: 'https://files.example/asset-service-attachments/from-initiate.jpg?X-Amz-Signature=abc',
                name: 'from-initiate.jpg',
            },
        ],
    );
    assert.deepEqual(kept, [
        { url: 'asset-service-attachments/keep.jpg', name: 'keep.jpg' },
        { url: 'asset-service-attachments/from-initiate.jpg', name: 'from-initiate.jpg', mime: 'image/jpeg' },
    ]);
});

test('drops initiate photos that were removed from admin review', () => {
    const filtered = filterAdminReviewPhotosToKeep(
        [
            { url: 'asset-service-attachments/keep.jpg', name: 'keep.jpg' },
            { url: 'asset-service-attachments/removed.jpg', name: 'removed.jpg' },
            { url: 'asset-service-attachments/new.jpg', name: 'new.jpg' },
        ],
        [{ url: 'asset-service-attachments/keep.jpg', name: 'keep.jpg' }],
        [{ url: 'asset-service-attachments/new.jpg', name: 'new.jpg' }],
    );
    assert.deepEqual(filtered, [
        { url: 'asset-service-attachments/keep.jpg', name: 'keep.jpg' },
        { url: 'asset-service-attachments/new.jpg', name: 'new.jpg' },
    ]);
});

test('does not overwrite an existing accident other document', () => {
    const remark = applyInitiateFilesToAdminReview(
        {
            tireConditionUrl: 'already-there',
            tireConditionName: 'kept.pdf',
            supportingFiles: [{ url: 'doc-1', name: 'note.pdf', mime: 'application/pdf' }],
        },
        'Accident Repair',
    );
    assert.equal(remark.tireConditionUrl, 'already-there');
    assert.equal(remark.tireConditionName, 'kept.pdf');
});
