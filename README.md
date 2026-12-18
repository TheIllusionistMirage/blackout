# Blackout

A private PDF redactor that runs entirely in your browser. Open a PDF, draw rectangles over sensitive content, choose which pages to keep, and download a permanently redacted copy.

PDF.js renders the pages; pdf-lib builds a completely new PDF containing only the masked page images. The source PDF and password stay in your browser. There are no document uploads, processing APIs, CDN dependencies, or browser-storage persistence.

## Run locally

Use Node.js 24+:

```sh
npm ci
npm start
```

Open **http://127.0.0.1:4173**. The local server only serves static application files. Visitors to a deployed site need only a current desktop browser; Node is a build and preview dependency.

To build or preview separately:

```sh
npm run build
npm run serve
```

`dist/` is the complete static site. Serve it over HTTP/HTTPS rather than opening `index.html` with `file://`, which blocks module/worker loading in browsers. The build copies PDF.js, its matching worker, fonts, CMaps, image codecs, ICC profiles, pdf-lib, and their licenses into the site. All resource paths are relative, including worker URLs, so project subpaths work.

## Use the editor

1. Choose a PDF or drop one into the window. Encrypted files prompt for the password.
2. Drag from corner to corner to draw a rectangle. Cover the entire text field, signature, barcode, or QR code, including its edges.
3. Use the page list or Previous/Next to inspect every page. All pages are kept by default. Uncheck a page to omit it entirely from the exported PDF, or use **Select all** to select/deselect every page. At least one page must be checked to export. Kept pages remain in their original order; unchecked pages retain their boxes in the editor if you include them again.
4. Use **Colour** in the toolbar to choose an opaque fill with the colour picker or a six-digit hex code (for example, `#ffffff`). Black is the default. Select a box to change its colour, drag its corner or edge handles to resize it, or delete it. The chosen colour also applies to new boxes. Boxes persist across navigation and zoom levels. Undo/redo works across pages for boxes, colours, resizing, and page inclusion.
5. Choose 150, 200, or 300 DPI and export. Progress is shown per selected page, and cancellation preserves your changes. Review the downloaded `_redacted.pdf` before sharing.

Keyboard controls: **B** draw, **V** select, **Delete/Backspace** delete, **Ctrl/Cmd+Z** undo, **Ctrl/Cmd+Shift+Z** redo, **Left/Right** change pages, **+ / −** zoom.

Unexported changes are kept only in the current tab and are lost on reload/close. The app warns when leaving with pending edits. Tabs have independent documents.

## Redaction behavior and limits

Exports are deliberately **image-only PDFs**, containing only the checked pages. Selected pixels are replaced with each box's solid, opaque colour before encoding the image, and only the masked images are embedded into an empty PDF. Extracting an embedded image also yields the masked pixels. No original PDF objects, text/OCR layers, metadata, attachments, scripts, interactive fields, hidden layers, or revision history are copied. Visible annotation/form appearances are flattened into the page image. The original file is not modified.

**All text loses search, selection, and accessibility structure**, including outside selected areas. Vector graphics become pixels, interactive features and digital signatures are lost, and file sizes can increase. There is no automatic detection; only the areas you draw are masked. Cover the entire QR/barcode because partially visible codes may still be decoded.

Maximum input size is 250 MB, but practical capacity depends on browser memory and page dimensions. Each export canvas is capped at 40 million pixels and 16,384 pixels per side; choose a lower DPI if a page exceeds the limit. Pages are processed sequentially. Standard PDF form appearances are supported; XFA forms are rejected with an explanation. Review every page, especially unusual fonts and forms.

The interface currently works best on desktop or larger tablets. Touch drawing works, but at widths of 800px or less the panel with deletion and export quality is hidden. Pinch zoom and two-finger panning are not implemented; Safari/iPad hardware has not been tested.

## GitHub Pages

Repository: [TheIllusionistMirage/blackout](https://github.com/TheIllusionistMirage/blackout).

The [Pages workflow](.github/workflows/pages.yml) runs on pushes to `main`, pull requests into `main`, and manual dispatch. It installs the pinned dependencies and Playwright Chromium, builds the static site, and runs the browser integration tests. Only successful `main` runs upload `dist/` and deploy it to the `github-pages` environment. Pull requests only build and test. Application changes pushed to `main` will deploy automatically once the workflow is committed and pushed.

Pages must use **GitHub Actions** as its publishing source (**Settings → Pages → Build and deployment**). The deployment URL is **https://theillusionistmirage.github.io/blackout/** after the first successful deployment. If the default branch changes, update the workflow's branch filters and deployment conditions.

The static artifact uses an explicit file allowlist and contains only application assets and dependencies. It excludes tests and test PDFs. The hosting service receives requests for application assets; selected documents and passwords stay in the browser.

## Tests

```sh
npx playwright install chromium
npm test
```

To use an existing Google Chrome installation:

```sh
REDACTOR_BROWSER_CHANNEL=chrome npm test
```

The tests serve the built site at a repository subpath and exercise drawing, zoom, page inclusion/select all, the minimum-page requirement, custom colours, resizing/cancellation, cross-page undo/redo, selection/deletion, encrypted PDFs, cancellation, and download. They inspect exported page counts, dimensions, and decompressed embedded RGB images to verify that omitted pages are absent and selected pixels have the chosen opaque fill. They also reopen output using PDF.js to check that text/annotations/attachments/scripts/forms are absent, and verify that interactions issue only same-origin asset GET requests. Synthetic fixtures include a QR code and rotated/cropped pages. Test downloads and a screenshot are written to the ignored `test-results/` directory.

Source lives in `src/`; build and preview tools live in `scripts/`. PDF.js and pdf-lib versions are pinned in `package.json` and `package-lock.json`. Update dependencies deliberately, then rerun the tests.
