import fs from 'fs';
import path from 'path';
import { buildToolsHandoverFormHtml } from '../utils/buildToolsHandoverFormHtml.js';
import { generatePdfFromHtml, pdfOutputToBuffer } from '../utils/generatePdf.js';
import { BULK_ASSIGNMENT_HANDOVER_PDF_SELECTOR } from '../utils/assetHandoverPdfConstants.js';

const html = buildToolsHandoverFormHtml(
    [
        {
            assetId: 'VEGA-ASSET-253',
            name: 'DELL LAPTOP',
            assetValue: 5950,
            quantity: 1,
            accessories: [
                { name: 'Charger', accessoryId: 'VEGA-ASSET-253A', amount: 0, status: 'Attached' },
                { name: 'Bag', accessoryId: 'VEGA-ASSET-253B', amount: 0, status: 'Attached' },
                { name: 'laptop stand', accessoryId: 'VEGA-ASSET-253C', amount: 100, status: 'Attached' },
                { name: 'Mouse & Keyboard', accessoryId: 'VEGA-ASSET-253D', amount: 70, status: 'Attached' },
            ],
        },
    ],
    {
        assigneeName: 'AFSAL PONAKKUZHI ASARAF',
        employeeCode: 'VEGA-HR-00004',
        department: '',
        hodName: '',
        assignerName: 'Raseel Muhammad',
        handoverDate: new Date('2026-12-25T00:00:00Z'),
        showAssigneeSignature: false,
    },
);

const outDir = path.join(process.cwd(), 'tmp-pdf-preview');
fs.writeFileSync(path.join(outDir, 'new-handover.html'), html);
const raw = await generatePdfFromHtml(html, BULK_ASSIGNMENT_HANDOVER_PDF_SELECTOR);
const buf = pdfOutputToBuffer(raw);
fs.writeFileSync(path.join(outDir, 'new-handover.pdf'), buf);
console.log('pdf-bytes', buf.length);
