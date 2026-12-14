// Stand-in for editor/pdfjs.js in jsdom tests: a document's page count is its first byte. Calls are logged on
// window.__pdfLog.
const log = (globalThis.__pdfLog = { docs: [], renders: 0 });
const viewport = (scale) => ({ width: 600 * scale, height: 800 * scale, scale, rotation: 0, rawDims: { pageWidth: 600, pageHeight: 800, pageX: 0, pageY: 0 } });

export const pdfjs = {
  getDocument({ data }) {
    const n = data[0];
    log.docs.push(n);
    return {
      promise: Promise.resolve({
        numPages: n,
        async getPage() {
          return {
            getViewport: ({ scale }) => viewport(scale),
            render: () => { log.renders++; return { promise: Promise.resolve(), cancel() {} }; },
            streamTextContent: () => ({}),
          };
        },
        destroy() { return Promise.resolve(); },
      }),
    };
  },
  TextLayer: class { render() { return Promise.resolve(); } },
};
