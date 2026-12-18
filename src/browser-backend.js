import * as pdfjs from "./vendor/pdf.mjs";
import { PDFDocument } from "./vendor/pdf-lib.esm.min.js";

pdfjs.GlobalWorkerOptions.workerSrc = new URL("./vendor/pdf.worker.mjs", import.meta.url).href;

const MAX_PIXELS = 40_000_000;
const MAX_SIDE = 16384;
const engineOptions = {
  cMapUrl: new URL("./vendor/cmaps/", import.meta.url).href,
  cMapPacked: true,
  standardFontDataUrl: new URL("./vendor/standard_fonts/", import.meta.url).href,
  wasmUrl: new URL("./vendor/wasm/", import.meta.url).href,
  iccUrl: new URL("./vendor/iccs/", import.meta.url).href,
  isEvalSupported: false,
  // Fail on parsing/rendering errors rather than knowingly exporting a partial page.
  stopAtErrors: true,
};

function checkAbort(signal) {
  if (signal?.aborted) throw new DOMException("Export cancelled.", "AbortError");
}

function nextFrame() {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function toPng(canvas) {
  return new Promise((resolve, reject) => {
    canvas.toBlob((blob) => blob ? resolve(blob) : reject(new Error("The browser could not encode this page. Try a lower DPI.")), "image/png");
  });
}

function validateBoxes(boxes, pageCount) {
  if (!Array.isArray(boxes) || boxes.length !== pageCount) throw new Error("Invalid page redactions.");
  if (boxes.reduce((sum, page) => sum + (Array.isArray(page) ? page.length : 100001), 0) > 100000) {
    throw new Error("Too many redaction boxes.");
  }
  for (const page of boxes) {
    for (const box of page) {
      const bounds = box?.bounds;
      if (!Array.isArray(bounds) || bounds.length !== 4 || !bounds.every((v) => typeof v === "number" && Number.isFinite(v)) ||
          !(0 <= bounds[0] && bounds[0] < bounds[2] && bounds[2] <= 1 && 0 <= bounds[1] && bounds[1] < bounds[3] && bounds[3] <= 1)) {
        throw new Error("Redaction boxes must lie inside their page.");
      }
      if (typeof box.colour !== "string" || !/^#[0-9a-f]{6}$/i.test(box.colour)) throw new Error("Redaction colours must be opaque six-digit hex colours.");
    }
  }
}

async function renderCanvas(pdf, index, scale, signal) {
  checkAbort(signal);
  const page = await pdf.getPage(index + 1);
  checkAbort(signal);
  const viewport = page.getViewport({ scale });
  const width = Math.ceil(viewport.width), height = Math.ceil(viewport.height);
  if (!Number.isFinite(width + height) || width < 1 || height < 1 || width > MAX_SIDE || height > MAX_SIDE || width * height > MAX_PIXELS) {
    throw new Error(`Page ${index + 1} is too large to render safely. Try a lower export DPI.`);
  }
  const canvas = document.createElement("canvas");
  canvas.width = width; canvas.height = height;
  const context = canvas.getContext("2d", { alpha: false });
  if (!context) { canvas.width = canvas.height = 1; throw new Error("Could not allocate a page canvas. Try a lower DPI."); }
  let task;
  const cancel = () => task?.cancel();
  try {
    // The preview and export use the same appearance and rotation settings.
    // Interactive widgets are painted into the canvas, never copied as objects.
    task = page.render({ canvasContext: context, viewport, background: "white",
      annotationMode: pdfjs.AnnotationMode.ENABLE_STORAGE, intent: "display" });
    signal?.addEventListener("abort", cancel, { once: true });
    checkAbort(signal);
    await task.promise;
    checkAbort(signal);
    return canvas;
  } catch (error) {
    canvas.width = canvas.height = 1;
    checkAbort(signal);
    throw error;
  } finally { signal?.removeEventListener("abort", cancel); }
}

async function verifyOutput(bytes, expectedPages, progress, signal) {
  checkAbort(signal);
  // Copy because PDF.js transfers ownership of input buffers to its worker.
  const loading = pdfjs.getDocument({ ...engineOptions, data: bytes.slice() });
  const cancel = () => { loading.destroy().catch(() => {}); };
  signal?.addEventListener("abort", cancel, { once: true });
  try {
    checkAbort(signal);
    const pdf = await loading.promise;
    if (pdf.numPages !== expectedPages || await pdf.getAttachments() || await pdf.getJSActions() || await pdf.getFieldObjects()) {
      throw new Error("Output verification failed. No PDF was downloaded.");
    }
    for (let index = 0; index < expectedPages; index++) {
      checkAbort(signal);
      progress(`Checking exported page ${index + 1} of ${expectedPages}…`);
      const page = await pdf.getPage(index + 1);
      const text = await page.getTextContent();
      const annotations = await page.getAnnotations();
      if (text.items.length || annotations.length) throw new Error("Output verification failed. No PDF was downloaded.");
      page.cleanup();
      await nextFrame();
    }
  } catch (error) {
    checkAbort(signal);
    throw error;
  } finally {
    signal?.removeEventListener("abort", cancel);
    await loading.destroy();
  }
}

export function createBrowserBackend() {
  let active = null;
  function requireActive(doc) {
    if (!active || active.info.id !== doc.id) throw new Error("The active PDF changed. Open it again.");
    return active.pdf;
  }
  return {
    cancellable: true,
    async open(file, password, progress) {
      const loading = pdfjs.getDocument({ ...engineOptions, data: new Uint8Array(await file.arrayBuffer()), password });
      try {
        const pdf = await loading.promise;
        if (!pdf.numPages) throw new Error("Choose a PDF containing at least one page.");
        const metadata = await pdf.getMetadata();
        if (metadata.info.IsXFAPresent) {
          throw new Error("XFA forms are not supported in the browser editor. Flatten the form to a standard PDF first.");
        }
        const pages = [];
        for (let index = 0; index < pdf.numPages; index++) {
          progress(`Reading page ${index + 1} of ${pdf.numPages}…`);
          const page = await pdf.getPage(index + 1);
          const viewport = page.getViewport({ scale: 1 });
          if (!Number.isFinite(viewport.width + viewport.height) || viewport.width <= 0 || viewport.height <= 0) {
            throw new Error(`Page ${index + 1} has an invalid size.`);
          }
          pages.push({ width: viewport.width, height: viewport.height });
        }
        const info = { id: crypto.randomUUID(), name: file.name, pages };
        const previous = active;
        // PDF.js 6 releases the worker through its loading task, not the proxy.
        if (previous) await previous.loading.destroy();
        active = { pdf, info, loading };
        return info;
      } catch (error) {
        await loading.destroy();
        if (error.name === "PasswordException") throw Object.assign(new Error("This PDF needs a valid password."), { password_required: true });
        if (error.name === "InvalidPDFException") throw new Error("Could not open this PDF. It may be damaged or invalid.");
        throw error;
      }
    },
    async preview(doc, index) {
      const pdf = requireActive(doc);
      const page = doc.pages[index];
      const scale = Math.min(2, 2600 / Math.max(page.width, page.height));
      const canvas = await renderCanvas(pdf, index, scale);
      try { return await toPng(canvas); }
      finally { canvas.width = canvas.height = 1; }
    },
    async export(doc, boxes, dpi, progress, signal, included) {
      const pdf = requireActive(doc);
      if (![150, 200, 300].includes(dpi)) throw new Error("Choose 150, 200, or 300 DPI.");
      validateBoxes(boxes, pdf.numPages);
      if (!Array.isArray(included) || included.length !== pdf.numPages || !included.every((keep) => typeof keep === "boolean")) {
        throw new Error("Invalid page selection.");
      }
      const selectedPages = included.flatMap((keep, index) => keep ? [index] : []);
      if (!selectedPages.length) throw new Error("Select at least one page to export.");
      // Always start with an empty PDF. Never load/copy the input into pdf-lib.
      const output = await PDFDocument.create({ updateMetadata: false });
      for (const [position, index] of selectedPages.entries()) {
        checkAbort(signal);
        progress(`Rendering source page ${index + 1} (${position + 1} of ${selectedPages.length} selected) at ${dpi} DPI…`);
        await nextFrame();
        const canvas = await renderCanvas(pdf, index, dpi / 72, signal);
        try {
          const context = canvas.getContext("2d");
          for (const { bounds: [x0, y0, x1, y1], colour } of boxes[index]) {
            context.fillStyle = colour;
            // Round outwards and include one extra boundary pixel.
            const left = Math.max(0, Math.floor(x0 * canvas.width) - 1);
            const top = Math.max(0, Math.floor(y0 * canvas.height) - 1);
            const right = Math.min(canvas.width, Math.ceil(x1 * canvas.width) + 1);
            const bottom = Math.min(canvas.height, Math.ceil(y1 * canvas.height) + 1);
            context.fillRect(left, top, right - left, bottom - top);
          }
          checkAbort(signal);
          const png = await toPng(canvas);
          const image = await output.embedPng(await png.arrayBuffer());
          const { width, height } = doc.pages[index];
          const cleanPage = output.addPage([width, height]);
          cleanPage.drawImage(image, { x: 0, y: 0, width, height });
          // Flush each image to release the decoded RGB/alpha buffers promptly.
          await output.flush();
        } finally { canvas.width = canvas.height = 1; }
        (await pdf.getPage(index + 1)).cleanup();
      }
      checkAbort(signal);
      progress("Encoding the new PDF…");
      await nextFrame();
      const bytes = await output.save({ objectsPerTick: 20 });
      await verifyOutput(bytes, selectedPages.length, progress, signal);
      checkAbort(signal);
      return new Blob([bytes], { type: "application/pdf" });
    },
  };
}
