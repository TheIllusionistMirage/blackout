import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdir, mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { inflateSync } from "node:zlib";
import { chromium } from "playwright";
import { PDFDocument, PDFName, PDFRawStream, PDFString, degrees, rgb } from "pdf-lib";
import { serveStatic } from "../scripts/serve-static.mjs";

async function makeSource() {
  const doc = await PDFDocument.create();
  doc.setAuthor("PRIVATE-AUTHOR");
  doc.setSubject("PRIVATE-SUBJECT");
  doc.setTitle("PRIVATE-TITLE");
  await doc.attach(new TextEncoder().encode("PRIVATE-ATTACHMENT"), "secret.txt");
  doc.addJavaScript("PRIVATE-SCRIPT", "console.println('PRIVATE-JAVASCRIPT');");
  const page = doc.addPage([360, 480]);
  page.drawText("SECRET-IDENTIFIER-74981", { x: 30, y: 410, size: 14 });
  page.drawText("Visible public information", { x: 30, y: 330, size: 12 });
  page.drawText("HIDDEN-OCR-SECRET", { x: 30, y: 290, size: 12, opacity: 0 });
  const qr = await doc.embedPng(await readFile(new URL("./fixtures/qr.png", import.meta.url)));
  page.drawImage(qr, { x: 40, y: 140, width: 100, height: 100 });
  const field = doc.getForm().createTextField("PRIVATE-FIELD");
  field.setText("PRIVATE-FORM-VALUE");
  field.addToPage(page, { x: 30, y: 60, width: 280, height: 30 });
  field.setFontSize(12);
  page.node.addAnnot(doc.context.register(doc.context.obj({
    Type: "Annot", Subtype: "Text", Rect: [280, 400, 300, 420], Contents: PDFString.of("PRIVATE-ANNOTATION"),
  })));
  page.node.addAnnot(doc.context.register(doc.context.obj({
    Type: "Annot", Subtype: "Link", Rect: [30, 325, 280, 345],
    A: { Type: "Action", S: "URI", URI: PDFString.of("https://example.com/PRIVATE-LINK") },
  })));
  const second = doc.addPage([240, 180]);
  second.drawRectangle({ x: 0, y: 0, width: 240, height: 180, color: rgb(1, 0, 0) });
  second.drawText("Second page", { x: 25, y: 80, size: 12 });
  second.setCropBox(20, 30, 180, 120);
  second.setRotation(degrees(90));
  return doc.save();
}

function embeddedImages(doc) {
  return doc.context.enumerateIndirectObjects()
    .filter(([, object]) => object instanceof PDFRawStream && object.dict.get(PDFName.of("Subtype"))?.toString() === "/Image")
    .map(([, stream]) => {
      const width = stream.dict.get(PDFName.of("Width")).asNumber();
      const height = stream.dict.get(PDFName.of("Height")).asNumber();
      assert.equal(stream.dict.get(PDFName.of("ColorSpace")).toString(), "/DeviceRGB");
      assert.equal(stream.dict.get(PDFName.of("BitsPerComponent")).asNumber(), 8);
      assert.equal(stream.dict.get(PDFName.of("Filter")).toString(), "/FlateDecode");
      const pixels = inflateSync(stream.contents);
      assert.equal(pixels.length, width * height * 3);
      return { width, height, pixels };
    });
}

function assertBlack(image, [x0, y0, x1, y1]) {
  for (let y = Math.ceil(y0 * image.height) + 1; y < Math.floor(y1 * image.height) - 1; y++) {
    const start = (y * image.width + Math.ceil(x0 * image.width) + 1) * 3;
    const end = (y * image.width + Math.floor(x1 * image.width) - 1) * 3;
    assert.ok(image.pixels.subarray(start, end).every((value) => value === 0), `Unmasked embedded pixels on row ${y}`);
  }
}

function assertColour(image, [x0, y0, x1, y1], colour) {
  for (let y = Math.ceil(y0 * image.height) + 1; y < Math.floor(y1 * image.height) - 1; y++) {
    for (let x = Math.ceil(x0 * image.width) + 1; x < Math.floor(x1 * image.width) - 1; x++) {
      const offset = (y * image.width + x) * 3;
      assert.deepEqual(Array.from(image.pixels.subarray(offset, offset + 3)), colour, `Unexpected embedded pixels at ${x}, ${y}`);
    }
  }
}

test("browser-only redactor on a GitHub Pages project path", { timeout: 180000 }, async (t) => {
  const root = path.resolve("dist");
  const server = await serveStatic(root, { basePath: "/example-project/" });
  const origin = `http://127.0.0.1:${server.address().port}`;
  const address = origin + "/example-project/";
  const temp = await mkdtemp(path.join(tmpdir(), "blackout-test-"));
  const sourcePath = path.join(temp, "source.pdf");
  await writeFile(sourcePath, await makeSource());
  await mkdir("test-results", { recursive: true });
  let browser;
  try {
    browser = await chromium.launch({ headless: true, channel: process.env.REDACTOR_BROWSER_CHANNEL || undefined });

    async function withEditor(run) {
      const context = await browser.newContext({ viewport: { width: 1440, height: 1024 }, acceptDownloads: true });
      const page = await context.newPage();
      const errors = [], requests = [], failed = [];
      page.on("pageerror", (error) => errors.push(error.message));
      page.on("request", (request) => requests.push({ url: request.url(), method: request.method() }));
      page.on("response", (response) => { if (response.status() >= 400) failed.push(response.url()); });
      page.on("console", (message) => { if (message.type() === "error") errors.push(message.text()); });
      try {
        await page.goto(address);
        await page.locator("#dropzone").waitFor({ state: "visible" });
        // The engine loads asynchronously; wait until dynamic imports complete.
        await page.waitForFunction(() => performance.getEntriesByType("resource").some((entry) => entry.name.endsWith("/vendor/pdf-lib.esm.min.js")));
        await run(page, context);
        assert.deepEqual(errors, []);
        assert.deepEqual(failed, []);
        assert.ok(requests.length > 0);
        for (const request of requests) {
          assert.equal(request.method, "GET", "Document data must never be posted to a server");
          if (request.url.startsWith("blob:")) {
            assert.equal(new URL(request.url).origin, origin);
            continue; // In-memory page previews/fonts/downloads do not use the network.
          }
          assert.ok(request.url.startsWith(address), `Unexpected external request: ${request.url}`);
          assert.ok(!request.url.includes("/api/"), "Static app must never call the Python API");
        }
      } finally { await context.close(); }
    }

    async function open(page, file = sourcePath) {
      await page.locator("#file").setInputFiles(file);
      await page.locator("#paper").waitFor({ state: "visible" });
      await page.locator("#busy").waitFor({ state: "hidden" });
    }
    async function waitPage(page, number, count = 2) {
      await page.waitForFunction(({ number, count }) => document.getElementById("page-image").alt === `Page ${number} of ${count}` && !document.getElementById("paper").hidden, { number, count });
    }
    async function draw(page, from, to) {
      const bounds = await page.locator("#overlay").boundingBox();
      await page.mouse.move(bounds.x + bounds.width * from[0], bounds.y + bounds.height * from[1]);
      await page.mouse.down();
      await page.mouse.move(bounds.x + bounds.width * to[0], bounds.y + bounds.height * to[1], { steps: 7 });
      await page.mouse.up();
    }
    async function resize(page, handle, to, finish = true) {
      const bounds = await page.locator("#overlay").boundingBox();
      const grip = await page.locator(`[data-handle=${handle}]`).boundingBox();
      await page.mouse.move(grip.x + grip.width / 2, grip.y + grip.height / 2);
      await page.mouse.down();
      await page.mouse.move(bounds.x + bounds.width * to[0], bounds.y + bounds.height * to[1], { steps: 7 });
      if (finish) await page.mouse.up();
    }
    async function boxBounds(page) {
      return page.locator("#overlay rect[data-index='0']").evaluate((rect) => {
        const x = Number(rect.getAttribute("x")), y = Number(rect.getAttribute("y"));
        return [x, y, x + Number(rect.getAttribute("width")), y + Number(rect.getAttribute("height"))];
      });
    }
    function nearBounds(actual, expected) {
      actual.forEach((value, index) => assert.ok(Math.abs(value - expected[index]) < .005, `Bounds ${actual} differ from ${expected}`));
    }

    await t.test("drawing, zoom, cross-page undo, safe export, and underlying image pixels", async () => withEditor(async (page) => {
      await open(page);
      await draw(page, [.85, .19], [.04, .07]); // reverse direction over identifier
      assert.equal(await page.locator("#box-count").textContent(), "1 box");
      const x = await page.locator("#overlay rect").getAttribute("x");
      await page.locator("#zoom-in").click();
      assert.equal(await page.locator("#overlay rect").getAttribute("x"), x);
      await page.locator("#fit").click();
      await draw(page, [.10, .48], [.45, .74]); // QR image
      await draw(page, [.05, .79], [.9, .89]); // form appearance
      await page.locator("#undo").click();
      assert.equal(await page.locator("#box-count").textContent(), "2 boxes");
      await page.locator("#redo").click();
      assert.equal(await page.locator("#box-count").textContent(), "3 boxes");
      await page.screenshot({ path: "test-results/browser-editor.png" });
      await page.locator("#next").click();
      await waitPage(page, 2);
      await draw(page, [.1, .2], [.4, .5]);
      await page.locator("#previous").click();
      await waitPage(page, 1);
      await page.locator("#undo").click();
      await waitPage(page, 2);
      assert.equal(await page.locator("#box-count").textContent(), "0 boxes");
      await page.locator("#redo").click();
      assert.equal(await page.locator("#box-count").textContent(), "1 box");
      await page.locator("#dpi").selectOption("150");
      const waiting = page.waitForEvent("download");
      await page.locator("#export").click();
      const download = await waiting;
      assert.equal(download.suggestedFilename(), "source_redacted.pdf");
      const destination = path.resolve("test-results/browser-export.pdf");
      await download.saveAs(destination);
      await page.locator("#busy").waitFor({ state: "hidden" });
      const result = await PDFDocument.load(await readFile(destination), { updateMetadata: false });
      assert.equal(result.getPageCount(), 2);
      assert.deepEqual(result.getPages().map((p) => [p.getWidth(), p.getHeight()]), [[360, 480], [120, 180]]);
      assert.equal(result.getAuthor(), undefined);
      assert.equal(result.getTitle(), undefined);
      assert.equal(result.getSubject(), undefined);
      const images = embeddedImages(result);
      assert.equal(images.length, 2, "Only one new RGB page image may exist per page");
      assertBlack(images[0], [.05, .08, .84, .18]);
      assertBlack(images[0], [.12, .51, .38, .70]);
      assertBlack(images[0], [.06, .80, .89, .88]);
      assertBlack(images[1], [.11, .21, .39, .49]);
      const red = (Math.floor(images[1].height * .8) * images[1].width + Math.floor(images[1].width * .8)) * 3;
      assert.deepEqual(Array.from(images[1].pixels.subarray(red, red + 3)), [255, 0, 0]);
      for (const [, object] of result.context.enumerateIndirectObjects()) {
        const content = object.toString();
        assert.ok(!content.includes("PRIVATE-") && !content.includes("SECRET-") && !content.includes("/JavaScript") && !content.includes("/EmbeddedFile") && !content.includes("/AcroForm"));
      }
      // Independently reopen through PDF.js and check extractable content.
      const checks = await page.evaluate(async (bytes) => {
        const pdfjs = await import("./vendor/pdf.mjs");
        const loading = pdfjs.getDocument({ data: new Uint8Array(bytes), isEvalSupported: false });
        try {
          const doc = await loading.promise;
          const pages = [];
          for (let i = 1; i <= doc.numPages; i++) {
            const p = await doc.getPage(i);
            pages.push({ text: (await p.getTextContent()).items.length, annotations: (await p.getAnnotations()).length });
          }
          return { pages, attachments: await doc.getAttachments(), scripts: await doc.getJSActions(), fields: await doc.getFieldObjects() };
        } finally { await loading.destroy(); }
      }, Array.from(await readFile(destination)));
      assert.deepEqual(checks, { pages: [{ text: 0, annotations: 0 }, { text: 0, annotations: 0 }], attachments: null, scripts: null, fields: null });
    }));

    await t.test("page inclusion, select all, empty selection, undo, and omitted source pages", async () => withEditor(async (page) => {
      await open(page);
      const first = page.getByRole("checkbox", { name: "Keep page 1 in export", exact: true });
      const second = page.getByRole("checkbox", { name: "Keep page 2 in export", exact: true });
      const all = page.locator("#select-all-pages");
      assert.equal(await first.isChecked(), true);
      assert.equal(await second.isChecked(), true);
      assert.equal(await all.isChecked(), true);
      await second.uncheck();
      assert.equal(await all.evaluate((input) => input.indeterminate), true);
      assert.equal(await page.locator("#page-position").textContent(), "1 / 2", "Checkboxes must not navigate");
      await page.locator("#undo").click();
      assert.equal(await second.isChecked(), true);
      await page.locator("#redo").click();
      assert.equal(await second.isChecked(), false);
      await all.check();
      assert.equal(await second.isChecked(), true);
      await all.uncheck();
      assert.equal(await first.isChecked(), false);
      assert.equal(await second.isChecked(), false);
      assert.equal(await page.locator("#export").isDisabled(), true);
      assert.match(await page.locator("#page-selection-hint").textContent(), /at least one page/);
      assert.equal(await all.evaluate((input) => input.indeterminate), false);
      await first.check();
      assert.equal(await page.locator("#export").isEnabled(), true);
      await draw(page, [.05, .05], [.3, .2]);
      await page.locator("#dpi").selectOption("150");
      // Page 2 is unviewed but excluded, so exporting must not ask about it.
      let dialogs = 0;
      page.on("dialog", async (dialog) => { dialogs++; await dialog.accept(); });
      const waiting = page.waitForEvent("download");
      await page.locator("#export").click();
      const download = await waiting;
      const destination = path.join(temp, "first-page-only.pdf");
      await download.saveAs(destination);
      await page.locator("#busy").waitFor({ state: "hidden" });
      assert.equal(dialogs, 0);
      const result = await PDFDocument.load(await readFile(destination));
      assert.equal(result.getPageCount(), 1);
      assert.deepEqual([result.getPage(0).getWidth(), result.getPage(0).getHeight()], [360, 480]);
      assert.equal(embeddedImages(result).length, 1);
      assertBlack(embeddedImages(result)[0], [.06, .06, .29, .19]);

      // Keep only the rotated/cropped second source page; the first page's boxes
      // must neither be applied to it nor count as exported redactions.
      await first.uncheck();
      await second.check();
      await page.locator("#pages .page-link").nth(1).click();
      await waitPage(page, 2);
      assert.equal(await page.locator("#box-count").textContent(), "0 boxes");
      const nextDownload = page.waitForEvent("download");
      await page.locator("#export").click();
      const secondDownload = await nextDownload;
      const secondDestination = path.join(temp, "second-page-only.pdf");
      await secondDownload.saveAs(secondDestination);
      await page.locator("#busy").waitFor({ state: "hidden" });
      assert.equal(dialogs, 1, "Only boxes on included pages count toward the no-redactions prompt");
      const secondResult = await PDFDocument.load(await readFile(secondDestination));
      assert.equal(secondResult.getPageCount(), 1);
      assert.deepEqual([secondResult.getPage(0).getWidth(), secondResult.getPage(0).getHeight()], [120, 180]);
      assertColour(embeddedImages(secondResult)[0], [.05, .05, .2, .2], [255, 0, 0]);
      await open(page);
      assert.equal(await first.isChecked(), true, "New documents reset page selection");
      assert.equal(await second.isChecked(), true);
    }));

    await t.test("custom colours, corner and edge resizing, cancellation, undo, and exported pixels", async () => withEditor(async (page) => {
      await open(page);
      await page.getByRole("checkbox", { name: "Keep page 2 in export", exact: true }).uncheck();
      const hex = page.locator("#box-colour-hex");
      await hex.fill("#2365ac");
      await hex.press("Tab");
      await draw(page, [.2, .2], [.4, .4]);
      assert.equal(await page.locator("#overlay rect").evaluate((rect) => rect.style.fill), "rgb(35, 101, 172)");
      assert.equal(await page.locator(".resize-handle").count(), 8);
      await page.locator("#select-tool").click();
      await resize(page, "se", [.6, .65]);
      nearBounds(await boxBounds(page), [.2, .2, .6, .65]);
      await page.locator("#undo").click();
      nearBounds(await boxBounds(page), [.2, .2, .4, .4]);
      await page.locator("#redo").click();
      nearBounds(await boxBounds(page), [.2, .2, .6, .65]);
      await page.locator("#overlay rect").click();
      await page.locator("#zoom-in").click();
      await resize(page, "w", [.1, .4]);
      nearBounds(await boxBounds(page), [.1, .2, .6, .65]);
      await page.locator("#fit").click();
      // Escape and pointer cancellation revert only the unfinished resize.
      await resize(page, "nw", [.02, .03], false);
      await page.keyboard.press("Escape");
      await page.mouse.up();
      nearBounds(await boxBounds(page), [.1, .2, .6, .65]);
      await page.locator("#overlay rect").click();
      await resize(page, "se", [.8, .8], false);
      await page.locator("#overlay").dispatchEvent("pointercancel");
      await page.mouse.up();
      nearBounds(await boxBounds(page), [.1, .2, .6, .65]);
      await hex.fill("#ffffff");
      await hex.press("Tab");
      assert.equal(await page.locator("#box-colour").inputValue(), "#ffffff");
      await page.locator("#undo").click();
      assert.equal(await page.locator("#overlay rect").evaluate((rect) => rect.style.fill), "rgb(35, 101, 172)");
      await page.locator("#redo").click();
      assert.equal(await page.locator("#overlay rect").evaluate((rect) => rect.style.fill), "rgb(255, 255, 255)");
      await page.locator("#overlay rect").click();
      // Use the native colour control for a second opaque custom fill.
      await page.locator("#box-colour").fill("#2365ac");
      await page.locator("#box-colour").dispatchEvent("change");
      await page.locator("#next").click();
      await waitPage(page, 2);
      await page.locator("#previous").click();
      await waitPage(page, 1);
      nearBounds(await boxBounds(page), [.1, .2, .6, .65]);
      assert.equal(await page.locator("#overlay rect").evaluate((rect) => rect.style.fill), "rgb(35, 101, 172)");
      await page.locator("#draw-tool").click();
      await hex.fill("#ffffff");
      await hex.press("Tab");
      await draw(page, [.7, .7], [.9, .9]);
      await page.locator("#dpi").selectOption("150");
      const waiting = page.waitForEvent("download");
      await page.locator("#export").click();
      const download = await waiting;
      const destination = path.join(temp, "custom-colours.pdf");
      await download.saveAs(destination);
      await page.locator("#busy").waitFor({ state: "hidden" });
      const images = embeddedImages(await PDFDocument.load(await readFile(destination)));
      assert.equal(images.length, 1);
      assertColour(images[0], [.11, .21, .59, .64], [35, 101, 172]);
      assertColour(images[0], [.71, .71, .89, .89], [255, 255, 255]);
    }));

    await t.test("resize bounds stay valid and controls remain available on narrow screens", async () => withEditor(async (page) => {
      await open(page);
      await page.setViewportSize({ width: 700, height: 900 });
      await page.locator("#fit").click(); // let responsive layout settle before measuring drawing coordinates
      assert.equal(await page.locator("#box-colour").isVisible(), true);
      assert.equal(await page.locator("#select-all-pages").isVisible(), true);
      await draw(page, [.2, .2], [.6, .6]);
      nearBounds(await boxBounds(page), [.2, .2, .6, .6]);
      await resize(page, "nw", [-.1, -.1]);
      nearBounds(await boxBounds(page), [0, 0, .6, .6]);
      await resize(page, "se", [1.1, 1.1]);
      nearBounds(await boxBounds(page), [0, 0, 1, 1]);
      // Pulling one edge beyond its opposite keeps a positive minimum size.
      await resize(page, "w", [1.2, .5]);
      const bounds = await boxBounds(page);
      assert.ok(bounds[0] < bounds[2]);
      assert.ok(bounds.every((coordinate) => coordinate >= 0 && coordinate <= 1));
      await page.locator("#undo").click();
      nearBounds(await boxBounds(page), [0, 0, 1, 1]);
      await page.locator("#select-all-pages").uncheck();
      assert.equal(await page.locator("#export").isDisabled(), true);
    }));

    await t.test("backend rejects empty page selections and invalid or transparent colours", async () => withEditor(async (page) => {
      const messages = await page.evaluate(async (source) => {
        const { createBrowserBackend } = await import("./browser-backend.js");
        const backend = createBrowserBackend();
        const file = new File([new Uint8Array(source)], "source.pdf", { type: "application/pdf" });
        const doc = await backend.open(file, "", () => {});
        const attempts = [
          { boxes: [[], []], included: [false, false] },
          { boxes: [[], []], included: [true] },
          { boxes: [[], []], included: [true, "yes"] },
          ...["transparent", "#00000000", "invalid"].map((colour) => ({ boxes: [[{ bounds: [.1, .1, .4, .4], colour }], []], included: [true, false] })),
        ];
        const messages = [];
        for (const { boxes, included } of attempts) {
          try { await backend.export(doc, boxes, 150, () => {}, undefined, included); messages.push("unexpected success"); }
          catch (error) { messages.push(error.message); }
        }
        return messages;
      }, Array.from(await readFile(sourcePath)));
      assert.match(messages[0], /at least one page/);
      assert.deepEqual(messages.slice(1, 3), ["Invalid page selection.", "Invalid page selection."]);
      assert.ok(messages.slice(3).every((message) => /opaque six-digit hex/.test(message)));
    }));

    await t.test("password retry/cancel, invalid file, selection/deletion, and tool reset", async () => withEditor(async (page) => {
      await open(page);
      await page.locator("#select-tool").click();
      await page.locator("#file").setInputFiles(path.resolve("tests/fixtures/password.pdf"));
      await page.locator("#password-dialog").waitFor({ state: "visible" });
      await page.locator("#password-cancel").click();
      await page.locator("#busy").waitFor({ state: "hidden" });
      assert.equal(await page.locator("#filename").textContent(), "source.pdf");
      await page.locator("#file").setInputFiles(path.resolve("tests/fixtures/password.pdf"));
      await page.locator("#password-dialog").waitFor({ state: "visible" });
      await page.locator("#password-input").fill("wrong");
      await page.locator("#password-form button[type=submit]").click();
      await page.waitForFunction(() => document.getElementById("password-message").textContent.includes("did not unlock"));
      await page.locator("#password-input").fill("password");
      await page.locator("#password-form button[type=submit]").click();
      await page.waitForFunction(() => document.getElementById("filename").textContent === "password.pdf" ||
        (!document.getElementById("notice").hidden && document.getElementById("notice").classList.contains("error")));
      assert.equal(await page.locator("#filename").textContent(), "password.pdf", await page.locator("#notice").textContent());
      await page.locator("#busy").waitFor({ state: "hidden" });
      assert.equal(await page.locator("#draw-tool").getAttribute("aria-pressed"), "true");
      await draw(page, [.03, .08], [.95, .2]);
      await page.locator("#select-tool").click();
      await page.locator("#overlay rect").click();
      await page.keyboard.press("Delete");
      assert.equal(await page.locator("#box-count").textContent(), "0 boxes");
      page.once("dialog", (dialog) => dialog.accept()); // discard edits before bad upload
      await page.locator("#file").setInputFiles({ name: "invalid.pdf", mimeType: "application/pdf", buffer: Buffer.from("not a pdf") });
      await page.locator("#busy").waitFor({ state: "hidden" });
      assert.equal(await page.locator("#filename").textContent(), "password.pdf");
      assert.match(await page.locator("#notice").textContent(), /damaged or invalid/);
      await page.locator("#draw-tool").click();
      await draw(page, [.03, .08], [.95, .2]);
      await page.locator("#dpi").selectOption("200");
      const waiting = page.waitForEvent("download");
      await page.locator("#export").click();
      const download = await waiting;
      const destination = path.join(temp, "password_redacted.pdf");
      await download.saveAs(destination);
      await page.locator("#busy").waitFor({ state: "hidden" });
      const result = await PDFDocument.load(await readFile(destination));
      assert.equal(result.isEncrypted, false);
      assertBlack(embeddedImages(result)[0], [.04, .09, .94, .19]);
    }));

    await t.test("export cancellation preserves edits and a later export succeeds", async () => withEditor(async (page) => {
      await open(page);
      await draw(page, [.01, .01], [.99, .99]);
      page.on("dialog", (dialog) => dialog.accept()); // not all pages viewed
      let downloads = 0;
      page.on("download", () => downloads++);
      await page.locator("#export").click();
      await page.locator("#cancel-export").click();
      await page.locator("#busy").waitFor({ state: "hidden" });
      assert.equal(downloads, 0);
      assert.equal(await page.locator("#box-count").textContent(), "1 box");
      assert.match(await page.locator("#notice").textContent(), /cancelled/);
      await page.locator("#dpi").selectOption("150");
      const downloading = page.waitForEvent("download");
      await page.locator("#export").click();
      await downloading;
      await page.locator("#busy").waitFor({ state: "hidden" });
      assert.equal(downloads, 1);
    }));

    await t.test("static artifact contains no user documents, Python API, or CDN imports", async () => {
      const files = await readdir(root, { recursive: true });
      assert.ok(!files.some((name) => /\.(pdf|py)$/.test(name) || /redaction_config|server-main/.test(name)));
      const html = await readFile(path.join(root, "index.html"), "utf8");
      assert.ok(html.includes("Content-Security-Policy"));
      assert.ok(!html.includes("__APP_TOKEN__") && !html.includes("app-token"));
      for (const name of ["browser-main.js", "browser-backend.js", "app.js", "index.html"]) {
        assert.ok(!(await readFile(path.join(root, name), "utf8")).includes("https://"));
      }
    });
  } finally {
    if (browser) await browser.close();
    await new Promise((resolve) => server.close(resolve));
    await rm(temp, { recursive: true, force: true });
  }
});
