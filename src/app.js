export function startEditor(backend) {

  const $ = (id) => document.getElementById(id);
  const state = {
    doc: null, page: 0, boxes: [], visited: new Set(), selected: -1, mode: "draw",
    undo: [], redo: [], dirty: false, zoom: 1, fit: true, imageURL: null,
    renderVersion: 0, ready: false, busy: false, drag: null, noticeTimer: null,
    exportController: null,
  };
  const SVG = "http://www.w3.org/2000/svg";

  function notice(message, error = false) {
    clearTimeout(state.noticeTimer);
    $("notice").textContent = message;
    $("notice").classList.toggle("error", error);
    $("notice").hidden = false;
    state.noticeTimer = setTimeout(() => { $("notice").hidden = true; }, error ? 12000 : 6500);
  }

  function busy(active, title = "Opening PDF…", detail = "Processing locally on your computer.") {
    state.busy = active;
    $("busy").hidden = !active;
    $("busy-title").textContent = title;
    $("busy-detail").textContent = detail;
  }

  function askPassword(message) {
    return new Promise((resolve) => {
      const dialog = $("password-dialog");
      $("password-message").textContent = message;
      $("password-input").value = "";
      function finish(value) {
        dialog.close();
        $("password-form").onsubmit = null;
        $("password-cancel").onclick = null;
        dialog.oncancel = null;
        resolve(value);
      }
      $("password-form").onsubmit = (event) => { event.preventDefault(); finish($("password-input").value); };
      $("password-cancel").onclick = () => finish(null);
      dialog.oncancel = (event) => { event.preventDefault(); finish(null); };
      dialog.showModal();
      $("password-input").focus();
    });
  }

  async function openFile(file) {
    if (!file || state.busy) return;
    if (file.size > 250 * 1024 * 1024) return notice("Choose a PDF smaller than 250 MB.", true);
    if (state.dirty && !confirm("Open another PDF and discard your unexported redaction boxes?")) return;
    let password = "";
    busy(true);
    try {
      for (;;) {
        try {
          const doc = await backend.open(file, password, (message) => { $("busy-detail").textContent = message; });
          await activateDocument(doc);
          break;
        } catch (error) {
          if (!error.password_required) throw error;
          // Leave the loading overlay hidden while the password dialog is active.
          $("busy").hidden = true;
          password = await askPassword(password ? "That password did not unlock the PDF. Please try again." : "Enter the document password. It stays on this computer.");
          if (password === null) break;
          $("busy").hidden = false;
        }
      }
    } catch (error) {
      notice(error.message || "Could not open the PDF.", true);
    } finally {
      busy(false);
      $("file").value = "";
    }
  }

  async function activateDocument(doc) {
    state.doc = doc;
    state.boxes = doc.pages.map(() => []);
    state.page = 0;
    state.selected = -1;
    state.visited.clear();
    state.undo = [];
    state.redo = [];
    state.dirty = false;
    state.fit = true;
    state.drag = null;
    setMode("draw");
    $("welcome").hidden = true;
    $("editor").hidden = false;
    $("export").disabled = false;
    $("filename").textContent = doc.name;
    $("filename").title = doc.name;
    $("doc-summary").textContent = `${doc.pages.length} page${doc.pages.length === 1 ? "" : "s"} · Local PDF`;
    $("pages").replaceChildren();
    doc.pages.forEach((_, index) => {
      const button = document.createElement("button");
      button.className = "page-item";
      button.innerHTML = `<span class="page-number">${index + 1}</span><span class="page-title">Page ${index + 1}<small>Not viewed</small></span>`;
      button.addEventListener("click", () => showPage(index));
      $("pages").append(button);
    });
    await showPage(0);
  }

  function updateControls() {
    if (!state.doc) return;
    const current = state.boxes[state.page];
    $("page-label").textContent = `Page ${state.page + 1}`;
    $("page-position").textContent = `${state.page + 1} / ${state.doc.pages.length}`;
    $("previous").disabled = state.page === 0;
    $("next").disabled = state.page === state.doc.pages.length - 1;
    $("undo").disabled = !state.undo.length;
    $("redo").disabled = !state.redo.length;
    $("delete-box").disabled = state.selected < 0;
    $("box-count").textContent = `${current.length} box${current.length === 1 ? "" : "es"}`;
    $("review-count").textContent = `${state.visited.size}/${state.doc.pages.length} viewed`;
    Array.from($("pages").children).forEach((button, index) => {
      button.classList.toggle("current", index === state.page);
      if (index === state.page) button.setAttribute("aria-current", "page");
      else button.removeAttribute("aria-current");
      const count = state.boxes[index].length;
      button.querySelector("small").textContent = count ? `${count} box${count === 1 ? "" : "es"}` : state.visited.has(index) ? "Viewed" : "Not viewed";
    });
    $("box-list").replaceChildren();
    if (!current.length) {
      const empty = document.createElement("div");
      empty.className = "empty-boxes";
      empty.textContent = "No redactions yet.\nDraw a box on the page to begin.";
      $("box-list").append(empty);
    }
    current.forEach((_, index) => {
      const button = document.createElement("button");
      button.className = `box-item${state.selected === index ? " selected" : ""}`;
      button.innerHTML = `<i aria-hidden="true"></i>Box ${index + 1}<small>Select</small>`;
      button.addEventListener("click", () => { state.selected = index; setMode("select"); drawBoxes(); updateControls(); });
      $("box-list").append(button);
    });
  }

  async function showPage(index) {
    if (!state.doc || index < 0 || index >= state.doc.pages.length) return;
    // Discard incomplete drags whenever navigation replaces a page.
    state.drag = null;
    const version = ++state.renderVersion;
    state.page = index;
    state.selected = -1;
    state.ready = false;
    $("paper").hidden = true;
    $("page-loading").hidden = false;
    $("page-loading").textContent = "Rendering page…";
    updateControls();
    try {
      const blob = await backend.preview(state.doc, index);
      if (version !== state.renderVersion) return;
      const url = URL.createObjectURL(blob);
      const image = new Image();
      image.src = url;
      try { await image.decode(); } catch (error) { URL.revokeObjectURL(url); throw error; }
      if (version !== state.renderVersion) { URL.revokeObjectURL(url); return; }
      if (state.imageURL) URL.revokeObjectURL(state.imageURL);
      state.imageURL = url;
      $("page-image").src = url;
      $("page-image").alt = `Page ${index + 1} of ${state.doc.pages.length}`;
      $("paper").hidden = false;
      $("page-loading").hidden = true;
      state.ready = true;
      state.visited.add(index);
      resizePaper();
      drawBoxes();
      updateControls();
      $("viewport").scrollTo(0, 0);
    } catch (error) {
      if (version !== state.renderVersion) return;
      $("page-loading").textContent = "This page could not be rendered. Select it again to retry.";
      notice(error.message, true);
    }
  }

  function resizePaper() {
    if (!state.doc || !state.ready) return;
    const page = state.doc.pages[state.page];
    if (state.fit) {
      const viewport = $("viewport");
      const style = getComputedStyle(viewport);
      const horizontal = parseFloat(style.paddingLeft) + parseFloat(style.paddingRight);
      const vertical = parseFloat(style.paddingTop) + parseFloat(style.paddingBottom);
      state.zoom = Math.max(.1, Math.min(2.5, (viewport.clientWidth - horizontal - 8) / page.width, (viewport.clientHeight - vertical - 8) / page.height));
    }
    $("paper").style.width = `${page.width * state.zoom}px`;
    $("paper").style.height = `${page.height * state.zoom}px`;
    $("zoom-label").value = `${Math.round(state.zoom * 100)}%`;
  }

  function zoom(factor) {
    if (!state.ready) return;
    state.fit = false;
    state.zoom = Math.min(4, Math.max(.1, state.zoom * factor));
    resizePaper();
  }

  function makeRect(box, className = "", index = -1) {
    const rect = document.createElementNS(SVG, "rect");
    rect.setAttribute("x", box[0]); rect.setAttribute("y", box[1]);
    rect.setAttribute("width", box[2] - box[0]); rect.setAttribute("height", box[3] - box[1]);
    if (className) rect.setAttribute("class", className);
    if (index >= 0) rect.dataset.index = index;
    return rect;
  }

  function drawBoxes() {
    $("overlay").replaceChildren();
    if (!state.doc) return;
    state.boxes[state.page].forEach((box, index) => {
      $("overlay").append(makeRect(box, index === state.selected ? "selected" : "", index));
    });
    if (state.drag) $("overlay").append(makeRect(state.drag.box, "draft"));
  }

  function setMode(mode) {
    state.mode = mode;
    $("draw-tool").classList.toggle("active", mode === "draw");
    $("select-tool").classList.toggle("active", mode === "select");
    $("draw-tool").setAttribute("aria-pressed", mode === "draw");
    $("select-tool").setAttribute("aria-pressed", mode === "select");
    $("overlay").classList.toggle("selecting", mode === "select");
    $("instruction").textContent = mode === "draw" ? "Drag anywhere on the page to draw a redaction." : "Click a box to select it. Press Delete to remove it.";
  }

  function point(event) {
    const rect = $("overlay").getBoundingClientRect();
    return [Math.max(0, Math.min(1, (event.clientX - rect.left) / rect.width)), Math.max(0, Math.min(1, (event.clientY - rect.top) / rect.height))];
  }

  function ordered(a, b) {
    return [Math.min(a[0], b[0]), Math.min(a[1], b[1]), Math.max(a[0], b[0]), Math.max(a[1], b[1])];
  }

  function commit(next) {
    state.undo.push({ page: state.page, before: structuredClone(state.boxes[state.page]), after: structuredClone(next) });
    state.redo = [];
    state.boxes[state.page] = next;
    state.dirty = true;
    drawBoxes();
    updateControls();
  }

  $("overlay").addEventListener("pointerdown", (event) => {
    if (!state.ready || state.busy || event.button !== 0 || state.drag) return;
    event.preventDefault();
    if (state.mode === "select") {
      state.selected = event.target.dataset.index === undefined ? -1 : Number(event.target.dataset.index);
      drawBoxes(); updateControls();
      return;
    }
    const start = point(event);
    state.drag = { start, box: [...start, ...start], pointer: event.pointerId };
    state.selected = -1;
    $("overlay").setPointerCapture(event.pointerId);
    drawBoxes();
  });

  $("overlay").addEventListener("pointermove", (event) => {
    if (!state.drag || state.drag.pointer !== event.pointerId) return;
    state.drag.box = ordered(state.drag.start, point(event));
    drawBoxes();
  });

  $("overlay").addEventListener("pointerup", (event) => {
    if (!state.drag || state.drag.pointer !== event.pointerId) return;
    const box = ordered(state.drag.start, point(event));
    state.drag = null;
    if ($("overlay").hasPointerCapture(event.pointerId)) $("overlay").releasePointerCapture(event.pointerId);
    const bounds = $("paper").getBoundingClientRect();
    if ((box[2] - box[0]) * bounds.width >= 2 && (box[3] - box[1]) * bounds.height >= 2) {
      state.selected = state.boxes[state.page].length;
      commit([...state.boxes[state.page], box]);
    } else { drawBoxes(); updateControls(); }
  });

  for (const type of ["pointercancel", "lostpointercapture"]) {
    $("overlay").addEventListener(type, () => {
      if (state.drag) { state.drag = null; drawBoxes(); }
    });
  }

  function deleteSelected() {
    if (state.selected < 0 || !state.doc) return;
    const next = state.boxes[state.page].filter((_, index) => index !== state.selected);
    state.selected = -1;
    commit(next);
  }

  async function undo(redo = false) {
    const from = redo ? state.redo : state.undo;
    const to = redo ? state.undo : state.redo;
    const action = from.pop();
    if (!action) return;
    to.push(action);
    state.boxes[action.page] = structuredClone(redo ? action.after : action.before);
    state.selected = -1;
    state.dirty = true;
    if (state.page !== action.page) await showPage(action.page);
    else { drawBoxes(); updateControls(); }
  }

  async function exportPDF() {
    if (!state.doc || state.busy) return;
    const unseen = state.doc.pages.length - state.visited.size;
    if (unseen && !confirm(`${unseen} page${unseen === 1 ? " has" : "s have"} not been viewed. Export anyway?`)) return;
    const count = state.boxes.reduce((sum, boxes) => sum + boxes.length, 0);
    if (!count && !confirm("No redaction boxes have been drawn. Export an image-only copy without any masked areas?")) return;
    busy(true, "Creating your redacted PDF…", "Replacing selected pixels and rebuilding every page. Large documents may take a few minutes.");
    state.exportController = new AbortController();
    $("cancel-export").hidden = !backend.cancellable;
    try {
      const blob = await backend.export(state.doc, structuredClone(state.boxes), Number($("dpi").value),
        (message) => { $("busy-detail").textContent = message; }, state.exportController.signal);
      const url = URL.createObjectURL(blob);
      const link = document.createElement("a");
      link.href = url;
      link.download = state.doc.name.replace(/\.pdf$/i, "") + "_redacted.pdf";
      document.body.append(link); link.click(); link.remove();
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      state.dirty = false;
      notice(`Redacted PDF download started · ${count} box${count === 1 ? "" : "es"} applied. Open the downloaded PDF to review it before sharing.`);
    } catch (error) {
      if (error.name === "AbortError") notice("Export cancelled. Your redaction boxes are still here.");
      else notice(error.message || "Export failed.", true);
    }
    finally { state.exportController = null; $("cancel-export").hidden = true; busy(false); }
  }

  $("cancel-export").addEventListener("click", () => state.exportController?.abort());

  $("open").addEventListener("click", () => $("file").click());
  $("dropzone").addEventListener("click", () => $("file").click());
  $("file").addEventListener("change", (event) => openFile(event.target.files[0]));
  $("export").addEventListener("click", exportPDF);
  $("previous").addEventListener("click", () => showPage(state.page - 1));
  $("next").addEventListener("click", () => showPage(state.page + 1));
  $("draw-tool").addEventListener("click", () => setMode("draw"));
  $("select-tool").addEventListener("click", () => setMode("select"));
  $("delete-box").addEventListener("click", deleteSelected);
  $("undo").addEventListener("click", () => undo());
  $("redo").addEventListener("click", () => undo(true));
  $("zoom-in").addEventListener("click", () => zoom(1.25));
  $("zoom-out").addEventListener("click", () => zoom(1 / 1.25));
  $("fit").addEventListener("click", () => { state.fit = true; resizePaper(); });
  new ResizeObserver(() => { if (state.fit) resizePaper(); }).observe($("viewport"));

  document.addEventListener("keydown", (event) => {
    if (state.busy || !state.doc || ["INPUT", "SELECT", "TEXTAREA"].includes(document.activeElement.tagName)) return;
    const key = event.key.toLowerCase();
    if ((event.metaKey || event.ctrlKey) && key === "z") { event.preventDefault(); undo(event.shiftKey); }
    else if ((event.metaKey || event.ctrlKey) && key === "y") { event.preventDefault(); undo(true); }
    else if (event.metaKey || event.ctrlKey || event.altKey) return;
    else if (key === "delete" || key === "backspace") { event.preventDefault(); deleteSelected(); }
    else if (key === "b") setMode("draw");
    else if (key === "v") setMode("select");
    else if (key === "escape") { state.drag = null; state.selected = -1; drawBoxes(); updateControls(); }
    else if (["arrowright", "pagedown"].includes(key)) { event.preventDefault(); showPage(state.page + 1); }
    else if (["arrowleft", "pageup"].includes(key)) { event.preventDefault(); showPage(state.page - 1); }
    else if (key === "+" || key === "=") zoom(1.25);
    else if (key === "-") zoom(1 / 1.25);
  });

  document.addEventListener("dragover", (event) => {
    event.preventDefault();
    if (!state.doc) $("dropzone").classList.add("dragover");
  });
  document.addEventListener("dragleave", (event) => { if (!event.relatedTarget) $("dropzone").classList.remove("dragover"); });
  document.addEventListener("drop", (event) => {
    event.preventDefault();
    $("dropzone").classList.remove("dragover");
    openFile(event.dataTransfer.files[0]);
  });
  window.addEventListener("beforeunload", (event) => {
    if (state.dirty) { event.preventDefault(); event.returnValue = ""; }
  });

  (async () => {
    try {
      const doc = await backend.initial?.();
      if (doc) await activateDocument(doc);
    } catch (error) { notice(error.message || "Could not initialize the redactor.", true); }
  })();
}
