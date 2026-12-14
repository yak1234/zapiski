// pdf.js for the editor window. The worker is a local file copied next to the bundle by build.mjs
// (editor/dist/pdf.worker.min.mjs): no CDN, and the page's CSP allows workers only from 'self' and blob:.
import * as pdfjs from 'pdfjs-dist';

// Relative to editor/index.html.
pdfjs.GlobalWorkerOptions.workerSrc = 'dist/pdf.worker.min.mjs';

export { pdfjs };
