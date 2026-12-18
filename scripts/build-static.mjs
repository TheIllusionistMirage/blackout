import { cp, mkdir, readFile, rm, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import path from "node:path";

const root = fileURLToPath(new URL("../", import.meta.url));
const output = path.join(root, "dist");
await rm(output, { recursive: true, force: true });
await mkdir(path.join(output, "vendor"), { recursive: true });

// An allowlist keeps PDFs, configs, Python code, and other private workspace
// files out of the public site artifact.
for (const name of ["app.js", "browser-main.js", "browser-backend.js", "style.css", "favicon.svg"]) {
  await cp(path.join(root, "src", name), path.join(output, name));
}

await cp(path.join(root, "src/index.html"), path.join(output, "index.html"));
await writeFile(path.join(output, ".nojekyll"), "");

const pdfjs = path.join(root, "node_modules/pdfjs-dist");
for (const name of ["pdf.mjs", "pdf.worker.mjs"]) {
  await cp(path.join(pdfjs, "build", name), path.join(output, "vendor", name));
}
for (const name of ["cmaps", "standard_fonts", "wasm", "iccs"]) {
  await cp(path.join(pdfjs, name), path.join(output, "vendor", name), { recursive: true });
}
await cp(path.join(pdfjs, "LICENSE"), path.join(output, "vendor/PDFJS-LICENSE"));
await cp(path.join(root, "node_modules/pdf-lib/dist/pdf-lib.esm.min.js"), path.join(output, "vendor/pdf-lib.esm.min.js"));
await cp(path.join(root, "node_modules/pdf-lib/LICENSE.md"), path.join(output, "vendor/PDF-LIB-LICENSE.md"));
const dependencies = JSON.parse(await readFile(path.join(root, "package.json"), "utf8")).dependencies;
await writeFile(path.join(output, "vendor/versions.json"), JSON.stringify(dependencies, null, 2) + "\n");
console.log("Built dist/: browser-only redactor with local PDF.js, worker, fonts, codecs, and pdf-lib.");
