import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { SICK_LEAVE_PDF_MAX_BYTES, sickLeaveAttachmentError } from './sickLeaveAttachment.js';

function pdfDataUrl(bytes = 32) {
    const body = Buffer.alloc(bytes);
    body.write('%PDF-1.4');
    return `data:application/pdf;base64,${body.toString('base64')}`;
}

describe('sickLeaveAttachmentError', () => {
    it('accepts a PDF at or under 5 MB', () => {
        assert.equal(sickLeaveAttachmentError(pdfDataUrl(), 'medical.pdf'), '');
        assert.equal(sickLeaveAttachmentError(pdfDataUrl(SICK_LEAVE_PDF_MAX_BYTES), 'medical.pdf'), '');
    });

    it('requires a file unless the caller marks it optional', () => {
        assert.match(sickLeaveAttachmentError('', 'medical.pdf'), /required/i);
        assert.equal(sickLeaveAttachmentError('', 'medical.pdf', { required: false }), '');
    });

    it('rejects JPEG and files that are not a real PDF', () => {
        const jpeg = Buffer.from([0xff, 0xd8, 0xff, 0xd9]).toString('base64');
        assert.match(sickLeaveAttachmentError(`data:image/jpeg;base64,${jpeg}`, 'scan.jpg'), /PDF/);
        assert.match(sickLeaveAttachmentError(`data:application/pdf;base64,${jpeg}`, 'scan.pdf'), /PDF/);
    });

    it('rejects a PDF larger than 5 MB', () => {
        assert.match(
            sickLeaveAttachmentError(pdfDataUrl(SICK_LEAVE_PDF_MAX_BYTES + 1), 'medical.pdf'),
            /5 MB/,
        );
    });
});
