import http from 'http';
import fs from 'fs';
import path from 'path';
import puppeteer from 'puppeteer';

const root = 'c:/Users/Vega/Desktop/ERP_Project/VERP_backend';
const sample = process.argv[2] || 'C:/Users/Vega/Downloads/VEGA_Asset_Handover_VEGA-ASSET-253.pdf';
const prefix = process.argv[3] || 'handover-253';
const outDir = path.join(root, 'tmp-pdf-preview');
fs.mkdirSync(outDir, { recursive: true });

const html = `<!DOCTYPE html><html><body style="margin:0;background:#fff">
<script type="module">
import * as pdfjsLib from '/pdfjs/pdf.mjs';
pdfjsLib.GlobalWorkerOptions.workerSrc = '/pdfjs/pdf.worker.mjs';
const pdf = await pdfjsLib.getDocument('/sample.pdf').promise;
document.body.dataset.pages = String(pdf.numPages);
for (let i = 1; i <= pdf.numPages; i++) {
  const page = await pdf.getPage(i);
  const viewport = page.getViewport({ scale: 1.6 });
  const canvas = document.createElement('canvas');
  canvas.width = viewport.width; canvas.height = viewport.height;
  canvas.id = 'p' + i;
  document.body.appendChild(canvas);
  await page.render({ canvasContext: canvas.getContext('2d'), viewport }).promise;
}
document.body.dataset.ready = 'true';
</script></body></html>`;
fs.writeFileSync(path.join(outDir, 'render-handover.html'), html);

const mime = {
    '.html': 'text/html',
    '.mjs': 'text/javascript',
    '.js': 'text/javascript',
    '.pdf': 'application/pdf',
};
const server = http.createServer((req, res) => {
    let file = null;
    if (req.url === '/sample.pdf') file = sample;
    else if (req.url === '/' || req.url === '/render-handover.html') file = path.join(outDir, 'render-handover.html');
    else if (req.url.startsWith('/pdfjs/')) file = path.join(root, 'node_modules/pdfjs-dist/build', req.url.slice(7));
    if (!file || !fs.existsSync(file)) {
        res.writeHead(404);
        res.end('missing');
        return;
    }
    res.writeHead(200, { 'Content-Type': mime[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
});
await new Promise((resolve) => server.listen(8768, resolve));
const browser = await puppeteer.launch({
    headless: true,
    executablePath: 'C:/Program Files/Google/Chrome/Application/chrome.exe',
    args: ['--no-sandbox'],
});
const page = await browser.newPage();
await page.setViewport({ width: 1100, height: 1600, deviceScaleFactor: 1 });
await page.goto('http://127.0.0.1:8768/render-handover.html', { waitUntil: 'networkidle0', timeout: 30000 });
await page.waitForFunction(() => document.body.dataset.ready === 'true', { timeout: 20000 });
const pages = Number(await page.evaluate(() => document.body.dataset.pages || '0'));
for (let i = 1; i <= pages; i += 1) {
    const el = await page.$(`#p${i}`);
    await el.screenshot({ path: path.join(outDir, `${prefix}-p${i}.png`) });
}
await browser.close();
server.close();
console.log('pages', pages);
