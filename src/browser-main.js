import { startEditor } from "./app.js";

// Show a useful error even when a worker or a required library is unavailable.
try {
  const { createBrowserBackend } = await import("./browser-backend.js");
  startEditor(createBrowserBackend());
} catch (error) {
  const notice = document.getElementById("notice");
  notice.textContent = "The PDF engine could not load. Use a current browser and serve the complete dist folder over HTTP or HTTPS. Reload to retry.";
  notice.classList.add("error");
  notice.hidden = false;
  document.getElementById("open").disabled = true;
  document.getElementById("dropzone").disabled = true;
  console.error("Could not load the PDF engine:", error);
}
