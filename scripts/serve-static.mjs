import { createServer } from "node:http";
import { createReadStream } from "node:fs";
import { stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";

export function serveStatic(root, { port = 0, basePath = "/" } = {}) {
  root = path.resolve(root);
  const server = createServer(async (request, response) => {
    try {
      if (!["GET", "HEAD"].includes(request.method)) {
        response.writeHead(405).end();
        return;
      }
      const urlPath = decodeURIComponent(new URL(request.url, "http://localhost").pathname);
      if (!urlPath.startsWith(basePath)) { response.writeHead(404).end(); return; }
      const relative = urlPath.slice(basePath.length) || "index.html";
      const file = path.resolve(root, relative);
      if (!file.startsWith(root + path.sep)) { response.writeHead(403).end(); return; }
      const info = await stat(file);
      if (!info.isFile()) { response.writeHead(404).end(); return; }
      const types = { ".html": "text/html", ".js": "text/javascript", ".mjs": "text/javascript",
        ".css": "text/css", ".svg": "image/svg+xml", ".wasm": "application/wasm", ".json": "application/json" };
      response.writeHead(200, { "Content-Type": types[path.extname(file)] || "application/octet-stream",
        "Content-Length": info.size, "Cache-Control": "no-store", "X-Content-Type-Options": "nosniff" });
      if (request.method === "HEAD") response.end();
      else createReadStream(file).on("error", () => response.destroy()).pipe(response);
    } catch { response.writeHead(404).end(); }
  });
  return new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(port, "127.0.0.1", () => resolve(server));
  });
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const root = fileURLToPath(new URL("../dist", import.meta.url));
  const server = await serveStatic(root, { port: Number(process.env.PORT || 4173) });
  console.log(`Browser redactor: http://127.0.0.1:${server.address().port}\nStatic files only; PDFs are processed in your browser.`);
}
